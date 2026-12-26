/**
 * Remy's and his bots' GitHub actions over the App (src/github.ts), under the names the apps tool and the feed already
 * use for Composio's, so moving GitHub to the App changes where they run and nothing else. An agent gets an action's
 * result. The token stays in the brain.
 */

import { type AppAction, type AppStatus, type ComposioApps, connectionKey, shown } from "./apps.ts";
import { type Dispatch, GitHubError } from "./github-api.ts";
import type { GitHubApp } from "./github.ts";
import { fields } from "./json-fields.ts";
import { stripReserved } from "./untrusted.ts";

/** What one agent may do with GitHub: which repositories, and whether it may change them. */
export interface GitHubGrant { agent: string; repositories: "all" | readonly string[]; access: "read" | "write" }
export const REMY_GRANT: GitHubGrant = { agent: "remy", repositories: "all", access: "write" };

interface Route { method?: "POST" | "PATCH" | "PUT"; path: string; takes?: readonly string[] }
const PAGE = ["per_page", "page"];
const REPO = "/repos/{owner}/{repo}";
const PULL = `${REPO}/pulls/{pull_number}`;
const ISSUE = `${REPO}/issues/{issue_number}`;
/** The actions the App runs, with the arguments GitHub takes for each: in the address for a read, in the body for a change. */
const ROUTES: Record<string, Route> = {
  GITHUB_GET_THE_AUTHENTICATED_USER: { path: "/user" },
  GITHUB_SEARCH_ISSUES_AND_PULL_REQUESTS: { path: "/search/issues", takes: ["q", "sort", "order", ...PAGE] },
  GITHUB_SEARCH_CODE: { path: "/search/code", takes: ["q", ...PAGE] },
  GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER: { path: "/user/repos", takes: ["type", "visibility", "affiliation", "sort", "direction", "since", "before", ...PAGE] },
  GITHUB_GET_A_REPOSITORY: { path: REPO },
  GITHUB_GET_REPOSITORY_CONTENT: { path: `${REPO}/contents/{path}`, takes: ["ref"] },
  GITHUB_LIST_BRANCHES: { path: `${REPO}/branches`, takes: ["protected", ...PAGE] },
  GITHUB_LIST_COMMITS: { path: `${REPO}/commits`, takes: ["sha", "path", "author", "committer", "since", "until", ...PAGE] },
  GITHUB_GET_A_COMMIT: { path: `${REPO}/commits/{ref}`, takes: PAGE },
  GITHUB_LIST_CHECK_RUNS_FOR_A_REF: { path: `${REPO}/commits/{ref}/check-runs`, takes: ["check_name", "status", "filter", ...PAGE] },
  GITHUB_LIST_WORKFLOW_RUNS_FOR_A_REPOSITORY: { path: `${REPO}/actions/runs`, takes: ["actor", "branch", "event", "status", "created", "head_sha", ...PAGE] },
  GITHUB_LIST_JOBS_FOR_A_WORKFLOW_RUN: { path: `${REPO}/actions/runs/{run_id}/jobs`, takes: ["filter", ...PAGE] },
  GITHUB_LIST_PULL_REQUESTS: { path: `${REPO}/pulls`, takes: ["state", "head", "base", "sort", "direction", ...PAGE] },
  GITHUB_GET_A_PULL_REQUEST: { path: PULL },
  GITHUB_LIST_PULL_REQUESTS_FILES: { path: `${PULL}/files`, takes: PAGE },
  GITHUB_LIST_COMMITS_ON_A_PULL_REQUEST: { path: `${PULL}/commits`, takes: PAGE },
  GITHUB_LIST_REVIEWS_FOR_A_PULL_REQUEST: { path: `${PULL}/reviews`, takes: PAGE },
  GITHUB_LIST_REVIEW_COMMENTS_ON_A_PULL_REQUEST: { path: `${PULL}/comments`, takes: ["sort", "direction", "since", ...PAGE] },
  GITHUB_LIST_REPOSITORY_ISSUES: { path: `${REPO}/issues`, takes: ["state", "labels", "assignee", "creator", "mentioned", "milestone", "sort", "direction", "since", ...PAGE] },
  GITHUB_GET_AN_ISSUE: { path: ISSUE },
  GITHUB_LIST_ISSUE_COMMENTS: { path: `${ISSUE}/comments`, takes: ["since", ...PAGE] },
  GITHUB_CREATE_AN_ISSUE: { method: "POST", path: `${REPO}/issues`, takes: ["title", "body", "labels", "assignees", "milestone"] },
  GITHUB_UPDATE_AN_ISSUE: { method: "PATCH", path: ISSUE, takes: ["title", "body", "state", "state_reason", "labels", "assignees", "milestone"] },
  GITHUB_CREATE_AN_ISSUE_COMMENT: { method: "POST", path: `${ISSUE}/comments`, takes: ["body"] },
  GITHUB_ADD_LABELS_TO_AN_ISSUE: { method: "POST", path: `${ISSUE}/labels`, takes: ["labels"] },
  GITHUB_CREATE_A_PULL_REQUEST: { method: "POST", path: `${REPO}/pulls`, takes: ["title", "body", "head", "head_repo", "base", "draft", "issue", "maintainer_can_modify"] },
  GITHUB_UPDATE_A_PULL_REQUEST: { method: "PATCH", path: PULL, takes: ["title", "body", "state", "base", "maintainer_can_modify"] },
  GITHUB_MERGE_A_PULL_REQUEST: { method: "PUT", path: `${PULL}/merge`, takes: ["commit_title", "commit_message", "sha", "merge_method"] },
  GITHUB_CREATE_A_REVIEW_FOR_A_PULL_REQUEST: { method: "POST", path: `${PULL}/reviews`, takes: ["body", "event", "comments", "commit_id"] },
  GITHUB_REQUEST_REVIEWERS_FOR_A_PULL_REQUEST: { method: "POST", path: `${PULL}/requested_reviewers`, takes: ["reviewers", "team_reviewers"] },
  GITHUB_RE_RUN_FAILED_JOBS_FROM_A_WORKFLOW_RUN: { method: "POST", path: `${REPO}/actions/runs/{run_id}/rerun-failed-jobs`, takes: ["enable_debug_logging"] },
};
const covered = (tool: string) => Object.hasOwn(ROUTES, tool);
const isGitHub = (tool: string) => /^GITHUB_/i.test(tool);

