import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { createInstallAdmin, type InstallRef, type InstallTier, type MemberPlan } from "./admin.ts";
import { type AlertDelivery, createApp, type CrashStore, type MeteredSession, type PhoneSession, type RateLimiter, upstreamFailure } from "./app.ts";
import { type BillingAccountClient, billingUnavailable, createBillingAccount, createBillingRoutes, stripeClient, stripeWebhook } from "./billing.ts";
import { loadBetaFallbackUntil, loadStripeBilling } from "./billing-state.ts";
import { type Config, configuredPause, loadConfig, loadPlans } from "./config.ts";
import { type Alert, type Denial, Ledger, type LedgerClient, type PcJoinCommand, type PcJoinInput, type PcJoinOutcome, type Sql } from "./ledger.ts";
import { Meter, type MeterHost, type MeterState, type SidebandHandlers, type SidebandSocket } from "./meter.ts";
import { PhoneCall, type PhoneRecord, type PhoneStorage } from "./phone.ts";

interface Env {
  LEDGER: DurableObjectNamespace;
  LIVE_METER: DurableObjectNamespace;
  PHONE_CALLS?: DurableObjectNamespace;
  BILLING_ACCOUNTS?: DurableObjectNamespace;
  CRASH_REPORTS?: CrashStore;
  IP_LIMITER?: RateLimiter;
  ALERTS?: { send(message: { to: string; from: string; subject: string; text: string }): Promise<unknown> };
  [name: string]: unknown;
}

/** Carries an admitted `PhoneSession` to its object, which only this Worker can reach. */
const PHONE_SESSION = "x-remy-phone-session";

const ledgerOf = (env: Env) => env.LEDGER.get(env.LEDGER.idFromName("ledger")) as unknown as LedgerClient;
const sqlOf = (ctx: DurableObjectState): Sql => ({
  all: <Row>(query: string, ...params: (string | number | null)[]) =>
    ctx.storage.sql.exec(query, ...params).toArray() as Row[],
});

function billingOf(env: Env) {
  const stripe = loadStripeBilling(env);
  const namespace = env.BILLING_ACCOUNTS;
  if (!stripe || !namespace) return null;
  return {
    stripe, ledger: ledgerOf(env), call: stripeClient(stripe, fetch), now: Date.now, log: console.log,
    account: (account: string) => namespace.get(namespace.idFromName(account)) as unknown as BillingAccountClient,
  };
}

/**
 * One SQLite-backed Durable Object holds the ledger, so every limit check
 * and charge is strongly consistent. Upstream calls stay in the Worker;
 * only small ledger calls reach the object.
 */
