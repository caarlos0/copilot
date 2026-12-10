import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { bundleOutput, bundles, generatedBanner } from "./bundles.ts";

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

function shippedSkillPaths(): string[] {
  const paths: string[] = [];
  for (const plugin of pluginNames()) {
    const skillsDir = join(pluginsDir, plugin, "skills");
    if (!existsSync(skillsDir)) continue;
    for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
      if (entry.isDirectory() && existsSync(join(skillsDir, entry.name, "SKILL.md"))) {
        paths.push(`plugins/${plugin}/skills/${entry.name}/SKILL.md`);
      }
    }
  }
  return paths.sort();
}

function collectUniqueSkillNames(skillPaths: readonly string[]): Set<string> {
  const seen = new Map<string, string>();
  for (const skillPath of skillPaths) {
    const name = basename(dirname(skillPath));
    const existing = seen.get(name);
    assert.equal(
      existing,
      undefined,
      `duplicate skill name "${name}": ${existing} and ${skillPath}`,
    );
    seen.set(name, skillPath);
  }
  return new Set(seen.keys());
}

function shippedSkillNames(): Set<string> {
  return collectUniqueSkillNames(shippedSkillPaths());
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

function extractFrontmatter(filePath: string, markdown: string): string {
  const match = markdown.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  assert.ok(match, `${filePath} is missing valid YAML frontmatter`);
  return match[1];
}

function parseYamlStringValue(lines: readonly string[], startIndex: number, rawValue: string, field: string, filePath: string): { value: string; nextIndex: number } {
  const trimmed = rawValue.trim();

  if (/^[|>](?:[+-]|[1-9]|[+-][1-9]|[1-9][+-])?(?:\s+#.*)?$/.test(trimmed)) {
    const blockLines: string[] = [];
    let i = startIndex + 1;
    while (i < lines.length) {
      const line = lines[i];
      if (/^[ \t]*$/.test(line)) {
        blockLines.push("");
        i++;
        continue;
      }
      if (!/^[ \t]+/.test(line)) break;
      blockLines.push(line);
      i++;
    }
    const nonBlank = blockLines.filter((line) => line.length > 0);
    const minIndent = nonBlank.reduce((min, line) => {
      const indent = line.match(/^[ \t]+/)?.[0].length ?? 0;
      return Math.min(min, indent);
    }, Infinity);
    const content = blockLines
      .map((line) => (line.length === 0 ? "" : line.slice(minIndent)))
      .join("\n")
      .trim();
    assert.ok(content.length > 0, `${filePath} frontmatter "${field}" must be a non-empty string`);
    return { value: content, nextIndex: i };
  }

  if (trimmed.startsWith("'")) {
    const quoted = trimmed.match(/^'((?:[^']|'')*)'(?:\s+#.*)?$/);
    assert.ok(quoted, `${filePath} frontmatter "${field}" has invalid single-quoted string`);
    const value = quoted[1].replaceAll("''", "'");
    assert.ok(value.trim().length > 0, `${filePath} frontmatter "${field}" must be a non-empty string`);
    return { value, nextIndex: startIndex + 1 };
  }

  if (trimmed.startsWith('"')) {
    const quoted = trimmed.match(/^"((?:[^"\\]|\\.)*)"(?:\s+#.*)?$/);
    assert.ok(quoted, `${filePath} frontmatter "${field}" has invalid double-quoted string`);
    const value = quoted[1].replace(/\\(.)/g, "$1");
    assert.ok(value.trim().length > 0, `${filePath} frontmatter "${field}" must be a non-empty string`);
    return { value, nextIndex: startIndex + 1 };
  }

  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    assert.fail(`${filePath} frontmatter "${field}" must be a string`);
  }

  const withoutComment = trimmed.replace(/\s+#.*$/, "").trim();
  if (!withoutComment) {
    let i = startIndex + 1;
    const continuation: string[] = [];
    while (i < lines.length) {
      const line = lines[i];
      if (/^[ \t]*(?:#.*)?$/.test(line)) {
        i++;
        continue;
      }
      if (!/^[ \t]+/.test(line)) break;
      const body = line.trim();
      assert.ok(
        !body.startsWith("-") && !/^[A-Za-z0-9_-]+[ \t]*:(?:\s|$)/.test(body),
        `${filePath} frontmatter "${field}" must be a non-empty string`,
      );
      continuation.push(body.replace(/\s+#.*$/, "").trim());
      i++;
    }
    const value = continuation.join(" ").trim();
    assert.ok(value.length > 0, `${filePath} frontmatter "${field}" must be a non-empty string`);
    return { value, nextIndex: i };
  }

  assert.ok(
    !/^(?:null|~)$/i.test(withoutComment),
    `${filePath} frontmatter "${field}" must be a non-empty string`,
  );

  let i = startIndex + 1;
  const parts = [withoutComment];
  while (i < lines.length) {
    const line = lines[i];
    if (/^[ \t]*$/.test(line)) break;
    if (!/^[ \t]+/.test(line)) break;
    const body = line.trim().replace(/\s+#.*$/, "").trim();
    if (body) parts.push(body);
    i++;
  }
  return { value: parts.join(" ").trim(), nextIndex: i };
}

function parseFrontmatterRequiredString(frontmatter: string, field: string, filePath: string): string {
  const lines = frontmatter.split(/\r?\n/);
  const matches: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const keyMatch = lines[i].match(/^([A-Za-z0-9_-]+)[ \t]*:(.*)$/);
    if (!keyMatch || keyMatch[1] !== field) continue;
    const parsed = parseYamlStringValue(lines, i, keyMatch[2], field, filePath);
    matches.push(parsed.value);
    i = parsed.nextIndex - 1;
  }
  assert.ok(matches.length > 0, `${filePath} is missing frontmatter "${field}"`);
  assert.equal(matches.length, 1, `${filePath} has duplicate frontmatter "${field}"`);
  return matches[0];
}

function validateMarkdownFrontmatter(filePath: string, markdown: string, expectedName: string) {
  const frontmatter = extractFrontmatter(filePath, markdown);
  const name = parseFrontmatterRequiredString(frontmatter, "name", filePath);
  assert.equal(name, expectedName, `${filePath} frontmatter name "${name}" must match "${expectedName}"`);
  parseFrontmatterRequiredString(frontmatter, "description", filePath);
}

function parseTaskfileTaskNames(taskfileYaml: string): Set<string> {
  const lines = taskfileYaml.split(/\r?\n/);
  const tasksIndex = lines.findIndex((line) => /^tasks:[ \t]*(?:#.*)?$/.test(line));
  assert.notEqual(tasksIndex, -1, "Taskfile.yml is missing top-level tasks: mapping");

  const tasks = new Set<string>();
  let taskIndent: number | undefined;
  for (let i = tasksIndex + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^[ \t]*(?:#.*)?$/.test(line)) continue;
    const indentMatch = line.match(/^([ \t]+)/);
    if (!indentMatch) break;
    const indent = indentMatch[1].length;
    if (taskIndent === undefined) {
      taskIndent = indent;
    }
    if (indent !== taskIndent) continue;
    const trimmed = line.slice(indent);
    const keyMatch =
      trimmed.match(/^'([^']+)'[ \t]*:(?:\s|$)/) ??
      trimmed.match(/^"([^"]+)"[ \t]*:(?:\s|$)/) ??
      trimmed.match(/^([A-Za-z0-9_.:-]+)[ \t]*:(?:\s|$)/);
    if (keyMatch) tasks.add(keyMatch[1]);
  }
  return tasks;
}

function validateTaskfileReleaseTargets(taskfileYaml: string, plugins: readonly string[]) {
  const tasks = parseTaskfileTaskNames(taskfileYaml);
  for (const plugin of plugins) {
    const target = `release:${plugin}`;
    assert.ok(
      tasks.has(target),
      `Taskfile.yml is missing required task "${target}" for plugin "${plugin}"`,
    );
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function validatePluginReadmeCoverage(
  readmePath: string,
  readmeText: string,
  identifiers: readonly string[],
) {
  for (const identifier of identifiers) {
    const re = new RegExp(`(?:^|[^A-Za-z0-9_-])${escapeRegExp(identifier)}(?:$|[^A-Za-z0-9_-])`);
    assert.ok(
      re.test(readmeText),
      `${readmePath} is missing identifier "${identifier}"`,
    );
  }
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
  const fm = extractFrontmatter(agentPath, markdown);
  const allowedExternal = externalAllowed[agentPath];
  for (const skill of parseFrontmatterSkills(fm)) {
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
  const expectedBundles = bundles.map((bundle) => bundleOutput(bundle.entry)).sort();
  assert.ok(expectedBundles.length > 0, "scripts/bundles.ts must declare bundle entries");

  const actualBundles = walk(pluginsDir, (rel) => rel.endsWith(".mjs"), repoRoot);
  assert.deepEqual(actualBundles, expectedBundles, "unexpected or missing .mjs bundle under plugins/");

  for (const rel of actualBundles) {
    const firstLine = readFileSync(join(repoRoot, rel), "utf8").split("\n", 1)[0];
    assert.equal(firstLine, generatedBanner, `${rel} missing generated banner`);
  }

  const gitattributes = readFileSync(join(repoRoot, ".gitattributes"), "utf8");
  const bundledPlugins = Array.from(new Set(bundles.map((bundle) => bundle.plugin))).sort();
  for (const plugin of bundledPlugins) {
    assert.match(
      gitattributes,
      new RegExp(`^${plugin}/\\*\\*/\\*\\.mjs\\s+linguist-generated=true$`, "m"),
    );
  }
});

test("TypeScript plugins: no process.argv[1] guards, no cross-plugin imports, no unused dependencies", () => {
  const importRe = /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;
  const tsPlugins = pluginNames().filter((name) => existsSync(join(pluginsDir, name, "package.json")));
  assert.ok(tsPlugins.length > 0, "expected at least one TypeScript plugin");

  for (const plugin of tsPlugins) {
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

test("browser bundles have no node: imports", () => {
  const browserBundles = bundles.filter((bundle) => bundle.browserSafe);
  assert.ok(browserBundles.length > 0, "scripts/bundles.ts must declare browserSafe bundles");

  for (const bundle of browserBundles) {
    const rel = bundleOutput(bundle.entry);
    const text = readFileSync(join(repoRoot, rel), "utf8");
    assert.doesNotMatch(text, /\b(?:from|import|require\()\s*["']node:/, `${rel} must not import node: built-ins`);
  }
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

test("Taskfile.yml defines release:<name> for every plugin", () => {
  const taskfile = readFileSync(join(repoRoot, "Taskfile.yml"), "utf8");
  validateTaskfileReleaseTargets(taskfile, pluginNames());
});

test("Taskfile release validation ignores comments, command text, and unrelated keys", () => {
  const valid = `version: "3"\n\ntasks:\n  release:alpha:\n    cmds:\n      - task: release\n  "release:beta":\n    cmds:\n      - task: release\n`;
  validateTaskfileReleaseTargets(valid, ["alpha", "beta"]);

  const commentedAndNested = `version: "3"\n\ntasks:\n  # release:alpha:\n  other:\n    cmds:\n      - echo release:alpha:\n  release:alpha-extra:\n    cmds:\n      - true\n\nvars:\n  release:alpha: ignored\n`;
  assert.throws(
    () => validateTaskfileReleaseTargets(commentedAndNested, ["alpha"]),
    /missing required task "release:alpha" for plugin "alpha"/,
  );
});

test("shipped skills and agents have valid frontmatter and unique skill names", () => {
  const skillPaths = shippedSkillPaths();
  assert.ok(skillPaths.length > 0);
  collectUniqueSkillNames(skillPaths);

  for (const skillPath of skillPaths) {
    const expectedName = basename(dirname(skillPath));
    const text = readFileSync(join(repoRoot, skillPath), "utf8");
    validateMarkdownFrontmatter(skillPath, text, expectedName);
  }

  const agents = walk(pluginsDir, (rel) => rel.endsWith(".agent.md"));
  assert.ok(agents.length > 0);
  for (const rel of agents) {
    const agentPath = `plugins/${rel}`;
    const expectedName = basename(rel, ".agent.md");
    const text = readFileSync(join(pluginsDir, rel), "utf8");
    validateMarkdownFrontmatter(agentPath, text, expectedName);
  }
});

test("frontmatter and unique skill name validation rejects malformed metadata and collisions", () => {
  validateMarkdownFrontmatter(
    "plugins/coding/skills/demo/SKILL.md",
    "---\nname: 'demo'\ndescription: >\n  Folded summary\n  across lines.\n---\nBody\n",
    "demo",
  );
  validateMarkdownFrontmatter(
    "plugins/coding/skills/demo/SKILL.md",
    "---\nname: \"demo\"\ndescription: |\n  Literal summary.\n---\nBody\n",
    "demo",
  );

  assert.throws(
    () =>
      validateMarkdownFrontmatter(
        "plugins/coding/skills/demo/SKILL.md",
        "# Title\n---\nname: demo\ndescription: In body only\n---\n",
        "demo",
      ),
    /missing valid YAML frontmatter/,
  );
  assert.throws(
    () =>
      validateMarkdownFrontmatter(
        "plugins/coding/skills/demo/SKILL.md",
        "---\nname: demo\ndescription: Unclosed\n",
        "demo",
      ),
    /missing valid YAML frontmatter/,
  );
  assert.throws(
    () =>
      validateMarkdownFrontmatter(
        "plugins/coding/skills/demo/SKILL.md",
        "---\nname: other\ndescription: Wrong name\n---\n",
        "demo",
      ),
    /must match "demo"/,
  );
  assert.throws(
    () =>
      validateMarkdownFrontmatter(
        "plugins/coding/skills/demo/SKILL.md",
        "---\nname: demo\nname: demo\ndescription: Duplicate name\n---\n",
        "demo",
      ),
    /duplicate frontmatter "name"/,
  );
  assert.throws(
    () =>
      validateMarkdownFrontmatter(
        "plugins/coding/skills/demo/SKILL.md",
        "---\nname: demo\ndescription: \"\"\n---\n",
        "demo",
      ),
    /must be a non-empty string/,
  );
  assert.throws(
    () =>
      collectUniqueSkillNames([
        "plugins/coding/skills/review/SKILL.md",
        "plugins/security/skills/review/SKILL.md",
      ]),
    /duplicate skill name "review": plugins\/coding\/skills\/review\/SKILL\.md and plugins\/security\/skills\/review\/SKILL\.md/,
  );
});

test("plugin README.md documents every shipped agent and skill as a complete identifier", () => {
  for (const plugin of pluginNames()) {
    const dir = join(pluginsDir, plugin);
    const readmePath = `plugins/${plugin}/README.md`;
    const readmeText = readFileSync(join(dir, "README.md"), "utf8");
    const identifiers: string[] = [];

    const agentsDir = join(dir, "agents");
    if (existsSync(agentsDir)) {
      for (const file of readdirSync(agentsDir).sort()) {
        if (file.endsWith(".agent.md")) {
          identifiers.push(basename(file, ".agent.md"));
        }
      }
    }

    const skillsDir = join(dir, "skills");
    if (existsSync(skillsDir)) {
      for (const entry of readdirSync(skillsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.isDirectory()) {
          identifiers.push(entry.name);
        }
      }
    }

    validatePluginReadmeCoverage(readmePath, readmeText, identifiers);
  }
});

test("plugin README coverage accepts qualified names and rejects partial substrings", () => {
  validatePluginReadmeCoverage(
    "plugins/factory/README.md",
    "Start with `copilot --agent factory:general` and preload `lifecycle`.",
    ["general", "lifecycle"],
  );

  assert.throws(
    () =>
      validatePluginReadmeCoverage(
        "plugins/coding/README.md",
        "Use the reviewer agent or code-review workflow.",
        ["review"],
      ),
    /plugins\/coding\/README\.md is missing identifier "review"/,
  );
});
