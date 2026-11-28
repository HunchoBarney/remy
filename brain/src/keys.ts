import OpenAI from "openai";

/** The fields jarvis-keys accepts on /v1/responses; anything else the SDK adds is dropped. */
const ALLOWED = new Set([
  "model", "input", "instructions", "reasoning", "max_output_tokens", "text", "store",
  "metadata", "truncation", "prompt_cache_key", "safety_identifier",
  "tools", "tool_choice", "parallel_tool_calls", "include", "service_tier",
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
   * The processing tier, such as "ultrafast", for every call of a spoken
   * request the person is waiting on, in the homes whose plan allows it
   * (src/plans.ts). Typed requests and background agent runs stay on Standard.
   */
  SERVICE_TIER?: string;
}

/** Sends a request to jarvis-keys, through the service binding when there is one. */
export const keysFetch = (env: KeysEnv) => (request: Request) => (env.KEYS ? env.KEYS.fetch(request) : fetch(request));

/** What Remy says when jarvis-keys refused a call for a limit, a burst of requests or a revoked install; undefined for any other failure. */
export function limitReply(error: unknown): string | undefined {
  switch ((error as { code?: unknown } | null)?.code) {
    case "daily_limit": return "I've reached today's usage limit for this Mac, so I can't do that until it resets.";
    case "monthly_limit": return "I've reached this month's usage limit for this Mac, so I can't do that until next month.";
    case "service_daily_limit": return "Remy's service has reached its limit for today, so I can't do that right now.";
    case "revoked": return "This Mac's access to Remy has been turned off.";
    case "rate_limited": return "Too many requests at once. Try again in a moment.";
    case "beta_daily_limit": return "You've reached Remy's daily limit. It resets at midnight UTC.";
    case "beta_service_limit": return "Remy's daily limit for the beta has been reached. It resets at midnight UTC.";
    case "plan_daily_limit": return "You've used today's share of your plan. It resets at midnight UTC.";
    case "plan_monthly_limit": return "You've used all of this month's plan. You can upgrade for more, or it resets on the 1st.";
    case "plan_task_limit": return "You've used this month's tasks. I can still answer and do single things, or you can upgrade for more.";
    default: return undefined;
  }
}

/** Standard prices in cents per million tokens, as jarvis-keys bills them (CredentialService/src/config.ts); a model not listed is priced as Sol. */
const PRICES: Record<string, { input: number; cachedInput: number; output: number }> = {
  "gpt-6.1-terra": { input: 100, cachedInput: 5, output: 500 },
  "gpt-6.2-sol": { input: 200, cachedInput: 10, output: 1000 },
};
/** What a processing tier multiplies Standard prices by; Ultrafast doubles again from 2027-03-01 (Pacific). */
const TIER_MULTIPLIERS: Record<string, number> = { default: 1, auto: 1, fast: 2, priority: 2, ultrafast: 3 };
const ULTRAFAST_RISE = { at: Date.parse("2027-03-01T08:00:00Z"), multiplier: 6 };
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
  const multiplier = tier === "ultrafast" && now >= ULTRAFAST_RISE.at ? ULTRAFAST_RISE.multiplier : TIER_MULTIPLIERS[tier ?? "default"] ?? 1;
  const searches = Array.isArray(output) ? output.filter((item) => item?.type === "web_search_call").length : 0;
  return multiplier * ((input - cached - written + writes) * price.input + cached * price.cachedInput + count(usage?.output_tokens) * price.output) / 1e6 + searches * WEB_SEARCH_CENTS;
}

/**
 * A home's daily allowance: asked before each model call (a refusal code when it's used up, otherwise a hold is taken)
 * and charged, once per call that was let through, with what it cost: 0 when it failed. `step`, when there is one, is
 * asked when a reply wants to run `steps` more tool steps: a refusal ends the request there instead.
 */
