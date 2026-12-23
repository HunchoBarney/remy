import { ProtocolError, fail } from "../protocol.ts";
import { changedBetween, changedFiles, sizeOf, type ChangedFile } from "./changes.ts";
import { real, zeroSplit, type Git } from "./git.ts";
import { currentBranch, pushRemote, refuse, type Remote } from "./projects.ts";
import { GitHub, type BranchNow, type Listed } from "./pulls.ts";
import { push, pushNeeds, trackingOf } from "./push.ts";
import type { Task } from "./state.ts";
import { orStopped, type Tokens } from "./tokens.ts";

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

/** What GitHub has after his yes. */
export interface Published {
  readonly pullRequest: Listed;
  /** Why that isn't only what he said yes to. */
  readonly why?: string;
}

interface Tools {
  readonly git: Git;
  readonly tokens: Tokens;
}

/** The Brain takes twenty details of 8,000 characters each, and he has to see all that a yes is for. */
const MAX_DETAILS = 20;
const VALUE_CHARS = 7_900;
const BODY_CHARS = 7_000;
const SUBJECT_CHARS = 72;
const LOOKS = 5;
const LOOK_MS = 1_000;

const nameOf = ({ host, owner, repo }: Remote) => `${host}/${owner}/${repo}`;
const isOpen = ({ state }: Listed) => state === "open" || state === "draft";
const count = (many: number, one: string) => `${many} ${one}${many === 1 ? "" : "s"}`;
const visible = (text: string) => text.replace(/[\0-\x09\x0b-\x1f\x7f]/g, "\uFFFD");
const lineOf = (text: string) => visible(text).replaceAll("\n", "\uFFFD");

/** All of these lines, in as many details as they need. */
const whole = (label: string, lines: readonly string[]) => {
  const parts = [""];
  for (const line of lines.flatMap((one) => one.match(new RegExp(`[^]{1,${VALUE_CHARS}}`, "g")) ?? [""])) {
    const last = parts.at(-1)!;
    if (last === "") parts[parts.length - 1] = line;
    else if (last.length + 1 + line.length <= VALUE_CHARS) parts[parts.length - 1] = `${last}\n${line}`;
    else parts.push(line);
  }
  return parts.map((value, at) => ({ label: at === 0 ? label : `${label} (${at + 1})`, value }));
};

const fileLine = ({ path, oldPath, status }: ChangedFile) => lineOf(status === "modified" ? path : status === "renamed" ? `${path} (was ${oldPath})` : `${path} (${status})`);

/** Words for everyone who sees the repository, without where things are on his computer or his name there. */
const forAll = (words: string, task: Task, home: string | undefined) => {
  const out = (text: string, folder: string, short: string) =>
    text.replace(new RegExp(`${folder.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:(/)|(?![\\w-]|\\.\\w))`, "g"), (_, more) => (more ? (short === "." ? "" : `${short}/`) : short));
  let text = words;
  for (const folder of new Set([task.path, real(task.path), task.root, real(task.root)])) text = out(text, folder, ".");
  for (const folder of new Set(home === undefined ? [] : [home, real(home)])) text = out(text, folder, "~");
  return text.replace(/\/Users\/[\w.-]+/g, "~").replace(/[\0-\x08\x0b-\x1f\x7f]/g, "").trim();
};

const headline = (words: string, task: Task, home: string | undefined) => forAll(words, task, home).replace(/\s+/g, " ").trim();

const holds = async (git: Git, task: Task, commit: string, earlier: string) => (await git.run(task.path, ["merge-base", "--is-ancestor", earlier, commit], { allow: [1, 128] })).exitCode === 0;

const shared = ({ pulls }: BranchNow, branch: string) =>
  pulls.filter(isOpen).length > 1 && refuse("sharedBranch", `${branch} has several open pull requests on GitHub, and a push would change them all. Look at them there first.`);

