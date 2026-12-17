import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";

const script = join(import.meta.dirname, "factory.mjs");

async function load() {
  return (await import("./worker-name.ts")).workerName;
}

test("maps each role to its lowercase label in parentheses", async () => {
  const workerName = await load();
  const labels = {
    investigation: "investigate",
    implementation: "implement",
    review: "review",
    backlog: "find work",
    improve: "improve",
  };
  for (const [role, label] of Object.entries(labels)) {
    assert.equal(workerName({ role, ref: "#7", summary: "S" }), `#7: S (${label})`);
  }
});

test("keeps #N, owner/repo#N and task-ID refs, and reads a bare number as #N", async () => {
  const workerName = await load();
  assert.equal(
    workerName({ role: "review", ref: "#57", summary: "Add retry to broker wait" }),
    "#57: Add retry to broker wait (review)",
  );
  assert.equal(workerName({ role: "review", ref: "octo/api#9", summary: "Fix" }), "octo/api#9: Fix (review)");
  assert.equal(workerName({ role: "review", ref: "42", summary: "Fix" }), "#42: Fix (review)");
  assert.equal(
    workerName({ role: "implementation", ref: "favicon", summary: "Add a dashboard favicon" }),
    "favicon: Add a dashboard favicon (implement)",
  );
});

test("omits the colon when the summary is empty", async () => {
  const workerName = await load();
  assert.equal(workerName({ role: "improve", ref: "improve-rule", summary: "  " }), "improve-rule (improve)");
});

test("collapses whitespace and strips quotes", async () => {
  const workerName = await load();
  const name = workerName({ role: "implementation", ref: "#1", summary: "  Fix \"the\"\n  user's\t`bug` \u201Chere\u201D " });
  assert.equal(name, "#1: Fix the users bug here (implement)");
});

test("truncates the title to 100 characters with an ellipsis and keeps ref and role intact", async () => {
  const workerName = await load();
  const name = workerName({ role: "implementation", ref: "octo/api#123", summary: "x".repeat(300) });
  assert.equal(Array.from(name).length, 100);
  assert.ok(name.startsWith("octo/api#123: x"));
  assert.ok(name.endsWith("x… (implement)"));
  const exact = workerName({ role: "review", ref: "#1", summary: "y".repeat(100 - "#1:  (review)".length) });
  assert.equal(Array.from(exact).length, 100);
  assert.ok(exact.endsWith("y (review)"));
  assert.ok(!exact.includes("…"));
});

test("rejects an unknown role and a missing ref", async () => {
  const workerName = await load();
  assert.throws(() => workerName({ role: "deploy", ref: "#1" }), /unknown role/);
  assert.throws(() => workerName({ role: "review", ref: " " }), /ref is required/);
});

test("CLI prints the name", () => {
  const run = spawnSync(
    process.execPath,
    [script, "worker-name", "--role", "implementation", "--ref", "#42", "--summary", "Fix login redirect"],
    { encoding: "utf8" },
  );
  assert.equal(run.status, 0);
  assert.equal(run.stdout, "#42: Fix login redirect (implement)\n");
});

test("CLI exits 1 with usage on a bad role", () => {
  const run = spawnSync(process.execPath, [script, "worker-name", "--role", "nope", "--ref", "#1"], { encoding: "utf8" });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Usage:/);
});
