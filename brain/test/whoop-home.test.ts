import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { afterEach, beforeEach, mock, test } from "node:test";
import { rpcStub } from "./rpc.ts";
import { memorySql } from "./sqlite.ts";
import { night, recovery, StandInWhoop } from "./whoop-server.ts";

const WORKERS = "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }";
registerHooks({
  resolve: (specifier, context, next) => specifier === "cloudflare:workers"
    ? { url: `data:text/javascript,${encodeURIComponent(WORKERS)}`, shortCircuit: true }
    : next(specifier, context),
});
const { default: worker, Home } = await import("../src/index.ts");

const BASE = "https://brain.example.test";
const MAC = "a".repeat(64), OTHER = "b".repeat(64);
/** As his Mac app says hello: it runs in app-only mode. */
const HELLO = { type: "hello", appOnly: true, capabilities: [], device: { kind: "mac", name: "Mac" }, tools: [], time_zone: "UTC" };
const KEYS = { WHOOP_CLIENT_ID: "standin-client", WHOOP_CLIENT_SECRET: "standin-client-secret-".repeat(3) };
const ON = { WHOOP: "on", ...KEYS };
/** Every number the stand-in's night and recovery hold, as WHOOP or as Remy says them. */
const READINGS = /\b(?:441|13860000|5520000|7080000|1980000|91\.4|67\.3|61\.7345|53\.2)\b|"(?:score|hrv|resting|asleep|performance)"/;

const logged: string[] = [];
const realFetch = globalThis.fetch;
beforeEach(() => {
  logged.length = 0;
  for (const level of ["log", "warn", "error"] as const) mock.method(console, level, (...args: unknown[]) => { logged.push(args.map(String).join(" ")); });
});
afterEach(() => { mock.restoreAll(); globalThis.fetch = realFetch; });

