import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { memorySql } from "./sqlite.ts";

/** Workers refuses a WebSocket attachment over 16 KB; his Mac's hello, with its computer tools, is about 62 KB. */
const ATTACHMENT_LIMIT = 16_384;

const WORKERS = "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }";
registerHooks({
  resolve: (specifier, context, next) => specifier === "cloudflare:workers"
    ? { url: `data:text/javascript,${encodeURIComponent(WORKERS)}`, shortCircuit: true }
    : next(specifier, context),
});
const { Home } = await import("../src/index.ts");

test("a hello bigger than a WebSocket attachment keeps its tools and readies the node", async () => {
  const stored = new Map<string, unknown>();
  const ctx = {
    storage: {
      sql: memorySql(),
      get: async (key: string) => structuredClone(stored.get(key)),
      put: async (key: string, value: unknown) => { stored.set(key, structuredClone(value)); },
    },
    getWebSockets: () => [],
    waitUntil: () => {},
  };
  let attachment: unknown = { home: "owner" };
  const sent: string[] = [];
  const ws = {
    serializeAttachment(value: unknown) {
      const size = new TextEncoder().encode(JSON.stringify(value)).length;
      if (size > ATTACHMENT_LIMIT) throw new Error(`A WebSocket 'attachment' cannot be larger than ${ATTACHMENT_LIMIT} bytes.'attachment' was ${size} bytes.`);
      attachment = structuredClone(value);
    },
    deserializeAttachment: () => structuredClone(attachment),
    send: (message: string) => { sent.push(message); },
  };
  const tools = Array.from({ length: 40 }, (_, i) => ({ name: `tool_${i}`, description: "x".repeat(1_500), parameters: { type: "object", properties: {} } }));
  assert.ok(JSON.stringify(tools).length > 60_000);

  const home = new Home(ctx as never, {} as never);
  await home.webSocketMessage(ws as never, JSON.stringify({ type: "hello", device: "mac", tools, time_zone: "America/Los_Angeles", screen: true }));

  assert.deepEqual(sent, [JSON.stringify({ type: "ready" }), JSON.stringify({ type: "features", types: ["feed.detail", "event.rsvp", "suggestion.feedback", "run.review", "usage.get", "eyes", "eyes.buttons", "tv"] }), JSON.stringify({ type: "quick", items: [] })]);
  const link = await (home as unknown as { link(ws: unknown, id: string, started: number): Promise<{ device: string; tools: unknown[]; screen: boolean; close(): void }> }).link(ws, "r1", Date.now());
  link.close();
  assert.equal(link.device, "mac");
  assert.equal(link.screen, true);
  assert.deepEqual(link.tools, tools);
  assert.equal((attachment as { home?: string }).home, "owner");
});

test("each status names its request and start, and a step repeated three times with the same arguments reads as stuck", async () => {
  const stored = new Map<string, unknown>();
  const ctx = { storage: { sql: memorySql(), get: async (key: string) => stored.get(key), put: async (key: string, value: unknown) => { stored.set(key, value); } } };
  const sent: any[] = [];
  const ws = { serializeAttachment() {}, deserializeAttachment: () => ({ home: "owner" }), send: (message: string) => { sent.push(JSON.parse(message)); } };
  const home = new Home(ctx as never, {} as never);
  const link = await (home as unknown as { link(ws: unknown, id: string, started: number): Promise<any> }).link(ws, "r1", 1000);
  const acting = { state: "acting", device: "mac", app: "Mail", step: "Clicking Send" };
  link.status(acting);
  assert.deepEqual(sent.pop(), { type: "status", ...acting, id: "r1", started_at: 1000 });
  const calls = [1, 2, 3].map(() => link.call("click", { x: 10, y: 20 }));
  link.status(acting);
  assert.deepEqual(sent.pop(), { type: "status", ...acting, id: "r1", started_at: 1000, stuck: "Repeating clicking Send without getting anywhere, trying another way" });
  link.call("type", { text: "hi" });
  link.status({ ...acting, step: "Typing" });
  assert.equal(sent.pop().stuck, undefined);
  for (const call of sent.filter((message) => message.type === "call")) await home.webSocketMessage(ws as never, JSON.stringify({ type: "result", id: call.id, ok: true }));
  await Promise.all(calls);
  link.close();
});

