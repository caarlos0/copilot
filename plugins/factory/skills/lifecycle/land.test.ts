import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";
import { eventsFile, readEvents } from "./broker.ts";
import { format, type Factory, type Task } from "./factory-data.ts";

const script = join(import.meta.dirname, "factory.mjs");
const headA = "a".repeat(40);
const mergeB = "b".repeat(40);
const otherC = "c".repeat(40);

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function makeTask(id: string, overrides: Partial<Task> = {}): Task {
  const at = "2026-05-01T12:00:00Z";
  const state = overrides.state ?? "review";
  const history = overrides.history ?? [
    overrides.feedback
      ? { state, at, note: "Operator feedback", source: "dashboard" as const, feedback_id: overrides.feedback.id }
      : { state, at, note: null },
  ];
  return {
    id,
    title: `Task ${id}`,
    state,
    updated_at: at,
    revision: 2,
    next_action: "Verify landing",
    issue: null,
    pr: null,
    head: null,
    reviewed_head: null,
    links: [],
    blocker: null,
    resolution: null,
    merge: null,
    workers: { implementation: { status: "idle" } },
    worktree: null,
    history,
    details: { existing: "keep-me" },
    ...overrides,
  };
}

function makeFactory(tasks: Task[]): Factory {
  return {
    format,
    id: "owner.repo-factory",
    project: "owner/repo",
    goal: "Run the factory for owner/repo",
    status: "active",
    updated_at: "2026-05-01T12:00:00Z",
    rex_session: null,
    rules: [],
    limits: { investigation: 3, implementation: 3 },
    budget: { max_parallel_workers: 10 },
    tasks,
  };
}

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "land-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin");
  await mkdir(bin);
  const file = join(dir, "owner.repo-factory.json");
  const writeFactoryFile = async (tasks: Task[]) => {
    await writeFile(file, `${JSON.stringify(makeFactory(tasks), null, 2)}\n`);
  };
  const readFactoryFile = async (): Promise<Factory> => JSON.parse(await readFile(file, "utf8"));
  const writeFakeGh = async (body: string) => {
    const ghPath = join(bin, "gh");
    await writeFile(ghPath, `#!${process.execPath}\n${body}\n`);
    await chmod(ghPath, 0o755);
  };
  const run = (args: string[], options: { cwd?: string; env?: Record<string, string> } = {}) => {
    return spawnSync(process.execPath, [script, "land", ...args], {
      cwd: options.cwd ?? dir,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
        ...options.env,
      },
    });
  };
  return { dir, bin, file, writeFactoryFile, readFactoryFile, writeFakeGh, run };
}

async function initRepo(
  dir: string,
  name: string,
  testBody = 'import { test } from "node:test"; test("ok", () => { console.log("noise on stdout"); });',
) {
  const repo = join(dir, name);
  await mkdir(repo, { recursive: true });
  git(dir, "init", "-q", "-b", "main", repo);
  await writeFile(join(repo, "sample.test.mjs"), `${testBody}\n`);
  git(repo, "add", "sample.test.mjs");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "base");
  return { repo: await realpath(repo), baseSha: git(repo, "rev-parse", "HEAD") };
}

test("help and usage exit codes without reading state", async (t) => {
  const ctx = await setup(t);
  const missingFile = join(ctx.dir, "does-not-exist.json");

  for (const args of [["--help"], ["verify", "--help"]]) {
    const res = ctx.run(args);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /Usage: node factory\.mjs land verify/);
  }

  for (const args of [
    [],
    ["bogus"],
    ["verify"],
    ["verify", missingFile],
    ["verify", missingFile, "--task", "t1", "--merge-commit", "not-a-sha"],
    ["verify", missingFile, "--task", "t1", "--unknown-flag"],
  ]) {
    const res = ctx.run(args);
    assert.equal(res.status, 2, `expected exit 2 for ${args.join(" ")}`);
    assert.equal(res.stdout, "");
  }
});

