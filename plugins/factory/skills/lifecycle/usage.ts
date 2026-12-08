import { open, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  applyUsageEvent,
  cloneUsageAccumulator,
  createUsageAccumulator,
  parseEventLine,
  usageWallMinutes,
} from "./session-metrics.ts";
import type { UsageAccumulator } from "./session-metrics.ts";
import { readSessions, resolveSessions, sessionID, workerCwds, workerUpperBound } from "./sessions.ts";
import type { SessionEntry, SessionTarget } from "./sessions.ts";

const defaultMaxLogBytes = 512 * 1024 * 1024;
const defaultMaxTailBytes = 64 * 1024;
const defaultRefreshMs = 30_000;
const defaultChunkSize = 64 * 1024;
const readers = 4;
const defaultMaxCached = 1024;
const emptyBuffer = Buffer.alloc(0);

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

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code;

type FileStatLike = { dev: number; ino: number; size: number; mtimeMs: number };

type FileHandleLike = {
  stat(): Promise<FileStatLike>;
  read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
  close(): Promise<void>;
};

export type LogReaderOptions = {
  maxLogBytes?: number;
  maxTailBytes?: number;
  refreshMs?: number;
  maxCached?: number;
  chunkSize?: number;
  now?: () => number;
  stat?: (path: string) => Promise<FileStatLike>;
  open?: (path: string, flags: string) => Promise<FileHandleLike>;
};

type CacheEntry = {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  at: number;
  nextOffset: number;
  tail: Buffer;
  totals: UsageAccumulator;
  usage: Usage | null;
};

function projectUsage(acc: UsageAccumulator): Usage | null {
  if (acc.events === 0) return null;
  const credits = acc.usage.nano_aiu > 0 ? Math.round(acc.usage.nano_aiu / 1e7) / 100 : null;
  return {
    models: [...acc.models].sort(),
    credits,
    usd: usdOf(credits),
    input_tokens: acc.usage.input_tokens,
    output_tokens: acc.usage.output_tokens,
    active_minutes: usageWallMinutes(acc),
  };
}

function consumeLine(totals: UsageAccumulator, line: string): void {
  const parsed = parseEventLine(line);
  if (parsed === "empty" || parsed === "invalid" || parsed === "undated") return;
  applyUsageEvent(totals, parsed.event, parsed.at);
}

