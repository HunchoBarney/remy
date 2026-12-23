import { ProtocolError, fail } from "../protocol.ts";
import type { Git } from "./git.ts";
import { pushRemote, refuse } from "./projects.ts";
import { count, lineOf, nameOf, whole, type Question } from "./publish.ts";
import { GitHub, type Details, type MergeMethod, type CheckState, type Mergeable, type PullRequest } from "./pulls.ts";
import type { Task } from "./state.ts";
import { orStopped, type Tokens } from "./tokens.ts";

/** What he is asked to merge. A yes is for exactly this commit, and only while the rest of it is no worse than he was told. */
export interface MergeOffer {
  /** Host, owner and name. */
  readonly repository: string;
  readonly branch: string;
  readonly number: number;
  readonly url: string;
  readonly title: string;
  readonly base: string;
  readonly commit: string;
  readonly method: MergeMethod;
  readonly checks: Details["checks"];
  readonly review: PullRequest["review"];
  /** The conversations that weren't resolved. */
  readonly open: Details["open"];
}

/** What GitHub has, and why that isn't what he said yes to, if it isn't. */
export interface Merged {
  readonly pullRequest: PullRequest;
  readonly why?: string;
}

interface Tools {
  readonly git: Git;
  readonly tokens: Tokens;
}

const LOOKS = 5;
const LOOK_MS = 1_000;
const NAMES = 20;

const REVIEWS = ["approved", "none", "pending", "changesRequested"] as const;
const REVIEW = { approved: "Approved", none: "None is required or asked for", pending: "Waiting for a review", changesRequested: "Changes are requested" } as const;

const failingOf = ({ checks }: PullRequest) => checks.items.filter(({ state }) => state === "failing").map(({ name }) => name);

const checksLines = ({ checks }: PullRequest): string[] => {
  if (checks.state === "none") return ["No checks ran for this commit"];
  if (checks.state === "passing") return ["All passed"];
  const failing = failingOf({ checks } as PullRequest);
  return [
    ...(checks.state === "failing" ? [failing.length > 0 ? `${count(failing.length, "check")} failed:` : "Failed", ...failing.slice(0, NAMES).map(lineOf), ...(failing.length > NAMES ? [`and ${failing.length - NAMES} more`] : [])] : []),
    ...(checks.pending > 0 || checks.state === "pending" ? [checks.pending > 0 ? `${count(checks.pending, "check")} still running` : "Not all finished yet"] : []),
  ];
};

const HOW: Record<MergeMethod, (into: string) => string> = {
  squash: (into) => `Squash: all of it becomes one commit on ${into}`,
  merge: (into) => `Merge commit: its commits go to ${into} as they are`,
  rebase: (into) => `Rebase: its commits are put on top of ${into}`,
};

/** Why it can't be merged now. Remy doesn't ask then, and never goes around a rule of GitHub's. */
const hindrance = ({ state, mergeable, base }: PullRequest, { all }: Details): string | undefined => {
  if (state === "closed") return "This pull request is closed.";
  if (state === "draft") return "This pull request is still a draft.";
  if (mergeable === "conflicts") return `This pull request conflicts with ${base}.`;
  if (mergeable === "blocked") return `GitHub doesn't allow this merge yet. A required check or review is missing, or the branch is behind ${base}.`;
  if (!all) return "This pull request has more checks or review conversations than Remy can compare. Merge it on GitHub.";
  return undefined;
};

/** What is worse now than he was told, if anything is. */
const worse = (offer: MergeOffer, now: PullRequest, { checks, open }: Details): string | undefined => {
  if (now.title !== offer.title) return "The pull request has another title now";
  for (const { id, name } of [...checks, ...offer.checks]) {
    const more = (state?: CheckState) => {
      const [had, has] = [offer.checks, checks].map((all) => all.filter((check) => check.id === id && (state === undefined || check.state === state)).length);
      return has! - had!;
    };
    if (more("failing") > 0) return `The check ${lineOf(name)} has failed since`;
    if (more("pending") > 0) return `The check ${lineOf(name)} is ${offer.checks.some((check) => check.id === id) ? "running again" : "running now"}`;
    if (more() < 0) return `The check ${lineOf(name)} is gone`;
  }
  if (REVIEWS.indexOf(now.review) > REVIEWS.indexOf(offer.review)) return now.review === "changesRequested" ? "A review asks for changes now" : now.review === "pending" ? "It waits for a review now" : "Its approval was taken back";
  if (open.some((conversation) => !offer.open.includes(conversation))) return "There are new review comments";
  return undefined;
};