export class LedgerObject extends DurableObject<Env> {
  private readonly ledger: Ledger;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ledger = new Ledger(sqlOf(ctx), loadPlans(env), loadStripeBilling(env) !== null, loadBetaFallbackUntil(env));
  }

  register(input: Parameters<Ledger["register"]>[0]) { return this.ledger.register(input); }
  registerSignedIn(input: Parameters<Ledger["registerSignedIn"]>[0]) {
    return this.ctx.storage.transactionSync(() => this.ledger.registerSignedIn(input));
  }
  admit(input: Parameters<Ledger["admit"]>[0]) {
    return this.ctx.storage.transactionSync(() => this.ledger.admit(input));
  }
  renew(input: Parameters<Ledger["renew"]>[0]) { return this.ledger.renew(input); }
  settle(input: Parameters<Ledger["settle"]>[0]) {
    return this.ctx.storage.transactionSync(() => this.ledger.settle(input));
  }
  noteUnresolvedSettlement(input: Parameters<Ledger["noteUnresolvedSettlement"]>[0]) {
    return this.ledger.noteUnresolvedSettlement(input);
  }
  charge(input: Parameters<Ledger["settleLegacy"]>[0]) {
    return this.ctx.storage.transactionSync(() => this.ledger.settleLegacy(input));
  }
  pruneResponseComparisons(now: number) { return this.ledger.pruneResponseComparisons(now); }
  pruneReservations(now: number) { return this.ledger.pruneReservations(now); }
  setPaused(paused: boolean) { return this.ledger.setPaused(paused); }
  setRevoked(input: Parameters<Ledger["setRevoked"]>[0]) {
    return this.ctx.storage.transactionSync(() => this.ledger.setRevoked(input));
  }
  usage(now: number) { return this.ledger.usage(now); }
  lookup(input: Parameters<Ledger["lookup"]>[0]) { return this.ledger.lookup(input); }
  checkHostedAccess(input: Parameters<Ledger["checkHostedAccess"]>[0]) { return this.ledger.checkHostedAccess(input); }
  pcJoin(command: PcJoinCommand, input: PcJoinInput): PcJoinOutcome {
    const run = () => this.ledger.pcJoin(command, input, Date.now(), configuredPause(this.env.PAUSED));
    return command === "status" ? run() : this.ctx.storage.transactionSync(run);
  }
  setTier(input: Parameters<Ledger["setTier"]>[0]) {
    return this.ctx.storage.transactionSync(() => this.ledger.setTier(input));
  }
  installState(input: Parameters<Ledger["installState"]>[0]) { return this.ledger.installState(input); }
  addTopup(input: Parameters<Ledger["addTopup"]>[0]) { return this.ledger.addTopup(input); }
  addLiveUsage(input: Parameters<Ledger["addLiveUsage"]>[0]) {
    return this.ctx.storage.transactionSync(() => this.ledger.addLiveUsage({ ...input, legacy: input.budget === undefined }));
  }
  liveStatus(installID: string, now: number) { return this.ledger.liveStatus(installID, now); }
  linkAccount(input: Parameters<Ledger["linkAccount"]>[0]) {
    return this.ctx.storage.transactionSync(() => this.ledger.linkAccount(input));
  }
  unlinkAccount(input: Parameters<Ledger["unlinkAccount"]>[0]) {
    return this.ctx.storage.transactionSync(() => this.ledger.unlinkAccount(input));
  }
  account(installID: string) { return this.ledger.account(installID); }
  setAccountTier(input: Parameters<Ledger["setAccountTier"]>[0]) { return this.ledger.setAccountTier(input); }
  linkBillingInstall(input: Parameters<Ledger["linkBillingInstall"]>[0]) {
    return this.ctx.storage.transactionSync(() => this.ledger.linkBillingInstall(input));
  }
  billingCustomer(account: string) { return this.ledger.billingCustomer(account); }
  bindBillingCustomer(input: Parameters<Ledger["bindBillingCustomer"]>[0]) { return this.ledger.bindBillingCustomer(input); }
  seenBillingEvent(id: string) { return this.ledger.seenBillingEvent(id); }
  billingManaged(account: string) { return this.ledger.billingManaged(account); }
  billingState(account: string) { return this.ledger.billingState(account); }
  billingSnapshot(account: string) { return this.ledger.billingSnapshot(account); }
  recordBillingEvent(input: Parameters<Ledger["recordBillingEvent"]>[0]) {
    return this.ctx.storage.transactionSync(() => this.ledger.recordBillingEvent(input));
  }
  countCrashReport(input: Parameters<Ledger["countCrashReport"]>[0]) { return this.ledger.countCrashReport(input); }
  countSpeaksFirst(input: Parameters<Ledger["countSpeaksFirst"]>[0]) { return this.ledger.countSpeaksFirst(input); }
  noteWebhookFailure(now: number) { return this.ledger.noteWebhookFailure(now); }
  dueAlerts(input: Parameters<Ledger["dueAlerts"]>[0]) { return this.ledger.dueAlerts(input); }
  openLiveSession(input: Parameters<Ledger["openLiveSession"]>[0]) { return this.ledger.openLiveSession(input); }
  endLiveSession(input: Parameters<Ledger["endLiveSession"]>[0]) {
    this.ctx.storage.transactionSync(() => this.ledger.endLiveSession(input));
    if (input.unresolved) console.warn(JSON.stringify({ event: "live_close_unresolved" }));
  }
}

const ALERT_TEXT: Record<Alert["kind"], (alert: Alert) => [string, string]> = {
  global_warning: (a) => [
    `Remy service at ${Math.round((100 * a.globalCents) / a.globalDailyCents)}% of today's spend cap`,
    `Today's (${a.day} UTC) spend is ${(a.globalCents / 100).toFixed(2)} USD of the ${(a.globalDailyCents / 100).toFixed(2)} USD GLOBAL_DAILY_CENTS cap.`,
  ],
  global_cap: (a) => [
    "Remy service hit today's spend cap",
    `Today's (${a.day} UTC) spend is ${(a.globalCents / 100).toFixed(2)} USD against the ${(a.globalDailyCents / 100).toFixed(2)} USD cap, and paid calls that would pass it are refused until midnight UTC. Live calls hang up once spend reaches the cap.`,
  ],
  owner_warning: (a) => [
    `Remy used ${Math.floor((100 * a.owner!.cents) / a.owner!.monthlyCents)}% of your monthly limit`,
    `This month Remy has spent ${(a.owner!.cents / 100).toFixed(2)} USD of the ${(a.owner!.monthlyCents / 100).toFixed(2)} USD you set (OWNER_MONTHLY_CENTS). At the limit it finishes what it has started and takes on nothing new until the 1st, UTC.`,
  ],
  owner_cap: (a) => [
    "Remy reached your monthly limit",
    `This month Remy has spent ${(a.owner!.cents / 100).toFixed(2)} USD of the ${(a.owner!.monthlyCents / 100).toFixed(2)} USD you set (OWNER_MONTHLY_CENTS). It finishes what it has started and takes on nothing new until the 1st, UTC, or until you raise the limit.`,
  ],
  webhook_failures: (a) => [
    "Remy service: Stripe webhook failures",
    `The Stripe webhook answered with a 5xx ${a.webhookFailures} time(s) today (${a.day} UTC). Stripe retries, but check the Worker logs and the webhook's deliveries in the Stripe Dashboard.`,
  ],
};