// Session logs are assumed append-only on the same inode. Only numbers and model names leave
// this module; each entry caches cumulative totals and a bounded uncommitted tail so refreshes
// read only newly appended bytes. Same-inode truncate-and-regrow past the old offset or in-place
// prefix rewrites combined with growth cannot be detected from file metadata alone.
export function createLogReader(options?: LogReaderOptions) {
  const maxLogBytes = options?.maxLogBytes ?? defaultMaxLogBytes;
  const maxTailBytes = options?.maxTailBytes ?? defaultMaxTailBytes;
  const refreshMs = options?.refreshMs ?? defaultRefreshMs;
  const maxCached = options?.maxCached ?? defaultMaxCached;
  const chunkSize = options?.chunkSize ?? defaultChunkSize;
  const defaultNow = options?.now ?? (() => Date.now());
  const statFile = options?.stat ?? stat;
  const openFile = options?.open ?? ((path: string, flags: string) => open(path, flags));

  const cache = new Map<string, CacheEntry>();
  const reading = new Map<string, Promise<LogReadResult>>();

  function remember(file: string, entry: CacheEntry) {
    cache.delete(file);
    cache.set(file, entry);
    if (cache.size > maxCached) cache.delete(cache.keys().next().value as string);
  }

  async function refresh(file: string, now: () => number): Promise<LogReadResult> {
    let info: FileStatLike;
    try {
      info = await statFile(file);
    } catch (error) {
      cache.delete(file);
      const code = errorCode(error);
      return { usage: null, cacheable: code === "ENOENT" || code === "ENOTDIR", refreshAt: null };
    }
    if (info.size > maxLogBytes) {
      cache.delete(file);
      return { usage: null, cacheable: true, refreshAt: null };
    }

    let hit = cache.get(file);
    if (hit && (hit.dev !== info.dev || hit.ino !== info.ino || info.size < hit.size || info.size < hit.nextOffset)) {
      cache.delete(file);
      hit = undefined;
    }
    if (hit) {
      if (hit.size === info.size && hit.mtimeMs === info.mtimeMs) {
        return { usage: hit.usage, cacheable: true, refreshAt: null };
      }
      const current = now();
      if (current >= hit.at && current - hit.at < refreshMs) {
        return { usage: hit.usage, cacheable: true, refreshAt: hit.at + refreshMs };
      }
    }

    let fh: FileHandleLike | null = null;
    try {
      fh = await openFile(file, "r");
      const opened = await fh.stat();
      if (opened.size > maxLogBytes) {
        cache.delete(file);
        return { usage: null, cacheable: true, refreshAt: null };
      }

      const cached = hit && hit.dev === opened.dev && hit.ino === opened.ino ? hit : null;
      if (cached && opened.size === cached.size && opened.mtimeMs === cached.mtimeMs) {
        return { usage: cached.usage, cacheable: true, refreshAt: null };
      }
      const incremental = cached !== null && opened.size > cached.size;
      const totals = incremental ? cloneUsageAccumulator(cached.totals) : createUsageAccumulator();
      const startOffset = incremental ? cached.nextOffset : 0;
      const endOffset = opened.size;
      const pendingChunks: Buffer[] = incremental && cached.tail.length > 0 ? [cached.tail] : [];
      let pendingBytes = incremental ? cached.tail.length : 0;

      if (startOffset < endOffset) {
        const buf = Buffer.allocUnsafe(Math.min(chunkSize, endOffset - startOffset));
        let pos = startOffset;
        while (pos < endOffset) {
          const toRead = Math.min(buf.length, endOffset - pos);
          const { bytesRead } = await fh.read(buf, 0, toRead, pos);
          if (bytesRead <= 0) throw new Error("short read");
          const chunk = buf.subarray(0, bytesRead);
          let lineStart = 0;
          let nextCR = chunk.indexOf(0x0d, 0);
          while (lineStart < bytesRead) {
            const nextLF = chunk.indexOf(0x0a, lineStart);
            let delim: number;
            if (nextCR !== -1 && (nextLF === -1 || nextCR < nextLF)) {
              delim = nextCR;
              nextCR = chunk.indexOf(0x0d, delim + 1);
            } else if (nextLF !== -1) {
              delim = nextLF;
            } else {
              break;
            }
            if (pendingChunks.length === 0) {
              if (delim > lineStart) consumeLine(totals, chunk.toString("utf8", lineStart, delim));
            } else {
              if (delim > lineStart) {
                pendingChunks.push(chunk.subarray(lineStart, delim));
                pendingBytes += delim - lineStart;
              }
              consumeLine(totals, Buffer.concat(pendingChunks, pendingBytes).toString("utf8"));
              pendingChunks.length = 0;
              pendingBytes = 0;
            }
            lineStart = delim + 1;
          }
          if (lineStart < bytesRead) {
            const rem = Buffer.from(chunk.subarray(lineStart, bytesRead));
            pendingChunks.push(rem);
            pendingBytes += rem.length;
          }
          pos += bytesRead;
        }
      }

      const afterFd = await fh.stat();
      if (afterFd.size < endOffset) throw new Error("post-read shrink");
      const afterPath = await statFile(file);
      if (afterPath.dev !== opened.dev || afterPath.ino !== opened.ino || afterPath.size < endOffset) {
        throw new Error("path changed during read");
      }

      let usage: Usage | null;
      let nextOffset = endOffset;
      let tail: Buffer = emptyBuffer;
      if (pendingBytes > 0) {
        const tailBuf = pendingChunks.length === 1 ? pendingChunks[0] : Buffer.concat(pendingChunks, pendingBytes);
        const parsedTail = parseEventLine(tailBuf.toString("utf8"));
        if (parsedTail !== "empty" && parsedTail !== "invalid" && parsedTail !== "undated") {
          const provisional = cloneUsageAccumulator(totals);
          applyUsageEvent(provisional, parsedTail.event, parsedTail.at);
          usage = projectUsage(provisional);
        } else {
          usage = projectUsage(totals);
        }
        if (pendingBytes <= maxTailBytes) {
          tail = tailBuf;
        } else {
          nextOffset = endOffset - pendingBytes;
        }
      } else {
        usage = projectUsage(totals);
      }

      remember(file, {
        dev: opened.dev,
        ino: opened.ino,
        size: opened.size,
        mtimeMs: opened.mtimeMs,
        at: now(),
        nextOffset,
        tail,
        totals,
        usage,
      });
      return { usage, cacheable: true, refreshAt: null };
    } catch {
      cache.delete(file);
      return { usage: null, cacheable: false, refreshAt: null };
    } finally {
      if (fh) await fh.close().catch(() => {});
    }
  }

  function readWithProof(file: string, clock?: () => number): Promise<LogReadResult> {
    const pending = reading.get(file);
    if (pending) return pending;
    const promise = refresh(file, clock ?? defaultNow).finally(() => reading.delete(file));
    reading.set(file, promise);
    return promise;
  }

  function read(file: string): Promise<Usage | null> {
    return readWithProof(file).then((result) => result.usage);
  }

  return { read, readWithProof, cacheSize: () => cache.size };
}

const defaultReader = createLogReader();
export const cacheSize = () => defaultReader.cacheSize();

export const sessionUsage = (session: unknown, directory: string) => {
  const id = sessionID(session);
  return id === null ? null : defaultReader.read(join(directory, id, "events.jsonl"));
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
  const results = await mapLimit(files, readers, (file) => defaultReader.readWithProof(file, now));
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
