import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import hooks from "../hooks.json" with { type: "json" };
import { extractPrFromOutput, parseGhPrCommand } from "./pr-title.ts";

const script = join(import.meta.dirname, "..", "skills", "lifecycle", "factory.mjs");
const pluginRoot = join(import.meta.dirname, "..");
const SESSION = "00000000-0000-4000-8000-000000000011";

type PayloadOptions = {
  command: string;
  output?: string;
  resultType?: string;
  toolName?: string;
  sessionId?: string;
  cwd?: string;
};

function payload({
  command,
  output = "",
  resultType = "success",
  toolName = "bash",
  sessionId = SESSION,
  cwd,
}: PayloadOptions) {
  return {
    sessionId,
    timestamp: 1700000000000,
    cwd,
    toolName,
    toolArgs: { command },
    toolResult: { resultType, textResultForLlm: output },
  };
}

async function setup(t: TestContext, { taskOverrides = {}, workerOverrides = {} }: { taskOverrides?: Record<string, unknown>; workerOverrides?: Record<string, unknown> } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "pr-title-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const state = join(directory, "state");
  const bin = join(directory, "bin");
  await mkdir(state);
  await mkdir(bin);
  const file = join(state, "owner.repo-factory.json");
  const now = "2026-05-01T12:00:00.000Z";
  const initial = {
    format: "factory/v1",
    id: "owner.repo-factory",
    project: "owner/repo",
    goal: "Run the factory for owner/repo",
    status: "active",
    updated_at: now,
    limits: { investigation: 3, implementation: 3 },
    tasks: [
      {
        id: "issue-42",
        title: "Fix login redirect",
        state: "implementation",
        updated_at: now,
        revision: 1,
        next_action: "Implement fix",
        issue: "https://github.com/owner/repo/issues/42",
        links: [],
        history: [{ state: "implementation", at: now }],
        workers: {
          implementation: {
            status: "running",
            mode: "continuous",
            session: SESSION,
            pane: "block:impl",
            window: "win:impl",
            name: "#42: Fix login redirect (implement)",
            ...workerOverrides,
          },
        },
        ...taskOverrides,
      },
    ],
    rules: [],
    ignored: [],
  };
  await writeFile(file, JSON.stringify(initial, null, 2));

  const ghCalls = join(directory, "gh-calls");
  const installFakeGh = async (jsonResponse: Record<string, unknown> | null) => {
    const body = jsonResponse
      ? `#!/bin/sh\nprintf '%s\\n' "$@" > "${ghCalls}"\nprintf '%s\\n' '${JSON.stringify(jsonResponse).replace(/'/g, "'\\''")}'\n`
      : `#!/bin/sh\nprintf '%s\\n' "$@" > "${ghCalls}"\nexit 1\n`;
    await writeFile(join(bin, "gh"), body);
    await chmod(join(bin, "gh"), 0o755);
  };

  const readFactory = async () => JSON.parse(await readFile(file, "utf8"));
  const readEvents = async () => {
    try {
      const text = await readFile(join(state, "owner.repo-factory-events.jsonl"), "utf8");
      return text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  };

  const workerEnv: Record<string, string> = {
    FACTORY_TASK: "issue-42",
    FACTORY_ROLE: "implementation",
    FACTORY_FILE: file,
    REX_BLOCK: "block:impl",
  };

  const run = (input: string | Record<string, unknown>, env: Record<string, string> = workerEnv) =>
    spawnSync(process.execPath, [script, "hook", "pr-title"], {
      encoding: "utf8",
      input: typeof input === "string" ? input : JSON.stringify({ cwd: directory, ...input }),
      env: { PATH: `${bin}:${process.env.PATH ?? ""}`, HOME: directory, TMPDIR: directory, ...env },
    });

  return { directory, state, file, ghCalls, installFakeGh, readFactory, readEvents, workerEnv, run };
}

test("hooks.json declares the postToolUse entry for pr-title", () => {
  assert.equal(hooks.hooks.postToolUse.length, 1);
  const [entry] = hooks.hooks.postToolUse;
  assert.equal(entry.type, "command");
  assert.equal(entry.matcher, "bash");
  assert.equal(entry.timeoutSec, 25);
  assert.ok(entry.bash.includes('factory.mjs" hook pr-title'));
});

test("parseGhPrCommand handles create, edit, chains, wrappers, and dynamic titles", () => {
  assert.deepEqual(parseGhPrCommand('git push -u origin HEAD && gh pr create --title "Fix login" --body "hi"'), {
    action: "create",
    title: "Fix login",
    titleDynamic: false,
    repo: undefined,
    ref: undefined,
  });
  assert.deepEqual(parseGhPrCommand('gh pr edit 57 -R owner/repo -t="New title"'), {
    action: "edit",
    title: "New title",
    titleDynamic: false,
    repo: "owner/repo",
    ref: "57",
  });
  assert.equal(parseGhPrCommand("gh pr edit 57 --add-label bug"), null);
  assert.equal(parseGhPrCommand('gh pr create --title "Dry" --dry-run'), null);
  assert.equal(parseGhPrCommand("gh pr view 57 --json title"), null);
  const dyn = parseGhPrCommand('gh pr create --title "$PR_TITLE"');
  assert.equal(dyn?.action, "create");
  assert.equal(dyn?.titleDynamic, true);
  const literal = parseGhPrCommand("gh pr create --title '$50 fix'");
  assert.equal(literal?.title, "$50 fix");
  assert.equal(literal?.titleDynamic, false);
});

test("extractPrFromOutput returns the last PR URL in output", () => {
  assert.deepEqual(
    extractPrFromOutput("Creating pull request...\nhttps://github.com/owner/repo/pull/57\n<exited with exit code 0>"),
    { number: 57, url: "https://github.com/owner/repo/pull/57" },
  );
  assert.equal(extractPrFromOutput("no link here"), null);
});

test("gh pr create updates workers.implementation.name and emits worker.renamed without calling gh", async (t) => {
  const { run, readFactory, readEvents, ghCalls, installFakeGh } = await setup(t);
  await installFakeGh({ number: 999, title: "Should not be called" });
  const out = run(
    payload({
      command: 'gh pr create --title "Add retry to pr-watch" --body "Fixes #42"',
      output: "https://github.com/owner/repo/pull/57\n<exited with exit code 0>",
    }),
  );
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout + out.stderr, "");
  await assert.rejects(stat(ghCalls), { code: "ENOENT" });

  const factory = await readFactory();
  assert.equal(factory.tasks[0].workers.implementation.name, "#57: Add retry to pr-watch (implement)");
  const events = await readEvents();
  const renamed = events.filter((e: any) => e.type === "worker.renamed");
  assert.equal(renamed.length, 1);
  assert.equal(renamed[0].source, "pr-title");
  assert.equal(renamed[0].task, "issue-42");
  assert.deepEqual(renamed[0].data, {
    role: "implementation",
    name: "#57: Add retry to pr-watch (implement)",
    pr_number: 57,
    pr_title: "Add retry to pr-watch",
    pr: "https://github.com/owner/repo/pull/57",
    pane: "block:impl",
    window: "win:impl",
  });
});