/**
 * Commits what a task changed, on this computer only, and says what publishing exactly that would do. Undefined when there is
 * nothing to publish, or no GitHub to publish it to. The pull request instead when it has all of it already.
 */
export const propose = async (
  { git, tokens, home, commit: save, changes }: Tools & { readonly home: string | undefined; commit(message: string): Promise<unknown>; changes(): Promise<{ readonly mark: string; readonly tests: string } | undefined> },
  task: Task,
  input: { readonly title: string; readonly words: string; readonly repo: string | undefined },
  signal: AbortSignal,
): Promise<{ readonly offer: Offer; readonly question: Question; readonly mark: string; readonly tests: string } | { readonly pullRequest: Listed } | undefined> => {
  const remote = await pushRemote(git, task.path).catch((error) => {
    if (error instanceof ProtocolError && error.extra.reason === "unsupportedHost") return undefined;
    throw error;
  });
  if (!remote?.usesToken) return undefined;
  const published = await git.ask(task.path, ["rev-parse", "--verify", "--quiet", trackingOf(remote, task.branch)]);
  // Work that takes back all that was published leaves nothing changed since the task began.
  if ((await changedFiles(git, task)).length === 0 && (published === undefined || (await changedFiles(git, task, published)).length === 0)) return undefined;
  const repository = `${remote.owner}/${remote.repo}`;
  if (input.repo !== undefined && input.repo.toLowerCase() !== repository.toLowerCase()) return refuse("otherRepository", `This work is for ${input.repo}, but its project is ${repository} now.`);
  if ((await currentBranch(git, task.path)) !== task.branch) return refuse("otherBranch", `The work isn't on its own branch ${task.branch} any more.`);
  const github = new GitHub(remote, tokens, signal);
  const started = await github.started(git, task);
  // Before anything is committed, so that work Remy can't publish stays as it is.
  const there = await orStopped(signal, github.branch(task.branch, started));
  shared(there, task.branch);
  const open = there.pulls.find(isOpen);
  const base = open?.base ?? (there.hasBase ? started : there.main) ?? refuse("unknownBase", "GitHub has no branch that this pull request could go to.");
  if (task.branch === base || task.branch === there.main) return refuse("ownBranch", `Remy doesn't push to ${task.branch} itself.`);
  signal.throwIfAborted();
  const called = headline(task.title, task, home) || task.branch;
  await save(headline(input.title, task, home).slice(0, SUBJECT_CHARS).trim() || called).catch((error) => {
    if (!(error instanceof ProtocolError && error.extra.reason === "nothingToCommit")) throw error;
  });
  signal.throwIfAborted();
  const commit = await git.line(task.path, ["rev-parse", "HEAD"]);
  const newest = open ?? there.pulls[0];
  if (newest?.headCommit === commit) return { pullRequest: newest };
  for (const head of [there.head, open?.headCommit]) {
    if (head !== undefined && !(await holds(git, task, commit, head))) return refuse("diverged", `${task.branch} has commits on GitHub that this task doesn't. Bring them in first.`);
  }
  const from = open?.headCommit ?? (await git.ask(task.path, ["merge-base", `refs/remotes/${remote.name}/${base}`, commit])) ?? task.baseCommit;
  const files = await changedBetween(git, task, from, commit);
  if (files.length === 0) return undefined;
  const needs = await pushNeeds(git, task, remote, commit);
  await orStopped(signal, tokens.get(remote, { needs }));
  /** Each commit as its first line and all that its message says below that. */
  const log = async (format: string, ...range: string[]) => zeroSplit((await git.run(task.path, ["log", "-z", `--format=${format}%n%b`, ...range, "--"])).text).map((one) => visible(one.trimEnd()));
  const [head = commit] = await log("%H %s, by %an <%ae>", "--max-count=1", commit);
  const own = await log("%h %s", commit, `^${from}`);
  const his = await log("%h %s", task.baseCommit, "--not", `--remotes=${remote.name}`);
  // What one of these commits added and a later one took out can still be read on GitHub.
  const listed = new Set(files.flatMap(({ path, oldPath }) => [path, ...(oldPath === undefined ? [] : [oldPath])]));
  const touched = zeroSplit((await git.run(task.path, ["log", "-z", "--format=", "--name-only", "--no-renames", "-c", commit, `^${from}`, "--not", `--remotes=${remote.name}`, "--"])).text);
  const passing = [...new Set(touched)].filter((path) => !listed.has(path));
  const { additions, deletions } = sizeOf(files);
  const title = open?.title ?? called;
  const words = open ? "" : forAll(input.words, task, home);
  const body = words.length > BODY_CHARS ? `${words.slice(0, BODY_CHARS)}…` : words;
  const now = await changes();
  // Something else can be there since the commit, and then neither its tests nor its mark are this commit's.
  const same = now !== undefined && (await git.line(task.path, ["rev-parse", "HEAD"])) === commit && (await changedFiles(git, task, commit)).length === 0;
  const { mark, tests } = same ? now : { mark: "moved", tests: "Not tested" };
  signal.throwIfAborted();
  const details = [
    { label: "Pull request", value: open ? `#${open.number} ${lineOf(title)}` : `${title} (new)` },
    { label: "Repository", value: remote.host === "github.com" ? repository : nameOf(remote) },
    { label: "Branch", value: `${task.branch} into ${base}` },
    ...whole("Commit", [...head.split("\n"), ...(own.length > 1 ? ["", `${own.length} commits in all:`, ...own.flatMap((one) => one.split("\n"))] : [])]),
    ...whole("Changes", [`${count(files.length, "file")}, ${count(additions, "line")} added, ${deletions} removed`, tests || "Not tested", "", ...files.map(fileLine)]),
    ...(passing.length > 0 ? whole("Also in its history", ["Files that a later commit took back. GitHub still shows what was in them:", ...passing.map(lineOf)]) : []),
    ...(task.copied !== undefined && !open ? [{ label: "Also in it", value: "The uncommitted changes you had when this began." }] : []),
    ...(his.length > 0 ? whole("Goes along", [`${count(his.length, "commit")} from your own folder that GitHub doesn't have yet:`, ...his.flatMap((one) => one.split("\n"))]) : []),
    ...(body ? [{ label: "Description", value: body }] : []),
  ];
  if (details.length > MAX_DETAILS) return refuse("tooMuch", "It is more than one question can show you. It is committed on this computer, and you can push it yourself.");
  return {
    ...{ mark, tests },
    offer: { repository: nameOf(remote), branch: task.branch, base, commit, title, body, ...(open && { number: open.number }), last: there.pulls[0]?.number ?? 0 },
    question: { title: open ? `Add this to pull request #${open.number}?` : "Publish this and open a pull request?", yes: open ? "Update" : "Publish", details },
  };
};

