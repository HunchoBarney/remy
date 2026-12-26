import { type AppAction, type AppStatus, ComposioApps, ComposioError, connectionKey, type ConnectionRemovals, connectorRemoval } from "../apps.ts";
import { billingAccounts, billingAction } from "../billing.ts";
import type { BotFollowups } from "../bot-followups.ts";
import { type Calendar, Refusal } from "../calendar.ts";
import { type InboxScope, isCleanup, type Scan, type WrittenTo } from "../cleanup.ts";
import * as rows from "../did.ts";
import type { Feed } from "../feed.ts";
import type { GitHubApp } from "../github.ts";
import { sha256 } from "../homes.ts";
import type { MailActions } from "../mail-actions.ts";
import type { MailConnectScan, MailScanFrame } from "../mail-connect-scan.ts";
import type { MailDesk } from "../mail-desk.ts";
import type { MailJudge } from "../mail-judge.ts";
import type { MailTaught } from "../mail-taught.ts";
import { outlookMailConfig, type OutlookLinks, OUTLOOK_MAIL_USER_PREFIX } from "../outlook-grants.ts";
import type { Plan } from "../plans.ts";
import type { Suggestions } from "../suggest.ts";
import type { Tasks } from "../tasks.ts";
import type { Whoop } from "../whoop.ts";
import { OUTLOOK_ENROLLED } from "./constants.ts";
import { attached, connectAdd, connectOwner, connectPending, googleConnectSource } from "./helpers.ts";
import type { Env } from "./env.ts";
import type { Attachment, ConnectAttempt, ConnectBinding, ConnectOwner, GoogleConnectSource, SendApproval } from "./types.ts";
import type { WindowContext, WindowInputMessage } from "./window-shared.ts";

type AppsWindowMessage = Extract<
  WindowInputMessage,
  { type: "apps.list" | "apps.catalog" | "apps.connect" | "apps.remove" | "apps.disconnect" | "scan.status" | "scan.retry" | "github.status" | "github.connect" | "github.disconnect" | "github.token" | "whoop.status" | "whoop.connect" | "whoop.disconnect" | "whoop.day" | "usage.get" | "billing.open" }
>;

