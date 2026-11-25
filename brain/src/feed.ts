import type { Sql } from "./memory.ts";

/** One thing in the person's connected apps that is waiting on them. */
export interface FeedItem {
  /** "<app>:<native id>". */
  id: string;
  app: string;
  kind: "reply" | "mention" | "review" | "assigned" | "due" | "invite";
  /** `id` is the sender's stable key, which a mute keys on: an email address, a Slack user id or a GitHub login. */
  from?: { name: string; handle?: string; id?: string };
  title: string;
  snippet?: string;
  at: number;
  due_at?: number;
  url?: string;
  /** One factual line on why it's here, from the rule that found it. */
  why?: string;
  /** Remy's suggested reply, once the window asked for one with feed.draft. */
  draft?: string;
  /** A send to it timed out and Remy couldn't yet tell whether it posted; a Send checks the thread first. */
  maybe_sent?: boolean;
}

/** A feed item as the home keeps it: with the native ids an action needs, which never go to the node. */
export interface Kept extends FeedItem { ref?: Record<string, string> }

/** Runs one Composio tool for the home and returns its data. */
export type Execute = (tool: string, args: Record<string, unknown>) => Promise<unknown>;

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
/**
 * How long one app's feed is reused before Composio is asked again. Each refresh is one billed tool call per
 * connected feed app ($0.0003 each); an hour keeps a typical user, about 10 opens a day across 4 apps, near
 * 1,200 calls or $0.36 a month, and caps an all-day user at 16 refreshes a day.
 */
export const FEED_CACHE_MS = 60 * 60 * 1000;
/** The window waits this long for its feed; slower apps come later and are named in `partial`. */
export const FEED_WAIT_MS = 2000;

const time = (value: unknown, fallback: number) => {
  if (typeof value === "number") return value < 1e12 ? value * 1000 : value;
  const text = String(value ?? "");
  const parsed = /^\d+(\.\d+)?$/.test(text) ? Number(text) * (Number(text) < 1e12 ? 1000 : 1) : Date.parse(text);
  return Number.isFinite(parsed) ? parsed : fallback;
};
const line = (text: unknown, max = 140) => String(text ?? "").replace(/\s+/g, " ").trim().slice(0, max) || undefined;
const list = (value: unknown): Record<string, any>[] => (Array.isArray(value) ? value.filter((item) => item && typeof item === "object") : []);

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

/** How far before a send its copy in the thread may be stamped, for clocks that disagree. */
const SENT_SLACK_MS = 2 * 60 * 1000;

