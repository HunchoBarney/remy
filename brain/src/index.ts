import { DurableObject } from "cloudflare:workers";
import { Bots } from "./bots.ts";
import { BotFollowups, type Followup } from "./bot-followups.ts";
import type { ContactWork, KnownName } from "./contacts.ts";
import { type AgentInputItem, setTracingDisabled } from "@openai/agents";
import { type NodeResult, REMY_MAC, Turn } from "./agent.ts";
import {
  type AccountRoute, type ActivityItem, type App, type AppAction, type AppStatus, ConnectionRemovals,
  connectorRemoval, ComposioApps,
} from "./apps.ts";
import { type Ask, Calendar, type GoogleCalendarRoute, Undos } from "./calendar.ts";
import { type Execute, Feed, type FeedItem, type Kept, type ReadCheck, feedFailure } from "./feed.ts";
import { Quick } from "./quick.ts";
import type { EventAsk } from "./event-contract.ts";
import { EventEdits } from "./event-edit.ts";
import { MailJudge } from "./mail-judge.ts";
import { type OpenMail, type RecentMail, RecentMails } from "./recent-mail.ts";
import { MailNews } from "./mail-news.ts";
import { MailTaught } from "./mail-taught.ts";
import { OWNER } from "./homes.ts";
import type { Catchup } from "./catchup.ts";
import type { Errand } from "./errand.ts";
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
import { type Extract, promiseReader } from "./promises.ts";
import { isMailRule, MailActions, type MailScope } from "./mail-actions.ts";
import { MailConnectScan, type MailScanFrame } from "./mail-connect-scan.ts";
import type { SpokenLine } from "./app-voice.ts";
import type { MailRequest } from "./mail-contract.ts";
import { type HisDrafts, type Raw, unseen } from "./mail-read.ts";
import { MailDesk, type Over } from "./mail-desk.ts";
import type { SavedReply } from "./saved-replies.ts";
import { MAIL_RETRY_MS, type MailSource } from "./mail-source.ts";
import { OutlookLinks } from "./outlook-grants.ts";
import { ModelLine, RANK, type Rank } from "./line.ts";
import { type Budget, keysClient } from "./keys.ts";
import { PromptCache } from "./prompt-cache.ts";
import type { PlanUsage, Service } from "./spend.ts";
import { NOTICE_PERCENT, type Plan } from "./plans.ts";
import { itemText, type Memory, mentionsForgotten, SqlMemory } from "./memory.ts";
import { SupermemoryMemory } from "./supermemory.ts";
import { REMY_DELETE_TASK, Tasks } from "./tasks.ts";
import type { Asker } from "./tools/work.ts";
import { copied, copyBots } from "./core/old-bots.ts";
import { REMY_AGENT, type Work } from "./core/work.ts";
import { Transcript } from "./transcript.ts";
import { homePlace, Weather } from "./weather.ts";
import { timeZoneOf } from "./location.ts";
import { isRequestId, type TurnFilter, TurnLog, type TurnRow, type TurnSummary } from "./requests.ts";
import { OpenChats } from "./open-chat.ts";
import { RequestReceipts, isReceiptRun, type ReceiptOutcome, type ReceiptView } from "./request-receipts.ts";
import { GitHubApp, type GitHubStep } from "./github.ts";
import { gitHubStep } from "./github-pages.ts";
import { ACCOUNT as GITHUB_ACCOUNT } from "./github-tools.ts";
import { Whoop, type WhoopStep } from "./whoop.ts";
import { whoopStep } from "./whoop-pages.ts";
import type { BrainTiming } from "./turn-timing.ts";
import { OpenExchanges, type OpenRequest } from "./open-item.ts";
import { type Candidate, type Suggestion, Suggestions } from "./suggest.ts";
import { type Control, sendMailboxes, type StopAction, type Tier } from "./runs.ts";
import { type Bulk, type ScanRead, bulkCalls, REMY_BULK } from "./bulk.ts";
import * as rows from "./did.ts";
import { appTools } from "./app-tools.ts";
import { type Device, deviceOf, KIND, type Kind } from "./devices.ts";
import { type Notification, Push } from "./push.ts";
import { WrittenTo, type InboxScope, isCleanup, type Scan } from "./cleanup.ts";
import type { UndoOffer } from "./tools/inbox.ts";
import { type ScreenOps, screensMode, type Session } from "./screens.ts";
import {
  ALONE_MS, CONFIRM_TTL_MS, ERRAND_KEEP_MS, HISTORY_ITEMS, LINE_NODE, MEMORY_PAGE, OUTLOOK_ENROLLED, RATES,
} from "./home/constants.ts";
import {
  attached, connectorTool, everyRunner, localMacReceiptHome, runnerGate, runnerOf, sendPress, unsubscribeMail,
} from "./home/helpers.ts";
import * as connectionOps from "./home/connections.ts";
import * as suggestionOps from "./home/suggestions.ts";
import * as localOps from "./home/local-actions.ts";
import * as feedOps from "./home/feed-ops.ts";
import { runAnswer } from "./home/answer.ts";
import { buildScreenOps, handleScreenMessage, handleScreenStop, runScreenSweep, screenReleasing } from "./home/screens-ops.ts";
import type { WindowInputMessage } from "./home/window-shared.ts";
import { createNodeLink, type ActiveNodeLink } from "./home/node-link.ts";
import type { Env } from "./home/env.ts";
import type {
  Attachment, CallEntry, ClarificationPrompt, ClarificationScope, CloudHold, ConnectBinding, ConnectCallback,
  ConnectOwner, ConnectResult, ConfirmAnswer, HomeRPC, GoogleConnectSource, Hearing, HomeDevice, InviteShown,
  JoinOffer, Local, PendingConfirm, PhoneMessage, ReceiptMessage, ReceiptWork, RecipientQuestion, RemoteHold,
  RequestContext, Resume, Rsvp, Run, RunBudget, SavedCleanup, ScreenMessage, Seat, SendApproval, SignIn,
} from "./home/types.ts";
import * as usageOps from "./home/usage.ts";
import { handleWindow } from "./home/window.ts";
import * as calendarOps from "./home/calendar-ops.ts";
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
import * as appOps from "./home/app-ops.ts";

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
export class Home extends DurableObject<Env> implements HomeRPC {
  readonly homeCtx = this.ctx;
  readonly homeEnv = this.env;
  /** The calls waiting on a node, each with the connection and install it went to: only that install may answer it, from the newer connection an iPhone's call was sent on after it reconnected. */
  calls = new Map<string, CallEntry>();
  remoteHolds = new Map<string, RemoteHold>();
  remoteWrites = new Map<CloudHold, AbortController>();
  readonly localWork = new Set<{ node: string; run?: string; conn?: string; left?: true }>();
  readonly tappedSends = new Set<SendApproval>();
  readonly remoteUsage = new RemoteUsage(this.ctx.storage.sql);
  /** Feed items whose reply is being sent, so a second tap can't send it again. */
  sending = new Set<string>();
  /** The runs going now, by request id. */
  runs = new Map<string, Run>();
  /** Which run each waiting run is waiting for to leave the app it needs, by request id. */
  waits = new Map<string, string>();
  /** The last history append, which the next one waits for. */
  private historyWrites: Promise<void> = Promise.resolve();
  pending?: string;
  /** The install (token SHA-256) that was asked `pending`: only its own sockets may answer, approve or clear it. */
  pendingNode?: string;
  /** The node's key for `pending`, which only its approved step carries back. */
  pendingToken?: string;
  /** The run that stopped to ask `pending`, whose label and colour its approval carries on. */
  pendingRun?: SavedCleanup["run"];
  pendingAction?: AppAction;
  /** The confirm the Home window shows for `pending`, when it was asked, and the message it went out as, sent again to the install's next socket. */
  pendingConfirm?: PendingConfirm;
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
  readonly requestReceipts = new RequestReceipts(this.ctx.storage.sql);
  readonly receiptWork = new Map<string, ReceiptWork>();
  private readonly input: intake.Intake = {
    receiptOrder: new Map(),
    heard: Promise.resolve(),
    endDeviceControl: (ws) => access.endDeviceControl(this, ws),
    botLive: (ws) => alarms.botLive(this, ws),
    withdrawal: (ws, text, ingress) => approvals.withdrawal(this, ws, text, ingress),
  };
  savedCleanup = approvals.restoreCleanup(this);
  readonly facts = new SqlMemory(this.ctx.storage.sql);
  readonly transcript = new Transcript(this.ctx.storage.sql);
  readonly openChats = new OpenChats(this.ctx.storage.sql);
  readonly feed = new Feed(this.ctx.storage.sql, (work) => this.ctx.waitUntil(work));
  readonly mailJudge = new MailJudge(this.ctx.storage.sql);
  readonly recentMail = new RecentMails(this.ctx.storage.sql, (work) => this.ctx.waitUntil(work), this.feed.whole, (id) => this.env.MAIL_JUDGE === "on" ? this.mailJudge.get(id) : undefined);
  readonly mailNews = new MailNews(this.ctx.storage.sql);
  readonly mailTaught = new MailTaught(this.ctx.storage.sql);
  readonly mail = new MailActions(this.ctx.storage.sql);
  mailDesk?: { home: string; desk: MailDesk };
  updateGeneration = 0;
  gmailUnlinks = 0;
  gmailInventoryRead = 0;
  gmailInventory?: { read: number; keys: Set<string> };
  updateRequestOrder = 0;
  readonly updateInventoryRequests = new WeakMap<WebSocket, number>();
  readonly updateReads = new WeakMap<WebSocket, { generation: number; inventory: string; keys: Set<string> }>();
  readonly outlookLinks = new OutlookLinks(this.ctx.storage.sql, (id) => this.recorded((record) => record.forgetAccount("outlook", id), true));
  readonly outlookLinkRequests = new Set<Promise<unknown>>();
  outlookRevocation?: Promise<void>;
  readonly removals = new ConnectionRemovals(this.ctx.storage.sql);
  removingConnection?: string;
  connectionRevision = 0;
  private gitHubApp?: GitHubApp;
  private whoopLink?: Whoop;
  readonly mailConnectScan = new MailConnectScan(this.ctx.storage);
  passportAsked?: { node?: string; at: number };
  readonly calendar = new Calendar(this.ctx.storage.sql);
  private readonly eventEdits = new EventEdits(this.calendar);
  readonly tasks = new Tasks(this.ctx.storage.sql);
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
  readonly followups = new BotFollowups(this.ctx.storage.sql);
  readonly undos = new Undos(this.ctx.storage.sql);
  /** The connections already removed when he asked for each change a window sent, and whether how it ended is recorded: what fails after that isn't about the change. */
  readonly pressed = new WeakMap<object, { gone: ReadonlySet<string>; ended?: true }>();
  /** What Remy and its bots did, kept for good (src/did.ts). */
  readonly record = new rows.DidLog(this.ctx.storage.sql, {
    kept: () => [...this.outlookLinks.list().map(({ id }) => ({ app: "outlook", id })), ...(this.gitHubApp?.signIn ? [{ app: "github", id: this.gitHubApp.signIn }] : [])],
    undo: (id) => this.undos.way(id, (action, made) => action.tool === REMY_DELETE_TASK ? this.tasks.unchanged(String(action.arguments.id), made) : this.calendar.unchanged(action, made)),
    changed: (items, gone) => {
      const frame = JSON.stringify({ type: "did", items, ...(gone.length ? { gone } : {}) });
      for (const ws of this.ctx.getWebSockets()) if (attached(ws).did) this.pushToSocket(ws, frame);
    },
  });
  readonly bots = new Bots(this.ctx.storage.sql, () => this.hasCore() && copied(this.core().store.sql), (bot, run, cut) => this.did(rows.botRan(bot, run, cut)));
  /** The receipt each delete the window asked about gets once it's approved. */
  readonly receipts = new WeakMap<AppAction, Ask["receipt"]>();
  /** The invite a question about answering one is for. */
  readonly invites = new WeakMap<AppAction, string>();
  readonly prunedPushSockets = new WeakSet<WebSocket>();
  readonly revokedScanSockets = new WeakSet<WebSocket>();
  private readonly droppedSockets = new WeakSet<WebSocket>();
  readonly weather = new Weather(this.ctx.storage);
  readonly quick = new Quick(this.ctx.storage.sql);
  readonly suggestions = new Suggestions(this.ctx.storage.sql);
  private readonly turns = new TurnLog(this.ctx.storage.sql);
  readonly promptCache = new PromptCache(this.env);
  /** Each install's model calls, in line for the places jarvis-keys gives it. */
  readonly lines = new Map<string, ModelLine>();
  /** The screens showing now, by session id (src/screens.ts). */
  readonly screenSessions = new Map<string, Session>();
  /** Screen messages are handled one at a time, so an offer is relayed before the candidates sent after it. */
  screenQueue: Promise<void> = Promise.resolve();
  screenLosing: Promise<void> = Promise.resolve();
  screenSweeping: Promise<boolean> = Promise.resolve(true);
  /** Ended sessions whose credentials are being revoked, which a sweep waits for. */
  readonly screenReleases = new Map<string, Promise<boolean>>();
  /** Set once its storage is being deleted, so a request still ending can't write a row back. */
  wiped = false;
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
  /** Counts the window's deletes, so a run that was answering meanwhile keeps nothing it captured before. */
  deletions = 0;
  /** Opened catch-ups by suggestion id, kept in memory only: they quote Slack messages, which never go to storage. */
  catchups = new Map<string, { at: number; value: Catchup }>();
  /** Errand lookups still running, by task, so opening a task twice at once costs one lookup. */
  errandsLooking = new Map<string, Promise<Errand>>();
  /** The last read of the Gmail inbox, until a bulk change or an undo makes it stale. */
  inboxScan?: { at: number; scope: InboxScope; old: boolean; scan: Scan };
  readonly writtenTo = new WrittenTo(this.ctx.storage.sql);
  readonly writtenToReads = new Map<string, Promise<string[] | undefined>>();
  /** Clutter estimates in flight, one per Gmail account; when its next one is due is kept per account (`cleanupDue:<account>`). */
  readonly cleanupEstimates = new Map<string, Promise<{ total: number; month: number } | undefined>>();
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

