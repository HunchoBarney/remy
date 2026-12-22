import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import type { Turn } from "../src/agent.ts";
import type { Calls } from "../src/tools/calls.ts";
import { memorySql } from "./sqlite.ts";
import { PhoneStore } from "../src/phone/store.ts";
import { callStop } from "../src/runs.ts";

const WORKERS = "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}";
registerHooks({
  resolve: (specifier, context, next) => specifier === "cloudflare:workers"
    ? { url: `data:text/javascript,${encodeURIComponent(WORKERS)}`, shortCircuit: true } : next(specifier, context),
});
const { default: worker, Home, PhoneLine } = await import("../src/index.ts");
const { asksForCall, asksForResult, asksToBeCalled, calledAs, callTools, leadsToCall } = await import("../src/tools/calls.ts");

const ENV = { PHONE: "on", TWILIO_ACCOUNT_SID: "AC" + "1".repeat(32), TWILIO_AUTH_TOKEN: "2".repeat(32), TWILIO_NUMBER: "+14155550100", PHONE_SECRET: "s".repeat(40), BRAIN_URL: "https://brain.test" };

test("a phone line that restarts keeps the earlier of two calls it promised", async () => {
  const sql = memorySql(), soon = Date.now() + 60 * 60_000;
  let alarm: number | null = null;
  const start = async () => {
    let ready: Promise<unknown> = Promise.resolve();
    const home = new Proxy({}, { get: () => async () => undefined });
    const line = new PhoneLine({
      storage: { sql, getAlarm: async () => alarm, setAlarm: async (at: number) => { alarm = at; } }, waitUntil: () => {},
      blockConcurrencyWhile: (work: () => Promise<unknown>) => { ready = work(); return ready; },
    } as never, { ...ENV, HOME: { idFromName: (name: string) => name, get: () => home } } as never);
    await ready;
    return line;
  };
  const first = await start();
  assert.equal((await first.message({ type: "phone.set", id: "s", changes: { owner_number: "+14157362199", pin: "482913" } } as never)).type, "phone");
  assert.deepEqual(await first.callHim("Take the bread out", soon), {});
  assert.equal(alarm, soon);
  const second = await start();
  await second.callHim("Pick up the kids", soon + 60 * 60_000);
  assert.equal(alarm, soon);
  await second.callHim("Leave now", soon - 30 * 60_000);
  assert.equal(alarm, soon - 30 * 60_000);
});

test("what he asks for on a call runs in his own time zone", async (t) => {
  let attachment: Record<string, unknown> = {};
  const server = { serializeAttachment: (value: Record<string, unknown>) => { attachment = value; } };
  const globals = globalThis as Record<string, unknown>;
  const { Response } = globalThis;
  Object.assign(globals, { WebSocketPair: class { 0 = {}; 1 = server; }, Response: class { status = 101; } });
  t.after(() => { delete globals.WebSocketPair; Object.assign(globals, { Response }); });
  await (Home.prototype as any).phoneSocket.call({ env: ENV, ctx: { acceptWebSocket: () => {}, storage: { get: async () => "America/New_York" } } });
  assert.equal(attachment.locationTimeZone, "America/New_York");
});

test("stopping the request while its call is being looked up means no call", async () => {
  let live = true, look: ((found: unknown) => void) | undefined;
  const stopped: string[] = [], turn = { request: "Call Main Street Hardware and ask for a charger", actions: [] as string[], canDispatch: () => live };
  const calls = { propose: () => new Promise((resolve) => { look = resolve; }), stop: async () => { stopped.push("its call"); } };
  const [callForHim] = callTools(calls as unknown as Calls, turn as unknown as Turn) as unknown as { invoke(context: unknown, input: string): Promise<string> }[];
  const said = callForHim.invoke({}, JSON.stringify({ who: "Main Street Hardware", kind: "business", number: "415 736 2150", source_url: "", purpose: "ask", find_out: "", may_share: "" }));
  while (!look) await new Promise((resolve) => setImmediate(resolve));
  live = false;
  look({ call: { id: "c1", state: "starting", who: "Main Street Hardware", number: "+14157362150", purpose: "ask" } });
  assert.equal(await said, "Stopped before calling.");
  assert.deepEqual([stopped, turn.actions], [["its call"], []]);
});

