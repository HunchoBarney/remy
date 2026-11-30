import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { Accounts } from "../src/accounts.ts";
import { BILLING_FRESH_MS, billingAccounts, billingAction, billingEnabled, billingSession, type BillingSnapshot, fetchBilling } from "../src/billing.ts";
import { keysClient, limitReply } from "../src/keys.ts";
import { PLANS } from "../src/plans.ts";
import { DEFAULT_CAPS, Spend } from "../src/spend.ts";
import { memorySql } from "./sqlite.ts";

const WORKERS = "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint extends DurableObject {}";
registerHooks({
  resolve: (specifier, context, next) => specifier === "cloudflare:workers"
    ? { url: `data:text/javascript,${encodeURIComponent(WORKERS)}`, shortCircuit: true }
    : next(specifier, context),
});
const { default: worker, BillingSite, Directory } = await import("../src/index.ts");

const ACCT = "acct_" + "a".repeat(20);
const OTHER = "acct_" + "b".repeat(20);
const START = Date.UTC(2026, 11, 3, 12);
const DAY = 86_400_000;
const iso = (time: number) => new Date(time).toISOString();
const billed = (revisions: Partial<BillingSnapshot> = {}): BillingSnapshot => ({
  version: 1, account: ACCT, revision: 1, plan: "remy", interval: "month", state: "paid", trial_end: null,
  paid_through: iso(START + 28 * DAY), cancel_at_period_end: false, grant: "member", as_of: iso(START), ...revisions,
});
const free = (revision: number) => billed({ revision, plan: null, interval: null, state: "free", grant: "none", paid_through: null });

test("test billing requires the staging flag; offers allow only Remy monthly/annual and monthly Pro and Max", () => {
  assert.equal(billingEnabled({ ENVIRONMENT: "production", BILLING_TEST: "on" }), false);
  assert.equal(billingEnabled({ ENVIRONMENT: "staging" }), false);
  assert.equal(billingEnabled({ ENVIRONMENT: "staging", BILLING_TEST: "on" }), true);
  const stage = { ENVIRONMENT: "staging", BILLING_TEST: "on" };
  assert.deepEqual(billingAccounts(stage), []);
  assert.deepEqual(billingAccounts({ ...stage, BILLING_TEST_ACCOUNTS: `owner,${ACCT}` }), []);
  assert.deepEqual(billingAccounts({ ...stage, BILLING_TEST_ACCOUNTS: `${ACCT}, ${OTHER}` }), [ACCT, OTHER]);
  const spend = new Spend(memorySql(), [ACCT]);
  for (const [revision, [plan, interval, grant]] of ([
    ["remy", "month", "standard"], ["remy", "year", "standard"], ["pro", "month", "pro"], ["max", "month", "max"],
  ] as const).entries()) {
    assert.deepEqual(billingAction({ action: "checkout", plan, interval }), { action: "checkout", plan, interval });
    spend.syncBilling(billed({ revision, plan, interval }), START);
    assert.equal(spend.planUsage(ACCT, START)?.budget.limit, PLANS[grant].monthCents);
  }
  assert.equal(billingAction({ action: "checkout", plan: "max", interval: "year" }), null);
  assert.equal(billingAction({ action: "checkout", plan: "price_custom", interval: "month" }), null);
  spend.syncBilling(billed({ account: OTHER, plan: "max" }), START);
  assert.equal(spend.planUsage(OTHER, START), undefined);
});

test("trial uses Stripe's clock, settled payment restores paid caps, and cancellation lasts until paid-through", () => {
  const spend = new Spend(memorySql(), [ACCT]);
  spend.syncBilling(free(0), START);
  assert.equal(spend.planUsage(ACCT, START), undefined);
  const end = START + 7 * DAY;
  spend.charge(ACCT, 100, START - 1);
  spend.charge(ACCT, 10, START + 1);
  spend.syncBilling(billed({ state: "trial", trial_end: iso(end), paid_through: null }), START + 2);
  assert.equal(spend.planUsage(ACCT, START + 2)?.ends_at, end);
  assert.deepEqual(spend.planUsage(ACCT, START + 2)?.budget, { cents: 10, limit: PLANS.trial.monthCents });
  assert.equal(spend.planUsage(ACCT, end), undefined);
  const paidThrough = end + 365 * DAY;
  const paid = billed({ revision: 2, interval: "year", paid_through: iso(paidThrough), as_of: iso(end) });
  spend.syncBilling(paid, end);
  assert.equal(spend.planUsage(ACCT, end)?.plan, "standard");
  assert.equal(spend.billingView(ACCT, end)?.interval, "year");
  const scheduled = { ...paid, revision: 3, cancel_at_period_end: true };
  spend.syncBilling(scheduled, paidThrough - 1);
  assert.equal(spend.planUsage(ACCT, paidThrough - 1)?.plan, "standard");
  assert.equal(spend.billingView(ACCT, paidThrough - 1)?.cancel_at_period_end, true);
  assert.equal(spend.planUsage(ACCT, paidThrough), undefined, "a missed webhook cannot extend paid access");
  spend.syncBilling(free(4), paidThrough);
  spend.syncBilling(paid, paidThrough);
  assert.equal(spend.billingView(ACCT, paidThrough)?.state, "free");
  assert.equal(spend.planUsage(ACCT, paidThrough), undefined);
});

