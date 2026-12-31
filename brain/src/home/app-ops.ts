import { type AppAction, appRead, ComposioApps, question } from "../apps.ts";
import { senderFetch } from "../agent-mail-sender.ts";
import { Refusal } from "../calendar.ts";
import { type Feed, mailMessage } from "../feed.ts";
import { sha256 } from "../homes.ts";
import { draftMade, type HisDrafts, type Raw } from "../mail-read.ts";
import type { GitHubApp, GitHubStatus } from "../github.ts";
import { type GitHubGuard, withGitHub } from "../github-tools.ts";
import { CALENDAR_CONNECT_RULE } from "../suggest.ts";
import { ACCOUNT_SESSION } from "./constants.ts";
import { attached, checkRecipients, connectorTool } from "./helpers.ts";
import type { SendApproval } from "./types.ts";
import type { MailServices } from "./mail-services.ts";

interface AppHost extends Pick<MailServices,
  | "apps" | "connectScanCapable" | "connectionRevision" | "feed" | "homeCtx" | "homeEnv" | "mail" | "mailboxCheck"
  | "metered" | "offerResumes" | "outlookAccounts" | "outlookMailEnabled" | "pushToSocket" | "recorded" | "removals"
  | "suggestions" | "unseenInChat" | "visibleSuggestion" | "wiped" | "withOutlookMailStatus"
> {
  gitHub(home: string | undefined): GitHubApp | undefined;
  gitHubMac(ws: WebSocket): boolean;
}

/**
 * The home's Composio apps, or undefined without a key. A sign-in lands on /v1/apps/connected, which tells the Home window.
 * Its calls are metered unless `metered` is false, which only a disconnect uses, so a capped home can still revoke an app.
 */
export async function apps(host: AppHost, home: string | undefined, metered = true, canDispatch?: (read?: boolean) => boolean, send?: SendApproval, verifyDispatch?: (signal?: AbortSignal) => Promise<boolean>): Promise<ComposioApps | undefined> {
  if (!host.homeEnv.COMPOSIO_API_KEY || !home) return undefined;
  let key = await host.homeCtx.storage.get<string>("appsKey");
  if (!key) await host.homeCtx.storage.put("appsKey", (key = crypto.randomUUID()));
  const callback = host.homeEnv.BRAIN_URL ? `${host.homeEnv.BRAIN_URL}/v1/apps/connected?home=${encodeURIComponent(home)}&key=${key}` : undefined;
  const request = metered ? host.metered("composio", home, canDispatch, false, undefined, send) : undefined;
  const scoped = request && verifyDispatch ? senderFetch(host.metered("composio", home, canDispatch, false, verifyDispatch), request) : request;
  const apps = new ComposioApps(host.homeEnv.COMPOSIO_API_KEY, home, {
    get: () => host.homeCtx.storage.get<string>("composioSessionAll"),
    put: (id) => (id ? host.homeCtx.storage.put("composioSessionAll", id) : host.homeCtx.storage.delete("composioSessionAll").then(() => {})),
    worked: { get: () => host.homeCtx.storage.get<string[]>("composioWorkedAccounts"), put: (ids) => host.homeCtx.storage.put("composioWorkedAccounts", ids) },
    accounts: {
      get: (account) => host.homeCtx.storage.get<string>(ACCOUNT_SESSION + account),
      put: (account, id) => id ? host.homeCtx.storage.put(ACCOUNT_SESSION + account, id) : host.homeCtx.storage.delete(ACCOUNT_SESSION + account).then(() => {}),
    },
    suspended: () => host.removals.unresolved(home),
    working: (accounts) => host.recorded((record) => record.connected(accounts)),
    removed: ({ app, id }) => host.recorded((record) => record.forgetAccount(app, id)),
    drafted: (action, data) => draftedInChat(host.feed, action, data),
  }, scoped, callback);
  const github = host.gitHub(home);
  return github ? withGitHub(apps, github, gitHubGuard(canDispatch, send)) : apps;
}

