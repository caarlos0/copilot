import { lstat, mkdir, readdir, readFile, rmdir, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import writeFileAtomic from "write-file-atomic";
import { resolveFactory } from "./broker.ts";
import { isCoordinatorForFile, lockPath } from "./gate.ts";

export type OwnerRecord = {
  copilot_session: string | null;
  rex_session: string | null;
  pane: string | null;
  claimed_at: string | null;
  purpose: string | null;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KNOWN_LOCK_FILES = new Set(["owner.json", "owner"]);
const GUARD_WAIT_MS = 1000;
const GUARD_RETRY_MS = 10;

class UsageError extends Error {}

export const guardPath = (lock: string) => `${lock}.op.lock`;

function parseUUID(value: string | undefined, label: string): string {
  if (value === undefined || value === "") {
    throw new UsageError(`${label} is required. Pass --session UUID or set COPILOT_AGENT_SESSION_ID.`);
  }
  if (!UUID_RE.test(value)) {
    throw new UsageError(`${label} must be a valid Copilot session UUID.`);
  }
  return value.toLowerCase();
}

function optionalFlag(value: string | undefined, flag: string): string | undefined {
  if (value === undefined) return undefined;
  if (value.trim() === "") throw new UsageError(`${flag} must not be empty.`);
  return value;
}

function nonEmptyEnv(value: string | undefined): string | undefined {
  return value && value.trim() !== "" ? value : undefined;
}

async function resolveFactoryPath(file: string, allowMissingParent: boolean): Promise<{ resolved: string; parentExists: boolean }> {
  try {
    return { resolved: await resolveFactory(file), parentExists: true };
  } catch (error) {
    if (allowMissingParent && (error as NodeJS.ErrnoException).code === "ENOENT") {
      return { resolved: resolve(file), parentExists: false };
    }
    throw error;
  }
}

async function withMutationGuard<T>(lock: string, action: () => Promise<T>): Promise<T> {
  const guard = guardPath(lock);
  const deadline = Date.now() + GUARD_WAIT_MS;
  let acquired = false;
  while (true) {
    try {
      await mkdir(guard, { mode: 0o700 });
      acquired = true;
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (Date.now() >= deadline) {
        throw new Error(
          `Owner mutation guard ${guard} is busy or stale. Verify that no factory.mjs owner command is running, then remove ${guard}.`,
        );
      }
      await new Promise((done) => setTimeout(done, GUARD_RETRY_MS));
    }
  }
  try {
    return await action();
  } finally {
    if (acquired) await rmdir(guard).catch(() => {});
  }
}

function normalizeOwnerJson(raw: string): { ok: true; record: OwnerRecord } | { ok: false; reason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "owner.json is not valid JSON" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "owner.json must be a JSON object" };
  }
  const data = parsed as Record<string, unknown>;
  const fields: (keyof OwnerRecord)[] = ["copilot_session", "rex_session", "pane", "claimed_at", "purpose"];
  const record: OwnerRecord = {
    copilot_session: null,
    rex_session: null,
    pane: null,
    claimed_at: null,
    purpose: null,
  };
  for (const field of fields) {
    const val = data[field];
    if (val === undefined || val === null) {
      record[field] = null;
    } else if (typeof val === "string") {
      record[field] = val === "" ? null : val;
    } else {
      return { ok: false, reason: `owner.json field "${field}" must be a string or null` };
    }
  }
  return { ok: true, record };
}

function parseLegacyOwner(raw: string): OwnerRecord | null {
  const session = raw.match(/\bsession\s+([\w-]+)/)?.[1] ?? null;
  const pane = raw.match(/\bpane\s+(block:[\w-]+)/)?.[1] ?? null;
  if (!session && !pane) return null;
  return {
    copilot_session: session,
    rex_session: null,
    pane,
    claimed_at: null,
    purpose: null,
  };
}

type LockInspection =
  | { state: "free" }
  | { state: "invalid"; reason: string }
  | { state: "incomplete"; entries: string[]; unexpected: string[]; reason: string }
  | { state: "malformed"; entries: string[]; unexpected: string[]; reason: string }
  | {
      state: "claimed";
      entries: string[];
      unexpected: string[];
      hasJson: boolean;
      hasLegacy: boolean;
      record: OwnerRecord;
    };

