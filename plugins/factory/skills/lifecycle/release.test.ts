import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  parseReleaseArgs,
  resolveUniqueId,
  rexIdTimestampMs,
  runRelease,
  UsageError,
  type ReleaseOutput,
  type RexBlock,
  type RexClient,
  type RexWindow,
} from "./release.ts";

const FACTORY_BIN = join(import.meta.dirname, "factory.mjs");
const MERGE_SHA = "a".repeat(40);
const WORKER_SID = "11111111-1111-4111-8111-111111111111";

function idleDeps(rex: RexClient, extra: Record<string, unknown> = {}) {
  return {
    rex,
    env: {},
    wakeState: async () => "idle" as const,
    openAttention: async () => [],
    ...extra,
  };
}

// Construct a valid UUIDv7-prefixed Rex ID encoding the given epoch ms.
function makeRexId(prefix: "window" | "block", epochMs: number, tail = "7000-8000-000000000001"): string {
  const hex = epochMs.toString(16).padStart(12, "0");
  return `${prefix}:${hex.slice(0, 8)}-${hex.slice(8, 12)}-${tail}`;
}

interface FakeRexState {
  sessionId: string;
  sessionGone: boolean;
  windows: RexWindow[];
  blocks: RexBlock[];
  captures: Record<string, string>;
  inspects: Record<string, Record<string, unknown>>;
  closedWindows: string[];
  closedBlocks: string[];
  failCloseBlocks: Set<string>;
  failCloseWindows: Set<string>;
  snapshotError?: string;
}

function makeFakeRex(init: Partial<FakeRexState> = {}): { client: RexClient; state: FakeRexState } {
  const state: FakeRexState = {
    sessionId: init.sessionId ?? "session:work",
    sessionGone: init.sessionGone ?? false,
    windows: [...(init.windows ?? [])],
    blocks: [...(init.blocks ?? [])],
    captures: { ...(init.captures ?? {}) },
    inspects: { ...(init.inspects ?? {}) },
    closedWindows: [],
    closedBlocks: [],
    failCloseBlocks: new Set(init.failCloseBlocks ?? []),
    failCloseWindows: new Set(init.failCloseWindows ?? []),
    snapshotError: init.snapshotError,
  };

  const client: RexClient = {
    snapshot: async () => {
      if (state.snapshotError) throw new Error(state.snapshotError);
      return {
        sessionGone: state.sessionGone,
        sessionId: state.sessionGone ? null : state.sessionId,
        windows: state.windows.map((w) => ({ ...w })),
        blocks: state.blocks.map((b) => ({ ...b })),
      };
    },
    inspectBlock: async (_session, blockId) => state.inspects[blockId] ?? { block_id: blockId },
    captureBlock: async (_session, blockId) => state.captures[blockId] ?? null,
    closeWindow: async (_session, windowId) => {
      if (state.failCloseWindows.has(windowId)) throw new Error(`cannot close ${windowId}`);
      state.closedWindows.push(windowId);
      state.windows = state.windows.filter((w) => w.window_id !== windowId);
      state.blocks = state.blocks.filter((b) => b.window_id !== windowId);
    },
    closeBlock: async (_session, blockId) => {
      if (state.failCloseBlocks.has(blockId)) throw new Error(`cannot close ${blockId}`);
      state.closedBlocks.push(blockId);
      state.blocks = state.blocks.filter((b) => b.block_id !== blockId);
      const liveWinIds = new Set(state.blocks.map((b) => b.window_id));
      state.windows = state.windows.filter((w) => liveWinIds.has(w.window_id));
    },
  };
  return { client, state };
}

