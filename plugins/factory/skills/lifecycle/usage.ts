import { stat } from "node:fs/promises";
import { join } from "node:path";
import { measureFile } from "./session-metrics.ts";
import { readSessions, resolveSessions, sessionID, workerCwds, workerUpperBound } from "./sessions.ts";
import type { SessionEntry, SessionTarget } from "./sessions.ts";

const maxLogBytes = 512 * 1024 * 1024;
const refreshMs = 30_000;
const readers = 4;
const maxCached = 1024;

export type Usage = {
  models: string[];
  credits: number | null;
  usd: number | null;
  input_tokens: number;
  output_tokens: number;
  active_minutes: number;
};

type WorkerInput = {
  session?: unknown;
  status?: string;
  name?: string | null;
  launched_at?: string;
  closed_at?: string;
  session_scan?: string;
};

type TaskInput = {
  id?: string;
  state?: string;
  updated_at?: string;
  worktree?: { path?: string } | null;
  workers: Record<string, WorkerInput | null | undefined>;
  history: { state?: string; at: string }[];
};

type RuleInput = {
  id: string;
  kind?: string;
  worker?: WorkerInput | null;
};

export type FactoryUsageOptions = {
  registry?: string;
  scanCacheMs?: number;
  now?: () => number;
};

export type UsageProof = {
  cacheable: boolean;
  files: string[];
  refreshAt: number | null;
};

type LogReadResult = {
  usage: Usage | null;
  cacheable: boolean;
  refreshAt: number | null;
};

// 1 AI credit = $0.01 (docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing).
// totalNanoAiu is 1e9 per credit: the log's costPerBatch for Claude Sonnet 5.5 input is 2e11
// nano AIU per 1M tokens, which is the published $2.00 per 1M tokens.
const usdPerCredit = 0.01;
const usdOf = (credits: number | null) => credits === null ? null : Math.round(credits * usdPerCredit * 1e4) / 1e4;

// Session logs are streamed once per file change, and a log that keeps growing is not read
// again for refreshMs. Only numbers and model names leave this module. The cache serves every
// factory file, so it is capped, and the oldest entry goes first, instead of tracking references.
const cache = new Map<string, { stamp: string; at: number; usage: Usage | null }>();
export const cacheSize = () => cache.size;
const reading = new Map<string, Promise<LogReadResult>>();

function remember(file: string, entry: { stamp: string; at: number; usage: Usage | null }) {
  cache.delete(file);
  cache.set(file, entry);
  if (cache.size > maxCached) cache.delete(cache.keys().next().value as string);
}

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code;

async function readLogWithProof(file: string, now: () => number = Date.now): Promise<LogReadResult> {
  let info;
  try {
    info = await stat(file, { bigint: true });
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return { usage: null, cacheable: true, refreshAt: null };
    return { usage: null, cacheable: false, refreshAt: null };
  }
  if (!info.isFile()) return { usage: null, cacheable: false, refreshAt: null };
  if (info.size > BigInt(maxLogBytes)) return { usage: null, cacheable: true, refreshAt: null };
  const stamp = `${info.dev.toString(36)}:${info.ino.toString(36)}:${info.size.toString(36)}:${info.mtimeNs.toString(36)}:${info.ctimeNs.toString(36)}`;
  const hit = cache.get(file);
  const current = now();
  if (hit) {
    if (hit.stamp === stamp) return { usage: hit.usage, cacheable: true, refreshAt: null };
    if (current >= hit.at && current - hit.at < refreshMs) {
      return { usage: hit.usage, cacheable: true, refreshAt: hit.at + refreshMs };
    }
  }
  if (!reading.has(file)) {
    reading.set(file, measureFile(file).then((metrics) => {
      const { usage } = metrics;
      const credits = usage.nano_aiu > 0 ? Math.round(usage.nano_aiu / 1e7) / 100 : null;
      const value = metrics.events === 0 ? null : {
        models: usage.models,
        credits,
        usd: usdOf(credits),
        input_tokens: usage.input_tokens,
        output_tokens: usage.output_tokens,
        active_minutes: metrics.wall_minutes,
      };
      remember(file, { stamp, at: now(), usage: value });
      return { usage: value, cacheable: true, refreshAt: null };
    }).catch(() => ({ usage: null, cacheable: false, refreshAt: null })).finally(() => reading.delete(file)));
  }
  return await (reading.get(file) as Promise<LogReadResult>);
}

export const sessionUsage = (session: unknown, directory: string) => {
  const id = sessionID(session);
  return id === null ? null : readLogWithProof(join(directory, id, "events.jsonl")).then((result) => result.usage);
};

function total(items: (Usage | null | undefined)[]): Usage | null {
  const found = items.filter((item): item is Usage => Boolean(item));
  if (!found.length) return null;
  // A partial credit sum would understate the cost, so mixed sessions fall back to tokens.
  const credited = found.every((item) => item.credits !== null);
  const credits = credited ? Math.round(found.reduce((sum, item) => sum + (item.credits as number), 0) * 100) / 100 : null;
  return {
    models: [...new Set(found.flatMap((item) => item.models))].sort(),
    credits,
    usd: usdOf(credits),
    input_tokens: found.reduce((sum, item) => sum + item.input_tokens, 0),
    output_tokens: found.reduce((sum, item) => sum + item.output_tokens, 0),
    active_minutes: Math.round(found.reduce((sum, item) => sum + item.active_minutes, 0) * 100) / 100,
  };
}