async function readRegularFile(path: string): Promise<string> {
  const info = await lstat(path);
  if (!info.isFile()) throw new Error(`${path} is not a regular file`);
  return readFile(path, "utf8");
}

async function inspectLock(lock: string): Promise<LockInspection> {
  let info;
  try {
    info = await lstat(lock);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "free" };
    throw error;
  }
  if (!info.isDirectory()) {
    return { state: "invalid", reason: `${lock} exists and is not a directory` };
  }
  const entries = (await readdir(lock)).sort();
  const unexpected = entries.filter((name) => !KNOWN_LOCK_FILES.has(name));
  const hasJson = entries.includes("owner.json");
  const hasLegacy = entries.includes("owner");

  if (hasJson) {
    let raw: string;
    try {
      raw = await readRegularFile(join(lock, "owner.json"));
    } catch (error) {
      return { state: "malformed", entries, unexpected, reason: `cannot read owner.json: ${(error as Error).message}` };
    }
    const parsed = normalizeOwnerJson(raw);
    if (!parsed.ok) {
      return { state: "malformed", entries, unexpected, reason: parsed.reason };
    }
    return { state: "claimed", entries, unexpected, hasJson, hasLegacy, record: parsed.record };
  }

  if (hasLegacy) {
    let raw: string;
    try {
      raw = await readRegularFile(join(lock, "owner"));
    } catch (error) {
      return { state: "malformed", entries, unexpected, reason: `cannot read legacy owner: ${(error as Error).message}` };
    }
    const record = parseLegacyOwner(raw);
    if (!record) {
      return { state: "malformed", entries, unexpected, reason: "legacy owner file records no session or pane" };
    }
    return { state: "claimed", entries, unexpected, hasJson, hasLegacy, record };
  }

  return { state: "incomplete", entries, unexpected, reason: `${lock} has no owner metadata` };
}

function sameSession(recorded: string | null, session: string): boolean {
  return recorded !== null && recorded.toLowerCase() === session;
}

function assertOwnedForMutation(lock: string, inspected: LockInspection, session: string): Extract<LockInspection, { state: "claimed" }> {
  if (inspected.state === "invalid" || inspected.state === "incomplete" || inspected.state === "malformed") {
    throw new Error(
      `Lock ${lock} cannot be modified (${inspected.reason}). Verify the owner stopped and recover the lock manually.`,
    );
  }
  if (inspected.state === "free") {
    throw new Error(`Lock ${lock} does not exist.`);
  }
  if (!inspected.record.copilot_session) {
    throw new Error(
      `Lock ${lock} records no copilot_session. Verify the owner stopped and recover the lock manually.`,
    );
  }
  if (!sameSession(inspected.record.copilot_session, session)) {
    throw new Error(
      `Lock ${lock} is owned by session ${inspected.record.copilot_session}, not ${session}. Verify the owner stopped before manual recovery.`,
    );
  }
  return inspected;
}

type ClaimInput = {
  file: string;
  session: string;
  rexSession?: string;
  pane?: string;
  purpose?: string;
  dryRun: boolean;
  env: NodeJS.ProcessEnv;
};

