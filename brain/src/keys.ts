import OpenAI from "openai";
import { ComposioError } from "./apps.ts";
import { type Leave, ModelLine, RANK, type Rank, type Turn } from "./line.ts";
import { type CacheCall, cacheDiagnosis, cacheOptions, GUIDE_AB_MODEL, markGuide } from "./prompt-cache.ts";

/** The fields jarvis-keys accepts on /v1/responses; anything else the SDK adds is dropped. */
const ALLOWED = new Set([
  "model", "input", "instructions", "reasoning", "max_output_tokens", "text", "store",
  "metadata", "truncation", "prompt_cache_key", "prompt_cache_options", "safety_identifier",
  "tools", "tool_choice", "parallel_tool_calls", "include", "max_tool_calls", "service_tier",
]);

/**
 * jarvis-keys caps output at 4000 tokens and that cap counts reasoning, so
 * Sol runs at low effort with the whole cap; screenshots stay small (the node
 * sends at most 1280 px) so one call stays near the Worker's 5¢ hold.
 */
export const MAX_OUTPUT_TOKENS = 4000;

/**
 * The Agents SDK replays a GPT-6.2 computer call with both `action` and
 * `actions`, which the API refuses; keep the batch when there is one.
 */
function oneComputerAction(item: unknown): unknown {
  const call = item as { type?: string; action?: unknown; actions?: unknown[] } | null;
  if (call?.type !== "computer_call" || call.action === undefined || call.actions === undefined) return item;
  const { action, actions, ...rest } = call;
  return Array.isArray(actions) && actions.length > 0 ? { ...rest, actions } : { ...rest, action };
}

/** The Agents SDK writes only `system` messages; GPT-6.2 reads app guidance as `developer`, which is what its prompt cache keys on. */
function developer(item: unknown): unknown {
  const message = item as { role?: string } | null;
  return message?.role === "system" ? { ...message, role: "developer" } : item;
}

export interface KeysEnv {
  KEYS?: Fetcher;
  KEYS_URL: string;
  /** The brain's own install token, billed for nodes that connect without one (the owner's Mac before its update). */
  KEYS_TOKEN: string;
  /**
   * The processing tier, such as "ultrafast", for every call the owner is
   * waiting on in his home (typed or spoken, in the newest run that isn't a
   * handoff), uncapped. Paid homes get theirs from their day's speed
   * allowance (src/plans.ts), only while this is set. Handoffs, older runs
   * and other homes stay on Standard.
   */
  SERVICE_TIER?: string;
}

export const HOME_PAUSED = "x-remy-home-paused";

/** Sends a request to jarvis-keys, through the service binding when there is one. */
export const keysFetch = (env: KeysEnv) => (request: Request) => (env.KEYS ? env.KEYS.fetch(request) : fetch(request));

/** What Remy says when jarvis-keys refused a call for a limit, a burst of requests or a revoked install; undefined for any other failure. */
export function limitReply(error: unknown): string | undefined {
  switch ((error as { code?: unknown } | null)?.code) {
    case "hosted_paused": return "Hosted AI is paused. You can resume it in Settings under Plan and usage.";
    case "daily_limit": return "You've reached today's limit. It resets at midnight UTC.";
    case "monthly_limit": return "I've paused tasks until your plan renews. You can upgrade in Settings to keep going.";
    case "owner_monthly_limit": return "Remy has reached the spending limit you set for this month. It resets on the 1st.";
    case "service_daily_limit": return "Remy's service has reached its limit for today, so I can't do that right now.";
    case "revoked": return "This Mac's access to Remy has been turned off.";
    case "rate_limited": return "Too many requests at once. Try again in a moment.";
    case "beta_daily_limit": return "You've reached Remy's daily limit. It resets at midnight UTC.";
    case "beta_service_limit": return "Remy's daily limit for the beta has been reached. It resets at midnight UTC.";
    case "plan_monthly_limit": return "I've paused Remy until your plan renews. You can add more this month in Settings.";
    case "plan_big_job": return "That's a bigger job, and those are paused until your plan renews. You can add more this month in Settings.";
    case "trial_ended": return "Your trial has ended. Choose a plan in Settings to keep going.";
    case "billing_plan_required": return "Choose a plan in Settings to use Remy's voice and AI.";
    case "billing_plan_ended": return "Your plan ended. Choose a plan to keep using Remy's voice and AI.";
    case "billing_status_unavailable": return "Remy couldn't check your plan. Try again in a moment.";
    default: return undefined;
  }
}

