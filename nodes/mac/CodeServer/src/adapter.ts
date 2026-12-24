import { createHash, randomUUID } from "node:crypto";
import {
  CommandId,
  MessageId,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2RuntimeRequest,
  type RunId,
} from "@t3tools/contracts";
import { join } from "node:path";
import type { Options } from "./args.ts";
import type { Pull } from "./core/journal.ts";
import { CoreRuns, taskName, type Host } from "./core/runs.ts";
import type { Diagnostics } from "./diagnostics.ts";
import { history } from "./harness/history.ts";
import { Children } from "./harness/children.ts";
import { page, withNote } from "./harness/conversation.ts";
import { engineEnvironment } from "./harness/git.ts";
import { Harness, type Plan, type ThreadStatus } from "./harness/harness.ts";
import { CODEX, effortOf, listModels, selectModel, type ModelChoice } from "./harness/models.ts";
import type { PullRequest } from "./harness/pulls.ts";
import { Slots, defaultLimit } from "./harness/slots.ts";
import { newTurnId, type Queued, type Sent, type Task } from "./harness/state.ts";
import { findTools } from "./harness/tools.ts";
import { encodeLine, probeId, type Line } from "./jsonl.ts";
import { AllowedRoots } from "./paths.ts";
import {
  MAX_IN_FLIGHT,
  PROTOCOL,
  ProtocolError,
  UPSTREAM,
  fail,
  type AuthState,
  type Request,
  type TurnMode,
  type TurnOutcome,
} from "./protocol.ts";
import { T3Client } from "./t3client.ts";
import { authFrom, isUnknownThread, unchecked, usedBy } from "./t3results.ts";
import { T3Server, findCodex } from "./t3server.ts";
import { WorkingThreads } from "./workingThreads.ts";
import { Turn, isTerminalRun } from "./turns.ts";

const VERSION = "0.1.0";
const INTERRUPT_CONFIRM_MS = 15_000;
const FORCE_STOP_CONFIRM_MS = 5_000;
const STRAY_STOP_ROUNDS = 3;
const STRAY_SETTLE_MS = 1_000;
const THREAD_WATCH_RETRY_MS = 1_000;
const SIGN_IN_URL_WAIT_MS = 30_000;
const SIGN_IN_HOLD_MS = 10 * 60_000;
/** How long T3 may take to look at Codex for the first time. */
const AUTH_LOOK_MS = 20_000;
const SIGN_IN_IN_PROGRESS: ReadonlySet<string> = new Set(["starting", "waiting", "verifying"]);
const KEPT_FINISHED_TURNS = 256;
const STOP_REASON = "Stopped in Remy";
const WAITS = "Your message waits, and goes after your next one.";
const BEGIN_WAIT_MS = 60_000;
/** How long T3 may take to settle a message the agent hadn't read, and to answer at all. */
const UNREAD_WAIT_MS = 10_000;
const UNREAD_ANSWER_MS = 30_000;
const T3_END_MS = 1_000;
/** How long Stop everything waits for a task: one that only had messages waiting, and one that works, whose own Stop takes this long at most. */
const HELD_STOP_MS = 10_000;
const WORK_STOP_MS = 45_000;
/** How long T3 may take to count what a turn used. */
const COUNT_WAIT_MS = 3_000;
const CHILDREN_STOP_CONFIRM_MS = 10_000;

interface Connection {
  readonly server: T3Server;
  readonly client: T3Client;
  readonly cancelAuthWatch: () => Promise<void>;
  readonly cancelThreadWatch: () => Promise<void>;
}

type Handled = { readonly result: Record<string, unknown>; readonly after?: () => void };

interface SignInHold {
  phase: string;
  readonly flowId: string | null;
  /** The page to open, `null` for one that must not be, `undefined` when the flow ended without one. */
  readonly link: Promise<string | null | undefined>;
  readonly cancel: () => Promise<void>;
  readonly timer: NodeJS.Timeout;
}

/** The message is kept and may still run: it is no refusal, and asking again later says what became of it. */
const UNSETTLED = "unsettled";
const isUnsettled = (error: unknown) => error instanceof ProtocolError && error.extra.reason === UNSETTLED;

const within = <A>(promise: Promise<A>, ms: number): Promise<A | undefined> =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(undefined);
      },
    );
  });

const optionalString = (value: unknown, name: string): string | undefined => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.length === 0) return fail("invalid", `${name} must be a string.`);
  return value;
};

/** Each working copy gets one T3 project, keyed by its real path. */
const projectIdFor = (cwd: string) =>
  ProjectId.make(`remy-${createHash("sha256").update(cwd).digest("hex").slice(0, 32)}`);

/**
 * The helper: Swift's JSONL protocol on one side, T3's RPC on the other. T3 starts
 * on the first request that needs it and everything exits after an idle spell.
 */
export class Adapter {
  private readonly options: Options;
  private readonly roots: AllowedRoots;
  private readonly diagnostics: Diagnostics;
  private readonly write: (line: string) => void;
  private readonly exit: (code: number) => void;
  private greeted = false;
  private inFlight = 0;
  private connection: Connection | undefined;
  private connecting: Promise<Connection> | undefined;
  private readonly turns = new Map<string, Turn>();
  private readonly activeByThread = new Map<string, Turn>();
  private readonly unsubscribe = new Map<string, () => Promise<void>>();
  private readonly stops = new Map<string, Promise<boolean>>();
  private readonly projects = new Set<string>();
  /** Every thread T3 is working on, whether or not Swift started it. */
  private readonly working = new WorkingThreads(() => this.workingChanged());
  private lastAuth: string | undefined;
  private authRefresh: Promise<void> | undefined;
  private shutdownResult: Promise<boolean> | undefined;
  private idleExiting = false;
  private idleTimer: NodeJS.Timeout | undefined;
  private approvalCounter = 0;
  private signIn: SignInHold | undefined;
  /** T3's last sign-in succeeded; its account may not have reached Swift yet. */
  private signedIn = false;
  private readonly signInHoldMs: number;
  private readonly harness: Harness | undefined;
  private readonly slots: Slots;
  private readonly children: Children | undefined;
  /** The Brain's runs, each a task here. */
  private readonly core: CoreRuns | undefined;
  /** Counts what Swift says about the link to the Brain, so a folder list read for an earlier one is dropped. */
  private links = 0;
  /** Swift's name for the link the Brain's runs were last connected on. What they send goes out on that one only. */
  private link: string | undefined;
  /** The projects open in Swift when it was last connected. */
  private offered: ReadonlySet<unknown> = new Set();
  /** What a task is asked, one at a time and in order. */
  private readonly asks = new Map<string, Promise<unknown>>();
  /** How often each task was stopped whole, so what was asked before a stop never starts after it. */
  private readonly stopped = new Map<string, number>();
  /** Stops still ending what a thread did, its agents too. */
  private readonly ending = new Map<string, Promise<unknown>>();
  /** The T3 that a message into a running turn was given to, by message. While it runs, it still delivers it. */
  private readonly given = new Map<string, T3Client>();
  /** Turns that run a message once more. When T3 ends under one of them too, the message waits for him in the queue. */
  private readonly again = new Set<string>();
  private queuesResumed = false;

  constructor(input: {
    options: Options;
    diagnostics: Diagnostics;
    write: (line: string) => void;
    exit: (code: number) => void;
    signInHoldMs?: number;
  }) {
    this.options = input.options;
    this.signInHoldMs = input.signInHoldMs ?? SIGN_IN_HOLD_MS;
    this.roots = new AllowedRoots(input.options.allowedRoots);
    this.diagnostics = input.diagnostics;
    this.write = input.write;
    this.exit = input.exit;
    const { worktrees, userHome, baseDir, maxRunning } = input.options;
    this.slots = new Slots({ limit: maxRunning ?? defaultLimit() });
    if (worktrees !== undefined) {
      this.harness = new Harness({
        baseDir,
        worktrees,
        userHome,
        path: process.env.PATH ?? "",
        log: (message) => this.diagnostics.log(message),
        emit: (event, params) => {
          // Whoever hears it may end this helper at once.
          if (event === "checks.finished") void this.core?.changed(String(params.threadId));
          this.emit(event, params);
        },
        redact: (secret) => this.diagnostics.redact(secret),
        running: (threadId) => this.activeByThread.has(threadId) || this.straysOf(threadId).length > 0 || (this.children?.active(threadId).length ?? 0) > 0,
        idle: () => this.armIdle(),
        tells: (threadId) => this.core?.tells(threadId) === true,
        codex: (path) => findCodex(this.options.serverEntry === undefined, path),
      });
      this.children = new Children({
        state: this.harness.state,
        emit: (event, params, taskId) => {
          this.emit(event, params);
          this.core?.helped(taskId, params);
        },
        subscribe: (threadId, onItem) => {
          const client = this.connection?.client;
          if (!client) return async () => {};
          return client.subscribe(client.rpc["orchestration.subscribeThread"]({ threadId: ThreadId.make(threadId) }), onItem, () => {});
        },
      });
      this.core = new CoreRuns({
        root: join(baseDir, "harness", "runs"),
        host: this.hostFor(this.harness),
        send: (text) => this.emit("runner.send", { text, ...(this.link !== undefined && { link: this.link }) }),
      });
    }
    this.armIdle();
  }

  // ---- transport

  private reply(id: number, body: { result: Record<string, unknown> } | { error: Record<string, unknown> }) {
    this.write(encodeLine({ id, ...body }));
  }

  private emit = (event: string, params: Record<string, unknown>) => {
    this.write(encodeLine({ event, params }));
  };