async function runClaim({ file, session, rexSession, pane, purpose, dryRun, env }: ClaimInput) {
  const { resolved } = await resolveFactoryPath(file, false);
  const lock = lockPath(resolved);
  const effectiveRex = rexSession ?? nonEmptyEnv(env.REX_SESSION);
  const effectivePane = pane ?? nonEmptyEnv(env.REX_BLOCK);

  const buildRecord = (existing?: OwnerRecord): OwnerRecord => ({
    copilot_session: session,
    rex_session: effectiveRex ?? existing?.rex_session ?? null,
    pane: effectivePane ?? existing?.pane ?? null,
    claimed_at: new Date().toISOString(),
    purpose: purpose ?? existing?.purpose ?? null,
  });

  if (dryRun) {
    const inspected = await inspectLock(lock);
    if (inspected.state === "free") {
      return { action: "claim", dry_run: true, changed: false, lock, owner: buildRecord() };
    }
    const owned = assertOwnedForMutation(lock, inspected, session);
    return { action: "refresh", dry_run: true, changed: false, lock, owner: buildRecord(owned.record) };
  }

  return withMutationGuard(lock, async () => {
    let created = false;
    try {
      await mkdir(lock, { mode: 0o700 });
      created = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }

    if (created) {
      const owner = buildRecord();
      try {
        await writeFileAtomic(join(lock, "owner.json"), `${JSON.stringify(owner, null, 2)}\n`, { mode: 0o600 });
      } catch (error) {
        await rmdir(lock).catch(() => {});
        throw error;
      }
      return { action: "claim", dry_run: false, changed: true, lock, owner };
    }

    const inspected = await inspectLock(lock);
    const owned = assertOwnedForMutation(lock, inspected, session);
    const owner = buildRecord(owned.record);
    await writeFileAtomic(join(lock, "owner.json"), `${JSON.stringify(owner, null, 2)}\n`, { mode: 0o600 });
    if (owned.hasLegacy) {
      await unlink(join(lock, "owner")).catch((error) => {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      });
    }
    return { action: "refresh", dry_run: false, changed: true, lock, owner };
  });
}

type ReleaseInput = {
  file: string;
  session: string;
  dryRun: boolean;
};

async function runRelease({ file, session, dryRun }: ReleaseInput) {
  const { resolved, parentExists } = await resolveFactoryPath(file, true);
  const lock = lockPath(resolved);

  if (!parentExists) {
    return { action: "release", dry_run: dryRun, changed: false, released: false, lock };
  }

  const checkRelease = (inspected: LockInspection) => {
    if (inspected.state === "free") return null;
    const owned = assertOwnedForMutation(lock, inspected, session);
    if (owned.unexpected.length > 0) {
      throw new Error(
        `Lock ${lock} contains unexpected entries (${owned.unexpected.join(", ")}). Remove them manually before releasing.`,
      );
    }
    return owned;
  };

  if (dryRun) {
    const owned = checkRelease(await inspectLock(lock));
    if (!owned) return { action: "release", dry_run: true, changed: false, released: false, lock };
    return { action: "release", dry_run: true, changed: false, released: false, lock, owner: owned.record };
  }

  return withMutationGuard(lock, async () => {
    const owned = checkRelease(await inspectLock(lock));
    if (!owned) {
      return { action: "release", dry_run: false, changed: false, released: false, lock };
    }
    // Remove legacy owner before owner.json so no stale legacy owner can resurface.
    if (owned.hasLegacy) {
      await unlink(join(lock, "owner")).catch((error) => {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      });
    }
    if (owned.hasJson) {
      await unlink(join(lock, "owner.json")).catch((error) => {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      });
    }
    await rmdir(lock);
    return { action: "release", dry_run: false, changed: true, released: true, lock, owner: owned.record };
  });
}

async function runStatus(file: string, env: NodeJS.ProcessEnv) {
  const { resolved } = await resolveFactoryPath(file, true);
  const lock = lockPath(resolved);
  const inspected = await inspectLock(lock);
  if (inspected.state === "invalid") {
    throw new Error(inspected.reason);
  }
  const claimed = inspected.state !== "free";
  const owner = inspected.state === "claimed" ? inspected.record : null;
  const callerSession = env.COPILOT_AGENT_SESSION_ID || null;
  const hooks_active = isCoordinatorForFile(resolved, callerSession, env);
  return { claimed, owner, hooks_active };
}

const usage = `Manage the owner lock of a factory.

Usage: node factory.mjs owner claim FILE [--session UUID] [--rex-session ID] [--pane ID] [--purpose TEXT] [--dry-run]
       node factory.mjs owner release FILE [--session UUID] [--dry-run]
       node factory.mjs owner status FILE

The owner lock is <owner.repo>-factory.lock beside FILE (mode 0700) with owner.json (mode 0600).
Flags override COPILOT_AGENT_SESSION_ID, REX_SESSION, and REX_BLOCK.

claim    Claim a free lock or refresh your own lock. Requires a valid Copilot session UUID.
         Fails closed on foreign, incomplete, or malformed locks. Never steals stale locks.
         On same-session refresh, preserves omitted metadata and updates claimed_at.
release  Release your own lock. Succeeds without change when no lock exists.
         Removes only known ownership files (owner, owner.json) and rmdir.
status   Print {"claimed":bool,"owner":record|null,"hooks_active":bool}.
         hooks_active reports whether coordinator hooks apply to this caller for FILE
         (respecting FACTORY_COORDINATOR=0|1 and COPILOT_AGENT_SESSION_ID).

--dry-run checks inputs and ownership without creating or modifying files or directories.
If a crashed command leaves <lock>.op.lock, verify no owner command is running and remove it.
Exit: 0 success, 1 conflict or operational error, 2 invalid usage.`;

