import { execFile, execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";
import { openAttention, sessionWakeState } from "./attention.ts";
import { readEventLog } from "./broker.ts";
import { defaultBranch } from "./default-branch.ts";
import { isObject, ownsPr, validate, type Factory, type Rule, type Task, type Worker, type WorkerRole } from "./factory-data.ts";
import { lockOwner, lockPath } from "./gate.ts";
import { sessionID } from "./sessions.ts";
import { saveFactory, withWriteLock } from "./tasks.ts";
import { executeRemoveByPath, preflightRemoveByPath, type WorktreePreflightOk, type WorktreePreflightResult } from "./worktree.ts";

const execFileAsync = promisify(execFile);

const taskRoles: readonly WorkerRole[] = ["investigation", "implementation", "review"];
const ruleResultRoles: readonly string[] = ["backlog", "improve"];

export const usage = `Release eligible worker panes and worktrees for a task or rule.

Usage: node factory.mjs release FILE (--task ID | --rule ID) [--role ROLE] [--force-close] [--dry-run]

Options:
  --task ID       Release workers of this task
  --rule ID       Release the worker of this rule
  --role ROLE     Limit to one role (task: investigation, implementation, review; rule: rule)
  --force-close   Allow closing implementation or review panes before task resolution
                  (never bypasses blocked state, pending feedback, identity, idle checks, or worktree policy)
  --dry-run       Plan and print JSON without locking, closing panes, deleting worktrees, or writing files
  -h, --help      Show this help

Output: one JSON object on stdout with status, reason, closed_panes, closed_windows, kept,
stray_candidates, worktree, and revision. Diagnostics go to stderr.
Exit: 0 released/noop/kept/dry-run, 1 operational or partial failure, 2 invalid usage.`;

export class UsageError extends Error {}

export type ParsedReleaseArgs =
  | { help: true }
  | {
    help: false;
    file: string;
    selector: { kind: "task"; id: string } | { kind: "rule"; id: string };
    roles: string[];
    forceClose: boolean;
    dryRun: boolean;
  };

export function parseReleaseArgs(argv: string[]): ParsedReleaseArgs {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      tokens: true,
      options: {
        help: { type: "boolean", short: "h", default: false },
        task: { type: "string" },
        rule: { type: "string" },
        role: { type: "string" },
        "force-close": { type: "boolean", default: false },
        "dry-run": { type: "boolean", default: false },
      },
    });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }

  const seen = new Set<string>();
  for (const token of parsed.tokens ?? []) {
    if (token.kind !== "option") continue;
    if (seen.has(token.name)) {
      throw new UsageError(`Option --${token.name} must not be repeated.`);
    }
    seen.add(token.name);
  }

  const values = parsed.values as {
    help: boolean;
    task?: string;
    rule?: string;
    role?: string;
    "force-close": boolean;
    "dry-run": boolean;
  };
  if (values.help) return { help: true };

  if (parsed.positionals.length !== 1 || !parsed.positionals[0].trim()) {
    throw new UsageError(`Expected exactly one FILE argument.\n\n${usage}`);
  }
  const file = parsed.positionals[0];

  const hasTask = values.task !== undefined;
  const hasRule = values.rule !== undefined;
  if (hasTask === hasRule) {
    throw new UsageError("Specify exactly one of --task ID or --rule ID.");
  }

  if (hasTask) {
    const id = values.task!.trim();
    if (!id) throw new UsageError("--task ID must be non-empty.");
    let roles: string[] = [...taskRoles];
    if (values.role !== undefined) {
      const role = values.role.trim();
      if (!taskRoles.includes(role as WorkerRole)) {
        throw new UsageError(`--role for --task must be one of: ${taskRoles.join(", ")}.`);
      }
      roles = [role];
    }
    return {
      help: false,
      file,
      selector: { kind: "task", id },
      roles,
      forceClose: values["force-close"],
      dryRun: values["dry-run"],
    };
  }

  const id = values.rule!.trim();
  if (!id) throw new UsageError("--rule ID must be non-empty.");
  if (values.role !== undefined && values.role.trim() !== "rule") {
    throw new UsageError('--role for --rule must be "rule".');
  }
  return {
    help: false,
    file,
    selector: { kind: "rule", id },
    roles: ["rule"],
    forceClose: values["force-close"],
    dryRun: values["dry-run"],
  };
}

export type RexWindow = {
  window_id: string;
  label?: string | null;
  block_ids?: string[];
};

export type RexBlock = {
  block_id: string;
  window_id: string;
  cwd?: string | null;
  command?: string | null;
  pid?: number | null;
  label?: string | null;
  busy?: boolean;
  watcher_armed?: boolean;
};

export type RexSnapshot = {
  sessionGone: boolean;
  sessionId: string | null;
  windows: RexWindow[];
  blocks: RexBlock[];
};

export type RexClient = {
  snapshot: (storedSession: string) => Promise<RexSnapshot>;
  inspectBlock: (session: string, blockId: string) => Promise<Record<string, unknown> | null>;
  captureBlock: (session: string, blockId: string) => Promise<string | null>;
  closeBlock: (session: string, blockId: string) => Promise<void>;
  closeWindow: (session: string, windowId: string) => Promise<void>;
};

export type KeptPane = {
  role: string;
  pane: string | null;
  window: string | null;
  reason: string;
  detail?: string;
};

export type StrayCandidate = {
  window: string;
  panes: string[];
  reason: string;
  detail?: string;
};

export type WorktreeDisposition = {
  path: string;
  branch: string | null;
  removed: boolean;
  branch_deleted: boolean;
  reason: string;
  detail?: string;
};

export type ReleaseStatus = "released" | "noop" | "kept" | "dry-run" | "partial" | "error";

export type ReleaseOutput = {
  status: ReleaseStatus;
  reason: string;
  closed_panes: string[];
  closed_windows: string[];
  kept: KeptPane[];
  stray_candidates: StrayCandidate[];
  worktree: WorktreeDisposition | null;
  revision: number | null;
};

export type ReleaseDeps = {
  rex?: RexClient;
  wakeState?: (session: string) => Promise<"idle" | "busy" | "stale">;
  openAttention?: (file: string, options: { panes: string[] }) => Promise<{ session: string; pane: string | null }[]>;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  cwd?: string;
  preflightWorktree?: (
    projectCwd: string,
    targetPath: string,
    options: { mergedPr?: string; exactMergedPrTip?: boolean; detachedReview?: boolean; callerCwd?: string },
  ) => WorktreePreflightResult;
  executeWorktree?: (plan: WorktreePreflightOk) => { path: string; branch: string | null; removed: true; branch_deleted: boolean };
  gitCheckCleanAndReachable?: (worktreePath: string) => { ok: true } | { ok: false; reason: string; detail: string };
  resolveProjectCwd?: (worktreePath: string) => string | null;
};

const bareId = (id: string) => id.replace(/^[a-z]+:/, "");
const prefixOf = (id: string) => {
  const idx = id.indexOf(":");
  return idx > 0 ? id.slice(0, idx + 1) : "";
};

// Resolves a stored (possibly short) Rex ID against full live IDs.
// Never uses suffix matching as proof when more than one candidate matches.
export function resolveUniqueId(
  stored: string,
  candidates: readonly string[],
): { status: "found"; id: string } | { status: "absent" } | { status: "ambiguous"; matches: string[] } {
  if (candidates.includes(stored)) return { status: "found", id: stored };
  const storedPrefix = prefixOf(stored);
  const storedBare = bareId(stored);
  if (!storedBare) return { status: "absent" };
  const matches = candidates.filter((candidate) => {
    if (storedPrefix && prefixOf(candidate) !== storedPrefix) return false;
    return bareId(candidate).endsWith(storedBare);
  });
  if (matches.length === 1) return { status: "found", id: matches[0] };
  if (matches.length > 1) return { status: "ambiguous", matches: [...matches].sort() };
  return { status: "absent" };
}