  receive(line: Line) {
    if (this.idleExiting) return this.refuseAfterIdleExit(line);
    if (line.kind === "tooLong") {
      if (line.id === undefined) return this.diagnostics.log("dropped a request line over 1 MiB without a visible id");
      return this.reply(line.id, { error: { code: "invalid", message: "Request line is longer than 1 MiB." } });
    }
    if (!line.text.trim()) return;
    let request: Request;
    try {
      const parsed = JSON.parse(line.text) as Partial<Request>;
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        !Number.isSafeInteger(parsed.id) ||
        typeof parsed.method !== "string" ||
        (parsed.params !== undefined && (typeof parsed.params !== "object" || parsed.params === null || Array.isArray(parsed.params)))
      ) {
        throw new Error("malformed");
      }
      request = { id: parsed.id!, method: parsed.method, params: parsed.params ?? {} };
    } catch {
      const id = probeId(line.text);
      if (id === undefined) return this.diagnostics.log("dropped a malformed request line without a visible id");
      return this.reply(id, { error: { code: "invalid", message: "Request is not a valid JSON object with id and method." } });
    }
    if (this.inFlight >= MAX_IN_FLIGHT) {
      return this.reply(request.id, { error: { code: "busy", message: "Too many requests in flight." } });
    }
    this.inFlight++;
    // A frame from the Brain is no use of Code by itself.
    if (request.method !== "runner.receive") this.disarmIdle();
    void this.dispatch(request);
  }

  /** After `idle.exit` nothing new starts: every request read until exit is refused with its id. */
  private refuseAfterIdleExit(line: Line) {
    const id = line.kind === "tooLong" ? line.id : probeId(line.text);
    if (id === undefined) return;
    this.reply(id, { error: { code: "unavailable", message: "The code server is exiting after being idle." } });
  }

  /** Stdin closed: do what `shutdown` does, without a reply. */
  async endOfInput() {
    const stopped = await this.shutdown();
    this.exit(stopped ? 0 : 1);
  }

  private async dispatch(request: Request) {
    let exitAfter: number | undefined;
    try {
      const { commandId } = request.params;
      const handled: Handled =
        this.harness && this.greeted && commandId !== undefined && commandId !== null
          ? await this.harness.once(commandId, () => this.handle(request))
          : await this.handle(request);
      this.reply(request.id, { result: handled.result });
      handled.after?.();
      if (request.method === "shutdown") exitAfter = handled.result.stopped ? 0 : 1;
    } catch (error) {
      const known = error instanceof ProtocolError;
      if (!known) this.diagnostics.log(`${request.method} failed: ${error instanceof Error ? error.message : "unknown error"}`);
      this.reply(request.id, {
        error: known
          ? { code: error.code, message: error.message, ...error.extra }
          : { code: "unavailable", message: "The code server could not complete the request." },
      });
    } finally {
      this.inFlight--;
      this.armIdle();
    }
    if (exitAfter !== undefined) this.exit(exitAfter);
  }

  private handle(request: Request): Promise<Handled> | Handled {
    if (!this.greeted && request.method !== "hello") fail("invalid", "Send hello first.");
    if (this.shutdownResult && request.method !== "shutdown") fail("unavailable", "The code server is shutting down.");
    const params = request.params;
    switch (request.method) {
      case "hello":
        return this.hello(params);
      case "shutdown":
        return this.shutdown().then((stopped) => ({ result: { stopped } }));
      case "auth.status":
        return this.authStatus().then((result) => ({ result }));
      case "auth.connect":
        return this.authConnect();
      case "auth.disconnect":
        return this.authDisconnect().then((result) => ({ result }));
      case "turn.start":
        return this.turnStart(params);
      case "turn.answer":
        return this.turnAnswer(params);
      case "turn.stop":
        return this.turnStop(params);
      case "thread.forget":
        return this.threadForget(params);
      default:
        return this.harness ? this.harnessRequest(this.harness, request.method, params) : fail("unsupported", `Unknown method ${request.method}.`);
    }
  }

  private async harnessRequest(harness: Harness, method: string, params: Record<string, unknown>): Promise<Handled> {
    if (!OWN_MOVES.has(method) || !this.core) return this.harnessHandled(harness, method, params);
    // A yes that comes while this goes on is for what was there before.
    const { core } = this;
    core.moving(String(params.threadId));
    try {
      return await this.harnessHandled(harness, method, params);
    } finally {
      core.moved(String(params.threadId));
    }
  }

  private async harnessHandled(harness: Harness, method: string, params: Record<string, unknown>): Promise<Handled> {
    switch (method) {
      case "models.list":
        return { result: listModels((await this.codex())?.models ?? []) };
      case "thread.list": {
        await harness.recover();
        const cutOff = harness.state.tasks.filter(({ threadId, sent }) => sent && !this.activeByThread.has(threadId) && !this.core?.drives(threadId));
        const begins = await Promise.all(cutOff.map(({ threadId }) => this.ask(threadId, (task) => this.adopt(harness, task)).catch((error) => this.diagnostics.log(`messages: ${messageOf(error)}`))));
        const { more, threads } = await harness.threads(params, this.liveStatus, this.childWorks);
        return {
          result: { more, threads: threads.map(this.named) },
          after: () => {
            for (const begin of begins) if (typeof begin === "function") begin();
            this.queuesResumed = true;
            this.resumeQueues(harness);
            harness.resumeWatches();
            harness.endLostChecks();
          },
        };
      }
      case "thread.read":
        return { result: await this.threadRead(harness, params) };
      case "thread.stop":
        return { result: await this.threadStop(harness, params) };
      case "turn.message":
        return this.turnMessage(harness, params);
      case "turn.revoke":
        return { result: { stopped: await this.revoke(harness, params.commandIds) } };
      case "runner.connect":
        return this.runnerConnect(harness, params);
      case "runner.disconnect":
        this.links++;
        this.core?.disconnect();
        return { result: {} };
      case "runner.receive":
        if (typeof params.text !== "string") return fail("invalid", "text must be a string.");
        this.core?.receive(params.text, params.more === true);
        if (this.core?.busy) this.disarmIdle();
        return { result: {} };
      case "runner.stop":
        return { result: { stopped: await this.runnerStop(harness, optionalString(params.threadId, "threadId")) } };
      case "turn.unqueue":
        return { result: { removed: await this.unqueue(harness, params.turnId) } };
      default: {
        const result = await harness.handle(method, params);
        return result ? { result } : fail("unsupported", `Unknown method ${method}.`);
      }
    }
  }

  // ---- the Brain's runs

  /** The Brain can be reached through Swift, or his folders changed. */
  private async runnerConnect(harness: Harness, params: Record<string, unknown>): Promise<Handled> {
    const name = optionalString(params.name, "name") ?? fail("invalid", "name is required.");
    if (!Array.isArray(params.folders)) return fail("invalid", "folders must be a list of open projects.");
    const named = optionalString(params.link, "link");
    const app = optionalString(params.app, "app");
    const link = ++this.links;
    const open = new Set(params.folders);
    const folders = await harness.offered(params.folders);
    return {
      result: { folders: folders.map(({ projectId }) => projectId) },
      after: () => {
        if (link !== this.links) return;
        this.link = named;
        this.offered = open;
        this.core?.connect(name, folders.map(({ folder }) => folder), params.publish === true, params.merge === true, app);
      },
    };
  }

  private hostFor(harness: Harness): Host {
    const begun = ({ result, after }: Handled) => ({ threadId: String(result.threadId), go: () => after?.() });
    return {
      log: (message) => this.diagnostics.log(message),
      parallel: this.options.maxRunning ?? defaultLimit(),
      look: (work) => {
        const task = harness.state.tasks.find(({ commandId }) => commandId === work);
        if (!task) return undefined;
        const { threadId, branch, base, outcome, queue, sent, turnId } = task;
        return {
          ...{ threadId, branch, base, outcome },
          active: this.activeByThread.has(threadId),
          queued: queue?.[0] !== undefined && (outcome === "completed" || queue[0].turnId === turnId),
          sent: sent !== undefined,
          agents: (this.children?.active(threadId).length ?? 0) > 0,
          lost: this.children?.lost(threadId) === true,
          why: [...this.turns.values()].findLast((turn) => turn.threadId === threadId)?.why,
        };
      },
      had: (commandId) => harness.had(commandId),
      begin: async ({ text, ...message }, { folder, title, repo, base, includeUncommitted }, listed) => {
        const [found] = await harness.offered([folder?.split(".")[0]]);
        if (!found) return fail("stale", "That folder isn't in Remy on this computer any more.");
        const { projectId, repository, folder: now } = found;
        if (repo !== undefined && (now.repo ?? listed) !== undefined && now.repo?.toLowerCase() !== repo.toLowerCase()) fail("stale", `This work is for ${repo}, but ${now.name} is ${now.repo ?? "another project"} now.`);
        // The same GitHub repository, cloned again, is the same project.
        if (now.folder !== folder && (repo === undefined || now.repo?.toLowerCase() !== repo.toLowerCase())) fail("stale", `${now.name} is another project now, so this didn't start.`);
        const started = await this.taskStart(harness, { ...message, prompt: text, title, workspace: { projectId, repository, base, includeUncommitted } });
        // Swift didn't ask for it, so it hears of the task before anything the task does.
        const task = harness.state.task(String(started.result.threadId));
        if (task) this.emit("thread.started", this.named(harness.listed(task, this.liveStatus, this.childWorks)[0]!));
        return begun(started);
      },
      next: async (threadId, { commandId, text, ...asked }) => {
        await harness.recover();
        return this.ask(threadId, async (task, still) => {
          if (this.activeByThread.has(threadId)) fail("busy", "A turn is already running on this thread.");
          // Swift shows nothing of a project he removed, so he couldn't see or stop it here.
          if (!this.offered.has(task.projectId)) fail("stale", "This task's project isn't open in Remy on this computer any more.");
          return begun(await this.nextTurn(harness, task, { turnId: newTurnId(), text, ...said({ commandId }) }, still, asked));
        });
      },
      steer: (threadId, commandId, text) =>
        this.ask(threadId, async (_, still) => {
          const turn = this.activeByThread.get(threadId);
          if (!turn?.running || turn.stopRequested) return fail("stale", "This turn is over.");
          try {
            (await this.steer(harness, turn, text, still, commandId)).after?.();
          } catch (error) {
            // The task has it and settles it, so the run must not say it again.
            if (!isUnsettled(error)) throw error;
          }
        }),
      advance: async (threadId) => {
        await harness.recover();
        await this.advanceOrFail(harness, threadId);
      },
      unread: async (threadId) => {
        await harness.recover();
        return this.ask(threadId, async (task) => {
          // The task's own turn would begin by itself. What he queued behind it waits until he goes on.
          const waited = new Set(task.queue?.flatMap(({ turnId }) => (turnId === task.turnId ? [] : [turnId])));
          // T3 may work on one by itself, which ends here too.
          const begin = await this.adopt(harness, task, true);
          if (typeof begin === "function") {
            begin();
            const turn = this.activeByThread.get(threadId);
            if (turn) await this.stopTurn(turn);
          }
          const now = harness.task(threadId);
          if (now?.sent) return fail("unavailable", "Codex hasn't said yet what became of a message.");
          return (now?.queue ?? []).filter(({ turnId }) => !waited.has(turnId));
        });
      },
      take: (threadId, turnIds) => turnIds.forEach((turnId) => harness.unqueue(threadId, turnId)),
      answer: async (params) => (await this.turnAnswer(params)).result.accepted === true,
      stop: async (threadId) => {
        const [{ stopped }] = await Promise.all([this.endedBy(threadId, this.stopWhole(harness, threadId)), harness.checks.stopOn(threadId)]);
        await harness.recover();
        // One that never began leaves nothing behind.
        if (!this.activeByThread.has(threadId)) await harness.abandon(threadId);
        return stopped === true;
      },
      changes: (threadId) => harness.changes(threadId),
      diff: (threadId) => harness.wholeDiff(threadId),
      usage: async (threadId) => (harness.state.children(threadId).length > 0 ? undefined : usedBy(await this.countedTurns(threadId))),
      propose: async (threadId, input, signal) => {
        const found = await harness.propose(threadId, input, signal);
        return found && "pullRequest" in found ? { pull: pullOf(found.pullRequest) } : found;
      },
      publish: async (threadId, offer, signal) => {
        const { pullRequest, why } = await harness.publish(threadId, offer, signal);
        return { pull: pullOf(pullRequest), ...(why !== undefined && { why }) };
      },
      proposeMerge: async (threadId, url, signal) => {
        const found = await harness.proposeMerge(threadId, url, signal);
        return "pullRequest" in found ? { pull: pullOf(found.pullRequest), ...(found.why !== undefined && { why: found.why }) } : found;
      },
      merge: async (threadId, offer, signal, sending) => {
        const { pullRequest, why } = await harness.mergeAgreed(threadId, offer, signal, sending);
        return { pull: pullOf(pullRequest), ...(why !== undefined && { why }) };
      },
      mergeOutcome: async (threadId, offer, signal) => {
        const found = await harness.mergeOutcome(threadId, offer, signal);
        return found && { pull: pullOf(found.pullRequest), ...(found.why !== undefined && { why: found.why }) };
      },
      remove: async (threadId) => {
        try {
          // T3 says a moment after a turn's end that its thread rests.
          await this.working.settled(this.straysOf(threadId), CHILDREN_STOP_CONFIRM_MS);
          const { kept } = ((await harness.handle("workspace.remove", { threadId })) ?? {}) as { kept?: { detail: string } };
          if (kept) return kept.detail;
          await this.threadForget({ threadId });
          return undefined;
        } catch (error) {
          if (error instanceof ProtocolError) return error.message;
          throw error;
        }
      },
      idle: () => this.armIdle(),
    };
  }

  /** Whether this turn, begun or waiting, is a run of the Brain's. A Stop of it is one of the whole run. */
  private ofCore(harness: Harness, threadId: string, turnId: string): boolean {
    return this.core?.works(threadId) === true && harness.task(threadId)?.turnId === turnId;
  }

  // ---- idle

  private get busy() {
    return this.core?.busy === true || this.inFlight > 0 || this.activeByThread.size > 0 || this.signIn !== undefined || this.strays().length > 0 || this.harness?.watches.busy === true || this.harness?.checks.busy === true;
  }

  /** Threads T3 is working on that are no running turn of Swift's, such as a child run. */
  private strays(): string[] {
    return this.working.ids().filter((threadId) => !this.activeByThread.has(threadId));
  }

  private workingChanged() {
    if (this.busy) this.disarmIdle();
    else this.armIdle();
  }

  private armIdle() {
    if (this.options.idleExitSeconds <= 0 || this.busy || this.shutdownResult || this.idleTimer) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.busy || this.shutdownResult) return;
      this.idleExiting = true;
      this.emit("idle.exit", {});
      void this.endOfInput();
    }, this.options.idleExitSeconds * 1000);
  }

  private disarmIdle() {
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  // ---- T3 lifecycle

  private async connect(): Promise<Connection> {
    if (this.connection) return this.connection;
    this.connecting ??= this.open().finally(() => (this.connecting = undefined));
    return this.connecting;
  }

  private async open(): Promise<Connection> {
    let server: T3Server | undefined;
    try {
      server = await T3Server.start({
        baseDir: this.options.baseDir,
        serverEntry: this.options.serverEntry,
        diagnostics: this.diagnostics,
        environment: this.harness?.environment ?? this.enginePaths(),
        waits: () => this.harness !== undefined && !this.shutdownResult,
      });
      const ticket = await server.ticket();
      this.diagnostics.redact(ticket);
      const client = await T3Client.connect(server.origin, ticket);
      const cancelAuthWatch = client.subscribe(
        client.rpc.subscribeServerConfig({ omitKeybindings: true }),
        (item) => {
          if (item.type === "providerStatuses" || item.type === "providerStatusDeltas") this.refreshAuth();
        },
        () => {},
      );
      const connection = { server, client, cancelAuthWatch, cancelThreadWatch: this.watchThreads(client) };
      this.connection = connection;
      void server.exited.then((exit) => this.serverExited(connection, exit));
      return connection;
    } catch (error) {
      this.diagnostics.log(`T3 start failed: ${error instanceof Error ? error.message : "unknown error"}`);
      await server?.stop();
      return fail("unavailable", "The code server could not start.");
    }
  }

  /** T3 and Codex run no Git of their own: a working copy's repositories and settings are the agent's to edit. */
  private enginePaths(): NodeJS.ProcessEnv {
    const tools = findTools(undefined, process.env.PATH ?? "");
    return engineEnvironment(join(this.options.baseDir, "bin"), tools.path, tools.find("git"));
  }

  /** Follows every thread's activity; a stream that ends early is opened again, from a fresh snapshot. */
  private watchThreads(client: T3Client): () => Promise<void> {
    let cancelled = false;
    let retry: NodeJS.Timeout | undefined;
    let cancel: () => Promise<void> = async () => {};
    const open = () => {
      cancel = client.subscribe(
        client.rpc["orchestration.subscribeShell"]({}),
        (item) => this.working.apply(item),
        (error) => {
          if (cancelled || this.connection?.client !== client) return;
          this.diagnostics.log(`thread list stream ended: ${tagOf(error)}`);
          retry = setTimeout(open, THREAD_WATCH_RETRY_MS);
        },
      );
    };
    open();
    return () => {
      cancelled = true;
      clearTimeout(retry);
      return cancel();
    };
  }

  private serverExited(connection: Connection, exit: { code: number | null; signal: string | null }) {
    if (this.connection !== connection) return;
    this.connection = undefined;
    this.working.clear();
    if (!this.shutdownResult) this.diagnostics.log(`T3 exited unexpectedly (${exit.code ?? exit.signal})`);
    this.releaseSignIn();
    for (const turn of this.activeByThread.values()) if (!turn.preparing) turn.finish("crashed");
    void connection.cancelThreadWatch().catch(() => {});
    this.children?.crashed();
    void connection.client.close().catch(() => {});
  }

  private async call<A>(run: (client: T3Client) => Promise<A>, message: string): Promise<A> {
    const { client } = await this.connect();
    try {
      return await run(client);
    } catch (error) {
      if (error instanceof ProtocolError) throw error;
      this.diagnostics.log(`${message}: ${tagOf(error)}`);
      return fail("unavailable", message);
    }
  }

  /** Asks T3 what it knows, and asks the next T3 when that one ended meanwhile. */
  private async look<A>(run: (client: T3Client) => Promise<A>, message: string): Promise<A> {
    const asked = this.connection;
    try {
      return await this.call(run, message);
    } catch (error) {
      // The link breaks a moment before the end is known.
      if (!asked || (await within(asked.server.exited, T3_END_MS)) === undefined || this.shutdownResult) throw error;
      return this.call(run, message);
    }
  }

  // ---- lifecycle requests

  private async hello(params: Record<string, unknown>): Promise<Handled> {
    if (params.protocol !== PROTOCOL) fail("invalid", `Only protocol ${PROTOCOL} is supported.`);
    this.greeted = true;
    const auth = await this.authStatus();
    return { result: { protocol: PROTOCOL, version: VERSION, upstream: UPSTREAM, auth, ...(this.harness ? { features: ["harness"] } : {}) } };
  }

  shutdown(): Promise<boolean> {
    this.shutdownResult ??= this.stopEverything();
    return this.shutdownResult;
  }

  private async stopEverything(): Promise<boolean> {
    this.disarmIdle();
    this.core?.shut();
    this.harness?.watches.close();
    this.releaseSignIn();
    const checks = this.harness?.checks.close();
    const turns = await Promise.all([...this.activeByThread.values()].map((turn) => this.stopTurn(turn)));
    await checks;
    const connection = this.connection ?? (await this.connecting?.catch(() => undefined));
    if (!connection) return turns.every(Boolean);
    await Promise.all([...this.unsubscribe.values()].map((cancel) => cancel().catch(() => {})));
    await connection.cancelAuthWatch().catch(() => {});
    await connection.cancelThreadWatch().catch(() => {});
    await connection.client.close().catch(() => {});
    const exited = await connection.server.stop();
    return turns.every(Boolean) && exited;
  }

  /** Kills T3 without ceremony when the adapter itself dies unexpectedly. */
  abandon() {
    this.connection?.server.killNow();
    this.harness?.commands.kill();
  }

  // ---- auth

  private async readAuth(fresh = false): Promise<AuthState> {
    const providers = await this.call(async (client) => {
      const known = async () => (await client.call(client.rpc["server.getConfig"]({}))).providers;
      let read = fresh ? (await client.call(client.rpc["server.refreshProviders"]({ instanceId: CODEX }))).providers : await known();
      // T3 starts Codex's side anew after a sign-out, and answers before it has looked at it.
      for (const end = Date.now() + AUTH_LOOK_MS; unchecked(read) && Date.now() < end; read = await known()) await new Promise((resolve) => setTimeout(resolve, 100));
      return read;
    }, "Could not read the sign-in state.");
    return authFrom(providers);
  }

  private noteAuth(auth: AuthState, announce: boolean) {
    const key = JSON.stringify(auth);
    if (key === this.lastAuth) return;
    const first = this.lastAuth === undefined;
    this.lastAuth = key;
    if (announce && !first) this.emit("auth", { ...auth });
    if (this.harness && this.queuesResumed && auth.state === "connected") this.resumeQueues(this.harness);
  }

  private refreshAuth() {
    this.authRefresh ??= this.readAuth()
      .then((auth) => this.noteAuth(auth, true))
      .catch(() => {})
      .finally(() => (this.authRefresh = undefined));
  }

  private async authStatus(fresh = false): Promise<AuthState> {
    const auth = await this.readAuth(fresh);
    this.noteAuth(auth, true);
    return auth;
  }

  /**
   * Relays the URL of T3's sign-in, starting one unless one is already waiting for him. Until T3's
   * flow leaves the in-progress phases, or the hold's cap passes, the helper stays busy: T3's
   * loopback callback must outlive idle exit. A sign-in he has already finished has no page to open.
   */
  private async authConnect(): Promise<Handled> {
    const finishing = this.signIn?.phase === "verifying" || (this.signedIn && (await this.authStatus(true)).state !== "signedOut");
    if (finishing) fail("stale", "ChatGPT sign-in is already finishing.");
    const url = await this.call(async (client) => {
      const hold = this.signIn ?? (await this.startSignIn(client));
      const relayed = await within(hold.link, SIGN_IN_URL_WAIT_MS);
      if (relayed === null) {
        this.releaseSignIn(hold);
        this.diagnostics.log("refused a sign-in URL that is not a bare https://auth.openai.com link");
        if (hold.flowId) {
          await client
            .call(client.rpc["provider.auth.cancel"]({ instanceId: CODEX, flowId: hold.flowId }))
            .catch((error) => this.diagnostics.log(`sign-in cancel refused: ${tagOf(error)}`));
        }
      }
      return this.signIn === hold ? relayed : undefined;
    }, "Could not start ChatGPT sign-in.");
    if (!url) fail("unavailable", "Could not start ChatGPT sign-in.");
    return { result: { url } };
  }

  private async startSignIn(client: T3Client): Promise<SignInHold> {
    this.signedIn = false;
    const started = await client.call(client.rpc["provider.auth.start"]({ instanceId: CODEX, methodId: "chatgpt" }));
    let found!: (link: string | null | undefined) => void;
    const link = new Promise<string | null | undefined>((resolve) => (found = resolve));
    let unsubscribe: (() => Promise<void>) | undefined;
    const hold: SignInHold = {
      phase: started.phase,
      flowId: started.flowId,
      link,
      cancel: async () => unsubscribe?.(),
      timer: setTimeout(() => this.releaseSignIn(hold), this.signInHoldMs),
    };
    const ended = () => {
      found(undefined);
      this.releaseSignIn(hold);
    };
    const onState = (state: { phase: string; authorizationUrl: string | null; interaction?: unknown }) => {
      hold.phase = state.phase;
      const candidate = signInLink(state);
      if (candidate !== undefined) found(candidate);
      if (SIGN_IN_IN_PROGRESS.has(state.phase)) return;
      if (state.phase === "succeeded" && this.signIn === hold) this.signedIn = true;
      ended();
    };
    this.signIn = hold;
    onState(started);
    unsubscribe = client.subscribe(client.rpc["provider.auth.subscribe"]({ instanceId: CODEX }), onState, ended);
    if (this.shutdownResult) this.releaseSignIn(hold);
    if (this.signIn !== hold) void unsubscribe().catch(() => {});
    return hold;
  }

  /** Ends the sign-in hold (only `owner`'s, when given) and lets idle exit apply again. */
  private releaseSignIn(owner?: SignInHold) {
    const hold = this.signIn;
    if (!hold || (owner && hold !== owner)) return;
    this.signIn = undefined;
    clearTimeout(hold.timer);
    void hold.cancel().catch(() => {});
    this.armIdle();
  }

  private async authDisconnect(): Promise<AuthState> {
    this.signedIn = false;
    await this.call(
      (client) => client.call(client.rpc["provider.auth.logout"]({ instanceId: CODEX })),
      "Could not sign out.",
    );
    return this.authStatus(true);
  }

  // ---- turns

  private async codex() {
    const config = await this.look((client) => client.call(client.rpc["server.getConfig"]({})), "Could not read the provider.");
    if (authFrom(config.providers).state === "signedOut") fail("authRequired", "Sign in with ChatGPT first.");
    return config.providers.find((provider) => provider.instanceId === CODEX);
  }

  private async modelSelection(mode: TurnMode, asked: ModelChoice = {}, saved?: ModelChoice): Promise<ModelSelection> {
    return selectModel((await this.codex())?.models ?? [], mode, asked, saved);
  }

  private async ensureProject(client: T3Client, cwd: string) {
    const projectId = projectIdFor(cwd);
    if (this.projects.has(projectId)) return projectId;
    try {
      await client.call(
        client.rpc["projects.mutate"]({
          type: "project.create",
          commandId: CommandId.make(randomUUID()),
          projectId,
          title: "Remy",
          workspaceRoot: cwd,
        }),
      );
    } catch (error) {
      if (!/already exists/.test(messageOf(error))) throw error;
    }
    this.projects.add(projectId);
    return projectId;
  }

  private async turnStart(params: Record<string, unknown>): Promise<Handled> {
    const given = (name: string) => params[name] !== undefined && params[name] !== null;
    if (!this.harness && ["workspace", "title", "model", "effort", "commandId"].some(given)) fail("invalid", "The coding harness is off.");
    if (this.harness && given("workspace")) return this.taskStart(this.harness, params);
    const { harness } = this;
    const { prompt, mode } = promptAndMode(params);
    const asked = { model: optionalString(params.model, "model"), effort: optionalString(params.effort, "effort") };
    if (harness && typeof params.threadId === "string" && harness.task(params.threadId)) {
      return this.ask(params.threadId, async (before, still) => {
        const known = await this.alreadyHad(harness, before, still, said(params).commandId);
        if (known) return known;
        const task = harness.task(before.threadId) ?? before;
        if (this.activeByThread.has(task.threadId)) fail("busy", "A turn is already running on this thread.");
        return this.nextTurn(harness, task, { turnId: newTurnId(), text: prompt, ...said(params) }, still, { mode, ...asked });
      });
    }
    const cwd = this.roots.check(params.cwd);
    const requestedThread = optionalString(params.threadId, "threadId");
    if (requestedThread && this.activeByThread.has(requestedThread)) fail("busy", "A turn is already running on this thread.");

    const threadId = ThreadId.make(requestedThread ?? randomUUID());
    const turn = this.newTurn(threadId, cwd, mode);
    this.activeByThread.set(threadId, turn);
    try {
      const modelSelection = await this.modelSelection(mode, asked);
      await this.call(async (client) => {
        const projectId = await this.ensureProject(client, cwd);
        if (requestedThread) {
          await this.continueThread(client, turn, projectId, modelSelection, prompt);
        } else {
          await this.launchThread(client, turn, projectId, modelSelection, prompt, "Remy");
        }
      }, "Could not start the turn.");
    } catch (error) {
      this.activeByThread.delete(threadId);
      throw error;
    }
    this.turns.set(turn.turnId, turn);
    return {
      result: { turnId: turn.turnId },
      after: () => {
        this.emit("turn.thread", { turnId: turn.turnId, threadId });
        this.follow(turn);
      },
    };
  }

  private newTurn(threadId: string, cwd: string, mode: TurnMode, turnId = newTurnId(), messageId = `remy-${turnId}`): Turn {
    const turn = new Turn({
      turnId,
      threadId,
      messageId,
      cwd,
      emit: (event, params) => {
        this.emit(event, params);
        this.core?.heard(threadId, event, event === "turn.approval" ? { ...params, command: turn.asks(String(params.approvalId)) ?? params.command } : params);
      },
      whole: (id, text) => this.core?.spoke(threadId, id, text),
      nextApprovalId: () => `approval-${++this.approvalCounter}`,
      readOnly: mode === "readOnly",
      harness: this.harness?.task(threadId) !== undefined,
      decline: (requestId) => void this.declineAtIntake(turn, requestId),
    });
    void turn.finished.then((outcome) => {
      if (this.activeByThread.get(threadId) === turn) this.activeByThread.delete(threadId);
      this.slots.leave(turn);
      // Its own message is settled with it, unless the engine may still hold it.
      const kept = this.shutdownResult || outcome === "crashed" || (outcome === "failed" && this.harness?.task(threadId)?.sent?.some(({ messageId, over }) => over && messageId === turn.messageId));
      this.note(() => this.harness?.update(threadId, { outcome }, kept ? undefined : turn.messageId));
      void this.harness?.announceSize(threadId);
      this.pruneTurns();
      if (this.core?.drives(threadId)) {
        this.again.delete(turnId);
        this.core.ended(threadId);
      } else {
        void this.core?.changed(threadId);
        if (this.harness) void this.goOn(this.harness, turn, outcome);
      }
      this.armIdle();
    });
    return turn;
  }

  /** Saves what goes on whether it is written or not: on a full disk it is known here, and written with the next change. */
  private note(save: () => void) {
    try {
      save();
    } catch (error) {
      this.diagnostics.log(`not saved: ${messageOf(error)}`);
    }
  }

  private launchThread(client: T3Client, turn: Turn, projectId: ProjectId, modelSelection: ModelSelection, prompt: string, title: string) {
    return client.call(
      client.rpc["orchestration.launchThread"]({
        commandId: CommandId.make(randomUUID()),
        threadId: ThreadId.make(turn.threadId),
        projectId,
        title,
        modelSelection,
        runtimeMode: "approval-required",
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        initialMessage: { messageId: MessageId.make(turn.messageId), text: prompt, attachments: [] },
      }),
    );
  }

  /** A task in its own worktree: checked first, then answered, then made while Swift watches. */
  private async taskStart(harness: Harness, params: Record<string, unknown>): Promise<Handled> {
    const { prompt, mode } = promptAndMode(params);
    if (params.threadId !== undefined && params.threadId !== null) fail("invalid", "A new workspace needs a new thread.");
    const asked = { model: optionalString(params.model, "model"), effort: optionalString(params.effort, "effort") };
    const [plan, modelSelection] = await Promise.all([
      harness.plan(params.workspace, prompt, params.title),
      this.modelSelection(mode, asked),
    ]);
    if (this.shutdownResult) fail("unavailable", "The code server is shutting down.");
    const threadId = randomUUID();
    const turnId = newTurnId();
    const commandId = optionalString(params.commandId, "commandId");
    harness.begin(plan, { threadId, turnId, prompt, commandId, mode, model: modelSelection.model, effort: effortOf(modelSelection) });
    const turn = this.newTurn(threadId, plan.path, mode, turnId);
    return this.beginAfterReply(turn, async (signal) => {
      if (await this.prepareTask(harness, turn, plan, signal)) await this.launch(harness, turn, modelSelection, signal);
    });
  }

  /** Counts a turn as begun now, and does its work once Swift knows its ids. */
  private beginAfterReply(turn: Turn, run: (signal: AbortSignal) => Promise<void>): Handled {
    const { turnId, threadId } = turn;
    this.activeByThread.set(threadId, turn);
    this.turns.set(turnId, turn);
    const abort = new AbortController();
    let begin!: () => void;
    const replied = new Promise<void>((resolve) => (begin = resolve));
    turn.preparing = { abort, settled: replied.then(() => run(abort.signal)) };
    return {
      result: { turnId, threadId },
      after: () => {
        this.emit("turn.thread", { turnId, threadId });
        begin();
      },
    };
  }

  /** Makes a new task's worktree. False when that failed or was stopped, which ends the turn. */
  private async prepareTask(harness: Harness, turn: Turn, plan: Plan, signal: AbortSignal): Promise<boolean> {
    let baseCommit: string;
    // The Brain has its own messages, and gives them again.
    const kept = plan.again === true && !this.core?.drives(turn.threadId);
    try {
      baseCommit = await harness.build(plan, signal, (stage, status, detail) => {
        const waits = kept && status === "failed" && !signal.aborted ? WAITS : undefined;
        const said = [detail, waits].filter((one) => one !== undefined).join(" ");
        turn.prepare("turn.setup", { stage, status, ...(said === "" ? {} : { detail: said }) });
      });
      signal.throwIfAborted();
    } catch {
      // Quitting Remy keeps the task, and the next helper makes its worktree again.
      if (!this.shutdownResult) {
        await (kept && !signal.aborted ? this.hold(harness, turn.threadId) : harness.abandon(turn.threadId)).catch((error: unknown) => this.diagnostics.log(`folder: ${messageOf(error)}`));
      }
      turn.preparing = undefined;
      turn.finish(signal.aborted ? "stopped" : "failed");
      return false;
    }
    const { path, branch, base } = plan;
    this.note(() => harness.update(turn.threadId, { ready: true }));
    turn.prepare("turn.workspace", { threadId: turn.threadId, path, branch, base, baseCommit });
    return true;
  }

  /** Keeps the message of a turn that couldn't begin, first in the queue. */
  private async hold(harness: Harness, threadId: string) {
    const before = harness.task(threadId)?.queue?.[0]?.turnId;
    try {
      await harness.hold(threadId);
    } finally {
      // Also when that couldn't be written: it waits all the same.
      const first = harness.task(threadId)?.queue?.[0];
      if (first && first.turnId !== before) this.waits(harness, threadId, [first.turnId]);
    }
  }

  /** Says which turns messages have that went back into the queue, last one first, as each goes ahead of what waits. The Brain has its own. */
  private waits(harness: Harness, threadId: string, turnIds: readonly string[]) {
    if (this.core?.drives(threadId)) return;
    for (const { turnId, text } of (harness.task(threadId)?.queue ?? []).toReversed()) if (turnIds.includes(turnId)) this.emit("turn.waits", { turnId, threadId, text });
  }

  /** Waits for a place to run, then gives the engine the turn's message. */
  private async launch(harness: Harness, turn: Turn, modelSelection: ModelSelection, signal: AbortSignal) {
    const { threadId, turnId } = turn;
    let note: string | undefined;
    try {
      await this.slots.enter(turn, signal);
      signal.throwIfAborted();
      note = await harness.install(threadId, signal, (stage, status, detail) => turn.prepare("turn.setup", { stage, status, ...(detail === undefined ? {} : { detail }) }));
      signal.throwIfAborted();
    } catch {
      // Quitting Remy keeps what still waits; the person's own Stop ends it, and a task nothing ran in goes too.
      if (!this.shutdownResult) {
        this.note(() => harness.unqueue(threadId, turnId));
        await harness.abandon(threadId).catch((error: unknown) => this.diagnostics.log(`folder: ${messageOf(error)}`));
      }
      turn.preparing = undefined;
      return turn.finish("stopped");
    }
    const text = harness.queued(threadId, turnId) ?? "";
    note = [note, this.core?.note(threadId, text.length + (note?.length ?? 0))].filter((one) => one !== undefined).join("\n\n") || undefined;
    try {
      harness.sending(threadId, { messageId: turn.messageId, turnId, text }, true);
    } catch {
      // The Brain has its own messages, and gives them again.
      const kept = !this.core?.drives(threadId);
      turn.prepare("turn.setup", { stage: "worktree", status: "failed", detail: ["Remy can't save on this Mac. It may be full.", ...(kept ? [WAITS] : [])].join(" ") });
      if (!kept) this.note(() => harness.unqueue(threadId, turnId));
      await (kept ? this.hold(harness, threadId) : harness.abandon(threadId)).catch((error: unknown) => this.diagnostics.log(`not saved: ${messageOf(error)}`));
      turn.preparing = undefined;
      return turn.finish("failed");
    }
    turn.sent = true;
    // Without an answer T3 may have the message or not. It is settled like after any crash, never dropped.
    let unanswered = false;
    try {
      await this.call(async (client) => {
        this.checkFolder(turn);
        try {
          return await this.continueThread(client, turn, await this.ensureProject(client, turn.cwd), modelSelection, withNote(note, text));
        } catch (error) {
          unanswered = isUnanswered(error) || this.connection?.client !== client;
          throw error;
        }
      }, "Could not start the turn.");
    } catch (error) {
      this.diagnostics.log(`launch failed: ${messageOf(error)}`);
      if (!this.shutdownResult && !unanswered) this.note(() => harness.overSent(threadId, { messageId: turn.messageId }));
      turn.preparing = undefined;
      return turn.finish(unanswered ? "crashed" : "failed");
    }
    turn.preparing = undefined;
    this.follow(turn);
  }

  // ---- a task's messages

  /** Does what a task is asked after everything asked of it before. `still` is false once the task was stopped whole. */
  private ask<A>(threadId: string, run: (task: Task, still: () => boolean) => Promise<A> | A): Promise<A> {
    const stops = this.stopped.get(threadId);
    const still = () => this.stopped.get(threadId) === stops && !this.shutdownResult;
    const before = this.asks.get(threadId);
    const mine = (async () => {
      await before?.catch(() => {});
      return run(this.harness?.task(threadId) ?? fail("stale", "The code server does not know this thread."), still);
    })();
    const settled = mine.catch(() => {}).then(() => {
      if (this.asks.get(threadId) === settled) this.asks.delete(threadId);
    });
    this.asks.set(threadId, settled);
    return mine;
  }

  /** Starts a task's next turn with this message, ahead of any queue. */
  private async nextTurn(harness: Harness, task: Task, message: Queued & { readonly commandId?: string }, still: () => boolean, asked: ModelChoice & { readonly mode?: TurnMode } = {}): Promise<Handled> {
    const { threadId } = task;
    const mode = asked.mode ?? task.mode;
    const unmade = harness.unmade(task);
    const plan = unmade && (await harness.stillThere(unmade));
    if (!plan) harness.folder(task);
    const modelSelection = await this.modelSelection(mode, asked, task);
    const cwd = plan?.path ?? harness.folder(task);
    if (!still() || !harness.task(threadId)) fail("stale", "This task was stopped.");
    harness.resumed(threadId, { turnId: message.turnId, prompt: message.text, messageId: message.messageId, from: message.from, mode, model: modelSelection.model, effort: effortOf(modelSelection) }, message.commandId);
    const turn = this.newTurn(threadId, cwd, mode, message.turnId, message.messageId);
    const ending = this.ending.get(threadId);
    return this.beginAfterReply(turn, async (signal) => {
      // An earlier Stop would take the agents this turn starts for the ones it still ends.
      await ending;
      if (!plan || (await this.prepareTask(harness, turn, plan, signal))) await this.launch(harness, turn, modelSelection, signal);
    });
  }

  /** Runs a task's next message: one its last turn didn't read, or the first in the queue when that turn ended well. */
  private advance(harness: Harness, threadId: string, hold = false): Promise<void> {
    return this.advanceOrFail(harness, threadId, hold).catch((error) => this.diagnostics.log(`queue: ${messageOf(error)}`));
  }

  private advanceOrFail(harness: Harness, threadId: string, hold = false): Promise<void> {
    return this.ask(threadId, async (asked, still) => {
      const begin = await this.adopt(harness, asked, hold);
      if (typeof begin === "function") return begin();
      const task = harness.task(threadId);
      const next = task?.queue?.[0];
      if (!task || !next || !still() || this.activeByThread.has(threadId) || !(task.outcome === "completed" || next.turnId === task.turnId)) return;
      (await this.queuedTurn(harness, task, next, still))?.after?.();
    });
  }

  /** Starts a queued message's turn, or the one after it when that message is taken back meanwhile. Undefined when none is left. */
  private async queuedTurn(harness: Harness, task: Task, message: Queued, still: () => boolean): Promise<Handled | undefined> {
    for (let next: Queued | undefined = message; next; next = harness.task(task.threadId)?.queue?.[0]) {
      const { turnId } = next;
      const waits = () => harness.queued(task.threadId, turnId) !== undefined;
      try {
        return await this.nextTurn(harness, task, next, () => still() && waits());
      } catch (error) {
        if (!still() || waits()) throw error;
      }
    }
    return undefined;
  }

  /** After a turn: the queue when it ended well, and a message its agent hadn't read however it ended. */
  private async goOn(harness: Harness, { threadId, turnId }: Turn, outcome: TurnOutcome) {
    const hold = this.again.delete(turnId) && outcome === "crashed";
    if (!this.shutdownResult && (outcome === "completed" || harness.task(threadId)?.sent)) await this.advance(harness, threadId, hold);
  }

  private resumeQueues(harness: Harness) {
    for (const { threadId, queue, sent } of harness.state.tasks) if ((queue?.length || sent) && !this.core?.drives(threadId)) void this.advance(harness, threadId);
  }

  private turnMessage(harness: Harness, params: Record<string, unknown>): Promise<Handled> {
    const threadId = optionalString(params.threadId, "threadId") ?? fail("invalid", "threadId is required.");
    const { text, delivery } = params;
    if (typeof text !== "string" || text.trim() === "") return fail("invalid", "text must be a string.");
    if (delivery !== "steer" && delivery !== "queue") return fail("invalid", "delivery must be steer or queue.");
    if (harness.state.child(threadId)) return refuseChild();
    const { commandId } = said(params);
    return this.ask(threadId, async (asked, still) => {
      // One that is being stopped takes nothing more, so this comes after it.
      const stopping = this.activeByThread.get(threadId);
      if (stopping?.stopRequested) await stopping.finished;
      const known = await this.alreadyHad(harness, asked, still, commandId);
      if (known) return known;
      // A task stopped before its agent began is gone by then.
      const task = harness.task(threadId) ?? fail("stale", "This task was stopped.");
      const active = this.activeByThread.get(threadId);
      if (active?.running) {
        if (delivery === "steer") return this.steer(harness, active, text, still, commandId);
        const message = { turnId: newTurnId(), text };
        harness.queue(threadId, message, commandId);
        return { result: { turnId: message.turnId, threadId } };
      }
      const message = { turnId: newTurnId(), text, ...said(params) };
      const held = task.queue?.[0];
      if (delivery === "steer" || !held) return this.nextTurn(harness, task, message, still);
      const begun = await this.queuedTurn(harness, task, held, still);
      if (!begun) return this.nextTurn(harness, harness.task(threadId) ?? task, message, still);
      const { after } = begun;
      try {
        harness.queue(threadId, { turnId: message.turnId, text }, commandId);
      } catch (error) {
        // The held one has begun all the same.
        after?.();
        throw error;
      }
      return { result: { turnId: message.turnId, threadId }, ...(after ? { after } : {}) };
    });
  }

  /** Adds a message to a running turn. One the turn no longer took runs as a turn of its own. */
  private async steer(harness: Harness, turn: Turn, text: string, still: () => boolean, commandId: string | undefined): Promise<Handled> {
    const { threadId, turnId } = turn;
    const joined = { result: { turnId, threadId } };
    if (turn.preparing && !turn.sent) {
      harness.amend(threadId, turnId, text, commandId);
      return joined;
    }
    const sent = { messageId: steerId(commandId ?? randomUUID()), turnId, text, ...(commandId === undefined ? {} : { commandId }) };
    harness.sending(threadId, sent);
    try {
      return await this.steerInto(harness, turn, sent, still);
    } catch (error) {
      // An error says that nothing happened. Without an answer, the next helper looks what did.
      if (!this.shutdownResult && !isUnsettled(error)) this.note(() => harness.overSent(threadId, sent));
      throw error;
    }
  }

  private async steerInto(harness: Harness, turn: Turn, { commandId, text, ...sent }: Sent, still: () => boolean): Promise<Handled> {
    const { threadId, turnId } = turn;
    const messageId = MessageId.make(sent.messageId);
    const joined = { result: { turnId, threadId } };
    await within(turn.begun, BEGIN_WAIT_MS);
    const instead = async () => (await this.alreadyHad(harness, harness.task(threadId) ?? fail("stale", "This task was stopped."), still, commandId)) ?? fail("stale", "This task was stopped.");
    if (!turn.running) return instead();
    if (turn.runId === undefined) return fail("busy", "This turn hasn't started yet. Try again.");
    let own: boolean;
    try {
      own = await this.call(async (client) => {
        this.given.set(messageId, client);
        await client.call(
          client.rpc["orchestration.dispatchCommand"]({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(messageId),
            threadId: ThreadId.make(threadId),
            messageId,
            text,
            attachments: [],
            dispatchMode: { type: "steer_active", targetRunId: turn.runId! },
          }),
        );
        const { runs } = await client.call(client.rpc["orchestration.getThreadProjection"]({ threadId: ThreadId.make(threadId), fields: ["runs"] }));
        return runs.some((run) => run.userMessageId === messageId);
      }, "Could not send the message.");
    } catch (error) {
      if (!turn.running) return instead();
      throw error;
    }
    if (!own) return joined;
    await turn.finished;
    if (this.shutdownResult) return fail("unavailable", "The code server is shutting down.");
    return instead();
  }

  /**
   * Settles the messages the engine was given for turns that are over. One the agent never got goes ahead of the queue, and
   * the answer is "waits", unless it is to be held for him. T3 may already run it by itself; that becomes the task's turn,
   * and the answer begins it.
   */
  private async adopt(harness: Harness, { threadId }: Task, hold = false): Promise<(() => void) | "waits" | undefined> {
    const unsettled = () => (this.shutdownResult || this.activeByThread.has(threadId) ? undefined : harness.task(threadId)?.sent);
    const answersBy = Date.now() + UNREAD_ANSWER_MS;
    // Counts from T3's first answer: before that it can't have settled anything.
    let settlesBy: number | undefined;
    for (; unsettled(); await new Promise((resolve) => setTimeout(resolve, 200))) {
      const there = this.connection !== undefined;
      let known: Pick<OrchestrationV2ThreadProjection, "runs" | "messages" | "turnItems" | "providerTurns">;
      try {
        known = await this.conversation(threadId);
      } catch (error) {
        // One that can't start won't soon. One that was there may only be busy, or have ended just now.
        if (!there || Date.now() > answersBy) throw error;
        continue;
      }
      settlesBy ??= Date.now() + UNREAD_WAIT_MS;
      const late = Date.now() > settlesBy;
      if (Date.now() > settlesBy + UNREAD_WAIT_MS) return undefined;
      // He may have stopped the task while T3 answered.
      const sent = unsettled();
      if (!sent) return undefined;
      const runOf = ({ messageId }: Sent) => known.runs.findLast((run) => run.userMessageId === messageId);
      const running = sent.find((message) => {
        const run = runOf(message);
        if (!run || run.status === "queued") return false;
        // A short one can be over already, and he hasn't seen it.
        return !isTerminalRun(run.status) || (run.status === "completed" && !message.over && this.given.has(message.messageId));
      });
      if (running) {
        if (!running.over) return this.takeOver(harness, threadId, running);
        const { client } = await this.connect();
        await this.stopThread(client, threadId, runOf(running)!.id);
        continue;
      }
      // What T3 would run later is taken from it first, so it can only run from this task's queue.
      const waiting = sent.flatMap((message) => runOf(message) ?? []).filter((run) => run.status === "queued");
      if (waiting.length > 0) {
        await Promise.all(waiting.map((run) => this.cancelWaiting(threadId, run.id)));
        continue;
      }
      const settled = sent.map((message) => {
        const { messageId } = message;
        const run = runOf(message);
        // A run that failed has told him why. One that was cut off before Codex took its turn never got to the agent.
        if (run) return { message, read: run.status === "completed" || run.status === "failed" || known.providerTurns.some(({ runAttemptId }) => runAttemptId === run.activeAttemptId), id: undefined };
        if (!known.messages.some(({ id }) => id === messageId)) return { message, read: false, id: messageId };
        // T3 calls it completed at first, then pending once it is on its way, and completed again once the agent has it.
        const item = known.turnItems.find((candidate) => candidate.type === "user_message" && candidate.messageId === messageId);
        const read = item === undefined || (item.status === "completed" && Number(item.updatedAt.epochMilliseconds) > Number(item.startedAt?.epochMilliseconds));
        // T3 is still deciding what to do with it, or hasn't begun to. One Codex refused may get a run of its own, unless he stopped it.
        const deciding = !late && !read && !(item?.status === "cancelled" && message.over) && this.given.get(messageId) === this.connection?.client;
        return item?.status === "pending" || deciding ? undefined : { message, read, id: messageId };
      });
      if (settled.some((one) => one === undefined)) continue;
      const answers = settled.map((one) => {
        const { message, read, id } = one!;
        const next = { turnId: newTurnId(), text: message.text, from: [...(message.from ?? []), message.turnId], ...(id === undefined ? {} : { messageId: id }) };
        return { ...message, ...(read ? {} : { next }) };
      });
      const waits = harness.settle(threadId, answers, hold);
      this.waits(harness, threadId, answers.flatMap(({ next }) => (next ? [next.turnId] : [])));
      for (const { messageId } of sent) this.given.delete(messageId);
      const next = harness.task(threadId)?.queue?.[0];
      if (waits && next) this.again.add(next.turnId);
      return waits ? "waits" : undefined;
    }
    return undefined;
  }

  /** What T3 has of a task's conversation, which is nothing when it never got a message. */
  private conversation(threadId: string) {
    return this.call(async (client) => {
      try {
        return await client.call(client.rpc["orchestration.getThreadProjection"]({ threadId: ThreadId.make(threadId), fields: ["runs", "messages", "turnItems", "providerTurns"] }));
      } catch (error) {
        if (isUnknownThread(error, threadId)) return { runs: [], messages: [], turnItems: [], providerTurns: [] };
        throw error;
      }
    }, "Could not read the conversation.");
  }

  /** T3 may count a turn a moment after it said that the turn ended. None when it takes too long. */
  private async countedTurns(threadId: string) {
    for (const until = Date.now() + COUNT_WAIT_MS; ; await new Promise((resolve) => setTimeout(resolve, 200))) {
      const read = this.call((client) => client.call(client.rpc["orchestration.getThreadProjection"]({ threadId: ThreadId.make(threadId), fields: ["providerTurns"] })), "Could not read what the conversation used.");
      const { providerTurns } = (await within(read, Math.max(0, until - Date.now()))) ?? { providerTurns: [] };
      if (Date.now() > until || !providerTurns.some(({ status, turnTokenUsage }) => !turnTokenUsage && (status === "pending" || status === "running"))) return providerTurns;
    }
  }

  private async cancelWaiting(threadId: string, runId: RunId) {
    await this.call(
      (client) => client.call(client.rpc["orchestration.dispatchCommand"]({ type: "queued-run.cancel", commandId: CommandId.make(randomUUID()), threadId: ThreadId.make(threadId), runId })),
      "Could not take back a waiting message.",
      // It may have begun meanwhile, which the next look shows.
    ).catch((error) => this.diagnostics.log(`messages: ${messageOf(error)}`));
  }

  /** The answer to a message that an earlier helper got but couldn't answer. What that helper still owed him begins first. */
  private async alreadyHad(harness: Harness, task: Task, still: () => boolean, commandId: string | undefined): Promise<Handled | undefined> {
    const known = () => {
      const result = commandId === undefined ? undefined : harness.state.command(commandId);
      return result?.revoked ? undefined : result;
    };
    let begin: Awaited<ReturnType<Adapter["adopt"]>>;
    try {
      begin = await this.adopt(harness, task);
    } catch (error) {
      // It runs once the engine can be asked, so this is no refusal.
      if (commandId !== undefined && harness.had(commandId)) fail("unavailable", "It isn't known yet what became of this message.", { reason: UNSETTLED });
      throw error;
    }
    const now = harness.task(task.threadId);
    let after: typeof begin | Handled["after"] = begin;
    try {
      if (begin === "waits" && now?.queue?.[0]) after = (await this.queuedTurn(harness, now, now.queue[0], still))?.after;
    } catch (error) {
      // What he asks about waits here and still runs, so this is no refusal either.
      const result = known();
      if (!result) throw error;
      this.diagnostics.log(`queue: ${messageOf(error)}`);
      return { result };
    }
    const result = known();
    if (result) return { result, ...(typeof after === "function" ? { after } : {}) };
    if (typeof after === "function") after();
    return undefined;
  }

  /** Makes a run T3 began by itself for a message the task's turn. The message stays noted until that turn ends. */
  private takeOver(harness: Harness, threadId: string, { messageId, commandId }: Sent): () => void {
    const task = harness.task(threadId)!;
    // Otherwise T3 went on to another message of his, and what the lost turn was writing ends there.
    const same = [...this.turns.values()].some((one) => one.messageId === messageId);
    const turn = this.newTurn(threadId, task.path, task.mode, undefined, messageId);
    this.given.delete(messageId);
    harness.resumed(threadId, { turnId: turn.turnId, messageId, mode: task.mode, model: task.model, effort: task.effort }, commandId);
    this.activeByThread.set(threadId, turn);
    this.turns.set(turn.turnId, turn);
    this.slots.hold(turn);
    return () => {
      this.emit("turn.thread", { turnId: turn.turnId, threadId });
      this.follow(turn, same);
    };
  }

  /** Takes back a message no turn has begun with. */
  private async unqueue(harness: Harness, turnId: unknown): Promise<boolean> {
    if (typeof turnId !== "string") return fail("invalid", "turnId is required.");
    const turn = this.turns.get(turnId);
    if (turn?.running) return !turn.sent && turn.preparing !== undefined && (await this.cancel(turn));
    const task = harness.queuedOn(turnId);
    if (task && this.ofCore(harness, task.threadId, turnId)) return this.core!.stop(task.threadId);
    return task !== undefined && harness.unqueue(task.threadId, turnId);
  }

  /** Ends everything a task does: its turn, what waits for it and the agents it started. */
  private async threadStop(harness: Harness, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const threadId = optionalString(params.threadId, "threadId") ?? fail("invalid", "threadId is required.");
    if (harness.state.child(threadId)) return refuseChild();
    if (!harness.task(threadId)) return fail("stale", "The code server does not know this thread.");
    // A run may wait for a turn he began here, so that one is stopped too.
    if (this.core?.drives(threadId)) await this.core.stop(threadId);
    return this.endedBy(threadId, this.stopWhole(harness, threadId));
  }

  /** Ends the Brain's run in a task. Without one, all of them, and what works or waits in any other task: Swift doesn't list each of those. */
  private async runnerStop(harness: Harness, threadId?: string): Promise<boolean> {
    const works = (id: string) => this.activeByThread.has(id) || (this.children?.active(id).length ?? 0) > 0;
    const others = threadId === undefined ? harness.state.tasks.filter((task) => (task.queue?.length || task.sent || works(task.threadId)) && !this.core?.drives(task.threadId)) : [];
    const ended = others.map(async ({ threadId }) => {
      const limit = works(threadId) ? WORK_STOP_MS : HELD_STOP_MS;
      return (await within(this.endedBy(threadId, this.stopWhole(harness, threadId)), limit))?.stopped === true;
    });
    return (await Promise.all([this.core?.stopFirst(threadId) ?? true, ...ended])).every(Boolean);
  }

  private async stopWhole(harness: Harness, threadId: string): Promise<Record<string, unknown>> {
    this.stopped.set(threadId, (this.stopped.get(threadId) ?? 0) + 1);
    const turn = this.activeByThread.get(threadId);
    const held = (harness.task(threadId)?.queue ?? []).filter(({ turnId }) => turnId !== turn?.turnId);
    this.note(() => harness.unqueue(threadId));
    // Swift may have heard only now that one of them waits.
    if (!harness.task(threadId)?.queue?.length) for (const { turnId } of held) this.emit("turn.finished", { turnId, outcome: "stopped" });
    this.note(() => harness.overSent(threadId));
    const ended = !turn || (await this.stopTurn(turn));
    const over = await this.isOver(harness, threadId);
    const { children } = this;
    if (await this.stopStrays(threadId)) await within(children?.settled(threadId) ?? Promise.resolve(), CHILDREN_STOP_CONFIRM_MS);
    const unconfirmed = [...(ended && over ? [] : [threadId]), ...(children?.active(threadId) ?? [])];
    return { stopped: unconfirmed.length === 0, unconfirmed };
  }

  /** Whether nothing he said into what he stopped can still run. T3 may hold such a message, or have begun it. */
  private async isOver(harness: Harness, threadId: string): Promise<boolean> {
    const left = () => harness.task(threadId)?.sent?.some(({ over }) => over) === true;
    if (left()) await this.advance(harness, threadId);
    return !left();
  }

  private readonly liveStatus = (threadId: string): { status: ThreadStatus; turnId: string } | undefined => {
    const turn = this.activeByThread.get(threadId);
    return turn && { status: turn.waiting ? "queued" : turn.pendingApprovals > 0 ? "waiting" : "running", turnId: turn.turnId };
  };

  private readonly childWorks = (childId: string) => this.children?.working(childId) === true;

  /** A listed task with the Brain's conversation it is in, when the Brain began it. */
  private readonly named = <A extends object>(task: A): A & { core?: string } => {
    const core = "commandId" in task ? this.core?.thread(String(task.commandId)) : undefined;
    return core === undefined ? task : { ...task, core };
  };

  private async threadRead(harness: Harness, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const threadId = optionalString(params.threadId, "threadId");
    if (threadId === undefined || !harness.owner(threadId)) return fail("stale", "The code server does not know this thread.");
    const limit = params.limit === undefined || params.limit === null ? 100 : Number(params.limit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) fail("invalid", "limit must be 1 to 500.");
    const before = optionalString(params.before, "before");
    const { server } = await this.connect();
    const task = harness.task(threadId);
    const turn = this.activeByThread.get(threadId);
    // One that waits in the queue or is on its way is shown there, though the engine may still have it from an earlier turn.
    const hidden = [...(task?.replaced ?? []), ...(task?.queue ?? []).flatMap(({ messageId }) => messageId ?? []), ...(turn?.preparing ? [turn.messageId] : [])];
    try {
      return await page(history(server, threadId), before, limit, hidden);
    } catch (error) {
      if (error instanceof ProtocolError) throw error;
      this.diagnostics.log(`thread.read: ${messageOf(error)}`);
      return fail("unavailable", "Could not read the conversation.");
    }
  }

  /** A task may have waited long for its place, so its folder is looked at again right before the engine gets its turn. */
  private checkFolder(turn: Turn) {
    const task = this.harness?.task(turn.threadId);
    if (task) this.harness!.folder(task);
  }

  private async continueThread(
    client: T3Client,
    turn: Turn,
    projectId: ProjectId,
    modelSelection: ModelSelection,
    prompt: string,
  ) {
    const threadId = ThreadId.make(turn.threadId);
    let projection;
    try {
      projection = await client.call(client.rpc["orchestration.getThreadProjection"]({ threadId, fields: ["runs"] }));
    } catch (error) {
      const task = this.harness?.task(turn.threadId);
      // A task's worktree is there before its thread is.
      if (task && isUnknownThread(error, turn.threadId)) {
        this.checkFolder(turn);
        await this.launchThread(client, turn, projectId, modelSelection, prompt, task.title);
        return;
      }
      if (isUnanswered(error)) throw error;
      return fail("stale", "The code server does not know this thread.");
    }
    if (projection.thread.projectId !== projectId) fail("invalid", "cwd does not match the thread's working copy.");
    // His messages wait in the task's queue only, so any T3 still holds is one that was settled.
    const held = projection.runs.filter((run) => run.status === "queued" && run.userMessageId.startsWith("remy-"));
    await Promise.all(held.map((run) => this.cancelWaiting(threadId, run.id)));
    if (projection.runs.some((run) => !isTerminalRun(run.status) && !held.includes(run))) fail("busy", "A turn is already running on this thread.");
    // T3 gives a message one run, and that was the held one's.
    if (projection.runs.some((run) => run.userMessageId === turn.messageId)) {
      const messageId = `remy-${randomUUID()}`;
      this.harness?.renamed(turn.threadId, turn.messageId, messageId);
      turn.messageId = messageId;
    }
    if (projection.thread.runtimeMode !== "approval-required") {
      await client.call(
        client.rpc["orchestration.dispatchCommand"]({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make(randomUUID()),
          threadId,
          runtimeMode: "approval-required",
        }),
      );
    }
    this.checkFolder(turn);
    await client.call(
      client.rpc["orchestration.dispatchCommand"]({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(randomUUID()),
        threadId,
        messageId: MessageId.make(turn.messageId),
        text: prompt,
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      }),
    );
  }

  /** Streams the thread into the turn until the turn finishes. */
  private follow(turn: Turn, same = false) {
    const connection = this.connection;
    if (!connection) return turn.finish("crashed");
    const { client } = connection;
    const cancel = client.subscribe(
      client.rpc["orchestration.subscribeThread"]({ threadId: ThreadId.make(turn.threadId) }),
      (item) => {
        if (this.harness?.task(turn.threadId)) this.children?.apply(turn.threadId, item);
        if (item.kind === "snapshot") turn.applySnapshot(item.projection);
        else if (item.kind === "event") turn.applyEvent(item.event);
      },
      (error) => {
        if (turn.running && !turn.stopping) {
          this.diagnostics.log(`thread stream ended: ${tagOf(error)}`);
          turn.finish("crashed");
        }
      },
    );
    this.unsubscribe.set(turn.turnId, cancel);
    this.core?.launched(turn.threadId, same);
    void turn.finished.then(async () => {
      // Agents it started can go on after it.
      await this.children?.settled(turn.threadId);
      this.core?.kickAll();
      this.unsubscribe.delete(turn.turnId);
      void cancel().catch(() => {});
    });
  }

  private pruneTurns() {
    const finished = [...this.turns.values()].filter((turn) => !turn.running);
    for (const turn of finished.slice(0, Math.max(0, finished.length - KEPT_FINISHED_TURNS))) this.turns.delete(turn.turnId);
  }

  private turnFor(params: Record<string, unknown>) {
    const turnId = optionalString(params.turnId, "turnId");
    const turn = turnId === undefined ? undefined : this.turns.get(turnId);
    if (!turn) return fail("invalid", "Unknown turn.");
    return turn;
  }

  private async turnAnswer(params: Record<string, unknown>): Promise<Handled> {
    const turn = this.turnFor(params);
    const approvalId = optionalString(params.approvalId, "approvalId");
    const approval = approvalId === undefined ? undefined : turn.approvals.get(approvalId);
    const answers = turn.harness && params.answers !== undefined && params.answers !== null ? answersFrom(params.answers) : undefined;
    if (answers === undefined && typeof params.allow !== "boolean") fail("invalid", "allow must be a boolean.");
    const allow = params.allow === true;
    // Once Stop is accepted, the turn's requests count as resolved: no answer reaches T3.
    if (turn.stopRequested || !approval || approval.resolved || approval.answered) {
      return { result: { accepted: false } };
    }
    if (answers !== undefined && (approval.kind !== "question" || approval.questionIds.length !== Object.keys(answers).length || !approval.questionIds.every((id) => answers[id]))) {
      fail("invalid", "Answer every question of this request.");
    }
    if (answers === undefined && allow && (approval.kind === "question" || approval.kind === "other")) {
      fail("unsupported", "This request can only be declined.");
    }
    approval.answered = true;
    try {
      await this.call(
        (client) =>
          client.call(
            client.rpc["orchestration.dispatchCommand"](
              {
                type: "runtime-request.respond",
                commandId: CommandId.make(randomUUID()),
                threadId: ThreadId.make(turn.threadId),
                requestId: approval.requestId,
                // Codex waits for a skipped question too, and goes on once it hears of no answer.
                ...(approval.kind === "question"
                  ? { answers: answers ?? Object.fromEntries(approval.questionIds.map((id) => [id, []])) }
                  : { decision: allow ? ("accept" as const) : ("decline" as const) }),
              },
            ),
          ),
        "Could not answer the request.",
      );
    } catch {
      approval.answered = false;
      return { result: { accepted: false } };
    }
    return { result: { accepted: true } };
  }

  private async declineAtIntake(turn: Turn, requestId: OrchestrationV2RuntimeRequest["id"]) {
    try {
      await this.call(
        (client) =>
          client.call(
            client.rpc["orchestration.dispatchCommand"]({
              type: "runtime-request.respond",
              commandId: CommandId.make(randomUUID()),
              threadId: ThreadId.make(turn.threadId),
              requestId,
              decision: "decline",
            }),
          ),
        "Could not decline the request.",
      );
    } catch (error) {
      this.diagnostics.log(`read-only decline failed: ${tagOf(error)}`);
      await this.stopTurn(turn);
    }
  }

  private async turnStop(params: Record<string, unknown>): Promise<Handled> {
    if (this.harness && typeof params.turnId === "string" && !this.turns.has(params.turnId) && this.harness.queuedOn(params.turnId)) {
      return { result: { stopped: await this.unqueue(this.harness, params.turnId) } };
    }
    const { harness } = this;
    const turnId = optionalString(params.turnId, "turnId");
    const now = harness && turnId !== undefined && !this.turns.get(turnId)?.running ? harness.carried(turnId) : [];
    if (harness && now.length > 0) return { result: { stopped: (await Promise.all(now.map((one) => this.stopCarried(harness, one.threadId, one.turnId)))).every(Boolean) } };
    return { result: { stopped: await this.cancel(this.turnFor(params)) } };
  }

  /** Stops the turn that a message of an earlier one has now. */
  private async stopCarried(harness: Harness, threadId: string, turnId: string): Promise<boolean> {
    const turn = this.turns.get(turnId);
    if (turn?.running) return this.cancel(turn);
    if (this.ofCore(harness, threadId, turnId)) return this.core!.stop(threadId);
    if (harness.unqueue(threadId, turnId)) {
      // Swift may be hearing just now that it waits.
      this.emit("turn.finished", { turnId, outcome: "stopped" });
      return true;
    }
    harness.overSent(threadId, { turnId });
    return this.isOver(harness, threadId);
  }

  /** Stops what he sent by its commands, for one whose reply never came. Before the first list nothing of it runs yet. */
  private async revoke(harness: Harness, commandIds: unknown): Promise<boolean> {
    const valid = (id: unknown): id is string => typeof id === "string" && id !== "" && id.length <= 200;
    if (!Array.isArray(commandIds) || !commandIds.every(valid)) return fail("invalid", "commandIds must be a list of short strings.");
    const stopped = await Promise.all(
      (await harness.revoke(commandIds)).flatMap((had) => [had, ...harness.carried(had.turnId)]).map(async ({ threadId, turnId }) => {
        const over = await this.stopCarried(harness, threadId, turnId);
        const task = harness.task(threadId);
        // Only a task whose own first message went. One that still waits to begin stays, whatever was taken back behind it.
        if (over && task && !this.activeByThread.has(threadId) && harness.queued(threadId, task.turnId) === undefined) await harness.abandon(threadId);
        return over;
      }),
    );
    return stopped.every(Boolean);
  }

  /** The person's own Stop. Its message is forgotten first, or a helper that ends meanwhile would leave it for the next one. */
  private async cancel(turn: Turn): Promise<boolean> {
    if (this.core?.works(turn.threadId)) {
      // One that is over, with a later one in its place, may be of an earlier run than the one that works now.
      return turn.running || this.harness?.task(turn.threadId)?.turnId === turn.turnId ? this.core.stop(turn.threadId) : true;
    }
    this.note(() => this.harness?.unqueue(turn.threadId, turn.turnId));
    this.note(() => this.harness?.overSent(turn.threadId, { turnId: turn.turnId }));
    const stopped = await this.stopTurn(turn);
    return (!this.harness || (await this.isOver(this.harness, turn.threadId))) && stopped;
  }

  private stopTurn(turn: Turn): Promise<boolean> {
    turn.stopRequested = true;
    let stop = this.stops.get(turn.turnId);
    if (!stop) {
      stop = this.endedBy(turn.threadId, this.stopWithStrays(turn)).finally(() => this.stops.delete(turn.turnId));
      this.stops.set(turn.turnId, stop);
    }
    return stop;
  }

  /** Holds a thread's next turn back until this stop, and every one before it, is done. */
  private endedBy<A>(threadId: string, stop: Promise<A>): Promise<A> {
    const all = Promise.allSettled([this.ending.get(threadId), stop]).then(() => {
      if (this.ending.get(threadId) === all) this.ending.delete(threadId);
    });
    this.ending.set(threadId, all);
    return stop;
  }

  /** The turn first, so it can start nothing more, then every run it left behind. */
  private async stopWithStrays(turn: Turn): Promise<boolean> {
    const stopped = turn.running ? await this.interruptThenForceStop(turn) : true;
    await this.working.settled([turn.threadId], STRAY_SETTLE_MS);
    return (await this.stopStrays(turn.threadId)) && stopped;
  }

  /** The stray runs a thread answers for: not another running turn's or another task's. One whose starter is unknown counts. */
  private straysOf(threadId: string): string[] {
    return this.strays().filter((stray) => {
      const owner = this.working.ownerOf(stray, (id) => id === threadId || this.activeByThread.has(id) || this.harness?.task(id) !== undefined);
      return owner === undefined || owner === threadId;
    });
  }

  /** Stops a thread's stray runs. True once T3 reports none of them working; stopping one can wake another, so it looks again. */
  private async stopStrays(threadId: string): Promise<boolean> {
    for (let round = 0; round < STRAY_STOP_ROUNDS && this.straysOf(threadId).length > 0; round++) {
      const client = this.connection?.client;
      if (!client) return true;
      await Promise.all(this.straysOf(threadId).map((stray) => this.stopThread(client, stray, this.working.runOf(stray))));
    }
    return this.straysOf(threadId).length === 0;
  }

  /** Interrupts a stray run, so Codex itself stops, then force-stops its thread. */
  private async stopThread(client: T3Client, id: string, runId: RunId | undefined) {
    const threadId = ThreadId.make(id);
    try {
      if (runId) {
        await client
          .call(
            client.rpc["orchestration.dispatchCommand"]({
              type: "run.interrupt",
              commandId: CommandId.make(randomUUID()),
              threadId,
              runId,
              reason: STOP_REASON,
            }),
          )
          .catch((error) => this.diagnostics.log(`child run interrupt refused: ${tagOf(error)}`));
        await this.working.settled([id], FORCE_STOP_CONFIRM_MS);
      }
      await client.call(client.rpc["orchestration.forceStopThread"]({ threadId }));
      await this.working.settled([id], STRAY_SETTLE_MS);
    } catch (error) {
      this.diagnostics.log(`child run force stop refused: ${tagOf(error)}`);
    }
  }

  /** Stop is confirmed only when T3 has taken both the interrupt and the force stop. */
  private async interruptThenForceStop(turn: Turn): Promise<boolean> {
    if (turn.preparing) {
      turn.preparing.abort.abort();
      await turn.preparing.settled;
      if (!turn.running) return true;
    }
    const client = this.connection?.client;
    if (!client) return !turn.running;
    turn.stopping = true;
    const threadId = ThreadId.make(turn.threadId);
    if (turn.runId) {
      await client
        .call(
          client.rpc["orchestration.dispatchCommand"]({
            type: "run.interrupt",
            commandId: CommandId.make(randomUUID()),
            threadId,
            runId: turn.runId,
            reason: STOP_REASON,
          }),
        )
        .catch((error) => this.diagnostics.log(`interrupt refused: ${tagOf(error)}`));
      await within(turn.finished, INTERRUPT_CONFIRM_MS);
    }
    try {
      await client.call(
        client.rpc["orchestration.forceStopThread"](turn.runId ? { threadId, runId: turn.runId } : { threadId }),
      );
    } catch (error) {
      this.diagnostics.log(`force stop refused: ${tagOf(error)}`);
      // When T3 itself ended, so did the turn.
      await within(turn.finished, FORCE_STOP_CONFIRM_MS);
      turn.stopping = false;
      return !turn.running;
    }
    await within(turn.finished, FORCE_STOP_CONFIRM_MS);
    turn.finish("stopped");
    return true;
  }

  // ---- threads

  private async threadForget(params: Record<string, unknown>): Promise<Handled> {
    const threadId = optionalString(params.threadId, "threadId");
    if (!threadId) return fail("invalid", "threadId is required.");
    if (this.activeByThread.has(threadId)) fail("busy", "A turn is running on this thread.");
    if (this.children?.active(threadId).length) fail("busy", "An agent of this task is still running.");
    this.harness?.checkForgettable(threadId);
    const forgotten = await this.call(async (client) => {
      try {
        await client.call(
          client.rpc["orchestration.dispatchCommand"]({
            type: "thread.delete",
            commandId: CommandId.make(randomUUID()),
            threadId: ThreadId.make(threadId),
          }),
        );
        return true;
      } catch (error) {
        if (isUnknownThread(error, threadId)) return true;
        throw error;
      }
    }, "Could not forget the thread.");
    this.harness?.forget(threadId);
    return { result: { forgotten } };
  }
}

