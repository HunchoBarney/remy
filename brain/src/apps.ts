/**
 * The person's cloud apps through Composio: any toolkit in its catalog
 * (Gmail, Google Calendar, Slack, Notion, Linear, GitHub and about a thousand
 * more). Each home is one Composio user; Composio holds the OAuth tokens and
 * its hosted page does the sign-in. The brain keeps only the id of the home's
 * Composio session, and finds an app's tools when a request needs them, so
 * its own tool list stays small.
 */

import { safeSchema, stripReserved } from "./untrusted.ts";
import { CALENDAR_CREATE, tapEffect } from "./remote-approval.ts";
import { OUTLOOK_MAIL_USER_PREFIX } from "./outlook-grants.ts";
import { sha256 } from "./homes.ts";
import type { Sql } from "./memory.ts";

/** A toolkit in Composio's catalog. */
export interface App { slug: string; name: string }

/** Connecting an app: its sign-in page, or, in plain words, why it can't be connected. */
export type Connection = { app: App; url: string; account?: string } | { refused: string; reason: "unknown" | "ambiguous" | "no_auth" | "no_managed_auth"; name?: string };

/** An account of an app that stopped working (the provider expired or revoked it): its label and when it stopped, each when known. */
export interface LostAccount { account?: string; stopped_at?: number }
type ConnectionStatus = LostAccount & { key: string; status: AppStatus["status"]; removal?: "unconfirmed" };
export const connectionKey = (slug: string, id: string): Promise<string> => sha256(JSON.stringify([slug, id]));
export type RemovalTarget = { account: string; project: string; link?: string; empty?: boolean };
/** Home keeps a saved snapshot for three days; a verified receipt outlives it by a day so a reopened Home can still apply it. */
export const REMOVAL_HISTORY_MS = 4 * 24 * 60 * 60 * 1000;
/**
 * How long after its DELETE exchange settled a still-listed account counts as not removed. Composio documents that a
 * successful delete stops the account immediately, so a later listing only means the request never took effect, unless
 * it was still queued behind the client's deadline. Ten minutes is several times the 60 s client deadline plus the
 * 100 s an edge proxy holds an origin request, so no exchange we gave up on can still land after it.
 */
export const REMOVAL_GRACE_MS = 10 * 60 * 1000;
/** Statuses Composio documents for a DELETE it rejected without acting: malformed, unauthenticated, forbidden. */
const DELETE_REFUSED = new Set([400, 401, 403]);
type RemovalState = "pending" | "absent" | "verified" | "released";
export type RemovalJournal = { begin(target: RemovalTarget): void; settled(): void; refused(): void; absent(empty: boolean): void };

/**
 * Each scoped removal by home and opaque key: pending from before its one DELETE is sent until a complete owned
 * inventory shows the account gone, absent until its local cleanup finishes, then a verified receipt kept for
 * REMOVAL_HISTORY_MS. A pending account is never read. A documented refusal, or a complete inventory still listing the
 * account REMOVAL_GRACE_MS after the exchange settled, releases it as not removed, so only a fresh explicit Remove can
 * send another DELETE. Nothing here ever sends one on its own.
 */
export class ConnectionRemovals {
  constructor(private readonly sql: Sql, private readonly now = () => Date.now()) {
    sql.exec(`CREATE TABLE IF NOT EXISTS connection_removal_journal (home TEXT NOT NULL, key TEXT NOT NULL, slug TEXT NOT NULL, state TEXT NOT NULL,
      target TEXT, at INTEGER NOT NULL, announced INTEGER NOT NULL DEFAULT 0, attempt TEXT, settled INTEGER, PRIMARY KEY (home, key))`);
  }

  list(home: string) {
    this.sql.exec("DELETE FROM connection_removal_journal WHERE home = ? AND state IN ('verified', 'released') AND at < ?", home, this.now() - REMOVAL_HISTORY_MS);
    return this.sql.exec("SELECT slug, key, state, target, at, announced, settled FROM connection_removal_journal WHERE home = ?", home).toArray()
      .map(({ slug, key, state, target, at, announced, settled }) => ({ slug: String(slug), key: String(key), state: String(state) as RemovalState,
        target: target ? JSON.parse(String(target)) as RemovalTarget : undefined, at: Number(at), announced: Number(announced) === 1,
        settled: settled === null || settled === undefined ? undefined : Number(settled) }));
  }

  /** The accounts and opaque keys whose removal isn't resolved, which nothing may read. */
  unresolved(home: string) {
    const rows = this.sql.exec("SELECT key, slug, target FROM connection_removal_journal WHERE home = ? AND state IN ('pending', 'absent')", home).toArray()
      .map(({ key, slug, target }) => ({ key: String(key), slug: String(slug), target: JSON.parse(String(target)) as RemovalTarget }));
    return { keys: new Set(rows.map(({ key }) => key)), accounts: new Set(rows.map(({ target }) => target.account)),
      apps: new Set(rows.flatMap(({ slug, target }) => target.link ? [] : [slug])),
      links: new Set(rows.flatMap(({ target }) => target.link ? [target.link] : [])) };
  }

  journal(home: string, slug: string, key: string, link?: string): RemovalJournal {
    const attempt = crypto.randomUUID();
    let target: RemovalTarget | undefined;
    const pending = "home = ? AND key = ? AND attempt = ? AND state = 'pending'";
    return {
      begin: (begun) => {
        target = { ...begun, ...(link ? { link } : {}) };
        this.sql.exec("INSERT OR REPLACE INTO connection_removal_journal (home, key, slug, state, target, at, announced, attempt, settled) VALUES (?, ?, ?, 'pending', ?, ?, 0, ?, NULL)",
          home, key, slug, JSON.stringify(target), this.now(), attempt);
      },
      settled: () => { this.sql.exec(`UPDATE connection_removal_journal SET settled = ? WHERE settled IS NULL AND ${pending}`, this.now(), home, key, attempt); },
      refused: () => { this.sql.exec(`UPDATE connection_removal_journal SET state = 'released', at = ? WHERE ${pending}`, this.now(), home, key, attempt); },
      absent: (empty) => {
        if (target) this.sql.exec(`UPDATE connection_removal_journal SET state = 'absent', target = ? WHERE ${pending}`, JSON.stringify({ ...target, empty }), home, key, attempt);
      },
    };
  }

  /** A complete owned inventory still lists the account after its exchange settled and the grace passed: it wasn't removed. */
  notRemoved(home: string, key: string) {
    this.sql.exec("UPDATE connection_removal_journal SET state = 'released', at = ? WHERE home = ? AND key = ? AND state = 'pending'", this.now(), home, key);
  }

  absent(home: string, key: string, target: RemovalTarget) {
    this.sql.exec("UPDATE connection_removal_journal SET state = 'absent', target = ? WHERE home = ? AND key = ? AND state = 'pending'", JSON.stringify(target), home, key);
  }

  verified(home: string, key: string) {
    this.sql.exec("UPDATE connection_removal_journal SET state = 'verified', target = NULL, at = ?, announced = 0 WHERE home = ? AND key = ? AND state = 'absent'", this.now(), home, key);
  }

  announced(home: string, keys: string[]) {
    for (const key of keys) this.sql.exec("UPDATE connection_removal_journal SET announced = 1 WHERE home = ? AND key = ? AND state = 'verified'", home, key);
  }
}

/** One of the home's connected apps, as the Home window lists it. */
export interface AppStatus extends App {
  logo?: string; status: "connected" | "needs_auth" | "error"; error?: string; account?: string;
  /** When a needs_auth or error app stopped working. */
  stopped_at?: number;
  /** Its named accounts that stopped and weren't connected again, on a connected app too (a second mailbox that expired). */
  lost?: LostAccount[];
  accounts?: ConnectionStatus[];
}

/** One app tool call, as the model asked for it. */
export interface AppAction {
  tool: string; arguments: Record<string, unknown>; account?: AccountRoute;
  /** On a reply: the messages its conversation had when he was asked. */
  seen?: string[];
  /** On a reply in Chat: his own unsent drafts there, by message, that he was told stay when he says yes. */
  drafts?: string[];
  /** On a reply in Chat: when he was asked. Any mail that came later isn't covered by his yes until he's shown it, in `seen`. */
  asked?: number;
  /** The connections its words may have come from, as the record names them (src/did.ts). It never chooses where the action goes. */
  from?: string[];
}

/** Gmail's reply action quotes the newest message in the conversation, whichever that is by then. */
export const repliesByMail = (action: AppAction) => action.tool === "GMAIL_REPLY_TO_THREAD";

/** One thing Remy did, as the Home window's Activity shows it; a later push with the same id updates it. */
export interface ActivityItem {
  id: string;
  at: number;
  /** The Composio toolkit slug, or "remy". */
  app: string;
  /** Past tense, the way the person would say it. */
  text: string;
  undoable: boolean;
  /** The run that made it, so Activity's Undo takes it back the way the run card's does (run.review). */
  run?: string;
  undone?: boolean;
  /** It ran after the person said yes. */
  afterYes?: boolean;
  /** true: Remy saw the change land; false: it acted but couldn't check. */
  verified?: boolean;
  /** It was already there, so nothing was added. */
  existing?: true;
  /** A link to the exact result, never an app's home page. */
  proof?: { label: string; url: string };
  /** The agent that did it on the shared core, and the thread it did it in. */
  agent?: string;
  thread?: string;
}

