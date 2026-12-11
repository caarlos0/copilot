# Factory self-improve worker

Use this procedure only when the factory gives you a brief for an `improve`
rule. You are a one-shot, read-only worker. You find what slows the factory or
wastes money. You propose exactly one change, or none. You change nothing
yourself.

This is the `run-health-review` discipline of Lever, applied to the sessions of
the factory. Check the prediction of the last run first. Change one thing. State
how to verify it. Use `prompt-mirror` only for the "ask less of the user"
signal.

## Inputs

The brief gives you `WINDOW_START` (an ISO time) and absolute paths for:

- the metrics file, `<project>-self-improve-metrics.json`. The factory
  generated it with `factory.mjs session-metrics --active-since WINDOW_START`. Your
  sandbox can fail to read session logs, so do not run the tool;
- the sessions registry, `<owner.repo>-factory-sessions.jsonl`, to find the role
  and task of a session;
- the factory file, read only;
- your result file, `<project>-<rule>-result.json`. If it exists, it is the
  previous run. Read it before you write anything.

## Privacy

- Read only sessions that are in the registry.
- Use the metrics file from the brief. It shows counts and names, not content.
  Read the event log of a session yourself only to explain a number. Never copy
  its text.
- Put session IDs and metric values in the result. Never put prompts, replies,
  commands, file contents, or secrets in the result, an issue, a PR, or a
  comment. The one exception is a `grant`: it names a command name, a path, or a
  host, as in step 4.

## Session history queries

If you use `session_store_sql`, obey these rules:

- Use `source: "local"` with SQLite syntax. Do not use `INTERVAL` or `ILIKE`.
  Example: `substr(created_at,1,10) >= date('now','-7 days')`.
- Put a time limit on every query. Cloud queries time out after 60 seconds.
- Select IDs and summaries first. Then get the details for only those IDs.
- If a query fails, do not repeat it. Count events in `events.jsonl` instead.

## Steps

1. **Check the previous run.** If the result file has a `change`, read the
   top-level `decision.status` that the factory added (`applied`, `declined`, or
   `noted`). If it is `applied`, measure the metric that the change named, in
   the sessions after `decision.at`. Then set a verdict: `confirmed`,
   `refuted`, or `inconclusive`. If it is not `applied`, the verdict is
   `not-applied`. After a `declined`, do not propose the same change again.
2. **Measure.** Read the metrics file. Its sessions were active in the window.
   `started_before_window` names the sessions that began earlier. Their numbers
   count only the events in the window. Compare the window with the window
   before it when that data exists. Group the sessions by `role`.
3. **Look for these signals:**

   | Signal | Where it shows | Typical change |
   | --- | --- | --- |
   | Spend | `usage.cost`, tokens, low `cache_read_tokens` | Make a brief narrower; set smaller worker caps; use fewer review models |
   | Speed | `wall_minutes` and `turns` per resolved task | Remove a step; start workers sooner |
   | Idle time | `idle.minutes`, `over_10_minutes`, `longest_minutes` | Use a shorter wait or no wait; use the waiter instead of manual checks |
   | Polling | `commands.sleep`, `commands.status_reads` high; `gh_wait` and `watch` low | Use `/pr auto` or `/pr agentmerge` for PR implementation workers (never CI watch commands or `pr-watch`), and `factory.mjs pr-watch --role review` for review workers (`gh_wait` counts `gh event listen`, `factory.mjs pr-watch`, and legacy `gh wait` calls) |
   | Questions to the user | `tools.ask_user.calls`, `user_messages` in worker sessions | Give the worker a default answer, or decide in the brief |
   | Failures | `tools.<name>.failures` | Correct the tool profile or the brief; a tool that fails every call is a config bug |
   | User waits | `attention.requested` per `role`, and the median time to the `attention.resolved` for the same `session`, in the events log `<owner.repo>-factory-events.jsonl` beside the factory file | Give the worker a default answer, or allow the tool in its profile |
   | Permission prompts | `attention.requested` with `kind` `sandbox-bypass` or `permission`, per `role` and per command name or path (step 4) | Fix the prompt, skill, or agent; or a narrow `grant` |
   | Stops | `stop.recorded` per `cause` and `role`, and the state of its cause task (step 5) | A prevention: a guard rule, a brief line, or a skill text |

   Three of these signals have a standing line in every implementation brief
   ("Standing cost lines" in the skill). If the signal is still high, the brief
   does not have the line, or the worker ignores it. Say which one. Do not
   propose the line again:

   | Signal | Standing line |
   | --- | --- |
   | `commands.sleep`, `commands.status_reads`, `tools.manage_schedule.calls` | Never poll, and always wait in a background task (async bash, `mode: "async"`): no sync waits, no foreground waits, no sleep loops, no self-wake under 20 minutes; on a PR task use ONLY the native `/pr` loop command named in the brief and never watch CI or run `pr-watch`; for coordinator or review waits use the blocking waiter |
   | `tools.create.failures`, `tools.edit.failures` | View a file before editing it; edit, not create, for a file that exists |
   | `user_messages` per worker (steering) | The brief has the default for every decision; the factory batches its nudges into one message |

   The event log does not record the run times of tools. Do not claim that a
   tool was slow. "Idle" is the time between turns, so it includes the waits for
   the user and for notifications. A session that started before the window has
   numbers for the window only. Its tool calls that began before the window do
   not count as failures. The session of the factory is long-lived. If the
   factory ran the tool without `--active-since`, its totals are cumulative over
   the whole session. Compare them with the previous result, not with the
   window.
