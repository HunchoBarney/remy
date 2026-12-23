import { ProtocolError, fail } from "../protocol.ts";
import { changedBetween, changedFiles, sizeOf, type ChangedFile } from "./changes.ts";
import { real, type Git } from "./git.ts";
import { currentBranch, pushRemote, refuse, type Remote } from "./projects.ts";
import { GitHub, type PullRequest } from "./pulls.ts";
import { push, pushNeeds } from "./push.ts";
import type { Task } from "./state.ts";
import type { Tokens } from "./tokens.ts";

/** What he is asked to publish. A yes is for exactly this, whatever is in the task's folder by then. */
export interface Offer {
  /** Host, owner and name. */
  readonly repository: string;
  readonly branch: string;
  readonly base: string;
  readonly commit: string;
  readonly title: string;
  readonly body: string;
  /** The open pull request that these commits go to. Without it a new one is opened. */
  readonly number?: number;
  /** The newest one its branch had when he was asked, or 0. One after that was opened for his yes, so none is opened twice. */
  readonly last: number;
}

/** The question for his yes, with all that it is for. */
export interface Question {
  readonly title: string;
  readonly yes: string;
  readonly details: ReadonlyArray<{ readonly label: string; readonly value: string }>;
}

interface Tools {
  readonly git: Git;
  readonly tokens: Tokens;
}

/** The Brain cuts a detail after 8,000 characters, and he has to see all that a yes is for. */
const BODY_CHARS = 7_000;
const LIST_CHARS = 7_000;
const LINE_CHARS = 500;
const SUBJECT_CHARS = 72;
const CONTROL = /[\0-\x1f\x7f]/g;

const nameOf = ({ host, owner, repo }: Remote) => `${host}/${owner}/${repo}`;
const isOpen = (pullRequest: PullRequest | undefined) => pullRequest?.state === "open" || pullRequest?.state === "draft";
const count = (many: number, one: string) => `${many} ${one}${many === 1 ? "" : "s"}`;

