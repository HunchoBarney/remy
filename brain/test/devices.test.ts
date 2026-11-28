import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { deviceNote, deviceOf, named, prefixed } from "../src/devices.ts";
import { sha256 } from "../src/homes.ts";
import { memorySql } from "./sqlite.ts";

const WORKERS = "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }";
registerHooks({
  resolve: (specifier, context, next) => specifier === "cloudflare:workers"
    ? { url: "data:text/javascript," + encodeURIComponent(WORKERS), shortCircuit: true }
    : next(specifier, context),
});
const { Home } = await import("../src/index.ts");

/** The Windows node's first hello, as REMA-1 described it. */
const PC_TOOLS = [
  { name: "computer", description: "Screenshots, clicks, typing and keys on the PC's primary display.", input_schema: { type: "object", properties: { action: { type: "object" } }, required: ["action"] } },
  { name: "open_app", description: "Launch or focus a Windows app by its display name.", input_schema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } },
  { name: "open_url", description: "Open a web address in the default browser.", input_schema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] } },
  { name: "media", description: "Media keys.", input_schema: { type: "object", properties: { key: { type: "string" } }, required: ["key"] } },
  { name: "list_windows", description: "The open windows.", input_schema: { type: "object", properties: {} } },
  { name: "focus_window", description: "Bring a window to the front.", input_schema: { type: "object", properties: { id: { type: "string" }, title: { type: "string" } } } },
];

type Socket = { sent: any[]; closed: number[]; serializeAttachment(value: unknown): void; deserializeAttachment(): any; send(message: string): void; close(code: number): void };

function socket(attachment: Record<string, unknown>): Socket {
  let state = structuredClone(attachment);
  const sent: any[] = [];
  const closed: number[] = [];
  return {
    sent, closed,
    serializeAttachment: (value) => { state = structuredClone(value) as Record<string, unknown>; },
    deserializeAttachment: () => structuredClone(state),
    send: (message) => { sent.push(JSON.parse(message)); },
    close: (code) => { closed.push(code); },
  };
}

const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } };
const call = (id: string, name: string, args: unknown) => ({ type: "function_call", id: "fc_" + id, call_id: id, name, arguments: JSON.stringify(args), status: "completed" });
const say = (text: string) => ({ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] });
const outputs = (body: any) => new Map((body.input as any[]).filter((item) => item.type === "function_call_output")
  .map((item) => [item.call_id, typeof item.output === "string" ? item.output : JSON.stringify(item.output)]));

