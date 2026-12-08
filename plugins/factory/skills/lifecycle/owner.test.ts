import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

const factoryScript = join(import.meta.dirname, "factory.mjs");
const UUID_A = "11111111-1111-4111-8111-111111111111";
const UUID_B = "22222222-2222-4222-8222-222222222222";

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "owner-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "owner.repo-factory.json");
  const lock = join(dir, "owner.repo-factory.lock");
  const guard = `${lock}.op.lock`;
  const run = (args: string[], env: Record<string, string | undefined> = {}) => {
    const cleanEnv: Record<string, string> = { PATH: process.env.PATH ?? "" };
    for (const [k, v] of Object.entries(env)) {
      if (v !== undefined) cleanEnv[k] = v;
    }
    return spawnSync(process.execPath, [factoryScript, "owner", ...args], {
      encoding: "utf8",
      env: cleanEnv,
    });
  };
  const runAsync = (args: string[], env: Record<string, string | undefined> = {}) =>
    new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const cleanEnv: Record<string, string> = { PATH: process.env.PATH ?? "" };
      for (const [k, v] of Object.entries(env)) {
        if (v !== undefined) cleanEnv[k] = v;
      }
      const child = spawn(process.execPath, [factoryScript, "owner", ...args], {
        stdio: ["ignore", "pipe", "pipe"],
        env: cleanEnv,
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c) => { stdout += c; });
      child.stderr.on("data", (c) => { stderr += c; });
      child.once("error", reject);
      child.once("close", (status) => resolve({ status, stdout, stderr }));
    });
  return { dir, file, lock, guard, run, runAsync };
}

test("help and usage validation exit with 0 for help and 2 for invalid usage", async (t) => {
  const f = await fixture(t);

  for (const args of [["--help"], ["-h"], ["claim", "--help"], ["release", "-h"], ["status", "--help"]]) {
    const out = f.run(args);
    assert.equal(out.status, 0, args.join(" "));
    assert.match(out.stdout, /Usage: node factory\.mjs owner claim/);
    assert.equal(out.stderr, "");
  }

  for (const args of [
    [],
    ["bogus", f.file],
    ["claim"],
    ["claim", f.file, "extra"],
    ["claim", f.file, "--unknown"],
    ["release"],
    ["release", f.file, "--purpose", "nope"],
    ["status"],
    ["status", f.file, "--dry-run"],
  ]) {
    const out = f.run(args);
    assert.equal(out.status, 2, args.join(" "));
    assert.equal(out.stdout, "");
    assert.notEqual(out.stderr.trim(), "");
  }

  // Bad or missing UUIDs exit 2.
  for (const session of [undefined, "", "not-a-uuid", `session:${UUID_A}`, `${UUID_A}-extra`]) {
    const args = session === undefined ? ["claim", f.file] : ["claim", f.file, "--session", session];
    const out = f.run(args);
    assert.equal(out.status, 2, `session=${String(session)}`);
    assert.match(out.stderr, /Session ID/);
  }

  // Empty flag overrides env and fails with exit 2.
  assert.equal(f.run(["claim", f.file, "--session", ""], { COPILOT_AGENT_SESSION_ID: UUID_A }).status, 2);
  assert.equal(f.run(["claim", f.file, "--session", UUID_A, "--purpose", ""]).status, 2);
});