test("KAR-381: waiting for his yes never reads as stuck, so a run isn't told to route around a question he declined or left", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1000 });
  const stored = new Map<string, unknown>();
  const ctx = { storage: { sql: memorySql(), get: async (key: string) => stored.get(key), put: async (key: string, value: unknown) => { stored.set(key, value); } } };
  const sent: any[] = [];
  const ws = { serializeAttachment() {}, deserializeAttachment: () => ({ home: "owner" }), send: (message: string) => { sent.push(JSON.parse(message)); } };
  const home = new Home(ctx as never, {} as never);
  const run = { id: "r1", asking: false, turn: { abort: new AbortController() } };
  (home as any).runs.set("r1", run);
  const link = await (home as unknown as { link(ws: unknown, id: string, started: number): Promise<any> }).link(ws, "r1", 1000);
  link.status({ state: "acting", device: "mac", app: "Mail", step: "Clicking Send" });
  const pending = link.call("click", { x: 10, y: 20 });
  const call = sent.find((message) => message.type === "call");
  await home.webSocketMessage(ws as never, JSON.stringify({ type: "asking", id: call.id, prompt: "Send it?" }));
  assert.equal(run.asking, true);
  t.mock.timers.tick(150_000);
  assert.equal(link.stuck(), undefined, "a question waiting on him is not a stall");
  await home.webSocketMessage(ws as never, JSON.stringify({ type: "result", id: call.id, ok: false, error: "declined" }));
  await pending;
  assert.equal(link.stuck(), undefined, "his no doesn't leave a stuck note for the next model call");
  t.mock.timers.tick(150_000);
  assert.match(link.stuck(), /^No progress/, "a real stall after the question still reads as stuck");
  link.close();
});

test("JARA-139-11: a connection whose install jarvis-keys has since revoked is closed on its next message, and runs nothing", async () => {
  const stored = new Map<string, unknown>();
  const ctx = { storage: { sql: memorySql(), get: async (key: string) => stored.get(key), put: async (key: string, value: unknown) => { stored.set(key, value); } }, getWebSockets: () => [], waitUntil: () => {} };
  let status = 200;
  const asked: string[] = [];
  const KEYS = { fetch: async (request: Request) => { asked.push(new URL(request.url).pathname); return new Response("{}", { status }); } };
  const minute = 60 * 1000;
  let attachment: Record<string, unknown> = { home: `acct_${"1".repeat(20)}`, install: "jv1_x", checked: Date.now() - minute };
  const closed: number[] = [];
  const sent: any[] = [];
  const ws = {
    serializeAttachment: (value: Record<string, unknown>) => { attachment = structuredClone(value); },
    deserializeAttachment: () => structuredClone(attachment),
    send: (message: string) => { sent.push(JSON.parse(message)); },
    close: (code: number) => { closed.push(code); },
  };
  let bound: string | null = `acct_${"1".repeat(20)}`;
  const DIRECTORY = { idFromName: (name: string) => name, get: () => ({ home: async () => bound }) };
  const home = new Home(ctx as never, { KEYS, KEYS_URL: "https://keys", DIRECTORY } as never);
  await home.webSocketMessage(ws as never, JSON.stringify({ type: "quick.pin", id: "q1", text: "weather", pinned: true }));
  assert.deepEqual(asked, [], "checked a minute ago, so not asked again");
  attachment.checked = Date.now() - 6 * minute;
  await home.webSocketMessage(ws as never, JSON.stringify({ type: "quick.pin", id: "q2", text: "weather", pinned: true }));
  assert.deepEqual([asked, closed], [["/v1/usage"], []]);
  assert.ok((attachment.checked as number) > Date.now() - minute);
  status = 403;
  attachment.checked = Date.now() - 6 * minute;
  sent.length = 0;
  await home.webSocketMessage(ws as never, JSON.stringify({ type: "feed.detail", id: "f1", item: "gmail:1" }));
  assert.deepEqual(closed, [4003]);
  assert.deepEqual(sent, []);

  status = 200;
  bound = null;
  attachment.checked = Date.now() - 6 * minute;
  await home.webSocketMessage(ws as never, JSON.stringify({ type: "feed.detail", id: "f2", item: "gmail:1" }));
  assert.deepEqual(closed, [4003, 4003], "an install the Directory no longer binds to this home is closed too");
  assert.deepEqual(sent, []);
});

