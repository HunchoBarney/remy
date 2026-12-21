import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chownSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import type { Engine, EngineRun } from "./engine.ts";
import { endGroup, type Identity } from "./proc.ts";

export interface CodexOptions {
  /** An unmodified Codex package: `bin/codex` and `bin/codex-exec-server`. */
  dir: string;
  /** Codex's own home, which holds its sign-in. Only Codex reads or writes the sign-in. */
  home: string;
  /** Where the runs' command servers keep their tokens. */
  scratch: string;
  env: Record<string, string>;
  /** Extra `-c key=value` settings, such as another model provider. */
  config?: string[];
  model?: string;
  /**
   * `codex`: Codex's own sandbox keeps each run to its worktree, with no network.
   * `container`: the whole runner is already inside one, which is the boundary (OpenAI's `externalSandbox`).
   */
  sandbox: "codex" | "container";
  /** The user commands run as, and the one Codex itself does, which owns `home`. Two, so a command can't read the sign-in. */
  as?: Identity;
  self?: Identity;
  /** How long Codex may take to start. */
  startMs?: number;
}

/**
 * Off, because the app-server would run them itself, beside the sign-in and outside the run: a repository's hooks,
 * plugins and tool servers, and agents the Brain wouldn't know about.
 */
const OFF = ["hooks", "plugins", "remote_plugin", "apps", "skill_mcp_dependency_install", "multi_agent", "multi_agent_v2", "shell_snapshot",
  "browser_use", "browser_use_external", "computer_use", "in_app_browser", "daemon_auto_start"].map((name) => `features.${name}=false`);

type Json = Record<string, any>;
interface Thread { notify(method: string, params: Json): void; ask(method: string, params: Json): Promise<Json>; lost(error: Error): void }

const REPLY_MS = 60_000;
/** How long the model may stay out of reach before the run fails. */
const AWAY_MS = 60 * 60_000;

class OutOfReach extends Error {}

/** What carries over between one run's turns. */
interface Talk {
  /** When the model last did something. */
  reached: number;
  waiting: boolean;
  /** Messages from the person being passed on, and those the last turn ended too soon to take. */
  saying: Promise<void>[];
  unsaid: string[];
}

/** One line-delimited JSON-RPC connection to `codex app-server`, shared by every run. */
class AppServer {
  readonly process: ChildProcess;
  readonly threads = new Map<string, Thread>();
  private readonly replies = new Map<number, { resolve(result: Json): void; reject(error: Error): void }>();
  private id = 0;
  gone: Error | undefined;
  private tail = "";

  constructor(options: CodexOptions) {
    this.process = spawn(join(options.dir, "bin", "codex"), ["app-server", ...[...OFF, ...(options.config ?? [])].flatMap((setting) => ["-c", setting])], {
      cwd: options.home, env: { ...options.env, HOME: options.home, CODEX_HOME: options.home }, detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"], windowsHide: true, ...options.self,
    });
    this.process.stdin!.on("error", () => {});
    this.process.stderr!.setEncoding("utf8").on("data", (text: string) => (this.tail = (this.tail + text).slice(-2_000)));
    createInterface({ input: this.process.stdout! }).on("line", (line) => this.receive(JSON.parse(line)));
    const lost = (why: string) => {
      this.gone ??= new Error(why);
      for (const reply of this.replies.values()) reply.reject(this.gone);
      for (const thread of this.threads.values()) thread.lost(this.gone);
    };
    this.process.once("error", (error) => lost(`Codex couldn't start: ${error.message}`));
    this.process.once("exit", (code, signal) => lost(`Codex stopped (${code ?? signal}).`));
  }

