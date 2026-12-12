import type { AppStatus } from "./apps.ts";
import type { Sql } from "./memory.ts";

/**
 * Composio's whole catalog for the Home window's app browser: about 1,900
 * toolkits, fetched in one go once a day and kept in the Directory's SQLite,
 * so every home shares one copy. Search, categories and paging happen here.
 */

/** One toolkit as the app browser shows it; `status` only when the home has an account for it. */
export interface CatalogApp {
  slug: string;
  name: string;
  logo?: string;
  description?: string;
  /** Category ids. */
  categories: string[];
  /** managed: apps.connect opens a sign-in; none: needs no sign-in; unavailable: needs its own OAuth app, which Remy doesn't have. */
  auth: "managed" | "none" | "unavailable";
  status?: AppStatus["status"];
}

/** `ready` keeps only the apps Remy can use now: a managed sign-in or none needed. */
export interface CatalogRequest { query?: string; category?: string; cursor?: string; limit?: number; ready?: boolean }

export interface CatalogPage {
  apps: CatalogApp[];
  total: number;
  next?: string;
  /** Only on a first page: each category with how many apps match the query in it. */
  categories?: { id: string; name: string; count: number }[];
}

export const CATALOG_TTL_MS = 24 * 60 * 60 * 1000;
export const CATALOG_PAGE = 60;
const CATALOG_MAX = 200;
const API = "https://backend.composio.dev/api/v3.1";
/** Composio's own toolkit, the meta tools Remy never offers; it isn't an app a person connects. */
const COMPOSIO_ITSELF = "composio";

interface Kit {
  slug: string;
  name: string;
  no_auth?: boolean;
  composio_managed_auth_schemes?: string[];
  meta?: { logo?: string; description?: string; categories?: { id?: string; name?: string }[] };
}

export class Catalog {
  private refreshing?: Promise<void>;

  constructor(
    private readonly sql: Sql,
    private readonly apiKey: string | undefined,
    private readonly send: typeof fetch = (input, init) => fetch(input, init),
    private readonly now: () => number = Date.now,
  ) {
    sql.exec(`CREATE TABLE IF NOT EXISTS catalog (slug TEXT PRIMARY KEY, rank INTEGER NOT NULL, name TEXT NOT NULL, logo TEXT,
      description TEXT, categories TEXT NOT NULL, auth TEXT NOT NULL)`);
    sql.exec("CREATE TABLE IF NOT EXISTS catalog_categories (id TEXT PRIMARY KEY, name TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS catalog_fetched (one INTEGER PRIMARY KEY CHECK (one = 1), at INTEGER NOT NULL)");
  }

  /** One page of the catalog for `request`, with the home's account states in `statuses`. */
  async page(request: CatalogRequest, statuses: Record<string, AppStatus["status"]>): Promise<CatalogPage> {
    await this.fresh();
    const query = String(request.query ?? "").trim().toLowerCase();
    const category = String(request.category ?? "");
    const limit = Math.min(Math.max(Math.floor(Number(request.limit) || CATALOG_PAGE), 1), CATALOG_MAX);
    const start = Math.max(Number.parseInt(String(request.cursor ?? "0"), 10) || 0, 0);
    const matched = this.sql.exec("SELECT slug, rank, name, logo, description, categories, auth FROM catalog ORDER BY rank").toArray()
      .map((row) => {
        const app: CatalogApp = {
          slug: String(row.slug), name: String(row.name), categories: JSON.parse(String(row.categories)) as string[], auth: row.auth as CatalogApp["auth"],
          ...(row.logo ? { logo: String(row.logo) } : {}), ...(row.description ? { description: String(row.description) } : {}),
          ...(statuses[String(row.slug)] ? { status: statuses[String(row.slug)] } : {}),
        };
        const name = app.name.toLowerCase();
        const score = !query ? 0 : name.startsWith(query) || app.slug.startsWith(query) ? 0
          : name.includes(query) || app.slug.includes(query) ? 1 : app.description?.toLowerCase().includes(query) ? 2 : -1;
        return { app, score, rank: Number(row.rank) };
      })
      .filter((entry) => entry.app.slug.toLowerCase() !== "whoop" && entry.score >= 0 && (request.ready !== true || entry.app.auth !== "unavailable"))
      .sort((a, b) => a.score - b.score || Number(!a.app.status) - Number(!b.app.status) || a.rank - b.rank);
    const inCategory = category ? matched.filter((entry) => entry.app.categories.includes(category)) : matched;
    const apps = inCategory.slice(start, start + limit).map((entry) => entry.app);
    const counts = new Map<string, number>();
    for (const { app } of matched) for (const id of app.categories) counts.set(id, (counts.get(id) ?? 0) + 1);
    return {
      apps, total: inCategory.length,
      ...(start + limit < inCategory.length ? { next: String(start + limit) } : {}),
      ...(request.cursor ? {} : {
        categories: this.sql.exec("SELECT id, name FROM catalog_categories").toArray()
          .map((row) => ({ id: String(row.id), name: String(row.name), count: counts.get(String(row.id)) ?? 0 }))
          .filter((entry) => entry.count > 0).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
      }),
    };
  }

