import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { test } from "node:test";

const repoRoot = resolve(import.meta.dirname, "..");
const pluginsDir = join(repoRoot, "plugins");

function walk(dir: string, predicate: (rel: string) => boolean, base = dir): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walk(full, predicate, base));
    } else {
      const rel = relative(base, full).replaceAll("\\", "/");
      if (predicate(rel)) out.push(rel);
    }
  }
  return out.sort();
}

function pluginNames(): string[] {
  return readdirSync(pluginsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

test("marketplace.json matches plugins/*/plugin.json names and versions", () => {
  const marketplace = JSON.parse(
    readFileSync(join(repoRoot, ".github/plugin/marketplace.json"), "utf8"),
  ) as { plugins: Array<{ name: string; source: string; version: string }> };

  const dirs = pluginNames();
  const listed = marketplace.plugins.map((p) => p.name).sort();
  assert.deepEqual(listed, dirs, "marketplace.json plugins must match directories under plugins/");

  for (const entry of marketplace.plugins) {
    assert.equal(entry.source, `./plugins/${entry.name}`);
    const manifestPath = join(pluginsDir, entry.name, "plugin.json");
    assert.ok(existsSync(manifestPath), `missing ${manifestPath}`);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { name: string; version: string };
    assert.equal(manifest.name, entry.name, `${manifestPath} name mismatch`);
    assert.equal(manifest.version, entry.version, `${manifestPath} version out of sync with marketplace.json`);
  }
});

test("plugin layout: root LICENSE only, no root package.json, every plugin has README, valid agents/skills", () => {
  assert.ok(existsSync(join(repoRoot, "LICENSE.md")), "root LICENSE.md must exist");
  assert.ok(!existsSync(join(repoRoot, "package.json")), "repository root must not have package.json");

  for (const name of pluginNames()) {
    const dir = join(pluginsDir, name);
    assert.ok(existsSync(join(dir, "README.md")), `plugins/${name}/README.md is required`);
    assert.ok(!existsSync(join(dir, "LICENSE.md")), `plugins/${name}/LICENSE.md must not be copied`);
    assert.ok(!existsSync(join(dir, "LICENSE")), `plugins/${name}/LICENSE must not be copied`);

    const agentsDir = join(dir, "agents");
    if (existsSync(agentsDir)) {
      for (const file of readdirSync(agentsDir)) {
        assert.ok(file.endsWith(".agent.md"), `plugins/${name}/agents/${file} must end with .agent.md`);
      }
    }

    const skillsDir = join(dir, "skills");
    if (existsSync(skillsDir)) {
      for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        assert.ok(
          existsSync(join(skillsDir, entry.name, "SKILL.md")),
          `plugins/${name}/skills/${entry.name}/SKILL.md is required`,
        );
      }
    }
  }
});

function shippedSkillNames(): Set<string> {
  const names = new Set<string>();
  for (const plugin of pluginNames()) {
    const skillsDir = join(pluginsDir, plugin, "skills");
    if (!existsSync(skillsDir)) continue;
    for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
      if (entry.isDirectory() && existsSync(join(skillsDir, entry.name, "SKILL.md"))) {
        names.add(entry.name);
      }
    }
  }
  return names;
}