/** Goes on without `work` once `signal` says so. */
export const orStopped = async <A>(signal: AbortSignal, work: Promise<A>): Promise<A> => {
  let stop!: () => void;
  const stopped = new Promise<never>((_, no) => (stop = () => no(signal.reason)));
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  try {
    return await Promise.race([work, stopped]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
};

/** As many lines as he can be shown, and how many more there are. */
const listed = (lines: readonly string[]): string => {
  let room = LIST_CHARS;
  const fits = lines.findIndex((line) => (room -= line.length + 1) < 0);
  return fits === -1 ? lines.join("\n") : [...lines.slice(0, fits), `and ${lines.length - fits} more`].join("\n");
};

const fileLine = ({ path, oldPath, status }: ChangedFile) =>
  (status === "modified" ? path : status === "renamed" ? `${path} (was ${oldPath})` : `${path} (${status})`).replace(CONTROL, "\uFFFD");

/** The agent's own words without where its folder is on his computer, which everyone who sees the repository could read. */
const bodyOf = (words: string, task: Task) => {
  let body = words;
  for (const folder of new Set([task.path, real(task.path)])) body = body.replaceAll(`${folder}/`, "").replaceAll(folder, ".");
  body = body.replace(/[\0-\x08\x0b-\x1f\x7f]/g, "").trim();
  return body.length > BODY_CHARS ? `${body.slice(0, BODY_CHARS)}…` : body;
};

/**
 * Commits what a task changed, on this computer only, and says what publishing exactly that would do. Undefined when there is
 * nothing to publish, or no GitHub to publish it to. The pull request instead when it has all of it already.
 */
export const propose = async (
  { git, tokens, commit: save, changes }: Tools & { commit(message: string): Promise<unknown>; changes(): Promise<{ readonly mark: string; readonly tests: string } | undefined> },
  task: Task,
  input: { readonly title: string; readonly words: string; readonly repo: string | undefined },
  signal: AbortSignal,
): Promise<{ readonly offer: Offer; readonly question: Question; readonly mark: string } | { readonly pullRequest: PullRequest } | undefined> => {
  const remote = await pushRemote(git, task.path).catch((error) => {
    if (error instanceof ProtocolError && error.extra.reason === "unsupportedHost") return undefined;
    throw error;
  });
  if (!remote?.usesToken || (await changedFiles(git, task)).length === 0) return undefined;
  const repository = `${remote.owner}/${remote.repo}`;
  if (input.repo !== undefined && input.repo.toLowerCase() !== repository.toLowerCase()) return refuse("otherRepository", `This work is for ${input.repo}, but its project is ${repository} now.`);
  if ((await currentBranch(git, task.path)) !== task.branch) return refuse("otherBranch", `The work isn't on its own branch ${task.branch} any more.`);
  const github = new GitHub(remote, tokens);
  // Before anything is committed, so that work Remy can't publish stays as it is.
  const { repository: there, pullRequest } = await orStopped(signal, github.find(task.branch));
  signal.throwIfAborted();
  await save(input.title.replace(/\s+/g, " ").trim().slice(0, SUBJECT_CHARS) || task.title).catch((error) => {
    if (!(error instanceof ProtocolError && error.extra.reason === "nothingToCommit")) throw error;
  });
  signal.throwIfAborted();
  const commit = await git.line(task.path, ["rev-parse", "HEAD"]);
  if (pullRequest?.headCommit === commit) return { pullRequest };
  const open = isOpen(pullRequest) ? pullRequest : undefined;
  const base = open?.base ?? (await github.target(git, task, there));
  if (task.branch === base || task.branch === there.defaultBranchRef?.name) return refuse("ownBranch", `Remy doesn't push to ${task.branch} itself.`);
  if (open && (await git.run(task.path, ["merge-base", "--is-ancestor", open.headCommit, commit], { allow: [1, 128] })).exitCode !== 0) {
    return refuse("diverged", `Pull request #${open.number} has commits this task doesn't. Bring them in first.`);
  }
  const from = open?.headCommit ?? (await git.ask(task.path, ["merge-base", `refs/remotes/${remote.name}/${base}`, commit])) ?? task.baseCommit;
  const files = await changedBetween(git, task, from, commit);
  if (files.length === 0) return undefined;
  const needs = await pushNeeds(git, task, remote, commit);
  await orStopped(signal, tokens.get(remote, { needs }));
  const log = async (...args: string[]) => (await git.line(task.path, ["log", ...args])).split("\n").filter(Boolean).map((line) => (line.length > LINE_CHARS ? `${line.slice(0, LINE_CHARS)}…` : line).replace(CONTROL, "\uFFFD"));
  const [head] = await log("--max-count=1", "--format=%H %s, by %an <%ae>", commit);
  const his = await log("--format=%h %s", task.baseCommit, "--not", `--remotes=${remote.name}`);
  const { additions, deletions } = sizeOf(files);
  const title = open?.title ?? task.title;
  const body = open ? "" : bodyOf(input.words, task);
  const own = await log("--format=%h %s", commit, `^${from}`);
  const { mark = "", tests: tested = "" } = (await changes()) ?? {};
  signal.throwIfAborted();
  return {
    mark,
    offer: { repository: nameOf(remote), branch: task.branch, base, commit, title, body, ...(open && { number: open.number }), last: pullRequest?.number ?? 0 },
    question: {
      title: open ? `Add this to pull request #${open.number}?` : "Publish this and open a pull request?",
      yes: open ? "Update" : "Publish",
      details: [
        { label: "Pull request", value: open ? `#${open.number} ${title}` : `${title} (new)` },
        { label: "Repository", value: remote.host === "github.com" ? repository : nameOf(remote) },
        { label: "Branch", value: `${task.branch} into ${base}` },
        { label: "Commit", value: [head ?? commit, ...(own.length > 1 ? ["", `${own.length} commits in all:`, listed(own)] : [])].join("\n") },
        { label: "Changes", value: [`${count(files.length, "file")}, ${count(additions, "line")} added, ${deletions} removed`, ...(tested ? [tested] : []), "", listed(files.map(fileLine))].join("\n") },
        ...(task.copied !== undefined && !open ? [{ label: "Also in it", value: "The uncommitted changes you had when this began." }] : []),
        ...(his.length > 0 ? [{ label: "Goes along", value: `${count(his.length, "commit")} from your own folder that GitHub doesn't have yet:\n${listed(his)}` }] : []),
        ...(body ? [{ label: "Description", value: body }] : []),
      ],
    },
  };
};

/**
 * Publishes what he said yes to and nothing else: that commit, to that branch, as that pull request. Safe to repeat after a
 * crash. Once `signal` stops it, nothing more goes out, and an error says what already had.
 */
export const publish = async ({ git, tokens }: Tools, task: Task, offer: Offer, signal: AbortSignal): Promise<PullRequest> => {
  const { branch, base, commit, title, body, number, last } = offer;
  const remote = await pushRemote(git, task.path);
  if (!remote || nameOf(remote) !== offer.repository || task.branch !== branch) return refuse("otherRepository", "This project's GitHub repository or branch is another one now, so nothing was published.");
  const github = new GitHub(remote, tokens);
  const { pullRequest: now } = await orStopped(signal, github.find(branch));
  if (now?.headCommit === commit && (now.number === number || now.number > last)) return now;
  if (number === undefined ? isOpen(now) || (now?.number ?? 0) > last : !isOpen(now) || now?.number !== number) return refuse("pullRequestChanged", "This branch's pull request was opened, closed or merged meanwhile. Look at it on GitHub first.");
  const open = isOpen(now) ? now : undefined;
  if (open && open.base !== base) return refuse("baseChanged", `Pull request #${open.number} goes to ${open.base} now, so nothing was published.`);
  signal.throwIfAborted();
  try {
    await push(git, task, remote, tokens, { commit, signal });
  } catch (error) {
    if (signal.aborted) return fail("stale", "Stopped while publishing.", { reason: "stopped", detail: `Stopped while ${branch} was being pushed, so it may be on GitHub already.` });
    throw error;
  }
  if (open) {
    const shown = (await github.shown(branch, (one) => one?.headCommit === commit).catch(() => undefined)) ?? open;
    return shown.headCommit === commit ? shown : { ...shown, headCommit: commit, checks: { state: "none", pending: 0, items: [] } };
  }
  if (signal.aborted) return fail("stale", "Stopped while publishing.", { reason: "stopped", detail: `Stopped after ${branch} was pushed to GitHub. No pull request was opened.` });
  try {
    return await github.create({ title, body, draft: false, head: branch, base });
  } catch (error) {
    if (!(error instanceof ProtocolError)) throw error;
    return fail(error.code, error.message, { ...error.extra, detail: `${branch} is on GitHub, but its pull request isn't there yet. ${String(error.extra.detail ?? error.message)}` });
  }
};
