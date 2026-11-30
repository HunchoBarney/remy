import { OWNER } from "./homes.ts";
import type { Sql } from "./memory.ts";
import { tierMultiplier } from "./keys.ts";
import { CEILING_PERCENT, type Plan, PLAN_NAMES, PLANS, isPlan, SPEED_TIERS, TOPUP, ULTRAFAST_SHARE } from "./plans.ts";
import { BILLING_FRESH_MS, type BillingSnapshot, type BillingView } from "./billing.ts";

/** The beta's daily allowances, in cents: each tester's home, and every tester's home together. */
export interface Caps { home: number; all: number }
export const DEFAULT_CAPS: Caps = { home: 200, all: 2500 };

/**
 * Why a model call was refused: the home's beta allowance, the whole beta's, its plan past CEILING_PERCENT of its
 * budget, a big job while its budget is used (the soft landing), or its trial over.
 */
export type Refusal = "beta_daily_limit" | "beta_service_limit" | "plan_monthly_limit" | "plan_big_job" | "trial_ended" |
  "billing_plan_required" | "billing_plan_ended" | "billing_status_unavailable";

/**
 * How a model call may run: refused, or let through with the hold it took (scaled to its tier), `light` on the soft
 * landing's model once its plan's budget is used, and the faster `tier` a waited-on call gets from the speed allowance.
 */
export type Admit = { refused: Refusal } | { held: number; light?: true; tier?: string };

/** A paid home's month so far (src/plans.ts): the one read the owner's dashboard and the home itself use. */
export interface PlanUsage {
  plan: Plan;
  /** What the person sees the plan called (src/plans.ts PLAN_NAMES). */
  name: string;
  month: string;
  /** The budget's spend and limit: the month's, or the whole trial's, with its top-ups added to the limit. */
  budget: { cents: number; limit: number };
  /** "Add more this month" top-ups counted in the limit (src/plans.ts TOPUP). */
  topups: number;
  /** When a plan with days, the trial, ends, in epoch ms; `ends_at` is the name the Home reads. */
  ends_at?: number;
  payment_due?: true;
  today: { cents: number; guard: number };
  /** What faster processing added over Standard today, against the day's speed allowance. */
  speed: { cents: number; allowance: number };
  /** Big jobs this month (src/plans.ts TASK_STEPS), for analytics only. */
  tasks: number;
  /** The share of the budget used, 0 to 100, and 100 once a trial has ended; the Home adds Live minutes for what the person sees. */
  percent: number;
}

