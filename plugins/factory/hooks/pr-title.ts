// postToolUse hook that keeps a factory worker's name in sync when it runs
// `gh pr create` or `gh pr edit` with a title change.
//
// It acts only in factory worker sessions (FACTORY_TASK, FACTORY_ROLE,
// FACTORY_FILE), computes the new `#N: Title (role)` name with `worker-name`,
// records `workers.<role>.name` via `factory.mjs write`, and emits a
// `worker.renamed` broker event so the coordinator can rename the Rex tab and
// send `/rename` to the pane. Workers never run `rex` commands.
//
// It always exits 0 and prints nothing on stdout.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { hookSession } from "../skills/lifecycle/gate.ts";
import { workerName } from "../skills/lifecycle/worker-name.ts";

const TASK_ROLES = new Set(["investigation", "implementation", "review"]);
const WRAPPERS = new Set(["env", "command", "exec", "time", "nohup"]);
const VALUE_FLAGS = new Set([
  "-b", "--body", "-F", "--body-file", "-B", "--base", "-H", "--head",
  "-a", "--assignee", "-l", "--label", "-m", "--milestone", "-p", "--project",
  "-r", "--reviewer", "-T", "--template", "--recover",
  "--add-assignee", "--remove-assignee", "--add-label", "--remove-label",
  "--add-project", "--remove-project", "--add-reviewer", "--remove-reviewer",
  "--remove-milestone",
]);

type Token = { value: string; dynamic: boolean };
export type ParsedGhPr = {
  action: "create" | "edit";
  title?: string;
  titleDynamic: boolean;
  repo?: string;
  ref?: string;
};

// Splits a shell script into simple command segments on &&, ||, ;, |, and newlines,
// respecting single quotes, double quotes, and backslash escapes.
function splitSegments(script: string): string[] {
  const segments: string[] = [];
  let cur = "";
  let quote = "";
  for (let i = 0; i < script.length; i++) {
    const ch = script[i];
    if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = "";
      continue;
    }
    if (quote === '"') {
      cur += ch;
      if (ch === "\\" && i + 1 < script.length) cur += script[++i];
      else if (ch === '"') quote = "";
      continue;
    }
    if (ch === "\\" && i + 1 < script.length) {
      cur += ch + script[++i];
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "\n" || ch === ";") {
      if (cur.trim()) segments.push(cur);
      cur = "";
      continue;
    }
    if ((ch === "&" && script[i + 1] === "&") || (ch === "|" && script[i + 1] === "|")) {
      if (cur.trim()) segments.push(cur);
      cur = "";
      i++;
      continue;
    }
    if (ch === "|") {
      if (cur.trim()) segments.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur);
  return segments;
}

// Tokenizes a single shell segment, marking tokens that contain unescaped $ or `
// outside single quotes so we do not trust unexpanded shell variables as a title.
function tokenize(segment: string): Token[] {
  const tokens: Token[] = [];
  let cur = "";
  let inWord = false;
  let dynamic = false;
  let quote = "";

  const flush = () => {
    if (!inWord) return;
    tokens.push({ value: cur, dynamic });
    cur = "";
    inWord = false;
    dynamic = false;
  };

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quote === "'") {
      if (ch === "'") quote = "";
      else cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = "";
      else if (ch === "\\" && i + 1 < segment.length && '"\\$`\n'.includes(segment[i + 1])) cur += segment[++i];
      else {
        if (ch === "$" || ch === "`") dynamic = true;
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
      continue;
    }
    if (ch === "\\" && i + 1 < segment.length) {
      cur += segment[++i];
      inWord = true;
      continue;
    }
    if (ch === "#" && !inWord) break;
    if (/\s/.test(ch)) {
      flush();
      continue;
    }
    if (ch === "$" || ch === "`") dynamic = true;
    cur += ch;
    inWord = true;
  }
  flush();
  return tokens;
}

