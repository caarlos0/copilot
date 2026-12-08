import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { collect, mergeReviewed, versionChanges } from "./dependencies.ts";
import type { GitHub } from "./dependencies.ts";

const url = "https://github.com/caarlos0/example/pull/12";
const head = "a".repeat(40);
const pr = {
  url, title: "Bump dependencies", headRefOid: head, baseRefOid: "b".repeat(40), baseRefName: "main",
  state: "OPEN", isDraft: false, author: { login: "dependabot[bot]" },
  mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", files: [{ path: "go.mod" }], statusCheckRollup: [],
};
const diff = `diff --git a/go.mod b/go.mod
--- a/go.mod
+++ b/go.mod
@@ -1 +1 @@
-require example.com/lib v1.2.0
+require example.com/lib v1.3.0
diff --git a/go.sum b/go.sum
--- a/go.sum
+++ b/go.sum
@@ -1 +1 @@
-large old lock entry
+large new lock entry
`;

async function workspace(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "dependency-scripts-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const output: Record<string, unknown>[] = [];
  t.mock.method(console, "log", (line: string) => output.push(JSON.parse(line)));
  return { dir, output };
}

async function snapshot(t: TestContext) {
  const state = await workspace(t);
  await writeFile(join(state.dir, "caarlos0--example--12.json"), JSON.stringify(pr));
  return state;
}

function api(overrides: { queue?: boolean; queueMethod?: string; checks?: string; changed?: boolean; failMerge?: boolean } = {}) {
  const calls: string[][] = [];
  const gh: GitHub = async (args) => {
    calls.push(args);
    if (args[0] === "pr" && args[1] === "view") return JSON.stringify({ ...pr, ...(overrides.changed ? { headRefOid: "c".repeat(40) } : {}) });
    if (args[0] === "repo") return JSON.stringify({ isArchived: false, squashMergeAllowed: true, mergeCommitAllowed: true });
    if (args[1]?.includes("rules/branches")) return "[]";
    if (args[1]?.endsWith("/protection")) return JSON.stringify({ required_status_checks: { contexts: overrides.checks ? ["test"] : [] } });
    if (args[0] === "pr" && args[1] === "checks") return JSON.stringify([{ name: "test", bucket: overrides.checks, state: "COMPLETED" }]);
    if (args[1]?.endsWith("/reviews")) return "{}";
    if (args[1]?.endsWith("/pulls/12")) return JSON.stringify({ node_id: "PR_12" });
    if (args[0] === "pr" && args[1] === "merge") {
      if (overrides.failMerge) throw new Error("Base branch was modified");
      return "";
    }
    if (args.includes("graphql")) {
      if (args.some((arg) => arg.includes("isMergeQueueEnabled"))) return JSON.stringify({ data: { repository: { pullRequest: {
        id: "PR_12", isMergeQueueEnabled: overrides.queue ?? false,
        mergeQueue: overrides.queue ? { configuration: { mergeMethod: overrides.queueMethod ?? "SQUASH" } } : null,
      } } } });
      if (args.some((arg) => arg.includes("query=mutation"))) return JSON.stringify({ data: { enqueuePullRequest: { mergeQueueEntry: { id: "queue1" } } } });
      return JSON.stringify({ data: { repository: { pullRequest: {
        state: overrides.queue ? "OPEN" : "MERGED", headRefOid: head, mergeQueueEntry: overrides.queue ? { id: "queue1" } : null,
      } } } });
    }
    throw new Error(`Unexpected gh call: ${args.join(" ")}`);
  };
  return { gh, calls };
}

