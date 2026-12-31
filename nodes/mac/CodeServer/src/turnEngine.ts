import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { CommandId, MessageId, ProjectId, ThreadId, TurnItemId, type ModelSelection, type OrchestrationV2RuntimeRequest, type RunId } from "@t3tools/contracts";
import type { Options } from "./args.ts";
import { Auth } from "./auth.ts";
import { CodexPlan } from "./plan.ts";
import type { CoreRuns } from "./core/runs.ts";
import type { Diagnostics } from "./diagnostics.ts";
import type { Children } from "./harness/children.ts";
import { page, withNote } from "./harness/conversation.ts";
import { engineEnvironment } from "./harness/git.ts";
import type { Harness, Plan } from "./harness/harness.ts";
import { history } from "./harness/history.ts";
import { CODEX, effortOf, selectModel, type ModelChoice } from "./harness/models.ts";
import { Slots, defaultLimit } from "./harness/slots.ts";
import { newTurnId } from "./harness/state.ts";
import { findTools } from "./harness/tools.ts";
import { answersFrom, optionalString, promptAndMode } from "./params.ts";
import { ProtocolError, fail, type TurnMode, type TurnOutcome } from "./protocol.ts";
import { T3Client } from "./t3client.ts";
import { authFrom, isUnanswered, isUnknownThread, messageOf, tagOf, usedBy } from "./t3results.ts";
import { T3Server } from "./t3server.ts";
import { Turn, isTerminalRun } from "./turns.ts";
import { within } from "./within.ts";
import { WorkingThreads } from "./workingThreads.ts";

const INTERRUPT_CONFIRM_MS = 15_000;
const FORCE_STOP_CONFIRM_MS = 5_000;
const STRAY_STOP_ROUNDS = 3;
const STRAY_SETTLE_MS = 1_000;
const THREAD_WATCH_RETRY_MS = 1_000;
const KEPT_FINISHED_TURNS = 256;
const STOP_REASON = "Stopped in Remy";
const WAITS = "Your message waits, and goes after your next one.";
const T3_END_MS = 1_000;
/** How long T3 may take to count what a turn used. */
const COUNT_WAIT_MS = 3_000;

interface Connection {
  readonly server: T3Server;
  readonly client: T3Client;
  readonly cancelAuthWatch: () => Promise<void>;
  readonly cancelThreadWatch: () => Promise<void>;
}

export type Handled = { readonly result: Record<string, unknown>; readonly after?: () => void };

/** Each working copy gets one T3 project, keyed by its real path. */
const projectIdFor = (cwd: string) =>
  ProjectId.make(`remy-${createHash("sha256").update(cwd).digest("hex").slice(0, 32)}`);

export abstract class TurnEngine {
  protected abstract readonly harness: Harness | undefined;
  protected abstract readonly children: Children | undefined;
  protected abstract readonly core: CoreRuns | undefined;
  protected abstract emit(event: string, params: Record<string, unknown>): void;
  protected abstract armIdle(): void;
  protected abstract disarmIdle(): void;
  protected abstract workingChanged(): void;
  protected abstract connected(): void;
  protected abstract turnEnded(turn: Turn, outcome: TurnOutcome): void;

  protected readonly options: Options;
  protected readonly diagnostics: Diagnostics;
  protected connection: Connection | undefined;
  private connecting: Promise<Connection> | undefined;
  protected readonly turns = new Map<string, Turn>();
  protected readonly activeByThread = new Map<string, Turn>();
  private readonly unsubscribe = new Map<string, () => Promise<void>>();
  private readonly stops = new Map<string, Promise<boolean>>();
  private readonly projects = new Set<string>();
  /** Every thread T3 is working on, whether or not Swift started it. */
  protected readonly working = new WorkingThreads(() => this.workingChanged());
  protected readonly auth: Auth;
  protected readonly plan = new CodexPlan((route) => {
    this.core?.planChanged(route);
    const auth = this.auth.planChanged();
    if (auth) this.emit("auth", { ...auth });
  });
  protected shutdownResult: Promise<boolean> | undefined;
  private approvalCounter = 0;
  protected readonly slots: Slots;
  /** Stops still ending what a thread did, its agents too. */
  protected readonly ending = new Map<string, Promise<unknown>>();