test("claim works before factory JSON exists, writes 0700 dir and 0600 owner.json, and flags override env", async (t) => {
  const f = await fixture(t);
  const env = {
    COPILOT_AGENT_SESSION_ID: UUID_A.toUpperCase(),
    REX_SESSION: "session:env-rex",
    REX_BLOCK: "block:env-pane",
  };
  const out = f.run(["claim", f.file, "--purpose", "Run factory"], env);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stderr, "");

  const res = JSON.parse(out.stdout);
  assert.equal(res.action, "claim");
  assert.equal(res.dry_run, false);
  assert.equal(res.changed, true);
  assert.equal(res.owner.copilot_session, UUID_A);
  assert.equal(res.owner.rex_session, "session:env-rex");
  assert.equal(res.owner.pane, "block:env-pane");
  assert.equal(res.owner.purpose, "Run factory");
  assert.ok(!Number.isNaN(Date.parse(res.owner.claimed_at)));

  assert.equal((await stat(f.lock)).mode & 0o777, 0o700);
  assert.equal((await stat(join(f.lock, "owner.json"))).mode & 0o777, 0o600);
  const saved = JSON.parse(await readFile(join(f.lock, "owner.json"), "utf8"));
  assert.deepEqual(saved, res.owner);

  // Flags override env values on refresh.
  const refresh = f.run(
    ["claim", f.file, "--session", UUID_A, "--rex-session", "session:flag-rex", "--pane", "block:flag-pane"],
    env,
  );
  assert.equal(refresh.status, 0, refresh.stderr);
  const refreshed = JSON.parse(refresh.stdout);
  assert.equal(refreshed.action, "refresh");
  assert.equal(refreshed.owner.rex_session, "session:flag-rex");
  assert.equal(refreshed.owner.pane, "block:flag-pane");
  // Omitted --purpose preserved on refresh.
  assert.equal(refreshed.owner.purpose, "Run factory");
});

test("claim defaults missing optional metadata to null and refresh preserves omitted fields", async (t) => {
  const f = await fixture(t);
  const first = f.run(["claim", f.file, "--session", UUID_A]);
  assert.equal(first.status, 0, first.stderr);
  const r1 = JSON.parse(first.stdout);
  assert.deepEqual(
    { rex_session: r1.owner.rex_session, pane: r1.owner.pane, purpose: r1.owner.purpose },
    { rex_session: null, pane: null, purpose: null },
  );

  const second = f.run(["claim", f.file, "--session", UUID_A, "--rex-session", "session:1", "--pane", "block:1", "--purpose", "P"]);
  assert.equal(second.status, 0, second.stderr);
  const r2 = JSON.parse(second.stdout);
  await new Promise((r) => setTimeout(r, 10));

  // Refresh without optional flags or env preserves metadata and refreshes claimed_at.
  const third = f.run(["claim", f.file, "--session", UUID_A]);
  assert.equal(third.status, 0, third.stderr);
  const r3 = JSON.parse(third.stdout);
  assert.equal(r3.action, "refresh");
  assert.equal(r3.owner.rex_session, "session:1");
  assert.equal(r3.owner.pane, "block:1");
  assert.equal(r3.owner.purpose, "P");
  assert.ok(Date.parse(r3.owner.claimed_at) >= Date.parse(r2.owner.claimed_at));
});

