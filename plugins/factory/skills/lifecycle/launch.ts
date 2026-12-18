import { execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";
import { sameId } from "./attention.ts";
import { resolveFactory } from "./broker.ts";
import {
  artifactPaths, validateBriefContent, validateInstructionsContent,
  type BriefRole,
} from "./brief.ts";
import {
  artifactName, defaultLimits, githubURL, modelRoles, validate,
  type Factory, type Rule, type Task, type Worker, type WorkerRole,
  reviewSession,
} from "./factory-data.ts";
import { update } from "./tasks.ts";
import { workerName } from "./worker-name.ts";
import { primaryCheckout, resolveWorktree, worktreeRoot } from "./worktree.ts";

const taskRoles: readonly WorkerRole[] = ["investigation", "implementation", "review"];
const ruleRoles: readonly BriefRole[] = ["backlog", "improve"];

export const WORKER_DENY_FLAGS = [
  "--deny-tool=shell(git stash)",
  "--deny-tool=shell(rex window:*)",
  "--deny-tool=shell(rex block:*)",
  "--deny-tool=shell(rex session:*)",
  "--deny-tool=shell(rex new:*)",
  "--deny-tool=shell(rex run:*)",
  "--deny-tool=shell(rex split:*)",
  "--deny-tool=shell(rex send:*)",
  "--deny-tool=shell(rex send-key:*)",
  "--deny-tool=shell(rex kill:*)",
  "--deny-tool=shell(rex do:*)",
  "--deny-tool=shell(rex api:*)",
  "--deny-tool=shell(rex focus:*)",
  "--deny-tool=shell(rex zoom:*)",
  "--deny-tool=shell(rex move:*)",
  "--deny-tool=shell(rex swap:*)",
  "--deny-tool=shell(rex resize:*)",
] as const;

export type LaunchOutput = {
  status: "launched" | "dry-run" | "refused" | "failed";
  reason: string | null;
  task: string | null;
  rule: string | null;
  role: BriefRole;
  name: string | null;
  cwd: string | null;
  pane: string | null;
  window: string | null;
  brief: string | null;
  result: string | null;
  revision: number | null;
};

const usage = `Launch a factory worker in Rex after preflight checks and capacity reservation.

Usage:
  node factory.mjs worker launch FILE (--task ID | --rule ID) --role ROLE [--brief ABS_PATH] [--dry-run]

Options:
  --task ID          Task ID in FILE (roles: investigation, implementation, review)
  --rule ID          Rule ID in FILE (roles: backlog, improve)
  --role ROLE        Worker role (review|implementation|investigation|backlog|improve)
  --brief ABS_PATH   Optional absolute path to a validated brief in the state directory
  --dry-run          Validate, run discovery, and check placement/capacity without launching
  -h, --help         Show this help

Prints one JSON object on stdout:
  {"status","reason","task","rule","role","name","cwd","pane","window","brief","result","revision"}

Exit: 0 launched or valid dry-run, 1 refused or failed, 2 invalid usage.`;

class UsageError extends Error {}
class RefusalError extends Error {}

function safeRealpath(path: string) {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

function resolveExecutable(name: string) {
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      if (!statSync(candidate).isDirectory()) return candidate;
    } catch {
      // keep searching
    }
  }
  throw new RefusalError(`Executable "${name}" was not found on PATH.`);
}

function githubRef(urlStr: string, project: string) {
  const url = githubURL(urlStr);
  const [, owner, repo, , number] = url.pathname.split("/");
  const slug = `${owner}/${repo}`;
  return slug.toLowerCase() === project.toLowerCase() ? `#${number}` : `${slug}#${number}`;
}

function computeWorkerName(factory: Factory, role: BriefRole, task?: Task, rule?: Rule) {
  if (task) {
    const ref = task.pr
      ? githubRef(task.pr, factory.project)
      : task.issue
        ? githubRef(task.issue, factory.project)
        : task.id;
    return workerName({ role, ref, summary: task.title });
  }
  return workerName({ role, ref: rule!.id, summary: rule!.description });
}

type LiveRex = {
  windows: Set<string>;
  blocks: Map<string, string | null>;
};

