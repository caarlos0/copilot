import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { stateFile } from "./state-dir.ts";

// Decides whether the coordinator hooks apply to a session. The owner lock
// (`<project>-factory.lock`) records the coordinator's Copilot session, and the
// hook payload carries the same `sessionId`, so no launcher has to set a variable.
// FACTORY_COORDINATOR=1 forces the hooks on and =0 forces them off.

type HookInput = { sessionId?: string; session_id?: string; cwd?: string } | null | undefined;

// "<owner.repo>-factory.json" from FACTORY_FILE, else from the origin remote of cwd.
export function factoryFile(cwd: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.FACTORY_FILE) return env.FACTORY_FILE;
  const remote = spawnSync("git", ["-C", cwd, "remote", "get-url", "origin"], { encoding: "utf8", timeout: 5000 });
  const match = remote.status === 0 && remote.stdout.trim().match(/[:/]([^/:]+)\/([^/]+?)(?:\.git)?\/?$/);
  return match ? stateFile(`${match[1]}.${match[2]}-factory.json`) : null;
}

export const lockPath = (file: string) => join(dirname(file), `${basename(file, ".json")}.lock`);

const read = (path: string) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
};

// The Copilot session and Rex pane the lock records, or nulls. `owner.json` is
// the format the lifecycle skill writes; `owner` is the older "session ID pane ID" text.
export function lockOwner(lock: string): { session: string | null; pane: string | null } {
  try {
    const data = JSON.parse(read(join(lock, "owner.json")) ?? "null");
    if (data && typeof data === "object") {
      const session = typeof data.copilot_session === "string" && data.copilot_session ? data.copilot_session : null;
      const pane = typeof data.pane === "string" && data.pane ? data.pane : null;
      if (session || pane) return { session, pane };
    }
  } catch {}
  const legacy = read(join(lock, "owner"));
  return {
    session: legacy?.match(/\bsession\s+([\w-]+)/)?.[1] ?? null,
    pane: legacy?.match(/\bpane\s+(block:[\w-]+)/)?.[1] ?? null,
  };
}

export function lockSession(lock: string): string | null {
  return lockOwner(lock).session;
}

export const hookSession = (input: HookInput) => input?.sessionId ?? input?.session_id ?? null;

export function readHookInput(): Record<string, any> | null {
  try {
    const parsed = JSON.parse(readFileSync(0, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function findWorkerBySession(
  file: string,
  sessionId: string,
): { role?: string; pane?: string; rule?: boolean } | null {
  try {
    const factory = JSON.parse(read(file) ?? "null");
    for (const task of factory?.tasks ?? []) {
      for (const [role, worker] of Object.entries<any>(task?.workers ?? {})) {
        if (worker?.session === sessionId) return { role, pane: worker.pane ?? undefined };
      }
    }
    if ((factory?.rules ?? []).some((rule: { worker?: { session?: unknown } }) => rule?.worker?.session === sessionId)) {
      return { rule: true };
    }
  } catch {}
  return null;
}

export function ownsLock(file: string | null, sessionId: string | null) {
  return Boolean(file && sessionId && lockSession(lockPath(file)) === sessionId);
}

export function isCoordinatorForFile(
  file: string | null,
  sessionId: string | null,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env.FACTORY_COORDINATOR === "0") return false;
  if (env.FACTORY_COORDINATOR === "1") return true;
  return sessionId !== null && ownsLock(file, sessionId);
}

export function isCoordinator(input: HookInput, env: NodeJS.ProcessEnv = process.env) {
  if (env.FACTORY_COORDINATOR === "0") return false;
  if (env.FACTORY_COORDINATOR === "1") return true;
  const sessionId = hookSession(input);
  return sessionId !== null && isCoordinatorForFile(factoryFile(input?.cwd ?? process.cwd(), env), sessionId, env);
}

// True when the session belongs to a factory worker: launcher env vars (which
// stay set for worker subagents too) or a session recorded in workers.*.session.
// FACTORY_COORDINATOR=0 disables the guard for workers as well, matching hooks.json.
export function isWorker(input: HookInput, env: NodeJS.ProcessEnv = process.env) {
  if (env.FACTORY_COORDINATOR === "0") return false;
  if (env.FACTORY_TASK || env.FACTORY_ROLE) return true;
  const sessionId = hookSession(input);
  if (typeof sessionId !== "string" || !sessionId) return false;
  const file = factoryFile(input?.cwd ?? process.cwd(), env);
  return file ? findWorkerBySession(file, sessionId) !== null : false;
}

// Why the hooks would not run for the session that runs the caller, or null.
// Only a factory with an owner lock can report this. COPILOT_AGENT_SESSION_ID is
// the caller's session in the agent's shell.
export function hooksInactive(file: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const lock = lockPath(file);
  if (!read(join(lock, "owner.json")) && !read(join(lock, "owner"))) return null;
  if (env.FACTORY_COORDINATOR === "0") return "FACTORY_COORDINATOR=0 turns the hooks off";
  if (env.FACTORY_COORDINATOR === "1") return null;
  const owner = lockSession(lock);
  if (!owner) return `${lock} records no Copilot session. Run factory.mjs owner claim ${file} if you own this lock.`;
  const session = env.COPILOT_AGENT_SESSION_ID;
  return session && session !== owner ? `${lock} records session ${owner}, not this session ${session}` : null;
}
