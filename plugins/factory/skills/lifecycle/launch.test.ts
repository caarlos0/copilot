import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { WORKER_DENY_FLAGS } from "./launch.ts";

const FACTORY_MJS = join(import.meta.dirname, "factory.mjs");
const EXAMPLE = JSON.parse(readFileSync(join(import.meta.dirname, "factory.example.json"), "utf8"));
const BASE_TASK = EXAMPLE.tasks.find((t: { state: string }) => t.state === "implementation") ?? EXAMPLE.tasks[0];

function git(cwd: string, ...args: string[]) {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
}

interface FixtureOpts {
  factory?: Record<string, unknown>;
  rexBlocks?: Array<{ block_id: string; window_id: string }>;
  rexWindows?: Array<{ window_id: string }>;
  rexLaunchOutput?: string;
  rexLaunchExit?: number;
  copilotExit?: number;
  copilotSources?: string | ((sourcePath: string) => string);
}

async function setupFixture(t: test.TestContext, opts: FixtureOpts = {}) {
  const dir = await mkdtemp(join(tmpdir(), "factory-launch-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const copilotHome = join(dir, ".copilot");
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: dir, COPILOT_HOME: copilotHome };
  const bin = join(dir, "bin");
  const repo = join(dir, "repo");
  const wtRoot = join(dir, "worktrees", "proj");
  const wt = join(wtRoot, "fix-login");
  const stateDir = join(dir, "state");
  const logsDir = join(dir, "logs");
  await Promise.all([
    mkdir(copilotHome),
    mkdir(bin, { recursive: true }),
    mkdir(repo, { recursive: true }),
    mkdir(wtRoot, { recursive: true }),
    mkdir(stateDir, { recursive: true }),
    mkdir(logsDir, { recursive: true }),
  ]);
  await writeFile(join(copilotHome, "settings.json"), JSON.stringify({
    worktreePathTemplate: join(wtRoot, "{branch}"),
  }));

  git(repo, "init", "-q", "-b", "main");
  await writeFile(join(repo, "README.md"), "hello\n");
  git(repo, "add", "README.md");
  git(repo, "commit", "-q", "-m", "init");
  git(repo, "worktree", "add", "-q", "-b", "fix-login", wt, "main");

  const factoryFile = join(stateDir, "acme.proj-factory.json");
  const baseFactory = {
    ...EXAMPLE,
    revision: 1,
    project: "acme.proj",
    status: "active",
    rex_session: "session:work",
    limits: { investigation: 2, implementation: 2 },
    tasks: [
      {
        ...BASE_TASK,
        id: "fix-login",
        title: "Fix login redirect",
        state: "implementation",
        issue: "https://github.com/acme/proj/issues/42",
        pr: "https://github.com/acme/proj/pull/42",
        feedback_id: "fb-1",
        worktree: { path: wt, created_by_run: true },
        workers: {},
      },
    ],
    rules: [
      { ...EXAMPLE.rules[0], id: "scan", kind: "backlog", worker: null },
      { ...EXAMPLE.rules[0], id: "improve", kind: "improve", worker: null },
    ],
    ...opts.factory,
  };
  await writeFile(factoryFile, JSON.stringify(baseFactory, null, 2));

  const createBrief = async (targetFlag: "--task" | "--rule", id: string, role: string) => {
    const inputPath = join(dir, `${id}-${role}-input.json`);
    const payload: Record<string, unknown> = {
      request: `Run ${role} for ${id}`,
      goal: `Run ${role} for ${id}`,
      scope: ["plugins/factory/"],
      acceptance: ["Tests pass"],
      cwd: targetFlag === "--task" ? wt : repo,
    };
    if (role === "improve") {
      payload.rule_data = {
        window_start: "2026-05-01T00:00:00Z",
        metrics_file: join(stateDir, "metrics.json"),
        registry_file: join(stateDir, "sessions.json"),
        improve_doc: join(repo, "improve.md"),
      };
    }
    await writeFile(inputPath, JSON.stringify(payload));
    const res = spawnSync(process.execPath, [
      FACTORY_MJS, "brief", factoryFile, targetFlag, id, "--role", role, "--input", inputPath,
    ], { encoding: "utf8", env });
    assert.equal(res.status, 0, `brief failed: ${res.stdout}\n${res.stderr}`);
    return JSON.parse(res.stdout) as { brief: string; result: string; instructions: string };
  };

  const rexLog = join(logsDir, "rex-launch-args.txt");
  const rexSnapshot = join(logsDir, "factory-during-rex.json");
  const copilotEnvLog = join(logsDir, "copilot-env.txt");
  const copilotArgsLog = join(logsDir, "copilot-args.txt");

  const blocksJson = JSON.stringify({ blocks: opts.rexBlocks ?? [] });
  const windowsJson = JSON.stringify({ windows: opts.rexWindows ?? [] });
  const launchOut = opts.rexLaunchOutput ?? JSON.stringify({ window_id: "window:new-1", block_ids: ["block:new-1"] });
  const launchExit = String(opts.rexLaunchExit ?? 0);

  await writeFile(join(bin, "rex"), `#!/bin/sh
if [ "$1" = "--autostart=false" ] && [ "$2" = "ls" ]; then
  printf '%s\\n' '{"sessions":[{"session_id":"session:work"}]}'
  exit 0
fi
if [ "$1" = "--autostart=false" ] && [ "$2" = "block" ]; then
  printf '%s\\n' '${blocksJson}'
  exit 0
fi
if [ "$1" = "--autostart=false" ] && [ "$2" = "window" ]; then
  printf '%s\\n' '${windowsJson}'
  exit 0
fi
cp "${factoryFile}" "${rexSnapshot}"
printf '%s\\n' "$@" > "${rexLog}"
if [ "${launchExit}" != "0" ]; then
  echo "rex launch failed" >&2
  exit ${launchExit}
fi
printf '%s\\n' '${launchOut}'
`);

  await writeFile(join(bin, "copilot"), `#!/bin/sh
printf '%s\\n' "$COPILOT_CUSTOM_INSTRUCTIONS_DIRS" > "${copilotEnvLog}"
printf '%s\\n' "$@" > "${copilotArgsLog}"
[ "$FAKE_COPILOT_EXIT" = "0" ] || exit "$FAKE_COPILOT_EXIT"
printf '%s\\n' "$FAKE_COPILOT_SOURCES"
`);

  await Promise.all([chmod(join(bin, "rex"), 0o755), chmod(join(bin, "copilot"), 0o755)]);

  const runLaunch = async (
    args: string[],
    instructionFile: string,
    extraEnv: NodeJS.ProcessEnv = {},
  ) => {
    const resolvedSource = await realpath(instructionFile).catch(() => instructionFile);
    const sourcesStr = typeof opts.copilotSources === "function"
      ? opts.copilotSources(resolvedSource)
      : (opts.copilotSources ?? JSON.stringify([{ sourcePath: resolvedSource, defaultDisabled: false }]));
    return spawnSync(process.execPath, [FACTORY_MJS, "worker", "launch", ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...env,
        PATH: [bin, env.PATH ?? ""].join(delimiter),
        REX_SESSION: "session:work",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        FAKE_COPILOT_EXIT: String(opts.copilotExit ?? 0),
        FAKE_COPILOT_SOURCES: sourcesStr,
        ...extraEnv,
      },
    });
  };

  return {
    dir,
    repo,
    wt,
    wtRoot,
    stateDir,
    factoryFile,
    rexLog,
    rexSnapshot,
    copilotEnvLog,
    copilotArgsLog,
    createBrief,
    runLaunch,
  };
}

