import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";

const script = join(import.meta.dirname, "factory.mjs");
const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

const shaA = "a".repeat(40);
const shaB = "b".repeat(40);
const shaC = "c".repeat(40);

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: gitEnv,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

async function initGitRepo(dir: string) {
  await mkdir(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  await writeFile(join(dir, "README.md"), "init\n");
  git(dir, "add", "README.md");
  git(dir, "commit", "-m", "init");
  const mainSha = git(dir, "rev-parse", "HEAD");
  return { mainSha };
}

function baseTaskResult(overrides: Record<string, unknown> = {}) {
  return {
    outcome: "complete",
    summary: "Done",
    verdict: null,
    pr: null,
    head: null,
    review: { id: null, url: null, event: null, commit: null },
    merge_authorization: null,
    merged: false,
    blocker: null,
    evidence: { reproduction: "checked", checks: "passed", pushed: false, gaps: "" },
    ...overrides,
  };
}

async function setupFixture(t: TestContext, opts: { ghResponse?: unknown } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "result-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const factory = join(dir, "owner.repo-factory.json");
  const log = join(dir, "owner.repo-factory-events.jsonl");

  let extraEnv: Record<string, string> = {};
  if (opts.ghResponse !== undefined) {
    const binDir = join(dir, "bin");
    await mkdir(binDir, { recursive: true });
    const ghResponseFile = join(dir, "gh-response.json");
    await writeFile(ghResponseFile, JSON.stringify(opts.ghResponse));
    const ghScript = join(dir, "gh.js");
    await writeFile(
      ghScript,
      `const fs = require("node:fs");
const data = JSON.parse(fs.readFileSync(${JSON.stringify(ghResponseFile)}, "utf8"));
if (data.exit) { process.stderr.write(data.stderr || "gh error"); process.exit(data.exit); }
process.stdout.write(JSON.stringify(data));
`,
    );
    const ghBin = join(binDir, "gh");
    await writeFile(ghBin, `#!/bin/sh\nexec "${process.execPath}" "${ghScript}" "$@"\n`);
    await chmod(ghBin, 0o755);
    extraEnv = { PATH: `${binDir}${delimiter}${process.env.PATH}` };
  }

  const run = (...args: string[]) =>
    spawnSync(process.execPath, [script, ...args], {
      encoding: "utf8",
      env: { ...gitEnv, ...extraEnv },
    });

  const writeFactoryFile = async (overrides: Record<string, unknown> = {}) => {
    const now = "2026-12-08T10:00:00Z";
    const data = {
      format: "factory/v1",
      id: "owner.repo-factory",
      project: "owner/repo",
      goal: "Run factory",
      status: "active",
      updated_at: now,
      rex_session: null,
      rules: [],
      limits: { investigation: 3, implementation: 3 },
      budget: { max_parallel_workers: 10 },
      tasks: [],
      ...overrides,
    };
    await writeFile(factory, `${JSON.stringify(data, null, 2)}\n`);
    return data;
  };

  const setGhResponse = async (response: unknown) => {
    await writeFile(join(dir, "gh-response.json"), JSON.stringify(response));
  };

  const readLog = async () => {
    try {
      const text = await readFile(log, "utf8");
      return text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    } catch {
      return [];
    }
  };

  return { dir, factory, log, run, writeFactoryFile, setGhResponse, readLog };
}

function makeTask(overrides: Record<string, unknown> = {}) {
  const now = "2026-12-08T10:00:00Z";
  return {
    id: "t1",
    title: "Fix bug",
    state: "investigation",
    updated_at: now,
    revision: 1,
    next_action: "Investigate",
    issue: null,
    pr: null,
    head: null,
    reviewed_head: null,
    links: [],
    history: [{ state: "investigation", at: now, note: null }],
    feedback: null,
    blocker: null,
    resolution: null,
    merge: null,
    workers: {
      investigation: { status: "running", result: "t1-investigation-result.json", launched_at: "2026-12-08T09:55:00Z" },
    },
    worktree: null,
    details: {},
    ...overrides,
  };
}

test("result publish task round trip injects metadata, writes 0600, emits worker.result, and apply transitions", async (t) => {
  const f = await setupFixture(t);
  await f.writeFactoryFile({ tasks: [makeTask()] });

  const inputPath = join(f.dir, "draft.json");
  await writeFile(inputPath, JSON.stringify(baseTaskResult({ verdict: "implement", summary: "Ready to implement" })));

  const pub = f.run("result", "publish", f.factory, "--task", "t1", "--role", "investigation", "--input", inputPath);
  assert.equal(pub.status, 0, pub.stderr);
  const pubOut = JSON.parse(pub.stdout);
  assert.equal(pubOut.status, "published");
  assert.equal(pubOut.reason, null);
  assert.equal(pubOut.result, "t1-investigation-result.json");
  assert.equal(pubOut.outcome, "complete");
  assert.equal(pubOut.head, null);
  assert.equal(pubOut.feedback_id, null);
  assert.ok(pubOut.event_id);

  const destPath = join(f.dir, "t1-investigation-result.json");
  assert.equal((await stat(destPath)).mode & 0o777, 0o600);
  const saved = JSON.parse(await readFile(destPath, "utf8"));
  assert.equal(saved.task, "t1");
  assert.equal(saved.role, "investigation");
  assert.equal(saved.feedback_id, null);
  assert.ok(saved.updated_at);

  const events = await f.readLog();
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "worker.result");
  assert.equal(events[0].id, pubOut.event_id);

  // Apply transitions investigation -> implementation.
  const app = f.run("result", "apply", f.factory, "--task", "t1", "--role", "investigation");
  assert.equal(app.status, 0, app.stderr);
  const appOut = JSON.parse(app.stdout);
  assert.equal(appOut.status, "applied");
  assert.equal(appOut.old_state, "investigation");
  assert.equal(appOut.state, "implementation");
  assert.equal(appOut.revision, 2);

  // Exact replay returns unchanged.
  const replay = f.run("result", "apply", f.factory, "--task", "t1", "--role", "investigation");
  assert.equal(replay.status, 0, replay.stderr);
  const replayOut = JSON.parse(replay.stdout);
  assert.equal(replayOut.status, "unchanged");
  assert.equal(replayOut.reason, "already-applied");
  assert.equal(replayOut.revision, 2);
});

