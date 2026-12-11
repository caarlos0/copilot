// The one factory command. Each subcommand loads its module only when it runs, so a hook pays no
// start cost for the CLIs it does not use. `bun run build` bundles this file to factory.mjs.

type Main = (argv: string[]) => unknown;
type Command = () => Promise<{ main: Main }>;

const commands: Record<string, Command> = {
  write: () => import("./tasks.ts"),
  brief: () => import("./brief.ts"),
  owner: () => import("./owner.ts"),
  broker: () => import("./broker.ts"),
  result: () => import("./result.ts"),
  reconcile: () => import("./reconcile.ts"),
  release: () => import("./release.ts"),
  serve: () => import("./serve.ts"),
  worktree: () => import("./worktree.ts"),
  "worker-name": () => import("./worker-name.ts"),
  shot: () => import("./shot.ts"),
  archive: () => import("./archive.ts"),
  "session-metrics": () => import("./session-metrics.ts"),
  "pr-watch": () => import("./pr-watch.ts"),
  land: () => import("./land.ts"),
};

const workerCommands: Record<string, Command> = {
  launch: () => import("./launch.ts"),
  rename: () => import("./rename.ts"),
};

const hooks: Record<string, Command> = {
  guard: () => import("../../hooks/guard.ts"),
  attention: () => import("../../hooks/attention.ts"),
  stop: () => import("../../hooks/stop-hook.ts"),
  "pr-title": () => import("../../hooks/pr-title.ts"),
};

const usage = `Run a factory command.

Usage: node factory.mjs COMMAND [ARGS]

Commands:
  write FILE [OPTIONS]      Create or update a factory.json file (node factory.mjs write --help)
  brief FILE [OPTIONS]      Generate a worker brief and private worker instructions
  owner claim|release|status
                            Claim, release, or inspect the factory owner lock
  broker wait|emit|cursor|armed
                            Wait for events, emit them, read the cursor, check the waiter
  result publish|apply      Validate/publish a worker result or apply it to a task
  reconcile FILE            Sweep a factory file and print findings
  release FILE (--task ID | --rule ID) [OPTIONS]
                            Release eligible worker panes and worktrees
  serve                     Serve the dashboard
  worktree create|delete|path
                            Manage the worktree of a task
  worker launch|rename      Launch a worker in Rex or rename a running worker
  worker-name               Print the name of a worker
  shot                      Screenshot the dashboard
  archive clean FILE        Delete old task artifacts
  session-metrics FILE      Count the events of the factory sessions
  pr-watch                  Watch a pull request for review (head/state via gh event)
  land verify FILE --task ID
                            Verify a PR or local landing and resolve the task as merged
  hook guard|attention|stop|pr-title
                            Run a Copilot hook (the payload comes on stdin)

Every command takes --help.
Exit: 2 for invalid usage.`;

const workerUsage = `Manage factory workers.

Usage: node factory.mjs worker COMMAND [ARGS]

Commands:
  launch FILE [OPTIONS]     Preflight, reserve, and launch a worker in Rex
  rename FILE --task ID --role ROLE [--name NAME] [--dry-run]
                            Rename a running worker tab and Copilot session

Every command takes --help.
Exit: 2 for invalid usage.`;

async function main(argv: string[]) {
  const [name, ...rest] = argv;
  if (name === undefined || name === "-h" || name === "--help") {
    (name === undefined ? console.error : console.log)(usage);
    process.exitCode = name === undefined ? 2 : 0;
    return;
  }
  if (name === "worker") {
    const [sub, ...args] = rest;
    if (sub === undefined || sub === "-h" || sub === "--help") {
      (sub === undefined ? console.error : console.log)(workerUsage);
      process.exitCode = sub === undefined ? 2 : 0;
      return;
    }
    const load = Object.hasOwn(workerCommands, sub) ? workerCommands[sub] : undefined;
    if (!load) {
      console.error(`Unknown worker command "${sub}". Use ${Object.keys(workerCommands).join(", ")}.`);
      process.exitCode = 2;
      return;
    }
    await (await load()).main(args);
    return;
  }
  if (name === "hook") {
    const [hook, ...args] = rest;
    const load = hook && Object.hasOwn(hooks, hook) ? hooks[hook] : undefined;
    if (!load) {
      console.error(`Unknown hook "${hook ?? ""}". Use guard, attention, stop or pr-title.`);
      process.exitCode = 2;
      return;
    }
    await (await load()).main(args);
    // The attention and pr-title hooks must not keep the process alive.
    if (hook === "attention" || hook === "pr-title") process.exit(0);
    return;
  }
  const load = Object.hasOwn(commands, name) ? commands[name] : undefined;
  if (!load) {
    console.error(`Unknown command "${name}".\n\n${usage}`);
    process.exitCode = 2;
    return;
  }
  await (await load()).main(rest);
}

await main(process.argv.slice(2));
