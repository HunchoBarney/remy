import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { memorySql } from "./sqlite.ts";
import type { BotFollowups } from "../src/bot-followups.ts";
import type { Bots } from "../src/bots.ts";
import type { Kept } from "../src/feed.ts";

registerHooks({
  resolve: (specifier, context, next) => specifier === "cloudflare:workers"
    ? { url: "data:text/javascript,export class DurableObject { constructor(ctx,env){this.ctx=ctx;this.env=env} } export class WorkerEntrypoint {}", shortCircuit: true }
    : next(specifier, context),
});
const { UnbilledHome: Home } = await import("./unbilled-home.ts");

function fixture() {
  const sent: unknown[] = [], work: Promise<unknown>[] = [];
  const attachment = { home: "test", node: "mac", conn: "first", kind: "mac", keyed: true, bots: true, timeZone: "UTC" };
  const ws = {
    deserializeAttachment: () => attachment,
    send: (message: string) => sent.push(JSON.parse(message)),
    readyState: 1,
  };
  const sockets = [ws];
  const spend = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
  const dispatched = Promise.withResolvers<void>(), reply = Promise.withResolvers<Response>();
  const charges: number[][] = [];
  let calls = 0;
  const home = new Home({
    getWebSockets: () => sockets, storage: { sql: memorySql(), get: async () => undefined, put: async () => {}, delete: async () => {} },
    waitUntil: (p: Promise<unknown>) => work.push(p),
  } as never, {
    MODEL: "test", KEYS_TOKEN: "test-only", KEYS_URL: "https://keys.example.test",
    DIRECTORY: { idFromName: String, get: () => ({
      spendCheck: async () => { started.resolve(); await spend.promise; return { held: 5, heldAt: Date.now() }; },
      spendCharge: async (_home: string, ...counts: number[]) => { charges.push(counts); },
    }) },
    KEYS: { fetch: async () => { calls++; dispatched.resolve(); return (await reply.promise).clone(); } },
  } as never);
  const internals = home as unknown as { bots: Bots; tier(): Promise<string>; dropped(ws: unknown): void };
  const send = (message: object) => home.webSocketMessage(ws as never, JSON.stringify({ id: crypto.randomUUID(), ...message }));
  const run = (bot = "writer") => send({ type: "bots.change", command: { op: "run", bot, version: 1 } });
  const stop = () => send({ type: "stop" });
  const finish = async () => {
    spend.resolve();
    reply.resolve(Response.json({ id: "r", object: "response", status: "completed",
      output: [{ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Late answer", annotations: [] }] }],
      usage: { input_tokens: 100, output_tokens: 100, total_tokens: 200 } }));
    while (work.length) await work.shift();
  };
  return { ws, attachment, internals, sockets, run, stop, send, sent, home, started, spend, dispatched, reply, charges, finish, calls: () => calls };
}

test("no request still waiting for admission survives Stop, socket replacement or close", async () => {
  for (const mode of ["stop", "replacement", "close", "rekey"]) {
    const f = fixture();
    const admitted = Promise.withResolvers<string>(), waiting = Promise.withResolvers<void>();
    f.internals.tier = () => { waiting.resolve(); return admitted.promise; };
    await f.run();
    await waiting.promise;
    if (mode === "stop") await f.stop();
    if (mode === "replacement") f.internals.dropped(f.ws);
    if (mode === "close") f.ws.readyState = 2;
    if (mode === "rekey") f.attachment.conn = "next";
    admitted.resolve("standard");
    await f.finish();
    assert.equal(f.calls(), 0, mode);
    assert.deepEqual(f.internals.bots.snapshot().history, []);
  }
});

test("Stop during the budget check releases the hold without dispatch", async () => {
  const f = fixture();
  await f.run();
  await f.started.promise;
  await f.stop();
  await f.finish();
  assert.equal(f.calls(), 0);
  assert.equal(f.charges.length, 1);
  assert.deepEqual(f.charges[0].slice(0, 2), [0, 5]);
});

test("Stop frees a dispatched run's slot at once, then records its usage and drops its result", async () => {
  const f = fixture();
  f.spend.resolve();
  await f.run();
  await f.dispatched.promise;
  await f.stop();
  const bots = f.internals.bots;
  assert.equal(bots.slots.length, 0);
  assert.equal(bots.snapshot().history[0].usage, "pending");
  await f.finish();
  assert.equal(bots.slots.length, 0);
  assert.equal(f.calls(), 1);
  assert.equal(f.charges.length, 1);
  assert.equal(bots.snapshot().history[0].usage, "recorded");
  assert.equal(bots.snapshot().history[0].state, "stopped");
  assert.equal(bots.snapshot().history[0].result, undefined);
});

test("an unknown hosted result is not retried or settled as free", async () => {
  const f = fixture();
  f.spend.resolve();
  await f.run();
  await f.dispatched.promise;
  f.reply.reject(new Error("Connection lost"));
  await f.finish();
  assert.equal(f.calls(), 1);
  assert.deepEqual(f.charges, []);
  assert.equal(f.internals.bots.snapshot().history[0].usage, "unknown");
});

test("timed-out work releases capacity, then reconciles late usage without storing output or retrying", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture();
  f.spend.resolve();
  await f.run();
  await f.dispatched.promise;
  await f.stop();
  t.mock.timers.tick(90_000);
  await new Promise<void>(resolve => setImmediate(resolve));
  const bots = f.internals.bots;
  assert.equal(bots.slots.length, 0);
  assert.equal(bots.snapshot().history[0].usage, "unknown");
  await f.finish();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(f.calls(), 1);
  assert.equal(f.charges.length, 1);
  assert.equal(bots.snapshot().history[0].usage, "recorded");
  assert.equal(bots.snapshot().history[0].result, undefined);
});

test("a departing socket cannot cancel its replacement's pending approval", async () => {
  const f = fixture();
  const old = { ...f.ws, deserializeAttachment: () => ({ ...f.attachment, conn: "old" }) };
  await f.run("planner");
  await f.finish();
  f.internals.dropped(old);
  assert.equal(f.internals.bots.snapshot().history[0].state, "waiting");
  f.internals.dropped(f.ws);
  assert.equal(f.internals.bots.snapshot().history[0].state, "waiting");
});

test("a stopped bot whose model call still hangs doesn't make Chat say every agent is busy", async () => {
  const f = fixture();
  f.spend.resolve();
  await f.run();
  await f.dispatched.promise;
  const busy = (id: string) => f.sent.some((m: any) => m.type === "reply" && m.id === id && /All agents are busy/.test(m.text));
  const until = async (done: () => boolean) => { for (let i = 0; i < 200 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 5)); };
  const chat = (id: string) => f.send({ type: "request", id, text: "What's on today?", via: "typed" });
  await chat("while-running");
  await until(() => busy("while-running"));
  assert.equal(busy("while-running"), true);
  const { id } = f.internals.bots.snapshot().history[0];
  await f.send({ type: "bots.change", command: { op: "stop", run: id } });
  const calls = f.calls();
  void chat("after-stop");
  await until(() => f.calls() > calls || busy("after-stop"));
  assert.equal(busy("after-stop"), false);
  assert.equal(f.calls(), calls + 1);
  assert.equal(f.internals.bots.snapshot().history[0].usage, "pending");
  await f.finish();
  assert.equal(f.internals.bots.snapshot().history[0].usage, "recorded");
});

