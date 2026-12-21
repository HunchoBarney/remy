import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test, type TestContext } from "node:test";
import { OWNER } from "../src/homes.ts";
import { memorySql } from "./sqlite.ts";

registerHooks({
  resolve: (specifier, context, next) => specifier === "cloudflare:workers"
    ? { url: "data:text/javascript,export class DurableObject { constructor(ctx,env){this.ctx=ctx;this.env=env} } export class WorkerEntrypoint {}", shortCircuit: true }
    : next(specifier, context),
});
const { default: worker, Home } = await import("../src/index.ts");

const token = `jv1_${"1".repeat(43)}`;
const events = (t: TestContext) => {
  const log = t.mock.method(console, "error", () => {});
  return () => log.mock.calls.map((call) => JSON.parse(String(call.arguments[0])));
};

function connect(keys: (request: Request) => Promise<Response>) {
  const reached: Request[] = [];
  const env = {
    KEYS_URL: "https://keys.example.test", KEYS: { fetch: keys },
    DIRECTORY: { idFromName: String, get: () => ({ home: async () => OWNER, deviceProof: async () => ({}) }) },
    HOME: { idFromName: String, get: () => ({ fetch: async (request: Request) => { reached.push(request); return new Response("connected"); } }) },
  };
  return { reached, reply: worker.fetch(new Request("https://brain.test/v1/node", { headers: { authorization: `Bearer ${token}` } }), env as never) };
}

test("a sign-in service that never answers gets a time limit and a refusal that says so", { timeout: 5000 }, async (t) => {
  const limits: number[] = [];
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    limits.push(ms);
    return AbortSignal.abort(new DOMException("The operation timed out.", "TimeoutError"));
  });
  const logged = events(t);
  const { reached, reply } = connect((request) => new Promise((_, reject) => {
    const stop = () => reject(request.signal.reason);
    if (request.signal.aborted) stop(); else request.signal.addEventListener("abort", stop);
  }));
  const answer = await Promise.race([reply, new Promise<undefined>((resolve) => setTimeout(resolve, 500))]);
  assert.ok(answer, "the connection was still waiting for the sign-in service");
  assert.equal(answer.status, 503);
  assert.equal(answer.headers.get("x-remy-refused"), "sign_in_timeout");
  assert.match(await answer.text(), /sign-in service didn't answer in time\. Try again/);
  assert.ok(limits.length === 1 && limits[0] <= 10_000);
  assert.deepEqual(reached, []);
  assert.deepEqual(logged(), [{ event: "install_check_failed", error: "TimeoutError" }]);
});

test("a sign-in service that can't be reached refuses the connection, and a healthy one lets it through", async (t) => {
  const logged = events(t);
  const down = connect(async () => { throw new TypeError("private fixture"); });
  assert.equal((await down.reply).status, 503);
  assert.doesNotMatch(JSON.stringify(logged()), /private fixture|jv1_/);
  const up = connect(async () => Response.json({}));
  assert.equal(await (await up.reply).text(), "connected");
  assert.equal(up.reached.length, 1);
});

test("with Remy's own app key refused, the app list, Calendar and Connect blame Remy and log it as Remy's fault", async (t) => {
  const logged = events(t);
  t.mock.method(globalThis, "fetch", async () => Response.json({ error: { message: "Invalid API key: ak_fixture*****", code: 10401, status: 401 } }, { status: 401 }));
  const sent: any[] = [], work: Promise<unknown>[] = [], stored = new Map<string, unknown>();
  const ws = { deserializeAttachment: () => ({ home: OWNER, kind: "mac", node: "mac", conn: "1", keyed: true }), serializeAttachment: () => {},
    send: (message: string) => sent.push(JSON.parse(message)), readyState: 1 };
  const home = new Home({
    getWebSockets: () => [ws], waitUntil: (p: Promise<unknown>) => work.push(p),
    storage: { sql: memorySql(), get: async (key: string) => stored.get(key), put: async (key: string, value: unknown) => { stored.set(key, value); }, delete: async () => {}, setAlarm: async () => {} },
  } as never, { COMPOSIO_API_KEY: "fixture", BRAIN_URL: "https://brain.test", DIRECTORY: { idFromName: String, get: () => ({ callsTake: async () => ({ granted: 1000 }) }) } } as never);
  for (const message of [{ type: "apps.list" }, { type: "calendar.get", from: Date.now(), to: Date.now() + 86_400_000 }, { type: "apps.connect", slug: "notion" }]) {
    await home.webSocketMessage(ws as never, JSON.stringify({ id: message.type, ...message }));
    while (work.length) await work.shift();
    const reply = sent.find((frame) => frame.id === message.type);
    assert.equal(reply?.type, "error", message.type);
    assert.match(reply.error, /a problem on Remy's side, not with your account, so there's nothing to reconnect/, message.type);
    assert.equal(reply.code, "app_service_refused_remy", message.type);
  }
  const faults = logged().filter((entry) => entry.event === "app_service_refused_remy");
  assert.ok(faults.length >= 3 && faults.every((entry) => entry.fault === "remy" && entry.status === 401));
  assert.doesNotMatch(JSON.stringify([logged(), sent]), /ak_fixture/);
});
