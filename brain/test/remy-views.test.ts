import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { memorySql } from "./sqlite.ts";

const WORKERS = "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint extends DurableObject {}";
registerHooks({
  resolve: (specifier, context, next) => specifier === "cloudflare:workers"
    ? { url: `data:text/javascript,${encodeURIComponent(WORKERS)}`, shortCircuit: true }
    : next(specifier, context),
});
const { Home } = await import("../src/index.ts");

const CAP = "remy.views.v1";
const toolCall = (name: string, args: Record<string, unknown>) => ({ type: "function_call", id: "fc", call_id: "c", name, arguments: JSON.stringify(args), status: "completed" });
const modelSays = (text: string) => ({ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] });

function fixture(model?: (n: number, body: any) => unknown) {
  const stored = new Map<string, unknown>();
  const work: Promise<unknown>[] = [];
  const sockets: unknown[] = [];
  const models: any[] = [];
  const ctx = {
    storage: {
      sql: memorySql(),
      get: async (key: string) => structuredClone(stored.get(key)),
      put: async (key: string | Record<string, unknown>, value?: unknown) => {
        for (const [k, v] of typeof key === "string" ? [[key, value]] as const : Object.entries(key)) stored.set(k, structuredClone(v));
      },
      delete: async (keys: string | string[]) => { for (const key of [keys].flat()) stored.delete(key); },
      setAlarm: async () => {},
    },
    getWebSockets: () => sockets,
    waitUntil: (promise: Promise<unknown>) => { work.push(promise); },
  };
  const directory = {
    kindOf: async (_node: string, kind: string) => kind, devices: async () => [], milestone: async () => {},
    spendCheck: async () => ({ held: 0 }), spendCharge: async () => {}, callsTake: async (_home: string, _service: string, count: number) => ({ granted: count }),
  };
  const home = new Home(ctx as never, {
    KEYS_URL: "https://keys.test", KEYS_TOKEN: "fixture", MODEL: "gpt-test",
    KEYS: { fetch: async (request: Request) => {
      const body = await request.json();
      models.push(body);
      assert.ok(model, "Unexpected model call");
      return Response.json({
        id: `r${models.length}`, object: "response", status: "completed", output: [model(models.length, body)],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      });
    } },
    DIRECTORY: { idFromName: () => "directory", get: () => directory },
  } as never);
  const drain = async () => { while (work.length) await Promise.all(work.splice(0)); };
  const connect = async (id: string, device: string | Record<string, unknown> = "mac", capable = true) => {
    let attachment: Record<string, unknown> = { home: "owner", conn: id, node: id, install: `${id}-fixture-token` };
    const sent: any[] = [];
    const calls: [string, Record<string, unknown>][] = [];
    let result: Record<string, unknown> = { ok: true, text: "View verified." };
    const ws = {
      readyState: 1,
      serializeAttachment: (value: Record<string, unknown>) => { attachment = structuredClone(value); },
      deserializeAttachment: () => structuredClone(attachment),
      send: (message: string) => {
        const frame = JSON.parse(message);
        sent.push(frame);
        if (frame.type !== "call") return;
        calls.push([frame.tool, frame.args]);
        queueMicrotask(() => void frameIn("result", { id: frame.id, ...result }));
      },
    };
    const frameIn = (type: string, fields: Record<string, unknown>) => home.webSocketMessage(ws as never, JSON.stringify({ type, ...fields }));
    sockets.push(ws);
    const hello = async (supportsViews: boolean) => {
      await frameIn("hello", { device, tools: [], time_zone: "America/Los_Angeles", screen: false, runs: true,
        ...(supportsViews ? { capabilities: ["window.layout.v1", CAP] } : {}) });
      await drain();
      assert.ok(sent.some((frame) => frame.type === "ready"));
    };
    await hello(capable);
    const request = async (text: string, via = "voice") => {
      const requestId = crypto.randomUUID();
      await frameIn("request", { id: requestId, text, via });
      await drain();
      const reply = sent.find((frame) => frame.type === "reply" && frame.id === requestId);
      assert.ok(reply, `No reply for ${text}`);
      return reply;
    };
    return { request, calls, hello, setResult: (value: Record<string, unknown>) => { result = value; } };
  };
  return { connect, models };
}

