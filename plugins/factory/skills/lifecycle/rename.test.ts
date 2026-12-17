import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Factory, Task, Worker } from "./factory-data.ts";
import { renameWorker, resolveDesiredName, validateName, type ProcessInfo, type RenameDeps } from "./rename.ts";

const factoryScript = join(import.meta.dirname, "factory.mjs");
const SESSION_ID = "00000000-0000-4000-8000-000000000011";
const OTHER_SESSION_ID = "00000000-0000-4000-8000-000000000022";
const COORD_SESSION_ID = "00000000-0000-4000-8000-000000000099";
const REX_SESSION = "session:01a1e7a3-fa38-7cc9-b339-f6c5afbd626c";
const WINDOW_ID = "window:01a1e7a3-0000-7000-8000-000000000001";
const PANE_ID = "block:01a1e7a3-0000-7000-8000-000000000010";
const PID = 42424;

type SetupOptions = {
  factoryOverrides?: Partial<Factory>;
  taskOverrides?: Partial<Task>;
  workerOverrides?: Partial<Worker>;
  extraTasks?: Task[];
  rules?: Factory["rules"];
  windowName?: string;
  workspaceName?: string | null;
  lockMtimeMs?: number;
  skipLock?: boolean;
  ownerLock?: { copilot_session?: string; pane?: string } | null;
};

