import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import {
  INVESTIGATION_CI_BASELINE_LINE,
  INVESTIGATION_HARD_LINE,
  PATH_RULE,
  REX_RULES,
  SLASH_COMMAND_UNAVAILABLE_NOTE,
  artifactPaths,
  prReviewPrompt,
  renderBrief,
  renderInstructions,
  resolveReviewTier,
  shellQuote,
  standingCostLines,
  validateBriefContent,
  validateInstructionsContent,
  NON_INTERACTIVE_REVIEW_LINE,
  ONE_TIME_REVIEW_LINE,
  type BriefRole,
} from "./brief.ts";

const FACTORY_MJS = join(import.meta.dirname, "factory.mjs");
const EXAMPLE = JSON.parse(readFileSync(join(import.meta.dirname, "factory.example.json"), "utf8"));

function runFactory(args: string[], env: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [FACTORY_MJS, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...env },
  });
}

function makeFactory(overrides: Record<string, unknown> = {}) {
  const baseTask = EXAMPLE.tasks.find((t: { state: string }) => t.state === "implementation") ?? EXAMPLE.tasks[0];
  return {
    ...EXAMPLE,
    revision: 1,
    project: "acme.proj",
    status: "active",
    rex_session: "session:work",
    tasks: [
      {
        ...baseTask,
        id: "fix-login",
        title: "Fix login redirect",
        state: "implementation",
        issue: "https://github.com/acme/proj/issues/42",
        pr: "https://github.com/acme/proj/pull/42",
        feedback: { id: "fb-2", acknowledged_id: "fb-2", acknowledged_at: "2026-05-01T12:01:00Z" },
        history: [
          { state: "implementation", at: "2026-05-01T12:00:00Z", note: "Adjust redirect", source: "dashboard", feedback_id: "fb-2" },
        ],
        worktree: { path: "/tmp/wt/fix-login", created_by_run: true },
        workers: {},
      },
    ],
    rules: [
      { ...EXAMPLE.rules[0], id: "scan", kind: "backlog", worker: null },
      { ...EXAMPLE.rules[0], id: "improve", kind: "improve", worker: null },
    ],
    ...overrides,
  };
}

test("shellQuote handles plain strings, spaces, and apostrophes", () => {
  assert.equal(shellQuote("/abs/simple.json"), "'/abs/simple.json'");
  assert.equal(shellQuote("/tmp/my dir/it's-file.json"), "'/tmp/my dir/it'\\''s-file.json'");
});