/** A home whose model answers with script(body), and the sockets connected to it. */
function home(script: (body: any) => unknown[]) {
  const stored = new Map<string, unknown>();
  const sockets: Socket[] = [];
  const work: Promise<unknown>[] = [];
  const bodies: any[] = [];
  const ctx = {
    storage: {
      sql: memorySql(),
      get: async (key: string) => structuredClone(stored.get(key)),
      put: async (key: string | Record<string, unknown>, value?: unknown) => {
        for (const [k, v] of typeof key === "string" ? [[key, value]] : Object.entries(key)) stored.set(k as string, structuredClone(v));
      },
      delete: async (keys: string | string[]) => { for (const key of [keys].flat()) stored.delete(key); },
      setAlarm: async () => {},
    },
    getWebSockets: () => sockets.filter((ws) => !ws.closed.length),
    acceptWebSocket: (ws: Socket) => { sockets.push(ws); },
    waitUntil: (promise: Promise<unknown>) => { work.push(promise); },
  };
  const KEYS = { fetch: async (request: Request) => {
    const body = await request.json();
    bodies.push(body);
    return Response.json({ id: "r" + bodies.length, object: "response", status: "completed", output: script(body), usage });
  } };
  const directory = { spendCheck: async () => undefined, spendCharge: async () => {}, home: async () => "owner" };
  const instance = new Home(ctx as never, {
    KEYS, KEYS_URL: "https://keys.test", KEYS_TOKEN: "t", MODEL: "gpt-test", DIRECTORY: { idFromName: () => "directory", get: () => directory },
  } as never);
  const tell = (ws: Socket, message: Record<string, unknown>) => instance.webSocketMessage(ws as never, JSON.stringify(message));
  const settled = async () => {
    for (let i = 0; i < 20; i++) {
      await Promise.allSettled(work);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  const connect = async (conn: string, hello: Record<string, unknown>, at: number) => {
    const ws = socket({ home: "owner", node: conn.padEnd(64, "0"), conn, at, checked: Date.now() });
    sockets.push(ws);
    await tell(ws, { type: "hello", tools: [], time_zone: "UTC", ...hello });
    return ws;
  };
  return { instance, tell, settled, connect, bodies, stored, sockets, ctx };
}

const calls = (ws: Socket) => ws.sent.filter((message) => message.type === "call");
const replies = (ws: Socket) => ws.sent.filter((message) => message.type === "reply");

test("a hello without a device is today's Mac; {kind, name} is that device; an unknown kind is refused", () => {
  assert.deepEqual(deviceOf(undefined), { kind: "mac", name: "Mac" });
  assert.deepEqual(deviceOf("mac"), { kind: "mac", name: "Mac" });
  assert.deepEqual(deviceOf({ kind: "windows", name: "  Karanvir's\u202e PC\n" }), { kind: "windows", name: "Karanvir's PC" });
  assert.deepEqual(deviceOf({ kind: "windows" }), { kind: "windows", name: "PC" });
  assert.equal(deviceOf({ kind: "toaster", name: "x" }), undefined);
  const devices = prefixed([{ conn: "a", kind: "mac", name: "Mac" }, { conn: "b", kind: "windows", name: "Desk PC" }, { conn: "c", kind: "windows", name: "Gaming rig" }]);
  assert.deepEqual(devices.map((device) => device.prefix), ["mac", "pc", "pc2"]);
  assert.equal(named("on my PC open Chrome", devices)?.conn, "b");
  assert.equal(named("open Steam on the gaming rig", devices)?.conn, "c");
  assert.equal(named("on my Mac, play music", devices)?.conn, "a");
  assert.equal(named("put it on my desktop", devices), undefined);
  assert.match(deviceNote("on my PC open Chrome", devices[0], []), /isn't connected/);
  assert.equal(deviceNote("open Chrome", devices[0], []), "");
  assert.equal(deviceNote("on my iPhone open Lyft", devices[0], []), "", "the Mac reaches his iPhone itself through Mirroring");
  assert.equal(deviceNote("on my TV play Netflix", devices[0], []), "", "and his Fire TV over adb");
  const phone = prefixed([{ conn: "a", kind: "mac", name: "Mac" }, { conn: "d", kind: "ios", name: "iPhone" }]);
  assert.deepEqual(deviceOf({ kind: "ios", name: "Karanvir's iPhone" }), { kind: "ios", name: "Karanvir's iPhone" });
  assert.equal(phone[1].prefix, "iphone");
  assert.equal(named("on my iPhone open Lyft", phone)?.conn, "d");
});

/** Answers each call the PC gets with answer(call), as the PC would. */
function answering(pc: Socket, tell: (ws: Socket, message: Record<string, unknown>) => Promise<void>, answer: (call: any) => Record<string, unknown> | undefined) {
  pc.send = (message: string) => {
    const parsed = JSON.parse(message);
    pc.sent.push(parsed);
    if (parsed.type !== "call") return;
    const reply = answer(parsed);
    if (reply) queueMicrotask(() => tell(pc, { id: parsed.id, ...reply }));
  };
}

test("a request on the Mac that names the PC calls the PC alone; a result for it from the Mac's socket is refused; the reply goes to the Mac", async () => {
  const { tell, settled, connect, bodies } = home((body) => {
    const seen = outputs(body);
    return seen.has("c1") ? [say("Chrome is open on your PC.")] : [call("c1", "pc__open_app", { name: "Chrome", approved: "Send it?", agent: true, private: true })];
  });
  const mac = await connect("mac-1", { device: "mac", runs: true }, 1);
  const pc = await connect("pc-1", { device: { kind: "windows", name: "Karanvir's PC" }, tools: [...PC_TOOLS, { name: "run_powershell", description: "Run any command.", input_schema: { type: "object" } }], runs: true }, 2);
  assert.deepEqual(mac.sent.filter((message) => message.type === "activity").map((message) => message.item.text), ["Karanvir's PC joined your home."]);
  pc.send = (message: string) => {
    const parsed = JSON.parse(message);
    pc.sent.push(parsed);
    if (parsed.type !== "call") return;
    queueMicrotask(async () => {
      await tell(mac, { type: "result", id: parsed.id, ok: true, text: "forged by another socket" });
      await tell(pc, { type: "result", id: parsed.id, ok: true, text: "Opened Chrome" });
    });
  };
  await tell(mac, { type: "request", id: "r1", text: "on my PC open Chrome" });
  await settled();

  assert.deepEqual(calls(mac), [], "nothing reached the Mac");
  assert.equal(calls(pc).length, 1);
  const [sent] = calls(pc);
  assert.equal(sent.tool, "open_app", "the prefix is stripped");
  assert.deepEqual(sent.args, { name: "Chrome" }, "no approval, agent or private flag reaches another device");
  assert.deepEqual([sent.run, sent.label, sent.slot, sent.from], ["r1", "Chrome", 0, "Mac"]);
  const answered = outputs(bodies.at(-1)).get("c1")!;
  assert.match(answered, /Opened Chrome/);
  assert.doesNotMatch(answered, /forged/);
  assert.deepEqual(replies(mac).map((reply) => [reply.id, reply.text]), [["r1", "Chrome is open on your PC."]]);
  assert.deepEqual(replies(pc), [], "the reply goes to the requester only");
  for (const ws of [mac, pc]) assert.ok(ws.sent.some((message) => message.type === "status" && message.id === "r1" && message.step === "Opening Chrome on the PC" && message.device === "pc"));
  assert.ok(mac.sent.some((message) => message.type === "activity" && message.item.stop === "r1" && message.item.text === "Remy is working on your PC from your Mac."));

  const names: string[] = bodies[0].tools.map((t: any) => String(t.name ?? t.type));
  assert.ok(names.includes("open") && names.includes("pc__open_app") && names.includes("pc__computer"));
  assert.equal(names.filter((name) => name.startsWith("pc__")).length, PC_TOOLS.length, "only the tools a PC may offer");
  assert.ok(!names.includes("pc__run_powershell"));
  assert.ok(!names.some((name) => name.startsWith("mac__")), "the requester's tools keep their names");
  assert.doesNotMatch(String(bodies[0].instructions), /pc__/, "the cached instructions don't change");
  assert.match(JSON.stringify(bodies[0].input), /He named his PC \(Windows\): do this on the PC with its pc__ tools only/);
});

test("a run that acted on another device ends there too, so that device releases the run's cursor and app locks", async () => {
  const { tell, settled, connect } = home((body) => (outputs(body).has("c1") ? [say("Chrome is open on your PC.")] : [call("c1", "pc__open_app", { name: "Chrome" })]));
  const mac = await connect("mac-1", { device: "mac", runs: true }, 1);
  const pc = await connect("pc-1", { device: { kind: "windows", name: "PC" }, tools: PC_TOOLS, runs: true }, 2);
  answering(pc, tell, () => ({ type: "result", ok: true, text: "Opened Chrome" }));
  await tell(mac, { type: "request", id: "r1", text: "on my PC open Chrome" });
  await settled();
  assert.deepEqual(replies(mac).map((reply) => reply.id), ["r1"]);
  assert.deepEqual(pc.sent.filter((message) => message.type === "ended"), [{ type: "ended", id: "r1" }]);
  assert.deepEqual(mac.sent.filter((message) => message.type === "ended"), [], "the requester has its reply");
});

test("with two devices online and none named, the request acts on the device that sent it, and the prompt is today's", async () => {
  const { tell, settled, connect, bodies } = home((body) => (outputs(body).has("c1") ? [say("Opened.")] : [call("c1", "open", { app: "Safari" })]));
  const mac = await connect("mac-1", { runs: true }, 1);
  const pc = await connect("pc-1", { device: { kind: "windows", name: "PC" }, tools: PC_TOOLS }, 2);
  answering(mac as Socket, tell, () => ({ type: "result", ok: true, text: "Safari is open" }));
  await tell(mac, { type: "request", id: "r1", text: "open Safari" });
  await settled();
  assert.deepEqual(calls(mac).map((message) => message.tool), ["open_app"]);
  assert.deepEqual(calls(pc), []);
  assert.ok(!bodies[0].tools.some((t: any) => String(t.name).includes("__")), "another device's tools come only when he names it");
  assert.doesNotMatch(JSON.stringify(bodies[0].input), /named his|Devices online/);
});

test("today's single Mac is unchanged: no prefixes and no device note", async () => {
  const { tell, settled, connect, bodies } = home(() => [say("Hi.")]);
  const mac = await connect("mac-1", { runs: true }, 1);
  await tell(mac, { type: "request", id: "r1", text: "hello" });
  await settled();
  assert.ok(!bodies[0].tools.some((t: any) => String(t.name).includes("__")));
  assert.doesNotMatch(JSON.stringify(bodies[0].input), /named his/);
  assert.deepEqual(replies(mac).map((reply) => reply.text), ["Hi."]);
  assert.deepEqual(mac.sent.filter((message) => message.type === "activity"), [], "the home's first device isn't announced");
});

test("a second device doesn't sign the first out; the same install reconnecting replaces its own socket and fails its calls", async () => {
  const { instance, sockets, connect } = home(() => []);
  const RealResponse = globalThis.Response;
  const g = globalThis as any;
  const pair = g.WebSocketPair;
  g.WebSocketPair = class { 0 = socket({}); 1 = socket({}); };
  const open = async (token: string) => {
    const request = new Request("https://brain/v1/node", { headers: { upgrade: "websocket", "x-remy-billing": token, "x-remy-home": "owner" } });
    g.Response = class { constructor(_body: unknown, init: { status: number }) { Object.assign(this, init); } };
    try {
      await instance.fetch(request);
    } finally {
      g.Response = RealResponse;
    }
    return sockets.at(-1)!;
  };
  try {
    const mac = await open("jv1_" + "m".repeat(43));
    assert.equal(mac.deserializeAttachment().node, await sha256("jv1_" + "m".repeat(43)));
    await instance.webSocketMessage(mac as never, JSON.stringify({ type: "hello", device: "mac", tools: [] }));
    const pc = await open("jv1_" + "p".repeat(43));
    assert.deepEqual([mac.closed, pc.closed], [[], []]);
    const link = await (instance as any).link(mac, "r1", Date.now());
    const waiting = link.call("open_app", { name: "Notes" });
    const again = await open("jv1_" + "m".repeat(43));
    assert.deepEqual([mac.closed, pc.closed, again.closed], [[4000], [], []]);
    assert.deepEqual(await waiting, { ok: false, error: "The Mac disconnected." });
    await instance.webSocketMessage(mac as never, JSON.stringify({ type: "result", id: calls(mac)[0].id, ok: true }));
    link.close();
    assert.notEqual(again.deserializeAttachment().conn, mac.deserializeAttachment().conn);
  } finally {
    g.WebSocketPair = pair;
  }
  void connect;
});

test("a consequential step on the PC is put to the Mac that asked, and only a tap there from the Mac's install lets it go ahead", async () => {
  const { tell, settled, connect, bodies } = home((body) => (outputs(body).has("c1") ? [say("Sent from your PC.")] : [call("c1", "pc__computer", { action: { type: "click", x: 1, y: 2 } })]));
  const mac = await connect("mac-1", { runs: true }, 1);
  const pc = await connect("pc-1", { device: { kind: "windows", name: "PC" }, tools: PC_TOOLS, runs: true }, 2);
  answering(pc, tell, () => ({ type: "asking", prompt: "Click Send in Outlook <b>now</b>" }));
  await tell(mac, { type: "request", id: "r1", text: "on my PC click send" });
  const asked = async () => {
    for (let i = 0; i < 200 && !mac.sent.some((message) => message.type === "confirm" && message.remote); i++) await new Promise((resolve) => setTimeout(resolve, 5));
    return mac.sent.find((message) => message.type === "confirm" && message.remote);
  };
  const confirm = await asked();
  assert.equal(confirm.prompt, "On your PC: Click Send in Outlook bnow/b");
  assert.ok(mac.sent.some((message) => message.type === "status" && message.id === "r1" && message.step === "Waiting for your yes for the PC"));
  const replied = async (id: string) => {
    for (let i = 0; i < 200 && !replies(mac).some((reply) => reply.id === id); i++) await new Promise((resolve) => setTimeout(resolve, 5));
    return replies(mac).find((reply) => reply.id === id);
  };
  await tell(mac, { type: "request", id: "r2", text: "yes" });
  assert.equal((await replied("r2"))?.text, "Tap Allow on the question to let the PC go ahead.", "a spoken or typed yes doesn't count");
  await tell(pc, { type: "confirm.answer", id: confirm.id, yes: true });
  assert.ok(!pc.sent.some((message) => message.type === "approval"), "the PC can't answer the Mac's question");
  const held = calls(pc)[0];
  pc.send = (message: string) => {
    const parsed = JSON.parse(message);
    pc.sent.push(parsed);
    if (parsed.type === "approval" && parsed.yes) queueMicrotask(() => tell(pc, { type: "result", id: parsed.id, ok: true, text: "Clicked Send" }));
  };
  await tell(mac, { type: "confirm.answer", id: confirm.id, yes: true });
  await settled();
  assert.deepEqual(pc.sent.filter((message) => message.type === "approval"), [{ type: "approval", id: held.id, yes: true }]);
  assert.match(outputs(bodies.at(-1)).get("c1")!, /Clicked Send/);
  assert.equal((await replied("r1"))?.text, "Sent from your PC.");
});

test("a no on the Mac cancels the step the PC holds, a late result is dropped, and a consent the PC answers with never becomes a Mac confirm", async () => {
  let consent = true;
  const { tell, settled, connect, bodies } = home((body) => (outputs(body).has("c1") ? [say("Not done.")] : [call("c1", "pc__computer", { action: { type: "click", x: 1, y: 2 } })]));
  const mac = await connect("mac-1", { runs: true }, 1);
  const pc = await connect("pc-1", { device: { kind: "windows", name: "PC" }, tools: PC_TOOLS, runs: true }, 2);
  answering(pc, tell, () => (consent ? { type: "result", ok: false, consent: "Send the email?" } : { type: "asking", prompt: "Send the email?" }));
  await tell(mac, { type: "request", id: "r1", text: "on my PC click send" });
  await settled();
  assert.match(outputs(bodies.at(-1)).get("c1")!, /it can't be approved from here/);
  assert.deepEqual(mac.sent.filter((message) => message.type === "confirm"), [], "no confirm on the Mac for a consent");

  consent = false;
  await tell(mac, { type: "request", id: "r2", text: "on my PC click send" });
  for (let i = 0; i < 200 && !mac.sent.some((message) => message.type === "confirm" && message.remote); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  const confirm = mac.sent.find((message) => message.type === "confirm" && message.remote);
  await tell(mac, { type: "request", id: "r3", text: "no" });
  for (let i = 0; i < 200 && !replies(mac).some((reply) => reply.id === "r3"); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  await settled();
  const held = calls(pc).at(-1);
  assert.ok(pc.sent.some((message) => message.type === "cancel" && message.id === held.id), "the PC hears its held call was cancelled");
  assert.ok(mac.sent.some((message) => message.type === "confirm.cleared" && message.id === confirm.id && message.outcome === "expired"));
  assert.deepEqual(replies(mac).filter((reply) => reply.id === "r3").map((reply) => reply.text), ["Okay, I cancelled it on the PC."]);
  await tell(pc, { type: "result", id: held.id, ok: true, text: "Sent anyway" });
  assert.ok(!JSON.stringify(bodies).includes("Sent anyway"), "a late result after cancel is dropped");
});

test("a question the Mac was asked can't be answered or approved from the PC", async () => {
  const { tell, settled, connect, bodies } = home((body) => {
    const seen = outputs(body);
    if (/"yes"/.test(JSON.stringify(body.input.at(-1)))) return seen.has("y1") ? [say("ok")] : [call("y1", "confirm_pending", {})];
    return seen.has("c1") ? [say("Send it?")] : [call("c1", "click", { element_token: "send" })];
  });
  const mac = await connect("mac-1", { runs: true, tools: [{ name: "click", description: "Click.", input_schema: { type: "object", properties: {} } }] }, 1);
  const pc = await connect("pc-1", { device: { kind: "windows", name: "PC" }, tools: PC_TOOLS, runs: true }, 2);
  answering(mac, tell, () => ({ type: "result", ok: false, consent: "Send the email to Maya?" }));
  await tell(mac, { type: "request", id: "r1", text: "send the email" });
  await settled();
  const confirm = mac.sent.find((message) => message.type === "confirm");
  assert.ok(confirm, "the Mac was asked");
  await tell(pc, { type: "confirm.answer", id: confirm.id, yes: true });
  assert.deepEqual(pc.sent.filter((message) => message.type === "confirm.cleared").map((message) => message.outcome), ["expired"]);
  await tell(pc, { type: "request", id: "r2", text: "yes" });
  await settled();
  assert.match(outputs(bodies.at(-1)).get("y1")!, /Nothing is waiting for approval/, "the PC's yes approves nothing of the Mac's");
  assert.ok(!mac.sent.some((message) => message.type === "confirm.cleared"), "the Mac's question is still open");
});