test("result publish rule preserves backlog issues/candidates and factory-improve/v1 fields", async (t) => {
  const f = await setupFixture(t);
  await f.writeFactoryFile({
    rules: [
      {
        id: "nightly-backlog",
        description: "Find backlog work",
        enabled: true,
        kind: "backlog",
        worker: { status: "running", result: "nightly-backlog-result.json" },
      },
      {
        id: "weekly-improve",
        description: "Self improve",
        enabled: true,
        kind: "improve",
        worker: { status: "running", result: "weekly-improve-result.json" },
      },
    ],
  });

  const backlogIn = join(f.dir, "backlog-in.json");
  await writeFile(backlogIn, JSON.stringify({
    outcome: "complete",
    summary: "Found 2 candidates",
    issues: ["#10", "#11"],
    candidates: [{ id: "c1", title: "Fix lint" }],
  }));
  const pubB = f.run("result", "publish", f.factory, "--rule", "nightly-backlog", "--role", "backlog", "--input", backlogIn);
  assert.equal(pubB.status, 0, pubB.stderr);
  const savedB = JSON.parse(await readFile(join(f.dir, "nightly-backlog-result.json"), "utf8"));
  assert.deepEqual(savedB.issues, ["#10", "#11"]);
  assert.deepEqual(savedB.candidates, [{ id: "c1", title: "Fix lint" }]);
  assert.equal(savedB.task, "nightly-backlog");
  assert.equal(savedB.role, "backlog");

  const improveIn = join(f.dir, "improve-in.json");
  await writeFile(improveIn, JSON.stringify({
    format: "factory-improve/v1",
    outcome: "complete",
    window: { from: "2026-12-01T00:00:00Z", to: "2026-12-08T00:00:00Z", sessions: 4 },
    previous: null,
    change: { kind: "rule", summary: "Batch lookups", apply: "Add: Batch independent issue lookups." },
    findings: [{ class: "polling", summary: "none", evidence: [] }],
  }));
  const pubI = f.run("result", "publish", f.factory, "--rule", "weekly-improve", "--role", "improve", "--input", improveIn);
  assert.equal(pubI.status, 0, pubI.stderr);
  const savedI = JSON.parse(await readFile(join(f.dir, "weekly-improve-result.json"), "utf8"));
  assert.equal(savedI.format, "factory-improve/v1");
  assert.deepEqual(savedI.change, { kind: "rule", summary: "Batch lookups", apply: "Add: Batch independent issue lookups." });
  assert.equal(savedI.task, "weekly-improve");
  assert.equal(savedI.role, "improve");

  // Mismatched rule role exits 2.
  const badRole = f.run("result", "publish", f.factory, "--rule", "weekly-improve", "--role", "backlog", "--input", improveIn);
  assert.equal(badRole.status, 2);

  for (const change of [{ kind: "skill", apply: "Edit the plugin" }, { kind: "rule", apply: " " }]) {
    await writeFile(improveIn, JSON.stringify({ outcome: "complete", change }));
    const refused = f.run("result", "publish", f.factory, "--rule", "weekly-improve", "--role", "improve", "--input", improveIn);
    assert.equal(refused.status, 2);
    assert.equal(JSON.parse(refused.stdout).reason, "invalid-result");
  }
  assert.deepEqual(JSON.parse(await readFile(join(f.dir, "weekly-improve-result.json"), "utf8")), savedI);
});

test("result publish rejects invalid flags, malformed JSON, bad paths/symlinks, and preserves old output on preflight failure", async (t) => {
  const f = await setupFixture(t);
  const wt = join(f.dir, "wt");
  const { mainSha } = await initGitRepo(wt);
  await f.writeFactoryFile({
    tasks: [
      makeTask({
        state: "implementation",
        history: [{ state: "implementation", at: "2026-12-08T10:00:00Z", note: null }],
        worktree: { path: wt, created_by_run: true },
        workers: {
          implementation: { status: "running", result: "t1-impl-result.json" },
        },
      }),
    ],
  });

  // Relative --input -> exit 2.
  const rel = f.run("result", "publish", f.factory, "--task", "t1", "--role", "implementation", "--input", "draft.json");
  assert.equal(rel.status, 2);

  // Both --task and --rule -> exit 2.
  const both = f.run("result", "publish", f.factory, "--task", "t1", "--rule", "r1", "--role", "implementation", "--input", join(f.dir, "x.json"));
  assert.equal(both.status, 2);

  // Symlink factory alias -> exit 1.
  const alias = join(f.dir, "alias-factory.json");
  await symlink(f.factory, alias);
  const badJson = join(f.dir, "bad.json");
  await writeFile(badJson, "{not json");
  assert.equal(f.run("result", "publish", alias, "--task", "t1", "--role", "implementation", "--input", badJson).status, 1);

  // Malformed JSON -> exit 2.
  assert.equal(f.run("result", "publish", f.factory, "--task", "t1", "--role", "implementation", "--input", badJson).status, 2);

  // Preflight failure (dirty worktree) preserves previous result file and records emit-refused stop.
  const dest = join(f.dir, "t1-impl-result.json");
  await writeFile(dest, '{"old":true}\n');
  await writeFile(join(wt, "dirty.txt"), "uncommitted\n");
  const draft = join(f.dir, "impl-draft.json");
  await writeFile(draft, JSON.stringify(baseTaskResult({ head: mainSha, summary: "Committed" })));

  const failed = f.run("result", "publish", f.factory, "--task", "t1", "--role", "implementation", "--input", draft);
  assert.equal(failed.status, 1);
  assert.equal(JSON.parse(failed.stdout).reason, "dirty-worktree");
  assert.equal(await readFile(dest, "utf8"), '{"old":true}\n');
  const events = await f.readLog();
  assert.ok(events.some((e) => e.type === "stop.recorded" && e.data.cause === "emit-refused"));

  // Dry-run refusal does NOT record a stop or modify files.
  const beforeLogSize = (await stat(f.log)).size;
  const dryFail = f.run("result", "publish", f.factory, "--task", "t1", "--role", "implementation", "--input", draft, "--dry-run");
  assert.equal(dryFail.status, 1);
  assert.equal((await stat(f.log)).size, beforeLogSize);
});

