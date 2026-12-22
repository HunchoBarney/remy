import { randomInt } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { Git, GitError, claimOf, claimWorktree, copyIndex, isLinked, real, zeroSplit } from "./git.ts";
import { currentBranch, refuse, type Ignores } from "./projects.ts";

const MAX_UNCOMMITTED_BYTES = 500 * 1024 * 1024;
const MAX_COMPARED_BYTES = 512 * 1024 * 1024;
const LETTERS = "abcdefghijkmnpqrstuvwxyz";

const slug = (text: string, length: number) =>
  text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, length)
    .replace(/^-+|-+$/g, "");

const suffix = () => Array.from({ length: 4 }, () => LETTERS[randomInt(LETTERS.length)]).join("");

export interface Place {
  readonly branch: string;
  readonly path: string;
}

/** A branch and folder nobody uses yet. */
export const choosePlace = async (git: Git, input: { root: string; projectId: string; worktrees: string; title: string }): Promise<Place> => {
  const name = slug(input.title, 40) || "task";
  const folder = join(input.worktrees, `${slug(basename(input.root), 24) || "project"}-${input.projectId.slice(-8)}`);
  for (let attempt = 0; attempt < 20; attempt++) {
    const leaf = `${name}-${suffix()}`;
    const place = { branch: `remy/${leaf}`, path: join(folder, leaf) };
    if (!existsSync(place.path) && !(await git.ask(input.root, ["rev-parse", "--verify", "--quiet", `refs/heads/${place.branch}`]))) return place;
  }
  return refuse("branchTaken", "Remy couldn't pick a free branch name. Try again.");
};

/** The commit a task starts from, and the name to show for it. With `remote`, only a remote's branch will do. */
export const resolveBase = async (git: Git, root: string, base: string | undefined, remote = false): Promise<{ base: string; commit: string }> => {
  const head = await git.line(root, ["rev-parse", "HEAD"]);
  if (base === undefined) return { base: (await currentBranch(git, root)) ?? head, commit: head };
  if (base.startsWith("-") || /[\0\s]/.test(base)) return refuse("unknownBase", "That branch doesn't exist in this project.");
  for (const ref of remote ? [`refs/remotes/${base}`] : [`refs/heads/${base}`, `refs/remotes/${base}`, `refs/remotes/origin/${base}`, `refs/tags/${base}`, ...(/^[0-9a-f]{7,64}$/.test(base) ? [base] : [])]) {
    const commit = await git.ask(root, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]);
    if (commit) return { base, commit };
  }
  return refuse("unknownBase", "That branch doesn't exist in this project.");
};

const sizeOf = (path: string) => {
  try {
    const stats = lstatSync(path);
    return stats.isFile() ? stats.size : 0;
  } catch {
    return 0;
  }
};

/**
 * The person's uncommitted work as a tree, made through a copy of his index: his folder, index and
 * stash are only read. Undefined when there is nothing. Refused when his folder isn't on `commit` any more.
 */
