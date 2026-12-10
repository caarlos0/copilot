import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs, promisify } from "node:util";
import { scanAttention, sessionWakeState } from "./attention.ts";
import { githubResourceURL, isObject, validate, workerRoles, type Factory, type Task, type Worker, type WorkerRole } from "./factory-data.ts";
import { findWorkerBySession, lockOwner, lockPath } from "./gate.ts";
import { sessionID, sessionStateDirectory, yamlField } from "./sessions.ts";
import { alive } from "./state-dir.ts";
import { workerName } from "./worker-name.ts";

const execFileAsync = promisify(execFile);

const MAX_NAME_LENGTH = 100;
const REUSED_PID_TOLERANCE_MS = 5_000;
const REX_TIMEOUT_MS = 10_000;
const PS_TIMEOUT_MS = 5_000;

const REX_SESSION_RE = /^session:[\w-]+$/;
const REX_WINDOW_RE = /^(?:window|win):[\w-]+$/;
const REX_BLOCK_RE = /^block:[\w-]+$/;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/;
const COPILOT_CMD_RE = /(?:^|\/|\s)copilot(?:\s|$)/i;
const LSTART_CMD_RE = /^\s*([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/;

const usage = `Usage: node factory.mjs worker rename FILE --task ID --role ROLE [--name NAME] [--dry-run]

Rename a running worker's Rex tab and submit /rename to its idle Copilot pane.
Coordinator-only; workers are denied. Never writes the factory file or broker log.

  FILE           path to the factory.json file
  --task ID      task ID in FILE
  --role ROLE    investigation, implementation, or review
  --name NAME    one-shot name override (max 100 Unicode characters, single line)
  --dry-run      verify target and print planned action without Rex writes
  -h, --help     print this help

Exit codes:
  0  applied, unchanged, dry-run, or deferred
  1  refused target, operational error, or partial write
  2  invalid usage`;

export type RenameStatus = "applied" | "unchanged" | "dry-run" | "deferred" | "refused" | "partial" | "error";
export type TabStatus = "renamed" | "unchanged" | "would-rename" | "skipped" | "failed";
export type SessionStatus = "submitted" | "unchanged" | "would-submit" | "deferred" | "partial" | "skipped" | "failed";

export type RenameResult = {
  status: RenameStatus;
  reason: string;
  task: string;
  role: WorkerRole;
  name: string | null;
  pane: string | null;
  window: string | null;
  tab_status: TabStatus;
  session_status: SessionStatus;
  pending_reason: string | null;
};

export type ProcessInfo = {
  command: string;
  startedAtMs: number;
};

export type RenameDeps = {
  env?: NodeJS.ProcessEnv;
  sessionStateDir?: string;
  rex?: (args: string[]) => Promise<string>;
  readProcess?: (pid: number) => Promise<ProcessInfo | null>;
  sessionWakeState?: (session: string) => Promise<"idle" | "busy" | "stale">;
  scanAttention?: typeof scanAttention;
  logError?: (message: string) => void;
};

type VerifyTargetResult =
  | { ok: true; currentWindowName: string | null; pid: number }
  | { ok: false; kind: "refused" | "error"; reason: string; detail: string };

type IdleCheckResult =
  | { state: "idle" }
  | { state: "stale" }
  | { state: "deferred"; pendingReason: string };

const errorMessage = (error: unknown) => {
  const err = error as { stderr?: unknown; message?: string };
  const text = typeof err?.stderr === "string" && err.stderr.trim() ? err.stderr.trim() : String(err?.message ?? error);
  return text.split("\n")[0];
};

export function validateName(value: string): string | null {
  if (!value.trim()) return "Name must not be blank.";
  if (CONTROL_CHAR_RE.test(value)) return "Name must be a single line without control characters.";
  if (Array.from(value).length > MAX_NAME_LENGTH) return `Name must be at most ${MAX_NAME_LENGTH} characters.`;
  return null;
}

function refFromGithubURL(url: string, project: string): string {
  const canonical = githubResourceURL(url);
  const parts = new URL(canonical).pathname.split("/");
  const owner = parts[1];
  const repo = parts[2];
  const number = parts[4];
  const slug = `${owner}/${repo}`;
  return slug.toLowerCase() === project.toLowerCase() ? `#${number}` : `${slug}#${number}`;
}

export function resolveDesiredName(
  factory: Pick<Factory, "project">,
  task: Pick<Task, "id" | "title" | "pr" | "issue">,
  worker: Pick<Worker, "name">,
  role: WorkerRole,
  explicitName?: string,
): { ok: true; name: string } | { ok: false; detail: string } {
  if (explicitName !== undefined) {
    const err = validateName(explicitName);
    return err ? { ok: false, detail: err } : { ok: true, name: explicitName };
  }
  if (worker.name != null) {
    const err = validateName(worker.name);
    return err ? { ok: false, detail: `Stored worker name is invalid: ${err}` } : { ok: true, name: worker.name };
  }
  try {
    const ref = task.pr
      ? refFromGithubURL(task.pr, factory.project)
      : task.issue
        ? refFromGithubURL(task.issue, factory.project)
        : task.id;
    const derived = workerName({ role, ref, summary: task.title });
    const err = validateName(derived);
    return err ? { ok: false, detail: `Derived worker name is invalid: ${err}` } : { ok: true, name: derived };
  } catch (error) {
    return { ok: false, detail: `Cannot derive worker name: ${errorMessage(error)}` };
  }
}

async function defaultRex(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("rex", ["--autostart=false", ...args], {
    encoding: "utf8",
    timeout: REX_TIMEOUT_MS,
  });
  return stdout;
}

async function defaultReadProcess(pid: number): Promise<ProcessInfo | null> {
  if (!alive(pid)) return null;
  try {
    const { stdout } = await execFileAsync("ps", ["-o", "lstart=,command=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: PS_TIMEOUT_MS,
      env: { ...process.env, LC_ALL: "C" },
    });
    const line = stdout.trim();
    const match = line.match(LSTART_CMD_RE);
    if (!match) return null;
    const startedAtMs = Date.parse(match[1]);
    if (!Number.isFinite(startedAtMs)) return null;
    return { command: match[2].trim(), startedAtMs };
  } catch {
    return null;
  }
}

function extractProcessPayload(raw: unknown): { running: boolean; pid: number | null } {
  const root = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
  const info = (root?.result && typeof root.result === "object"
    ? root.result
    : root?.process && typeof root.process === "object"
      ? root.process
      : root) as Record<string, unknown> | null;
  if (!info) return { running: false, pid: null };
  if (info.running === false || info.exited === true) return { running: false, pid: null };
  const fg = info.foreground && typeof info.foreground === "object" ? (info.foreground as Record<string, unknown>) : null;
  const candidate = fg?.pid ?? info.foreground_pid ?? info.fg_pid ?? info.pid ?? info.process_id;
  const pid = typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate > 0 ? candidate : null;
  return { running: true, pid };
}

function extractWindowName(win: Record<string, unknown>): string | null {
  if (typeof win.name === "string") return win.name;
  if (typeof win.title === "string") return win.title;
  if (typeof win.label === "string") return win.label;
  return null;
}

function isNotFoundError(message: string): boolean {
  return /\bnot found\b|\bno such\b|\bunknown (?:block|pane|window|session)\b/i.test(message);
}

function makeResult(
  base: { task: string; role: WorkerRole; name: string | null; pane: string | null; window: string | null },
  patch: Pick<RenameResult, "status" | "reason" | "tab_status" | "session_status" | "pending_reason">,
): RenameResult {
  return { ...base, ...patch };
}

export async function renameWorker(
  options: { file: string; task: string; role: WorkerRole; name?: string; dryRun?: boolean },
  deps: RenameDeps = {},
): Promise<{ result: RenameResult; exitCode: 0 | 1 }> {
  const env = deps.env ?? process.env;
  const stateDir = deps.sessionStateDir ?? sessionStateDirectory();
  const runRex = deps.rex ?? defaultRex;
  const readProcess = deps.readProcess ?? defaultReadProcess;
  const checkWakeState = deps.sessionWakeState ?? sessionWakeState;
  const checkAttention = deps.scanAttention ?? scanAttention;
  const logError = deps.logError ?? ((msg: string) => console.error(msg));
  const dryRun = Boolean(options.dryRun);

  const base = {
    task: options.task,
    role: options.role,
    name: options.name ?? null,
    pane: null as string | null,
    window: null as string | null,
  };

  const fail = (
    status: "refused" | "error" | "partial",
    reason: string,
    detail: string,
    tab_status: TabStatus = "skipped",
    session_status: SessionStatus = "skipped",
    pending_reason: string | null = null,
  ): { result: RenameResult; exitCode: 1 } => {
    logError(detail);
    return {
      result: makeResult(base, { status, reason, tab_status, session_status, pending_reason }),
      exitCode: 1,
    };
  };

  if (env.FACTORY_TASK || env.FACTORY_ROLE) {
    return fail("refused", "worker-denied", "Workers cannot run worker rename.");
  }

  let factory: Factory;
  try {
    const raw = JSON.parse(await readFile(options.file, "utf8"));
    validate(raw);
    factory = raw;
  } catch (error) {
    return fail("error", "invalid-factory", `Cannot load factory file: ${errorMessage(error)}`);
  }

  const owner = lockOwner(lockPath(options.file));
  const callerSession = env.COPILOT_AGENT_SESSION_ID;
  if (callerSession) {
    const callerUuid = sessionID(callerSession) ?? callerSession;
    const ownerUuid = owner.session ? (sessionID(owner.session) ?? owner.session) : null;
    if (callerUuid !== ownerUuid && findWorkerBySession(options.file, callerSession) !== null) {
      return fail("refused", "worker-denied", "Worker sessions cannot run worker rename.");
    }
  }

  const task = factory.tasks.find((item) => item.id === options.task);
  if (!task) return fail("refused", "task-not-found", `Task "${options.task}" does not exist.`);

  const worker = task.workers && Object.hasOwn(task.workers, options.role) ? task.workers[options.role] : null;
  if (!worker) return fail("refused", "worker-not-found", `Task "${options.task}" has no ${options.role} worker.`);

  base.pane = worker.pane ?? null;
  base.window = worker.window ?? null;

  if (worker.status !== "running") {
    return fail("refused", "worker-not-running", `Worker ${options.task}/${options.role} has status "${worker.status}", not "running".`);
  }

  const resolvedName = resolveDesiredName(factory, task, worker, options.role, options.name);
  if (!resolvedName.ok) return fail("refused", "invalid-name", resolvedName.detail);
  const desiredName = resolvedName.name;
  base.name = desiredName;

  const rexSession = factory.rex_session;
  const windowId = worker.window;
  const paneId = worker.pane;
  const copilotSession = sessionID(worker.session);

  if (!rexSession || !REX_SESSION_RE.test(rexSession)) {
    return fail("refused", "missing-target-id", "Factory rex_session must be a full session:<id>.");
  }
  if (!windowId || !REX_WINDOW_RE.test(windowId)) {
    return fail("refused", "missing-target-id", "Worker window must be a full window:<id> or win:<id>.");
  }
  if (!paneId || !REX_BLOCK_RE.test(paneId)) {
    return fail("refused", "missing-target-id", "Worker pane must be a full block:<id>.");
  }
  if (!copilotSession) {
    return fail("refused", "missing-target-id", "Worker session must be a valid Copilot session UUID.");
  }

  const ownerUuid = owner.session ? (sessionID(owner.session) ?? owner.session) : null;
  const callerUuid = callerSession ? (sessionID(callerSession) ?? callerSession) : null;
  if (
    (owner.pane && paneId === owner.pane) ||
    (ownerUuid && copilotSession === ownerUuid) ||
    (env.REX_BLOCK && paneId === env.REX_BLOCK) ||
    (callerUuid && copilotSession === callerUuid)
  ) {
    return fail("refused", "coordinator-or-self", "Refusing to rename the coordinator or caller pane/session.");
  }

  for (const otherTask of factory.tasks) {
    for (const [otherRole, otherWorker] of Object.entries(otherTask.workers ?? {})) {
      if (otherTask.id === task.id && otherRole === options.role) continue;
      if (!otherWorker || (otherWorker.status !== "running" && otherWorker.status !== "idle")) continue;
      if (otherWorker.pane && otherWorker.pane === paneId) {
        return fail("refused", "duplicate-pane-ownership", `Pane ${paneId} is also owned by ${otherTask.id}/${otherRole}.`);
      }
      if (otherTask.id !== task.id && otherWorker.window && otherWorker.window === windowId) {
        return fail("refused", "foreign-window-ownership", `Window ${windowId} is also owned by task ${otherTask.id}/${otherRole}.`);
      }
    }
  }
  for (const rule of factory.rules ?? []) {
    const ruleWorker = rule.worker;
    if (!ruleWorker || (ruleWorker.status !== "running" && ruleWorker.status !== "idle")) continue;
    if (ruleWorker.pane && ruleWorker.pane === paneId) {
      return fail("refused", "duplicate-pane-ownership", `Pane ${paneId} is also owned by rule ${rule.id}.`);
    }
    if (ruleWorker.window && ruleWorker.window === windowId) {
      return fail("refused", "foreign-window-ownership", `Window ${windowId} is also owned by rule ${rule.id}.`);
    }
  }

  const rexJSON = async (args: string[]): Promise<unknown> => {
    const out = await runRex([...args, "--json"]);
    return JSON.parse(out);
  };

  const verifyLiveTarget = async (): Promise<VerifyTargetResult> => {
    let sessionsPayload: unknown;
    try {
      sessionsPayload = await rexJSON(["ls"]);
    } catch (error) {
      return { ok: false, kind: "error", reason: "rex-error", detail: `rex ls failed: ${errorMessage(error)}` };
    }
    const rawSessions = isObject(sessionsPayload) ? sessionsPayload.sessions : undefined;
    const sessions = Array.isArray(rawSessions) ? rawSessions : [];
    if (!sessions.some((item: unknown) => isObject(item) && item.session_id === rexSession)) {
      return { ok: false, kind: "refused", reason: "rex-session-not-found", detail: `Rex session ${rexSession} was not found.` };
    }

    let windowsPayload: unknown;
    try {
      windowsPayload = await rexJSON(["window", "ls", "-s", rexSession]);
    } catch (error) {
      return { ok: false, kind: "error", reason: "rex-error", detail: `rex window ls failed: ${errorMessage(error)}` };
    }
    const rawWindows = isObject(windowsPayload) ? windowsPayload.windows : undefined;
    const windows = Array.isArray(rawWindows) ? rawWindows : [];
    const matchedWindow = windows.find((item: unknown) => isObject(item) && item.window_id === windowId);
    if (!matchedWindow) {
      return { ok: false, kind: "refused", reason: "window-not-found", detail: `Rex window ${windowId} was not found in ${rexSession}.` };
    }

    let inspectPayload: unknown;
    try {
      inspectPayload = await rexJSON(["block", "inspect", "-s", rexSession, paneId]);
    } catch (error) {
      const msg = errorMessage(error);
      if (isNotFoundError(msg)) {
        return { ok: false, kind: "refused", reason: "pane-not-found", detail: `Rex pane ${paneId} was not found: ${msg}` };
      }
      return { ok: false, kind: "error", reason: "rex-error", detail: `rex block inspect failed: ${msg}` };
    }
    const block = isObject(inspectPayload) && isObject(inspectPayload.block)
      ? inspectPayload.block
      : (isObject(inspectPayload) ? inspectPayload : null);
    const inspectedWindow = block?.window_id;
    const inspectedBlock = block?.block_id ?? block?.id;
    const inspectedSession = block?.session_id;
    if (
      inspectedWindow !== windowId ||
      (inspectedBlock !== undefined && inspectedBlock !== paneId) ||
      (inspectedSession !== undefined && inspectedSession !== rexSession)
    ) {
      return {
        ok: false,
        kind: "refused",
        reason: "pane-window-mismatch",
        detail: `Pane ${paneId} does not match window ${windowId} in ${rexSession}.`,
      };
    }

    let processPayload: unknown;
    try {
      processPayload = await rexJSON(["block", "call", "-s", rexSession, "-b", paneId, "process"]);
    } catch (error) {
      const msg = errorMessage(error);
      if (isNotFoundError(msg)) {
        return { ok: false, kind: "refused", reason: "pane-not-found", detail: `Rex pane ${paneId} process call failed: ${msg}` };
      }
      return { ok: false, kind: "error", reason: "rex-error", detail: `rex block call process failed: ${msg}` };
    }
    const procState = extractProcessPayload(processPayload);
    if (!procState.running) {
      return { ok: false, kind: "refused", reason: "process-not-running", detail: `Foreground process in ${paneId} is not running.` };
    }
    if (procState.pid === null) {
      return { ok: false, kind: "refused", reason: "process-unverified", detail: `Cannot determine foreground PID in ${paneId}.` };
    }

    const lockFile = join(stateDir, copilotSession, `inuse.${procState.pid}.lock`);
    let lockMtimeMs: number;
    try {
      lockMtimeMs = (await stat(lockFile)).mtimeMs;
    } catch {
      return {
        ok: false,
        kind: "refused",
        reason: "session-process-mismatch",
        detail: `No live inuse.${procState.pid}.lock for session ${copilotSession}.`,
      };
    }

    const procInfo = await readProcess(procState.pid);
    if (!procInfo || !Number.isFinite(procInfo.startedAtMs)) {
      return {
        ok: false,
        kind: "refused",
        reason: "process-unverified",
        detail: `Cannot verify process identity and start time for PID ${procState.pid}.`,
      };
    }
    if (!COPILOT_CMD_RE.test(procInfo.command)) {
      return {
        ok: false,
        kind: "refused",
        reason: "process-not-copilot",
        detail: `Foreground PID ${procState.pid} is not a Copilot process.`,
      };
    }
    if (procInfo.startedAtMs > lockMtimeMs + REUSED_PID_TOLERANCE_MS) {
      return {
        ok: false,
        kind: "refused",
        reason: "reused-pid",
        detail: `Foreground PID ${procState.pid} started after inuse.${procState.pid}.lock was written.`,
      };
    }

    return { ok: true, currentWindowName: extractWindowName(matchedWindow), pid: procState.pid };
  };

  const checkSessionIdle = async (): Promise<IdleCheckResult> => {
    const wake = await checkWakeState(copilotSession);
    if (wake === "stale") return { state: "stale" };
    if (wake !== "idle") return { state: "deferred", pendingReason: "worker-busy" };
    try {
      const scan = await checkAttention(options.file, { panes: null });
      const matchesSession = (session: string) => session === copilotSession || session === worker.session;
      const hasOpen = scan.open.some((item) => matchesSession(item.session));
      const hasUnansweredExpired = scan.resolved.some(
        ({ item, reason }) => reason !== "answered" && matchesSession(item.session),
      );
      if (hasOpen || hasUnansweredExpired) {
        return { state: "deferred", pendingReason: "attention-pending" };
      }
      return { state: "idle" };
    } catch {
      return { state: "deferred", pendingReason: "attention-check-failed" };
    }
  };

  const initialTarget = await verifyLiveTarget();
  if (!initialTarget.ok) return fail(initialTarget.kind, initialTarget.reason, initialTarget.detail);

  let currentSessionName: string | undefined;
  try {
    const yaml = await readFile(join(stateDir, copilotSession, "workspace.yaml"), "utf8");
    currentSessionName = yamlField(yaml, "name");
  } catch {
    currentSessionName = undefined;
  }

  const tabNeedsRename = initialTarget.currentWindowName !== desiredName;
  const sessionNeedsRename = currentSessionName !== desiredName;

  if (!tabNeedsRename && !sessionNeedsRename) {
    return {
      result: makeResult(base, {
        status: dryRun ? "dry-run" : "unchanged",
        reason: "already-named",
        tab_status: "unchanged",
        session_status: "unchanged",
        pending_reason: null,
      }),
      exitCode: 0,
    };
  }

  let tabStatus: TabStatus;
  if (!tabNeedsRename) {
    tabStatus = "unchanged";
  } else if (dryRun) {
    tabStatus = "would-rename";
  } else {
    try {
      await runRex(["window", "rename", "-s", rexSession, windowId, desiredName]);
      tabStatus = "renamed";
    } catch (error) {
      return fail(
        "error",
        "tab-rename-failed",
        `rex window rename failed: ${errorMessage(error)}`,
        "failed",
        "skipped",
      );
    }
  }

  if (!sessionNeedsRename) {
    return {
      result: makeResult(base, {
        status: dryRun ? "dry-run" : tabStatus === "renamed" ? "applied" : "unchanged",
        reason: dryRun ? "dry-run" : tabStatus === "renamed" ? "applied" : "already-named",
        tab_status: tabStatus,
        session_status: "unchanged",
        pending_reason: null,
      }),
      exitCode: 0,
    };
  }

  const firstIdle = await checkSessionIdle();
  if (firstIdle.state === "stale") {
    return fail(
      tabStatus === "renamed" ? "partial" : "refused",
      "session-stale",
      `Copilot session ${copilotSession} is stale.`,
      tabStatus,
      "skipped",
    );
  }
  if (firstIdle.state === "deferred") {
    return {
      result: makeResult(base, {
        status: dryRun ? "dry-run" : "deferred",
        reason: dryRun ? "dry-run" : firstIdle.pendingReason,
        tab_status: tabStatus,
        session_status: "deferred",
        pending_reason: firstIdle.pendingReason,
      }),
      exitCode: 0,
    };
  }
  if (dryRun) {
    return {
      result: makeResult(base, {
        status: "dry-run",
        reason: "dry-run",
        tab_status: tabStatus,
        session_status: "would-submit",
        pending_reason: null,
      }),
      exitCode: 0,
    };
  }

  const beforeSendTarget = await verifyLiveTarget();
  if (!beforeSendTarget.ok) {
    return fail(
      tabStatus === "renamed" ? "partial" : beforeSendTarget.kind,
      "target-changed",
      `Target changed before input: ${beforeSendTarget.detail}`,
      tabStatus,
      "skipped",
    );
  }
  const beforeSendIdle = await checkSessionIdle();
  if (beforeSendIdle.state === "stale") {
    return fail(
      tabStatus === "renamed" ? "partial" : "refused",
      "session-stale",
      `Copilot session ${copilotSession} became stale before input.`,
      tabStatus,
      "skipped",
    );
  }
  if (beforeSendIdle.state === "deferred") {
    return {
      result: makeResult(base, {
        status: "deferred",
        reason: "state-changed",
        tab_status: tabStatus,
        session_status: "deferred",
        pending_reason: beforeSendIdle.pendingReason,
      }),
      exitCode: 0,
    };
  }

  try {
    await runRex(["send", "-s", rexSession, "-b", paneId, `/rename ${desiredName}`]);
  } catch (error) {
    return fail(
      tabStatus === "renamed" ? "partial" : "error",
      "session-send-failed",
      `rex send failed: ${errorMessage(error)}`,
      tabStatus,
      "failed",
    );
  }

  const beforeEnterTarget = await verifyLiveTarget();
  if (!beforeEnterTarget.ok) {
    return fail(
      "partial",
      "partial-input-write",
      `Target changed after text send; Return was not sent: ${beforeEnterTarget.detail}`,
      tabStatus,
      "partial",
      "target-changed",
    );
  }
  const beforeEnterIdle = await checkSessionIdle();
  if (beforeEnterIdle.state !== "idle") {
    const pendingReason = beforeEnterIdle.state === "deferred" ? beforeEnterIdle.pendingReason : "session-stale";
    return fail(
      "partial",
      "partial-input-write",
      `Session state changed after text send (${pendingReason}); Return was not sent.`,
      tabStatus,
      "partial",
      pendingReason,
    );
  }

  try {
    await runRex(["send-key", "-s", rexSession, "-b", paneId, "enter"]);
  } catch (error) {
    return fail(
      "partial",
      "partial-input-write",
      `rex send-key enter failed after text send: ${errorMessage(error)}`,
      tabStatus,
      "partial",
    );
  }

  return {
    result: makeResult(base, {
      status: "applied",
      reason: "applied",
      tab_status: tabStatus,
      session_status: "submitted",
      pending_reason: null,
    }),
    exitCode: 0,
  };
}

export async function main(argv: string[]) {
  let values: {
    task?: string;
    role?: string;
    name?: string;
    "dry-run"?: boolean;
    help?: boolean;
  };
  let positionals: string[];
  try {
    const parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        task: { type: "string" },
        role: { type: "string" },
        name: { type: "string" },
        "dry-run": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
    values = parsed.values;
    positionals = parsed.positionals;
  } catch (error) {
    console.error(`${(error as Error).message}\n\n${usage}`);
    process.exitCode = 2;
    return;
  }

  if (values.help) {
    console.log(usage);
    process.exitCode = 0;
    return;
  }

  if (positionals.length !== 1) {
    console.error(`Expected exactly one FILE argument.\n\n${usage}`);
    process.exitCode = 2;
    return;
  }
  if (!values.task || !values.task.trim()) {
    console.error(`--task ID is required.\n\n${usage}`);
    process.exitCode = 2;
    return;
  }
  if (!values.role || !workerRoles.includes(values.role as WorkerRole)) {
    console.error(`--role must be one of: ${workerRoles.join(", ")}.\n\n${usage}`);
    process.exitCode = 2;
    return;
  }
  if (values.name !== undefined) {
    const err = validateName(values.name);
    if (err) {
      console.error(`Invalid --name: ${err}\n\n${usage}`);
      process.exitCode = 2;
      return;
    }
  }

  const { result, exitCode } = await renameWorker({
    file: positionals[0],
    task: values.task,
    role: values.role as WorkerRole,
    name: values.name,
    dryRun: Boolean(values["dry-run"]),
  });
  console.log(JSON.stringify(result));
  process.exitCode = exitCode;
}
