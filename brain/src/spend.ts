import { OWNER } from "./homes.ts";
import type { Sql } from "./memory.ts";
import { type Plan, PLANS, isPlan, SPEED_TIERS, ULTRAFAST_SHARE } from "./plans.ts";

/** The beta's daily allowances, in cents: each tester's home, and every tester's home together. */
export interface Caps { home: number; all: number }
export const DEFAULT_CAPS: Caps = { home: 200, all: 2500 };

/** Why a model call was refused: the home's beta allowance, the whole beta's, or its plan's month. */
export type Refusal = "beta_daily_limit" | "beta_service_limit" | "plan_monthly_limit";

/** A paid home's month so far (src/plans.ts): the one read the owner's dashboard and the home itself use. */
export interface PlanUsage {
  plan: Plan;
  month: string;
  budget: { cents: number; limit: number };
  today: { cents: number; guard: number };
  /** What faster processing added over Standard today, against the day's speed allowance. */
  speed: { cents: number; allowance: number };
  /** Big jobs this month (src/plans.ts TASK_STEPS), for analytics only. */
  tasks: number;
  /** The share of the month's budget used, 0 to 100; the Home adds Live minutes for what the person sees. */
  percent: number;
}


/** The paid services a home calls besides the model, each metered per home. */
export type Service = "composio" | "supermemory";
/**
 * What one call costs the brain, in cents, charged to the home's day with its model calls: Composio bills $0.0003 a
 * tool call (README), and Supermemory $0.10 per 1,000 operations (its searches cost less, its document writes more:
 * INGEST_CENTS_PER_CHAR).
 */
export const CALL_CENTS: Record<Service, number> = { composio: 0.03, supermemory: 0.01 };
/** What Supermemory bills to take in a document beyond the call: $0.005 per 1,000 tokens of text, at about 4 characters a token. */
export const INGEST_CENTS_PER_CHAR = 0.5 / 1000 / 4;
/** Calls a home may make to each service in a UTC day, a backstop under the cents caps: a tester's, and the owner's, whose cents aren't capped. */
export const CALLS_PER_DAY: Record<Service, { home: number; owner: number }> = {
  composio: { home: 3000, owner: 20000 },
  supermemory: { home: 2000, owner: 20000 },
};
export type CallRefusal = Refusal | "calls_daily_limit";

/** Long enough to sum the month so far. */
const KEEP_DAYS = 62;
const DAY = 24 * 60 * 60 * 1000;
const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10);
const utcMonth = (now: number) => utcDay(now).slice(0, 7);
const round = (cents: number) => Math.round(cents * 100) / 100;

/** The caps from the Worker's vars, falling back to the defaults when one is missing or not a number. */
export function caps(env: { BETA_HOME_DAILY_CENTS?: string; BETA_DAILY_CENTS?: string }): Caps {
  const cents = (raw: string | undefined, fallback: number) => {
    const value = Number(raw);
    return raw !== undefined && raw.trim() !== "" && Number.isFinite(value) && value >= 0 ? value : fallback;
  };
  return { home: cents(env.BETA_HOME_DAILY_CENTS, DEFAULT_CAPS.home), all: cents(env.BETA_DAILY_CENTS, DEFAULT_CAPS.all) };
}

/**
 * What each home's model calls cost the brain each day (UTC), so testers stay
 * inside the beta's allowances and paid homes inside their plan's month, with
 * their speed for the day (src/plans.ts). The owner's home is counted but never
 * refused: jarvis-keys' own caps are his. A call already in flight when a home
 * crosses its cap still finishes, so a day can end a few cents over.
 */
export class Spend {
  constructor(private readonly sql: Sql) {
    sql.exec("CREATE TABLE IF NOT EXISTS spend (home TEXT NOT NULL, day TEXT NOT NULL, cents REAL NOT NULL, PRIMARY KEY (home, day))");
    sql.exec("CREATE TABLE IF NOT EXISTS calls (home TEXT NOT NULL, day TEXT NOT NULL, service TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (home, day, service))");
    sql.exec("CREATE TABLE IF NOT EXISTS plans (account TEXT PRIMARY KEY, plan TEXT NOT NULL, at INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS tasks (home TEXT NOT NULL, month TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (home, month))");
    sql.exec("CREATE TABLE IF NOT EXISTS notices (home TEXT NOT NULL, month TEXT NOT NULL, PRIMARY KEY (home, month))");
    sql.exec("CREATE TABLE IF NOT EXISTS speed (home TEXT NOT NULL, day TEXT NOT NULL, cents REAL NOT NULL, PRIMARY KEY (home, day))");
  }

  /** The plan an account's home is on; null for the beta's caps or the owner. */
  plan(home: string): Plan | null {
    const plan = this.sql.exec("SELECT plan FROM plans WHERE account = ?", home).toArray()[0]?.plan;
    return isPlan(plan) ? plan : null;
  }

