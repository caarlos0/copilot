---
name: review
description: Review code, diffs, commits, and PRs for correctness, scope, tests, and simplicity.
user_invocable: true
---

# Code Review

Do not edit files except for the review outputs described below.
When a coordinator assigns a result file outside the repository, write the
review evidence and remaining work there too. Do not edit the coordinator's
handoff. This result file does not replace required GitHub publication.
Limit GitHub mutations to posting and superseding reviews and, when continuous
review is requested, resolving addressed threads. Follow repository instructions
before this skill.

## Required destination

**ALWAYS submit the review to GitHub.**
The review request itself authorizes posting.

1. Resolve the target before reviewing. Use the supplied PR number or URL;
   otherwise check the current branch's PR with `gh pr view`. A local checkout
   or worktree of a PR is still a PR review, not a local-only review. An API,
   authentication, or permission error is not evidence that no PR exists.
   Always fetch to make sure the branch is up to date before reviewing.
2. For a PR, submit a GitHub review even when there are no new findings or
   earlier findings remain unresolved. An unavailable independent check,
   blocked local validation, or missing session artifact is a verification
   gap to disclose, not a reason to keep the review local. Post the supported
   findings and disclose the gap; do not claim the review is complete or clean.
3. Posting is a required step before the final response or waiting for another
   push. Chat output, files, and session artifacts do not satisfy it. Verify
   the posted review and return its GitHub URL. If posting fails, report the
   exact error. Follow `gh-cli` to resolve an ambiguous write outcome before
   retrying or claiming the review was not posted. If publication remains
   unknown or absent, do not claim completion or silently continue monitoring.

For a branch with no PR, write the result to `review.md`. For other local diffs
and commits, report in chat. When the user explicitly requests a local-only PR
review, use their requested destination, or chat if none was specified.

## Scope

Keep file discovery inside the assigned cwd and its descendants. Use supplied
instructions, the local root `AGENTS.md` if present, and nested instructions
for reviewed paths. Do not search `..`, ancestors, sibling checkouts, other
worktrees, or Git's common directory for instructions, agent definitions, or
skills. Missing local instructions do not justify a wider search. External
task artifacts use their supplied paths; bundled skill files use the loaded
skill directory.

1. Resolve the base and review the complete diff. For a pull request, refresh
   the base ref before computing the merge base.
   For a coordinator-assigned follow-up with evidence of a completed prior
   review, review the delta from that review's full SHA with sufficient
   surrounding context. Without that evidence, review the complete PR diff.
2. Read the request, linked issue, surrounding code, callers, and tests. Diff
   actual files; prose is not evidence.
3. Identify the intended behavior and review only introduced behavior, except
   pre-existing code made newly reachable or incorrect.

Report only high-confidence problems backed by evidence. For correctness, require
a trigger and observable impact. For necessity, placement, or approach, show the
unsupported premise, duplication, wrong ownership, or concrete maintenance cost. Ignore
style, naming, formatting, generic advice, and unrelated cleanup.

## Necessity and placement

First decide whether the change should exist and whether it belongs here.
A correct implementation does not by itself justify the change.

- Identify the concrete user problem and evidence that it exists. Distinguish
  the requested outcome from the proposed solution.
- Check whether existing behavior, configuration, or another supported workflow
  already meets the need.
- Trace the cause and ownership. Determine whether the fix belongs in this
  component, a caller, a dependency, or another layer instead of a local workaround.
- Weigh the user benefit against added scope, public surface, compatibility
  obligations, and maintenance cost. Challenge unsupported premises with evidence,
  not personal preference.

## Alternative approaches

Next compare ways to meet the same need before reviewing implementation details.
Do not assume the submitted approach is the right starting point.

- Look for existing helpers, patterns, APIs, and extension points before proposing
  new machinery. Consider removing or changing existing logic rather than adding
  another path.
- Compare the proposed solution with the simplest complete alternative. Consider
  correctness, compatibility, usability, performance, and long-term maintenance.
- Recommend a different approach only when a concrete benefit outweighs its
  costs. Explain the tradeoff and the smallest viable change; do not demand a
  speculative redesign or expand the goal.

## Required independent checks

Before the verdict, request both checks in parallel. Give each the full target,
base, intent, repository instructions, and known validation; do not split the
diff. Include the assigned cwd and the file-discovery boundary above in each
leaf prompt; supplied external artifact paths are not search roots.

- Ask the `caarlos0` agent for a read-only maintainer check of necessity,
  solution placement, alternative approaches, correctness, scope, simplicity,
  usability, compatibility, public surface, and maintenance cost.
- Ask `anvil` in verify-only mode for an adversarial check of correctness, test
  coverage, determinism, performance evidence, and user-visible behavior.
  Verify that the feature or fix solves a real problem, especially when the
  change appears fully automated without human input.