const NAME = /^(?!\.{1,2}$)[\w.-]{1,100}$/;
const NOISE = /^(?:node_id|_links|reactions|gravatar_id|performed_via_github_app|.*_url)$/;
const KEEP = new Set(["html_url", "repository_url", "details_url"]);

/** GitHub's answer without the dozens of API addresses it hangs on every object. */
function slim(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(slim);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([key, inner]) => inner !== null && key !== "url" && (KEEP.has(key) || !NOISE.test(key))).map(([key, inner]) => [key, slim(inner)]));
}

/** A file's text, which GitHub sends as base64. */
const words = (content: string) => new TextDecoder().decode(Uint8Array.from(atob(content.replace(/\s/g, "")), (c) => c.charCodeAt(0)));

/** An action this agent wasn't given, or one GitHub can't be asked. It never left the brain. */
export class GitHubRefusal extends Error {
  override name = "AppError";
}

/** Makes the check one action's requests pass right before they leave: whether it was stopped, or its approval withdrawn or used. */
export type GitHubGuard = (tool: string, args: Record<string, unknown>) => Dispatch;

export class GitHubTools {
  constructor(private readonly github: GitHubApp, private readonly grant: GitHubGrant = REMY_GRANT, private readonly guard?: GitHubGuard) {}

  private may(repository: string): boolean {
    return this.grant.repositories === "all" || this.grant.repositories.some((one) => one.toLowerCase() === repository.toLowerCase());
  }