test("result publish emits companion worker.blocked and pr.merged events, and skips pr.merged on local landings", async (t) => {
  const f = await setupFixture(t);
  await f.writeFactoryFile({
    tasks: [
      makeTask({
        id: "t-pr",
        state: "implementation",
        pr: "https://github.com/owner/repo/pull/42",
        history: [{ state: "implementation", at: "2026-12-08T10:00:00Z", note: null }],
        workers: { implementation: { status: "running", result: "t-pr-impl.json" } },
      }),
      makeTask({
        id: "t-local",
        state: "implementation",
        history: [{ state: "implementation", at: "2026-12-08T10:00:00Z", note: null }],
        workers: { implementation: { status: "running", result: "t-local-impl.json" } },
      }),
    ],
  });

  // Blocked emits worker.result + worker.blocked.
  const blockedIn = join(f.dir, "blocked.json");
  await writeFile(blockedIn, JSON.stringify(baseTaskResult({
    outcome: "blocked",
    blocker: { reason: "Need API key", class: "outside-action", owner: "operator" },
  })));
  const resB = f.run("result", "publish", f.factory, "--task", "t-local", "--role", "implementation", "--input", blockedIn);
  assert.equal(resB.status, 0, resB.stderr);

  // PR landing emits worker.result + pr.merged.
  const prMergedIn = join(f.dir, "pr-merged.json");
  await writeFile(prMergedIn, JSON.stringify(baseTaskResult({
    pr: "https://github.com/owner/repo/pull/42",
    head: shaA,
    merged: true,
    merge_commit: shaB,
  })));
  const resP = f.run("result", "publish", f.factory, "--task", "t-pr", "--role", "implementation", "--input", prMergedIn);
  assert.equal(resP.status, 0, resP.stderr);

  // Local landing emits worker.result only.
  const localMergedIn = join(f.dir, "local-merged.json");
  await writeFile(localMergedIn, JSON.stringify(baseTaskResult({
    head: shaA,
    merged: true,
  })));
  const resL = f.run("result", "publish", f.factory, "--task", "t-local", "--role", "implementation", "--input", localMergedIn);
  assert.equal(resL.status, 0, resL.stderr);

  const events = await f.readLog();
  assert.deepEqual(
    events.map((e) => [e.task, e.type]),
    [
      ["t-local", "worker.result"],
      ["t-local", "worker.blocked"],
      ["t-pr", "worker.result"],
      ["t-pr", "pr.merged"],
      ["t-local", "worker.result"],
    ],
  );
  assert.equal(events[3].data.merge_commit, shaB);
});

test("dry-run publish and apply leave factory, artifact, and log byte-identical", async (t) => {
  const f = await setupFixture(t);
  await f.writeFactoryFile({ tasks: [makeTask()] });
  const factoryBefore = await readFile(f.factory, "utf8");

  const draft = join(f.dir, "draft.json");
  await writeFile(draft, JSON.stringify(baseTaskResult({ verdict: "already-fixed", summary: "Fixed upstream" })));

  const dryPub = f.run("result", "publish", f.factory, "--task", "t1", "--role", "investigation", "--input", draft, "--dry-run");
  assert.equal(dryPub.status, 0, dryPub.stderr);
  assert.equal(JSON.parse(dryPub.stdout).status, "dry-run");
  assert.equal(JSON.parse(dryPub.stdout).event_id, null);
  assert.equal(await readFile(join(f.dir, "t1-investigation-result.json"), "utf8").catch(() => null), null);
  assert.equal(await readFile(f.log, "utf8").catch(() => null), null);
  assert.equal(await readFile(f.factory, "utf8"), factoryBefore);

  // Publish for real, then dry-run apply.
  assert.equal(f.run("result", "publish", f.factory, "--task", "t1", "--role", "investigation", "--input", draft).status, 0);
  const logBefore = await readFile(f.log, "utf8");
  const artifactBefore = await readFile(join(f.dir, "t1-investigation-result.json"), "utf8");

  const dryApp = f.run("result", "apply", f.factory, "--task", "t1", "--role", "investigation", "--dry-run");
  assert.equal(dryApp.status, 0, dryApp.stderr);
  const dryAppOut = JSON.parse(dryApp.stdout);
  assert.equal(dryAppOut.status, "dry-run");
  assert.equal(dryAppOut.old_state, "investigation");
  assert.equal(dryAppOut.state, "resolved");
  assert.equal(dryAppOut.revision, 2);

  assert.equal(await readFile(f.factory, "utf8"), factoryBefore);
  assert.equal(await readFile(f.log, "utf8"), logBefore);
  assert.equal(await readFile(join(f.dir, "t1-investigation-result.json"), "utf8"), artifactBefore);
});

