import type { FeedItem, Kept } from "./feed.ts";
import { feedFailure, line, person as parsePerson, time } from "./feed.ts";
import { connectionKey } from "./apps.ts";
import { gmailAddresses, gmailLabels } from "./gmail-metadata.ts";
import { gmailMailKind, type MailKind, type MailVerdict, mailKind } from "./mail-kind.ts";
import { type MailSource, ownMail } from "./mail-source.ts";
import type { Sql } from "./memory.ts";

/** One conversation in his inbox as Home lists it: every kind of mail, whether or not it needs him. */
export interface RecentMail extends FeedItem { mail_kind: MailKind; matters: boolean; unread?: true; answered?: true }

const ROWS = 50;
const SHOWN = 80;
const FRESH_MS = 5 * 60_000;
const RETRY_MS = 30_000;
const ID = /^[\w+/=-]{1,512}$/;
const cacheKey = (source: MailSource) => (source.app ?? "gmail") + ":" + source.key + ":recent:v1";

interface Saved { rows: (RecentMail & Pick<Kept, "ref" | "gmailAccount" | "gmailMulti" | "outlookAccount" | "outlookMulti">)[]; good_at?: number; failed?: true }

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

interface Read { id: string; thread: string; from?: FeedItem["from"]; to: string[]; subject: string; text: string; at: number; sent: boolean; unread: boolean; url?: string; kind(known: boolean): MailVerdict }

/** The newest message of each conversation that came to him, newest first, and whether he has answered it. */
function conversations(messages: Read[], now: number): Omit<RecentMail, "app">[] {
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
  return [...threads.values()].filter(({ last }) => !last.sent && last.from).sort((a, b) => b.last.at - a.last.at).slice(0, ROWS).map(({ last, sentAt }) => {
    const { kind, home, person } = last.kind(known.has(last.from?.id ?? ""));
    const answered = sentAt >= last.at;
    return { id: last.id, kind: "reply", ...(person ? {} : { reply_expected: false }), from: last.from, title: line(last.subject, 200) ?? "(no subject)", snippet: gist(last.text) || undefined, at: last.at,
      ...(last.url ? { url: last.url } : {}), mail_kind: kind, matters: home && !answered, ...(last.unread ? { unread: true as const } : {}), ...(answered ? { answered: true as const } : {}),
      ref: { message: last.id, thread: last.thread } };
  });
}

const sender = (value: unknown): FeedItem["from"] => {
  const found = parsePerson(value);
  const handle = found?.handle ?? gmailAddresses(value)[0];
  return found && { name: found.name, ...(handle ? { handle, id: handle.toLowerCase() } : {}) };
};

async function readGmail(source: MailSource, now: number): Promise<Omit<RecentMail, "app">[]> {
  const page = async (query: string) => {
    const data = await source.run("GMAIL_FETCH_EMAILS", { query, max_results: ROWS, include_payload: false, verbose: false }) as Record<string, any> | null;
    if (!Array.isArray(data?.messages) && data?.resultSizeEstimate !== 0) throw new Error("Gmail didn't return an inbox list.");
    return ((data?.messages ?? []) as unknown[]).filter((one): one is Record<string, any> => !!one && typeof one === "object" && ID.test(String((one as any).messageId ?? "")) && ID.test(String((one as any).threadId ?? "")));
  };
  const [inbox, sent] = await Promise.all([page("in:inbox -in:chats"), page("in:sent newer_than:30d -in:chats").catch(() => [])]);
  const messages = [...new Map([...inbox, ...sent].map((message) => [String(message.messageId), message])).values()].map((message): Read => {
    const labels = gmailLabels(message);
    const from = sender(message.sender);
    return { id: String(message.messageId), thread: String(message.threadId), from, to: gmailAddresses([message.to].flat().join(" ")), subject: String(message.subject ?? ""),
      text: String(message.messageText || message.preview?.body || ""), at: time(message.messageTimestamp, 0), sent: labels.has("SENT") && !labels.has("INBOX"), unread: labels.has("UNREAD"),
      url: "https://mail.google.com/mail/u/0/#inbox/" + message.threadId, kind: (known) => gmailMailKind(message, from ?? { name: "" }, known) };
  });
  return conversations(messages, now);
}

async function readOutlook(source: MailSource, now: number): Promise<Omit<RecentMail, "app">[]> {
  const page = async (folder: string, field: string) => {
    const raw = await source.run("OUTLOOK_LIST_MESSAGES", { user_id: "me", folder, top: ROWS, orderby: [field + " desc"],
      select: ["id", "conversationId", "subject", "from", "toRecipients", field, "bodyPreview", "isRead", "isDraft", "webLink"] }) as Record<string, any> | null;
    const data = raw?.response_data ?? raw;
    const values = data?.value ?? data?.messages;
    if (!Array.isArray(values)) throw new Error("Outlook didn't return an inbox list.");
    return values.filter((one): one is Record<string, any> => !!one && typeof one === "object" && one.isDraft !== true && ID.test(String(one.id ?? "")) && ID.test(String(one.conversationId ?? "")));
  };
  const address = (value: any): FeedItem["from"] => {
    const handle = String(value?.emailAddress?.address ?? "").toLowerCase();
    return handle ? { name: String(value.emailAddress.name || handle), handle, id: handle } : undefined;
  };
  const read = (sent: boolean) => (message: Record<string, any>): Read => {
    const from = address(message.from);
    const url = /^https:\/\/outlook\.(?:live|office|office365)\.com\//.test(String(message.webLink ?? "")) ? String(message.webLink) : undefined;
    return { id: String(message.id), thread: String(message.conversationId), from, to: [message.toRecipients].flat().flatMap((one) => address(one)?.id ?? []), subject: String(message.subject ?? ""),
      text: String(message.bodyPreview ?? ""), at: time(sent ? message.sentDateTime : message.receivedDateTime, 0), sent, unread: message.isRead === false, url,
      kind: (known) => mailKind({ from: from ?? { name: "" }, subject: String(message.subject ?? ""), text: String(message.bodyPreview ?? ""), known }) };
  };
  const [inbox, sent] = await Promise.all([page("inbox", "receivedDateTime"), page("sentitems", "sentDateTime").catch(() => [])]);
  return conversations([...inbox.map(read(false)), ...sent.map(read(true))], now);
}

