import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test, type TestContext } from "node:test";

const example = readFileSync(join(import.meta.dirname, "factory.example.json"), "utf8");
const factoryFile = "owner.repo-factory.json";

async function home(t: TestContext, ...dirs: string[]) {
  const directory = await mkdtemp(join(tmpdir(), "factory-state-dir-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const dir of dirs) await mkdir(join(directory, ".local/state", dir), { recursive: true });
  return directory;
}

const state = (directory: string, dir: string) => join(directory, ".local/state", dir);
const stateDir = () => import("./state-dir.ts");

test("stateDirectories lists the existing directories, new first, defaulting to the new one", async (t) => {
  const cases = [
    { existing: [], listed: ["copilot-factory"] },
    { existing: ["copilot-coordinator"], listed: ["copilot-coordinator"] },
    { existing: ["copilot-coordinator", "copilot-factory"], listed: ["copilot-factory", "copilot-coordinator"] },
  ];
  for (const { existing, listed } of cases) {
    const directory = await home(t, ...existing);
    assert.deepEqual((await stateDir()).stateDirectories(directory), listed.map((dir) => state(directory, dir)));
  }
});

test("a file only in the legacy directory resolves there", async (t) => {
  const directory = await home(t, "copilot-coordinator", "copilot-factory");
  await writeFile(join(state(directory, "copilot-coordinator"), factoryFile), example);
  assert.equal((await stateDir()).stateFile(factoryFile, directory), join(state(directory, "copilot-coordinator"), factoryFile));
});

test("the new directory wins for a file in both", async (t) => {
  const directory = await home(t, "copilot-coordinator", "copilot-factory");
  for (const dir of ["copilot-coordinator", "copilot-factory"]) {
    await writeFile(join(state(directory, dir), factoryFile), example);
  }
  assert.equal((await stateDir()).stateFile(factoryFile, directory), join(state(directory, "copilot-factory"), factoryFile));
});

test("a new file belongs in the new directory", async (t) => {
  const directory = await home(t, "copilot-coordinator");
  assert.equal((await stateDir()).stateFile(factoryFile, directory), join(state(directory, "copilot-factory"), factoryFile));
});

async function dashboard(t: TestContext, directory: string) {
  const child = spawn(process.execPath, [join(import.meta.dirname, "factory.mjs"), "serve", "--port", "0"], {
    env: { ...process.env, HOME: directory },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const closed = new Promise((resolve) => child.once("close", resolve));
  t.after(async () => {
    child.kill();
    await closed;
  });
  return new Promise<string>((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      const match = stdout.match(/http:\/\/127\.0\.0\.1:\d+\//);
      if (match) resolve(match[0]);
    });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("close", (code) => reject(new Error(`Server exited ${code}: ${stderr}`)));
  });
}

const withProject = (project: string) => JSON.stringify({ ...JSON.parse(example), project });

test("the dashboard lists the factories of both directories, the new one winning a clash", async (t) => {
  const directory = await home(t, "copilot-coordinator", "copilot-factory");
  const legacy = state(directory, "copilot-coordinator");
  const current = state(directory, "copilot-factory");
  await writeFile(join(legacy, "legacy.repo-factory.json"), withProject("legacy/repo"));
  await writeFile(join(legacy, factoryFile), withProject("legacy/clash"));
  await writeFile(join(current, factoryFile), withProject("new/clash"));
  await writeFile(join(current, "new.repo-factory.json"), withProject("new/repo"));
  const url = await dashboard(t, directory);
  const listing = await (await fetch(new URL("/api/factories", url))).json();
  assert.deepEqual(listing.factories.map((item: { file: string }) => item.file).sort(),
    ["legacy.repo-factory.json", "new.repo-factory.json", factoryFile]);
  assert.equal(listing.factories.find((item: { file: string }) => item.file === factoryFile).project, "new/clash");
  assert.equal(listing.errors.length, 0);
  const served = await (await fetch(new URL(`/api/factory?file=${factoryFile}`, url))).json();
  assert.equal(served.project, "new/clash");
});

test("the dashboard serves and writes a factory that lives in the legacy directory", async (t) => {
  const directory = await home(t, "copilot-coordinator", "copilot-factory");
  const file = join(state(directory, "copilot-coordinator"), factoryFile);
  await writeFile(file, example);
  await writeFile(join(state(directory, "copilot-coordinator"), "owner.repo-issue-9-implementation-brief.md"), "# The brief\n");
  const url = await dashboard(t, directory);
  const served = await fetch(new URL(`/api/factory?file=${factoryFile}`, url));
  assert.equal(served.status, 200);
  assert.equal((await served.json()).project, "owner/repo");
  const artifact = await fetch(new URL("/api/artifact?file=" + factoryFile + "&name=owner.repo-issue-9-implementation-brief.md", url));
  assert.equal(await artifact.text(), "# The brief\n");
  const moved = await fetch(new URL(`/api/move?file=${factoryFile}`, url), {
    method: "POST",
    headers: { Origin: new URL(url).origin, "Content-Type": "application/json" },
    body: JSON.stringify({ task: "issue-5", state: "initial", comment: "This is now unblocked.", revision: 0 }),
  });
  assert.equal(moved.status, 200);
  const written = JSON.parse(await readFile(file, "utf8"));
  assert.equal(written.tasks.find((task: { id: string }) => task.id === "issue-5").state, "initial");
  await assert.rejects(readFile(join(state(directory, "copilot-factory"), factoryFile)), { code: "ENOENT" });
});

test("the cached factory follows the file when it moves between directories", async (t) => {
  const directory = await home(t, "copilot-coordinator", "copilot-factory");
  const legacy = join(state(directory, "copilot-coordinator"), factoryFile);
  const current = join(state(directory, "copilot-factory"), factoryFile);
  await writeFile(legacy, withProject("legacy/repo"));
  const url = await dashboard(t, directory);
  const path = `/api/factory?file=${factoryFile}`;
  const first = await fetch(new URL(path, url));
  const tag = first.headers.get("etag")!;
  assert.equal((await first.json()).project, "legacy/repo");
  assert.equal((await fetch(new URL(path, url), { headers: { "If-None-Match": tag } })).status, 304);

  await writeFile(current, withProject("new/repo"));
  const moved = await fetch(new URL(path, url), { headers: { "If-None-Match": tag } });
  assert.equal(moved.status, 200);
  assert.notEqual(moved.headers.get("etag"), tag);
  assert.equal((await moved.json()).project, "new/repo");

  await rm(current);
  const back = await fetch(new URL(path, url));
  assert.equal((await back.json()).project, "legacy/repo");
});

test("the dashboard exits with the checked directories when none exists", async (t) => {
  const directory = await home(t);
  await assert.rejects(dashboard(t, directory), (error: Error) => {
    assert.match(error.message, /exited 1/);
    assert.match(error.message, /No state directory exists/);
    assert.ok(error.message.includes(state(directory, "copilot-factory")));
    assert.ok(error.message.includes(state(directory, "copilot-coordinator")));
    return true;
  });
});

test("the dashboard lists a state directory created after it started", async (t) => {
  const directory = await home(t, "copilot-coordinator");
  await writeFile(join(state(directory, "copilot-coordinator"), "legacy.repo-factory.json"), withProject("legacy/repo"));
  const url = await dashboard(t, directory);
  const list = async () => (await (await fetch(new URL("/api/factories", url))).json()).factories.map((item: { file: string }) => item.file);
  assert.deepEqual(await list(), ["legacy.repo-factory.json"]);

  await mkdir(state(directory, "copilot-factory"), { recursive: true });
  await writeFile(join(state(directory, "copilot-factory"), factoryFile), withProject("new/repo"));
  assert.deepEqual((await list()).sort(), ["legacy.repo-factory.json", factoryFile]);
  const served = await fetch(new URL(`/api/factory?file=${factoryFile}`, url));
  assert.equal((await served.json()).project, "new/repo");
});

test("brief discovery follows dual-root precedence for regular files, dangling links, and disallowed entries", async (t) => {
  const directory = await home(t, "copilot-coordinator", "copilot-factory");
  const legacy = state(directory, "copilot-coordinator");
  const current = state(directory, "copilot-factory");
  const outside = await mkdtemp(join(tmpdir(), "factory-dual-outside-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(join(outside, "secret.md"), "secret\n");

  const data = JSON.parse(example);
  const task9 = data.tasks.find((item: { id: string }) => item.id === "issue-9");
  task9.workers = {
    investigation: { status: "closed", mode: "one-shot", brief: "both-roots.md", result: "owner.repo-issue-9-investigation-result.json" },
    implementation: { status: "closed", brief: "dangling-first.md", result: "owner.repo-issue-9-implementation-result.json" },
    review: { status: "closed", brief: "disallowed-link.md", result: "owner.repo-issue-9-review-result.json" },
  };
  const task3 = data.tasks.find((item: { id: string }) => item.id === "issue-3");
  task3.workers = {
    implementation: { status: "closed", brief: "disallowed-dir.md", result: "owner.repo-issue-3-implementation-result.json" },
  };
  await writeFile(join(current, factoryFile), JSON.stringify(data));

  // Same name in both roots -> current wins.
  await writeFile(join(legacy, "both-roots.md"), "legacy copy\n");
  await writeFile(join(current, "both-roots.md"), "current copy\n");

  // Dangling symlink in current + regular file in legacy -> legacy wins.
  await symlink(join(current, "missing-target.md"), join(current, "dangling-first.md"));
  await writeFile(join(legacy, "dangling-first.md"), "legacy fallback\n");

  // External symlink in current + regular file in legacy -> disallowed earlier match blocks legacy.
  await symlink(join(outside, "secret.md"), join(current, "disallowed-link.md"));
  await writeFile(join(legacy, "disallowed-link.md"), "legacy blocked\n");

  // Directory in current + regular file in legacy -> disallowed earlier match blocks legacy.
  await mkdir(join(current, "disallowed-dir.md"));
  await writeFile(join(legacy, "disallowed-dir.md"), "legacy blocked dir\n");

  const url = await dashboard(t, directory);
  const served = await fetch(new URL(`/api/factory?file=${factoryFile}`, url));
  assert.equal(served.status, 200);
  const body = await served.json();
  assert.deepEqual(body.briefs, {
    "issue-9": {
      investigation: "both-roots.md",
      implementation: "dangling-first.md",
    },
  });

  const artifact = (name: string) => fetch(new URL(`/api/artifact?file=${factoryFile}&name=${encodeURIComponent(name)}`, url));
  assert.equal(await (await artifact("both-roots.md")).text(), "current copy\n");
  assert.equal(await (await artifact("dangling-first.md")).text(), "legacy fallback\n");
  assert.equal((await artifact("disallowed-link.md")).status, 403);
  assert.equal((await artifact("disallowed-dir.md")).status, 403);
});
