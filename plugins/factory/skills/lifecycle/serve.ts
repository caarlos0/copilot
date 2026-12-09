import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import { access, constants as fsConstants, lstat, mkdir, readFile, readdir, realpath, rename, stat, unlink } from "node:fs/promises";
import { type AddressInfo } from "node:net";
import { homedir, networkInterfaces } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";
import writeFileAtomic from "write-file-atomic";
import {
  briefName as checkBriefName, countByState, deriveTaskFromText, isObject, maxAttachmentBytes,
  maxTaskAttachments, maxTaskRequestLength, modelRoles, uniqueTaskId, validate,
} from "./factory-data.ts";
import type { Factory, Worker } from "./factory-data.ts";
import { archiveDirectory, attachmentsDirectory, readArchive } from "./archive.ts";
import { attentionExpireMs, resolveAttention, scanStamp, sendAnswer, sessionWakeState, wakePane } from "./attention.ts";
import type { AttentionItem } from "./attention.ts";
import { eventsFile, resolveFactory, waiterExitRemainingMs, waiterPid } from "./broker.ts";
import { ConflictError } from "./conflict.ts";
import { lockOwner, lockPath } from "./gate.ts";
import { update } from "./tasks.ts";
import { decideProposal, scanProposals } from "./proposals.ts";
import type { Proposal } from "./proposals.ts";
import { registryFile, sessionID, sessionStateDirectory } from "./sessions.ts";
import { causeTaskId, causeTaskValues, dismissStop, scanStops, stopStatus } from "./stops.ts";
import { factoryUsageWithProof } from "./usage.ts";
import { candidates, readJSON, stateDirectories } from "./state-dir.ts";

const factoryFile = /-factory\.json$/i;
const maxBody = 16384;
const tokenPattern = /^[\w.~-]{16,}$/;
const pendingAttachmentName = /^pending-[a-f0-9]{16}\.(png|jpg|gif|webp)$/;
const attachmentExtensions: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
};