interface WindowAppsHost {
  readonly homeCtx: DurableObjectState;
  readonly homeEnv: Env;
  readonly feed: Feed;
  readonly followups: BotFollowups;
  readonly calendar: Calendar;
  readonly tasks: Tasks;
  readonly suggestions: Suggestions;
  readonly mail: MailActions;
  readonly mailJudge: MailJudge;
  readonly mailTaught: MailTaught;
  readonly mailConnectScan: MailConnectScan;
  readonly outlookLinks: OutlookLinks;
  readonly outlookLinkRequests: Set<Promise<unknown>>;
  readonly removals: ConnectionRemovals;
  readonly updateInventoryRequests: WeakMap<WebSocket, number>;
  readonly prunedPushSockets: WeakSet<WebSocket>;
  readonly writtenTo: WrittenTo;
  readonly writtenToReads: Map<string, Promise<string[] | undefined>>;
  readonly coreOn: boolean;
  gmailUnlinks: number;
  updateGeneration: number;
  connectionRevision: number;
  removingConnection?: string;
  outlookRevocation?: Promise<void>;
  inboxScan?: { at: number; scope: InboxScope; old: boolean; scan: Scan };
  pendingAction?: AppAction;
  wiped: boolean;
  gitHub(home: string | undefined): GitHubApp | undefined;
  gitHubMac(ws: WebSocket): boolean;
  whoop(home: string | undefined): Whoop | undefined;
  whoopMac(ws: WebSocket): boolean;
  admitted(ws: WebSocket, fresh?: boolean): Promise<boolean>;
  mayApprove(ws: WebSocket): boolean;
  apps(home: string | undefined, metered?: boolean, canDispatch?: (read?: boolean) => boolean, send?: SendApproval): Promise<ComposioApps | undefined>;
  listConnections(home: string, ws: WebSocket, id: string, apps: ComposioApps, history: boolean, admit?: (listed: AppStatus[]) => void): Promise<void>;
  outlookMailEnabled(): boolean;
  outlookProjectKeys(): Promise<{ generic: string; mail: string; fingerprints: { genericFingerprint: string; mailFingerprint: string } } | undefined>;
  outlookApps(home: string, canDispatch?: () => boolean, key?: string, verifyDispatch?: (signal?: AbortSignal) => Promise<boolean>): Promise<ComposioApps | undefined>;
  outlookAccounts(home?: string, allowed?: () => boolean): Promise<NonNullable<AppStatus["accounts"]>>;
  withOutlookMailStatus(ws: WebSocket, listed: AppStatus[], accounts: NonNullable<AppStatus["accounts"]>): AppStatus[];
  connectScanCapable(node: Partial<Attachment>): boolean;
  connectSocket(home: string, owner: Pick<ConnectBinding, "node" | "conn" | "started">): WebSocket | undefined;
  verifyConnectSocket(home: string, owner: Pick<ConnectBinding, "node" | "conn" | "started">): Promise<WebSocket | undefined>;
  ownsConnectScan(source: GoogleConnectSource, owner: ConnectOwner): Promise<boolean>;
  startOutlookScan(home: string, connectedAt: number): MailScanFrame;
  startGoogleConnectScan(home: string, source: GoogleConnectSource, connectedAt: number, owner: ConnectOwner): MailScanFrame;
  resetMailUpdates(home: string | undefined): void;
  removeOutlookConnection(home: string, key: string, audit: ReturnType<typeof connectorRemoval>, dispatch: (current?: () => boolean) => Promise<boolean>, apps: ComposioApps): Promise<{ account: string; apps: AppStatus[] }>;
  connectionRemoved(slug: string, account: string): Promise<void>;
  retiredMailbox(home: string, slug: string, account: string): Promise<void>;
  pushRemoval(home: string, except: WebSocket, listed: AppStatus[], outlook: NonNullable<AppStatus["accounts"]>, removed: { slug: string; key: string }): void;
  pushToSocket(ws: WebSocket, frame: string): boolean;
  homeMailDesk(): Promise<MailDesk | undefined>;
  clearConfirm(continueReceipt?: boolean): void;
  disconnectOutlookMail(home: string, audit?: ReturnType<typeof connectorRemoval>): Promise<void>;
  recorded(write: (record: rows.DidLog) => void, wiping?: boolean): void;
  plan(home: string | undefined): Promise<Plan | null>;
  live(install: string | undefined): Promise<{ seconds: number; limit: number } | undefined>;
}

async function handleOutlookConnect(host: WindowAppsHost, ctx: WindowContext, id: string, apps: ComposioApps): Promise<void> {
  const { send, home } = ctx;
  const env = host.homeEnv;
  if (!home || host.wiped || host.outlookRevocation || host.removingConnection === "outlook") {
    return send({ type: "apps.connect", id, error: "outlook_connect_failed" });
  }
  const started = Date.now();
  const nonce = crypto.randomUUID();
  const linkId = crypto.randomUUID();
  const config = env.OUTLOOK_MAIL_AUTH_CONFIG_ID!;
  host.outlookLinks.begin(nonce);
  const connection = await (async () => {
    const keys = await host.outlookProjectKeys();
    if (!keys) return;
    const allowed = () => host.outlookMailEnabled() && !host.wiped && !host.outlookRevocation && host.removingConnection !== "outlook" && host.outlookLinks.currentAttempt(nonce)
      && config === env.OUTLOOK_MAIL_AUTH_CONFIG_ID
      && keys.generic === env.COMPOSIO_API_KEY && keys.mail === env.OUTLOOK_MAIL_COMPOSIO_API_KEY;
    const broker = env.OUTLOOK_MAIL_BROKER!;
    const [proof, outside] = await Promise.all([broker.outlookMailConfig(config, keys.fingerprints), apps.outlookConfigIsOutsideProject(config)]);
    const verified = outlookMailConfig(proof, config, keys.fingerprints);
    if (!verified || !outside || !allowed()) return;
    const user = OUTLOOK_MAIL_USER_PREFIX + await sha256(home);
    const key = await host.homeCtx.storage.get<string>("appsKey");
    const isolated = await host.outlookApps(home, allowed, key);
    if (!key || !isolated || !allowed()) return;
    const linking = (async () => {
      const enrolled = await host.homeCtx.storage.get<string>(OUTLOOK_ENROLLED);
      const fingerprint = keys.fingerprints.mailFingerprint;
      if (!allowed() || (enrolled && enrolled !== fingerprint)) return;
      await host.homeCtx.storage.put(OUTLOOK_ENROLLED, fingerprint);
      if (allowed()) return isolated.connectOutlookMail(config, nonce);
    })();
    host.outlookLinkRequests.add(linking);
    const result = await linking.finally(() => host.outlookLinkRequests.delete(linking));
    if (!result) return;
    if (!allowed() || !host.outlookLinks.ready({ user, config, attempt: nonce, linkId, account: result.account, keys: keys.fingerprints, ...verified, started })) return;
    return result;
  })().catch(() => undefined);
  if (!connection) {
    host.outlookLinks.finish(nonce);
    console.warn(JSON.stringify({ event: "outlook_mail_connect", status: "failed", duration_ms: Date.now() - started }));
    return send({ type: "apps.connect", id, error: "outlook_connect_failed" });
  }
  return send({ type: "apps.connect", id, url: connection.url, connection_key: await connectionKey("outlook", linkId) });
}

