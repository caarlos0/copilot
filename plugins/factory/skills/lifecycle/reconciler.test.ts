import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { eventsFile, readEvents, reconcilerAlive } from "./broker.ts";
import { format, type Factory } from "./factory-data.ts";
import { createReconciler } from "./reconciler.ts";

const at = "2026-05-01T12:00:00Z";

function task(id: string, state: string, workers: Record<string, unknown>) {
  return {
    id, title: id, state, updated_at: at, next_action: "Next", issue: null, pr: null, head: null,
    reviewed_head: null, links: [], blocker: null,
    resolution: state === "resolved" ? { outcome: "completed", at, note: null } : null,
    merge: null, workers, worktree: null, history: [{ state, at, note: null }], details: null,
  };
}

async function setup(t: TestContext, findings: Record<string, unknown>[][]) {
  const dir = await mkdtemp(join(tmpdir(), "reconciler-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "owner.repo-factory.json");
  const factory = {
    format, id: "owner.repo-factory", project: "owner/repo", goal: "Goal", status: "active", updated_at: at,
    rex_session: "session:work", rules: [], limits: { investigation: 3, implementation: 3 }, budget: { max_parallel_workers: 10 },
    tasks: [
      task("gone", "implementation", { implementation: { status: "running", window: "window:a" } }),
      task("done", "resolved", { review: { status: "running", window: "window:b" } }),
    ],
  };
  await writeFile(file, JSON.stringify(factory));
  const releases: unknown[] = [];
  const wakes: string[] = [];
  let sweeps = 0;
  const reconciler = createReconciler({
    sweep: async () => ({ findings: findings[Math.min(sweeps++, findings.length - 1)], errors: [] }),
    release: (async (parsed: { selector: unknown }) => {
      releases.push(parsed.selector);
      return { output: { status: "released" }, exitCode: 0 };
    }) as never,
    wake: (f) => wakes.push(f),
  });
  const workers = async (id: string) =>
    ((JSON.parse(await readFile(file, "utf8")) as Factory).tasks.find((t) => t.id === id)!.workers as Record<string, { status: string }>);
  const events = async () => (await readEvents(eventsFile(file), 0)).events.filter((e) => e.type === "reconcile.findings");
  return { file, reconciler, releases, wakes, workers, events };
}

test("fixes Rex drift in code and wakes the coordinator only for new decisions", async (t) => {
  const missing = { kind: "worker-missing", task: "gone", role: "implementation", window: "window:a" };
  const stop = { kind: "stop", stop_id: "s1", cause: "worker-quiet", detail: "x".repeat(500) };
  const sweep = [
    missing,
    { kind: "stale-running", task: "done", role: "review" },
    { kind: "open-window", task: "done", role: "review", window: "window:b" },
    { kind: "no-waiter", status: "active", open: 1 },
    stop,
  ];
  const f = await setup(t, [sweep, sweep, [stop]]);

  // First sweep: housekeeping is fixed, but one missed pane is not proof yet.
  const first = await f.reconciler.tick(f.file);
  assert.deepEqual(first?.errors, []);
  assert.equal((await f.workers("done")).review.status, "closed");
  assert.equal((await f.workers("gone")).implementation.status, "running");
  assert.deepEqual(f.releases, [{ kind: "task", id: "done" }]);
  assert.equal(f.wakes.length, 1);
  assert.ok(await reconcilerAlive(f.file));
  let events = await f.events();
  assert.equal(events.length, 1);
  assert.equal(events[0].source, "server");
  assert.deepEqual((events[0].data.findings as { kind: string }[]).map((x) => x.kind), ["stop"]);
  assert.ok(((events[0].data.findings as { detail: string }[])[0].detail).length <= 301);

  // Second sweep: the pane is still gone, so the worker is closed and reported once.
  await f.reconciler.tick(f.file);
  assert.equal((await f.workers("gone")).implementation.status, "closed");
  events = await f.events();
  assert.equal(events.length, 2);
  assert.deepEqual((events[1].data.findings as { kind: string }[]).map((x) => x.kind), ["worker-missing"]);

  // Third sweep: nothing new, so no wake.
  await f.reconciler.tick(f.file);
  assert.equal((await f.events()).length, 2);
});

test("a pane seen again after one miss is left alone", async (t) => {
  const missing = { kind: "worker-missing", task: "gone", role: "implementation", window: "window:a" };
  const f = await setup(t, [[missing], [], [missing]]);
  for (let i = 0; i < 3; i++) await f.reconciler.tick(f.file);
  assert.equal((await f.workers("gone")).implementation.status, "running");
  assert.equal((await f.events()).length, 0);
});

test("a release that keeps its pane is retried after a pause, not every tick", async (t) => {
  const open = { kind: "open-window", task: "done", role: "review", window: "window:b" };
  const dir = await mkdtemp(join(tmpdir(), "reconciler-retry-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "owner.repo-factory.json");
  await writeFile(file, JSON.stringify({
    format, id: "owner.repo-factory", project: "owner/repo", goal: "Goal", status: "active", updated_at: at,
    rex_session: "session:work", rules: [], limits: { investigation: 3, implementation: 3 }, budget: { max_parallel_workers: 10 },
    tasks: [task("done", "resolved", { review: { status: "idle", window: "window:b" } })],
  }));
  let clock = 0;
  let calls = 0;
  const notices = async () => (await readEvents(eventsFile(file), 0)).events
    .filter((e) => e.type === "reconcile.findings")
    .flatMap((e) => (e.data.findings as { kind: string }[]).map((x) => x.kind));
  const reconciler = createReconciler({
    sweep: async () => ({ findings: [open], errors: [] }),
    release: (async () => ({ output: { status: ++calls < 3 ? "kept" : "released" }, exitCode: 0 })) as never,
    now: () => clock,
  });
  await reconciler.tick(file);
  await reconciler.tick(file);
  assert.equal(calls, 1);
  clock += 5 * 60_000;
  await reconciler.tick(file);
  assert.equal(calls, 2);
  assert.deepEqual(await notices(), ["release-kept"], "a kept release reaches the coordinator once, not on every retry");
  clock += 5 * 60_000;
  await reconciler.tick(file);
  await reconciler.tick(file);
  assert.equal(calls, 4, "after a release succeeds, the next finding is tried at once");
});

test("a one-shot review of someone else's PR is applied and released without the coordinator", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "reconciler-once-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "owner.repo-factory.json");
  const pr = "https://github.com/owner/repo/pull/7";
  const review = (id: string, extra: Record<string, unknown>) => ({ ...task(id, "review", { review: { status: "running" } }), ...extra });
  await writeFile(file, JSON.stringify({
    format, id: "owner.repo-factory", project: "owner/repo", goal: "Goal", status: "active", updated_at: at,
    rex_session: "session:work", rules: [], limits: { investigation: 3, implementation: 3 }, budget: { max_parallel_workers: 10 },
    tasks: [
      review("theirs", { pr }),
      review("chatty", { pr: `${pr}0`, review_session: "interactive" }),
      { ...review("ours", { pr: `${pr}1` }), workers: { implementation: { status: "idle" }, review: { status: "running" } } },
    ],
  }));
  const applied: string[] = [];
  const released: unknown[] = [];
  const reconciler = createReconciler({
    sweep: async () => ({
      findings: ["theirs", "chatty", "ours"].map((id) => ({ kind: "unprocessed-result", task: id, role: "review", result: `${id}.json` })),
      errors: [],
    }),
    apply: (async ({ taskId }: { taskId: string }) => {
      applied.push(taskId);
      return { exitCode: 0, output: { status: "applied", state: "resolved" } };
    }) as never,
    release: (async (parsed: { selector: unknown }) => {
      released.push(parsed.selector);
      return { output: { status: "released" }, exitCode: 0 };
    }) as never,
  });
  const report = await reconciler.tick(file);
  assert.deepEqual(report?.errors, []);
  assert.deepEqual(applied, ["theirs"]);
  assert.deepEqual(released, [{ kind: "task", id: "theirs" }]);
  assert.deepEqual(report?.notified.map((f) => f.task), ["chatty", "ours"], "interactive and owned reviews still go to the coordinator");
});