test("reconcile and apply agree when new feedback supersedes a saved result", async (t) => {
  const f = await setupFixture(t);
  const draft = join(f.dir, "draft.json");
  const task = makeTask();
  await f.writeFactoryFile({ tasks: [task] });
  const publish = async (feedback_id: string | null) => {
    await writeFile(draft, JSON.stringify(baseTaskResult({
      verdict: "implement", feedback_id, updated_at: "2026-12-08T10:00:00Z",
    })));
    const result = f.run("result", "publish", f.factory, "--task", "t1", "--role", "investigation", "--input", draft);
    assert.equal(result.status, 0, result.stderr);
  };
  const pendingResults = () => {
    const result = f.run("reconcile", f.factory);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).findings.filter(({ kind }: { kind: string }) => kind === "unprocessed-result");
  };
  const apply = () => f.run("result", "apply", f.factory, "--task", "t1", "--role", "investigation", "--dry-run");
  await publish(null);
  assert.equal(pendingResults().length, 1);
  assert.equal(apply().status, 0);

  const feedbackId = "fb-123";
  await f.writeFactoryFile({
    tasks: [makeTask({
      updated_at: "2026-12-08T10:01:00Z",
      history: [
        ...task.history,
        { state: "investigation", at: "2026-12-08T10:01:00Z", note: "Check again", source: "dashboard", feedback_id: feedbackId },
      ],
      feedback: { id: feedbackId, acknowledged_id: feedbackId },
    })],
  });
  const stale = apply();
  assert.equal(stale.status, 1, stale.stderr);
  assert.equal(JSON.parse(stale.stdout).reason, "stale-feedback");
  assert.deepEqual(pendingResults(), []);

  await publish(feedbackId);
  assert.equal(pendingResults().length, 1);
  const current = apply();
  assert.equal(current.status, 0, current.stderr);
  assert.equal(JSON.parse(current.stdout).state, "implementation");
});

test("feedback fences block pending and stale feedback_id, and launch fence blocks pre-launch results", async (t) => {
  const f = await setupFixture(t);
  const fbId = "fb-123";
  await f.writeFactoryFile({
    tasks: [
      makeTask({
        history: [
          { state: "investigation", at: "2026-12-08T10:00:00Z", note: null },
          { state: "investigation", at: "2026-12-08T10:01:00Z", note: "Check edge case", source: "dashboard", feedback_id: fbId },
        ],
        feedback: { id: fbId, acknowledged_id: null },
      }),
    ],
  });

  const draft = join(f.dir, "draft.json");
  await writeFile(draft, JSON.stringify(baseTaskResult({ verdict: "implement", feedback_id: fbId })));

  // Pending feedback refuses publish.
  const pubPending = f.run("result", "publish", f.factory, "--task", "t1", "--role", "investigation", "--input", draft);
  assert.equal(pubPending.status, 1);
  assert.equal(JSON.parse(pubPending.stdout).reason, "feedback-pending");

  // Acknowledge feedback; missing feedback_id in draft is still refused.
  await f.writeFactoryFile({
    tasks: [
      makeTask({
        history: [
          { state: "investigation", at: "2026-12-08T10:00:00Z", note: null },
          { state: "investigation", at: "2026-12-08T10:01:00Z", note: "Check edge case", source: "dashboard", feedback_id: fbId },
        ],
        feedback: { id: fbId, acknowledged_id: fbId },
      }),
    ],
  });
  const missingFb = join(f.dir, "no-fb.json");
  await writeFile(missingFb, JSON.stringify(baseTaskResult({ verdict: "implement" })));
  const pubMissing = f.run("result", "publish", f.factory, "--task", "t1", "--role", "investigation", "--input", missingFb);
  assert.equal(pubMissing.status, 1);
  assert.equal(JSON.parse(pubMissing.stdout).reason, "feedback-mismatch");

  // Pre-launch updated_at is refused on apply.
  const preLaunch = join(f.dir, "pre-launch.json");
  await writeFile(preLaunch, JSON.stringify(baseTaskResult({
    verdict: "implement",
    feedback_id: fbId,
    updated_at: "2026-12-08T09:00:00Z",
  })));
  assert.equal(f.run("result", "publish", f.factory, "--task", "t1", "--role", "investigation", "--input", preLaunch).status, 0);
  const appStale = f.run("result", "apply", f.factory, "--task", "t1", "--role", "investigation");
  assert.equal(appStale.status, 1);
  assert.equal(JSON.parse(appStale.stdout).reason, "stale-worker-result");

  // Current timestamp + matching feedback_id succeeds.
  const good = join(f.dir, "good.json");
  await writeFile(good, JSON.stringify(baseTaskResult({
    verdict: "implement",
    feedback_id: fbId,
    updated_at: "2026-12-08T10:05:00Z",
  })));
  assert.equal(f.run("result", "publish", f.factory, "--task", "t1", "--role", "investigation", "--input", good).status, 0);
  const appGood = f.run("result", "apply", f.factory, "--task", "t1", "--role", "investigation");
  assert.equal(appGood.status, 0, appGood.stderr);
  assert.equal(JSON.parse(appGood.stdout).state, "implementation");
});

