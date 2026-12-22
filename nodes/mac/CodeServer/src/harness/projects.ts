import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { ProtocolError } from "../protocol.ts";
import { Git, GitError, absolute, real, zeroSplit } from "./git.ts";
import type { Setup, SavedSetup } from "./setup.ts";
import { suggestSetup } from "./setup.ts";

export interface Remote extends RemoteAddress {
  /** Where to push, and whether that takes a GitHub token. Neither leaves the helper. */
  readonly pushUrl: string;
  readonly usesToken: boolean;
}

export interface RemoteAddress {
  readonly name: string;
  readonly host: string;
  readonly owner: string;
  readonly repo: string;
  readonly url: string;
}

export interface ProjectInfo {
  readonly projectId: string;
  readonly root: string;
  readonly name: string;
  readonly commonDir: string;
  readonly branch?: string;
  readonly head: string;
  readonly defaultBranch?: string;
  /** The repository its tasks are pushed to, by the repository's own name. */
  readonly remote?: { readonly host: string; readonly owner: string; readonly name: string; readonly url: string };
  readonly linkedWorktree: boolean;
  readonly dirty: { readonly staged: number; readonly unstaged: number; readonly untracked: number };
  readonly submodules: number;
  readonly lfs: "none" | "ready" | "missingTool";
  readonly hooks: readonly string[];
  readonly setup: Setup;
  readonly warnings: ReadonlyArray<{ readonly reason: string; readonly detail: string }>;
}

/** Git arguments that make it ignore what the person's own Git ignores in a folder. */
export type Ignores = readonly string[];

/** A folder Remy can't use, with a word the app can phrase and one plain sentence. */
export const refuse = (reason: string, detail: string, extra: Record<string, unknown> = {}): never => {
  throw new ProtocolError("invalid", detail, { reason, detail, ...extra });
};

/** One id per repository, whichever of its worktrees was chosen: its shared Git folder. */
export const projectIdOf = (commonDir: string) => `repo-${createHash("sha256").update(commonDir).digest("hex").slice(0, 32)}`;

/** Tells a repository from another one that is put at the same path: Git's own folder for it, as the disk knows it. Undefined when it is gone. */
export const repositoryAt = (commonDir: string): string | undefined => {
  const stats = statSync(commonDir, { bigint: true, throwIfNoEntry: false });
  return stats && createHash("sha256").update(`${stats.ino}:${stats.birthtimeNs}`).digest("hex").slice(0, 16);
};

export const HOOKS = ["pre-commit", "prepare-commit-msg", "commit-msg", "post-checkout", "post-commit", "pre-push"];

const LOOPBACK = /^(?:127\.0\.0\.1|localhost)(?::\d+)?$/;

/** Reads a remote's address without any password in it. Undefined when it names no owner and repository. */
export const parseRemote = (name: string, url: string): RemoteAddress | undefined => {
  const web = /^(https?):\/\/(?:[^@/]+@)?([^/]+)\/(.+?)\/([^/]+?)(?:\.git)?\/?$/.exec(url);
  const ssh =
    /^(ssh|git):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+?)\/([^/]+?)(?:\.git)?\/?$/.exec(url) ??
    /^()(?:[^@/\s]+@)?([^/:\s]+):(?!\/\/)\/?(.+?)\/([^/]+?)(?:\.git)?\/?$/.exec(url);
  const match = web ?? ssh;
  if (!match) return undefined;
  const [, scheme, named, owner, repo] = match as unknown as [string, string, string, string, string];
  // People with two accounts name an SSH host like github.com-work in their SSH settings.
  const host = (ssh ? named.replace(/^github\.com[-_].*$/i, "github.com") : named).toLowerCase();
  return { name, host, owner, repo, url: `${scheme === "http" && LOOPBACK.test(host) ? "http" : "https"}://${host}/${owner}/${repo}` };
};