function parseSegment(segment: string): ParsedGhPr | null {
  const tokens = tokenize(segment);
  let i = 0;
  while (i < tokens.length) {
    const word = tokens[i].value;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word) || WRAPPERS.has(word)) {
      i++;
      continue;
    }
    break;
  }
  if (i + 2 >= tokens.length) return null;
  if (basename(tokens[i].value) !== "gh") return null;
  if (tokens[i + 1].value !== "pr") return null;
  const action = tokens[i + 2].value;
  if (action !== "create" && action !== "edit") return null;

  let title: string | undefined;
  let titleDynamic = false;
  let repo: string | undefined;
  let ref: string | undefined;
  let dryRun = false;
  let afterDash = false;

  for (let j = i + 3; j < tokens.length; j++) {
    const tok = tokens[j];
    const w = tok.value;
    if (!afterDash && w === "--") {
      afterDash = true;
      continue;
    }
    if (!afterDash && w.startsWith("-") && w !== "-") {
      if (w === "--dry-run") {
        dryRun = true;
        continue;
      }
      if (w === "-t" || w === "--title") {
        const next = tokens[++j];
        if (next) {
          title = next.value;
          titleDynamic = next.dynamic;
        }
        continue;
      }
      if (w.startsWith("--title=") || w.startsWith("-t=")) {
        title = w.slice(w.indexOf("=") + 1);
        titleDynamic = tok.dynamic;
        continue;
      }
      if (w === "-R" || w === "--repo") {
        const next = tokens[++j];
        if (next && !next.dynamic) repo = next.value;
        continue;
      }
      if (w.startsWith("--repo=") || w.startsWith("-R=")) {
        if (!tok.dynamic) repo = w.slice(w.indexOf("=") + 1);
        continue;
      }
      if (VALUE_FLAGS.has(w)) {
        j++;
        continue;
      }
      continue;
    }
    if (ref === undefined && !tok.dynamic) ref = w;
  }

  if (action === "create" && dryRun) return null;
  if (action === "edit" && title === undefined) return null;
  return { action, title, titleDynamic, repo, ref };
}

export function parseGhPrCommand(script: string): ParsedGhPr | null {
  let match: ParsedGhPr | null = null;
  for (const segment of splitSegments(script)) {
    const parsed = parseSegment(segment);
    if (parsed) match = parsed;
  }
  return match;
}

export function extractPrFromOutput(text: string): { number: number; url: string } | null {
  let match: { number: number; url: string } | null = null;
  for (const hit of text.matchAll(/https?:\/\/[^\s/]+\/[^/\s]+\/[^/\s]+\/pull\/(\d+)/g)) {
    const number = Number.parseInt(hit[1], 10);
    if (Number.isInteger(number) && number > 0) match = { number, url: hit[0] };
  }
  return match;
}

