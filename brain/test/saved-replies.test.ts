import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test, type TestContext } from "node:test";
import { connectionKey } from "../src/apps.ts";
import { FakeComposio, FakeMailbox } from "./fake-gmail.ts";
import { memorySql } from "./sqlite.ts";

registerHooks({
  resolve: (specifier, context, next) => specifier === "cloudflare:workers"
    ? { url: "data:text/javascript,export class DurableObject { constructor(ctx,env){this.ctx=ctx;this.env=env} } export class WorkerEntrypoint {}", shortCircuit: true }
    : next(specifier, context),
});
const { Home } = await import("../src/index.ts");

const work = await connectionKey("gmail", "ca_work");
const HOUR = 3_600_000;
const OLD = "Thanks Dana, all fine with me.";
const NEW = "Please hold off, I can't agree to this.";

/** Kay's Home and Mail on one brain, with Dana's question waiting and Remy's suggested reply to it. */
async function both(t: TestContext) {
  for (const name of ["log", "warn", "error"] as const) t.mock.method(console, name, () => {});
  const composio = new FakeComposio();
  const mine = composio.connect("ca_work", new FakeMailbox("kay@work.example"));
  t.mock.method(globalThis, "fetch", composio.fetch as typeof fetch);
  const stored = new Map<string, unknown>([["homeName", "owner"]]);
  const sockets: unknown[] = [];
  const pending: Promise<unknown>[] = [];
  const directory = { idFromName: String, get: () => ({ callsTake: async (_home: string, _service: string, count: number) => ({ granted: count }), milestone: async () => {} }) };
  const instance = new Home({
    storage: {
      sql: memorySql(), get: async (key: string) => structuredClone(stored.get(key)), setAlarm: async () => {},
      put: async (key: string, value: unknown) => { stored.set(key, structuredClone(value)); },
      delete: async (keys: string | string[]) => [keys].flat().filter((key) => stored.delete(key)).length,
    },
    getWebSockets: () => sockets, waitUntil: (promise: Promise<unknown>) => { pending.push(promise); },
  } as never, { COMPOSIO_API_KEY: "key", DIRECTORY: directory, MAIL_VIEW: "on" } as never);
  const inside = instance as any;
  t.after(() => { for (const timer of inside.mailDesk.desk.outbox.timers.values()) clearTimeout(timer); });
  let attachment: unknown = { home: "owner", node: "mac", conn: "c1", kind: "mac" };
  const sent: any[] = [];
  const ws = { readyState: 1, serializeAttachment: (value: unknown) => { attachment = structuredClone(value); }, deserializeAttachment: () => structuredClone(attachment), send: (message: string) => { sent.push(JSON.parse(message)); } };
  sockets.push(ws);
  const settle = async () => { while (pending.length) await pending.shift(); };
  let asked = 0;
  /** What answers a request, once everything it started is done. */
  const say = async (message: Record<string, unknown>) => {
    const id = String(++asked);
    await instance.webSocketMessage(ws as never, JSON.stringify({ id, ...message }));
    await settle();
    return sent.filter((answer) => answer.id === id).at(-1);
  };
  mine.add({ id: "a1", thread: "a", from: "Dana Wu <dana@acme.example>", subject: "Contract", text: "Can you confirm the 60 day exit?", at: Date.now() - HOUR, labels: ["INBOX", "UNREAD"] });
  const row = async () => (await say({ type: "feed.get", mail: true })).mail.find((one: any) => one.title === "Contract");
  const { id: item } = await row();
  inside.feed.keepDraft(inside.feed.item(item, true) ?? inside.feed.listed(item), OLD);
  const compose = (text: string, more: Record<string, unknown> = {}) => ({ key: "compose-1", account: work, to: ["dana@acme.example"], subject: "Re: Contract", text, thread: "a", ...more });
  return {
    composio, mine, inside, item, sent, row, say, settle, compose,
    save: async (text: string, more?: Record<string, unknown>) => (await say({ type: "mail.draft.save", compose: compose(text, more) })).draft as string,
    open: async () => (await say({ type: "feed.detail", item })).item,
    reply: (text: string, seen: { saved?: number; over?: number } = {}) => say({ type: "feed.send", replies: [{ item, text, ...seen }] }),
    replies: () => composio.of("GMAIL_REPLY_TO_THREAD").map(({ args }) => args.message_body),
    said: (type: string) => sent.filter((answer) => answer.type === type),
    /** As if the last save was a while ago. */
    later: () => inside.feed.sql.exec("UPDATE feed_saved SET version = version - 40000"),
  };
}