test("implementation apply verifies PR head, PR merge, PR close -> blocked, and local merge ancestry", async (t) => {
  const f = await setupFixture(t, { ghResponse: { headRefOid: shaA, state: "OPEN", mergeCommit: null } });
  const prUrl = "https://github.com/owner/repo/pull/7";

  await f.writeFactoryFile({
    tasks: [
      makeTask({
        id: "t-pr",
        state: "implementation",
        issue: "https://github.com/owner/repo/issues/1",
        history: [{ state: "implementation", at: "2026-12-08T10:00:00Z", note: null }],
        workers: { implementation: { status: "running", result: "t-pr-impl.json" } },
      }),
    ],
  });

  // Wrong PR head is refused.
  const wrongHead = join(f.dir, "wrong-head.json");
  await writeFile(wrongHead, JSON.stringify(baseTaskResult({ pr: prUrl, head: shaB, updated_at: "2026-12-08T10:01:00Z" })));
  assert.equal(f.run("result", "publish", f.factory, "--task", "t-pr", "--role", "implementation", "--input", wrongHead).status, 0);
  const badApp = f.run("result", "apply", f.factory, "--task", "t-pr", "--role", "implementation");
  assert.equal(badApp.status, 1);
  assert.equal(JSON.parse(badApp.stdout).reason, "head-mismatch");

  // Matching PR head moves to review.
  const goodPr = join(f.dir, "good-pr.json");
  await writeFile(goodPr, JSON.stringify(baseTaskResult({ pr: prUrl, head: shaA, updated_at: "2026-12-08T10:02:00Z" })));
  assert.equal(f.run("result", "publish", f.factory, "--task", "t-pr", "--role", "implementation", "--input", goodPr).status, 0);
  const okApp = f.run("result", "apply", f.factory, "--task", "t-pr", "--role", "implementation");
  assert.equal(okApp.status, 0, okApp.stderr);
  assert.equal(JSON.parse(okApp.stdout).state, "review");

  // Verified PR MERGED resolves task and records details.merge_commit.
  await f.setGhResponse({ headRefOid: shaA, state: "MERGED", mergeCommit: { oid: shaC } });
  const mergedPr = join(f.dir, "merged-pr.json");
  await writeFile(mergedPr, JSON.stringify(baseTaskResult({
    pr: prUrl,
    head: shaA,
    merged: true,
    merge_commit: shaC,
    updated_at: "2026-12-08T10:03:00Z",
  })));
  assert.equal(f.run("result", "publish", f.factory, "--task", "t-pr", "--role", "implementation", "--input", mergedPr).status, 0);
  const mergedApp = f.run("result", "apply", f.factory, "--task", "t-pr", "--role", "implementation");
  assert.equal(mergedApp.status, 0, mergedApp.stderr);
  assert.equal(JSON.parse(mergedApp.stdout).state, "resolved");
  const savedFactory = JSON.parse(await readFile(f.factory, "utf8"));
  assert.equal(savedFactory.tasks[0].resolution.outcome, "merged");
  assert.equal(savedFactory.tasks[0].details.merge_commit, shaC);

  // Verified PR CLOSED without merge blocks with structured reason.
  await f.setGhResponse({ headRefOid: shaA, state: "CLOSED", mergeCommit: null });
  await f.writeFactoryFile({
    tasks: [
      makeTask({
        id: "t-closed",
        state: "implementation",
        pr: prUrl,
        history: [{ state: "implementation", at: "2026-12-08T10:00:00Z", note: null }],
        workers: { implementation: { status: "running", result: "t-closed-impl.json" } },
      }),
    ],
  });
  const closedIn = join(f.dir, "closed.json");
  await writeFile(closedIn, JSON.stringify(baseTaskResult({ pr: prUrl, head: shaA, updated_at: "2026-12-08T10:04:00Z" })));
  assert.equal(f.run("result", "publish", f.factory, "--task", "t-closed", "--role", "implementation", "--input", closedIn).status, 0);
  const closedApp = f.run("result", "apply", f.factory, "--task", "t-closed", "--role", "implementation");
  assert.equal(closedApp.status, 0, closedApp.stderr);
  assert.equal(JSON.parse(closedApp.stdout).state, "blocked");

  // Local landing requires head ancestry in main.
  const wt = join(f.dir, "wt-local");
  await initGitRepo(wt);
  git(wt, "checkout", "-b", "feat");
  await writeFile(join(wt, "f.txt"), "hello\n");
  git(wt, "add", "f.txt");
  git(wt, "commit", "-m", "feat");
  const featSha = git(wt, "rev-parse", "HEAD");

  await f.writeFactoryFile({
    tasks: [
      makeTask({
        id: "t-local",
        state: "implementation",
        history: [{ state: "implementation", at: "2026-12-08T10:00:00Z", note: null }],
        worktree: { path: wt, created_by_run: true },
        workers: { implementation: { status: "running", result: "t-local-impl.json" } },
      }),
    ],
  });
  const unlanded = join(f.dir, "unlanded.json");
  await writeFile(unlanded, JSON.stringify(baseTaskResult({ head: featSha, merged: true, updated_at: "2026-12-08T10:05:00Z" })));
  assert.equal(f.run("result", "publish", f.factory, "--task", "t-local", "--role", "implementation", "--input", unlanded).status, 0);
  const unlandedApp = f.run("result", "apply", f.factory, "--task", "t-local", "--role", "implementation");
  assert.equal(unlandedApp.status, 1);
  assert.equal(JSON.parse(unlandedApp.stdout).reason, "not-landed");

  // Fast-forward main to featSha, then local landing succeeds.
  git(wt, "checkout", "main");
  git(wt, "merge", "--ff-only", "feat");
  const landedApp = f.run("result", "apply", f.factory, "--task", "t-local", "--role", "implementation");
  assert.equal(landedApp.status, 0, landedApp.stderr);
  assert.equal(JSON.parse(landedApp.stdout).state, "resolved");
  const landedFactory = JSON.parse(await readFile(f.factory, "utf8"));
  assert.equal(landedFactory.tasks[0].details.merge_commit, featSha);
});

