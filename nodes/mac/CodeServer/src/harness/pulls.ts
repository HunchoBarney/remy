import { fail } from "../protocol.ts";
import type { Git } from "./git.ts";
import { refuse, type Remote } from "./projects.ts";
import type { Task } from "./state.ts";
import type { Need, Tokens } from "./tokens.ts";

export type CheckState = "pending" | "passing" | "failing";

export interface PullRequest {
  readonly number: number;
  readonly url: string;
  readonly title: string;
  readonly state: "open" | "draft" | "merged" | "closed";
  readonly head: string;
  readonly headCommit: string;
  readonly base: string;
  readonly mergeable: "yes" | "conflicts" | "blocked" | "unknown";
  readonly checks: { readonly state: "none" | CheckState; readonly items: ReadonlyArray<{ readonly name: string; readonly state: CheckState; readonly url?: string }> };
  readonly review: "none" | "approved" | "changesRequested" | "pending";
  readonly unresolved: number;
}

export interface Comment {
  readonly id: string;
  readonly author: string;
  readonly body: string;
  readonly path?: string;
  readonly line?: number;
  readonly url: string;
  readonly resolved: boolean;
  readonly at: string;
}

type MergeMethod = "squash" | "merge" | "rebase";

interface PullNode {
  number: number;
  url: string;
  title: string;
  state: "OPEN" | "MERGED" | "CLOSED";
  isDraft: boolean;
  isCrossRepository: boolean;
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  mergeStateStatus: string;
  reviewDecision: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;
  reviewRequests: { totalCount: number };
  reviewThreads: { nodes: Array<{ isResolved: boolean }> };
  commits: { nodes: Array<{ commit: { statusCheckRollup: { state: string; contexts: { nodes: ContextNode[] } } | null } }> };
}

type ContextNode =
  | { __typename: "CheckRun"; name: string; status: string; conclusion: string | null; detailsUrl: string | null }
  | { __typename: "StatusContext"; context: string; state: string; targetUrl: string | null };

interface CommentNode {
  id: string;
  author: { login: string } | null;
  body: string;
  url: string;
  createdAt: string;
}

interface RepositoryNode {
  defaultBranchRef: { name: string } | null;
  squashMergeAllowed: boolean;
  mergeCommitAllowed: boolean;
  rebaseMergeAllowed: boolean;
  pullRequests: { nodes: PullNode[] };
}

const TIMEOUT_MS = 30_000;
const MAX_BODY_CHARS = 16 * 1024;
const MAX_COMMENTS = 200;
/** Together they must fit in one line to Swift, where a character can take six bytes. */
const MAX_COMMENTS_BYTES = 768 * 1024;

const PULL = `number url title state isDraft isCrossRepository headRefName headRefOid baseRefName mergeable mergeStateStatus reviewDecision
  reviewRequests { totalCount } reviewThreads(first: 100) { nodes { isResolved } }
  commits(last: 1) { nodes { commit { statusCheckRollup { state contexts(first: 100) { nodes { __typename
    ... on CheckRun { name status conclusion detailsUrl } ... on StatusContext { context state targetUrl } } } } } } }`;
const REPOSITORY = `query($owner: String!, $name: String!, $branch: String!) { repository(owner: $owner, name: $name) {
  defaultBranchRef { name } squashMergeAllowed mergeCommitAllowed rebaseMergeAllowed
  pullRequests(headRefName: $branch, first: 20, orderBy: { field: CREATED_AT, direction: DESC }) { nodes { ${PULL} } } } }`;
const COMMENT = "id author { login } body url createdAt";
const COMMENTS = `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) {
  comments(last: 100) { nodes { ${COMMENT} } } reviews(last: 50) { nodes { ${COMMENT} } }
  reviewThreads(last: 100) { nodes { isResolved path line comments(first: 20) { nodes { ${COMMENT} } } } } } } }`;