test("table-driven render and validation for all 5 roles", () => {
  const cases: Array<{
    role: BriefRole;
    kind: "task" | "rule";
    id: string;
    checks: (brief: string, instructions: string) => void;
  }> = [
    {
      role: "investigation",
      kind: "task",
      id: "fix-login",
      checks: (brief, instructions) => {
        assert.ok(brief.includes(INVESTIGATION_HARD_LINE));
        assert.ok(brief.includes(INVESTIGATION_CI_BASELINE_LINE));
        assert.match(brief, /read-only/i);
        assert.match(brief, /"task": "fix-login"/);
        assert.match(brief, /"feedback_id": "fb-2"/);
        assert.match(brief, /--task 'fix-login'/);
        assert.match(brief, /"role":"investigation"/);
        assert.ok(instructions.includes(PATH_RULE));
        assert.ok(instructions.includes(REX_RULES));
      },
    },
    {
      role: "implementation",
      kind: "task",
      id: "fix-login",
      checks: (brief) => {
        assert.match(brief, /only writable root/i);
        assert.match(brief, /primary checkout/i);
        assert.ok(brief.includes(standingCostLines(FACTORY_MJS, { prWorkflow: true })));
        assert.match(brief, /PR loop command: `\/pr auto`/);
        assert.match(brief, /Open new PRs ready for review unless the operator explicitly asks for a draft/);
        assert.match(brief, /If your authority only allows draft PRs and none was requested, do not open a PR/);
        assert.doesNotMatch(brief, /\/pr agentmerge/);
        assert.ok(brief.includes(`If \`/pr auto\` is unavailable, ${SLASH_COMMAND_UNAVAILABLE_NOTE}`));
        assert.ok(!brief.includes(INVESTIGATION_CI_BASELINE_LINE));
        assert.match(brief, /"task": "fix-login"/);
        assert.match(brief, /"pr": "https:\/\/github\.com\/acme\/proj\/pull\/42"/);
        assert.match(brief, /--task 'fix-login'/);
      },
    },
    {
      role: "review",
      kind: "task",
      id: "fix-login",
      checks: (brief) => {
        assert.match(brief, /cross-model-review/);
        assert.match(brief, /remote PR head/i);
        assert.match(brief, /"verdict"/);
        assert.match(brief, /PR review loop command: `\/pr changed /);
        assert.ok(brief.includes(`If \`/pr changed\` is unavailable, ${SLASH_COMMAND_UNAVAILABLE_NOTE}`));
        assert.ok(!brief.includes(INVESTIGATION_CI_BASELINE_LINE));
        assert.doesNotMatch(brief, /Watcher command:/);
        assert.match(brief, /"role":"review"/);
      },
    },
    {
      role: "backlog",
      kind: "rule",
      id: "scan",
      checks: (brief) => {
        assert.match(brief, /"task": "scan"/);
        assert.match(brief, /--task 'scan'/);
        assert.match(brief, /"role":"backlog"/);
        assert.match(brief, /Backlog rule details/);
      },
    },
    {
      role: "improve",
      kind: "rule",
      id: "improve",
      checks: (brief) => {
        assert.match(brief, /"task": "improve"/);
        assert.match(brief, /result publish .* --rule 'improve' --role improve/);
        assert.doesNotMatch(brief, /broker emit/);
        assert.match(brief, /Metrics file/);
        assert.match(brief, /Propose at most one exact edit to the Active rules/);
        assert.match(brief, /Open PR: forbidden/);
      },
    },
  ];

  for (const tc of cases) {
    const factoryFile = "/tmp/state/acme.proj-factory.json";
    const paths = artifactPaths(factoryFile, tc.id, tc.role);
    const instructions = renderInstructions(paths.brief);
    assert.doesNotThrow(() => validateInstructionsContent(instructions, { briefPath: paths.brief }));

    const pr = tc.kind === "task" ? "https://github.com/acme/proj/pull/42" : null;
    const feedbackId = tc.kind === "task" ? "fb-2" : null;
    const brief = renderBrief({
      factoryFile,
      factoryScript: FACTORY_MJS,
      project: "acme.proj",
      id: tc.id,
      kind: tc.kind,
      role: tc.role,
      title: `Title for ${tc.id}`,
      issue: tc.kind === "task" ? "#42" : null,
      pr,
      feedbackId,
      briefPath: paths.brief,
      resultPath: paths.result,
      resultName: paths.resultName,
      input: {
        request: "Verbatim request.",
        goal: "Accomplish the bounded goal.",
        scope: ["Only touch the target module"],
        constraints: ["Keep tests green"],
        acceptance: ["Tests pass"],
        cwd: tc.kind === "task" ? "/tmp/wt/fix-login" : "/tmp/repo",
        ...(tc.role === "review" ? { skills: ["cross-model-review"] } : {}),
        ...(tc.role === "improve"
          ? {
              authority: { level: "L4", permissions: { edit: true, open_pr: true } },
              rule_data: {
                window_start: "2026-05-01T00:00:00Z",
                metrics_file: "/tmp/state/metrics.json",
                registry_file: "/tmp/state/sessions.json",
                improve_doc: "/tmp/repo/plugins/factory/improve.md",
              },
            }
          : {}),
      },
    });
    assert.doesNotThrow(() =>
      validateBriefContent(brief, {
        id: tc.id,
        role: tc.role,
        factoryFile,
        resultPath: paths.result,
        resultName: paths.resultName,
        feedbackId,
        pr,
      }),
    );
    assert.match(brief, /if `\/tmp\/state\/acme\.proj-factory-rules\.md` exists, read its Active rules/);
    tc.checks(brief, instructions);
  }
});

