import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";

const script = join(import.meta.dirname, "factory.mjs");

// A fake gh that answers `pr view` and replays queued `api graphql` responses.
// With FAKE_GH_PAGE_SIZE it pages both connections like GitHub: the first call
// consumes the next queued response, and a call with a cursor pages through
// that same response without consuming another.
const fakeGh = `
const fs = require("node:fs");
const path = require("node:path");
const dir = process.env.FAKE_GH_DIR;
const args = process.argv.slice(2);
// \`gh event listen\` is unavailable unless FAKE_GH_LISTEN=event. Then it attaches,
// waits for the first graphql read, emits one event and stays attached until killed.
if (args[0] === "event") {
  fs.appendFileSync(path.join(dir, "event.log"), args.join(" ") + "\\n");
  if (process.env.FAKE_GH_LISTEN !== "event") {
    process.stderr.write("gh: event streams are not enabled for this account");
    process.exit(1);
  }
  process.stderr.write("Listening for events.\\n");
  const counter = path.join(dir, "counter");
  let seen = "";
  setInterval(() => {
    const now = fs.existsSync(counter) ? fs.readFileSync(counter, "utf8") : "";
    if (now && now !== seen) process.stdout.write('{"type":"com.github.pull_request.state.changed.v1"}\\n');
    seen = now;
  }, 10);
  return;
}
fs.appendFileSync(path.join(dir, "calls.log"), args.join(" ").slice(0, 40) + "\\n");
if (args[0] === "pr") {
  process.stdout.write(JSON.stringify({ number: 7, url: "https://github.com/o/r/pull/7" }));
  process.exit(0);
}
const cursor = (name) => {
  const arg = args.find((a) => a.startsWith(name + "="));
  return arg ? Number(arg.slice(name.length + 1)) : null;
};
const threadsAfter = cursor("threadsAfter");
const contextsAfter = cursor("contextsAfter");
const paging = threadsAfter !== null || contextsAfter !== null;
const counter = path.join(dir, "counter");
let n = fs.existsSync(counter) ? Number(fs.readFileSync(counter, "utf8")) : 0;
if (!paging) {
  n += 1;
  fs.writeFileSync(counter, String(n));
}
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
if (paging && process.env.FAKE_GH_FAIL_PAGING) {
  process.stderr.write("gh: HTTP 404: Not Found");
  process.exit(1);
}
const size = Number(process.env.FAKE_GH_PAGE_SIZE || 0);
const page = (connection, after) => {
  const start = after ?? 0;
  const end = size ? start + size : connection.nodes.length;
  connection.pageInfo = { hasNextPage: end < connection.nodes.length, endCursor: String(Math.min(end, connection.nodes.length)) };
  connection.nodes = connection.nodes.slice(start, end);
};
const pull = response.data.repository.pullRequest;
page(pull.reviewThreads, threadsAfter);
const rollup = pull.commits.nodes[0]?.commit.statusCheckRollup;
if (rollup) page(rollup.contexts, contextsAfter);
process.stdout.write(JSON.stringify(response));
`;

const required = (name: string, conclusion: string | null, status = "COMPLETED") => ({
  __typename: "CheckRun", name, status, conclusion, isRequired: true,
});

function pr(overrides: { contexts?: unknown[]; remaining?: number; [key: string]: unknown } = {}) {
  const { contexts = [], remaining = 4000, ...rest } = overrides;
  return {
    data: {
      rateLimit: { cost: 1, remaining, resetAt: "2030-01-01T00:00:00Z" },
      repository: {
        pullRequest: {
          state: "OPEN", merged: false, mergeCommit: null, headRefOid: "h1", baseRefOid: "b1",
          isDraft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", reviewDecision: null,
          reviews: { nodes: [] }, reviewThreads: { nodes: [] },
          commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: contexts } } } }] },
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
    const out = spawnSync(process.execPath, [script, "pr-watch", "--interval", "0.01", ...args], {
      encoding: "utf8",
      timeout: 30000,
      env: { ...process.env, ...extraEnv, FAKE_GH_DIR: directory, PR_WATCH_MIN_INTERVAL: "0", PATH: `${join(directory, "bin")}${delimiter}${process.env.PATH}` },
    });
    return { ...out, json: out.stdout ? JSON.parse(out.stdout) : null };
  };
  const calls = async () => (await readFile(join(directory, "calls.log"), "utf8")).trim().split("\n");
  const eventCalls = async () => (await readFile(join(directory, "event.log"), "utf8")).trim().split("\n");
  return { watch, calls, eventCalls };
}