test("PR MERGED with distinct headRefOid and mergeCommit.oid resolves task and emits task.moved", async (t) => {
  const ctx = await setup(t);
  const prUrl = "https://github.com/owner/repo/pull/42";
  await ctx.writeFactoryFile([
    makeTask("pr-42", {
      issue: "https://github.com/owner/repo/issues/42",
      pr: prUrl,
      head: headA,
      reviewed_head: headA,
      details: { existing: "keep-me" },
    }),
  ]);
  await ctx.writeFakeGh(`
    const args = process.argv.slice(2);
    if (args[0] !== "pr" || args[1] !== "view" || args[2] !== ${JSON.stringify(prUrl)}) process.exit(9);
    process.stdout.write(JSON.stringify({
      state: "MERGED",
      mergeCommit: { oid: ${JSON.stringify(mergeB)} },
      headRefOid: ${JSON.stringify(headA)}
    }));
  `);

  const res = ctx.run(["verify", ctx.file, "--task", "pr-42", "--merge-commit", mergeB]);
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.deepEqual(out, {
    status: "verified",
    reason: null,
    task: "pr-42",
    kind: "pr",
    head: headA,
    merge_commit: mergeB,
    verification: "github",
    test_status: "not-run",
    state: "resolved",
    revision: 3,
  });

  const saved = (await ctx.readFactoryFile()).tasks[0];
  assert.equal(saved.state, "resolved");
  assert.equal(saved.resolution?.outcome, "merged");
  assert.equal(saved.head, headA);
  assert.equal(saved.reviewed_head, headA);
  assert.equal(saved.revision, 3);
  assert.deepEqual(saved.details, { existing: "keep-me", merge_commit: mergeB });
  assert.equal(saved.workers.implementation?.status, "closed");

  const { events } = await readEvents(eventsFile(ctx.file), 0);
  assert.ok(events.some((e) => e.type === "task.moved" && e.task === "pr-42" && e.data?.to === "resolved"));
});

test("PR OPEN, CLOSED, missing mergeCommit, mismatched expected SHA, and gh error are refused/error", async (t) => {
  const ctx = await setup(t);
  const prUrl = "https://github.com/owner/repo/pull/7";
  const cases: { name: string; ghBody: string; extraArgs?: string[]; status: "refused" | "error" }[] = [
    {
      name: "OPEN",
      ghBody: `process.stdout.write(JSON.stringify({ state: "OPEN", mergeCommit: null, headRefOid: "${headA}" }));`,
      status: "refused",
    },
    {
      name: "CLOSED",
      ghBody: `process.stdout.write(JSON.stringify({ state: "CLOSED", mergeCommit: null, headRefOid: "${headA}" }));`,
      status: "refused",
    },
    {
      name: "absent mergeCommit.oid",
      ghBody: `process.stdout.write(JSON.stringify({ state: "MERGED", mergeCommit: null, headRefOid: "${headA}" }));`,
      status: "refused",
    },
    {
      name: "malformed mergeCommit.oid",
      ghBody: `process.stdout.write(JSON.stringify({ state: "MERGED", mergeCommit: { oid: "abc" }, headRefOid: "${headA}" }));`,
      status: "refused",
    },
    {
      name: "mismatched --merge-commit",
      ghBody: `process.stdout.write(JSON.stringify({ state: "MERGED", mergeCommit: { oid: "${mergeB}" }, headRefOid: "${headA}" }));`,
      extraArgs: ["--merge-commit", otherC],
      status: "refused",
    },
    {
      name: "gh failure",
      ghBody: `process.stderr.write("API down\\n"); process.exit(1);`,
      status: "error",
    },
  ];

  for (const tc of cases) {
    await ctx.writeFactoryFile([makeTask("pr-7", { pr: prUrl, head: headA })]);
    await ctx.writeFakeGh(tc.ghBody);
    const res = ctx.run(["verify", ctx.file, "--task", "pr-7", ...(tc.extraArgs ?? [])]);
    assert.equal(res.status, 1, tc.name);
    const out = JSON.parse(res.stdout);
    assert.equal(out.status, tc.status, tc.name);
    assert.equal((await ctx.readFactoryFile()).tasks[0].state, "review", tc.name);
  }
});

