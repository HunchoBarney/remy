import { Hono } from "hono";
import {
  ACCOUNT_ID, DAY_MS, type BillingRecord, type PaidCoverage, type StripeBillingConfig,
} from "./billing-state.ts";
import type { LedgerClient, Sql } from "./ledger.ts";

const STRIPE_VERSION = "2025-03-31.basil";
const WEBHOOK_TOLERANCE_SECONDS = 300;
const TRIAL_DAYS = 7;
const STRIPE_TIMEOUT_MS = 10_000;
const CHECKOUT_WINDOW_MS = 32 * 60_000;

type ObjectData = Record<string, unknown>;
type Failure = { status: 400 | 409 | 502 | 503; code: string; message: string };
const problem = (failure: Failure) =>
  Response.json({ error: { code: failure.code, message: failure.message } }, { status: failure.status });
const upstreamError: Failure = { status: 502, code: "upstream_error", message: "Stripe didn't answer as expected. Try again shortly." };
const mismatch: Failure = { status: 400, code: "customer_mismatch", message: "The Stripe customer does not match the Remy account." };
const badRequest: Failure = { status: 400, code: "bad_request", message: "A valid account, plan, interval and idempotency key are required." };
export const billingUnavailable = () => problem({
  status: 503, code: "billing_unavailable", message: "Subscriptions aren't set up on this service yet.",
});

const object = (value: unknown): ObjectData | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as ObjectData : undefined;
const reference = (value: unknown, prefix: string) => {
  const id = typeof value === "string" ? value : object(value)?.id;
  return typeof id === "string" && id.startsWith(prefix) && /^[a-zA-Z0-9_]+$/.test(id) && id.length <= 255 ? id : undefined;
};
const millis = (value: unknown): number | null =>
  typeof value === "number" && Number.isInteger(value) && value > 0 && value < 100_000_000_000 ? value * 1000 : null;
const terminal = (status: unknown) => status === "canceled" || status === "incomplete_expired";

type Checkout = { account: string; plan: string; interval: string; key: string };
type Portal = { account: string; key: string };
type StripeEvent = { id: string; customer: string; subscription: string; at: number };
type EventInput = StripeEvent & { account: string };
type Session = { url: string } | Failure;
type Sync = { received: true } | Failure;
type CallStripe = (path: string, form?: Record<string, string>, key?: string) => Promise<ObjectData>;
type Attempt = { digest: string; plan: string; interval: string; trial: number; session: string | null; proof: string; started: number };

export interface BillingAccountClient {
  checkout(input: Checkout): Promise<Session>;
  portal(input: Portal): Promise<Session>;
  reconcile(input: EventInput): Promise<Sync>;
}

export interface BillingDeps {
  stripe: StripeBillingConfig;
  ledger: LedgerClient;
  call: CallStripe;
  now: () => number;
  log: (line: string) => void;
}

class StripeFailure extends Error {
  constructor(readonly status: number, readonly type?: unknown) { super("Stripe request failed"); }
}

export function stripeClient(config: StripeBillingConfig, upstream: typeof fetch): CallStripe {
  return async (path, form, key) => {
    const response = await upstream(`https://api.stripe.com/v1${path}`, {
      method: form ? "POST" : "GET",
      headers: {
        authorization: `Bearer ${config.secretKey}`,
        "stripe-version": STRIPE_VERSION,
        ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}),
        ...(key ? { "idempotency-key": key } : {}),
      },
      body: form ? new URLSearchParams(form) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(STRIPE_TIMEOUT_MS),
    });
    const data = object(await response.json());
    if (!response.ok || !data) throw new StripeFailure(response.status, object(data?.error)?.type);
    return data;
  };
}

function sessionURL(session: ObjectData, customer: string, host: string): Session {
  if (reference(session.customer, "cus_") !== customer || session.livemode !== false || typeof session.url !== "string") return upstreamError;
  try {
    const url = new URL(session.url);
    if (url.origin === `https://${host}` && !url.username && !url.password) return { url: session.url };
  } catch {}
  return upstreamError;
}

function logMismatch(deps: BillingDeps, path: string) {
  deps.log(JSON.stringify({ event: "billing_customer_mismatch", path }));
  return mismatch;
}

