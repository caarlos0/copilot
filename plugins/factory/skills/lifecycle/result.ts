import { execFileSync } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import writeFileAtomic from "write-file-atomic";
import {
  emit,
  eventsFile,
  prepareEvent,
  recordRefusal,
  RefusedError,
  resolveFactory,
  UsageError,
  workerOutcomes,
  type NewEvent,
} from "./broker.ts";
import { ConflictError } from "./conflict.ts";
import { defaultBranch, isAncestor as gitIsAncestor } from "./default-branch.ts";
import {
  artifactName,
  fullSHA,
  isObject,
  maxWorkerSummary,
  parseBlocker,
  prURL,
  resourceId,
  timestamp,
  validate,
  workerRoles,
  type Factory,
  type Rule,
  type State,
  type Task,
  type Worker,
  type WorkerRole,
  ownsPr,
  reviewSession,
} from "./factory-data.ts";
import { previewTaskUpdate, update } from "./tasks.ts";

const investigationVerdicts = ["implement", "already-fixed", "duplicate", "invalid"] as const;
const reviewDispositions = ["findings", "clean", "noop", "skipped", "failed"] as const;
const resolutionHints = ["already-fixed", "completed"] as const;

type WorkerOutcome = (typeof workerOutcomes)[number];
type InvestigationVerdict = (typeof investigationVerdicts)[number];
type ReviewDisposition = (typeof reviewDispositions)[number];
type ResolutionHint = (typeof resolutionHints)[number];

type ReviewRecord = {
  id?: string | number | null;
  url?: string | null;
  event?: string | null;
  commit?: string | null;
};

type ValidatedTaskResult = Record<string, unknown> & {
  task: string;
  role: WorkerRole;
  updated_at: string;
  outcome: WorkerOutcome;
  summary: string;
  feedback_id: string | null;
  verdict: InvestigationVerdict | null;
  pr: string | null;
  head: string | null;
  review: ReviewRecord | null;
  merge_authorization: string | Record<string, unknown> | null;
  merged: boolean;
  merge_commit?: string | null;
  blocker: unknown;
  evidence: Record<string, unknown>;
  review_disposition?: ReviewDisposition | null;
  resolution_hint?: ResolutionHint | null;
  worker_fixable?: boolean | null;
};

type ValidatedRuleResult = Record<string, unknown> & {
  task: string;
  role: "improve" | "backlog";
  updated_at: string;
  outcome: WorkerOutcome;
  feedback_id: null;
  summary?: string | null;
  blocker?: unknown;
};

type PublishOutput = {
  status: "published" | "dry-run" | "error" | "partial";
  reason: string | null;
  result: string | null;
  outcome: string | null;
  head: string | null;
  feedback_id: string | null;
  event_id: string | null;
};

type ApplyOutput = {
  status: "applied" | "dry-run" | "unchanged" | "error";
  reason: string | null;
  task: string | null;
  role: string | null;
  old_state: State | null;
  state: State | null;
  head: string | null;
  revision: number | null;
};

type PrSnapshot = {
  headRefOid: string | null;
  state: string;
  mergeCommit: { oid?: string | null } | null;
};

class ResultError extends Error {
  exitCode: 1 | 2;
  reason: string;
  constructor(exitCode: 1 | 2, reason: string, message: string) {
    super(message);
    this.exitCode = exitCode;
    this.reason = reason;
  }
}

const usage = `Validate, publish, or apply a worker result.

Usage:
  node factory.mjs result publish FILE (--task ID | --rule ID) --role ROLE --input ABS_JSON [--dry-run]
  node factory.mjs result apply FILE --task ID --role ROLE [--dry-run]

publish  Validates INPUT JSON, atomically replaces the recorded worker result file in the
         state directory, and emits worker.result (plus worker.blocked on blocked or
         pr.merged on a PR landing). Prints one JSON object:
         {status, reason, result, outcome, head, feedback_id, event_id}.
apply    Reads the recorded task result from disk, checks feedback, launch/replay fences,
         and live Git/GitHub evidence, then applies the transition and summary mirror in
         one revision-fenced factory write. Prints one JSON object:
         {status, reason, task, role, old_state, state, head, revision}.

Optional explicit task result fields:
  review_disposition   findings | clean | noop | skipped | failed
  resolution_hint      already-fixed | completed
  worker_fixable       boolean
  merge_commit         full 40-character commit SHA (required for PR landings)

Options:
  --dry-run   Run full validation and read-only Git/gh checks without writing files,
              taking locks, recording stops, or emitting events.
  -h, --help  Show this help.

Diagnostics go to stderr.
Exit: 0 success/dry-run/unchanged, 1 operational/refusal/partial, 2 invalid usage or schema.`;

function isFullSHA(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
}

function ruleRole(rule: Rule): "improve" | "backlog" {
  return rule.kind === "improve" ? "improve" : "backlog";
}

function blockerReason(blocker: unknown): string {
  if (typeof blocker === "string") return blocker;
  if (isObject(blocker) && typeof (blocker as { reason?: unknown }).reason === "string") {
    return (blocker as { reason: string }).reason;
  }
  return "Worker blocked";
}

async function loadCanonicalFactory(file: string): Promise<{ path: string; factory: Factory }> {
  const abs = resolve(file);
  let info;
  try {
    info = await lstat(abs);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new ResultError(1, "factory-not-found", `Factory file does not exist: ${file}`);
    }
    throw error;
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new ResultError(1, "ambiguous-factory", `Factory file must be a regular file, not a symlink or directory: ${file}`);
  }
  const canonical = await resolveFactory(abs);
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(canonical, "utf8"));
  } catch (error) {
    throw new ResultError(2, "invalid-factory", `Factory file is not valid JSON: ${(error as Error).message}`);
  }
  try {
    validate(parsed);
  } catch (error) {
    throw new ResultError(2, "invalid-factory", `Factory file failed validation: ${(error as Error).message}`);
  }
  return { path: canonical, factory: parsed as Factory };
}

function reservedArtifactNames(canonicalFactory: string): Set<string> {
  const base = basename(canonicalFactory);
  const stem = basename(canonicalFactory, extname(canonicalFactory));
  return new Set([
    base,
    basename(eventsFile(canonicalFactory)),
    `${stem}-waiter.pid`,
    `${stem}-waiter-exit.json`,
    `${stem}-sessions.jsonl`,
    `${base}.write.lock`,
  ]);
}

