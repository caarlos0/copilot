import { execFile, execFileSync, spawn } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs, promisify } from "node:util";
import { defaultBranch } from "./default-branch.ts";
import { isObject, type Factory, type State, type Task, validate } from "./factory-data.ts";
import { update } from "./tasks.ts";

const execFileAsync = promisify(execFile);
const shaPattern = /^[a-f0-9]{40}$/;

type LandStatus = "verified" | "already_verified" | "dry_run" | "refused" | "error";
type LandKind = "pr" | "local" | null;
type LandVerification = "github" | "local-ancestry" | null;
type TestStatus = "passed" | "failed" | "not-run" | "inconclusive";

type LandResult = {
  status: LandStatus;
  reason: string | null;
  task: string;
  kind: LandKind;
  head: string | null;
  merge_commit: string | null;
  verification: LandVerification;
  test_status: TestStatus;
  state: State | null;
  revision: number | null;
};

type LocalTestRun = {
  code: number | null;
  signal: NodeJS.Signals | null;
};

const usage = `Verify a task landing and resolve the task as merged.

Usage: node factory.mjs land verify FILE --task ID [--merge-commit SHA] [--run-tests] [--dry-run]

Options:
  --task ID             Task ID to verify (required)
  --merge-commit SHA    Expected full 40-character lowercase merge commit SHA
  --run-tests           Run repository root tests for a local task (default for local; rejected for PRs)
  --dry-run             Run verification probes without writing factory state or events
  -h, --help            Show this help

PR tasks verify on GitHub with gh pr view.
Local tasks (issue === null and no PR) verify ancestry in the local default branch
from the primary repository checkout and run node --test at the repository root.

Exit: 0 verified, already_verified, or dry_run; 1 refused or error; 2 usage error.`;

const isSha = (value: unknown): value is string => typeof value === "string" && shaPattern.test(value);

function emitResult(result: LandResult): number {
  console.log(JSON.stringify(result));
  if (result.status === "refused" || result.status === "error") {
    if (result.reason) console.error(result.reason);
    return 1;
  }
  return 0;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    const stderr = (error as { stderr?: unknown }).stderr;
    if (typeof stderr === "string" && stderr.trim()) return stderr.trim().split("\n")[0];
    return error.message.split("\n")[0];
  }
  return String(error);
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function isAncestor(cwd: string, commit: string, tip: string): boolean {
  try {
    git(cwd, "merge-base", "--is-ancestor", commit, tip);
    return true;
  } catch (error) {
    if ((error as { status?: number }).status === 1) return false;
    throw error;
  }
}

function currentBranch(cwd: string): string | null {
  try {
    return git(cwd, "symbolic-ref", "--quiet", "--short", "HEAD");
  } catch {
    return null;
  }
}

async function gitCommonDir(cwd: string): Promise<string> {
  const dir = git(cwd, "rev-parse", "--git-common-dir");
  return realpath(resolve(cwd, dir));
}

function runRootTests(root: string): Promise<LocalTestRun> {
  return new Promise((resolveRun, rejectRun) => {
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" };
    delete env.NODE_TEST_CONTEXT;
    const child = spawn(process.execPath, ["--test"], {
      cwd: root,
      env,
      stdio: "ignore",
    });
    child.on("error", rejectRun);
    child.on("close", (code, signal) => resolveRun({ code, signal }));
  });
}

function taskUpdateBase(task: Task, revision: number): Record<string, string> {
  const values: Record<string, string> = {
    task: task.id,
    "expected-revision": String(revision),
  };
  if (task.feedback) values["feedback-id"] = task.feedback.id;
  return values;
}

async function resolveMergedTask(
  file: string,
  task: Task,
  revision: number,
  detailsPatch: Record<string, unknown>,
): Promise<{ state: State; revision: number }> {
  const updated = await update(file, {
    ...taskUpdateBase(task, revision),
    state: "resolved",
    resolution: "merged",
    details: JSON.stringify(detailsPatch),
  });
  const saved = updated.tasks.find((item) => item.id === task.id)!;
  return { state: saved.state, revision: saved.revision ?? 0 };
}

