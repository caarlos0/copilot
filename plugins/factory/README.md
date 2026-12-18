# factory

A task factory for Copilot. Each task has a GitHub issue or runs as a local
branch task. Workers run as tabs in your Rex session. A dashboard shows the
state of every task.

## How it works

The `factory:general` coordinator delegates all work to Copilot workers in Rex
tabs and records every task in `<owner.repo>-factory.json` under
`~/.local/state/copilot-factory/`. Workers write atomic result files and wake
the coordinator through typed broker events, with a 5-minute reconcile sweep as
backstop. Lever's `autonomy-dial` gates merges, abnormal stops create
root-cause tasks, and human prompts go straight to the dashboard.

Editable source: [docs/how-it-works.html](docs/how-it-works.html).

### Task lifecycle and merge authority

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/figures/01-task-flow-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/figures/01-task-flow-light.png">
  <img alt="Task lifecycle from initial through investigation, implementation, review, and resolved, with blocked as a side state and Lever autonomy-dial controlling merge authority." src="docs/figures/01-task-flow-light.png">
</picture>

### Coordinator, Rex workers, and single-file state

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/figures/02-coordinator-workers-state-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/figures/02-coordinator-workers-state-light.png">
  <img alt="Ownership boundaries between the factory:general coordinator, the single factory.json tracker, Rex worker tabs in one session, and the local flowchart dashboard." src="docs/figures/02-coordinator-workers-state-light.png">
</picture>

### Event broker, Jidoka stops, and human attention

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/figures/03-broker-stops-attention-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/figures/03-broker-stops-attention-light.png">
  <img alt="Three event paths: workers emit validated broker events to wake the single async waiter with a 5-minute reconcile backstop; abnormal stops create cause tasks and improve proposals; attention hooks route human prompts directly to the dashboard." src="docs/figures/03-broker-stops-attention-light.png">
</picture>

## Install

You need Rex and [github/lever](https://github.com/github/lever). The factory
uses the skills and templates of Lever. It does not bundle copies.

```sh
copilot plugin marketplace add github/lever
copilot plugin install lever@lever
copilot plugin marketplace add caarlos0/copilot
copilot plugin install factory@caarlos0
```

Install the `coding` plugin too. The agent preloads its `stop-slop` skill.

## Agents

Start the factory in a Rex session with `copilot --agent factory:general`.

| Agent | Use it to |
| --- | --- |
| `general` | Accept work, create tasks, start and watch workers, and report. It never does the work itself |

The agent preloads its private `lifecycle` skill, and the Lever skills
`autonomy-dial` and `progress-contract`.

## Dashboard

Run the server from the directory of the `lifecycle` skill:

```sh
node factory.mjs serve
```

The dashboard shows an animated flowchart. You can move a task to an earlier
state, unblock it, or resolve it, with a comment for the factory. The dashboard
does not stop workers. It does not merge or grant authority.

The server also reconciles every active factory with Rex every 5 seconds
(`--reconcile-every`, `0` turns it off). It closes worker records whose pane is
gone (after two sweeps in a row), releases panes and worktrees of finished
work, and wakes a coordinator that has no waiter. Anything that needs a
decision reaches the coordinator once, as a `reconcile.findings` event. While
the server runs, the broker skips its 5-minute `reconcile.due` backstop.

## Skills

The `lifecycle` skill holds the procedure of the factory. The agent preloads
it. You cannot call it yourself.

Each factory can keep its own prompts in `<project>-factory-rules.md` beside
its state file. The coordinator and workers read `## Active rules`; the
coordinator tracks approved edits under `## Change log`. Self-improve runs
with `--yolo --no-sandbox` but is proposal-only: it cannot authorize changes
to the plugin or factory settings. New PRs are ready for review by default,
subject to Lever authority; drafts require an explicit operator request.

A review of a PR the factory did not open runs once, as `copilot -p`. The
dashboard server applies the result and resolves the task, and the tab closes
when the reviewer exits. Ask for an interactive reviewer, or for it to keep
reviewing new heads, to change that (`--review-session interactive|follow`).

## Develop

The code is TypeScript. Users need only Node. From this directory:

```sh
bun install --frozen-lockfile
bun run typecheck
bun run build
```

Edit the `.ts` files, then build. The build writes two `.mjs` bundles
(`factory.mjs` and `dashboard.mjs`). Never edit them by hand. Use the Bun
version in `.bun-version`. From the repository root, run
`node --test plugins/factory`.
