import { type AgentInputItem, setTracingDisabled } from "@openai/agents";
import { type NodeResult, REMY_MAC, Turn } from "./agent.ts";
import { type ActivityItem, type AppAction, connectorRemoval } from "./apps.ts";
import type { Ask, Calendar } from "./calendar.ts";
import { Quick } from "./quick.ts";
import { OWNER } from "./homes.ts";
import type { Errand, ErrandLookup } from "./errand.ts";
import { body as agentBody } from "./core/body.ts";
import { Core, type Window as CoreWindow } from "./core/core.ts";
import { stands, stopsLate } from "./core/said.ts";
import type { CoreInbound, CoreOutbound, Runner as CoreRunner, RunnerInbound } from "./core-contract.ts";
import type { RunnerGrant } from "./runner-gate.ts";
import { CallRecord, callThread } from "./phone/record.ts";
import { phoneSetup } from "./phone/routes.ts";
import type { Call as PhoneCall, CallStop, CallStops, Line as PhoneSaid } from "./phone/store.ts";
import { remoteSendEffect, type RemoteFields, type RemoteStep } from "./remote-approval.ts";
import { RemoteUsage } from "./remote-usage.ts";
import type { MailScope } from "./mail-actions.ts";
import type { SpokenLine } from "./app-voice.ts";
import { ModelLine, type Rank } from "./line.ts";
import { type Budget, HOME_PAUSED, keysFetch, refusal } from "./keys.ts";
import { PromptCache } from "./prompt-cache.ts";
import type { PlanUsage, Service } from "./spend.ts";
import { NOTICE_PERCENT, type Plan } from "./plans.ts";
import { itemText, type Memory, mentionsForgotten } from "./memory.ts";
import { SupermemoryMemory } from "./supermemory.ts";
import type { Tasks } from "./tasks.ts";
import type { Asker } from "./tools/work.ts";
import { copied, copyBots } from "./core/old-bots.ts";
import { REMY_AGENT, type Work } from "./core/work.ts";
import { timeZoneOf } from "./location.ts";
import { isRequestId, type TurnFilter, TurnLog, type TurnRow, type TurnSummary } from "./requests.ts";
import { OpenChats } from "./open-chat.ts";
import { RequestReceipts, isReceiptRun, type ReceiptOutcome, type ReceiptView } from "./request-receipts.ts";
import type { BrainTiming } from "./turn-timing.ts";
import { OpenExchanges, type OpenRequest } from "./open-item.ts";
import { type Control, sendMailboxes, type StopAction, type Tier } from "./runs.ts";
import { type Bulk, bulkCalls, REMY_BULK } from "./bulk.ts";
import * as rows from "./did.ts";
import { appTools } from "./app-tools.ts";
import { type Device, deviceOf, KIND, type Kind } from "./devices.ts";
import { type Notification, Push } from "./push.ts";
import { isCleanup } from "./cleanup.ts";
import { type ScreenOps, screensMode, type Session } from "./screens.ts";
import {
  ALONE_MS, CONFIRM_TTL_MS, ERRAND_KEEP_MS, HISTORY_ITEMS, LINE_NODE, MEMORY_PAGE, OUTLOOK_ENROLLED, RATES,
} from "./home/constants.ts";
import {
  attached, connectorTool, everyRunner, localMacReceiptHome, runnerGate, runnerOf, sendPress, unsubscribeMail,
} from "./home/helpers.ts";
import { runAnswer } from "./home/answer.ts";
import { buildScreenOps, handleScreenMessage, handleScreenStop, runScreenSweep, screenReleasing } from "./home/screens-ops.ts";
import type { WindowInputMessage } from "./home/window-shared.ts";
import { createNodeLink, type ActiveNodeLink } from "./home/node-link.ts";
import type { Env } from "./home/env.ts";
import type {
  Attachment, CallEntry, ClarificationPrompt, ClarificationScope, CloudHold, ConfirmAnswer, HomeRPC, Hearing,
  HomeDevice, JoinOffer, PhoneMessage, ReceiptMessage, ReceiptWork, RecipientQuestion, RemoteHold, RequestContext,
  Run, RunBudget, SavedCleanup, ScreenMessage, Seat, SendApproval,
} from "./home/types.ts";
import * as usageOps from "./home/usage.ts";
import { handleWindow } from "./home/window.ts";
import * as approvals from "./home/approvals.ts";
import * as receipts from "./home/receipts.ts";
import * as chat from "./home/chat.ts";
import * as runnerOps from "./home/runner-ops.ts";
import * as callOps from "./home/call-ops.ts";
import { agentHome } from "./home/agent-tools.ts";
import * as deviceOps from "./home/device-ops.ts";
import * as remoteOps from "./home/remote-ops.ts";
import * as alarms from "./home/alarms.ts";
import * as access from "./home/access.ts";
import * as intake from "./home/intake.ts";
import { ConnectedHome } from "./home/connected-home.ts";

setTracingDisabled(true);

export { RunnerGate } from "./runner-gate.ts";
export { limitKey, replyMarks } from "./home/helpers.ts";
export { PhoneLine } from "./home/phone-line.ts";
export { Directory } from "./home/directory.ts";
export { BrainAdmin, BillingSite, default } from "./home/entrypoints.ts";

/**
 * One home: its conversation, its connected devices and its agent runs. A
 * node that runs several at once gets up to its tier's limit side by side,
 * and voice steers them ("stop the desk one", "how's the booking going"); a
 * correction ("no, not that one") replaces the newest. With any other node a
 * new request stops the run in progress.
 */