async function verifyPr(
  file: string,
  task: Task,
  revision: number,
  expectedMergeCommit: string | undefined,
  dryRun: boolean,
  alreadyMerged: boolean,
  storedMergeCommit: string | null,
): Promise<LandResult> {
  const base: LandResult = {
    status: "error",
    reason: null,
    task: task.id,
    kind: "pr",
    head: null,
    merge_commit: null,
    verification: null,
    test_status: "not-run",
    state: task.state,
    revision,
  };

  let raw: string;
  try {
    const { stdout } = await execFileAsync(
      "gh",
      ["pr", "view", task.pr!, "--json", "state,mergeCommit,headRefOid"],
      {
        encoding: "utf8",
        timeout: 30_000,
        env: { ...process.env, GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0" },
      },
    );
    raw = stdout;
  } catch (error) {
    return { ...base, status: "error", reason: `gh pr view failed: ${errorMessage(error)}` };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ...base, status: "error", reason: "gh pr view returned invalid JSON." };
  }
  if (!isObject(parsed)) {
    return { ...base, status: "error", reason: "gh pr view returned a non-object JSON payload." };
  }

  const data = parsed as { state?: unknown; mergeCommit?: { oid?: unknown } | null; headRefOid?: unknown };
  const head = isSha(data.headRefOid) ? data.headRefOid : null;
  const mergeCommit = data.mergeCommit != null && isObject(data.mergeCommit) && isSha(data.mergeCommit.oid)
    ? data.mergeCommit.oid
    : null;

  if (data.state !== "MERGED") {
    return {
      ...base,
      status: "refused",
      reason: `PR state is ${typeof data.state === "string" ? data.state : "unknown"}, not MERGED.`,
      head,
      merge_commit: mergeCommit,
      verification: "github",
    };
  }
  if (!mergeCommit) {
    return {
      ...base,
      status: "refused",
      reason: "GitHub PR mergeCommit.oid is missing or invalid.",
      head,
      verification: "github",
    };
  }
  if (!head) {
    return {
      ...base,
      status: "refused",
      reason: "GitHub PR headRefOid is missing or invalid.",
      merge_commit: mergeCommit,
      verification: "github",
    };
  }
  if (expectedMergeCommit && expectedMergeCommit !== mergeCommit) {
    return {
      ...base,
      status: "refused",
      reason: `Expected merge commit ${expectedMergeCommit}, but GitHub reported ${mergeCommit}.`,
      head,
      merge_commit: mergeCommit,
      verification: "github",
    };
  }

  if (alreadyMerged) {
    if (storedMergeCommit !== mergeCommit) {
      return {
        ...base,
        status: "refused",
        reason: `Task is already resolved as merged with ${storedMergeCommit ?? "missing merge_commit"}, which conflicts with GitHub merge commit ${mergeCommit}.`,
        head,
        merge_commit: mergeCommit,
        verification: "github",
      };
    }
    return {
      ...base,
      status: "already_verified",
      reason: null,
      head,
      merge_commit: mergeCommit,
      verification: "github",
    };
  }

  if (dryRun) {
    return {
      ...base,
      status: "dry_run",
      reason: null,
      head,
      merge_commit: mergeCommit,
      verification: "github",
    };
  }

  try {
    const saved = await resolveMergedTask(file, task, revision, { merge_commit: mergeCommit });
    return {
      ...base,
      status: "verified",
      reason: null,
      head,
      merge_commit: mergeCommit,
      verification: "github",
      state: saved.state,
      revision: saved.revision,
    };
  } catch (error) {
    return {
      ...base,
      status: "error",
      reason: `Failed to update factory state: ${errorMessage(error)}`,
      head,
      merge_commit: mergeCommit,
      verification: "github",
    };
  }
}

