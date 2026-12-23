import { Git, GitError } from "./git.ts";
import { refuse, type Remote } from "./projects.ts";
import type { Task } from "./state.ts";
import { orStopped, type Need, type Tokens } from "./tokens.ts";
import { fail } from "../protocol.ts";

/**
 * Hands Git the token over a pipe only this Git can read, so it is in no argument, environment
 * or file that an agent's command could look at.
 */
const CREDENTIAL_HELPER = `!f() { test "$1" = get && { echo username=x-access-token; printf password=; cat <&3; echo; }; }; f`;

/** `exact` says that it can't be known whether the push arrived, unless the remote itself refused it. */
const pushFailure = (error: GitError, exact: boolean): never => {
  const said = error.stderr;
  if (/non-fast-forward|fetch first|stale info/.test(said)) return refuse("diverged", "The branch on the remote has commits this task doesn't. Bring them in first.");
  if (/without `?workflows?`? (?:scope|permission)|refusing to allow .* workflow/i.test(said)) return refuse("workflowPermission", "GitHub didn't let Remy change files in .github/workflows.");
  if (/protected branch|GH006|GH013|rule violations/i.test(said)) return refuse("protectedBranch", "The repository's rules refused this push.");
  if (/GH00[17]|secret/i.test(said)) return refuse("secretFound", "GitHub refused the push because a commit seems to contain a secret.");
  if (/Could not resolve host|Failed to connect|timed out|Connection (?:refused|reset)/i.test(said) || error.exitCode === null || (exact && !/\[(?:remote )?rejected\]/.test(said))) {
    return fail("unavailable", "The remote can't be reached.", { reason: "offline", detail: "The remote can't be reached. Check the connection and try again." });
  }
  return refuse("pushRefused", "The remote refused this push.");
};

const refusedToken = (error: GitError) => /Authentication failed|could not read (?:Username|Password)|error: 40[13]|Permission to .* denied|Repository not found/i.test(error.stderr);

/** Whether the commits to push touch anything under a path. */
const touches = async (git: Git, task: Task, known: string | undefined, commit: string, paths: readonly string[]) =>
  (await git.run(task.path, ["diff", "--name-only", "-z", known ?? task.baseCommit, commit, "--", ...paths])).text !== "";

export const trackingOf = (remote: Remote, branch: string) => `refs/remotes/${remote.name}/${branch}`;

/** Whether a commit the remote doesn't have brings a Git LFS pointer, whatever `.gitattributes` says by now. */
const sendsLargeFiles = async (git: Git, task: Task, remote: Remote, commit: string) => {
  const fetched = (await git.line(task.path, ["for-each-ref", "--count=1", `refs/remotes/${remote.name}`])) !== "";
  const { text } = await git.run(task.path, ["rev-list", "--objects", commit, "--not", ...(fetched ? [`--remotes=${remote.name}`] : [task.baseCommit])]);
  const ids = text.split("\n").map((line) => line.split(" ")[0]).join("\n");
  const sizes = (await git.run(task.path, ["cat-file", "--batch-check=%(objecttype) %(objectsize) %(objectname)"], { input: ids })).text.split("\n").map((line) => line.split(" "));
  const small = sizes.flatMap(([type, size, id]) => (type === "blob" && Number(size) < 1024 ? [id] : []));
  return small.length > 0 && /^version https:\/\/git-lfs\.github\.com\/spec\//m.test((await git.run(task.path, ["cat-file", "--batch"], { input: `${small.join("\n")}\n` })).text);
};

/** Runs a Git command that talks to a remote, given only this repository's token. A refused token is replaced once. */
const talk = async (git: Git, cwd: string, remote: Remote, tokens: Tokens, args: readonly string[], options: { needs?: readonly Need[]; timeoutMs: number; signal?: AbortSignal }) => {
  const { needs = [], ...rest } = options;
  const attempt = async (refused: boolean) => {
    if (!remote.usesToken) return git.run(cwd, args, rest);
    const asked = tokens.get(remote, { needs, refused });
    const secret = await (rest.signal ? orStopped(rest.signal, asked) : asked);
    rest.signal?.throwIfAborted();
    return git.run(cwd, ["-c", `credential.helper=${CREDENTIAL_HELPER}`, "-c", "credential.useHttpPath=false", "-c", "http.followRedirects=false", ...args], { ...rest, secret });
  };
  try {
    return await attempt(false);
  } catch (error) {
    if (remote.usesToken && error instanceof GitError && refusedToken(error)) return attempt(true);
    throw error;
  }
};

/** Brings one branch of the remote up to date in the repository, and returns where it is. */
export const fetchBranch = async (git: Git, root: string, remote: Remote, branch: string, tokens: Tokens, signal: AbortSignal): Promise<string> => {
  const tracking = `refs/remotes/${remote.name}/${branch}`;
  const args = ["fetch", "--quiet", "--no-tags", "--no-prune", "--no-write-fetch-head", "--no-recurse-submodules", "--no-auto-maintenance", "--", remote.pushUrl, `+refs/heads/${branch}:${tracking}`];
  await talk(git, root, remote, tokens, args, { timeoutMs: 120_000, signal });
  return git.line(root, ["rev-parse", "--verify", tracking]);
};

/** What a token needs for pushing this commit, which is refused when Remy can't push it at all. */
export const pushNeeds = async (git: Git, task: Task, remote: Remote, commit: string): Promise<readonly Need[]> => {
  if ((await git.line(task.path, ["rev-list", "--count", `${task.baseCommit}..${commit}`])) === "0") return refuse("nothingToPush", "There is nothing committed to push yet.");
  // The large files themselves travel separately, and Git LFS can't be given the token safely yet.
  if (await sendsLargeFiles(git, task, remote, commit)) return refuse("lfsPush", "This task changed Git LFS files, which Remy can't push yet. Push the branch from Terminal.");
  const known = await git.ask(task.path, ["rev-parse", "--verify", "--quiet", trackingOf(remote, task.branch)]);
  return (await touches(git, task, known, commit, [".github/workflows"])) ? ["workflows"] : [];
};

/** Pushes what the task has committed, or `only` that commit, whatever came after it. */
export const push = async (git: Git, task: Task, remote: Remote | undefined, tokens: Tokens, only?: { readonly commit: string; readonly signal: AbortSignal }): Promise<Record<string, unknown>> => {
  if (!remote) return refuse("noRemote", "This repository has no remote to push to.");
  const commit = only?.commit ?? (await git.line(task.path, ["rev-parse", "HEAD"]));
  const tracking = trackingOf(remote, task.branch);
  if (!only && (await git.ask(task.path, ["rev-parse", "--verify", "--quiet", tracking])) === commit) return { branch: task.branch, commit };
  const needs = await pushNeeds(git, task, remote, commit);
  try {
    const args = ["push", "--no-verify", "--no-recurse-submodules", "--no-follow-tags", "--", remote.pushUrl, `${commit}:refs/heads/${task.branch}`];
    await talk(git, task.path, remote, tokens, args, { needs, timeoutMs: 600_000, ...(only && { signal: only.signal }) });
  } catch (error) {
    if (!(error instanceof GitError)) throw error;
    if (refusedToken(error)) return fail("authRequired", "GitHub didn't accept the push.", { reason: "github", detail: "GitHub didn't let Remy push to this repository." });
    return pushFailure(error, only !== undefined);
  }
  // Pushing to an address leaves the person's view of the remote behind; bring this one branch up to date.
  await git.run(task.path, ["update-ref", tracking, commit]);
  return { branch: task.branch, commit };
};