export async function main(argv: string[], env: NodeJS.ProcessEnv = process.env) {
  if (argv.length === 0) {
    console.error(usage);
    process.exitCode = 2;
    return;
  }
  if (argv[0] === "-h" || argv[0] === "--help") {
    console.log(usage);
    process.exitCode = 0;
    return;
  }

  const [verb, ...rest] = argv;
  try {
    if (verb === "claim") {
      const { values, positionals } = parseArgs({
        args: rest,
        options: {
          help: { type: "boolean", short: "h" },
          session: { type: "string" },
          "rex-session": { type: "string" },
          pane: { type: "string" },
          purpose: { type: "string" },
          "dry-run": { type: "boolean" },
        },
        strict: true,
        allowPositionals: true,
      });
      if (values.help) {
        console.log(usage);
        process.exitCode = 0;
        return;
      }
      if (positionals.length === 0) throw new UsageError("A factory FILE is required.");
      if (positionals.length > 1) throw new UsageError(`Unexpected argument: ${positionals[1]}.`);
      const file = positionals[0];
      if (!file) throw new UsageError("A factory FILE is required.");
      const session = parseUUID(
        values.session !== undefined ? values.session : env.COPILOT_AGENT_SESSION_ID,
        "Session ID",
      );
      const rexSession = optionalFlag(values["rex-session"], "--rex-session");
      const pane = optionalFlag(values.pane, "--pane");
      const purpose = optionalFlag(values.purpose, "--purpose");
      const result = await runClaim({
        file,
        session,
        rexSession,
        pane,
        purpose,
        dryRun: values["dry-run"] === true,
        env,
      });
      console.log(JSON.stringify(result));
      return;
    }

    if (verb === "release") {
      const { values, positionals } = parseArgs({
        args: rest,
        options: {
          help: { type: "boolean", short: "h" },
          session: { type: "string" },
          "dry-run": { type: "boolean" },
        },
        strict: true,
        allowPositionals: true,
      });
      if (values.help) {
        console.log(usage);
        process.exitCode = 0;
        return;
      }
      if (positionals.length === 0) throw new UsageError("A factory FILE is required.");
      if (positionals.length > 1) throw new UsageError(`Unexpected argument: ${positionals[1]}.`);
      const file = positionals[0];
      if (!file) throw new UsageError("A factory FILE is required.");
      const session = parseUUID(
        values.session !== undefined ? values.session : env.COPILOT_AGENT_SESSION_ID,
        "Session ID",
      );
      const result = await runRelease({
        file,
        session,
        dryRun: values["dry-run"] === true,
      });
      console.log(JSON.stringify(result));
      return;
    }

    if (verb === "status") {
      const { values, positionals } = parseArgs({
        args: rest,
        options: {
          help: { type: "boolean", short: "h" },
        },
        strict: true,
        allowPositionals: true,
      });
      if (values.help) {
        console.log(usage);
        process.exitCode = 0;
        return;
      }
      if (positionals.length === 0) throw new UsageError("A factory FILE is required.");
      if (positionals.length > 1) throw new UsageError(`Unexpected argument: ${positionals[1]}.`);
      const file = positionals[0];
      if (!file) throw new UsageError("A factory FILE is required.");
      const result = await runStatus(file, env);
      console.log(JSON.stringify(result));
      return;
    }

    throw new UsageError(`Unknown command "${verb}". Use claim, release, or status.`);
  } catch (error) {
    const err = error as Error & { code?: string };
    const isUsage = error instanceof UsageError || err.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION" || err.code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE" || err.code === "ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL";
    console.error(isUsage ? `${err.message}\nRun with --help for usage.` : err.message);
    process.exitCode = isUsage ? 2 : 1;
  }
}
