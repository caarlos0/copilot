# coordination

Coordinator agents that run Copilot workers in Rex panes. Each worker gets its
own git worktree. A task board shows the state of the work.

## How it works

A coordinator stays in its own pane and starts each worker in a background Rex
tab with its own git worktree. Workers write atomic result files, and
`coordinator.mjs wait` wakes the coordinator without polling. The coordinator
validates updates into one handoff file with `coordinator.mjs handoff`, and
`coordinator.mjs serve` shows that same file in the task board.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/01-coordinator-workers-dark.png">
  <img src="docs/01-coordinator-workers-light.png" alt="A coordinator stays in its own pane, holds a single-writer lock, writes task briefs and startup instructions, and launches each worker in a background Rex tab inside a shared session with its own git worktree.">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/02-state-wait-board-dark.png">
  <img src="docs/02-state-wait-board-light.png" alt="Workers write atomic result files in the state directory. coordinator.mjs wait watches parent directories and compares SHA-256 hashes against a cursor without polling, waking the coordinator to update the validated handoff via coordinator.mjs handoff. coordinator.mjs serve reads that handoff directly on 127.0.0.1:8765 for board.html.">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/03-roles-lifecycle-dark.png">
  <img src="docs/03-roles-lifecycle-light.png" alt="Comparison of coordination:implement, coordination:review, and coordination:general across Rex session, worker launch, authority boundaries, and pane release rules.">
</picture>

Open [docs/how-it-works.html](docs/how-it-works.html) for the editable source.

## Install

You need Rex and a Rex session. Rex installs its own skill in
`~/.agents/skills/`, and Copilot finds it there.

```sh
copilot plugin marketplace add caarlos0/copilot
copilot plugin install coordination@caarlos0
```

Install the `coding` plugin too. Coordinators start `coding` workers, and the
agents preload its `stop-slop` skill.

## Agents

Start one with `copilot --agent coordination:<name>`.

| Agent | Use it to |
| --- | --- |
| `general` | Run workers for any parallel task |
| `implement` | Run implementation workers in the Rex session `work`. It owns validation, blockers, and authorized commits, pushes, and pull requests |
| `review` | Run read-only review workers in the Rex session `reviews`. It tracks reviewed heads and GitHub publication. It never fixes code or merges |

A coordinator keeps its own pane and gives the work to workers. Workers save
cumulative result files. The coordinator keeps handoff files in
`~/.local/state/copilot-coordinator/`.

Review workers run a `review` command for your own pull requests. That command
comes from your machine setup, not from this plugin.

## Skills

The `coordinator` skill holds the shared worker lifecycle. The agents preload
it. You cannot call it yourself.

## Task board

Run the board server from the directory of the `coordinator` skill:

```sh
node coordinator.mjs serve
```

One server shows all runs.

## Develop

The code is TypeScript. Users need only Node. From this directory:

```sh
bun install --frozen-lockfile
bun run typecheck
bun run build
```

Edit the `.ts` files, then build. The build writes the `.mjs` bundles
(`coordinator.mjs` and `board-data.mjs`). Never edit them by hand. Use the Bun
version in `.bun-version`. From the repository root, run
`node --test plugins/coordination`. Read [AGENTS.md](AGENTS.md) for the rules.