// Decodes the 48-bit millisecond timestamp from a Rex UUIDv7 ID (e.g. window:01a1ea3c-...).
export function rexIdTimestampMs(id: string): number | null {
  const bare = bareId(id).toLowerCase();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(bare)) return null;
  const hex = bare.replaceAll("-", "").slice(0, 12);
  const ms = Number.parseInt(hex, 16);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : null;
}

const real = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

async function runRex(args: string[]) {
  const { stdout } = await execFileAsync("rex", ["--autostart=false", ...args], {
    encoding: "utf8",
    timeout: 10_000,
  });
  return stdout;
}

async function runRexJSON(args: string[]) {
  const stdout = await runRex([...args, "--json"]);
  return JSON.parse(stdout);
}

function normalizeWindows(raw: unknown): RexWindow[] {
  const list = isObject(raw) && Array.isArray((raw as { windows?: unknown }).windows)
    ? (raw as { windows: unknown[] }).windows
    : null;
  if (!list) throw new Error("rex window ls returned invalid JSON (missing windows array).");
  const seen = new Set<string>();
  const windows: RexWindow[] = [];
  for (const item of list) {
    if (!isObject(item)) throw new Error("rex window ls returned a non-object window entry.");
    const rec = item as Record<string, unknown>;
    const id = typeof rec.window_id === "string" ? rec.window_id : typeof rec.id === "string" ? rec.id : null;
    if (!id) throw new Error("rex window ls entry is missing window_id.");
    if (seen.has(id)) throw new Error(`rex window ls returned duplicate window_id ${id}.`);
    seen.add(id);
    windows.push({
      window_id: id,
      label: typeof rec.label === "string" ? rec.label : typeof rec.name === "string" ? rec.name : typeof rec.title === "string" ? rec.title : null,
      block_ids: Array.isArray(rec.block_ids) ? rec.block_ids.filter((b): b is string => typeof b === "string") : undefined,
    });
  }
  return windows;
}

function normalizeBlocks(raw: unknown, windowIds: Set<string>): RexBlock[] {
  const list = isObject(raw) && Array.isArray((raw as { blocks?: unknown }).blocks)
    ? (raw as { blocks: unknown[] }).blocks
    : null;
  if (!list) throw new Error("rex block ls returned invalid JSON (missing blocks array).");
  const seen = new Set<string>();
  const blocks: RexBlock[] = [];
  for (const item of list) {
    if (!isObject(item)) throw new Error("rex block ls returned a non-object block entry.");
    const rec = item as Record<string, unknown>;
    const blockId = typeof rec.block_id === "string" ? rec.block_id : typeof rec.id === "string" ? rec.id : null;
    const windowId = typeof rec.window_id === "string" ? rec.window_id : typeof rec.window === "string" ? rec.window : null;
    if (!blockId || !windowId) throw new Error("rex block ls entry is missing block_id or window_id.");
    if (seen.has(blockId)) throw new Error(`rex block ls returned duplicate block_id ${blockId}.`);
    if (!windowIds.has(windowId)) throw new Error(`rex snapshot inconsistent: block ${blockId} references unknown window ${windowId}.`);
    seen.add(blockId);
    blocks.push({
      block_id: blockId,
      window_id: windowId,
      cwd: typeof rec.cwd === "string" ? rec.cwd : null,
      command: typeof rec.command === "string" ? rec.command : typeof rec.cmd === "string" ? rec.cmd : null,
      pid: typeof rec.pid === "number" ? rec.pid : null,
      label: typeof rec.label === "string" ? rec.label : typeof rec.title === "string" ? rec.title : null,
      busy: typeof rec.busy === "boolean" ? rec.busy : undefined,
      watcher_armed: typeof rec.watcher_armed === "boolean" ? rec.watcher_armed : undefined,
    });
  }
  return blocks;
}

class SnapshotError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

function assertConsistentSnapshot(snapshot: RexSnapshot): void {
  if (snapshot.sessionGone) return;
  const winIds = new Set<string>();
  for (const w of snapshot.windows) {
    if (!w.window_id || winIds.has(w.window_id)) {
      throw new SnapshotError("rex-inconsistent-snapshot", `Duplicate or missing window_id in Rex snapshot: ${w.window_id}`);
    }
    winIds.add(w.window_id);
  }
  const blkIds = new Set<string>();
  for (const b of snapshot.blocks) {
    if (!b.block_id || blkIds.has(b.block_id)) {
      throw new SnapshotError("rex-inconsistent-snapshot", `Duplicate or missing block_id in Rex snapshot: ${b.block_id}`);
    }
    if (!winIds.has(b.window_id)) {
      throw new SnapshotError("rex-inconsistent-snapshot", `Block ${b.block_id} references unknown window ${b.window_id}.`);
    }
    blkIds.add(b.block_id);
  }
}

export function createRexClient(): RexClient {
  return {
    async snapshot(storedSession: string): Promise<RexSnapshot> {
      const ls = await runRexJSON(["ls"]);
      const sessionIds: string[] = Array.isArray(ls?.sessions)
        ? ls.sessions.map((s: { session_id?: unknown }) => s?.session_id).filter((id: unknown): id is string => typeof id === "string")
        : (() => { throw new Error("rex ls returned invalid JSON (missing sessions array)."); })();
      const resolved = resolveUniqueId(storedSession, sessionIds);
      if (resolved.status === "absent") return { sessionGone: true, sessionId: null, windows: [], blocks: [] };
      if (resolved.status === "ambiguous") {
        throw new Error(`Ambiguous rex_session ${storedSession}: matched ${resolved.matches.join(", ")}.`);
      }
      const [winRaw, blockRaw] = await Promise.all([
        runRexJSON(["window", "ls", "-s", resolved.id]),
        runRexJSON(["block", "ls", "-s", resolved.id]),
      ]);
      const windows = normalizeWindows(winRaw);
      const windowIds = new Set(windows.map((w) => w.window_id));
      const blocks = normalizeBlocks(blockRaw, windowIds);
      return { sessionGone: false, sessionId: resolved.id, windows, blocks };
    },
    async inspectBlock(session: string, blockId: string) {
      try {
        const parsed = await runRexJSON(["block", "inspect", "-s", session, "-b", blockId]);
        return isObject(parsed) ? (parsed as Record<string, unknown>) : null;
      } catch {
        return null;
      }
    },
    async captureBlock(session: string, blockId: string) {
      try {
        return await runRex(["block", "capture", "-s", session, "-b", blockId]);
      } catch {
        return null;
      }
    },
    async closeBlock(session: string, blockId: string) {
      await runRex(["block", "close", "-s", session, "-b", blockId]);
    },
    async closeWindow(session: string, windowId: string) {
      await runRex(["window", "close", "-s", session, windowId]);
    },
  };
}

