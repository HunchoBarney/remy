import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { memorySql } from "./sqlite.ts";

const WORKERS = "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }";
registerHooks({
  resolve: (specifier, context, next) => specifier === "cloudflare:workers"
    ? { url: `data:text/javascript,${encodeURIComponent(WORKERS)}`, shortCircuit: true }
    : next(specifier, context),
});
const { Directory, Home } = await import("../src/index.ts");

const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } };
const says = (text: string) => Response.json({ id: "r", object: "response", status: "completed", usage,
  output: [{ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] }] });

/** A home whose Supermemory search waits for `search` to settle, with a Mac that answers list_windows at once. */
function home(search: Promise<void>, answer: (call: number) => Response = () => says("Which one?"),
  windows = 'Found 1 window(s).\n- Capy (pid 501) "Fixture title" [window_id: 77]') {
  const stored = new Map<string, unknown>();
  const sockets: unknown[] = [];
  const work: Promise<unknown>[] = [];
  const events: string[] = [];
  const inputs: string[] = [];
  const recorded: unknown[][] = [];
  const ctx = {
    storage: {
      sql: memorySql(),
      get: async (key: string) => structuredClone(stored.get(key)),
      put: async (key: string | Record<string, unknown>, value?: unknown) => {
        if (typeof key === "string") stored.set(key, structuredClone(value));
        else for (const [k, v] of Object.entries(key)) stored.set(k, structuredClone(v));
      },
      delete: async (keys: string | string[]) => typeof keys === "string" ? stored.delete(keys) : keys.filter((key) => stored.delete(key)).length,
      setAlarm: async () => {},
    },
    getWebSockets: () => sockets,
    waitUntil: (promise: Promise<unknown>) => { work.push(promise); },
  };
  const DIRECTORY = { idFromName: (name: string) => name, get: () => ({
    callsTake: async (_home: string, _service: string, count: number) => ({ granted: count }),
    requestRecorded: async (...args: unknown[]) => { recorded.push(args); },
    spendCheck: async () => ({ held: 0 }), spendCharge: async () => {}, plan: async () => null, runStarted: async () => {}, runWorking: async () => {},
  }) };
  const KEYS = { fetch: async (request: Request) => {
    const body = await request.json() as { input: { role?: string; content?: unknown }[] };
    inputs.push(JSON.stringify(body.input));
    events.push(JSON.stringify(body.input).includes("Fixture memory.") ? "model with memory" : "model");
    return answer(inputs.length);
  } };
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const path = String(url);
    assert.ok(path.startsWith("https://api.supermemory.ai"), path);
    if (path.endsWith("/profile")) return Response.json({ profile: { static: [], dynamic: [] } });
    events.push("search started");
    await Promise.race([search, new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))]);
    events.push("search answered");
    return Response.json({ results: [{ id: "m1", memory: "Fixture memory." }] });
  }) as typeof fetch;
  const instance = new Home(ctx as never, { DIRECTORY, KEYS, KEYS_URL: "https://keys.invalid", KEYS_TOKEN: "t", MODEL: "m", SUPERMEMORY_API_KEY: "fixture" } as never);
  let attachment: unknown = { home: "owner", conn: "c1", node: "mac-fixture" };
  const sent: Record<string, any>[] = [];
  const ws = {
    readyState: 1,
    serializeAttachment: (value: unknown) => { attachment = structuredClone(value); },
    deserializeAttachment: () => structuredClone(attachment),
    send: (raw: string) => {
      const frame = JSON.parse(raw);
      sent.push(frame);
      if (frame.type !== "call") return;
      events.push(`call ${frame.tool}`);
      queueMicrotask(() => void instance.webSocketMessage(ws as never, JSON.stringify({ type: "result", id: frame.id, ok: true,
        text: windows })));
    },
  };
  sockets.push(ws);
  const say = async (message: Record<string, unknown>) => {
    await instance.webSocketMessage(ws as never, JSON.stringify(message));
    while (work.length) await work.shift();
  };
  return { say, sent, events, inputs, recorded, restore: () => { globalThis.fetch = original; } };
}

const TOOLS = ["list_windows", "get_window_state", "run_steps"].map((name) => ({ name, description: name, input_schema: { type: "object", properties: {} } }));
const SCOPED = TOOLS.map((tool) => tool.name !== "list_windows" ? tool : { ...tool, input_schema: { type: "object",
  properties: { app: { type: "string" }, on_screen_only: { type: "boolean" } } } });

test("KAR-523: an open-item request lists the Mac's windows while the memory search runs, and the planner still gets the memory", async () => {
  const search = Promise.withResolvers<void>();
  const { say, sent, events, restore } = home(search.promise);
  try {
    await say({ type: "hello", device: "mac", tools: TOOLS });
    const asking = say({ type: "request", id: "open", text: "Open Issues", apps: ["Capy"], via: "voice", final: true });
    while (!events.includes("call list_windows") && !events.includes("search answered")) await new Promise((resolve) => setTimeout(resolve, 5));
    search.resolve();
    await asking;
    const first = events.slice(0, events.indexOf("search answered") + 2);
    assert.deepEqual(first.filter((event) => event !== "search started"), ["call list_windows", "search answered", "model with memory"]);
    assert.ok(sent.some((frame) => frame.type === "reply" && frame.id === "open"));
  } finally {
    restore();
  }
});