These are leaf tasks: agents must not invoke `coding:review`, request agents, edit,
or mutate GitHub. For code findings, require exact file/line, reachable scenario,
impact, evidence, smallest fix, and test. For design objections, require evidence,
the concrete cost or limitation, and a better alternative, including no change.
If either check cannot run, disclose it.

Agent reports are leads. Independently trace or reproduce each claim and resolve
disagreements with code, tests, logs, history, or specification.

## Correctness

- Trace data and control flow across changed boundaries.
- Check defaults, absent and explicit values, errors, cancellation, cleanup,
  reuse, persistence, serialization, concurrency, and platform paths.
- Check that success cannot hide failure or discarded output, and that errors
  cannot become false success.
- Verify automated findings independently; never act only to satisfy a bot.

## Test coverage

- Require a focused regression test for a bug fix and direct coverage of each
  changed contract. Prefer the lowest decisive test layer.
- Ensure tests exercise production behavior, not mocks, copied implementation,
  or helpers that cannot reproduce the bug.
- Where practical, prove the regression test fails without the fix.
- Cover material success, failure, boundary, default, and transition states, not
  speculative combinations.
- Keep decisive assertions near the behavior and print useful actual values or
  variants on failure.

Report missing coverage only when changed behavior can regress undetected and a
focused test can cover it.

## Test determinism

- Prefer observable state, barriers, channels, events, unique resources, and
  precise assertions over sleeps, timing races, retries, ambient ordering, and
  broad output matches.
- Control clocks, randomness, timezone, locale, environment, working directory,
  network, ports, paths, process-global state, and parallel-test cleanup.
- A larger timeout is not a race fix. Accept retries or timeouts only when time
  or transient failure is part of the contract.
- A passing rerun proves nondeterminism, not correctness. Read the real failure
  text and identify the mechanism before calling a test flaky.
- For CI failures, compare the failure window with the failing code's lifetime.
  Separate regressions and merge conflicts from races; inspect all job attempts
  and prioritize required checks.

## Simplicity

- Prefer the smallest complete change, existing patterns, standard library,
  private implementation, direct control flow, and one concern per change.
- Require a demonstrated caller or failure mode for each dependency, option,
  public API, abstraction, compatibility layer, retry, timeout, or defense.
- Reject drive-by refactors and speculative defenses. Small duplication is
  better than an abstraction that hides behavior.
- Check comments, docs, errors, and names only when the change makes them false.

## Performance and usability

- Trace changed hot paths, I/O, allocations, concurrency, startup, and resource
  lifetime. Require a benchmark, profile, or mechanically clear regression;
  reject optimization folklore and harmless micro-costs.
- Check the complete user workflow, defaults, compatibility, discoverability,
  errors, help, accessibility, and recovery from failure.
- Report usability only through a concrete user task and observable friction,
  not personal taste.

## Related skills

- `simplifier`: assess simpler alternatives without editing files.
- `writing-tests`: review regression coverage, test isolation, and determinism.
- `gh-cli`: GitHub operations and waiting for new pushes.
- `infographic`: required when a PR changes production behavior. See "Infographic" under "Posting a
  review"; the review request authorizes the one image in the review body.
- `change-impact-auditor`: configuration, policy, protocol, or shared models.
- `runtime-process-debugging`: process, shell, pipe, lifecycle, or race behavior.
- `issue-validator`: a claimed issue fix or stale report.
- `go-conventions` or `rust-specialist`: matching language changes.
- `go-doc`: unfamiliar Go APIs, without `go get` or module changes in review.
- `go-performance`, `rust-performance`, `typescript-performance`, or
  `python-performance`: matching language performance work.

Use `simplifier` and `writing-tests` in read-only mode. Invoke the other
skills only when relevant.

## Validation and result

Do not build locally or claim verification you did not perform. Run the
smallest non-build command that can confirm or reject a finding.

List findings by severity with evidence, impact, and smallest fix or alternative.
Include file/line, trigger, and needed test where applicable. Do not add praise,
summaries of correct code, or low-confidence possibilities. State material
verification gaps separately.

If there are no findings, say so plainly.

## Posting a review

ALWAYS SUBMIT THE PR REVIEW TO GITHUB BEFORE REPORTING THE RESULT IN CHAT.

Anchor every finding to the code it concerns. Submit one review whose `comments`
array carries an inline comment per finding, each with `path` and `line`, plus
`start_line` for a range. Never collect findings in the review body, and do not
split them into separate top-level comments. `gh pr review` cannot attach inline
comments, so post through the reviews API, for example
`gh api repos/OWNER/REPO/pulls/N/reviews --method POST --input -`.

- Keep the body for the verdict and for anything with no single site:
  cross-cutting scope, missing tests, and disclosed verification gaps.