  placeForWindow(ws?: WebSocket) {
    const { macPlace, ipPlace } = ws ? attached(ws) : {};
    return homePlace(this.ctx.storage, macPlace, ipPlace);
  }

  /** The Home forecast, pushed without an id when it changes and on a new connection. */
  async forecast(ws: WebSocket, always: boolean) {
    const timeZone = timeZoneOf(attached(ws).timeZone) ?? "America/Los_Angeles";
    const { forecast, fresh } = await this.weather.get(await this.placeForWindow(ws), timeZone);
    if (forecast && (fresh || always)) ws.send(JSON.stringify({ type: "weather", ...forecast }));
    return forecast;
  }

  apps(home: string | undefined, metered = true, canDispatch?: (read?: boolean) => boolean, send?: SendApproval): Promise<ComposioApps | undefined> {
    return appOps.apps(this, home, metered, canDispatch, send);
  }

  /** The owner's GitHub App (src/github.ts), or undefined while its switch is off, so GitHub stays with Composio. */
  gitHub(home: string | undefined): GitHubApp | undefined {
    return this.env.GITHUB_APP === "on" ? this.gitHubKept(home) : undefined;
  }

  /** The same with the switch off too, to end what it gave out while it was on. Without its key it never gave out anything. */
  private gitHubKept(home: string | undefined): GitHubApp | undefined {
    if ((this.env.GITHUB_APP !== "on" && !this.env.GITHUB_APP_KEY) || home !== OWNER || !this.env.BRAIN_URL) return undefined;
    return this.gitHubApp ??= new GitHubApp({
      sql: this.ctx.storage.sql, base: this.env.BRAIN_URL, key: this.env.GITHUB_APP_KEY,
      changed: (status) => this.ctx.waitUntil(appOps.gitHubChanged(this, home, status).catch((error) => console.error(JSON.stringify({ event: "github_push_failed", error: error instanceof Error ? error.name : "error" })))),
      leaving: () => this.recorded((record) => {
        if (!record.connections("github").length) return;
        record.forgetAccount("github");
        record.account(rows.removed("github"));
      }),
      hint: (changes, reviews) => {
        if (reviews) this.feed.invalidate("github");
        for (const change of changes) appOps.pushGitHub(this, { type: "github.changed", ...change });
      },
      defer: (work) => this.ctx.waitUntil(work),
      schedule: () => this.ctx.waitUntil(this.schedule()),
    });
  }