/** The pull request that his yes was for, once it has that commit. Refuses when what GitHub has isn't what he was asked about. */
const agreed = (there: BranchNow, { branch, base, commit, number, last }: Offer): Listed | undefined => {
  const { pulls } = there;
  const done = pulls.find((one) => (number === undefined ? one.number > last : one.number === number) && one.headCommit === commit && one.base === base);
  if (done) return done;
  shared(there, branch);
  const now = pulls.find((one) => one.number === number);
  if (number === undefined ? pulls.some((one) => isOpen(one) || one.number > last) : !now || !isOpen(now)) return refuse("pullRequestChanged", "This branch's pull request was opened, closed or merged meanwhile. Look at it on GitHub first.");
  if (now && now.base !== base) return refuse("baseChanged", `Pull request #${now.number} goes to ${now.base} now, which isn't what you were asked about.`);
  if (!now && !there.hasBase) return refuse("unknownBase", `GitHub has no branch ${base} any more, so no pull request was opened.`);
  return undefined;
};

/**
 * Publishes what he said yes to and nothing else: that commit, to that branch, as that pull request. Safe to repeat, also
 * after a crash. An error with the code `unavailable` leaves open whether it worked, so it is to be tried again, and `sent` in
 * one says that something may have gone out. Once `signal` stops it nothing more does: it throws the signal's reason if
 * nothing had, and else says what may have.
 */