test("one graphql call per tick, noise does not wake, merge reports the commit", async (t) => {
  const { watch, calls } = await fixture(t, [
    pr(),
    pr({ title: "renamed", updatedAt: "later", reviewDecision: null }),
    pr({ state: "MERGED", merged: true, mergeCommit: { oid: "m1" } }),
  ]);
  const out = watch("7");
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.json.event, "merged");
  assert.equal(out.json.merge_commit, "m1");
  assert.equal(out.json.pr, 7);
  assert.deepEqual((await calls()).map((call) => call.split(" ")[0]), ["pr", "api", "api", "api"]);
});

test("--merge ignores head and review changes and reports a close without a merge", async (t) => {
  const { watch } = await fixture(t, [
    pr(),
    pr({ headRefOid: "h2", reviewDecision: "APPROVED" }),
    pr({ state: "CLOSED" }),
  ]);
  const out = watch("7", "--merge");
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.json.event, "closed");
  assert.equal(out.json.merged, false);
});

test("a new head, a new review, and a conflict are typed events", async (t) => {
  const cases: [Record<string, unknown>, string][] = [
    [{ headRefOid: "h2" }, "head"],
    [{ reviews: { nodes: [{ id: "r1", state: "APPROVED" }] } }, "review"],
    [{ mergeable: "CONFLICTING" }, "conflict"],
  ];
  for (const [change, event] of cases) {
    const { watch } = await fixture(t, [pr(), pr(), pr(change)]);
    const out = watch("7");
    assert.equal(out.status, 0, out.stderr);
    assert.equal(out.json.event, event);
  }
});

test("a required check fails fast while another is pending, non-required failures are ignored", async (t) => {
  const optional = { __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "FAILURE", isRequired: false };
  const { watch } = await fixture(t, [
    pr({ contexts: [required("build", "", "IN_PROGRESS"), required("test", "", "IN_PROGRESS"), optional] }),
    pr({ contexts: [required("build", "", "IN_PROGRESS"), required("test", "", "IN_PROGRESS"), optional] }),
    pr({ contexts: [required("build", "", "IN_PROGRESS"), required("test", "FAILURE"), optional] }),
  ]);
  const out = watch("7");
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.json.event, "checks");
  assert.deepEqual(out.json.checks, { state: "failed", failed: ["test"], cancelled: [] });
});

test("checks pass only when every required check succeeded; an empty set is none", async (t) => {
  const pending = [required("build", "", "QUEUED"), required("test", "SUCCESS")];
  const { watch } = await fixture(t, [
    pr({ contexts: pending }),
    pr({ contexts: [required("build", "SKIPPED"), required("test", "SUCCESS")] }),
    pr({ contexts: [required("build", "SUCCESS"), required("test", "SUCCESS")] }),
  ]);
  const out = watch("7");
  assert.equal(out.json.event, "checks");
  assert.equal(out.json.checks.state, "passed");

  const none = await fixture(t, [pr(), pr(), pr({ state: "MERGED", merged: true })]);
  assert.equal(none.watch("7").json.event, "merged");
});

test("a required check on page 2 of the contexts is seen, and so are unresolved threads on page 2", async (t) => {
  const contexts = [required("a", "SUCCESS"), required("b", "SUCCESS"), required("c", "SUCCESS"), required("deploy", "FAILURE")];
  const startup = await fixture(t, [pr({ contexts })], { FAKE_GH_PAGE_SIZE: "2" });
  const out = startup.watch("7");
  assert.equal(out.json.event, "checks");
  assert.deepEqual(out.json.checks, { state: "failed", failed: ["deploy"], cancelled: [] });
  assert.deepEqual((await startup.calls()).map((call) => call.split(" ")[0]), ["pr", "api", "api"]);

  const threads = { nodes: [{ isResolved: true }, { isResolved: true }, { isResolved: false }] };
  const review = await fixture(t, [pr({ reviewThreads: { nodes: [{ isResolved: true }] } }), pr({ reviewThreads: threads })], { FAKE_GH_PAGE_SIZE: "2" });
  assert.equal(review.watch("7").json.event, "review");
});

test("a PR with one page of items costs one call per tick", async (t) => {
  const { watch, calls } = await fixture(t, [pr({ contexts: [required("a", "SUCCESS")] }), pr({ state: "MERGED", merged: true })], { FAKE_GH_PAGE_SIZE: "2" });
  assert.equal(watch("7").json.event, "merged");
  assert.deepEqual((await calls()).map((call) => call.split(" ")[0]), ["pr", "api", "api"]);
});

test("a page that cannot be fetched is an error, never a pass", async (t) => {
  const contexts = [required("a", "SUCCESS"), required("b", "SUCCESS"), required("c", "SUCCESS")];
  const { watch } = await fixture(t, [pr({ contexts })], { FAKE_GH_PAGE_SIZE: "2", FAKE_GH_FAIL_PAGING: "1" });
  const out = watch("7");
  assert.equal(out.status, 1);
  assert.equal(out.json.event, "error");
});

