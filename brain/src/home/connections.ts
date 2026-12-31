import { affirmative } from "../agent.ts";
import { type AppStatus, connectionKey, connectorRemoval, ComposioApps, COMPOSIO_TIMEOUT_MS, REMOVAL_GRACE_MS, type RemovalTarget } from "../apps.ts";
import { Refusal } from "../calendar.ts";
import { feedFailure, HOME_MAIL_REFRESH_MS } from "../feed.ts";
import { sha256 } from "../homes.ts";
import type { MailScope } from "../mail-actions.ts";
import { countByType, type MailScanFrame } from "../mail-connect-scan.ts";
import { calendarConnectOffers, readConnectedCalendar } from "../connect-calendar.ts";
import { homeBriefing } from "../home-briefing.ts";
import { closeReviews } from "../gmail-review.ts";
import type { MailRequest } from "../mail-contract.ts";
import { HELP_MS, MailDesk, mailLooks } from "../mail-desk.ts";
import { MAIL_SCAN_MS, type MailSource } from "../mail-source.ts";
import { outlookActionSource } from "../outlook-mail.ts";
import { outlookGrant, type OutlookGrantRequest, OUTLOOK_MAIL_USER_PREFIX } from "../outlook-grants.ts";
import { RANK } from "../line.ts";
import { keysClient } from "../keys.ts";
import { timeZoneOf } from "../location.ts";
import { isRequestId } from "../requests.ts";
import { ACCOUNT as GITHUB_ACCOUNT } from "../github-tools.ts";
import * as rows from "../did.ts";
import { isCleanup } from "../cleanup.ts";
import {
  CONNECT_SCAN_EXPIRY, CONNECT_SCAN_GMAIL_ACCOUNTS, OUTLOOK_CONNECT_EXPIRY, OUTLOOK_ENROLLED,
  RECEIPTS_REQUIRED_REFUSAL, RESUME_CHARS, RESUME_LINES, RESUME_MS, RESUMES, TOO_FAST,
} from "./constants.ts";
import { attached, connectAdd, connectOwner, connectPending, googleConnectSource } from "./helpers.ts";
import type {
  Attachment, ConnectAttempt, ConnectBinding, ConnectCallback, ConnectOwner, ConnectResult, GoogleConnectSource,
  Resume, SignIn,
} from "./types.ts";
import type { MailServices } from "./mail-services.ts";

type ConnectionHost = Pick<MailServices,
  | "admitted" | "allow" | "answer" | "apps" | "budget" | "calendar" | "catchups" | "checkMail"
  | "cleanupEstimates" | "clearConfirm" | "cloudReads" | "connectScanCapable" | "connectSocket"
  | "connectionRemoved" | "connectionRevision" | "coreOn" | "deskOf" | "did" | "feed" | "followups"
  | "homeCtx" | "homeEnv" | "homeMailDesk" | "inLine" | "inboxScan" | "mail" | "mailChanged"
  | "mailConnectScan" | "mailDesk" | "mailDeskFor" | "mailEnabled" | "mailJudge" | "mailTaught"
  | "mailboxCheck" | "mayApprove" | "metered" | "offerResumes" | "openSuggestions" | "outlookAccounts"
  | "outlookApps" | "outlookLinkRequests" | "outlookLinks" | "outlookMailEnabled" | "outlookProjectKeys"
  | "outlookReader" | "outlookRevocation" | "outlookSources" | "ownsConnectScan" | "pending" | "pendingAction"
  | "pendingConfirm" | "pendingNode" | "prunedPushSockets" | "pushApps" | "pushMailFeed" | "pushRemoval"
  | "pushToSocket" | "recorded" | "refeed" | "refreshMail" | "removals" | "removingConnection" | "repeats"
  | "resetMailUpdates" | "resumes" | "retireMailboxes" | "retiredMailbox" | "revokedScanSockets" | "runs"
  | "schedule" | "scopeSuggestions" | "socketOf" | "startGoogleConnectScan" | "startOutlookScan"
  | "suggestions" | "sweepResumes" | "tasks" | "tellReplied" | "updateAudience" | "verifyConnectSocket"
  | "wiped" | "withOutlookMailStatus" | "writtenTo" | "writtenToReads"
>;

/** A sign-in finished in the browser: push the fresh app list to the Home window. */
export async function appsConnected(host: ConnectionHost, key: string, app?: string, callback?: ConnectCallback): Promise<ConnectResult> {
  const revision = host.connectionRevision;
  if (host.wiped || !key || key !== (await host.homeCtx.storage.get<string>("appsKey"))) return;
  if (app === undefined || app === "gmail") {
    closeReviews(host);
    await (await host.homeMailDesk())?.forget();
  }
  if (app && googleConnectSource(app) && callback) {
    const settled = host.repeats.then(() => repeatedAccount(host, app, callback));
    host.repeats = settled.catch(() => {});
    const repeat = await settled;
    if (repeat) return "repeat";
  }
  if (app && callback?.status === "failed" && host.coreOn && !(app === "outlook" && callback.attempt)) {
    const key = callback.account ? await connectionKey(app, callback.account) : undefined;
    await host.pushApps(await host.homeCtx.storage.get<string>("homeName"), { slug: app, result: "failed", key }).catch(() => {});
  }
  if (callback?.attempt) {
    if (app === "outlook" && host.outlookMailEnabled()) return outlookConnected(host, callback);
    if (googleConnectSource(app)) return googleConnectCallback(host, app, callback);
    return;
  }
  if (callback?.status === "failed") return "failed";
  console.log(JSON.stringify({ event: "apps_connected" }));
  host.feed.invalidate();
  host.calendar.invalidate();
  host.tasks.invalidate(undefined, true);
  const home = host.homeCtx.getWebSockets().filter((ws) => !host.prunedPushSockets.has(ws) && !(ws.readyState >= 2))
    .map((ws) => attached(ws).home).find(Boolean);
  if (!home) return;
  const apps = await host.apps(home);
  if (!apps) return;
  const listed = await apps.list("accounts", host.mailboxCheck(home)).catch(() => {
    console.warn(JSON.stringify({ event: "apps_callback_refresh_failed" }));
    return undefined;
  });
  if (!listed || host.wiped) return;
  const expected = callback?.status === "success" && callback.account && app ? await connectionKey(app, callback.account) : undefined;
  const verified = expected && listed.find(({ slug }) => slug === app)?.accounts?.find((row) => row.key === expected && row.status === "connected");
  const outlook = await host.outlookAccounts(home);
  if (host.wiped || revision !== host.connectionRevision) return;
  const hash = verified && await sha256(callback!.account!);
  if (verified) host.recorded((record) => record.account(rows.connected(app!, expected, hash, verified.account)));
  let mail: WebSocket | undefined;
  for (const ws of host.homeCtx.getWebSockets()) {
    const link = attached(ws);
    if (link.home === home && host.pushToSocket(ws, JSON.stringify({ type: "apps", apps:
      host.withOutlookMailStatus(ws, listed, outlook) })) && !mail && link.install && link.mailActions) mail = ws;
  }
  host.offerResumes(listed);
  if (mail && (!callback?.account || verified) && (app === "gmail" || app === undefined) && listed.some(({ slug, status }) => slug === "gmail" && status === "connected")) {
    host.homeCtx.waitUntil(host.refreshMail(home, timeZoneOf(attached(mail).timeZone) ?? "America/Los_Angeles", mail, true));
  }
  return verified ? "verified" : undefined;
}

