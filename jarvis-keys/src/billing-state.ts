export const ACCOUNT_ID = /^[\x21-\x7e]{1,200}$/;

const PRICE_FIELDS = [
  ["remy", "month", "STRIPE_PRICE_REMY_MONTH"],
  ["remy", "year", "STRIPE_PRICE_REMY_YEAR"],
  ["pro", "month", "STRIPE_PRICE_PRO_MONTH"],
  ["max", "month", "STRIPE_PRICE_MAX_MONTH"],
] as const;

export type BillingPlan = (typeof PRICE_FIELDS)[number][0];
export type BillingInterval = (typeof PRICE_FIELDS)[number][1];
type BillingState = "trial" | "paid" | "past_due" | "free";
export type BetaGrant = "member" | "developer";

export interface PaidCoverage {
  invoice: string;
  plan: BillingPlan;
  interval: BillingInterval;
  from: number;
  through: number;
  paidAt: number;
}

export interface BillingRecord {
  subscription: string;
  created: number;
  plan: BillingPlan | null;
  interval: BillingInterval | null;
  state: BillingState;
  settled: PaidCoverage | null;
  cancelAtPeriodEnd: boolean;
  overdueSince: number | null;
}

export interface StoredBilling extends BillingRecord {
  asOf: number;
}

export const DAY_MS = 86_400_000;

export function billingSnapshot(account: string, stored: StoredBilling | null, trialEnd: number | null, betaGrant: BetaGrant | null, now: number) {
  let state: BillingState = stored?.state ?? "free";
  const coverage = stored?.settled;
  if (state === "trial" && (trialEnd === null || trialEnd <= now)) state = "free";
  if (state === "paid" && (!coverage || coverage.through <= now)) state = "free";
  if (state === "past_due" && (stored?.overdueSince == null || stored.overdueSince + 3 * DAY_MS <= now
    || !coverage || (stored.cancelAtPeriodEnd && coverage.through <= now))) state = "free";
  const iso = (time: number | null) => time === null ? null : new Date(time).toISOString();
  return {
    version: 1 as const,
    account,
    plan: stored?.plan ?? null,
    interval: stored?.interval ?? null,
    state,
    trial_end: iso(trialEnd),
    paid_through: iso(coverage?.through ?? null),
    cancel_at_period_end: stored?.cancelAtPeriodEnd ?? false,
    grant: state === "free" ? betaGrant ?? "none" as const : "member" as const,
    grant_source: state !== "free" ? "billing" as const : betaGrant ? "beta" as const : "none" as const,
    as_of: iso(stored?.asOf ?? null),
  };
}

export function loadBetaFallbackUntil(env: Record<string, unknown>): number | null {
  const value = env.BETA_FALLBACK_UNTIL;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z)?$/.test(value)) return null;
  const until = Date.parse(value);
  return Number.isFinite(until) && new Date(until).toISOString().slice(0, 10) === value.slice(0, 10) ? until : null;
}

export interface StripeBillingConfig {
  secretKey: string;
  webhookSecret: string;
  prices: { plan: BillingPlan; interval: BillingInterval; id: string }[];
  successURL: string;
  cancelURL: string;
  portalURL: string;
  portalConfiguration: string;
}

export function loadStripeBilling(env: Record<string, unknown>): StripeBillingConfig | null {
  if (env.STRIPE_MODE !== "test" || !env.BILLING_ACCOUNTS) return null;
  const text = (name: string) => typeof env[name] === "string" ? env[name].trim() : "";
  const secretKey = text("STRIPE_SECRET_KEY");
  const webhookSecret = text("STRIPE_WEBHOOK_SECRET");
  const portalConfiguration = text("STRIPE_PORTAL_CONFIGURATION");
  const prices = PRICE_FIELDS.map(([plan, interval, field]) => ({ plan, interval, id: text(field) }));
  const urls = ["STRIPE_CHECKOUT_SUCCESS_URL", "STRIPE_CHECKOUT_CANCEL_URL", "STRIPE_PORTAL_RETURN_URL"].map(text);
  if (!/^(sk|rk)_test_\S+$/.test(secretKey) || !/^whsec_\S+$/.test(webhookSecret)
    || !/^bpc_[\w]+$/.test(portalConfiguration) || prices.some(({ id }) => !/^price_[\w]+$/.test(id))
    || new Set(prices.map(({ id }) => id)).size !== prices.length || urls.some((value) => {
      try {
        const url = new URL(value);
        return url.protocol !== "https:" || !!url.username || !!url.password;
      } catch {
        return true;
      }
    })) return null;
  const [successURL, cancelURL, portalURL] = urls;
  return { secretKey, webhookSecret, prices, successURL, cancelURL, portalURL, portalConfiguration };
}
