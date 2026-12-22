import { createHash, randomUUID } from "node:crypto";
import {
  CommandId,
  MessageId,
  ProjectId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2RuntimeRequest,
  type RunId,
} from "@t3tools/contracts";
import type { Options } from "./args.ts";
import type { Diagnostics } from "./diagnostics.ts";
import { history } from "./harness/history.ts";
import { page } from "./harness/conversation.ts";
import { Harness, type Plan, type ThreadStatus } from "./harness/harness.ts";
import { CODEX, effortOf, listModels, selectModel, type ModelChoice } from "./harness/models.ts";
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
} from "./protocol.ts";
import { T3Client } from "./t3client.ts";
import { authFrom, isUnknownThread, turnDiffText } from "./t3results.ts";
import { T3Server } from "./t3server.ts";
import { WorkingThreads } from "./workingThreads.ts";
import { Turn } from "./turns.ts";

const VERSION = "0.1.0";
const INTERRUPT_CONFIRM_MS = 15_000;
const FORCE_STOP_CONFIRM_MS = 5_000;
const STRAY_STOP_ROUNDS = 3;
const STRAY_SETTLE_MS = 1_000;
const THREAD_WATCH_RETRY_MS = 1_000;
const CHECKPOINT_WAIT_MS = 10_000;
const SIGN_IN_URL_WAIT_MS = 30_000;
const SIGN_IN_HOLD_MS = 10 * 60_000;
const SIGN_IN_IN_PROGRESS: ReadonlySet<string> = new Set(["starting", "waiting", "verifying"]);
const KEPT_FINISHED_TURNS = 256;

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
    const { worktrees, userHome, baseDir } = input.options;
    if (worktrees !== undefined) {
      this.harness = new Harness({
        baseDir,
        worktrees,
        userHome,
        path: process.env.PATH ?? "",
        log: (message) => this.diagnostics.log(message),
        emit: this.emit,
        redact: (secret) => this.diagnostics.redact(secret),
        running: (threadId) => this.activeByThread.has(threadId),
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
    this.disarmIdle();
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
    switch (method) {
      case "models.list":
        return { result: listModels((await this.codex())?.models ?? []) };
      case "thread.list":
        return { result: await harness.threads(params, (threadId) => this.liveStatus(threadId)) };
      case "thread.read":
        return { result: await this.threadRead(harness, params) };
      default: {
        const result = await harness.handle(method, params);
        return result ? { result } : fail("unsupported", `Unknown method ${method}.`);
      }
    }
  }

  // ---- idle

  private get busy() {
    return this.inFlight > 0 || this.activeByThread.size > 0 || this.signIn !== undefined || this.strays().length > 0;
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
        ...(this.harness ? { environment: this.harness.environment } : {}),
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
    this.releaseSignIn();
    const turns = await Promise.all([...this.activeByThread.values()].map((turn) => this.stopTurn(turn)));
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
  }

  // ---- auth

  private async readAuth(fresh = false): Promise<AuthState> {
    const providers = await this.call(
      async (client) =>
        fresh
          ? (await client.call(client.rpc["server.refreshProviders"]({ instanceId: CODEX }))).providers
          : (await client.call(client.rpc["server.getConfig"]({}))).providers,
      "Could not read the sign-in state.",
    );
    return authFrom(providers);
  }

  private noteAuth(auth: AuthState, announce: boolean) {
    const key = JSON.stringify(auth);
    if (key === this.lastAuth) return;
    const first = this.lastAuth === undefined;
    this.lastAuth = key;
    if (announce && !first) this.emit("auth", { ...auth });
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
    const config = await this.call((client) => client.call(client.rpc["server.getConfig"]({})), "Could not read the provider.");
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
    if (!this.harness && (given("workspace") || given("model") || given("effort"))) fail("invalid", "The coding harness is off.");
    if (this.harness && given("workspace")) return this.taskStart(this.harness, params);
    const task = typeof params.threadId === "string" ? this.harness?.task(params.threadId) : undefined;
    const cwd = task ? this.harness!.folder(task) : this.roots.check(params.cwd);
    const { prompt, mode } = promptAndMode(params);
    const asked = { model: optionalString(params.model, "model"), effort: optionalString(params.effort, "effort") };
    const requestedThread = optionalString(params.threadId, "threadId");
    if (requestedThread && this.activeByThread.has(requestedThread)) fail("busy", "A turn is already running on this thread.");

    const threadId = ThreadId.make(requestedThread ?? randomUUID());
    const turn = this.newTurn(threadId, cwd, mode);
    this.activeByThread.set(threadId, turn);
    try {
      const modelSelection = await this.modelSelection(mode, asked, task);
      await this.call(async (client) => {
        const projectId = await this.ensureProject(client, cwd);
        const messageId = MessageId.make(turn.messageId);
        if (requestedThread) {
          await this.continueThread(client, turn, projectId, messageId, modelSelection, prompt);
        } else {
          await this.launchThread(client, turn, projectId, modelSelection, prompt, "Remy");
        }
      }, "Could not start the turn.");
      if (task) this.harness!.resumed(threadId, { turnId: turn.turnId, mode, model: modelSelection.model, effort: effortOf(modelSelection) });
    } catch (error) {
      this.activeByThread.delete(threadId);
      throw error;
    }
    this.turns.set(turn.turnId, turn);
    return {
      result: task ? { turnId: turn.turnId, threadId } : { turnId: turn.turnId },
      after: () => {
        this.emit("turn.thread", { turnId: turn.turnId, threadId });
        this.follow(turn);
      },
    };
  }

  private newTurn(threadId: string, cwd: string, mode: TurnMode): Turn {
    const turn = new Turn({
      turnId: `turn-${randomUUID()}`,
      threadId,
      messageId: `remy-${randomUUID()}`,
      cwd,
      emit: this.emit,
      nextApprovalId: () => `approval-${++this.approvalCounter}`,
      onComplete: (finished) => this.attachDiff(finished),
      readOnly: mode === "readOnly",
      decline: (requestId) => void this.declineAtIntake(turn, requestId),
    });
    void turn.finished.then((outcome) => {
      if (this.activeByThread.get(threadId) === turn) this.activeByThread.delete(threadId);
      this.harness?.update(threadId, { outcome });
      void this.harness?.announceSize(threadId);
      this.pruneTurns();
      this.armIdle();
    });
    return turn;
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
    const turn = this.newTurn(threadId, plan.path, mode);
    const commandId = optionalString(params.commandId, "commandId");
    harness.begin(plan, { threadId, turnId: turn.turnId, commandId, mode, model: modelSelection.model, effort: effortOf(modelSelection) });
    this.activeByThread.set(threadId, turn);
    this.turns.set(turn.turnId, turn);
    const abort = new AbortController();
    let begin!: () => void;
    const replied = new Promise<void>((resolve) => (begin = resolve));
    turn.preparing = { abort, settled: replied.then(() => this.prepareTask(harness, turn, plan, modelSelection, prompt, abort.signal)) };
    return {
      result: { turnId: turn.turnId, threadId },
      after: () => {
        this.emit("turn.thread", { turnId: turn.turnId, threadId });
        begin();
      },
    };
  }

  private async prepareTask(harness: Harness, turn: Turn, plan: Plan, modelSelection: ModelSelection, prompt: string, signal: AbortSignal) {
    let baseCommit: string;
    try {
      baseCommit = await harness.build(plan, signal, (stage, status, detail) =>
        turn.prepare("turn.setup", { stage, status, ...(detail === undefined ? {} : { detail }) }),
      );
      signal.throwIfAborted();
    } catch {
      await harness.abandon(turn.threadId);
      turn.preparing = undefined;
      return turn.finish(signal.aborted ? "stopped" : "failed");
    }
    const { path, branch, base } = plan;
    turn.prepare("turn.workspace", { threadId: turn.threadId, path, branch, base, baseCommit });
    // From here the engine may work in the worktree, so it is never undone again.
    harness.update(turn.threadId, { launched: true });
    try {
      await this.call(async (client) => {
        await this.launchThread(client, turn, await this.ensureProject(client, path), modelSelection, prompt, plan.title);
      }, "Could not start the turn.");
    } catch {
      turn.preparing = undefined;
      return turn.finish("failed");
    }
    turn.preparing = undefined;
    this.follow(turn);
  }

  private liveStatus(threadId: string): { status: ThreadStatus; turnId: string } | undefined {
    const turn = this.activeByThread.get(threadId);
    return turn && { status: turn.pendingApprovals > 0 ? "waiting" : "running", turnId: turn.turnId };
  }

  private async threadRead(harness: Harness, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const threadId = optionalString(params.threadId, "threadId");
    if (threadId === undefined || !harness.task(threadId)) return fail("stale", "The code server does not know this thread.");
    const limit = params.limit === undefined || params.limit === null ? 100 : Number(params.limit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) fail("invalid", "limit must be 1 to 500.");
    const before = optionalString(params.before, "before");
    const { server } = await this.connect();
    try {
      return await page(history(server, threadId), before, limit);
    } catch (error) {
      if (error instanceof ProtocolError) throw error;
      this.diagnostics.log(`thread.read: ${messageOf(error)}`);
      return fail("unavailable", "Could not read the conversation.");
    }
  }

  private async continueThread(
    client: T3Client,
    turn: Turn,
    projectId: ProjectId,
    messageId: MessageId,
    modelSelection: ModelSelection,
    prompt: string,
  ) {
    const threadId = ThreadId.make(turn.threadId);
    let projection;
    try {
      projection = await client.call(client.rpc["orchestration.getThreadProjection"]({ threadId }));
    } catch (error) {
      const task = this.harness?.task(turn.threadId);
      // A task whose first launch failed has a worktree and no thread yet.
      if (task && isUnknownThread(error, turn.threadId)) {
        await this.launchThread(client, turn, projectId, modelSelection, prompt, task.title);
        return;
      }
      return fail("stale", "The code server does not know this thread.");
    }
    if (projection.thread.projectId !== projectId) fail("invalid", "cwd does not match the thread's working copy.");
    if (projection.runs.some((run) => !["completed", "interrupted", "failed", "cancelled", "rolled_back"].includes(run.status))) {
      fail("busy", "A turn is already running on this thread.");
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
    await client.call(
      client.rpc["orchestration.dispatchCommand"]({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(randomUUID()),
        threadId,
        messageId,
        text: prompt,
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      }),
    );
  }

  /** Streams the thread into the turn until the turn finishes. */
  private follow(turn: Turn) {
    const connection = this.connection;
    if (!connection) return turn.finish("crashed");
    const { client } = connection;
    const cancel = client.subscribe(
      client.rpc["orchestration.subscribeThread"]({ threadId: ThreadId.make(turn.threadId) }),
      (item) => {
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
    void turn.finished.then(() => {
      this.unsubscribe.delete(turn.turnId);
      void cancel().catch(() => {});
    });
  }

  private pruneTurns() {
    const finished = [...this.turns.values()].filter((turn) => !turn.running);
    for (const turn of finished.slice(0, Math.max(0, finished.length - KEPT_FINISHED_TURNS))) this.turns.delete(turn.turnId);
  }

  private async attachDiff(turn: Turn) {
    const client = this.connection?.client;
    // In a task's folder T3 runs no Git, so it has no changes to tell.
    if (!client || turn.ordinal === undefined || this.harness?.task(turn.threadId)) return;
    const range = { threadId: ThreadId.make(turn.threadId), fromTurnCount: turn.ordinal - 1, toTurnCount: turn.ordinal };
    const read = () => client.call(client.rpc["orchestration.getTurnDiff"](range));
    let result = await read().catch(() => undefined);
    if (!result) {
      await turn.checkpoint(CHECKPOINT_WAIT_MS);
      result = await read().catch((error) => {
        this.diagnostics.log(`turn diff unavailable: ${tagOf(error)}`);
        return undefined;
      });
    }
    if (!result) return;
    turn.emitDiff(turnDiffText(result));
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
    if (typeof params.allow !== "boolean") fail("invalid", "allow must be a boolean.");
    const allow = params.allow as boolean;
    const approval = approvalId === undefined ? undefined : turn.approvals.get(approvalId);
    // Once Stop is accepted, the turn's requests count as resolved: no answer reaches T3.
    if (turn.stopRequested || !approval || approval.resolved || approval.answered) {
      return { result: { accepted: false } };
    }
    if (allow && (approval.kind === "question" || approval.kind === "other")) {
      fail("unsupported", "This request can only be declined.");
    }
    approval.answered = true;
    try {
      await this.call(
        (client) =>
          client.call(
            client.rpc["orchestration.dispatchCommand"](
              approval.kind === "question"
                ? {
                    type: "thread.user-input.dismiss",
                    commandId: CommandId.make(randomUUID()),
                    threadId: ThreadId.make(turn.threadId),
                    requestId: approval.requestId,
                  }
                : {
                    type: "runtime-request.respond",
                    commandId: CommandId.make(randomUUID()),
                    threadId: ThreadId.make(turn.threadId),
                    requestId: approval.requestId,
                    decision: allow ? "accept" : "decline",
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
    const turn = this.turnFor(params);
    return { result: { stopped: await this.stopTurn(turn) } };
  }

  private stopTurn(turn: Turn): Promise<boolean> {
    turn.stopRequested = true;
    let stop = this.stops.get(turn.turnId);
    if (!stop) {
      stop = this.stopWithStrays(turn).finally(() => this.stops.delete(turn.turnId));
      this.stops.set(turn.turnId, stop);
    }
    return stop;
  }

  /** The turn first, so it can start nothing more, then every run it left behind. */
  private async stopWithStrays(turn: Turn): Promise<boolean> {
    const stopped = turn.running ? await this.interruptThenForceStop(turn) : true;
    await this.working.settled([turn.threadId], STRAY_SETTLE_MS);
    return (await this.stopStrays(turn)) && stopped;
  }

  /**
   * Stops each stray run except those started under another running turn. A run whose starter is
   * unknown is stopped too. True once T3 reports none of them working; stopping one can wake
   * another, so it looks again.
   */
  private async stopStrays(turn: Turn): Promise<boolean> {
    const left = () =>
      this.strays().filter((threadId) => {
        const owner = this.working.ownerOf(threadId, (id) => this.activeByThread.has(id));
        return owner === undefined || owner === turn.threadId;
      });
    for (let round = 0; round < STRAY_STOP_ROUNDS && left().length > 0; round++) {
      const client = this.connection?.client;
      if (!client) return true;
      await Promise.all(left().map((threadId) => this.stopThread(client, threadId, this.working.runOf(threadId))));
    }
    return left().length === 0;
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
              reason: "Stopped in Remy",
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
            reason: "Stopped in Remy",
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
      turn.stopping = false;
      return false;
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

const tagOf = (error: unknown) =>
  typeof error === "object" && error !== null && "_tag" in error ? String((error as { _tag: unknown })._tag) : error instanceof Error ? error.name : "error";

const messageOf = (error: unknown) =>
  typeof error === "object" && error !== null && "message" in error ? String((error as { message: unknown }).message) : "";