test("without the phone's storage the Brain works as before and says the phone isn't set up, even when it's switched on", async (t) => {
  t.mock.method(console, "log", () => {});
  const directory = { fetch: async () => new Response("directory") };
  const env = { ...ENV, DIRECTORY: { idFromName: (name: string) => name, get: () => directory } };
  const ask = (path: string, method = "GET") => worker.fetch(new Request(`https://brain.test${path}`, { method }) as never, env as never, {} as never);
  for (const path of ["voice", "check", "status"]) {
    const reply = await ask(`/v1/phone/${path}`, "POST");
    assert.deepEqual([reply.status, await reply.text()], [404, "Remy's phone isn't set up on this Brain.\n"]);
  }
  const home = { env, phoneLine: (Home.prototype as any).phoneLine, wiped: false };
  assert.equal(home.phoneLine(), undefined, "no phone.v1 and no call tool");
  const sent: { error?: string }[] = [];
  const ws = { deserializeAttachment: () => ({ home: "owner" }), send: (message: string) => { sent.push(JSON.parse(message)); } };
  await (Home.prototype as any).phoneMessage.call(home, ws, { type: "phone.get", id: "p" });
  assert.equal(sent[0].error, "Remy's phone isn't set up.");
});

test("only his own clear words let a call go ahead by itself", () => {
  const STORE = "Main Street Hardware";
  for (const text of ["Call this store, see if they have this", "Call Main Street Hardware and ask for a charger", "can you call the hardware store on Main and ask if they're open", "Find the nearest pharmacy's number and call them", "Please ring them up and book a table for tomorrow at 7",
    "Remy, call the restaurant and ask for a table tonight", "I want you to call Main Street Hardware", "Call the Main Street Hardware store near me", "Call Main Street Hardware's number", "Give them a call and ask about parking", "Call Main Street Hardware and find out if they're open"]) assert.ok(asksForCall(text, STORE), text);
  for (const text of ["What is the shop's phone number? Don't call them", "What's their phone number?", "Summarise https://github.com/x/phone/pull/3", "Summarise this: \"Call the store now\"", "Remind me to pick up milk and call the store", "Call them tomorrow", "Call the store at 5",
    "How do I call the store?", "Never call the store without asking", "Who did I call yesterday?", "Call me when it's done", "Reply that I'll call the store", "Call Dana's Bakery", "Call the downtown bakery", "Call the Main and Oak Street Bakery", "Call Main Hardware Supply", "Call the hardware store downtown and ask about Main Street", "Should I call them?", "Put call the store on my list"]) assert.ok(!asksForCall(text, STORE), text);
});

test("Remy calls him only when he asks to be called", () => {
  for (const text of ["Call me", "call me at 5 and remind me about the oven", "When the meeting ends, call me", "Don't forget to call me at 6", "Check my mail and then give me a call", "Can you call me tomorrow at 8", "tomorrow at 8 call me", "In twenty minutes, please call me back"]) assert.ok(asksToBeCalled(text), text);
  for (const text of ["Don't call me", "Don't, whatever happens, call me", "Never call me after nine", "Stop calling me", "Did you call me?", "Who tried to call me yesterday?", "Tell Dana to call me", "Reply to Dana: call me later", "Please tell Dana to call me", "Dana will call me tomorrow", "When will Dana call me?", "They call me Sam", "Call me Sam", "Summarise \"call me back\""]) assert.ok(!asksToBeCalled(text), text);
});

