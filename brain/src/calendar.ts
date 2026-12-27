import { type AccountRoute, type ActivityItem, type AppAction, connectionKey, unknownOutcome } from "./apps.ts";
import type { ScanRead } from "./bulk.ts";
import { type Check, readPage } from "./calendar-behind.ts";
import { guestsOn, markOf, markYears } from "./calendar-marks.ts";
import { CalendarPrep } from "./calendar-prep.ts";
import { endOfDay, type Execute, FEED_CACHE_MS, type Kept, googleCalendarPage, googleEventId, type ReadCheck, ReadFailure, type Related, time } from "./feed.ts";
import type { Sql } from "./memory.ts";

/**
 * The Home window's calendar, brain side: Remy's own calendar in the home's
 * SQLite and the person's Google and Outlook calendars through Composio. The
 * Mac's own calendars (EventKit) stay on the node, which merges both halves.
 */

/** One calendar the window can show. `id` is "remy" or "<app>:<native id>" or an account-scoped Google Calendar id. */
export interface CalendarSource { id: string; name: string; source: string; account?: string; connection_key?: string; color: string; writable: boolean; shown: boolean }

/** One event; times are epoch ms, and an all-day event ends at the following midnight. `pin` is where its calendar puts the place. `prep` is the last email thread with its guests, for today's next few meetings. `answer` is there only on an invite he can answer in Remy, with the series it repeats in. */
export interface CalEvent {
  id: string; calendar: string; title: string; start: number; end: number; all_day?: boolean; place?: string; pin?: Pin; link?: string; notes?: string; guests?: boolean; repeats?: true;
  attendees?: Attendee[]; guest_list?: Attendee[]; prep?: Related[]; answer?: InviteAnswer;
}

export interface InviteAnswer { status: "yes" | "no" | "maybe" | "pending"; series?: string }

export interface Pin { lat: number; lon: number }

/** Someone invited to an event, with their answer. */
export interface Attendee { name: string; email?: string; status?: "yes" | "no" | "maybe" | "pending"; organizer?: boolean; you?: boolean }

/** One event a search found, with its calendar's name and color, since the window may not hold that account's calendars. */
export type FoundEvent = CalEvent & { calendar_name: string; color: string; connection_key: string };

export type { ActivityItem };

/** Words for the person when a calendar or task change can't be made; the window shows them as they are. */
export class Refusal extends Error {
  override name = "Refusal";
}

/** An invite that isn't what its row showed by now, so what Remy holds of it is old. */
export class InviteMoved extends Refusal {}

/** A change that needs the person's yes first: the question, the app's name, the action a yes runs, and its receipt. */
export interface Ask { prompt: string; app: string; kind?: "other"; action: AppAction; receipt: Omit<ActivityItem, "id" | "at"> }

/** How long a card's Undo can take back what its yes added. */
export const CARD_UNDO_MS = 24 * 60 * 60 * 1000;

/** What a card added, as it was made: Undo refuses once any of it has changed. */
export interface CardMadeItem { title: string; start?: number; end?: number; due?: number | null; place?: string | null; notes?: string | null; row?: string }

/** What a card's write answered, kept by its key so a retry after a lost reply gets the same answer instead of a second add. */
export interface CardReceipt { activity: string; existing?: true; verified: boolean; undo: boolean }

/**
 * How to take back what Remy made, by the receipt's id, and which receipts each run pushed, kept for a week.
 * Taking an undo removes it, so it runs at most once.
 */
export class Undos {
  constructor(private readonly sql: Sql, private readonly now: () => number = Date.now) {
    sql.exec("CREATE TABLE IF NOT EXISTS undo_actions (activity TEXT PRIMARY KEY, at INTEGER NOT NULL, action TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS run_changes (run TEXT NOT NULL, activity TEXT NOT NULL, app TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (run, activity))");
    sql.exec("CREATE TABLE IF NOT EXISTS card_undos (activity TEXT PRIMARY KEY, at INTEGER NOT NULL, made TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS card_receipts (key TEXT PRIMARY KEY, at INTEGER NOT NULL, receipt TEXT NOT NULL)");
  }

  /** The answer a card's write with this key already got, within the day; "pending" while that write hasn't answered or never did. */
  receipt(key: string): CardReceipt | "pending" | undefined {
    const row = this.sql.exec("SELECT receipt FROM card_receipts WHERE key = ? AND at >= ?", key, this.now() - CARD_UNDO_MS).toArray()[0];
    return !row ? undefined : row.receipt === "pending" ? "pending" : JSON.parse(String(row.receipt));
  }

  /** Claims a card write's key before anything is sent, so a repeat can't start a second add while the first is unanswered. */
  claim(key: string): void {
    this.sql.exec("DELETE FROM card_receipts WHERE at < ?", this.now() - CARD_UNDO_MS);
    this.sql.exec("INSERT OR REPLACE INTO card_receipts (key, at, receipt) VALUES (?, ?, 'pending')", key, this.now());
  }

  keepReceipt(key: string, receipt: CardReceipt): void {
    this.sql.exec("DELETE FROM card_receipts WHERE at < ?", this.now() - CARD_UNDO_MS);
    this.sql.exec("INSERT OR REPLACE INTO card_receipts (key, at, receipt) VALUES (?, ?, ?)", key, this.now(), JSON.stringify(receipt));
  }

  /** Something a card's yes added, as it was made, so only its own Undo can take it back, within the day and only while unchanged. */
  card(activity: string, made: CardMadeItem, at = this.now()): void {
    this.sql.exec("DELETE FROM card_undos WHERE at < ?", this.now() - CARD_UNDO_MS);
    this.sql.exec("INSERT OR REPLACE INTO card_undos (activity, at, made) VALUES (?, ?, ?)", activity, at, JSON.stringify(made));
  }

  /** A card's item and its undo, taken once; nothing for an activity no card made or one older than a day. */
  takeCard(activity: string): { at: number; made: CardMadeItem; action?: AppAction } | undefined {
    const row = this.sql.exec("SELECT at, made FROM card_undos WHERE activity = ? AND at >= ?", activity, this.now() - CARD_UNDO_MS).toArray()[0];
    this.sql.exec("DELETE FROM card_undos WHERE activity = ?", activity);
    if (!row) return undefined;
    return { at: Number(row.at), made: JSON.parse(String(row.made)), action: this.take(activity) };
  }

  keep(activity: string, action: AppAction): void {
    this.sql.exec("DELETE FROM undo_actions WHERE at < ?", this.now() - 7 * DAY);
    this.sql.exec("INSERT OR REPLACE INTO undo_actions (activity, at, action) VALUES (?, ?, ?)", activity, this.now(), JSON.stringify(action));
  }

  /** The undo kept for `activity`, left in place. */
  peek(activity: string): AppAction | undefined {
    const row = this.sql.exec("SELECT action FROM undo_actions WHERE activity = ? AND at >= ?", activity, this.now() - 7 * DAY).toArray()[0];
    return row ? JSON.parse(String(row.action)) : undefined;
  }

  take(activity: string): AppAction | undefined {
    const row = this.sql.exec("SELECT action FROM undo_actions WHERE activity = ? AND at >= ?", activity, this.now() - 7 * DAY).toArray()[0];
    this.sql.exec("DELETE FROM undo_actions WHERE activity = ?", activity);
    return row ? JSON.parse(String(row.action)) : undefined;
  }

  /** How Undo takes back what `activity` made, while it still can: through the run that made it, or as a card's add nobody has changed since. */
  way(activity: string, unchanged: (action: AppAction, made: CardMadeItem) => boolean): { run?: string } | undefined {
    const action = this.peek(activity);
    if (!action || action.tool === "GOOGLECALENDAR_DELETE_EVENT" || (action.tool === REMY_DELETE_GOOGLE_EVENT && action.account?.app !== "googlecalendar")) return undefined;
    const run = this.sql.exec("SELECT run FROM run_changes WHERE activity = ? AND at >= ? LIMIT 1", activity, this.now() - 7 * DAY).toArray()[0];
    if (run) return { run: String(run.run) };
    const card = this.sql.exec("SELECT made FROM card_undos WHERE activity = ? AND at >= ?", activity, this.now() - CARD_UNDO_MS).toArray()[0];
    return card && unchanged(action, JSON.parse(String(card.made))) ? {} : undefined;
  }

  /** The newest receipt within the week whose undo runs `tool`, for `app` when given. */
  latest(tool: string, app?: string): string | undefined {
    const row = this.sql.exec("SELECT activity FROM undo_actions WHERE json_extract(action, '$.tool') = ? AND (? IS NULL OR json_extract(action, '$.arguments.app') = ?) AND at >= ? ORDER BY at DESC, rowid DESC LIMIT 1",
      tool, app ?? null, app ?? null, this.now() - 7 * DAY).toArray()[0];
    return row ? String(row.activity) : undefined;
  }

  /** A receipt `run` pushed. */
  noted(run: string, item: ActivityItem): void {
    this.sql.exec("DELETE FROM run_changes WHERE at < ?", this.now() - 7 * DAY);
    this.sql.exec("INSERT OR REPLACE INTO run_changes (run, activity, app, text, at) VALUES (?, ?, ?, ?, ?)", run, item.id, item.app, item.text, this.now());
  }

  /** A change `run` made that has been taken back, so a retry counts only what's left; without `run`, whichever run made it. */
  undone(run: string | undefined, activity: string): void {
    if (run === undefined) this.sql.exec("DELETE FROM run_changes WHERE activity = ?", activity);
    else this.sql.exec("DELETE FROM run_changes WHERE run = ? AND activity = ?", run, activity);
  }

  /** What `run` changed, in order. */
  changes(run: string): { activity: string; app: string; text: string }[] {
    return this.sql.exec("SELECT activity, app, text FROM run_changes WHERE run = ? AND at >= ? ORDER BY at, rowid", run, this.now() - 7 * DAY).toArray()
      .map((row) => ({ activity: String(row.activity), app: String(row.app), text: String(row.text) }));
  }
}

/** The action a yes runs to delete an event from Remy's own calendar; the home runs it itself. */
export const REMY_DELETE_EVENT = "REMY_DELETE_EVENT";
export const REMY_DELETE_GOOGLE_EVENT = "REMY_DELETE_GOOGLE_EVENT";

