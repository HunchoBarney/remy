import { Hono, type Context, type MiddlewareHandler } from "hono";
import { CACHE_WRITE_MULTIPLIERS, RESPONSES_BOUNDS, SERVICE_TIER_MULTIPLIERS, serviceTierMultiplier, type Config } from "./config.ts";
import type { Denial, LedgerClient, Route } from "./ledger.ts";
import { PAUSED } from "./ledger.ts";

export interface Deps {
  config: Config;
  ledger: LedgerClient;
  upstream: (url: string, init: RequestInit) => Promise<Response>;
  clientIP: (c: Context) => string | undefined;
  /** Starts metering a created Live session, without delaying the reply. */
  startMeter: (session: { sessionID: string; installID: string; maxSeconds?: number }) => void;
  /** Where crash reports go: the R2 bucket, absent until it is bound. */
  crashReports?: CrashStore;
  /** Cloudflare's rate limiter, keyed by the caller's network; absent means no per-IP limit. */
  ipLimiter?: RateLimiter;
  /** Emails one operator alert to ALERT_EMAIL; absent means alerts can't be sent from here. */
  sendAlert?: (subject: string, text: string) => Promise<AlertDelivery>;
  /** Keeps work running after the client hangs up: the request's ExecutionContext.waitUntil. */
  waitUntil?: (promise: Promise<unknown>) => void;
  now?: () => number;
}

/** The part of a Workers Rate Limiting binding the service uses. */
export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/** Whether an operator alert reached ALERT_EMAIL, and why not when it didn't. */
export type AlertDelivery = { delivered: true } | { delivered: false; reason: string };

/** The part of an R2 bucket crash reports use. */
export interface CrashStore {
  put(key: string, value: ArrayBuffer, options?: { httpMetadata?: { contentType?: string } }): Promise<unknown>;
}

const MAX_CRASH_REPORT_BYTES = 512 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const APP_VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,31}$/;

type Env = {
  Variables: {
    installID: string; spentCents: number; liveSlot: string;
    responsesBody: { denial: Denial } | { value: Record<string, unknown> };
  };
};

const TOKEN = /^jv1_[A-Za-z0-9_-]{43}$/;
const RESPONSES_FIELDS_ALLOWED = new Set([
  "model", "input", "instructions", "reasoning", "max_output_tokens", "text", "store", "stream",
  "metadata", "temperature", "top_p", "truncation", "prompt_cache_key", "prompt_cache_options", "safety_identifier", "user",
  "tools", "tool_choice", "parallel_tool_calls", "include", "service_tier",
]);
/**
 * Tools the Mac runs itself, plus OpenAI's web search, which is charged per
 * search on top of its tokens. Other hosted tools (file search, code
 * interpreter, MCP, shell, image generation) are refused.
 */
const RESPONSES_TOOL_TYPES = new Set(["function", "computer", "web_search"]);
const MAX_RESPONSES_TOOLS = 32;
const RESPONSES_TOOL_CHOICES = new Set(["auto", "none", "required"]);
/** With `store: false` forced, reasoning carries over between turns only encrypted. */
const RESPONSES_INCLUDES = new Set(["reasoning.encrypted_content"]);
const LIVE_FIELDS_ALLOWED = new Set(["sdp", "instructions", "input", "voice", "idle_timeout_s", "vad_threshold", "speaks_first"]);
const LIVE_INPUT_ROLES = new Set(["developer", "user", "assistant"]);
const MAX_SDP_BYTES = 64 * 1024;
/** The tiers an account can be sold; anything else reads as no plan. */
const SOLD = new Set(["trial", "jarvis", "pro"]);
/** Stripe's API version: Managed Payments needs 2025-03-31.basil or later. */
const STRIPE_VERSION = "2025-03-31.basil";
/** How old a webhook's signed timestamp may be, as in Stripe's own libraries. */
const STRIPE_TOLERANCE_SECONDS = 300;
/** Built-in GPT-Live voices, from OpenAI's create-session reference (2026-11-20). */
const LIVE_VOICES = new Set([
  "alloy", "ash", "ballad", "beacon", "bossa", "brise", "calandria", "cedar", "cinder", "compas", "coral", "delta",
  "destello", "echo", "flitz", "gleam", "halo", "harema", "hornero", "juni", "luciernaga", "marin", "meridian", "nira",
  "noeul", "nuri", "pearl", "quartz", "ripple", "sage", "shida", "shimmer", "sillage", "stone", "tempo", "verse",
  "vesper", "willow",
]);
/** The only events the Mac's data channel may send. Delegation handling (L2) adds to this list. */
export const LIVE_CLIENT_EVENTS = [
  "session.close",
  "session.instructions.append",
  "session.thinking.append",
  "session.commentary.append",
  "session.input_audio.mute",
  "session.input_audio.unmute",
];
const UNKNOWN_INSTALL: Denial = { status: 401, code: "unknown_install", message: "This install isn't registered." };

function fail(c: Context, denial: Denial): Response {
  if (denial.retryAfter !== undefined) c.header("Retry-After", String(denial.retryAfter));
  return c.json({ error: { code: denial.code, message: denial.message } }, denial.status as 400);
}

function liveLimit(periodEnds: string, now: number): Denial {
  const until = new Date(periodEnds).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });
  return {
    status: 429,
    code: "live_limit",
    message: `This month's Live voice is used up. Remy keeps working in basic voice until ${until}.`,
    retryAfter: Math.ceil((Date.parse(periodEnds) - now) / 1000),
  };
}

function upstreamFailure(status: number): Denial {
  return status === 429
    ? { status: 503, code: "upstream_busy", message: "The model provider is busy. Try again shortly.", retryAfter: 5 }
    : { status: 502, code: "upstream_error", message: `The model provider returned ${status}.` };
}

function bearer(c: Context): string {
  return /^Bearer\s+(\S+)$/i.exec(c.req.header("authorization") ?? "")?.[1] ?? "";
}