/** Where an app's answer links to the thing it made or changed. */
const LINKS = ["htmlLink", "permalink", "webViewLink", "web_url", "html_url", "url"];

/** An id an app gave something, such as "thread_id", which says nothing to him. A label's id is its name, such as "INBOX". */
const GIVEN_ID = /(^|_)(?<!label_)ids?$/i;

/** The receipt for an approved cloud action: what was done, and proof when the app's answer carries it. */
export function receipt(action: AppAction, app: App, result: { ok: boolean; data?: unknown; unsure?: boolean }): Omit<ActivityItem, "id" | "at"> {
  const told = Object.fromEntries(Object.entries(action.arguments).filter(([key]) => !GIVEN_ID.test(snake(key))));
  const what = question({ ...action, arguments: told }, app).replace(/\. Should I go ahead\?$/, "");
  const base = { app: app.slug, text: `${result.ok ? "Done" : result.unsure ? "Not confirmed" : "Failed"}: ${what}`, undoable: false, afterYes: true };
  if (!result.ok) return base;
  const data = (result.data ?? {}) as Record<string, any>;
  const found = [data, data.data, data.event, data.issue, data.message].filter((value) => value && typeof value === "object");
  if (app.slug === "gmail" && found.some((value) => Array.isArray(value.labelIds) && value.labelIds.includes("SENT"))) {
    const thread = found.map((value) => value.threadId).find(Boolean);
    return { ...base, verified: true, ...(thread ? { proof: { label: "Open in Gmail", url: `https://mail.google.com/mail/u/0/#all/${thread}` } } : {}) };
  }
  const url = found.flatMap((value) => LINKS.map((key) => value[key])).find((value) => typeof value === "string" && /^https:\/\//.test(value));
  const known = (app.slug === "googlecalendar" && /^https:\/\/www\.google\.com\/calendar\//.test(url ?? "")) || (app.slug === "linear" && /^https:\/\/linear\.app\//.test(url ?? ""));
  return { ...base, verified: known, ...(url ? { proof: { label: app.slug === "googlecalendar" ? "Open event" : `Open in ${app.name}`, url } } : {}) };
}

export interface Apps {
  /** The hosted sign-in page that connects the app called `name` to this home. */
  connect(name: string, signal?: AbortSignal): Promise<Connection>;
  /** The apps this home has connected. */
  connected(): Promise<App[]>;
  /** The tools that fit `task`, with their arguments, and which of their apps aren't connected yet. */
  find(task: string): Promise<string>;
  /** The app a tool belongs to, or undefined if there's no such tool. */
  appOf(tool: string): Promise<App | undefined>;
  run(action: AppAction, signal?: AbortSignal, gmailAccount?: string): Promise<{ ok: boolean; text: string; data?: unknown }>;
  /** The account a call goes to, when these apps choose one: the one named, or the one this agent may use. */
  route?(tool: string, args: Record<string, unknown>, account?: string): Promise<AccountRoute | undefined>;
  /** Runs `tool` and returns its data alone, throwing on a failure: for reads the brain does itself, such as a scan. */
  execute?(tool: string, args: Record<string, unknown>): Promise<unknown>;
}

export type AccountRoute = { app: string; id: string };
type ConnectorRemovalAudit = { source: string; request: string };
export function connectorRemoval(source: string): ConnectorRemovalAudit {
  const audit = { source, request: crypto.randomUUID() };
  console.log(JSON.stringify({ event: "connector_disconnect_requested", ...audit, slug: null }));
  return audit;
}

function connectorSlug(value: unknown): string | null {
  return typeof value === "string" && /^(?!(?:acct|ca|ac|lk|trs)_)[a-z][a-z0-9_-]{0,63}$/.test(value) ? value : null;
}

type ConnectedRow = { id?: string; user_id?: string; toolkit?: { slug?: string }; auth_config?: { id?: string; auth_scheme?: string; is_composio_managed?: boolean; is_disabled?: boolean }; status?: string; status_reason?: string | null; is_disabled?: boolean; created_at?: unknown; updated_at?: unknown; state?: { val?: { displayName?: unknown } } };

const API = "https://backend.composio.dev/api/v3.1";
/** Pages of 100 connected accounts read before the list counts as unreadable: a partial list would show a working app as lost. */
const ACCOUNT_PAGES = 20;
/** A sign-in someone started and hasn't finished (or abandoned): not a connection yet, so never a lost one. */
const PENDING = new Set(["INITIALIZING", "INITIATED"]);

/**
 * The named accounts that stopped, newest stop for each. A name a working account also has is left out: a reconnect
 * leaves the old expired row behind, and that account works again.
 */
function lostAccounts(rows: (LostAccount & { status: AppStatus["status"] })[], working: (string | undefined)[]): LostAccount[] {
  const lost = new Map<string, LostAccount>();
  for (const { status: _, ...row } of rows) {
    if (!row.account || working.includes(row.account)) continue;
    const seen = lost.get(row.account);
    if (!seen || (row.stopped_at ?? -Infinity) > (seen.stopped_at ?? -Infinity)) lost.set(row.account, row);
  }
  return [...lost.values()];
}

/** Apps where an address or login is one account. Elsewhere, two workspaces can share his address. */
const ONE_PER_NAME = new Set(["gmail", "googlecalendar", "github"]);

/** Whether a reconnect made `since` took a lost connection's place, and left its row behind. */
const replaced = (slug: string, row: ConnectionStatus, since?: number) =>
  ONE_PER_NAME.has(slug) && row.status !== "connected" && !!since && since > (row.stopped_at ?? Infinity);

/** Composio's own words for a refusal, from its error body. */
async function failure(reply: Response): Promise<string> {
  const text = await reply.text().catch(() => "");
  try {
    const { error } = JSON.parse(text) as { error?: { message?: string; suggested_fix?: string } };
    return [error?.message, error?.suggested_fix].filter(Boolean).join(" ") || text.slice(0, 300);
  } catch {
    return text.slice(0, 300);
  }
}

/**
 * Whether a 401 or 403 is about Remy's key. Composio answers those only for the project key everywhere but /execute,
 * where an app's own refusal can come back the same way, so there its words decide.
 */
const keyRefused = (status: number, path: string, detail: string) =>
  (status === 401 || status === 403) && (path !== "/execute" || /\bapi[ _-]?key\b|no authentication provided/i.test(detail));

/** What an action's result says when Composio refused Remy itself, before anything reached the app. */
export const REMY_REFUSED = "Remy's app service refused Remy.";

/**
 * A Composio refusal. The model hears all of it, except about Remy's key, which Composio quotes in part; the log gets Composio's
 * words only where they can't repeat what the person asked, an app's name as
 * they said it, or a tool's arguments, such as an email body.
 */
export class ComposioError extends Error {
  /** Composio refused Remy's own project key, not one of the person's accounts, so reconnecting an app can't help. */
  readonly refusedRemy: boolean;

  constructor(readonly status: number, readonly path: string, detail: string) {
    const refusedRemy = keyRefused(status, path, detail);
    super(refusedRemy ? `Composio answered ${status} to ${path}: it refused Remy's own key` : `Composio answered ${status} to ${path}: ${detail}`);
    this.refusedRemy = refusedRemy;
  }

  get summary(): string {
    return `Composio answered ${this.status} to ${this.path}`;
  }

  get logged(): string {
    return ["/execute", "/search", "/toolkits", "/connected_accounts"].includes(this.path) ? this.summary : this.message;
  }
}
const MAX_RESULT = 8000;
/** Fields that say how big a result is and how to get the next page, in the shapes the common apps use. */
const PAGING = /^(next|next_?page_?token|nextPageToken|next_?cursor|nextCursor|end_?cursor|endCursor|has_?next_?page|hasNextPage|has_?more|hasMore|total|total_?count|totalCount|result_?size_?estimate|resultSizeEstimate|messages_?total|messagesTotal|page|pages|page_?count|offset|limit)$/;

/** The longest list in a result, at the top or one level down, as the key it sits under and its items. */
export function longestList(data: unknown): { key: string; items: unknown[] } | undefined {
  if (!data || typeof data !== "object") return undefined;
  let best: { key: string; items: unknown[] } | undefined;
  const look = (value: unknown, depth: number) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    for (const [key, inner] of Object.entries(value)) {
      if (Array.isArray(inner) && inner.length > (best?.items.length ?? 0)) best = { key, items: inner };
      else if (depth < 2) look(inner, depth + 1);
    }
  };
  look(data, 0);
  return best;
}

/** A result's size and paging fields, up to two levels down (Composio's data wrapper, then response_metadata, page_info, pagination). */
export function pagingOf(data: unknown): Record<string, unknown> {
  const found: Record<string, unknown> = {};
  const look = (value: unknown, depth: number) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    for (const [key, inner] of Object.entries(value)) {
      if (PAGING.test(key) && (typeof inner === "number" || typeof inner === "boolean" || (typeof inner === "string" && inner))) found[key] = typeof inner === "string" ? inner.slice(0, 300) : inner;
      else if (depth < 2) look(inner, depth + 1);
    }
  };
  look(data, 0);
  return found;
}

