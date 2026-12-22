import { execFile, spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { Programs } from "./programs.ts";
import { firstOnPath } from "./tools.ts";

export class GitError extends Error {
  readonly exitCode: number | null;
  readonly stderr: string;

  constructor(message: string, exitCode: number | null, stderr: string) {
    super(message);
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}

export interface GitOptions {
  /** Exit codes that are an answer rather than a failure. */
  readonly allow?: readonly number[];
  readonly input?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  /** Bytes for file descriptor 3, which only this Git and its credential helper can read. */
  readonly secret?: string;
  readonly signal?: AbortSignal;
}

export interface GitResult {
  readonly stdout: Buffer;
  readonly text: string;
  readonly exitCode: number;
}

const DEFAULT_TIMEOUT_MS = 60_000;
/** How long Git commands of a helper that died may take to end once they are killed. */
const LEFTOVERS_MS = 5_000;
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;

/**
 * Settings every Git here and in T3 runs with, over whatever the repository says. A task's agent
 * can edit files in its worktree, so nothing a repository names may start from them: no hooks, no
 * file watcher, no maintenance in the person's repository, no pager or prompt.
 */
export const SAFE_CONFIG: ReadonlyArray<readonly [string, string]> = [
  ["core.hooksPath", "/dev/null"],
  ["core.fsmonitor", "false"],
  ["core.untrackedCache", "false"],
  ["gc.auto", "0"],
  ["maintenance.auto", "false"],
  ["submodule.recurse", "false"],
  ["diff.ignoreSubmodules", "dirty"],
  ["commit.gpgSign", "false"],
  ["tag.gpgSign", "false"],
  ["core.pager", "cat"],
  ["core.editor", "true"],
  ["core.sshCommand", "ssh -o BatchMode=yes"],
  ["credential.helper", ""],
  ["safe.bareRepository", "explicit"],
];

export const configEnv = (entries: ReadonlyArray<readonly [string, string]>): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { GIT_CONFIG_COUNT: String(entries.length) };
  entries.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return env;
};

/**
 * The Git that T3 and Codex find first. It gives its version and otherwise answers that there is
 * no repository: only the sandboxed agent and this helper, with the settings above, use Git.
 */
const engineGit = (git: string | undefined): string => `#!/bin/sh
if [ "$#" -eq 1 ] && [ "$1" = --version ]; then
  ${git === undefined ? "exit 127" : `exec '${git.replaceAll("'", "'\\''")}' --version`}
fi
echo "fatal: not a git repository (or any of the parent directories): .git" >&2
exit 128
`;

/**
 * The `PATH`s T3 and Codex run with: their own finds the Git above first, written into `bin`, and
 * the agent's sandboxed commands get `path` as it is. Throws when they would find another Git.
 */
export const engineEnvironment = (bin: string, path: string, git: string | undefined): NodeJS.ProcessEnv => {
  const [file, fresh] = [join(bin, "git"), join(bin, "git.new")];
  mkdirSync(bin, { recursive: true, mode: 0o700 });
  rmSync(fresh, { recursive: true, force: true });
  writeFileSync(fresh, engineGit(git), { flag: "wx" });
  chmodSync(fresh, 0o700);
  renameSync(fresh, file);
  const engines = `${bin}${delimiter}${path}`;
  if (firstOnPath("git", engines) !== file) throw new Error("T3 and Codex would find another Git first.");
  return { PATH: engines, REMY_AGENT_PATH: path };
};

export interface GitEnvironment {
  readonly path: string;
  readonly home: string;
  /** Holds only what the helper wrote there. Without it Git reads the settings in `home`. */
  readonly globalConfig?: string;
  readonly programs?: Programs;
}

/** Runs Git for the harness, always without hooks, prompts or the person's own configuration. */
export class Git {
  private readonly environment: GitEnvironment;

  constructor(environment: GitEnvironment) {
    this.environment = environment;
  }

  /** Outranks every setting in a repository. */
  get config(): ReadonlyArray<readonly [string, string]> {
    const { programs } = this.environment;
    return programs ? [...SAFE_CONFIG, ["include.path", programs.file]] : SAFE_CONFIG;
  }

  /** Switches off the programs a folder's settings send files through, and names them. Call it before Git reads files there. */
  async guard(cwd: string, at: readonly string[] = []): Promise<string[]> {
    const { programs } = this.environment;
    const { text } = await this.run(cwd, [...at, "config", "-z", "--name-only", "--get-regexp", "^(filter|lfs\\.extension)\\..*\\."], { allow: [1], env: { GIT_CONFIG_COUNT: "0" } });
    const names = [...new Set(zeroSplit(text).map((key) => key.slice(0, key.lastIndexOf("."))))];
    programs?.add(names);
    return names.flatMap((name) => (name.startsWith("filter.") && programs?.off(name) !== false ? [name.slice("filter.".length)] : []));
  }

  /** Those of `paths` that need a program which is switched off. */
  async filtered(cwd: string, paths: readonly string[]): Promise<string[]> {
    const off = new Set(await this.guard(cwd));
    if (off.size === 0 || paths.length === 0) return [];
    const parts = (await this.run(cwd, ["check-attr", "-z", "--stdin", "filter"], { input: paths.join("\0") })).text.split("\0");
    return parts.filter((_, index) => index % 3 === 0 && off.has(parts[index + 2] ?? ""));
  }

  /** The submodules a folder's index names. `git add` looks for changes inside each one, following its settings. */
  async submodules(cwd: string, at: readonly string[] = []): Promise<string[]> {
    const { text } = await this.run(cwd, [...at, "ls-files", "--stage", "-z"]);
    return zeroSplit(text).flatMap((entry) => (entry.startsWith("160000 ") ? [entry.slice(entry.indexOf("\t") + 1)] : []));
  }

  env(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    return {
      PATH: this.environment.path,
      HOME: this.environment.home,
      LC_ALL: "C",
      ...(this.environment.globalConfig === undefined ? {} : { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: this.environment.globalConfig }),
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: "true",
      SSH_ASKPASS: "true",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_LFS_SKIP_SMUDGE: "1",
      ...configEnv(this.config),
      ...extra,
    };
  }

  run(cwd: string, args: readonly string[], options: GitOptions = {}): Promise<GitResult> {
    return new Promise((done, fail) => {
      const child = spawn("git", ["-C", cwd, ...args], {
        env: this.env(options.env),
        stdio: ["pipe", "pipe", "pipe", ...(options.secret === undefined ? [] : (["pipe"] as const))],
      });
      const out: Buffer[] = [];
      let size = 0;
      let stderr = "";
      let stopped: string | undefined;
      const stop = (why: string) => {
        stopped ??= why;
        child.kill("SIGKILL");
      };
      const timer = setTimeout(() => stop("Git took too long."), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      const abort = () => stop("Stopped.");
      options.signal?.addEventListener("abort", abort, { once: true });
      if (options.signal?.aborted) abort();
      const settle = () => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", abort);
      };
      child.stdout!.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > (options.maxBytes ?? DEFAULT_MAX_BYTES)) return stop("Git returned too much.");
        out.push(chunk);
      });
      child.stderr!.setEncoding("utf8").on("data", (chunk: string) => (stderr = (stderr + chunk).slice(-8192)));
      for (const stream of child.stdio) stream?.on("error", () => {});
      child.stdin!.end(options.input ?? "");
      if (options.secret !== undefined) (child.stdio[3] as NodeJS.WritableStream).end(options.secret);
      child.once("error", (error: NodeJS.ErrnoException) => {
        settle();
        fail(new GitError(error.code === "ENOENT" ? "Git is not installed." : "Git could not start.", null, error.code ?? ""));
      });
      child.once("close", (code) => {
        settle();
        const exitCode = code ?? 1;
        if (stopped) return fail(new GitError(stopped, null, stderr));
        if (exitCode !== 0 && !options.allow?.includes(exitCode)) {
          return fail(new GitError(`git ${args.find((arg) => !arg.startsWith("-")) ?? ""} failed`, exitCode, stderr));
        }
        const stdout = Buffer.concat(out);
        done({ stdout, exitCode, get text() { return stdout.toString("utf8"); } });
      });
    });
  }

  async line(cwd: string, args: readonly string[], options?: GitOptions): Promise<string> {
    return (await this.run(cwd, args, options)).text.replace(/\n$/, "");
  }

  /** The first line of an answer, or undefined when Git has none. */
  async ask(cwd: string, args: readonly string[]): Promise<string | undefined> {
    const result = await this.run(cwd, args, { allow: [1, 2, 128] });
    const text = result.text.replace(/\n$/, "");
    return result.exitCode === 0 && text !== "" ? text : undefined;
  }
}