/**
 * Emails one alert to ALERT_EMAIL through the send_email binding. Both are
 * read on every call, so a newly set ALERT_EMAIL secret applies at once.
 * Delivery never throws: until the address is verified in Email Routing (or
 * while it is unset), the result says why it wasn't sent.
 */
async function deliverAlert(env: Env, subject: string, text: string): Promise<AlertDelivery> {
  const to = typeof env.ALERT_EMAIL === "string" ? env.ALERT_EMAIL.trim() : "";
  const from = typeof env.ALERT_FROM === "string" ? env.ALERT_FROM.trim() : "";
  if (!env.ALERTS || !to || !from) return { delivered: false, reason: "not_configured" };
  try {
    await env.ALERTS.send({ to, from, subject, text });
    return { delivered: true };
  } catch (error) {
    return { delivered: false, reason: String((error as { code?: unknown }).code ?? (error as Error).message ?? error) };
  }
}

/** Emails the alerts due now; each one is logged with whether it was delivered. */
async function sendAlerts(env: Env, config: Config) {
  const alerts = await ledgerOf(env).dueAlerts({
    now: Date.now(), globalDailyCents: config.limits.globalDailyCents, warnFraction: config.metering.warnFraction,
    ownerMonthlyCents: config.limits.owner?.monthlyCents,
  });
  for (const alert of alerts) {
    const [subject, text] = ALERT_TEXT[alert.kind](alert);
    const result = await deliverAlert(env, subject, text);
    console.log(JSON.stringify({
      event: "alert", kind: alert.kind, day: alert.day, globalCents: alert.globalCents,
      delivered: result.delivered, reason: result.delivered ? undefined : result.reason,
    }));
  }
}