function setup(env: Record<string, unknown> = ON, name = "owner") {
  const hub = new StandInWhoop();
  hub.now = Date.now();
  hub.app.redirects = [`${BASE}/v1/whoop/callback`];
  // It ended a minute ago, so it's today's by any clock but one at midnight.
  const sleep = night(hub.now, { ago: 1 / 60 });
  hub.sleeps = [sleep];
  hub.recoveries.set(sleep.cycle_id, recovery(sleep));
  globalThis.fetch = (async (to: string | URL | Request, init: RequestInit = {}) => {
    const url = String(to instanceof Request ? to.url : to);
    assert.ok(url.startsWith("https://api.prod.whoop.com/"), `unexpected request to ${url}`);
    return hub.fetch(url, init);
  }) as typeof fetch;
  const stored = new Map<string, unknown>(), work: Promise<unknown>[] = [], sockets: any[] = [], sql = memorySql();
  const directory = { home: async () => name, kindOf: async (_: string, said: string) => said, milestone: async () => {}, homeInstalls: async () => [], callsTake: async (_h: string, _s: string, count: number) => ({ granted: count }), deviceRemove: async () => "removed", spendCheck: async () => ({ held: 0 }), spendCharge: async () => {} };
  let alarm: number | null = null;
  const home = new Home({
    storage: {
      sql, transactionSync: <T>(run: () => T): T => run(),
      kv: { get: (key: string) => structuredClone(stored.get(key)), put: (key: string, value: unknown) => void stored.set(key, structuredClone(value)) },
      get: async (key: string) => structuredClone(stored.get(key)),
      put: async (key: string | Record<string, unknown>, value?: unknown) => { for (const [k, v] of typeof key === "string" ? [[key, value] as const] : Object.entries(key)) stored.set(k, structuredClone(v)); },
      delete: async (keys: string | string[]) => { for (const key of [keys].flat()) stored.delete(key); },
      setAlarm: async (at: number) => { alarm = at; }, getAlarm: async () => alarm, deleteAlarm: async () => { alarm = null; }, deleteAll: async () => stored.clear(),
    },
    getWebSockets: () => sockets.filter((ws) => !ws.closed.length),
    waitUntil: (p: Promise<unknown>) => work.push(p.catch(() => {})),
  } as never, { BRAIN_URL: BASE, DIRECTORY: { idFromName: String, get: () => directory }, ...env } as never) as any;
  stored.set("homeName", name);
  const connect = (attachment: Record<string, unknown> = {}) => {
    let state: Record<string, unknown> = { home: name, node: MAC, conn: crypto.randomUUID(), kind: "mac", keyed: true, timeZone: "UTC", ...attachment };
    const ws = { sent: [] as any[], closed: [] as number[], readyState: 1, serializeAttachment: (value: any) => { state = structuredClone(value); }, deserializeAttachment: () => structuredClone(state),
      send: (text: string) => ws.sent.push(JSON.parse(text)), close: (code: number) => ws.closed.push(code) };
    sockets.push(ws);
    return ws;
  };
  const settle = async () => { while (work.length) await work.shift(); };
  const say = async (ws: any, message: Record<string, unknown>) => {
    const id = crypto.randomUUID();
    await home.webSocketMessage(ws, JSON.stringify({ id, ...message }));
    await settle();
    return ws.sent.find((frame: any) => frame.id === id);
  };
  const routed = { ...env, DIRECTORY: { idFromName: String, get: () => directory }, HOME: { idFromName: String, get: (id: string) => { assert.equal(id, "owner"); return rpcStub(home); } } };
  const visit = (path: string, init: RequestInit = {}) => worker.fetch(new Request(path.startsWith("http") ? path : `${BASE}${path}`, init), routed as never);
  const tables = () => sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'").toArray().map(({ name }) => String(name));
  /** Everything the home holds: its tables and its keys. */
  const everything = () => JSON.stringify([[...stored], tables().map((table) => sql.exec(`SELECT * FROM "${table}"`).toArray())]);
  return { hub, home, stored, connect, say, settle, visit, tables, everything, get alarm() { return alarm; } };
}
type Setup = ReturnType<typeof setup>;
const offered = (ws: any) => ws.sent.find((frame: any) => frame.type === "features").types.includes("whoop");

/** From Connect on the Mac to a working connection, through the Worker's own pages as a browser would. */
async function signIn(f: Setup, ws: any) {
  const { url } = await f.say(ws, { type: "whoop.connect" });
  const first = await f.visit(url);
  const cookie = first.headers.get("set-cookie")!.split(";")[0];
  const done = await f.visit(f.hub.allow(first.headers.get("location")!), { headers: { cookie } });
  await f.settle();
  return { url, first, done, page: await done.text() };
}

test("off, nothing changes: the pages answer 404, the Mac isn't told, its messages go unanswered and nothing is stored or asked", async () => {
  for (const env of [{}, { WHOOP: "off" }]) {
    const f = setup(env);
    for (const path of ["/v1/whoop/start?ticket=x", "/v1/whoop/callback?code=x&state=y"]) assert.equal((await f.visit(path)).status, 404);
    const ws = f.connect();
    await f.say(ws, HELLO);
    assert.equal(offered(ws), false);
    const count = ws.sent.length;
    for (const type of ["whoop.status", "whoop.connect", "whoop.day", "whoop.disconnect"]) assert.equal(await f.say(ws, { type }), undefined);
    assert.equal(ws.sent.length, count);
    await f.home.alarm();
    assert.deepEqual(f.tables().filter((name) => name.includes("whoop")), []);
    assert.equal(f.hub.calls.length, 0);
  }
});

