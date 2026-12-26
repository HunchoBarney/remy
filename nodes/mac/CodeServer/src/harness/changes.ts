import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fail } from "../protocol.ts";
import { Git, absolute, copyIndex, inside, isWorktree, real, zeroSplit } from "./git.ts";
import { HOOKS, refuse } from "./projects.ts";
import type { Task } from "./state.ts";

export interface ChangedFile {
  readonly path: string;
  readonly oldPath?: string;
  readonly status: "added" | "modified" | "deleted" | "renamed";
  readonly additions?: number;
  readonly deletions?: number;
  readonly binary: boolean;
}

const MAX_FILES = 2_000;
const PART_BYTES = 512 * 1024;
const LINE_BUDGET = 900 * 1024;
// A submodule counts as the commit it is on. Looking for changes inside it would start a Git there that follows its settings.
const SHALLOW = "--ignore-submodules=dirty";
const DIFF = ["--no-ext-diff", "--no-textconv", "--no-color", "--submodule=short", SHALLOW, "-M"] as const;

/** Repositories the agent cloned inside its folder: Git would record each as a broken submodule. */
const nestedRepositories = async (git: Git, path: string) =>
  zeroSplit((await git.run(path, ["ls-files", "-z", "--others", "--exclude-standard"])).text).filter((name) => name.endsWith("/"));

/** What `git add` may look at. It looks inside a submodule whatever it is told, so those are left out too. */
const addable = async (git: Git, path: string, submodules: readonly string[]) => [
  ".",
  ...[...(await nestedRepositories(git, path)).map((folder) => folder.slice(0, -1)), ...submodules].map((folder) => `:(exclude,literal)${folder}`),
];

