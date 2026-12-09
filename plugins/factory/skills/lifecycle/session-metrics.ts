import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { readSessions, sessionID } from "./sessions.ts";
import type { SessionEntry } from "./sessions.ts";

export type LogEvent = {
  type?: string;
  timestamp?: string;
  data?: {
    toolCallId?: string;
    toolName?: string;
    arguments?: { command?: unknown };
    success?: boolean;
    usage?: {
      cost?: number;
      copilotUsage?: { totalNanoAiu?: number };
      inputTokens?: number;
      outputTokens?: number;
      cacheReadTokens?: number;
      duration?: number;
      model?: string;
    };
  };
};

export type UsageTotals = {
  cost: number;
  nano_aiu: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  model_seconds: number;
};

export type UsageAccumulator = {
  events: number;
  first: number | null;
  last: number | null;
  usage: UsageTotals;
  models: Set<string>;
};

export type ParsedEventLine = { event: LogEvent; at: number } | "empty" | "invalid" | "undated";

type Commands = { sleep: number; gh_wait: number; watch: number; status_reads: number };

const idleOver = 10 * 60_000;
const chunkBytes = 512 * 1024;
const minutes = (ms: number) => Math.round(ms / 600) / 100;

export function parseEventLine(line: string): ParsedEventLine {
  if (!line) return "empty";
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return "invalid";
  }
  if (!parsed || typeof parsed !== "object") return "undated";
  const event = parsed as LogEvent;
  const at = Date.parse(event.timestamp as string);
  if (Number.isNaN(at)) return "undated";
  return { event, at };
}

export function createUsageAccumulator(): UsageAccumulator {
  return {
    events: 0,
    first: null,
    last: null,
    usage: { cost: 0, nano_aiu: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, model_seconds: 0 },
    models: new Set<string>(),
  };
}

export function cloneUsageAccumulator(acc: UsageAccumulator): UsageAccumulator {
  return {
    events: acc.events,
    first: acc.first,
    last: acc.last,
    usage: { ...acc.usage },
    models: new Set(acc.models),
  };
}

export function applyUsageEvent(acc: UsageAccumulator, event: LogEvent, at: number): void {
  acc.events += 1;
  acc.first ??= at;
  acc.last = at;
  const item = event.type === "session.usage_record" ? event.data?.usage : undefined;
  if (!item) return;
  acc.usage.cost += item.cost ?? 0;
  acc.usage.nano_aiu += item.copilotUsage?.totalNanoAiu ?? 0;
  acc.usage.input_tokens += item.inputTokens ?? 0;
  acc.usage.output_tokens += item.outputTokens ?? 0;
  acc.usage.cache_read_tokens += item.cacheReadTokens ?? 0;
  acc.usage.model_seconds += (item.duration ?? 0) / 1000;
  if (item.model) acc.models.add(item.model);
}

export function usageWallMinutes(acc: UsageAccumulator): number {
  return acc.first === null ? 0 : minutes((acc.last as number) - acc.first);
}

const commandPatterns = {
  sleep: /\bsleep\s+\d/,
  gh_wait: /\bgh\s+(?:wait|event\s+listen)\b|\bfactory\.mjs\s+pr-watch\b/,
  watch: /--watch\b|\bgh\s+run\s+watch\b/,
};
const statusRead = /\bgh\s+(?:pr\s+(?:view|checks)|run\s+(?:view|list))\b/;