function checkResultDestination(
  canonicalFactory: string,
  factory: Factory,
  resultName: string,
  ownerKey: string,
) {
  try {
    artifactName(resultName, "worker.result");
  } catch (error) {
    throw new ResultError(1, "invalid-result-path", (error as Error).message);
  }
  if (reservedArtifactNames(canonicalFactory).has(resultName)) {
    throw new ResultError(1, "result-collision", `Result filename ${resultName} collides with a factory artifact.`);
  }
  for (const task of factory.tasks) {
    for (const [role, worker] of Object.entries(task.workers ?? {})) {
      if (!worker?.result) continue;
      if (`task:${task.id}:${role}` !== ownerKey && worker.result === resultName) {
        throw new ResultError(1, "result-collision", `Result filename ${resultName} is also recorded on task ${task.id} (${role}).`);
      }
    }
  }
  for (const rule of factory.rules) {
    if (!rule.worker?.result) continue;
    if (`rule:${rule.id}` !== ownerKey && rule.worker.result === resultName) {
      throw new ResultError(1, "result-collision", `Result filename ${resultName} is also recorded on rule ${rule.id}.`);
    }
  }
}

async function assertSafeRegularPath(filePath: string, { mustExist }: { mustExist: boolean }) {
  try {
    const info = await lstat(filePath);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new ResultError(1, "unsafe-path", `Path must be a regular file, not a symlink or directory: ${filePath}`);
    }
  } catch (error) {
    if (error instanceof ResultError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      if (mustExist) throw new ResultError(1, "missing-file", `File does not exist: ${filePath}`);
      return;
    }
    throw error;
  }
}

async function readJsonObject(filePath: string, missingReason: string): Promise<Record<string, unknown>> {
  await assertSafeRegularPath(filePath, { mustExist: true }).catch((error) => {
    if (error instanceof ResultError && error.reason === "missing-file") {
      throw new ResultError(1, missingReason, error.message);
    }
    throw error;
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(filePath, "utf8"));
  } catch (error) {
    throw new ResultError(2, "invalid-json", `File ${filePath} is not valid JSON: ${(error as Error).message}`);
  }
  if (!isObject(parsed)) {
    throw new ResultError(2, "invalid-result", `Result in ${filePath} must be a JSON object.`);
  }
  return parsed;
}

function validateBlockerValue(value: unknown, field: string) {
  if (typeof value === "string") {
    if (!value.trim()) throw new ResultError(2, "invalid-result", `${field} must be a non-empty string or blocker object.`);
    try {
      return parseBlocker(value);
    } catch (error) {
      throw new ResultError(2, "invalid-result", (error as Error).message);
    }
  }
  if (isObject(value)) {
    try {
      return parseBlocker(JSON.stringify(value));
    } catch (error) {
      throw new ResultError(2, "invalid-result", (error as Error).message);
    }
  }
  throw new ResultError(2, "invalid-result", `${field} must be a non-empty string, blocker object, or null.`);
}

function validateEvidence(value: unknown) {
  if (!isObject(value)) throw new ResultError(2, "invalid-result", "evidence must be a JSON object.");
  const ev = value as Record<string, unknown>;
  for (const key of ["reproduction", "checks", "gaps"]) {
    if (ev[key] !== undefined && typeof ev[key] !== "string") {
      throw new ResultError(2, "invalid-result", `evidence.${key} must be a string.`);
    }
  }
  if (ev.pushed !== undefined && typeof ev.pushed !== "boolean") {
    throw new ResultError(2, "invalid-result", "evidence.pushed must be a boolean.");
  }
}

function validateReviewObject(value: unknown) {
  if (value === null) return;
  if (!isObject(value)) throw new ResultError(2, "invalid-result", "review must be an object or null.");
  const review = value as Record<string, unknown>;
  if (review.id !== undefined && review.id !== null && typeof review.id !== "string" && typeof review.id !== "number") {
    throw new ResultError(2, "invalid-result", "review.id must be a string, number, or null.");
  }
  if (review.url !== undefined && review.url !== null && (typeof review.url !== "string" || !review.url.trim())) {
    throw new ResultError(2, "invalid-result", "review.url must be a non-empty string or null.");
  }
  if (review.event !== undefined && review.event !== null && (typeof review.event !== "string" || !review.event.trim())) {
    throw new ResultError(2, "invalid-result", "review.event must be a non-empty string or null.");
  }
  if (review.commit !== undefined && review.commit !== null) {
    try {
      fullSHA(review.commit, "review.commit");
    } catch (error) {
      throw new ResultError(2, "invalid-result", (error as Error).message);
    }
  }
}

function validateResultOutcome(outcome: unknown) {
  if (typeof outcome !== "string" || !(workerOutcomes as readonly string[]).includes(outcome)) {
    throw new ResultError(2, "invalid-result", `outcome must be one of: ${workerOutcomes.join(", ")}.`);
  }
}

