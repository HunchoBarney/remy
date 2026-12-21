import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";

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

export interface GitEnvironment {
  readonly path: string;
  /** Holds only what the helper wrote there: name, email and LFS. Never the person's own file. */
  readonly globalConfig: string;
  readonly home: string;
  readonly extraConfig?: ReadonlyArray<readonly [string, string]>;
}

/** Runs Git for the harness, always without hooks, prompts or the person's own configuration. */
export class Git {
  private readonly environment: GitEnvironment;

  constructor(environment: GitEnvironment) {
    this.environment = environment;
  }

  env(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    return {
      PATH: this.environment.path,
      HOME: this.environment.home,
      LC_ALL: "C",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: this.environment.globalConfig,
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: "true",
      SSH_ASKPASS: "true",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_LFS_SKIP_SMUDGE: "1",
      ...configEnv([...SAFE_CONFIG, ...(this.environment.extraConfig ?? [])]),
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

export const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

export const inside = (path: string, folder: string): boolean =>
  path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep);

export const absolute = (from: string, path: string): string => (isAbsolute(path) ? path : resolve(from, path));

export const zeroSplit = (text: string): string[] => text.split("\0").filter((part) => part !== "");
