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
   * The processing tier, such as "ultrafast", for the calls in the middle of
   * a task: those that carry a tool's output (a screenshot, a window's
   * outline, an action's result), in the owner's home. A request's first call,
   * and every call in other homes, runs on Standard.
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
    default: return undefined;
  }
}

/** A request's model calls: how many, their total time, and how many ran on the faster tier. */
export interface ModelStats { calls: number; ms: number; tiered: number }

const TOOL_OUTPUTS = new Set(["computer_call_output", "function_call_output"]);

/** An OpenAI client whose every call goes through jarvis-keys, billed to `install` (a Mac's install token) or the brain's own. */
export function keysClient(env: KeysEnv, install: string = env.KEYS_TOKEN, stats?: ModelStats, tier?: string): OpenAI {
  const send = keysFetch(env);
  const shaped: typeof fetch = async (input, init) => {
    let body = init?.body;
    if (typeof body === "string") {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      for (const key of Object.keys(parsed)) if (!ALLOWED.has(key)) delete parsed[key];
      parsed.store = false;
      if (Array.isArray(parsed.input)) parsed.input = parsed.input.map(oneComputerAction);
      const asked = parsed.service_tier;
      delete parsed.service_tier;
      const last = Array.isArray(parsed.input) ? (parsed.input.at(-1) as { type?: string } | undefined) : undefined;
      if (tier && (asked === tier || TOOL_OUTPUTS.has(last?.type ?? ""))) parsed.service_tier = tier;
      if (stats && parsed.service_tier) stats.tiered++;
      parsed.max_output_tokens = Math.min(Number(parsed.max_output_tokens) || MAX_OUTPUT_TOKENS, MAX_OUTPUT_TOKENS);
      body = JSON.stringify(parsed);
    }
    const started = Date.now();
    if (stats) stats.calls++;
    for (let attempt = 0; ; attempt++) {
      const reply = await send(new Request(input as RequestInfo, { ...init, body }));
      const wait = Number(reply.headers.get("retry-after")) || 2;
      if (attempt >= 2 || (reply.status !== 429 && reply.status !== 503) || wait > 10) {
        if (stats) stats.ms += Date.now() - started;
        return reply;
      }
      await new Promise((resolve) => setTimeout(resolve, wait * 1000));
    }
  };
  return new OpenAI({ apiKey: install, baseURL: `${env.KEYS_URL}/v1`, fetch: shaped, maxRetries: 0 });
}
