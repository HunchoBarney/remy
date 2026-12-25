import { DurableObject } from "cloudflare:workers";
import type { Bot } from "./bot-contract.ts";
import { botAnswer, botInput, Bots, type BotUsage } from "./bots.ts";
import { BotFollowups, type Followup } from "./bot-followups.ts";
import type { ContactWork, KnownName } from "./contacts.ts";
import type OpenAI from "openai";
import { type AgentInputItem, assistant, setTracingDisabled, system, type Tool, user } from "@openai/agents";
import { type NodeResult, REMY_MAC, Turn } from "./agent.ts";
import {
  type AccountRoute, type ActivityItem, type App, type AppAction, type AppStatus, appRead, connectionKey,
  ConnectionRemovals, connectorRemoval, ComposioApps, ComposioError, question, receipt, settle,
} from "./apps.ts";
import { ACCEPT_MS, type Ask, Calendar, type GoogleCalendarRoute, InviteMoved, localDay, nextDay, Refusal, startOfDay, Undos } from "./calendar.ts";
import { type Execute, Feed, type FeedItem, type Kept, mailMessage, type ReadCheck, feedFailure } from "./feed.ts";
import { Quick } from "./quick.ts";
import { answerInvite, invitePress } from "./invites.ts";
import type { EventAsk } from "./event-contract.ts";
import { EventEdits, eventPress, eventWrite, onGoogle, Unconfirmed } from "./event-edit.ts";
import { MailJudge } from "./mail-judge.ts";
import { type OpenMail, type RecentMail, RecentMails } from "./recent-mail.ts";
import { MailNews } from "./mail-news.ts";
import { MailTaught } from "./mail-taught.ts";
import { ACCOUNT, OWNER, sha256 } from "./homes.ts";
import { untrusted } from "./untrusted.ts";
import type { Catchup } from "./catchup.ts";
import type { Errand } from "./errand.ts";
import { sum } from "./core/agents.ts";
import { body as agentBody, type Home as AgentHome, usageOf } from "./core/body.ts";
import { Core, type Window as CoreWindow } from "./core/core.ts";
import { GrantedApps, may, usesApps } from "./core/grants.ts";
import { type Aim, drops, type Heard, said, stands, stopsLate, stopsOnce, takes, watches } from "./core/said.ts";
import { isActive } from "./core/work.ts";
import type {
  Agent as CoreAgent, CoreCommand, CoreInbound, CoreOutbound, Runner as CoreRunner, RunnerInbound, Run as CoreRun,
} from "./core-contract.ts";
import { GATED, type RunnerGrant, type RunnerRefusal } from "./runner-gate.ts";
import { CallRecord, callThread, type RecordLine } from "./phone/record.ts";
import { phoneSetup } from "./phone/routes.ts";
import { type Call as PhoneCall, type CallStop, type CallStops, type Left, type Line as PhoneSaid, ASKED_MS } from "./phone/store.ts";
import { pays, remoteSendEffect, remoteSpoken, remoteYesHome, tapEffect, type RemoteFields, type RemoteStep } from "./remote-approval.ts";
import { RemoteUsage } from "./remote-usage.ts";
import { billingAccounts } from "./billing.ts";
import { PC_JOIN_ID } from "./pc-joins.ts";
import { type Extract, promiseReader } from "./promises.ts";
import { isMailRule, MailActions, type MailScope } from "./mail-actions.ts";
import { MailConnectScan, type MailScanFrame } from "./mail-connect-scan.ts";
import { appVoiceRequest, type SpokenLine, VOICE_NOTE } from "./app-voice.ts";
import type { MailOut, MailRequest } from "./mail-contract.ts";
import { addresses, gmailId, mailWords, type Raw, unseen } from "./mail-read.ts";
import { MailDesk, type Over } from "./mail-desk.ts";
import type { SavedReply } from "./saved-replies.ts";
import { MAIL_RETRY_MS, type MailSource } from "./mail-source.ts";
import { OutlookLinks } from "./outlook-grants.ts";
import { passportInput, passportNumberInput } from "./mail-research.ts";
import { ModelLine, RANK, type Rank } from "./line.ts";
import { type Budget, keysClient, keysFetch, limitReply } from "./keys.ts";
import { PromptCache } from "./prompt-cache.ts";
import { type CallRefusal, INGEST_CENTS_PER_CHAR, type PlanUsage, type Service } from "./spend.ts";
import { isPlan, LIGHT_MODEL, NOTICE_PERCENT, type Plan, TASK_STEPS } from "./plans.ts";
import { itemText, type Memory, mentionsForgotten, SqlMemory } from "./memory.ts";
import { SupermemoryMemory } from "./supermemory.ts";
import { hisWords, namesStore, shortlist, shortlistTool } from "./shortlist.ts";
import { REMY_DELETE_TASK, Tasks } from "./tasks.ts";
import { appsTool } from "./tools/apps.ts";
import { askHimTool } from "./tools/ask-him.ts";
import { asksForResult, calledAs, callTools, leadsToCall } from "./tools/calls.ts";
import { answersMail, gmailTool, MAIL_SEND, type MailGiven, sendApproved } from "./tools/gmail.ts";
import { forgetTool, memoryTools, REMY_FORGET } from "./tools/memory.ts";
import { actOnCore, type Asker, REMY_CORE, remindTools, workTools } from "./tools/work.ts";
import { draftTool, planGuide } from "./tools/plan.ts";
import { copied, copyBots, ranHere } from "./core/old-bots.ts";
import { REMY_AGENT, type Work } from "./core/work.ts";
import { type EventEdit, REMY_EVENT } from "./tools/events.ts";
import { type Plans, planReads, planTools } from "./tools/plans.ts";
import { Transcript } from "./transcript.ts";
import { homePlace, Weather } from "./weather.ts";
import { checkedPlace, timeZoneOf } from "./location.ts";
import { isRequestId, type TurnFilter, TurnLog, type TurnRow, type TurnSummary } from "./requests.ts";
import { cutOffReply, OpenChats } from "./open-chat.ts";
import { RequestReceipts, isReceiptRun, validReceiptID, type ReceiptOutcome, type ReceiptView } from "./request-receipts.ts";
import { GitHubApp, type GitHubStatus, type GitHubStep } from "./github.ts";
import { gitHubStep } from "./github-pages.ts";
import { ACCOUNT as GITHUB_ACCOUNT, type GitHubGuard, withGitHub } from "./github-tools.ts";
import { Whoop, type WhoopStep } from "./whoop.ts";
import { whoopStep } from "./whoop-pages.ts";
import type { BrainTiming } from "./turn-timing.ts";
import { appCorrection, OpenExchanges, openRequest, type OpenRequest } from "./open-item.ts";
import { CALENDAR_CONNECT_RULE, type Candidate, nextCheck, type Suggestion, Suggestions } from "./suggest.ts";
import {
  callStop, type Control, control, declines, draftAddressees, editIdentity, freeSlot, intendedGroup, listed, midStep,
  namesCurrentChat, pendingReply, runLimit, sendMailboxes, sendRoles, steeringTask, type StopAction, stopAction,
  stopRecipient, stopsEverything, stopsThis, stopTargets, type Tier,
} from "./runs.ts";
import { type Bulk, type BulkStep, builtUndo, type ScanRead, bulkArguments, bulkCalls, REMY_BULK, REMY_UNDO, WithdrawnRecipient } from "./bulk.ts";
import * as rows from "./did.ts";
import { appTools } from "./app-tools.ts";
import { type Device, deviceOf, KIND, type Kind, prefixed } from "./devices.ts";
import { type Notification, Push, type Registration, remotePush } from "./push.ts";
import { WrittenTo, type InboxScope, isCleanup, REMY_UNSUBSCRIBE, type Scan } from "./cleanup.ts";
import type { UndoOffer } from "./tools/inbox.ts";
import { type ScreenOps, REVOKE_RETRY_MS, screensMode, type Session } from "./screens.ts";