/** Runs `use` with a copy of the index that also knows new files, so a diff shows them. The real index stays. */
const withNewFiles = async <A>(git: Git, path: string, use: (env: NodeJS.ProcessEnv) => Promise<A>, signal?: AbortSignal): Promise<A> => {
  const scratch = mkdtempSync(join(tmpdir(), "remy-index-"));
  try {
    await git.guard(path);
    const env = await copyIndex(git, path, scratch);
    await git.run(path, ["add", "--intent-to-add", "--all", "--sparse", "--", ...(await addable(git, path, await git.submodules(path)))], { env, timeoutMs: 120_000, signal });
    return await use(env);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
};

const STATUS: Record<string, ChangedFile["status"]> = { A: "added", D: "deleted", R: "renamed", C: "added" };

/** Reads `git diff --raw --numstat -z`: every file's record, then every file's counts in the same order. */
export const parseChanges = (output: string): ChangedFile[] => {
  const parts = output.split("\0");
  const files: Array<{ path: string; oldPath?: string; status: ChangedFile["status"] }> = [];
  let at = 0;
  for (; parts[at]?.startsWith(":"); ) {
    const letter = parts[at]!.split(" ")[4]![0]!;
    const moved = letter === "R" || letter === "C";
    const from = parts[at + 1]!;
    files.push({ path: moved ? parts[at + 2]! : from, ...(letter === "R" ? { oldPath: from } : {}), status: STATUS[letter] ?? "modified" });
    at += moved ? 3 : 2;
  }
  return files.map((file) => {
    const [additions = "-", deletions = "-", path = ""] = (parts[at] ?? "").split("\t");
    at += path === "" ? 3 : 1;
    const binary = additions === "-";
    return { ...file, ...(binary ? {} : { additions: Number(additions), deletions: Number(deletions) }), binary };
  });
};

export const changedFiles = (git: Git, task: Task, since = task.baseCommit): Promise<ChangedFile[]> =>
  withNewFiles(git, task.path, async (env) => parseChanges((await git.run(task.path, ["diff", ...DIFF, "--raw", "--numstat", "-z", since, "--"], { env })).text));

/** What one commit has that another doesn't, whatever is in the folder. */
export const changedBetween = async (git: Git, task: Task, since: string, commit: string): Promise<ChangedFile[]> =>
  parseChanges((await git.run(task.path, ["diff", ...DIFF, "--raw", "--numstat", "-z", since, commit, "--"])).text);

export const sizeOf = (files: readonly ChangedFile[]) => ({
  files: files.length,
  additions: files.reduce((sum, file) => sum + (file.additions ?? 0), 0),
  deletions: files.reduce((sum, file) => sum + (file.deletions ?? 0), 0),
});

export const changesSize = async (git: Git, task: Task) => sizeOf(await changedFiles(git, task));

/** All that a task changed as one diff, or one file of it. */
export const wholeDiff = async (git: Git, task: Task, path?: string, signal?: AbortSignal): Promise<Buffer> => {
  let only: string[] = [];
  if (path !== undefined) {
    const file = (await changedFiles(git, task)).find((candidate) => candidate.path === path);
    if (!file) return Buffer.alloc(0);
    only = [file.path, ...(file.oldPath === undefined ? [] : [file.oldPath])].map((name) => `:(top,literal)${name}`);
  }
  return withNewFiles(git, task.path, async (env) => (await git.run(task.path, ["diff", ...DIFF, task.baseCommit, "--", ...only], { env, maxBytes: 256 * 1024 * 1024, signal })).stdout, signal);
};

/** Another one for every other diff, and empty for none. */
export const markOf = (diff: Buffer) => (diff.length === 0 ? "" : createHash("sha256").update(diff).digest("hex"));

/** The size of a task's changes, and their mark. */
export const changesMark = async (git: Git, task: Task) => ({ ...(await changesSize(git, task)), mark: markOf(await wholeDiff(git, task)) });

const uncommittedCount = async (git: Git, path: string) => {
  await git.guard(path);
  const { text } = await git.run(path, ["status", "--porcelain", "-z", "--untracked-files=all", "--no-renames", SHALLOW]);
  return zeroSplit(text).length;
};

export const remoteName = async (git: Git, root: string): Promise<string | undefined> => {
  const names = (await git.line(root, ["remote"])).split("\n").filter(Boolean);
  return names.includes("origin") ? "origin" : names[0];
};

export const changesStatus = async (git: Git, task: Task): Promise<Record<string, unknown>> => {
  const [files, head, uncommitted, remote] = await Promise.all([
    changedFiles(git, task),
    git.line(task.path, ["rev-parse", "HEAD"]),
    uncommittedCount(git, task.path),
    remoteName(git, task.path),
  ]);
  const [ahead, published] = await Promise.all([
    git.line(task.path, ["rev-list", "--count", `${task.baseCommit}..HEAD`]),
    remote === undefined ? undefined : git.ask(task.path, ["rev-parse", "--verify", "--quiet", `refs/remotes/${remote}/${task.branch}`]),
  ]);
  return {
    branch: task.branch,
    base: task.base,
    head,
    ahead: Number(ahead),
    pushed: published === head,
    uncommitted,
    files: files.slice(0, MAX_FILES),
    more: files.length > MAX_FILES,
  };
};

/** A part of a long text that fits one protocol line, cut between characters. */
export const part = (whole: Buffer, offset: number): { text: string; next?: number } => {
  let end = Math.min(whole.length, offset + PART_BYTES);
  const back = () => {
    while (end > offset && end < whole.length && (whole[end]! & 0xc0) === 0x80) end--;
  };
  back();
  let text = whole.subarray(offset, end).toString("utf8");
  while (Buffer.byteLength(JSON.stringify(text)) > LINE_BUDGET) {
    end = offset + Math.floor((end - offset) / 2);
    back();
    text = whole.subarray(offset, end).toString("utf8");
  }
  return { text, ...(end < whole.length ? { next: end } : {}) };
};

const KEPT_DIFFS = 16;
const KEPT_DIFF_BYTES = 64 * 1024 * 1024;

/** Diffs in parts. The later parts of one come from the text its first part was cut from, or not at all. */
export class Diffs {
  private readonly kept = new Map<string, Buffer>();

  async read(git: Git, task: Task, path: string | undefined, offset: number): Promise<Record<string, unknown>> {
    const key = `${task.threadId}\0${path ?? ""}`;
    const whole = offset === 0 ? await wholeDiff(git, task, path) : this.kept.get(key);
    this.kept.delete(key);
    if (whole === undefined || offset > whole.length) return fail("stale", "The change is different now. Read it again.");
    const { text, next } = part(whole, offset);
    // Kept after the last part too, so a repeated request gets the same answer.
    if (next !== undefined || offset > 0) {
      this.kept.set(key, whole);
      let bytes = 0;
      for (const [index, [old, text]] of [...this.kept].reverse().entries()) {
        bytes += text.length;
        if (index >= KEPT_DIFFS || (bytes > KEPT_DIFF_BYTES && (index > 0 || next === undefined))) this.kept.delete(old);
      }
    }
    return { diff: text, ...(next === undefined ? {} : { next }) };
  }
}

const presentHooks = async (git: Git, task: Task): Promise<string[]> => {
  const configured = (await git.run(task.root, ["config", "--local", "--get", "core.hooksPath"], { allow: [1], env: { GIT_CONFIG_COUNT: "0" } })).text.trim();
  const folder = configured ? absolute(task.path, configured) : join(task.commonDir, "hooks");
  return HOOKS.filter((name) => !name.startsWith("pre-push") && !name.startsWith("post-") && (existsSync(join(folder, name)) || existsSync(join(task.path, ".husky", name))));
};

export const commit = async (
  git: Git,
  task: Task,
  input: { message: string; paths: readonly string[] | undefined; name: string | undefined; email: string | undefined },
): Promise<Record<string, unknown>> => {
  if (!input.name || !input.email) return refuse("noIdentity", "Git doesn't know your name and email yet. Set user.name and user.email, then commit again.");
  const conflicts = await git.run(task.path, ["ls-files", "-z", "--unmerged"]);
  if (conflicts.text !== "") return refuse("conflicts", "Some files still have conflicts. Resolve them first.");
  const files = input.paths === undefined ? [] : await changedFiles(git, task, "HEAD");
  const chosen = input.paths?.flatMap((path) => {
    const oldPath = files.find((file) => file.path === path)?.oldPath;
    return [path, ...(oldPath === undefined ? [] : [oldPath])];
  });
  const waiting = zeroSplit((await git.run(task.path, ["ls-files", "-z", "--modified", "--others", "--exclude-standard"])).text);
  const [needy] = await git.filtered(task.path, chosen === undefined ? waiting : waiting.filter((path) => chosen.includes(path)));
  if (needy !== undefined) return refuse("filtered", `${needy} goes through a program this project's settings name, which Remy doesn't run. Commit it from Terminal.`);
  const submodules = await git.submodules(task.path);
  const literal = (path: string) => `:(top,literal)${path}`;
  // A chosen path that is already committed, or was never there, must not fail the others.
  const present: string[] = [];
  for (const path of chosen ?? []) {
    if ((await git.run(task.path, ["status", "--porcelain", "-z", "--untracked-files=all", SHALLOW, "--", literal(path)])).text !== "") present.push(path);
  }
  // Outside a sparse checkout, `git add` doesn't find a deleted file by its name.
  const sparse = (await git.ask(task.path, ["config", "--type=bool", "--get", "core.sparseCheckout"])) === "true";
  const byIndex = present.filter((path) => submodules.includes(path) || (sparse && lstatSync(join(task.path, path), { throwIfNoEntry: false }) === undefined));
  const add = chosen === undefined ? await addable(git, task.path, submodules) : present.filter((path) => !byIndex.includes(path)).map(literal);
  if (add.length > 0) await git.run(task.path, ["add", "--all", "--sparse", "--", ...add], { timeoutMs: 300_000 });
  const moved = chosen === undefined ? submodules : byIndex;
  if (moved.length > 0) await git.run(task.path, ["update-index", "--remove", "-z", "--stdin"], { input: moved.join("\0") });
  const only = chosen === undefined ? [] : ["--", ...present.map(literal)];
  const staged = chosen !== undefined && present.length === 0 ? "" : (await git.run(task.path, ["diff", "--cached", "--name-only", "--no-renames", SHALLOW, "-z", "HEAD", ...only])).text;
  if (staged === "") return refuse("nothingToCommit", "There is nothing new to commit.");
  await git.run(
    task.path,
    ["-c", `user.name=${input.name}`, "-c", `user.email=${input.email}`, "commit", "--quiet", "--no-verify", "--cleanup=strip", "--file=-", ...(chosen === undefined ? [] : ["--only", ...only])],
    { input: input.message, timeoutMs: 300_000 },
  );
  return { commit: await git.line(task.path, ["rev-parse", "HEAD"]), files: zeroSplit(staged).length, skippedHooks: await presentHooks(git, task) };
};

/** Commits of a task that nothing else in the repository, or known on a remote, holds. */
export const unmergedCount = async (git: Git, task: Task): Promise<number> => {
  const branch = `refs/heads/${task.branch}`;
  const elsewhere = ["--not", `--exclude=${task.branch}`, "--branches", "--remotes", "--tags"];
  const there = isWorktree(task);
  return Number(
    there
      ? await git.line(task.path, ["rev-list", "--count", branch, "HEAD", ...elsewhere])
      : await git.line(task.commonDir, ["--git-dir", task.commonDir, "rev-list", "--count", branch, ...elsewhere]),
  );
};

/**
 * Submodules with work that is nowhere else. Their folders are the agent's to change, so Git is
 * pointed at each one's own data beside the repository's, never at what the folder says.
 */
const busySubmodules = async (git: Git, task: Task): Promise<string[]> => {
  const entries = zeroSplit((await git.run(task.path, ["ls-files", "--stage", "-z"])).text).filter((entry) => entry.startsWith("160000 "));
  if (entries.length === 0) return [];
  const own = await git.line(task.path, ["rev-parse", "--absolute-git-dir"]);
  const busy: string[] = [];
  for (const entry of entries) {
    const [head = "", folder = ""] = entry.split("\t");
    const place = join(task.path, folder);
    if (!existsSync(place) || readdirSync(place).length === 0) continue;
    let gitDir: string;
    try {
      gitDir = real(absolute(place, /^gitdir: (.+)$/m.exec(readFileSync(join(place, ".git"), "utf8"))?.[1] ?? ""));
    } catch {
      gitDir = "";
    }
    if (!inside(gitDir, join(own, "modules"))) {
      busy.push(folder);
      continue;
    }
    const sub = ["--git-dir", gitDir, "--work-tree", place];
    await git.guard(place, sub);
    const inner = await git.submodules(place, sub).catch(() => [""]);
    // One inside another isn't looked into, so it stays.
    if (inner.some((name) => name === "" || (existsSync(join(place, name)) && readdirSync(join(place, name)).length > 0))) {
      busy.push(folder);
      continue;
    }
    const [status, commits] = await Promise.all([
      git.run(place, [...sub, "status", "--porcelain", "-z", SHALLOW], { allow: [128] }),
      git.run(place, [...sub, "rev-list", "--count", "--all", "--not", "--remotes", head.split(" ")[1]!], { allow: [128] }),
    ]);
    if (status.exitCode !== 0 || status.text !== "" || commits.text.trim() !== "0") busy.push(folder);
  }
  return busy;
};

export const keptBecause = async (git: Git, task: Task): Promise<{ reason: "uncommitted" | "unmerged"; detail: string } | undefined> => {
  const uncommitted = await uncommittedCount(git, task.path);
  if (uncommitted > 0) return { reason: "uncommitted", detail: `${uncommitted} ${uncommitted === 1 ? "file has" : "files have"} changes that aren't committed.` };
  const [submodule] = await busySubmodules(git, task);
  if (submodule !== undefined) return { reason: "uncommitted", detail: `The submodule ${submodule} has changes that are only here.` };
  const unmerged = await unmergedCount(git, task);
  if (unmerged > 0) return { reason: "unmerged", detail: `${unmerged} ${unmerged === 1 ? "commit is" : "commits are"} only in this task.` };
  return undefined;
};