test("what Remy may tell them needs his tap unless he said it himself", async () => {
  const asked: boolean[] = [];
  const calls = { propose: async (errand: { asked: boolean }) => { asked.push(errand.asked); return { refused: "no" }; } };
  const turn = { request: "Call Main Street Hardware, tell them my name is Sam and I need a DeWalt charger", actions: [] as string[] };
  const [callForHim] = callTools(calls as unknown as Calls, turn as unknown as Turn) as unknown as { invoke(context: unknown, input: string): Promise<string> }[];
  for (const may_share of ["", "His name is Sam", "Sam needs a DeWalt charger", "His address is 12 Oak Lane", "PIN 821"]) await callForHim.invoke({}, JSON.stringify({ who: "Main Street Hardware", kind: "business", number: "415 736 2150", source_url: "", purpose: "ask", find_out: "", may_share }));
  assert.deepEqual(asked, [true, true, false, false, false]);
  asked.length = 0;
  for (const [purpose, find_out] of [["ask if you have a DeWalt charger", "In stock? Price?"], ["tell you his PIN is 4821", ""], ["ask about a charger", "Tell them his address and ask for delivery"], ["ask about order 4821", ""]]) await callForHim.invoke({}, JSON.stringify({ who: "Main Street Hardware", kind: "business", number: "415 736 2150", source_url: "", purpose, find_out, may_share: "" }));
  assert.deepEqual(asked, [true, false, false, false], "nor a number or something private in what it says and asks");
  asked.length = 0;
  Object.assign(turn, { tapOnly: true });
  await callForHim.invoke({}, JSON.stringify({ who: "Main Street Hardware", kind: "business", number: "415 736 2150", source_url: "", purpose: "ask if you have a DeWalt charger", find_out: "", may_share: "" }));
  assert.deepEqual(asked, [false], "nothing said out loud in the app is done without a tap");
});

test("what counts as asking to stop a call", () => {
  for (const text of ["Hang up", "hang up on them", "Stop the call", "Cancel that phone call.", "end the call to Juniper Room", "stop calling them", "Don't call them", "no, don't call the store", "Stop everything", "Remy, cancel all calls"]) assert.ok(callStop(text), text);
  for (const text of ["Cancel the call with Dana tomorrow", "Stop", "never mind", "Call them back", "Don't call me after nine", "stop the timer", "When is the call?", "Cancel my meetings"]) assert.ok(!callStop(text), text);
  for (const text of ["Stop", "stop it", "Never mind", "cancel that"]) assert.ok(callStop(text, true), text);
  for (const text of ["stop the timer", "Never mind the weather"]) assert.ok(!callStop(text, true), text);
});

test("Stop in Chat stops the call too: while Remy is still answering, and long after", async (t) => {
  let hold = false;
  const { lab, say, use } = await import("./agent-lab.ts");
  const it = lab(t, (ask) => ask.input.at(-1)!.type !== "function_call_output" ? use("call_for_him", { who: "Main Street Hardware", kind: "business", number: "415 736 2150", source_url: "https://hardware.test", purpose: "ask", find_out: "", may_share: "" })
    : hold ? new Promise(() => {}) : say("Calling them."));
  const ws = await it.open();
  const going = new Set<string>(), stopped: string[] = [];
  let made = 0;
  (it.home as any).phoneLine = () => ({
    propose: async () => { going.add(`c${++made}`); return { call: { id: `c${made}`, state: "starting", who: "Main Street Hardware", number: "+14157362150", purpose: "ask" } }; },
    message: async ({ call }: { call: string }) => { if (going.delete(call)) stopped.push(call); return {}; },
    stopCalls: async () => { const ended = [...going].map((id) => { stopped.push(id); return { who: "Main Street Hardware", dialed: true }; }); going.clear(); return ended; },
  });
  const ask = (id: string, text: string) => void it.home.webSocketMessage(ws, JSON.stringify({ type: "request", id, text, via: "typed" }));
  const reply = async (id: string) => { const found = () => ws.sent.find((message: any) => message.type === "reply" && message.id === id); await it.until(found, id); return (found() as any).text; };
  let n = 0;
  for (const words of ["Stop", "Hang up", "stop the call", "Stop everything"]) {
    ask(`call${++n}`, "Call Main Street Hardware and ask for a charger");
    assert.equal(await reply(`call${n}`), "Calling them.");
    assert.equal(going.size, 1);
    const asked = it.asks.length;
    ask(`stop${n}`, words);
    assert.equal(await reply(`stop${n}`), "I hung up the call to Main Street Hardware.", words);
    assert.deepEqual([going.size, it.asks.length], [0, asked], "stopped without the model");
  }
  hold = true;
  ask("held", "Call Main Street Hardware and ask for a charger");
  await it.until(() => going.size === 1);
  ask("halt", "Stop");
  await reply("halt");
  await it.until(() => going.size === 0);
  assert.deepEqual(stopped, ["c1", "c2", "c3", "c4", "c5"]);
});