test("brief CLI handles dry-run, writes artifacts, quotes spaces/apostrophes, and enforces guards", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "factory brief it's "));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const factoryFile = join(dir, "acme.proj-factory.json");
  const inputFile = join(dir, "input.json");
  await writeFile(factoryFile, JSON.stringify(makeFactory(), null, 2));
  await writeFile(inputFile, JSON.stringify({
    request: "Fix the login redirect bug.",
    goal: "Fix the login redirect bug.",
    scope: ["plugins/factory/skills/lifecycle/"],
    constraints: ["No unrelated edits"],
    acceptance: ["node --test passes"],
    cwd: "/tmp/wt/fix-login",
  }));

  // 1. --task and --rule XOR
  const both = runFactory(["brief", factoryFile, "--task", "fix-login", "--rule", "scan", "--role", "implementation", "--input", inputFile]);
  assert.notEqual(both.status, 0);
  const neither = runFactory(["brief", factoryFile, "--role", "implementation", "--input", inputFile]);
  assert.notEqual(neither.status, 0);

  // 2. Role/target mismatch
  const mismatch = runFactory(["brief", factoryFile, "--task", "fix-login", "--role", "backlog", "--input", inputFile]);
  assert.notEqual(mismatch.status, 0);

  // 3. Stale feedback_id rejected
  const staleInput = join(dir, "stale.json");
  await writeFile(staleInput, JSON.stringify({
    request: "Old feedback",
    goal: "Old feedback",
    scope: ["a"],
    acceptance: ["b"],
    cwd: "/tmp/wt/fix-login",
    feedback_id: "fb-1",
  }));
  const staleRes = runFactory(["brief", factoryFile, "--task", "fix-login", "--role", "implementation", "--input", staleInput]);
  assert.notEqual(staleRes.status, 0);
  assert.match(staleRes.stdout + staleRes.stderr, /feedback_id/i);

  // 4. Dry-run writes nothing
  const dry = runFactory(["brief", factoryFile, "--task", "fix-login", "--role", "implementation", "--input", inputFile, "--dry-run"]);
  assert.equal(dry.status, 0, dry.stdout + dry.stderr);
  const dryOut = JSON.parse(dry.stdout);
  assert.equal(dryOut.status, "dry-run");
  assert.equal(dryOut.feedback_id, "fb-2");
  await assert.rejects(stat(dryOut.brief), { code: "ENOENT" });
  await assert.rejects(stat(dryOut.instructions), { code: "ENOENT" });

  // 5. Real run writes brief and instructions with properly shell-quoted paths
  const real = runFactory(["brief", factoryFile, "--task", "fix-login", "--role", "implementation", "--input", inputFile]);
  assert.equal(real.status, 0, real.stdout + real.stderr);
  const realOut = JSON.parse(real.stdout);
  assert.equal(realOut.status, "created");
  const briefText = await readFile(realOut.brief, "utf8");
  const instText = await readFile(realOut.instructions, "utf8");
  assert.ok(briefText.includes(shellQuote(await realpath(factoryFile))));
  assert.ok(briefText.includes(realOut.result));
  assert.ok(instText.includes(realOut.brief));

  // 6. Active worker artifact overwrite refused
  const activeFactory = makeFactory();
  (activeFactory.tasks[0].workers as Record<string, unknown>).implementation = {
    status: "running",
    pane: "block:1",
    window: "window:1",
    brief: basename(realOut.brief),
    result: basename(realOut.result),
  };
  await writeFile(factoryFile, JSON.stringify(activeFactory, null, 2));
  const overwrite = runFactory(["brief", factoryFile, "--task", "fix-login", "--role", "implementation", "--input", inputFile]);
  assert.notEqual(overwrite.status, 0);
  assert.match(overwrite.stdout + overwrite.stderr, /active/i);
});