/** The remote a task's branch goes to: `origin`, or the only other one. */
export const pushRemote = async (git: Git, root: string): Promise<Remote | undefined> => {
  const names = (await git.line(root, ["remote"])).split("\n").filter(Boolean);
  const name = names.includes("origin") ? "origin" : names[0];
  if (name === undefined) return undefined;
  const url = await git.line(root, ["config", "--get", `remote.${name}.url`]);
  if (/^(?:\/|\.\.?\/|file:\/\/)/.test(url)) {
    return { name, host: "", owner: "", repo: basename(url), url, pushUrl: url.startsWith(".") ? absolute(root, url) : url, usesToken: false };
  }
  const address = parseRemote(name, url);
  if (address && (address.host === "github.com" || address.host.endsWith(".ghe.com") || LOOPBACK.test(address.host))) {
    return { ...address, pushUrl: `${address.url}.git`, usesToken: true };
  }
  return refuse("unsupportedHost", "Remy can only push to GitHub. Push this branch from Terminal.");
};

/** The branch a folder is on. Git's own short names change when a branch and a remote's share one. */
export const currentBranch = async (git: Git, root: string): Promise<string | undefined> =>
  (await git.ask(root, ["symbolic-ref", "--quiet", "HEAD"]))?.replace(/^refs\/heads\//, "");

/** Repositories directly inside a folder that isn't one, so the app can offer them. */
const repositoriesInside = (folder: string): string[] => {
  const found: string[] = [];
  const look = (directory: string, depth: number) => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (found.length >= 50) return;
      if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const path = join(directory, entry.name);
      if (existsSync(join(path, ".git"))) found.push(path);
      else if (depth > 0) look(path, depth - 1);
    }
  };
  look(folder, 1);
  return found.sort();
};

const checkFolder = (path: unknown): string => {
  if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0")) return refuse("notFound", "That folder can't be opened.");
  let stats;
  try {
    stats = statSync(path);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EACCES" || (error as NodeJS.ErrnoException).code === "EPERM"
      ? refuse("noPermission", "Remy isn't allowed to read this folder.")
      : refuse("notFound", "That folder isn't there any more.");
  }
  if (!stats.isDirectory()) return refuse("notFolder", "Choose a folder, not a file.");
  try {
    accessSync(path, constants.R_OK | constants.X_OK);
  } catch {
    return refuse("noPermission", "Remy isn't allowed to read this folder.");
  }
  return real(path);
};

