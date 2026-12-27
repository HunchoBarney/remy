import { ComposioError, connectionKey } from "./apps.ts";
import type { Sql } from "./memory.ts";
import { type Extract, Promises, SAID } from "./promises.ts";
import { bulkHeaders, clutterCategories, gmailAddresses, gmailHeaders, gmailLabels, mailHint, marketingAddress } from "./gmail-metadata.ts";
import { gmailMailKind, type MailKind, personLike } from "./mail-kind.ts";
import { MAIL_HISTORY_DAYS, scanHomeMail } from "./mail-scan.ts";
import { humanMailSender, type IncomingMail, mailBody, type MailProvider, type MailSource, mailSettled, ownMail } from "./mail-source.ts";
import { contactWork, type ContactWork } from "./contacts.ts";
import { gist, recentItem, scannedTriage } from "./recent-mail.ts";
import { outlookMailDetail, readOutlookMail } from "./outlook-mail.ts";
import { MailFactsStore, WholeMail } from "./mail-facts.ts";
import { draftChoices, messageAt, messageId, type Raw, sentMessage, threadId, type UnsentDraft } from "./mail-read.ts";
import { type HomeReply, SavedReplies, type SavedReply } from "./saved-replies.ts";

export type { IncomingMail } from "./mail-source.ts";

export interface ReadCheck {
  slug: string;
  key?: string;
  status: "ok" | "failed" | "partial";
  checked_at: number;
  last_success?: number;
}

export class ReadFailure extends Error {
  constructor(cause: unknown, readonly checks: ReadCheck[]) {
    super("Connected app read failed", { cause });
  }
}

export function feedFailure(error: unknown): { error_class: string; status?: number } {
  if (error instanceof ComposioError) return { error_class: "ComposioError", status: error.status };
  const name = error instanceof Error ? error.name : "";
  return { error_class: ["AbortError", "AppError", "RangeError", "Refusal", "SyntaxError", "TimeoutError", "TypeError"].includes(name) ? name : "Error" };
}

/** One thing in the person's connected apps that is waiting on them. */
export interface FeedItem {
  /** "<app>:<native id>". */
  id: string;
  app: string;
  connection_key?: string;
  /**
   * "waiting" is a Gmail thread where his message is the latest, a day or more old; `from` is who owes the reply.
   * "promised" is something he said he'd do by a day ("I'll send the deck Friday"), shown on that day: `title` is the promise, `from` who it's for.
   */
  kind: "reply" | "mention" | "review" | "assigned" | "due" | "invite" | "waiting" | "promised";
  /** `id` is the sender's stable key, which a mute keys on: an email address, a Slack user id or a GitHub login. */
  from?: { name: string; handle?: string; id?: string };
  title: string;
  snippet?: string;
  at: number;
  due_at?: number;
  /** For an invite, when it ends. An all-day one keeps its dates at midnight UTC. */
  end_at?: number;
  all_day?: boolean;
  /** For a Google invite that repeats, its series. */
  series?: string;
  url?: string;
  /** One factual line on why it's here, from the rule that found it. */
  why?: string;
  /** Remy's suggested reply, once the window asked for one with feed.draft. */
  draft?: string;
  /** He has begun a reply himself, in Mail or in Gmail: `draft` is then his own words, or nothing when only Mail can show them. A Send names the `version` he saw. */
  saved_reply?: { version: number; thread: string; /** The message in Mail it was saved from. */ key?: string; alternative?: string };
  reply_expected?: boolean | null;
  /** A send to it timed out and Remy couldn't yet tell whether it posted; a Send checks the thread first. */
  maybe_sent?: boolean;
  /** For "waiting": when he sent the message nobody has answered; for "promised": when he made the promise. */
  sent_at?: number;
  /** For an invite, the title of his own event at the same time. */
  clash?: string;
  /** Its place in the feed, 0 first: due, invites starting soon, people waiting on him, money, then the rest. */
  rank?: number;
  /** One short piece of evidence, at most 24 characters, such as "waiting 3 h" or "no reply 3 d". */
  chip?: string;
  /** A routine update (a review request, a Linear assignment, an automated sender) the window folds into one row. */
  bundle?: boolean;
  /** Filled only by feed.detail: the conversation, its files and earlier threads with the same person. */
  thread?: Message[];
  files?: FileRef[];
  history?: Related[];
  /** With `thread`, for an email: every message its conversation had then. A Send says he has seen them. */
  seen?: string[];
  /** For an email, its conversation: a newer email in it takes this one's place. */
  conversation?: string;
}

/** One message as it was written, where it was written. */
export interface Message { from: { name: string; handle?: string; email?: string; you?: boolean }; at: number; text: string; app: string; where?: string; url?: string }
/** A file a message carries. */
export interface FileRef { name: string; kind: "pdf" | "slides" | "doc" | "sheet" | "image" | "file"; app: string; where: string; size?: number; url?: string }
/** Something nearby: an earlier thread, a meeting, a task. */
export interface Related { kind: "thread" | "event" | "task" | "pr"; app: string; title: string; at?: number; meta?: string; url?: string }
/** What feed.detail adds to an item. */
export type Detail = Pick<FeedItem, "thread" | "files" | "history" | "seen">;

/** An email as a card's conversation shows it. */
export const mailMessage = (raw: Raw, url?: string): Message => {
  const from = person(raw.sender) ?? { name: "Unknown" };
  return { from: { name: from.name, ...(from.handle ? { email: from.handle } : {}), ...(labelled(raw, "SENT") ? { you: true } : {}) },
    at: time(raw.messageTimestamp, 0), text: own(raw.messageText ?? raw.preview?.body), app: "gmail", url };
};

/** A feed item as the home keeps it: with the native ids an action needs, which never go to the node. */
export interface Kept extends FeedItem { ref?: Record<string, string>; gmailAccount?: string; gmailMulti?: true; outlookAccount?: string; outlookMulti?: true }

