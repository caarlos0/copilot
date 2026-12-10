import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import hooks from "../hooks.json" with { type: "json" };
const [entry] = hooks.hooks.sessionStart;
const pluginRoot = join(import.meta.dirname, "..");
const nodeDir = dirname(process.execPath);
const jq = spawnSync("sh", ["-c", "command -v jq"], { encoding: "utf8" }).stdout.trim();
const needsJq = { skip: jq ? false : "jq is not installed" };

const nodeHooks = [
  {
    name: "preToolUse[0]",
    bash: hooks.hooks.preToolUse[0].bash,
    gateEnv: { FACTORY_COORDINATOR: "1" },
    stdin: JSON.stringify({ toolName: "bash", toolArgs: JSON.stringify({ command: "echo ok" }) }),
    missingRootStderr: /plugin root not found/,
  },
  {
    name: "preToolUse[1]",
    bash: hooks.hooks.preToolUse[1].bash,
    gateEnv: {},
    stdin: JSON.stringify({ toolName: "ask_user" }),
  },
  {
    name: "postToolUse[0]",
    bash: hooks.hooks.postToolUse[0].bash,
    gateEnv: {
      FACTORY_TASK: "task-1",
      FACTORY_ROLE: "implementation",
      FACTORY_FILE: "/nonexistent/factory.json",
    },
    stdin: JSON.stringify({
      toolName: "bash",
      toolArgs: JSON.stringify({ command: "gh pr create" }),
      toolResult: { textResultForLlm: "" },
    }),
  },
  {
    name: "permissionRequest[0]",
    bash: hooks.hooks.permissionRequest[0].bash,
    gateEnv: {},
    stdin: "{}",
  },
  {
    name: "notification[0]",
    bash: hooks.hooks.notification[0].bash,
    gateEnv: {},
    stdin: "{}",
  },
  {
    name: "agentStop[0]",
    bash: hooks.hooks.agentStop[0].bash,
    gateEnv: { FACTORY_COORDINATOR: "1" },
    stdin: "{}",
  },
];

async function fixture(t: TestContext, { rex = true } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "hooks-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const calls = join(directory, "calls");
  if (rex) {
    const stub = join(directory, "rex");
    await writeFile(stub, `#!/bin/sh\nprintf '%s\\n' "$@" > "${calls}"\necho "ctx line"\n`);
    await chmod(stub, 0o755);
  }
  await symlink(jq, join(directory, "jq"));
  const run = (env: Record<string, string>) =>
    // macOS bash sources ~/.bashrc when stdin is a socket, which Node's default pipe is.
    spawnSync("/bin/bash", ["-c", entry.bash], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: directory, ...env },
    });
  return { calls, run };
}

test("prints rex output as additionalContext", needsJq, async (t) => {
  const { calls, run } = await fixture(t);
  const out = run({ REX_SESSION: "session:x" });
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), { additionalContext: "ctx line" });
  assert.deepEqual((await readFile(calls, "utf8")).trim().split("\n"), [
    "__internal",
    "session-start",
    "--agent=copilot",
    "--feature-session-naming=false",
  ]);
});

test("is silent and skips rex when REX_SESSION is unset", needsJq, async (t) => {
  const { calls, run } = await fixture(t);
  const out = run({});
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout, "");
  await assert.rejects(stat(calls), { code: "ENOENT" });
});

test("every hook keeps the 25 second timeout", () => {
  // A busy host stalls a hook past 5 seconds; Copilot then reports the hook as failed.
  for (const [event, list] of Object.entries(hooks.hooks)) {
    for (const hook of list) assert.equal(hook.timeoutSec, 25, event);
  }
});

test("every hook script runs only after a file check", () => {
  // A missing bundle must fail open, so a hook never blocks a session.
  for (const [event, list] of Object.entries(hooks.hooks)) {
    for (const hook of list) {
      for (const [, script] of hook.bash.matchAll(/\$root\/(skills\/lifecycle\/[\w-]+\.mjs)/g)) {
        assert.ok(
          hook.bash.includes(`[ -f "$root/${script}" ] || `),
          `${event} runs ${script} without a -f guard`,
        );
      }
    }
  }
});

test("is silent when rex is not installed", needsJq, async (t) => {
  const { run } = await fixture(t, { rex: false });
  const out = run({ REX_SESSION: "session:x" });
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout, "");
  assert.equal(out.stderr, "");
});

test("every hook command has valid POSIX sh syntax", () => {
  for (const [event, list] of Object.entries(hooks.hooks)) {
    list.forEach((hook, index) => {
      const check = spawnSync("/bin/sh", ["-n", "-c", hook.bash], { encoding: "utf8" });
      assert.equal(check.status, 0, `${event}[${index}]: ${check.stderr}`);
      assert.equal(check.stderr, "", `${event}[${index}]`);
    });
  }
});

