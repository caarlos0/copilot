import { randomUUID } from "node:crypto";
import { open, readFile, realpath, rm, stat } from "node:fs/promises";
import { basename, extname, resolve } from "node:path";
import { parseArgs } from "node:util";
import writeFileAtomic from "write-file-atomic";
import { archiveDirectory, findArchived, readArchive, removeArchived, saveArchive } from "./archive.ts";
import { emit, resolveFactory } from "./broker.ts";
import { ConflictError } from "./conflict.ts";
import {
  checkTransition, defaultBudget, defaultLimits, format, isObject, keepFirst, maxRoleLimit, mergeRefusal,
  modelRoles, operatorOutcomes, outcomes, parseBlocker, resourceId, sortReferences, validate, validateEfforts,
  validateModels,
} from "./factory-data.ts";
import { readSessions, recordSessions, registryFile, resolveSessions, sessionID, sessionStateDirectory, workerCwds, workerUpperBound } from "./sessions.ts";
import { alive } from "./state-dir.ts";
import type { Factory, Outcome, Rule, RunStatus, State, Task, Worker } from "./factory-data.ts";
import type { SessionEntry, SessionTarget } from "./sessions.ts";

// Command-line values are strings, booleans, or missing; the writer checks each one where it uses it.
type Values = Record<string, unknown>;
type Owner = { task?: string; rule?: string };
type WriteEvent = { type: string; task?: string; data: Record<string, unknown> };
type Track = (value: unknown, role: string, owner: Owner) => void;

const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

export { ConflictError };

function merge<T>(current: T, patch: Record<string, unknown>): T;
function merge(current: unknown, patch: unknown): unknown;
function merge(current: unknown, patch: unknown): unknown {
  if (!isObject(current) || !isObject(patch)) return patch;
  return Object.fromEntries([
    ...Object.entries(current),
    ...Object.entries(patch).map(([key, value]) => [
      key, merge(Object.hasOwn(current, key) ? current[key] : undefined, value),
    ]),
  ]);
}