test("first worker opens a new Rex tab, reserves unknown before Rex, and records running after", async (t) => {
  const f = await setupFixture(t);
  const { instructions } = await f.createBrief("--task", "fix-login", "implementation");
  const res = await f.runLaunch([f.factoryFile, "--task", "fix-login", "--role", "implementation"], instructions);
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.status, "launched");
  assert.equal(out.pane, "block:new-1");
  assert.equal(out.window, "window:new-1");
  assert.equal(out.revision, 2);

  // Verify two-phase reservation: factory file had status "unknown" when Rex ran
  const duringRex = JSON.parse(await readFile(f.rexSnapshot, "utf8"));
  assert.equal(duringRex.tasks[0].workers.implementation.status, "unknown");
  assert.equal(duringRex.tasks[0].revision, 1);

  // Verify final state has status "running" and observed IDs
  const afterRex = JSON.parse(await readFile(f.factoryFile, "utf8"));
  assert.equal(afterRex.tasks[0].workers.implementation.status, "running");
  assert.equal(afterRex.tasks[0].workers.implementation.pane, "block:new-1");
  assert.equal(afterRex.tasks[0].workers.implementation.window, "window:new-1");

  // Verify Rex command used window new with expected env & deny flags
  const rexArgs = (await readFile(f.rexLog, "utf8")).trim().split("\n");
  assert.deepEqual(rexArgs.slice(0, 6), ["window", "new", "-s", "session:work", "--focus=false", "--shell=none"]);
  assert.ok(rexArgs.includes("FACTORY_TASK=fix-login"));
  assert.ok(rexArgs.includes("FACTORY_ROLE=implementation"));
  assert.ok(rexArgs.includes("--sandbox"));
  assert.ok(!rexArgs.includes("--no-sandbox"));
  assert.ok(rexArgs.includes(`FACTORY_FILE=${await realpath(f.factoryFile)}`));
  assert.equal(rexArgs[rexArgs.indexOf("--add-dir") + 1], f.wtRoot);
  for (const flag of WORKER_DENY_FLAGS) {
    assert.ok(rexArgs.includes(flag), `missing deny flag ${flag}`);
  }
  assert.ok(!rexArgs.includes("--no-custom-instructions"));
});