  /** Whether `ws` is the owner's Mac, on a proven device key and still signed in here. */
  gitHubMac(ws: WebSocket): boolean {
    return this.gitHub(attached(ws).home) !== undefined && !attached(ws).appOnly && this.provenMac(ws);
  }

  private provenMac(ws: WebSocket): boolean {
    const { kind, keyed, node } = attached(ws);
    return kind === "mac" && keyed === true && !!node && !this.wiped && !(ws.readyState >= 2)
      && !this.revokedScanSockets.has(ws) && !this.prunedPushSockets.has(ws) && this.ctx.getWebSockets().includes(ws);
  }

  /** A page of the GitHub sign-in, from the Worker. */
  async githubPage(name: string, query: Record<string, string>, cookie?: string): Promise<GitHubStep> {
    const github = this.wiped ? undefined : this.gitHub(OWNER);
    return github ? gitHubStep(github, name, query, cookie) : { say: "GitHub isn't ready yet." };
  }

  /** A webhook from GitHub, from the Worker; its answer is the HTTP status. */
  async githubEvent(headers: { event: string | null; delivery: string | null; signature: string | null }, body: string): Promise<number> {
    return this.wiped ? 404 : await this.gitHub(OWNER)?.event(headers, body) ?? 404;
  }

  /** `node` left this home, so the GitHub tokens it was given stop working. */
  gitHubMacGone(node: string | undefined, home: string | undefined): void {
    const gone = node && this.gitHubKept(home)?.macGone(node);
    if (gone) this.ctx.waitUntil(gone.catch((error) => console.error(JSON.stringify({ event: "github_mac_gone_failed", error: error instanceof Error ? error.name : "error" }))));
  }