export const REMY = "remy";
const REMY_COLOR = "#8E6CEF";
const GOOGLE_VIEW = "googlecalendar-view:";
const visibilityId = (id: string) => id.startsWith(GOOGLE_VIEW) ? "googlecalendar:" + id.slice(GOOGLE_VIEW.length) : id;

export type GoogleCalendarRoute = { account: AccountRoute; key: string; run: ScanRead; writable: boolean };
export const googleScope = (google: GoogleCalendarRoute) => `${google.writable ? "googlecalendar:" : GOOGLE_VIEW}${google.key}:`;
const calendarKey = (app: string, google?: GoogleCalendarRoute) => google && app === "googlecalendar" ? `cal:${app}:${google.writable ? "" : "view:"}${google.key}` : `cal:${app}`;
export const eventKey = (app: string, google?: GoogleCalendarRoute) => `${calendarKey(app, google)}:events:`;
export const DAY = 24 * 60 * 60 * 1000;
/** The window can ask for at most this much calendar at once, except for a year's marks. */
export const MAX_RANGE = 93 * DAY;
/** At most this many of an app's calendars are read. */
export const MAX_CALENDARS = 10;
const CALENDAR_PAGE_SIZE = 50;
export const EVENT_PAGE_SIZE = 250;
/** A search reads this many matching events a page and at most this many pages of one list, this many calendars at once, and answers at most this many. */
export const SEARCH_PAGE_SIZE = 2500;
const SEARCH_CALENDAR_PAGE_SIZE = 250;
export const SEARCH_PAGES = 4;
export const SEARCH_CALENDARS_AT_ONCE = 4;
const SEARCH_RESULTS = 30;
const MAX_ATTENDEES = 50;
/** How long accepting an invite may take before its answer goes, then for each call. Together they fit in the time Home waits (ACCEPT_WAIT_MS). */
export const ACCEPT_MS = { before: 15_000, read: 10_000, write: 20_000, reread: 10_000 };
const GOOGLE_STATUS: Record<string, Attendee["status"]> = { accepted: "yes", declined: "no", tentative: "maybe", needsAction: "pending" };
const OUTLOOK_STATUS: Record<string, Attendee["status"]> = { accepted: "yes", organizer: "yes", declined: "no", tentativelyAccepted: "maybe", notResponded: "pending", none: "pending" };

export const list = (value: unknown): Record<string, any>[] => (Array.isArray(value) ? value.filter((item) => item && typeof item === "object") : []);
export const text = (value: unknown, max = 500) => (typeof value === "string" ? value.trim().slice(0, max) : "") || undefined;

/** Building a formatter costs far more than using one, and each turn reads the clock many times, so keep one per time zone. */
const perZone = (build: (timeZone: string) => Intl.DateTimeFormat) => {
  const kept = new Map<string, Intl.DateTimeFormat>();
  return (timeZone: string) => {
    const format = kept.get(timeZone) ?? build(timeZone);
    kept.set(timeZone, format);
    return format;
  };
};
const dayFormat = perZone((timeZone) => new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }));
const clockFormat = perZone((timeZone) => new Intl.DateTimeFormat("en-US", {
  timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
}));

/** The YYYY-MM-DD that `at` falls on in `timeZone`. */
export function localDay(at: number, timeZone: string): string {
  return dayFormat(timeZone).format(at);
}

export const nextDay = (day: string, by = 1) => new Date(Date.parse(`${day}T00:00:00Z`) + by * DAY).toISOString().slice(0, 10);

/** Midnight at the start of `day` (YYYY-MM-DD) in `timeZone`, as epoch ms. */
export function startOfDay(day: string, timeZone: string): number {
  return endOfDay(nextDay(day, -1), timeZone) + 1000;
}

const wallClock = (at: number, timeZone: string) => {
  const parts = Object.fromEntries(clockFormat(timeZone).formatToParts(at).map((part) => [part.type, part.value]));
  return Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
};

/** A date or date-time from an app: with an offset it's exact, without one it's wall-clock time in `timeZone`, and a bare date is its midnight. A time the clocks skip is as much later. */
export function instant(value: unknown, timeZone: string): number {
  const raw = String(value ?? "");
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return startOfDay(raw, timeZone);
  if (/(Z|[+-]\d{2}:?\d{2})$/i.test(raw)) return Date.parse(raw);
  const wall = Date.parse(`${raw.slice(0, 19)}Z`);
  if (!Number.isFinite(wall)) return NaN;
  let at = wall;
  for (let i = 0; i < 2; i++) at -= wallClock(at, timeZone) - wall;
  return at + Math.max(0, wall - wallClock(at, timeZone));
}

export { googleCalendarPage };

export type CalendarInviteEvidence = { time?: { start: number; end: number }; response?: "pending" | "closed" };

export function googleInviteEvidence(row: Record<string, any>, timeZone: string, account?: string): CalendarInviteEvidence {
  if (row.status === "cancelled") return { response: "closed" };
  const start = instant(row.start?.dateTime ?? row.start?.date, timeZone);
  const end = instant(row.end?.dateTime ?? row.end?.date, timeZone);
  const attendees = list(row.attendees).filter(({ self, email }) =>
    self === true || (account && typeof email === "string" && email.toLowerCase() === account.toLowerCase()));
  const statuses = new Set(attendees.map(({ responseStatus }) => responseStatus));
  const status = statuses.size === 1 ? statuses.values().next().value : undefined;
  const response = status === "accepted" || status === "declined" || status === "tentative" ? "closed"
    : status === "needsAction" && row.organizer?.self !== true && !attendees.some(({ organizer }) => organizer === true) ? "pending"
    : undefined;
  return { time: Number.isFinite(start) && Number.isFinite(end) && end > start ? { start, end } : undefined, response };
}

/** "Fri 3 pm", "Fri 3:30 pm", or just "Fri" for a day; a date more than six days away also gets its month and day. */
export function when(at: number, timeZone: string, allDay = false, now = Date.now()): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
    .formatToParts(at).map((part) => [part.type, part.value]));
  const day = Math.abs(at - now) > 6 * DAY ? `${parts.weekday} ${parts.month} ${parts.day}` : parts.weekday;
  return allDay ? day : `${day} ${parts.hour}${parts.minute === "00" ? "" : `:${parts.minute}`} ${String(parts.dayPeriod).toLowerCase()}`;
}

/** A receipt for the window's Activity. */
export const activity = (item: Omit<ActivityItem, "id" | "at">): ActivityItem => ({ id: crypto.randomUUID(), at: Date.now(), ...item });

/** A Composio write is verified only when the app answers with a link to the thing itself. */
export const proof = (url: unknown, label = "Open event"): Pick<ActivityItem, "verified" | "proof"> =>
  typeof url === "string" && /^https:\/\//.test(url) ? { verified: true, proof: { label, url } } : { verified: false };

export function optional<T extends Record<string, unknown>>(fields: T): Partial<T> {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined && value !== null && value !== "")) as Partial<T>;
}

/** The native id after "<app>:". */
export const native = (id: string) => id.slice(id.indexOf(":") + 1);

/** Each read is reused for FEED_CACHE_MS, like the feed's. Keys start "<kind>:<app>:", so a write or a disconnect drops just that app. */
export class PlanCache {
  /** Bumped by every drop, so a read that started before it doesn't put back what was dropped. */
  private generation = 0;
  /** Bumped by the drops that are of more than events: an account came, went or changed. */
  private apps = 0;
  private readonly refreshing = new Map<string, Promise<unknown>>();
  /** How long a read is reused, in ms. */
  readonly keeps = FEED_CACHE_MS;

  /** `scope`: the accounts an agent was given. What was read with them is kept apart from what every account shows. */
  constructor(private readonly sql: Sql, private readonly now: () => number = Date.now, private readonly scope = "") {
    sql.exec("CREATE TABLE IF NOT EXISTS plan_cache (key TEXT PRIMARY KEY, at INTEGER NOT NULL, value TEXT NOT NULL)");
  }

  expireCalendars(now = this.now()): void {
    const cutoff = now - this.keeps;
    const due = this.sql.exec("SELECT key, value FROM plan_cache WHERE at <= ? AND substr(key, 1, 4) = 'cal:' AND instr(key, ':today:') > 0", cutoff).toArray();
    for (const row of due) {
      const page = JSON.parse(String(row.value)) as CalendarPage<unknown> & { carried_at?: number[]; outdated?: true };
      if (!page.carried_at || !page.checked_at || page.checked_at <= cutoff) continue;
      const rows = page.rows.slice(0, page.rows.length - page.carried_at.length);
      if (!rows.length) continue;
      const fresh = { rows, checked_at: page.checked_at, incomplete: true, outdated: page.outdated };
      this.sql.exec("UPDATE plan_cache SET at = ?, value = ? WHERE key = ?", page.checked_at, JSON.stringify(fresh), String(row.key));
    }
    this.sql.exec("DELETE FROM plan_cache WHERE at <= ? AND substr(key, 1, 4) = 'cal:'", cutoff);
  }

  guard(): () => void {
    const started = this.generation;
    return () => {
      if (started !== this.generation) throw new Refusal("Your apps changed. Refresh and try again.");
    };
  }

  /** Runs a read again if a change to his events dropped what it was reading, so he isn't told to refresh what Remy can. A disconnect still ends it. */
  async settled<T>(read: (current: () => void) => Promise<T>): Promise<T> {
    for (let again = 2; ; again--) {
      const [started, apps] = [this.generation, this.apps];
      try { return await read(this.guard()); }
      catch (error) { if (!again || started === this.generation || apps !== this.apps) throw error; }
    }
  }

  private own(key: string): string {
    return this.scope ? key.replace(/^\w+:\w+/, `$&:~${this.scope}~`) : key;
  }

