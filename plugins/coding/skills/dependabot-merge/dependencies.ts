import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";

const exec = promisify(execFile);
export type GitHub = (args: string[]) => Promise<string>;
const github: GitHub = async (args) => {
  const { stdout } = await exec("gh", args, {
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_PAGER: "cat" },
  });
  return stdout;
};

type PullRequest = {
  url: string;
  title: string;
  state: string;
  headRefOid: string;
  baseRefOid: string;
  baseRefName: string;
  isDraft: boolean;
  author: { login: string };
  mergeable: string;
  mergeStateStatus: string;
  files: { path: string }[];
  statusCheckRollup: { name?: string; context?: string; conclusion?: string; state?: string; status?: string }[];
};
const revisionFields = "url,headRefOid,baseRefOid,baseRefName";
const fields = `${revisionFields},title,state,isDraft,author,mergeable,mergeStateStatus,files,statusCheckRollup,body,commits`;

function identity(url: string) {
  const match = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/([1-9]\d*)$/.exec(url);
  if (!match) throw new Error(`Invalid GitHub pull request URL: ${url}`);
  return { repo: `${match[1]}/${match[2]}`, number: match[3], key: `${match[1]}--${match[2]}--${match[3]}` };
}

function sameRevision(saved: PullRequest, current: PullRequest) {
  if (saved.url !== current.url || saved.headRefOid !== current.headRefOid ||
      saved.baseRefOid !== current.baseRefOid || saved.baseRefName !== current.baseRefName) {
    throw new Error(`${saved.url}: head or base changed; collect and review it again`);
  }
}

export function versionChanges(diff: string) {
  const changes: { file: string; removed: string[]; added: string[] }[] = [];
  let current: (typeof changes)[number] | undefined;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) current = undefined;
    if (line.startsWith("+++ b/")) {
      const file = line.slice(6);
      // Keep lockfile contents on disk, not in the model's discovery context.
      if (/(?:^|\/)(?:[^/]*\.lock|[^/]*-lock\.(?:json|yaml)|go\.sum|yarn\.lock|npm-shrinkwrap\.json)$/.test(file)) continue;
      current = { file, removed: [], added: [] };
      changes.push(current);
    } else if (current && line.startsWith("-") && !line.startsWith("---")) {
      current.removed.push(line.slice(1));
    } else if (current && line.startsWith("+") && !line.startsWith("+++")) {
      current.added.push(line.slice(1));
    }
  }
  return changes;
}

export async function collect(directory: string, extraOwners: string[], extraBots: string[], gh: GitHub = github) {
  const owners = [...new Set(["org:goreleaser", "user:caarlos0", ...extraOwners])];
  if (owners.some((owner) => !/^(?:org|user):[\w-]+$/.test(owner))) throw new Error("Owners must use org:NAME or user:NAME");
  const bots = ["app/dependabot", "app/renovate", "app/pre-commit-ci", ...extraBots];
  if (bots.some((bot) => !/^(?:app\/)?[\w-]+$/.test(bot))) throw new Error("Invalid bot login");
  await mkdir(directory); // A new directory prevents overwriting reviewed revisions.
  const urls = new Set<string>();
  for (const owner of owners) {
    const query = `${owner} is:pr is:open draft:false ${bots.map((bot) => `author:${bot}`).join(" ")}`;
    const pages: { total_count: number; incomplete_results: boolean; items: { html_url: string }[] }[] = JSON.parse(await gh([
      "api", "--method", "GET", "search/issues", "--paginate", "--slurp", "-f", "per_page=100", "-f", `q=${query}`,
    ]));
    if (!pages.length || pages.some((page) => page.incomplete_results || page.total_count > 1000) ||
        pages.reduce((count, page) => count + page.items.length, 0) !== pages[0].total_count) {
      throw new Error(`${owner}: incomplete search results; narrow discovery before continuing`);
    }
    for (const page of pages) for (const item of page.items) urls.add(item.html_url);
  }
  for (const url of urls) {
    const { key } = identity(url);
    const pr: PullRequest = JSON.parse(await gh(["pr", "view", url, "--json", fields]));
    const diff = await gh(["pr", "diff", url, "--color=never"]);
    const current: PullRequest = JSON.parse(await gh(["pr", "view", url, "--json", revisionFields]));
    sameRevision(pr, current);
    const snapshot = join(directory, `${key}.json`);
    const patch = join(directory, `${key}.diff`);
    await writeFile(snapshot, JSON.stringify(pr), { flag: "wx" });
    await writeFile(patch, diff, { flag: "wx" });
    console.log(JSON.stringify({
      url, head: pr.headRefOid, title: pr.title, author: pr.author.login,
      mergeable: pr.mergeable, mergeState: pr.mergeStateStatus,
      files: pr.files.map((file) => file.path),
      changes: versionChanges(diff),
      checks: pr.statusCheckRollup.map((check) => ({
        name: check.name ?? check.context, state: check.conclusion || check.state || check.status,
      })),
      snapshot, patch,
    }));
  }
}

