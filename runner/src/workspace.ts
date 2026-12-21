import { createHash } from "node:crypto";
import { chownSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { run, type Identity, type Ran } from "./proc.ts";
import type { RunSpec } from "./protocol.ts";

export interface Author { name: string; email: string }

interface Options {
  root: string;
  /** Where `owner/name` is cloned from and pushed to: a gateway that adds the credential, never a URL that holds one. */
  remote: (spec: RunSpec) => string;
  author: Author;
  env: Record<string, string>;
  as?: Identity;
}

/** Nothing in a cloned repository gets to choose what our own git commands run. */
const SAFE = ["core.hooksPath=/dev/null", "core.fsmonitor=false", "credential.helper=", "protocol.ext.allow=never", "gc.auto=0"]
  .flatMap((setting) => ["-c", setting]);

/** One bare copy of each repository, shared by every run on it, and one worktree and branch for each run. */
export class Workspaces {
  private readonly options: Options;
  private readonly busy = new Map<string, Promise<unknown>>();

  constructor(options: Options) {
    this.options = options;
    for (const dir of [options.root, join(options.root, "repos"), join(options.root, "trees")]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (options.as) chownSync(dir, options.as.uid, options.as.gid);
    }
  }

  tree(runId: string): string { return join(this.options.root, "trees", runId); }

  /** The run's worktree, made if it isn't there yet. Returns the commit the work starts from. */
  async prepare(spec: RunSpec, signal: AbortSignal): Promise<string> {
    const repo = this.repo(spec);
    const tree = this.tree(spec.runId);
    await this.alone(repo, async () => {
      if (!existsSync(join(repo, "HEAD"))) {
        rmSync(repo, { recursive: true, force: true });
        await this.git(this.options.root, ["init", "--quiet", "--bare", repo], signal);
      }
      if (existsSync(join(tree, ".git"))) return;
      // The task branch may already be on the remote, when this run carries on earlier work.
      await this.git(repo, ["fetch", "--quiet", "--no-tags", "--force", "--prune", this.options.remote(spec),
        `+refs/heads/${spec.base}:refs/remy/base/${spec.base}`, `+refs/heads/${spec.branch}*:refs/remy/task/${spec.branch}*`], signal);
      const earlier = `refs/remy/task/${spec.branch}`;
      const start = (await this.git(repo, ["rev-parse", "--verify", "--quiet", earlier], signal, true)).code === 0
        ? earlier : `refs/remy/base/${spec.base}`;
      await this.git(repo, ["worktree", "prune"], signal);
      await this.release(repo, spec.branch, signal);
      await this.git(repo, ["worktree", "add", "--quiet", "--force", "-B", spec.branch, tree, start], signal);
    });
    return (await this.git(tree, ["merge-base", "HEAD", `refs/remy/base/${spec.base}`], signal)).out.trim();
  }

  /** Commits everything not ignored. Returns the new head, or undefined when the run changed nothing. */
  async commit(spec: RunSpec, from: string, message: string, signal: AbortSignal): Promise<string | undefined> {
    const tree = this.tree(spec.runId);
    await this.git(tree, ["add", "--all"], signal);
    const { name, email } = this.options.author;
    if ((await this.git(tree, ["diff", "--cached", "--quiet"], signal, true)).code !== 0) {
      await this.git(tree, ["-c", `user.name=${name}`, "-c", `user.email=${email}`, "-c", "commit.gpgSign=false",
        "commit", "--quiet", "--no-verify", "-m", message], signal);
    }
    const head = (await this.git(tree, ["rev-parse", "HEAD"], signal)).out.trim();
    return head === from ? undefined : head;
  }

  async stat(spec: RunSpec, from: string, signal: AbortSignal): Promise<{ files: number; added: number; removed: number }> {
    const { out } = await this.git(this.tree(spec.runId), ["diff", "--numstat", from, "HEAD"], signal);
    const rows = out.split("\n").filter(Boolean).map((row) => row.split("\t"));
    const total = (column: number) => rows.reduce((sum, row) => sum + (Number(row[column]) || 0), 0);
    return { files: rows.length, added: total(0), removed: total(1) };
  }

  /** Never forced: if the branch moved on the remote, the push fails and says so. */
  async push(spec: RunSpec, signal: AbortSignal): Promise<void> {
    await this.git(this.tree(spec.runId), ["push", "--quiet", "--no-verify", this.options.remote(spec), `HEAD:refs/heads/${spec.branch}`], signal);
  }

  /** True if deleting the worktree would lose something that isn't at `delivered`. */
  async unsaved(spec: RunSpec, delivered: string, signal: AbortSignal): Promise<boolean> {
    const tree = this.tree(spec.runId);
    if (!existsSync(join(tree, ".git"))) return false;
    return (await this.git(tree, ["status", "--porcelain"], signal)).out !== ""
      || (await this.git(tree, ["rev-parse", "HEAD"], signal)).out.trim() !== delivered;
  }

  /** The start of the diff, up to `limit` characters. */
  async diff(spec: RunSpec, from: string, limit: number, signal: AbortSignal): Promise<string> {
    // Includes work not committed yet, and files git doesn't know, without touching the agent's own index.
    const tree = this.tree(spec.runId);
    const index = { GIT_INDEX_FILE: join(this.options.root, "trees", `.${spec.runId}.index`) };
    try {
      await this.git(tree, ["read-tree", "HEAD"], signal, false, index);
      await this.git(tree, ["add", "--all"], signal, false, index);
      return (await this.git(tree, ["diff", "--cached", "--no-ext-diff", "--no-textconv", from], signal, false, index, limit)).out;
    } finally {
      rmSync(index.GIT_INDEX_FILE, { force: true });
    }
  }

  async remove(spec: RunSpec): Promise<void> {
    const repo = this.repo(spec);
    const signal = AbortSignal.timeout(60_000);
    rmSync(this.tree(spec.runId), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    if (!existsSync(repo)) return;
    await this.alone(repo, async () => {
      await this.git(repo, ["worktree", "prune"], signal);
      await this.git(repo, ["branch", "-D", spec.branch], signal, true);
    });
  }

  /** Git allows a branch in one worktree only, and an ended run keeps its own until it's closed. */
  private async release(repo: string, branch: string, signal: AbortSignal): Promise<void> {
    const { out } = await this.git(repo, ["worktree", "list", "--porcelain"], signal);
    for (const entry of out.split("\n\n")) {
      if (!entry.split("\n").includes(`branch refs/heads/${branch}`)) continue;
      await this.git(entry.slice("worktree ".length, entry.indexOf("\n")), ["update-ref", "--no-deref", "HEAD", "HEAD"], signal);
    }
  }

  private repo(spec: RunSpec): string {
    return join(this.options.root, "repos", `${createHash("sha256").update(spec.repo.toLowerCase()).digest("hex").slice(0, 24)}.git`);
  }

  private async git(cwd: string, args: string[], signal: AbortSignal, mayFail = false, env = {}, first?: number): Promise<Ran> {
    const ran = await run(["git", ...SAFE, ...args], {
      cwd, signal, first, as: this.options.as,
      env: { ...this.options.env, ...env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null" },
    });
    if (ran.code !== 0 && !mayFail) throw new Error(`git ${args[0]}: ${ran.err.trim().slice(-500) || `exit ${ran.code}`}`);
    return ran;
  }

  /** One git command that changes a shared repository at a time. */
  private async alone<T>(key: string, work: () => Promise<T>): Promise<T> {
    const mine = (this.busy.get(key) ?? Promise.resolve()).then(work, work);
    this.busy.set(key, mine.catch(() => {}));
    return mine;
  }
}