  async read<T>(name: string, find: () => Promise<T>, ttl = FEED_CACHE_MS, onSaved?: () => void, refresh?: (value: T) => boolean): Promise<T> {
    const key = this.own(name);
    const pending = this.refreshing.get(key);
    if (pending) return pending as Promise<T>;
    const row = this.sql.exec("SELECT at, value FROM plan_cache WHERE key = ?", key).toArray()[0];
    if (row && this.now() - Number(row.at) < ttl) {
      const cached = JSON.parse(String(row.value)) as T;
      if (!refresh?.(cached)) return cached;
    }
    const started = this.generation;
    const work = find();
    if (refresh) this.refreshing.set(key, work);
    let value: T;
    try { value = await work; }
    finally { if (this.refreshing.get(key) === work) this.refreshing.delete(key); }
    if (started !== this.generation) return value;
    const now = this.now();
    this.expireCalendars(now);
    this.sql.exec("DELETE FROM plan_cache WHERE at < ? AND substr(key, 1, 3) != 'me:'", now - FEED_CACHE_MS);
    const calendar = key.startsWith("cal:");
    const page = calendar ? value as CalendarRead : undefined;
    const at = page?.oldest_at ?? page?.checked_at ?? now;
    if (now - at >= this.keeps) return value;
    this.sql.exec("INSERT OR REPLACE INTO plan_cache (key, at, value) VALUES (?, ?, ?)", key, at, JSON.stringify(value));
    onSaved?.();
    return value;
  }

  /** What one read saved, however old. */
  saved<T>(name: string): T | undefined {
    const [row] = this.sql.exec("SELECT value FROM plan_cache WHERE key = ?", this.own(name)).toArray();
    return row && JSON.parse(String(row.value)) as T;
  }

  /** Forgets one read, so the next asks again. */
  forget(name: string): void {
    this.sql.exec("DELETE FROM plan_cache WHERE key = ?", this.own(name));
  }

  /** Replaces what one read saved, and leaves its age. */
  rewrite(name: string, value: unknown): void {
    this.sql.exec("UPDATE plan_cache SET value = ? WHERE key = ?", JSON.stringify(value), this.own(name));
  }

  /** The cached keys and values whose keys start with `prefix`. */
  entries<T>(name: string): [string, T][] {
    const prefix = this.own(name);
    return this.sql.exec("SELECT key, value FROM plan_cache WHERE substr(key, 1, ?) = ?", prefix.length, prefix).toArray().map((row) => [String(row.key), JSON.parse(String(row.value)) as T]);
  }

  /** The cached values whose keys start with `prefix`. */
  values<T>(name: string): T[] {
    const prefix = this.own(name);
    return this.sql.exec("SELECT value FROM plan_cache WHERE substr(key, 1, ?) = ?", prefix.length, prefix).toArray().map((row) => JSON.parse(String(row.value)) as T);
  }

  /** Forgets what starts with `prefix`, and what any agent's accounts showed of that app. */
  drop(prefix: string): void {
    this.generation++;
    if (!prefix.includes(":events:")) this.apps++;
    this.refreshing.clear();
    const scoped = /^\w+:\w+/.exec(prefix)?.[0] ?? prefix;
    for (const start of [prefix, `${scoped}:~`]) this.sql.exec("DELETE FROM plan_cache WHERE substr(key, 1, ?) = ?", start.length, start);
  }
}

/** A calendar as an app lists it; `default` marks the one it adds to unless told otherwise. */
type Listed = Omit<CalendarSource, "shown"> & { default?: boolean };
type CalendarRead = { checked_at?: number; oldest_at?: number; rows_at?: number; incomplete?: boolean; error?: unknown };
type CalendarPage<T> = CalendarRead & { rows: T[] };
type CachedPage<T> = CalendarPage<T> & { outdated?: true; carried_at?: number[] } | T[];

function calendarPage(data: any, items: unknown, limit: number, incomplete?: () => void) {
  const rows = list(items);
  if (!incomplete) return rows;
  const valid = rows.filter(({ id }) => typeof id === "string" && id.trim());
  if (!Array.isArray(items) || items.length >= limit || valid.length !== items.length || new Set(valid.map(({ id }) => id)).size !== valid.length
    || [data, data?.response_data].some((page) => page?.has_more || page?.hasMore || page?.truncated
      || [page?.["@odata.nextLink"], page?.nextLink, page?.nextPageToken, page?.next_page_token].some((next) => next != null && next !== ""))) incomplete();
  return valid;
}

/** How each calendar app is read and written through Composio; ids in and out are the app's native ones. */
export const CALENDAR_APPS: Record<string, {
  name: string;
  calendars(run: Execute, incomplete?: () => void): Promise<Listed[]>;
  events(run: Execute, calendar: string, from: number, to: number, timeZone: string, evidence?: (page: ReturnType<typeof googleCalendarPage>) => void, incomplete?: () => void, checkToday?: boolean): Promise<Omit<CalEvent, "calendar">[]>;
  create(run: Execute, calendar: string, event: CalEvent, timeZone: string): Promise<{ url?: string; id?: string }>;
  update(run: Execute, calendar: string, id: string, event: CalEvent, timeZone: string, before: CalEvent[], reread?: boolean): Promise<{ url?: string }>;
  remove(calendar: string, id: string): AppAction;
}> = {
  googlecalendar: {
    name: "Google Calendar",
    async calendars(run, incomplete) {
      const data = await run("GOOGLECALENDAR_LIST_CALENDARS", { max_results: CALENDAR_PAGE_SIZE }) as any;
      const items = data?.items ?? data?.calendars ?? data?.response_data?.items;
      if (!incomplete && !Array.isArray(items)) throw new Error("Google Calendar didn't return a calendar list.");
      return googleCalendars(calendarPage(data, items, CALENDAR_PAGE_SIZE, incomplete));
    },
    async events(run, calendar, from, to, timeZone, evidence, incomplete, checkToday) {
      const data = await run("GOOGLECALENDAR_EVENTS_LIST", {
        calendarId: calendar, timeMin: new Date(from).toISOString(), timeMax: new Date(to).toISOString(), singleEvents: true, orderBy: "startTime", maxResults: EVENT_PAGE_SIZE,
      }) as any;
      const page = !checkToday || evidence ? googleCalendarPage(data) : undefined;
      if (page?.malformed || page?.cursor) incomplete?.();
      if (page) evidence?.(page);
      const rows = page?.rows ?? calendarPage(data, data?.items ?? data?.response_data?.items, EVENT_PAGE_SIZE, incomplete);
      return rows.filter((event) => event.status !== "cancelled").map((event) => googleEvent(event, timeZone));
    },
    async create(run, calendar, event, timeZone) {
      const data = await run("GOOGLECALENDAR_CREATE_EVENT", {
        calendar_id: calendar, summary: event.title, ...times(event, timeZone, ["start_date", "end_date"], ["start_datetime", "end_datetime"]),
        timezone: timeZone, create_meeting_room: false, send_updates: "none", ...optional({ location: event.place, description: event.notes }),
      }) as any;
      const written = data?.response_data ?? data;
      return { url: written?.htmlLink, ...(written?.id ? { id: String(written.id) } : {}) };
    },
    async update(run, calendar, id, event, timeZone, before, reread = !before.length && maybeCut(event)) {
      if (reread) {
        const now = await run("GOOGLECALENDAR_EVENTS_GET", { calendar_id: calendar, event_id: id }) as { response_data?: Record<string, unknown> } & Record<string, unknown>;
        const row = now?.response_data ?? now;
        if (row?.id !== id || row.status === "cancelled" || !row.start || !row.end) throw new Refusal("Refresh the calendar first.");
        before = [...before, { ...googleEvent(row, timeZone), calendar }];
      }
      const data = await run("GOOGLECALENDAR_PATCH_EVENT", {
        calendar_id: calendar, event_id: id, summary: event.title, ...times(event, timeZone, ["start_time", "end_time"], ["start_time", "end_time"]),
        timezone: timeZone, send_updates: "none", ...edited(event, before, "location", "description"),
      }) as any;
      return { url: (data?.response_data ?? data)?.htmlLink };
    },
    remove: (calendar, id) => ({ tool: "GOOGLECALENDAR_DELETE_EVENT", arguments: { calendar_id: calendar, event_id: id, send_updates: "none" } }),
  },
  outlook: {
    name: "Outlook",
    async calendars(run, incomplete) {
      const data = await run("OUTLOOK_LIST_CALENDARS", { user_id: "me", top: CALENDAR_PAGE_SIZE }) as any;
      return calendarPage(data, data?.value ?? data?.calendars ?? data?.items, CALENDAR_PAGE_SIZE, incomplete).map((calendar) => ({
        id: `outlook:${calendar.id}`, name: String(calendar.name ?? "Calendar"), source: "outlook",
        ...(calendar.owner?.address ? { account: String(calendar.owner.address) } : {}),
        color: /^#[0-9a-f]{6}$/i.test(String(calendar.hexColor)) ? String(calendar.hexColor) : "#0078D4",
        writable: calendar.canEdit !== false, ...(calendar.isDefaultCalendar ? { default: true } : {}),
      }));
    },
    async events(run, calendar, from, to, timeZone, _evidence, incomplete) {
      const data = await run("OUTLOOK_GET_CALENDAR_VIEW", {
        user_id: "me", calendar_id: calendar, start_datetime: new Date(from).toISOString(), end_datetime: new Date(to).toISOString(), timezone: timeZone, top: EVENT_PAGE_SIZE,
      }) as any;
      return calendarPage(data, data?.value ?? data?.events ?? data?.items, EVENT_PAGE_SIZE, incomplete).filter((event) => !event.isCancelled).map((event) => ({
        id: `outlook:${event.id}`, title: text(event.subject, 200) ?? "(no title)",
        start: instant(event.start?.dateTime, timeZone), end: instant(event.end?.dateTime, timeZone), ...(event.isAllDay ? { all_day: true } : {}), ...(event.seriesMasterId ? { repeats: true as const } : {}),
        ...(event.isOrganizer !== false && list(event.attendees).length ? { guests: true } : {}),
        ...(list(event.attendees).length ? guestList([
          ...(event.organizer?.emailAddress ? [{ name: String(event.organizer.emailAddress.name || event.organizer.emailAddress.address || "Organizer"),
            ...optional({ email: text(event.organizer.emailAddress.address) }), status: "yes" as const, organizer: true, ...(event.isOrganizer === true ? { you: true } : {}) }] : []),
          ...list(event.attendees).filter((attendee) => attendee.type !== "resource" && attendee.emailAddress?.address !== event.organizer?.emailAddress?.address).map((attendee) => ({
            name: String(attendee.emailAddress?.name || attendee.emailAddress?.address || "Guest"),
            ...optional({ email: text(attendee.emailAddress?.address), status: OUTLOOK_STATUS[attendee.status?.response] }),
          })),
        ]) : {}),
        ...optional({ place: text(event.location?.displayName), pin: pinOf(event.location?.coordinates), notes: text(event.bodyPreview, 2000), link: text(event.onlineMeeting?.joinUrl) }),
      }));
    },
    async create(run, calendar, event, timeZone) {
      await run("OUTLOOK_CALENDAR_CREATE_EVENT", {
        user_id: "me", calendar_id: calendar, subject: event.title, ...times(event, timeZone, ["start_datetime", "end_datetime"], ["start_datetime", "end_datetime"], true),
        time_zone: timeZone, ...(event.all_day ? { is_all_day: true } : {}), ...optional({ location: event.place, body: event.notes }),
      });
      return {};
    },
    async update(run, _calendar, id, event, timeZone, before) {
      const { location, body } = edited(event, before, "location", "body");
      await run("OUTLOOK_UPDATE_CALENDAR_EVENT", {
        user_id: "me", event_id: id, subject: event.title, ...times(event, timeZone, ["start_datetime", "end_datetime"], ["start_datetime", "end_datetime"], true),
        time_zone: timeZone, ...(location === undefined ? {} : { location }), ...(body === undefined ? {} : { body: { contentType: "Text", content: body } }),
      });
      return {};
    },
    remove: (_calendar, id) => ({ tool: "OUTLOOK_DELETE_CALENDAR_EVENT", arguments: { user_id: "me", event_id: id } }),
  },
};