const alreadySubscribed: Failure = {
  status: 409, code: "already_subscribed", message: "This account already has a Stripe subscription. Manage it in the portal.",
};
const superseded: Failure = {
  status: 409, code: "checkout_superseded", message: "This checkout is no longer open. Use the current checkout or start a new one.",
};
const idempotencyConflict: Failure = {
  status: 409, code: "idempotency_conflict", message: "This idempotency key was already used for another request.",
};
const received = { received: true } as const;
const attemptProof = (resource: ObjectData) => object(resource.metadata)?.remy_checkout_attempt;
const invoiceSubscription = (invoice: ObjectData) =>
  reference(object(object(invoice.parent)?.subscription_details)?.subscription ?? invoice.subscription, "sub_");

function subscriptionInvoice(subscription: ObjectData, customer: string) {
  const invoice = object(subscription.latest_invoice);
  return invoice && reference(invoice.id, "in_") && invoice.livemode === false
    && reference(invoice.customer, "cus_") === customer && invoiceSubscription(invoice) === subscription.id ? invoice : undefined;
}

function paidCoverage(subscription: ObjectData, customer: string, item: ObjectData, price: StripeBillingConfig["prices"][number]): PaidCoverage | null {
  const invoice = subscriptionInvoice(subscription, customer);
  const invoiceId = reference(invoice?.id, "in_");
  const paidAt = millis(object(invoice?.status_transitions)?.paid_at);
  const lines = object(invoice?.lines);
  const itemId = reference(item.id, "si_");
  if (invoice?.status !== "paid" || typeof invoice.amount_paid !== "number" || invoice.amount_paid <= 0
    || !invoiceId || paidAt === null || !itemId || !Array.isArray(lines?.data) || lines.has_more !== false) return null;
  const recurring = lines.data.map(object).filter((line) => {
    const parent = object(line?.parent);
    const details = object(parent?.subscription_item_details);
    const pricing = object(line?.pricing);
    return parent?.type === "subscription_item_details" && details?.proration === false
      && reference(details.subscription_item, "si_") === itemId
      && reference(object(pricing?.price_details)?.price, "price_") === price.id
      && typeof line?.amount === "number" && line.amount > 0;
  });
  if (recurring.length !== 1) return null;
  const period = object(recurring[0]?.period);
  const from = millis(period?.start);
  const through = millis(period?.end);
  const currentEnd = millis(item.current_period_end);
  return from !== null && from === millis(item.current_period_start) && currentEnd !== null
    && through !== null && through >= currentEnd && currentEnd > from
    ? { invoice: invoiceId, plan: price.plan, interval: price.interval, from, through: currentEnd, paidAt } : null;
}