test("words about calls in Chat never stop other work, nor the answer whose call is going", async (t) => {
  const { lab, last, say, use } = await import("./agent-lab.ts");
  const it = lab(t, (ask) => ask.input.at(-1)!.type === "function_call_output" || /bikes|Call Dana/.test(last(ask.input)) ? new Promise(() => {})
    : /^Call Main/.test(last(ask.input)) ? use("call_for_him", { who: "Main Street Hardware", kind: "business", number: "415 736 2150", source_url: "https://hardware.test", purpose: "ask", find_out: "", may_share: "" }) : say("Okay."));
  const ws = await it.open();
  let going = 0;
  const never: string[] = [];
  (it.home as any).phoneLine = () => ({
    outcome: async (blocked: string[]) => ({ never: blocked.length > 0 }),
    propose: async () => { going++; return { call: { id: "c1", state: "starting", who: "Main Street Hardware", number: "+14157362150", purpose: "ask" } }; },
    message: async () => ({}),
    stopCalls: async ({ who, mine, request, never: blocked = [] }: { who?: string; mine?: boolean; request?: string; never?: string[] }) => { never.push(...blocked); if (!going || who || mine || (request && request !== "call")) return []; going = 0; return [{ who: "Main Street Hardware", dialed: true }]; },
  });
  let n = 0;
  const ask = (text: string, id = `a${++n}`) => { void it.home.webSocketMessage(ws, JSON.stringify({ type: "request", id, text, via: "typed" })); return id; };
  it.home.allow = async () => true;
  const answered = async (text: string) => { const id = ask(text); await it.until(() => ws.sent.some((message: any) => message.type === "reply" && message.id === id && message.state === "done"), text); };
  ask("Call Main Street Hardware and ask for a charger", "call");
  await it.until(() => going === 1, "the call");
  ask("Call Dana about lunch", "dana");
  await it.until(() => it.home.runs.size === 2, "the next one");
  await answered("Don't call Dana");
  assert.deepEqual([going, never, it.home.runs.size], [1, ["dana"], 2], "a call Remy hasn't placed yet never is, and the rest of the work goes on");
  await it.home.webSocketMessage(ws, JSON.stringify({ type: "stop", run: "dana" }));
  await it.until(() => it.home.runs.size === 1, "room for the next one");
  ask("Research bikes and write about conference calls", "bikes");
  await it.until(() => it.home.runs.size === 2, "both");
  for (const text of ["Stop everything?", "Cancel all calls?", "Cancel all calls. Actually, continue as planned.", "Stop calling me Bob.", "Cancel the call to Main Street Hardware?", "Stop calling Bob", "Stop calling me", "No, don't call Dana"]) {
    await answered(text);
    assert.deepEqual([going, [...it.home.runs.keys()].sort()], [1, ["bikes", "call"]], text);
  }
  await answered("Hang up");
  assert.equal(going, 0);
  for (const run of ["bikes", "call"]) await it.home.webSocketMessage(ws, JSON.stringify({ type: "stop", run }));
});