/** A model call that may work if asked again: a timeout, a 5xx or a dropped connection. A refusal with a limit code never is. */
export function transient(error: unknown): boolean {
  if (limitReply(error)) return false;
  const status = (error as { status?: unknown } | null | undefined)?.status;
  if (typeof status === "number") return status >= 500 || status === 408;
  return error instanceof Error && /timed? ?out|timeout|connection|network|fetch failed|socket|ECONNRESET/i.test(`${error.name} ${error.message}`);
}

/** The one sentence a failed run ends on: what failed and what to do, never the error's own text. */
export function failedReply(error: unknown, acted: boolean): string {
  if (acted) return "I stopped partway because of an error, so ask me to finish and I'll check what's already done first.";
  if (error instanceof ComposioError && error.refusedRemy) return "The service that links me to your apps turned me away. That's a problem on my side, not with your account, so there's nothing to reconnect. Try again later.";
  if (error instanceof ComposioError && (error.status === 401 || error.status === 403)) return "One of your apps signed Remy out, so reconnect it at the top of Home and ask again.";
  if (error instanceof ComposioError && transient(error)) return "Your connected apps didn't answer, so try again in a minute.";
  if (transient(error)) return "My AI model didn't answer, so try again in a moment.";
  if (error instanceof Error && error.name === "MaxTurnsExceededError") return "That took more steps than I take in one go, so I stopped. Say \"keep going\" and I'll carry on from where I got to.";
  return "An error on my side stopped that, so try again or send feedback from Settings.";
}

/** Standard prices in cents per million tokens, as jarvis-keys bills them (CredentialService/src/config.ts); a model not listed is priced as Sol. */
const PRICES: Record<string, { input: number; cachedInput: number; output: number }> = {
  "gpt-6.1-terra": { input: 100, cachedInput: 5, output: 500 },
  "gpt-6.2-sol": { input: 200, cachedInput: 10, output: 1000 },
  "gpt-6-luna": { input: 10, cachedInput: 1, output: 50 },
};
/** What a processing tier multiplies Standard prices by; Ultrafast doubles again from 2027-03-01 (Pacific). */
const TIER_MULTIPLIERS: Record<string, number> = { default: 1, auto: 1, fast: 2, priority: 2, ultrafast: 3 };
const ULTRAFAST_RISE = { at: Date.parse("2027-03-01T08:00:00Z"), multiplier: 6 };
/** What `tier` multiplies Standard prices by at `now`. */
export const tierMultiplier = (tier: string | undefined, now = Date.now()) =>
  tier === "ultrafast" && now >= ULTRAFAST_RISE.at ? ULTRAFAST_RISE.multiplier : TIER_MULTIPLIERS[tier ?? "default"] ?? 1;
/** OpenAI's fee per web search a call runs. */
const WEB_SEARCH_CENTS = 1;

/** What writing input to the prompt cache costs, as a multiple of uncached input: 30-minute writes, and 12-hour ones. */
const CACHE_WRITE = { ttl30m: 1.25, ttl12h: 2.5 };

/** What one Responses reply cost, in cents: cached reads, cache writes, the tier it ran on and its web searches. */
export function replyCents(model: string, reply: unknown, now = Date.now()): number {
  const { usage, service_tier: tier, output } = (reply ?? {}) as {
    usage?: {
      input_tokens?: number; output_tokens?: number;
      input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number; cache_write_tokens_details?: { ttl_12h_tokens?: number } };
    }; service_tier?: string; output?: { type?: string }[];
  };
  const count = (value: unknown) => (typeof value === "number" && value > 0 ? value : 0);
  const input = count(usage?.input_tokens);
  const cached = Math.min(count(usage?.input_tokens_details?.cached_tokens), input);
  const written = Math.min(count(usage?.input_tokens_details?.cache_write_tokens), input - cached);
  const written12h = Math.min(count(usage?.input_tokens_details?.cache_write_tokens_details?.ttl_12h_tokens), written);
  const writes = (written - written12h) * CACHE_WRITE.ttl30m + written12h * CACHE_WRITE.ttl12h;
  const price = PRICES[model] ?? PRICES["gpt-6.2-sol"];
  const multiplier = tierMultiplier(tier, now);
  const searches = Array.isArray(output) ? output.filter((item) => item?.type === "web_search_call").length : 0;
  return multiplier * ((input - cached - written + writes) * price.input + cached * price.cachedInput + count(usage?.output_tokens) * price.output) / 1e6 + searches * WEB_SEARCH_CENTS;
}

