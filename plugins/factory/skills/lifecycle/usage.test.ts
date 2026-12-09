import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, open, rename, rm, stat, truncate, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test, type TestContext } from "node:test";
import { measureFile } from "./session-metrics.ts";

const ids = {
  a: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  b: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  c: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  gone: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
};

const event = (minute: number, type: string, data: Record<string, unknown> = {}) =>
  JSON.stringify({ type, timestamp: new Date(Date.UTC(2026, 4, 1, 12, minute)).toISOString(), data });
const record = (model: string, nano: number | null, input: number, output: number) => event(1, "session.usage_record", {
  usage: { model, inputTokens: input, outputTokens: output, ...(nano === null ? {} : { copilotUsage: { totalNanoAiu: nano } }) },
});

async function sessions(t: TestContext, logs: Record<string, string[]>) {
  const directory = await mkdtemp(join(tmpdir(), "factory-usage-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const [id, lines] of Object.entries(logs)) {
    await mkdir(join(directory, id));
    await writeFile(join(directory, id, "events.jsonl"), `${lines.join("\n")}\n`);
  }
  return directory;
}

const task = (workers: Record<string, { session?: unknown } | null>, state = "implementation", history = [
  { state: "initial", at: "2026-05-01T10:00:00Z" },
  { state: state, at: "2026-05-01T10:30:00Z" },
]) => ({ id: "issue-1", state, workers, history });

test("sums models, credits, tokens and active time per worker and per task", async (t) => {
  const { taskUsage } = await import("./usage.ts");
  const directory = await sessions(t, {
    [ids.a]: [event(0, "session.start"), record("m1", 1_500_000_000, 100, 10), record("m2", 2_250_000_000, 200, 20), event(5, "assistant.turn_end")],
    [ids.b]: [event(0, "session.start"), record("m2", 500_000_000, 50, 5), event(2, "assistant.turn_end")],
  });
  const usage = await taskUsage(task({
    investigation: { session: ids.a },
    implementation: { session: `session:${ids.b}` },
    review: { session: ids.a },
  }), directory);
  assert.deepEqual(usage.workers.investigation, {
    models: ["m1", "m2"], credits: 3.75, usd: 0.0375, input_tokens: 300, output_tokens: 30, active_minutes: 5,
  });
  assert.equal(usage.workers.implementation!.credits, 0.5);
  assert.deepEqual(usage.workers.review, usage.workers.investigation);
  assert.deepEqual(usage.total, {
    models: ["m1", "m2"], credits: 4.25, usd: 0.0425, input_tokens: 350, output_tokens: 35, active_minutes: 7,
  }, "A session shared by two roles counts once in the total.");
  assert.equal(usage.started_at, "2026-05-01T10:00:00Z");
  assert.equal(usage.ended_at, null, "An open task has no end.");
});

test("falls back to tokens when a log has no credits, and the total follows", async (t) => {
  const { taskUsage } = await import("./usage.ts");
  const directory = await sessions(t, {
    [ids.a]: [event(0, "session.start"), record("m1", 1_000_000_000, 10, 1)],
    [ids.b]: [event(0, "session.start"), record("m1", null, 20, 2)],
  });
  const usage = await taskUsage(task({ investigation: { session: ids.a }, implementation: { session: ids.b } }), directory);
  assert.equal(usage.workers.investigation!.credits, 1);
  assert.equal(usage.workers.implementation!.credits, null);
  assert.equal(usage.workers.implementation!.usd, null);
  assert.equal(usage.total!.credits, null);
  assert.deepEqual([usage.total!.input_tokens, usage.total!.output_tokens], [30, 3]);
});

test("a missing, unnamed, empty or foreign session is n/a, never an error", async (t) => {
  const { taskUsage } = await import("./usage.ts");
  const directory = await sessions(t, { [ids.c]: [""] });
  const usage = await taskUsage(task({
    investigation: { session: ids.gone },
    implementation: { session: null },
    review: { session: ids.c },
    producer: { session: "../../etc/passwd" },
  }, "resolved", [
    { state: "initial", at: "2026-05-01T10:00:00Z" },
    { state: "resolved", at: "2026-05-01T11:15:00Z" },
  ]), directory);
  assert.deepEqual(usage.workers, { investigation: null, implementation: null, review: null, producer: null });
  assert.equal(usage.total, null);
  assert.equal(usage.ended_at, "2026-05-01T11:15:00Z", "A resolved task ends at its last history entry.");
});

test("a log that did not change is not read again", async (t) => {
  const { sessionUsage } = await import("./usage.ts");
  const directory = await sessions(t, { [ids.a]: [event(0, "session.start"), record("m1", 1_000_000_000, 1, 1)] });
  const file = join(directory, ids.a, "events.jsonl");
  const before = await sessionUsage(ids.a, directory);
  const stamp = new Date(Date.now() - 60_000);
  await writeFile(file, `${event(0, "session.start")}\n${record("m9", 9_000_000_000, 9, 9)}\n`);
  await utimes(file, stamp, stamp);
  // The rewrite changes size and time, but a log read moments ago is served from the cache.
  assert.deepEqual(await sessionUsage(ids.a, directory), before);
});

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const worker = (n: number) => ({ session: uuid(n) });
const history = [{ state: "initial", at: "2026-05-01T10:00:00Z" }, { state: "implementation", at: "2026-05-01T10:30:00Z" }];

test("factoryUsageWithProof keeps task order and matches taskUsage for shared and missing sessions", async (t) => {
  const { factoryUsageWithProof, taskUsage } = await import("./usage.ts");
  const logs: Record<string, string[]> = {};
  for (let n = 1; n <= 9; n++) logs[uuid(n)] = [event(0, "session.start"), record("m", n * 1_000_000_000, n, 1), event(n, "assistant.turn_end")];
  const directory = await sessions(t, logs);
  const data = { tasks: [
    { id: "t-9", state: "implementation", history, workers: { implementation: worker(9), review: worker(1) } },
    { id: "t-1", state: "implementation", history, workers: { investigation: worker(1), implementation: worker(2), review: worker(3) } },
    { id: "t-x", state: "implementation", history, workers: { implementation: worker(99), review: null } },
    { id: "t-5", state: "implementation", history, workers: { implementation: worker(5), review: worker(4), producer: worker(6) } },
  ] };
  const { usage } = await factoryUsageWithProof(data, directory);
  assert.deepEqual(Object.keys(usage), ["t-9", "t-1", "t-x", "t-5"]);
  for (const item of data.tasks) assert.deepEqual(usage[item.id], await taskUsage(item, directory));
  assert.equal(usage["t-9"].workers.implementation!.credits, 9);
  assert.equal(usage["t-x"].workers.implementation, null);
  assert.equal(usage["t-5"].total!.credits, 15);
});

test("the usage cache is capped and a large run still returns every result", async (t) => {
  const { cacheSize, factoryUsageWithProof } = await import("./usage.ts");
  const count = 1100;
  const directory = await sessions(t, {});
  for (let n = 1; n <= count; n++) {
    await mkdir(join(directory, uuid(10_000 + n)));
    await writeFile(join(directory, uuid(10_000 + n), "events.jsonl"), `${event(0, "session.start")}\n${record("m", 1_000_000_000, 1, 1)}\n`);
  }
  const tasks = Array.from({ length: count }, (_, i) => ({
    id: `t-${i}`, state: "implementation", history, workers: { implementation: worker(10_001 + i) },
  }));
  const { usage } = await factoryUsageWithProof({ tasks }, directory);
  assert.equal(Object.keys(usage).length, count, "Eviction never drops a result of the current call.");
  assert.ok(Object.values(usage).every((item) => item.workers.implementation!.credits === 1));
  assert.ok(cacheSize() <= 1024, `cache holds ${cacheSize()} entries`);
});

test("factoryUsageWithProof resolves missing sessions read-only with strict identity, time bounds, and pending-dir cache refresh", async (t) => {
  const { factoryUsageWithProof } = await import("./usage.ts");
  const { yamlField } = await import("./sessions.ts");
  assert.equal(yamlField("name: 'Investigate #1: don''t panic'\n", "name"), "Investigate #1: don't panic");
  assert.equal(yamlField('name: "Investigate #1: \\"quoted\\""\n', "name"), 'Investigate #1: "quoted"');
  assert.equal(yamlField("name: 'unterminated\n", "name"), undefined);
  assert.equal(yamlField("name: 'bad' quote'\n", "name"), undefined);
  assert.equal(yamlField("name: |\n  block\n", "name"), undefined);

  const directory = await sessions(t, {});
  const worktree = await mkdtemp(join(tmpdir(), "factory-usage-wt-"));
  const regDir = await mkdtemp(join(tmpdir(), "factory-usage-reg-"));
  t.after(() => rm(worktree, { recursive: true, force: true }));
  t.after(() => rm(regDir, { recursive: true, force: true }));

  const now = Date.now();
  const iso = (ms: number) => new Date(ms).toISOString();
  const writeSession = async (id: string, meta: { cwd: string; repository?: string; name?: string; created: number }, model: string, nano: number) => {
    await mkdir(join(directory, id), { recursive: true });
    const lines = [
      `id: ${id}`,
      `cwd: ${meta.cwd}`,
      ...(meta.repository ? [`repository: ${meta.repository}`] : []),
      ...(meta.name ? [`name: '${meta.name.replace(/'/g, "''")}'`] : []),
      `created_at: ${iso(meta.created)}`,
    ];
    await writeFile(join(directory, id, "workspace.yaml"), `${lines.join("\n")}\n`);
    await writeFile(join(directory, id, "events.jsonl"), `${event(0, "session.start")}\n${record(model, nano, 100, 10)}\n${event(2, "assistant.turn_end")}\n`);
  };

  // Closed historical investigation matched by name + repository; live implementation matched after workspace.yaml appears in existing dir.
  await writeSession(uuid(501), { cwd: "/some/primary/checkout", repository: "owner/repo", name: "Investigate #1: Bug", created: now - 50_000 }, "claude-opus-5.5", 2_000_000_000);
  // A much later session with the same name must not attach to an older closed worker whose window already ended.
  await writeSession(uuid(502), { cwd: "/some/primary/checkout", repository: "owner/repo", name: "Investigate #99: Old", created: now - 5_000 }, "claude-opus-5.5", 9_000_000_000);
  // Pre-create empty directory for implementation before workspace.yaml exists (tests pending-dir cache invalidation).
  await mkdir(join(directory, uuid(503)));

  const registry = join(regDir, "owner.repo-factory-sessions.jsonl");
  await writeFile(registry, `${JSON.stringify({ id: uuid(504), role: "factory", at: iso(now - 60_000) })}\n`);
  await writeSession(uuid(504), { cwd: worktree, repository: "owner/repo", created: now - 30_000 }, "coordinator-model", 8_000_000_000);

  const data = {
    project: "owner/repo",
    tasks: [
      {
        id: "issue-1",
        state: "implementation",
        updated_at: iso(now - 10_000),
        worktree: { path: worktree },
        history: [
          { state: "initial", at: iso(now - 65_000) },
          { state: "investigation", at: iso(now - 60_000) },
          { state: "implementation", at: iso(now - 40_000) },
        ],
        workers: {
          investigation: { status: "closed", name: "Investigate #1: Bug", launched_at: iso(now - 60_000) },
          implementation: { status: "running", launched_at: iso(now - 40_000) },
        },
      },
      {
        id: "issue-99",
        state: "resolved",
        updated_at: iso(now - 200_000),
        history: [
          { state: "initial", at: iso(now - 300_000) },
          { state: "investigation", at: iso(now - 290_000) },
          { state: "resolved", at: iso(now - 200_000) },
        ],
        workers: {
          investigation: { status: "closed", name: "Investigate #99: Old", launched_at: iso(now - 290_000) },
        },
      },
    ],
  };

  const { usage: before } = await factoryUsageWithProof(data, directory, { registry, scanCacheMs: 60_000 });
  assert.deepEqual(before["issue-1"].workers.investigation?.models, ["claude-opus-5.5"]);
  assert.equal(before["issue-1"].workers.implementation, null, "Coordinator session uuid(504) in registry is excluded.");
  assert.equal(before["issue-99"].workers.investigation, null, "Closed worker upper bound blocks later same-name session.");
  assert.equal("session" in data.tasks[0].workers.investigation, false, "Read-only resolution never mutates factory data.");

  // Now workspace.yaml appears inside the already-existing directory uuid(503) while cacheMs is still active.
  await writeSession(uuid(503), { cwd: worktree, repository: "owner/repo", created: now - 20_000 }, "claude-sonnet-5.5", 3_000_000_000);
  const { usage: after } = await factoryUsageWithProof(data, directory, { registry, scanCacheMs: 60_000 });
  assert.deepEqual(after["issue-1"].workers.implementation?.models, ["claude-sonnet-5.5"]);

  // A corrupt registry disables inferred attribution without breaking explicitly recorded sessions.
  const badRegistry = join(regDir, "corrupt-sessions.jsonl");
  await writeFile(badRegistry, "{not-json\n");
  const explicitTask = {
    id: "issue-explicit",
    state: "implementation",
    history,
    workers: { implementation: { session: uuid(503) } },
  };
  const { usage: degraded } = await factoryUsageWithProof({ project: "owner/repo", tasks: [...data.tasks, explicitTask] }, directory, { registry: badRegistry });
  assert.equal(degraded["issue-1"].workers.investigation, null, "Inferred attribution stops on unreadable registry.");
  assert.deepEqual(degraded["issue-explicit"].workers.implementation?.models, ["claude-sonnet-5.5"], "Explicit sessions still report usage.");

  // Superseded registry session stays excluded in factoryUsageWithProof; frozen ambiguous worker protects its candidate;
  // closed worker without closed_at or following history step declines inference even when updated_at advances.
  const wtGuard = join(regDir, "wt-guard");
  await mkdir(wtGuard, { recursive: true });
  await writeSession(uuid(505), { cwd: wtGuard, repository: "owner/repo", created: now - 25_000 }, "claude-sonnet-5.5", 1_000_000_000);
  await writeSession(uuid(506), { cwd: wtGuard, repository: "owner/repo", created: now - 20_000 }, "claude-sonnet-5.5", 1_000_000_000);
  const guardRegistry = join(regDir, "guard-sessions.jsonl");
  await writeFile(guardRegistry, `${JSON.stringify({ id: uuid(505), role: "implementation", task: "relaunch-task", at: new Date(now - 15_000).toISOString() })}\n`);
  const { usage: guarded } = await factoryUsageWithProof({
    project: "owner/repo",
    updated_at: new Date(now + 200_000).toISOString(),
    tasks: [
      {
        id: "relaunch-task",
        state: "implementation",
        updated_at: new Date(now + 200_000).toISOString(),
        worktree: { path: wtGuard },
        history: [{ state: "implementation", at: new Date(now - 30_000).toISOString() }],
        workers: { implementation: { status: "running", launched_at: new Date(now - 30_000).toISOString() } },
      },
      {
        id: "ambiguous-owner",
        state: "implementation",
        updated_at: new Date(now + 200_000).toISOString(),
        worktree: { path: wtGuard },
        history: [{ state: "implementation", at: new Date(now - 30_000).toISOString() }],
        workers: { implementation: { status: "running", launched_at: new Date(now - 30_000).toISOString(), session_scan: "ambiguous" } },
      },
      {
        id: "closed-unbounded",
        state: "implementation",
        updated_at: new Date(now + 200_000).toISOString(),
        worktree: { path: wtGuard },
        history: [{ state: "implementation", at: new Date(now - 30_000).toISOString() }],
        workers: { implementation: { status: "closed", launched_at: new Date(now - 30_000).toISOString() } },
      },
    ],
  }, directory, { registry: guardRegistry });
  assert.equal(guarded["relaunch-task"].workers.implementation, null, "Superseded registry session and contested candidate must not attach.");
  assert.equal(guarded["ambiguous-owner"].workers.implementation, null, "Frozen ambiguous worker stays unset.");
  assert.equal(guarded["closed-unbounded"].workers.implementation, null, "Closed worker without closed_at or next state declines inference.");

  // Independent check: a relaunched worker alone still cannot re-attach its own superseded registry session.
  const wtSolo = join(regDir, "wt-solo");
  await mkdir(wtSolo, { recursive: true });
  await writeSession(uuid(507), { cwd: wtSolo, repository: "owner/repo", created: now - 25_000 }, "claude-sonnet-5.5", 1_000_000_000);
  const soloRegistry = join(regDir, "solo-sessions.jsonl");
  await writeFile(soloRegistry, `${JSON.stringify({ id: uuid(507), role: "implementation", task: "solo-task", at: new Date(now - 15_000).toISOString() })}\n`);
  const { usage: solo } = await factoryUsageWithProof({
    project: "owner/repo",
    tasks: [{
      id: "solo-task",
      state: "implementation",
      worktree: { path: wtSolo },
      history: [{ state: "implementation", at: new Date(now - 30_000).toISOString() }],
      workers: { implementation: { status: "running", launched_at: new Date(now - 30_000).toISOString() } },
    }],
  }, directory, { registry: soloRegistry });
  assert.equal(solo["solo-task"].workers.implementation, null, "Solo relaunched worker cannot re-attach its superseded registry session.");
});

async function referenceUsage(file: string) {
  const metrics = await measureFile(file);
  if (metrics.events === 0) return null;
  const credits = metrics.usage.nano_aiu > 0 ? Math.round(metrics.usage.nano_aiu / 1e7) / 100 : null;
  return {
    models: metrics.usage.models,
    credits,
    usd: credits === null ? null : Math.round(credits * 0.01 * 1e4) / 1e4,
    input_tokens: metrics.usage.input_tokens,
    output_tokens: metrics.usage.output_tokens,
    active_minutes: metrics.wall_minutes,
  };
}

test("incremental reader reads only appended suffix bytes and matches measureFile across snapshots", async (t) => {
  const { createLogReader } = await import("./usage.ts");
  const directory = await sessions(t, {
    [ids.a]: [event(0, "session.start"), record("m1", 1_500_000_000, 100, 10)],
  });
  const file = join(directory, ids.a, "events.jsonl");

  let clock = 1_700_000_000_000;
  const readRanges: [number, number][] = [];
  let opens = 0;
  const reader = createLogReader({
    now: () => clock,
    open: async (path, flags) => {
      opens += 1;
      const fh = await open(path, flags);
      return {
        stat: () => fh.stat(),
        read: async (buf, offset, length, position) => {
          const res = await fh.read(buf, offset, length, position);
          readRanges.push([position, position + res.bytesRead]);
          return res;
        },
        close: () => fh.close(),
      };
    },
  });

  const size0 = (await stat(file)).size;
  const first = await reader.read(file);
  assert.deepEqual(first, await referenceUsage(file));
  assert.equal(opens, 1);
  assert.deepEqual(readRanges, [[0, size0]]);

  // Unchanged file skips open completely.
  assert.deepEqual(await reader.read(file), first);
  assert.equal(opens, 1);

  // Append within 30s throttle window serves cached usage without opening.
  await appendFile(file, `\n{bad json\n${record("m2", 2_000_000_000, 200, 20)}\n${event(4, "assistant.turn_end")}\n`);
  clock += 10_000;
  assert.deepEqual(await reader.read(file), first);
  assert.equal(opens, 1);

  // After 30s expiry, read only [size0, size1) and match full measureFile.
  clock += 20_001;
  const size1 = (await stat(file)).size;
  const second = await reader.read(file);
  assert.deepEqual(second, await referenceUsage(file));
  assert.equal(opens, 2);
  assert.deepEqual(readRanges.at(-1), [size0, size1]);

  // Second append after another 30s reads only [size1, size2).
  await appendFile(file, `${record("m1", 500_000_000, 50, 5)}\n${event(7, "assistant.turn_end")}\n`);
  clock += 30_001;
  const size2 = (await stat(file)).size;
  const third = await reader.read(file);
  assert.deepEqual(third, await referenceUsage(file));
  assert.equal(opens, 3);
  assert.deepEqual(readRanges.at(-1), [size1, size2]);
});

test("incremental reader handles split UTF-8, CRLF, bare CR, no-LF EOF without double count, and tail cap", async (t) => {
  const { createLogReader } = await import("./usage.ts");
  const directory = await sessions(t, {});
  const file = join(directory, ids.a, "events.jsonl");
  await mkdir(join(directory, ids.a));

  let clock = 1_700_000_000_000;
  const reader = createLogReader({ now: () => clock });

  // Split a JSON record containing a 4-byte UTF-8 emoji in the model name right through the UTF-8 sequence.
  const line1 = event(0, "session.start");
  const line2 = record("模型-🚀", 1_000_000_000, 100, 10);
  const line2Buf = Buffer.from(line2, "utf8");
  const emojiStart = line2Buf.indexOf(Buffer.from("🚀", "utf8"));
  await writeFile(file, Buffer.concat([Buffer.from(`${line1}\r\n\r\n{broken\r`), line2Buf.subarray(0, emojiStart + 2)]));
  assert.deepEqual(await reader.read(file), await referenceUsage(file));

  // Complete the UTF-8 sequence and terminate with CR only (LF arrives on next poll).
  clock += 30_001;
  await appendFile(file, Buffer.concat([line2Buf.subarray(emojiStart + 2), Buffer.from("\r")]));
  const afterCR = await reader.read(file);
  assert.deepEqual(afterCR, await referenceUsage(file));
  assert.deepEqual(afterCR?.models, ["模型-🚀"]);

  // Append the matching LF plus a valid record with NO trailing newline (provisional EOF).
  clock += 30_001;
  const line3 = record("m2", 2_000_000_000, 50, 5);
  await appendFile(file, `\n${line3}`);
  const provisional = await reader.read(file);
  assert.deepEqual(provisional, await referenceUsage(file));
  assert.equal(provisional?.input_tokens, 150);

  // Append only the newline terminating line3: must NOT double-count line3.
  clock += 30_001;
  await appendFile(file, "\n");
  const committed = await reader.read(file);
  assert.deepEqual(committed, await referenceUsage(file));
  assert.equal(committed?.input_tokens, 150);
  assert.equal(committed?.credits, 3);

  // Oversized tail cap: partial tail > maxTailBytes is not retained in cache; next refresh rereads from last committed offset.
  const cappedFile = join(directory, ids.b, "events.jsonl");
  await mkdir(join(directory, ids.b));
  const starts: number[] = [];
  const cappedReader = createLogReader({
    maxTailBytes: 64,
    now: () => clock,
    open: async (path, flags) => {
      const fh = await open(path, flags);
      return {
        stat: () => fh.stat(),
        read: async (buf, offset, length, position) => {
          starts.push(position);
          return fh.read(buf, offset, length, position);
        },
        close: () => fh.close(),
      };
    },
  });
  const prefix = `${event(0, "session.start")}\n`;
  const bigLine = record("long-model-name-exceeding-the-64-byte-tail-cap", 1_000_000_000, 40, 4);
  assert.ok(Buffer.byteLength(bigLine) > 64);
  await writeFile(cappedFile, `${prefix}${bigLine}`);
  const bigProvisional = await cappedReader.read(cappedFile);
  assert.deepEqual(bigProvisional, await referenceUsage(cappedFile));
  assert.equal(bigProvisional?.input_tokens, 40);

  // Next poll after delimiter must start reading from prefix.length (last committed offset), not end of bigLine.
  clock += 30_001;
  starts.length = 0;
  await appendFile(cappedFile, `\n${event(3, "assistant.turn_end")}\n`);
  const bigCommitted = await cappedReader.read(cappedFile);
  assert.equal(starts[0], Buffer.byteLength(prefix));
  assert.deepEqual(bigCommitted, await referenceUsage(cappedFile));
  assert.equal(bigCommitted?.input_tokens, 40);
});

test("incremental reader invalidates on truncation, same-size rewrite, rename-over, removal, and cap crossing", async (t) => {
  const { createLogReader, sessionUsage } = await import("./usage.ts");
  const directory = await sessions(t, {
    [ids.a]: [event(0, "session.start"), record("m1", 2_000_000_000, 200, 20), event(5, "assistant.turn_end")],
  });
  const file = join(directory, ids.a, "events.jsonl");

  let clock = 1_700_000_000_000;
  t.mock.method(Date, "now", () => clock);

  const initial = await sessionUsage(ids.a, directory);
  assert.equal(initial?.credits, 2);

  // Truncation (shrink) invalidates immediately even within 30s throttle.
  const shorter = `${event(0, "session.start")}\n${record("m2", 1_000_000_000, 10, 1)}\n`;
  await writeFile(file, shorter);
  const afterShrink = await sessionUsage(ids.a, directory);
  assert.deepEqual(afterShrink, await referenceUsage(file));
  assert.equal(afterShrink?.credits, 1);

  // Same-size same-inode rewrite with new mtime stays throttled until 30s, then rebuilds from byte 0.
  const sameSize = `${event(0, "session.start")}\n${record("m3", 3_000_000_000, 30, 3)}\n`;
  assert.equal(Buffer.byteLength(sameSize), Buffer.byteLength(shorter));
  const future = new Date(clock + 120_000);
  await writeFile(file, sameSize);
  await utimes(file, future, future);
  assert.deepEqual(await sessionUsage(ids.a, directory), afterShrink, "Throttled before 30s.");
  clock += 30_001;
  const afterSameSize = await sessionUsage(ids.a, directory);
  assert.deepEqual(afterSameSize, await referenceUsage(file));
  assert.deepEqual(afterSameSize?.models, ["m3"]);

  // Rename-over with preserved size and mtime (new inode) invalidates immediately.
  const prevStat = await stat(file);
  const replaced = `${event(0, "session.start")}\n${record("m4", 4_000_000_000, 40, 4)}\n`;
  assert.equal(Buffer.byteLength(replaced), prevStat.size);
  const tmpFile = join(directory, ids.a, "events.jsonl.tmp");
  await writeFile(tmpFile, replaced);
  await utimes(tmpFile, prevStat.atime, prevStat.mtime);
  await rename(tmpFile, file);
  const afterRename = await sessionUsage(ids.a, directory);
  assert.deepEqual(afterRename, await referenceUsage(file));
  assert.deepEqual(afterRename?.models, ["m4"]);

  // Removal clears cache and returns null; recreating rebuilds cleanly.
  await rm(file);
  assert.equal(await sessionUsage(ids.a, directory), null);
  await writeFile(file, `${event(0, "session.start")}\n${record("m5", 5_000_000_000, 50, 5)}\n`);
  const afterRecreate = await sessionUsage(ids.a, directory);
  assert.deepEqual(afterRecreate, await referenceUsage(file));
  assert.deepEqual(afterRecreate?.models, ["m5"]);

  // Sparse file crossing >512 MiB cap invalidates immediately; returning below cap rebuilds from byte 0.
  await truncate(file, 512 * 1024 * 1024 + 1);
  assert.equal(await sessionUsage(ids.a, directory), null);
  await writeFile(file, `${event(0, "session.start")}\n${record("m6", 6_000_000_000, 60, 6)}\n`);
  const afterCapReturn = await sessionUsage(ids.a, directory);
  assert.deepEqual(afterCapReturn, await referenceUsage(file));
  assert.deepEqual(afterCapReturn?.models, ["m6"]);

  // Exact maxLogBytes equality is allowed; maxLogBytes + 1 is rejected.
  const exactContent = `${event(0, "session.start")}\n${record("m7", 1_000_000_000, 7, 1)}\n`;
  const exactBytes = Buffer.byteLength(exactContent);
  const capFile = join(directory, ids.b, "events.jsonl");
  await mkdir(join(directory, ids.b));
  await writeFile(capFile, exactContent);
  const exactReader = createLogReader({ maxLogBytes: exactBytes });
  assert.deepEqual(await exactReader.read(capFile), await referenceUsage(capFile));
  await appendFile(capFile, "\n");
  assert.equal(await exactReader.read(capFile), null);
});

test("incremental reader coalesces concurrent reads and retries cleanly after short read without partial commit", async (t) => {
  const { createLogReader } = await import("./usage.ts");
  const directory = await sessions(t, {
    [ids.a]: [event(0, "session.start"), record("m1", 1_000_000_000, 100, 10)],
  });
  const file = join(directory, ids.a, "events.jsonl");

  let clock = 1_700_000_000_000;
  let openCount = 0;
  let closeCount = 0;
  let failSecondChunk = false;

  const reader = createLogReader({
    chunkSize: 64,
    now: () => clock,
    open: async (path, flags) => {
      openCount += 1;
      const fh = await open(path, flags);
      let chunkIndex = 0;
      return {
        stat: () => fh.stat(),
        read: async (buf, offset, length, position) => {
          chunkIndex += 1;
          if (failSecondChunk && chunkIndex === 2) {
            return { bytesRead: 0 };
          }
          return fh.read(buf, offset, length, position);
        },
        close: async () => {
          closeCount += 1;
          await fh.close();
        },
      };
    },
  });

  // Concurrent cold misses issue a single open and return identical results.
  const concurrent = await Promise.all([reader.read(file), reader.read(file), reader.read(file)]);
  assert.equal(openCount, 1);
  assert.equal(closeCount, 1);
  const expectedInitial = await referenceUsage(file);
  for (const res of concurrent) assert.deepEqual(res, expectedInitial);

  // Append >64 bytes so incremental refresh needs multiple chunks, then inject a short read on chunk 2.
  await appendFile(file, `${record("m2", 2_000_000_000, 200, 20)}\n${event(5, "assistant.turn_end")}\n`);
  clock += 30_001;
  failSecondChunk = true;
  assert.equal(await reader.read(file), null);
  assert.equal(openCount, 2);
  assert.equal(closeCount, 2, "File handle must be closed on failure.");

  // Retry succeeds with exact totals and no partial commit or double-counting.
  failSecondChunk = false;
  const recovered = await reader.read(file);
  assert.deepEqual(recovered, await referenceUsage(file));
  assert.equal(recovered?.input_tokens, 300);
  assert.equal(openCount, 3);
  assert.equal(closeCount, 3);
});
