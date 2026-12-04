---
name: context-audit
description: Audit unstructured agent-facing text in a repository, replace enforceable rules with code, types, lints, or tests, and run a blinded 3-condition ablation eval to keep only prose that earns its context window.
disable-model-invocation: true
---

# Context Audit

Audit all unstructured agent-facing text in the repository (`AGENTS.md`, skills,
cursor rules, architecture or spec markdown docs), replace enforceable rules
with executable code, types, lints, and tests, and prove empirically what text
earns its context window.

Separate repository-internal instructions from shipped product documentation or
published skills before deleting anything. Ask before pruning shipped product
files unless the user asked to audit them too.

## 1. Inventory

List every doc, rule, and skill file with its byte size. Classify each claim
into one of three buckets:

- **Restates code or types**: delete.
- **Mechanically enforceable**: convert into a linter, compiler check, typed
  API, or test, then delete the prose.
- **Irreducible judgment call**: candidate to keep, only if concise.

## 2. Prune and enforce

1. Implement the automated checks (CI, lints, types, or tests) first and verify
   they pass.
2. Delete dead and restated prose.
3. Shrink root instructions to only what automated checks cannot catch.
4. Update any references or tests broken by the removed docs, and run the
   repository's full validation suite.

## 3. Blinded ablation eval

Before keeping any remaining instructions or skills, test whether they earn
their context window. Check early that headless nested agent runs work in the
current environment; if a sandbox blocks them, report the blocker and ask
before skipping ablation.

1. Pick 1 to 2 representative real tasks from the repository with an objective
   rubric and deterministic automated stress probes.
2. Pre-register a prune rule before running (default: drop the larger text set
   unless its median beats the smaller set by at least 2.0 points).
3. Create clean commits in an isolated clone under `$TMPDIR` that differ **only**
   in the text under test:
   - **A**: full pre-audit instructions and skills.
   - **B**: pruned domain-only instructions.
   - **C**: minimal root instructions only (zero extra skills or nested docs).
4. Run 3 fresh isolated replicates per condition (9 total), interleaved across
   conditions, capturing full JSONL transcripts.
5. Audit every transcript for leaks: record which files were actually opened
   versus sitting unused in the system prompt.
6. Strip branch names, SHAs, paths, and condition labels from diffs and built
   artifacts, randomize submission IDs, and grade them with both the automated
   probe tests and a separate judge model.

## 4. Scorecard and final prune

1. Report the unblinded scorecard (per-condition medians, probe scores, judge
   scores, runtime), which docs or skills were never opened, and where extra
   text helped or hurt.
2. Apply the pre-registered prune rule to the working tree: delete every text
   set that failed the rule, clean up stale references, and delete temporary
   ablation directories under `$TMPDIR`.
3. Convert any recurring failure modes observed during ablation into tests or
   lints, not new prose.
4. Re-run the repository's validation suite. Do not commit unless explicitly
   asked.