/** Whether an app's copy of a message says what the person sent: the same words, ignoring spacing and formatting marks. */
export function same(copy: unknown, text: string): boolean {
  const plain = (value: string) => value.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/[*_~`<>]/g, "").replace(/\s+/g, " ").trim().toLowerCase();
  const wanted = plain(text);
  return typeof copy === "string" && wanted.length > 0 && plain(copy).includes(wanted.slice(0, 300));
}

/** What an app showed after Remy acted: whether the change landed, and a link to the exact result. */
export interface Proof { verified: boolean; proof?: { label: string; url: string } }

/** A sender keyed by their address when there is one. */
const sender = (from?: { name: string; handle?: string }) => (from?.handle ? { ...from, id: from.handle.toLowerCase() } : from);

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
    case "invite": return item.due_at === undefined ? "Invite not answered" : `Invite for ${clock(item.due_at)}, not answered`;
  }
}

/** The rules: for each app, the one read that finds what's waiting on the person, and how a "done" is told to the app. */
export const SOURCES: Record<string, {
  read(run: Execute, now: number, cache: (key: string, find: () => Promise<string>) => Promise<string>, timeZone: string): Promise<Kept[]>;
  done?(run: Execute, item: Kept): Promise<unknown>;
  /** Sends `text` as the person's reply in the item's own thread, to whoever wrote it, and says whether the app showed it landed. */
  reply?(run: Execute, item: Kept, text: string): Promise<Proof>;
  /** Whether `text` is already in the item's thread as the person's own message since `since`: its proof, or undefined; throws when it can't tell. */
  sent?(run: Execute, item: Kept, text: string, since: number): Promise<Proof | undefined>;
}> = {
  gmail: {
    async read(run, now) {
      const data = await run("GMAIL_FETCH_EMAILS", { query: "in:inbox category:primary is:unread newer_than:3d -from:me", max_results: 20, include_payload: false, verbose: false });
      return list((data as any)?.messages).map((message) => ({
        id: `gmail:${message.messageId}`, app: "gmail", kind: "reply", from: sender(person(message.sender)),
        title: line(message.subject, 200) ?? "(no subject)", snippet: line(message.preview?.body ?? message.messageText),
        at: time(message.messageTimestamp, now), url: `https://mail.google.com/mail/u/0/#inbox/${message.threadId}`,
        ref: { message: String(message.messageId), thread: String(message.threadId) },
      }));
    },
    done: (run, item) => run("GMAIL_ADD_LABEL_TO_EMAIL", { message_id: item.ref?.message, remove_label_ids: ["UNREAD"] }),
    async reply(run, item, text) {
      if (!item.ref?.thread || !item.from?.handle) throw new Error("That email can't be answered here.");
      const sent = await run("GMAIL_REPLY_TO_THREAD", { thread_id: item.ref.thread, recipient_email: item.from.handle, message_body: text, is_html: false, include_signature: false }) as any;
      const thread = String(sent?.threadId ?? item.ref.thread);
      return { verified: list([sent]).some((message) => Array.isArray(message.labelIds) && message.labelIds.includes("SENT")),
        proof: { label: "Open in Gmail", url: `https://mail.google.com/mail/u/0/#all/${thread}` } };
    },
    async sent(run, item, text, since) {
      if (!item.ref?.thread) throw new Error("That email has no thread.");
      const data = await run("GMAIL_FETCH_MESSAGE_BY_THREAD_ID", { thread_id: item.ref.thread }) as any;
      if (!Array.isArray(data?.messages)) throw new Error("Gmail didn't list the thread.");
      const found = list(data.messages).some((message) => Array.isArray(message.labelIds) && message.labelIds.includes("SENT")
        && time(message.messageTimestamp, 0) >= since - SENT_SLACK_MS && same(message.messageText ?? message.preview?.body, text));
      return found ? { verified: true, proof: { label: "Open in Gmail", url: `https://mail.google.com/mail/u/0/#all/${item.ref.thread}` } } : undefined;
    },
  },
  slack: {
    async read(run, now, cache) {
      const me = await cache("slack:me", async () => String((await run("SLACK_WHO_AM_I", {}) as any)?.data?.user_id ?? ""));
      if (!me) return [];
      const data = await run("SLACK_SEARCH_MESSAGES", { query: `<@${me}>`, sort: "timestamp", sort_dir: "desc", count: 20 });
      return list((data as any)?.messages?.matches).filter((match) => match.user !== me && now - time(match.ts, 0) <= 3 * DAY).map((match) => {
        const thread = /[?&]thread_ts=([\d.]+)/.exec(String(match.permalink ?? ""))?.[1];
        return {
        id: `slack:${match.channel?.id}:${match.ts}`, app: "slack", kind: "mention",
        from: match.username || match.user ? { name: String(match.username || match.user), ...(match.user ? { handle: String(match.user), id: String(match.user) } : {}) } : undefined,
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
  },
  github: {
    async read(run, now) {
      const data = await run("GITHUB_SEARCH_ISSUES_AND_PULL_REQUESTS", { q: "is:open is:pr review-requested:@me archived:false", sort: "updated", order: "desc", per_page: 20, response_detail: "full" });
      return list((data as any)?.items).map((pull) => ({
        id: `github:${pull.id}`, app: "github", kind: "review", from: pull.user?.login ? { name: String(pull.user.login), handle: String(pull.user.login), id: String(pull.user.login) } : undefined,
        title: line(pull.title, 200) ?? `#${pull.number}`, snippet: line(String(pull.repository_url ?? "").split("/repos/")[1]),
        at: time(pull.updated_at, now), url: pull.html_url,
      }));
    },
  },
  linear: {
    async read(run, now, cache, timeZone) {
      const me = await cache("linear:me", async () => String((await run("LINEAR_GET_CURRENT_USER", {}) as any)?.user?.id ?? ""));
      if (!me) return [];
      const data = await run("LINEAR_LIST_LINEAR_ISSUES", { assignee_id: me, first: 50 });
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
    async read(run, now) {
      const data = await run("GOOGLECALENDAR_EVENTS_LIST", {
        calendarId: "primary", timeMin: new Date(now).toISOString(), timeMax: new Date(now + 14 * DAY).toISOString(), singleEvents: true, maxResults: 50,
      });
      return list((data as any)?.items).filter((event) => event.status !== "cancelled" && !event.organizer?.self
        && list(event.attendees).some((attendee) => attendee.self && attendee.responseStatus === "needsAction")).map((event) => ({
        id: `googlecalendar:${event.id}`, app: "googlecalendar", kind: "invite",
        from: event.organizer ? sender({ name: String(event.organizer.displayName || event.organizer.email), handle: event.organizer.email }) : undefined,
        title: line(event.summary, 200) ?? "(no title)", at: time(event.created, now), due_at: time(event.start?.dateTime ?? event.start?.date, now),
        url: event.htmlLink, ref: { event: String(event.id) },
      }));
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
    private readonly wait = FEED_WAIT_MS,
  ) {
    sql.exec("CREATE TABLE IF NOT EXISTS feed_cache (key TEXT PRIMARY KEY, at INTEGER NOT NULL, value TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS feed_hidden (id TEXT PRIMARY KEY, until INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS feed_muted (app TEXT NOT NULL, sender TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY (app, sender))");
    sql.exec("CREATE TABLE IF NOT EXISTS feed_drafts (item TEXT PRIMARY KEY, at INTEGER NOT NULL, draft TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS feed_unsure (item TEXT PRIMARY KEY, at INTEGER NOT NULL, text TEXT NOT NULL)");
  }

  /** Reads still running, so a refresh joins one instead of paying for another. */
  private readonly reading = new Map<string, Promise<Kept[]>>();
  /** Apps whose last read failed, so a proactive check doesn't take their empty read for "nothing waiting". */
  private readonly failed = new Set<string>();

  /**
   * The feed across `apps` (the connected ones), newest first, within FEED_WAIT_MS unless `patient`; apps still reading are in `partial`.
   */
  async get(apps: string[], run: Execute, kinds?: string[], timeZone = "UTC", patient = false): Promise<{ items: FeedItem[]; partial: string[] }> {
    const now = this.now();
    const fed = apps.filter((app) => SOURCES[app]);
    const results = await Promise.all(fed.map((app) => this.read(app, run, now, timeZone, patient)));
    const hidden = new Map(this.sql.exec("SELECT id, until FROM feed_hidden").toArray().map((row) => [String(row.id), Number(row.until)]));
    const muted = new Set(this.sql.exec("SELECT app, sender FROM feed_muted").toArray().map((row) => `${row.app}:${row.sender}`));
    const drafts = new Map(this.sql.exec("SELECT item, at, draft FROM feed_drafts").toArray().map((row) => [String(row.item), { at: Number(row.at), draft: String(row.draft) }]));
    const unsure = new Set(this.sql.exec("SELECT item FROM feed_unsure").toArray().map((row) => String(row.item)));
    const items = results.flatMap((result) => result ?? [])
      .filter((item) => !((hidden.get(item.id) ?? 0) > now) && !(item.from?.id && muted.has(`${item.app}:${item.from.id}`)) && (!kinds?.length || kinds.includes(item.kind)))
      .sort((a, b) => b.at - a.at).map(({ ref, ...item }): FeedItem => {
        const reason = why(item, now, timeZone);
        const draft = drafts.get(item.id);
        return { ...item, ...(reason ? { why: reason } : {}), ...(draft && draft.at === item.at ? { draft: draft.draft } : {}), ...(unsure.has(item.id) ? { maybe_sent: true } : {}) };
      });
    return { items, partial: fed.filter((_, i) => !results[i]) };
  }

  /** Whether `app`'s last read failed, so its empty list says nothing about what's waiting. */
  readFailed(app: string): boolean {
    return this.failed.has(app);
  }

  /** One app's items from the cache, or a fresh read; undefined if the read is still running at FEED_WAIT_MS. */
  private async read(app: string, run: Execute, now: number, timeZone: string, patient = false): Promise<Kept[] | undefined> {
    const cached = this.sql.exec("SELECT at, value FROM feed_cache WHERE key = ?", `items:${app}`).toArray()[0];
    if (cached && now - Number(cached.at) < FEED_CACHE_MS) return JSON.parse(String(cached.value));
    const running = this.reading.get(app);
    if (running) return patient ? running : Promise.race([running, new Promise<undefined>((resolve) => setTimeout(resolve, this.wait))]);
    const reading = SOURCES[app].read(run, now, (key, find) => this.remembered(key, find), timeZone).then((items) => {
      this.sql.exec("INSERT OR REPLACE INTO feed_cache (key, at, value) VALUES (?, ?, ?)", `items:${app}`, now, JSON.stringify(items));
      this.failed.delete(app);
      console.log(JSON.stringify({ event: "feed_read", app, items: items.length, no_snippet: items.filter((item) => !item.snippet).length,
        direct: items.filter((item) => item.title === "Direct message").length }));
      return items;
    }, (error) => {
      console.error(JSON.stringify({ event: "feed_failed", app, error: error instanceof Error ? error.name : "error" }));
      this.failed.add(app);
      return [] as Kept[];
    }).finally(() => this.reading.delete(app));
    this.reading.set(app, reading);
    this.defer(reading);
    if (patient) return reading;
    return Promise.race([reading, new Promise<undefined>((resolve) => setTimeout(resolve, this.wait))]);
  }

  private async remembered(key: string, find: () => Promise<string>): Promise<string> {
    const row = this.sql.exec("SELECT value FROM feed_cache WHERE key = ?", key).toArray()[0];
    if (row) return String(row.value);
    const value = await find();
    if (value) this.sql.exec("INSERT OR REPLACE INTO feed_cache (key, at, value) VALUES (?, ?, ?)", key, this.now(), value);
    return value;
  }

  /** The kept item behind `id`, with its native ids, unless it's hidden. */
  item(id: string): Kept | undefined {
    if (this.sql.exec("SELECT 1 FROM feed_hidden WHERE id = ? AND until > ?", id, this.now()).toArray().length) return undefined;
    const app = id.split(":")[0];
    const cached = this.sql.exec("SELECT value FROM feed_cache WHERE key = ?", `items:${app}`).toArray()[0];
    return cached ? (JSON.parse(String(cached.value)) as Kept[]).find((item) => item.id === id) : undefined;
  }

  /** Whether he marked `id` done or snoozed it. */
  hidden(id: string): boolean {
    return this.sql.exec("SELECT 1 FROM feed_hidden WHERE id = ? AND until > ?", id, this.now()).toArray().length > 0;
  }

  /** Hides `id` until `until`, or for good. */
  hide(id: string, until = Number.MAX_SAFE_INTEGER): void {
    this.sql.exec("DELETE FROM feed_hidden WHERE until <= ?", this.now());
    this.sql.exec("INSERT OR REPLACE INTO feed_hidden (id, until) VALUES (?, ?)", id, until);
    this.sql.exec("DELETE FROM feed_drafts WHERE item = ?", id);
    this.sql.exec("DELETE FROM feed_unsure WHERE item = ?", id);
  }

  /** A reply to `id` whose send timed out, so it may have posted: kept until the item is answered or hidden, at most 7 days. */
  unsure(id: string, text: string, at: number): void {
    this.sql.exec("DELETE FROM feed_unsure WHERE at < ?", this.now() - 7 * DAY);
    this.sql.exec("INSERT OR REPLACE INTO feed_unsure (item, at, text) VALUES (?, ?, ?)", id, at, text);
  }

  /** The reply that may have posted to `id`, and when it was sent. */
  unsent(id: string): { at: number; text: string } | undefined {
    const row = this.sql.exec("SELECT at, text FROM feed_unsure WHERE item = ?", id).toArray()[0];
    return row ? { at: Number(row.at), text: String(row.text) } : undefined;
  }

  /** It's settled: the reply is known not to have posted. */
  sure(id: string): void {
    this.sql.exec("DELETE FROM feed_unsure WHERE item = ?", id);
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

  /** The draft kept for `item` while the item is unchanged. */
  draft(item: Kept): string | undefined {
    const row = this.sql.exec("SELECT at, draft FROM feed_drafts WHERE item = ?", item.id).toArray()[0];
    return row && Number(row.at) === item.at ? String(row.draft) : undefined;
  }

  keepDraft(item: Kept, draft: string): void {
    this.sql.exec("DELETE FROM feed_drafts WHERE at < ?", this.now() - 7 * DAY);
    this.sql.exec("INSERT OR REPLACE INTO feed_drafts (item, at, draft) VALUES (?, ?, ?)", item.id, item.at, draft);
  }

  /** Forgets every cached read, for when an app is connected or disconnected. */
  invalidate(app?: string): void {
    if (app) this.sql.exec("DELETE FROM feed_cache WHERE key = ? OR key LIKE ?", `items:${app}`, `${app}:%`);
    else this.sql.exec("DELETE FROM feed_cache");
  }
}