  /** Puts an account on a plan, or back on the beta's caps with null. */
  setPlan(account: string, plan: Plan | null, now = Date.now()): void {
    if (plan) this.sql.exec("INSERT INTO plans (account, plan, at) VALUES (?, ?, ?) ON CONFLICT (account) DO UPDATE SET plan = excluded.plan, at = excluded.at", account, plan, now);
    else this.sql.exec("DELETE FROM plans WHERE account = ?", account);
  }

  /**
   * Whether the home may make another model call now; the refusal when it may not. A `hold` is charged at once when
   * it may, so calls checked at the same time can't all pass under the cap; the call's charge settles it.
   */
  check(home: string, caps: Caps, hold = 0, now = Date.now()): Refusal | undefined {
    const refused = this.refusal(home, caps, now);
    if (!refused) this.charge(home, hold, now);
    return refused;
  }

  /**
   * The faster tier a paid home's next waited-on call may run on: Ultrafast while its day's speed allowance is under
   * ULTRAFAST_SHARE used, then Fast until it's all used; undefined (Standard) after that, past the daily guard, or for
   * a home on no plan.
   */
  speedTier(home: string, now = Date.now()): string | undefined {
    const used = this.planUsage(home, now);
    if (!used || used.today.cents >= used.today.guard || used.budget.cents >= used.budget.limit) return undefined;
    if (used.speed.cents < used.speed.allowance * ULTRAFAST_SHARE) return SPEED_TIERS.first;
    return used.speed.cents < used.speed.allowance ? SPEED_TIERS.then : undefined;
  }

  private refusal(home: string, caps: Caps, now: number): Refusal | undefined {
    if (home === OWNER) return undefined;
    const day = utcDay(now);
    const plan = this.plan(home);
    if (plan) return this.planUsage(home, now)!.budget.cents >= PLANS[plan].monthCents ? "plan_monthly_limit" : undefined;
    const all = Number(this.sql.exec("SELECT COALESCE(SUM(cents), 0) AS cents FROM spend WHERE day = ? AND home != ? AND home NOT IN (SELECT account FROM plans)", day, OWNER).toArray()[0]?.cents ?? 0);
    if (all >= caps.all) return "beta_service_limit";
    const own = Number(this.sql.exec("SELECT cents FROM spend WHERE home = ? AND day = ?", home, day).toArray()[0]?.cents ?? 0);
    return own >= caps.home ? "beta_daily_limit" : undefined;
  }

  /**
   * Takes up to `count` of the home's calls to `service` for today, charging their cents now: how many it got, and
   * why it got fewer. Refused like a model call once the home or the beta is over its cents, or once the home has made
   * its CALLS_PER_DAY.
   */
  take(home: string, service: Service, count: number, caps: Caps, now = Date.now()): { granted: number; refused?: CallRefusal } {
    const refused = this.refusal(home, caps, now);
    if (refused) return { granted: 0, refused };
    const day = utcDay(now);
    const made = Number(this.sql.exec("SELECT count FROM calls WHERE home = ? AND day = ? AND service = ?", home, day, service).toArray()[0]?.count ?? 0);
    const granted = Math.max(0, Math.min(count, CALLS_PER_DAY[service][home === OWNER ? "owner" : "home"] - made));
    if (!granted) return { granted, refused: "calls_daily_limit" };
    this.sql.exec("DELETE FROM calls WHERE day < ?", utcDay(now - KEEP_DAYS * DAY));
    this.sql.exec("INSERT INTO calls (home, day, service, count) VALUES (?, ?, ?, ?) ON CONFLICT (home, day, service) DO UPDATE SET count = count + excluded.count",
      home, day, service, granted);
    this.charge(home, granted * CALL_CENTS[service], now);
    return { granted };
  }

  /** A paid home's request ended: counts it when it was a big job (analytics only), and returns its month so far. */
  finished(home: string, task: boolean, now = Date.now()): PlanUsage | undefined {
    if (!this.plan(home)) return undefined;
    if (task) {
      this.sql.exec("DELETE FROM tasks WHERE month < ?", utcMonth(now - KEEP_DAYS * DAY));
      this.sql.exec("INSERT INTO tasks (home, month, count) VALUES (?, ?, 1) ON CONFLICT (home, month) DO UPDATE SET count = count + 1", home, utcMonth(now));
    }
    return this.planUsage(home, now);
  }

  /** Whether the home's usage notice is still to be shown this month; marks it shown. */
  notice(home: string, now = Date.now()): boolean {
    const month = utcMonth(now);
    if (this.sql.exec("SELECT 1 FROM notices WHERE home = ? AND month = ?", home, month).toArray().length) return false;
    this.sql.exec("DELETE FROM notices WHERE month < ?", utcMonth(now - KEEP_DAYS * DAY));
    this.sql.exec("INSERT INTO notices (home, month) VALUES (?, ?)", home, month);
    return true;
  }