function rexReadJSON(rexBin: string, ...args: string[]) {
  try {
    const out = execFileSync(rexBin, ["--autostart=false", ...args, "--json"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 15_000,
    }).trim();
    return JSON.parse(out);
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { stderr?: unknown };
    const detail = String(err.stderr ?? "").trim() || err.message;
    throw new RefusalError(`rex ${args.join(" ")} failed: ${detail}`);
  }
}

function inspectRexSession(rexBin: string, session: string): LiveRex {
  const lsData = rexReadJSON(rexBin, "ls");
  const sessions: { session_id?: string }[] = Array.isArray(lsData?.sessions) ? lsData.sessions : [];
  if (!sessions.some((item) => item?.session_id && sameId(item.session_id, session))) {
    throw new RefusalError(`Rex session ${session} is not running.`);
  }
  const winData = rexReadJSON(rexBin, "window", "ls", "-s", session);
  const windows = new Set<string>(
    (Array.isArray(winData?.windows) ? winData.windows : [])
      .map((w: { window_id?: string }) => w?.window_id)
      .filter((id: unknown): id is string => typeof id === "string" && id.length > 0),
  );
  const blockData = rexReadJSON(rexBin, "block", "ls", "-s", session);
  const blocks = new Map<string, string | null>();
  if (Array.isArray(blockData?.blocks)) {
    for (const block of blockData.blocks as { block_id?: string; window_id?: string }[]) {
      if (typeof block?.block_id === "string" && block.block_id.length > 0) {
        blocks.set(block.block_id, typeof block.window_id === "string" ? block.window_id : null);
      }
    }
  }
  return { windows, blocks };
}

type Placement =
  | { kind: "split"; anchorPane: string; window: string }
  | { kind: "window"; window: null };

function findMatchingId(values: Iterable<string>, target: string) {
  for (const id of values) {
    if (sameId(id, target)) return id;
  }
  return null;
}

function choosePlacement(live: LiveRex, role: BriefRole, task?: Task): Placement {
  if (!task) return { kind: "window", window: null };
  const preferred: WorkerRole[] = role === "review"
    ? ["implementation", "investigation"]
    : role === "implementation"
      ? ["review", "investigation"]
      : ["implementation", "review"];

  for (const siblingRole of preferred) {
    const sibling = task.workers?.[siblingRole];
    if (!sibling?.pane) continue;
    const liveBlockId = findMatchingId(live.blocks.keys(), sibling.pane);
    if (!liveBlockId) continue;
    const blockWindow = live.blocks.get(liveBlockId) ?? sibling.window ?? null;
    if (!blockWindow) continue;
    const liveWindowId = findMatchingId(live.windows, blockWindow);
    if (!liveWindowId) continue;
    return { kind: "split", anchorPane: liveBlockId, window: liveWindowId };
  }
  return { kind: "window", window: null };
}

function validateLifecycle(role: BriefRole, task?: Task, rule?: Rule) {
  if (task) {
    if (task.state === "resolved" || task.state === "blocked") {
      throw new RefusalError(`Task ${task.id} is ${task.state} and cannot launch a ${role} worker.`);
    }
    if (task.feedback && task.feedback.acknowledged_id !== task.feedback.id) {
      throw new RefusalError(`Task ${task.id} has pending unacknowledged dashboard feedback (${task.feedback.id}).`);
    }
    if (role === "investigation" && task.state !== "initial" && task.state !== "investigation") {
      throw new RefusalError(`Task ${task.id} in state "${task.state}" cannot launch an investigation worker.`);
    }
    if (role === "implementation" && task.state !== "implementation" && task.state !== "review") {
      throw new RefusalError(`Task ${task.id} in state "${task.state}" cannot launch an implementation worker. Complete investigation first.`);
    }
    if (role === "review") {
      if (task.state !== "review") {
        throw new RefusalError(`Task ${task.id} in state "${task.state}" cannot launch a review worker.`);
      }
      if (task.issue != null && task.pr == null) {
        throw new RefusalError(`Task ${task.id} has an issue without a PR and cannot launch a review worker.`);
      }
    }
  } else if (rule) {
    if (!rule.enabled) {
      throw new RefusalError(`Rule ${rule.id} is disabled.`);
    }
    if (rule.kind !== role) {
      throw new RefusalError(`Rule ${rule.id} has kind "${rule.kind ?? "search"}", not "${role}".`);
    }
  }
}

