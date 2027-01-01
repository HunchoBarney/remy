import { createHash } from "node:crypto";
import type { ActivityItem, AppAction } from "./apps.ts";
import type { Timed } from "./calendar-behind.ts";
import { DAY, FEED_CACHE_MS } from "./feed-core.ts";
import type { Sql } from "./memory.ts";

/** Words for the person when a calendar or task change can't be made; the window shows them as they are. */
export class Refusal extends Error {
  override name = "Refusal";
}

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

const calendarEvents = /^cal:(?:googlecalendar:(?:~[^~]*~:)?(?:(?:view:)?[^:]+:)?|outlook:(?:~[^~]*~:)?)events:/;
const calendarList = /^cal:.*:calendars(?::today)?$/;
const outlookEvent = /^cal:outlook:(?:~[^~]*~:)?events:/;
const legacyCalendarEvents = /^cal:(?:googlecalendar:(?:~[^~]*~:)?(?:(?:view:)?[0-9a-f]{64}:)?|outlook:(?:~[^~]*~:)?)events:[^]+:(?:\d+:\d+(?::year)?|today:\d+-\d+)$/;
type Evidence = { current?: string; until?: number; recheck: boolean; variants: string[] };
type OutlookWatch = {
  id: string; prefix: string; calendar: string; until: number;
  ranges: Map<string, string>;
};
export const eventDigest = (event: object) => createHash("sha256").update(JSON.stringify(event)).digest("hex");
export type EventPress = { watchOutlook(id: string, calendar: string): () => void;
  until: number; recheck: boolean; current(): boolean; match(digest: string): boolean };

type EventRead = { at: number; value: unknown };
class CalendarPages {
  readonly pages = new Map<string, EventRead>();
  readonly sources = new Map<string, { until: number }>();
  readonly refreshing = new Map<string, Promise<unknown>>();
  readonly reading = new Map<string, { started: number; saved: number; pending: number; seen?: Map<string, number> }>();
  generation = 0;
  resets = 0;
  outlook: string | false | undefined;
  readonly watching = new Set<OutlookWatch>();
  outlookRead = 0;
  outlookApplied = 0;
}

/** Each read is reused for FEED_CACHE_MS, like the feed's. Keys start "<kind>:<app>:", so a write or a disconnect drops just that app. */
export class PlanCache {
  /** Bumped by every drop, so a read that started before it doesn't put back what was dropped. */
  private generation = 0;
  /** Bumped by the drops that are of more than events: an account came, went or changed. */
  private apps = 0;
  private readonly refreshing = new Map<string, { work: Promise<unknown>; reset: number | undefined }>();
  /** How long a read is reused, in ms. */
  readonly keeps = FEED_CACHE_MS;

  private readonly calendarPages: CalendarPages;

  /** `scope`: the accounts an agent was given. What was read with them is kept apart from what every account shows. */
  constructor(private readonly sql: Sql, private readonly now: () => number = Date.now, private readonly scope = "", home?: PlanCache) {
    this.calendarPages = home?.calendarPages ?? new CalendarPages();
    sql.exec("CREATE TABLE IF NOT EXISTS plan_cache (key TEXT PRIMARY KEY, at INTEGER NOT NULL, value TEXT NOT NULL)");
  }

  retireLegacyCalendarEvents(): void {
    const rows = this.sql.exec("SELECT key FROM plan_cache WHERE key GLOB 'cal:googlecalendar:*' OR key GLOB 'cal:outlook:*'").toArray();
    for (const row of rows) {
      const key = String(row.key);
      if (legacyCalendarEvents.test(key)) this.sql.exec("DELETE FROM plan_cache WHERE key = ?", key);
    }
  }

  expireCalendarEvents(): void {
    const now = this.now(), cutoff = now - FEED_CACHE_MS;
    for (const watch of this.calendarPages.watching) if (watch.until <= now) this.calendarPages.watching.delete(watch);
    for (const [key, source] of this.calendarPages.sources) if (source.until <= now) this.calendarPages.sources.delete(key);
    for (const [key, page] of this.calendarPages.pages) {
      if (page.at > cutoff) continue;
      const mixed = page.value as Timed<unknown> | undefined;
      this.calendarPages.pages.delete(key);
      if (!mixed?.row_origins || mixed.read_at === undefined || mixed.read_at <= cutoff) continue;
      const { row_origins, read_at, checked_at, outdated } = mixed;
      const rows = mixed.rows.filter((_, i) => row_origins[i] === read_at);
      if (rows.length) this.calendarPages.pages.set(key, { at: read_at, value: { rows, incomplete: true, pruned: true, read_at, checked_at, outdated } });
    }
  }