// Counts only: no message, command, or file content leaves this function.
// With `from` (ms), only events at or after it count: window-only deltas.
export async function measureFile(file: string, from: number | null = null) {
  const tools: Record<string, { calls: number; failures: number }> = {};
  const calls = new Map<string | undefined, string | undefined>();
  const commands: Commands = { sleep: 0, gh_wait: 0, watch: 0, status_reads: 0 };
  const summary = createUsageAccumulator();
  const idle = { ms: 0, over_10_minutes: 0, longest: 0 };
  let userMessages = 0;
  let turns = 0;
  let waitingSince: number | null = null;
  let began: number | null = null;
  let skipped = 0;

  const endIdle = (at: number) => {
    if (waitingSince === null) return;
    const gap = at - waitingSince;
    idle.ms += gap;
    idle.longest = Math.max(idle.longest, gap);
    if (gap > idleOver) idle.over_10_minutes += 1;
    waitingSince = null;
  };

  const processLine = (line: string) => {
    const parsed = parseEventLine(line);
    if (parsed === "empty" || parsed === "undated") return;
    if (parsed === "invalid") {
      skipped += 1;
      return;
    }
    const { event, at } = parsed;
    began ??= at;
    if (from !== null && at < from) return;
    applyUsageEvent(summary, event, at);
    switch (event.type) {
      case "user.message":
        userMessages += 1;
        endIdle(at);
        break;
      case "assistant.turn_start":
        turns += 1;
        endIdle(at);
        break;
      case "assistant.turn_end":
        waitingSince = at;
        break;
      case "tool.execution_start": {
        const data = event.data ?? {};
        const toolName = data.toolName as string;
        calls.set(data.toolCallId, toolName);
        tools[toolName] ??= { calls: 0, failures: 0 };
        tools[toolName].calls += 1;
        const command = data.arguments?.command;
        if (typeof command === "string") {
          if (commandPatterns.sleep.test(command)) commands.sleep += 1;
          if (commandPatterns.gh_wait.test(command)) commands.gh_wait += 1;
          const isWatch = commandPatterns.watch.test(command);
          if (isWatch) commands.watch += 1;
          else if (statusRead.test(command)) commands.status_reads += 1;
        }
        break;
      }
      case "tool.execution_complete": {
        const data = event.data ?? {};
        if (data.success === false && calls.has(data.toolCallId)) {
          tools[calls.get(data.toolCallId) as string].failures += 1;
        }
        break;
      }
    }
  };

  const fh = await open(file, "r");
  try {
    const buf = Buffer.allocUnsafe(chunkBytes);
    const pendingChunks: Buffer[] = [];
    let pendingBytes = 0;
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, chunkBytes, null);
      if (bytesRead === 0) break;
      const chunk = bytesRead === chunkBytes ? buf : buf.subarray(0, bytesRead);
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
          if (delim > lineStart) processLine(chunk.toString("utf8", lineStart, delim));
        } else {
          if (delim > lineStart) {
            pendingChunks.push(chunk.subarray(lineStart, delim));
            pendingBytes += delim - lineStart;
          }
          processLine(Buffer.concat(pendingChunks, pendingBytes).toString("utf8"));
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
    }
    if (pendingBytes > 0) {
      const tail = pendingChunks.length === 1 ? pendingChunks[0] : Buffer.concat(pendingChunks, pendingBytes);
      processLine(tail.toString("utf8"));
    }
  } finally {
    await fh.close();
  }

  return {
    events: summary.events,
    skipped_lines: skipped,
    started_at: summary.first === null ? null : new Date(summary.first).toISOString(),
    ended_at: summary.last === null ? null : new Date(summary.last).toISOString(),
    wall_minutes: usageWallMinutes(summary),
    user_messages: userMessages,
    turns,
    idle: { minutes: minutes(idle.ms), over_10_minutes: idle.over_10_minutes, longest_minutes: minutes(idle.longest) },
    tools,
    commands,
    usage: { ...summary.usage, model_seconds: Math.round(summary.usage.model_seconds), models: [...summary.models].sort() },
    ...(from === null ? {} : { started_before_window: began !== null && began < from }),
  };
}

type Metrics = Awaited<ReturnType<typeof measureFile>>;

function sum(sessions: Metrics[]) {
  const total = {
    sessions: sessions.length, wall_minutes: 0, user_messages: 0, turns: 0,
    idle_minutes: 0, idle_over_10_minutes: 0,
    ask_user_calls: 0,
    commands: { sleep: 0, gh_wait: 0, watch: 0, status_reads: 0 } as Commands,
    usage: { cost: 0, nano_aiu: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, model_seconds: 0 } as UsageTotals,
  };
  for (const item of sessions) {
    total.wall_minutes += item.wall_minutes;
    total.user_messages += item.user_messages;
    total.turns += item.turns;
    total.idle_minutes += item.idle.minutes;
    total.idle_over_10_minutes += item.idle.over_10_minutes;
    total.ask_user_calls += item.tools.ask_user?.calls ?? 0;
    for (const key of Object.keys(total.commands) as (keyof Commands)[]) total.commands[key] += item.commands[key];
    for (const key of Object.keys(total.usage) as (keyof UsageTotals)[]) total.usage[key] += item.usage[key];
  }
  for (const key of ["wall_minutes", "idle_minutes"] as const) total[key] = minutes(total[key] * 60_000);
  return total;
}