test("Mac hello enables standalone native view requests before any model, even without Screen Recording", async () => {
  const { connect, models } = fixture();
  const mac = await connect("mac-1");
  for (const [text, view, title] of [
    ["open Remy", "home", "Home"], ["open Remy Home", "home", "Home"],
    ["show Remy Settings", "settings", "Settings"], ["open Settings", "settings", "Settings"],
    ["open Chat", "chat", "Chat"], ["open Activity", "activity", "Activity"],
    ["Hey Remy, could you bring up Remy’s Chat, please?", "chat", "Chat"],
    ["Take me to my Activity on this Mac", "activity", "Activity"],
    ["Can you please open up the Settings tab in Remy?", "settings", "Settings"],
  ]) {
    const reply = await mac.request(text, view === "chat" ? "typed" : "voice");
    assert.deepEqual(mac.calls.pop(), ["remy_show_view", { view }], text);
    assert.deepEqual([reply.state, reply.text, reply.model], ["done", `Opened Remy ${title}.`, []], text);
  }
  assert.deepEqual(mac.calls, []);
  assert.equal(models.length, 0);
});

test("show Home opens Remy's own Home natively, never an app called Home (KAR-424)", async () => {
  const { connect, models } = fixture();
  const mac = await connect("mac-1");
  for (const text of ["show Home", "Show me the Home page.", "Hey Remy, show me Home"]) {
    const reply = await mac.request(text);
    assert.deepEqual(mac.calls.pop(), ["remy_show_view", { view: "home" }], text);
    assert.deepEqual([reply.state, reply.text], ["done", "Opened Remy Home."], text);
  }
  assert.deepEqual([mac.calls, models.length], [[], 0]);
});

test("native verification failure or uncertainty never falls back to another tool or a model", async () => {
  const { connect, models } = fixture();
  const mac = await connect("mac-1");
  const failures = [{ ok: false, error: "Window didn't reach Settings" }, { ok: false, unsure: true }, { ok: "true" },
    { ok: true, unsure: true }, { ok: false, busy: { app: "Remy", run: "other" } }];
  for (const native of failures) {
    mac.setResult(native);
    const reply = await mac.request("show Remy Settings");
    assert.equal(reply.state, "error");
    assert.match(reply.text, /couldn't confirm Remy Settings opened.*⌃⌥Space/);
  }
  assert.deepEqual(mac.calls, Array.from(failures, () => ["remy_show_view", { view: "settings" }]));
  assert.equal(models.length, 0);
});

test("legacy hello uses the shortcut and never borrows another Mac's capability or honors it from a PC", async () => {
  const { connect, models } = fixture();
  const legacy = await connect("mac-old", "mac", false);
  const newer = await connect("mac-new", { kind: "mac", name: "Office Mac", remote: true });
  const pc = await connect("pc", { kind: "windows", name: "PC", remote: true });
  const oldReply = await legacy.request("open Remy Home");
  assert.equal(oldReply.state, "error");
  assert.match(oldReply.text, /This version of Remy.*⌃⌥Space/);
  const remoteReply = await pc.request("show Remy Settings on my Mac");
  assert.equal(remoteReply.state, "error");
  assert.match(remoteReply.text, /only open Remy views from the Mac you're using.*⌃⌥Space/);
  await newer.hello(false);
  assert.equal((await newer.request("open Chat")).state, "error");
  assert.deepEqual([legacy.calls, newer.calls, pc.calls, models], [[], [], [], []]);
});

test("Apple Home, System Settings, another app, and compound requests keep normal model routing", async () => {
  const apps = ["Apple Home", "System Settings", "Safari", "Home"];
  const { connect, models } = fixture((n) => n <= apps.length ? toolCall("open", { app: apps[n - 1], final: true }) : modelSays("Normal request."));
  const mac = await connect("mac-1");
  for (const app of apps) assert.equal((await mac.request(`open ${app}`)).state, "done");
  for (const text of ["open Chat in Slack", "open Settings on my PC", "open Activity and then open Safari", "don’t open Remy"]) {
    assert.equal((await mac.request(text)).text, "Normal request.");
  }
  assert.deepEqual(mac.calls.map(([tool, args]) => [tool, args.name]), apps.map((app) => ["open_app", app]));
  assert.equal(models.length, 8);
});

test("a model-generated generic call for a qualified Remy alias is refused, not reported as success", async () => {
  const { connect, models } = fixture((n) => n === 1
    ? toolCall("open", { app: "Remy Settings", final: true }) : modelSays("Use ⌃⌥Space and choose Settings."));
  const mac = await connect("mac-1");
  assert.match((await mac.request("Open Remy Settings and look for voice options")).text, /⌃⌥Space/);
  assert.match(JSON.stringify(models[1].input), /⌃⌥Space/);
  assert.deepEqual(mac.calls, []);
});
