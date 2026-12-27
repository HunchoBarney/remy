import { DurableObject } from "cloudflare:workers";
import { Bots } from "../bots.ts";
import { BotFollowups, type Followup } from "../bot-followups.ts";
import type { ContactWork, KnownName } from "../contacts.ts";
import {
  type AccountRoute, type ActivityItem, type App, type AppAction, type AppStatus, ConnectionRemovals,
  type connectorRemoval, type ComposioApps,
} from "../apps.ts";
import { type Ask, Calendar, type GoogleCalendarRoute, Undos } from "../calendar.ts";
import { type Execute, Feed, type FeedItem, type Kept, type ReadCheck, feedFailure } from "../feed.ts";
import type { EventAsk } from "../event-contract.ts";
import { EventEdits } from "../event-edit.ts";
import { MailJudge } from "../mail-judge.ts";
import { type OpenMail, type RecentMail, RecentMails } from "../recent-mail.ts";
import { MailNews } from "../mail-news.ts";
import { MailTaught } from "../mail-taught.ts";
import { OWNER } from "../homes.ts";
import type { Catchup } from "../catchup.ts";
import type { Core } from "../core/core.ts";
import { type Extract, promiseReader } from "../promises.ts";
import { isMailRule, MailActions, type MailScope } from "../mail-actions.ts";
import { MailConnectScan, type MailScanFrame } from "../mail-connect-scan.ts";
import type { MailRequest } from "../mail-contract.ts";
import { type HisDrafts, type Raw, unseen } from "../mail-read.ts";
import type { MailDesk, Over } from "../mail-desk.ts";
import type { SavedReply } from "../saved-replies.ts";
import { MAIL_RETRY_MS, type MailSource } from "../mail-source.ts";
import { OutlookLinks } from "../outlook-grants.ts";
import { type ModelLine, RANK, type Rank } from "../line.ts";
import { type Budget, keysClient } from "../keys.ts";
import type { Service } from "../spend.ts";
import { type Memory, SqlMemory } from "../memory.ts";
import { REMY_DELETE_TASK, Tasks } from "../tasks.ts";
import type { Asker } from "../tools/work.ts";
import { copied } from "../core/old-bots.ts";
import { Transcript } from "../transcript.ts";
import { homePlace, Weather } from "../weather.ts";
import { timeZoneOf } from "../location.ts";
import { GitHubApp, type GitHubStep } from "../github.ts";
import { gitHubStep } from "../github-pages.ts";
import { ACCOUNT as GITHUB_ACCOUNT } from "../github-tools.ts";
import { Whoop, type WhoopStep } from "../whoop.ts";
import { whoopStep } from "../whoop-pages.ts";
import { type Candidate, type Suggestion, Suggestions } from "../suggest.ts";
import type { ScanRead } from "../bulk.ts";
import * as rows from "../did.ts";
import { WrittenTo, type InboxScope, type Scan } from "../cleanup.ts";
import type { UndoOffer } from "../tools/inbox.ts";
import type { RATES } from "./constants.ts";
import { attached } from "./helpers.ts";
import * as connectionOps from "./connections.ts";
import * as suggestionOps from "./suggestions.ts";
import * as localOps from "./local-actions.ts";
import * as feedOps from "./feed-ops.ts";
import type { Env } from "./env.ts";
import type {
  Attachment, ConnectBinding, ConnectCallback, ConnectOwner, ConnectResult, GoogleConnectSource, InviteShown,
  Local, PendingConfirm, Resume, Rsvp, Run, RunBudget, SendApproval, SignIn,
} from "./types.ts";
import * as calendarOps from "./calendar-ops.ts";
import * as appOps from "./app-ops.ts";
import type { MailServices } from "./mail-services.ts";

export abstract class ConnectedHome extends DurableObject<Env> implements MailServices {
  abstract memoryFor(home: string | undefined): Memory;
  abstract inLine(install: string | undefined, rank: Rank | (() => Rank)): Parameters<typeof keysClient>[6];
  abstract budget(home: string | undefined, run?: { waited: () => boolean; progress: RunBudget }): Budget | undefined;
  abstract metered(service: Service, home: string, canDispatch?: (read?: boolean) => boolean, all?: boolean, verifyDispatch?: (signal?: AbortSignal) => Promise<boolean>, approval?: SendApproval): typeof fetch;
  abstract allow(kind: keyof typeof RATES): Promise<boolean>;
  abstract admitted(ws: WebSocket, fresh?: boolean): Promise<boolean>;
  abstract schedule(): Promise<void>;
  abstract core(): Core;
  abstract get coreOn(): boolean;
  abstract remy(): Asker;
  abstract pushToSocket(ws: WebSocket, frame: string): boolean;
  abstract retireQuestion(ws: WebSocket, card: PendingConfirm): boolean;
  abstract clearConfirm(continueReceipt?: boolean): void;
  abstract memoryNow(home: string | undefined, query?: string, limit?: number): Promise<{ facts: unknown[]; learning: boolean }>;
  abstract forgetInChat(texts: string[], home: string | undefined, ws?: WebSocket): Promise<void>;
  abstract forgetTurns(removed: { turns: { id: string; at: number; who: string; text: string }[]; exchanges: string[] }, home: string | undefined, ws?: WebSocket): Promise<void>;
  abstract socketOf(conn: string | undefined): WebSocket | undefined;
  abstract mayApprove(ws: WebSocket): boolean;
  abstract answer(...args: Parameters<MailServices["answer"]>): ReturnType<MailServices["answer"]>;
  abstract hasCore(): boolean;
  protected abstract coreSockets(): WebSocket[];