test("a reply saved in Mail takes the place of Remy's suggestion on Home, in the list and opened, and every window is told", async (t) => {
  const { row, save, open, said } = await both(t);
  assert.deepEqual([(await row()).draft, (await row()).saved_reply], [OLD, undefined]);
  const before = said("feed").length;
  await save(NEW);
  const told = said("feed").slice(before).find((answer) => answer.id === undefined && answer.mail);
  assert.equal(told?.mail[0].draft, NEW);
  assert.equal(told?.mail[0].saved_reply.thread, "a");
  const opened = await open();
  assert.equal(opened.draft, NEW);
  assert.deepEqual(opened.thread.map((one: any) => one.text), ["Can you confirm the 60 day exit?"], "a draft isn't listed as sent");
});

test("Home can't send the reply he has since rewritten in Mail, and sends the new one once, taking its draft with it", async (t) => {
  const { row, save, reply, replies, mine, said, item } = await both(t);
  const first = await save("Maybe.");
  const { version } = (await row()).saved_reply;
  const draft = await save(NEW, { draft: first });
  for (const seen of [{}, { saved: version }, { over: version }]) {
    const refused = await reply(OLD, seen);
    assert.deepEqual([refused.sent, refused.failed?.[0].item], [[], item]);
    assert.match(refused.failed[0].error, /changed in Mail/);
    assert.equal(refused.failed[0].maybe_sent, undefined);
  }
  assert.deepEqual(replies(), []);
  const done = await reply(NEW, { saved: (await row()).saved_reply.version });
  assert.deepEqual([done.sent, replies()], [[item], [NEW]]);
  assert.equal(mine.drafts.size, 0);
  assert.deepEqual(said("mail.replied"), [{ type: "mail.replied", account: work, thread: "a", draft }]);
  assert.equal((await row())?.saved_reply, undefined);
});

test("a Home from before saved replies sends one only when it is what he saved", async (t) => {
  const { save, reply, replies } = await both(t);
  await save(NEW);
  assert.deepEqual((await reply(OLD)).sent, []);
  await reply(NEW);
  assert.deepEqual(replies(), [NEW]);
});

test("words he keeps on Home over the reply in Mail send, and that draft stays", async (t) => {
  const { row, save, reply, replies, mine, said } = await both(t);
  await save(NEW);
  await reply("Call me first.", { over: (await row()).saved_reply.version });
  assert.deepEqual([replies(), mine.drafts.size, said("mail.replied")], [["Call me first."], 1, [{ type: "mail.replied", account: work, thread: "a" }]]);
});

test("while Mail is saving, the older reply can't go from Home", async (t) => {
  const { composio, inside, say, compose, reply, replies, row } = await both(t);
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  composio.delay = (tool) => tool === "GMAIL_CREATE_EMAIL_DRAFT" ? held : undefined;
  const saving = say({ type: "mail.draft.save", compose: compose(NEW) });
  while (!inside.feed.sql.exec("SELECT 1 FROM feed_saved").toArray().length) await new Promise((done) => setTimeout(done, 5));
  assert.match((await reply(OLD)).failed[0].error, /still saving/);
  release();
  await saving;
  assert.deepEqual([replies(), (await row()).draft], [[], NEW]);
});