const remoteOf = async (git: Git, folder: string) => (await pushRemote(git, folder)) ?? refuse("noRemote", "This repository has no remote, so it can't have pull requests.");

const seenAt = (url: string) => ({ url, number: Number(/\/(\d+)\/?$/.exec(url)?.[1] ?? refuse("noPullRequest", "This isn't the address of a pull request.")) });

/** Says what merging a task's pull request would do, at the commit it has now. What GitHub has instead when that can't be merged. */
export const proposeMerge = async ({ git, tokens }: Tools, task: Task, folder: string, url: string, signal: AbortSignal): Promise<{ readonly offer: MergeOffer; readonly question: Question } | Merged> => {
  const remote = await remoteOf(git, folder);
  const github = new GitHub(remote, tokens, signal);
  const look = async (): Promise<Mergeable> => (await orStopped(signal, github.forMerge(task.branch, seenAt(url)))) ?? refuse("noPullRequest", "GitHub has no such pull request for this task's branch.");
  let there = await look();
  // GitHub works out whether it can be merged only once somebody asks.
  for (let looks = 1; there.pullRequest.mergeable === "unknown" && ["open", "draft"].includes(there.pullRequest.state) && looks < LOOKS; looks++) {
    await orStopped(signal, new Promise((done) => setTimeout(done, LOOK_MS)));
    there = await look();
  }
  const { pullRequest, details, contents, method } = there;
  const { number, title, base, headCommit: commit, review, unresolved } = pullRequest;
  if (pullRequest.state === "merged") return { pullRequest };
  const why = hindrance(pullRequest, details) ?? (pullRequest.mergeable === "unknown" ? "GitHub hasn't worked out yet whether this can be merged. Try again in a minute." : undefined);
  if (why !== undefined) return { pullRequest, why };
  if (method === undefined) return { pullRequest, why: "This repository doesn't allow any way of merging that Remy knows." };
  const { additions, deletions, files, listed, commits, headline, author } = contents;
  const repository = `${remote.owner}/${remote.repo}`;
  const marks: Record<string, string> = { added: " (added)", deleted: " (deleted)", renamed: " (renamed)", copied: " (copied)" };
  return {
    offer: { repository: nameOf(remote), branch: task.branch, number, url, title, base, commit, method, checks: details.checks, review, open: details.open },
    question: {
      title: `Merge pull request #${number} into ${lineOf(base)}?`,
      yes: "Merge",
      details: [
        ...whole("Pull request", [`#${number} ${lineOf(title)}`]),
        { label: "Repository", value: remote.host === "github.com" ? repository : nameOf(remote) },
        { label: "Branch", value: `${lineOf(task.branch)} into ${lineOf(base)}` },
        ...whole("Commit", [commit, `${lineOf(headline)}${author ? `, by ${lineOf(author)}` : ""}`, ...(commits > 1 ? [`The newest of ${commits} commits`] : [])]),
        ...whole("Changes", [
          `${count(files, "file")}, ${count(additions, "line")} added, ${deletions} removed`,
          "",
          ...listed.map(({ path, change }) => `${lineOf(path)}${marks[change] ?? ""}`),
          ...(files > listed.length ? [`and ${files - listed.length} more, which GitHub shows`] : []),
        ]),
        ...whole("Checks", checksLines(pullRequest)),
        { label: "Review", value: [REVIEW[review], ...(unresolved > 0 ? [`${count(unresolved, "conversation")} not resolved`] : [])].join("\n") },
        { label: "How", value: HOW[method](lineOf(base)) },
      ],
    },
  };
};