export function createBillingAccount(deps: BillingDeps, sql: Sql): BillingAccountClient {
  const { stripe, ledger, call, now } = deps;
  sql.all(`CREATE TABLE IF NOT EXISTS checkout_attempts (
    sequence INTEGER PRIMARY KEY, digest TEXT NOT NULL UNIQUE, plan TEXT NOT NULL, interval TEXT NOT NULL,
    trial INTEGER NOT NULL, started INTEGER NOT NULL, session TEXT, proof TEXT NOT NULL UNIQUE
  )`);
  let tail = Promise.resolve();
  function serialize<T>(work: () => Promise<T>): Promise<T> {
    const result = tail.then(work);
    tail = result.then(() => {}, () => {});
    return result;
  }
  const safe = async (work: () => Promise<Session>): Promise<Session> => {
    try {
      return await work();
    } catch (error) {
      return error instanceof StripeFailure && error.status === 400 && error.type === "idempotency_error"
        ? idempotencyConflict : upstreamError;
    }
  };
  const listPages = async (path: string) => {
    const records: ObjectData[] = [];
    let after = "";
    for (let page = 0; page < 10; page++) {
      const result = await call(`${path}&limit=100${after}`);
      if (!Array.isArray(result.data)) throw new StripeFailure(502);
      for (const item of result.data) {
        const row = object(item);
        if (!row || row.livemode !== false) throw new StripeFailure(502);
        records.push(row);
      }
      if (result.has_more === false) return records;
      const cursor = records.at(-1)?.id;
      if (result.has_more !== true || typeof cursor !== "string" || !result.data.length) break;
      after = `&starting_after=${encodeURIComponent(cursor)}`;
    }
    throw new StripeFailure(502);
  };
  const list = async (path: string, customer: string, extra = "") => {
    const rows = await listPages(`${path}?customer=${customer}${extra}`);
    if (rows.some((row) => reference(row.customer, "cus_") !== customer)) throw new StripeFailure(502);
    return rows;
  };
  const saveSession = (proof: string, id: string) =>
    sql.all("UPDATE checkout_attempts SET session = ? WHERE proof = ?", id, proof);
  const findCheckout = async (attempt: Attempt, account: string, customer: string) => {
    const sessions = await list("/checkout/sessions", customer, `&created[gte]=${Math.floor(attempt.started / 1000) - 60}`);
    const session = sessions.find((session) => attemptProof(session) === attempt.proof && session.client_reference_id === account);
    if (!session) return undefined;
    const id = reference(session.id, "cs_");
    if (!id) throw new StripeFailure(502);
    saveSession(attempt.proof, id);
    return session;
  };
  const trialFromCheckout = async (account: string, customer: string, subscription: ObjectData) => {
    const start = millis(subscription.trial_start);
    const end = millis(subscription.trial_end);
    const proof = attemptProof(subscription);
    const subId = reference(subscription.id, "sub_");
    if (start === null || end === null || end <= start || typeof proof !== "string" || !subId) return undefined;
    const offer = sql.all<Attempt>("SELECT * FROM checkout_attempts WHERE proof = ? AND trial = 1", proof)[0];
    if (!offer) return undefined;
    const sessions = await list("/checkout/sessions", customer, `&subscription=${subId}`);
    const session = sessions.find((session) => session.status === "complete" && session.client_reference_id === account
      && attemptProof(session) === proof && reference(session.subscription, "sub_") === subId
      && (offer.session === null || offer.session === session.id));
    return session ? { startedAt: start, endsAt: Math.min(end, start + TRIAL_DAYS * DAY_MS) } : undefined;
  };
  const firstPaymentFailure = async (subscription: ObjectData, customer: string) => {
    const invoice = subscriptionInvoice(subscription, customer);
    if (invoice?.status !== "open") return null;
    if (invoice.collection_method === "send_invoice") {
      const due = millis(invoice.due_date);
      if (due !== null && due <= now()) return due;
    }
    const finalized = millis(object(invoice.status_transitions)?.finalized_at);
    if (finalized === null || finalized <= now() - 30 * DAY_MS) return null;
    const failures = await listPages(`/events?type=invoice.payment_failed&created[gte]=${finalized / 1000}`).catch(() => null);
    if (!failures) return null;
    const times = failures.flatMap((event) => {
      const failed = object(object(event.data)?.object);
      const at = millis(event.created);
      return event.type === "invoice.payment_failed" && failed && failed.id === invoice.id && reference(failed.customer, "cus_") === customer
        && invoiceSubscription(failed) === subscription.id && at !== null ? [at] : [];
    });
    return times.length ? Math.min(...times) : null;
  };

  return {
    checkout: ({ account, plan, interval, key }) => serialize(() => safe(async () => {
      const price = stripe.prices.find((item) => item.plan === plan && item.interval === interval);
      if (!price) return badRequest;
      const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)))]
        .map((byte) => byte.toString(16).padStart(2, "0")).join("");
      const started = now();
      sql.all("DELETE FROM checkout_attempts WHERE started <= ? AND trial = 0", started - DAY_MS);
      const last = sql.all<Attempt>("SELECT * FROM checkout_attempts ORDER BY sequence DESC LIMIT 1")[0];
      if (last?.digest === digest && (last.plan !== plan || last.interval !== interval)) return idempotencyConflict;
      if (last?.digest === digest && last.started + DAY_MS <= started) return superseded;
      if (last?.digest !== digest && sql.all("SELECT 1 FROM checkout_attempts WHERE digest = ?", digest).length) return superseded;
      let customer = await ledger.billingCustomer(account);
      if (!customer) {
        const created = await call("/customers", { "metadata[remy_account]": account }, `customer-${account}`);
        customer = reference(created.id, "cus_") ?? null;
        if (!customer) return upstreamError;
        if (created.livemode !== false || object(created.metadata)?.remy_account !== account
          || !(await ledger.bindBillingCustomer({ account, customer }))) return logMismatch(deps, "checkout");
      }
      let priorCheckout: ObjectData | undefined;
      if (last) {
        priorCheckout = last.session ? await call(`/checkout/sessions/${last.session}`) : await findCheckout(last, account, customer);
        if (priorCheckout) {
          if ((last.session && priorCheckout.id !== last.session) || reference(priorCheckout.customer, "cus_") !== customer
            || priorCheckout.livemode !== false || attemptProof(priorCheckout) !== last.proof) return upstreamError;
          if (last.digest === digest) {
            return priorCheckout.status === "open" ? sessionURL(priorCheckout, customer, "checkout.stripe.com") : superseded;
          }
        }
        if (!priorCheckout && last.started + CHECKOUT_WINDOW_MS > started && last.digest !== digest) {
          return { status: 409, code: "checkout_pending", message: "Retry the pending checkout with its original idempotency key." };
        }
        if (last.digest === digest && last.started + CHECKOUT_WINDOW_MS <= started) return superseded;
      }
      let trial = last?.digest === digest && !!last.trial;
      const proof = last?.digest === digest ? last.proof : crypto.randomUUID();
      let attemptStarted = last?.digest === digest ? last.started : started;
      if (last?.digest !== digest) {
        const open = await list("/checkout/sessions", customer, "&status=open");
        if (priorCheckout?.status === "open" && !open.some((session) => session.id === priorCheckout?.id)) open.push(priorCheckout);
        for (const session of open) {
          const id = reference(session.id, "cs_");
          if (!id) return upstreamError;
          try {
            const expired = await call(`/checkout/sessions/${id}/expire`, {});
            if (expired.id !== id || reference(expired.customer, "cus_") !== customer
              || expired.livemode !== false || expired.status !== "expired") return upstreamError;
          } catch {
            const current = await call(`/checkout/sessions/${id}`);
            if (current.id !== id || reference(current.customer, "cus_") !== customer || current.livemode !== false) return upstreamError;
            if (current.status === "complete") return alreadySubscribed;
            if (current.status !== "expired") return upstreamError;
          }
        }
        const subscriptions = await list("/subscriptions", customer, "&status=all");
        if (subscriptions.some((subscription) => !terminal(subscription.status))) return alreadySubscribed;
        if (priorCheckout?.status === "complete"
          && !subscriptions.some((subscription) => subscription.id === reference(priorCheckout?.subscription, "sub_"))) return alreadySubscribed;
        const { trialEnd } = await ledger.billingState(account);
        trial = trialEnd === null;
        if (trial) {
          for (const subscription of subscriptions) {
            if (await trialFromCheckout(account, customer, subscription)) { trial = false; break; }
          }
        }
        attemptStarted = now();
        sql.all("INSERT INTO checkout_attempts (digest, plan, interval, trial, started, proof) VALUES (?, ?, ?, ?, ?, ?)",
          digest, plan, interval, Number(trial), attemptStarted, proof);
      }
      let session: ObjectData;
      try {
        session = await call("/checkout/sessions", {
          mode: "subscription",
          customer,
          client_reference_id: account,
          "line_items[0][price]": price.id,
          "line_items[0][quantity]": "1",
          "managed_payments[enabled]": "true",
          payment_method_collection: "always",
          expires_at: String(Math.floor((attemptStarted + CHECKOUT_WINDOW_MS) / 1000)),
          "metadata[remy_checkout_attempt]": proof,
          ...(trial ? {
            "subscription_data[trial_period_days]": String(TRIAL_DAYS),
            "subscription_data[metadata][remy_checkout_attempt]": proof,
          } : {}),
          success_url: stripe.successURL,
          cancel_url: stripe.cancelURL,
        }, key);
      } catch (error) {
        if (error instanceof StripeFailure && error.status === 400 && last?.digest !== digest) {
          sql.all("DELETE FROM checkout_attempts WHERE digest = ?", digest);
        }
        throw error;
      }
      const id = reference(session.id, "cs_");
      const result = sessionURL(session, customer, "checkout.stripe.com");
      if (!id || "status" in result) return upstreamError;
      if (attemptProof(session) !== proof) return upstreamError;
      saveSession(proof, id);
      if (last?.digest === digest) {
        const current = await call(`/checkout/sessions/${id}`);
        if (current.id !== id) return upstreamError;
        return current.status === "open" ? sessionURL(current, customer, "checkout.stripe.com") : superseded;
      }
      return session.status === "open" ? result : superseded;
    })),
    portal: ({ account, key }) => safe(async () => {
      const customer = await ledger.billingCustomer(account);
      if (!customer) return { status: 409, code: "no_subscription", message: "There's no Remy subscription to manage yet." };
      const session = await call("/billing_portal/sessions", {
        customer, return_url: stripe.portalURL, configuration: stripe.portalConfiguration,
      }, key);
      return sessionURL(session, customer, "billing.stripe.com");
    }),
    reconcile: (event) => serialize<Sync>(async () => {
      try {
        if (await ledger.seenBillingEvent(event.id)) return received;
        const { account, customer, subscription, at } = event;
        if (await ledger.billingCustomer(account) !== customer) return logMismatch(deps, "webhook");
        const current = await call(`/subscriptions/${subscription}?expand[]=latest_invoice`);
        if (current.id !== subscription || reference(current.customer, "cus_") !== customer
          || current.livemode !== false) return logMismatch(deps, "subscription");
        const { stored, trialEnd, trialSubscription } = await ledger.billingState(account);
        const created = millis(current.created);
        if (created === null || typeof current.status !== "string") return upstreamError;
        const previous = stored?.subscription === subscription ? stored : null;
        if ((stored && !previous && (terminal(current.status) || created < stored.created)) || current.status === "incomplete") {
          return await ledger.recordBillingEvent(event) ? received : logMismatch(deps, "ledger");
        }
        if (stored && !previous) {
          const old = await call(`/subscriptions/${stored.subscription}`);
          if (old.id !== stored.subscription || reference(old.customer, "cus_") !== customer
            || old.livemode !== false || typeof old.status !== "string") return upstreamError;
          if (!terminal(old.status)) {
            deps.log(JSON.stringify({ event: "billing_multiple_subscriptions" }));
            return await ledger.recordBillingEvent(event) ? received : logMismatch(deps, "ledger");
          }
        }
        const items = object(current.items);
        if (!Array.isArray(items?.data)) return upstreamError;
        const item = items.data.length === 1 && !items.has_more ? object(items.data[0]) : undefined;
        const price = stripe.prices.find(({ id }) => id === reference(object(item?.price)?.id, "price_"));
        if (!price) deps.log(JSON.stringify({ event: "billing_unknown_price" }));
        const trial = price && trialEnd === null ? await trialFromCheckout(account, customer, current) : undefined;
        const originalTrial = !!trial || trialSubscription === subscription;
        const record: BillingRecord = {
          subscription, created,
          plan: price?.plan ?? null, interval: price?.interval ?? null, state: "free", settled: previous?.settled ?? null,
          cancelAtPeriodEnd: current.cancel_at_period_end === true, overdueSince: previous?.overdueSince ?? null,
        };
        if (price && item && current.status === "active") {
          const coverage = paidCoverage(current, customer, item, price);
          if (coverage && (!record.settled || coverage.paidAt >= record.settled.paidAt)) {
            if (coverage.invoice !== record.settled?.invoice) record.overdueSince = null;
            record.settled = coverage;
          }
          if (record.settled) {
            record.state = record.overdueSince === null ? "paid" : "past_due";
          } else if (originalTrial) {
            record.state = "trial";
          }
        } else if (price && originalTrial && (current.status === "trialing"
          || (current.status === "past_due" && !record.settled))) {
          record.state = "trial";
        } else if (price && current.status === "past_due" && record.settled) {
          record.overdueSince ??= await firstPaymentFailure(current, customer);
          if (record.overdueSince !== null) {
            record.state = "past_due";
          } else {
            record.state = record.settled.through > now() ? "paid" : "free";
            deps.log(JSON.stringify({ event: "billing_grace_unproven" }));
          }
        }
        if ((record.state === "paid" || record.state === "past_due") && record.settled) {
          record.plan = record.settled.plan;
          record.interval = record.settled.interval;
        }
        return await ledger.recordBillingEvent({ ...event, record, trial }) ? received : logMismatch(deps, "ledger");
      } catch {
        return upstreamError;
      }
    }),
  };
}