async function readOptional(file: string) {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function json<T>(value: string, option: string, check: (parsed: unknown) => parsed is T): T;
function json(value: string, option: string, check?: (parsed: unknown) => boolean): unknown;
function json(value: string, option: string, check?: (parsed: unknown) => boolean): unknown {
  const parsed: unknown = JSON.parse(value);
  if (check && !check(parsed)) throw new Error(`--${option} has the wrong JSON type.`);
  return parsed;
}

const nullable = (value: string) => (value === "null" ? null : value);
const nullableObject = (value: string, option: string): Record<string, unknown> | null =>
  (value === "null" ? null : json(value, option, isObject));

function normalizedURL(value: string | null | undefined) {
  if (value == null || value === "null") return null;
  try {
    return new URL(value).href;
  } catch {
    return value;
  }
}

function archivedMessage(id: string, matches: { task: Task; day: string }[]) {
  const lines = matches.map(({ task, day }) => {
    const outcome = task.resolution ? `${task.resolution.outcome}, ` : "";
    const revision = task.revision ?? 0;
    const fence = task.feedback ? ` --feedback-id ${task.feedback.id}` : "";
    const action = task.resolution?.outcome === "merged"
      ? "The task is merged. Do not reopen it. Skip it, or file a new issue and a new task."
      : `Restore with: --task ${task.id} --restore --state initial --note WHY --expected-revision ${revision}${fence}`;
    return `- ${task.id} "${task.title}" (${outcome}archived ${day}, revision ${revision}). ${action}`;
  });
  return `Task ${id} matches archived work. Ask the user to restore it or skip it. Do not add a duplicate task.\n${lines.join("\n")}`;
}

function newTask(values: Values, now: string): Task {
  for (const option of ["title", "next-action", "issue"]) {
    if (values[option] === undefined) {
      throw new Error(`A new task needs --${option}. Use --issue null for work without a GitHub issue.`);
    }
  }
  const state = values.state ?? "initial";
  if (state !== "initial" && state !== "review") {
    throw new Error("A new task starts in the initial state. It starts in review only when it has a --pr.");
  }
  if (state === "review" && (values.pr === undefined || values.pr === "null")) {
    throw new Error("A new task starts in review only with --pr URL.");
  }
  return {
    id: String(values.task),
    title: String(values.title),
    state,
    updated_at: now,
    next_action: String(values["next-action"]),
    issue: null,
    pr: null,
    head: null,
    reviewed_head: null,
    links: [],
    blocker: null,
    resolution: null,
    merge: null,
    workers: {},
    worktree: null,
    history: [{ state, at: now, note: str(values.note) ?? null }],
    details: {},
  };
}

function checkNotLinked(tasks: Task[], values: Values) {
  for (const option of ["issue", "pr"]) {
    const id = resourceId(values[option]);
    const owner = id && tasks.find((task) => task.state !== "resolved" && task.links.some((link) => resourceId(link) === id));
    if (owner) {
      throw new Error(`Task ${values.task}: ${values[option]} is already linked from open task ${owner.id} "${owner.title}". Work on ${owner.id}. Do not add a duplicate task. If two tasks hold the same work, merge them with --merge-task KEEP --from OTHER.`);
    }
  }
}

const running = (task: Task) => Object.values(task.workers ?? {}).some((worker) => worker?.status === "running");

// Fold OTHER into KEEP. KEEP gets every issue, PR and link of OTHER and keeps its own workers and state.
function mergeTasks(tasks: Task[], values: Values, at: string) {
  const { "merge-task": keepId, from: otherId } = values;
  if (otherId === undefined) throw new Error("--merge-task KEEP needs --from OTHER.");
  if (keepId === otherId) throw new Error("--merge-task and --from must name two different tasks.");
  const [keep, other] = [keepId, otherId].map((id) => {
    const found = tasks.find((task) => task.id === id);
    if (!found) throw new Error(`Unknown task: ${id}`);
    return found;
  });
  for (const task of [keep, other]) {
    const refusal = mergeRefusal(task);
    if (refusal) throw new Error(`${refusal} No task was merged.`);
    if (task.feedback && task.feedback.acknowledged_id !== task.feedback.id) {
      throw new ConflictError(`Task ${task.id} has pending dashboard feedback. Reconcile the workers and acknowledge the feedback before you merge.`);
    }
  }
  if (running(keep) && running(other)) {
    throw new Error(`Tasks ${keepId} and ${otherId} both have a running worker. Park one worker before you merge. Set its --workers status to idle or closed.`);
  }
  if (keepFirst(other, keep) < 0) {
    throw new Error(`Keep ${otherId}, not ${keepId}. It is further along. The order is review, implementation, investigation, initial. Then the task with a PR. Then the older task. Run --merge-task ${otherId} --from ${keepId}.`);
  }

  const note = `merged ${otherId} into ${keepId}`;
  const kept = structuredClone(keep);
  const merged = structuredClone(other);
  const extra: string[] = [];
  for (const field of ["issue", "pr"] as const) {
    if (merged[field] == null) continue;
    if (kept[field] == null) kept[field] = merged[field];
    else extra.push(merged[field]!);
  }
  kept.links = sortReferences([...kept.links, ...merged.links, ...extra]);
  kept.history = [...kept.history, { state: kept.state, at, note }];

  // The issue and PR move to KEEP: a URL may belong to one task only.
  merged.details = { ...merged.details, merged_into: keepId, merged_issue: merged.issue, merged_pr: merged.pr };
  merged.issue = null;
  merged.pr = null;
  merged.state = "resolved";
  merged.blocker = null;
  merged.resolution = { outcome: "duplicate", note, at };
  merged.history = [...merged.history, { state: "resolved", at, note }];
  for (const worker of Object.values(merged.workers)) if (worker) worker.status = "closed";

  const result = [kept, merged].map((task) => ({ ...task, updated_at: at, revision: (task.revision ?? 0) + 1 }));
  return {
    tasks: tasks.map((task) => result.find((item) => item.id === task.id) ?? task),
    events: result.map((task) => ({ type: "task.updated", task: task.id, data: { revision: task.revision } })),
  };
}

function changeState(task: Task, values: Values, now: string, operator: boolean) {
  const to = String(values.state);
  const prVal = str(values.pr);
  checkTransition(prVal === undefined ? task : { ...task, pr: nullable(prVal) }, to, operator);
  const from = task.state;
  if (values.resolution !== undefined && to !== "resolved") {
    throw new Error("Use --resolution only when you move a task to resolved.");
  }
  if (to === "blocked") {
    const blockerVal = str(values.blocker);
    if (!blockerVal) throw new Error("Moving to blocked needs --blocker REASON.");
    task.blocker = { from, ...parseBlocker(blockerVal), since: now };
  } else if (values.blocker !== undefined) {
    throw new Error("Use --blocker only when you move a task to blocked or when the task stays blocked.");
  }
  if (from === "blocked") task.blocker = null;
  if (to === "resolved") {
    const allowed: readonly string[] = operator ? operatorOutcomes : outcomes;
    if (typeof values.resolution !== "string" || !allowed.includes(values.resolution)) {
      throw new Error(`Moving to resolved needs --resolution ${allowed.join("|")}.`);
    }
    task.resolution = { outcome: values.resolution as Outcome, note: str(values.note) ?? null, at: now };
  }
  if (from === "resolved") {
    task.resolution = null;
    task.merge = null;
  }
  task.state = to as State;
  task.history = [...task.history, { state: to as State, at: now, note: str(values.note) ?? null }];
}

function taskPatch(task: Task, values: Values) {
  const patch: Record<string, unknown> = {};
  for (const [option, field] of [
    ["title", "title"], ["issue", "issue"], ["pr", "pr"], ["head", "head"],
    ["reviewed-head", "reviewed_head"], ["next-action", "next_action"],
  ]) {
    const val = str(values[option]);
    if (val === undefined) continue;
    patch[field] = ["issue", "pr", "head", "reviewed-head"].includes(option)
      ? nullable(val) : val;
  }
  const linksVal = str(values.links);
  if (linksVal !== undefined) patch.links = json(linksVal, "links", Array.isArray);
  for (const option of ["workers", "details"]) {
    const val = str(values[option]);
    if (val !== undefined) patch[option] = json(val, option, isObject);
  }
  for (const option of ["worktree", "merge"]) {
    const val = str(values[option]);
    if (val !== undefined) patch[option] = nullableObject(val, option);
  }
  const session = str(values["review-session"]);
  if (session !== undefined) patch.review_session = nullable(session);
  if (patch.head !== undefined && patch.head !== task.head && values.merge === undefined) {
    patch.merge = null;
  }
  return patch;
}

// A running write with a new pane or window is a relaunch: the stored session and summary belong to the old worker.
function dropRelaunched(task: Task, patch: Record<string, unknown>, track: Track) {
  const workers = isObject(patch.workers) ? patch.workers : {};
  for (const [role, worker] of Object.entries(workers)) {
    const stored = (task.workers as Record<string, Worker | null | undefined>)?.[role];
    if (!isObject(worker) || worker.status !== "running" || !isObject(stored)) continue;
    const storedRecord = stored as Record<string, unknown>;
    if (["pane", "window"].some((key) => storedRecord[key] != null && worker[key] !== undefined && worker[key] !== storedRecord[key])) {
      track(stored.session, role, { task: task.id });
      for (const key of ["session", "summary", "summary_at", "launched_at", "closed_at", "session_scan"]) delete storedRecord[key];
    }
  }
}

// Investigation only validates and hydrates a task, so it is read-only and one-shot.
// Checked on writes only, so old files with other records stay readable.
function checkInvestigation(patch: Record<string, unknown>, state: string) {
  const worker = isObject(patch.workers) ? patch.workers.investigation : undefined;
  if (isObject(worker) && (worker.mode === "continuous" || Object.hasOwn(worker, "worktree"))) {
    throw new Error("An investigation worker is one-shot and read-only. It has no continuous mode and no worktree. Give implementation work to an implementation worker.");
  }
  if (state === "investigation" && patch.worktree != null) {
    throw new Error("A task in investigation has no worktree. Move the task to implementation first.");
  }
}

const settingOptions = ["budget", "expected-budget", "limits", "expected-limits", "lever", "expected-lever", "models", "expected-models", "efforts", "expected-efforts"];

// Each key a write changes must match what the caller saw; null means unset. A dashboard write needs it.
function checkExpected(
  name: string, patch: Record<string, unknown>, expectedJson: string | undefined,
  present: Record<string, unknown> | undefined, operator: boolean,
) {
  if (expectedJson === undefined) {
    if (operator) throw new ConflictError(`A ${name} change needs --expected-${name} from the latest read.`);
    return;
  }
  const expected = json(expectedJson, `expected-${name}`, isObject);
  for (const key of Object.keys(patch)) {
    if (!Object.hasOwn(expected, key)) throw new Error(`--expected-${name} must include ${key}.`);
    if (expected[key] !== (present?.[key] ?? null)) {
      throw new ConflictError(`The ${name} changed since it was read. Read it again and reconcile. Then save.`);
    }
  }
}

// The state is already saved, so a failed notification only warns.
async function announce(file: string, source: string, events: WriteEvent[]) {
  for (const event of events) {
    try {
      await emit(file, { ...event, source } as Parameters<typeof emit>[1]);
    } catch (error) {
      console.error(`${file}: ${event.type} event was not emitted: ${(error as Error).message}`);
    }
  }
}

function applyTaskValues(
  before: Task,
  values: Values,
  at: string,
  operator: boolean,
  addingTask: boolean,
  track: Track,
) {
  const revision = before.revision ?? 0;
  const expectedRevision = str(values["expected-revision"]);
  if (values["expected-revision"] !== undefined) {
    if (!expectedRevision || !/^\d+$/.test(expectedRevision) ||
        !Number.isSafeInteger(Number(expectedRevision))) {
      throw new Error("--expected-revision must be a non-negative safe integer.");
    }
    if (addingTask) throw new Error("--expected-revision applies only to existing tasks.");
    if (Number(expectedRevision) !== revision) {
      throw new ConflictError("The task changed since it was read. Read it again and reconcile. Then save.");
    }
  } else if (operator || before.feedback) {
    throw new ConflictError("This task needs --expected-revision from the latest read.");
  }
  if (operator) {
    if (addingTask) throw new Error("Select an existing task.");
    if (typeof values.note !== "string" || !values.note.trim()) {
      throw new Error("A comment is required to move a task from the dashboard.");
    }
    checkTransition(before, String(values.state), true);
  } else if (values["ack-feedback"] !== undefined) {
    if (!before.feedback || values["ack-feedback"] !== before.feedback.id) {
      throw new ConflictError("Dashboard feedback changed. Read it again before you acknowledge it.");
    }
    if (Object.keys(values).some((key) => !["task", "expected-revision", "ack-feedback"].includes(key))) {
      throw new Error("Use --ack-feedback only with --task and --expected-revision.");
    }
  } else if (before.feedback) {
    if (before.feedback.acknowledged_id !== before.feedback.id) {
      throw new ConflictError("Dashboard feedback is pending. Reconcile the workers. Then use --ack-feedback ID.");
    }
    if (values["feedback-id"] !== before.feedback.id) {
      throw new ConflictError("The worker feedback ID is stale or missing. Brief the worker again before you apply its result.");
    }
  } else if (values["feedback-id"] !== undefined) {
    throw new ConflictError("This task has no dashboard feedback that matches --feedback-id.");
  }
  let task = structuredClone(before);
  if (values.state !== undefined && values.state !== task.state) {
    changeState(task, values, at, operator);
  } else {
    if (values.blocker !== undefined) {
      if (task.state !== "blocked") throw new Error("--blocker needs --state blocked or a blocked task.");
      task.blocker = { from: task.blocker!.from, ...parseBlocker(String(values.blocker)), since: task.blocker!.since };
    }
    if (values.resolution !== undefined) {
      throw new Error("Use --resolution only when you move a task to resolved.");
    }
  }
  const patch = taskPatch(task, values);
  checkInvestigation(patch, task.state);
  dropRelaunched(task, patch, track);
  task = merge(task, { ...patch, updated_at: at, revision: revision + 1 });
  const patchWorkers = isObject(patch.workers) ? patch.workers : null;
  if (before.state !== "resolved" && task.state === "resolved") {
    for (const [role, worker] of Object.entries(task.workers ?? {})) {
      const patched = patchWorkers && isObject(patchWorkers[role]) ? patchWorkers[role] : null;
      if (worker && !patched?.status) worker.status = "closed";
    }
  }
  return { task, patch };
}

export function previewTaskUpdate(current: Factory, values: Values): Task {
  const before = current.tasks.find((task) => task.id === values.task);
  if (!before) throw new Error(`Unknown task: ${values.task}`);
  const now = new Date().toISOString();
  const at = str(values["task-updated-at"]) ?? now;
  const { task } = applyTaskValues(before, values, at, false, false, () => {});
  const next: Factory = {
    ...current,
    updated_at: now,
    tasks: current.tasks.map((item) => (item.id === task.id ? task : item)),
  };
  validate(next);
  return task;
}

async function writeFactory(
  file: string, values: Values, operator: boolean, source: string, createOnly = false,
  precondition?: (current: Factory) => void,
) {
  const original = await readOptional(file);
  const isNew = original === null;
  const now = new Date().toISOString();
  const projectVal = str(values.project);
  const runGoalVal = str(values["run-goal"]);
  if (isNew && (!projectVal || !runGoalVal)) {
    throw new Error("A new factory needs --project and --run-goal.");
  }
  let current: Factory = isNew
    ? {
      format,
      id: basename(file, extname(file)),
      project: projectVal!,
      goal: runGoalVal!,
      status: (str(values["run-status"]) ?? "active") as RunStatus,
      updated_at: now,
      rex_session: null,
      rules: [],
      limits: defaultLimits,
      budget: defaultBudget,
      tasks: [],
    }
    : JSON.parse(original);
  if (!isObject(current)) throw new Error("Factory must be a JSON object.");
  if (!isNew) validate(current);
  if (precondition) precondition(current);

  const updatedAt = str(values["updated-at"]) ?? now;
  const rootPatch: Record<string, unknown> = { updated_at: updatedAt };
  for (const [option, field] of [
    ["project", "project"], ["run-goal", "goal"], ["run-status", "status"],
  ]) {
    if (values[option] !== undefined) rootPatch[field] = values[option];
  }
  const rexSessionVal = str(values["rex-session"]);
  if (rexSessionVal !== undefined) rootPatch.rex_session = nullable(rexSessionVal);
  const rulesVal = str(values.rules);
  if (rulesVal !== undefined) rootPatch.rules = json(rulesVal, "rules", Array.isArray);
  const events: WriteEvent[] = [];
  const limitsVal = str(values.limits);
  if (limitsVal !== undefined) {
    const limits = json(limitsVal, "limits", isObject);
    rootPatch.limits = limits;
    if (operator) {
      for (const [role, limit] of Object.entries(limits)) {
        if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > maxRoleLimit) {
          throw new Error(`limits.${role} must be an integer from 1 to ${maxRoleLimit}.`);
        }
      }
    }
  }
  const leverVal = str(values.lever);
  if (leverVal !== undefined) rootPatch.lever = json(leverVal, "lever", isObject);
  const modelsVal = str(values.models);
  if (modelsVal !== undefined) {
    rootPatch.models = json(modelsVal, "models", isObject);
    validateModels(rootPatch.models, true);
  }
  const effortsVal = str(values.efforts);
  if (effortsVal !== undefined) {
    rootPatch.efforts = json(effortsVal, "efforts", isObject);
    validateEfforts(rootPatch.efforts, true);
  }
  for (const name of ["limits", "lever", "models", "efforts"] as const) {
    if (values[`expected-${name}`] !== undefined && values[name] === undefined) {
      throw new Error(`--expected-${name} needs --${name}.`);
    }
    if (values[name] !== undefined) {
      checkExpected(name, rootPatch[name] as Record<string, unknown>, str(values[`expected-${name}`]), current[name], operator);
    }
  }
  if (values["expected-budget"] !== undefined && values.budget === undefined) {
    throw new Error("--expected-budget needs --budget.");
  }
  const budgetVal = str(values.budget);
  if (budgetVal !== undefined) {
    rootPatch.budget = json(budgetVal, "budget", isObject);
    const expected = str(values["expected-budget"]);
    if (expected !== undefined) {
      if (expected !== "none" && (!/^\d+$/.test(expected) || !Number.isSafeInteger(Number(expected)))) {
        throw new Error("--expected-budget must be a positive integer or none.");
      }
      const present = current.budget?.max_parallel_workers;
      if ((expected === "none" ? undefined : Number(expected)) !== present) {
        throw new ConflictError("The budget changed since it was read. Read it again and reconcile. Then save.");
      }
    } else if (operator) {
      throw new ConflictError("A budget change needs --expected-budget from the latest read.");
    }
  }
  if (operator && values.task === undefined &&
      Object.keys(values).some((key) => !settingOptions.includes(key))) {
    throw new Error("A dashboard write without a task can set only the budget, the limits, the Lever ceilings, the models, or the efforts.");
  }
  const ignoredVal = str(values.ignored);
  if (ignoredVal !== undefined) rootPatch.ignored = json(ignoredVal, "ignored", Array.isArray);
  const sessions: SessionEntry[] = [];
  const launches = new Set<string>();
  const track: Track = (value, role, owner) => {
    const id = sessionID(value);
    if (id) sessions.push({ id, role, ...owner, at: updatedAt });
  };
  if (values.session !== undefined) {
    if (!sessionID(values.session)) throw new Error("--session must be a Copilot session UUID.");
    track(values.session, "factory", {});
  }
  if (values.rule === undefined) {
    if (values.ran || values["rule-worker"] !== undefined) throw new Error("--ran and --rule-worker need --rule ID.");
  } else {
    const changes: Record<string, unknown> = {};
    if (values.ran) changes.last_run_at = updatedAt;
    const ruleWorkerVal = str(values["rule-worker"]);
    let ruleWorkerObj: Record<string, unknown> | null = null;
    if (ruleWorkerVal !== undefined) {
      ruleWorkerObj = nullableObject(ruleWorkerVal, "rule-worker");
      changes.worker = ruleWorkerObj;
      if (ruleWorkerObj?.status === "running") launches.add(`rule:${values.rule}`);
    }
    if (!Object.keys(changes).length) throw new Error("--rule needs --ran or --rule-worker.");
    const rules: Rule[] = (rootPatch.rules as Rule[] | undefined) ?? current.rules;
    const rule = rules.find((item) => item.id === values.rule);
    if (!rule) throw new Error(`Unknown rule: ${values.rule}`);
    rootPatch.rules = rules.map((item) => (item === rule ? { ...rule, ...changes } : item));
    track(ruleWorkerObj?.session, rule.kind === "improve" ? "improver" : "producer", { rule: rule.id });
  }

  let tasks: Task[] = Array.isArray(current.tasks) ? current.tasks : [];
  const directory = archiveDirectory(file);
  const restoring = values.restore === true;
  const live = values.task !== undefined && tasks.some((task) => task.id === values.task);
  if (createOnly && live) {
    throw new ConflictError(`Task ${values.task} already exists.`);
  }
  if (restoring) {
    if (values.task === undefined || values.state !== "initial" ||
        typeof values.note !== "string" || !values.note.trim()) {
      throw new Error("--restore needs --task ID, --state initial, and --note WHY.");
    }
    if (live) throw new Error(`Task ${values.task} is live. Restore only archived tasks.`);
  }
  const addingTask = values.task !== undefined && !live && !restoring;
  const inserting = addingTask || restoring;
  let archived: { task: Task; day: string } | null = null;
  if (values["merge-task"] !== undefined) {
    if (Object.keys(values).some((key) => !["merge-task", "from", "updated-at"].includes(key))) {
      throw new Error("--merge-task takes only --from OTHER.");
    }
    const merging = mergeTasks(tasks, values, updatedAt);
    tasks = merging.tasks;
    events.push(...merging.events);
  } else if (values.from !== undefined) {
    throw new Error("--from needs --merge-task KEEP.");
  }
  const taskId = str(values.task);
  if (taskId !== undefined) {
    if (inserting) {
      const matches = findArchived(await readArchive(directory, current.project), (restoring
        ? { id: taskId }
        : { id: taskId, issue: normalizedURL(str(values.issue)), pr: normalizedURL(str(values.pr)) }) as Parameters<typeof findArchived>[1]);
      if (restoring) {
        archived = matches[0];
        if (!archived) throw new Error(`Task ${taskId} is not in the archive.`);
      } else if (matches.length) {
        throw new Error(archivedMessage(taskId, matches));
      } else {
        checkNotLinked(tasks, values);
      }
    }
    const at = str(values["task-updated-at"]) ?? now;
    const before = restoring ? archived!.task
      : addingTask ? newTask(values, at) : tasks.find((task) => task.id === values.task)!;
    const { task, patch } = applyTaskValues(before, values, at, operator, addingTask, track);
    for (const [role, worker] of Object.entries(isObject(patch.workers) ? patch.workers : {})) {
      if (!isObject(worker)) continue;
      track(worker.session, role, { task: task.id });
      if (worker.status === "running") launches.add(`${task.id}:${role}`);
    }
    if (operator) {
      const id = randomUUID();
      Object.assign(task.history.at(-1)!, { source: "dashboard", feedback_id: id });
      task.feedback = { id, acknowledged_id: before.feedback?.acknowledged_id ?? null };
      task.merge = null;
      task.next_action = "Read the dashboard feedback. Reconcile the workers. Then continue.";
    } else if (values["ack-feedback"] !== undefined) {
      task.feedback!.acknowledged_id = String(values["ack-feedback"]);
    }
    tasks = inserting ? [...tasks, task] : tasks.map((item) => (item.id === task.id ? task : item));
    const from = addingTask ? null : before.state;
    events.push(from === task.state
      ? { type: "task.updated", task: task.id, data: { revision: task.revision } }
      : { type: "task.moved", task: task.id, data: { from, to: task.state, revision: task.revision } });
    if (operator) {
      events.push({ type: "feedback.pending", task: task.id, data: { feedback_id: task.feedback!.id } });
    }
  }
  const previous = current;
  current = merge(current, rootPatch);
  if (current.models) {
    current.models = Object.fromEntries(Object.entries(current.models).filter(([, value]) => value !== null));
  }
  if (current.efforts) {
    current.efforts = Object.fromEntries(Object.entries(current.efforts).filter(([, value]) => value !== null));
  }
  current.tasks = tasks;
  validate(current);
  await locateSessions(file, current, previous, launches, updatedAt, sessions, operator, track);
  if (values.budget !== undefined) {
    events.push({ type: "budget.updated", data: { max_parallel_workers: current.budget!.max_parallel_workers } });
  }
  if (values.limits !== undefined) {
    events.push({ type: "limits.updated", data: {
      investigation: current.limits.investigation ?? null, implementation: current.limits.implementation ?? null,
    } });
  }
  if (values.lever !== undefined) {
    events.push({ type: "lever.updated", data: {
      spend: current.lever!.spend ?? null, autonomy_cap: current.lever!.autonomy_cap ?? null,
    } });
  }
  for (const name of ["models", "efforts"] as const) {
    if (values[name] !== undefined) {
      events.push({ type: `${name}.updated`, data: Object.fromEntries(
        modelRoles.map((role) => [role, current[name]?.[role] ?? null])) });
    }
  }
  let stale: Task[] = [];
  if (inserting) {
    const cutoff = Date.parse(now) - 7 * 24 * 60 * 60 * 1000;
    stale = current.tasks.filter((task) =>
      task.id !== values.task && task.state === "resolved" && Date.parse(task.updated_at) < cutoff &&
      !(task.feedback && task.feedback.acknowledged_id !== task.feedback.id));
    current.tasks = current.tasks.filter((task) => !stale.includes(task));
  }

  if (await readOptional(file) !== original) {
    throw new ConflictError("The factory changed during the update. Read it again and reconcile. Then try again.");
  }
  // Archive first: a retry upserts by ID, so a failure never loses a task.
  // Write the factory before appending to the registry so a failed write never leaks orphan IDs.
  if (stale.length) await saveArchive(directory, current.project, stale);
  await writeFileAtomic(file, `${JSON.stringify(current, null, 2)}\n`, { mode: 0o600 });
  await recordSessions(registryFile(file), sessions);
  await announce(file, source, events);
  if (archived) {
    try {
      await removeArchived(directory, current.project, taskId!);
    } catch (error) {
      throw new Error(`Task ${taskId} is restored, but its archive copy was not removed: ${(error as Error).message}. The live task wins. Do not restore the task again.`);
    }
  }
  return current;
}

