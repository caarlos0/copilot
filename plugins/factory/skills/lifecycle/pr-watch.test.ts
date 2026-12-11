import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";

const script = join(import.meta.dirname, "factory.mjs");

// A fake gh that answers `pr view`, `event listen`, and replays queued `api graphql` responses.
const fakeGh = `
const fs = require("node:fs");
const path = require("node:path");
const dir = process.env.FAKE_GH_DIR;
const args = process.argv.slice(2);
if (args[0] === "event") {
  fs.appendFileSync(path.join(dir, "event.log"), args.join(" ") + "\\n");
  if (process.env.FAKE_GH_LISTEN === "unavailable") {
    process.stderr.write("gh: event streams are not enabled for this account");
    process.exit(1);
  }
  if (process.env.FAKE_GH_LISTEN === "silent") {
    process.stderr.write("Listening for events.\\n");
    setInterval(() => {}, 1000);
    return;
  }
  process.stderr.write("Listening for events.\\n");
  const counter = path.join(dir, "counter");
  let seen = "";
  setInterval(() => {
    const now = fs.existsSync(counter) ? fs.readFileSync(counter, "utf8") : "";
    if (now && now !== seen) process.stdout.write('{"type":"com.github.pull_request.head.changed.v1"}\\n');
    seen = now;
  }, 10);
  return;
}
fs.appendFileSync(path.join(dir, "calls.log"), args.join(" ").slice(0, 40) + "\\n");
if (args[0] === "pr") {
  process.stdout.write(JSON.stringify({ number: 7, url: "https://github.com/o/r/pull/7" }));
  process.exit(0);
}
const counter = path.join(dir, "counter");
let n = fs.existsSync(counter) ? Number(fs.readFileSync(counter, "utf8")) : 0;
n += 1;
fs.writeFileSync(counter, String(n));
const file = path.join(dir, "responses", n + ".json");
if (!fs.existsSync(file)) {
  process.stderr.write("fake gh: no response " + n);
  process.exit(1);
}
const response = JSON.parse(fs.readFileSync(file, "utf8"));
if (response.exit) {
  process.stderr.write(response.stderr);
  process.exit(response.exit);
}
process.stdout.write(JSON.stringify(response));
`;

function pr(overrides: { remaining?: number; [key: string]: unknown } = {}) {
  const { remaining = 4000, ...rest } = overrides;
  return {
    data: {
      rateLimit: { cost: 1, remaining, resetAt: "2030-01-01T00:00:00Z" },
      repository: {
        pullRequest: {
          state: "OPEN",
          merged: false,
          mergeCommit: null,
          headRefOid: "h1",
          ...rest,
        },
      },
    },
  };
}

async function fixture(t: TestContext, responses: unknown[], extraEnv: Record<string, string> = {}) {
  const directory = await mkdtemp(join(tmpdir(), "pr-watch-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, "bin"));
  await mkdir(join(directory, "responses"));
  await writeFile(join(directory, "gh.js"), fakeGh);
  const gh = join(directory, "bin", "gh");
  await writeFile(gh, `#!/bin/sh\nexec "${process.execPath}" "${join(directory, "gh.js")}" "$@"\n`);
  await chmod(gh, 0o755);
  await Promise.all(responses.map((response, i) => writeFile(join(directory, "responses", `${i + 1}.json`), JSON.stringify(response))));
  const watch = (...args: string[]) => {
    const out = spawnSync(process.execPath, [script, "pr-watch", ...args], {
      encoding: "utf8",
      timeout: 30000,
      env: {
        ...process.env,
        PR_WATCH_RETRY_MS: "1",
        ...extraEnv,
        FAKE_GH_DIR: directory,
        PATH: `${join(directory, "bin")}${delimiter}${process.env.PATH}`,
      },
    });
    return { ...out, json: out.stdout ? JSON.parse(out.stdout) : null };
  };
  const calls = async () => (await readFile(join(directory, "calls.log"), "utf8")).trim().split("\n");
  const eventCalls = async () => (await readFile(join(directory, "event.log"), "utf8")).trim().split("\n");
  return { watch, calls, eventCalls };
}

test("review mode subscribes only to head and state events and emits head, merged, or closed", async (t) => {
  const head = await fixture(t, [pr(), pr({ headRefOid: "h2" })]);
  const headOut = head.watch("7", "--role", "review");
  assert.equal(headOut.status, 0, headOut.stderr);
  assert.equal(headOut.json.event, "head");
  assert.equal(headOut.json.previous_head, "h1");
  assert.equal(headOut.json.head, "h2");
  assert.equal(headOut.json.pr, 7);
  assert.deepEqual(await head.eventCalls(), [
    "event listen --follow --resource https://github.com/o/r/pull/7 --event com.github.pull_request.head.changed.v1,com.github.pull_request.state.changed.v1",
  ]);
  assert.deepEqual((await head.calls()).map((call) => call.split(" ")[0]), ["pr", "api", "api"]);

  // Default role is review; noise ticks do not wake until merged.
  const merged = await fixture(t, [pr(), pr(), pr({ state: "MERGED", merged: true, mergeCommit: { oid: "m1" } })]);
  const mergedOut = merged.watch("7");
  assert.equal(mergedOut.status, 0, mergedOut.stderr);
  assert.equal(mergedOut.json.event, "merged");
  assert.equal(mergedOut.json.merge_commit, "m1");

  const closed = await fixture(t, [pr(), pr({ state: "CLOSED" })]);
  const closedOut = closed.watch("7", "--role", "review");
  assert.equal(closedOut.status, 0, closedOut.stderr);
  assert.equal(closedOut.json.event, "closed");
  assert.equal(closedOut.json.merged, false);
});

test("--head detects a push that happened before re-arm immediately at startup", async (t) => {
  const moved = await fixture(t, [pr({ headRefOid: "h2" })]);
  const out = moved.watch("7", "--role", "review", "--head", "h1");
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.json.event, "head");
  assert.equal(out.json.previous_head, "h1");
  assert.equal(out.json.head, "h2");
  assert.deepEqual((await moved.calls()).map((call) => call.split(" ")[0]), ["pr", "api"]);

  // When --head matches current head, waits for the next head change.
  const same = await fixture(t, [pr({ headRefOid: "h1" }), pr({ headRefOid: "h2" })]);
  const sameOut = same.watch("7", "--role", "review", "--head", "h1");
  assert.equal(sameOut.status, 0, sameOut.stderr);
  assert.equal(sameOut.json.event, "head");
  assert.equal(sameOut.json.previous_head, "h1");
  assert.equal(sameOut.json.head, "h2");
});

test("--merge subscribes only to state events, ignores head changes, and reports closed", async (t) => {
  const { watch, eventCalls } = await fixture(t, [
    pr(),
    pr({ headRefOid: "h2" }),
    pr({ state: "CLOSED" }),
  ]);
  const out = watch("7", "--merge");
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.json.event, "closed");
  assert.equal(out.json.merged, false);
  assert.deepEqual(await eventCalls(), [
    "event listen --follow --resource https://github.com/o/r/pull/7 --event com.github.pull_request.state.changed.v1",
  ]);
});

