import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { Readable } from "node:stream";
import { stripVTControlCharacters } from "node:util";

const STOP_GRACE_MS = 5_000;
/** How long the last of the output may take to arrive once the command itself has ended. */
const DRAIN_MS = 500;
/** How long commands of a helper that died may take to end. They are killed as it dies. */
const ORPHANS_MS = 10_000;
const SCRATCH = "remy-run-";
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
  /** Where it runs, asked right before it starts. */
  readonly cwd: () => string;
  readonly path: string;
  readonly timeoutMs: number;
  /** Where the project's downloaded packages are kept. */
  readonly packages: string;
  /** It gets the network and may add to those packages; any other command can only read them. */
  readonly installs?: boolean;
  readonly signal: AbortSignal;
  readonly output?: (text: string) => void;
}

const PASSED_ON = ["HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE"] as const;

/** Keeps every package manager's downloads together, away from the person's own. */
const downloads = (folder: string, line: string): NodeJS.ProcessEnv => ({
  npm_config_cache: join(folder, "npm"),
  // npm warns about a setting that is only pnpm's.
  ...(/\bpnpm\b/.test(line) ? { npm_config_store_dir: join(folder, "pnpm") } : {}),
  YARN_CACHE_FOLDER: join(folder, "yarn"),
  YARN_GLOBAL_FOLDER: join(folder, "yarn-berry"),
  BUN_INSTALL_CACHE_DIR: join(folder, "bun"),
  UV_CACHE_DIR: join(folder, "uv"),
  CARGO_HOME: join(folder, "cargo"),
  GOMODCACHE: join(folder, "go"),
  GOCACHE: join(folder, "go-build"),
  XDG_CACHE_HOME: join(folder, "cache"),
});

/** For a command that only uses what is installed: caches of its own to write in, and the downloads to read. */
const offline = (folder: string, scratch: string): NodeJS.ProcessEnv => ({
  npm_config_cache: join(scratch, "npm"),
  XDG_CACHE_HOME: join(scratch, "cache"),
  GOCACHE: join(scratch, "go-build"),
  UV_CACHE_DIR: join(scratch, "uv"),
  UV_NO_SYNC: "1",
  ...(existsSync(join(folder, "go")) ? { GOMODCACHE: join(folder, "go"), GOPROXY: "off" } : {}),
  ...(existsSync(join(folder, "cargo")) ? { CARGO_HOME: join(folder, "cargo"), CARGO_NET_OFFLINE: "true" } : {}),
});

/**
 * Node hands a child a socket where others hand it a pipe, and without the network Codex's sandbox
 * lets nothing write to a socket on Linux: a program's output would be lost. This puts a real pipe between.
 * The command's own exit code comes back apart, where the command can't reach it. The helper holds
 * the other end of 4 open, so once the helper is gone, however it went, the whole group is killed.
 */
const SCRIPT = `{ trap '' TERM; read -r _ <&4; kill -KILL -$$; } >/dev/null 2>&1 3>&- &
watch=$!
trap : TERM
exec 4<&-
{ "$@" 2>&1 3>&-; echo "$?" >&3; } | cat 3>&-
kill -KILL "$watch"`;

const signalGroup = (child: ChildProcess, signal: NodeJS.Signals) => {
  try {
    if (child.pid !== undefined) process.kill(-child.pid, signal);
  } catch {
    return;
  }
};

const alive = (group: number): boolean => {
  try {
    return process.kill(-group, 0);
  } catch {
    return false;
  }
};

/**
 * Runs a project's own commands the way Codex runs the agent's: they can write only in the task's
 * folder and a scratch folder of their own, and have no network unless they install packages.
 */
export class Commands {
  private readonly live = new Set<ChildProcess>();
  /** One file for each running command, named for its group of processes, with its scratch folder. */
  private readonly notes: string;
  /** Resolves once nothing an earlier helper started still runs. */
  readonly settled: Promise<void>;

  constructor(notes: string) {
    this.notes = notes;
    mkdirSync(notes, { recursive: true, mode: 0o700 });
    this.settled = this.settle(readdirSync(notes));
  }

  private async settle(groups: readonly string[]) {
    const until = Date.now() + ORPHANS_MS;
    for (const group of groups) {
      // One still there after that is another program that was given the same number.
      while (alive(Number(group)) && Date.now() < until) await new Promise((done) => setTimeout(done, 50));
      const note = join(this.notes, group);
      if (!existsSync(note)) continue;
      const scratch = readFileSync(note, "utf8");
      if (basename(scratch).startsWith(SCRATCH)) rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
      rmSync(note, { force: true });
    }
  }

  kill() {
    for (const child of this.live) signalGroup(child, "SIGKILL");
  }

  async run(codex: string, command: Command): Promise<Ran> {
    await this.settled;
    const scratch = realpathSync(mkdtempSync(join(tmpdir(), SCRATCH)));
    let note: string | undefined;
    try {
      const [temporary, home] = [join(scratch, "tmp"), join(scratch, "codex")];
      mkdirSync(temporary);
      mkdirSync(home);
      const roots = [temporary];
      if (command.installs) {
        mkdirSync(command.packages, { recursive: true, mode: 0o700 });
        roots.push(realpathSync(command.packages));
      }
      const settings = [
        'sandbox_mode="workspace-write"',
        "sandbox_workspace_write.exclude_slash_tmp=true",
        "sandbox_workspace_write.exclude_tmpdir_env_var=true",
        `sandbox_workspace_write.network_access=${command.installs === true}`,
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
        ...(command.installs ? downloads(command.packages, command.line) : offline(command.packages, temporary)),
      };
      if (command.signal.aborted) return { exitCode: undefined, stopped: true, tookTooLong: false, tail: "" };
      const child = spawn("/bin/sh", ["-c", SCRIPT, "sh", codex, "sandbox", ...settings.flatMap((setting) => ["-c", setting]), "--", "/bin/sh", "-c", command.line], { cwd: command.cwd(), env, detached: true, stdio: ["ignore", "pipe", "ignore", "pipe", "pipe"] });
      if (child.pid !== undefined) writeFileSync((note = join(this.notes, String(child.pid))), scratch);
      this.live.add(child);
      try {
        return await watch(child, command);
      } finally {
        this.live.delete(child);
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
      if (note !== undefined) rmSync(note, { force: true });
    }
  }
}

const watch = (child: ChildProcess, { signal, output, timeoutMs }: Command): Promise<Ran> =>
  new Promise((resolve, reject) => {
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