  /** The owner's WHOOP (src/whoop.ts), or undefined while its switch is off. */
  whoop(home: string | undefined): Whoop | undefined {
    return this.env.WHOOP === "on" ? this.whoopKept(home) : undefined;
  }

  /** The same with the switch off too, to finish ending a sign-in it made while it was on. */
  private whoopKept(home: string | undefined): Whoop | undefined {
    if ((this.env.WHOOP !== "on" && !this.env.WHOOP_CLIENT_SECRET) || home !== OWNER || !this.env.BRAIN_URL) return undefined;
    return this.whoopLink ??= new Whoop({
      sql: this.ctx.storage.sql, base: this.env.BRAIN_URL, id: this.env.WHOOP_CLIENT_ID, secret: this.env.WHOOP_CLIENT_SECRET,
      changed: (status) => { for (const ws of this.ctx.getWebSockets()) if (this.whoopMac(ws)) this.pushToSocket(ws, JSON.stringify({ type: "whoop", ...status })); },
      schedule: () => this.ctx.waitUntil(this.schedule()),
    });
  }

  whoopMac(ws: WebSocket): boolean {
    return this.whoop(attached(ws).home) !== undefined && this.provenMac(ws);
  }

  /** A page of the WHOOP sign-in, from the Worker. */
  async whoopPage(name: string, query: Record<string, string>, cookie?: string): Promise<WhoopStep> {
    const whoop = this.wiped ? undefined : this.whoop(OWNER);
    return whoop ? whoopStep(whoop, name, query, cookie) : { say: "WHOOP isn't ready yet." };
  }

  /** Repeat sign-ins are settled one at a time, so two of an address never delete each other and a replay waits its turn. */
  repeats: Promise<unknown> = Promise.resolve();

  appsConnected(key: string, app?: string, callback?: ConnectCallback): Promise<ConnectResult> {
    return connectionOps.appsConnected(this, key, app, callback);
  }

  pushApps(home: string | undefined, signin?: SignIn): Promise<void> {
    return connectionOps.pushApps(this, home, signin);
  }

  connectScanCapable(node: Partial<Attachment>): boolean {
    return connectionOps.connectScanCapable(this, node);
  }

  connectSocket(home: string, owner: Pick<ConnectBinding, "node" | "conn" | "started">): WebSocket | undefined {
    return connectionOps.connectSocket(this, home, owner);
  }

  verifyConnectSocket(home: string, owner: Pick<ConnectBinding, "node" | "conn" | "started">): Promise<WebSocket | undefined> {
    return connectionOps.verifyConnectSocket(this, home, owner);
  }

  invalidateGoogleScans(node?: string, conn?: string): Promise<void> {
    return connectionOps.invalidateGoogleScans(this, node, conn);
  }

  ownsConnectScan(source: GoogleConnectSource, owner: ConnectOwner): Promise<boolean> {
    return connectionOps.ownsConnectScan(this, source, owner);
  }

