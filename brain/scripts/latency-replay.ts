/**
 * Replays fixture requests through the brain's real Home (webSocketMessage → answer → Runner → checkedRun) with a fake
 * model, a fake Mac node and a fake Supermemory, each answering after a fixed, jittered delay, and prints where a
 * request's time goes: context gathered, first model answer, first Mac call, the reply, and how many model calls and
 * Mac round trips it took. No network, no keys, no request text leaves the process.
 *
 *   node --experimental-transform-types --no-warnings scripts/latency-replay.ts [--runs 15] [--seed 7] [--json out.json]
 *   node --experimental-transform-types --no-warnings scripts/latency-replay.ts --compare before.json after.json
 *
 * The delays are fixture estimates (see LATENCY), not production timings: the counts are exact for this tree, the
 * milliseconds are what those counts and the brain's own waits cost under the estimates.
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { memorySql } from "../test/sqlite.ts";

const WORKERS = "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }";
registerHooks({
  resolve: (specifier, context, next) => specifier === "cloudflare:workers"
    ? { url: `data:text/javascript,${encodeURIComponent(WORKERS)}`, shortCircuit: true }
    : next(specifier, context),
});

const argv = process.argv.slice(2);
const flag = (name: string) => { const i = argv.indexOf("--" + name); return i >= 0 ? argv[i + 1] : undefined; };

/** Median delays in ms. Model calls on the ultrafast tier with a warm prefix; Supermemory below its 400 ms cap; Mac tools as cua-driver answers them. */
export const LATENCY = {
  planner: 1100, judge: 650, supermemory: 280, directory: 25,
  list_windows: 60, get_window_state: 220, run_steps: 520, click: 320, window: 420, default: 200,
};

type Frame = Record<string, any>;
type Step = [string, Record<string, unknown>];
interface Scenario {
  name: string;
  text: string;
  apps?: string[];
  /** The planner's tool calls in order; after the last it answers with `reply`. */
  plan: Step[];
  reply: string;
  /** What the Mac answers each call with. */
  mac: (tool: string, args: Record<string, unknown>, state: { page: string }) => string;
}

const SCOPE = { pid: 501, window_id: 77 };
const LIST = 'Found 1 window(s).\n- Capy (pid 501) "Capy" [window_id: 77]';
const outline = (page: string) => `- AXWindow "Capy"\n  - [1] AXLink "Issues"\n  - [2] AXButton "New issue"\n  - AXHeading "${page}"\n  - AXStaticText "Fixture Workspace"`;
let snapshot = 0;
const windowState = (page: string) => {
  const id = "s" + (++snapshot).toString(16).padStart(8, "0");
  return `window_id=${SCOPE.window_id} pid=${SCOPE.pid} elements=2 snapshot_id=${id}\nelement_token for row [N] = ${id}:N (row [1] is "${id}:1")\n\n${outline(page)}`;
};
const token = () => "s" + snapshot.toString(16).padStart(8, "0") + ":1";

const SCENARIOS: Scenario[] = [
  { name: "chat", text: "Thanks, that's all for now", plan: [], reply: "Anytime.", mac: () => "" },
  { name: "read-then-say", text: "What windows do I have open?", plan: [["list_windows", {}]], reply: "Just Capy.", mac: () => LIST },
  { name: "direct-final", text: "Put Capy on the left half", plan: [["window", { app: "Capy", action: "left", final: true }]], reply: "",
    mac: () => "Capy is on the left half of the screen." },
  { name: "open-item", text: "Open Issues", apps: ["Capy"],
    plan: [["get_window_state", { ...SCOPE, include_screenshot: false }],
      ["run_steps", { ...SCOPE, steps: [{ tool: "click", args: { ...SCOPE, element_token: "@token" } }], observe: { since: null } }]],
    reply: "Issues is open.",
    mac: (tool, _args, state) => {
      if (tool === "list_windows") return LIST;
      if (tool === "get_window_state") return windowState(state.page);
      state.page = "Issues";
      return "run_steps: 1/1 steps ok\n1. click ok: ✅ Performed AXPress on [1] AXLink \"Issues\".\nobservation: get_window_state ok (below)\n" + windowState(state.page);
    } },
  { name: "mac-write", text: "In Capy, press New issue", apps: ["Capy"],
    plan: [["list_windows", {}], ["get_window_state", { ...SCOPE, include_screenshot: false }], ["click", { ...SCOPE, element_token: "@token" }]],
    reply: "Pressed New issue.",
    mac: (tool, _args, state) => {
      if (tool === "list_windows") return LIST;
      if (tool === "get_window_state") return windowState(state.page);
      state.page = "New issue";
      return '✅ Performed AXPress on [2] AXButton "New issue".';
    } },
];