  clearCalendarEvents(): void {
    this.calendarPages.generation++;
    this.calendarPages.resets++;
    this.calendarPages.sources.clear();
    this.calendarPages.watching.clear();
    this.calendarPages.pages.clear();
    this.calendarPages.refreshing.clear();
  }

  outlookInventory(): (account: string | false) => void {
    const pages = this.calendarPages, order = ++pages.outlookRead, resets = pages.resets;
    return (account) => {
      if (pages.resets !== resets || (order < pages.outlookApplied && pages.outlook !== account)) throw new Refusal("Your apps changed. Refresh and try again.");
      pages.outlookApplied = Math.max(order, pages.outlookApplied);
      this.outlookCalendarAccount(account);
    };
  }

  outlookCalendarAccount(account: string | false): void {
    const pages = this.calendarPages;
    if (pages.outlook === account) return;
    const first = pages.outlook === undefined;
    pages.outlook = account;
    if (first && ![...pages.pages.keys(), ...pages.refreshing.keys()].some((key) => outlookEvent.test(key))) return;
    pages.sources.delete("cal:outlook:events:");
    pages.generation++;
    pages.refreshing.clear();
    for (const key of pages.pages.keys()) if (outlookEvent.test(key)) pages.pages.delete(key);
  }

  eventCurrent(prefix: string, until: number): () => boolean {
    const { sources } = this.calendarPages;
    const source = sources.get(prefix) ?? { until };
    if (until > source.until) source.until = until;
    sources.set(prefix, source);
    return () => this.now() < until && sources.get(prefix) === source;
  }

  outlookView(name: string, prefix: string) {
    if (!outlookEvent.test(prefix)) return;
    const pages = this.calendarPages, key = this.own(name), reads = pages.reading.get(key);
    if (!reads) return;
    const order = reads.started, account = pages.outlook;
    return (rows: { id: string }[]) => {
      if (account !== pages.outlook) return;
      if (reads.pending > 1) {
        const seen = reads.seen ??= new Map<string, number>();
        for (const { id } of rows) if ((seen.get(id) ?? 0) < order) seen.set(id, order);
      }
      for (const watch of pages.watching) {
        if (watch.prefix !== prefix || watch.until <= this.now() || (reads.seen?.get(watch.id) ?? 0) > order) continue;
        const copies = rows.filter((row) => row.id === watch.id).map(eventDigest);
        if (!copies.length) continue;
        const digest = copies.every((value) => value === copies[0]) ? watch.calendar + ":" + copies[0] : "";
        watch.ranges.set(key, digest);
      }
    };
  }

  press(prefix: string, read: () => Evidence): EventPress {
    const first = read(), until = first.until ?? this.now() + this.keeps;
    const valid = this.eventCurrent(prefix, until);
    const ranges: OutlookWatch["ranges"] = new Map();
    const watchOutlook = (id: string, calendar: string) => {
      const watch = { id, prefix: prefix + calendar + ":", calendar, until, ranges };
      this.calendarPages.watching.add(watch);
      return () => { this.calendarPages.watching.delete(watch); };
    };
    let expected = first.current ?? first.variants[0];
    const current = () => {
      if (!valid()) return false;
      if (expected) for (const digest of ranges.values()) if (digest !== expected) return false;
      const next = read();
      if (first.current) return next.current === expected && next.variants.every((value) => first.variants.includes(value));
      if (!first.recheck || (!next.current && !next.recheck)) return false;
      expected ??= next.variants[0];
      return first.variants.every((value) => value === expected) && next.variants.every((value) => value === expected);
    };
    return { until, current, watchOutlook, recheck: first.recheck, match(digest) {
      expected ??= digest;
      return expected === digest && current();
    } };
  }

  guard(press?: EventPress): () => void {
    const started = this.generation, events = this.calendarPages.generation;
    return () => {
      if (press ? !press.current() : started !== this.generation || events !== this.calendarPages.generation) throw new Refusal("Your apps changed. Refresh and try again.");
    };
  }