test("when gh event listen is unavailable it exits 1 with an error instead of polling", async (t) => {
  const { watch } = await fixture(t, [pr()], { FAKE_GH_LISTEN: "unavailable" });
  const out = watch("7", "--role", "review");
  assert.equal(out.status, 1);
  assert.equal(out.json.event, "error");
  assert.match(out.json.message, /gh event listen/);
});

test("a rate limit or low remaining quota exits 3 with retry_at", async (t) => {
  const limited = await fixture(t, [
    pr(),
    { exit: 1, stderr: "gh: API rate limit already exceeded for user ID 1. (HTTP 403)" },
    pr({ state: "MERGED", merged: true }),
  ]);
  const out = limited.watch("7", "--role", "review");
  assert.equal(out.status, 3);
  assert.equal(out.json.event, "rate_limited");
  assert.ok(Date.parse(out.json.retry_at) > Date.now());
  assert.equal((await limited.calls()).length, 3);

  const low = await fixture(t, [pr({ remaining: 1 })]);
  const lowOut = low.watch("7", "--role", "review");
  assert.equal(lowOut.status, 3);
  assert.equal(lowOut.json.retry_at, "2030-01-01T00:00:00.000Z");
});

const bad502 = { exit: 1, stderr: "gh: HTTP 502: Bad Gateway (https://api.github.com/graphql)" };

test("transient GraphQL failures retry and recover; five consecutive or permanent failures exit 1", async (t) => {
  const recover = await fixture(t, [
    pr(),
    bad502,
    { exit: 1, stderr: "read tcp: connection reset by peer" },
    pr({ state: "MERGED", merged: true }),
  ]);
  const recoverOut = recover.watch("7");
  assert.equal(recoverOut.status, 0, recoverOut.stderr);
  assert.equal(recoverOut.json.event, "merged");
  assert.equal((await recover.calls()).length, 5);

  const exhaust = await fixture(t, [pr(), bad502, bad502, bad502, bad502, bad502, pr({ state: "MERGED", merged: true })]);
  const exhaustOut = exhaust.watch("7");
  assert.equal(exhaustOut.status, 1);
  assert.equal(exhaustOut.json.event, "error");
  assert.match(exhaustOut.json.message, /502/);
  assert.equal((await exhaust.calls()).length, 7);

  const perm = await fixture(t, [pr(), { exit: 1, stderr: "gh: HTTP 404: Not Found" }, pr({ state: "MERGED", merged: true })]);
  const permOut = perm.watch("7");
  assert.equal(permOut.status, 1);
  assert.equal(permOut.json.event, "error");
  assert.equal((await perm.calls()).length, 3);
});

test("--timeout exits 0 with a timeout event while listener stays quiet", async (t) => {
  const { watch } = await fixture(t, [pr()], { FAKE_GH_LISTEN: "silent" });
  const out = watch("7", "--role", "review", "--timeout", "0.05");
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.json.event, "timeout");
  assert.equal(out.json.timeout, true);
});

test("--help needs no gh, rejects --role implementation, --interval, unknown flags, and --role with --merge", () => {
  const env = { ...process.env, PATH: "/nonexistent" };
  const run = (...args: string[]) => spawnSync(process.execPath, [script, "pr-watch", ...args], { encoding: "utf8", env });
  assert.equal(run("--help").status, 0);
  assert.equal(run("--bogus").status, 2);
  assert.equal(run("7", "--interval", "30").status, 2);
  const impl = run("7", "--role", "implementation");
  assert.equal(impl.status, 2);
  assert.match(impl.stderr, /\/pr auto/);
  assert.equal(run("7", "--role", "bogus").status, 2);
  assert.equal(run("7", "--role", "review", "--merge").status, 2);
  assert.equal(run("7", "--merge", "--role", "implementation").status, 2);
});