/** What he does in a task himself, after which what a run asks him about can be done or another. */
const OWN_MOVES: ReadonlySet<string> = new Set(["turn.message", "changes.commit", "changes.push", "pr.open", "pr.merge"]);

/** Without its checks, which nobody would bring up to date yet. */
const pullOf = ({ url, title, state, headCommit }: Pick<PullRequest, "url" | "title" | "state" | "headCommit">): Pull => ({ url, title, state, head: headCommit });

/** What Swift calls this one thing the person said. */
const said = ({ commandId }: Record<string, unknown>): { readonly commandId?: string } => (typeof commandId === "string" ? { commandId } : {});

/** The engine's id for a message into a running turn, which a repeat of the same command finds again. */
const steerId = (commandId: string) => MessageId.make(`remy-steer-${encodeURIComponent(commandId)}`);

const refuseChild = (): never =>
  fail("unsupported", "This agent belongs to a task.", { reason: "child", detail: "This agent works for a task. Write to the task or stop it there." });

/** What the person chose or wrote for each question. */
const answersFrom = (given: unknown): Record<string, string[]> => {
  const entries = typeof given === "object" && given !== null && !Array.isArray(given) ? Object.entries(given) : [];
  if (entries.length === 0 || !entries.every(([, value]) => Array.isArray(value) && value.length > 0 && value.every((part) => typeof part === "string" && part.trim() !== ""))) {
    return fail("invalid", "answers must have a list of answers for each question.");
  }
  return Object.fromEntries(entries) as Record<string, string[]>;
};