async function verifyLocal(
  file: string,
  task: Task,
  revision: number,
  expectedMergeCommit: string | undefined,
  dryRun: boolean,
  alreadyMerged: boolean,
  storedMergeCommit: string | null,
): Promise<LandResult> {
  const base: LandResult = {
    status: "error",
    reason: null,
    task: task.id,
    kind: "local",
    head: null,
    merge_commit: null,
    verification: null,
    test_status: "not-run",
    state: task.state,
    revision,
  };

  let root: string;
  try {
    root = await realpath(git(process.cwd(), "rev-parse", "--show-toplevel"));
  } catch (error) {
    return { ...base, status: "error", reason: `Cannot find repository root: ${errorMessage(error)}` };
  }

  const branch = defaultBranch(root);
  if (!branch) {
    return { ...base, status: "error", reason: "Could not determine local default branch." };
  }

  let localTip: string;
  try {
    localTip = git(root, "rev-parse", "--verify", `refs/heads/${branch}^{commit}`);
  } catch (error) {
    return { ...base, status: "error", reason: `Cannot resolve refs/heads/${branch}: ${errorMessage(error)}` };
  }
  if (!isSha(localTip)) {
    return { ...base, status: "error", reason: `Resolved refs/heads/${branch} is not a valid commit SHA.` };
  }

  let headSha: string;
  if (task.head) {
    if (!isSha(task.head)) {
      return { ...base, status: "refused", reason: "Task head is not a valid 40-character commit SHA." };
    }
    headSha = task.head;
  } else if (task.worktree?.path) {
    let rootCommon: string;
    let worktreeCommon: string;
    try {
      rootCommon = await gitCommonDir(root);
      worktreeCommon = await gitCommonDir(task.worktree.path);
    } catch (error) {
      return {
        ...base,
        status: "refused",
        reason: `Cannot inspect task worktree ${task.worktree.path}: ${errorMessage(error)}`,
      };
    }
    if (worktreeCommon !== rootCommon) {
      return {
        ...base,
        status: "refused",
        reason: `Task worktree ${task.worktree.path} does not belong to repository ${root}.`,
      };
    }
    try {
      const resolvedHead = git(task.worktree.path, "rev-parse", "--verify", "HEAD^{commit}");
      if (!isSha(resolvedHead)) {
        return { ...base, status: "refused", reason: "Task worktree HEAD is not a valid commit SHA." };
      }
      headSha = resolvedHead;
    } catch (error) {
      return {
        ...base,
        status: "refused",
        reason: `Cannot resolve task worktree HEAD: ${errorMessage(error)}`,
      };
    }
  } else {
    return { ...base, status: "refused", reason: "Local task has no head and no worktree path." };
  }

  try {
    git(root, "rev-parse", "--verify", `${headSha}^{commit}`);
  } catch {
    return {
      ...base,
      status: "refused",
      reason: `Commit ${headSha} does not exist in local repository.`,
      head: headSha,
      verification: "local-ancestry",
    };
  }

  let ancestor: boolean;
  try {
    ancestor = isAncestor(root, headSha, localTip);
  } catch (error) {
    return {
      ...base,
      status: "error",
      reason: `Git ancestry check failed: ${errorMessage(error)}`,
      head: headSha,
      verification: "local-ancestry",
    };
  }
  if (!ancestor) {
    return {
      ...base,
      status: "refused",
      reason: `Commit ${headSha} is not an ancestor of refs/heads/${branch} (${localTip}).`,
      head: headSha,
      verification: "local-ancestry",
    };
  }

  const mergeCommit = headSha;
  if (expectedMergeCommit && expectedMergeCommit !== mergeCommit) {
    return {
      ...base,
      status: "refused",
      reason: `Expected merge commit ${expectedMergeCommit}, but landed head is ${mergeCommit}.`,
      head: headSha,
      merge_commit: mergeCommit,
      verification: "local-ancestry",
    };
  }

  if (alreadyMerged && storedMergeCommit !== mergeCommit) {
    return {
      ...base,
      status: "refused",
      reason: `Task is already resolved as merged with ${storedMergeCommit ?? "missing merge_commit"}, which conflicts with landed head ${mergeCommit}.`,
      head: headSha,
      merge_commit: mergeCommit,
      verification: "local-ancestry",
    };
  }

  if (currentBranch(root) !== branch) {
    return {
      ...base,
      status: "refused",
      reason: `Repository root must be checked out on ${branch} before running tests.`,
      head: headSha,
      merge_commit: mergeCommit,
      verification: "local-ancestry",
    };
  }

  let dirtyBefore: string;
  try {
    dirtyBefore = git(root, "status", "--porcelain");
  } catch (error) {
    return {
      ...base,
      status: "error",
      reason: `Cannot check repository status: ${errorMessage(error)}`,
      head: headSha,
      merge_commit: mergeCommit,
      verification: "local-ancestry",
    };
  }
  if (dirtyBefore !== "") {
    return {
      ...base,
      status: "refused",
      reason: "Repository root has uncommitted changes; clean it before verifying.",
      head: headSha,
      merge_commit: mergeCommit,
      verification: "local-ancestry",
    };
  }

  let testRun: LocalTestRun;
  try {
    testRun = await runRootTests(root);
  } catch (error) {
    return {
      ...base,
      status: "error",
      reason: `Failed to run root tests: ${errorMessage(error)}`,
      head: headSha,
      merge_commit: mergeCommit,
      verification: "local-ancestry",
    };
  }

  const at = new Date().toISOString();
  if (testRun.code !== 0 || testRun.signal !== null) {
    const landTest = {
      status: "failed",
      tip: localTip,
      exit_code: testRun.code,
      signal: testRun.signal ?? null,
      at,
    };
    const failDetail = testRun.signal ? `signal ${testRun.signal}` : `exit code ${testRun.code}`;
    let state: State = task.state;
    let nextRevision = revision;

    if (!dryRun && !alreadyMerged) {
      try {
        const updated = await update(file, {
          ...taskUpdateBase(task, revision),
          details: JSON.stringify({ land_test: landTest }),
        });
        const saved = updated.tasks.find((item) => item.id === task.id)!;
        state = saved.state;
        nextRevision = saved.revision ?? 0;
      } catch (error) {
        return {
          ...base,
          status: "error",
          reason: `Root tests failed (${failDetail}), and saving details.land_test failed: ${errorMessage(error)}`,
          head: headSha,
          merge_commit: mergeCommit,
          verification: "local-ancestry",
          test_status: "failed",
        };
      }
    }

    return {
      ...base,
      status: "refused",
      reason: `Root tests failed (${failDetail}) on ${branch} (${localTip}).`,
      head: headSha,
      merge_commit: mergeCommit,
      verification: "local-ancestry",
      test_status: "failed",
      state,
      revision: nextRevision,
    };
  }

  let tipAfter: string;
  let dirtyAfter: string;
  try {
    tipAfter = git(root, "rev-parse", "--verify", `refs/heads/${branch}^{commit}`);
    dirtyAfter = git(root, "status", "--porcelain");
  } catch (error) {
    return {
      ...base,
      status: "error",
      reason: `Cannot recheck repository after tests: ${errorMessage(error)}`,
      head: headSha,
      merge_commit: mergeCommit,
      verification: "local-ancestry",
      test_status: "inconclusive",
    };
  }

  if (currentBranch(root) !== branch || tipAfter !== localTip || dirtyAfter !== "") {
    return {
      ...base,
      status: "refused",
      reason: "Repository branch, tip, or working tree changed during root tests.",
      head: headSha,
      merge_commit: mergeCommit,
      verification: "local-ancestry",
      test_status: "inconclusive",
    };
  }

  if (alreadyMerged) {
    return {
      ...base,
      status: "already_verified",
      reason: null,
      head: headSha,
      merge_commit: mergeCommit,
      verification: "local-ancestry",
      test_status: "passed",
    };
  }

  if (dryRun) {
    return {
      ...base,
      status: "dry_run",
      reason: null,
      head: headSha,
      merge_commit: mergeCommit,
      verification: "local-ancestry",
      test_status: "passed",
    };
  }

  const landTest = {
    status: "passed",
    tip: localTip,
    exit_code: 0,
    signal: null,
    at,
  };

  try {
    const saved = await resolveMergedTask(file, task, revision, {
      merge_commit: mergeCommit,
      land_test: landTest,
    });
    return {
      ...base,
      status: "verified",
      reason: null,
      head: headSha,
      merge_commit: mergeCommit,
      verification: "local-ancestry",
      test_status: "passed",
      state: saved.state,
      revision: saved.revision,
    };
  } catch (error) {
    return {
      ...base,
      status: "error",
      reason: `Failed to update factory state: ${errorMessage(error)}`,
      head: headSha,
      merge_commit: mergeCommit,
      verification: "local-ancestry",
      test_status: "passed",
    };
  }
}