test("gh pr edit with --title updates name and emits worker.renamed", async (t) => {
  const { run, readFactory, readEvents } = await setup(t);
  const out = run(
    payload({
      command: 'gh pr edit 57 --title "Refine retry logic"',
      output: "https://github.com/owner/repo/pull/57\n<exited with exit code 0>",
    }),
  );
  assert.equal(out.status, 0, out.stderr);
  assert.equal((await readFactory()).tasks[0].workers.implementation.name, "#57: Refine retry logic (implement)");
  const renamed = (await readEvents()).filter((e: any) => e.type === "worker.renamed");
  assert.equal(renamed.length, 1);
  assert.equal(renamed[0].data.name, "#57: Refine retry logic (implement)");
});

test("gh pr create --fill falls back to one gh pr view call", async (t) => {
  const { run, readFactory, readEvents, ghCalls, installFakeGh } = await setup(t);
  await installFakeGh({
    number: 88,
    title: "Sync worker name on PR title change",
    url: "https://github.com/owner/repo/pull/88",
  });
  const out = run(
    payload({
      command: "gh pr create --fill",
      output: "https://github.com/owner/repo/pull/88\n<exited with exit code 0>",
    }),
  );
  assert.equal(out.status, 0, out.stderr);
  const args = (await readFile(ghCalls, "utf8")).trim().split("\n");
  assert.deepEqual(args, ["pr", "view", "88", "--json", "number,title,url"]);
  assert.equal(
    (await readFactory()).tasks[0].workers.implementation.name,
    "#88: Sync worker name on PR title change (implement)",
  );
  const renamed = (await readEvents()).filter((e: any) => e.type === "worker.renamed");
  assert.equal(renamed.length, 1);
  assert.equal(renamed[0].data.pr_number, 88);
});