type Check = { name: string; bucket: string; state: string };
async function requiredChecks(url: string, repo: string, base: string, gh: GitHub) {
  const rules: { type: string; parameters?: { required_status_checks?: { context: string }[] } }[] = JSON.parse(
    await gh(["api", `repos/${repo}/rules/branches/${encodeURIComponent(base)}`]),
  );
  if (rules.some((rule) => rule.type === "workflows")) {
    throw new Error(`${url}: required workflow rules need manual readiness verification`);
  }
  let protection: { required_status_checks?: { contexts: string[] } };
  try {
    protection = JSON.parse(await gh(["api", `repos/${repo}/branches/${encodeURIComponent(base)}/protection`]));
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes("Branch not protected") || !error.message.includes("404")) throw error;
    protection = {};
  }
  const contexts = [...(protection.required_status_checks?.contexts ?? []), ...rules.flatMap((rule) =>
    rule.type === "required_status_checks" ? rule.parameters?.required_status_checks?.map((check) => check.context) ?? [] : [],
  )];
  if (contexts.length) {
    const checks: Check[] = JSON.parse(await gh(["pr", "checks", url, "--required", "--json", "name,bucket,state"]));
    if (!checks.length) throw new Error(`${url}: required checks are missing`);
    const notReady = checks.filter((check) => !["pass", "skipping"].includes(check.bucket));
    if (notReady.length) {
      throw new Error(`${url}: required checks not ready: ${notReady.map((check) => `${check.name} (${check.state}, ${check.bucket})`).join(", ")}`);
    }
    for (const name of contexts) {
      if (!checks.some((check) => check.name === name)) throw new Error(`${url}: missing required check ${name}`);
    }
  }
}