function isReusableUnknown(worker: Worker | null | undefined, briefName: string, resultName: string) {
  if (!worker || worker.status !== "unknown") return false;
  if (worker.pane != null || worker.window != null) return false;
  if (worker.brief != null && worker.brief !== briefName) return false;
  if (worker.result != null && worker.result !== resultName) return false;
  return true;
}

function checkCapacityAndClaim(
  current: Factory,
  target: { kind: "task"; id: string; role: WorkerRole } | { kind: "rule"; id: string; role: BriefRole },
  briefName: string,
  resultName: string,
) {
  const existingWorker = target.kind === "task"
    ? current.tasks.find((t) => t.id === target.id)?.workers?.[target.role]
    : (current.rules ?? []).find((r) => r.id === target.id)?.worker;

  if (existingWorker?.status === "running") {
    throw new RefusalError(`${target.kind} ${target.id} (${target.role}) already has a running worker.`);
  }
  const reusing = isReusableUnknown(existingWorker, briefName, resultName);
  if (existingWorker?.status === "unknown" && !reusing) {
    throw new RefusalError(`${target.kind} ${target.id} (${target.role}) has an active or ambiguous unknown worker record. Reconcile before relaunching.`);
  }

  let totalActive = 0;
  let roleActive = 0;
  const countWorker = (worker: Worker | null | undefined, isTarget: boolean, workerRole: string) => {
    if (!worker || (worker.status !== "running" && worker.status !== "unknown")) return;
    if (isTarget && reusing) return;
    totalActive += 1;
    if (workerRole === target.role) roleActive += 1;
  };

  for (const task of current.tasks) {
    if (task.state === "resolved") continue;
    for (const [role, worker] of Object.entries(task.workers ?? {})) {
      countWorker(worker, target.kind === "task" && task.id === target.id && role === target.role, role);
    }
  }
  for (const rule of current.rules ?? []) {
    countWorker(rule.worker, target.kind === "rule" && rule.id === target.id, rule.kind ?? "search");
  }

  const maxParallel = current.budget?.max_parallel_workers;
  if (maxParallel !== undefined && totalActive + 1 > maxParallel) {
    throw new RefusalError(`Parallel worker budget reached (${totalActive}/${maxParallel}).`);
  }
  if (target.role === "investigation" || target.role === "implementation") {
    const roleLimit = current.limits?.[target.role] ?? defaultLimits[target.role]!;
    if (roleActive + 1 > roleLimit) {
      throw new RefusalError(`Role limit for ${target.role} reached (${roleActive}/${roleLimit}).`);
    }
  }
}

const sandboxFlag = (role: BriefRole) => role === "improve" ? "--no-sandbox" : "--sandbox";