test("review apply handles skipped/failed, new head clearing merge, clean, findings, and worker-fixable blockers", async (t) => {
  const f = await setupFixture(t, { ghResponse: { headRefOid: shaB, state: "OPEN", mergeCommit: null } });
  const prUrl = "https://github.com/owner/repo/pull/9";
  await f.writeFactoryFile({
    tasks: [
      makeTask({
        id: "t-rev",
        state: "review",
        pr: prUrl,
        head: shaA,
        reviewed_head: shaA,
        merge: {
          authorized_by: "carlos",
          source: "lever",
          evidence: "L4",
          authorized_at: "2026-12-08T10:00:00Z",
          head: shaA,
        },
        history: [{ state: "review", at: "2026-12-08T10:00:00Z", note: null }],
        workers: {
          implementation: { status: "closed", result: "t-rev-implementation.json" },
          review: { status: "running", result: "t-rev-review.json" },
        },
      }),
    ],
  });

  // Missing review_disposition is refused.
  const noDisp = join(f.dir, "no-disp.json");
  await writeFile(noDisp, JSON.stringify(baseTaskResult({ head: shaB, updated_at: "2026-12-08T10:01:00Z" })));
  assert.equal(f.run("result", "publish", f.factory, "--task", "t-rev", "--role", "review", "--input", noDisp).status, 0);
  const noDispApp = f.run("result", "apply", f.factory, "--task", "t-rev", "--role", "review");
  assert.equal(noDispApp.status, 1);
  assert.equal(JSON.parse(noDispApp.stdout).reason, "missing-review-disposition");

  // Skipped mirrors summary without marking shaB reviewed.
  const skipped = join(f.dir, "skipped.json");
  await writeFile(skipped, JSON.stringify(baseTaskResult({
    head: shaB,
    review_disposition: "skipped",
    summary: "Rate limited",
    updated_at: "2026-12-08T10:02:00Z",
  })));
  assert.equal(f.run("result", "publish", f.factory, "--task", "t-rev", "--role", "review", "--input", skipped).status, 0);
  const skipApp = f.run("result", "apply", f.factory, "--task", "t-rev", "--role", "review");
  assert.equal(skipApp.status, 0, skipApp.stderr);
  let state = JSON.parse(await readFile(f.factory, "utf8")).tasks[0];
  assert.equal(state.state, "review");
  assert.equal(state.reviewed_head, shaA);
  assert.equal(state.workers.review.summary, "Rate limited");

  // Clean on new live head shaB updates head, clears stale merge, and sets reviewed_head = shaB.
  const clean = join(f.dir, "clean.json");
  await writeFile(clean, JSON.stringify(baseTaskResult({
    head: shaB,
    review_disposition: "clean",
    review: { id: "r1", url: `${prUrl}#pullrequestreview-1`, event: "COMMENT", commit: shaB },
    summary: "Clean review",
    updated_at: "2026-12-08T10:03:00Z",
  })));
  assert.equal(f.run("result", "publish", f.factory, "--task", "t-rev", "--role", "review", "--input", clean).status, 0);
  const cleanApp = f.run("result", "apply", f.factory, "--task", "t-rev", "--role", "review");
  assert.equal(cleanApp.status, 0, cleanApp.stderr);
  state = JSON.parse(await readFile(f.factory, "utf8")).tasks[0];
  assert.equal(state.state, "review");
  assert.equal(state.head, shaB);
  assert.equal(state.reviewed_head, shaB);
  assert.equal(state.merge, null);

  // Worker-fixable blocker stays in review and mirrors summary only.
  const fixable = join(f.dir, "fixable.json");
  await writeFile(fixable, JSON.stringify(baseTaskResult({
    outcome: "blocked",
    blocker: "Transient test flake",
    worker_fixable: true,
    summary: "Flaky test, retrying",
    updated_at: "2026-12-08T10:04:00Z",
  })));
  assert.equal(f.run("result", "publish", f.factory, "--task", "t-rev", "--role", "review", "--input", fixable).status, 0);
  const fixApp = f.run("result", "apply", f.factory, "--task", "t-rev", "--role", "review");
  assert.equal(fixApp.status, 0, fixApp.stderr);
  assert.equal(JSON.parse(fixApp.stdout).state, "review");

  // PR findings keep task in review, clear reviewed_head and merge (no review -> implementation bounce).
  const findings = join(f.dir, "findings.json");
  await writeFile(findings, JSON.stringify(baseTaskResult({
    head: shaB,
    review_disposition: "findings",
    summary: "Null check missing",
    updated_at: "2026-12-08T10:05:00Z",
  })));
  assert.equal(f.run("result", "publish", f.factory, "--task", "t-rev", "--role", "review", "--input", findings).status, 0);
  const findApp = f.run("result", "apply", f.factory, "--task", "t-rev", "--role", "review");
  assert.equal(findApp.status, 0, findApp.stderr);
  assert.equal(JSON.parse(findApp.stdout).state, "review");
  state = JSON.parse(await readFile(f.factory, "utf8")).tasks[0];
  assert.equal(state.state, "review");
  assert.equal(state.reviewed_head, null);
  assert.equal(state.merge, null);
  assert.match(state.next_action, /Waiting for new PR head via \/pr loop/);

  // Subsequent PR implementation result on a new head stays in review and clears reviewed_head.
  await f.setGhResponse({ headRefOid: shaC, state: "OPEN", mergeCommit: null });
  const savedBeforeImpl = JSON.parse(await readFile(f.factory, "utf8"));
  savedBeforeImpl.tasks[0].workers.implementation = { status: "running", result: "t-rev-impl.json" };
  savedBeforeImpl.tasks[0].reviewed_head = shaB;
  await writeFile(f.factory, JSON.stringify(savedBeforeImpl, null, 2));
  const implPush = join(f.dir, "impl-push.json");
  await writeFile(implPush, JSON.stringify(baseTaskResult({
    pr: prUrl,
    head: shaC,
    summary: "Addressed review feedback",
    updated_at: "2026-12-08T10:06:00Z",
  })));
  assert.equal(f.run("result", "publish", f.factory, "--task", "t-rev", "--role", "implementation", "--input", implPush).status, 0);
  const implApp = f.run("result", "apply", f.factory, "--task", "t-rev", "--role", "implementation");
  assert.equal(implApp.status, 0, implApp.stderr);
  assert.equal(JSON.parse(implApp.stdout).state, "review");
  state = JSON.parse(await readFile(f.factory, "utf8")).tasks[0];
  assert.equal(state.head, shaC);
  assert.equal(state.reviewed_head, null);

  // Local-only task (no PR) findings still bounce review -> implementation and clear reviewed_head/merge.
  const wtLocal = join(f.dir, "wt-rev-local");
  await initGitRepo(wtLocal);
  const localHead = git(wtLocal, "rev-parse", "HEAD");
  await f.writeFactoryFile({
    tasks: [
      makeTask({
        id: "t-rev-local",
        state: "review",
        head: localHead,
        reviewed_head: localHead,
        merge: {
          authorized_by: "carlos",
          source: "lever",
          evidence: "L4",
          authorized_at: "2026-12-08T10:00:00Z",
          head: localHead,
        },
        worktree: { path: wtLocal, created_by_run: true },
        history: [{ state: "review", at: "2026-12-08T10:00:00Z", note: null }],
        workers: { review: { status: "running", result: "t-rev-local-review.json" } },
      }),
    ],
  });
  const localFindings = join(f.dir, "local-findings.json");
  await writeFile(localFindings, JSON.stringify(baseTaskResult({
    head: localHead,
    review_disposition: "findings",
    summary: "Local bug found",
    updated_at: "2026-12-08T10:07:00Z",
  })));
  assert.equal(f.run("result", "publish", f.factory, "--task", "t-rev-local", "--role", "review", "--input", localFindings).status, 0);
  const localFindApp = f.run("result", "apply", f.factory, "--task", "t-rev-local", "--role", "review");
  assert.equal(localFindApp.status, 0, localFindApp.stderr);
  assert.equal(JSON.parse(localFindApp.stdout).state, "implementation");
  const localState = JSON.parse(await readFile(f.factory, "utf8")).tasks[0];
  assert.equal(localState.reviewed_head, null);
  assert.equal(localState.merge, null);
});