/** Whether a paid home is on the soft landing: its budget, top-ups included, is used. */
export const landed = (usage: PlanUsage) => Boolean(usage.payment_due) || usage.budget.cents >= usage.budget.limit;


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
  constructor(private readonly sql: Sql, private readonly billingAccounts: readonly string[] | null = null) {
    sql.exec("CREATE TABLE IF NOT EXISTS spend (home TEXT NOT NULL, day TEXT NOT NULL, cents REAL NOT NULL, PRIMARY KEY (home, day))");
    sql.exec("CREATE TABLE IF NOT EXISTS spend_events (home TEXT NOT NULL, at INTEGER NOT NULL, cents REAL NOT NULL, PRIMARY KEY (home, at))");
    sql.exec("CREATE INDEX IF NOT EXISTS spend_events_at ON spend_events (at)");
    sql.exec("CREATE TABLE IF NOT EXISTS calls (home TEXT NOT NULL, day TEXT NOT NULL, service TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (home, day, service))");
    sql.exec("CREATE TABLE IF NOT EXISTS plans (account TEXT PRIMARY KEY, plan TEXT NOT NULL, at INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS tasks (home TEXT NOT NULL, month TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (home, month))");
    sql.exec("CREATE TABLE IF NOT EXISTS notices (home TEXT NOT NULL, month TEXT NOT NULL, PRIMARY KEY (home, month))");
    sql.exec("CREATE TABLE IF NOT EXISTS speed (home TEXT NOT NULL, day TEXT NOT NULL, cents REAL NOT NULL, PRIMARY KEY (home, day))");
    sql.exec("CREATE TABLE IF NOT EXISTS topups (account TEXT NOT NULL, month TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, trial INTEGER NOT NULL, PRIMARY KEY (account, id))");
    sql.exec("CREATE TABLE IF NOT EXISTS trials (account TEXT PRIMARY KEY, at INTEGER NOT NULL)");
    if (billingAccounts) sql.exec("CREATE TABLE IF NOT EXISTS billing_accounts (account TEXT PRIMARY KEY, revision INTEGER NOT NULL, checked INTEGER NOT NULL, access_until INTEGER NOT NULL, snapshot TEXT NOT NULL)");
  }

  /** The plan an account's home is on; null for the beta's caps or the owner. */
  plan(home: string): Plan | null {
    return this.planRow(home)?.plan ?? null;
  }

  private planRow(home: string, now = Date.now()): { plan: Plan; at: number; ends?: number; paymentDue?: true } | undefined {
    if (this.billingAccounts && home !== OWNER) {
      if (!this.billingAccounts.includes(home)) return undefined;
      const row = this.sql.exec("SELECT snapshot FROM billing_accounts WHERE account = ? AND access_until > ?", home, now).toArray()[0];
      if (!row) return undefined;
      const snapshot = JSON.parse(String(row.snapshot)) as BillingSnapshot;
      if (snapshot.state === "trial" && snapshot.trial_end) {
        const ends = Date.parse(snapshot.trial_end);
        return { plan: "trial", at: ends - PLANS.trial.days! * DAY, ends };
      }
      const plan = snapshot.plan === "remy" ? "standard" : snapshot.plan;
      return plan ? { plan, at: 0, ...(snapshot.state === "past_due" ? { paymentDue: true } : {}) } : undefined;
    }
    const row = this.sql.exec("SELECT plan, at FROM plans WHERE account = ?", home).toArray()[0];
    return row && isPlan(row.plan) ? { plan: row.plan, at: Number(row.at) } : undefined;
  }

  syncBilling(snapshot: BillingSnapshot, now = Date.now()): void {
    if (!this.billingAccounts?.includes(snapshot.account)) return;
    const saved = JSON.stringify(snapshot);
    const end = snapshot.state === "trial" ? snapshot.trial_end :
      snapshot.state === "paid" || snapshot.cancel_at_period_end ? snapshot.paid_through : null;
    const until = snapshot.state !== "free" ? Math.min(now + BILLING_FRESH_MS, end ? Date.parse(end) : Infinity) : 0;
    this.sql.exec(
      "INSERT INTO billing_accounts (account, revision, checked, access_until, snapshot) VALUES (?, ?, ?, ?, ?) ON CONFLICT (account) DO UPDATE SET revision = excluded.revision, checked = excluded.checked, access_until = excluded.access_until, snapshot = excluded.snapshot WHERE excluded.revision > billing_accounts.revision OR (excluded.revision = billing_accounts.revision AND excluded.snapshot = billing_accounts.snapshot)",
      snapshot.account, snapshot.revision, now, until, saved,
    );
  }

  billingView(home: string, now = Date.now()): BillingView | null {
    if (!this.billingAccounts?.includes(home)) return null;
    const row = this.sql.exec("SELECT snapshot, access_until FROM billing_accounts WHERE account = ? AND checked > ?", home, now - BILLING_FRESH_MS).toArray()[0];
    if (!row) return null;
    const { revision, plan, interval, state, trial_end, paid_through, cancel_at_period_end, grant_source } = JSON.parse(String(row.snapshot)) as BillingSnapshot;
    if (state !== "free" && Number(row.access_until) <= now) {
      return { revision, plan: null, interval: null, state: "free", trial_end: null, paid_through: null, cancel_at_period_end: false, grant_source: "none" };
    }
    return { revision, plan, interval, state, trial_end, paid_through, cancel_at_period_end, grant_source };
  }

  billingChecked(home: string, after: number): boolean {
    return this.sql.exec(
      "SELECT 1 FROM billing_accounts WHERE account = ? AND checked > ? AND (access_until = 0 OR access_until > ?)",
      home, after, Date.now(),
    ).toArray().length > 0;
  }

  invalidateBilling(home: string): void {
    this.sql.exec("UPDATE billing_accounts SET checked = 0 WHERE account = ?", home);
  }

  /**
   * Puts an account on a plan, or back on the beta's caps with null. Setting the plan it's already on keeps when it
   * started, and a plan with days (the trial) always starts when the account's first one did, so a trial never restarts.
   */
  setPlan(account: string, plan: Plan | null, now = Date.now()): void {
    if (!plan) return void this.sql.exec("DELETE FROM plans WHERE account = ?", account);
    if (PLANS[plan].days) this.sql.exec("INSERT INTO trials (account, at) VALUES (?, ?) ON CONFLICT (account) DO NOTHING", account, now);
    const at = PLANS[plan].days ? Number(this.sql.exec("SELECT at FROM trials WHERE account = ?", account).toArray()[0].at) : now;
    this.sql.exec("INSERT INTO plans (account, plan, at) VALUES (?, ?, ?) ON CONFLICT (account) DO UPDATE SET at = CASE WHEN plans.plan = excluded.plan THEN plans.at ELSE excluded.at END, plan = excluded.plan", account, plan, at);
  }

  /** When an account's trial ends, in epoch ms; null when it isn't on one. */
  trialEnds(account: string): number | null {
    const row = this.planRow(account);
    const days = row && PLANS[row.plan].days;
    return row && days ? row.ends ?? row.at + days * DAY : null;
  }

  /** Whether the home may make another model call now; the refusal when it may not (admit, for any call). */
  check(home: string, caps: Caps, hold = 0, now = Date.now()): Refusal | undefined {
    const admitted = this.admit(home, caps, hold, {}, now);
    return "refused" in admitted ? admitted.refused : undefined;
  }

  /**
   * Whether the home may make another model call now, and how, in one read. A `hold` (at Standard prices) is charged
   * at once when it may, scaled to the call's tier, so calls checked at the same time can't all pass under the cap;
   * the call's charge settles it. Once a paid home's budget is used its calls run `light` with no speed allowance,
   * and a `handoff` to an agent is refused as a big job; a `fast` call, one the person is waiting on, gets its tier
   * from the day's speed allowance before that.
   */
  admit(home: string, caps: Caps, hold = 0, { fast = false, handoff = false }: { fast?: boolean; handoff?: boolean } = {}, now = Date.now()): Admit {
    const used = this.planUsage(home, now);
    const refused = this.refusal(home, caps, now, used);
    if (refused) return { refused };
    const light = used !== undefined && landed(used);
    if (light && handoff) return { refused: "plan_big_job" };
    const tier = fast ? this.speedTier(home, now, used) : undefined;
    const held = hold * tierMultiplier(tier, now);
    this.charge(home, held, now);
    return { held, ...(light ? { light: true as const } : {}), ...(tier ? { tier } : {}) };
  }

  /**
   * The faster tier a paid home's next waited-on call may run on: Ultrafast while its day's speed allowance is under
   * ULTRAFAST_SHARE used, then Fast until it's all used; undefined (Standard) after that, past the daily guard, on the
   * soft landing, or for a home on no plan.
   */
  speedTier(home: string, now = Date.now(), used = this.planUsage(home, now)): string | undefined {
    if (!used || used.today.cents >= used.today.guard || landed(used)) return undefined;
    if (used.speed.cents < used.speed.allowance * ULTRAFAST_SHARE) return SPEED_TIERS.first;
    return used.speed.cents < used.speed.allowance ? SPEED_TIERS.then : undefined;
  }

  private refusal(home: string, caps: Caps, now: number, used = this.planUsage(home, now)): Refusal | undefined {
    if (home === OWNER) return undefined;
    const day = utcDay(now);
    if (used) {
      if (used.ends_at !== undefined && now >= used.ends_at) return "trial_ended";
      return used.budget.cents >= (used.budget.limit * CEILING_PERCENT) / 100 ? "plan_monthly_limit" : undefined;
    }
    if (this.billingAccounts?.includes(home)) {
      const snapshot = this.billingView(home, now);
      if (!snapshot) return "billing_status_unavailable";
      if (snapshot.grant_source !== "beta") return snapshot.revision === 0 ? "billing_plan_required" : "billing_plan_ended";
    }
    const paid = this.billingAccounts ? "SELECT account FROM billing_accounts WHERE access_until > ? AND account IN (?, ?)" : "SELECT account FROM plans";
    const binding = this.billingAccounts ? [now, this.billingAccounts[0] ?? null, this.billingAccounts[1] ?? null] : [];
    const all = Number(this.sql.exec(`SELECT COALESCE(SUM(cents), 0) AS cents FROM spend WHERE day = ? AND home != ? AND home NOT IN (${paid})`, day, OWNER, ...binding).toArray()[0]?.cents ?? 0);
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
    if (!this.planRow(home, now)) return undefined;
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

  /**
   * Records one "Add more this month" for the account (src/plans.ts TOPUP), counted in a trial's limit when it's bought
   * on one, else in this UTC month's, never both. The same `id` never counts twice: `added` is false then, and `month` is the one it was
   * first counted in.
   */
  topup(account: string, id: string, now = Date.now()): { month: string; added: boolean } {
    const had = this.sql.exec("SELECT month FROM topups WHERE account = ? AND id = ?", account, id).toArray()[0];
    if (had) return { month: String(had.month), added: false };
    const row = this.planRow(account, now);
    const trial = row && PLANS[row.plan].days ? 1 : 0;
    this.sql.exec("INSERT INTO topups (account, month, id, at, trial) VALUES (?, ?, ?, ?, ?)", account, utcMonth(now), id, now, trial);
    return { month: utcMonth(now), added: true };
  }

  /** A paid home's month (or trial) so far against its plan and top-ups; undefined for a home on no plan. */
  planUsage(home: string, now = Date.now()): PlanUsage | undefined {
    const row = this.planRow(home, now);
    if (!row) return undefined;
    const { plan, at } = row;
    const limits = PLANS[plan];
    const month = utcMonth(now);
    const day = utcDay(now);
    const ends = limits.days ? row.ends ?? at + limits.days * DAY : undefined;
    const tasks = Number(this.sql.exec("SELECT count FROM tasks WHERE home = ? AND month = ?", home, month).toArray()[0]?.count ?? 0);
    const cents = ends !== undefined ? this.trialSpend(home, at)
      : Number(this.sql.exec("SELECT COALESCE(SUM(cents), 0) AS cents FROM spend WHERE home = ? AND day LIKE ?", home, `${month}-%`).toArray()[0]?.cents ?? 0);
    const topups = Number((ends
      ? this.sql.exec("SELECT COUNT(*) AS n FROM topups WHERE account = ? AND trial = 1 AND at >= ? AND at < ?", home, at, ends)
      : this.sql.exec("SELECT COUNT(*) AS n FROM topups WHERE account = ? AND trial = 0 AND month = ?", home, month)).toArray()[0]?.n ?? 0);
    const limit = limits.monthCents + topups * TOPUP.budgetCents;
    const today = Number(this.sql.exec("SELECT cents FROM spend WHERE home = ? AND day = ?", home, day).toArray()[0]?.cents ?? 0);
    const speed = Number(this.sql.exec("SELECT cents FROM speed WHERE home = ? AND day = ?", home, day).toArray()[0]?.cents ?? 0);
    return {
      plan, name: PLAN_NAMES[plan], month, budget: { cents: round(cents), limit }, topups, ...(ends ? { ends_at: ends } : {}),
      ...(row.paymentDue ? { payment_due: true } : {}),
      today: { cents: round(today), guard: limits.dayCents }, speed: { cents: round(speed), allowance: limits.speedCents }, tasks,
      percent: ends !== undefined && now >= ends ? 100 : Math.min(100, Math.max(0, Math.round(limit > 0 ? (100 * cents) / limit : 100))),
    };
  }

  private trialSpend(home: string, start: number): number {
    const firstDay = Math.ceil(start / DAY) * DAY;
    const full = this.sql.exec("SELECT COALESCE(SUM(cents), 0) AS cents FROM spend WHERE home = ? AND day >= ?", home, utcDay(firstDay)).toArray()[0];
    const partial = this.sql.exec("SELECT COALESCE(SUM(cents), 0) AS cents FROM spend_events WHERE home = ? AND at >= ? AND at < ?", home, start, firstDay).toArray()[0];
    return Math.max(0, Number(full?.cents ?? 0) + Number(partial?.cents ?? 0));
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
    if (utcDay(heldAt) === utcDay(now)) {
      this.chargeDay(home, cents - hold, now);
    } else {
      this.chargeDay(home, cents, now);
      this.chargeDay(home, -hold, heldAt);
    }
    if (home !== OWNER && Number.isFinite(hold) && hold > 0) {
      this.sql.exec("UPDATE spend_events SET cents = cents - ? WHERE home = ? AND at = ?", hold, home, heldAt);
    }
    this.chargeEvent(home, cents, now);
  }

  /** Adds what one call cost to the home's day; a negative amount gives back what a hold took beyond it. */
  charge(home: string, cents: number, now = Date.now()): void {
    this.chargeDay(home, cents, now);
    this.chargeEvent(home, cents, now);
  }

  private chargeEvent(home: string, cents: number, at: number): void {
    if (home === OWNER || !Number.isFinite(cents) || cents === 0) return;
    this.sql.exec("DELETE FROM spend_events WHERE at < ?", at - KEEP_DAYS * DAY);
    this.sql.exec("INSERT INTO spend_events (home, at, cents) VALUES (?, ?, ?) ON CONFLICT (home, at) DO UPDATE SET cents = cents + excluded.cents", home, at, cents);
  }

  private chargeDay(home: string, cents: number, now: number): void {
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