  /** Runs one action and returns GitHub's data; anything else throws. */
  async execute(tool: string, given: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const route = covered(tool) ? ROUTES[tool] : undefined;
    if (!route) throw new GitHubRefusal("Remy can't do that on GitHub yet.");
    if (route.method && this.grant.access !== "write") throw new GitHubRefusal("This agent may only read GitHub.");
    const args = stripReserved(given, "connector");
    const inRepository = route.path.startsWith(REPO);
    if (inRepository && !(NAME.test(String(args.owner ?? "")) && NAME.test(String(args.repo ?? "")))) throw new GitHubRefusal("Name the repository as owner and repo.");
    if (inRepository && !this.may(`${args.owner}/${args.repo}`)) throw new GitHubRefusal("This agent wasn't given that repository.");
    const named = new Set<string>();
    const path = route.path.replace(/\{(\w+)\}/g, (_, key: string) => {
      const value = String(args[key] ?? "").replace(/^\/+/, "");
      const parts = key === "path" ? value.split("/") : [value];
      named.add(key);
      if ((!value && key !== "path") || parts.some((part) => /^\.{1,2}$/.test(part)) || (/_(?:number|id)$/.test(key) && !/^\d{1,20}$/.test(value))) throw new GitHubRefusal(`Give ${key}.`);
      return parts.map(encodeURIComponent).join("/");
    });
    const sent = Object.entries(args).filter(([name, value]) => !named.has(name) && value !== undefined && value !== null);
    const extra = route.method && sent.find(([name]) => !route.takes?.includes(name));
    if (extra) throw new GitHubRefusal(`Remy can't set ${extra[0].replaceAll("_", " ")} there on GitHub yet, so nothing was changed.`);
    const taken = sent.filter(([name]) => route.takes?.includes(name));
    const query = new URLSearchParams(route.method ? [] : taken.map(([name, value]) => [name, Array.isArray(value) ? value.join(",") : String(value)]));
    const search = route.path.startsWith("/search/");
    if (search) query.set("q", this.search(String(args.q ?? ""), route.path === "/search/issues"));
    const { status, data } = await this.github.asHim(route.method ?? "GET", `${path}${query.size ? `?${query}` : ""}`, { signal, before: this.guard?.(tool, args), ...(route.method ? { body: Object.fromEntries(taken) } : {}) });
    if (status >= 300) throw new GitHubError(status, route.path);
    const file = fields(data);
    return slim(this.found(typeof file.content === "string" && file.encoding === "base64" ? { ...file, content: words(file.content), encoding: undefined } : data));
  }

  /** GitHub makes the app search issues and pull requests apart, and an agent with some repositories only searches those. */
  private search(q: string, issues: boolean): string {
    const kind = !issues || /(?:^|\s)(?:is|type):(?:pr|pull-request|issue)\b/i.test(q) ? "" : " is:issue";
    if (this.grant.repositories === "all") return q + kind;
    if (!this.grant.repositories.length) throw new GitHubRefusal("This agent wasn't given any repository.");
    return `${q}${kind} ${this.grant.repositories.map((one) => `repo:${one}`).join(" ")}`;
  }

  private found(data: unknown): unknown {
    if (this.grant.repositories === "all") return data;
    const its = (value: unknown) => {
      const row = fields(value);
      return String(row.full_name ?? fields(row.repository).full_name ?? String(row.repository_url ?? "").split("/repos/")[1] ?? "");
    };
    if (Array.isArray(data)) return data.filter((row) => !its(row) || this.may(its(row)));
    const result = fields(data);
    if (!Array.isArray(result.items)) return data;
    const items = result.items.filter((row: unknown) => this.may(its(row)));
    return { ...result, items, ...(items.length === result.items.length ? {} : { total_count: items.length }) };
  }

  /** As the apps tool runs an action: a refusal comes back in words, and a write whose answer was lost throws. */
  async run(action: AppAction, signal?: AbortSignal): Promise<{ ok: boolean; text: string; data?: unknown }> {
    try {
      const data = await this.execute(action.tool, action.arguments, signal);
      return { ok: true, text: shown(data), data };
    } catch (error) {
      if (error instanceof GitHubRefusal || (error instanceof GitHubError && !error.lost)) return { ok: false, text: error.message };
      if (error instanceof Error && error.name === "SignedOut") return { ok: false, text: "GitHub isn't connected: its sign-in expired. Reconnect GitHub in Settings." };
      throw error;
    }
  }
}

export const ACCOUNT = "github-app";
const OTHER_ACCOUNT = "The account this action was prepared for is no longer available.";
export const gitHubKey = () => connectionKey("github", ACCOUNT);

/** GitHub's one row in Settings while the App is the home's GitHub. */
export async function gitHubStatus(github: GitHubApp): Promise<AppStatus> {
  const { state, login, detail } = github.status();
  const status = state === "connected" ? "connected" as const : state === "unavailable" ? "error" as const : "needs_auth" as const;
  const account = login ? { account: login } : {};
  return { slug: "github", name: "GitHub", status, ...account, ...(status === "error" ? { error: detail } : {}), accounts: [{ key: await gitHubKey(), status, ...account }] };
}

/**
 * The home's connected apps with GitHub served by the App. Before the App has worked once, everything stays with Composio
 * except Connect, which starts the App's sign-in. From then on Composio's own GitHub connection is hidden and unused, not
 * removed, so nothing shows twice and turning the switch off brings it back. Disconnecting GitHub removes both.
 */