async function handleAppsConnect(host: WindowAppsHost, ctx: WindowContext, message: Extract<AppsWindowMessage, { type: "apps.connect" }>): Promise<void> {
  const { ws, send, home } = ctx;
  const apps = await host.apps(home);
  if (!apps) return send({ type: "apps.connect", id: message.id, error: "unavailable" });
  if (message.slug === "github" && host.gitHubMac(ws)) return send({ type: "apps.connect", id: message.id, url: await host.gitHub(home)!.connect() });
  if (message.slug === "outlook" && attached(ws).scanProgress && !host.outlookMailEnabled()) {
    return send({ type: "apps.connect", id: message.id, error: "unavailable" });
  }
  if (message.slug === "outlook" && home && attached(ws).scanProgress && host.outlookMailEnabled()) {
    return handleOutlookConnect(host, ctx, message.id, apps);
  }
  const slug = typeof message.slug === "string" ? message.slug : "";
  const link = attached(ws);
  const attempt = googleConnectSource(slug) && host.connectScanCapable(link) && link.node && link.conn
    ? { nonce: crypto.randomUUID(), started: Date.now(), node: link.node, conn: link.conn } : undefined;
  if (attempt && (!home || await host.verifyConnectSocket(home, attempt) !== ws)) return send({ type: "apps.connect", id: message.id, error: "unavailable" });
  const connection = await apps.connect(slug, undefined, attempt?.nonce, "slug");
  if (attempt && googleConnectSource(slug) && !("refused" in connection)) {
    if (!home || !connection.account || connection.app.slug !== slug || host.connectSocket(home, attempt) !== ws) {
      return send({ type: "apps.connect", id: message.id, error: "unavailable" });
    }
    await host.homeCtx.storage.put(connectPending(slug), { ...attempt, account: connection.account } satisfies ConnectAttempt);
  }
  if (message.add === true && host.coreOn && link.core && googleConnectSource(slug) && !("refused" in connection) && connection.account) {
    await host.homeCtx.storage.put(connectAdd(slug, connection.account), true);
  }
  return send("refused" in connection
    ? { type: "apps.connect", id: message.id, error: connection.reason, ...(connection.name ? { name: connection.name } : {}) }
    : { type: "apps.connect", id: message.id, url: connection.url,
      ...(connection.account ? { connection_key: await connectionKey(connection.app.slug, connection.account) } : {}) });
}

