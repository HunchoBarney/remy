import { Refusal } from "../calendar.ts";
import { ACCOUNT, OWNER } from "../homes.ts";
import { billingAccounts } from "../billing.ts";
import { type Budget, keysFetch, limitReply } from "../keys.ts";
import { type CallRefusal, INGEST_CENTS_PER_CHAR, type PlanUsage, type Service } from "../spend.ts";
import { isPlan, LIGHT_MODEL, type Plan, TASK_STEPS } from "../plans.ts";
import { WithdrawnRecipient } from "../bulk.ts";
import { REMY_UNSUBSCRIBE } from "../cleanup.ts";
import { CALL_BLOCK, CALLS_REFUSED, LIVE_MS, RATES } from "./constants.ts";
import { checkRecipients, connectorTool, readsOnly, trySend } from "./helpers.ts";
import type { Env } from "./env.ts";
import type { Attachment, RunBudget, SendApproval, WindowMessage } from "./types.ts";

interface UsageHost {
  readonly homeCtx: DurableObjectState;
  readonly homeEnv: Env;
  live(install: string | undefined): Promise<{ seconds: number; limit: number } | undefined>;
}

type Hosted = { paused: boolean; revision: number };
const HOSTED = "hostedAI";

export function hostedState(storage: DurableObjectStorage): Hosted {
  return storage.kv.get<Hosted>(HOSTED) ?? { paused: false, revision: 0 };
}

export function hostedPaused(storage: DurableObjectStorage) {
  if (!storage.kv) return storage.get<Hosted>(HOSTED).then((value) => value?.paused === true);
  return hostedState(storage).paused;
}

export async function hostedSettings(host: {
  homeCtx: DurableObjectState;
  hostedMac(ws: WebSocket): boolean;
  admitted(ws: WebSocket, fresh: boolean): Promise<boolean>;
}, ws: WebSocket, message: Extract<WindowMessage, { type: "hosted.settings" }>) {
  const { type, id, paused, expect } = message;
  const changing = paused !== undefined || expect !== undefined;
  if (!host.hostedMac(ws) || (changing && (!(await host.admitted(ws, true)) || !host.hostedMac(ws)))) {
    return trySend(ws, { type: "error", id, error: "Reconnect the owner’s Mac to check hosted AI." });
  }
  const { storage } = host.homeCtx;
  let state = hostedState(storage);
  if (changing) {
    if (typeof paused !== "boolean" || expect !== state.revision) return trySend(ws, { type, id, ...state, conflict: true });
    if (paused !== state.paused) {
      state = { paused, revision: state.revision + 1 };
      storage.kv.put(HOSTED, state);
      for (const peer of host.homeCtx.getWebSockets()) {
        if (peer !== ws && host.hostedMac(peer)) trySend(peer, { type, ...state });
      }
    }
  }
  trySend(ws, { type, id, ...state });
}

export type Allowances = Map<Service, { day: string; left: number }>;
export type Refills = Map<Service, Promise<CallRefusal | undefined>>;

/**
 * The home's allowance for its model calls, kept by the Directory (src/spend.ts) and asked once per call. The owner's
 * is never checked, only counted. A call of a `run` the person is waiting on runs on a faster tier while SERVICE_TIER
 * is set: the owner's on SERVICE_TIER, uncapped, and a paid home's from its day's speed allowance. Every other call
 * runs at Standard. Once a paid home's budget is used, its calls run on the light model (LIGHT_MODEL) and big jobs
 * pause: a handoff's first call is refused, and so is the reply whose steps take the request to TASK_STEPS.
 */
export function budget(host: UsageHost, home: string | undefined, run?: { waited: () => boolean; progress: RunBudget }): Budget | undefined {
  if (!home) return undefined;
  const directory = host.homeEnv.DIRECTORY.get(host.homeEnv.DIRECTORY.idFromName("directory"));
  return {
    check: async (hold) => {
      const fast = Boolean(host.homeEnv.SERVICE_TIER) && (run?.waited() ?? false);
      if (home === OWNER) return { held: 0, ...(fast ? { tier: host.homeEnv.SERVICE_TIER } : {}) };
      const admitted = (await directory.spendCheck(home, hold, fast && ACCOUNT.test(home), run?.progress.handoff ?? false));
      if ("refused" in admitted) return admitted;
      return { held: admitted.held, heldAt: admitted.heldAt, ...(admitted.light ? { model: host.homeEnv.LIGHT_MODEL || LIGHT_MODEL } : {}), ...(admitted.tier ? { tier: admitted.tier } : {}) };
    },
    charge: (cents, hold, checkedAt, premium) => {
      const held = home === OWNER ? 0 : hold;
      if (cents || held) {
        const charge = directory.spendCharge(home, cents, held, checkedAt, premium);
        host.homeCtx.waitUntil(charge);
        return charge;
      }
    },
    ...(run ? { steps: (asked: number, light: boolean) => {
      run.progress.steps += asked;
      return light && run.progress.steps >= TASK_STEPS ? "plan_big_job" : undefined;
    } } : {}),
  };
}