test("review launched beside live implementation uses rex split --split=right in same window", async (t) => {
  const f = await setupFixture(t, {
    rexWindows: [{ window_id: "window:shared-1" }],
    rexBlocks: [{ block_id: "block:impl-1", window_id: "window:shared-1" }],
    rexLaunchOutput: JSON.stringify({ block_ids: ["block:rev-2"] }),
    factory: {
      tasks: [{
        ...BASE_TASK,
        id: "fix-login",
        title: "Fix login redirect",
        state: "review",
        history: [{ state: "review", at: "2026-05-01T12:00:00Z", note: null }],
        issue: "https://github.com/acme/proj/issues/42",
        pr: "https://github.com/acme/proj/pull/42",
        feedback_id: "fb-1",
        worktree: { path: "", created_by_run: true }, // filled below
        workers: {
          implementation: { status: "running", pane: "block:impl-1", window: "window:shared-1", brief: "b", result: "r" },
        },
      }],
    },
  });
  // Point worktree at the real fixture worktree
  const data = JSON.parse(await readFile(f.factoryFile, "utf8"));
  data.tasks[0].worktree.path = f.wt;
  await writeFile(f.factoryFile, JSON.stringify(data, null, 2));

  const { instructions } = await f.createBrief("--task", "fix-login", "review");
  const res = await f.runLaunch([f.factoryFile, "--task", "fix-login", "--role", "review"], instructions);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.pane, "block:rev-2");
  assert.equal(out.window, "window:shared-1");

  const rexArgs = (await readFile(f.rexLog, "utf8")).trim().split("\n");
  assert.deepEqual(rexArgs.slice(0, 8), [
    "split", "-s", "session:work", "-b", "block:impl-1", "--split=right", "--focus=false", "--shell=none",
  ]);
});

test("implementation launched beside live review uses rex split --split=right in same window", async (t) => {
  const f = await setupFixture(t, {
    rexWindows: [{ window_id: "window:shared-2" }],
    rexBlocks: [{ block_id: "block:rev-1", window_id: "window:shared-2" }],
    rexLaunchOutput: JSON.stringify({ block_ids: ["block:impl-2"] }),
    factory: {
      tasks: [{
        ...BASE_TASK,
        id: "fix-login",
        title: "Fix login redirect",
        state: "implementation",
        issue: "https://github.com/acme/proj/issues/42",
        pr: "https://github.com/acme/proj/pull/42",
        feedback_id: "fb-1",
        worktree: { path: "", created_by_run: true },
        workers: {
          review: { status: "running", pane: "block:rev-1", window: "window:shared-2", brief: "b", result: "r" },
        },
      }],
    },
  });
  const data = JSON.parse(await readFile(f.factoryFile, "utf8"));
  data.tasks[0].worktree.path = f.wt;
  await writeFile(f.factoryFile, JSON.stringify(data, null, 2));

  const { instructions } = await f.createBrief("--task", "fix-login", "implementation");
  const res = await f.runLaunch([f.factoryFile, "--task", "fix-login", "--role", "implementation"], instructions);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.pane, "block:impl-2");
  assert.equal(out.window, "window:shared-2");

  const rexArgs = (await readFile(f.rexLog, "utf8")).trim().split("\n");
  assert.deepEqual(rexArgs.slice(0, 8), [
    "split", "-s", "session:work", "-b", "block:rev-1", "--split=right", "--focus=false", "--shell=none",
  ]);
});

