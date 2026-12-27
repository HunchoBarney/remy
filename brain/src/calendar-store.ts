import type { ActivityItem, AppAction } from "./apps.ts";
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
    sql.exec("UPDATE plan_cache SET at = json_extract(value, '$.oldest_at') WHERE key GLOB 'cal:*:events:*:today:*' AND json_extract(value, '$.oldest_at') < at");
    this.expireCalendarEvents();
  }

  expireCalendarEvents(): void {
    this.sql.exec("DELETE FROM plan_cache WHERE key GLOB 'cal:*:events:*' AND at <= ?", this.now() - FEED_CACHE_MS);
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
    const now = this.now(), cutoff = now - FEED_CACHE_MS;
    const at = key.startsWith("cal:") && value && typeof value === "object" && "oldest_at" in value && typeof value.oldest_at === "number"
      ? Math.min(value.oldest_at, now) : now;
    this.sql.exec("DELETE FROM plan_cache WHERE (at < ? AND substr(key, 1, 3) != 'me:') OR (at = ? AND key GLOB 'cal:*:events:*')", cutoff, cutoff);
    if (at <= cutoff) return value;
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
