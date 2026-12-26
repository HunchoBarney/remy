import { feedFailure, type FeedItem, type Kept, line, person as parsePerson, time } from "./feed-core.ts";
import { connectionKey } from "./apps.ts";
import { zonedInstant } from "./itinerary.ts";
import { gmailAddresses, gmailHeaders, gmailLabels, type GmailRow, isGmailRow } from "./gmail-metadata.ts";
import { ASK, type MailKind, personLike } from "./mail-kind.ts";
import { type Judged, settle } from "./mail-judge.ts";
import { type WholeMail, wholeWords } from "./mail-facts.ts";
import { type IncomingMail, mailBody, type MailSource, ownMail } from "./mail-source.ts";
import type { Sql } from "./memory.ts";
import { type MailAct, triage, type Triage, type TriageMail } from "./triage.ts";

/** One conversation in his inbox as Home lists it: every kind of mail, whether or not it needs him. */
export interface RecentMail extends FeedItem { mail_kind: MailKind; matters: boolean; act?: MailAct; /** What the judge says it wants from him. */ ask?: string; unread?: true; answered?: true; /** A person wrote it, so he can answer it whatever anyone judges. */ can_reply?: true; /** He put it off, marked it done or answered it from Remy. */ dealt?: true; /** He said it needs him, or that this sender's mail does. */ needed?: "said" | "sender"; /** A person wrote it, and what Remy read of it asks something. */ asks?: true; /** A person wrote it, and Remy read only its first words, so it may ask something further on. */ clipped?: true }
/** An email the rules couldn't settle, with the words the judge needs. */
export interface OpenMail { id: string; mail: TriageMail; /** Only its preview was read. */ cut?: true }

const ROWS = 50;
/** A preview this long may have been cut off: Gmail stops near 200 characters, Outlook at 255. */
const CLIPPED = 150;
const SHOWN = 80;
const FRESH_MS = 5 * 60_000;
const RETRY_MS = 30_000;
const WHOLE_MS = 15_000;
const SENT_MS = 30 * 86_400_000;
const ID = /^[\w+/=-]{1,512}$/;
const VERSION = ":recent:v2";
const FOUND = ":found:v1";
/** Search results for each mailbox: how many Gmail is asked for, how many stay openable, and for how long. */
const FIND_ROWS = 20;
const FOUND_KEPT = 100;
const FOUND_MS = 24 * 60 * 60_000;
const FIND_MS = 10_000;
const cacheKey = (source: MailSource) => (source.app ?? "gmail") + ":" + source.key + VERSION;

type Row = RecentMail & Pick<Kept, "ref" | "gmailAccount" | "gmailMulti" | "outlookAccount" | "outlookMulti"> & { first: Triage; text?: string; cut?: true; known?: true; labels?: string[]; /** When a search last found it. */ found?: number };
interface Saved { rows: Row[]; /** There is older mail the page left out. */ more?: true; /** When he last wrote in each conversation, whether or not it is listed. */ sent?: Sent; good_at?: number; failed?: true }
type NewRow = Omit<Row, "app" | "mail_kind" | "matters">;
interface Page { rows: NewRow[]; more: boolean; sent: Sent }

