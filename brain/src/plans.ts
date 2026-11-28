/**
 * Remy's paid plans and what each one allows, as configuration in one place. Every value is PENDING: these are the
 * defaults from the locked pricing (Remy CEO's handoffs/pricing/FINAL.md, Karanvir's "Go" on 2026-11-28), held for
 * one more strategy review (JARA-169). Change them here and nowhere else. Live voice minutes are jarvis-keys' to
 * enforce, so they aren't here. An invited account with no plan stays on the beta's daily caps (src/spend.ts), and
 * the owner's home is counted but never limited.
 */

/** A paid plan, by the tier names src/runs.ts uses: standard is the $30 plan, pro the $100 plan, max the $200 plan. */
export type Plan = "standard" | "pro" | "max";

export interface PlanLimits {
  /** What the home's brain calls (model, Composio, Supermemory) may cost a month (UTC calendar month), in cents. */
  monthCents: number;
  /** A day's spend past which the home's calls run at Standard speed until the next UTC day, in cents. */
  dayCents: number;
  /** What faster processing may add over Standard prices in a UTC day, in cents, paid from the month's budget. */
  speedCents: number;
  /** Agent runs at once (src/runs.ts). */
  agents: number;
}

/** PENDING (JARA-169): FINAL.md's defaults. */
export const PLANS: Record<Plan, PlanLimits> = {
  standard: { monthCents: 1200, dayCents: 240, speedCents: 10, agents: 4 },
  pro: { monthCents: 4500, dayCents: 900, speedCents: 43, agents: 6 },
  max: { monthCents: 10000, dayCents: 2000, speedCents: 127, agents: 8 },
};

/** Agent runs at once in the owner's home. */
export const OWNER_AGENTS = 8;

/**
 * PENDING (JARA-169): the share of a day's speed allowance spent on Ultrafast. Calls a person is waiting on run on
 * Ultrafast until this share is used, then on Fast until the rest is, then at Standard until the next UTC day.
 */
export const ULTRAFAST_SHARE = 0.5;

/** The processing tiers the speed allowance buys, in order. */
export const SPEED_TIERS = { first: "ultrafast", then: "fast" } as const;

/** PENDING (JARA-169): the usage percent at which the Mac shows its one calm notice, once a month. */
export const NOTICE_PERCENT = 80;

/** PENDING (JARA-169): spoken alerts a home may get in its local day; the rest of its suggestions are shown, not said. */
export const SPOKEN_ALERTS_PER_DAY = 3;

/** For analytics only, never a limit: a "big job" is a request that ran at least this many actions, or a handoff to an agent. */
export const TASK_STEPS = 2;

export const isPlan = (value: unknown): value is Plan => typeof value === "string" && Object.hasOwn(PLANS, value);
