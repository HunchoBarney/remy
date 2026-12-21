import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import type { Turn } from "../src/agent.ts";
import type { Calls } from "../src/tools/calls.ts";
import { memorySql } from "./sqlite.ts";

const WORKERS = "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}";
registerHooks({
  resolve: (specifier, context, next) => specifier === "cloudflare:workers"
    ? { url: `data:text/javascript,${encodeURIComponent(WORKERS)}`, shortCircuit: true } : next(specifier, context),
});
const { default: worker, Home, PhoneLine } = await import("../src/index.ts");
const { callTools } = await import("../src/tools/calls.ts");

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
  const calls = { propose: () => new Promise((resolve) => { look = resolve; }), stop: async (id: string) => { stopped.push(id); } };
  const [callForHim] = callTools(calls as unknown as Calls, turn as unknown as Turn) as unknown as { invoke(context: unknown, input: string): Promise<string> }[];
  const said = callForHim.invoke({}, JSON.stringify({ who: "Main Street Hardware", kind: "business", number: "415 736 2150", source_url: "", purpose: "ask", find_out: "", may_share: "" }));
  while (!look) await new Promise((resolve) => setImmediate(resolve));
  live = false;
  look({ call: { id: "c1", state: "starting", who: "Main Street Hardware", number: "+14157362150", purpose: "ask" } });
  assert.equal(await said, "Stopped before calling.");
  assert.deepEqual([stopped, turn.actions], [["c1"], []]);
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