test("review apply resolves a review-only PR only after a completed review", async (t) => {
  const f = await setupFixture(t, { ghResponse: { headRefOid: shaB, state: "OPEN", mergeCommit: null } });
  const prUrl = "https://github.com/owner/repo/pull/9";
  await f.writeFactoryFile({
    tasks: [
      makeTask({
        id: "t-ext",
        state: "review",
        pr: prUrl,
        history: [{ state: "review", at: "2026-12-08T10:00:00Z", note: null }],
        workers: { review: { status: "running", result: "t-ext-review.json" } },
      }),
    ],
  });
  let n = 0;
  const apply = async (result: Record<string, unknown>) => {
    const input = join(f.dir, `ext-${++n}.json`);
    await writeFile(input, JSON.stringify(baseTaskResult({ updated_at: `2026-12-08T10:0${n}:00Z`, ...result })));
    assert.equal(f.run("result", "publish", f.factory, "--task", "t-ext", "--role", "review", "--input", input).status, 0);
    return f.run("result", "apply", f.factory, "--task", "t-ext", "--role", "review");
  };
  const taskState = async () => JSON.parse(await readFile(f.factory, "utf8")).tasks[0];

  // A review that did not complete never resolves the task.
  for (const result of [
    { head: shaB, review_disposition: "skipped", summary: "Rate limited" },
    { head: shaB, review_disposition: "failed", summary: "Review crashed" },
    { outcome: "blocked", blocker: "gh auth expired", worker_fixable: true, summary: "Blocked" },
  ]) {
    const app = await apply(result);
    assert.equal(app.status, 0, app.stderr);
    const state = await taskState();
    assert.equal(state.state, "review", JSON.stringify(result));
    assert.equal(state.resolution ?? null, null);
    assert.equal(state.reviewed_head ?? null, null);
  }

  // Findings without a recorded posted review are refused.
  const unposted = await apply({ head: shaB, review_disposition: "findings", summary: "Found 2 issues" });
  assert.equal(unposted.status, 1);
  assert.equal(JSON.parse(unposted.stdout).reason, "missing-review");
  assert.equal((await taskState()).state, "review");

  const app = await apply({
    head: shaB,
    review_disposition: "findings",
    review: { id: "r1", url: `${prUrl}#pullrequestreview-1`, event: "COMMENT", commit: shaB },
    summary: "Posted 2 findings",
  });
  assert.equal(app.status, 0, app.stderr);
  const state = await taskState();
  assert.equal(state.state, "resolved");
  assert.equal(state.resolution.outcome, "completed");
  assert.equal(state.reviewed_head, shaB);
});

test("review apply keeps following someone else's PR when asked to keep reviewing", async (t) => {
  const f = await setupFixture(t, { ghResponse: { headRefOid: shaB, state: "OPEN", mergeCommit: null } });
  await f.writeFactoryFile({
    tasks: [
      makeTask({
        id: "t-follow",
        state: "review",
        pr: "https://github.com/owner/repo/pull/11",
        review_session: "follow",
        history: [{ state: "review", at: "2026-12-08T10:00:00Z", note: null }],
        workers: { review: { status: "running", result: "t-follow-review.json" } },
      }),
    ],
  });
  const input = join(f.dir, "follow.json");
  await writeFile(input, JSON.stringify(baseTaskResult({ head: shaB, review_disposition: "clean", summary: "Clean", updated_at: "2026-12-08T10:01:00Z" })));
  assert.equal(f.run("result", "publish", f.factory, "--task", "t-follow", "--role", "review", "--input", input).status, 0);
  const app = f.run("result", "apply", f.factory, "--task", "t-follow", "--role", "review");
  assert.equal(app.status, 0, app.stderr);
  const state = JSON.parse(await readFile(f.factory, "utf8")).tasks[0];
  assert.equal(state.state, "review");
  assert.equal(state.reviewed_head, shaB);
  assert.equal(state.next_action, "Review clean; following new PR heads");
});