export interface Budget {
  /** Whether the call may run, holding `hold` cents (holdCents) of the home's day when it may. */
  check(hold: number): Promise<string | undefined>;
  charge(cents: number, hold: number, checkedAt: number): void;
  step?(steps: number): Promise<string | undefined>;
}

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
  const tier = String(body.service_tier ?? "default");
  const multiplier = tier === "ultrafast" && now >= ULTRAFAST_RISE.at ? ULTRAFAST_RISE.multiplier : TIER_MULTIPLIERS[tier] ?? 1;
  let images = 0;
  const text = JSON.stringify([body.instructions, body.input, body.tools]).replace(/data:image\/[^"]+/g, () => (images++, ""));
  const input = Math.ceil(text.length / 4) + images * IMAGE_TOKENS;
  const output = Number(body.max_output_tokens) || MAX_OUTPUT_TOKENS;
  const searches = JSON.stringify(body.tools ?? []).includes("web_search") ? WEB_SEARCH_CENTS : 0;
  return Math.max(HOLD_FLOOR_CENTS, (multiplier * (input * price.input + output * price.output)) / 1e6 + searches);
}

/** Seconds until a refusal's limit resets: the start of the next UTC month for a plan's month or tasks, else midnight UTC. */
function retryAfter(code: string, now: number): number {
  const date = new Date(now);
  const reset = code === "plan_monthly_limit" || code === "plan_task_limit"
    ? Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1)
    : now - (now % 86_400_000) + 86_400_000;
  return Math.ceil((reset - now) / 1000);
}

const refusal = (code: string) => Response.json({ error: { code, message: limitReply({ code }) } },
  { status: 429, headers: { "retry-after": String(retryAfter(code, Date.now())) } });

/** Reply items that ask the brain to run another step, one each. */
const STEPS = new Set(["function_call", "computer_call"]);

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

/** A request's model calls: how many, their total time, how many ran on the faster tier, and each answered call's tokens and time. */
export interface ModelStats { calls: number; ms: number; tiered: number; usage: (CallTokens & { ms: number; tier?: string })[] }

/**
 * An OpenAI client whose every call goes through jarvis-keys, billed to `install` (a Mac's install token) or the
 * brain's own. Its calls run on `tier`, unless a call asks for another tier.
 */
export function keysClient(env: KeysEnv, install: string = env.KEYS_TOKEN, stats?: ModelStats, tier?: string, budget?: Budget): OpenAI {
  const send = keysFetch(env);
  const shaped: typeof fetch = async (input, init) => {
    let body = init?.body;
    let model = "";
    let hold = HOLD_FLOOR_CENTS;
    if (typeof body === "string") {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      model = String(parsed.model ?? "");
      for (const key of Object.keys(parsed)) if (!ALLOWED.has(key)) delete parsed[key];
      parsed.store = false;
      if (Array.isArray(parsed.input)) parsed.input = parsed.input.map(oneComputerAction).map(developer);
      const asked = parsed.service_tier;
      delete parsed.service_tier;
      if (tier && (asked === undefined || asked === tier)) parsed.service_tier = tier;
      if (stats && parsed.service_tier) stats.tiered++;
      parsed.max_output_tokens = Math.min(Number(parsed.max_output_tokens) || MAX_OUTPUT_TOKENS, MAX_OUTPUT_TOKENS);
      hold = holdCents(parsed);
      body = JSON.stringify(parsed);
    }
    const checkedAt = Date.now();
    const refused = await budget?.check(hold);
    if (refused) return refusal(refused);
    const started = Date.now();
    if (stats) stats.calls++;
    let cost = 0;
    try {
      for (let attempt = 0; ; attempt++) {
        const reply = await send(new Request(input as RequestInfo, { ...init, body }));
        const wait = Number(reply.headers.get("retry-after")) || 2;
        if (attempt >= 2 || (reply.status !== 429 && reply.status !== 503) || wait > 10) {
          const ms = Date.now() - started;
          if (stats) stats.ms += ms;
          const json = reply.ok && (budget || stats) ? (await reply.clone().json().catch(() => null)) as { service_tier?: string; output?: { type?: string }[] } | null : null;
          if (budget && reply.ok) cost = replyCents(model, json);
          if (stats && json) stats.usage.push({ ...callTokens(json), ms, ...(json.service_tier && json.service_tier !== "default" ? { tier: json.service_tier } : {}) });
          if (!budget || !reply.ok) return reply;
          const steps = Array.isArray(json?.output) ? json.output.filter((item) => STEPS.has(item?.type ?? "")).length : 0;
          const stopped = budget.step && steps ? await budget.step(steps) : undefined;
          if (!stopped) return reply;
          await reply.body?.cancel();
          return refusal(stopped);
        }
        await new Promise((resolve) => setTimeout(resolve, wait * 1000));
      }
    } finally {
      budget?.charge(cost, hold, checkedAt);
    }
  };
  return new OpenAI({ apiKey: install, baseURL: `${env.KEYS_URL}/v1`, fetch: shaped, maxRetries: 0 });
}