function matchesImageSignature(buffer: Buffer, mime: string) {
  if (mime === "image/png") {
    return buffer.length >= 8 &&
      buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 &&
      buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a;
  }
  if (mime === "image/jpeg") {
    return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (mime === "image/gif") {
    if (buffer.length < 6) return false;
    const head = buffer.subarray(0, 6).toString("ascii");
    return head === "GIF87a" || head === "GIF89a";
  }
  if (mime === "image/webp") {
    return buffer.length >= 12 &&
      buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
      buffer.subarray(8, 12).toString("ascii") === "WEBP";
  }
  return false;
}

type Options = { help?: boolean; directory?: string; port: string; host: string; token?: string };
export type ServeHooks = {
  now?: () => number;
  onBeforeCommitSnapshot?: () => void | Promise<void>;
};
type Directory = { configured: string; directory: string };
type Entry = { file: string; target: string; tag: string; stamp: string };
type Listing = Entry | { file: string; error: unknown };
type Body = string | Buffer | object;
type Json = Record<string, any>;
type BriefDirEntryType = "file" | "dir" | "other";
type BriefDirIndex = {
  dirPath: string;
  stamp: string;
  status: "ok" | "missing" | "fallback";
  entries: Map<string, BriefDirEntryType>;
  lower: Set<string>;
  hasNonAscii: boolean;
};
type BriefIndex = {
  rootsKey: string;
  roots: [BriefDirIndex, BriefDirIndex][];
  dirStamps: [string, string][];
};
type ViewSnapshot = {
  file: string;
  target: string;
  factoryStamp: string;
  brokerPath: string;
  brokerStamp: string;
  sessionStamps: [string, string][];
  briefRootsKey: string;
  briefDirStamps: [string, string][];
  builtAt: number;
  expiresAt: number | null;
  tag: string;
  bodyText: string;
};

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code;
const errorMessage = (error: unknown) => (error as Error).message;

function formatStatStamp(info: {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}) {
  const kind = info.isFile() ? "f" : info.isDirectory() ? "d" : info.isSymbolicLink() ? "l" : "o";
  return `${kind}:${info.dev.toString(36)}:${info.ino.toString(36)}:${info.size.toString(36)}:${info.mtimeNs.toString(36)}:${info.ctimeNs.toString(36)}`;
}

async function statFileStamp(path: string): Promise<string> {
  try {
    return formatStatStamp(await stat(path, { bigint: true }));
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return "missing";
    throw error;
  }
}

async function lstatDirStamp(path: string): Promise<string> {
  try {
    return formatStatStamp(await lstat(path, { bigint: true }));
  } catch (error) {
    if (errorCode(error) === "ENOENT") return "missing";
    throw error;
  }
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R> | R): Promise<R[]> {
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

const bracket = (host: string) => (host.includes(":") ? `[${host}]` : host);
const isWildcard = (host: string) => host === "0.0.0.0" || host === "::";
const isLoopback = (host: string) => host === "localhost" || host === "::1" || /^127\./.test(host);

function lanAddresses() {
  return Object.values(networkInterfaces()).flat()
    .filter((entry) => entry && entry.family === "IPv4" && !entry.internal)
    .map((entry) => entry!.address);
}

const digest = (value: string) => createHash("sha256").update(value).digest();
const sameToken = (value: unknown, expected: string) =>
  typeof value === "string" && timingSafeEqual(digest(value), digest(expected));

// Reuses the token in the file so a restart keeps the phone's cookie valid. A missing,
// empty, or corrupt file gets a new token, written whole (mode 0600) and renamed into place.
async function persistedToken(path: string) {
  try {
    const saved = (await readFile(path, "utf8")).trim();
    if (tokenPattern.test(saved)) return saved;
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
  const token = randomBytes(24).toString("base64url");
  await writeFileAtomic(path, `${token}\n`, { mode: 0o600 });
  return token;
}

class HttpError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function serve(argv: string[]) {
  let options: Options;
  try {
    options = parseArgs({
      args: argv,
      options: {
        help: { type: "boolean", short: "h" },
        directory: { type: "string" },
        port: { type: "string", default: "8766" },
        host: { type: "string", default: "127.0.0.1" },
        token: { type: "string" },
      },
    }).values;
    if (!/^\d+$/.test(options.port) || Number(options.port) > 65535) {
      throw new Error("--port must be an integer from 0 to 65535.");
    }
    options.host = options.host.toLowerCase();
    if (options.token !== undefined && !tokenPattern.test(options.token)) {
      throw new Error("--token must be at least 16 characters from A-Z a-z 0-9 . _ ~ -");
    }
  } catch (error) {
    console.error(`${errorMessage(error)}\nRun with --help for usage.`);
    process.exitCode = 2;
    return;
  }
  if (options.help) {
    console.log(`Serve the factory dashboard on 127.0.0.1 (no token) or on --host (token required).

Usage: node factory.mjs serve [--directory PATH] [--port PORT] [--host ADDR] [--token TOKEN]
       bun factory.mjs serve [--directory PATH] [--port PORT] [--host ADDR] [--token TOKEN]

  --directory PATH  Use only this state directory. Default: both
                    ~/.local/state/copilot-factory and the legacy
                    ~/.local/state/copilot-coordinator, if they exist.
                    The new directory wins when a name is in both.
  --port PORT       Port to listen on (default: 8766; 0 chooses a free port)
  --host ADDR       Address to bind (default: 127.0.0.1). A non-loopback address,
                    such as 0.0.0.0, makes every request need an access token.
                    The page uses plain HTTP, so the token travels in clear text.
                    Use only a trusted network.
  --token TOKEN     Access token for a non-loopback --host (at least 16 characters
                    from A-Z a-z 0-9 . _ ~ -). Default: a random token. The server
                    saves it (mode 0600) as dashboard-token in the state directory
                    and uses it again at the next start. The server does not save a
                    --token value. A loopback host ignores the token.
  -h, --help        Show this help

Open the printed HTTP URL. The page lists every <owner.repo>-factory.json in the directories.
To stop the server, press Ctrl+C. The server needs no packages.
An invalid argument gives exit code 2. A startup failure gives exit code 1.`);
    return;
  }

  const started = await startServer(options);
  if (!started.requireToken) {
    console.log(`http://127.0.0.1:${started.port}/`);
  } else {
    const addresses = isWildcard(options.host) ? lanAddresses() : [options.host];
    for (const addr of addresses.length ? addresses : ["127.0.0.1"]) {
      console.log(`http://${bracket(addr)}:${started.port}/?token=${started.token}`);
    }
    console.log("The page uses plain HTTP. The token travels in clear text on this network. Use only a trusted network.");
  }
  process.on("SIGINT", () => started.server.close(() => { process.exitCode = 130; }));
  process.on("SIGTERM", () => started.server.close());
}

export async function startServer(options: Options, hooks: ServeHooks = {}) {
  const now = hooks.now ?? Date.now;
  const stats = { builds: 0, cacheHits: 0, serializes: 0, compresses: 0 };

  // An explicit --directory means only that directory. Otherwise a file may live
  // in either state directory, and the first one that has it (the new one) wins.
  // A directory that does not exist yet is skipped, and found when it appears.
  const checked = options.directory ? [resolve(options.directory)] : candidates(homedir());
  let directories: Directory[] = [];
  async function resolveDirectories() {
    const found: Directory[] = [];
    for (const configured of options.directory ? checked : stateDirectories()) {
      try {
        found.push({ configured, directory: await realpath(configured) });
      } catch (error) {
        if (errorCode(error) !== "ENOENT") throw error;
      }
    }
    directories = found;
  }
  await resolveDirectories();
  if (!directories.length) throw new Error(`No state directory exists. Checked: ${checked.join(", ")}`);
  const assets = dirname(fileURLToPath(import.meta.url));

  // `folder` names the one subdirectory, `briefs`, that holds task briefs.
  async function localFile(value: string | null, folder = "") {
    if (!value || value.includes("\0")) throw new HttpError(400, "A filename is required.");
    for (const { configured, directory } of directories) {
      const candidate = resolve(configured, folder, value);
      if (dirname(candidate) !== join(directory, folder) && dirname(candidate) !== join(configured, folder)) {
        throw new HttpError(403, "File must be directly inside the configured state directory.");
      }
      let target: string;
      try {
        target = await realpath(candidate);
      } catch (error) {
        if (errorCode(error) === "ENOENT") continue;
        throw error;
      }
      if (dirname(target) !== join(directory, folder) || !(await stat(target)).isFile()) {
        throw new HttpError(403, "File must be a regular file inside the state directory.");
      }
      return target;
    }
    throw new HttpError(404, `${value} is not in the state directory.`);
  }

  // Parsed and validated factories by real path. The stamp changes on every write
  // (dev, ino, size, mtimeNs, ctimeNs).
  const parsed = new Map<string, { stamp: string; data: Factory }>();

  async function factoryTag(file: string | null): Promise<Entry> {
    if (!file || !factoryFile.test(file) || file.includes("/")) {
      throw new HttpError(400, "Choose a <owner.repo>-factory.json file.");
    }
    const target = await localFile(file);
    const info = await stat(target, { bigint: true });
    const tag = `"${[info.mtimeNs, info.size, info.ino].map((value) => value.toString(36)).join("-")}"`;
    const stamp = formatStatStamp(info);
    return { file, target, tag, stamp };
  }

  async function readFactory({ file, target, stamp }: Entry): Promise<Factory> {
    const cached = parsed.get(target);
    if (cached?.stamp === stamp) return cached.data;
    const data: Factory = JSON.parse(await readFile(target, "utf8"));
    try {
      validate(data);
    } catch (error) {
      throw new HttpError(400, `${file}: ${errorMessage(error)}`);
    }
    parsed.set(target, { stamp, data });
    return data;
  }

  // One scan per file at a time, so two polls never record the same resolution twice. A scan is
  // reused while the factory, events log, and waiting session logs keep their stamps, before the
  // next 24h expiry, and for at most a minute: the pane check depends on Rex.
  const scans = new Map<string, Promise<AttentionItem[]>>();
  const scanned = new Map<string, {
    at: number;
    factoryStamp: string;
    expiresAt: number | null;
    sessions: string[];
    stamp: string;
    open: AttentionItem[];
  }>();
  const scanTtlMs = 60_000;
  function pendingAttention(target: string, factoryStamp?: string) {
    if (!scans.has(target)) {
      scans.set(target, (async () => {
        const currentNow = now();
        const effectiveFactoryStamp = factoryStamp ?? await statFileStamp(target);
        const last = scanned.get(target);
        if (
          last &&
          last.factoryStamp === effectiveFactoryStamp &&
          currentNow >= last.at &&
          currentNow - last.at < scanTtlMs &&
          (last.expiresAt === null || currentNow < last.expiresAt) &&
          last.stamp === await scanStamp(target, last.sessions)
        ) {
          return last.open;
        }
        const preBrokerStamp = await statFileStamp(eventsFile(target));
        const { open, resolved } = await resolveAttention(target, { source: "attention", now: currentNow });
        const sessions = [...new Set(open.map((item) => item.session))];
        const postBrokerStamp = await statFileStamp(eventsFile(target));
        if (resolved.length === 0 && postBrokerStamp === preBrokerStamp) {
          let expiresAt: number | null = null;
          for (const item of open) {
            const at = Date.parse(item.at);
            if (Number.isFinite(at)) {
              const boundary = at + attentionExpireMs + 1;
              if (expiresAt === null || boundary < expiresAt) expiresAt = boundary;
            }
          }
          scanned.set(target, {
            at: currentNow,
            factoryStamp: effectiveFactoryStamp,
            expiresAt,
            sessions,
            stamp: await scanStamp(target, sessions),
            open,
          });
        } else {
          scanned.delete(target);
        }
        return open;
      })().finally(() => scans.delete(target)));
    }
    return scans.get(target)!;
  }

  // Open improve proposals, reread only when the events log changes stamp.
  const proposalScans = new Map<string, { stamp: string; open: Proposal[] }>();
  async function openProposals(target: string) {
    const brokerPath = eventsFile(target);
    const preStamp = await statFileStamp(brokerPath);
    const cached = proposalScans.get(target);
    if (cached?.stamp === preStamp) return cached.open;
    const open = (await scanProposals(target)).open;
    const postStamp = await statFileStamp(brokerPath);
    if (postStamp === preStamp) proposalScans.set(target, { stamp: preStamp, open });
    else proposalScans.delete(target);
    return open;
  }

  // Stops of the last 30 days, newest first, at most 50.
  const stopWindowMs = 30 * 24 * 60 * 60 * 1000;
  const stopLimit = 50;
  async function recentStops(target: string, data: Factory, currentNow = now()) {
    const since = currentNow - stopWindowMs;
    return (await scanStops(target, data))
      .filter((stop) => Date.parse(stop.at) >= since)
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
      .slice(0, stopLimit);
  }

  // The coordinator records only `result` in a worker record, so the brief of a worker is the first
  // name whose file exists: a recorded `brief`, the convention <project>-<task>-<role>-brief.md, or
  // the brief of the task itself, `briefs/<task>.md` (also key `task`, so a task without worker
  // records, as most resolved tasks, still has its link). The map has the briefs whose file still
  // exists, so the dashboard shows no link for one that `factory.mjs archive clean` deleted.
  const taskBriefName = (task: { id: string }) => `briefs/${task.id}.md`;
  const briefNames = (file: string, task: { id: string }, role: string, worker: Worker) => [
    ...worker.brief ? [worker.brief] : [],
    `${file.replace(factoryFile, "")}-${task.id}-${role}-brief.md`,
    taskBriefName(task),
  ];
  const briefFile = (name: string) => name.startsWith("briefs/") ? localFile(name.slice("briefs/".length), "briefs") : localFile(name);

  async function existingBrief(name: string) {
    try {
      checkBriefName(name);
      await briefFile(name);
      return true;
    } catch {
      return false;
    }
  }

  const currentBriefRootsKey = () => directories.map(({ configured, directory }) => `${configured}\0${directory}`).join("\n");
  const nonAscii = /[^\x00-\x7f]/;
  const briefDirCache = new Map<string, BriefDirIndex>();

  async function indexBriefDir(configured: string, directory: string, folder: "" | "briefs"): Promise<BriefDirIndex> {
    const dirPath = folder ? join(configured, folder) : configured;
    const expected = folder ? join(directory, folder) : directory;
    const miss = (status: "missing" | "fallback", stamp = ""): BriefDirIndex => {
      briefDirCache.delete(expected);
      return { dirPath: expected, stamp, status, entries: new Map(), lower: new Set(), hasNonAscii: false };
    };
    let stamp = "";
    try {
      if (folder) {
        const info = await lstat(dirPath, { bigint: true });
        stamp = formatStatStamp(info);
        if (info.isSymbolicLink() || !info.isDirectory()) return miss("fallback", stamp);
      }
      if (await realpath(dirPath) !== expected) return miss("fallback", stamp);
      if (!folder) {
        const info = await stat(dirPath, { bigint: true });
        stamp = formatStatStamp(info);
        if (!info.isDirectory()) return miss("fallback", stamp);
      }
      await access(dirPath, fsConstants.X_OK);
    } catch (error) {
      return errorCode(error) === "ENOENT" ? miss("missing", "missing") : miss("fallback", stamp);
    }
    const cached = briefDirCache.get(expected);
    if (cached && cached.stamp === stamp) return cached;
    try {
      const entries = new Map<string, BriefDirEntryType>();
      const lower = new Set<string>();
      let hasNonAscii = false;
      for (const dirent of await readdir(dirPath, { withFileTypes: true })) {
        if (dirent.isFile()) entries.set(dirent.name, "file");
        else if (dirent.isDirectory()) entries.set(dirent.name, "dir");
        else entries.set(dirent.name, "other");
        lower.add(dirent.name.toLowerCase());
        if (!hasNonAscii && nonAscii.test(dirent.name)) hasNonAscii = true;
      }
      const indexed: BriefDirIndex = { dirPath: expected, stamp, status: "ok", entries, lower, hasNonAscii };
      briefDirCache.set(expected, indexed);
      return indexed;
    } catch (error) {
      return errorCode(error) === "ENOENT" ? miss("missing", "missing") : miss("fallback", stamp);
    }
  }

  async function buildBriefIndex(): Promise<BriefIndex> {
    const rootsKey = currentBriefRootsKey();
    const active = new Set<string>();
    const roots = await Promise.all(directories.map(async ({ configured, directory }): Promise<[BriefDirIndex, BriefDirIndex]> => {
      active.add(directory);
      active.add(join(directory, "briefs"));
      return [
        await indexBriefDir(configured, directory, ""),
        await indexBriefDir(configured, directory, "briefs"),
      ];
    }));
    for (const key of briefDirCache.keys()) {
      if (!active.has(key)) briefDirCache.delete(key);
    }
    const dirStamps: [string, string][] = [];
    for (const [rootDir, briefsDir] of roots) {
      dirStamps.push([rootDir.dirPath, rootDir.stamp], [briefsDir.dirPath, briefsDir.stamp]);
    }
    return { rootsKey, roots, dirStamps };
  }

  async function taskBriefsWithIndex(file: string, data: Factory, index: BriefIndex) {
    const checked = new Map<string, boolean>();
    let allCacheable = index.roots.every(([rootDir, briefsDir]) =>
      rootDir.status !== "fallback" && briefsDir.status !== "fallback");

    const classify = (name: string): boolean | "fallback" => {
      try {
        checkBriefName(name);
      } catch {
        return false;
      }
      const isSub = name.startsWith("briefs/");
      const base = isSub ? name.slice("briefs/".length) : name;
      const folderIndex = isSub ? 1 : 0;
      let lower: string | undefined;
      for (const root of index.roots) {
        const dir = root[folderIndex];
        if (dir.status === "fallback") return "fallback";
        if (dir.status === "missing") continue;
        const kind = dir.entries.get(base);
        if (kind === "file") return true;
        if (kind === "dir") return false;
        if (kind === "other") return "fallback";
        lower ??= base.toLowerCase();
        if (dir.lower.has(lower) || dir.hasNonAscii) return "fallback";
      }
      return false;
    };

    const briefs: Record<string, Record<string, string>> = {};
    for (const task of data.tasks) {
      const roles: [string, string[]][] = Object.entries(task.workers)
        .flatMap(([role, worker]) => worker ? [[role, briefNames(file, task, role, worker)]] : []);
      roles.push(["task", [taskBriefName(task)]]);
      for (const [role, names] of roles) {
        for (const name of names) {
          let exists = checked.get(name);
          if (exists === undefined) {
            const verdict = classify(name);
            if (verdict === "fallback") {
              allCacheable = false;
              exists = await existingBrief(name);
            } else {
              exists = verdict;
            }
            checked.set(name, exists);
          }
          if (exists) {
            (briefs[task.id] ??= {})[role] = name;
            break;
          }
        }
      }
    }
    return { briefs, cacheable: allCacheable };
  }

  // Bounded validated view+body+ETag snapshot cache keyed by (requested filename, real target).
  const maxViewSnapshots = 32;
  const viewSnapshots = new Map<string, ViewSnapshot>();
  const viewBuilds = new Map<string, Promise<void>>();

  function storeSnapshot(key: string, snapshot: ViewSnapshot) {
    viewSnapshots.delete(key);
    viewSnapshots.set(key, snapshot);
    if (viewSnapshots.size > maxViewSnapshots) {
      viewSnapshots.delete(viewSnapshots.keys().next().value as string);
    }
  }

  async function isSnapshotValid(snapshot: ViewSnapshot, entry: Entry, currentNow: number): Promise<boolean> {
    if (snapshot.factoryStamp !== entry.stamp) return false;
    if (currentNow < snapshot.builtAt) return false;
    if (snapshot.expiresAt !== null && currentNow >= snapshot.expiresAt) return false;
    if (snapshot.briefRootsKey !== currentBriefRootsKey()) return false;
    try {
      if (await statFileStamp(snapshot.brokerPath) !== snapshot.brokerStamp) return false;
      const dirStamps = await Promise.all(snapshot.briefDirStamps.map(([path]) => lstatDirStamp(path)));
      for (let i = 0; i < dirStamps.length; i++) {
        if (dirStamps[i] !== snapshot.briefDirStamps[i][1]) return false;
      }
      if (snapshot.sessionStamps.length > 0) {
        const logStamps = await mapLimit(snapshot.sessionStamps, 8, ([path]) => statFileStamp(path));
        for (let i = 0; i < logStamps.length; i++) {
          if (logStamps[i] !== snapshot.sessionStamps[i][1]) return false;
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  function explicitSessionLogPaths(data: Factory, sessionDir: string): string[] {
    const ids = new Set<string>();
    for (const task of data.tasks) {
      for (const worker of Object.values(task.workers)) {
        if (!worker) continue;
        const id = sessionID(worker.session);
        if (id) ids.add(id);
      }
    }
    return [...ids].map((id) => join(sessionDir, id, "events.jsonl"));
  }

  // Pending attention items, oldest first. They live in the events log and the session logs, so the
  // tag covers them too: a change there refreshes the browser even when the factory file is the same.
  // The scan also records the items it finds closed (answered, pane gone, expired), so they
  // clear without waiting for a reconcile run. Open improve proposals ride along as `proposals`, recorded stops as `stops`, and per task usage from the session logs as `usage`, and the existing worker briefs as `briefs`.
  async function buildFactoryView(entry: Entry, viewKey: string) {
    stats.builds++;
    const builtAt = now();
    const brokerPath = eventsFile(entry.target);
    let cacheable = true;
    let preBrokerStamp = "";
    try {
      preBrokerStamp = await statFileStamp(brokerPath);
    } catch {
      cacheable = false;
    }
    const briefIndex = await buildBriefIndex();
    const data = await readFactory(entry);
    const sessionDir = sessionStateDirectory();
    const preUsagePaths = explicitSessionLogPaths(data, sessionDir);
    const preSessionStampMap = new Map<string, string>();
    if (cacheable && preUsagePaths.length > 0) {
      try {
        const stamps = await mapLimit(preUsagePaths, 8, (path) => statFileStamp(path));
        for (let i = 0; i < preUsagePaths.length; i++) preSessionStampMap.set(preUsagePaths[i], stamps[i]);
      } catch {
        cacheable = false;
      }
    }

    const attention = (await pendingAttention(entry.target, entry.stamp))
      .map(({ id, session, kind, text, options, role, pane, rex_session, task, title, worker, at }) =>
        ({ id, session, kind, text, options, role, pane, rex_session: rex_session ?? null, task, title, worker, at }))
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    if (attention.some((item) => item.pane !== null)) cacheable = false;

    const proposals = await openProposals(entry.target);
    const stops = await recentStops(entry.target, data, builtAt);
    const { usage, proof: usageProof } = await factoryUsageWithProof(data, sessionDir, {
      registry: registryFile(entry.target),
      scanCacheMs: 5_000,
      now,
    });
    if (!usageProof.cacheable) cacheable = false;

    const { briefs, cacheable: briefsCacheable } = await taskBriefsWithIndex(entry.file, data, briefIndex);
    if (!briefsCacheable) cacheable = false;

    const digest = createHash("sha1").update(JSON.stringify([attention, proposals, stops, usage, briefs])).digest("base64url");
    const tag = `${entry.tag.slice(0, -1)}-${digest}"`;
    stats.serializes++;
    const bodyText = JSON.stringify({ ...data, attention, proposals, stops, usage, briefs });

    let expiresAt: number | null = usageProof.refreshAt;
    const minExpiry = (boundary: number) => {
      if (expiresAt === null || boundary < expiresAt) expiresAt = boundary;
    };
    for (const stop of stops) {
      const at = Date.parse(stop.at);
      if (Number.isFinite(at)) minExpiry(at + stopWindowMs + 1);
    }
    for (const item of attention) {
      const at = Date.parse(item.at);
      if (Number.isFinite(at)) minExpiry(at + attentionExpireMs + 1);
    }

    // Add any waiting attention session logs to the tracked session stamp set before post-check.
    const allSessionPaths = new Set<string>(usageProof.files);
    for (const item of attention) {
      if (/^[\w-]+$/.test(item.session)) allSessionPaths.add(join(sessionDir, item.session, "events.jsonl"));
    }
    if (cacheable) {
      const newPaths = [...allSessionPaths].filter((path) => !preSessionStampMap.has(path));
      if (newPaths.length > 0) {
        try {
          const stamps = await mapLimit(newPaths, 8, (path) => statFileStamp(path));
          for (let i = 0; i < newPaths.length; i++) preSessionStampMap.set(newPaths[i], stamps[i]);
        } catch {
          cacheable = false;
        }
      }
    }

    if (hooks.onBeforeCommitSnapshot) await hooks.onBeforeCommitSnapshot();

    if (cacheable) {
      try {
        const postNow = now();
        const postFactoryStamp = await statFileStamp(entry.target);
        const postBrokerStamp = await statFileStamp(brokerPath);
        const postDirStamps = await Promise.all(briefIndex.dirStamps.map(([path]) => lstatDirStamp(path)));
        const dirsMatch = briefIndex.rootsKey === currentBriefRootsKey() &&
          postDirStamps.every((stamp, index) => stamp === briefIndex.dirStamps[index][1]);
        const trackedSessions = [...allSessionPaths];
        const postSessionStamps = trackedSessions.length > 0
          ? await mapLimit(trackedSessions, 8, (path) => statFileStamp(path))
          : [];
        const sessionsMatch = postSessionStamps.every((stamp, index) =>
          stamp === preSessionStampMap.get(trackedSessions[index]));
        if (
          postNow >= builtAt &&
          (expiresAt === null || postNow < expiresAt) &&
          postFactoryStamp === entry.stamp &&
          postBrokerStamp === preBrokerStamp &&
          dirsMatch &&
          sessionsMatch
        ) {
          storeSnapshot(viewKey, {
            file: entry.file,
            target: entry.target,
            factoryStamp: entry.stamp,
            brokerPath,
            brokerStamp: preBrokerStamp,
            sessionStamps: trackedSessions.map((path, index) => [path, postSessionStamps[index]]),
            briefRootsKey: briefIndex.rootsKey,
            briefDirStamps: briefIndex.dirStamps,
            builtAt,
            expiresAt,
            tag,
            bodyText,
          });
        } else {
          viewSnapshots.delete(viewKey);
        }
      } catch {
        viewSnapshots.delete(viewKey);
      }
    } else {
      viewSnapshots.delete(viewKey);
    }

    return { tag, body: () => bodyText };
  }

  async function factoryView(file: string | null) {
    await resolveDirectories();
    let entry = await factoryTag(file);
    let viewKey = `${entry.file}\0${entry.target}`;
    const existing = viewSnapshots.get(viewKey);
    if (existing && await isSnapshotValid(existing, entry, now())) {
      storeSnapshot(viewKey, existing);
      stats.cacheHits++;
      return { entry, viewKey, tag: existing.tag, body: () => existing.bodyText };
    }
    const inflight = viewBuilds.get(viewKey);
    if (inflight) {
      await inflight.catch(() => undefined);
      await resolveDirectories();
      entry = await factoryTag(file);
      viewKey = `${entry.file}\0${entry.target}`;
      const refreshed = viewSnapshots.get(viewKey);
      if (refreshed && await isSnapshotValid(refreshed, entry, now())) {
        storeSnapshot(viewKey, refreshed);
        stats.cacheHits++;
        return { entry, viewKey, tag: refreshed.tag, body: () => refreshed.bodyText };
      }
    }
    let built!: { tag: string; body: () => string };
    const promise = buildFactoryView(entry, viewKey).then((result) => {
      built = result;
    });
    viewBuilds.set(viewKey, promise);
    try {
      await promise;
    } finally {
      if (viewBuilds.get(viewKey) === promise) viewBuilds.delete(viewKey);
    }
    return { entry, viewKey, tag: built.tag, body: built.body };
  }

  async function loadFactory(file: string | null) {
    return readFactory(await factoryTag(file));
  }

  // A state directory can hold tens of thousands of scratch files, so its listing is reread only
  // when the directory mtime changes. The mtime is read before the listing, so a change in between
  // leaves an older stamp and the next call rereads.
  const listings = new Map<string, { mtimeMs: number; names: string[] }>();
  async function factoryNamesIn(directory: string) {
    const { mtimeMs } = await stat(directory);
    const cached = listings.get(directory);
    if (cached?.mtimeMs === mtimeMs) return cached.names;
    const names: string[] = [];
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if ((!entry.isFile() && !entry.isSymbolicLink()) || !factoryFile.test(entry.name) ||
          entry.name.startsWith(".")) continue;
      names.push(entry.name);
    }
    listings.set(directory, { mtimeMs, names });
    return names;
  }

  async function factoryNames() {
    await resolveDirectories();
    const names = new Set<string>();
    for (const { directory } of directories) {
      for (const name of await factoryNamesIn(directory)) names.add(name);
    }
    return [...names].sort();
  }

  // The listing tag covers every file, valid or not, so a change to a broken file is seen too.
  async function listingTags() {
    const entries = await Promise.all((await factoryNames()).map(async (file): Promise<Listing> => {
      try {
        return await factoryTag(file);
      } catch (error) {
        return { file, error };
      }
    }));
    const tag = createHash("sha1").update(JSON.stringify(entries.map((entry) =>
      [entry.file, "tag" in entry ? entry.tag : errorMessage(entry.error)]))).digest("base64url");
    return { entries, tag: `"${tag}"` };
  }

  async function listFactories(entries: Listing[]) {
    const factories = [];
    const errors = [];
    for (const entry of entries) {
      try {
        if ("error" in entry) throw entry.error;
        const data = await readFactory(entry);
        factories.push({
          file: entry.file,
          id: data.id,
          project: data.project,
          goal: data.goal,
          status: data.status,
          updated_at: data.updated_at,
          task_count: data.tasks.length,
          counts: countByState(data.tasks),
        });
      } catch (error) {
        errors.push({ file: entry.file, error: errorMessage(error) });
      }
    }
    factories.sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at) ||
      a.file.localeCompare(b.file));
    errors.sort((a, b) => a.file.localeCompare(b.file));
    return { directories: directories.map(({ directory }) => directory), factories, errors };
  }

  function send(
    response: ServerResponse, status: number, body: Body, type = "application/json; charset=utf-8",
    headers: Record<string, string> = {},
  ) {
    response.writeHead(status, {
      "Content-Type": type,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...headers,
    });
    response.end(typeof body === "object" && !Buffer.isBuffer(body) ? JSON.stringify(body) : body);
  }

  const acceptsGzip = (request: IncomingMessage) => (request.headers["accept-encoding"] ?? "").split(",").some((part) => {
    const [name, ...params] = part.trim().toLowerCase().split(";");
    return name === "gzip" && !params.some((param) => /^\s*q=0(\.0*)?\s*$/.test(param));
  });

  // The latest compressed body per resource: a changed tag compresses once, not once per request.
  // The body is built only when the identity response or a new compression needs it.
  const maxCompressed = 64;
  const compressed = new Map<string, { tag: string; gzip: Buffer }>();

  async function sendBody(
    request: IncomingMessage, response: ServerResponse, key: string, tag: string,
    body: () => Body | Promise<Body>, type?: string, headers: Record<string, string> = {},
  ) {
    headers = { ...headers, Vary: "Accept-Encoding" };
    if (!acceptsGzip(request)) return send(response, 200, await body(), type, headers);
    let entry = compressed.get(key);
    if (entry?.tag !== tag) {
      const data = await body();
      stats.compresses++;
      entry = { tag, gzip: gzipSync(typeof data === "object" && !Buffer.isBuffer(data) ? JSON.stringify(data) : data, { level: 1 }) };
      compressed.delete(key);
      compressed.set(key, entry);
      if (compressed.size > maxCompressed) compressed.delete(compressed.keys().next().value as string);
    }
    send(response, 200, entry.gzip, type, { ...headers, "Content-Encoding": "gzip" });
  }

  async function sendAsset(request: IncomingMessage, response: ServerResponse, name: string, type: string) {
    const body = await readFile(join(assets, name));
    await sendBody(request, response, name, createHash("sha1").update(body).digest("base64url"), () => body, type);
  }

  async function sendTagged(
    request: IncomingMessage, response: ServerResponse, key: string, tag: string, body: () => Body | Promise<Body>,
  ) {
    const seen = request.headers["if-none-match"]?.split(",").map((value) => value.trim().replace(/^W\//, ""));
    if (seen?.includes(tag) || seen?.includes("*")) {
      response.writeHead(304, { "Cache-Control": "no-store", ETag: tag, "X-Content-Type-Options": "nosniff" });
      response.end();
    } else {
      await sendBody(request, response, key, tag, body, undefined, { ETag: tag });
    }
  }

  function checkSameOrigin(request: IncomingMessage) {
    if (request.headers.origin !== `http://${request.headers.host}` ||
        (request.headers["sec-fetch-site"] && request.headers["sec-fetch-site"] !== "same-origin")) {
      throw new HttpError(403, "State changes must come from this dashboard.");
    }
  }

  async function readBinaryBody(request: IncomingMessage, limit: number, label: string) {
    const drainLimit = Math.max(limit * 2, 1024 * 1024);
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = Number(request.headers["content-length"]) > limit;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        chunks.length = 0;
        if (size > drainLimit) break;
        continue;
      }
      if (!tooLarge) chunks.push(chunk);
    }
    if (tooLarge) throw new HttpError(413, `${label} is too large.`);
    return Buffer.concat(chunks);
  }

  // Reads a same-origin POST body of the given content type, at most 16 KiB.
  async function readBody(request: IncomingMessage, type: string) {
    checkSameOrigin(request);
    if (request.headers["content-type"]?.split(";")[0].trim() !== type) {
      throw new HttpError(415, `State changes require ${type}.`);
    }
    return (await readBinaryBody(request, maxBody, "State change (maximum 16 KiB)")).toString("utf8");
  }

  const readJSONBody = async (request: IncomingMessage): Promise<any> =>
    JSON.parse(await readBody(request, "application/json"));

  const wakeCooldownMs = 15_000;
  const wakeRetryBaseMs = 2_000;
  const wakeRetryMaxMs = 15_000;
  const lastWake = new Map<string, number>();
  const waking = new Set<string>();
  const wakeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const wakeRetryDelays = new Map<string, number>();

  function clearWakeTimer(resolved: string) {
    const timer = wakeTimers.get(resolved);
    if (timer) {
      clearTimeout(timer);
      wakeTimers.delete(resolved);
    }
  }

  function scheduleWakeRetry(resolved: string, delayMs?: number) {
    let waitMs = delayMs;
    if (waitMs === undefined) {
      waitMs = wakeRetryDelays.get(resolved) ?? wakeRetryBaseMs;
      wakeRetryDelays.set(resolved, Math.min(waitMs * 2, wakeRetryMaxMs));
    }
    clearWakeTimer(resolved);
    const timer = setTimeout(() => {
      wakeTimers.delete(resolved);
      void attemptWake(resolved);
    }, Math.max(50, waitMs));
    timer.unref?.();
    wakeTimers.set(resolved, timer);
  }

  async function attemptWake(resolved: string) {
    if (waking.has(resolved)) return;
    waking.add(resolved);
    try {
      const data = await readJSON(resolved).catch(() => null);
      if (!data || data.status === "finished") {
        wakeRetryDelays.delete(resolved);
        clearWakeTimer(resolved);
        return;
      }
      const owner = lockOwner(lockPath(resolved));
      if (!owner.session || !owner.pane || !/^block:[\w-]+$/.test(owner.pane)) {
        wakeRetryDelays.delete(resolved);
        return;
      }
      if (await waiterPid(resolved) !== null) {
        wakeRetryDelays.delete(resolved);
        clearWakeTimer(resolved);
        return;
      }
      const remainingGrace = await waiterExitRemainingMs(resolved);
      if (remainingGrace >= 0) {
        scheduleWakeRetry(resolved, remainingGrace + 50);
        return;
      }
      const sessionState = await sessionWakeState(owner.session);
      if (sessionState === "stale") {
        wakeRetryDelays.delete(resolved);
        return;
      }
      if (sessionState === "busy" || (await pendingAttention(resolved)).some((item) => item.session === owner.session)) {
        scheduleWakeRetry(resolved);
        return;
      }
      const sinceLast = Date.now() - (lastWake.get(resolved) ?? 0);
      if (sinceLast < wakeCooldownMs) {
        scheduleWakeRetry(resolved, wakeCooldownMs - sinceLast);
        return;
      }
      const session = owner.session;
      const stillIdle = async () =>
        (await waiterPid(resolved)) === null &&
        (await sessionWakeState(session)) === "idle" &&
        !(await pendingAttention(resolved)).some((item) => item.session === session);
      if (await wakePane(owner.pane, "reconcile", stillIdle)) {
        lastWake.set(resolved, Date.now());
        wakeRetryDelays.delete(resolved);
      } else if ((await sessionWakeState(session)) === "busy") {
        scheduleWakeRetry(resolved);
      }
    } catch {
      // Best-effort wake: never fail a dashboard write.
    } finally {
      waking.delete(resolved);
    }
  }

  function wakeCoordinator(target: string, status?: string) {
    if (status === "finished") return;
    void resolveFactory(target).catch(() => target).then((resolved) => {
      wakeRetryDelays.delete(resolved);
      clearWakeTimer(resolved);
      return attemptWake(resolved);
    }).catch(() => {});
  }

  async function write(file: string | null, values: Json, operator = true, createOnly = false) {
    const target = await localFile(file);
    let updated: Factory;
    try {
      updated = await update(target, values, { operator, source: "dashboard", createOnly });
    } catch (error) {
      if (error instanceof ConflictError) throw new HttpError(409, error.message);
      if (errorCode(error)) throw error;
      throw new HttpError(400, errorMessage(error));
    }
    wakeCoordinator(target, updated.status);
    return updated;
  }

  async function uploadAttachment(request: IncomingMessage, file: string | null) {
    checkSameOrigin(request);
    const mime = request.headers["content-type"]?.split(";")[0].trim().toLowerCase() ?? "";
    const ext = attachmentExtensions[mime];
    if (!ext) {
      throw new HttpError(415, "Upload a PNG, JPEG, GIF, or WebP image.");
    }
    const target = await localFile(file);
    await loadFactory(file);
    const maxMiB = Math.round(maxAttachmentBytes / (1024 * 1024));
    const buffer = await readBinaryBody(request, maxAttachmentBytes, `Image (maximum ${maxMiB} MiB)`);
    if (!buffer.length || !matchesImageSignature(buffer, mime)) {
      throw new HttpError(400, "The uploaded file does not match its image type.");
    }
    const dir = attachmentsDirectory(target);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const name = `pending-${randomBytes(8).toString("hex")}${ext}`;
    await writeFileAtomic(join(dir, name), buffer, { mode: 0o600 });
    return { name, type: mime, size: buffer.length };
  }

  async function deleteAttachment(request: IncomingMessage, file: string | null) {
    const body = await readJSONBody(request);
    if (!isObject(body) || Object.keys(body).some((key) => key !== "name") ||
        typeof body.name !== "string" || !pendingAttachmentName.test(body.name)) {
      throw new HttpError(400, "The request needs a valid pending attachment name.");
    }
    const target = await localFile(file);
    await loadFactory(file);
    const path = join(attachmentsDirectory(target), body.name);
    try {
      const info = await lstat(path);
      if (!info.isFile()) throw new HttpError(400, "Attachment must be a regular file.");
      await unlink(path);
      return { deleted: true };
    } catch (error) {
      if (errorCode(error) === "ENOENT") return { deleted: false };
      throw error;
    }
  }

  async function createTask(request: IncomingMessage, file: string | null) {
    const body = await readJSONBody(request);
    const allowed = ["text", "attachments"];
    if (!isObject(body) || Object.keys(body).some((key) => !allowed.includes(key)) ||
        typeof body.text !== "string" || !body.text.trim()) {
      throw new HttpError(400, "Enter a task description.");
    }
    if (body.text.length > maxTaskRequestLength) {
      throw new HttpError(400, `Task text must be at most ${maxTaskRequestLength} characters.`);
    }
    let pending: string[] = [];
    if (body.attachments !== undefined) {
      if (!Array.isArray(body.attachments) || body.attachments.length > maxTaskAttachments ||
          body.attachments.some((item: unknown) => typeof item !== "string" || !pendingAttachmentName.test(item))) {
        throw new HttpError(400, `Attachments must be at most ${maxTaskAttachments} uploaded images.`);
      }
      pending = [...new Set(body.attachments as string[])];
    }
    let derived: ReturnType<typeof deriveTaskFromText>;
    try {
      derived = deriveTaskFromText(body.text);
    } catch (error) {
      throw new HttpError(400, errorMessage(error));
    }
    const target = await localFile(file);
    const data = await loadFactory(file);
    const existing = new Set(data.tasks.map((task) => task.id));
    for (const day of await readArchive(archiveDirectory(target), data.project)) {
      for (const task of day.tasks) existing.add(task.id);
    }
    const id = uniqueTaskId(derived.slug, existing);
    const attDir = attachmentsDirectory(target);
    for (const name of pending) {
      let info;
      try {
        info = await lstat(join(attDir, name));
      } catch (error) {
        if (errorCode(error) === "ENOENT") throw new HttpError(400, "An uploaded image is no longer available. Upload it again.");
        throw error;
      }
      if (!info.isFile()) throw new HttpError(400, "Attachment must be a regular file.");
    }
    const renamed: [string, string][] = [];
    try {
      for (let index = 0; index < pending.length; index += 1) {
        const from = join(attDir, pending[index]);
        const to = join(attDir, `${id}-${index + 1}${extname(pending[index])}`);
        await rename(from, to);
        renamed.push([from, to]);
      }
      const absPaths = renamed.map(([, to]) => to);
      const requestText = absPaths.length
        ? `${body.text.replace(/\r\n/g, "\n").replace(/\n+$/, "")}\n\n${absPaths.map((p) => `Attachment: ${p}`).join("\n")}`
        : body.text;
      const details: Json = { request: requestText };
      if (absPaths.length) details.attachments = absPaths;
      const values: Json = {
        task: id,
        title: derived.title,
        state: "initial",
        issue: derived.issue ?? "null",
        "next-action": "Start the investigation worker",
        details: JSON.stringify(details),
      };
      if (derived.pr) values.pr = derived.pr;
      return await write(file, values, false, true);
    } catch (error) {
      for (const [from, to] of renamed.reverse()) {
        await rename(to, from).catch(() => {});
      }
      throw error;
    }
  }

  async function moveTask(request: IncomingMessage, file: string | null) {
    const body = await readJSONBody(request);
    if (!isObject(body) ||
        Object.keys(body).some((key) => !["task", "state", "comment", "revision", "resolution"].includes(key)) ||
        !["task", "state", "comment"].every((key) => typeof body[key] === "string" && body[key].trim()) ||
        !Number.isSafeInteger(body.revision) || body.revision < 0) {
      throw new HttpError(400, "The request needs task, state, a comment that is not empty, and a task revision that is not negative.");
    }
    const data = await loadFactory(file);
    if (!data.tasks.some((task) => task.id === body.task)) throw new HttpError(404, "Task not found.");
    return write(file, {
      task: body.task, state: body.state, note: body.comment,
      "expected-revision": String(body.revision), resolution: body.resolution,
    });
  }

  // Types one option of a pending prompt into its pane, as the user would. The browser names the
  // item by event ID, so a newer prompt of the same session is never answered by an old button.
  // The item stays listed: only the session log, the pane, or the clock resolves it.
  const answering = new Set<string>();
  async function answerAttention(request: IncomingMessage, file: string | null) {
    const body = await readJSONBody(request);
    if (!isObject(body) || Object.keys(body).some((key) => !["id", "index"].includes(key)) ||
        typeof body.id !== "string" || !Number.isSafeInteger(body.index) || body.index < 0) {
      throw new HttpError(400, "The request needs the id of the waiting item and an option index of 0 or more.");
    }
    const { target } = await factoryTag(file);
    const item = (await pendingAttention(target)).find(({ id }) => id === body.id);
    if (!item) throw new HttpError(409, "The prompt is closed.");
    if (answering.has(item.id)) throw new HttpError(409, "The factory already sends an answer for this prompt.");
    answering.add(item.id);
    try {
      await sendAnswer(item, body.index);
    } catch (error) {
      // The pane may be gone: rescan on the next poll instead of reusing the cached list.
      scanned.delete(target);
      throw error;
    } finally {
      answering.delete(item.id);
    }
    return { sent: true };
  }

  // The user's click on a proposal. The writes go one at a time, so two clicks on the same
  // proposal record one decision; the second answer shows the first decision.
  let deciding: Promise<unknown> = Promise.resolve();
  async function decideImprove(request: IncomingMessage, file: string | null) {
    const body = await readJSONBody(request);
    if (!isObject(body) || Object.keys(body).some((key) => !["proposal_id", "decision", "note"].includes(key)) ||
        typeof body.proposal_id !== "string" || !["accepted", "declined"].includes(body.decision) ||
        !(body.note === undefined || typeof body.note === "string")) {
      throw new HttpError(400, "The request needs proposal_id and decision (accepted or declined). The note is optional.");
    }
    const { target } = await factoryTag(file);
    const run = deciding.then(() => decideProposal(target, body.proposal_id, body.decision, body.note));
    deciding = run.catch(() => {});
    const result = await run;
    if (!result) throw new HttpError(404, "The proposal does not exist.");
    if (result.recorded) {
      wakeCoordinator(target);
    }
    return result;
  }

  let stopping: Promise<unknown> = Promise.resolve();
  async function readStopBody(request: IncomingMessage) {
    const body = await readJSONBody(request);
    if (!isObject(body) || Object.keys(body).some((key) => key !== "stop_id") ||
        typeof body.stop_id !== "string" || !body.stop_id.trim()) {
      throw new HttpError(400, "The request needs a stop_id that is not empty.");
    }
    return body.stop_id;
  }

  async function dismissStopRequest(request: IncomingMessage, file: string | null) {
    const id = await readStopBody(request);
    const { target } = await factoryTag(file);
    const run = stopping.then(() => dismissStop(target, id));
    stopping = run.catch(() => {});
    const result = await run;
    if (!result) throw new HttpError(404, "The stop does not exist.");
    return result;
  }

  async function createStopCauseTask(request: IncomingMessage, file: string | null) {
    const id = await readStopBody(request);
    const { target } = await factoryTag(file);
    const run = stopping.then(async () => {
      const data = await loadFactory(file);
      const stop = (await scanStops(target, data)).find(({ stop_id }) => stop_id === id);
      if (!stop) {
        const { dismissed, recorded } = await stopStatus(target, id);
        if (dismissed) throw new HttpError(409, "The stop is already dismissed.");
        if (recorded) throw new HttpError(409, "The stop is already resolved.");
        throw new HttpError(404, "The stop does not exist.");
      }
      const existing = stop.cause_task ??
        (data.tasks.some((task) => task.id === causeTaskId(stop.stop_id)) ? causeTaskId(stop.stop_id) : null);
      if (existing) return { created: false, task: existing };
      const values = causeTaskValues(stop);
      await write(file, values, false);
      return { created: true, task: values.task };
    });
    stopping = run.catch(() => {});
    return run;
  }

  // set holds only the sections the user changed; expected holds what the browser saw for each of them.
  async function setSettings(request: IncomingMessage, file: string | null) {
    const body = await readJSONBody(request);
    const known = (value: any, keys: string[]) => isObject(value) && Object.keys(value).every((key) => keys.includes(key));
    const fields = {
      limits: ["investigation", "implementation"], lever: ["spend", "autonomy_cap"],
      models: [...modelRoles], efforts: [...modelRoles],
    };
    const sections = isObject(body?.set) ? Object.keys(body.set) : [];
    if (!known(body, ["set", "expected"]) || !known(body.expected, ["budget", ...Object.keys(fields)]) ||
        !sections.length || !known(body.set, ["budget", ...Object.keys(fields)]) ||
        sections.some((section) => !Object.hasOwn(body.expected, section)) ||
        (sections.includes("budget") && !Number.isSafeInteger(body.set.budget)) ||
        !(body.expected.budget === undefined || body.expected.budget === null || Number.isSafeInteger(body.expected.budget)) ||
        Object.entries(fields).some(([section, keys]) => sections.includes(section) &&
          !(known(body.set[section], keys) && known(body.expected[section], keys) &&
            Object.keys(body.set[section]).length && Object.keys(body.set[section]).every((key) =>
              Object.hasOwn(body.expected[section], key))))) {
      throw new HttpError(400, "The request needs set (budget, limits, lever, models, or efforts values). It also needs expected, with the value that the browser saw for each field.");
    }
    await loadFactory(file);
    const values: Json = {};
    if (sections.includes("budget")) {
      values.budget = JSON.stringify({ max_parallel_workers: body.set.budget });
      values["expected-budget"] = body.expected.budget === null ? "none" : String(body.expected.budget);
    }
    for (const section of Object.keys(fields)) {
      if (!sections.includes(section)) continue;
      values[section] = JSON.stringify(body.set[section]);
      values[`expected-${section}`] = JSON.stringify(body.expected[section]);
    }
    return write(file, values);
  }

  const requireToken = !isLoopback(options.host);
  const token = requireToken ? options.token ?? await persistedToken(join(directories[0].directory, "dashboard-token")) : undefined;

  // The allowed Host values are the server's own bound/advertised addresses, never an
  // arbitrary client-supplied value, to defend against DNS rebinding.
  function allowedHosts(port: number) {
    const hosts = new Set<string>();
    const add = (addr: string) => {
      hosts.add(`${bracket(addr)}:${port}`);
      if (port === 80) hosts.add(bracket(addr));
    };
    if (isWildcard(options.host)) {
      add("127.0.0.1");
      add("localhost");
      add("::1");
      for (const addr of lanAddresses()) add(addr);
    } else {
      add(options.host);
      if (isLoopback(options.host)) add("localhost");
    }
    return hosts;
  }

  function cookieToken(header?: string) {
    for (const part of (header ?? "").split(";")) {
      const at = part.indexOf("=");
      if (at !== -1 && part.slice(0, at).trim() === "token") {
        try {
          return decodeURIComponent(part.slice(at + 1).trim());
        } catch {
          return null;
        }
      }
    }
    return null;
  }

  const bearerToken = (header?: string) => /^Bearer (.+)$/.exec(header ?? "")?.[1] ?? null;

  // Validates the request's token. A valid query token (the first page load, or any link
  // that carries one) gets the token out of the URL and into an HttpOnly cookie instead.
  function checkToken(request: IncomingMessage, response: ServerResponse, url: URL) {
    if (!requireToken) return false;
    const queryToken = url.searchParams.get("token");
    if (queryToken !== null) {
      if (!sameToken(queryToken, token!)) throw new HttpError(401, "Missing or invalid access token.");
      if (request.method !== "GET") return false;
      url.searchParams.delete("token");
      response.writeHead(302, {
        "Set-Cookie": sessionCookie,
        Location: url.pathname + url.search,
      });
      response.end();
      return true;
    }
    if (!sameToken(cookieToken(request.headers.cookie) ?? bearerToken(request.headers.authorization), token!)) {
      throw new HttpError(401, "Missing or invalid access token.");
    }
    return false;
  }

  const sessionCookie = `token=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${60 * 60 * 24 * 30}`;
  const escapeHTML = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

  // Only a browser page load gets the login form; API calls keep the JSON 401.
  const isPage = (request: IncomingMessage, url: URL) => request.method === "GET" && /text\/html/.test(request.headers.accept ?? "") &&
    ["/", "/dashboard.html", "/login"].includes(url.pathname);

  // A same-origin path only, so the redirect after login can never leave this server.
  function safeNext(value: unknown) {
    if (typeof value !== "string" || !/^\/(?![/\\])[^\s\\]*$/.test(value)) return "/";
    const target = new URL(value, "http://login.invalid");
    return target.origin === "http://login.invalid" ? target.pathname + target.search : "/";
  }

  function loginPage(response: ServerResponse, next: string, wrong: boolean) {
    send(response, 401, `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Factory dashboard login</title>
<style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font:16px system-ui,sans-serif;background:#111;color:#eee}
form{width:min(22rem,100% - 2rem);display:flex;flex-direction:column;gap:1rem}
input,button{font:inherit;font-size:16px;padding:.9rem;border-radius:.5rem;border:1px solid #555;box-sizing:border-box;width:100%}
input{background:#222;color:inherit}
button{background:#3b82f6;border-color:#3b82f6;color:#fff;font-weight:600;cursor:pointer}
p{margin:0;color:#f87171}
</style></head><body>
<form method="post" action="/login">
<h1>Factory dashboard</h1>${wrong ? "\n<p role=\"alert\">Wrong token</p>" : ""}
<input type="password" name="token" placeholder="Access token" autocomplete="current-password" autofocus required>
<input type="hidden" name="next" value="${escapeHTML(next)}">
<button type="submit">Log in</button>
</form></body></html>
`, "text/html; charset=utf-8", {
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
    });
  }

  async function login(request: IncomingMessage, response: ServerResponse) {
    const form = new URLSearchParams(await readBody(request, "application/x-www-form-urlencoded"));
    const next = safeNext(form.get("next"));
    if (!sameToken(form.get("token"), token!)) {
      await new Promise((done) => setTimeout(done, 500));
      return loginPage(response, next, true);
    }
    response.writeHead(303, { "Set-Cookie": sessionCookie, Location: next, "Cache-Control": "no-store" });
    response.end();
  }

  const postRoutes: Record<string, [number, (request: IncomingMessage, file: string | null) => Promise<Body>]> = {
    "/api/tasks": [201, createTask],
    "/api/attachments": [201, uploadAttachment],
    "/api/attachments/delete": [200, deleteAttachment],
    "/api/move": [200, moveTask],
    "/api/settings": [200, setSettings],
    "/api/attention/answer": [200, answerAttention],
    "/api/improve/decide": [200, decideImprove],
    "/api/stops/dismiss": [200, dismissStopRequest],
    "/api/stops/cause-task": [200, createStopCauseTask],
  };

  const server = createServer(async (request, response) => {
    try {
      const port = (server.address() as AddressInfo).port;
      if (!allowedHosts(port).has(request.headers.host as string)) {
        throw new HttpError(403, "Use the printed URL.");
      }
      const url = new URL(request.url as string, `http://127.0.0.1:${port}`);
      if (requireToken && request.method === "POST" && url.pathname === "/login") return await login(request, response);
      try {
        if (checkToken(request, response, url)) return;
      } catch (error) {
        if ((error as HttpError).status !== 401 || !isPage(request, url)) throw error;
        const queryToken = url.searchParams.has("token");
        url.searchParams.delete("token");
        return loginPage(response, url.pathname === "/login" ? "/" : safeNext(url.pathname + url.search), queryToken);
      }
      const postRoute = request.method === "POST" ? postRoutes[url.pathname] : undefined;
      if (postRoute) {
        send(response, postRoute[0], await postRoute[1](request, url.searchParams.get("file")));
      } else if (request.method !== "GET") {
        throw new HttpError(405, "Use GET. To change the dashboard, use POST /api/tasks, /api/attachments, /api/attachments/delete, /api/move, /api/settings, /api/attention/answer, /api/improve/decide, /api/stops/dismiss or /api/stops/cause-task.");
      } else if (url.pathname === "/" || url.pathname === "/dashboard.html") {
        await sendAsset(request, response, "dashboard.html", "text/html; charset=utf-8");
      } else if (url.pathname === "/dashboard.mjs") {
        await sendAsset(request, response, "dashboard.mjs", "text/javascript; charset=utf-8");
      } else if (url.pathname === "/api/factories") {
        const { entries, tag } = await listingTags();
        await sendTagged(request, response, "listing", tag, () => listFactories(entries));
      } else if (url.pathname === "/api/factory") {
        const view = await factoryView(url.searchParams.get("file"));
        await sendTagged(request, response, `factory:${view.viewKey}`, view.tag, view.body);
      } else if (url.pathname === "/api/artifact") {
        const file = url.searchParams.get("file");
        const data = await loadFactory(file);
        const name = url.searchParams.get("name");
        const referenced = data.tasks.some((task) => taskBriefName(task) === name || Object.entries(task.workers)
          .some(([role, worker]) => worker && (briefNames(file!, task, role, worker).includes(name!) || worker.result === name))) ||
          data.rules.some((rule) => rule.worker && (rule.worker.brief === name || rule.worker.result === name));
        if (!name || !referenced) {
          throw new HttpError(403, "Artifact is not referenced by the selected factory.");
        }
        send(response, 200, await readFile(await briefFile(name)), "text/plain; charset=utf-8");
      } else {
        throw new HttpError(404, "Not found.");
      }
    } catch (error) {
      const status = (error as HttpError).status ||
        ({ ENOENT: 404, EACCES: 403, EPERM: 403 } as Record<string, number>)[errorCode(error) ?? ""] ||
        (error instanceof SyntaxError ? 400 : 500);
      if (status === 500) console.error(errorMessage(error));
      send(response, status, { error: errorMessage(error) });
    }
  });
  await new Promise((ready, reject) => {
    server.once("error", reject);
    server.listen(Number(options.port), options.host, () => ready(undefined));
  });
  const port = (server.address() as AddressInfo).port;
  server.on("close", () => {
    for (const timer of wakeTimers.values()) clearTimeout(timer);
    wakeTimers.clear();
  });
  return {
    server,
    port,
    url: `http://${bracket(options.host)}:${port}/`,
    token,
    requireToken,
    stats,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export function main(argv: string[]) {
  return serve(argv).catch((error) => {
    console.error(errorMessage(error));
    process.exitCode = 1;
  });
}