/** The first words worth reading: no markup, links, preheader padding or greeting. */
export function gist(value: unknown, max = 160): string {
  const words = ownMail(String(value ?? "").replace(/<(style|script|head)\b[\s\S]*?<\/\1>/gi, " ").replace(/<[a-z/!][^>]{0,2000}>/gi, " "))
    .replace(/&nbsp;|&#160;/gi, " ").replace(/&amp;/gi, "&").replace(/&#39;|&rsquo;/gi, "'").replace(/&quot;/gi, "\"").replace(/&(?:zwnj|shy|#\w+|[a-z]{2,8});/gi, " ")
    .replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b-\u200f\u2060-\u206f\u3164\ufeff]/g, "")
    .replace(/[([<]?https?:\/\/\S+/gi, " ").replace(/\b(?:view|open|read) (?:this (?:email|message) )?(?:in (?:your |a )?browser|online)\b[.:|]?/gi, " ")
    .replace(/[*_=~|-]{3,}/g, " ").replace(/\s+/g, " ").replace(/^[\s|:.,>-]+/, "").trim()
    .replace(/^(?:hi|hey|hello|dear|good (?:morning|afternoon|evening))\b[^.!?,:\u2013\u2014-]{0,40}[,!:\u2013\u2014-]\s*/i, "");
  if (words.length <= max) return words;
  const cut = words.slice(0, max);
  return cut.slice(0, Math.max(cut.lastIndexOf(" "), max - 24)).replace(/[\s,;:\u2013\u2014-]+$/, "") + "…";
}

interface Read { id: string; thread: string; from?: FeedItem["from"]; to: string[]; subject: string; text: string; cut?: true; clipped?: boolean; at: number; sent: boolean; unread: boolean; url?: string; labels?: string[]; headers?: Map<string, string> }

/** What a row says about an email a person wrote, whichever read found it. */
const fromPerson = (mail: TriageMail, clipped = false): Pick<RecentMail, "can_reply" | "asks" | "clipped"> => !personLike(mail) ? {}
  : { can_reply: true, ...(ASK.test(ownMail(mail.text)) ? { asks: true } : {}), ...(clipped ? { clipped: true } : {}) };

type Sent = Record<string, number>;
/** The later time for each conversation, for 30 days after it. */
const recentSent = (now: number, ...times: (Sent | undefined)[]): Sent => {
  const sent: Sent = {};
  for (const [thread, at] of times.flatMap((one) => Object.entries(one ?? {}))) if (at > now - SENT_MS) sent[thread] = Math.max(at, sent[thread] ?? 0);
  return sent;
};

/** The newest message of each conversation that came to him, newest first, and whether he has answered it, here or in `wrote` before; `searched` lists the ones only he wrote in too, under whom he wrote to. */
function conversations(messages: Read[], now: number, wrote: Sent = {}, searched = false): Pick<Page, "rows" | "sent"> {
  const known = new Set(messages.flatMap(({ sent, to }) => sent ? to : []));
  const threads = new Map<string, { last: Read; sentAt: number }>();
  for (const message of messages) {
    if (!message.at || message.at > now + 60_000) continue;
    const thread = threads.get(message.thread);
    if (message.sent) {
      if (thread) thread.sentAt = Math.max(thread.sentAt, message.at);
      else threads.set(message.thread, { last: message, sentAt: message.at });
    } else if (!thread || thread.last.sent || message.at > thread.last.at) threads.set(message.thread, { last: message, sentAt: thread?.sentAt ?? 0 });
  }
  const sent = recentSent(now, wrote, Object.fromEntries([...threads].map(([thread, { sentAt }]) => [thread, sentAt])));
  if (searched) for (const thread of threads.values()) if (thread.last.sent) {
    const [to] = thread.last.to;
    thread.last = { ...thread.last, sent: false, from: to ? { name: to, handle: to, id: to } : undefined, text: "", unread: false };
  }
  const rows = [...threads.values()].filter(({ last }) => !last.sent && last.from).sort((a, b) => b.last.at - a.last.at).slice(0, ROWS).map(({ last, sentAt }): NewRow => {
    const answered = Math.max(sentAt, sent[last.thread] ?? 0) >= last.at;
    const written = known.has(last.from?.id ?? "");
    const mail = { from: last.from!, subject: last.subject, text: last.text, labels: last.labels, headers: last.headers, known: written, at: last.at, answered };
    const first = triage(mail);
    return { id: last.id, kind: "reply", from: last.from, title: line(last.subject, 200) ?? "(no subject)", snippet: gist(last.text) || undefined, at: last.at,
      ...(last.url ? { url: last.url } : {}), first, ...(first.sure ? {} : { text: mailBody(last.text).slice(0, 1200), ...(last.cut ? { cut: true as const } : {}), ...(written ? { known: true as const } : {}), ...(last.labels ? { labels: last.labels } : {}) }),
      ...fromPerson(mail, last.clipped), ...(last.unread ? { unread: true as const } : {}), ...(answered ? { answered: true as const } : {}), ref: { message: last.id, thread: last.thread } };
  });
  return { rows, sent };
}

/** 5 PM on the day a message prints, where he is. */
export const endOfDay = (day: number, timeZone: string) => {
  const date = new Date(day);
  return zonedInstant(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), 17, 0, timeZone);
};

const sender = (value: unknown): FeedItem["from"] => {
  const found = parsePerson(value);
  const handle = found?.handle ?? gmailAddresses(value)[0];
  return found && { name: found.name, ...(handle ? { handle, id: handle.toLowerCase() } : {}) };
};

