import type { Sql } from "./memory.ts";

const PLAN_CACHE_MS = 60 * 60 * 1000;

/** Words for the person when a calendar or task change can't be made; the window shows them as they are. */
export class Refusal extends Error {
  override name = "Refusal";
}

const providerPage = /^cal:(?:outlook(?::~[^~]+~)?|googlecalendar(?::~[^~]+~)?(?::(?:view:)?([^:]+))?):events:/;
type CachedRead = { checked_at?: number; started_at?: number; oldest_at?: number };
type ProviderPage = { at: number; order: number; value: CachedRead & { rows: unknown[]; incomplete?: boolean; carried_at?: number[]; pruned?: true; outdated?: true } };

/** Each read is reused for an hour by default. Keys start "<kind>:<app>:", so a write or a disconnect drops just that app. */
export class PlanCache {
  /** Bumped by every drop, so a read that started before it doesn't put back what was dropped. */
  private generation = 0;
  /** Bumped by the drops that are of more than events: an account came, went or changed. */
  private apps = 0;
  private readonly refreshing = new Map<string, Promise<unknown>>();
  private providerOrder = 0;
  private readonly observers = new Set<(prefix: string, range: string, order: number, page: ProviderPage["value"]) => void>();
  private readonly providerPages = new Map<string, ProviderPage>();
  private readonly providerTokens = new Map<string, symbol>();
  private readonly root: PlanCache;
  /** How long a read is reused, in ms. */
  readonly keeps = PLAN_CACHE_MS;

  /** `scope`: the accounts an agent was given. What was read with them is kept apart from what every account shows. */
  constructor(private readonly sql: Sql, private readonly now: () => number = Date.now, private readonly scope = "", shared?: PlanCache) {
    this.root = shared?.root ?? this;
    sql.exec("CREATE TABLE IF NOT EXISTS plan_cache (key TEXT PRIMARY KEY, at INTEGER NOT NULL, value TEXT NOT NULL)");
  }

  retireProviderPages(): void {
    for (const row of this.sql.exec("SELECT key FROM plan_cache WHERE substr(key, 1, 4) = 'cal:'").toArray()) {
      const key = String(row.key), match = providerPage.exec(key);
      if (!match || (match[1] && !/^[a-f0-9]{64}$/.test(match[1]))) continue;
      if (/^.+:(?:-?\d+:-?\d+(?::year)?|today:\d+-\d+)$/.test(key.slice(match[0].length))) this.forgetStored(key);
    }
  }

  private pruneProviderPages(now = this.now()): void {
    const cutoff = now - this.keeps;
    for (const [key, { at, order, value }] of this.root.providerPages) {
      if (at > cutoff) continue;
      const { checked_at, started_at = checked_at, rows, carried_at } = value;
      const fresh = started_at !== undefined && started_at > cutoff && carried_at?.length ? rows.slice(0, rows.length - carried_at.length) : [];
      if (fresh.length && started_at !== undefined) this.root.providerPages.set(key, { at: started_at, order, value: { rows: fresh, checked_at, started_at, oldest_at: started_at, incomplete: true, pruned: true, outdated: value.outdated } });
      else this.root.providerPages.delete(key);
    }
  }

  clearProviderPages(): void {
    this.root.generation++;
    this.root.apps++;
    this.root.providerPages.clear();
    this.root.providerTokens.clear();
    for (const key of this.root.refreshing.keys()) if (key.startsWith("cal:")) this.root.refreshing.delete(key);
  }

  expireCalendars(now = this.now()): void {
    this.pruneProviderPages(now);
    this.sql.exec("DELETE FROM plan_cache WHERE at <= ? AND substr(key, 1, 4) = 'cal:'", now - this.keeps);
  }

  providerCurrent(prefix: string) {
    const key = this.own(prefix);
    const token = this.root.providerTokens.get(key) ?? Symbol();
    this.root.providerTokens.set(key, token);
    const until = this.now() + this.keeps;
    return Object.assign(() => this.now() < until && this.root.providerTokens.get(key) === token, { until });
  }

  guard(): () => void {
    const started = this.root.generation;
    return () => {
      if (started !== this.root.generation) throw new Refusal("Your apps changed. Refresh and try again.");
    };
  }

  /** Runs a read again if a change to his events dropped what it was reading, so he isn't told to refresh what Remy can. A disconnect still ends it. */
  async settled<T>(read: (current: () => void) => Promise<T>): Promise<T> {
    for (let again = 2; ; again--) {
      const [started, apps] = [this.root.generation, this.root.apps];
      try { return await read(this.guard()); }
      catch (error) { if (!again || started === this.root.generation || apps !== this.root.apps) throw error; }
    }
  }

  private own(key: string): string {
    return this.scope ? key.replace(/^\w+:\w+/, `$&:~${this.scope}~`) : key;
  }

  observeProvider(observe: (prefix: string, range: string, order: number, page: ProviderPage["value"]) => void) {
    this.observers.add(observe);
    return () => this.observers.delete(observe);
  }

  outlookRead(calendar: string, from: number, to: number, today?: boolean, kind?: "year" | "duplicate" | "delete") {
    const prefix = `cal:outlook:events:${calendar}:`;
    const range = kind ? `${kind}:${from}:${to}` : today ? `today:${from}-${to}` : `${from}:${to}`;
    const order = ++this.root.providerOrder, apps = this.root.apps, until = this.now() + this.keeps;
    return (rows: unknown[]) => {
      if (!this.observers.size || apps !== this.root.apps || this.now() >= until) return;
      this.pruneProviderPages();
      const previous = kind ? undefined : this.root.providerPages.get(this.own(prefix + range));
      for (const observe of this.observers) {
        if (previous) observe(prefix, range, previous.order, previous.value);
        observe(prefix, range, order, { rows });
      }
    };
  }