/** The repository a folder belongs to. Reads only; no setting in it can refuse a project. */
export const locate = async (git: Git, path: unknown): Promise<{ root: string; commonDir: string; gitDir: string }> => {
  const folder = checkFolder(path);
  let answer: string[];
  try {
    answer = (await git.line(folder, ["rev-parse", "--is-bare-repository", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"])).split("\n");
  } catch (error) {
    if (!(error instanceof GitError)) throw error;
    if (error.stderr === "ENOENT") return refuse("gitMissing", "Git isn't installed on this Mac. Install Apple's command line tools, then try again.");
    if (/must be run in a work tree/.test(error.stderr) || /cannot use bare repository/.test(error.stderr)) {
      return refuse("bareRepository", "This is a bare repository with no files to work on. Choose a normal clone.");
    }
    if (/not a git repository/i.test(error.stderr) && !existsSync(join(folder, ".git"))) {
      const repositories = repositoriesInside(folder);
      return refuse(
        "notRepository",
        repositories.length > 0 ? "This folder isn't a Git repository, but it contains some. Choose one of them." : "This folder isn't a Git repository.",
        { repositories },
      );
    }
    if (/dubious ownership/.test(error.stderr)) return refuse("noPermission", "This repository belongs to another user of this Mac.");
    return refuse("unreadableRepository", "Git can't read this repository. Open it in Terminal and run git status to see why.");
  }
  if (answer[0] === "true" || answer.length < 4) return refuse("bareRepository", "This is a bare repository with no files to work on. Choose a normal clone.");
  const root = real(answer[1]!);
  return { root, gitDir: real(answer[2]!), commonDir: real(absolute(folder, answer[3]!)) };
};

const counts = (porcelain: string) => {
  const dirty = { staged: 0, unstaged: 0, untracked: 0 };
  const records = porcelain.split("\0");
  for (let index = 0; index < records.length; index++) {
    const record = records[index]!;
    if (record.length < 3) continue;
    const [x, y] = [record[0]!, record[1]!];
    if (x === "?") dirty.untracked++;
    else {
      if (x !== " ") dirty.staged++;
      if (y !== " ") dirty.unstaged++;
    }
    if (x === "R" || x === "C") index++;
  }
  return dirty;
};

export const inspect = async (git: Git, path: unknown, saved: (projectId: string) => SavedSetup, hasLfs: () => boolean, ignores: (root: string) => Promise<Ignores>): Promise<ProjectInfo> => {
  const { root, commonDir, gitDir } = await locate(git, path);
  const programs = await git.guard(root);
  const seen = await ignores(root);
  const head = await git.ask(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (!head) return refuse("noCommits", "This repository has no commits yet. Make a first commit, then try again.");
  const [branch, status, remotes, gitlinks, attributes, hooksPath, originHead] = await Promise.all([
    currentBranch(git, root),
    git.run(root, [...seen, "status", "--porcelain", "-z", "--untracked-files=normal", "--ignore-submodules=all"], { timeoutMs: 120_000 }).then(({ text }) => counts(text)),
    git.ask(root, ["config", "--get-regexp", "^remote\\..*\\.url$"]),
    git.run(root, ["ls-files", "--stage", "-z"]).then(({ text }) => zeroSplit(text).filter((entry) => entry.startsWith("160000 ")).length),
    git.run(root, ["grep", "-lI", "-e", "filter=lfs", "HEAD", "--", ".gitattributes", "**/.gitattributes"], { allow: [1, 128] }).then(({ exitCode }) => exitCode === 0),
    git.run(root, ["config", "--local", "--get", "core.hooksPath"], { allow: [1], env: { GIT_CONFIG_COUNT: "0" } }).then(({ text }) => text.trim()),
    git.ask(root, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]),
  ]);
  const parsed = (remotes ?? "").split("\n").flatMap((line) => {
    const space = line.indexOf(" ");
    const remote = space === -1 ? undefined : parseRemote(line.slice("remote.".length, space).replace(/\.url$/, ""), line.slice(space + 1));
    return remote ? [remote] : [];
  });
  const remote = parsed.find(({ name }) => name === "origin") ?? parsed[0];
  let defaultBranch = originHead?.replace(/^refs\/remotes\/origin\//, "");
  for (const name of ["main", "master", "trunk", "develop"]) {
    if (defaultBranch) break;
    if (await git.ask(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`])) defaultBranch = name;
  }
  const hooksFolder = hooksPath ? absolute(root, hooksPath) : join(commonDir, "hooks");
  const lfs = attributes ? (hasLfs() ? "ready" : "missingTool") : "none";
  const projectId = projectIdOf(commonDir);
  const warnings: Array<{ reason: string; detail: string }> = [];
  if (lfs === "missingTool") warnings.push({ reason: "lfsMissing", detail: "This project keeps large files in Git LFS, which isn't installed. Tasks see small placeholder files instead." });
  if (programs.some((name) => name !== "lfs")) {
    warnings.push({ reason: "filters", detail: "This project's settings run a program on some of its files. Tasks don't run it, so they see those files as Git stores them." });
  }
  if (existsSync(join(gitDir, "MERGE_HEAD")) || existsSync(join(gitDir, "rebase-merge")) || existsSync(join(gitDir, "rebase-apply"))) {
    warnings.push({ reason: "unfinishedMerge", detail: "A merge or rebase is unfinished here. Tasks start from the last commit." });
  }
  return {
    projectId,
    root,
    name: basename(gitDir === commonDir || basename(commonDir) !== ".git" ? root : dirname(commonDir)),
    commonDir,
    ...(branch ? { branch } : {}),
    head,
    ...(defaultBranch ? { defaultBranch } : {}),
    ...(remote ? { remote: { host: remote.host, owner: remote.owner, name: remote.repo, url: remote.url } } : {}),
    linkedWorktree: gitDir !== commonDir,
    dirty: status,
    submodules: gitlinks,
    lfs,
    hooks: HOOKS.filter((name) => existsSync(join(hooksFolder, name)) || existsSync(join(root, ".husky", name))),
    setup: { ...saved(projectId), ...suggestSetup(root) },
    warnings,
  };
};