async function handleAppsRemove(host: WindowAppsHost, ctx: WindowContext, message: Extract<AppsWindowMessage, { type: "apps.remove" }>): Promise<void> {
  const { ws, home } = ctx;
  const { slug, key, id } = message;
  if (host.removingConnection) throw new Refusal("Another connection is being removed. Check your apps in a moment.");
  if (!home || !id || typeof id !== "string" || !slug || typeof slug !== "string" || host.wiped) {
    throw new Refusal("Couldn't verify which connection to remove. Refresh your apps.");
  }
  host.removingConnection = slug;
  let dispatched = false;
  const gmailRemoval = slug === "gmail";
  try {
    if (gmailRemoval) {
      host.gmailUnlinks++;
      host.resetMailUpdates(home);
    }
    if (host.removals.list(home).some((journaled) => journaled.key === key && journaled.state !== "released")) throw new Refusal("Check your apps for the removal result.");
    const apps = await host.apps(home, false);
    if (!apps) throw new Refusal("Couldn't reach your connected apps.");
    const audit = connectorRemoval(`home.${attached(ws).kind ?? "unknown"}.apps.remove`);
    const dispatch = async (current?: () => boolean) => {
      dispatched = await host.admitted(ws, true) && !host.wiped && attached(ws).home === home && host.mayApprove(ws)
        && host.homeCtx.getWebSockets().includes(ws) && !host.prunedPushSockets.has(ws) && !(ws.readyState >= 2) && current?.() !== false;
      return dispatched;
    };
    const result = slug === "outlook" && attached(ws).scanProgress && host.outlookMailEnabled()
      ? await host.removeOutlookConnection(home, key, audit, dispatch, apps)
      : await apps.remove(slug, key, audit, dispatch, host.removals.journal(home, slug, key));
    await host.connectionRemoved(slug, result.account);
    await host.retiredMailbox(home, slug, result.account);
    host.removals.verified(home, key);
    const outlook = await host.outlookAccounts(home);
    if (host.wiped) return;
    const removed = { slug, key };
    host.pushRemoval(home, ws, result.apps, outlook, removed);
    const frame = { type: "apps", id, apps: host.withOutlookMailStatus(ws, result.apps, outlook), removed };
    if (attached(ws).home === home && host.pushToSocket(ws, JSON.stringify(frame))) host.removals.announced(home, [key]);
  } catch {
    throw new Refusal(dispatched ? "Couldn't confirm removal. Check your apps before trying again."
      : "Couldn't verify which connection to remove. Refresh your apps.");
  } finally {
    host.removingConnection = undefined;
    if (dispatched) host.connectionRevision++;
    if (gmailRemoval) {
      host.gmailUnlinks--;
      host.updateGeneration++;
    }
  }
}

async function handleAppsDisconnect(host: WindowAppsHost, ctx: WindowContext, message: Extract<AppsWindowMessage, { type: "apps.disconnect" }>): Promise<void> {
  const { ws, send, home } = ctx;
  const disconnectAudit = connectorRemoval(`home.${attached(ws).kind ?? "unknown"}.apps.disconnect`);
  if (message.slug === host.removingConnection && host.removingConnection) throw new Refusal("A connection is already being removed.");
  const release = message.slug === "gmail" ? host.writtenTo.unlink() : undefined;
  try {
    if (message.slug === "gmail") {
      host.gmailUnlinks++;
      host.resetMailUpdates(home);
      await (await host.homeMailDesk())?.removed();
    }
    const apps = await host.apps(home, false);
    if (message.slug === "gmail") {
      host.inboxScan = undefined;
      host.writtenToReads.clear();
      if (isCleanup(host.pendingAction)) host.clearConfirm();
    }
    if (googleConnectSource(message.slug)) {
      await host.homeCtx.storage.delete([connectPending(message.slug), connectOwner(message.slug)]);
      await Promise.all([host.mailConnectScan.clear("gmail"), host.mailConnectScan.clear("googlecalendar")]);
    }
    if (message.slug === "outlook" && home) await host.disconnectOutlookMail(home, disconnectAudit);
    if (apps) await apps.disconnect(String(message.slug ?? ""), disconnectAudit);
    if (message.slug === "gmail" || message.slug === "outlook") {
      host.suggestions.removeConnection(message.slug);
      for (const kept of [host.mail, host.mailJudge, host.mailTaught]) kept.removeConnection(`${message.slug}:`);
    }
    if (message.slug === "googlecalendar") host.suggestions.clearCalendarConnect();
    host.recorded((record) => {
      if (message.slug !== "github" || !host.gitHub(home)) record.forgetAccount(String(message.slug ?? ""));
      record.account(rows.removed(String(message.slug ?? "")));
    });
    host.feed.disconnect(String(message.slug ?? ""));
    host.followups.disconnect(String(message.slug ?? ""));
    if (home && (message.slug === "gmail" || message.slug === "outlook")) {
      const removed = JSON.stringify({ type: "apps", removed: { slug: message.slug } });
      for (const socket of host.homeCtx.getWebSockets()) {
        if (attached(socket).home === home && attached(socket).bots) host.pushToSocket(socket, removed);
      }
    }
    host.calendar.invalidate(String(message.slug ?? ""));
    host.tasks.invalidate(String(message.slug ?? ""), true);
    const outlook = attached(ws).scanProgress && message.slug !== "outlook" ? await host.outlookAccounts(home) : [];
    return send({ type: "apps", id: message.id, apps: host.withOutlookMailStatus(ws, apps ? await apps.list("home") : [], outlook) });
  } finally {
    if (message.slug === "gmail") {
      await (await host.homeMailDesk())?.forget();
      host.gmailUnlinks--;
      host.updateGeneration++;
    }
    release?.();
  }
}

