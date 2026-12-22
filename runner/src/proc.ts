import { type ChildProcessWithoutNullStreams, spawn, execFile } from "node:child_process";
import { createWriteStream, readdirSync, readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

const WINDOWS = process.platform === "win32";
/** Names the run in every process it starts, by its clone: two runners on one computer may use the same run ids. */
export const RUN_MARK = "REMY_RUN_TREE";

export interface Identity { uid: number; gid: number }

export interface RunOptions {
  cwd: string;
  env: Record<string, string>;
  signal?: AbortSignal;
  /** The user the command runs as, where the runner itself is root in its own container. */
  as?: Identity;
  /** Everything it printed goes here, cut at 16 MiB. */
  log?: string;
  /** Keeps this much from the start of its output. Without it, the last 64 KiB are kept. */
  first?: number;
}
export interface Ran { code: number | null; ms: number; out: string; err: string }

const LOG_LIMIT = 16 * 1024 * 1024;
const KEEP = 64 * 1024;

/**
 * Runs a program (or, given a string, a shell line) in its own process group and waits for it. An abort ends the
 * whole group: asked first, then killed after two seconds.
 */
export function run(command: string | [string, ...string[]], options: RunOptions): Promise<Ran> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) return reject(options.signal.reason);
    const shell = typeof command === "string";
    const child = spawn(shell ? command : command[0], shell ? [] : command.slice(1), {
      cwd: options.cwd, env: options.env, shell, detached: !WINDOWS, windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"], ...options.as,
    });
    const log = options.log ? createWriteStream(options.log, { mode: 0o600 }) : undefined;
    let written = 0;
    const kept = { out: "", err: "" };
    const read = (which: "out" | "err") => (chunk: Buffer) => {
      if (which === "out" && options.first !== undefined) {
        if (kept.out.length < options.first) kept.out = (kept.out + chunk.toString("utf8")).slice(0, options.first);
      } else kept[which] = (kept[which] + chunk.toString("utf8")).slice(-KEEP);
      if (log && written < LOG_LIMIT) log.write(chunk.subarray(0, LOG_LIMIT - written));
      written += chunk.length;
    };
    child.stdout.on("data", read("out"));
    child.stderr.on("data", read("err"));
    let ending: Promise<unknown> | undefined;
    const abort = () => { ending ??= endGroup(child.pid); };
    options.signal?.addEventListener("abort", abort, { once: true });
    child.once("error", (error) => { log?.end(); reject(error); });
    const closed = new Promise<void>((done) => child.once("close", () => done()));
    child.once("exit", async (code) => {
      options.signal?.removeEventListener("abort", abort);
      // The last output normally follows at once. A background process that inherited the pipes must not hold the run open.
      await Promise.race([closed, sleep(250)]);
      child.stdout.destroy();
      child.stderr.destroy();
      await new Promise<void>((done) => (log ? log.end(done) : done()));
      await ending;
      if (options.signal?.aborted) reject(options.signal.reason);
      else resolve({ code, ms: Date.now() - started, out: kept.out, err: kept.err });
    });
  });
}

function groupAlive(pid: number): boolean {
  try { process.kill(WINDOWS ? pid : -pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try { process.kill(-pid, signal); } catch {}
}

/** Ends a process group (on Windows, a process tree). True once none of it is left. */
export async function endGroup(pid: number | undefined, graceMs = 2_000): Promise<boolean> {
  if (pid === undefined) return true;
  if (WINDOWS) {
    await new Promise<void>((done) => execFile("taskkill", ["/T", "/F", "/PID", String(pid)], { windowsHide: true }, () => done()));
    return !groupAlive(pid);
  }
  signalGroup(pid, "SIGTERM");
  const deadline = Date.now() + graceMs;
  while (groupAlive(pid) && Date.now() < deadline) await sleep(25);
  for (let i = 0; groupAlive(pid) && i < 80; i++) {
    signalGroup(pid, "SIGKILL");
    await sleep(25);
  }
  return !groupAlive(pid);
}

/**
 * Ends whatever a run left behind, wherever it moved in the process tree. True once nothing is left. A run with a user
 * of its own is found by that. Otherwise by the mark in its environment, which only Linux shows, so elsewhere it is
 * always true.
 */
export async function sweep(tree: string, user?: Identity): Promise<boolean> {
  if (process.platform !== "linux") return true;
  for (let i = 0; i < 40; i++) {
    const found = left(tree, user);
    if (!found.length) return true;
    for (const pid of found) try { process.kill(pid, "SIGKILL"); } catch {}
    await sleep(25);
  }
  return false;
}

function left(tree: string, user?: Identity): number[] {
  return readdirSync("/proc").map(Number).filter((pid) => {
    if (!Number.isInteger(pid) || pid === process.pid) return false;
    try {
      const status = readFileSync(`/proc/${pid}/status`, "latin1");
      if (/^State:\s+[ZX]/m.test(status)) return false;
      if (user) return /^Uid:\s+(.*)/m.exec(status)![1]!.split(/\s+/).includes(String(user.uid));
      return readFileSync(`/proc/${pid}/environ`, "latin1").split("\0").includes(`${RUN_MARK}=${tree}`);
    } catch { return false; }
  });
}

type Side = Pick<RunOptions, "cwd" | "env" | "as"> & { input?: string };

/** One program's output into another, each as its own user. */
export async function pipe(from: [string, ...string[]], a: Side, to: [string, ...string[]], b: Side, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const [source, sink] = ([[from, a], [to, b]] as const).map(([command, side]) => {
    const child = spawn(command[0], command.slice(1), { cwd: side.cwd, env: side.env, detached: !WINDOWS, windowsHide: true, stdio: ["pipe", "pipe", "pipe"], ...side.as });
    let said = "";
    child.stderr.on("data", (chunk: Buffer) => (said = (said + chunk).slice(-500)));
    child.stdin.on("error", () => {});
    const done = new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => (code === 0 ? resolve() : reject(new Error(`${command.find((word, i) => i > 0 && !word.startsWith("-") && !word.includes("="))}: ${said.trim() || `exit ${code}`}`))));
    });
    return { child, done };
  }) as [{ child: ChildProcessWithoutNullStreams; done: Promise<void> }, { child: ChildProcessWithoutNullStreams; done: Promise<void> }];
  sink.child.stdout.resume();
  source.child.stdout.pipe(sink.child.stdin);
  source.child.stdin.end(a.input);
  const abort = () => { for (const { child } of [source, sink]) void endGroup(child.pid); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    const [first, second] = await Promise.allSettled([source.done, sink.done]);
    signal.throwIfAborted();
    for (const one of [first, second]) if (one.status === "rejected") throw one.reason;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