const externalCompanionPreloads: Record<string, ReadonlySet<string>> = {
  "plugins/factory/agents/general.agent.md": new Set(["autonomy-dial", "progress-contract"]),
};

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parseFrontmatterSkills(frontmatter: string): string[] {
  const lines = frontmatter.split(/\r?\n/);
  const idx = lines.findIndex((line) => /^skills:\s*(?:#.*)?$|^skills:\s*\[/.test(line));
  if (idx === -1) return [];

  const line = lines[idx];
  const inline = line.match(/^skills:\s*\[(.*)\]\s*(?:#.*)?$/);
  if (inline) {
    const body = inline[1].trim();
    if (!body) return [];
    return body.split(",").map(unquoteYamlScalar).filter(Boolean);
  }

  const items: string[] = [];
  for (let i = idx + 1; i < lines.length; i++) {
    const next = lines[i];
    if (/^\s*(?:#.*)?$/.test(next)) continue;
    const item = next.match(/^[ \t]+-[ \t]+(.+?)(?:\s+#.*)?$/);
    if (!item) break;
    const value = unquoteYamlScalar(item[1]);
    if (value) items.push(value);
  }
  return items;
}

function validateAgentPreloads(
  agentPath: string,
  markdown: string,
  shippedSkills: ReadonlySet<string>,
  externalAllowed: Record<string, ReadonlySet<string>> = externalCompanionPreloads,
) {
  const fm = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  assert.ok(fm, `${agentPath} is missing YAML frontmatter`);
  const allowedExternal = externalAllowed[agentPath];
  for (const skill of parseFrontmatterSkills(fm[1])) {
    assert.ok(!skill.includes(":"), `${agentPath} preloads qualified skill "${skill}"`);
    assert.ok(
      shippedSkills.has(skill) || allowedExternal?.has(skill),
      `${agentPath} preloads unknown skill "${skill}"`,
    );
  }
}

test("agent skills: every preload resolves to a shipped skill or declared external companion", () => {
  const shippedSkills = shippedSkillNames();
  const agents = walk(pluginsDir, (rel) => rel.endsWith(".agent.md"));
  assert.ok(agents.length > 0);
  for (const rel of agents) {
    const agentPath = `plugins/${rel}`;
    const text = readFileSync(join(pluginsDir, rel), "utf8");
    validateAgentPreloads(agentPath, text, shippedSkills);
  }
});

test("agent skills validation rejects typos, inline qualified preloads, and undeclared external preloads", () => {
  const shipped = new Set(["stop-slop", "simplifier", "lifecycle"]);

  validateAgentPreloads(
    "plugins/coding/agents/demo.agent.md",
    "---\nname: demo\nskills: [stop-slop, 'simplifier']\n---\n",
    shipped,
  );
  validateAgentPreloads(
    "plugins/factory/agents/general.agent.md",
    "---\nname: general\nskills:\n  - lifecycle\n  - autonomy-dial\n  - progress-contract\n---\n",
    shipped,
  );

  assert.throws(
    () =>
      validateAgentPreloads(
        "plugins/coding/agents/demo.agent.md",
        "---\nname: demo\nskills:\n  - stop-slpo\n---\n",
        shipped,
      ),
    /plugins\/coding\/agents\/demo\.agent\.md preloads unknown skill "stop-slpo"/,
  );
  assert.throws(
    () =>
      validateAgentPreloads(
        "plugins/coding/agents/demo.agent.md",
        "---\nname: demo\nskills: [coding:stop-slop]\n---\n",
        shipped,
      ),
    /plugins\/coding\/agents\/demo\.agent\.md preloads qualified skill "coding:stop-slop"/,
  );
  assert.throws(
    () =>
      validateAgentPreloads(
        "plugins/coding/agents/demo.agent.md",
        "---\nname: demo\nskills: [autonomy-dial]\n---\n",
        shipped,
      ),
    /plugins\/coding\/agents\/demo\.agent\.md preloads unknown skill "autonomy-dial"/,
  );
});

test("root README.md plugin table matches marketplace plugins", () => {
  const lines = readFileSync(join(repoRoot, "README.md"), "utf8").split(/\r?\n/);
  const start = lines.findIndex((line) => line === "## Plugins");
  assert.notEqual(start, -1, "README.md must have a ## Plugins section");

  const listed: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].startsWith("## ")) break;
    const row = lines[i].match(/^\|\s*\[`([^`]+)`\]\(plugins\/([^)]+)\)\s*\|/);
    if (!row) continue;
    assert.equal(row[1], row[2], `README.md plugin table link mismatch for "${row[1]}"`);
    listed.push(row[1]);
  }

  assert.deepEqual(listed.sort(), pluginNames(), "README.md plugin table must match plugins/ directories");
});

test("only declared generated .mjs bundles exist and .gitattributes marks them generated", () => {
  const buildScript = readFileSync(join(repoRoot, "scripts/build.ts"), "utf8");
  const entriesBlock = buildScript.match(/const pluginEntries[\s\S]*?\n\};/)?.[0];
  assert.ok(entriesBlock, "scripts/build.ts must declare pluginEntries");
  const expectedBundles = Array.from(
    new Set(
      Array.from(entriesBlock.matchAll(/"(plugins\/[^"]+\.ts)"/g), (m) => m[1].replace(/\.ts$/, ".mjs")),
    ),
  ).sort();
  assert.ok(expectedBundles.length > 0, "scripts/build.ts must declare bundle entries");

  const actualBundles = walk(pluginsDir, (rel) => rel.endsWith(".mjs"), repoRoot);
  assert.deepEqual(actualBundles, expectedBundles, "unexpected or missing .mjs bundle under plugins/");

  for (const rel of actualBundles) {
    const firstLine = readFileSync(join(repoRoot, rel), "utf8").split("\n", 1)[0];
    assert.equal(firstLine, "// generated by bun run build; edit the .ts file", `${rel} missing generated banner`);
  }

  const gitattributes = readFileSync(join(repoRoot, ".gitattributes"), "utf8");
  for (const plugin of ["factory", "coordination"]) {
    assert.match(
      gitattributes,
      new RegExp(`^plugins/${plugin}/\\*\\*/\\*\\.mjs\\s+linguist-generated=true$`, "m"),
    );
  }
});

test("TypeScript plugins: no process.argv[1] guards, no cross-plugin imports, no unused dependencies", () => {
  const importRe = /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;

  for (const plugin of ["factory", "coordination"]) {
    const pluginRoot = join(pluginsDir, plugin);
    const tsFiles = walk(pluginRoot, (rel) => rel.endsWith(".ts"));
    const nonTestFiles = tsFiles.filter((rel) => !rel.endsWith(".test.ts"));
    const importedPackages = new Set<string>();

    for (const rel of tsFiles) {
      const full = join(pluginRoot, rel);
      const source = readFileSync(full, "utf8");

      if (!rel.endsWith(".test.ts")) {
        assert.doesNotMatch(source, /process\.argv\[1\]/, `plugins/${plugin}/${rel} must not use process.argv[1]`);
      }

      for (const match of source.matchAll(importRe)) {
        const spec = match[1];
        if (spec.startsWith("./") || spec.startsWith("../")) {
          const target = relative(pluginRoot, resolve(dirname(full), spec));
          assert.ok(
            !target.startsWith("..") && !isAbsolute(target),
            `plugins/${plugin}/${rel} imports "${spec}" outside plugins/${plugin}`,
          );
        } else if (!spec.startsWith("node:") && !rel.endsWith(".test.ts")) {
          const pkg = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];
          importedPackages.add(pkg);
        }
      }
    }

    const pkgJson = JSON.parse(readFileSync(join(pluginRoot, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
    };
    for (const dep of Object.keys(pkgJson.dependencies ?? {})) {
      assert.ok(
        importedPackages.has(dep),
        `plugins/${plugin}/package.json dependency "${dep}" is not imported by any non-test .ts file`,
      );
    }
    assert.ok(nonTestFiles.length > 0);
  }
});

test("browser bundles have no node: imports and board-data.mjs stays under 20 KB", () => {
  const browserBundles = [
    "plugins/coordination/skills/coordinator/board-data.mjs",
    "plugins/factory/skills/lifecycle/dashboard.mjs",
  ];
  for (const rel of browserBundles) {
    const text = readFileSync(join(repoRoot, rel), "utf8");
    assert.doesNotMatch(text, /\b(?:from|import|require\()\s*["']node:/, `${rel} must not import node: built-ins`);
  }

  const boardDataBytes = statSync(join(repoRoot, "plugins/coordination/skills/coordinator/board-data.mjs")).size;
  assert.ok(boardDataBytes < 20 * 1024, `board-data.mjs is ${boardDataBytes} bytes (limit: 20480)`);
});

test("factory hooks keep >=25s timeout and disable session naming on sessionStart", () => {
  const hooksJson = JSON.parse(
    readFileSync(join(pluginsDir, "factory/hooks.json"), "utf8"),
  ) as { hooks: Record<string, Array<{ bash?: string; timeoutSec?: number }>> };

  for (const [event, entries] of Object.entries(hooksJson.hooks)) {
    for (const entry of entries) {
      assert.ok(
        typeof entry.timeoutSec === "number" && entry.timeoutSec >= 25,
        `factory hooks.json ${event} timeoutSec must be >= 25`,
      );
    }
  }

  const sessionStart = hooksJson.hooks.sessionStart ?? [];
  assert.ok(
    sessionStart.some((entry) => entry.bash?.includes("--feature-session-naming=false")),
    "factory sessionStart hook must pass --feature-session-naming=false",
  );
});

test("GitHub Actions workflows pin actions by commit SHA with a version comment", () => {
  const workflowsDir = join(repoRoot, ".github/workflows");
  const files = readdirSync(workflowsDir).filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"));
  assert.ok(files.length > 0);
  for (const file of files) {
    const lines = readFileSync(join(workflowsDir, file), "utf8").split("\n");
    for (const [idx, line] of lines.entries()) {
      const match = line.match(/^\s*-?\s*uses:\s*(.+)$/);
      if (!match) continue;
      const spec = match[1].trim();
      if (spec.startsWith("./")) continue;
      assert.match(
        spec,
        /^[^@\s]+@[0-9a-f]{40}\s+#\s*v\S+$/,
        `.github/workflows/${file}:${idx + 1} must pin action by 40-char SHA with # v... comment: ${spec}`,
      );
    }
  }
});
