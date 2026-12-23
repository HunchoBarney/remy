import { ProtocolError, fail } from "../protocol.ts";
import type { Git } from "./git.ts";
import { pushRemote, refuse } from "./projects.ts";
import { count, lineOf, nameOf, whole, type Question } from "./publish.ts";
import { GitHub, type MergeMethod, type Mergeable, type PullRequest } from "./pulls.ts";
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
  readonly checks: PullRequest["checks"]["state"];
  /** The checks that had failed. */
  readonly failing: readonly string[];
  readonly review: PullRequest["review"];
  readonly unresolved: number;
}

/** What GitHub has, and why it isn't merged, if it isn't. */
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

const CHECKS = ["passing", "none", "pending", "failing"] as const;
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

/** Why GitHub wouldn't merge it now. Remy doesn't ask then, and never goes around a rule. */
const hindrance = ({ state, mergeable, base }: PullRequest): string | undefined => {
  if (state === "closed") return "This pull request is closed.";
  if (state === "draft") return "This pull request is still a draft.";
  if (mergeable === "conflicts") return `This pull request conflicts with ${base}.`;
  if (mergeable === "blocked") return `GitHub doesn't allow this merge yet. A required check or review is missing, or the branch is behind ${base}.`;
  return undefined;
};

/** What is worse now than he was told, if anything is. */
const worse = (offer: MergeOffer, now: PullRequest): string | undefined => {
  if (now.title !== offer.title) return "The pull request has another title now";
  const newly = failingOf(now).find((name) => !offer.failing.includes(name));
  if (newly !== undefined) return `The check ${lineOf(newly)} has failed since`;
  if (CHECKS.indexOf(now.checks.state) > CHECKS.indexOf(offer.checks)) return now.checks.state === "pending" ? "Checks are running again" : now.checks.state === "none" ? "Its checks are gone" : "Its checks have failed since";
  if (REVIEWS.indexOf(now.review) > REVIEWS.indexOf(offer.review)) return now.review === "changesRequested" ? "A review asks for changes now" : now.review === "pending" ? "It waits for a review now" : "Its approval was taken back";
  if (now.unresolved > offer.unresolved) return "There are new review comments";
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
  const { pullRequest, contents, method } = there;
  const { number, title, base, headCommit: commit, checks, review, unresolved } = pullRequest;
  if (pullRequest.state === "merged") return { pullRequest };
  const why = hindrance(pullRequest) ?? (pullRequest.mergeable === "unknown" ? "GitHub hasn't worked out yet whether this can be merged. Try again in a minute." : undefined);
  if (why !== undefined) return { pullRequest, why };
  if (method === undefined) return { pullRequest, why: "This repository doesn't allow any way of merging that Remy knows." };
  const { additions, deletions, files, listed, commits, headline, author } = contents;
  const repository = `${remote.owner}/${remote.repo}`;
  const marks: Record<string, string> = { added: " (added)", deleted: " (deleted)", renamed: " (renamed)", copied: " (copied)" };
  return {
    offer: { repository: nameOf(remote), branch: task.branch, number, url, title, base, commit, method, checks: checks.state, failing: failingOf(pullRequest), review, unresolved },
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

/**
 * Merges what he said yes to and nothing else: that pull request at that commit, into that branch, that way. Anything that moved
 * or got worse since is refused with the reason. Safe to repeat, also after a crash: a pull request that is merged at that commit
 * is what he wanted. `sending` is called right before the merge goes out, so an error with the code `unavailable` after that
 * leaves open whether it worked. Once `signal` says so nothing more goes out.
 */
export const mergeAgreed = async ({ git, tokens }: Tools, task: Task, folder: string, offer: MergeOffer, signal: AbortSignal, sending: () => void): Promise<Merged> => {
  const { branch, number, url, base, commit, method } = offer;
  const remote = await remoteOf(git, folder);
  if (nameOf(remote) !== offer.repository || task.branch !== branch) return refuse("otherRepository", "This project's GitHub repository or branch is another one now, so nothing was merged.");
  const github = new GitHub(remote, tokens, signal);
  const check = (now: PullRequest) => {
    const why = hindrance(now) ?? worse(offer, now);
    if (why !== undefined) return refuse("changed", `${why.replace(/\.$/, "")}, so nothing was merged.`);
    if (now.mergeable === "unknown") return fail("unavailable", "GitHub hasn't worked out yet whether this can be merged.", { reason: "offline", detail: "GitHub hasn't worked out yet whether this can be merged, so nothing was merged. Try again in a minute." });
    signal.throwIfAborted();
    sending();
  };
  try {
    for (let refused = false; ; refused = true) {
      const token = await orStopped(signal, tokens.get(remote, { refused }));
      try {
        await github.merge(branch, { number, url, base, head: commit }, method, { token, check });
        break;
      } catch (error) {
        if (refused || signal.aborted || !(error instanceof ProtocolError && error.code === "authRequired")) throw error;
      }
    }
  } catch (error) {
    if (signal.aborted || !(error instanceof ProtocolError) || ["unavailable", "authRequired"].includes(error.code)) throw error;
    // Also for a merge that GitHub refused because an earlier one, whose answer got lost, was done meanwhile.
    const now = await github.at({ number, url }).catch(() => undefined);
    if (!now) throw error;
    return { pullRequest: now, ...(!(now.state === "merged" && now.headCommit === commit && now.base === base) && { why: String(error.extra.detail ?? error.message) }) };
  }
  // It is merged, whatever can be read of it now.
  const now = await github.at({ number, url }).catch(() => undefined);
  return { pullRequest: { ...(now ?? ({ number, url, title: offer.title, headCommit: commit, base } as PullRequest)), state: "merged" } };
};