const launchLookbackMs = 10 * 60 * 1000;

// Compatibility lookback so a session started moments before `write` is caught,
// without pulling in hours or days of idle history as the launch anchor.
function launchAnchor(beforeAt: string | undefined, now: string) {
  const nowMs = Date.parse(now);
  const beforeMs = beforeAt ? Date.parse(beforeAt) : Number.NaN;
  if (!Number.isFinite(beforeMs) || beforeMs > nowMs) return now;
  return new Date(Math.max(beforeMs, nowMs - launchLookbackMs)).toISOString();
}

// An anchored worker without a valid session gets the single matching Copilot
// session started since its launch. Matching runs for running and closed workers,
// checks name, project, and role-appropriate directories, and skips claimed IDs.
// Ambiguous unnamed launches set `session_scan: "ambiguous"` until relaunched.
async function locateSessions(
  file: string,
  current: Factory,
  previous: Factory,
  launches: Set<string>,
  now: string,
  pending: readonly SessionEntry[],
  operator: boolean,
  track: Track,
) {
  const directory = sessionStateDirectory();
  const fallbackCwd = operator ? undefined : process.cwd();
  const claimed = new Set<string>();
  const collectClaimed = (factory: Factory) => {
    for (const task of factory.tasks ?? []) {
      for (const worker of Object.values(task.workers ?? {})) {
        const id = sessionID(worker?.session);
        if (id) claimed.add(id);
      }
    }
    for (const rule of factory.rules ?? []) {
      const id = sessionID(rule.worker?.session);
      if (id) claimed.add(id);
    }
  };
  collectClaimed(current);
  collectClaimed(previous);
  for (const item of pending) claimed.add(item.id);

  type Entry = { worker: Worker; role: string; owner: Owner; target: SessionTarget };
  const entries: Entry[] = [];
  const consider = (
    worker: Worker | null | undefined,
    beforeWorker: Worker | null | undefined,
    key: string,
    anchor: string,
    cwds: string[],
    role: string,
    owner: Owner,
    history: readonly { state?: string; at: string }[],
  ) => {
    if (!worker || sessionID(worker.session) !== null) return;
    if (launches.has(key)) {
      if (!worker.launched_at || beforeWorker?.status !== "running") {
        worker.launched_at = anchor;
      }
      delete worker.closed_at;
      delete worker.session_scan;
    }
    if (!worker.launched_at) return;
    if (worker.status === "closed") {
      if (!worker.closed_at && beforeWorker?.status !== "closed") worker.closed_at = now;
    } else {
      delete worker.closed_at;
    }
    const since = Date.parse(worker.launched_at);
    if (Number.isNaN(since)) return;
    const until = workerUpperBound(worker.status, worker.closed_at, role, history, since);
    if (until === null) return;
    const frozen = worker.session_scan === "ambiguous" && !worker.name;
    entries.push({
      worker,
      role,
      owner,
      target: { key, role, owner, cwds, project: current.project, name: worker.name ?? undefined, since, until, frozen },
    });
  };

  for (const task of current.tasks) {
    const before = previous.tasks?.find((item) => item.id === task.id);
    const anchor = launchAnchor(before?.updated_at, now);
    for (const [role, worker] of Object.entries(task.workers ?? {})) {
      consider(
        worker,
        before?.workers?.[role as keyof Task["workers"]],
        `${task.id}:${role}`,
        anchor,
        workerCwds(role, task.worktree?.path, fallbackCwd),
        role,
        { task: task.id },
        task.history,
      );
    }
  }
  for (const rule of current.rules ?? []) {
    const before = previous.rules?.find((item) => item.id === rule.id);
    const anchor = launchAnchor(before?.last_run_at ?? previous.updated_at, now);
    consider(
      rule.worker,
      before?.worker,
      `rule:${rule.id}`,
      anchor,
      fallbackCwd ? [fallbackCwd] : [],
      rule.kind === "improve" ? "improver" : "producer",
      { rule: rule.id },
      [],
    );
  }
  if (!entries.some((item) => !item.target.frozen)) return;

  let registry: SessionEntry[];
  try {
    registry = await readSessions(registryFile(file));
  } catch {
    return;
  }
  const matches = await resolveSessions(directory, entries.map((item) => item.target), { claimed, registry });
  for (const item of entries) {
    if (item.target.frozen) continue;
    const match = matches.get(item.target.key);
    if (match?.session) {
      item.worker.session = match.session;
      delete item.worker.session_scan;
      track(match.session, item.role, item.owner);
    } else if (match?.ambiguous) {
      item.worker.session_scan = "ambiguous";
    }
  }
}