test("a recheck that can't reach jarvis-keys or the Directory keeps the connection and still runs its message", async () => {
  const stored = new Map<string, unknown>();
  const ctx = { storage: { sql: memorySql(), get: async (key: string) => stored.get(key), put: async (key: string, value: unknown) => { stored.set(key, value); } }, getWebSockets: () => [], waitUntil: () => {} };
  let keysDown = true;
  const KEYS = { fetch: async () => { if (keysDown) throw new Error("service binding unavailable"); return new Response("{}"); } };
  const DIRECTORY = { idFromName: (name: string) => name, get: () => ({ home: async () => { throw new Error("directory unavailable"); } }) };
  let attachment: Record<string, unknown> = { home: `acct_${"1".repeat(20)}`, install: "jv1_x", checked: Date.now() - 6 * 60 * 1000 };
  const closed: number[] = [];
  const ws = {
    serializeAttachment: (value: Record<string, unknown>) => { attachment = structuredClone(value); },
    deserializeAttachment: () => structuredClone(attachment),
    send: () => {},
    close: (code: number) => { closed.push(code); },
  };
  const home = new Home(ctx as never, { KEYS, KEYS_URL: "https://keys", DIRECTORY } as never);
  const checked = attachment.checked;
  await home.webSocketMessage(ws as never, JSON.stringify({ type: "memory.learning", id: "m1", on: false }));
  assert.equal(stored.get("learning"), false, "the message ran while jarvis-keys was down");
  keysDown = false;
  await home.webSocketMessage(ws as never, JSON.stringify({ type: "memory.learning", id: "m2", on: true }));
  assert.equal(stored.get("learning"), true, "the message ran while the Directory was down");
  assert.deepEqual(closed, []);
  assert.equal(attachment.checked, checked, "an unanswered recheck is asked again on the next message");
});

test("a wipe waits for the Supermemory writes still running before it erases the namespace, so none lands after", async () => {
  const order: string[] = [];
  let land!: () => void;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const what = `${init?.method} ${new URL(String(input)).pathname}`;
    if (what.endsWith("/document")) await new Promise<void>((resolve) => { land = resolve; });
    order.push(what);
    return new Response("{}");
  }) as typeof fetch;
  try {
    const ctx = {
      storage: { sql: memorySql(), get: async () => undefined, put: async () => {}, deleteAlarm: async () => {}, deleteAll: async () => { order.push("deleteAll"); } },
      getWebSockets: () => [], waitUntil: () => {},
    };
    const name = `acct_${"1".repeat(20)}`;
    const DIRECTORY = { idFromName: (id: string) => id, get: () => ({ callsTake: async (_home: string, _service: string, wanted: number) => ({ granted: wanted }), spendCharge: async () => {} }) };
    const home = new Home(ctx as never, { SUPERMEMORY_API_KEY: "test", DIRECTORY } as never);
    (home as any).memoryFor(name).learn("He takes his coffee black.", "America/Los_Angeles");
    const wiping = home.wipe(name);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(order, [], "the namespace isn't erased while a write is still out");
    land();
    await wiping;
    assert.deepEqual(order, [`POST /ns/remy:${name}/document`, `DELETE /ns/remy:${name}`, "deleteAll"]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a request still ending after its home's wipe can't write its row back", async () => {
  const { turnRow } = await import("../src/requests.ts");
  const sql = memorySql();
  const ctx = {
    storage: { sql, get: async () => undefined, put: async () => {}, deleteAlarm: async () => {}, deleteAll: async () => {} },
    getWebSockets: () => [], waitUntil: () => {},
  };
  const name = `acct_${"2".repeat(20)}`;
  const home = new Home(ctx as never, {} as never);
  await home.wipe(name);
  (home as any).recordTurn(name, turnRow("late", Date.now() - 100, [], "ok", undefined, 0));
  assert.equal(Number(sql.exec("SELECT COUNT(*) AS n FROM turns").toArray()[0].n), 0);
});