test("a reply on its way from Mail, or one Gmail refused or never confirmed, can't be sent again from Home", async (t) => {
  const { composio, inside, say, compose, reply, replies } = await both(t);
  await say({ type: "mail.send", compose: compose(NEW), hold: 30_000 });
  assert.match((await reply(OLD)).failed[0].error, /already on its way/);
  for (const [state, words] of [["failed", /didn't send/], ["unsure", /may already have sent/]] as const) {
    inside.feed.sql.exec("UPDATE mail_outbox SET state = ?", state);
    assert.match((await reply(OLD)).failed[0].error, words);
  }
  assert.deepEqual(replies(), []);
  await say({ type: "mail.outbox.clear", key: "compose-1" });
  await reply("Call me first.");
  assert.deepEqual(replies(), ["Call me first."]);
  assert.equal(composio.of("GMAIL_SEND_EMAIL").length, 0);
});

test("a forward of the same conversation waiting in Mail doesn't hold back a reply from Home", async (t) => {
  const { say, compose, reply, replies } = await both(t);
  await say({ type: "mail.send", compose: compose("See below", { to: ["lee@acme.example"], forward: "a1" }), hold: 30_000 });
  await reply(OLD);
  assert.deepEqual(replies(), [OLD]);
});

test("a saved reply Home can't show whole offers no words, not even Remy's", async (t) => {
  const { save, row, open, mine, inside, settle } = await both(t);
  for (const more of [{ cc: ["lee@acme.example"] }, { to: ["lee@acme.example"] }, { files: [{ key: "k", name: "a.pdf", mime: "application/pdf", size: 1 }] }]) {
    await save(NEW, more);
    const listed = await row();
    assert.deepEqual([listed.draft, listed.saved_reply.thread], [undefined, "a"], Object.keys(more)[0]);
    assert.equal((await open()).draft, "");
  }
  await save(NEW);
  assert.equal((await row()).draft, NEW);
  mine.add({ id: "a2", thread: "a", from: "Dana Wu <dana@acme.example>", subject: "Contract", text: "Can you make it 90 days instead?", at: Date.now() + 1000, labels: ["INBOX", "UNREAD"] });
  inside.mailChanged("owner");
  await settle();
  const newer = await row();
  assert.deepEqual([newer.id.endsWith(":a2"), newer.draft, newer.saved_reply.thread], [true, undefined, "a"], "it answers the email before");
});

test("a draft he wrote or changed in Gmail is pointed to once the email is opened, and forgotten once it's gone", async (t) => {
  const { mine, row, open, save, later } = await both(t);
  const native = mine.add({ id: "d1", thread: "a", from: "Kay <kay@work.example>", to: "dana@acme.example", text: "Written in Gmail", labels: ["DRAFT"], at: Date.now() });
  const opened = await open();
  assert.deepEqual([opened.draft, opened.saved_reply.thread, opened.thread.length], ["", "a", 1]);
  assert.equal((await row()).draft, undefined);
  mine.messages.splice(mine.messages.indexOf(native), 1);
  later();
  assert.deepEqual([(await open()).draft, (await row()).saved_reply], [OLD, undefined]);

  await save(NEW);
  mine.messages.find((one) => one.labels.includes("DRAFT"))!.text = "Changed in Gmail";
  assert.equal((await open()).draft, NEW, "Gmail may not list a new save at once");
  later();
  assert.equal((await open()).draft, "");
});

test("a reply he discards or sends in Mail, or whose mailbox he removes, is forgotten", async (t) => {
  const { save, say, row, inside, compose, sent } = await both(t);
  const rows = () => inside.feed.sql.exec("SELECT * FROM feed_saved").toArray();
  const draft = await save(NEW);
  await say({ type: "mail.draft.discard", account: work, draft });
  assert.deepEqual([rows(), (await row()).draft], [[], OLD]);
  await save(NEW, { key: "compose-2" });
  await say({ type: "mail.send", compose: compose(NEW, { key: "compose-2" }), hold: 0 });
  while (!sent.some((answer) => answer.type === "mail.outbox" && answer.items?.some((one: any) => one.state === "sent"))) await new Promise((done) => setTimeout(done, 5));
  assert.deepEqual(rows(), []);
  await save(NEW, { key: "compose-3" });
  assert.equal(rows().length, 1);
  await inside.connectionRemoved("gmail", "ca_work");
  assert.deepEqual(rows(), []);
});

test("a send from Home that Gmail refuses or never confirms changes nothing in Mail", async (t) => {
  const { composio, save, reply, mine, said, row } = await both(t);
  await save(NEW);
  const saved = (await row()).saved_reply.version;
  for (const status of [400, 500]) {
    composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? { status } : undefined;
    await reply(NEW, { saved });
    assert.deepEqual([mine.drafts.size, said("mail.replied")], [1, []]);
  }
});