/** Outlook's own point for a place, when it has one. */
function pinOf(point: any): Pin | undefined {
  const { latitude: lat, longitude: lon } = point ?? {};
  return typeof lat === "number" && typeof lon === "number" && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && (lat !== 0 || lon !== 0) ? { lat, lon } : undefined;
}

/** One Google Calendar event as the window shows it, without its calendar. */
export function googleEvent(event: Record<string, any>, timeZone: string): Omit<CalEvent, "calendar"> {
  return {
    id: `googlecalendar:${event.id}`, title: text(event.summary, 200) ?? "(no title)",
    start: instant(event.start?.dateTime ?? event.start?.date, timeZone), end: instant(event.end?.dateTime ?? event.end?.date, timeZone),
    ...(event.start?.date && !event.start?.dateTime ? { all_day: true } : {}), ...(event.recurringEventId ? { repeats: true as const } : {}),
    ...guestList(list(event.attendees).filter((attendee) => !attendee.resource).map((attendee) => ({
      name: String(attendee.displayName || attendee.email || "Guest"), ...optional({ email: text(attendee.email), status: GOOGLE_STATUS[attendee.responseStatus] }),
      ...(attendee.organizer ? { organizer: true } : {}), ...(attendee.self ? { you: true } : {}),
    }))),
    ...optional({
      place: text(event.location), notes: text(event.description, 2000),
      link: text(event.hangoutLink) ?? text(list(event.conferenceData?.entryPoints).find((point) => point.entryPointType === "video")?.uri),
      answer: inviteAnswer(event),
    }),
  };
}

/** What answering an invite reads of an event as Google sends it. */
export type GoogleRow = { id?: unknown; status?: unknown; eventType?: unknown; recurringEventId?: unknown; summary?: unknown; htmlLink?: unknown; organizer?: { self?: unknown }; start?: { date?: unknown }; end?: { date?: unknown }; attendees?: unknown };

export const himself = (event: { attendees?: unknown } | undefined) => list(event?.attendees).find((attendee) => attendee.self === true);

/** His answer to a Google event someone else invited him to. It holds only on his main calendar: on any other, `self` is that calendar's holder. */
function inviteAnswer(event: GoogleRow): InviteAnswer | undefined {
  const him = himself(event), status = GOOGLE_STATUS[him?.responseStatus];
  if (!status || him!.organizer || event.organizer?.self || event.status === "cancelled" || (event.eventType ?? "default") !== "default") return undefined;
  return { status, ...(event.recurringEventId ? { series: String(event.recurringEventId) } : {}) };
}

/** Google's calendar list rows as the window names them. */
function googleCalendars(rows: Record<string, any>[]): Listed[] {
  const account = rows.find((calendar) => calendar.primary)?.id;
  return rows.map((calendar) => ({
    id: `googlecalendar:${calendar.id}`, name: String(calendar.summaryOverride || calendar.summary || calendar.id), source: "googlecalendar",
    ...(account ? { account: String(account) } : {}), color: String(calendar.backgroundColor || "#4285F4"),
    writable: calendar.accessRole === "owner" || calendar.accessRole === "writer", ...(calendar.primary ? { default: true } : {}),
  }));
}

/** Every calendar whose events he can read, the ones Google hides too: the window's list leaves those out and stops at one page. */
async function searchableCalendars(run: Execute): Promise<{ rows: Listed[]; incomplete: boolean }> {
  const rows: Record<string, any>[] = [];
  let page_token: string | undefined;
  let read = 0;
  let cut = false;
  try {
    do {
      const data = await run("GOOGLECALENDAR_LIST_CALENDARS", { max_results: SEARCH_CALENDAR_PAGE_SIZE, show_hidden: true, ...(page_token ? { page_token } : {}) }) as any;
      const items = data?.items ?? data?.calendars ?? data?.response_data?.items;
      if (!Array.isArray(items)) throw new Error("Google Calendar didn't return a calendar list.");
      rows.push(...list(items).filter((calendar) => typeof calendar.id === "string" && calendar.id.trim()));
      page_token = text(data?.next_page_token ?? data?.nextPageToken ?? data?.response_data?.nextPageToken, 2000);
    } while (page_token && ++read < SEARCH_PAGES);
  } catch (error) {
    // The calendars already listed are still searched.
    if (!rows.length) throw error;
    cut = true;
  }
  const calendars = googleCalendars(rows).filter((_, n) => rows[n].accessRole !== "freeBusyReader");
  return { rows: calendars, incomplete: cut || Boolean(page_token) };
}

/** Lower case without accents, so "jose" finds "José". */
const plain = (value: string) => value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** Whether every word is in the event's title, place or the people on it. He is on most of them, so his own name doesn't count. */
function mentions(event: Record<string, any>, words: string[], him: (person: { email?: unknown; self?: unknown }) => boolean): boolean {
  const people = [event.organizer, ...list(event.attendees)].filter((person) => person && !him(person)).flatMap((person) => [person.displayName, person.email]);
  const found = plain([event.summary, event.location, ...people].filter((value) => typeof value === "string").join("\n"));
  return words.every((word) => found.includes(word));
}

/** An event's guest list, at most MAX_ATTENDEES besides him and its organizer, or nothing when it has none. */
const guestList = (attendees: Attendee[]): { attendees?: Attendee[] } => (attendees.length ? { attendees: attendees.filter((one, n) => n < MAX_ATTENDEES || one.you || one.organizer) } : {});

/**
 * An event's times as an app's fields: exact instants, or for an all-day event its first day and the day after its last (both apps take the end as exclusive).
 * `naive` is Outlook's form: wall-clock time in `timeZone` with no offset, since it refuses an offset that disagrees with the zone.
 */
function times(event: CalEvent, timeZone: string, dayFields: [string, string], timeFields: [string, string], naive = false): Record<string, string> {
  const at = (ms: number) => naive ? new Date(wallClock(ms, timeZone)).toISOString().slice(0, 19) : new Date(ms).toISOString();
  if (!event.all_day) return { [timeFields[0]]: at(event.start), [timeFields[1]]: at(event.end) };
  const first = localDay(event.start, timeZone);
  const after = nextDay(localDay(Math.max(event.end - 1, event.start), timeZone));
  const midnight = naive ? "T00:00:00" : "";
  return { [dayFields[0]]: first + midnight, [dayFields[1]]: after + midnight };
}

/**
 * The place and notes as an update's fields, only where they differ from every copy that was read, since the window may show any
 * of them: the notes it has are cut short (Outlook's are only its preview), so sending them unchanged would cut the app's own copy.
 */
function edited(event: CalEvent, before: CalEvent[], place: string, notes: string): Record<string, string> {
  const same = (field: "place" | "notes") => before.some((copy) => (event[field] ?? "") === (copy[field] ?? "").trim());
  return { ...(same("place") ? {} : { [place]: event.place ?? "" }), ...(same("notes") ? {} : { [notes]: event.notes ?? "" }) };
}

/** Whether the place or notes the window sent back are as long as Remy keeps, give or take the spaces trimmed off, so the app may have more. */
const maybeCut = ({ place = "", notes = "" }: CalEvent) => place.length > 480 || notes.length > 1980;

/** The event the window or the voice tool sent, checked; a refusal says what's missing. */
/** The mark Home writes in a card item's notes, so a dedupe tells one card's generic "Flight" or "Pay a bill" from another's. */
export const cardRef = (notes: unknown) => typeof notes === "string" ? /Remy ref [0-9a-f]{6}/.exec(notes)?.[0] : undefined;

/** An event a card adds, as the calendar keeps it, for its Undo's unchanged check. */
export function madeEvent(event: unknown): CardMadeItem {
  const made = checked(event);
  return { title: made.title, start: made.start, end: made.end, place: made.place ?? null, notes: made.notes ?? null };
}

function checked(event: unknown): CalEvent {
  const given = (event && typeof event === "object" ? event : {}) as Record<string, unknown>;
  const title = text(given.title, 200);
  const start = Number(given.start);
  const end = given.end === undefined || given.end === null ? start + 60 * 60 * 1000 : Number(given.end);
  if (!title) throw new Refusal("An event needs a title.");
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) throw new Refusal("An event needs a start, and an end after it.");
  return {
    id: String(given.id ?? ""), calendar: String(given.calendar || REMY), title, start, end, ...(given.all_day === true ? { all_day: true } : {}),
    ...optional({ place: text(given.place), link: text(given.link), notes: text(given.notes, 2000) }),
  };
}

