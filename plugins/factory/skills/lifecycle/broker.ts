import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fstatSync, readFileSync, statSync, unlinkSync, watch } from "node:fs";
import type { FSWatcher } from "node:fs";
import { link, open, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import writeFileAtomic from "write-file-atomic";
import { defaultBranch } from "./default-branch.ts";
import { dueRules, hasActiveWork, isObject, nextDue } from "./factory-data.ts";
import type { Factory } from "./factory-data.ts";
import { alive } from "./state-dir.ts";

type EventData = Record<string, unknown>;
export type BrokerEvent = {
  id: string | null;
  at: string;
  type: string;
  task: string | null;
  source: string;
  data: EventData;
};
export type NewEvent = { type: string; task?: string | null; source: string; data?: EventData };
type WaitOptions = { since?: number; timeout?: number; exclude?: string[]; due?: boolean; reconcile?: number };
type ArmedOptions = Required<Omit<WaitOptions, "since" | "timeout">> & Pick<WaitOptions, "since" | "timeout">;
type WaitResult = { events: BrokerEvent[]; cursor: string; timeout?: true };

const maxTimer = 2 ** 31 - 1;
const maxLine = 64 * 1024;
const reconcileEvery = "5m";
const reconcileMs = 5 * 60_000;
export const coordinatorExcludeSources = ["coordinator", "attention", "reconcile", "reconciler", "improve", "stops"] as const;
export const workerOutcomes = ["working", "waiting", "complete", "blocked"] as const;
const attentionKinds = ["permission", "sandbox-bypass", "ask-user", "other"];
const maxAttentionText = 2000;
const changeKinds = ["rule", "limit", "budget", "process", "skill", "grant"];
const answers = ["accept", "decline"];
const decisions = ["accepted", "declined"];
export const stopCauses = ["blocked", "worker-blocked", "worker-quiet", "emit-refused", "repeated-permission", "repeated-conflict"];
export const stopClasses = ["user-decision", "outside-action", "external-wait", "ci-infra", "approval", "worker-fixable", "none"];
const maxStopDetail = 300;

// Each type lists whether it needs --task and the data keys it must carry.
const eventTypes = {
  "task.moved": { task: true, data: ["to"] },
  "task.updated": { task: true, data: ["revision"] },
  "worker.result": { task: true, data: ["role", "outcome"] },
  "worker.blocked": { task: true, data: ["role", "reason"] },
  "worker.renamed": { task: true, data: ["role", "name"] },
  "pr.merged": { task: true, data: ["pr", "merge_commit"] },
  "feedback.pending": { task: true, data: ["feedback_id"] },
  "budget.updated": { task: false, data: ["max_parallel_workers"] },
  "limits.updated": { task: false, data: ["investigation", "implementation"] },
  "lever.updated": { task: false, data: ["spend", "autonomy_cap"] },
  "models.updated": { task: false, data: ["investigation", "implementation", "review", "backlog", "improve"] },
  "efforts.updated": { task: false, data: ["investigation", "implementation", "review", "backlog", "improve"] },
  "attention.requested": { task: false, data: ["session", "kind", "text"] },
  "attention.resolved": { task: false, data: ["session"] },
  "improve.proposed": { task: false, data: ["rule", "change", "title", "evidence", "recommended", "proposal_id", "result"] },
  "improve.decided": { task: false, data: ["proposal_id", "decision"] },
  "stop.recorded": { task: false, data: ["stop_id", "cause", "class"] },
  "stop.dismissed": { task: false, data: ["stop_id"] },
  "reconcile.findings": { task: false, data: ["findings"] },
};

export const eventsFile = (file: string) =>
  join(dirname(file), `${basename(file, extname(file))}-events.jsonl`);

// Reads parsed events from the factory events log whose raw line matches at least one substring
// filter. Returns [] when the log does not exist. Malformed lines are skipped.
export async function readEventLog<T = BrokerEvent>(file: string, filters: readonly string[]): Promise<T[]> {
  let text: string;
  try {
    text = await readFile(eventsFile(file), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const events: T[] = [];
  for (const line of text.split("\n")) {
    if (!filters.some((token) => line.includes(token))) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      continue;
    }
  }
  return events;
}

const waiterFile = (file: string) =>
  join(dirname(file), `${basename(file, extname(file))}-waiter.pid`);

export const waiterExitFile = (file: string) =>
  join(dirname(file), `${basename(file, extname(file))}-waiter-exit.json`);

export const waiterExitGraceMs = 30_000;

// The dashboard server sweeps each active factory every few seconds and stamps
// this file; while it is fresh, the broker leaves reconcile to the server.
export const reconcilerHeartbeatFile = (file: string) =>
  join(dirname(file), `${basename(file, extname(file))}-reconciler.json`);
const reconcilerFreshMs = 60_000;

export async function reconcilerAlive(file: string, now = Date.now()) {
  try {
    const { at } = JSON.parse(await readFile(reconcilerHeartbeatFile(file), "utf8"));
    return now - Date.parse(at) < reconcilerFreshMs;
  } catch {
    return false;
  }
}

export class UsageError extends Error {}

// A refused worker event.
export class RefusedError extends Error {
  kind: "not-rebased" | "dirty-worktree" | "head-mismatch" | "bad-result";
  constructor(kind: RefusedError["kind"], message: string) {
    super(message);
    this.kind = kind;
  }
}

function isWaiter(pid: number) {
  if (!alive(pid)) return false;
  // A reused PID is alive but not a waiter. An orphan (parent gone, so ppid 1) has no
  // reader for its output: its wake can never reach the agent. When ps cannot run
  // (some sandboxes), the process cannot be identified, so it counts as the waiter.
  try {
    const line = execFileSync("ps", ["-o", "ppid=,command=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const [, ppid, command] = line.match(/^\s*(\d+)\s+(.*)$/s) ?? [];
    return command !== undefined && /factory\.mjs\s+broker\s+wait\b/.test(command) && Number(ppid) > 1;
  } catch {
    return true;
  }
}

// Output sent to a file or /dev/null is never read, so the agent would not be woken.
function stdoutUnread() {
  try {
    const out = fstatSync(1);
    return out.isFile() || (out.isCharacterDevice() && out.rdev === statSync("/dev/null").rdev);
  } catch {
    return false;
  }
}

// The PID of the armed waiter for this factory, or null when none runs. A PID file
// whose process is gone, or whose PID now belongs to another command, is stale and
// counts as no waiter.
export async function waiterPid(factory: string): Promise<number | null> {
  let text;
  try {
    text = await readFile(waiterFile(factory), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const pid = Number.parseInt(text, 10);
  return Number.isInteger(pid) && pid > 0 && isWaiter(pid) ? pid : null;
}

export async function waiterExitRemainingMs(factory: string, now = Date.now(), graceMs = waiterExitGraceMs): Promise<number> {
  let raw: string;
  try {
    raw = await readFile(waiterExitFile(factory), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return -1;
    throw error;
  }
  try {
    const data = JSON.parse(raw);
    const at = typeof data?.at === "string" ? Date.parse(data.at) : Number.NaN;
    if (!Number.isFinite(at)) return -1;
    const age = now - at;
    const remaining = graceMs - age;
    return age >= 0 && remaining >= 0 ? remaining : -1;
  } catch {
    return -1;
  }
}

export async function recentWaiterExit(factory: string, now = Date.now(), graceMs = waiterExitGraceMs): Promise<boolean> {
  return (await waiterExitRemainingMs(factory, now, graceMs)) >= 0;
}

async function writeWaiterExit(factory: string, result: WaitResult) {
  const reason = result.timeout ? "timeout" : result.events[0]?.type ?? "event";
  try {
    await writeFileAtomic(waiterExitFile(factory), `${JSON.stringify({ at: new Date().toISOString(), reason })}\n`, { mode: 0o600 });
  } catch {
    // Best-effort marker: never lose the wake output if writing fails.
  }
}

// A hard link makes the claim atomic and never exposes a half-written PID file.
async function claimWaiter(factory: string) {
  const path = waiterFile(factory);
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, `${process.pid}\n`, { mode: 0o600 });
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await link(temp, path);
        await rm(waiterExitFile(factory), { force: true }).catch(() => {});
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const pid = await waiterPid(factory);
      if (pid !== null) {
        throw new Error(`A waiter (pid ${pid}) is already armed for this factory. Keep only one waiter. Wait for it to exit, or stop it.`);
      }
      await rm(path, { force: true });
    }
    throw new Error("Another waiter claimed this factory at the same time. Keep only one waiter.");
  } finally {
    await rm(temp, { force: true });
  }
}

function releaseWaiter(factory: string) {
  const path = waiterFile(factory);
  try {
    if (readFileSync(path, "utf8").trim() === String(process.pid)) unlinkSync(path);
  } catch {
    // Nothing to release.
  }
}

function validateEvent({ type, task, source, data }: { type: string; task: string | null; source: string; data: EventData }) {
  const schema = eventTypes[type as keyof typeof eventTypes] as { task: boolean; data: string[] } | undefined;
  if (!schema) throw new UsageError(`Unknown event type ${type}. Use one of: ${Object.keys(eventTypes).join(", ")}.`);
  if (!/^[a-z][a-z0-9-]*$/.test(source)) throw new UsageError("--source must be lowercase letters, digits, and hyphens.");
  if (schema.task && !task) throw new UsageError(`${type} needs --task ID.`);
  if (!isObject(data)) throw new UsageError("--data must be a JSON object.");
  for (const key of schema.data) {
    if (data[key] === undefined) throw new UsageError(`${type} data needs "${key}".`);
  }
  if (type === "worker.result" && (typeof data.outcome !== "string" || !(workerOutcomes as readonly string[]).includes(data.outcome))) {
    throw new UsageError(`worker.result outcome must be one of: ${workerOutcomes.join(", ")}.`);
  }
  if (type === "worker.renamed") {
    if (typeof data.role !== "string" || data.role === "") throw new UsageError('worker.renamed data "role" must be a non-empty string.');
    if (typeof data.name !== "string" || data.name === "") throw new UsageError('worker.renamed data "name" must be a non-empty string.');
  }
  if (type.startsWith("attention.")) validateAttention(type, data);
  if (type.startsWith("improve.")) validateImprove(type, data);
  if (type === "stop.recorded" || type === "stop.dismissed") validateStop(type, data);
}

function validateStop(type: string, data: EventData) {
  if (typeof data.stop_id !== "string" || data.stop_id.trim() === "") throw new UsageError(`${type} data "stop_id" must be a non-empty string.`);
  if (type === "stop.dismissed") return;
  if (typeof data.cause !== "string" || !stopCauses.includes(data.cause)) throw new UsageError(`stop.recorded cause must be one of: ${stopCauses.join(", ")}.`);
  if (typeof data.class !== "string" || !stopClasses.includes(data.class)) throw new UsageError(`stop.recorded class must be one of: ${stopClasses.join(", ")}.`);
  if (data.detail !== undefined && (typeof data.detail !== "string" || data.detail.length > maxStopDetail)) {
    throw new UsageError(`stop.recorded data "detail" must be a string of at most ${maxStopDetail} characters.`);
  }
}

function validateImprove(type: string, data: EventData) {
  const text = (key: string): string => {
    if (typeof data[key] !== "string" || data[key] === "") throw new UsageError(`${type} data "${key}" must be a non-empty string.`);
    return data[key];
  };
  text("proposal_id");
  if (type === "improve.decided") {
    if (typeof data.decision !== "string" || !decisions.includes(data.decision)) throw new UsageError(`${type} decision must be one of: ${decisions.join(", ")}.`);
    if (data.note !== undefined && typeof data.note !== "string") throw new UsageError(`${type} data "note" must be a string.`);
    return;
  }
  text("rule");
  text("title");
  const result = text("result");
  if (typeof data.evidence !== "string") throw new UsageError(`${type} data "evidence" must be a string.`);
  if (data.evidence.length > maxAttentionText) throw new UsageError(`${type} data "evidence" must have at most ${maxAttentionText} characters.`);
  if (typeof data.change !== "string" || !changeKinds.includes(data.change)) throw new UsageError(`${type} change must be one of: ${changeKinds.join(", ")}.`);
  if (result !== basename(result) || result.startsWith(".")) {
    throw new UsageError(`${type} data "result" must name a file in the state directory.`);
  }
  if (typeof data.recommended !== "string" || !answers.includes(data.recommended)) throw new UsageError(`${type} recommended must be one of: ${answers.join(", ")}.`);
}

function validateAttention(type: string, data: EventData) {
  const text = (key: string): string => {
    if (typeof data[key] !== "string") throw new UsageError(`${type} data "${key}" must be a string.`);
    return data[key];
  };
  const session = text("session");
  if (session === "") throw new UsageError(`${type} data "session" must not be empty.`);
  for (const key of ["role", "pane"]) {
    if (data[key] !== undefined) text(key);
  }
  if (type === "attention.resolved") return;
  const body = text("text");
  if (body.length > maxAttentionText) throw new UsageError(`${type} data "text" must have at most ${maxAttentionText} characters.`);
  if (typeof data.kind !== "string" || !attentionKinds.includes(data.kind)) throw new UsageError(`${type} kind must be one of: ${attentionKinds.join(", ")}.`);
  if (data.options !== undefined && !(Array.isArray(data.options) && data.options.every((option: unknown) => typeof option === "string"))) {
    throw new UsageError(`${type} data "options" must be an array of strings.`);
  }
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

// The result file sits in the state directory beside the factory file; a worker names it,
// so it must match the event it announces.
async function checkResult(
  factory: string,
  { type, task, data }: { type: string; task: string | null; data: EventData },
  prospective?: Record<string, unknown>,
) {
  const name = data.result;
  if (typeof name !== "string" || name !== basename(name) || name.startsWith(".")) {
    throw new RefusedError("bad-result", `${type} data "result" must name a result file in the state directory.`);
  }
  let saved: unknown = prospective;
  if (saved === undefined) {
    try {
      saved = JSON.parse(await readFile(join(dirname(factory), name), "utf8"));
    } catch (error) {
      throw new RefusedError("bad-result", `Result file ${name} is not readable JSON in the state directory: ${(error as Error).message}`);
    }
  }
  if (!isObject(saved)) {
    throw new RefusedError("bad-result", `Result file ${name} must be a JSON object.`);
  }
  const outcome = type === "worker.blocked" ? "blocked" : data.outcome;
  for (const [key, want] of [["task", task], ["role", data.role], ["outcome", outcome]] as const) {
    if (saved[key] === undefined) {
      throw new RefusedError("bad-result", `Result file ${name} is missing the "${key}" key.`);
    }
    if (saved[key] !== want) {
      throw new RefusedError("bad-result", `Result file ${name} has ${key} ${JSON.stringify(saved[key])}, but the event has ${JSON.stringify(want)}.`);
    }
  }
}

// A task without a worktree record has no branch to check. A task with a PR merges the default
// branch in (never rebases), so only a local-landing task must descend from it.
async function checkHead(factory: string, task: string | null, head: string) {
  const record = JSON.parse(await readFile(factory, "utf8")).tasks?.find(({ id }: { id: string }) => id === task);
  const worktree = record?.worktree;
  if (!worktree?.path) return;
  const at = git(worktree.path, "rev-parse", "HEAD");
  if (at !== head) throw new RefusedError("head-mismatch", `The worktree ${worktree.path} is at ${at}, not at head ${head}. Commit the changes. Then report the correct head.`);
  if (git(worktree.path, "status", "--porcelain")) throw new RefusedError("dirty-worktree", `The worktree ${worktree.path} has uncommitted changes. Commit them. Then emit the event again.`);
  if (record.pr) return;
  const base = defaultBranch(worktree.path) ?? "main";
  try {
    git(worktree.path, "merge-base", "--is-ancestor", base, head);
  } catch (error) {
    if ((error as { status?: number }).status !== 1) throw error;
    throw new RefusedError("not-rebased", `Head ${head} does not descend from ${base}. Run git rebase ${base}. Then emit the event again.`);
  }
}

// Refuses an event the factory could not trust. Nothing is appended on failure.
async function checkEvent(
  factory: string,
  event: { type: string; task: string | null; data: EventData },
  prospective?: Record<string, unknown>,
) {
  const { type, task, data } = event;
  if (type === "worker.result" || (type === "worker.blocked" && data.result !== undefined)) {
    await checkResult(factory, event, prospective);
  }
  if (type === "worker.result" && data.role === "implementation" && data.outcome === "complete" && typeof data.head === "string") {
    await checkHead(factory, task, data.head);
  }
  if (type === "pr.merged" && (typeof data.merge_commit !== "string" || !/^[0-9a-f]{40}$/.test(data.merge_commit))) {
    throw new Error("pr.merged data merge_commit must be a full 40-character SHA.");
  }
}

// The log directory is resolved the way factory.mjs write resolves its file.
export async function resolveFactory(file: string) {
  try {
    return await realpath(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return join(await realpath(dirname(resolve(file))), basename(file));
  }
}

async function size(file: string) {
  try {
    return (await stat(file)).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
}

// Validates and serializes one event without appending it. Pass prospective `result` for preflight
// or dry-run before the result file is replaced on disk.
export async function prepareEvent(
  factory: string,
  { type, task = null, source, data = {} }: NewEvent,
  options: { result?: Record<string, unknown> } = {},
) {
  validateEvent({ type, task, source, data });
  await checkEvent(factory, { type, task, data }, options.result);
  const event = { id: randomUUID(), at: new Date().toISOString(), type, task, source, data };
  const line = `${JSON.stringify(event)}\n`;
  if (Buffer.byteLength(line) > maxLine) throw new Error("Event is larger than 64 KiB. Keep long evidence in the result file.");
  return { event, line };
}

// One O_APPEND write per event keeps concurrent emitters from interleaving lines.
export async function emit(factory: string, newEvent: NewEvent) {
  const { event, line } = await prepareEvent(factory, newEvent);
  const handle = await open(eventsFile(factory), "a", 0o600);
  try {
    await handle.write(line);
  } finally {
    await handle.close();
  }
  return event;
}

// Reads complete lines after the byte offset; a trailing partial line stays unread.
export async function readEvents(file: string, offset: number) {
  let handle;
  try {
    handle = await open(file, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && offset === 0) return { events: [] as BrokerEvent[], cursor: 0 };
    throw error;
  }
  try {
    const { size: length } = await handle.stat();
    if (offset > length) throw new Error(`Cursor ${offset} is past the end of the log (${length} bytes).`);
    const buffer = Buffer.alloc(length - offset);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
    const text = buffer.subarray(0, bytesRead);
    const end = text.lastIndexOf(10) + 1;
    const events: BrokerEvent[] = [];
    for (const line of text.subarray(0, end).toString("utf8").split("\n")) {
      if (!line) continue;
      try {
        events.push(JSON.parse(line));
      } catch {
        console.error(`Skipped an invalid event line: ${line.slice(0, 80)}`);
      }
    }
    return { events, cursor: offset + end };
  } finally {
    await handle.close();
  }
}

export async function waitForEvents(factory: string, { since, timeout, exclude = [], due = false, reconcile = reconcileMs }: WaitOptions) {
  await claimWaiter(factory);
  const release = () => releaseWaiter(factory);
  process.on("exit", release);
  for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) process.once(signal, () => process.exit(code));
  try {
    const result = await armedWait(factory, { since, timeout, exclude, due, reconcile });
    await writeWaiterExit(factory, result);
    return result;
  } finally {
    release();
    process.off("exit", release);
  }
}

async function armedWait(factory: string, { since, timeout, exclude, due, reconcile }: ArmedOptions) {
  const file = eventsFile(factory);
  let cursor = since ?? await size(file);
  const state = async (): Promise<Factory> => JSON.parse(await readFile(factory, "utf8"));

  const watchers: FSWatcher[] = [];
  const timers: NodeJS.Timeout[] = [];
  let dueTimers: NodeJS.Timeout[] = [];
  let dueAt: number | null = null;
  // Each waiter starts its own window, so a wake never fires the tick at once.
  const reconcileTimers: NodeJS.Timeout[] = [];
  let reconcileAt: number | null = null;
  let stopped = false;
  try {
    return await new Promise<WaitResult>((complete, fail) => {
      let dirty = false;
      let checking = false;
      const finish = (result: WaitResult) => {
        stopped = true;
        complete(result);
      };
      const abort = (error: unknown) => {
        stopped = true;
        fail(error);
      };
      // The timer follows the factory file, so run-status and rule edits re-arm it.
      const armDue = (next: number | null) => {
        if (next === dueAt) return;
        dueAt = next;
        for (const timer of dueTimers) clearTimeout(timer);
        dueTimers = [];
        if (next !== null) after(Math.max(next - Date.now(), 0), () => void check(next), dueTimers);
      };
      const clearReconcile = () => {
        reconcileAt = null;
        for (const timer of reconcileTimers.splice(0)) clearTimeout(timer);
      };
      const armReconcile = (at: number) => {
        for (const timer of reconcileTimers.splice(0)) clearTimeout(timer);
        reconcileAt = at;
        after(Math.max(at - Date.now(), 0), () => void check(at), reconcileTimers);
      };
      async function check(now = Date.now()) {
        dirty = true;
        if (checking || stopped) return;
        checking = true;
        try {
          while (dirty && !stopped) {
            dirty = false;
            const read = await readEvents(file, cursor);
            cursor = read.cursor;
            const events = read.events.filter((event) => !exclude.includes(event.source));
            if (due) {
              const data = await state();
              armDue(nextDue(data));
              // Due rules come from the factory file on every wake, so they are never lost.
              const rules = dueRules(data, now);
              if (rules.length) {
                events.push({ id: null, at: new Date(now).toISOString(), type: "rule.due", task: null, source: "broker", data: { rules } });
              }
              const tick = Math.max(now, Date.now());
              if (data.status === "active" && hasActiveWork(data)) {
                if (reconcileAt === null) {
                  armReconcile(tick + reconcile);
                } else if (tick >= reconcileAt && await reconcilerAlive(factory, tick)) {
                  armReconcile(tick + reconcile);
                } else if (tick >= reconcileAt) {
                  events.push({ id: null, at: new Date(now).toISOString(), type: "reconcile.due", task: null, source: "broker", data: { every: reconcileEvery } });
                  armReconcile(tick + reconcile);
                }
              } else {
                clearReconcile();
              }
            }
            if (events.length) finish({ events, cursor: String(cursor) });
          }
        } catch (error) {
          abort(error);
        } finally {
          checking = false;
        }
      }

      const directory = dirname(file);
      const watched = [basename(file), basename(factory)];
      const watcher = watch(directory, (_, name) => {
        if (name === null || watched.includes(name)) void check();
      });
      watcher.on("error", abort);
      watcher.on("close", () => {
        if (!stopped) abort(new Error(`Event watcher closed unexpectedly: ${directory}`));
      });
      watchers.push(watcher);

      function after(ms: number, action: () => void, list = timers) {
        const tick = (left: number) => {
          list.push(setTimeout(() => (left > maxTimer ? tick(left - maxTimer) : action()), Math.min(left, maxTimer)));
        };
        tick(ms);
      }
      if (timeout !== undefined) after(timeout * 1000, () => finish({ events: [], cursor: String(cursor), timeout: true }));
      console.error("Watching events.");
      void check();
    });
  } finally {
    stopped = true;
    for (const timer of [...timers, ...dueTimers, ...reconcileTimers]) clearTimeout(timer);
    for (const watcher of watchers) watcher.close();
  }
}

const usage = `Factory event broker: a durable event log that only grows, with a waiter that wakes at once.

Usage: node factory.mjs broker wait FACTORY_FILE [--coordinator] [--no-due] [--since CURSOR]
                                  [--timeout SECONDS] [--exclude-source SOURCE ...] [--due]
       node factory.mjs broker emit FACTORY_FILE TYPE [--task ID] [--source SOURCE] [--data JSON]
       node factory.mjs broker cursor FACTORY_FILE
       node factory.mjs broker armed FACTORY_FILE

The log is <owner.repo>-factory-events.jsonl beside FACTORY_FILE (mode 0600). A cursor is a
byte offset in the log. Events are notifications. The factory JSON file stays the source of truth.

wait    Waits until an event exists after the cursor, prints {"events":[...],"cursor":"N"},
        and exits. Give the printed cursor to the next wait. Then no event is lost between calls.
        Without --since, wait starts at the current end of the log ("cursor" prints that end).
        --coordinator applies the coordinator preset: excludes sources coordinator, attention,
        reconcile, reconciler, improve, and stops (unioned with any --exclude-source), and enables --due.
        --no-due disables both rule.due and reconcile.due, even with --coordinator or --due.
        Use --no-due when no backlog slot is free for a scheduled rule.
        --exclude-source skips events from a source (repeatable), so the factory ignores its
        own writes. Skipped events still advance the cursor.
        --timeout S exits 0 with "events":[] and "timeout":true after S seconds.
        --due also returns a synthetic rule.due event (data.rules = rule IDs) when an enabled
        rule with "every" is due. It follows the factory file, so edits of run-status and rules
        move the due time while it waits. Set last_run_at with factory.mjs write --rule ID --ran.
        If you do not, the next wait returns the event again. Do not use --due while no
        slot is free for the rule.
        --due also returns a synthetic reconcile.due event (data.every = "5m") every 5 minutes
        after the waiter starts, while the run is active and has active work (a non-resolved,
        non-blocked task or any running task/rule worker). An idle factory skips it until work
        appears. The window is per waiter, so a wake does not start it at once. It is skipped
        while factory.mjs serve reconciles the factory (its heartbeat is under 1 minute old).
        After this event, start serve, run factory.mjs reconcile, and arm the waiter again.
emit    Appends one event and prints it. Types: ${Object.keys(eventTypes).join(", ")}.
        Needed data keys: ${Object.entries(eventTypes).map(([type, { data }]) => `${type}: ${data.join(", ")}`).join("; ")}.
        worker.result outcome: ${workerOutcomes.join(", ")}. --source defaults to worker.
        emit refuses a worker.result (exit 1, the event is not appended) when data.result is not a JSON
        file in the state directory with the same task, role, and outcome. A worker.blocked with
        data.result gets the same check with outcome blocked. A complete implementation
        worker.result with data.head must match HEAD of the worktree of the task. For a task
        without a PR, the head must also descend from main. emit skips these checks when the
        task has no worktree record.
        pr.merged needs a full merge_commit SHA.
        When emit refuses a worker.result or a worker.blocked for one of these reasons, it also
        appends one stop.recorded (--source stops, cause emit-refused) with a stable key
        (not-rebased:<head>, dirty-worktree, head-mismatch, or bad-result) and the refusal
        message (at most ${maxStopDetail} characters) in detail. A later accepted worker.result
        for the same task and role auto-resolves the stop.
        stop.recorded (--source stops, no --task needed) records one stop of a worker. data:
        stop_id (unique; a second event with the same stop_id is ignored by readers), cause
        (${stopCauses.join(", ")}), class (${stopClasses.join(", ")}), and optional
        role, detail (a string of at most ${maxStopDetail} characters, no session text) and count.
        stop.dismissed (--source stops, no --task needed) marks one stop_id as acknowledged so
        readers, reconcile, and the stop hook ignore it.
        Wait with --exclude-source stops, so stop events never wake the factory.
        attention.requested and attention.resolved need no --task (a rule worker or the
        coordinator has none). A hook emits them with --source attention when a Copilot session
        waits for the user. attention.requested data: session (the Copilot session ID, a string),
        kind (${attentionKinds.join(", ")}), text (a string of at most ${maxAttentionText} characters), and
        optional role, pane (strings) and options (an array of strings). attention.resolved needs
        only session. Wait with --exclude-source attention, so these events never wake the factory.
        improve.proposed (--source improve, no --task) puts one proposed change of an improve rule
        in the "Waiting for you" list of the dashboard. data: rule, change (${changeKinds.join(", ")}), title,
        evidence (a string of at most ${maxAttentionText} characters), recommended (${answers.join(", ")}),
        proposal_id (unique), and result (the name of the result file). The dashboard server appends
        improve.decided (--source dashboard; data proposal_id, decision ${decisions.join(" or ")}, optional note)
        when the user clicks. Wait with --exclude-source improve, so a proposal never wakes the
        factory. The decision always wakes it.
        pr.merged is a hint from the implementation worker (role, pr, merge_commit, head). The
        factory verifies the merge on GitHub before it resolves the task.
        factory.mjs write emits task.moved, task.updated, and feedback.pending after every task write.
        It emits budget.updated, limits.updated, lever.updated, models.updated, or efforts.updated (no --task) after every write
        of that setting.
cursor  Prints {"cursor":"N"} for the current end of the log.
armed   Read-only. Prints {"armed":true,"pid":N} and exits 0 when a waiter for this factory is
        alive. Prints {"armed":false} and exits 1 when no waiter is alive. wait records its PID in
        <owner.repo>-factory-waiter.pid and removes it on exit. A PID file is stale in these cases:
        the process is gone; the command line of the process (ps -o command=) is not
        "factory.mjs broker wait" (a reused PID); or the parent of the process is gone (ppid 1), so
        the process is an orphan that nobody reads. wait refuses to start when stdout goes to
        a file or to /dev/null. Without a usable ps, a live PID counts as the waiter.
        A second wait for the same factory exits 1 unless the first waiter is stale, so only one
        waiter exists. A turn must never end while armed exits 1.

The command prints progress and errors to stderr. Exit: 0 success, 1 operational failure, 2 invalid usage.`;

export async function main(argv: string[]) {
  let command = "";
  let factory = "";
  let event: NewEvent = { type: "", source: "" };
  let waitOptions: WaitOptions = {};
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      options: {
        help: { type: "boolean", short: "h" },
        since: { type: "string" },
        timeout: { type: "string" },
        "exclude-source": { type: "string", multiple: true },
        due: { type: "boolean" },
        coordinator: { type: "boolean" },
        "no-due": { type: "boolean" },
        task: { type: "string" },
        source: { type: "string" },
        data: { type: "string" },
      },
      allowPositionals: true,
    });
    if (values.help || positionals.length === 0) {
      console.log(usage);
      process.exitCode = values.help ? 0 : 2;
      return;
    }
    const [name, file, ...args] = positionals;
    if (!["wait", "emit", "cursor", "armed"].includes(name)) throw new Error(`Unknown command ${name}.`);
    if (!file) throw new Error("A factory FILE is required.");
    if (name !== "wait" && (values.coordinator || values["no-due"])) {
      throw new Error("--coordinator and --no-due can only be used with wait.");
    }
    command = name;
    factory = file;
    if (command === "emit") {
      if (args.length !== 1) throw new Error("emit needs exactly one TYPE.");
      event = {
        type: args[0],
        task: values.task ?? null,
        source: values.source ?? "worker",
        data: values.data === undefined ? {} : JSON.parse(values.data),
      };
    } else {
      if (args.length) throw new Error(`Unexpected argument: ${args[0]}.`);
      if (command === "wait") {
        if (values.since !== undefined && !/^\d+$/.test(values.since)) throw new Error("--since must be a cursor printed by wait or cursor.");
        const timeout = values.timeout === undefined ? undefined : Number(values.timeout);
        if (timeout !== undefined && !(timeout > 0)) throw new Error("--timeout must be a positive number of seconds.");
        const explicitExclude = values["exclude-source"] ?? [];
        const exclude = values.coordinator
          ? [...new Set([...coordinatorExcludeSources, ...explicitExclude])]
          : explicitExclude;
        waitOptions = {
          since: values.since === undefined ? undefined : Number(values.since),
          timeout,
          exclude,
          due: values["no-due"] !== true && (values.due === true || values.coordinator === true),
        };
      }
    }
  } catch (error) {
    console.error(`${(error as Error).message}\nRun with --help for usage.`);
    process.exitCode = 2;
    return;
  }
  try {
    factory = await resolveFactory(factory);
    if (command === "emit") {
      console.log(JSON.stringify(await emit(factory, event)));
    } else if (command === "cursor") {
      console.log(JSON.stringify({ cursor: String(await size(eventsFile(factory))) }));
    } else if (command === "armed") {
      const pid = await waiterPid(factory);
      console.log(JSON.stringify(pid === null ? { armed: false } : { armed: true, pid }));
      if (pid === null) process.exitCode = 1;
    } else {
      if (stdoutUnread()) {
        throw new UsageError("wait refuses to run with stdout sent to a file or /dev/null. Nobody would read the wake. Run wait as async bash and read its output. Never run it in the background with & or nohup.");
      }
      console.log(JSON.stringify(await waitForEvents(factory, waitOptions)));
    }
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = error instanceof UsageError ? 2 : 1;
    if (error instanceof RefusedError) await recordRefusal(factory, event, error);
  }
}

// The refusal is already reported, so a failure here must not change the exit code or the message.
export async function recordRefusal(factory: string, { task, data }: NewEvent, error: RefusedError) {
  try {
    const { clip, recordStop, stopId } = await import("./stops.ts");
    const role = typeof data?.role === "string" ? data.role : null;
    const head = error.kind === "not-rebased" && typeof data?.head === "string" ? data.head : undefined;
    const key = head ? `${error.kind}:${head.slice(0, 12)}` : error.kind;
    await recordStop(factory, {
      stop_id: stopId("emit-refused", task ?? null, role, key),
      cause: "emit-refused",
      task: task ?? null,
      role,
      class: "worker-fixable",
      detail: clip(error.message),
      count: 1,
      ...(head && { head }),
    });
  } catch {
    // Recording is best effort.
  }
}