async function sha256(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

export async function sha256Hex(text: string): Promise<string> {
  return [...(await sha256(text))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function sameSecret(given: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([sha256(given), sha256(expected)]);
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
  return given.length > 0 && difference === 0;
}

/** The network a registration counts against: the address for IPv4, its /64 for IPv6. */
function network(ip: string): string {
  if (!ip.includes(":")) return ip;
  const [head, tail = ""] = ip.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = [...left, ...Array(Math.max(8 - left.length - right.length, 0)).fill("0"), ...right];
  return groups.slice(0, 4).map((group) => parseInt(group, 16).toString(16)).join(":") + "::/64";
}

/** The app's random device id: 32 lowercase hex characters, made once per Mac. */
const DEVICE = /^[0-9a-f]{32}$/;

/**
 * The optional `{ device }` of a request body, hashed for storage: undefined
 * when absent, a denial when malformed.
 */
async function deviceKey(value: unknown): Promise<string | undefined | Denial> {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !DEVICE.test(value)) {
    return { status: 400, code: "bad_request", message: "The device id must be 32 lowercase hex characters." };
  }
  return sha256Hex(`device:${value}`);
}

function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return "jv1_" + btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Verifies a `Stripe-Signature` header: an HMAC-SHA256 of `<t>.<payload>`
 * with the endpoint's signing secret, signed within the tolerance.
 */
async function verifyStripe(payload: string, header: string, secret: string, now: number): Promise<boolean> {
  const parts = header.split(",").map((part) => {
    const at = part.indexOf("=");
    return [part.slice(0, at).trim(), part.slice(at + 1).trim()] as const;
  });
  const signedAt = parts.find(([key]) => key === "t")?.[1] ?? "";
  if (!/^\d+$/.test(signedAt) || Math.abs(now / 1000 - Number(signedAt)) > STRIPE_TOLERANCE_SECONDS) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${signedAt}.${payload}`)));
  const expected = [...mac].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  const matches = await Promise.all(parts.filter(([key]) => key === "v1").map(([, value]) => sameSecret(value, expected)));
  return matches.includes(true);
}

async function readJSON(c: Context, maxBytes: number): Promise<{ denial: Denial } | { value: Record<string, unknown> }> {
  const tooLarge = { denial: { status: 413, code: "too_large", message: "The request is too large." } };
  if (Number(c.req.header("content-length") ?? 0) > maxBytes) return tooLarge;
  const bytes = await c.req.arrayBuffer();
  if (bytes.byteLength > maxBytes) return tooLarge;
  try {
    const value = JSON.parse(new TextDecoder().decode(bytes));
    if (value && typeof value === "object" && !Array.isArray(value)) return { value };
  } catch {}
  return { denial: { status: 400, code: "bad_request", message: "The request body must be a JSON object." } };
}

/** Why a Responses request is refused before it reaches OpenAI, or undefined when it may go. */
function refusedResponsesField(request: Record<string, unknown>): string | undefined {
  const field = Object.keys(request).find((name) => !RESPONSES_FIELDS_ALLOWED.has(name));
  if (field) return `\`${field}\` isn't allowed.`;
  if (request.stream !== undefined && request.stream !== false) return "`stream` isn't allowed.";
  const offered = (tool: unknown) => typeof (tool as { type?: unknown } | null)?.type === "string"
    && RESPONSES_TOOL_TYPES.has((tool as { type: string }).type);
  const { tools, tool_choice: choice, parallel_tool_calls: parallel, include } = request;
  if (tools !== undefined && !(Array.isArray(tools) && tools.length <= MAX_RESPONSES_TOOLS && tools.every(offered))) {
    return `\`tools\` may hold only function, computer and web_search tools, at most ${MAX_RESPONSES_TOOLS}.`;
  }
  if (choice !== undefined && !(typeof choice === "string" ? RESPONSES_TOOL_CHOICES.has(choice) : offered(choice))) {
    return "`tool_choice` may be auto, none, required, or a function, computer or web_search tool.";
  }
  if (parallel !== undefined && typeof parallel !== "boolean") return "`parallel_tool_calls` must be true or false.";
  if (include !== undefined && !(Array.isArray(include) && include.every((item) => RESPONSES_INCLUDES.has(item)))) {
    return "`include` may hold only reasoning.encrypted_content.";
  }
  const cache = request.prompt_cache_options as Record<string, unknown> | undefined;
  if (cache !== undefined && !(cache && typeof cache === "object" && !Array.isArray(cache)
    && Object.entries(cache).every(([key, value]) => (key === "ttl" && Object.hasOwn(CACHE_WRITE_MULTIPLIERS, value as string))
      || (key === "mode" && (value === "implicit" || value === "explicit"))))) {
    return "`prompt_cache_options` may hold only ttl (30m or 12h) and mode (implicit or explicit).";
  }
  if (serviceTierMultiplier(request.service_tier, 0) === undefined) {
    return "`service_tier` may be default, auto, fast, priority or ultrafast.";
  }
  return undefined;
}

function tokens(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * The most input tokens a Responses request can be billed for in one pass.
 * A token is at least a byte of text, so the body's size bounds all but
 * images and files. An image counts by its PNG size in patches instead of
 * its base64, or as the patch limit when that size can't be read; a file can
 * expand past its bytes, so it counts as the whole context.
 */
function inputTokens(input: unknown, bytes: number): number {
  const { maxInputTokens, overheadTokens } = RESPONSES_BOUNDS;
  let total = bytes + overheadTokens;
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (!value || typeof value !== "object") return;
    const item = value as Record<string, unknown>;
    if (item.type === "input_file") total += maxInputTokens;
    if (item.type === "input_image" || item.type === "computer_screenshot") {
      const url = typeof item.image_url === "string" ? item.image_url : "";
      total += imageTokens(url) - url.length;
    }
    Object.values(item).forEach(visit);
  };
  visit(input);
  return Math.min(total, maxInputTokens);
}

/** An image's most tokens: its PNG header's width and height in patches, or the patch limit for any other image. */
function imageTokens(url: string): number {
  const { imagePatchPixels: side, maxImagePatches, tokensPerPatch } = RESPONSES_BOUNDS;
  const prefix = "data:image/png;base64,";
  let patches = maxImagePatches;
  if (url.startsWith(prefix)) {
    let head = new Uint8Array();
    try { head = Uint8Array.from(atob(url.slice(prefix.length, prefix.length + 32)), (char) => char.charCodeAt(0)); } catch {}
    const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52];
    if (head.length === 24 && png.every((byte, i) => head[i] === byte)) {
      const view = new DataView(head.buffer);
      patches = Math.min(patches, Math.ceil(view.getUint32(16) / side) * Math.ceil(view.getUint32(20) / side));
    }
  }
  return Math.ceil(patches * tokensPerPatch);
}

/** Whether a request can write 12-hour cache entries: by its `prompt_cache_options`, or a breakpoint anywhere in it. */
function writesLongCache(request: Record<string, unknown>): boolean {
  const options = request.prompt_cache_options as { ttl?: unknown } | null | undefined;
  if (options && typeof options === "object" && options.ttl === "12h") return true;
  const visit = (value: unknown): boolean => {
    if (Array.isArray(value)) return value.some(visit);
    if (!value || typeof value !== "object") return false;
    const item = value as Record<string, unknown>;
    if ((item.prompt_cache_breakpoint as { ttl?: unknown } | null | undefined)?.ttl === "12h") return true;
    return Object.values(item).some(visit);
  };
  return visit(request.input);
}

const searchesWeb = (request: Record<string, unknown>) =>
  Array.isArray(request.tools) && request.tools.some((tool) => (tool as { type?: unknown } | null)?.type === "web_search");

/**
 * The HTTP surface. Installs register for an opaque token, then open
 * GPT-Live sessions and call Responses and Jev through the service, which
 * holds the owner's keys and never returns them.
 */
export function createApp(deps: Deps) {
  const { config, ledger, upstream } = deps;
  const now = deps.now ?? Date.now;
  const app = new Hono<Env>();

  app.onError((_error, c) => fail(c, { status: 500, code: "internal", message: "The credential service hit an error." }));
  app.notFound((c) => fail(c, { status: 404, code: "not_found", message: "No such endpoint." }));

  app.get("/health", (c) => c.json({ ok: true }));

  app.use("/admin/*", async (c, next) => {
    if (!(await sameSecret(bearer(c), config.adminToken))) {
      return fail(c, { status: 401, code: "unauthorized", message: "Admin token required." });
    }
    await next();
  });
  app.post("/admin/pause", async (c) => {
    await ledger.setPaused(true);
    return c.json({ paused: true });
  });
  app.post("/admin/resume", async (c) => {
    await ledger.setPaused(false);
    return c.json({ paused: false });
  });
  for (const [action, revoked] of [["revoke", true], ["restore", false]] as const) {
    app.post(`/admin/installs/:id/${action}`, async (c) => {
      const found = await ledger.setRevoked({ installID: c.req.param("id"), revoked, now: now() });
      return found ? c.json({ installID: c.req.param("id"), revoked })
        : fail(c, { status: 404, code: "not_found", message: "No such install." });
    });
  }
  app.post("/admin/installs/:id/tier", async (c) => {
    const parsed = await readJSON(c, 1024);
    if ("denial" in parsed) return fail(c, parsed.denial);
    const { tier } = parsed.value;
    if (typeof tier !== "string" || !Object.hasOwn(config.metering.tiers, tier)) {
      return fail(c, { status: 400, code: "unknown_tier", message: "No such tier." });
    }
    const found = await ledger.setTier({ installID: c.req.param("id"), tier });
    if (found === "linked_to_account") {
      return fail(c, { status: 409, code: "linked_to_account", message: "This install's tier comes from its Remy account; set it through the brain." });
    }
    return found ? c.json({ installID: c.req.param("id"), tier })
      : fail(c, { status: 404, code: "not_found", message: "No such install." });
  });
  /** `{ email, tier }`: put a signed-in account on a tier, such as the owner's uncapped `developer`. */
  app.post("/admin/accounts/tier", async (c) => {
    const parsed = await readJSON(c, 1024);
    if ("denial" in parsed) return fail(c, parsed.denial);
    const { email, tier } = parsed.value;
    if (typeof tier !== "string" || !Object.hasOwn(config.metering.tiers, tier)) {
      return fail(c, { status: 400, code: "unknown_tier", message: "No such tier." });
    }
    const accountID = typeof email === "string" ? await ledger.setAccountTier({ email, tier }) : null;
    return accountID ? c.json({ accountID, tier })
      : fail(c, { status: 404, code: "not_found", message: "No account has that email." });
  });
  app.get("/admin/usage", async (c) => c.json(await ledger.usage(now())));
  /** Sends one test alert, so setting ALERT_EMAIL can be checked at once instead of at the next spend alert. */
  app.post("/admin/alerts/test", async (c) => {
    const result: AlertDelivery = deps.sendAlert
      ? await deps.sendAlert("Remy service: test alert", "This is a test of the Remy service's operator alerts. Nothing needs doing.")
      : { delivered: false, reason: "not_configured" };
    return result.delivered ? c.json({ delivered: true })
      : fail(c, { status: 503, code: "alert_not_delivered", message: `The test alert wasn't delivered: ${result.reason}.` });
  });

  /**
   * Stripe (KAR-105), in the mode STRIPE_MODE names, through Checkout with Managed Payments,
   * so Stripe is the merchant of record and handles tax. Subscriptions are
   * only ever created by Checkout; the webhook alone sets an account's tier.
   */
  const BILLING_UNAVAILABLE: Denial = { status: 503, code: "billing_unavailable", message: "Subscriptions aren't set up on this service yet." };
  const STRIPE_FAILED: Denial = { status: 502, code: "upstream_error", message: "Stripe didn't answer. Try again shortly." };
  const stripe = async (path: string, form?: Record<string, string>, idempotencyKey?: string, method = form ? "POST" : "GET") => {
    const response = await upstream(`https://api.stripe.com${path}`, {
      method,
      headers: {
        authorization: `Bearer ${config.stripe!.secretKey}`,
        "stripe-version": STRIPE_VERSION,
        ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}),
        ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
      },
      body: form ? new URLSearchParams(form).toString() : undefined,
    });
    return response.ok ? ((await response.json().catch(() => null)) as Record<string, any> | null) : null;
  };

  /**
   * Cancels a second live subscription on one account at once and refunds
   * whatever it charged in full. Its charges are marked `remy_duplicate` first,
   * so their refund events leave the kept plan alone. Idempotency keys make
   * a retried webhook safe. False when Stripe didn't answer.
   */
  const cancelDuplicate = async (subscription: string): Promise<boolean> => {
    const id = encodeURIComponent(subscription);
    if (!(await stripe(`/v1/subscriptions/${id}`, undefined, `cancel-${subscription}`, "DELETE"))) {
      if ((await stripe(`/v1/subscriptions/${id}`))?.status !== "canceled") return false;
    }
    const invoices = await stripe(`/v1/invoices?subscription=${id}&status=paid&expand[]=data.payments`);
    if (!invoices) return false;
    for (const invoice of invoices.data ?? []) {
      for (const { payment, status } of invoice.payments?.data ?? []) {
        if (status !== "paid") continue;
        let charge: unknown = payment?.charge;
        if (typeof payment?.payment_intent === "string") {
          const intent = await stripe(`/v1/payment_intents/${encodeURIComponent(payment.payment_intent)}`);
          if (!intent) return false;
          charge = intent.latest_charge;
        }
        if (typeof charge !== "string") continue;
        if (!(await stripe(`/v1/charges/${encodeURIComponent(charge)}`, { "metadata[remy_duplicate]": "true" }))) return false;
        if (!(await stripe("/v1/refunds", { charge, reason: "duplicate", "metadata[remy_duplicate]": "true" }, `refund-${charge}`))) {
          return false;
        }
      }
    }
    return true;
  };

  // Registered ahead of the /v1 pause check: a paused service still records
  // cancellations and failed payments, rather than leaving Stripe to retry.
  app.use("/v1/stripe/webhook", async (c, next) => {
    await next();
    if (c.res.status >= 500) await ledger.noteWebhookFailure(now());
  });
  app.post("/v1/stripe/webhook", async (c) => {
    if (!config.stripe) return fail(c, BILLING_UNAVAILABLE);
    const payload = await c.req.text();
    if (payload.length > 256 * 1024) return fail(c, { status: 413, code: "too_large", message: "The request is too large." });
    if (!(await verifyStripe(payload, c.req.header("stripe-signature") ?? "", config.stripe.webhookSecret, now()))) {
      return fail(c, { status: 400, code: "bad_signature", message: "The Stripe signature didn't verify." });
    }
    const event = JSON.parse(payload) as { type?: string; created?: number; data?: { object?: Record<string, any> } };
    const object = event.data?.object ?? {};
    const at = Number(event.created ?? 0) * 1000;
    const customerOf = (value: unknown) => (typeof value === "string" ? value : (value as { id?: string } | null)?.id);
    const apply = (update: Omit<Parameters<LedgerClient["applyBilling"]>[0], "customer" | "at">, customer = customerOf(object.customer)) =>
      customer ? ledger.applyBilling({ customer, at, ...update }) : undefined;
    switch (event.type) {
      case "customer.subscription.created":
      case "customer.subscription.updated":
      case "customer.subscription.deleted": {
        const item = object.items?.data?.[0];
        const price = item?.price?.id;
        const plan = price === config.stripe.prices.pro ? "pro" : price === config.stripe.prices.jarvis ? "jarvis" : null;
        const status = event.type === "customer.subscription.deleted" ? "canceled" : object.status;
        const periodEnd = Number(item?.current_period_end ?? object.current_period_end);
        const customer = customerOf(object.customer);
        if (!customer || typeof object.id !== "string" || status === "incomplete") break;
        if (["canceled", "incomplete_expired"].includes(status)) {
          const kept = await ledger.keptSubscription(customer);
          if (kept !== null && kept !== object.id) break;
        } else {
          const claim = await ledger.claimSubscription({ customer, subscription: object.id, created: Number(object.created) || 0 });
          if (claim.verdict === "duplicate") {
            if (!(await cancelDuplicate(claim.cancel))) return fail(c, STRIPE_FAILED);
            await ledger.settleDuplicate({ customer, cancelled: claim.cancel });
            console.log(JSON.stringify({ event: "duplicate_subscription_cancelled", customer, kept: claim.kept, cancelled: claim.cancel }));
            if (claim.cancel === object.id) break;
          }
        }
        if (status === "trialing") {
          await apply({ tier: "trial", plan: "trial", endsAt: Number(object.trial_end) * 1000 || null, trialUsed: true });
        } else if (status === "active") {
          await apply({ tier: plan ?? "none", plan, endsAt: periodEnd ? periodEnd * 1000 : null });
        } else {
          await apply({ tier: "none", plan: ["past_due", "unpaid", "paused"].includes(status) ? plan : null, endsAt: null });
        }
        break;
      }
      case "invoice.paid":
      case "invoice.payment_failed": {
        const customer = customerOf(object.customer);
        const subscription = object.parent?.subscription_details?.subscription ?? object.subscription;
        const kept = customer ? await ledger.keptSubscription(customer) : null;
        if (typeof subscription === "string" && kept !== null && subscription !== kept) break;
        await apply(event.type === "invoice.paid" ? { restore: true } : { tier: "none" });
        break;
      }
      case "charge.refunded":
        if (object.refunded === true && object.metadata?.remy_duplicate !== "true") await apply({ tier: "none" });
        break;
      case "charge.dispute.closed": {
        if (object.status !== "lost") break;
        const charge = typeof object.charge === "string" ? await stripe(`/v1/charges/${encodeURIComponent(object.charge)}`) : null;
        if (!charge) return fail(c, STRIPE_FAILED);
        await apply({ tier: "none" }, customerOf(charge.customer));
        break;
      }
    }
    return c.json({ received: true });
  });

  app.use("/v1/*", async (c, next) => {
    if (config.paused) return fail(c, PAUSED);
    const ip = deps.clientIP(c);
    if (deps.ipLimiter && ip && !(await deps.ipLimiter.limit({ key: network(ip) })).success) {
      return fail(c, { status: 429, code: "rate_limited", message: "Too many requests from this network. Try again in a minute.", retryAfter: 60 });
    }
    await next();
  });

  const networkKey = (c: Context) => sha256Hex(`${config.adminToken}:${network(deps.clientIP(c) ?? "unknown")}`);

  /** `{ device? }` → `{ installID, token }`. Apps before the device id send no body. */
  app.post("/v1/installs", async (c) => {
    let device: string | undefined;
    if ((await c.req.raw.clone().arrayBuffer()).byteLength > 0) {
      const parsed = await readJSON(c, 1024);
      if ("denial" in parsed) return fail(c, parsed.denial);
      const key = await deviceKey(parsed.value.device);
      if (typeof key === "object") return fail(c, key);
      device = key;
    }
    const token = newToken();
    const installID = crypto.randomUUID();
    const denial = await ledger.register({
      installID,
      tokenHash: await sha256Hex(token),
      ipKey: await networkKey(c),
      deviceKey: device,
      limits: config.limits,
      now: now(),
    });
    if (denial) return fail(c, denial);
    return c.json({ installID, token }, 201);
  });

  /**
   * The install's tier and this month's Live usage, in OpenAI's billed
   * seconds (a Standby second counts 0.4). Not charged or rate-limited.
   * With metering off, usage reads as zero and uncapped.
   */
  app.get("/v1/usage", async (c) => {
    const token = bearer(c);
    if (!TOKEN.test(token)) return fail(c, UNKNOWN_INSTALL);
    const found = await ledger.lookup({ tokenHash: await sha256Hex(token) });
    if ("status" in found) return fail(c, found);
    const status = await ledger.liveStatus(found.installID, now());
    const metering = config.metering.enabled;
    return c.json({
      metering,
      tier: status.tier,
      period: status.period,
      periodEnds: status.periodEnds,
      liveSeconds: metering ? status.liveSeconds : 0,
      liveSecondsLimit: metering ? status.liveSecondsLimit : null,
      warnAt: config.metering.warnFraction,
      capped: metering && status.capped,
      tasksLimit: status.tasksLimit,
    });
  });

  const installOf = async (c: Context): Promise<{ installID: string } | Denial> => {
    const token = bearer(c);
    if (!TOKEN.test(token)) return UNKNOWN_INSTALL;
    return ledger.lookup({ tokenHash: await sha256Hex(token) });
  };

  const accountJSON = async (installID: string) => {
    const account = await ledger.account(installID);
    if (!account) return null;
    const status = await ledger.liveStatus(installID, now());
    const tier = config.metering.tiers[status.tier];
    return {
      id: account.id.replace(/^google:/, ""),
      email: account.email,
      plan: {
        kind: account.tier !== null && SOLD.has(account.tier) ? account.tier : "none",
        liveMinutes: tier.liveMinutes,
        liveMinutesUsed: config.metering.enabled ? Math.floor(status.liveSeconds / 60) : 0,
        endsAt: account.endsAt === null ? status.periodEnds : new Date(account.endsAt).toISOString(),
        trialAvailable: !account.trialUsed,
      },
    };
  };

  /**
   * Sign in with Google (KAR-105), for the Mac's ASWebAuthenticationSession.
   * `start` sends the browser to Google with the app's PKCE challenge and
   * this service's client id; Google returns to `callback`, which hands the
   * code to the app at `remy-auth://google`. The app then posts the code
   * with its verifier and install token, and the service exchanges it with
   * the client secret, so the secret never leaves the Worker. A Mac with no
   * install token, because its network is out of new installs, posts its
   * `device` id instead and gets an install already signed in, with its
   * `installID` and `token`. Until sign-in
   * is set up, `start` sends the browser straight back with
   * `error=sign_in_unavailable`, so the sheet closes instead of showing JSON.
   */
  const SIGN_IN_UNAVAILABLE: Denial = { status: 503, code: "sign_in_unavailable", message: "Sign-in isn't set up on this service yet." };
  const PKCE = /^[A-Za-z0-9._~-]{43,128}$/;
  const STATE = /^[A-Za-z0-9._~-]{16,128}$/;
  const callbackURL = (c: Context) => `${new URL(c.req.url).origin}/v1/auth/google/callback`;

  app.get("/v1/auth/google/start", (c) => {
    const challenge = c.req.query("code_challenge") ?? "";
    const state = c.req.query("state") ?? "";
    if (!config.google) {
      const back = new URL("remy-auth://google");
      back.searchParams.set("error", SIGN_IN_UNAVAILABLE.code);
      if (STATE.test(state)) back.searchParams.set("state", state);
      return c.redirect(back.toString(), 302);
    }
    if (!PKCE.test(challenge) || !STATE.test(state)) {
      return fail(c, { status: 400, code: "bad_request", message: "A PKCE challenge and a state are required." });
    }
    const google = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    for (const [name, value] of Object.entries({
      client_id: config.google.clientID, redirect_uri: callbackURL(c), response_type: "code", scope: "openid email",
      code_challenge: challenge, code_challenge_method: "S256", state, prompt: "select_account",
    })) google.searchParams.set(name, value);
    return c.redirect(google.toString(), 302);
  });

  app.get("/v1/auth/google/callback", (c) => {
    const back = new URL("remy-auth://google");
    for (const name of ["code", "state", "error"]) {
      const value = c.req.query(name);
      if (value) back.searchParams.set(name, value.slice(0, 2048));
    }
    return c.redirect(back.toString(), 302);
  });

  app.post("/v1/auth/google", async (c) => {
    if (!config.google) return fail(c, SIGN_IN_UNAVAILABLE);
    const parsed = await readJSON(c, 8 * 1024);
    if ("denial" in parsed) return fail(c, parsed.denial);
    const { code, codeVerifier } = parsed.value;
    let found: { installID: string } | { device: string };
    if (TOKEN.test(bearer(c)) || parsed.value.device === undefined) {
      const install = await installOf(c);
      if ("status" in install) return fail(c, install);
      found = install;
    } else {
      const key = await deviceKey(parsed.value.device);
      if (typeof key !== "string") return fail(c, key ?? UNKNOWN_INSTALL);
      found = { device: key };
    }
    if (typeof code !== "string" || !code || typeof codeVerifier !== "string" || !PKCE.test(codeVerifier)) {
      return fail(c, { status: 400, code: "bad_request", message: "A code and its PKCE verifier are required." });
    }
    const rejected = (message: string) => fail(c, { status: 401, code: "sign_in_rejected", message });
    const exchange = await upstream("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code, code_verifier: codeVerifier, client_id: config.google.clientID, client_secret: config.google.clientSecret,
        redirect_uri: callbackURL(c), grant_type: "authorization_code",
      }).toString(),
    });
    if (!exchange.ok) return rejected("Google didn't accept that sign-in. Try again.");
    const idToken = ((await exchange.json().catch(() => ({}))) as { id_token?: unknown }).id_token;
    // The ID token comes straight from Google's token endpoint over TLS, so
    // its claims are checked but its signature need not be (OIDC Core 3.1.3.7).
    let claims: Record<string, unknown> = {};
    try {
      const payload = String(idToken).split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
      claims = JSON.parse(atob(payload.padEnd(Math.ceil(payload.length / 4) * 4, "=")));
    } catch {
      return rejected("Google sent an unreadable sign-in.");
    }
    const { iss, aud, exp, sub, email, email_verified: verified } = claims;
    if (!["accounts.google.com", "https://accounts.google.com"].includes(String(iss)) || aud !== config.google.clientID
      || typeof exp !== "number" || exp * 1000 <= now() || typeof sub !== "string" || !sub) {
      return rejected("Google sent a sign-in for a different app or one that expired.");
    }
    if (typeof email !== "string" || verified !== true) return rejected("Your Google account's email isn't verified.");
    const accountID = `google:${sub}`;
    if ("installID" in found) {
      await ledger.linkAccount({ installID: found.installID, accountID, email, now: now() });
      return c.json({ account: await accountJSON(found.installID) });
    }
    const token = newToken();
    const installID = crypto.randomUUID();
    const denial = await ledger.registerSignedIn({
      installID, tokenHash: await sha256Hex(token), ipKey: await networkKey(c), deviceKey: found.device,
      accountID, email, limits: config.limits, now: now(),
    });
    if (denial) return fail(c, denial);
    return c.json({ account: await accountJSON(installID), installID, token }, 201);
  });

  /** The account this install is signed in to, with its plan; null when signed out. */
  app.get("/v1/account", async (c) => {
    const found = await installOf(c);
    if ("status" in found) return fail(c, found);
    return c.json({ account: await accountJSON(found.installID) });
  });

  app.post("/v1/account/sign-out", async (c) => {
    const found = await installOf(c);
    if ("status" in found) return fail(c, found);
    await ledger.unlinkAccount({ installID: found.installID });
    return c.json({ account: null });
  });

  const signedInAccount = async (c: Context) => {
    const found = await installOf(c);
    if ("status" in found) return found;
    return (await ledger.account(found.installID))
      ?? ({ status: 401, code: "signed_out", message: "Sign in with Google to choose a Remy plan." } satisfies Denial);
  };

  /**
   * `{ plan: "trial" | "jarvis" | "pro" }` → `{ url }` of a Checkout page. The
   * trial is the $30 plan with 3 free days and the card taken up front, once
   * per account. The account's one Stripe customer is made on first use.
   */
  app.post("/v1/billing/checkout", async (c) => {
    if (!config.stripe) return fail(c, BILLING_UNAVAILABLE);
    const account = await signedInAccount(c);
    if ("status" in account) return fail(c, account);
    const parsed = await readJSON(c, 1024);
    if ("denial" in parsed) return fail(c, parsed.denial);
    const plan = parsed.value.plan;
    if (plan !== "trial" && plan !== "jarvis" && plan !== "pro") {
      return fail(c, { status: 400, code: "bad_request", message: "The plan must be trial, jarvis or pro." });
    }
    if (account.plan !== null) {
      return fail(c, { status: 409, code: "already_subscribed", message: "You already have a Remy plan. Manage it in Settings." });
    }
    if (plan === "trial" && account.trialUsed) {
      return fail(c, { status: 409, code: "trial_used", message: "This account has already had its free trial." });
    }
    let customer = account.customer;
    if (!customer) {
      const created = await stripe("/v1/customers", { email: account.email, "metadata[account]": account.id }, `customer-${account.id}`);
      if (typeof created?.id !== "string") return fail(c, STRIPE_FAILED);
      customer = await ledger.setCustomer({ accountID: account.id, customer: created.id });
    }
    // Only the newest Checkout page can be paid: an older one still open
    // would start a second subscription, and a second trial, on this account.
    const open = await stripe(`/v1/checkout/sessions?customer=${encodeURIComponent(customer)}&status=open&limit=100`);
    if (!Array.isArray(open?.data)) return fail(c, STRIPE_FAILED);
    for (const stale of open.data) {
      if (!(await stripe(`/v1/checkout/sessions/${encodeURIComponent(stale.id)}/expire`, {}))) return fail(c, STRIPE_FAILED);
    }
    const done = `${new URL(c.req.url).origin}/v1/billing/done`;
    const session = await stripe("/v1/checkout/sessions", {
      mode: "subscription",
      customer,
      client_reference_id: account.id,
      "line_items[0][price]": plan === "pro" ? config.stripe.prices.pro : config.stripe.prices.jarvis,
      "line_items[0][quantity]": "1",
      "managed_payments[enabled]": "true",
      "subscription_data[metadata][account]": account.id,
      ...(plan === "trial" ? { "subscription_data[trial_period_days]": "3" } : {}),
      success_url: done,
      cancel_url: done,
    });
    if (typeof session?.url !== "string") return fail(c, STRIPE_FAILED);
    return c.json({ url: session.url });
  });

  /** `{ url }` of the Customer Portal, to cancel, switch plans or change the card. */
  app.post("/v1/billing/portal", async (c) => {
    if (!config.stripe) return fail(c, BILLING_UNAVAILABLE);
    const account = await signedInAccount(c);
    if ("status" in account) return fail(c, account);
    if (!account.customer) {
      return fail(c, { status: 409, code: "no_subscription", message: "There's no Remy subscription to manage yet." });
    }
    const session = await stripe("/v1/billing_portal/sessions", {
      customer: account.customer, return_url: `${new URL(c.req.url).origin}/v1/billing/done`,
      ...(config.stripe.portalConfiguration ? { configuration: config.stripe.portalConfiguration } : {}),
    });
    if (typeof session?.url !== "string") return fail(c, STRIPE_FAILED);
    return c.json({ url: session.url });
  });

  /**
   * Opt-in crash reports (KAR-110, spec from JARA-61): one versioned MetricKit
   * envelope per request from a registered install, stored as sent in R2,
   * where a lifecycle rule deletes it after 90 days. Nothing else about the
   * request is kept: no IP, no headers, and the body is never logged. 202 is
   * delivered; 400, 413, 415 and 422 tell the app to drop the report; 429
   * and 5xx tell it to retry.
   */
  app.post("/v1/crash-reports", async (c) => {
    const store = deps.crashReports;
    if (!store) return fail(c, { status: 503, code: "crash_reports_unavailable", message: "Crash reports aren't set up on this service yet." });
    const found = await installOf(c);
    if ("status" in found) return fail(c, found);
    if (!/^application\/json\b/i.test(c.req.header("content-type") ?? "")) {
      return fail(c, { status: 415, code: "unsupported_media_type", message: "Crash reports are JSON." });
    }
    const tooLarge: Denial = { status: 413, code: "too_large", message: "A crash report is at most 512 KB." };
    if (Number(c.req.header("content-length") ?? 0) > MAX_CRASH_REPORT_BYTES) return fail(c, tooLarge);
    const bytes = await c.req.arrayBuffer();
    if (bytes.byteLength > MAX_CRASH_REPORT_BYTES) return fail(c, tooLarge);
    let report: any;
    try {
      report = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      return fail(c, { status: 400, code: "bad_request", message: "The crash report isn't JSON." });
    }
    const version = report?.app?.version;
    if (report?.schema !== 1 || typeof report.install !== "string" || !UUID.test(report.install)
      || !config.crashReports.bundles.includes(report.app?.bundle) || typeof version !== "string" || !APP_VERSION.test(version)
      || typeof report.kind !== "string" || !report.payload || typeof report.payload !== "object") {
      return fail(c, { status: 422, code: "invalid_report", message: "The crash report doesn't match schema 1." });
    }
    const at = now();
    if (!(await ledger.countCrashReport({ installID: found.installID, now: at, perDay: config.crashReports.perDay }))) {
      const midnight = Math.ceil((at + 1) / 86_400_000) * 86_400_000;
      return fail(c, {
        status: 429, code: "crash_report_limit", message: "This Mac sent today's crash reports already.",
        retryAfter: Math.ceil((midnight - at) / 1000),
      });
    }
    const day = new Date(at).toISOString().slice(0, 10);
    await store.put(`crash/${version}/${day}/${report.install}-${crypto.randomUUID()}.json`, bytes, {
      httpMetadata: { contentType: "application/json" },
    });
    return c.json({ received: true }, 202);
  });

  /** Where Checkout and the Portal send the browser back; the app polls for the plan. */
  app.get("/v1/billing/done", (c) => c.html(
    "<!doctype html><meta charset=utf-8><meta name=viewport content=\"width=device-width\"><title>Remy</title>"
    + "<p style=\"font:17px -apple-system,system-ui,sans-serif;margin:30vh auto;max-width:26em;text-align:center\">"
    + "All set. You can close this tab and go back to Remy.</p>"));

  /**
   * Admits an install for one call: reserves `reserve` cents, or what it
   * returns for the request, before the handler runs, then settles to what
   * the handler recorded in `spentCents`. A call that fails or is refused is
   * refunded in full. A Responses call also holds an in-flight slot until it
   * settles. The call and its settlement run under `waitUntil`, so a client
   * that hangs up mid-call doesn't skip settlement; if the runtime ends it
   * anyway, the ledger keeps the whole reserve. A metered Live call also takes
   * a session slot, which the refund frees unless the handler opened its
   * session.
   */
  const admitted = (route: Route, reserve: number | ((c: Context<Env>) => Promise<number>)): MiddlewareHandler<Env> => async (c, next) => {
    const token = bearer(c);
    if (!TOKEN.test(token)) return fail(c, UNKNOWN_INSTALL);
    const tokenHash = await sha256Hex(token);
    if (typeof reserve !== "number") {
      const denied = await ledger.checkHostedAccess({ tokenHash, now: now() });
      if (denied) return fail(c, denied);
    }
    const reserveCents = typeof reserve === "number" ? reserve : await reserve(c);
    const admittedAt = now();
    const live = route === "live" && config.metering.enabled;
    const inFlight = route === "responses" ? crypto.randomUUID() : undefined;
    const slot = live
      ? { id: crypto.randomUUID(), perInstall: config.metering.sessionsPerInstall, global: config.metering.sessionsGlobal }
      : undefined;
    const result = await ledger.admit({
      tokenHash, route, reserveCents, limits: config.limits, now: admittedAt, live, inFlight, slot,
    });
    if ("status" in result) return fail(c, result);
    c.set("installID", result.installID);
    c.set("spentCents", 0);
    if (slot) c.set("liveSlot", slot.id);
    const settled = (async () => {
      try {
        await next();
      } finally {
        await ledger.charge({
          installID: result.installID, cents: c.get("spentCents") - reserveCents, now: admittedAt, live, inFlight, slot: slot?.id,
        });
      }
    })();
    deps.waitUntil?.(settled.catch(() => {}));
    await settled;
  };

  /**
   * What a Live session is charged at admission. A metered one holds its
   * longest wait for a first usage report plus the cap's grace period at the
   * active rate, until that report replaces it; an unmetered one pays its
   * flat price.
   */
  const liveReserve = config.metering.enabled
    ? (config.metering.activeCentsPerMinute * (config.metering.graceSeconds + config.metering.reportGapSeconds)) / 60
    : config.prices.liveSessionCents;

  /**
   * Opens a GPT-Live WebRTC session for the Mac's SDP offer and returns
   * OpenAI's answer unchanged. The service fixes the model, client
   * delegation with no tools (the app does every action), no stored session,
   * the speech wake policy, a hashed safety identifier and the client events
   * the data channel accepts; the app chooses only the conversation fields
   * in LIVE_FIELDS_ALLOWED. With LIVE_METERING on, a capped install is
   * refused before any upstream call, and a created session is metered
   * from its sideband instead of charged a flat price.
   */
  app.post("/v1/live/sessions", admitted("live", liveReserve), async (c) => {
    if (config.metering.enabled) {
      const status = await ledger.liveStatus(c.get("installID"), now());
      if (status.capped) return fail(c, liveLimit(status.periodEnds, now()));
    }
    const parsed = await readJSON(c, config.maxLiveBytes);
    if ("denial" in parsed) return fail(c, parsed.denial);
    const request = parsed.value;
    const field = Object.keys(request).find((name) => !LIVE_FIELDS_ALLOWED.has(name));
    if (field) return fail(c, { status: 400, code: "field_not_allowed", message: `\`${field}\` isn't allowed.` });
    const invalid = (message: string) => fail(c, { status: 400, code: "bad_request", message });
    const {
      sdp, instructions, input, voice, idle_timeout_s: idleTimeout = 8, vad_threshold: vadThreshold, speaks_first: speaksFirst = false,
    } = request;
    if (typeof sdp !== "string" || !sdp.trim()) return invalid("An SDP offer is required in `sdp`.");
    if (new TextEncoder().encode(sdp).byteLength > MAX_SDP_BYTES) {
      return fail(c, { status: 413, code: "too_large", message: "The SDP offer is too large." });
    }
    if (instructions !== undefined && typeof instructions !== "string") return invalid("`instructions` must be a string.");
    if (input !== undefined && !(Array.isArray(input) && input.length <= 128
      && input.every((item) => LIVE_INPUT_ROLES.has((item as { role?: unknown } | null)?.role as string)))) {
      return invalid("`input` must be at most 128 developer, user or assistant messages.");
    }
    if (voice !== undefined && !LIVE_VOICES.has(voice as string)) return invalid("`voice` must be a documented voice name.");
    if (!Number.isInteger(idleTimeout) || (idleTimeout as number) < 5 || (idleTimeout as number) > 60) {
      return invalid("`idle_timeout_s` must be a whole number from 5 to 60.");
    }
    if (vadThreshold !== undefined && !(typeof vadThreshold === "number" && vadThreshold >= 0 && vadThreshold <= 1)) {
      return invalid("`vad_threshold` must be a number from 0 to 1.");
    }
    if (typeof speaksFirst !== "boolean") return invalid("`speaks_first` must be true or false.");
    if (speaksFirst) {
      if (request.idle_timeout_s !== undefined || vadThreshold !== undefined) {
        return invalid("A `speaks_first` session starts talking and never waits for speech, so it takes no `idle_timeout_s` or `vad_threshold`.");
      }
      if (!config.metering.enabled) return invalid("`speaks_first` needs Live metering, which closes the session after its time limit.");
      const counted = await ledger.countSpeaksFirst({
        installID: c.get("installID"), now: now(), perDay: config.metering.speaksFirstPerDay,
      });
      if (!counted) {
        return fail(c, {
          status: 429, code: "speaks_first_limit", message: "Remy has started talking first too many times today on this Mac.",
          retryAfter: Math.ceil((86_400_000 - (now() % 86_400_000)) / 1000),
        });
      }
    }
    const session: Record<string, unknown> = {
      model: config.liveModel,
      delegation: { type: "client" },
      store: false,
      ...(speaksFirst ? {} : {
        idle_timeout_s: idleTimeout,
        wake_policy: vadThreshold === undefined ? { type: "speech" } : { type: "speech", vad_threshold: vadThreshold },
      }),
      safety_identifier: await sha256Hex(c.get("installID")),
      client: { data_channel: { allowed_client_events: LIVE_CLIENT_EVENTS } },
    };
    if (instructions !== undefined) session.instructions = instructions;
    if (input !== undefined) session.input = input;
    if (voice !== undefined) session.audio = { output: { voice } };

    const reply = await upstream(`${config.openAIBaseURL}/v1/live/sessions`, {
      method: "POST",
      headers: { authorization: `Bearer ${config.openAIKey}`, "content-type": "application/json" },
      body: JSON.stringify({ session, transport: { type: "webrtc", sdp } }),
    });
    const text = await reply.text();
    if (reply.status === 400) return c.body(text, 400, { "content-type": "application/json" });
    if (!reply.ok) return fail(c, upstreamFailure(reply.status));
    let created: { session?: { id?: unknown }; transport?: { sdp?: unknown } } | undefined;
    try { created = JSON.parse(text); } catch {}
    const sessionID = created?.session?.id;
    if (typeof sessionID !== "string" || typeof created?.transport?.sdp !== "string") {
      return fail(c, { status: 502, code: "upstream_error", message: "The model provider returned no SDP answer." });
    }
    if (config.metering.enabled) {
      await ledger.openLiveSession({ slot: c.get("liveSlot"), sessionID });
      deps.startMeter({
        sessionID, installID: c.get("installID"), ...(speaksFirst ? { maxSeconds: config.metering.speaksFirstMaxSeconds } : {}),
      });
    }
    c.set("spentCents", liveReserve);
    return c.body(text, 201, { "content-type": "application/json" });
  });

  const outputTokens = (request: Record<string, unknown>) =>
    Math.min(tokens(request.max_output_tokens) || config.maxOutputTokens, config.maxOutputTokens);

  /**
   * Responses calls reserve their worst case at their requested
   * `service_tier`'s multiple of the model's Standard price: every input
   * token the body can be billed for (see `inputTokens`) as a cache write,
   * at the 12-hour rate when the request can write one and the 30-minute
   * rate otherwise (both above the plain input price), the capped
   * `max_output_tokens`, and with web search, each search's fee, its content
   * and another pass over the input. Never less than RESPONSES_RESERVE_CENTS
   * at that multiple. They pay the multiple of the tier OpenAI reports
   * serving, which a project default or a downgrade can change. The body is
   * read once, here, and kept for the route.
   */
  const responsesReserve = async (c: Context<Env>) => {
    const parsed = await readJSON(c, config.maxResponsesBytes);
    c.set("responsesBody", parsed);
    const request = "value" in parsed ? parsed.value : {};
    const multiplier = serviceTierMultiplier(request.service_tier, now()) ?? 1;
    const floor = config.prices.responsesReserveCents * multiplier;
    const model = request.model;
    if (typeof model !== "string" || !Object.hasOwn(config.prices.responses, model)) return floor;
    const price = config.prices.responses[model];
    const searches = searchesWeb(request) ? RESPONSES_BOUNDS.webSearchCalls : 0;
    const bytes = (await c.req.arrayBuffer()).byteLength;
    const pass = Math.min(inputTokens(request.input, bytes) + searches * RESPONSES_BOUNDS.webSearchContentTokens,
      RESPONSES_BOUNDS.maxInputTokens);
    const write = CACHE_WRITE_MULTIPLIERS[writesLongCache(request) ? "12h" : "30m"];
    const worst = multiplier * ((searches + 1) * pass * price.input * write + outputTokens(request) * price.output) / 1e6
      + searches * config.prices.webSearchCallCents;
    return Math.max(floor, worst);
  };

  app.post("/v1/responses", admitted("responses", responsesReserve), async (c) => {
    const parsed = c.get("responsesBody");
    if ("denial" in parsed) return fail(c, parsed.denial);
    const request = parsed.value;
    if (typeof request.model !== "string" || !config.responsesModels.includes(request.model)) {
      return fail(c, { status: 400, code: "model_not_allowed", message: "That model isn't offered." });
    }
    const refused = refusedResponsesField(request);
    if (refused) return fail(c, { status: 400, code: "field_not_allowed", message: refused });
    request.store = false;
    delete request.user;
    request.safety_identifier = await sha256Hex(c.get("installID"));
    request.max_output_tokens = outputTokens(request);
    if (searchesWeb(request)) request.max_tool_calls = RESPONSES_BOUNDS.webSearchCalls;

    const reply = await upstream(`${config.openAIBaseURL}/v1/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${config.openAIKey}`, "content-type": "application/json" },
      body: JSON.stringify(request),
    });
    const text = await reply.text();
    if (reply.status === 400) return c.body(text, 400, { "content-type": "application/json" });
    if (!reply.ok) return fail(c, upstreamFailure(reply.status));
    let usage: {
      input_tokens?: unknown; output_tokens?: unknown;
      input_tokens_details?: {
        cached_tokens?: unknown; cache_write_tokens?: unknown;
        cache_write_tokens_details?: { ttl_30m_tokens?: unknown; ttl_12h_tokens?: unknown } | null;
      };
    } | undefined;
    let served: unknown;
    let items: unknown;
    try { ({ usage, service_tier: served, output: items } = JSON.parse(text) ?? {}); } catch {}
    const searches = Array.isArray(items) ? items.filter((item) => item?.type === "web_search_call").length : 0;
    const input = tokens(usage?.input_tokens);
    const details = usage?.input_tokens_details;
    const cached = Math.min(tokens(details?.cached_tokens), input);
    let left = input - cached;
    const take = (count: number) => {
      const taken = Math.min(count, left);
      left -= taken;
      return taken;
    };
    const split = details?.cache_write_tokens_details;
    const long = take(tokens(split?.ttl_12h_tokens));
    const short = take(tokens(split?.ttl_30m_tokens));
    const unsplit = take(Math.max(tokens(details?.cache_write_tokens) - long - short, 0));
    const unsplitRate = CACHE_WRITE_MULTIPLIERS[writesLongCache(request) ? "12h" : "30m"];
    const writes = long * CACHE_WRITE_MULTIPLIERS["12h"] + short * CACHE_WRITE_MULTIPLIERS["30m"] + unsplit * unsplitRate;
    const output = usage ? tokens(usage.output_tokens) : (request.max_output_tokens as number);
    const price = config.prices.responses[request.model];
    const tier = typeof served === "string" && Object.hasOwn(SERVICE_TIER_MULTIPLIERS, served) ? served : request.service_tier;
    const multiplier = serviceTierMultiplier(tier, now()) ?? 1;
    c.set("spentCents", multiplier * ((left + writes) * price.input + cached * price.cachedInput + output * price.output) / 1e6
      + searches * config.prices.webSearchCallCents);
    return c.body(text, 200, { "content-type": "application/json" });
  });

  app.post("/v1/jev", admitted("jev", config.prices.jevCallCents), async (c) => {
    const parsed = await readJSON(c, config.maxJevBytes);
    if ("denial" in parsed) return fail(c, parsed.denial);
    const request = parsed.value;
    if (typeof request.model !== "string" || !config.jevModels.includes(request.model)) {
      return fail(c, { status: 400, code: "model_not_allowed", message: "That model isn't offered." });
    }
    const headers: Record<string, string> = {
      authorization: `Bearer ${config.typeSafeKey}`,
      "content-type": "application/json",
    };
    if (c.req.header("typesafe-danger-zone-images") === "true") headers["TypeSafe-Danger-Zone-Images"] = "true";
    const reply = await upstream(config.typeSafeURL, { method: "POST", headers, body: JSON.stringify(request) });
    const text = await reply.text();
    if (reply.status === 400 || reply.status === 422) {
      return c.body(text, reply.status, { "content-type": "application/json" });
    }
    if (!reply.ok) return fail(c, upstreamFailure(reply.status));
    c.set("spentCents", config.prices.jevCallCents);
    return c.body(text, 200, { "content-type": "application/json" });
  });

  return app;
}