test("--run-tests is rejected for PR tasks without invoking gh", async (t) => {
  const ctx = await setup(t);
  const marker = join(ctx.dir, "gh-called");
  await ctx.writeFactoryFile([makeTask("pr-1", { pr: "https://github.com/owner/repo/pull/1" })]);
  await ctx.writeFakeGh(`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "1");`);

  const res = ctx.run(["verify", ctx.file, "--task", "pr-1", "--run-tests"]);
  assert.equal(res.status, 1);
  const out = JSON.parse(res.stdout);
  assert.equal(out.status, "refused");
  assert.equal(out.kind, "pr");
  assert.equal(await readFile(marker, "utf8").catch(() => null), null);
});

test("local task verifies landed stored head against newer main, runs root tests with GIT_CONFIG_GLOBAL=/dev/null, and resolves", async (t) => {
  const ctx = await setup(t);
  const probeFile = join(ctx.dir, "test-probe.json");
  const { repo } = await initRepo(
    ctx.dir,
    "repo",
    `import { writeFileSync } from "node:fs";
import { test } from "node:test";
test("records env and cwd", () => {
  console.log("test stdout must not leak into JSON stdout");
  writeFileSync(${JSON.stringify(probeFile)}, JSON.stringify({
    cwd: process.cwd(),
    gitConfigGlobal: process.env.GIT_CONFIG_GLOBAL ?? null,
  }));
});`,
  );

  // Land task commit, then advance local main with a newer commit.
  await writeFile(join(repo, "feature.txt"), "feature\n");
  git(repo, "add", "feature.txt");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "feature");
  const landedHead = git(repo, "rev-parse", "HEAD");

  await writeFile(join(repo, "later.txt"), "later\n");
  git(repo, "add", "later.txt");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "later");
  const newerTip = git(repo, "rev-parse", "HEAD");
  assert.notEqual(landedHead, newerTip);

  await ctx.writeFactoryFile([makeTask("local-1", { issue: null, pr: null, head: landedHead })]);

  const res = ctx.run(["verify", ctx.file, "--task", "local-1", "--merge-commit", landedHead], { cwd: repo });
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.deepEqual(out, {
    status: "verified",
    reason: null,
    task: "local-1",
    kind: "local",
    head: landedHead,
    merge_commit: landedHead,
    verification: "local-ancestry",
    test_status: "passed",
    state: "resolved",
    revision: 3,
  });

  const probe = JSON.parse(await readFile(probeFile, "utf8"));
  assert.equal(await realpath(probe.cwd), repo);
  assert.equal(probe.gitConfigGlobal, "/dev/null");

  const saved = (await ctx.readFactoryFile()).tasks[0];
  assert.equal(saved.state, "resolved");
  assert.equal(saved.resolution?.outcome, "merged");
  assert.equal(saved.details?.merge_commit, landedHead);
  assert.equal(saved.details?.existing, "keep-me");
  assert.equal((saved.details?.land_test as { status?: string; tip?: string })?.status, "passed");
  assert.equal((saved.details?.land_test as { status?: string; tip?: string })?.tip, newerTip);

  const { events } = await readEvents(eventsFile(ctx.file), 0);
  assert.ok(events.some((e) => e.type === "task.moved" && e.task === "local-1" && e.data?.to === "resolved"));
});

