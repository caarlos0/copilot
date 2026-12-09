import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test, type TestContext } from "node:test";

const script = join(import.meta.dirname, "factory.mjs");
const example = JSON.parse(readFileSync(join(import.meta.dirname, "factory.example.json"), "utf8"));
const issue = (n: number) => `https://github.com/owner/repo/issues/${n}`;
const pull = (n: number) => `https://github.com/owner/repo/pull/${n}`;
const sha = (char: string) => char.repeat(40);

async function fixture(t: TestContext, data?: unknown) {
  const directory = await mkdtemp(join(tmpdir(), "factory-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "owner.repo-factory.json");
  if (data) await writeFile(file, JSON.stringify(data));
  return {
    directory,
    file,
    read: async (): Promise<any> => JSON.parse(await readFile(file, "utf8")),
    run: (...args: string[]) => spawnSync(process.execPath, [script, "write", file, ...args], { encoding: "utf8" }),
    ok(...args: string[]) {
      const result = this.run(...args);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, "");
      assert.equal(result.stderr, "");
    },
    fails(message: RegExp, ...args: string[]) {
      const result = this.run(...args);
      assert.equal(result.status, 1, `${result.stdout}${result.stderr}`);
      assert.match(result.stderr, message);
    },
  };
}

async function started(t: TestContext) {
  const f = await fixture(t);
  f.ok("--project", "owner/repo", "--run-goal", "Run it", "--rex-session", "work");
  f.ok("--task", "issue-1", "--title", "Fix it", "--issue", issue(1), "--next-action", "Start");
  return f;
}

test("creates a private factory with defaults and a new task in initial", async (t) => {
  const f = await started(t);
  const data = await f.read();
  assert.equal(data.format, "factory/v1");
  assert.equal(data.id, "owner.repo-factory");
  assert.equal(data.rex_session, "work");
  assert.deepEqual(data.limits, { investigation: 3, implementation: 3 });
  assert.deepEqual(data.budget, { max_parallel_workers: 10 });
  assert.equal(data.tasks[0].state, "initial");
  assert.deepEqual(data.tasks[0].history.map((item: any) => item.state), ["initial"]);
  assert.equal((await stat(f.file)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(f.directory), ["owner.repo-factory-events.jsonl", "owner.repo-factory.json"]);
});

test("a relaunch drops the old session and summary, and keeps the planned result", async (t) => {
  await sessionState(t);
  const f = await started(t);
  const old = "11111111-1111-4111-8111-111111111111";
  const at = "2026-01-01T00:00:00Z";
  const worker = (extra: Record<string, unknown>) => JSON.stringify({ implementation: { status: "running", ...extra } });
  const record = async () => {
    const { launched_at, ...rest } = (await f.read()).tasks[0].workers.implementation;
    return rest;
  };
  f.ok("--task", "issue-1", "--state", "investigation", "--workers", worker({
    pane: "block:p1", window: "window:w1", session: old, result: "r1.json", summary: "old summary", summary_at: at,
  }));
  f.ok("--task", "issue-1", "--workers", worker({ pane: "block:p1" }));
  assert.equal((await record()).session, old);

  f.ok("--task", "issue-1", "--workers", worker({ pane: "block:p2", window: "window:w2" }));
  assert.deepEqual(await record(), { status: "running", pane: "block:p2", window: "window:w2", result: "r1.json" });

  const next = "22222222-2222-4222-8222-222222222222";
  f.ok("--task", "issue-1", "--workers", worker({ pane: "block:p3", session: next, summary: "new", summary_at: at }));
  assert.deepEqual(await record(), {
    status: "running", pane: "block:p3", window: "window:w2", result: "r1.json", session: next, summary: "new", summary_at: at,
  });
});

test("a worker write without a pane or window change keeps its session and summary", async (t) => {
  await sessionState(t);
  const f = await started(t);
  const session = "11111111-1111-4111-8111-111111111111";
  const at = "2026-01-01T00:00:00Z";
  f.ok("--task", "issue-1", "--workers", JSON.stringify({ implementation: {
    status: "running", pane: "block:p1", window: "window:w1", session, summary: "s", summary_at: at,
  } }));
  for (const patch of [{ status: "idle" }, { status: "running", pane: "block:p1" }, { pane: "block:p9" }]) {
    f.ok("--task", "issue-1", "--workers", JSON.stringify({ implementation: patch }));
    const worker = (await f.read()).tasks[0].workers.implementation;
    assert.equal(worker.session, session);
    assert.equal(worker.summary, "s");
  }
});

test("the shipped example is a valid factory", async () => {
  const { validate } = await import("./factory-data.ts");
  validate(example);
});

test("rankTasks matches identifying fields only and ranks id, then title, then other fields", async () => {
  const { rankTasks } = await import("./factory-data.ts");
  const ids = (query: string, limit?: number) => rankTasks(example.tasks, query, limit).map((task) => task.id);
  const at = (id: string, updated: string | null, last: string | null) => ({
    id,
    ...(updated && { updated_at: updated }),
    history: last ? [{ at: "2020-01-01T00:00:00Z" }, { at: last }] : [],
  }) as any;
  const recent = [
    at("b", "2026-01-02T00:00:00Z", "2026-01-09T00:00:00Z"),
    at("c", "2026-01-03T00:00:00Z", "2026-01-01T00:00:00Z"),
    at("a", "2026-01-02T00:00:00Z", null),
    at("old", null, "2026-01-01T12:00:00Z"),
    at("none", null, null),
  ];
  assert.deepEqual(rankTasks(recent, "").map((task) => task.id), ["c", "a", "b", "old", "none"]);
  assert.deepEqual(rankTasks(recent, "", 2).map((task) => task.id), ["c", "a"]);
  assert.deepEqual(recent.map((task) => task.id), ["b", "c", "a", "old", "none"]);
  assert.deepEqual(ids("issue-7"), ["issue-7"]);
  assert.deepEqual(ids("  ISSUE-7  "), ["issue-7"]);
  assert.deepEqual(ids("issue-3 typo"), ["issue-3"]);
  assert.deepEqual(ids("issue-3 retry"), []);
  assert.deepEqual(ids("blocked"), ["issue-5"]);
  assert.deepEqual(ids("pull/21"), ["issue-7"]);
  assert.deepEqual(ids("merged"), ["issue-3"]);

  const tasks = structuredClone(example.tasks.slice(0, 3));
  tasks[0].id = "other";
  tasks[0].title = "Mentions issue-9 in the title";
  tasks[1].id = "issue-9";
  tasks[2].id = "issue-90";
  tasks[2].title = "Another";
  assert.deepEqual(rankTasks(tasks, "issue-9").map((task) => task.id), ["issue-9", "issue-90", "other"]);

  const withHistory = structuredClone(example.tasks[0]);
  withHistory.history.push({ ...withHistory.history[0], note: "zebra-comment" });
  assert.deepEqual(rankTasks([withHistory], "zebra-comment"), []);
});

const withoutBudget = () => {
  const { budget, ...rest } = structuredClone(example);
  return rest;
};

test("compareFactories sorts by state group, then by name ignoring case, then by file", async () => {
  const { compareFactories } = await import("./factory-data.ts");
  const item = (file: string, project: string, status: string, open: number, resolved = 0) => ({
    file, project, status, task_count: open + resolved, counts: { resolved },
  }) as any;
  const items = [
    item("1.json", "zeta/done", "finished", 0, 3),
    item("2.json", "alpha/idle", "active", 0),
    item("3.json", "Beta/active", "active", 2),
    item("4.json", "beta/tie", "active", 1),
    item("5.json", "gamma/paused", "paused", 1),
    item("6.json", "alpha/blocked", "blocked", 4, 1),
    item("7.json", "alpha/closed", "active", 0, 2),
    item("8.json", "beta/active", "active", 1),
    item("9.json", "aaa/finished-open", "finished", 1),
    item("a.json", "delta/paused-empty", "paused", 0, 1),
  ];
  const order = (list: any[]) => list.sort(compareFactories).map((entry) => entry.file);
  const expected = ["3.json", "8.json", "4.json", "6.json", "5.json", "7.json", "2.json", "a.json", "9.json", "1.json"];
  assert.deepEqual(order([...items]), expected);
  assert.deepEqual(order([...items].reverse()), expected);
});

test("factorySection groups factories by run state", async () => {
  const { factorySection } = await import("./factory-data.ts");
  const section = (status: string, task_count: number, resolved: number) =>
    factorySection({ status, task_count, counts: { resolved } } as any);
  assert.equal(section("active", 3, 1), "active");
  assert.equal(section("paused", 3, 1), "active");
  assert.equal(section("active", 3, 3), "idle");
  assert.equal(section("active", 0, 0), "idle");
  assert.equal(section("finished", 3, 1), "finished");
});

test("fitProjectLabel shortens the owner first and cuts the repo from the start last", async () => {
  const { fitProjectLabel } = await import("./factory-data.ts");
  const fit = (label: string, width: number) => fitProjectLabel(label, width, (text: string) => text.length);
  const label = "github/copilot-agent-runtime";
  assert.equal(fit(label, 28), label);
  assert.equal(fit(label, 23), "g/copilot-agent-runtime");
  assert.equal(fit(label, 22), "copilot-agent-runtime");
  assert.equal(fit(label, 20), "…pilot-agent-runtime");
  assert.equal(fit(label, 14), "…agent-runtime");
  assert.equal(fit(label, 2), "…e");
  assert.equal(fit(label, 0), "…");
  assert.equal(fit("copilot", 5), "…ilot");
  assert.equal(fit("Unavailable: a/b.json", 5), "…json");
});

test("budget validation accepts valid values and an absent budget, and rejects everything else", async (t) => {
  const { validate } = await import("./factory-data.ts");
  validate(withoutBudget());
  for (const max_parallel_workers of [1, 10, 100]) validate({ ...example, budget: { max_parallel_workers } });
  for (const budget of [
    {}, { max_parallel_workers: 0 }, { max_parallel_workers: -1 }, { max_parallel_workers: 1.5 },
    { max_parallel_workers: "10" }, { max_parallel_workers: 101 }, { max_parallel_workers: 5, extra: 1 },
    null, 5, [],
  ]) {
    assert.throws(() => validate({ ...example, budget }), /budget/, JSON.stringify(budget));
  }
  const f = await fixture(t, withoutBudget());
  f.ok("--task", "issue-12", "--next-action", "Look again", "--expected-revision", "0");
  assert.equal("budget" in await f.read(), false, "Writing an old file must not add a budget.");
  for (const value of ['{"max_parallel_workers":0}', '{"max_parallel_workers":2.5}', '{"extra":1}', "5", "{bad"]) {
    const before = await readFile(f.file, "utf8");
    assert.equal(f.run("--budget", value).status, 1, value);
    assert.equal(await readFile(f.file, "utf8"), before);
  }
});

test("--budget sets the total, touches no task, and emits budget.updated", async (t) => {
  const f = await fixture(t, withoutBudget());
  const before = await f.read();
  f.ok("--budget", '{"max_parallel_workers":4}');
  let data = await f.read();
  assert.deepEqual(data.budget, { max_parallel_workers: 4 });
  assert.deepEqual(data.tasks, before.tasks);
  assert.deepEqual(data.limits, before.limits);
  f.ok("--budget", '{"max_parallel_workers":1}');
  assert.deepEqual((await f.read()).budget, { max_parallel_workers: 1 });
  const events = (await readFile(join(f.directory, "owner.repo-factory-events.jsonl"), "utf8"))
    .trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(events.map(({ type, task, source, data }) => [type, task, source, data.max_parallel_workers]),
    [["budget.updated", null, "coordinator", 4], ["budget.updated", null, "coordinator", 1]]);
});

test("--expected-budget rejects a stale budget and leaves the file untouched", async (t) => {
  const f = await fixture(t, withoutBudget());
  f.fails(/needs --budget/, "--expected-budget", "5");
  f.fails(/positive integer or none/, "--budget", '{"max_parallel_workers":3}', "--expected-budget", "abc");
  f.ok("--budget", '{"max_parallel_workers":3}', "--expected-budget", "none");
  const original = await readFile(f.file, "utf8");
  f.fails(/budget changed since it was read/, "--budget", '{"max_parallel_workers":5}', "--expected-budget", "none");
  f.fails(/budget changed since it was read/, "--budget", '{"max_parallel_workers":5}', "--expected-budget", "4");
  assert.equal(await readFile(f.file, "utf8"), original);
  f.ok("--budget", '{"max_parallel_workers":5}', "--expected-budget", "3");
  assert.deepEqual((await f.read()).budget, { max_parallel_workers: 5 });
});

test("an operator write needs the seen budget and can set nothing else", async (t) => {
  const f = await fixture(t, example);
  const original = await readFile(f.file, "utf8");
  const { update } = await import("./tasks.ts");
  const { ConflictError } = await import("./conflict.ts");
  const budget = '{"max_parallel_workers":2}';
  await assert.rejects(update(f.file, { budget }, { operator: true }), ConflictError);
  await assert.rejects(update(f.file, { budget, "expected-budget": "9" }, { operator: true }), ConflictError);
  await assert.rejects(update(f.file, { budget, "expected-budget": "10", "run-goal": "Other" }, { operator: true }),
    /can set only the budget/);
  assert.equal(await readFile(f.file, "utf8"), original);
  const data = await update(f.file, { budget, "expected-budget": "10" }, { operator: true });
  assert.deepEqual(data.budget, { max_parallel_workers: 2 });
  const events = (await readFile(join(f.directory, "owner.repo-factory-events.jsonl"), "utf8")).trim().split("\n");
  assert.equal(JSON.parse(events.at(-1)!).source, "dashboard");
});

test("lever validation accepts an absent lever and ceilings, and rejects everything else", async (t) => {
  const { validate } = await import("./factory-data.ts");
  validate(example);
  assert.equal("lever" in example, false, "Old files have no lever.");
  for (const lever of [{}, { spend: "high" }, { autonomy_cap: "L0" }, { spend: null, autonomy_cap: null },
    { spend: "standard", autonomy_cap: "L5" }]) {
    validate({ ...example, lever });
  }
  for (const lever of [
    { spend: "unlimited" }, { spend: "" }, { spend: 3 }, { autonomy_cap: "L6" }, { autonomy_cap: "l2" },
    { autonomy_level: "L4" }, { grants: [] }, { spend: "high", extra: 1 }, null, "high", [],
  ]) {
    assert.throws(() => validate({ ...example, lever }), /lever/, JSON.stringify(lever));
  }
  const f = await fixture(t, example);
  f.ok("--task", "issue-12", "--next-action", "Look again", "--expected-revision", "0");
  assert.equal("lever" in await f.read(), false, "Writing an old file must not add a lever.");
  for (const value of ['{"spend":"max2"}', '{"grants":[]}', "null", '"high"', "{bad"]) {
    const before = await readFile(f.file, "utf8");
    assert.equal(f.run("--lever", value).status, 1, value);
    assert.equal(await readFile(f.file, "utf8"), before);
  }
});

test("--lever merges ceilings, null clears one, and each write emits lever.updated", async (t) => {
  const f = await fixture(t, example);
  f.ok("--lever", '{"spend":"high"}');
  f.ok("--lever", '{"autonomy_cap":"L2"}');
  assert.deepEqual((await f.read()).lever, { spend: "high", autonomy_cap: "L2" });
  f.ok("--lever", '{"spend":null}');
  assert.deepEqual((await f.read()).lever, { spend: null, autonomy_cap: "L2" });
  const events = (await readFile(join(f.directory, "owner.repo-factory-events.jsonl"), "utf8"))
    .trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(events.map(({ type, task, source, data }) => [type, task, source, data]), [
    ["lever.updated", null, "coordinator", { spend: "high", autonomy_cap: null }],
    ["lever.updated", null, "coordinator", { spend: "high", autonomy_cap: "L2" }],
    ["lever.updated", null, "coordinator", { spend: null, autonomy_cap: "L2" }],
  ]);
});

test("--models and --efforts validate roles and values, null clears a role, and each write emits an event", async (t) => {
  const f = await fixture(t, example);
  const before = await readFile(f.file, "utf8");
  f.fails(/models key must be one of/, "--models", '{"search":"gpt-6.2-sol"}');
  f.fails(/models\.review must be a model name/, "--models", '{"review":"two words"}');
  f.fails(/models\.review must be a model name/, "--models", '{"review":""}');
  f.fails(/models\.review must be a model name/, "--models", '{"review":7}');
  f.fails(/models\.review must be a model name/, "--models", JSON.stringify({ review: "x".repeat(101) }));
  f.fails(/efforts key must be one of/, "--efforts", '{"search":"high"}');
  f.fails(/efforts\.review must be one of/, "--efforts", '{"review":"extreme"}');
  f.fails(/needs --models/, "--expected-models", "{}");
  f.fails(/models changed since it was read/, "--models", '{"review":"gpt-6.2-sol"}', "--expected-models", '{"review":null}');
  assert.equal(await readFile(f.file, "utf8"), before);
  f.ok("--models", JSON.stringify({ backlog: "x".repeat(100), review: null }), "--efforts", '{"improve":"xhigh","review":null}');
  const data = await f.read();
  assert.deepEqual(data.models, { implementation: "claude-sonnet-5.5", backlog: "x".repeat(100) });
  assert.deepEqual(data.efforts, { implementation: "medium", improve: "xhigh" });
  const events = (await readFile(join(f.directory, "owner.repo-factory-events.jsonl"), "utf8"))
    .trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(events.map(({ type, task, source, data }) => [type, task, source, data]), [
    ["models.updated", null, "coordinator", {
      investigation: null, implementation: "claude-sonnet-5.5", review: null, backlog: "x".repeat(100), improve: null,
    }],
    ["efforts.updated", null, "coordinator", {
      investigation: null, implementation: "medium", review: null, backlog: null, improve: "xhigh",
    }],
  ]);
});

test("--limits and --lever compare each changed key with the expected value", async (t) => {
  const f = await fixture(t, example);
  f.fails(/needs --limits/, "--expected-limits", "{}");
  f.fails(/needs --lever/, "--expected-lever", "{}");
  f.fails(/must include implementation/, "--limits", '{"implementation":2}', "--expected-limits", '{"investigation":3}');
  const original = await readFile(f.file, "utf8");
  f.fails(/limits changed since it was read/, "--limits", '{"implementation":2}', "--expected-limits", '{"implementation":4}');
  f.fails(/lever changed since it was read/, "--lever", '{"spend":"high"}', "--expected-lever", '{"spend":"max"}');
  assert.equal(await readFile(f.file, "utf8"), original);
  f.ok("--limits", '{"implementation":2}', "--expected-limits", '{"implementation":3,"investigation":9}');
  f.ok("--lever", '{"spend":"high"}', "--expected-lever", '{"spend":null}');
  const data = await f.read();
  assert.deepEqual(data.limits, { investigation: 3, implementation: 2 });
  assert.deepEqual(data.lever, { spend: "high" });
});

test("an operator write needs the seen limits and lever and keeps the 1 to 100 cap", async (t) => {
  const f = await fixture(t, example);
  const original = await readFile(f.file, "utf8");
  const { update } = await import("./tasks.ts");
  const { ConflictError } = await import("./conflict.ts");
  const limits = '{"implementation":2}';
  const lever = '{"autonomy_cap":"L1"}';
  await assert.rejects(update(f.file, { limits }, { operator: true }), ConflictError);
  await assert.rejects(update(f.file, { lever }, { operator: true }), ConflictError);
  await assert.rejects(update(f.file, { limits, "expected-limits": '{"implementation":9}' }, { operator: true }), ConflictError);
  for (const bad of ['{"implementation":0}', '{"implementation":101}', '{"implementation":1.5}']) {
    await assert.rejects(update(f.file, { limits: bad, "expected-limits": '{"implementation":3}' }, { operator: true }),
      /from 1 to 100/, bad);
  }
  await assert.rejects(update(f.file, { limits, "expected-limits": '{"implementation":3}', rules: "[]" }, { operator: true }),
    /can set only the budget, the limits, the Lever ceilings, the models, or the efforts/);
  assert.equal(await readFile(f.file, "utf8"), original);
  const data = await update(f.file, {
    limits, "expected-limits": '{"implementation":3}', lever, "expected-lever": '{"autonomy_cap":null}',
  }, { operator: true });
  assert.deepEqual(data.limits, { investigation: 3, implementation: 2 });
  assert.deepEqual(data.lever, { autonomy_cap: "L1" });
  const events = (await readFile(join(f.directory, "owner.repo-factory-events.jsonl"), "utf8"))
    .trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(events.map(({ type, source }) => [type, source]),
    [["limits.updated", "dashboard"], ["lever.updated", "dashboard"]]);
  f.ok("--limits", '{"implementation":250}');
  assert.equal((await f.read()).limits.implementation, 250, "The CLI and old files keep their larger values.");
});

test("a new task needs --issue; null is accepted only on purpose", async (t) => {
  const f = await started(t);
  f.fails(/needs --issue/, "--task", "issue-2", "--title", "x", "--next-action", "y");
  f.ok("--task", "issue-2", "--title", "x", "--next-action", "y", "--issue", "null");
});

test("a task without an issue moves through every state and merges without a pr", async (t) => {
  const f = await started(t);
  f.ok("--task", "favicon", "--title", "Add a favicon", "--issue", "null", "--next-action", "Start");
  f.ok("--task", "favicon", "--state", "investigation");
  f.ok("--task", "favicon", "--state", "implementation");
  f.ok("--task", "favicon", "--state", "review", "--head", sha("a"));
  const merge = {
    authorized_by: "owner", source: "lever", evidence: "may_merge allowed at L4",
    authorized_at: "2026-05-01T12:00:00Z", head: sha("a"),
  };
  f.ok("--task", "favicon", "--merge", JSON.stringify(merge));
  f.ok("--task", "favicon", "--state", "resolved", "--resolution", "merged",
    "--details", JSON.stringify({ merge_commit: sha("b") }));
  const task = (await f.read()).tasks.find((item: any) => item.id === "favicon");
  assert.deepEqual(task.history.map((item: any) => item.state),
    ["initial", "investigation", "implementation", "review", "resolved"]);
  assert.equal(task.pr, null);
  assert.equal(task.details.merge_commit, sha("b"));
  f.fails(/needs a pr/, "--task", "issue-1", "--head", sha("c"),
    "--merge", JSON.stringify({ ...merge, head: sha("c") }));
});

test("moves follow the flow and each move adds history", async (t) => {
  const f = await started(t);
  f.fails(/cannot move from initial to review/, "--task", "issue-1", "--state", "review");
  f.fails(/cannot move from initial to review/, "--task", "issue-1", "--state", "review", "--pr", "null");
  f.ok("--task", "issue-1", "--state", "investigation", "--note", "go");
  f.ok("--task", "issue-1", "--state", "implementation");
  f.fails(/needs a pr/, "--task", "issue-1", "--state", "review");
  f.ok("--task", "issue-1", "--state", "review", "--pr", pull(2), "--head", sha("a"));
  f.ok("--task", "issue-1", "--state", "implementation", "--note", "findings");
  f.ok("--task", "issue-1", "--state", "review");
  const task = (await f.read()).tasks[0];
  assert.deepEqual(task.history.map((item: any) => item.state),
    ["initial", "investigation", "implementation", "review", "implementation", "review"]);
  assert.equal(task.history[1].note, "go");
  const { cyclesOf, entered } = await import("./factory-data.ts");
  assert.equal(cyclesOf(task), 1);
  assert.equal(entered(task), task.history.at(-1).at);
});

test("a task with a PR can skip initial: created in review, or moved from initial", async (t) => {
  const f = await started(t);
  f.fails(/only with --pr/, "--task", "pr-5", "--title", "Review it", "--issue", issue(5),
    "--next-action", "Review", "--state", "review");
  f.fails(/only with --pr/, "--task", "pr-5", "--title", "Review it", "--issue", issue(5),
    "--next-action", "Review", "--state", "review", "--pr", "null");
  f.fails(/starts in the initial state/, "--task", "pr-5", "--title", "Review it", "--issue", issue(5),
    "--next-action", "Review", "--state", "implementation", "--pr", pull(5));
  f.ok("--task", "pr-5", "--title", "Review it", "--issue", issue(5), "--next-action", "Review",
    "--state", "review", "--pr", pull(5), "--head", sha("a"));
  const created = (await f.read()).tasks.find((item: any) => item.id === "pr-5");
  assert.equal(created.state, "review");
  assert.equal(created.pr, pull(5));
  assert.deepEqual(created.history.map((item: any) => item.state), ["review"]);

  f.ok("--task", "pr-6", "--title", "Review too", "--issue", "null", "--next-action", "Review", "--pr", pull(6));
  f.ok("--task", "pr-6", "--state", "review", "--note", "User gave the PR for review");
  const moved = (await f.read()).tasks.find((item: any) => item.id === "pr-6");
  assert.deepEqual(moved.history.map((item: any) => item.state), ["initial", "review"]);

  f.ok("--task", "pr-7", "--title", "And this", "--issue", issue(7), "--next-action", "Review");
  f.ok("--task", "pr-7", "--state", "review", "--pr", pull(7));
  assert.equal((await f.read()).tasks.find((item: any) => item.id === "pr-7").state, "review");
  f.ok("--task", "issue-1", "--state", "investigation");
  f.fails(/cannot move from investigation to review/, "--task", "issue-1", "--state", "review",
    "--pr", pull(8));
});

test("a rejected move leaves the file unchanged", async (t) => {
  const f = await started(t);
  const before = await readFile(f.file, "utf8");
  f.fails(/cannot move/, "--task", "issue-1", "--state", "review");
  assert.equal(await readFile(f.file, "utf8"), before);
  assert.deepEqual(await readdir(f.directory), ["owner.repo-factory-events.jsonl", "owner.repo-factory.json"]);
});

test("a write lock whose owner died is replaced; a live or fresh unowned lock refuses", async (t) => {
  const f = await started(t);
  const lock = `${f.file}.write.lock`;
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  await writeFile(lock, `${dead}\n`);
  f.ok("--task", "issue-1", "--next-action", "after stale lock");
  assert.equal((await f.read()).tasks[0].next_action, "after stale lock");
  await assert.rejects(stat(lock), { code: "ENOENT" });

  await writeFile(lock, `${process.pid}\n`);
  f.fails(new RegExp(`locked by pid ${process.pid}\\b`), "--task", "issue-1", "--next-action", "refused");
  await writeFile(lock, "");
  f.fails(/Factory write is locked\./, "--task", "issue-1", "--next-action", "refused");
  assert.equal((await f.read()).tasks[0].next_action, "after stale lock");

  const old = new Date(Date.now() - 11 * 60 * 1000);
  await utimes(lock, old, old);
  f.ok("--task", "issue-1", "--next-action", "after old lock");
  await assert.rejects(stat(lock), { code: "ENOENT" });
});

test("blocked needs a reason that is cleared on leaving; resolved needs an outcome", async (t) => {
  const f = await started(t);
  f.fails(/needs --blocker/, "--task", "issue-1", "--state", "blocked");
  f.ok("--task", "issue-1", "--state", "blocked", "--blocker", "Need a decision");
  const blocked = (await f.read()).tasks[0];
  assert.equal(blocked.blocker.from, "initial");
  assert.equal(blocked.blocker.reason, "Need a decision");
  f.ok("--task", "issue-1", "--state", "investigation");
  assert.equal((await f.read()).tasks[0].blocker, null);
  f.fails(/needs --resolution/, "--task", "issue-1", "--state", "resolved");
  f.ok("--task", "issue-1", "--state", "resolved", "--resolution", "duplicate", "--note", "Same as 9");
  const resolved = (await f.read()).tasks[0];
  assert.equal(resolved.resolution.outcome, "duplicate");
  assert.equal(resolved.resolution.note, "Same as 9");
});

test("a blocker may carry validated options; plain text and old blockers stay valid", async (t) => {
  const f = await started(t);
  const options = [{ label: "Use token A", state: "implementation", recommended: true }, { label: "Cancel it" }];
  f.ok("--task", "issue-1", "--state", "blocked", "--blocker", JSON.stringify({ reason: "Pick one", options }));
  let blocker = (await f.read()).tasks[0].blocker;
  assert.deepEqual({ ...blocker, since: undefined }, { from: "initial", reason: "Pick one", since: undefined, options });
  f.ok("--task", "issue-1", "--blocker", "Plain reason now");
  blocker = (await f.read()).tasks[0].blocker;
  assert.equal(blocker.reason, "Plain reason now");
  assert.equal(blocker.options, undefined, "Editing with plain text replaces the options.");
  f.ok("--task", "issue-1", "--blocker", JSON.stringify({ reason: "Again", options }));
  f.ok("--task", "issue-1", "--state", "investigation");
  assert.equal((await f.read()).tasks[0].blocker, null);

  const before = await readFile(f.file, "utf8");
  const bad = (reason: RegExp, blockerValue: unknown) => {
    f.fails(reason, "--task", "issue-1", "--state", "blocked", "--blocker", JSON.stringify(blockerValue));
  };
  bad(/reason must be a non-empty string/, { options });
  bad(/unknown keys/, { reason: "R", extra: 1 });
  bad(/1 to 8 options/, { reason: "R", options: [] });
  bad(/1 to 8 options/, { reason: "R", options: Array.from({ length: 9 }, (_, i) => ({ label: `L${i}` })) });
  bad(/label must be a non-empty string/, { reason: "R", options: [{ label: " " }] });
  bad(/at most 300 characters/, { reason: "R", options: [{ label: "x".repeat(301) }] });
  bad(/state must be one of/, { reason: "R", options: [{ label: "A", state: "blocked" }] });
  bad(/recommended must be a boolean/, { reason: "R", options: [{ label: "A", recommended: "yes" }] });
  bad(/at most one recommended/, { reason: "R", options: [{ label: "A", recommended: true }, { label: "B", recommended: true }] });
  assert.equal(await readFile(f.file, "utf8"), before, "Invalid options must not change the file.");
  f.ok("--task", "issue-1", "--state", "blocked", "--blocker", JSON.stringify({
    reason: "Pick one",
    options: [{ label: "Use token A (Recommended)", recommended: true }, { label: "Cancel [recommended]" }],
  }));
  assert.deepEqual((await f.read()).tasks[0].blocker.options.map((option: any) => option.label), ["Use token A", "Cancel"]);
  bad(/label must be a non-empty string/, { reason: "R", options: [{ label: "(recommended)" }] });
  f.ok("--task", "issue-1", "--state", "blocked", "--blocker", "{not json");
  assert.equal((await f.read()).tasks[0].blocker.reason, "{not json");
});

test("a blocker may carry a validated class and owner; old blockers stay valid", async (t) => {
  const f = await started(t);
  f.ok("--task", "issue-1", "--state", "blocked", "--blocker",
    JSON.stringify({ reason: "Need a token", class: "outside-action", owner: "alice-b" }));
  let blocker = (await f.read()).tasks[0].blocker;
  assert.equal(blocker.class, "outside-action");
  assert.equal(blocker.owner, "alice-b");
  f.ok("--task", "issue-1", "--blocker", JSON.stringify({ reason: "Pick", class: "user-decision", owner: "operator" }));
  blocker = (await f.read()).tasks[0].blocker;
  assert.deepEqual([blocker.class, blocker.owner], ["user-decision", "operator"]);
  f.ok("--task", "issue-1", "--blocker", "Plain again");
  blocker = (await f.read()).tasks[0].blocker;
  assert.equal(blocker.class, undefined, "Editing with plain text clears the class.");
  assert.equal(blocker.owner, undefined);

  const before = await readFile(f.file, "utf8");
  const bad = (reason: RegExp, blockerValue: unknown) => {
    f.fails(reason, "--task", "issue-1", "--blocker", JSON.stringify(blockerValue));
  };
  bad(/class must be one of: user-decision, outside-action, external-wait, ci-infra, approval/, { reason: "R", class: "soon" });
  bad(/owner must be a GitHub login or operator/, { reason: "R", owner: "not a login" });
  bad(/owner must be a GitHub login or operator/, { reason: "R", owner: "" });
  assert.equal(await readFile(f.file, "utf8"), before, "An invalid class or owner must not change the file.");

  const { validate } = await import("./factory-data.ts");
  const data = structuredClone(example);
  validate(data);
  const task = data.tasks.find((item: any) => item.state === "blocked");
  task.blocker.class = "whenever";
  assert.throws(() => validate(data), /blocker\.class must be one of/);
  task.blocker.class = "ci-infra";
  task.blocker.owner = "bad owner";
  assert.throws(() => validate(data), /blocker\.owner must be a GitHub login or operator/);
});

test("a task can be reopened unless it was merged", async (t) => {
  const f = await started(t);
  f.ok("--task", "issue-1", "--state", "resolved", "--resolution", "completed");
  f.ok("--task", "issue-1", "--state", "initial");
  const reopened = (await f.read()).tasks[0];
  assert.equal(reopened.resolution, null);
  f.ok("--task", "issue-1", "--state", "resolved", "--resolution", "merged");
  f.fails(/was merged/, "--task", "issue-1", "--state", "initial");
});

test("revisions reject stale writes even when timestamps are identical", async (t) => {
  const f = await started(t);
  const before = (await f.read()).tasks[0];
  f.ok("--task", "issue-1", "--expected-revision", String(before.revision),
    "--task-updated-at", before.updated_at, "--next-action", "New direction");
  const changed = await readFile(f.file, "utf8");
  f.fails(/changed since it was read/, "--task", "issue-1", "--expected-revision", String(before.revision),
    "--next-action", "Stale direction");
  assert.equal(await readFile(f.file, "utf8"), changed);
  f.fails(/non-negative safe integer/, "--task", "issue-1", "--expected-revision=-1");
});

test("--expected-revision on a new task is a usage error, not a conflict", async (t) => {
  const f = await started(t);
  const before = await readFile(f.file, "utf8");
  f.fails(/applies only to existing tasks/, "--task", "issue-2", "--title", "Other", "--issue", issue(2),
    "--next-action", "Start", "--expected-revision", "0");
  assert.equal(await readFile(f.file, "utf8"), before);
});

test("dashboard directions must be acknowledged and old worker generations stay fenced", async (t) => {
  const f = await fixture(t, example);
  const { update } = await import("./tasks.ts");
  const task = async () => (await f.read()).tasks.find((item: any) => item.id === "issue-7");
  const data = await update(f.file, {
    task: "issue-7", state: "implementation", note: "Check the edge case again", "expected-revision": "0",
  }, { operator: true });
  const first = data.tasks.find((item: any) => item.id === "issue-7") as any;
  f.fails(/needs --expected-revision/, "--task", first.id, "--state", "review");
  f.fails(/feedback is pending/, "--task", first.id, "--expected-revision", "1",
    "--feedback-id", first.feedback.id, "--state", "review");
  f.fails(/only with --task/, "--task", first.id, "--expected-revision", "1",
    "--ack-feedback", first.feedback.id, "--state", "review");
  f.ok("--task", first.id, "--expected-revision", "1", "--ack-feedback", first.feedback.id);
  f.ok("--task", first.id, "--expected-revision", "2", "--feedback-id", first.feedback.id,
    "--state", "review");
  await update(f.file, {
    task: first.id, state: "initial", note: "Start over with the new context", "expected-revision": "3",
  }, { operator: true });
  const second = await task();
  assert.equal(second.feedback.acknowledged_id, first.feedback.id);
  assert.notEqual(second.feedback.id, first.feedback.id);
  const saved = await readFile(f.file, "utf8");
  f.fails(/feedback changed/, "--task", first.id, "--expected-revision", "4", "--ack-feedback", first.feedback.id);
  assert.equal(await readFile(f.file, "utf8"), saved);
  f.ok("--task", first.id, "--expected-revision", "4", "--ack-feedback", second.feedback.id);
  for (const flags of [[], ["--feedback-id", first.feedback.id]]) {
    f.fails(/feedback ID is stale or missing/, "--task", first.id, "--expected-revision", "5",
      "--state", "investigation", ...flags);
  }
  f.ok("--task", first.id, "--expected-revision", "5", "--feedback-id", second.feedback.id,
    "--state", "investigation");
  const final = await task();
  assert.deepEqual(final.history.filter((item: any) => item.source === "dashboard").map((item: any) => item.note),
    ["Check the edge case again", "Start over with the new context"]);
  assert.deepEqual(final.workers, first.workers);
});

test("operator moves do not broaden worker transitions or bypass prerequisites", async () => {
  const { checkTransition, operatorStates } = await import("./factory-data.ts");
  const review = example.tasks.find((item: any) => item.state === "review");
  assert.deepEqual(operatorStates(review), ["initial", "investigation", "implementation", "resolved"]);
  assert.throws(() => checkTransition(review, "initial"), /cannot move/);
  checkTransition(review, "initial", true);
  const blocked = example.tasks.find((item: any) => item.state === "blocked");
  assert.deepEqual(operatorStates(blocked), ["initial", "investigation", "implementation", "resolved"]);
  assert.deepEqual(operatorStates({ ...blocked, issue: null }),
    ["initial", "investigation", "implementation", "review", "resolved"]);
  assert.deepEqual(operatorStates({ ...blocked, pr: pull(99) }),
    ["initial", "investigation", "implementation", "review", "resolved"]);
  assert.deepEqual(operatorStates(example.tasks.find((item: any) => item.state === "resolved")), []);
});

test("the Unblock popup preselects the blocked-from state and fills option text verbatim", async () => {
  const { unblockState, unblockChoice, validate } = await import("./factory-data.ts");
  const blocked = example.tasks.find((item: any) => item.state === "blocked");
  assert.deepEqual(blocked.blocker.options.map((option: any) => option.label),
    ["Add the docs token to the CI secrets", "Skip the docs build in CI"]);
  assert.equal(unblockState(blocked), "investigation");
  const review = { ...blocked, blocker: { ...blocked.blocker, from: "review" } };
  assert.equal(unblockState(review), "initial", "review needs a PR on an issue task, so fall back to the first state");
  assert.equal(unblockState({ ...review, issue: null }), "review");
  const [recommended, plain] = blocked.blocker.options;
  assert.deepEqual(unblockChoice(blocked, recommended), { state: "implementation", comment: recommended.label });
  assert.deepEqual(unblockChoice(blocked, plain), { state: "investigation", comment: plain.label });
  assert.equal(unblockChoice(blocked, { label: "Add the token (Recommended)" }).comment, "Add the token",
    "a typed recommended suffix is never copied into the comment");
  assert.equal(unblockChoice(review, { label: "Go to review", state: "review" }).state, "initial",
    "a state that the task cannot move to is ignored");
  const old = structuredClone(example);
  delete old.tasks.find((item: any) => item.state === "blocked").blocker.options;
  validate(old);
});

test("a new head clears the merge authorization and a stale one is rejected", async (t) => {
  const f = await started(t);
  f.ok("--task", "issue-1", "--state", "investigation");
  f.ok("--task", "issue-1", "--state", "implementation");
  f.ok("--task", "issue-1", "--state", "review", "--pr", pull(2), "--head", sha("a"));
  const merge = {
    authorized_by: "owner", source: "comment", evidence: `${pull(2)}#issuecomment-1`,
    authorized_at: "2026-05-01T12:00:00Z", head: sha("a"),
  };
  f.fails(/not the current head/, "--task", "issue-1", "--merge", JSON.stringify({ ...merge, head: sha("b") }));
  f.ok("--task", "issue-1", "--merge", JSON.stringify(merge));
  assert.equal((await f.read()).tasks[0].merge.head, sha("a"));
  f.ok("--task", "issue-1", "--head", sha("b"));
  assert.equal((await f.read()).tasks[0].merge, null);
  f.fails(/merge.source/, "--task", "issue-1", "--merge", JSON.stringify({ ...merge, head: sha("b"), source: "worker-session" }));
});

test("investigation is one-shot and read-only", async (t) => {
  const f = await started(t);
  const worktree = JSON.stringify({ path: "/tmp/wt", created_by_run: true });
  f.ok("--task", "issue-1", "--state", "investigation");
  f.fails(/one-shot and read-only/, "--task", "issue-1", "--workers",
    JSON.stringify({ investigation: { status: "unknown", mode: "continuous" } }));
  f.fails(/one-shot and read-only/, "--task", "issue-1", "--workers",
    JSON.stringify({ investigation: { status: "unknown", worktree: "/tmp/wt" } }));
  f.fails(/no worktree/, "--task", "issue-1", "--worktree", worktree);
  f.ok("--task", "issue-1", "--workers",
    JSON.stringify({ investigation: { status: "unknown", mode: "one-shot" } }));
  f.ok("--task", "issue-1", "--state", "implementation", "--worktree", worktree,
    "--workers", JSON.stringify({ implementation: { status: "unknown", mode: "continuous" } }));
});

test("workers merge by role and a null role clears it", async (t) => {
  const f = await started(t);
  f.ok("--task", "issue-1", "--workers", JSON.stringify({ investigation: { status: "running", pane: "p1" } }));
  f.ok("--task", "issue-1", "--workers", JSON.stringify({ investigation: { status: "closed" }, implementation: { status: "running" } }));
  const { workers } = (await f.read()).tasks[0];
  assert.equal(workers.investigation.status, "closed");
  assert.equal(workers.investigation.pane, "p1");
  f.ok("--task", "issue-1", "--workers", JSON.stringify({ investigation: null }));
  assert.equal((await f.read()).tasks[0].workers.investigation, null);
  f.fails(/status must be one of/, "--task", "issue-1", "--workers", JSON.stringify({ review: { status: "sleeping" } }));
});

test("Lever merge decisions are head-bound while standing grants survive a new head", async (t) => {
  const f = await started(t);
  const lever = {
    effective_level: "L4",
    grants: [{
      grant: "Merge this project's PRs when green.",
      who: "owner", source: "operator", scope: "owner/repo", level: "L4",
      granted_at: "2026-05-01T12:00:00Z", expires: "end of run",
    }],
  };
  const merge = {
    authorized_by: "owner", source: "lever", evidence: "details.lever.grants[0]; may_merge allowed at L4",
    authorized_at: "2026-05-01T12:00:00Z", head: sha("a"),
  };
  f.ok("--task", "issue-1", "--pr", pull(2), "--head", sha("a"),
    "--details", JSON.stringify({ lever }), "--merge", JSON.stringify(merge));
  assert.deepEqual((await f.read()).tasks[0].merge, merge);
  f.ok("--task", "issue-1", "--head", sha("b"));
  const task = (await f.read()).tasks[0];
  assert.equal(task.merge, null);
  assert.deepEqual(task.details.lever, lever);
  f.fails(/not the current head/, "--task", "issue-1", "--merge", JSON.stringify(merge));
  assert.deepEqual((await f.read()).tasks[0], task);
});

test("one issue or PR belongs to one task", async (t) => {
  const f = await started(t);
  f.fails(/Duplicate issue URL/, "--task", "issue-2", "--title", "x", "--next-action", "y", "--issue", issue(1));
});

test("issue and PR identity ignores query and fragment without changing evidence links", async (t) => {
  const f = await started(t);
  const evidence = `${issue(1)}#issuecomment-123`;
  f.fails(/Duplicate issue URL/, "--task", "issue-2", "--title", "x", "--next-action", "y",
    "--issue", evidence);
  f.ok("--task", "issue-2", "--title", "x", "--next-action", "y", "--issue", issue(2), "--pr", pull(99),
    "--links", JSON.stringify([evidence]));
  f.fails(/Duplicate pr URL/, "--task", "issue-3", "--title", "x", "--next-action", "y",
    "--issue", issue(3), "--pr", `${pull(99)}?diff=split`);
  assert.deepEqual((await f.read()).tasks.find((task: any) => task.id === "issue-2").links, [evidence]);
});

const archiveFile = (f: { directory: string }, day: string) => join(f.directory, "owner.repo-factory-archive", `${day}.json`);

async function withArchived(t: TestContext) {
  const f = await started(t);
  const old = "2020-01-01T00:00:00Z";
  f.ok("--task", "old", "--title", "Old", "--issue", issue(7), "--pr", pull(70), "--next-action", "none", "--task-updated-at", old);
  f.ok("--task", "old", "--state", "resolved", "--resolution", "completed", "--task-updated-at", old);
  f.ok("--task", "issue-3", "--title", "New", "--issue", issue(3), "--next-action", "go");
  return f;
}

test("adding a task archives resolved tasks older than seven days by day", async (t) => {
  const f = await withArchived(t);
  assert.deepEqual((await f.read()).tasks.map((task: any) => task.id), ["issue-1", "issue-3"]);
  const day = JSON.parse(await readFile(archiveFile(f, "2020-01-01"), "utf8"));
  assert.deepEqual([day.format, day.project, day.day], ["factory-archive/v1", "owner/repo", "2020-01-01"]);
  assert.deepEqual(day.tasks.map((task: any) => task.id), ["old"]);
  assert.equal((await stat(archiveFile(f, "2020-01-01"))).mode & 0o777, 0o600);
});

test("saving an archived task twice keeps one copy", async (t) => {
  const f = await withArchived(t);
  const { archiveDirectory, readArchive, saveArchive } = await import("./archive.ts");
  const directory = archiveDirectory(f.file);
  const [{ tasks }] = await readArchive(directory, "owner/repo");
  await saveArchive(directory, "owner/repo", tasks);
  const days = await readArchive(directory, "owner/repo");
  assert.deepEqual(days.map((day) => day.tasks.map((task: any) => task.id)), [["old"]]);
});

test("a new task that matches archived work is refused until the user decides", async (t) => {
  const f = await withArchived(t);
  const before = await readFile(f.file, "utf8");
  const archived = /matches archived work[\s\S]*old "Old" \(completed, archived 2020-01-01, revision \d+\)[\s\S]*--restore/;
  f.fails(archived, "--task", "old", "--title", "Again", "--issue", issue(90), "--next-action", "x");
  f.fails(archived, "--task", "other", "--title", "Same issue", "--issue", issue(7), "--next-action", "x");
  f.fails(archived, "--task", "other", "--title", "Issue variant", "--issue", `${issue(7)}#issuecomment-123`, "--next-action", "x");
  f.fails(archived, "--task", "other", "--title", "Same PR", "--issue", issue(91), "--pr", pull(70), "--next-action", "x");
  f.fails(archived, "--task", "other", "--title", "PR variant", "--issue", issue(91), "--pr", `${pull(70)}?diff=split`, "--next-action", "x");
  assert.equal(await readFile(f.file, "utf8"), before);
  f.ok("--task", "linked", "--title", "Only linked", "--issue", issue(92), "--next-action", "x", "--links", JSON.stringify([issue(7)]));
});

test("restore brings an archived task back to initial and removes its archive copy", async (t) => {
  const f = await withArchived(t);
  f.fails(/needs --task ID, --state initial, and --note WHY/, "--task", "old", "--restore", "--state", "initial");
  f.fails(/not in the archive/, "--task", "nope", "--restore", "--state", "initial", "--note", "x");
  f.fails(/is live/, "--task", "issue-1", "--restore", "--state", "initial", "--note", "x");
  const archived = JSON.parse(await readFile(archiveFile(f, "2020-01-01"), "utf8")).tasks[0];
  f.fails(/changed since it was read/, "--task", "old", "--restore", "--state", "initial", "--note", "x",
    "--expected-revision", String(archived.revision + 1));
  f.ok("--task", "old", "--restore", "--state", "initial", "--note", "User wants it again",
    "--expected-revision", String(archived.revision));
  const task = (await f.read()).tasks.find((item: any) => item.id === "old");
  assert.equal(task.state, "initial");
  assert.equal(task.resolution, null);
  assert.equal(task.revision, archived.revision + 1);
  assert.equal(task.history.at(-1).note, "User wants it again");
  await assert.rejects(stat(archiveFile(f, "2020-01-01")), { code: "ENOENT" });
});

test("a merged archived task is not restored", async (t) => {
  const f = await fixture(t, {
    ...example,
    tasks: example.tasks.map((task: any) => task.id === "issue-3" ? { ...task, updated_at: "2020-01-01T00:00:00Z" } : task),
  });
  f.ok("--task", "issue-20", "--title", "Next", "--issue", issue(20), "--next-action", "go");
  f.fails(/Do not reopen it/, "--task", "again", "--title", "Again", "--issue", issue(3), "--next-action", "x");
  f.fails(/was merged/, "--task", "issue-3", "--restore", "--state", "initial", "--note", "x");
  assert.equal(JSON.parse(await readFile(archiveFile(f, "2020-01-01"), "utf8")).tasks[0].id, "issue-3");
  assert.equal((await f.read()).tasks.some((task: any) => task.id === "issue-3"), false);
});

test("archive write failures never lose a task or half-apply a restore", async (t) => {
  if (process.getuid?.() === 0) return t.skip("File permissions do not block root.");
  const f = await started(t);
  const old = "2020-01-01T00:00:00Z";
  f.ok("--task", "old", "--title", "Old", "--issue", issue(7), "--next-action", "none", "--task-updated-at", old);
  f.ok("--task", "old", "--state", "resolved", "--resolution", "completed", "--task-updated-at", old);
  const directory = join(f.directory, "owner.repo-factory-archive");
  await mkdir(directory, { mode: 0o700 });
  try {
    await chmod(directory, 0o500);
    const before = await readFile(f.file, "utf8");
    f.fails(/EACCES/, "--task", "issue-3", "--title", "New", "--issue", issue(3), "--next-action", "go");
    assert.equal(await readFile(f.file, "utf8"), before);
    assert.deepEqual((await readdir(f.directory)).sort(), ["owner.repo-factory-archive", "owner.repo-factory-events.jsonl", "owner.repo-factory.json"]);

    await chmod(directory, 0o700);
    f.ok("--task", "issue-3", "--title", "New", "--issue", issue(3), "--next-action", "go");
    await chmod(directory, 0o500);
    f.fails(/restored, but its archive copy was not removed/, "--task", "old", "--restore", "--state", "initial", "--note", "again");
    assert.equal((await f.read()).tasks.find((task: any) => task.id === "old").state, "initial");
  } finally {
    await chmod(directory, 0o700);
  }
});

test("pending dashboard resolution comments survive pruning until acknowledged", async (t) => {
  const f = await started(t);
  const { update } = await import("./tasks.ts");
  const old = "2020-01-01T00:00:00Z";
  const before = (await f.read()).tasks[0];
  await update(f.file, {
    task: before.id, state: "resolved", resolution: "completed", note: "Handled outside the factory.",
    "expected-revision": String(before.revision), "task-updated-at": old,
  }, { operator: true });
  f.ok("--task", "issue-2", "--title", "Next", "--issue", issue(2), "--next-action", "go");
  const pending = (await f.read()).tasks.find((task: any) => task.id === before.id);
  assert.ok(pending, "An unread operator comment must not be pruned.");
  assert.equal(pending.history.at(-1).note, "Handled outside the factory.");
  f.ok("--task", pending.id, "--expected-revision", String(pending.revision), "--ack-feedback", pending.feedback.id);
  f.ok("--task", pending.id, "--expected-revision", String(pending.revision + 1),
    "--feedback-id", pending.feedback.id, "--task-updated-at", old);
  f.ok("--task", "issue-3", "--title", "More", "--issue", issue(3), "--next-action", "go");
  assert.deepEqual((await f.read()).tasks.map((task: any) => task.id), ["issue-2", "issue-3"]);
});

test("usage errors exit 2 and malformed JSON flags exit 1", async (t) => {
  const f = await started(t);
  assert.equal(f.run("--title", "x").status, 2);
  assert.equal(f.run().status, 2);
  f.fails(/Unexpected token|JSON/, "--task", "issue-1", "--links", "{");
});

const search = { id: "bugs", description: "Open bugs.", kind: "search", query: "is:issue is:open label:bug",
  every: "30m", enabled: true, last_run_at: null };

test("rules need a known kind, a query for search, and a valid interval", async (t) => {
  const f = await started(t);
  const rules = (rule: Record<string, unknown>) => ["--rules", JSON.stringify([{ ...search, ...rule }])];
  f.fails(/Rule bugs query/, ...rules({ query: null }));
  f.fails(/Rule bugs kind/, ...rules({ kind: "other" }));
  for (const every of ["", "30 minutes", "0m", "5", "5s", "10000m", "1.5h", " 5m"]) {
    f.fails(/every must look like/, ...rules({ every }));
  }
  f.fails(/Rule bugs worker\.status/, ...rules({ worker: { status: "gone" } }));
  f.ok("--rules", JSON.stringify([{ id: "old", description: "Legacy.", query: null, enabled: true, last_run_at: null }]));
  f.ok(...rules({ worker: { status: "closed", mode: "one-shot", result: "owner.repo-bugs-result.json" } }));
  assert.equal((await f.read()).rules[0].every, "30m");
});

test("--rule stamps the run time and records or clears the rule worker", async (t) => {
  const f = await started(t);
  f.ok("--rules", JSON.stringify([search, { ...search, id: "other" }]));
  const before = await f.read();
  f.fails(/need --rule ID/, "--ran");
  f.fails(/need --rule ID/, "--rule-worker", "null");
  f.fails(/needs --ran or --rule-worker/, "--rule", "bugs");
  f.fails(/Unknown rule: nope/, "--rule", "nope", "--ran");
  f.fails(/Rule bugs worker\.status/, "--rule", "bugs", "--rule-worker", '{"status":"gone"}');
  assert.deepEqual(await f.read(), before, "A refused write must not change the factory.");

  f.ok("--rule", "bugs", "--ran", "--updated-at", "2026-05-01T12:00:00Z");
  let data = await f.read();
  assert.equal(data.updated_at, "2026-05-01T12:00:00Z");
  assert.deepEqual(data.rules.map((rule: any) => rule.last_run_at), ["2026-05-01T12:00:00Z", null]);

  const worker = { status: "running", mode: "one-shot", session: "7f4c2a90-1d3e-4b5a-9c8d-2e6f0a1b3c4d" };
  f.ok("--rule", "bugs", "--rule-worker", JSON.stringify(worker));
  data = await f.read();
  assert.deepEqual(data.rules[0].worker, worker);
  assert.equal(data.rules[0].last_run_at, "2026-05-01T12:00:00Z", "A worker update must keep the run time.");
  assert.equal(data.rules[1].worker, undefined);
  f.ok("--rule", "bugs", "--rule-worker", "null");
  assert.equal((await f.read()).rules[0].worker, null);
});

test("--ignored replaces the skipped list and accepts only GitHub links", async (t) => {
  const f = await started(t);
  const entry = { url: issue(7), at: "2026-05-01T12:00:00Z", reason: "The user chose to skip it." };
  f.ok("--ignored", JSON.stringify([entry]));
  assert.deepEqual((await f.read()).ignored, [entry]);
  f.fails(/GitHub issue or pull request URL/, "--ignored", JSON.stringify([{ ...entry, url: "https://example.com/1" }]));
  f.fails(/ignored\.reason/, "--ignored", JSON.stringify([{ ...entry, reason: "" }]));
  f.ok("--ignored", "[]");
  assert.deepEqual((await f.read()).ignored, []);
});

test("schedule helpers say what is due, only for an active factory", async () => {
  const { nextRun, dueRules, nextDue } = await import("./factory-data.ts");
  const interval = (every: string) => nextRun({ enabled: true, every, last_run_at: "1970-01-01T00:00:00Z" } as any);
  assert.deepEqual(["30m", "6h", "1d", "9999m"].map(interval), [1_800_000, 21_600_000, 86_400_000, 599_940_000]);

  const at = Date.parse("2026-05-01T12:00:00Z");
  const rule = (id: string, extra: Record<string, unknown>) => ({ id, enabled: true, last_run_at: null, ...extra }) as any;
  const rules = [
    rule("never", { every: "1h" }),
    rule("ran", { every: "1h", last_run_at: "2026-05-01T11:30:00Z" }),
    rule("overdue", { every: "10m", last_run_at: "2026-05-01T11:00:00Z" }),
    rule("off", { every: "1m", enabled: false }),
    rule("manual", {}),
  ];
  assert.deepEqual(rules.map(nextRun), [0, at + 1_800_000, Date.parse("2026-05-01T11:10:00Z"), null, null]);
  const data = (status: string, list = rules) => ({ status, rules: list }) as any;
  assert.deepEqual(dueRules(data("active"), at), ["never", "overdue"]);
  assert.equal(nextDue(data("active")), 0);
  assert.deepEqual(dueRules(data("active", rules.slice(1, 2)), at), []);
  assert.equal(nextDue(data("active", rules.slice(1, 2))), at + 1_800_000);
  assert.equal(nextDue(data("active", rules.slice(3))), null);
  for (const status of ["paused", "blocked", "finished"]) {
    assert.deepEqual(dueRules(data(status), at), [], status);
    assert.equal(nextDue(data(status)), null, status);
  }
});

const uuid = (n: number) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;

test("the sessions registry records each factory and worker session once, privately", async (t) => {
  const f = await started(t);
  const registry = join(f.directory, "owner.repo-factory-sessions.jsonl");
  assert.deepEqual(await readdir(f.directory), ["owner.repo-factory-events.jsonl", "owner.repo-factory.json"], "No session means no registry.");
  const lines = async () => (await readFile(registry, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line));

  f.ok("--session", uuid(1), "--updated-at", "2026-05-01T12:00:00Z");
  f.ok("--session", uuid(1));
  f.ok("--rules", JSON.stringify([{ ...search, kind: "improve", query: null, id: "self" }, search]));
  f.ok("--rule", "self", "--rule-worker", JSON.stringify({ status: "running", session: `session:${uuid(2)}` }));
  f.ok("--rule", "bugs", "--rule-worker", JSON.stringify({ status: "running", session: uuid(3) }));
  f.ok("--task", "issue-1", "--state", "investigation", "--note", "Go",
    "--workers", JSON.stringify({ investigation: { status: "running", session: uuid(4), pane: "p1" } }));
  f.ok("--task", "issue-1", "--workers", JSON.stringify({ investigation: { status: "idle", session: uuid(4) } }));
  f.ok("--task", "issue-1", "--workers", JSON.stringify({ investigation: { status: "running", session: "not-a-session" } }));

  assert.deepEqual((await lines()).map(({ at, ...entry }) => entry), [
    { id: uuid(1), role: "factory" },
    { id: uuid(2), role: "improver", rule: "self" },
    { id: uuid(3), role: "producer", rule: "bugs" },
    { id: uuid(4), role: "investigation", task: "issue-1" },
  ]);
  assert.equal((await lines())[0].at, "2026-05-01T12:00:00Z");
  assert.equal((await stat(registry)).mode & 0o777, 0o600);

  f.fails(/Task issue-1 cannot move/, "--task", "issue-1", "--state", "review", "--note", "Skip",
    "--workers", JSON.stringify({ review: { status: "running", session: uuid(5) } }));
  f.fails(/--session must be a Copilot session UUID/, "--session", "pane-1");
  assert.equal((await lines()).length, 4, "A refused write must not record a session.");
});

async function sessionState(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "session-state-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const previous = process.env.FACTORY_SESSION_STATE;
  process.env.FACTORY_SESSION_STATE = directory;
  t.after(() => {
    if (previous === undefined) delete process.env.FACTORY_SESSION_STATE;
    else process.env.FACTORY_SESSION_STATE = previous;
  });
  return {
    directory,
    add: async (id: string, cwd: string, created: number, meta?: { name?: string; repository?: string }) => {
      await mkdir(join(directory, id), { recursive: true });
      const lines = [
        `id: ${id}`,
        `cwd: ${cwd}`,
        ...(meta?.repository ? [`repository: ${meta.repository}`] : []),
        ...(meta?.name ? [`name: '${meta.name.replace(/'/g, "''")}'`] : []),
        `created_at: ${new Date(created).toISOString()}`,
      ];
      await writeFile(join(directory, id, "workspace.yaml"), `${lines.join("\n")}\n`);
    },
  };
}

test("a running worker without a session gets the one session created in its worktree since launch", async (t) => {
  const state = await sessionState(t);
  const f = await started(t);
  const worktree = await mkdtemp(join(tmpdir(), "worktree-"));
  t.after(() => rm(worktree, { recursive: true, force: true }));
  const launch = Date.now() - 60_000;
  await state.add(uuid(1), worktree, launch - 3_600_000);
  await state.add(uuid(2), join(worktree, "other"), launch + 5_000);
  await state.add(uuid(3), worktree, launch + 10_000);
  await writeFile(join(state.directory, uuid(3), "events.jsonl"),
    `${JSON.stringify({ type: "session.start", timestamp: new Date(launch + 10_000).toISOString(), data: {} })}\n`);

  f.ok("--task", "issue-1", "--state", "investigation", "--note", "Go");
  f.ok("--task", "issue-1", "--state", "implementation", "--worktree", JSON.stringify({ path: worktree, created_by_run: true }),
    "--task-updated-at", new Date(launch - 1_000).toISOString(), "--workers", JSON.stringify({ implementation: { status: "unknown", mode: "continuous" } }));
  f.ok("--task", "issue-1", "--workers", JSON.stringify({ implementation: { status: "running", pane: "p1" } }));

  const worker = (await f.read()).tasks[0].workers.implementation;
  assert.equal(worker.session, uuid(3));
  assert.equal(worker.pane, "p1");
  const registry = join(f.directory, "owner.repo-factory-sessions.jsonl");
  assert.deepEqual((await readFile(registry, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line).id), [uuid(3)]);

  const metrics = spawnSync(process.execPath, [script, "session-metrics", "--registry", registry, "--directory", state.directory], { encoding: "utf8" });
  assert.equal(metrics.status, 0, metrics.stderr);
  assert.deepEqual(JSON.parse(metrics.stdout).sessions.map((item: any) => [item.id, item.role, item.task]), [[uuid(3), "implementation", "issue-1"]]);
});

test("a one-shot rule worker is matched by the factory's directory; no or many matches leave it unset", async (t) => {
  const state = await sessionState(t);
  const f = await fixture(t);
  const repo = await mkdtemp(join(tmpdir(), "repo-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const launch = Date.now() - 60_000;
  const run = (...args: string[]) => {
    const result = spawnSync(process.execPath, [script, "write", f.file, ...args], { encoding: "utf8", cwd: repo });
    assert.equal(result.status, 0, result.stderr);
  };
  const running = JSON.stringify({ status: "running", mode: "one-shot" });
  run("--project", "owner/repo", "--run-goal", "Run it", "--rules",
    JSON.stringify([{ ...search, kind: "improve", query: null, id: "self", last_run_at: new Date(launch).toISOString() }]));

  run("--rule", "self", "--rule-worker", running);
  assert.equal((await f.read()).rules[0].worker.session, undefined, "No session: leave it unset.");

  await state.add(uuid(1), repo, launch + 1_000);
  await state.add(uuid(2), repo, launch + 2_000);
  run("--rule", "self", "--rule-worker", running);
  assert.equal((await f.read()).rules[0].worker.session, undefined, "Two sessions are not a clear match.");
  assert.equal((await f.read()).rules[0].worker.session_scan, "ambiguous");

  await rm(join(state.directory, uuid(2)), { recursive: true });
  run("--run-status", "active");
  assert.equal((await f.read()).rules[0].worker.session, undefined, "An ambiguous launch is not scanned again.");

  run("--rule", "self", "--rule-worker", running);
  const { session, session_scan } = (await f.read()).rules[0].worker;
  assert.equal(session, uuid(1), "A relaunch scans again.");
  assert.equal(session_scan, undefined);
  const registry = (await readFile(join(f.directory, "owner.repo-factory-sessions.jsonl"), "utf8")).split("\n").filter(Boolean);
  assert.deepEqual(registry.map((line) => JSON.parse(line)).map(({ id, role, rule }) => ({ id, role, rule })),
    [{ id: uuid(1), role: "improver", rule: "self" }]);
});

test("investigation, implementation, and review sessions are captured on close and resolve with role-specific directories", async (t) => {
  const state = await sessionState(t);
  const f = await fixture(t);
  const repo = await mkdtemp(join(tmpdir(), "repo-"));
  const worktree = await mkdtemp(join(tmpdir(), "worktree-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  t.after(() => rm(worktree, { recursive: true, force: true }));
  const run = (...args: string[]) => {
    const result = spawnSync(process.execPath, [script, "write", f.file, ...args], { encoding: "utf8", cwd: repo });
    assert.equal(result.status, 0, result.stderr);
  };
  const t0 = Date.now() - 120_000;
  const iso = (ms: number) => new Date(ms).toISOString();

  run("--project", "owner/repo", "--run-goal", "Ship it", "--task", "issue-1", "--title", "Fix bug",
    "--issue", issue(1), "--next-action", "Investigate", "--updated-at", iso(t0), "--task-updated-at", iso(t0));
  run("--task", "issue-1", "--state", "investigation", "--note", "Start",
    "--updated-at", iso(t0 + 1_000), "--task-updated-at", iso(t0 + 1_000),
    "--workers", JSON.stringify({ investigation: { status: "running", mode: "one-shot", name: "Investigate #1: Fix's bug" } }));
  assert.equal((await f.read()).tasks[0].workers.investigation.session, undefined, "Session does not exist yet at launch.");

  const sid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  // Investigation finishes in the primary repo; the write closes it and assigns a worktree for implementation.
  await state.add(sid(11), repo, t0 + 5_000, { repository: "owner/repo", name: "Investigate #1: Fix's bug" });
  run("--task", "issue-1", "--state", "implementation", "--note", "Implement",
    "--worktree", JSON.stringify({ path: worktree, created_by_run: true }),
    "--updated-at", iso(t0 + 20_000), "--task-updated-at", iso(t0 + 20_000),
    "--workers", JSON.stringify({
      investigation: { status: "closed" },
      implementation: { status: "running", mode: "continuous", pane: "block:p1", name: "Implement #1: Fix's bug" },
    }));
  assert.equal((await f.read()).tasks[0].workers.investigation.session, sid(11), "Closed investigation matches primary repo even after worktree is set.");

  // Implementation runs in worktree; review runs in the primary repo despite worktree being set, then resolves directly.
  await state.add(sid(12), worktree, t0 + 25_000, { repository: "owner/repo", name: "Implement #1: Fix's bug" });
  run("--task", "issue-1", "--state", "review", "--pr", pull(10), "--note", "Review",
    "--updated-at", iso(t0 + 40_000), "--task-updated-at", iso(t0 + 40_000),
    "--workers", JSON.stringify({
      implementation: { status: "closed" },
      review: { status: "running", mode: "one-shot", name: "Review PR #10: Fix's bug" },
    }));
  assert.equal((await f.read()).tasks[0].workers.implementation.session, sid(12));

  await state.add(sid(13), repo, t0 + 45_000, { repository: "owner/repo", name: "Review PR #10: Fix's bug" });
  run("--task", "issue-1", "--state", "resolved", "--resolution", "merged", "--note", "Merged",
    "--updated-at", iso(t0 + 60_000), "--task-updated-at", iso(t0 + 60_000));

  const { workers } = (await f.read()).tasks[0];
  assert.equal(workers.investigation.session, sid(11));
  assert.equal(workers.implementation.session, sid(12));
  assert.equal(workers.review.session, sid(13), "Auto-closed review worker still captures its primary-repo session.");
});

test("repeated running updates preserve launched_at, relaunches exclude old sessions, and stale history is clamped", async (t) => {
  const state = await sessionState(t);
  const f = await fixture(t);
  const worktree = await mkdtemp(join(tmpdir(), "worktree-"));
  t.after(() => rm(worktree, { recursive: true, force: true }));
  const run = (...args: string[]) => {
    const result = spawnSync(process.execPath, [script, "write", f.file, ...args], { encoding: "utf8", cwd: worktree });
    assert.equal(result.status, 0, result.stderr);
  };
  const sid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const now = Date.now();
  const iso = (ms: number) => new Date(ms).toISOString();

  // Task sat idle for 2 days with an old unrelated session in the worktree.
  await state.add(sid(20), worktree, now - 24 * 3_600_000, { repository: "owner/repo" });
  run("--project", "owner/repo", "--run-goal", "Ship it", "--task", "issue-1", "--title", "Old task",
    "--issue", issue(1), "--next-action", "Go", "--updated-at", iso(now - 48 * 3_600_000), "--task-updated-at", iso(now - 48 * 3_600_000));
  run("--task", "issue-1", "--state", "investigation", "--note", "Inv", "--updated-at", iso(now - 48 * 3_600_000), "--task-updated-at", iso(now - 48 * 3_600_000));
  run("--task", "issue-1", "--state", "implementation", "--note", "Impl",
    "--worktree", JSON.stringify({ path: worktree, created_by_run: true }),
    "--updated-at", iso(now - 60_000), "--task-updated-at", iso(now - 60_000),
    "--workers", JSON.stringify({ implementation: { status: "running", pane: "block:p1" } }));

  const firstLaunched = (await f.read()).tasks[0].workers.implementation.launched_at;
  assert.ok(Date.parse(firstLaunched) >= now - 12 * 60_000, "Stale 2-day updated_at is clamped to lookback window.");
  assert.equal((await f.read()).tasks[0].workers.implementation.session, undefined, "Old session from 24h ago is ignored.");

  // Session appears and is discovered by a root-only write (task.updated_at stays unchanged).
  await state.add(sid(21), worktree, now - 55_000, { repository: "owner/repo" });
  run("--run-status", "active", "--updated-at", iso(now - 20_000));
  assert.equal((await f.read()).tasks[0].workers.implementation.session, sid(21));

  // A mid-run running update (summary) arrives later — launched_at must not advance past session creation.
  run("--task", "issue-1", "--updated-at", iso(now - 10_000), "--task-updated-at", iso(now - 10_000),
    "--workers", JSON.stringify({ implementation: { status: "running", pane: "block:p1", summary: "Working" } }));
  assert.equal((await f.read()).tasks[0].workers.implementation.launched_at, firstLaunched);
  assert.equal((await f.read()).tasks[0].workers.implementation.session, sid(21));

  // Relaunch on a new pane drops sid(21) and excludes it across the relaunch write AND later writes.
  run("--task", "issue-1", "--updated-at", iso(now - 5_000), "--task-updated-at", iso(now - 5_000),
    "--workers", JSON.stringify({ implementation: { status: "running", pane: "block:p2" } }));
  assert.equal((await f.read()).tasks[0].workers.implementation.session, undefined, "Relaunch excludes the previous session.");
  run("--run-status", "active", "--updated-at", iso(now - 3_000));
  assert.equal((await f.read()).tasks[0].workers.implementation.session, undefined, "Superseded session stays excluded on later writes.");

  await state.add(sid(22), worktree, now - 2_000, { repository: "owner/repo" });
  run("--run-status", "active", "--updated-at", iso(now));
  assert.equal((await f.read()).tasks[0].workers.implementation.session, sid(22));

  // Closing in place stamps closed_at; later unrelated metadata updates do not widen the closed window.
  run("--task", "issue-1", "--updated-at", iso(now + 1_000), "--task-updated-at", iso(now + 1_000),
    "--workers", JSON.stringify({ review: { status: "running", mode: "one-shot" } }));
  run("--task", "issue-1", "--updated-at", iso(now + 5_000), "--task-updated-at", iso(now + 5_000),
    "--workers", JSON.stringify({ review: { status: "closed" } }));
  const closedAt = (await f.read()).tasks[0].workers.review.closed_at;
  assert.equal(closedAt, iso(now + 5_000));
  await state.add(sid(23), worktree, now + 180_000, { repository: "owner/repo" });
  run("--task", "issue-1", "--next-action", "Check later", "--updated-at", iso(now + 200_000), "--task-updated-at", iso(now + 200_000));
  assert.equal((await f.read()).tasks[0].workers.review.session, undefined, "Unrelated metadata update must not widen a closed worker's window.");
});

test("session matching prevents cross-worker stealing, enforces project/registry boundaries, and heals named ambiguity", async (t) => {
  const state = await sessionState(t);
  const f = await fixture(t);
  const repo = await mkdtemp(join(tmpdir(), "repo-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const run = (...args: string[]) => {
    const result = spawnSync(process.execPath, [script, "write", f.file, ...args], { encoding: "utf8", cwd: repo });
    assert.equal(result.status, 0, result.stderr);
  };
  const sid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const t0 = Date.now() - 60_000;
  const iso = (ms: number) => new Date(ms).toISOString();

  run("--project", "owner/repo", "--run-goal", "Ship it", "--session", sid(30),
    "--task", "issue-1", "--title", "One", "--issue", issue(1), "--next-action", "Go",
    "--updated-at", iso(t0), "--task-updated-at", iso(t0));
  run("--task", "issue-2", "--title", "Two", "--issue", issue(2), "--next-action", "Go",
    "--updated-at", iso(t0), "--task-updated-at", iso(t0));

  // Coordinator session and foreign-repo session in the same cwd must never be claimed.
  await state.add(sid(30), repo, t0 + 1_000, { repository: "owner/repo" });
  await state.add(sid(31), repo, t0 + 2_000, { repository: "other/repo" });

  // Single unnamed worker claims the one valid session while ignoring coordinator and foreign-repo sessions.
  await state.add(sid(32), repo, t0 + 3_000, { repository: "owner/repo" });
  run("--task", "issue-1", "--state", "investigation", "--note", "Go",
    "--updated-at", iso(t0 + 1_000), "--task-updated-at", iso(t0 + 1_000),
    "--workers", JSON.stringify({ investigation: { status: "running", mode: "one-shot" } }));
  assert.equal((await f.read()).tasks[0].workers.investigation.session, sid(32), "Single unnamed worker claims the one valid session.");

  // Two unnamed workers competing for a single session both stay unset and ambiguous (order-independent).
  run("--task", "issue-3", "--title", "Three", "--issue", issue(3), "--next-action", "Go",
    "--updated-at", iso(t0 + 10_000), "--task-updated-at", iso(t0 + 10_000));
  run("--task", "issue-2", "--state", "investigation", "--note", "Go",
    "--updated-at", iso(t0 + 10_000), "--task-updated-at", iso(t0 + 10_000),
    "--workers", JSON.stringify({ investigation: { status: "running", mode: "one-shot" } }));
  run("--task", "issue-3", "--state", "investigation", "--note", "Go",
    "--updated-at", iso(t0 + 10_000), "--task-updated-at", iso(t0 + 10_000),
    "--workers", JSON.stringify({ investigation: { status: "running", mode: "one-shot" } }));
  await state.add(sid(33), repo, t0 + 15_000, { repository: "owner/repo" });
  run("--run-status", "active", "--updated-at", iso(t0 + 20_000));
  const afterCompete = await f.read();
  assert.equal(afterCompete.tasks[1].workers.investigation.session, undefined);
  assert.equal(afterCompete.tasks[2].workers.investigation.session, undefined);
  assert.equal(afterCompete.tasks[1].workers.investigation.session_scan, "ambiguous");
  assert.equal(afterCompete.tasks[2].workers.investigation.session_scan, "ambiguous");

  // A frozen ambiguous unnamed worker keeps protecting its candidate from another unnamed worker.
  run("--task", "issue-5", "--title", "Five", "--issue", issue(5), "--next-action", "Go",
    "--updated-at", iso(t0 + 12_000), "--task-updated-at", iso(t0 + 12_000));
  run("--task", "issue-5", "--state", "investigation", "--note", "Go",
    "--updated-at", iso(t0 + 14_000), "--task-updated-at", iso(t0 + 14_000),
    "--workers", JSON.stringify({ investigation: { status: "running", mode: "one-shot" } }));
  assert.equal((await f.read()).tasks[3].workers.investigation.session, undefined, "Frozen ambiguous workers prevent stealing of sid(33).");

  // Legacy named worker marked ambiguous heals when its exact-name session is present.
  run("--task", "issue-4", "--title", "Four", "--issue", issue(4), "--next-action", "Go",
    "--updated-at", iso(t0 + 25_000), "--task-updated-at", iso(t0 + 25_000));
  run("--task", "issue-4", "--state", "investigation", "--note", "Go",
    "--updated-at", iso(t0 + 25_000), "--task-updated-at", iso(t0 + 25_000),
    "--workers", JSON.stringify({ investigation: { status: "closed", mode: "one-shot", name: "Investigate #4: Four", launched_at: iso(t0 + 25_000), session_scan: "ambiguous" } }));
  await state.add(sid(34), repo, t0 + 26_000, { repository: "owner/repo", name: "Investigate #4: Four" });
  run("--run-status", "active", "--updated-at", iso(t0 + 30_000));
  const healed = (await f.read()).tasks[4].workers.investigation;
  assert.equal(healed.session, sid(34));
  assert.equal(healed.session_scan, undefined);
});

test("a worker summary is optional, validated, and kept through later worker updates", async (t) => {
  const f = await started(t);
  const summary = "Found the retry loop; plan: stop on 401.";
  const at = "2026-05-01T10:00:00Z";
  f.ok("--task", "issue-1", "--workers",
    JSON.stringify({ investigation: { status: "closed", summary, summary_at: at } }));
  f.ok("--task", "issue-1", "--workers", JSON.stringify({ investigation: { status: "idle" } }));
  assert.deepEqual((await f.read()).tasks[0].workers.investigation, { status: "idle", summary, summary_at: at });
  f.ok("--task", "issue-1", "--workers", JSON.stringify({ investigation: { summary: "x".repeat(2000) } }));
  for (const bad of [{ summary: 5 }, { summary: "" }, { summary: "x".repeat(2001) }, { summary_at: "yesterday" }]) {
    f.fails(/summary/, "--task", "issue-1", "--workers", JSON.stringify({ investigation: bad }));
  }
});

test("worker launched_at, closed_at, and session_scan are validated for tasks and rules; old workers stay valid", async () => {
  const { validate } = await import("./factory-data.ts");
  const validOld = structuredClone(example);
  for (const task of validOld.tasks) {
    for (const worker of Object.values(task.workers ?? {}) as any[]) {
      if (!worker) continue;
      delete worker.launched_at;
      delete worker.closed_at;
      delete worker.session_scan;
    }
  }
  validOld.rules = [{ id: "r1", kind: "backlog", description: "Fill backlog", enabled: true, every: "1h", worker: { status: "idle" } }];
  validate(validOld);

  const validFull = structuredClone(validOld);
  validFull.tasks[0].workers.implementation = {
    status: "closed",
    launched_at: "2026-05-01T10:00:00Z",
    closed_at: "2026-05-01T10:30:00+00:00",
    session_scan: "ambiguous",
  };
  validFull.rules[0].worker = {
    status: "closed",
    launched_at: "2026-05-01T11:00:00Z",
    closed_at: "2026-05-01T11:15:00Z",
    session_scan: "ambiguous",
  };
  validate(validFull);

  const badCases: Array<[Record<string, unknown>, RegExp]> = [
    [{ launched_at: "not a timestamp" }, /launched_at must be a timestamp with a timezone/],
    [{ launched_at: "2026-05-01T10:00:00" }, /launched_at must be a timestamp with a timezone/],
    [{ launched_at: null }, /launched_at must be a non-empty string/],
    [{ closed_at: "not a timestamp" }, /closed_at must be a timestamp with a timezone/],
    [{ closed_at: 123 }, /closed_at must be a non-empty string/],
    [{ session_scan: "unknown" }, /session_scan must be one of: ambiguous/],
    [{ session_scan: null }, /session_scan must be one of: ambiguous/],
  ];
  for (const [patch, expected] of badCases) {
    const taskData = structuredClone(validOld);
    taskData.tasks[0].workers.implementation = { status: "running", ...patch };
    assert.throws(() => validate(taskData), expected);

    const ruleData = structuredClone(validOld);
    ruleData.rules[0].worker = { status: "running", ...patch };
    assert.throws(() => validate(ruleData), expected);
  }
});

test("resolving a task closes its workers unless the write sets a status", async (t) => {
  const f = await started(t);
  f.ok("--task", "issue-1", "--workers", JSON.stringify({
    investigation: { status: "running", pane: "block:p1", window: "window:w1" },
    implementation: { status: "running", pane: "block:p2" },
    review: { status: "idle" },
  }));
  f.ok("--task", "issue-1", "--state", "resolved", "--resolution", "completed",
    "--workers", JSON.stringify({ review: { status: "unknown" } }));
  const { workers } = (await f.read()).tasks[0];
  assert.equal(workers.investigation.status, "closed");
  assert.equal(workers.investigation.window, "window:w1");
  assert.equal(workers.implementation.status, "closed");
  assert.equal(workers.implementation.pane, "block:p2");
  assert.equal(workers.review.status, "unknown");
});

async function twoTasks(t: TestContext) {
  const f = await started(t);
  f.ok("--task", "pr-5", "--title", "Fix it", "--issue", "null", "--pr", pull(5), "--state", "review",
    "--next-action", "Review", "--links", JSON.stringify([issue(1), issue(2)]));
  return f;
}

test("--merge-task keeps the furthest-along task, unions the links, and resolves the other as a duplicate", async (t) => {
  const f = await twoTasks(t);
  f.fails(/Keep pr-5, not issue-1.*--merge-task pr-5 --from issue-1/, "--merge-task", "issue-1", "--from", "pr-5");
  f.ok("--task", "issue-1", "--links", JSON.stringify([issue(3)]));
  f.ok("--merge-task", "pr-5", "--from", "issue-1");
  const [other, keep] = (await f.read()).tasks;
  assert.equal(keep.state, "review");
  assert.equal(keep.issue, issue(1));
  assert.equal(keep.pr, pull(5));
  assert.deepEqual(keep.links, [issue(1), issue(2), issue(3)]);
  assert.equal(keep.history.at(-1).note, "merged issue-1 into pr-5");
  assert.equal(other.state, "resolved");
  assert.equal(other.resolution.outcome, "duplicate");
  assert.equal(other.issue, null);
  assert.deepEqual(other.details, { merged_into: "pr-5", merged_issue: issue(1), merged_pr: null });
  const events = readFileSync(join(f.directory, "owner.repo-factory-events.jsonl"), "utf8");
  assert.equal(events.match(/"type":"task.updated"/g)!.length, 3);
});

test("--merge-task refuses two running workers and a merged task", async (t) => {
  const f = await twoTasks(t);
  const running = JSON.stringify({ implementation: { status: "running", pane: "block:p" } });
  f.ok("--task", "issue-1", "--workers", running);
  f.ok("--task", "pr-5", "--workers", running);
  f.fails(/both have a running worker/, "--merge-task", "pr-5", "--from", "issue-1");
  f.ok("--task", "issue-1", "--workers", JSON.stringify({ implementation: { status: "idle" } }));
  f.ok("--merge-task", "pr-5", "--from", "issue-1");
  f.ok("--task", "issue-2", "--title", "Other", "--issue", issue(7), "--next-action", "Start");
  f.fails(/already merged into pr-5/, "--merge-task", "pr-5", "--from", "issue-1");
  f.fails(/already merged into pr-5/, "--merge-task", "issue-2", "--from", "issue-1");
  f.ok("--task", "pr-5", "--state", "resolved", "--resolution", "merged");
  f.fails(/was merged and is final/, "--merge-task", "issue-2", "--from", "pr-5");
  f.fails(/was merged and is final/, "--merge-task", "pr-5", "--from", "issue-2");
});

test("a new task is refused when its issue or PR is in another open task's links", async (t) => {
  const f = await twoTasks(t);
  f.fails(/already linked from open task pr-5.*--merge-task/s, "--task", "issue-2", "--title", "Dup",
    "--issue", issue(2), "--next-action", "Start");
  f.ok("--task", "issue-4", "--title", "Fine", "--issue", issue(4), "--next-action", "Start");
});