type BillingRoutesDeps = { ledger: LedgerClient; account: (account: string) => BillingAccountClient };

async function boundedBody(request: Request, maxBytes: number) {
  if (Number(request.headers.get("content-length")) > maxBytes) return null;
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader) {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > maxBytes) {
        void reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(next.value);
    }
  }
  const data = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return data;
}

function jsonObject(bytes: Uint8Array) {
  try { return object(JSON.parse(new TextDecoder().decode(bytes))); } catch { return undefined; }
}

export function createBillingRoutes(deps: BillingRoutesDeps | null) {
  const app = new Hono();
  const startSession = async (request: Request, account: string, route: "checkout" | "portal") => {
    if (!deps) return billingUnavailable();
    const key = request.headers.get("idempotency-key");
    if (!ACCOUNT_ID.test(account) || !key || !/^[\x21-\x7e]{1,255}$/.test(key) || key.startsWith("customer-")) return problem(badRequest);
    let result: Session;
    if (route === "checkout") {
      const bytes = await boundedBody(request, 1024);
      const data = bytes && jsonObject(bytes);
      if (!data || Object.keys(data).length !== 2 || typeof data.plan !== "string" || typeof data.interval !== "string") return problem(badRequest);
      result = await deps.account(account).checkout({ account, key, plan: data.plan, interval: data.interval });
    } else {
      result = await deps.account(account).portal({ account, key });
    }
    return "status" in result ? problem(result) : Response.json(result, { headers: { "cache-control": "no-store" } });
  };
  app.onError(() => problem(upstreamError));
  app.post("/v1/accounts/:account/billing/checkout", (c) => startSession(c.req.raw, c.req.param("account"), "checkout"));
  app.post("/v1/accounts/:account/billing/portal", (c) => startSession(c.req.raw, c.req.param("account"), "portal"));
  app.get("/v1/accounts/:account/billing", async (c) => {
    if (!deps) return billingUnavailable();
    const account = c.req.param("account");
    if (!ACCOUNT_ID.test(account)) return problem(badRequest);
    return Response.json(await deps.ledger.billingSnapshot(account), { headers: { "cache-control": "no-store" } });
  });
  return app;
}