export async function main(argv: string[]) {
  const [subcommand, ...rest] = argv;
  if (subcommand === "-h" || subcommand === "--help") {
    console.log(usage);
    process.exitCode = 0;
    return;
  }
  if (subcommand !== "verify") {
    console.error(`${subcommand ? `Unknown land subcommand "${subcommand}".` : "Missing land subcommand."}\n\n${usage}`);
    process.exitCode = 2;
    return;
  }

  let fileArg: string;
  let taskId: string;
  let expectedMergeCommit: string | undefined;
  let runTests = false;
  let dryRun = false;

  try {
    const { values, positionals } = parseArgs({
      args: rest,
      options: {
        help: { type: "boolean", short: "h" },
        task: { type: "string" },
        "merge-commit": { type: "string" },
        "run-tests": { type: "boolean" },
        "dry-run": { type: "boolean" },
      },
      allowPositionals: true,
    });
    if (values.help) {
      console.log(usage);
      process.exitCode = 0;
      return;
    }
    if (positionals.length !== 1 || !positionals[0]) {
      throw new Error("Exactly one factory FILE is required.");
    }
    if (!values.task || !values.task.trim()) {
      throw new Error("--task ID is required.");
    }
    if (values["merge-commit"] !== undefined && !isSha(values["merge-commit"])) {
      throw new Error("--merge-commit must be a full 40-character lowercase commit SHA.");
    }
    fileArg = positionals[0];
    taskId = values.task;
    expectedMergeCommit = values["merge-commit"];
    runTests = values["run-tests"] === true;
    dryRun = values["dry-run"] === true;
  } catch (error) {
    console.error(`${errorMessage(error)}\nRun with --help for usage.`);
    process.exitCode = 2;
    return;
  }

  const file = resolve(fileArg);
  let factory: Factory;
  try {
    const parsed = JSON.parse(await readFile(file, "utf8"));
    if (!isObject(parsed)) throw new Error("Factory file must contain a JSON object.");
    validate(parsed);
    factory = parsed as Factory;
  } catch (error) {
    process.exitCode = emitResult({
      status: "error",
      reason: `Cannot load factory file: ${errorMessage(error)}`,
      task: taskId,
      kind: null,
      head: null,
      merge_commit: null,
      verification: null,
      test_status: "not-run",
      state: null,
      revision: null,
    });
    return;
  }

  const task = factory.tasks.find((item) => item.id === taskId);
  if (!task) {
    process.exitCode = emitResult({
      status: "refused",
      reason: `Unknown task: ${taskId}`,
      task: taskId,
      kind: null,
      head: null,
      merge_commit: null,
      verification: null,
      test_status: "not-run",
      state: null,
      revision: null,
    });
    return;
  }

  const revision = task.revision ?? 0;
  const earlyRefusal = (reason: string, kind: LandKind = null) => emitResult({
    status: "refused",
    reason,
    task: task.id,
    kind,
    head: null,
    merge_commit: null,
    verification: null,
    test_status: "not-run",
    state: task.state,
    revision,
  });

  if (task.feedback && task.feedback.acknowledged_id !== task.feedback.id) {
    process.exitCode = earlyRefusal("Task has pending dashboard feedback. Acknowledge it before verifying landing.");
    return;
  }

  if (task.state === "resolved" && task.resolution?.outcome !== "merged") {
    process.exitCode = earlyRefusal(
      `Task is already resolved with outcome ${task.resolution?.outcome ?? "unknown"}.`,
    );
    return;
  }

  const alreadyMerged = task.state === "resolved" && task.resolution?.outcome === "merged";
  const storedMergeCommit = task.details != null && isObject(task.details) && isSha(task.details.merge_commit)
    ? task.details.merge_commit
    : null;

  const hasPr = typeof task.pr === "string" && task.pr.trim() !== "";
  if (hasPr) {
    if (runTests) {
      process.exitCode = earlyRefusal("--run-tests applies only to local tasks, not PR tasks.", "pr");
      return;
    }
    process.exitCode = emitResult(
      await verifyPr(file, task, revision, expectedMergeCommit, dryRun, alreadyMerged, storedMergeCommit),
    );
    return;
  }

  if (task.issue === null) {
    process.exitCode = emitResult(
      await verifyLocal(file, task, revision, expectedMergeCommit, dryRun, alreadyMerged, storedMergeCommit),
    );
    return;
  }

  process.exitCode = earlyRefusal("Task has no PR and is not a local task (issue must be null).");
}