test("a failed required check at startup exits at once", async (t) => {
  const { watch, calls } = await fixture(t, [pr({ contexts: [required("build", "FAILURE")] })]);
  const out = watch("7");
  assert.equal(out.json.event, "checks");
  assert.equal((await calls()).length, 2);
});

test("a rate limit exits 3 with retry_at and makes no more calls", async (t) => {
  const { watch, calls } = await fixture(t, [
    pr(),
    { exit: 1, stderr: "gh: API rate limit already exceeded for user ID 1. (HTTP 403)" },
    pr({ state: "MERGED", merged: true }),
  ]);
  const out = watch("7");
  assert.equal(out.status, 3);
  assert.equal(out.json.event, "rate_limited");
  assert.ok(Date.parse(out.json.retry_at) > Date.now());
  assert.equal((await calls()).length, 3);
});

test("low remaining quota exits 3 with the reset time", async (t) => {
  const { watch } = await fixture(t, [pr({ remaining: 1 })]);
  const out = watch("7");
  assert.equal(out.status, 3);
  assert.equal(out.json.retry_at, "2030-01-01T00:00:00.000Z");
});

test("another gh error exits 1 with a JSON error and stderr", async (t) => {
  const { watch } = await fixture(t, [pr(), { exit: 1, stderr: "gh: HTTP 401: Bad credentials" }]);
  const out = watch("7");
  assert.equal(out.status, 1);
  assert.equal(out.json.event, "error");
  assert.match(out.stderr, /Bad credentials/);
});

const bad502 = { exit: 1, stderr: "gh: HTTP 502: Bad Gateway (https://api.github.com/graphql)" };

test("two transient failures then success still yield the normal event", async (t) => {
  const { watch, calls } = await fixture(t, [
    pr(), bad502, { exit: 1, stderr: "read tcp: connection reset by peer" }, pr({ state: "MERGED", merged: true }),
  ]);
  const out = watch("7");
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.json.event, "merged");
  assert.equal((await calls()).length, 5);
});

test("a success resets the transient failure count", async (t) => {
  const { watch } = await fixture(t, [
    pr(), bad502, bad502, bad502, bad502, pr(), bad502, bad502, bad502, bad502, pr({ state: "MERGED", merged: true }),
  ]);
  assert.equal(watch("7").json.event, "merged");
});

test("five consecutive transient failures exit 1 with an error", async (t) => {
  const { watch, calls } = await fixture(t, [pr(), bad502, bad502, bad502, bad502, bad502, pr({ state: "MERGED", merged: true })]);
  const out = watch("7");
  assert.equal(out.status, 1);
  assert.equal(out.json.event, "error");
  assert.match(out.json.message, /502/);
  assert.equal((await calls()).length, 7);
});

test("a permanent error is not retried", async (t) => {
  const { watch, calls } = await fixture(t, [pr(), { exit: 1, stderr: "gh: HTTP 404: Not Found" }, pr({ state: "MERGED", merged: true })]);
  const out = watch("7");
  assert.equal(out.status, 1);
  assert.equal(out.json.event, "error");
  assert.equal((await calls()).length, 3);
});

test("--timeout exits 0 with a timeout event", async (t) => {
  const { watch } = await fixture(t, Array.from({ length: 200 }, () => pr()));
  const out = watch("7", "--timeout", "0.05");
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.json.event, "timeout");
  assert.equal(out.json.timeout, true);
});

test("--help needs no gh, a bad flag exits 2, and the default interval minimum is enforced", () => {
  const env = { ...process.env, PATH: "/nonexistent", PR_WATCH_MIN_INTERVAL: undefined };
  delete env.PR_WATCH_MIN_INTERVAL;
  const run = (...args: string[]) => spawnSync(process.execPath, [script, "pr-watch", ...args], { encoding: "utf8", env });
  assert.equal(run("--help").status, 0);
  assert.equal(run("--bogus").status, 2);
  assert.equal(run("7", "--interval", "5").status, 2);
});

test("a listener event wakes the next read; the interval is not used", async (t) => {
  const { watch, calls } = await fixture(t, [pr(), pr({ headRefOid: "h2" })], { FAKE_GH_LISTEN: "event" });
  const out = watch("7", "--interval", "3600");
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.json.event, "head");
  assert.deepEqual((await calls()).map((call) => call.split(" ")[0]), ["pr", "api", "api"]);
});

