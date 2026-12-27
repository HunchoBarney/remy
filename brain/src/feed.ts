import { connectionKey } from "./apps.ts";
import { type AppRead, automated, DAY, type Execute, FEED_CACHE_MS, feedFailure, type FeedItem, googleCalendarPage, googleEventId,
  type GoogleEvent, HOUR, type Kept, MINUTE, type ReadCheck, time } from "./feed-core.ts";
import { GMAIL_HEADER_AGE, gmailMachine, gmailSentTimes, incomingMail, labelled, SOURCES } from "./feed-sources.ts";
import type { HomeApproval } from "./mail-outbox.ts";
import { mailHint } from "./gmail-metadata.ts";
import { type MailKind, personLike } from "./mail-kind.ts";
import { gmailId, messageAt, type Raw, threadId, type UnsentDraft } from "./mail-read.ts";
import type { IncomingMail, MailProvider, MailSource } from "./mail-source.ts";
import type { Sql } from "./memory.ts";
import { type Extract, Promises, SAID } from "./promises.ts";
import { MAIL_HISTORY_DAYS, scanHomeMail } from "./mail-scan.ts";
import { contactWork, type ContactWork } from "./contacts.ts";
import { gist, recentItem, scannedTriage } from "./recent-mail.ts";
import { MailFactsStore, WholeMail } from "./mail-facts.ts";
import { type HomeReply, SavedReplies, type SavedReply } from "./saved-replies.ts";

export type { IncomingMail } from "./mail-source.ts";

export { automated, type Detail, endOfDay, type Execute, FEED_CACHE_MS, feedFailure, type FeedItem, type FileRef, googleCalendarEvents, googleCalendarPage,
  googleEventId, type Kept, line, list, type Message, own, person, type Proof, type ReadCheck, ReadFailure, recipient, type Related, same, sender, time } from "./feed-core.ts";
export { fileKind, mailMessage, SOURCES } from "./feed-sources.ts";

const readItems = (read: AppRead) => Array.isArray(read) ? read : read.items;
const wholeRead = (read: AppRead | undefined, app: string): read is AppRead => {
  const items = Array.isArray(read) ? read : read?.items;
  return Array.isArray(items) && items.every((item) => item && typeof item.id === "string" && item.app === app
    && typeof item.title === "string" && Number.isFinite(item.at)
    && (item.due_at === undefined || (Number.isFinite(item.due_at) && Math.abs(item.due_at) <= 8.64e15)));
};
const timedRead = (read: AppRead, checked_at: number) => ({ ...(Array.isArray(read) ? { items: read } : read), checked_at });
const incompleteRead = (read: AppRead | undefined) => !read || (!Array.isArray(read) && read.incomplete === true);

const FEED_RETRY_MS = 30_000;
/** How long an app's last good read stands in for one that failed. */
const FEED_KEEP_MS = DAY;
/** How long an item's detail (its thread, files and earlier threads) is reused while the item is unchanged. */
export const DETAIL_CACHE_MS = 60 * 60 * 1000;
/** Mail whose dates and amounts sit past Gmail's preview, soonest useful first; this many are read whole after a scan. */
const DETAILED: Partial<Record<MailKind, number>> = { travel: 0, event: 0, appointment: 0, invite: 0, bill: 1, renewal: 1 };
const WHOLE_PER_SCAN = 40;
const WHOLE_MS = 10_000;
export const HOME_MAIL_REFRESH_MS = 30 * 60 * 1000;
const feedKey = (app: string, key?: string) => `items:${app}${app === "gmail" ? ":v3" : ""}${key ? ":" + key : ""}`;
const mailScanKey = (key: string) => `gmail:home-scan:v1:${key}`;

/** The mailbox's hash in a Gmail item's id. */
const mailboxOf = (item: { id: string }) => /^gmail:([0-9a-f]{64}):/.exec(item.id)?.[1];
const legacyGmailId = (id: string) => {
  const old = id.replace(/^gmail:[0-9a-f]{64}:/, "gmail:");
  return old === id ? undefined : old;
};
const UNSURE_AGE = 7 * DAY;
/** A last message that closes a conversation, which nobody owes an answer to. */
/** An amount of money in a title or a preview. */
const MONEY = /[$€£]\s?\d[\d,]*(?:\.\d{1,2})?|\b\d[\d,]*(?:\.\d{2})?\s?(?:USD|EUR|GBP)\b/;
/** The window waits this long for its feed; slower apps come later and are named in `partial`. */
export const FEED_WAIT_MS = 2000;