function runDiscoveryPreflight(
  copilotBin: string,
  cwd: string,
  addDirs: string[],
  env: NodeJS.ProcessEnv,
  realInstructionsFile: string,
  role: BriefRole,
) {
  const args = [
    "-C", cwd,
    sandboxFlag(role),
    ...addDirs.flatMap((dir) => ["--add-dir", dir]),
    "instruction", "list", "--json",
  ];
  let stdout: string;
  try {
    stdout = execFileSync(copilotBin, args, {
      cwd,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30_000,
    }).trim();
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { stderr?: unknown };
    const detail = String(err.stderr ?? "").trim() || err.message;
    throw new RefusalError(`Copilot instruction discovery failed: ${detail}`);
  }
  if (!stdout) {
    throw new RefusalError("Copilot instruction discovery returned empty output.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch (error) {
    throw new RefusalError(`Copilot instruction discovery returned invalid JSON: ${(error as Error).message}`);
  }
  if (!Array.isArray(parsed)) {
    throw new RefusalError("Copilot instruction discovery output must be a JSON array.");
  }
  const matched = parsed.some((item: unknown) => {
    if (!item || typeof item !== "object") return false;
    const entry = item as { sourcePath?: unknown; defaultDisabled?: unknown };
    if (typeof entry.sourcePath !== "string") return false;
    const canonical = safeRealpath(entry.sourcePath);
    return canonical === realInstructionsFile && entry.defaultDisabled === false;
  });
  if (!matched) {
    throw new RefusalError(`Instruction source ${realInstructionsFile} was not discovered as enabled (defaultDisabled === false).`);
  }
}

function buildLaunchEnv(
  instructionsDir: string,
  role: BriefRole,
  resolvedFactoryFile: string,
  taskId?: string,
) {
  const existing = process.env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS?.trim();
  const customInstructions = existing ? `${existing},${instructionsDir}` : instructionsDir;
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    COPILOT_CUSTOM_INSTRUCTIONS_DIRS: customInstructions,
    FACTORY_ROLE: role,
    FACTORY_FILE: resolvedFactoryFile,
  };
  if (taskId !== undefined) {
    childEnv.FACTORY_TASK = taskId;
  } else {
    delete childEnv.FACTORY_TASK;
  }

  const envArgs: string[] = ["env"];
  if (taskId === undefined) {
    envArgs.push("-u", "FACTORY_TASK");
  }
  envArgs.push(`COPILOT_CUSTOM_INSTRUCTIONS_DIRS=${customInstructions}`);
  if (taskId !== undefined) {
    envArgs.push(`FACTORY_TASK=${taskId}`);
  }
  envArgs.push(`FACTORY_ROLE=${role}`, `FACTORY_FILE=${resolvedFactoryFile}`);
  return { childEnv, envArgs };
}

function buildCopilotArgs(options: {
  copilotBin: string;
  factory: Factory;
  role: BriefRole;
  name: string;
  addDirs: string[];
  briefPath: string;
  oneShot?: boolean;
}) {
  const { copilotBin, factory, role, name, addDirs, briefPath, oneShot = false } = options;
  const args: string[] = [copilotBin, "--agent", "coding:caarlos0"];
  const model = factory.models?.[role];
  if (model) args.push("--model", model);
  const effort = factory.efforts?.[role];
  if (effort) args.push("--reasoning-effort", effort);
  args.push(
    "--name", name,
    "--yolo",
    sandboxFlag(role),
    ...addDirs.flatMap((dir) => ["--add-dir", dir]),
    ...WORKER_DENY_FLAGS,
    // A one-shot worker exits when done, and Rex closes its tab.
    oneShot ? "-p" : "-i", `Read ${briefPath} and do it.`,
  );
  return args;
}