  /** Runs a read again if a change to his events dropped what it was reading, so he isn't told to refresh what Remy can. A disconnect still ends it. */
  async settled<T>(read: (current: () => void) => Promise<T>): Promise<T> {
    for (let again = 2; ; again--) {
      const [started, apps, events, resets] = [this.generation, this.apps, this.calendarPages.generation, this.calendarPages.resets];
      try { return await read(this.guard()); }
      catch (error) {
        if (!again || (started === this.generation && events === this.calendarPages.generation) || apps !== this.apps || resets !== this.calendarPages.resets) throw error;
      }
    }
  }

  private own(key: string): string {
    return this.scope ? key.replace(/^\w+:\w+/, `$&:~${this.scope}~`) : key;
  }

  async read<T>(name: string, find: () => Promise<T>, ttl = FEED_CACHE_MS, onSaved?: () => void, refresh?: (value: T) => boolean): Promise<T> {
    const key = this.own(name);
    if (calendarEvents.test(key)) return this.readCalendarPage(key, find, ttl, onSaved, refresh);
    const reset = calendarList.test(key) ? this.calendarPages.resets : undefined;
    const pending = this.refreshing.get(key);
    if (pending && pending.reset === reset) return pending.work as Promise<T>;
    const row = this.sql.exec("SELECT at, value FROM plan_cache WHERE key = ?", key).toArray()[0];
    if (row && this.now() - Number(row.at) < ttl) {
      const cached = JSON.parse(String(row.value)) as T;
      if (!refresh?.(cached)) return cached;
    }
    const started = this.generation;
    const work = find();
    if (refresh) this.refreshing.set(key, { work, reset });
    let value: T;
    try { value = await work; }
    finally { if (this.refreshing.get(key)?.work === work) this.refreshing.delete(key); }
    if (reset !== undefined && reset !== this.calendarPages.resets) throw new Refusal("Your apps changed. Refresh and try again.");
    if (started !== this.generation) return value;
    const now = this.now(), cutoff = now - FEED_CACHE_MS;
    const at = key.startsWith("cal:") ? this.pageTime(value, now) : now;
    this.sql.exec("DELETE FROM plan_cache WHERE at < ? AND substr(key, 1, 3) != 'me:'", cutoff);
    if (at <= cutoff) return value;
    this.sql.exec("INSERT OR REPLACE INTO plan_cache (key, at, value) VALUES (?, ?, ?)", key, at, JSON.stringify(value));
    onSaved?.();
    return value;
  }

  private async readCalendarPage<T>(key: string, find: () => Promise<T>, ttl: number, onSaved?: () => void, refresh?: (value: T) => boolean): Promise<T> {
    this.expireCalendarEvents();
    const { pages, refreshing, reading } = this.calendarPages;
    const outlookKey = outlookEvent.test(key);
    const provider = outlookKey ? "outlook" : "googlecalendar";
    const grants = this.scope.split(",").filter((grant) => grant.startsWith(provider + "="));
    const bound = !this.scope || (grants.length === 1 && grants[0] !== provider + "=");
    const reusable = bound && (!outlookKey || this.calendarPages.outlook !== false);
    const pending = reusable ? refreshing.get(key) : undefined;
    if (pending) return pending as Promise<T>;
    const cached = reusable ? pages.get(key) : undefined;
    if (cached && this.now() - cached.at < ttl && !refresh?.(cached.value as T)) return cached.value as T;
    const { outlook, generation, resets } = this.calendarPages;
    const reads = reading.get(key) ?? { started: 0, saved: 0, pending: 0 };
    reading.set(key, reads);
    reads.pending++;
    const order = ++reads.started, started = this.now();
    const work = (async () => {
      const value = await find();
      if (resets !== this.calendarPages.resets || (outlookKey && outlook !== this.calendarPages.outlook)) {
        throw new Refusal("Your apps changed. Refresh and try again.");
      }
      const cutoff = this.now() - FEED_CACHE_MS;
      const at = this.pageTime(value, started);
      if (at <= cutoff) throw new Error("Calendar read expired");
      if (reusable && generation === this.calendarPages.generation) {
        if (order < reads.saved) {
          this.expireCalendarEvents();
          const latest = pages.get(key);
          if (!latest) throw new Refusal("Refresh the calendar first.");
          return latest.value as T;
        }
        reads.saved = order;
        pages.set(key, { at, value });
        onSaved?.();
      }
      return value;
    })();
    if (refresh && reusable) refreshing.set(key, work);
    try { return await work; }
    finally {
      if (refreshing.get(key) === work) refreshing.delete(key);
      if (--reads.pending === 0) reading.delete(key);
    }
  }