async function gmailPage(source: MailSource, query: string, max_results = ROWS, deadline?: AbortSignal): Promise<{ more: boolean; messages: Read[] }> {
  const data = await source.run("GMAIL_FETCH_EMAILS", { query, max_results, include_payload: false, verbose: false }, deadline) as Record<string, unknown> | null;
  if (!Array.isArray(data?.messages) && data?.resultSizeEstimate !== 0) throw new Error("Gmail didn't return an inbox list.");
  const messages = ((data?.messages ?? []) as unknown[]).filter((one): one is GmailRow => isGmailRow(one)
    && ID.test(String(one.messageId ?? "")) && ID.test(String(one.threadId ?? ""))).flatMap((message) => {
    const labels = gmailLabels(message);
    if (labels.has("DRAFT")) return [];
    const from = sender(message.sender);
    return { id: String(message.messageId), thread: String(message.threadId), from, to: gmailAddresses([message.to].flat().join(" ")), subject: String(message.subject ?? ""),
      text: String(message.messageText || message.preview?.body || ""), ...(message.messageText ? {} : { cut: true as const, clipped: String(message.preview?.body ?? "").length >= CLIPPED }), at: time(message.messageTimestamp, 0), sent: labels.has("SENT") && !labels.has("INBOX"), unread: labels.has("UNREAD"),
      url: `https://mail.google.com/mail/u/0/#${labels.has("INBOX") ? "inbox" : "all"}/` + message.threadId, labels: [...labels], headers: gmailHeaders(message) };
  });
  return { more: Boolean(data?.nextPageToken ?? data?.next_page_token), messages };
}

async function readGmail(source: MailSource, now: number, wrote?: Sent): Promise<Page> {
  const [inbox, sent] = await Promise.all([gmailPage(source, "in:inbox -in:chats"), gmailPage(source, "in:sent newer_than:30d -in:chats").catch(() => ({ messages: [] }))]);
  const messages = [...new Map([...inbox.messages, ...sent.messages].map((message) => [message.id, message])).values()];
  return { ...conversations(messages, now, wrote), more: inbox.more };
}

async function readOutlook(source: MailSource, now: number, wrote?: Sent): Promise<Page> {
  type Recipient = { emailAddress?: { address?: unknown; name?: unknown } };
  type OutlookRow = Record<string, unknown> & { from?: Recipient; toRecipients?: Recipient | Recipient[] };
  type OutlookPage = { value?: unknown; messages?: unknown };
  const page = async (folder: string, field: string) => {
    const raw = await source.run("OUTLOOK_LIST_MESSAGES", { user_id: "me", folder, top: ROWS, orderby: [field + " desc"],
      select: ["id", "conversationId", "subject", "from", "toRecipients", field, "bodyPreview", "isRead", "isDraft", "webLink"] }) as OutlookPage & { response_data?: OutlookPage } | null;
    const data = raw?.response_data ?? raw;
    const values = data?.value ?? data?.messages;
    if (!Array.isArray(values)) throw new Error("Outlook didn't return an inbox list.");
    return values.filter((one): one is OutlookRow => !!one && typeof one === "object" && one.isDraft !== true && ID.test(String(one.id ?? "")) && ID.test(String(one.conversationId ?? "")));
  };
  const address = (value?: Recipient): FeedItem["from"] => {
    const handle = String(value?.emailAddress?.address ?? "").toLowerCase();
    return handle ? { name: String(value?.emailAddress?.name || handle), handle, id: handle } : undefined;
  };
  const read = (sent: boolean) => (message: OutlookRow): Read => {
    const from = address(message.from);
    const url = /^https:\/\/outlook\.(?:live|office|office365)\.com\//.test(String(message.webLink ?? "")) ? String(message.webLink) : undefined;
    return { id: String(message.id), thread: String(message.conversationId), from, to: [message.toRecipients].flat().flatMap((one) => address(one)?.id ?? []), subject: String(message.subject ?? ""),
      text: String(message.bodyPreview ?? ""), clipped: String(message.bodyPreview ?? "").length >= CLIPPED, at: time(sent ? message.sentDateTime : message.receivedDateTime, 0), sent, unread: message.isRead === false, url };
  };
  const [inbox, sent] = await Promise.all([page("inbox", "receivedDateTime"), page("sentitems", "sentDateTime").catch(() => [])]);
  return { ...conversations([...inbox.map(read(false)), ...sent.map(read(true))], now, wrote), more: inbox.length >= ROWS };
}