const ownEvent = (row: Record<string, unknown>): CalEvent => ({
  id: String(row.id), calendar: REMY, title: String(row.title), start: Number(row.start_at), end: Number(row.end_at),
  ...(Number(row.all_day) ? { all_day: true } : {}),
  ...optional({ place: row.place as string | undefined, link: row.link as string | undefined, notes: row.notes as string | undefined }),
});

/** Remy's own calendar plus the connected calendar apps. Each app's reads are cached, and dropped on any write to that app. */
export class Calendar {
  readonly cache: PlanCache;
  /** Events whose RSVP is being written, so a second tap can't answer twice. */
  private readonly answering = new Set<string>();
  readonly reviewed = new WeakMap<AppAction, () => boolean>();

  private readonly undos: Undos;
  private readonly prep: CalendarPrep;

  constructor(private readonly sql: Sql, readonly now: () => number = Date.now, scope?: string) {
    this.cache = new PlanCache(sql, now, scope);
    this.cache.expireCalendars();
    this.undos = new Undos(sql, now);
    this.prep = new CalendarPrep(sql, now, this.cache);
    sql.exec(`CREATE TABLE IF NOT EXISTS remy_events (id TEXT PRIMARY KEY, title TEXT NOT NULL, start_at INTEGER NOT NULL, end_at INTEGER NOT NULL,
      all_day INTEGER NOT NULL, place TEXT, link TEXT, notes TEXT, by_remy INTEGER NOT NULL)`);
    sql.exec("CREATE TABLE IF NOT EXISTS calendar_shown (id TEXT PRIMARY KEY, shown INTEGER NOT NULL)");
  }

  /** Remy's own calendar and every calendar of `apps` (the connected ones), each with whether the window shows it. `strict` fails when an app can't be read instead of leaving it out. */
  async calendars(apps: string[], run?: Execute, strict = false, google?: GoogleCalendarRoute, reads?: Map<string, CalendarRead>, retry = false, checkToday: Check = false): Promise<(CalendarSource & { default?: boolean })[]> {
    const current = this.cache.guard();
    const read = run ? apps.filter((app) => CALENDAR_APPS[app]) : [];
    const found = await Promise.all(read.map((app) => {
      const route = app === "googlecalendar" ? google : undefined;
      return readPage(this.cache, this.now, `${calendarKey(app, route)}:calendars`, (partial) => CALENDAR_APPS[app].calendars(route?.run ?? run!, partial), { check: checkToday === "days" ? "just_read" : checkToday, retry })
        .then(({ rows: calendars, ...check }) => {
          reads?.set(app, check);
          if (!route) return calendars;
          const primary = calendars.filter((calendar) => calendar.default);
          return calendars.map(({ default: _, ...calendar }, index) => ({
            ...calendar, id: googleScope(route) + native(calendar.id), writable: route.writable && calendar.writable,
            ...(primary.length === 1 && primary[0] === calendars[index] ? { default: true } : {}),
          }));
        })
        .catch((error) => {
          if (error instanceof Refusal || (strict && !reads)) throw error;
          reads?.set(app, { error, checked_at: this.now() });
          console.error(JSON.stringify({ event: "calendars_failed", app, error: error instanceof Error ? error.name : "error" }));
          return [] as Listed[];
        });
    }));
    current();
    const shown = new Map(this.sql.exec("SELECT id, shown FROM calendar_shown").toArray().map((row) => [String(row.id), Number(row.shown) === 1]));
    const own: Listed = { id: REMY, name: "Remy", source: REMY, color: REMY_COLOR, writable: true };
    return [own, ...found.flat()].map((calendar) => {
      const legacy = calendar.source === "googlecalendar" && google
        ? "googlecalendar:" + calendar.id.slice(googleScope(google).length) : calendar.id;
      return { ...calendar, shown: shown.get(visibilityId(calendar.id)) ?? shown.get(legacy) ?? true };
    });
  }