/** Whether this callback added an account already connected. If so it is gone again, and every window is told. */
async function repeatedAccount(host: ConnectionHost, source: GoogleConnectSource, callback: ConnectCallback): Promise<boolean> {
  if (!host.coreOn || !callback.account || !await host.homeCtx.storage.delete(connectAdd(source, callback.account))) return false;
  if (callback.status !== "success") return false;
  const home = await host.homeCtx.storage.get<string>("homeName");
  if (host.removingConnection) return false;
  host.removingConnection = source;
  let account: string | undefined;
  try {
    account = await (await host.apps(home, false))?.dropRepeat(source, callback.account).catch(() => undefined);
  } finally {
    host.removingConnection = undefined;
  }
  if (!account) return false;
  if ((await host.homeCtx.storage.get<ConnectAttempt>(connectPending(source)))?.account === callback.account) await host.homeCtx.storage.delete(connectPending(source));
  if (source === "gmail") await (await host.homeMailDesk())?.forget();
  await host.pushApps(home, { slug: source, result: "repeat", account, key: await connectionKey(source, callback.account) }).catch(() => {});
  return true;
}

/** Sends every window the apps as they are now, so a sign-in that ended while Home was open doesn't pass for a working one. */
export async function pushApps(host: ConnectionHost, home: string | undefined, signin?: SignIn): Promise<void> {
  const revision = host.connectionRevision;
  const listed = await (await host.apps(home))?.list("accounts", host.mailboxCheck(home));
  const outlook = await host.outlookAccounts(home);
  if (!listed || host.wiped || revision !== host.connectionRevision) return;
  for (const ws of host.homeCtx.getWebSockets()) if (attached(ws).home === home) host.pushToSocket(ws, JSON.stringify({ type: "apps", apps: host.withOutlookMailStatus(ws, listed, outlook), ...(signin ? { signin } : {}) }));
}

export function connectScanCapable(host: ConnectionHost, node: Partial<Attachment>): boolean {
  return !!(node.install && node.scanProgress && node.mailActions && host.homeEnv.COMPOSIO_API_KEY && host.homeEnv.BRAIN_URL);
}

export function connectSocket(host: ConnectionHost, home: string, owner: Pick<ConnectBinding, "node" | "conn" | "started">): WebSocket | undefined {
  if (host.wiped || Date.now() - owner.started >= CONNECT_SCAN_EXPIRY) return;
  return host.homeCtx.getWebSockets().find((ws) => {
    const link = attached(ws);
    return link.home === home && link.node === owner.node && link.conn === owner.conn && host.connectScanCapable(link)
      && !host.revokedScanSockets.has(ws) && !host.prunedPushSockets.has(ws) && !(ws.readyState >= 2);
  });
}

export async function verifyConnectSocket(host: ConnectionHost, home: string, owner: Pick<ConnectBinding, "node" | "conn" | "started">): Promise<WebSocket | undefined> {
  const ws = host.connectSocket(home, owner);
  if (!ws || await host.homeCtx.storage.get<boolean>("retiredNode:" + owner.node) || !await host.admitted(ws, true)) return;
  return host.connectSocket(home, owner) === ws ? ws : undefined;
}

export async function invalidateGoogleScans(host: ConnectionHost, node?: string, conn?: string): Promise<void> {
  const same = (owner: ConnectBinding | undefined) => owner !== undefined
    && (node === undefined || owner.node === node && (conn === undefined || owner.conn === conn));
  await Promise.all((["gmail", "googlecalendar"] as const).map(async (source) => {
    const pending = connectPending(source);
    const owner = connectOwner(source);
    if (same(await host.homeCtx.storage.get<ConnectAttempt>(pending))) await host.homeCtx.storage.delete(pending);
    if (same(await host.homeCtx.storage.get<ConnectOwner>(owner))) {
      await host.homeCtx.storage.delete(owner);
      await host.mailConnectScan.clear(source);
    }
  }));
}

export async function ownsConnectScan(host: ConnectionHost, source: GoogleConnectSource, owner: ConnectOwner): Promise<boolean> {
  return typeof owner.generation === "string" && (await host.homeCtx.storage.get<ConnectOwner>(connectOwner(source)))?.generation === owner.generation;
}

/** A removed mailbox, named to this home's specialist-capable Homes so they drop its people and tracked threads at once. */
export async function retiredMailbox(host: ConnectionHost, home: string, slug: string, account: string): Promise<void> {
  if (slug !== "gmail" && slug !== "outlook") return;
  const retired = JSON.stringify({ type: "apps", removed: { slug, mailKey: await sha256(account) } });
  for (const socket of host.homeCtx.getWebSockets()) {
    if (attached(socket).home === home && attached(socket).bots) host.pushToSocket(socket, retired);
  }
}

/** The Mail view's half of the brain, while MAIL_VIEW is on. */
export function mailDeskFor(host: ConnectionHost, home: string | undefined): MailDesk | undefined {
  return host.homeEnv.MAIL_VIEW === "on" ? host.deskOf(home) : undefined;
}

/** One per home, so its Composio sessions are reused. */
export function deskOf(host: ConnectionHost, home: string | undefined): MailDesk | undefined {
  if (!host.homeEnv.COMPOSIO_API_KEY || !home) return undefined;
  if (host.mailDesk?.home !== home) {
    let apps: Promise<ComposioApps | undefined> | undefined;
    host.mailDesk = { home, desk: new MailDesk({
      storage: host.homeCtx.storage, sql: host.homeCtx.storage.sql,
      sendingAs: (canDispatch, verifyDispatch) => host.apps(home, true, canDispatch, undefined, verifyDispatch),
      apps: (canDispatch) => canDispatch ? host.apps(home, true, canDispatch)
        : apps ??= host.apps(home).catch((error) => { apps = undefined; throw error; }),
      push: (items, ended) => {
        if (ended) host.did(rows.mailed(ended));
        const frame = JSON.stringify({ type: "mail.outbox", items });
        if (!host.wiped) for (const socket of host.homeCtx.getWebSockets()) if (attached(socket).home === home) host.pushToSocket(socket, frame);
      },
      wake: () => { host.homeCtx.waitUntil(host.schedule()); },
      replied: () => { if (!host.wiped) host.mailChanged(home); },
      saved: () => { if (!host.wiped) host.homeCtx.waitUntil(host.refeed(home, Date.now()).catch((error) => console.warn(JSON.stringify({ event: "feed_push_failed", ...feedFailure(error) })))); },
      over: (account, thread, its) => host.tellReplied(home, account, thread, its),
      later: (work) => host.homeCtx.waitUntil(work),
      timeZone: () => host.homeCtx.storage.get<string>("timeZone"),
      judged: async (account) => {
        const mailbox = `gmail:${await sha256(account)}:`;
        return (id) => host.homeEnv.MAIL_JUDGE === "on" ? host.mailJudge.get(mailbox + id) : undefined;
      },
    }) };
  }
  return host.mailDesk.desk;
}