/** What an email the two-week scan kept asks of him, the same in the list and when it is opened. */
export const scannedTriage = ({ from, subject, body, text, labels, known, at }: IncomingMail, answered = false): Triage =>
  triage({ from, subject, text: body ?? text, labels, known, at, answered });

/** A message as its mailbox's row, with what opening it needs. */
async function mailRows(source: MailSource, rows: NewRow[]): Promise<Row[]> {
  const app = source.app ?? "gmail";
  const connection_key = await connectionKey(app, source.account);
  return rows.map((row) => ({ ...row, mail_kind: row.first.kind, matters: row.first.matters, app, id: app + ":" + source.key + ":" + row.id, connection_key,
    ...(app === "outlook" ? { outlookAccount: source.account, ...(source.multi ? { outlookMulti: true as const } : {}) }
      : { gmailAccount: source.account, ...(source.multi ? { gmailMulti: true as const } : {}) }),
    ...(source.multi ? { url: undefined } : {}) }));
}

/** The kept row behind an id, listed or found by a search in the last day, with what opening it needs. */
export function recentItem(sql: Sql, id: string, now = Date.now()): Kept | undefined {
  const [app, key] = id.split(":");
  const found = [VERSION, FOUND].flatMap((kept) => sql.exec("SELECT value FROM feed_cache WHERE key = ?", app + ":" + key + kept).toArray())
    .map((row) => (JSON.parse(String(row.value)) as Saved).rows.find((one) => one.id === id && (one.found === undefined || now - one.found < FOUND_MS))).find(Boolean);
  if (!found) return;
  const { first: _first, text: _text, cut: _cut, known: _known, labels: _labels, found: _found, ...kept } = found;
  return kept;
}

/** The newest mail in each connected account, read once for Home and kept five minutes; a failed read keeps the last good one. */
export class RecentMails {
  private readonly reading = new Map<string, Promise<void>>();
  private readonly sources = new Map<string, MailSource>();

  constructor(private readonly sql: Sql, private readonly defer: (work: Promise<unknown>) => void, private readonly mail: WholeMail, private readonly judged: (id: string) => Judged | undefined = () => undefined, private readonly now: () => number = Date.now) {}

  running(): Promise<void>[] { return [...this.reading.values()]; }

  private saved(key: string): { at: number; value: Saved } | undefined {
    try {
      const row = this.sql.exec("SELECT at, value FROM feed_cache WHERE key = ?", key).toArray()[0];
      const value = row && JSON.parse(String(row.value)) as Saved;
      return value && Array.isArray(value.rows) ? { at: Number(row.at), value: { ...value, sent: recentSent(this.now(), value.sent) } } : undefined;
    } catch { return undefined; }
  }

  private read(source: MailSource, key: string, last?: Saved): Promise<void> {
    const app = source.app ?? "gmail";
    const reading: Promise<void> = (app === "outlook" ? readOutlook : readGmail)(source, this.now(), last?.sent).then(async ({ rows, more, sent }): Promise<Saved> =>
      ({ good_at: this.now(), ...(more ? { more: true as const } : {}), sent, rows: await mailRows(source, rows) }), (error): Saved => {
      console.warn(JSON.stringify({ event: "recent_mail_failed", app, ...feedFailure(error) }));
      return { rows: [], ...last, failed: true };
    }).then((value) => {
      if (this.reading.get(key) !== reading || source.allowed?.() === false) return;
      this.sql.exec("INSERT OR REPLACE INTO feed_cache (key, at, value) VALUES (?, ?, ?)", key, this.now(), JSON.stringify(value));
      this.keepFound(app + ":" + source.key + FOUND, []);
    }).catch((error) => console.warn(JSON.stringify({ event: "recent_mail_failed", app, stage: "save", ...feedFailure(error) })))
      .finally(() => { if (this.reading.get(key) === reading) this.reading.delete(key); });
    this.reading.set(key, reading);
    this.defer(reading);
    return reading;
  }

  /** Adds what a search found to what earlier ones did, and drops each a day after a search last found it. */
  private keepFound(key: string, rows: Row[]): void {
    const now = this.now();
    const ids = new Set(rows.map(({ id }) => id));
    const earlier = this.saved(key)?.value.rows ?? [];
    const kept = [...rows.map(({ text: _text, cut: _cut, ...row }): Row => ({ ...row, found: now })), ...earlier.filter(({ id, found = 0 }) => !ids.has(id) && now - found < FOUND_MS)].slice(0, FOUND_KEPT);
    if (!kept.length) this.sql.exec("DELETE FROM feed_cache WHERE key = ?", key);
    else if (rows.length || kept.length < earlier.length) this.sql.exec("INSERT OR REPLACE INTO feed_cache (key, at, value) VALUES (?, ?, ?)", key, now, JSON.stringify({ rows: kept }));
  }

