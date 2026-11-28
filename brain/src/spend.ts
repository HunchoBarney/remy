import { OWNER } from "./homes.ts";
import type { Sql } from "./memory.ts";

/** The beta's daily allowances, in cents: each tester's home, and every tester's home together. */
export interface Caps { home: number; all: number }
export const DEFAULT_CAPS: Caps = { home: 200, all: 2500 };

/** Why a model call was refused: the home's allowance, or the whole beta's. */
export type Refusal = "beta_daily_limit" | "beta_service_limit";

const KEEP_DAYS = 30;
const DAY = 24 * 60 * 60 * 1000;
const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10);

/** The caps from the Worker's vars, falling back to the defaults when one is missing or not a number. */
export function caps(env: { BETA_HOME_DAILY_CENTS?: string; BETA_DAILY_CENTS?: string }): Caps {
  const cents = (raw: string | undefined, fallback: number) => {
    const value = Number(raw);
    return raw !== undefined && raw.trim() !== "" && Number.isFinite(value) && value >= 0 ? value : fallback;
  };
  return { home: cents(env.BETA_HOME_DAILY_CENTS, DEFAULT_CAPS.home), all: cents(env.BETA_DAILY_CENTS, DEFAULT_CAPS.all) };
}

/**
 * What each home's model calls cost the brain today (UTC), so testers stay
 * inside the beta's allowances. The owner's home is counted but never
 * refused: jarvis-keys' own caps are his. A call already in flight when a
 * home crosses its cap still finishes, so a day can end a few cents over.
 */
export class Spend {
  constructor(private readonly sql: Sql) {
    sql.exec("CREATE TABLE IF NOT EXISTS spend (home TEXT NOT NULL, day TEXT NOT NULL, cents REAL NOT NULL, PRIMARY KEY (home, day))");
  }

  /** Whether the home may make another model call now; the refusal when it may not. */
  check(home: string, caps: Caps, now = Date.now()): Refusal | undefined {
    if (home === OWNER) return undefined;
    const day = utcDay(now);
    const all = Number(this.sql.exec("SELECT COALESCE(SUM(cents), 0) AS cents FROM spend WHERE day = ? AND home != ?", day, OWNER).toArray()[0]?.cents ?? 0);
    if (all >= caps.all) return "beta_service_limit";
    const own = Number(this.sql.exec("SELECT cents FROM spend WHERE home = ? AND day = ?", home, day).toArray()[0]?.cents ?? 0);
    return own >= caps.home ? "beta_daily_limit" : undefined;
  }

  /** Adds what one call cost to the home's day. */
  charge(home: string, cents: number, now = Date.now()): void {
    if (!(cents > 0)) return;
    this.sql.exec("DELETE FROM spend WHERE day < ?", utcDay(now - KEEP_DAYS * DAY));
    this.sql.exec("INSERT INTO spend (home, day, cents) VALUES (?, ?, ?) ON CONFLICT (home, day) DO UPDATE SET cents = cents + excluded.cents", home, utcDay(now), cents);
  }

  /** What each home spent per UTC day since `since`. */
  history(since: number): { home: string; day: string; cents: number }[] {
    return this.sql.exec("SELECT home, day, cents FROM spend WHERE day >= ?", utcDay(since)).toArray()
      .map((row) => ({ home: row.home as string, day: row.day as string, cents: Number(row.cents) }));
  }

  /** Today's counter for the owner: every tester together, his own home apart, and each home that spent, most first. */
  usage(caps: Caps, now = Date.now()): { day: string; caps: Caps; testers: number; owner: number; homes: { home: string; cents: number }[] } {
    const day = utcDay(now);
    const homes = this.sql.exec("SELECT home, cents FROM spend WHERE day = ? ORDER BY cents DESC", day).toArray()
      .map((row) => ({ home: row.home as string, cents: Math.round(Number(row.cents) * 100) / 100 }));
    const testers = homes.filter((row) => row.home !== OWNER).reduce((sum, row) => sum + row.cents, 0);
    return { day, caps, testers: Math.round(testers * 100) / 100, owner: homes.find((row) => row.home === OWNER)?.cents ?? 0, homes };
  }
}