type Read = (id: string, directory: string) => Usage | null | undefined | Promise<Usage | null | undefined>;

// Per worker role usage and a task total; a missing or unreadable session is null.
// ended_at is null while the task is open, so the browser can keep counting.
export async function taskUsage(
  task: TaskInput,
  directory: string,
  read: Read = sessionUsage,
  inferred?: ReadonlyMap<string, string>,
) {
  const workers: Record<string, Usage | null | undefined> = {};
  const seen = new Map<string, Usage | null | undefined>();
  for (const [role, worker] of Object.entries(task.workers)) {
    if (!worker) continue;
    const id = sessionID(worker.session) ?? (task.id ? inferred?.get(`${task.id}:${role}`) ?? null : null);
    workers[role] = id === null ? null : await read(id, directory);
    if (id !== null) seen.set(id, workers[role]);
  }
  return {
    started_at: task.history[0].at,
    ended_at: task.state === "resolved" ? task.history.at(-1)!.at : null,
    workers,
    total: total([...seen.values()]),
  };
}

// Runs fn over items with at most `limit` calls in flight; results keep the order of items.
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R> | R): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const run = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return results;
}

export async function factoryUsageWithProof(
  data: { project?: string; updated_at?: string; tasks: (TaskInput & { id: string })[]; rules?: RuleInput[] },
  directory: string,
  options?: FactoryUsageOptions,
) {
  const now = options?.now ?? Date.now;
  const claimed = new Set<string>();
  const targets: SessionTarget[] = [];
  const consider = (
    worker: WorkerInput | null | undefined,
    key: string,
    role: string,
    owner: { task?: string; rule?: string },
    cwds: string[],
    history: readonly { state?: string; at: string }[],
  ) => {
    if (!worker) return;
    const id = sessionID(worker.session);
    if (id) {
      claimed.add(id);
      return;
    }
    if (!worker.launched_at) return;
    const since = Date.parse(worker.launched_at);
    if (Number.isNaN(since)) return;
    const until = workerUpperBound(worker.status, worker.closed_at, role, history, since);
    if (until === null) return;
    const frozen = worker.session_scan === "ambiguous" && !worker.name;
    targets.push({ key, role, owner, cwds, project: data.project, name: worker.name ?? undefined, since, until, frozen });
  };

  for (const task of data.tasks) {
    for (const [role, worker] of Object.entries(task.workers)) {
      consider(worker, `${task.id}:${role}`, role, { task: task.id }, workerCwds(role, task.worktree?.path), task.history);
    }
  }
  for (const rule of data.rules ?? []) {
    const role = rule.kind === "improve" ? "improver" : "producer";
    consider(rule.worker, `rule:${rule.id}`, role, { rule: rule.id }, [], []);
  }

  const activeInference = targets.some((target) => !target.frozen);
  const inferred = new Map<string, string>();
  if (activeInference) {
    let registry: SessionEntry[] | null = [];
    if (options?.registry) {
      try {
        registry = await readSessions(options.registry);
      } catch {
        // Keep usage working for explicitly recorded sessions if the registry cannot be read.
        registry = null;
      }
    }
    if (registry !== null) {
      const matches = await resolveSessions(directory, targets, { claimed, registry, cacheMs: options?.scanCacheMs ?? 0 });
      for (const [key, match] of matches) {
        if (match.session) inferred.set(key, match.session);
      }
    }
  }

  const ids = new Set<string>();
  for (const task of data.tasks) {
    for (const [role, worker] of Object.entries(task.workers)) {
      if (!worker) continue;
      const id = sessionID(worker.session) ?? inferred.get(`${task.id}:${role}`) ?? null;
      if (id) ids.add(id);
    }
  }
  const list = [...ids];
  const files = list.map((id) => join(directory, id, "events.jsonl"));
  const results = await mapLimit(files, readers, (file) => readLogWithProof(file, now));
  const measured = new Map(list.map((id, index) => [id, results[index].usage]));
  const read: Read = (id) => measured.get(id);
  const usage: Record<string, Awaited<ReturnType<typeof taskUsage>>> = {};
  for (const task of data.tasks) usage[task.id] = await taskUsage(task, directory, read, inferred);
  let refreshAt: number | null = null;
  let allCacheable = !activeInference;
  for (const result of results) {
    if (!result.cacheable) allCacheable = false;
    if (result.refreshAt !== null && (refreshAt === null || result.refreshAt < refreshAt)) {
      refreshAt = result.refreshAt;
    }
  }
  return {
    usage,
    proof: { cacheable: allCacheable, files, refreshAt } satisfies UsageProof,
  };
}

export async function factoryUsage(
  data: { project?: string; updated_at?: string; tasks: (TaskInput & { id: string })[]; rules?: RuleInput[] },
  directory: string,
  options?: FactoryUsageOptions,
) {
  return (await factoryUsageWithProof(data, directory, options)).usage;
}