/**
 * A tool's result as the model reads it: whole, or cut at MAX_RESULT with a note that says it was cut, how many of
 * its items got through, and the paging fields the cut may have dropped, so a part is never taken for the whole.
 */
export function shown(data: unknown): string {
  const text = JSON.stringify(data ?? {});
  if (text.length <= MAX_RESULT) return text;
  const notes = [`cut at ${MAX_RESULT} of ${text.length} characters, so this is only part of what the app returned`];
  const list = longestList(data);
  if (list) {
    let at = text.indexOf(`"${list.key}":[`) + list.key.length + 4;
    let whole = 0;
    for (const item of list.items) {
      at += JSON.stringify(item ?? null).length + (whole ? 1 : 0);
      if (at > MAX_RESULT) break;
      whole++;
    }
    notes.push(`${whole} of the ${list.items.length} ${list.key} it returned are shown whole`);
  }
  const paging = pagingOf(data);
  if (Object.keys(paging).length) notes.push(`its paging fields: ${JSON.stringify(paging)}`);
  return `${text.slice(0, MAX_RESULT)}\n[${notes.join("; ")}. Ask for fewer items per page, or count with the app's own totals.]`;
}

/** Whether a failed action may still have gone through: it timed out, the network dropped, or Composio failed on its side. A refusal means it didn't. */
export function unknownOutcome(error: unknown): boolean {
  if (error instanceof ComposioError) return error.status >= 500 || error.status === 408;
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError" || error instanceof TypeError || error instanceof UnconfirmedWrite);
}

export class UnconfirmedWrite extends Error {
  override name = "UnconfirmedWrite";
  constructor() { super("The app didn't say whether it went through. Check before trying again."); }
}

type ExecutionReply = { result_type: string; data?: unknown; error?: string | null; message?: string };
const WRITE_REFUSAL = new Set(["forbidden", "not_in_channel", "ratelimited", "rate_limited"]);

function checkWriteResult(tool: string, args: Record<string, unknown>, reply: ExecutionReply): void {
  if (appRead(tool, args)) return;
  const data = reply.data as { successful?: unknown; error?: unknown } | undefined;
  if (reply.result_type === "completed" && data?.successful !== false) return;
  const error = data?.error ?? reply.error;
  if (typeof error !== "string" || !WRITE_REFUSAL.has(error)) throw new UnconfirmedWrite();
}

/** An approved action's result; one whose outcome is unknown is `unsure`, so nobody takes it for a failure and runs it again. */
export function settle(ran: Promise<{ ok: boolean; text: string; data?: unknown; unsent?: string }>): Promise<{ ok: boolean; text: string; data?: unknown; unsure?: boolean; unsent?: string }> {
  return ran.catch((error) => {
    if (error instanceof ComposioError && error.refusedRemy) return { ok: false, text: REMY_REFUSED };
    if (!unknownOutcome(error)) return { ok: false, text: error instanceof Error ? error.message : String(error) };
    console.error(JSON.stringify({ event: "action_unsure", error: error instanceof ComposioError ? error.logged : error instanceof Error ? error.name : "error" }));
    return { ok: false, unsure: true, text: "The app didn't say whether it went through." };
  });
}
/** Longer than feed.send's own 20 s limit, so a slow send is still judged by the send guard first. */
export const COMPOSIO_TIMEOUT_MS = 60_000;

const stoppedBeforeDispatch = () => new Error("Stopped before the step was sent.");

/** How each app counts and filters on its own side, added to find's answer so a count never comes from one page. */
const COUNTS: Record<string, string> = {
  GMAIL: "GMAIL_GET_LABEL with a label id (INBOX, UNREAD, SPAM, CATEGORY_PROMOTIONS) gives the exact messagesTotal and messagesUnread; a search's resultSizeEstimate is only an estimate. Narrow a fetch with Gmail search in query: in:inbox, from:doordash, is:unread, category:promotions, older_than:1y.",
  GOOGLECALENDAR: "List a range with timeMin, timeMax, singleEvents true and maxResults 250. Each event gives times in its own zone. An invite he hasn't answered has his own attendee entry (self: true) at responseStatus needsAction.",
  GITHUB: "Search returns total_count, the exact count. Filter in q: is:pr or is:issue, is:open, review-requested:@me, assignee:@me, author:app/dependabot, repo:owner/name, status:success, updated:<YYYY-MM-DD.",
  LINEAR: "Listing issues has no state or due-date filter: scan it (assignee_id for his) and filter with where, or run a GraphQL query with a filter such as dueDate: { lt: \"YYYY-MM-DD\" }. Linear gives no total, so a count comes from reading to the last page.",
  TODOIST: "Tasks take a filter (\"overdue\", \"today\", \"p1\", \"#Project\") so the app returns just those.",
  SLACK: "Message search returns the exact total in messages.total. Unread counts are per conversation (unread_count_display from its information). Mark a conversation read with its read cursor at ts now.",
  NOTION: "Search gives no total: a count comes from scanning to the end (has_more false).",
  SPOTIFY: "Playlist and saved-track pages carry total, the exact count.",
  GOOGLEDRIVE: "File search gives no total: a count comes from scanning to the end. Filter in q: trashed = false, mimeType, modifiedTime < '2024-01-01'.",
};

/** Composio's own tools for agents that manage the session themselves; Remy does that, so they're never offered or run. */
const EXCLUDED = /^(?:COMPOSIO|WHOOP)(?:_|$)/i;
const plain = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, "");

const READ = /_(FETCH|GET|LIST|SEARCH|FIND|READ|QUERY|RETRIEVE)(_|$)/;
const WRITE = new RegExp(`_(${[
  "SEND", "POST", "REPLY", "FORWARD", "DELETE", "TRASH", "REMOVE", "CREATE", "UPDATE", "PATCH", "MODIFY", "INSERT", "ADD", "MOVE", "ARCHIVE", "SHARE", "INVITE",
  "ACCEPT", "DECLINE", "CANCEL", "UPLOAD", "SET", "PAY", "DUPLICATE", "RENAME", "MARK", "STAR", "PIN", "JOIN", "LEAVE", "KICK", "CLEAR",
  "MERGE", "APPROVE", "SUBMIT", "TRANSFER", "PUBLISH", "RERUN", "EXECUTE", "TRIGGER", "DISPATCH", "SUBSCRIBE", "UNSUBSCRIBE", "FOLLOW", "UNFOLLOW",
  "ASSIGN", "UNASSIGN", "CLOSE", "REOPEN", "RESOLVE", "COMPLETE", "RESTORE", "EDIT", "REPLACE", "PUT", "RESET", "ENABLE", "DISABLE", "STOP", "UNLOCK",
  "REACT", "SAVE", "LIKE", "UNLIKE", "UNBLOCK", "GRANT", "REVOKE", "RESCHEDULE", "SNOOZE", "MUTE", "UNMUTE", "RSVP", "RESPOND",
  "CONNECT", "DISCONNECT", "EMPTY", "PURGE", "DESTROY", "DROP", "WRITE", "APPEND", "NOTIFY",
].join("|")})(_|$)`);
/** Write verbs that real reads also use as nouns (NOTION_FETCH_BLOCK_CONTENTS, GITHUB_GET_A_WORKFLOW_RUN): a write only as the first word or after AND or THEN. */
const NOUN_VERBS = "RUN|BLOCK|COMMENT|QUEUE|START|REPORT|SCHEDULE|LOCK|DEPLOY|IMPORT|PLAY";
const WRITE_TOO = new RegExp(`^[A-Z0-9]+_(${NOUN_VERBS})(_|$)|_(AND|THEN)_(${NOUN_VERBS})(_|$)`);

/** Reads whose names carry no read verb. */
const READ_TOO = /_WHO_AM_I$/;
/** Music playback: playing, pausing or skipping changes nothing of his, so it never waits for a yes. */
const PLAYBACK = /^SPOTIFY_(START_RESUME_PLAYBACK|PAUSE_PLAYBACK|SKIP_[A-Z_]*(NEXT|PREVIOUS)[A-Z_]*|SEEK_TO_POSITION|SET_PLAYBACK_VOLUME|TOGGLE_PLAYBACK_SHUFFLE|SET_REPEAT_MODE)$/;

/** A tool that runs any GraphQL, such as LINEAR_RUN_QUERY_OR_MUTATION or a GitHub GraphQL query tool: a read only when its query is plainly a query. */
const GRAPHQL = /_(MUTATION|GRAPHQL)(_|$)/;

/**
 * The apps whose reads Remy knows by name. Any other app's tool asks first, whatever its name says, since a read-named
 * tool elsewhere may change things or fetch a URL (JARA-139-13).
 */