test("failed payment forces soft landing below 100%; recovery preserves usage and ignores same-second deliveries", () => {
  const spend = new Spend(memorySql(), [ACCT]);
  spend.syncBilling(billed({ plan: "pro" }), START);
  spend.charge(ACCT, 100, START);
  assert.equal(spend.admit(ACCT, DEFAULT_CAPS, 0, { fast: true }, START).tier, "ultrafast");
  const failed = billed({ revision: 2, plan: "pro", state: "past_due" });
  spend.syncBilling(failed, START);
  assert.equal(spend.planUsage(ACCT, START)?.payment_due, true);
  assert.deepEqual(spend.admit(ACCT, DEFAULT_CAPS, 0, { fast: true }, START), { held: 0, light: true });
  assert.deepEqual(spend.admit(ACCT, DEFAULT_CAPS, 0, { handoff: true }, START), { refused: "plan_big_job" });
  const recovered = billed({ revision: 3, plan: "pro" });
  spend.syncBilling(recovered, START + 1);
  spend.syncBilling(failed, START + 2);
  spend.syncBilling({ ...failed, revision: 3 }, START + 3);
  assert.equal(spend.billingView(ACCT, START + 4)?.state, "paid");
  assert.deepEqual(spend.planUsage(ACCT, START + 4)?.budget, { cents: 100, limit: PLANS.pro.monthCents });
  spend.syncBilling(free(4), START + 3 * DAY);
  assert.equal(spend.planUsage(ACCT, START + 3 * DAY), undefined);
});

test("a stale payment snapshot cannot authorize hosted work", () => {
  const spend = new Spend(memorySql(), [ACCT]);
  spend.syncBilling(billed({ state: "past_due" }), START);
  const stale = START + BILLING_FRESH_MS;
  assert.equal(spend.planUsage(ACCT, stale), undefined);
  assert.deepEqual(spend.admit(ACCT, DEFAULT_CAPS, 0, { handoff: true }, stale), { refused: "billing_status_unavailable" });
  assert.deepEqual(spend.admit(ACCT, DEFAULT_CAPS, 0, { fast: true }, stale), { refused: "billing_status_unavailable" });
  spend.syncBilling(free(2), stale);
  assert.deepEqual(spend.admit(ACCT, DEFAULT_CAPS, 0, { fast: true }, stale), { refused: "billing_plan_ended" });
});

test("a request after paid expiry reaches the hosted gateway only with an explicit prior beta grant", async () => {
  const spend = new Spend(memorySql(), [ACCT, OTHER]);
  const ends = START + 1_000;
  let now = START;
  let calls = 0;
  const env = { KEYS_URL: "https://keys.example.com", KEYS: { fetch: async () => {
    calls++;
    return Response.json({ id: "response-fixture", output: [] });
  } } };
  const request = (account: string) => keysClient(env, "fixture", undefined, undefined, {
    check: async (hold) => spend.admit(account, DEFAULT_CAPS, hold, {}, now),
    charge: () => {},
  }).responses.create({ model: "gpt-6.2-sol", input: "Say hi" });
  const canceled = billed({ paid_through: iso(ends), cancel_at_period_end: true });
  spend.syncBilling(canceled, START);
  spend.syncBilling({ ...canceled, account: OTHER }, START);
  await request(ACCT);
  await request(OTHER);
  assert.equal(calls, 2);

  now = ends;
  const snapshots = [
    free(2),
    { ...free(2), account: OTHER, grant: "member", grant_source: "beta" },
  ];
  for (const snapshot of snapshots) {
    const reply = await fetchBilling({ fetch: async () => Response.json(snapshot) }, snapshot.account);
    assert.ok(reply);
    spend.syncBilling(reply, now);
  }
  const ended = (error: unknown) => limitReply(error) === "Your plan ended. Choose a plan to keep using Remy's voice and AI.";
  await assert.rejects(request(ACCT), ended);
  assert.equal(calls, 2, "request without a prior tier never reaches hosted models");
  await request(OTHER);
  assert.equal(calls, 3, "the existing beta account can still make a request");
  assert.equal(spend.planUsage(OTHER, now), undefined, "beta access does not restore the paid cap");
  spend.syncBilling({ ...free(3), account: OTHER, grant_source: "none" }, now);
  await assert.rejects(request(OTHER), ended);
  assert.equal(calls, 3, "the gateway's newer beta-expiry snapshot disables hosted work");
});

