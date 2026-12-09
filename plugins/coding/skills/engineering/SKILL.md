---
name: engineering
description: Choose where to enforce a software invariant or prevent a recurring engineering failure, from code design and automated checks to agent guidance.
user_invocable: true
---

# Engineering

Name a concrete failure and the invariant that prevents it. Pick the earliest
practical layer that can decide the invariant. Keep complementary layers when
they catch different failure modes.

## Enforcement hierarchy

1. **Codebase shape** (make the right thing the easy thing):
   - Type systems, making illegal states unrepresentable, refinement types.
   - Refactoring, deep modules, clear module boundaries.
   - AST-based codemods for repo-wide changes instead of find-and-replace.
   - Deleting dead code and legacy APIs so agents cannot copy wrong patterns.
2. **Static analysis** (catch problems before code runs):
   - Type checking, custom lint rules, formatters.
   - Architecture and import-boundary checks, dependency rules.
   - Dead code and unused-export detection.
3. **Testing** (check behavior on examples):
   - Integration and end-to-end tests at boundaries, with focused unit tests for
     local contracts.
   - Snapshot, expect, and golden tests.
   - Property-based testing and fuzzing.
   - Model-based, differential, and contract tests.
   - Mutation testing to confirm tests catch real bugs.
4. **Formal methods** (prove behavior on all inputs within modeled assumptions):
   - Model checking with TLA+.
   - Proof assistants such as Lean or Coq.
   - SMT solvers such as Z3 and design by contract.
5. **Runtime** (check behavior in execution and production):
   - Runtime verification, assertions, invariants.
   - Deterministic simulation testing (FoundationDB and Antithesis style) and
     record/replay for preproduction evidence.
   - Observability and tracing, feature flags, canary releases.
6. **The feedback loop** (make layers 1 to 5 usable by agents):
   - CI gates, hermetic and reproducible builds, sandboxed environments.
   - Fast local test loops and evals.
7. **Agent judgment** (for decisions no tool above can make):
   - Rules, skills, prompts, and code review.

## Example

Failure: agents import internal helpers across plugin directories despite a
guideline in `AGENTS.md`.

- **Invariant:** no plugin imports files from another plugin directory.
- **Chosen layer:** Layer 2 (static analysis) plus Layer 6 (feedback loop).
- **Executable evidence:** an import-boundary check in the repo test suite,
  enforced in CI, that fails on any cross-plugin relative import.
- **Remaining judgment:** delete the prose rule from `AGENTS.md`; use review for
  whether two plugins should share a new package.

## Output

Return four fields for each proposed rule or safeguard:

- **Invariant:** the concrete failure prevented and the condition enforced.
- **Chosen layer:** the earliest layer (1 to 7) that can decide it, plus any
  complementary layer.
- **Executable evidence:** the type, lint, test, check, or gate that proves it.
- **Remaining judgment:** what still requires prose or review, if anything.

## Related skills

- `writing-tests`: deterministic test design and flake triage.
- `simplifier`: behavior-preserving cleanup over a diff.
- `review`: assessing diffs for correctness, scope, and necessity.
- `context-audit`: auditing existing prose and moving enforceable rules to code.