/** The Directory changed a paid home's usage (a top-up): every socket hears `usage` with no id, and its install's Live minutes. */
export async function usageChanged(host: UsageHost, usage: PlanUsage): Promise<void> {
  for (const ws of host.homeCtx.getWebSockets()) {
    const live = await host.live(((ws.deserializeAttachment() ?? {}) as Partial<Attachment>).install);
    ws.send(JSON.stringify({ type: "usage", usage, ...(live ? { live } : {}) }));
  }
}

/** The plan an invited person's home is on; null for the owner, a home on the beta's caps, or one with no account. */
export async function plan(host: UsageHost, home: string | undefined): Promise<Plan | null> {
  if (!home || !ACCOUNT.test(home)) return null;
  const plan = await host.homeEnv.DIRECTORY.get(host.homeEnv.DIRECTORY.idFromName("directory")).plan(home);
  return isPlan(plan) ? plan : null;
}

/**
 * The install's Live minutes this period, from jarvis-keys: only when they're metered and capped, and undefined when
 * jarvis-keys doesn't answer within LIVE_MS.
 */
export async function live(host: UsageHost, install: string | undefined): Promise<{ seconds: number; limit: number } | undefined> {
  if (!install) return undefined;
  try {
    const reply = await keysFetch(host.homeEnv)(new Request(`${host.homeEnv.KEYS_URL}/v1/usage`, { headers: { authorization: `Bearer ${install}` }, signal: AbortSignal.timeout(LIVE_MS) }));
    if (!reply.ok) {
      await reply.body?.cancel();
      console.error(JSON.stringify({ event: "live_usage_failed", error: `status_${reply.status}` }));
      return undefined;
    }
    const { metering, liveSeconds: seconds, liveSecondsLimit: limit } = (await reply.json()) as { metering?: unknown; liveSeconds?: unknown; liveSecondsLimit?: unknown };
    return metering === true && typeof limit === "number" && limit > 0 && typeof seconds === "number" && Number.isFinite(seconds) ? { seconds, limit } : undefined;
  } catch (error) {
    console.error(JSON.stringify({ event: "live_usage_failed", error: error instanceof Error ? error.name : "error" }));
    return undefined;
  }
}

/**
 * A paid home's request ended (src/spend.ts): tells its windows `usage.notice` the first time in a month its budget or
 * the requesting install's Live minutes reach NOTICE_PERCENT, and `usage.paused` with `landing: "light"` after each
 * request once the budget is used: big jobs pause and answers run on the light model until the plan renews or more is
 * added (Live has its own refusal). Both carry the month so far, `live` when jarvis-keys meters and caps the install,
 * and `resets_at`: the next UTC month's start, or a trial's end.
 */
export async function planned(host: UsageHost, home: string, task: boolean, install: string | undefined): Promise<void> {
  const live = await host.live(install);
  const ended = await host.homeEnv.DIRECTORY.get(host.homeEnv.DIRECTORY.idFromName("directory")).planFinished(home, task, live ? (100 * live.seconds) / live.limit : 0).catch((error) => {
    console.error(JSON.stringify({ event: "plan_count_failed", error: error instanceof Error ? error.name : "error" }));
    return undefined;
  });
  if (!ended) return;
  const { usage } = ended;
  const type = ended.landing ? "usage.paused" : ended.notice ? "usage.notice" : undefined;
  if (!type) return;
  const [year, month] = usage.month.split("-").map(Number);
  const event = JSON.stringify({ type, usage, ...(live ? { live } : {}), ...(ended.landing ? { landing: "light" } : {}), resets_at: usage.ends_at ?? Date.UTC(year, month, 1) });
  for (const ws of host.homeCtx.getWebSockets()) ws.send(event);
}

/**
 * `fetch` for one of the home's paid services, which takes one of its metered calls first (src/spend.ts) and
 * refuses once the home's or the beta's day is used up. Billing accounts check entitlement on each call;
 * the rest take CALL_BLOCK at a time from the Directory.
 * A DELETE only removes the home's own data, so it is never refused: a capped home can still forget.
 */