test("discovery shows exact old/new versions and action SHAs but keeps lockfile contents on disk", async (t) => {
  const { dir, output } = await workspace(t);
  const run = join(dir, "run");
  const queries: string[] = [];
  const gh: GitHub = async (args) => {
    if (args.includes("search/issues")) {
      assert.ok(args.includes("--paginate"));
      queries.push(args.find((arg) => arg.startsWith("q="))!);
      return JSON.stringify([{ total_count: 1, incomplete_results: false, items: [{ html_url: url }] }]);
    }
    if (args[1] === "view") return JSON.stringify({ ...pr, body: "large PR body", commits: ["large commit body"] });
    if (args[1] === "diff") return diff;
    throw new Error(`Unexpected gh call: ${args.join(" ")}`);
  };
  await collect(run, [], [], gh);
  assert.equal(queries.length, 2);
  assert.match(queries[0], /org:goreleaser/);
  assert.match(queries[1], /user:caarlos0/);
  assert.equal(output.length, 1, "duplicate URLs across owners should be collected once");
  assert.deepEqual(output[0].changes, [{ file: "go.mod", removed: ["require example.com/lib v1.2.0"], added: ["require example.com/lib v1.3.0"] }]);
  assert.equal(await readFile(join(run, "caarlos0--example--12.diff"), "utf8"), diff);
  assert.equal(JSON.stringify(output).includes("large"), false);
  await assert.rejects(collect(run, [], [], gh), /EEXIST/);
  assert.deepEqual(versionChanges("diff --git a/workflow.yml b/workflow.yml\n+++ b/workflow.yml\n-uses: actions/checkout@old # v9\n+uses: actions/checkout@new # v1"), [
    { file: "workflow.yml", removed: ["uses: actions/checkout@old # v9"], added: ["uses: actions/checkout@new # v1"] },
  ]);
});

test("incomplete discovery and force-push during collection fail instead of producing reviewable results", async (t) => {
  const { dir, output } = await workspace(t);
  await assert.rejects(collect(join(dir, "incomplete"), [], [], async () => JSON.stringify([
    { total_count: 1001, incomplete_results: false, items: [] },
  ])), /incomplete search/);
  let views = 0;
  await assert.rejects(collect(join(dir, "changed"), [], [], async (args) => {
    if (args.includes("search/issues")) return JSON.stringify([{ total_count: 1, incomplete_results: false, items: [{ html_url: url }] }]);
    if (args[1] === "diff") return diff;
    views++;
    return JSON.stringify({ ...pr, headRefOid: views === 1 ? head : "c".repeat(40) });
  }), /head or base changed/);
  assert.deepEqual(output, []);
});

test("dry-run checks readiness without approving or merging", async (t) => {
  const { dir, output } = await snapshot(t);
  const { gh, calls } = api({ checks: "pass" });
  assert.equal(await mergeReviewed(dir, [url], true, gh), 0);
  assert.equal(output[0].state, "planned");
  assert.equal(calls.some((args) => args.includes("POST") || args[1] === "merge"), false);
});

test("approval and merge both pin the reviewed SHA and confirm the merged result", async (t) => {
  const { dir, output } = await snapshot(t);
  const { gh, calls } = api();
  assert.equal(await mergeReviewed(dir, [url], false, gh), 0);
  assert.ok(calls.some((args) => args.includes("event=APPROVE") && args.includes(`commit_id=${head}`)));
  assert.ok(calls.some((args) => args[1] === "merge" && args.includes("--match-head-commit") && args.includes(head)));
  assert.deepEqual(output, [{ url, state: "merged", head, approved: true }]);
});

test("classic queue execution pins the head and reports queued rather than merged", async (t) => {
  const { dir, output } = await snapshot(t);
  const { gh, calls } = api({ queue: true });
  assert.equal(await mergeReviewed(dir, [url], false, gh), 0);
  assert.equal(output[0].state, "queued");
  assert.ok(calls.some((args) => args.some((arg) => arg.includes("expectedHeadOid:$sha")) && args.includes(`sha=${head}`)));
  assert.equal(calls.some((args) => args[1] === "merge"), false);
});

test("rebase queues and required workflow rules block before approval", async (t) => {
  const { dir, output } = await snapshot(t);
  const rebase = api({ queue: true, queueMethod: "REBASE" });
  assert.equal(await mergeReviewed(dir, [url], false, rebase.gh), 1);
  assert.equal(rebase.calls.some((args) => args.includes("POST")), false);
  const workflow = api();
  assert.equal(await mergeReviewed(dir, [url], false, async (args) => {
    if (args[1]?.includes("rules/branches")) return JSON.stringify([{ type: "workflows" }]);
    return workflow.gh(args);
  }), 1);
  assert.equal(workflow.calls.some((args) => args.includes("POST")), false);
  assert.match(String(output[1].error), /required workflow rules/);
});