test("a dropped connection keeps a bot waiting for his yes, and only the same Mac's next connection can give it", async () => {
  const f = fixture();
  f.spend.resolve();
  await f.run("planner");
  await f.finish();
  const run = f.internals.bots.snapshot().history[0].id;
  f.internals.dropped(f.ws);
  f.attachment.conn = "second";
  f.attachment.node = "other-mac";
  await f.send({ type: "bots.change", command: { op: "approve", run } });
  await f.finish();
  assert.equal(f.internals.bots.snapshot().history[0].state, "waiting");
  f.attachment.node = "mac";
  await f.send({ type: "bots.change", command: { op: "approve", run } });
  await f.finish();
  assert.deepEqual(f.internals.bots.snapshot().history.map((r) => [r.state, r.result]), [["done", "Late answer"]]);
});

test("another Mac in the home sees a bot it can't approve as waiting elsewhere, and can still decline it", async () => {
  const f = fixture();
  f.spend.resolve();
  await f.run("planner");
  await f.finish();
  const run = f.internals.bots.snapshot().history[0].id;
  const seen = async (node: string) => {
    f.attachment.node = node;
    await f.send({ type: "bots.get" });
    return (f.sent.at(-1) as { history: { state: string; elsewhere?: true }[] }).history[0];
  };
  f.internals.dropped(f.ws);
  f.attachment.conn = "second";
  assert.equal((await seen("mac")).elsewhere, undefined);
  assert.equal((await seen("other-mac")).elsewhere, true);
  const owner: { type: string; revision?: number }[] = [];
  f.sockets.push({ ...f.ws, deserializeAttachment: () => ({ ...f.attachment, node: "mac", conn: "2" }),
    send: (data: string) => owner.push(JSON.parse(data)) });
  await f.send({ type: "bots.change", command: { op: "stop", run } });
  assert.deepEqual(owner, [{ type: "bots.changed", revision: f.internals.bots.snapshot().revision }]);
  assert.ok(!f.sent.some((m) => (m as { type: string }).type === "bots.changed"), "the Mac that asked has its own reply");
  assert.deepEqual(await seen("other-mac"), await seen("mac"));
  assert.equal(f.internals.bots.snapshot().history[0].state, "stopped");
  assert.equal(f.calls(), 0);
});