  readonly homeCtx = this.ctx;
  readonly homeEnv = this.env;
  /** The runs going now, by request id. */
  runs = new Map<string, Run>();
  pending?: string;
  /** The install (token SHA-256) that was asked `pending`: only its own sockets may answer, approve or clear it. */
  pendingNode?: string;
  pendingAction?: AppAction;
  /** The confirm the Home window shows for `pending`, when it was asked, and the message it went out as, sent again to the install's next socket. */
  pendingConfirm?: PendingConfirm;
  readonly facts = new SqlMemory(this.ctx.storage.sql);
  readonly transcript = new Transcript(this.ctx.storage.sql);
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
  readonly calendar = new Calendar(this.ctx.storage.sql);
  protected readonly eventEdits = new EventEdits(this.calendar);
  readonly tasks = new Tasks(this.ctx.storage.sql);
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
  protected get workBilling(): "api" | undefined { return "api"; }
  readonly bots = new Bots(this.ctx.storage.sql, () => this.hasCore() && copied(this.core().store.sql), (bot, run, cut) => this.did(rows.botRan(bot, run, cut)), this.workBilling);
  /** The receipt each delete the window asked about gets once it's approved. */
  readonly receipts = new WeakMap<AppAction, Ask["receipt"]>();
  /** The invite a question about answering one is for. */
  readonly invites = new WeakMap<AppAction, string>();
  readonly prunedPushSockets = new WeakSet<WebSocket>();
  readonly revokedScanSockets = new WeakSet<WebSocket>();
  readonly weather = new Weather(this.ctx.storage);
  readonly suggestions = new Suggestions(this.ctx.storage.sql);
  /** Each install's model calls, in line for the places jarvis-keys gives it. */
  readonly lines = new Map<string, ModelLine>();
  /** Set once its storage is being deleted, so a request still ending can't write a row back. */
  wiped = false;
  /** Counts the window's deletes, so a run that was answering meanwhile keeps nothing it captured before. */
  deletions = 0;
  /** Opened catch-ups by suggestion id, kept in memory only: they quote Slack messages, which never go to storage. */
  catchups = new Map<string, { at: number; value: Catchup }>();
  /** The last read of the Gmail inbox, until a bulk change or an undo makes it stale. */
  inboxScan?: { at: number; scope: InboxScope; old: boolean; scan: Scan };
  readonly writtenTo = new WrittenTo(this.ctx.storage.sql);
  readonly writtenToReads = new Map<string, Promise<string[] | undefined>>();
  /** Clutter estimates in flight, one per Gmail account; when its next one is due is kept per account (`cleanupDue:<account>`). */
  readonly cleanupEstimates = new Map<string, Promise<{ total: number; month: number } | undefined>>();
  /** Items whose drafts are being written, so a feed.get and a feed.draft never pay twice for one, and the rank of the call that writes each. */
  readonly drafting = new Map<string, { rank: Rank }>();
  /** Requests waiting on an app's sign-in, by connection and app; memory only, so they never outlive this object. */
  readonly resumes = new Map<string, Resume>();
  readonly lateFeeds = new WeakSet<WebSocket>();
  readonly mailWaits = MAIL_RETRY_MS;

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
  protected gitHubKept(home: string | undefined): GitHubApp | undefined {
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
  protected whoopKept(home: string | undefined): Whoop | undefined {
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

  /** Finds his promises in what he sent, billed like his requests to the connected Mac's install; none while no Mac is connected. */
  promiseReader(home: string | undefined): Extract | undefined {
    const ws = this.ctx.getWebSockets()[0];
    if (!ws) return undefined;
    const { install } = (ws.deserializeAttachment() ?? {}) as Partial<Attachment>;
    return (said) => promiseReader(keysClient(this.env, install, undefined, undefined, this.budget(home), undefined, this.inLine(install, RANK.later)), this.env.MODEL)(said);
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

  /** Mail he hasn't been told of in a conversation he answers from Chat. Whoever tells him notes it as read, so it doesn't hold his next reply. */
  unseenInChat(run: Parameters<typeof unseen>[0], thread: string, drafts: HisDrafts, asked = Date.now(), seen?: string[], signal?: AbortSignal) {
    return unseen(run, thread, seen, signal, { after: "you were asked", at: Math.min(asked, this.feed.newestInChat(thread) ?? asked), asked }, drafts);
  }

  heldReply(apps: ComposioApps, action: AppAction, signal?: AbortSignal): Promise<{ text: string; question: string; app: string; newer: Raw[] } | undefined> {
    return appOps.heldReply(this, apps, action, signal);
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

  withMailReply(item: FeedItem, judged: boolean | null = this.recentMail.expects(item.id)): FeedItem {
    return feedOps.withMailReply(this, item, judged);
  }

  answerable(id: string): Kept | undefined {
    return feedOps.answerable(this, id);
  }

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
}
