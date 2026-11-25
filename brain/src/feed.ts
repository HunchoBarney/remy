import type { Sql } from "./memory.ts";

/** One thing in the person's connected apps that is waiting on them. */
export interface FeedItem {
  /** "<app>:<native id>". */
  id: string;
  app: string;
  kind: "reply" | "mention" | "review" | "assigned" | "due" | "invite";
  from?: { name: string; handle?: string };
  title: string;
  snippet?: string;
  at: number;
  due_at?: number;
  url?: string;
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

/** The rules: for each app, the one read that finds what's waiting on the person, and how a "done" is told to the app. */
export const SOURCES: Record<string, {
  read(run: Execute, now: number, cache: (key: string, find: () => Promise<string>) => Promise<string>, timeZone: string): Promise<Kept[]>;
  done?(run: Execute, item: Kept): Promise<unknown>;
}> = {
  gmail: {
    async read(run, now) {
      const data = await run("GMAIL_FETCH_EMAILS", { query: "in:inbox category:primary is:unread newer_than:3d -from:me", max_results: 20, include_payload: false, verbose: false });
      return list((data as any)?.messages).map((message) => ({
        id: `gmail:${message.messageId}`, app: "gmail", kind: "reply", from: person(message.sender),
        title: line(message.subject, 200) ?? "(no subject)", snippet: line(message.preview?.body ?? message.messageText),
        at: time(message.messageTimestamp, now), url: `https://mail.google.com/mail/u/0/#inbox/${message.threadId}`,
        ref: { message: String(message.messageId), thread: String(message.threadId) },
      }));
    },
    done: (run, item) => run("GMAIL_ADD_LABEL_TO_EMAIL", { message_id: item.ref?.message, remove_label_ids: ["UNREAD"] }),
  },
  slack: {
    async read(run, now, cache) {
      const me = await cache("slack:me", async () => String((await run("SLACK_WHO_AM_I", {}) as any)?.data?.user_id ?? ""));
      if (!me) return [];
      const data = await run("SLACK_SEARCH_MESSAGES", { query: `<@${me}>`, sort: "timestamp", sort_dir: "desc", count: 20 });
      return list((data as any)?.messages?.matches).filter((match) => match.user !== me && now - time(match.ts, 0) <= 3 * DAY).map((match) => ({
        id: `slack:${match.channel?.id}:${match.ts}`, app: "slack", kind: "mention",
        from: match.username || match.user ? { name: String(match.username || match.user), handle: match.user ? String(match.user) : undefined } : undefined,
        title: match.channel?.is_im ? "Direct message" : match.channel?.name ? `#${match.channel.name}` : "Slack",
        snippet: line(String(match.text ?? "").replace(/<@[A-Z0-9]+>/g, "@you")), at: time(match.ts, now), url: match.permalink,
        ref: { channel: String(match.channel?.id), ts: String(match.ts) },
      }));
    },
  },
  github: {
    async read(run, now) {
      const data = await run("GITHUB_SEARCH_ISSUES_AND_PULL_REQUESTS", { q: "is:open is:pr review-requested:@me archived:false", sort: "updated", order: "desc", per_page: 20, response_detail: "full" });
      return list((data as any)?.items).map((pull) => ({
        id: `github:${pull.id}`, app: "github", kind: "review", from: pull.user?.login ? { name: String(pull.user.login), handle: String(pull.user.login) } : undefined,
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
        from: event.organizer ? { name: String(event.organizer.displayName || event.organizer.email), handle: event.organizer.email } : undefined,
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
  }

  /** Reads still running, so a refresh joins one instead of paying for another. */
  private readonly reading = new Map<string, Promise<Kept[]>>();

  /** The feed across `apps` (the connected ones), newest first, within FEED_WAIT_MS; apps still reading are in `partial`. */
  async get(apps: string[], run: Execute, kinds?: string[], timeZone = "UTC"): Promise<{ items: FeedItem[]; partial: string[] }> {
    const now = this.now();
    const fed = apps.filter((app) => SOURCES[app]);
    const results = await Promise.all(fed.map((app) => this.read(app, run, now, timeZone)));
    const hidden = new Map(this.sql.exec("SELECT id, until FROM feed_hidden").toArray().map((row) => [String(row.id), Number(row.until)]));
    const items = results.flatMap((result) => result ?? []).filter((item) => !((hidden.get(item.id) ?? 0) > now) && (!kinds?.length || kinds.includes(item.kind)))
      .sort((a, b) => b.at - a.at).map(({ ref, ...item }) => item);
    return { items, partial: fed.filter((_, i) => !results[i]) };
  }

  /** One app's items from the cache, or a fresh read; undefined if the read is still running at FEED_WAIT_MS. */
  private async read(app: string, run: Execute, now: number, timeZone: string): Promise<Kept[] | undefined> {
    const cached = this.sql.exec("SELECT at, value FROM feed_cache WHERE key = ?", `items:${app}`).toArray()[0];
    if (cached && now - Number(cached.at) < FEED_CACHE_MS) return JSON.parse(String(cached.value));
    const running = this.reading.get(app);
    if (running) return Promise.race([running, new Promise<undefined>((resolve) => setTimeout(resolve, this.wait))]);
    const reading = SOURCES[app].read(run, now, (key, find) => this.remembered(key, find), timeZone).then((items) => {
      this.sql.exec("INSERT OR REPLACE INTO feed_cache (key, at, value) VALUES (?, ?, ?)", `items:${app}`, now, JSON.stringify(items));
      console.log(JSON.stringify({ event: "feed_read", app, items: items.length, no_snippet: items.filter((item) => !item.snippet).length,
        direct: items.filter((item) => item.title === "Direct message").length }));
      return items;
    }, (error) => {
      console.error(JSON.stringify({ event: "feed_failed", app, error: error instanceof Error ? error.name : "error" }));
      return [] as Kept[];
    }).finally(() => this.reading.delete(app));
    this.reading.set(app, reading);
    this.defer(reading);
    return Promise.race([reading, new Promise<undefined>((resolve) => setTimeout(resolve, this.wait))]);
  }

  private async remembered(key: string, find: () => Promise<string>): Promise<string> {
    const row = this.sql.exec("SELECT value FROM feed_cache WHERE key = ?", key).toArray()[0];
    if (row) return String(row.value);
    const value = await find();
    if (value) this.sql.exec("INSERT OR REPLACE INTO feed_cache (key, at, value) VALUES (?, ?, ?)", key, this.now(), value);
    return value;
  }

  /** The kept item behind `id`, with its native ids. */
  item(id: string): Kept | undefined {
    const app = id.split(":")[0];
    const cached = this.sql.exec("SELECT value FROM feed_cache WHERE key = ?", `items:${app}`).toArray()[0];
    return cached ? (JSON.parse(String(cached.value)) as Kept[]).find((item) => item.id === id) : undefined;
  }

  /** Hides `id` until `until`, or for good. */
  hide(id: string, until = Number.MAX_SAFE_INTEGER): void {
    this.sql.exec("DELETE FROM feed_hidden WHERE until <= ?", this.now());
    this.sql.exec("INSERT OR REPLACE INTO feed_hidden (id, until) VALUES (?, ?)", id, until);
  }

  /** Forgets every cached read, for when an app is connected or disconnected. */
  invalidate(app?: string): void {
    if (app) this.sql.exec("DELETE FROM feed_cache WHERE key = ? OR key LIKE ?", `items:${app}`, `${app}:%`);
    else this.sql.exec("DELETE FROM feed_cache");
  }
}