function extractPrNumberFromRef(ref?: string): number | null {
  if (!ref) return null;
  const bare = ref.match(/^#?(\d+)$/);
  if (bare) return Number.parseInt(bare[1], 10);
  const url = ref.match(/\/pull\/(\d+)(?:[/?#]|$)/);
  return url ? Number.parseInt(url[1], 10) : null;
}

function succeededOutput(toolResult: unknown): string | null {
  let output = "";
  if (toolResult && typeof toolResult === "object") {
    const result = toolResult as Record<string, unknown>;
    const type = result.resultType ?? result.result_type;
    if (typeof type === "string" && type !== "success") return null;
    const text = result.textResultForLlm ?? result.text_result_for_llm;
    if (typeof text === "string") output = text;
  } else if (typeof toolResult === "string") {
    output = toolResult;
  }
  const exit = output.match(/<(?:exited with exit code|shellId:[^>\n]*completed with exit code)\s+(\d+)>/);
  if (exit && exit[1] !== "0") return null;
  return output;
}

function viewPr(cwd: string, ref?: string, repo?: string): { number: number; title: string; url?: string } | null {
  const args = ["pr", "view"];
  if (ref) args.push(ref);
  if (repo) args.push("--repo", repo);
  args.push("--json", "number,title,url");
  try {
    const raw = execFileSync("gh", args, {
      cwd,
      encoding: "utf8",
      timeout: 10_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const parsed = JSON.parse(raw);
    if (!Number.isInteger(parsed?.number) || parsed.number <= 0) return null;
    if (typeof parsed?.title !== "string" || !parsed.title.trim()) return null;
    return {
      number: parsed.number,
      title: parsed.title,
      url: typeof parsed.url === "string" ? parsed.url : undefined,
    };
  } catch {
    return null;
  }
}

async function run(env = process.env) {
  if (env.FACTORY_COORDINATOR === "0") return;
  const taskId = env.FACTORY_TASK;
  const role = env.FACTORY_ROLE;
  const file = env.FACTORY_FILE;
  if (!taskId || !role || !file || !TASK_ROLES.has(role)) return;

  const input = JSON.parse(readFileSync(0, "utf8"));
  if (!input || typeof input !== "object") return;
  const toolName = input.toolName ?? input.tool_name;
  if (toolName !== "bash" && toolName !== "Bash") return;

  const rawArgs = input.toolArgs ?? input.tool_input;
  const args = typeof rawArgs === "string" ? JSON.parse(rawArgs) : rawArgs;
  if (!args || typeof args !== "object" || typeof args.command !== "string") return;

  const output = succeededOutput(input.toolResult ?? input.tool_result);
  if (output === null) return;

  const parsed = parseGhPrCommand(args.command);
  if (!parsed) return;

  const factory = JSON.parse(readFileSync(file, "utf8"));
  const task = (factory?.tasks ?? []).find((candidate: any) => candidate?.id === taskId);
  if (!task) return;
  const worker = task.workers && Object.hasOwn(task.workers, role) ? task.workers[role] : undefined;
  const session = hookSession(input);
  if (typeof worker?.session === "string" && worker.session && session && worker.session !== session) return;

  const fromOut = extractPrFromOutput(output);
  let number = fromOut?.number ?? (parsed.action === "edit" ? extractPrNumberFromRef(parsed.ref) : null);
  let prUrl = fromOut?.url;
  let title = parsed.title && !parsed.titleDynamic ? parsed.title : undefined;

  if (!number || !title) {
    const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : process.cwd();
    const viewed = viewPr(cwd, parsed.ref ?? (number ? String(number) : undefined), parsed.repo);
    if (viewed) {
      number = viewed.number;
      title = viewed.title;
      prUrl = prUrl ?? viewed.url;
    }
  }
  if (!number || !title) return;

  const name = workerName({ role, ref: `#${number}`, summary: title });
  if (worker?.name === name) return;

  const values: Record<string, string> = {
    task: taskId,
    workers: JSON.stringify({ [role]: { name } }),
  };
  if (task.feedback && task.feedback.acknowledged_id === task.feedback.id) {
    values["expected-revision"] = String(task.revision ?? 0);
    values["feedback-id"] = task.feedback.id;
  }
  const { update } = await import("../skills/lifecycle/tasks.ts");
  try {
    await update(file, values, { source: "coordinator" });
  } catch {}

  const data: Record<string, unknown> = {
    role,
    name,
    pr_number: number,
    pr_title: title,
  };
  if (prUrl) data.pr = prUrl;
  const pane = env.REX_BLOCK || worker?.pane;
  if (typeof pane === "string" && pane) data.pane = pane;
  if (typeof worker?.window === "string" && worker.window) data.window = worker.window;

  const { emit, resolveFactory } = await import("../skills/lifecycle/broker.ts");
  await emit(await resolveFactory(file), { type: "worker.renamed", task: taskId, source: "pr-title", data });
}

export async function main(_argv: string[]) {
  try {
    await run();
  } catch {}
}