/** A budget's answer for one call: its refusal code, or the hold it took and how the call runs. */
export type Admitted = { refused: string } | { held: number; heldAt?: number; model?: string; tier?: string };

/**
 * A home's allowance: asked once before each model call, which it refuses (a refusal code) or lets through with a
 * hold taken, the `model` to run on in place of the asked one (the soft landing) and its processing `tier` in place
 * of the client's own; then charged, once per call that was let through, with what it cost (0 when it failed), the
 * hold it took and what its faster tier added over Standard. `steps`, when there is one, hears how many steps each
 * reply asks for and whether the call ran on the light model: a refusal ends the request there.
 */
export interface Budget {
  /** Whether and how the call may run, holding `hold` cents (holdCents, at Standard prices) of the home's day when it may. */
  check(hold: number): Promise<Admitted>;
  charge(cents: number, hold: number, checkedAt: number, premium: number): void | Promise<void>;
  steps?(steps: number, light: boolean): string | undefined;
}

/** Reply items that ask the brain to run a step, one each. */
const STEPS = new Set(["function_call", "computer_call"]);

/** The least a model call holds, about jarvis-keys' own hold. */
export const HOLD_FLOOR_CENTS = 5;
/** Tokens an image in the input is held at: the node's screenshots are at most 1280 px. */
const IMAGE_TOKENS = 1600;

/**
 * The most a call can cost, held against its home's day while it runs: its input as if none were cached (text at
 * about 4 characters a token, each image at IMAGE_TOKENS), its whole output allowance and a web search, at its
 * tier's price, and never less than HOLD_FLOOR_CENTS. Its reply settles it to what it cost.
 */