/** Whether what is merged is what he said yes to. GitHub holds a merge to its commit, but not to the branch it goes to. */
const landed = ({ base, commit }: MergeOffer, now: PullRequest): Merged => {
  const why = now.headCommit !== commit ? "This is merged at another commit than the one you said yes to." : now.base !== base ? `This is merged into ${now.base}, not ${base}. It was moved there meanwhile.` : undefined;
  return { pullRequest: now, ...(why !== undefined && { why }) };
};

/**
 * Merges what he said yes to and nothing else: that pull request at that commit, into that branch, that way. Anything that moved
 * or got worse since is refused with the reason. `sending` is called right before the merge goes out. An error after that which
 * isn't GitHub's own answer leaves open whether it worked: then only `mergeOutcome` may follow. Once `signal` says so nothing
 * more goes out.
 */
export const mergeAgreed = async ({ git, tokens }: Tools, task: Task, folder: string, offer: MergeOffer, signal: AbortSignal, sending: () => void): Promise<Merged> => {
  const { branch, number, url, base, commit, method } = offer;
  const remote = await remoteOf(git, folder);
  if (nameOf(remote) !== offer.repository || task.branch !== branch) return refuse("otherRepository", "This project's GitHub repository or branch is another one now, so nothing was merged.");
  const github = new GitHub(remote, tokens, signal);
  // What was there when it was refused before it went out. Kept from that same look, so that nothing can change in between.
  let before: PullRequest | undefined;
  const saw = (now: PullRequest) => void (before = now);
  const check = (now: PullRequest, details: Details) => {
    const why = hindrance(now, details) ?? worse(offer, now, details);
    if (why !== undefined) return refuse("changed", `${why.replace(/\.$/, "")}, so nothing was merged.`);
    if (now.mergeable === "unknown") return fail("unavailable", "GitHub hasn't worked out yet whether this can be merged.", { reason: "offline", detail: "GitHub hasn't worked out yet whether this can be merged, so nothing was merged. Try again in a minute." });
    signal.throwIfAborted();
    before = undefined;
    sending();
  };
  try {
    for (let refused = false; ; refused = true) {
      const token = await orStopped(signal, tokens.get(remote, { refused }));
      try {
        await github.merge(branch, { number, url, base, head: commit }, method, { token, saw, check });
        break;
      } catch (error) {
        if (refused || signal.aborted || !(error instanceof ProtocolError && error.code === "authRequired")) throw error;
      }
    }
  } catch (error) {
    if (signal.aborted || !(error instanceof ProtocolError) || ["unavailable", "authRequired"].includes(error.code)) throw error;
    const now = before ?? (await github.at({ number, url }).catch(() => undefined));
    if (!now) throw error;
    return now.state === "merged" ? landed(offer, now) : { pullRequest: now, why: String(error.extra.detail ?? error.message) };
  }
  // It is merged by now, so this is read also when he has stopped the rest.
  const after = new GitHub(remote, tokens);
  for (let reads = 1; ; reads++) {
    const now = await after.at({ number, url }).catch(() => undefined);
    // An older answer can still have it open, and says nothing about where it went.
    if (now?.state === "merged") return landed(offer, now);
    if (reads === LOOKS) return { pullRequest: { number, url, title: offer.title, headCommit: commit, base, state: "merged" } as PullRequest, why: `GitHub merged this, but Remy couldn't check that it went into ${base}. Look at it on GitHub.` };
    await new Promise((done) => setTimeout(done, LOOK_MS));
  }
};

/** What became of a merge whose answer never came. Only looks. Undefined while GitHub doesn't show it merged, which can still change. */
export const mergeOutcome = async ({ git, tokens }: Tools, folder: string, offer: MergeOffer, signal: AbortSignal): Promise<Merged | undefined> => {
  const remote = await remoteOf(git, folder);
  if (nameOf(remote) !== offer.repository) return undefined;
  const now = await orStopped(signal, new GitHub(remote, tokens, signal).at(offer));
  return now?.state === "merged" ? landed(offer, now) : undefined;
};