export async function report(entries: (Partial<SessionEntry> & { id: string })[], directory: string, activeSince: string | null = null) {
  const from = activeSince === null ? null : Date.parse(activeSince);
  const sessions: (Metrics & { id: string; role?: string; task?: string; rule?: string })[] = [];
  const missing: string[] = [];
  for (const entry of entries) {
    try {
      const metrics = await measureFile(join(directory, entry.id, "events.jsonl"), from);
      if (from !== null && metrics.events === 0) continue;
      sessions.push({ id: entry.id, role: entry.role, task: entry.task, rule: entry.rule, ...metrics });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      missing.push(entry.id);
    }
  }
  const window = from === null ? {} : {
    active_since: new Date(from).toISOString(),
    started_before_window: sessions.filter((item) => item.started_before_window).map((item) => item.id),
  };
  return { ...window, totals: sum(sessions), missing, sessions };
}

export async function main(argv: string[]) {
  let values: { help?: boolean; registry?: string; since?: string; "active-since"?: string; directory: string };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      options: {
        help: { type: "boolean", short: "h" },
        registry: { type: "string" },
        since: { type: "string" },
        "active-since": { type: "string" },
        directory: { type: "string", default: join(homedir(), ".copilot", "session-state") },
      },
      allowPositionals: true,
    }));
    if (values.help) {
      console.log(`Measure Copilot sessions without reading their content.

Usage: node factory.mjs session-metrics --registry FILE [--since ISO | --active-since ISO] [--directory DIR]
       node factory.mjs session-metrics [--directory DIR] [--active-since ISO] SESSION_UUID...

FILE is the <owner.repo>-factory-sessions.jsonl registry that factory.mjs write keeps beside the
factory file. --since keeps sessions registered at or after that time, and always keeps the
long-lived factory session (role factory). Their totals are cumulative over the whole session.
--active-since keeps every session with an event at or after that time, however early it
started, and counts only the events in the window (window-only deltas). Output then lists
started_before_window: the sessions that began earlier, and each session has the same flag. A
tool call that began before the window is not counted as a failure when it ends inside it. DIR defaults to
~/.copilot/session-state. Prints JSON: totals, missing session IDs, and per-session wall
minutes, model seconds, user messages, turns, idle time (turn end to the next user message or turn),
tool call and failure counts, wait/watch command counts, and usage. Tool run times are not
reported: the event log does not record them reliably.
Exit: 0 success, 1 I/O or invalid registry, 2 usage.`);
      return;
    }
    if (values.registry === undefined && !positionals.length) throw new Error("Pass --registry FILE or session IDs.");
    if (values.registry !== undefined && positionals.length) throw new Error("Pass --registry or session IDs, not both.");
    if (values.since !== undefined && Number.isNaN(Date.parse(values.since))) throw new Error("--since must be an ISO 8601 time.");
    if (values["active-since"] !== undefined && Number.isNaN(Date.parse(values["active-since"]))) throw new Error("--active-since must be an ISO 8601 time.");
    if (values["active-since"] !== undefined && values.since !== undefined) throw new Error("Pass --since or --active-since, not both.");
    for (const id of positionals) {
      if (sessionID(id) !== id) throw new Error(`Not a session UUID: ${id}`);
    }
  } catch (error) {
    console.error(`${(error as Error).message}\nRun with --help for usage.`);
    process.exitCode = 2;
    return;
  }
  try {
    const entries = values.registry === undefined
      ? positionals.map((id) => ({ id }))
      : (await readSessions(resolve(values.registry)))
        .filter((entry) => values.since === undefined || entry.role === "factory" || Date.parse(entry.at) >= Date.parse(values.since));
    console.log(JSON.stringify(await report(entries, resolve(values.directory), values["active-since"] ?? null), null, 2));
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