export async function launchWorker(options: {
  file: string;
  taskId?: string;
  ruleId?: string;
  role: BriefRole;
  briefOverride?: string;
  dryRun?: boolean;
}): Promise<LaunchOutput> {
  const { taskId, ruleId, role, briefOverride, dryRun = false } = options;
  const baseOut = (overrides: Partial<LaunchOutput>): LaunchOutput => ({
    status: "failed",
    reason: null,
    task: taskId ?? null,
    rule: ruleId ?? null,
    role,
    name: null,
    cwd: null,
    pane: null,
    window: null,
    brief: null,
    result: null,
    revision: null,
    ...overrides,
  });

  if (taskId !== undefined && !taskRoles.includes(role as WorkerRole)) {
    throw new UsageError(`Task role must be one of: ${taskRoles.join(", ")}.`);
  }
  if (ruleId !== undefined && !ruleRoles.includes(role)) {
    throw new UsageError(`Rule role must be one of: ${ruleRoles.join(", ")}.`);
  }

  const resolvedFile = await resolveFactory(options.file);
  let factory: Factory;
  try {
    factory = JSON.parse(await readFile(resolvedFile, "utf8"));
    validate(factory);
  } catch (error) {
    throw new RefusalError(`Invalid factory file ${resolvedFile}: ${(error as Error).message}`);
  }

  if (!factory.rex_session) {
    throw new RefusalError("Factory file has no rex_session recorded.");
  }
  const rexSession = factory.rex_session;
  const envRexSession = process.env.REX_SESSION?.trim();
  if (envRexSession && !sameId(envRexSession, rexSession)) {
    throw new RefusalError(`REX_SESSION (${envRexSession}) does not match factory rex_session (${rexSession}).`);
  }
  if (factory.status && factory.status !== "active") {
    throw new RefusalError(`Factory status is "${factory.status}" and cannot launch workers.`);
  }

  const task = taskId !== undefined ? factory.tasks.find((item) => item.id === taskId) : undefined;
  const rule = ruleId !== undefined ? (factory.rules ?? []).find((item) => item.id === ruleId) : undefined;
  if (taskId !== undefined && !task) throw new RefusalError(`Unknown task: ${taskId}`);
  if (ruleId !== undefined && !rule) throw new RefusalError(`Unknown rule: ${ruleId}`);

  validateLifecycle(role, task, rule);

  const id = task ? task.id : rule!.id;
  const paths = artifactPaths(resolvedFile, id, role);
  const realStateDir = safeRealpath(paths.stateDir);
  if (!realStateDir) throw new RefusalError(`State directory does not exist: ${paths.stateDir}`);

  let briefPath = paths.brief;
  let briefName = paths.briefName;
  if (briefOverride !== undefined) {
    if (!isAbsolute(briefOverride)) {
      throw new UsageError("--brief must be an absolute path.");
    }
    const realBrief = safeRealpath(briefOverride);
    if (!realBrief || dirname(realBrief) !== realStateDir) {
      throw new RefusalError(`Custom brief must be a canonical file directly inside ${realStateDir}.`);
    }
    briefName = artifactName(basename(realBrief), "brief");
    const expectedPrefix = `${paths.projectPrefix}-${id}-${role}-brief`;
    if (!briefName.startsWith(expectedPrefix) || !briefName.endsWith(".md")) {
      throw new RefusalError(`Custom brief basename "${briefName}" must match ${expectedPrefix}*.md.`);
    }
    briefPath = realBrief;
  }

  if (!existsSync(briefPath)) {
    throw new RefusalError(`Brief file does not exist: ${briefPath}`);
  }
  if (!existsSync(paths.instructions)) {
    throw new RefusalError(`Worker instructions file does not exist: ${paths.instructions}`);
  }

  const realInstructions = safeRealpath(paths.instructions);
  if (!realInstructions) {
    throw new RefusalError(`Cannot resolve canonical instructions path: ${paths.instructions}`);
  }

  const briefContent = await readFile(briefPath, "utf8");
  validateBriefContent(briefContent, {
    id,
    role,
    factoryFile: resolvedFile,
    resultPath: paths.result,
    resultName: paths.resultName,
    feedbackId: task?.feedback?.id ?? null,
    pr: task?.pr ?? null,
    issue: task?.issue ?? null,
    reviewSession: task ? reviewSession(task) : null,
  });

  const instructionsContent = await readFile(realInstructions, "utf8");
  validateInstructionsContent(instructionsContent, { briefPath });

  // Resolve CWD and repoPath (read-only; never creates a worktree).
  let cwd: string;
  let repoPath: string;
  if (role === "implementation" || role === "review") {
    const wtPath = task!.worktree?.path;
    if (!wtPath) {
      throw new RefusalError(`Task ${task!.id} has no worktree recorded for ${role}.`);
    }
    if (!existsSync(wtPath)) {
      throw new RefusalError(`Recorded worktree does not exist: ${wtPath}`);
    }
    const resolved = resolveWorktree(wtPath, wtPath);
    if (!resolved.worktree) {
      throw new RefusalError(`Recorded worktree ${wtPath} is not a registered git worktree.`);
    }
    cwd = resolved.worktree.path;
    repoPath = resolved.repoPath;
  } else {
    cwd = primaryCheckout(process.cwd());
    repoPath = cwd;
  }

  const addDirs = [worktreeRoot(repoPath), realStateDir];
  if (role === "improve") {
    addDirs.push(join(homedir(), ".copilot", "session-state"));
  }

  const name = computeWorkerName(factory, role, task, rule);
  const copilotBin = resolveExecutable("copilot");
  const rexBin = resolveExecutable("rex");
  const { childEnv, envArgs } = buildLaunchEnv(paths.instructionsDir, role, resolvedFile, task?.id);

  // Discovery preflight at exact cwd and env.
  runDiscoveryPreflight(copilotBin, cwd, addDirs, childEnv, realInstructions, role);

  // Check live Rex session and choose placement (split vs new window).
  const live = inspectRexSession(rexBin, rexSession);
  const placement = choosePlacement(live, role, task);

  const target = task
    ? { kind: "task" as const, id: task.id, role: role as WorkerRole }
    : { kind: "rule" as const, id: rule!.id, role };

  if (dryRun) {
    checkCapacityAndClaim(factory, target, briefName, paths.resultName);
    return baseOut({
      status: "dry-run",
      reason: null,
      name,
      cwd,
      pane: null,
      window: placement.window,
      brief: briefPath,
      result: paths.result,
      revision: task ? (task.revision ?? 0) : null,
    });
  }

  const mode = role === "implementation" || role === "review" ? "continuous" : "one-shot";
  const reserveWorker = {
    status: "unknown",
    mode,
    name,
    brief: briefName,
    result: paths.resultName,
    pane: null,
    window: null,
  };

  // Step A: reserve capacity & persist unknown intent under write lock.
  let reservedRevision: number | null = null;
  if (task) {
    const reserveValues: Record<string, string> = {
      task: task.id,
      "expected-revision": String(task.revision ?? 0),
      workers: JSON.stringify({ [role]: reserveWorker }),
    };
    if (task.feedback) {
      reserveValues["feedback-id"] = task.feedback.id;
    }
    const updated = await update(resolvedFile, reserveValues, {
      precondition: (current) => {
        const fresh = current.tasks.find((t) => t.id === task.id);
        if (!fresh) throw new RefusalError(`Task ${task.id} no longer exists.`);
        validateLifecycle(role, fresh, undefined);
        checkCapacityAndClaim(current, target, briefName, paths.resultName);
      },
    });
    reservedRevision = updated.tasks.find((t) => t.id === task.id)?.revision ?? null;
  } else {
    await update(resolvedFile, {
      rule: rule!.id,
      "rule-worker": JSON.stringify(reserveWorker),
    }, {
      precondition: (current) => {
        const fresh = (current.rules ?? []).find((r) => r.id === rule!.id);
        if (!fresh) throw new RefusalError(`Rule ${rule!.id} no longer exists.`);
        validateLifecycle(role, undefined, fresh);
        checkCapacityAndClaim(current, target, briefName, paths.resultName);
      },
    });
  }

  // Step B: launch via Rex outside the write lock.
  const copilotCmd = buildCopilotArgs({
    copilotBin,
    factory,
    role,
    name,
    addDirs,
    briefPath,
    oneShot: role === "review" && task != null && reviewSession(task) === "once",
  });
  const rexArgs = placement.kind === "split"
    ? [
      "split", "-s", rexSession, "-b", placement.anchorPane,
      "--split=right", "--focus=false", "--shell=none", "-c", cwd, "--json",
      "--", ...envArgs, ...copilotCmd,
    ]
    : [
      "window", "new", "-s", rexSession,
      "--focus=false", "--shell=none", "--json", name, "-c", cwd,
      "--", ...envArgs, ...copilotCmd,
    ];

  let pane: string | null = null;
  let windowId: string | null = placement.window;
  try {
    const rawOut = execFileSync(rexBin, rexArgs, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30_000,
    }).trim();
    const parsed = JSON.parse(rawOut);
    pane = Array.isArray(parsed?.block_ids) && typeof parsed.block_ids[0] === "string"
      ? parsed.block_ids[0]
      : null;
    windowId = typeof parsed?.window_id === "string" && parsed.window_id.length > 0
      ? parsed.window_id
      : placement.window;
    if (!pane || !windowId) {
      throw new Error(`Rex launch output missing pane or window ID: ${rawOut}`);
    }
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { stderr?: unknown };
    const detail = String(err.stderr ?? "").trim() || err.message;
    // Preserve the "unknown" record so reconcile resolves any ambiguous pane.
    return baseOut({
      status: "failed",
      reason: `Rex launch failed (unknown record preserved; reconcile before retrying): ${detail}`,
      name,
      cwd,
      pane,
      window: windowId,
      brief: briefPath,
      result: paths.result,
      revision: reservedRevision,
    });
  }

  // Step C: finalize running state with observed pane and window IDs.
  const runningWorker = {
    status: "running",
    mode,
    name,
    brief: briefName,
    result: paths.resultName,
    pane,
    window: windowId,
  };
  try {
    let finalRevision: number | null = null;
    if (task) {
      const finalValues: Record<string, string> = {
        task: task.id,
        "expected-revision": String(reservedRevision ?? 0),
        workers: JSON.stringify({ [role]: runningWorker }),
      };
      if (task.feedback) {
        finalValues["feedback-id"] = task.feedback.id;
      }
      const updated = await update(resolvedFile, finalValues);
      finalRevision = updated.tasks.find((t) => t.id === task.id)?.revision ?? null;
    } else {
      await update(resolvedFile, {
        rule: rule!.id,
        "rule-worker": JSON.stringify(runningWorker),
      }, {
        precondition: (current) => {
          const fresh = (current.rules ?? []).find((r) => r.id === rule!.id);
          if (!fresh || fresh.worker?.status !== "unknown" || fresh.worker?.name !== name) {
            throw new RefusalError(`Rule ${rule!.id} worker reservation changed during launch.`);
          }
        },
      });
    }
    return baseOut({
      status: "launched",
      reason: null,
      name,
      cwd,
      pane,
      window: windowId,
      brief: briefPath,
      result: paths.result,
      revision: finalRevision,
    });
  } catch (error) {
    return baseOut({
      status: "failed",
      reason: `Worker launched in Rex (${pane}, ${windowId}), but final factory write failed: ${(error as Error).message}`,
      name,
      cwd,
      pane,
      window: windowId,
      brief: briefPath,
      result: paths.result,
      revision: reservedRevision,
    });
  }
}

