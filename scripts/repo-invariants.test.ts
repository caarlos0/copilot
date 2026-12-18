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

function collectSkillPathsByName(skillPaths: readonly string[]): Map<string, string> {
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
  return seen;
}

const companionPreloads: Record<string, {
  shipped: ReadonlyMap<string, string>;
  external: Readonly<Record<string, readonly string[]>>;
}> = {
  "plugins/factory/agents/general.agent.md": {
    shipped: new Map([["stop-slop", "coding"]]),
    external: { "github/lever": ["autonomy-dial", "progress-contract"] },
  },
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

function parseYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("'")) {
    const match = trimmed.match(/^'((?:[^']|'')*)'(?:[ \t]+#.*)?$/);
    if (match) return match[1].replaceAll("''", "'");
  }
  if (trimmed.startsWith('"')) {
    const match = trimmed.match(/^"((?:[^"\\]|\\.)*)"(?:[ \t]+#.*)?$/);
    if (match) return match[1].replace(/\\(.)/g, "$1");
  }
  return trimmed.replace(/[ \t]+#.*$/, "").trim();
}

function parseYamlKeyValue(text: string): { key: string; value: string } | null {
  const match =
    text.match(/^'([^']+)'[ \t]*:(?:[ \t]+(.*)|[ \t]*)$/) ??
    text.match(/^"([^"]+)"[ \t]*:(?:[ \t]+(.*)|[ \t]*)$/) ??
    text.match(/^([A-Za-z0-9_.:-]+)[ \t]*:(?:[ \t]+(.*)|[ \t]*)$/);
  if (!match) return null;
  return { key: match[1], value: match[2] ?? "" };
}

function lineIndent(line: string): number {
  return line.match(/^[ \t]*/)?.[0].length ?? 0;
}

function parseYamlBlockScalar(
  lines: readonly string[],
  startIndex: number,
  minIndent: number,
): { value: string; nextIndex: number } {
  const blockLines: string[] = [];
  let i = startIndex;
  while (i < lines.length) {
    const line = lines[i];
    if (/^[ \t]*$/.test(line)) {
      blockLines.push("");
      i++;
      continue;
    }
    if (lineIndent(line) <= minIndent) break;
    blockLines.push(line);
    i++;
  }
  const nonBlank = blockLines.filter((line) => line.length > 0);
  const stripIndent = nonBlank.reduce((min, line) => Math.min(min, lineIndent(line)), Infinity);
  const value = blockLines
    .map((line) => (line.length === 0 ? "" : line.slice(stripIndent)))
    .join("\n")
    .trim();
  return { value, nextIndex: i };
}