test("Stop everything reaches a bot left waiting by a connection the Brain never saw close, and tells every open Home", async () => {
  const f = fixture();
  f.spend.resolve();
  await f.run("planner");
  await f.finish();
  const other: { type: string; revision?: number }[] = [];
  f.sockets.push({ ...f.ws, deserializeAttachment: () => ({ ...f.attachment, node: "other-mac", conn: "2" }),
    send: (data: string) => other.push(JSON.parse(data)) });
  f.attachment.conn = "after-restart";
  await f.stop();
  await f.finish();
  const { history, revision } = f.internals.bots.snapshot();
  assert.equal(history[0].state, "stopped");
  for (const frames of [f.sent as typeof other, other]) assert.equal(frames.findLast((m) => m.type === "bots.changed")?.revision, revision);
});

test("a bot left waiting by a connection the Brain never saw close can still be approved", async () => {
  const f = fixture();
  f.spend.resolve();
  await f.run("planner");
  await f.finish();
  f.attachment.conn = "after-restart";
  await f.send({ type: "bots.change", command: { op: "approve", run: f.internals.bots.snapshot().history[0].id } });
  await f.finish();
  assert.equal(f.internals.bots.snapshot().history[0].state, "done");
});

test("a dropped connection lets a running bot finish into history, billed once", async () => {
  const f = fixture();
  f.spend.resolve();
  await f.run();
  await f.dispatched.promise;
  f.sockets.length = 0;
  f.internals.dropped(f.ws);
  assert.equal(f.internals.bots.snapshot().history[0].state, "running");
  await f.finish();
  const [run] = f.internals.bots.snapshot().history;
  assert.deepEqual([run.state, run.result, run.usage], ["done", "Late answer", "recorded"]);
  assert.equal(f.calls(), 1);
  assert.equal(f.charges.length, 1);
});

test("Stop everything on the next connection reaches bots the last one left behind", async () => {
  const f = fixture();
  f.spend.resolve();
  await f.run("planner");
  await f.run();
  await f.dispatched.promise;
  f.internals.dropped(f.ws);
  f.attachment.conn = "second";
  await f.stop();
  await f.finish();
  assert.deepEqual(f.internals.bots.snapshot().history.map((r) => [r.state, r.result]), [["stopped", undefined], ["stopped", undefined]]);
});

test("a disconnected device cannot commit a late result or keep an approval", async () => {
  const f = fixture();
  f.spend.resolve();
  await f.run("planner");
  await f.run();
  await f.dispatched.promise;
  f.sockets.length = 0;
  await f.home.installSignedOut("mac");
  await f.finish();
  assert.deepEqual(f.internals.bots.snapshot().history.map(r => [r.state, r.result]), [["stopped", undefined], ["stopped", undefined]]);
});

test("a Gmail unlink retires the in-flight inventory and notifies both Macs even if relisting fails", async () => {
  const f = fixture();
  const other: unknown[] = [];
  f.sockets.push({ ...f.ws, deserializeAttachment: () => ({ ...f.attachment, node: "other", conn: "2" }),
    send: (data: string) => other.push(JSON.parse(data)) });
  const inventory = Promise.withResolvers<void>();
  const inside = f.home as unknown as {
    apps: () => Promise<unknown>;
    cloudReads: (home: string, checkCalendar: boolean) => Promise<{ gmail: { allowed?: () => boolean }[] }>;
  };
  inside.apps = async () => ({
    activeAccounts: async () => { await inventory.promise; return [{ app: "gmail", id: "old" }]; },
    disconnect: async () => {},
    list: async () => { throw new Error("listing failed"); },
  });
  const pending = inside.cloudReads("test", false);
  await f.send({ type: "apps.disconnect", slug: "gmail" });
  await f.finish();
  inventory.resolve();
  const read = await pending.catch((error: Error) => error);
  if (read instanceof Error) assert.match(read.message, /connection changed/i);
  else assert.equal(read.gmail[0].allowed?.(), false);
  for (const frames of [f.sent, other]) {
    assert.ok(frames.some((m: any) => m.type === "apps" && m.removed?.slug === "gmail" && !m.apps));
  }
});