type AppRead = Kept[] | { items: Kept[]; incomplete?: true; capped?: true; failed?: true; checked_at?: number; good_at?: number; recentOnly?: true; mail?: IncomingMail[]; mailSent?: Record<string, number>; mailAnswered?: Record<string, number>; scanned?: number; since?: number };
const readItems = (read: AppRead) => Array.isArray(read) ? read : read.items;
const wholeRead = (read: AppRead | undefined, app: string): read is AppRead => {
  const items = Array.isArray(read) ? read : read?.items;
  return Array.isArray(items) && items.every((item) => item && typeof item.id === "string" && item.app === app
    && typeof item.title === "string" && Number.isFinite(item.at)
    && (item.due_at === undefined || (Number.isFinite(item.due_at) && Math.abs(item.due_at) <= 8.64e15)));
};
const timedRead = (read: AppRead, checked_at: number) => ({ ...(Array.isArray(read) ? { items: read } : read), checked_at });
const incompleteRead = (read: AppRead | undefined) => !read || (!Array.isArray(read) && read.incomplete === true);

/** Runs one Composio tool for the home and returns its data. */
export type Execute = (tool: string, args: Record<string, unknown>) => Promise<unknown>;

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/**
 * How long one app's feed is reused before Composio is asked again. Each refresh is one billed tool call per
 * connected feed app ($0.0003 each); an hour keeps a typical user, about 10 opens a day across 4 apps, near
 * 1,200 calls or $0.36 a month (about 1,800 or $0.54 when Gmail and Slack also read his own messages for promises),
 * and caps an all-day user at 16 refreshes a day.
 */
export const FEED_CACHE_MS = 60 * 60 * 1000;
const FEED_RETRY_MS = 30_000;
/** How long an app's last good read stands in for one that failed. */
const FEED_KEEP_MS = DAY;
/** How long an item's detail (its thread, files and earlier threads) is reused while the item is unchanged. */
export const DETAIL_CACHE_MS = 60 * 60 * 1000;
/** His Gmail of the last two weeks, sent and received, read for threads he's still waiting on: one more call per Gmail refresh. */
const WAITING_QUERY = "newer_than:14d {in:sent category:primary (category:updates newer_than:3d -from:me)} -in:chats";
const GMAIL_UNREAD = "in:inbox is:unread newer_than:3d -from:me";
const GMAIL_REPLY_MAX = 20;
const GMAIL_HEADER_AGE = 3 * DAY;
/** Mail whose dates and amounts sit past Gmail's preview, soonest useful first; this many are read whole after a scan. */
const DETAILED: Partial<Record<MailKind, number>> = { travel: 0, event: 0, appointment: 0, invite: 0, bill: 1, renewal: 1 };
const WHOLE_PER_SCAN = 40;
const WHOLE_MS = 10_000;
export const HOME_MAIL_REFRESH_MS = 30 * 60 * 1000;
const feedKey = (app: string, key?: string) => `items:${app}${app === "gmail" ? ":v3" : ""}${key ? ":" + key : ""}`;
const mailScanKey = (key: string) => `gmail:home-scan:v1:${key}`;
export const googleEventId = (scope: string, event: string, calendar?: string) =>
  scope + (calendar === undefined ? "p:" : `c:${encodeURIComponent(calendar)}:`) + event;

/** The mailbox's hash in a Gmail item's id. */
const mailboxOf = (item: { id: string }) => /^gmail:([0-9a-f]{64}):/.exec(item.id)?.[1];
const legacyGmailId = (id: string) => {
  const old = id.replace(/^gmail:[0-9a-f]{64}:/, "gmail:");
  return old === id ? undefined : old;
};
const UNSURE_AGE = 7 * DAY;
const WAITING_MAX = 10;
const THREAD_MAX = 10;
const FILES_MAX = 10;
const HISTORY_MAX = 3;
/** A last message that closes a conversation, which nobody owes an answer to. */
/** An amount of money in a title or a preview. */
const MONEY = /[$€£]\s?\d[\d,]*(?:\.\d{1,2})?|\b\d[\d,]*(?:\.\d{2})?\s?(?:USD|EUR|GBP)\b/;
/** The window waits this long for its feed; slower apps come later and are named in `partial`. */
export const FEED_WAIT_MS = 2000;

export const time = (value: unknown, fallback: number) => {
  if (typeof value === "number") return value < 1e12 ? value * 1000 : value;
  const text = String(value ?? "");
  const parsed = /^\d+(\.\d+)?$/.test(text) ? Number(text) * (Number(text) < 1e12 ? 1000 : 1) : Date.parse(text);
  return Number.isFinite(parsed) ? parsed : fallback;
};
export const line = (text: unknown, max = 140) => String(text ?? "").replace(/\s+/g, " ").trim().slice(0, max) || undefined;
export const list = (value: unknown): Record<string, any>[] => (Array.isArray(value) ? value.filter((item) => item && typeof item === "object") : []);

export function googleCalendarEvents(value: unknown): Record<string, any>[] {
  const data = value as { items?: unknown; response_data?: { items?: unknown } } | null;
  const items = data?.items ?? data?.response_data?.items;
  if (!Array.isArray(items)) throw new Error("Google Calendar didn't return an event list.");
  return list(items);
}