  request(method: string, params: Json, ms = REPLY_MS): Promise<Json> {
    if (this.gone) return Promise.reject(this.gone);
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => settle(() => reject(new Error(`Codex didn't answer ${method}.`))), ms);
      const settle = (then: () => void) => { clearTimeout(timer); this.replies.delete(id); then(); };
      this.replies.set(id, { resolve: (result) => settle(() => resolve(result)), reject: (error) => settle(() => reject(error)) });
      this.send({ id, method, params });
    });
  }
  send(message: Json): void { this.process.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`); }

  private receive(message: Json): void {
    if (message.method === undefined) {
      const reply = this.replies.get(message.id);
      if (message.error) reply?.reject(new Error(String(message.error.message)));
      else reply?.resolve(message.result);
      return;
    }
    const thread = this.threads.get(message.params?.threadId);
    if (message.id === undefined) return thread?.notify(message.method, message.params);
    void (thread?.ask(message.method, message.params) ?? Promise.reject(new Error("No such run."))).then(
      (result) => this.send({ id: message.id, result }),
      (error: Error) => this.send({ id: message.id, error: { code: -32_000, message: error.message } }),
    );
  }
}

/** Where one run's commands happen: a process of its own, so ending it ends everything the agent started. */
interface Commands { url: string; token: string; end(): Promise<boolean> }

/**
 * OpenAI's Codex, unmodified and signed in as itself. One app-server holds the sign-in and every conversation,
 * because OpenAI allows a sign-in one process at a time. Commands run elsewhere: each run has its own
 * `codex-exec-server`, in the run's process group and as the user `as`.
 */
export class Codex implements Engine {
  private readonly options: CodexOptions;
  private server: Promise<AppServer> | undefined;

  constructor(options: CodexOptions) {
    this.options = options;
    mkdirSync(options.home, { recursive: true, mode: 0o700 });
    if (options.self) chownSync(options.home, options.self.uid, options.self.gid);
    mkdirSync(options.scratch, { recursive: true, mode: 0o711 });
  }

  async run(run: EngineRun): Promise<{ summary: string }> {
    const server = await this.start();
    const commands = await this.commands(run);
    let threadId: string | undefined;
    // A stop doesn't wait for an answer from Codex.
    const { promise: stopped, reject: stop } = Promise.withResolvers<never>();
    stopped.catch(() => {});
    const aborted = () => stop(run.signal.reason);
    run.signal.addEventListener("abort", aborted, { once: true });
    const request = (method: string, params: Json) => Promise.race([server.request(method, params), stopped]);
    try {
      run.signal.throwIfAborted();
      await request("environment/add", { environmentId: run.spec.runId, execServerUrl: commands.url, authBearerToken: commands.token });
      const common = { cwd: run.cwd, config: noTools((await request("config/read", { cwd: run.cwd })).config), ...(this.options.model && { model: this.options.model }) };
      const thread = run.session === undefined
        ? await request("thread/start", { ...common, environments: [{ environmentId: run.spec.runId, cwd: run.cwd }] })
        : await request("thread/resume", { ...common, threadId: run.session, excludeTurns: true });
      threadId = thread.thread.id as string;
      run.saveSession(threadId);
      return { summary: await this.converse(server, threadId, run) };
    } finally {
      run.signal.removeEventListener("abort", aborted);
      if (threadId) {
        server.threads.delete(threadId);
        void server.request("thread/unsubscribe", { threadId }).catch(() => {});
      }
      await commands.end();
    }
  }

  async close(): Promise<void> {
    const server = await this.server?.catch(() => undefined);
    await endGroup(server?.process.pid);
  }

  /** Turns until the work is done: another when the model was out of reach for longer than Codex waits, or for a message that came too late for the last. */
  private async converse(server: AppServer, threadId: string, run: EngineRun): Promise<string> {
    const talk: Talk = { reached: Date.now(), waiting: false, unsaid: [], saying: [] };
    let text = run.session === undefined ? run.spec.prompt
      : `The computer running this task restarted. Your files are as you left them. Check what is done, then finish the task:\n\n${run.spec.prompt}`;
    for (let wait = 1_000; ;) {
      let summary: string | undefined;
      try {
        summary = await this.turn(server, threadId, run, talk, text);
      } catch (error) {
        if (!(error instanceof OutOfReach) || Date.now() - talk.reached > AWAY_MS) throw error;
        wait = talk.waiting ? Math.min(wait * 2, 60_000) : 1_000;
        if (!talk.waiting) run.emit("step", { title: "Waiting to reach the model" });
        talk.waiting = true;
        await sleep(wait, undefined, { signal: run.signal });
        text = "The connection was lost for a while. Check what is done, then finish the task.";
      }
      await Promise.all(talk.saying.splice(0));
      const unsaid = talk.unsaid.splice(0);
      if (summary !== undefined && !unsaid.length) return summary;
      text = [...(summary === undefined ? [text] : []), ...unsaid].join("\n\n");
    }
  }

  private async turn(server: AppServer, threadId: string, run: EngineRun, talk: Talk, text: string): Promise<string> {
    const { signal, spec } = run;
    const done = Promise.withResolvers<Json>();
    // It can end before anything waits for it.
    done.promise.catch(() => {});
    let turnId = "";
    let summary = "";
    const interrupt = () => {
      if (turnId) void server.request("turn/interrupt", { threadId, turnId }).catch(() => {});
      done.reject(signal.reason);
    };
    signal.addEventListener("abort", interrupt, { once: true });
    server.threads.set(threadId, {
      lost: done.reject,
      notify: (method, params) => {
        // A short turn can complete in the same read as the answer that names it.
        if (method === "turn/completed" && (!turnId || params.turn.id === turnId)) done.resolve(params.turn);
        else if (method === "thread/tokenUsage/updated") run.emit("usage", usage(params.tokenUsage.total));
        else if (method === "error" && params.willRetry) {
          // Codex keeps trying for as long as the network is away. Say so once, not at every try.
          if (!talk.waiting) run.emit("step", { title: "Waiting to reach the model" });
          talk.waiting = true;
        } else if (method === "item/completed") {
          if (params.item.type !== "userMessage") Object.assign(talk, { waiting: false, reached: Date.now() });
          const { item } = params;
          if (item.type === "agentMessage") run.emit("text", { text: String(summary = item.text).slice(0, 16_000) });
          else if (item.type === "commandExecution") run.emit("step", { title: "Ran a command", command: String(item.command).slice(0, 500), code: item.exitCode, ms: item.durationMs });
          else if (item.type === "fileChange") run.emit("step", { title: "Edited files", files: item.changes.slice(0, 50).map((change: Json) => change.path) });
        }
      },
      ask: async (method, params) => {
        if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
          const allow = await run.ask({ title: params.reason ?? "Codex wants to leave its sandbox", detail: params.command ?? undefined });
          // One yes covers one action: never acceptForSession.
          return { decision: allow ? "accept" : "decline" };
        }
        throw new Error("Remy's runner doesn't answer that yet.");
      },
    });
    const say = (text: string) => [{ type: "text", text }];
    try {
      const starting = server.request("turn/start", {
        threadId, environments: [{ environmentId: spec.runId, cwd: run.cwd }],
        input: say(text),
        approvalPolicy: spec.access === "read" || this.options.sandbox === "container" ? "never" : "on-request",
        sandboxPolicy: spec.access === "read" ? { type: "readOnly", networkAccess: false }
          : this.options.sandbox === "container" ? { type: "externalSandbox", networkAccess: "enabled" }
          : { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeSlashTmp: true, excludeTmpdirEnvVar: true },
      });
      // If it was stopped before Codex answered, the turn is still ended once there is one.
      void starting.then(({ turn }) => {
        turnId = turn.id;
        if (signal.aborted) interrupt();
      }, () => {});
      await Promise.race([starting, done.promise]);
      run.onSay((words) => void talk.saying.push(server.request("turn/steer", { threadId, expectedTurnId: turnId, input: say(words) }).then(() => {}, () => void talk.unsaid.push(words))));
      const ended = await done.promise;
      if (ended.status !== "completed") throw new (outOfReach(ended.error?.codexErrorInfo) ? OutOfReach : Error)(ended.error?.message ?? `Codex ended the turn (${ended.status}).`);
      return summary.split("\n")[0]!.slice(0, 200) || "Finished";
    } finally {
      signal.removeEventListener("abort", interrupt);
    }
  }

  private start(): Promise<AppServer> {
    return (this.server ??= (async () => {
      const server = new AppServer(this.options);
      // The next run starts another.
      server.process.once("exit", () => (this.server = undefined));
      try {
        await server.request("initialize", { clientInfo: { name: "remy_runner", title: "Remy runner", version: "0" }, capabilities: { experimentalApi: true } }, this.options.startMs);
      } catch (error) {
        // Another must not start while this one could still use the sign-in.
        await endGroup(server.process.pid);
        this.server = undefined;
        throw error;
      }
      server.send({ method: "initialized" });
      return server;
    })());
  }

  private async commands(run: EngineRun): Promise<Commands> {
    const { as } = this.options;
    const token = randomBytes(32).toString("base64url");
    const file = join(this.options.scratch, `${run.spec.runId}.token`);
    rmSync(file, { force: true });
    writeFileSync(file, token, { mode: 0o600 });
    if (as) chownSync(file, as.uid, as.gid);
    const child = spawn(join(this.options.dir, "bin", "codex-exec-server"), ["--listen", "ws://127.0.0.1:0", "--ws-auth", "capability-token", "--ws-token-file", file, "--concurrent-requests", "8"], {
      cwd: run.cwd, env: run.env, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"], windowsHide: true, ...as,
    });
    const end = () => endGroup(child.pid);
    try {
      const url = await new Promise<string>((resolve, reject) => {
        let text = "";
        const timer = setTimeout(() => reject(new Error("Codex's command server didn't start.")), 20_000);
        const read = (chunk: Buffer) => {
          text = (text + chunk).slice(-4_000);
          const found = /ws:\/\/127\.0\.0\.1:[1-9]\d*/.exec(text);
          if (found) { clearTimeout(timer); resolve(found[0]); }
        };
        child.stdout.on("data", read);
        child.stderr.on("data", read);
        child.once("error", reject);
        child.once("exit", () => reject(new Error(`Codex's command server stopped. ${text.trim().slice(-300)}`)));
      });
      return { url, token, end };
    } catch (error) {
      await end();
      throw error;
    } finally {
      rmSync(file, { force: true });
    }
  }
}

/** True for a broken connection or a server that is down, not for a refusal. */
function outOfReach(info: unknown): boolean {
  if (info === "serverOverloaded" || info === "internalServerError") return true;
  if (typeof info !== "object" || info === null) return false;
  const [[kind, detail] = []] = Object.entries(info as Record<string, Json | undefined>);
  const status = detail?.httpStatusCode ?? 500;
  return ["httpConnectionFailed", "responseStreamConnectionFailed", "responseStreamDisconnected", "responseTooManyFailedAttempts"].includes(kind!) && status >= 500;
}

/** Turns off every tool server in the settings, for the same reason as `OFF`. There is no one switch for them. */
function noTools(config: Json): Json {
  return { mcp_servers: Object.fromEntries(Object.keys(config.mcp_servers ?? {}).map((name) => [name, { enabled: false }])) };
}

function usage(total: Json): Json {
  return { input: total.inputTokens, cached: total.cachedInputTokens, output: total.outputTokens };
}