test("only the owner's Mac on a proven key is offered WHOOP", async () => {
  const f = setup();
  const mac = f.connect();
  await f.say(mac, HELLO);
  assert.equal(offered(mac), true);
  const full = f.connect({ node: "c".repeat(64) });
  await f.say(full, { ...HELLO, appOnly: false });
  assert.equal(offered(full), true);
  assert.equal((await f.say(mac, { type: "whoop.status" })).state, "signed_out");
  await signIn(f, mac);
  for (const attachment of [{ keyed: false, node: OTHER }, { kind: "ios", node: OTHER }]) {
    const ws = f.connect(attachment);
    await f.say(ws, { ...HELLO, device: { kind: (attachment as { kind?: string }).kind ?? "mac", name: "Other" } });
    assert.equal(offered(ws), false, JSON.stringify(attachment));
    for (const type of ["whoop.day", "whoop.connect", "whoop.disconnect"]) assert.notEqual((await f.say(ws, { type }))?.type, type);
    assert.equal(ws.sent.some((frame) => String(frame.type).startsWith("whoop")), false);
  }
  assert.equal((await f.say(mac, { type: "whoop.status" })).state, "connected");
  const tester = setup(ON, "acct_0123456789abcdef0123");
  const ws = tester.connect();
  await tester.say(ws, HELLO);
  assert.equal(offered(ws), false);
  assert.equal(await tester.say(ws, { type: "whoop.connect" }), undefined);
  assert.equal(tester.hub.calls.length, 0);
});

test("connecting from the Mac ends connected, and the pages hold no secret and stay out of caches and frames", async () => {
  const f = setup();
  const mac = f.connect();
  await f.say(mac, HELLO);
  const { url, first, done, page } = await signIn(f, mac);
  assert.ok(url.startsWith(`${BASE}/v1/whoop/start?ticket=`));
  assert.equal(first.status, 303);
  assert.match(first.headers.get("set-cookie")!, /^__Host-remy-whoop=[\w-]{43}; Path=\/; Max-Age=3600; Secure; HttpOnly; SameSite=Lax$/);
  assert.equal(done.status, 200);
  assert.match(page, /WHOOP is connected\./);
  assert.match(done.headers.get("content-security-policy")!, /default-src 'none'.*frame-ancestors 'none'/);
  for (const reply of [first, done]) assert.deepEqual([reply.headers.get("cache-control"), reply.headers.get("referrer-policy")], ["no-store", "no-referrer"]);
  assert.equal(/standin/.test(page), false);
  assert.deepEqual(mac.sent.filter((frame) => frame.type === "whoop").at(-1), { type: "whoop", state: "connected" });
  assert.equal((await f.visit("/v1/whoop/callback?state=made-up&code=x")).status, 400);
  assert.equal((await f.visit("/v1/whoop/start", { method: "POST" })).status, 404);
  assert.equal((await f.visit("/v1/whoop/other")).status, 404);
  const hostile = await f.visit(`/v1/whoop/callback?error=${encodeURIComponent("<script>alert(1)</script>")}&state=x`);
  assert.equal((await hostile.text()).includes("<script>"), false);
});

test("a reading reaches the window that asked, and no storage, log, other window or other frame", async () => {
  const f = setup();
  const mac = f.connect(), second = f.connect({ node: OTHER });
  await f.say(mac, HELLO);
  await f.say(second, HELLO);
  await signIn(f, mac);
  const day = await f.say(mac, { type: "whoop.day" });
  assert.deepEqual([day.state, day.sleep.asleep, day.recovery.score], ["ok", 441, 67]);
  assert.match(JSON.stringify(day), READINGS);
  await f.say(mac, { type: "feed.get" });
  await f.say(mac, { type: "history.get" });
  await f.say(mac, { type: "did.get" });
  await f.home.alarm();
  await f.settle();
  assert.doesNotMatch(f.everything(), READINGS);
  assert.doesNotMatch(logged.join("\n"), READINGS);
  assert.doesNotMatch(f.everything() + logged.join("\n"), /(?:access|refresh|code)_standin/);
  assert.doesNotMatch(JSON.stringify([second.sent, mac.sent.filter((frame) => frame !== day)]), READINGS);
});