test("KAR-523: an explicit press gets only its one window's coordinates, never its title or a persisted listing", async () => {
  const search = Promise.withResolvers<void>();
  search.resolve();
  const { say, events, sent, restore, inputs } = home(search.promise);
  try {
    await say({ type: "hello", device: "mac", tools: SCOPED });
    await say({ type: "request", id: "press", text: "In Capy, press New issue", apps: ["Capy", "Safari"], via: "voice", final: true });
    await say({ type: "request", id: "chat", text: "What did I say about the trip?", apps: ["Capy", "Safari"], via: "voice", final: true });
  } finally {
    restore();
  }
  assert.deepEqual(events.filter((event) => event.startsWith("call ") || event.startsWith("model")).slice(0, 2), ["call list_windows", "model with memory"]);
  assert.match(inputs[0], /pid 501.*window_id: 77/);
  assert.equal(sent.filter((frame) => frame.type === "call").length, 1);
  assert.deepEqual(sent.find((frame) => frame.type === "call")?.args, { app: "Capy", on_screen_only: true, private: true });
  assert.doesNotMatch(JSON.stringify([inputs, sent]), /Fixture title/);
  assert.doesNotMatch(inputs.at(-1)!, /pid 501|window_id: 77/);
  assert.deepEqual(sent.find((frame) => frame.type === "reply" && frame.id === "press")?.actions, []);
});

test("KAR-523: questions, calendar lookups, ambiguous apps and unscoped drivers never prefetch", async () => {
  for (const [text, tools, apps] of [
    ["What type of app is Capy?", SCOPED, ["Capy"]],
    ["Show my calendar for tomorrow", SCOPED, ["Calendar"]],
    ["In Capy, press New issue", SCOPED, ["Capy", "Capy Preview"]],
    ["In Capy, press New issue", TOOLS, ["Capy"]],
  ] as const) {
    const { say, sent, restore } = home(Promise.resolve());
    try {
      await say({ type: "hello", device: "mac", tools });
      await say({ type: "request", id: "question", text, apps, via: "voice", final: true });
      assert.equal(sent.some((frame) => frame.type === "call"), false, text);
    } finally {
      restore();
    }
  }
});

test("KAR-523: an overbroad, ambiguous or malformed list never reaches either prompt, transcript or reply", async () => {
  for (const windows of [
    'Found 2 window(s).\n- Capy (pid 501) "Fixture title" [window_id: 77]\n- Preview (pid 900) "Private" [window_id: 88]',
    'Found 1 window(s).\n- Capy Pro (pid 900) "Private" [window_id: 88]',
    'Found 1 window(s).\n- Capy (pid 501) "Private\n- Preview (pid 900) "Private" [window_id: 88]',
  ]) {
    const { say, sent, inputs, restore } = home(Promise.resolve(), undefined, windows);
    try {
      await say({ type: "hello", device: "mac", tools: SCOPED });
      for (const [id, text] of [["press", "In Capy, press New issue"], ["chat", "What is two plus two?"]]) {
        await say({ type: "request", id, text, apps: ["Capy", "Preview"], via: "voice", final: true });
      }
      assert.equal(sent.filter((frame) => frame.type === "call").length, 1);
      assert.equal(sent.find((frame) => frame.type === "call")?.args.private, true);
      assert.equal(inputs.length, 2);
      assert.doesNotMatch(JSON.stringify([inputs, sent]), /Private|Fixture title|pid (501|900)|window_id: (77|88)/);
    } finally {
      restore();
    }
  }
});

test("KAR-523: the up-front window listing isn't a step the run took, so a model hiccup on the first call is still retried", async () => {
  const search = Promise.withResolvers<void>();
  search.resolve();
  const { say, events, sent, restore } = home(search.promise, (call) => call === 1 ? new Response("bad gateway", { status: 502 }) : says("Which one?"));
  try {
    await say({ type: "hello", device: "mac", tools: SCOPED });
    await say({ type: "request", id: "press", text: "In Capy, press New issue", apps: ["Capy", "Safari"], via: "voice", final: true });
  } finally {
    restore();
  }
  assert.deepEqual(events.filter((event) => event.startsWith("call ") || event.startsWith("model")), ["call list_windows", "model with memory", "model with memory"]);
  assert.equal(sent.find((frame) => frame.type === "reply" && frame.id === "press")?.text, "Which one?");
});

test("KAR-523: each request's content-free timing reaches the Directory, which logs it as one brain_turn line", async (t) => {
  const search = Promise.withResolvers<void>();
  search.resolve();
  const { say, recorded, restore } = home(search.promise);
  try {
    await say({ type: "hello", device: "mac", tools: TOOLS });
    await say({ type: "request", id: "req-timing-1", text: "Open Issues", apps: ["Capy"], via: "voice", final: true });
  } finally {
    restore();
  }
  const [home_, summary, timing] = recorded.find(([, row]) => (row as { id: string }).id === "req-timing-1")!;
  assert.equal(home_, "owner");
  const log = t.mock.method(console, "log", () => {});
  const directory = { requests: { recorded: () => {} }, scheduleDirectoryAlarm: async () => {} };
  await Directory.prototype.requestRecorded.call(directory as never, "owner", summary as never, timing);
  const lines = log.mock.calls.map((call) => JSON.parse(String(call.arguments[0])));
  assert.equal(lines.length, 1);
  const line = lines[0];
  assert.equal(line.event, "brain_turn");
  assert.equal("request" in line, false);
  assert.ok(["done", "error"].includes(line.state));
  assert.deepEqual(line.open_item, { verified: false });
  assert.ok(Number.isInteger(line.ms) && Number.isInteger(line.context_ms) && Number.isInteger(line.first_model_ms) && Number.isInteger(line.first_call_ms));
  assert.ok(line.by_family.agent >= 1);
  assert.equal(line.model_calls, line.calls.length);
  assert.equal(line.tools[0].tool, "list_windows");
  assert.equal(line.tool_calls, line.tools.length);
  const said = JSON.stringify(line);
  for (const word of ["Issues", "Capy", "Fixture memory", "owner", "mac-fixture", "c1", "req-timing-1"]) assert.ok(!said.includes(word), word);
});