export class Home extends ConnectedHome implements HomeRPC {
  /** The calls waiting on a node, each with the connection and install it went to: only that install may answer it, from the newer connection an iPhone's call was sent on after it reconnected. */
  calls = new Map<string, CallEntry>();
  remoteHolds = new Map<string, RemoteHold>();
  remoteWrites = new Map<CloudHold, AbortController>();
  readonly localWork = new Set<{ node: string; run?: string; conn?: string; left?: true }>();
  readonly tappedSends = new Set<SendApproval>();
  readonly remoteUsage = new RemoteUsage(this.ctx.storage.sql);
  /** Feed items whose reply is being sent, so a second tap can't send it again. */
  sending = new Set<string>();
  /** Which run each waiting run is waiting for to leave the app it needs, by request id. */
  waits = new Map<string, string>();
  /** The last history append, which the next one waits for. */
  private historyWrites: Promise<void> = Promise.resolve();
  /** The node's key for `pending`, which only its approved step carries back. */
  pendingToken?: string;
  /** The run that stopped to ask `pending`, whose label and colour its approval carries on. */
  pendingRun?: SavedCleanup["run"];
  /** Runs for as long as a card waits. Cloudflare drops an idle home from memory, and the card with it, unless a timer is pending. */
  private cardAwake?: ReturnType<typeof setTimeout>;
  /** Cards he has been told were lost, so pressing one doesn't say it again. */
  readonly lostCards = new Set<string>();
  /** Cards he said yes to: a second press on one did nothing, but what he approved went ahead, so it isn't told as gone. */
  readonly approvedCards = new Set<string>();
  pendingRecipient?: RecipientQuestion;
  readonly clarifications = new WeakMap<WebSocket, ClarificationPrompt>();
  /** Handles already said on a socket: a new question never reuses one, so a late reply can't name it. */
  private readonly clarificationHandles = new WeakMap<WebSocket, Set<string>>();
  readonly openExchanges = new OpenExchanges(this.ctx.storage.sql);
  /** Another question was still waiting on the same install when `pending` was asked, so a bare yes can't tell which it answers. */
  pendingContested = false;
  readonly callSummaries = new callOps.CallSummaries(this.ctx.storage.sql);
  readonly requestReceipts = new RequestReceipts(this.ctx.storage.sql);
  readonly receiptWork = new Map<string, ReceiptWork>();
  private readonly input: intake.Intake = {
    receiptOrder: new Map(),
    errandOrder: new WeakMap(),
    heard: Promise.resolve(),
    endDeviceControl: (ws) => access.endDeviceControl(this, ws),
    botLive: (ws) => alarms.botLive(this, ws),
    withdrawal: (ws, text, ingress) => approvals.withdrawal(this, ws, text, ingress),
  };
  savedCleanup = approvals.restoreCleanup(this);
  readonly openChats = new OpenChats(this.ctx.storage.sql);
  passportAsked?: { node?: string; at: number };
  private readonly scopedPlans = new Map<string, { calendar: Calendar; tasks: Tasks }>();
  readonly botSessions = new WeakMap<WebSocket, object>();
  /** The calendar search each window is waiting for: a newer one stops it. */
  readonly eventSearches = new WeakMap<WebSocket, AbortController>();
  private shared?: Core;
  readonly hearing = new Map<string, Hearing>();
  /** The core's runs whose words are read to him. */
  private readonly aloud = new Set<string>();
  private callRecord?: CallRecord;
  /** Whose work the shared core does, kept so it goes on with no window open: the home, the install its model calls are billed to, and his time zone. */
  private seat?: Seat;
  private coreWakeAt = 0;
  private readonly droppedSockets = new WeakSet<WebSocket>();
  readonly quick = new Quick(this.ctx.storage.sql);
  private readonly turns = new TurnLog(this.ctx.storage.sql);
  readonly promptCache = new PromptCache(this.env);
  /** The screens showing now, by session id (src/screens.ts). */
  readonly screenSessions = new Map<string, Session>();
  /** Screen messages are handled one at a time, so an offer is relayed before the candidates sent after it. */
  screenQueue: Promise<void> = Promise.resolve();
  screenLosing: Promise<void> = Promise.resolve();
  screenSweeping: Promise<boolean> = Promise.resolve(true);
  /** Ended sessions whose credentials are being revoked, which a sweep waits for. */
  readonly screenReleases = new Map<string, Promise<boolean>>();
  /** APNs, for an iPhone whose socket has closed (src/push.ts). */
  private push = new Push(this.env);
  private alone = ALONE_MS;
  /** Replies their install may have missed, by install and request (or a receipt's run), for when it asks after a dropped connection. In memory only: the receipts keep no words. */
  private readonly unheard: receipts.Unheard = new Map();
  /** Each install's newest connection, open or not. In memory only: what a late Stop could reach is too. */
  readonly newest = new Map<string, string>();
  /** The connection last told which run a receipt's request became, while that run may still reply. In memory only. */
  private readonly toldRun = new Map<string, string>();
  private memory?: { home: string; store: Memory };
  /** Supermemory writes still running after their reply, which a wipe waits for before it erases the namespace. */
  private readonly memoryWrites = new Set<Promise<unknown>>();
  /** Errand lookups still running, by task, so opening a task twice at once costs one lookup. */
  errandsLooking = new Map<string, ErrandLookup>();
  /** The paid-service calls this home holds from the Directory for today (`metered`). */
  private allowances: usageOps.Allowances = new Map();
  /** The Directory take in flight for each service, which calls that find the allowance empty wait on together. */
  private refills: usageOps.Refills = new Map();

  /** The home's memory: Supermemory over the SQLite facts when there's a key, the facts alone otherwise. */
  memoryFor(home: string | undefined): Memory {
    if (!this.env.SUPERMEMORY_API_KEY || !home) return this.facts;
    if (this.memory?.home !== home) {
      this.memory = { home, store: new SupermemoryMemory(this.facts, this.env.SUPERMEMORY_API_KEY, home, (work) => this.deferMemory(work), this.metered("supermemory", home)) };
    }
    return this.memory.store;
  }

  private deferMemory(work: Promise<unknown>): void {
    this.memoryWrites.add(work);
    const done = () => { this.memoryWrites.delete(work); };
    work.then(done, done);
    this.ctx.waitUntil(work);
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    receipts.tellCutOff(this, this.unheard);
  }

  fetch(request: Request): Promise<Response> {
    const model = request.url === `${this.env.KEYS_URL}/v1/responses`;
    if (model || request.url === `${this.env.KEYS_URL}/v1/live/phone`) {
      if (!phoneSetup(this.env) || this.wiped || usageOps.hostedState(this.ctx.storage).paused) {
        const denied = refusal("hosted_paused");
        if (model) denied.headers.set(HOME_PAUSED, "1");
        return Promise.resolve(denied);
      }
      const sent = keysFetch(this.env)(request);
      return !model ? sent : sent.then((reply) => {
        if (reply.status !== 403 || !reply.headers.has(HOME_PAUSED)) return reply;
        const upstream = new Response(reply.body, reply);
        upstream.headers.delete(HOME_PAUSED);
        return upstream;
      });
    }
    return access.fetch(this, () => this.phoneSocket(), request);
  }

  /** The phone line's own socket: he's on a call and has typed his PIN. Its model calls go on the brain's install. */
  private async phoneSocket(): Promise<Response> {
    if (!phoneSetup(this.env) || this.wiped) return new Response("Phone off\n", { status: 403 });
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    const timeZone = timeZoneOf(await this.ctx.storage.get<string>("timeZone"));
    server.serializeAttachment({
      device: "line", kind: "line", name: KIND.line.label, line: true, home: OWNER, node: LINE_NODE + crypto.randomUUID(), conn: crypto.randomUUID(), at: Date.now(), screen: false, runs: true, keyed: true,
      timeZone: timeZone ?? "America/Los_Angeles", ...(timeZone ? { locationTimeZone: timeZone } : {}),
    } satisfies Attachment);
    return new Response(null, { status: 101, webSocket: client });
  }

  phoneContext(): Promise<{ talk: { who: "you" | "remy"; text: string }[]; timeZone?: string }> {
    return callOps.phoneContext(this);
  }

  phoneShow(frames: Record<string, unknown>[]): Promise<void> {
    return callOps.phoneShow(this, frames);
  }

  phoneCall(call: PhoneCall, lines?: PhoneSaid[]): Promise<void> {
    const record = () => callOps.phoneCall(this, () => this.callRecord, (entry, id) => this.didCall(entry, id), call, lines);
    return lines ? this.writeHistory(record) : record();
  }

  /** He deleted a call: its thread goes too. False while Remy still works in it. */
  async phoneGone(call: string): Promise<boolean> {
    if (this.wiped || !this.hasCore()) return true;
    this.core();
    return this.callRecord?.gone(call) ?? true;
  }