export function withGitHub(apps: ComposioApps, github: GitHubApp, guard?: GitHubGuard): ComposioApps {
  const tools = new GitHubTools(github, REMY_GRANT, guard);
  const { connect, connected, activeAccounts, activeAccount, connectedAccount, list, removalInventory, remove, disconnect, find, execute, run } = apps;
  const others = <T extends { slug?: string; app?: string }>(rows: T[]) => rows.filter((row) => (row.slug ?? row.app) !== "github");
  const shownAs = async (rows: AppStatus[], accounts = true) => {
    if (!github.active) return rows;
    if (!github.linked) return others(rows);
    const { accounts: its, ...row } = await gitHubStatus(github);
    return [...others(rows), { ...row, ...(accounts ? { accounts: its } : {}) }];
  };
  const connectedNow = () => github.status().state === "connected";
  const ours = (tool: string) => github.active && isGitHub(tool);
  return Object.assign(apps, {
    connect: async (...args: Parameters<ComposioApps["connect"]>) => {
      if (args[0].trim().toLowerCase() !== "github") return connect.apply(apps, args);
      if (github.needsApp) return { refused: "GitHub needs a one-time setup. Open Remy's Settings and choose Connect next to GitHub.", reason: "no_managed_auth" as const, name: "GitHub" };
      return { app: { slug: "github", name: "GitHub" }, url: await github.connect() };
    },
    connected: async () => {
      const rows = await connected.call(apps);
      return github.active ? [...others(rows), ...(connectedNow() ? [{ slug: "github", name: "GitHub" }] : [])] : rows;
    },
    activeAccounts: async (...args: Parameters<ComposioApps["activeAccounts"]>) => {
      const rows = await activeAccounts.apply(apps, args);
      return github.active ? [...others(rows), ...(connectedNow() ? [{ app: "github", id: ACCOUNT }] : [])] : rows;
    },
    activeAccount: async (...args: Parameters<ComposioApps["activeAccount"]>) => github.active && args[0].app === "github" ? connectedNow() && args[0].id === ACCOUNT : activeAccount.apply(apps, args),
    connectedAccount: async (...args: Parameters<ComposioApps["connectedAccount"]>) => github.active && args[0] === "github" ? (connectedNow() ? ACCOUNT : undefined) : connectedAccount.apply(apps, args),
    list: async (...args: Parameters<ComposioApps["list"]>) => shownAs(await list.apply(apps, args), args[0] === "accounts"),
    removalInventory: async (...args: Parameters<ComposioApps["removalInventory"]>) => {
      const inventory = await removalInventory.apply(apps, args);
      return { ...inventory, apps: await shownAs(inventory.apps) };
    },
    remove: async (...args: Parameters<ComposioApps["remove"]>) => {
      const [slug, key, audit, allowed] = args;
      if (github.active && slug === "github") {
        if (key !== await gitHubKey() || !github.linked || !(await allowed())) throw new GitHubError(409, "/connected_accounts");
        await disconnect.call(apps, slug, audit);
        await github.disconnect();
        return { account: ACCOUNT, apps: await shownAs(await list.call(apps, "accounts")) };
      }
      const removed = await remove.apply(apps, args);
      return { ...removed, apps: await shownAs(removed.apps) };
    },
    disconnect: async (...args: Parameters<ComposioApps["disconnect"]>) => {
      await disconnect.apply(apps, args);
      if (args[0] === "github") await github.disconnect();
    },
    find: async (task: string) => {
      const found = await find.call(apps, task);
      if (!github.active) return found;
      const known = found.split("\n").filter((line) => !/^GITHUB_\w+:/.test(line) || covered(line.split(":")[0])).join("\n");
      return known.replace(/^Tools:\n(?![A-Z0-9_]+:)/, "No app tool fits that.\n").replace(/Not connected yet: ([^.\n]*)\. Use connect first\./, (_, names: string) => {
        const missing = names.split(", ").filter((name) => name !== "github" || !connectedNow());
        return missing.length ? `Not connected yet: ${missing.join(", ")}. Use connect first.` : "";
      }).trimEnd();
    },
    execute: async (...args: Parameters<ComposioApps["execute"]>) => {
      if (!ours(args[0])) return execute.apply(apps, args);
      const account = args[3];
      if (account && (typeof account === "string" ? account : account.id) !== ACCOUNT) throw new GitHubRefusal(OTHER_ACCOUNT);
      return tools.execute(args[0], args[1], args[2]);
    },
    run: async (...args: Parameters<ComposioApps["run"]>) => {
      if (!ours(args[0].tool)) return run.apply(apps, args);
      if (args[0].account && args[0].account.id !== ACCOUNT) return { ok: false, text: OTHER_ACCOUNT };
      return tools.run(args[0], args[1]);
    },
  });
}
