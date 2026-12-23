import { fail } from "../protocol.ts";
import type { Git } from "./git.ts";
import { refuse, type Remote } from "./projects.ts";
import type { Task } from "./state.ts";
import { orStopped, type Need, type Tokens } from "./tokens.ts";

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
  readonly checks: { readonly state: "none" | CheckState; /** How many still run, of them all. */ readonly pending: number; readonly items: ReadonlyArray<{ readonly name: string; readonly state: CheckState; readonly url?: string }> };
  readonly review: "none" | "approved" | "changesRequested" | "pending";
  readonly unresolved: number;
  /** Moves on with anything new, such as a comment, that nothing else here shows. */
  readonly updatedAt: string;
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

/** A pull request by its address, which also names its repository. */
export interface Seen {
  readonly number: number;
  readonly url: string;
}

export type MergeMethod = "squash" | "merge" | "rebase";

/** What a pull request changes, at its newest commit. */
export interface Contents {
  readonly additions: number;
  readonly deletions: number;
  readonly files: number;
  /** The first hundred of them. */
  readonly listed: ReadonlyArray<{ readonly path: string; readonly additions: number; readonly deletions: number; readonly change: string }>;
  readonly commits: number;
  readonly headline: string;
  readonly author: string;
}

/** Each check and open conversation of a pull request by itself, so that a sum can't hide what got worse. */
export interface Details {
  readonly checks: ReadonlyArray<{ readonly id: string; readonly name: string; readonly state: CheckState }>;
  /** Each conversation that isn't resolved, with its newest comment. */
  readonly open: readonly string[];
  /** Whether that is all of them. */
  readonly all: boolean;
}

/** A pull request as he is asked to merge it. */
export interface Mergeable {
  readonly pullRequest: PullRequest;
  readonly details: Details;
  readonly contents: Contents;
  /** How it would be merged. Undefined when the repository allows no way Remy knows. */
  readonly method: MergeMethod | undefined;
}

interface Page {
  pageInfo: { hasNextPage?: boolean; hasPreviousPage?: boolean; endCursor?: string | null; startCursor?: string | null };
}

type Threads = Page & { nodes: Array<{ isResolved: boolean; id?: string; comments?: { nodes: Array<{ id: string }> } }> };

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
  updatedAt: string;
  reviewThreads: Threads;
  commits: { nodes: Array<{ commit: { statusCheckRollup: { state: string; contexts: { nodes: ContextNode[]; pageInfo?: Page["pageInfo"]; checkRunCountsByState: Counts; statusContextCountsByState: Counts } } | null } }> };
}

type Counts = ReadonlyArray<{ state: string; count: number }> | null;

type ContextNode =
  | { __typename: "CheckRun"; name: string; status: string; conclusion: string | null; detailsUrl: string | null; checkSuite?: { databaseId: number | null } }
  | { __typename: "StatusContext"; context: string; state: string; targetUrl: string | null };

interface ContentsNode {
  additions: number;
  deletions: number;
  changedFiles: number;
  newest: { totalCount: number; nodes: Array<{ commit: { oid: string; messageHeadline: string; author: { name: string | null } | null } }> };
  files: { nodes: Array<{ path: string; additions: number; deletions: number; changeType: string }> } | null;
}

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

/** A pull request without what changes on it all the time. */
export type Listed = Pick<PullRequest, "number" | "url" | "title" | "state" | "headCommit" | "base"> & { readonly body: string };

export interface BranchNow {
  /** Its newest commit. Undefined while GitHub doesn't have it. */
  readonly head: string | undefined;
  /** The repository's main branch. */
  readonly main: string | undefined;
  readonly hasBase: boolean;
  /** Newest first. */
  readonly pulls: readonly Listed[];
}

type ListedNode = Pick<PullNode, "number" | "url" | "title" | "state" | "isDraft" | "isCrossRepository" | "headRefName" | "headRefOid" | "baseRefName"> & { body: string };