const promptAndMode = (params: Record<string, unknown>): { prompt: string; mode: TurnMode } => {
  if (typeof params.prompt !== "string") return fail("invalid", "prompt must be a string.");
  if (params.mode !== "readOnly" && params.mode !== "workspaceWrite") return fail("invalid", "mode must be readOnly or workspaceWrite.");
  return { prompt: params.prompt, mode: params.mode };
};

const SIGN_IN_PREFIX = "https://auth.openai.com/";
const SIGN_IN_HINTS = ["id_token_hint", "login_hint"];

/**
 * The sign-in URL Swift may open: `https://auth.openai.com/...` with no userinfo, no port and no
 * identity or token hint. `undefined` while T3 has none yet; `null` for one that must not be relayed.
 */
export const signInLink = (state: { authorizationUrl: string | null; interaction?: unknown }): string | null | undefined => {
  const interaction = state.interaction as { type?: string; url?: string } | null | undefined;
  const candidate = state.authorizationUrl ?? (interaction?.type === "browser" ? interaction.url : undefined);
  if (!candidate) return undefined;
  if (!candidate.startsWith(SIGN_IN_PREFIX)) return null;
  try {
    const url = new URL(candidate);
    if (url.origin !== "https://auth.openai.com" || url.username || url.password || url.port) return null;
    const keys = [...url.searchParams.keys()].map((key) => key.toLowerCase());
    return SIGN_IN_HINTS.some((hint) => keys.includes(hint)) ? null : candidate;
  } catch {
    return null;
  }
};

/** The link to T3 broke, so it may have done what it was asked or not. */
const isUnanswered = (error: unknown) => tagOf(error) === "RpcClientError";

const tagOf = (error: unknown) =>
  typeof error === "object" && error !== null && "_tag" in error ? String((error as { _tag: unknown })._tag) : error instanceof Error ? error.name : "error";

const messageOf = (error: unknown) =>
  typeof error === "object" && error !== null && "message" in error ? String((error as { message: unknown }).message) : "";