export async function mergeReviewed(directory: string, urls: string[], dryRun: boolean, gh: GitHub = github) {
  // Validate the entire selection before posting the first approval.
  const selection = await Promise.all([...new Set(urls)].map(async (url) => {
    const id = identity(url);
    const saved: PullRequest = JSON.parse(await readFile(join(directory, `${id.key}.json`), "utf8"));
    if (saved.url !== url || !/^[a-f0-9]{40}$/.test(saved.headRefOid)) throw new Error(`${url}: invalid snapshot`);
    return { url, ...id, saved };
  }));
  let failed = false;
  for (const { url, repo, number, saved } of selection) {
    let approved = false;
    try {
      const current: PullRequest = JSON.parse(await gh(["pr", "view", url, "--json", `${revisionFields},state,isDraft,mergeable`]));
      sameRevision(saved, current);
      if (current.state !== "OPEN" || current.isDraft || current.mergeable !== "MERGEABLE") {
        throw new Error(`${url}: not an open, non-draft, mergeable pull request`);
      }
      const settings: { isArchived: boolean; squashMergeAllowed: boolean; mergeCommitAllowed: boolean } = JSON.parse(
        await gh(["repo", "view", repo, "--json", "isArchived,squashMergeAllowed,mergeCommitAllowed"]),
      );
      if (settings.isArchived) throw new Error(`${url}: repository is archived`);
      const variables = ["-f", `owner=${repo.split("/")[0]}`, "-f", `name=${repo.split("/")[1]}`, "-F", `number=${number}`];
      const queue: { data: { repository: { pullRequest: {
        id: string; isMergeQueueEnabled: boolean; mergeQueue: { configuration: { mergeMethod: string } } | null;
      } } } } = JSON.parse(await gh([
        "api", "graphql", "-f", "query=query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){id isMergeQueueEnabled mergeQueue{configuration{mergeMethod}}}}}", ...variables,
      ]));
      const queueInfo = queue.data.repository.pullRequest;
      const queued = queueInfo.isMergeQueueEnabled;
      if (queued && !["SQUASH", "MERGE"].includes(queueInfo.mergeQueue?.configuration.mergeMethod ?? "")) {
        throw new Error(`${url}: merge queue method is rebase or unknown`);
      }
      await requiredChecks(url, repo, current.baseRefName, gh);
      if (!queued && !settings.squashMergeAllowed && !settings.mergeCommitAllowed) throw new Error(`${url}: no permitted non-rebase merge method`);
      if (dryRun) {
        console.log(JSON.stringify({ url, state: "planned", head: saved.headRefOid, action: queued ? "approve and enqueue" : "approve and merge" }));
        continue;
      }
      await gh(["api", `repos/${repo}/pulls/${number}/reviews`, "--method", "POST", "-f", "event=APPROVE", "-f", `commit_id=${saved.headRefOid}`]);
      approved = true;
      const beforeMerge: PullRequest = JSON.parse(await gh(["pr", "view", url, "--json", revisionFields]));
      sameRevision(saved, beforeMerge);
      if (queued) {
        await gh(["api", "graphql", "-f", "query=mutation($id:ID!,$sha:GitObjectID!){enqueuePullRequest(input:{pullRequestId:$id,expectedHeadOid:$sha}){mergeQueueEntry{id}}}", "-f", `id=${queueInfo.id}`, "-f", `sha=${saved.headRefOid}`]);
      } else {
        await gh(["pr", "merge", url, settings.squashMergeAllowed ? "--squash" : "--merge", "--match-head-commit", saved.headRefOid]);
      }
      const result: { data: { repository: { pullRequest: { state: string; headRefOid: string; mergeQueueEntry: { id: string } | null } } } } = JSON.parse(
        await gh(["api", "graphql", "-f", "query=query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){state headRefOid mergeQueueEntry{id}}}}", ...variables]),
      );
      const pr = result.data.repository.pullRequest;
      if (pr.headRefOid !== saved.headRefOid) throw new Error(`${url}: head changed after mutation; outcome needs inspection`);
      const state = pr.state === "MERGED" ? "merged" : pr.mergeQueueEntry ? "queued" : "unknown";
      if (state === "unknown") throw new Error(`${url}: merge not confirmed; inspect before retrying`);
      console.log(JSON.stringify({ url, state, head: saved.headRefOid, approved }));
    } catch (error) {
      failed = true;
      console.log(JSON.stringify({ url, state: "failed", approved, error: error instanceof Error ? error.message : String(error) }));
    }
  }
  return failed ? 1 : 0;
}

const help = `Usage:
  node dependencies.ts list --output DIR [--owner org:NAME|user:NAME] [--bot LOGIN]
  node dependencies.ts merge --snapshot DIR [--dry-run] URL...

list saves full evidence in a NEW directory and prints compact JSONL.
merge approves and merges/enqueues ONLY URLs reviewed at the saved revision.
--dry-run performs readiness checks without posting approvals or merging.
Owners and bots can be repeated; default scope is goreleaser and caarlos0.
Exit: 0 success (including queued or no matches), 1 operational/partial failure,
2 invalid command syntax. Diagnostics use stderr; item results use stdout.
`;

if (import.meta.main) {
  let parsed;
  try {
    parsed = parseArgs({ options: {
      help: { type: "boolean", short: "h" }, output: { type: "string" }, snapshot: { type: "string" },
      owner: { type: "string", multiple: true }, bot: { type: "string", multiple: true }, "dry-run": { type: "boolean" },
    }, allowPositionals: true });
    if (parsed.values.help) {
      console.log(help);
      process.exit(0);
    }
    const { values, positionals: [command, ...urls] } = parsed;
    if (command === "list" && values.output && !values.snapshot && !values["dry-run"] && !urls.length) {
      await collect(resolve(values.output), values.owner ?? [], values.bot ?? []);
    } else if (command === "merge" && values.snapshot && !values.output && !values.owner && !values.bot && urls.length) {
      process.exitCode = await mergeReviewed(resolve(values.snapshot), urls, values["dry-run"] ?? false);
    } else {
      console.error(help);
      process.exitCode = 2;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = parsed ? 1 : 2;
  }
}