/** What metered() checks before Composio runs an action, for one GitHub runs itself: a stopped, withdrawn or spent approval sends nothing. */
function gitHubGuard(canDispatch?: (read?: boolean) => boolean, approval?: SendApproval): GitHubGuard {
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

export function pushGitHub(host: AppHost, frame: Record<string, unknown>): void {
  for (const ws of host.homeCtx.getWebSockets()) if (attached(ws).github && host.gitHubMac(ws)) host.pushToSocket(ws, JSON.stringify(frame));
}

/** The GitHub connection changed: his Macs hear it, its cached reads go, and open windows get the fresh app list. */
export async function gitHubChanged(host: AppHost, home: string, status: GitHubStatus): Promise<void> {
  pushGitHub(host, { type: "github", ...status });
  host.feed.invalidate("github");
  const revision = ++host.connectionRevision;
  const [listed, outlook] = await Promise.all([host.apps(home).then((apps) => apps?.list("accounts", host.mailboxCheck(home))), host.outlookAccounts(home)]);
  if (!listed || host.wiped || revision !== host.connectionRevision) return;
  for (const ws of host.homeCtx.getWebSockets()) {
    if (attached(ws).home === home) host.pushToSocket(ws, JSON.stringify({ type: "apps", apps: host.withOutlookMailStatus(ws, listed, outlook) }));
  }
  host.offerResumes(listed);
}

/** Every live suggestion, best first, leaving out any whose feed item he has already dealt with. */
export function openSuggestions(host: AppHost, ws?: WebSocket, order: "inbox" | "briefing" = "inbox") {
  const appOnly = ws && attached(ws).appOnly;
  const suggestions = host.suggestions.open(Date.now(), (item) => host.feed.hidden(item),
    (suggestion) => host.visibleSuggestion(suggestion.rule.id, !ws || attached(ws).mailActions === true)
      && (suggestion.rule.id !== CALENDAR_CONNECT_RULE.id || !ws || host.connectScanCapable(attached(ws)))
      && (host.outlookMailEnabled() || !suggestion.source?.some((source) => source.app === "outlook")), order);
  const calendar = new Set(suggestions.filter(({ rule }) => rule.id === CALENDAR_CONNECT_RULE.id)
    .map(({ id }) => id.slice(CALENDAR_CONNECT_RULE.id.length + 1)));
  return suggestions.filter(({ event }) => !event || !calendar.has(event)).flatMap((suggestion) => {
    if (!suggestion.mail_actions) return [suggestion];
    const done = host.mail.done(suggestion.id);
    const mail_actions = suggestion.mail_actions.filter(({ kind }) => !done.has(kind) && !(appOnly && (kind === "reminder" || kind === "check_in_reminder")));
    return mail_actions.length || !suggestion.mail_actions.length ? [{ ...suggestion, mail_actions }] : [];
  });
}

/** Tells the drafts he began in a conversation from Remy's, but for those he was `told` of, for a reply that doesn't come from Home. */
export function hisDrafts(feed: Feed, apps: ComposioApps, thread: string, account?: string, told: string[] = []): HisDrafts {
  return async (drafts) => {
    const id = account ?? await apps.connectedAccount("gmail").catch(() => undefined);
    return feed.saved.his(id && await sha256(id), thread, drafts).filter((one) => !told.includes(one.id));
  };
}

/** Remembers a draft Remy saved for him in Chat. One it only added a Cc or a file to holds the words he may have put in it since. */
export function draftedInChat(feed: Feed, { tool, arguments: args }: AppAction, data: unknown): void {
  if (tool !== "GMAIL_CREATE_EMAIL_DRAFT" && tool !== "GMAIL_UPDATE_DRAFT") return;
  const made = draftMade(data);
  if (made) feed.saved.made(made.draft, made.message, tool === "GMAIL_CREATE_EMAIL_DRAFT" ? "written" : args.body ?? args.message_body ? "again" : "saved");
}

/** What to ask him instead when the reply he said yes to can't go yet. It says who wrote and what, so his next yes covers that too. */
export async function heldReply(host: AppHost, apps: ComposioApps, action: AppAction, signal?: AbortSignal): Promise<{ text: string; question: string; app: string; newer: Raw[] } | undefined> {
  const thread = String(action.arguments.thread_id);
  const held = await host.unseenInChat((tool, args, stop) => apps.execute(tool, args, stop, action.account), thread, hisDrafts(host.feed, apps, thread, action.account?.id, action.drafts), action.asked, action.seen, signal);
  if (!held) return undefined;
  if (held.drafts) action.drafts = held.drafts.map(({ id }) => id);
  if (held.newer.length) action.seen = held.seen;
  const app = await apps.appOf(action.tool).catch(() => undefined) ?? { slug: "gmail", name: "Gmail" };
  const said = held.newer.slice(-3).map((raw) => {
    const { from, text } = mailMessage(raw), words = text.replace(/\s+/g, " ").trim();
    return `${from.name}: “${words.length > 200 ? `${words.slice(0, 200)}…` : words}”`;
  });
  return { text: held.text, question: [held.drafts ? `${held.why}, so nothing was sent. If you send this, that draft stays.` : `${held.text}.`, ...said, question(action, app)].join(" "), app: app.name, newer: held.newer };
}
