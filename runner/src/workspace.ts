import { createHash } from "node:crypto";
import { chmodSync, chownSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { CheckInput } from "./check-input.ts";
import { setTimeout as sleep } from "node:timers/promises";
import { replace } from "./journal.ts";
import { run, type Identity, pipe, type Ran, type RunOptions } from "./proc.ts";
import type { RunSpec } from "./protocol.ts";

export interface Author { name: string; email: string }

/** Users for a runner that is root in a container of its own. */
export interface Users {
  /** Fetches and pushes. The only one that can reach a repository's host. */
  git: number;
  /** Every workspace gets a user, and every repository a group, from here up. */
  first: number;
}

interface Options {
  root: string;
  /** Where `owner/name` is cloned from and pushed to: a gateway that adds the credential, never a URL that holds one. */
  remote: (spec: RunSpec) => string;
  /** Settings for the git commands that reach the remote. A run can't see them. */
  remoteEnv?: Record<string, string>;
  author: Author;
  env: Record<string, string>;
  users?: Users;
}

/** Nothing in a cloned repository gets to choose what our own git commands run. */
const SAFE = ["core.hooksPath=/dev/null", "core.fsmonitor=false", "credential.helper=", "protocol.ext.allow=never", "gc.auto=0"]
  .flatMap((setting) => ["-c", setting]);

const AWAY = /Could not resolve|Couldn't connect|Failed to connect|Connection (?:refused|reset|timed out)|Operation timed out|Empty reply|unexpected disconnect|early EOF|returned error: 50[0234]/i;
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const NUMBERS = 40_000;

/**
 * One bare copy of each repository, and a clone for each run that borrows its objects. With `users`, each clone belongs
 * to a user of its own, so a run can't read another's files, and the copy is read-only to all of them. Work leaves a
 * clone as a pack of Git objects: nothing else a run wrote is read by the user that pushes.
 */
export class Workspaces {
  private readonly options: Options;
  private readonly busy = new Map<string, Promise<unknown>>();
  private readonly numbers: { next: number; runs: Record<string, number>; repos: Record<string, number> };

  constructor(options: Options) {
    this.options = options;
    for (const dir of [options.root, ...["repos", "trees", "homes"].map((name) => join(options.root, name))]) {
      mkdirSync(dir, { recursive: true });
      chmodSync(dir, options.users ? 0o711 : 0o700);
    }
    const file = join(options.root, "users.json");
    this.numbers = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { next: 0, runs: {}, repos: {} };
  }

  tree(spec: RunSpec): string { return join(this.options.root, "trees", this.name(spec)); }

  /** Who the run's commands run as. */
  user(spec: RunSpec): Identity | undefined {
    const { users } = this.options;
    return users && { uid: users.first + this.number("runs", this.name(spec)), gid: this.group(spec)! };
  }

  /** Its own home and temporary folder, where it has its own user. */
  env(spec: RunSpec): Record<string, string> {
    if (!this.options.users) return {};
    const home = join(this.options.root, "homes", this.name(spec));
    return { HOME: home, TMPDIR: join(home, "tmp") };
  }

  /** The run's clone, made if it isn't there yet. Returns the commit the work starts from. */
  async prepare(spec: RunSpec, signal: AbortSignal): Promise<string> {
    const repo = this.repo(spec);
    const tree = this.tree(spec);
    if (!existsSync(tree)) {
      const { base, start } = await this.alone(repo, () => this.fetch(spec, signal));
      const user = this.user(spec);
      const own = (dir: string) => {
        rmSync(dir, { recursive: true, force: true });
        mkdirSync(dir, { mode: 0o700 });
        if (user) chownSync(dir, user.uid, user.gid);
      };
      const { HOME, TMPDIR } = this.env(spec);
      if (HOME) { own(HOME); own(TMPDIR!); }
      // Made beside its place and moved there, so a crash never leaves half of one.
      const fresh = join(this.options.root, "trees", `.${this.name(spec)}`);
      own(fresh);
      await this.inside(spec, ["init", "--quiet"], signal, { cwd: fresh });
      const borrows = join(fresh, ".git", "objects", "info", "alternates");
      writeFileSync(borrows, `${join(repo, "objects").replaceAll("\\", "/")}\n`);
      if (user) chownSync(borrows, user.uid, user.gid);
      await this.inside(spec, ["update-ref", `refs/remotes/origin/${spec.base}`, base], signal, { cwd: fresh });
      await this.inside(spec, ["checkout", "--quiet", "--no-track", "-B", spec.branch, start], signal, { cwd: fresh });
      renameSync(fresh, tree);
    }
    return commit((await this.inside(spec, ["merge-base", "HEAD", `refs/remotes/origin/${spec.base}`], signal)).out);
  }

  /** Commits everything not ignored. Returns the new head, or undefined when the run changed nothing. */
  async commit(spec: RunSpec, from: string, message: string, signal: AbortSignal): Promise<string | undefined> {
    await this.inside(spec, ["add", "--all"], signal);
    const { name, email } = this.options.author;
    if ((await this.inside(spec, ["diff", "--cached", "--quiet"], signal, {}, true)).code !== 0) {
      await this.inside(spec, ["-c", `user.name=${name}`, "-c", `user.email=${email}`, "-c", "commit.gpgSign=false",
        "commit", "--quiet", "--no-verify", "-m", message], signal);
    }
    const head = commit((await this.inside(spec, ["rev-parse", "HEAD"], signal)).out);
    return head === from ? undefined : head;
  }

  async checkInput(spec: RunSpec, signal: AbortSignal): Promise<CheckInput | undefined> {
    return this.checkFiles<CheckInput>(spec, signal);
  }

  async deliveredBytes(spec: RunSpec, signal: AbortSignal, head: string): Promise<string | undefined> {
    return this.checkFiles<string>(spec, signal, head);
  }

  private async checkFiles<T>(spec: RunSpec, signal: AbortSignal, head?: string): Promise<T | undefined> {
    try {
      const ran = await run([process.execPath, fileURLToPath(new URL("./check-input.ts", import.meta.url)), ...(head ? [head] : [])],
        { cwd: this.tree(spec), ...this.own(spec), signal });
      if (ran.code === 0) return JSON.parse(ran.out) as T;
    } catch {
      signal.throwIfAborted();
    }
  }

  async stat(spec: RunSpec, from: string, signal: AbortSignal): Promise<{ files: number; added: number; removed: number }> {
    const { out } = await this.inside(spec, ["diff", "--numstat", from, "HEAD"], signal);
    const lines = out.split("\n").filter(Boolean).map((line) => line.split("\t"));
    const sum = (column: number) => lines.reduce((total, line) => total + (Number(line[column]) || 0), 0);
    return { files: lines.length, added: sum(0), removed: sum(1) };
  }

  /** Never forced: if the branch moved on the remote, the push fails and says so. */
  async push(spec: RunSpec, from: string, head: string, signal: AbortSignal): Promise<void> {
    const repo = this.repo(spec);
    const { env, as } = this.git(spec);
    await pipe(
      ["git", ...SAFE, "pack-objects", "--revs", "--stdout", "--quiet"], { cwd: this.tree(spec), ...this.own(spec), input: `${head}\n--not\n${from}\n` },
      ["git", ...SAFE, "index-pack", "--stdin", "--strict"], { cwd: repo, env, as }, signal,
    );
    await this.online(spec, ["push", "--quiet", "--no-verify", this.options.remote(spec), `${head}:refs/heads/${spec.branch}`], signal);
  }

  /** True if deleting the clone would lose something that isn't at `delivered`. */
  async unsaved(spec: RunSpec, delivered: string, signal: AbortSignal): Promise<boolean> {
    if (!existsSync(this.tree(spec))) return false;
    return (await this.inside(spec, ["status", "--porcelain"], signal)).out !== ""
      || (await this.inside(spec, ["rev-parse", "HEAD"], signal)).out.trim() !== delivered;
  }

  /** Remembers the files as this run left them, for its diff once a later run works here. */
  async keep(spec: RunSpec): Promise<void> {
    const signal = AbortSignal.timeout(60_000);
    const tree = commit((await this.inside(spec, ["write-tree"], signal, await this.staged(spec, signal))).out);
    await this.inside(spec, ["update-ref", left(spec), tree], signal);
  }

  /** The start of the diff, up to `limit` characters, of everything or only of `files`. */
  async diff(spec: RunSpec, from: string, limit: number, signal: AbortSignal, files?: string[]): Promise<string> {
    const kept = await this.inside(spec, ["rev-parse", "--verify", "--quiet", left(spec)], signal, {}, true);
    const [to, how] = kept.code === 0 ? [[commit(kept.out)], {}] : [["--cached"], await this.staged(spec, signal)];
    const tree = this.tree(spec);
    const only = files?.map((file) => relative(tree, resolve(tree, file)).replaceAll("\\", "/")).filter((file) => file && !file.startsWith("../"));
    if (only && !only.length) return "";
    return (await this.inside(spec, ["--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", from, ...to, ...(only ? ["--", ...only] : [])], signal, { ...how, first: limit })).out;
  }

  /** Work not committed yet and files git doesn't know, staged without touching the agent's own index. */
  private async staged(spec: RunSpec, signal: AbortSignal): Promise<{ env: Record<string, string> }> {
    const index = { env: { GIT_INDEX_FILE: join(this.tree(spec), ".git", `remy-index-${spec.runId}`) } };
    await this.inside(spec, ["read-tree", "HEAD"], signal, index);
    await this.inside(spec, ["add", "--all"], signal, index);
    return index;
  }

  remove(spec: RunSpec): void {
    for (const dir of [this.tree(spec), join(this.options.root, "homes", this.name(spec))]) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    delete this.numbers.runs[this.name(spec)];
    this.saveNumbers();
  }

  /** Runs in one workspace share its clone, its home and its user. */
  private name(spec: RunSpec): string { return spec.workspace ?? spec.runId; }

  private repoName(spec: RunSpec): string { return createHash("sha256").update(spec.repo.toLowerCase()).digest("hex").slice(0, 24); }
  private repo(spec: RunSpec): string { return join(this.options.root, "repos", `${this.repoName(spec)}.git`); }

  /** Brings the bare copy up to date. Returns the base branch's commit and the one to start from. */
  private async fetch(spec: RunSpec, signal: AbortSignal): Promise<{ base: string; start: string }> {
    const repo = this.repo(spec);
    const { env, as } = this.git(spec);
    const here = (args: string[], mayFail = false) => git(args, { cwd: repo, env, as, signal }, mayFail);
    if (!existsSync(join(repo, "HEAD"))) {
      rmSync(repo, { recursive: true, force: true });
      mkdirSync(repo, { mode: 0o700 });
      if (as) {
        // Its group, the runs on this repository, may read it. No other run may.
        chmodSync(repo, 0o750);
        chownSync(repo, as.uid, as.gid);
        await here(["init", "--quiet", "--bare", "--shared=0640"]);
      } else await here(["init", "--quiet", "--bare"]);
    }
    // The task branch may already be on the remote, when this run carries on earlier work.
    await this.online(spec, ["fetch", "--quiet", "--no-tags", "--force", "--prune", this.options.remote(spec),
      `+refs/heads/${spec.base}:refs/remy/base/${spec.base}`, `+refs/heads/${spec.branch}*:refs/remy/task/${spec.branch}*`], signal);
    const base = (await here(["rev-parse", "--verify", `refs/remy/base/${spec.base}`])).out.trim();
    const earlier = await here(["rev-parse", "--verify", "--quiet", `refs/remy/task/${spec.branch}`], true);
    return { base, start: earlier.code === 0 ? earlier.out.trim() : base };
  }

  /** A git command in the run's clone, as the run's user. */
  private inside(spec: RunSpec, args: string[], signal: AbortSignal, change: Partial<RunOptions> = {}, mayFail = false): Promise<Ran> {
    const own = this.own(spec);
    return git(args, { cwd: this.tree(spec), signal, ...own, ...change, env: { ...own.env, ...change.env } }, mayFail);
  }

  private own(spec: RunSpec): { env: Record<string, string>; as?: Identity } {
    return { env: { ...this.options.env, ...this.env(spec), ...QUIET }, as: this.user(spec) };
  }

  private git(spec: RunSpec): { env: Record<string, string>; as?: Identity } {
    const { users, env } = this.options;
    return { env: { ...env, ...QUIET }, as: users && { uid: users.git, gid: this.group(spec)! } };
  }

  /** A git command that needs the network, tried again for ten minutes while the network is what's wrong. */
  private async online(spec: RunSpec, args: string[], signal: AbortSignal): Promise<void> {
    const { env, as } = this.git(spec);
    const until = Date.now() + 10 * 60_000;
    for (let wait = 500; ; wait = Math.min(wait * 2, 15_000)) {
      try { await git(args, { cwd: this.repo(spec), env: { ...env, ...this.options.remoteEnv }, as, signal }); return; }
      catch (error) {
        if (signal.aborted || Date.now() > until || !AWAY.test((error as Error).message)) throw error;
        await sleep(wait, undefined, { signal });
      }
    }
  }

  private group(spec: RunSpec): number | undefined {
    return this.options.users && this.options.users.first + this.number("repos", this.repoName(spec));
  }

  /** A number nobody else has. They go round, so one that was given back isn't used again soon. */
  private number(kind: "runs" | "repos", name: string): number {
    const { numbers } = this;
    const known = numbers[kind][name];
    if (known !== undefined) return known;
    const taken = new Set([...Object.values(numbers.runs), ...Object.values(numbers.repos)]);
    while (taken.has(numbers.next)) numbers.next = (numbers.next + 1) % NUMBERS;
    const number = numbers[kind][name] = numbers.next;
    numbers.next = (number + 1) % NUMBERS;
    this.saveNumbers();
    return number;
  }

  private saveNumbers(): void { replace(join(this.options.root, "users.json"), JSON.stringify(this.numbers)); }

  /** One git command that changes a shared repository at a time. */
  private async alone<T>(key: string, work: () => Promise<T>): Promise<T> {
    const mine = (this.busy.get(key) ?? Promise.resolve()).then(work, work);
    this.busy.set(key, mine.catch(() => {}));
    return mine;
  }
}

const QUIET = { GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null" };

async function git(args: string[], options: RunOptions, mayFail = false): Promise<Ran> {
  const ran = await run(["git", ...SAFE, ...args], options);
  if (ran.code !== 0 && !mayFail) throw new Error(`git ${args[0]}: ${ran.err.trim().slice(-500) || `exit ${ran.code}`}`);
  return ran;
}

const left = (spec: RunSpec) => `refs/remy/left/${spec.runId}`;

/** A clone's own answer, which the run could have tampered with. */
function commit(out: string): string {
  const id = out.trim();
  if (!COMMIT.test(id)) throw new Error("Git gave no commit.");
  return id;
}