test("stale sibling anchor falls back to rex window new", async (t) => {
  const f = await setupFixture(t, {
    rexBlocks: [], // recorded anchor is not live
    factory: {
      tasks: [{
        ...BASE_TASK,
        id: "fix-login",
        title: "Fix login redirect",
        state: "review",
        history: [{ state: "review", at: "2026-05-01T12:00:00Z", note: null }],
        issue: "https://github.com/acme/proj/issues/42",
        pr: "https://github.com/acme/proj/pull/42",
        feedback_id: "fb-1",
        worktree: { path: "", created_by_run: true },
        workers: {
          implementation: { status: "running", pane: "block:dead", window: "window:dead", brief: "b", result: "r" },
        },
      }],
    },
  });
  const data = JSON.parse(await readFile(f.factoryFile, "utf8"));
  data.tasks[0].worktree.path = f.wt;
  await writeFile(f.factoryFile, JSON.stringify(data, null, 2));

  const { instructions } = await f.createBrief("--task", "fix-login", "review");
  const res = await f.runLaunch([f.factoryFile, "--task", "fix-login", "--role", "review"], instructions);
  assert.equal(res.status, 0, res.stderr);
  const rexArgs = (await readFile(f.rexLog, "utf8")).trim().split("\n");
  assert.deepEqual(rexArgs.slice(0, 2), ["window", "new"]);
});

test("a review of someone else's PR runs copilot -p unless interactive or follow was asked for", async (t) => {
  for (const [session, flag] of [[undefined, "-p"], ["interactive", "-i"], ["follow", "-i"]] as const) {
    const f = await setupFixture(t, {
      factory: {
        tasks: [{
          ...BASE_TASK,
          id: "fix-login",
          title: "Fix login redirect",
          state: "review",
          history: [{ state: "review", at: "2026-05-01T12:00:00Z", note: null }],
          pr: "https://github.com/acme/proj/pull/42",
          worktree: { path: "", created_by_run: true },
          ...(session ? { review_session: session } : {}),
          workers: {},
        }],
      },
    });
    const data = JSON.parse(await readFile(f.factoryFile, "utf8"));
    data.tasks[0].worktree.path = f.wt;
    await writeFile(f.factoryFile, JSON.stringify(data, null, 2));
    const { instructions } = await f.createBrief("--task", "fix-login", "review");
    const res = await f.runLaunch([f.factoryFile, "--task", "fix-login", "--role", "review"], instructions);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const rexArgs = (await readFile(f.rexLog, "utf8")).trim().split("\n");
    assert.equal(rexArgs.at(-2), flag, String(session));
    assert.ok(!rexArgs.includes("--keep-open"), "Rex closes the tab when copilot exits");
  }
});

test("improve launches with yolo and no sandbox, adds session-state dir and strips FACTORY_TASK", async (t) => {
  const f = await setupFixture(t);
  const { instructions } = await f.createBrief("--rule", "improve", "improve");
  const res = await f.runLaunch(
    [f.factoryFile, "--rule", "improve", "--role", "improve"],
    instructions,
    { FACTORY_TASK: "leaked-task" },
  );
  assert.equal(res.status, 0, res.stderr);
  const rexArgs = (await readFile(f.rexLog, "utf8")).trim().split("\n");
  assert.ok(rexArgs.includes("-u"));
  assert.ok(rexArgs.includes("FACTORY_TASK"));
  assert.ok(!rexArgs.some((a) => a.startsWith("FACTORY_TASK=")));
  assert.ok(rexArgs.includes("FACTORY_ROLE=improve"));
  assert.ok(rexArgs.includes("--yolo"));
  assert.ok(rexArgs.includes("--no-sandbox"));
  assert.ok(!rexArgs.includes("--sandbox"));
  const discoveryArgs = (await readFile(f.copilotArgsLog, "utf8")).trim().split("\n");
  assert.ok(discoveryArgs.includes("--no-sandbox"));
  assert.ok(!discoveryArgs.includes("--sandbox"));
  assert.ok(rexArgs.includes(join(f.dir, ".copilot", "session-state")));
});