  constructor(options: Options, diagnostics: Diagnostics, signInHoldMs?: number) {
    this.options = options;
    this.diagnostics = diagnostics;
    this.auth = new Auth({
      plan: this.plan,
      call: (run, message) => this.call(run, message),
      log: (message) => diagnostics.log(message),
      changed: (auth, first) => {
        if (!first) this.emit("auth", { ...auth });
        if (auth.state === "connected") this.connected();
      },
      closing: () => this.shutdownResult !== undefined,
      idle: () => this.armIdle(),
    }, signInHoldMs);
    this.slots = new Slots({ limit: options.maxRunning ?? defaultLimit() });
  }

  protected get signIn() {
    return this.auth.signIn;
  }

  /** Threads T3 is working on that are no running turn of Swift's, such as a child run. */
  protected strays(): string[] {
    return this.working.ids().filter((threadId) => !this.activeByThread.has(threadId));
  }

  // ---- T3 lifecycle

  protected async connect(): Promise<Connection> {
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
      const cancelAuthWatch = this.auth.watch(client);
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
    this.plan.observe();
    this.working.clear();
    if (!this.shutdownResult) this.diagnostics.log(`T3 exited unexpectedly (${exit.code ?? exit.signal})`);
    this.auth.releaseSignIn();
    for (const turn of this.activeByThread.values()) if (!turn.preparing) turn.finish("crashed");
    void connection.cancelThreadWatch().catch(() => {});
    this.children?.crashed();
    void connection.client.close().catch(() => {});
  }