export const snapshotUncommitted = async (git: Git, root: string, commit: string, ignores: Ignores, signal?: AbortSignal): Promise<string | undefined> => {
  const checkCommit = async () => {
    if ((await git.line(root, ["rev-parse", "HEAD"])) !== commit) refuse("uncommittedMoved", "Your folder moved to another commit while this task was starting. Try again.");
  };
  await checkCommit();
  const [changed, conflicts] = await Promise.all([
    git.run(root, [...ignores, "ls-files", "-z", "--modified", "--others", "--exclude-standard"]).then(({ text }) => zeroSplit(text)),
    git.run(root, ["ls-files", "-z", "--unmerged"]).then(({ text }) => text !== ""),
  ]);
  if (conflicts) return refuse("unfinishedMerge", "A merge is unfinished in your folder. Finish it, or start the task without your uncommitted changes.");
  // Without its program, a file meant to be stored encrypted would be copied readable.
  const [filtered] = await git.filtered(root, changed);
  if (filtered !== undefined) {
    return refuse("uncommittedFiltered", `${filtered} goes through a program this project's settings name, which Remy doesn't run. Commit it, or start the task without your uncommitted changes.`);
  }
  let bytes = 0;
  for (const path of changed) {
    bytes += sizeOf(join(root, path));
    if (bytes > MAX_UNCOMMITTED_BYTES) return refuse("uncommittedTooLarge", "Your uncommitted files are over 500 MB. Ignore or commit the large ones, or start the task without them.");
  }
  const scratch = mkdtempSync(join(tmpdir(), "remy-index-"));
  try {
    const env = await copyIndex(git, root, scratch);
    const options = { env, timeoutMs: 300_000, ...(signal ? { signal } : {}) };
    const submodules = await git.submodules(root);
    await git.run(root, [...ignores, "add", "--all", "--", ".", ...submodules.map((path) => `:(exclude,literal)${path}`)], options);
    const tree = await git.line(root, ["write-tree"], options);
    await checkCommit();
    return tree === (await git.line(root, ["rev-parse", `${commit}^{tree}`])) ? undefined : tree;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
};

/** Puts a snapshot into a fresh worktree as uncommitted changes. */
export const applyUncommitted = async (git: Git, path: string, tree: string, signal?: AbortSignal) => {
  await git.run(path, ["read-tree", "-m", "-u", "HEAD", tree], { timeoutMs: 300_000, ...(signal ? { signal } : {}) });
  await git.run(path, ["read-tree", "HEAD"]);
  await git.run(path, ["update-index", "-q", "--refresh"], { allow: [1] });
};

const notReady = (names: readonly string[]) =>
  names.length === 0 ? undefined : `${names.length === 1 ? "The submodule" : "The submodules"} ${names.join(", ")} couldn't be copied and ${names.length === 1 ? "is" : "are"} empty.`;

/** Fills submodules from the copies already in the person's repository, so nothing is downloaded. */
const fillSubmodules = async (git: Git, commonDir: string, path: string, signal?: AbortSignal): Promise<string | undefined> => {
  const listed = await git.run(path, ["config", "--file", ".gitmodules", "--null", "--get-regexp", "^submodule\\..*\\.path$"], { allow: [1, 128] });
  const missing: string[] = [];
  for (const record of zeroSplit(listed.text)) {
    const [key = "", folder = ""] = record.split("\n");
    const name = key.slice("submodule.".length, -".path".length);
    const source = join(commonDir, "modules", name);
    if (name.split("/").includes("..") || !existsSync(source)) {
      missing.push(folder);
      continue;
    }
    try {
      await git.guard(source);
      await git.run(
        path,
        ["-c", "protocol.file.allow=always", "-c", `submodule.${name}.url=${source}`, "-c", `submodule.${name}.active=true`, "submodule", "update", "--init", "--checkout", "--", folder],
        { timeoutMs: 600_000, ...(signal ? { signal } : {}) },
      );
    } catch (error) {
      if (signal?.aborted) throw error;
      missing.push(folder);
    }
  }
  return notReady(missing);
};

/** Creates the branch and its worktree. The answer is one sentence when something is incomplete. */
export const createWorktree = async (
  git: Git,
  input: Place & { threadId: string; root: string; commonDir: string; commit: string; lfs: boolean; signal?: AbortSignal },
): Promise<string | undefined> => {
  const signal = input.signal ? { signal: input.signal } : {};
  mkdirSync(dirname(input.path), { recursive: true, mode: 0o700 });
  await git.run(input.root, ["worktree", "add", "--quiet", "--no-checkout", "--no-track", "-b", input.branch, "--", input.path, input.commit], { timeoutMs: 600_000, ...signal });
  claimWorktree(input);
  return fill(git, input);
};

/** Puts the files into a new worktree, with large files and submodules from what is already on this Mac. */
const fill = async (git: Git, input: { path: string; commonDir: string; lfs: boolean; signal?: AbortSignal }): Promise<string | undefined> => {
  const signal = input.signal ? { signal: input.signal } : {};
  // Settings can depend on the branch or folder, so only the new folder says what a checkout would run.
  await git.guard(input.path);
  await git.run(input.path, ["reset", "--quiet", "--hard"], { timeoutMs: 600_000, ...signal });
  const notes: string[] = [];
  if (input.lfs) {
    await git.run(input.path, ["lfs", "checkout"], { allow: [1, 2], timeoutMs: 600_000, ...signal });
    const files = await git.run(input.path, ["lfs", "ls-files"], { allow: [1, 2], ...signal });
    const absent = files.text.split("\n").filter((line) => /^[0-9a-f]+ - /.test(line)).length;
    if (absent > 0) notes.push(`${absent} large ${absent === 1 ? "file isn't" : "files aren't"} on this Mac yet, so the task sees small placeholders. Run git lfs pull in your folder to get them.`);
  }
  const submodules = existsSync(join(input.path, ".gitmodules")) ? await fillSubmodules(git, input.commonDir, input.path, input.signal) : undefined;
  if (submodules) notes.push(submodules);
  return notes.length > 0 ? notes.join(" ") : undefined;
};

/**
 * Makes the repository forget a task's worktree whose folder is gone. False when Git still has one on
 * record there: the person's own at the same path, whose disk may only be away, or one he locked.
 */
const forgetWorktree = ({ commonDir, path, threadId }: { commonDir: string; path: string; threadId: string }): boolean => {
  const entries = join(commonDir, "worktrees");
  let free = true;
  for (const name of existsSync(entries) ? readdirSync(entries) : []) {
    const entry = join(entries, name);
    if (!existsSync(join(entry, "gitdir")) || real(resolve(entry, readFileSync(join(entry, "gitdir"), "utf8").trimEnd())) !== join(path, ".git")) continue;
    // Git's own command would delete whatever is at the path by then.
    if (claimOf(entry) === threadId && !existsSync(join(entry, "locked")) && !existsSync(path)) rmSync(entry, { recursive: true, force: true });
    else free = false;
  }
  return free;
};

/** Removes a task's folder, and its branch when every commit on it is also somewhere else. The caller has looked for changes: Git's own look would go inside submodules. */
export const removeWorktree = async (git: Git, task: Place & { threadId: string; root: string; commonDir: string }, unmerged: number): Promise<boolean> => {
  const shared = ["--git-dir", task.commonDir];
  if (existsSync(task.path)) await git.run(task.commonDir, [...shared, "worktree", "remove", "--force", "--", task.path], { timeoutMs: 600_000 });
  else forgetWorktree(task);
  if (unmerged > 0) return false;
  return (await git.run(task.commonDir, [...shared, "branch", "--quiet", "-D", "--", task.branch], { allow: [1] })).exitCode === 0;
};

/** Puts back a task's folder from its branch, or from the commit the branch was on. */
export const restoreWorktree = async (git: Git, task: Place & { threadId: string; root: string; commonDir: string; lfs: boolean }, tip: string): Promise<string | undefined> => {
  const shared = ["--git-dir", task.commonDir];
  if (!forgetWorktree(task)) return refuse("folderInTheWay", "Git has another worktree on record where this task's folder was. Remove or unlock that one first.");
  if (!(await git.ask(task.commonDir, [...shared, "rev-parse", "--verify", "--quiet", `refs/heads/${task.branch}`]))) {
    if (!(await git.ask(task.commonDir, [...shared, "rev-parse", "--verify", "--quiet", `${tip}^{commit}`]))) {
      return refuse("branchGone", "This task's branch was deleted and its last commit is gone too.");
    }
    await git.run(task.commonDir, [...shared, "branch", "--no-track", "--", task.branch, tip]);
  }
  const used = (await git.run(task.commonDir, [...shared, "worktree", "list", "--porcelain"])).text.split("\n").includes(`branch refs/heads/${task.branch}`);
  if (used) return refuse("branchInUse", "This task's branch is open in another folder. Switch that folder to another branch first.");
  mkdirSync(dirname(task.path), { recursive: true, mode: 0o700 });
  await git.run(task.commonDir, [...shared, "worktree", "add", "--quiet", "--no-checkout", "--", task.path, task.branch], { timeoutMs: 600_000 });
  claimWorktree(task);
  return fill(git, task);
};

/** The files in a new worktree that differ from `tree`, new and ignored ones included. A missing file isn't one. */
const differing = async (git: Git, path: string, tree: string): Promise<Set<string>> => {
  const scratch = mkdtempSync(join(tmpdir(), "remy-index-"));
  try {
    const env = { GIT_INDEX_FILE: join(scratch, "index") };
    await git.run(path, ["read-tree", tree], { env });
    const [found, gone] = await Promise.all(
      [["--modified", "--others"], ["--deleted"]].map(async (which) => zeroSplit((await git.run(path, ["ls-files", "-z", ...which], { env, timeoutMs: 300_000 })).text)),
    );
    const missing = new Set(gone);
    return new Set(found!.filter((name) => !missing.has(name)));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
};

/** Whether a file is only the beginning of the one Git was writing there, which is how a killed checkout leaves it. */
const cutOff = async (git: Git, path: string, name: string, trees: readonly string[]): Promise<boolean> => {
  const file = join(path, name);
  if (!lstatSync(file).isFile()) return false;
  const there = readFileSync(file);
  for (const tree of trees) {
    const whole = await git.run(path, ["cat-file", "--filters", `${tree}:${name}`], { allow: [128], maxBytes: MAX_COMPARED_BYTES });
    if (whole.exitCode === 0 && there.length < whole.stdout.length && whole.stdout.subarray(0, there.length).equals(there)) return true;
  }
  return false;
};

/** The files in a new worktree that are neither as in one of `trees` nor missing: those Git was cut off in, and those that are someone else's. */
const strange = async (git: Git, path: string, trees: readonly string[]): Promise<{ cut: string[]; theirs: string[] }> => {
  const [first, ...others] = await Promise.all(trees.map((tree) => differing(git, path, tree)));
  const found = { cut: [] as string[], theirs: [] as string[] };
  const names = [...first!].filter((name) => others.every((differ) => differ.has(name)));
  if (names.length === 0) return found;
  const known = new Set((await Promise.all(trees.map(async (tree) => zeroSplit((await git.run(path, ["ls-tree", "-r", "-z", "--name-only", tree])).text)))).flat());
  for (const name of names) found[known.has(name) && (await cutOff(git, path, name, trees)) ? "cut" : "theirs"].push(name);
  return found;
};

/** Whether someone staged anything: the index, once there is one, must have each file as in the commit or in his copied changes. */
const staged = async (git: Git, path: string, trees: readonly string[]): Promise<boolean> => {
  if (!existsSync(await git.line(path, ["rev-parse", "--path-format=absolute", "--git-path", "index"]))) return false;
  const different = await Promise.all(
    trees.map(async (tree) => new Set(zeroSplit((await git.run(path, ["diff-index", "--cached", "--name-only", "--no-renames", "-z", tree, "--"])).text))),
  );
  return [...different[0]!].some((name) => different.every((names) => names.has(name)));
};

/** Whether a worktree holds nothing but what was put there: the commit's files and his copied changes. */
const untouched = async (git: Git, input: Place & { commonDir: string; commit: string; copied?: string }): Promise<boolean> => {
  const { path, commit, copied } = input;
  if (!existsSync(path)) return true;
  if (!isLinked(input)) return existsSync(join(path, ".git")) ? false : readdirSync(path).length === 0;
  await git.guard(path);
  const at = await Promise.all([git.ask(path, ["rev-parse", "HEAD"]), git.ask(path, ["symbolic-ref", "HEAD"])]);
  if (at[0] !== commit || at[1] !== `refs/heads/${input.branch}`) return false;
  // A copy that was cut off left some files as in the commit and some as in his folder.
  const trees = copied === undefined ? [commit] : [commit, copied];
  if ((await strange(git, path, trees)).theirs.length > 0 || (await staged(git, path, trees))) return false;
  for (const name of await git.submodules(path)) {
    const folder = join(path, name);
    if (!existsSync(folder) || readdirSync(folder).length === 0) continue;
    if (!existsSync(join(folder, ".git"))) return false;
    await git.guard(folder);
    if ((await strange(git, folder, ["HEAD"])).theirs.length > 0 || (await staged(git, folder, ["HEAD"]))) return false;
  }
  return true;
};

/** Puts the files a cut-off checkout didn't get to into a worktree that stays, and leaves every other file as it is. */
export const completeWorktree = async (git: Git, input: Place & { commonDir: string; commit: string; copied?: string }): Promise<void> => {
  const { path, commit, copied } = input;
  if (!isLinked(input) || (await git.ask(path, ["rev-parse", "HEAD"])) !== commit) return;
  await git.guard(path);
  for (const name of (await strange(git, path, copied === undefined ? [commit] : [commit, copied])).cut) rmSync(join(path, name));
  const index = await git.line(path, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);
  // Whoever held it is gone.
  rmSync(`${index}.lock`, { force: true });
  if (!existsSync(index)) await git.run(path, ["read-tree", "HEAD"]);
  await git.run(path, ["checkout-index", "--all", "--index", "--quiet"], { allow: [1], timeoutMs: 600_000 });
};

/** Undoes a worktree nothing ever ran in. False when its folder holds anything of someone else's, and then it stays. */
export const undoWorktree = async (git: Git, input: Place & { threadId: string; commonDir: string; commit: string; copied?: string }): Promise<boolean> => {
  try {
    if (!(await untouched(git, input))) return false;
  } catch (error) {
    if (error instanceof GitError) return false;
    throw error;
  }
  const shared = ["--git-dir", input.commonDir];
  if (existsSync(join(input.path, ".git"))) {
    await git.run(input.commonDir, [...shared, "worktree", "remove", "--force", "--force", "--", input.path], { timeoutMs: 300_000 });
  } else {
    if (existsSync(input.path)) rmdirSync(input.path);
    forgetWorktree(input);
  }
  await git.run(input.commonDir, [...shared, "update-ref", "-d", `refs/heads/${input.branch}`, input.commit], { allow: [1, 128] });
  return true;
};
