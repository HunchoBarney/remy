/**
 * Remy's paid plans and what each one allows, as configuration. Every value
 * marked PLACEHOLDER is Remy CEO's proposal on KAR-263, which Karanvir hasn't
 * confirmed yet: change them here and nowhere else. An invited account with no
 * plan stays on the beta's daily caps (src/spend.ts), and the owner's home is
 * counted but never limited.
 */

/** A paid plan, by the tier names src/runs.ts already uses: standard is the $30 plan, pro the $100 plan. */
export type Plan = "standard" | "pro";

/**
 * When a call may run on Ultrafast: never, or on every call of a spoken request the person is waiting on (the owner,
 * 2026-11-28: speed is a hard requirement). A request handed to a background agent runs on Standard.
 */
export type Ultrafast = "never" | "spoken";

export interface PlanLimits {
  /** Multi-step tasks a month (UTC calendar month). */
  tasks: number;
  /** What the home's brain calls (model, Composio, Supermemory) may cost a month, in cents. */
  monthCents: number;
  /** A daily guard under the month, in cents, so a runaway bug or abuser can't spend the month in a day. */
  dayCents: number;
  ultrafast: Ultrafast;
}

/** PLACEHOLDER (KAR-263): DECISIONS 2026-11-21 sets the task counts; the budgets, guards and Ultrafast policy are proposals. */
export const PLANS: Record<Plan, PlanLimits> = {
  standard: { tasks: 60, monthCents: 1200, dayCents: 240, ultrafast: "never" },
  pro: { tasks: 300, monthCents: 4500, dayCents: 900, ultrafast: "spoken" },
};

/** PLACEHOLDER (KAR-263): Ultrafast in the owner's home, which has no plan. */
export const OWNER_ULTRAFAST: Ultrafast = "spoken";

/**
 * PLACEHOLDER (KAR-263): a task is one request that takes at least this many steps, counted once however many it
 * takes. A request approved with one yes counts its steps before and after the yes together. Answers, single
 * commands, a run replaced or stopped part-way, and a run that fails on Remy's side don't count.
 */
export const TASK_STEPS = 2;

/** PLACEHOLDER (KAR-263): a request handed to a background agent counts as a task whatever its steps. */
export const HANDOFF_IS_TASK = true;

/** PLACEHOLDER (KAR-263): Remy tells the person once a month when their plan's usage reaches this percent. */
export const WARN_PERCENT = 80;

export const isPlan = (value: unknown): value is Plan => typeof value === "string" && Object.hasOwn(PLANS, value);