  /** Who may answer the question a phone call is waiting on: a send by a clear spoken yes, anything else by a tap in the app. */
  async phoneConsent(id: string): Promise<"voice" | "app" | undefined> {
    const card = this.pendingConfirm;
    if (!card || card.id !== id || !this.pendingNode?.startsWith(LINE_NODE)) return undefined;
    if (!this.pendingAction || this.pendingContested || isCleanup(this.pendingAction)) return "app";
    return this.approvalTier(this.pendingAction, card.mac?.tier, this.pending, true) === "spoken" ? "voice" : "app";
  }

  /** None of his devices is connected, so a result would wait unseen. */
  async phoneAway(): Promise<boolean> {
    return !this.ctx.getWebSockets().some((ws) => attached(ws).kind && !attached(ws).line && !(ws.readyState >= 2));
  }

  phoneLine() {
    const lines = this.env.PHONE_LINE;
    return lines && phoneSetup(this.env) ? lines.get(lines.idFromName(OWNER)) : undefined;
  }

  hasPhone(ws: WebSocket): boolean {
    return attached(ws).home === OWNER && this.phoneLine() !== undefined;
  }

  hangUp(ws: WebSocket, which: CallStops): Promise<string> {
    return callOps.hangUp(this, ws, which);
  }

  yetToCall(which: CallStop): string[] {
    return callOps.yetToCall(this, which);
  }

  /** Stops the call `run` placed, and keeps it from placing one. Without `run`, any call that hasn't dialed: his Mac also sends that when it sleeps or quits, which must not cut off a call that is going. */
  dropCalls(run?: string): void {
    if (this.wiped) return;
    const stop = async () => {
      const line = this.phoneLine();
      // The line is the owner's, and another home's run may carry the same id.
      if (line && (await this.ctx.storage.get("homeName") ?? OWNER) === OWNER) await line.stopCalls(run === undefined ? { undialed: true } : { request: run });
    };
    this.ctx.waitUntil(stop().catch(() => console.warn(JSON.stringify({ event: "phone_stop_failed" }))));
  }

  phoneMessage(ws: WebSocket, message: PhoneMessage): Promise<void> {
    return callOps.phoneMessage(this, (entry, id) => this.didCall(entry, id), ws, message);
  }

  /** A call's one row, in the thread that keeps the call. */
  private didCall(entry: rows.Entry, call: string): void {
    this.did({ ...entry, thread: this.shared?.store.get("thread", callThread(call))?.id });
  }

  /** Where `install`'s model calls wait when there isn't room for them all, and who goes first. */
  inLine(install: string | undefined, rank: Rank | (() => Rank)) {
    const key = install ?? this.env.KEYS_TOKEN;
    const line = this.lines.get(key) ?? new ModelLine();
    this.lines.set(key, line);
    return { line, rank, paused: () => this.wiped || usageOps.hostedPaused(this.ctx.storage), month: (percent: number, limit: number) => this.spendingSeen(percent, limit) };
  }

