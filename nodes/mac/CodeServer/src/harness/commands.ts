import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { stripVTControlCharacters } from "node:util";

const STOP_GRACE_MS = 5_000;
/** How long the last of the output may take to arrive once the command itself has ended. */
const DRAIN_MS = 500;
const OUTPUT_EVERY_MS = 200;
const OUTPUT_PART_CHARS = 64 * 1024;
/** A command that prints without end must not fill the page: after this only its last part is shown. */
const OUTPUT_CHARS = 2 * 1024 * 1024;

export interface Ran {
  /** Undefined when a signal ended it. */
  readonly exitCode: number | undefined;
  readonly stopped: boolean;
  readonly tookTooLong: boolean;
  /** The end of what it printed. */
  readonly tail: string;
}

export interface Command {
  /** Exactly what the person approved, as a shell line. */
  readonly line: string;
  readonly cwd: string;
  readonly path: string;
  readonly timeoutMs: number;
  /** Where downloaded packages are kept. With it the command also gets the network. */
  readonly packages?: string;
  readonly signal: AbortSignal;
  readonly output?: (text: string) => void;
}

const PASSED_ON = ["HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE"] as const;

/** Keeps every package manager's downloads together, away from the person's own. */
const packageFolders = (folder: string, line: string): NodeJS.ProcessEnv => ({
  npm_config_cache: join(folder, "npm"),
  // npm warns about a setting that is only pnpm's.
  ...(/\bpnpm\b/.test(line) ? { npm_config_store_dir: join(folder, "pnpm") } : {}),
  YARN_CACHE_FOLDER: join(folder, "yarn"),
  YARN_GLOBAL_FOLDER: join(folder, "yarn-berry"),
  BUN_INSTALL_CACHE_DIR: join(folder, "bun"),
  UV_CACHE_DIR: join(folder, "uv"),
  CARGO_HOME: join(folder, "cargo"),
  GOMODCACHE: join(folder, "go"),
  XDG_CACHE_HOME: join(folder, "cache"),
});

/**
 * Node hands a child a socket where others hand it a pipe, and without the network Codex's sandbox
 * lets nothing write to a socket on Linux: a program's output would be lost. This puts a real pipe between.
 * The command's own exit code comes back apart, where the command can't reach it.
 */
const THROUGH_PIPE = '{ "$@" 2>&1 3>&-; echo "$?" >&3; } | cat 3>&-';

/** Groups of processes that must not outlive the helper. */
const live = new Set<ChildProcess>();

const signalGroup = (child: ChildProcess, signal: NodeJS.Signals) => {
  try {
    if (child.pid !== undefined) process.kill(-child.pid, signal);
  } catch {}
};

export const killCommands = () => {
  for (const child of live) signalGroup(child, "SIGKILL");
};

/**
 * Runs a project's own command the way Codex runs the agent's: it can write only in the task's
 * folder and a scratch folder of its own, and has no network unless it installs packages.
 */
export const runSandboxed = async (codex: string, command: Command): Promise<Ran> => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "remy-run-")));
  try {
    const [temporary, home] = [join(scratch, "tmp"), join(scratch, "codex")];
    mkdirSync(temporary);
    mkdirSync(home);
    const roots = [temporary];
    if (command.packages !== undefined) {
      mkdirSync(command.packages, { recursive: true, mode: 0o700 });
      roots.push(realpathSync(command.packages));
    }
    const settings = [
      'sandbox_mode="workspace-write"',
      "sandbox_workspace_write.exclude_slash_tmp=true",
      "sandbox_workspace_write.exclude_tmpdir_env_var=true",
      `sandbox_workspace_write.network_access=${command.packages !== undefined}`,
      `sandbox_workspace_write.writable_roots=${JSON.stringify(roots)}`,
    ];
    const env: NodeJS.ProcessEnv = {
      ...Object.fromEntries(PASSED_ON.flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]]]))),
      PATH: command.path,
      TMPDIR: temporary,
      CODEX_HOME: home,
      // Test runners watch for changes and draw progress unless they are told nobody types.
      CI: "1",
      TERM: "dumb",
      NO_COLOR: "1",
      GIT_TERMINAL_PROMPT: "0",
      // Hooks belong to the repository itself, which this may not change.
      HUSKY: "0",
      ...(command.packages === undefined ? {} : packageFolders(command.packages, command.line)),
    };
    if (command.signal.aborted) return { exitCode: undefined, stopped: true, tookTooLong: false, tail: "" };
    return await run(spawn("/bin/sh", ["-c", THROUGH_PIPE, "sh", codex, "sandbox", ...settings.flatMap((setting) => ["-c", setting]), "--", "/bin/sh", "-c", command.line], { cwd: command.cwd, env, detached: true, stdio: ["ignore", "pipe", "ignore", "pipe"] }), command);
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
};

const run = (child: ChildProcess, { signal, output, timeoutMs }: Command): Promise<Ran> =>
  new Promise((resolve, reject) => {
    live.add(child);
    let waiting = "";
    let told = 0;
    let cut = false;
    let tail = "";
    let stopped = false;
    let tookTooLong = false;
    let flusher: NodeJS.Timeout | undefined;
    let killer: NodeJS.Timeout | undefined;
    let exitCode: number | undefined;
    const say = (text: string) => {
      for (let at = 0; at < text.length; at += OUTPUT_PART_CHARS) output?.(text.slice(at, at + OUTPUT_PART_CHARS));
    };
    const flush = () => {
      flusher = undefined;
      const text = waiting;
      waiting = "";
      if (cut || text === "") return;
      told += text.length;
      cut = told > OUTPUT_CHARS;
      say(cut ? `${text.slice(0, OUTPUT_PART_CHARS)}\n… too much output, so only its end follows\n` : text);
    };
    const read = (text: string) => {
      const plain = stripVTControlCharacters(text).replace(/\r\n?/g, "\n");
      tail = (tail + plain).slice(-OUTPUT_PART_CHARS);
      if (cut) return;
      waiting += plain;
      if (waiting.length >= OUTPUT_PART_CHARS) {
        clearTimeout(flusher);
        flush();
      } else flusher ??= setTimeout(flush, OUTPUT_EVERY_MS);
    };
    child.stdout!.setEncoding("utf8").on("data", read);
    (child.stdio[3] as Readable).setEncoding("utf8").on("data", (status: string) => {
      exitCode = Number.parseInt(status, 10);
      // What it left running in the background would hold its output open.
      clearTimeout(killer);
      killer = setTimeout(() => signalGroup(child, "SIGKILL"), DRAIN_MS);
    });
    const end = () => {
      signalGroup(child, "SIGTERM");
      killer ??= setTimeout(() => signalGroup(child, "SIGKILL"), STOP_GRACE_MS);
    };
    const stop = () => {
      stopped = true;
      end();
    };
    const timer = setTimeout(() => {
      tookTooLong = true;
      end();
    }, timeoutMs);
    signal.addEventListener("abort", stop, { once: true });
    const done = () => {
      live.delete(child);
      clearTimeout(timer);
      clearTimeout(killer);
      clearTimeout(flusher);
      signal.removeEventListener("abort", stop);
    };
    child.once("error", (error) => {
      done();
      reject(error);
    });
    child.once("close", () => {
      signalGroup(child, "SIGKILL");
      flush();
      if (cut) say(tail);
      done();
      resolve({ exitCode, stopped, tookTooLong, tail });
    });
  });
