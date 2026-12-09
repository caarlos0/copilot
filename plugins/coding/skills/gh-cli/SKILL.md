---
name: gh-cli
description: Use gh for PRs, CI checks, workflow logs, reviews, and merges.
user_invocable: true
---

# GitHub CLI

## Monitoring and CI results

Start one native watcher per target when this session owns continuous
monitoring. Coordinator-assigned one-shot workers and finite scheduled passes
take bounded snapshots and report pending checks without starting watchers or
schedules.

For PR merge blockers:

```bash
gh pr checks NUMBER -R OWNER/REPO --required --watch --fail-fast
```

- Run the watcher in an attached async shell or a single synchronous wait.
  Preserve stdout, stderr, and the exit code: do not pipe through `head`/`tail`
  or append `|| true`. Never wait with `sleep` loops.
- `gh run watch RUN_ID -R OWNER/REPO --exit-status --compact` waits for the
  entire run and has no `--fail-fast`. Use it when you need the whole run, not
  as a substitute for required-check watching.
- `--watch` and `--json` are incompatible. In plain output, exit `8` means
  pending checks. With `--json`, exit `0` proves the fetch succeeded, not that
  checks passed; inspect each check's `bucket`.
- Cancelled or missing checks are not passes. Watch mode can exit `0` with
  cancelled checks, and `--fail-fast` ignores cancellations. "No checks
  reported" or "no required checks reported" requires checking the PR head,
  workflow triggers, and base-branch rules. Do not drop `--required` after an
  error.

## Failure recovery and state checks

- `gh api` has no `-R` flag; put `OWNER/REPO` in the endpoint path. Passing
  `-f` or `-F` switches the method to `POST` unless you pass `--method GET`.
- Distinguish rate limits, permission errors, and server or network failures
  from the response. A `403` can be a rate limit (keep rate-limit headers and
  `Retry-After`), and a `504` does not prove its cause. Treat failed fetches as
  blocked or pending, never as empty or passing.
- A timeout or 5xx on a write leaves its outcome unknown. Read the target
  before retrying so you do not duplicate a comment, review, or mutation. If
  that read fails, report the unknown outcome instead of retrying.
- When a job fails inside a still-running workflow, `gh run view --log-failed`
  can refuse. Fetch that completed job's log via `gh api`:

```bash
gh api repos/OWNER/REPO/actions/jobs/JOB_ID/logs
```

- Record the PR head SHA and run attempt. After a push, rerun, base update, or
  merge-queue entry, recheck the new head and run IDs; merge-queue runs can
  test a different SHA than the PR head.
- Auto-merge enabled and merge-queue entry are not merged states. Confirm
  completed merges with `gh pr view NUMBER -R OWNER/REPO --json headRefOid,state,mergedAt,mergeStateStatus,reviewDecision,autoMergeRequest`.

## Custom `gh wait` extension

Check that `gh wait` is installed (`gh wait --help`) before use. It checks on
start, then every 30 seconds, and prints nothing while waiting. Run one watcher
per target as with CI watchers.

- **Targeting:** There is no `-R` flag. Pass a full PR URL or set
  `GH_REPO=OWNER/REPO` for another repository.
- **Snapshots:** PR mode (`gh wait NUMBER`) compares snapshots, not an event
  stream. Check current PR state before starting: prior changes do not wake it,
  and it can miss changes reverted between polls. It reads all review pages.
- **Default-branch baseline:** With no argument on the default branch, `gh wait`
  waits for the remote head to differ from local `HEAD` at startup (including
  ahead or diverged states). It does not fetch, pull, or update the checkout;
  update local `HEAD` before starting another wait. Detached `HEAD` requires an
  explicit PR.
- **`--merge`:** `gh wait --merge [PR]` ignores other changes, succeeds only
  when the PR is merged (including already merged), and fails if closed without
  merging. With no argument it targets the current branch's PR, even on the
  default branch.
- **Output and exit codes:** Prints one tab-separated `EVENT<TAB>URL` line
  (`changed`, `merged`, `closed`, or `commits`). Without `--merge`, already
  merged or closed PRs return at once. Exits `0` on an event, `1` on
  operational or API/auth/network failure, and `2` on invalid usage.
- **After `changed`:** Read the PR before acting. `changed` covers metadata,
  head/base, draft, and review updates; it does not imply a push, review, or
  approval, and it does not replace required-check watching.
