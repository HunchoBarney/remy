import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { delimiter, dirname, join } from "node:path";
import type { Writable } from "node:stream";
import type { Diagnostics } from "./diagnostics.ts";
import { firstOnPath } from "./harness/tools.ts";

const READY_TIMEOUT_MS = 60_000;
const STOP_GRACE_MS = 10_000;
/** How T3 exits when another one works in its folder. */
const OWNED = 78;
const OWNER_ENDS_MS = 30_000;

export interface ServerOptions {
  readonly baseDir: string;
  readonly serverEntry: string | undefined;
  readonly diagnostics: Diagnostics;
  readonly environment: NodeJS.ProcessEnv;
  /** Whether to wait for a T3 that an earlier helper left behind, which ends by itself. Asked again before each try. */
  readonly waits: () => boolean;
}

class StartupExit extends Error {
  readonly code: number | null;

  constructor(code: number | null, signal: NodeJS.Signals | null) {
    super(`T3 exited during startup (${code ?? signal})`);
    this.code = code;
  }
}

export type ExitInfo = { readonly code: number | null; readonly signal: NodeJS.Signals | null };

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });

/**
 * How to run T3: inside the shipped helper it is this executable itself, which serves T3 only behind
 * --remy-t3 (patch 0015); in development a bin.mjs.
 */
const command = (serverEntry: string | undefined): { file: string; args: string[] } => {
  if (serverEntry === undefined) return { file: process.execPath, args: ["--remy-t3"] };
  if (/\.(?:mjs|cjs|js)$/.test(serverEntry)) return { file: process.execPath, args: [serverEntry] };
  return { file: serverEntry, args: ["--remy-t3"] };
};

/**
 * T3's environment: the adapter's without CODEX_HOME, since T3's agent-session scanner follows an
 * inherited one; the managed home comes from REMY_CODEX_HOME or its default. The parent watch
 * (REMY_EXIT_ON_STDIN_CLOSE) is set here for T3 only; the adapter itself never reads it. Throws when
 * the bundled Codex's folder can't be one entry of a `PATH`, or would change which Git `parent` finds.
 */
export const t3Environment = (parent: NodeJS.ProcessEnv, codexBin?: string): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...parent, T3CODE_TELEMETRY_ENABLED: "false", NO_COLOR: "1", REMY_EXIT_ON_STDIN_CLOSE: "1" };
  delete env.CODEX_HOME;
  if (codexBin?.includes(delimiter)) throw new Error("Remy's folder can't have a colon in its path.");
  if (codexBin) env.PATH = parent.PATH ? `${codexBin}:${parent.PATH}` : codexBin;
  if (firstOnPath("git", env.PATH) !== firstOnPath("git", parent.PATH)) throw new Error("T3 and Codex would find another Git first.");
  return env;
};

/**
 * The pinned Codex that build-code-server.sh stages beside the shipped helper, as `codex/bin`
 * next to the real executable (the app links it from Contents/MacOS). T3 finds it on PATH as a
 * local install, so nothing is downloaded and the person's own Codex is never used.
 */
export const bundledCodex = (execPath: string): string | undefined => {
  try {
    const bin = join(dirname(realpathSync(execPath)), "codex", "bin");
    return firstOnPath("codex", bin) ? bin : undefined;
  } catch {
    return undefined;
  }
};

/** The Codex T3 runs. The shipped helper only ever has its own; in development it is the first on `path`. */
export const findCodex = (shipped: boolean, path: string | undefined): string | undefined => {
  const bin = bundledCodex(process.execPath);
  if (bin) return join(bin, "codex");
  return shipped ? undefined : firstOnPath("codex", path);
};

/**
 * Runs the bundled Codex once before T3 probes it. macOS scans a newly signed binary on its first
 * launch (JARA-368's first hardened hello on the Mac took 7.7 s), which can outlast the 5 s T3 gives
 * its version probe, so the first Code open after an install could read Codex as unavailable. Later launches take about
 * 50 ms. It runs in a scratch home, never the person's ~/.codex. A run that fails is ignored, and one
 * that outlasts its window is killed; T3 starts either way.
 */