export async function main(argv: string[]) {
  let values: Record<string, string | boolean | undefined>;
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: true,
      options: {
        task: { type: "string" },
        rule: { type: "string" },
        role: { type: "string" },
        brief: { type: "string" },
        "dry-run": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (error) {
    console.error(`${(error as Error).message}\n\n${usage}`);
    process.exitCode = 2;
    return;
  }

  if (values.help) {
    console.log(usage);
    process.exitCode = 0;
    return;
  }

  const file = positionals[0];
  const taskId = values.task as string | undefined;
  const ruleId = values.rule as string | undefined;
  const role = values.role as BriefRole | undefined;
  const briefOverride = values.brief as string | undefined;

  if (positionals.length !== 1 || !file) {
    console.error(`FILE is required.\n\n${usage}`);
    process.exitCode = 2;
    return;
  }
  if ((taskId !== undefined) === (ruleId !== undefined)) {
    console.error(`Pass exactly one of --task ID or --rule ID.\n\n${usage}`);
    process.exitCode = 2;
    return;
  }
  if (!role || !modelRoles.includes(role)) {
    console.error(`--role must be one of: ${modelRoles.join(", ")}.\n\n${usage}`);
    process.exitCode = 2;
    return;
  }

  try {
    const out = await launchWorker({
      file,
      taskId,
      ruleId,
      role,
      briefOverride,
      dryRun: Boolean(values["dry-run"]),
    });
    console.log(JSON.stringify(out));
    if (out.status === "launched" || out.status === "dry-run") {
      process.exitCode = 0;
    } else {
      if (out.reason) console.error(out.reason);
      process.exitCode = 1;
    }
  } catch (error) {
    const message = (error as Error).message;
    console.error(message);
    if (error instanceof UsageError) {
      process.exitCode = 2;
      return;
    }
    const status = error instanceof RefusalError ? "refused" : "failed";
    const out: LaunchOutput = {
      status,
      reason: message,
      task: taskId ?? null,
      rule: ruleId ?? null,
      role,
      name: null,
      cwd: null,
      pane: null,
      window: null,
      brief: null,
      result: null,
      revision: null,
    };
    console.log(JSON.stringify(out));
    process.exitCode = 1;
  }
}