export const publish = async ({ git, tokens }: Tools, task: Task, offer: Offer, signal: AbortSignal): Promise<Published> => {
  const { branch, base, commit, title, body, number } = offer;
  const remote = await pushRemote(git, task.path);
  if (!remote || nameOf(remote) !== offer.repository || task.branch !== branch) return refuse("otherRepository", "This project's GitHub repository or branch is another one now, so nothing was published.");
  const github = new GitHub(remote, tokens, signal);
  const look = () => orStopped(signal, github.branch(branch, base));
  const shown = (one: Listed): Published => ({
    pullRequest: one,
    ...((one.headCommit !== commit || one.base !== base) && { why: `Pull request #${one.number} has ${one.headCommit.slice(0, 8)} into ${one.base} on GitHub now, which isn't what you said yes to. Look at it there first.` }),
  });
  const had = agreed(await look(), offer);
  if (had) return shown(had);
  let at: "push" | "pushed" | "opening" = "push";
  try {
    signal.throwIfAborted();
    const go = () => push(git, task, remote, tokens, { commit, signal });
    await go().catch(async (error) => {
      // Git sends it again by itself when the connection breaks, and the remote refuses what it has by then.
      if (signal.aborted || !(error instanceof ProtocolError) || error.code === "unavailable" || (await look()).head !== commit) throw error;
      return go();
    });
    at = "pushed";
    if (number !== undefined) {
      for (let tries = 1; ; tries++) {
        const there = await look();
        const now = there.pulls.find((one) => one.number === number);
        if (now && (now.headCommit === commit || there.head !== commit)) return shown(now);
        if (tries === LOOKS) return fail("unavailable", "GitHub doesn't show the push yet.", { reason: "offline", detail: `GitHub doesn't show that in pull request #${number} yet.` });
        await orStopped(signal, new Promise((done) => setTimeout(done, LOOK_MS)));
      }
    }
    // GitHub can't be told which commit to open it with: it takes what the branch has by then. So this looks right before, and at the answer.
    const there = await look();
    const opened = agreed(there, offer);
    if (opened) return shown(opened);
    if (there.head !== commit) return refuse("headMoved", `${branch} has other commits there now than you said yes to. Look at them on GitHub first.`);
    at = "opening";
    const made = (await github.create({ title, body, draft: false, head: branch, base })) ?? agreed(await look(), offer);
    return made ? shown(made) : fail("unavailable", "GitHub doesn't show the pull request yet.", { reason: "offline", detail: "GitHub doesn't show it yet." });
  } catch (error) {
    const unsent = signal.aborted && error === signal.reason;
    if (at === "push" && (unsent || !signal.aborted) && !(error instanceof ProtocolError && error.code === "unavailable")) throw error;
    if (at === "opening" && (unsent || (error instanceof ProtocolError && error.code !== "unavailable"))) at = "pushed";
    const far = {
      push: `${branch} may be on GitHub already.`,
      pushed: number === undefined ? `${branch} is on GitHub, but its pull request isn't there yet.` : `${branch} was pushed to GitHub.`,
      opening: `${branch} is on GitHub, and its pull request may be open already.`,
    }[at];
    if (signal.aborted) return fail("stale", "Stopped while publishing.", { reason: "stopped", sent: true, detail: `Stopped while publishing. ${far}` });
    // An answer that can't be read says as little as none.
    const { code, message, extra } = error instanceof ProtocolError ? error : { code: "unavailable" as const, message: "GitHub's answer can't be read.", extra: { reason: "offline" } as Record<string, unknown> };
    return fail(code, message, { ...extra, sent: true, detail: `${far} ${String(extra.detail ?? message)}` });
  }
};