  /** A paid home's month so far against its plan; undefined for a home on no plan. */
  planUsage(home: string, now = Date.now()): PlanUsage | undefined {
    const plan = this.plan(home);
    if (!plan) return undefined;
    const limits = PLANS[plan];
    const month = utcMonth(now);
    const day = utcDay(now);
    const tasks = Number(this.sql.exec("SELECT count FROM tasks WHERE home = ? AND month = ?", home, month).toArray()[0]?.count ?? 0);
    const cents = Number(this.sql.exec("SELECT COALESCE(SUM(cents), 0) AS cents FROM spend WHERE home = ? AND day LIKE ?", home, `${month}-%`).toArray()[0]?.cents ?? 0);
    const today = Number(this.sql.exec("SELECT cents FROM spend WHERE home = ? AND day = ?", home, day).toArray()[0]?.cents ?? 0);
    const speed = Number(this.sql.exec("SELECT cents FROM speed WHERE home = ? AND day = ?", home, day).toArray()[0]?.cents ?? 0);
    return {
      plan, month, budget: { cents: round(cents), limit: limits.monthCents }, today: { cents: round(today), guard: limits.dayCents },
      speed: { cents: round(speed), allowance: limits.speedCents }, tasks,
      percent: Math.min(100, Math.max(0, Math.round(limits.monthCents > 0 ? (100 * cents) / limits.monthCents : 100))),
    };
  }

  /**
   * Charges a model call's cost to today and gives its hold back to the day it was taken, so a call over midnight UTC
   * leaves neither day wrong. `premium`, what its faster tier added over Standard, is spent from today's speed allowance.
   */
  settle(home: string, cents: number, hold: number, heldAt: number, now = Date.now(), premium = 0): void {
    if (premium > 0) {
      this.sql.exec("DELETE FROM speed WHERE day < ?", utcDay(now - KEEP_DAYS * DAY));
      this.sql.exec("INSERT INTO speed (home, day, cents) VALUES (?, ?, ?) ON CONFLICT (home, day) DO UPDATE SET cents = cents + excluded.cents", home, utcDay(now), premium);
    }
    if (utcDay(heldAt) === utcDay(now)) return this.charge(home, cents - hold, now);
    this.charge(home, cents, now);
    this.charge(home, -hold, heldAt);
  }

  /** Adds what one call cost to the home's day; a negative amount gives back what a hold took beyond it. */
  charge(home: string, cents: number, now = Date.now()): void {
    if (!Number.isFinite(cents) || cents === 0) return;
    this.sql.exec("DELETE FROM spend WHERE day < ?", utcDay(now - KEEP_DAYS * DAY));
    this.sql.exec("INSERT INTO spend (home, day, cents) VALUES (?, ?, ?) ON CONFLICT (home, day) DO UPDATE SET cents = cents + excluded.cents", home, utcDay(now), cents);
  }

  /** What each home spent per UTC day since `since`. */
  history(since: number): { home: string; day: string; cents: number }[] {
    return this.sql.exec("SELECT home, day, cents FROM spend WHERE day >= ?", utcDay(since)).toArray()
      .map((row) => ({ home: row.home as string, day: row.day as string, cents: Number(row.cents) }));
  }

  /**
   * Today's counter for the owner: every tester together, his own home apart, and each home that spent, most first,
   * then each paid home that didn't. A paid home's row carries its month (`plan`).
   */
  usage(caps: Caps, now = Date.now()): { day: string; caps: Caps; testers: number; owner: number; homes: { home: string; cents: number; calls?: Partial<Record<Service, number>>; plan?: PlanUsage }[] } {
    const day = utcDay(now);
    const calls = new Map<string, Partial<Record<Service, number>>>();
    for (const row of this.sql.exec("SELECT home, service, count FROM calls WHERE day = ?", day).toArray()) {
      calls.set(row.home as string, { ...calls.get(row.home as string), [row.service as Service]: Number(row.count) });
    }
    const homes = this.sql.exec("SELECT home, cents FROM spend WHERE day = ? ORDER BY cents DESC", day).toArray()
      .map((row) => ({ home: row.home as string, cents: round(Number(row.cents)), ...(calls.has(row.home as string) ? { calls: calls.get(row.home as string) } : {}) }));
    const paid = this.sql.exec("SELECT account FROM plans ORDER BY account").toArray().map((row) => row.account as string);
    for (const home of paid) if (!homes.some((row) => row.home === home)) homes.push({ home, cents: 0 });
    for (const row of homes) {
      const plan = this.planUsage(row.home, now);
      if (plan) Object.assign(row, { plan });
    }
    const testers = homes.filter((row) => row.home !== OWNER && !("plan" in row)).reduce((sum, row) => sum + row.cents, 0);
    return { day, caps, testers: Math.round(testers * 100) / 100, owner: homes.find((row) => row.home === OWNER)?.cents ?? 0, homes };
  }
}