async function verifySignature(bytes: Uint8Array, header: string, secret: string, now: number): Promise<boolean> {
  if (!header || header.length > 2048) return false;
  const parts = header.split(",").map((part) => part.trim());
  const times = parts.filter((part) => part.startsWith("t="));
  const signedAt = times[0]?.slice(2) ?? "";
  if (times.length !== 1 || !/^\d+$/.test(signedAt) || Math.abs(now / 1000 - Number(signedAt)) > WEBHOOK_TOLERANCE_SECONDS) return false;
  const prefix = new TextEncoder().encode(`${signedAt}.`);
  const payload = new Uint8Array(prefix.length + bytes.byteLength);
  payload.set(prefix);
  payload.set(bytes, prefix.length);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  for (const part of parts) {
    if (!/^v1=[a-f\d]{64}$/.test(part)) continue;
    const signature = Uint8Array.from(part.slice(3).match(/../g)!, (byte) => parseInt(byte, 16));
    if (await crypto.subtle.verify("HMAC", key, signature, payload)) return true;
  }
  return false;
}

export async function stripeWebhook(request: Request, deps: BillingDeps & Pick<BillingRoutesDeps, "account">): Promise<Response> {
  try {
    const badSignature: Failure = { status: 400, code: "bad_signature", message: "The Stripe signature didn't verify." };
    const signature = request.headers.get("stripe-signature");
    if (!signature) return problem(badSignature);
    const bytes = await boundedBody(request, 256 * 1024);
    if (!bytes) {
      return Response.json({ error: { code: "too_large", message: "The Stripe event is too large." } }, { status: 413 });
    }
    if (!(await verifySignature(bytes, signature, deps.stripe.webhookSecret, deps.now()))) return problem(badSignature);
    const event = jsonObject(bytes);
    if (!event) return problem(badRequest);
    if (event.livemode !== false) return problem({
      status: 400, code: "wrong_stripe_mode", message: "Only test Stripe events may be delivered here.",
    });
    const id = reference(event.id, "evt_");
    const at = millis(event.created);
    if (!id || at === null) return problem(badRequest);
    if (await deps.ledger.seenBillingEvent(id)) return Response.json(received);
    const data = object(object(event.data)?.object);
    let subscription: string | undefined;
    switch (event.type) {
      case "customer.subscription.created":
      case "customer.subscription.updated":
      case "customer.subscription.deleted":
      case "customer.subscription.paused":
      case "customer.subscription.resumed":
        subscription = reference(data?.id, "sub_");
        break;
      case "invoice.paid":
      case "invoice.payment_failed":
        subscription = data && invoiceSubscription(data);
        break;
      case "checkout.session.completed":
      case "checkout.session.async_payment_succeeded":
        subscription = reference(data?.subscription, "sub_");
        break;
      default:
        return Response.json(received);
    }
    if (!subscription) return Response.json(received);
    const customer = reference(data?.customer, "cus_");
    if (!customer) return problem(badRequest);
    const stripeCustomer = await deps.call(`/customers/${customer}`);
    const account = object(stripeCustomer.metadata)?.remy_account;
    if (stripeCustomer.id !== customer || stripeCustomer.livemode !== false
      || typeof account !== "string" || !ACCOUNT_ID.test(account)
      || await deps.ledger.billingCustomer(account) !== customer) return problem(logMismatch(deps, "webhook"));
    const result = await deps.account(account).reconcile({ account, id, customer, subscription, at });
    return "status" in result ? problem(result) : Response.json(result);
  } catch {
    return problem(upstreamError);
  }
}