/** Tools keep notes for themselves in comments GitHub never shows. */
const readable = (body: string) => body.replace(/<!--[\s\S]*?-->/g, "").trim();

const link = (url: string | null) => (url !== null && /^https?:\/\//.test(url) ? { url } : {});

const checkOf = (node: ContextNode): PullRequest["checks"]["items"][number] => {
  if (node.__typename === "StatusContext") {
    const state = node.state === "SUCCESS" ? "passing" : node.state === "PENDING" || node.state === "EXPECTED" ? "pending" : "failing";
    return { name: node.context, state, ...link(node.targetUrl) };
  }
  const state = node.status !== "COMPLETED" ? "pending" : ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(node.conclusion ?? "") ? "passing" : "failing";
  return { name: node.name, state, ...link(node.detailsUrl) };
};

const REVIEW = { APPROVED: "approved", CHANGES_REQUESTED: "changesRequested", REVIEW_REQUIRED: "pending" } as const;

export const pullRequestOf = (node: PullNode): PullRequest => {
  const rollup = node.commits.nodes[0]?.commit.statusCheckRollup;
  const items = (rollup?.contexts.nodes ?? []).map(checkOf);
  // GitHub's own sum also counts the checks beyond the first hundred.
  const whole: Record<string, CheckState> = { SUCCESS: "passing", PENDING: "pending", EXPECTED: "pending" };
  return {
    number: node.number,
    url: node.url,
    title: node.title,
    state: node.state === "MERGED" ? "merged" : node.state === "CLOSED" ? "closed" : node.isDraft ? "draft" : "open",
    head: node.headRefName,
    headCommit: node.headRefOid,
    base: node.baseRefName,
    mergeable:
      node.mergeable === "CONFLICTING" ? "conflicts" : node.mergeable === "UNKNOWN" ? "unknown" : ["BLOCKED", "BEHIND", "DRAFT"].includes(node.mergeStateStatus) ? "blocked" : "yes",
    checks: { state: rollup ? (whole[rollup.state] ?? "failing") : "none", items },
    review: node.reviewDecision ? REVIEW[node.reviewDecision] : node.reviewRequests.totalCount > 0 ? "pending" : "none",
    unresolved: node.reviewThreads.nodes.filter(({ isResolved }) => !isResolved).length,
  };
};

/** GitHub's answer when it isn't a success. */
class Refusal extends Error {
  readonly status: number;
  readonly said: string;

  constructor(status: number, said: string) {
    super(`GitHub answered ${status}`);
    this.status = status;
    this.said = said;
  }
}

const offline = (): never =>
  fail("unavailable", "GitHub can't be reached.", { reason: "offline", detail: "GitHub can't be reached. Check the connection and try again." });

/** One repository on GitHub, spoken to with that repository's own token. */
export class GitHub {
  private readonly remote: Remote;
  private readonly tokens: Tokens;

  constructor(remote: Remote | undefined, tokens: Tokens) {
    if (!remote) refuse("noRemote", "This repository has no remote, so it can't have pull requests.");
    if (!remote!.usesToken) refuse("unsupportedHost", "Pull requests work only for repositories on GitHub.");
    this.remote = remote!;
    this.tokens = tokens;
  }

  private address(path: string): string {
    const { host } = this.remote;
    if (host === "github.com") return `https://api.github.com${path}`;
    if (host.endsWith(".ghe.com")) return `https://api.${host}${path}`;
    return `http://${host}/api${path}`;
  }

  private async request<A>(method: string, path: string, body?: unknown, needs: readonly Need[] = []): Promise<A> {
    const attempt = async (refused: boolean): Promise<A> => {
      const token = await this.tokens.get(this.remote, { needs, refused });
      let response: Response;
      let text: string;
      try {
        response = await fetch(this.address(path), {
          method,
          headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "Remy", "x-github-api-version": "2022-11-28", ...(body === undefined ? {} : { "content-type": "application/json" }) },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          redirect: "error",
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        text = await response.text();
      } catch {
        return offline();
      }
      if (response.status === 401 && !refused) return attempt(true);
      if (response.status >= 500) return offline();
      if (!response.ok) throw new Refusal(response.status, text.slice(0, 4096));
      return JSON.parse(text) as A;
    };
    try {
      return await attempt(false);
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      if (error.status === 429 || (error.status === 403 && /rate limit/i.test(error.said))) {
        return fail("unavailable", "GitHub asked Remy to slow down.", { reason: "rateLimited", detail: "GitHub asked Remy to slow down. Try again in a few minutes." });
      }
      if (error.status === 401 || error.status === 403) {
        return fail("authRequired", "GitHub didn't allow this.", { reason: "github", detail: "GitHub didn't let Remy do this in this repository." });
      }
      throw error;
    }
  }

  private async query<A>(query: string, variables: Record<string, unknown>): Promise<A> {
    const { owner, repo: name } = this.remote;
    const { data, errors } = await this.request<{ data?: { repository: A | null }; errors?: ReadonlyArray<{ type?: string }> }>("POST", "/graphql", { query, variables: { owner, name, ...variables } });
    if (data?.repository) return data.repository;
    if (errors?.some(({ type }) => type === "RATE_LIMITED")) return fail("unavailable", "GitHub asked Remy to slow down.", { reason: "rateLimited", detail: "GitHub asked Remy to slow down. Try again in a few minutes." });
    return fail("authRequired", "GitHub didn't show this repository.", { reason: "github", detail: "GitHub doesn't let Remy see this repository." });
  }

  private get path() {
    return `/repos/${encodeURIComponent(this.remote.owner)}/${encodeURIComponent(this.remote.repo)}`;
  }

  /** The repository, and the pull request of a branch: the open one, or else the newest. */
  async find(branch: string): Promise<{ repository: RepositoryNode; pullRequest: PullRequest | undefined }> {
    const repository = await this.query<RepositoryNode>(REPOSITORY, { branch });
    // Someone else's fork can use the same branch name.
    const own = repository.pullRequests.nodes.filter((node) => !node.isCrossRepository && node.headRefName === branch);
    const node = own.find(({ state }) => state === "OPEN") ?? own[0];
    return { repository, pullRequest: node && pullRequestOf(node) };
  }

  async open(git: Git, task: Task, input: { title: string; body: string; draft: boolean; base: string | undefined }): Promise<PullRequest> {
    const { repository, pullRequest } = await this.find(task.branch);
    if (pullRequest?.state === "open" || pullRequest?.state === "draft") return pullRequest;
    const { name } = this.remote;
    const head = await git.line(task.path, ["rev-parse", "HEAD"]);
    if ((await git.ask(task.path, ["rev-parse", "--verify", "--quiet", `refs/remotes/${name}/${task.branch}`])) !== head) return refuse("notPushed", "Push this task's commits first.");
    const started = task.base.startsWith(`${name}/`) ? task.base.slice(name.length + 1) : task.base;
    const known = (await git.ask(task.path, ["rev-parse", "--verify", "--quiet", `refs/remotes/${name}/${started}`])) !== undefined;
    const base = input.base ?? (known ? started : repository.defaultBranchRef?.name) ?? refuse("unknownBase", "Choose the branch this pull request goes to.");
    try {
      await this.request("POST", `${this.path}/pulls`, { title: input.title, body: input.body, draft: input.draft, head: task.branch, base });
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      // It was opened a moment ago, by a request whose answer never came.
      const { pullRequest: there } = await this.find(task.branch);
      if (there?.state === "open" || there?.state === "draft") return there;
      if (/no commits between/i.test(error.said)) return refuse("nothingToOpen", `This task has nothing that isn't already in ${base}.`);
      if (/"field":\s*"base"/.test(error.said)) return refuse("unknownBase", `GitHub has no branch named ${base}.`);
      if (/draft pull requests are not supported/i.test(error.said)) return refuse("draftUnsupported", "This repository doesn't take drafts. Open it as an ordinary pull request.");
      return refuse("pullRequestRefused", "GitHub refused this pull request.");
    }
    return (await this.find(task.branch)).pullRequest ?? fail("unavailable", "GitHub doesn't show the pull request yet.", { reason: "offline", detail: "The pull request is open, but GitHub doesn't show it yet. Try again in a moment." });
  }

  /** What people and tools wrote on a pull request, oldest first. */
  async comments(number: number): Promise<Comment[]> {
    interface Conversation {
      comments: { nodes: CommentNode[] };
      reviews: { nodes: CommentNode[] };
      reviewThreads: { nodes: Array<{ isResolved: boolean; path: string; line: number | null; comments: { nodes: CommentNode[] } }> };
    }
    const { pullRequest } = await this.query<{ pullRequest: Conversation | null }>(COMMENTS, { number });
    if (!pullRequest) return [];
    const shown = (node: CommentNode, place: { path?: string; line?: number; resolved: boolean }): Comment => ({
      id: node.id,
      author: node.author?.login ?? "ghost",
      body: readable(node.body).slice(0, MAX_BODY_CHARS),
      url: node.url,
      at: node.createdAt,
      ...place,
    });
    const all = [
      ...[...pullRequest.comments.nodes, ...pullRequest.reviews.nodes].filter(({ body }) => readable(body) !== "").map((node) => shown(node, { resolved: false })),
      ...pullRequest.reviewThreads.nodes.flatMap(({ isResolved, path, line, comments }) =>
        comments.nodes.map((node) => shown(node, { path, ...(line === null ? {} : { line }), resolved: isResolved })),
      ),
    ]
      .sort((a, b) => a.at.localeCompare(b.at))
      .slice(-MAX_COMMENTS);
    let room = MAX_COMMENTS_BYTES;
    const oldest = all.findLastIndex((comment) => (room -= Buffer.byteLength(JSON.stringify(comment))) < 0);
    return all.slice(oldest + 1);
  }

  async merge(branch: string, expectedHead: string, method: MergeMethod | undefined): Promise<Record<string, unknown>> {
    const moved = (): never => fail("stale", "The pull request has changed.", { reason: "headMoved", detail: "New commits arrived since you looked. Check them, then merge again." });
    const { repository, pullRequest } = await this.find(branch);
    if (!pullRequest) return refuse("noPullRequest", "This task has no pull request.");
    if (pullRequest.headCommit !== expectedHead) return moved();
    if (pullRequest.state === "merged") return { merged: true };
    if (pullRequest.state === "closed") return refuse("closed", "This pull request is closed.");
    if (pullRequest.state === "draft") return refuse("draft", "This pull request is still a draft.");
    if (pullRequest.mergeable === "conflicts") return refuse("conflicts", `This pull request conflicts with ${pullRequest.base}.`);
    const allowed: MergeMethod[] = [
      ...(repository.squashMergeAllowed ? (["squash"] as const) : []),
      ...(repository.mergeCommitAllowed ? (["merge"] as const) : []),
      ...(repository.rebaseMergeAllowed ? (["rebase"] as const) : []),
    ];
    const chosen = method ?? allowed[0] ?? "merge";
    if (!allowed.includes(chosen)) return refuse("methodNotAllowed", `This repository doesn't allow merging with ${chosen}.`, { allowed });
    try {
      const { sha } = await this.request<{ sha?: string }>("PUT", `${this.path}/pulls/${pullRequest.number}/merge`, { sha: expectedHead, merge_method: chosen });
      return { merged: true, ...(sha === undefined ? {} : { commit: sha }) };
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      if (error.status === 409) return moved();
      return refuse("mergeRefused", "GitHub didn't merge this. A required check or review may be missing.");
    }
  }
}