  /** From NOTICE_PERCENT of the owner's monthly cap on, his windows hear it with each call. Home shows it until he has seen it. */
  private spendingSeen(percent: number, limit: number, now = new Date()): void {
    if (percent < NOTICE_PERCENT || this.wiped) return;
    const event = JSON.stringify({ type: "usage.notice", spending: { percent, limit }, resets_at: Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1) });
    for (const ws of this.ctx.getWebSockets()) if (this.reachable(ws)) this.pushToSocket(ws, event);
  }

  budget(home: string | undefined, run?: { waited: () => boolean; progress: RunBudget }): Budget | undefined {
    return usageOps.budget(this, home, run);
  }

  usageChanged(usage: PlanUsage): Promise<void> {
    return usageOps.usageChanged(this, usage);
  }

  plan(home: string | undefined): Promise<Plan | null> {
    return usageOps.plan(this, home);
  }

  live(install: string | undefined): Promise<{ seconds: number; limit: number } | undefined> {
    return usageOps.live(this, install);
  }

  planned(home: string, task: boolean, install: string | undefined): Promise<void> {
    return usageOps.planned(this, home, task, install);
  }

  /** The owner's dashboard reads this home's requests through the Directory's admin routes. */
  turnList(filter: TurnFilter): TurnSummary[] {
    return this.wiped ? [] : this.turns.list(filter);
  }

  turn(id: string): TurnRow | null {
    return this.wiped ? null : this.turns.get(id);
  }

  /** Tells the Directory about a request in the background; nothing it throws, even before its promise, can fail the request. */
  tell(call: (directory: ReturnType<Env["DIRECTORY"]["get"]>) => Promise<unknown>): void {
    this.ctx.waitUntil(Promise.resolve().then(() => call(this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName("directory")))).catch(() => {}));
  }

  /** Keeps one request's row here and counts it in the Directory. */
  recordTurn(home: string | undefined, row: TurnRow, timing?: BrainTiming): void {
    if (this.wiped || !isRequestId(row.id)) return;
    this.turns.add(row);
    this.ctx.waitUntil(this.schedule().catch(() => {}));
    if (home) this.tell((directory) => directory.requestRecorded(home, { ...row, steps: row.steps.length }, timing));
  }

  metered(service: Service, home: string, canDispatch?: (read?: boolean) => boolean, all = false, verifyDispatch?: (signal?: AbortSignal) => Promise<boolean>, approval?: SendApproval): typeof fetch {
    return usageOps.metered(this, this.allowances, this.refills, service, home, canDispatch, all, verifyDispatch, approval);
  }

  allow(kind: keyof typeof RATES): Promise<boolean> {
    return usageOps.allow(this, kind);
  }

  stops(text: unknown): boolean {
    return chat.stops(this, text);
  }

  /** A security notice for every device connected here, in its Activity. */
  async announce(text: string): Promise<void> {
    const item: ActivityItem = { id: `notice:${Date.now()}`, at: Date.now(), app: "remy", text, undoable: false };
    for (const ws of this.ctx.getWebSockets()) if (attached(ws).kind) this.activity(ws, item);
  }

  signOut(): Promise<boolean> {
    this.calendar.cache.clearCalendarEvents();
    return access.signOut(this);
  }

  installSignedOut(node: string): Promise<void> {
    this.calendar.cache.clearCalendarEvents();
    return access.installSignedOut(this, node);
  }

  endWork(node?: string): void {
    return access.endWork(this, this.unheard, node);
  }

  reverify(node: string, retired = false): Promise<void> {
    return access.reverify(this, node, retired);
  }

  /**
   * Its account was removed: signs it out and deletes everything it holds, its Composio accounts and Supermemory
   * namespace first and then all of its storage (conversation, facts, feed, calendar, settings). Throws, with the
   * storage kept, when Composio or Supermemory refuses, so the admin's revoke can be run again.
   */
  async wipe(home: string): Promise<void> {
    const audit = connectorRemoval("admin.account.revoke");
    this.wiped = true;
    // Also with the switches off, or his computers could come back with them.
    await everyRunner(this.env)?.clear(home);
    if (home === OWNER && this.env.PHONE_LINE) await this.env.PHONE_LINE.get(this.env.PHONE_LINE.idFromName(OWNER)).wipe().catch(() => console.warn(JSON.stringify({ event: "phone_wipe_failed" })));
    this.bots.wipe();
    this.shared?.agents?.end();
    this.shared = undefined;
    for (const line of this.lines.values()) line.close();
    this.resumes.clear();
    await this.mailConnectScan.cancel();
    if (!(await this.signOut())) throw new Error("screen credentials not revoked yet");
    for (const run of this.runs.values()) run.turn.abort.abort();
    await (await this.apps(home, false))?.disconnectAll(audit);
    const github = this.gitHubKept(home);
    await github?.disconnect();
    if (github?.nextSweep() !== undefined) throw new Error("GitHub sign-in not revoked yet");
    const whoop = this.whoopKept(home);
    await whoop?.disconnect();
    if (whoop?.nextSweep() !== undefined) throw new Error("WHOOP sign-in not revoked yet");
    if (this.outlookRevocation || this.outlookLinkRequests.size || this.outlookLinks.list().length
        || await this.ctx.storage.get<string>(OUTLOOK_ENROLLED)) await this.disconnectOutlookMail(home, audit);
    this.memory = undefined;
    this.catchups.clear();
    this.errandsLooking.clear();
    while (this.memoryWrites.size) await Promise.allSettled([...this.memoryWrites]);
    if (this.env.SUPERMEMORY_API_KEY) await new SupermemoryMemory(this.facts, this.env.SUPERMEMORY_API_KEY, home, (work) => this.deferMemory(work)).erase();
    this.openChats.close();
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    console.log(JSON.stringify({ event: "home_wiped" }));
  }

  admitted(ws: WebSocket, fresh = false): Promise<boolean> {
    return access.admitted(this, ws, fresh);
  }

  private sweepLinks() {
    return {
      gitHubKept: (home: string | undefined) => this.gitHubKept(home),
      whoopKept: (home: string | undefined) => this.whoopKept(home),
    };
  }

  alarm(): Promise<void> {
    return alarms.alarm(this, this.sweepLinks(), () => this.screenSweep(), () => this.coreSeat());
  }

  botAnswerer(home: string, install: string | undefined, timeZone: string, rank: Rank) {
    return alarms.botAnswerer(this, home, install, timeZone, rank);
  }

  /** Bots held by a connection that is gone, even one whose close the Brain never saw, belong to their Mac's next one. */
  releaseBots() {
    const open = new Set(this.ctx.getWebSockets().map((socket) => attached(socket).conn));
    this.bots.release((conn) => !open.has(conn));
  }

  /** An open Home on any of the home's Macs loads its bots again: the schedule started or queued one while nobody asked, Stop everything ended some, or another Mac (`asked`, which has its own reply) changed them. */
  botsChanged(home: string, revision: number, asked?: WebSocket) {
    const frame = JSON.stringify({ type: "bots.changed", revision });
    for (const socket of this.ctx.getWebSockets()) if (socket !== asked && attached(socket).home === home && attached(socket).bots) this.pushToSocket(socket, frame);
  }

  schedule(): Promise<void> {
    return alarms.schedule(this, this.sweepLinks(), this.turns, (at) => { this.coreWakeAt = at; });
  }

  /** A socket of the one local Mac pair (LOCAL_MAC_RECEIPT_PAIR): held to receipts from upgrade, and taking only hello, Stop and its refused
   *  plain request until its hello's receipt admission completes. */
  localPair(ws: WebSocket): boolean {
    const { node } = attached(ws);
    return node !== undefined && localMacReceiptHome(this.env, node) !== undefined;
  }

  receiptSocket(ws: WebSocket, attachment = attached(ws)): { install: string; generation: number } | null {
    return receipts.receiptSocket(this, ws, attachment);
  }

  clarificationScope(ws: WebSocket): ClarificationScope | null {
    const source = this.receiptSocket(ws);
    const { conn, registered, clarificationReplies } = attached(ws);
    return source && conn && registered === "mac" && clarificationReplies && this.env.CLARIFICATION_REPLIES === "on"
      ? { ...source, conn } : null;
  }

  presentClarification(ws: WebSocket, run: string, question: string, recipient?: RecipientQuestion): boolean {
    return receipts.presentClarification(this, this.clarificationHandles, ws, run, question, recipient);
  }

  retireClarification(ws: WebSocket, prompt: ClarificationPrompt): void {
    if (this.clarifications.get(ws) !== prompt) return;
    this.clarifications.delete(ws);
    if (this.clarificationScope(ws)) ws.send(JSON.stringify({ type: "clarification.retired", id: prompt.id, revision: prompt.revision }));
  }

  receiptLive(run: string): boolean {
    return this.receiptOpen(run) && (this.receiptWork.has(run) || this.runs.has(run) || (this.pendingRun?.id === run && this.cleanupLive()));
  }

  receiptAdmission(ws: WebSocket, attachment?: ReturnType<typeof attached>): Promise<{ install: string; generation: number } | null> {
    return receipts.receiptAdmission(this, ws, attachment);
  }

  receiptOpen(run: string): boolean {
    return !isReceiptRun(run) || (!this.wiped && this.env.REQUEST_RECEIPTS === "on" && this.requestReceipts.openRun(run));
  }

  receiptDispatch(run: string): boolean {
    return !isReceiptRun(run) || (!this.wiped && this.env.REQUEST_RECEIPTS === "on" && this.requestReceipts.dispatch(run));
  }

  receiptDone(run: string, outcome: ReceiptOutcome): void {
    if (isReceiptRun(run) && !this.wiped) this.requestReceipts.complete(run, outcome);
  }

  finishReceiptWork(run: string, work: ReceiptWork): void {
    return receipts.finishReceiptWork(this, this.toldRun, run, work);
  }

  cancelReceipt(run: string): void {
    return receipts.cancelReceipt(this, run);
  }

  replyKept(ws: WebSocket, id: string, reply: Record<string, unknown>, question?: string, answer?: { id: string }): void {
    return receipts.replyKept(this, this.unheard, this.toldRun, ws, id, reply, question, answer);
  }

  missed(ws: WebSocket, node: string, id: string): string[] | undefined {
    return receipts.missed(this, this.unheard, ws, node, id);
  }

  /** Whether the answer to a spoken request is still to come. One canceled before it was handled has its answer. */
  private answersSoon(node: string, request: string): boolean {
    const heard = this.hearing.get(`${node}:${request}`);
    return heard?.run !== undefined && !(heard.waits && heard.abort.signal.aborted);
  }

  /** Stops what a spoken request began, also when its answer has gone or the Brain restarted since. */
  stopSaid(ws: WebSocket, node: string, request: string): void {
    if (!this.wiped && this.speaks(ws) && !this.answersSoon(node, request)) stopsLate(this.core(), node, request);
  }

  /** What became of a spoken request, for an install that may have missed it. */
  async saidReply(ws: WebSocket, node: string, request: string, id: string): Promise<string[] | undefined> {
    if (this.wiped || !this.speaks(ws) || this.answersSoon(node, request)) return;
    const answer = await stands(this.core(), node, request, () => this.wiped);
    if (answer) return [JSON.stringify({ type: "reply", id, ...answer, ms: 0, actions: [] })];
  }

  retell(ws: WebSocket, install: string, request: string, view: ReceiptView): Promise<boolean> {
    return receipts.retell(this, ws, install, request, view);
  }

  receiptMessage(ws: WebSocket, message: ReceiptMessage): Promise<void> {
    return receipts.receiptMessage(this, this.unheard, this.toldRun, ws, message);
  }

  webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
    return intake.webSocketMessage(this, this.input, ws, data);
  }

  /** Resolves once every receipt frame this connection has sent so far is handled, so a pipelined run starts only after a Stop sent behind it. */
  async receiptsHandled(conn: string): Promise<void> {
    for (let tail = this.input.receiptOrder.get(conn); tail; tail = this.input.receiptOrder.get(conn)) await tail;
  }

  /** The shared threads, runs, issues and agents, whose tables are made the first time a client that negotiated them needs them. */
  core(): Core {
    if (this.shared) return this.shared;
    const core = this.shared = new Core(this.ctx.storage.sql, (work) => this.ctx.storage.transactionSync(work), () => this.coreWindows(), {
      online: () => [...this.ctx.getWebSockets().flatMap((ws) => this.reachable(ws) && attached(ws).runner || []), ...Object.keys(runnerOps.gated(this))],
      send: (runner, message) => {
        const connection = runnerOps.gated(this)[runner];
        if (connection) {
          const gate = this.runnerGate;
          if (!gate) return false;
          this.ctx.waitUntil(gate.send(runner, message).catch(() => false).then((sent) => { if (!sent && runnerOps.gated(this)[runner] === connection) this.runnerLeft(runner); }));
          return true;
        }
        const ws = this.runnerSocket(runner);
        return ws !== undefined && this.pushToSocket(ws, JSON.stringify(message));
      },
      placed: (run, workspace) => {
        runnerOps.runnerPlaced(this, run, workspace);
      },
    }, undefined, agentBody(this.agentHome(), this.workBilling), (work) => { if (copied(this.ctx.storage.sql)) this.oldBots(work); });
    core.heard = (changed) => {
      for (const entry of rows.coreChanged(changed, core.store)) this.did(entry);
      for (const change of changed.changes) if (change.kind === "thread" && "gone" in change) this.recorded((record) => record.forgetThread(change.gone));
    };
    core.made = (by, bot, run) => this.did(rows.botMade(by, bot, run, core.store));
    core.listeners.add({ waiting: () => this.tellWaiting() });
    // What came due while it was made was asked before that.
    this.tellWaiting();
    // Also with the phone off, so a call that was going when it was switched off doesn't stay open for good.
    this.callRecord = new CallRecord(core, callOps.recordLine(this), (call, who, unsure) => this.didCall(rows.notCalled(call, who, unsure), call), (work) => this.ctx.waitUntil(work.catch((error) => console.error(JSON.stringify({ event: "phone_record_failed", error: error instanceof Error ? error.name : "error" })))));
    this.ctx.waitUntil(this.callRecord.catchUp((call) => this.didCall(rows.called(call), call.id)).catch(() => console.warn(JSON.stringify({ event: "phone_record_late" }))));
    return core;
  }

  private agentHome() {
    return agentHome(this, {
      aloud: this.aloud,
      eventEdits: this.eventEdits,
      scopedPlans: this.scopedPlans,
      seat: () => this.seat,
      coreSeat: () => this.coreSeat(),
      callRecord: () => this.callRecord,
      coreSockets: () => this.coreSockets(),
      reachable: (ws) => this.reachable(ws),
      wake: (at) => {
        if (this.coreWakeAt > Date.now() && this.coreWakeAt <= at) return;
        this.coreWakeAt = at;
        this.ctx.waitUntil((async () => {
          const set = await this.ctx.storage.getAlarm();
          if (set === null || set > at) await this.ctx.storage.setAlarm(at);
        })());
      },
    });
  }

  /** Brings his bots from before the core into it, or up to date there. The new app asks for that first. */
  private readonly oldBots = (work: Work): void => {
    const mac = this.ctx.getWebSockets().map(attached).find(({ kind, timeZone }) => kind === "mac" && timeZoneOf(timeZone));
    copyBots(work, this.bots.snapshot().bots, this.bots.visits, timeZoneOf(mac?.timeZone) ?? this.seat?.timeZone ?? "America/Los_Angeles");
  };

  takeOldBots(): void {
    this.core().change(this.oldBots);
    this.core().agents!.tick();
  }

  /** `CORE` is `on` for every home, or `owner` for the owner's alone. */
  get coreOn(): boolean {
    const { CORE: on, HOME } = this.env;
    return on === "on" || (on === "owner" && this.ctx.id.equals(HOME.idFromName(OWNER)));
  }

  /** Where computers that only run work for this home get in, if it has the core. */
  get runnerGate() { return this.coreOn ? runnerGate(this.env) : undefined; }

  /** Whether this home has ever used the core. Asking must not make its tables. */
  hasCore(): boolean {
    return this.coreOn && !this.wiped
      && (this.shared !== undefined || this.ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'core_objects'").toArray().length > 0);
  }

  async takeSeat(ws: WebSocket): Promise<void> {
    const { home, install, timeZone } = attached(ws);
    if (!home) return;
    const seat: Seat = { home, install, timeZone: timeZoneOf(timeZone) ?? "America/Los_Angeles" };
    if (this.seat && JSON.stringify(this.seat) === JSON.stringify(seat)) return;
    this.seat = seat;
    await this.ctx.storage.put("coreSeat", seat);
  }

  private async coreSeat(): Promise<Seat> {
    const seat = this.seat ??= await this.ctx.storage.get<Seat>("coreSeat");
    if (!seat) throw new Error("no seat");
    return seat;
  }

  /** Remy itself, asked in Chat or by voice. */
  remy(): Asker {
    return { agent: this.core().store.need("agent", REMY_AGENT) };
  }

  unhear(heard: Hearing): void {
    return intake.unhear(this, heard);
  }

  hears(ws: WebSocket, id: string, text: string, hearing: Hearing, start: Promise<unknown>, live: () => boolean): Promise<void> {
    return intake.hears(this, this.aloud, ws, id, text, hearing, start, live);
  }

  /** Whether this window works with threads and may say what he spoke, so an answer from a thread can reach it. */
  speaks(ws: WebSocket): boolean {
    return attached(ws).appVoice === true && this.usesCore(ws);
  }

  runnerLeft(runner: string): void {
    return runnerOps.runnerLeft(this, runner);
  }

  runnerAdded(runner: string, name: string, kind: CoreRunner["kind"]): Promise<void> {
    return runnerOps.runnerAdded(this, runner, name, kind);
  }

  runnerSays(runner: string, kind: CoreRunner["kind"], message: RunnerInbound): Promise<boolean> {
    return runnerOps.runnerSays(this, runner, kind, message);
  }

  async runnerDropped(runner: string): Promise<void> { this.runnerLeft(runner); }

  /** An install of his is out of his home for good, so nothing more comes of what it was working on. */
  retired(node: string): void {
    if (!this.wiped && this.coreOn) this.core().runners.removed(runnerOf(node));
  }

  runnerGit(runner: string, id: string, refused: boolean): Promise<RunnerGrant> {
    return runnerOps.runnerGit(this, runner, id, refused);
  }

  private runnerSocket(runner: string): WebSocket | undefined {
    return this.ctx.getWebSockets().find((ws) => this.reachable(ws) && attached(ws).runner === runner);
  }

  hostedMac(ws: WebSocket): boolean {
    const { home, install, registered, keyed } = attached(ws);
    return home === OWNER && !!install && registered === "mac" && keyed === true && !this.wiped
      && this.reachable(ws) && this.ctx.getWebSockets().includes(ws);
  }

  private reachable(ws: WebSocket): boolean {
    return !(ws.readyState >= 2) && !this.droppedSockets.has(ws) && !this.revokedScanSockets.has(ws) && !this.prunedPushSockets.has(ws);
  }

  protected coreSockets(): WebSocket[] {
    return this.wiped ? [] : this.ctx.getWebSockets().filter((ws) => attached(ws).core && this.mayApprove(ws) && this.reachable(ws));
  }

  /** Tells the devices that notify him, or just `to`, everything that waits for him. */
  tellWaiting(to?: WebSocket): void {
    const sockets = this.coreSockets().filter((ws) => attached(ws).coreAlerts && (!to || ws === to));
    if (!sockets.length) return;
    const core = this.hasCore() ? this.core() : undefined;
    const alerts = { type: "core.alerts", open: core?.alerts() ?? [] } satisfies CoreOutbound;
    const [plain, reminding] = [alerts, { ...alerts, reminders: core?.reminders() ?? [] } satisfies CoreOutbound].map((message) => JSON.stringify(message));
    for (const ws of sockets) this.pushToSocket(ws, attached(ws).coreReminders ? reminding : plain);
  }

  private *coreWindows(): Iterable<CoreWindow> {
    for (const ws of this.coreSockets()) yield { logs: attached(ws).coreLogs ?? [], send: (message) => this.pushToSocket(ws, JSON.stringify(message)) };
  }

  coreMessage(ws: WebSocket, message: CoreInbound): Promise<void> {
    return intake.coreMessage(this, ws, message);
  }

  /** A task's lookup while it's fresh: kept in storage for ERRAND_KEEP_MS, so a restart doesn't pay for it again. */
  async errandFor(key: string): Promise<Errand | undefined> {
    const found = (await this.ctx.storage.get<Record<string, Errand>>("errands"))?.[key];
    return found && (found.facts.length || found.options.length) && Date.now() - found.checked_at < ERRAND_KEEP_MS ? found : undefined;
  }

  window(ws: WebSocket, message: WindowInputMessage,
    context: Pick<RequestContext, "withdrawal" | "admission" | "botLive"> = {}, inventoryRequest?: { order: number; generation: number }): Promise<void> {
    return handleWindow(this, ws, message, context, inventoryRequest);
  }

  directory() {
    return this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName("directory"));
  }

  deviceList(home: string, gone?: WebSocket): Promise<HomeDevice[]> {
    return deviceOps.deviceList(this, home, gone);
  }

  pushToSocket(ws: WebSocket, frame: string): boolean {
    return deviceOps.pushToSocket(this, ws, frame);
  }

  pushDevices(gone?: WebSocket, except?: WebSocket): Promise<void> {
    return deviceOps.pushDevices(this, gone, except);
  }

  pcJoinKey(ws: WebSocket): string | undefined {
    const { keyed, registeredKey, kind, pcJoinIssuer, install, home } = attached(ws);
    return this.env.PC_SIGN_IN === "on" && pcJoinIssuer && keyed && kind && install && home ? registeredKey : undefined;
  }

  joinAsk(ask: JoinOffer, pcKey?: string): Promise<void> {
    return deviceOps.joinAsk(this, ask, pcKey);
  }

  online(ws: WebSocket, node: string): Promise<void> {
    return deviceOps.online(this, ws, node);
  }

  private reviewUntil(): number {
    return (this.pendingAction && this.calendar.reviews.get(this.pendingAction)?.until) ?? Infinity;
  }

  /** Whether a question asked of this install is still waiting for its yes. */
  waiting(ws: WebSocket): boolean {
    return this.pending !== undefined && this.pendingNode === attached(ws).node && this.pendingConfirm !== undefined
      && Date.now() - this.pendingConfirm.at <= CONFIRM_TTL_MS && Date.now() < this.reviewUntil();
  }

  sendDestinations(action?: AppAction) {
    const mail = unsubscribeMail(action);
    if (mail.length) return { labels: mail.map((target) => target.name), mailbox: mail.map((target) => target.mailto?.to) };
    if (action?.tool === REMY_BULK && this.messageSend(action)) {
      const destinations = [...bulkCalls(action.arguments as unknown as Bulk)].flatMap(({ args, label }) =>
        sendMailboxes(args).map((mailbox) => ({ mailbox, label })));
      return { labels: destinations.map(({ label }) => label), mailbox: destinations.map(({ mailbox }) => mailbox) };
    }
    const mailboxes = action && this.messageSend(action) ? sendMailboxes(action.arguments) : [];
    return { mailbox: mailboxes.length > 1 ? mailboxes : mailboxes[0] ?? action?.arguments.recipient_email };
  }

  stopIdentity(card: NonNullable<Home["pendingConfirm"]>, action = this.pendingAction, requestSubject?: string[]): StopAction {
    return approvals.stopIdentity(this, card, action, requestSubject);
  }

  pendingSend(ws: WebSocket, selected = false): SendApproval | undefined {
    return approvals.pendingSend(this, ws, selected);
  }

  activeSends(node: string, ws: WebSocket, running = this.steeringRuns()) {
    const active = [...this.tappedSends];
    for (const run of running) if (run.approval) active.push(run.approval);
    return active.filter((send) => send.node === node && (!send.requester || send.requester === ws));
  }

  retireQuestion(ws: WebSocket, card: NonNullable<Home["pendingConfirm"]>): boolean {
    return approvals.retireQuestion(this, ws, card);
  }

  cleanupLive(): boolean {
    return this.pendingConfirm !== undefined && Date.now() < Math.min(this.pendingConfirm.at + CONFIRM_TTL_MS, this.reviewUntil());
  }

  private forgetCleanup(): void {
    if (this.savedCleanup) this.ctx.storage.sql.exec("DELETE FROM cleanup_confirm WHERE slot = 1");
    this.savedCleanup = false;
  }

  clearConfirm(continueReceipt = false): void {
    if (!continueReceipt && !this.wiped && this.pendingRun && isReceiptRun(this.pendingRun.id)) this.requestReceipts.stop(this.pendingRun.id);
    if (!continueReceipt && this.pendingRun) this.toldRun.delete(this.pendingRun.id);
    this.forgetCleanup();
    if (this.pendingRun) this.openChats.endCard(this.pendingRun.id);
    this.pending = this.pendingToken = this.pendingAction = this.pendingRun = this.pendingConfirm = undefined;
    this.pendingContested = false;
    this.stayAwake();
  }

  /** Keeps the home in memory until the waiting card is answered or runs out; called whenever that card changes. */
  stayAwake(): void {
    clearTimeout(this.cardAwake);
    this.cardAwake = this.pendingConfirm && setTimeout(() => {}, Math.min(this.pendingConfirm.at + CONFIRM_TTL_MS, this.reviewUntil()) - Date.now());
    // Does nothing on Cloudflare; under Node it lets a test end with a card still up.
    this.cardAwake?.unref();
  }

  trackLocal(node?: string, run?: string, conn?: string) {
    if (!node || (run && isReceiptRun(run))) return;
    const work: { node: string; run?: string; conn?: string; left?: true } = { node, run, conn };
    this.localWork.add(work);
    return { live: () => this.localWork.has(work), left: () => work.left === true, finish: () => this.localWork.delete(work) };
  }

  messageSend(action?: AppAction, tier?: NodeResult["consent_tier"], prompt?: unknown): boolean {
    if (!action) return false;
    if (action.tool !== REMY_MAC) return remoteSendEffect(connectorTool(action));
    const { tool, args } = action.arguments as { tool: string; args: Record<string, unknown> };
    return tool === "messages_send" || tool === "mail_send" || sendPress(tool, args, tier, prompt);
  }

  approvalTier(action: AppAction | undefined, tier?: NodeResult["consent_tier"], question = "", consentTiers = false): "tap" | "trusted" | "spoken" {
    return approvals.approvalTier(this, action, tier, question, consentTiers);
  }

  /** Asks the person before a delete, with the same confirm a run that stops for consent sends. */
  /** Remembers when this question goes up and when the one before it did, before he sees it, for a Mac whose typed yes names no card. */
  noteQuestion(node: string | undefined, { id, at }: { id: string; at: number }): void {
    this.ctx.storage.sql.exec("INSERT INTO questions (node, id, at) VALUES (?, ?, ?) ON CONFLICT (node) DO UPDATE SET previous = questions.at, id = excluded.id, at = excluded.at", node ?? "", id, at);
  }

  /** The waiting card, when no other was up in the last few minutes: his yes could mean that one. Null otherwise. */
  loneQuestion(node: string | undefined): string | null {
    const card = this.pendingConfirm;
    const last = this.ctx.storage.sql.exec("SELECT id, at, previous FROM questions WHERE node = ?", node ?? "").toArray()[0];
    if (!card || this.pendingContested || last?.id !== card.id) return null;
    return last.previous !== null && Number(last.at) - Number(last.previous) <= 2 * CONFIRM_TTL_MS ? null : card.id;
  }

  ask(ws: WebSocket, ask: Omit<Ask, "kind" | "receipt"> & { kind?: "send" | "other"; receipt?: Ask["receipt"] }, before?: NonNullable<Home["pendingConfirm"]>, run?: Home["pendingRun"]): void {
    return approvals.ask(this, ws, ask, before, run);
  }

  activity(ws: WebSocket, item: ActivityItem): void {
    ws.send(JSON.stringify({ type: "activity", item }));
  }

  /** The Memory page: what the home remembers, and whether it learns from conversations. */
  async memoryNow(home: string | undefined, query = "", limit = MEMORY_PAGE): Promise<{ facts: unknown[]; learning: boolean }> {
    const facts = await this.memoryFor(home).list(query, Math.min(Math.max(Math.floor(limit), 1), 500));
    return { facts, learning: (await this.ctx.storage.get<boolean>("learning")) !== false };
  }

  /** What the person forgot from the Memory page leaves the chat too: the turns that mention it and the model's chat about it. */
  async forgetInChat(texts: string[], home: string | undefined, ws?: WebSocket): Promise<void> {
    if (!texts.length) return;
    this.deletions++;
    for (const run of this.runs.values()) run.turn.forgotten.push(...texts);
    await this.forgetTurns(this.transcript.removeMentioning(texts), home, ws);
    const history = await this.history();
    const kept = history.filter((item) => !mentionsForgotten(itemText(item), texts));
    if (kept.length !== history.length) await this.ctx.storage.put("history", kept);
  }

  /** Turns deleted from the chat: what was learned from them goes, and so does the model's chat if they were in it. */
  async forgetTurns(removed: { turns: { id: string; at: number; who: string; text: string }[]; exchanges: string[] }, home: string | undefined, ws?: WebSocket): Promise<void> {
    if (!removed.turns.length) return;
    this.deletions++;
    const gone = new Set(removed.turns.map((turn) => turn.id));
    this.recorded((record) => record.forgetTurns([...gone]));
    for (const [key, resume] of this.resumes) {
      if (!gone.has(resume.turn)) continue;
      this.resumes.delete(key);
      if (resume.offer) this.socketOf(resume.conn)?.send(JSON.stringify({ type: "resume.cleared", offer: resume.offer }));
    }
    this.quick.drop(removed.turns.filter((turn) => turn.who === "you").map((turn) => turn.text));
    if (removed.exchanges.length) this.memoryFor(home).unlearn(removed.exchanges);
    await this.ctx.storage.delete(["history", "historyAt"]);
    ws?.send(JSON.stringify({ type: "history.deleted", turns: removed.turns.map((turn) => turn.id) }));
  }

  async webSocketClose(ws: WebSocket, code?: number, _reason?: string, wasClean?: boolean): Promise<void> {
    if (code !== undefined) console.log(JSON.stringify({ event: "socket_closed", code, clean: wasClean === true }));
    await deviceOps.socketDeparted(this, ws);
  }

  /** Whether screens are on here; SCREENS=staging on a Worker that isn't staging is refused, and logged. */
  screensMode() {
    const mode = screensMode(this.env.SCREENS, this.env.ENVIRONMENT);
    if (mode === "off" && this.env.SCREENS === "staging") console.warn(JSON.stringify({ event: "screens_staging_refused" }));
    return mode;
  }

  /** The connected socket with this connection id. */
  socketOf(conn: string | undefined): WebSocket | undefined {
    return conn ? this.ctx.getWebSockets().find((ws) => attached(ws).conn === conn) : undefined;
  }

  screenOps(ws: WebSocket, me: Device, text: string, turn: Turn, receiptRun: boolean): ScreenOps {
    return buildScreenOps(this, ws, me, text, turn, receiptRun);
  }

  screenReleasing(id: string, turn: string[], minutes?: number): void {
    screenReleasing(this, id, turn, minutes);
  }

  private screenSweep(): Promise<boolean> {
    return runScreenSweep(this);
  }

  async screen(ws: WebSocket, message: ScreenMessage): Promise<void> {
    return handleScreenMessage(this, ws, message);
  }

  screenStop(ws: WebSocket, message: ScreenMessage & { type: "screen.stop" }): void {
    return handleScreenStop(this, ws, message);
  }

  /** The brain closes a socket: what it held ends now, since webSocketClose may never fire for a close the server made. */
  shut(ws: WebSocket, code: number, reason: string): void {
    this.dropped(ws);
    ws.close(code, reason);
  }

  /** The Mac tools typed Chat may run on this app-only connection now. */
  appTools(connection: Partial<Attachment>): string[] {
    return connection.appOnly && this.env.APP_TOOLS !== "off" ? appTools(connection.appTools) : [];
  }

  dropped(ws: WebSocket): void {
    return access.dropped(this, this.droppedSockets, (runner) => this.runnerSocket(runner), ws);
  }

  /** Whether what this connection asked for goes on once it closes: an iPhone's, and an app-only Mac's or PC's. A device Remy controls loses its runs instead, since their steps need the connection that asked. */
  outlives(ws: WebSocket): boolean {
    const { node, registered, appOnly } = attached(ws);
    return node !== undefined && (registered === "ios" || appOnly === true);
  }

  hasSocket(node?: string): boolean {
    return this.ctx.getWebSockets().some((ws) => attached(ws).node === node && !(ws.readyState >= 2));
  }

  countAlone(run: Run): void {
    return access.countAlone(this, this.alone, run);
  }

  reach(ws: WebSocket): WebSocket | undefined {
    return deviceOps.reach(this, ws);
  }

  outliving(ws: WebSocket): WebSocket {
    return deviceOps.outliving(this, ws);
  }

  notify(attachment: Partial<Attachment>, note: Notification): Promise<void> {
    return remoteOps.notify(this, this.push, attachment, note);
  }

  /** The first time an install connects to this home, the devices already here hear it joined; the home's first install is only noted. */
  /**
   * Whether a yes from this socket may run an action the brain carries out itself (a cloud send, a delete). Once
   * DEVICE_KEYS is "approvals" or "required", only a socket that proved its install's registered device key may (V-04).
   */
  mayApprove(ws: WebSocket): boolean {
    const keys = this.env.DEVICE_KEYS;
    return (keys !== "approvals" && keys !== "required") || attached(ws).keyed === true;
  }

  deviceAdded(node: string, kind: Kind | null, name?: string): Promise<void> {
    return deviceOps.deviceAdded(this, node, kind, name);
  }

  joined(ws: WebSocket, node: string, info: NonNullable<ReturnType<typeof deviceOf>>): Promise<void> {
    return deviceOps.joined(this, ws, node, info);
  }

  pushDeviceActivity(item: ActivityItem, except?: WebSocket): void {
    return deviceOps.pushDeviceActivity(this, item, except);
  }

  remoteAnswer(ws: WebSocket, message: ConfirmAnswer, hold: RemoteHold): Promise<void> {
    return remoteOps.remoteAnswer(this, ws, message, hold);
  }

  remoteActivity(step: RemoteStep & RemoteFields, run: string, where: string, now: number): void {
    return remoteOps.remoteActivity(this, this.push, step, run, where, now);
  }

  cancelCloudConfirm(outcome: "no" | "expired" = "no"): void {
    return remoteOps.cancelCloudConfirm(this, outcome);
  }

  remoteCurrent(hold: RemoteHold, ws: WebSocket): boolean {
    return remoteOps.remoteCurrent(this, hold, ws);
  }

  remoteLive(hold: RemoteHold): boolean {
    return remoteOps.remoteLive(this, hold);
  }

  /**
   * The node as one run sees it. Each status carries the request's id and start, and says the run is stuck
   * when no step has finished for STUCK_MS or the same tool has run with the same arguments three times.
   * With `requester`, the link is another device the run acts on: its calls go to that device alone, and its statuses and
   * receipts go to it and to the device that asked.
   */
  link(ws: WebSocket, id: string, started: number, run?: { label: string; slot: number }, requester?: WebSocket): Promise<ActiveNodeLink> {
    return createNodeLink(this, ws, id, started, run, requester);
  }

  devices(): Device[] {
    return deviceOps.devices(this);
  }

  /** Whether run `from` is waiting, itself or through the runs it waits for, for run `to`: if so, `to` waiting for `from` would never end. */
  waitsFor(from: string, to: string): boolean {
    for (let at = this.waits.get(from), hops = 0; at !== undefined && hops <= this.waits.size; at = this.waits.get(at), hops++) {
      if (at === to) return true;
    }
    return false;
  }

  history(): Promise<AgentInputItem[]> {
    return chat.history(this);
  }

  /** The home's tier, which sets how many agents may run at once: the owner's, or its plan's (standard without one). */
  async tier(home: string | undefined): Promise<Tier> {
    if (home === OWNER) return "owner";
    return (await this.plan(home)) ?? "standard";
  }

  replace(run: Run, ws: WebSocket, text?: string) {
    return chat.replace(this, run, ws, text);
  }

  /** Appends to the conversation one write at a time, so runs that finish together keep each other's turns. */
  appendHistory(items: AgentInputItem[], keep: (item: AgentInputItem) => boolean = () => true): Promise<void> {
    return this.writeHistory(async () => {
      await this.ctx.storage.put({ history: [...(await this.history()), ...items].filter(keep).slice(-HISTORY_ITEMS), historyAt: Date.now() });
    });
  }

  private writeHistory(append: () => Promise<void>): Promise<void> {
    const write = this.historyWrites.then(append);
    this.historyWrites = write.catch(() => {});
    return write;
  }

  say(ws: WebSocket, id: string, text: string, via: "voice" | "typed" | undefined, reply: string, modelHistory = true, quiet = false, local?: Record<string, unknown>): Promise<void> {
    return chat.say(this, ws, id, text, via, reply, modelHistory, quiet, local);
  }

  keepSpoken(ws: WebSocket, lines: SpokenLine[]): Promise<void> {
    return chat.keepSpoken(this, ws, lines);
  }

  runStopped(run: string): void {
    return chat.runStopped(this, run);
  }

  /** The runs that have a place. The others wait for one in the order he asked. */
  working(): Run[] {
    return [...this.runs.values()].filter((run) => !run.queued);
  }

  wakeQueued(): void {
    for (const run of this.runs.values()) run.wake?.();
  }

  place(run: Run, limit: number, waiting: (ahead: number) => void): Promise<void> {
    return chat.place(this, run, limit, waiting);
  }

  stopRun(run: Run) {
    return chat.stopRun(this, run);
  }

  steeringRuns(): Run[] {
    return [...this.runs.values()].filter((run) => !run.stopped && (!run.turn.abort.signal.aborted || run.turn.consent !== undefined));
  }

  /** Whether this window works with threads, issues and bots. */
  usesCore(ws: WebSocket): boolean {
    return attached(ws).core === true && this.coreOn && this.mayApprove(ws);
  }

  stopsRest(ws: WebSocket): Promise<string> {
    return chat.stopsRest(this, ws);
  }

  steer(ws: WebSocket, id: string, text: string, via: "voice" | "typed" | undefined, steer: Exclude<Control, { kind: "redirect" }>, prefix = "", stopped?: string): Promise<void> {
    return chat.steer(this, ws, id, text, via, steer, prefix, stopped);
  }

  admitOpen(install: string, id: string, text: string, apps: string[]) {
    return chat.admitOpen(this, install, id, text, apps);
  }

  /** Answers one request; says how it ended, or nothing when a newer request replaced it or it steered the runs going. */
  answer(ws: WebSocket, id: string, text: string, apps: string[], via?: "voice" | "typed", lookingAt?: unknown, aside = "", speechTrusted = false,
    devicePlace?: { place: unknown; timeZone: unknown }, confirmId?: string, work?: ReceiptWork, speechFinal = false,
    task?: string, fresh?: { turn: string; until: number }, mailScope?: MailScope,
    desktopOpen?: { request?: OpenRequest; appOnly?: boolean; item?: { label: string; app: string }; keep?: (turn: string) => void }, ingress?: RequestContext, clarification?: ClarificationPrompt): Promise<{ state: "done" | "confirm" | "error"; deleted: boolean } | undefined> {
    return runAnswer(this, { ws, id, text, apps, via, lookingAt, aside, speechTrusted, devicePlace, confirmId, work, speechFinal, task, fresh, mailScope, desktopOpen, ingress, clarification });
  }
}