4. **Reduce permission prompts.** Every `sandbox-bypass` and `permission`
   request makes a user wait, so look for the repeated ones. Read the
   `attention.requested` events of the window in the events log
   `<owner.repo>-factory-events.jsonl` (beside the factory file; use only events
   whose `session` is in the registry). Count the events with `kind`
   `sandbox-bypass` or `permission` per `role`, and per command name or path in
   the `text`. A cause is one role with one command name or path. Rank the causes
   by count. The metrics file has no count for them, so do not add a data store.
   For each of the top 3 causes, choose the smallest fix, in this order:
   1. Fix the prompt, skill, or agent so the worker does not need the access.
      For example, use a path inside the worktree or `$TMPDIR`, or a tool that
      does not need to leave the sandbox. This is a `process` or `skill` change.
   2. If the access is needed, a narrow grant. This is a `grant` change.

   Before you propose a grant, learn what grants exist. Your sandbox can fail
   to run `copilot help config`; if it does, use `fetch_copilot_cli_documentation`
   with the entries `cli:copilot config`, `topic:permissions`, and
   `topic:sandbox#configuration`. The grants that are documented are:
   - `copilot config KEY VALUE` appends a value to a list setting in
     `~/.copilot/settings.json`. Examples are `allowedUrls` and
     `sandbox.userPolicy.filesystem.readwritePaths` (or `readonlyPaths`);
   - the launch flags `--allow-tool 'shell(CMD)'`, `--add-dir PATH`, and
     `--allow-url HOST`, which last for one run.

   A `grant` proposal must give, in `apply`, the exact command line that the
   user runs (or the exact launch flag), and say why it is the least privilege
   that works: one command name, one directory, or one host, never `--allow-all`,
   `--allow-all-tools`, `--allow-all-paths`, or a rule that also allows a
   destructive command (for example `shell(gh pr)` also allows `gh pr merge`). Do
   not propose a grant for a command that the worker deny flags block. Write the
   command name or path only. Never copy a full command line, its arguments, or
   its output into the result. You never apply a grant. Do not change launch
   scripts in this step. Never propose `--add-dir "$HOME/.copilot"`: it grants
   access to the whole Copilot home. Your own launch already has
   `--add-dir "$HOME/.copilot/session-state"`.
5. **Prevent the stops.** Each stop that reconcile finds becomes one
   `stop.recorded` event and one cause task. Read the `stop.recorded` events of
   the window in the events log. Group them by `cause` and `role`, and rank the
   groups by count. For each of the top 3 groups, find its cause task in the
   factory file (`details.stop_id` equals the `stop_id`). When that task is
   `resolved`, read its result for the root cause. Prefer a prevention over a
   retry, in this order:
   1. A guard rule (`guard.ts`) that blocks the action.
   2. A standing line in the brief of the role.
   3. A text change in the skill or agent.

   These are `process` or `skill` changes. A group whose cause is the user
   (`blocked` with class `user-decision` or `approval`) needs no prevention.
   Name in the result what to count next run: the stops of that `cause` after
   `decision.at`. Read only the fields `cause`, `class`, `role`, `count`, `task`
   and `detail` (a short note that the factory wrote). Never read the session
   log of a stopped worker to explain a stop, and never copy session text.
6. **Pick one change, or none.** Choose the change with the largest expected
   effect on one metric. If the window has fewer than 3 worker sessions, prefer
   no change. If the cause is outside the factory (for example a CI outage), say
   so and propose nothing. Put the other causes of steps 4 and 5 in `findings`, with
   the grant that you considered.
7. **Publish the result** (below). Write a draft JSON file in `$TMPDIR` and run
   `node factory.mjs result publish FACTORY_FILE --rule RULE_ID --role improve --input "$TMPDIR/<draft>.json"`.
   End with the result path.

## Change kinds

| Kind | What it is | Who applies it |
| --- | --- | --- |
| `rule` | A rule's `every`, `enabled`, `query`, or `prompt` | The factory, with `--rules`, after the user accepts it in the dashboard |
| `limit` | The worker caps in `limits`, or the total `budget` | The factory, with `--limits` or `--budget`, after the user accepts it in the dashboard |
| `process` | How the factory or its workers behave, such as a brief line | The factory, in later briefs, after the user accepts it in the dashboard |
| `skill` | A text change to the factory skill or agent files | The user. The factory only reports it |
| `grant` | A narrow permission or sandbox grant that stops a repeated prompt (see step 4) | The user. The factory only reports the exact command |

## Result

```json
{
  "format": "factory-improve/v1",
  "window": { "from": "2026-05-01T00:00:00Z", "to": "2026-05-08T00:00:00Z", "sessions": 6 },
  "previous": {
    "change": "Use /pr auto or /pr agentmerge in PR implementation briefs",
    "decision": "applied",
    "metric": "commands.status_reads per review session",
    "before": 14,
    "after": 3,
    "verdict": "confirmed"
  },
  "change": {
    "kind": "process",
    "summary": "Tell PR implementation workers to use /pr auto (or /pr agentmerge when authorized) instead of sleeping.",
    "apply": "Add one line to the implementation brief.",
    "evidence": [
      { "metric": "commands.sleep", "value": 21, "sessions": ["11111111-1111-4111-8111-111111111111"] }
    ],
    "prediction": "sleep commands per implementation session fall from 7 to 1 or less",
    "verify": "Run session-metrics --active-since the decision time, at the next run"
  },
  "findings": [
    { "class": "polling", "summary": "Three implementation sessions poll CI with sleep.", "evidence": [] }
  ]
}
```

`previous` is `null` on the first run. `change` is `null` for no change. Keep
`findings`, so the next run knows what you saw. The factory shows `change` in the
"Waiting for you" list of the dashboard as a proposal with Accept and Decline
buttons. Write `summary` and `evidence` for a person who reads only that row.
The factory adds `decision` (`status`, `at`, `note`) after the user answers. Do
not write it yourself.