export function googleCalendarPage(value: unknown) {
  type Page = { items?: unknown[]; nextPageToken?: unknown; next_page_token?: unknown };
  const rows = googleCalendarEvents(value);
  const page = value as Page & { response_data?: Page };
  const raw = page.items ?? page.response_data?.items;
  const cursors = [page.nextPageToken, page.next_page_token, page.response_data?.nextPageToken, page.response_data?.next_page_token]
    .filter((token) => token != null && token !== "");
  const tokens = new Set(cursors.filter((token): token is string => typeof token === "string" && !!token.trim()));
  const malformed = raw?.length !== rows.length || rows.some(({ id }) => typeof id !== "string" || !id.trim())
    || cursors.some((token) => typeof token !== "string" || !token.trim()) || tokens.size > 1;
  return { rows, cursor: tokens.size === 1 ? [...tokens][0] : undefined, malformed };
}

/** The last second of `day` (YYYY-MM-DD) in `timeZone`, as epoch ms; NaN if `day` isn't a date. */
export function endOfDay(day: string, timeZone: string): number {
  const target = Date.parse(`${day}T23:59:59Z`);
  if (!Number.isFinite(target)) return NaN;
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  const local = (at: number) => {
    const parts = Object.fromEntries(format.formatToParts(at).map((part) => [part.type, part.value]));
    return Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
  };
  let at = target;
  for (let i = 0; i < 2; i++) at -= local(at) - target;
  const later = [HOUR, HOUR / 2].find((step) => local(at + step) === target);
  return later ? at + later : at;
}

/** "Priya Shah <priya@example.com>" as a name and a handle. */
export function person(text: unknown): { name: string; handle?: string } | undefined {
  const raw = String(text ?? "").trim();
  if (!raw) return undefined;
  const match = /^"?([^"<]*?)"?\s*<([^>]+)>$/.exec(raw);
  return match ? { name: match[1].trim() || match[2], handle: match[2] } : { name: raw };
}

/** How far before a send its copy in Slack may be stamped, for clocks that disagree. */
const SENT_SLACK_MS = 2 * 60 * 1000;

/** Whether an app's copy of a message says what the person sent: the same words, ignoring spacing and formatting marks. */
export function same(copy: unknown, text: string): boolean {
  const plain = (value: string) => value.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/[*_~`<>]/g, "").replace(/\s+/g, " ").trim().toLowerCase();
  const wanted = plain(text);
  return typeof copy === "string" && wanted.length > 0 && plain(copy).includes(wanted.slice(0, 300));
}

/** What an app showed after Remy acted: whether the change landed, and a link to the exact result. */
export interface Proof { verified: boolean; proof?: { label: string; url: string } }
export class MultipleSent extends Error {}

/** A sender keyed by their address when there is one. */
export const sender = (from?: { name: string; handle?: string }) => (from?.handle ? { ...from, id: from.handle.toLowerCase() } : from);

/** Whether a sender is a machine: a no-reply or notifications address, or a bot account. */
export function automated(from?: { name: string; handle?: string }): boolean {
  return !!from && !humanMailSender(from);
}

/** The first address in a To header, as a name and a handle; undefined without an address. */
export function recipient(value: unknown): { name: string; handle: string } | undefined {
  const first = /^\s*((?:"[^"]*"|[^,"])*)/.exec(Array.isArray(value) ? String(value[0] ?? "") : String(value ?? ""))?.[1];
  return mailbox(first);
}

function mailbox(value: unknown): { name: string; handle: string } | undefined {
  const parsed = person(value);
  const handle = parsed?.handle ?? (/^[^\s@<>]+@[^\s@<>]+$/.test(parsed?.name ?? "") ? parsed?.name : undefined);
  return parsed && handle ? { name: parsed.handle ? parsed.name : handle, handle } : undefined;
}

const labelled = (message: Record<string, any>, label: string) => Array.isArray(message.labelIds) && message.labelIds.includes(label);
const gmailMachine = (from: FeedItem["from"], promotions = false) => automated(from) || marketingAddress(from?.handle ?? "", promotions);
const gmailId = (value: unknown): value is string => typeof value === "string" && /^[\w-]{1,128}$/.test(value);

/** The addresses he has written to in `messages`, leaving out machines. */
function correspondents(messages: Record<string, any>[]): Set<string> {
  const known = new Set<string>();
  for (const message of messages) {
    if (!labelled(message, "SENT")) continue;
    const addressed = Array.isArray(message.to) ? message.to : [message.to];
    for (const value of addressed) {
      for (const address of String(value ?? "").match(/(?:"[^"]*"|[^,"])+/g) ?? []) {
        const handle = mailbox(address)?.handle.toLowerCase();
        if (handle && gmailAddresses(handle).includes(handle) && !gmailMachine({ name: handle, handle })) known.add(handle);
      }
    }
  }
  return known;
}

async function gmailReplies(run: Execute, now: number, cache: (key: string, find: () => Promise<string>) => Promise<string>, inbox: unknown, recent: Record<string, any>[]) {
  const known = correspondents(recent);
  const contacts = [...known].slice(0, GMAIL_REPLY_MAX);
  let incomplete = false;
  const promoted = contacts.length ? await run("GMAIL_FETCH_EMAILS", {
    query: `${GMAIL_UNREAD} category:promotions {${contacts.map((handle) => `from:"${handle}"`).join(" ")}}`,
    max_results: GMAIL_REPLY_MAX, include_payload: false, verbose: false,
  }).catch((error) => {
    console.error(JSON.stringify({ event: "feed_headers_failed", app: "gmail", stage: "promotions", ...feedFailure(error) }));
    incomplete = true;
  }) : undefined;
  const knownPromotions = list((promoted as any)?.messages).filter((one) => known.has(mailbox(one.sender)?.handle.toLowerCase() ?? ""));
  const candidates = new Map<string, { message: Record<string, any>; from: NonNullable<FeedItem["from"]>; person: boolean }>();
  for (const message of [...list((inbox as any)?.messages), ...knownPromotions]) {
    const author = mailbox(message.sender);
    if (!author) continue;
    const from = { ...author, id: author.handle.toLowerCase() };
    const labels = gmailLabels(message);
    const kinds = clutterCategories(labels);
    const { home, person } = gmailMailKind(message, from, known.has(from.id));
    if (!message.messageId || !message.threadId || labels.has("SPAM") || labels.has("SENT")
      || gmailMachine(from, kinds.includes("promotions")) || kinds.some((kind) => kind !== "promotions" || !known.has(from.id))
      || bulkHeaders(gmailHeaders(message)) || !home) continue;
    candidates.set(String(message.messageId), { message, from, person });
  }
  const newest = [...candidates].sort(([, a], [, b]) => Number(b.person) - Number(a.person) || time(b.message.messageTimestamp, now) - time(a.message.messageTimestamp, now)).slice(0, GMAIL_REPLY_MAX);
  const verified = await Promise.all(newest.map(async ([id, { message, from, person }]): Promise<Kept | undefined> => {
    const status = await cache(`gmail:headers:${id}`, async () => {
      const inline = Array.isArray(message.payload?.headers) ? gmailHeaders(message.payload.headers) : undefined;
      const headers = inline?.has("from") ? inline : gmailHeaders(await run("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", { message_id: id, format: "metadata" }));
      const author = mailbox(headers.get("from"));
      if (!author?.handle) {
        incomplete = true;
        return "";
      }
      return bulkHeaders(headers) || author.handle.toLowerCase() !== from.id ? "blocked" : "clear";
    }).catch((error) => {
      console.error(JSON.stringify({ event: "feed_headers_failed", app: "gmail", stage: "metadata", ...feedFailure(error) }));
      incomplete = true;
    });
    if (status !== "clear") return undefined;
    return {
      id: `gmail:${id}`, app: "gmail", kind: "reply", from, ...(person ? {} : { reply_expected: false }),
      title: line(message.subject, 200) ?? "(no subject)", snippet: line(message.preview?.body ?? message.messageText),
      at: time(message.messageTimestamp, now), url: `https://mail.google.com/mail/u/0/#inbox/${message.threadId}`,
      ref: { message: id, thread: String(message.threadId) },
    };
  }));
  return { verified: verified.filter((item): item is Kept => item !== undefined), incomplete };
}

