import type { Sql } from "./memory.ts";

/**
 * The Home window's quick actions: the commands the person keeps asking for,
 * learned from their own requests. A command qualifies once it's been asked
 * QUICK_ASKS times in QUICK_DAYS days and never asked for consent (nothing
 * that sends, pays, deletes or otherwise writes). Pins and removals are kept
 * per home; a removed command comes back only after QUICK_RETURN more asks.
 */
export const QUICK_ASKS = 3;
export const QUICK_DAYS = 30;
export const QUICK_RETURN = 10;
const QUICK_SHOWN = 12;
const DAY = 24 * 60 * 60 * 1000;

export interface QuickAction { text: string; count: number; pinned?: boolean }

/** A command as it's counted: lowercase, without punctuation or extra spaces. */
export const normalise = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}\s']/gu, " ").replace(/\s+/g, " ").trim();

export class Quick {
  constructor(private readonly sql: Sql, private readonly now: () => number = Date.now) {
    sql.exec("CREATE TABLE IF NOT EXISTS quick_asks (norm TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL, wrote INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS quick_prefs (norm TEXT PRIMARY KEY, pinned INTEGER NOT NULL DEFAULT 0, removed_at INTEGER)");
  }

  /** Counts one request; `wrote` when its turn asked for consent, which keeps the command out for good. */
  record(text: string, wrote: boolean): void {
    const norm = normalise(text);
    if (norm.length < 3 || norm.split(" ").length > 12) return;
    this.sql.exec("DELETE FROM quick_asks WHERE at < ?", this.now() - QUICK_DAYS * DAY);
    this.sql.exec("INSERT INTO quick_asks (norm, text, at, wrote) VALUES (?, ?, ?, ?)", norm, text.trim().slice(0, 120), this.now(), wrote ? 1 : 0);
  }

  items(): QuickAction[] {
    const since = this.now() - QUICK_DAYS * DAY;
    const prefs = new Map(this.sql.exec("SELECT norm, pinned, removed_at FROM quick_prefs").toArray()
      .map((row) => [String(row.norm), { pinned: Number(row.pinned) === 1, removed: row.removed_at === null ? undefined : Number(row.removed_at) }]));
    const counted = this.sql.exec(`SELECT norm, COUNT(*) AS count, MAX(wrote) AS wrote, MAX(at) AS last,
      (SELECT text FROM quick_asks AS latest WHERE latest.norm = quick_asks.norm ORDER BY at DESC LIMIT 1) AS text
      FROM quick_asks WHERE at >= ? GROUP BY norm`, since).toArray();
    return counted.flatMap((row): (QuickAction & { last: number })[] => {
      const pref = prefs.get(String(row.norm));
      if (Number(row.wrote) === 1) return [];
      if (pref?.removed !== undefined) {
        const again = Number(this.sql.exec("SELECT COUNT(*) AS n FROM quick_asks WHERE norm = ? AND at > ?", String(row.norm), pref.removed).toArray()[0]?.n ?? 0);
        if (again < QUICK_RETURN) return [];
      }
      if (!pref?.pinned && Number(row.count) < QUICK_ASKS) return [];
      return [{ text: String(row.text), count: Number(row.count), ...(pref?.pinned ? { pinned: true } : {}), last: Number(row.last) }];
    }).sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.count - a.count || b.last - a.last)
      .slice(0, QUICK_SHOWN).map(({ last, ...item }) => item);
  }

  /** Uncounts the requests the person deleted from the chat. */
  drop(texts: string[]): void {
    for (const text of texts) this.sql.exec("DELETE FROM quick_asks WHERE norm = ?", normalise(text));
  }

  pin(text: string, pinned: boolean): void {
    this.sql.exec("INSERT INTO quick_prefs (norm, pinned) VALUES (?, ?) ON CONFLICT (norm) DO UPDATE SET pinned = excluded.pinned", normalise(text), pinned ? 1 : 0);
  }

  remove(text: string): void {
    this.sql.exec("INSERT INTO quick_prefs (norm, pinned, removed_at) VALUES (?, 0, ?) ON CONFLICT (norm) DO UPDATE SET pinned = 0, removed_at = excluded.removed_at",
      normalise(text), this.now());
  }

  /** Forgets every counted request, as when the person forgets everything. */
  clear(): void {
    this.sql.exec("DELETE FROM quick_asks");
    this.sql.exec("DELETE FROM quick_prefs");
  }
}