  /** The calendars, and the events between `from` and `to` on the shown ones. With `later` they don't wait for the Gmail searches for meetings that have none kept: those come to it. */
  async get(apps: string[], run: Execute | undefined, from: number, to: number, timeZone: string, strict = false, google?: GoogleCalendarRoute,
    primaryRead?: (events: ReadonlyMap<string, CalendarInviteEvidence>, from: number, to: number, complete: boolean) => void,
    checkToday: Check = false, retry = false, later?: (prep: Promise<Map<string, Related[]>>) => void): Promise<{ calendars: CalendarSource[]; events: CalEvent[]; checks?: ReadCheck[]; incomplete?: string[]; behind?: true; age: number; oldest_at: number }> {
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) throw new Refusal("Choose the days to show.");
    const end = Math.min(to, from + MAX_RANGE);
    const current = this.cache.guard();
    const lists = new Map<string, CalendarRead>();
    const calendars = await this.calendars(apps, run, strict, google, lists, retry, checkToday);
    current();
    const shown = calendars.filter((calendar) => calendar.shown && calendar.source !== REMY);
    const read = shown
      .filter((calendar, i, shown) => shown.slice(0, i).filter((other) => other.source === calendar.source).length < MAX_CALENDARS);
    const results = await Promise.all(read.map((calendar) => {
      const route = calendar.source === "googlecalendar" ? google : undefined;
      return this.readEvents(calendar, run!, from, end, timeZone, route, route?.writable && calendar.default ? primaryRead : undefined, retry, checkToday)
        .then(({ rows: found, ...read }) => {
          const check: CalendarRead = checkToday && found.some((event) => event.end <= event.start) ? { ...read, incomplete: true } : read;
          const events = found.map(({ attendees, ...event }) => {
            const { marked, shown, holder } = guestsOn(calendar, attendees);
            return {
              ...event, calendar: calendar.id,
              ...(marked && route?.writable !== false ? { attendees: marked } : {}),
              ...(shown && (holder || route?.writable === false) ? { guest_list: shown } : {}),
            };
          });
          return { events, check };
        }, (error) => {
          console.error(JSON.stringify({ event: "calendar_failed", app: calendar.source, error: error instanceof Error ? error.name : "error" }));
          const check: CalendarRead = error instanceof Refusal ? { error } : { error, checked_at: this.now() };
          return { events: [] as CalEvent[], check };
        });
    }));
    const key = google && lists.has("googlecalendar") ? await connectionKey("googlecalendar", google.account.id) : undefined;
    current();
    const checks: ReadCheck[] = [];
    for (const [slug, list] of lists) {
      const pages = results.flatMap(({ check }, i) => read[i].source === slug ? [check] : []);
      const failures = pages.filter((page) => "error" in page);
      const failed = "error" in list || (pages.length > 0 && failures.length === pages.length && failures.every((page) => page.checked_at !== undefined));
      const incomplete = list.incomplete || failures.length || pages.some((page) => page.incomplete)
        || shown.filter((calendar) => calendar.source === slug).length > pages.length || end < to;
      const times = [list, ...pages].flatMap((page) => page.checked_at === undefined ? [] : [page.checked_at]);
      if (!times.length) continue;
      const checked_at = Math.max(...times);
      const status = failed ? "failed" : incomplete || times.length !== pages.length + 1 ? "partial" : "ok";
      checks.push({ slug, ...(slug === "googlecalendar" && key ? { key } : {}), status, checked_at,
        ...(status === "ok" ? { last_success: checked_at } : {}) });
    }
    const failure = [...lists.values(), ...results.map(({ check }) => check)].find((check) => "error" in check && (strict || check.error instanceof Refusal));
    if (failure) throw new ReadFailure(failure.error, checks);
    const own = calendars.find((calendar) => calendar.id === REMY)?.shown ? this.own(from, end) : [];
    const all = [...own, ...results.flatMap(({ events }) => events)].filter((event) => Number.isFinite(event.start) && event.end > from && event.start < end).sort((a, b) => a.start - b.start);
    console.log(JSON.stringify({ event: "calendar_read", calendars: calendars.length, events: all.length, apps: [...new Set(read.map((calendar) => calendar.source))] }));
    const today = localDay(this.now(), timeZone);
    const { prep, missing } = run && apps.includes("gmail") ? this.prep.kept(all.filter((event) => localDay(event.start, timeZone) === today), today) : { prep: new Map<string, Related[]>(), missing: [] };
    if (missing.length) {
      const found = this.prep.find(missing, today, async (query) => {
        const message = list((await run!("GMAIL_FETCH_EMAILS", { query, max_results: 1, include_payload: false, verbose: false }) as any)?.messages)[0];
        const at = time(message?.messageTimestamp, 0);
        return message?.threadId ? [{ kind: "thread", app: "gmail", title: text(message.subject, 200) ?? "(no subject)", ...(at ? { at } : {}), url: `https://mail.google.com/mail/u/0/#all/${message.threadId}` }] : [];
      });
      if (later) later(found);
      else for (const [id, rows] of await found) prep.set(id, rows);
    }
    current();
    const incomplete = new Set(checks.filter(check => check.status !== "ok").map(check => CALENDAR_APPS[check.slug].name));
    for (const app of apps) if (CALENDAR_APPS[app] && !calendars.some(c => c.source === app)) incomplete.add(CALENDAR_APPS[app].name);
    if (end < to && calendars.some(c => c.shown && c.source === REMY)) incomplete.add("Remy");
    const pages = results.map(({ check }) => check);
    const now = this.now();
    const oldest = (read: CalendarRead) => read.oldest_at ?? read.checked_at ?? now;
    const eventsAt = Math.min(now, ...pages.map((page) => page.rows_at ?? page.checked_at ?? now));
    const oldest_at = Math.min(now, ...[...lists.values(), ...pages].map(oldest));
    return { age: now - eventsAt, oldest_at, ...(checkToday ? { incomplete: [...incomplete].sort() } : {}), ...([...lists.values(), ...pages].some((check) => "behind" in check) ? { behind: true as const } : {}), ...(checks.length ? { checks } : {}), calendars: calendars.map(({ default: _, ...calendar }) =>
      calendar.source === "googlecalendar" && key ? { ...calendar, connection_key: key } : calendar),
      events: all.map(({ guests: _, ...event }) => (prep.get(event.id)?.length ? { ...event, prep: prep.get(event.id) } : event)) };
  }

  private async readEvents(calendar: CalendarSource & { default?: boolean }, run: Execute, from: number, to: number,
    timeZone: string, google?: GoogleCalendarRoute,
    onFresh?: (events: ReadonlyMap<string, CalendarInviteEvidence>, from: number, to: number, complete: boolean) => void, retry = false, checkToday: Check = false) {
    const scope = google ? googleScope(google) : "";
    const id = google ? calendar.id.slice(scope.length) : native(calendar.id);
    let page: ReturnType<typeof googleCalendarPage> | undefined;
    let cut = false, read: Omit<CalEvent, "calendar">[] = [];
    return readPage(this.cache, this.now, `${eventKey(calendar.source, google)}${id}:${from}:${to}`, async (partial) => {
      const events = await CALENDAR_APPS[calendar.source].events(google?.run ?? run, id, from, to, timeZone, onFresh ? (read) => { page = read; } : undefined, () => { cut = true; partial(); }, Boolean(checkToday));
      if (events.some((event) => !Number.isFinite(event.start) || !Number.isFinite(event.end))) { cut = true; partial(); }
      read = events;
      return google ? events.map(({ answer, ...event }) => ({ ...event, ...(answer && calendar.default ? { answer } : {}), id: googleEventId(scope, native(event.id), calendar.default ? undefined : id) })) : events.map(({ answer: _, ...event }) => event);
    }, { check: checkToday, retry, onSaved: () => {
      markYears(this.cache, `${eventKey(calendar.source, google)}${id}:`, { from, to, events: read.map((event) => markOf(calendar, event)), cut });
      if (!page || !onFresh) return;
      const evidence = new Map<string, CalendarInviteEvidence>();
      for (const row of page.rows) {
        if (typeof row.id !== "string" || !row.id.trim()) continue;
        evidence.set(row.id, evidence.has(row.id) ? {} : googleInviteEvidence(row, timeZone, calendar.account));
      }
      onFresh(evidence, from, to, !page.malformed && !page.cursor);
    } });
  }

  async cachePrimaryInvite(google: GoogleCalendarRoute, id: string, from: number, to: number, timeZone: string): Promise<void> {
    if (!google.writable || !id.startsWith(googleEventId(googleScope(google), ""))) return;
    const primary = (await this.calendars(["googlecalendar"], google.run, true, google)).find((calendar) => calendar.default);
    if (primary) await this.readEvents(primary, google.run, from, to, timeZone, google);
  }

  /**
   * Events whose title, place or people match `query`, on any day, in every calendar of each Google account. It only reads.
   * Coming ones are first, nearest first, then past ones, newest first; a repeating event, or one on two calendars, is listed once.
   * `failed` says that some calendar couldn't be searched in full.
   */
  async find(accounts: GoogleCalendarRoute[], query: string, timeZone: string): Promise<{ events: FoundEvent[]; failed: boolean }> {
    const now = this.now();
    const words = plain(query).split(/\s+/).filter(Boolean);
    let failed = false;
    const fail = (error: unknown) => {
      failed = true;
      console.error(JSON.stringify({ event: "calendar_search_failed", error: error instanceof Error ? error.name : "error" }));
    };
    const coming = (event: CalEvent) => event.end > now;
    const nearest = (a: CalEvent, b: CalEvent) => Number(coming(b)) - Number(coming(a)) || (coming(a) ? a.start - b.start : b.start - a.start);
    const once = new Map<string, { found: FoundEvent; rank: number }>();
    const [today, ahead, far, behind] = [0, 1, 20, -1].map((years) => new Date(now + years * 365 * DAY).toISOString());
    // The year either side of now is read first: Google answers earliest first, so one long read would cut off the nearest past ones.
    // The far end is bounded, since a series with no end would fill every page.
    const sides = [[{ timeMin: today, timeMax: ahead }, { timeMin: ahead, timeMax: far }], [{ timeMin: behind, timeMax: today }, { timeMax: behind }]];
    await Promise.all(accounts.map(async (route, account) => {
      try {
        const key = `${calendarKey("googlecalendar", route)}:calendars:search`;
        const listed = await this.cache.read(key, () => searchableCalendars(route.run));
        if (listed.incomplete) {
          failed = true;
          this.cache.forget(key);
        }
        const calendars = [...listed.rows].sort((a, b) => Number(b.default === true) - Number(a.default === true));
        const connection_key = await connectionKey("googlecalendar", route.account.id);
        const search = async (calendar: (typeof calendars)[number], rank: number) => {
          const id = native(calendar.id);
          const address = calendar.account?.toLowerCase();
          // `self` marks the calendar that holds this copy, which is him only on his own.
          const him = (person: { email?: unknown; self?: unknown }) => Boolean((calendar.default && person.self) || (address && String(person.email).toLowerCase() === address));
          await Promise.all(sides.map(async (windows) => {
            const matched = new Set<string>();
            const keep = (row: Record<string, any>) => {
              if (row.status === "cancelled" || !mentions(row, words, him)) return;
              const { attendees, answer, ...event } = googleEvent(row, timeZone);
              if (!Number.isFinite(event.start) || !Number.isFinite(event.end)) { failed = true; return; }
              const found: FoundEvent = {
                ...event, id: googleEventId(googleScope(route), native(event.id), calendar.default ? undefined : id), calendar: googleScope(route) + id,
                ...(attendees ? { attendees: attendees.map(({ you, ...one }) => him({ email: one.email, self: you }) ? { ...one, you: true } : one) } : {}),
                ...(answer && calendar.default ? { answer } : {}),
                calendar_name: calendar.name, color: calendar.color, connection_key,
              };
              const key = String(row.iCalUID || row.recurringEventId || row.id);
              matched.add(key);
              const held = once.get(key);
              // Of two copies of one occurrence, the one he can answer.
              if (!held || (nearest(found, held.found) || Number(Boolean(held.found.answer)) - Number(Boolean(found.answer)) || rank - held.rank) < 0) once.set(key, { found, rank });
            };
            try {
              for (const window of windows) {
                let pageToken: string | undefined;
                let read = 0;
                do {
                  const page = googleCalendarPage(await route.run("GOOGLECALENDAR_EVENTS_LIST", {
                    calendarId: id, query, ...window, singleEvents: true, orderBy: "startTime", maxResults: SEARCH_PAGE_SIZE, ...(pageToken ? { pageToken } : {}),
                  }));
                  if (page.malformed) failed = true;
                  page.rows.forEach(keep);
                  pageToken = page.cursor;
                } while (pageToken && ++read < SEARCH_PAGES);
                if (pageToken) failed = true;
                if (pageToken || matched.size >= SEARCH_RESULTS) break;
              }
            } catch (error) {
              fail(error);
            }
          }));
        };
        // Each takes the next calendar as it finishes one, so a slow calendar holds up only its own.
        let next = 0;
        await Promise.all(Array.from({ length: SEARCH_CALENDARS_AT_ONCE }, async () => {
          while (next < calendars.length) {
            const n = next++;
            await search(calendars[n], account * 1_000_000 + n);
          }
        }));
      } catch (error) {
        fail(error);
      }
    }));
    const events = [...once.values()].map(({ found }) => found).sort(nearest).slice(0, SEARCH_RESULTS);
    console.log(JSON.stringify({ event: "calendar_search", accounts: accounts.length, events: events.length, failed }));
    return { events, failed };
  }

  cached(id: string, google?: GoogleCalendarRoute): boolean {
    return !!this.cachedCopies(id, eventKey(id.split(":")[0], google)).current;
  }

  inviteCheck(id: string, shown?: Kept, timeZone = "UTC"): (() => boolean) | undefined {
    const [app, account] = id.split(":");
    const prefix = app === "googlecalendar" ? `cal:googlecalendar:${account}:events:` : eventKey(app);
    const { current } = this.cachedCopies(id, prefix);
    if (!current) return;
    if (shown) {
      const event = current.cached;
      const at = (ms: number) => shown.all_day ? startOfDay(new Date(ms).toISOString().slice(0, 10), timeZone) : ms;
      if (event.answer?.status !== "pending" || event.answer.series !== shown.series || event.title.replace(/\s+/g, " ").trim() !== shown.title
        || !!event.all_day !== !!shown.all_day || shown.due_at === undefined || event.start !== at(shown.due_at)
        || (shown.end_at !== undefined && event.end !== at(shown.end_at))) return;
    }
    return current.check;
  }

  private cachedCopies(id: string, prefix: string, calendar?: string) {
    const now = this.now();
    const copies: CalEvent[] = [];
    let best: { cached: CalEvent; calendar: string; until: number } | undefined;
    let conflict = false;
    for (const [key, page] of this.cache.entries<CachedPage<CalEvent>>(prefix)) {
      const source = key.slice(prefix.length).split(":").slice(0, -2).join(":");
      if (calendar !== undefined && source !== calendar) continue;
      const rows = Array.isArray(page) ? page : page.rows;
      for (const [index, cached] of rows.entries()) {
        if (cached.id !== id) continue;
        copies.push(cached);
        if (Array.isArray(page) || page.outdated || page.checked_at === undefined || page.checked_at > now) continue;
        const direct = page.carried_at && index < rows.length - page.carried_at.length;
        const at = direct ? page.checked_at : Math.min(page.checked_at, page.oldest_at ?? Infinity, page.rows_at ?? Infinity);
        const until = at + this.cache.keeps;
        if (!(until > now)) continue;
        if (best && (source !== best.calendar || JSON.stringify(cached) !== JSON.stringify(best.cached))) conflict = true;
        if (!best || best.until < until) best = { cached, calendar: source, until };
      }
    }
    if (!best || conflict) return { copies, current: undefined };
    const { until, calendar: source, cached } = best;
    const snapshot = JSON.stringify(cached);
    const check = (): boolean => {
      const next = this.cachedCopies(id, prefix, calendar).current;
      return this.now() < until && next?.calendar === source && JSON.stringify(next.cached) === snapshot;
    };
    return { copies, current: { ...best, check } };
  }

  /**
   * Answers an invite on Google Calendar or Outlook as the person, which tells its organizer; the window's tap is the approval.
   * The event must be in the calendar Remy last read.
   */
  async rsvp(apps: string[], run: Execute | undefined, id: unknown, answer: unknown, timeZone: string, google?: GoogleCalendarRoute): Promise<ActivityItem>;
  async rsvp(apps: string[], run: Execute | undefined, id: unknown, answer: unknown, timeZone: string, google: GoogleCalendarRoute | undefined, confirm: true): Promise<Ask>;
  async rsvp(apps: string[], run: Execute | undefined, id: unknown, answer: unknown, timeZone: string, google?: GoogleCalendarRoute, confirm = false): Promise<ActivityItem | Ask> {
    const event = String(id ?? "");
    const app = event.split(":")[0];
    if (answer !== "yes" && answer !== "no" && answer !== "maybe") throw new Refusal("Answer yes, no or maybe.");
    if (app !== "googlecalendar" && app !== "outlook") throw new Refusal("Remy can't answer that invite.");
    if (!run || !apps.includes(app)) throw new Refusal(`Connect ${CALENDAR_APPS[app].name} first.`);
    const scope = app === "googlecalendar" && google ? googleScope(google) : undefined;
    if (scope && (!google!.writable || !event.startsWith(scope))) throw new Refusal("Refresh the calendar first.");
    const prefix = eventKey(app, google);
    const { current: found } = this.cachedCopies(event, prefix);
    if (!found) throw new Refusal("Refresh the calendar first.");
    if (found.cached.attendees?.some((attendee) => attendee.you && attendee.organizer)) throw new Refusal("That's your own event.");
    if (!found.cached.attendees?.some((attendee) => attendee.you || attendee.organizer)) throw new Refusal("That event isn't an invite.");
    if (this.answering.has(event)) throw new Refusal("That invite is already being answered.");
    const said = answer === "yes" ? "Accepted" : answer === "no" ? "Declined" : "Said maybe to";
    const title = `"${found.cached.title}" on ${when(found.cached.start, timeZone, found.cached.all_day, this.now())}`;
    const wanted = { yes: "accepted", no: "declined", maybe: "tentative" }[answer];
    const args = { calendar_id: found.calendar, event_id: scope ? event.slice(scope.length).replace(/^(?:p:|c:[^:]+:)/, "") : native(event), rsvp_response: wanted };
    if (confirm) {
      if (app !== "googlecalendar" || !google?.writable) throw new Refusal("Refresh the calendar first.");
      const verb = answer === "yes" ? "accept" : answer === "no" ? "decline" : "say maybe to";
      const action = { tool: "GOOGLECALENDAR_PATCH_EVENT", arguments: args, account: google.account };
      this.reviewed.set(action, found.check);
      return { prompt: `Google Calendar: ${verb} ${title}? This tells its organizer.`, app: "Google Calendar", kind: "other", action,
        receipt: { app, text: `${said} ${title}`, undoable: false, afterYes: true, verified: false } };
    }
    this.answering.add(event);
    let shown: Pick<ActivityItem, "verified" | "proof"> = { verified: false };
    try {
      if (app === "googlecalendar") {
        const data = await (google?.run ?? run)("GOOGLECALENDAR_PATCH_EVENT", args) as any;
        const written = data?.response_data ?? data;
        if (list(written?.attendees).some((attendee) => attendee.self && attendee.responseStatus === wanted)) shown = proof(written?.htmlLink);
      } else if (answer === "no") {
        await run("OUTLOOK_DECLINE_EVENT", { user_id: "me", event_id: native(event), send_response: true });
      } else {
        await run("OUTLOOK_ACCEPT_EVENT", { user_id: "me", event_id: native(event), response_type: answer === "yes" ? "accept" : "tentative", send_response: true });
      }
    } finally {
      this.answering.delete(event);
    }
    this.cache.drop(prefix);
    console.log(JSON.stringify({ event: "calendar_write", app, op: "rsvp" }));
    return activity({ app, text: `${said} ${title}`, undoable: false, ...shown });
  }

  /** Runs `send`, an answer to the invite `id` he approved, unless another answer to it, or to any event of its `series`, is on its way. */
  async answerOnce<T>(id: string, send: () => Promise<T>, series?: string): Promise<T> {
    // Google names each event of a series "<series>_<its time>".
    if (this.answering.has(id) || (series && [...this.answering].some((one) => one === series || one.startsWith(`${series}_`)))) throw new Refusal("That invite is already being answered.");
    const held = series ? [id, series] : [id];
    for (const one of held) this.answering.add(one);
    try {
      return await send();
    } finally {
      for (const one of held) this.answering.delete(one);
    }
  }

  /** Forgets the events kept for a Google account, after a change to them. */
  forget(google: GoogleCalendarRoute): void {
    for (const writable of [true, false]) this.cache.drop(eventKey("googlecalendar", { ...google, writable }));
  }

  /**
   * Accepts a Google invite just read from his main calendar, which tells its organizer. The receipt is `verified` only when
   * Google's answer, or `reread` after no answer, shows his yes on that event: otherwise it was sent, not confirmed.
   */
  async accept(google: GoogleCalendarRoute, invite: Kept, timeZone: string, reread: () => Promise<Record<string, any> | undefined>): Promise<ActivityItem> {
    if (!google.writable) throw new Refusal("Refresh the calendar first.");
    if (this.answering.has(invite.id)) throw new Refusal("That invite is already being answered.");
    this.answering.add(invite.id);
    try {
      const data = await google.run("GOOGLECALENDAR_PATCH_EVENT", { calendar_id: "primary", event_id: invite.ref!.event, rsvp_response: "accepted" }, AbortSignal.timeout(ACCEPT_MS.write)).catch(async (error) => {
        if (!unknownOutcome(error)) throw error;
        const event = await reread().catch(() => undefined);
        return list(event?.attendees).some((attendee) => attendee.self && attendee.responseStatus === "accepted") ? event : undefined;
      }) as any;
      const written = data?.response_data ?? data;
      const mine = list(written?.attendees).find((attendee) => attendee.self)?.responseStatus;
      if (mine !== undefined && mine !== "accepted") throw new Refusal("Google Calendar didn't record your answer. Try again.");
      const start = invite.all_day ? startOfDay(new Date(invite.due_at!).toISOString().slice(0, 10), timeZone) : invite.due_at!;
      console.log(JSON.stringify({ event: "calendar_write", app: "googlecalendar", op: "rsvp" }));
      const what = `"${invite.title}" on ${when(start, timeZone, invite.all_day, this.now())}`;
      return activity({ app: "googlecalendar", text: mine ? `Accepted ${what}` : `Sent your yes to ${what}, not confirmed`, undoable: false, ...(mine ? { ...proof(written?.htmlLink), verified: true } : { verified: false }) });
    } finally {
      this.answering.delete(invite.id);
      this.cache.drop(eventKey("googlecalendar", google));
    }
  }

  own(from: number, to: number): CalEvent[] {
    return this.sql.exec("SELECT * FROM remy_events WHERE end_at > ? AND start_at < ? ORDER BY start_at", from, to).toArray().map(ownEvent);
  }

  /** One event on Remy's own calendar. */
  ownEvent(id: string): CalEvent | undefined {
    return this.sql.exec("SELECT * FROM remy_events WHERE id = ?", id).toArray().map(ownEvent)[0];
  }

  /** Where a spoken "put it on my calendar" goes: the calendar called `name`, else the first connected app's default writable one, else Remy's. */
  async target(apps: string[], run?: Execute, name = "", google?: GoogleCalendarRoute): Promise<string> {
    const wanted = name.trim().toLowerCase();
    const calendars = (await this.calendars(apps, run, true, google)).filter((calendar) => calendar.writable);
    const named = wanted ? calendars.find((calendar) => calendar.name.toLowerCase() === wanted) ?? calendars.find((calendar) => calendar.name.toLowerCase().includes(wanted)) : undefined;
    if (wanted && !named) throw new Refusal(`There's no calendar called ${name.trim()}.`);
    const cloud = calendars.filter((calendar) => calendar.source !== REMY);
    return (named ?? cloud.find((calendar) => calendar.default) ?? cloud[0])?.id ?? REMY;
  }

  /**
   * Adds `event` to its calendar. `byRemy` is true for the voice tool: an event Remy made itself is deleted without asking.
   * From the voice tool, an event with the same title and start already in that calendar isn't added again (KAR-319).
   */
  async create(apps: string[], run: Execute | undefined, event: unknown, timeZone: string, byRemy = false, google?: GoogleCalendarRoute, strict = false, claim?: () => void): Promise<ActivityItem> {
    const made = checked(event);
    const said = `Added "${made.title}" to your calendar for ${when(made.start, timeZone, made.all_day, this.now())}`;
    const already = (app: string) => activity({ app, undoable: false, verified: true, existing: true,
      text: `"${made.title}" is already on your calendar for ${when(made.start, timeZone, made.all_day, this.now())}` });
    const ref = cardRef(made.notes);
    const same = (found: { title?: string; start: number; notes?: string }) => found.start === made.start && found.title?.trim().toLowerCase() === made.title.toLowerCase()
      && (!ref || Boolean(found.notes?.includes(ref)));
    if (made.calendar === REMY) {
      claim?.();
      if ((byRemy || strict) && this.own(made.start, made.start + 1).some(same)) return already(REMY);
      const id = "remy:" + crypto.randomUUID();
      this.sql.exec("INSERT INTO remy_events (id, title, start_at, end_at, all_day, place, link, notes, by_remy) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        id, made.title, made.start, made.end, made.all_day ? 1 : 0, made.place ?? null, made.link ?? null, made.notes ?? null, byRemy ? 1 : 0);
      console.log(JSON.stringify({ event: "calendar_write", app: REMY, op: "create" }));
      const created = activity({ app: REMY, text: said, undoable: false, verified: true });
      this.undos.keep(created.id, { tool: REMY_DELETE_EVENT, arguments: { id } });
      return created;
    }
    const { source: app } = await this.writable(made.calendar, apps, run, google);
    const route = app === "googlecalendar" ? google : undefined;
    const calendar = route ? made.calendar.slice(googleScope(route).length) : native(made.calendar);
    const execute = route?.run ?? run!;
    let partial = false;
    const there = byRemy || strict ? await CALENDAR_APPS[app].events(execute, calendar, made.start, made.start + (claim ? 1000 : 1), timeZone,
      undefined, claim && (() => { partial = true; }), Boolean(claim)).catch(() => {
      if (strict) throw new Refusal("Remy couldn't check that calendar for a copy, so it didn't add this.");
      return [];
    }) : [];
    if (claim && (partial || there.some(e => !Number.isFinite(e.start) || !Number.isFinite(e.end) || e.end <= e.start))) {
      throw new Refusal("Remy couldn't check all events for a copy, so it didn't add this.");
    }
    claim?.();
    if (there.some(same)) return already(app);
    const written = await CALENDAR_APPS[app].create(execute, calendar, made, timeZone);
    this.cache.drop(eventKey(app, route));
    console.log(JSON.stringify({ event: "calendar_write", app, op: "create" }));
    const item = activity({ app, text: said, undoable: false, ...proof(written.url) });
    if (written.id) this.undos.keep(item.id, { ...CALENDAR_APPS[app].remove(calendar, written.id), ...(route ? { tool: REMY_DELETE_GOOGLE_EVENT, account: route.account } : {}) });
    return item;
  }

  async update(apps: string[], run: Execute | undefined, event: unknown, timeZone: string, google?: GoogleCalendarRoute, guard?: (check: () => boolean) => void): Promise<ActivityItem> {
    const changed = checked(event);
    const said = (before?: number) => before !== undefined && before !== changed.start
      ? `Moved "${changed.title}" to ${when(changed.start, timeZone, changed.all_day, this.now())}` : `Updated "${changed.title}"`;
    if (changed.calendar === REMY) {
      const before = this.sql.exec("SELECT start_at FROM remy_events WHERE id = ?", changed.id).toArray()[0];
      if (!before) throw new Refusal("That event has gone; refresh the calendar.");
      this.sql.exec("UPDATE remy_events SET title = ?, start_at = ?, end_at = ?, all_day = ?, place = ?, link = ?, notes = ? WHERE id = ?",
        changed.title, changed.start, changed.end, changed.all_day ? 1 : 0, changed.place ?? null, changed.link ?? null, changed.notes ?? null, changed.id);
      console.log(JSON.stringify({ event: "calendar_write", app: REMY, op: "update" }));
      return activity({ app: REMY, text: said(Number(before.start_at)), undoable: false, verified: true });
    }
    const initial = this.cachedCopies(changed.id, eventKey(changed.calendar.split(":")[0], google));
    const target = await this.writable(changed.calendar, apps, run, google);
    const app = target.source;
    const route = app === "googlecalendar" ? google : undefined;
    const scope = route ? googleScope(route) : `${app}:`;
    const calendar = changed.calendar.slice(scope.length);
    const eventScope = route ? googleEventId(scope, "", target.default ? undefined : calendar) : scope;
    if (!changed.id.startsWith(eventScope)) throw new Refusal("That event isn't on that calendar.");
    const { current, copies } = this.cachedCopies(changed.id, eventKey(app, route), calendar);
    const before = current?.cached;
    if (app === "outlook" && copies.some(({ guests }) => guests)) throw new Refusal("That event has guests, and Outlook would email them about any change, so change it in Outlook.");
    const cold = route && !initial.copies.length && !copies.length;
    if ((route || app === "outlook") && !cold && (!current || !initial.current?.check())) throw new Refusal("Refresh the calendar first.");
    if (current) guard?.(initial.current?.check ?? current.check);
    const written = await CALENDAR_APPS[app].update(route?.run ?? run!, calendar, changed.id.slice(eventScope.length), changed, timeZone, copies, !!cold || (!before && maybeCut(changed)));
    this.cache.drop(eventKey(app, route));
    console.log(JSON.stringify({ event: "calendar_write", app, op: "update" }));
    return activity({ app, text: said(before?.start), undoable: false, ...proof(written.url) });
  }

  /** Deletes an event Remy made itself at once; any other event comes back as the question to ask, since a delete needs the person's yes. */
  remove(event: unknown, timeZone: string, google?: GoogleCalendarRoute): ActivityItem | Ask {
    const gone = checked(event);
    const said = `Deleted "${gone.title}" from your calendar`;
    const prompt = (name: string, note = "") => `${name}: delete "${gone.title}" on ${when(gone.start, timeZone, gone.all_day, this.now())}.${note} Should I go ahead?`;
    if (gone.calendar === REMY) {
      const row = this.sql.exec("SELECT by_remy FROM remy_events WHERE id = ?", gone.id).toArray()[0];
      if (!row) throw new Refusal("That event has gone; refresh the calendar.");
      if (Number(row.by_remy) === 1) {
        this.deleteOwn(gone.id);
        return activity({ app: REMY, text: said, undoable: false, verified: true });
      }
      return { prompt: prompt("Remy"), app: "Remy", action: { tool: REMY_DELETE_EVENT, arguments: { id: gone.id } }, receipt: { app: REMY, text: said, undoable: false, afterYes: true, verified: true } };
    }
    const app = gone.calendar.split(":")[0];
    const route = app === "googlecalendar" ? google : undefined;
    const scope = route ? googleScope(route) : `${app}:`;
    if (!CALENDAR_APPS[app] || route?.writable === false || !gone.calendar.startsWith(scope) || !gone.id.startsWith(scope)) {
      throw new Refusal("That event isn't on that calendar.");
    }
    const calendar = gone.calendar.slice(scope.length);
    const { current, copies } = this.cachedCopies(gone.id, eventKey(app, route), calendar);
    if ((route || copies.length) && !current) throw new Refusal("Refresh the calendar first.");
    const before = current?.cached;
    if (before && (before.title !== gone.title || before.start !== gone.start || before.end !== gone.end || !!before.all_day !== !!gone.all_day)) throw new Refusal("Refresh the calendar first.");
    const guests = before?.guests;
    if (!guests && copies.some((copy) => copy.guests)) throw new Refusal("Refresh the calendar first.");
    const eventId = route ? gone.id.slice(scope.length).replace(/^(?:p:|c:[^:]+:)/, "") : native(gone.id);
    const action = { ...CALENDAR_APPS[app].remove(calendar, eventId), ...(route ? { account: route.account } : {}) };
    this.reviewed.set(action, current?.check ?? (() => false));
    return {
      prompt: prompt(CALENDAR_APPS[app].name, guests ? " Outlook will tell its guests it's cancelled." : ""), app: CALENDAR_APPS[app].name,
      action,
      receipt: { app, text: said, undoable: false, afterYes: true, verified: false },
    };
  }

  /** Deletes one of Remy's own events; false if it had gone. */
  /** One of Remy's own events exactly as stored, every column, for a card's Undo to compare against. */
  ownRow(id: string): string | undefined {
    const row = this.sql.exec("SELECT * FROM remy_events WHERE id = ?", id).toArray()[0];
    return row ? JSON.stringify(row) : undefined;
  }

  /**
   * Whether an event a card added is still exactly as it made it. Only Remy's own events can be checked in full;
   * a provider's event can't be deleted on the condition that it's unchanged, so a card never offers to undo one.
   */
  unchanged(action: AppAction, made: CardMadeItem): boolean {
    return action.tool === REMY_DELETE_EVENT && made.row !== undefined && this.ownRow(String(action.arguments.id)) === made.row;
  }

  deleteOwn(id: string): boolean {
    const there = this.sql.exec("SELECT id FROM remy_events WHERE id = ?", id).toArray().length > 0;
    this.sql.exec("DELETE FROM remy_events WHERE id = ?", id);
    console.log(JSON.stringify({ event: "calendar_write", app: REMY, op: "delete" }));
    return there;
  }

  show(id: string, shown: boolean): void {
    if (id !== REMY && !id.startsWith(GOOGLE_VIEW) && !CALENDAR_APPS[id.slice(0, Math.max(id.indexOf(":"), 0))]) throw new Refusal("Remy can't show or hide that calendar.");
    this.sql.exec("INSERT OR REPLACE INTO calendar_shown (id, shown) VALUES (?, ?)", visibilityId(id), shown ? 1 : 0);
  }

  /** Forgets one app's cached reads, or every app's, and the prep threads when Gmail may have changed. */
  invalidate(app?: string, accountHash?: string): void {
    if (app === "googlecalendar" && accountHash) {
      this.cache.drop(`cal:googlecalendar:${accountHash}:`);
      this.cache.drop(`cal:googlecalendar:view:${accountHash}:`);
      this.cache.drop("cal:googlecalendar:calendars");
      this.cache.drop("cal:googlecalendar:events:");
      const prefix = `googlecalendar:${accountHash}:`;
      this.sql.exec("DELETE FROM calendar_shown WHERE substr(id, 1, ?) = ?", prefix.length, prefix);
      for (const scope of [prefix, `${GOOGLE_VIEW}${accountHash}:`]) {
        this.sql.exec("DELETE FROM calendar_prep WHERE substr(event, 1, ?) = ?", scope.length, scope);
      }
      return;
    }
    this.cache.drop(app ? `cal:${app}:` : "cal:");
    if (!app || app === "gmail") this.sql.exec("DELETE FROM calendar_prep");
    else if (app === "outlook" || app === "googlecalendar") this.sql.exec("DELETE FROM calendar_prep WHERE event LIKE ?", `${app}:%`);
  }

  private async writable(calendar: string, apps: string[], run?: Execute, google?: GoogleCalendarRoute): Promise<CalendarSource & { default?: boolean }> {
    const app = calendar.split(":")[0];
    if (!CALENDAR_APPS[app]) throw new Refusal("Remy can't reach that calendar.");
    if (!run || !apps.includes(app)) throw new Refusal(`Connect ${CALENDAR_APPS[app].name} first.`);
    const found = (await this.calendars(apps, run, false, google)).find((source) => source.id === calendar);
    if (!found) throw new Refusal("That calendar has gone; refresh the calendar.");
    if (!found.writable) throw new Refusal(`You can't change the "${found.name}" calendar.`);
    return found;
  }
}