export async function handleAppsWindow(host: WindowAppsHost, ctx: WindowContext, message: AppsWindowMessage): Promise<void> {
  const { ws, send, home, install, node, timeZone, mailActions, generation, inventoryRequest } = ctx;
  const env = host.homeEnv;
  switch (message.type) {
    case "github.status":
    case "github.connect":
    case "github.disconnect":
    case "github.token": {
      const github = host.gitHub(home);
      const live = () => attached(ws).node === node && attached(ws).home === home && host.gitHubMac(ws);
      if (!github || !node || !live() || (message.type !== "github.status" && !(await host.admitted(ws, true))) || !live()) throw new Refusal("Reconnect this Mac to use GitHub.");
      if (message.type === "github.disconnect" && message.removed !== true) {
        await host.apps(home, false).then((apps) => apps?.disconnect("github", connectorRemoval("home.mac.github.disconnect")))
          .catch((error) => console.error(JSON.stringify({ event: "github_old_connection_kept", error: error instanceof ComposioError ? error.summary : "error" })));
      }
      return send(await github.answer(message, { node, live }));
    }
    case "whoop.status":
    case "whoop.connect":
    case "whoop.disconnect":
    case "whoop.day": {
      const whoop = host.whoop(home);
      const live = () => attached(ws).node === node && attached(ws).home === home && host.whoopMac(ws);
      if (!whoop || !live() || (message.type !== "whoop.status" && !(await host.admitted(ws, true))) || !live()) throw new Refusal("Reconnect this Mac to use WHOOP.");
      const reply = await whoop.answer(message, timeZone);
      return live() ? send(reply) : undefined;
    }
    case "apps.list": {
      if (mailActions && inventoryRequest?.generation === generation && inventoryRequest.order > (host.updateInventoryRequests.get(ws) ?? 0)) {
        host.updateInventoryRequests.set(ws, inventoryRequest.order);
      }
      const apps = await host.apps(home);
      if (!home || !apps) return send({ type: "apps", id: message.id, apps: [] });
      return host.listConnections(home, ws, message.id, apps, message.removal_history === true, (listed) => {
        if (mailActions && !host.gmailUnlinks && inventoryRequest?.generation === host.updateGeneration && host.updateInventoryRequests.get(ws) === inventoryRequest.order
          && listed.some((app) => app.slug === "gmail" && app.status === "connected")) {
          ws.serializeAttachment({ ...attached(ws), updateInventory: message.id });
        }
      });
    }
    case "apps.catalog": {
      const apps = await host.apps(home);
      if (!apps) return send({ type: "apps.catalog", id: message.id, apps: [], total: 0 });
      const listed = await apps.list("home").catch((error) => {
        console.error(JSON.stringify({ event: "catalog_statuses_failed", error: error instanceof ComposioError ? error.logged : error instanceof Error ? error.name : "error" }));
        return [];
      });
      const statuses = Object.fromEntries(listed.map((app) => [app.slug, app.status]));
      const request = { query: message.query, category: message.category, cursor: message.cursor, limit: message.limit, ready: message.ready };
      const page = await env.DIRECTORY.get(env.DIRECTORY.idFromName("directory")).catalog(request, statuses);
      return send({ type: "apps.catalog", id: message.id, ...page });
    }
    case "apps.connect":
      return handleAppsConnect(host, ctx, message);
    case "scan.status":
    case "scan.retry": {
      const unchanged = host.feed.current();
      const link = attached(ws);
      if (!home || !link.scanProgress || (!host.outlookMailEnabled() && !host.connectScanCapable(link))) return send({ type: "ok", id: message.id });
      const current = await host.mailConnectScan.status(message.type === "scan.retry" ? message.scan : undefined,
        (source) => source === "outlook" ? host.outlookMailEnabled() && !host.outlookRevocation : host.connectScanCapable(link));
      if (!unchanged() || host.wiped || (current?.source === "outlook" && host.outlookRevocation)) return send({ type: "ok", id: message.id });
      if (message.type === "scan.status") return send(current ? { ...current, id: message.id } : { type: "ok", id: message.id });
      if (!current?.retry || current.scan !== message.scan) throw new Refusal("That scan is no longer available. Reconnect the app to try again.");
      const source = current.source;
      let started: MailScanFrame | undefined;
      if (source === "outlook") {
        started = await host.mailConnectScan.retry(source, current.scan, undefined,
          () => !host.wiped && !host.outlookRevocation ? host.startOutlookScan(home, current.connected_at) : undefined);
      } else {
        const owner = await host.homeCtx.storage.get<ConnectOwner>(connectOwner(source));
        if (!owner || owner.node !== node || owner.conn !== link.conn) {
          throw new Refusal("Reconnect the app from this device to try again.");
        }
        started = await host.mailConnectScan.retry(source, current.scan, owner.generation,
          () => host.connectSocket(home, owner) === ws ? host.startGoogleConnectScan(home, source, current.connected_at, owner) : undefined,
          async () => await host.verifyConnectSocket(home, owner) === ws && await host.ownsConnectScan(source, owner));
      }
      if (!started) throw new Refusal("That scan is no longer available. Reconnect the app to try again.");
      return send({ ...started, id: message.id });
    }
    case "apps.remove":
      return handleAppsRemove(host, ctx, message);
    case "apps.disconnect":
      return handleAppsDisconnect(host, ctx, message);
    case "usage.get": {
      const directory = env.DIRECTORY.get(env.DIRECTORY.idFromName("directory"));
      const staged = home && billingAccounts(env).includes(home) ? await directory.billingUsage(home) : undefined;
      const usage = staged ? staged.usage : (await host.plan(home)) ? (await directory.planUsage(home!)) ?? null : null;
      const live = usage ? await host.live(install) : undefined;
      return send({ type: "usage", id: message.id, usage, ...(staged ? { billing: staged.billing } : {}), ...(live ? { live } : {}) });
    }
    case "billing.open": {
      if (!home || !billingAccounts(env).includes(home) || !install || attached(ws).kind !== "mac" || !(await host.admitted(ws, true))) {
        return send({ type: "error", id: message.id, error: "Test billing isn't available for this account." });
      }
      const action = message.action === "site" ? { action: "site" as const } : billingAction(message);
      if (!action) return send({ type: "error", id: message.id, error: "Choose an available plan." });
      const result = await env.DIRECTORY.get(env.DIRECTORY.idFromName("directory")).openBilling(await sha256(install), action);
      if ("url" in result) return send({ type: "billing.url", id: message.id, action: action.action, url: result.url });
      const error = result.error === "already_subscribed" ? "This account already has a subscription. Open Manage subscription." :
        result.error === "no_subscription" ? "This account doesn't have a subscription yet." :
        result.error === "payment_pending" ? "Stripe is still confirming your payment. Try again shortly." :
        "Couldn't open test billing. Try again shortly.";
      return send({ type: "error", id: message.id, error });
    }
  }
}