test("local task falls back to saved task worktree HEAD and rejects foreign worktree", async (t) => {
  const ctx = await setup(t);
  const { repo } = await initRepo(ctx.dir, "repo");
  const wt = join(ctx.dir, "wt-task");
  git(repo, "worktree", "add", "-q", "-b", "task-branch", wt);
  await writeFile(join(wt, "wt.txt"), "from worktree\n");
  git(wt, "add", "wt.txt");
  git(wt, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "wt commit");
  const wtHead = git(wt, "rev-parse", "HEAD");
  git(repo, "merge", "--ff-only", "-q", "task-branch");

  await ctx.writeFactoryFile([
    makeTask("local-wt", { issue: null, pr: null, head: null, worktree: { path: wt, created_by_run: true } }),
  ]);

  const res = ctx.run(["verify", ctx.file, "--task", "local-wt"], { cwd: repo });
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.status, "verified");
  assert.equal(out.head, wtHead);
  assert.equal(out.merge_commit, wtHead);

  // Foreign worktree from another git repository is refused.
  const { repo: otherRepo } = await initRepo(ctx.dir, "other-repo");
  await ctx.writeFactoryFile([
    makeTask("local-foreign", { issue: null, pr: null, head: null, worktree: { path: otherRepo, created_by_run: true } }),
  ]);
  const bad = ctx.run(["verify", ctx.file, "--task", "local-foreign"], { cwd: repo });
  assert.equal(bad.status, 1);
  assert.equal(JSON.parse(bad.stdout).status, "refused");
});

test("local task rejects remote-only ancestry, missing commit, and non-ancestor commit", async (t) => {
  const ctx = await setup(t);
  const { repo } = await initRepo(ctx.dir, "repo");

  // Create a commit on a side branch and point refs/remotes/origin/main to it, but NOT refs/heads/main.
  git(repo, "switch", "-q", "-c", "side");
  await writeFile(join(repo, "side.txt"), "side\n");
  git(repo, "add", "side.txt");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "side commit");
  const sideSha = git(repo, "rev-parse", "HEAD");
  git(repo, "update-ref", "refs/remotes/origin/main", sideSha);
  git(repo, "switch", "-q", "main");

  await ctx.writeFactoryFile([makeTask("remote-only", { issue: null, pr: null, head: sideSha })]);
  const r1 = ctx.run(["verify", ctx.file, "--task", "remote-only"], { cwd: repo });
  assert.equal(r1.status, 1);
  assert.equal(JSON.parse(r1.stdout).status, "refused");

  await ctx.writeFactoryFile([makeTask("missing-sha", { issue: null, pr: null, head: otherC })]);
  const r2 = ctx.run(["verify", ctx.file, "--task", "missing-sha"], { cwd: repo });
  assert.equal(r2.status, 1);
  assert.equal(JSON.parse(r2.stdout).status, "refused");
});

test("local root test failure records details.land_test without resolving, writing merge_commit, or resetting branch", async (t) => {
  const ctx = await setup(t);
  const { repo, baseSha } = await initRepo(
    ctx.dir,
    "repo",
    'import assert from "node:assert/strict"; import { test } from "node:test"; test("fails", () => { assert.equal(1, 2); });',
  );
  await ctx.writeFactoryFile([makeTask("local-fail", { issue: null, pr: null, head: baseSha })]);

  const res = ctx.run(["verify", ctx.file, "--task", "local-fail"], { cwd: repo });
  assert.equal(res.status, 1);
  const out = JSON.parse(res.stdout);
  assert.equal(out.status, "refused");
  assert.equal(out.test_status, "failed");
  assert.equal(out.state, "review");
  assert.equal(out.revision, 3);

  const saved = (await ctx.readFactoryFile()).tasks[0];
  assert.equal(saved.state, "review");
  assert.equal(saved.resolution, null);
  assert.equal(saved.details?.merge_commit, undefined);
  assert.equal(saved.details?.existing, "keep-me");
  const landTest = saved.details?.land_test as { status?: string; tip?: string; exit_code?: number; signal?: string | null };
  assert.equal(landTest?.status, "failed");
  assert.equal(landTest?.tip, baseSha);
  assert.equal(landTest?.exit_code, 1);
  assert.equal(landTest?.signal, null);
  assert.equal(git(repo, "rev-parse", "refs/heads/main"), baseSha);
});