function validateTaskResult(
  input: Record<string, unknown>,
  task: Task,
  role: WorkerRole,
  { forPublish }: { forPublish: boolean },
): ValidatedTaskResult {
  const out: Record<string, unknown> = structuredClone(input);

  if (out.task === undefined) {
    if (!forPublish) throw new ResultError(2, "invalid-result", 'Result is missing "task".');
    out.task = task.id;
  } else if (out.task !== task.id) {
    throw new ResultError(forPublish ? 2 : 1, "result-mismatch", `Result task ${JSON.stringify(out.task)} does not match ${JSON.stringify(task.id)}.`);
  }

  if (out.role === undefined) {
    if (!forPublish) throw new ResultError(2, "invalid-result", 'Result is missing "role".');
    out.role = role;
  } else if (out.role !== role) {
    throw new ResultError(forPublish ? 2 : 1, "result-mismatch", `Result role ${JSON.stringify(out.role)} does not match ${JSON.stringify(role)}.`);
  }

  if (out.updated_at === undefined) {
    if (!forPublish) throw new ResultError(2, "invalid-result", 'Result is missing "updated_at".');
    out.updated_at = new Date().toISOString();
  } else {
    try {
      timestamp(out.updated_at, "updated_at");
    } catch (error) {
      throw new ResultError(2, "invalid-result", (error as Error).message);
    }
  }

  validateResultOutcome(out.outcome);

  if (typeof out.summary !== "string" || !out.summary.trim() || out.summary.length > maxWorkerSummary) {
    throw new ResultError(2, "invalid-result", `summary must be a non-empty string of at most ${maxWorkerSummary} characters.`);
  }

  // Feedback fence: never stamp a current feedback ID onto old evidence.
  if (task.feedback != null) {
    if (task.feedback.acknowledged_id !== task.feedback.id) {
      throw new ResultError(1, "feedback-pending", `Task ${task.id} has pending dashboard feedback ${task.feedback.id}. Acknowledge it before publishing or applying results.`);
    }
    if (!Object.hasOwn(input, "feedback_id") || out.feedback_id !== task.feedback.id) {
      throw new ResultError(1, forPublish ? "feedback-mismatch" : "stale-feedback", `Result feedback_id must explicitly match ${task.feedback.id}.`);
    }
  } else if (out.feedback_id === undefined) {
    out.feedback_id = null;
  } else if (out.feedback_id !== null) {
    throw new ResultError(1, forPublish ? "feedback-mismatch" : "stale-feedback", `Task ${task.id} has no feedback, so feedback_id must be null.`);
  }

  // Required task envelope fields.
  for (const key of ["verdict", "pr", "head", "review", "merge_authorization", "merged", "blocker", "evidence"]) {
    if (!Object.hasOwn(out, key)) {
      throw new ResultError(2, "invalid-result", `Task result is missing required field "${key}".`);
    }
  }

  if (out.verdict !== null && (typeof out.verdict !== "string" || !(investigationVerdicts as readonly string[]).includes(out.verdict))) {
    throw new ResultError(2, "invalid-result", `verdict must be null or one of: ${investigationVerdicts.join(", ")}.`);
  }
  if (out.pr !== null) {
    try {
      out.pr = prURL(out.pr, "pr");
    } catch (error) {
      throw new ResultError(2, "invalid-result", (error as Error).message);
    }
  }
  try {
    fullSHA(out.head, "head");
  } catch (error) {
    throw new ResultError(2, "invalid-result", (error as Error).message);
  }
  validateReviewObject(out.review);
  if (out.merge_authorization !== null && !(typeof out.merge_authorization === "string" && out.merge_authorization.trim()) && !isObject(out.merge_authorization)) {
    throw new ResultError(2, "invalid-result", "merge_authorization must be a non-empty string, object, or null.");
  }
  if (typeof out.merged !== "boolean") {
    throw new ResultError(2, "invalid-result", "merged must be a boolean.");
  }
  if (out.merge_commit !== undefined && out.merge_commit !== null) {
    try {
      fullSHA(out.merge_commit, "merge_commit");
    } catch (error) {
      throw new ResultError(2, "invalid-result", (error as Error).message);
    }
  }
  if (out.outcome === "blocked") {
    if (out.blocker === null) throw new ResultError(2, "invalid-result", 'blocker is required when outcome is "blocked".');
    validateBlockerValue(out.blocker, "blocker");
  } else if (out.blocker !== null) {
    throw new ResultError(2, "invalid-result", 'blocker must be null unless outcome is "blocked".');
  }
  validateEvidence(out.evidence);

  if (out.review_disposition !== undefined && out.review_disposition !== null && (typeof out.review_disposition !== "string" || !(reviewDispositions as readonly string[]).includes(out.review_disposition))) {
    throw new ResultError(2, "invalid-result", `review_disposition must be one of: ${reviewDispositions.join(", ")}.`);
  }
  if (out.resolution_hint !== undefined && out.resolution_hint !== null && (typeof out.resolution_hint !== "string" || !(resolutionHints as readonly string[]).includes(out.resolution_hint))) {
    throw new ResultError(2, "invalid-result", `resolution_hint must be one of: ${resolutionHints.join(", ")}.`);
  }
  if (out.worker_fixable !== undefined && out.worker_fixable !== null && typeof out.worker_fixable !== "boolean") {
    throw new ResultError(2, "invalid-result", "worker_fixable must be a boolean or null.");
  }

  // Conditional role/outcome checks.
  if (role === "investigation" && out.outcome === "complete" && out.verdict === null) {
    throw new ResultError(2, "invalid-result", `Complete investigation result requires verdict (${investigationVerdicts.join(", ")}).`);
  }
  if (role === "implementation" && out.outcome === "complete") {
    if (out.merged) {
      if (!isFullSHA(out.head)) {
        throw new ResultError(2, "invalid-result", "Complete merged implementation result requires a full 40-character head SHA.");
      }
      if ((out.pr ?? task.pr) != null && !isFullSHA(out.merge_commit)) {
        throw new ResultError(2, "invalid-result", "Complete merged PR implementation result requires a full 40-character merge_commit SHA.");
      }
    } else if (out.resolution_hint == null && !isFullSHA(out.head)) {
      throw new ResultError(2, "invalid-result", "Complete implementation result requires a full 40-character head SHA or resolution_hint.");
    }
  }

  return out as ValidatedTaskResult;
}

function validateRuleResult(input: Record<string, unknown>, rule: Rule, role: "improve" | "backlog"): ValidatedRuleResult {
  const out: Record<string, unknown> = structuredClone(input);
  if (out.task === undefined) out.task = rule.id;
  else if (out.task !== rule.id) {
    throw new ResultError(2, "result-mismatch", `Rule result task ${JSON.stringify(out.task)} does not match rule ${JSON.stringify(rule.id)}.`);
  }
  if (out.role === undefined) out.role = role;
  else if (out.role !== role) {
    throw new ResultError(2, "result-mismatch", `Rule result role ${JSON.stringify(out.role)} does not match ${JSON.stringify(role)}.`);
  }
  if (out.updated_at === undefined) out.updated_at = new Date().toISOString();
  else {
    try {
      timestamp(out.updated_at, "updated_at");
    } catch (error) {
      throw new ResultError(2, "invalid-result", (error as Error).message);
    }
  }
  if (out.feedback_id === undefined) out.feedback_id = null;
  else if (out.feedback_id !== null) {
    throw new ResultError(2, "invalid-result", "Rule result feedback_id must be null.");
  }
  validateResultOutcome(out.outcome);
  if (out.summary !== undefined && out.summary !== null) {
    if (typeof out.summary !== "string" || !out.summary.trim() || out.summary.length > maxWorkerSummary) {
      throw new ResultError(2, "invalid-result", `summary must be a non-empty string of at most ${maxWorkerSummary} characters.`);
    }
  }
  if (out.outcome === "blocked") {
    if (out.blocker == null) throw new ResultError(2, "invalid-result", 'blocker is required when outcome is "blocked".');
    validateBlockerValue(out.blocker, "blocker");
  }
  if (rule.kind === "improve") {
    if (out.format !== undefined && out.format !== "factory-improve/v1") {
      throw new ResultError(2, "invalid-result", 'Improve rule result format must be "factory-improve/v1".');
    }
    if (out.change != null && (!isObject(out.change) || out.change.kind !== "rule"
      || typeof out.change.apply !== "string" || !out.change.apply.trim())) {
      throw new ResultError(2, "invalid-result", 'An improve change must have kind "rule" and "apply" must describe the exact factory rules edit.');
    }
  }
  return out as ValidatedRuleResult;
}