test("dry-run checks inputs and ownership without creating or modifying files", async (t) => {
  const f = await fixture(t);

  // Dry-run claim on free lock creates nothing.
  const dryClaim = f.run(["claim", f.file, "--session", UUID_A, "--purpose", "Test", "--dry-run"]);
  assert.equal(dryClaim.status, 0, dryClaim.stderr);
  const dc = JSON.parse(dryClaim.stdout);
  assert.equal(dc.action, "claim");
  assert.equal(dc.dry_run, true);
  assert.equal(dc.changed, false);
  await assert.rejects(stat(f.lock), { code: "ENOENT" });
  await assert.rejects(stat(f.guard), { code: "ENOENT" });

  // Dry-run release on free lock succeeds without creating anything.
  const dryFreeRel = f.run(["release", f.file, "--session", UUID_A, "--dry-run"]);
  assert.equal(dryFreeRel.status, 0, dryFreeRel.stderr);
  assert.equal(JSON.parse(dryFreeRel.stdout).released, false);
  await assert.rejects(stat(f.guard), { code: "ENOENT" });

  // Real claim, then dry-run refresh (same session) and dry-run conflict (foreign session).
  assert.equal(f.run(["claim", f.file, "--session", UUID_A]).status, 0);
  const before = await readFile(join(f.lock, "owner.json"), "utf8");

  const dryRefresh = f.run(["claim", f.file, "--session", UUID_A, "--purpose", "New", "--dry-run"]);
  assert.equal(dryRefresh.status, 0, dryRefresh.stderr);
  assert.equal(JSON.parse(dryRefresh.stdout).action, "refresh");
  assert.equal(JSON.parse(dryRefresh.stdout).changed, false);
  assert.equal(await readFile(join(f.lock, "owner.json"), "utf8"), before);

  assert.equal(f.run(["claim", f.file, "--session", UUID_B, "--dry-run"]).status, 1);
  assert.equal(f.run(["release", f.file, "--session", UUID_B, "--dry-run"]).status, 1);

  const dryRel = f.run(["release", f.file, "--session", UUID_A, "--dry-run"]);
  assert.equal(dryRel.status, 0, dryRel.stderr);
  assert.equal(JSON.parse(dryRel.stdout).dry_run, true);
  assert.equal(JSON.parse(dryRel.stdout).changed, false);
  assert.ok((await stat(f.lock)).isDirectory());
});

test("release removes own lock and repeated release is idempotent", async (t) => {
  const f = await fixture(t);

  // Idempotent when no lock exists.
  const freeRel = f.run(["release", f.file, "--session", UUID_A]);
  assert.equal(freeRel.status, 0, freeRel.stderr);
  assert.deepEqual(JSON.parse(freeRel.stdout), {
    action: "release",
    dry_run: false,
    changed: false,
    released: false,
    lock: JSON.parse(freeRel.stdout).lock,
  });

  // Claim then release.
  assert.equal(f.run(["claim", f.file, "--session", UUID_A]).status, 0);
  const rel = f.run(["release", f.file, "--session", UUID_A]);
  assert.equal(rel.status, 0, rel.stderr);
  const rr = JSON.parse(rel.stdout);
  assert.equal(rr.changed, true);
  assert.equal(rr.released, true);
  await assert.rejects(stat(f.lock), { code: "ENOENT" });

  // Second release is idempotent.
  const again = f.run(["release", f.file, "--session", UUID_A]);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(JSON.parse(again.stdout).released, false);
});

test("concurrent claims allow exactly one winner", async (t) => {
  const f = await fixture(t);
  const [a, b] = await Promise.all([
    f.runAsync(["claim", f.file, "--session", UUID_A]),
    f.runAsync(["claim", f.file, "--session", UUID_B]),
  ]);
  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [0, 1], `a=${a.status}:${a.stderr} b=${b.status}:${b.stderr}`);
  const winner = a.status === 0 ? UUID_A : UUID_B;
  const saved = JSON.parse(await readFile(join(f.lock, "owner.json"), "utf8"));
  assert.equal(saved.copilot_session, winner);
});

test("interleaved release and claim cannot delete a replacement claim", async (t) => {
  const f = await fixture(t);
  assert.equal(f.run(["claim", f.file, "--session", UUID_A]).status, 0);
  // Race A releasing while B tries to claim: either B sees A and fails (lock ends free),
  // or A releases first and B claims (lock ends owned by B). A must never delete B's claim.
  const [relA, claimB] = await Promise.all([
    f.runAsync(["release", f.file, "--session", UUID_A]),
    f.runAsync(["claim", f.file, "--session", UUID_B]),
  ]);
  assert.equal(relA.status, 0, relA.stderr);
  if (claimB.status === 0) {
    const saved = JSON.parse(await readFile(join(f.lock, "owner.json"), "utf8"));
    assert.equal(saved.copilot_session, UUID_B);
  } else {
    assert.equal(claimB.status, 1);
    await assert.rejects(stat(f.lock), { code: "ENOENT" });
  }
});