const SEED = Number(flag("seed") ?? 7);
let seed = SEED;
const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
/** A delay around `median`: ±35%, with one call in ten taking up to twice as long. */
const jitter = (median: number) => Math.round(median * (random() < 0.1 ? 1.4 + random() * 0.6 : 0.65 + random() * 0.7));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Sample {
  scenario: string; ms: number; context_ms?: number; first_model_ms?: number; first_call_ms?: number;
  planner: number; judge: number; rpcs: number; prefix_hits: number; prefix_calls: number; prefix_chars: number; text: string; state: string;
}

async function once(scenario: Scenario): Promise<Sample> {
  const { Home } = await import("../src/index.ts");
  const stored = new Map<string, unknown>();
  const sockets: unknown[] = [];
  const work: Promise<unknown>[] = [];
  const ctx = {
    storage: {
      sql: memorySql(),
      get: async (key: string | string[]) => Array.isArray(key) ? new Map(key.map((k) => [k, structuredClone(stored.get(k))])) : structuredClone(stored.get(key)),
      put: async (key: string | Record<string, unknown>, value?: unknown) => {
        if (typeof key === "string") stored.set(key, structuredClone(value));
        else for (const [k, v] of Object.entries(key)) stored.set(k, structuredClone(v));
      },
      delete: async (keys: string | string[]) => typeof keys === "string" ? stored.delete(keys) : keys.filter((key) => stored.delete(key)).length,
      setAlarm: async () => {},
      getAlarm: async () => null,
    },
    getWebSockets: () => sockets,
    waitUntil: (promise: Promise<unknown>) => { work.push(promise.catch(() => {})); },
  };
  let planner = 0;
  let judge = 0;
  let prefixCalls = 0;
  let prefixHits = 0;
  let prefixChars = 0;
  const prefixes = new Set<string>();
  const state = { page: "Home" };
  let warming = true;
  const KEYS = { fetch: async (request: Request) => {
    const body = await request.json() as Frame;
    const judging = body.text?.format?.name === "remy_check";
    const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } };
    if (judging) {
      judge++;
      await sleep(jitter(LATENCY.judge));
      const said = String(body.input?.[0]?.content?.[0]?.text ?? "");
      const achieved = scenario.name === "open-item" ? /AXHeading "Issues"/.test(said) : /AXHeading "New issue"/.test(said);
      const text = JSON.stringify({ achieved, evidence: achieved ? "It shows." : "It doesn't show." });
      return Response.json({ id: "judge" + judge, object: "response", status: "completed", usage,
        output: [{ type: "message", id: "jm" + judge, role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] }] });
    }
    planner++;
    const fixed = JSON.stringify([body.tools ?? [], body.input?.[0] ?? null]);
    prefixChars = fixed.length;
    const prefix = createHash("sha256").update(fixed).digest("hex");
    prefixCalls++;
    if (prefixes.has(prefix)) prefixHits++;
    prefixes.add(prefix);
    await sleep(jitter(LATENCY.planner));
    const input = body.input as Frame[];
    const last = input.findLastIndex((item) => item.role === "user");
    const done = input.slice(last).filter((item) => item.type === "function_call_output").length;
    const step = warming ? undefined : scenario.plan[done];
    const output = step
      ? [{ type: "function_call", id: "fc" + planner, call_id: "c" + planner, name: step[0], status: "completed",
        arguments: JSON.stringify(step[1], (_key, value) => value === "@token" ? token() : value) }]
      : [{ type: "message", id: "m" + planner, role: "assistant", status: "completed", content: [{ type: "output_text", text: scenario.reply, annotations: [] }] }];
    return Response.json({ id: "r" + planner, object: "response", status: "completed", output, usage });
  } };
  const DIRECTORY = {
    idFromName: (name: string) => name,
    get: () => ({
      spendCheck: async () => { await sleep(jitter(LATENCY.directory)); return { held: 0 }; },
      plan: async () => { await sleep(jitter(LATENCY.directory)); return null; },
      callsTake: async (_home: string, _service: string, count: number) => { await sleep(jitter(LATENCY.directory)); return { granted: count }; },
      spendCharge: async () => {}, planFinished: async () => {}, planUsage: async () => null, runStarted: async () => {}, runWorking: async () => {},
      kindOf: async (_node: string, kind: string) => kind,
    }),
  };
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const path = String(url);
    if (!path.startsWith("https://api.supermemory.ai")) throw new Error("unexpected fetch in replay");
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, jitter(LATENCY.supermemory));
      init?.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(init.signal!.reason); });
    });
    if (path.endsWith("/profile")) return Response.json({ profile: { static: [{ id: "p1", memory: "He works on a fixture project." }], dynamic: [] } });
    if (path.endsWith("/search")) return Response.json({ results: [{ id: "m1", memory: "The fixture workspace is called Capy." }] });
    return Response.json({});
  }) as typeof fetch;
  try {
    const env = { DIRECTORY, KEYS, KEYS_URL: "https://keys.invalid", KEYS_TOKEN: "fixture", MODEL: "gpt-6.2-sol", SUPERMEMORY_API_KEY: "fixture" };
    const home = new Home(ctx as never, env as never);
    let attachment: unknown = { home: "owner", conn: "c1", node: "mac-fixture" };
    const sent: Frame[] = [];
    let rpcs = 0;
    const ws = {
      readyState: 1,
      serializeAttachment: (value: unknown) => { attachment = structuredClone(value); },
      deserializeAttachment: () => structuredClone(attachment),
      send: (raw: string) => {
        const frame = JSON.parse(raw) as Frame;
        sent.push(frame);
        if (frame.type !== "call") return;
        rpcs++;
        const tool = String(frame.tool);
        void sleep(jitter(LATENCY[tool as keyof typeof LATENCY] ?? LATENCY.default)).then(() =>
          home.webSocketMessage(ws as never, JSON.stringify({ type: "result", id: frame.id, ok: true, text: scenario.mac(tool, frame.args, state) })));
      },
      close: () => {},
    };
    sockets.push(ws);
    const say = async (message: Frame) => {
      await home.webSocketMessage(ws as never, JSON.stringify(message));
      while (work.length) await work.shift();
    };
    const tools = ["list_windows", "get_window_state", "click", "run_steps", "type_text", "press_key", "hotkey", "invoke_menu", "set_value"]
      .map((name) => ({ name, description: `cua-driver ${name}`, input_schema: { type: "object", properties: { pid: { type: "integer" }, window_id: { type: "integer" }, element_token: { type: "string" } } } }));
    await say({ type: "hello", device: "mac", tools, time_zone: "America/Los_Angeles" });
    // A first request warms the home (call allowances, the profile cache) the way a home in use is warm.
    await say({ type: "request", id: "warm", text: "Hi", via: "voice", final: true });
    warming = false;
    planner = judge = prefixCalls = prefixHits = rpcs = 0;
    snapshot = 0;
    state.page = "Home";
    sent.length = 0;
    await say({ type: "request", id: "run", text: scenario.text, via: "voice", final: true, ...(scenario.apps ? { apps: scenario.apps } : {}) });
    const reply = sent.find((frame) => frame.type === "reply" && frame.id === "run");
    if (!reply) throw new Error(`${scenario.name}: no reply`);
    return { scenario: scenario.name, ms: reply.ms, ...reply.marks, planner, judge, rpcs, prefix_hits: prefixHits, prefix_calls: prefixCalls, prefix_chars: prefixChars, text: reply.text, state: reply.state };
  } finally {
    globalThis.fetch = original;
  }
}