/** Opens a session's sideband with the owner's key. "gone" when OpenAI no longer has the session. */
async function attachSideband(config: Config, sessionID: string, handlers: SidebandHandlers): Promise<SidebandSocket | "gone" | "failed"> {
  let response: Response;
  try {
    response = await fetch(`${config.openAIBaseURL}/v1/live/sessions/${encodeURIComponent(sessionID)}/attach`, {
      headers: { Upgrade: "websocket", Authorization: `Bearer ${config.openAIKey}` },
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    return "failed";
  }
  const socket = response.webSocket;
  if (!socket) return response.status === 404 || response.status === 410 ? "gone" : "failed";
  socket.accept();
  socket.addEventListener("message", (event) => {
    if (typeof event.data === "string") handlers.message(event.data);
  });
  socket.addEventListener("close", () => handlers.closed());
  socket.addEventListener("error", () => handlers.closed());
  return socket;
}

/** A meter that reports to the ledger and keeps its state in its object's storage. */
function ledgerMeter(
  config: Config, storage: Pick<PhoneStorage, "put">, session: MeteredSession & { enrolledAt?: number },
  host: Pick<MeterHost, "attach" | "wakeAt"> & { ledger: Pick<LedgerClient, "addLiveUsage" | "endLiveSession"> }, state?: MeterState,
): Meter {
  const { ledger, attach, wakeAt } = host;
  return new Meter({
    ...config.metering, unattachedCents: config.prices.liveSessionCents, maxSeconds: session.maxSeconds, startedAt: session.enrolledAt,
  }, {
    now: Date.now,
    attach,
    report: (usage) => ledger.addLiveUsage({
      installID: session.installID, sessionID: session.sessionID, budget: session.budget, globalDailyCents: config.limits.globalDailyCents,
      anonymousDailyCents: config.limits.anonymousDailyCents, memberCaps: config.limits.memberCaps, ...usage,
    }),
    wakeAt,
    save: async (state) => {
      await storage.put("state", state);
      if (!state.done) return;
      await ledger.endLiveSession({
        sessionID: session.sessionID,
        unresolved: state.terminal?.unresolved ? {
          installID: session.installID, budget: session.budget, observedAt: state.terminal.observedAt ?? Date.now(),
          recordedAt: Date.now(), seconds: state.billed.weighted, cents: state.billed.cents,
        } : undefined,
      });
      await storage.put("completed", true);
    },
  }, state);
}

/**
 * Meters one GPT-Live session, one object per session id. It holds the
 * sideband socket, reports usage to the ledger and wakes on alarms to
 * reattach or to close a capped session after its grace period.
 */
export class LiveMeter extends DurableObject<Env> {
  private meter?: Meter;

  async start(session: MeteredSession) {
    const storage = this.ctx.storage;
    await storage.transaction(async () => {
      if (await storage.get("session")) return;
      const enrolledAt = Date.now();
      await Promise.all([storage.put("session", { ...session, enrolledAt }), storage.setAlarm(enrolledAt)]);
    });
  }

  async alarm() {
    if (await this.ctx.storage.get("completed")) {
      await this.ctx.storage.deleteAll();
      this.meter = undefined;
      return;
    }
    await (await this.load())?.alarm();
  }

  private async load(): Promise<Meter | undefined> {
    if (this.meter) return this.meter;
    const storage = this.ctx.storage;
    const session = (await storage.get("session")) as (MeteredSession & { enrolledAt?: number }) | undefined;
    if (!session) return undefined;
    const config = loadConfig(this.env);
    this.meter = ledgerMeter(config, storage, session, {
      ledger: ledgerOf(this.env),
      attach: (handlers) => attachSideband(config, session.sessionID, handlers),
      wakeAt: (at) => storage.setAlarm(at ?? Date.now() + 60_000),
    }, (await storage.get("state")) as MeterState | undefined);
    return this.meter;
  }
}

/**
 * Opens a primary Live WebSocket with the owner's key. No session exists
 * until `session.start` is sent on it. The timeout is cancelled once OpenAI
 * answers: a signal that fires later would cut the open socket.
 */
async function openLiveSocket(config: Config): Promise<WorkerWebSocket | Denial> {
  const handshake = new AbortController();
  const timeout = setTimeout(() => handshake.abort(), 5_000);
  try {
    const response = await fetch(`${config.openAIBaseURL}/v1/live/sessions`, {
      headers: { Upgrade: "websocket", Authorization: `Bearer ${config.openAIKey}` },
      signal: handshake.signal,
    });
    return response.webSocket ?? upstreamFailure(response.status);
  } catch {
    return { status: 502, code: "upstream_error", message: "The model provider couldn't be reached." };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Holds one phone call's two sockets, one object per admitted slot (see
 * `PhoneCall`). Mid-call writes skip the output gate, which would hold audio
 * back until each one is confirmed. Losing the last of them in a crash
 * only bills up to the one before.
 */
export class PhoneLive extends DurableObject<Env> {
  private call?: PhoneCall;

  async fetch(request: Request): Promise<Response> {
    const session = JSON.parse(decodeURIComponent(request.headers.get(PHONE_SESSION) ?? "")) as PhoneSession;
    await this.ctx.storage.put("session", session);
    const { 0: client, 1: server } = new WebSocketPair();
    this.call = this.load(session);
    await this.call.open(server);
    return new Response(null, { status: 101, webSocket: client } as ResponseInit);
  }

  async alarm() {
    const session = (await this.ctx.storage.get("session")) as PhoneRecord | undefined;
    if (session) await (this.call ??= this.load(session)).alarm();
  }

  private load(session: PhoneRecord): PhoneCall {
    const config = loadConfig(this.env);
    const { storage } = this.ctx;
    const relaxed: PhoneStorage = {
      get: (key) => storage.get(key),
      put: (key, value) => storage.put(key, value, { allowUnconfirmed: true }),
      setAlarm: (at) => storage.setAlarm(at, { allowUnconfirmed: true }),
      deleteAll: () => storage.deleteAll(),
    };
    return new PhoneCall(session, {
      config, storage: relaxed, ledger: ledgerOf(this.env),
      connect: () => openLiveSocket(config),
      meter: (metered, host, state) => ledgerMeter(config, relaxed, metered, host, state),
    });
  }
}

export class BillingAccount extends DurableObject<Env> implements BillingAccountClient {
  #client?: BillingAccountClient;

  #account() {
    if (this.#client) return this.#client;
    const billing = billingOf(this.env);
    if (!billing) throw new Error("Billing is not configured");
    return this.#client = createBillingAccount(billing, sqlOf(this.ctx));
  }

  checkout(input: Parameters<BillingAccountClient["checkout"]>[0]) { return this.#account().checkout(input); }
  portal(input: Parameters<BillingAccountClient["portal"]>[0]) { return this.#account().portal(input); }
  reconcile(input: Parameters<BillingAccountClient["reconcile"]>[0]) { return this.#account().reconcile(input); }
}

/**
 * The brain's admin interface (KAR-213, see `createInstallAdmin`). A named
 * entrypoint is reachable only through a service binding with
 * `entrypoint = "InstallAdmin"` from a Worker on this account. Its billing
 * fetch is separate from the Worker's public fetch.
 */
export class InstallAdmin extends WorkerEntrypoint<Env> {
  #admin() {
    return createInstallAdmin({
      ledger: ledgerOf(this.env), tiers: loadPlans(this.env).tiers, now: Date.now, log: console.log,
      billingEnabled: loadStripeBilling(this.env) !== null,
    });
  }

  fetch(request: Request) { return createBillingRoutes(billingOf(this.env)).fetch(request); }
  getInstall(install: InstallRef) { return this.#admin().getInstall(install); }
  linkInstall(install: InstallRef, options: { account: string }) { return this.#admin().linkInstall(install, options); }
  pcJoin(command: PcJoinCommand, input: PcJoinInput): Promise<PcJoinOutcome> {
    return ledgerOf(this.env).pcJoin(command, input);
  }
  setTier(install: InstallRef, tier: InstallTier, plan?: MemberPlan, options?: { account?: string; trialEndsAt?: number }) {
    return this.#admin().setTier(install, tier, plan, options);
  }
  addTopup(install: InstallRef, purchaseId: string, month: string) { return this.#admin().addTopup(install, purchaseId, month); }
  revoke(install: InstallRef) { return this.#admin().revoke(install); }
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Response | Promise<Response> {
    if (request.method === "POST" && new URL(request.url).pathname === "/v1/stripe/webhook") {
      const billing = billingOf(env);
      if (!billing) return billingUnavailable();
      return stripeWebhook(request, billing).then((response) => {
        if (response.status >= 500) ctx.waitUntil(billing.ledger.noteWebhookFailure(Date.now()).catch(() => {}));
        return response;
      });
    }
    let config;
    try {
      config = loadConfig(env);
    } catch (error) {
      return Response.json({ error: { code: "not_configured", message: (error as Error).message } }, { status: 503 });
    }
    const app = createApp({
      config,
      ledger: ledgerOf(env),
      settle: (settlement) => ledgerOf(env).settle(settlement),
      renew: (call) => ledgerOf(env).renew(call),
      noteUnresolvedSettlement: (record) => ledgerOf(env).noteUnresolvedSettlement(record),
      upstream: (url, init) => fetch(url, init),
      crashReports: env.CRASH_REPORTS,
      ipLimiter: env.IP_LIMITER,
      sendAlert: (subject, text) => deliverAlert(env, subject, text),
      waitUntil: (promise) => ctx.waitUntil(promise),
      clientIP: (c) => c.req.header("cf-connecting-ip"),
      startMeter: (session) => {
        const meter = env.LIVE_METER.get(env.LIVE_METER.idFromName(session.sessionID)) as unknown as LiveMeter;
        return meter.start(session);
      },
      openPhone: env.PHONE_CALLS && ((session) => {
        const phones = env.PHONE_CALLS!;
        return (phones.get(phones.idFromName(session.slot)) as { fetch(request: Request): Promise<Response> }).fetch(
          new Request("https://phone/", { headers: { Upgrade: "websocket", [PHONE_SESSION]: encodeURIComponent(JSON.stringify(session)) } }));
      }),
    });
    return app.fetch(request, env, ctx as never);
  },

  async scheduled(_controller: unknown, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(ledgerOf(env).pruneResponseComparisons(Date.now()).catch(() => {
      console.log(JSON.stringify({ event: "response_comparisons_prune_failed" }));
    }));
    ctx.waitUntil(ledgerOf(env).pruneReservations(Date.now()).catch(() => {
      console.log(JSON.stringify({ event: "reservations_prune_failed" }));
    }));
    let config;
    try {
      config = loadConfig(env);
    } catch {
      return;
    }
    ctx.waitUntil(sendAlerts(env, config).catch((error) => {
      console.log(JSON.stringify({ event: "alert_check_failed", message: String((error as Error).message ?? error) }));
    }));
  },
};
