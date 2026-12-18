// Server-side reconcile loop. Every tick it compares each active factory with
// live Rex state, fixes what code can decide, and wakes the coordinator only
// for findings that need a decision.
import { readFile } from "node:fs/promises";
import writeFileAtomic from "write-file-atomic";
import { emit, reconcilerHeartbeatFile, resolveFactory } from "./broker.ts";
import { reviewSession, type Factory } from "./factory-data.ts";
import { reconcile, type Reconciled } from "./reconcile.ts";
import { runRelease } from "./release.ts";
import { runApply } from "./result.ts";
import { update } from "./tasks.ts";

type Finding = Record<string, unknown> & { kind: string; task?: string; rule?: string; role?: string };

// Fixes are housekeeping the coordinator ignores; findings come from "server" so they wake it.
export const reconcilerSource = "reconciler";
const findingsSource = "server";

// Findings the coordinator never needs to see: code already fixed them, or
// they only explain another finding.
const handled = new Set(["stale-running", "open-window", "rule-worker-done", "merged-worktree", "no-waiter", "rex-session-missing"]);

const fingerprint = (f: Finding) =>
  [f.kind, f.task ?? f.rule ?? "", f.role ?? "", f.stop_id ?? f.proposal_id ?? f.result ?? f.window ?? ""].join("|");

// Keeps each finding small so one event stays well under the 64 KiB line limit.
function compact(f: Finding) {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(f)) {
    out[key] = typeof value === "string" && value.length > 300 ? `${value.slice(0, 300)}…` : value;
  }
  return out;
}

export type ReconcilerDeps = {
  sweep?: (file: string) => Promise<Reconciled>;
  release?: typeof runRelease;
  apply?: typeof runApply;
  wake?: (file: string) => void;
  now?: () => number;
};

export type TickReport = { fixed: Finding[]; notified: Finding[]; errors: string[] };

export function createReconciler(deps: ReconcilerDeps = {}) {
  const sweep = deps.sweep ?? ((file: string) => reconcile(file));
  const release = deps.release ?? runRelease;
  const apply = deps.apply ?? runApply;
  const now = deps.now ?? Date.now;
  const seen = new Map<string, Set<string>>();
  const missing = new Map<string, Set<string>>();
  const running = new Set<string>();
  // A release that kept its pane or worktree is retried after a pause, not every tick.
  const releaseRetryMs = 5 * 60_000;
  const retryAt = new Map<string, number>();

  // The last kept release per target, reported until a release succeeds or the finding clears.
  const kept = new Map<string, Finding>();
  const releaseKey = (file: string, f: Finding) => f.rule ? `${file}|rule|${f.rule}` : f.task ? `${file}|task|${f.task}` : null;

  async function fix(file: string, f: Finding, missingBefore: Set<string>): Promise<boolean> {
    switch (f.kind) {
      case "worker-missing":
        // One Rex read can be wrong; close a worker only when two sweeps in a row miss its pane.
        if (!missingBefore.has(fingerprint(f))) return false;
      // falls through
      case "stale-running": {
        if (!f.task) return false;
        if (!f.role) return false;
        await update(file, { task: f.task, workers: JSON.stringify({ [f.role]: { status: "closed" } }) }, { source: reconcilerSource });
        return true;
      }
      case "open-window":
      case "merged-worktree":
      case "rule-worker-done": {
        const selector = f.rule ? { kind: "rule" as const, id: f.rule } : f.task ? { kind: "task" as const, id: f.task } : null;
        const key = releaseKey(file, f);
        if (!selector || !key) return false;
        if ((retryAt.get(key) ?? 0) > now()) return false;
        const { output } = await release({ help: false, file, selector, roles: [], forceClose: false, dryRun: false });
        const done = output.status === "released" || output.status === "noop";
        if (done) {
          retryAt.delete(key);
          kept.delete(key);
        } else {
          retryAt.set(key, now() + releaseRetryMs);
          kept.set(key, { kind: "release-kept", task: f.task, rule: f.rule, status: output.status, reason: output.reason });
        }
        return done;
      }
      case "unprocessed-result": {
        // A one-shot review of someone else's PR needs no decision: apply it,
        // and once that resolves the task, release its worktree and tab.
        if (f.role !== "review" || !f.task) return false;
        const factory: Factory = JSON.parse(await readFile(file, "utf8"));
        const task = factory.tasks.find((t) => t.id === f.task);
        if (!task || reviewSession(task) !== "once") return false;
        const applied = await apply({ file, taskId: f.task, role: "review", dryRun: false });
        if (applied.exitCode !== 0) throw new Error(applied.errorMessage ?? applied.output.reason ?? "result apply failed");
        if (applied.output.state === "resolved") {
          await release({ help: false, file, selector: { kind: "task", id: f.task }, roles: [], forceClose: false, dryRun: false });
        }
        return true;
      }
      case "no-waiter":
        deps.wake?.(file);
        return true;
      default:
        return false;
    }
  }

  async function tick(rawFile: string): Promise<TickReport | null> {
    const file = await resolveFactory(rawFile);
    if (running.has(file)) return null;
    running.add(file);
    try {
      const factory: Factory = JSON.parse(await readFile(file, "utf8"));
      const active = factory.status === "active" || factory.tasks.some((t) => t.state !== "resolved");
      if (!active) {
        seen.delete(file);
        missing.delete(file);
        return { fixed: [], notified: [], errors: [] };
      }
      await writeFileAtomic(reconcilerHeartbeatFile(file), `${JSON.stringify({ pid: process.pid, at: new Date(now()).toISOString() })}\n`, { mode: 0o600 });

      const { findings, errors } = await sweep(file);
      const missingBefore = missing.get(file) ?? new Set<string>();
      missing.set(file, new Set((findings as Finding[]).filter((f) => f.kind === "worker-missing").map(fingerprint)));
      const fixed: Finding[] = [];
      const decisions: Finding[] = [];
      for (const f of findings as Finding[]) {
        try {
          if (await fix(file, f, missingBefore)) fixed.push(f);
        } catch (error) {
          errors.push(`${f.kind} ${f.task ?? f.rule ?? ""}: ${(error as Error).message.split("\n")[0]}`);
        }
        const keptRelease = kept.get(releaseKey(file, f) ?? "");
        if (keptRelease && handled.has(f.kind) && f.kind !== "stale-running") decisions.push(keptRelease);
        if (f.kind === "worker-missing" && !missingBefore.has(fingerprint(f))) continue;
        if (f.kind === "unprocessed-result" && fixed.at(-1) === f) continue;
        if (!handled.has(f.kind)) decisions.push(f);
      }

      // Wake the coordinator once per new finding; a finding that clears and returns wakes it again.
      const previous = seen.get(file) ?? new Set<string>();
      const current = new Set(decisions.map(fingerprint));
      const notified = decisions.filter((f) => !previous.has(fingerprint(f)));
      seen.set(file, current);
      if (notified.length) {
        await emit(file, { type: "reconcile.findings", source: findingsSource, data: { findings: notified.map(compact) } });
      }
      return { fixed, notified, errors };
    } finally {
      running.delete(file);
    }
  }

  return { tick };
}