test("a Mac that signed out while WHOOP answered isn't sent the reading", async () => {
  const f = setup();
  const mac = f.connect();
  await f.say(mac, HELLO);
  await signIn(f, mac);
  f.hub.hold = async (path) => { if (path.endsWith("/recovery")) mac.closed.push(1006); };
  assert.equal(await f.say(mac, { type: "whoop.day" }), undefined);
});

test("a disconnect WHOOP didn't confirm is finished by the home's alarm, also once the switch is off", async () => {
  for (const off of [false, true]) {
    const f = setup();
    const mac = f.connect();
    await f.say(mac, HELLO);
    await signIn(f, mac);
    f.hub.fault = (method) => method === "DELETE" ? { status: 500 } : undefined;
    assert.equal((await f.say(mac, { type: "whoop.disconnect" })).state, "unconfirmed");
    assert.ok(f.alarm! <= Date.now() + 5 * 60_000);
    f.hub.fault = () => undefined;
    if (off) f.home.env = { ...f.home.env, WHOOP: undefined };
    const at = Date.now() + 6 * 60_000;
    mock.method(Date, "now", () => at);
    await f.home.alarm();
    await f.settle();
    assert.equal(f.hub.signedIn, false);
    if (!off) assert.deepEqual(mac.sent.filter((frame) => frame.type === "whoop").at(-1), { type: "whoop", state: "signed_out" });
  }
});

test("wiping the home ends the sign-in at WHOOP, and waits until WHOOP has", async () => {
  const f = setup();
  const mac = f.connect();
  await f.say(mac, HELLO);
  await signIn(f, mac);
  f.hub.fault = (method) => method === "DELETE" ? { status: 500 } : undefined;
  await assert.rejects(f.home.wipe("owner"), /WHOOP sign-in not revoked yet/);
  f.hub.fault = () => undefined;
  await f.home.wipe("owner");
  assert.equal(f.hub.signedIn, false);
});

test("a disconnect left waiting when a secret goes missing doesn't wake the home over and over", async () => {
  for (const gone of [{ WHOOP_CLIENT_ID: undefined }, { WHOOP_CLIENT_SECRET: undefined }, { WHOOP_CLIENT_ID: undefined, WHOOP: undefined }]) {
    const f = setup();
    const mac = f.connect();
    await f.say(mac, HELLO);
    await signIn(f, mac);
    f.hub.fault = (method) => method === "DELETE" ? { status: 500 } : undefined;
    await f.say(mac, { type: "whoop.disconnect" });
    f.home.env = { ...f.home.env, ...gone };
    f.home.whoopLink = undefined;
    const at = Date.now() + 6 * 60_000;
    mock.method(Date, "now", () => at);
    await f.home.alarm();
    await f.settle();
    assert.ok(f.alarm! > at, JSON.stringify(gone));
    await assert.rejects(f.home.wipe("owner"), /WHOOP sign-in not revoked yet/);
    mock.restoreAll();
  }
});

test("wiping the home during a sign-in waits for WHOOP's answer and ends that sign-in too", async () => {
  const f = setup();
  const mac = f.connect();
  await f.say(mac, HELLO);
  const { url } = await f.say(mac, { type: "whoop.connect" });
  const first = await f.visit(url);
  let open = () => {};
  const wait = new Promise<void>((done) => { open = done; });
  f.hub.hold = (path) => path.endsWith("/token") ? wait : undefined;
  const coming = f.visit(f.hub.allow(first.headers.get("location")!), { headers: { cookie: first.headers.get("set-cookie")!.split(";")[0] } });
  while (!f.hub.seen("/token")) await new Promise((done) => setTimeout(done));
  let over = false;
  const wiped = f.home.wipe("owner").then(() => { over = true; });
  await new Promise((done) => setTimeout(done, 20));
  assert.equal(over, false, "nothing is deleted while WHOOP may be signing him in");
  open();
  await wiped;
  assert.match(await (await coming).text(), /was disconnected/);
  assert.equal(f.hub.signedIn, false);
});