async function setup(t: TestContext, opts: SetupOptions = {}) {
  const dir = await mkdtemp(join(tmpdir(), "rename-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const stateDir = join(dir, "session-state");
  const sessionDir = join(stateDir, SESSION_ID);
  await mkdir(sessionDir, { recursive: true });

  const now = "2026-05-01T12:00:00.000Z";
  const file = join(dir, "owner.repo-factory.json");
  const worker: Worker = {
    status: "running",
    mode: "continuous",
    session: SESSION_ID,
    pane: PANE_ID,
    window: WINDOW_ID,
    name: "#57: Add retry to broker wait (implement)",
    ...opts.workerOverrides,
  };
  const task: Task = {
    id: "issue-42",
    title: "Add retry to broker wait",
    state: "implementation",
    updated_at: now,
    revision: 1,
    next_action: "Implement fix",
    issue: "https://github.com/owner/repo/issues/42",
    pr: "https://github.com/owner/repo/pull/57",
    links: [],
    history: [{ state: "implementation", at: now }],
    workers: { implementation: worker },
    ...opts.taskOverrides,
  };
  const factory: Factory = {
    format: "factory/v1",
    id: "owner.repo-factory",
    project: "owner/repo",
    goal: "Run the factory for owner/repo",
    status: "active",
    updated_at: now,
    rex_session: REX_SESSION,
    limits: { investigation: 3, implementation: 3 },
    rules: opts.rules ?? [],
    tasks: [task, ...(opts.extraTasks ?? [])],
    ...opts.factoryOverrides,
  };
  await writeFile(file, JSON.stringify(factory, null, 2));

  if (opts.ownerLock !== null) {
    const lockDir = join(dir, "owner.repo-factory.lock");
    await mkdir(lockDir, { recursive: true });
    await writeFile(
      join(lockDir, "owner.json"),
      JSON.stringify(opts.ownerLock ?? { copilot_session: COORD_SESSION_ID, pane: "block:coord" }),
    );
  }

  const workspaceLines = [
    `id: ${SESSION_ID}`,
    `cwd: ${dir}`,
    `created_at: ${now}`,
  ];
  if (opts.workspaceName !== null) {
    workspaceLines.push(`name: ${JSON.stringify(opts.workspaceName ?? "#42: Old title (implement)")}`);
  }
  await writeFile(join(sessionDir, "workspace.yaml"), `${workspaceLines.join("\n")}\n`);

  const lockFile = join(sessionDir, `inuse.${PID}.lock`);
  const lockMtimeMs = opts.lockMtimeMs ?? Date.now();
  if (!opts.skipLock) {
    await writeFile(lockFile, `${PID}\n`);
    const lockDate = new Date(lockMtimeMs);
    await utimes(lockFile, lockDate, lockDate);
  }

  const rexCalls: string[][] = [];
  const errors: string[] = [];
  const windowName = opts.windowName ?? "#42: Old title (implement)";

  const defaultRex: NonNullable<RenameDeps["rex"]> = async (args) => {
    rexCalls.push(args);
    if (args[0] === "ls") {
      return JSON.stringify({ sessions: [{ session_id: REX_SESSION }] });
    }
    if (args[0] === "window" && args[1] === "ls") {
      return JSON.stringify({ windows: [{ window_id: WINDOW_ID, name: windowName }] });
    }
    if (args[0] === "block" && args[1] === "inspect") {
      return JSON.stringify({ block: { block_id: PANE_ID, window_id: WINDOW_ID, session_id: REX_SESSION } });
    }
    if (args[0] === "block" && args[1] === "call" && args[6] === "process") {
      return JSON.stringify({ running: true, foreground_pid: PID });
    }
    if (args[0] === "window" && args[1] === "rename") {
      return "";
    }
    if (args[0] === "send" || args[0] === "send-key") {
      return "";
    }
    throw new Error(`unexpected rex call: ${args.join(" ")}`);
  };

  const defaultProcess = async (pid: number): Promise<ProcessInfo | null> =>
    pid === PID ? { command: "/usr/local/bin/copilot --yolo", startedAtMs: lockMtimeMs - 1_000 } : null;

  const makeDeps = (overrides: Partial<RenameDeps> = {}): RenameDeps => ({
    env: {},
    sessionStateDir: stateDir,
    rex: defaultRex,
    readProcess: defaultProcess,
    sessionWakeState: async () => "idle",
    scanAttention: async () => ({ open: [], resolved: [] }),
    logError: (msg) => errors.push(msg),
    ...overrides,
  });

  return { dir, stateDir, file, rexCalls, errors, makeDeps, defaultRex, lockMtimeMs };
}

test("resolveDesiredName follows precedence, external refs, and task fallback", () => {
  const factory = { project: "owner/repo" };
  const baseTask = {
    id: "fix-auth",
    title: "Fix login redirect",
    pr: "https://github.com/owner/repo/pull/57",
    issue: "https://github.com/owner/repo/issues/42",
  };

  // Explicit --name wins over stored name and task fields
  assert.deepEqual(
    resolveDesiredName(factory, baseTask, { name: "Stored name" }, "implementation", "Explicit name"),
    { ok: true, name: "Explicit name" },
  );

  // Stored worker.name wins over task derivation
  assert.deepEqual(
    resolveDesiredName(factory, baseTask, { name: "#57: Stored title (implement)" }, "implementation"),
    { ok: true, name: "#57: Stored title (implement)" },
  );

  // Derived: task.pr > task.issue > task.id
  assert.deepEqual(
    resolveDesiredName(factory, baseTask, { name: null }, "implementation"),
    { ok: true, name: "#57: Fix login redirect (implement)" },
  );

  // External PR ref uses owner/repo#N
  assert.deepEqual(
    resolveDesiredName(
      factory,
      { ...baseTask, pr: "https://github.com/OtherOrg/OtherRepo/pull/99" },
      { name: null },
      "review",
    ),
    { ok: true, name: "OtherOrg/OtherRepo#99: Fix login redirect (review)" },
  );

  // Same-repo issue when no PR
  assert.deepEqual(
    resolveDesiredName(factory, { ...baseTask, pr: null }, { name: null }, "investigation"),
    { ok: true, name: "#42: Fix login redirect (investigate)" },
  );

  // External issue when no PR
  assert.deepEqual(
    resolveDesiredName(
      factory,
      { ...baseTask, pr: null, issue: "https://github.com/ext/lib/issues/12" },
      { name: null },
      "investigation",
    ),
    { ok: true, name: "ext/lib#12: Fix login redirect (investigate)" },
  );

  // Task ID fallback when no PR or issue
  assert.deepEqual(
    resolveDesiredName(factory, { ...baseTask, pr: null, issue: null }, { name: null }, "implementation"),
    { ok: true, name: "fix-auth: Fix login redirect (implement)" },
  );
});

test("validateName rejects blank, control/multiline, and >100 Unicode code points", () => {
  assert.equal(validateName("#57: Valid title (implement)"), null);
  assert.equal(validateName("a".repeat(100)), null);
  assert.equal(validateName("🚀".repeat(100)), null);
  assert.notEqual(validateName(""), null);
  assert.notEqual(validateName("   "), null);
  assert.notEqual(validateName("line1\nline2"), null);
  assert.notEqual(validateName("line1\rline2"), null);
  assert.notEqual(validateName("bad\u001b[31mcolor"), null);
  assert.notEqual(validateName("a".repeat(101)), null);
  assert.notEqual(validateName("🚀".repeat(101)), null);
});

test("idle worker renames tab first, rechecks, then sends /rename and Return with exact argv", async (t) => {
  const { file, rexCalls, makeDeps } = await setup(t);
  const beforeFactory = await readFile(file, "utf8");

  const { result, exitCode } = await renameWorker(
    { file, task: "issue-42", role: "implementation", name: "#57: One-shot override (implement)" },
    makeDeps(),
  );

  assert.equal(exitCode, 0);
  assert.deepEqual(result, {
    status: "applied",
    reason: "applied",
    task: "issue-42",
    role: "implementation",
    name: "#57: One-shot override (implement)",
    pane: PANE_ID,
    window: WINDOW_ID,
    tab_status: "renamed",
    session_status: "submitted",
    pending_reason: null,
  });

  // Exact Rex call order: verify -> window rename -> recheck -> send -> recheck -> send-key enter
  const renameIdx = rexCalls.findIndex((c) => c[0] === "window" && c[1] === "rename");
  const sendIdx = rexCalls.findIndex((c) => c[0] === "send");
  const enterIdx = rexCalls.findIndex((c) => c[0] === "send-key");
  assert.ok(renameIdx > 0 && sendIdx > renameIdx && enterIdx > sendIdx);
  assert.deepEqual(rexCalls[renameIdx], ["window", "rename", "-s", REX_SESSION, WINDOW_ID, "#57: One-shot override (implement)"]);
  assert.deepEqual(rexCalls[sendIdx], ["send", "-s", REX_SESSION, "-b", PANE_ID, "/rename #57: One-shot override (implement)"]);
  assert.deepEqual(rexCalls[enterIdx], ["send-key", "-s", REX_SESSION, "-b", PANE_ID, "enter"]);

  // --name is a one-shot override; factory file is never modified
  assert.equal(await readFile(file, "utf8"), beforeFactory);
});

test("tab no-op skips window rename and full no-op returns unchanged with zero Rex writes", async (t) => {
  const tabMatches = await setup(t, { windowName: "#57: Add retry to broker wait (implement)" });
  const r1 = await renameWorker({ file: tabMatches.file, task: "issue-42", role: "implementation" }, tabMatches.makeDeps());
  assert.equal(r1.exitCode, 0);
  assert.equal(r1.result.status, "applied");
  assert.equal(r1.result.tab_status, "unchanged");
  assert.equal(r1.result.session_status, "submitted");
  assert.ok(!tabMatches.rexCalls.some((c) => c[0] === "window" && c[1] === "rename"));

  const bothMatch = await setup(t, {
    windowName: "#57: Add retry to broker wait (implement)",
    workspaceName: "#57: Add retry to broker wait (implement)",
  });
  const r2 = await renameWorker({ file: bothMatch.file, task: "issue-42", role: "implementation" }, bothMatch.makeDeps());
  assert.equal(r2.exitCode, 0);
  assert.equal(r2.result.status, "unchanged");
  assert.equal(r2.result.tab_status, "unchanged");
  assert.equal(r2.result.session_status, "unchanged");
  assert.ok(!bothMatch.rexCalls.some((c) => c[0] === "window" && c[1] === "rename" || c[0] === "send" || c[0] === "send-key"));
});

test("dry-run performs reads only and makes no Rex writes", async (t) => {
  const { file, rexCalls, makeDeps } = await setup(t);
  const { result, exitCode } = await renameWorker(
    { file, task: "issue-42", role: "implementation", dryRun: true },
    makeDeps(),
  );
  assert.equal(exitCode, 0);
  assert.deepEqual(result, {
    status: "dry-run",
    reason: "dry-run",
    task: "issue-42",
    role: "implementation",
    name: "#57: Add retry to broker wait (implement)",
    pane: PANE_ID,
    window: WINDOW_ID,
    tab_status: "would-rename",
    session_status: "would-submit",
    pending_reason: null,
  });
  assert.ok(!rexCalls.some((c) => (c[0] === "window" && c[1] === "rename") || c[0] === "send" || c[0] === "send-key"));
});

test("busy worker renames tab first and defers session input with exit 0", async (t) => {
  const { file, rexCalls, makeDeps } = await setup(t);
  const { result, exitCode } = await renameWorker(
    { file, task: "issue-42", role: "implementation" },
    makeDeps({ sessionWakeState: async () => "busy" }),
  );
  assert.equal(exitCode, 0);
  assert.equal(result.status, "deferred");
  assert.equal(result.tab_status, "renamed");
  assert.equal(result.session_status, "deferred");
  assert.equal(result.pending_reason, "worker-busy");
  assert.ok(rexCalls.some((c) => c[0] === "window" && c[1] === "rename"));
  assert.ok(!rexCalls.some((c) => c[0] === "send" || c[0] === "send-key"));
});

test("open or expired unresolved attention defers session input, while answered attention allows send", async (t) => {
  const openCtx = await setup(t);
  const rOpen = await renameWorker(
    { file: openCtx.file, task: "issue-42", role: "implementation" },
    openCtx.makeDeps({
      scanAttention: async () => ({
        open: [{ id: "a1", at: "2026-05-01T12:00:00Z", session: SESSION_ID, task: "issue-42", role: "implementation", kind: "permission", text: "Allow?", options: [], pane: PANE_ID, title: null, worker: null }],
        resolved: [],
      }),
    }),
  );
  assert.equal(rOpen.exitCode, 0);
  assert.equal(rOpen.result.status, "deferred");
  assert.equal(rOpen.result.pending_reason, "attention-pending");
  assert.ok(!openCtx.rexCalls.some((c) => c[0] === "send"));

  // Expired unresolved attention is treated conservatively as still pending
  const expiredCtx = await setup(t);
  const rExpired = await renameWorker(
    { file: expiredCtx.file, task: "issue-42", role: "implementation" },
    expiredCtx.makeDeps({
      scanAttention: async () => ({
        open: [],
        resolved: [{
          item: { id: "a2", at: "2026-04-29T12:00:00Z", session: SESSION_ID, task: "issue-42", role: "implementation", kind: "ask-user", text: "Pick?", options: ["A"], pane: PANE_ID, title: null, worker: null },
          reason: "expired",
        }],
      }),
    }),
  );
  assert.equal(rExpired.exitCode, 0);
  assert.equal(rExpired.result.status, "deferred");
  assert.equal(rExpired.result.pending_reason, "attention-pending");
  assert.ok(!expiredCtx.rexCalls.some((c) => c[0] === "send"));

  // Answered attention does not block
  const answeredCtx = await setup(t);
  const rAnswered = await renameWorker(
    { file: answeredCtx.file, task: "issue-42", role: "implementation" },
    answeredCtx.makeDeps({
      scanAttention: async () => ({
        open: [],
        resolved: [{
          item: { id: "a3", at: "2026-05-01T12:00:00Z", session: SESSION_ID, task: "issue-42", role: "implementation", kind: "permission", text: "Allow?", options: [], pane: PANE_ID, title: null, worker: null },
          reason: "answered",
        }],
      }),
    }),
  );
  assert.equal(rAnswered.exitCode, 0);
  assert.equal(rAnswered.result.status, "applied");
});

test("denies worker-side execution and coordinator/self targets", async (t) => {
  const { file, rexCalls, makeDeps } = await setup(t);

  // Worker env vars
  const w1 = await renameWorker({ file, task: "issue-42", role: "implementation" }, makeDeps({ env: { FACTORY_TASK: "issue-42" } }));
  assert.equal(w1.exitCode, 1);
  assert.equal(w1.result.reason, "worker-denied");

  const w2 = await renameWorker({ file, task: "issue-42", role: "implementation" }, makeDeps({ env: { FACTORY_ROLE: "implementation" } }));
  assert.equal(w2.exitCode, 1);
  assert.equal(w2.result.reason, "worker-denied");

  // Worker COPILOT_AGENT_SESSION_ID
  const w3 = await renameWorker(
    { file, task: "issue-42", role: "implementation" },
    makeDeps({ env: { COPILOT_AGENT_SESSION_ID: SESSION_ID } }),
  );
  assert.equal(w3.exitCode, 1);
  assert.equal(w3.result.reason, "worker-denied");

  // Self REX_BLOCK
  const selfPane = await renameWorker(
    { file, task: "issue-42", role: "implementation" },
    makeDeps({ env: { REX_BLOCK: PANE_ID } }),
  );
  assert.equal(selfPane.exitCode, 1);
  assert.equal(selfPane.result.reason, "coordinator-or-self");

  // Coordinator owner lock matches worker pane
  const coordCtx = await setup(t, { ownerLock: { copilot_session: COORD_SESSION_ID, pane: PANE_ID } });
  const coordRes = await renameWorker({ file: coordCtx.file, task: "issue-42", role: "implementation" }, coordCtx.makeDeps());
  assert.equal(coordRes.exitCode, 1);
  assert.equal(coordRes.result.reason, "coordinator-or-self");

  assert.equal(rexCalls.length, 0);
});

test("allows same-task shared window but refuses duplicate pane or foreign window ownership", async (t) => {
  // Same task, different role, same window, different pane -> allowed
  const shared = await setup(t, {
    taskOverrides: {
      workers: {
        implementation: { status: "running", session: SESSION_ID, pane: PANE_ID, window: WINDOW_ID, name: "#57: Shared (implement)" },
        review: { status: "running", session: OTHER_SESSION_ID, pane: "block:other-pane", window: WINDOW_ID, name: "#57: Shared (review)" },
      },
    },
  });
  const okRes = await renameWorker({ file: shared.file, task: "issue-42", role: "implementation" }, shared.makeDeps());
  assert.equal(okRes.exitCode, 0);
  assert.equal(okRes.result.status, "applied");

  // Same task, duplicate pane -> refused
  const dupPane = await setup(t, {
    taskOverrides: {
      workers: {
        implementation: { status: "running", session: SESSION_ID, pane: PANE_ID, window: WINDOW_ID, name: "#57: Dup (implement)" },
        review: { status: "running", session: OTHER_SESSION_ID, pane: PANE_ID, window: WINDOW_ID, name: "#57: Dup (review)" },
      },
    },
  });
  const dupRes = await renameWorker({ file: dupPane.file, task: "issue-42", role: "implementation" }, dupPane.makeDeps());
  assert.equal(dupRes.exitCode, 1);
  assert.equal(dupRes.result.reason, "duplicate-pane-ownership");

  // Different task sharing window -> refused
  const foreignTask = await setup(t, {
    extraTasks: [{
      id: "issue-99",
      title: "Other task",
      state: "implementation",
      updated_at: "2026-05-01T12:00:00.000Z",
      next_action: "Work",
      links: [],
      history: [{ state: "implementation", at: "2026-05-01T12:00:00.000Z" }],
      workers: {
        implementation: { status: "running", session: OTHER_SESSION_ID, pane: "block:other", window: WINDOW_ID },
      },
    }],
  });
  const foreignRes = await renameWorker({ file: foreignTask.file, task: "issue-42", role: "implementation" }, foreignTask.makeDeps());
  assert.equal(foreignRes.exitCode, 1);
  assert.equal(foreignRes.result.reason, "foreign-window-ownership");
});

test("verifies exact Rex IDs and foreground Copilot process binding including reused PIDs", async (t) => {
  // Suffix-only session ID does not match
  const suffixCtx = await setup(t);
  const rSuffix = await renameWorker(
    { file: suffixCtx.file, task: "issue-42", role: "implementation" },
    suffixCtx.makeDeps({
      rex: async (args) => args[0] === "ls" ? JSON.stringify({ sessions: [{ session_id: "session:different-prefix-01a1e7a3-fa38-7cc9-b339-f6c5afbd626c" }] }) : "",
    }),
  );
  assert.equal(rSuffix.exitCode, 1);
  assert.equal(rSuffix.result.reason, "rex-session-not-found");

  // Pane belongs to a different window
  const mismatchCtx = await setup(t);
  const rMismatch = await renameWorker(
    { file: mismatchCtx.file, task: "issue-42", role: "implementation" },
    mismatchCtx.makeDeps({
      rex: async (args) => {
        if (args[0] === "block" && args[1] === "inspect") {
          return JSON.stringify({ block: { block_id: PANE_ID, window_id: "window:other", session_id: REX_SESSION } });
        }
        return mismatchCtx.defaultRex(args);
      },
    }),
  );
  assert.equal(rMismatch.exitCode, 1);
  assert.equal(rMismatch.result.reason, "pane-window-mismatch");

  // Missing inuse.<pid>.lock
  const noLockCtx = await setup(t, { skipLock: true });
  const rNoLock = await renameWorker({ file: noLockCtx.file, task: "issue-42", role: "implementation" }, noLockCtx.makeDeps());
  assert.equal(rNoLock.exitCode, 1);
  assert.equal(rNoLock.result.reason, "session-process-mismatch");

  // Non-copilot process
  const notCopilotCtx = await setup(t);
  const rNotCopilot = await renameWorker(
    { file: notCopilotCtx.file, task: "issue-42", role: "implementation" },
    notCopilotCtx.makeDeps({
      readProcess: async () => ({ command: "/bin/zsh", startedAtMs: notCopilotCtx.lockMtimeMs - 1_000 }),
    }),
  );
  assert.equal(rNotCopilot.exitCode, 1);
  assert.equal(rNotCopilot.result.reason, "process-not-copilot");

  // Reused PID (process started after lock file was created)
  const reusedCtx = await setup(t);
  const rReused = await renameWorker(
    { file: reusedCtx.file, task: "issue-42", role: "implementation" },
    reusedCtx.makeDeps({
      readProcess: async () => ({ command: "copilot --yolo", startedAtMs: reusedCtx.lockMtimeMs + 60_000 }),
    }),
  );
  assert.equal(rReused.exitCode, 1);
  assert.equal(rReused.result.reason, "reused-pid");
});

test("rechecks state before send and before Return; reports partial without resending", async (t) => {
  // Becomes busy right before send -> deferred (exit 0), no text sent
  const busyBeforeSend = await setup(t);
  let wakeCalls = 0;
  const r1 = await renameWorker(
    { file: busyBeforeSend.file, task: "issue-42", role: "implementation" },
    busyBeforeSend.makeDeps({
      sessionWakeState: async () => (++wakeCalls === 1 ? "idle" : "busy"),
    }),
  );
  assert.equal(r1.exitCode, 0);
  assert.equal(r1.result.status, "deferred");
  assert.equal(r1.result.reason, "state-changed");
  assert.equal(r1.result.tab_status, "renamed");
  assert.equal(r1.result.session_status, "deferred");
  assert.ok(!busyBeforeSend.rexCalls.some((c) => c[0] === "send"));

  // Becomes busy between send and send-key enter -> partial (exit 1), no enter sent
  const busyBeforeEnter = await setup(t);
  let wakeCalls2 = 0;
  const r2 = await renameWorker(
    { file: busyBeforeEnter.file, task: "issue-42", role: "implementation" },
    busyBeforeEnter.makeDeps({
      sessionWakeState: async () => (++wakeCalls2 <= 2 ? "idle" : "busy"),
    }),
  );
  assert.equal(r2.exitCode, 1);
  assert.equal(r2.result.status, "partial");
  assert.equal(r2.result.reason, "partial-input-write");
  assert.equal(r2.result.session_status, "partial");
  assert.equal(r2.result.pending_reason, "worker-busy");
  assert.equal(busyBeforeEnter.rexCalls.filter((c) => c[0] === "send").length, 1);
  assert.equal(busyBeforeEnter.rexCalls.filter((c) => c[0] === "send-key").length, 0);

  // send-key enter fails -> partial (exit 1), no resend
  const enterFail = await setup(t);
  const r3 = await renameWorker(
    { file: enterFail.file, task: "issue-42", role: "implementation" },
    enterFail.makeDeps({
      rex: async (args) => {
        if (args[0] === "send-key") throw new Error("socket closed");
        return enterFail.defaultRex(args);
      },
    }),
  );
  assert.equal(r3.exitCode, 1);
  assert.equal(r3.result.status, "partial");
  assert.equal(r3.result.reason, "partial-input-write");
  assert.equal(r3.result.session_status, "partial");
  assert.equal(enterFail.rexCalls.filter((c) => c[0] === "send").length, 1);
});

test("reports Rex failure before and after tab rename cleanly", async (t) => {
  // Tab rename fails -> error, session skipped
  const tabFail = await setup(t);
  const r1 = await renameWorker(
    { file: tabFail.file, task: "issue-42", role: "implementation" },
    tabFail.makeDeps({
      rex: async (args) => {
        if (args[0] === "window" && args[1] === "rename") throw new Error("permission denied");
        return tabFail.defaultRex(args);
      },
    }),
  );
  assert.equal(r1.exitCode, 1);
  assert.equal(r1.result.status, "error");
  assert.equal(r1.result.reason, "tab-rename-failed");
  assert.equal(r1.result.tab_status, "failed");
  assert.equal(r1.result.session_status, "skipped");

  // Send fails after tab rename -> partial, session failed
  const sendFail = await setup(t);
  const r2 = await renameWorker(
    { file: sendFail.file, task: "issue-42", role: "implementation" },
    sendFail.makeDeps({
      rex: async (args) => {
        if (args[0] === "send") throw new Error("broken pipe");
        return sendFail.defaultRex(args);
      },
    }),
  );
  assert.equal(r2.exitCode, 1);
  assert.equal(r2.result.status, "partial");
  assert.equal(r2.result.reason, "session-send-failed");
  assert.equal(r2.result.tab_status, "renamed");
  assert.equal(r2.result.session_status, "failed");
});

test("refuses invalid stored worker name without fixing it up", async (t) => {
  const ctx = await setup(t, { workerOverrides: { name: "bad\nname" } });
  const { result, exitCode } = await renameWorker({ file: ctx.file, task: "issue-42", role: "implementation" }, ctx.makeDeps());
  assert.equal(exitCode, 1);
  assert.equal(result.status, "refused");
  assert.equal(result.reason, "invalid-name");
  assert.equal(ctx.rexCalls.length, 0);
});

test("CLI validates argv and runs through factory.mjs with fake rex on PATH", async (t) => {
  // Missing args -> exit 2
  const badRole = spawnSync(process.execPath, [factoryScript, "worker", "rename", "/tmp/f.json", "--task", "t1", "--role", "backlog"], {
    encoding: "utf8",
  });
  assert.equal(badRole.status, 2);
  assert.equal(badRole.stdout, "");
  assert.match(badRole.stderr, /--role must be one of/);

  // Invalid --name -> exit 2
  const badName = spawnSync(process.execPath, [factoryScript, "worker", "rename", "/tmp/f.json", "--task", "t1", "--role", "implementation", "--name", "line1\nline2"], {
    encoding: "utf8",
  });
  assert.equal(badName.status, 2);
  assert.equal(badName.stdout, "");
  assert.match(badName.stderr, /Invalid --name/);

  // Fake rex on PATH for worker-denied (does not touch rex) and rex-error
  const ctx = await setup(t);
  const bin = join(ctx.dir, "bin");
  await mkdir(bin);
  const fakeRex = join(bin, "rex");
  await writeFile(fakeRex, "#!/bin/sh\necho 'rex server unavailable' >&2\nexit 1\n");
  await chmod(fakeRex, 0o755);

  const workerDenied = spawnSync(
    process.execPath,
    [factoryScript, "worker", "rename", ctx.file, "--task", "issue-42", "--role", "implementation"],
    {
      encoding: "utf8",
      env: { PATH: `${bin}:${process.env.PATH ?? ""}`, FACTORY_TASK: "issue-42", FACTORY_SESSION_STATE: ctx.stateDir },
    },
  );
  assert.equal(workerDenied.status, 1);
  const parsedDenied = JSON.parse(workerDenied.stdout);
  assert.equal(parsedDenied.status, "refused");
  assert.equal(parsedDenied.reason, "worker-denied");
  assert.match(workerDenied.stderr, /Workers cannot run worker rename/);

  const rexDown = spawnSync(
    process.execPath,
    [factoryScript, "worker", "rename", ctx.file, "--task", "issue-42", "--role", "implementation"],
    {
      encoding: "utf8",
      env: { PATH: `${bin}:${process.env.PATH ?? ""}`, FACTORY_SESSION_STATE: ctx.stateDir },
    },
  );
  assert.equal(rexDown.status, 1);
  const parsedDown = JSON.parse(rexDown.stdout);
  assert.equal(parsedDown.status, "error");
  assert.equal(parsedDown.reason, "rex-error");
  assert.match(rexDown.stderr, /rex ls failed/);
});