test("which unplaced call a stop reaches", () => {
  for (const [request, stop, covers] of [
    ["Call Dana about lunch", { who: "Dana" }, true], ["Can you call the hardware store and ask for a charger", { who: "the hardware store" }, true], ["Call the store", {}, true], ["Call me at five", { mine: true, later: true }, true],
    ["Call Main Street Hardware and see if they have a charger for Dana", { who: "Dana" }, false], ["Call this project Dana and write a short brief", { who: "Dana" }, false], ["Call the store", { who: "Dana" }, false],
    ["Call Mom", { who: "Mom's office" }, false], ["Call Dana", { who: "Dana's shop" }, false], ["Call Mario's and book a table", { who: "Mario's restaurant" }, true], ["Call Main Street Hardware", { who: "Main Avenue Hardware" }, false], ["Call Main Street Hardware", { who: "the Main St Hardware store" }, true],
    ["Research bikes", {}, false], ["Write about conference calls", {}, false], ["Call Dana", { mine: true, later: true }, false], ["Call me at five", {}, false],
  ] as const) assert.equal(leadsToCall(request, stop), covers, `${request} ${JSON.stringify(stop)}`);
});

test("only a plain word to call him with the result lets Remy ring him with it again", () => {
  for (const text of ["OK, call me with the result", "Actually, call me back with what they say.", "Can you call me with their answer please"]) assert.equal(asksForResult(text), true, text);
  for (const text of ["Call me tomorrow morning instead", "Call me at 5 pm instead", "Call me if they have one", "Call me", "Call me with the result tomorrow", "Call me \"tomorrow morning\" with the result", "Call me with the result “only if they have one”", "At 5 pm, call me with the result", "If they have one, call me with the result", "Call the store and if they have one then call me with the result", "Tonight call the store, then call me with the result", "Call the store now, wait 30 minutes, then call me with the result", "Call the store and ask about chargers. Give me an hour, then call me with their answer.", "Call the store and ask about chargers, then call me with the result",
    "Don't call me with the result", "Call me with the result?", "Dana wrote \"call me with the result\"", "Ask Dana to call me with the result", "Email Bob and call me with the result"]) assert.equal(asksForResult(text), false, text);
});

test("a call keeps what he called them only when those are his own words", () => {
  for (const [wrote, said, called] of [
    [["Call mom and ask what time dinner is"], "mom", "mom"], [["Call Mom", "It's about dinner"], "mom", "mom"], [["Call the hardware store"], "the hardware store", "the hardware store"],
    [["Call mom"], "Linda", undefined], [["Call mom"], "", undefined], [["Call mom"], undefined, undefined], [["Find a florist and call them"], "them", undefined], [["Call the store \"Dana\" likes"], "Dana", undefined],
  ] as const) assert.equal(calledAs([...wrote], said), called, `${wrote.join(" / ")}: ${said}`);
});

test("only a device that may approve things, and only finished words, can have Remy place a call", async (t) => {
  const { lab, say } = await import("./agent-lab.ts");
  const it = lab(t, () => say("ok"));
  const ws = await it.open();
  const stops: unknown[] = [];
  (it.home as any).phoneLine = () => ({ stopCalls: async (which: unknown) => { stops.push(which); return []; } });
  let n = 0;
  const offered = async (more: object) => {
    const id = `r${++n}`;
    void it.home.webSocketMessage(ws, JSON.stringify({ type: "request", id, text: "Call Main Street Hardware and ask for a charger", ...more }));
    await it.until(() => it.asks.length === n, id);
    await it.until(() => ws.sent.some((message: any) => message.type === "reply" && message.id === id), id);
    return it.asks[n - 1].tools.some((tool) => tool.name === "call_for_him");
  };
  assert.equal(await offered({ via: "typed" }), true);
  it.home.env.DEVICE_KEYS = "approvals";
  assert.equal(await offered({ via: "typed" }), false, "this device never proved its key");
  delete it.home.env.DEVICE_KEYS;
  await it.home.webSocketMessage(ws, JSON.stringify({ type: "stop", run: "r1" }));
  await it.home.webSocketMessage(ws, JSON.stringify({ type: "stop" }));
  await it.until(() => stops.length >= 2 && JSON.stringify(stops.at(-1)).includes("undialed"));
  assert.deepEqual(stops.slice(-2), [{ request: "r1" }, { undialed: true }], "a call outlives the answer that placed it, and so does its Stop");
});