const quantile = (values: number[], q: number) => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return NaN;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))];
};

const COLUMNS = ["context_ms", "first_model_ms", "first_call_ms", "ms"] as const;
type Summary = Record<string, Record<string, number | string>>;

function summarize(samples: Sample[]): Summary {
  const out: Summary = {};
  for (const name of new Set(samples.map((sample) => sample.scenario))) {
    const mine = samples.filter((sample) => sample.scenario === name);
    const row: Record<string, number | string> = { n: mine.length, reply: mine[0].text, state: mine[0].state };
    for (const column of COLUMNS) {
      row[column + "_p50"] = quantile(mine.map((sample) => sample[column] ?? NaN), 0.5);
      row[column + "_p90"] = quantile(mine.map((sample) => sample[column] ?? NaN), 0.9);
    }
    row.planner = quantile(mine.map((sample) => sample.planner), 0.5);
    row.judge = quantile(mine.map((sample) => sample.judge), 0.5);
    row.rpcs = quantile(mine.map((sample) => sample.rpcs), 0.5);
    row.prefix_kchars = Math.round(quantile(mine.map((sample) => sample.prefix_chars), 0.5) / 100) / 10;
    row.prefix_hits = `${mine.reduce((sum, sample) => sum + sample.prefix_hits, 0)}/${mine.reduce((sum, sample) => sum + sample.prefix_calls, 0)}`;
    out[name] = row;
  }
  return out;
}