/**
 * The Mail view's desk when no socket names the home: an alarm, a sign-in's callback, a removal. A home that has used
 * Mail keeps it with MAIL_VIEW off, so what he already sent goes out and a removed mailbox's words are deleted.
 */
export async function homeMailDesk(host: ConnectionHost): Promise<MailDesk | undefined> {
  if (host.wiped || (host.homeEnv.MAIL_VIEW !== "on" && !host.homeCtx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'mail_outbox'").toArray().length)) return undefined;
  return host.deskOf(await host.homeCtx.storage.get<string>("homeName"));
}

export async function mailRequest(host: ConnectionHost, ws: WebSocket, message: MailRequest): Promise<void> {
  const send = (answer: Record<string, unknown>) => { if (!(ws.readyState >= 2)) ws.send(JSON.stringify(answer)); };
  const refuse = (error: string) => send({ type: "error", id: message.id, error });
  const desk = host.mailDeskFor(attached(ws).home);
  if (!desk) return refuse("Mail isn't available");
  const helping = message.type === "mail.help";
  if (!(await host.allow(helping ? "request" : "mail"))) return refuse(TOO_FAST);
  if (!mailLooks(message) && !host.mayApprove(ws)) return refuse("device_key_required");
  if (host.wiped) return;
  const { home, install, conn } = attached(ws);
  if (message.type === "mail.review" || message.type === "mail.submit" || message.type === "mail.review.cancel") {
    desk.reviewSession(message, {
      home: host, socket: ws,
      live: () => !host.wiped && ws.readyState === 1 && attached(ws).home === home && attached(ws).conn === conn && host.mayApprove(ws),
    });
  }
  const mind = helping ? { model: host.homeEnv.MODEL,
    client: keysClient(host.homeEnv, install, undefined, undefined, host.budget(home, { waited: () => true, progress: { handoff: false, steps: 0 } }), undefined, { ...host.inLine(install, RANK.first), ms: HELP_MS,
      dispatch: () => { if (host.wiped || ws.readyState >= 2) throw new Error("The window closed"); } }) } : undefined;
  await desk.handle(message, (answer) => { if (!host.wiped) send({ ...answer }); }, mind, () => !host.wiped && ws.readyState < 2 && attached(ws).home === home && host.mayApprove(ws));
}

export async function connectionRemoved(host: ConnectionHost, slug: string, account: string): Promise<void> {
  const [hash, key] = await Promise.all([sha256(account), connectionKey(slug, account)]);
  if (account !== GITHUB_ACCOUNT) {
    host.recorded((record) => record.forgetAccount(slug, account));
    host.recorded((record) => record.account(rows.removed(slug, key)));
  }
  if (slug === "gmail") {
    closeReviews(host);
    await (await host.homeMailDesk())?.removed(key);
  }
  host.feed.removeConnection(slug, hash);
  if (slug === "gmail" || slug === "outlook") host.followups.disconnect(slug, hash);
  host.calendar.invalidate(slug, hash);
  host.tasks.invalidate(slug, true);
  host.suggestions.removeConnection(slug, hash, key);
  if (slug === "slack" || slug === "googlecalendar" || slug === "outlook") host.catchups.clear();
  if (slug === "gmail" || slug === "outlook") for (const kept of [host.mail, host.mailJudge, host.mailTaught]) kept.removeConnection(`${slug}:${hash}:`);
  if (slug === "gmail") {
    host.writtenTo.forget(hash);
    host.writtenToReads.delete(hash);
    host.cleanupEstimates.delete(hash);
    if (host.inboxScan?.scan.gmailAccount === account) host.inboxScan = undefined;
    if (isCleanup(host.pendingAction) && host.pendingAction.arguments.gmailCleanup.account === account) host.clearConfirm();
    await host.homeCtx.storage.delete(`cleanupDue:${hash}`);
  }
  if (googleConnectSource(slug)) {
    const pending = connectPending(slug);
    const owner = connectOwner(slug);
    if ((await host.homeCtx.storage.get<ConnectAttempt>(pending))?.account === account) await host.homeCtx.storage.delete(pending);
    if ((await host.homeCtx.storage.get<ConnectOwner>(owner))?.account === account) {
      await Promise.all([host.homeCtx.storage.delete(owner), host.mailConnectScan.clear(slug)]);
    }
  }
}

async function googleConnectCallback(host: ConnectionHost, source: GoogleConnectSource, callback: ConnectCallback): Promise<ConnectResult> {
  const revision = host.connectionRevision;
  const current = host.feed.current();
  const connectedAt = Date.now();
  const slot = connectPending(source);
  const pending = await host.homeCtx.storage.get<ConnectAttempt>(slot);
  if (!pending || pending.nonce !== callback.attempt || pending.account !== callback.account
    || connectedAt - pending.started >= CONNECT_SCAN_EXPIRY) return;
  if (callback.status === "failed") { await host.homeCtx.storage.delete(slot); return "failed"; }
  if (callback.status !== "success") return;
  const home = await host.homeCtx.storage.get<string>("homeName");
  const ws = home && await host.verifyConnectSocket(home, pending);
  if (!home || !ws) return;
  const [hash, key] = await Promise.all([sha256(pending.account), connectionKey(source, pending.account)]);
  const live = () => current(`${source}:${hash}:`) && host.connectSocket(home, pending) === ws;
  const apps = await host.apps(home, true, live);
  if (!apps || !live() || !await apps.activeAccount({ app: source, id: pending.account }, undefined, true).catch(() => false)) return;
  if (await host.verifyConnectSocket(home, pending) !== ws || (await host.homeCtx.storage.get<ConnectAttempt>(slot))?.nonce !== pending.nonce || !live()
    || !(await host.homeCtx.storage.delete(slot)) || !live()) return;
  const { nonce: _, ...binding } = pending;
  const owner = { ...binding, generation: crypto.randomUUID(), connection_key: key } satisfies ConnectOwner;
  const cancelOlder = host.mailConnectScan.cancel(source);
  await host.homeCtx.storage.put(connectOwner(source), owner);
  await cancelOlder;
  if (!await host.ownsConnectScan(source, owner) || !live() || revision !== host.connectionRevision) return;
  host.feed.invalidate(source);
  host.calendar.invalidate(source);
  host.tasks.invalidate(source, true);
  host.startGoogleConnectScan(home, source, connectedAt, owner);
  const listed = await apps.list("accounts").catch(() => undefined);
  if (listed) {
    const outlook = live() ? await host.outlookAccounts(home, live) : [];
    if (!await host.ownsConnectScan(source, owner) || !live() || revision !== host.connectionRevision) return;
    for (const socket of host.homeCtx.getWebSockets()) if (attached(socket).home === home) {
      host.pushToSocket(socket, JSON.stringify({ type: "apps", apps: host.withOutlookMailStatus(socket, listed, outlook) }));
    }
    host.offerResumes(listed);
  }
  host.recorded((record) => record.account(rows.connected(source, key, hash, listed?.find(({ slug }) => slug === source)?.accounts?.find((row) => row.key === key)?.account)));
  return await host.ownsConnectScan(source, owner) && live() && revision === host.connectionRevision ? "verified" : undefined;
}

export function startGoogleConnectScan(host: ConnectionHost, home: string, source: GoogleConnectSource, connectedAt: number,
  owner: ConnectOwner): MailScanFrame {
  const unchanged = host.feed.current();
  let foundIds = new Set<string>();
  const scan = host.mailConnectScan.start(source, connectedAt, async (deadline, stop, progress) => {
    const ws = await host.verifyConnectSocket(home, owner);
    if (!ws || !await host.ownsConnectScan(source, owner) || deadline.aborted) {
      return { read: 0, found: 0, incomplete: true };
    }
    const cancel = AbortSignal.any([stop, AbortSignal.timeout(Math.max(0, owner.started + CONNECT_SCAN_EXPIRY - Date.now()))]);
    const signal = AbortSignal.any([deadline, cancel]);
    const live = () => !cancel.aborted && host.connectSocket(home, owner) === ws;
    const current = async () => live() && await host.ownsConnectScan(source, owner) && live();
    const reads = await host.cloudReads(home, true, () => !signal.aborted && live(), signal, source === "googlecalendar" ? owner.account : undefined, true);
    signal.throwIfAborted();
    if (!live() || (source === "gmail" ? !reads.gmail.some(({ account }) => account === owner.account)
      : reads.google?.account.id !== owner.account)) return { read: 0, found: 0, incomplete: true };
    const now = Date.now();
    const timeZone = timeZoneOf(await host.homeCtx.storage.get<string>("timeZone")) ?? "America/Los_Angeles";
    if (!unchanged()) return { read: 0, found: 0, incomplete: true };
    const mailboxes = [...reads.gmail].sort((a, b) => Number(b.account === owner.account) - Number(a.account === owner.account))
      .slice(0, CONNECT_SCAN_GMAIL_ACCOUNTS);
    const scanMail = host.mailEnabled();
    const gmail = scanMail ? mailboxes : [];
    const counts = new Map<string, number>();
    const read = (mailbox: string, count: number) => {
      counts.set(mailbox, count);
      if (source === "gmail") progress([...counts.values()].reduce((sum, one) => sum + one, 0));
    };
    const [mailIncomplete, calendar] = await Promise.all([
      host.feed.scanMail(gmail, AbortSignal.any([deadline, AbortSignal.timeout(MAIL_SCAN_MS)]), true, { cancel, current, progress: read }),
      reads.google ? readConnectedCalendar(reads.google.run, now, timeZone, signal) : undefined,
    ]);
    signal.throwIfAborted();
    const mail = host.feed.mailScanState(gmail);
    const incomplete = mailIncomplete || (scanMail && mailboxes.length < reads.gmail.length)
      || reads.calendarUnavailable === true || calendar?.incomplete === true;
    if (gmail.length < reads.gmail.length) mail.completeApps.delete("gmail");
    const next = await host.feed.readFacts(gmail, timeZone, signal);
    if (!await current() || !unchanged()) return { read: 0, found: 0, incomplete: true };
    const found = host.mail.candidates(host.feed.newMail(gmail), now, {}, { timeZone, localOnly: true })
      .filter(({ item }) => !item || !mail.answered.has(item));
    if (reads.google && calendar) found.push(...calendarConnectOffers(calendar.events, reads.google.key, now, timeZone));
    await host.scopeSuggestions(found, gmail, reads.google);
    if (!await current() || signal.aborted || !unchanged()) return { read: 0, found: 0, incomplete: true };
    host.suggestions.found(found, now, [], undefined, (item) => host.feed.hidden(item), mail);
    if (reads.google && calendar) {
      host.suggestions.reconcileCalendarConnect(reads.google.key, now, calendar.until, calendar.evidence, !calendar.incomplete);
    }
    foundIds = new Set(found.map(({ suggestion }) => suggestion.id));
    if (gmail.length) {
      host.homeCtx.waitUntil(host.homeCtx.storage.put("mailCheckAt", Math.min(Date.now() + HOME_MAIL_REFRESH_MS, next ?? Infinity))
        .then(() => host.schedule()).catch(() => {}));
    }
    for (const ws of host.homeCtx.getWebSockets()) if (attached(ws).home === home && (attached(ws).suggestions || host.connectScanCapable(attached(ws)))) {
      host.pushToSocket(ws, JSON.stringify({ type: "suggestions", suggestions: host.openSuggestions(ws) }));
    }
    const sockets = host.homeCtx.getWebSockets().filter((ws) => attached(ws).home === home && attached(ws).digest);
    if (gmail.length && sockets.length) {
      host.homeCtx.waitUntil(host.pushMailFeed(sockets, home, timeZone, reads.gmail, [], true, host.updateAudience(), reads.gmailCurrent).catch(() => {}));
    }
    const shown = host.openSuggestions().filter(({ id }) => foundIds.has(id));
    return { read: source === "gmail" ? mail.read : calendar?.read ?? 0, found: shown.length, foundBy: countByType(shown.map(({ rule }) => rule.id)), incomplete, capped: !calendar?.incomplete && !reads.calendarUnavailable && mailboxes.length === reads.gmail.length && mail.capped };
  }, (frame) => {
    if (frame.state !== "running") host.did(rows.scanned(frame));
    const origin = host.connectSocket(home, owner);
    if (!origin) return;
    if (frame.state !== "running") console.log(JSON.stringify({ event: "home_connect_scan", source, state: frame.state,
      read: frame.read, found: frame.found, since_connect_ms: Date.now() - frame.connected_at }));
    for (const ws of host.homeCtx.getWebSockets()) {
      const link = attached(ws);
      if (link.home !== home || !host.connectScanCapable(link)) continue;
      const speak = frame.found && ws === origin && link.localSpeech === true
        ? { mode: "count", text: homeBriefing(host.openSuggestions(ws), frame.state === "done", true).text } : undefined;
      host.pushToSocket(ws, JSON.stringify({ ...frame, ...(speak ? { speak } : {}) }));
    }
  }, owner.generation, owner.connection_key);
  host.homeCtx.waitUntil(scan.work.catch(() => console.warn(JSON.stringify({ event: "home_connect_scan", source, state: "failed" }))));
  return scan.frame;
}

export function outlookMailEnabled(host: ConnectionHost): boolean {
  return host.homeEnv.OUTLOOK_MAIL === "on" && Boolean(host.homeEnv.COMPOSIO_API_KEY && host.homeEnv.OUTLOOK_MAIL_COMPOSIO_API_KEY
    && host.homeEnv.OUTLOOK_MAIL_COMPOSIO_API_KEY !== host.homeEnv.COMPOSIO_API_KEY && host.homeEnv.BRAIN_URL && host.homeEnv.OUTLOOK_MAIL_AUTH_CONFIG_ID
    && host.homeEnv.OUTLOOK_MAIL_BROKER?.outlookMailConfig && host.homeEnv.OUTLOOK_MAIL_BROKER?.outlookMailGrant);
}

export async function outlookApps(host: ConnectionHost, home: string, canDispatch?: () => boolean, key?: string, verifyDispatch?: (signal?: AbortSignal) => Promise<boolean>): Promise<ComposioApps | undefined> {
  const apiKey = host.homeEnv.OUTLOOK_MAIL_COMPOSIO_API_KEY;
  if (!apiKey || apiKey === host.homeEnv.COMPOSIO_API_KEY) return;
  const user = OUTLOOK_MAIL_USER_PREFIX + await sha256(home);
  const callback = key && host.homeEnv.BRAIN_URL ? `${host.homeEnv.BRAIN_URL}/v1/apps/connected?home=${encodeURIComponent(home)}&key=${encodeURIComponent(key)}` : undefined;
  return new ComposioApps(apiKey, user, {
    get: async () => undefined, put: async () => {},
    removed: ({ id }) => { for (const link of host.outlookLinks.list()) if (link.account === id) host.recorded((record) => record.forgetAccount("outlook", link.id)); },
  }, canDispatch ? host.metered("composio", home, canDispatch, true, verifyDispatch) : undefined, callback);
}

export async function outlookProjectKeys(host: ConnectionHost) {
  const generic = host.homeEnv.COMPOSIO_API_KEY;
  const mail = host.homeEnv.OUTLOOK_MAIL_COMPOSIO_API_KEY;
  if (!generic || !mail || generic === mail) return;
  const [genericFingerprint, mailFingerprint] = await Promise.all([sha256(generic), sha256(mail)]);
  return { generic, mail, fingerprints: { genericFingerprint, mailFingerprint } };
}

async function verifyOutlookGrant(host: ConnectionHost, request: OutlookGrantRequest, audience: string, apps: ComposioApps, signal?: AbortSignal) {
  if (!host.outlookMailEnabled() || host.wiped || request.config !== host.homeEnv.OUTLOOK_MAIL_AUTH_CONFIG_ID || signal?.aborted) return;
  const broker = host.homeEnv.OUTLOOK_MAIL_BROKER!;
  const proof = outlookGrant(await broker.outlookMailGrant(request), request, audience);
  if (!proof || !host.outlookMailEnabled() || host.wiped || signal?.aborted) return;
  if (await apps.activeOutlookGrant(request.account, request.config, signal)) return proof;
}

export async function outlookReader(host: ConnectionHost, home: string, id: string, signal?: AbortSignal, canDispatch?: (read?: boolean) => boolean) {
  const link = host.outlookLinks.get(id);
  if (!link || !host.outlookMailEnabled() || link.user !== OUTLOOK_MAIL_USER_PREFIX + await sha256(home)) return;
  const keys = await host.outlookProjectKeys();
  if (!keys || keys.fingerprints.genericFingerprint !== link.keys.genericFingerprint || keys.fingerprints.mailFingerprint !== link.keys.mailFingerprint) return;
  const allowed = () => host.outlookMailEnabled() && !host.wiped && !signal?.aborted && canDispatch?.(true) !== false
    && keys.generic === host.homeEnv.COMPOSIO_API_KEY && keys.mail === host.homeEnv.OUTLOOK_MAIL_COMPOSIO_API_KEY
    && link.config === host.homeEnv.OUTLOOK_MAIL_AUTH_CONFIG_ID && Boolean(host.outlookLinks.get(id));
  const verifyDispatch = async (apps: ComposioApps, abort?: AbortSignal) => {
    const proof = await verifyOutlookGrant(host, { user: link.user, config: link.config, project: link.project, account: link.account, attempt: link.attempt }, link.audience, apps, abort);
    return !!proof && proof.generation === link.generation && proof.issuer === link.issuer && proof.tenant === link.tenant && proof.principal === link.principal;
  };
  let apps: ComposioApps | undefined;
  apps = await host.outlookApps(home, allowed, undefined, (abort) => apps ? verifyDispatch(apps, abort) : Promise.resolve(false));
  if (!apps || !allowed()) return;
  const client = apps;
  const run: MailSource["run"] = async (tool, args, deadline) => {
    if (!allowed() || host.removals.unresolved(home).links.has(id)) throw new Refusal("That Outlook connection has changed. Reconnect Outlook and try again.");
    const abort = deadline && signal ? AbortSignal.any([deadline, signal]) : deadline ?? signal;
    const result = await client.execute(tool, args, abort, { app: "outlook", id: link.account });
    if (!allowed()) throw new Refusal("That Outlook connection has changed. Reconnect Outlook and try again.");
    return result;
  };
  return { run, allowed, verify: () => verifyDispatch(client, signal).then((valid) => valid && allowed()) };
}

/** `withSuspended` keeps a mailbox whose removal is unresolved, only to report its grant; nothing may read it. */
export async function outlookSources(host: ConnectionHost, home: string | undefined, signal?: AbortSignal, canDispatch?: () => boolean, withSuspended = false): Promise<MailSource[]> {
  if (!home || !host.outlookMailEnabled()) return [];
  const suspended = host.removals.unresolved(home).links;
  const kept = new Set<string>();
  const links = await Promise.all(host.outlookLinks.list().filter(({ id }) => withSuspended || !suspended.has(id)).map(async ({ id }) => {
    const key = await sha256(id);
    const reader = await host.outlookReader(home, id, signal, canDispatch);
    const valid = await reader?.verify().catch(() => undefined);
    if (valid !== false || !reader?.allowed()) kept.add(key);
    return reader && valid ? { app: "outlook" as const, account: id, key, run: reader.run, allowed: reader.allowed } : undefined;
  }));
  host.retireMailboxes(home, "outlook", kept);
  const active = links.filter((link) => link?.allowed());
  return active.flatMap((link) => link ? [{ ...link, multi: active.length > 1 }] : []);
}

export async function outlookMessageFor(host: ConnectionHost, home: string | undefined, scope: MailScope, signal?: AbortSignal, canDispatch?: () => boolean) {
  if (!home || scope.app !== "outlook" || !scope.account) return;
  const reader = await host.outlookReader(home, scope.account, signal, canDispatch);
  const content = reader && await outlookActionSource(reader.run, scope.message, scope.thread).catch(() => undefined);
  const fingerprint = content && await sha256(JSON.stringify(content));
  if (reader && content && fingerprint && reader.allowed()) return { content, fingerprint, stillLinked: reader.allowed };
}

export async function outlookAccounts(host: ConnectionHost, home?: string, allowed?: () => boolean): Promise<NonNullable<AppStatus["accounts"]>> {
  if (!home || !host.outlookMailEnabled()) return [];
  const user = OUTLOOK_MAIL_USER_PREFIX + await sha256(home);
  const sources = await host.outlookSources(home, undefined, allowed, true).catch(() => []);
  const verified = new Set(sources.map(({ account }) => account));
  return Promise.all(host.outlookLinks.list().filter((link) => link.user === user).map(async ({ id }) => ({
    key: await connectionKey("outlook", id), status: verified.has(id) ? "connected" as const : "error" as const,
  })));
}

function outlookStatus(accounts: NonNullable<AppStatus["accounts"]>): AppStatus {
  return { slug: "outlook", name: "Outlook", status: accounts.some(({ status }) => status === "connected") ? "connected" : "error",
    ...(accounts.length ? { accounts } : { error: "outlook_connect_failed" }) };
}

export function withOutlookMailStatus(host: ConnectionHost, ws: WebSocket, listed: AppStatus[], accounts: NonNullable<AppStatus["accounts"]>): AppStatus[] {
  const apps = !attached(ws).scanProgress || !host.outlookMailEnabled() ? listed
    : [...listed.filter(({ slug }) => slug !== "outlook"), ...(accounts.length ? [outlookStatus(accounts)] : [])];
  const home = attached(ws).home;
  const unconfirmed = home ? host.removals.unresolved(home).keys : new Set<string>();
  if (!unconfirmed.size) return apps;
  return apps.map((app) => !app.accounts?.some(({ key }) => unconfirmed.has(key)) ? app
    : { ...app, accounts: app.accounts.map((account) => unconfirmed.has(account.key) ? { ...account, removal: "unconfirmed" as const } : account) });
}

function outlookIdle(host: ConnectionHost): boolean {
  const pending = host.outlookLinks.pending();
  return !host.outlookRevocation && !host.outlookLinkRequests.size && (!pending || Date.now() - pending.started >= OUTLOOK_CONNECT_EXPIRY);
}

/** Local cleanup after the isolated inventory showed the grant gone; safe to repeat after a restart. */
async function finishOutlookRemoval(host: ConnectionHost, target: RemovalTarget) {
  if (target.link) host.outlookLinks.remove(target.link, target.account);
  await host.mailConnectScan.clear("outlook");
  if (target.empty && outlookIdle(host) && !host.outlookLinks.list().length && await host.homeCtx.storage.get<string>(OUTLOOK_ENROLLED) === target.project) {
    await host.homeCtx.storage.delete(OUTLOOK_ENROLLED);
  }
}

export async function removeOutlookConnection(host: ConnectionHost, home: string, key: string, audit: ReturnType<typeof connectorRemoval>,
  dispatch: (current: () => boolean) => Promise<boolean>, generic: ComposioApps) {
  const candidates = await Promise.all(host.outlookLinks.list().map(async (link) => await connectionKey("outlook", link.id) === key ? link : undefined));
  const link = candidates.find(Boolean);
  const idle = () => outlookIdle(host);
  if (!link || !idle() || await host.homeCtx.storage.get<string>(OUTLOOK_ENROLLED) !== link.keys.mailFingerprint) {
    throw new Refusal("Couldn't verify this Outlook connection.");
  }
  const reader = await host.outlookReader(home, link.id, undefined, idle);
  const isolated = reader && await host.outlookApps(home);
  if (!reader || !isolated || !reader.allowed()) throw new Refusal("Outlook is no longer connected.");
  const apps = await generic.list("accounts");
  if (!reader.allowed()) throw new Refusal("The Outlook connection changed.");
  const empty = await isolated.removeOutlook(link.account, link.config, audit, async () =>
    reader.allowed() && await reader.verify() && await dispatch(reader.allowed),
    host.removals.journal(home, "outlook", key, link.id));
  await finishOutlookRemoval(host, { account: link.account, project: link.keys.mailFingerprint, link: link.id, empty });
  return { account: link.id, apps };
}

export async function listConnections(host: ConnectionHost, home: string, ws: WebSocket, id: string, apps: ComposioApps, history: boolean, admit?: (listed: AppStatus[]) => void) {
  const revision = host.connectionRevision;
  const unfinished = host.removals.list(home).filter(({ state, target }) => (state === "pending" || state === "absent") && target);
  const pending = unfinished.filter(({ state }) => state === "pending");
  const managed = unfinished.some(({ target }) => target?.link);
  const inventory = pending.some(({ target }) => !target?.link) ? await apps.removalInventory(host.mailboxCheck(home)) : undefined;
  const listed = inventory?.apps ?? await apps.list("accounts", host.mailboxCheck(home));
  const enrolled = pending.some(({ target }) => target?.link) && await host.homeCtx.storage.get<string>(OUTLOOK_ENROLLED);
  const isolated = enrolled && host.outlookMailEnabled() && enrolled === await sha256(host.homeEnv.OUTLOOK_MAIL_COMPOSIO_API_KEY!)
    ? await host.outlookApps(home) : undefined;
  const mail = await isolated?.removalInventory();
  const fresh: { slug: string; key: string }[] = [];
  if (host.wiped || revision !== host.connectionRevision || host.removingConnection) throw new Refusal("A connection changed. Refresh your apps.");
  if (unfinished.length) host.removingConnection = managed ? "outlook" : unfinished[0].slug;
  try {
    for (const { slug, key, state, at, settled, target: journaled } of unfinished) {
      let target = journaled!;
      if (state === "pending") {
        const rows = target.link ? mail : inventory;
        if (!rows || rows.project !== target.project) continue;
        if (rows.ids.has(target.account)) {
          if (Date.now() >= (settled ?? at + COMPOSIO_TIMEOUT_MS) + REMOVAL_GRACE_MS) host.removals.notRemoved(home, key);
          continue;
        }
        target = { ...target, empty: rows.ids.size === 0 };
        host.removals.absent(home, key, target);
      }
      if (target.link) await finishOutlookRemoval(host, target);
      if (host.wiped) return;
      await host.connectionRemoved(slug, target.link ?? target.account);
      await host.retiredMailbox(home, slug, target.link ?? target.account);
      host.removals.verified(home, key);
      fresh.push({ slug, key });
    }
    const removals = host.removals.list(home).filter(({ state, announced }) => state === "verified" && (history || !announced)).map(({ slug, key }) => ({ slug, key }));
    const outlook = attached(ws).scanProgress || fresh.length ? await host.outlookAccounts(home) : [];
    if (host.wiped || revision !== host.connectionRevision || (!unfinished.length && host.removingConnection)) throw new Refusal("A connection changed. Refresh your apps.");
    if (fresh.some(({ slug }) => slug === "gmail")) host.resetMailUpdates(home);
    for (const removed of fresh) host.pushRemoval(home, ws, listed, outlook, removed);
    admit?.(listed);
    const frame = { type: "apps", id, apps: host.withOutlookMailStatus(ws, listed, outlook), ...(removals.length ? { removals } : {}) };
    if (attached(ws).home === home && host.pushToSocket(ws, JSON.stringify(frame)) && id) host.removals.announced(home, removals.map(({ key }) => key));
  } finally {
    if (unfinished.length) host.removingConnection = undefined;
    if (fresh.length) host.connectionRevision++;
  }
}

export function pushRemoval(host: ConnectionHost, home: string, except: WebSocket, listed: AppStatus[], outlook: NonNullable<AppStatus["accounts"]>, removed: { slug: string; key: string }) {
  for (const socket of host.homeCtx.getWebSockets()) if (socket !== except && attached(socket).home === home) {
    host.pushToSocket(socket, JSON.stringify({ type: "apps", apps: host.withOutlookMailStatus(socket, listed, outlook), removed }));
  }
}

export function disconnectOutlookMail(host: ConnectionHost, home: string, audit?: ReturnType<typeof connectorRemoval>): Promise<void> {
  if (host.outlookRevocation) return host.outlookRevocation;
  const linked = host.outlookLinks.list().length > 0;
  host.outlookLinks.clear();
  host.feed.disconnect("outlook");
  host.followups.disconnect("outlook");
  host.suggestions.found([], Date.now(), ["outlook"]);
  return host.outlookRevocation = (async () => {
    await host.mailConnectScan.clear("outlook");
    await Promise.allSettled(host.outlookLinkRequests);
    const enrolled = await host.homeCtx.storage.get<string>(OUTLOOK_ENROLLED);
    if (!linked && !enrolled) return;
    const key = host.homeEnv.OUTLOOK_MAIL_COMPOSIO_API_KEY;
    if (!key || !enrolled || enrolled !== await sha256(key) || key !== host.homeEnv.OUTLOOK_MAIL_COMPOSIO_API_KEY) {
      throw new Refusal("Couldn't revoke Outlook mail with this project credential. Restore the original credential and retry.");
    }
    const apps = await host.outlookApps(home);
    if (!apps) throw new Refusal("Couldn't revoke Outlook mail. Try again.");
    await apps.disconnectAll(audit);
    await host.homeCtx.storage.delete(OUTLOOK_ENROLLED);
  })().finally(() => { host.outlookRevocation = undefined; });
}

async function outlookConnected(host: ConnectionHost, callback: ConnectCallback): Promise<ConnectResult> {
  const revision = host.connectionRevision;
  if (host.wiped || host.outlookRevocation) return;
  const pending = host.outlookLinks.pending();
  if (!pending || callback.attempt !== pending.attempt || Date.now() - pending.started >= OUTLOOK_CONNECT_EXPIRY
      || (callback.account !== pending.account && (callback.account !== null || callback.status !== "failed"))) return;
  const home = await host.homeCtx.storage.get<string>("homeName");
  if (!home || pending.user !== OUTLOOK_MAIL_USER_PREFIX + await sha256(home)) return;
  const keys = await host.outlookProjectKeys();
  const allowed = () => host.outlookMailEnabled() && !host.wiped && !host.outlookRevocation
    && keys?.generic === host.homeEnv.COMPOSIO_API_KEY && keys?.mail === host.homeEnv.OUTLOOK_MAIL_COMPOSIO_API_KEY
    && pending.config === host.homeEnv.OUTLOOK_MAIL_AUTH_CONFIG_ID && Date.now() - pending.started < OUTLOOK_CONNECT_EXPIRY;
  const apps = keys && keys.fingerprints.genericFingerprint === pending.keys.genericFingerprint && keys.fingerprints.mailFingerprint === pending.keys.mailFingerprint
    ? await host.outlookApps(home, allowed) : undefined;
  const expected = { user: pending.user, config: pending.config, project: pending.project, account: pending.account, attempt: pending.attempt };
  const proof = callback.status === "success" && apps
    ? await verifyOutlookGrant(host, expected, pending.audience, apps).catch(() => undefined) : undefined;
  const connected = !!proof && allowed();
  if (!host.outlookLinks.finish(pending.attempt, connected ? pending : undefined, connected ? proof : undefined)) return;
  const connectedAt = Date.now();
  console.log(JSON.stringify({ event: "outlook_mail_connect", status: connected ? "connected" : "failed", duration_ms: connectedAt - pending.started }));
  const listed = await (await host.apps(home))?.list(connected ? "accounts" : "home").catch(() => undefined);
  const accounts = await host.outlookAccounts(home, allowed);
  const linked = host.outlookLinks.list().find((link) => link.attempt === pending.attempt);
  const key = linked && await connectionKey("outlook", linked.id);
  if (!allowed() || revision !== host.connectionRevision || (connected && !accounts.some((account) => account.key === key && account.status === "connected"))) return;
  if (listed) {
    const frame = JSON.stringify({ type: "apps", apps: [...listed.filter((app) => app.slug !== "outlook"), outlookStatus(accounts)] });
    for (const socket of host.homeCtx.getWebSockets()) if (attached(socket).home === home && attached(socket).scanProgress) host.pushToSocket(socket, frame);
  }
  if (connected && linked && key) {
    const hash = await sha256(linked.id);
    host.recorded((record) => record.account(rows.connected("outlook", key, hash, accounts.find((account) => account.key === key)?.account)));
  }
  if (connected && !host.wiped) host.startOutlookScan(home, connectedAt);
  return connected ? "verified" : callback.status === "failed" ? "failed" : undefined;
}

export function startOutlookScan(host: ConnectionHost, home: string, connectedAt: number): MailScanFrame {
  const send = (frame: MailScanFrame) => {
    if (host.wiped) return;
    if (frame.state !== "running") host.did(rows.scanned(frame));
    if (frame.state !== "running") console.log(JSON.stringify({ event: "outlook_mail_scan", status: frame.state,
      read: frame.read, found: frame.found, duration_ms: Date.now() - frame.started_at, since_connect_ms: Date.now() - frame.connected_at }));
    for (const socket of host.homeCtx.getWebSockets()) if (attached(socket).home === home && attached(socket).scanProgress) {
      host.pushToSocket(socket, JSON.stringify(frame));
    }
  };
  const scan = host.mailConnectScan.start("outlook", connectedAt, async (signal) => {
    await host.feed.invalidateOutlookAfterRead();
    signal.throwIfAborted();
    const outlook = await host.outlookSources(home, signal, () => !host.wiped);
    signal.throwIfAborted();
    if (!outlook.length) return { read: 0, found: 0, incomplete: true };
    const timeZone = (await host.homeCtx.storage.get<string>("timeZone")) ?? "America/Los_Angeles";
    const now = Date.now();
    const incomplete = await host.feed.scanMail(outlook, signal);
    signal.throwIfAborted();
    const state = host.feed.mailScanState(outlook);
    const candidates = await host.checkMail(home, now, timeZone, outlook, { localOnly: true, alreadyScanned: true });
    await host.scopeSuggestions(candidates, outlook);
    signal.throwIfAborted();
    if (host.wiped) return { read: 0, found: 0, incomplete: true };
    host.suggestions.found(candidates, now, [], undefined, (item) => host.feed.hidden(item), state);
    await host.homeCtx.storage.put("mailCheckAt", now + HOME_MAIL_REFRESH_MS);
    host.homeCtx.waitUntil(host.schedule().catch(() => {}));
    for (const socket of host.homeCtx.getWebSockets()) if (attached(socket).home === home && attached(socket).suggestions) {
      host.pushToSocket(socket, JSON.stringify({ type: "suggestions", suggestions: host.openSuggestions(socket) }));
    }
    const ids = new Set(candidates.map(({ suggestion }) => suggestion.id));
    const shown = host.openSuggestions().filter((item) => ids.has(item.id));
    return { read: state.read, found: shown.length, foundBy: countByType(shown.map(({ rule }) => rule.id)), incomplete };
  }, send);
  host.homeCtx.waitUntil(scan.work.catch(() => console.warn(JSON.stringify({ event: "outlook_mail_scan", status: "failed" }))));
  return scan.frame;
}

/**
 * Keeps a request that stopped for an app's sign-in, in memory only, then offers it at once if the app is already
 * connected (a sign-in can land before the turn ends). Never a confirmation's answer: that belongs to its own question.
 */
export async function armResume(host: ConnectionHost, resume: Resume, home: string | undefined): Promise<void> {
  if (affirmative(resume.request) || resume.request.length > RESUME_CHARS || resume.request.split(/\r\n|[\n\v\f\r\u0085\u2028\u2029]/).length > RESUME_LINES) return;
  const key = `${resume.conn}:${resume.slug}`;
  host.resumes.delete(key);
  host.resumes.set(key, resume);
  for (const old of host.resumes.keys()) if (host.resumes.size > RESUMES) host.resumes.delete(old);
  await host.schedule();
  const apps = await host.apps(home);
  if (apps) host.offerResumes(await apps.list().catch(() => []));
}

/**
 * Each kept request whose app now lists as connected goes back to the device it came from as a "resume" offer, once.
 * Nothing runs here: his tap on that device sends it again as a new request, through the usual admission and consent.
 */
export function offerResumes(host: ConnectionHost, listed: AppStatus[]): void {
  host.sweepResumes();
  for (const [key, resume] of host.resumes) {
    if (resume.offer) continue;
    const app = listed.find((one) => one.slug === resume.slug && one.status === "connected");
    if (!app) continue;
    const ws = host.socketOf(resume.conn);
    if (!ws || ws.readyState !== WebSocket.OPEN) { host.resumes.delete(key); continue; }
    const offer = crypto.randomUUID();
    if (!host.pushToSocket(ws, JSON.stringify({ type: "resume", offer, app: app.slug, name: app.name, ...(app.account ? { account: app.account } : {}), request: resume.request, expires_at: resume.at + RESUME_MS }))) continue;
    resume.offer = offer;
    resume.name = app.name;
    resume.account = app.account;
    console.log(JSON.stringify({ event: "apps_resume_offered", app: resume.slug }));
  }
}

/** Kept requests last RESUME_MS from the turn that stopped for the sign-in, offered or not. */
export function sweepResumes(host: ConnectionHost): void {
  for (const [key, resume] of host.resumes) if (Date.now() - resume.at > RESUME_MS) host.resumes.delete(key);
}

/**
 * His tap on Finish it, from the Mac's own window where only a physical click or key counts (Home's web view can't send it).
 * It must name the exact offer, from the socket it went to, and runs once, while fresh and that device is still signed in,
 * all checked again after the waits. A question waiting for his answer or a run still going on that device comes first.
 */
export async function finishResume(host: ConnectionHost, ws: WebSocket, id: string, offer: string, source: unknown): Promise<void> {
  const fail = (error: string) => ws.send(JSON.stringify({ type: "error", id, error }));
  const { conn, node, kind } = attached(ws);
  if (source !== "tap" || kind !== "mac") return fail("tap_required");
  if (attached(ws).receiptsRequired) return fail(RECEIPTS_REQUIRED_REFUSAL);
  const find = () => {
    host.sweepResumes();
    return [...host.resumes].find(([, resume]) => resume.offer === offer && resume.conn === conn);
  };
  const kept = find();
  if (!kept || !isRequestId(id)) return fail("That request has expired. Ask Remy again.");
  if (!(await host.allow("request"))) return fail(TOO_FAST);
  if (!(await host.admitted(ws, true))) return;
  const [key, resume] = kept;
  if (find()?.[1] !== resume || host.socketOf(conn) !== ws || ws.readyState !== WebSocket.OPEN) return fail("That request has expired. Ask Remy again.");
  const busy = [...host.runs.values()].some((run) => run.from === conn)
    || (host.pendingNode === node && (host.pending !== undefined || host.pendingAction !== undefined || host.pendingConfirm !== undefined));
  if (busy) {
    fail("Answer what Remy's waiting on first, then tap Finish it.");
    return void ws.send(JSON.stringify({ type: "resume", offer, app: resume.slug, name: resume.name, ...(resume.account ? { account: resume.account } : {}), request: resume.request, expires_at: resume.at + RESUME_MS }));
  }
  host.resumes.delete(key);
  ws.send(JSON.stringify({ type: "ok", id }));
  console.log(JSON.stringify({ event: "apps_resumed", app: resume.slug }));
  await host.answer(ws, id, resume.request, [], "typed", undefined, "", false, undefined, undefined, undefined, false, undefined, { turn: resume.turn, until: resume.at + RESUME_MS });
}
