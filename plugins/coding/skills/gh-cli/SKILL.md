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

## Pull request event stream (`gh event listen`)

`gh event listen` is a preview feature available only on enabled `github.com`
accounts. Run one listener per target as with CI watchers, and keep
`gh pr checks --required --watch --fail-fast` for required CI.

Resolve a PR number or the current branch to a full URL first:

```bash
PR_URL="$(gh pr view [PR] --json url --jq .url)"
```

Watch PR head, review, and state changes covered by the stream:

```bash
gh event listen --follow --resource "$PR_URL" \
  --event com.github.pull_request.head.changed.v1,com.github.pull_request.review.submitted.v1,com.github.pull_request.state.changed.v1
```

Watch for merge confirmation (state changes only):

```bash
gh event listen --follow --resource "$PR_URL" \
  --event com.github.pull_request.state.changed.v1
```

- **State reads:** Read the PR with `gh pr view "$PR_URL"` once stderr reports
  attachment (and on reattachment) and on each wake. Event delivery is a wake
  signal, not a state verdict. Stop on `MERGED` or `CLOSED` (`CLOSED` is an
  unsuccessful merge).
- **Stream semantics:** Stdout emits thin CloudEvent JSONL. Without `--follow`,
  the command exits after one event; `--follow` keeps streaming until stopped or
  `--timeout` expires (exit `8`). Events can duplicate, and there is no replay
  for changes that happened before attachment or while disconnected.
- **Scope:** Only subscribed PR events wake the listener. There is no
  default-branch commit wait or arbitrary metadata-change event.
- **Errors or unsupported stream:** Report why `gh event listen` failed, do one
  state read with `gh pr view`, and rely only on an already authorized future
  pass. Do not start a new polling loop.
