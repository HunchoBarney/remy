import { createHash, randomUUID } from "node:crypto";
import { CommandId, MessageId, ThreadId, type OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import { join } from "node:path";
import type { Options } from "./args.ts";
import type { Pull } from "./core/journal.ts";
import { pinStatus, type Host } from "./core/host.ts";
import { CoreRuns, taskName } from "./core/runs.ts";
import { readStep } from "./core/reading.ts";
import type { Diagnostics } from "./diagnostics.ts";
import { Children } from "./harness/children.ts";
import { Harness, type ThreadStatus } from "./harness/harness.ts";
import { effortOf, listModels, type ModelChoice } from "./harness/models.ts";
import type { PullRequest } from "./harness/pulls.ts";
import { defaultLimit } from "./harness/slots.ts";
import { planRefusal } from "./plan.ts";
import { messageTexts, newTurnId, nextQueued, type Queued, type Sent, type Task } from "./harness/state.ts";
import { encodeLine, probeId, type Line } from "./jsonl.ts";
import { optionalString, promptAndMode, said, steerId } from "./params.ts";
import { AllowedRoots } from "./paths.ts";
import {
  MAX_IN_FLIGHT,
  PROTOCOL,
  ProtocolError,
  UPSTREAM,
  fail,
  type Request,
  type TurnMode,
  type TurnOutcome,
} from "./protocol.ts";
import type { T3Client } from "./t3client.ts";
import { messageOf } from "./t3results.ts";
import { findCodex } from "./t3server.ts";
import { TurnEngine, type Handled } from "./turnEngine.ts";
import { type Turn, isTerminalRun } from "./turns.ts";
import { within } from "./within.ts";

export { signInLink } from "./signInLink.ts";

const VERSION = "0.1.0";
const BEGIN_WAIT_MS = 60_000;
/** How long T3 may take to settle a message the agent hadn't read, and to answer at all. */
const UNREAD_WAIT_MS = 10_000;
const UNREAD_ANSWER_MS = 30_000;
/** How long Stop everything waits for a task: one that only had messages waiting, and one that works, whose own Stop takes this long at most. */
const HELD_STOP_MS = 10_000;
const WORK_STOP_MS = 45_000;
const CHILDREN_STOP_CONFIRM_MS = 10_000;

/** The message is kept and may still run: it is no refusal, and asking again later says what became of it. */
const UNSETTLED = "unsettled";
const failUnsettled = (): never => fail("unavailable", "It isn't known yet what became of this message.", { reason: UNSETTLED });
const isUnsettled = (error: unknown) => error instanceof ProtocolError && error.extra.reason === UNSETTLED;

/**
 * The helper: Swift's JSONL protocol on one side, T3's RPC on the other. T3 starts
 * on the first request that needs it and everything exits after an idle spell.
 */
export class Adapter extends TurnEngine {
  private readonly roots: AllowedRoots;
  private readonly write: (line: string) => void;
  private readonly exit: (code: number) => void;
  private greeted = false;
  private inFlight = 0;
  private idleExiting = false;
  private idleTimer: NodeJS.Timeout | undefined;
  protected readonly harness: Harness | undefined;
  protected readonly children: Children | undefined;
  /** The Brain's runs, each a task here. */
  protected readonly core: CoreRuns | undefined;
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
    super(input.options, input.diagnostics, input.signInHoldMs);
    this.roots = new AllowedRoots(input.options.allowedRoots);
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
        shown: join(baseDir, "userdata", "attachments"),
        host: this.hostFor(this.harness),
        send: (text) => this.emit("runner.send", { text, ...(this.link !== undefined && { link: this.link }) }),
      });
      this.plan.attach(this.harness.state);
    }
    this.armIdle();
  }

  // ---- transport

  private reply(id: number, body: { result: Record<string, unknown> } | { error: Record<string, unknown> }) {
    this.write(encodeLine({ id, ...body }));
  }

  protected emit = (event: string, params: Record<string, unknown>) => {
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
        return this.auth.status().then((result) => ({ result }));
      case "auth.connect":
        return this.auth.connect();
      case "auth.disconnect":
        if (this.activeByThread.size) return fail("busy", "Stop the running tasks first.");
        return this.auth.disconnect().then((result) => ({ result }));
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
        if (params.receiptOnly) return fail("stale", "This message has no receipt.", { detail: "Delivery wasn’t confirmed. Check the task before sending anything again." });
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
        const { threadId, branch, base, outcome, sent, carries } = task;
        return {
          ...{ threadId, branch, base, outcome, carries },
          ...pinStatus(task),
          active: this.activeByThread.has(threadId),
          queued: !this.plan.needsSignOut && !this.plan.needsSignIn && nextQueued(task) !== undefined,
          paused: task.turnId === undefined && !!task.queue?.length,
          held: task.turnId === undefined || (!!task.queue?.length && (this.plan.needsSignOut || this.plan.needsSignIn)),
          sent: sent !== undefined,
          agents: (this.children?.active(threadId).length ?? 0) > 0,
          lost: this.children?.lost(threadId) === true,
          why: [...this.turns.values()].findLast((turn) => turn.threadId === threadId)?.why,
        };
      },
      had: (commandId) => harness.had(commandId),
      begin: async ({ text, ...message }, { folder, title, repo, base, pinned, includeUncommitted }, listed) => {
        const [found] = await harness.offered([folder?.split(".")[0]]);
        if (!found) return fail("stale", "That folder isn't in Remy on this computer any more.");
        const { projectId, repository, folder: now } = found;
        if (repo !== undefined && (now.repo ?? listed) !== undefined && now.repo?.toLowerCase() !== repo.toLowerCase()) fail("stale", `This work is for ${repo}, but ${now.name} is ${now.repo ?? "another project"} now.`);
        // The same GitHub repository, cloned again, is the same project.
        if (now.folder !== folder && (pinned || repo === undefined || now.repo?.toLowerCase() !== repo.toLowerCase())) fail("stale", `${now.name} is another project now, so this didn't start.`);
        const started = await this.taskStart(harness, { ...message, prompt: text, title, workspace: { projectId, repository, base, pinned, includeUncommitted } });
        // Swift didn't ask for it, so it hears of the task before anything the task does.
        const task = harness.state.task(String(started.result.threadId));
        if (task) this.emit("thread.started", this.named(harness.listed(task, this.liveStatus, this.childWorks)[0]!));
        return begun(started);
      },
      showWaiting: (threadId) => {
        const task = harness.task(threadId);
        if (task && !nextQueued(task) && task.queue?.length && !this.core?.drives(threadId)) {
          this.waits(harness, threadId, task.queue.map(({ turnId }) => turnId));
          for (const message of this.core?.left(threadId)?.turns.toReversed() ?? []) this.waiting(harness, threadId, message);
        }
      },
      parked: (commandId) => harness.parked(commandId),
      park: (threadId, words, error) => this.parkMessages(harness, threadId, words, error),
      next: async (threadId, { commandId, text, recoveryTurn, ...asked }, review, resumePiece) => {
        await harness.recover();
        return this.ask(threadId, async (task, still) => {
          if (this.activeByThread.has(threadId)) fail("busy", "A turn is already running on this thread.");
          const confirm = () => this.checkWaiting(harness.task(threadId) ?? task, review);
          confirm();
          // Swift shows nothing of a project he removed, so he couldn't see or stop it here.
          if (!this.offered.has(task.projectId)) fail("stale", "This task's project isn't open in Remy on this computer any more.");
          return begun(await this.nextTurn(harness, task, { turnId: recoveryTurn ?? newTurnId(), text, ...said({ commandId }) }, still, { ...asked, run: true, confirm, retry: !!review && !text, resumePiece }));
        });
      },
      steer: (threadId, commandId, text) =>
        this.ask(threadId, async (task, still) => {
          const turn = this.activeByThread.get(threadId);
          if (!turn?.running || turn.stopRequested || (turn.preparing && task.turnId === undefined)) return fail("stale", "This turn is over.");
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
          // A message of his began one while this waited.
          if (this.activeByThread.has(threadId)) return undefined;
          const now = harness.task(threadId);
          if (now?.sent) return fail("unavailable", "Codex hasn't said yet what became of a message.");
          return (now?.queue ?? []).filter(({ turnId }) => !waited.has(turnId));
        });
      },
      retirePin: (threadId, left) => this.note(() => harness.retirePin(threadId, left)),
      take: (threadId, turnIds) => {
        for (const turnId of turnIds) harness.unqueue(threadId, turnId);
        for (const message of this.core?.left(threadId)?.turns.toReversed() ?? []) this.waiting(harness, threadId, message);
      },
      answer: async (params) => (await this.turnAnswer(params)).result.accepted === true,
      stop: async (threadId) => {
        const [{ stopped }] = await Promise.all([this.endedBy(threadId, this.stopWhole(harness, threadId)), harness.checks.stopOn(threadId)]);
        await harness.recover();
        // One that never began leaves nothing behind.
        if (!this.activeByThread.has(threadId)) await harness.abandon(threadId);
        return stopped === true;
      },
      changes: (threadId) => harness.changes(threadId),
      combine: (folder, inputs) => harness.combine(folder, inputs),
      checkout: (threadId) => harness.checkout(threadId),
      diff: (threadId) => harness.wholeDiff(threadId),
      step: (threadId, id) => this.call((client) => readStep(client, threadId, id, (text) => this.diagnostics.hide(text)), "Remy couldn't read that on this computer."),
      hide: (text) => this.diagnostics.hide(text),
      usage: (threadId) => this.usage(harness, threadId),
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

  protected workingChanged() {
    if (this.busy) this.disarmIdle();
    else this.armIdle();
  }

  protected armIdle() {
    if (this.options.idleExitSeconds <= 0 || this.busy || this.shutdownResult || this.idleTimer) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.busy || this.shutdownResult) return;
      this.idleExiting = true;
      this.emit("idle.exit", {});
      void this.endOfInput();
    }, this.options.idleExitSeconds * 1000);
  }

  protected disarmIdle() {
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  // ---- lifecycle requests

  private async hello(params: Record<string, unknown>): Promise<Handled> {
    if (params.protocol !== PROTOCOL) fail("invalid", `Only protocol ${PROTOCOL} is supported.`);
    this.greeted = true;
    const auth = await this.auth.status();
    return { result: { protocol: PROTOCOL, version: VERSION, upstream: UPSTREAM, auth, ...(this.harness ? { features: ["harness"] } : {}) } };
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
        return this.nextTurn(harness, task, { turnId: newTurnId(), text: prompt, ...said(params) }, still, { mode, ...asked, confirm: this.localReview(task) });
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

  private localReview(task: Task) {
    if (this.harness?.uncertain(task)) {
      const detail = "Check what happened to this task and remove its held messages before sending new work.";
      return fail("stale", detail, { reason: "heldQueue", detail });
    }
    if (!task.commandId || !this.core?.thread(task.commandId)) return;
    const confirm = () => this.checkWaiting(this.harness?.task(task.threadId) ?? task);
    confirm();
    return confirm;
  }

  private checkWaiting(task: Task, review?: (firstWaiting: boolean) => string | undefined) {
    const left = this.core?.left(task.threadId);
    const queue = nextQueued(task) && !left ? [] : task.queue ?? [];
    const turns = [...(left?.turns ?? []), ...queue];
    if (!review && !turns.length && !left?.words.length) return;
    const changed = "Messages are waiting. Open this conversation on its Mac to review, retry or discard them.";
    if (review && task.refused?.length) fail("stale", "The checkout changed. Discard the refused messages and retry the task from the plan.", { reason: "heldQueue" });
    const firstWaiting = queue.some((one) => one.turnId === task.firstTurnId || one.from?.includes(task.firstTurnId));
    if (!review || !turns.length || (left && left.words.length !== left.turns.length) ||
        createHash("sha256").update(JSON.stringify(turns.map(({ turnId }) => turnId))).digest("hex") !== review(firstWaiting))
      fail("stale", review ? "The waiting messages changed. Review them again on this Mac." : changed, { reason: "heldQueue", detail: changed });
  }

  /** Starts a task's next turn with this message, ahead of any queue. */
  private async nextTurn(harness: Harness, task: Task, message: Queued & { readonly commandId?: string }, still: () => boolean, asked: ModelChoice & { readonly mode?: TurnMode; readonly run?: boolean; readonly confirm?: (() => void) | undefined; readonly retry?: boolean; readonly resumePiece?: string | undefined } = {}): Promise<Handled> {
    const { threadId } = task;
    const mode = asked.mode ?? task.mode;
    const unmade = harness.unmade(task);
    const plan = unmade && (await harness.stillThere(unmade));
    const waiting = () => asked.run || !this.core?.drives(threadId) ? this.core?.left(threadId) : undefined;
    const pinnedHead = () => harness.task(threadId)?.queue?.find((one) => one.checkPin && one.turnId !== message.turnId);
    const folder = () => {
      try {
        return harness.folder(task);
      } catch (error) {
        if (error instanceof ProtocolError && error.extra.reason === "workspaceMissing" && still() && task.pinned && (message.checkPin || waiting()?.checkPin || pinnedHead())) {
          if (!this.core?.drives(threadId)) this.core?.retireUnread(threadId);
          throw new ProtocolError(error.code, error.message, { ...error.extra, pinRefused: true });
        }
        throw error;
      }
    };
    if (!plan) folder();
    const modelSelection = await this.modelSelection(mode, asked, task);
    const cwd = plan?.path ?? folder();
    if (!still() || !harness.task(threadId)) fail("stale", "This task was stopped.");
    asked.confirm?.();
    const left = waiting();
    const head = pinnedHead();
    const joined = head?.from?.at(-1);
    const queue = harness.task(threadId)?.queue ?? [];
    const at = head ? queue.indexOf(head) : -1;
    const taken = at < 0 ? (asked.retry && !left?.words.length ? queue.slice(0, 1) : []) : [...queue.slice(at), ...queue.slice(0, at)].filter((one) =>
      one.turnId !== message.turnId && (one === head || (joined && one.from?.at(-1) === joined)));
    if (asked.resumePiece !== undefined) {
      const original = taken[0];
      if (!asked.retry || !original || left?.words.length || (original.turnId !== task.firstTurnId && original.from?.[0] !== task.firstTurnId) ||
          (task.pinned ? !original.checkPin || task.baseCommit !== asked.resumePiece : asked.resumePiece !== ""))
        return fail("stale", "The original plan message or checkout changed. Review the plan before starting new work.", { reason: "heldQueue" });
    }
    const words = [...(left?.words ?? []), ...taken.flatMap(messageTexts)].filter((text) => asked.run || text !== message.text);
    if (asked.retry && !words.length) return fail("stale", "Review the waiting messages again on this Mac.", { reason: "heldQueue" });
    let offset = 0;
    const messageEnds = (asked.retry ? words.slice(0, -1) : words).map((text) => (offset += text.length + 2) - 2);
    for (const end of message.messageEnds ?? []) messageEnds.push(offset + end);
    const prompt = (asked.retry ? words : [...words, message.text]).join("\n\n");
    const first = task.pinned && (message.checkPin || left?.checkPin || head);
    const from = taken.length ? [...new Set([...(message.from ?? []), ...taken.flatMap((one) => [...(one.from ?? []), one.turnId])])] : message.from;
    harness.resumed(threadId, { ...(left && { carries: left.run }), turnId: message.turnId, prompt, messageId: message.messageId, from, ...(first && { checkPin: true }), messageEnds, mode, model: modelSelection.model, effort: effortOf(modelSelection) }, message.commandId, taken);
    this.waitNoMore(left);
    for (const { turnId } of taken) this.emit("turn.finished", { turnId, outcome: "stopped" });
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
      const next = task && nextQueued(task);
      if (this.plan.needsSignOut || this.plan.needsSignIn || !task || !next || !still() || this.activeByThread.has(threadId)) return;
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
        if (still() && waits() && planRefusal(error)) harness.state.pauseQueue(task.threadId);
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

  protected connected() {
    if (this.harness && this.queuesResumed) this.resumeQueues(this.harness);
  }

  protected turnEnded(turn: Turn, outcome: TurnOutcome) {
    const { threadId, turnId } = turn;
    if (this.core?.drives(threadId)) {
      this.again.delete(turnId);
      this.core.ended(threadId);
    } else {
      void this.core?.changed(threadId);
      if (this.harness) void this.goOn(this.harness, turn, outcome);
    }
  }

  private resumeQueues(harness: Harness) {
    if (this.plan.refusalVersion) return;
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
      // Nothing of a run goes on before the Brain is heard, and then the run says what becomes of what it left.
      const runs = this.core?.drives(threadId) && !this.activeByThread.has(threadId) && asked.sent?.some((sent) => sent.commandId !== undefined && sent.commandId === commandId);
      if (runs) return failUnsettled();
      const known = await this.alreadyHad(harness, asked, still, commandId);
      if (known) return known;
      // A task stopped before its agent began is gone by then.
      const task = harness.task(threadId) ?? fail("stale", "This task was stopped.");
      const active = this.activeByThread.get(threadId);
      if (active?.running) {
        this.plan.requireCurrent();
        if (active.stopRequested || !still()) return fail("stale", "This turn ended. Send your message again.");
        if (delivery === "steer") return this.steer(harness, active, text, still, commandId);
        const message = { turnId: newTurnId(), text };
        harness.queue(threadId, message, commandId);
        return { result: { turnId: message.turnId, threadId } };
      }
      const message = { turnId: newTurnId(), text, ...said(params) };
      const held = task.queue?.[0];
      const confirm = this.localReview(task);
      if (delivery === "steer" || !held) return this.nextTurn(harness, task, message, still, { confirm });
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

  private parkMessages(harness: Harness, threadId: string, words: readonly { text: string; commandId: string | undefined }[], error: unknown, messageId?: string) {
    if (error instanceof ProtocolError && error.code === "authRequired" && !this.plan.needsSignOut && !this.plan.needsSignIn) {
      this.note(() => this.plan.ended("authenticationRequired"));
      this.auth.blocked();
    }
    const turns = harness.park(threadId, words, messageId);
    this.waits(harness, threadId, turns);
    return { threadId, turnId: turns[0]! };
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
        await this.checkPlan(client);
        this.plan.requireCurrent();
        if (!turn.running || turn.stopRequested || !still()) return fail("stale", "This task was stopped.");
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
            attachments: this.pictures(threadId, text),
            dispatchMode: { type: "steer_active", targetRunId: turn.runId! },
          }),
        );
        const { runs } = await client.call(client.rpc["orchestration.getThreadProjection"]({ threadId: ThreadId.make(threadId), fields: ["runs"] }));
        return runs.some((run) => run.userMessageId === messageId);
      }, "Could not send the message.");
    } catch (error) {
      if (planRefusal(error) && !this.given.has(messageId) && !turn.stopRequested && still()) {
        try {
          return { result: this.parkMessages(harness, threadId, [{ text, commandId }], error, messageId) };
        } catch (failure) {
          if (failure instanceof ProtocolError) throw failure;
          return failUnsettled();
        }
      }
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
        const turnId = this.core?.replayTurn(threadId, harness.state, message) ?? newTurnId();
        const next = { turnId, text: message.text, from: [...(message.from ?? []), message.turnId], ...(id === undefined ? {} : { messageId: id }) };
        return { ...message, ...(read ? {} : { next }) };
      });
      const waits = harness.settle(threadId, answers, hold || this.plan.needsSignOut);
      this.waits(harness, threadId, answers.flatMap(({ next }) => (next ? [next.turnId] : [])));
      for (const { messageId } of sent) this.given.delete(messageId);
      const next = harness.task(threadId)?.queue?.[0];
      if (waits && next) this.again.add(next.turnId);
      return waits ? "waits" : undefined;
    }
    return undefined;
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
      if (commandId !== undefined && harness.had(commandId)) failUnsettled();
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
    if (now?.sent && !this.activeByThread.has(task.threadId) && now.sent.some((one) => harness.opening(now, one))) {
      if (commandId && harness.had(commandId)) failUnsettled();
      return fail("busy", "This task's first message is still being checked.");
    }
    return undefined;
  }

  /** Makes a run T3 began by itself for a message the task's turn. The message stays noted until that turn ends. */
  private takeOver(harness: Harness, threadId: string, message: Sent): () => void {
    const { messageId, commandId } = message;
    const task = harness.task(threadId)!;
    // Otherwise T3 went on to another message of his, and what the lost turn was writing ends there.
    const same = [...this.turns.values()].some((one) => one.messageId === messageId);
    const turn = this.newTurn(threadId, task.path, task.mode, this.core?.replayTurn(threadId, harness.state, message), messageId);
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
    if (this.core?.forget(turnId)) return true;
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
    for (const task of harness.state.tasks) if ((threadId ?? task.threadId) === task.threadId) this.dropLeft(harness, task.threadId);
    const works = (id: string) => this.activeByThread.has(id) || (this.children?.active(id).length ?? 0) > 0;
    const others = threadId === undefined ? harness.state.tasks.filter((task) => (task.queue?.length || task.refused?.length || task.sent || works(task.threadId)) && !this.core?.works(task.threadId)) : [];
    const ended = others.map(async ({ threadId }) => {
      const limit = works(threadId) ? WORK_STOP_MS : HELD_STOP_MS;
      return (await within(this.endedBy(threadId, this.stopWhole(harness, threadId)), limit))?.stopped === true;
    });
    return (await Promise.all([this.core?.stopFirst(threadId) ?? true, ...ended])).every(Boolean);
  }

  /** What a run of the Brain's left in a task goes nowhere any more. */
  private dropLeft(harness: Harness, threadId: string) {
    const left = this.core?.left(threadId);
    if (left) this.note(() => (harness.dropLeft(threadId, left.run), this.waitNoMore(left)));
  }

  private waitNoMore(left: ReturnType<CoreRuns["left"]>) {
    for (const { turnId } of left?.turns ?? []) this.emit("turn.finished", { turnId, outcome: "stopped" });
  }

  private async stopWhole(harness: Harness, threadId: string): Promise<Record<string, unknown>> {
    this.dropLeft(harness, threadId);
    this.stopped.set(threadId, (this.stopped.get(threadId) ?? 0) + 1);
    const turn = this.activeByThread.get(threadId);
    const task = harness.task(threadId);
    const held = [...(task?.refused ?? []), ...(task?.queue ?? [])].filter(({ turnId }) => turnId !== turn?.turnId);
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

  /** A listed task with the Brain's conversation it is in, when the Brain began it. What a run left there waits for the next turn. */
  private readonly named = <A extends { threadId: string; queue?: unknown }>(task: A): A & { core?: string } => {
    const core = "commandId" in task ? this.core?.thread(String(task.commandId)) : undefined;
    if (core === undefined) return task;
    const left = this.core?.left(task.threadId)?.turns ?? [];
    return { ...task, core, ...(left.length > 0 && { queue: [...left, ...((task.queue as typeof left | undefined) ?? [])] }) };
  };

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
        this.core?.forget(turnId);
        const over = await this.stopCarried(harness, threadId, turnId);
        const task = harness.task(threadId);
        // Only a task whose own first message went. One that still waits to begin stays, whatever was taken back behind it.
        if (over && task && !this.activeByThread.has(threadId) && (task.turnId === undefined || harness.queued(threadId, task.turnId) === undefined)) await harness.abandon(threadId);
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

}

/** What he does in a task himself, after which what a run asks him about can be done or another. */
const OWN_MOVES: ReadonlySet<string> = new Set(["turn.message", "changes.commit", "changes.push", "pr.open", "pr.merge"]);

/** Without its checks, which nobody would bring up to date yet. */
const pullOf = ({ url, title, state, headCommit }: Pick<PullRequest, "url" | "title" | "state" | "headCommit">): Pull => ({ url, title, state, head: headCommit });

const refuseChild = (): never =>
  fail("unsupported", "This agent belongs to a task.", { reason: "child", detail: "This agent works for a task. Write to the task or stop it there." });