  retiredMailbox(home: string, slug: string, account: string): Promise<void> {
    return connectionOps.retiredMailbox(this, home, slug, account);
  }

  mailDeskFor(home: string | undefined): MailDesk | undefined {
    return connectionOps.mailDeskFor(this, home);
  }

  deskOf(home: string | undefined): MailDesk | undefined {
    return connectionOps.deskOf(this, home);
  }

  homeMailDesk(): Promise<MailDesk | undefined> {
    return connectionOps.homeMailDesk(this);
  }

  mailRequest(ws: WebSocket, message: MailRequest): Promise<void> {
    return connectionOps.mailRequest(this, ws, message);
  }

  connectionRemoved(slug: string, account: string): Promise<void> {
    return connectionOps.connectionRemoved(this, slug, account);
  }

  startGoogleConnectScan(home: string, source: GoogleConnectSource, connectedAt: number,
    owner: ConnectOwner): MailScanFrame {
    return connectionOps.startGoogleConnectScan(this, home, source, connectedAt, owner);
  }

  outlookMailEnabled(): boolean {
    return connectionOps.outlookMailEnabled(this);
  }

  outlookApps(home: string, canDispatch?: () => boolean, key?: string, verifyDispatch?: (signal?: AbortSignal) => Promise<boolean>): Promise<ComposioApps | undefined> {
    return connectionOps.outlookApps(this, home, canDispatch, key, verifyDispatch);
  }

  outlookProjectKeys() {
    return connectionOps.outlookProjectKeys(this);
  }

  outlookReader(home: string, id: string, signal?: AbortSignal, canDispatch?: (read?: boolean) => boolean) {
    return connectionOps.outlookReader(this, home, id, signal, canDispatch);
  }

  outlookSources(home: string | undefined, signal?: AbortSignal, canDispatch?: () => boolean, withSuspended = false): Promise<MailSource[]> {
    return connectionOps.outlookSources(this, home, signal, canDispatch, withSuspended);
  }

  outlookMessageFor(home: string | undefined, scope: MailScope, signal?: AbortSignal, canDispatch?: () => boolean) {
    return connectionOps.outlookMessageFor(this, home, scope, signal, canDispatch);
  }

  outlookAccounts(home?: string, allowed?: () => boolean): Promise<NonNullable<AppStatus["accounts"]>> {
    return connectionOps.outlookAccounts(this, home, allowed);
  }

  withOutlookMailStatus(ws: WebSocket, listed: AppStatus[], accounts: NonNullable<AppStatus["accounts"]>): AppStatus[] {
    return connectionOps.withOutlookMailStatus(this, ws, listed, accounts);
  }

  removeOutlookConnection(home: string, key: string, audit: ReturnType<typeof connectorRemoval>,
    dispatch: (current: () => boolean) => Promise<boolean>, generic: ComposioApps) {
    return connectionOps.removeOutlookConnection(this, home, key, audit, dispatch, generic);
  }

  listConnections(home: string, ws: WebSocket, id: string, apps: ComposioApps, history: boolean, admit?: (listed: AppStatus[]) => void) {
    return connectionOps.listConnections(this, home, ws, id, apps, history, admit);
  }

  pushRemoval(home: string, except: WebSocket, listed: AppStatus[], outlook: NonNullable<AppStatus["accounts"]>, removed: { slug: string; key: string }) {
    return connectionOps.pushRemoval(this, home, except, listed, outlook, removed);
  }

  disconnectOutlookMail(home: string, audit?: ReturnType<typeof connectorRemoval>): Promise<void> {
    return connectionOps.disconnectOutlookMail(this, home, audit);
  }

  startOutlookScan(home: string, connectedAt: number): MailScanFrame {
    return connectionOps.startOutlookScan(this, home, connectedAt);
  }

  armResume(resume: Resume, home: string | undefined): Promise<void> {
    return connectionOps.armResume(this, resume, home);
  }

  offerResumes(listed: AppStatus[]): void {
    return connectionOps.offerResumes(this, listed);
  }

  sweepResumes(): void {
    return connectionOps.sweepResumes(this);
  }

  finishResume(ws: WebSocket, id: string, offer: string, source: unknown): Promise<void> {
    return connectionOps.finishResume(this, ws, id, offer, source);
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    receipts.tellCutOff(this, this.unheard);
  }

