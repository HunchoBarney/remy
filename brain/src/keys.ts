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

export interface KeysEnv {
  KEYS?: Fetcher;
  KEYS_URL: string;
  /** The brain's own install token, billed for nodes that connect without one (the owner's Mac before its update). */
  KEYS_TOKEN: string;
  /**
   * The processing tier, such as "ultrafast", for the first call of a spoken
   * request, where the person is waiting, in the homes whose plan allows it
   * (src/plans.ts). Every other call runs on Standard.
   */
  SERVICE_TIER?: string;
}

/** Sends a request to jarvis-keys, through the service binding when there is one. */
export const keysFetch = (env: KeysEnv) => (request: Request) => (env.KEYS ? env.KEYS.fetch(request) : fetch(request));

/** What Remy says when jarvis-keys refused a call for a limit, a burst of requests or a revoked install; undefined for any other failure. */
export function limitReply(error: unknown): string | undefined {
  switch ((error as { code?: unknown } | null)?.code) {
    case "daily_limit": return "I've reached today's usage limit for this Mac, so I can't do that until it resets.";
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
  check(): Promise<string | undefined>;
  charge(cents: number): void;
  step?(steps: number): Promise<string | undefined>;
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

/** A request's model calls: how many, their total time, and how many ran on the faster tier. */
export interface ModelStats { calls: number; ms: number; tiered: number }

/**
 * An OpenAI client whose every call goes through jarvis-keys, billed to `install` (a Mac's install token) or the
 * brain's own. `tier` runs the client's first call only, unless that call asks for another tier.
 */
export function keysClient(env: KeysEnv, install: string = env.KEYS_TOKEN, stats?: ModelStats, tier?: string, budget?: Budget): OpenAI {
  const send = keysFetch(env);
  let first = true;
  const shaped: typeof fetch = async (input, init) => {
    const refused = await budget?.check();
    if (refused) return refusal(refused);
    let body = init?.body;
    let model = "";
    if (typeof body === "string") {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      model = String(parsed.model ?? "");
      for (const key of Object.keys(parsed)) if (!ALLOWED.has(key)) delete parsed[key];
      parsed.store = false;
      if (Array.isArray(parsed.input)) parsed.input = parsed.input.map(oneComputerAction);
      const asked = parsed.service_tier;
      delete parsed.service_tier;
      if (tier && first && (asked === undefined || asked === tier)) parsed.service_tier = tier;
      first = false;
      if (stats && parsed.service_tier) stats.tiered++;
      parsed.max_output_tokens = Math.min(Number(parsed.max_output_tokens) || MAX_OUTPUT_TOKENS, MAX_OUTPUT_TOKENS);
      body = JSON.stringify(parsed);
    }
    const started = Date.now();
    if (stats) stats.calls++;
    let cost = 0;
    try {
      for (let attempt = 0; ; attempt++) {
        const reply = await send(new Request(input as RequestInfo, { ...init, body }));
        const wait = Number(reply.headers.get("retry-after")) || 2;
        if (attempt >= 2 || (reply.status !== 429 && reply.status !== 503) || wait > 10) {
          if (stats) stats.ms += Date.now() - started;
          if (!budget || !reply.ok) return reply;
          const json = await reply.clone().json().catch(() => null) as { output?: { type?: string }[] } | null;
          cost = replyCents(model, json);
          const steps = Array.isArray(json?.output) ? json.output.filter((item) => STEPS.has(item?.type ?? "")).length : 0;
          const stopped = budget.step && steps ? await budget.step(steps) : undefined;
          if (!stopped) return reply;
          await reply.body?.cancel();
          return refusal(stopped);
        }
        await new Promise((resolve) => setTimeout(resolve, wait * 1000));
      }
    } finally {
      budget?.charge(cost);
    }
  };
  return new OpenAI({ apiKey: install, baseURL: `${env.KEYS_URL}/v1`, fetch: shaped, maxRetries: 0 });
}