const ASKS = /\?|\b(?:can|could|would|will) you\b|\blet me know\b|\bneeds? (?:your|you to|an answer)\b|\byour (?:ok|okay|approval|sign-?off|signature|decision|answer|reply)\b|\bif you (?:agree|approve|(?:are|'re|’re) (?:ok|okay|happy|good))\b|\bwaiting (?:for|on) you\b|\bplease (?:reply|confirm|review|send|sign|approve|check|look)\b/i;
const HELD = /\bneeds? (?:your (?:ok|okay|approval|sign-?off|signature|decision|answer)|you to (?:approve|sign|decide|confirm)|an answer)\b|\bwaiting (?:for|on) you\b/i;
const SOON = /\b(?:today|tonight|tomorrow|this (?:morning|afternoon|evening)|end of (?:the )?day|eod|asap|urgent(?:ly)?|right away|deadline|(?:by|before) (?:\d{1,2}(?::\d\d)?\s*(?:am|pm)|noon|mon|tues|wednes|thurs|fri|satur|sun))/i;
/** Where a person's email ranks by its own words: one held up on him or wanted soon, one that asks, one that only says something. */
const replyTier = ({ title, snippet }: FeedItem) => { const text = `${title}\n${snippet ?? ""}`; return !ASKS.test(text) ? 4 : HELD.test(text) || SOON.test(text) ? 2.5 : 3; };

/**
 * Each item with its rank, its evidence chip and whether it bundles, in the order given. Rank runs 0..n: due or overdue,
 * invites starting within a day, then people waiting on him (direct messages, emails held up on him or wanted soon, mentions and emails that ask,
 * then the other emails, longest waiting first in each), then money, then the rest, newest first.
 */
export function arrange(items: FeedItem[], now: number, timeZone: string): FeedItem[] {
  const day = (at: number) => new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
  const weekday = (at: number) => new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short" }).format(at);
  const clock = (at: number) => new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", hour: "numeric", minute: "2-digit" }).format(at).replace(":00", "");
  const span = (ms: number) => {
    const minutes = Math.max(1, Math.floor(ms / 60000));
    return minutes < 60 ? `${minutes} m` : minutes < 24 * 60 ? `${Math.floor(minutes / 60)} h` : `${Math.floor(minutes / (24 * 60))} d`;
  };
  const placed = items.map((item) => {
    const money = item.kind === "due" || item.kind === "invite" ? undefined : MONEY.exec(`${item.title} ${item.snippet ?? ""}`)?.[0].replace(/\s+/g, "");
    const machine = automated(item.from);
    const soon = item.kind === "invite" && item.due_at !== undefined && item.due_at > now && item.due_at - now <= DAY;
    const tier = item.kind === "due" ? 0 : soon || item.kind === "promised" ? 1 : machine ? (money ? 5 : 6)
      : item.kind === "mention" ? (item.title === "Direct message" ? 2 : 3) : item.kind === "reply" ? replyTier(item) : money ? 5 : 6;
    const chip = money ?? (item.kind === "due" && item.due_at !== undefined
      ? (item.due_at < now ? `overdue ${span(now - item.due_at)}` : day(item.due_at) === day(now) ? "due today" : day(item.due_at) === day(now + DAY) ? "due tomorrow" : `due ${weekday(item.due_at)}`)
      : item.kind === "invite" && item.all_day && item.due_at !== undefined ? utcDay(item.due_at)
      : item.kind === "invite" && item.due_at !== undefined ? (soon ? `starts in ${span(item.due_at - now)}` : clock(item.due_at))
      : item.kind === "waiting" ? `no reply ${span(now - (item.sent_at ?? item.at))}`
      : item.kind === "promised" && item.due_at !== undefined ? (day(item.due_at) === day(now) ? "said today" : `overdue ${span(now - item.due_at)}`)
      : item.kind === "assigned" ? `assigned ${span(now - item.at)}`
      : item.kind === "due" ? undefined : `waiting ${span(now - item.at)}`);
    const bundle = !money && (item.kind === "review" || (item.app === "linear" && item.kind === "assigned") || machine);
    return { item: { ...item, ...(chip ? { chip: chip.slice(0, 24) } : {}), ...(bundle ? { bundle: true } : {}) }, tier };
  });
  const order = [...placed].sort((a, b) => a.tier - b.tier || (a.tier <= 1 ? (a.item.due_at ?? 0) - (b.item.due_at ?? 0) : a.tier <= 4 ? a.item.at - b.item.at : b.item.at - a.item.at));
  const rank = new Map(order.map((entry, n) => [entry, n]));
  return placed.map((entry) => ({ ...entry.item, rank: rank.get(entry)! }));
}

/** The weekday an all-day invite starts on, whose dates are kept at midnight UTC. */
const utcDay = (at: number) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short" }).format(at);

/** The one-line reason an item is in the feed, said from its rule, in the home's time zone. */
export function why(item: FeedItem, now: number, timeZone: string): string | undefined {
  const day = (at: number) => new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
  const clock = (at: number) => new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", hour: "numeric", minute: "2-digit" }).format(at).replace(":00", "");
  switch (item.kind) {
    case "reply": {
      const hours = Math.max(1, Math.floor((now - item.at) / HOUR));
      return hours < 24 ? `Unread for ${hours} hour${hours === 1 ? "" : "s"}` : `Unread for ${Math.floor(hours / 24)} day${hours < 48 ? "" : "s"}`;
    }
    case "mention": return item.title === "Direct message" ? "Sent you a direct message" : `Mentioned you in ${item.title}`;
    case "review": return `Asked for your review${item.snippet ? ` on ${item.snippet}` : ""}`;
    case "assigned": return "Assigned to you";
    case "due": {
      if (item.due_at === undefined) return undefined;
      if (item.due_at < now) return "Overdue";
      return day(item.due_at) === day(now) ? "Due today" : day(item.due_at) === day(now + DAY) ? "Due tomorrow" : `Due ${clock(item.due_at).split(",")[0]}`;
    }
    case "invite": return item.due_at === undefined ? "Invite not answered" : `Invite for ${item.all_day ? utcDay(item.due_at) : clock(item.due_at)}, not answered`;
    case "promised": {
      if (item.due_at === undefined) return "You said you would";
      return day(item.due_at) === day(now) ? "You said you would today" : `You said you'd do it by ${new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short" }).format(item.due_at)}`;
    }
    case "waiting": {
      const days = Math.max(1, Math.floor((now - (item.sent_at ?? item.at)) / DAY));
      return `You wrote ${days} day${days === 1 ? "" : "s"} ago, no reply yet`;
    }
  }
}

/**
 * The Home window's "needs you" feed, built by rules from one read per app, with no model call.
 * Each app's read is reused for FEED_CACHE_MS; items marked done or snoozed stay hidden here.
 */
export class Feed {
  constructor(
    private readonly sql: Sql,
    private readonly defer: (work: Promise<unknown>) => void,
    private readonly now: () => number = Date.now,
    readonly wait = FEED_WAIT_MS,
  ) {
    sql.exec("CREATE TABLE IF NOT EXISTS feed_cache (key TEXT PRIMARY KEY, at INTEGER NOT NULL, value TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS feed_hidden (id TEXT PRIMARY KEY, until INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS feed_muted (app TEXT NOT NULL, sender TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY (app, sender))");
    sql.exec("CREATE TABLE IF NOT EXISTS feed_drafts (item TEXT PRIMARY KEY, at INTEGER NOT NULL, draft TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS feed_unsure (item TEXT PRIMARY KEY, at INTEGER NOT NULL, text TEXT NOT NULL)");
    this.promises = new Promises(sql, now);
    // Conversations read before saved replies were known list his drafts as sent.
    if (!sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'feed_saved'").toArray().length) sql.exec("DELETE FROM feed_cache WHERE key LIKE 'gmail:%:detail:%'");
    this.saved = new SavedReplies(sql, now);
    this.facts = new MailFactsStore(sql, this.whole, now);
  }

  /** His promises, found in what he sent (src/promises.ts). */
  private readonly promises: Promises;
  /** The replies he has begun himself. */
  readonly saved: SavedReplies;
  readonly whole = new WholeMail();
  /** What the emails read whole say, past Gmail's preview. */
  private readonly facts: MailFactsStore;

  /** Reads still running, so a refresh joins one instead of paying for another. */
  private readonly reading = new Map<string, Promise<AppRead>>();
  private readonly readingSince = new Map<string, number>();
  private readonly readingMail = new Map<string, { work: Promise<boolean>; recentOnly: boolean }>();
  private readonly removals = new Map<string, number>();
  private revision = 0;
  /** How many of those revisions were only a mailbox that stopped working, which leaves every other read as it was. */
  private stopped = 0;

  /** The app reads running now. */
  running(): Promise<unknown>[] { return [...this.reading.values()]; }

  isReading(app: string): boolean {
    return [...this.reading.keys()].some((key) => key === feedKey(app) || key.startsWith(feedKey(app) + ":"));
  }

  /** What `reading` finds within what is left of FEED_WAIT_MS since it started, or undefined if it is still running then. */
  private withinWait(key: string, reading: Promise<AppRead>): Promise<AppRead | undefined> {
    const left = this.wait - (this.now() - (this.readingSince.get(key) ?? this.now()));
    return Promise.race([reading, new Promise<undefined>((resolve) => setTimeout(resolve, Math.max(0, left)))]);
  }

  current(): (item?: string) => boolean {
    const revision = this.revision;
    const stopped = this.stopped;
    return (item) => {
      if (revision === this.revision) return true;
      if (!item) return this.revision - revision === this.stopped - stopped;
      const [app, key] = item.split(":", 2);
      return (this.removals.get("") ?? 0) <= revision && (this.removals.get(app) ?? 0) <= revision
        && (this.removals.get(`${app}:${key}`) ?? 0) <= revision;
    };
  }

  private retire(app?: string, key?: string): void {
    this.removals.set(key ? `${app}:${key}` : app ?? "", ++this.revision);
    const cache = app && feedKey(app, key);
    for (const name of this.reading.keys()) {
      if (!cache || name === cache || (!key && name.startsWith(cache + ":"))) this.reading.delete(name);
    }
    if (!app || app === "gmail") {
      if (key) this.readingMail.delete(mailScanKey(key));
      else this.readingMail.clear();
    }
  }

  removeConnection(app: string, key: string): void {
    const scoped = app === "gmail" || app === "googlecalendar" || app === "outlook";
    this.retire(app, scoped ? key : undefined);
    const prefix = scoped ? `${app}:${key}:` : `${app}:`;
    const cache = feedKey(app, scoped ? key : undefined);
    this.sql.exec("DELETE FROM feed_cache WHERE key = ? OR substr(key, 1, ?) = ?", cache, prefix.length, prefix);
    if (app === "gmail") this.sql.exec("DELETE FROM feed_cache WHERE key = ?", mailScanKey(key));
    this.sql.exec("DELETE FROM feed_drafts WHERE substr(item, 1, ?) = ?", prefix.length, prefix);
    if (app === "gmail") this.saved.drop(key);
    this.sql.exec("DELETE FROM feed_promises WHERE substr(message, 1, ?) = ?", prefix.length, prefix);
    this.sql.exec("DELETE FROM feed_hidden WHERE substr(id, 1, ?) = ?", prefix.length, prefix);
    this.facts.remove(prefix);
  }
  /**
   * The feed across `apps` (the connected ones), newest first, within FEED_WAIT_MS unless `patient`; apps still reading or incomplete are in `partial`.
   * With `extract`, a fresh read also finds his promises in what he sent.
   */
  async get(apps: string[], run: Execute, kinds?: string[], timeZone = "UTC", patient = false, extract?: Extract, mail?: readonly MailSource[],
    google?: { key: string; run: Execute; account?: { id: string } }, retry = false, includeContacts = false): Promise<{ items: FeedItem[]; partial: string[]; failed: string[]; checks: ReadCheck[]; contacts?: ContactWork[] }> {
    const current = this.current();
    const now = this.now();
    const fed = apps.filter((app) => SOURCES[app] && (!kinds?.length || SOURCES[app].kinds.some((kind) => kinds.includes(kind))))
      .flatMap<{ app: string; account?: MailSource }>((app) =>
      app === "outlook" || app === "gmail" && mail ? (mail ?? []).filter((source) => (source.app ?? "gmail") === app).map((account) => ({ app, account })) : [{ app }]);
    const results = await Promise.all(fed.map(async ({ app, account }) => {
      const route = app === "googlecalendar" ? google : undefined;
      const id = account?.account ?? route?.account?.id;
      const [key, read] = await Promise.all([id ? connectionKey(app, id) : undefined,
        this.read(app, account?.run ?? route?.run ?? run, now, timeZone, patient, extract, account, route?.key, undefined, retry).catch((error) => {
          console.error(JSON.stringify({ event: "feed_failed", app, stage: "source", ...feedFailure(error) }));
          return timedRead({ items: [], incomplete: true, failed: true }, this.now());
        })]);
      return { app, account, key, read, kept: read ?? this.lastRead(app, feedKey(app, account?.key ?? route?.key), now) };
    }));
    const hidden = new Map(this.sql.exec("SELECT id, until FROM feed_hidden").toArray().map((row) => [String(row.id), Number(row.until)]));
    const muted = new Set(this.sql.exec("SELECT app, sender FROM feed_muted").toArray().map((row) => `${row.app}:${row.sender}`));
    const unsure = new Map(this.sql.exec("SELECT item, at FROM feed_unsure").toArray().map((row) => [String(row.item), Number(row.at)]));
    const visible = (item: FeedItem | IncomingMail) => !((hidden.get(item.id) ?? 0) > now) && !(item.from?.id && muted.has(`${item.app ?? "gmail"}:${item.from.id}`));
    const active = results.filter(({ app, account, kept }) => {
      const key = account?.key ?? (app === "googlecalendar" ? google?.key : undefined);
      return kept && current(key ? `${app}:${key}:` : app) && account?.allowed?.() !== false;
    });
    const items = active.flatMap(({ kept, key }) => kept ? readItems(kept).map((item) => key ? { ...item, connection_key: key } : item) : [])
      .filter((item) => current(item.id))
      .filter((item) => visible(item) && (!kinds?.length || kinds.includes(item.kind)))
      .sort((a, b) => b.at - a.at).map((kept): FeedItem => {
        const { ref, gmailAccount, gmailMulti, outlookAccount, outlookMulti, ...item } = kept;
        const reason = why(item, now, timeZone);
        const old = legacyGmailId(item.id);
        const maybeSent = unsure.has(item.id) || unsure.has(item.id + ":confirmed") || (old && (unsure.get(old) ?? -Infinity) > now - UNSURE_AGE);
        return { ...item, ...(ref?.thread && item.app === "gmail" ? { conversation: ref.thread } : {}), ...(reason ? { why: reason } : {}), ...this.reply(kept), ...(maybeSent ? { maybe_sent: true } : {}) };
      });
    const partial = new Set<string>();
    const failed = new Set<string>();
    const checks: ReadCheck[] = [];
    for (const { app, account, key, read } of results) {
      if (incompleteRead(read) || account?.allowed?.() === false) {
        partial.add(app);
        if (read) failed.add(app);
      }
      if (account?.allowed?.() === false) continue;
      const status = !read ? "partial" : !Array.isArray(read) && read.failed ? "failed" : incompleteRead(read) ? "partial" : "ok";
      const checked_at = read && !Array.isArray(read) ? read.checked_at : now;
      if (checked_at === undefined) continue;
      const last_success = status === "ok" ? checked_at : read && !Array.isArray(read) ? read.good_at : undefined;
      checks.push({ slug: app, ...(key ? { key } : {}), status, checked_at, ...(last_success !== undefined ? { last_success } : {}) });
    }
    const contacts = includeContacts && !kinds?.length
      ? contactWork(items, active.flatMap(({ kept }) => kept && "mail" in kept ? kept.mail ?? [] : []).filter(visible))
      : undefined;
    return { items: arrange(items, now, timeZone), partial: [...partial], failed: [...failed], checks, ...(contacts ? { contacts } : {}) };
  }

  /**
   * `item` as the feed shows it, with its conversation, files and earlier threads filled from one read of its app,
   * reused for DETAIL_CACHE_MS while the item is unchanged, unless it has to be `fresh`. An app with no detail read gets the item as it is.
   */
  async detail(item: Kept, run: Execute, timeZone = "UTC", fresh = false): Promise<FeedItem> {
    const current = this.current();
    const now = this.now();
    const { ref, gmailAccount, gmailMulti, outlookAccount, outlookMulti, ...shown } = item;
    const account = gmailAccount ?? outlookAccount;
    if (account) shown.connection_key = await connectionKey(item.app, account);
    const reason = why(item, now, timeZone);
    const base = (): FeedItem => ({ ...shown, ...(reason ? { why: reason } : {}), ...this.reply(item), ...(this.unsent(item.id) || this.legacyUnsent(item.id) ? { maybe_sent: true } : {}) });
    const read = SOURCES[item.app]?.detail;
    if (!read) return base();
    const key = `${item.id}:detail:${item.at}${gmailMulti ? ":multi" : ""}`;
    const cached = this.sql.exec("SELECT at, value FROM feed_cache WHERE key = ?", key).toArray()[0];
    if (cached && !fresh && now - Number(cached.at) < DETAIL_CACHE_MS && !this.savedFor(item)) return { ...base(), ...JSON.parse(String(cached.value)) };
    const { drafts, ...found } = await read(run, item, (name, find) => this.remembered(item.app, name, find, () => current(item.id)));
    if (!current(item.id)) throw new Error("That item has gone; refresh the feed.");
    this.sql.exec("DELETE FROM feed_cache WHERE key LIKE ? AND at < ?", "%:detail:%", now - DETAIL_CACHE_MS);
    this.sql.exec("INSERT OR REPLACE INTO feed_cache (key, at, value) VALUES (?, ?, ?)", key, now, JSON.stringify(found));
    if (item.app === "gmail") this.answering(item);
    const mailbox = drafts && mailboxOf(item);
    if (mailbox && item.ref?.thread) this.saved.seen(mailbox, item.ref.thread, this.saved.notMade(drafts).map(({ text }) => text), now);
    return { ...base(), ...found };
  }

  /** Keeps an email he may be answering, so he still can once a newer one has taken its place. */
  private answering(item: Kept): void {
    this.sql.exec("DELETE FROM feed_cache WHERE key LIKE 'gmail:%:answering' AND at < ?", this.now() - DAY);
    this.sql.exec("INSERT OR REPLACE INTO feed_cache (key, at, value) VALUES (?, ?, ?)", `${item.id}:answering`, this.now(), JSON.stringify(item));
  }

  /** An email he opened or tried to answer in the last day, whatever came after it. */
  wasAnswering(id: string): Kept | undefined {
    if (!mailboxOf({ id })) return undefined;
    const row = this.sql.exec("SELECT value FROM feed_cache WHERE key = ? AND at > ?", `${id}:answering`, this.now() - DAY).toArray()[0];
    return row && JSON.parse(String(row.value)) as Kept;
  }

  /** Notes the newest message Chat has read in each conversation: a reply he asks for there answers no more than that. */
  readInChat(raws: Raw[]): void {
    this.sql.exec("DELETE FROM feed_cache WHERE key LIKE 'gmail:chat:%' AND at < ?", this.now() - DAY);
    for (const raw of raws) {
      const thread = threadId(raw), at = messageAt(raw);
      if (thread && at && at > (this.newestInChat(thread) ?? 0)) this.sql.exec("INSERT OR REPLACE INTO feed_cache (key, at, value) VALUES (?, ?, ?)", `gmail:chat:${thread}`, this.now(), String(at));
    }
  }

  newestInChat(thread: string): number | undefined {
    const row = this.sql.exec("SELECT value FROM feed_cache WHERE key = ? AND at > ?", `gmail:chat:${thread}`, this.now() - DAY).toArray()[0];
    return row && Number(row.value);
  }

  /** His reply to `item` waits because of newer mail: what was read of the conversation is out of date, and the feed too. */
  heldBack(item: Kept, newest: number): void {
    this.sql.exec("DELETE FROM feed_cache WHERE substr(key, 1, ?) = ?", item.id.length + 8, `${item.id}:detail:`);
    this.answering(item);
    const mailbox = mailboxOf(item);
    if (mailbox) this.newerMail(mailbox, newest);
  }

  /** What an app's last good read found, shown while a slower one runs. */
  private lastRead(app: string, key: string, now: number): AppRead | undefined {
    try {
      const row = this.sql.exec("SELECT at, value FROM feed_cache WHERE key = ?", key).toArray()[0];
      const found = row && JSON.parse(String(row.value)) as AppRead;
      if (!wholeRead(found, app)) return undefined;
      const good_at = Array.isArray(found) || !found.failed ? Number(row.at) : found.good_at;
      return good_at !== undefined && now - good_at < FEED_KEEP_MS ? found : undefined;
    } catch { return undefined; }
  }

  /** Whether the last read of a mailbox failed. */
  mailFailed(app: MailProvider, key: string): boolean {
    const row = this.sql.exec("SELECT value FROM feed_cache WHERE key = ?", feedKey(app, key)).toArray()[0];
    const read = row && JSON.parse(String(row.value)) as AppRead;
    return Boolean(read && !Array.isArray(read) && read.failed);
  }

  /** Has the next read of a mailbox start over, once any read running now is done; the last one still shows until then. */
  async moved(app: MailProvider | "googlecalendar", key: string): Promise<void> {
    const name = feedKey(app, key);
    await this.reading.get(name);
    this.sql.exec("UPDATE feed_cache SET at = at - ? WHERE key = ?", FEED_CACHE_MS, name);
    const prefix = `${app}:${key}:`;
    this.sql.exec("DELETE FROM feed_cache WHERE substr(key, 1, ?) = ? AND key LIKE ?", prefix.length, prefix, "%:detail:%");
  }

  /** One app's items from the cache, or a fresh read; undefined if the read is still running at FEED_WAIT_MS. */
  private async read(app: string, run: Execute, now: number, timeZone: string, patient = false, extract?: Extract, account?: MailSource, googleKey?: string,
    deadline?: AbortSignal, retry = false): Promise<AppRead | undefined> {
    if (account?.allowed?.() === false) return { items: [], incomplete: true };
    const key = feedKey(app, account?.key ?? googleKey);
    const running = this.reading.get(key);
    if (running) return patient ? running : this.withinWait(key, running);
    let last: Exclude<AppRead, Kept[]> | undefined;
    try {
      const cached = this.sql.exec("SELECT at, value FROM feed_cache WHERE key = ?", key).toArray()[0];
      if (cached) {
        const found = JSON.parse(String(cached.value)) as AppRead;
        if (!wholeRead(found, app)) throw new TypeError("Invalid cached feed");
        const age = now - Number(cached.at);
        if (age < (app === "outlook" ? HOME_MAIL_REFRESH_MS : FEED_CACHE_MS) && (!incompleteRead(found) || (!retry && age < FEED_RETRY_MS))) return timedRead(found, Number(cached.at));
        const good_at = Array.isArray(found) || !found.failed ? Number(cached.at) : found.good_at;
        if (good_at !== undefined && now - good_at < FEED_KEEP_MS) last = { ...(Array.isArray(found) ? { items: found } : found), good_at };
      }
    } catch (error) {
      console.warn(JSON.stringify({ event: "feed_cache_failed", app, stage: "read", ...feedFailure(error) }));
    }
    const prefix = account ? `${app}:${account.key}:` : "";
    const current = this.current();
    const allowed = () => current(prefix || (googleKey ? `${app}:${googleKey}:` : app)) && account?.allowed?.() !== false;
    if (app === "gmail") {
      try { this.sql.exec("DELETE FROM feed_cache WHERE key LIKE ? AND substr(key, 1, ?) = ? AND at <= ?", (prefix && "%") + "gmail:headers:%", prefix.length, prefix, now - GMAIL_HEADER_AGE); }
      catch (error) { console.warn(JSON.stringify({ event: "feed_cache_failed", app, stage: "prune", ...feedFailure(error) })); }
    }
    const cache = (name: string, find: () => Promise<string>) => this.remembered(app, prefix + name, find, allowed);
    const promised = extract && SAID[app] ? this.promises.items(app, run, extract, timeZone, cache, prefix, allowed).catch((error) => {
      console.error(JSON.stringify({ event: "feed_promises_failed", app, ...feedFailure(error) }));
      return [] as Kept[];
    }) : Promise.resolve([] as Kept[]);
    const reading: Promise<AppRead> = Promise.all([SOURCES[app].read(account?.run ?? run, now, cache, timeZone, deadline), promised]).then(([found, promises]) => {
      if (this.reading.get(key) !== reading || !allowed()) return { items: [], incomplete: true as const };
      const read = [...readItems(found).filter((item) => !(item.kind === "waiting" && promises.some((one) => one.ref?.message === item.ref?.message))),
        ...promises.filter((item) => item.app !== "gmail" || !gmailMachine(item.from))];
      const items = account ? read.map((item) => ({ ...item, id: prefix + item.id.slice(app.length + 1),
        ...(app === "outlook" ? { outlookAccount: account.account, ...(account.multi ? { outlookMulti: true as const } : {}) }
          : { gmailAccount: account.account, ...(account.multi ? { gmailMulti: true as const } : {}) }),
        ...(account.multi ? { url: undefined } : {}) }))
        : googleKey ? read.flatMap((item) => item.ref?.event && item.ref.calendar === "primary"
          ? [{ ...item, id: googleEventId(`googlecalendar:${googleKey}:`, item.ref.event) }] : []) : read;
      const mail = !Array.isArray(found) && found.mail && account ? found.mail.map((item) => ({
        ...item, account: account.account, id: prefix + item.id.slice(app.length + 1),
        ...(account.multi ? { multi: true as const, url: undefined } : {}),
      })) : undefined;
      const result = Array.isArray(found) ? items : { ...found, items, ...(mail ? { mail } : {}),
        ...(app === "outlook" && prefix ? { mailAnswered: Object.fromEntries(Object.entries(found.mailAnswered ?? {})
          .map(([id, at]) => [prefix + id.slice(app.length + 1), at])) } : {}) };
      const checked = this.now();
      if (!deadline?.aborted) this.keepCache(app, key, checked, result);
      console.log(JSON.stringify({ event: "feed_read", app, items: items.length, no_snippet: items.filter((item) => !item.snippet).length,
        direct: items.filter((item) => item.title === "Direct message").length, promised: items.filter((item) => item.kind === "promised").length }));
      return timedRead(result, checked);
    }).catch((error) => {
      console.error(JSON.stringify({ event: "feed_failed", app, stage: "read", ...feedFailure(error) }));
      const failed = timedRead({ items: [], ...last, incomplete: true, failed: true }, this.now());
      if (this.reading.get(key) === reading && !deadline?.aborted && allowed()) this.keepCache(app, key, failed.checked_at, failed);
      return failed;
    }).finally(() => { if (this.reading.get(key) === reading) this.reading.delete(key); });
    this.reading.set(key, reading);
    this.readingSince.set(key, this.now());
    this.defer(reading);
    return patient ? reading : this.withinWait(key, reading);
  }

  private keepCache(app: string, key: string, at: number, value: AppRead | string): void {
    try { this.sql.exec("INSERT OR REPLACE INTO feed_cache (key, at, value) VALUES (?, ?, ?)", key, at, typeof value === "string" ? value : JSON.stringify(value)); }
    catch (error) { console.warn(JSON.stringify({ event: "feed_cache_failed", app, stage: "write", ...feedFailure(error) })); }
  }

  private async remembered(app: string, key: string, find: () => Promise<string>, allowed: () => boolean): Promise<string> {
    try {
      const row = this.sql.exec("SELECT value FROM feed_cache WHERE key = ?", key).toArray()[0];
      if (row) return String(row.value);
    } catch (error) {
      console.warn(JSON.stringify({ event: "feed_cache_failed", app, stage: "read", ...feedFailure(error) }));
    }
    const value = await find();
    if (value && allowed()) this.keepCache(app, key, this.now(), value);
    return value;
  }

  newMail(sources: readonly MailSource[], legacy = false): IncomingMail[] {
    const muted = new Set(this.mutes().map(({ app, id }) => `${app}:${id}`));
    return sources.flatMap(({ key, account, app = "gmail", allowed }) => {
      if (allowed?.() === false) return [];
      const expanded = this.cachedMailScan(key, app);
      const cached = app !== "gmail" ? expanded : legacy ? this.cachedMail(feedKey(app, key)) : this.scannedMail(key);
      if (app === "gmail" && cached?.value.mail?.some((one) => !one.account)) {
        for (const one of cached.value.mail) one.account = account;
        this.keepCache(app, cached.name, cached.at, cached.value);
      }
      return cached ? (cached.value.mail ?? [])
        .filter((item) => (!legacy || (item.at >= this.now() - GMAIL_HEADER_AGE && item.at > (expanded?.value.mailSent?.[item.thread] ?? 0)
          && (app === "gmail" || (item.canReply && item.labels?.includes("UNREAD")) || mailHint(item.subject))))
          && !muted.has(`${app}:${item.from.id ?? ""}`) && !this.hidden(item.id))
        .map((item) => {
          const facts = item.body ? undefined : this.facts.get(item.id);
          return { ...item, ...(facts ? { facts } : {}), account };
        }) : [];
    });
  }

  /** The emails whose replies are known. A read goes newest first, so one that stopped early still knows about everything since the last email it got to. */
  repliesKnown(sources: readonly MailSource[], items: readonly IncomingMail[]): IncomingMail[] {
    const since = new Map(sources.map(({ key, app = "gmail" }) => {
      const scan = this.cachedMailScan(key, app);
      const fresh = scan && this.now() - scan.at < HOME_MAIL_REFRESH_MS;
      return [`${app}:${key}`, !fresh ? Infinity : app === "gmail" ? scan.value.since ?? Infinity : scan.value.incomplete ? Infinity : 0];
    }));
    return items.filter(({ id, at }) => at > (since.get(id.split(":", 2).join(":")) ?? Infinity));
  }

  private cachedMailScan(key: string, app: MailProvider = "gmail") {
    return this.cachedMail(app === "gmail" ? mailScanKey(key) : feedKey(app, key));
  }

  /** What Home knows of a Gmail mailbox's mail: its scan, or the feed's own read until there is one. */
  private scannedMail(key: string) {
    return this.cachedMailScan(key) ?? this.cachedMail(feedKey("gmail", key));
  }

  private cachedMail(name: string): { name: string; at: number; value: Exclude<AppRead, Kept[]> } | undefined {
    const row = this.sql.exec("SELECT at, value FROM feed_cache WHERE key = ?", name).toArray()[0];
    const value = row && JSON.parse(String(row.value)) as AppRead;
    return value && !Array.isArray(value) ? { name, at: Number(row.at), value } : undefined;
  }

  mailAnswered(id: string): boolean {
    const match = /^(gmail|outlook):([a-f0-9]{64}):/.exec(id);
    return !!match && !!this.cachedMailScan(match[2], match[1] === "outlook" ? "outlook" : "gmail")?.value.mailAnswered?.[id];
  }

  mailScanState(sources: readonly MailSource[]) {
    const scans = sources.map(({ key, app = "gmail" }) => ({ app, scan: this.cachedMailScan(key, app) }));
    const completeApps = new Set([...new Set(scans.map(({ app }) => app))].filter((app) =>
      scans.filter((entry) => entry.app === app).every(({ scan }) => scan && this.now() - scan.at < HOME_MAIL_REFRESH_MS && !scan.value.incomplete && !scan.value.recentOnly)));
    return {
      complete: scans.length > 0 && scans.every(({ app }) => completeApps.has(app)),
      completeApps,
      incomplete: scans.some(({ app, scan }) => scan && !completeApps.has(app)),
      capped: scans.some(({ scan }) => scan?.value.capped) && scans.every(({ scan }) => scan && (!scan.value.incomplete || scan.value.capped)),
      answered: new Set(scans.flatMap(({ scan }) => Object.keys(scan?.value.mailAnswered ?? {}))),
      read: scans.reduce((sum, { scan }) => sum + (scan?.value.scanned ?? 0), 0),
    };
  }

  /** Reads the facts out of scanned emails whose dates and amounts sit past Gmail's preview. The text itself isn't kept. Returns when to come back for the rest, if there are any. */
  async readFacts(sources: readonly MailSource[], timeZone: string, signal?: AbortSignal): Promise<number | undefined> {
    const left = await Promise.all(sources.map((source) => {
      const wanted = this.newMail([source]).filter((item) => !item.body && item.kind && item.kind in DETAILED)
        .sort((a, b) => DETAILED[a.kind!]! - DETAILED[b.kind!]! || b.at - a.at);
      return this.facts.read(source, wanted, timeZone, WHOLE_PER_SCAN, AbortSignal.any([AbortSignal.timeout(WHOLE_MS), ...(signal ? [signal] : [])]));
    }));
    const next = Math.min(...left.flatMap((at) => at ?? []));
    return Number.isFinite(next) ? next : undefined;
  }

  async scanMail(sources: readonly MailSource[], deadline?: AbortSignal, recentOnly = false,
    authorization?: { cancel: AbortSignal; current: () => Promise<boolean>; progress?: (mailbox: string, read: number) => void }): Promise<boolean> {
    const current = this.current();
    const partial = await Promise.all(sources.map((account) => {
      if (account.allowed?.() === false) return Promise.resolve(true);
      if (account.app === "outlook") return this.read("outlook", account.run, this.now(), "UTC", true, undefined, account, undefined, deadline).then(incompleteRead);
      const key = mailScanKey(account.key);
      const now = this.now();
      const running = this.readingMail.get(key);
      if (running) return !recentOnly && running.recentOnly ? running.work.then(() => true) : running.work;
      const cached = this.cachedMailScan(account.key);
      if (!recentOnly && cached && !cached.value.recentOnly && now - cached.at < HOME_MAIL_REFRESH_MS) {
        return Promise.resolve(incompleteRead(cached.value));
      }
      const reading = scanHomeMail(account.run, now, { deadline, recentOnly, cancel: authorization?.cancel, progress: (read) => authorization?.progress?.(account.key, read) }).then(async (scan) => {
        if (authorization && (authorization.cancel.aborted || !await authorization.current() || authorization.cancel.aborted)) return true;
        if (!current(`gmail:${account.key}:`) || account.allowed?.() === false) return true;
        const { messages, pages, requests, read, partial, capped, ms } = scan;
        const sent = gmailSentTimes(messages);
        const older = partial || recentOnly ? this.cachedMailScan(account.key)?.value : undefined;
        const cutoff = now - MAIL_HISTORY_DAYS * DAY;
        for (const [thread, at] of Object.entries(older?.mailSent ?? {})) {
          if (at >= cutoff && at > (sent.get(thread) ?? 0)) sent.set(thread, at);
        }
        const prefix = `gmail:${account.key}:`;
        const mail: IncomingMail[] = incomingMail([], messages, [], now, scan, sent).map((item) => ({
          ...item, account: account.account, id: prefix + item.id.slice("gmail:".length), ...(account.multi ? { multi: true as const } : {}),
        }));
        const answered = new Map(Object.entries(older?.mailAnswered ?? {}).filter(([, at]) => at >= cutoff));
        for (const message of messages) {
          if (!gmailId(message.messageId) || !gmailId(message.threadId) || labelled(message, "SENT")) continue;
          const at = time(message.messageTimestamp, 0);
          const sentAt = sent.get(message.threadId);
          if (at && sentAt && at <= sentAt) answered.set(prefix + message.messageId, sentAt);
        }
        if (recentOnly && older?.mail) {
          const threads = new Set(mail.map(({ thread }) => thread));
          for (const item of older.mail) if (item.at < scan.cutoff && item.at >= cutoff && !threads.has(item.thread)) {
            const sentAt = sent.get(item.thread) ?? 0;
            if (sentAt >= item.at) answered.set(item.id, sentAt);
            else mail.push(item);
          }
        }
        this.keepCache("gmail", key, this.now(), { items: [], mail, scanned: read, ...(scan.since === undefined ? {} : { since: scan.since }), mailSent: Object.fromEntries(sent), mailAnswered: Object.fromEntries(answered),
          ...(partial ? { incomplete: true as const } : {}), ...(capped ? { capped: true as const } : {}), ...(recentOnly ? { recentOnly: true as const } : {}) });
        console.log(JSON.stringify({ event: "home_mail_scan", days: 14, pages, requests, read, candidates: mail.length, partial, ms }));
        return partial;
      }).catch((error) => {
        if (!authorization?.cancel.aborted) console.warn(JSON.stringify({ event: "home_mail_scan_failed", ...feedFailure(error) }));
        return true;
      }).finally(() => { if (this.readingMail.get(key)?.work === reading) this.readingMail.delete(key); });
      this.readingMail.set(key, { work: reading, recentOnly });
      return reading;
    }));
    return partial.some(Boolean);
  }

  /** The kept item behind `id`, with its native ids, unless it's hidden. */
  item(id: string, requireAccount = false): Kept | undefined {
    if (this.sql.exec("SELECT 1 FROM feed_hidden WHERE id = ? AND until > ?", id, this.now()).toArray().length) return undefined;
    const [app, account] = id.split(":");
    const scoped = app === "gmail" || app === "outlook" || app === "googlecalendar";
    const key = scoped && /^[0-9a-f]{64}$/.test(account ?? "") ? account : undefined;
    if (requireAccount && scoped && !key) return undefined;
    const cached = this.sql.exec("SELECT value FROM feed_cache WHERE key = ?", feedKey(app, key)).toArray()[0];
    if (!cached) return key ? this.listed(id) : undefined;
    const read = JSON.parse(String(cached.value)) as AppRead;
    const item = readItems(read).find((item) => item.id === id);
    if (item || !key || app === "googlecalendar") return item;
    const mail = app === "outlook" && !Array.isArray(read) ? read.mail?.find((one) => one.id === id && one.message && one.account) : undefined;
    if (mail?.message && mail.account) return { id, app, kind: "reply", from: mail.from, title: mail.subject, snippet: mail.text, at: mail.at,
      ...(mail.url ? { url: mail.url } : {}), ref: { message: mail.message, thread: mail.thread }, outlookAccount: mail.account,
      ...(mail.multi ? { outlookMulti: true as const } : {}) };
    return this.listed(id);
  }

  /** Has the next Gmail read start over if mail came in after the last one. */
  newerMail(key: string, at: number): boolean {
    const row = this.sql.exec("SELECT at FROM feed_cache WHERE key = ?", feedKey("gmail", key)).toArray()[0];
    if (!row || Number(row.at) >= at || at > this.now() || this.reading.has(feedKey("gmail", key))) return false;
    this.sql.exec("UPDATE feed_cache SET at = at - ? WHERE key = ?", FEED_CACHE_MS, feedKey("gmail", key));
    return true;
  }

  /** The email behind a row of Home's mail list, which keeps what he marked done or snoozed; for reading only. */
  listed(id: string): Kept | undefined {
    const [app, key] = id.split(":");
    const found = recentItem(this.sql, id, this.now());
    if (found || app !== "gmail") return found;
    const read = this.scannedMail(key);
    if (read?.name === feedKey("gmail", key) && this.hidden(id)) return undefined;
    const mail = read?.value.mail?.find((one) => one.id === id && one.account);
    const shown = mail && { mail_kind: scannedTriage(mail).kind, ...(personLike(mail) ? { can_reply: true as const } : {}) };
    return mail && { ...shown, id, app, kind: "reply", from: mail.from, title: mail.subject, snippet: gist(mail.body ?? mail.text) || undefined, at: mail.at, ...(mail.multi ? {} : { url: `https://mail.google.com/mail/u/0/#inbox/${mail.thread}` }),
      ref: { message: id.split(":")[2], thread: mail.thread }, gmailAccount: mail.account, ...(mail.multi ? { gmailMulti: true as const } : {}) };
  }

  /** Whether he marked `id` done or snoozed it. */
  hidden(id: string): boolean {
    return this.sql.exec("SELECT 1 FROM feed_hidden WHERE id = ? AND until > ?", id, this.now()).toArray().length > 0;
  }

  /** Brings `id` back, and says until when it was hidden. */
  unhide(id: string): number | undefined {
    const row = this.sql.exec("SELECT until FROM feed_hidden WHERE id = ? AND until > ?", id, this.now()).toArray()[0];
    this.sql.exec("DELETE FROM feed_hidden WHERE id = ?", id);
    return row && Number(row.until);
  }

  /** Hides `id` until `until`, or for good. */
  hide(id: string, until = Number.MAX_SAFE_INTEGER): void {
    this.sql.exec("DELETE FROM feed_hidden WHERE until <= ?", this.now());
    this.sql.exec("INSERT OR REPLACE INTO feed_hidden (id, until) VALUES (?, ?)", id, until);
    this.sql.exec("DELETE FROM feed_drafts WHERE item = ?", id);
  }

  /** Hides the cards for those of `messages` the same person wrote: his reply to `item` answered them too. */
  hideWith(item: Kept, messages: string[]): void {
    const box = mailboxOf(item), who = item.from?.handle?.toLowerCase();
    if (box && who) for (const id of messages.map((message) => `gmail:${box}:${message}`)) if (this.item(id)?.from?.handle?.toLowerCase() === who) this.hide(id);
  }

  /** An invite he answered leaves now. It isn't hidden for good: if its organizer moves it and asks again, it comes back. */
  answered(id: string, hideMs = FEED_CACHE_MS): void {
    this.hide(id, this.now() + hideMs);
    const key = feedKey("googlecalendar", id.split(":")[1]);
    const row = this.sql.exec("SELECT value FROM feed_cache WHERE key = ?", key).toArray()[0];
    if (!row) return;
    const read = JSON.parse(String(row.value)) as AppRead, items = readItems(read).filter((item) => item.id !== id);
    this.sql.exec("UPDATE feed_cache SET value = ? WHERE key = ?", JSON.stringify(Array.isArray(read) ? items : { ...read, items }), key);
  }

  /** The invites of one Google account's `series` that still wait here. */
  inSeries(key: string, series: string): string[] {
    const row = this.sql.exec("SELECT value FROM feed_cache WHERE key = ?", feedKey("googlecalendar", key)).toArray()[0];
    return row ? readItems(JSON.parse(String(row.value)) as AppRead).filter((item) => item.series === series).map(({ id }) => id) : [];
  }

  /** The invite as Google has it this moment, if it still waits for his answer. */
  async invite(run: Execute, item: Kept, timeZone: string): Promise<Kept | undefined> {
    const read = await SOURCES.googlecalendar.read(run, this.now(), (_key, find) => find(), timeZone);
    const found = readItems(read).find((one) => one.ref?.event === item.ref?.event);
    if (!found && !Array.isArray(read) && read.incomplete) throw new Error("Google Calendar's list was cut short.");
    return found && { ...found, id: item.id };
  }

  /** The event behind an invite as Google has it this moment, answered or not; undefined when Google doesn't show it. */
  async inviteEvent(run: Execute, item: Kept): Promise<GoogleEvent | undefined> {
    const start = item.due_at!, until = Math.max(item.end_at ?? start, start) + MINUTE;
    const page = googleCalendarPage(await run("GOOGLECALENDAR_EVENTS_LIST", {
      calendarId: "primary", timeMin: new Date(start - MINUTE).toISOString(), timeMax: new Date(until).toISOString(), singleEvents: true, maxResults: 50,
    }));
    return page.rows.find((event) => String(event.id) === item.ref?.event);
  }

  /** A reply to `id` whose send timed out, so it may have posted: kept until readback settles it, with a seven-day warning for a migrated id. */
  unsure(id: string, text: string, at: number): void {
    this.sql.exec("DELETE FROM feed_unsure WHERE at < ? AND item NOT IN (SELECT tried FROM feed_saved WHERE tried IS NOT NULL)", this.now() - UNSURE_AGE);
    this.sql.exec("DELETE FROM feed_unsure WHERE item = ?", id + ":confirmed");
    this.sql.exec("INSERT OR REPLACE INTO feed_unsure (item, at, text) VALUES (?, ?, ?)", id, at, text);
  }

  confirmedLate(id: string, text: string, at: number) {
    this.sql.exec("UPDATE feed_unsure SET item = ? WHERE item = ? AND at = ? AND text = ?", id + ":confirmed", id, at, text);
  }

  /** The reply that may have posted to `id`, and when it was sent. */
  unsent(id: string): { at: number; text: string; confirmed?: true } | undefined {
    const row = this.sql.exec("SELECT item, at, text FROM feed_unsure WHERE item IN (?, ?)", id, id + ":confirmed").toArray()[0];
    return row ? { at: Number(row.at), text: String(row.text), ...(row.item !== id && { confirmed: true as const }) } : undefined;
  }

  approvalMarkers(hashes: string[]): HomeApproval[] {
    const keys = hashes.flatMap((hash) => [hash, "2:" + hash, "3:" + hash]);
    return this.sql.exec(`SELECT item, at, text FROM feed_unsure WHERE item GLOB 'approval:*' AND text IN (${keys.map(() => "?").join(",")}) ORDER BY at DESC, rowid DESC`, ...keys).toArray().map((row) => {
      const [, id, confirmed] = String(row.item).split(":");
      const parts = String(row.text).split(":");
      const hash = parts.pop()!;
      return {
        id, at: Number(row.at), state: confirmed ? null : Number(parts[0] ?? 1),
        set: (state) => {
          const key = "approval:" + id;
          this.sql.exec("UPDATE feed_unsure SET item = ?, text = ? WHERE item = ? AND at = ?", state ? key : key + ":confirmed", state ? state + ":" + hash : hash, key, Number(row.at));
        },
      };
    });
  }

  legacyUnsent(id: string): boolean {
    const old = legacyGmailId(id);
    return !!old && (this.unsent(old)?.at ?? -Infinity) > this.now() - UNSURE_AGE;
  }

  /** It's settled: readback says whether the reply posted. */
  sure(id: string): void {
    this.sql.exec("DELETE FROM feed_unsure WHERE item IN (?, ?)", id, id + ":confirmed");
    this.saved.sure(id);
  }

  /** Stops `item`'s sender from reaching the feed in its app; false when it has no stable sender. */
  mute(item: Kept): boolean {
    if (!item.from?.id) return false;
    this.sql.exec("INSERT OR REPLACE INTO feed_muted (app, sender, name) VALUES (?, ?, ?)", item.app, item.from.id, item.from.name);
    return true;
  }

  unmute(app: string, sender: string): void {
    this.sql.exec("DELETE FROM feed_muted WHERE app = ? AND sender = ?", app, sender);
  }

  mutes(): { app: string; id: string; name: string }[] {
    return this.sql.exec("SELECT app, sender, name FROM feed_muted ORDER BY name").toArray().map((row) => ({ app: String(row.app), id: String(row.sender), name: String(row.name) }));
  }

  /** The reply he has begun himself in the item's conversation. */
  savedFor(item: Kept): (SavedReply & { mailbox: string; thread: string }) | undefined {
    const mailbox = mailboxOf(item);
    if (!mailbox || !this.saved.any(mailbox)) return undefined;
    const thread = item.ref?.thread ?? this.listed(item.id)?.ref?.thread;
    const saved = thread ? this.saved.find(mailbox, thread) : undefined;
    return saved && { ...saved, mailbox, thread: thread! };
  }

  /** The reply `item` is shown with: his own once he has begun one, else Remy's. His words show only while a Send would take them to the same person with nothing newer in between. */
  reply(item: Kept): Pick<FeedItem, "draft" | "saved_reply"> {
    const saved = this.savedFor(item);
    const draft = !saved ? this.draft(item) : saved.text && saved.to === item.from?.handle?.toLowerCase() && item.at <= saved.version ? saved.text : undefined;
    return { ...(draft ? { draft } : {}), ...(saved ? { saved_reply: { version: saved.version, thread: saved.thread, ...(saved.composer ? { key: saved.composer } : {}) } } : {}) };
  }

  /** The drafts his `reply` to `item` waits for: those he began himself, but for the one it is, or was picked over. */
  hisDrafts(item: Kept, reply: HomeReply, drafts: UnsentDraft[]): UnsentDraft[] {
    const saved = this.savedFor(item);
    const picked = saved !== undefined && (reply.over === saved.version || (reply.key !== undefined && reply.key === saved.composer) || this.reply(item).draft !== undefined);
    return this.saved.his(mailboxOf(item), item.ref?.thread ?? "", drafts, picked);
  }

  /** His reply to `item` waits for a draft he began: its card points to that one from now on. */
  heldForDraft(item: Kept, drafts: UnsentDraft[]): void {
    const mailbox = mailboxOf(item);
    if (mailbox && item.ref?.thread) this.saved.seen(mailbox, item.ref.thread, this.saved.notMade(drafts).map(({ text }) => text), this.now());
  }

  /** The draft Remy wrote for `item`, kept while the item is unchanged. */
  draft(item: Kept): string | undefined {
    const row = this.sql.exec("SELECT at, draft FROM feed_drafts WHERE item = ?", item.id).toArray()[0];
    return row && Number(row.at) === item.at ? String(row.draft) : undefined;
  }

  keepDraft(item: Kept, draft: string): void {
    this.sql.exec("DELETE FROM feed_drafts WHERE at < ?", this.now() - 7 * DAY);
    this.sql.exec("INSERT OR REPLACE INTO feed_drafts (item, at, draft) VALUES (?, ?, ?)", item.id, item.at, draft);
  }

  /** A mailbox stopped working: reads already running for it can't publish and its cache goes; kept drafts stay. */
  retireMailbox(app: "gmail" | "outlook", key: string): void {
    this.retire(app, key);
    this.stopped++;
    const prefix = `${app}:${key}:`;
    try { this.sql.exec("DELETE FROM feed_cache WHERE key IN (?, ?) OR substr(key, 1, ?) = ?", feedKey(app, key), app === "gmail" ? mailScanKey(key) : "", prefix.length, prefix); }
    catch (error) { console.warn(JSON.stringify({ event: "feed_cache_failed", app, stage: "invalidate", ...feedFailure(error) })); }
  }

  async invalidateGmailAfterRead(): Promise<void> {
    const key = feedKey("gmail");
    await Promise.all([...Array.from(this.readingMail.values(), ({ work }) => work),
      ...[...this.reading].flatMap(([name, read]) => name === key || name.startsWith(key + ":") ? [read] : [])]);
    this.invalidate("gmail");
  }

  async invalidateOutlookAfterRead(): Promise<void> {
    const key = feedKey("outlook") + ":";
    await Promise.all([...this.reading].flatMap(([name, read]) => name.startsWith(key) ? [read] : []));
    this.invalidate("outlook");
  }

  /** An app was disconnected: reads already running for it can no longer publish, and its cache goes. */
  disconnect(app: string): void {
    this.retire(app);
    this.invalidate(app);
    if (app === "gmail") this.saved.drop();
    this.facts.remove(`${app}:`);
  }

  /** Forgets every cached read, for when an app is connected or disconnected. */
  invalidate(app?: string): void {
    if (!app || app === "gmail") {
      const prefix = feedKey("gmail") + ":";
      for (const key of this.reading.keys()) if (key.startsWith(prefix)) this.reading.delete(key);
    }
    if (app) {
      const key = feedKey(app);
      this.sql.exec("DELETE FROM feed_cache WHERE key = ? OR key LIKE ? OR key LIKE ?", key, key + ":%", `${app}:%`);
    } else this.sql.exec("DELETE FROM feed_cache");
  }
}

/** An id from an app's API, kept to the characters ids use, so nobody's words ride along with it. */
const token = (value: unknown) => String(value ?? "").replace(/[^\w.:@+-]/g, "").slice(0, 200);

/** Where a feed item is, by ids and never by anyone's words: a request built from it runs as the person's own turn. */
function whereIs(item: Kept): string {
  const ref = item.ref ?? {};
  if (item.app === "gmail") return `Gmail message ${token(ref.message)} in thread ${token(ref.thread)}`;
  if (item.app === "slack") return `Slack message ${token(ref.ts)} in channel ${token(ref.channel)}${ref.thread ? ` (thread ${token(ref.thread)})` : ""}`;
  if (item.app === "linear") return `Linear issue ${token(item.id.replace(/^linear:/, ""))}`;
  let url: string;
  try {
    const parsed = new URL(String(item.url ?? ""));
    url = parsed.protocol === "https:" ? parsed.href.slice(0, 300) : "";
  } catch {
    url = "";
  }
  return url ? `${token(item.app)} item ${url}` : `${token(item.app)} item ${token(item.id)}`;
}

/** Who the item is with, as a plain email address or a Slack user id; a display name is someone else's words. */
function whoIs(item: Kept): string {
  const id = String(item.from?.id ?? "");
  if (item.app === "gmail" && /^[\w.!#$%&'*+/=?^`{|}~-]+@[\w-]+(?:\.[\w-]+)+$/.test(id)) return id;
  if (item.app === "slack" && /^[UWB][A-Z0-9]{2,20}$/.test(id)) return "Slack user " + id;
  return "";
}

/** What Remy is asked to do when the person presses Reply on a feed item. It names the item only by ids, so Remy reads the words themselves as data. */
export function replyRequest(item: Kept): string {
  const where = whereIs(item);
  const who = whoIs(item);
  if (item.kind === "waiting") return `Follow up on my unanswered message in ${where}${who ? ` to ${who}` : ""}. Read the thread first, draft the nudge, then send it.`;
  if (item.kind === "promised") return `Keep the promise I made in ${where}${who ? ` to ${who}` : ""}. Read what I said there first, draft the follow-through, then send it.`;
  return `Reply to ${where}${who ? ` from ${who}` : ""}. Read it first, draft the reply, then send it.`;
}

/** What Remy is asked to do when the person answers a calendar invite in the feed, by its event id and never its title. */
export function rsvpRequest(item: Kept, answer: "yes" | "no" | "maybe"): string {
  return `RSVP ${answer} to Google Calendar event ${token(item.ref?.event)}.`;
}