test("unlinking Gmail forgets its tracked threads, so reconnecting the same mailbox does not bring them back", async () => {
  const f = fixture();
  const followups = (f.home as unknown as { followups: BotFollowups }).followups;
  const gmail = { app: "gmail" as const, account: "private-account", key: "a".repeat(64), allowed: () => true };
  const outlook = { ...gmail, app: "outlook" as const, key: "b".repeat(64) };
  const from = { name: "Help Desk", handle: "support@example.test" };
  const waiting = (source: typeof gmail): Kept => ({
    id: `${source.app}:${source.key}:one`, app: source.app, kind: "waiting", from, title: "Login issue",
    snippet: "Can you check why I still can't sign in?", at: Date.UTC(2026, 7, 22), ref: { message: "one", thread: "case" },
    ...(source.app === "outlook" ? { outlookAccount: source.account } : { gmailAccount: source.account }),
  } as Kept);
  assert.equal(followups.track(waiting(gmail), [gmail, outlook]), true);
  assert.equal(followups.track(waiting(outlook), [gmail, outlook]), true);
  Object.assign(f.home, { apps: async () => ({ disconnect: async () => {}, list: async () => [] }) });
  await f.send({ type: "apps.disconnect", slug: "gmail" });
  await f.finish();
  assert.deepEqual(followups.list([gmail, outlook]).map((row) => row.item), [waiting(outlook).id]);
});

test("unlinking Gmail does not retire a connected Outlook mailbox from the refreshed inventory", async () => {
  const f = fixture();
  Object.assign(f.attachment, { scanProgress: true });
  Object.assign(f.home, {
    apps: async () => ({ disconnect: async () => {}, list: async () => [] }),
    outlookMailEnabled: () => true,
    outlookAccounts: async () => [{ key: "outlook-key", status: "connected" }],
  });
  await f.send({ type: "apps.disconnect", slug: "gmail", id: "unlink" });
  await f.finish();
  const reply = f.sent.at(-1);
  assert.equal(reply.id, "unlink");
  assert.deepEqual(reply.apps.map(({ slug, status }: { slug: string; status: string }) => ({ slug, status })), [{ slug: "outlook", status: "connected" }]);
});

test("removing one Gmail account forgets only its tracked threads and names its mailbox to specialist-capable Homes", async () => {
  const f = fixture();
  const plain: unknown[] = [];
  f.sockets.push({ ...f.ws, deserializeAttachment: () => ({ ...f.attachment, conn: "plain", bots: false }), send: (data: string) => plain.push(JSON.parse(data)) });
  const inside = f.home as unknown as {
    followups: BotFollowups;
    connectionRemoved(slug: string, account: string): Promise<void>;
    retiredMailbox(home: string, slug: string, account: string): Promise<void>;
  };
  const hash = async (id: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(id)))]
    .map((byte) => byte.toString(16).padStart(2, "0")).join("");
  const source = async (account: string) => ({ app: "gmail" as const, account, key: await hash(account), allowed: () => true });
  const [gone, kept] = await Promise.all([source("removed-account"), source("kept-account")]);
  const waiting = (mailbox: typeof gone): Kept => ({
    id: `gmail:${mailbox.key}:one`, app: "gmail", kind: "waiting", from: { name: "Help Desk", handle: "support@example.test" }, title: "Login issue",
    snippet: "Can you check why I still can't sign in?", at: Date.UTC(2026, 7, 22), ref: { message: "one", thread: "case" }, gmailAccount: mailbox.account,
  } as Kept);
  assert.equal(inside.followups.track(waiting(gone), [gone, kept]), true);
  assert.equal(inside.followups.track(waiting(kept), [gone, kept]), true);
  await inside.connectionRemoved("gmail", gone.account);
  await inside.retiredMailbox("test", "gmail", gone.account);
  assert.deepEqual(inside.followups.list([gone, kept]).map((row) => row.item), [waiting(kept).id]);
  assert.deepEqual(f.sent, [{ type: "apps", removed: { slug: "gmail", mailKey: gone.key } }]);
  assert.deepEqual(plain, []);
});
