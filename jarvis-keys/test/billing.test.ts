import { createHash, createHmac, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DAY_MS } from "../src/billing-state.ts";
import { loadConfig } from "../src/config.ts";
import type { PcJoinInput } from "../src/ledger.ts";
import worker, { BillingAccount, InstallAdmin, LedgerObject } from "../src/worker.ts";

vi.mock("cloudflare:workers", () => {
  class Runtime {
    constructor(protected ctx: unknown, protected env: unknown) {}
  }
  return { DurableObject: Runtime, WorkerEntrypoint: Runtime };
});

const ALICE = "account_alice";
const BOB = "account_bob";
const time = Date.UTC(2026, 11, 1, 12, 0, 0);
const seconds = (millis: number) => Math.floor(millis / 1000);
const success = "https://staging.example.com/billing/success";
const cancel = "https://staging.example.com/billing/cancel";
const portalReturn = "https://staging.example.com/billing";
const prefix = (mode: "test" | "live") => ["rk", mode, randomUUID().replaceAll("-", "")].join("_");
const json = (data: unknown, status = 200) => Response.json(data, { status });
const payload = (response: Response): Promise<any> => response.json();

function sqlite(): DurableObjectState {
  const db = new DatabaseSync(":memory:");
  return {
    storage: {
      sql: { exec: (query, ...params) => ({ toArray: () => db.prepare(query).all(...params) }) },
      transactionSync: (fn) => {
        db.exec("BEGIN");
        try {
          const result = fn();
          db.exec("COMMIT");
          return result;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      },
    },
  } as DurableObjectState;
}

type StripeCustomer = { id: string; metadata: { remy_account: string }; livemode: false };
type StripeSession = {
  id: string; customer: string; status: "open" | "complete" | "expired"; livemode: false; url: string;
  client_reference_id: string; subscription?: string; expires_at: number; metadata: { remy_checkout_attempt: string };
};
type StripeInvoice = {
  id: string; status: "open" | "paid"; customer: string; livemode: false; subscription: string;
  status_transitions: { finalized_at: number; paid_at?: number };
  amount_paid?: number;
  lines?: { has_more: boolean; data: {
    amount: number; parent: { type: string; subscription_item_details: { subscription_item: string; proration: boolean } };
    pricing: { price_details: { price: string } }; period: { start: number; end: number };
  }[] };
};
type StripeSubscription = {
  id: string; customer: string; livemode: false; status: string; created: number; trial_start: number | null; trial_end: number | null;
  cancel_at_period_end: boolean;
  items: { data: { id: string; price: { id: string }; current_period_start: number; current_period_end: number }[]; has_more: boolean };
  metadata?: Record<string, string>;
  latest_invoice?: StripeInvoice;
};
type Call = { path: string; method: string; key: string | null; form: Record<string, string> };

function harness(overrides: Record<string, unknown> = {}) {
  let now = time;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  vi.spyOn(console, "log").mockImplementation(() => {});
  const customers = new Map<string, StripeCustomer>();
  const sessions = new Map<string, StripeSession>();
  const subscriptions = new Map<string, StripeSubscription>();
  const failures: { id: string; created: number; type: string; livemode: false; data: { object: StripeInvoice } }[] = [];
  const objects = new Map<string, BillingAccount>();
  const calls: Call[] = [];
  const idempotent = new Map<string, { path: string; form: string; value: unknown }>();
  let intercept: ((call: Call) => Response | undefined) | undefined;
  let loseCheckoutReply = false;
  const secret = ["whsec", randomUUID()].join("_");
  const env: ConstructorParameters<typeof InstallAdmin>[1] = {
    LEDGER: { idFromName: () => "ledger", get: () => rpc },
    LIVE_METER: { idFromName: (name) => name, get: () => { throw new Error("unexpected meter"); } },
    BILLING_ACCOUNTS: { idFromName: (name) => name, get: (id) => {
      const name = String(id);
      let instance = objects.get(name);
      if (!instance) objects.set(name, instance = new BillingAccount(sqlite(), env));
      return instance;
    } },
    STRIPE_MODE: "test", STRIPE_SECRET_KEY: prefix("test"), STRIPE_WEBHOOK_SECRET: secret,
    STRIPE_PRICE_REMY_MONTH: "price_remy_month", STRIPE_PRICE_REMY_YEAR: "price_remy_year",
    STRIPE_PRICE_PRO_MONTH: "price_pro_month", STRIPE_PRICE_MAX_MONTH: "price_max_month",
    STRIPE_PORTAL_CONFIGURATION: "bpc_staging", STRIPE_CHECKOUT_SUCCESS_URL: success,
    STRIPE_CHECKOUT_CANCEL_URL: cancel, STRIPE_PORTAL_RETURN_URL: portalReturn,
    DEFAULT_TIER: "none", OPENAI_API_KEY: "simulated", TYPESAFE_API_KEY: "simulated", ADMIN_TOKEN: randomUUID(),
    ...overrides,
  };
  const ledgerStorage = sqlite();
  let ledger: LedgerObject;
  let rpc: LedgerObject;
  const reloadLedger = () => {
    ledger = new LedgerObject(ledgerStorage, env);
    rpc = new Proxy(ledger, { get(target, name) {
      const method = Reflect.get(target, name);
      return typeof method === "function" ? async (...args: unknown[]) => method.apply(target, args) : method;
    } });
  };
  reloadLedger();
  const ctx = { waitUntil: (_: Promise<unknown>) => {} };
  const admin = new InstallAdmin(ctx, env);
  const hosted = vi.fn(async () => json({ output: [], usage: { input_tokens: 10, output_tokens: 5 } }));
  const upstream = vi.fn(async (input: string, init: RequestInit) => {
    const url = new URL(input);
    if (url.href === "https://api.openai.com/v1/responses") return hosted();
    expect(url.origin).toBe("https://api.stripe.com");
    expect(new Headers(init.headers).get("stripe-version")).toBe("2025-03-31.basil");
    const path = url.pathname;
    const method = init.method ?? "GET";
    const key = new Headers(init.headers).get("idempotency-key");
    const form = Object.fromEntries(new URLSearchParams(String(init.body ?? "")));
    const call = { path, method, key, form };
    calls.push(call);
    const intercepted = intercept?.(call);
    if (intercepted) return intercepted;
    const cached = key ? idempotent.get(key) : undefined;
    if (cached) {
      if (cached.path !== path || cached.form !== JSON.stringify(form)) {
        return json({ error: { type: "idempotency_error" } }, 400);
      }
      return json(cached.value);
    }
    const remember = (value: unknown) => {
      if (key) idempotent.set(key, { path, form: JSON.stringify(form), value: structuredClone(value) });
      return json(value);
    };
    if (path === "/v1/customers" && method === "POST") {
      const id = `cus_${customers.size + 1}`;
      const customer = { id, metadata: { remy_account: form["metadata[remy_account]"] }, livemode: false as const };
      customers.set(id, customer);
      return remember(customer);
    }
    if (path.startsWith("/v1/customers/")) return json(customers.get(path.split("/").at(-1)!) ?? {}, 200);
    if (path === "/v1/checkout/sessions" && method === "GET") {
      for (const session of sessions.values()) {
        if (session.status === "open" && session.expires_at <= seconds(now)) session.status = "expired";
      }
      return json({ data: [...sessions.values()].filter((session) =>
        session.customer === url.searchParams.get("customer")
        && (!url.searchParams.has("status") || session.status === url.searchParams.get("status"))
        && (!url.searchParams.has("subscription") || session.subscription === url.searchParams.get("subscription"))), has_more: false });
    }
    if (path === "/v1/checkout/sessions" && method === "POST") {
      const id = `cs_test_${sessions.size + 1}`;
      const session: StripeSession = {
        id, customer: form.customer, status: "open", livemode: false, url: `https://checkout.stripe.com/c/pay/${id}`,
        client_reference_id: form.client_reference_id, expires_at: Number(form.expires_at),
        metadata: { remy_checkout_attempt: form["metadata[remy_checkout_attempt]"] },
      };
      sessions.set(id, session);
      const response = remember(session);
      if (loseCheckoutReply) { loseCheckoutReply = false; throw new Error("connection interrupted"); }
      return response;
    }
    if (path.startsWith("/v1/checkout/sessions/")) {
      const session = sessions.get(path.split("/")[4]);
      if (!session) return json({}, 404);
      if (path.endsWith("/expire")) {
        if (session.status !== "open") return json({}, 400);
        session.status = "expired";
      }
      return json(session);
    }
    if (path === "/v1/subscriptions") {
      return json({ data: [...subscriptions.values()].filter((sub) => sub.customer === url.searchParams.get("customer")), has_more: false });
    }
    if (path.startsWith("/v1/subscriptions/")) {
      const subscription = subscriptions.get(path.split("/")[3]);
      return subscription ? json(subscription) : json({}, 404);
    }
    if (path === "/v1/billing_portal/sessions") {
      return remember({ customer: form.customer, livemode: false, url: `https://billing.stripe.com/p/session/${form.customer}` });
    }
    if (path === "/v1/events") {
      expect(url.searchParams.get("type")).toBe("invoice.payment_failed");
      return json({ data: failures.filter((failure) => failure.created >= Number(url.searchParams.get("created[gte]"))), has_more: false });
    }
    throw new Error(`Unexpected mocked Stripe call: ${path}`);
  });
  vi.stubGlobal("fetch", upstream);

  const request = (path: string, init?: RequestInit) => new Request(`https://keys.example.test${path}`, init);
  const route = (account: string, suffix = "") => `/v1/accounts/${encodeURIComponent(account)}/billing${suffix}`;
  const checkout = (account = ALICE, key = "checkout_1", body: object = { plan: "pro", interval: "month" }) =>
    admin.fetch(request(route(account, "/checkout"), {
      method: "POST", headers: { "idempotency-key": key }, body: JSON.stringify(body),
    }));
  const portal = (account = ALICE, key = "portal_1") =>
    admin.fetch(request(route(account, "/portal"), { method: "POST", headers: { "idempotency-key": key } }));
  const snapshot = async (account = ALICE) => payload(await admin.fetch(request(route(account))));
  const register = async () => {
    const response = await worker.fetch(request("/v1/installs", { method: "POST" }), env, ctx);
    expect(response.status).toBe(201);
    const { token, installID } = await payload(response);
    const tokenHash = createHash("sha256").update(token).digest("hex");
    return { token, tokenHash, installID };
  };
  const newInstall = async () => {
    const { tokenHash, installID } = await register();
    return { tokenHash, installID };
  };
  const responses = ({ token }: { token: string }) => worker.fetch(request("/v1/responses", {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-6.1-terra", input: [], max_output_tokens: 1000 }),
  }), env, ctx);
  const customer = (account = ALICE) => [...customers.values()].find((value) => value.metadata.remy_account === account)!;
  let invoices = 0;
  const settle = (sub: StripeSubscription, from = seconds(now), through = sub.items.data[0].current_period_end) => {
    const item = sub.items.data[0];
    item.current_period_start = from;
    item.current_period_end = through;
    sub.status = "active";
    sub.latest_invoice = {
      id: `in_fixture_${++invoices}`, customer: sub.customer, subscription: sub.id, livemode: false,
      status: "paid", amount_paid: 10000,
      status_transitions: { finalized_at: from, paid_at: seconds(now) },
      lines: { has_more: false, data: [{
        amount: 10000, parent: {
          type: "subscription_item_details", subscription_item_details: { subscription_item: item.id, proration: false },
        },
        pricing: { price_details: { price: item.price.id } }, period: { start: from, end: through },
      }] },
    };
  };
  const subscription = (account = ALICE, fields: Partial<StripeSubscription> = {}) => {
    const result: StripeSubscription = {
      id: `sub_${subscriptions.size + 1}`, customer: customer(account).id, status: "active", livemode: false,
      created: seconds(now), trial_start: null, trial_end: null, cancel_at_period_end: false,
      items: { data: [{
        id: `si_${subscriptions.size + 1}`, price: { id: "price_pro_month" },
        current_period_start: seconds(now), current_period_end: seconds(now + 30 * DAY_MS),
      }], has_more: false },
      ...fields,
    };
    subscriptions.set(result.id, result);
    if (result.status === "active" && !result.latest_invoice) settle(result);
    return result;
  };
  const completeCheckout = (sub: StripeSubscription, sessionId = "cs_test_1") => {
    const session = sessions.get(sessionId)!;
    session.status = "complete";
    session.subscription = sub.id;
    sub.metadata = { ...session.metadata };
  };
  const failure = (sub: StripeSubscription, millis: number) => {
    sub.status = "past_due";
    if (sub.latest_invoice?.status !== "open") {
      sub.latest_invoice = {
        id: `in_fixture_${++invoices}`, status: "open", customer: sub.customer, livemode: false, subscription: sub.id,
        status_transitions: { finalized_at: seconds(millis) - 15 },
      };
    }
    failures.unshift({
      id: `evt_failure_${failures.length}`, created: seconds(millis), type: "invoice.payment_failed", livemode: false,
      data: { object: sub.latest_invoice },
    });
  };
  let events = 0;
  const send = (sub: StripeSubscription, options: {
    id?: string; signedAt?: number; created?: number; live?: boolean; forged?: boolean; eventStatus?: string; type?: string;
  } = {}) => {
    const type = options.type ?? "customer.subscription.updated";
    const data = type.startsWith("invoice.")
      ? { id: sub.latest_invoice?.id ?? "in_fixture", customer: sub.customer, parent: { subscription_details: { subscription: sub.id } } }
      : { ...sub, status: options.eventStatus ?? sub.status };
    const body = JSON.stringify({
      id: options.id ?? `evt_${++events}`, created: options.created ?? seconds(now),
      livemode: options.live ?? false, type, data: { object: data },
    });
    const signedAt = options.signedAt ?? seconds(now);
    const signature = createHmac("sha256", options.forged ? randomUUID() : secret).update(`${signedAt}.${body}`).digest("hex");
    return worker.fetch(request("/v1/stripe/webhook", { method: "POST", body, headers: { "stripe-signature": `t=${signedAt},v1=${signature}` } }), env, ctx);
  };
  return {
    admin, checkout, portal, snapshot, subscription, customer, newInstall, send, env, ctx, request, route, get ledger() { return ledger; }, calls, sessions,
    completeCheckout, failure, settle, register, responses, hosted, ledgerStorage, reloadLedger,
    setClock: (time: number) => { now = time; },
    intercept: (fn?: typeof intercept) => { intercept = fn; },
    loseNextCheckout: () => { loseCheckoutReply = true; },
    stripeEnabled: (enabled: boolean) => {
      env.STRIPE_SECRET_KEY = enabled ? prefix("test") : undefined;
      env.STRIPE_WEBHOOK_SECRET = enabled ? secret : undefined;
      reloadLedger();
    },
    fallbackUntil: (value?: string) => {
      env.BETA_FALLBACK_UNTIL = value;
      reloadLedger();
    },
  };
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("PC join activation", () => {
  const envelope = (
    issuer: { tokenHash: string }, applicant: { tokenHash: string },
    options: Pick<PcJoinInput, "home" | "grant"> = { home: "owner", grant: { kind: "owner" } },
  ): PcJoinInput => ({
    join: `pcj_${randomUUID()}`, issuer: issuer.tokenHash, applicant: applicant.tokenHash,
    expires: time + 10 * 60_000, ...options,
  });

  it("keeps Responses closed before commit, including when writing the receipt fails", async () => {
    const h = harness();
    const issuer = await h.register();
    const applicant = await h.register();
    await h.admin.setTier(issuer, "developer");
    const input = envelope(issuer, applicant);
    expect(await h.admin.pcJoin("status", input)).toBe("pending");
    expect((await payload(await h.responses(applicant))).error.code).toBe("sign_in_required");
    const sql = h.ledgerStorage.storage.sql;
    sql.exec(`CREATE TRIGGER failed_pc_join BEFORE INSERT ON pc_join_receipts
      BEGIN SELECT RAISE(ABORT, 'fixture receipt failure'); END`).toArray();
    await expect(h.admin.pcJoin("activate", input)).rejects.toThrow("fixture receipt failure");
    expect(await h.admin.pcJoin("status", input)).toBe("pending");
    expect(await h.admin.getInstall(applicant)).toMatchObject({ tier: null, plan: null });
    expect((await payload(await h.responses(applicant))).error.code).toBe("sign_in_required");
    expect(h.hosted).not.toHaveBeenCalled();
    sql.exec("DROP TRIGGER failed_pc_join").toArray();
    expect(await h.admin.pcJoin("activate", input)).toBe("applied");
    expect((await h.responses(applicant)).status).toBe(200);
    expect(h.hosted).toHaveBeenCalledOnce();
  });

  it("reconciles a lost commit reply without reverting subsequent applicant or issuer changes", async () => {
    const h = harness();
    const issuer = await h.register();
    const applicant = await h.register();
    await h.admin.setTier(issuer, "developer");
    const input = envelope(issuer, applicant);
    const original = h.ledger.pcJoin.bind(h.ledger);
    vi.spyOn(h.ledger, "pcJoin").mockImplementationOnce((...args) => {
      expect(original(...args)).toBe("applied");
      throw new Error("fixture lost response");
    });
    await expect(h.admin.pcJoin("activate", input)).rejects.toThrow("fixture lost response");
    expect((await h.responses(applicant)).status).toBe(200);
    h.stripeEnabled(false);
    await h.admin.setTier(applicant, "none");
    await h.admin.revoke(applicant);
    await h.admin.revoke(issuer);
    h.setClock(input.expires + 1);
    for (const command of ["status", "cancel", "activate"] as const) {
      expect(await h.admin.pcJoin(command, input)).toBe("revoked");
    }
    expect(await h.admin.getInstall(applicant)).toMatchObject({ tier: "none", revoked: true });
    expect((await payload(await h.responses(applicant))).error.code).toBe("revoked");
  });

  it("fences activation behind exact cancellation, including the grant, expiry and both credentials", async () => {
    const h = harness();
    const issuer = await h.register();
    const applicant = await h.register();
    await h.admin.setTier(issuer, "developer");
    const input = envelope(issuer, applicant);
    expect(await Promise.all([h.admin.pcJoin("cancel", input), h.admin.pcJoin("activate", input)])).toEqual(["revoked", "revoked"]);
    expect(await h.admin.pcJoin("status", input)).toBe("revoked");
    for (const changed of [
      { ...input, applicant: "a".repeat(64) },
      { ...input, issuer: "b".repeat(64) },
      { ...input, expires: input.expires + 1 },
      { ...input, home: ALICE, grant: { kind: "billing" as const } },
    ]) {
      for (const command of ["status", "cancel", "activate"] as const) {
        expect(await h.admin.pcJoin(command, changed)).toBe("refused");
      }
    }
    expect((await payload(await h.responses(applicant))).error.code).toBe("sign_in_required");
    expect(h.hosted).not.toHaveBeenCalled();
  });

  it("checks issuer revocation in the activation transaction, even after a successful earlier issuer read", async () => {
    const h = harness();
    const issuer = await h.register();
    const applicant = await h.register();
    await h.admin.setTier(issuer, "developer");
    const input = envelope(issuer, applicant);
    expect(await h.admin.getInstall(issuer)).toMatchObject({ revoked: false, tier: "developer" });
    const activate = Promise.resolve().then(() => h.admin.pcJoin("activate", input));
    h.ledger.setRevoked({ installID: issuer.installID, revoked: true, now: time });
    expect(await activate).toBe("revoked");
    h.ledger.setRevoked({ installID: issuer.installID, revoked: false, now: time });
    expect(await h.admin.pcJoin("status", input)).toBe("revoked");
    expect(await h.admin.pcJoin("activate", input)).toBe("revoked");
    expect((await payload(await h.responses(applicant))).error.code).toBe("sign_in_required");
    expect(h.hosted).not.toHaveBeenCalled();
  });

  it("records positive applicant revocation but does not treat an unknown credential as revoked", async () => {
    const h = harness();
    const issuer = await h.register();
    const applicant = await h.register();
    await h.admin.setTier(issuer, "developer");
    const input = envelope(issuer, applicant);
    const unknown = { ...input, applicant: "a".repeat(64) };
    expect(await h.admin.pcJoin("activate", unknown)).toBe("refused");
    expect(await h.admin.pcJoin("status", unknown)).toBe("pending");
    h.ledger.setRevoked({ installID: applicant.installID, revoked: true, now: time });
    expect(await h.admin.pcJoin("activate", input)).toBe("revoked");
    h.ledger.setRevoked({ installID: applicant.installID, revoked: false, now: time });
    expect(await h.admin.pcJoin("activate", input)).toBe("revoked");
    expect((await payload(await h.responses(applicant))).error.code).toBe("sign_in_required");
  });

  it("enforces gateway expiry and pause without changing an unactivated applicant", async () => {
    const h = harness();
    const issuer = await h.register();
    const applicant = await h.register();
    await h.admin.setTier(issuer, "developer");
    const input = envelope(issuer, applicant);
    h.ledger.setPaused(true);
    expect(await h.admin.pcJoin("activate", input)).toBe("refused");
    h.ledger.setPaused(false);
    h.env.PAUSED = " yes ";
    expect(await h.admin.pcJoin("activate", input)).toBe("refused");
    h.env.PAUSED = "0";
    h.setClock(input.expires);
    expect(await h.admin.pcJoin("status", input)).toBe("expired");
    expect(await h.admin.pcJoin("activate", input)).toBe("expired");
    expect((await payload(await h.responses(applicant))).error.code).toBe("sign_in_required");
    expect(await h.admin.pcJoin("cancel", input)).toBe("revoked");
    expect(await h.admin.pcJoin("status", input)).toBe("revoked");
  });

  it("refuses an applicant with any old tier or either gateway membership, and a linked owner issuer", async () => {
    const h = harness();
    const issuer = await h.register();
    const demoted = await h.register();
    const google = await h.register();
    const billing = await h.register();
    const fresh = await h.register();
    await h.admin.setTier(issuer, "developer");
    await h.admin.setTier(demoted, "none");
    h.ledger.linkAccount({ installID: google.installID, accountID: "google:fixture", email: "fixture@example.test", now: time });
    await h.admin.linkInstall(billing, { account: ALICE });
    for (const [applicant, code] of [[demoted, "sign_in_required"], [google, "not_admitted"], [billing, "not_admitted"]] as const) {
      expect(await h.admin.pcJoin("activate", envelope(issuer, applicant))).toBe("refused");
      expect((await payload(await h.responses(applicant))).error.code).toBe(code);
    }
    h.ledger.linkAccount({ installID: issuer.installID, accountID: "google:fixture", email: "fixture@example.test", now: time });
    expect(await h.admin.pcJoin("activate", envelope(issuer, fresh))).toBe("refused");
    expect((await payload(await h.responses(fresh))).error.code).toBe("sign_in_required");
    expect(h.hosted).not.toHaveBeenCalled();
  });

  it("inherits the existing classic plan and trial and refuses a different plan or end", async () => {
    const h = harness({ STRIPE_SECRET_KEY: undefined });
    const issuer = await h.register();
    const applicant = await h.register();
    const trialEndsAt = time + DAY_MS;
    await h.admin.setTier(issuer, "member", "trial", { account: ALICE, trialEndsAt });
    const input = envelope(issuer, applicant, { home: ALICE, grant: { kind: "member", plan: "trial", trialEndsAt } });
    const otherEnd = { ...input, grant: { kind: "member", plan: "trial", trialEndsAt: trialEndsAt + 1 } } as const;
    const otherPlan = { ...input, grant: { kind: "member", plan: "pro" } } as const;
    expect(await h.admin.pcJoin("activate", otherEnd)).toBe("refused");
    expect(await h.admin.pcJoin("activate", otherPlan)).toBe("refused");
    expect(await h.admin.pcJoin("activate", { ...input, home: BOB })).toBe("refused");
    expect((await payload(await h.responses(applicant))).error.code).toBe("sign_in_required");
    expect(await h.admin.pcJoin("activate", input)).toBe("applied");
    expect(await h.admin.getInstall(applicant)).toMatchObject({ account: ALICE, tier: "member", plan: "trial", trialEndsAt });
    expect((await h.responses(applicant)).status).toBe(200);
    expect(await h.admin.pcJoin("status", otherEnd)).toBe("refused");
    expect(await h.admin.pcJoin("cancel", otherPlan)).toBe("refused");
    h.setClock(trialEndsAt);
    expect((await payload(await h.responses(applicant))).error.code).toBe("trial_ended");
  });

  it("distinguishes billing links from classic member grants, even before the account is paid", async () => {
    const h = harness();
    const issuer = await h.register();
    const applicant = await h.register();
    await h.admin.linkInstall(issuer, { account: ALICE });
    const input = envelope(issuer, applicant, { home: ALICE, grant: { kind: "billing" } });
    const classic = { ...input, grant: { kind: "member" } } as const;
    expect(await h.admin.pcJoin("activate", classic)).toBe("refused");
    expect(await h.admin.pcJoin("activate", { ...input, home: BOB })).toBe("refused");
    h.stripeEnabled(false);
    expect(await h.admin.pcJoin("activate", input)).toBe("refused");
    h.stripeEnabled(true);
    expect(await h.admin.getInstall(applicant)).not.toHaveProperty("account");
    expect((await payload(await h.responses(applicant))).error.code).toBe("sign_in_required");
    expect(await h.admin.pcJoin("activate", input)).toBe("applied");
    expect(await h.admin.pcJoin("status", classic)).toBe("refused");
    expect(await h.admin.getInstall(applicant)).toMatchObject({ account: ALICE, tier: "none" });
    expect((await payload(await h.responses(applicant))).error.code).toBe("not_admitted");
    expect(h.hosted).not.toHaveBeenCalled();
    expect((await h.checkout()).status).toBe(200);
    expect((await h.send(h.subscription())).status).toBe(200);
    expect((await h.responses(applicant)).status).toBe(200);
  });

  it("tombstones a refused join without removing the applicant's independent grant", async () => {
    const h = harness();
    const issuer = await h.register();
    const applicant = await h.register();
    await h.admin.setTier(issuer, "developer");
    await h.admin.setTier(applicant, "developer");
    const input = envelope(issuer, applicant);
    expect(await h.admin.pcJoin("activate", input)).toBe("refused");
    expect(await h.admin.pcJoin("withdraw", input)).toBe("revoked");
    expect(await h.admin.pcJoin("activate", input)).toBe("revoked");
    expect(await h.admin.getInstall(applicant)).toMatchObject({ tier: "developer", revoked: false });
    expect((await h.responses(applicant)).status).toBe(200);

    const fresh = await h.register();
    const pending = envelope(issuer, fresh);
    expect(await Promise.all([h.admin.pcJoin("withdraw", pending), h.admin.pcJoin("activate", pending)])).toEqual(["revoked", "revoked"]);
    expect((await payload(await h.responses(fresh))).error.code).toBe("sign_in_required");
  });

  it("withdraws an applied owner grant atomically, without revoking the install or rewriting a later grant", async () => {
    const h = harness();
    const issuer = await h.register();
    const applicant = await h.register();
    await h.admin.setTier(issuer, "developer");
    const input = envelope(issuer, applicant);
    expect(await h.admin.pcJoin("activate", input)).toBe("applied");
    expect(await h.admin.pcJoin("cancel", input)).toBe("applied");
    expect(await h.admin.pcJoin("withdraw", { ...input, expires: input.expires + 1 })).toBe("refused");
    const sql = h.ledgerStorage.storage.sql;
    sql.exec(`CREATE TRIGGER failed_withdraw BEFORE UPDATE ON pc_join_receipts
      BEGIN SELECT RAISE(ABORT, 'fixture withdraw failure'); END`).toArray();
    await expect(h.admin.pcJoin("withdraw", input)).rejects.toThrow("fixture withdraw failure");
    expect(await h.admin.pcJoin("status", input)).toBe("applied");
    expect((await h.responses(applicant)).status).toBe(200);
    sql.exec("DROP TRIGGER failed_withdraw").toArray();
    h.setClock(input.expires + 1);
    expect(await h.admin.pcJoin("withdraw", input)).toBe("revoked");
    expect(await h.admin.pcJoin("status", input)).toBe("revoked");
    expect(await h.admin.getInstall(applicant)).toMatchObject({ tier: "none", plan: null, revoked: false });
    expect((await payload(await h.responses(applicant))).error.code).toBe("sign_in_required");
    await h.admin.setTier(applicant, "developer");
    expect(await h.admin.pcJoin("withdraw", input)).toBe("revoked");
    expect((await h.responses(applicant)).status).toBe(200);
  });

  it("withdraws the revoked join's own grant so credential restoration cannot reopen its hosted access", async () => {
    const h = harness();
    const issuer = await h.register();
    const applicant = await h.register();
    await h.admin.setTier(issuer, "developer");
    const input = envelope(issuer, applicant);
    expect(await h.admin.pcJoin("activate", input)).toBe("applied");
    expect((await h.responses(applicant)).status).toBe(200);
    await h.admin.revoke(applicant);
    expect(await h.admin.pcJoin("status", input)).toBe("revoked");
    expect(await h.admin.getInstall(applicant)).toMatchObject({ tier: "developer", revoked: true });
    const restore = () => worker.fetch(h.request(`/admin/installs/${applicant.installID}/restore`, {
      method: "POST", headers: { authorization: `Bearer ${h.env.ADMIN_TOKEN}` },
    }), h.env, { waitUntil() {} });
    const sql = h.ledgerStorage.storage.sql;
    sql.exec(`CREATE TRIGGER failed_withdraw BEFORE UPDATE ON pc_join_receipts
      BEGIN SELECT RAISE(ABORT, 'fixture withdraw unavailable'); END`).toArray();
    await expect(h.admin.pcJoin("withdraw", input)).rejects.toThrow("fixture withdraw unavailable");
    const blocked = await restore();
    expect(blocked.status).toBe(409);
    expect((await payload(blocked)).error.code).toBe("join_pending");
    expect(await h.admin.pcJoin("confirm", input)).toBe("revoked");
    expect((await restore()).status).toBe(409);
    expect((await payload(await h.responses(applicant))).error.code).toBe("revoked");
    sql.exec("DROP TRIGGER failed_withdraw").toArray();
    expect(await h.admin.pcJoin("withdraw", input)).toBe("revoked");
    expect((await restore()).status).toBe(200);
    expect(await h.admin.getInstall(applicant)).toMatchObject({ tier: "none", revoked: false });
    expect((await payload(await h.responses(applicant))).error.code).toBe("sign_in_required");
  });

  it("preserves confirmation across a lost reply, revoke, restart, and restore", async () => {
    const h = harness();
    const issuer = await h.register();
    const applicant = await h.register();
    await h.admin.setTier(issuer, "developer");
    const input = envelope(issuer, applicant);
    expect(await h.admin.pcJoin("confirm", input)).toBe("refused");
    expect(await h.admin.pcJoin("activate", input)).toBe("applied");
    expect(await h.admin.pcJoin("confirm", { ...input, expires: input.expires + 1 })).toBe("refused");
    const commit = h.ledger.pcJoin.bind(h.ledger);
    vi.spyOn(h.ledger, "pcJoin").mockImplementationOnce((...args) => {
      expect(commit(...args)).toBe("confirmed");
      throw new Error("fixture lost confirmation");
    });
    await expect(h.admin.pcJoin("confirm", input)).rejects.toThrow("fixture lost confirmation");
    await h.admin.revoke(applicant);
    h.reloadLedger();
    for (const command of ["status", "confirm", "activate", "cancel"] as const) {
      expect(await h.admin.pcJoin(command, input)).toBe("confirmed_revoked");
    }
    expect((await payload(await h.responses(applicant))).error.code).toBe("revoked");
    expect(await h.ledger.setRevoked({ installID: applicant.installID, revoked: false, now: time })).toBe(true);
    expect(await h.admin.pcJoin("status", input)).toBe("confirmed");
    expect((await h.responses(applicant)).status).toBe(200);
  });

  it("withdraws a classic attachment after a same-account plan update without changing the home's plan", async () => {
    const h = harness({ STRIPE_SECRET_KEY: undefined });
    const issuer = await h.register();
    const applicant = await h.register();
    await h.admin.setTier(issuer, "member", "pro", { account: ALICE });
    const input = envelope(issuer, applicant, { home: ALICE, grant: { kind: "member", plan: "pro" } });
    expect(await h.admin.pcJoin("activate", input)).toBe("applied");
    expect(await h.admin.setTier(applicant, "member", "max", { account: ALICE })).toMatchObject({ plan: "max" });
    expect(await h.admin.pcJoin("withdraw", { ...input, grant: { kind: "member", plan: "max" } })).toBe("refused");
    expect((await h.responses(applicant)).status).toBe(200);
    expect(await h.admin.pcJoin("withdraw", input)).toBe("revoked");
    const after = await h.admin.getInstall(applicant);
    expect(after).toMatchObject({ tier: "none", plan: null, revoked: false });
    expect(after).not.toHaveProperty("account");
    expect((await payload(await h.responses(applicant))).error.code).toBe("sign_in_required");
    expect(await h.admin.getInstall(issuer)).toMatchObject({ account: ALICE, tier: "member", plan: "max" });
  });

  it("withdraws only the owned billing attachment, leaving a separate Google membership intact", async () => {
    const h = harness();
    const issuer = await h.register();
    const applicant = await h.register();
    await h.admin.linkInstall(issuer, { account: ALICE });
    const input = envelope(issuer, applicant, { home: ALICE, grant: { kind: "billing" } });
    expect(await h.admin.pcJoin("activate", input)).toBe("applied");
    expect((await h.checkout()).status).toBe(200);
    expect((await h.send(h.subscription())).status).toBe(200);
    expect((await h.responses(applicant)).status).toBe(200);
    const google = { accountID: "google:fixture", email: "fixture@example.test" };
    h.ledger.linkAccount({ installID: applicant.installID, ...google, now: time });
    h.ledger.setAccountTier({ email: google.email, tier: "jarvis" });
    expect(await h.admin.pcJoin("withdraw", input)).toBe("revoked");
    expect(await h.admin.getInstall(applicant)).toMatchObject({ tier: "none", plan: null, revoked: false });
    expect(await h.admin.getInstall(applicant)).not.toHaveProperty("account");
    expect((await h.responses(applicant)).status).toBe(200);
    h.ledger.unlinkAccount({ installID: applicant.installID });
    expect((await payload(await h.responses(applicant))).error.code).toBe("sign_in_required");
    expect(await h.admin.getInstall(issuer)).toMatchObject({ account: ALICE, tier: "member" });
  });

  it("leaves a new billing attachment to the same account alone after unlink and relink", async () => {
    const h = harness();
    const issuer = await h.register();
    const applicant = await h.register();
    await h.admin.linkInstall(issuer, { account: ALICE });
    const input = envelope(issuer, applicant, { home: ALICE, grant: { kind: "billing" } });
    expect(await h.admin.pcJoin("activate", input)).toBe("applied");
    expect(await h.admin.setTier(applicant, "none")).not.toHaveProperty("account");
    expect(await h.admin.linkInstall(applicant, { account: ALICE })).toMatchObject({ account: ALICE });
    expect((await h.checkout()).status).toBe(200);
    expect((await h.send(h.subscription())).status).toBe(200);
    expect(await h.admin.pcJoin("withdraw", input)).toBe("revoked");
    expect(await h.admin.getInstall(applicant)).toMatchObject({ account: ALICE, tier: "member", revoked: false });
    expect((await h.responses(applicant)).status).toBe(200);
  });

  it("does not reclaim a classic grant after an independent move and return to the original account", async () => {
    const h = harness({ STRIPE_SECRET_KEY: undefined });
    const issuer = await h.register();
    const applicant = await h.register();
    await h.admin.setTier(issuer, "member", "pro", { account: ALICE });
    const input = envelope(issuer, applicant, { home: ALICE, grant: { kind: "member", plan: "pro" } });
    expect(await h.admin.pcJoin("activate", input)).toBe("applied");
    expect(await h.admin.setTier(applicant, "member", "pro", { account: BOB })).toMatchObject({ account: BOB });
    expect(await h.admin.pcJoin("status", input)).toBe("superseded");
    expect(await h.admin.setTier(applicant, "member", "pro", { account: ALICE })).toMatchObject({ account: ALICE });
    for (const command of ["status", "cancel", "activate"] as const) {
      expect(await h.admin.pcJoin(command, input)).toBe("superseded");
    }
    expect(await h.admin.pcJoin("withdraw", input)).toBe("revoked");
    expect(await h.admin.getInstall(applicant)).toMatchObject({ account: ALICE, tier: "member", plan: "pro", revoked: false });
    expect((await h.responses(applicant)).status).toBe(200);
  });
});

describe("account billing v1", () => {
  it("refuses live keys, live mode, and absent staged storage without calling Stripe", async () => {
    for (const overrides of [
      { STRIPE_SECRET_KEY: prefix("live") }, { STRIPE_MODE: "live" },
      { BILLING_ACCOUNTS: undefined }, { STRIPE_PRICE_MAX_MONTH: "price_pro_month" },
      { STRIPE_PORTAL_RETURN_URL: "http://staging.example.com" },
    ]) {
      const h = harness(overrides);
      const result = await h.checkout();
      expect(result.status).toBe(503);
      expect((await payload(result)).error.code).toBe("billing_unavailable");
      const hook = await worker.fetch(h.request("/v1/stripe/webhook", { method: "POST" }), h.env, h.ctx);
      expect(hook.status).toBe(503);
      expect(h.calls).toHaveLength(0);
      vi.restoreAllMocks();
    }
  });

  it("serves all three named binding routes and never exposes them on public fetch", async () => {
    const h = harness();
    const fresh = await h.snapshot();
    expect(fresh).toEqual({
      version: 1, account: ALICE, plan: null, interval: null, state: "free", grant: "none", grant_source: "none", trial_end: null, paid_through: null,
      cancel_at_period_end: false, as_of: null, revision: 0,
    });
    expect((await h.checkout()).status).toBe(200);
    expect((await h.portal()).status).toBe(200);
    const count = h.calls.length;
    for (const [method, suffix] of [["GET", ""], ["POST", "/checkout"], ["POST", "/portal"]]) {
      const response = await worker.fetch(h.request(h.route(ALICE, suffix), {
        method, headers: { "idempotency-key": "valid", "authorization": `Bearer ${h.env.ADMIN_TOKEN}` },
      }), h.env, h.ctx);
      expect(response.status).toBe(404);
    }
    for (const endpoint of ["checkout", "portal"]) {
      const response = await worker.fetch(h.request(`/v1/billing/${endpoint}`, { method: "POST" }), h.env, h.ctx);
      expect(response.status).toBe(503);
    }
    for (const method of ["setTier", "revoke", "linkInstall", "getInstall", "addTopup", "pcJoin"]) {
      const response = await h.admin.fetch(h.request(`/${method}`, { method: "POST" }));
      expect(response.status).toBe(404);
    }
    expect(h.calls).toHaveLength(count);
  });

  it("refuses an unsigned, forged, stale or live event before reaching billing storage or Stripe", async () => {
    const h = harness();
    expect((await h.checkout()).status).toBe(200);
    const sub = h.subscription();
    const before = h.calls.length;
    const unsigned = await worker.fetch(h.request("/v1/stripe/webhook", { method: "POST", body: "{}" }), h.env, h.ctx);
    expect(unsigned.status).toBe(400);
    expect((await payload(unsigned)).error.code).toBe("bad_signature");
    for (const [options, code] of [
      [{ forged: true }, "bad_signature"],
      [{ signedAt: seconds(time) - 301 }, "bad_signature"],
      [{ signedAt: seconds(time) + 301 }, "bad_signature"],
      [{ live: true }, "wrong_stripe_mode"],
    ] as const) {
      const result = await h.send(sub, options);
      expect(result.status).toBe(400);
      expect((await payload(result)).error.code).toBe(code);
    }
    expect(h.calls).toHaveLength(before);
    expect((await h.snapshot()).grant).toBe("none");
  });

  it("refuses customer metadata pointing at another account and retries a corrected delivery", async () => {
    const h = harness();
    await h.checkout();
    await h.checkout(BOB, "bob_checkout");
    const sub = h.subscription();
    const stripeCustomer = h.customer();
    stripeCustomer.metadata.remy_account = BOB;
    const result = await h.send(sub, { id: "evt_wrong_account" });
    expect(result.status).toBe(400);
    expect((await payload(result)).error.code).toBe("customer_mismatch");
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("billing_customer_mismatch"));
    expect((await h.snapshot()).grant).toBe("none");
    expect((await h.snapshot(BOB)).grant).toBe("none");
    stripeCustomer.metadata.remy_account = ALICE;
    expect((await h.send(sub, { id: "evt_wrong_account" })).status).toBe(200);
    expect((await h.snapshot()).grant).toBe("member");
  });

  it("deduplicates event IDs and doesn't re-fetch Stripe or alter the revision on replay", async () => {
    const h = harness();
    await h.checkout();
    const sub = h.subscription();
    expect((await h.send(sub, { id: "evt_replay" })).status).toBe(200);
    const before = await h.snapshot();
    expect(before).toMatchObject({ state: "paid", grant: "member", plan: "pro", interval: "month" });
    const count = h.calls.length;
    sub.status = "canceled";
    expect((await h.send(sub, { id: "evt_replay" })).status).toBe(200);
    expect(h.calls).toHaveLength(count);
    expect(await h.snapshot()).toEqual(before);
  });

  it("denies a Stripe subscription on an unknown price even when the event claims a known one", async () => {
    const h = harness();
    await h.checkout();
    const install = await h.newInstall();
    await h.admin.linkInstall(install, { account: ALICE });
    const sub = h.subscription();
    expect((await h.send(sub)).status).toBe(200);
    expect(await h.ledger.checkHostedAccess({ ...install, now: time })).toBeNull();
    const apiPath = `/v1/subscriptions/${sub.id}`;
    h.intercept(({ path }) => path === apiPath ? json({
      ...sub, items: { data: [{ ...sub.items.data[0], price: { id: "price_unknown" } }], has_more: false },
    }) : undefined);
    expect((await h.send(sub)).status).toBe(200);
    expect(await h.snapshot()).toMatchObject({ state: "free", grant: "none", plan: null, interval: null });
    expect(await h.ledger.checkHostedAccess({ ...install, now: time })).toMatchObject({ status: 403 });
  });

  it("doesn't issue a cross-account checkout URL or accept caller-selected prices or return URLs", async () => {
    const h = harness();
    for (const body of [
      { plan: "pro", interval: "month", account: BOB }, { plan: "price_pro_month", interval: "month" },
      { plan: "pro", interval: "year" }, { plan: "max", interval: "month", success_url: "https://example.com" },
    ]) expect((await h.checkout(ALICE, "invalid", body)).status).toBe(400);
    expect(h.calls).toHaveLength(0);
    expect((await h.checkout(ALICE, "shared")).status).toBe(200);
    const crossAccount = await h.checkout(BOB, "shared");
    expect(crossAccount.status).toBe(409);
    expect((await payload(crossAccount)).error.code).toBe("idempotency_conflict");
    h.intercept(({ path, method }) => path === "/v1/checkout/sessions" && method === "POST"
      ? json(h.sessions.get("cs_test_1")) : undefined);
    const foreign = await h.checkout(BOB, "foreign");
    expect(foreign.status).toBe(502);
    expect(await payload(foreign)).not.toHaveProperty("url");
    expect(h.calls.find((call) => call.path === "/v1/customers")).toMatchObject({
      key: `customer-${ALICE}`, form: { "metadata[remy_account]": ALICE },
    });
  });

  it("sends only configured Stripe prices and URLs, and forwards the portal and checkout keys", async () => {
    const h = harness();
    expect((await h.portal()).status).toBe(409);
    expect((await h.checkout(ALICE, "year_key", { plan: "remy", interval: "year" })).status).toBe(200);
    const form = h.calls.find((call) => call.key === "year_key")?.form;
    expect(form).toMatchObject({
      customer: h.customer().id, mode: "subscription", "line_items[0][price]": "price_remy_year",
      "managed_payments[enabled]": "true", payment_method_collection: "always",
      "subscription_data[trial_period_days]": "7", success_url: success, cancel_url: cancel,
    });
    const first = await h.portal(ALICE, "portal_retry");
    const second = await h.portal(ALICE, "portal_retry");
    expect(first.status).toBe(200);
    expect(await payload(second)).toEqual(await payload(first));
    expect(h.calls.filter((call) => call.key === "portal_retry")).toMatchObject([
      { form: { customer: h.customer().id, return_url: portalReturn, configuration: "bpc_staging" } },
      { form: { customer: h.customer().id, return_url: portalReturn, configuration: "bpc_staging" } },
    ]);
  });

  it("does not return a Portal URL for another Stripe customer", async () => {
    const h = harness();
    await h.checkout();
    await h.checkout(BOB, "bob_checkout");
    expect((await h.portal(ALICE, "shared_portal")).status).toBe(200);
    expect((await h.portal(BOB, "shared_portal")).status).toBe(409);
    h.intercept(({ path }) => path === "/v1/billing_portal/sessions" ? json({
      customer: h.customer(ALICE).id, livemode: false, url: "https://billing.stripe.com/p/session/foreign",
    }) : undefined);
    const response = await h.portal(BOB, "foreign_portal");
    expect(response.status).toBe(502);
    expect(await payload(response)).not.toHaveProperty("url");
  });

  it("requires idempotency keys and recognizes exactly the four offered prices", async () => {
    const h = harness();
    for (const suffix of ["/checkout", "/portal"]) {
      const response = await h.admin.fetch(h.request(h.route(ALICE, suffix), {
        method: "POST", body: JSON.stringify({ plan: "remy", interval: "month" }),
      }));
      expect(response.status).toBe(400);
    }
    expect(h.calls).toHaveLength(0);
    for (const [plan, interval, price] of [
      ["remy", "month", "price_remy_month"], ["remy", "year", "price_remy_year"],
      ["pro", "month", "price_pro_month"], ["max", "month", "price_max_month"],
    ]) {
      const key = `${plan}_${interval}`;
      expect((await h.checkout(ALICE, key, { plan, interval })).status).toBe(200);
      expect(h.calls.find((call) => call.key === key)?.form["line_items[0][price]"]).toBe(price);
    }
  });

  it("recovers a lost Checkout response and serializes new attempts so only the latest can be paid", async () => {
    const h = harness();
    h.loseNextCheckout();
    expect((await h.checkout()).status).toBe(502);
    expect((await h.checkout()).status).toBe(200);
    expect((await h.checkout()).status).toBe(200);
    expect(h.sessions.size).toBe(1);
    const later = await Promise.all([h.checkout(ALICE, "checkout_2"), h.checkout(ALICE, "checkout_3")]);
    expect(later.map((response) => response.status)).toEqual([200, 200]);
    expect([...h.sessions.values()].map(({ status }) => status)).toEqual(["expired", "expired", "open"]);
    expect((await h.checkout()).status).toBe(409);
    expect(h.sessions.get("cs_test_3")?.status).toBe("open");
    expect(h.calls.filter(({ path }) => path === "/v1/customers")).toHaveLength(1);
  });

  it("recovers from a cached 500 with a new key once a possible prior session can no longer be paid", async () => {
    const h = harness();
    h.intercept(({ path, key }) => path === "/v1/checkout/sessions" && key === "sticky"
      ? json({ error: { type: "api_error" } }, 500) : undefined);
    expect((await h.checkout(ALICE, "sticky")).status).toBe(502);
    expect((await h.checkout(ALICE, "sticky")).status).toBe(502);
    expect((await h.checkout(ALICE, "new_attempt")).status).toBe(409);
    const attempts = h.calls.filter(({ key }) => key === "sticky");
    expect(attempts).toHaveLength(2);
    expect(attempts[0].form).toEqual(attempts[1].form);
    const end = Number(attempts[0].form.expires_at) * 1000;
    h.setClock(end - 1);
    expect((await h.checkout(ALICE, "new_attempt")).status).toBe(409);
    h.setClock(end);
    expect((await h.checkout(ALICE, "new_attempt")).status).toBe(200);
    expect((await h.checkout(ALICE, "sticky")).status).toBe(409);
    expect([...h.sessions.values()].map(({ status }) => status)).toEqual(["open"]);
    expect(h.calls.filter(({ path, method }) => path === "/v1/checkout/sessions" && method === "GET").length).toBeGreaterThan(2);
  });

  it("finds an ambiguous but successful Checkout before it can open a second payable session", async () => {
    const h = harness();
    h.loseNextCheckout();
    expect((await h.checkout()).status).toBe(502);
    expect((await h.checkout(ALICE, "replacement")).status).toBe(200);
    expect([...h.sessions.values()].map(({ status }) => status)).toEqual(["expired", "open"]);
    expect((await h.checkout()).status).toBe(409);
  });

  it("reconciles against current Stripe state for out-of-order and same-second events", async () => {
    const h = harness();
    await h.checkout();
    const sub = h.subscription();
    expect((await h.send(sub)).status).toBe(200);
    const paid = await h.snapshot();
    expect((await h.send(sub, { created: seconds(time) - 30, eventStatus: "canceled" })).status).toBe(200);
    expect(await h.snapshot()).toEqual(paid);
    h.failure(sub, time);
    expect((await h.send(sub, { type: "invoice.payment_failed" })).status).toBe(200);
    const overdue = await h.snapshot();
    expect(overdue).toMatchObject({ as_of: paid.as_of, state: "past_due" });
    expect(overdue.revision).toBeGreaterThan(paid.revision);
    h.settle(sub);
    expect((await h.send(sub, { created: seconds(time) - 1, eventStatus: "past_due" })).status).toBe(200);
    expect(await h.snapshot()).toMatchObject({ state: "paid", as_of: paid.as_of });
    expect((await h.snapshot()).revision).toBeGreaterThan(overdue.revision);
  });

  it("keeps a newer subscription when the old deletion webhook arrives last", async () => {
    const h = harness();
    await h.checkout();
    const old = h.subscription();
    await h.send(old);
    old.status = "canceled";
    h.setClock(time + DAY_MS);
    const next = h.subscription();
    expect((await h.send(next)).status).toBe(200);
    const paid = await h.snapshot();
    expect((await h.send(old, { type: "customer.subscription.deleted" })).status).toBe(200);
    expect(await h.snapshot()).toEqual(paid);
  });

  it("returns retryable 502 on a failed refetch without consuming the event ID", async () => {
    const h = harness({ PAUSED: "1" });
    await h.checkout();
    const sub = h.subscription();
    h.intercept(({ path }) => path === `/v1/subscriptions/${sub.id}` ? json({}, 503) : undefined);
    const result = await h.send(sub, { id: "evt_retry" });
    expect(result.status).toBe(502);
    expect((await payload(result)).error.code).toBe("upstream_error");
    expect((await h.snapshot()).grant).toBe("none");
    h.intercept();
    expect((await h.send(sub, { id: "evt_retry" })).status).toBe(200);
    expect((await h.snapshot()).grant).toBe("member");
  });

  it("grants access until the paid-through time for a scheduled cancellation", async () => {
    const h = harness();
    await h.checkout();
    const sub = h.subscription(undefined, { cancel_at_period_end: true });
    const install = await h.newInstall();
    await h.admin.linkInstall(install, { account: ALICE });
    await h.send(sub);
    h.setClock(time + 30 * DAY_MS - 1);
    const before = await h.snapshot();
    expect(before).toMatchObject({ state: "paid", grant: "member", cancel_at_period_end: true, paid_through: new Date(time + 30 * DAY_MS).toISOString() });
    expect(await h.ledger.checkHostedAccess({ ...install, now: Date.now() })).toBeNull();
    h.setClock(time + 30 * DAY_MS);
    const after = await h.snapshot();
    expect(after).toMatchObject({ state: "free", grant: "none", cancel_at_period_end: true, as_of: before.as_of });
    expect(after.revision).toBeGreaterThan(before.revision);
    expect(await h.ledger.checkHostedAccess({ ...install, now: Date.now() })).toMatchObject({ status: 403 });
  });

  it("keeps the plan caps in past_due for three days, without renewing grace on another payment failure", async () => {
    const h = harness();
    await h.checkout();
    const sub = h.subscription();
    const install = await h.newInstall();
    await h.admin.linkInstall(install, { account: ALICE });
    await h.send(sub);
    h.setClock(time + DAY_MS);
    h.failure(sub, time + DAY_MS);
    await h.send(sub, { type: "invoice.payment_failed" });
    h.setClock(time + 4 * DAY_MS - 1);
    const calls = h.calls.filter(({ path }) => path === "/v1/events").length;
    h.intercept(({ path }) => path === "/v1/events" ? json({}, 503) : undefined);
    sub.status = "active";
    await h.send(sub);
    expect(await h.snapshot()).toMatchObject({ state: "past_due", grant: "member" });
    sub.status = "past_due";
    await h.send(sub, { type: "invoice.payment_failed" });
    expect(h.calls.filter(({ path }) => path === "/v1/events")).toHaveLength(calls);
    const before = await h.snapshot();
    expect(before).toMatchObject({ state: "past_due", grant: "member", paid_through: new Date(time + 30 * DAY_MS).toISOString() });
    expect(await h.ledger.liveStatus(install.installID, Date.now())).toMatchObject({ tier: "member", liveSecondsLimit: 700 * 60 });
    h.setClock(time + 4 * DAY_MS);
    const after = await h.snapshot();
    expect(after).toMatchObject({ state: "free", grant: "none", as_of: before.as_of });
    expect(after.revision).toBeGreaterThan(before.revision);
    expect(await h.ledger.checkHostedAccess({ ...install, now: Date.now() })).toMatchObject({ status: 403 });
  });

  it("anchors grace to the first Stripe failure on the correct invoice regardless of webhook order", async () => {
    const h = harness();
    await h.checkout();
    await h.checkout(BOB, "bob_checkout");
    const alice = h.subscription();
    const bob = h.subscription(BOB);
    await h.send(alice);
    await h.send(bob);
    const first = time + DAY_MS;
    h.setClock(first + 2 * DAY_MS);
    h.failure(h.subscription(BOB), first - 1000);
    for (const sub of [alice, bob]) {
      h.failure(sub, first);
      h.failure(sub, first + 2 * DAY_MS);
    }
    expect((await h.send(alice, { created: seconds(time) - 60 })).status).toBe(200);
    expect((await h.send(bob, { type: "invoice.payment_failed" })).status).toBe(200);
    expect((await h.send(alice, { type: "invoice.payment_failed" })).status).toBe(200);
    expect((await h.send(bob, { created: seconds(time) - 60 })).status).toBe(200);
    h.setClock(first + 3 * DAY_MS - 1);
    expect(await h.snapshot()).toMatchObject({ state: "past_due", grant: "member" });
    expect(await h.snapshot(BOB)).toMatchObject({ state: "past_due", grant: "member" });
    h.setClock(first + 3 * DAY_MS);
    expect(await h.snapshot()).toMatchObject({ state: "free", grant: "none" });
    expect(await h.snapshot(BOB)).toMatchObject({ state: "free", grant: "none" });
  });

  it("never grants paid plan limits after a failed first charge", async () => {
    const h = harness({ BETA_FALLBACK_UNTIL: "2027-01-01" });
    const install = await h.newInstall();
    await h.admin.linkInstall(install, { account: ALICE });
    await h.checkout();
    const trialEnd = time + 7 * DAY_MS;
    const sub = h.subscription(undefined, { status: "trialing", trial_start: seconds(time), trial_end: seconds(trialEnd) });
    h.completeCheckout(sub);
    expect((await h.send(sub)).status).toBe(200);
    h.setClock(trialEnd - 1000);
    h.failure(sub, Date.now());
    expect((await h.send(sub, { type: "invoice.payment_failed" })).status).toBe(200);
    expect(await h.snapshot()).toMatchObject({ state: "trial", grant: "member", paid_through: null });
    expect(await h.ledger.liveStatus(install.installID, Date.now())).toMatchObject({ liveSecondsLimit: 90 * 60 });
    h.setClock(trialEnd);
    expect(await h.snapshot()).toMatchObject({ state: "free", grant: "none", grant_source: "none", paid_through: null });
    expect(h.ledger.admit({
      tokenHash: install.tokenHash, route: "responses", now: Date.now(), reserveCents: 1, limits: loadConfig(h.env).limits,
    })).toMatchObject({ status: 403 });
  });

  it("does not establish a paid entitlement from an active subscription with an unsettled first invoice", async () => {
    const h = harness();
    const install = await h.newInstall();
    await h.admin.linkInstall(install, { account: ALICE });
    await h.checkout();
    const sub = h.subscription();
    h.failure(sub, time);
    sub.status = "active";
    expect((await h.send(sub)).status).toBe(200);
    expect(await h.snapshot()).toMatchObject({ state: "free", grant: "none", grant_source: "none", paid_through: null });
    expect(h.ledger.checkHostedAccess({ ...install, now: time })).toMatchObject({ status: 403 });
    sub.status = "past_due";
    expect((await h.send(sub, { type: "invoice.payment_failed" })).status).toBe(200);
    expect(await h.snapshot()).toMatchObject({ state: "free", grant: "none", paid_through: null });
    h.settle(sub);
    sub.latest_invoice!.amount_paid = 0;
    expect((await h.send(sub, { type: "invoice.paid" })).status).toBe(200);
    expect(await h.snapshot()).toMatchObject({ state: "free", grant: "none", paid_through: null });
    h.settle(sub);
    expect((await h.send(sub, { type: "invoice.paid" })).status).toBe(200);
    expect(await h.snapshot()).toMatchObject({ state: "paid", grant: "member", plan: "pro", interval: "month" });
  });

  it("keeps the settled plan, interval and period together through an unpaid plan change", async () => {
    const h = harness();
    const install = await h.newInstall();
    await h.admin.linkInstall(install, { account: ALICE });
    await h.checkout();
    const sub = h.subscription();
    expect((await h.send(sub)).status).toBe(200);
    const paid = await h.snapshot();
    h.setClock(time + DAY_MS);
    sub.items.data[0].price.id = "price_remy_year";
    sub.items.data[0].current_period_end = seconds(time + 365 * DAY_MS);
    h.failure(sub, Date.now());
    sub.status = "active";
    expect((await h.send(sub)).status).toBe(200);
    expect(await h.snapshot()).toMatchObject({ state: "paid", plan: "pro", interval: "month", paid_through: paid.paid_through });
    sub.status = "past_due";
    expect((await h.send(sub, { type: "invoice.payment_failed" })).status).toBe(200);
    expect(await h.snapshot()).toMatchObject({ state: "past_due", plan: "pro", interval: "month", paid_through: paid.paid_through });
    expect(h.ledger.liveStatus(install.installID, Date.now())).toMatchObject({ liveSecondsLimit: 700 * 60 });
    h.settle(sub);
    expect((await h.send(sub, { type: "invoice.paid" })).status).toBe(200);
    expect(await h.snapshot()).toMatchObject({
      state: "paid", plan: "remy", interval: "year", paid_through: new Date(time + 365 * DAY_MS).toISOString(),
    });
  });

  it("ignores a paid invoice line for a period Stripe hasn't made current", async () => {
    const h = harness();
    await h.checkout();
    const sub = h.subscription();
    const term = seconds(time + 7 * DAY_MS);
    h.settle(sub, term);
    sub.items.data[0].current_period_start = seconds(time);
    expect((await h.send(sub, { type: "invoice.paid" })).status).toBe(200);
    expect(await h.snapshot()).toMatchObject({ state: "free", grant: "none", paid_through: null });
    sub.items.data[0].current_period_start = term;
    expect((await h.send(sub, { type: "invoice.paid" })).status).toBe(200);
    expect(await h.snapshot()).toMatchObject({ state: "paid", grant: "member", paid_through: new Date(time + 30 * DAY_MS).toISOString() });
  });

  it.each([
    ["unavailable", () => json({}, 503)],
    ["incomplete", () => json({ data: [], has_more: true })],
    ["missing", () => json({ data: [], has_more: false })],
  ])("records a conservative result when failure history is %s", async (_name, history) => {
    const h = harness();
    const install = await h.newInstall();
    await h.admin.linkInstall(install, { account: ALICE });
    await h.checkout();
    const sub = h.subscription();
    h.settle(sub, seconds(time), seconds(time + DAY_MS));
    expect((await h.send(sub)).status).toBe(200);
    const paid = await h.snapshot();
    h.setClock(time + DAY_MS);
    h.failure(sub, Date.now());
    h.intercept(({ path }) => path === "/v1/events" ? history() : undefined);
    expect((await h.send(sub, { type: "invoice.payment_failed", id: "evt_unproven" })).status).toBe(200);
    const expired = await h.snapshot();
    expect(expired).toMatchObject({ state: "free", grant: "none", paid_through: paid.paid_through, as_of: new Date(Date.now()).toISOString() });
    expect(expired.revision).toBeGreaterThan(paid.revision);
    expect(h.ledger.checkHostedAccess({ ...install, now: Date.now() })).toMatchObject({ status: 403 });
    const count = h.calls.length;
    expect((await h.send(sub, { type: "invoice.payment_failed", id: "evt_unproven" })).status).toBe(200);
    expect(h.calls).toHaveLength(count);
  });

  it("does not grant or consume the trial for a subscription with no matching completed Checkout", async () => {
    const h = harness();
    await h.checkout();
    const sub = h.subscription(undefined, {
      status: "trialing", trial_start: seconds(time), trial_end: seconds(time + 7 * DAY_MS),
      metadata: { ...h.sessions.get("cs_test_1")!.metadata },
    });
    expect((await h.send(sub)).status).toBe(200);
    expect(await h.snapshot()).toMatchObject({ state: "free", grant: "none", trial_end: null });
    sub.status = "canceled";
    expect((await h.send(sub)).status).toBe(200);
    expect((await h.checkout(ALICE, "another_checkout")).status).toBe(200);
    expect(h.calls.find((call) => call.key === "another_checkout")!.form["subscription_data[trial_period_days]"]).toBe("7");
  });

  it("restores only the original Checkout trial when its price is corrected", async () => {
    const h = harness();
    await h.checkout();
    const sub = h.subscription(undefined, { status: "trialing", trial_start: seconds(time), trial_end: seconds(time + 7 * DAY_MS) });
    h.completeCheckout(sub);
    expect((await h.send(sub)).status).toBe(200);
    const trial = await h.snapshot();
    sub.items.data[0].price.id = "price_unknown";
    expect((await h.send(sub)).status).toBe(200);
    expect(await h.snapshot()).toMatchObject({ state: "free", trial_end: trial.trial_end });
    sub.items.data[0].price.id = "price_pro_month";
    expect((await h.send(sub)).status).toBe(200);
    expect(await h.snapshot()).toMatchObject({ state: "trial", grant: "member", trial_end: trial.trial_end });
  });

  it("allows one Stripe trial, lets another install inherit it, and never renews it on another checkout", async () => {
    const h = harness();
    const first = await h.newInstall();
    await h.admin.linkInstall(first, { account: ALICE });
    await h.checkout();
    expect((await h.snapshot()).trial_end).toBeNull();
    const sub = h.subscription(undefined, { status: "trialing", trial_start: seconds(time), trial_end: seconds(time + 7 * DAY_MS) });
    h.completeCheckout(sub);
    expect((await h.send(sub)).status).toBe(200);
    expect(await h.snapshot()).toMatchObject({ state: "trial", grant: "member", trial_end: new Date(time + 7 * DAY_MS).toISOString() });
    const beforeLink = await h.snapshot();
    const trialState = await h.ledger.billingState(ALICE);
    const topup = await h.admin.addTopup(first, "purchase", "2026-12");
    expect(topup).toMatchObject({ ok: true, topups: 1 });
    h.setClock(time + 2 * DAY_MS);
    const next = await h.newInstall();
    expect(await h.admin.linkInstall(next, { account: ALICE })).toMatchObject({ tier: "member", plan: "trial", trialEndsAt: time + 7 * DAY_MS });
    expect(await h.admin.linkInstall(next, { account: ALICE })).toMatchObject({ account: ALICE, trialEndsAt: time + 7 * DAY_MS });
    expect(await h.admin.linkInstall(next, { account: BOB })).toEqual({ ok: false, status: 409, error: "linked_to_account" });
    expect(await h.snapshot()).toEqual(beforeLink);
    expect(await h.ledger.billingState(ALICE)).toEqual(trialState);
    expect(await h.ledger.liveStatus(next.installID, Date.now())).toMatchObject({ liveSecondsLimit: 120 * 60, tier: "member" });
    expect(await h.admin.addTopup(next, "purchase", "2026-12")).toMatchObject({ ok: true, topups: 1 });
    expect(h.ledger.admit({
      tokenHash: next.tokenHash, route: "responses", now: Date.now(), reserveCents: 301, limits: loadConfig(h.env).limits,
    })).toMatchObject({ code: "daily_limit" });
    h.sessions.get("cs_test_1")!.status = "complete";
    sub.status = "canceled";
    expect((await h.send(sub, { type: "customer.subscription.deleted" })).status).toBe(200);
    expect((await h.checkout(ALICE, "checkout_2")).status).toBe(200);
    expect(h.calls.find((call) => call.key === "checkout_2")!.form).not.toHaveProperty("subscription_data[trial_period_days]");
    const repeat = h.subscription(undefined, { status: "trialing", trial_start: seconds(Date.now()), trial_end: seconds(Date.now() + 7 * DAY_MS) });
    expect((await h.send(repeat)).status).toBe(200);
    expect(await h.snapshot()).toMatchObject({ grant: "none", trial_end: new Date(time + 7 * DAY_MS).toISOString() });
  });

  it("rejects brain setTier for billing-managed trial or member grants, while explicit revoke stays effective", async () => {
    const h = harness();
    const install = await h.newInstall();
    await h.admin.linkInstall(install, { account: ALICE });
    const denied = { ok: false, status: 409, error: "billing_managed" };
    expect(await h.admin.setTier(install, "member", "trial", { account: ALICE })).toEqual(denied);
    expect(await h.admin.setTier(install, "member", "max", { account: ALICE })).toEqual(denied);
    expect(await h.admin.setTier(install, "member")).toEqual(denied);
    await h.checkout();
    await h.send(h.subscription());
    expect(await h.admin.setTier(install, "member", "pro", { account: ALICE })).toEqual(denied);
    expect(await h.admin.revoke(install)).toMatchObject({ revoked: true });
    expect(await h.ledger.checkHostedAccess({ ...install, now: time })).toMatchObject({ code: "revoked" });
  });

  it("returns a prior beta member to the ordinary beta caps after cancellation until the cutoff", async () => {
    const cutoff = time + 2 * DAY_MS;
    const h = harness({
      STRIPE_SECRET_KEY: undefined, STRIPE_WEBHOOK_SECRET: undefined, BETA_FALLBACK_UNTIL: new Date(cutoff).toISOString(),
      GLOBAL_DAILY_CENTS: "10000",
    });
    const install = await h.newInstall();
    expect(await h.admin.setTier(install, "member", undefined, { account: ALICE })).toMatchObject({ ok: true, tier: "member" });
    expect((await h.checkout()).status).toBe(503);
    h.stripeEnabled(true);
    await h.checkout();
    const sub = h.subscription();
    expect((await h.send(sub)).status).toBe(200);
    const paid = await h.snapshot();
    expect(paid).toMatchObject({ grant: "member", grant_source: "billing", state: "paid" });
    expect(await h.ledger.billingState(ALICE)).toMatchObject({ priorGrant: "member", managed: true });
    const denied = { ok: false, status: 409, error: "billing_managed" };
    expect(await h.admin.setTier(install, "member", "max", { account: ALICE })).toEqual(denied);
    expect(await h.admin.setTier(install, "developer", undefined, { account: ALICE })).toEqual(denied);
    expect(await h.admin.setTier(install, "none")).toEqual(denied);
    expect(await h.ledger.billingState(ALICE)).toMatchObject({ priorGrant: "member", managed: true });

    h.setClock(time + DAY_MS);
    sub.status = "canceled";
    expect((await h.send(sub, { type: "customer.subscription.deleted" })).status).toBe(200);
    const beta = await h.snapshot();
    expect(beta).toMatchObject({ grant: "member", grant_source: "beta", state: "free" });
    expect(beta.revision).toBeGreaterThan(paid.revision);
    expect(await h.admin.getInstall(install)).toMatchObject({ tier: "member", plan: null });
    expect(h.ledger.checkHostedAccess({ ...install, now: Date.now() })).toBeNull();
    expect(h.ledger.liveStatus(install.installID, Date.now())).toMatchObject({ liveSecondsLimit: 200 * 60 });
    const admit = { tokenHash: install.tokenHash, route: "responses" as const, now: Date.now(), limits: loadConfig(h.env).limits };
    expect(h.ledger.admit({ ...admit, reserveCents: 301 })).toMatchObject({ code: "daily_limit" });
    expect(h.ledger.admit({ ...admit, reserveCents: 4001, live: true })).toMatchObject({ code: "monthly_limit" });

    h.setClock(cutoff);
    const expired = await h.snapshot();
    expect(expired).toMatchObject({ grant: "none", grant_source: "none", state: "free", as_of: beta.as_of });
    expect(expired.revision).toBeGreaterThan(beta.revision);
    expect(h.ledger.checkHostedAccess({ ...install, now: Date.now() })).toMatchObject({ code: "not_admitted" });
    expect(await h.snapshot()).toEqual(expired);

    h.fallbackUntil(new Date(cutoff + DAY_MS).toISOString());
    const resumed = await h.snapshot();
    expect(resumed).toMatchObject({ grant: "member", grant_source: "beta" });
    expect(resumed.revision).toBeGreaterThan(expired.revision);
    h.fallbackUntil();
    const disabled = await h.snapshot();
    expect(disabled).toMatchObject({ grant: "none", grant_source: "none" });
    expect(disabled.revision).toBeGreaterThan(resumed.revision);
    h.stripeEnabled(false);
    expect(await h.admin.setTier(install, "developer", undefined, { account: ALICE })).toEqual(denied);
    expect(await h.ledger.billingState(ALICE)).toMatchObject({ priorGrant: "member" });
  });

  it("does not create a fallback for a signed-in account with no prior tier or for an anonymous install", async () => {
    const h = harness({ BETA_FALLBACK_UNTIL: "2026-12-10" });
    const install = await h.newInstall();
    const anonymous = await h.newInstall();
    await h.admin.linkInstall(install, { account: ALICE });
    await h.checkout();
    const sub = h.subscription();
    expect((await h.send(sub)).status).toBe(200);
    const paid = await h.snapshot();
    sub.status = "canceled";
    expect((await h.send(sub, { type: "customer.subscription.deleted" })).status).toBe(200);
    const canceled = await h.snapshot();
    expect(canceled).toMatchObject({ grant: "none", grant_source: "none", state: "free" });
    expect(canceled.revision).toBeGreaterThan(paid.revision);
    expect(await h.ledger.billingState(ALICE)).toMatchObject({ priorGrant: null });
    expect(h.ledger.checkHostedAccess({ ...install, now: time })).toMatchObject({ code: "not_admitted" });
    expect(h.ledger.checkHostedAccess({ ...anonymous, now: time })).toMatchObject({ code: "sign_in_required" });
    expect(await h.snapshot(BOB)).toMatchObject({ grant: "none", grant_source: "none", revision: 0 });
  });

  it("captures only the prior eligible tier on the first verified event, even before payment", async () => {
    const h = harness({ STRIPE_SECRET_KEY: undefined, STRIPE_WEBHOOK_SECRET: undefined, BETA_FALLBACK_UNTIL: "2026-12-10" });
    const install = await h.newInstall();
    expect(await h.admin.setTier(install, "developer", undefined, { account: ALICE })).toMatchObject({ ok: true });
    h.stripeEnabled(true);
    await h.checkout();
    const sub = h.subscription(undefined, { status: "incomplete" });
    expect((await h.send(sub)).status).toBe(200);
    expect(await h.ledger.billingState(ALICE)).toMatchObject({ priorGrant: "developer", hadGrant: false });
    expect(await h.admin.setTier(install, "none", undefined, { account: ALICE })).toEqual({ ok: false, status: 409, error: "billing_managed" });
    h.settle(sub);
    expect((await h.send(sub)).status).toBe(200);
    sub.status = "canceled";
    expect((await h.send(sub)).status).toBe(200);
    expect(await h.snapshot()).toMatchObject({ grant: "developer", grant_source: "beta", state: "free" });
    expect(h.ledger.liveStatus(install.installID, Date.now())).toMatchObject({ liveSecondsLimit: null });
  });

  it("advances the revision when a Stripe trial naturally expires into a prior beta grant", async () => {
    const h = harness({ STRIPE_SECRET_KEY: undefined, STRIPE_WEBHOOK_SECRET: undefined, BETA_FALLBACK_UNTIL: "2026-12-10" });
    const install = await h.newInstall();
    expect(await h.admin.setTier(install, "member", undefined, { account: ALICE })).toMatchObject({ ok: true });
    h.stripeEnabled(true);
    await h.checkout();
    const trialEnd = time + 7 * DAY_MS;
    const sub = h.subscription(undefined, { status: "trialing", trial_start: seconds(time), trial_end: seconds(trialEnd) });
    h.completeCheckout(sub);
    await h.send(sub);
    const trial = await h.snapshot();
    expect(trial).toMatchObject({ state: "trial", grant: "member", grant_source: "billing" });
    h.setClock(trialEnd);
    const beta = await h.snapshot();
    expect(beta).toMatchObject({ state: "free", grant: "member", grant_source: "beta", as_of: trial.as_of });
    expect(beta.revision).toBeGreaterThan(trial.revision);
    expect(h.ledger.checkHostedAccess({ ...install, now: Date.now() })).toBeNull();
  });

  it("never converts a pre-billing trial into a prior beta grant or offers that account another trial", async () => {
    const h = harness({ STRIPE_SECRET_KEY: undefined, STRIPE_WEBHOOK_SECRET: undefined, BETA_FALLBACK_UNTIL: "2026-12-10" });
    const install = await h.newInstall();
    expect(await h.admin.setTier(install, "member", "trial", { account: ALICE })).toMatchObject({ ok: true });
    h.stripeEnabled(true);
    expect((await h.checkout()).status).toBe(200);
    expect(h.calls.find(({ key }) => key === "checkout_1")?.form).not.toHaveProperty("subscription_data[trial_period_days]");
    const sub = h.subscription();
    await h.send(sub);
    expect(await h.ledger.billingState(ALICE)).toMatchObject({ priorGrant: null });
    sub.status = "canceled";
    await h.send(sub);
    expect(await h.snapshot()).toMatchObject({ state: "free", grant: "none", grant_source: "none" });
  });
});