function parseInlineFlowMap(raw: string): Record<string, string> {
  const trimmed = raw.trim().replace(/[ \t]+#.*$/, "").trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return {};
  const body = trimmed.slice(1, -1).trim();
  if (!body) return {};
  const out: Record<string, string> = {};
  for (const part of body.split(",")) {
    const kv = parseYamlKeyValue(part.trim());
    if (kv) out[kv.key] = parseYamlScalar(kv.value);
  }
  return out;
}

type TaskCmd =
  | { kind: "shell"; cmd: string; ignoreError: boolean }
  | { kind: "task"; task: string; vars: Record<string, string>; ignoreError: boolean };

const taskCmdMappingKeys = new Set([
  "task",
  "cmd",
  "vars",
  "ignore_error",
  "silent",
  "defer",
  "platforms",
  "set",
  "shopt",
]);

function parseTaskfileTasks(taskfileYaml: string): Map<string, string[]> {
  const lines = taskfileYaml.split(/\r?\n/);
  const tasksIndex = lines.findIndex((line) => /^tasks:[ \t]*(?:#.*)?$/.test(line));
  assert.notEqual(tasksIndex, -1, "Taskfile.yml is missing top-level tasks: mapping");

  const tasks = new Map<string, string[]>();
  let taskIndent: number | undefined;
  let currentTask: string | undefined;
  let currentLines: string[] = [];

  for (let i = tasksIndex + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^[ \t]*(?:#.*)?$/.test(line)) {
      if (currentTask !== undefined) currentLines.push(line);
      continue;
    }
    const indent = lineIndent(line);
    if (indent === 0) break;
    if (taskIndent === undefined) {
      taskIndent = indent;
    }
    if (indent === taskIndent) {
      if (currentTask !== undefined) {
        tasks.set(currentTask, currentLines);
      }
      const kv = parseYamlKeyValue(line.slice(indent));
      currentTask = kv?.key;
      currentLines = [];
    } else if (currentTask !== undefined) {
      currentLines.push(line);
    }
  }
  if (currentTask !== undefined) {
    tasks.set(currentTask, currentLines);
  }
  return tasks;
}

function parseTaskfileTaskNames(taskfileYaml: string): Set<string> {
  return new Set(parseTaskfileTasks(taskfileYaml).keys());
}

function parseTaskCmds(taskLines: readonly string[]): TaskCmd[] {
  let propIndent: number | undefined;
  let cmdsStart = -1;
  for (let i = 0; i < taskLines.length; i++) {
    const line = taskLines[i];
    if (/^[ \t]*(?:#.*)?$/.test(line)) continue;
    const indent = lineIndent(line);
    if (propIndent === undefined) propIndent = indent;
    if (indent !== propIndent) continue;
    const kv = parseYamlKeyValue(line.slice(indent));
    if (kv?.key === "cmds") {
      cmdsStart = i + 1;
      break;
    }
  }
  if (cmdsStart === -1 || propIndent === undefined) return [];

  const cmdsLines: string[] = [];
  for (let i = cmdsStart; i < taskLines.length; i++) {
    const line = taskLines[i];
    if (/^[ \t]*(?:#.*)?$/.test(line)) {
      cmdsLines.push(line);
      continue;
    }
    if (lineIndent(line) <= propIndent) break;
    cmdsLines.push(line);
  }

  let itemIndent: number | undefined;
  const items: Array<{ firstRest: string; restLines: string[] }> = [];
  for (const line of cmdsLines) {
    if (/^[ \t]*(?:#.*)?$/.test(line)) {
      if (items.length > 0) items[items.length - 1].restLines.push(line);
      continue;
    }
    const indent = lineIndent(line);
    if (itemIndent === undefined) itemIndent = indent;
    if (indent === itemIndent) {
      const trimmed = line.slice(indent);
      const dashMatch = trimmed.match(/^-(?:[ \t]+(.*)|[ \t]*)$/);
      if (dashMatch) {
        items.push({ firstRest: dashMatch[1] ?? "", restLines: [] });
        continue;
      }
    }
    if (items.length > 0) {
      items[items.length - 1].restLines.push(line);
    }
  }

  const parsed: TaskCmd[] = [];
  for (const item of items) {
    const first = item.firstRest.trim();
    if (/^[|>](?:[+-]|[1-9]|[+-][1-9]|[1-9][+-])?(?:[ \t]+#.*)?$/.test(first)) {
      const block = parseYamlBlockScalar(item.restLines, 0, itemIndent ?? 0);
      parsed.push({ kind: "shell", cmd: block.value, ignoreError: false });
      continue;
    }

    const firstKv = first ? parseYamlKeyValue(first) : null;
    const isMapping =
      first === "" || (firstKv !== null && taskCmdMappingKeys.has(firstKv.key));
    if (!isMapping) {
      parsed.push({ kind: "shell", cmd: parseYamlScalar(first), ignoreError: false });
      continue;
    }

    let taskName: string | undefined;
    let cmdText: string | undefined;
    let ignoreError = false;
    const vars: Record<string, string> = {};

    const applyField = (
      kv: { key: string; value: string },
      nextLines: readonly string[],
      nextIdx: number,
      fieldIndent: number,
    ): number => {
      if (kv.key === "task") {
        taskName = parseYamlScalar(kv.value);
      } else if (kv.key === "cmd") {
        const val = kv.value.trim();
        if (/^[|>](?:[+-]|[1-9]|[+-][1-9]|[1-9][+-])?(?:[ \t]+#.*)?$/.test(val)) {
          const block = parseYamlBlockScalar(nextLines, nextIdx, fieldIndent);
          cmdText = block.value;
          return block.nextIndex;
        }
        cmdText = parseYamlScalar(kv.value);
      } else if (kv.key === "ignore_error") {
        ignoreError = parseYamlScalar(kv.value).toLowerCase() === "true";
      } else if (kv.key === "vars") {
        const val = kv.value.trim();
        if (val.startsWith("{")) {
          Object.assign(vars, parseInlineFlowMap(val));
        } else {
          let j = nextIdx;
          while (j < nextLines.length) {
            const sub = nextLines[j];
            if (/^[ \t]*(?:#.*)?$/.test(sub)) {
              j++;
              continue;
            }
            if (lineIndent(sub) <= fieldIndent) break;
            const subKv = parseYamlKeyValue(sub.trim());
            if (subKv) vars[subKv.key] = parseYamlScalar(subKv.value);
            j++;
          }
          return j;
        }
      }
      return nextIdx;
    };

    let idx = 0;
    if (firstKv) {
      idx = applyField(firstKv, item.restLines, 0, itemIndent ?? 0);
    }

    let entryIndent: number | undefined;
    while (idx < item.restLines.length) {
      const line = item.restLines[idx];
      if (/^[ \t]*(?:#.*)?$/.test(line)) {
        idx++;
        continue;
      }
      const indent = lineIndent(line);
      if (entryIndent === undefined) entryIndent = indent;
      if (indent !== entryIndent) {
        idx++;
        continue;
      }
      const kv = parseYamlKeyValue(line.slice(indent));
      if (!kv) {
        idx++;
        continue;
      }
      idx = applyField(kv, item.restLines, idx + 1, indent);
    }

    if (taskName !== undefined) {
      parsed.push({ kind: "task", task: taskName, vars, ignoreError });
    } else if (cmdText !== undefined) {
      parsed.push({ kind: "shell", cmd: cmdText, ignoreError });
    }
  }
  return parsed;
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

const expectedReleaseTestCmd = "node --test 'plugins/**/*.test.ts' 'scripts/**/*.test.ts'";
const bundleCheckCmd = "sh scripts/check-bundles.sh";

function validateTaskfileReleaseGate(taskfileYaml: string, plugins: readonly string[]) {
  const tasks = parseTaskfileTasks(taskfileYaml);
  const releaseLines = tasks.get("release");
  assert.ok(releaseLines, 'Taskfile.yml is missing required task "release"');

  const cmds = parseTaskCmds(releaseLines);
  const typecheckIdx = cmds.findIndex(
    (c) => c.kind === "task" && c.task === "typecheck" && !c.ignoreError,
  );
  assert.notEqual(
    typecheckIdx,
    -1,
    "Taskfile.yml tasks.release.cmds must invoke task: typecheck without ignore_error",
  );

  const testIdx = cmds.findIndex(
    (c) => c.kind === "shell" && c.cmd.trim() === expectedReleaseTestCmd && !c.ignoreError,
  );
  assert.notEqual(
    testIdx,
    -1,
    `Taskfile.yml tasks.release.cmds must run "${expectedReleaseTestCmd}" without failure suppression`,
  );
  const bundleCheckIdx = cmds.findIndex(
    (c) => c.kind === "shell" && c.cmd.trim() === bundleCheckCmd && !c.ignoreError,
  );
  assert.ok(
    bundleCheckIdx !== -1 && bundleCheckIdx < testIdx,
    `Taskfile.yml tasks.release.cmds must run "${bundleCheckCmd}" before tests without failure suppression`,
  );

  const jqIdx = cmds.findIndex(
    (c) =>
      c.kind === "shell" &&
      /\bjq\b/.test(c.cmd) &&
      (c.cmd.includes("plugin.json") || c.cmd.includes("marketplace.json")),
  );
  const gitAddIdx = cmds.findIndex((c) => c.kind === "shell" && /\bgit\s+add\b/.test(c.cmd));
  const gitCommitIdx = cmds.findIndex((c) => c.kind === "shell" && /\bgit\s+commit\b/.test(c.cmd));
  const gitTagIdx = cmds.findIndex((c) => c.kind === "shell" && /\bgit\s+tag\b/.test(c.cmd));
  const gitPushIdx = cmds.findIndex((c) => c.kind === "shell" && /\bgit\s+push\b/.test(c.cmd));

  assert.notEqual(jqIdx, -1, "Taskfile.yml tasks.release.cmds is missing jq version write step");
  assert.notEqual(gitAddIdx, -1, "Taskfile.yml tasks.release.cmds is missing git add step");
  assert.notEqual(gitCommitIdx, -1, "Taskfile.yml tasks.release.cmds is missing git commit step");
  assert.notEqual(gitTagIdx, -1, "Taskfile.yml tasks.release.cmds is missing git tag step");
  assert.notEqual(gitPushIdx, -1, "Taskfile.yml tasks.release.cmds is missing git push step");

  const firstMutationIdx = Math.min(jqIdx, gitAddIdx, gitCommitIdx, gitTagIdx, gitPushIdx);
  assert.ok(
    typecheckIdx < firstMutationIdx,
    "Taskfile.yml tasks.release.cmds must run task: typecheck before version writes and git release steps",
  );
  assert.ok(
    testIdx < firstMutationIdx,
    "Taskfile.yml tasks.release.cmds must run node --test before version writes and git release steps",
  );

  for (const plugin of plugins) {
    const target = `release:${plugin}`;
    const targetLines = tasks.get(target);
    assert.ok(
      targetLines,
      `Taskfile.yml is missing required task "${target}" for plugin "${plugin}"`,
    );
    const targetCmds = parseTaskCmds(targetLines);
    const delegates = targetCmds.some(
      (c) => c.kind === "task" && c.task === "release" && c.vars.PLUGIN === plugin && !c.ignoreError,
    );
    assert.ok(
      delegates,
      `Taskfile.yml task "${target}" must invoke task: release with vars.PLUGIN === "${plugin}"`,
    );
  }
}

interface DependabotUpdate {
  packageEcosystem?: string;
  directory?: string;
}

function parseDependabotUpdates(dependabotYaml: string): DependabotUpdate[] {
  const lines = dependabotYaml.split(/\r?\n/);
  const updatesIndex = lines.findIndex((line) => /^updates:[ \t]*(?:#.*)?$/.test(line));
  assert.notEqual(updatesIndex, -1, ".github/dependabot.yml is missing top-level updates: list");

  const sectionLines: string[] = [];
  for (let i = updatesIndex + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^[ \t]*(?:#.*)?$/.test(line)) continue;
    if (lineIndent(line) === 0) break;
    sectionLines.push(line);
  }

  let itemIndent: number | undefined;
  const entries: DependabotUpdate[] = [];
  let current: DependabotUpdate | undefined;
  let entryKeyIndent: number | undefined;

  const recordField = (target: DependabotUpdate, kv: { key: string; value: string }) => {
    if (kv.key === "package-ecosystem") {
      target.packageEcosystem = parseYamlScalar(kv.value);
    } else if (kv.key === "directory") {
      target.directory = parseYamlScalar(kv.value);
    }
  };

  for (const line of sectionLines) {
    const indent = lineIndent(line);
    if (itemIndent === undefined) itemIndent = indent;

    if (indent === itemIndent) {
      const trimmed = line.slice(indent);
      const dashMatch = trimmed.match(/^-(?:[ \t]+(.*)|[ \t]*)$/);
      if (!dashMatch) break;
      current = {};
      entries.push(current);
      entryKeyIndent = undefined;

      const rest = (dashMatch[1] ?? "").trim();
      if (rest && !rest.startsWith("#")) {
        const kv = parseYamlKeyValue(rest);
        if (kv) recordField(current, kv);
      }
      continue;
    }

    if (!current || indent < itemIndent) continue;
    if (entryKeyIndent === undefined) entryKeyIndent = indent;
    if (indent !== entryKeyIndent) continue;

    const kv = parseYamlKeyValue(line.slice(indent));
    if (kv) recordField(current, kv);
  }

  return entries;
}

function validateDependabotBunPlugins(dependabotYaml: string, bunPlugins: readonly string[]) {
  const updates = parseDependabotUpdates(dependabotYaml);
  for (const plugin of bunPlugins) {
    const expectedDir = `/plugins/${plugin}`;
    const covered = updates.some(
      (entry) => entry.packageEcosystem === "bun" && entry.directory === expectedDir,
    );
    assert.ok(
      covered,
      `.github/dependabot.yml is missing an updates entry with package-ecosystem: bun and directory: ${expectedDir}`,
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

function parseFrontmatterList(frontmatter: string, field: "skills" | "tools"): string[] {
  const lines = frontmatter.split(/\r?\n/);
  const idx = lines.findIndex((line) => line.startsWith(`${field}:`));
  if (idx === -1) return [];

  const line = lines[idx].slice(field.length + 1).trim();
  const inline = line.match(/^\[(.*)\]\s*(?:#.*)?$/);
  if (inline) {
    const body = inline[1].trim();
    if (!body) return [];
    return body.split(",").map(unquoteYamlScalar).filter(Boolean);
  }

  const items: string[] = [];
  for (let i = idx + 1; i < lines.length; i++) {
    const next = lines[i];
    if (/^\s*(?:#.*)?$/.test(next)) continue;
    const item = next.match(/^[ \t]*-[ \t]+(.+?)(?:\s+#.*)?$/);
    if (!item) break;
    const value = unquoteYamlScalar(item[1]);
    if (value) items.push(value);
  }
  return items;
}

function validateAgentPreloads(
  agentPath: string,
  markdown: string,
  shippedSkills: ReadonlyMap<string, string>,
) {
  const fm = extractFrontmatter(agentPath, markdown);
  const plugin = agentPath.split("/")[1];
  const companions = companionPreloads[agentPath];
  const externalSkills = Object.values(companions?.external ?? {}).flat();
  for (const skill of parseFrontmatterList(fm, "skills")) {
    assert.ok(!skill.includes(":"), `${agentPath} preloads qualified skill "${skill}"`);
    const owner = shippedSkills.get(skill)?.split("/")[1];
    const expectedOwner = companions?.shipped.get(skill);
    if (expectedOwner) {
      assert.equal(owner, expectedOwner, `${agentPath} preload "${skill}" must come from "${expectedOwner}"`);
    } else if (owner) {
      assert.equal(owner, plugin, `${agentPath} preloads "${skill}" from undeclared companion "${owner}"`);
    } else {
      assert.ok(externalSkills.includes(skill), `${agentPath} preloads unknown skill "${skill}"`);
    }
  }
}

test("read-only research agents cannot run commands, edit, or delegate", () => {
  for (const name of ["advisor", "scout"]) {
    const path = `plugins/coding/agents/${name}.agent.md`;
    const fm = extractFrontmatter(path, readFileSync(join(repoRoot, path), "utf8"));
    assert.deepEqual(parseFrontmatterList(fm, "tools").sort(), ["read", "search", "web"], path);
  }
});

test("workflow agents preload their local skills and declared companions", () => {
  for (const [agent, workflow] of [
    ["coding/agents/issue-auditor", "issue-validator"],
    ["factory/agents/general", "lifecycle"],
  ]) {
    const path = `plugins/${agent}.agent.md`;
    const fm = extractFrontmatter(path, readFileSync(join(repoRoot, path), "utf8"));
    const preloads = parseFrontmatterList(fm, "skills");
    const companions = companionPreloads[path];
    const required = [workflow];
    if (companions) required.push(...companions.shipped.keys(), ...Object.values(companions.external).flat());
    for (const skill of required) assert.ok(preloads.includes(skill), `${path} must preload ${skill}`);
  }
});

test("Factory lifecycle is private and manual coding skills stay slash-only", () => {
  for (const path of shippedSkillPaths()) {
    const fm = extractFrontmatter(path, readFileSync(join(repoRoot, path), "utf8"));
    assert.doesNotMatch(fm, /^(user_invocable|disable_model_invocation):/m, `${path}: use hyphenated keys`);
    const privateSkill = path === "plugins/factory/skills/lifecycle/SKILL.md";
    const manual = path === "plugins/coding/skills/context-audit/SKILL.md" ||
      path === "plugins/coding/skills/maintainer-briefing/SKILL.md";
    if (privateSkill || manual) assert.match(fm, /^disable-model-invocation:\s+true\s*$/m, path);
    if (privateSkill) assert.match(fm, /^user-invocable:\s+false\s*$/m, path);
    if (manual) assert.doesNotMatch(fm, /^user-invocable:\s+false\b/m, path);
  }
});

test("each skill links its shipped Markdown references and no missing ones", () => {
  for (const path of shippedSkillPaths()) {
    const file = join(repoRoot, path);
    const markdown = readFileSync(file, "utf8");
    const links = Array.from(markdown.matchAll(/\]\(([^\s:)#]+\.md)(?:#[^)]*)?\)/g), (match) => match[1]);
    const references = walk(dirname(file), (rel) => rel !== "SKILL.md" && rel.endsWith(".md"));
    assert.deepEqual(new Set(links), new Set(references), path);
  }
});

test("agent skills: every preload resolves to its own plugin or a declared companion", () => {
  const shippedSkills = collectSkillPathsByName(shippedSkillPaths());
  const agents = walk(pluginsDir, (rel) => rel.endsWith(".agent.md"));
  assert.ok(agents.length > 0);
  for (const rel of agents) {
    const agentPath = `plugins/${rel}`;
    const text = readFileSync(join(pluginsDir, rel), "utf8");
    validateAgentPreloads(agentPath, text, shippedSkills);
  }
});

test("agent skills validation rejects typos, inline qualified preloads, and undeclared companions", () => {
  const shipped = collectSkillPathsByName([
    "plugins/coding/skills/stop-slop/SKILL.md",
    "plugins/coding/skills/simplifier/SKILL.md",
    "plugins/factory/skills/lifecycle/SKILL.md",
  ]);
  const factoryAgent = "plugins/factory/agents/general.agent.md";
  const factorySkills = "---\nname: general\nskills:\n  - lifecycle\n  - stop-slop\n  - autonomy-dial\n  - progress-contract\n---\n";

  validateAgentPreloads(
    "plugins/coding/agents/demo.agent.md",
    "---\nname: demo\nskills: [stop-slop, 'simplifier']\n---\n",
    shipped,
  );
  validateAgentPreloads(factoryAgent, factorySkills, shipped);

  assert.throws(
    () => validateAgentPreloads(factoryAgent, factorySkills.replace("stop-slop", "simplifier"), shipped),
    /preloads "simplifier" from undeclared companion "coding"/,
  );
  assert.throws(
    () => validateAgentPreloads(factoryAgent, "---\nname: general\nskills:\n- simplifier\n---\n", shipped),
    /preloads "simplifier" from undeclared companion "coding"/,
  );
  const moved = new Map(shipped).set("stop-slop", "plugins/other/skills/stop-slop/SKILL.md");
  assert.throws(
    () => validateAgentPreloads(factoryAgent, factorySkills, moved),
    /preload "stop-slop" must come from "coding"/,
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

test("Taskfile.yml release gates typecheck, bundle freshness, and tests before mutating versions or pushing tags", () => {
  const taskfile = readFileSync(join(repoRoot, "Taskfile.yml"), "utf8");
  validateTaskfileReleaseGate(taskfile, pluginNames());
});

test("Taskfile release gate validation rejects missing, reordered, commented, or suppressed gates", () => {
  const baseWrapper = `version: "3"\n\ntasks:\n  release:alpha:\n    cmds:\n      - task: release\n        vars: {PLUGIN: alpha}\n  release:\n    internal: true\n    cmds:\n`;
  const mutationTail = [
    "      - |",
    "        set -eu",
    "        jq --arg version \"$version\" '.version = $version' plugins/{{.PLUGIN}}/plugin.json > tmp",
    "      - git add plugins/{{.PLUGIN}}/plugin.json .github/plugin/marketplace.json",
    "      - 'git commit -s -m \"release({{.PLUGIN}}): {{.TAG}}\"'",
    "      - git tag -a \"{{.TAG}}\" -m \"{{.TAG}}\"",
    "      - git push --atomic origin main \"refs/tags/{{.TAG}}\"",
    "",
  ].join("\n");
  const bundleGate = `      - ${bundleCheckCmd}\n`;

  const valid =
    baseWrapper +
    "      - task: typecheck\n" +
    bundleGate +
    "      - node --test 'plugins/**/*.test.ts' 'scripts/**/*.test.ts'\n" +
    mutationTail;
  validateTaskfileReleaseGate(valid, ["alpha"]);

  const missingTypecheck =
    baseWrapper +
    bundleGate +
    "      - node --test 'plugins/**/*.test.ts' 'scripts/**/*.test.ts'\n" +
    mutationTail;
  assert.throws(
    () => validateTaskfileReleaseGate(missingTypecheck, ["alpha"]),
    /must invoke task: typecheck/,
  );

  const missingTests =
    baseWrapper +
    "      - task: typecheck\n" +
    bundleGate +
    mutationTail;
  assert.throws(
    () => validateTaskfileReleaseGate(missingTests, ["alpha"]),
    /must run "node --test 'plugins\/\*\*\/\*\.test\.ts' 'scripts\/\*\*\/\*\.test\.ts'"/,
  );

  const suppressedTests =
    baseWrapper +
    "      - task: typecheck\n" +
    bundleGate +
    "      - node --test 'plugins/**/*.test.ts' 'scripts/**/*.test.ts' || true\n" +
    mutationTail;
  assert.throws(
    () => validateTaskfileReleaseGate(suppressedTests, ["alpha"]),
    /without failure suppression/,
  );

  const ignoreErrorTypecheck =
    baseWrapper +
    "      - task: typecheck\n" +
    "        ignore_error: true\n" +
    bundleGate +
    "      - node --test 'plugins/**/*.test.ts' 'scripts/**/*.test.ts'\n" +
    mutationTail;
  assert.throws(
    () => validateTaskfileReleaseGate(ignoreErrorTypecheck, ["alpha"]),
    /without ignore_error/,
  );

  assert.throws(
    () => validateTaskfileReleaseGate(valid.replace(bundleGate, ""), ["alpha"]),
    /must run "sh scripts\/check-bundles\.sh" before tests/,
  );
  assert.throws(
    () => validateTaskfileReleaseGate(valid.replace(bundleGate, "").replace(mutationTail, bundleGate + mutationTail), ["alpha"]),
    /must run "sh scripts\/check-bundles\.sh" before tests/,
  );

  const reorderedAfterVersionWrite =
    baseWrapper +
    "      - task: typecheck\n" +
    bundleGate +
    "      - |\n" +
    "        set -eu\n" +
    "        jq --arg version \"$version\" '.version = $version' plugins/{{.PLUGIN}}/plugin.json > tmp\n" +
    "      - node --test 'plugins/**/*.test.ts' 'scripts/**/*.test.ts'\n" +
    "      - git add plugins/{{.PLUGIN}}/plugin.json .github/plugin/marketplace.json\n" +
    "      - 'git commit -s -m \"release({{.PLUGIN}}): {{.TAG}}\"'\n" +
    "      - git tag -a \"{{.TAG}}\" -m \"{{.TAG}}\"\n" +
    "      - git push --atomic origin main \"refs/tags/{{.TAG}}\"\n";
  assert.throws(
    () => validateTaskfileReleaseGate(reorderedAfterVersionWrite, ["alpha"]),
    /must run node --test before version writes and git release steps/,
  );

  const commentedOutGate =
    baseWrapper +
    "      # - task: typecheck\n" +
    bundleGate +
    "      - node --test 'plugins/**/*.test.ts' 'scripts/**/*.test.ts'\n" +
    mutationTail;
  assert.throws(
    () => validateTaskfileReleaseGate(commentedOutGate, ["alpha"]),
    /must invoke task: typecheck/,
  );

  const wrongWrapperVar = valid.replace("PLUGIN: alpha", "PLUGIN: beta");
  assert.throws(
    () => validateTaskfileReleaseGate(wrongWrapperVar, ["alpha"]),
    /task "release:alpha" must invoke task: release with vars\.PLUGIN === "alpha"/,
  );
});

test(".github/dependabot.yml covers every Bun plugin", () => {
  const dependabot = readFileSync(join(repoRoot, ".github/dependabot.yml"), "utf8");
  const bunPlugins = pluginNames().filter((name) => existsSync(join(pluginsDir, name, "package.json")));
  assert.ok(bunPlugins.length > 0, "expected at least one Bun plugin");
  validateDependabotBunPlugins(dependabot, bunPlugins);
});

test("Dependabot Bun plugin coverage rejects missing plugins, wrong ecosystems, split keys, and wrong paths", () => {
  const valid = [
    "version: 2",
    "updates:",
    "  # comment before entry",
    '  - package-ecosystem: "bun" # inline comment',
    "    directory: '/plugins/factory'",
    "    schedule:",
    "      interval: monthly",
    "    groups:",
    "      nested:",
    "        directory: /ignored/nested",
    "",
  ].join("\n");
  validateDependabotBunPlugins(valid, ["factory"]);

  assert.throws(
    () => validateDependabotBunPlugins(valid, ["factory", "billing"]),
    /\.github\/dependabot\.yml is missing an updates entry with package-ecosystem: bun and directory: \/plugins\/billing/,
  );

  const wrongEcosystem = `version: 2\nupdates:\n  - package-ecosystem: npm\n    directory: /plugins/factory\n`;
  assert.throws(
    () => validateDependabotBunPlugins(wrongEcosystem, ["factory"]),
    /\.github\/dependabot\.yml is missing an updates entry with package-ecosystem: bun and directory: \/plugins\/factory/,
  );

  const splitKeys = [
    "version: 2",
    "updates:",
    "  - package-ecosystem: bun",
    "    directory: /plugins/other",
    "  - package-ecosystem: npm",
    "    directory: /plugins/factory",
    "",
  ].join("\n");
  assert.throws(
    () => validateDependabotBunPlugins(splitKeys, ["factory"]),
    /\.github\/dependabot\.yml is missing an updates entry with package-ecosystem: bun and directory: \/plugins\/factory/,
  );

  const wrongPath = `version: 2\nupdates:\n  - package-ecosystem: bun\n    directory: plugins/factory\n`;
  assert.throws(
    () => validateDependabotBunPlugins(wrongPath, ["factory"]),
    /\.github\/dependabot\.yml is missing an updates entry with package-ecosystem: bun and directory: \/plugins\/factory/,
  );
});

test("shipped skills and agents have valid frontmatter and unique skill names", () => {
  const skillPaths = shippedSkillPaths();
  assert.ok(skillPaths.length > 0);
  collectSkillPathsByName(skillPaths);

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
      collectSkillPathsByName([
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

type TsTokenKind = "ident" | "string" | "punct" | "other";
type TsToken = { kind: TsTokenKind; text: string; value?: string; line: number; col: number };

const REGEX_PREV_PUNCT = new Set([
  "(", "[", "{", ",", ";", ":", "?", "=", "!", "&", "|", "^", "~", "+", "-", "*", "%", "<", ">", "=>",
]);
const REGEX_PREV_KEYWORDS = new Set([
  "return", "throw", "case", "in", "of", "typeof", "void", "delete", "await", "yield", "new", "else", "do",
]);

function isIdentStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36;
}

function isIdentPart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return isIdentStart(ch) || (code >= 48 && code <= 57);
}

function tokenizeTs(source: string): TsToken[] {
  const tokens: TsToken[] = [];
  const templateBraceDepths: number[] = [];
  let i = 0;
  let line = 1;
  let col = 1;

  const advance = (count = 1) => {
    for (let k = 0; k < count && i < source.length; k++) {
      if (source[i] === "\n") {
        line++;
        col = 1;
      } else {
        col++;
      }
      i++;
    }
  };

  const scanTemplateTail = (startLine: number, startCol: number, isHead: boolean) => {
    let cooked = "";
    const startIdx = i;
    while (i < source.length) {
      const ch = source[i];
      if (ch === "\\") {
        advance();
        if (i < source.length) {
          cooked += source[i];
          advance();
        }
        continue;
      }
      if (ch === "`") {
        advance();
        tokens.push({
          kind: isHead ? "string" : "other",
          text: source.slice(startIdx, i),
          value: isHead ? cooked : undefined,
          line: startLine,
          col: startCol,
        });
        return;
      }
      if (ch === "$" && source[i + 1] === "{") {
        advance(2);
        tokens.push({ kind: "other", text: source.slice(startIdx, i), line: startLine, col: startCol });
        templateBraceDepths.push(0);
        return;
      }
      cooked += ch;
      advance();
    }
  };

  while (i < source.length) {
    const ch = source[i];
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      advance();
      continue;
    }

    // Comments
    if (ch === "/" && source[i + 1] === "/") {
      while (i < source.length && source[i] !== "\n") advance();
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      advance(2);
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) advance();
      advance(2);
      continue;
    }

    const startLine = line;
    const startCol = col;

    // Strings
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const startIdx = i;
      let value = "";
      advance();
      while (i < source.length && source[i] !== quote) {
        if (source[i] === "\\") {
          advance();
          if (i < source.length) {
            value += source[i];
            advance();
          }
          continue;
        }
        value += source[i];
        advance();
      }
      advance();
      tokens.push({ kind: "string", text: source.slice(startIdx, i), value, line: startLine, col: startCol });
      continue;
    }

    // Template literals
    if (ch === "`") {
      advance();
      scanTemplateTail(startLine, startCol, true);
      continue;
    }

    // Template expression braces
    if (ch === "}" && templateBraceDepths.length > 0) {
      const top = templateBraceDepths[templateBraceDepths.length - 1];
      if (top === 0) {
        templateBraceDepths.pop();
        advance();
        scanTemplateTail(startLine, startCol, false);
        continue;
      }
      templateBraceDepths[templateBraceDepths.length - 1] = top - 1;
      advance();
      tokens.push({ kind: "punct", text: "}", line: startLine, col: startCol });
      continue;
    }

    if (ch === "{" && templateBraceDepths.length > 0) {
      templateBraceDepths[templateBraceDepths.length - 1]++;
      advance();
      tokens.push({ kind: "punct", text: "{", line: startLine, col: startCol });
      continue;
    }

    // Regex literals
    if (ch === "/") {
      const prev = tokens[tokens.length - 1];
      const canStartRegex =
        !prev ||
        (prev.kind === "punct" && REGEX_PREV_PUNCT.has(prev.text)) ||
        (prev.kind === "ident" && REGEX_PREV_KEYWORDS.has(prev.text));
      if (canStartRegex) {
        const startIdx = i;
        advance();
        let inClass = false;
        while (i < source.length) {
          const cur = source[i];
          if (cur === "\\") {
            advance(2);
            continue;
          }
          if (cur === "[") {
            inClass = true;
          } else if (cur === "]") {
            inClass = false;
          } else if (cur === "/" && !inClass) {
            advance();
            while (i < source.length && isIdentStart(source[i])) advance();
            break;
          } else if (cur === "\n") {
            break;
          }
          advance();
        }
        tokens.push({ kind: "other", text: source.slice(startIdx, i), line: startLine, col: startCol });
        continue;
      }
    }

    // Identifiers
    if (isIdentStart(ch)) {
      const startIdx = i;
      while (i < source.length && isIdentPart(source[i])) advance();
      tokens.push({ kind: "ident", text: source.slice(startIdx, i), line: startLine, col: startCol });
      continue;
    }

    // Multi-char punctuation
    if (source.startsWith("...", i)) {
      advance(3);
      tokens.push({ kind: "punct", text: "...", line: startLine, col: startCol });
      continue;
    }
    if (source.startsWith("?.", i) || source.startsWith("=>", i)) {
      const text = source.slice(i, i + 2);
      advance(2);
      tokens.push({ kind: "punct", text, line: startLine, col: startCol });
      continue;
    }

    // Single-char punctuation
    if ("(){}[],:;.*?=!&|^~+-/%<>".includes(ch)) {
      advance();
      tokens.push({ kind: "punct", text: ch, line: startLine, col: startCol });
      continue;
    }

    // Numbers / other
    const startIdx = i;
    advance();
    while (i < source.length && /[0-9A-Za-z_.]/.test(source[i])) advance();
    tokens.push({ kind: "other", text: source.slice(startIdx, i), line: startLine, col: startCol });
  }

  return tokens;
}

type FsBindings = {
  directFns: Set<string>;
  fsNamespaces: Set<string>;
  fsPromisesNamespaces: Set<string>;
};

const FS_MODULES = new Set(["node:fs", "fs"]);
const FS_PROMISES_MODULES = new Set(["node:fs/promises", "fs/promises"]);

function collectFsBindings(tokens: readonly TsToken[]): FsBindings {
  const directFns = new Set<string>();
  const fsNamespaces = new Set<string>();
  const fsPromisesNamespaces = new Set<string>();

  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].kind !== "ident" || tokens[i].text !== "import") continue;
    // Skip dynamic import(...) and import.meta
    const next = tokens[i + 1];
    if (!next || next.text === "(" || next.text === "." || next.kind === "string") continue;
    // Skip `import type ...`
    if (next.kind === "ident" && next.text === "type" && tokens[i + 2]?.text !== "from") continue;

    let j = i + 1;
    let defaultBinding: string | null = null;
    let namespaceBinding: string | null = null;
    const namedBindings: Array<{ imported: string; local: string }> = [];

    if (tokens[j]?.kind === "ident" && tokens[j].text !== "from") {
      defaultBinding = tokens[j].text;
      j++;
      if (tokens[j]?.text === ",") j++;
    }

    if (tokens[j]?.text === "*" && tokens[j + 1]?.text === "as" && tokens[j + 2]?.kind === "ident") {
      namespaceBinding = tokens[j + 2].text;
      j += 3;
    } else if (tokens[j]?.text === "{") {
      j++;
      while (j < tokens.length && tokens[j].text !== "}") {
        if (tokens[j].text === ",") {
          j++;
          continue;
        }
        if (tokens[j].kind === "ident" && tokens[j].text === "type" && tokens[j + 1]?.kind === "ident" && tokens[j + 1].text !== "as") {
          j += 2;
          if (tokens[j]?.text === "as") j += 2;
          continue;
        }
        if (tokens[j].kind === "ident") {
          const imported = tokens[j].text;
          let local = imported;
          j++;
          if (tokens[j]?.text === "as" && tokens[j + 1]?.kind === "ident") {
            local = tokens[j + 1].text;
            j += 2;
          }
          namedBindings.push({ imported, local });
          continue;
        }
        j++;
      }
      if (tokens[j]?.text === "}") j++;
    }

    if (tokens[j]?.kind !== "ident" || tokens[j].text !== "from") continue;
    const specToken = tokens[j + 1];
    if (!specToken || specToken.kind !== "string" || !specToken.value) continue;

    const mod = specToken.value;
    if (FS_MODULES.has(mod)) {
      if (defaultBinding) fsNamespaces.add(defaultBinding);
      if (namespaceBinding) fsNamespaces.add(namespaceBinding);
      for (const { imported, local } of namedBindings) {
        if (imported === "writeFile" || imported === "writeFileSync") directFns.add(local);
        if (imported === "promises") fsPromisesNamespaces.add(local);
      }
    } else if (FS_PROMISES_MODULES.has(mod)) {
      if (defaultBinding) fsPromisesNamespaces.add(defaultBinding);
      if (namespaceBinding) fsPromisesNamespaces.add(namespaceBinding);
      for (const { imported, local } of namedBindings) {
        if (imported === "writeFile") directFns.add(local);
      }
    }
  }

  return { directFns, fsNamespaces, fsPromisesNamespaces };
}

function findMatchingDelim(tokens: readonly TsToken[], openIdx: number, open: string, close: string): number {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    if (tokens[i].text === open) depth++;
    else if (tokens[i].text === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevel(tokens: readonly TsToken[], start: number, end: number): TsToken[][] {
  const parts: TsToken[][] = [];
  let current: TsToken[] = [];
  let depth = 0;
  for (let i = start; i < end; i++) {
    const t = tokens[i];
    if (t.text === "(" || t.text === "[" || t.text === "{") {
      depth++;
      current.push(t);
    } else if (t.text === ")" || t.text === "]" || t.text === "}") {
      depth--;
      current.push(t);
    } else if (t.text === "," && depth === 0) {
      parts.push(current);
      current = [];
    } else {
      current.push(t);
    }
  }
  if (current.length > 0 || parts.length > 0) parts.push(current);
  return parts;
}

function stripOuterParens(tokens: readonly TsToken[]): readonly TsToken[] {
  let slice = tokens;
  while (
    slice.length >= 2 &&
    slice[0].text === "(" &&
    findMatchingDelim(slice, 0, "(", ")") === slice.length - 1
  ) {
    slice = slice.slice(1, -1);
  }
  return slice;
}

function hasEffectiveWxFlag(tokens: readonly TsToken[], openParenIdx: number): boolean {
  const closeParenIdx = findMatchingDelim(tokens, openParenIdx, "(", ")");
  if (closeParenIdx === -1) return false;
  const args = splitTopLevel(tokens, openParenIdx + 1, closeParenIdx);
  if (args.length < 3) return false;

  const opts = stripOuterParens(args[2]);
  if (opts.length < 2 || opts[0].text !== "{" || findMatchingDelim(opts, 0, "{", "}") !== opts.length - 1) {
    return false;
  }

  const entries = splitTopLevel(opts, 1, opts.length - 1);
  let effectiveWx = false;
  for (const entry of entries) {
    if (entry.length === 0) continue;
    if (entry[0].text === "..." || entry[0].text === "[") {
      effectiveWx = false;
      continue;
    }
    const key = entry[0];
    const keyName = key.kind === "ident" ? key.text : key.kind === "string" ? key.value : undefined;
    if (keyName !== "flag") continue;

    if (entry[1]?.text !== ":") {
      effectiveWx = false;
      continue;
    }
    const val = stripOuterParens(entry.slice(2));
    effectiveWx = val.length === 1 && val[0].kind === "string" && val[0].value === "wx";
  }
  return effectiveWx;
}

function mapFunctionBodyBraces(tokens: readonly TsToken[]): Map<number, string> {
  const map = new Map<number, string>();
  const typeBracePrefixes = new Set([":", "|", "&", "<", ",", "=>", "?"]);

  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].kind !== "ident" || tokens[i].text !== "function") continue;
    let j = i + 1;
    if (tokens[j]?.text === "*") j++;
    if (tokens[j]?.kind !== "ident") continue;
    const fnName = tokens[j].text;
    j++;
    if (tokens[j]?.text === "<") {
      const endTypeParams = findMatchingDelim(tokens, j, "<", ">");
      if (endTypeParams === -1) continue;
      j = endTypeParams + 1;
    }
    if (tokens[j]?.text !== "(") continue;
    const closeParen = findMatchingDelim(tokens, j, "(", ")");
    if (closeParen === -1) continue;
    let k = closeParen + 1;
    while (k < tokens.length) {
      const t = tokens[k];
      if (t.text === ";") break;
      if (t.text === "{") {
        const prev = tokens[k - 1];
        if (prev && typeBracePrefixes.has(prev.text)) {
          const endObjType = findMatchingDelim(tokens, k, "{", "}");
          if (endObjType === -1) break;
          k = endObjType + 1;
          continue;
        }
        map.set(k, fnName);
        break;
      }
      if (t.text === "(") {
        const end = findMatchingDelim(tokens, k, "(", ")");
        if (end === -1) break;
        k = end + 1;
        continue;
      }
      if (t.text === "[") {
        const end = findMatchingDelim(tokens, k, "[", "]");
        if (end === -1) break;
        k = end + 1;
        continue;
      }
      k++;
    }
  }
  return map;
}

type RawWriteException = {
  readonly path: string;
  readonly enclosingFunction: string | null;
  readonly maxMatches: number;
};

const rawWriteFileExceptions: readonly RawWriteException[] = [
  { path: "plugins/factory/skills/lifecycle/broker.ts", enclosingFunction: "claimWaiter", maxMatches: 1 },
  { path: "scripts/build.ts", enclosingFunction: null, maxMatches: 1 },
];

function findRawWriteFileViolations(relPath: string, source: string): string[] {
  const tokens = tokenizeTs(source);
  const { directFns, fsNamespaces, fsPromisesNamespaces } = collectFsBindings(tokens);
  if (directFns.size === 0 && fsNamespaces.size === 0 && fsPromisesNamespaces.size === 0) return [];

  const fnBodyBraces = mapFunctionBodyBraces(tokens);
  const fnStack: Array<string | null> = [];
  const usedExceptions = new Map<RawWriteException, number>();
  const violations: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.text === "{") {
      const current = fnStack.length > 0 ? fnStack[fnStack.length - 1] : null;
      fnStack.push(fnBodyBraces.get(i) ?? current);
      continue;
    }
    if (tok.text === "}") {
      fnStack.pop();
      continue;
    }
    if (tok.kind !== "ident") continue;

    const prev = tokens[i - 1];
    if (prev && (prev.text === "." || prev.text === "?." || prev.text === "function")) continue;

    let callee: string | null = null;
    let openParenIdx = -1;

    if (directFns.has(tok.text) && tokens[i + 1]?.text === "(") {
      callee = tok.text;
      openParenIdx = i + 1;
    } else if (fsNamespaces.has(tok.text) && (tokens[i + 1]?.text === "." || tokens[i + 1]?.text === "?.")) {
      const prop = tokens[i + 2];
      if (prop?.kind === "ident" && (prop.text === "writeFile" || prop.text === "writeFileSync") && tokens[i + 3]?.text === "(") {
        callee = `${tok.text}.${prop.text}`;
        openParenIdx = i + 3;
      } else if (
        prop?.kind === "ident" &&
        prop.text === "promises" &&
        (tokens[i + 3]?.text === "." || tokens[i + 3]?.text === "?.") &&
        tokens[i + 4]?.kind === "ident" &&
        tokens[i + 4].text === "writeFile" &&
        tokens[i + 5]?.text === "("
      ) {
        callee = `${tok.text}.promises.writeFile`;
        openParenIdx = i + 5;
      }
    } else if (fsPromisesNamespaces.has(tok.text) && (tokens[i + 1]?.text === "." || tokens[i + 1]?.text === "?.")) {
      const prop = tokens[i + 2];
      if (prop?.kind === "ident" && prop.text === "writeFile" && tokens[i + 3]?.text === "(") {
        callee = `${tok.text}.writeFile`;
        openParenIdx = i + 3;
      }
    }

    if (!callee || openParenIdx === -1) continue;
    const closeParenIdx = findMatchingDelim(tokens, openParenIdx, "(", ")");
    if (closeParenIdx !== -1 && tokens[closeParenIdx + 1]?.text === "{") continue;

    if (hasEffectiveWxFlag(tokens, openParenIdx)) continue;

    const enclosingFunction = fnStack.length > 0 ? fnStack[fnStack.length - 1] : null;
    const exception = rawWriteFileExceptions.find(
      (ex) => ex.path === relPath && ex.enclosingFunction === enclosingFunction,
    );
    if (exception) {
      const count = usedExceptions.get(exception) ?? 0;
      if (count < exception.maxMatches) {
        usedExceptions.set(exception, count + 1);
        continue;
      }
    }

    violations.push(
      `${relPath}:${tok.line}:${tok.col} uses raw ${callee}; use writeFileAtomic/writeFileAtomic.sync or pass { flag: "wx" }`,
    );
  }

  return violations;
}

test("non-test .ts files avoid raw fs writeFile/writeFileSync unless exclusive (wx)", () => {
  const files = [
    ...walk(pluginsDir, (rel) => rel.endsWith(".ts") && !rel.endsWith(".test.ts"), repoRoot),
    ...walk(join(repoRoot, "scripts"), (rel) => rel.endsWith(".ts") && !rel.endsWith(".test.ts"), repoRoot),
  ].sort();
  assert.ok(files.length > 0);

  const violations: string[] = [];
  for (const rel of files) {
    const source = readFileSync(join(repoRoot, rel), "utf8");
    violations.push(...findRawWriteFileViolations(rel, source));
  }
  assert.deepEqual(violations, []);
});

test("raw writeFile checker flags unsafe calls, aliased imports, overridden flags, and extra calls in exempt files", () => {
  // Raw direct, namespace, and fs.promises calls
  const rawViolations = findRawWriteFileViolations(
    "plugins/demo/raw.ts",
    [
      'import fs, { writeFileSync } from "node:fs";',
      'import * as fsp from "node:fs/promises";',
      'writeFileSync("a", "b", { mode: 0o600 });',
      'fs.writeFile("a", "b", () => {});',
      'fs.promises.writeFile("a", "b");',
      'fsp.writeFile("a", "b", { flag: "w" });',
    ].join("\n"),
  );
  assert.equal(rawViolations.length, 4);
  assert.match(rawViolations[0], /^plugins\/demo\/raw\.ts:3:1 uses raw writeFileSync; use writeFileAtomic\/writeFileAtomic\.sync or pass \{ flag: "wx" \}$/);
  assert.match(rawViolations[1], /^plugins\/demo\/raw\.ts:4:1 uses raw fs\.writeFile;/);
  assert.match(rawViolations[2], /^plugins\/demo\/raw\.ts:5:1 uses raw fs\.promises\.writeFile;/);
  assert.match(rawViolations[3], /^plugins\/demo\/raw\.ts:6:1 uses raw fsp\.writeFile;/);

  // Aliased import
  const aliasViolations = findRawWriteFileViolations(
    "plugins/demo/alias.ts",
    'import { writeFileSync as wfs } from "node:fs";\nwfs("a", "b");\n',
  );
  assert.equal(aliasViolations.length, 1);
  assert.match(aliasViolations[0], /^plugins\/demo\/alias\.ts:2:1 uses raw wfs;/);

  // Multiline { flag: "wx" } and spread before wx are allowed
  assert.deepEqual(
    findRawWriteFileViolations(
      "plugins/demo/wx.ts",
      [
        'import { writeFile } from "node:fs/promises";',
        "const base = { mode: 0o600 };",
        "await writeFile(",
        '  "a",',
        '  "b",',
        "  {",
        "    ...base,",
        '    flag: "wx",',
        "  },",
        ");",
      ].join("\n"),
    ),
    [],
  );

  // Overridden flag via spread, duplicate key, or computed key is rejected
  const overridden = findRawWriteFileViolations(
    "plugins/demo/override.ts",
    [
      'import { writeFileSync } from "node:fs";',
      "const extra = {};",
      'const key = "flag";',
      'writeFileSync("a", "b", { flag: "wx", ...extra });',
      'writeFileSync("a", "b", { flag: "wx", flag: "w" });',
      'writeFileSync("a", "b", { flag: "wx", [key]: "w" });',
    ].join("\n"),
  );
  assert.equal(overridden.length, 3);

  // Comments, strings, and FileHandle.writeFile are ignored
  assert.deepEqual(
    findRawWriteFileViolations(
      "plugins/demo/safe.ts",
      [
        'import { writeFileSync } from "node:fs";',
        "// writeFileSync('a', 'b')",
        "/* writeFileSync('a', 'b') */",
        'const text = "writeFileSync(a, b)";',
        "await lock.writeFile('data');",
        'writeFileSync("a", text, { flag: "wx" });',
      ].join("\n"),
    ),
    [],
  );

  // Second raw call in an exempt file is flagged (both in same function and outside)
  const extraInExempt = findRawWriteFileViolations(
    "plugins/factory/skills/lifecycle/broker.ts",
    [
      'import { writeFile } from "node:fs/promises";',
      "async function claimWaiter() {",
      '  await writeFile("tmp1", "1", { mode: 0o600 });',
      '  await writeFile("tmp2", "2", { mode: 0o600 });',
      "}",
      "async function otherFn() {",
      '  await writeFile("tmp3", "3", { mode: 0o600 });',
      "}",
    ].join("\n"),
  );
  assert.equal(extraInExempt.length, 2);
  assert.match(extraInExempt[0], /^plugins\/factory\/skills\/lifecycle\/broker\.ts:4:9 uses raw writeFile;/);
  assert.match(extraInExempt[1], /^plugins\/factory\/skills\/lifecycle\/broker\.ts:7:9 uses raw writeFile;/);
});

const explicitAnyPattern = /:\s*any\b|\bas\s+any\b|<any>|Record<[^,>]+,\s*any>|\bany\[\]/;

function validateNoExplicitAny(filePath: string, text: string): void {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (explicitAnyPattern.test(line)) {
      assert.fail(`${filePath}:${i + 1} uses explicit "any": ${line.trim()}`);
    }
  }
}

test("non-test TypeScript files under plugins/ and scripts/ do not use explicit any", () => {
  const roots = [
    { dir: pluginsDir, prefix: "plugins" },
    { dir: join(repoRoot, "scripts"), prefix: "scripts" },
  ];
  let checked = 0;
  for (const { dir, prefix } of roots) {
    const files = walk(dir, (rel) => rel.endsWith(".ts") && !rel.endsWith(".test.ts"));
    for (const rel of files) {
      checked++;
      const filePath = `${prefix}/${rel}`;
      const text = readFileSync(join(dir, rel), "utf8");
      validateNoExplicitAny(filePath, text);
    }
  }
  assert.ok(checked > 0, "expected at least one non-test .ts file under plugins/ or scripts/");
});

test("explicit any invariant catches annotations and casts while allowing safe code", () => {
  validateNoExplicitAny(
    "plugins/factory/example.ts",
    [
      "type Data = Record<string, unknown>;",
      "const company = 'acme';",
      "const many: readonly string[] = ['anything'];",
      "function parse(value: unknown): Data | null { return null; }",
    ].join("\n"),
  );

  const cases: Array<[string, string]> = [
    ["type annotation", "const ok = 1;\nfunction f(x: any) { return x; }"],
    ["type assertion", "const ok = 1;\nconst v = value as any;"],
    ["generic argument", "const ok = 1;\nconst items = Object.entries<any>(obj);"],
    ["Record value", "const ok = 1;\ntype Bag = Record<string, any>;"],
    ["array type", "const ok = 1;\nconst list: any[] = [];"],
  ];

  for (const [label, source] of cases) {
    assert.throws(
      () => validateNoExplicitAny("plugins/factory/bad.ts", source),
      /plugins\/factory\/bad\.ts:2 uses explicit "any"/,
      `expected ${label} to be rejected`,
    );
  }
});