test("every Node-calling hook fails open when prerequisites are missing", () => {
  const cases = [
    {
      label: "empty PATH and unset root vars",
      env: { PATH: "" },
      allowMissingRootStderr: false,
    },
    {
      label: "empty PATH and PLUGIN_ROOT set",
      env: { PATH: "", PLUGIN_ROOT: pluginRoot },
      allowMissingRootStderr: false,
    },
    {
      label: "node on PATH and unset root vars",
      env: { PATH: nodeDir },
      allowMissingRootStderr: true,
    },
  ];

  for (const hook of nodeHooks) {
    for (const c of cases) {
      const out = spawnSync("/bin/sh", ["-c", hook.bash], {
        encoding: "utf8",
        input: hook.stdin,
        env: { ...hook.gateEnv, ...c.env },
      });
      assert.equal(out.status, 0, `${hook.name} (${c.label}): stderr=${out.stderr}`);
      assert.equal(out.stdout, "", `${hook.name} (${c.label}): unexpected stdout`);
      if (c.allowMissingRootStderr && hook.missingRootStderr) {
        assert.match(out.stderr, hook.missingRootStderr, `${hook.name} (${c.label})`);
      } else {
        assert.equal(out.stderr, "", `${hook.name} (${c.label}): unexpected stderr`);
      }
    }
  }
});

test("every Node-calling hook resolves PLUGIN_ROOT > CLAUDE_PLUGIN_ROOT > COPILOT_PLUGIN_ROOT", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hooks-root-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));

  const binDir = join(directory, "bin");
  await mkdir(binDir, { recursive: true });
  const callsFile = join(directory, "node-arg.txt");
  const stubNode = join(binDir, "node");
  await writeFile(stubNode, `#!/bin/sh\nprintf '%s\\n' "$1" > "${callsFile}"\n`);
  await chmod(stubNode, 0o755);

  const roots = {
    plugin: join(directory, "root-plugin"),
    claude: join(directory, "root-claude"),
    copilot: join(directory, "root-copilot"),
  };
  for (const root of Object.values(roots)) {
    const lifecycleDir = join(root, "skills", "lifecycle");
    await mkdir(lifecycleDir, { recursive: true });
    await writeFile(join(lifecycleDir, "factory.mjs"), "");
  }

  const cases: Array<{ label: string; env: Record<string, string>; expectedRoot: string }> = [
    { label: "PLUGIN_ROOT alone", env: { PLUGIN_ROOT: roots.plugin }, expectedRoot: roots.plugin },
    {
      label: "CLAUDE_PLUGIN_ROOT alone",
      env: { CLAUDE_PLUGIN_ROOT: roots.claude },
      expectedRoot: roots.claude,
    },
    {
      label: "COPILOT_PLUGIN_ROOT alone",
      env: { COPILOT_PLUGIN_ROOT: roots.copilot },
      expectedRoot: roots.copilot,
    },
    {
      label: "PLUGIN_ROOT beats CLAUDE_PLUGIN_ROOT and COPILOT_PLUGIN_ROOT",
      env: {
        PLUGIN_ROOT: roots.plugin,
        CLAUDE_PLUGIN_ROOT: roots.claude,
        COPILOT_PLUGIN_ROOT: roots.copilot,
      },
      expectedRoot: roots.plugin,
    },
    {
      label: "CLAUDE_PLUGIN_ROOT beats COPILOT_PLUGIN_ROOT",
      env: {
        CLAUDE_PLUGIN_ROOT: roots.claude,
        COPILOT_PLUGIN_ROOT: roots.copilot,
      },
      expectedRoot: roots.claude,
    },
    {
      label: "empty PLUGIN_ROOT falls back to CLAUDE_PLUGIN_ROOT",
      env: {
        PLUGIN_ROOT: "",
        CLAUDE_PLUGIN_ROOT: roots.claude,
        COPILOT_PLUGIN_ROOT: roots.copilot,
      },
      expectedRoot: roots.claude,
    },
  ];

  const stubPath = `${binDir}:/bin:/usr/bin`;
  for (const hook of nodeHooks) {
    for (const c of cases) {
      await rm(callsFile, { force: true });
      const out = spawnSync("/bin/sh", ["-c", hook.bash], {
        encoding: "utf8",
        input: hook.stdin,
        env: { PATH: stubPath, ...hook.gateEnv, ...c.env },
      });
      assert.equal(out.status, 0, `${hook.name} (${c.label}): stderr=${out.stderr}`);
      assert.equal(out.stderr, "", `${hook.name} (${c.label}): unexpected stderr`);
      const invoked = (await readFile(callsFile, "utf8")).trim();
      assert.equal(
        invoked,
        join(c.expectedRoot, "skills", "lifecycle", "factory.mjs"),
        `${hook.name} (${c.label})`,
      );
    }
  }
});
