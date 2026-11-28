/**
 * Remy's plans and what each one allows, as configuration in one place. The prices, Live minutes, budgets, guards,
 * speed allowances and agents are the owner's (Remy CEO's handoffs/pricing/FINAL.md and its Revision, approved
 * 2026-11-28, KAR-279); what the Revision leaves open is marked PENDING (KAR-296). Change them here and nowhere else.
 * Live voice minutes are jarvis-keys' to enforce, so they aren't here. An invited account with no plan stays on the
 * beta's daily caps (src/spend.ts), and the owner's home is counted but never limited.
 */

/** A plan, by the tier names src/runs.ts uses: the 7-day trial, then the $30, $100 and $200 plans (PLAN_NAMES). */
export type Plan = "trial" | "standard" | "pro" | "max";

export interface PlanLimits {
  /** What the home's brain calls (model, Composio, Supermemory) may cost a UTC calendar month, or over `days` when the plan has them, in cents. */
  monthCents: number;
  /** A day's spend past which the home's calls run at Standard speed until the next UTC day, in cents. */
  dayCents: number;
  /** What faster processing may add over Standard prices in a UTC day, in cents, paid from the budget. */
  speedCents: number;
  /** Agent runs at once (src/runs.ts). */
  agents: number;
  /** A plan that lasts this many days from when it was set, with one budget for all of them instead of a month's. */
  days?: number;
}

const STANDARD: PlanLimits = { monthCents: 1200, dayCents: 240, speedCents: 10, agents: 4 };

/** Each plan's limits. The trial's $3 over 7 days is the owner's; PENDING (KAR-296): it borrows the $30 plan's guard, speed allowance and agents. */
export const PLANS: Record<Plan, PlanLimits> = {
  trial: { ...STANDARD, monthCents: 300, days: 7 },
  standard: STANDARD,
  pro: { monthCents: 4500, dayCents: 900, speedCents: 43, agents: 6 },
  max: { monthCents: 10000, dayCents: 2000, speedCents: 127, agents: 8 },
};

/** What a person sees each plan called. */
export const PLAN_NAMES: Record<Plan, string> = { trial: "Remy trial", standard: "Remy", pro: "Remy Pro", max: "Remy Max" };

/**
 * "Add more this month", which the person buys in Settings and is never bought for them: its price, the AI budget it
 * adds to that UTC month (and to a trial while it runs), and the Live minutes jarvis-keys adds to each of the
 * account's Macs.
 */
export const TOPUP = { priceCents: 1000, budgetCents: 500, liveMinutes: 30 } as const;

/** PENDING (KAR-296): the model a paid home's calls run on once its budget is used, the soft landing; the LIGHT_MODEL Worker var overrides it. */
export const LIGHT_MODEL = "gpt-6-luna";

/** PENDING (KAR-296): the share of its budget, in percent, past which a paid home is refused everything; 110 keeps a plan above zero at its worst. */
export const CEILING_PERCENT = 110;

/** Agent runs at once in the owner's home. */
export const OWNER_AGENTS = 8;

/**
 * The share of a day's speed allowance spent on Ultrafast. Calls a person is waiting on run on Ultrafast until this
 * share is used, then on Fast until the rest is, then at Standard until the next UTC day.
 */
export const ULTRAFAST_SHARE = 0.5;

/** The processing tiers the speed allowance buys, in order. */
export const SPEED_TIERS = { first: "ultrafast", then: "fast" } as const;

/** The usage percent at which the Mac shows its one calm notice, once a month. */
export const NOTICE_PERCENT = 80;

/** Spoken alerts a home may get in its local day; the rest of its suggestions are shown, not said. */
export const SPOKEN_ALERTS_PER_DAY = 3;

/**
 * PENDING (KAR-296): a "big job" is a request that runs at least this many steps, or a handoff to an agent. It's
 * counted for analytics, and once a paid home's budget is used the step that would make one is refused.
 */
export const TASK_STEPS = 2;

export const isPlan = (value: unknown): value is Plan => typeof value === "string" && Object.hasOwn(PLANS, value);