  /** Searches every Gmail mailbox at once for his words, as Gmail's own search box would; what it finds opens like any listed email for a day. */
  async find(sources: readonly MailSource[], query: string): Promise<{ rows: RecentMail[]; failed: boolean }> {
    let failed = false;
    const found = await Promise.all(sources.filter((source) => (source.app ?? "gmail") === "gmail" && source.allowed?.() !== false).map(async (source) => {
      try {
        const { messages } = await gmailPage(source, query, FIND_ROWS, AbortSignal.timeout(FIND_MS));
        const rows = await mailRows(source, conversations(messages, this.now(), this.saved(cacheKey(source))?.value.sent, true).rows);
        if (source.allowed?.() === false) return [];
        this.keepFound("gmail:" + source.key + FOUND, rows);
        return rows;
      } catch (error) {
        failed = true;
        console.warn(JSON.stringify({ event: "mail_find_failed", app: "gmail", ...feedFailure(error) }));
        return [];
      }
    }));
    return { failed, rows: found.flat().sort((a, b) => b.at - a.at).map(({ ref: _ref, gmailAccount: _account, gmailMulti: _multi, outlookAccount: _outlook, outlookMulti: _outlookMulti, first: _first, text: _text, cut: _cut, known: _known, labels: _labels, ...row }) => row) };
  }

  /** What the two-week scan found worth his time in this mailbox that the newest page doesn't reach. */
  private async beyond(source: MailSource, value: Saved | undefined, scanned: readonly IncomingMail[]): Promise<Row[]> {
    const app = source.app ?? "gmail";
    const until = !value?.good_at ? Infinity : value.more ? value.rows.at(-1)?.at ?? Infinity : 0;
    const threads = new Set(value?.rows.map(({ ref }) => ref?.thread));
    const found = scanned.filter((mail) => mail.id.startsWith(`${app}:${source.key}:`) && mail.at < until && !threads.has(mail.thread) && (app === "outlook" || mail.labels?.includes("INBOX")));
    if (!found.length) return [];
    const connection_key = await connectionKey(app, source.account);
    return found.flatMap((mail): Row[] => {
      const text = mail.body ?? mail.text;
      const answered = (value?.sent?.[mail.thread] ?? 0) >= mail.at;
      const first = scannedTriage(mail, answered);
      if (!first.matters && !answered) return [];
      return [{ id: mail.id, app, connection_key, kind: "reply", from: mail.from, title: mail.subject, snippet: gist(text) || undefined, at: mail.at, mail_kind: first.kind, matters: first.matters, first, ...(answered ? { answered: true as const } : {}), ...fromPerson({ ...mail, text }, !mail.body && text.length >= CLIPPED),
        ...(first.sure ? {} : { text: text.slice(0, 1200), ...(app === "gmail" && !mail.body ? { cut: true as const } : {}), ...(mail.known ? { known: true as const } : {}), ...(mail.labels ? { labels: mail.labels } : {}) }), ...(mail.labels?.includes("UNREAD") ? { unread: true as const } : {}),
        ...(source.multi ? {} : { url: mail.url ?? (app === "gmail" ? "https://mail.google.com/mail/u/0/#inbox/" + mail.thread : undefined) }) }];
    });
  }

  /** The same emails with their whole text where only a preview was read, for the judge and never kept; undefined where it couldn't be read, so nobody judges a preview for good. */
  async whole(open: readonly OpenMail[]): Promise<(TriageMail | undefined)[]> {
    const found = new Map<string, string>();
    const boxes = new Map<string, { id: string; subject: string }[]>();
    for (const { id, mail, cut } of open) {
      if (!cut) continue;
      const key = id.split(":", 2).join(":") + VERSION;
      boxes.set(key, [...boxes.get(key) ?? [], { id, subject: mail.subject }]);
    }
    await Promise.all([...boxes].map(([key, mails]) => {
      const source = this.sources.get(key);
      return source ? this.mail.read(source, mails, (id, one) => { if (one) found.set(id, wholeWords(one.body)); }, AbortSignal.timeout(WHOLE_MS)) : Promise.resolve();
    }));
    return open.map(({ id, mail, cut }) => !cut ? mail : found.has(id) ? { ...mail, text: found.get(id) || mail.text } : undefined);
  }