test("ambiguous Rex launch failure preserves unknown status", async (t) => {
  const f = await setupFixture(t, { rexLaunchExit: 1 });
  const { instructions } = await f.createBrief("--task", "fix-login", "implementation");
  const res = await f.runLaunch([f.factoryFile, "--task", "fix-login", "--role", "implementation"], instructions);
  assert.notEqual(res.status, 0);
  const after = JSON.parse(await readFile(f.factoryFile, "utf8"));
  assert.equal(after.tasks[0].workers.implementation.status, "unknown");
});

test("enforces dry-run, wrong session, caps, and instruction discovery preflight", async (t) => {
  const f = await setupFixture(t);
  const { instructions } = await f.createBrief("--task", "fix-login", "implementation");

  // 1. Dry-run does not mutate factory or invoke rex
  const dry = await f.runLaunch([f.factoryFile, "--task", "fix-login", "--role", "implementation", "--dry-run"], instructions);
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(JSON.parse(dry.stdout).status, "dry-run");
  assert.equal(JSON.parse(await readFile(f.factoryFile, "utf8")).revision, 1);
  await assert.rejects(readFile(f.rexLog, "utf8"), { code: "ENOENT" });

  // 2. Wrong REX_SESSION fails before launch
  const badSession = await f.runLaunch(
    [f.factoryFile, "--task", "fix-login", "--role", "implementation"],
    instructions,
    { REX_SESSION: "session:wrong" },
  );
  assert.notEqual(badSession.status, 0);
  assert.match(badSession.stderr, /REX_SESSION/);

  // 3. Discovery failure aborts before mutating factory or calling rex
  const badDiscovery = await f.runLaunch(
    [f.factoryFile, "--task", "fix-login", "--role", "implementation"],
    instructions,
    { FAKE_COPILOT_SOURCES: JSON.stringify([{ sourcePath: "/other/file.md", defaultDisabled: false }]) },
  );
  assert.notEqual(badDiscovery.status, 0);
  assert.equal(JSON.parse(await readFile(f.factoryFile, "utf8")).revision, 1);
  await assert.rejects(readFile(f.rexLog, "utf8"), { code: "ENOENT" });

  // 4. Cap enforcement (limits.implementation = 1 with one running implementation task)
  const data = JSON.parse(await readFile(f.factoryFile, "utf8"));
  data.limits.implementation = 1;
  data.tasks.push({
    ...BASE_TASK,
    id: "other-task",
    title: "Other task",
    state: "implementation",
    workers: {
      implementation: { status: "running", pane: "block:other", window: "window:other", brief: "b", result: "r" },
    },
  });
  await writeFile(f.factoryFile, JSON.stringify(data, null, 2));
  const capped = await f.runLaunch([f.factoryFile, "--task", "fix-login", "--role", "implementation"], instructions);
  assert.notEqual(capped.status, 0);
  assert.match(capped.stdout + capped.stderr, /Role limit for implementation reached/);

  data.limits.implementation = 2;
  data.budget = { max_parallel_workers: 1 };
  await writeFile(f.factoryFile, JSON.stringify(data, null, 2));
  const full = await f.runLaunch([f.factoryFile, "--task", "fix-login", "--role", "implementation"], instructions);
  assert.notEqual(full.status, 0);
  assert.match(full.stdout + full.stderr, /Parallel worker budget reached \(1\/1\)/);
  assert.deepEqual(JSON.parse(await readFile(f.factoryFile, "utf8")), data);
  await assert.rejects(readFile(f.rexLog, "utf8"), { code: "ENOENT" });
});
