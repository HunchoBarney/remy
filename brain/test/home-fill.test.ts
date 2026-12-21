import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test, { type TestContext } from "node:test";
import { fakeComposio, type FakeAccount, type FakeMail } from "./fake-composio.ts";
import { memorySql } from "./sqlite.ts";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return { url: "data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
const { Home } = await import("../src/index.ts");

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const WAIT = 40;

/** A home with one Mac window signed in, talking to a stand-in Composio. */
async function window(t: TestContext, accounts: FakeAccount[]) {
  for (const name of ["log", "warn", "error"] as const) t.mock.method(console, name, () => {});
  const composio = fakeComposio(accounts);
  t.mock.method(globalThis, "fetch", composio.send);
  const stored = new Map<string, unknown>([["appsKey", "callback-key"], ["homeName", "owner"]]);
  const work = new Set<Promise<unknown>>();
  const sockets: unknown[] = [];
  const directory = { callsTake: async (_home: string, _service: string, count: number) => ({ granted: count }), kindOf: async () => "mac" };
  const ctx = {
    storage: {
      sql: memorySql(),
      get: async (key: string) => structuredClone(stored.get(key)),
      put: async (key: string | Record<string, unknown>, value?: unknown) => {
        for (const [name, one] of typeof key === "string" ? [[key, value] as const] : Object.entries(key)) stored.set(name, structuredClone(one));
      },
      delete: async (keys: string | string[]) => [keys].flat().filter((key) => stored.delete(key)).length > 0,
      setAlarm: async () => {},
    },
    getWebSockets: () => sockets,
    waitUntil: (promise: Promise<unknown>) => { const held = promise.catch(() => {}).finally(() => work.delete(held)); work.add(held); },
  };
  const instance = new Home(ctx as never, { COMPOSIO_API_KEY: "fixture", BRAIN_URL: "https://brain.test",
    DIRECTORY: { idFromName: (name: string) => name, get: () => new Proxy(directory, { get: (target, name) => (target as any)[name] ?? (async () => undefined) }) } } as never);
  const inside = instance as any;
  inside.admitted = async () => true;
  inside.feed.wait = WAIT;
  const sent: any[] = [];
  let attachment: unknown = { home: "owner", install: "device", node: "node", conn: "conn" };
  const ws = {
    readyState: 1,
    serializeAttachment: (value: unknown) => { attachment = structuredClone(value); },
    deserializeAttachment: () => structuredClone(attachment),
    send: (message: string) => { sent.push(JSON.parse(message)); },
    close: () => { ws.readyState = 3; },
  };
  sockets.push(ws);
  const say = (message: Record<string, unknown>) => instance.webSocketMessage(ws as never, JSON.stringify(message));
  await say({ type: "hello", device: "mac", tools: [], time_zone: "UTC", capabilities: ["mail.actions.v1", "scan.progress"] });
  const settle = async () => { while (work.size) await Promise.all(work); };
  const feeds = () => sent.filter(({ type, items }) => type === "feed" && items);
  const answered = async () => { while (!feeds().length) await new Promise((resolve) => setTimeout(resolve, 5)); };
  return { ...composio, inside, answered, sent, say, settle, feeds, ws, stored };
}

const mail = (id: string, from: string, subject: string, text: string, ago: number, labels = ["INBOX", "UNREAD"]): FakeMail =>
  ({ id, from, subject, text, at: Date.now() - ago, labels });
const ask = () => mail("ask", "Priya Shah <priya@studio.test>", "Contract question", "Can you confirm the start date by Friday?", 2 * HOUR);
const review = { GITHUB_SEARCH_ISSUES_AND_PULL_REQUESTS: { items: [{ id: 7, title: "Fix login", number: 7, updated_at: new Date().toISOString(), user: { login: "lee" } }] } };

test("mail that takes longer than the window's wait still reaches Home, and Home is told it is being read", async (t) => {
  const { say, answered, settle, feeds } = await window(t, [{ app: "gmail", id: "ca_mail", mail: [ask()], delay: 3 * WAIT }]);
  await say({ type: "feed.get", id: "first" });
  await answered();
  assert.deepEqual([feeds()[0].id, feeds()[0].items, feeds()[0].reading], ["first", [], ["gmail"]]);
  await settle();
  const last = feeds().at(-1);
  assert.equal(last.id, undefined);
  assert.deepEqual(last.items.map((item: any) => item.title), ["Contract question"]);
  assert.deepEqual([last.reading, last.partial], [undefined, undefined]);
});

test("each slow app shows as it lands, without waiting for the slowest", async (t) => {
  const { say, settle, feeds } = await window(t, [
    { app: "gmail", id: "ca_mail", mail: [ask()], delay: 2 * WAIT }, { app: "github", id: "ca_code", delay: 12 * WAIT, tools: review },
  ]);
  await say({ type: "feed.get", id: "first" });
  await settle();
  assert.deepEqual(feeds().map(({ items, reading }: any) => [items.map((item: any) => item.app).sort(), reading]), [
    [[], ["gmail", "github"]], [["gmail"], ["github"]], [["github", "gmail"], undefined],
  ]);
});

test("a second request while mail is still being read starts no second read and no second stream of answers", async (t) => {
  const { say, settle, feeds, calls } = await window(t, [{ app: "gmail", id: "ca_mail", mail: [ask()], delay: 4 * WAIT }]);
  await Promise.all([say({ type: "feed.get", id: "a" }), say({ type: "feed.get", id: "b" })]);
  await settle();
  assert.equal(feeds().filter(({ id }: any) => !id).length, 1);
  assert.equal(new Set(calls.map(({ arguments: args }) => JSON.stringify(args))).size, calls.length);
});

test("a closed window gets nothing pushed after it leaves", async (t) => {
  const { say, answered, settle, sent, ws } = await window(t, [{ app: "gmail", id: "ca_mail", mail: [ask()], delay: 3 * WAIT }]);
  await say({ type: "feed.get", id: "first" });
  await answered();
  const before = sent.length;
  ws.readyState = 3;
  await settle();
  assert.equal(sent.length, before);
});

test("a rate-limited mailbox says so, keeps the mail it had, and recovers", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const accounts: FakeAccount[] = [{ app: "gmail", id: "ca_mail", mail: [ask()] }, { app: "github", id: "ca_code", tools: review }];
  const { say, settle, feeds } = await window(t, accounts);
  const read = async () => { await say({ type: "feed.get", id: "read" }); await settle(); return feeds().at(-1); };
  const good = await read();
  assert.deepEqual(good.items.map((item: any) => item.app).sort(), ["github", "gmail"]);
  const seen = Date.now();
  accounts[0].fail = 429;
  t.mock.timers.tick(HOUR + 1);
  const limited = await read();
  assert.deepEqual(limited.items.map((item: any) => item.app).sort(), ["github", "gmail"], "a failed refresh doesn't empty Home");
  assert.deepEqual([limited.partial, limited.reading], [["gmail"], undefined]);
  assert.partialDeepStrictEqual(limited.checks.find(({ slug }: any) => slug === "gmail"), { status: "failed", last_success: seen });
  t.mock.timers.tick(DAY);
  assert.deepEqual((await read()).items.map((item: any) => item.app), ["github"], "mail more than a day old isn't passed off as current");
  accounts[0].fail = undefined;
  t.mock.timers.tick(31_000);
  assert.equal((await read()).partial, undefined);
});

test("a disconnected mailbox's late mail never reaches Home", async (t) => {
  const accounts: FakeAccount[] = [{ app: "gmail", id: "ca_mail", mail: [ask()], delay: 3 * WAIT }];
  const { say, answered, settle, feeds, inside } = await window(t, accounts);
  await say({ type: "feed.get", id: "first" });
  await answered();
  accounts.pop();
  await inside.connectionRemoved("gmail", "ca_mail");
  await settle();
  assert.ok(feeds().every(({ items }: any) => !items.length));
});