test("PR implementation briefs select /pr auto vs /pr agentmerge and reject pr-watch fallbacks", () => {
  const factoryFile = "/tmp/state/acme.proj-factory.json";
  const pr = "https://github.com/acme/proj/pull/42";
  const paths = artifactPaths(factoryFile, "fix-login", "implementation");
  const baseCtx = {
    factoryFile,
    factoryScript: FACTORY_MJS,
    project: "acme.proj",
    id: "fix-login",
    kind: "task" as const,
    role: "implementation" as const,
    title: "Fix login redirect",
    issue: "#42",
    pr,
    feedbackId: "fb-2",
    briefPath: paths.brief,
    resultPath: paths.result,
    resultName: paths.resultName,
  };
  const baseInput = {
    request: "Fix the login redirect bug.",
    goal: "Fix the login redirect bug.",
    scope: ["plugins/factory/"],
    acceptance: ["Tests pass"],
    cwd: "/tmp/wt/fix-login",
  };
  const expected = {
    id: "fix-login",
    role: "implementation" as const,
    factoryFile,
    resultPath: paths.result,
    resultName: paths.resultName,
    feedbackId: "fb-2",
    pr,
  };

  // L2 / merge: false -> /pr auto, no /pr agentmerge, no pr-watch fallback
  const l2Brief = renderBrief({
    ...baseCtx,
    input: {
      ...baseInput,
      authority: { level: "L2", permissions: { merge: false } },
    },
  });
  assert.match(l2Brief, /PR loop command: `\/pr auto`/);
  assert.doesNotMatch(l2Brief, /\/pr agentmerge/);
  assert.doesNotMatch(l2Brief, /Watcher command:/);
  assert.doesNotMatch(l2Brief, /Fallback only if/);
  assert.match(l2Brief, /Never watch CI or run a substitute watcher \(`gh pr checks --watch`, `gh run watch`, `gh event listen`, `gh wait`, `factory\.mjs pr-watch`, or polling\)/);
  assert.match(l2Brief, /pr\.merged/);
  assert.doesNotThrow(() => validateBriefContent(l2Brief, expected));

  // L3/L4 / merge: true -> /pr agentmerge, no /pr auto, no pr-watch fallback
  const l4Brief = renderBrief({
    ...baseCtx,
    input: {
      ...baseInput,
      authority: { level: "L4", permissions: { merge: true } },
    },
  });
  assert.match(l4Brief, /PR loop command: `\/pr agentmerge`/);
  assert.match(l4Brief, /autonomy-dial.*may_merge/);
  assert.ok(l4Brief.includes(`If \`/pr agentmerge\` is unavailable, ${SLASH_COMMAND_UNAVAILABLE_NOTE}`));
  assert.doesNotMatch(l4Brief, /\/pr auto/);
  assert.doesNotMatch(l4Brief, /Watcher command:/);
  assert.doesNotMatch(l4Brief, /Fallback only if/);
  assert.doesNotThrow(() => validateBriefContent(l4Brief, expected));

  // Issue task before PR exists (pr: null, issue: "#42") still gets PR monitoring + pr.merged
  const issueOnlyBrief = renderBrief({
    ...baseCtx,
    pr: null,
    issue: "#42",
    input: {
      ...baseInput,
      authority: { level: "L2", permissions: { merge: false, open_pr: true } },
    },
  });
  assert.match(issueOnlyBrief, /PR loop command: `\/pr auto`/);
  assert.match(issueOnlyBrief, /pr\.merged/);
  assert.doesNotThrow(() =>
    validateBriefContent(issueOnlyBrief, { ...expected, pr: null, issue: "#42", openPr: true }),
  );

  // Watcher-only / legacy pr-watch implementation brief is rejected
  const legacyBrief = l2Brief
    .replaceAll("PR loop command: `/pr auto`", "Watcher command: `node factory.mjs pr-watch --role implementation`")
    .replaceAll("/pr auto", "pr-watch");
  assert.throws(() => validateBriefContent(legacyBrief, expected), /pr-watch/);

  // Fallback pr-watch line in an implementation brief is rejected
  const fallbackBrief = `${l2Brief}\nFallback only if \`/pr auto\` is unavailable: \`node factory.mjs pr-watch 42 --role implementation\`\n`;
  assert.throws(() => validateBriefContent(fallbackBrief, expected), /pr-watch/);

  // Local-only (no-PR) implementation brief uses coordinator base-change nudges and git rebase main; PR brief does not
  const localPaths = artifactPaths(factoryFile, "local-task", "implementation");
  const localBrief = renderBrief({
    ...baseCtx,
    id: "local-task",
    issue: null,
    pr: null,
    briefPath: localPaths.brief,
    resultPath: localPaths.result,
    resultName: localPaths.resultName,
    input: { ...baseInput, authority: { level: "L2", permissions: { merge: false, open_pr: false } } },
  });
  assert.match(localBrief, /each time the factory tells you that main moved, using `git rebase main`/);
  assert.match(localBrief, /The factory sends all its nudges in one message/);
  assert.doesNotMatch(l2Brief, /each time the factory tells you that main moved/);
  assert.match(l2Brief, /without coordinator nudges/);
  assert.match(l2Brief, /Do not expect coordinator or reviewer nudges/);

  // Review briefs map spend tiers (standard, high/precision, max/panel) to exact /pr changed prompts
  assert.equal(resolveReviewTier(undefined, "standard"), "standard");
  assert.equal(resolveReviewTier(undefined, "high"), "precision");
  assert.equal(resolveReviewTier(undefined, "max"), "panel");
  assert.equal(resolveReviewTier("panel", "standard"), "panel");
  assert.equal(resolveReviewTier("precision", "max"), "precision");

  const reviewPaths = artifactPaths(factoryFile, "fix-login", "review");
  const reviewExpected = {
    ...expected,
    role: "review" as const,
    resultPath: reviewPaths.result,
    resultName: reviewPaths.resultName,
  };
  const tierCases: Array<{
    spend: "standard" | "high" | "max";
    reviewMode?: string;
    tier: "standard" | "precision" | "panel";
    match: RegExp;
  }> = [
    { spend: "standard", tier: "standard", match: /single reviewer on request/i },
    { spend: "high", tier: "precision", match: /cross-model-review skill in precision mode \(1 reviewer, at most 2 proven P1-P3 findings\)/ },
    { spend: "max", tier: "panel", match: /cross-model-review skill in panel mode \(2-3 blind independent models from different providers, at most 5 agreed or proof-checked findings\)/ },
    { spend: "standard", reviewMode: "explicit panel", tier: "panel", match: /cross-model-review skill in panel mode/ },
  ];

  for (const tc of tierCases) {
    const reviewBrief = renderBrief({
      ...baseCtx,
      role: "review",
      spend: tc.spend,
      briefPath: reviewPaths.brief,
      resultPath: reviewPaths.result,
      resultName: reviewPaths.resultName,
      input: {
        ...baseInput,
        ...(tc.reviewMode ? { review_mode: tc.reviewMode } : {}),
        skills: ["cross-model-review"],
      },
    });
    assert.ok(reviewBrief.includes(`PR review loop command: \`/pr changed ${prReviewPrompt(tc.tier)}\``));
    assert.match(reviewBrief, tc.match);
    assert.match(reviewBrief, /comment-only GitHub PR review/);
    assert.match(reviewBrief, /skip draft PRs unless explicitly requested/);
    assert.match(reviewBrief, /skip duplicate findings/);
    assert.match(reviewBrief, /stay silent when clean/);
    assert.match(reviewBrief, /never approve, request changes, edit code, push, merge, or relay findings outside the PR/i);
    assert.doesNotMatch(reviewBrief, /Watcher command:/);
    assert.doesNotThrow(() => validateBriefContent(reviewBrief, reviewExpected));
  }

  // Legacy pr-watch / gh event listen in a review brief is rejected
  const sampleReviewBrief = renderBrief({
    ...baseCtx,
    role: "review",
    spend: "high",
    briefPath: reviewPaths.brief,
    resultPath: reviewPaths.result,
    resultName: reviewPaths.resultName,
    input: { ...baseInput, skills: ["cross-model-review"] },
  });
  const legacyReviewBrief = sampleReviewBrief.replace(
    /PR review loop command: `\/pr changed [^\n]+`/,
    "Watcher command: `node /abs/factory.mjs pr-watch https://github.com/acme/proj/pull/42 --role review`",
  );
  assert.throws(() => validateBriefContent(legacyReviewBrief, reviewExpected), /pr-watch|gh event/);
  const ghEventReviewBrief = `${sampleReviewBrief}\nFallback only if \`/pr changed\` fails: \`gh event listen --follow --resource ${pr}\`\n`;
  assert.throws(() => validateBriefContent(ghEventReviewBrief, reviewExpected), /pr-watch|gh event/);
  const missingReviewLoopBrief = sampleReviewBrief.replace(/PR review loop command:[^\n]+/, "Review the PR.");
  assert.throws(() => validateBriefContent(missingReviewLoopBrief, reviewExpected), /\/pr changed/);

  // A PR the factory does not own gets a one-time review, never /pr changed:
  // non-interactive by default, interactive on request, and /pr changed only to follow it.
  const sessionBrief = (reviewSession: "once" | "interactive" | "follow") => renderBrief({
    ...baseCtx,
    role: "review",
    reviewSession,
    briefPath: reviewPaths.brief,
    resultPath: reviewPaths.result,
    resultName: reviewPaths.resultName,
    input: baseInput,
  });
  const once = sessionBrief("once");
  const interactive = sessionBrief("interactive");
  for (const brief of [once, interactive]) {
    assert.ok(brief.includes(ONE_TIME_REVIEW_LINE));
    assert.match(brief, /detached checkout/);
    assert.doesNotMatch(brief, /PR review loop command:/);
  }
  assert.ok(once.includes(NON_INTERACTIVE_REVIEW_LINE));
  assert.ok(!interactive.includes(NON_INTERACTIVE_REVIEW_LINE));
  assert.match(sessionBrief("follow"), /PR review loop command: `\/pr changed /);
  assert.doesNotThrow(() => validateBriefContent(once, { ...reviewExpected, reviewSession: "once" }));
  assert.doesNotThrow(() => validateBriefContent(interactive, { ...reviewExpected, reviewSession: "interactive" }));
  assert.throws(() => validateBriefContent(interactive, { ...reviewExpected, reviewSession: "once" }), /review session "once"/);
  assert.throws(() => validateBriefContent(sampleReviewBrief, { ...reviewExpected, reviewSession: "once" }), /review session "once"/);
});