  private pageTime(value: unknown, at: number): number {
    return value && typeof value === "object" && "oldest_at" in value && typeof value.oldest_at === "number"
      ? Math.min(value.oldest_at, at) : at;
  }

  /** What one read saved. Provider pages are available only while fresh. */
  saved<T>(name: string): T | undefined {
    const key = this.own(name);
    if (calendarEvents.test(key)) {
      this.expireCalendarEvents();
      return this.calendarPages.pages.get(key)?.value as T | undefined;
    }
    const [row] = this.sql.exec("SELECT value FROM plan_cache WHERE key = ?", key).toArray();
    return row && JSON.parse(String(row.value)) as T;
  }

  /** Forgets one read, so the next asks again. */
  forget(name: string): void {
    const key = this.own(name);
    if (calendarEvents.test(key)) this.calendarPages.pages.delete(key);
    else this.sql.exec("DELETE FROM plan_cache WHERE key = ?", key);
  }

  /** Replaces what one read saved, and leaves its age. */
  rewrite(name: string, value: unknown): void {
    const key = this.own(name);
    if (calendarEvents.test(key)) {
      this.expireCalendarEvents();
      const old = this.calendarPages.pages.get(key);
      if (old) {
        const at = this.pageTime(value, old.at);
        if (at <= this.now() - FEED_CACHE_MS) this.calendarPages.pages.delete(key);
        else this.calendarPages.pages.set(key, { at, value });
      }
    } else this.sql.exec("UPDATE plan_cache SET value = ? WHERE key = ?", JSON.stringify(value), key);
  }

  /** The cached keys and values whose keys start with `prefix`. */
  entries<T>(name: string): [string, T][] {
    const prefix = this.own(name);
    if (calendarEvents.test(prefix)) {
      this.expireCalendarEvents();
      return [...this.calendarPages.pages].filter(([key]) => key.startsWith(prefix)).map(([key, page]) => [key, page.value as T]);
    }
    return this.sql.exec("SELECT key, value FROM plan_cache WHERE substr(key, 1, ?) = ?", prefix.length, prefix).toArray().filter(({ key }) => !calendarEvents.test(String(key)))
      .map((row) => [String(row.key), JSON.parse(String(row.value)) as T]);
  }

  /** The cached values whose keys start with `prefix`. */
  values<T>(name: string): T[] {
    const prefix = this.own(name);
    if (calendarEvents.test(prefix)) return this.entries<T>(name).map(([, value]) => value);
    return this.sql.exec("SELECT key, value FROM plan_cache WHERE substr(key, 1, ?) = ?", prefix.length, prefix).toArray()
      .filter(({ key }) => !calendarEvents.test(String(key))).map((row) => JSON.parse(String(row.value)) as T);
  }

  /** Forgets what starts with `prefix`, and what any agent's accounts showed of that app. */
  drop(prefix: string): void {
    this.generation++;
    if (!prefix.includes(":events:")) this.apps++;
    this.refreshing.clear();
    const scoped = /^\w+:\w+/.exec(prefix)?.[0] ?? prefix;
    const starts = [prefix, `${scoped}:~`];
    if (prefix.startsWith("cal:")) {
      const { pages, refreshing, sources } = this.calendarPages;
      for (const source of sources.keys()) if (source.startsWith(prefix)) sources.delete(source);
      this.calendarPages.generation++;
      if (!prefix.includes(":events:")) this.calendarPages.resets++;
      refreshing.clear();
      for (const key of pages.keys()) if (key.replace(/^(cal:\w+:)~[^~]*~:/, "$1").startsWith(prefix)) pages.delete(key);
    }
    if (!calendarEvents.test(prefix)) for (const start of starts) {
      this.sql.exec("DELETE FROM plan_cache WHERE substr(key, 1, ?) = ?", start.length, start);
    }
  }
}