test("local task refuses dirty checkout, wrong branch, and base advancing during tests", async (t) => {
  const ctx = await setup(t);
  const { repo, baseSha } = await initRepo(ctx.dir, "repo");
  await ctx.writeFactoryFile([makeTask("local-clean", { issue: null, pr: null, head: baseSha })]);

  // Dirty working tree
  await writeFile(join(repo, "untracked.txt"), "dirty\n");
  const dirty = ctx.run(["verify", ctx.file, "--task", "local-clean"], { cwd: repo });
  assert.equal(dirty.status, 1);
  assert.equal(JSON.parse(dirty.stdout).status, "refused");
  assert.equal(JSON.parse(dirty.stdout).test_status, "not-run");
  await rm(join(repo, "untracked.txt"));

  // Wrong branch
  git(repo, "switch", "-q", "-c", "other");
  const wrong = ctx.run(["verify", ctx.file, "--task", "local-clean"], { cwd: repo });
  assert.equal(wrong.status, 1);
  assert.equal(JSON.parse(wrong.stdout).status, "refused");
  assert.equal(JSON.parse(wrong.stdout).test_status, "not-run");
  git(repo, "switch", "-q", "main");

  // Base advancing during tests -> inconclusive, refuses resolution
  const { repo: advRepo } = await initRepo(
    ctx.dir,
    "adv-repo",
    `import { execFileSync } from "node:child_process";
import { test } from "node:test";
test("advances main during test", () => {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "concurrent"], {
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
});`,
  );
  const advBase = git(advRepo, "rev-parse", "HEAD");
  await ctx.writeFactoryFile([makeTask("local-adv", { issue: null, pr: null, head: advBase })]);
  const inc = ctx.run(["verify", ctx.file, "--task", "local-adv"], { cwd: advRepo });
  assert.equal(inc.status, 1);
  const out = JSON.parse(inc.stdout);
  assert.equal(out.status, "refused");
  assert.equal(out.test_status, "inconclusive");
  assert.equal((await ctx.readFactoryFile()).tasks[0].state, "review");
});

test("pending feedback is rejected before subprocesses; acknowledged feedback succeeds", async (t) => {
  const ctx = await setup(t);
  const marker = join(ctx.dir, "gh-called");
  const prUrl = "https://github.com/owner/repo/pull/9";
  await ctx.writeFakeGh(`
    require("node:fs").writeFileSync(${JSON.stringify(marker)}, "1");
    process.stdout.write(JSON.stringify({ state: "MERGED", mergeCommit: { oid: "${mergeB}" }, headRefOid: "${headA}" }));
  `);

  await ctx.writeFactoryFile([
    makeTask("fb-pending", {
      pr: prUrl,
      feedback: { id: "fb-1", acknowledged_id: null },
    }),
  ]);
  const pending = ctx.run(["verify", ctx.file, "--task", "fb-pending"]);
  assert.equal(pending.status, 1);
  assert.equal(JSON.parse(pending.stdout).status, "refused");
  assert.equal(await readFile(marker, "utf8").catch(() => null), null);

  await ctx.writeFactoryFile([
    makeTask("fb-ack", {
      pr: prUrl,
      feedback: { id: "fb-1", acknowledged_id: "fb-1" },
    }),
  ]);
  const ack = ctx.run(["verify", ctx.file, "--task", "fb-ack"]);
  assert.equal(ack.status, 0, ack.stderr);
  assert.equal(JSON.parse(ack.stdout).status, "verified");
  assert.equal((await ctx.readFactoryFile()).tasks[0].state, "resolved");
});