  /** Whether a listed email deserves an answer, as Home shows it; null when it isn't listed or nobody can say yet. */
  expects(id: string): boolean | null {
    const [app, key] = id.split(":");
    const row = this.saved(app + ":" + key + VERSION)?.value.rows.find((one) => one.id === id);
    const reply = row && settle(row.first, row.first.sure ? undefined : this.judged(id)).reply;
    return !reply || reply === "maybe" ? null : reply === "yes";
  }

  /** Whether the last read of a mailbox failed. */
  failed(source: MailSource): boolean { return this.saved(cacheKey(source))?.value.failed === true; }

  /** When the kept list of a mailbox was last read whole. */
  good(source: MailSource): number | undefined { return this.saved(cacheKey(source))?.value.good_at; }

  /** Has the next read of a mailbox start over, once any read running now is done. */
  async moved(source: MailSource): Promise<void> {
    const key = cacheKey(source);
    await this.reading.get(key);
    this.sql.exec("UPDATE feed_cache SET at = at - ? WHERE key = ?", FRESH_MS, key);
  }

  /** What it has now, waiting up to `wait` for a read, with what the scan found further back; whether his inbox holds more than that, and the apps still being read or that couldn't be. */
  async get(sources: readonly MailSource[], wait: number, retry = false, timeZone = "UTC", scanned: () => readonly IncomingMail[] = () => []): Promise<{ rows: RecentMail[]; more: boolean; open: OpenMail[]; reading: string[]; failed: string[] }> {
    const wanted = sources.filter((source) => source.allowed?.() !== false).map((source) => ({ source, key: cacheKey(source) }));
    for (const { source, key } of wanted) this.sources.set(key, source);
    const reads = wanted.flatMap(({ source, key }) => {
      const running = this.reading.get(key);
      if (running) return [running];
      const last = this.saved(key);
      return last && !(retry && last.value.failed) && this.now() - last.at < (last.value.failed ? RETRY_MS : FRESH_MS) ? [] : [this.read(source, key, last?.value)];
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (reads.length) await Promise.race([Promise.all(reads), new Promise((resolve) => { timer = setTimeout(resolve, wait); })]).finally(() => clearTimeout(timer));
    const rows: RecentMail[] = [];
    const open: OpenMail[] = [];
    const reading = new Set<string>();
    const failed = new Set<string>();
    const older = scanned();
    let more = false;
    for (const { source, key } of wanted) {
      if (this.reading.has(key)) reading.add(source.app ?? "gmail");
      if (source.allowed?.() === false) continue;
      const value = this.saved(key)?.value;
      if (value?.failed) failed.add(source.app ?? "gmail");
      more ||= value?.more === true;
      const beyond = await this.beyond(source, value, older);
      if (source.allowed?.() === false) continue;
      for (const saved of [...value?.rows ?? [], ...beyond]) {
        const { ref, gmailAccount, gmailMulti, outlookAccount, outlookMulti, first, text, cut, known, labels, ...row } = saved;
        const judged = first.sure ? undefined : this.judged(row.id);
        if (!first.sure && !judged) open.push({ id: row.id, mail: { from: row.from!, subject: row.title, text: text ?? "", labels, known, at: row.at }, ...(cut ? { cut } : {}) });
        const { matters, reply, act, why, due } = settle(first, judged);
        rows.push({ ...row, ...(ref?.thread && row.app === "gmail" ? { conversation: ref.thread } : {}), ...(source.multi ? { url: undefined } : {}), matters, reply_expected: reply === "maybe" ? null : reply === "yes", act, why, ...(judged ? { ask: why } : {}), ...(due === undefined ? {} : { due_at: endOfDay(due, timeZone) }) });
      }
    }
    const shown = rows.sort((a, b) => Number(b.matters) - Number(a.matters) || Number(b.can_reply ?? false) - Number(a.can_reply ?? false) || b.at - a.at).slice(0, SHOWN).sort((a, b) => b.at - a.at);
    return { rows: shown, more: more || shown.length < rows.length, open: open.sort((a, b) => b.mail.at - a.mail.at), reading: [...reading], failed: [...failed] };
  }
}