test("stale mutation guard fails closed with its path and is never stolen", async (t) => {
  const f = await fixture(t);
  await mkdir(f.guard, { mode: 0o700 });
  const out = f.run(["claim", f.file, "--session", UUID_A]);
  assert.equal(out.status, 1);
  assert.match(out.stderr, /\.lock\.op\.lock/);
  // Guard must still exist (never stolen).
  assert.ok((await stat(f.guard)).isDirectory());
  await assert.rejects(stat(f.lock), { code: "ENOENT" });
});

test("protects foreign, incomplete, malformed, non-directory, and unexpected-entry locks", async (t) => {
  const f = await fixture(t);

  // 1. Foreign lock.
  assert.equal(f.run(["claim", f.file, "--session", UUID_A]).status, 0);
  const foreignClaim = f.run(["claim", f.file, "--session", UUID_B]);
  assert.equal(foreignClaim.status, 1);
  assert.match(foreignClaim.stderr, new RegExp(UUID_A));
  assert.equal(f.run(["release", f.file, "--session", UUID_B]).status, 1);

  // 2. Unexpected entry inside lock prevents release without deleting owner.json.
  await writeFile(join(f.lock, "stray.txt"), "keep me");
  const badRel = f.run(["release", f.file, "--session", UUID_A]);
  assert.equal(badRel.status, 1);
  assert.match(badRel.stderr, /stray\.txt/);
  assert.ok((await stat(join(f.lock, "owner.json"))).isFile());
  await rm(join(f.lock, "stray.txt"));
  assert.equal(f.run(["release", f.file, "--session", UUID_A]).status, 0);

  // 3. Empty (incomplete) lock directory.
  await mkdir(f.lock, { mode: 0o700 });
  assert.equal(f.run(["claim", f.file, "--session", UUID_A]).status, 1);
  assert.equal(f.run(["release", f.file, "--session", UUID_A]).status, 1);
  const emptyStatus = JSON.parse(f.run(["status", f.file], { COPILOT_AGENT_SESSION_ID: UUID_A }).stdout);
  assert.deepEqual(emptyStatus, { claimed: true, owner: null, hooks_active: false });

  // 4. Malformed owner.json.
  await writeFile(join(f.lock, "owner.json"), "{broken");
  assert.equal(f.run(["claim", f.file, "--session", UUID_A]).status, 1);
  assert.equal(f.run(["release", f.file, "--session", UUID_A]).status, 1);
  const badJsonStatus = JSON.parse(f.run(["status", f.file], { COPILOT_AGENT_SESSION_ID: UUID_A }).stdout);
  assert.deepEqual(badJsonStatus, { claimed: true, owner: null, hooks_active: false });

  // 5. owner.json missing copilot_session.
  await writeFile(join(f.lock, "owner.json"), JSON.stringify({ rex_session: "session:x" }));
  assert.equal(f.run(["claim", f.file, "--session", UUID_A]).status, 1);
  assert.equal(f.run(["release", f.file, "--session", UUID_A]).status, 1);

  // 6. Non-directory at lock path.
  await rm(f.lock, { recursive: true, force: true });
  await writeFile(f.lock, "not a dir");
  assert.equal(f.run(["claim", f.file, "--session", UUID_A]).status, 1);
  assert.equal(f.run(["release", f.file, "--session", UUID_A]).status, 1);
  assert.equal(f.run(["status", f.file]).status, 1);
});