const READ_APPS = new Set(["GMAIL", "GOOGLECALENDAR", "SLACK", "NOTION", "LINEAR", "GITHUB", "GOOGLEDRIVE", "TODOIST", "SPOTIFY", "OUTLOOK", "ASANA", "GOOGLETASKS"]);
const PERSONAL_TASK_CREATE = /^(GOOGLETASKS_INSERT_TASK|TODOIST_CREATE_TASK|ASANA_CREATE(?:_A)?_TASK)$/;
const TASK_DESTINATION = /^(?:(?:project|section|workspace|team|task_?list|list|(?:task_?)?parent)(?:s|_?(?:ids?|gids?))?|memberships?)$/i;
const REACHES_OTHERS = /attendees?|participants?|guests?|invitees?|recipients?|followers?|collaborators?|assignees?|send_?updates|send_?notifications/i;

export function appRead(tool: string, args: Record<string, unknown> = {}): boolean {
  if (!READ_APPS.has(tool.split("_")[0])) return false;
  if (GRAPHQL.test(tool)) {
    const query = String(args.query ?? "");
    return /^\s*(query\b|\{)/.test(query) && !/\bmutation\b/i.test(query);
  }
  return READ_TOO.test(tool) || (READ.test(tool) && !WRITE.test(tool) && !WRITE_TOO.test(tool));
}

export function asksFirst(tool: string, args: Record<string, unknown> = {}): boolean {
  const task = PERSONAL_TASK_CREATE.test(tool);
  const calendar = CALENDAR_CREATE.test(tool);
  if (task || calendar) {
    if (tapEffect(tool, args)) return true;
    const nested = [args];
    while (nested.length) {
      for (const [key, value] of Object.entries(nested.pop()!)) {
        if (/^(assignee|assignee_?id|user_?id)$/i.test(key) && value === "me") continue;
        if (/^(user_?id|rsvp_?response|deleted|cancelled|canceled|send_?response)$/i.test(key) && value != null && value !== false) return true;
        if (calendar && /^auto_?decline_?mode$/i.test(key) && value !== undefined && value !== "declineNone") return true;
        if (task && TASK_DESTINATION.test(key) && value != null && value !== "" && !(Array.isArray(value) && !value.length)
          && !(tool.startsWith("GOOGLETASKS_") && /^task_?list(?:_?id)?$/i.test(key) && value === "@default")) return true;
        if (REACHES_OTHERS.test(key) && value != null && value !== false && value !== "none" && !(Array.isArray(value) && !value.length)) return true;
        if (value && typeof value === "object") nested.push(value as Record<string, unknown>);
      }
    }
    return false;
  }
  return !PLAYBACK.test(tool) && !appRead(tool, args);
}

/** Who an action reaches or what access it grants; these come first in the question, wherever they sit in the arguments. */
const PRINCIPAL = /(^|_)(to|cc|bcc|recipients?|emails?|email_address(es)?|attendees?|channels?|users?|user_?names?|logins?|invitees?|members?|assignees?|collaborators?|owners?|reviewers?|roles?|permissions?|grantees?|shared_with)(_|$)/i;

/** A key as words ("extra_recipients", "removeLabelIds" -> "extra recipients", "removeLabelIds"), and as a PRINCIPAL test sees it. */
const words = (key: string) => key.replaceAll("_", " ");
const snake = (key: string) => key.replace(/([a-z0-9])([A-Z])/g, "$1_$2");
/** Keys said in full and never counted, besides PRINCIPAL ones: the labels and access a change sets (JARA-148-01). */
const IN_FULL = /label|permission|scope|role/i;
/** A value said in full up to `max` characters, and saying in words how much was left out when it was cut. */
const said = (value: unknown, max = Infinity) => {
  const text = (typeof value === "string" ? value : JSON.stringify(value) ?? String(value)).replace(/\s+/g, " ");
  return text.length > max ? `${text.slice(0, max)}… and ${(text.length - max).toLocaleString("en-US")} more characters I haven't read out` : text;
};
/** More nested objects and lists than a question can read out (JARA-148-01): such an action is refused rather than asked about. */
export function tooLarge(value: unknown, budget = 500): boolean {
  const stack = [value];
  for (let seen = 0; stack.length; seen++) {
    if (seen > budget) return true;
    for (const inner of Object.values(stack.pop() ?? {})) if (inner && typeof inner === "object") stack.push(inner);
  }
  return false;
}

/**
 * The question Remy asks before running `action` of `app`, built from the action alone. Every argument is in it
 * (JARA-139-02): who it reaches or what access it grants first, including those nested inside objects, then the rest
 * in order; objects are summarised, long values are cut with "…", and a long list of ids is counted.
 */
export function question(action: AppAction, app: App): string {
  const prefix = `${app.slug.toUpperCase()}_`;
  const what = (action.tool.startsWith(prefix) ? action.tool.slice(prefix.length) : action.tool).toLowerCase().replaceAll("_", " ");
  const entries = Object.entries(action.arguments).filter(([, value]) => value !== undefined && value !== null);
  const principal = ([key]: [string, unknown]) => PRINCIPAL.test(snake(key));
  const nested: string[] = [];
  const full = (key: string) => PRINCIPAL.test(snake(key)) || IN_FULL.test(key);
  const plain = (value: unknown) => Array.isArray(value) && value.every((item) => item === null || typeof item !== "object");
  const look = (value: unknown, path: string) => {
    if (!value || typeof value !== "object") return;
    for (const [key, inner] of Array.isArray(value) ? value.map((item, i) => [String(i), item] as const) : Object.entries(value)) {
      if (full(key) && inner !== null && inner !== undefined && (typeof inner !== "object" || plain(inner))) nested.push(`${path} ${words(key)} ${Array.isArray(inner) ? inner.join(",") : said(inner)}`);
      else look(inner, path);
    }
  };
  for (const [key, value] of entries) if (value && typeof value === "object" && !principal([key, value])) look(value, words(key));
  const detail = ([key, value]: [string, unknown]) => {
    if (Array.isArray(value) && value.length > 3 && !full(key) && value.every((item) => typeof item === "string" || typeof item === "number")) {
      return `${value.length} ${key.replace(/([a-z])([A-Z])/g, "$1 $2").replaceAll("_", " ").toLowerCase()}`;
    }
    if (plain(value)) return `${words(key)} ${full(key) ? (value as unknown[]).join(",") : said((value as unknown[]).join(","), 160)}`;
    return `${words(key)} ${principal([key, value]) ? said(value) : said(value, typeof value === "object" ? 160 : 120)}`;
  };
  const details = [...entries.filter(principal).map(detail), ...nested, ...entries.filter((entry) => !principal(entry)).map(detail)];
  return `${app.name}: ${what}${details.length ? ` (${details.join("; ")})` : ""}. Should I go ahead?`;
}

export interface SessionStore {
  get(): Promise<string | undefined>; put(id: string | undefined): Promise<void>;
  /** The ids of this home's connected accounts Remy has seen working. Without it, no account reads as lost. */
  worked?: { get(): Promise<string[] | undefined>; put(ids: string[]): Promise<void> };
  /** Each account's own session, kept so its next call after a restart doesn't have to make one. */
  accounts?: { get(key: string): Promise<string | undefined>; put(key: string, id: string | undefined): Promise<void> };
  /** Accounts whose removal isn't resolved, and their apps: never read, routed or offered as connected, and no unscoped call reaches those apps. */
  suspended?: () => { accounts: Set<string>; apps: Set<string> };
  /** Hears of the accounts that work, whenever any are read. */
  working?: (accounts: AccountRoute[]) => void;
  /** Hears of an account as soon as its delete is confirmed, whatever is read after it. */
  removed?: (account: AccountRoute) => void;
  /** Hears what Gmail said of a draft Remy wrote, or changed (`again`), through its own tools. */
  drafted?: (data: unknown, again: boolean) => void;
}

/** A connected account's display name, only when it reads as a person's name, email or handle: never an id, a URL or anything long. */
export const accountLabel = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const label = value.trim();
  if (!label || label.length > 64 || /[\p{Cc}\p{Cf}]/u.test(label) || /^(?:ca_|ac_|[0-9a-f-]{16,}$)|:\/\//i.test(label)) return undefined;
  return label;
};

export class ComposioApps implements Apps {
  private readonly accountSessions = new Map<string, Promise<string>>();

  constructor(
    private readonly apiKey: string,
    private readonly user: string,
    private readonly store: SessionStore,
    private readonly send: typeof fetch = (input, init) => fetch(input, init),
    /** Where the browser lands after a sign-in, so the home can tell the Home window. */
    private readonly callback?: string,
    private readonly timeout = COMPOSIO_TIMEOUT_MS,
  ) {}

  /** Where one file for `tool` goes: the address takes the bytes once, and `key` then names the file in that tool's arguments. */
  async upload(tool: string, file: { app: string; name: string; mime: string; md5: string }): Promise<{ key: string; url: string; headers?: Record<string, string> }> {
    const reply = await this.request("POST", "/files/upload/request", { toolkit_slug: file.app, tool_slug: tool, filename: file.name, mimetype: file.mime, md5: file.md5 });
    if (!reply.ok) throw new ComposioError(reply.status, "/files/upload/request", await failure(reply));
    const made = (await reply.json()) as { key?: string; new_presigned_url?: string; metadata?: { storage_backend?: string } };
    if (!made.key || !URL.canParse(made.new_presigned_url ?? "") || new URL(made.new_presigned_url!).protocol !== "https:") throw new Error("Composio gave nowhere to put the file");
    return { key: made.key, url: made.new_presigned_url!, ...(made.metadata?.storage_backend === "azure_blob_storage" ? { headers: { "x-ms-blob-type": "BlockBlob" } } : {}) };
  }

  /** Every call to Composio, abandoned with a TimeoutError once `timeout` passes, so a hung read can't hold up the home. */
  private request(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<Response> {
    if (signal?.aborted) return Promise.reject(stoppedBeforeDispatch());
    const deadline = AbortSignal.timeout(this.timeout);
    return this.send(`${API}${path}`, {
      method, signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      headers: { "x-api-key": this.apiKey, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  /** Composio's refusal as an error. One about Remy's own key is Remy's fault and is logged as that, wherever it came up. */
  private refused(status: number, path: string, detail: string): ComposioError {
    const error = new ComposioError(status, path, detail);
    if (error.refusedRemy) console.error(JSON.stringify({ event: "app_service_refused_remy", fault: "remy", status, path }));
    return error;
  }

  /**
   * The toolkit Composio's catalog has for `name`: an exact slug or name match, or the only search hit.
   * Several loose hits come back as their names, since Composio doesn't rank them and a wrong guess would open another app's sign-in.
   */
  private async toolkit(name: string, signal?: AbortSignal, exactSlug = false): Promise<{ slug: string; name: string; no_auth?: boolean; composio_managed_auth_schemes?: string[] } | string[]> {
    if (exactSlug && !connectorSlug(name)) return [];
    const reply = await this.request("GET", `/toolkits?search=${encodeURIComponent(name)}&limit=20`, undefined, signal);
    if (!reply.ok) throw this.refused(reply.status, "/toolkits", await failure(reply));
    const { items = [] } = (await reply.json()) as { items?: { slug: string; name: string; no_auth?: boolean; composio_managed_auth_schemes?: string[] }[] };
    if (exactSlug) return items.find((item) => item.slug === name) ?? [];
    return items.find((item) => plain(item.slug) === plain(name) || plain(item.name) === plain(name)) ?? (items.length === 1 ? items[0] : items.slice(0, 5).map((item) => item.name));
  }

  /** Makes the project's Composio-managed auth config for `app` unless it has one, so no toolkit needs a dashboard step. */
  private async ensureAuthConfig(app: string, signal?: AbortSignal): Promise<void> {
    const listed = await this.request("GET", `/auth_configs?toolkit_slug=${app}&is_composio_managed=true&limit=50`, undefined, signal);
    if (!listed.ok) throw this.refused(listed.status, "/auth_configs", await failure(listed));
    const { items = [] } = (await listed.json()) as { items?: { status?: string; toolkit?: { slug?: string } }[] };
    if (items.some((item) => item.toolkit?.slug === app && item.status !== "DISABLED")) return;
    const made = await this.request("POST", "/auth_configs", { toolkit: { slug: app }, auth_config: { type: "use_composio_managed_auth" } }, signal);
    if (!made.ok) {
      const error = await failure(made);
      const refused = this.refused(made.status, "/auth_configs", error);
      if (!refused.refusedRemy) console.error(JSON.stringify({ event: "composio_auth_config_failed", app, status: made.status, error }));
      throw refused;
    }
  }

  private async session(signal?: AbortSignal): Promise<string> {
    const saved = await this.store.get();
    if (signal?.aborted) throw stoppedBeforeDispatch();
    if (saved) return saved;
    const id = await this.createSession(signal);
    await this.store.put(id);
    return id;
  }

  private async createSession(signal?: AbortSignal, account?: AccountRoute): Promise<string> {
    const reply = await this.request("POST", "/tool_router/session", {
      user_id: this.user,
      manage_connections: { enable: false },
      workbench: { enable: false },
      instant: false,
      ...(account ? { connected_accounts: { [account.app]: [account.id] } } : {}),
    }, signal);
    if (!reply.ok) throw this.refused(reply.status, "/tool_router/session", await failure(reply));
    const { session_id } = (await reply.json()) as { session_id: string };
    return session_id;
  }

  private accountSession(account: AccountRoute, signal?: AbortSignal): Promise<string> {
    const key = JSON.stringify([account.app, account.id]);
    let session = this.accountSessions.get(key);
    if (!session) {
      session = (async () => {
        const saved = await this.store.accounts?.get(key);
        if (saved) return saved;
        const id = await this.createSession(signal, account);
        await this.store.accounts?.put(key, id);
        return id;
      })().catch((error) => {
        this.accountSessions.delete(key);
        throw error;
      });
      this.accountSessions.set(key, session);
    }
    return session;
  }

  private async dropAccountSession({ app, id }: AccountRoute): Promise<void> {
    const key = JSON.stringify([app, id]);
    this.accountSessions.delete(key);
    await this.store.accounts?.put(key, undefined);
  }

  /** Calls the home's session, starting a new one once if Composio has dropped it. */
  private async call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal, account?: AccountRoute): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      if (signal?.aborted) throw stoppedBeforeDispatch();
      const quarantined = () => method === "POST" && path === "/execute" && this.quarantined((body as { tool_slug?: unknown } | undefined)?.tool_slug, account);
      if (quarantined()) throw new ComposioError(409, path, "That connection is being removed.");
      const session = await (account ? this.accountSession(account, signal) : this.session(signal)).catch((error) => {
        if (signal?.aborted) throw stoppedBeforeDispatch();
        throw error;
      });
      if (signal?.aborted) throw stoppedBeforeDispatch();
      if (quarantined()) throw new ComposioError(409, path, "That connection is being removed.");
      const reply = await this.request(method, `/tool_router/session/${session}${path}`, body, signal);
      if ((!account || this.store.accounts) && (reply.status === 404 || reply.status === 410) && attempt === 0) {
        if (account) await this.dropAccountSession(account);
        else await this.store.put(undefined);
        continue;
      }
      if (!reply.ok) throw this.refused(reply.status, path, await failure(reply));
      return (await reply.json().catch(() => {
        signal?.throwIfAborted();
        if (method === "POST" && (path === "/execute" || path === "/link")) {
          throw new ComposioError(502, path, "The app sent an unreadable response.");
        }
        return {};
      })) as T;
    }
  }

  async connect(name: string, signal?: AbortSignal, attempt?: string, match: "search" | "slug" = "search"): Promise<Connection> {
    if (name.trim().toLowerCase() === "whoop") return { refused: "WHOOP isn’t available through app tools.", reason: "no_managed_auth", name: "WHOOP" };
    const toolkit = await this.toolkit(name, signal, match === "slug");
    if (Array.isArray(toolkit)) {
      return toolkit.length
        ? { refused: `No app is called exactly ${name}. Did they mean ${toolkit.join(", ")}? Connect again with the exact name.`, reason: "ambiguous" }
        : { refused: `Composio has no app called ${name}.`, reason: "unknown" };
    }
    if (toolkit.no_auth) return { refused: `${toolkit.name} needs no sign-in, so there's nothing to connect. Just ask for what you want from it.`, reason: "no_auth", name: toolkit.name };
    if (toolkit.slug.toLowerCase() === "whoop" || !toolkit.composio_managed_auth_schemes?.length) {
      return { refused: `${toolkit.name} can't be connected yet: it needs its own sign-in setup, which Remy doesn't have.`, reason: "no_managed_auth", name: toolkit.name };
    }
    await this.ensureAuthConfig(toolkit.slug, signal);
    const callback = this.callback ? new URL(this.callback) : undefined;
    callback?.searchParams.set("app", toolkit.slug);
    if (attempt) callback?.searchParams.set("attempt", attempt);
    const { redirect_url, connected_account_id } = await this.call<{ redirect_url: string; connected_account_id?: string }>("POST", "/link",
      { toolkit: toolkit.slug, ...(callback ? { callback_url: callback.toString() } : {}) }, signal);
    return { app: { slug: toolkit.slug, name: toolkit.name }, url: redirect_url,
      ...(typeof connected_account_id === "string" && connected_account_id ? { account: connected_account_id } : {}) };
  }

  async connectOutlookMail(config: string, attempt: string): Promise<{ url: string; account: string }> {
    if (!this.callback || !this.user.startsWith(OUTLOOK_MAIL_USER_PREFIX)) throw new TypeError("Outlook mail needs its own connection route.");
    const callback = new URL(this.callback);
    callback.searchParams.set("app", "outlook");
    callback.searchParams.set("attempt", attempt);
    const path = "/connected_accounts/link";
    const reply = await this.request("POST", path, { auth_config_id: config, user_id: this.user, callback_url: callback.toString() });
    if (!reply.ok) throw this.refused(reply.status, path, "Outlook sign-in link was refused.");
    const { redirect_url, connected_account_id } = await reply.json() as { redirect_url?: string; connected_account_id?: string };
    if (!redirect_url || !/^https:\/\//.test(redirect_url) || !connected_account_id) throw new TypeError("Outlook sign-in link was incomplete.");
    return { url: redirect_url, account: connected_account_id };
  }

  async outlookConfigIsOutsideProject(config: string): Promise<boolean> {
    const reply = await this.request("GET", `/auth_configs/${encodeURIComponent(config)}`);
    await reply.body?.cancel();
    return reply.status === 404;
  }

  private async connectedToolkits(signal?: AbortSignal): Promise<{ slug: string; name: string; connected_account?: { id?: string } }[]> {
    const { items } = await this.call<{ items: { slug: string; name: string; connected_account?: { id?: string } }[] }>("GET", "/toolkits?is_connected=true&limit=50", undefined, signal);
    return items.filter((item) => item.slug.toLowerCase() !== "whoop");
  }

  private suspended(id: unknown): boolean {
    return typeof id === "string" && this.store.suspended?.().accounts.has(id) === true;
  }

  /** An unscoped call reaches the provider's default account, which may be one whose removal isn't resolved. */
  private quarantined(tool: unknown, account?: AccountRoute): boolean {
    if (account) return this.suspended(account.id);
    const apps = this.store.suspended?.().apps;
    return typeof tool === "string" && [...apps ?? []].some((app) => tool.startsWith(app.toUpperCase().replace(/[^A-Z0-9]/g, "_") + "_"));
  }

  async connected(): Promise<App[]> {
    const items = await this.connectedToolkits();
    const working = items.filter((item) => item.connected_account && !this.suspended(item.connected_account.id));
    this.store.working?.(working.flatMap(({ slug, connected_account }) => connected_account?.id ? [{ app: slug, id: connected_account.id }] : []));
    return working.map(({ slug, name }) => ({ slug, name }));
  }

  async connectedAccount(slug: string, signal?: AbortSignal): Promise<string | undefined> {
    const matches = (await this.connectedToolkits(signal)).filter((item) => item.slug === slug);
    const ids = new Set(matches.map(({ connected_account }) => connected_account?.id));
    const id = matches[0]?.connected_account?.id;
    if (ids.size === 1 && !this.suspended(id)) return id;
  }

  private async accountRows(signal?: AbortSignal, strict: boolean | "removal" = false): Promise<ConnectedRow[]> {
    const rows: ConnectedRow[] = [];
    const cursors = new Set<string>();
    const ids = new Set<string>();
    let total: number | undefined;
    let pages: number | undefined;
    let cursor = "";
    for (let page = 0; page < ACCOUNT_PAGES; page++) {
      const query = new URLSearchParams({ user_ids: this.user, limit: "100", ...(cursor ? { cursor } : {}) });
      const listed = await this.request("GET", `/connected_accounts?${query}`, undefined, signal);
      if (!listed.ok) throw this.refused(listed.status, "/connected_accounts", "Couldn't read the home's app connections.");
      const { items, next_cursor, total_items, total_pages } = (await listed.json()) as {
        items?: ConnectedRow[]; next_cursor?: unknown; total_items?: number; total_pages?: number;
      };
      if (!Array.isArray(items)) throw new ComposioError(502, "/connected_accounts", "The app connections were unreadable.");
      total ??= total_items;
      pages ??= total_pages;
      const last = next_cursor == null || next_cursor === "";
      if ((total_items !== undefined && (!Number.isSafeInteger(total_items) || total !== total_items))
        || (total_pages !== undefined && (!Number.isSafeInteger(total_pages) || pages !== total_pages))
        || (last && ((total !== undefined && rows.length + items.length !== total)
          || (pages !== undefined && page + 1 !== pages && !(pages === 0 && page === 0 && !items.length))))) {
        throw new ComposioError(502, "/connected_accounts", "Incomplete account inventory.");
      }
      if (strict === "removal") {
        for (const row of items) {
          if (!row || row.user_id !== this.user || typeof row.id !== "string" || !/^[\w-]+$/.test(row.id) || ids.has(row.id)
            || (this.user.startsWith(OUTLOOK_MAIL_USER_PREFIX) && row.toolkit?.slug !== "outlook")
            || !connectorSlug(row.toolkit?.slug) || typeof row.status !== "string" || !row.status) {
            throw new ComposioError(502, "/connected_accounts", "Could not verify account ownership for removal.");
          }
          ids.add(row.id);
        }
      }
      rows.push(...items.filter((row) => row && (strict || row.user_id === undefined || row.user_id === this.user)));
      if (last) {
        this.store.working?.(this.active(rows));
        return rows;
      }
      if (typeof next_cursor !== "string" || cursors.has(next_cursor)) throw new ComposioError(502, "/connected_accounts", "The app connections were unreadable.");
      cursors.add(next_cursor);
      cursor = next_cursor;
    }
    throw new ComposioError(502, "/connected_accounts", "The home has more app connections than Remy reads.");
  }

  async activeAccounts(signal?: AbortSignal, strict = false): Promise<AccountRoute[]> {
    return this.active(await this.accountRows(signal, strict), strict);
  }

  private active(rows: ConnectedRow[], strict = false): AccountRoute[] {
    const active = rows.flatMap((row) => {
      const app = row.toolkit?.slug;
      const id = row.id;
      if (!app || app.toLowerCase() === "whoop" || typeof id !== "string" || !id || !this.activeRow(row, app) || this.suspended(id)) return [];
      if (strict && rows.some((other) => other.id === id && !this.activeRow(other, app))) return [];
      return [{ app, id }];
    });
    return [...new Map(active.map((account) => [JSON.stringify([account.app, account.id]), account])).values()];
  }

  private async accountLookup({ app, id }: AccountRoute, signal?: AbortSignal): Promise<ConnectedRow[]> {
    const query = new URLSearchParams({ user_ids: this.user, toolkit_slugs: app, connected_account_ids: id });
    const reply = await this.request("GET", `/connected_accounts?${query}`, undefined, signal);
    if (!reply.ok) throw this.refused(reply.status, "/connected_accounts", "Couldn't verify the app connection.");
    const { items } = await reply.json() as { items?: ConnectedRow[] };
    if (!Array.isArray(items)) throw new ComposioError(502, "/connected_accounts", "The app connections were unreadable.");
    return items.filter((row) => row?.id === id);
  }

  private activeRow(row: ConnectedRow, app: string): boolean {
    return row.toolkit?.slug === app && row.status === "ACTIVE" && !row.is_disabled && (row.user_id === undefined || row.user_id === this.user);
  }

  async activeAccount(route: AccountRoute, signal?: AbortSignal, verifyOwner = false): Promise<boolean> {
    if (this.suspended(route.id)) return false;
    const rows = await this.accountLookup(route, signal);
    if (verifyOwner && (rows.length !== 1 || rows[0].user_id !== this.user)) return false;
    return rows.length > 0 && rows.every((row) => this.activeRow(row, route.app));
  }

  async activeOutlookGrant(id: string, config: string, signal?: AbortSignal): Promise<boolean> {
    if (!this.user.startsWith(OUTLOOK_MAIL_USER_PREFIX)) return false;
    const rows = await this.accountLookup({ app: "outlook", id }, signal);
    return rows.length === 1 && this.managedOutlookRow(rows[0], config);
  }

  private managedOutlookRow(row: ConnectedRow, config: string): boolean {
    return this.activeRow(row, "outlook") && row.user_id === this.user && row.auth_config?.id === config
      && row.auth_config.auth_scheme === "OAUTH2" && row.auth_config.is_composio_managed === true && row.auth_config.is_disabled === false;
  }

  /**
   * Every app this home has a Composio account for, with whether it works: connected, stopped (the provider expired or
   * revoked it, so only a new sign-in brings it back), or failed. Composio refreshes OAuth tokens itself, so nothing here
   * stops on a token's normal expiry. A sign-in that was started and never finished is no connection, working or lost,
   * and Composio expires an abandoned one too, so an account only reads as stopped once Remy has seen it working; a
   * failed sign-in that never worked is an error for legacy callers only. Home never treats it as a reconnect.
   * `seen` is told which accounts work.
   */
  async list(mode: "legacy" | "home" | "accounts" = "legacy", seen?: (active: AccountRoute[]) => Promise<void>): Promise<AppStatus[]> {
    const rows = await this.accountRows();
    await seen?.(this.active(rows));
    return this.statuses(rows, mode);
  }

  async removalInventory(seen?: (active: AccountRoute[]) => Promise<void>) {
    const rows = await this.accountRows(undefined, "removal");
    await seen?.(this.active(rows));
    const apps = this.user.startsWith(OUTLOOK_MAIL_USER_PREFIX) ? [] : await this.statuses(rows, "accounts");
    return { apps, ids: new Set(rows.map(({ id }) => id)), project: await sha256(this.apiKey) };
  }

  private async statuses(items: ConnectedRow[], mode: "legacy" | "home" | "accounts"): Promise<AppStatus[]> {
    const worked = await this.workedAccounts(items);
    const rank = { connected: 2, needs_auth: 1, error: 0 } as const;
    const accounts = new Map<string, ConnectionStatus[]>();
    const best = new Map<string, { status: AppStatus["status"]; error?: string }>();
    const names = new Map<string, (string | undefined)[]>();
    const stopped = new Map<string, (LostAccount & { status: AppStatus["status"] })[]>();
    /** When each name's newest working connection was made. */
    const since = new Map<string, number>();
    for (const item of items) {
      const slug = item.toolkit?.slug;
      if (!slug || slug.toLowerCase() === "whoop" || PENDING.has(item.status ?? "")) continue;
      const status: AppStatus["status"] = item.status === "ACTIVE" && !item.is_disabled ? "connected" : item.status === "FAILED" ? "error" : "needs_auth";
      const lost = status !== "connected" && typeof item.id === "string" && worked.has(item.id);
      if (status !== "connected" && !lost && (mode !== "legacy" || status === "needs_auth")) continue;
      const seen = best.get(slug);
      if (!seen || rank[status] > rank[seen.status]) best.set(slug, { status, ...(mode === "legacy" && status === "error" && item.status_reason ? { error: item.status_reason } : {}) });
      const display = accountLabel(item.state?.val?.displayName);
      const label = display === item.id ? undefined : display;
      const at = lost && typeof item.updated_at === "string" ? Date.parse(item.updated_at) : NaN;
      const detail = { status, ...(label ? { account: label } : {}), ...(Number.isFinite(at) ? { stopped_at: at } : {}) };
      if (mode === "accounts" && item.user_id === this.user && typeof item.id === "string" && item.id) {
        const key = await connectionKey(slug, item.id);
        (accounts.get(slug) ?? accounts.set(slug, []).get(slug)!).push({ key, ...detail });
      }
      const made = Date.parse(String(item.created_at));
      if (status === "connected" && label && made > (since.get(slug + label) ?? -Infinity)) since.set(slug + label, made);
      if (status === "connected") (names.get(slug) ?? names.set(slug, []).get(slug)!).push(label);
      else if (lost) (stopped.get(slug) ?? stopped.set(slug, []).get(slug)!).push(detail);
    }
    if (!best.size) return [];
    const metadata = await this.call<{ items?: { slug: string; name: string; logo?: string; meta?: { logo?: string } }[] }>(
      "GET", `/toolkits?toolkits=${[...best.keys()].join(",")}&limit=50`).catch((error) => {
        if (mode !== "accounts") throw error;
        return undefined;
      });
    const kits = Array.isArray(metadata?.items) ? metadata.items : [];
    return [...best].map(([slug, state]) => {
      const kit = kits.find((item) => item?.slug === slug);
      const logo = kit?.logo ?? kit?.meta?.logo;
      const working = names.get(slug) ?? [];
      const [account, ...more] = working;
      const lost = lostAccounts(stopped.get(slug) ?? [], working);
      const at = state.status === "connected" ? undefined : Math.max(...(stopped.get(slug) ?? []).filter((one) => one.status === state.status).map((one) => one.stopped_at ?? -Infinity));
      return { slug, name: kit?.name ?? slug, ...(logo ? { logo } : {}), ...state, ...(account && !more.length && state.status === "connected" ? { account } : {}),
        ...(accounts.has(slug) ? { accounts: accounts.get(slug)!.filter((one) => !replaced(slug, one, since.get(slug + one.account))) } : {}),
        ...(at !== undefined && Number.isFinite(at) ? { stopped_at: at } : {}), ...(lost.length ? { lost } : {}) };
    });
  }

  /** A key identifies a row, not authority to delete it. Both complete inventories must be unambiguous and explicitly owned by this home. */
  async remove(slug: string, key: string, audit: ConnectorRemovalAudit, allowed: () => Promise<boolean>, journal: RemovalJournal): Promise<{ account: string; apps: AppStatus[] }> {
    if (!connectorSlug(slug) || typeof key !== "string" || !/^[0-9a-f]{64}$/.test(key)) {
      throw new ComposioError(400, "/connected_accounts", "Invalid connection.");
    }
    const rows = await this.accountRows(undefined, "removal");
    let account: string | undefined;
    for (const row of rows) {
      if (row.toolkit?.slug !== slug || !row.id || PENDING.has(row.status ?? "") || await connectionKey(slug, row.id) !== key) continue;
      if (account || (!this.activeRow(row, slug) && !(await this.store.worked?.get())?.includes(row.id))) {
        throw new ComposioError(409, "/connected_accounts", "The connection changed.");
      }
      account = row.id;
    }
    if (!account || this.user.startsWith(OUTLOOK_MAIL_USER_PREFIX)) throw new ComposioError(409, "/connected_accounts", "The connection changed.");
    const after = await this.removeRow(slug, account, audit, allowed, journal);
    return { account, apps: await this.statuses(after, "accounts") };
  }

  /** The isolated project must never open an unscoped router session, even to fetch toolkit names. */
  async removeOutlook(id: string, config: string, audit: ConnectorRemovalAudit, allowed: () => Promise<boolean>, journal: RemovalJournal): Promise<boolean> {
    if (!this.user.startsWith(OUTLOOK_MAIL_USER_PREFIX)) throw new TypeError("Expected an isolated mail project.");
    const rows = await this.accountRows(undefined, "removal");
    if (!rows.some((row) => row.id === id && this.managedOutlookRow(row, config))) {
      throw new ComposioError(409, "/connected_accounts", "The Outlook connection changed.");
    }
    const after = await this.removeRow("outlook", id, audit, allowed, journal);
    return after.length === 0;
  }

  private async removeRow(slug: string, account: string, audit: ConnectorRemovalAudit, allowed: () => Promise<boolean>, journal: RemovalJournal): Promise<ConnectedRow[]> {
    const project = await sha256(this.apiKey);
    if (!await allowed()) throw new ComposioError(409, "/connected_accounts", "The connection changed.");
    journal.begin({ account, project });
    try {
      await this.deleteConnection({ id: account, toolkit: { slug } }, audit);
      journal.settled();
    } catch (error) {
      journal.settled();
      if (error instanceof ComposioError && DELETE_REFUSED.has(error.status)) journal.refused();
      throw error;
    } finally {
      await this.dropAccountSession({ app: slug, id: account });
      await this.store.put(undefined);
    }
    const after = await this.accountRows(undefined, "removal");
    if (after.some((row) => row.id === account)) throw new ComposioError(409, "/connected_accounts", "The connection is still listed.");
    journal.absent(after.length === 0);
    return after;
  }

  /**
   * The accounts of `rows` (the complete list) that have worked here: each one seen working before, kept while it is
   * still listed, plus every one working now. History that can't be read counts as none and isn't overwritten.
   */
  private async workedAccounts(rows: ConnectedRow[]): Promise<Set<string>> {
    const store = this.store.worked;
    const before = await store?.get().then((ids) => ids ?? [], () => undefined);
    if (!store || !before) return new Set();
    const listed = new Set(rows.map((row) => row.id).filter((id): id is string => typeof id === "string" && !!id));
    const working = rows.filter((row) => row.status === "ACTIVE" && !row.is_disabled).map((row) => row.id);
    const worked = new Set([...before.filter((id) => listed.has(id)), ...working.filter((id): id is string => typeof id === "string" && !!id)]);
    if (worked.size !== before.length || before.some((id) => !worked.has(id))) await store.put([...worked]).catch(() => {});
    return worked;
  }

  /** After "Add another account": of two sign-ins to one address, deletes the newer, and only once a direct read says the older still works. Any doubt keeps both. Returns the address. */
  async dropRepeat(slug: string, id: string): Promise<string | undefined> {
    const rows = await this.accountRows(undefined, "removal");
    const address = (row: ConnectedRow) => accountLabel(row.state?.val?.displayName)?.toLowerCase();
    const made = (row: ConnectedRow) => Date.parse(String(row.created_at));
    const added = rows.find((row) => row.id === id && this.activeRow(row, slug));
    const email = added && address(added);
    if (!added || !email?.includes("@")) return;
    const older = rows.find((row) => this.activeRow(row, slug) && address(row) === email && made(row) < made(added))?.id;
    if (!older) return;
    const reply = await this.request("GET", `/connected_accounts/${encodeURIComponent(older)}`);
    const now = reply.ok ? await reply.json() as ConnectedRow : undefined;
    if (now?.id !== older || !this.activeRow(now, slug) || this.suspended(older)) return;
    await this.deleteConnection({ id, toolkit: { slug } }, connectorRemoval("home.apps.repeat"));
    await this.dropAccountSession({ app: slug, id });
    await this.store.put(undefined);
    return accountLabel(added.state!.val!.displayName);
  }

  /** Deletes every Composio account this home has for `slug`. */
  async disconnect(slug: string, audit = connectorRemoval("home.apps.disconnect")): Promise<void> {
    const listed = await this.request("GET", `/connected_accounts?user_ids=${encodeURIComponent(this.user)}&toolkit_slugs=${encodeURIComponent(slug)}&limit=100`);
    if (!listed.ok) throw this.refused(listed.status, "/connected_accounts", "Could not read app connections for removal.");
    const { items = [] } = (await listed.json()) as { items?: { id: string; toolkit?: { slug?: string } }[] };
    for (const item of items.filter((account) => account.toolkit?.slug === slug)) {
      await this.deleteConnection(item, audit);
    }
  }

  /**
   * Deletes every Composio account this home has, for a home being removed: lists by the home's user id and deletes
   * until the list comes back empty. Throws when the list names another user's account (the filter was ignored) or
   * still holds one it already deleted, so the removal fails and can be run again.
   */
  async disconnectAll(audit = connectorRemoval("admin.account.revoke")): Promise<void> {
    const deleted = new Set<string>();
    const isolated = this.user.startsWith(OUTLOOK_MAIL_USER_PREFIX);
    for (;;) {
      const listed = await this.request("GET", `/connected_accounts?user_ids=${encodeURIComponent(this.user)}&limit=100`);
      if (!listed.ok) throw this.refused(listed.status, "/connected_accounts", "Could not read app connections for removal.");
      const { items } = (await listed.json()) as { items?: { id: string; user_id?: string; toolkit?: { slug?: string } }[] };
      if (isolated && (!Array.isArray(items) || items.some((item) => !item || item.user_id !== this.user
        || typeof item.id !== "string" || !item.id || item.toolkit?.slug !== "outlook"))) {
        throw new ComposioError(502, "/connected_accounts", "Could not verify account ownership for removal.");
      }
      if (!items?.length) return;
      for (const item of items) {
        if (item.user_id !== undefined && item.user_id !== this.user) throw new ComposioError(502, "/connected_accounts", "listed another user's account");
        if (deleted.has(item.id)) throw new ComposioError(502, "/connected_accounts", "an account is still listed after its delete");
        await this.deleteConnection(item, audit);
        deleted.add(item.id);
      }
    }
  }

  private async deleteConnection(row: { id: string; toolkit?: { slug?: string } }, audit: ConnectorRemovalAudit): Promise<void> {
    const entry = { event: "connected_account_delete", ...audit, slug: connectorSlug(row.toolkit?.slug) };
    console.log(JSON.stringify({ ...entry, outcome: "attempt" }));
    const reply = await this.request("DELETE", `/connected_accounts/${encodeURIComponent(row.id)}`).catch(() => {
      console.warn(JSON.stringify({ ...entry, outcome: "unknown" }));
      throw new ComposioError(502, "/connected_accounts", "Could not verify whether the app connection was removed.");
    });
    const outcome = reply.ok ? "deleted" : reply.status === 404 ? "not_found" : "failed";
    console.log(JSON.stringify({ ...entry, outcome, status: reply.status }));
    if (outcome === "failed") throw this.refused(reply.status, "/connected_accounts", "Could not remove the app connection.");
    if (row.toolkit?.slug) this.store.removed?.({ app: row.toolkit.slug, id: row.id });
  }

  /** Runs `tool` for the home's own reads (the Home feed) and returns its data; a failure throws without the app's words. */
  async execute(tool: string, args: Record<string, unknown>, signal?: AbortSignal, account?: string | AccountRoute): Promise<unknown> {
    if (/^WHOOP_/i.test(tool)) throw new TypeError("WHOOP isn’t available through app tools.");
    args = stripReserved(args, "connector");
    const route = typeof account === "string" ? { app: "gmail", id: account } : account;
    if (this.suspended(route?.id)) throw new ComposioError(409, "/execute", "That connection is being removed.");
    if (this.user.startsWith(OUTLOOK_MAIL_USER_PREFIX) &&
      (route?.app !== "outlook" || !route.id || !["OUTLOOK_LIST_MESSAGES", "OUTLOOK_GET_MESSAGE"].includes(tool) || args.user_id !== "me")) {
      throw new TypeError("Outlook mail must use a scoped read.");
    }
    const done = await this.call<ExecutionReply>("POST", "/execute", { tool_slug: tool, arguments: args }, signal, route);
    checkWriteResult(tool, args, done);
    if (done.result_type !== "completed") throw Object.assign(new Error(`${tool} answered ${done.result_type}`), { name: "AppError" });
    const data = done.data as { data?: unknown; successful?: unknown } | undefined;
    if (data && typeof data === "object" && data.successful === false) throw Object.assign(new Error(`${tool} wasn't successful`), { name: "AppError" });
    return data && typeof data === "object" && "successful" in data && "data" in data ? data.data : data;
  }

  async find(task: string): Promise<string> {
    const found = await this.call<{
      results?: { primary_tool_slugs?: string[]; related_tool_slugs?: string[]; execution_guidance?: string }[];
      tool_schemas?: Record<string, { description?: string; input_schema?: unknown }>;
      toolkit_connection_statuses?: { toolkit: string; has_active_connection: boolean }[];
    }>("POST", "/search", { queries: [{ use_case: task }] });
    const result = found.results?.[0];
    const slugs = [...(result?.primary_tool_slugs ?? []), ...(result?.related_tool_slugs ?? [])].filter((slug) => !EXCLUDED.test(slug)).slice(0, 5);
    const lines = slugs.map((slug) => {
      const schema = found.tool_schemas?.[slug];
      return `${slug}: ${(schema?.description ?? "").slice(0, 300)}${schema?.input_schema ? ` Arguments: ${JSON.stringify(safeSchema(schema.input_schema, "connector")).slice(0, 1500)}` : ""}`;
    });
    const missing = (found.toolkit_connection_statuses ?? []).filter((status) => !status.has_active_connection && !EXCLUDED.test(status.toolkit))
      .map((status) => status.toolkit);
    const counts = [...new Set(slugs.map((slug) => slug.split("_")[0]))].filter((app) => COUNTS[app]).map((app) => COUNTS[app]);
    return [
      lines.length ? `Tools:\n${lines.join("\n")}` : "No app tool fits that.",
      counts.length ? `Counting and filtering: ${counts.join(" ")}` : "",
      result?.execution_guidance && !/\bWHOOP(?:_|\b)/i.test(result.execution_guidance) ? `Guidance: ${result.execution_guidance.slice(0, 500)}` : "",
      missing.length ? `Not connected yet: ${missing.join(", ")}. Use connect first.` : "",
    ].filter(Boolean).join("\n");
  }

  async appOf(tool: string): Promise<App | undefined> {
    if (EXCLUDED.test(tool) || !/^[A-Z0-9_]+$/.test(tool)) return undefined;
    const reply = await this.request("GET", `/tools/${tool}`);
    if (reply.status === 404) return undefined;
    if (!reply.ok) throw this.refused(reply.status, "/tools", await failure(reply));
    const { toolkit } = (await reply.json()) as { toolkit?: { slug?: string; name?: string } };
    const slug = toolkit?.slug ?? tool.split("_")[0].toLowerCase();
    if (slug.toLowerCase() === "whoop") return undefined;
    return { slug, name: toolkit?.name ?? slug };
  }

  async run(action: AppAction, signal?: AbortSignal, gmailAccount?: string): Promise<{ ok: boolean; text: string; data?: unknown }> {
    if (/^WHOOP_/i.test(action.tool)) return { ok: false, text: "WHOOP isn’t available through app tools." };
    if (this.user.startsWith(OUTLOOK_MAIL_USER_PREFIX)) return { ok: false, text: "Use the scoped Outlook mail reader." };
    const route = action.account ?? (gmailAccount && action.tool.startsWith("GMAIL_") ? { app: "gmail", id: gmailAccount } : undefined);
    if (this.quarantined(action.tool, route) || (!action.account && this.suspended(gmailAccount))) {
      return { ok: false, text: "The account this action was prepared for is no longer available." };
    }
    if (action.account) {
      const { app, id } = action.account;
      if (!action.tool.startsWith(app.toUpperCase() + "_")
          || !(await this.activeAccounts().catch((error) => {
            if (error instanceof ComposioError && error.refusedRemy) throw error;
            return [];
          })).some((active) => active.app === app && active.id === id)) {
        return { ok: false, text: "The account this action was prepared for is no longer available." };
      }
    }
    const args = stripReserved(action.arguments, "connector");
    const done = await this.call<ExecutionReply>(
      "POST", "/execute", { tool_slug: action.tool, arguments: args }, signal, route);
    checkWriteResult(action.tool, args, done);
    if (done.result_type !== "completed") return { ok: false, text: done.error ?? done.message ?? `The app answered ${done.result_type}.` };
    if ((done.data as { successful?: unknown } | undefined)?.successful === false) return { ok: false, text: JSON.stringify(done.data).slice(0, MAX_RESULT), data: done.data };
    if (action.tool === "GMAIL_CREATE_EMAIL_DRAFT" || action.tool === "GMAIL_UPDATE_DRAFT") this.store.drafted?.(done.data, action.tool === "GMAIL_UPDATE_DRAFT");
    return { ok: true, text: shown(done.data), data: done.data };
  }
}