const cell = (value: unknown) => typeof value === "number" ? (Number.isFinite(value) ? String(value) : "–") : String(value ?? "–");

function print(summary: Summary) {
  const head = ["scenario", "n", "context p50/p90", "first model p50/p90", "first Mac call p50/p90", "reply p50/p90", "planner", "judge", "Mac RPCs", "prefix reuse", "prefix k chars"];
  console.log(`| ${head.join(" | ")} |\n|${head.map(() => "---").join("|")}|`);
  for (const [name, row] of Object.entries(summary)) {
    const pair = (column: string) => `${cell(row[column + "_p50"])} / ${cell(row[column + "_p90"])}`;
    console.log(`| ${[name, row.n, pair("context_ms"), pair("first_model_ms"), pair("first_call_ms"), pair("ms"), row.planner, row.judge, row.rpcs, row.prefix_hits, row.prefix_kchars].map(cell).join(" | ")} |`);
  }
}

function compare(before: Summary, after: Summary) {
  const head = ["scenario", "context p50", "first model p50", "first Mac call p50", "reply p50", "reply p90", "planner", "judge", "Mac RPCs", "reply text"];
  console.log(`| ${head.join(" | ")} |\n|${head.map(() => "---").join("|")}|`);
  for (const name of Object.keys(after)) {
    const a = before[name] ?? {};
    const b = after[name];
    const arrow = (column: string) => `${cell(a[column])} → ${cell(b[column])}`;
    console.log(`| ${[name, arrow("context_ms_p50"), arrow("first_model_ms_p50"), arrow("first_call_ms_p50"), arrow("ms_p50"), arrow("ms_p90"),
      arrow("planner"), arrow("judge"), arrow("rpcs"), a.reply === b.reply ? "same" : `${cell(a.reply)} → ${cell(b.reply)}`].join(" | ")} |`);
  }
}

if (argv.includes("--compare")) {
  const [beforeFile, afterFile] = argv.slice(argv.indexOf("--compare") + 1);
  compare(JSON.parse(readFileSync(beforeFile, "utf8")), JSON.parse(readFileSync(afterFile, "utf8")));
} else {
  const runs = Number(flag("runs") ?? 15);
  const only = flag("only")?.split(",");
  const errors = console.error;
  const logs = console.log;
  const samples: Sample[] = [];
  for (const scenario of SCENARIOS.filter((scenario) => !only || only.includes(scenario.name))) {
    for (let i = 0; i < runs; i++) {
      seed = SEED * 7919 + SCENARIOS.indexOf(scenario) * 1009 + i;
      console.log = console.warn = console.error = () => {};
      try {
        samples.push(await once(scenario));
      } finally {
        console.log = logs;
        console.error = console.warn = errors;
      }
    }
  }
  const summary = summarize(samples);
  print(summary);
  const out = flag("json");
  if (out) writeFileSync(out, JSON.stringify(summary, null, 2));
}