export function metered(host: UsageHost, allowances: Allowances, refills: Refills, service: Service, home: string, canDispatch?: (read?: boolean) => boolean, all = false, verifyDispatch?: (signal?: AbortSignal) => Promise<boolean>, approval?: SendApproval): typeof fetch {
  const block = billingAccounts(host.homeEnv).includes(home) ? 1 : CALL_BLOCK;
  return async (input, init) => {
    if (init?.method === "DELETE") return fetch(input, init);
    const execution = approval && init?.method === "POST" && String(input).endsWith("/execute") && typeof init.body === "string"
      ? JSON.parse(init.body) : undefined;
    const send = approval && execution?.tool_slug === connectorTool(approval.action) ? approval : undefined;
    for (;;) {
      if (approval?.checks.size && execution) {
        await Promise.all(approval.checks);
        continue;
      }
      if (execution && approval?.withdrawn) throw new Refusal("That approval is no longer available.");
      if (approval?.action.tool === REMY_UNSUBSCRIBE && execution?.tool_slug === "GMAIL_SEND_EMAIL"
          && approval.nextRecipient !== undefined && approval.blockedRecipients?.has(approval.nextRecipient)) {
        throw new WithdrawnRecipient("That recipient's approval was withdrawn.");
      }
      if (send) {
        if (send.batches && send.batch?.args !== JSON.stringify(execution.arguments)) throw new Refusal("That batch is no longer approved.");
        if ((send.batches ? send.batch?.used : send.dispatched) && !send.refresh) throw new Refusal("That approval is no longer available.");
        checkRecipients(send);
      }
      const day = new Date().toISOString().slice(0, 10);
      const held = allowances.get(service);
      if (held?.day === day && held.left > 0) {
        if (canDispatch && (all || init?.method === "POST" && /\/(execute|auth_configs|link)$/.test(String(input))) && !canDispatch(readsOnly(input, init?.body))) {
          throw new Error("The request was stopped or its approval expired before dispatch.");
        }
        held.left--;
        if (verifyDispatch && init?.method === "POST" && String(input).endsWith("/execute")
          && (!(await verifyDispatch(init.signal ?? undefined)) || canDispatch?.(readsOnly(input, init.body)) === false || init.signal?.aborted)) {
          throw new Refusal("That Outlook connection has changed. Reconnect Outlook and try again.");
        }
        const body = init?.body;
        if (service === "supermemory" && init?.method === "POST" && typeof body === "string" && String(input).endsWith("/document")) {
          host.homeCtx.waitUntil(host.homeEnv.DIRECTORY.get(host.homeEnv.DIRECTORY.idFromName("directory")).spendCharge(home, body.length * INGEST_CENTS_PER_CHAR));
        }
        if (approval?.action.tool === REMY_UNSUBSCRIBE && execution?.tool_slug === "GMAIL_SEND_EMAIL") approval.dispatched = true;
        if (!send) return fetch(input, init);
        const refreshing = send.refresh !== undefined;
        if (refreshing) {
          if (send.refresh !== body) throw new Refusal("That retry is not approved.");
          send.refresh = undefined;
        }
        checkRecipients(send);
        if (send.batch) send.batch.used = true;
        send.dispatched = true;
        const response = await fetch(input, init);
        if (!refreshing && (response.status === 404 || response.status === 410) && typeof body === "string") send.refresh = body;
        return response;
      }
      let refill = refills.get(service);
      if (!refill) {
        const directory = host.homeEnv.DIRECTORY.get(host.homeEnv.DIRECTORY.idFromName("directory"));
        refill = directory.callsTake(home, service, block).then(({ granted, refused }) => {
          allowances.set(service, { day, left: granted });
          return refused as CallRefusal | undefined;
        }).finally(() => refills.delete(service));
        refills.set(service, refill);
      }
      const refused = await refill;
      if (refused && !allowances.get(service)?.left) {
        console.error(JSON.stringify({ event: "calls_refused", service, reason: refused }));
        const message = refused === "beta_service_limit" ? CALLS_REFUSED.service : refused === "beta_daily_limit" ? CALLS_REFUSED.home : limitReply({ code: refused });
        throw new Refusal(message ?? CALLS_REFUSED.home);
      }
    }
  };
}

/**
 * Whether one more message of `kind` fits the home's rate (RATES); a bucket refills at its rate. The buckets live in
 * storage, so a hibernated Home doesn't wake with them full.
 */
export async function allow(host: UsageHost, kind: keyof typeof RATES): Promise<boolean> {
  const now = Date.now();
  const { burst, perMinute } = RATES[kind];
  const buckets = (await host.homeCtx.storage.get<Partial<Record<keyof typeof RATES, { tokens: number; at: number }>>>("rateBuckets")) ?? {};
  const bucket = buckets[kind] ?? { tokens: burst, at: now };
  bucket.tokens = Math.min(burst, bucket.tokens + ((now - bucket.at) / 60_000) * perMinute);
  bucket.at = now;
  const allowed = bucket.tokens >= 1;
  if (allowed) bucket.tokens--;
  await host.homeCtx.storage.put("rateBuckets", { ...buckets, [kind]: bucket });
  return allowed;
}