function defaultResolveProjectCwd(worktreePath: string): string | null {
  try {
    const out = execFileSync("git", ["-C", worktreePath, "worktree", "list", "--porcelain"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    for (const line of out.split("\n")) {
      if (line.startsWith("worktree ")) return line.slice(9).trim();
    }
    return null;
  } catch {
    return null;
  }
}

function defaultGitCheckCleanAndReachable(worktreePath: string): { ok: true } | { ok: false; reason: string; detail: string } {
  const git = (...args: string[]) => execFileSync("git", ["-C", worktreePath, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  const gitOk = (...args: string[]) => {
    try {
      execFileSync("git", ["-C", worktreePath, ...args], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  };
  try {
    if (git("status", "--porcelain") !== "") {
      return { ok: false, reason: "dirty-worktree", detail: `${worktreePath} has uncommitted changes.` };
    }
    const tip = git("rev-parse", "HEAD");
    const target = defaultBranch(worktreePath);
    const inDefault = target !== null && gitOk("merge-base", "--is-ancestor", tip, target);
    const inRemote = git("branch", "-r", "--contains", tip) !== "";
    if (!inDefault && !inRemote) {
      return { ok: false, reason: "unpushed-work", detail: `HEAD ${tip} is not in ${target ?? "the default branch"} or any remote branch.` };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: "worktree-check-failed", detail: (error as Error).message };
  }
}

const isFactoryOwnedCommand = (command: string | null | undefined) =>
  typeof command === "string" && /\bfactory\.mjs\s+(?:serve|broker\s+wait)\b/.test(command);

const hasActiveWatcherCommand = (command: string | null | undefined) =>
  typeof command === "string" && /\b(?:factory\.mjs\s+broker\s+wait|pr-watch)\b/.test(command);

type ResultCheck = { ok: true; data: Record<string, unknown> } | { ok: false; reason: string; detail: string };

async function readAndVerifyTaskResult(
  canonicalFile: string,
  task: Task,
  role: string,
  worker: Worker,
): Promise<ResultCheck> {
  const name = worker.result;
  if (typeof name !== "string" || !name || name !== basename(name) || name.startsWith(".")) {
    return { ok: false, reason: "missing-result", detail: `Worker ${role} has no valid result filename.` };
  }
  let saved: unknown;
  try {
    saved = JSON.parse(await readFile(join(dirname(canonicalFile), name), "utf8"));
  } catch (error) {
    return { ok: false, reason: "unreadable-result", detail: `Result file ${name} is not readable JSON: ${(error as Error).message}` };
  }
  if (!isObject(saved)) {
    return { ok: false, reason: "invalid-result", detail: `Result file ${name} must be a JSON object.` };
  }
  const rec = saved as Record<string, unknown>;
  if (rec.task !== task.id) {
    return { ok: false, reason: "result-task-mismatch", detail: `Result ${name} task is ${JSON.stringify(rec.task)}, expected ${JSON.stringify(task.id)}.` };
  }
  if (rec.role !== role) {
    return { ok: false, reason: "result-role-mismatch", detail: `Result ${name} role is ${JSON.stringify(rec.role)}, expected ${JSON.stringify(role)}.` };
  }
  if (rec.outcome !== "complete") {
    return { ok: false, reason: "result-not-complete", detail: `Result ${name} outcome is ${JSON.stringify(rec.outcome)}, expected "complete".` };
  }
  const updatedAt = typeof rec.updated_at === "string" ? Date.parse(rec.updated_at) : Number.NaN;
  if (!Number.isFinite(updatedAt)) {
    return { ok: false, reason: "result-missing-timestamp", detail: `Result ${name} has no valid updated_at timestamp.` };
  }
  if (worker.launched_at) {
    const launchedAt = Date.parse(worker.launched_at);
    if (Number.isFinite(launchedAt) && updatedAt < launchedAt) {
      return { ok: false, reason: "stale-result", detail: `Result ${name} updated_at (${rec.updated_at}) precedes launch (${worker.launched_at}).` };
    }
  }
  const expectedFeedback = task.feedback?.id ?? null;
  const actualFeedback = rec.feedback_id ?? null;
  if (actualFeedback !== expectedFeedback) {
    return {
      ok: false,
      reason: "result-feedback-mismatch",
      detail: `Result ${name} feedback_id is ${JSON.stringify(actualFeedback)}, expected ${JSON.stringify(expectedFeedback)}.`,
    };
  }
  return { ok: true, data: rec };
}

async function readAndVerifyRuleResult(
  canonicalFile: string,
  rule: Rule,
  worker: Worker,
): Promise<ResultCheck> {
  const name = worker.result;
  if (typeof name !== "string" || !name || name !== basename(name) || name.startsWith(".")) {
    return { ok: false, reason: "missing-result", detail: `Rule ${rule.id} worker has no valid result filename.` };
  }
  let saved: unknown;
  try {
    saved = JSON.parse(await readFile(join(dirname(canonicalFile), name), "utf8"));
  } catch (error) {
    return { ok: false, reason: "unreadable-result", detail: `Result file ${name} is not readable JSON: ${(error as Error).message}` };
  }
  if (!isObject(saved)) {
    return { ok: false, reason: "invalid-result", detail: `Result file ${name} must be a JSON object.` };
  }
  const rec = saved as Record<string, unknown>;
  if (rec.outcome !== "complete") {
    return { ok: false, reason: "result-not-complete", detail: `Result ${name} outcome is ${JSON.stringify(rec.outcome)}, expected "complete".` };
  }
  if (rec.rule !== undefined && rec.rule !== rule.id) {
    return { ok: false, reason: "result-rule-mismatch", detail: `Result ${name} rule is ${JSON.stringify(rec.rule)}, expected ${JSON.stringify(rule.id)}.` };
  }
  const expectedRole = rule.kind === "improve" ? "improve" : rule.kind === "backlog" ? "backlog" : null;
  if (typeof rec.role !== "string" || (expectedRole ? rec.role !== expectedRole : !ruleResultRoles.includes(rec.role))) {
    return {
      ok: false,
      reason: "result-role-mismatch",
      detail: `Result ${name} role is ${JSON.stringify(rec.role)}, expected ${expectedRole ?? ruleResultRoles.join(" or ")}.`,
    };
  }
  const updatedAt = typeof rec.updated_at === "string" ? Date.parse(rec.updated_at) : Number.NaN;
  if (!Number.isFinite(updatedAt)) {
    return { ok: false, reason: "result-missing-timestamp", detail: `Result ${name} has no valid updated_at timestamp.` };
  }
  if (worker.launched_at) {
    const launchedAt = Date.parse(worker.launched_at);
    if (Number.isFinite(launchedAt) && updatedAt < launchedAt) {
      return { ok: false, reason: "stale-result", detail: `Result ${name} updated_at precedes launch (${worker.launched_at}).` };
    }
  }
  if (rule.last_run_at) {
    const lastRunAt = Date.parse(rule.last_run_at);
    if (Number.isFinite(lastRunAt) && updatedAt <= lastRunAt) {
      return { ok: false, reason: "stale-result", detail: `Result ${name} updated_at (${rec.updated_at}) is not newer than last_run_at (${rule.last_run_at}).` };
    }
  }
  return { ok: true, data: rec };
}

type IdleCheck = { ok: true } | { ok: false; reason: string; detail: string };

async function verifyWorkerIdle(
  worker: Worker,
  block: RexBlock,
  attentionItems: { session: string; pane: string | null }[],
  wakeStateFn: (session: string) => Promise<"idle" | "busy" | "stale">,
): Promise<IdleCheck> {
  if (block.watcher_armed === true || hasActiveWatcherCommand(block.command)) {
    return { ok: false, reason: "watcher-active", detail: `Pane ${block.block_id} has an active watcher.` };
  }
  if (block.busy === true) {
    return { ok: false, reason: "worker-busy", detail: `Pane ${block.block_id} reports active work.` };
  }
  const sid = sessionID(worker.session);
  if (!sid) {
    return { ok: false, reason: "missing-session", detail: `Worker has no valid Copilot session UUID to verify idle state.` };
  }
  if (attentionItems.some((item) => item.session === sid || (item.pane !== null && item.pane === block.block_id))) {
    return { ok: false, reason: "pending-attention", detail: `Worker session ${sid} has an open attention prompt.` };
  }
  const state = await wakeStateFn(sid);
  if (state === "busy") {
    return { ok: false, reason: "worker-busy", detail: `Worker session ${sid} is busy.` };
  }
  if (state === "stale") {
    return { ok: false, reason: "session-stale", detail: `Worker session ${sid} has no live idle Copilot process.` };
  }
  return { ok: true };
}

type ClaimOwner = { kind: "task"; id: string; role: string } | { kind: "rule"; id: string; role: "rule" };

const sameOwner = (a: ClaimOwner, b: ClaimOwner) => a.kind === b.kind && a.id === b.id && a.role === b.role;

function buildClaims(factory: Factory, snapshot: RexSnapshot) {
  const windowIds = snapshot.windows.map((w) => w.window_id);
  const blockIds = snapshot.blocks.map((b) => b.block_id);
  const blockClaims = new Map<string, ClaimOwner[]>();
  const windowClaims = new Map<string, ClaimOwner[]>();
  const add = (map: Map<string, ClaimOwner[]>, id: string, owner: ClaimOwner) => {
    const list = map.get(id) ?? [];
    list.push(owner);
    map.set(id, list);
  };
  const register = (worker: Worker | null | undefined, owner: ClaimOwner) => {
    if (!worker) return;
    if (worker.pane) {
      const r = resolveUniqueId(worker.pane, blockIds);
      if (r.status === "found") add(blockClaims, r.id, owner);
    }
    if (worker.window) {
      const r = resolveUniqueId(worker.window, windowIds);
      if (r.status === "found") add(windowClaims, r.id, owner);
    }
  };
  for (const task of factory.tasks ?? []) {
    for (const [role, worker] of Object.entries(task.workers ?? {})) {
      register(worker, { kind: "task", id: task.id, role });
    }
  }
  for (const rule of factory.rules ?? []) {
    register(rule.worker, { kind: "rule", id: rule.id, role: "rule" });
  }
  return { blockClaims, windowClaims };
}

async function detectStrayCandidates(
  snapshot: RexSnapshot,
  rex: RexClient,
  claims: ReturnType<typeof buildClaims>,
  protectedWindows: Set<string>,
  minLaunchMs: number | null,
  worktreePath: string | null,
  briefs: string[],
): Promise<StrayCandidate[]> {
  if (snapshot.sessionGone || !snapshot.sessionId || minLaunchMs === null) return [];
  const canonicalWorktree = worktreePath ? real(worktreePath) : null;
  const exactBriefs = briefs.filter(Boolean);
  if (!canonicalWorktree && exactBriefs.length === 0) return [];

  const blocksByWindow = new Map<string, RexBlock[]>();
  for (const block of snapshot.blocks) {
    const list = blocksByWindow.get(block.window_id) ?? [];
    list.push(block);
    blocksByWindow.set(block.window_id, list);
  }

  const candidates: StrayCandidate[] = [];
  for (const win of snapshot.windows) {
    if (protectedWindows.has(win.window_id)) continue;
    if (claims.windowClaims.has(win.window_id)) continue;
    const blocks = blocksByWindow.get(win.window_id) ?? [];
    if (blocks.some((b) => claims.blockClaims.has(b.block_id) || isFactoryOwnedCommand(b.command))) continue;

    const winTs = rexIdTimestampMs(win.window_id);
    if (winTs === null || winTs <= minLaunchMs) continue;

    let evidence: string | null = null;
    for (const block of blocks) {
      const inspected = await rex.inspectBlock(snapshot.sessionId, block.block_id);
      const captured = await rex.captureBlock(snapshot.sessionId, block.block_id);
      const inspectedCwd = typeof inspected?.cwd === "string" ? inspected.cwd : block.cwd;
      if (canonicalWorktree && inspectedCwd && real(inspectedCwd) === canonicalWorktree) {
        evidence = `block ${block.block_id} cwd matches task worktree ${canonicalWorktree}`;
        break;
      }
      const textSources = [
        typeof inspected?.command === "string" ? inspected.command : "",
        block.command ?? "",
        captured ?? "",
      ].join("\n");
      const matchedBrief = exactBriefs.find((b) => textSources.includes(b));
      if (matchedBrief) {
        evidence = `block ${block.block_id} references brief ${matchedBrief}`;
        break;
      }
      if (canonicalWorktree && textSources.includes(canonicalWorktree)) {
        evidence = `block ${block.block_id} references task worktree ${canonicalWorktree}`;
        break;
      }
    }
    if (evidence) {
      candidates.push({
        window: win.window_id,
        panes: blocks.map((b) => b.block_id).sort(),
        reason: "stray-window-candidate",
        detail: evidence,
      });
    }
  }
  return candidates.sort((a, b) => a.window.localeCompare(b.window));
}

function sortKept(kept: KeptPane[]) {
  return [...kept].sort((a, b) =>
    a.role.localeCompare(b.role) || (a.pane ?? "").localeCompare(b.pane ?? "") || (a.window ?? "").localeCompare(b.window ?? ""));
}

type PlannedAction = {
  eligibleLive: Map<string, { role: string; windowId: string }>;
  windowCloses: { windowId: string; blockIds: string[] }[];
  blockCloses: { blockId: string; windowId: string; role: string }[];
  settleRoles: Set<string>;
  kept: KeptPane[];
  strayCandidates: StrayCandidate[];
  worktreePlan: WorktreePreflightOk | null;
  worktreeDisposition: WorktreeDisposition | null;
};

async function planRelease(
  canonicalFile: string,
  factory: Factory,
  parsed: Exclude<ParsedReleaseArgs, { help: true }>,
  snapshot: RexSnapshot,
  deps: Required<Pick<ReleaseDeps, "rex" | "wakeState" | "openAttention" | "env" | "cwd" | "preflightWorktree" | "gitCheckCleanAndReachable" | "resolveProjectCwd">>,
): Promise<{ plan: PlannedAction; task: Task | null; rule: Rule | null }> {
  const blockById = new Map(snapshot.blocks.map((b) => [b.block_id, b]));
  const blocksByWindow = new Map<string, RexBlock[]>();
  for (const block of snapshot.blocks) {
    const list = blocksByWindow.get(block.window_id) ?? [];
    list.push(block);
    blocksByWindow.set(block.window_id, list);
  }
  const blockIds = snapshot.blocks.map((b) => b.block_id);
  const windowIds = snapshot.windows.map((w) => w.window_id);
  const claims = buildClaims(factory, snapshot);

  const protectedPanes = new Set<string>();
  const protectedWindows = new Set<string>();
  const markProtectedPane = (stored: string | null | undefined) => {
    if (!stored) return;
    const r = resolveUniqueId(stored, blockIds);
    if (r.status === "found") {
      protectedPanes.add(r.id);
      const blk = blockById.get(r.id);
      if (blk) protectedWindows.add(blk.window_id);
    }
  };
  markProtectedPane(deps.env.REX_BLOCK);
  markProtectedPane(lockOwner(lockPath(canonicalFile)).pane);
  for (const block of snapshot.blocks) {
    if (isFactoryOwnedCommand(block.command)) {
      protectedPanes.add(block.block_id);
      protectedWindows.add(block.window_id);
    }
  }

  let attentionItems: { session: string; pane: string | null }[] = [];
  if (!snapshot.sessionGone && blockIds.length > 0) {
    try {
      attentionItems = await deps.openAttention(canonicalFile, { panes: blockIds });
    } catch {
      attentionItems = [];
    }
  }

  const eligibleLive = new Map<string, { role: string; windowId: string }>();
  const settleRoles = new Set<string>();
  const kept: KeptPane[] = [];

  if (parsed.selector.kind === "task") {
    const task = factory.tasks.find((t) => t.id === parsed.selector.id) ?? null;
    if (!task) throw new Error(`Unknown task: ${parsed.selector.id}`);

    const pendingFeedback = Boolean(task.feedback && task.feedback.acknowledged_id !== task.feedback.id);
    const taskBlocked = task.state === "blocked";

    // Read accepted worker.result events once (advisory corroboration only).
    await readEventLog(canonicalFile, ['"worker.result"']).catch(() => []);

    const briefs: string[] = [];
    const launchTimes: number[] = [];

    for (const role of parsed.roles) {
      const worker = task.workers?.[role as WorkerRole];
      if (!worker) continue;
      if (worker.brief) briefs.push(worker.brief);
      if (worker.launched_at) {
        const ts = Date.parse(worker.launched_at);
        if (Number.isFinite(ts)) launchTimes.push(ts);
      } else {
        const idTs = (worker.window ? rexIdTimestampMs(worker.window) : null)
          ?? (worker.pane ? rexIdTimestampMs(worker.pane) : null);
        if (idTs !== null) launchTimes.push(idTs);
      }

      if (taskBlocked) {
        kept.push({ role, pane: worker.pane ?? null, window: worker.window ?? null, reason: "task-blocked", detail: "Blocked tasks keep their panes." });
        continue;
      }
      if (pendingFeedback) {
        kept.push({ role, pane: worker.pane ?? null, window: worker.window ?? null, reason: "pending-feedback", detail: "Pending dashboard feedback must be reconciled first." });
        continue;
      }

      const paneRes = worker.pane && !snapshot.sessionGone ? resolveUniqueId(worker.pane, blockIds) : { status: "absent" as const };
      const winRes = worker.window && !snapshot.sessionGone ? resolveUniqueId(worker.window, windowIds) : { status: "absent" as const };

      if (paneRes.status === "ambiguous") {
        kept.push({ role, pane: worker.pane ?? null, window: worker.window ?? null, reason: "ambiguous-id", detail: `Pane ${worker.pane} matched multiple live blocks: ${paneRes.matches.join(", ")}.` });
        continue;
      }
      if (winRes.status === "ambiguous") {
        kept.push({ role, pane: worker.pane ?? null, window: worker.window ?? null, reason: "ambiguous-id", detail: `Window ${worker.window} matched multiple live windows: ${winRes.matches.join(", ")}.` });
        continue;
      }

      if (paneRes.status === "absent" && (Boolean(worker.pane) || winRes.status === "absent")) {
        // Worker pane is absent from Rex (even if its shared window still has sibling panes).
        if (worker.status === "closed" && worker.closed_at) continue;
        if (worker.status === "closed" || worker.status === "idle" || task.state === "resolved") {
          settleRoles.add(role);
        } else if (role === "investigation") {
          const resCheck = await readAndVerifyTaskResult(canonicalFile, task, role, worker);
          if (resCheck.ok) settleRoles.add(role);
          else kept.push({ role, pane: worker.pane ?? null, window: worker.window ?? null, reason: resCheck.reason, detail: resCheck.detail });
        } else {
          kept.push({ role, pane: worker.pane ?? null, window: worker.window ?? null, reason: "worker-absent-unresolved", detail: "Worker pane is absent while task is not resolved." });
        }
        continue;
      }

      if (paneRes.status !== "found") {
        kept.push({ role, pane: worker.pane ?? null, window: winRes.status === "found" ? winRes.id : (worker.window ?? null), reason: "missing-pane-id", detail: "Window is live but worker has no live pane ID to verify safely." });
        continue;
      }

      const block = blockById.get(paneRes.id)!;
      if (winRes.status === "found" && block.window_id !== winRes.id) {
        kept.push({ role, pane: block.block_id, window: winRes.id, reason: "window-mismatch", detail: `Pane ${block.block_id} belongs to ${block.window_id}, not ${winRes.id}.` });
        continue;
      }
      if (protectedPanes.has(block.block_id)) {
        kept.push({ role, pane: block.block_id, window: block.window_id, reason: "protected-pane", detail: "Pane is protected (current, coordinator, or factory-owned)." });
        continue;
      }
      const thisOwner: ClaimOwner = { kind: "task", id: task.id, role };
      const otherOwners = (claims.blockClaims.get(block.block_id) ?? []).filter((o) => !sameOwner(o, thisOwner));
      if (otherOwners.length > 0) {
        kept.push({ role, pane: block.block_id, window: block.window_id, reason: "shared-with-other-owner", detail: `Pane ${block.block_id} is also claimed by another owner.` });
        continue;
      }

      if (role === "investigation") {
        const resCheck = await readAndVerifyTaskResult(canonicalFile, task, role, worker);
        if (!resCheck.ok) {
          kept.push({ role, pane: block.block_id, window: block.window_id, reason: resCheck.reason, detail: resCheck.detail });
          continue;
        }
        const idleCheck = await verifyWorkerIdle(worker, block, attentionItems, deps.wakeState);
        if (!idleCheck.ok) {
          kept.push({ role, pane: block.block_id, window: block.window_id, reason: idleCheck.reason, detail: idleCheck.detail });
          continue;
        }
        eligibleLive.set(block.block_id, { role, windowId: block.window_id });
        continue;
      }

      // implementation or review
      if (task.state !== "resolved") {
        if (!parsed.forceClose) {
          kept.push({ role, pane: block.block_id, window: block.window_id, reason: "task-not-resolved", detail: `Task ${task.id} is in state ${task.state}; pass --force-close only with explicit operator authorization.` });
          continue;
        }
        const idleCheck = await verifyWorkerIdle(worker, block, attentionItems, deps.wakeState);
        if (!idleCheck.ok) {
          kept.push({ role, pane: block.block_id, window: block.window_id, reason: idleCheck.reason, detail: idleCheck.detail });
          continue;
        }
        eligibleLive.set(block.block_id, { role, windowId: block.window_id });
        continue;
      }

      // Task is resolved
      if (task.resolution?.outcome === "merged") {
        const hasMergeCommit = typeof task.details?.merge_commit === "string" && /^[0-9a-f]{40}$/i.test(task.details.merge_commit);
        let resultMerged = false;
        if (worker.result) {
          const resCheck = await readAndVerifyTaskResult(canonicalFile, task, role, worker);
          if (resCheck.ok && resCheck.data.merged === true) resultMerged = true;
        }
        if (!hasMergeCommit && !resultMerged) {
          kept.push({ role, pane: block.block_id, window: block.window_id, reason: "missing-merge-evidence", detail: "Merged resolution requires details.merge_commit or verified merged result." });
          continue;
        }
        const idleCheck = await verifyWorkerIdle(worker, block, attentionItems, deps.wakeState);
        if (!idleCheck.ok) {
          kept.push({ role, pane: block.block_id, window: block.window_id, reason: idleCheck.reason, detail: idleCheck.detail });
          continue;
        }
        eligibleLive.set(block.block_id, { role, windowId: block.window_id });
      } else {
        // Non-merge resolution: already-fixed, duplicate, invalid, cancelled, completed
        const idleCheck = await verifyWorkerIdle(worker, block, attentionItems, deps.wakeState);
        if (!idleCheck.ok) {
          kept.push({ role, pane: block.block_id, window: block.window_id, reason: idleCheck.reason, detail: idleCheck.detail });
          continue;
        }
        if (task.worktree?.path && existsSync(task.worktree.path)) {
          const wtCheck = deps.gitCheckCleanAndReachable(task.worktree.path);
          if (!wtCheck.ok) {
            kept.push({ role, pane: block.block_id, window: block.window_id, reason: wtCheck.reason, detail: wtCheck.detail });
            continue;
          }
        }
        eligibleLive.set(block.block_id, { role, windowId: block.window_id });
      }
    }

    const { windowCloses, blockCloses } = groupCloses(eligibleLive, blocksByWindow, protectedWindows);

    // Worktree disposition (only for --task)
    let worktreePlan: WorktreePreflightOk | null = null;
    let worktreeDisposition: WorktreeDisposition | null = null;
    if (task.worktree?.path) {
      const wtPath = task.worktree.path;
      const canonicalWt = real(wtPath);
      const otherUsers = factory.tasks.filter((t) => t.id !== task.id && t.worktree?.path && real(t.worktree.path) === canonicalWt);
      const remainingLiveWorkers = Object.entries(task.workers ?? {}).filter(([r, w]) => {
        if (!w) return false;
        if (kept.some((k) => k.role === r)) return true;
        if (parsed.roles.includes(r)) return false;
        // Unselected role: check if still live in Rex or running
        if (w.status === "running") return true;
        if (!snapshot.sessionGone && w.pane && resolveUniqueId(w.pane, blockIds).status === "found") return true;
        return false;
      });

      if (taskBlocked) {
        worktreeDisposition = { path: wtPath, branch: null, removed: false, branch_deleted: false, reason: "task-blocked", detail: "Blocked task retains its worktree." };
      } else if (pendingFeedback) {
        worktreeDisposition = { path: wtPath, branch: null, removed: false, branch_deleted: false, reason: "pending-feedback", detail: "Pending feedback retains worktree." };
      } else if (task.state !== "resolved") {
        worktreeDisposition = { path: wtPath, branch: null, removed: false, branch_deleted: false, reason: "task-not-resolved", detail: "Worktree deletion requires resolved task (force-close never deletes worktrees)." };
      } else if (task.worktree.created_by_run !== true) {
        worktreeDisposition = { path: wtPath, branch: null, removed: false, branch_deleted: false, reason: "not-created-by-run", detail: "Reused worktree (created_by_run: false) is never deleted." };
      } else if (otherUsers.length > 0) {
        worktreeDisposition = { path: wtPath, branch: null, removed: false, branch_deleted: false, reason: "shared-worktree", detail: `Worktree is also referenced by task ${otherUsers.map((t) => t.id).join(", ")}.` };
      } else if (remainingLiveWorkers.length > 0) {
        worktreeDisposition = { path: wtPath, branch: null, removed: false, branch_deleted: false, reason: "worker-still-active", detail: `Worktree still has active or kept worker(s): ${remainingLiveWorkers.map(([r]) => r).join(", ")}.` };
      } else if (!existsSync(wtPath)) {
        worktreeDisposition = { path: wtPath, branch: null, removed: false, branch_deleted: false, reason: "already-absent", detail: "Worktree directory is already absent." };
      } else {
        const projectCwd = deps.resolveProjectCwd(wtPath) ?? deps.cwd;
        const pre = deps.preflightWorktree(projectCwd, wtPath, {
          mergedPr: task.resolution?.outcome === "merged" && task.pr ? task.pr : undefined,
          exactMergedPrTip: true,
          detachedReview: task.pr != null && !ownsPr(task),
          callerCwd: deps.cwd,
        });
        if (pre.ok) {
          worktreePlan = pre;
          worktreeDisposition = {
            path: pre.path,
            branch: pre.branch,
            removed: false,
            branch_deleted: false,
            reason: parsed.dryRun ? "would-delete" : "planned-delete",
          };
        } else {
          worktreeDisposition = {
            path: pre.path,
            branch: pre.branch,
            removed: false,
            branch_deleted: false,
            reason: pre.reason,
            detail: pre.message,
          };
        }
      }
    }

    const minLaunchMs = launchTimes.length > 0 ? Math.min(...launchTimes) : null;
    const strayCandidates = await detectStrayCandidates(
      snapshot,
      deps.rex,
      claims,
      protectedWindows,
      minLaunchMs,
      task.worktree?.path ?? null,
      briefs,
    );

    return {
      task,
      rule: null,
      plan: {
        eligibleLive,
        windowCloses,
        blockCloses,
        settleRoles,
        kept: sortKept(kept),
        strayCandidates,
        worktreePlan,
        worktreeDisposition,
      },
    };
  }

  // Rule selector
  const rule = (factory.rules ?? []).find((r) => r.id === parsed.selector.id) ?? null;
  if (!rule) throw new Error(`Unknown rule: ${parsed.selector.id}`);

  const worker = rule.worker;
  const briefs: string[] = [];
  let minLaunchMs: number | null = null;

  if (worker) {
    if (worker.brief) briefs.push(worker.brief);
    if (worker.launched_at) {
      const ts = Date.parse(worker.launched_at);
      if (Number.isFinite(ts)) minLaunchMs = ts;
    }

    const paneRes = worker.pane && !snapshot.sessionGone ? resolveUniqueId(worker.pane, blockIds) : { status: "absent" as const };
    const winRes = worker.window && !snapshot.sessionGone ? resolveUniqueId(worker.window, windowIds) : { status: "absent" as const };

    if (paneRes.status === "ambiguous") {
      kept.push({ role: "rule", pane: worker.pane ?? null, window: worker.window ?? null, reason: "ambiguous-id", detail: `Pane ${worker.pane} matched multiple live blocks.` });
    } else if (winRes.status === "ambiguous") {
      kept.push({ role: "rule", pane: worker.pane ?? null, window: worker.window ?? null, reason: "ambiguous-id", detail: `Window ${worker.window} matched multiple live windows.` });
    } else if (paneRes.status === "absent" && (Boolean(worker.pane) || winRes.status === "absent")) {
      if (!(worker.status === "closed" && worker.closed_at)) {
        if (worker.status === "closed" || worker.status === "idle") {
          settleRoles.add("rule");
        } else {
          const resCheck = await readAndVerifyRuleResult(canonicalFile, rule, worker);
          if (resCheck.ok) settleRoles.add("rule");
          else kept.push({ role: "rule", pane: worker.pane ?? null, window: worker.window ?? null, reason: resCheck.reason, detail: resCheck.detail });
        }
      }
    } else if (paneRes.status !== "found") {
      kept.push({ role: "rule", pane: worker.pane ?? null, window: winRes.status === "found" ? winRes.id : (worker.window ?? null), reason: "missing-pane-id", detail: "Window is live but rule worker has no live pane ID." });
    } else {
      const block = blockById.get(paneRes.id)!;
      const thisOwner: ClaimOwner = { kind: "rule", id: rule.id, role: "rule" };
      const otherOwners = (claims.blockClaims.get(block.block_id) ?? []).filter((o) => !sameOwner(o, thisOwner));
      if (winRes.status === "found" && block.window_id !== winRes.id) {
        kept.push({ role: "rule", pane: block.block_id, window: winRes.id, reason: "window-mismatch", detail: `Pane ${block.block_id} belongs to ${block.window_id}, not ${winRes.id}.` });
      } else if (protectedPanes.has(block.block_id)) {
        kept.push({ role: "rule", pane: block.block_id, window: block.window_id, reason: "protected-pane", detail: "Pane is protected." });
      } else if (otherOwners.length > 0) {
        kept.push({ role: "rule", pane: block.block_id, window: block.window_id, reason: "shared-with-other-owner", detail: "Pane is claimed by another owner." });
      } else {
        const resCheck = await readAndVerifyRuleResult(canonicalFile, rule, worker);
        if (!resCheck.ok) {
          kept.push({ role: "rule", pane: block.block_id, window: block.window_id, reason: resCheck.reason, detail: resCheck.detail });
        } else {
          const idleCheck = await verifyWorkerIdle(worker, block, attentionItems, deps.wakeState);
          if (!idleCheck.ok) {
            kept.push({ role: "rule", pane: block.block_id, window: block.window_id, reason: idleCheck.reason, detail: idleCheck.detail });
          } else {
            eligibleLive.set(block.block_id, { role: "rule", windowId: block.window_id });
          }
        }
      }
    }
  }

  const { windowCloses, blockCloses } = groupCloses(eligibleLive, blocksByWindow, protectedWindows);
  const strayCandidates = await detectStrayCandidates(
    snapshot,
    deps.rex,
    claims,
    protectedWindows,
    minLaunchMs,
    null,
    briefs,
  );

  return {
    task: null,
    rule,
    plan: {
      eligibleLive,
      windowCloses,
      blockCloses,
      settleRoles,
      kept: sortKept(kept),
      strayCandidates,
      worktreePlan: null,
      worktreeDisposition: null,
    },
  };
}

function groupCloses(
  eligibleLive: Map<string, { role: string; windowId: string }>,
  blocksByWindow: Map<string, RexBlock[]>,
  protectedWindows: Set<string>,
) {
  const byWin = new Map<string, { blockId: string; role: string }[]>();
  for (const [blockId, info] of eligibleLive) {
    const list = byWin.get(info.windowId) ?? [];
    list.push({ blockId, role: info.role });
    byWin.set(info.windowId, list);
  }
  const windowCloses: { windowId: string; blockIds: string[] }[] = [];
  const blockCloses: { blockId: string; windowId: string; role: string }[] = [];

  for (const windowId of [...byWin.keys()].sort()) {
    const selected = byWin.get(windowId)!.sort((a, b) => a.blockId.localeCompare(b.blockId));
    const allInWindow = blocksByWindow.get(windowId) ?? [];
    const allEligible =
      !protectedWindows.has(windowId) &&
      allInWindow.length > 0 &&
      allInWindow.every((b) => eligibleLive.has(b.block_id));
    if (allEligible) {
      windowCloses.push({ windowId, blockIds: selected.map((s) => s.blockId) });
    } else {
      for (const item of selected) {
        blockCloses.push({ blockId: item.blockId, windowId, role: item.role });
      }
    }
  }
  blockCloses.sort((a, b) => a.blockId.localeCompare(b.blockId));
  return { windowCloses, blockCloses };
}

function formatDryRunReason(plan: PlannedAction): string {
  const parts: string[] = [];
  if (plan.windowCloses.length > 0) parts.push(`windows=${plan.windowCloses.map((w) => w.windowId).join(",")}`);
  if (plan.blockCloses.length > 0) parts.push(`panes=${plan.blockCloses.map((b) => b.blockId).join(",")}`);
  if (plan.settleRoles.size > 0) parts.push(`settle=${[...plan.settleRoles].sort().join(",")}`);
  if (plan.worktreePlan) parts.push(`worktree=${plan.worktreePlan.path}`);
  if (parts.length > 0) return `dry-run:would-release:${parts.join(";")}`;
  if (plan.kept.length > 0) return `dry-run:kept:${plan.kept.map((k) => `${k.role}:${k.reason}`).join(",")}`;
  return "dry-run:noop";
}

export async function runRelease(
  parsed: Exclude<ParsedReleaseArgs, { help: true }>,
  rawDeps: ReleaseDeps = {},
): Promise<{ output: ReleaseOutput; exitCode: number; stderr?: string }> {
  const deps = {
    rex: rawDeps.rex ?? createRexClient(),
    wakeState: rawDeps.wakeState ?? sessionWakeState,
    openAttention: rawDeps.openAttention ?? ((file: string, opts: { panes: string[] }) => openAttention(file, opts)),
    env: rawDeps.env ?? process.env,
    now: rawDeps.now ?? (() => new Date()),
    cwd: rawDeps.cwd ?? process.cwd(),
    preflightWorktree: rawDeps.preflightWorktree ?? preflightRemoveByPath,
    executeWorktree: rawDeps.executeWorktree ?? executeRemoveByPath,
    gitCheckCleanAndReachable: rawDeps.gitCheckCleanAndReachable ?? defaultGitCheckCleanAndReachable,
    resolveProjectCwd: rawDeps.resolveProjectCwd ?? defaultResolveProjectCwd,
  };

  if (parsed.dryRun) {
    try {
      const canonicalFile = real(parsed.file);
      const text = await readFile(canonicalFile, "utf8");
      const factory: Factory = JSON.parse(text);
      validate(factory);
      const snapshot: RexSnapshot = factory.rex_session
        ? await deps.rex.snapshot(factory.rex_session)
        : { sessionGone: true, sessionId: null, windows: [], blocks: [] };
      assertConsistentSnapshot(snapshot);
      const { plan, task } = await planRelease(canonicalFile, factory, parsed, snapshot, deps);
      return {
        exitCode: 0,
        output: {
          status: "dry-run",
          reason: formatDryRunReason(plan),
          closed_panes: [],
          closed_windows: [],
          kept: plan.kept,
          stray_candidates: plan.strayCandidates,
          worktree: plan.worktreeDisposition,
          revision: task ? (task.revision ?? 0) : null,
        },
      };
    } catch (error) {
      const msg = (error as Error).message;
      const reason = error instanceof SnapshotError ? error.code : "operational-error";
      return {
        exitCode: 1,
        stderr: msg,
        output: {
          status: "error",
          reason,
          closed_panes: [],
          closed_windows: [],
          kept: [],
          stray_candidates: [],
          worktree: null,
          revision: null,
        },
      };
    }
  }

  try {
    return await withWriteLock(parsed.file, async (canonicalFile) => {
      const originalText = await readFile(canonicalFile, "utf8");
      const factory: Factory = JSON.parse(originalText);
      validate(factory);
      const snapshot: RexSnapshot = factory.rex_session
        ? await deps.rex.snapshot(factory.rex_session)
        : { sessionGone: true, sessionId: null, windows: [], blocks: [] };
      assertConsistentSnapshot(snapshot);

      const { plan, task, rule } = await planRelease(canonicalFile, factory, parsed, snapshot, deps);
      const revisionBefore = task ? (task.revision ?? 0) : null;

      const hasEffects =
        plan.windowCloses.length > 0 ||
        plan.blockCloses.length > 0 ||
        plan.settleRoles.size > 0 ||
        plan.worktreePlan !== null;

      if (!hasEffects) {
        const status: ReleaseStatus = plan.kept.length > 0 ? "kept" : "noop";
        const reason = plan.kept.length > 0
          ? `kept:${plan.kept.map((k) => `${k.role}:${k.reason}`).join(",")}`
          : "nothing-to-release";
        return {
          exitCode: 0,
          output: {
            status,
            reason,
            closed_panes: [],
            closed_windows: [],
            kept: plan.kept,
            stray_candidates: plan.strayCandidates,
            worktree: plan.worktreeDisposition,
            revision: revisionBefore,
          },
        };
      }

      const nowIso = deps.now().toISOString();
      let workingText = originalText;
      let workingFactory: Factory = structuredClone(factory);

      // Record planned release before executing Rex/Git side effects (task only).
      if (task) {
        const targetTask = workingFactory.tasks.find((t) => t.id === task.id)!;
        targetTask.details = {
          ...(targetTask.details ?? {}),
          release_plan: {
            at: nowIso,
            windows: plan.windowCloses.map((w) => w.windowId),
            panes: [
              ...plan.windowCloses.flatMap((w) => w.blockIds),
              ...plan.blockCloses.map((b) => b.blockId),
            ].sort(),
            worktree: plan.worktreePlan?.path ?? null,
          },
        };
        await saveFactory(canonicalFile, workingText, workingFactory);
        workingText = await readFile(canonicalFile, "utf8");
      }

      const attemptedWindows = new Set<string>();
      const attemptedBlocks = new Set<string>();
      const blockToRole = new Map<string, string>();
      for (const [blockId, info] of plan.eligibleLive) blockToRole.set(blockId, info.role);
      const failures: string[] = [];

      // Recheck membership at the close boundary and execute closes.
      if (!snapshot.sessionGone && snapshot.sessionId && (plan.windowCloses.length > 0 || plan.blockCloses.length > 0)) {
        const sessionId = snapshot.sessionId;
        for (const wc of plan.windowCloses) {
          try {
            const fresh = await deps.rex.snapshot(sessionId);
            const currentWinBlocks = fresh.blocks.filter((b) => b.window_id === wc.windowId).map((b) => b.block_id);
            if (fresh.sessionGone || !fresh.windows.some((w) => w.window_id === wc.windowId)) {
              attemptedWindows.add(wc.windowId);
              for (const b of wc.blockIds) attemptedBlocks.add(b);
              continue;
            }
            const plannedSet = new Set(wc.blockIds);
            const unchanged = currentWinBlocks.length > 0 && currentWinBlocks.every((id) => plannedSet.has(id));
            if (unchanged) {
              await deps.rex.closeWindow(sessionId, wc.windowId);
              attemptedWindows.add(wc.windowId);
              for (const b of wc.blockIds) attemptedBlocks.add(b);
            } else {
              // Membership changed at the close boundary: fall back to exact block closes.
              for (const blockId of wc.blockIds) {
                if (!currentWinBlocks.includes(blockId)) {
                  attemptedBlocks.add(blockId);
                  continue;
                }
                try {
                  await deps.rex.closeBlock(sessionId, blockId);
                  attemptedBlocks.add(blockId);
                } catch (error) {
                  failures.push(`close block ${blockId}: ${(error as Error).message}`);
                }
              }
            }
          } catch (error) {
            failures.push(`close window ${wc.windowId}: ${(error as Error).message}`);
          }
        }

        for (const bc of plan.blockCloses) {
          try {
            const fresh = await deps.rex.snapshot(sessionId);
            if (!fresh.sessionGone && fresh.blocks.some((b) => b.block_id === bc.blockId)) {
              await deps.rex.closeBlock(sessionId, bc.blockId);
            }
            attemptedBlocks.add(bc.blockId);
          } catch (error) {
            failures.push(`close block ${bc.blockId}: ${(error as Error).message}`);
          }
        }
      }

      // Verify absences after closes.
      const confirmedPanes = new Set<string>();
      const confirmedWindows = new Set<string>();
      if (attemptedBlocks.size > 0 || attemptedWindows.size > 0) {
        try {
          const after = snapshot.sessionId
            ? await deps.rex.snapshot(snapshot.sessionId)
            : { sessionGone: true, sessionId: null, windows: [], blocks: [] };
          const liveBlockIds = new Set(after.blocks.map((b) => b.block_id));
          const liveWindowIds = new Set(after.windows.map((w) => w.window_id));
          for (const b of attemptedBlocks) {
            if (after.sessionGone || !liveBlockIds.has(b)) confirmedPanes.add(b);
            else failures.push(`pane ${b} still present after close`);
          }
          for (const w of attemptedWindows) {
            if (after.sessionGone || !liveWindowIds.has(w)) confirmedWindows.add(w);
            else failures.push(`window ${w} still present after close`);
          }
        } catch (error) {
          failures.push(`verify after close: ${(error as Error).message}`);
        }
      }

      // Determine confirmed closed roles.
      const confirmedRoles = new Set<string>(plan.settleRoles);
      for (const b of confirmedPanes) {
        const role = blockToRole.get(b);
        if (role) confirmedRoles.add(role);
      }

      // Execute worktree deletion only if eligible and no close failed.
      let worktreeOut: WorktreeDisposition | null = plan.worktreeDisposition;
      if (plan.worktreePlan) {
        if (failures.length > 0) {
          worktreeOut = {
            path: plan.worktreePlan.path,
            branch: plan.worktreePlan.branch,
            removed: false,
            branch_deleted: false,
            reason: "skipped-after-pane-failure",
            detail: "Skipped worktree deletion because a pane close failed.",
          };
        } else {
          try {
            const removed = deps.executeWorktree(plan.worktreePlan);
            worktreeOut = {
              path: removed.path,
              branch: removed.branch,
              removed: true,
              branch_deleted: removed.branch_deleted,
              reason: "deleted",
            };
          } catch (error) {
            const msg = (error as Error).message;
            failures.push(`delete worktree ${plan.worktreePlan.path}: ${msg}`);
            worktreeOut = {
              path: plan.worktreePlan.path,
              branch: plan.worktreePlan.branch,
              removed: false,
              branch_deleted: false,
              reason: "delete-failed",
              detail: msg,
            };
          }
        }
      }

      const closedPanesSorted = [...confirmedPanes].sort();
      const closedWindowsSorted = [...confirmedWindows].sort();
      const status: ReleaseStatus = failures.length > 0 ? "partial" : "released";
      const reason = failures.length > 0
        ? `partial:${failures.join("; ")}`
        : "released";

      // Persist confirmed closures in one write.
      let finalRevision = revisionBefore;
      if (task) {
        const targetTask = workingFactory.tasks.find((t) => t.id === task.id)!;
        for (const role of confirmedRoles) {
          const w = targetTask.workers?.[role as WorkerRole];
          if (!w) continue;
          w.status = "closed";
          if (!w.closed_at) w.closed_at = nowIso;
        }
        const details = { ...(targetTask.details ?? {}) };
        delete details.release_plan;
        details.last_release = {
          at: nowIso,
          status,
          closed_panes: closedPanesSorted,
          closed_windows: closedWindowsSorted,
          worktree_removed: worktreeOut?.removed ?? false,
        };
        targetTask.details = details;
        targetTask.updated_at = nowIso;
        targetTask.revision = (targetTask.revision ?? 0) + 1;
        finalRevision = targetTask.revision;
        workingFactory.updated_at = nowIso;
        await saveFactory(canonicalFile, workingText, workingFactory, {
          source: "coordinator",
          events: [{ type: "task.updated", task: targetTask.id, data: { revision: targetTask.revision } }],
        });
      } else if (rule && confirmedRoles.has("rule")) {
        const targetRule = workingFactory.rules.find((r) => r.id === rule.id);
        if (targetRule?.worker) {
          targetRule.worker = {
            ...targetRule.worker,
            status: "closed",
            closed_at: targetRule.worker.closed_at ?? nowIso,
          };
          workingFactory.updated_at = nowIso;
          await saveFactory(canonicalFile, workingText, workingFactory);
        }
      }

      return {
        exitCode: failures.length > 0 ? 1 : 0,
        stderr: failures.length > 0 ? failures.join("\n") : undefined,
        output: {
          status,
          reason,
          closed_panes: closedPanesSorted,
          closed_windows: closedWindowsSorted,
          kept: plan.kept,
          stray_candidates: plan.strayCandidates,
          worktree: worktreeOut,
          revision: finalRevision,
        },
      };
    });
  } catch (error) {
    const msg = (error as Error).message;
    const reason = error instanceof SnapshotError ? error.code : "operational-error";
    return {
      exitCode: 1,
      stderr: msg,
      output: {
        status: "error",
        reason,
        closed_panes: [],
        closed_windows: [],
        kept: [],
        stray_candidates: [],
        worktree: null,
        revision: null,
      },
    };
  }
}

export async function main(argv: string[]) {
  let parsed: ParsedReleaseArgs;
  try {
    parsed = parseReleaseArgs(argv);
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 2;
    return;
  }
  if (parsed.help) {
    console.log(usage);
    process.exitCode = 0;
    return;
  }
  const { output, exitCode, stderr } = await runRelease(parsed);
  if (stderr) console.error(stderr);
  console.log(JSON.stringify(output, null, 2));
  process.exitCode = exitCode;
}
