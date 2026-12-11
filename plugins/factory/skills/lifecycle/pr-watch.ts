#!/usr/bin/env node
// Watches one pull request for review (head or terminal state changes) using
// `gh event listen` and one minimal GraphQL head/state lookup per wake.
// Dependency-free; talks to GitHub only through `gh`.
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { parseArgs, promisify } from "node:util";

const run = promisify(execFile);

type Mode = "review" | "merge";
type Options = { pr: string | null; repo: string | null; mode: Mode; head: string | null; timeout: number | null };
type Target = { host: string; owner: string; repo: string; number: number; url: string };
type Snapshot = {
  state: string;
  merged: boolean;
  mergeCommit: string | null;
  head: string;
};
type Limit = { cost: number; remaining: number; resetAt: string };
type Event = { event: string; [key: string]: unknown };

const USAGE = `Usage: node factory.mjs pr-watch [PR] [--repo OWNER/REPO] [--role review] [--head SHA] [--merge] [--timeout S]

Watch a pull request for review via "gh event listen". Print one JSON line at the first event.

  PR               number or URL. Default: the PR of the current branch
  --repo, -R REPO  repository, OWNER/REPO (the command also reads GH_REPO)
  --role ROLE      review (default). Implementation workers must use /pr auto
                   or /pr agentmerge instead of pr-watch
  --head SHA       last reviewed head SHA; exits immediately if the live head
                   already differs so pushes between review and re-arm are not missed
  --merge          report only merged or closed (cannot be used with --role)
  --timeout S      after S seconds, print a timeout event and exit 0
  -h, --help       print this help

Events: head, merged, closed, timeout, rate_limited, error.
Exit codes: 0 event, 1 error, 2 usage, 3 rate limited (retry_at in the JSON).
The next check retries a transient GraphQL failure (HTTP 502/503/504, connection
reset, timeout, EOF). The fifth failure in a row is an error.
If the PR is already merged or closed, or differs from --head in review mode,
the command exits at once.
Requires "gh event listen" on github.com; never falls back to interval polling.`;

const QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  rateLimit { cost remaining resetAt }
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      state merged mergeCommit { oid } headRefOid
    }
  }
}`;

const RATE_LIMIT = /rate limit|abuse detection|HTTP 429|RATE_LIMITED/i;
const TRANSIENT = /HTTP 50[234]\b|bad gateway|service unavailable|gateway time-?out|ECONNRESET|connection reset|ETIMEDOUT|timed? ?out|\bEOF\b/i;
const MAX_TRANSIENT = 5;
const RETRY_AFTER = 5 * 60;
const SAFETY_CHECK = 5 * 60 * 1000;
const DEFAULT_TRANSIENT_RETRY_MS = 5000;
const eventTypes = (types: string[]) => types.map((type) => `com.github.pull_request.${type}`).join(",");
const EVENTS_BY_MODE: Record<Mode, string> = {
  review: eventTypes(["head.changed.v1", "state.changed.v1"]),
  merge: eventTypes(["state.changed.v1"]),
};

function usageError(message: string): never {
  process.stderr.write(`pr-watch: ${message}\n${USAGE}\n`);
  process.exit(2);
}

function parseOptions(argv: string[]): Options {
  const opts: Options = { pr: null, repo: null, mode: "review", head: null, timeout: null };
  let merge = false;
  let role: "review" | null = null;
  const number = (flag: string, value: string | boolean | undefined) => {
    const n = Number(value);
    if (typeof value !== "string" || !Number.isFinite(n) || n <= 0) {
      usageError(`${flag} needs a number of seconds greater than 0`);
    }
    return n;
  };
  const { tokens } = parseArgs({
    args: argv,
    strict: false,
    allowPositionals: true,
    tokens: true,
    options: {
      help: { type: "boolean", short: "h" },
      merge: { type: "boolean" },
      role: { type: "string" },
      head: { type: "string" },
      repo: { type: "string", short: "R" },
      timeout: { type: "string" },
    },
  });
  // Tokens keep the order of the arguments, so the first bad argument is the one reported.
  for (const token of tokens) {
    if (token.kind === "option-terminator") usageError("unknown flag --");
    if (token.kind === "positional") {
      if (token.value.startsWith("-")) usageError(`unknown flag ${token.value}`);
      if (opts.pr !== null) usageError("only one PR is allowed");
      opts.pr = token.value;
      continue;
    }
    const { name, rawName, value } = token;
    const known = ["help", "merge", "role", "head", "repo", "timeout"].includes(name);
    const boolean = name === "help" || name === "merge";
    if (!known || (boolean && token.inlineValue)) usageError(`unknown flag ${rawName}${token.inlineValue ? `=${value}` : ""}`);
    if (name === "help") {
      process.stdout.write(`${USAGE}\n`);
      process.exit(0);
    } else if (name === "merge") merge = true;
    else if (name === "role") {
      if (value === "implementation") {
        usageError("--role implementation is not supported; implementation workers must run /pr auto or /pr agentmerge instead of pr-watch");
      }
      if (value !== "review") usageError(`${rawName} must be review`);
      role = value;
    } else if (name === "head") {
      if (typeof value !== "string" || !value.trim()) usageError(`${rawName} needs a commit SHA`);
      opts.head = value.trim();
    } else if (name === "repo") {
      if (typeof value !== "string" || !value) usageError(`${rawName} needs OWNER/REPO`);
      opts.repo = value;
    } else opts.timeout = number(rawName, value);
  }
  if (merge && role !== null) usageError("--merge cannot be used with --role");
  opts.mode = merge ? "merge" : (role ?? "review");
  return opts;
}

class RateLimited extends Error {
  retryAt: string;

  constructor(message: string, retryAt: string) {
    super(message);
    this.retryAt = retryAt;
  }
}

class Transient extends Error {}

async function gh(args: string[]) {
  try {
    return (await run("gh", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 })).stdout;
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: string; stdout?: string };
    const text = [failure.stderr, failure.stdout].filter(Boolean).join("\n").trim() || failure.message;
    if (RATE_LIMIT.test(text)) throw new RateLimited(text.split("\n")[0], retryAt(text));
    if (failure.code === "ENOENT") throw new Error("gh is not installed or is not on PATH");
    throw new (TRANSIENT.test(text) ? Transient : Error)(text);
  }
}

function retryAt(text: string) {
  const after = /retry-after:?\s*(\d+)/i.exec(text);
  const reset = /x-ratelimit-reset:?\s*(\d+)/i.exec(text);
  const seconds = after ? Number(after[1]) : reset ? Number(reset[1]) - Date.now() / 1000 : RETRY_AFTER;
  return new Date(Date.now() + Math.max(seconds, 1) * 1000).toISOString();
}

async function resolve({ pr, repo }: Options): Promise<Target> {
  const args = ["pr", "view", ...(pr ? [pr] : []), ...(repo ? ["--repo", repo] : []), "--json", "number,url"];
  const { number, url } = JSON.parse(await gh(args));
  const { hostname, pathname } = new URL(url);
  const [owner, name] = pathname.split("/").filter(Boolean);
  return { host: hostname, owner, repo: name, number, url };
}

type PullRequestData = {
  state: string;
  merged: boolean;
  mergeCommit: { oid: string } | null;
  headRefOid: string;
};

async function fetchSnapshot(target: Target): Promise<{ snapshot: Snapshot; limit: Limit }> {
  const out = await gh([
    "api", "graphql", "--hostname", target.host,
    "-f", `query=${QUERY}`, "-f", `owner=${target.owner}`, "-f", `repo=${target.repo}`, "-F", `number=${target.number}`,
  ]);
  const { data } = JSON.parse(out) as { data: { repository: { pullRequest: PullRequestData }; rateLimit: Limit } };
  const pr = data.repository.pullRequest;
  return {
    snapshot: {
      state: pr.state,
      merged: pr.merged,
      mergeCommit: pr.mergeCommit?.oid ?? null,
      head: pr.headRefOid,
    },
    limit: data.rateLimit,
  };
}

function detect(base: Snapshot, now: Snapshot, mode: Mode): Event | null {
  if (now.state === "MERGED") return { event: "merged" };
  if (now.state === "CLOSED") return { event: "closed" };
  if (mode === "merge") return null;
  return now.head !== base.head ? { event: "head", previous_head: base.head } : null;
}

function startupEvent(snapshot: Snapshot, mode: Mode, expectedHead: string | null): Event | null {
  if (snapshot.state === "MERGED" || snapshot.state === "CLOSED") return detect(snapshot, snapshot, mode);
  if (mode === "review" && expectedHead !== null && snapshot.head !== expectedHead) {
    return { event: "head", previous_head: expectedHead };
  }
  return null;
}

function report(target: Target | null, snapshot: Snapshot | null, extra: Event) {
  const out: Record<string, unknown> = {
    ...extra,
    pr: target?.number ?? null,
    url: target?.url ?? null,
    head: snapshot?.head ?? null,
    state: snapshot?.state ?? null,
    at: new Date().toISOString(),
  };
  if (extra.event === "merged") out.merge_commit = snapshot?.mergeCommit;
  if (extra.event === "closed" || extra.event === "merged") out.merged = snapshot?.merged;
  process.stdout.write(`${JSON.stringify(out)}\n`);
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// One `gh event listen --follow` child, used only as a wake-up signal: events
// are not replayed, so the caller reads the PR once attached and after each wake.
// The child ending for any reason means the stream is unavailable.
class Listener {
  alive = true;
  attached = false;
  pending = false;
  error = "";
  child: ChildProcess;
  #wake: (() => void) | null = null;

  constructor(url: string, events: string) {
    this.child = spawn("gh", ["event", "listen", "--follow", "--resource", url, "--event", events], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.child.stdout?.on("data", () => {
      this.pending = true;
      this.#wake?.();
    });
    // The first stderr line is the attach message, or the reason for failing.
    this.child.stderr?.on("data", (chunk) => {
      this.error ||= String(chunk).trim().split("\n")[0];
      this.attached = true;
      this.#wake?.();
    });
    const end = (error?: Error) => {
      this.alive = false;
      this.error ||= error?.message ?? "";
      this.#wake?.();
    };
    this.child.on("error", end);
    this.child.on("exit", () => end());
  }

  // Returns when ready() holds, the child ended, or ms passed.
  async until(ready: () => boolean, ms: number) {
    if (ready() || !this.alive) return;
    let timer: ReturnType<typeof setTimeout>;
    await new Promise<void>((resolve) => {
      this.#wake = resolve;
      timer = setTimeout(resolve, ms);
    });
    clearTimeout(timer!);
    this.#wake = null;
  }

  async wait(ms: number) {
    await this.until(() => this.pending, ms);
    this.pending = false;
  }

  stop() {
    this.child.kill();
  }
}

async function watch(opts: Options) {
  const deadline = opts.timeout === null ? Infinity : Date.now() + opts.timeout * 1000;
  const rawRetry = process.env.PR_WATCH_RETRY_MS;
  const transientRetryMs = rawRetry !== undefined && Number.isFinite(Number(rawRetry)) && Number(rawRetry) >= 0
    ? Number(rawRetry)
    : DEFAULT_TRANSIENT_RETRY_MS;
  let target: Target | null = null;
  let base: Snapshot | null = null;
  let last: Snapshot | null = null;
  let failures = 0;
  let listener: Listener | null | undefined;
  try {
    for (;;) {
      let fetched: { snapshot: Snapshot; limit: Limit } | null = null;
      try {
        target ??= await resolve(opts);
        if (listener === undefined) {
          listener = target.host === "github.com" ? new Listener(target.url, EVENTS_BY_MODE[opts.mode]) : null;
          await listener?.until(() => listener!.attached, Math.min(deadline - Date.now(), SAFETY_CHECK));
        }
        fetched = await fetchSnapshot(target);
        failures = 0;
      } catch (error) {
        // A transient failure retries on the next tick; the Nth in a row is an error.
        if (!(error instanceof Transient) || ++failures >= MAX_TRANSIENT) throw error;
        process.stderr.write(`pr-watch: transient failure ${failures}/${MAX_TRANSIENT}: ${error.message.split("\n")[0]}\n`);
      }
      if (fetched) {
        const { snapshot, limit } = fetched;
        last = snapshot;
        let event: Event | null;
        if (base === null) {
          base = snapshot;
          event = startupEvent(snapshot, opts.mode, opts.head);
        } else {
          event = detect(base, snapshot, opts.mode);
        }
        if (event) return report(target, snapshot, event);
        if (limit.remaining < limit.cost * 2) {
          throw new RateLimited(`only ${limit.remaining} GraphQL points left`, new Date(limit.resetAt).toISOString());
        }
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return report(target, last, { event: "timeout", timeout: true });
      if (!listener) {
        throw new Error(`gh event listen requires github.com (got ${target?.host ?? "unknown host"})`);
      }
      if (!listener.alive) {
        throw new Error(`gh event listen is unavailable: ${listener.error.split("\n")[0] || "exited"}`);
      }
      if (failures > 0) {
        await sleep(Math.min(transientRetryMs, remaining));
      } else {
        await listener.wait(Math.min(SAFETY_CHECK, remaining));
        if (!listener.alive) {
          throw new Error(`gh event listen exited: ${listener.error.split("\n")[0] || "unavailable"}`);
        }
      }
    }
  } finally {
    listener?.stop();
  }
}

export async function main(argv: string[]) {
  const opts = parseOptions(argv);
  try {
    await watch(opts);
  } catch (error) {
    if (error instanceof RateLimited) {
      process.stdout.write(`${JSON.stringify({ event: "rate_limited", retry_at: error.retryAt, reason: error.message })}\n`);
      process.exitCode = 3;
    } else {
      const { message } = error as Error;
      process.stdout.write(`${JSON.stringify({ event: "error", message })}\n`);
      process.stderr.write(`pr-watch: ${message}\n`);
      process.exitCode = 1;
    }
  }
}
