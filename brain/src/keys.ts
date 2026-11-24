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
  KEYS_TOKEN: string;
  /**
   * The processing tier, such as "ultrafast", for calls that carry a fresh
   * screenshot or computer-tool output: there it's measurably faster. Every
   * other call runs on Standard, where it isn't.
   */
  SERVICE_TIER?: string;
}

/** An OpenAI client whose every call goes through jarvis-keys with this home's install token. */
export function keysClient(env: KeysEnv): OpenAI {
  const send = (request: Request) => (env.KEYS ? env.KEYS.fetch(request) : fetch(request));
  const shaped: typeof fetch = async (input, init) => {
    let body = init?.body;
    if (typeof body === "string") {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      for (const key of Object.keys(parsed)) if (!ALLOWED.has(key)) delete parsed[key];
      parsed.store = false;
      if (Array.isArray(parsed.input)) parsed.input = parsed.input.map(oneComputerAction);
      delete parsed.service_tier;
      const last = Array.isArray(parsed.input) ? (parsed.input.at(-1) as { type?: string } | undefined) : undefined;
      if (env.SERVICE_TIER && last?.type === "computer_call_output") parsed.service_tier = env.SERVICE_TIER;
      parsed.max_output_tokens = Math.min(Number(parsed.max_output_tokens) || MAX_OUTPUT_TOKENS, MAX_OUTPUT_TOKENS);
      body = JSON.stringify(parsed);
    }
    for (let attempt = 0; ; attempt++) {
      const reply = await send(new Request(input as RequestInfo, { ...init, body }));
      if (attempt >= 2 || (reply.status !== 429 && reply.status !== 503)) return reply;
      const wait = Math.min(Number(reply.headers.get("retry-after")) || 2, 10);
      await new Promise((resolve) => setTimeout(resolve, wait * 1000));
    }
  };
  return new OpenAI({ apiKey: env.KEYS_TOKEN, baseURL: `${env.KEYS_URL}/v1`, fetch: shaped, maxRetries: 0 });
}