function gmailSentTimes(recent: Record<string, any>[]): Map<string, number> {
  const latestSent = new Map<string, number>();
  for (const message of recent) if (gmailId(message.threadId) && labelled(message, "SENT")) {
    latestSent.set(message.threadId, Math.max(latestSent.get(message.threadId) ?? 0, time(message.messageTimestamp, 0)));
  }
  return latestSent;
}

function incomingMail(unread: Record<string, any>[], recent: Record<string, any>[], verified: Kept[], now: number,
  scan?: { cutoff: number; olderRepliesVerified: boolean }, latestSent = gmailSentTimes(recent)): IncomingMail[] {
  const canReply = new Set(verified.map((item) => item.id));
  const threads = new Map<string, IncomingMail>();
  const messages = scan ? recent : [...unread, ...recent.filter((item) => Array.isArray(item.labelIds) && !labelled(item, "UNREAD"))];
  const known = correspondents(recent);
  for (const message of messages) {
    if (!gmailId(message.messageId) || !gmailId(message.threadId) || (scan && !Array.isArray(message.labelIds))) continue;
    const labels = gmailLabels(message);
    if (["SPAM", "TRASH", "SENT", "DRAFT"].some((label) => labels.has(label))
      || (!scan && clutterCategories(labels).some((kind) => kind !== "updates"))) continue;
    const at = time(message.messageTimestamp, 0);
    if (!at || at > now || (!scan && at < now - GMAIL_HEADER_AGE) || at <= (latestSent.get(message.threadId) ?? 0)
      || at <= (threads.get(message.threadId)?.at ?? 0)) continue;
    const author = mailbox(message.sender);
    if (!author) continue;
    const from = { ...author, id: author.handle.toLowerCase() };
    const verdict = gmailMailKind(message, from, known.has(from.id));
    if (!verdict.home) continue;
    const id = `gmail:${message.messageId}`;
    threads.set(message.threadId, {
      id, thread: message.threadId, from, at, labels: [...labels], ...(known.has(from.id) ? { known: true as const } : {}), kind: verdict.kind, canReply: verdict.person && (scan
        ? (at > scan.cutoff || scan.olderRepliesVerified) && !gmailMachine(from) && !bulkHeaders(gmailHeaders(message)) : canReply.has(id)),
      subject: line(message.subject, 200) ?? "(no subject)", text: line(own(message.messageText || message.preview?.body), 900) ?? "",
      ...(message.messageText ? { body: mailBody(message.messageText) } : {}),
    });
  }
  return [...threads.values()].sort((a, b) => b.at - a.at);
}

/** His Gmail threads whose latest message is his, a day to two weeks old, newest first: who owes him a reply. One that plainly answers or thanks them is owed none. */
function unanswered(messages: Record<string, any>[], now: number): Kept[] {
  const last = new Map<string, Record<string, any>>();
  for (const message of messages) {
    const thread = String(message.threadId ?? "");
    const held = last.get(thread);
    if (thread && (!held || time(message.messageTimestamp, 0) > time(held.messageTimestamp, 0))) last.set(thread, message);
  }
  return [...last.values()].flatMap((message): Kept[] => {
    const at = time(message.messageTimestamp, 0);
    const to = recipient(message.to);
    const text = String(message.preview?.body ?? message.messageText ?? "").trim();
    const answering = messages.some((other) => String(other.threadId) === String(message.threadId) && !labelled(other, "SENT") && time(other.messageTimestamp, 0) < at);
    if (!labelled(message, "SENT") || !to || now - at < DAY || now - at > 14 * DAY || gmailMachine(to) || mailSettled(message.messageText ? own(message.messageText) : text, answering)
      || to.handle.toLowerCase() === person(message.sender)?.handle?.toLowerCase()) return [];
    return [{
      id: `gmail:${message.messageId}`, app: "gmail", kind: "waiting", from: sender(to), title: line(message.subject, 200) ?? "(no subject)",
      snippet: line(text), at, sent_at: at, url: `https://mail.google.com/mail/u/0/#sent/${message.threadId}`,
      ref: { message: String(message.messageId), thread: String(message.threadId) },
    }];
  }).sort((a, b) => b.at - a.at).slice(0, WAITING_MAX);
}

