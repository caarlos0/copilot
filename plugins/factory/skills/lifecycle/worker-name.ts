import { parseArgs } from "node:util";

const usage = `Usage:
  node factory.mjs worker-name --role ROLE --ref REF [--summary TEXT]

Prints the --name of a worker Copilot session: "<ref>: <summary> (<role>)".
ROLE is investigation (investigate), implementation (implement), review
(review), backlog (find work) or improve (improve).
REF is "#N" (PR number when open, else issue number), "owner/repo#N", a bare
number (read as "#N"), a task ID, or a rule ID. The name has at most 100
characters; a long title ends with "…", and the ref and role never get cut.`;

const MAX = 100;
const ROLES: Record<string, string> = {
  investigation: "investigate",
  implementation: "implement",
  review: "review",
  backlog: "find work",
  improve: "improve",
};

const clean = (text?: string) =>
  String(text ?? "")
    .replace(/["'`\u2018\u2019\u201c\u201d]/g, "")
    .replace(/\s+/g, " ")
    .trim();

export function workerName({ role, ref, summary }: { role?: string; ref?: string; summary?: string }) {
  const label = ROLES[role as string];
  if (!label) throw new Error(`unknown role "${role}"; use ${Object.keys(ROLES).join(", ")}`);
  let id = clean(ref);
  if (!id) throw new Error("ref is required");
  if (/^\d+$/.test(id)) id = `#${id}`;
  const suffix = ` (${label})`;
  const base = `${id}${suffix}`;
  if (Array.from(base).length > MAX) throw new Error(`"${base}" is longer than ${MAX} characters`);
  const chars = Array.from(clean(summary));
  const room = MAX - Array.from(`${id}: ${suffix}`).length;
  if (!chars.length || room < 1) return base;
  const text = chars.length <= room ? chars.join("") : `${chars.slice(0, room - 1).join("").trimEnd()}…`;
  return `${id}: ${text}${suffix}`;
}

export function main(argv: string[]) {
  try {
    const { values } = parseArgs({
      args: argv,
      options: { role: { type: "string" }, ref: { type: "string" }, summary: { type: "string" } },
      strict: true,
    });
    console.log(workerName(values));
  } catch (error) {
    console.error(`${(error as Error).message}\n\n${usage}`);
    process.exit(1);
  }
}
