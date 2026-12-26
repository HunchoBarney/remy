import { ACCOUNT, sha256 } from "./homes.ts";
import type { Sql } from "./memory.ts";

export type Offer = { plan: "remy" | "pro" | "max"; interval: "month" | "year" };
export type BillingAction = { action: "checkout" } & Offer | { action: "portal" };
export interface BillingSnapshot {
  version: 1;
  account: string;
  revision: number;
  plan: Offer["plan"] | null;
  interval: Offer["interval"] | null;
  state: "trial" | "paid" | "past_due" | "free";
  trial_end: string | null;
  paid_through: string | null;
  cancel_at_period_end: boolean;
  grant: "member" | "developer" | "none";
  grant_source?: "billing" | "beta" | "none";
  as_of: string | null;
}
export type BillingView = Pick<BillingSnapshot, "revision" | "plan" | "interval" | "state" | "trial_end" | "paid_through" | "cancel_at_period_end" | "grant_source">;
export type BillingResult = { url: string } | { error: string };

type BillingEnv = { ENVIRONMENT?: string; BILLING_TEST?: string; BILLING_TEST_ACCOUNTS?: string; BILLING_SITE_URL?: string };
export const billingEnabled = (env: BillingEnv) => env.ENVIRONMENT === "staging" && env.BILLING_TEST === "on";
export function billingAccounts(env: BillingEnv): string[] {
  if (!billingEnabled(env) || !env.BILLING_TEST_ACCOUNTS) return [];
  const ids = [...new Set(env.BILLING_TEST_ACCOUNTS.split(",").map((id) => id.trim()))];
  return ids.length <= 2 && ids.every((id) => ACCOUNT.test(id)) ? ids : [];
}
const CODE = /^[A-Za-z0-9_-]{43}$/;
const HANDOFF_MS = 5 * 60_000;
export const BILLING_FRESH_MS = 30_000;

export function billingSite(env: BillingEnv): URL | null {
  if (!billingAccounts(env).length || !env.BILLING_SITE_URL) return null;
  try {
    const url = new URL(env.BILLING_SITE_URL);
    return url.protocol === "https:" && url.pathname === "/billing" && !url.port && !url.username &&
        !url.password && !url.search && !url.hash ? url : null;
  } catch { return null; }
}

export function billingAction(input: unknown): BillingAction | null {
  if (!input || typeof input !== "object") return null;
  const { action, plan, interval } = input as Record<string, unknown>;
  if (action === "portal") return { action };
  if (action !== "checkout" || (plan !== "remy" && plan !== "pro" && plan !== "max")) return null;
  if (interval !== "month" && !(interval === "year" && plan === "remy")) return null;
  return { action, plan, interval };
}

const date = (value: unknown): value is string | null => value === null ||
  (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value)));

function billingSnapshot(data: unknown, account: string): BillingSnapshot | null {
  if (!data || typeof data !== "object") return null;
  const b = data as BillingSnapshot;
  if (b.version !== 1 || b.account !== account || !Number.isSafeInteger(b.revision) || b.revision < 0 ||
      !date(b.as_of) || !date(b.trial_end) || !date(b.paid_through) || typeof b.cancel_at_period_end !== "boolean") return null;
  const offer = billingAction({ action: "checkout", plan: b.plan, interval: b.interval });
  if (!offer && !(b.plan === null && b.interval === null)) return null;
  if (b.state === "free") {
    if (b.grant_source === "beta" ? b.grant !== "member" && b.grant !== "developer" :
      b.grant !== "none" || (b.grant_source !== undefined && b.grant_source !== "none")) return null;
  } else {
    if (b.grant !== "member" || !offer ||
        (b.grant_source !== undefined && b.grant_source !== "billing") ||
        (b.state === "trial" ? !b.trial_end : b.state === "paid" ? !b.paid_through : b.state !== "past_due")) return null;
  }
  if (b.cancel_at_period_end && !b.paid_through && !b.trial_end) return null;
  return { version: 1, account, revision: b.revision, plan: b.plan, interval: b.interval, state: b.state,
    trial_end: b.trial_end, paid_through: b.paid_through, cancel_at_period_end: b.cancel_at_period_end, grant: b.grant,
    grant_source: b.grant_source ?? (b.state === "free" ? "none" : "billing"), as_of: b.as_of };
}

type Binding = { fetch(request: Request): Promise<Response> };

async function billingFetch(binding: Binding, path: string, form?: object): Promise<Response> {
  const headers = form ? { "content-type": "application/json", "Idempotency-Key": crypto.randomUUID() } : undefined;
  for (let attempt = 0; ; attempt++) {
    const response = await binding.fetch(new Request(`https://keys.internal${path}`, {
      method: form ? "POST" : "GET", headers, body: form ? JSON.stringify(form) : undefined,
      signal: AbortSignal.timeout(3_000),
    })).catch(() => new Response(null, { status: 503 }));
    if (attempt === 2 || (response.status !== 502 && response.status !== 503)) return response;
    await response.body?.cancel().catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, (100 << attempt) + Math.random() * 100));
  }
}

export async function fetchBilling(binding: Binding, account: string): Promise<BillingSnapshot | null> {
  if (!ACCOUNT.test(account)) return null;
  const response = await billingFetch(binding, `/v1/accounts/${account}/billing`);
  if (!response.ok) return null;
  return billingSnapshot(await response.json().catch(() => null), account);
}

export async function billingSession(binding: Binding, account: string, request: BillingAction): Promise<BillingResult> {
  if (!ACCOUNT.test(account)) return { error: "billing_unavailable" };
  const { action, ...form } = request;
  const response = await billingFetch(binding, `/v1/accounts/${account}/billing/${action}`, form);
  const result = await response.json().catch(() => null) as { url?: unknown; error?: string | { code?: string } } | null;
  if (!response.ok || typeof result?.url !== "string") {
    const safe = ["already_subscribed", "no_subscription", "billing_unavailable", "payment_pending"];
    const code = typeof result?.error === "string" ? result.error : result?.error?.code;
    return { error: typeof code === "string" && safe.includes(code) ? code : "billing_unavailable" };
  }
  const host = action === "checkout" ? "checkout.stripe.com" : "billing.stripe.com";
  try {
    const url = new URL(result.url);
    if (url.origin === `https://${host}` && !url.username && !url.password) return { url: url.href };
  } catch { return { error: "billing_unavailable" }; }
  return { error: "billing_unavailable" };
}

export class BillingHandoffs {
  constructor(private readonly sql: Sql) {
    sql.exec("CREATE TABLE IF NOT EXISTS billing_handoffs (digest TEXT PRIMARY KEY, install TEXT UNIQUE NOT NULL, account TEXT NOT NULL, until INTEGER NOT NULL)");
  }

  async mint(install: string, account: string, current: () => boolean, now = Date.now()): Promise<string | null> {
    const code = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
    const digest = await sha256(code);
    if (!current()) return null;
    this.sql.exec("DELETE FROM billing_handoffs WHERE until <= ? OR install = ?", now, install);
    this.sql.exec("INSERT INTO billing_handoffs (digest, install, account, until) VALUES (?, ?, ?, ?)", digest, install, account, now + HANDOFF_MS);
    return code;
  }

  async take(code: unknown, now = Date.now()): Promise<{ install: string; account: string } | null> {
    if (typeof code !== "string" || !CODE.test(code)) return null;
    const row = this.sql.exec("DELETE FROM billing_handoffs WHERE digest = ? AND until > ? RETURNING install, account", await sha256(code), now).toArray()[0];
    return row ? { install: String(row.install), account: String(row.account) } : null;
  }
}