test("retargeting during approval stops the merge and retains approval evidence", async (t) => {
  const { dir, output } = await snapshot(t);
  const { gh, calls } = api();
  let approved = false;
  assert.equal(await mergeReviewed(dir, [url], false, async (args) => {
    if (approved && args[1] === "view") return JSON.stringify({ ...pr, baseRefName: "release" });
    if (args.includes("event=APPROVE")) approved = true;
    return gh(args);
  }), 1);
  assert.equal(output[0].approved, true);
  assert.match(String(output[0].error), /head or base changed/);
  assert.equal(calls.some((args) => args[1] === "merge"), false);
});

test("changed revisions and nonpassing required checks block before approval", async (t) => {
  const { dir, output } = await snapshot(t);
  for (const options of [{ changed: true }, { checks: "fail" }, { checks: "pending" }, { checks: "cancel" }]) {
    const { gh, calls } = api(options);
    assert.equal(await mergeReviewed(dir, [url], false, gh), 1, JSON.stringify(options));
    assert.equal(calls.some((args) => args.includes("POST")), false);
  }
  assert.equal(output.length, 4);
  const { gh } = api();
  assert.equal(await mergeReviewed(dir, [url], false, async (args) => {
    if (args[1] === "view") return JSON.stringify({ ...pr, baseRefOid: "d".repeat(40) });
    return gh(args);
  }), 1);
  assert.match(String(output.at(-1)?.error), /base changed/);
});

test("unreadable rules block and merge failures retain the completed approval", async (t) => {
  const { dir, output } = await snapshot(t);
  const first = api();
  assert.equal(await mergeReviewed(dir, [url], false, async (args) => {
    if (args[1]?.includes("rules/branches")) throw new Error("HTTP 403: permission denied");
    return first.gh(args);
  }), 1);
  assert.equal(output[0].approved, false);
  assert.equal(first.calls.some((args) => args.includes("POST")), false);
  const second = api({ failMerge: true });
  assert.equal(await mergeReviewed(dir, [url], false, second.gh), 1);
  assert.deepEqual(output[1], { url, state: "failed", approved: true, error: "Base branch was modified" });
});

test("the entire URL selection must have snapshots before any GitHub calls", async (t) => {
  const { dir } = await snapshot(t);
  const { gh, calls } = api();
  await assert.rejects(mergeReviewed(dir, [url, "https://github.com/caarlos0/example/pull/13"], false, gh), /ENOENT/);
  assert.deepEqual(calls, []);
});

test("one failed merge does not hide or prevent a later successful merge", async (t) => {
  const { dir, output } = await snapshot(t);
  const next = "https://github.com/caarlos0/example/pull/13";
  await writeFile(join(dir, "caarlos0--example--13.json"), JSON.stringify({ ...pr, url: next }));
  const { gh } = api();
  assert.equal(await mergeReviewed(dir, [url, next], false, async (args) => {
    if (args[1] === "merge" && args[2] === url) throw new Error("Merge rejected");
    if (args[1] === "view" && args[2] === next) return JSON.stringify({ ...pr, url: next });
    return gh(args);
  }), 1);
  assert.deepEqual(output.map((result) => [result.url, result.state, result.approved]), [
    [url, "failed", true], [next, "merged", true],
  ]);
});

test("CLI help and invalid usage need no credentials and keep streams separate", () => {
  const script = join(import.meta.dirname, "dependencies.ts");
  const env = { ...process.env, PATH: "", GH_TOKEN: "", GITHUB_TOKEN: "" };
  const help = spawnSync(process.execPath, [script, "merge", "--help"], { encoding: "utf8", env });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--dry-run/);
  assert.equal(help.stderr, "");
  for (const args of [["merg"], ["list", "--unknown"], ["merge", "--snapshot"]]) {
    const result = spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env });
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, "");
    assert.notEqual(result.stderr, "");
  }
});