test("does nothing for non-worker sessions, failed commands, or gh pr edit without title", async (t) => {
  const { run, readFactory, readEvents, file, workerEnv } = await setup(t);
  // Missing FACTORY_* env
  assert.equal(
    run(payload({ command: 'gh pr create --title "X"', output: "https://github.com/owner/repo/pull/57" }), { FACTORY_FILE: file }).status,
    0,
  );
  // FACTORY_COORDINATOR=0 disables the hook
  assert.equal(
    run(payload({ command: 'gh pr create --title "X"', output: "https://github.com/owner/repo/pull/57" }), {
      ...workerEnv,
      FACTORY_COORDINATOR: "0",
    }).status,
    0,
  );
  // Failed toolResult
  assert.equal(
    run(payload({ command: 'gh pr create --title "X"', output: "https://github.com/owner/repo/pull/57", resultType: "failure" })).status,
    0,
  );
  // Non-zero bash exit code
  assert.equal(
    run(payload({ command: 'gh pr create --title "X"', output: "error\n<exited with exit code 1>" })).status,
    0,
  );
  // gh pr edit without --title
  assert.equal(
    run(payload({ command: "gh pr edit 57 --add-label bug", output: "https://github.com/owner/repo/pull/57" })).status,
    0,
  );
  assert.equal((await readFactory()).tasks[0].workers.implementation.name, "#42: Fix login redirect (implement)");
  assert.deepEqual(await readEvents(), []);
});

test("skips when the worker name is already in sync or the session belongs to a nested subprocess", async (t) => {
  const { run, readEvents } = await setup(t, {
    workerOverrides: { name: "#57: Same title (implement)" },
  });
  // Already in sync
  assert.equal(
    run(payload({ command: 'gh pr edit 57 --title "Same title"', output: "https://github.com/owner/repo/pull/57" })).status,
    0,
  );
  // Different sessionId (nested subprocess)
  assert.equal(
    run(
      payload({
        command: 'gh pr edit 57 --title "Different title"',
        output: "https://github.com/owner/repo/pull/57",
        sessionId: "00000000-0000-4000-8000-000000000099",
      }),
    ).status,
    0,
  );
  assert.deepEqual(await readEvents(), []);
});

test("updates name when dashboard feedback is acknowledged and still emits when pending", async (t) => {
  const feedbackHistory = [
    { state: "implementation", at: "2026-05-01T12:00:00.000Z", source: "dashboard", feedback_id: "fb-1", note: "Keep it small" },
  ];
  const acked = await setup(t, {
    taskOverrides: { history: feedbackHistory, feedback: { id: "fb-1", acknowledged_id: "fb-1" } },
  });
  const outAcked = acked.run(
    payload({
      command: 'gh pr create --title "Acknowledged feedback title"',
      output: "https://github.com/owner/repo/pull/59\n<exited with exit code 0>",
    }),
  );
  assert.equal(outAcked.status, 0, outAcked.stderr);
  assert.equal((await acked.readFactory()).tasks[0].workers.implementation.name, "#59: Acknowledged feedback title (implement)");

  const { run, readFactory, readEvents } = await setup(t, {
    taskOverrides: { history: feedbackHistory, feedback: { id: "fb-1", acknowledged_id: null } },
  });
  const out = run(
    payload({
      command: 'gh pr create --title "Pending feedback title"',
      output: "https://github.com/owner/repo/pull/60\n<exited with exit code 0>",
    }),
  );
  assert.equal(out.status, 0, out.stderr);
  // Factory file write is skipped because feedback is pending, but the event still fires.
  assert.equal((await readFactory()).tasks[0].workers.implementation.name, "#42: Fix login redirect (implement)");
  const renamed = (await readEvents()).filter((e: any) => e.type === "worker.renamed");
  assert.equal(renamed.length, 1);
  assert.equal(renamed[0].data.name, "#60: Pending feedback title (implement)");
});

test("hooks.json bash wrapper runs the hook for a worker gh pr command and skips other sessions", async (t) => {
  const { file, readFactory, workerEnv } = await setup(t);
  const [entry] = hooks.hooks.postToolUse;
  const input = JSON.stringify(
    payload({
      command: 'gh pr create --title "Via hooks.json"',
      output: "https://github.com/owner/repo/pull/71",
    }),
  );
  // Without FACTORY_TASK, exits 0 without touching the file.
  const skipped = spawnSync("/bin/bash", ["-c", entry.bash], {
    encoding: "utf8",
    input,
    env: { PATH: process.env.PATH, PLUGIN_ROOT: pluginRoot, FACTORY_FILE: file },
  });
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.equal((await readFactory()).tasks[0].workers.implementation.name, "#42: Fix login redirect (implement)");

  // With worker env, updates the file.
  const ran = spawnSync("/bin/bash", ["-c", entry.bash], {
    encoding: "utf8",
    input,
    env: { PATH: process.env.PATH, PLUGIN_ROOT: pluginRoot, ...workerEnv },
  });
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal((await readFactory()).tasks[0].workers.implementation.name, "#71: Via hooks.json (implement)");
});