/** The kept row behind an id, with what opening it needs. */
export function recentItem(sql: Sql, id: string): Kept | undefined {
  const [app, key] = id.split(":");
  const row = sql.exec("SELECT value FROM feed_cache WHERE key = ?", app + ":" + key + ":recent:v1").toArray()[0];
  return row && (JSON.parse(String(row.value)) as Saved).rows.find((one) => one.id === id);
}

/** The newest mail in each connected account, read once for Home and kept five minutes; a failed read keeps the last good one. */
export class RecentMails {
  private readonly reading = new Map<string, Promise<void>>();

  constructor(private readonly sql: Sql, private readonly defer: (work: Promise<unknown>) => void, private readonly now: () => number = Date.now) {}

  running(): Promise<void>[] { return [...this.reading.values()]; }

  private saved(key: string): { at: number; value: Saved } | undefined {
    try {
      const row = this.sql.exec("SELECT at, value FROM feed_cache WHERE key = ?", key).toArray()[0];
      const value = row && JSON.parse(String(row.value)) as Saved;
      return value && Array.isArray(value.rows) ? { at: Number(row.at), value } : undefined;
    } catch { return undefined; }
  }

  private read(source: MailSource, key: string, last?: Saved): Promise<void> {
    const app = source.app ?? "gmail";
    const reading: Promise<void> = (app === "outlook" ? readOutlook : readGmail)(source, this.now()).then(async (rows): Promise<Saved> => {
      const connection_key = await connectionKey(app, source.account);
      return { good_at: this.now(), rows: rows.map((row) => ({ ...row, app, id: app + ":" + source.key + ":" + row.id, connection_key,
        ...(app === "outlook" ? { outlookAccount: source.account, ...(source.multi ? { outlookMulti: true as const } : {}) }
          : { gmailAccount: source.account, ...(source.multi ? { gmailMulti: true as const } : {}) }),
        ...(source.multi ? { url: undefined } : {}) })) };
    }, (error): Saved => {
      console.warn(JSON.stringify({ event: "recent_mail_failed", app, ...feedFailure(error) }));
      return { rows: [], ...last, failed: true };
    }).then((value) => {
      if (this.reading.get(key) !== reading || source.allowed?.() === false) return;
      this.sql.exec("INSERT OR REPLACE INTO feed_cache (key, at, value) VALUES (?, ?, ?)", key, this.now(), JSON.stringify(value));
    }).catch((error) => console.warn(JSON.stringify({ event: "recent_mail_failed", app, stage: "save", ...feedFailure(error) })))
      .finally(() => { if (this.reading.get(key) === reading) this.reading.delete(key); });
    this.reading.set(key, reading);
    this.defer(reading);
    return reading;
  }

  /** What it has now, waiting up to `wait` for a read, and the apps still being read or that couldn't be. */
  async get(sources: readonly MailSource[], wait: number, retry = false): Promise<{ rows: RecentMail[]; reading: string[]; failed: string[] }> {
    const wanted = sources.filter((source) => source.allowed?.() !== false).map((source) => ({ source, key: cacheKey(source) }));
    const reads = wanted.flatMap(({ source, key }) => {
      const running = this.reading.get(key);
      if (running) return [running];
      const last = this.saved(key);
      return last && !(retry && last.value.failed) && this.now() - last.at < (last.value.failed ? RETRY_MS : FRESH_MS) ? [] : [this.read(source, key, last?.value)];
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (reads.length) await Promise.race([Promise.all(reads), new Promise((resolve) => { timer = setTimeout(resolve, wait); })]).finally(() => clearTimeout(timer));
    const rows: RecentMail[] = [];
    const reading = new Set<string>();
    const failed = new Set<string>();
    for (const { source, key } of wanted) {
      if (this.reading.has(key)) reading.add(source.app ?? "gmail");
      if (source.allowed?.() === false) continue;
      const value = this.saved(key)?.value;
      if (value?.failed) failed.add(source.app ?? "gmail");
      for (const { ref, gmailAccount, gmailMulti, outlookAccount, outlookMulti, ...row } of value?.rows ?? []) rows.push(row);
    }
    return { rows: rows.sort((a, b) => b.at - a.at).slice(0, SHOWN), reading: [...reading], failed: [...failed] };
  }
}