  fetch(request: Request): Promise<Response> {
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
    return callOps.phoneCall(this, () => this.callRecord, (entry, id) => this.didCall(entry, id), call, lines);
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

  /** Finds his promises in what he sent, billed like his requests to the connected Mac's install; none while no Mac is connected. */
  promiseReader(home: string | undefined): Extract | undefined {
    const ws = this.ctx.getWebSockets()[0];
    if (!ws) return undefined;
    const { install } = (ws.deserializeAttachment() ?? {}) as Partial<Attachment>;
    return (said) => promiseReader(keysClient(this.env, install, undefined, undefined, this.budget(home), undefined, this.inLine(install, RANK.later)), this.env.MODEL)(said);
  }

  /** Where `install`'s model calls wait when there isn't room for them all, and who goes first. */
  inLine(install: string | undefined, rank: Rank | (() => Rank)) {
    const key = install ?? this.env.KEYS_TOKEN;
    const line = this.lines.get(key) ?? new ModelLine();
    this.lines.set(key, line);
    return { line, rank, month: (percent: number, limit: number) => this.spendingSeen(percent, limit) };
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

  /** Writes to the record of what Remy did. One that can't be written never fails what it is about. `wiping`: also while the home is being removed, since a removal that fails keeps the record. */
  recorded(write: (record: rows.DidLog) => void, wiping = false): void {
    if (this.wiped && !wiping) return;
    try { write(this.record); } catch (error) { console.error(JSON.stringify({ event: "did_failed", error: error instanceof Error ? error.name : "error" })); }
  }

  /** A row that doesn't say where it is from is only taken with what was gone when its work began. */
  did(entry: rows.Entry | undefined): void;
  did(entry: rows.Row | undefined, by: rows.By): void;
  did(entry: rows.Row | undefined, by?: rows.By): void {
    if (entry) this.recorded((record) => record.record({ ...entry, ...by } as rows.Entry));
  }

  /** The connections already removed, for work that begins now. */
  gone(): ReadonlySet<string> {
    let gone: ReadonlySet<string> = new Set();
    this.recorded((record) => { gone = record.gone(); });
    return gone;
  }

  /** The connections an action may reach now. GitHub's App has the same account id at every sign-in, so it goes by the sign-in. */
  reaches({ tool, account }: AppAction): string[] {
    return this.record.reach(account?.id === GITHUB_ACCOUNT ? { tool } : { tool, account });
  }

  /** Where an action's words are from, as it was when it was prepared; empty when that wasn't noted and its account doesn't say. */
  from(action: AppAction): string[] {
    return action.from ?? (action.account && action.account.id !== GITHUB_ACCOUNT ? this.reaches(action) : []);
  }

  /** An app action that ran, unless it was stopped before it was sent. */
  async didAct(id: string, action: AppAction, app: App | undefined, result: { ok: boolean; text: string; data?: unknown; unsure?: boolean }, by: rows.By): Promise<void> {
    if (/^Stopped before/.test(result.text)) return;
    const from = this.from(action);
    const record = () => this.did(rows.acted(id, { ...action, from }, app, result), by);
    if (!from.length && !this.record.connections(undefined, action.tool).length) {
      try { await (await this.apps(await this.ctx.storage.get<string>("homeName")))?.connected(); } catch { return record(); }
    }
    record();
  }

  /** A security notice for every device connected here, in its Activity. */
  async announce(text: string): Promise<void> {
    const item: ActivityItem = { id: `notice:${Date.now()}`, at: Date.now(), app: "remy", text, undoable: false };
    for (const ws of this.ctx.getWebSockets()) if (attached(ws).kind) this.activity(ws, item);
  }

  signOut(): Promise<boolean> {
    return access.signOut(this);
  }

  installSignedOut(node: string): Promise<void> {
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

  scopeSuggestions(found: Candidate[], mail: readonly MailSource[], google?: GoogleCalendarRoute): Promise<string | undefined> {
    return suggestionOps.scopeSuggestions(found, mail, google);
  }

  suggest(): Promise<void> {
    return suggestionOps.suggest(this);
  }

  deliverFresh(fresh: readonly Suggestion[], current: readonly Candidate[], now: number, timeZone: string, sockets: readonly WebSocket[]): Promise<void> {
    return suggestionOps.deliverFresh(this, fresh, current, now, timeZone, sockets);
  }

  mailEnabled(): boolean {
    return suggestionOps.mailEnabled(this);
  }

  mailUpdates(gmail: MailSource[], timeZone: string, partial: string[]) {
    return suggestionOps.mailUpdates(this, gmail, timeZone, partial);
  }

  resetMailUpdates(home: string | undefined) {
    return suggestionOps.resetMailUpdates(this, home);
  }

  updateAudience() {
    return suggestionOps.updateAudience(this);
  }

  pushMailFeed(sockets: WebSocket[], home: string | undefined, timeZone: string, gmail: MailSource[], partial: string[], fresh: boolean, current: (ws: WebSocket) => boolean, gmailCurrent?: () => boolean) {
    return suggestionOps.pushMailFeed(this, sockets, home, timeZone, gmail, partial, fresh, current, gmailCurrent);
  }

  checkMail(home: string | undefined, now: number, timeZone: string, sources: readonly MailSource[],
    options: { localOnly?: boolean; legacyPartial?: boolean; alreadyScanned?: boolean } = {}): Promise<Candidate[]> {
    return suggestionOps.checkMail(this, home, now, timeZone, sources, options);
  }

  refreshingMail?: Promise<void>;
  /** When to come back for emails still to be read whole. */
  mailNext?: number;

  refreshMail(home: string | undefined, timeZone: string, ws: WebSocket, afterSignIn = false, localOnly = false): Promise<void> {
    return suggestionOps.refreshMail(this, home, timeZone, ws, afterSignIn, localOnly);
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
    }, undefined, agentBody(this.agentHome()), (work) => { if (copied(this.ctx.storage.sql)) this.oldBots(work); });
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
    this.ctx.waitUntil(this.callRecord.catchUp().catch(() => console.warn(JSON.stringify({ event: "phone_record_late" }))));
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

  private reachable(ws: WebSocket): boolean {
    return !(ws.readyState >= 2) && !this.droppedSockets.has(ws) && !this.revokedScanSockets.has(ws) && !this.prunedPushSockets.has(ws);
  }

  private coreSockets(): WebSocket[] {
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

  openSuggestions(ws?: WebSocket, order: "inbox" | "briefing" = "inbox") {
    return appOps.openSuggestions(this, ws, order);
  }

  visibleSuggestion(rule: string, mailActions: boolean): boolean {
    return mailActions ? rule !== "gmail.reply" : !isMailRule(rule);
  }

  cloud(home: string | undefined, canDispatch?: () => boolean, signal?: AbortSignal): Promise<{ apps: string[]; run?: Execute }> {
    return calendarOps.cloud(this, home, canDispatch, signal);
  }

  cloudReads(home: string | undefined, checkCalendar = true, canDispatch?: () => boolean, signal?: AbortSignal,
    preferredCalendar?: string, requireSelectedCalendar = false): Promise<{
    apps: string[]; feedApps: string[]; run?: Execute; gmail: MailSource[]; gmailCurrent?: () => boolean; outlook?: MailSource[]; google?: GoogleCalendarRoute; calendarUnavailable?: boolean;
  }> {
    return calendarOps.cloudReads(this, home, checkCalendar, canDispatch, signal, preferredCalendar, requireSelectedCalendar);
  }

  findEvents(home: string | undefined, query: string, timeZone: string, superseded: AbortSignal) {
    return calendarOps.findEvents(this, home, query, timeZone, superseded);
  }

  calendarNow(home: string | undefined, timeZone: string): Promise<Record<string, unknown>> {
    return calendarOps.calendarNow(this, home, timeZone);
  }

  inviteRoute(home: string | undefined, id: string, timeZone: string) {
    return calendarOps.inviteRoute(this, home, id, timeZone);
  }

  acceptShown(ws: WebSocket, home: string | undefined, item: Kept, shown: InviteShown, timeZone: string, live?: () => boolean): Promise<ActivityItem> {
    return calendarOps.acceptShown(this, ws, home, item, shown, timeZone, live);
  }

  answerShown(ws: WebSocket, home: string | undefined, message: Rsvp, timeZone: string, live?: () => boolean): Promise<void> {
    return calendarOps.answerShown(this, () => this.coreSockets(), ws, home, message, timeZone, live);
  }

  eventEdited(ws: WebSocket, home: string | undefined, message: EventAsk, timeZone: string, live?: () => boolean): Promise<void> {
    return calendarOps.eventEdited(this, this.eventEdits, ws, home, message, timeZone, live);
  }

  tasksNow(home: string | undefined, timeZone: string): Promise<Record<string, unknown>> {
    return calendarOps.tasksNow(this, home, timeZone);
  }

  /** A change to his calendar or to-dos that went through; one that was already there added nothing. */
  didWrite(message: { type: string; id: string }, item: ActivityItem): void {
    this.didChange(message, item.existing ? undefined : rows.written(message, item, this.undos.peek(item.id)));
  }

  /** How the change `message` asked for ended. */
  didChange(message: object, entry: rows.Row | undefined): void {
    const pressed = this.pressed.get(message)!;
    pressed.ended = true;
    this.did(entry, { gone: pressed.gone });
  }

  changed(ws: WebSocket, home: string | undefined, timeZone: string, item: ActivityItem | undefined, what: ("calendar" | "tasks")[]): Promise<void> {
    return calendarOps.changed(this, ws, home, timeZone, item, what);
  }

  /** Whether a question asked of this install is still waiting for its yes. */
  waiting(ws: WebSocket): boolean {
    return this.pending !== undefined && this.pendingNode === attached(ws).node && this.pendingConfirm !== undefined && Date.now() - this.pendingConfirm.at <= CONFIRM_TTL_MS;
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
    return this.pendingConfirm !== undefined && Date.now() < this.pendingConfirm.at + CONFIRM_TTL_MS;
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
    this.cardAwake = this.pendingConfirm && setTimeout(() => {}, this.pendingConfirm.at + CONFIRM_TTL_MS - Date.now());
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

  /** Mail he hasn't been told of in a conversation he answers from Chat. Whoever tells him notes it as read, so it doesn't hold his next reply. */
  unseenInChat(run: Parameters<typeof unseen>[0], thread: string, drafts: HisDrafts, asked = Date.now(), seen?: string[], signal?: AbortSignal) {
    return unseen(run, thread, seen, signal, { after: "you were asked", at: Math.min(asked, this.feed.newestInChat(thread) ?? asked), asked }, drafts);
  }

  heldReply(apps: ComposioApps, action: AppAction, signal?: AbortSignal): Promise<{ text: string; question: string; app: string; newer: Raw[] } | undefined> {
    return appOps.heldReply(this, apps, action, signal);
  }

  ask(ws: WebSocket, ask: Omit<Ask, "kind" | "receipt"> & { kind?: "send" | "other"; receipt?: Ask["receipt"] }, before?: NonNullable<Home["pendingConfirm"]>, run?: Home["pendingRun"]): void {
    return approvals.ask(this, ws, ask, before, run);
  }

  local(action: AppAction, context: Local = {}): Promise<{ ok: boolean; text: string; unsure?: boolean }> | undefined {
    return localOps.local(this, action, context);
  }

  forgetAll(memory: Memory, home: string | undefined, ws?: WebSocket): Promise<number> {
    return localOps.forgetAll(this, memory, home, ws);
  }

  receipted(action: AppAction): boolean {
    return localOps.receipted(this, action);
  }

  readInbox(home: string | undefined, progress: (step: string) => void, signal: AbortSignal, scope: InboxScope, recorded?: ComposioApps, old = false): Promise<Scan | undefined> {
    return localOps.readInbox(this, home, progress, signal, scope, recorded, old);
  }

  writtenToFor(account: string, run: ScanRead, fresh: number): Promise<string[] | undefined> {
    return localOps.writtenToFor(this, account, run, fresh);
  }

  bulk(action: AppAction, context: Local): Promise<{ ok: boolean; text: string; unsure?: boolean }> {
    return localOps.bulk(this, action, context);
  }

  undoOffer(home: string | undefined, app?: string): Promise<UndoOffer> {
    return localOps.undoOffer(this, home, app);
  }

  approved(ws: WebSocket, home: string | undefined, timeZone: string, actions: string[], asked?: AppAction): Promise<void> {
    return localOps.approved(this, ws, home, timeZone, actions, asked);
  }

  /** He asked for another try at mail that couldn't be checked: every open window hears if it works now. */
  mailChecked(home: string | undefined): void {
    this.ctx.waitUntil(this.lookForMail(home).catch((error) => console.warn(JSON.stringify({ event: "mail_news_failed", ...feedFailure(error) }))));
  }

  /** Remy changed his Gmail: every open window gets its list again. */
  mailChanged(home: string | undefined): void {
    this.ctx.waitUntil(this.lookForMail(home, true).catch((error) => console.warn(JSON.stringify({ event: "mail_news_failed", ...feedFailure(error) }))));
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

  /** Items whose drafts are being written, so a feed.get and a feed.draft never pay twice for one, and the rank of the call that writes each. */
  readonly drafting = new Map<string, { rank: Rank }>();
  /** Requests waiting on an app's sign-in, by connection and app; memory only, so they never outlive this object. */
  readonly resumes = new Map<string, Resume>();

  withMailReply(item: FeedItem, judged: boolean | null = this.recentMail.expects(item.id)): FeedItem {
    return feedOps.withMailReply(this, item, judged);
  }

  answerable(id: string): Kept | undefined {
    return feedOps.answerable(this, id);
  }

  readonly lateFeeds = new WeakSet<WebSocket>();
  readonly mailWaits = MAIL_RETRY_MS;

  lateFeed<T extends { reading?: string[] }>(ws: WebSocket, push: () => Promise<T>): Promise<T | undefined> {
    return feedOps.lateFeed(this, ws, push);
  }

  lookForMail(home: string | undefined, sent = false): Promise<void> {
    return feedOps.lookForMail(this, home, sent);
  }

  mailReplied(home: string | undefined, item: Kept, desk: MailDesk | undefined, text: string, used?: SavedReply, key?: string): Promise<void> {
    return feedOps.mailReplied(this, home, item, desk, text, used, key);
  }

  tellReplied(home: string | undefined, account: string, thread: string, its: Over): void {
    return feedOps.tellReplied(this, home, account, thread, its);
  }

  mailSentBy(home: string | undefined, action: AppAction): Promise<void> {
    return feedOps.mailSentBy(this, home, action);
  }

  refeed(home: string | undefined, at: number): Promise<void> {
    return feedOps.refeed(this, home, at);
  }

  mailboxCheck(home: string | undefined): (active: AccountRoute[]) => Promise<void> {
    return feedOps.mailboxCheck(this, home);
  }

  retireMailboxes(home: string | undefined, app: "gmail" | "outlook", kept: ReadonlySet<string>, known: ReadonlySet<string> = new Set()): void {
    return feedOps.retireMailboxes(this, home, app, kept, known);
  }

  scopedMail<T extends Kept>(item: T): T {
    return feedOps.scopedMail(this, item);
  }

  inviteAnswered(home: string | undefined, answered: string | string[], hideMs?: number): Promise<void> {
    return feedOps.inviteAnswered(this, home, answered, hideMs);
  }

  feedChanged(home: string | undefined): Promise<void> {
    return feedOps.feedChanged(this, home);
  }

  judgeOpen(ws: WebSocket, open: OpenMail[], push: () => Promise<unknown>): void {
    return feedOps.judgeOpen(this, ws, open, push);
  }

  withSaved<T extends { items?: unknown[]; mail?: RecentMail[] }>(feed: T): T {
    return feedOps.withSaved(this, feed);
  }

  draftFeed(ws: WebSocket, items: Kept[], rank: Rank, explicit = false): Promise<number> {
    return feedOps.draftFeed(this, ws, items, rank, explicit);
  }

  feedNow(home: string | undefined, timeZone: string, kinds?: string[], reportFailure = false, mailActions = false, retry = false, bots = false, includeContacts = false, digest = false): Promise<{ items: unknown[]; mail?: RecentMail[]; mail_more?: true; open?: OpenMail[]; at: number; partial?: string[]; reading?: string[]; checks?: ReadCheck[]; updates?: string[]; updates_discarded?: true; gmailCurrent?: () => boolean; contacts?: ContactWork[]; names?: KnownName[]; waitingOn?: Followup[]; botRevision?: number }> {
    return feedOps.feedNow(this, home, timeZone, kinds, reportFailure, mailActions, retry, bots, includeContacts, digest);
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
    const write = this.historyWrites.then(async () => {
      await this.ctx.storage.put({ history: [...(await this.history()), ...items].filter(keep).slice(-HISTORY_ITEMS), historyAt: Date.now() });
    });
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