interface BranchNode {
  defaultBranchRef: { name: string } | null;
  head: { target: { oid: string } } | null;
  base: { name: string } | null;
  pullRequests: { nodes: ListedNode[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
}

/** GitHub's answer once it opened one. */
interface Opened {
  number: number;
  html_url: string;
  title: string;
  body: string | null;
  draft: boolean;
  head: { sha: string };
  base: { ref: string };
}

const TIMEOUT_MS = 30_000;
const MAX_BODY_CHARS = 16 * 1024;
const MAX_COMMENTS = 200;
/** Of a hundred each. A pull request with more threads than that says at least so many. */
const MAX_PAGES = 20;
/** Together they must fit in one line to Swift, where a character can take six bytes. */
const MAX_COMMENTS_BYTES = 768 * 1024;

const pull = ({ check = "", checks = "", thread = "" } = {}) => `number url title state isDraft isCrossRepository headRefName headRefOid baseRefName mergeable mergeStateStatus reviewDecision updatedAt
  reviewRequests { totalCount } reviewThreads(first: 100) { nodes { isResolved${thread} } pageInfo { hasNextPage endCursor } }
  commits(last: 1) { nodes { commit { statusCheckRollup { state contexts(first: 100) {${checks} checkRunCountsByState { state count } statusContextCountsByState { state count } nodes { __typename
    ... on CheckRun { name status conclusion detailsUrl${check} } ... on StatusContext { context state targetUrl } } } } } } }`;
const PULL = pull();
const DETAILED = pull({ check: " checkSuite { databaseId }", checks: " pageInfo { hasNextPage }", thread: " id comments(last: 1) { nodes { id } }" });
const REPOSITORY = `query($owner: String!, $name: String!, $branch: String!) { repository(owner: $owner, name: $name) {
  defaultBranchRef { name } squashMergeAllowed mergeCommitAllowed rebaseMergeAllowed
  pullRequests(headRefName: $branch, first: 20, orderBy: { field: CREATED_AT, direction: DESC }) { nodes { ${PULL} } } } }`;
const BY_NUMBER = `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) {
  defaultBranchRef { name } squashMergeAllowed mergeCommitAllowed rebaseMergeAllowed pullRequest(number: $number) { ${PULL} } } }`;
/** What is compared right before a merge he agreed to, in one read, so that nothing moves in between. */
const CHECKED = BY_NUMBER.replace(PULL, DETAILED);
/** Everything he is asked about before a merge, all of it at one commit. */
const FOR_MERGE = `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) {
  defaultBranchRef { name } squashMergeAllowed mergeCommitAllowed rebaseMergeAllowed pullRequest(number: $number) { ${DETAILED}
    additions deletions changedFiles newest: commits(last: 1) { totalCount nodes { commit { oid messageHeadline author { name } } } }
    files(first: 100) { nodes { path additions deletions changeType } } } } }`;
const MORE_THREADS = `query($owner: String!, $name: String!, $number: Int!, $after: String!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) {
  reviewThreads(first: 100, after: $after) { nodes { isResolved } pageInfo { hasNextPage endCursor } } } } }`;
const BRANCH = `query($owner: String!, $name: String!, $branch: String!, $head: String!, $base: String!, $after: String) { repository(owner: $owner, name: $name) {
  defaultBranchRef { name } head: ref(qualifiedName: $head) { target { oid } } base: ref(qualifiedName: $base) { name }
  pullRequests(headRefName: $branch, first: 100, after: $after, orderBy: { field: CREATED_AT, direction: DESC }) {
    nodes { number url title body state isDraft isCrossRepository headRefName headRefOid baseRefName } pageInfo { hasNextPage endCursor } } } }`;
const COMMENT = "id author { login } body url createdAt";
const OLDER = "pageInfo { hasPreviousPage startCursor }";
const COMMENTS = `query($owner: String!, $name: String!, $number: Int!, $comments: String, $reviews: String, $threads: String) { repository(owner: $owner, name: $name) { pullRequest(number: $number) {
  comments(last: 100, before: $comments) { nodes { ${COMMENT} } ${OLDER} } reviews(last: 100, before: $reviews) { nodes { ${COMMENT} } ${OLDER} }
  reviewThreads(last: 50, before: $threads) { nodes { isResolved path line comments(last: 50) { nodes { ${COMMENT} } } } ${OLDER} } } } }`;

/** Tools keep notes for themselves in comments GitHub never shows. */
const readable = (body: string) => body.replace(/<!--[\s\S]*?-->/g, "").trim();

/** A review can have nothing to say itself, only its threads. */
const says = ({ body }: CommentNode) => readable(body) !== "";

const link = (url: string | null) => (url !== null && /^https?:\/\//.test(url) ? { url } : {});

const checkOf = (node: ContextNode): PullRequest["checks"]["items"][number] => {
  if (node.__typename === "StatusContext") {
    const state = node.state === "SUCCESS" ? "passing" : node.state === "PENDING" || node.state === "EXPECTED" ? "pending" : "failing";
    return { name: node.context, state, ...link(node.targetUrl) };
  }
  const state = node.status !== "COMPLETED" ? "pending" : ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(node.conclusion ?? "") ? "passing" : "failing";
  return { name: node.name, state, ...link(node.detailsUrl) };
};

const RUNNING: ReadonlySet<string> = new Set(["IN_PROGRESS", "PENDING", "QUEUED", "WAITING", "EXPECTED"]);

const REVIEW = { APPROVED: "approved", CHANGES_REQUESTED: "changesRequested", REVIEW_REQUIRED: "pending" } as const;

const stateOf = ({ state, isDraft }: Pick<PullNode, "state" | "isDraft">): PullRequest["state"] => (state === "MERGED" ? "merged" : state === "CLOSED" ? "closed" : isDraft ? "draft" : "open");

const listed = (node: ListedNode): Listed => ({ number: node.number, url: node.url, title: node.title, body: node.body, state: stateOf(node), headCommit: node.headRefOid, base: node.baseRefName });

export const pullRequestOf = (node: PullNode): PullRequest => {
  const rollup = node.commits.nodes[0]?.commit.statusCheckRollup;
  const items = (rollup?.contexts.nodes ?? []).map(checkOf);
  const pending = [rollup?.contexts.checkRunCountsByState, rollup?.contexts.statusContextCountsByState].flatMap((counts) => counts ?? []).reduce((sum, { state, count }) => sum + (RUNNING.has(state) ? count : 0), 0);
  // GitHub's own sum also counts the checks beyond the first hundred.
  const whole: Record<string, CheckState> = { SUCCESS: "passing", PENDING: "pending", EXPECTED: "pending" };
  return {
    number: node.number,
    url: node.url,
    title: node.title,
    state: stateOf(node),
    head: node.headRefName,
    headCommit: node.headRefOid,
    base: node.baseRefName,
    mergeable:
      node.mergeable === "CONFLICTING" ? "conflicts" : node.mergeable === "UNKNOWN" ? "unknown" : ["BLOCKED", "BEHIND", "DRAFT"].includes(node.mergeStateStatus) ? "blocked" : "yes",
    checks: { state: rollup ? (whole[rollup.state] ?? "failing") : "none", pending, items },
    review: node.reviewDecision ? REVIEW[node.reviewDecision] : node.reviewRequests.totalCount > 0 ? "pending" : "none",
    unresolved: node.reviewThreads.nodes.filter(({ isResolved }) => !isResolved).length,
    updatedAt: node.updatedAt,
  };
};

const detailsOf = ({ commits, reviewThreads }: PullNode): Details => {
  const contexts = commits.nodes[0]?.commit.statusCheckRollup?.contexts;
  return {
    // A check that runs again stays in its suite, and another workflow can have one of the same name.
    checks: (contexts?.nodes ?? []).map((node) => ({ id: node.__typename === "CheckRun" ? `${node.checkSuite?.databaseId}:${node.name}` : node.context, name: checkOf(node).name, state: checkOf(node).state })),
    open: reviewThreads.nodes.flatMap(({ isResolved, id, comments }) => (isResolved ? [] : [`${id}:${comments?.nodes[0]?.id}`])),
    all: !contexts?.pageInfo?.hasNextPage && !reviewThreads.pageInfo.hasNextPage,
  };
};

/** The ways a repository lets pull requests be merged, the one to take first. */
const methodsOf = (repository: Pick<RepositoryNode, "squashMergeAllowed" | "mergeCommitAllowed" | "rebaseMergeAllowed">): MergeMethod[] => [
  ...(repository.squashMergeAllowed ? (["squash"] as const) : []),
  ...(repository.mergeCommitAllowed ? (["merge"] as const) : []),
  ...(repository.rebaseMergeAllowed ? (["rebase"] as const) : []),
];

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

const unopened = ({ said }: Refusal, base: string): never => {
  if (/no commits between/i.test(said)) return refuse("nothingToOpen", `This task has nothing that isn't already in ${base}.`);
  if (/"field":\s*"base"/.test(said)) return refuse("unknownBase", `GitHub has no branch named ${base}.`);
  if (/draft pull requests are not supported/i.test(said)) return refuse("draftUnsupported", "This repository doesn't take drafts. Open it as an ordinary pull request.");
  return refuse("pullRequestRefused", "GitHub refused this pull request.");
};

const offline = (): never =>
  fail("unavailable", "GitHub can't be reached.", { reason: "offline", detail: "GitHub can't be reached. Check the connection and try again." });

/** One repository on GitHub, spoken to with that repository's own token. */
export class GitHub {
  private readonly remote: Remote;
  private readonly tokens: Tokens;
  private readonly signal: AbortSignal | undefined;

  /** Once `signal` says so, nothing more is sent. What was sent by then still gets its answer. */
  constructor(remote: Remote | undefined, tokens: Tokens, signal?: AbortSignal) {
    if (!remote) refuse("noRemote", "This repository has no remote, so it can't have pull requests.");
    if (!remote!.usesToken) refuse("unsupportedHost", "Pull requests work only for repositories on GitHub.");
    this.remote = remote!;
    this.tokens = tokens;
    this.signal = signal;
  }

  private address(path: string): string {
    const { host } = this.remote;
    if (host === "github.com") return `https://api.github.com${path}`;
    if (host.endsWith(".ghe.com")) return `https://api.${host}${path}`;
    return `http://${host}/api${path}`;
  }

  /** With `only` it is sent once and with that token, and not again after a wait for another one. */
  private async request<A>(method: string, path: string, body?: unknown, needs: readonly Need[] = [], only?: string): Promise<A> {
    const attempt = async (refused: boolean): Promise<A> => {
      const asked = only === undefined ? this.tokens.get(this.remote, { needs, refused }) : Promise.resolve(only);
      const token = await (this.signal ? orStopped(this.signal, asked) : asked);
      this.signal?.throwIfAborted();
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
      if (response.status === 401 && !refused && only === undefined) return attempt(true);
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
    return { repository, pullRequest: node && pullRequestOf(await this.whole(node)) };
  }

  /** One pull request by its number, or undefined when that isn't the one at `url`: the repository can be another by now. */
  async at({ number, url }: Seen): Promise<PullRequest | undefined> {
    const { node } = await this.numbered(number);
    return node?.url === url ? pullRequestOf(await this.whole(node)) : undefined;
  }

  private async numbered(number: number, query = BY_NUMBER): Promise<{ repository: Omit<RepositoryNode, "pullRequests">; node: PullNode | undefined }> {
    const { pullRequest, ...repository } = await this.query<Omit<RepositoryNode, "pullRequests"> & { pullRequest: PullNode | null }>(query, { number });
    return { repository, node: pullRequest ?? undefined };
  }

  /** The same, with every review thread. */
  private async whole(node: PullNode): Promise<PullNode> {
    const nodes = [...node.reviewThreads.nodes];
    let { pageInfo } = node.reviewThreads;
    for (let page = 1; pageInfo.hasNextPage && page < MAX_PAGES; page++) {
      const { pullRequest } = await this.query<{ pullRequest: { reviewThreads: Threads } | null }>(MORE_THREADS, { number: node.number, after: pageInfo.endCursor });
      if (!pullRequest) break;
      nodes.push(...pullRequest.reviewThreads.nodes);
      pageInfo = pullRequest.reviewThreads.pageInfo;
    }
    return { ...node, reviewThreads: { nodes, pageInfo } };
  }

  async open(git: Git, task: Task, input: { title: string; body: string; draft: boolean; base: string | undefined }): Promise<PullRequest> {
    const { repository, pullRequest } = await this.find(task.branch);
    if (pullRequest?.state === "open" || pullRequest?.state === "draft") return pullRequest;
    const head = await git.line(task.path, ["rev-parse", "HEAD"]);
    if ((await git.ask(task.path, ["rev-parse", "--verify", "--quiet", `refs/remotes/${this.remote.name}/${task.branch}`])) !== head) return refuse("notPushed", "Push this task's commits first.");
    const base = input.base ?? (await this.started(git, task)) ?? repository.defaultBranchRef?.name ?? refuse("unknownBase", "Choose the branch this pull request goes to.");
    try {
      await this.request("POST", `${this.path}/pulls`, { title: input.title, body: input.body, draft: input.draft, head: task.branch, base });
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      // It was opened a moment ago, by a request whose answer never came.
      const { pullRequest: there } = await this.find(task.branch);
      if (there?.state === "open" || there?.state === "draft") return there;
      return unopened(error, base);
    }
    return (await this.find(task.branch)).pullRequest ?? fail("unavailable", "GitHub doesn't show the pull request yet.", { reason: "offline", detail: "The pull request is open, but GitHub doesn't show it yet. Try again in a moment." });
  }

  /** The branch a task started from, if the remote had that one when his copy last looked. */
  async started(git: Git, task: Task): Promise<string | undefined> {
    const { name } = this.remote;
    const started = task.base.startsWith(`${name}/`) ? task.base.slice(name.length + 1) : task.base;
    return (await git.ask(task.path, ["rev-parse", "--verify", "--quiet", `refs/remotes/${name}/${started}`])) === undefined ? undefined : started;
  }

  /** A branch and all its own pull requests as GitHub has them now, and whether it has `base`. */
  async branch(branch: string, base: string | undefined): Promise<BranchNow> {
    const pulls: Listed[] = [];
    let after: string | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const { defaultBranchRef, head, base: there, pullRequests }: BranchNode = await this.query<BranchNode>(BRANCH, { branch, head: `refs/heads/${branch}`, base: `refs/heads/${base ?? branch}`, after });
      // Someone else's fork can use the same branch name.
      pulls.push(...pullRequests.nodes.filter((node) => !node.isCrossRepository && node.headRefName === branch).map(listed));
      if (!pullRequests.pageInfo.hasNextPage) return { head: head?.target.oid, main: defaultBranchRef?.name, hasBase: base !== undefined && there !== null, pulls: pulls.sort((a, b) => b.number - a.number) };
      after = pullRequests.pageInfo.endCursor;
    }
    return refuse("tooMany", "This branch has too many pull requests on GitHub for Remy to be sure which one is meant.");
  }

  /** Opens a pull request with this token, and says how GitHub opened it. Undefined when it says that this branch has one already. */
  async create(input: { title: string; body: string; draft: boolean; head: string; base: string }, token: string): Promise<Listed | undefined> {
    try {
      const { number, html_url: url, title, body, draft, head, base } = await this.request<Opened>("POST", `${this.path}/pulls`, input, [], token);
      return { number, url, title, body: body ?? "", state: draft ? "draft" : "open", headCommit: head.sha, base: base.ref };
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      return /already exists/i.test(error.said) ? undefined : unopened(error, input.base);
    }
  }

  /** What people and tools wrote on a pull request, oldest first. */
  async comments(number: number): Promise<Comment[]> {
    interface Conversation {
      comments: Page & { nodes: CommentNode[] };
      reviews: Page & { nodes: CommentNode[] };
      reviewThreads: Page & { nodes: Array<{ isResolved: boolean; path: string; line: number | null; comments: { nodes: CommentNode[] } }> };
    }
    const [said, reviewed]: [CommentNode[], CommentNode[]] = [[], []];
    const threads: Conversation["reviewThreads"]["nodes"] = [];
    let before: Partial<Record<"comments" | "reviews" | "threads", string | null | undefined>> = {};
    for (let page = 0; page < MAX_PAGES; page++) {
      const { pullRequest } = await this.query<{ pullRequest: Conversation | null }>(COMMENTS, { number, ...before });
      if (!pullRequest) break;
      const { comments, reviews, reviewThreads } = pullRequest;
      // Without a cursor GitHub answers with the newest part again, so a list that has ended is left alone.
      const goes = { comments: page === 0 || !!before.comments, reviews: page === 0 || !!before.reviews, threads: page === 0 || !!before.threads };
      if (goes.comments) said.push(...comments.nodes);
      if (goes.reviews) reviewed.push(...reviews.nodes);
      if (goes.threads) threads.push(...reviewThreads.nodes);
      // The newest are enough of what stands alone, but an old thread can have a new reply.
      const older = (going: boolean, { pageInfo }: Page, have: readonly CommentNode[] = []) => (going && pageInfo.hasPreviousPage && have.filter(says).length < MAX_COMMENTS ? pageInfo.startCursor : undefined);
      before = { comments: older(goes.comments, comments, said), reviews: older(goes.reviews, reviews, reviewed), threads: older(goes.threads, reviewThreads) };
      if (!before.comments && !before.reviews && !before.threads) break;
    }
    const shown = (node: CommentNode, place: { path?: string; line?: number; resolved: boolean }): Comment => ({
      id: node.id,
      author: node.author?.login ?? "ghost",
      body: readable(node.body).slice(0, MAX_BODY_CHARS),
      url: node.url,
      at: node.createdAt,
      ...place,
    });
    const all = [
      ...[...said, ...reviewed].filter(says).map((node) => shown(node, { resolved: false })),
      ...threads.flatMap(({ isResolved, path, line, comments }) =>
        comments.nodes.map((node) => shown(node, { path, ...(line === null ? {} : { line }), resolved: isResolved })),
      ),
    ]
      .sort((a, b) => a.at.localeCompare(b.at))
      .slice(-MAX_COMMENTS);
    let room = MAX_COMMENTS_BYTES;
    const oldest = all.findLastIndex((comment) => (room -= Buffer.byteLength(JSON.stringify(comment))) < 0);
    return all.slice(oldest + 1);
  }

  /** A task's pull request with what it changes, or undefined when it has none at that address. */
  async forMerge(branch: string, { number, url }: Seen): Promise<Mergeable | undefined> {
    const { pullRequest: node, ...repository } = await this.query<Omit<RepositoryNode, "pullRequests"> & { pullRequest: (PullNode & ContentsNode) | null }>(FOR_MERGE, { number });
    if (node?.url !== url || node.isCrossRepository || node.headRefName !== branch) return undefined;
    const { additions, deletions, changedFiles: files, newest } = node;
    const { messageHeadline: headline = "", author = null } = newest.nodes[0]?.commit ?? {};
    return {
      pullRequest: pullRequestOf(node),
      details: detailsOf(node),
      contents: { additions, deletions, files, listed: (node.files?.nodes ?? []).map(({ changeType, ...file }) => ({ ...file, change: changeType.toLowerCase() })), commits: newest.totalCount, headline, author: author?.name ?? "" },
      method: methodsOf(repository)[0],
    };
  }

  /**
   * Merges only what the person said yes to: this pull request, into this branch, at this commit. `saw` gets what is there before
   * anything about it is refused. `check` throws when anything else about it is against that, and right after it the merge is sent
   * once, with that `token`.
   */
  async merge(branch: string, seen: Seen & { base: string; head: string }, method: MergeMethod | undefined, guard?: { readonly token: string; saw(now: PullRequest): void; check(now: PullRequest, details: Details): void }): Promise<{ merged: true; commit?: string }> {
    const moved = (): never => fail("stale", "The pull request has changed.", { reason: "headMoved", detail: "New commits arrived since you looked. Check them, then merge again." });
    const { repository, node } = await this.numbered(seen.number, guard && CHECKED);
    if (node?.url !== seen.url || node.isCrossRepository || node.headRefName !== branch) return refuse("noPullRequest", "This task has no such pull request.");
    const pullRequest = pullRequestOf(node);
    guard?.saw(pullRequest);
    if (pullRequest.base !== seen.base) return fail("stale", "The pull request has changed.", { reason: "baseChanged", detail: `This pull request now goes to ${pullRequest.base}. Check it, then merge again.` });
    if (pullRequest.headCommit !== seen.head) return moved();
    if (pullRequest.state === "merged") return { merged: true };
    if (pullRequest.state === "closed") return refuse("closed", "This pull request is closed.");
    if (pullRequest.state === "draft") return refuse("draft", "This pull request is still a draft.");
    if (pullRequest.mergeable === "conflicts") return refuse("conflicts", `This pull request conflicts with ${pullRequest.base}.`);
    const allowed = methodsOf(repository);
    const chosen = method ?? allowed[0] ?? "merge";
    if (!allowed.includes(chosen)) return refuse("methodNotAllowed", `This repository doesn't allow merging with ${chosen}.`, { allowed });
    guard?.check(pullRequest, detailsOf(node));
    try {
      const { sha } = await this.request<{ sha?: string }>("PUT", `${this.path}/pulls/${pullRequest.number}/merge`, { sha: seen.head, merge_method: chosen }, [], guard?.token);
      return { merged: true, ...(sha === undefined ? {} : { commit: sha }) };
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      if (error.status === 409) return moved();
      return refuse("mergeRefused", "GitHub didn't merge this. A required check or review may be missing.");
    }
  }
}