  async read<T>(name: string, find: () => Promise<T>, ttl = PLAN_CACHE_MS, onSaved?: () => void, refresh?: (value: T) => boolean): Promise<T> {
    const key = this.own(name), provider = providerPage.test(key);
    const pending = this.root.refreshing.get(key);
    if (pending) return pending as Promise<T>;
    if (provider) {
      this.pruneProviderPages();
      const row = this.root.providerPages.get(key);
      if (row && this.now() - row.at < ttl && !refresh?.(row.value as T)) return row.value as T;
    } else {
      const row = this.sql.exec("SELECT at, value FROM plan_cache WHERE key = ?", key).toArray()[0];
      if (row && this.now() - Number(row.at) < ttl) {
        const cached = JSON.parse(String(row.value)) as T;
        if (!refresh?.(cached)) return cached;
      }
    }
    const started = this.root.generation;
    const order = provider ? ++this.root.providerOrder : 0;
    const work = find();
    if (refresh) this.root.refreshing.set(key, work);
    let value: T;
    try { value = await work; }
    finally { if (this.root.refreshing.get(key) === work) this.root.refreshing.delete(key); }
    if (started !== this.root.generation) return value;
    const now = this.now();
    const page = key.startsWith("cal:") ? value as CachedRead : undefined;
    const at = page?.oldest_at ?? page?.checked_at ?? now;
    if (provider) {
      this.pruneProviderPages(now);
      if (now - at >= this.keeps) return value;
      const later = this.root.providerPages.get(key);
      if (later && later.order > order) return later.value as T;
      this.root.providerPages.set(key, { at, order, value: value as ProviderPage["value"] });
    } else {
      this.expireCalendars(now);
      this.sql.exec("DELETE FROM plan_cache WHERE at < ? AND substr(key, 1, 3) != 'me:'", now - PLAN_CACHE_MS);
      if (now - at >= this.keeps) return value;
      this.sql.exec("INSERT OR REPLACE INTO plan_cache (key, at, value) VALUES (?, ?, ?)", key, at, JSON.stringify(value));
    }
    onSaved?.();
    return value;
  }

  /** What one read saved; provider pages are available only during their original hour. */
  saved<T>(name: string): T | undefined {
    const key = this.own(name);
    if (providerPage.test(key)) {
      this.pruneProviderPages();
      return this.root.providerPages.get(key)?.value as T | undefined;
    }
    const [row] = this.sql.exec("SELECT value FROM plan_cache WHERE key = ?", key).toArray();
    return row && JSON.parse(String(row.value)) as T;
  }

  private forgetStored(key: string): void {
    this.sql.exec("DELETE FROM plan_cache WHERE key = ?", key);
  }

  /** Forgets one read, so the next asks again. */
  forget(name: string): void {
    const key = this.own(name);
    if (providerPage.test(key)) this.root.providerPages.delete(key);
    else this.forgetStored(key);
  }

  /** Replaces what one read saved, and leaves its age. */
  rewrite(name: string, value: unknown): void {
    const key = this.own(name);
    if (providerPage.test(key)) {
      this.pruneProviderPages();
      const page = this.root.providerPages.get(key);
      if (page) {
        page.value = value as ProviderPage["value"];
        page.at = Math.min(page.at, page.value.oldest_at ?? page.at);
      }
    } else this.sql.exec("UPDATE plan_cache SET value = ? WHERE key = ?", JSON.stringify(value), key);
  }

  /** The cached keys and values whose keys start with `prefix`. */
  entries<T>(name: string): [string, T][] {
    const prefix = this.own(name);
    if (providerPage.test(prefix)) {
      this.pruneProviderPages();
      return [...this.root.providerPages].filter(([key]) => key.startsWith(prefix)).map(([key, page]) => [key, page.value as T]);
    }
    return this.sql.exec("SELECT key, value FROM plan_cache WHERE substr(key, 1, ?) = ?", prefix.length, prefix).toArray()
      .flatMap((row) => providerPage.test(String(row.key)) ? [] : [[String(row.key), JSON.parse(String(row.value)) as T] as [string, T]]);
  }

  /** The cached values whose keys start with `prefix`. */
  values<T>(name: string): T[] {
    return this.entries<T>(name).map(([, value]) => value);
  }

  /** Forgets what starts with `prefix`, and what any agent's accounts showed of that app. */
  drop(prefix: string): void {
    this.root.generation++;
    if (!prefix.includes(":events:")) this.root.apps++;
    this.root.refreshing.clear();
    const scoped = /^\w+:\w+/.exec(prefix)?.[0] ?? prefix;
    for (const start of [prefix, `${scoped}:~`]) {
      for (const key of this.root.providerTokens.keys()) if (key.startsWith(start)) this.root.providerTokens.delete(key);
      for (const key of this.root.providerPages.keys()) if (key.startsWith(start)) this.root.providerPages.delete(key);
      this.sql.exec("DELETE FROM plan_cache WHERE substr(key, 1, ?) = ?", start.length, start);
    }
  }
}