const lockMaxAge = 10 * 60 * 1000;

// The lock holds its owner's PID. A dead owner leaves a stale lock. A lock with no PID
// (old format, or its owner stopped before writing it) is stale only after ten minutes.
async function lockOwner(lockFile: string) {
  try {
    const pid = Number.parseInt(await readFile(lockFile, "utf8"), 10);
    if (Number.isInteger(pid) && pid > 0) return alive(pid) ? { pid } : null;
    return Date.now() - (await stat(lockFile)).mtimeMs > lockMaxAge ? null : { pid: null };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function takeLock(lockFile: string) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const lock = await open(lockFile, "wx", 0o600);
      await lock.writeFile(`${process.pid}\n`);
      return lock;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const owner = await lockOwner(lockFile);
    if (owner) {
      throw new ConflictError(`Factory write is locked${owner.pid ? ` by pid ${owner.pid}` : ""}. Read the factory again before you try again. Remove a .write.lock with no pid only after you verify that no writer is active.`);
    }
    await rm(lockFile, { force: true });
  }
  throw new ConflictError("Factory write is locked by another writer. Read the factory again before you try again.");
}

export async function withWriteLock<T>(file: string, fn: (resolvedFile: string) => Promise<T>): Promise<T> {
  try {
    file = await realpath(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    file = await resolveFactory(file);
  }
  const lockFile = `${file}.write.lock`;
  const lock = await takeLock(lockFile);
  try {
    return await fn(file);
  } finally {
    try {
      await lock.close();
    } finally {
      await rm(lockFile);
    }
  }
}

export async function saveFactory(
  canonicalFile: string,
  original: string | null,
  next: Factory,
  { source = "coordinator", events = [] }: { source?: string; events?: WriteEvent[] } = {},
): Promise<Factory> {
  validate(next);
  if (await readOptional(canonicalFile) !== original) {
    throw new ConflictError("The factory changed during the update. Read it again and reconcile. Then try again.");
  }
  await writeFileAtomic(canonicalFile, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  if (events.length) await announce(canonicalFile, source, events);
  return next;
}

export async function update(
  file: string, values: Values,
  { operator = false, source = operator ? "dashboard" : "coordinator", createOnly = false, precondition }: {
    operator?: boolean; source?: string; createOnly?: boolean; precondition?: (current: Factory) => void;
  } = {},
) {
  return withWriteLock(file, (resolvedFile) =>
    writeFactory(resolvedFile, values, operator, source, createOnly, precondition));
}

const taskOptions = [
  "title", "issue", "pr", "head", "reviewed-head", "state", "note", "next-action", "blocker",
  "resolution", "links", "workers", "worktree", "merge", "details", "review-session", "task-updated-at",
  "expected-revision", "feedback-id", "ack-feedback",
];

export async function main(argv: string[]) {
  let file: string;
  let values: Values;
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      options: {
        help: { type: "boolean", short: "h" },
        project: { type: "string" },
        "run-goal": { type: "string" },
        "run-status": { type: "string" },
        "rex-session": { type: "string" },
        rules: { type: "string" },
        limits: { type: "string" },
        budget: { type: "string" },
        "expected-budget": { type: "string" },
        lever: { type: "string" },
        "expected-limits": { type: "string" },
        "expected-lever": { type: "string" },
        models: { type: "string" },
        "expected-models": { type: "string" },
        efforts: { type: "string" },
        "expected-efforts": { type: "string" },
        "updated-at": { type: "string" },
        task: { type: "string" },
        restore: { type: "boolean" },
        "merge-task": { type: "string" },
        from: { type: "string" },
        ignored: { type: "string" },
        rule: { type: "string" },
        ran: { type: "boolean" },
        "rule-worker": { type: "string" },
        session: { type: "string" },
        source: { type: "string" },
        ...Object.fromEntries(taskOptions.map((option) => [option, { type: "string" }])),
      },
      allowPositionals: true,
    }));
    if (values.help) {
      console.log(`Create or update a factory.json file. The command validates all flags.

Usage: node factory.mjs write FILE [RUN OPTIONS] [TASK OPTIONS]
       bun factory.mjs write FILE [RUN OPTIONS] [TASK OPTIONS]

Create a factory (FILE is <owner.repo>-factory.json):
  node factory.mjs write FILE --project owner/repo --run-goal "Run the factory for owner/repo" \\
    --rex-session "$REX_SESSION"

Add a task (link its GitHub issue, or use --issue null for work without an issue):
  node factory.mjs write FILE --task issue-42 --title "Fix login" \\
    --issue https://github.com/owner/repo/issues/42 --next-action "Start investigation"
  node factory.mjs write FILE --task favicon --title "Add a favicon" --issue null \\
    --next-action "Start investigation"

Move a task (the state change and its history entry are one write):
  node factory.mjs write FILE --task issue-42 --state investigation --note "Worker started"
  node factory.mjs write FILE --task issue-42 --state blocked --blocker "Needs a product decision"
  node factory.mjs write FILE --task issue-42 --state resolved --resolution merged

Restore archived work (ask the user first. The add command prints this command when a new task
matches an archived ID, issue, or PR):
  node factory.mjs write FILE --task issue-42 --restore --state initial --note "User wants it again" \\
    --expected-revision N

Merge two tasks that hold the same work (a duplicate-task finding prints this command):
  node factory.mjs write FILE --merge-task issue-42 --from pr-57
  KEEP is the task that is furthest along. The order is review, implementation, investigation,
  initial. Then the task with a PR. Then the older task. OTHER becomes resolved as duplicate with
  details.merged_into KEEP. KEEP gets the issue, PR, and links of OTHER. The command fails when
  both tasks have a running worker, when a task was merged, or when a task has pending dashboard
  feedback. The command emits task.updated for both tasks.

Run options:
  --project VALUE       Project (owner/repo). The command stores it once
  --run-goal VALUE      Factory goal
  --run-status VALUE    active, paused, blocked, or finished (default active on create)
  --rex-session VALUE   Rex session in which the factory started, or null
  --rules JSON          Replace the rules array. A rule: {id, description, enabled, kind?, query?,
                        every?, prompt?, last_run_at?, worker?}. kind: search (needs query), backlog,
                        or improve. every (30m, 6h, 1d) makes the rule run on a schedule while the
                        factory runs
  --rule ID --ran       Set last_run_at of the rule to now. Do it before you start the rule worker.
                        Do it also after every due wake, even when the worker finds nothing
  --rule ID --rule-worker JSON  Set the worker record of the rule (same fields as a task worker), or null
  --ignored JSON        Replace the list of skipped work: [{url, at, reason}]
  --session UUID        Record the Copilot session of the factory in the sessions registry of FILE
                        (<owner.repo>-factory-sessions.jsonl). The command records worker sessions
                        automatically from --workers and --rule-worker records that have a session.
                        An anchored worker without a valid session gets the single matching session
                        started since its launch (matched by worker name, project, and role
                        directory, skipping claimed IDs) for running and closed workers alike. The
                        session is in the Copilot session-state folder (FACTORY_SESSION_STATE,
                        default ~/.copilot/session-state). With many matches, the command sets
                        "session_scan" and skips unnamed launches until the next launch
  --limits JSON         Merge the worker limits, for example '{"investigation":2}' (default 3 each;
                        the dashboard accepts 1 to 100). Emits limits.updated
  --expected-limits JSON  Limits on which the write is based, for example '{"investigation":3}'. List
                        every key of --limits. Each value must match the current value. If not, the
                        write is a conflict
  --lever JSON          Merge the Lever ceilings, for example '{"spend":"high","autonomy_cap":"L2"}'.
                        spend: standard, high, max. autonomy_cap: L0 to L5. null means no ceiling.
                        A ceiling only lowers what Lever resolves. It never raises it.
                        Emits lever.updated
  --expected-lever JSON   Ceilings on which the write is based (null when not set). The rule is the
                        same as for --expected-limits
  --models JSON         Merge the worker models, for example '{"implementation":"claude-sonnet-5.5"}'.
                        Keys: investigation, implementation, review, backlog, improve. A value is
                        a model name for copilot --model: no spaces, at most 100 characters. null
                        removes the key. A role without a model gets no --model flag, so the user's
                        default model applies. Emits models.updated
  --expected-models JSON  Models on which the write is based (null when a role has none). The rule
                        is the same as for --expected-limits
  --efforts JSON        Merge the worker reasoning efforts, for example '{"implementation":"high"}'.
                        Keys are the same as for --models. A value is one of: none, minimal, low,
                        medium, high, xhigh, max (copilot --reasoning-effort). null removes the
                        key. A role without an effort gets no --reasoning-effort flag. Emits
                        efforts.updated
  --expected-efforts JSON  Efforts on which the write is based (null when a role has none). The rule
                        is the same as for --expected-limits
  --budget JSON         Merge the total worker budget, for example '{"max_parallel_workers":10}'
                        (1 to 100). The coordinator never runs more workers than this number, over
                        all roles. A new factory gets 10. A file without a budget has no total
                        limit. Emits budget.updated
  --expected-budget N|none  Budget on which the write is based (none when the file has no budget).
                        A different current value is a conflict. Needs --budget
  --updated-at VALUE    Explicit run timestamp (ISO 8601 with timezone)
  --source NAME         Source of the events that this write emits to the broker (default coordinator;
                        task.moved, task.updated, feedback.pending). The factory waits with
                        broker wait --coordinator (which excludes coordinator), so its own writes do not wake it

Task options:
  --task ID             Task ID. Required to change a task
  --title VALUE         Task title (new task)
  --issue VALUE         GitHub issue URL (new task), or null for work without an issue
  --pr VALUE            GitHub PR URL, or null
  --head VALUE          Full PR head SHA (local branch head for a task without an issue), or null.
                        A new head clears the merge decision
  --reviewed-head VALUE Full SHA of the last reviewed head, or null
  --state VALUE         initial, investigation, implementation, review, blocked, resolved
  --note VALUE          History note for the state change
  --next-action VALUE   Next action (new task)
  --blocker VALUE       Reason. Use it with --state blocked, or to edit a blocked task. For a user
                        decision, give JSON
                        '{"reason":"...","options":[{"label":"...","state":"implementation","recommended":true}]}'
                        (1-8 options; state and recommended are optional; at most one recommended).
                        Optional "class" (user-decision, outside-action, external-wait, ci-infra, approval)
                        and "owner" (a GitHub login, or operator) show why the task is blocked and
                        who unblocks it
  --resolution VALUE    ${outcomes.join(", ")}. Use it with --state resolved
  --links JSON          Replace the array of GitHub issue and PR URLs
  --workers JSON        Merge worker records by role, for example
                        '{"implementation":{"status":"running","pane":"block:id"}}'. A null role
                        clears the record. Optional "summary" (text, at most 2000 characters) and
                        "summary_at" (ISO 8601 with timezone) hold the latest result summary.
                        The task card shows it
  --worktree JSON       {"path":"...","created_by_run":true}, or null
                        The command refuses it in investigation. An investigation worker is one-shot
                        and read-only (no continuous mode, no worktree)
  --merge JSON          Merge the decision for the head ({authorized_by,source,evidence,
                        authorized_at,head,requested_at}), or null to clear it.
                        Source: lever. Legacy comment and factory-session records stay readable.
                        The record is audit evidence only. Check the Lever may_merge result
                        again before you land
  --details JSON        Merge a JSON object into the task details
  --review-session MODE How the reviewer runs on a PR the factory does not own: once
                        (default; copilot -p, resolve, close the tab), interactive, or
                        follow (/pr changed on every new head); null resets it
  --task-updated-at VALUE  Explicit task and transition timestamp (ISO 8601 with timezone)
  --expected-revision N  Task revision from the latest read (a missing revision means 0).
                        Required after a dashboard move. The command rejects stale writes
  --ack-feedback ID     Acknowledge dashboard direction after you reconcile the workers.
                        Use it only with --task and --expected-revision
  --feedback-id ID      Feedback ID from the worker result. Required after the acknowledgement

Allowed moves: initial to investigation, initial to review (only with a PR; a new task can also
start in review with --state review --pr URL), investigation to implementation, implementation to
review, review to implementation, any open state to blocked or resolved, blocked to any open
state, and resolved to initial (reopen, not after a merge). A task with an issue needs a PR in
review and for a merge decision. A task without an issue (--issue null) uses every state without a
PR. Record its local branch head in --head. After a local git merge, record the merge commit SHA in
--details before you resolve the task as merged. When you add or restore a task, the command moves
resolved tasks to <owner.repo>-factory-archive/YYYY-MM-DD.json (by the day of the last update).
It moves only tasks whose last update is more than seven days old. It does not move tasks with
pending dashboard feedback. The command never deletes archived tasks.
A new task that matches an archived ID, issue, or PR fails. Ask the user to restore it or skip it.
The command validates the whole file before it writes. Success is silent. Errors go to stderr.
Exit: 0 success, 1 invalid data or I/O error, 2 usage error. Use the literal null only for nullable
fields. Keep the owner lock of the factory while you use this command.
The dashboard can move a task back, or directly to resolved with a non-merge outcome and a comment.
A short-lived FILE.write.lock serializes dashboard and CLI writes. It is separate from the owner
lock of the factory. Each task write increments revision. Dashboard feedback blocks agent updates
until the agent acknowledges it. Then the command rejects results with an old feedback ID.
A conflict is an error. The command never tries again.`);
      return;
    }
    if (positionals.length !== 1 || !positionals[0]) throw new Error("Exactly one factory FILE is required.");
    [file] = positionals;
    if (values.task === undefined && taskOptions.some((option) => values[option] !== undefined)) {
      throw new Error("Task options need --task ID.");
    }
    if (values.task === undefined && Object.keys(values).length === 0) {
      throw new Error("Give run options or --task ID.");
    }
    file = resolve(file);
  } catch (error) {
    console.error(`${(error as Error).message}\nRun with --help for usage.`);
    process.exitCode = 2;
    return;
  }
  try {
    const { source, ...writes } = values;
    await update(file, writes, { source: str(source) });
  } catch (error) {
    console.error(`${file}: ${(error as Error).message}`);
    process.exitCode = 1;
  }
}