import {
  ACCOUNT_SESSION, AGENT_CALL_MS, ALONE_MS, APP_ONLY, ASKING_MS, BILLING, BOT_RETRY_MS, CALENDAR_CHECK_MS,
  CALENDAR_DAYS, CALENDAR_SEARCH_MS, CALL_BLOCK, CALLS_REFUSED, CHECK_TIMEOUT_MS, CHECKS_IDLE_MS, CLOUD_TARGET,
  CONFIRM_TTL_MS, CONVERSATION_MS, ERRAND_KEEP_MS, HISTORY_ITEMS, HISTORY_TTL_MS, HOME, KEYED, KEYED_ALWAYS,
  LEGACY_COPIED_ADDRESS, LEGACY_PROTECTED_WORDING, LEGACY_TAP_LEAD, LEGACY_TAP_TOOLS, LINE, LINE_NODE, LIVE_MS,
  MEMORY_PAGE, NODES_SEEN, OPEN_WINDOW, OUTLOOK_ENROLLED, PASSPORT_WITHHELD, PLACE, PROVEN, PUSH_RATES, RATES,
  RECEIPT_FRAMES, RECHECK_MS, REGISTERED_KEY, RESUME_MS, RUNNER_PLACES, RUNNERS_CONNECTED, SCREEN_TURN, STALE_ASK_MS,
  UNCONFIRMED_HIDE_MS, UNHEARD_REPLIES,
} from "./home/constants.ts";
import {
  answerWrite, attached, checkRecipients, connectorTool, everyRunner, installStatus, isUndo, joinMessage,
  localMacReceiptHome, mailEnvelope, mine, named, pauseDispatch, pushKey, readsOnly, remoteYesSource, runnerGate,
  runnerOf, sameKeys, sendPress, toolsKey, unsubscribeMail,
} from "./home/helpers.ts";
import * as connectionOps from "./home/connections.ts";
import * as suggestionOps from "./home/suggestions.ts";
import * as localOps from "./home/local-actions.ts";
import * as feedOps from "./home/feed-ops.ts";
import { runAnswer } from "./home/answer.ts";
import {
  buildScreenOps, endScreenSession, handleScreenMessage, handleScreenStop, runScreenLost, runScreenSweep,
  screenReleasing,
} from "./home/screens-ops.ts";
import { handleInboundMessage } from "./home/ingress.ts";
import { handleAppsWindow } from "./home/window-apps.ts";
import { handleCalendarWindow } from "./home/window-calendar.ts";
import { handleCoreWindow } from "./home/window-core.ts";
import { handleDevicesWindow } from "./home/window-devices.ts";
import { handleMailWindow } from "./home/window-mail.ts";
import { handleMemoryWindow } from "./home/window-memory.ts";
import type { WindowContext, WindowInputMessage } from "./home/window-shared.ts";
import { createNodeLink, type ActiveNodeLink } from "./home/node-link.ts";
import type { Env } from "./home/env.ts";
import type {
  Attachment, CallEntry, ClarificationPrompt, ClarificationScope, CloudHold, ConnectBinding, ConnectCallback,
  ConnectOwner, ConnectResult, ConfirmAnswer, HomeRPC, GoogleConnectSource, Hearing, HomeDevice, Inbound,
  InviteShown, JoinOffer, Local, PendingConfirm, PhoneMessage, ProposalCheck, ReceiptMessage, ReceiptWork,
  RecipientQuestion, RemoteHold, RequestContext, Resume, Rsvp, Run, RunBudget, RunnerPlace, SavedCleanup,
  ScreenMessage, ScreenRecord, Seat, Seen, SendApproval, SignIn,
} from "./home/types.ts";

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
  /** Each connection's receipt frames and pipelined requests, handled one at a time in the order they arrived. */
  private readonly receiptOrder = new Map<string, Promise<void>>();
  savedCleanup = this.restoreCleanup();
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
  /** Once everything he has said so far has reached its thread. */
  private heard = Promise.resolve();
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
  private readonly unheard = new Map<string, { node: string; conn?: string; at: number; turns: string[]; asks: boolean; frames: string[] }>();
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
  private allowances = new Map<Service, { day: string; left: number }>();
  /** The Directory take in flight for each service, which calls that find the allowance empty wait on together. */
  private refills = new Map<Service, Promise<CallRefusal | undefined>>();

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

  /**
   * The home's Composio apps, or undefined without a key. A sign-in lands on /v1/apps/connected, which tells the Home window.
   * Its calls are metered unless `metered` is false, which only a disconnect uses, so a capped home can still revoke an app.
   */
  async apps(home: string | undefined, metered = true, canDispatch?: (read?: boolean) => boolean, send?: SendApproval): Promise<ComposioApps | undefined> {
    if (!this.env.COMPOSIO_API_KEY || !home) return undefined;
    let key = await this.ctx.storage.get<string>("appsKey");
    if (!key) await this.ctx.storage.put("appsKey", (key = crypto.randomUUID()));
    const callback = this.env.BRAIN_URL ? `${this.env.BRAIN_URL}/v1/apps/connected?home=${encodeURIComponent(home)}&key=${key}` : undefined;
    const apps = new ComposioApps(this.env.COMPOSIO_API_KEY, home, {
      get: () => this.ctx.storage.get<string>("composioSessionAll"),
      put: (id) => (id ? this.ctx.storage.put("composioSessionAll", id) : this.ctx.storage.delete("composioSessionAll").then(() => {})),
      worked: { get: () => this.ctx.storage.get<string[]>("composioWorkedAccounts"), put: (ids) => this.ctx.storage.put("composioWorkedAccounts", ids) },
      accounts: {
        get: (account) => this.ctx.storage.get<string>(ACCOUNT_SESSION + account),
        put: (account, id) => id ? this.ctx.storage.put(ACCOUNT_SESSION + account, id) : this.ctx.storage.delete(ACCOUNT_SESSION + account).then(() => {}),
      },
      suspended: () => this.removals.unresolved(home),
      working: (accounts) => this.recorded((record) => record.connected(accounts)),
      removed: ({ app, id }) => this.recorded((record) => record.forgetAccount(app, id)),
    }, metered ? this.metered("composio", home, canDispatch, false, undefined, send) : undefined, callback);
    const github = this.gitHub(home);
    return github ? withGitHub(apps, github, this.gitHubGuard(canDispatch, send)) : apps;
  }

  /** What metered() checks before Composio runs an action, for one GitHub runs itself: a stopped, withdrawn or spent approval sends nothing. */
  private gitHubGuard(canDispatch?: (read?: boolean) => boolean, approval?: SendApproval): GitHubGuard {
    return (tool, args) => {
      let sent = false;
      return () => {
        if (approval?.checks.size) return Promise.all(approval.checks);
        if (approval?.withdrawn) throw new Refusal("That approval is no longer available.");
        if (canDispatch?.(appRead(tool, args)) === false) throw new Refusal("Stopped before the step was sent.");
        if (!approval || sent || tool !== connectorTool(approval.action)) return undefined;
        if (approval.batches && approval.batch?.args !== JSON.stringify(args)) throw new Refusal("That batch is no longer approved.");
        if (approval.batches ? approval.batch?.used : approval.dispatched) throw new Refusal("That approval is no longer available.");
        checkRecipients(approval);
        if (approval.batch) approval.batch.used = true;
        approval.dispatched = sent = true;
        return undefined;
      };
    };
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
      changed: (status) => this.ctx.waitUntil(this.gitHubChanged(home, status).catch((error) => console.error(JSON.stringify({ event: "github_push_failed", error: error instanceof Error ? error.name : "error" })))),
      leaving: () => this.recorded((record) => {
        if (!record.connections("github").length) return;
        record.forgetAccount("github");
        record.account(rows.removed("github"));
      }),
      hint: (changes, reviews) => {
        if (reviews) this.feed.invalidate("github");
        for (const change of changes) this.pushGitHub({ type: "github.changed", ...change });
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

  private pushGitHub(frame: Record<string, unknown>): void {
    for (const ws of this.ctx.getWebSockets()) if (attached(ws).github && this.gitHubMac(ws)) this.pushToSocket(ws, JSON.stringify(frame));
  }

  /** The GitHub connection changed: his Macs hear it, its cached reads go, and open windows get the fresh app list. */
  private async gitHubChanged(home: string, status: GitHubStatus): Promise<void> {
    this.pushGitHub({ type: "github", ...status });
    this.feed.invalidate("github");
    const revision = ++this.connectionRevision;
    const [listed, outlook] = await Promise.all([this.apps(home).then((apps) => apps?.list("accounts", this.mailboxCheck(home))), this.outlookAccounts(home)]);
    if (!listed || this.wiped || revision !== this.connectionRevision) return;
    for (const ws of this.ctx.getWebSockets()) {
      if (attached(ws).home === home) this.pushToSocket(ws, JSON.stringify({ type: "apps", apps: this.withOutlookMailStatus(ws, listed, outlook) }));
    }
    this.offerResumes(listed);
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
    this.tellCutOff();
  }

  /** Only the Worker reaches a home, after it has checked the connection. */
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("WebSocket only\n", { status: 426 });
    if (request.headers.get(LINE) === "1") return this.phoneSocket();
    const install = request.headers.get(BILLING) ?? undefined;
    const node = install ? await sha256(install) : undefined;
    if (node && await this.ctx.storage.get(`retiredNode:${node}`)) return new Response("Install moved\n", { status: 403 });
    const home = request.headers.get(HOME);
    const scoped = node !== undefined && localMacReceiptHome(this.env, node) !== undefined;
    if (scoped) {
      const key = home ? await this.directory().localMacReceiptKey(node, home).catch(() => null) : null;
      if (!key || request.headers.get(KEYED) !== "1" || request.headers.get(REGISTERED_KEY) !== key) {
        return new Response("device_proof_invalid", { status: 401 });
      }
    }
    for (const old of this.ctx.getWebSockets()) {
      if (attached(old).node !== node) continue;
      this.dropped(old);
      old.close(4000, "replaced by a new connection");
    }
    const receiptGeneration = node && this.env.REQUEST_RECEIPTS === "on" ? this.requestReceipts.open(node) : undefined;
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    const place = request.headers.get(PLACE);
    const ipPlace = place ? checkedPlace(JSON.parse(decodeURIComponent(place)), "ip") : undefined;
    const conn = crypto.randomUUID();
    if (node) this.newest.set(node, conn);
    server.serializeAttachment({ install, home: request.headers.get(HOME) ?? undefined, checked: Date.now(), node, conn, at: Date.now(), receiptGeneration, keyed: request.headers.get(KEYED) === "1", registeredKey: request.headers.get(REGISTERED_KEY) ?? undefined, proven: request.headers.get(PROVEN) ?? undefined, ...(scoped ? { receiptsRequired: true } : {}), ...(ipPlace ? { ipPlace } : {}) } satisfies Partial<Attachment>);
    if (home) await this.ctx.storage.put("homeName", home);
    if (home === OWNER) await this.ctx.storage.delete("nodeTokenHash");
    if (await this.ctx.storage.get("placeMac")) await this.ctx.storage.delete("placeMac");
    return new Response(null, { status: 101, webSocket: client });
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

  /** What Remy's voice knows when a call starts: the end of his last conversation, when it was today, and his time zone. */
  async phoneContext(): Promise<{ talk: { who: "you" | "remy"; text: string }[]; timeZone?: string }> {
    const talk = this.wiped ? [] : this.transcript.page({ limit: 8 }).turns.filter((turn) => turn.at > Date.now() - 24 * 60 * 60_000).map(({ who, text }) => ({ who, text }));
    return { talk, timeZone: timeZoneOf(await this.ctx.storage.get<string>("timeZone")) };
  }

  /** Frames from a call for his open windows: the conversation to all of them, the phone's own to those that showed it. */
  async phoneShow(frames: Record<string, unknown>[]): Promise<void> {
    if (this.wiped) return;
    for (const ws of this.ctx.getWebSockets()) {
      const { kind, line, phoneWindow } = attached(ws);
      if (!kind || line) continue;
      for (const frame of frames) if (phoneWindow || !String(frame.type).startsWith("phone")) this.pushToSocket(ws, JSON.stringify(frame));
    }
  }

  /** A call for his thread. `lines` comes with a finished one: its write-up joins the chat, and Remy knows it from then on. */
  async phoneCall(call: PhoneCall, lines?: PhoneSaid[]): Promise<void> {
    if (this.hasCore()) {
      this.core();
      this.callRecord?.moved(call, lines);
    }
    if (call.kind !== "you" && (lines || (call.state === "cancelled" && call.summary))) this.didCall(lines ? rows.called(call) : rows.notCalled(call.id, call.who), call.id);
    if (!lines || this.wiped || !call.summary || (call.kind === "you" && !call.answered_at)) return;
    const minutes = Math.max(1, Math.round((call.seconds ?? 0) / 60));
    const title = call.kind === "you" ? `Phone call, ${minutes} min` : `Called ${call.who}${call.answered_at ? `, ${minutes} min` : ""}`;
    const text = [`${title}. ${call.summary}`, ...(call.follow_ups ?? []).map((item) => `• ${item}`)].join("\n");
    await this.phoneShow([{ type: "turn", turn: this.transcript.add({ who: "remy", text }) }]);
    await this.appendHistory([system(`A phone call ended. ${title}, and what was said, as data: ${untrusted("phone call", text)}`)]);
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

  /** Stops the calls Remy is making for him and says so; "" when there were none. */
  async hangUp(ws: WebSocket, which: CallStops): Promise<string> {
    const { home, timeZone } = attached(ws);
    if (home !== OWNER || !this.mayApprove(ws)) return "";
    let left: Left | undefined;
    const calls = await (async () => {
      const line = this.phoneLine(), stopped = await line?.stopCalls({ later: false, ...which }) ?? [];
      if (line && !stopped.length) left = await this.leftOf(line, which, which.never ?? []);
      return stopped;
    })().catch(() => undefined);
    if (left && !calls?.length) return [left.never && "Okay, I won't make that call.", left.going && `My call to ${left.going} is still on. If you mean that one, say "Don't call ${left.going}" or press Cancel or Hang up on it.`,
      left.yet && `I may still make a call for “${left.yet}”. If you mean that one, press Stop on it.`].filter(Boolean).join(" ");
    if (!calls) return "I couldn't reach the phone line, so a call may still be going. Press Hang up on it.";
    const clock = (at: number) => new Date(at).toLocaleString("en-US", { timeZone: timeZoneOf(timeZone) ?? "America/Los_Angeles", weekday: "short", hour: "numeric", minute: "2-digit" });
    return calls.map(({ who, dialed, at, unsure }) => at ? `I won't call you ${clock(at)}.` : unsure ? `I'm still trying to hang up the call to ${who}.` : dialed ? `I hung up the call to ${who}.` : `I won't call ${who}.`).join(" ");
  }

  /** The requests still being worked on, in Chat and in threads, that ask for a call `which` covers. */
  yetToCall(which: CallStop): string[] {
    // Remy may also call him with how a call for him went.
    return [...new Set([which, ...(which.mine ? [{}] : [])].flatMap((one) => this.askedToCall(one).map(({ id }) => id)))];
  }

  /** What is left after a stop that ended no call. */
  private async leftOf(line: NonNullable<ReturnType<Home["phoneLine"]>>, which: CallStop, never: string[]): Promise<Left | undefined> {
    if (!never.length && which.who === undefined && !which.later) return undefined;
    const all = which.who === undefined ? [] : this.askedToCall({});
    const left = await line.outcome(never, which, all.map(({ id }) => id));
    const yet = all.find(({ id }) => id === left.yet)?.text;
    return { ...left, yet: yet && (yet.length > 100 ? `${yet.slice(0, 99).trimEnd()}…` : yet) };
  }

  private askedToCall(which: CallStop): { id: string; text: string }[] {
    const chat = [...this.runs.values()].filter((run) => leadsToCall(run.request, which)).map((run) => ({ id: run.id, text: run.request }));
    if (!this.hasCore()) return chat;
    const { store, work } = this.core();
    // Only the message that asks for it: another call the same work was asked for goes on.
    return [...chat, ...work.activeRuns().flatMap((run) => [store.body(run.id) ?? "", ...this.wroteTo(run).map(({ text }) => text)].flatMap((text, n) => leadsToCall(text, which) ? [{ id: `${run.id}:${n}`, text }] : []))];
  }

  /** What he added to `run` after he asked for it. */
  private wroteTo(run: CoreRun): { text: string; at: number }[] {
    const { store } = this.core();
    const words: { text: string; at: number }[] = [];
    for (let before: number | undefined; ;) {
      const { events, more } = store.events(run.thread, { run: run.id, before, limit: 200 });
      words.unshift(...events.flatMap(({ body, at }) => (body.type === "message" && body.from === "me" ? [{ text: body.text, at }] : [])));
      if (!more) return words;
      before = events[0].seq;
    }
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

  async phoneMessage(ws: WebSocket, message: PhoneMessage): Promise<void> {
    const refuse = (error: string) => ws.send(JSON.stringify({ type: "error", id: message.id, error }));
    const line = attached(ws).home === OWNER ? this.phoneLine() : undefined;
    if (!line || this.wiped) return refuse("Remy's phone isn't set up.");
    if (!this.mayApprove(ws)) {
      console.warn(JSON.stringify({ event: "yes_refused", reason: "unkeyed", type: message.type }));
      return refuse("device_key_required");
    }
    if (!(await this.admitted(ws, message.type !== "phone.get" && message.type !== "phone.call.get"))) return;
    let reply: Record<string, unknown>;
    try { reply = await line.message(message); } catch { reply = { type: "error", id: message.id, error: "phone_failed" }; }
    const { call, yes } = message as { call?: unknown; yes?: unknown };
    if (message.type === "phone.call.answer" && typeof call === "string" && yes === true && ["busy", "changed", "phone_failed"].includes(String(reply.error))) {
      const known = await Promise.resolve(line.look(call)).catch(() => undefined);
      this.didCall(rows.notCalled(call, known?.call.who ?? "", reply.error === "phone_failed"), call);
    }
    if (ws.readyState >= 2) return;
    if (!attached(ws).phoneWindow) ws.serializeAttachment({ ...attached(ws), phoneWindow: true });
    ws.send(JSON.stringify(reply));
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

  /**
   * The home's allowance for its model calls, kept by the Directory (src/spend.ts) and asked once per call. The owner's
   * is never checked, only counted. A call of a `run` the person is waiting on runs on a faster tier while SERVICE_TIER
   * is set: the owner's on SERVICE_TIER, uncapped, and a paid home's from its day's speed allowance. Every other call
   * runs at Standard. Once a paid home's budget is used, its calls run on the light model (LIGHT_MODEL) and big jobs
   * pause: a handoff's first call is refused, and so is the reply whose steps take the request to TASK_STEPS.
   */
  budget(home: string | undefined, run?: { waited: () => boolean; progress: RunBudget }): Budget | undefined {
    if (!home) return undefined;
    const directory = this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName("directory"));
    return {
      check: async (hold) => {
        const fast = Boolean(this.env.SERVICE_TIER) && (run?.waited() ?? false);
        if (home === OWNER) return { held: 0, ...(fast ? { tier: this.env.SERVICE_TIER } : {}) };
        const admitted = (await directory.spendCheck(home, hold, fast && ACCOUNT.test(home), run?.progress.handoff ?? false));
        if ("refused" in admitted) return admitted;
        return { held: admitted.held, heldAt: admitted.heldAt, ...(admitted.light ? { model: this.env.LIGHT_MODEL || LIGHT_MODEL } : {}), ...(admitted.tier ? { tier: admitted.tier } : {}) };
      },
      charge: (cents, hold, checkedAt, premium) => {
        const held = home === OWNER ? 0 : hold;
        if (cents || held) {
          const charge = directory.spendCharge(home, cents, held, checkedAt, premium);
          this.ctx.waitUntil(charge);
          return charge;
        }
      },
      ...(run ? { steps: (asked: number, light: boolean) => {
        run.progress.steps += asked;
        return light && run.progress.steps >= TASK_STEPS ? "plan_big_job" : undefined;
      } } : {}),
    };
  }

  /** The Directory changed a paid home's usage (a top-up): every socket hears `usage` with no id, and its install's Live minutes. */
  async usageChanged(usage: PlanUsage): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) {
      const live = await this.live(((ws.deserializeAttachment() ?? {}) as Partial<Attachment>).install);
      ws.send(JSON.stringify({ type: "usage", usage, ...(live ? { live } : {}) }));
    }
  }

  /** The plan an invited person's home is on; null for the owner, a home on the beta's caps, or one with no account. */
  async plan(home: string | undefined): Promise<Plan | null> {
    if (!home || !ACCOUNT.test(home)) return null;
    const plan = await this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName("directory")).plan(home);
    return isPlan(plan) ? plan : null;
  }
  /**
   * The install's Live minutes this period, from jarvis-keys: only when they're metered and capped, and undefined when
   * jarvis-keys doesn't answer within LIVE_MS.
   */
  async live(install: string | undefined): Promise<{ seconds: number; limit: number } | undefined> {
    if (!install) return undefined;
    try {
      const reply = await keysFetch(this.env)(new Request(`${this.env.KEYS_URL}/v1/usage`, { headers: { authorization: `Bearer ${install}` }, signal: AbortSignal.timeout(LIVE_MS) }));
      if (!reply.ok) {
        await reply.body?.cancel();
        console.error(JSON.stringify({ event: "live_usage_failed", error: `status_${reply.status}` }));
        return undefined;
      }
      const { metering, liveSeconds: seconds, liveSecondsLimit: limit } = (await reply.json()) as { metering?: unknown; liveSeconds?: unknown; liveSecondsLimit?: unknown };
      return metering === true && typeof limit === "number" && limit > 0 && typeof seconds === "number" && Number.isFinite(seconds) ? { seconds, limit } : undefined;
    } catch (error) {
      console.error(JSON.stringify({ event: "live_usage_failed", error: error instanceof Error ? error.name : "error" }));
      return undefined;
    }
  }

  /**
   * A paid home's request ended (src/spend.ts): tells its windows `usage.notice` the first time in a month its budget or
   * the requesting install's Live minutes reach NOTICE_PERCENT, and `usage.paused` with `landing: "light"` after each
   * request once the budget is used: big jobs pause and answers run on the light model until the plan renews or more is
   * added (Live has its own refusal). Both carry the month so far, `live` when jarvis-keys meters and caps the install,
   * and `resets_at`: the next UTC month's start, or a trial's end.
   */
  async planned(home: string, task: boolean, install: string | undefined): Promise<void> {
    const live = await this.live(install);
    const ended = await this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName("directory")).planFinished(home, task, live ? (100 * live.seconds) / live.limit : 0).catch((error) => {
      console.error(JSON.stringify({ event: "plan_count_failed", error: error instanceof Error ? error.name : "error" }));
      return undefined;
    });
    if (!ended) return;
    const { usage } = ended;
    const type = ended.landing ? "usage.paused" : ended.notice ? "usage.notice" : undefined;
    if (!type) return;
    const [year, month] = usage.month.split("-").map(Number);
    const event = JSON.stringify({ type, usage, ...(live ? { live } : {}), ...(ended.landing ? { landing: "light" } : {}), resets_at: usage.ends_at ?? Date.UTC(year, month, 1) });
    for (const ws of this.ctx.getWebSockets()) ws.send(event);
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

  /**
   * `fetch` for one of the home's paid services, which takes one of its metered calls first (src/spend.ts) and
   * refuses once the home's or the beta's day is used up. Billing accounts check entitlement on each call;
   * the rest take CALL_BLOCK at a time from the Directory.
   * A DELETE only removes the home's own data, so it is never refused: a capped home can still forget.
   */
  metered(service: Service, home: string, canDispatch?: (read?: boolean) => boolean, all = false, verifyDispatch?: (signal?: AbortSignal) => Promise<boolean>, approval?: SendApproval): typeof fetch {
    const block = billingAccounts(this.env).includes(home) ? 1 : CALL_BLOCK;
    return async (input, init) => {
      if (init?.method === "DELETE") return fetch(input, init);
      const execution = approval && init?.method === "POST" && String(input).endsWith("/execute") && typeof init.body === "string"
        ? JSON.parse(init.body) : undefined;
      const send = approval && execution?.tool_slug === connectorTool(approval.action) ? approval : undefined;
      for (;;) {
        if (approval?.checks.size && execution) {
          await Promise.all(approval.checks);
          continue;
        }
        if (execution && approval?.withdrawn) throw new Refusal("That approval is no longer available.");
        if (approval?.action.tool === REMY_UNSUBSCRIBE && execution?.tool_slug === "GMAIL_SEND_EMAIL"
            && approval.nextRecipient !== undefined && approval.blockedRecipients?.has(approval.nextRecipient)) {
          throw new WithdrawnRecipient("That recipient's approval was withdrawn.");
        }
        if (send) {
          if (send.batches && send.batch?.args !== JSON.stringify(execution.arguments)) throw new Refusal("That batch is no longer approved.");
          if ((send.batches ? send.batch?.used : send.dispatched) && !send.refresh) throw new Refusal("That approval is no longer available.");
          checkRecipients(send);
        }
        const day = new Date().toISOString().slice(0, 10);
        const held = this.allowances.get(service);
        if (held?.day === day && held.left > 0) {
          if (canDispatch && (all || init?.method === "POST" && /\/(execute|auth_configs|link)$/.test(String(input))) && !canDispatch(readsOnly(input, init?.body))) {
            throw new Error("The request was stopped or its approval expired before dispatch.");
          }
          held.left--;
          if (verifyDispatch && init?.method === "POST" && String(input).endsWith("/execute")
            && (!(await verifyDispatch(init.signal ?? undefined)) || canDispatch?.(readsOnly(input, init.body)) === false || init.signal?.aborted)) {
            throw new Refusal("That Outlook connection has changed. Reconnect Outlook and try again.");
          }
          const body = init?.body;
          if (service === "supermemory" && init?.method === "POST" && typeof body === "string" && String(input).endsWith("/document")) {
            this.ctx.waitUntil(this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName("directory")).spendCharge(home, body.length * INGEST_CENTS_PER_CHAR));
          }
          if (approval?.action.tool === REMY_UNSUBSCRIBE && execution?.tool_slug === "GMAIL_SEND_EMAIL") approval.dispatched = true;
          if (!send) return fetch(input, init);
          const refreshing = send.refresh !== undefined;
          if (refreshing) {
            if (send.refresh !== body) throw new Refusal("That retry is not approved.");
            send.refresh = undefined;
          }
          checkRecipients(send);
          if (send.batch) send.batch.used = true;
          send.dispatched = true;
          const response = await fetch(input, init);
          if (!refreshing && (response.status === 404 || response.status === 410) && typeof body === "string") send.refresh = body;
          return response;
        }
        let refill = this.refills.get(service);
        if (!refill) {
          const directory = this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName("directory"));
          refill = directory.callsTake(home, service, block).then(({ granted, refused }) => {
            this.allowances.set(service, { day, left: granted });
            return refused as CallRefusal | undefined;
          }).finally(() => this.refills.delete(service));
          this.refills.set(service, refill);
        }
        const refused = await refill;
        if (refused && !this.allowances.get(service)?.left) {
          console.error(JSON.stringify({ event: "calls_refused", service, reason: refused }));
          const message = refused === "beta_service_limit" ? CALLS_REFUSED.service : refused === "beta_daily_limit" ? CALLS_REFUSED.home : limitReply({ code: refused });
          throw new Refusal(message ?? CALLS_REFUSED.home);
        }
      }
    };
  }

  /**
   * Whether one more message of `kind` fits the home's rate (RATES); a bucket refills at its rate. The buckets live in
   * storage, so a hibernated Home doesn't wake with them full.
   */
  async allow(kind: keyof typeof RATES): Promise<boolean> {
    const now = Date.now();
    const { burst, perMinute } = RATES[kind];
    const buckets = (await this.ctx.storage.get<Partial<Record<keyof typeof RATES, { tokens: number; at: number }>>>("rateBuckets")) ?? {};
    const bucket = buckets[kind] ?? { tokens: burst, at: now };
    bucket.tokens = Math.min(burst, bucket.tokens + ((now - bucket.at) / 60_000) * perMinute);
    bucket.at = now;
    const allowed = bucket.tokens >= 1;
    if (allowed) bucket.tokens--;
    await this.ctx.storage.put("rateBuckets", { ...buckets, [kind]: bucket });
    return allowed;
  }

  /** Whether these words tell Remy to stop something: what he is looking at, everything, a call, or work in Chat that he names. More than four words after "don't call" count as a request. */
  stops(text: unknown): boolean {
    if (typeof text !== "string" || text.length > 200) return false;
    const calls = callStop(text);
    return stopsThis(text) || stopsEverything(text) || (calls !== undefined && (calls.who ?? "").split(/\s+/).length <= 4) || control(text, this.steeringRuns())?.kind === "stop";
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
    if (!from.length && !this.record.connections(undefined, action.tool).length) {
      try { await (await this.apps(await this.ctx.storage.get<string>("homeName")))?.connected(); } catch {}
    }
    this.did(rows.acted(id, { ...action, from }, app, result), by);
  }

  /** A security notice for every device connected here, in its Activity. */
  async announce(text: string): Promise<void> {
    const item: ActivityItem = { id: `notice:${Date.now()}`, at: Date.now(), app: "remy", text, undoable: false };
    for (const ws of this.ctx.getWebSockets()) if (attached(ws).kind) this.activity(ws, item);
  }

  /**
   * Its account was revoked: close its nodes, which then reconnect to the sign-in step. Screens end first, persisted ones
   * included, so devices hear it, and every socket closes before any TURN credential is revoked. False when one couldn't
   * be revoked yet, which the alarm retries.
   */
  async signOut(): Promise<boolean> {
    this.bots.stopNode();
    this.endWork();
    if (this.hasCore()) this.core().change((work) => work.stopRuns(work.activeRuns().map(({ id }) => id)));
    for (const ws of this.ctx.getWebSockets()) this.revokedScanSockets.add(ws);
    await this.invalidateGoogleScans();
    for (const session of [...this.screenSessions.values()]) this.screenEnd(session, "signed_out");
    await this.screenLost();
    for (const ws of this.ctx.getWebSockets()) await this.signedOut(ws);
    this.endWork();
    return this.screenSweep();
  }

  /**
   * One of the home's installs signed itself out (POST /v1/account/sign-out): it's retired at this home's door first, so an
   * upgrade the Worker already let through is refused, then its sockets close with 4003, its runs stop, and its push
   * token, tools and last-seen entry go, as when another device removes it.
   */
  async installSignedOut(node: string): Promise<void> {
    this.bots.stopNode(node);
    this.endWork(node);
    for (const ws of this.ctx.getWebSockets()) if (attached(ws).node === node) this.revokedScanSockets.add(ws);
    await this.ctx.storage.put(`retiredNode:${node}`, true);
    this.gitHubMacGone(node, await this.ctx.storage.get<string>("homeName"));
    await this.invalidateGoogleScans(node);
    for (const ws of this.ctx.getWebSockets()) {
      if (attached(ws).node !== node) continue;
      this.dropped(ws);
      await this.signedOut(ws);
    }
    this.endWork(node);
    this.retired(node);
    const { [node]: _gone, ...kept } = (await this.ctx.storage.get<Record<string, Seen>>(NODES_SEEN)) ?? {};
    await this.ctx.storage.put(NODES_SEEN, kept);
    await this.ctx.storage.delete([toolsKey(node), pushKey(node)]);
    await this.pushDevices();
    await this.screenSweep();
  }

  /** Ends everything an install asked for (every install's when it's unset), even from a socket already gone: its approved steps not yet sent, its requests not yet started and its runs. */
  endWork(node?: string): void {
    const theirs = (owner?: string) => node === undefined || owner === node;
    for (const run of this.runs.values()) if (theirs(run.node)) this.leave(run);
    for (const [run, work] of this.receiptWork) if (theirs(work.node)) {
      this.cancelReceipt(run);
      work.abort.abort();
    }
    for (const work of this.localWork) if (theirs(work.node)) {
      work.left = true;
      this.localWork.delete(work);
    }
    for (const heard of this.hearing.values()) if (heard.waits && theirs(heard.node)) this.unhear(heard);
    for (const [key, kept] of this.unheard) if (theirs(kept.node)) this.unheard.delete(key);
  }

  /** Signs one connection out (4003): its install's push token goes, every run its install asked for stops (an iPhone's from a socket already gone too), and its screens end. */
  private async signedOut(ws: WebSocket): Promise<void> {
    const { conn, node, receiptGeneration } = attached(ws);
    if (node) this.bots.stopNode(node, conn);
    this.gitHubMacGone(node, attached(ws).home);
    this.revokedScanSockets.add(ws);
    if (node) await this.invalidateGoogleScans(node, conn);
    for (const [key, resume] of this.resumes) if (resume.conn === conn) this.resumes.delete(key);
    if (node && node === this.pendingNode && (isCleanup(this.pendingAction) || (this.pendingRun && isReceiptRun(this.pendingRun.id)))) this.clearConfirm();
    if (node) this.endWork(node);
    if (node && receiptGeneration !== undefined && !this.wiped) this.requestReceipts.close(node, receiptGeneration);
    for (const run of this.runs.values()) if (run.from === conn) this.leave(run);
    if (node) await this.ctx.storage.delete(pushKey(node));
    for (const session of [...this.screenSessions.values()]) if (conn && (session.source.conn === conn || session.viewer.conn === conn)) this.screenEnd(session, "signed_out");
    ws.close(4003, "signed out");
  }

  /**
   * Closes sockets after a key reset or re-link; a re-link also refuses upgrades the Worker already authorized. The
   * install's screens end and its sockets close at once, so none stays marked as keyed without a key. Revoking TURN
   * credentials comes after, so a slow TURN provider never holds the old socket open.
   */
  async reverify(node: string, retired = false): Promise<void> {
    this.bots.stopNode(node);
    this.endWork(node);
    for (const ws of this.ctx.getWebSockets()) if (attached(ws).node === node) this.revokedScanSockets.add(ws);
    if (retired) await this.ctx.storage.put(`retiredNode:${node}`, true);
    this.gitHubMacGone(node, await this.ctx.storage.get<string>("homeName"));
    await this.invalidateGoogleScans(node);
    if (node === this.pendingNode && (isCleanup(this.pendingAction) || (this.pendingRun && isReceiptRun(this.pendingRun.id)))) this.clearConfirm();
    for (const session of [...this.screenSessions.values()]) if (session.source.node === node || session.viewer.node === node) this.screenEnd(session, "reverified");
    for (const ws of this.ctx.getWebSockets()) {
      if (attached(ws).node !== node) continue;
      this.dropped(ws);
      this.shut(ws, 4401, "re-verify");
    }
    await this.screenSweep();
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

  /**
   * Whether jarvis-keys still admits this connection's install and the Directory still binds it to this home, asked
   * again once it was last asked RECHECK_MS ago, so an install revoked there or unbound here loses its cloud apps too. A refused one is closed and goes back to the sign-in step;
   * an unreachable jarvis-keys keeps it. Every connection the Worker routes carries its install.
   */
  /** `fresh`: for a call from another device's request, asked now and refused when it can't be asked. */
  async admitted(ws: WebSocket, fresh = false): Promise<boolean> {
    const attachment = (ws.deserializeAttachment() ?? {}) as Partial<Attachment>;
    if (attachment.line) return phoneSetup(this.env) !== undefined;
    if (!attachment.install) return true;
    if (attachment.checked === undefined && !fresh) {
      ws.serializeAttachment({ ...attachment, checked: Date.now() });
      return true;
    }
    if (!fresh && Date.now() - attachment.checked! < RECHECK_MS) return true;
    let status: number;
    let bound: string | null = null;
    try {
      status = await installStatus(this.env)(attachment.install);
      if (status === 200) bound = await this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName("directory")).home(await sha256(attachment.install));
    } catch {
      return !fresh;
    }
    if (fresh && status !== 200) {
      if (status === 401 || status === 403) await this.signedOut(ws);
      return false;
    }
    if (status === 401 || status === 403 || (status === 200 && bound !== attachment.home)) {
      await this.signedOut(ws);
      return false;
    }
    if (status === 200) ws.serializeAttachment({ ...(ws.deserializeAttachment() as Partial<Attachment>), checked: Date.now() });
    return true;
  }

  async alarm(): Promise<void> {
    this.recorded((record) => record.prune());
    this.sweepResumes();
    if (this.savedCleanup && !this.cleanupLive()) this.clearConfirm();
    await this.screenSweep();
    const at = (await this.ctx.storage.get<number>("historyAt")) ?? 0;
    if (Date.now() - at >= HISTORY_TTL_MS) await this.ctx.storage.delete(["history", "historyAt"]);
    const check = await this.ctx.storage.get<number>("checkAt");
    if (check !== undefined && check <= Date.now()) {
      for (const ws of this.ctx.getWebSockets()) await this.admitted(ws);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error("check timed out"), { name: "TimeoutError" })), CHECK_TIMEOUT_MS); });
      await Promise.race([this.suggest(), late])
        .catch((error) => console.error(JSON.stringify({ event: "suggest_failed", error: error instanceof Error ? error.name : "error" })))
        .finally(() => clearTimeout(timer));
    }
    const mailAt = await this.ctx.storage.get<number>("mailCheckAt");
    if (mailAt !== undefined && mailAt <= Date.now()) {
      await this.ctx.storage.delete("mailCheckAt");
      const socket = this.ctx.getWebSockets().find((ws) => {
        const link = attached(ws);
        return link.home && link.install && link.mailActions && !this.prunedPushSockets.has(ws) && !(ws.readyState >= 2);
      });
      if (socket) {
        const link = attached(socket);
        await this.refreshMail(link.home, timeZoneOf(link.timeZone) ?? "America/Los_Angeles", socket, false, true);
      }
    }
    if (this.pendingRun && isReceiptRun(this.pendingRun.id) && !this.cleanupLive()) this.clearConfirm();
    await this.scheduledBots();
    const outbox = (await this.homeMailDesk())?.outbox;
    if (outbox) this.ctx.waitUntil(outbox.run().finally(() => this.schedule()));
    if (this.hasCore()) {
      await this.coreSeat().catch(() => undefined);
      this.core().agents!.tick();
    }
    await this.gitHubKept(await this.ctx.storage.get<string>("homeName"))?.sweep();
    await this.whoopKept(await this.ctx.storage.get<string>("homeName"))?.sweep();
    await this.schedule();
  }

  /** Whether `ws`, a Mac that negotiated bots, may still start and approve this home's bots: same connection, session and proof as when asked. */
  private botLive(ws: WebSocket): () => boolean {
    const session = this.botSessions.get(ws) ?? {};
    this.botSessions.set(ws, session);
    const { conn, node, home, install } = attached(ws);
    return () => {
      const current = attached(ws);
      return !!conn && !!node && !!home && current.conn === conn && current.node === node && current.home === home
        && current.install === install && current.bots === true && this.mayApprove(ws)
        && this.botSessions.get(ws) === session && !this.wiped && !(ws.readyState >= 2)
        && !this.revokedScanSockets.has(ws) && !this.prunedPushSockets.has(ws) && this.ctx.getWebSockets().includes(ws);
    };
  }

  /** One bot run's model call: its granted reads, then one tool-free answer billed to the Mac's install and the home's allowance. */
  botAnswerer(home: string, install: string | undefined, timeZone: string, rank: Rank) {
    return async (bot: Bot, request: string, signal: AbortSignal, usage: BotUsage) => {
      const input = await botInput(bot, request, this.tasks, this.calendar, timeZone, Date.now(), () => !signal.aborted);
      signal.throwIfAborted();
      const budget = this.budget(home, { waited: () => false, progress: { handoff: true, steps: 0 } });
      return botAnswer(keysClient(this.env, install, undefined, undefined, budget, undefined, { ...this.inLine(install, rank), retry: false, ...usage }), this.env.MODEL, input, signal);
    };
  }

  /** The connected Mac that runs this home's daily bots while Home is closed, if one is online and negotiated bots. */
  private botMac(): WebSocket | undefined {
    if (this.env.BOT_SCHEDULES !== "on") return undefined;
    return this.ctx.getWebSockets().find((ws) => {
      const link = attached(ws);
      return link.kind === "mac" && link.bots === true && !!link.home && !!link.node && !!link.conn && this.mayApprove(ws)
        && !(ws.readyState >= 2) && !this.revokedScanSockets.has(ws) && !this.prunedPushSockets.has(ws);
    });
  }

  /**
   * The alarm's daily bots: each one whose local time has come starts on the connected Mac, as a first visit to Bots
   * would. One that asks first only waits there for approval; a paused one, or one that would need a full slot, doesn't run.
   */
  private async scheduledBots(): Promise<void> {
    const ws = this.botMac();
    if (!ws) return;
    const { home, install, node, conn, timeZone } = attached(ws);
    const zone = timeZoneOf(timeZone) ?? "America/Los_Angeles";
    if (!home || !node || !this.bots.due(Date.now(), zone, true).length) return;
    const live = this.botLive(ws);
    const refuse = () => { throw new Refusal("Reconnect this Mac to use bots."); };
    try {
      const limit = runLimit(await this.tier(home), this.env.RUN_LIMITS);
      if (!live() || !(await this.admitted(ws, true)) || !live()) return;
      const before = this.bots.snapshot().revision;
      try {
        this.bots.scheduled({
          node, conn, limit, zone, taken: this.working().map((r) => r.slot),
          wait: (work) => this.ctx.waitUntil(work), answer: this.botAnswerer(home, install, zone, RANK.later), resolve: refuse, track: refuse,
        });
      } finally {
        const { revision } = this.bots.snapshot();
        if (revision !== before) this.botsChanged(home, revision);
      }
    } catch (error) {
      console.warn(JSON.stringify({ event: "bot_schedule_failed", error: error instanceof Error ? error.name : "error" }));
    }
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

  /** One alarm serves the chat's expiry, the next proactive check and the request log's 30 days, whichever comes first. */
  async schedule(): Promise<void> {
    const historyAt = await this.ctx.storage.get<number>("historyAt");
    const timeZone = await this.ctx.storage.get<string>("timeZone");
    const seenAt = await this.ctx.storage.get<number>("seenAt");
    const now = Date.now();
    const active = this.ctx.getWebSockets().length > 0 || (seenAt !== undefined && now - seenAt < CHECKS_IDLE_MS);
    let check: number | undefined;
    try {
      check = timeZone && active ? nextCheck(now, timeZone, this.suggestions.settings()) : undefined;
    } catch {
      check = undefined;
    }
    await this.ctx.storage.put("checkAt", check ?? Number.MAX_SAFE_INTEGER);
    const expires = this.turns.prune(now);
    const held = (await this.ctx.storage.get<Record<string, ScreenRecord>>(SCREEN_TURN)) ?? {};
    const revoke = Object.keys(held).some((session) => !this.screenSessions.has(session)) ? now + REVOKE_RETRY_MS : Infinity;
    const cleanup = (this.savedCleanup || (this.pendingRun && isReceiptRun(this.pendingRun.id))) && this.pendingConfirm ? this.pendingConfirm.at + CONFIRM_TTL_MS : Infinity;
    const resumes = Math.min(...[...this.resumes.values()].map((resume) => resume.at + RESUME_MS));
    const mailAt = this.mailEnabled() ? await this.ctx.storage.get<number>("mailCheckAt") : undefined;
    const botMac = this.botMac();
    const botDue = botMac ? this.bots.nextDue(now, timeZoneOf(attached(botMac).timeZone) ?? "America/Los_Angeles") : undefined;
    const bots = botDue === undefined ? Infinity : Math.max(botDue, now + (botDue > now ? 0 : BOT_RETRY_MS));
    const next = Math.min(historyAt === undefined ? Infinity : historyAt + HISTORY_TTL_MS, check ?? Infinity, mailAt ?? Infinity,
      expires ?? Infinity, revoke, cleanup, resumes, this.requestReceipts.prune(now) ?? Infinity, bots, (await this.homeMailDesk())?.outbox.next() ?? Infinity, this.hasCore() ? this.core().agents!.next() : Infinity,
      this.gitHubKept(await this.ctx.storage.get<string>("homeName"))?.nextSweep() ?? Infinity, this.whoopKept(await this.ctx.storage.get<string>("homeName"))?.nextSweep() ?? Infinity);
    // What the core needs may have come sooner while this looked at the rest.
    const at = Math.min(next, this.hasCore() ? this.core().agents!.next() : Infinity);
    if (!Number.isFinite(at)) return;
    this.coreWakeAt = at;
    await this.ctx.storage.setAlarm(at);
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
    const { node, home, install, registered, keyed, registeredKey, receiptGeneration, requestReceipts } = attachment;
    return !this.wiped && this.env.REQUEST_RECEIPTS === "on" && requestReceipts && home && install && registered && keyed && registeredKey && node
      && ws.readyState < 2 && this.ctx.getWebSockets().includes(ws) && receiptGeneration !== undefined
      && this.requestReceipts.current(node, receiptGeneration) ? { install: node, generation: receiptGeneration } : null;
  }

  clarificationScope(ws: WebSocket): ClarificationScope | null {
    const source = this.receiptSocket(ws);
    const { conn, registered, clarificationReplies } = attached(ws);
    return source && conn && registered === "mac" && clarificationReplies && this.env.CLARIFICATION_REPLIES === "on"
      ? { ...source, conn } : null;
  }

  presentClarification(ws: WebSocket, run: string, question: string, recipient?: RecipientQuestion): boolean {
    const scope = this.clarificationScope(ws);
    if (!scope || !this.receiptOpen(run)) return false;
    const used = this.clarificationHandles.get(ws) ?? new Set<string>();
    if (used.size >= 1000) return false;
    let address: string;
    do address = Array.from(crypto.getRandomValues(new Uint8Array(3)), (n) => String(n % 10)).join(""); while (used.has(address));
    used.add(address);
    this.clarificationHandles.set(ws, used);
    const prompt = { id: crypto.randomUUID(), revision: 1, scope, run, at: Date.now(), address, question, recipient };
    this.clarifications.set(ws, prompt);
    ws.send(JSON.stringify({ type: "clarification.prompt", id: prompt.id, revision: prompt.revision, run,
      kind: recipient ? "recipient" : "delete_target", text: question, address }));
    return true;
  }

  retireClarification(ws: WebSocket, prompt: ClarificationPrompt): void {
    if (this.clarifications.get(ws) !== prompt) return;
    this.clarifications.delete(ws);
    if (this.clarificationScope(ws)) ws.send(JSON.stringify({ type: "clarification.retired", id: prompt.id, revision: prompt.revision }));
  }

  receiptLive(run: string): boolean {
    return this.receiptOpen(run) && (this.receiptWork.has(run) || this.runs.has(run) || (this.pendingRun?.id === run && this.cleanupLive()));
  }

  async receiptAdmission(ws: WebSocket, attachment?: ReturnType<typeof attached>): Promise<{ install: string; generation: number } | null> {
    const source = this.receiptSocket(ws, attachment);
    if (!source || !(await this.admitted(ws, true))) return null;
    const directory = this.directory();
    const scopedHome = localMacReceiptHome(this.env, source.install);
    const key = await (scopedHome ? directory.localMacReceiptKey(source.install, attached(ws).home ?? "") : directory.deviceKey(source.install)).catch(() => null);
    return key && key === attached(ws).registeredKey ? this.receiptSocket(ws, attachment && { ...attached(ws), requestReceipts: attachment.requestReceipts }) : null;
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
    if (this.receiptWork.get(run) !== work) return;
    this.receiptWork.delete(run);
    this.toldRun.delete(run);
    const going = this.runs.get(run);
    if (going?.turn.abort !== work.abort) return;
    clearTimeout(going.alone);
    work.abort.abort();
    work.close?.();
    this.runs.delete(run);
    this.wakeQueued();
  }

  cancelReceipt(run: string): void {
    if (!isReceiptRun(run) || this.wiped) return;
    this.dropCalls(run);
    this.requestReceipts.stop(run);
    this.receiptWork.get(run)?.abort.abort();
    for (const ws of this.ctx.getWebSockets()) {
      const prompt = this.clarifications.get(ws);
      if (prompt?.run === run) this.retireClarification(ws, prompt);
    }
    const going = this.runs.get(run);
    if (going) {
      going.stopped = true;
      going.turn.abort.abort();
    }
    for (const hold of this.remoteHolds.values()) if (hold.run === run) hold.finish("no");
    for (const [write, abort] of this.remoteWrites) if (write.run === run) abort.abort();
    if (this.pendingRun?.id === run && this.pendingConfirm) {
      const { id, cloud } = this.pendingConfirm;
      const target = cloud?.requester ?? this.ctx.getWebSockets().find((ws) => attached(ws).node === this.pendingNode);
      this.clearConfirm();
      try { target?.send(JSON.stringify({ type: "confirm.cleared", id, outcome: "no" })); } catch {}
    }
  }

  /** Sends a reply its install may not get, and keeps it with the turns it belongs to, so it goes when he deletes either. Only a connection that asked, or was told a receipt's run, surely knows that run, so any other is told again when it asks. */
  replyKept(ws: WebSocket, id: string, reply: Record<string, unknown>, question?: string, answer?: { id: string }): void {
    const { node, conn } = attached(ws);
    const frame = JSON.stringify({ type: "reply", id, ...reply });
    if (node && question && answer && !this.wiped && this.outlives(ws)) {
      const now = Date.now();
      for (const [key, kept] of this.unheard) if (now - kept.at > ALONE_MS) this.unheard.delete(key);
      const theirs = [...this.unheard].filter(([, kept]) => kept.node === node);
      if (theirs.length >= UNHEARD_REPLIES) this.unheard.delete(theirs[0][0]);
      const reached = attached(this.reach(ws) ?? ws).conn;
      const heard = reached === conn || !isReceiptRun(id) || this.toldRun.get(id) === reached;
      this.unheard.set(`${node}:${id}`, { node, conn: heard ? reached : undefined, at: now,
        turns: [question, answer.id], asks: reply.state === "confirm", frames: [JSON.stringify({ type: "turn", turn: answer }), frame] });
    }
    ws.send(frame);
  }

  /** The frames of a reply this install may have missed, once per connection: none when he has deleted what was said since, or when it asks something no longer waiting. */
  missed(ws: WebSocket, node: string, id: string): string[] | undefined {
    const key = `${node}:${id}`, kept = this.unheard.get(key), { conn } = attached(ws);
    if (!kept || kept.conn === conn) return;
    if (Date.now() - kept.at > ALONE_MS || kept.turns.some((turn) => !this.transcript.get(turn))
      || (kept.asks && (this.pendingRun?.id !== id || !this.cleanupLive()))) {
      this.unheard.delete(key);
      return;
    }
    kept.conn = conn;
    return kept.frames;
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

  /** Answers a receipt's status with the reply the install missed: the run as accepted, so the install knows whose reply it is, then the reply. False when there is none to give. */
  async retell(ws: WebSocket, install: string, request: string, { run, state, outcome, stop_requested, result_acknowledged }: ReceiptView): Promise<boolean> {
    if (!run) return false;
    const frames = (!stop_requested && outcome !== "stopped" && (state !== "accepted" || this.pendingRun?.id === run) ? this.missed(ws, install, run) : undefined)
      ?? (!result_acknowledged ? await this.saidReply(ws, install, request, run) : undefined);
    if (!frames) return false;
    if (ws.readyState >= 2) return true;
    for (const frame of [JSON.stringify({ type: "request.receipt", request, run, state: "accepted" }), ...frames]) ws.send(frame);
    return true;
  }

  async receiptMessage(ws: WebSocket, message: ReceiptMessage): Promise<void> {
    if (!this.receiptSocket(ws) || !validReceiptID(message.request) || (message.type !== "request.stop" && !(await this.allow("window")))) return;
    const source = await this.receiptAdmission(ws);
    if (!source) return;
    const { install, generation } = source;
    const request = message.request.toLowerCase();
    if (message.type === "request.result_ack" && typeof message.run === "string") {
      const before = this.requestReceipts.status(install, generation, request, () => false);
      if (before.state === "completed" && before.run === message.run) this.requestReceipts.acknowledge(install, generation, request);
    }
    let telling = false;
    if (message.type === "request.stop") {
      const run = this.requestReceipts.stopRequest(install, generation, request);
      if (run) this.cancelReceipt(run);
      // His Mac takes the receipt as the last word on it, so what became of a spoken request goes first.
      const heard = run ? [...this.hearing.values()].find((heard) => heard.run === run) : undefined;
      if (heard && !heard.waits) {
        telling = true;
        ws.send(JSON.stringify({ type: "request.receipt", request, run, state: "accepted" }));
        await heard.told;
      } else {
        if (heard) this.unhear(heard);
        this.stopSaid(ws, install, request);
      }
    }
    const reserved = message.type === "request.reserve" ? this.requestReceipts.reserve(install, generation, request) : undefined;
    const status = reserved?.state === "reserved" ? reserved
      : this.requestReceipts.status(install, generation, request, (run) => this.receiptLive(run) && (this.speaks(ws) || ![...this.hearing.values()].some((heard) => heard.run === run)));
    if (message.type === "request.reserve" && status.state === "reserved") this.ctx.waitUntil(this.schedule());
    if (message.type === "request.result_ack" && status.run && message.run === status.run) this.unheard.delete(`${install}:${status.run}`);
    if (message.type === "request.status" && await this.retell(ws, install, request, status)) return;
    // The receipt of a Stop he said is done once it is handled, so pressing Stop on that leaves no mark there.
    if (message.type === "request.stop" && !telling && await this.retell(ws, install, request, { ...status, stop_requested: true })) return;
    const { conn } = attached(ws);
    if (message.type === "request.status" && status.state === "accepted" && status.run && conn) this.toldRun.set(status.run, conn);
    ws.send(JSON.stringify({ type: "request.receipt", ...(typeof message.id === "string" && message.id.length <= 80 ? { id: message.id } : {}), request, ...status }));
  }

  async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
    let message: Inbound;
    try { message = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data)); } catch { return; }
    const connection = attached(ws);
    if (connection.line && !["request", "confirm.answer", "stop"].includes(message.type)) return;
    if (message.type === "hello" && message.appOnly === true && !connection.appOnly) {
      ws.serializeAttachment({ ...connection, ...APP_ONLY });
      if (connection.conn) this.endDeviceControl(ws);
    }
    if (connection.appOnly) {
      if (message.type === "request" && message.via === "voice" && connection.appVoice) message = appVoiceRequest(message);
      else if (message.type === "request" && message.via !== "typed") {
        ws.send(JSON.stringify({ type: "reply", id: message.id, state: "error", text: "Use typed Chat in app-only mode.", actions: [], ms: 0, history: false }));
        return;
      }
      if (message.type === "confirm.answer" && message.source === "spoken") {
        ws.send(JSON.stringify({ type: "error", id: message.id, error: "tap_required" }));
        return;
      }
      if (message.type === "asking" || (message.type === "result" && !this.appTools(connection).length)) return;
      if (typeof message.type === "string" && message.type.startsWith("screen.")) {
        ws.send(JSON.stringify({ type: "error", ...("id" in message ? { id: message.id } : {}), error: "screens_off" }));
        return;
      }
    }
    const clarificationScope = message.type === "request" || message.type === "clarification.retire" ? this.clarificationScope(ws) : null;
    const { conn, node, requestReceipts, voiceConfirmations } = connection;
    // In the order they arrive, before anything waits: what he says goes where the window last said, not where it says next.
    const watch = message.type === "core.watch" && this.usesCore(ws) ? watches(message) : undefined;
    // After a drop his Mac and its page both say it again, and he may have begun a conversation there since.
    if (watch && (watch.aim === undefined || watch.aim !== this.aimOf(ws)?.aim)) this.talksTo(ws, watch);
    // What he said before "stop everything" and hasn't started yet doesn't start.
    if (message.type === "request" && typeof message.text === "string" && stopsEverything(message.text) && (message.via === "typed" || message.final === true)
        && node && !this.wiped && this.usesCore(ws) && stopsOnce(this.core(), node, String(message.id).slice(0, 80).toLowerCase())) {
      for (const heard of this.hearing.values()) if (heard.waits) this.unhear(heard);
    }
    const ingress: RequestContext = {
      heard: message.type === "request" && message.via === "voice" && node && !this.wiped && typeof message.id === "string" && isRequestId(message.id) && typeof message.text === "string" && message.text.trim() && this.speaks(ws)
        ? this.hear(ws, message.id, message.text) : undefined,
      clarificationScope,
      prompt: clarificationScope ? this.clarifications.get(ws) : undefined,
      confirmation: message.type === "request" && this.waiting(ws) ? this.pendingConfirm?.id : undefined,
      admission: message.type === "request" && !requestReceipts ? this.trackLocal(node, message.id, conn)
        : message.type === "calendar.delete" || (message.type === "feed.act" && message.action === "rsvp") ? this.trackLocal(node, undefined, conn) : undefined,
    };
    ingress.halfHeard = message.type === "request" && message.via === "voice" && message.final !== true && (message.final === false || this.usesCore(ws))
      && typeof message.text === "string" && stopsEverything(message.text);
    if (message.type === "bots.change" || message.type === "bots.get") ingress.botLive = this.botLive(ws);
    if (message.type === "request" && !Object.hasOwn(message, "clarification")) {
      const negotiated = voiceConfirmations && message.via === "voice";
      if (Object.hasOwn(message, "voice_confirmation")) {
        ingress.voiceConfirmation = negotiated && message.final === true && typeof message.voice_confirmation === "string" ? message.voice_confirmation : "";
      } else if (negotiated) ingress.voiceConfirmation = null;
      if (!ingress.heard && typeof message.text === "string" && (message.via === "typed" || (message.via === "voice" && message.final === true))
          && (!ingress.prompt || !declines(message.text, [], false))) {
        ingress.withdrawal = this.withdrawal(ws, message.text, ingress);
      }
    } else if (message.type === "confirm.answer" && message.yes === false && node && !this.wiped && !(ws.readyState >= 2)
        && this.ctx.getWebSockets().includes(ws) && (message.source !== "spoken" || message.final === true)) {
      const remote = this.remoteHolds.get(message.id);
      if (remote?.requester === ws && remote.step.said === "send" && this.remoteLive(remote)) {
        ingress.withdrawal = { jobs: [], targets: [], remotes: [remote], release: pauseDispatch([remote]) };
      } else {
        const send = this.waiting(ws) && this.pendingConfirm?.id === message.id ? this.pendingSend(ws)
          : this.activeSends(node, ws).find((item) => item.id === message.id);
        if (send) ingress.withdrawal = { send, targets: [send], jobs: [], release: pauseDispatch([send]) };
      }
    }
    const handle = () => {
      const handled = this.handleMessage(ws, message, ingress);
      return ingress.admission || ingress.withdrawal || ingress.heard ? handled.finally(() => {
        if (!ingress.started) {
          if (ingress.heard && ingress.heard.run === undefined) {
            const { key, turn, next } = ingress.heard;
            this.hearing.delete(key);
            void turn.then(next);
          }
          ingress.admission?.finish();
          ingress.withdrawal?.release?.();
        }
      }) : handled;
    };
    if (!conn || !(RECEIPT_FRAMES.has(message.type) || (message.type === "request" && message.reserve === true))) return handle();
    const turn = (this.receiptOrder.get(conn) ?? Promise.resolve()).then(handle);
    const tail = turn.catch(() => {});
    this.receiptOrder.set(conn, tail);
    void tail.then(() => { if (this.receiptOrder.get(conn) === tail) this.receiptOrder.delete(conn); });
    return turn;
  }

  /** Resolves once every receipt frame this connection has sent so far is handled, so a pipelined run starts only after a Stop sent behind it. */
  async receiptsHandled(conn: string): Promise<void> {
    for (let tail = this.receiptOrder.get(conn); tail; tail = this.receiptOrder.get(conn)) await tail;
  }

  private handleMessage(ws: WebSocket, message: Inbound, ingress: RequestContext): Promise<void> {
    return handleInboundMessage(this, ws, message, ingress);
  }

  /** The shared threads, runs, issues and agents, whose tables are made the first time a client that negotiated them needs them. */
  core(): Core {
    if (this.shared) return this.shared;
    const core = this.shared = new Core(this.ctx.storage.sql, (work) => this.ctx.storage.transactionSync(work), () => this.coreWindows(), {
      online: () => [...this.ctx.getWebSockets().flatMap((ws) => this.reachable(ws) && attached(ws).runner || []), ...Object.keys(this.gated())],
      send: (runner, message) => {
        const connection = this.gated()[runner];
        if (connection) {
          const gate = this.runnerGate;
          if (!gate) return false;
          this.ctx.waitUntil(gate.send(runner, message).catch(() => false).then((sent) => { if (!sent && this.gated()[runner] === connection) this.runnerLeft(runner); }));
          return true;
        }
        const ws = this.runnerSocket(runner);
        return ws !== undefined && this.pushToSocket(ws, JSON.stringify(message));
      },
      placed: (run, workspace) => {
        this.runnerPlaced(run, workspace);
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
    this.callRecord = new CallRecord(core, this.recordLine(), (call, who, unsure) => this.didCall(rows.notCalled(call, who, unsure), call), (work) => this.ctx.waitUntil(work.catch((error) => console.error(JSON.stringify({ event: "phone_record_failed", error: error instanceof Error ? error.name : "error" })))));
    this.ctx.waitUntil(this.callRecord.catchUp().catch(() => console.warn(JSON.stringify({ event: "phone_record_late" }))));
    return core;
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

  /** The phone line as the shared record uses it, found again for each use so it stays right after the line restarts. */
  private recordLine(): RecordLine {
    /** The line is the owner's, so no other home may hear of its calls. */
    const line = async () => ((await this.ctx.storage.get<string>("homeName")) === OWNER && !this.wiped ? this.phoneLine() : undefined);
    /** A stop or a hold that gets lost lets a call go on, so it is tried again. */
    const surely = async (run: () => Promise<unknown>) => {
      for (const ms of [300, 1_000]) {
        try { return void await run(); } catch { await new Promise((resolve) => setTimeout(resolve, ms)); }
      }
      await run();
    };
    const ask = async (message: Record<string, unknown>) => await (await line())?.message({ id: "record", ...message } as unknown as PhoneMessage) as Record<string, unknown> | undefined;
    const send = async (message: Record<string, unknown>) => {
      const reply = await ask(message);
      return reply?.type === "error" ? String(reply.error) : undefined;
    };
    return {
      answer: async (call, yes, action) => {
        const error = await send({ type: "phone.call.answer", call, yes, action, consent: yes });
        if (error === undefined || error === "gone" || error === "not_found") return undefined;
        return { unsure: error === "phone_failed", why: error === "busy" ? "Remy was already on another call, so it didn't make this one." : error === "changed" ? "This call's details changed, so Remy didn't make it." : "Remy couldn't make this call. Try again in a minute." };
      },
      reply: async (call, question, text) => { await send({ type: "phone.call.reply", call, question, text }); },
      stop: (call) => surely(() => send({ type: "phone.call.stop", call })),
      stopRun: (run) => surely(async () => (await line())?.stopCalls({ request: run })),
      hold: (by) => surely(async () => (await line())?.hold(by)),
      open: async () => ((await ask({ type: "phone.get" }))?.phone as { calls: PhoneCall[] } | undefined)?.calls.filter(({ state }) => ["asking", "starting", "dialing", "live"].includes(state)) ?? [],
      look: async (call) => (await line())?.look(call),
    };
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

  /** His calendar and tasks as `agent` may see them: one given only some accounts never gets what another account's read left behind. */
  private plansFor({ connections }: CoreAgent): { calendar: Calendar; tasks: Tasks } {
    if (connections === "all") return { calendar: this.calendar, tasks: this.tasks };
    const scope = connections.map(({ app, key = "" }) => `${app}=${key}`).sort().join(",") || "none";
    const found = this.scopedPlans.get(scope) ?? { calendar: new Calendar(this.ctx.storage.sql, Date.now, scope), tasks: new Tasks(this.ctx.storage.sql, Date.now, scope) };
    this.scopedPlans.set(scope, found);
    return found;
  }

  /** What the shared core's agents get from this home: the same model client, memory, apps, calendar and tasks as Chat. */
  private agentHome(): AgentHome {
    const appsFor = async (job: Parameters<AgentHome["client"]>[0]) => {
      const apps = usesApps(job.agent) ? await this.apps((await this.coreSeat()).home) : undefined;
      return apps && new GrantedApps(apps, job.agent, job.readOnly);
    };
    const client: AgentHome["client"] = async ({ run, scheduled, his }, waiting) => {
      const { home, install } = await this.coreSeat();
      const watched = () => [...this.coreWindows()].some(({ logs }) => logs.includes(run.thread));
      return keysClient(this.env, install, undefined, undefined, this.budget(home, { waited: watched, progress: { handoff: false, steps: 0 } }), undefined,
        { ...this.inLine(install, () => (his || watched() ? RANK.first : scheduled ? RANK.later : RANK.asked)), ms: AGENT_CALL_MS, waiting, family: "core", work: run.root });
    };
    return {
      model: this.env.MODEL,
      timeZone: () => this.seat?.timeZone ?? "America/Los_Angeles",
      note: ({ run }) => (this.aloud.has(run.id) ? VOICE_NOTE : ""),
      planning: (plan) => planGuide(this.core(), plan),
      client,
      memory: async ({ text }) => {
        const facts = await this.memoryFor((await this.coreSeat()).home).context(text);
        return facts && untrusted("memory", facts);
      },
      calls: (job) => this.callsFor(job) !== undefined,
      tools: async (job, turn, ask) => {
        const { agent, readOnly } = job;
        const { home, timeZone } = await this.coreSeat();
        // Nothing here can start or change anything, whatever this agent may do elsewhere.
        if (job.plan) return [...memoryTools(this.memoryFor(home), turn).filter(({ name }) => name === "recall"), ...workTools(this.core(), job, ask).filter(({ name }) => name === "look"), draftTool(this.core(), job.plan, job.run)];
        turn.learning = (await this.ctx.storage.get<boolean>("learning")) !== false;
        const apps = await appsFor(job);
        const by = { ...rows.coreBy(agent, job.run, this.core().store), gone: this.gone() };
        turn.reaches = (action) => this.reaches(action);
        turn.acted = (action, app, result, id = crypto.randomUUID()) => { if (app) this.agentDid(id, action, app, result, by); };
        const plans: Plans = {
          ...this.plansFor(agent), timeZone,
          cloud: async (calendar) => agent.connections === "all" ? (calendar ? this.cloudReads(home, true, undefined, turn.abort.signal) : this.cloud(home, undefined, turn.abort.signal))
            : apps ? { apps: (await apps.connected()).map(({ slug }) => slug), run: (tool, args) => apps.execute(tool, args, turn.abort.signal) } : { apps: [] },
          changed: (item, what, thing) => {
            this.did(rows.planned(what, item, this.undos.peek(item.id), thing), by);
            for (const ws of this.ctx.getWebSockets()) if (this.reachable(ws)) this.ctx.waitUntil(this.changed(ws, home, timeZone, item, [what]));
          },
          failed: (...failure) => this.did(rows.notPlanned(...failure), by),
          ...(this.changesEvents(job) ? { events: { edits: this.eventEdits, ask, run: job.run.id, quiet: agent.kind === "remy" && !job.scheduled, save: (edit) => this.eventByAgent(job, edit, turn.abort.signal) } } : {}),
        };
        const desk = may(agent, "mail") ? this.mailDeskFor(home) : undefined;
        const mail = desk && gmailTool(desk, agent.connections, { given: this.handedMail(job.run), readOnly, ask, signal: turn.abort.signal, drafts: turn.drafts,
          drafted: ({ account, to, subject }) => this.did(rows.acted(crypto.randomUUID(), { tool: "GMAIL_CREATE_EMAIL_DRAFT", arguments: { to, subject } }, undefined, { ok: true }), { ...by, from: [account], key: undefined }) });
        return [
          askHimTool(ask),
          ...(may(agent, "memory") ? memoryTools(this.memoryFor(home), turn).filter(({ name }) => name === "recall" || (name === "remember" && !readOnly)) : []),
          ...(may(agent, "memory") && !readOnly ? [forgetTool(this.memoryFor(home), ask)] : []),
          ...[...(readOnly ? [] : planTools(plans, turn)), ...planReads(plans, turn, readOnly, agent.glance)].filter(({ name }) => may(agent, name === "add_event" || name === "agenda" ? "calendar" : "tasks")),
          ...(apps ? [appsTool(apps, turn, undefined)] : []),
          ...(mail ? [mail] : []),
          ...this.agentCalls(job, turn),
          ...(may(agent, "web") && this.env.WEB_SEARCH_SOURCES === "on" ? [this.shortlistFor(job, turn, home, timeZone, () => client(job, () => {}))] : []),
          ...workTools(this.core(), job, ask), ...remindTools(this.core(), job, timeZone),
        ];
      },
      act: async (job, action, signal) => {
        const { home, timeZone } = await this.coreSeat();
        const desk = action.tool === MAIL_SEND ? await this.homeMailDesk() : undefined;
        if (action.tool === REMY_EVENT) return this.eventByAgent(job, action.arguments as unknown as EventEdit, signal);
        const apps = [REMY_FORGET, REMY_CORE, MAIL_SEND].includes(action.tool) ? undefined : await appsFor(job);
        // All that is awaited comes first, so no delete can fall between this check and what the yes changes.
        if (signal?.aborted) return { ok: false, text: "It was stopped before it was done." };
        if (action.tool === REMY_FORGET) {
          if (!may(job.agent, "memory") || job.readOnly) return { ok: false, text: `${job.agent.name} can't change what Remy remembers any more.` };
          const gone = await this.memoryFor(home).forget(action.arguments.ids as number[]);
          return { ok: true, text: `Forgot ${gone.length}.` };
        }
        if (action.tool === REMY_CORE) return actOnCore(this.core(), job, action.arguments as unknown as CoreCommand);
        if (action.tool === MAIL_SEND) {
          if (!desk) return { ok: false, text: "Failed: Mail is off." };
          const mail = action.arguments as Partial<MailOut>;
          const { key = crypto.randomUUID(), account = "", to = [], subject = "" } = mail;
          const by = rows.coreBy(job.agent, job.run, this.core().store);
          this.recorded((record) => record.claim(`mail:${key}`, { ...by, key: rows.keyOf({ ...mail, key: action.tool, seen: undefined }) }));
          const result = await sendApproved(desk, may(job.agent, "mail") && !job.readOnly ? job.agent.connections : [], action.arguments, signal);
          if (!result.ok && !result.unsure && !signal?.aborted) this.did(rows.mailed({ ...mail, key, account, to, subject, at: Date.now(), state: "failed" }), { ...by, gone: this.gone() });
          this.agentActivity({ id: `mail:${key}`, at: Date.now(), app: "gmail", undoable: false, afterYes: true,
            text: `${result.ok ? "Sent" : result.unsure ? "Not confirmed" : "Not sent"}: email to ${to.join(", ")}${subject ? `, "${subject}"` : ""}` }, { agent: job.agent.id, thread: job.run.thread });
          if (result.ok && !mail.thread) this.ctx.waitUntil(this.lookForMail(home, true).catch((error) => console.warn(JSON.stringify({ event: "mail_news_failed", ...feedFailure(error) }))));
          return result;
        }
        if (!apps) return { ok: false, text: `${job.agent.name} can't use his apps any more.` };
        const by = { ...rows.coreBy(job.agent, job.run, this.core().store), gone: this.gone() };
        const result = await settle(this.local(action, { home, apps: apps as unknown as ComposioApps, signal, receipt: (item) => this.agentActivity(item, by), did: (entry) => this.did(entry, by) }) ?? apps.run(action, signal));
        const app = this.receipted(action) ? undefined : await apps.appOf(action.tool).catch(() => undefined);
        if (app) this.agentDid(crypto.randomUUID(), action, app, result, by);
        if (result.ok) this.ctx.waitUntil(this.agentChanged(home, timeZone, action).catch((error) => console.warn(JSON.stringify({ event: "agent_change_push_failed", ...feedFailure(error) }))));
        return result;
      },
      answers: async ({ agent, readOnly }, action, signal) => {
        const { thread_id: thread, recipient_email, extra_recipients, cc, bcc } = action.arguments;
        const apps = gmailId(thread) ? await this.apps((await this.coreSeat()).home) : undefined;
        if (!apps || !gmailId(thread)) return undefined;
        const near = AbortSignal.any([signal, AbortSignal.timeout(CONVERSATION_MS)]);
        const id = await (async () => (action.account ?? await new GrantedApps(apps, agent, readOnly).route(action.tool, action.arguments))?.id ?? await apps.connectedAccount("gmail", near))().catch(() => undefined);
        if (!id) return undefined;
        const its = await mailWords((tool, args, signal) => apps.execute(tool, args, signal, { app: "gmail", id }), thread, near).catch(() => ({ subject: "", messages: [], seen: [] }));
        return { account: { app: "gmail", id }, seen: its.seen, ...answersMail(await connectionKey("gmail", id), thread, its, addresses([recipient_email, extra_recipients, cc, bcc].flat()).map((one) => one.email)) };
      },
      wait: (work) => this.ctx.waitUntil(work),
      wake: (at) => {
        if (this.coreWakeAt > Date.now() && this.coreWakeAt <= at) return;
        this.coreWakeAt = at;
        this.ctx.waitUntil((async () => {
          const set = await this.ctx.storage.getAlarm();
          if (set === null || set > at) await this.ctx.storage.setAlarm(at);
        })());
      },
      due: ({ old_bot, schedule }, at) => { if (old_bot && schedule) ranHere(this.ctx.storage.sql, old_bot, this.bots.ran(old_bot, localDay(at, schedule.time_zone))); },
      schedules: this.env.BOT_SCHEDULES === "on",
    };
  }

  /** What an agent changed in his mail or calendar is read again, as after a yes in Chat, so what no longer waits for him leaves. */
  private async agentChanged(home: string | undefined, timeZone: string, action: AppAction): Promise<void> {
    if (this.wiped || appRead(action.tool, action.arguments)) return;
    const app = action.tool === REMY_BULK ? String(action.arguments.app ?? "") : action.tool.split("_")[0].toLowerCase();
    if (app === "gmail") {
      await this.mailSentBy(home, action);
      return this.mailChanged(home);
    }
    if (app !== "googlecalendar") return;
    const key = action.account ? await sha256(action.account.id) : (await this.cloudReads(home)).google?.key;
    if (key) await this.feed.moved("googlecalendar", key);
    this.calendar.invalidate(app);
    await this.feedChanged(home);
    await Promise.all(this.ctx.getWebSockets().filter((ws) => this.reachable(ws)).map((ws) => this.changed(ws, home, timeZone, undefined, ["calendar"])));
  }

  private shortlistFor(job: Parameters<AgentHome["client"]>[0], turn: Turn, home: string | undefined, timeZone: string, client: () => Promise<OpenAI>): Tool {
    const { run, agent } = job;
    const model = job.model ?? this.env.MODEL;
    const id = `res_${run.id}_${turn.callId}`;
    return shortlistTool({
      look: async (wanted) => shortlist(await client(), model, wanted, Date.now(), timeZone, turn.abort.signal, (reply) => void this.core().change(({ store }) => {
        const now = store.get("run", run.id);
        if (now) store.set("run", now, { usage: sum(now.usage, usageOf(model, reply)) });
      })),
      keep: (title, found) => void this.core().change((work) => {
        const { thread } = work.going(run.id);
        work.store.add("result", { id, kind: "shortlist", title, shortlist: found, run: run.id, thread });
        work.store.append(thread, { type: "result", result: id }, run.id);
      }),
      made: () => this.core().store.get("result", id)?.shortlist,
      his: async (store) => {
        const facts = may(agent, "memory") ? await this.memoryFor(home).recall("Amazon store", 40).catch(() => []) : [];
        return namesStore(store, hisWords(this.core().store, run), agent.instructions, facts.filter((fact) => !fact.fromNote).map(({ text }) => text));
      },
    });
  }

  /** Remy's phone, for work Remy itself does and he can see: not a bot's, a schedule's, a helper's or read-only work. */
  private callsFor({ agent, run, scheduled, readOnly }: Parameters<AgentHome["client"]>[0]) {
    return agent.id === REMY_AGENT && !run.parent && !scheduled && !readOnly && this.seat?.home === OWNER ? this.phoneLine() : undefined;
  }

  private agentCalls(job: Parameters<AgentHome["client"]>[0], turn: Turn): Tool[] {
    const line = this.callsFor(job);
    if (!line) return [];
    const { run, text } = job;
    const { store } = this.core();
    // His message and the run it starts are saved as one, next to each other. What Chat or an agent wrote for this run isn't his word for a call.
    const [start] = store.events(run.thread, { run: run.id, after: 0, limit: 1 }).events;
    const [asked] = start ? store.events(run.thread, { before: start.seq, limit: 1 }).events : [];
    const his = asked?.body.type === "message" && asked.body.from === "me" && asked.body.text === text;
    const wrote = () => this.wroteTo(run);
    const more = wrote(), added = more.length;
    // Neither is what he asked before he added something, nor anything he isn't known to have typed: the microphone may have heard someone else.
    turn.tapOnly = added > 0 || !his || asked.body.type !== "message" || !asked.body.typed;
    turn.canDispatch = () => !turn.abort.signal.aborted;
    const request = `${run.id}:${added}`;
    const wants = [...(his ? [{ text, at: asked.at }] : []), ...more].filter((one) => asksForResult(one.text)).at(-1)?.at;
    const stop = callStop(more.at(-1)?.text ?? (his ? text : ""));
    turn.calls = {
      propose: async (errand) => {
        const result = await line.propose({ ...errand, request, run: run.id, called: calledAs([text, ...more.map((one) => one.text)], errand.called), began: start?.at, wants, asked: errand.asked && wrote().length === added && Date.now() - asked.at < STALE_ASK_MS });
        if ("refused" in result) return result;
        this.callRecord?.made(result.call);
        if (wrote().length === added || result.call.state !== "starting") return result;
        await line.hold(request);
        return { call: { ...result.call, state: "asking", starts_at: undefined } };
      },
      // After that, a "don't call me" he said since may be forgotten.
      callHim: async (brief, at) => Date.now() - asked.at < ASKED_MS ? line.callHim(brief, at, request) : { refused: "He asked for that too long ago. He has to ask again." },
      stop: async () => { await line.stopCalls({ request }); },
      // Only the last thing he wrote, so a correction takes an earlier "stop" back.
      ...(stop ? { stopAsked: async () => { const never = this.yetToCall(stop), stopped = await line.stopCalls({ ...stop, never }); return { stopped, never: false, ...(stopped.length ? {} : await this.leftOf(line, stop, never)) }; } } : {}),
    };
    return callTools(turn.calls, turn).filter(({ name }) => name !== "call_him" || !turn.tapOnly);
  }

  /** Whether what he just said is for a thread, settled as it arrives. Undefined when it is for Chat. */
  private hear(ws: WebSocket, id: string, text: string): Hearing | undefined {
    const { conn, node = "" } = attached(ws);
    const said = id.toLowerCase(), key = `${node}:${said}`;
    const known = this.hearing.get(key), { to, aim } = this.aimOf(ws) ?? {};
    const taken = known ? { thread: known.thread, first: false } : takes(this.core(), node, said, text, to, (thread) => [...this.hearing.values()].some((other) => other.waits && other.thread === thread), this.hasPhone(ws));
    if (!taken) return undefined;
    // What he says next goes there too, until the window says otherwise. Words sent again come right behind where he said them.
    if (taken.thread !== to && (taken.first || (aim !== undefined && typeof to !== "string"))) this.talksTo(ws, { to: taken.thread, aim });
    if (known) return Object.assign(known, { conn });
    const heard: Hearing = { key, said, thread: taken.thread, abort: new AbortController(), node, conn, waits: true, turn: this.heard, next: () => {} };
    this.heard = new Promise((resolve) => { heard.next = resolve; });
    this.hearing.set(key, heard);
    return heard;
  }

  /** Stops one spoken request: for good when its words haven't reached the thread, else the run that took them. */
  unhear(heard: Hearing): void {
    heard.abort.abort();
    if (heard.waits && !this.wiped) drops(this.core(), heard.node, heard.said);
  }

  private aimOf(ws: WebSocket): Aim | undefined {
    const { node, talk } = attached(ws);
    return talk ?? this.ctx.storage.kv.get<Aim>(`talk:${node ?? ""}`);
  }

  /** Where an install's window says his words go, also for what he says before it is back after a reconnect. */
  private talksTo(ws: WebSocket, talk: Aim): void {
    const { node, appVoice } = attached(ws);
    ws.serializeAttachment({ ...attached(ws), talk });
    if (node && appVoice && !this.wiped) this.ctx.storage.kv.put(`talk:${node}`, talk);
  }

  /** Puts what he said into its conversation, one after another as he said them, and answers so it can be read to him. */
  async hears(ws: WebSocket, id: string, text: string, hearing: Hearing, start: Promise<unknown>, live: () => boolean): Promise<void> {
    const started = Date.now(), { said: key, node, abort } = hearing;
    let heard: Heard | undefined;
    try {
      await hearing.turn;
      await start;
      await this.takeSeat(ws);
      if (this.wiped) return;
      if (!live() || !this.receiptOpen(id) || !this.receiptDispatch(id)) this.unhear(hearing);
      hearing.waits = false;
      if (passportNumberInput(text)) drops(this.core(), node, key, PASSPORT_WITHHELD);
      const answer = said(this.core(), {
        id: key, text, node, aloud: this.aloud, stop: abort.signal, gone: () => this.wiped,
        shows: (thread) => {
          const to = this.reach(ws) ?? ws;
          to.serializeAttachment({ ...attached(to), coreLogs: [...(attached(to).coreLogs ?? []).filter((log) => log !== thread), thread].slice(-8) });
        },
      });
      hearing.next();
      heard = await answer;
    } catch (error) {
      console.error(JSON.stringify({ event: "said_failed", error: error instanceof Error ? error.name : "error" }));
      heard = { state: "error", text: "Remy hit an error on its side. Look in the conversation before you ask again." };
    } finally {
      hearing.waits = false;
      hearing.next();
    }
    if (!heard || this.wiped) return;
    this.receiptDone(id, abort.signal.aborted ? "stopped" : heard.state === "error" ? "error" : "done");
    const to = this.reach(ws);
    if (!to || to.readyState >= 2 || !this.speaks(to)) return;
    to.send(JSON.stringify({ type: "reply", id, text: heard.text, state: heard.state, ms: Date.now() - started, actions: [], ...(heard.state === "error" ? { history: false } : {}) }));
  }

  /** Whether this window works with threads and may say what he spoke, so an answer from a thread can reach it. */
  speaks(ws: WebSocket): boolean {
    return attached(ws).appVoice === true && this.usesCore(ws);
  }

  /** The email conversations he handed to whoever does this run: the one its thread is about, then those linked to its issue. */
  private handedMail(run: CoreRun): MailGiven[] {
    const { store } = this.core();
    const about = store.get("thread", run.thread)?.about;
    const links = (run.issue ? store.get("issue", run.issue)?.links : undefined) ?? [];
    const given = [...(about?.kind === "mail" && about.account ? [{ account: about.account, thread: about.id }] : []),
      ...links.flatMap((link) => link.kind === "mail" ? [{ account: link.account, thread: link.thread }] : [])];
    return given.filter((one, at) => given.findIndex((other) => other.account === one.account && other.thread === one.thread) === at);
  }

  /** An agent's change in one of his apps, done or not, for What Remy did. */
  private agentDid(id: string, action: AppAction, app: App, result: { ok: boolean; text: string; data?: unknown; unsure?: boolean }, by: ReturnType<typeof rows.coreBy> & rows.By): void {
    this.ctx.waitUntil(this.didAct(id, action, app, result, by));
    this.agentActivity({ id, at: Date.now(), ...receipt(action, app, result) }, by);
  }

  private agentActivity(item: ActivityItem, { agent, thread }: { agent: string; thread: string }): void {
    for (const ws of this.coreSockets()) this.pushToSocket(ws, JSON.stringify({ type: "activity", item: { ...item, agent, thread } }));
  }

  /** The runners connected through the gate, each with its last hello, kept so a restart still knows them. */
  private gated(): Record<string, string> { return (this.runnerGate && this.ctx.storage.kv.get<Record<string, string>>(RUNNERS_CONNECTED)) ?? {}; }

  runnerLeft(runner: string): void {
    const { [runner]: known, ...rest } = this.gated();
    if (known) this.ctx.storage.kv.put(RUNNERS_CONNECTED, rest);
    if (!this.wiped && this.coreOn) this.core().runners.gone(runner);
  }

  async runnerAdded(runner: string, name: string, kind: CoreRunner["kind"]): Promise<void> {
    if (this.wiped || !this.runnerGate) throw new Error("runners are off");
    if (this.core().runners.added(runner, name, kind)) await this.announce(`${name} was added to your home. It can now do coding work for you.`);
  }

  async runnerSays(runner: string, kind: CoreRunner["kind"], message: RunnerInbound): Promise<boolean> {
    if (this.wiped || !this.runnerGate || !(await this.allow("runner"))) return false;
    if (message.type === "runner.hello") this.ctx.storage.kv.put(RUNNERS_CONNECTED, { ...this.gated(), [runner]: crypto.randomUUID() });
    else if (!this.gated()[runner]) return false;
    this.core().runners.handle(runner, kind, message);
    return true;
  }

  async runnerDropped(runner: string): Promise<void> { this.runnerLeft(runner); }

  /** An install of his is out of his home for good, so nothing more comes of what it was working on. */
  retired(node: string): void {
    if (!this.wiped && this.coreOn) this.core().runners.removed(runnerOf(node));
  }

  /** Where each gated runner's work is going on: the first place its own run names, which it can't change after that. */
  private runnerPlaces(): Record<string, RunnerPlace> { return this.ctx.storage.kv.get<Record<string, RunnerPlace>>(RUNNER_PLACES) ?? {}; }

  private runnerWorks(runner: string, id: string): CoreRun | undefined {
    const run = this.wiped ? undefined : this.core().store.get("run", id);
    return run?.runner === runner && run.sent && isActive(run) && !run.stopping ? run : undefined;
  }

  private runnerPlaced({ id, runner }: CoreRun, { repo, branch, base }: { repo?: string; branch?: string; base?: string }): void {
    if (!runner?.startsWith(GATED) || !repo || !branch || !base) return;
    const places = this.runnerPlaces();
    if (places[id] || !this.runnerWorks(runner, id)) return;
    const going = Object.entries(places).filter(([other]) => { const run = this.core().store.get("run", other); return run && isActive(run); });
    this.ctx.storage.kv.put(RUNNER_PLACES, { ...Object.fromEntries(going), [id]: { repo, branch, base } });
  }

  /** What the home has on record for one run's Git, or why it gets none. The branch is the runner's word, and never one that work starts from. */
  private runnerMay(runner: string, id: string): { repo: string; branch: string; access: "read" | "write" } | RunnerRefusal {
    const { store } = this.core();
    const run = this.runnerWorks(runner, id);
    if (!run) return { status: 404, detail: "Remy isn't running that." };
    const place = this.runnerPlaces()[id];
    // Its first report says where, and may still be on the way.
    if (!place) return { status: 503, detail: "Remy doesn't know the branch yet." };
    const thread = store.need("thread", run.thread);
    const repo = thread.project && store.get("project", thread.project)?.repos.find((one) => one.repo.toLowerCase() === place.repo.toLowerCase());
    if (!repo) return { status: 403, detail: "That repository isn't in this project." };
    if ([place.base, thread.base, repo.default_branch].includes(place.branch)) return { status: 403, detail: "Work goes on a branch of its own." };
    return { repo: repo.repo, branch: place.branch, access: run.access ?? "read" };
  }

  /** What the gateway beside a runner may do with Git for one run, asked before every push. */
  async runnerGit(runner: string, id: string, refused: boolean): Promise<RunnerGrant> {
    const may = this.runnerMay(runner, id);
    if ("status" in may) return may;
    const github = this.gitHub(await this.ctx.storage.get<string>("homeName"));
    if (!github) return { status: 403, detail: "Connect GitHub in Remy first." };
    const live = () => !this.wiped && this.core().store.get("runner", runner) !== undefined;
    const reply = await github.answer({ type: "github.token", id, repository: may.repo, ...(refused ? { refused: true } : {}) }, { node: runner, live, git: may.access });
    // He may have stopped it or changed the project while GitHub answered.
    const still = this.runnerMay(runner, id);
    if ("status" in still) return still;
    if (still.repo !== may.repo) return { status: 503, detail: "The project just changed." };
    if (typeof reply.token !== "string") return { status: reply.error === "unavailable" || reply.error === "rate_limited" ? 503 : 403, detail: String(reply.detail) };
    return { ...still, token: reply.token, expiresAt: Date.parse(String(reply.expires_at)) };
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

  async coreMessage(ws: WebSocket, message: CoreInbound): Promise<void> {
    const { core, node } = attached(ws);
    const refuse = (error: string) => ws.send(JSON.stringify({ type: "error", id: message.id, error, code: "refused" }));
    if (!core || !node || this.wiped || !this.coreOn) return refuse("Update Remy to use this.");
    if (!this.mayApprove(ws)) {
      console.warn(JSON.stringify({ event: "yes_refused", reason: "unkeyed", type: message.type }));
      return refuse("device_key_required");
    }
    if (message.type === "core.change" && message.command?.op === "request.answer" && !(await this.admitted(ws, true))) return refuse("Remy couldn't check this device. Try again in a moment.");
    if (this.wiped || ws.readyState >= 2) return;
    await this.takeSeat(ws);
    const started = Date.now();
    let reply: CoreOutbound;
    try {
      if (message.type === "core.get" && message.query?.op === "open" && !copied(this.core().store.sql)) this.takeOldBots();
      reply = message.type === "core.fetch" ? await this.core().fetch(message) : this.core().handle(message, node);
    } catch (error) {
      console.error(JSON.stringify({ event: "core_failed", type: message.type, error: error instanceof Error ? error.name : "error" }));
      reply = { type: "error", id: message.id, error: "Remy hit an error on its side, and nothing was changed. Try again.", code: "refused" };
    }
    if (message.type === "core.watch" && reply.type === "core") {
      ws.serializeAttachment({ ...attached(ws), coreLogs: message.logs });
      for (const line of this.lines.values()) line.look();
    }
    const ms = Date.now() - started;
    if (ms > 100) console.warn(JSON.stringify({ event: "core_slow", type: message.type, ms }));
    ws.send(JSON.stringify(reply));
    if (message.type === "core.watch" && reply.type === "core") for (const live of this.core().written(message.logs)) ws.send(JSON.stringify({ type: "core.live", ...live }));
    if (message.type === "core.get" && reply.type === "core" && (message.query.op === "open" || message.query.op === "sync")) {
      for (const live of this.core().agents!.doing()) ws.send(JSON.stringify({ type: "core.live", ...live }));
    }
  }

  /** A task's lookup while it's fresh: kept in storage for ERRAND_KEEP_MS, so a restart doesn't pay for it again. */
  async errandFor(key: string): Promise<Errand | undefined> {
    const found = (await this.ctx.storage.get<Record<string, Errand>>("errands"))?.[key];
    return found && (found.facts.length || found.options.length) && Date.now() - found.checked_at < ERRAND_KEEP_MS ? found : undefined;
  }

  /** The Home window's requests: the chat transcript, connected apps, the feed, confirms, the Memory page, the calendar and tasks. */
  async window(ws: WebSocket, message: WindowInputMessage,
    { withdrawal, admission, botLive }: Pick<RequestContext, "withdrawal" | "admission" | "botLive"> = {}, inventoryRequest?: { order: number; generation: number }): Promise<void> {
    const send = (reply: Record<string, unknown>) => ws.send(JSON.stringify(reply));
    const { home, install, node, timeZone = "America/Los_Angeles" } = (ws.deserializeAttachment() ?? {}) as Partial<Attachment>;
    const mailActions = attached(ws).mailActions === true;
    const generation = this.updateGeneration;
    const inventory = attached(ws).updateInventory;
    let openMail: OpenMail[] = [];
    const feedForWindow = async (kinds?: string[], reportFailure = false, retry = false, includeContacts = false, digest = !kinds?.length && attached(ws).digest === true) => {
      const { gmailCurrent, open = [], ...feed } = await this.feedNow(home, timeZone, kinds, reportFailure, mailActions, retry, attached(ws).bots, includeContacts, digest);
      openMail = open;
      if (this.gmailUnlinks || gmailCurrent?.() === false || generation !== this.updateGeneration || (inventory && inventory !== attached(ws).updateInventory)) {
        delete feed.updates;
        feed.updates_discarded = true;
      } else if (mailActions && inventory && gmailCurrent && message.type === "feed.get" && !kinds?.length && !feed.updates_discarded
        && !feed.partial?.includes("gmail") && this.gmailInventory) {
        this.updateReads.set(ws, { generation, inventory, keys: this.gmailInventory.keys });
      }
      return this.withSaved(feed);
    };
    const open = OPEN_WINDOW.has(message.type)
      || (message.type === "feed.act" && message.action !== "done")
      || (message.type === "run.review" && message.keep !== false);
    if ((!open && !this.mayApprove(ws)) || (KEYED_ALWAYS.has(message.type) && attached(ws).keyed !== true)) {
      console.warn(JSON.stringify({ event: "yes_refused", reason: "unkeyed", type: message.type }));
      return send({ type: "error", id: message.id, error: "device_key_required" });
    }
    const ctx: WindowContext = {
      ws, send, home, install, node, timeZone, mailActions, generation, inventory,
      withdrawal, admission, botLive, inventoryRequest, getOpenMail: () => openMail, feedForWindow,
    };
    switch (message.type) {
      case "history.get": case "history.delete": case "weather.get": case "place.set":
      case "quick.pin": case "quick.remove": case "memory.list": case "memory.remember":
      case "memory.update": case "memory.forget": case "memory.learning": case "did.get":
        return handleMemoryWindow(this, ctx, message);
      case "devices.list": case "devices.link": case "devices.join.answer":
      case "runners.invite": case "runners.remove": case "device.remove":
        return handleDevicesWindow(this, ctx, message);
      case "calendar.get": case "calendar.find": case "calendar.create": case "calendar.update":
      case "calendar.delete": case "event.rsvp": case "event.open": case "event.save":
      case "event.delete": case "calendar.show": case "tasks.get": case "tasks.create":
      case "tasks.update": case "tasks.complete": case "task.errand": case "task.help":
        return handleCalendarWindow(this, ctx, message);
      case "apps.list": case "apps.catalog": case "apps.connect": case "apps.remove":
      case "apps.disconnect": case "scan.status": case "scan.retry":
      case "github.status": case "github.connect": case "github.disconnect": case "github.token":
      case "whoop.status": case "whoop.connect": case "whoop.disconnect": case "whoop.day":
      case "usage.get": case "billing.open":
        return handleAppsWindow(this, ctx, message);
      case "feed.get": case "feed.act": case "feed.draft": case "feed.find":
      case "feed.detail": case "feed.send": case "feed.mutes": case "feed.unmute":
        return handleMailWindow(this, ctx, message);
      case "bots.get": case "bots.change": case "confirm.answer": case "activity.undo":
      case "run.review": case "suggestions.get": case "suggestion.act":
      case "suggestion.feedback": case "suggestions.settings": case "catchup.get":
        return handleCoreWindow(this, ctx, message);
    }
  }

  directory() {
    return this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName("directory"));
  }

  /** Every install bound to this home, with the name and kind it last said, whether it's online, and when it last was. */
  async deviceList(home: string, gone?: WebSocket): Promise<HomeDevice[]> {
    const installs = await this.directory().homeInstalls(home);
    const seen = (await this.ctx.storage.get<Record<string, Seen>>(NODES_SEEN)) ?? {};
    const online = new Set(this.ctx.getWebSockets().filter((ws) => ws !== gone && !this.prunedPushSockets.has(ws) && !(ws.readyState >= 2))
      .map((ws) => attached(ws)).filter((it) => it.kind && it.node).map((it) => it.node));
    return installs.map(({ install, at, kind }) => {
      const known = seen[install];
      const said = known?.kind ?? (kind as Kind | null) ?? undefined;
      const up = online.has(install);
      return { id: install, ...(said ? { kind: said } : {}), name: known?.name ?? (said ? KIND[said].label : "New device"), ...(known?.computer ? { computer: known.computer } : {}), linked_at: at, online: up, ...(!up && known?.seen ? { seen_at: known.seen } : {}) };
    });
  }

  pushToSocket(ws: WebSocket, frame: string): boolean {
    if (this.prunedPushSockets.has(ws)) return false;
    if (!(ws.readyState >= 2) && this.ctx.getWebSockets().includes(ws)) {
      try { ws.send(frame); return true; } catch {}
    }
    const closeCode = ws.readyState >= 2 ? null : 1011;
    console.warn(JSON.stringify({ event: "socket_push_pruned", close_code: closeCode }));
    this.ctx.waitUntil(this.socketDeparted(ws));
    if (closeCode !== null) {
      try { ws.close(closeCode, "push failed"); } catch {}
    }
    return false;
  }

  /** Sends every device the home's list as it now stands; `gone` is a socket that is closing, `except` one answered already. */
  async pushDevices(gone?: WebSocket, except?: WebSocket): Promise<void> {
    const sockets = this.ctx.getWebSockets().filter((ws) => ws !== gone && !this.prunedPushSockets.has(ws) && attached(ws).kind);
    const home = sockets.map((ws) => attached(ws).home).find(Boolean);
    if (!home) return;
    const devices = await Promise.resolve().then(() => this.deviceList(home, gone)).catch(() => null);
    if (!devices) return;
    for (const ws of sockets) if (ws !== except) this.pushToSocket(ws, JSON.stringify({ type: "devices", devices: mine(devices, attached(ws).node) }));
  }

  pcJoinKey(ws: WebSocket): string | undefined {
    const { keyed, registeredKey, kind, pcJoinIssuer, install, home } = attached(ws);
    return this.env.PC_SIGN_IN === "on" && pcJoinIssuer && keyed && kind && install && home ? registeredKey : undefined;
  }

  /** A join waiting on device `ask.by`'s Allow (src/links.ts): every socket of that device is asked. One that is offline is asked when it connects. */
  async joinAsk(ask: JoinOffer, pcKey?: string): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) {
      if (attached(ws).node !== ask.by || !attached(ws).kind) continue;
      if (PC_JOIN_ID.test(ask.link) && (!pcKey || this.pcJoinKey(ws) !== pcKey || attached(ws).home !== ask.home)) continue;
      this.pushToSocket(ws, JSON.stringify(joinMessage(ask)));
    }
  }

  /** A device came online: it's asked about any join still waiting on it, and every device hears the new list. */
  async online(ws: WebSocket, node: string): Promise<void> {
    const key = this.pcJoinKey(ws);
    const pcKey = key && await this.admitted(ws, true) ? key : undefined;
    const asks = await Promise.resolve().then(() => this.directory().linkAsks(node, pcKey)).catch(() => [] as JoinOffer[]);
    for (const ask of asks) {
      if (PC_JOIN_ID.test(ask.link) && (!pcKey || this.pcJoinKey(ws) !== pcKey || attached(ws).home !== ask.home)) continue;
      this.pushToSocket(ws, JSON.stringify(joinMessage(ask)));
    }
    await this.pushDevices();
  }

  /** Every live suggestion, best first, leaving out any whose feed item he has already dealt with. */
  openSuggestions(ws?: WebSocket, order: "inbox" | "briefing" = "inbox") {
    const appOnly = ws && attached(ws).appOnly;
    const suggestions = this.suggestions.open(Date.now(), (item) => this.feed.hidden(item),
      (suggestion) => this.visibleSuggestion(suggestion.rule.id, !ws || attached(ws).mailActions === true)
        && (suggestion.rule.id !== CALENDAR_CONNECT_RULE.id || !ws || this.connectScanCapable(attached(ws)))
        && (this.outlookMailEnabled() || !suggestion.source?.some((source) => source.app === "outlook")), order);
    const calendar = new Set(suggestions.filter(({ rule }) => rule.id === CALENDAR_CONNECT_RULE.id)
      .map(({ id }) => id.slice(CALENDAR_CONNECT_RULE.id.length + 1)));
    return suggestions.filter(({ event }) => !event || !calendar.has(event)).flatMap((suggestion) => {
      if (!suggestion.mail_actions) return [suggestion];
      const done = this.mail.done(suggestion.id);
      const mail_actions = suggestion.mail_actions.filter(({ kind }) => !done.has(kind) && !(appOnly && (kind === "reminder" || kind === "check_in_reminder")));
      return mail_actions.length || !suggestion.mail_actions.length ? [{ ...suggestion, mail_actions }] : [];
    });
  }

  visibleSuggestion(rule: string, mailActions: boolean): boolean {
    return mailActions ? rule !== "gmail.reply" : !isMailRule(rule);
  }

  /** The connected apps, and a runner for the calendar's and tasks' own reads and writes; none without Composio. */
  async cloud(home: string | undefined, canDispatch?: () => boolean, signal?: AbortSignal): Promise<{ apps: string[]; run?: Execute }> {
    const apps = await this.apps(home, true, canDispatch);
    if (!apps) return { apps: [] };
    return { apps: (await apps.connected()).map((app) => app.slug), run: (tool, args) => apps.execute(tool, args, signal) };
  }

  async cloudReads(home: string | undefined, checkCalendar = true, canDispatch?: () => boolean, signal?: AbortSignal,
    preferredCalendar?: string, requireSelectedCalendar = false): Promise<{
    apps: string[]; feedApps: string[]; run?: Execute; gmail: MailSource[]; gmailCurrent?: () => boolean; outlook?: MailSource[]; google?: GoogleCalendarRoute; calendarUnavailable?: boolean;
  }> {
    const current = this.feed.current();
    const unchanged = () => current();
    const check = this.mailboxCheck(home);
    const read = this.gmailInventoryRead;
    const generation = this.updateGeneration;
    const client = await this.apps(home, true, canDispatch);
    if (!client) return { apps: [], feedApps: [], gmail: [], gmailCurrent: () => generation === this.updateGeneration && read >= (this.gmailInventory?.read ?? 0) };
    const [active, outlook] = await Promise.all([client.activeAccounts(signal, requireSelectedCalendar),
      requireSelectedCalendar ? [] : this.outlookSources(home, signal, canDispatch)]);
    const calendars = active.filter(({ app }) => app === "googlecalendar");
    const mailboxes = active.filter(({ app }) => app === "gmail");
    const gmail = await Promise.all(mailboxes.map(async ({ app, id }): Promise<MailSource> => {
      const source: MailSource = {
        app: "gmail", account: id, key: await sha256(id), multi: active.filter((account) => account.app === app).length > 1,
        run: (tool: string, args: Record<string, unknown>, deadline?: AbortSignal) => {
          if (source.allowed?.() === false) throw new Refusal("That Gmail connection changed. Refresh Inbox.");
          return client.execute(tool, args, signal && deadline ? AbortSignal.any([signal, deadline]) : deadline ?? signal, { app, id });
        },
      };
      return source;
    }));
    const keys = new Set(gmail.map((source) => source.key));
    await check(active);
    const known = this.gmailInventory?.keys;
    const revision = known && sameKeys(known, keys) ? known : keys;
    const gmailCurrent = () => !this.gmailUnlinks && generation === this.updateGeneration && this.gmailInventory?.keys === revision;
    for (const source of gmail) source.allowed = () => gmailCurrent() && !this.wiped && current(`gmail:${source.key}:`);
    const defaultId = checkCalendar && calendars.length
      ? await client.connectedAccount("googlecalendar", signal).catch(() => undefined) : undefined;
    const selected = calendars.find(({ id }) => id === defaultId);
    const route = preferredCalendar !== undefined && preferredCalendar !== selected?.id ? undefined
      : selected ?? (!requireSelectedCalendar && checkCalendar && calendars.length === 1 ? calendars[0] : undefined);
    const calendarUnavailable = checkCalendar && calendars.length > 0 && !route;
    const googleKey = route && await sha256(route.id);
    if (!unchanged()) throw new Refusal("A connection changed. Refresh and try again.");
    const apps = [...new Set(active.map(({ app }) => app))].filter((app) => app !== "googlecalendar" || route);
    return {
      apps, gmail, gmailCurrent, outlook, calendarUnavailable,
      feedApps: [...apps.filter((app) => (app !== "googlecalendar" || selected) && app !== "outlook"), ...(outlook.length ? ["outlook"] : [])],
      google: route && googleKey ? {
        account: route, key: googleKey, writable: route.id === selected?.id,
        run: (tool, args, deadline) => client.execute(tool, args, signal && deadline ? AbortSignal.any([signal, deadline]) : deadline ?? signal, route),
      } : undefined,
      run: (tool, args) => client.execute(tool, args, signal),
    };
  }

  /** Searches every connected Google Calendar account, the selected one first, and drops what an account that left meanwhile returned. */
  async findEvents(home: string | undefined, query: string, timeZone: string, superseded: AbortSignal) {
    const client = await this.apps(home);
    if (!client) return { events: [], failed: true };
    const connected = async (signal: AbortSignal) => (await client.activeAccounts(signal)).filter(({ app }) => app === "googlecalendar");
    const deadline = AbortSignal.any([superseded, AbortSignal.timeout(CALENDAR_SEARCH_MS)]);
    const accounts = await connected(deadline);
    if (!accounts.length) return { events: [], accounts: [], failed: false };
    const selected = await client.connectedAccount("googlecalendar", deadline).catch(() => undefined);
    const routes = await Promise.all(accounts.sort((a, b) => Number(b.id === selected) - Number(a.id === selected)).map(async (account): Promise<GoogleCalendarRoute> => ({
      account, key: await sha256(account.id), writable: account.id === selected,
      run: (tool, args) => client.execute(tool, args, deadline, account),
    })));
    const found = await this.calendar.find(routes, query, timeZone);
    const left = await connected(AbortSignal.any([superseded, AbortSignal.timeout(CALENDAR_CHECK_MS)]));
    const searched = left.filter(({ id }) => accounts.some((account) => account.id === id));
    const still = new Set(await Promise.all(searched.map(({ id }) => connectionKey("googlecalendar", id))));
    return { ...found, accounts: [...still], events: found.events.filter((event) => still.has(event.connection_key)) };
  }

  /** The brain's half of the calendar, for the range the window last asked for. */
  calendarNow(home: string | undefined, timeZone: string): Promise<Record<string, unknown>> { return this.calendar.cache.settled(async (current) => {
    const today = startOfDay(localDay(Date.now(), timeZone), timeZone);
    const { from, to } = (await this.ctx.storage.get<{ from: number; to: number }>("calendarRange")) ?? { from: today, to: today + CALENDAR_DAYS * 24 * 60 * 60 * 1000 };
    const { apps, run, google } = await this.cloudReads(home);
    current();
    return { from, to, ...(await this.calendar.get(apps, run, from, to, timeZone, false, google, (events, start, end, complete) => {
      if (!google || this.wiped || !this.suggestions.reconcileCalendarConnect(google.key, start, end, events, complete)) return;
      for (const ws of this.ctx.getWebSockets()) if (attached(ws).home === home && this.connectScanCapable(attached(ws))) {
        this.pushToSocket(ws, JSON.stringify({ type: "suggestions", suggestions: this.openSuggestions(ws) }));
      }
    })) };
  }); }

  async inviteRoute(home: string | undefined, id: string, timeZone: string) {
    const { apps, run, google } = await this.cloudReads(home);
    const invite = this.feed.item(id, true);
    if (google && invite?.ref?.calendar === "primary" && invite.due_at !== undefined && !this.calendar.cached(id, google)) {
      const day = localDay(invite.due_at, timeZone);
      await this.calendar.cachePrimaryInvite(google, id, startOfDay(day, timeZone), startOfDay(nextDay(nextDay(day)), timeZone), timeZone);
    }
    return { apps, run, google };
  }

  /**
   * Accepts an invite on the press itself: its row said what, when and whose it is, so there is nothing left to ask.
   * Google is read first. If any of that differs by now, or it no longer waits for him, nothing is sent and the row is read again.
   */
  async acceptShown(ws: WebSocket, home: string | undefined, item: Kept, shown: InviteShown, timeZone: string, live?: () => boolean): Promise<ActivityItem> {
    const pressed = Date.now();
    const { google } = await this.cloudReads(home);
    if (!google?.writable || !item.id.startsWith(`googlecalendar:${google.key}:`)) throw new Refusal("Refresh the calendar first.");
    const within = (ms: number): Execute => (tool, args) => google.run(tool, args, AbortSignal.timeout(ms));
    const now = await this.feed.invite(within(ACCEPT_MS.read), item, timeZone).catch((error) => {
      console.error(JSON.stringify({ event: "invite_read_failed", ...feedFailure(error) }));
      throw new Refusal("Couldn't check that invite in Google Calendar, so nothing was sent. Try again.");
    });
    if (!now || shown.title !== now.title || shown.start !== now.due_at || shown.end !== now.end_at || Boolean(shown.all_day) !== Boolean(now.all_day) || shown.from !== now.from?.id) {
      await this.feed.moved("googlecalendar", google.key);
      void this.feedChanged(home);
      throw new Refusal(now ? "That invite has changed. Check it, then accept it again." : "That invite no longer needs an answer.");
    }
    if (ws.readyState >= 2 || live?.() === false) throw new Refusal("Stopped before answering the invite.");
    if (Date.now() - pressed > ACCEPT_MS.before) throw new Refusal("That took too long, so nothing was sent. Try again.");
    const accepted = await this.calendar.accept(google, now, timeZone, () => this.feed.inviteEvent(within(ACCEPT_MS.reread), now));
    if (!accepted.verified) await this.feed.moved("googlecalendar", google.key);
    return accepted;
  }

  /**
   * Answers an invite on the press itself, in the Google account it came to, whichever is selected. Every window of the home hears the
   * answer; a refusal or a failure is only the pressing one's.
   */
  async answerShown(ws: WebSocket, home: string | undefined, message: Rsvp, timeZone: string, live?: () => boolean): Promise<void> {
    if (!this.coreOn || !attached(ws).core) throw new Refusal("Answering an invite this way isn't on.");
    const press = invitePress(message, Date.now());
    const client = await this.apps(home);
    const accounts = await client?.activeAccounts(AbortSignal.timeout(ACCEPT_MS.read)).catch(() => undefined);
    if (!client || !accounts) throw new Refusal("Couldn't check Google Calendar, so nothing was sent. Try again.");
    const keys = await Promise.all(accounts.map(async ({ app, id }) => app === "googlecalendar" ? sha256(id) : undefined));
    const account = accounts[keys.indexOf(press.key)];
    if (!account) throw new Refusal("That Google Calendar account isn't connected, so nothing was sent.");
    const google: GoogleCalendarRoute = { account, key: press.key, writable: true, run: (tool, args, deadline) => client.execute(tool, args, deadline, account) };
    const reread = () => this.feed.moved("googlecalendar", press.key).catch(() => {});
    const sent = await answerInvite(this.calendar, google, press, timeZone, () => ws.readyState >= 2 || live?.() === false).catch((error) => {
      if (error instanceof InviteMoved) this.ctx.waitUntil(reread().then(() => this.feedChanged(home)));
      throw error;
    });
    const { answer, scope, shown: { series } } = press;
    const unconfirmed = sent?.item.verified === false;
    const write = answerWrite(message);
    this.didChange(message, sent && rows.written(write, { ...sent.item, text: sent.said }, undefined, unconfirmed ? "unconfirmed" : "done"));
    const answered = { type: "event.answered", event: message.event, answer, scope, ...(scope === "all" ? { series } : {}), ...(unconfirmed ? { unconfirmed } : {}), ...(sent ? {} : { kept: true }) };
    this.pushToSocket(ws, JSON.stringify({ ...answered, id: message.id }));
    for (const other of this.coreSockets()) if (other !== ws && attached(other).home === home) this.pushToSocket(other, JSON.stringify(answered));
    if (unconfirmed) this.ctx.waitUntil(reread());
    void this.inviteAnswered(home, [...new Set([write.event, ...(scope === "all" ? this.feed.inSeries(press.key, series!) : [])])], unconfirmed ? UNCONFIRMED_HIDE_MS : undefined);
    if (!(ws.readyState >= 2)) await this.changed(ws, home, timeZone, sent?.item, ["calendar"]);
  }

  /** Opens, saves or deletes one event on the selected Google account. Whatever comes of a change, the window gets the calendar read again. */
  async eventEdited(ws: WebSocket, home: string | undefined, message: EventAsk, timeZone: string, live?: () => boolean): Promise<void> {
    if (!this.coreOn || !attached(ws).core) throw new Refusal("Changing an event this way isn't on.");
    const at = Date.now(), { id, event } = message;
    const { google } = await this.cloudReads(home);
    const on = onGoogle(google, message);
    const reply = (rest: object) => this.pushToSocket(ws, JSON.stringify({ id, ...(event ? { event } : {}), ...rest }));
    if (message.type === "event.open") return void reply({ type: "event.opened", details: await this.eventEdits.details(google!, on.calendar, on.event ?? "", timeZone) });
    const press = eventPress({ ...message, ...on }, at), stopped = () => ws.readyState >= 2 || live?.() === false;
    const refresh = async (item?: ActivityItem) => {
      this.calendar.forget(google!);
      this.ctx.waitUntil(this.feed.moved("googlecalendar", google!.key).catch(() => {}).then(() => this.feedChanged(home)));
      if (!(ws.readyState >= 2)) await this.changed(ws, home, timeZone, item, ["calendar"]);
    };
    const { item, half } = await (message.type === "event.save" ? this.eventEdits.save(google!, press, timeZone, stopped) : this.eventEdits.remove(google!, press, timeZone, stopped)).catch((error) => {
      this.ctx.waitUntil(refresh());
      throw error;
    });
    this.didChange(message, rows.written(eventWrite(message), item));
    reply({ type: "event.saved", ...(half ? { half } : {}), said: item.text });
    await refresh(item);
  }

  /** Changing an event's guests and repeats goes through the Google account Remy uses, so only an agent with every account may. */
  private changesEvents({ agent, readOnly }: Pick<Parameters<AgentHome["client"]>[0], "agent" | "readOnly">): boolean {
    return may(agent, "calendar") && agent.connections === "all" && !agent.glance && !readOnly;
  }

  /** Adds, changes or deletes one Google event for Remy or a bot, and shows every window what came of it. */
  private async eventByAgent(job: Parameters<AgentHome["client"]>[0], edit: EventEdit, signal?: AbortSignal): Promise<{ ok: boolean; text: string; unsure?: boolean }> {
    if (!this.changesEvents(job)) return { ok: false, text: `${job.agent.name} can't change his calendar any more.` };
    const { home, timeZone } = await this.coreSeat();
    const { google } = await this.cloudReads(home);
    const by = { ...rows.coreBy(job.agent, job.run, this.core().store), gone: this.gone() }, thing = { id: edit.event, calendar: edit.calendar, title: edit.title };
    const show = async (item?: ActivityItem) => {
      if (google) {
        this.calendar.forget(google);
        await this.feed.moved("googlecalendar", google.key).catch(() => {});
        await this.feedChanged(home);
      }
      await Promise.all(this.ctx.getWebSockets().filter((ws) => this.reachable(ws)).map((ws) => this.changed(ws, home, timeZone, item, ["calendar"])));
    };
    try {
      const press = eventPress({ ...edit, ...onGoogle(google, edit) }, Date.now());
      const { item, half } = await this.eventEdits[edit.gone ? "remove" : "save"](google!, press, timeZone, () => signal?.aborted === true);
      this.did(rows.planned("calendar", item, undefined, thing), by);
      this.ctx.waitUntil(show(item));
      return half ? { ok: false, unsure: true, text: `The new dates of "${edit.title}" are saved, but the old ones from then on may still be there too. Look at the agenda, and offer to delete the old ones from that date on.` } : { ok: true, text: `${item.text}.` };
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      const unsure = error instanceof Unconfirmed;
      if (unsure) {
        this.did(rows.notPlanned("calendar", thing, true, edit.gone ? "delete" : edit.event ? "update" : "create"), by);
        this.ctx.waitUntil(show());
      }
      return { ok: false, text: error.message, ...(unsure ? { unsure } : {}) };
    }
  }

  async tasksNow(home: string | undefined, timeZone: string): Promise<Record<string, unknown>> {
    const current = this.tasks.cache.guard();
    const { apps, run } = await this.cloudReads(home, false);
    current();
    return this.tasks.get(apps, run, timeZone);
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

  /** A change the window didn't ask for: its receipt, then the brain's half of the calendar or the tasks, without an id. */
  async changed(ws: WebSocket, home: string | undefined, timeZone: string, item: ActivityItem | undefined, what: ("calendar" | "tasks")[]): Promise<void> {
    if (item) ws.send(JSON.stringify({ type: "activity", item }));
    try {
      if (what.includes("calendar")) ws.send(JSON.stringify({ type: "calendar", ...(await this.calendarNow(home, timeZone)) }));
      if (what.includes("tasks")) ws.send(JSON.stringify({ type: "tasks", ...(await this.tasksNow(home, timeZone)) }));
    } catch (error) {
      console.error(JSON.stringify({ event: "plans_push_failed", error: error instanceof ComposioError ? error.logged : error instanceof Error ? error.name : "error" }));
    }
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
    if (card.stopAction) return card.stopAction;
    const mac = action?.tool === REMY_MAC ? action.arguments as { tool: string; args: Record<string, unknown> } : undefined;
    const request = card.continued ? undefined : card.mac?.request;
    const unsubscribe = unsubscribeMail(action).length > 0;
    return card.stopAction = stopAction({
      tool: mac?.tool ?? (action && connectorTool(action)), sending: this.messageSend(action, card.mac?.tier, card.sent?.prompt) || unsubscribe,
      request, requestSubject, label: card.continued ? undefined : this.pendingRun?.label,
      contact: mac?.tool === "messages_send" && mac.args?.group !== true ? mac.args?.chat : card.requestedTo,
      recipient: card.recipient, display: card.display, group: card.group, possibleRecipients: card.possibleRecipients, editSpan: card.editSpan,
      ...(card.mailbox ? { mailbox: card.mailbox } : this.sendDestinations(action)),
    });
  }

  pendingSend(ws: WebSocket, selected = false): SendApproval | undefined {
    const card = this.pendingConfirm, action = this.pendingAction, node = this.pendingNode;
    if (!node || !card || !action || (card.cloud && card.cloud.requester !== ws)) return;
    if (!selected && !card.send?.checks.size && this.receipted(action) && action.tool !== REMY_UNSUBSCRIBE
        && (action.tool !== REMY_BULK || isCleanup(action))) return;
    if (card.send && (card.send.action !== action || card.send.node !== node || card.send.id !== card.id)) return;
    const receipt = this.pendingRun && isReceiptRun(this.pendingRun.id) ? this.pendingRun.id : undefined;
    return card.send ??= { id: card.id, node, action, receipt, ...this.stopIdentity(card), following: card.following, checks: new Set(),
      requester: card.cloud?.requester, batches: action.tool === REMY_BULK ? bulkArguments(action.arguments as unknown as Bulk) : undefined };
  }

  activeSends(node: string, ws: WebSocket, running = this.steeringRuns()) {
    const active = [...this.tappedSends];
    for (const run of running) if (run.approval) active.push(run.approval);
    return active.filter((send) => send.node === node && (!send.requester || send.requester === ws));
  }

  retireQuestion(ws: WebSocket, card: NonNullable<Home["pendingConfirm"]>): boolean {
    const replay = card.busy && [...this.runs.values()].find((run) => card.answers?.has(run.id)
      && run.turn.pendingAction === this.pendingAction && run.dispatched !== undefined && !run.turn.consent);
    if (replay) {
      card.withdrawn = true;
      this.runStopped(replay.id);
    }
    if (this.pendingRecipient && this.pendingRecipient.node === this.pendingNode && this.pendingRecipient.at < card.at) this.pendingRecipient = undefined;
    this.clearConfirm(!!replay);
    if (!replay) ws.send(JSON.stringify({ type: "confirm.cleared", id: card.id, outcome: "no" }));
    return !!replay;
  }

  private withdrawal(ws: WebSocket, text: string, ingress: RequestContext): RequestContext["withdrawal"] {
    const { node, runs } = attached(ws);
    if (!node || this.wiped || ws.readyState >= 2 || !this.ctx.getWebSockets().includes(ws)) return;
    const running = this.steeringRuns();
    const holds = [...this.remoteHolds.values()];
    const held = holds.filter((item) => item.requester === ws && this.remoteLive(item));
    const active = this.activeSends(node, ws, running).filter((send) => !send.withdrawn);
    const captured = active.find((send) => send.id === ingress.voiceConfirmation);
    const bound = held.find((item) => item.step.confirm === ingress.voiceConfirmation);
    const choosing = !captured && !held.length && !!ingress.confirmation && this.pendingRecipient?.node === node && !!this.pendingConfirm
      && this.pendingRecipient.at >= this.pendingConfirm.at && Date.now() - this.pendingRecipient.at <= CONFIRM_TTL_MS && !this.pendingConfirm.busy;
    const waiting = !captured && !bound && ingress.confirmation ? this.pendingSend(ws) : undefined;
    const other = !captured && !bound && !waiting && ingress.confirmation && this.pendingConfirm ? this.stopIdentity(this.pendingConfirm) : undefined;
    if (ingress.voiceConfirmation != null && !bound && !captured && ingress.voiceConfirmation !== ingress.confirmation) return;
    const actions = bound ? [] : captured ? [captured] : waiting ? [...new Set([...active, waiting])] : active;
    const send = captured ?? waiting ?? actions[0];
    const choices = (bound ? [bound] : captured ? [] : held).map((hold) => ({ hold, action: hold.identity }));
    if (send && (send.node !== node || send.withdrawn)) return;
    const others = runs ? running.filter((run) => !run.approval && !holds.some((hold) => hold.job === run)
      && (!run.asking || run.from === attached(ws).conn)
      && !actions.some((action) => run.turn.pendingAction === action.action)) : [];
    const local = captured ?? waiting ?? other;
    const pinned = ingress.voiceConfirmation != null;
    const remoteFocus = choices.length === 1 ? choices[0].action : undefined;
    const localFocus = local?.sending || !active.length ? local : !local && active.length === 1 ? active[0] : undefined;
    const focus = pinned ? bound ? remoteFocus : local
      : !choices.length ? localFocus : remoteFocus?.sending || !actions.some((action) => action.sending) ? remoteFocus : undefined;
    const proposals: ProposalCheck[] = [];
    const answeringSend = waiting?.sending && declines(text, [], true);
    const current = (action: SendApproval) => !pinned && action.preparing ? action.preparing : action;
    const options: StopAction[] = actions.map(current);
    if (other) options.push(other);
    options.push(...choices.map(({ action }) => action));
    const prepared = new Map<Run, StopAction>();
    for (const job of others) {
      if (!pinned && !answeringSend && job.node === node && job.proposing
          && (!job.chat || (!waiting && others.length === 1) || namesCurrentChat(text, job.proposing.identity, true))) {
        prepared.set(job, job.proposing.identity);
        options.push(job.proposing.identity);
        continue;
      }
      const { consent, consentAction, consentTier } = job.turn;
      const action = consent ? consentAction : answeringSend ? undefined : job.proposed;
      if (job.node !== node || !action || (!this.messageSend(action, consentTier, consent) && !unsubscribeMail(action).length)) continue;
      const mac = action.tool === REMY_MAC ? action.arguments as { tool: string; args: Record<string, unknown> } : undefined;
      const task = steeringTask(job);
      const request = task.request;
      const envelope = mac?.tool === "mail_send" ? mailEnvelope(consent) : undefined;
      const step = stopAction({ tool: mac?.tool ?? connectorTool(action), sending: true, request,
        requestSubject: job.editOf?.subject, group: intendedGroup(task), editSpan: job.editOf?.editSpan,
        possibleRecipients: envelope && draftAddressees(task, job.turn.consentMailBody, envelope.mailbox),
        contact: mac?.tool === "messages_send" && mac.args.group !== true ? mac.args.chat : job.turn.consentRecipient,
        recipient: stopRecipient(request, envelope ? { recipient_email: envelope.mailbox, body: job.turn.consentMailBody } : mac?.args ?? action.arguments, job.turn.openApps, job.editOf),
        ...(envelope ?? this.sendDestinations(action)) });
      prepared.set(job, step);
      if (!pinned) options.push(step);
    }
    const continuations = running.filter((run) => run.approval?.completed && active.includes(run.approval));
    const selected = send || prepared.size || choices.some(({ action }) => action.sending)
      ? stopTargets(text, pinned ? others : others.filter((run) => !prepared.has(run)), options, focus === send && send ? current(send) : focus,
        { bound: pinned, choosing, waiting: !!waiting && !active.includes(waiting), continuations }) : undefined;
    if (!selected) {
      if (pinned || !others.length || (ingress.confirmation && (!other || other.sending || pendingReply(text, others, other)))) return;
      const ordinary = control(text, others, !!other);
      if (ordinary?.kind !== "stop" && ordinary?.kind !== "clarify") return;
      const jobs = ordinary.kind === "stop" ? others.filter((run) => ordinary.runs.includes(run.id)) : others;
      if (!jobs.some((run) => run.node === node && (this.messageSend(run.turn.consentAction) || sendRoles(run).length))) return;
      if (ordinary.kind === "clarify") return { jobs: [], targets: [] };
      return { jobs, targets: [], clarifyExclusion: ordinary.clarifyExclusion, clarifyRecipient: ordinary.clarifyRecipient, release: pauseDispatch(jobs) };
    }
    const jobs = others.filter((run) => selected.stopped.has(run.id) || (prepared.has(run) && selected.declines.has(prepared.get(run)!)));
    const all = "all" in selected && selected.all;
    const targets = all ? [...new Set([...actions, ...active])] : actions.filter((action) => selected.declines.has(current(action)));
    const remotes = all ? held : choices.filter(({ action }) => selected.declines.has(action)).map(({ hold }) => hold);
    if ((all && ingress.confirmation) || (other && selected.declines.has(other))) {
      if (!all && !targets.length && !remotes.length && !jobs.length) return;
      const pending = this.pendingSend(ws, true);
      if (pending && !targets.includes(pending)) targets.push(pending);
    }
    for (const hold of remotes) jobs.push(hold.job);
    const recipients = "recipients" in selected ? selected.recipients : undefined;
    const wholeSend = !selected.stopped.size && selected.declines.size === 1 && [...selected.declines].some((step) => step.opaqueGroup);
    if (!all && !pinned) for (const job of running) {
      const proposal = job.proposing;
      if (!proposal || !selected.declines.has(proposal.identity)) continue;
      const known = job.chat && (declines(text, [], true) || namesCurrentChat(text, proposal.identity));
      proposals.push({ target: job.approval ?? job, proposal, wait: known ? undefined : proposal.resolved });
    }
    const recheck = "resolve" in selected && selected.resolve;
    const originals = new Map<Run | SendApproval, StopAction>();
    if (recheck) {
      for (const target of targets) originals.set(target, current(target));
      for (const [job, step] of prepared) if (selected.declines.has(step)) originals.set(job, step);
      for (const remote of remotes) originals.set(remote.job, remote.identity);
    }
    const resolve = recheck ? (results: Map<StopAction, StopAction | undefined>) => {
      const decisions = recheck(results);
      return new Map([...originals].map(([target, step]) => [target, decisions.get(step)]));
    } : undefined;
    const unresolvedChat = !resolve && [...selected.declines].some((step) => step.unresolvedChat);
    const unresolvedContinuation = !resolve && [...selected.declines].some((step) => step.unresolvedContinuation);
    return { send, remotes, jobs, targets, recipients, wholeSend, unresolvedChat, unresolvedContinuation, resolve, proposals,
      clarifyExclusion: "clarifyExclusion" in selected ? selected.clarifyExclusion : undefined,
      clarifyRecipient: "clarifyRecipient" in selected && selected.clarifyRecipient,
      release: targets.length || jobs.length ? pauseDispatch([...remotes, ...targets, ...jobs]) : undefined };
  }

  private restoreCleanup(): boolean {
    const sql = this.ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS cleanup_confirm (slot INTEGER PRIMARY KEY, expires INTEGER NOT NULL, plan TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS questions (node TEXT PRIMARY KEY, id TEXT NOT NULL, at INTEGER NOT NULL, previous INTEGER)");
    const row = sql.exec("SELECT expires, plan FROM cleanup_confirm WHERE slot = 1").toArray()[0];
    if (!row) return false;
    if (Number(row.expires) <= Date.now()) {
      sql.exec("DELETE FROM cleanup_confirm WHERE slot = 1");
      return false;
    }
    const saved = JSON.parse(String(row.plan)) as SavedCleanup;
    if (!this.receiptOpen(saved.run.id)) {
      sql.exec("DELETE FROM cleanup_confirm WHERE slot = 1");
      return false;
    }
    this.pending = saved.prompt;
    this.pendingNode = saved.node;
    this.pendingAction = saved.action;
    this.pendingRun = saved.run;
    this.pendingConfirm = saved.confirm;
    this.pendingContested = saved.contested;
    return true;
  }

  /** Says which requests were cut off, in the chat and to the install that asked: one still connected sees it now, and one that comes back finds it when it asks what became of them. */
  private tellCutOff(): void {
    const now = Date.now();
    for (const { run, node, turn, repeats, changed, state, at, card } of this.openChats.take(this.savedCleanup ? this.pendingRun?.id : undefined)) {
      const asked = this.transcript.get(turn);
      if (!asked || (state === "card" && now - at > CONFIRM_TTL_MS)) continue;
      const text = cutOffReply(asked.text, { state, changed });
      const answer = this.transcript.add({ who: "remy", text, ...(repeats && !changed ? { again: asked.id } : {}) });
      if (!changed) this.receiptDone(run, "error");
      const frames = [{ type: "turn", turn: answer }, { type: "reply", id: run, text, state: "error", ms: 0, actions: [] }].map((frame) => JSON.stringify(frame));
      const kept: { node: string; conn?: string; at: number; turns: string[]; asks: boolean; frames: string[] } = { node, at: now, turns: [asked.id, answer.id], asks: false, frames };
      this.unheard.set(`${node}:${run}`, kept);
      if (card) this.lostCards.add(card);
      for (const ws of this.ctx.getWebSockets()) if (attached(ws).node === node && !(ws.readyState >= 2)) {
        if (card) ws.send(JSON.stringify({ type: "confirm.cleared", id: card, outcome: "expired" }));
        ws.send(frames[0]);
        // A card's question already had its reply; anything else still shows as being worked on.
        if (card) continue;
        ws.send(frames[1]);
        if (!isReceiptRun(run)) kept.conn = attached(ws).conn;
      }
    }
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
    if (!action) return "spoken";
    if (action.tool === REMY_MAC) {
      if (tier === "tap" || tier === "spoken") return tier;
      if (consentTiers || tier !== undefined || typeof question !== "string" || !question.trim()) return "tap";
      const { tool, args } = action.arguments as { tool: string; args: Record<string, unknown> };
      if (tool === "messages_send" || tool === "mail_send") return "trusted";
      return LEGACY_TAP_TOOLS.has(tool) || LEGACY_PROTECTED_WORDING.test(question) || /[$€£]\s*\d/u.test(question)
        || LEGACY_TAP_LEAD.test(question) || (tool === "open_url" && LEGACY_COPIED_ADDRESS.test(question))
        || (tool === "phone_tap" && args.long === true) || (tool === "phone_type" && args.submit !== true) ? "tap" : "trusted";
    }
    if (isCleanup(action)) return "trusted";
    if (action.tool === REMY_CORE) return "tap";
    let steps: BulkStep[];
    if (isUndo(action)) {
      const undo = action.tool === REMY_UNDO ? this.undos.peek(String(action.arguments.receipt ?? "")) : action;
      if (!undo || !builtUndo(undo) || !Array.isArray(undo.arguments.steps)) return "tap";
      steps = undo.arguments.steps as BulkStep[];
    } else if (action.tool === REMY_BULK) {
      steps = [action.arguments as unknown as Bulk];
    } else {
      return tapEffect(action.tool, action.arguments) ? "tap" : remoteSendEffect(action.tool) ? "spoken" : "trusted";
    }
    let hasEffect = false;
    let onlySends = true;
    for (const step of steps) {
      const namedSend = remoteSendEffect(step.tool);
      for (const args of bulkArguments(step)) {
        if (tapEffect(step.tool, args)) return "tap";
        hasEffect = true;
        if (!namedSend) onlySends = false;
      }
    }
    return hasEffect && onlySends ? "spoken" : "trusted";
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
  unseenInChat(run: Parameters<typeof unseen>[0], thread: string, asked = Date.now(), seen?: string[], signal?: AbortSignal) {
    return unseen(run, thread, seen, signal, { after: "you were asked", at: Math.min(asked, this.feed.newestInChat(thread) ?? asked), asked });
  }

  /** What to ask him instead when the reply he said yes to can't go yet. It says who wrote and what, so his next yes covers that too. */
  async heldReply(apps: ComposioApps, action: AppAction, signal?: AbortSignal): Promise<{ text: string; question: string; app: string; newer: Raw[] } | undefined> {
    const held = await this.unseenInChat((tool, args, stop) => apps.execute(tool, args, stop, action.account), String(action.arguments.thread_id), action.asked, action.seen, signal);
    if (!held) return undefined;
    if (held.newer.length) action.seen = held.seen;
    const app = await apps.appOf(action.tool).catch(() => undefined) ?? { slug: "gmail", name: "Gmail" };
    const said = held.newer.slice(-3).map((raw) => {
      const { from, text } = mailMessage(raw), words = text.replace(/\s+/g, " ").trim();
      return `${from.name}: “${words.length > 200 ? `${words.slice(0, 200)}…` : words}”`;
    });
    return { text: held.text, question: [`${held.text}.`, ...said, question(action, app)].join(" "), app: app.name, newer: held.newer };
  }

  ask(ws: WebSocket, ask: Omit<Ask, "kind" | "receipt"> & { kind?: "send" | "other"; receipt?: Ask["receipt"] }, before?: NonNullable<Home["pendingConfirm"]>, run?: Home["pendingRun"]): void {
    ask.action.from ??= this.reaches(ask.action);
    const { recipient, continued, following, group, stopAction, editSpan } = before ?? {};
    const confirm: NonNullable<typeof this.pendingConfirm> = { id: crypto.randomUUID(), at: Date.now(), recipient, continued, following, group, stopAction, editSpan };
    this.noteQuestion(attached(ws).node, confirm);
    const contested = this.waiting(ws);
    this.clearConfirm();
    this.pendingContested = contested;
    this.pending = ask.prompt;
    this.pendingNode = attached(ws).node;
    this.pendingToken = undefined;
    this.pendingAction = ask.action;
    this.pendingRun = run;
    if (ask.receipt) this.receipts.set(ask.action, ask.receipt);
    this.pendingConfirm = confirm;
    if (run?.asked && this.pendingNode) this.openChats.put({ run: run.id, node: this.pendingNode, ...run.asked, state: "card", at: confirm.at, card: confirm.id });
    this.stayAwake();
    this.pendingConfirm.sent = { type: "confirm", id: this.pendingConfirm.id, prompt: ask.prompt, ...(run && isReceiptRun(run.id) ? { run: run.id } : {}), app: ask.app, kind: ask.kind ?? "delete", expires_at: this.pendingConfirm.at + CONFIRM_TTL_MS };
    ws.send(JSON.stringify(this.pendingConfirm.sent));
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
    await this.socketDeparted(ws);
  }

  private async socketDeparted(ws: WebSocket): Promise<void> {
    if (this.prunedPushSockets.has(ws)) return;
    this.prunedPushSockets.add(ws);
    try { this.dropped(ws); } catch { console.warn(JSON.stringify({ event: "socket_push_cleanup_failed" })); }
    const { node, kind } = attached(ws);
    if (!node || !kind) return;
    try {
      const seen = await this.ctx.storage.get<Record<string, Seen>>(NODES_SEEN);
      if (seen?.[node]) await this.ctx.storage.put(NODES_SEEN, { ...seen, [node]: { ...seen[node], seen: Date.now() } });
    } finally {
      this.ctx.waitUntil(this.pushDevices(ws));
    }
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

  private screenEnd(session: Session, reason: string): void {
    return endScreenSession(this, session, reason);
  }

  private screenLost(): Promise<void> {
    return runScreenLost(this);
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

  private endDeviceControl(ws: WebSocket): void {
    const { conn, kind } = attached(ws);
    for (const hold of this.remoteHolds.values()) if (hold.requester === ws || hold.target === ws) hold.finish("expired");
    for (const [id, call] of this.calls) {
      if (call.conn !== conn) continue;
      this.calls.delete(id);
      call.resolve(call.lost(`The ${KIND[kind ?? "mac"].label} disconnected.`));
    }
    for (const session of [...this.screenSessions.values()]) if (conn && (session.source.conn === conn || session.viewer.conn === conn)) this.screenEnd(session, "disconnected");
  }

  /** A node left, or a new connection of its install replaced it: its calls fail, and the runs it asked for stop, except those that outlive it, and its bots, which finish or keep waiting for approval. Runs it only acted for go on. */
  dropped(ws: WebSocket): void {
    this.botSessions.delete(ws);
    this.clarifications.delete(ws);
    const { conn, node, receiptGeneration, runner } = attached(ws);
    const outlives = this.outlives(ws);
    if (!outlives) for (const run of this.runs.values()) if (run.from === conn) this.leave(run);
    if (conn && !this.wiped) this.bots.release((gone) => gone === conn);
    for (const [key, resume] of this.resumes) if (resume.conn === conn) this.resumes.delete(key);
    if (node && receiptGeneration !== undefined && !this.wiped) this.requestReceipts.close(node, receiptGeneration);
    if (conn && !outlives) {
      for (const [run, work] of this.receiptWork) if (work.conn === conn && this.pendingRun?.id !== run) this.cancelReceipt(run);
    }
    if (this.pendingConfirm?.cloud?.requester === ws) this.cancelCloudConfirm("expired");
    for (const [write, stop] of this.remoteWrites) if (write.requester === ws) stop.abort();
    this.endDeviceControl(ws);
    for (const run of this.runs.values()) if (run.outlives && run.node === node) this.countAlone(run);
    this.droppedSockets.add(ws);
    if (runner && !this.wiped && this.coreOn && !this.runnerSocket(runner)) this.core().runners.gone(runner);
  }

  /** Whether what this connection asked for goes on once it closes: an iPhone's, and an app-only Mac's or PC's. A device Remy controls loses its runs instead, since their steps need the connection that asked. */
  outlives(ws: WebSocket): boolean {
    const { node, registered, appOnly } = attached(ws);
    return node !== undefined && (registered === "ios" || appOnly === true);
  }

  hasSocket(node?: string): boolean {
    return this.ctx.getWebSockets().some((ws) => attached(ws).node === node && !(ws.readyState >= 2));
  }

  /** Stops what outlives its socket once the install has had none open for the cap: all of it, so none takes the place another leaves. */
  countAlone(run: Run): void {
    clearTimeout(run.alone);
    run.alone = setTimeout(() => {
      if (this.hasSocket(run.node)) return;
      for (const other of this.runs.values()) if (other.outlives && other.node === run.node) this.leave(other);
    }, this.alone);
  }

  /** Ends a run because its device is gone, not because he stopped it, so its answer never says he did. */
  private leave(run: Run): void {
    if (!run.stopped && !run.turn.abort.signal.aborted) run.left = true;
    run.turn.abort.abort();
  }

  /** The open socket that hears what `ws` would: itself, else its install's newer one. */
  reach(ws: WebSocket): WebSocket | undefined {
    const { conn, node } = attached(ws);
    const open = this.ctx.getWebSockets().filter((socket) => !(socket.readyState >= 2));
    return open.find((socket) => conn !== undefined && attached(socket).conn === conn) ?? open.find((socket) => node !== undefined && attached(socket).node === node)
      ?? (ws.readyState >= 2 ? undefined : ws);
  }

  /**
   * What an outliving run sends goes to its own socket while that's open, then to the install's newer socket in this home
   * once the device has reconnected, and otherwise nowhere: an iPhone's answer is pushed, a Mac's waits in `unheard`.
   */
  outliving(ws: WebSocket): WebSocket {
    return new Proxy(ws, {
      get: (target, key) => {
        if (key === "send") return (message: string) => { try { this.reach(target)?.send(message); } catch {} };
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  /**
   * Pushes to an iPhone install through APNs, only while none of its sockets is open: an open one shows it in the app.
   * The install must still be admitted by jarvis-keys and bound to this home; a token APNs calls dead, or one whose
   * install is revoked or unbound, is dropped. Nothing is pushed while either can't be asked.
   */
  async notify({ home, node, install }: Partial<Attachment>, note: Notification): Promise<void> {
    if (!home || !node || !install || this.ctx.getWebSockets().some((ws) => attached(ws).node === node && !(ws.readyState >= 2))) return;
    const to = await this.ctx.storage.get<Registration>(pushKey(node));
    if (!to) return;
    if (!(await this.pushAllowed(node))) return void console.log(JSON.stringify({ event: "push_skipped", reason: "rate", kind: note.kind }));
    const status = await installStatus(this.env)(install).catch(() => 0);
    if (status === 401 || status === 403) return void await this.ctx.storage.delete(pushKey(node));
    if (status !== 200) return;
    const bound = await this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName("directory")).home(node).catch(() => undefined);
    if (bound === undefined) return;
    if (bound !== home) return void await this.ctx.storage.delete(pushKey(node));
    if ((await this.push.send(to, node, note)) !== "gone") return;
    if ((await this.ctx.storage.get<Registration>(pushKey(node)))?.token === to.token) await this.ctx.storage.delete(pushKey(node));
  }

  /** Whether one more push fits the install's buckets (PUSH_RATES), kept in storage like the window's. */
  private async pushAllowed(node: string): Promise<boolean> {
    const now = Date.now();
    const key = `pushRate:${node}`;
    const before = (await this.ctx.storage.get<Partial<Record<keyof typeof PUSH_RATES, { tokens: number; at: number }>>>(key)) ?? {};
    const buckets = Object.fromEntries((Object.keys(PUSH_RATES) as (keyof typeof PUSH_RATES)[]).map((name) => {
      const { burst, ms } = PUSH_RATES[name];
      const bucket = before[name] ?? { tokens: burst, at: now };
      return [name, { tokens: Math.min(burst, bucket.tokens + ((now - bucket.at) / ms) * burst), at: now }];
    }));
    const allowed = Object.values(buckets).every((bucket) => bucket.tokens >= 1);
    if (allowed) for (const bucket of Object.values(buckets)) bucket.tokens--;
    await this.ctx.storage.put(key, buckets);
    return allowed;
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

  /** bind-owner put an install in this home: it's recorded as seen, and the devices online hear that a device was added. */
  async deviceAdded(node: string, kind: Kind | null, name?: string): Promise<void> {
    const seen = await this.ctx.storage.get<Record<string, Seen>>(NODES_SEEN);
    if (seen?.[node]) return;
    await this.ctx.storage.put(NODES_SEEN, { ...seen, [node]: { name: name ?? (kind ? KIND[kind].label : "New device"), ...(kind ? { kind } : {}), at: Date.now() } });
    console.log(JSON.stringify({ event: "device_added", install: node.slice(0, 12), first: !seen }));
    if (!seen) return;
    const item: ActivityItem = { id: `joined:${node.slice(0, 12)}`, at: Date.now(), app: "remy", text: `A new ${kind ? KIND[kind].label : "device"} was added to your home.`, undoable: false };
    this.pushDeviceActivity(item);
  }

  async joined(ws: WebSocket, node: string, { name, kind, computer }: NonNullable<ReturnType<typeof deviceOf>>): Promise<void> {
    const seen = await this.ctx.storage.get<Record<string, Seen>>(NODES_SEEN);
    const known = seen?.[node];
    if (known) {
      if (known.name !== name || known.kind !== kind || known.computer !== computer) await this.ctx.storage.put(NODES_SEEN, { ...seen, [node]: { ...known, name, kind, computer } });
      return;
    }
    await this.ctx.storage.put(NODES_SEEN, { ...seen, [node]: { name, kind, computer, at: Date.now() } });
    console.log(JSON.stringify({ event: "device_joined", install: node.slice(0, 12), first: !seen }));
    if (!seen) return;
    const item: ActivityItem = { id: `joined:${node.slice(0, 12)}`, at: Date.now(), app: "remy", text: `${name} joined your home.`, undoable: false };
    this.pushDeviceActivity(item, ws);
  }

  pushDeviceActivity(item: ActivityItem, except?: WebSocket): void {
    const frame = JSON.stringify({ type: "activity", item });
    for (const other of this.ctx.getWebSockets()) if (other !== except && attached(other).kind) this.pushToSocket(other, frame);
  }

  /**
   * The node as one run sees it. Each status carries the request's id and start, and says the run is stuck
   * when no step has finished for STUCK_MS or the same tool has run with the same arguments three times.
   */
  /**
   * With `requester`, the link is another device the run acts on: its calls go to that device alone, and its statuses and
   * receipts go to it and to the device that asked.
   */
  async remoteAnswer(ws: WebSocket, message: ConfirmAnswer, hold: RemoteHold): Promise<void> {
    if (ws !== hold.requester) {
      ws.send(JSON.stringify({ type: "confirm.cleared", id: message.id, outcome: "expired" }));
      return;
    }
    if (message.yes === false) return hold.finish("no");
    if (message.yes !== true || hold.busy || hold.step.expires <= Date.now()) return;
    if (!remoteYesSource(message, this.env.REMOTE_YES_SPOKEN) || (message.source === "spoken" && !remoteSpoken(hold.step))) {
      ws.send(JSON.stringify({ type: "error", id: message.id, error: "tap_required" }));
      return;
    }
    if (attached(ws).keyed !== true || message.action !== hold.step.action) return hold.finish("refused");
    hold.busy = true;
    const [requester, target] = await Promise.all([this.admitted(ws, true), this.admitted(hold.target, true)]);
    const verdict = requester && target && this.remoteLive(hold)
      ? await this.directory().verifyRemote(hold.step, message.signature).catch(() => "refused" as const) : "refused";
    while (hold.checks.size || hold.job.approval?.checks.size) {
      await Promise.all([...hold.checks, ...(hold.job.approval?.checks ?? [])]);
    }
    if (verdict !== "ok") return hold.finish(verdict);
    if (!this.remoteLive(hold)) return hold.finish("expired");
    const now = Date.now();
    if (!this.remoteUsage.record(hold.step.requester, pays(hold.step), now)) return hold.finish("approval_key_required");
    this.remoteActivity(hold.step, hold.run, "on your " + KIND[attached(hold.target).kind ?? "mac"].label, now);
    hold.finish("yes");
  }

  remoteActivity(step: RemoteStep & RemoteFields, run: string, where: string, now: number): void {
    console.log(JSON.stringify({ event: "remote_yes", requester: step.requester.slice(0, 12),
      target: step.target === CLOUD_TARGET ? "cloud" : step.target.slice(0, 12), action: step.action, home: step.home }));
    const item = { id: "remote:" + step.confirm, at: now, app: "remy", text: "A remote step was approved " + where + ".", undoable: false, stop: run };
    for (const other of this.ctx.getWebSockets()) {
      if (!attached(other).kind || other.readyState >= 2) continue;
      try { this.activity(other, item); } catch {}
    }
    if (this.env.APNS_KEY && this.env.APNS_KEY_ID && this.env.APNS_TEAM_ID) {
      this.ctx.waitUntil(this.remoteUsage.pushOnce(step.requester, now, () => this.remoteDayPush(step.home, run, now)).catch(() => {}));
    }
  }

  cancelCloudConfirm(outcome: "no" | "expired" = "no"): void {
    const pending = this.pendingConfirm;
    if (!pending?.cloud) return;
    this.clearConfirm();
    try { pending.cloud.requester.send(JSON.stringify({ type: "confirm.cleared", id: pending.id, outcome })); } catch {}
  }

  private async remoteDayPush(home: string, run: string, now: number): Promise<boolean> {
    for (const [key, to] of await this.ctx.storage.list<Registration>({ prefix: "push:" })) {
      const install = key.slice("push:".length);
      if (!(await this.directory().remotePushAllowed(home, install).catch(() => false))) continue;
      if (!(await this.pushAllowed(install))) continue;
      const outcome = await this.push.send(to, install, remotePush(run, now + ASKING_MS));
      if (outcome === "sent") return true;
      if (outcome === "gone" && (await this.ctx.storage.get<Registration>(key))?.token === to.token) await this.ctx.storage.delete(key);
    }
    return false;
  }

  remoteCurrent(hold: RemoteHold, ws: WebSocket): boolean {
    const requester = attached(ws);
    return !this.wiped && ws === hold.requester && requester.keyed === true
      && requester.home === hold.step.home && requester.node === hold.step.requester
      && this.runs.get(hold.run) === hold.job && !hold.job.turn.abort.signal.aborted
      && this.ctx.getWebSockets().includes(ws) && !(ws.readyState >= 2);
  }

  remoteLive(hold: RemoteHold): boolean {
    const target = attached(hold.target);
    return !target.appOnly && !attached(hold.requester).appOnly && remoteYesHome(this.env.REMOTE_YES_HOMES, hold.step.home) && this.remoteCurrent(hold, hold.requester)
      && target.home === hold.step.home && target.keyed === true
      && this.remoteHolds.get(hold.step.confirm) === hold && hold.step.expires > Date.now()
      && this.ctx.getWebSockets().includes(hold.target) && !(hold.target.readyState >= 2);
  }

  link(ws: WebSocket, id: string, started: number, run?: { label: string; slot: number }, requester?: WebSocket): Promise<ActiveNodeLink> {
    return createNodeLink(this, ws, id, started, run, requester);
  }

  /**
   * The devices online in this home in the order they connected, with their tool prefixes: every connection that said
   * hello. Another device is admitted afresh right before each call a request makes to it.
   */
  devices(): Device[] {
    const online: (Omit<Device, "prefix" | "label"> & { at: number })[] = [];
    for (const ws of this.ctx.getWebSockets()) {
      const { conn, kind, name, at, remote, remoteRequester, keyed, home } = attached(ws);
      if (conn && kind) online.push({ conn, kind, name: name ?? KIND[kind].label, at: at ?? 0, remote: remote === true, keyed,
        remoteRequester: remoteRequester === true && keyed === true && remoteYesHome(this.env.REMOTE_YES_HOMES, home) });
    }
    return prefixed(online.sort((a, b) => a.at - b.at));
  }

  /** Whether run `from` is waiting, itself or through the runs it waits for, for run `to`: if so, `to` waiting for `from` would never end. */
  waitsFor(from: string, to: string): boolean {
    for (let at = this.waits.get(from), hops = 0; at !== undefined && hops <= this.waits.size; at = this.waits.get(at), hops++) {
      if (at === to) return true;
    }
    return false;
  }

  async history(): Promise<AgentInputItem[]> {
    const at = (await this.ctx.storage.get<number>("historyAt")) ?? 0;
    if (Date.now() - at <= HISTORY_TTL_MS) return (await this.ctx.storage.get<AgentInputItem[]>("history")) ?? [];
    await this.ctx.storage.delete(["history", "historyAt"]);
    return [];
  }

  /** The home's tier, which sets how many agents may run at once: the owner's, or its plan's (standard without one). */
  async tier(home: string | undefined): Promise<Tier> {
    if (home === OWNER) return "owner";
    return (await this.plan(home)) ?? "standard";
  }

  /**
   * A newer request takes over `run`: it ends without a word, and its label and colour are free to carry on. The node
   * hears it ended, so its cursor leaves and the apps it held are free even when the newer request takes another slot.
   */
  replace(run: Run, ws: WebSocket, text?: string) {
    const editOf = text ? editIdentity(run, text) : undefined;
    const sendHints = editOf ? sendRoles(run) : [];
    run.replaced = true;
    this.dropCalls(run.id);
    this.cancelReceipt(run.id);
    run.turn.abort.abort();
    this.runs.delete(run.id);
    ws.send(JSON.stringify({ type: "ended", id: run.id }));
    for (const other of this.ctx.getWebSockets()) if (run.on.has(attached(other).conn ?? "")) other.send(JSON.stringify({ type: "ended", id: run.id }));
    return { label: editOf?.label ?? steeringTask(run).label, slot: run.slot, sendHints, editOf };
  }

  /** Appends to the conversation one write at a time, so runs that finish together keep each other's turns. */
  appendHistory(items: AgentInputItem[], keep: (item: AgentInputItem) => boolean = () => true): Promise<void> {
    const write = this.historyWrites.then(async () => {
      await this.ctx.storage.put({ history: [...(await this.history()), ...items].filter(keep).slice(-HISTORY_ITEMS), historyAt: Date.now() });
    });
    this.historyWrites = write.catch(() => {});
    return write;
  }

  /** Answers a request without starting a run: what was said and the reply go to the chat and the conversation. `local`: extra reply fields only the asking device sees, never the transcript or history (a Mac's on-device speech). */
  async say(ws: WebSocket, id: string, text: string, via: "voice" | "typed" | undefined, reply: string, modelHistory = true, quiet = false, local?: Record<string, unknown>): Promise<void> {
    if (this.outlives(ws)) ws = this.outliving(ws);
    const asked = this.transcript.add({ who: "you", via, text });
    ws.send(JSON.stringify({ type: "turn", turn: asked }));
    const answer = this.transcript.add({ who: "remy", text: reply });
    ws.send(JSON.stringify({ type: "turn", turn: answer }));
    if (modelHistory) await this.appendHistory([user(text), assistant(reply)]);
    await this.schedule();
    this.receiptDone(id, "done");
    this.replyKept(ws, id, { text: reply, state: "done", ms: 0, actions: [], ...(quiet ? { quiet: true } : {}), ...local }, asked.id, answer);
  }

  /** What he and Remy's voice said without a request joins the same chat, history and memory a typed exchange does. */
  async keepSpoken(ws: WebSocket, lines: SpokenLine[]): Promise<void> {
    if (lines.some(({ text }) => passportNumberInput(text))) return;
    const turns = lines.map(({ who, text }) => this.transcript.add({ who, ...(who === "you" ? { via: "voice" as const } : {}), text }));
    for (const turn of turns) ws.send(JSON.stringify({ type: "turn", turn }));
    const passport = lines.some(({ text }) => passportInput(text));
    if (!passport) await this.appendHistory(lines.map(({ who, text }) => who === "you" ? user(text) : assistant(text)));
    if (!passport && (await this.ctx.storage.get<boolean>("learning")) !== false) {
      const { home, timeZone } = attached(ws);
      const exchange = this.memoryFor(home).learn(lines.map(({ who, text }) => `${who === "you" ? "user" : "assistant"}: ${text}`).join("\n"), timeZone ?? "America/Los_Angeles", []);
      if (exchange) this.transcript.learned(turns.map(({ id }) => id), exchange);
    }
    await this.schedule();
  }

  /**
   * Tells each node that runs several at once that `run` was stopped, so a step it has queued but not started never
   * starts: the node hears nothing else about the run until its call returns. A node that doesn't know the run ignores it.
   */
  runStopped(run: string): void {
    for (const socket of this.ctx.getWebSockets()) {
      if (attached(socket).runs !== true) continue;
      try { socket.send(JSON.stringify({ type: "run.stopped", id: run })); } catch {}
    }
  }

  /** The runs that have a place. The others wait for one in the order he asked. */
  working(): Run[] {
    return [...this.runs.values()].filter((run) => !run.queued);
  }

  wakeQueued(): void {
    for (const run of this.runs.values()) run.wake?.();
  }

  /** Waits until `run` is the first still waiting and a place is free, then takes it. A stopped run stops waiting. */
  async place(run: Run, limit: number, waiting: (ahead: number) => void): Promise<void> {
    const { signal } = run.turn.abort;
    for (let told = -1; run.queued && !signal.aborted;) {
      const ahead = [...this.runs.values()].filter((other) => other.queued && !other.turn.abort.signal.aborted).indexOf(run);
      const taken = [...this.working().map(({ slot }) => slot), ...this.bots.slots];
      if (!ahead && taken.length < limit) {
        run.queued = undefined;
        run.waited = true;
        run.slot = freeSlot(taken, limit) ?? 0;
        break;
      }
      if (ahead !== told) waiting(told = ahead);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1000);
        run.wake = () => { clearTimeout(timer); resolve(); };
        signal.addEventListener("abort", run.wake, { once: true });
      });
    }
    run.wake = undefined;
  }

  stopRun(run: Run) {
    this.dropCalls(run.id);
    this.cancelReceipt(run.id);
    run.quiet = true;
    run.stopped = true;
    run.turn.abort.abort();
    this.runStopped(run.id);
  }

  steeringRuns(): Run[] {
    return [...this.runs.values()].filter((run) => !run.stopped && (!run.turn.abort.signal.aborted || run.turn.consent !== undefined));
  }

  /** Whether this window works with threads, issues and bots. */
  usesCore(ws: WebSocket): boolean {
    return attached(ws).core === true && this.coreOn && this.mayApprove(ws);
  }

  /** Stops the work in every thread and says so; "" when there was none. */
  private stopThreads(ws: WebSocket): string {
    if (!this.usesCore(ws) || !this.hasCore()) return "";
    const going = this.core().work.activeRuns();
    if (!going.length) return "";
    const waiting = this.core().change((work) => work.stopRuns(going.map(({ id }) => id))).value.filter((run) => run.depth === 0 || !going.some(({ id }) => id === run.parent));
    const names = waiting.slice(0, 3).map(({ title }) => `“${title}”`);
    return waiting.length ? `Stopping ${listed(waiting.length > 3 ? [...names, `${waiting.length - 3} more`] : names)}.` : going.length === 1 ? `Stopped “${going[0].title}”.` : `Stopped ${going.length} pieces of work.`;
  }

  /** "Stop everything" while a card waits in Chat reaches the threads and calls too. */
  async stopsRest(ws: WebSocket): Promise<string> {
    return [this.stopThreads(ws), await this.hangUp(ws, {})].filter(Boolean).join(" ");
  }

  /** A spoken stop or progress question about the runs going now, answered from their state. */
  async steer(ws: WebSocket, id: string, text: string, via: "voice" | "typed" | undefined, steer: Exclude<Control, { kind: "redirect" }>, prefix = "", stopped?: string): Promise<void> {
    if (steer.kind === "keep") return this.say(ws, id, text, via, "I didn't stop anything.");
    if (steer.kind === "clarify") return this.say(ws, id, text, via, "I didn't stop anything. Say “stop” followed by the task name.");
    const runs = steer.runs.map((run) => this.runs.get(run)).filter((run): run is Run => run !== undefined);
    if (steer.kind === "stop") {
      for (const run of runs) this.stopRun(run);
      const calls = callStop(text);
      const threads = [stopsEverything(text) ? this.stopThreads(ws) : "", calls ? await this.hangUp(ws, calls) : ""].filter(Boolean).join(" ");
      if (threads && !runs.length) return this.say(ws, id, text, via, prefix + threads);
      const cut = runs.flatMap((run) => run.turn.midStep ? [{ name: named(run), place: run.turn.midStep }] : []);
      const said = stopped ?? (steer.clarifyExclusion && runs.length === 1
        ? `I stopped the remaining steps for “${steer.clarifyExclusion}”. I couldn’t match the exception. Which task did you want to keep?`
        : steer.clarifyRecipient ? "I held back the remaining steps because I couldn’t verify the destination. Please name the recipient in a new request."
        : runs.length === 1 && runs[0].afterSend ? runs[0].afterSend
        : runs.length === 1 && runs[0].approval?.preparing ? "I stopped before the next send."
        : runs.length > 1 && runs.length === this.runs.size ? `Stopped all ${runs.length}.` : `Stopped ${listed(runs.map(named))}.`);
      return this.say(ws, id, text, via, [prefix + said, cut.length ? midStep(cut, runs.length === 1) : "", threads].filter(Boolean).join(" "));
    }
    const now = Date.now();
    return this.say(ws, id, text, via, runs.map((run) => {
      const minutes = Math.floor((now - run.started) / 60_000);
      const doing = run.status.state !== "thinking" ? run.status.step.charAt(0).toLowerCase() + run.status.step.slice(1) : "thinking";
      const name = named(run);
      return `${name.charAt(0).toUpperCase()}${name.slice(1)}: ${doing}${minutes ? `, ${minutes} min in` : ""}.`;
    }).join(" "));
  }

  admitOpen(install: string, id: string, text: string, apps: string[]) {
    const now = Date.now();
    const previous = this.openExchanges.take(install, now);
    if (previous?.id === id) return;
    const correction = appCorrection(text, apps);
    if (correction) {
      const original = correction.app && previous?.turn && this.transcript.get(previous.turn);
      const unresolved = original && openRequest(original.text, []);
      return { appOnly: true, item: correction.app && unresolved ? { label: unresolved.label, app: correction.app } : undefined };
    }
    const request = openRequest(text, apps);
    if (request) return { request, keep: this.openExchanges.begin(install, id, now) };
  }

  /** Answers one request; says how it ended, or nothing when a newer request replaced it or it steered the runs going. */
  answer(ws: WebSocket, id: string, text: string, apps: string[], via?: "voice" | "typed", lookingAt?: unknown, aside = "", speechTrusted = false,
    devicePlace?: { place: unknown; timeZone: unknown }, confirmId?: string, work?: ReceiptWork, speechFinal = false,
    task?: string, fresh?: { turn: string; until: number }, mailScope?: MailScope,
    desktopOpen?: { request?: OpenRequest; appOnly?: boolean; item?: { label: string; app: string }; keep?: (turn: string) => void }, ingress?: RequestContext, clarification?: ClarificationPrompt): Promise<{ state: "done" | "confirm" | "error"; deleted: boolean } | undefined> {
    return runAnswer(this, { ws, id, text, apps, via, lookingAt, aside, speechTrusted, devicePlace, confirmId, work, speechFinal, task, fresh, mailScope, desktopOpen, ingress, clarification });
  }
}