test("edge cases: collisions, resolution_hint, blocker policy, working/waiting, stale summary_at, resolved guard, PR/review mismatches", async (t) => {
  const f = await setupFixture(t, { ghResponse: { headRefOid: shaA, state: "OPEN", mergeCommit: null } });
  const prUrl = "https://github.com/owner/repo/pull/10";
  await f.writeFactoryFile({
    tasks: [
      makeTask({
        id: "t-col1",
        workers: { investigation: { status: "running", result: "shared.json" } },
      }),
      makeTask({
        id: "t-col2",
        workers: { investigation: { status: "running", result: "shared.json" } },
      }),
      makeTask({
        id: "t-impl",
        state: "implementation",
        pr: prUrl,
        history: [{ state: "implementation", at: "2026-12-08T10:00:00Z", note: null }],
        workers: { implementation: { status: "running", result: "t-impl.json", summary: "v1", summary_at: "2026-12-08T10:02:00Z" } },
      }),
      makeTask({
        id: "t-done",
        state: "resolved",
        resolution: { outcome: "completed", note: "done", at: "2026-12-08T10:00:00Z" },
        history: [
          { state: "implementation", at: "2026-12-08T09:00:00Z", note: null },
          { state: "resolved", at: "2026-12-08T10:00:00Z", note: "done" },
        ],
        workers: { implementation: { status: "closed", result: "t-done.json" } },
      }),
    ],
  });

  // Result filename collision across tasks is refused.
  const draft = join(f.dir, "draft.json");
  await writeFile(draft, JSON.stringify(baseTaskResult({ verdict: "implement" })));
  const col = f.run("result", "publish", f.factory, "--task", "t-col1", "--role", "investigation", "--input", draft);
  assert.equal(col.status, 1);
  assert.equal(JSON.parse(col.stdout).reason, "result-collision");

  // Working outcome mirrors summary without transitioning.
  const working = join(f.dir, "working.json");
  await writeFile(working, JSON.stringify(baseTaskResult({
    outcome: "working",
    summary: "Still running tests",
    updated_at: "2026-12-08T10:03:00Z",
  })));
  assert.equal(f.run("result", "publish", f.factory, "--task", "t-impl", "--role", "implementation", "--input", working).status, 0);
  const workApp = f.run("result", "apply", f.factory, "--task", "t-impl", "--role", "implementation");
  assert.equal(workApp.status, 0, workApp.stderr);
  assert.equal(JSON.parse(workApp.stdout).state, "implementation");

  // Same updated_at with different summary is refused as stale-result.
  const staleDiff = join(f.dir, "stale-diff.json");
  await writeFile(staleDiff, JSON.stringify(baseTaskResult({
    outcome: "working",
    summary: "Changed text at same timestamp",
    updated_at: "2026-12-08T10:03:00Z",
  })));
  assert.equal(f.run("result", "publish", f.factory, "--task", "t-impl", "--role", "implementation", "--input", staleDiff).status, 0);
  const staleApp = f.run("result", "apply", f.factory, "--task", "t-impl", "--role", "implementation");
  assert.equal(staleApp.status, 1);
  assert.equal(JSON.parse(staleApp.stdout).reason, "stale-result");

  // Replacing recorded PR is refused.
  const wrongPr = join(f.dir, "wrong-pr.json");
  await writeFile(wrongPr, JSON.stringify(baseTaskResult({
    pr: "https://github.com/owner/repo/pull/999",
    head: shaA,
    updated_at: "2026-12-08T10:04:00Z",
  })));
  assert.equal(f.run("result", "publish", f.factory, "--task", "t-impl", "--role", "implementation", "--input", wrongPr).status, 0);
  const prMis = f.run("result", "apply", f.factory, "--task", "t-impl", "--role", "implementation");
  assert.equal(prMis.status, 1);
  assert.equal(JSON.parse(prMis.stdout).reason, "pr-mismatch");

  // External blocker missing class/owner is refused.
  const badBlocker = join(f.dir, "bad-blocker.json");
  await writeFile(badBlocker, JSON.stringify(baseTaskResult({
    outcome: "blocked",
    blocker: "Need approval",
    updated_at: "2026-12-08T10:05:00Z",
  })));
  assert.equal(f.run("result", "publish", f.factory, "--task", "t-impl", "--role", "implementation", "--input", badBlocker).status, 0);
  const badBlockApp = f.run("result", "apply", f.factory, "--task", "t-impl", "--role", "implementation");
  assert.equal(badBlockApp.status, 1);
  assert.equal(JSON.parse(badBlockApp.stdout).reason, "incomplete-blocker");

  // Explicit resolution_hint resolves without head/PR.
  const hintIn = join(f.dir, "hint.json");
  await writeFile(hintIn, JSON.stringify(baseTaskResult({
    resolution_hint: "already-fixed",
    summary: "Already fixed on main",
    updated_at: "2026-12-08T10:06:00Z",
  })));
  assert.equal(f.run("result", "publish", f.factory, "--task", "t-impl", "--role", "implementation", "--input", hintIn).status, 0);
  const hintApp = f.run("result", "apply", f.factory, "--task", "t-impl", "--role", "implementation");
  assert.equal(hintApp.status, 0, hintApp.stderr);
  assert.equal(JSON.parse(hintApp.stdout).state, "resolved");

  // Late result on resolved task is refused (no rollback).
  const late = join(f.dir, "late.json");
  await writeFile(late, JSON.stringify(baseTaskResult({
    head: shaA,
    updated_at: "2026-12-08T10:07:00Z",
  })));
  assert.equal(f.run("result", "publish", f.factory, "--task", "t-done", "--role", "implementation", "--input", late).status, 0);
  const lateApp = f.run("result", "apply", f.factory, "--task", "t-done", "--role", "implementation");
  assert.equal(lateApp.status, 1);
  assert.equal(JSON.parse(lateApp.stdout).reason, "task-resolved");
});