export const warmCodex = async (codexBin: string, timeoutMs = 30_000): Promise<void> => {
  const home = mkdtempSync(join(tmpdir(), "remy-codex-warm-"));
  try {
    await new Promise<void>((resolve) => {
      execFile(
        join(codexBin, "codex"),
        ["--version"],
        { env: { HOME: home, CODEX_HOME: home, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" }, timeout: timeoutMs, killSignal: "SIGKILL" },
        () => resolve(),
      );
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
};

/** The T3 server child: loopback only, ephemeral port, one-time bootstrap token on fd 3. */
export class T3Server {
  readonly exited: Promise<ExitInfo>;
  private exitInfo: ExitInfo | undefined;

  readonly origin: string;
  private readonly child: ChildProcess;
  private readonly accessToken: string;

  private constructor(child: ChildProcess, origin: string, accessToken: string) {
    this.child = child;
    this.origin = origin;
    this.accessToken = accessToken;
    this.exited = new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve((this.exitInfo = { code: child.exitCode, signal: child.signalCode }));
      }
      child.once("exit", (code, signal) => resolve((this.exitInfo = { code, signal })));
    });
  }

  get pid() {
    return this.child.pid;
  }

  get hasExited() {
    return this.exitInfo !== undefined;
  }

  static async start(options: ServerOptions): Promise<T3Server> {
    for (const end = Date.now() + OWNER_ENDS_MS; ; ) {
      try {
        return await this.launch(options);
      } catch (error) {
        if (!(error instanceof StartupExit) || error.code !== OWNED || Date.now() > end || !options.waits()) throw error;
        await new Promise((done) => setTimeout(done, 250));
      }
    }
  }

  private static async launch(options: ServerOptions): Promise<T3Server> {
    const port = await freePort();
    const bootstrap = randomBytes(32).toString("base64url");
    options.diagnostics.redact(bootstrap);
    const { file, args } = command(options.serverEntry);
    const codex = bundledCodex(process.execPath);
    if (codex) await warmCodex(codex);
    // Without its own Codex the shipped helper starts nothing: T3 would run any other one it finds.
    else if (options.serverEntry === undefined) throw new Error("the bundled Codex is missing");
    const child = spawn(
      file,
      [
        ...args,
        "--mode", "desktop",
        "--host", "127.0.0.1",
        "--port", String(port),
        "--no-browser",
        "--base-dir", options.baseDir,
        "--bootstrap-fd", "3",
      ],
      {
        cwd: options.baseDir,
        detached: true,
        env: t3Environment({ ...process.env, ...options.environment }, codex),
        stdio: ["pipe", "pipe", "pipe", "pipe"],
      },
    );
    const origin = `http://127.0.0.1:${port}`;
    const ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("T3 did not start in time")), READY_TIMEOUT_MS);
      const settle = (error?: Error) => {
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
      const marker = `Listening on ${origin}`;
      let seen = "";
      const watch = (chunk: Buffer) => {
        seen = (seen + chunk.toString("utf8")).slice(-4096);
        if (seen.includes(marker)) settle();
      };
      child.stdout!.on("data", watch);
      child.stderr!.on("data", watch);
      child.once("error", (error) => settle(new Error(`T3 could not start: ${error.message}`)));
      child.once("exit", (code, signal) => settle(new StartupExit(code, signal)));
    });
    options.diagnostics.pipe(child.stdout!, "t3");
    options.diagnostics.pipe(child.stderr!, "t3");
    // Held open and never written: if this process dies, T3 reads end of input and exits.
    child.stdin!.on("error", () => {});
    const fd3 = child.stdio[3] as Writable;
    fd3.on("error", () => {});
    fd3.end(
      JSON.stringify({
        mode: "desktop",
        noBrowser: true,
        port,
        host: "127.0.0.1",
        t3Home: options.baseDir,
        desktopBootstrapToken: bootstrap,
        shellEnvironmentPrepared: true,
        tailscaleServeEnabled: false,
        tailscaleServePort: 443,
      }) + "\n",
    );
    try {
      await ready;
      const accessToken = await exchangeBootstrap(origin, bootstrap);
      options.diagnostics.redact(accessToken);
      return new T3Server(child, origin, accessToken);
    } catch (error) {
      killGroup(child, "SIGKILL");
      throw error;
    }
  }

  /** A one-time ticket for opening the RPC socket. */
  async ticket(): Promise<string> {
    const response = await fetch(`${this.origin}/api/auth/websocket-ticket/rpc`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.accessToken}` },
    });
    if (!response.ok) throw new Error(`T3 refused a socket ticket (${response.status})`);
    const { ticket } = (await response.json()) as { ticket?: unknown };
    if (typeof ticket !== "string") throw new Error("T3 returned no socket ticket");
    return ticket;
  }

  /** Reads one of T3's own pages. */
  get(path: string, headers: Record<string, string> = {}): Promise<Response> {
    return fetch(`${this.origin}${path}`, { headers: { ...headers, authorization: `Bearer ${this.accessToken}` } });
  }

  /** Stops T3 and anything it left in its process group; true once the child has exited. */
  async stop(): Promise<boolean> {
    if (!this.hasExited) {
      killGroup(this.child, "SIGTERM");
      const timer = setTimeout(() => killGroup(this.child, "SIGKILL"), STOP_GRACE_MS);
      await this.exited;
      clearTimeout(timer);
    }
    killGroup(this.child, "SIGKILL");
    return true;
  }

  /** Last resort when the adapter itself is going away. */
  killNow() {
    killGroup(this.child, "SIGKILL");
  }
}

const killGroup = (child: ChildProcess, signal: NodeJS.Signals) => {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      return;
    }
  }
};

const exchangeBootstrap = async (origin: string, bootstrap: string) => {
  const response = await fetch(`${origin}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: bootstrap,
      subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
      requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
    }),
  });
  if (!response.ok) throw new Error(`T3 refused the bootstrap token (${response.status})`);
  const { access_token: token } = (await response.json()) as { access_token?: unknown };
  if (typeof token !== "string") throw new Error("T3 returned no access token");
  return token;
};
