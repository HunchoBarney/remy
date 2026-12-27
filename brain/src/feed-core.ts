import { ComposioError } from "./apps.ts";
import { humanMailSender, type IncomingMail, ownMail } from "./mail-source.ts";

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
  saved_reply?: { version: number; thread: string; gmail?: string; unconfirmed?: true; /** The message in Mail it was saved from. */ key?: string };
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

/** A feed item as the home keeps it: with the native ids an action needs, which never go to the node. */
export interface Kept extends FeedItem { ref?: Record<string, string>; gmailAccount?: string; gmailMulti?: true; outlookAccount?: string; outlookMulti?: true }

export type AppRead = Kept[] | { items: Kept[]; incomplete?: true; capped?: true; failed?: true; checked_at?: number; good_at?: number; recentOnly?: true; mail?: IncomingMail[]; mailSent?: Record<string, number>; mailAnswered?: Record<string, number>; scanned?: number; since?: number };

/** Runs one Composio tool for the home and returns its data. */
export type Execute = (tool: string, args: Record<string, unknown>) => Promise<unknown>;

export const MINUTE = 60 * 1000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
/**
 * How long one app's feed is reused before Composio is asked again. Each refresh is one billed tool call per
 * connected feed app ($0.0003 each); an hour keeps a typical user, about 10 opens a day across 4 apps, near
 * 1,200 calls or $0.36 a month (about 1,800 or $0.54 when Gmail and Slack also read his own messages for promises),
 * and caps an all-day user at 16 refreshes a day.
 */
export const FEED_CACHE_MS = 60 * 60 * 1000;

export const googleEventId = (scope: string, event: string, calendar?: string) =>
  scope + (calendar === undefined ? "p:" : `c:${encodeURIComponent(calendar)}:`) + event;

export const time = (value: unknown, fallback: number) => {
  if (typeof value === "number") return value < 1e12 ? value * 1000 : value;
  const text = String(value ?? "");
  const parsed = /^\d+(\.\d+)?$/.test(text) ? Number(text) * (Number(text) < 1e12 ? 1000 : 1) : Date.parse(text);
  return Number.isFinite(parsed) ? parsed : fallback;
};
export const line = (text: unknown, max = 140) => String(text ?? "").replace(/\s+/g, " ").trim().slice(0, max) || undefined;
export const list = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.filter((item) => item && typeof item === "object") : []);

export const slackUser = (value: unknown) => String((value as { data?: { user_id?: unknown } } | null)?.data?.user_id ?? "");
export type SlackMatch = Record<string, unknown> & {
  channel?: { id?: string; name?: unknown; is_im?: unknown };
  permalink?: string;
};
export type SlackSearch = { messages?: { matches?: unknown } } | null;

type GoogleTime = { date?: unknown; dateTime?: string | null; timeZone?: unknown };
export type GoogleEvent = Record<string, unknown> & {
  start?: GoogleTime;
  end?: GoogleTime;
  originalStartTime?: GoogleTime;
  recurrence?: unknown[];
  organizer?: { self?: unknown; email?: string; displayName?: unknown };
  conferenceData?: { entryPoints?: unknown };
  htmlLink?: unknown;
  attendees?: unknown;
};

export function googleCalendarEvents(value: unknown): (GoogleEvent & { htmlLink?: string })[] {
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

/** Whether an app's copy of a message says what the person sent: the same words, ignoring spacing and formatting marks. */
export function same(copy: unknown, text: string): boolean {
  const plain = (value: string) => value.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/[*_~`<>]/g, "").replace(/\s+/g, " ").trim().toLowerCase();
  const wanted = plain(text);
  return typeof copy === "string" && wanted.length > 0 && plain(copy).includes(wanted.slice(0, 300));
}

/** What an app showed after Remy acted: whether the change landed, and a link to the exact result. */
export interface Proof { verified: boolean; proof?: { label: string; url: string } }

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

export function mailbox(value: unknown): { name: string; handle: string } | undefined {
  const parsed = person(value);
  const handle = parsed?.handle ?? (/^[^\s@<>]+@[^\s@<>]+$/.test(parsed?.name ?? "") ? parsed?.name : undefined);
  return parsed && handle ? { name: parsed.handle ? parsed.name : handle, handle } : undefined;
}

/** A message's own words, without the quoted conversation under them. */
export const own = ownMail;