/** Ends the Git commands about these folders that a helper which died left running, with what they started. */
export const endLeftovers = async (paths: readonly string[]): Promise<void> => {
  if (paths.length === 0) return;
  const listed = await new Promise<string>((done) => execFile("/bin/ps", ["-A", "-ww", "-o", "pid=,ppid=,args="], { maxBuffer: 64 * 1024 * 1024 }, (_, stdout) => done(stdout)));
  const processes = listed.split("\n").flatMap((line) => {
    const [, pid, parent, args] = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line) ?? [];
    return args === undefined ? [] : [{ pid: Number(pid), parent: Number(parent), args }];
  });
  const found = processes.filter(({ args }) => /^(\S+ )?(\S*\/)?git\S* -C /.test(args) && paths.some((path) => args.includes(path)));
  for (const { pid } of found) found.push(...processes.filter((other) => other.parent === pid && !found.includes(other)));
  const running = ({ pid }: { pid: number }) => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };
  for (const { pid } of found) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  for (const until = Date.now() + LEFTOVERS_MS; found.some(running) && Date.now() < until; ) await new Promise((done) => setTimeout(done, 20));
};

export const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

export const inside = (path: string, folder: string): boolean =>
  path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep);

const CLAIM = "remy-task";

/** What Git keeps about a linked worktree, when `path` is one of `commonDir`'s by its own path. */
const entryOf = ({ path, commonDir }: { path: string; commonDir: string }): string | undefined => {
  try {
    if (realpathSync(path) !== path) return undefined;
    const entry = realpathSync(resolve(path, readFileSync(join(path, ".git"), "utf8").replace(/^gitdir: /, "").trimEnd()));
    if (dirname(entry) !== join(realpathSync(commonDir), "worktrees")) return undefined;
    return real(resolve(entry, readFileSync(join(entry, "gitdir"), "utf8").trimEnd())) === join(path, ".git") ? entry : undefined;
  } catch {
    return undefined;
  }
};