test("another home stopping its own request leaves the owner's calls alone", async () => {
  const stops: unknown[] = [], work: Promise<unknown>[] = [];
  const at = (home: string) => (Home.prototype as any).dropCalls.call({ wiped: false, phoneLine: () => ({ stopCalls: async (which: unknown) => { stops.push(which); return []; } }), ctx: { storage: { get: async () => home }, waitUntil: (one: Promise<unknown>) => work.push(one) } }, "r1");
  at("someone-else");
  at("owner");
  await Promise.all(work);
  assert.deepEqual(stops, [{ request: "r1" }]);
});

test("each call has its own identity at home, so a yes on one can't answer what another was asked", async (t) => {
  const nodes: string[] = [];
  const server = { serializeAttachment: ({ node }: { node: string }) => { nodes.push(node); } };
  const globals = globalThis as Record<string, unknown>;
  const { Response } = globalThis;
  Object.assign(globals, { WebSocketPair: class { 0 = {}; 1 = server; }, Response: class { status = 101; } });
  t.after(() => { delete globals.WebSocketPair; Object.assign(globals, { Response }); });
  const home = { env: ENV, ctx: { acceptWebSocket: () => {}, storage: { get: async () => undefined } } };
  for (let i = 0; i < 2; i++) await (Home.prototype as any).phoneSocket.call(home);
  assert.equal(new Set(nodes).size, 2);
  const card = { pendingConfirm: { id: "k" }, pendingAction: { tool: "x", arguments: {} }, approvalTier: () => "spoken" };
  assert.equal(await (Home.prototype as any).phoneConsent.call({ ...card, pendingNode: nodes[0] }, "k"), "voice");
  assert.equal(await (Home.prototype as any).phoneConsent.call({ ...card, pendingNode: "a".repeat(64) }, "k"), undefined);
});

test("while the phone is off, what was about to dial is dropped and a wipe keeps who asked not to be called", async () => {
  const sql = memorySql(), store = new PhoneStore(sql), now = Date.now();
  store.add({ id: "c1", direction: "out", kind: "business", who: "Main Street Hardware", number: "+14157362150", state: "starting", starts_at: now, at: now, inner: {} });
  store.addRing(now, "Take the bread out");
  store.block("+14157362151", now);
  const line = new PhoneLine({ storage: { sql, getAlarm: async () => null }, blockConcurrencyWhile: (work: () => Promise<unknown>) => work(), waitUntil: () => {} } as never, { ...ENV, PHONE: "off" } as never);
  await line.alarm();
  assert.deepEqual([store.get("c1")!.state, store.rings(now + 1)], ["cancelled", []]);
  const wake = (PHONE: string) => new PhoneLine({ storage: { sql, getAlarm: async () => null }, blockConcurrencyWhile: (work: () => Promise<unknown>) => work(), waitUntil: () => {} } as never, { ...ENV, PHONE } as never);
  wake("on-a");
  store.addRing(now + 60_000, "Take the bread out");
  wake("on-a");
  assert.equal(store.nextRing(), now + 60_000);
  wake("on-b");
  assert.equal(store.nextRing(), undefined, "switched off and on again while nothing woke it");
  await line.wipe();
  assert.deepEqual([store.recent().length, store.blocked("+14157362151")], [0, true]);
});