test("revision race during gh probe fails with error and does not retry or overwrite", async (t) => {
  const ctx = await setup(t);
  const prUrl = "https://github.com/owner/repo/pull/11";
  await ctx.writeFactoryFile([makeTask("race-1", { pr: prUrl, revision: 2 })]);
  await ctx.writeFakeGh(`
    const fs = require("node:fs");
    const file = ${JSON.stringify(ctx.file)};
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    data.tasks[0].revision = 3;
    data.tasks[0].next_action = "Concurrent edit";
    fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\\n");
    process.stdout.write(JSON.stringify({ state: "MERGED", mergeCommit: { oid: "${mergeB}" }, headRefOid: "${headA}" }));
  `);

  const res = ctx.run(["verify", ctx.file, "--task", "race-1"]);
  assert.equal(res.status, 1);
  const out = JSON.parse(res.stdout);
  assert.equal(out.status, "error");
  const saved = (await ctx.readFactoryFile()).tasks[0];
  assert.equal(saved.state, "review");
  assert.equal(saved.revision, 3);
  assert.equal(saved.next_action, "Concurrent edit");
});

test("issue-only and already-resolved non-merged tasks are rejected", async (t) => {
  const ctx = await setup(t);
  await ctx.writeFactoryFile([
    makeTask("issue-only", { state: "implementation", issue: "https://github.com/owner/repo/issues/5", pr: null }),
    makeTask("cancelled-1", {
      issue: null,
      pr: null,
      state: "resolved",
      resolution: { outcome: "cancelled", at: "2026-05-01T12:00:00Z", note: "nope" },
    }),
  ]);

  const r1 = ctx.run(["verify", ctx.file, "--task", "issue-only"]);
  assert.equal(r1.status, 1);
  assert.equal(JSON.parse(r1.stdout).status, "refused");

  const r2 = ctx.run(["verify", ctx.file, "--task", "cancelled-1"]);
  assert.equal(r2.status, 1);
  assert.equal(JSON.parse(r2.stdout).status, "refused");
});

test("dry-run runs probes without modifying factory file or emitting events", async (t) => {
  const ctx = await setup(t);
  const { repo, baseSha } = await initRepo(ctx.dir, "repo");
  await ctx.writeFactoryFile([makeTask("dry-local", { issue: null, pr: null, head: baseSha })]);
  const before = await readFile(ctx.file, "utf8");

  const res = ctx.run(["verify", ctx.file, "--task", "dry-local", "--dry-run"], { cwd: repo });
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.status, "dry_run");
  assert.equal(out.test_status, "passed");
  assert.equal(out.state, "review");
  assert.equal(out.revision, 2);

  assert.equal(await readFile(ctx.file, "utf8"), before);
  assert.equal((await readEvents(eventsFile(ctx.file), 0)).events.length, 0);
});

test("idempotent merged repeat returns already_verified without writing and refuses conflicting SHA", async (t) => {
  const ctx = await setup(t);
  const prUrl = "https://github.com/owner/repo/pull/22";
  await ctx.writeFakeGh(`
    process.stdout.write(JSON.stringify({ state: "MERGED", mergeCommit: { oid: "${mergeB}" }, headRefOid: "${headA}" }));
  `);

  await ctx.writeFactoryFile([
    makeTask("merged-ok", {
      pr: prUrl,
      state: "resolved",
      revision: 5,
      resolution: { outcome: "merged", at: "2026-05-01T12:00:00Z", note: null },
      details: { merge_commit: mergeB },
    }),
  ]);
  const before = await readFile(ctx.file, "utf8");
  const ok = ctx.run(["verify", ctx.file, "--task", "merged-ok"]);
  assert.equal(ok.status, 0, ok.stderr);
  const out = JSON.parse(ok.stdout);
  assert.equal(out.status, "already_verified");
  assert.equal(out.revision, 5);
  assert.equal(await readFile(ctx.file, "utf8"), before);

  await ctx.writeFactoryFile([
    makeTask("merged-conflict", {
      pr: prUrl,
      state: "resolved",
      revision: 5,
      resolution: { outcome: "merged", at: "2026-05-01T12:00:00Z", note: null },
      details: { merge_commit: otherC },
    }),
  ]);
  const conflict = ctx.run(["verify", ctx.file, "--task", "merged-conflict"]);
  assert.equal(conflict.status, 1);
  assert.equal(JSON.parse(conflict.stdout).status, "refused");
});