export const isLinked = (place: { path: string; commonDir: string }): boolean => entryOf(place) !== undefined;

/** The task a worktree was made for, from Git's notes about it. */
export const claimOf = (entry: string): string | undefined => {
  try {
    return readFileSync(join(entry, CLAIM), "utf8");
  } catch {
    return undefined;
  }
};

/** Says in Git's own notes about a new worktree which task it was made for. They go with it when it is moved or removed. */
export const claimWorktree = (task: { path: string; commonDir: string; threadId: string }) => {
  const entry = entryOf(task);
  if (entry === undefined) throw new Error("the new worktree isn't there");
  writeFileSync(join(entry, CLAIM), task.threadId);
};

/**
 * Whether a task's folder is still the worktree made for it. Something else can be there since, such
 * as a link to the person's own checkout or another worktree of his, and nothing may run or change in that.
 */
export const isWorktree = (task: { path: string; commonDir: string; threadId: string }): boolean => {
  const entry = entryOf(task);
  return entry !== undefined && claimOf(entry) === task.threadId;
};

export const absolute = (from: string, path: string): string => (isAbsolute(path) ? path : resolve(from, path));

/**
 * A copy of a folder's index to work in, so the real one stays as it is. It keeps the index's
 * time: Git looks inside a file changed in the same second only when the index isn't newer.
 */
export const copyIndex = async (git: Git, cwd: string, scratch: string): Promise<NodeJS.ProcessEnv> => {
  const index = join(scratch, "index");
  const own = absolute(cwd, await git.line(cwd, ["rev-parse", "--git-path", "index"]));
  if (existsSync(own)) {
    const at = Math.floor(statSync(own).mtimeMs / 1000);
    copyFileSync(own, index);
    utimesSync(index, at, at);
  }
  return { GIT_INDEX_FILE: index };
};

export const zeroSplit = (text: string): string[] => text.split("\0").filter((part) => part !== "");