export function holdCents(body: Record<string, unknown>, now = Date.now()): number {
  const price = PRICES[String(body.model ?? "")] ?? PRICES["gpt-6.2-sol"];
  const multiplier = tierMultiplier(String(body.service_tier ?? "default"), now);
  let images = 0;
  const text = JSON.stringify([body.instructions, body.input, body.tools]).replace(/data:image\/[^"]+/g, () => (images++, ""));
  const input = Math.ceil(text.length / 4) + images * IMAGE_TOKENS;
  const output = Number(body.max_output_tokens) || MAX_OUTPUT_TOKENS;
  const searches = JSON.stringify(body.tools ?? []).includes("web_search") ? WEB_SEARCH_CENTS : 0;
  return Math.max(HOLD_FLOOR_CENTS, (multiplier * (input * price.input + output * price.output)) / 1e6 + searches);
}

/** Seconds until a refusal's limit resets: the start of the next UTC month for a plan's budget, else midnight UTC. */
function retryAfter(code: string, now: number): number {
  const date = new Date(now);
  const reset = code === "plan_monthly_limit" || code === "plan_big_job"
    ? Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1)
    : now - (now % 86_400_000) + 86_400_000;
  return Math.ceil((reset - now) / 1000);
}

export const refusal = (code: string) => Response.json({ error: { code, message: limitReply({ code }) } },
  code === "billing_status_unavailable" ? { status: 503 } :
    ["hosted_paused", "trial_ended", "billing_plan_required", "billing_plan_ended"].includes(code) ? { status: 403 } :
    { status: 429, headers: { "retry-after": String(retryAfter(code, Date.now())) } });

/** One model call's tokens, from the reply's `usage`: cached and cache_write are parts of input. */
export interface CallTokens { input: number; cached: number; cache_write: number; output: number }

export function callTokens(reply: unknown): CallTokens {
  const usage = (reply as { usage?: { input_tokens?: unknown; output_tokens?: unknown; input_tokens_details?: { cached_tokens?: unknown; cache_write_tokens?: unknown } } } | null)?.usage;
  const count = (value: unknown) => (typeof value === "number" && value > 0 ? value : 0);
  const input = count(usage?.input_tokens);
  return {
    input, cached: Math.min(count(usage?.input_tokens_details?.cached_tokens), input),
    cache_write: Math.min(count(usage?.input_tokens_details?.cache_write_tokens), input), output: count(usage?.output_tokens),
  };
}

/** A request's model calls: how many, their total time, how many ran on the faster tier, each answered call's tokens and time, when the first one answered, and how many of each kind (agent, judge…). */
export interface ModelStats { calls: number; ms: number; tiered: number; usage: (CallTokens & { ms: number; tier?: string })[]; first?: number; families?: Record<string, number> }

const cacheModel = /^gpt-(?:5\.6|6)(?:[.-]|$)/;
const modelLabel = (value: unknown) => typeof value === "string" && /^gpt-[\w.-]{1,60}$/.test(value) ? value : undefined;
const tiers = new Set(["default", "auto", "standard", "fast", "priority", "ultrafast", "flex", "scale"]);
const tierLabel = (value: unknown) => typeof value === "string" && tiers.has(value) ? value : undefined;

/** A call from when it is asked for until it is answered, however often it goes back in line. `outstanding`: sent for a run that counts its usage (`settled`), and not known to be over. */
interface Queued {
  turn: Turn;
  dispatched: boolean;
  outstanding: boolean;
  ordinal: number;
  waiting?: boolean;
  resume?: ReturnType<typeof setTimeout>;
}

/** False once this jarvis-keys refused to stream, until the Brain restarts: an older one takes whole answers only. */
let streams = true;

/** When a call that jarvis-keys had no room for is sent again, for the limits that pass by themselves. It didn't run, so sending it again is always safe. */
const FULL: Record<string, (retryAfter: number) => number> = {
  too_many_in_flight: () => 400,
  service_busy: (retryAfter) => retryAfter * 1000,
  rate_limited: (retryAfter) => retryAfter * 1000,
};
/** How long a call may take once it is sent, unless its client says. Waiting for a place doesn't count. */
const CALL_MS = 10 * 60_000;
/** A call that waits longer than this for a place says so. */
const WAIT_SAID_MS = 1_000;
/** The SDK's own limit would count the wait too, so it is set to the longest a timer takes. */
const NO_LIMIT_MS = 2 ** 31 - 1;

/** Waits, or stops as soon as `signal` does. */
const pause = (ms: number, signal?: AbortSignal | null) => new Promise<void>((resolve, reject) => {
  const stop = () => { clearTimeout(timer); reject(signal!.reason); };
  const timer = setTimeout(() => { signal?.removeEventListener("abort", stop); resolve(); }, ms);
  if (signal?.aborted) stop();
  else signal?.addEventListener("abort", stop, { once: true });
});

/** Reads a streamed answer to its end, telling `words` the whole message so far each time it grows, and returns it as if it had come whole. */
async function whole(reply: Response, words: (text: string) => void): Promise<Response> {
  const reader = reply.body!.pipeThrough(new TextDecoderStream()).getReader();
  let left = "", said = "";
  for (;;) {
    const { done, value } = await reader.read();
    left += value ?? "";
    const events = left.split(/\r?\n\r?\n/);
    left = done ? "" : events.pop()!;
    const before = said;
    for (const event of events) {
      const data = event.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("");
      if (!data || data === "[DONE]") continue;
      const { type, delta, item, response } = JSON.parse(data) as { type: string; delta?: string; item?: { type?: string }; response?: unknown };
      if (type === "response.output_text.delta") said += delta ?? "";
      else if (type === "response.output_item.added" && item?.type === "message") said = "";
      else if (/^response\.(completed|incomplete|failed)$/.test(type)) {
        if (said !== before) words(said);
        void reader.cancel().catch(() => {});
        return Response.json(response, { headers: reply.headers.has("x-request-id") ? { "x-request-id": reply.headers.get("x-request-id")! } : {} });
      }
    }
    if (said !== before) words(said);
    if (done) throw new TypeError("The answer was cut off.");
  }
}

interface ClientOptions {
  paused?: () => boolean | Promise<boolean>;
  send?: ReturnType<typeof keysFetch>;
  line?: ModelLine;
  rank?: Rank | (() => Rank);
  ms?: number;
  waiting?: (on: boolean) => void;
  queued?: (on: boolean) => void;
  retry?: boolean;
  family?: string;
  dispatch?: (again: boolean) => void;
  settled?: () => void;
  words?: (text: string) => void;
  work?: string;
  month?: (percent: number, limit: number) => void;
}

interface Client {
  send: ReturnType<typeof keysFetch>;
  line: ModelLine;
  work: string;
  cacheCalls: number;
  stats?: ModelStats;
  tier?: string;
  budget?: Budget;
  cache?: CacheCall;
  options?: ClientOptions;
}

/**
 * An OpenAI client whose every call goes through jarvis-keys, billed to `install` (a Mac's install token) or the
 * brain's own. Its calls run on `tier` (or the model and tier the budget picks), unless a call asks for another tier.
 * `words` hears each answer's text as it is written; the call itself still returns the whole answer.
 *
 * A call jarvis-keys has no room for waits in `line`, in the order of its `rank`, for as long as it takes or until it is
 * stopped. `dispatch` is called just before each time the call is sent, `again` after the first, and throwing keeps it
 * from being sent. `queued` hears each time it goes in line and leaves it, `waiting` only when that takes long enough to
 * tell him, and `ms` limits the call itself, not the wait. A waiting call holds none of the budget: each time its turn
 * comes the budget is asked again, and says what the call runs on.
 *
 * `work` names what the calls are for, or each client is work of its own. jarvis-keys lets work that began under the
 * owner's monthly cap finish past it. `month` hears what that cap is, in cents, and how much of it is used, in percent.
 */
export function keysClient(env: KeysEnv, install: string = env.KEYS_TOKEN, stats?: ModelStats, tier?: string, budget?: Budget, cache?: CacheCall, options?: ClientOptions): OpenAI {
  const client: Client = {
    send: options?.send ?? keysFetch(env), line: options?.line ?? new ModelLine(), work: options?.work ?? crypto.randomUUID(),
    cacheCalls: 0, stats, tier, budget, cache, options,
  };
  const shaped: typeof fetch = async (input, init) => {
    const paused = options?.paused?.();
    if (paused === true || (paused && await paused)) return refusal("hosted_paused");
    const queued: Queued = { turn: client.line.turn(options?.rank ?? RANK.asked), dispatched: false, outstanding: false, ordinal: 0 };
    try {
      for (;;) {
        const reply = await sendOnce(client, queued, input, init);
        if (reply) return reply;
      }
    } finally {
      thinking(queued, options);
    }
  };
  return new OpenAI({ apiKey: install, baseURL: `${env.KEYS_URL}/v1`, fetch: shaped, maxRetries: 0, timeout: NO_LIMIT_MS });
}

function shapeRequest(body: RequestInit["body"]) {
  if (typeof body !== "string") return { body, model: "", hold: HOLD_FLOOR_CENTS };
  const parsed = JSON.parse(body) as Record<string, unknown>;
  const model = String(parsed.model ?? "");
  for (const key of Object.keys(parsed)) if (!ALLOWED.has(key)) delete parsed[key];
  parsed.store = false;
  if (Array.isArray(parsed.input)) parsed.input = parsed.input.map(oneComputerAction).map(developer);
  const asked = parsed.service_tier;
  delete parsed.service_tier;
  parsed.max_output_tokens = Math.min(Number(parsed.max_output_tokens) || MAX_OUTPUT_TOKENS, MAX_OUTPUT_TOKENS);
  return { body, model, parsed, asked, hold: holdCents(parsed) };
}

function thinking(queued: Queued, options?: ClientOptions): void {
  clearTimeout(queued.resume);
  if (!queued.waiting) return;
  queued.waiting = false;
  options?.waiting?.(false);
}

async function enter({ line, options }: Client, queued: Queued, init: Parameters<typeof fetch>[1]): Promise<Leave> {
  const { turn } = queued;
  clearTimeout(queued.resume);
  options?.queued?.(true);
  const timer = queued.waiting || !options?.waiting ? undefined : setTimeout(() => {
    queued.waiting = true;
    options.waiting?.(true);
  }, Math.max(0, turn.since + WAIT_SAID_MS - Date.now()));
  try {
    return await line.enter(turn, init?.signal);
  } finally {
    clearTimeout(timer);
    if (queued.waiting && queued.dispatched) queued.resume = setTimeout(() => thinking(queued, options), WAIT_SAID_MS);
    else thinking(queued, options);
    options?.queued?.(false);
  }
}

function startCall(client: Client, queued: Queued, request: ReturnType<typeof shapeRequest>, admitted: Exclude<Admitted, { refused: string }> | undefined) {
  const { stats, tier, cache, options } = client;
  const { parsed, asked } = request;
  let { body, model } = request;
  const light = admitted?.model;
  let trial: CacheCall["arm"];
  if (parsed) {
    if (light) model = String(parsed.model = light);
    const chosen = light ? undefined : admitted ? admitted.tier : tier;
    if (chosen && (asked === undefined || asked === chosen)) {
      parsed.service_tier = chosen;
      if (stats && !queued.dispatched) stats.tiered++;
    } else parsed.service_tier = "default";
    if (cache?.arm && cache.family === "agent" && model === GUIDE_AB_MODEL && markGuide(parsed, cache.arm)) trial = cache.arm;
  }
  const observed = cache && parsed && cacheModel.test(model) ? cache : undefined;
  if (observed) queued.ordinal ||= ++client.cacheCalls;
  const before = Date.now();
  const baseline = observed?.prior(before);
  if (parsed) {
    if (options?.words && streams) parsed.stream = true;
    if (baseline) parsed.prompt_cache_options = { ...cacheOptions(parsed), comparison_response_id: baseline.id };
    body = JSON.stringify(parsed);
  }
  const started = Date.now();
  if (stats && !queued.dispatched) {
    stats.calls++;
    if (options?.family) (stats.families ??= {})[options.family] = (stats.families[options.family] ?? 0) + 1;
  }
  return { body, model, light, trial, observed, before, baseline, started };
}

/** Sends the call when its turn comes. No reply means it goes back in line. */
async function sendOnce(client: Client, queued: Queued, input: Parameters<typeof fetch>[0], init: Parameters<typeof fetch>[1]): Promise<Response | undefined> {
  const { options, budget, send, line, work, stats } = client;
  const shaped = shapeRequest(init?.body);
  const { parsed } = shaped;
  /** The call is over without running: what a run waits to hear, once it was told the call was sent. */
  const over = () => { if (queued.dispatched && !queued.outstanding) options?.settled?.(); };
  const leave = await enter(client, queued, init).catch((error) => { over(); throw error; });
  const checkedAt = Date.now();
  const admitted = await Promise.resolve(budget?.check(shaped.hold)).catch((error) => { leave(0); over(); throw error; });
  if (admitted && "refused" in admitted) {
    leave(0);
    over();
    return refusal(admitted.refused);
  }
  const hold = admitted ? admitted.held : shaped.hold;
  const heldAt = admitted?.heldAt ?? checkedAt;
  const startedCall = startCall(client, queued, shaped, admitted);
  const { model, light, trial, observed, before, started } = startedCall;
  let { body, baseline } = startedCall;
  let comparisonRejected = false;
  let cost = 0;
  let premium = 0;
  let again = false;
  let sent = false;
  const call = new AbortController();
  const stop = () => call.abort(init!.signal!.reason);
  init?.signal?.addEventListener("abort", stop, { once: true });
  let late: ReturnType<typeof setTimeout> | undefined;
  try {
    for (let attempt = 0; ;) {
      const paused = options?.paused?.();
      if (paused === true || (paused && await paused)) {
        if (!sent) leave(0);
        return refusal("hosted_paused");
      }
      init?.signal?.throwIfAborted();
      clearTimeout(late);
      late = setTimeout(() => call.abort(new DOMException("The model call timed out.", "TimeoutError")), options?.ms ?? CALL_MS);
      const request = new Request(input as RequestInfo, { ...init, body, signal: call.signal });
      request.headers.set("X-Remy-Work", work);
      options?.dispatch?.(queued.dispatched);
      queued.dispatched = true;
      queued.outstanding = !!options?.settled;
      let reply = await send(request);
      if (options?.send && reply.status === 403 && reply.headers.get(HOME_PAUSED) === "1") {
        if (!sent) leave(0);
        return reply;
      }
      sent = true;
      if (reply.ok) {
        thinking(queued, options);
        line.learn(reply.headers);
      }
      const month = Number(reply.headers.get("x-remy-month-percent"));
      if (month) options?.month?.(month, Number(reply.headers.get("x-remy-month-limit")));
      if (parsed?.stream && reply.status === 400) {
        const refused = await reply.clone().json().catch(() => null) as { error?: { code?: string } } | null;
        if (refused?.error?.code === "field_not_allowed") {
          streams = false;
          delete parsed.stream;
          body = JSON.stringify(parsed);
          await reply.body?.cancel();
          continue;
        }
      }
      if (options?.words && reply.ok && reply.headers.get("content-type")?.startsWith("text/event-stream")) reply = await whole(reply, options.words);
      if (baseline && parsed && reply.status === 400) {
        const refused = await reply.clone().json().catch(() => null) as { error?: { code?: string } } | null;
        if (refused?.error?.code === "comparison_not_owned") {
          observed?.forget(baseline);
          baseline = undefined;
          comparisonRejected = true;
          const { comparison_response_id: _stale, ...options } = cacheOptions(parsed);
          if (Object.keys(options).length) parsed.prompt_cache_options = options;
          else delete parsed.prompt_cache_options;
          body = JSON.stringify(parsed);
          await reply.body?.cancel();
          continue;
        }
      }
      const wait = Number(reply.headers.get("retry-after")) || 2;
      const refused = reply.status === 429 || reply.status === 503
        ? (await reply.clone().json().catch(() => null) as { error?: { code?: string } } | null)?.error?.code : undefined;
      if (refused && Object.hasOwn(FULL, refused)) {
        queued.outstanding = false;
        again = true;
        await reply.body?.cancel();
        line.learn(reply.headers, true);
        leave(FULL[refused](wait));
        return undefined;
      }
      if (options?.retry === false || attempt >= 2 || (reply.status !== 429 && reply.status !== 503) || wait > 10) {
        const ms = Date.now() - started;
        if (stats) {
          stats.ms += ms;
          stats.first ??= Date.now();
        }
        const json = reply.ok && (budget || stats || observed) ? (await reply.clone().json().catch(() => null)) as {
          id?: unknown; status?: unknown; model?: unknown; service_tier?: string; prompt_cache_diagnostics?: unknown; output?: { type?: string }[];
        } | null : null;
        if (budget && reply.ok) {
          cost = replyCents(model, json);
          premium = json?.service_tier && json.service_tier !== "default" ? cost - replyCents(model, { ...json, service_tier: "default" }) : 0;
        }
        if (queued.outstanding) {
          const usage = (json as { usage?: { input_tokens?: number; output_tokens?: number } } | null)?.usage;
          if ((reply.status >= 400 && reply.status < 500 && reply.status !== 408)
              || (Number.isFinite(usage?.input_tokens) && Number.isFinite(usage?.output_tokens))) queued.outstanding = false;
        }
        if (stats && json) stats.usage.push({ ...callTokens(json), ms, ...(json.service_tier && json.service_tier !== "default" ? { tier: json.service_tier } : {}) });
        if (observed && json) {
          observed.remember(json, Date.now());
          console.log(JSON.stringify({
            event: "prompt_cache_call", family: observed.family, ordinal: queued.ordinal, trial, requested_model: modelLabel(model), served_model: modelLabel(json.model),
            requested_tier: tierLabel(parsed?.service_tier) ?? "default", served_tier: tierLabel(json.service_tier), ms,
            ...callTokens(json), cents: replyCents(model, json),
            ...(baseline ? { comparison_age_ms: Math.max(0, before - baseline.at) } : {}),
            ...(comparisonRejected ? { diagnosis: "comparison_not_owned" } : cacheDiagnosis(json.prompt_cache_diagnostics)),
          }));
        }
        const steps = Array.isArray(json?.output) ? json.output.filter((item) => STEPS.has(item?.type ?? "")).length : 0;
        const stopped = budget?.steps && steps ? budget.steps(steps, Boolean(light)) : undefined;
        if (!stopped) return reply;
        await reply.body?.cancel();
        return refusal(stopped);
      }
      clearTimeout(late);
      await pause(wait * 1000, init?.signal);
      attempt++;
    }
  } finally {
    clearTimeout(late);
    init?.signal?.removeEventListener("abort", stop);
    leave();
    if (again || !queued.outstanding) {
      const charged = budget?.charge(cost, hold, heldAt, premium);
      if (options?.settled && !again) {
        await charged;
        options.settled();
      }
    }
  }
}