  protected async call<A>(run: (client: T3Client) => Promise<A>, message: string): Promise<A> {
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

  shutdown(): Promise<boolean> {
    this.shutdownResult ??= this.stopEverything();
    return this.shutdownResult;
  }

  private async stopEverything(): Promise<boolean> {
    this.disarmIdle();
    this.core?.shut();
    this.harness?.watches.close();
    this.auth.releaseSignIn();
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

  // ---- turns

  protected async codex() {
    const config = await this.look((client) => client.call(client.rpc["server.getConfig"]({})), "Could not read the provider.");
    this.plan.observe(config.providers.find((provider) => provider.instanceId === CODEX));
    if (authFrom(config.providers).state === "signedOut") fail("authRequired", "Sign in with ChatGPT first.");
    return config.providers.find((provider) => provider.instanceId === CODEX);
  }

  protected async modelSelection(mode: TurnMode, asked: ModelChoice = {}, saved?: ModelChoice): Promise<ModelSelection> {
    const provider = this.plan.require(await this.codex());
    if (asked.model === undefined && saved?.model && !provider.models.some(({ slug }) => slug === saved.model)) {
      const detail = "The previous model is unavailable. Choose a model for your next message to continue.";
      return fail("invalid", detail, { reason: "unknownModel", detail });
    }
    return selectModel(provider.models, mode, asked, saved);
  }

  protected async checkPlan(client: T3Client, model?: string) {
    const { providers } = await client.call(client.rpc["server.refreshProviders"]({ instanceId: CODEX })).catch((error) => {
      this.plan.observe();
      throw error;
    });
    this.plan.require(providers.find((provider) => provider.instanceId === CODEX), model);
  }

  protected async ensureProject(client: T3Client, cwd: string) {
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

  protected newTurn(threadId: string, cwd: string, mode: TurnMode, turnId = newTurnId(), messageId = `remy-${turnId}`): Turn {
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
      acted: (item) => this.core?.did(threadId, item, cwd),
      nextApprovalId: () => `approval-${++this.approvalCounter}`,
      readOnly: mode === "readOnly",
      harness: this.harness?.task(threadId) !== undefined,
      decline: (requestId) => void this.declineAtIntake(turn, requestId),
    });
    void turn.finished.then((outcome) => {
      this.note(() => this.plan.ended(outcome));
      if (this.plan.needsSignOut) this.auth.blocked();
      if (this.activeByThread.get(threadId) === turn) this.activeByThread.delete(threadId);
      this.slots.leave(turn);
      // Its own message is settled with it, unless the engine may still hold it.
      const kept = this.shutdownResult || outcome === "crashed" || (outcome === "failed" && this.harness?.task(threadId)?.sent?.some(({ messageId, over }) => over && messageId === turn.messageId));
      this.note(() => this.harness?.update(threadId, { outcome }, kept ? undefined : turn.messageId));
      void this.harness?.announceSize(threadId);
      this.pruneTurns();
      this.turnEnded(turn, outcome);
      this.armIdle();
    });
    return turn;
  }

  /** Saves what goes on whether it is written or not: on a full disk it is known here, and written with the next change. */
  protected note(save: () => void) {
    try {
      save();
    } catch (error) {
      this.diagnostics.log(`not saved: ${messageOf(error)}`);
    }
  }

  protected pictures = (threadId: string, text: string) => this.core?.files.attach(threadId, text) ?? [];

  private async handoff<T>(client: T3Client, turn: Turn, model: string, send: () => Promise<T>): Promise<T> {
    const rejected = (error: unknown): never => {
      if (isUnanswered(error) || (!(error instanceof ProtocolError) && this.connection?.client !== client)) throw error;
      const harness = this.harness;
      if (harness && turn.preparing && !turn.stopRequested && !turn.preparing.abort.signal.aborted) {
        this.note(() => this.waits(harness, turn.threadId, harness.unsent(turn.threadId, turn.messageId)));
      }
      throw error;
    };
    await this.checkPlan(client, model).catch(rejected);
    if (turn.stopRequested) return fail("stale", "This task was stopped.");
    if (turn.preparing) await this.verifyPin(turn);
    try {
      this.plan.requireCurrent();
    } catch (error) {
      return rejected(error);
    }
    this.checkFolder(turn);
    const task = this.harness?.task(turn.threadId);
    const pinned = task && this.harness?.needsPin(task, turn.turnId, turn.messageId);
    const reply = send();
    if (pinned) this.core?.dispatching(turn.threadId, true);
    return reply;
  }

  protected async launchThread(client: T3Client, turn: Turn, projectId: ProjectId, modelSelection: ModelSelection, prompt: string, title: string) {
    return this.handoff(client, turn, modelSelection.model, () => client.call(
      client.rpc["orchestration.launchThread"]({
        commandId: CommandId.make(randomUUID()),
        threadId: ThreadId.make(turn.threadId),
        projectId,
        title,
        modelSelection,
        runtimeMode: "approval-required",
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        initialMessage: { messageId: MessageId.make(turn.messageId), text: prompt, attachments: this.pictures(turn.threadId, prompt) },
      }),
    ));
  }

  /** A task in its own worktree: checked first, then answered, then made while Swift watches. */
  protected async taskStart(harness: Harness, params: Record<string, unknown>): Promise<Handled> {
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
  protected beginAfterReply(turn: Turn, run: (signal: AbortSignal) => Promise<void>): Handled {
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
  protected async prepareTask(harness: Harness, turn: Turn, plan: Plan, signal: AbortSignal): Promise<boolean> {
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
  protected waits(harness: Harness, threadId: string, turnIds: readonly string[]) {
    if (this.core?.drives(threadId)) return;
    for (const message of (harness.task(threadId)?.queue ?? []).toReversed()) if (turnIds.includes(message.turnId)) this.waiting(harness, threadId, message);
  }

  protected waiting(harness: Harness, threadId: string, { turnId, text }: { turnId: string; text: string }) {
    const task = harness.task(threadId);
    const model = task?.commandId && this.core?.thread(task.commandId) ? task.model : undefined;
    this.emit("turn.waits", { turnId, threadId, text, ...(model && { model }) });
  }

  /** Waits for a place to run, then gives the engine the turn's message. */
  protected async launch(harness: Harness, turn: Turn, modelSelection: ModelSelection, signal: AbortSignal) {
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
    this.core?.dispatching(threadId, false);
    // Without an answer T3 may have the message or not. It is settled like after any crash, never dropped.
    let unanswered = false;
    try {
      await this.call(async (client) => {
        signal.throwIfAborted();
        this.checkFolder(turn);
        const failed = (error: unknown): never => {
          unanswered = isUnanswered(error) || this.connection?.client !== client;
          throw error;
        };
        const project = await this.ensureProject(client, turn.cwd).catch(failed);
        await this.verifyPin(turn);
        signal.throwIfAborted();
        return this.continueThread(client, turn, project, modelSelection, withNote(note, text)).catch(failed);
      }, "Could not start the turn.");
    } catch (error) {
      this.diagnostics.log(`launch failed: ${messageOf(error)}`);
      if (!unanswered) this.core?.dispatching(threadId, false);
      if (!this.shutdownResult && !unanswered) this.note(() => harness.overSent(threadId, { messageId: turn.messageId }));
      turn.preparing = undefined;
      if (turn.stopRequested || signal.aborted) return turn.finish("stopped");
      if (error instanceof ProtocolError && error.code === "authRequired") return turn.finish("authenticationRequired");
      if (error instanceof ProtocolError && error.code === "limitReached") return turn.finish("limitReached");
      return turn.finish(unanswered ? "crashed" : signal.aborted ? "stopped" : "failed");
    }
    turn.preparing = undefined;
    this.follow(turn);
  }

  /** What T3 has of a task's conversation, which is nothing when it never got a message. */
  protected conversation(threadId: string) {
    return this.call(async (client) => {
      try {
        return await client.call(client.rpc["orchestration.getThreadProjection"]({ threadId: ThreadId.make(threadId), fields: ["runs", "messages", "turnItems", "providerTurns"] }));
      } catch (error) {
        if (isUnknownThread(error, threadId)) return { runs: [], messages: [], turnItems: [], providerTurns: [] };
        throw error;
      }
    }, "Could not read the conversation.");
  }

  protected usage(harness: Harness, threadId: string) {
    const until = Date.now() + COUNT_WAIT_MS;
    return usedBy(
      threadId,
      (id) => this.countedTurns(id, until),
      () => harness.state.children(threadId).map(([id]) => id),
      async () => {
        if (Date.now() >= until) return undefined;
        const read = this.call((client) => client.call(client.rpc["orchestration.getThreadFamily"]({ threadId: ThreadId.make(threadId) })), "Could not check the conversation's helpers.");
        return (await within(read, Math.max(0, until - Date.now())))?.threads;
      },
    );
  }

  /** T3 may count a turn a moment after it said that the turn ended. All threads share the same deadline. */
  private async countedTurns(threadId: string, until: number) {
    while (Date.now() < until) {
      const read = this.call((client) => client.call(client.rpc["orchestration.getThreadProjection"]({ threadId: ThreadId.make(threadId), fields: ["providerTurns", "providerThreads", "subagents"] })), "Could not read what the conversation used.");
      const projection = await within(read, Math.max(0, until - Date.now()));
      if (!projection || !projection.providerTurns.some(({ status }) => status === "pending" || status === "running")) return projection;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return undefined;
  }

  protected async cancelWaiting(threadId: string, runId: RunId) {
    await this.call(
      (client) => client.call(client.rpc["orchestration.dispatchCommand"]({ type: "queued-run.cancel", commandId: CommandId.make(randomUUID()), threadId: ThreadId.make(threadId), runId })),
      "Could not take back a waiting message.",
      // It may have begun meanwhile, which the next look shows.
    ).catch((error) => this.diagnostics.log(`messages: ${messageOf(error)}`));
  }

  protected async threadRead(harness: Harness, params: Record<string, unknown>): Promise<Record<string, unknown>> {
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
      const read = history(server, threadId);
      const opening = task?.interruptedOpening;
      if (!opening) return await page(read, before, limit, hidden);
      return await page(async (cursor) => {
        const part = await read(cursor);
        if (!part || part.older || part.items.some((item) => item.type === "user_message" && item.messageId === opening)) return part;
        const itemId = TurnItemId.make(`turn-item:message:${encodeURIComponent(opening)}`);
        const { item } = await this.call(
          (client) => client.call(client.rpc["orchestration.getTurnItem"]({ threadId: ThreadId.make(threadId), itemId })),
          "Could not read the interrupted request.",
        );
        if (item?.type !== "user_message" || item.threadId !== threadId || item.messageId !== opening || item.id !== itemId) {
          return fail("unavailable", "Could not find the interrupted request.");
        }
        return { ...part, items: [item, ...part.items] };
      }, before, limit, hidden);
    } catch (error) {
      if (error instanceof ProtocolError) throw error;
      this.diagnostics.log(`thread.read: ${messageOf(error)}`);
      return fail("unavailable", "Could not read the conversation.");
    }
  }

  private async verifyPin(turn: Turn) {
    const signal = turn.preparing?.abort.signal;
    signal?.throwIfAborted();
    try {
      await this.harness?.verifyPin(turn.threadId, turn.turnId, turn.messageId);
      const task = this.harness?.task(turn.threadId);
      if (task && this.harness?.needsPin(task, turn.turnId, turn.messageId)) {
        const builders = this.core?.builders(task.commandId);
        if (builders) this.harness.builders(builders.folder, builders.inputs);
      }
    } catch (error) {
      signal?.throwIfAborted();
      this.core?.pinRefused(turn.threadId);
      throw error;
    }
  }

  /** A task may have waited long for its place, so its folder is looked at again right before the engine gets its turn. */
  private checkFolder(turn: Turn) {
    turn.preparing?.abort.signal.throwIfAborted();
    const task = this.harness?.task(turn.threadId);
    if (!task) return;
    try {
      this.harness!.folder(task);
    } catch (error) {
      if (error instanceof ProtocolError && error.extra.reason === "workspaceMissing" && this.harness!.needsPin(task, turn.turnId, turn.messageId)) this.core?.pinRefused(turn.threadId);
      throw error;
    }
  }

  protected async continueThread(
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
    await this.handoff(client, turn, modelSelection.model, () => client.call(
      client.rpc["orchestration.dispatchCommand"]({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(randomUUID()),
        threadId,
        messageId: MessageId.make(turn.messageId),
        text: prompt,
        attachments: this.pictures(threadId, prompt),
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      }),
    ));
  }

  /** Streams the thread into the turn until the turn finishes. */
  protected follow(turn: Turn, same = false) {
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

  protected turnFor(params: Record<string, unknown>) {
    const turnId = optionalString(params.turnId, "turnId");
    const turn = turnId === undefined ? undefined : this.turns.get(turnId);
    if (!turn) return fail("invalid", "Unknown turn.");
    return turn;
  }

  protected async turnAnswer(params: Record<string, unknown>): Promise<Handled> {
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
        async (client) => {
          if (allow || answers) await this.checkPlan(client);
          if (!turn.running || turn.stopRequested || approval.resolved) return fail("stale", "This request ended.");
          return client.call(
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
          );
        },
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

  protected stopTurn(turn: Turn): Promise<boolean> {
    turn.stopRequested = true;
    let stop = this.stops.get(turn.turnId);
    if (!stop) {
      stop = this.endedBy(turn.threadId, this.stopWithStrays(turn)).finally(() => this.stops.delete(turn.turnId));
      this.stops.set(turn.turnId, stop);
    }
    return stop;
  }

  /** Holds a thread's next turn back until this stop, and every one before it, is done. */
  protected endedBy<A>(threadId: string, stop: Promise<A>): Promise<A> {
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
  protected straysOf(threadId: string): string[] {
    return this.strays().filter((stray) => {
      const owner = this.working.ownerOf(stray, (id) => id === threadId || this.activeByThread.has(id) || this.harness?.task(id) !== undefined);
      return owner === undefined || owner === threadId;
    });
  }

  /** Stops a thread's stray runs. True once T3 reports none of them working; stopping one can wake another, so it looks again. */
  protected async stopStrays(threadId: string): Promise<boolean> {
    for (let round = 0; round < STRAY_STOP_ROUNDS && this.straysOf(threadId).length > 0; round++) {
      const client = this.connection?.client;
      if (!client) return true;
      await Promise.all(this.straysOf(threadId).map((stray) => this.stopThread(client, stray, this.working.runOf(stray))));
    }
    return this.straysOf(threadId).length === 0;
  }

  /** Interrupts a stray run, so Codex itself stops, then force-stops its thread. */
  protected async stopThread(client: T3Client, id: string, runId: RunId | undefined) {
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

  protected async threadForget(params: Record<string, unknown>): Promise<Handled> {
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