test("when gh event listen is unavailable it polls once and says so", async (t) => {
  const { watch, calls } = await fixture(t, [pr(), pr(), pr({ state: "MERGED", merged: true })]);
  const out = watch("7");
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.json.event, "merged");
  assert.equal(out.stderr.match(/gh event listen is unavailable, polling: gh: event streams are not enabled/g)!.length, 1);
  assert.deepEqual((await calls()).map((call) => call.split(" ")[0]), ["pr", "api", "api", "api"]);
});

test("--role review ignores CI, reviews, conflicts, draft, and base changes, and reports head or terminal state", async (t) => {
  const { watch } = await fixture(t, [
    pr({ contexts: [required("build", "FAILURE")] }),
    pr({
      contexts: [required("build", "SUCCESS")],
      reviews: { nodes: [{ id: "r1", state: "CHANGES_REQUESTED" }] },
      reviewThreads: { nodes: [{ isResolved: false }] },
      mergeable: "CONFLICTING",
      isDraft: true,
      baseRefOid: "b2",
    }),
    pr({ headRefOid: "h2" }),
  ]);
  const out = watch("7", "--role", "review");
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.json.event, "head");
  assert.equal(out.json.previous_head, "h1");
  assert.equal(out.json.head, "h2");

  const merged = await fixture(t, [pr({ contexts: [required("build", "FAILURE")] }), pr({ state: "MERGED", merged: true, mergeCommit: { oid: "m2" } })]);
  const mergedOut = merged.watch("7", "--role", "review");
  assert.equal(mergedOut.status, 0, mergedOut.stderr);
  assert.equal(mergedOut.json.event, "merged");
  assert.equal(mergedOut.json.merge_commit, "m2");

  const closed = await fixture(t, [pr(), pr({ state: "CLOSED" })]);
  const closedOut = closed.watch("7", "--role", "review");
  assert.equal(closedOut.status, 0, closedOut.stderr);
  assert.equal(closedOut.json.event, "closed");
});

test("--role review subscribes only to head and state events, falls back to polling, and handles rate limits", async (t) => {
  const live = await fixture(t, [pr(), pr({ headRefOid: "h2" })], { FAKE_GH_LISTEN: "event" });
  const liveOut = live.watch("7", "--role", "review", "--interval", "3600");
  assert.equal(liveOut.status, 0, liveOut.stderr);
  assert.equal(liveOut.json.event, "head");
  assert.deepEqual(await live.eventCalls(), [
    "event listen --follow --resource https://github.com/o/r/pull/7 --event com.github.pull_request.head.changed.v1,com.github.pull_request.state.changed.v1",
  ]);

  const fallback = await fixture(t, [pr(), pr({ headRefOid: "h2" })]);
  const fallbackOut = fallback.watch("7", "--role", "review");
  assert.equal(fallbackOut.status, 0, fallbackOut.stderr);
  assert.equal(fallbackOut.json.event, "head");
  assert.match(fallbackOut.stderr, /gh event listen is unavailable, polling/);

  const limited = await fixture(t, [pr(), { exit: 1, stderr: "gh: API rate limit already exceeded for user ID 1. (HTTP 403)" }]);
  const limitedOut = limited.watch("7", "--role", "review");
  assert.equal(limitedOut.status, 3);
  assert.equal(limitedOut.json.event, "rate_limited");
});

test("--role implementation subscribes to all PR events, reports feedback and CI, and keeps waiting through noise", async (t) => {
  const optionalFail = { __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "FAILURE", isRequired: false };
  const { watch, eventCalls } = await fixture(t, [
    pr({ contexts: [required("test", "", "IN_PROGRESS")] }),
    pr({ contexts: [required("test", "", "IN_PROGRESS"), optionalFail] }),
    pr({ reviews: { nodes: [{ id: "r1", state: "CHANGES_REQUESTED" }] }, contexts: [required("test", "", "IN_PROGRESS"), optionalFail] }),
  ], { FAKE_GH_LISTEN: "event" });
  const out = watch("7", "--role", "implementation", "--interval", "3600");
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.json.event, "review");
  assert.deepEqual(await eventCalls(), [
    "event listen --follow --resource https://github.com/o/r/pull/7 --event com.github.pull_request.review.submitted.v1,com.github.pull_request.state.changed.v1,com.github.pull_request.head.changed.v1,com.github.pull_request.merge_conflict.v1,com.github.pull_request.check_suite.status.changed.v1",
  ]);
});

test("--role rejects unknown values and cannot be combined with --merge", () => {
  const env = { ...process.env, PATH: "/nonexistent" };
  const run = (...args: string[]) => spawnSync(process.execPath, [script, "pr-watch", ...args], { encoding: "utf8", env });
  assert.equal(run("7", "--role", "bogus").status, 2);
  assert.equal(run("7", "--role", "review", "--merge").status, 2);
  assert.equal(run("7", "--merge", "--role", "implementation").status, 2);
});