test("a revoke whose Composio account outlives its delete answers 502 wipe_failed through a real Home.wipe, with the home's storage kept", async () => {
  const { admin } = await import("../src/api.ts");
  const { Accounts } = await import("../src/accounts.ts");
  const { DeviceKeys } = await import("../src/device-keys.ts");
  const { ApprovalKeys } = await import("../src/approval-keys.ts");
  const { Inbox } = await import("../src/inbox.ts");
  const asked: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(input));
    asked.push(`${init?.method ?? "GET"} ${pathname}`);
    return pathname.endsWith("/connected_accounts") ? Response.json({ items: [{ id: "ca_1" }] }) : Response.json({});
  }) as typeof fetch;
  try {
    const stored = new Map<string, unknown>();
    let erased = false;
    const ctx = {
      storage: {
        sql: memorySql(), get: async (key: string) => stored.get(key), put: async (key: string, value: unknown) => { stored.set(key, value); },
        delete: async (key: string) => stored.delete(key), deleteAlarm: async () => {}, deleteAll: async () => { erased = true; },
      },
      getWebSockets: () => [], waitUntil: () => {},
    };
    const home = new Home(ctx as never, { COMPOSIO_API_KEY: "test" } as never);
    const sql = memorySql();
    const accounts = new Accounts(sql);
    const { account } = await accounts.invite({});
    const reply = await admin(new Request(`https://brain/admin/accounts/${account.id}/revoke`, { method: "POST" }),
      { checkInstall: async () => 200, accounts, devices: new DeviceKeys(sql), approvals: new ApprovalKeys(sql), inbox: new Inbox(sql), wipe: (name) => home.wipe(name) }, "binding");
    assert.deepEqual([reply?.status, await reply?.json()], [502, { error: "wipe_failed" }]);
    assert.equal(erased, false);
    assert.ok(asked.includes("DELETE /api/v3.1/connected_accounts/ca_1"), asked.join(", "));
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("KAR-381: a sign-in Remy opened mid-request finishes that request once it lands, on the same connection, and only while it's fresh", async () => {
  const stored = new Map<string, unknown>();
  const sockets = [{ deserializeAttachment: () => ({ conn: "c1", home: "owner" }), send() {} }, { deserializeAttachment: () => ({ conn: "c2", home: "owner" }), send() {} }];
  const later: Promise<unknown>[] = [];
  const ctx = {
    storage: {
      sql: memorySql(),
      get: async (key: string) => structuredClone(stored.get(key)),
      put: async (key: string, value: unknown) => { stored.set(key, structuredClone(value)); },
      delete: async (key: string) => stored.delete(key),
    },
    getWebSockets: () => sockets,
    waitUntil: (work: Promise<unknown>) => { later.push(work); },
  };
  const home = new Home(ctx as never, {} as never) as any;
  let status = "needs_auth";
  home.apps = async () => ({ list: async () => [{ slug: "notion", name: "Notion", status }] });
  const ran: unknown[][] = [];
  home.answer = async (...args: unknown[]) => { ran.push(args); };
  stored.set("appsKey", "k");
  stored.set("appsResume", { slug: "notion", request: "summarise my Notion pages", conn: "c2", at: Date.now() });
  await home.appsConnected("wrong");
  await home.appsConnected("k");
  assert.equal(ran.length, 0, "not signed in yet, so it waits");
  assert.ok(stored.has("appsResume"));
  status = "connected";
  await home.appsConnected("k");
  await Promise.all(later);
  assert.deepEqual(ran.map(([ws, , text, apps, via]) => [ws, text, apps, via]), [[sockets[1], "summarise my Notion pages", [], "typed"]]);
  assert.equal(stored.has("appsResume"), false, "it runs once");
  stored.set("appsResume", { slug: "notion", request: "old", conn: "c2", at: Date.now() - 16 * 60 * 1000 });
  await home.appsConnected("k");
  assert.equal(ran.length, 1, "a sign-in that lands too late doesn't run it");
  assert.equal(stored.has("appsResume"), false);
});


test("KAR-381: a sign-in that lands while he's mid-request or has a question waiting doesn't cut in with the old request", async () => {
  const stored = new Map<string, unknown>();
  const sockets = [{ deserializeAttachment: () => ({ conn: "c1", home: "owner", node: "n1" }), send() {} }];
  const ctx = {
    storage: {
      sql: memorySql(),
      get: async (key: string) => structuredClone(stored.get(key)),
      put: async (key: string, value: unknown) => { stored.set(key, structuredClone(value)); },
      delete: async (key: string) => stored.delete(key),
    },
    getWebSockets: () => sockets,
    waitUntil: () => {},
  };
  const home = new Home(ctx as never, {} as never) as any;
  home.apps = async () => ({ list: async () => [{ slug: "notion", name: "Notion", status: "connected" }] });
  const ran: unknown[] = [];
  home.answer = async (...args: unknown[]) => { ran.push(args); };
  stored.set("appsKey", "k");
  const resume = () => stored.set("appsResume", { slug: "notion", request: "summarise my Notion pages", conn: "c1", at: Date.now() });
  resume();
  home.runs.set("r1", { from: "c1" });
  await home.appsConnected("k");
  assert.equal(ran.length, 0, "his current run on that connection isn't replaced");
  assert.equal(stored.has("appsResume"), false);
  home.runs.clear();
  resume();
  home.pendingNode = "n1";
  home.pending = "send the email?";
  home.pendingConfirm = { id: "q1", at: Date.now() };
  await home.appsConnected("k");
  assert.equal(ran.length, 0, "the question waiting for his yes isn't answered no by the re-run");
  assert.equal(home.pendingConfirm?.id, "q1");
});