/** A message's own words, without the quoted conversation under them. */
export const own = ownMail;

/** What kind of file a MIME type or a name says it is. */
export function fileKind(mime: unknown, name: unknown): FileRef["kind"] {
  const type = `${String(mime ?? "").toLowerCase()} ${String(name ?? "").toLowerCase()}`;
  if (/pdf/.test(type)) return "pdf";
  if (/presentation|powerpoint|keynote|\.pptx?\b|\.key\b/.test(type)) return "slides";
  if (/spreadsheet|excel|csv|\.xlsx?\b|\.numbers\b/.test(type)) return "sheet";
  if (/^image\//.test(type) || /\.(png|jpe?g|gif|heic|webp)\b/.test(type)) return "image";
  if (/document|msword|^text\/|\.docx?\b|\.pages\b|\.txt\b|\.md\b/.test(type)) return "doc";
  return "file";
}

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

/** The rules: for each app, the one read that finds what's waiting on the person, and how a "done" is told to the app. */
export const SOURCES: Record<string, {
  kinds: readonly FeedItem["kind"][];
  read(run: MailSource["run"], now: number, cache: (key: string, find: () => Promise<string>) => Promise<string>, timeZone: string, deadline?: AbortSignal): Promise<AppRead>;
  done?(run: Execute, item: Kept): Promise<unknown>;
  /** Sends `text` as the person's reply in the item's own thread, to whoever wrote it, and says whether the app showed it landed. */
  reply?(run: Execute, item: Kept, text: string): Promise<Proof>;
  /** Whether `text` is already in the item's thread as the person's own message since `since`: its proof, or undefined; throws when it can't tell. */
  sent?(run: Execute, item: Kept, text: string, since: number, receipt?: { page?: Raw }): Promise<Proof | undefined>;
  /** The item's conversation, the files in it and earlier threads with the same person, for feed.detail. */
  detail?(run: Execute, item: Kept, cache: (key: string, find: () => Promise<string>) => Promise<string>): Promise<Detail & { /** The unsent drafts in the conversation. */ drafts?: UnsentDraft[] }>;
}> = {
  outlook: {
    kinds: ["reply", "waiting"],
    read: (run, now, _cache, _timeZone, deadline) => readOutlookMail(run, now, { olderDays: MAIL_HISTORY_DAYS, deadline }),
    detail: outlookMailDetail,
  },
  gmail: {
    kinds: ["reply", "waiting", "promised"],
    async read(run, now, cache) {
      const [data, outbox] = await Promise.all([
        run("GMAIL_FETCH_EMAILS", { query: `${GMAIL_UNREAD} {category:primary category:updates}`, max_results: 30, include_payload: false, verbose: false }),
        run("GMAIL_FETCH_EMAILS", { query: WAITING_QUERY, max_results: 50, include_payload: false, verbose: false }).catch((error) => {
          console.error(JSON.stringify({ event: "feed_waiting_failed", app: "gmail", ...feedFailure(error) }));
          return undefined;
        }),
      ]);
      const inbox = data as { messages?: unknown; resultSizeEstimate?: unknown; nextPageToken?: unknown; next_page_token?: unknown } | null;
      const sent = outbox as { messages?: unknown; resultSizeEstimate?: unknown } | null;
      if (!Array.isArray(inbox?.messages) && inbox?.resultSizeEstimate !== 0) throw new Error("Gmail didn't return an inbox list.");
      const recent = list(sent?.messages);
      const people = inbox?.nextPageToken || inbox?.next_page_token
        ? await run("GMAIL_FETCH_EMAILS", { query: `${GMAIL_UNREAD} category:primary`, max_results: 30, include_payload: false, verbose: false }).catch((error) => {
          console.error(JSON.stringify({ event: "feed_people_failed", app: "gmail", ...feedFailure(error) }));
          return undefined;
        }) as { messages?: unknown } | null | undefined : null;
      const unread = [...new Map([...list(inbox?.messages), ...list(people?.messages)].map((message) => [String(message.messageId), message])).values()];
      const { verified, incomplete: unsure } = await gmailReplies(run, now, cache, { messages: unread }, recent);
      const incomplete = unsure || people === undefined;
      const replied = new Set(verified.map((item) => item.ref?.thread));
      const items = [...verified, ...unanswered(recent, now).filter((item) => !replied.has(item.ref?.thread))];
      return { items, mail: incomingMail(unread, recent, verified, now), ...(incomplete || (!Array.isArray(sent?.messages) && sent?.resultSizeEstimate !== 0) ? { incomplete: true as const } : {}) };
    },
    done: (run, item) => run("GMAIL_ADD_LABEL_TO_EMAIL", { message_id: item.ref?.message, remove_label_ids: ["UNREAD"] }),
    async reply(run, item, text) {
      if (!item.ref?.thread || !item.from?.handle) throw new Error("That email can't be answered here.");
      const sent = await run("GMAIL_REPLY_TO_THREAD", { thread_id: item.ref.thread, recipient_email: item.from.handle, message_body: text, is_html: false, include_signature: false }) as any;
      const thread = String(sent?.threadId ?? item.ref.thread);
      return { verified: list([sent]).some((message) => Array.isArray(message.labelIds) && message.labelIds.includes("SENT")),
        ...(!item.gmailMulti ? { proof: { label: "Open in Gmail", url: `https://mail.google.com/mail/u/0/#all/${thread}` } } : {}) };
    },
    async sent(run, item, text, since, receipt) {
      if (!item.ref?.thread || !item.from?.handle) throw new Error("That email can't be answered here.");
      const data = await run("GMAIL_FETCH_MESSAGE_BY_THREAD_ID", { thread_id: item.ref.thread }) as any;
      if (!Array.isArray(data?.messages) || data.nextPageToken || data.next_page_token) throw new Error("Gmail didn't list the whole thread.");
      if (receipt) receipt.page = data;
      const messages = list(data.messages);
      if (messages.length !== data.messages.length || messages.some((one) => !Array.isArray(one.labelIds))) throw new Error("Gmail didn't identify the thread's messages.");
      const copies = messages.filter((one) => one.labelIds.includes("SENT") && (typeof one.messageText !== "string" || same(one.messageText, text)));
      const current = copies.filter((one) => {
        const at = time(one.messageTimestamp, 0);
        return !at || at >= since;
      });
      const matches = new Set<string>();
      for (const message of current.length ? current : copies) {
        const copy = await sentMessage(run, [message], { to: [item.from.handle], thread: item.ref.thread, text }, since, item.at, (one) => time(one.messageTimestamp, 0));
        if (copy) matches.add(messageId(copy)!);
      }
      if (matches.size > 1) throw new MultipleSent("Gmail showed more than one matching reply.");
      return matches.size ? { verified: true, ...(!item.gmailMulti ? { proof: { label: "Open in Gmail", url: `https://mail.google.com/mail/u/0/#all/${item.ref.thread}` } } : {}) } : undefined;
    },
    async detail(run, item) {
      const threadId = item.ref?.thread;
      if (!threadId) return {};
      const handle = item.from?.handle?.replace(/[^\w.+@-]/g, "");
      const [data, past] = await Promise.all([
        run("GMAIL_FETCH_MESSAGE_BY_THREAD_ID", { thread_id: threadId }) as Promise<any>,
        handle ? (run("GMAIL_FETCH_EMAILS", { query: `from:${handle} OR to:${handle}`, max_results: 10, include_payload: false, verbose: false }) as Promise<any>).catch((error) => {
          console.error(JSON.stringify({ event: "feed_history_failed", app: "gmail", error: error instanceof Error ? error.name : "error" }));
          return undefined;
        }) : undefined,
      ]);
      if (!Array.isArray(data?.messages)) throw new Error("Gmail didn't list the thread.");
      const url = item.gmailMulti ? undefined : `https://mail.google.com/mail/u/0/#all/${threadId}`;
      const [drafts, written] = [true, false].map((draft) => list(data.messages).filter((message) => labelled(message, "DRAFT") === draft));
      const messages = written.sort((a, b) => time(a.messageTimestamp, 0) - time(b.messageTimestamp, 0)).slice(-THREAD_MAX);
      const earlier = new Map<string, Related>();
      for (const message of list(past?.messages)) {
        const thread = String(message.threadId ?? "");
        if (!thread || thread === threadId || earlier.has(thread) || earlier.size >= HISTORY_MAX) continue;
        const at = time(message.messageTimestamp, 0);
        earlier.set(thread, { kind: "thread", app: "gmail", title: line(message.subject, 200) ?? "(no subject)", ...(at ? { at } : {}),
          ...(!item.gmailMulti ? { url: `https://mail.google.com/mail/u/0/#all/${thread}` } : {}) });
      }
      return {
        thread: messages.map((message) => mailMessage(message, url)),
        seen: written.map((message) => String(message.messageId ?? "")).filter(gmailId),
        files: messages.flatMap((message) => list(message.attachmentList).filter((file) => file.filename).map((file): FileRef => ({
          name: String(file.filename).slice(0, 200), kind: fileKind(file.mimeType, file.filename), app: "gmail", where: "Email attachment",
          ...(Number(file.size) > 0 ? { size: Number(file.size) } : {}), url,
        }))).slice(0, FILES_MAX),
        history: [...earlier.values()],
        drafts: draftChoices(drafts, item.from?.handle?.toLowerCase() ?? ""),
      };
    },
  },
  slack: {
    kinds: ["mention", "promised"],
    async read(run, now, cache) {
      const me = await cache("slack:me", async () => String((await run("SLACK_WHO_AM_I", {}) as any)?.data?.user_id ?? ""));
      if (!me) throw new Error("Slack didn't say who you are.");
      const data = await run("SLACK_SEARCH_MESSAGES", { query: `<@${me}>`, sort: "timestamp", sort_dir: "desc", count: 20 });
      if (!Array.isArray((data as any)?.messages?.matches)) throw new Error("Slack didn't return a message list.");
      return list((data as any)?.messages?.matches).filter((match) => match.user !== me && now - time(match.ts, 0) <= 3 * DAY).map((match) => {
        const thread = /[?&]thread_ts=([\d.]+)/.exec(String(match.permalink ?? ""))?.[1];
        return {
        id: `slack:${match.channel?.id}:${match.ts}`, app: "slack", kind: "mention",
        from: match.username || match.user ? { name: String(match.username || match.user), ...(match.user ? { id: String(match.user) } : {}) } : undefined,
        title: match.channel?.is_im ? "Direct message" : match.channel?.name ? `#${match.channel.name}` : "Slack",
        snippet: line(String(match.text ?? "").replace(/<@[A-Z0-9]+>/g, "@you")), at: time(match.ts, now), url: match.permalink,
        ref: { channel: String(match.channel?.id), ts: String(match.ts), ...(match.channel?.is_im ? { im: "1" } : {}), ...(thread ? { thread } : {}) },
        };
      });
    },
    async reply(run, item, text) {
      const channel = item.ref?.channel;
      if (!channel) throw new Error("That message can't be answered here.");
      const thread = item.ref?.thread ?? (item.ref?.im ? undefined : item.ref?.ts);
      const sent = await run("SLACK_SEND_MESSAGE", { channel, markdown_text: text, ...(thread ? { thread_ts: thread } : {}) }) as any;
      const ts = typeof sent?.ts === "string" ? sent.ts : undefined;
      const origin = /^https:\/\/[^/]+\.slack\.com/.exec(String(item.url ?? ""))?.[0];
      return { verified: Boolean(ts), ...(ts && origin ? { proof: { label: "Open in Slack",
        url: `${origin}/archives/${channel}/p${ts.replace(".", "")}${thread ? `?thread_ts=${thread}&cid=${channel}` : ""}` } } : {}) };
    },
    async sent(run, item, text, since) {
      const channel = item.ref?.channel;
      if (!channel) throw new Error("That message has no channel.");
      const thread = item.ref?.thread ?? (item.ref?.im ? undefined : item.ref?.ts);
      const me = String((await run("SLACK_WHO_AM_I", {}) as any)?.data?.user_id ?? "");
      if (!me) throw new Error("Slack didn't say who you are.");
      const oldest = ((since - SENT_SLACK_MS) / 1000).toFixed(6);
      const data = await run(thread ? "SLACK_FETCH_MESSAGE_THREAD_FROM_A_CONVERSATION" : "SLACK_FETCH_CONVERSATION_HISTORY",
        { channel, ...(thread ? { ts: thread } : {}), oldest, limit: 100 }) as any;
      if (!Array.isArray(data?.messages)) throw new Error("Slack didn't list the conversation.");
      const match = list(data.messages).find((message) => message.user === me && time(message.ts, 0) >= since - SENT_SLACK_MS && same(message.text, text));
      if (!match) return undefined;
      const origin = /^https:\/\/[^/]+\.slack\.com/.exec(String(item.url ?? ""))?.[0];
      const ts = String(match.ts);
      return { verified: true, ...(origin ? { proof: { label: "Open in Slack",
        url: `${origin}/archives/${channel}/p${ts.replace(".", "")}${thread ? `?thread_ts=${thread}&cid=${channel}` : ""}` } } : {}) };
    },
    async detail(run, item, cache) {
      const channel = item.ref?.channel;
      if (!channel || !item.ref?.ts) return {};
      const me = await cache("slack:me", async () => String((await run("SLACK_WHO_AM_I", {}) as any)?.data?.user_id ?? ""));
      const thread = item.ref.thread ?? (item.ref.im ? undefined : item.ref.ts);
      const data = await run(thread ? "SLACK_FETCH_MESSAGE_THREAD_FROM_A_CONVERSATION" : "SLACK_FETCH_CONVERSATION_HISTORY",
        thread ? { channel, ts: thread, limit: THREAD_MAX } : { channel, latest: item.ref.ts, inclusive: true, limit: THREAD_MAX }) as any;
      if (!Array.isArray(data?.messages)) throw new Error("Slack didn't list the conversation.");
      const messages = list(data.messages).sort((a, b) => time(a.ts, 0) - time(b.ts, 0)).slice(-THREAD_MAX);
      return {
        thread: messages.map((message): Message => {
          const user = message.user ? String(message.user) : undefined;
          const name = message.user_profile?.real_name || message.user_profile?.display_name || (user && user === item.from?.id ? item.from.name : undefined)
            || (user && user === me ? "You" : message.username) || "Someone";
          return { from: { name: String(name), ...(user && user === me ? { you: true } : {}) }, at: time(message.ts, 0),
            text: String(message.text ?? "").replace(/<@([A-Z0-9]+)>/g, (_, id) => (id === me ? "@you" : "@someone")).slice(0, 2000), app: "slack", where: item.title, ...(item.url ? { url: item.url } : {}) };
        }),
        files: messages.flatMap((message) => list(message.files).filter((file) => file.name || file.title).map((file): FileRef => ({
          name: String(file.name || file.title).slice(0, 200), kind: fileKind(file.mimetype, file.name), app: "slack", where: item.title,
          ...(Number(file.size) > 0 ? { size: Number(file.size) } : {}), ...(file.permalink ? { url: String(file.permalink) } : {}),
        }))).slice(0, FILES_MAX),
      };
    },
  },
  github: {
    kinds: ["review"],
    async read(run, now) {
      const data = await run("GITHUB_SEARCH_ISSUES_AND_PULL_REQUESTS", { q: "is:open is:pr review-requested:@me archived:false", sort: "updated", order: "desc", per_page: 20, response_detail: "full" });
      if (!Array.isArray((data as any)?.items)) throw new Error("GitHub didn't return a review list.");
      return list((data as any)?.items).map((pull) => ({
        id: `github:${pull.id}`, app: "github", kind: "review", from: pull.user?.login ? { name: String(pull.user.login), handle: String(pull.user.login), id: String(pull.user.login) } : undefined,
        title: line(pull.title, 200) ?? `#${pull.number}`, snippet: line(String(pull.repository_url ?? "").split("/repos/")[1]),
        at: time(pull.updated_at, now), url: pull.html_url,
      }));
    },
  },
  linear: {
    kinds: ["assigned", "due"],
    async read(run, now, cache, timeZone) {
      const me = await cache("linear:me", async () => String((await run("LINEAR_GET_CURRENT_USER", {}) as any)?.user?.id ?? ""));
      if (!me) throw new Error("Linear didn't say who you are.");
      const data = await run("LINEAR_LIST_LINEAR_ISSUES", { assignee_id: me, first: 50 });
      if (!Array.isArray((data as any)?.issues)) throw new Error("Linear didn't return an issue list.");
      return list((data as any)?.issues).filter((issue) => !issue.completedAt && !issue.canceledAt).flatMap((issue): Kept[] => {
        const due = issue.dueDate ? endOfDay(String(issue.dueDate), timeZone) : NaN;
        const kind = Number.isFinite(due) && due - now <= 2 * DAY ? "due" : now - time(issue.createdAt, 0) <= 2 * DAY ? "assigned" : undefined;
        if (!kind) return [];
        return [{
          id: `linear:${issue.identifier ?? issue.id}`, app: "linear", kind, title: [issue.identifier, line(issue.title, 200)].filter(Boolean).join(" "),
          snippet: line(issue.state?.name), at: time(issue.createdAt, now), ...(Number.isFinite(due) ? { due_at: due } : {}), url: issue.url,
        }];
      });
    },
  },
  googlecalendar: {
    kinds: ["invite"],
    async read(run, now) {
      const data = await run("GOOGLECALENDAR_EVENTS_LIST", {
        calendarId: "primary", timeMin: new Date(now).toISOString(), timeMax: new Date(now + 14 * DAY).toISOString(), singleEvents: true, maxResults: 50,
      });
      const page = googleCalendarPage(data);
      const events = page.rows.filter((event) => event.status !== "cancelled");
      const answer = (event: any) => list(event.attendees).find((attendee) => attendee.self)?.responseStatus;
      const span = (event: any) => [time(event.start?.dateTime, NaN), time(event.end?.dateTime, NaN)];
      const mine = events.filter((event) => event.organizer?.self || answer(event) === "accepted" || answer(event) === "tentative" || !list(event.attendees).length);
      const items = events.filter((event) => !event.organizer?.self && answer(event) === "needsAction").map((event): Kept => {
        const [start, end] = span(event);
        const clash = mine.find((other) => { const [from, to] = span(other); return from < end && to > start; });
        return {
          id: `googlecalendar:${event.id}`, app: "googlecalendar", kind: "invite",
          from: event.organizer ? sender({ name: String(event.organizer.displayName || event.organizer.email), handle: event.organizer.email }) : undefined,
          title: line(event.summary, 200) ?? "(no title)", at: time(event.created, now), due_at: time(event.start?.dateTime ?? event.start?.date, now),
          ...(Number.isFinite(time(event.end?.dateTime ?? event.end?.date, NaN)) ? { end_at: time(event.end?.dateTime ?? event.end?.date, NaN) } : {}),
          ...(event.start?.date && !event.start?.dateTime ? { all_day: true } : {}),
          ...(event.recurringEventId ? { series: String(event.recurringEventId) } : {}),
          url: event.htmlLink, ref: { event: String(event.id), calendar: "primary" }, ...(clash ? { clash: line(clash.summary, 80) ?? "(no title)" } : {}),
        };
      });
      return page.malformed || page.cursor ? { items, incomplete: true } : items;
    },
  },
};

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
        const maybeSent = unsure.has(item.id) || (old && (unsure.get(old) ?? -Infinity) > now - UNSURE_AGE);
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
    if (mailbox && item.ref?.thread) this.saved.seen(mailbox, item.ref.thread, this.saved.notMade(drafts), now);
    const result = { ...base(), ...found };
    const draft = drafts?.[0];
    if (result.saved_reply && draft?.plain && this.savedFor(item)?.revision === draft.id) result.saved_reply.alternative = draft.text;
    return result;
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
      if (account.allowed?.() === false) return true;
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
  async inviteEvent(run: Execute, item: Kept): Promise<Record<string, any> | undefined> {
    const start = item.due_at!, until = Math.max(item.end_at ?? start, start) + MINUTE;
    const page = googleCalendarPage(await run("GOOGLECALENDAR_EVENTS_LIST", {
      calendarId: "primary", timeMin: new Date(start - MINUTE).toISOString(), timeMax: new Date(until).toISOString(), singleEvents: true, maxResults: 50,
    }));
    return page.rows.find((event) => String(event.id) === item.ref?.event);
  }

  /** A reply to `id` whose send timed out, so it may have posted: kept until readback settles it, with a seven-day warning for a migrated id. */
  unsure(id: string, text: string, at: number, disputed = false, approvals?: string[]): void {
    this.sql.exec("DELETE FROM feed_unsure WHERE at < ? AND item NOT IN (SELECT tried FROM feed_saved WHERE tried IS NOT NULL)", this.now() - UNSURE_AGE);
    this.sql.exec("INSERT OR REPLACE INTO feed_unsure (item, at, text, disputed, approvals) VALUES (?, ?, ?, ?, ?)", id, at, text, disputed ? 1 : null, approvals?.join(",") ?? null);
  }

  /** The reply that may have posted to `id`, and when it was sent. */
  unsent(id: string): { at: number; text: string; disputed?: true; approvals?: string[] } | undefined {
    const row = this.sql.exec("SELECT at, text, disputed, approvals FROM feed_unsure WHERE item = ?", id).toArray()[0];
    return row ? { at: Number(row.at), text: String(row.text), ...(typeof row.approvals === "string" && { approvals: row.approvals.split(",") }), ...(row.disputed === 1 && { disputed: true as const }) } : undefined;
  }

  legacyUnsent(id: string): boolean {
    const old = legacyGmailId(id);
    return !!old && (this.unsent(old)?.at ?? -Infinity) > this.now() - UNSURE_AGE;
  }

  /** It's settled: readback says whether the reply posted. */
  sure(id: string): void {
    this.sql.exec("DELETE FROM feed_unsure WHERE item = ?", id);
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
    if (mailbox && item.ref?.thread) this.saved.seen(mailbox, item.ref.thread, this.saved.notMade(drafts), this.now());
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
  let url = "";
  try {
    const parsed = new URL(String(item.url ?? ""));
    if (parsed.protocol === "https:") url = parsed.href.slice(0, 300);
  } catch {}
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