test("binding validates the account, retries only transient failures with one key, and refuses foreign redirects", async () => {
  const seen: Request[] = [];
  const binding = { async fetch(request: Request) {
    seen.push(request);
    if (seen.length === 1) return Response.json({}, { status: 503 });
    return Response.json({ url: "https://checkout.stripe.com/c/pay/fixture" });
  } };
  assert.deepEqual(await billingSession(binding, ACCT, { action: "checkout", plan: "remy", interval: "year" }), {
    url: "https://checkout.stripe.com/c/pay/fixture",
  });
  assert.equal(seen.length, 2);
  assert.equal(new URL(seen[1].url).pathname, `/v1/accounts/${ACCT}/billing/checkout`);
  assert.ok(seen[0].headers.get("Idempotency-Key"));
  assert.equal(seen[0].headers.get("Idempotency-Key"), seen[1].headers.get("Idempotency-Key"));
  assert.deepEqual(await seen[1].json(), { plan: "remy", interval: "year" });
  assert.equal(await fetchBilling({ fetch: async () => Response.json(billed({ account: OTHER })) }, ACCT), null);
  assert.deepEqual(await billingSession({
    fetch: async () => Response.json({ url: "https://billing.stripe.com.example.com/session/fixture" }),
  }, ACCT, { action: "portal" }), { error: "billing_unavailable" });
  let attempts = 0;
  assert.deepEqual(await billingSession({ fetch: async () => {
    attempts++;
    return Response.json({ error: { code: "already_subscribed" } }, { status: 409 });
  } }, ACCT, { action: "checkout", plan: "remy", interval: "month" }), { error: "already_subscribed" });
  assert.equal(attempts, 1);
});

test("private web billing consumes a handoff once and cannot select another account", async () => {
  const sql = memorySql();
  const accounts = new Accounts(sql);
  const { account } = await accounts.invite({});
  const install = "c".repeat(64);
  accounts.join(install, account.id, "mac");
  const otherInstall = "d".repeat(64);
  accounts.join(otherInstall, (await accounts.invite({})).account.id, "mac");
  const seen: string[] = [];
  const env = {
    ENVIRONMENT: "staging", BILLING_TEST: "on", BILLING_TEST_ACCOUNTS: account.id, BILLING_SITE_URL: "https://staging.example.com/billing",
    KEYS_ADMIN: {
      getInstall: async () => ({ ok: true, account: account.id, revoked: false }),
      fetch: async (req: Request) => {
        seen.push(new URL(req.url).pathname);
        return Response.json({ url: "https://billing.stripe.com/p/session/fixture" });
      },
    },
    DIRECTORY: { idFromName: () => "", get: () => directory },
  };
  const directory = new Directory({ storage: { sql } } as never, env as never);
  assert.deepEqual(await directory.openBilling(otherInstall, { action: "site" }), { error: "billing_unavailable" });
  assert.deepEqual(await directory.openBilling(otherInstall, { action: "checkout", plan: "max", interval: "month" }), { error: "billing_unavailable" });
  const site = new BillingSite({} as never, env as never);
  const getCode = async () => {
    const link = await directory.openBilling(install, { action: "site" });
    assert.ok("url" in link);
    return new URL(link.url).hash.slice(1);
  };
  const redeem = (code: string) => new Request("https://billing.internal/session", {
    method: "POST", body: JSON.stringify({ code, action: "portal", account: OTHER }),
  });
  const code = await getCode();
  const replies = await Promise.all([site.fetch(redeem(code)), site.fetch(redeem(code))]);
  assert.deepEqual(replies.map((reply) => reply.status).sort(), [200, 410]);
  assert.deepEqual(seen, [`/v1/accounts/${account.id}/billing/portal`]);
  const next = await getCode();
  accounts.unbind(install);
  assert.equal((await site.fetch(redeem(next))).status, 410);
  assert.equal((await worker.fetch(redeem(next), env as never)).status, 404);
});

test("manual top-up refreshes the paid grant even with no cached billing state", async () => {
  const sql = memorySql();
  const accounts = new Accounts(sql);
  const { account } = await accounts.invite({});
  const install = "c".repeat(64);
  accounts.join(install, account.id, "mac");
  let reads = 0;
  let topups = 0;
  const env = {
    ENVIRONMENT: "staging", BILLING_TEST: "on", BILLING_TEST_ACCOUNTS: account.id,
    KEYS_ADMIN: {
      fetch: async () => {
        reads++;
        return Response.json(billed({ account: account.id, paid_through: iso(Date.now() + DAY) }));
      },
      addTopup: async () => { topups++; return { ok: true }; },
    },
    HOME: { idFromName: () => "", get: () => ({ usageChanged: async () => {} }) },
  };
  const directory = new Directory({ storage: { sql }, waitUntil() {} } as never, env as never);
  const res = await directory.admin(new Request(`https://brain.internal/admin/accounts/${account.id}/topup`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "fixture-1" }),
  }), "binding");
  assert.equal(res.status, 200);
  assert.equal(reads, 1);
  assert.equal(topups, 1);
  assert.equal((await res.json() as { usage: { topups: number } }).usage.topups, 1);
});