test("supports legacy owner text file for status, refresh, and release without inventing fields", async (t) => {
  const f = await fixture(t);
  await mkdir(f.lock, { mode: 0o700 });
  await writeFile(join(f.lock, "owner"), `session ${UUID_A} pane block:legacy-1\n`);

  const st = f.run(["status", f.file], { COPILOT_AGENT_SESSION_ID: UUID_A });
  assert.equal(st.status, 0, st.stderr);
  assert.deepEqual(JSON.parse(st.stdout), {
    claimed: true,
    owner: {
      copilot_session: UUID_A,
      rex_session: null,
      pane: "block:legacy-1",
      claimed_at: null,
      purpose: null,
    },
    hooks_active: true,
  });

  // Foreign session cannot claim or release legacy lock.
  assert.equal(f.run(["claim", f.file, "--session", UUID_B]).status, 1);
  assert.equal(f.run(["release", f.file, "--session", UUID_B]).status, 1);

  // Same session refresh upgrades to owner.json, preserves pane, leaves rex_session/purpose null, removes legacy owner.
  const ref = f.run(["claim", f.file, "--session", UUID_A]);
  assert.equal(ref.status, 0, ref.stderr);
  const rr = JSON.parse(ref.stdout);
  assert.equal(rr.action, "refresh");
  assert.equal(rr.owner.pane, "block:legacy-1");
  assert.equal(rr.owner.rex_session, null);
  assert.equal(rr.owner.purpose, null);
  await assert.rejects(stat(join(f.lock, "owner")), { code: "ENOENT" });

  // Release also cleans up a legacy-only lock.
  assert.equal(f.run(["release", f.file, "--session", UUID_A]).status, 0);
  await mkdir(f.lock, { mode: 0o700 });
  await writeFile(join(f.lock, "owner"), `session ${UUID_A} pane block:legacy-2\n`);
  const rel = f.run(["release", f.file, "--session", UUID_A]);
  assert.equal(rel.status, 0, rel.stderr);
  await assert.rejects(stat(f.lock), { code: "ENOENT" });
});

test("status reports hooks_active accurately with overrides and symlinked parent directory", async (t) => {
  const f = await fixture(t);
  const linkDir = join(f.dir, "alias");
  const realDir = join(f.dir, "real");
  await mkdir(realDir, { mode: 0o700 });
  await symlink(realDir, linkDir);
  const realFile = join(realDir, "owner.repo-factory.json");
  const aliasFile = join(linkDir, "owner.repo-factory.json");

  // No lock: hooks_active is false unless FACTORY_COORDINATOR=1.
  assert.deepEqual(JSON.parse(f.run(["status", aliasFile]).stdout), { claimed: false, owner: null, hooks_active: false });
  assert.deepEqual(
    JSON.parse(f.run(["status", aliasFile], { FACTORY_COORDINATOR: "1" }).stdout),
    { claimed: false, owner: null, hooks_active: true },
  );

  // Claim via alias path; status via real path sees it.
  assert.equal(f.run(["claim", aliasFile, "--session", UUID_A]).status, 0);

  // No caller session -> hooks_active is false (never inferred from hooksInactive).
  assert.equal(JSON.parse(f.run(["status", realFile]).stdout).hooks_active, false);
  // Matching caller session -> true.
  assert.equal(JSON.parse(f.run(["status", realFile], { COPILOT_AGENT_SESSION_ID: UUID_A }).stdout).hooks_active, true);
  // Different caller session -> false.
  assert.equal(JSON.parse(f.run(["status", realFile], { COPILOT_AGENT_SESSION_ID: UUID_B }).stdout).hooks_active, false);
  // Explicit overrides win.
  assert.equal(
    JSON.parse(f.run(["status", realFile], { COPILOT_AGENT_SESSION_ID: UUID_A, FACTORY_COORDINATOR: "0" }).stdout).hooks_active,
    false,
  );
  assert.equal(
    JSON.parse(f.run(["status", realFile], { COPILOT_AGENT_SESSION_ID: UUID_B, FACTORY_COORDINATOR: "1" }).stdout).hooks_active,
    true,
  );
});

test("supports -- before file path", async (t) => {
  const f = await fixture(t);
  const out = f.run(["claim", "--session", UUID_A, "--", f.file]);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(JSON.parse(out.stdout).action, "claim");
});