function checkPrMatchesProject(prUrl: string, project: string) {
  const url = new URL(prURL(prUrl, "pr"));
  const [, owner, repo] = url.pathname.split("/");
  if (`${owner}/${repo}`.toLowerCase() !== project.toLowerCase()) {
    throw new ResultError(1, "pr-project-mismatch", `Pull request ${prUrl} does not belong to project ${project}.`);
  }
}

function viewPR(prUrl: string): PrSnapshot {
  let stdout: string;
  try {
    stdout = execFileSync("gh", ["pr", "view", prUrl, "--json", "headRefOid,state,mergeCommit"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr?.trim();
    throw new ResultError(1, "gh-unavailable", `Unable to verify PR ${prUrl} via gh: ${stderr || (error as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch (error) {
    throw new ResultError(1, "gh-unavailable", `gh pr view returned invalid JSON for ${prUrl}: ${(error as Error).message}`);
  }
  if (!isObject(parsed) || typeof parsed.state !== "string") {
    throw new ResultError(1, "gh-unavailable", `gh pr view returned an unexpected payload for ${prUrl}.`);
  }
  const mergeCommit = isObject(parsed.mergeCommit)
    ? { oid: typeof parsed.mergeCommit.oid === "string" ? parsed.mergeCommit.oid : undefined }
    : null;
  return {
    headRefOid: typeof parsed.headRefOid === "string" ? parsed.headRefOid : null,
    state: parsed.state,
    mergeCommit,
  };
}

function runGit(cwd: string, ...args: string[]): string {
  try {
    return execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr?.trim();
    throw new ResultError(1, "git-unavailable", `git ${args.join(" ")} failed in ${cwd}: ${stderr || (error as Error).message}`);
  }
}

function isAncestor(cwd: string, ancestor: string, descendant: string): boolean {
  try {
    return gitIsAncestor(cwd, ancestor, descendant);
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr?.trim();
    throw new ResultError(1, "git-unavailable", `git merge-base failed in ${cwd}: ${stderr || (error as Error).message}`);
  }
}

function closedPrBlocker(prUrl: string) {
  return JSON.stringify({
    reason: `Pull request ${prUrl} was closed without merge. Decide whether to reopen or replace it, or cancel the task.`,
    class: "user-decision",
    owner: "operator",
    options: [
      { label: "Reopen or replace the pull request and continue implementation", state: "implementation", recommended: true },
      { label: "Cancel the task" },
    ],
  });
}

function requireStructuredBlocker(blocker: unknown): string {
  const parsed = validateBlockerValue(blocker, "blocker");
  if (!parsed.class || !parsed.owner) {
    throw new ResultError(1, "incomplete-blocker", "External blocker requires both class and owner.");
  }
  if (parsed.class === "user-decision") {
    const options = parsed.options ?? [];
    if (!options.length || !options.some((opt) => opt.recommended === true)) {
      throw new ResultError(1, "incomplete-blocker", "user-decision blocker requires options with one recommended choice.");
    }
  }
  return JSON.stringify(parsed);
}

async function runPublish(args: {
  file: string;
  taskId?: string;
  ruleId?: string;
  role: string;
  input: string;
  dryRun: boolean;
}): Promise<{ exitCode: number; output: PublishOutput; errorMessage?: string }> {
  const baseOut = (overrides: Partial<PublishOutput>): PublishOutput => ({
    status: "error",
    reason: null,
    result: null,
    outcome: null,
    head: null,
    feedback_id: null,
    event_id: null,
    ...overrides,
  });

  if (!isAbsolute(args.input)) {
    return {
      exitCode: 2,
      output: baseOut({ reason: "usage" }),
      errorMessage: "--input must be an absolute path.",
    };
  }

  let canonicalFactory = "";
  let resultName: string | null = null;
  let normalized: Record<string, unknown> | null = null;
  let targetId = "";
  let planned: NewEvent[] = [];

  try {
    const loaded = await loadCanonicalFactory(args.file);
    canonicalFactory = loaded.path;
    const { factory } = loaded;
    const rawInput = await readJsonObject(args.input, "missing-input");

    if (args.taskId !== undefined) {
      if (!workerRoles.includes(args.role as WorkerRole)) {
        throw new ResultError(2, "usage", `Task role must be one of: ${workerRoles.join(", ")}.`);
      }
      const role = args.role as WorkerRole;
      const task = factory.tasks.find((item) => item.id === args.taskId);
      if (!task) throw new ResultError(1, "task-not-found", `Unknown task: ${args.taskId}`);
      const worker = task.workers?.[role];
      if (!worker) throw new ResultError(1, "worker-not-found", `Task ${task.id} has no recorded ${role} worker.`);
      if (!worker.result) throw new ResultError(1, "missing-result-path", `Task ${task.id} (${role}) has no recorded result filename.`);

      resultName = worker.result;
      targetId = task.id;
      checkResultDestination(canonicalFactory, factory, resultName, `task:${task.id}:${role}`);
      normalized = validateTaskResult(rawInput, task, role, { forPublish: true });

      planned.push({
        type: "worker.result",
        task: task.id,
        source: "worker",
        data: {
          role,
          outcome: normalized.outcome,
          head: normalized.head ?? null,
          result: resultName,
          feedback_id: normalized.feedback_id ?? null,
          summary: normalized.summary,
        },
      });
      if (normalized.outcome === "blocked") {
        planned.push({
          type: "worker.blocked",
          task: task.id,
          source: "worker",
          data: {
            role,
            reason: blockerReason(normalized.blocker),
            result: resultName,
          },
        });
      }
      const effectivePr = normalized.pr ?? task.pr ?? null;
      if (role === "implementation" && normalized.outcome === "complete" && normalized.merged === true && effectivePr != null) {
        planned.push({
          type: "pr.merged",
          task: task.id,
          source: "worker",
          data: {
            role,
            pr: effectivePr,
            head: normalized.head,
            merge_commit: normalized.merge_commit,
          },
        });
      }
    } else {
      const rule = factory.rules.find((item) => item.id === args.ruleId);
      if (!rule) throw new ResultError(1, "rule-not-found", `Unknown rule: ${args.ruleId}`);
      const expectedRole = ruleRole(rule);
      if (args.role !== expectedRole) {
        throw new ResultError(2, "usage", `Rule ${rule.id} uses role "${expectedRole}", not "${args.role}".`);
      }
      const worker = rule.worker;
      if (!worker) throw new ResultError(1, "worker-not-found", `Rule ${rule.id} has no recorded worker.`);
      if (!worker.result) throw new ResultError(1, "missing-result-path", `Rule ${rule.id} has no recorded result filename.`);

      resultName = worker.result;
      targetId = rule.id;
      checkResultDestination(canonicalFactory, factory, resultName, `rule:${rule.id}`);
      normalized = validateRuleResult(rawInput, rule, expectedRole);

      const change = isObject(normalized.change) ? normalized.change : null;
      const summary = typeof normalized.summary === "string"
        ? normalized.summary
        : typeof change?.summary === "string"
          ? change.summary
          : null;
      planned.push({
        type: "worker.result",
        task: rule.id,
        source: "worker",
        data: {
          role: expectedRole,
          outcome: normalized.outcome,
          head: null,
          result: resultName,
          feedback_id: null,
          ...(summary !== null && { summary }),
        },
      });
      if (normalized.outcome === "blocked") {
        planned.push({
          type: "worker.blocked",
          task: rule.id,
          source: "worker",
          data: {
            role: expectedRole,
            reason: blockerReason(normalized.blocker),
            result: resultName,
          },
        });
      }
    }

    const destPath = join(dirname(canonicalFactory), resultName);
    await assertSafeRegularPath(destPath, { mustExist: false });

    // Preflight every planned event before replacing the destination file.
    for (const event of planned) {
      try {
        await prepareEvent(canonicalFactory, event, { result: normalized });
      } catch (error) {
        if (!args.dryRun && error instanceof RefusedError) {
          await recordRefusal(canonicalFactory, event, error);
        }
        if (error instanceof UsageError) {
          throw new ResultError(2, "invalid-event", error.message);
        }
        if (error instanceof RefusedError) {
          throw new ResultError(1, error.kind, error.message);
        }
        throw new ResultError(1, "preflight-failed", (error as Error).message);
      }
    }

    const common = {
      result: resultName,
      outcome: normalized.outcome as string,
      head: (normalized.head ?? null) as string | null,
      feedback_id: (normalized.feedback_id ?? null) as string | null,
    };

    if (args.dryRun) {
      return {
        exitCode: 0,
        output: baseOut({ status: "dry-run", reason: null, ...common, event_id: null }),
      };
    }

    await writeFileAtomic(destPath, `${JSON.stringify(normalized, null, 2)}\n`, { mode: 0o600 });

    let primaryEventId: string | null = null;
    for (let i = 0; i < planned.length; i += 1) {
      try {
        const emitted = await emit(canonicalFactory, planned[i]);
        if (i === 0) primaryEventId = emitted.id;
      } catch (error) {
        if (error instanceof RefusedError) {
          await recordRefusal(canonicalFactory, planned[i], error);
        }
        return {
          exitCode: 1,
          output: baseOut({
            status: "partial",
            reason: "partial-emit",
            ...common,
            event_id: primaryEventId,
          }),
          errorMessage: `Result ${resultName} was saved for ${targetId}, but emitting ${planned[i].type} failed: ${(error as Error).message}`,
        };
      }
    }

    return {
      exitCode: 0,
      output: baseOut({ status: "published", reason: null, ...common, event_id: primaryEventId }),
    };
  } catch (error) {
    const outcome = typeof normalized?.outcome === "string" ? normalized.outcome : null;
    const head = typeof normalized?.head === "string" ? normalized.head : null;
    const feedback_id = typeof normalized?.feedback_id === "string" ? normalized.feedback_id : null;
    if (error instanceof ResultError) {
      return {
        exitCode: error.exitCode,
        output: baseOut({
          reason: error.reason,
          result: resultName,
          outcome,
          head,
          feedback_id,
        }),
        errorMessage: error.message,
      };
    }
    return {
      exitCode: 1,
      output: baseOut({
        reason: "operational-error",
        result: resultName,
        outcome,
        head,
        feedback_id,
      }),
      errorMessage: (error as Error).message,
    };
  }
}

function checkTaskResultTiming(worker: Worker, result: ValidatedTaskResult) {
  const resultMs = Date.parse(result.updated_at);
  const launchedMs = Date.parse(worker.launched_at ?? "");
  const summaryMs = Date.parse(worker.summary_at ?? "");
  if (resultMs < launchedMs) {
    throw new ResultError(1, "stale-worker-result", `Result updated_at ${result.updated_at} is older than worker launch ${worker.launched_at}.`);
  }
  if (resultMs < summaryMs) {
    throw new ResultError(1, "stale-result", `Result updated_at ${result.updated_at} is older than mirrored summary_at ${worker.summary_at}.`);
  }
  const replay = resultMs === summaryMs;
  if (replay && worker.summary !== result.summary) {
    throw new ResultError(1, "stale-result", `Result updated_at ${result.updated_at} matches mirrored summary_at with different content.`);
  }
  return {
    resultMs,
    replay,
    hasWorkerClock: Number.isFinite(summaryMs) || (worker.status !== "closed" && Number.isFinite(launchedMs)),
  };
}

const completeResultStates: Record<WorkerRole, readonly State[]> = {
  investigation: ["initial", "investigation"],
  implementation: ["implementation", "review"],
  review: ["review"],
};

function checkTaskResultState(task: Task, { role, outcome }: ValidatedTaskResult) {
  if (task.state === "resolved") {
    throw new ResultError(1, "task-resolved", `Task ${task.id} is already resolved. Refusing late ${role} result.`);
  }
  if (task.state === "blocked") {
    throw new ResultError(1, "task-blocked", `Task ${task.id} is blocked. Unblock it before applying a ${role} result.`);
  }
  if (outcome === "complete" && !completeResultStates[role].includes(task.state)) {
    const worker = role === "investigation" ? "late investigation" : role;
    throw new ResultError(1, "stale-state", `Task ${task.id} is in ${task.state}; refusing ${worker} result.`);
  }
}

export function inspectUnprocessedTaskResult(input: unknown, task: Task, workerRole: string, worker: Worker) {
  if (input === null) return null;
  if (!isObject(input)) return { error: "Result must be a JSON object." };
  try {
    if (input.outcome !== "complete") {
      validateResultOutcome(input.outcome);
      return null;
    }
    const role = workerRoles.find((role) => role === workerRole);
    if (!role) return { error: `Unknown worker role: ${workerRole}` };
    const result = validateTaskResult(input, task, role, { forPublish: false });
    const { resultMs, replay, hasWorkerClock } = checkTaskResultTiming(worker, result);
    if (replay) return null;
    checkTaskResultState(task, result);
    // Without a summary or active launch, use the task timestamp.
    if (!hasWorkerClock && !(resultMs > Date.parse(task.updated_at))) return null;
    return { head: result.head };
  } catch (error) {
    if (!(error instanceof ResultError)) throw error;
    return error.exitCode === 2 ? { error: error.message } : null;
  }
}

function planTaskApply(
  factory: Factory,
  task: Task,
  role: WorkerRole,
  worker: Worker,
  result: ValidatedTaskResult,
): { unchanged: true; reason: string } | { unchanged: false; values: Record<string, string> } {
  const { resultMs, replay } = checkTaskResultTiming(worker, result);
  if (replay) return { unchanged: true, reason: "already-applied" };
  checkTaskResultState(task, result);

  const values: Record<string, string> = {
    task: task.id,
    "expected-revision": String(task.revision ?? 0),
    workers: JSON.stringify({
      [role]: {
        summary: result.summary,
        summary_at: result.updated_at,
      },
    }),
  };
  if (task.feedback != null) values["feedback-id"] = task.feedback.id;
  if (resultMs > Date.now()) values["task-updated-at"] = result.updated_at;

  const outcome = result.outcome as WorkerOutcome;

  // Working / waiting: mirror summary without granting a transition.
  if (outcome === "working" || outcome === "waiting") {
    return { unchanged: false, values };
  }

  // Blocked outcome.
  if (outcome === "blocked") {
    if (result.worker_fixable === true) {
      return { unchanged: false, values };
    }
    values.state = "blocked";
    values.blocker = requireStructuredBlocker(result.blocker);
    values.note = blockerReason(result.blocker);
    values["next-action"] = "Resolve blocker and unblock task";
    return { unchanged: false, values };
  }

  // Complete outcome by role.
  if (role === "investigation") {
    if (result.verdict === "implement") {
      values.state = "implementation";
      values.note = result.summary;
      values["next-action"] = "Start implementation";
      return { unchanged: false, values };
    }
    if (result.verdict === "already-fixed" || result.verdict === "duplicate" || result.verdict === "invalid") {
      values.state = "resolved";
      values.resolution = result.verdict;
      values.note = result.summary;
      values["next-action"] = "Task resolved";
      return { unchanged: false, values };
    }
    throw new ResultError(1, "missing-verdict", `Investigation result for ${task.id} has no actionable verdict.`);
  }

  if (role === "implementation") {
    if (task.pr != null && result.pr != null && resourceId(task.pr) !== resourceId(result.pr)) {
      throw new ResultError(1, "pr-mismatch", `Result PR ${result.pr} does not match recorded task PR ${task.pr}.`);
    }
    const effectivePr: string | null = task.pr ?? result.pr ?? null;
    if (effectivePr != null) checkPrMatchesProject(effectivePr, factory.project);

    // Explicit no-work resolution.
    const hint = result.resolution_hint as ResolutionHint | null | undefined;
    if (result.merged !== true && hint != null) {
      values.state = "resolved";
      values.resolution = hint;
      values.note = result.summary;
      values["next-action"] = "Task resolved";
      return { unchanged: false, values };
    }

    // Verified landing (PR or local).
    if (result.merged === true) {
      if (effectivePr != null) {
        const prInfo = viewPR(effectivePr);
        if (prInfo.state === "CLOSED") {
          values.state = "blocked";
          values.blocker = closedPrBlocker(effectivePr);
          values.note = `PR ${effectivePr} closed without merge`;
          values["next-action"] = "Decide next step for closed PR";
          return { unchanged: false, values };
        }
        if (prInfo.state !== "MERGED") {
          throw new ResultError(1, "pr-not-merged", `PR ${effectivePr} is ${prInfo.state}, not MERGED.`);
        }
        const mergeOid = prInfo.mergeCommit?.oid ?? null;
        if (!isFullSHA(mergeOid)) {
          throw new ResultError(1, "missing-merge-commit", `Merged PR ${effectivePr} did not report a valid mergeCommit.oid.`);
        }
        if (result.merge_commit != null && result.merge_commit !== mergeOid) {
          throw new ResultError(1, "merge-commit-mismatch", `Result merge_commit ${result.merge_commit} does not match GitHub mergeCommit ${mergeOid}.`);
        }
        values.pr = effectivePr;
        if (isFullSHA(prInfo.headRefOid)) values.head = prInfo.headRefOid;
        else if (isFullSHA(result.head)) values.head = result.head;
        values.details = JSON.stringify({ merge_commit: mergeOid });
        values.state = "resolved";
        values.resolution = "merged";
        values.note = result.summary;
        values["next-action"] = "Task merged";
        return { unchanged: false, values };
      }

      // Local landing: requires no issue and no PR, and head ancestry in default branch.
      if (task.issue != null) {
        throw new ResultError(1, "pr-required", `Task ${task.id} has an issue and cannot resolve as a local merge without a PR.`);
      }
      if (!isFullSHA(result.head)) {
        throw new ResultError(1, "missing-head", `Local landing for ${task.id} requires a full 40-character head SHA.`);
      }
      const wt = task.worktree?.path;
      if (!wt) {
        throw new ResultError(1, "missing-worktree", `Task ${task.id} has no recorded worktree to verify local merge.`);
      }
      const base = defaultBranch(wt) ?? "main";
      if (!isAncestor(wt, result.head, base)) {
        throw new ResultError(1, "not-landed", `Head ${result.head} is not an ancestor of ${base}.`);
      }
      const mergeCommit = isFullSHA(result.merge_commit) ? result.merge_commit : result.head;
      if (mergeCommit !== result.head && !isAncestor(wt, mergeCommit, base)) {
        throw new ResultError(1, "not-landed", `Merge commit ${mergeCommit} is not an ancestor of ${base}.`);
      }
      values.head = result.head;
      values.details = JSON.stringify({ merge_commit: mergeCommit });
      values.state = "resolved";
      values.resolution = "merged";
      values.note = result.summary;
      values["next-action"] = "Task merged";
      return { unchanged: false, values };
    }

    // Normal implementation complete -> review.
    if (task.issue != null && effectivePr == null) {
      throw new ResultError(1, "pr-required", `Task ${task.id} has an issue and requires a PR before moving to review.`);
    }
    if (!isFullSHA(result.head)) {
      throw new ResultError(1, "missing-head", `Implementation result for ${task.id} requires a full 40-character head SHA.`);
    }
    if (effectivePr != null) {
      const prInfo = viewPR(effectivePr);
      if (prInfo.state === "CLOSED") {
        values.state = "blocked";
        values.blocker = closedPrBlocker(effectivePr);
        values.note = `PR ${effectivePr} closed without merge`;
        values["next-action"] = "Decide next step for closed PR";
        return { unchanged: false, values };
      }
      if (prInfo.state === "MERGED") {
        throw new ResultError(1, "pr-already-merged", `PR ${effectivePr} is already MERGED; report merged: true with merge_commit to resolve.`);
      }
      if (prInfo.headRefOid !== result.head) {
        throw new ResultError(1, "head-mismatch", `PR ${effectivePr} head is ${prInfo.headRefOid}, not ${result.head}.`);
      }
      values.pr = effectivePr;
    } else {
      const wt = task.worktree?.path;
      if (!wt) {
        throw new ResultError(1, "missing-worktree", `Task ${task.id} has no recorded worktree to verify local head.`);
      }
      const liveHead = runGit(wt, "rev-parse", "HEAD");
      if (liveHead !== result.head) {
        throw new ResultError(1, "head-mismatch", `Worktree ${wt} is at ${liveHead}, not ${result.head}.`);
      }
      if (runGit(wt, "status", "--porcelain") !== "") {
        throw new ResultError(1, "dirty-worktree", `Worktree ${wt} has uncommitted changes.`);
      }
      const base = defaultBranch(wt) ?? "main";
      if (!isAncestor(wt, base, result.head)) {
        throw new ResultError(1, "not-rebased", `Head ${result.head} does not descend from ${base}.`);
      }
    }

    values.head = result.head;
    if (result.head !== task.head && task.reviewed_head !== result.head) {
      values["reviewed-head"] = "null";
    }
    if (effectivePr != null && task.state === "review") {
      if (task.reviewed_head !== result.head) {
        values.note = result.summary;
        values["next-action"] = "Waiting for review on new PR head";
      }
      return { unchanged: false, values };
    }
    values.state = "review";
    values.note = result.summary;
    values["next-action"] = "Start review";
    return { unchanged: false, values };
  }

  // Review complete.
  const disposition = result.review_disposition as ReviewDisposition | null | undefined;
  if (!disposition) {
    throw new ResultError(1, "missing-review-disposition", `Complete review result for ${task.id} requires explicit review_disposition (${reviewDispositions.join(", ")}).`);
  }
  if (disposition === "skipped" || disposition === "failed") {
    // Mirror summary only; never mark reviewed or grant a transition.
    return { unchanged: false, values };
  }

  if (!isFullSHA(result.head)) {
    throw new ResultError(1, "missing-head", `Review result for ${task.id} requires a full 40-character head SHA.`);
  }

  let liveHead: string | null = null;
  if (task.pr != null) {
    checkPrMatchesProject(task.pr, factory.project);
    const prInfo = viewPR(task.pr);
    if (prInfo.state === "CLOSED") {
      values.state = "blocked";
      values.blocker = closedPrBlocker(task.pr);
      values.note = `PR ${task.pr} closed without merge`;
      values["next-action"] = "Decide next step for closed PR";
      return { unchanged: false, values };
    }
    if (prInfo.state === "MERGED") {
      throw new ResultError(1, "pr-already-merged", `PR ${task.pr} is already MERGED.`);
    }
    liveHead = prInfo.headRefOid;
  } else {
    const wt = task.worktree?.path;
    if (!wt) {
      throw new ResultError(1, "missing-worktree", `Task ${task.id} has no recorded worktree to verify reviewed head.`);
    }
    liveHead = runGit(wt, "rev-parse", "HEAD");
  }

  if (!isFullSHA(liveHead) || liveHead !== result.head) {
    throw new ResultError(1, "head-mismatch", `Live head is ${liveHead}, not reviewed head ${result.head}.`);
  }
  if (result.review?.commit != null && result.review.commit !== result.head) {
    throw new ResultError(1, "review-commit-mismatch", `Posted review.commit ${result.review.commit} does not match head ${result.head}.`);
  }

  values.head = liveHead;
  const session = reviewSession(task);
  if (session === "once" || session === "interactive") {
    // A one-time review of a PR the factory does not own; resolve it only once that
    // review is done. Findings count as done only when the posted review is recorded.
    if (disposition === "findings" && !result.review?.url) {
      throw new ResultError(1, "missing-review", `Review-only task ${task.id} has findings but no posted review; record the review (id, url, commit) before applying.`);
    }
    values["reviewed-head"] = liveHead;
    values.state = "resolved";
    values.resolution = "completed";
    values.note = result.summary;
    values["next-action"] = "Task resolved";
    return { unchanged: false, values };
  }
  if (disposition === "findings") {
    values["reviewed-head"] = "null";
    values.merge = "null";
    values.note = result.summary;
    if (task.pr != null) {
      values["next-action"] = ownsPr(task) ? "Waiting for new PR head via /pr loop" : "Waiting for the author's next PR head";
      return { unchanged: false, values };
    }
    values.state = "implementation";
    values["next-action"] = "Address review findings";
    return { unchanged: false, values };
  }

  // disposition === "clean" | "noop"
  values["reviewed-head"] = liveHead;
  values["next-action"] = task.pr != null && !ownsPr(task)
    ? "Review clean; following new PR heads"
    : "Review clean; ready to merge when authorized";
  return { unchanged: false, values };
}

export async function runApply(args: {
  file: string;
  taskId: string;
  role: string;
  dryRun: boolean;
}): Promise<{ exitCode: number; output: ApplyOutput; errorMessage?: string }> {
  const baseOut = (overrides: Partial<ApplyOutput>): ApplyOutput => ({
    status: "error",
    reason: null,
    task: args.taskId,
    role: args.role,
    old_state: null,
    state: null,
    head: null,
    revision: null,
    ...overrides,
  });

  if (!workerRoles.includes(args.role as WorkerRole)) {
    return {
      exitCode: 2,
      output: baseOut({ reason: "usage" }),
      errorMessage: `Task role must be one of: ${workerRoles.join(", ")}.`,
    };
  }
  const role = args.role as WorkerRole;

  let oldState: State | null = null;
  let currentHead: string | null = null;
  let currentRev: number | null = null;

  try {
    const { path: canonicalFactory, factory } = await loadCanonicalFactory(args.file);
    const task = factory.tasks.find((item) => item.id === args.taskId);
    if (!task) throw new ResultError(1, "task-not-found", `Unknown task: ${args.taskId}`);
    oldState = task.state;
    currentHead = task.head ?? null;
    currentRev = task.revision ?? 0;

    const worker = task.workers?.[role];
    if (!worker) throw new ResultError(1, "worker-not-found", `Task ${task.id} has no recorded ${role} worker.`);
    if (!worker.result) throw new ResultError(1, "missing-result-path", `Task ${task.id} (${role}) has no recorded result filename.`);
    try {
      artifactName(worker.result, "worker.result");
    } catch (error) {
      throw new ResultError(1, "invalid-result-path", (error as Error).message);
    }

    const resultPath = join(dirname(canonicalFactory), worker.result);
    const raw = await readJsonObject(resultPath, "missing-result");
    const validated = validateTaskResult(raw, task, role, { forPublish: false });
    const plan = planTaskApply(factory, task, role, worker, validated);

    if (plan.unchanged) {
      return {
        exitCode: 0,
        output: baseOut({
          status: "unchanged",
          reason: plan.reason,
          old_state: oldState,
          state: oldState,
          head: currentHead,
          revision: currentRev,
        }),
      };
    }

    if (args.dryRun) {
      const preview = previewTaskUpdate(factory, plan.values);
      return {
        exitCode: 0,
        output: baseOut({
          status: "dry-run",
          reason: null,
          old_state: oldState,
          state: preview.state,
          head: preview.head ?? null,
          revision: preview.revision ?? 0,
        }),
      };
    }

    const updatedFactory = await update(canonicalFactory, plan.values, { source: "coordinator" });
    const updatedTask = updatedFactory.tasks.find((item) => item.id === task.id)!;
    return {
      exitCode: 0,
      output: baseOut({
        status: "applied",
        reason: null,
        old_state: oldState,
        state: updatedTask.state,
        head: updatedTask.head ?? null,
        revision: updatedTask.revision ?? 0,
      }),
    };
  } catch (error) {
    if (error instanceof ResultError) {
      return {
        exitCode: error.exitCode,
        output: baseOut({
          reason: error.reason,
          old_state: oldState,
          state: oldState,
          head: currentHead,
          revision: currentRev,
        }),
        errorMessage: error.message,
      };
    }
    if (error instanceof ConflictError) {
      return {
        exitCode: 1,
        output: baseOut({
          reason: "conflict",
          old_state: oldState,
          state: oldState,
          head: currentHead,
          revision: currentRev,
        }),
        errorMessage: error.message,
      };
    }
    return {
      exitCode: 1,
      output: baseOut({
        reason: "apply-failed",
        old_state: oldState,
        state: oldState,
        head: currentHead,
        revision: currentRev,
      }),
      errorMessage: (error as Error).message,
    };
  }
}

export async function main(argv: string[]) {
  let values: Record<string, string | boolean | undefined>;
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      options: {
        help: { type: "boolean", short: "h" },
        task: { type: "string" },
        rule: { type: "string" },
        role: { type: "string" },
        input: { type: "string" },
        "dry-run": { type: "boolean" },
      },
      allowPositionals: true,
    }));
  } catch (error) {
    console.error(`${(error as Error).message}\nRun with --help for usage.`);
    process.exitCode = 2;
    return;
  }

  if (values.help) {
    console.log(usage);
    process.exitCode = 0;
    return;
  }

  const [subcommand, file, ...extra] = positionals;
  if (!subcommand || !["publish", "apply"].includes(subcommand)) {
    console.error(`Unknown subcommand "${subcommand ?? ""}". Use publish or apply.\nRun with --help for usage.`);
    process.exitCode = 2;
    return;
  }
  if (!file || extra.length > 0) {
    console.error("Expected exactly one factory FILE.\nRun with --help for usage.");
    process.exitCode = 2;
    return;
  }

  if (subcommand === "publish") {
    const hasTask = values.task !== undefined;
    const hasRule = values.rule !== undefined;
    if (hasTask === hasRule || !values.role || !values.input) {
      const msg = "publish requires FILE, exactly one of --task ID or --rule ID, --role ROLE, and --input ABS_JSON.";
      console.log(JSON.stringify({
        status: "error",
        reason: "usage",
        result: null,
        outcome: null,
        head: null,
        feedback_id: null,
        event_id: null,
      }));
      console.error(`${msg}\nRun with --help for usage.`);
      process.exitCode = 2;
      return;
    }
    const res = await runPublish({
      file,
      taskId: typeof values.task === "string" ? values.task : undefined,
      ruleId: typeof values.rule === "string" ? values.rule : undefined,
      role: String(values.role),
      input: String(values.input),
      dryRun: values["dry-run"] === true,
    });
    console.log(JSON.stringify(res.output));
    if (res.errorMessage) console.error(res.errorMessage);
    process.exitCode = res.exitCode;
    return;
  }

  // subcommand === "apply"
  if (!values.task || !values.role || values.rule !== undefined || values.input !== undefined) {
    const msg = "apply requires FILE, --task ID, and --role ROLE (do not pass --rule or --input).";
    console.log(JSON.stringify({
      status: "error",
      reason: "usage",
      task: values.task ?? null,
      role: values.role ?? null,
      old_state: null,
      state: null,
      head: null,
      revision: null,
    }));
    console.error(`${msg}\nRun with --help for usage.`);
    process.exitCode = 2;
    return;
  }
  const res = await runApply({
    file,
    taskId: String(values.task),
    role: String(values.role),
    dryRun: values["dry-run"] === true,
  });
  console.log(JSON.stringify(res.output));
  if (res.errorMessage) console.error(res.errorMessage);
  process.exitCode = res.exitCode;
}