function makeTempDir(t: test.TestContext, prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeTask(id: string, state: string, extra: Record<string, unknown> = {}) {
  const at = "2026-04-20T00:00:00Z";
  return {
    id,
    title: id,
    state,
    updated_at: at,
    next_action: "Next",
    issue: null,
    pr: null,
    head: null,
    reviewed_head: null,
    links: [],
    blocker: state === "blocked" ? { from: "implementation", reason: "Blocked", since: at } : null,
    resolution: state === "resolved" ? { outcome: "merged", at, note: null } : null,
    merge: null,
    workers: {},
    worktree: null,
    history: [{ state, at, note: null }],
    details: null,
    ...extra,
  };
}

function writeFactory(dir: string, data: Record<string, unknown>): string {
  const file = join(dir, "repo-factory.json");
  const rawTasks = (data.tasks as Record<string, unknown>[] | undefined) ?? [];
  const tasks = rawTasks.map((t) =>
    makeTask(
      String(t.id ?? "t1"),
      String(t.state ?? "investigation"),
      t.resolution && typeof t.resolution === "string"
        ? { ...t, resolution: { outcome: t.resolution, at: "2026-04-20T00:00:00Z", note: null } }
        : t,
    ),
  );
  const rawRules = (data.rules as Record<string, unknown>[] | undefined) ?? [];
  const rules = rawRules.map((r) => ({
    id: String(r.id ?? "r1"),
    description: String(r.description ?? r.id ?? "r1"),
    query: null,
    prompt: null,
    kind: String(r.kind ?? "backlog"),
    every: "1h",
    enabled: true,
    ...r,
  }));
  writeFileSync(file, JSON.stringify({
    format: "factory/v1",
    id: "factory-test-1",
    project: "caarlos0/copilot",
    goal: "Test factory release",
    status: "active",
    rex_session: "session:work",
    updated_at: "2026-04-20T00:00:00Z",
    limits: { investigation: 3, implementation: 3 },
    ...data,
    tasks,
    rules,
  }, null, 2));
  return file;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

function setupGitRepoWithWorktree(t: test.TestContext, branchName = "feat/demo"): {
  root: string;
  remote: string;
  mainRepo: string;
  worktreePath: string;
} {
  const root = makeTempDir(t, "release-git-");
  const remote = join(root, "remote.git");
  const mainRepo = join(root, "main");
  const worktreePath = join(root, "wt-demo");

  mkdirSync(remote, { recursive: true });
  git(remote, "init", "--bare", "--initial-branch=main");
  mkdirSync(mainRepo, { recursive: true });
  git(mainRepo, "init", "--initial-branch=main");
  git(mainRepo, "remote", "add", "origin", remote);
  writeFileSync(join(mainRepo, "README.md"), "hello\n");
  git(mainRepo, "add", "README.md");
  git(mainRepo, "commit", "-m", "init");
  git(mainRepo, "push", "-u", "origin", "main");
  git(mainRepo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");

  git(mainRepo, "worktree", "add", "-b", branchName, worktreePath, "main");
  return { root, remote, mainRepo, worktreePath: realpathSync(worktreePath) };
}

function taskArgs(
  file: string,
  id: string,
  opts: { roles?: string[]; forceClose?: boolean; dryRun?: boolean } = {},
) {
  return {
    help: false as const,
    file,
    selector: { kind: "task" as const, id },
    roles: opts.roles ?? ["investigation", "implementation", "review"],
    forceClose: opts.forceClose ?? false,
    dryRun: opts.dryRun ?? false,
  };
}

function ruleArgs(
  file: string,
  id: string,
  opts: { forceClose?: boolean; dryRun?: boolean } = {},
) {
  return {
    help: false as const,
    file,
    selector: { kind: "rule" as const, id },
    roles: ["rule"],
    forceClose: opts.forceClose ?? false,
    dryRun: opts.dryRun ?? false,
  };
}

test("parseReleaseArgs validates flags and rejects malformed input", () => {
  assert.deepEqual(parseReleaseArgs(["--help"]), { help: true });
  assert.deepEqual(parseReleaseArgs(["-h"]), { help: true });
  assert.deepEqual(parseReleaseArgs(["/f.json", "--task", "t1", "--role", "investigation", "--dry-run"]), {
    help: false,
    file: "/f.json",
    selector: { kind: "task", id: "t1" },
    roles: ["investigation"],
    forceClose: false,
    dryRun: true,
  });
  assert.deepEqual(parseReleaseArgs(["/f.json", "--rule", "backlog-1", "--force-close"]), {
    help: false,
    file: "/f.json",
    selector: { kind: "rule", id: "backlog-1" },
    roles: ["rule"],
    forceClose: true,
    dryRun: false,
  });

  const badCases = [
    [],
    ["/f.json"],
    ["/f.json", "--task", "t1", "--rule", "r1"],
    ["/f.json", "--task", "t1", "--task", "t2"],
    ["/f.json", "--rule", "r1", "--role", "implementation"],
    ["/f.json", "--task", ""],
    ["/f.json", "--task", "t1", "--role", "bogus"],
    ["/f.json", "--task", "t1", "--unknown"],
    ["/f.json", "extra", "--task", "t1"],
    ["--task", "t1"],
  ];
  for (const args of badCases) {
    assert.throws(() => parseReleaseArgs(args), UsageError, JSON.stringify(args));
  }
});

test("CLI --help exits 0 without a file and invalid usage exits 2 on stderr", () => {
  const help = spawnSync("node", [FACTORY_BIN, "release", "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /factory\.mjs release FILE/);

  const bad = spawnSync("node", [FACTORY_BIN, "release"], { encoding: "utf8" });
  assert.equal(bad.status, 2);
  assert.equal(bad.stdout, "");
  assert.match(bad.stderr, /Expected exactly one FILE argument/);
});

test("rexIdTimestampMs and resolveUniqueId handle UUIDv7 and unique/ambiguous suffixes", () => {
  const t1 = 1776000000000;
  const t2 = 1776000060000;
  const w1 = makeRexId("window", t1, "7000-8000-00000000aaaa");
  const w2 = makeRexId("window", t2, "7000-8000-00000000bbbb");
  const w3 = makeRexId("window", t2, "7000-8000-11111111bbbb");

  assert.equal(rexIdTimestampMs(w1), t1);
  assert.equal(rexIdTimestampMs(w2), t2);
  assert.ok(rexIdTimestampMs(w2)! > rexIdTimestampMs(w1)!);
  assert.equal(rexIdTimestampMs("not-a-uuid"), null);

  assert.deepEqual(resolveUniqueId(w1, [w1, w2]), { status: "found", id: w1 });
  assert.deepEqual(resolveUniqueId("aaaa", [w1, w2]), { status: "found", id: w1 });
  assert.deepEqual(resolveUniqueId("bbbb", [w1, w2, w3]), { status: "ambiguous", matches: [w2, w3] });
  assert.deepEqual(resolveUniqueId("cccc", [w1, w2]), { status: "absent" });
});

test("investigation release closes idle pane with verified complete result and increments revision once", async (t) => {
  const dir = makeTempDir(t, "rel-inv-");
  const winId = makeRexId("window", 1776000000000);
  const blkId = makeRexId("block", 1776000000001);
  const resultName = "inv-result.json";
  writeFileSync(join(dir, resultName), JSON.stringify({
    task: "issue-1",
    role: "investigation",
    outcome: "complete",
    updated_at: "2026-04-20T00:05:00Z",
  }));

  const file = writeFactory(dir, {
    tasks: [{
      id: "issue-1",
      state: "investigation",
      revision: 3,
      workers: {
        investigation: {
          status: "running",
          session: WORKER_SID,
          window: winId,
          pane: blkId,
          result: resultName,
          launched_at: "2026-04-20T00:01:00Z",
        },
      },
    }],
  });

  const { client, state } = makeFakeRex({
    windows: [{ window_id: winId }],
    blocks: [{ block_id: blkId, window_id: winId }],
  });

  const { exitCode, output } = await runRelease(
    taskArgs(file, "issue-1", { roles: ["investigation"] }),
    idleDeps(client),
  );

  assert.equal(exitCode, 0);
  assert.equal(output.status, "released");
  assert.deepEqual(output.closed_windows, [winId]);
  assert.deepEqual(output.closed_panes, [blkId]);
  assert.equal(output.revision, 4);
  assert.deepEqual(state.closedWindows, [winId]);

  const saved = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(saved.tasks[0].revision, 4);
  assert.equal(saved.tasks[0].workers.investigation.status, "closed");
  assert.equal(saved.tasks[0].workers.investigation.pane, blkId);
});

test("investigation release refuses stale, mismatched, missing result or busy worker", async (t) => {
  const dir = makeTempDir(t, "rel-inv-refuse-");
  const winId = makeRexId("window", 1776000000000);
  const blkId = makeRexId("block", 1776000000001);
  const resultName = "inv-result.json";
  const resultFile = join(dir, resultName);

  const runCase = async (resultObj: Record<string, unknown> | null, wakeState: "idle" | "busy" | "stale") => {
    if (resultObj) writeFileSync(resultFile, JSON.stringify(resultObj));
    else rmSync(resultFile, { force: true });
    const file = writeFactory(dir, {
      tasks: [{
        id: "issue-1",
        state: "investigation",
        revision: 1,
        workers: {
          investigation: {
            status: "running",
            session: WORKER_SID,
            window: winId,
            pane: blkId,
            result: resultName,
            launched_at: "2026-04-20T00:05:00Z",
          },
        },
      }],
    });
    const { client, state } = makeFakeRex({
      windows: [{ window_id: winId }],
      blocks: [{ block_id: blkId, window_id: winId }],
    });
    const res = await runRelease(
      taskArgs(file, "issue-1", { roles: ["investigation"] }),
      idleDeps(client, { wakeState: async () => wakeState }),
    );
    assert.deepEqual(state.closedWindows, []);
    assert.deepEqual(state.closedBlocks, []);
    return res;
  };

  // Missing result
  let res = await runCase(null, "idle");
  assert.equal(res.exitCode, 0);
  assert.equal(res.output.status, "kept");
  assert.equal(res.output.kept[0].reason, "unreadable-result");

  // Stale result (older than launched_at)
  res = await runCase({ task: "issue-1", role: "investigation", outcome: "complete", updated_at: "2026-04-20T00:01:00Z" }, "idle");
  assert.equal(res.output.status, "kept");
  assert.equal(res.output.kept[0].reason, "stale-result");

  // Mismatched task
  res = await runCase({ task: "issue-999", role: "investigation", outcome: "complete", updated_at: "2026-04-20T00:06:00Z" }, "idle");
  assert.equal(res.output.status, "kept");
  assert.equal(res.output.kept[0].reason, "result-task-mismatch");

  // Busy worker session
  res = await runCase({ task: "issue-1", role: "investigation", outcome: "complete", updated_at: "2026-04-20T00:06:00Z" }, "busy");
  assert.equal(res.output.status, "kept");
  assert.equal(res.output.kept[0].reason, "worker-busy");
});

test("blocked task and pending feedback refuse release even with --force-close", async (t) => {
  const dir = makeTempDir(t, "rel-blocked-");
  const winId = makeRexId("window", 1776000000000);
  const blkId = makeRexId("block", 1776000000001);

  for (const scenario of [
    { name: "blocked", task: { id: "t1", state: "blocked", workers: { implementation: { status: "running", session: WORKER_SID, window: winId, pane: blkId } } }, expected: "task-blocked" },
    {
      name: "feedback",
      task: {
        id: "t1",
        state: "resolved",
        resolution: "merged",
        details: { merge_commit: MERGE_SHA },
        history: [{ state: "resolved", at: "2026-04-20T00:00:00Z", note: "Hold", source: "dashboard", feedback_id: "f1" }],
        feedback: { id: "f1", acknowledged_id: null },
        workers: { implementation: { status: "running", session: WORKER_SID, window: winId, pane: blkId } },
      },
      expected: "pending-feedback",
    },
  ]) {
    const file = writeFactory(dir, { tasks: [scenario.task] });
    const { client, state } = makeFakeRex({
      windows: [{ window_id: winId }],
      blocks: [{ block_id: blkId, window_id: winId }],
    });
    const res = await runRelease(
      taskArgs(file, "t1", { forceClose: true }),
      idleDeps(client),
    );
    assert.equal(res.exitCode, 0, scenario.name);
    assert.equal(res.output.status, "kept", scenario.name);
    assert.equal(res.output.kept[0].reason, scenario.expected, scenario.name);
    assert.deepEqual(state.closedWindows, [], scenario.name);
    assert.deepEqual(state.closedBlocks, [], scenario.name);
  }
});

test("shared window closes once when all blocks belong to task, or per-block when sibling exists", async (t) => {
  const dir = makeTempDir(t, "rel-shared-win-");
  const winId = makeRexId("window", 1776000000000);
  const implBlk = makeRexId("block", 1776000000001, "7000-8000-000000000001");
  const revBlk = makeRexId("block", 1776000000002, "7000-8000-000000000002");
  const siblingBlk = makeRexId("block", 1776000000003, "7000-8000-000000000003");

  // Case 1: Only impl + review in window -> closeWindow once
  const file1 = writeFactory(dir, {
    tasks: [{
      id: "t1",
      state: "resolved",
      resolution: "merged",
      details: { merge_commit: MERGE_SHA },
      workers: {
        implementation: { status: "running", session: WORKER_SID, window: winId, pane: implBlk },
        review: { status: "running", session: WORKER_SID, window: winId, pane: revBlk },
      },
    }],
  });
  const rex1 = makeFakeRex({
    windows: [{ window_id: winId }],
    blocks: [
      { block_id: implBlk, window_id: winId },
      { block_id: revBlk, window_id: winId },
    ],
  });
  const res1 = await runRelease(
    taskArgs(file1, "t1"),
    idleDeps(rex1.client),
  );
  assert.equal(res1.exitCode, 0);
  assert.equal(res1.output.status, "released");
  assert.deepEqual(rex1.state.closedWindows, [winId]);
  assert.deepEqual(rex1.state.closedBlocks, []);
  assert.deepEqual(res1.output.closed_panes.sort(), [implBlk, revBlk].sort());

  // Case 2: Unrelated sibling in same window -> closes only impl + review blocks, NOT window
  const file2 = writeFactory(dir, {
    tasks: [{
      id: "t1",
      state: "resolved",
      resolution: "merged",
      details: { merge_commit: MERGE_SHA },
      workers: {
        implementation: { status: "running", session: WORKER_SID, window: winId, pane: implBlk },
        review: { status: "running", session: WORKER_SID, window: winId, pane: revBlk },
      },
    }],
  });
  const rex2 = makeFakeRex({
    windows: [{ window_id: winId }],
    blocks: [
      { block_id: implBlk, window_id: winId },
      { block_id: revBlk, window_id: winId },
      { block_id: siblingBlk, window_id: winId },
    ],
  });
  const res2 = await runRelease(
    taskArgs(file2, "t1"),
    idleDeps(rex2.client),
  );
  assert.equal(res2.exitCode, 0);
  assert.equal(res2.output.status, "released");
  assert.deepEqual(rex2.state.closedWindows, []);
  assert.deepEqual(rex2.state.closedBlocks.sort(), [implBlk, revBlk].sort());
  assert.equal(rex2.state.blocks.length, 1);
  assert.equal(rex2.state.blocks[0].block_id, siblingBlk);
});

test("window membership change at close boundary falls back to individual block closes", async (t) => {
  const dir = makeTempDir(t, "rel-recheck-");
  const winId = makeRexId("window", 1776000000000);
  const implBlk = makeRexId("block", 1776000000001, "7000-8000-000000000001");
  const newSibling = makeRexId("block", 1776000000099, "7000-8000-000000000099");

  const file = writeFactory(dir, {
    tasks: [{
      id: "t1",
      state: "resolved",
      resolution: "merged",
      details: { merge_commit: MERGE_SHA },
      workers: { implementation: { status: "running", session: WORKER_SID, window: winId, pane: implBlk } },
    }],
  });

  let snapshotCalls = 0;
  const { client, state } = makeFakeRex({
    windows: [{ window_id: winId }],
    blocks: [{ block_id: implBlk, window_id: winId }],
  });
  const origSnapshot = client.snapshot;
  client.snapshot = async (session) => {
    snapshotCalls++;
    if (snapshotCalls === 2) {
      // Simulate a new sibling appearing right before closeWindow!
      state.blocks.push({ block_id: newSibling, window_id: winId });
    }
    return origSnapshot(session);
  };

  const res = await runRelease(
    taskArgs(file, "t1"),
    idleDeps(client),
  );
  assert.equal(res.exitCode, 0);
  assert.equal(res.output.status, "released");
  assert.deepEqual(state.closedWindows, []);
  assert.deepEqual(state.closedBlocks, [implBlk]);
  assert.equal(state.blocks[0].block_id, newSibling);
});

test("stray candidates are strictly report-only and require newer timestamp + worktree/brief match", async (t) => {
  const dir = makeTempDir(t, "rel-stray-");
  const launchMs = 1776000100000;
  const workerWin = makeRexId("window", launchMs, "7000-8000-000000000001");
  const workerBlk = makeRexId("block", launchMs + 1, "7000-8000-000000000001");
  const strayWin = makeRexId("window", launchMs + 5000, "7000-8000-000000000002");
  const strayBlk = makeRexId("block", launchMs + 5001, "7000-8000-000000000002");
  const oldWin = makeRexId("window", launchMs - 5000, "7000-8000-000000000003");
  const oldBlk = makeRexId("block", launchMs - 4999, "7000-8000-000000000003");
  const unrelatedWin = makeRexId("window", launchMs + 6000, "7000-8000-000000000004");
  const unrelatedBlk = makeRexId("block", launchMs + 6001, "7000-8000-000000000004");

  const wtPath = "/tmp/fake-wt-task-stray";
  const file = writeFactory(dir, {
    tasks: [{
      id: "t1",
      state: "resolved",
      resolution: "merged",
      details: { merge_commit: MERGE_SHA },
      worktree: { path: wtPath, created_by_run: false },
      workers: { implementation: { status: "running", session: WORKER_SID, window: workerWin, pane: workerBlk } },
    }],
  });

  const { client, state } = makeFakeRex({
    windows: [
      { window_id: workerWin },
      { window_id: strayWin },
      { window_id: oldWin },
      { window_id: unrelatedWin },
    ],
    blocks: [
      { block_id: workerBlk, window_id: workerWin },
      { block_id: strayBlk, window_id: strayWin, cwd: wtPath },
      { block_id: oldBlk, window_id: oldWin, cwd: wtPath },
      { block_id: unrelatedBlk, window_id: unrelatedWin, cwd: "/other/dir" },
    ],
    captures: {
      [strayBlk]: "npm test",
      [oldBlk]: "npm test",
      [unrelatedBlk]: "ls",
    },
  });

  const res = await runRelease(
    taskArgs(file, "t1"),
    idleDeps(client),
  );
  assert.equal(res.exitCode, 0);
  assert.equal(res.output.status, "released");
  assert.deepEqual(state.closedWindows, [workerWin]);
  assert.equal(res.output.stray_candidates.length, 1);
  assert.equal(res.output.stray_candidates[0].window, strayWin);
  assert.ok(state.windows.some((w) => w.window_id === strayWin), "stray window must never be closed");
});

test("dry-run acquires no lock, closes no panes, deletes no worktree, and writes no files", async (t) => {
  const { worktreePath } = setupGitRepoWithWorktree(t, "feat/dryrun");
  const dir = makeTempDir(t, "rel-dry-");
  const winId = makeRexId("window", 1776000000000);
  const blkId = makeRexId("block", 1776000000001);

  const file = writeFactory(dir, {
    tasks: [{
      id: "t1",
      state: "resolved",
      resolution: "merged",
      revision: 7,
      details: { merge_commit: MERGE_SHA },
      worktree: { path: worktreePath, created_by_run: true },
      workers: { implementation: { status: "running", session: WORKER_SID, window: winId, pane: blkId } },
    }],
  });
  const before = readFileSync(file, "utf8");

  const { client, state } = makeFakeRex({
    windows: [{ window_id: winId }],
    blocks: [{ block_id: blkId, window_id: winId }],
  });

  const res = await runRelease(
    taskArgs(file, "t1", { dryRun: true }),
    idleDeps(client),
  );

  assert.equal(res.exitCode, 0);
  assert.equal(res.output.status, "dry-run");
  assert.deepEqual(res.output.closed_panes, []);
  assert.deepEqual(res.output.closed_windows, []);
  assert.match(res.output.reason, /^dry-run:would-release:/);
  assert.equal(res.output.worktree?.removed, false);
  assert.equal(res.output.worktree?.reason, "would-delete");
  assert.equal(res.output.revision, 7);
  assert.deepEqual(state.closedWindows, []);
  assert.deepEqual(state.closedBlocks, []);
  assert.equal(readFileSync(file, "utf8"), before);
  assert.ok(existsSync(worktreePath), "worktree must remain on dry-run");
  assert.ok(!existsSync(`${file}.write.lock`), "lock must not be created on dry-run");
});

test("partial close failure marks only verified closed pane, skips worktree delete, and recovers on retry", async (t) => {
  const { worktreePath } = setupGitRepoWithWorktree(t, "feat/partial");
  const dir = makeTempDir(t, "rel-partial-");
  const winId = makeRexId("window", 1776000000000);
  const implBlk = makeRexId("block", 1776000000001, "7000-8000-000000000001");
  const revBlk = makeRexId("block", 1776000000002, "7000-8000-000000000002");
  const sibBlk = makeRexId("block", 1776000000003, "7000-8000-000000000003");

  const file = writeFactory(dir, {
    tasks: [{
      id: "t1",
      state: "resolved",
      resolution: "merged",
      revision: 1,
      details: { merge_commit: MERGE_SHA },
      worktree: { path: worktreePath, created_by_run: true },
      workers: {
        implementation: { status: "running", session: WORKER_SID, window: winId, pane: implBlk },
        review: { status: "running", session: WORKER_SID, window: winId, pane: revBlk },
      },
    }],
  });

  const { client, state } = makeFakeRex({
    windows: [{ window_id: winId }],
    blocks: [
      { block_id: implBlk, window_id: winId },
      { block_id: revBlk, window_id: winId },
      { block_id: sibBlk, window_id: winId },
    ],
    failCloseBlocks: new Set([revBlk]),
  });

  // First attempt: impl closes, rev fails -> partial (exit 1), worktree skipped
  const first = await runRelease(
    taskArgs(file, "t1"),
    idleDeps(client),
  );
  assert.equal(first.exitCode, 1);
  assert.equal(first.output.status, "partial");
  assert.deepEqual(first.output.closed_panes, [implBlk]);
  assert.equal(first.output.worktree?.removed, false);
  assert.ok(existsSync(worktreePath));
  let saved = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(saved.tasks[0].workers.implementation.status, "closed");
  assert.equal(saved.tasks[0].workers.review.status, "running");

  // Second attempt: clear failure -> rev closes and worktree deletes cleanly
  state.failCloseBlocks.clear();
  const second = await runRelease(
    taskArgs(file, "t1"),
    idleDeps(client),
  );
  assert.equal(second.exitCode, 0);
  assert.equal(second.output.status, "released");
  assert.deepEqual(second.output.closed_panes, [revBlk]);
  assert.equal(second.output.worktree?.removed, true);
  assert.ok(!existsSync(worktreePath));
  saved = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(saved.tasks[0].workers.review.status, "closed");
});

test("rule worker release verifies complete result newer than last_run_at and updates rule state", async (t) => {
  const dir = makeTempDir(t, "rel-rule-");
  const winId = makeRexId("window", 1776000000000);
  const blkId = makeRexId("block", 1776000000001);
  const resultName = "backlog-result.json";
  writeFileSync(join(dir, resultName), JSON.stringify({
    rule: "backlog-1",
    role: "backlog",
    outcome: "complete",
    updated_at: "2026-04-20T01:00:00Z",
  }));

  const file = writeFactory(dir, {
    rules: [{
      id: "backlog-1",
      kind: "backlog",
      last_run_at: "2026-04-20T00:30:00Z",
      worker: { status: "running", session: WORKER_SID, window: winId, pane: blkId, result: resultName },
    }],
  });

  const { client, state } = makeFakeRex({
    windows: [{ window_id: winId }],
    blocks: [{ block_id: blkId, window_id: winId }],
  });

  const res = await runRelease(
    ruleArgs(file, "backlog-1"),
    idleDeps(client),
  );
  assert.equal(res.exitCode, 0);
  assert.equal(res.output.status, "released");
  assert.deepEqual(state.closedWindows, [winId]);
  const saved = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(saved.rules[0].worker.status, "closed");
});

test("worktree safety: reused, dirty, shared, unmerged, and merged-PR exact tip vs extra commit", async (t) => {
  // 1. Reused worktree (created_by_run: false) -> kept
  {
    const { worktreePath } = setupGitRepoWithWorktree(t, "feat/reused");
    const dir = makeTempDir(t, "rel-wt-reused-");
    const file = writeFactory(dir, {
      tasks: [{
        id: "t1",
        state: "resolved",
        resolution: "merged",
        details: { merge_commit: "abc" },
        worktree: { path: worktreePath, created_by_run: false },
        workers: { implementation: { status: "closed" } },
      }],
    });
    const { client } = makeFakeRex();
    const res = await runRelease(taskArgs(file, "t1"), { rex: client, env: {} });
    assert.equal(res.exitCode, 0);
    assert.equal(res.output.worktree?.removed, false);
    assert.equal(res.output.worktree?.reason, "not-created-by-run");
    assert.ok(existsSync(worktreePath));
  }

  // 2. Dirty worktree -> refused
  {
    const { worktreePath } = setupGitRepoWithWorktree(t, "feat/dirty");
    writeFileSync(join(worktreePath, "untracked.txt"), "wip\n");
    const dir = makeTempDir(t, "rel-wt-dirty-");
    const file = writeFactory(dir, {
      tasks: [{
        id: "t1",
        state: "resolved",
        resolution: "merged",
        details: { merge_commit: "abc" },
        worktree: { path: worktreePath, created_by_run: true },
        workers: { implementation: { status: "closed" } },
      }],
    });
    const { client } = makeFakeRex();
    const res = await runRelease(taskArgs(file, "t1"), { rex: client, env: {} });
    assert.equal(res.exitCode, 0);
    assert.equal(res.output.worktree?.removed, false);
    assert.equal(res.output.worktree?.reason, "dirty");
    assert.ok(existsSync(worktreePath));
  }

  // 3. Shared worktree referenced by another task -> refused
  {
    const { worktreePath } = setupGitRepoWithWorktree(t, "feat/shared");
    const dir = makeTempDir(t, "rel-wt-shared-");
    const file = writeFactory(dir, {
      tasks: [
        {
          id: "t1",
          state: "resolved",
          resolution: "merged",
          details: { merge_commit: "abc" },
          worktree: { path: worktreePath, created_by_run: true },
          workers: { implementation: { status: "closed" } },
        },
        {
          id: "t2",
          state: "implementation",
          worktree: { path: worktreePath, created_by_run: false },
          workers: {},
        },
      ],
    });
    const { client } = makeFakeRex();
    const res = await runRelease(taskArgs(file, "t1"), { rex: client, env: {} });
    assert.equal(res.exitCode, 0);
    assert.equal(res.output.worktree?.removed, false);
    assert.equal(res.output.worktree?.reason, "shared-worktree");
    assert.ok(existsSync(worktreePath));
  }

  // 4. Squash-merged PR: exact tip deletes, extra local commit beyond PR head refuses
  {
    const { mainRepo, worktreePath } = setupGitRepoWithWorktree(t, "feat/squash");
    git(mainRepo, "remote", "set-url", "origin", "https://github.com/caarlos0/copilot.git");
    writeFileSync(join(worktreePath, "feature.txt"), "v1\n");
    git(worktreePath, "add", "feature.txt");
    git(worktreePath, "commit", "-m", "feat: v1");
    const prHeadSha = git(worktreePath, "rev-parse", "HEAD");

    // Add a fake `gh` binary returning merged PR with head.sha === prHeadSha
    const binDir = makeTempDir(t, "rel-fake-gh-");
    const ghScript = join(binDir, "gh");
    writeFileSync(ghScript, `#!/bin/sh
echo '{"state":"closed","merged":true,"head":{"sha":"${prHeadSha}"}}'
`);
    chmodSync(ghScript, 0o755);
    const oldPath = process.env.PATH ?? "";
    process.env.PATH = `${binDir}:${oldPath}`;
    t.after(() => { process.env.PATH = oldPath; });

    // First add an extra commit after PR head -> must REFUSE!
    writeFileSync(join(worktreePath, "extra.txt"), "after-merge\n");
    git(worktreePath, "add", "extra.txt");
    git(worktreePath, "commit", "-m", "wip: extra commit after PR head");

    const dir = makeTempDir(t, "rel-wt-pr-");
    const file = writeFactory(dir, {
      tasks: [{
        id: "t1",
        state: "resolved",
        resolution: "merged",
        pr: "https://github.com/caarlos0/copilot/pull/42",
        details: { merge_commit: "squashsha" },
        worktree: { path: worktreePath, created_by_run: true },
        workers: { implementation: { status: "closed" } },
      }],
    });
    const { client } = makeFakeRex();
    const refused = await runRelease(
      taskArgs(file, "t1"),
      { rex: client, env: process.env },
    );
    assert.equal(refused.exitCode, 0);
    assert.equal(refused.output.worktree?.removed, false);
    assert.equal(refused.output.worktree?.reason, "commits-after-merged-pr");
    assert.ok(existsSync(worktreePath), "worktree with extra commit beyond merged PR head must not be deleted");

    // Reset back to exact PR head -> now it MUST delete!
    git(worktreePath, "reset", "--hard", prHeadSha);
    const deleted = await runRelease(
      taskArgs(file, "t1"),
      { rex: client, env: process.env },
    );
    assert.equal(deleted.exitCode, 0);
    assert.equal(deleted.output.status, "released");
    assert.equal(deleted.output.worktree?.removed, true);
    assert.ok(!existsSync(worktreePath));
  }
});

test("Rex list error or inconsistent snapshot fails with status error and makes no writes", async (t) => {
  const dir = makeTempDir(t, "rel-rex-err-");
  const winId = makeRexId("window", 1776000000000);
  const blkId = makeRexId("block", 1776000000001);
  const file = writeFactory(dir, {
    tasks: [{
      id: "t1",
      state: "resolved",
      resolution: "merged",
      details: { merge_commit: "abc" },
      workers: { implementation: { status: "running", window: winId, pane: blkId } },
    }],
  });
  const before = readFileSync(file, "utf8");

  // List failure
  const errRex = makeFakeRex({ snapshotError: "rex daemon unavailable" });
  const r1 = await runRelease(taskArgs(file, "t1"), { rex: errRex.client, env: {} });
  assert.equal(r1.exitCode, 1);
  assert.equal(r1.output.status, "error");
  assert.equal(readFileSync(file, "utf8"), before);

  // Inconsistent snapshot (block references unknown window)
  const badSnap = makeFakeRex({
    windows: [],
    blocks: [{ block_id: blkId, window_id: winId }],
  });
  const r2 = await runRelease(taskArgs(file, "t1"), { rex: badSnap.client, env: {} });
  assert.equal(r2.exitCode, 1);
  assert.equal(r2.output.status, "error");
  assert.equal(r2.output.reason, "rex-inconsistent-snapshot");
  assert.equal(readFileSync(file, "utf8"), before);
});

test("release refuses malformed worker state before taking any Rex or file action", async (t) => {
  const dir = makeTempDir(t, "rel-malformed-");
  const winId = makeRexId("window", 1776000000000);
  const blkId = makeRexId("block", 1776000000001);
  const file = writeFactory(dir, {
    tasks: [{
      id: "t1",
      state: "resolved",
      resolution: "merged",
      workers: {
        implementation: {
          status: "running",
          window: winId,
          pane: blkId,
          launched_at: "not a timestamp",
        },
      },
    }],
  });
  const before = readFileSync(file, "utf8");
  const rex = makeFakeRex({
    windows: [{ window_id: winId }],
    blocks: [{ block_id: blkId, window_id: winId }],
  });

  const res = await runRelease(taskArgs(file, "t1"), idleDeps(rex.client));
  assert.equal(res.exitCode, 1);
  assert.equal(res.output.status, "error");
  assert.match(res.stderr ?? "", /launched_at must be a timestamp with a timezone/);
  assert.deepEqual(rex.state.closedWindows, []);
  assert.deepEqual(rex.state.closedBlocks, []);
  assert.equal(readFileSync(file, "utf8"), before);
});

test("end-to-end CLI execution via factory.mjs release outputs single JSON object on stdout", (t) => {
  const { worktreePath } = setupGitRepoWithWorktree(t, "feat/e2e");
  const dir = makeTempDir(t, "rel-e2e-");
  const binDir = makeTempDir(t, "rel-e2e-bin-");
  const winId = makeRexId("window", 1776000000000);
  const blkId = makeRexId("block", 1776000000001);

  const rexScript = join(binDir, "rex");
  writeFileSync(rexScript, `#!/bin/sh
shift # --autostart=false
case "$1 $2" in
  "ls --json")
    echo '{"sessions":[{"session_id":"session:work"}]}'
    ;;
  "window ls")
    echo '{"windows":[]}'
    ;;
  "block ls")
    echo '{"blocks":[]}'
    ;;
  *)
    echo '{}'
    ;;
esac
`);
  chmodSync(rexScript, 0o755);

  const file = writeFactory(dir, {
    tasks: [{
      id: "t1",
      state: "resolved",
      resolution: "merged",
      revision: 2,
      details: { merge_commit: MERGE_SHA },
      worktree: { path: worktreePath, created_by_run: true },
      workers: { implementation: { status: "running", session: WORKER_SID, window: winId, pane: blkId } },
    }],
  });

  const run = spawnSync("node", [FACTORY_BIN, "release", file, "--task", "t1"], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}`, GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  assert.equal(run.status, 0, run.stderr);
  const out = JSON.parse(run.stdout) as ReleaseOutput;
  assert.equal(out.status, "released");
  assert.equal(out.worktree?.removed, true);
  assert.equal(out.revision, 3);
  assert.ok(!existsSync(worktreePath));
  const saved = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(saved.tasks[0].workers.implementation.status, "closed");
});