  /** Fetches the catalog when it's missing or a day old; a failed refresh keeps the old copy. */
  private async fresh(): Promise<void> {
    const at = Number(this.sql.exec("SELECT at FROM catalog_fetched").toArray()[0]?.at ?? 0);
    if (at && this.now() - at < CATALOG_TTL_MS) return;
    this.refreshing ??= this.fetchAll().finally(() => { this.refreshing = undefined; });
    try {
      await this.refreshing;
    } catch (error) {
      console.error(JSON.stringify({ event: "catalog_failed", status: (error as { status?: number }).status ?? null }));
      if (!at) throw error;
    }
  }

  private async fetchAll(): Promise<void> {
    if (!this.apiKey) throw new Error("Composio isn't set up");
    const kits: Kit[] = [];
    let cursor = "";
    for (let page = 0; page < 10; page++) {
      const reply = await this.send(`${API}/toolkits?sort_by=usage&limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, { headers: { "x-api-key": this.apiKey } });
      if (!reply.ok) throw Object.assign(new Error(`Composio answered ${reply.status} to /toolkits`), { status: reply.status });
      const { items = [], next_cursor } = (await reply.json()) as { items?: Kit[]; next_cursor?: string | null };
      kits.push(...items.filter((kit) => kit?.slug && kit.slug !== COMPOSIO_ITSELF));
      if (!next_cursor || !items.length) break;
      cursor = next_cursor;
    }
    if (!kits.length) throw new Error("Composio listed no toolkits");
    const categories = new Map<string, string>();
    this.sql.exec("DELETE FROM catalog");
    kits.forEach((kit, rank) => {
      const ids = (kit.meta?.categories ?? []).filter((c) => c.id).map((c) => { categories.set(String(c.id), String(c.name ?? c.id)); return String(c.id); });
      this.sql.exec("INSERT OR REPLACE INTO catalog (slug, rank, name, logo, description, categories, auth) VALUES (?, ?, ?, ?, ?, ?, ?)",
        kit.slug, rank, kit.name || kit.slug, kit.meta?.logo ?? "", (kit.meta?.description ?? "").slice(0, 300), JSON.stringify(ids),
        kit.no_auth ? "none" : kit.composio_managed_auth_schemes?.length ? "managed" : "unavailable");
    });
    this.sql.exec("DELETE FROM catalog_categories");
    for (const [id, name] of categories) this.sql.exec("INSERT INTO catalog_categories (id, name) VALUES (?, ?)", id, name);
    this.sql.exec("INSERT OR REPLACE INTO catalog_fetched (one, at) VALUES (1, ?)", this.now());
  }
}