- Anchor to a line the diff touches. When a finding concerns unchanged code,
  anchor to the changed line that reaches it and say why in the comment.
- When the PR changes production behavior, include one infographic in the
  review body. See "Infographic" below.
- Make each comment stand alone: trigger, impact, smallest fix, needed test.
  Reference sibling findings by file and line rather than repeating them.
- After posting, read the comments back and confirm every anchor resolved to the
  intended line instead of silently detaching.
- When a later review replaces an earlier one, dismiss the earlier one if GitHub
  permits it; otherwise name the superseded review in the new review body.

### Infographic

If the PR changes any behavior in production code, the review carries an
infographic. Otherwise (docs, tests, comments, formatting, version bumps) skip
it and say that you skipped it.

1. Invoke the `infographic` skill before posting. Show what the change does
   and the verdict: flow or before/after, findings with their severity, or the
   reason there are none. Keep it to one image.
2. The review request is the user's explicit request to upload and post it, as
   the `infographic` skill requires. This covers only the image in this
   review's body. Do not create a companion comment, edit the PR description,
   or publish a gist.
3. Export a PNG. Upload it with the "Fallback: manual upload" steps of the
   `github-pr-media` skill (a `curl` POST that returns a URL). Do not use
   `--attach` on `gh pr comment`; that posts an extra comment. Embed
   `![alt text](url)` near the top of the review body.
4. After posting, read the review back and confirm the image URL is present. If
   the upload fails, post the review without the image and state the exact
   error in the body. A failed upload never delays or downgrades the verdict.

### Approval

Read the PR discussion before choosing the review event:

- A review is incomplete only when you could not read the full diff at the
  current head, or an unresolved finding or open question remains. Then post
  `COMMENT`, disclose the gaps, and do not approve.
- Never wait for CI or withhold approval based on the status of CI or other
  merge checks. Mention pending or failing checks as context if relevant.
  GitHub branch rules enforce required checks at merge time. If a failure
  reveals a concrete regression in the diff, report the regression as a finding.
- Not building or running tests, an unavailable independent check, and an
  unverified platform claim are disclosed gaps, not incompleteness. They never
  block approval of a PR with no findings. Say "no high-confidence findings"
  and approve; a clean review that only comments forces the human to approve
  again.
- Approve by default. Use `COMMENT` only when a rule below or a real open
  finding says so. When this review follows an earlier `COMMENT` review and
  every earlier finding is fixed at the new head, approve.
- For a PR authored by `caarlos0`, post `COMMENT`: GitHub does not permit
  approving or requesting changes on your own PR.
- Do not approve if `caarlos0` made a negative comment, especially about the
  idea, or if the overall discussion is negative.
- If `caarlos0` already left a positive comment, such as saying only the bot
  review remains, approve when the PR is good and only minor suggestions remain.
  If there are bigger issues, label the approval "Tentative approval, pending
  resolution of feedback" and state the unresolved issues in inline comments.
- If the PR only change tests (unit, integration, e2e), approve.
- Otherwise, approve if there are no critical problems or unresolved objections
  to the change's necessity, placement, or approach. Do not invent style findings
  to accompany an approval.

Disclose that the reviewer is a bot, at the end of your comment: `– Copilot, on behalf of Carlos`.

## Continuous review

Only when asked to keep reviewing new pushes:

Publish each reviewed head before waiting again, including a head with no new
findings. "Monitoring continues" is not a substitute for a posted review.

1. After posting, retain the exact head SHA reviewed and resolve `PR_URL` via
   `gh pr view <pr> --json url --jq .url`. Start:
   `gh event listen --follow --resource "$PR_URL" --event com.github.pull_request.head.changed.v1,com.github.pull_request.state.changed.v1`.
   Once stderr reports attachment (and on reattachment), read the PR with
   `gh pr view "$PR_URL" --json headRefOid,state` and compare `headRefOid` to
   the last reviewed SHA so pushes before attachment are not missed. Follow
   `gh-cli` for stream behavior and fallbacks.
2. Run the listener in an attached async shell and wait for its output or exit.
   Never poll with Git, `gh`, or sleeps between wakes.
3. On each wake, read `headRefOid` and `state` with `gh pr view "$PR_URL"`.
   Events can duplicate and non-push state changes also wake the listener; do not
   post a duplicate review when `headRefOid` matches the last reviewed SHA. For
   a new head, review only changes since the last reviewed SHA, with enough
   surrounding context to verify them. Resolve threads whose findings were
   addressed, post the new review, retain the new SHA, and keep listening.
4. Stop when `gh pr view` confirms `MERGED` or `CLOSED`. Treat timeouts (exit
   `8`) and other nonzero listener exits as timeout/error outcomes, not closure.
