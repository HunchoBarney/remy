import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test, type TestContext } from "node:test";
import { connectionKey } from "../src/apps.ts";
import { CHECK_REPLACEMENT, CHECK_REPLY } from "../src/mail-contract.ts";
import { FakeComposio, FakeMailbox, type Fault } from "./fake-gmail.ts";
import { memorySql } from "./sqlite.ts";
import { onPress } from "./review-reply.ts";

registerHooks({
  resolve: (specifier, context, next) => specifier === "cloudflare:workers"
    ? { url: "data:text/javascript,export class DurableObject { constructor(ctx,env){this.ctx=ctx;this.env=env} } export class WorkerEntrypoint {}", shortCircuit: true }
    : next(specifier, context),
});
const { Home } = await import("../src/index.ts");
const { Feed, SOURCES } = await import("../src/feed.ts");

const work = await connectionKey("gmail", "ca_work");
const HOUR = 3_600_000;
const OLD = "Thanks Dana, all fine with me.";
const NEW = "Please hold off, I can't agree to this.";

/** The reply ends in `fault`, and from then on Gmail can't be read to see whether it went. */
const unclear = (fault: Fault) => {
  let asked = false;
  return (tool: string): Fault | undefined => {
    if (tool === "GMAIL_REPLY_TO_THREAD") { asked = true; return fault; }
    return asked && tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" ? { status: 500 } : undefined;
  };
};

/** Kay's Home and Mail on one brain, with Dana's question waiting and Remy's suggested reply to it. */
async function both(t: TestContext, mail = true, incoming = Date.now() - HOUR) {
  for (const name of ["log", "warn", "error"] as const) t.mock.method(console, name, () => {});
  const composio = new FakeComposio();
  const mine = composio.connect("ca_work", new FakeMailbox("kay@work.example"));
  t.mock.method(globalThis, "fetch", composio.fetch as typeof fetch);
  const stored = new Map<string, unknown>([["homeName", "owner"]]);
  const sockets: unknown[] = [];
  const pending: Promise<unknown>[] = [];
  const directory = { idFromName: String, get: () => ({ callsTake: async (_home: string, _service: string, count: number) => ({ granted: count }), milestone: async () => {} }) };
  let instance = new Home({
    storage: {
      sql: memorySql(), get: async (key: string) => structuredClone(stored.get(key)), setAlarm: async () => {},
      put: async (key: string, value: unknown) => { stored.set(key, structuredClone(value)); },
      delete: async (keys: string | string[]) => [keys].flat().filter((key) => stored.delete(key)).length,
    },
    getWebSockets: () => sockets, waitUntil: (promise: Promise<unknown>) => { pending.push(promise); },
  } as never, { COMPOSIO_API_KEY: "key", DIRECTORY: directory, MAIL_VIEW: mail ? "on" : "off" } as never);
  const inside = instance as any;
  const homes = [inside];
  t.after(() => { for (const one of homes) for (const timer of one.mailDesk?.desk.outbox.timers.values() ?? []) clearTimeout(timer); });
  let attachment: unknown = { home: "owner", node: "mac", conn: "c1", kind: "mac" };
  const sent: any[] = [];
  const ws = { readyState: 1, serializeAttachment: (value: unknown) => { attachment = structuredClone(value); }, deserializeAttachment: () => structuredClone(attachment), send: (message: string) => { sent.push(JSON.parse(message)); } };
  sockets.push(ws);
  const settle = async () => { while (pending.length) await pending.shift(); };
  let asked = 0;
  /** What answers a request, once everything it started is done. */
  const say = (message: Record<string, any>) => onPress(instance, { id: String(++asked), ...message }, wire, ["a1"]);
  const wire = async (message: Record<string, unknown>) => {
    const id = message.id ?? String(++asked);
    const start = sent.length;
    await instance.webSocketMessage(ws as never, JSON.stringify({ id, ...message }));
    await settle();
    return sent.slice(start).filter((answer) => answer.id === id).at(-1);
  };
  mine.add({ id: "a1", thread: "a", from: "Dana Wu <dana@acme.example>", subject: "Contract", text: "Can you confirm the 60 day exit?", at: incoming, labels: ["INBOX", "UNREAD"] });
  const row = async () => (await say({ type: "feed.get", mail: true })).mail.find((one: any) => one.title === "Contract");
  const { id: item } = await row();
  inside.feed.keepDraft(inside.feed.item(item, true) ?? inside.feed.listed(item), OLD);
  const compose = (text: string, more: Record<string, unknown> = {}) => ({ key: "compose-1", account: work, to: ["dana@acme.example"], subject: "Re: Contract", text, thread: "a", ...more });
  return {
    composio, mine, inside, item, sent, row, say, wire, ws, settle, compose, stored,
    restart: (enabled?: boolean, core?: "owner" | "off") => {
      const env = enabled === undefined ? inside.env : { ...inside.env, MAIL_VIEW: enabled ? "on" : "off" };
      instance = core ? new Home({ ...inside.ctx, id: { equals: (id: string) => id === "owner" } }, { ...env, CORE: core, HOME: { idFromName: String } }) : new Home(inside.ctx, env);
      homes.push(instance);
      return instance as any;
    },
    /** Another email from Dana in the same conversation, on Home. */
    asksAgain: async (at: number) => {
      mine.add({ id: "a2", thread: "a", from: "Dana Wu <dana@acme.example>", subject: "Contract", text: "Still sure?", at, labels: ["INBOX", "UNREAD"] });
      inside.mailChanged("owner");
      await settle();
      return row();
    },
    mailed: (key = "compose-1") => until(() => sent.some((one) => one.type === "mail.outbox" && one.items?.some((out: any) => out.key === key && out.state === "sent"))),
    out: () => mine.messages.filter((one) => one.labels.includes("SENT")).map((one) => one.text),
    save: async (text: string, more?: Record<string, unknown>) => (await say({ type: "mail.draft.save", compose: compose(text, more) })).draft as string,
    open: async () => (await say({ type: "feed.detail", item })).item,
    reply: (text: string, seen: { saved?: number; edited?: boolean; over?: number } = {}) => say({ type: "feed.send", replies: [{ item, text, ...seen }] }),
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
  assert.deepEqual(said("mail.replied"), [{ type: "mail.replied", account: work, thread: "a", draft, key: "compose-1" }]);
  assert.equal((await row())?.saved_reply, undefined);
});

test("a Home from before saved replies sends one only when it is what he saved", async (t) => {
  const { save, reply, replies } = await both(t);
  await save(NEW);
  assert.deepEqual((await reply(OLD)).sent, []);
  await reply(NEW);
  assert.deepEqual(replies(), [NEW]);
});

test("the reply in Mail he turns down on Home is gone from Gmail and Mail once the other one goes", async (t) => {
  const { row, save, reply, replies, mine, said, say, compose } = await both(t);
  const draft = await save(NEW);
  await reply("Call me first.", { over: (await row()).saved_reply.version });
  assert.deepEqual([replies(), mine.drafts.size, said("mail.replied")], [["Call me first."], 0, [{ type: "mail.replied", account: work, thread: "a", draft, key: "compose-1" }]]);
  assert.match((await say({ type: "mail.send", compose: compose(NEW, { draft }), hold: 0 })).error, /another reply/);
  assert.match((await say({ type: "mail.draft.save", compose: compose(NEW, { draft }) })).error, /another reply/);
  assert.deepEqual([(await say({ type: "mail.outbox", writing: ["compose-1", draft, "compose-9"] })).over, replies(), mine.drafts.size], [["compose-1", draft], ["Call me first."], 0]);
});

test("a draft he turned down stays hidden and can't be sent while Gmail won't delete it, and goes when it will", async (t) => {
  const { row, save, reply, mine, say, compose, composio, settle } = await both(t);
  const draft = await save(NEW);
  composio.fault = (tool) => tool === "GMAIL_DELETE_DRAFT" ? { status: 500 } : undefined;
  await reply("Call me first.", { over: (await row()).saved_reply.version });
  const read = async () => (await say({ type: "mail.thread", account: work, thread: "a" })).thread;
  const before = await read();
  assert.deepEqual([mine.drafts.size, before.messages.some((one: any) => one.draft !== undefined), before.labels.includes("DRAFT"), before.saved], [1, false, false, undefined]);
  assert.match((await say({ type: "mail.send", compose: compose(NEW, { draft }), hold: 0 })).error, /another reply/);
  composio.fault = undefined;
  await read();
  await settle();
  assert.equal(mine.drafts.size, 0);
});

test("what he writes after turning a draft down is a new draft", async (t) => {
  const { row, save, reply, mine } = await both(t);
  const draft = await save(NEW);
  await reply("Call me first.", { over: (await row()).saved_reply.version });
  const next = await save("One more thing.", { draft });
  assert.notEqual(next, draft);
  assert.deepEqual([[...mine.drafts.keys()], (await row())?.draft], [[next], "One more thing."]);
});

test("a draft he turned down keeps the words he has since changed in Gmail, and one with files stays", async (t) => {
  const changed = await both(t);
  const draft = await changed.save(NEW);
  const over = (await changed.row()).saved_reply.version;
  changed.composio.delay = async (tool) => {
    if (tool === "GMAIL_REPLY_TO_THREAD") changed.mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, body: `${NEW} Really.`, thread_id: "a", recipient_email: "dana@acme.example" });
  };
  await changed.reply("Call me first.", { over });
  assert.deepEqual([changed.mine.drafts.size, changed.said("mail.replied")[0].draft], [1, undefined]);
  const filed = await both(t);
  const kept = await filed.save(NEW, { files: [{ key: "k", name: "a.pdf", mime: "application/pdf", size: 1 }] });
  await filed.reply("Call me first.", { over: (await filed.row()).saved_reply.version });
  assert.equal(filed.mine.drafts.size, 1);
  const shown = (await filed.say({ type: "mail.thread", account: work, thread: "a" })).thread.messages.find((one: any) => one.draft !== undefined);
  assert.equal(shown?.draft, kept);
});

for (const timing of ["before", "during", "unchanged"]) test(`a pending Home save cannot approve a later incoming message: ${timing}`, async (t) => {
  const { say, mine, compose, item, composio, replies } = await both(t);
  const save = Promise.withResolvers<void>();
  composio.delay = (tool) => tool === "GMAIL_CREATE_EMAIL_DRAFT" ? save.promise : undefined;
  const pending = say({ type: "mail.draft.save", compose: compose(NEW), base: 0 });
  await until(() => composio.of("GMAIL_CREATE_EMAIL_DRAFT").length === 1);
  const deliver = () => mine.add({ id: "a2", thread: "a", from: "Dana Wu <dana@acme.example>", subject: "Contract", text: "Please wait", at: Date.now() + 1, labels: ["INBOX", "UNREAD"] });
  if (timing === "before") deliver();
  const seen = timing === "before" ? ["a1", "a2"] : ["a1"];
  if (timing === "during") deliver();
  save.resolve();
  const saved = await pending;
  const press = (ids: string[]) => say({ type: "feed.send", replies: [{ item, text: NEW, key: "compose-1", over: saved.version, seen: ids }] });
  let result = await press(seen);
  if (timing === "during") {
    assert.deepEqual([result.sent, replies(), mine.drafts.get(saved.draft), composio.of("GMAIL_DELETE_DRAFT").length], [[], [], saved.revision, 0]);
    const reviewed = result.failed[0].newer;
    assert.deepEqual([reviewed.messages[0].text, reviewed.seen.includes("a2")], ["Please wait", true]);
    result = await press(reviewed.seen);
  }
  assert.deepEqual([result.sent, replies()], [[item], [NEW]]);
});

test("a save that builds on an older version is refused with the newer words, and the next one replaces them", async (t) => {
  const { row, say, compose, mine } = await both(t);
  const first = await say({ type: "mail.draft.save", compose: compose(OLD), base: 0 });
  assert.equal(first.version, (await row()).saved_reply.version);
  const refused = await say({ type: "mail.draft.save", compose: compose(NEW, { key: "compose-2" }), base: 0 });
  assert.deepEqual([refused.changed, refused.draft], [{ version: first.version, text: OLD }, first.draft]);
  assert.equal((await row()).draft, OLD);
  const chosen = await say({ type: "mail.draft.save", compose: compose(NEW, { key: "compose-2" }), base: first.version });
  assert.deepEqual([chosen.draft, chosen.changed, mine.drafts.size, (await row()).draft], [first.draft, undefined, 1, NEW]);
});

for (const explicit of [false, true]) test(`Keep this one: a Gmail edit before a second composer's retry survives with ${explicit ? "an explicit" : "an implicit"} draft id`, async (t) => {
  const { say, compose, mine, composio, item, replies } = await both(t);
  const first = await say({ type: "mail.draft.save", compose: compose(OLD), base: 0 });
  const key = "compose-2";
  const other = compose(NEW, { key, ...(explicit && { draft: first.draft }) });
  const { changed } = await say({ type: "mail.draft.save", compose: other, base: 0 });
  assert.deepEqual(changed, { version: first.version, text: OLD });
  mine.run("GMAIL_UPDATE_DRAFT", { draft_id: first.draft, thread_id: "a", recipient_email: "dana@acme.example", body: explicit ? OLD : "I've changed my mind" });
  const revised = mine.drafts.get(first.draft);
  const retry = await say({ type: "mail.draft.save", compose: other, base: changed.version });
  await say({ type: "feed.send", replies: [{ item, text: NEW, over: changed.version, key, seen: ["a1"] }] });
  assert.deepEqual([composio.of("GMAIL_UPDATE_DRAFT"), replies(), mine.drafts.get(first.draft)], [[], [], revised]);
  assert.match(retry.error, /Gmail/);
});

for (const words of [OLD, NEW]) test(`Home Send leaves a newer save from another window with ${words === OLD ? "identical" : "different"} words`, async (t) => {
  const { say, compose, item, mine, composio, replies, inside } = await both(t);
  const first = await say({ type: "mail.draft.save", compose: compose(OLD), base: 0 });
  const hold = Promise.withResolvers<void>();
  composio.delay = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? hold.promise : undefined;
  const sending = say({ type: "feed.send", replies: [{ item, text: OLD, saved: first.version, key: "compose-1", seen: ["a1"] }] });
  await until(() => replies().length === 1);
  const second = await say({ type: "mail.draft.save", compose: compose(words, { key: "compose-2", draft: first.draft }), base: first.version });
  const revised = mine.drafts.get(second.draft);
  hold.resolve();
  assert.deepEqual([(await sending).sent, replies()], [[item], [OLD]]);
  assert.ok(revised && second.version > first.version);
  assert.deepEqual([mine.drafts.get(second.draft), inside.feed.sql.exec("SELECT version FROM feed_saved").toArray()[0]?.version, composio.of("GMAIL_DELETE_DRAFT")], [revised, second.version, []]);
});

for (const timing of ["read", "send"]) test(`Home starts without a draft and leaves identical words saved during the Gmail ${timing}`, async (t) => {
  const { say, compose, item, mine, composio, replies, inside, said } = await both(t);
  const hold = Promise.withResolvers<void>();
  const tool = timing === "read" ? "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" : "GMAIL_REPLY_TO_THREAD";
  let paused = false;
  composio.delay = (name) => {
    if (name === tool && !paused) {
      paused = true;
      return hold.promise;
    }
  };
  const sending = say({ type: "feed.send", replies: [{ item, text: OLD, key: "compose-1", seen: ["a1"] }] });
  await until(() => paused);
  const second = await say({ type: "mail.draft.save", compose: compose(OLD, { key: "compose-2" }), base: 0 });
  const revision = mine.drafts.get(second.draft);
  hold.resolve();
  const answer = await sending;
  assert.ok(revision && second.version);
  assert.deepEqual([answer.sent, replies()], timing === "read" ? [[], []] : [[item], [OLD]]);
  assert.deepEqual(said("mail.replied").map(({ key, draft }) => [key, draft]), timing === "read" ? [] : [["compose-1", undefined]]);
  assert.deepEqual([mine.drafts.get(second.draft), draftsOf(mine), composio.of("GMAIL_DELETE_DRAFT")], [revision, [OLD], []]);
  assert.deepEqual(inside.feed.sql.exec("SELECT version, composer FROM feed_saved").toArray().map((row: any) => [row.version, row.composer]), [[second.version, "compose-2"]]);
});

for (const kind of ["lost", "id only", "chat"]) test(`Home cannot reuse a saved version after a ${kind} mapping`, async (t) => {
  const { say, compose, inside, mine, item, replies, composio, said } = await both(t);
  const run = mine.run.bind(mine);
  if (kind === "id only") mine.run = (tool, args) => {
    const result = run(tool, args) as any;
    return tool === "GMAIL_CREATE_EMAIL_DRAFT" ? { id: result.id } : result;
  };
  const first = await say({ type: "mail.draft.save", compose: compose(OLD), base: 0 });
  const update = { draft_id: first.draft, thread_id: "a", recipient_email: "dana@acme.example", body: kind === "chat" ? NEW : OLD };
  if (kind === "chat") {
    const apps = await inside.apps("owner");
    assert.ok((await apps.run({ tool: "GMAIL_UPDATE_DRAFT", account: { app: "gmail", id: "ca_work" }, arguments: update })).ok);
  } else {
    if (kind === "lost") inside.feed.sql.exec("DELETE FROM feed_made");
    run("GMAIL_UPDATE_DRAFT", update);
    mine.get(mine.drafts.get(first.draft)!)!.bytes = Buffer.from("Private changes");
  }
  const revised = mine.drafts.get(first.draft);
  const calls = composio.of("GMAIL_UPDATE_DRAFT").length;
  if (kind === "chat") await say({ type: "mail.draft.save", compose: compose(OLD, { key: "compose-2" }), base: first.version });
  await say({ type: "feed.send", replies: [{ item, text: OLD, saved: first.version, key: "compose-1", seen: ["a1"] }] });
  assert.deepEqual([composio.of("GMAIL_UPDATE_DRAFT").length, replies(), said("mail.replied"), composio.of("GMAIL_DELETE_DRAFT"), mine.drafts.get(first.draft)], [calls, [], [], [], revised]);
});

for (const delayed of [false, true]) test(`Keep this one: Mail's attachment-only draft holds Send ${delayed ? "after autosave" : "immediately"}`, async (t) => {
  const { say, compose, item, mine, composio, replies, said } = await both(t);
  const first = await say({ type: "mail.draft.save", compose: compose("", { files: [{ key: "k", name: "a.pdf", mime: "application/pdf", size: 5 }] }), base: 0 });
  const message = mine.drafts.get(first.draft);
  assert.ok(message && mine.get(message)?.files?.length);
  const key = "compose-2";
  const save = delayed ? await say({ type: "mail.draft.save", compose: compose(NEW, { key }), base: first.version }) : undefined;
  await say({ type: "feed.send", replies: [{ item, text: NEW, over: save?.version ?? first.version, key, seen: ["a1"] }] });
  assert.deepEqual([replies(), said("mail.replied"), mine.drafts.size, mine.drafts.get(first.draft), composio.of("GMAIL_DELETE_DRAFT")], [[], [], 1, message, []]);
});

test("Keep this one: a same-preview Gmail change needs a fresh review, then the new choice works", async (t) => {
  const { say, compose, item, mine, replies, later } = await both(t);
  const first = await say({ type: "mail.draft.save", compose: compose(OLD), base: 0 });
  mine.run("GMAIL_UPDATE_DRAFT", { draft_id: first.draft, thread_id: "a", recipient_email: "dana@acme.example", body: OLD });
  later();
  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  assert.notEqual(thread.saved, first.version - 40000);
  assert.equal(thread.saved_draft, first.draft);
  const key = "compose-2";
  const send = (over: number) => say({ type: "feed.send", replies: [{ item, text: NEW, over, key, seen: ["a1"] }] });
  await send(first.version);
  assert.deepEqual(replies(), []);
  assert.deepEqual([(await send(thread.saved)).sent, replies(), mine.drafts.size], [[item], [NEW], 0]);
});

test("a native conflict version cannot replace the words until Mail opens the actual draft", async (t) => {
  const { say, compose, mine, composio, later } = await both(t);
  const { id } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body: OLD }) as { id: string };
  const read = () => say({ type: "mail.thread", account: work, thread: "a" });
  const { thread } = await read(), opened = mine.drafts.get(id);
  mine.run("GMAIL_UPDATE_DRAFT", { draft_id: id, thread_id: "a", recipient_email: "dana@acme.example", body: "From the phone" });
  later();
  const changed = mine.drafts.get(id);
  await read();
  const save = (base: number, revision?: string) => say({ type: "mail.draft.save", compose: compose(NEW, { draft: id, opened: revision }), base });
  const conflict = await save(thread.saved, opened);
  assert.ok(conflict.changed.version && conflict.changed.text === undefined);
  for (const pin of [opened, undefined]) {
    const retry = await save(conflict.changed.version, pin);
    assert.deepEqual([retry.type, mine.drafts.get(id), composio.of("GMAIL_UPDATE_DRAFT").length], ["error", changed, 0]);
  }
  const fresh = (await read()).thread;
  const selected = fresh.messages.find((one: any) => one.draft === id);
  assert.deepEqual([selected.text, selected.id], ["From the phone", changed]);
  assert.equal((await save(fresh.saved, selected.id)).draft, id);
  assert.deepEqual([composio.of("GMAIL_UPDATE_DRAFT").length, draftsOf(mine)], [1, [NEW]]);
});

for (const change of ["incoming", "draft", "none"]) test(`the last conversation read still matches the reply he approved: ${change}`, async (t) => {
  const { mine, compose, say, composio, said, settle, replies } = await both(t);
  const { draft, revision, version } = await say({ type: "mail.draft.save", compose: compose(OLD), base: 0 });
  const run = mine.run.bind(mine);
  let reads = 0;
  mine.run = (tool, args) => {
    if (tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" && ++reads === 2) {
      if (change === "incoming") mine.add({ id: "a2", thread: "a", from: "Dana <dana@acme.example>", subject: "Contract", text: "Wait", labels: ["INBOX"] });
      if (change === "draft") run("GMAIL_UPDATE_DRAFT", { draft_id: draft, thread_id: "a", recipient_email: "dana@acme.example", body: "Phone" });
    }
    return run(tool, args);
  };
  await say({ type: "mail.send", compose: compose(NEW, { draft, opened: revision, base: version, shown: ["a1"] }), hold: 0 });
  const done = () => said("mail.outbox").flatMap((one) => one.items ?? []).find((one) => ["sent", "failed"].includes(one.state));
  await until(() => !!done());
  await settle();
  assert.deepEqual([done().state, replies(), composio.of("GMAIL_DELETE_DRAFT").length, composio.of("GMAIL_UPDATE_DRAFT").length],
    change === "none" ? ["sent", [NEW], 1, 0] : ["failed", [], 0, 0]);
  assert.ok(reads >= 2);
  if (change !== "none") assert.deepEqual(draftsOf(mine), [change === "draft" ? "Phone" : OLD]);
});

for (const which of [0, 1]) test(`editing either Gmail draft without a primary: ${which}`, async (t) => {
  const { mine, compose, say, composio } = await both(t);
  for (const body of [OLD, "Other"]) mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body });
  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  assert.equal(thread.saved_draft, undefined);
  const drafts = thread.messages.filter((one: any) => one.draft);
  assert.equal(drafts.length, 2);
  const { id, draft } = drafts[which], other = drafts[1 - which];
  const save = (opened?: string) => say({ type: "mail.draft.save", compose: compose(NEW, { draft, opened }) });
  for (const stale of [undefined, other.id]) assert.equal((await save(stale)).type, "error");
  const saved = await save(id);
  assert.deepEqual([saved.draft, saved.revision, mine.get(saved.revision)?.text], [draft, mine.drafts.get(draft), NEW]);
  assert.notEqual(saved.revision, id);
  assert.equal((await save(id)).type, "error");
  assert.deepEqual([mine.drafts.get(other.draft), mine.get(other.id)?.text, mine.drafts.size, composio.of("GMAIL_UPDATE_DRAFT").length], [other.id, other.text, 2, 1]);
});

test("removing the final upload cannot retire another window's newer secondary reply", async (t) => {
  const { mine, compose, say, composio, row } = await both(t);
  mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body: OLD });
  const [[draft, opened]] = mine.drafts;
  const primary = await say({ type: "mail.draft.save", compose: compose("Primary"), base: 0 });
  const files = [{ key: "upload", name: "terms.pdf", mime: "application/pdf", size: 5 }];
  const save = (key: string, text: string, revision: string) => say({ type: "mail.draft.save", compose: compose(text, { key, draft, opened: revision, files }) });
  const a = await save("compose-a", OLD, opened);
  const b = await save("compose-b", "Newer", a.revision);
  assert.ok(b.revision && b.revision !== a.revision);
  const fresh = await say({ type: "mail.draft.save", compose: compose(NEW, { key: "compose-a" }) });
  assert.ok(fresh.draft && fresh.draft !== draft);
  const result = await say({ type: "mail.draft.discard", account: work, draft, opened: a.revision });
  assert.deepEqual([result.type, composio.of("GMAIL_DELETE_DRAFT").length, mine.drafts.get(draft), mine.get(b.revision)?.text, mine.get(b.revision)?.files?.[0].id], ["error", 0, b.revision, "Newer", "upload"]);
  assert.deepEqual([mine.drafts.get(primary.draft), mine.get(fresh.revision)?.text], [primary.revision, NEW]);
  assert.equal((await row()).saved_reply.version, primary.version);
});

for (const primary of [true, false]) for (const change of ["add", "remove", "replace"]) for (const save of [false, true]) test(`local uploads after autosave: ${change}, primary ${primary}, save ${save}`, async (t) => {
  const { mine, compose, say, composio, inside, out } = await both(t);
  if (!primary) mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body: OLD });
  const tracked = await say({ type: "mail.draft.save", compose: compose(primary ? OLD : "Other reply"), base: 0 });
  const [draft] = mine.drafts.keys();
  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  const opened = thread.messages.find((one: any) => one.draft === draft).id;
  const a = { key: "local-a", name: "terms.pdf", mime: "application/pdf", size: 10 }, b = { ...a, key: "local-b", name: "more.pdf" };
  const key = "compose-edit", original = change === "remove" ? [a, b] : [a];
  const before = await say({ type: "mail.draft.save", compose: compose(OLD, { key, draft, opened, files: original }), base: primary ? tracked.version : undefined });
  assert.equal(before.revision, mine.drafts.get(draft));
  const files = change === "add" ? [a, b] : change === "remove" ? [b] : [{ ...a, key: "not-mine" }];
  const edit = compose(NEW, { key, draft, files, opened: before.revision, base: before.version });
  if (save) {
    const response = await say({ type: "mail.draft.save", compose: edit, base: before.version, opened: before.revision });
    assert.equal(response.type, change === "replace" ? "error" : "mail.draft");
    if (change !== "replace") assert.deepEqual(mine.get(response.revision)?.files?.map((one) => one.id), files.map((one) => one.key));
    if (change !== "replace") {
      const send = compose(NEW, { key, draft, files, opened: response.revision, base: response.version });
      await say({ type: "mail.send", compose: send, hold: 10_000 });
      inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", Date.now());
      await inside.mailDesk.desk.outbox.run();
      assert.deepEqual(mine.messages.filter((one) => one.labels.includes("SENT")).map((one) => one.files?.map((file) => file.id)), [files.map((one) => one.key)]);
      assert.equal(mine.drafts.has(draft), false);
    }
  } else {
    await say({ type: "mail.send", compose: edit, hold: 10_000 });
    inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", Date.now());
    await inside.mailDesk.desk.outbox.run();
    assert.deepEqual(out(), change === "replace" ? [] : [NEW]);
    if (change !== "replace") assert.deepEqual(mine.messages.find((one) => one.labels.includes("SENT"))?.files?.map((one) => one.id), files.map((one) => one.key));
  }
  if (change === "replace") assert.deepEqual([mine.drafts.get(draft), composio.of("GMAIL_UPDATE_DRAFT").length, composio.of("GMAIL_DELETE_DRAFT").length], [before.revision, 1, 0]);
  if (!primary) assert.equal(mine.drafts.get(tracked.draft), tracked.revision);
});

test("two windows cannot both save over one secondary revision", async (t) => {
  const { mine, compose, say, composio, out } = await both(t);
  mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body: OLD });
  const primary = await say({ type: "mail.draft.save", compose: compose("Primary"), base: 0 });
  const [draft] = mine.drafts.keys();
  const opened = mine.drafts.get(draft);
  const edit = (key: string, text: string, revision = opened) => say({ type: "mail.draft.save", compose: compose(text, { key, draft, opened: revision }) });
  const hold = Promise.withResolvers<void>();
  const updates = () => composio.of("GMAIL_UPDATE_DRAFT").length;
  composio.delay = (tool) => tool === "GMAIL_UPDATE_DRAFT" && updates() === 1 ? hold.promise : undefined;
  const first = edit("compose-first", "A");
  await until(() => updates() === 1);
  const other = await edit("compose-other", "B").finally(() => hold.resolve());
  const one = await first;
  assert.deepEqual([one.type, other.type, updates(), mine.drafts.get(draft), mine.get(one.revision)?.text], ["mail.draft", "error", 1, one.revision, "A"]);
  assert.equal((await edit("compose-other", "B")).type, "error");
  const next = await edit("compose-other", "B", one.revision);
  assert.deepEqual([mine.drafts.get(draft), mine.get(next.revision)?.text, updates(), mine.drafts.get(primary.draft), out()], [next.revision, "B", 2, primary.revision, []]);
});

test("a pending secondary save leaves a different draft editable", async (t) => {
  const { mine, compose, say, composio, out } = await both(t);
  const native = (body: string) => (mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body }) as { id: string }).id;
  const left = native("Left"), right = native("Right");
  const primary = await say({ type: "mail.draft.save", compose: compose("Primary"), base: 0 });
  const edit = (draft: string, text: string) => say({ type: "mail.draft.save", compose: compose(text, { key: "compose-" + draft, draft, opened: mine.drafts.get(draft) }) });
  const hold = Promise.withResolvers<void>();
  const updates = () => composio.of("GMAIL_UPDATE_DRAFT").length;
  composio.delay = (tool) => tool === "GMAIL_UPDATE_DRAFT" && updates() === 1 ? hold.promise : undefined;
  const first = edit(left, "A");
  await until(() => updates() === 1);
  const other = await edit(right, "B").finally(() => hold.resolve());
  const one = await first;
  assert.deepEqual([one.draft, other.draft, updates(), mine.get(one.revision)?.text, mine.get(other.revision)?.text], [left, right, 2, "A", "B"]);
  assert.deepEqual([mine.drafts.get(primary.draft), out()], [primary.revision, []]);
});

async function uploadedReply(t: TestContext, primary: boolean) {
  const { mine, compose, say, composio, inside, out, restart } = await both(t);
  if (!primary) mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body: OLD });
  const tracked = await say({ type: "mail.draft.save", compose: compose(primary ? OLD : "Other reply"), base: 0 });
  const [draft] = mine.drafts.keys();
  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  const opened = thread.messages.find((one: any) => one.draft === draft).id;
  const a = { key: "local-a", name: "terms.pdf", mime: "application/pdf", size: 10 };
  const key = "compose-edit";
  const saved = await say({ type: "mail.draft.save", compose: compose(OLD, { key, draft, opened, files: [a] }), base: primary ? tracked.version : undefined });
  assert.equal(saved.revision, mine.drafts.get(draft));
  if (!primary) assert.equal(saved.version, undefined);
  return { mine, compose, say, composio, inside, out, restart, tracked, draft, a, key, saved };
}

for (const primary of [true, false]) for (const save of [true, false]) for (const change of ["none", "metadata", "wrong draft", "wrong revision", "external", "cold", "unscoped", "wrong thread", "wrong account", "during lookup", "extra file"]) test(`swap uploaded A for B: ${change}, save ${save}, primary ${primary}`, async (t) => {
  const { mine, compose, say, composio, inside, out, restart, tracked, draft, key, saved } = await uploadedReply(t, primary);
  const source = { thread: change === "wrong thread" ? "other" : "a", draft: change === "wrong draft" ? "another" : draft, opened: change === "wrong revision" ? "older" : saved.revision };
  const file = { name: "replacement.pdf", mime: "application/pdf", size: 10 };
  if (change === "wrong account") {
    composio.connect("ca_other", new FakeMailbox("alex@other.example"));
    await inside.mailDesk.desk.forget();
  }
  const account = change === "wrong account" ? await connectionKey("gmail", "ca_other") : work;
  const issued = await say({ type: "mail.upload", account, ...file, md5: "0".repeat(32), source: change === "unscoped" ? undefined : source });
  assert.equal(issued.type, "mail.upload");
  const files = [{ key: issued.key, ...file, size: change === "metadata" ? 11 : 10 }];
  if (change === "external") mine.run("GMAIL_UPDATE_DRAFT", { thread_id: "a", draft_id: draft, body: "From another window" });
  if (change === "extra file") mine.get(saved.revision)!.files!.push({ id: "other", ...file });
  let before = mine.drafts.get(draft);
  const start = composio.of("GMAIL_UPDATE_DRAFT").length, creates = composio.of("GMAIL_CREATE_EMAIL_DRAFT").length;
  if (change === "during lookup") {
    const run = mine.run.bind(mine);
    mine.run = (tool, args) => {
      const result = run(tool, args);
      if (tool === "GMAIL_LIST_DRAFTS" && before === saved.revision) {
        run("GMAIL_UPDATE_DRAFT", { thread_id: "a", draft_id: draft, body: "Another window" });
        before = mine.drafts.get(draft);
      }
      return result;
    };
  }
  const current = change === "cold" ? restart() : inside;
  let edit = compose(NEW, { key, draft, files, opened: saved.revision, base: saved.version, shown: ["a1"] });
  if (save) {
    const ack = await say({ type: "mail.draft.save", compose: edit, opened: saved.revision, base: saved.version });
    if (change === "none") {
      assert.deepEqual([ack.type, ack.draft, mine.get(ack.revision)?.files?.map((one) => one.id)], ["mail.draft", draft, [issued.key]]);
      edit = { ...edit, opened: ack.revision, base: ack.version };
    } else assert.equal(ack.type, "error");
  }
  await say({ type: "mail.send", compose: edit, hold: 10_000 });
  inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", Date.now());
  await current.mailDesk.desk.outbox.run();
  const sent = mine.messages.filter((one) => one.labels.includes("SENT"));
  assert.deepEqual([out(), sent.map((one) => one.files?.map((f) => f.id)), composio.of("GMAIL_UPDATE_DRAFT").length - start], change === "none" ? [[NEW], [[issued.key]], Number(save)] : [[], [], 0]);
  assert.equal(composio.of("GMAIL_CREATE_EMAIL_DRAFT").length, creates);
  if (change === "during lookup") assert.notEqual(before, saved.revision);
  if (change !== "none") assert.deepEqual([mine.drafts.get(draft), composio.of("GMAIL_DELETE_DRAFT")], [before, []]);
  if (!primary) assert.equal(mine.drafts.get(tracked.draft), tracked.revision);
});

for (const primary of [true, false]) for (const lost of [true, false]) test(`swap after a failed update: primary ${primary}, lost ${lost}`, async (t) => {
  const { mine, compose, say, composio, out, tracked, draft, key, saved } = await uploadedReply(t, primary);
  const source = { thread: "a", draft, opened: saved.revision };
  const file = { name: "replacement.pdf", mime: "application/pdf", size: 10 };
  const issued = await say({ type: "mail.upload", account: work, ...file, md5: "0".repeat(32), source });
  const edit = compose(NEW, { key, draft, files: [{ key: issued.key, ...file }], opened: saved.revision });
  const save = () => say({ type: "mail.draft.save", compose: edit, opened: saved.revision, base: saved.version });
  const updates = () => composio.of("GMAIL_UPDATE_DRAFT").length, start = updates();
  composio.fault = (tool) => tool === "GMAIL_UPDATE_DRAFT" ? (lost ? "lost" : { status: 429 }) : undefined;
  assert.equal((await save()).type, "error");
  composio.fault = undefined;
  assert.equal(updates(), start + 1);
  assert.deepEqual([(await save()).type, updates()], lost ? ["error", start + 1] : ["mail.draft", start + 2]);
  assert.deepEqual([mine.get(mine.drafts.get(draft)!)?.files?.map((one) => one.id), composio.of("GMAIL_DELETE_DRAFT"), out()], [[issued.key], [], []]);
  if (!primary) assert.equal(mine.drafts.get(tracked.draft), tracked.revision);
});

for (const primary of [true, false]) for (const action of ["delay", "retry", "retry after Open", "retry after change", "send after refusal", "lost", "lost after Open", "to", "bcc", "save to", "save bcc"]) test(`file-free replacement: ${action}, primary ${primary}`, async (t) => {
  const { mine, compose, say, composio, inside, out, tracked, draft, key: original, saved } = await uploadedReply(t, primary);
  const key = action.endsWith("after Open") ? "compose-open" : original;
  const create = () => say({ type: "mail.draft.save", compose: compose(NEW, { key }), opened: saved.revision });
  const sends = () => composio.of("GMAIL_REPLY_TO_THREAD");
  const made = () => composio.of("GMAIL_CREATE_EMAIL_DRAFT").length;
  const start = made();
  const send = async (copy: typeof saved, edit = {}) => {
    const mail = compose(NEW, { key, draft: copy.draft, opened: copy.revision, base: copy.version, shown: ["a1"], files: [], ...edit });
    await say({ type: "mail.send", compose: mail, hold: 10_000 });
    inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", Date.now());
    await inside.mailDesk.desk.outbox.run();
    assert.deepEqual([out(), sends().map(({ args }) => args.attachment)], [[NEW], [undefined]]);
    if (!primary) assert.equal(mine.drafts.get(tracked.draft), tracked.revision);
  };
  if (action.startsWith("lost") || action.startsWith("retry") || action === "send after refusal") {
    composio.fault = (tool) => tool === "GMAIL_CREATE_EMAIL_DRAFT" ? (action.startsWith("lost") ? "lost" : { status: 429 }) : undefined;
    assert.equal((await create()).type, "error");
    composio.fault = undefined;
    assert.deepEqual([made(), mine.drafts.get(draft), composio.of("GMAIL_DELETE_DRAFT"), out()], [start + 1, saved.revision, [], []]);
    if (action.startsWith("lost")) {
      assert.equal((await create()).type, "error");
      assert.deepEqual([made(), [...mine.drafts.values()].filter((id) => mine.get(id)?.text === NEW).length, out()], [start + 1, 1, []]);
      return;
    }
    if (action === "retry after change") {
      mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, thread_id: "a", body: "Newer", bcc: ["sam@acme.example"] });
      const before = [...mine.drafts];
      assert.deepEqual([(await create()).type, made(), [...mine.drafts], composio.of("GMAIL_DELETE_DRAFT"), out()], ["error", start + 1, before, [], []]);
      return;
    }
    if (action === "send after refusal") return send(saved);
  }
  const wait = Promise.withResolvers<void>();
  if (action === "delay") composio.delay = (tool) => tool === "GMAIL_CREATE_EMAIL_DRAFT" ? wait.promise : undefined;
  const pending = create();
  if (action === "delay") {
    await until(() => made() === start + 1);
    assert.deepEqual([mine.drafts.get(draft), composio.of("GMAIL_DELETE_DRAFT"), sends()], [saved.revision, [], []]);
    wait.resolve();
  }
  let copy = await pending;
  assert.equal(copy.type, "mail.draft");
  assert.notEqual(copy.draft, draft);
  assert.equal(copy.version !== undefined, primary);
  await say({ type: "mail.draft.discard", account: work, draft, opened: saved.revision });
  assert.deepEqual([mine.drafts.has(draft), mine.drafts.get(copy.draft), mine.get(copy.revision)?.files], [false, copy.revision, undefined]);
  const added = ["lee@acme.example"];
  const edit = action.endsWith("to") ? { to: ["dana@acme.example", ...added] } : action.endsWith("bcc") ? { bcc: added } : {};
  if (action.startsWith("save")) {
    const again = await say({ type: "mail.draft.save", compose: compose(NEW, { key, draft: copy.draft, opened: copy.revision, ...edit }), base: copy.version });
    assert.deepEqual([again.type, again.draft], ["mail.draft", copy.draft]);
    assert.notEqual(again.revision, copy.revision);
    copy = again;
  }
  await send(copy, edit);
  const { extra_recipients, bcc } = sends()[0].args;
  assert.deepEqual([extra_recipients, bcc], [action.endsWith("to") ? added : undefined, action.endsWith("bcc") ? added : undefined]);
  if (action === "delay" || action.startsWith("retry")) assert.equal(mine.drafts.has(copy.draft), false);
});

for (const changed of [true, false]) test(`a refused update after replacing the last upload, changed: ${changed}`, async (t) => {
  const { mine, compose, say, composio, inside, out, key, draft, saved } = await uploadedReply(t, true);
  const copy = await say({ type: "mail.draft.save", compose: compose(NEW, { key }), opened: saved.revision });
  assert.equal(copy.type, "mail.draft");
  await say({ type: "mail.draft.discard", account: work, draft, opened: saved.revision });
  const edit = (value: typeof copy) => compose(NEW, { key, draft: value.draft, opened: value.revision, bcc: ["lee@acme.example"] });
  const update = () => say({ type: "mail.draft.save", compose: edit(copy), base: copy.version });
  const count = () => composio.of("GMAIL_UPDATE_DRAFT").length;
  const start = count();
  composio.fault = (tool) => tool === "GMAIL_UPDATE_DRAFT" ? { status: 429 } : undefined;
  assert.deepEqual([(await update()).type, count(), mine.drafts.get(copy.draft)], ["error", start + 1, copy.revision]);
  composio.fault = undefined;
  if (changed) mine.run("GMAIL_UPDATE_DRAFT", { thread_id: "a", draft_id: copy.draft, body: "External" });
  const before = mine.drafts.get(copy.draft);
  const next = await update();
  if (changed) return assert.deepEqual([next.type, count(), mine.drafts.get(copy.draft), out()], ["error", start + 1, before, []]);
  assert.deepEqual([next.type, next.draft, count(), mine.get(next.revision)?.bcc], ["mail.draft", copy.draft, start + 2, "lee@acme.example"]);
  await say({ type: "mail.send", compose: { ...edit(next), base: next.version, shown: ["a1"], files: [] }, hold: 10_000 });
  inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", Date.now());
  await inside.mailDesk.desk.outbox.run();
  assert.deepEqual([out(), composio.of("GMAIL_REPLY_TO_THREAD").map(({ args }) => args.bcc)], [[NEW], [["lee@acme.example"]]]);
});

for (const recipient of [true, false]) test(`two native drafts, editing the replacement before it returns, Bcc: ${recipient}`, async (t) => {
  const { mine, compose, say, composio, inside, out } = await both(t);
  const native = (body: string) => (mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body }) as { id: string }).id;
  const other = native("Separate"), original = mine.drafts.get(other), draft = native(OLD);
  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  assert.equal(thread.saved_draft, undefined);
  const file = { key: "local-a", name: "terms.pdf", mime: "application/pdf", size: 10 };
  const save = (text: string, fields: Record<string, unknown>, opened?: string) => say({ type: "mail.draft.save", compose: compose(text, fields), opened });
  const saved = await save(OLD, { draft, opened: mine.drafts.get(draft), files: [file] });
  assert.deepEqual([saved.type, saved.version], ["mail.draft", undefined]);
  const hold = Promise.withResolvers<void>();
  composio.delay = (tool) => tool === "GMAIL_CREATE_EMAIL_DRAFT" ? hold.promise : undefined;
  const making = save(NEW, {}, saved.revision);
  await until(() => composio.of("GMAIL_CREATE_EMAIL_DRAFT").length === 1);
  const text = recipient ? NEW : "Another edit";
  const edit = recipient ? { bcc: ["lee@acme.example"] } : {};
  hold.resolve();
  const copy = await making;
  assert.deepEqual([copy.type, copy.version], ["mail.draft", undefined]);
  await say({ type: "mail.draft.discard", account: work, draft, opened: saved.revision });
  const next = await save(text, { draft: copy.draft, opened: copy.revision, ...edit });
  assert.deepEqual([next.type, next.draft, mine.get(next.revision)?.text, mine.get(next.revision)?.bcc], ["mail.draft", copy.draft, text, edit.bcc?.[0] ?? ""]);
  await say({ type: "mail.send", compose: compose(text, { draft: next.draft, opened: next.revision, shown: ["a1"], files: [], ...edit }), hold: 10_000 });
  inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", Date.now());
  await inside.mailDesk.desk.outbox.run();
  assert.deepEqual([mine.drafts.get(other), out(), composio.of("GMAIL_CREATE_EMAIL_DRAFT").length], [original, [text], 1]);
});

for (const field of ["to", "bcc"]) for (const pause of [true, false]) test(`edit a newly opened plain native reply: ${field}, pause ${pause}`, async (t) => {
  const { mine, say, compose, composio, inside, out } = await both(t);
  const { id: draft } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body: OLD }) as { id: string };
  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  const edit = field === "to" ? { to: ["dana@acme.example", "lee@acme.example"] } : { bcc: ["lee@acme.example"] };
  let opened = mine.drafts.get(draft), base = thread.saved;
  if (pause) {
    const ack = await say({ type: "mail.draft.save", compose: compose(OLD, { draft, opened, ...edit }), base });
    assert.deepEqual([ack.type, ack.draft], ["mail.draft", draft]);
    opened = ack.revision;
    base = ack.version;
  }
  await say({ type: "mail.send", compose: compose(OLD, { draft, opened, base, shown: ["a1"], ...edit }), hold: 10_000 });
  inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", Date.now());
  await inside.mailDesk.desk.outbox.run();
  const hands = composio.of("GMAIL_REPLY_TO_THREAD").map(({ args }) => field === "to" ? args.extra_recipients : args.bcc);
  assert.deepEqual([out(), hands, composio.of("GMAIL_UPDATE_DRAFT").length], [[OLD], [["lee@acme.example"]], Number(pause)]);
});

async function lateReply(t: TestContext, primary: boolean, undo: boolean, cold = false) {
  const { mine, compose, say, composio, inside, out, restart, tracked, draft, a, key, saved } = await uploadedReply(t, primary);
  const first = compose(OLD, { key, draft, opened: saved.revision, base: saved.version, files: [a] });
  await say({ type: "mail.send", compose: first, hold: 10_000 });
  inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", Date.now() - 4 * 60_000);
  await inside.mailDesk.desk.outbox.run();
  assert.deepEqual([inside.mailDesk.desk.outbox.item(key).state, out()], ["failed", []]);
  const current = cold ? restart(true) : inside;
  const { item } = await say({ type: "mail.outbox.item", key });
  assert.deepEqual([item.compose.opened, item.compose.files], [saved.revision, [a]]);
  if (undo) {
    await say({ type: "mail.send", compose: item.compose, hold: 10_000 });
    await say({ type: "mail.unsend", key });
  } else await say({ type: "mail.outbox.clear", key });
  return { item, saved, tracked, draft, a, mine, current, inside, out, say, composio };
}

for (const primary of [true, false]) for (const undo of [true, false]) for (const cold of [true, false]) test(`remove the final upload after a late hold: primary ${primary}, Undo ${undo}, Brain restart ${cold}`, async (t) => {
  const { item, saved, tracked, draft, mine, current, inside, out, say, composio } = await lateReply(t, primary, undo, cold);
  const next = { ...item.compose, key: "compose-restored", files: [] };
  await say({ type: "mail.send", compose: next, hold: 10_000 });
  inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", Date.now());
  const box = current.mailDesk.desk.outbox;
  await box.run();
  assert.deepEqual([box.item(next.key).state, out(), composio.of("GMAIL_REPLY_TO_THREAD").map(({ args }) => args.attachment)],
    cold ? ["failed", [], []] : ["sent", [OLD], [undefined]]);
  if (cold) assert.deepEqual([mine.drafts.get(draft), composio.of("GMAIL_DELETE_DRAFT")], [saved.revision, []]);
  if (!primary) assert.equal(mine.drafts.get(tracked.draft), tracked.revision);
});

for (const primary of [true, false]) for (const change of ["cold", "external"]) test(`a restored file-free copy needs its original proof: primary ${primary}, ${change}`, async (t) => {
  const { item, saved, tracked, draft, mine, inside, out, say, composio } = await lateReply(t, primary, false, change === "cold");
  if (change === "external") mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, thread_id: "a", body: "Newer", bcc: ["sam@acme.example"] });
  const before = [...mine.drafts];
  const next = { ...item.compose, key: "compose-restored", draft: undefined, opened: undefined, files: undefined, text: NEW };
  const result = await say({ type: "mail.draft.save", compose: next, opened: saved.revision });
  assert.deepEqual([result.type, [...mine.drafts], composio.of("GMAIL_DELETE_DRAFT"), out()], ["error", before, [], []]);
  assert.equal(inside.feed.sql.exec("SELECT draft FROM feed_saved").toArray()[0]?.draft, tracked.draft);
});

for (const primary of [true, false]) for (const undo of [true, false]) for (const edit of ["to", "bcc", "cc", "autosave"]) test(`edit a late reply with an upload: ${edit}, primary ${primary}, Undo ${undo}`, async (t) => {
  const { item, saved, tracked, draft, a, mine, inside, out, say, composio } = await lateReply(t, primary, undo);
  const key = "compose-restored";
  if (edit === "autosave") {
    const next = { ...item.compose, key, draft: undefined, opened: undefined, files: undefined, text: NEW };
    const copy = await say({ type: "mail.draft.save", compose: next, opened: saved.revision });
    assert.equal(copy.type, "mail.draft");
    assert.notEqual(copy.draft, draft);
    assert.deepEqual([mine.drafts.get(copy.draft), mine.get(copy.revision)?.text, mine.get(copy.revision)?.files, out()], [copy.revision, NEW, undefined, []]);
    assert.equal(mine.drafts.get(draft), saved.revision);
    await say({ type: "mail.draft.discard", account: work, draft, opened: saved.revision });
    assert.equal(mine.drafts.has(draft), false);
    assert.equal(inside.feed.sql.exec("SELECT draft FROM feed_saved").toArray()[0]?.draft, primary ? copy.draft : tracked.draft);
    assert.equal(copy.version !== undefined, primary);
  } else {
    const added = ["lee@acme.example"], to = ["dana@acme.example"];
    const next = { ...item.compose, key, files: edit === "cc" ? [] : [a], [edit]: edit === "to" ? [...to, ...added] : added };
    await say({ type: "mail.send", compose: next, hold: 10_000 });
    inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", Date.now());
    await inside.mailDesk.desk.outbox.run();
    assert.deepEqual(out(), [OLD]);
    assert.deepEqual(composio.of("GMAIL_REPLY_TO_THREAD").map(({ args }) => [args.recipient_email, args.extra_recipients, args.cc, args.bcc, args.attachment?.map((file: { s3key: string }) => file.s3key)]),
      [[to[0], edit === "to" ? added : undefined, edit === "cc" ? added : undefined, edit === "bcc" ? added : undefined, edit === "cc" ? undefined : [a.key]]]);
  }
  if (!primary) assert.equal(mine.drafts.get(tracked.draft), tracked.revision);
});

for (const primary of [true, false]) for (const edit of ["empty", "omitted", "during", "unrelated", "wrong receipt"]) test(`last upload at Send: ${edit}, primary ${primary}`, async (t) => {
  const { mine, compose, say, composio, inside, out } = await both(t);
  if (!primary) mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body: OLD });
  const tracked = await say({ type: "mail.draft.save", compose: compose(primary ? OLD : "Other reply"), base: 0 });
  const [draft] = mine.drafts.keys();
  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  const opened = thread.messages.find((one: any) => one.draft === draft).id;
  const a = { key: "local-a", name: "terms.pdf", mime: "application/pdf", size: 10 };
  const key = "compose-edit";
  const saved = await say({ type: "mail.draft.save", compose: compose(OLD, { key, draft, opened, files: [a] }), base: primary ? tracked.version : undefined });
  assert.equal(saved.revision, mine.drafts.get(draft));
  if (!primary) assert.equal(saved.version, undefined);
  let revision = saved.revision;
  if (edit === "during") composio.delay = async (tool) => {
    if (tool !== "GMAIL_REPLY_TO_THREAD") return;
    mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, body: "New in Gmail", thread_id: "a", recipient_email: "dana@acme.example" });
    revision = mine.drafts.get(draft);
  };
  const send = compose(NEW, { key: edit === "unrelated" ? "compose-other" : key, draft, opened: saved.revision,
    base: edit === "unrelated" ? undefined : saved.version, files: edit === "omitted" ? undefined : edit === "unrelated" ? [a] : [] });
  if (edit === "wrong receipt") {
    inside.mailDesk.desk.outbox.recheckMs = 1;
    composio.fault = (tool) => {
      if (tool !== "GMAIL_REPLY_TO_THREAD") return;
      mine.add({ from: mine.address, to: "dana@acme.example", thread: "a", text: NEW, labels: ["SENT"], at: Date.now(),
        files: [{ id: "other", name: "other.pdf", mime: "application/pdf" }] });
      return { status: 503 };
    };
  }
  await say({ type: "mail.send", compose: send, hold: 10_000 });
  inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", Date.now());
  await inside.mailDesk.desk.outbox.run();
  assert.deepEqual(out(), edit === "omitted" ? [] : [NEW]);
  assert.deepEqual(mine.messages.filter((one) => one.labels.includes("SENT")).map((one) => one.files?.map((file) => file.id) ?? []),
    edit === "omitted" ? [] : edit === "unrelated" ? [[a.key]] : edit === "wrong receipt" ? [["other"]] : [[]]);
  if (edit === "wrong receipt") assert.equal(inside.mailDesk.desk.outbox.item(key).state, "unsure");
  if (edit === "during") assert.notEqual(revision, saved.revision);
  assert.deepEqual([mine.drafts.get(draft), composio.of("GMAIL_DELETE_DRAFT").map(({ args }) => args.draft_id)],
    edit === "empty" ? [undefined, [draft]] : [revision, []]);
  if (!primary) {
    assert.equal(mine.drafts.get(tracked.draft), tracked.revision);
    assert.equal(inside.feed.sql.exec("SELECT draft FROM feed_saved").toArray()[0]?.draft, tracked.draft);
  }
});

for (const primary of [true, false]) for (const external of [false, true]) test(`editing a reply with a local upload after Gmail saves it: primary ${primary}, external ${external}`, async (t) => {
  const { say, compose, mine, composio, mailed, said, settle, replies } = await both(t);
  const args = { thread_id: "a", recipient_email: "dana@acme.example", body: OLD };
  if (!primary) mine.run("GMAIL_CREATE_EMAIL_DRAFT", args);
  const tracked = await say({ type: "mail.draft.save", compose: compose(primary ? OLD : "Other reply"), base: 0 });
  const [draft] = mine.drafts.keys();
  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  const opened = thread.messages.find((one: any) => one.draft === draft);
  assert.deepEqual([opened.text, opened.files, thread.saved_draft === draft], [OLD, [], primary]);
  const key = "compose-2", files = [{ key: "local", name: "terms.pdf", mime: "application/pdf", size: 10 }];
  const save = (text: string, revision: string, base?: number) => say({ type: "mail.draft.save", compose: compose(text, { key, draft, files, opened: revision }), base });
  const attached = await save(OLD, opened.id, primary ? tracked.version : undefined);
  assert.deepEqual([attached.draft, attached.revision, mine.get(attached.revision)?.files?.[0].id], [draft, mine.drafts.get(draft), "local"]);
  assert.notEqual(attached.revision, opened.id);
  if (external) mine.run("GMAIL_UPDATE_DRAFT", { ...args, draft_id: draft, bcc: ["other@acme.example"], attachment: [{ s3key: "phone", name: "terms.pdf", mimetype: "application/pdf" }] });
  const previous = mine.drafts.get(draft)!;
  const edited = await save(NEW, attached.revision, attached.version);
  if (external) assert.equal(edited.type, "error");
  else {
    assert.deepEqual([edited.draft, edited.revision, mine.get(edited.revision)?.text, mine.get(edited.revision)?.files?.[0].id], [draft, mine.drafts.get(draft), NEW, "local"]);
    assert.notEqual(edited.revision, previous);
  }
  const approved = external ? attached : edited;
  await say({ type: "mail.send", compose: compose(NEW, { key, draft, files, opened: approved.revision, base: approved.version }), hold: 0 });
  if (external) {
    await until(() => said("mail.outbox").some((one) => one.items?.some((it: any) => it.key === key && it.state === "failed")));
    assert.deepEqual([replies(), mine.drafts.get(draft), mine.get(previous)?.files?.[0].id, mine.get(previous)?.bcc, composio.of("GMAIL_DELETE_DRAFT")], [[], previous, "phone", "other@acme.example", []]);
  } else {
    await mailed(key);
    await settle();
    assert.deepEqual([replies(), mine.messages.filter((one) => one.labels.includes("SENT")).map((one) => one.files?.map((file) => file.id))], [[NEW], [["local"]]]);
  }
  assert.equal(composio.of("GMAIL_UPDATE_DRAFT").length, external ? 1 : 2);
  if (!primary) assert.equal(mine.drafts.get(tracked.draft), tracked.revision);
});

for (const add of [true, false]) for (const autosave of [false, true]) test(`a visible Cc edit on a native reply: add ${add}, autosave ${autosave}`, async (t) => {
  const { say, compose, mine, mailed, composio } = await both(t);
  const before = add ? [] : ["lee@acme.example"], cc = ["sam@acme.example"];
  const { id: draft } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", cc: before, body: OLD }) as { id: string };
  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  const opened = thread.messages.find((one: any) => one.draft === draft);
  assert.deepEqual(opened.cc.map((one: any) => one.email), before);
  const edit = (revision: string, base: number) => compose(OLD, { draft, opened: revision, base, cc });
  let outgoing = edit(opened.id, thread.saved);
  if (autosave) {
    const ack = await say({ type: "mail.draft.save", compose: outgoing, base: thread.saved, opened: opened.id });
    assert.deepEqual([ack.draft, ack.revision, mine.get(ack.revision)?.cc], [draft, mine.drafts.get(draft), cc[0]]);
    outgoing = edit(ack.revision, ack.version);
  }
  await say({ type: "mail.send", compose: outgoing, hold: 0 });
  await mailed();
  assert.deepEqual([composio.of("GMAIL_UPDATE_DRAFT").length, mine.messages.filter((one) => one.labels.includes("SENT")).map(({ to, cc, bcc }) => [to, cc, bcc])], [Number(autosave), [["dana@acme.example", cc[0], undefined]]]);
});

async function reviewedFile(t: TestContext) {
  const fixture = await both(t);
  const { mine, say, compose, inside } = fixture;
  const original = { thread_id: "a", recipient_email: "dana@acme.example", body: OLD, attachment: { s3key: "one", name: "terms.pdf", mimetype: "application/pdf" } };
  const { id: draft } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", original) as { id: string };
  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  const opened = mine.drafts.get(draft)!;
  const files = thread.messages.find((one: { id: string }) => one.id === opened).files;
  const mail = compose(NEW, { draft, opened, base: thread.saved, draft_files: true, draft_evidence: files, shown: thread.seen });
  const send = async (current: typeof inside, copy: unknown) => {
    await say({ type: "mail.send", compose: copy, hold: 10_000 });
    inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", Date.now());
    const box = current.mailDesk.desk.outbox;
    box.recheckMs = 1;
    await box.run();
    return box.item(mail.key);
  };
  return { ...fixture, mail, send, draft, opened, thread, original };
}

for (const read of ["stored", "detail", "thread"]) for (const edit of ["to", "cc", "bcc", "words", "mime", "html", "same"]) test(`kept PDF readback matches the approval: ${read} ${edit}`, async (t) => {
  const { mine, mail, send, draft, opened, composio, inside, out } = await reviewedFile(t);
  const approved = { ...mail, cc: ["lee@acme.example"], bcc: ["private@acme.example"] };
  const run = mine.run.bind(mine);
  const change = () => {
    const one = mine.get(mine.drafts.get(draft)!)!;
    if (edit === "to") one.to = "someone@acme.example";
    if (edit === "cc") one.cc = "";
    if (edit === "bcc") one.bcc += ", other@acme.example";
    if (edit === "words") one.text = "Different terms";
    if (edit === "mime") one.bytes = new TextEncoder().encode("Different terms");
    if (edit === "html") one.html = "<p>Different terms</p>";
  };
  mine.run = (tool, args) => {
    const id = mine.drafts.get(draft);
    if (id && id !== opened && ((read === "detail" && tool === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID") ||
        (read === "thread" && tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID"))) {
      const one = mine.get(id)!;
      const original = { to: one.to, cc: one.cc, bcc: one.bcc, text: one.text, bytes: one.bytes, html: one.html };
      change();
      try { return run(tool, args); } finally { Object.assign(one, original); }
    }
    const answer = run(tool, args);
    if (read === "stored" && tool === "GMAIL_UPDATE_DRAFT") change();
    return answer;
  };
  const result = await send(inside, approved);
  const ok = edit === "same";
  assert.deepEqual([result.state, out(), mine.drafts.has(draft), result.compose?.opened], ok ? ["sent", [NEW], false, undefined] : ["failed", [], true, opened]);
  assert.deepEqual(["GMAIL_UPDATE_DRAFT", "GMAIL_SEND_DRAFT", "GMAIL_DELETE_DRAFT"].map((tool) => composio.of(tool).length), [1, Number(ok), 0]);
  if (ok) {
    const copy = mine.messages.find((one) => one.labels.includes("SENT"))!;
    assert.deepEqual([copy.to, copy.cc, copy.bcc, copy.files?.map((one) => one.id)], [approved.to[0], approved.cc[0], approved.bcc[0], ["one"]]);
  }
});

for (const lose of ["none", "detail", "thread", "written"]) test(`the entire reviewed pair stays on the reply after update: ${lose}`, async (t) => {
  const { mine, mail, send, draft, opened, say, composio, inside, out } = await reviewedFile(t);
  mine.get(opened)!.files!.push({ id: "two", name: "other.pdf", mime: "application/pdf" });
  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  const files = thread.messages.find((one: { id: string }) => one.id === opened).files;
  assert.deepEqual(files.map((file: { id: string }) => file.id), ["one", "two"]);
  const run = mine.run.bind(mine);
  mine.run = (tool, args) => {
    const id = mine.drafts.get(draft);
    if (id && id !== opened && ((lose === "detail" && tool === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID") ||
        (lose === "thread" && tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID"))) {
      const one = mine.get(id)!, pair = one.files;
      one.files = pair!.slice(0, 1);
      try { return run(tool, args); } finally { one.files = pair; }
    }
    const answer = run(tool, args);
    if (lose === "written" && tool === "GMAIL_UPDATE_DRAFT") mine.get(mine.drafts.get(draft)!)!.files!.pop();
    return answer;
  };
  const result = await send(inside, { ...mail, draft_evidence: files, shown: thread.seen, base: thread.saved });
  const ok = lose === "none";
  assert.deepEqual([result.state, out(), mine.drafts.has(draft)], ok ? ["sent", [NEW], false] : ["failed", [], true]);
  assert.deepEqual(["GMAIL_UPDATE_DRAFT", "GMAIL_SEND_DRAFT", "GMAIL_DELETE_DRAFT"].map((tool) => composio.of(tool).length), [1, Number(ok), 0]);
  if (ok) assert.deepEqual(mine.messages.find((one) => one.labels.includes("SENT"))!.files!.map((file) => file.id), ["one", "two"]);
});

for (const tracked of [true, false]) for (const lose of ["none", "before", "mapping", "written"]) test(`the selected secondary keeps its PDF on autosave: ${lose}, tracked primary ${tracked}`, async (t) => {
  const { mine, say, compose, composio, out } = await both(t);
  const native = { thread_id: "a", recipient_email: "dana@acme.example", body: OLD };
  const { id: draft } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", { ...native, attachment: { s3key: "one", name: "terms.pdf", mimetype: "application/pdf" } }) as { id: string };
  const other = tracked ? (await say({ type: "mail.draft.save", compose: compose("Other"), base: 0 })).draft
    : (mine.run("GMAIL_CREATE_EMAIL_DRAFT", { ...native, body: "Other" }) as { id: string }).id;
  const opened = mine.drafts.get(draft)!, untouched = mine.drafts.get(other);
  assert.ok(untouched && opened && other !== draft);
  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  const files = thread.messages.find((one: { id: string }) => one.id === opened).files;
  const mail = compose(NEW, { key: "compose-edit", draft, opened, draft_files: true, draft_evidence: files });
  if (lose === "before") mine.get(opened)!.files = [];
  const run = mine.run.bind(mine);
  let mappings = 0;
  mine.run = (tool, args) => {
    const data = run(tool, args);
    if (tool === "GMAIL_LIST_DRAFTS" && ++mappings === 2 && lose === "mapping") mine.get(opened)!.files = [];
    if (tool === "GMAIL_UPDATE_DRAFT" && lose === "written") mine.get(mine.drafts.get(draft)!)!.files = [];
    return data;
  };
  const answer = await say({ type: "mail.draft.save", compose: mail, opened });
  const ok = lose === "none";
  assert.deepEqual([answer.type, answer.version, mine.drafts.get(other), mine.drafts.size, out()], [ok ? "mail.draft" : "error", undefined, untouched, 2, []]);
  assert.deepEqual(["GMAIL_UPDATE_DRAFT", "GMAIL_DELETE_DRAFT", "GMAIL_SEND_DRAFT"].map((tool) => composio.of(tool).length), [Number(ok || lose === "written"), 0, 0]);
  if (ok) assert.deepEqual([answer.draft, mine.get(answer.revision)?.files?.map((one) => one.id)], [draft, ["one"]]);
});


for (const when of ["before", "mapping", "written", "final"]) for (const change of ["remove", "swap", "resize", "same"]) test(`kept files through Send: ${when} ${change}`, async (t) => {
  const { mine, mail, send, draft, opened, composio, inside, out } = await reviewedFile(t);
  const alter = () => {
    const one = mine.get(mine.drafts.get(draft)!)!;
    if (change === "remove") one.files = [];
    if (change === "swap") one.files![0].id = "another";
    if (change === "resize") one.files![0].size = 12;
  };
  if (when === "before") alter();
  const run = mine.run.bind(mine);
  mine.run = (tool, args) => {
    const data = run(tool, args);
    if (tool === "GMAIL_UPDATE_DRAFT" && when === "written") alter();
    if (tool === "GMAIL_LIST_DRAFTS" && when === (mine.drafts.get(draft) === opened ? "mapping" : "final")) alter();
    return data;
  };
  const result = await send(inside, mail);
  const sent = mine.messages.find((one) => one.labels.includes("SENT"));
  const ok = change === "same", updated = ok || when === "written" || when === "final";
  assert.deepEqual([result.state, out(), sent?.files?.map((one) => one.id), mine.drafts.has(draft)], ok ? ["sent", [NEW], ["one"], false] : ["failed", [], undefined, true]);
  assert.deepEqual(["GMAIL_UPDATE_DRAFT", "GMAIL_SEND_DRAFT", "GMAIL_DELETE_DRAFT", "GMAIL_CREATE_EMAIL_DRAFT"].map((tool) => composio.of(tool).length), [Number(updated), Number(ok), 0, 0]);
  if (!ok) assert.equal(result.compose.opened, opened);
});

for (const reason of ["refused", "changed", "removed", "swapped", "unknown", "lost", "save refused"]) test(`Send again after a kept-file reply: ${reason}`, async (t) => {
  const { say, mine, mail, send, draft, opened, thread, composio, inside, out, restart, original } = await reviewedFile(t);
  const ack = await say({ type: "mail.draft.save", compose: mail, opened, base: thread.saved });
  assert.equal(ack.draft, draft);
  const fail = reason === "save refused" ? "GMAIL_UPDATE_DRAFT" : "GMAIL_SEND_DRAFT";
  composio.fault = (tool) => tool === fail ? reason === "lost" ? "lost" : { status: reason === "unknown" ? 500 : 429 } : undefined;
  const result = await send(inside, { ...mail, base: ack.version, opened: ack.revision });
  composio.fault = undefined;
  if (reason === "lost") return assert.deepEqual([result.state, out(), composio.of("GMAIL_SEND_DRAFT").length], ["sent", [NEW], 1]);
  const written = mine.drafts.get(draft)!;
  const current = restart(true);
  const { item } = await say({ type: "mail.outbox.item", key: mail.key });
  assert.deepEqual([result.state, item.compose.opened, item.compose.base], [reason === "unknown" ? "unsure" : "failed", reason === "unknown" ? ack.revision : written, ack.version]);
  assert.match(item.compose.draft_evidence, /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(item.compose).includes("terms.pdf"), false);
  if (reason === "changed") mine.run("GMAIL_UPDATE_DRAFT", { ...original, body: "Other", draft_id: draft });
  if (reason === "removed") mine.get(written)!.files = [];
  if (reason === "swapped") mine.get(written)!.files![0].id = "other";
  const retry = await send(current, { ...item.compose, shown: ["a1"] });
  const ok = reason === "refused" || reason === "save refused";
  assert.deepEqual([retry.state === "sent", out(), composio.of("GMAIL_SEND_DRAFT").length, composio.of("GMAIL_UPDATE_DRAFT").length, composio.of("GMAIL_DELETE_DRAFT")], [ok, ok ? [NEW] : [], reason === "refused" ? 2 : 1, ok ? 3 : 2, []]);
  if (ok) assert.deepEqual(mine.messages.find((one) => one.labels.includes("SENT"))?.files?.map((one) => one.id), ["one"]);
});

for (const change of ["none", "revision", "during lookup", "hidden", "missing file", "without kept", "wrong base", "different file", "MIME", "HTML", "missing data"]) test(`save a reviewed native PDF reply before Send: ${change}`, async (t) => {
  const { say, mine, compose, composio, inside, out } = await both(t);
  const original = { thread_id: "a", recipient_email: "dana@acme.example", body: OLD, attachment: { s3key: "one", name: "terms.pdf", mimetype: "application/pdf" } };
  const { id: draft } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", original) as { id: string };
  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  const opened = mine.drafts.get(draft)!;
  const revise = () => mine.run("GMAIL_UPDATE_DRAFT", { ...original, draft_id: draft, body: "Other" });
  if (change === "revision") revise();
  if (change === "hidden") mine.get(opened)!.bcc = "lee@acme.example (Legal)";
  if (change === "missing file") mine.get(opened)!.files = [];
  if (change === "MIME") mine.get(opened)!.bytes = new TextEncoder().encode("Unshown");
  if (change === "HTML") mine.get(opened)!.html = "<p>Unshown</p>";
  if (change === "missing data") mine.get(opened)!.files![0].size = 0;
  const run = mine.run.bind(mine);
  let mappings = 0;
  mine.run = (tool, args) => {
    const data = run(tool, args);
    if (tool === "GMAIL_LIST_DRAFTS" && ++mappings === 2 && change === "during lookup") revise();
    if (tool === "GMAIL_LIST_DRAFTS" && change === "different file") mine.get(opened)!.files![0].id = "other";
    return data;
  };
  const edited = compose(NEW, { draft, opened, draft_files: change !== "without kept" || undefined });
  const result = await say({ type: "mail.draft.save", compose: edited, base: change === "wrong base" ? thread.saved + 1 : thread.saved, opened });
  const updates = () => composio.of("GMAIL_UPDATE_DRAFT");
  if (change !== "none") {
    if (change === "wrong base") assert.equal(result.changed.version, thread.saved);
    assert.deepEqual([result.type, updates().length, mine.drafts.size, composio.of("GMAIL_DELETE_DRAFT"), out()], [change === "wrong base" ? "mail.draft" : "error", 0, 1, [], []]);
    if (change === "during lookup" || change === "revision") assert.equal(mine.get(mine.drafts.get(draft)!)?.text, "Other");
    return;
  }
  assert.deepEqual([result.type, result.draft, updates().length, mine.drafts.get(draft)], ["mail.draft", draft, 1, result.revision]);
  assert.deepEqual([mine.get(result.revision)?.text, mine.get(result.revision)?.files?.map((file) => file.id)], [NEW, ["one"]]);
  await say({ type: "mail.send", compose: { ...edited, base: result.version, opened: result.revision, shown: ["a1"] }, hold: 10_000 });
  inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", Date.now());
  await inside.mailDesk.desk.outbox.run();
  const sent = mine.messages.find((one) => one.labels.includes("SENT"));
  assert.deepEqual([out(), sent?.files?.map((file) => file.id), updates().map(({ args }) => args.attachment), composio.of("GMAIL_SEND_DRAFT").length], [[NEW], ["one"], [undefined, undefined], 1]);
});

for (const change of ["incoming", "revision", "none"]) test(`Mail checks the conversation after updating a draft with Gmail files: ${change}`, async (t) => {
  const { say, mine, compose, composio, inside, out } = await both(t);
  const { id: draft } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body: OLD, attachment: { s3key: "one", name: "terms.pdf", mimetype: "application/pdf" } }) as { id: string };
  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  const opened = mine.drafts.get(draft);
  const run = mine.run.bind(mine);
  mine.run = (tool, args) => {
    const data = run(tool, args);
    if (tool === "GMAIL_UPDATE_DRAFT" && change === "incoming") mine.add({ id: "a2", thread: "a", from: "dana@acme.example", text: "Wait", at: Date.now() });
    if (tool === "GMAIL_LIST_DRAFTS" && change === "revision" && mine.drafts.get(draft) !== opened) run("GMAIL_UPDATE_DRAFT", { draft_id: draft, thread_id: "a", body: "Other" });
    return data;
  };
  await say({ type: "mail.send", compose: compose(NEW, { draft, opened, base: thread.saved, draft_files: true, shown: ["a1"] }), hold: 10_000 });
  inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", Date.now());
  await inside.mailDesk.desk.outbox.run();
  assert.deepEqual([composio.of("GMAIL_UPDATE_DRAFT").length, composio.of("GMAIL_SEND_DRAFT").length, mine.drafts.has(draft), out()], change === "none" ? [1, 1, false, [NEW]] : [1, 0, true, []]);
});

for (const files of [false, true]) test(`ordinary Send uses a fully reopened Gmail edit, files: ${files}`, async (t) => {
  const { say, compose, mine, later, mailed, out } = await both(t);
  const { id } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body: OLD }) as { id: string };
  const read = () => say({ type: "mail.thread", account: work, thread: "a" });
  await read();
  mine.run("GMAIL_UPDATE_DRAFT", { draft_id: id, thread_id: "a", recipient_email: "dana@acme.example", body: NEW,
    ...(files && { attachment: { s3key: "one", name: "terms.pdf", mimetype: "application/pdf" } }) });
  later();
  const { thread } = await read();
  const current = thread.messages.find((one: any) => one.draft === id);
  assert.deepEqual([current.text, current.files.length, current.id], [NEW, Number(files), mine.drafts.get(id)]);
  await say({ type: "mail.send", compose: compose(NEW, { draft: id, opened: current.id, base: thread.saved, ...(files && { draft_files: true }) }), hold: 0 });
  await mailed();
  assert.deepEqual(out(), [NEW]);
});

test("Keep this one cannot overwrite a plain native draft too long to show", async (t) => {
  const { say, compose, mine, composio, replies, item } = await both(t);
  const { id } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body: "x".repeat(10001) }) as { id: string };
  const msg = mine.drafts.get(id);
  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  await say({ type: "mail.draft.save", compose: compose(NEW, { draft: id }), base: thread.saved });
  await say({ type: "feed.send", replies: [{ item, text: NEW, key: "compose-1", over: thread.saved, seen: ["a1"] }] });
  assert.deepEqual([mine.drafts.get(id), composio.of("GMAIL_UPDATE_DRAFT"), replies()], [msg, [], []]);
});

for (const retry of ["implicit", "baseless"]) test(`A failed update cannot retry over a changed draft with a ${retry} target`, async (t) => {
  const { say, compose, mine, composio } = await both(t);
  const first = await say({ type: "mail.draft.save", compose: compose(OLD), base: 0 });
  composio.fault = (tool) => tool === "GMAIL_UPDATE_DRAFT" ? { status: 400 } : undefined;
  const refused = await say({ type: "mail.draft.save", compose: compose(NEW, { draft: first.draft }), base: first.version });
  assert.equal(refused.type, "error");
  composio.fault = undefined;
  mine.run("GMAIL_UPDATE_DRAFT", { draft_id: first.draft, thread_id: "a", recipient_email: "dana@acme.example", body: "Not done" });
  const revised = mine.drafts.get(first.draft);
  await say({ type: "mail.draft.save", ...(retry === "implicit" ? { compose: compose(NEW), base: first.version } : { compose: compose(NEW, { draft: first.draft }) }) });
  assert.deepEqual([mine.drafts.size, mine.drafts.get(first.draft), composio.of("GMAIL_UPDATE_DRAFT").length], [1, revised, 1]);
});

test("Mail can still edit an unchanged plain draft it just opened", async (t) => {
  const { say, compose, mine } = await both(t);
  const { id } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body: OLD }) as { id: string };
  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  const unpinned = await say({ type: "mail.draft.save", compose: compose(NEW, { draft: id }), base: thread.saved });
  assert.deepEqual([unpinned.type, draftsOf(mine)], ["error", [OLD]]);
  const reviewed = thread.messages.find((one: any) => one.draft === id);
  assert.deepEqual([reviewed.text, reviewed.id], [OLD, mine.drafts.get(id)]);
  const edited = await say({ type: "mail.draft.save", compose: compose(NEW, { draft: id, opened: reviewed.id }), base: thread.saved });
  assert.deepEqual([edited.draft, draftsOf(mine)], [id, [NEW]]);
});

test("Keep this one: a saved draft without a revision cannot be overwritten or bypassed by matching words", async (t) => {
  const { mine, say, compose, composio, item, replies, inside } = await both(t);
  const first = await say({ type: "mail.draft.save", compose: compose(OLD), base: 0 });
  inside.feed.sql.exec("DELETE FROM feed_made");
  const key = "compose-2";
  const result = await say({ type: "mail.draft.save", compose: compose(NEW, { key }), base: first.version });
  assert.match(result.error, /Gmail/);
  const answer = await say({ type: "feed.send", replies: [{ item, text: NEW, over: first.version, key, seen: ["a1"] }] });
  assert.match(answer.failed[0].error, /unsent draft/);
  assert.deepEqual([composio.of("GMAIL_UPDATE_DRAFT"), composio.of("GMAIL_DELETE_DRAFT"), draftsOf(mine), replies()], [[], [], [OLD], []]);
});

test("Keep this one: a composer's cached draft cannot redirect the checked update", async (t) => {
  const { mine, say, compose, save, composio } = await both(t);
  const key = "compose-2";
  const cached = await save("Unrelated", { key });
  const first = await say({ type: "mail.draft.save", compose: compose(OLD) });
  mine.run("GMAIL_UPDATE_DRAFT", { draft_id: cached, thread_id: "a", recipient_email: "dana@acme.example", body: "Private notes" });
  const revised = mine.drafts.get(cached);
  const answer = await say({ type: "mail.draft.save", compose: compose(NEW, { key }), base: first.version });
  assert.deepEqual([answer.draft, composio.of("GMAIL_UPDATE_DRAFT").map(({ args }) => args.draft_id), mine.drafts.get(cached)], [first.draft, [first.draft], revised]);
});

test("Keep this one: a local change while verifying Gmail cancels the replacement", async (t) => {
  const { mine, say, compose, composio, row } = await both(t);
  const first = await say({ type: "mail.draft.save", compose: compose(OLD), base: 0 });
  const hold = Promise.withResolvers<void>();
  composio.delay = (tool) => tool === "GMAIL_LIST_DRAFTS" ? hold.promise : undefined;
  const pending = say({ type: "mail.draft.save", compose: compose(NEW, { key: "compose-2" }), base: first.version });
  await until(() => composio.of("GMAIL_LIST_DRAFTS").length > 0);
  const newer = await say({ type: "mail.draft.save", compose: compose("New local reply", { key: "compose-3" }) });
  hold.resolve();
  assert.match((await pending).error, /Gmail/);
  assert.deepEqual([(await row()).saved_reply.version, composio.of("GMAIL_UPDATE_DRAFT"), draftsOf(mine)], [newer.version, [], [OLD, "New local reply"].sort()]);
});

test("a reply he picks over one written in Gmail replaces it", async (t) => {
  const { say, compose, mine } = await both(t);
  mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body: "Written in Gmail" });
  const { saved } = (await say({ type: "mail.thread", account: work, thread: "a" })).thread;
  const refused = await say({ type: "mail.draft.save", compose: compose(NEW), base: 0 });
  assert.deepEqual([refused.changed, mine.drafts.size], [{ version: saved }, 1]);
  await say({ type: "mail.draft.save", compose: compose(NEW), base: saved });
  assert.deepEqual(mine.messages.filter((one) => one.labels.includes("DRAFT")).map((one) => one.text), [NEW]);
});

test("what Home sent of the message open in Mail can't go from Mail as well, whatever it says by then", async (t) => {
  const { row, save, say, compose, replies, mine } = await both(t);
  await save(NEW);
  await say({ type: "feed.send", replies: [{ item: (await row()).id, text: NEW, saved: (await row()).saved_reply.version, key: "compose-1" }] });
  assert.deepEqual((await say({ type: "mail.outbox", keys: ["compose-1", "compose-2"] })).spent, ["compose-1"]);
  await say({ type: "mail.send", compose: compose(`${NEW} And more.`), hold: 0 });
  assert.deepEqual([replies(), mine.messages.filter((one) => one.labels.includes("SENT")).length], [[NEW], 1]);
});

for (const via of ["Chat", "agent", "other words"]) test(`A successful ${via} reply leaves drafts outside its approval alone`, async (t) => {
  const { save, inside, mine, settle, said, compose, composio, replies, out } = await both(t);
  const text = via === "Chat" ? NEW : "Call me first.";
  const action = { tool: "GMAIL_REPLY_TO_THREAD", account: { app: "gmail", id: "ca_work" }, arguments: { thread_id: "a", recipient_email: "dana@acme.example", message_body: text } };
  const hold = Promise.withResolvers<void>();
  composio.delay = (tool) => tool === action.tool ? hold.promise : undefined;
  const sending = (await inside.apps("owner")).execute(action.tool, action.arguments, undefined, action.account);
  await until(() => replies().length === 1);
  if (via === "agent") await inside.mailDeskFor("owner").saveForAgent(work, compose(NEW), []);
  else await save(NEW);
  const before = [...mine.drafts];
  assert.equal(before.length, 1);
  hold.resolve();
  await sending;
  if (via === "agent") await inside.agentChanged("owner", "UTC", action);
  else {
    inside.receipts.set(action, { app: "gmail", text: "Replied to Dana", undoable: false });
    await inside.approved(inside.ctx.getWebSockets()[0], "owner", "UTC", [action.tool + ": done"], action);
    assert.equal(said("activity").at(-1)?.item.text, "Replied to Dana");
  }
  await settle();
  assert.deepEqual([out(), [...mine.drafts], draftsOf(mine), said("mail.replied"), composio.of("GMAIL_DELETE_DRAFT")], [[text], before, [NEW], [], []]);
});

test("an agent's draft is the conversation's one draft, and never takes the place of his own", async (t) => {
  const { inside, mine, save, row, compose } = await both(t);
  const desk = inside.mailDeskFor("owner");
  await desk.saveForAgent(work, compose(OLD, { key: "one" }), []);
  await desk.saveForAgent(work, compose(NEW, { key: "two" }), [OLD]);
  assert.deepEqual([mine.drafts.size, (await row()).draft], [1, NEW]);
  const [[draft, opened]] = mine.drafts;
  assert.equal(await save("Mine.", { draft }), undefined);
  assert.equal(mine.drafts.get(draft), opened);
  assert.equal(await save("Mine.", { draft, opened }), draft);
  await assert.rejects(desk.saveForAgent(work, compose(OLD, { key: "three" }), ["Mine."]), /already begun/);
  assert.deepEqual([mine.drafts.size, (await row()).draft], [1, "Mine."]);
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
  const { save, say, row, inside, compose, sent, mine } = await both(t);
  const rows = () => inside.feed.sql.exec("SELECT * FROM feed_saved").toArray();
  const draft = await save(NEW);
  await say({ type: "mail.draft.discard", opened: mine.drafts.get(draft), account: work, draft });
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

async function until(done: () => boolean) {
  for (const end = Date.now() + 5000; !done(); await new Promise((next) => setTimeout(next, 2))) assert.ok(Date.now() < end, "it never happened");
}

test("words Home shows as his last reply go only while they still are, whatever version it names", async (t) => {
  const { save, row, reply, replies, mine } = await both(t);
  await save(NEW);
  const saved = (await row()).saved_reply.version;
  assert.match((await reply(OLD, { saved })).failed[0].error, /changed in Mail/);
  assert.deepEqual([replies(), mine.drafts.size], [[], 1]);
  await reply("Hold off, please.", { saved, edited: true });
  assert.deepEqual([replies(), mine.drafts.size], [["Hold off, please."], 0]);
});

test("a feed put together before he saved a reply still arrives with it", async (t) => {
  const { inside, save, row } = await both(t);
  const read = inside.feedNow.bind(inside);
  inside.feedNow = async (...args: unknown[]) => {
    const feed = await read(...args);
    inside.feedNow = read;
    await save(NEW);
    return feed;
  };
  assert.equal((await row()).draft, NEW);
});

test("a feed that new mail pushes arrives with the reply he saved while it was put together", async (t) => {
  const { inside, save, said, sent } = await both(t);
  const read = inside.feedNow.bind(inside);
  inside.feedNow = async (...args: unknown[]) => {
    const feed = await read(...args);
    inside.feedNow = read;
    await save(NEW);
    sent.length = 0;
    return feed;
  };
  const [socket] = inside.ctx.getWebSockets();
  socket.serializeAttachment({ ...socket.deserializeAttachment(), mailActions: true, digest: true });
  await inside.pushMailFeed([socket], "owner", "UTC", [], [], true, () => true);
  assert.deepEqual(said("feed").map((feed) => feed.mail[0].draft), [NEW]);
});

test("disconnecting Gmail deletes what he sent from Home, also when its mailboxes have to be read again", async (t) => {
  const { inside, reply } = await both(t);
  await reply(OLD);
  const kept = () => inside.feed.sql.exec("SELECT text FROM mail_from_home").toArray().length;
  assert.equal(kept(), 1);
  await inside.mailDesk.desk.forget();
  await inside.mailDesk.desk.removed();
  assert.equal(kept(), 0);
});

test("the draft Home sent stays when Gmail's copy says something else", async (t) => {
  for (const text of [NEW, `${OLD} But send me the full terms first.`]) {
    const { save, row, reply, mine, said, replies, composio } = await both(t);
    const draft = await save(OLD);
    const saved = (await row()).saved_reply.version;
    composio.delay = async (tool) => {
      if (tool === "GMAIL_REPLY_TO_THREAD") mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, body: text, thread_id: "a", recipient_email: "dana@acme.example" });
    };
    await reply(OLD, { saved });
    assert.deepEqual([replies(), mine.drafts.size, said("mail.replied")[0].draft], [[OLD], 1, undefined]);
  }
});

test("what he saves while Home deletes the draft it sent goes in a new one", async (t) => {
  const { save, row, mine, reply, composio } = await both(t);
  const draft = await save(OLD);
  const saved = (await row()).saved_reply.version;
  const hold = Promise.withResolvers<void>();
  composio.delay = (tool) => tool === "GMAIL_DELETE_DRAFT" ? hold.promise : undefined;
  const sent = reply(OLD, { saved });
  await until(() => composio.of("GMAIL_DELETE_DRAFT").length === 1);
  const saving = save(NEW, { draft });
  await until(() => mine.messages.some((one) => one.text === NEW));
  hold.resolve();
  const newer = await saving;
  await sent;
  assert.notEqual(newer, draft);
  assert.deepEqual([[...mine.drafts.keys()], mine.messages.find((one) => one.labels.includes("DRAFT"))?.text], [[newer], NEW]);
});

test("Mail hears the draft Home sent is over, also when Gmail won't delete it", async (t) => {
  const { save, row, reply, mine, composio, said } = await both(t);
  await save(NEW);
  composio.fault = (tool) => tool === "GMAIL_DELETE_DRAFT" ? { status: 400 } : undefined;
  await reply(NEW, { saved: (await row()).saved_reply.version });
  assert.deepEqual([mine.drafts.size, said("mail.replied")], [1, [{ type: "mail.replied", account: work, thread: "a", draft: [...mine.drafts.keys()][0], key: "compose-1" }]]);
});

test("one reply sent from both screens goes once", async (t) => {
  await t.test("Home first", async (t) => {
    const { save, row, say, compose, reply, composio, replies } = await both(t);
    const draft = await save(NEW);
    const saved = (await row()).saved_reply.version;
    const hold = Promise.withResolvers<void>();
    composio.delay = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? hold.promise : undefined;
    const sent = reply(NEW, { saved });
    await until(() => replies().length === 1);
    assert.match((await say({ type: "mail.send", compose: compose(NEW, { draft }), hold: 0 })).error, /already on its way/);
    hold.resolve();
    await sent;
    await say({ type: "mail.send", compose: compose(NEW, { draft }), hold: 0 });
    await until(() => composio.of("GMAIL_FETCH_MESSAGE_BY_THREAD_ID").length > 1);
    await new Promise((done) => setTimeout(done, 50));
    assert.deepEqual(replies(), [NEW]);
  });
  await t.test("Mail first", async (t) => {
    const { say, reply, compose, replies, sent, settle } = await both(t);
    await say({ type: "mail.send", compose: compose(OLD), hold: 0 });
    await until(() => sent.some((one) => one.type === "mail.outbox" && one.items?.some((item: any) => item.state === "sent")));
    await settle();
    assert.match((await reply(OLD)).failed[0].error, /just answered this from Mail/);
    assert.deepEqual(replies(), [OLD]);
  });
});

test("finding an earlier reply in Sent never passes for sending the one he wrote since, nor takes a draft it wasn't", async (t) => {
  await t.test("a newer reply", async (t) => {
    const { save, row, reply, mine, item, composio, replies } = await both(t);
    const draft = await save(OLD);
    composio.fault = unclear("lost");
    assert.equal((await reply(OLD, { saved: (await row()).saved_reply.version })).failed[0].maybe_sent, true);
    composio.fault = undefined;
    await save(NEW, { draft });
    const mineNow = { saved: (await row()).saved_reply.version, edited: true };
    const again = await reply("Call me first.", mineNow);
    assert.deepEqual([again.sent, again.failed[0].item, replies(), mine.drafts.size], [[], item, [OLD], 1]);
    assert.match(again.failed[0].error, /before this one did go/);
    await reply("Call me first.", mineNow);
    assert.deepEqual(replies(), [OLD, "Call me first."]);
  });
  await t.test("the same words to someone else", async (t) => {
    const { save, reply, mine, item, composio, replies } = await both(t);
    composio.fault = unclear("lost");
    await reply(OLD);
    composio.fault = undefined;
    await save(OLD, { to: ["lee@acme.example"] });
    assert.deepEqual([(await reply(OLD)).sent, replies(), mine.drafts.size], [[item], [OLD], 1]);
  });
  await t.test("the draft it was", async (t) => {
    const { save, row, reply, mine, item, composio, replies } = await both(t);
    await save(NEW);
    const saved = (await row()).saved_reply.version;
    composio.fault = unclear("lost");
    await reply(NEW, { saved });
    composio.fault = undefined;
    assert.deepEqual([(await reply(NEW, { saved })).sent, replies(), mine.drafts.size], [[item], [NEW], 0]);
  });
});

test("a saved reply Home can't show whole goes from there only over the one he saw", async (t) => {
  await t.test("to someone else, from a Home before saved replies", async (t) => {
    const { save, reply, replies, mine } = await both(t);
    await save(OLD, { to: ["lee@acme.example"] });
    await reply(OLD);
    assert.deepEqual([replies(), mine.drafts.size], [[], 1]);
  });
  await t.test("changed in Gmail", async (t) => {
    const { save, row, reply, mine, open, later, replies } = await both(t);
    const draft = await save(OLD);
    const saved = (await row()).saved_reply.version;
    mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, body: NEW, thread_id: "a", recipient_email: "dana@acme.example" });
    later();
    const { saved_reply } = await open();
    await reply(OLD, { saved });
    await reply(OLD);
    assert.deepEqual(replies(), []);
    await reply("Call me first.", { over: saved_reply.version });
    assert.deepEqual([replies(), mine.drafts.size], [["Call me first."], 1]);
  });
  await t.test("older than her last email", async (t) => {
    const { save, row, mine, inside, say, settle, replies } = await both(t);
    await save(OLD);
    const saved = (await row()).saved_reply.version;
    mine.add({ id: "a2", thread: "a", from: "Dana Wu <dana@acme.example>", subject: "Contract", text: "Then make it 90 days", at: Date.now() + 1000, labels: ["INBOX", "UNREAD"] });
    inside.mailChanged("owner");
    await settle();
    await say({ type: "feed.send", replies: [{ item: (await row()).id, text: OLD, saved }] });
    assert.deepEqual([replies(), mine.drafts.size], [[], 1]);
  });
});

test("when Gmail refuses a save or a discard, Home doesn't act as if it happened", async (t) => {
  const { save, row, say, reply, mine, composio, replies } = await both(t);
  const draft = await save(NEW);
  composio.fault = (tool) => /_DRAFT$/.test(tool) ? { status: 400 } : undefined;
  assert.equal((await say({ type: "mail.draft.discard", opened: mine.drafts.get(draft), draft, account: work })).type, "error");
  assert.equal((await row()).draft, NEW);
  assert.deepEqual((await reply(OLD)).sent, []);
  await save("Call me first.", { draft });
  const { draft: shown, saved_reply } = await row();
  assert.equal(shown, undefined);
  await reply("Call me first.", { saved: saved_reply.version });
  assert.deepEqual([replies(), mine.drafts.size], [[], 1]);
});

test("a send Gmail answers without naming the message counts only once it's in Sent", async (t) => {
  const { save, row, reply, mine, said } = await both(t);
  await save(NEW);
  const run = mine.run.bind(mine);
  mine.run = (tool, args) => tool === "GMAIL_REPLY_TO_THREAD" ? {} : run(tool, args);
  const answer = await reply(NEW, { saved: (await row()).saved_reply.version });
  assert.deepEqual([answer.sent, answer.failed[0].maybe_sent, mine.drafts.size, said("mail.replied")], [[], true, 1, []]);
});

test("a reply saved without its last file is a new draft, so discarding the old one keeps it", async (t) => {
  const { save, say, row, mine } = await both(t);
  const draft = await save(OLD, { files: [{ key: "k", name: "a.pdf", mime: "application/pdf", size: 1 }] });
  const opened = mine.drafts.get(draft);
  const plain = await save(NEW);
  assert.notEqual(plain, draft);
  await say({ type: "mail.draft.discard", opened: opened, draft, account: work });
  assert.deepEqual([[...mine.drafts.keys()], (await row()).draft], [[plain], NEW]);
});

test("sending one message from Mail leaves another he began in the same conversation", async (t) => {
  const { save, say, compose, inside, sent, row } = await both(t);
  const draft = await save(OLD);
  await say({ type: "mail.send", compose: compose(OLD, { draft }), hold: 30_000 });
  await save(NEW, { key: "compose-2" });
  inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", Date.now() - 10);
  await inside.mailDesk.desk.outbox.run();
  await until(() => sent.some((one) => one.type === "mail.outbox" && one.items?.some((item: any) => item.state === "sent")));
  assert.equal(inside.feed.sql.exec("SELECT text FROM feed_saved").toArray()[0]?.text, NEW);
});

test("a conversation kept from before saved replies is read again, so his draft isn't listed as sent", () => {
  const sql = memorySql();
  new Feed(sql, () => {});
  sql.exec("DROP TABLE feed_saved");
  for (const key of ["gmail:x:detail:1", "slack:x:detail:1", "gmail:x"]) sql.exec("INSERT INTO feed_cache (key, at, value) VALUES (?, 1, '{}')", key);
  new Feed(sql, () => {});
  assert.deepEqual(sql.exec("SELECT key FROM feed_cache ORDER BY key").toArray().map((row) => row.key), ["gmail:x", "slack:x:detail:1"]);
});

test("words he sent from Home go again from Mail only as something else", async (t) => {
  const { reply, save, say, compose, mailed, out, mine } = await both(t);
  await reply(OLD);
  const more = { cc: ["lee@acme.example"], files: [{ key: "x", name: "a.pdf", mime: "application/pdf", size: 1 }] };
  await say({ type: "mail.send", compose: compose(OLD, { draft: await save(OLD, more), ...more }), hold: 0 });
  await mailed();
  assert.deepEqual(out(), [OLD, OLD]);
  assert.equal(mine.messages.at(-1)!.cc, "lee@acme.example");
});

test("a reply Home sent isn't sent again from Mail after the brain restarts", async (t) => {
  const { reply, save, row, say, compose, mailed, out, restart } = await both(t);
  const draft = await save(NEW);
  await reply(NEW, { saved: (await row()).saved_reply.version });
  restart();
  await say({ type: "mail.send", compose: compose(NEW, { draft }), hold: 0 });
  await mailed();
  assert.deepEqual(out(), [NEW]);
});

test("one saved reply goes once from two emails of the same conversation", async (t) => {
  const { save, say, reply, replies, composio, asksAgain, row } = await both(t);
  await say({ type: "feed.find", query: "exit?" });
  const newer = await asksAgain(Date.now() - 1000);
  await save(NEW);
  const saved = (await row()).saved_reply.version;
  const hold = Promise.withResolvers<void>();
  composio.delay = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? hold.promise : undefined;
  const first = say({ type: "feed.send", replies: [{ item: newer.id, text: NEW, saved }] });
  await until(() => replies().length === 1);
  const refused = await reply(NEW, { saved });
  hold.resolve();
  await first;
  assert.deepEqual([replies(), refused.failed?.[0].error], [[NEW], "Your reply is already on its way."]);
});

test("a file added in Gmail before Send holds the saved reply without a success notice", async (t) => {
  const { save, row, reply, mine, said, replies, composio } = await both(t);
  const draft = await save(NEW);
  const saved = (await row()).saved_reply.version;
  mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, thread_id: "a", recipient_email: "dana@acme.example", attachment: [{ s3key: "x", name: "a.pdf", mimetype: "application/pdf" }], body: NEW });
  const revised = mine.drafts.get(draft)!;
  assert.match((await reply(NEW, { saved })).error, /unsent draft/);
  assert.deepEqual([replies(), said("mail.replied"), composio.of("GMAIL_DELETE_DRAFT")], [[], [], []]);
  assert.deepEqual([mine.drafts.get(draft), mine.get(revised)?.files?.[0].id], [revised, "x"]);
});

test("a draft given someone else or a file in Gmail stays when Home sends the words it had", async (t) => {
  const { save, row, reply, mine, said, composio, item, replies } = await both(t);
  const draft = await save(NEW);
  const saved = (await row()).saved_reply.version;
  let revised: string | undefined;
  composio.delay = async (tool) => {
    if (tool !== "GMAIL_REPLY_TO_THREAD") return;
    mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, thread_id: "a", recipient_email: "dana@acme.example", attachment: [{ s3key: "x", name: "a.pdf", mimetype: "application/pdf" }], body: NEW });
    revised = mine.drafts.get(draft);
  };
  assert.deepEqual([(await reply(NEW, { saved })).sent, replies()], [[item], [NEW]]);
  assert.deepEqual([mine.drafts.size, said("mail.replied")[0].draft], [1, undefined]);
  assert.ok(revised);
  assert.deepEqual([mine.drafts.get(draft), mine.get(revised)?.files?.[0].id, composio.of("GMAIL_DELETE_DRAFT")], [revised, "x", []]);
});

test("what he keeps on Home over a reply takes its draft, also when an earlier send of that one was unclear", async (t) => {
  const { save, row, reply, mine, composio, out } = await both(t);
  await save(NEW);
  const saved = (await row()).saved_reply.version;
  composio.fault = unclear({ status: 500 });
  assert.ok((await reply(NEW, { saved })).failed[0].maybe_sent);
  composio.fault = unclear("lost");
  assert.ok((await reply("Call me instead", { over: saved })).failed[0].maybe_sent);
  composio.fault = undefined;
  assert.equal((await reply("Call me instead", { over: saved })).sent.length, 1);
  assert.deepEqual([out(), mine.drafts.size], [["Call me instead"], 0]);
});

test("a Home from before saved replies can't send one he has since changed in Gmail, nor answer beside a draft begun there", async (t) => {
  const changed = await both(t);
  const draft = await changed.save(NEW);
  changed.mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, thread_id: "a", recipient_email: "dana@acme.example", body: "Definitely no." });
  changed.later();
  await changed.open();
  await changed.reply(NEW);
  assert.deepEqual(changed.replies(), []);
  const begun = await both(t);
  begun.mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body: "Definitely no." });
  await begun.open();
  await begun.reply(OLD);
  assert.deepEqual(begun.replies(), []);
  await begun.reply("Call me");
  assert.deepEqual([begun.replies(), begun.mine.drafts.size], [[], 1]);
});

for (const saved of [false, true]) test(`Mail only retires the original draft when Send started ${saved ? "with" : "without"} one`, async (t) => {
  const { save, say, compose, mine, mailed, composio, settle, out, inside, said } = await both(t);
  const draft = saved ? await save(OLD) : undefined;
  const hold = Promise.withResolvers<void>();
  composio.delay = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? hold.promise : undefined;
  await say({ type: "mail.send", compose: compose(OLD, { draft }), hold: 0 });
  await until(() => composio.of("GMAIL_REPLY_TO_THREAD").length === 1);
  const second = await save(OLD, { draft, key: "compose-2" });
  const revision = mine.drafts.get(second);
  assert.ok(revision && second !== draft);
  hold.resolve();
  await mailed();
  await settle();
  assert.deepEqual([out(), [...mine.drafts], composio.of("GMAIL_DELETE_DRAFT").length], [[OLD], [[second, revision]], Number(saved)]);
  assert.equal(inside.feed.sql.exec("SELECT draft FROM feed_saved").toArray()[0]?.draft, second);
  assert.ok(said("mail.replied").every((one) => saved && one.draft === draft && one.key !== "compose-2"));
});

for (const change of ["Bcc", "unreadable", "untracked", "remapped", "attachment", "unchanged"]) test(`Mail checks the approved revision after sending: ${change}`, async (t) => {
  const { say, compose, mine, mailed, composio, settle, out, inside, said } = await both(t);
  const extra = { cc: ["lee@acme.example"] };
  const { draft, version, revision } = await say({ type: "mail.draft.save", compose: compose(OLD, extra), base: 0 });
  if (change === "untracked") inside.feed.sql.exec("DELETE FROM feed_made");
  const hold = Promise.withResolvers<void>();
  composio.delay = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? hold.promise : undefined;
  await say({ type: "mail.send", compose: compose(NEW, { ...extra, draft, base: version }), hold: 0 });
  await until(() => composio.of("GMAIL_REPLY_TO_THREAD").length === 1);
  const changed = change === "Bcc" || change === "remapped" || change === "attachment";
  if (changed) mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, thread_id: "a", recipient_email: "dana@acme.example", body: OLD, ...extra,
    ...(change === "Bcc" && { bcc: ["ben@acme.example"] }), ...(change === "attachment" && { attachment: { s3key: "x", name: "a.pdf", mimetype: "application/pdf" } }) });
  if (change === "remapped") inside.feed.sql.exec("UPDATE feed_made SET message = ? WHERE draft = ?", mine.drafts.get(draft), draft);
  if (change === "unreadable") composio.fault = (tool) => tool === "GMAIL_LIST_DRAFTS" ? { status: 500 } : undefined;
  const now = mine.drafts.get(draft);
  assert.equal(now === revision, !changed);
  hold.resolve();
  await mailed();
  await settle();
  assert.deepEqual([out(), mine.messages.find((one) => one.labels.includes("SENT"))?.cc], [[NEW], "lee@acme.example"]);
  const clear = change === "unchanged";
  assert.deepEqual([[...mine.drafts], composio.of("GMAIL_DELETE_DRAFT").length, said("mail.replied").length], [clear ? [] : [[draft, now]], Number(clear), Number(clear)]);
});


test("what another window saves in a draft that is going stays", async (t) => {
  const { save, say, compose, mine, inside, mailed, composio, row } = await both(t);
  const draft = await save(OLD);
  await say({ type: "mail.send", compose: compose(OLD, { draft }), hold: 30_000 });
  const second = await save(NEW, { draft, key: "compose-2" });
  inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", Date.now() - 5);
  await inside.mailDesk.desk.outbox.run();
  await mailed();
  assert.deepEqual([...mine.drafts.keys()], [second]);
  const hold = Promise.withResolvers<void>();
  composio.delay = (tool) => tool === "GMAIL_DELETE_DRAFT" ? hold.promise : undefined;
  const discarding = say({ type: "mail.draft.discard", opened: mine.drafts.get(second), account: work, draft: second });
  await until(() => composio.of("GMAIL_DELETE_DRAFT").length === 2);
  const saving = save("One more thing", { draft: second, key: "compose-3" });
  await until(() => mine.messages.some((one) => one.text === "One more thing"));
  hold.resolve();
  const third = await saving;
  await discarding;
  assert.deepEqual([...mine.drafts.keys()], [third]);
  assert.equal(inside.mailDesk.desk.retired.size, 0);
});

test("he can answer from Home at once when she writes back after his reply from Mail", async (t) => {
  const { say, compose, mailed, settle, asksAgain, out } = await both(t);
  await say({ type: "mail.send", compose: compose(OLD), hold: 0 });
  await mailed();
  await settle();
  const newer = await asksAgain(Date.now() + 1000);
  await say({ type: "feed.send", replies: [{ item: newer.id, text: NEW }] });
  assert.deepEqual(out(), [OLD, NEW]);
});

test("the same words answer a second question from Mail, and an earlier reply stays sent once whatever Home tried since", async (t) => {
  const second = await both(t);
  await second.reply("Yes");
  await new Promise((done) => setTimeout(done, 15));
  await second.asksAgain(Date.now());
  await second.say({ type: "mail.send", compose: second.compose("Yes", { shown: ["a1", "a2"] }), hold: 0 });
  await second.mailed();
  assert.deepEqual(second.out(), ["Yes", "Yes"]);

  const { save, row, reply, asksAgain, composio, say, compose, mailed, out, restart } = await both(t);
  const draft = await save(OLD);
  await reply(OLD, { saved: (await row()).saved_reply.version });
  await new Promise((done) => setTimeout(done, 15));
  const newer = await asksAgain(Date.now());
  composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? { status: 400 } : undefined;
  await say({ type: "feed.send", replies: [{ item: newer.id, text: NEW }] });
  composio.fault = undefined;
  restart();
  await say({ type: "mail.send", compose: compose(OLD, { draft }), hold: 0 });
  await mailed();
  assert.deepEqual(out(), [OLD]);
});

test("a picture he put in the draft in Gmail keeps it when Home sends the words", async (t) => {
  const { save, row, reply, mine } = await both(t);
  await save(NEW);
  const saved = (await row()).saved_reply.version;
  const draft = mine.messages.find((one) => one.labels.includes("DRAFT"))!;
  Object.assign(draft, { html: `${NEW}<img src="cid:plan">`, files: [{ id: "x", name: "plan.png", mime: "image/png", cid: "plan" }] });
  await reply(NEW, { saved });
  assert.equal(mine.drafts.size, 1);
});

test("a saved reply whose send stayed unclear for over a week is still looked for in Sent", async (t) => {
  const { save, row, reply, composio, inside, replies } = await both(t);
  await save(NEW);
  const saved = (await row()).saved_reply.version;
  composio.fault = unclear({ status: 500 });
  assert.ok((await reply(NEW, { saved })).failed[0].maybe_sent);
  composio.fault = undefined;
  inside.feed.sql.exec("UPDATE feed_unsure SET at = ?", Date.now() - 8 * 24 * HOUR);
  inside.feed.unsure("gmail:another", "Other", Date.now());
  assert.equal((await reply(NEW, { saved })).sent.length, 1);
  assert.equal(replies().length, 2);
});

test("files only a draft in Gmail has are never left out when that draft is going", async (t) => {
  const { save, say, compose, mine } = await both(t);
  const draft = await save(OLD, { files: [{ key: "x", name: "x.pdf", mime: "application/pdf", size: 10 }] });
  await say({ type: "mail.send", compose: compose(OLD, { draft, draft_files: true }), hold: 30_000 });
  const during = await say({ type: "mail.draft.save", compose: compose(NEW, { draft, draft_files: true, key: "compose-2" }) });
  assert.match(during.error, /files/);
  mine.drafts.delete(draft);
  await say({ type: "mail.unsend", key: "compose-1" });
  const after = await say({ type: "mail.draft.save", compose: compose(NEW, { draft, draft_files: true, key: "compose-3" }) });
  assert.match(after.error, /files/);
  assert.equal(mine.drafts.size, 0);
});

test("a feed put together before she wrote again offers no reply for the email it can't find any more", async (t) => {
  const { inside, save, sent, said, asksAgain, item } = await both(t);
  const read = inside.feedNow.bind(inside);
  inside.feedNow = async (...args: unknown[]) => {
    const feed = await read(...args);
    inside.feedNow = read;
    await save(NEW);
    await asksAgain(Date.now() + 1);
    return feed;
  };
  const [socket] = inside.ctx.getWebSockets();
  socket.serializeAttachment({ ...socket.deserializeAttachment(), mailActions: true, digest: true });
  sent.length = 0;
  await inside.pushMailFeed([socket], "owner", "UTC", [], [], true, () => true);
  const offered = said("feed").flatMap((feed) => feed.mail?.filter((one: any) => one.id === item) ?? []).map((one) => one.draft);
  assert.ok(offered.includes(NEW) && !offered.includes(OLD), JSON.stringify(offered));
});

test("each reply from Home is told apart from another with the same words", async (t) => {
  const again = async (t: TestContext, refused: boolean) => {
    const all = await both(t);
    await all.reply("Yes");
    await new Promise((done) => setTimeout(done, 15));
    const newer = await all.asksAgain(Date.now());
    const draft = await all.save("Yes");
    all.composio.fault = (tool) => refused && tool === "GMAIL_REPLY_TO_THREAD" ? { status: 400 } : undefined;
    await all.say({ type: "feed.send", replies: [{ item: newer.id, text: "Yes", saved: (await all.row()).saved_reply.version }] });
    all.composio.fault = undefined;
    return { ...all, draft };
  };
  await t.test("one Gmail refused goes from Mail", async (t) => {
    const { say, compose, draft, mailed, out } = await again(t, true);
    await say({ type: "mail.send", compose: compose("Yes", { draft, shown: ["a1", "a2"] }), hold: 0 });
    await mailed();
    assert.deepEqual(out(), ["Yes", "Yes"]);
  });
  await t.test("one that went doesn't go again once the first is forgotten", async (t) => {
    const { say, compose, draft, mailed, out, inside } = await again(t, false);
    inside.feed.sql.exec("UPDATE mail_from_home SET at = at - 660000 WHERE draft IS NULL");
    await say({ type: "mail.send", compose: compose("Yes", { draft, shown: ["a1", "a2"] }), hold: 0 });
    await mailed();
    assert.deepEqual(out(), ["Yes", "Yes"]);
  });
});

test("the same words he writes in Mail for the next question go, after a late press of the first", async (t) => {
  const { reply, say, compose, asksAgain, mailed, out } = await both(t);
  await reply("Yes");
  await say({ type: "mail.send", compose: compose("Yes"), hold: 0 });
  await mailed();
  await new Promise((done) => setTimeout(done, 15));
  await asksAgain(Date.now());
  await say({ type: "mail.send", compose: compose("Yes", { key: "compose-2", shown: ["a1", "a2"] }), hold: 0 });
  await mailed("compose-2");
  assert.deepEqual(out(), ["Yes", "Yes"]);
});

test("a late press from Mail that couldn't be checked is checked again when he retries, however long after", async (t) => {
  for (const drafted of [true, false]) {
    const { save, row, reply, say, compose, composio, mailed, out, sent, inside, mine, asksAgain } = await both(t);
    const draft = await save(OLD);
    await reply(OLD, { saved: (await row()).saved_reply.version });
    const mail = compose(OLD, drafted ? { draft } : {});
    composio.fault = (tool) => tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" ? { status: 500 } : undefined;
    await say({ type: "mail.send", compose: mail, hold: 0 });
    await until(() => sent.some((one) => one.type === "mail.outbox" && one.items?.some((out: any) => out.state === "unsure")));
    composio.fault = undefined;
    const ago = 15 * 60_000;
    inside.feed.sql.exec("UPDATE mail_from_home SET at = at - ?, asked = asked - ?", ago, ago);
    for (const one of mine.messages) if (one.labels.includes("SENT")) one.at! -= ago;
    await asksAgain(Date.now() - 1000);
    await say({ type: "mail.send", compose: mail, hold: 0 });
    await mailed();
    assert.deepEqual(out(), [OLD]);
  }
});

test("an old discard doesn't close another window's saved reply", async (t) => {
  const { save, say, said, mine, composio, row } = await both(t);
  const draft = await save(NEW);
  const opened = mine.drafts.get(draft);
  const other = await save(OLD, { draft });
  assert.equal(other, draft);
  assert.notEqual(mine.drafts.get(draft), opened);
  assert.equal((await say({ type: "mail.draft.discard", account: work, draft, opened })).type, "error");
  assert.equal(composio.of("GMAIL_DELETE_DRAFT").length, 0);
  assert.equal(said("mail.replied").length, 0);
  assert.equal((await row()).draft, OLD);
});

test("a draft he discards in one window goes from the others", async (t) => {
  const { save, say, said, compose, mine } = await both(t);
  const draft = await save(OLD);
  await say({ type: "mail.draft.discard", opened: mine.drafts.get(draft), draft, account: work });
  assert.deepEqual(said("mail.replied").at(-1), { type: "mail.replied", account: work, thread: "a", draft, key: "compose-1" });
  assert.equal((await say({ type: "mail.draft.save", compose: compose(NEW, { key: "compose-2" }), base: 0 })).type, "mail.draft");
});

test("Home sends what he wrote although Gmail never took it as a draft", async (t) => {
  const { save, row, say, item, composio, replies } = await both(t);
  const send = async (seen: Record<string, unknown>) => (await say({ type: "feed.send", replies: [{ item, text: NEW, ...seen }] }));
  composio.fault = (tool) => /DRAFT/.test(tool) ? { status: 400 } : undefined;
  await save(NEW);
  composio.fault = undefined;
  const { version } = (await row()).saved_reply;
  assert.deepEqual((await send({ saved: version, edited: true, key: "compose-9" })).sent, []);
  assert.deepEqual((await send({ saved: version, edited: true, key: "compose-1" })).sent, [item]);
  assert.deepEqual(replies(), [NEW]);
});

const draftsOf = (mine: FakeMailbox) => mine.messages.filter((one) => one.labels.includes("DRAFT")).map((one) => one.text).sort();

for (const kind of ["MIME", "quote", "attachment"]) test(`Keep this one: an unchanged ${kind} draft Home can't show stays until resolved in Gmail`, async (t) => {
  const { mine, say, compose, row, item, replies } = await both(t);
  const { id } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", {
    thread_id: "a", recipient_email: "dana@acme.example", body: kind === "quote" ? "\nOn Dec 25, 2026 Dana wrote:\n> Question" : "",
    ...(kind === "attachment" && { attachment: { s3key: "one", name: "terms.pdf", mimetype: "application/pdf" } }),
  }) as { id: string };
  const message = mine.drafts.get(id)!;
  if (kind === "MIME") mine.get(message)!.bytes = Buffer.from("Not finished");
  await say({ type: "mail.thread", account: work, thread: "a" });
  const { version } = (await row()).saved_reply;
  const kept = await say({ type: "mail.draft.save", compose: compose(NEW), base: version });
  assert.match(kept.error, /Finish or delete it there first/);
  const send = () => say({ type: "feed.send", replies: [{ item, text: NEW, over: version, key: "compose-1", seen: ["a1"] }] });
  assert.match((await send()).failed[0].error, /Finish or delete it in Gmail first/);
  assert.deepEqual([mine.drafts.get(id), replies()], [message, []]);
  mine.run("GMAIL_DELETE_DRAFT", { draft_id: id });
  await send();
  assert.deepEqual(replies(), [NEW]);
});

test("Keep this one: an unchanged plain Gmail draft is replaced and the chosen reply sends once", async (t) => {
  const { mine, say, compose, open, reply, replies } = await both(t);
  mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body: "First draft" });
  const { saved_reply } = await open();
  assert.equal(saved_reply.alternative, "First draft");
  const saved = await say({ type: "mail.draft.save", compose: compose(NEW), base: saved_reply.version });
  assert.deepEqual(draftsOf(mine), [NEW]);
  await reply(NEW, { saved: saved.version });
  assert.deepEqual([replies(), draftsOf(mine)], [[NEW], []]);
});

for (const kind of ["MIME", "quote", "attachment", "plain"]) test(`Keep this one: a newer ${kind} revision survives autosave and a stale Send`, async (t) => {
  const { mine, say, compose, row, item, replies, composio } = await both(t);
  const content = (which: string) => ({
    thread_id: "a", recipient_email: "dana@acme.example",
    body: kind === "plain" ? "Same visible words" : kind === "quote" ? `\nOn Dec 25, 2026 Dana wrote:\n> ${which}` : "",
    ...(kind === "attachment" && { attachment: { s3key: which, name: `${which}.pdf`, mimetype: "application/pdf" } }),
  });
  const { id } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", content("first")) as { id: string };
  const words = (which: string) => {
    if (kind === "MIME") mine.get(mine.drafts.get(id)!)!.bytes = Buffer.from(which);
  };
  words("first");
  await say({ type: "mail.thread", account: work, thread: "a" });
  const { version } = (await row()).saved_reply;
  mine.run("GMAIL_UPDATE_DRAFT", { draft_id: id, ...content("second") });
  words("second");
  const newer = mine.drafts.get(id);
  const kept = await say({ type: "mail.draft.save", compose: compose(NEW), base: version });
  assert.equal(mine.drafts.get(id), newer);
  assert.deepEqual(composio.calls.filter(({ tool }) => /CREATE_EMAIL_DRAFT|UPDATE_DRAFT|DELETE_DRAFT/.test(tool)), []);
  assert.match(kept.error, /Gmail/);
  const refused = await say({ type: "feed.send", replies: [{ item, text: NEW, over: version, key: "compose-1", seen: ["a1"] }] });
  assert.match(refused.failed[0].error, /unsent draft/);
  assert.deepEqual(replies(), []);
});

test("Keep this one: a Gmail edit during autosave survives cleanup even with identical preview text", async (t) => {
  const { mine, say, compose, row, composio } = await both(t);
  const original = { thread_id: "a", recipient_email: "dana@acme.example", body: "Same visible words" };
  const { id } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", original) as { id: string };
  await say({ type: "mail.thread", account: work, thread: "a" });
  composio.delay = async (tool) => {
    if (tool === "GMAIL_CREATE_EMAIL_DRAFT") mine.run("GMAIL_UPDATE_DRAFT", { ...original, draft_id: id });
  };
  const result = await say({ type: "mail.draft.save", compose: compose(NEW), base: (await row()).saved_reply.version });
  assert.ok(result.version);
  assert.deepEqual(draftsOf(mine), [original.body, NEW].sort());
  assert.deepEqual(composio.of("GMAIL_DELETE_DRAFT"), []);
});

for (const kind of ["quote", "MIME"]) test(`Keep this one: a new ${kind} behind the chosen preview during creation holds the later Send`, async (t) => {
  const { mine, say, compose, open, item, composio, replies } = await both(t);
  const original = { thread_id: "a", recipient_email: "dana@acme.example", body: OLD };
  const { id } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", original) as { id: string };
  const { saved_reply } = await open();
  composio.delay = async (tool) => {
    if (tool !== "GMAIL_CREATE_EMAIL_DRAFT") return;
    mine.run("GMAIL_UPDATE_DRAFT", { ...original, draft_id: id, body: kind === "quote" ? `${NEW}\nOn Dec 25, 2026 Dana wrote:\n> New terms` : NEW });
    if (kind === "MIME") mine.get(mine.drafts.get(id)!)!.bytes = Buffer.from("Not the preview");
  };
  const saved = await say({ type: "mail.draft.save", compose: compose(NEW), base: saved_reply.version });
  assert.ok(saved.version);
  const revised = mine.drafts.get(id);
  assert.ok(revised);
  const answer = await say({ type: "feed.send", replies: [{ item, text: NEW, over: saved.version, key: "compose-1", seen: ["a1"] }] });
  assert.deepEqual([replies(), mine.drafts.get(id), composio.of("GMAIL_DELETE_DRAFT")], [[], revised, []]);
  assert.match(answer.failed[0].error, /unsent draft/);
});

for (const change of ["incoming", "draft", "changed", "gone", "none"]) test(`Keep this one checks the conversation after mapping the draft: ${change}`, async (t) => {
  const { mine, open, item, say, replies, composio } = await both(t);
  const original = { thread_id: "a", recipient_email: "dana@acme.example", body: "First draft" };
  const { id } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", original) as { id: string };
  const { saved_reply } = await open();
  assert.equal(saved_reply.alternative, original.body);
  let mapped = false;
  const run = mine.run.bind(mine);
  mine.run = (tool, args) => {
    const data = run(tool, args);
    if (!mapped && tool === "GMAIL_LIST_DRAFTS") {
      mapped = true;
      if (change === "incoming") mine.add({ id: "a2", thread: "a", from: "dana@acme.example", text: "Wait", at: Date.now() });
      if (change === "draft") run("GMAIL_CREATE_EMAIL_DRAFT", { ...original, body: "Second draft" });
      if (change === "changed") run("GMAIL_UPDATE_DRAFT", { ...original, draft_id: id, bcc: ["lee@acme.example"] });
      if (change === "gone") run("GMAIL_DELETE_DRAFT", { draft_id: id });
    }
    return data;
  };
  const answer = await say(fromHome(item, NEW, { over: saved_reply.version, seen: ["a1"] }));
  assert.equal(mapped, true);
  if (change === "none") return assert.deepEqual([answer.sent, replies(), mine.drafts.size], [[item], [NEW], 0]);
  assert.deepEqual([answer.sent, replies(), composio.of("GMAIL_DELETE_DRAFT"), mine.drafts.size], [[], [], [], change === "gone" ? 0 : change === "draft" ? 2 : 1]);
  if (change === "incoming") assert.ok(answer.failed[0].newer.seen.includes("a2"));
});

for (const when of ["immediately", "after autosave", "during a Gmail edit"]) test(`Keep this one: Send ${when} retires only the reviewed plain revision`, async (t) => {
  const { mine, say, compose, open, item, composio, replies } = await both(t);
  const original = { thread_id: "a", recipient_email: "dana@acme.example", body: "First draft" };
  const { id } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", original) as { id: string };
  const { saved_reply } = await open();
  const editing = when === "during a Gmail edit";
  const chosen = when === "after autosave" ? await say({ type: "mail.draft.save", compose: compose(NEW), base: saved_reply.version }) : saved_reply;
  composio.delay = async (tool) => {
    if (editing && tool === "GMAIL_REPLY_TO_THREAD") mine.run("GMAIL_UPDATE_DRAFT", { ...original, draft_id: id });
  };
  const answer = await say({ type: "feed.send", replies: [{ item, text: NEW, over: chosen.version, key: "compose-1", seen: ["a1"] }] });
  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  assert.deepEqual([answer.sent, replies(), draftsOf(mine), !!thread.saved], [[item], [NEW], editing ? [original.body] : [], editing]);
});

for (const missing of ["message id", "labels", "last page", "draft mapping", "MIME parts"]) test(`Keep this one: no replacement or Send with missing ${missing}`, async (t) => {
  const { mine, say, compose, open, item, composio, replies, said } = await both(t);
  const { id } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body: OLD }) as { id: string };
  const { saved_reply } = await open();
  const reviewed = mine.drafts.get(id);
  const run = mine.run.bind(mine);
  mine.run = (tool, args) => {
    if (tool === "GMAIL_LIST_DRAFTS" && missing === "draft mapping") return { drafts: [] };
    const result = run(tool, args) as any;
    if (tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID") {
      if (missing === "message id") result.messages.push({ labelIds: ["DRAFT"], messageText: "Unidentified" });
      if (missing === "labels") delete result.messages.find((one: any) => one.messageId === reviewed).labelIds;
      if (missing === "last page") result.nextPageToken = "more";
    }
    return result;
  };
  if (missing === "MIME parts") mine.whole = false;
  assert.match((await say({ type: "mail.draft.save", compose: compose(NEW), base: saved_reply.version })).error, /Gmail/);
  const answer = await say({ type: "feed.send", replies: [{ item, text: NEW, over: saved_reply.version, key: "compose-1", seen: ["a1"] }] });
  assert.match(answer.failed[0].error, /couldn't be read|unsent draft/);
  assert.deepEqual([replies(), said("mail.replied"), mine.drafts.get(id)], [[], [], reviewed]);
  assert.deepEqual(composio.calls.filter(({ tool }) => /CREATE_EMAIL_DRAFT|UPDATE_DRAFT|DELETE_DRAFT/.test(tool)), []);
});

test("Keep this one: a cached draft id cannot overwrite a new revision or replace one after losing the read", async (t) => {
  for (const restart of [false, true]) {
    const it = await both(t);
    const original = { thread_id: "a", recipient_email: "dana@acme.example", body: "First draft" };
    const { id } = it.mine.run("GMAIL_CREATE_EMAIL_DRAFT", original) as { id: string };
    const { thread } = await it.say({ type: "mail.thread", account: work, thread: "a" });
    assert.equal(thread.saved_draft, id);
    if (restart) it.restart();
    else it.mine.run("GMAIL_UPDATE_DRAFT", { ...original, draft_id: id });
    const answer = await it.say({ type: "mail.draft.save", compose: it.compose(NEW, { draft: id }), base: thread.saved });
    assert.match(answer.error, /Gmail/);
    assert.deepEqual(it.composio.of("GMAIL_UPDATE_DRAFT"), []);
    assert.deepEqual(draftsOf(it.mine), [original.body]);
  }
});

test("a saved draft edited in Gmail during Send survives cleanup even if the preview stayed the same", async (t) => {
  const { save, row, reply, mine, composio, replies } = await both(t);
  const draft = await save(OLD);
  composio.delay = async (tool) => {
    if (tool === "GMAIL_REPLY_TO_THREAD") mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, body: OLD, thread_id: "a", recipient_email: "dana@acme.example" });
  };
  await reply(OLD, { saved: (await row()).saved_reply.version });
  assert.deepEqual([replies(), mine.drafts.has(draft), composio.of("GMAIL_DELETE_DRAFT")], [[OLD], true, []]);
});

test("a reply Home couldn't show him stays when an older Home sends another without asking", async (t) => {
  const { save, row, reply, replies, mine, composio, say, compose, said } = await both(t);
  const id = await save(NEW, { cc: ["bob@acme.example"] });
  const message = mine.drafts.get(id)!;
  const { draft, saved_reply } = await row();
  assert.equal(draft, undefined);
  const held = await reply("Call me first.", { over: saved_reply.version });
  assert.match(held.failed[0].error, /Review it in Mail/);
  assert.deepEqual([replies(), said("mail.replied"), mine.drafts.get(id), mine.get(message)?.cc], [[], [], message, "bob@acme.example"]);

  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  const opened = thread.messages.find((one: any) => one.draft === id);
  const plain = await say({ type: "mail.draft.save", base: thread.saved, opened: opened.id, compose: compose(OLD, { key: "compose-2", draft: id }) });
  assert.equal((await row()).draft, OLD);
  composio.delay = async (tool) => {
    if (tool === "GMAIL_REPLY_TO_THREAD") mine.run("GMAIL_UPDATE_DRAFT", { draft_id: id, recipient_email: "dana@acme.example", thread_id: "a", body: NEW, cc: ["bob@acme.example"] });
  };
  await reply("Call me first.", { over: plain.version });
  assert.deepEqual([replies(), draftsOf(mine)], [["Call me first."], [NEW]]);
});

for (const field of ["cc", "bcc"] as const) for (const delayed of [false, true]) test(`Home holds hidden ${field} ${delayed ? "after autosave" : "immediately"} until review in Mail`, async (t) => {
  const { say, compose, item, mine, composio, replies, said, row } = await both(t);
  const extra = { [field]: ["lee@acme.example"] };
  const first = await say({ type: "mail.draft.save", compose: compose(OLD, extra), base: 0 });
  const message = mine.drafts.get(first.draft)!;
  assert.equal((await row()).draft, undefined);
  const key = "compose-2";
  const attempt = { type: "mail.draft.save", compose: compose(NEW, { key, draft: first.draft }), base: first.version };
  if (delayed) {
    for (const opened of [undefined, "old-message"]) assert.match((await say({ ...attempt, opened })).error, /Review it in Mail/);
    assert.match((await say({ ...attempt, base: undefined })).error, /Review it in Mail/);
    assert.match((await say({ ...attempt, compose: compose(NEW, { draft: first.draft }) })).error, /Review it in Mail/);
  }
  const answer = await say({ type: "feed.send", replies: [{ item, text: NEW, over: first.version, key, seen: ["a1"] }] });
  assert.match(answer.failed[0].error, /Review it in Mail/);
  assert.deepEqual([answer.sent, replies(), said("mail.replied"), composio.of("GMAIL_UPDATE_DRAFT"), composio.of("GMAIL_DELETE_DRAFT")], [[], [], [], [], []]);
  assert.deepEqual([mine.drafts.size, mine.drafts.get(first.draft), mine.get(message)?.[field], draftsOf(mine)], [1, message, "lee@acme.example", [OLD]]);
  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  const opened = thread.messages.find((one: any) => one.draft === first.draft);
  assert.equal(opened.id, message);
  const edited = await say({ ...attempt, compose: compose(NEW, { key, draft: first.draft, ...extra }), opened: opened.id });
  assert.deepEqual([edited.draft, draftsOf(mine), mine.get(mine.drafts.get(first.draft)!)?.[field]], [first.draft, [NEW], "lee@acme.example"]);
});

test("A refused autosave keeps Bcc protected until Mail reviews the draft", async (t) => {
  const { say, compose, mine, composio, inside } = await both(t);
  const extra = { bcc: ["lee@acme.example"] };
  const { draft, version } = await say({ type: "mail.draft.save", compose: compose(OLD, extra), base: 0 });
  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  const opened = thread.messages.find((one: any) => one.draft === draft).id;
  const edit = { type: "mail.draft.save", compose: compose(NEW, { draft, ...extra }), opened, base: version };
  composio.fault = (tool) => tool === "GMAIL_UPDATE_DRAFT" ? { status: 400 } : undefined;
  assert.equal((await say(edit)).type, "error");
  composio.fault = undefined;
  const base = inside.feed.sql.exec("SELECT version FROM feed_saved").toArray()[0].version;
  const refused = await say({ type: "mail.draft.save", compose: compose(NEW, { key: "compose-2" }), base });
  assert.deepEqual([composio.of("GMAIL_UPDATE_DRAFT").length, [...mine.drafts], mine.get(opened)?.bcc], [1, [[draft, opened]], "lee@acme.example"]);
  assert.match(refused.error, /Review it in Mail/);
  assert.equal((await say({ ...edit, base })).draft, draft);
  assert.deepEqual([draftsOf(mine), mine.get(mine.drafts.get(draft)!)?.bcc], [[NEW], "lee@acme.example"]);
});


for (const field of ["cc", "bcc"] as const) test(`a commented ${field} cannot vanish from a Gmail draft`, async (t) => {
  const { mine, compose, say, open, composio, replies } = await both(t);
  const { id } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body: OLD, [field]: ["lee@acme.example (Legal)"] }) as { id: string };
  const opened = mine.drafts.get(id);
  const before = await open();
  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  const attempt = await say({ type: "mail.draft.save", compose: compose(NEW), base: thread.saved });
  assert.deepEqual([before.saved_reply.alternative, attempt.type, mine.drafts.get(id), mine.drafts.size, replies()], [undefined, "error", opened, 1, []]);
  assert.deepEqual(composio.calls.filter(({ tool }) => /CREATE_EMAIL_DRAFT|UPDATE_DRAFT|DELETE_DRAFT/.test(tool)), []);
  const draft = thread.messages.find((one: { draft?: string }) => one.draft === id);
  assert.ok(draft.hidden || draft[field]?.some((one: { email: string }) => one.email === "lee@acme.example"));
});

for (const field of ["cc", "bcc"] as const) test(`A Gmail draft with ${field} needs review in Mail even with a current version`, async (t) => {
  const { mine, compose, say, reply, open, replies, said, item, composio } = await both(t);
  const extra = { [field]: ["lee@acme.example"] };
  const { id } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body: OLD, ...extra }) as { id: string };
  assert.equal((await open()).saved_reply.alternative, undefined);
  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  const opened = thread.messages.find((one: any) => one.draft === id);
  assert.equal(opened.id, mine.drafts.get(id));
  await reply(NEW, { over: thread.saved });
  const attempt = { type: "mail.draft.save", compose: compose(NEW), base: thread.saved };
  assert.match((await say(attempt)).error, /Review it in Mail/);
  await say({ type: "feed.send", replies: [{ item, text: NEW, over: thread.saved, key: "compose-1", seen: ["a1"] }] });
  assert.deepEqual([replies(), said("mail.replied"), mine.drafts.size, mine.drafts.get(id)], [[], [], 1, opened.id]);
  assert.deepEqual(composio.calls.filter(({ tool }) => /CREATE_EMAIL_DRAFT|UPDATE_DRAFT|DELETE_DRAFT/.test(tool)), []);
  const edited = await say({ ...attempt, compose: compose(NEW, { draft: id, ...extra }), opened: opened.id });
  assert.deepEqual([edited.draft, draftsOf(mine), mine.get(mine.drafts.get(id)!)?.[field]], [id, [NEW], "lee@acme.example"]);
});

test("of the drafts he wrote in Gmail, only a single one to the same person goes when he keeps another", async (t) => {
  for (const [others, left] of [[["dana@acme.example"], []], [["lawyer@law.example"], ["Draft 0"]], [["dana@acme.example", "lawyer@law.example"], ["Draft 0", "Draft 1"]]]) {
    const { row, say, compose, mine, settle } = await both(t);
    others.forEach((recipient_email, i) => mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email, body: `Draft ${i}` }));
    await say({ type: "mail.thread", account: work, thread: "a" });
    await say({ type: "mail.draft.save", compose: compose(NEW), base: (await row()).saved_reply.version });
    await settle();
    assert.deepEqual(draftsOf(mine), [...left, NEW].sort());
  }
});

test("a reply that may have gone isn't sent again from her next email, also once he has changed it and changed it back", async (t) => {
  for (const between of [[], ["Something else", NEW]]) {
    const { save, row, say, composio, asksAgain, replies, item } = await both(t);
    await save(NEW);
    composio.fault = unclear("lost");
    const send = async (id: string, text: string) => say({ type: "feed.send", replies: [{ item: id, text, key: "compose-1", over: (await row())?.saved_reply?.version, seen: [] }] });
    assert.ok((await send(item, NEW)).failed[0].maybe_sent);
    composio.fault = undefined;
    for (const text of between) await save(text);
    const next = await asksAgain(Date.now());
    composio.fault = (tool) => tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" ? { status: 500 } : undefined;
    assert.deepEqual((await send(next.id, NEW)).sent, []);
    composio.fault = undefined;
    assert.match((await send(next.id, NEW)).failed[0].error, /did go/);
    assert.deepEqual(replies(), [NEW]);
    assert.deepEqual((await send(next.id, "Yes, still sure.")).sent, [next.id]);
  }
});

test("the reply he turned down goes from Gmail although saving the one he kept failed at first", async (t) => {
  const { say, compose, mine, composio, settle, row } = await both(t);
  const first = await say({ type: "mail.draft.save", compose: compose(OLD), base: 0 });
  composio.fault = (tool) => /CREATE_EMAIL_DRAFT|UPDATE_DRAFT/.test(tool) ? { status: 500 } : undefined;
  const keep = { type: "mail.draft.save", compose: compose(NEW, { key: "compose-2" }), base: first.version };
  assert.equal((await say(keep)).type, "error");
  const { draft, saved_reply } = await row();
  assert.deepEqual([draft, saved_reply.version, saved_reply.key], [OLD, first.version, "compose-1"]);
  composio.fault = undefined;
  assert.equal((await say(keep)).type, "mail.draft");
  await settle();
  assert.deepEqual(draftsOf(mine), [NEW]);
});

test("a draft he discarded can't be sent or saved from a window that was away", async (t) => {
  const { save, say, compose, mine } = await both(t);
  const draft = await save(NEW);
  await say({ type: "mail.draft.discard", opened: mine.drafts.get(draft), account: work, draft });
  assert.deepEqual((await say({ type: "mail.outbox", writing: ["compose-1", draft] })).over, ["compose-1", draft]);
  for (const type of ["mail.send", "mail.draft.save"]) assert.match((await say({ type, compose: compose(NEW, { draft }), hold: 0 })).error, /You discarded this draft/);
  assert.equal((await say({ type: "mail.draft.save", compose: compose("Something else", { draft }) })).type, "mail.draft");
  assert.deepEqual(draftsOf(mine), ["Something else"]);
});

test("a message on its way can be sent again although the draft it was saved in was thrown away", async (t) => {
  const { save, say, compose, composio, sent, out, mailed, mine } = await both(t);
  const draft = await save(NEW);
  const opened = mine.drafts.get(draft);
  composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? { status: 400 } : undefined;
  await say({ type: "mail.send", compose: compose(NEW), hold: 0 });
  await until(() => sent.some((one) => one.type === "mail.outbox" && one.items?.some((it: any) => it.state === "failed")));
  await say({ type: "mail.draft.discard", opened: opened, account: work, draft });
  composio.fault = undefined;
  await say({ type: "mail.send", compose: compose(NEW), hold: 0 });
  await mailed();
  assert.deepEqual(out(), [NEW]);
});

test("sending an older copy leaves the newer words another window saved in the same draft", async (t) => {
  const { say, compose, mine, settle, mailed, said, out, replies } = await both(t);
  const first = await say({ type: "mail.draft.save", compose: compose(OLD), base: 0 });
  const newer = await say({ type: "mail.draft.save", compose: compose(NEW, { key: "compose-2", draft: first.draft }), base: first.version });
  await say({ type: "mail.send", compose: compose(OLD, { draft: first.draft, base: first.version }), hold: 0 });
  await until(() => said("mail.outbox").some((one) => one.items?.some((item: any) => item.state === "failed")));
  await settle();
  assert.deepEqual([replies(), out(), draftsOf(mine), said("mail.replied")], [[], [], [NEW], []]);
  await say({ type: "mail.send", compose: compose("And one more thing", { key: "compose-3", draft: first.draft, base: newer.version }), hold: 0 });
  await mailed("compose-3");
  await settle();
  assert.deepEqual([out(), draftsOf(mine)], [["And one more thing"], []]);
});

test("a reply he turned down doesn't go from a Home that hasn't heard", async (t) => {
  const { save, row, reply, say, replies, asksAgain } = await both(t);
  await save(NEW);
  await reply("Call me first.", { over: (await row()).saved_reply.version });
  const next = await asksAgain(Date.now());
  assert.match((await say({ type: "feed.send", replies: [{ item: next.id, text: NEW, seen: [], key: "compose-1" }] })).failed[0].error, /another reply/);
  assert.deepEqual(replies(), ["Call me first."]);
});

const fromHome = (item: string, text: string, more: Record<string, unknown> = {}) => ({ type: "feed.send", replies: [{ item, text, key: "compose-1", seen: [], ...more }] });

test("Mail answers a new question even when Home sent the same words on the previous revision of that draft", async (t) => {
  const { say, compose, item, mine, composio, out, asksAgain, mailed, settle, replies } = await both(t);
  const first = await say({ type: "mail.draft.save", compose: compose("Yes"), base: 0 });
  const hold = Promise.withResolvers<void>();
  composio.delay = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? hold.promise : undefined;
  const sending = say(fromHome(item, "Yes", { saved: first.version }));
  await until(() => replies().length === 1);
  const key = "compose-2";
  const second = await say({ type: "mail.draft.save", compose: compose("Yes", { key, draft: first.draft }), base: first.version });
  assert.equal(second.draft, first.draft);
  assert.notEqual(second.revision, first.revision);
  hold.resolve();
  assert.deepEqual((await sending).sent, [item]);
  assert.deepEqual([...mine.drafts], [[second.draft, second.revision]]);
  await new Promise((done) => setTimeout(done, 15));
  await asksAgain(Date.now());
  await say({ type: "mail.send", compose: compose("Yes", { draft: second.draft, key, base: second.version, shown: ["a1", "a2"] }), hold: 0 });
  await mailed(key);
  await settle();
  assert.deepEqual([out(), replies(), mine.drafts.size], [["Yes", "Yes"], ["Yes", "Yes"], 0]);
});


for (const stage of ["before", "after", "after restart", "next question", "next question after restart"]) test(`the saved revision identifies a Home delivery: ${stage}`, async (t) => {
  let now = Math.floor(Date.now() / 1000) * 1000 + 13;
  t.mock.method(Date, "now", () => now);
  const { inside, item, say, compose, composio, restart, mine, out, replies, asksAgain, said } = await both(t);
  const before = stage === "before", next = stage.startsWith("next");
  const first = await say({ type: "mail.draft.save", compose: compose(before ? OLD : NEW), base: 0 });
  const { draft } = first;
  const replace = (key: string) => say({ type: "mail.draft.save", compose: compose(NEW, { key, draft, opened: first.revision }), base: first.version, opened: first.revision });
  const original = before ? await replace("compose-1") : first;
  if (before) assert.ok(original.version > now);
  else now += 5_000;
  const press = () => say(fromHome(item, NEW, { saved: original.version, seen: ["a1"] }));
  composio.fault = unclear("lost");
  assert.equal((await press()).failed[0].maybe_sent, true);
  composio.fault = undefined;
  assert.deepEqual([out(), replies(), [...mine.drafts]], [[NEW], [NEW], [[draft, original.revision]]]);
  if (before) {
    assert.deepEqual([(await press()).sent, out(), replies(), [...mine.drafts]], [[item], [NEW], [NEW], []]);
    return;
  }
  if (next) {
    now += 5_000;
    await asksAgain(now);
  }
  const key = "compose-next", second = await replace(key);
  assert.equal(second.draft, draft);
  assert.ok(second.revision && second.revision !== original.revision);
  assert.equal(second.version, now);
  const current = stage.endsWith("restart") ? restart() : inside;
  if (next) {
    const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
    assert.ok(thread.seen.includes("a2"));
    assert.equal(thread.messages.find((one: any) => one.draft === draft)?.id, second.revision);
    assert.deepEqual(out(), [NEW]);
    await say({ type: "mail.send", compose: compose(NEW, { key, draft, opened: second.revision, base: second.version, shown: thread.seen }), hold: 10_000 });
    current.feed.sql.exec("UPDATE mail_outbox SET due = ?", now);
    const box = current.mailDesk.desk.outbox;
    await box.run();
    assert.deepEqual([box.item(key)?.state, replies(), out()], ["sent", [NEW, NEW], [NEW, NEW]]);
    return;
  }
  assert.deepEqual((await press()).sent, [item]);
  const check = () => {
    assert.deepEqual(inside.feed.sql.exec("SELECT draft, version, composer FROM feed_saved").toArray().map((one: any) => [one.draft, one.version, one.composer]), [[draft, second.version, key]]);
    assert.deepEqual([out(), replies(), [...mine.drafts], composio.of("GMAIL_DELETE_DRAFT"), said("mail.replied")], [[NEW], [NEW], [[draft, second.revision]], [], []]);
  };
  check();
  restart();
  await say({ type: "mail.thread", account: work, thread: "a" });
  await say({ type: "feed.get", mail: true });
  check();
});

for (const cold of [false, true]) test(`an earlier Home send without a saved version leaves a later newline draft alone, restart ${cold}`, async (t) => {
  const { inside, item, say, compose, composio, restart, replies, out, mine, said, open } = await both(t);
  assert.equal((await open()).id, item);
  assert.equal(inside.feed.savedFor(inside.answerable(item)), undefined);
  const press = () => say(fromHome(item, NEW, { seen: ["a1"] }));
  composio.fault = unclear("lost");
  assert.equal((await press()).failed[0].maybe_sent, true);
  composio.fault = undefined;
  const key = "compose-next", text = NEW + "\n";
  const { draft, revision, version } = await say({ type: "mail.draft.save", compose: compose(text, { key }), base: 0 });
  assert.ok(draft && revision && version);
  const check = () => {
    assert.deepEqual(inside.feed.sql.exec("SELECT draft, version, composer FROM feed_saved").toArray().map((one: any) => [one.draft, one.version, one.composer]), [[draft, version, key]]);
    assert.deepEqual([replies(), out(), [...mine.drafts], composio.of("GMAIL_DELETE_DRAFT"), said("mail.replied")], [[NEW], [NEW], [[draft, revision]], [], []]);
  };
  if (cold) restart();
  assert.deepEqual((await press()).sent, [item]);
  check();
  restart();
  await say({ type: "mail.thread", account: work, thread: "a" });
  await say({ type: "feed.get", mail: true });
  check();
});

for (const enabled of [true, false]) for (const when of ["before Send", "after delivery", "after delivery and restart"]) test(`only a fresh Home send answers the expanded review: ${when}, Mail ${enabled}`, async (t) => {
  let now = Math.floor(Date.now() / 1000) * 1000 + 5;
  t.mock.method(Date, "now", () => now);
  const { inside, item, open, row, say, asksAgain, composio, restart, replies, out } = await both(t, enabled);
  assert.equal((await open()).id, item);
  const fresh = when === "before Send";
  if (!fresh) {
    composio.fault = unclear("lost");
    assert.equal((await say(fromHome(item, NEW, { seen: ["a1"] }))).failed[0].maybe_sent, true);
    composio.fault = undefined;
  }
  now += 5_000;
  const next = await asksAgain(now);
  assert.ok(next.id.endsWith(":a2"));
  const q2 = inside.answerable(next.id);
  inside.feed.keepDraft(q2, OLD);
  assert.deepEqual([(await row()).id, (await row()).draft], [next.id, OLD]);
  const current = when.endsWith("restart") ? restart() : inside;
  assert.ok(current.answerable(item));
  const result = await say(fromHome(item, NEW, { seen: ["a1", "a2"] }));
  assert.deepEqual([result.sent, replies(), out(), composio.of("GMAIL_DELETE_DRAFT")], [[item], [NEW], [NEW], []]);
  assert.deepEqual([current.feed.hidden(item), current.feed.hidden(next.id), current.feed.draft(q2)], [true, fresh, fresh ? undefined : OLD]);
  if (!fresh) assert.deepEqual([(await row()).id, (await row()).draft], [next.id, OLD]);
});

test("Proof for a previous email does not retire a later reply with identical words", async (t) => {
  const { save, say, composio, asksAgain, replies, item, mine, said, row } = await both(t);
  composio.fault = unclear("lost");
  assert.ok((await say(fromHome(item, NEW))).failed[0].maybe_sent);
  composio.fault = undefined;
  const next = await asksAgain(Date.now() + 5);
  const draft = await save(NEW, { key: "compose-2" });
  const revision = mine.drafts.get(draft);
  const version = (await row()).saved_reply.version;
  const result = await say(fromHome(next.id, NEW, { key: "compose-2", saved: version }));
  assert.match(result.failed[0].error, /did go/);
  assert.deepEqual([result.sent, replies(), [...mine.drafts], composio.of("GMAIL_DELETE_DRAFT"), said("mail.replied")], [[], [NEW], [[draft, revision]], [], []]);
  assert.equal((await row()).saved_reply.version, version);
});


test("a reply that may have gone isn't sent again from her next email, also when Home never heard of a draft of it", async (t) => {
  for (const drafted of [false, true]) {
    const { save, say, composio, asksAgain, replies, item } = await both(t);
    if (drafted) await save(NEW);
    composio.fault = unclear("lost");
    assert.ok((await say(fromHome(item, NEW))).failed[0].maybe_sent);
    composio.fault = undefined;
    const next = await asksAgain(Date.now() + 5);
    assert.match((await say(fromHome(next.id, NEW))).failed[0].error, /did go/);
    assert.deepEqual(replies(), [NEW]);
  }
});

for (const change of ["incoming", "draft", "none"]) test(`Home checks the thread after reading full Sent detail: ${change}`, async (t) => {
  const { say, mine, composio, asksAgain, item, out, replies } = await both(t);
  composio.fault = unclear({ status: 503 });
  assert.ok((await say(fromHome(item, "Yes"))).failed[0].maybe_sent);
  composio.fault = undefined;
  mine.add({ id: "other", thread: "a", from: mine.address, to: "sam@acme.example", labels: ["SENT"], text: "Other", at: Date.now() });
  const next = await asksAgain(Date.now() + 10);
  let read = false;
  const run = mine.run.bind(mine);
  mine.run = (tool, args) => {
    const data = run(tool, args);
    if (!read && tool === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" && args.message_id === "other") {
      read = true;
      if (change !== "none") mine.add({ id: "a3", thread: "a", from: change === "draft" ? mine.address : "dana@acme.example", labels: [change === "draft" ? "DRAFT" : "INBOX"], text: "Wait", at: Date.now() + 5000 });
    }
    return data;
  };
  await say(fromHome(next.id, "Yes", { key: "compose-fresh", seen: ["a1", "a2", "other"] }));
  const sent = change === "none" ? ["Yes"] : [];
  assert.deepEqual([read, replies(), out(), composio.of("GMAIL_DELETE_DRAFT")], [true, ["Yes", ...sent], ["Other", ...sent], []]);
});

test("a reply that may have gone but isn't in Sent goes from her next email", async (t) => {
  for (const drafted of [false, true]) {
    const { save, say, composio, asksAgain, item, row, out } = await both(t);
    if (drafted) await save(NEW);
    const over = (await row()).saved_reply?.version;
    composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" || (tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" && composio.of("GMAIL_REPLY_TO_THREAD").length) ? { status: 500 } : undefined;
    assert.ok((await say(fromHome(item, NEW, { over }))).failed[0].maybe_sent);
    composio.fault = undefined;
    const next = await asksAgain(Date.now());
    assert.deepEqual((await say(fromHome(next.id, NEW, { over }))).sent, [next.id]);
    assert.deepEqual(out(), [NEW]);
  }
});

for (const added of ["incoming", "draft"]) test(`Home's last Sent read includes a new ${added} after review`, async (t) => {
  const { say, mine, composio, asksAgain, item, replies, out } = await both(t);
  composio.fault = unclear({ status: 500 });
  assert.ok((await say(fromHome(item, NEW))).failed[0].maybe_sent);
  composio.fault = undefined;
  const next = await asksAgain(Date.now());
  let reads = 0;
  const run = mine.run.bind(mine);
  mine.run = (tool, args) => {
    const data = run(tool, args) as any;
    if (tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" && ++reads === 2) {
      data.messages.push({ ...data.messages[0], id: "a3", messageId: "a3", messageText: "New terms?", messageTimestamp: new Date(Date.now() + 5000).toISOString(), labelIds: [added === "incoming" ? "INBOX" : "DRAFT"] });
    }
    return data;
  };
  const result = await say(fromHome(next.id, NEW, { seen: ["a1", "a2"] }));
  assert.ok(reads >= 2);
  assert.deepEqual([result.sent, replies(), out(), composio.of("GMAIL_DELETE_DRAFT")], [[], [NEW], [], []]);
  assert.match(result.failed[0].error, added === "incoming" ? /wrote/ : /unsent draft/);
});

test("a reply he sends in Mail while Remy checks whether the last one went is the only one that goes", async (t) => {
  const { say, compose, composio, asksAgain, item, replies } = await both(t);
  composio.fault = unclear({ status: 500 });
  assert.ok((await say(fromHome(item, NEW))).failed[0].maybe_sent);
  composio.fault = undefined;
  const next = await asksAgain(Date.now()), before = composio.calls.length;
  let mail: Promise<any> | undefined;
  composio.delay = (tool) => {
    // The first read is for what came since, the second for whether it went.
    if (mail || composio.calls.length - before < 2 || tool !== "GMAIL_FETCH_MESSAGE_BY_THREAD_ID") return undefined;
    mail = say({ type: "mail.send", compose: compose("Written in Mail", { key: "compose-2", shown: ["a1", "a2"] }), hold: 10_000 });
    return mail.then(() => undefined);
  };
  const { sent, failed } = await say(fromHome(next.id, NEW));
  assert.equal((await mail).type, "mail.outbox");
  assert.deepEqual([sent, failed[0].error, replies()], [[], "Your reply from Mail is already on its way.", [NEW]]);
});

test("a reply he begins while the last one is on its way is saved beside it, and stays when that one has gone", async (t) => {
  const { save, say, compose, inside, mailed, settle, mine, out } = await both(t);
  const draft = await save(NEW);
  await say({ type: "mail.send", compose: compose(NEW, { draft }), hold: 10_000 });
  const second = await say({ type: "mail.draft.save", compose: compose("And one more thing", { key: "compose-2" }), base: 0 });
  assert.deepEqual([second.changed, second.draft === draft], [undefined, false]);
  inside.mailDesk.desk.outbox.sql.exec("UPDATE mail_outbox SET due = ?", Date.now());
  await inside.mailDesk.desk.outbox.run();
  await mailed();
  await settle();
  assert.deepEqual([out(), draftsOf(mine)], [[NEW], ["And one more thing"]]);
});

for (const route of ["native", "secondary", "standalone"]) for (const format of ["cc", "bcc", "summary", "invalid", "missing data"]) test(`a first line needs a verified empty draft: ${route}, ${format}`, async (t) => {
  const { mine, say, compose, composio } = await both(t);
  const copy = format === "bcc" ? "bcc" : "cc", address = "alex@example.com";
  const valid = format === "cc" || format === "bcc";
  const thread = route === "standalone" ? "b" : "a";
  const opened = mine.add({ from: mine.address, to: "", [copy]: address, text: "", thread, labels: ["DRAFT"], at: Date.now() }).id;
  const draft = "r-blank";
  mine.drafts.set(draft, opened);
  if (route === "secondary") await say({ type: "mail.draft.save", compose: compose(NEW), base: 0 });
  const run = mine.run.bind(mine);
  mine.run = (tool, args) => {
    const result = run(tool, args) as any;
    const raw = tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" ? result.messages.find((one: any) => one.messageId === opened)
      : tool === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" && args.message_id === opened ? result : undefined;
    if (raw) {
      raw[copy] = address;
      if (format === "summary") delete raw.payload;
      else if (format !== "bcc") raw.payload = { mimeType: "text/plain", body: format === "missing data" ? {} : { data: format === "invalid" ? "!" : "" } };
    }
    return result;
  };
  const read = (await say({ type: "mail.thread", account: work, thread })).thread;
  const shown = read.messages.find((one: any) => one.id === opened);
  const edit = compose("First line", { key: "compose-2", draft, opened, to: [], [copy]: [address], thread: route === "standalone" ? undefined : thread });
  const result = await say({ type: "mail.draft.save", compose: edit, ...(route === "native" && { base: read.saved }) });
  const current = mine.drafts.get(draft)!;
  const saved = mine.get(current);
  const discard = await say({ type: "mail.draft.discard", account: work, draft, opened: current });
  assert.deepEqual([shown.text, shown.more, result.type, composio.of("GMAIL_UPDATE_DRAFT").length, saved?.text, saved?.[copy], discard.type, composio.of("GMAIL_DELETE_DRAFT").length],
    valid ? ["", undefined, "mail.draft", 1, "First line", address, "ok", 1] : [undefined, true, "error", 0, "", address, "error", 0]);
  if (!valid) assert.equal(mine.drafts.get(draft), opened);
});

for (const changed of [true, false]) test(`saving the second draft after the primary was discarded, changed: ${changed}`, async (t) => {
  const { say, compose, mine, composio } = await both(t);
  const args = { thread_id: "a", recipient_email: "lawyer@law.example", body: "First" };
  mine.run("GMAIL_CREATE_EMAIL_DRAFT", args);
  const [[draft, opened]] = mine.drafts;
  const primary = await say({ type: "mail.draft.save", compose: compose(NEW), base: 0 });
  if (changed) mine.run("GMAIL_UPDATE_DRAFT", { ...args, draft_id: draft, body: "Newer" });
  const before = mine.drafts.get(draft);
  assert.equal((await say({ type: "mail.draft.discard", account: work, draft: primary.draft, opened: primary.revision })).type, "ok");
  const result = await say({ type: "mail.draft.save", compose: compose("Local", { key: "compose-2", to: [args.recipient_email], draft, opened }) });
  assert.deepEqual([result.type, composio.of("GMAIL_UPDATE_DRAFT").length, draftsOf(mine)], changed ? ["error", 0, ["Newer"]] : ["mail.draft", 1, ["Local"]]);
  if (changed) assert.equal(mine.drafts.get(draft), before);
});

for (const whole of [true, false]) test(`Home needs every recipient before counting a Sent reply, whole: ${whole}`, async (t) => {
  const { mine, item, say, save, row, composio, said } = await both(t);
  const draft = await save(NEW);
  const revision = mine.drafts.get(draft);
  const saved = (await row()).saved_reply.version;
  composio.fault = (tool) => {
    if (tool !== "GMAIL_REPLY_TO_THREAD") return;
    mine.whole = whole;
    mine.add({ from: mine.address, thread: "a", to: "dana@acme.example", cc: "other@example.com", subject: "Re: Contract", text: NEW, labels: ["SENT"], at: Date.now() });
    return { status: 503 };
  };
  const result = await say(fromHome(item, NEW, { saved }));
  assert.deepEqual([result.sent, result.failed?.[0].maybe_sent, composio.of("GMAIL_REPLY_TO_THREAD").length, mine.drafts.get(draft), composio.of("GMAIL_DELETE_DRAFT").length, said("mail.replied")], [[], true, 1, revision, 0, []]);
});

for (const missing of ["summary", "full", "third"]) test(`a Sent preview with no messageText: ${missing}`, async (t) => {
  const { mine, item, say, composio, restart, replies } = await both(t);
  const press = (key: string, text = NEW) => say(fromHome(item, text, { key }));
  const run = mine.run.bind(mine);
  let hidden = true;
  mine.run = (tool, args) => {
    const data = run(tool, args) as any;
    if (tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID") {
      if (hidden) data.messages = data.messages.filter((one: any) => !one.labelIds.includes("SENT"));
      else for (const one of data.messages) if (one.labelIds.includes("SENT") && (missing !== "third" || one.messageId === "third")) delete one.messageText;
    }
    return data;
  };
  composio.fault = unclear("lost");
  assert.equal((await press("compose-1")).failed?.[0].maybe_sent, true);
  hidden = false;
  restart();
  if (missing === "third") for (const id of ["second", "third"]) {
    mine.add({ id, thread: "a", from: mine.address, to: "dana@acme.example", text: NEW, labels: ["SENT"], at: Date.now() });
  }
  composio.fault = (tool, _, args) => tool === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" && (missing === "full" || args.message_id === "third") ? { status: 503 } : undefined;
  const replay = await press("compose-2");
  assert.deepEqual([replay.sent, replay.failed?.[0].maybe_sent, replies()], [missing === "summary" ? [item] : [], missing === "summary" ? undefined : true, [NEW]]);
  if (missing !== "summary") {
    const later = await press("compose-later", "Later");
    assert.deepEqual([later.sent, later.failed?.[0].maybe_sent, replies()], [[], true, [NEW]]);
  }
});

for (const mode of ["new view", "changed seen", "omitted", "unchanged", "no IDs", "before"]) test(`a second look at the thread doesn't change an uncertain Mail approval: ${mode}`, async (t) => {
  const start = Math.floor(Date.now() / 1000) * 1000;
  let now = start + 5;
  t.mock.method(Date, "now", () => now);
  const { mine, say, compose, composio, inside, restart, out, replies } = await both(t);
  const { draft, revision, version } = await say({ type: "mail.draft.save", compose: compose("Yes"), base: 0 });
  const mail = compose("Yes", { draft, opened: revision, base: version, shown: mode === "no IDs" ? undefined : ["a1"] });
  const send = async (current: typeof inside, copy: unknown) => {
    const box = current.mailDesk.desk.outbox;
    box.recheckMs = 1;
    if (mode === "no IDs" && copy === mail) box.hold(mail, 0, { draft, revision, version });
    else await say({ type: "mail.send", compose: copy, hold: 0 });
    await box.run();
    await until(() => ["sent", "unsure", "failed"].includes(box.item(mail.key).state));
    return box.item(mail.key);
  };
  const before = mode === "before";
  composio.fault = unclear(before ? "lost" : { status: 503 });
  assert.equal((await send(inside, mail)).state, "unsure");
  composio.fault = undefined;
  now += 5000;
  mine.add({ id: "a2", thread: "a", from: "dana@acme.example", text: "Tomorrow too?", at: start + (before ? 19 : 0) });
  if (!before) mine.add({ id: "s2", thread: "a", from: mine.address, to: "dana@acme.example", labels: ["SENT"], text: "Yes", at: start + 2000 });
  const current = restart(true);
  const { item } = await say({ type: "mail.outbox.item", key: mail.key });
  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  assert.ok(thread.seen.includes("a2"));
  if (mode === "unchanged") {
    const changed = await say({ type: "mail.send", compose: { ...item.compose, text: "Maybe" }, hold: 0 });
    assert.equal(changed.type, "error");
    assert.equal(current.mailDesk.desk.outbox.item(mail.key).state, "unsure");
  }
  const edit = mode === "changed seen" ? { seen: thread.seen } : mode === "omitted" ? { shown: undefined } : mode === "unchanged" ? {} : { shown: thread.seen };
  const result = await send(current, { ...item.compose, ...edit });
  assert.deepEqual([result.state, mine.drafts.get(draft), composio.of("GMAIL_DELETE_DRAFT").length, out(), replies()], [before ? "sent" : "unsure", before ? undefined : revision, Number(before), ["Yes"], ["Yes"]]);
  if (!before) {
    const again = restart(true);
    const saved = await say({ type: "mail.outbox.item", key: mail.key });
    assert.deepEqual(saved.item.compose, item.compose);
    assert.equal((await send(again, saved.item.compose)).state, "unsure");
    assert.deepEqual([mine.drafts.get(draft), replies(), composio.of("GMAIL_DELETE_DRAFT")], [revision, ["Yes"], []]);
  }
});

for (const enabled of [false, true]) for (const view of ["unseen", "seen", "before"]) test(`a Mail check keeps Home's question: ${view}, Mail ${enabled}`, async (t) => {
  const start = Math.floor(Date.now() / 1000) * 1000;
  let now = start + 5;
  t.mock.method(Date, "now", () => now);
  const { mine, inside, item, say, compose, composio, restart, replies, out } = await both(t, enabled);
  const before = view === "before";
  composio.fault = unclear(before ? "lost" : { status: 503 });
  assert.equal((await say(fromHome(item, "Yes", { key: "compose-home" }))).failed[0].maybe_sent, true);
  composio.fault = undefined;
  mine.add({ id: "a2", thread: "a", from: "dana@acme.example", text: "And tomorrow?", at: start + 19 });
  if (!before) mine.add({ id: "s2", thread: "a", from: mine.address, to: "dana@acme.example", labels: ["SENT"], text: "Yes", at: start + 32 });
  now += 5000;
  const key = "compose-fresh", mail = compose("Yes", { key, shown: view === "seen" ? ["a1", "a2"] : ["a1"] });
  const send = async () => {
    const current = restart(true);
    await say({ type: "mail.send", compose: mail, hold: 10_000 });
    inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", now);
    const box = current.mailDesk.desk.outbox;
    await box.run();
    return box.item(key).state;
  };
  assert.deepEqual([await send(), await send(), replies(), out(), composio.of("GMAIL_DELETE_DRAFT")], [before ? "sent" : "unsure", before ? "sent" : "unsure", ["Yes"], ["Yes"], []]);
});

for (const enabled of [true, false]) for (const phase of ["immediate", "restart", "original"]) test(`a rounded second can't turn another incoming ID into Home's question: ${phase}, Mail ${enabled}`, async (t) => {
  const start = Math.floor(Date.now() / 1000) * 1000;
  let now = start + 700;
  t.mock.method(Date, "now", () => now);
  const { mine, item, say, composio, restart, replies, out, inside } = await both(t, enabled, start + 50);
  assert.equal(inside.answerable(item).at, start + 50);
  const press = () => say(fromHome(item, "Yes"));
  const next = () => {
    now += 5000;
    mine.add({ id: "a2", thread: "a", from: "dana@acme.example", text: "And tomorrow?", at: start });
    mine.add({ id: "s2", thread: "a", from: mine.address, to: "dana@acme.example", labels: ["SENT"], text: "Yes", at: start + 2000 });
  };
  composio.fault = (tool) => {
    if (tool !== "GMAIL_REPLY_TO_THREAD") return;
    if (phase === "original") return "lost";
    if (phase === "immediate") next();
    return { status: 503 };
  };
  const first = await press();
  if (phase === "original") return assert.deepEqual([first.sent, out(), replies()], [[item], ["Yes"], ["Yes"]]);
  assert.deepEqual([first.sent, first.failed?.[0].maybe_sent], [[], true]);
  composio.fault = undefined;
  if (phase === "restart") next();
  restart();
  const answer = await press();
  assert.deepEqual([answer.sent, answer.failed?.[0].maybe_sent, replies(), out(), composio.of("GMAIL_DELETE_DRAFT")], [[], true, ["Yes"], ["Yes"], []]);
});

test("a Home reply saved twice before detail can still change its recipient", async (t) => {
  const { say, compose, mine, out } = await both(t);
  let saved = await say({ type: "mail.draft.save", compose: compose(OLD), base: 0 });
  const { draft } = saved;
  for (const [index, text] of ["Later", "Even later", "Even later"].entries()) {
    const to = index === 2 ? ["lee@acme.example"] : ["dana@acme.example"];
    const { version: base, revision: opened } = saved;
    saved = await say({ type: "mail.draft.save", compose: compose(text, { draft, opened, to }), base, opened });
    assert.equal(saved.type, "mail.draft");
    assert.notEqual(saved.revision, opened);
    assert.equal(saved.draft, draft);
  }
  assert.deepEqual([mine.get(saved.revision)?.to, mine.get(saved.revision)?.text, out()], ["lee@acme.example", "Even later", []]);
});

for (const field of ["to", "cc", "bcc"] as const) test(`an uploaded Home reply needs current mail to change ${field}`, async (t) => {
  const { say, compose, mine, out, composio } = await both(t);
  const first = await say({ type: "mail.draft.save", compose: compose(OLD), base: 0 });
  const { draft } = first;
  const files = [{ name: "A.pdf", mime: "application/pdf", size: 10, key: "local-a" }];
  const a = await say({ type: "mail.draft.save", compose: compose(OLD, { draft, files, opened: first.revision }), base: first.version });
  assert.ok(a.revision && a.version && a.draft === draft);
  const save = (shown?: string[]) => say({ type: "mail.draft.save", base: a.version,
    compose: compose(OLD, { draft, files, opened: a.revision, [field]: ["lee@acme.example"], shown }) });
  assert.equal((await save()).error, CHECK_REPLY);
  const read = async () => (await say({ type: "mail.thread", account: work, thread: "a" })).thread;
  const before = await read();
  assert.equal(before.messages.find((one: any) => one.id === a.revision)?.upload_key, "compose-1");
  mine.add({ id: "a2", thread: "a", from: "dana@acme.example", subject: "Contract", text: "Wait", at: Date.now(), labels: ["INBOX"] });
  assert.equal((await save(before.seen)).error, CHECK_REPLY);
  assert.deepEqual([composio.of("GMAIL_UPDATE_DRAFT").length, mine.drafts.get(draft)], [1, a.revision]);
  const saved = await save((await read()).seen);
  assert.equal(saved.draft, draft);
  assert.notEqual(saved.revision, a.revision);
  assert.deepEqual([mine.get(saved.revision)?.[field], mine.get(saved.revision)?.files?.map((one) => one.id)], ["lee@acme.example", ["local-a"]]);
  assert.deepEqual([composio.of("GMAIL_DELETE_DRAFT"), out()], [[], []]);
});

for (const field of ["to", "cc", "bcc"] as const) test(`a reopened Home PDF still requires review before changing ${field}`, async (t) => {
  const { say, compose, mine, out, composio } = await both(t);
  const first = await say({ type: "mail.draft.save", compose: compose(OLD), base: 0 });
  const { draft } = first;
  const files = [{ name: "A.pdf", mime: "application/pdf", size: 10, key: "local-a" }];
  const a = await say({ type: "mail.draft.save", compose: compose(OLD, { draft, files, opened: first.revision }), base: first.version });
  const read = async () => (await say({ type: "mail.thread", account: work, thread: "a" })).thread;
  const before = await read();
  const pdf = before.messages.find((one: any) => one.id === a.revision);
  const save = (shown?: string[]) => say({ type: "mail.draft.save", base: before.saved, opened: pdf.id,
    compose: compose(OLD, { draft, opened: pdf.id, draft_files: true, draft_evidence: pdf.files, [field]: ["lee@acme.example"], shown }) });
  mine.add({ id: "a2", thread: "a", from: "dana@acme.example", subject: "Contract", text: "Wait", at: Date.now(), labels: ["INBOX"] });
  for (const shown of [before.seen, undefined, []]) assert.equal((await save(shown)).error, CHECK_REPLY);
  assert.deepEqual([composio.of("GMAIL_UPDATE_DRAFT").length, mine.drafts.get(draft)], [1, a.revision]);
  const saved = await save((await read()).seen);
  assert.equal(saved.draft, draft);
  assert.deepEqual([mine.get(saved.revision)?.[field], mine.get(saved.revision)?.files?.map((one) => one.id)], ["lee@acme.example", ["local-a"]]);
  assert.deepEqual([composio.of("GMAIL_DELETE_DRAFT"), out()], [[], []]);
});

for (const primary of [true, false]) for (const change of ["same", "first", "keep", "last"]) test(`Home autosave without shown: ${change}, primary ${primary}`, async (t) => {
  const { say, compose, mine, composio, out } = await both(t);
  if (!primary) mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body: OLD });
  const tracked = await say({ type: "mail.draft.save", compose: compose(primary ? OLD : "Other reply"), base: 0 });
  const [draft] = mine.drafts.keys();
  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  const opened = thread.messages.find((one: any) => one.draft === draft).id;
  const file = { key: "local-a", name: "A.pdf", mime: "application/pdf", size: 10 };
  const original = change === "keep" || change === "last", key = "compose-edit";
  const saved = await say({ type: "mail.draft.save", compose: compose(OLD, { key, draft, opened, ...(original && { files: [file] }) }), base: primary ? tracked.version : undefined });
  assert.equal(saved.revision, mine.drafts.get(draft));
  const read = (await say({ type: "mail.thread", account: work, thread: "a" })).thread;
  const copy = read.messages.find((one: any) => one.draft === draft);
  assert.deepEqual([copy.plain_key, copy.upload_key], original ? [undefined, key] : [key, undefined]);
  const remove = change === "last", attach = change === "keep" || change === "first";
  const edit = (cc?: string[]) => say({ type: "mail.draft.save", compose: compose(NEW, { key, ...(primary && { base: saved.version }), ...(cc && { cc }),
    ...(!remove && { draft, opened: saved.revision }), ...(attach && { files: [file] }) }),
    ...(primary && !remove && { base: saved.version }), ...((primary || remove) && { opened: saved.revision }) });
  if (original) {
    assert.equal((await edit(["lee@acme.example"])).error, CHECK_REPLY);
    assert.equal(mine.drafts.get(draft), saved.revision);
  }
  const result = await edit();
  assert.ok(result.revision && result.revision !== saved.revision);
  assert.equal(result.draft !== draft, remove);
  assert.deepEqual(mine.get(result.revision)?.files?.map((one) => one.id) ?? [], attach ? [file.key] : []);
  if (!primary) assert.equal(mine.drafts.get(tracked.draft), tracked.revision);
  assert.deepEqual([composio.of("GMAIL_DELETE_DRAFT"), out()], [[], []]);
});

for (const mode of ["same", "phone", "after", "cold", "files", "mixed", "held", "undone"]) test(`standalone first upload uses the plain revision it resumed: ${mode}`, async (t) => {
  const { say, compose, mine, restart, out, composio } = await both(t);
  const files = [{ name: "A.pdf", mime: "application/pdf", size: 10, key: "local-a" }];
  const draft = "r-solo";
  const opened = mine.add({ from: mine.address, text: OLD, labels: ["DRAFT"] }).id;
  mine.drafts.set(draft, opened);
  const mail = compose(NEW, { thread: undefined, draft, opened });
  const saved = await say({ type: "mail.draft.save", compose: { ...mail, ...(mode === "files" && { files }) } });
  assert.ok(saved.revision && saved.draft === draft);
  const thread = mine.get(saved.revision)!.thread;
  const phone = () => mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, body: NEW, thread_id: thread });
  if (mode === "phone") phone();
  if (mode === "cold") restart();
  if (mode === "mixed") mine.add({ thread, from: "lee@example.com" });
  if (mode === "held" || mode === "undone") {
    const held = await say({ type: "mail.send", compose: { ...mail, opened: saved.revision }, hold: 10_000 });
    assert.equal(held.items[0].state, "held");
    if (mode === "undone") assert.deepEqual((await say({ type: "mail.unsend", key: mail.key })).items, []);
  }
  const read = await say({ type: "mail.thread", account: work, thread });
  const message = read.thread.messages.find((one: any) => one.draft === draft);
  assert.deepEqual([message.standalone_key, message.upload_key, message.plain_key],
    [mode === "same" || mode === "after" ? mail.key : undefined, undefined, undefined]);
  if (mode === "after") phone();
  if (mode === "same" || mode === "after") {
    const result = await say({ type: "mail.draft.save", compose: { ...mail, opened: saved.revision, files } });
    assert.equal(result.type, mode === "same" ? "mail.draft" : "error");
    assert.equal(composio.of("GMAIL_UPDATE_DRAFT").length, mode === "same" ? 2 : 1);
    if (mode === "same") assert.deepEqual([result.draft, mine.get(result.revision)?.files?.[0].id], [draft, "local-a"]);
  }
  assert.deepEqual([composio.of("GMAIL_CREATE_EMAIL_DRAFT"), composio.of("GMAIL_DELETE_DRAFT"), out()], [[], [], []]);
});

for (const change of ["same", "phone", "cold"]) test(`reopening a plain reply identifies only its acknowledged copy: ${change}`, async (t) => {
  const { say, compose, mine, restart, out, composio } = await both(t);
  const saved = await say({ type: "mail.draft.save", compose: compose(OLD), base: 0 });
  if (change === "phone") mine.run("GMAIL_UPDATE_DRAFT", { thread_id: "a", draft_id: saved.draft, body: OLD });
  if (change === "cold") restart();
  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  const message = thread.messages.find((one: any) => one.draft === saved.draft);
  assert.equal(message.id === saved.revision, change !== "phone");
  assert.equal(message.plain_key, change === "same" ? "compose-1" : undefined);
  assert.equal(message.upload_key, undefined);
  assert.deepEqual([composio.of("GMAIL_DELETE_DRAFT"), out()], [[], []]);
});

for (const change of ["same", "phone", "cold"]) test(`reopening an upload identifies only its acknowledged copy: ${change}`, async (t) => {
  const { say, mine, draft, saved, key, restart, out, composio } = await uploadedReply(t, true);
  if (change === "phone") mine.run("GMAIL_UPDATE_DRAFT", { thread_id: "a", draft_id: draft, body: OLD });
  if (change === "cold") restart();
  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  const message = thread.messages.find((one: any) => one.draft === draft);
  assert.equal(message.id === saved.revision, change !== "phone");
  assert.equal(message.plain_key, undefined);
  assert.equal(message.upload_key, change === "same" ? key : undefined);
  assert.deepEqual([composio.of("GMAIL_DELETE_DRAFT"), out()], [[], []]);
});

for (const action of ["add", "replace", "remove", "id only"]) test(`a Home upload edited before detail can be saved and reviewed: ${action}`, async (t) => {
  const { mine, say, compose, composio, inside, out } = await both(t);
  const first = await say({ type: "mail.draft.save", compose: compose(OLD), base: 0 });
  const { draft } = first;
  const file = { name: "A.pdf", mime: "application/pdf", size: 10, key: "local-a" };
  const a = await say({ type: "mail.draft.save", compose: compose(OLD, { draft, opened: first.revision, files: [file] }), base: first.version, opened: first.revision });
  assert.ok(a.revision && a.version && a.draft === draft);
  const removing = action === "remove" || action === "id only";
  const files = action === "add" ? [file] : [];
  if (!removing) {
    const more = { name: "B.pdf", mime: file.mime, size: file.size };
    const issued = await say({ type: "mail.upload", account: work, ...more, md5: "0".repeat(32), source: { thread: "a", draft, opened: a.revision } });
    assert.equal(issued.type, "mail.upload");
    files.push({ ...more, key: issued.key });
  }
  if (action === "id only") {
    const run = mine.run.bind(mine);
    mine.run = (tool, args) => {
      const result = run(tool, args) as any;
      return tool === "GMAIL_CREATE_EMAIL_DRAFT" ? { id: result.id } : result;
    };
  }
  const save = () => say({ type: "mail.draft.save", compose: compose(OLD, removing ? {} : { draft, opened: a.revision, files }), opened: a.revision, base: removing ? undefined : a.version });
  const changed = await save();
  assert.deepEqual([composio.of("GMAIL_DELETE_DRAFT"), out()], [[], []]);
  if (action === "id only") {
    assert.equal(changed.type, "error");
    assert.equal(changed.error, CHECK_REPLACEMENT);
    assert.equal((await save()).type, "error");
    assert.deepEqual([mine.drafts.get(draft), composio.of("GMAIL_CREATE_EMAIL_DRAFT").length, composio.of("GMAIL_DELETE_DRAFT"), out()], [a.revision, 2, [], []]);
    return;
  }
  assert.ok(changed.version && changed.revision && changed.revision !== a.revision);
  assert.equal(changed.draft !== draft, removing);
  if (removing) assert.equal((await say({ type: "mail.draft.discard", account: work, draft, opened: a.revision })).type, "ok");
  const edited = await say({ type: "mail.draft.save", compose: compose(NEW, { draft: changed.draft, opened: changed.revision, ...(files.length && { files }) }), opened: changed.revision, base: changed.version });
  assert.ok(edited.revision && edited.revision !== changed.revision && edited.draft === changed.draft);
  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  assert.equal(thread.messages.find((one: any) => one.draft === edited.draft)?.id, edited.revision);
  assert.deepEqual(out(), []);
  await say({ type: "mail.send", compose: compose(NEW, { draft: edited.draft, opened: edited.revision, base: edited.version, files, shown: thread.seen }), hold: 10_000 });
  inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", Date.now());
  await inside.mailDesk.desk.outbox.run();
  const sent = mine.messages.filter((one) => one.labels.includes("SENT"));
  assert.deepEqual([out(), sent[0]?.files?.map((one) => one.id) ?? [], [...mine.drafts]], [[NEW], files.map((one) => one.key), []]);
});

for (const refused of [true, false]) for (const field of ["to", "bcc"]) test(`a reply begun without detail accepts an acknowledged ${field} edit, refused ${refused}`, async (t) => {
  const { mine, item, say, compose, composio, replies, out } = await both(t);
  const { draft, version, revision } = await say({ type: "mail.draft.save", compose: compose(NEW), base: 0 });
  if (refused) {
    composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? { status: 400 } : undefined;
    const answer = await say(fromHome(item, NEW, { over: version }));
    assert.ok(answer.error || answer.failed?.[0].error);
    composio.fault = undefined;
  }
  const edit = compose(NEW, { draft, opened: revision, [field]: ["lee@acme.example"] });
  const saved = await say({ type: "mail.draft.save", compose: edit, base: version, opened: revision });
  assert.deepEqual([saved.type, saved.draft, mine.get(saved.revision)?.[field as "to" | "bcc"], replies(), out()], ["mail.draft", draft, "lee@acme.example", refused ? [NEW] : [], []]);
  assert.notEqual(saved.revision, revision);
  assert.deepEqual([composio.of("GMAIL_UPDATE_DRAFT").length, composio.of("GMAIL_DELETE_DRAFT").length], [1, 0]);
});

for (const enabled of [true, false]) for (const timing of ["later", "rounded answer", "rounded question", "same second", "overlap", "before"]) test(`Home checks its original answer after restart with no refresh: Mail ${enabled}, ${timing}`, async (t) => {
  const start = Math.floor(Date.now() / 1000) * 1000;
  let now = start + (timing === "overlap" ? 5 : 0);
  t.mock.method(Date, "now", () => now);
  const { mine, item, say, composio, restart, replies, out, said } = await both(t, enabled);
  const press = () => say(fromHome(item, NEW));
  const answered = timing === "before";
  composio.fault = unclear(answered ? "lost" : { status: 503 });
  assert.equal((await press()).failed?.[0].maybe_sent, true);
  assert.deepEqual(out(), answered ? [NEW] : []);
  composio.fault = undefined;
  const next = start + (["same second", "overlap"].includes(timing) ? 0 : 1000);
  now += 5000;
  mine.add({ id: "a2", thread: "a", from: "dana@acme.example", text: "Tomorrow too?", at: next + (["same second", "overlap", "rounded question"].includes(timing) ? 0 : 19) });
  if (!answered) mine.add({ id: "s2", thread: "a", from: mine.address, to: "dana@acme.example", labels: ["SENT"], text: NEW, at: next + (timing === "rounded answer" ? 0 : 32) });
  const run = mine.run.bind(mine);
  mine.run = (tool, args) => {
    const data = run(tool, args) as { messages?: { labelIds: string[]; messageText?: string; payload?: unknown }[] };
    if (tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID") for (const one of data.messages ?? []) if (one.labelIds.includes("SENT")) {
      delete one.messageText;
      delete one.payload;
    }
    return data;
  };
  restart();
  const result = await press();
  assert.ok(composio.of("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID").some(({ args }) => args.message_id === mine.messages.find((one) => one.labels.includes("SENT"))!.id));
  assert.deepEqual([result.sent, result.failed?.[0].maybe_sent], answered ? [[item], undefined] : [[], true]);
  if (!answered) {
    restart();
    assert.equal((await press()).failed?.[0].maybe_sent, true);
    assert.deepEqual(said("mail.replied"), []);
  }
  assert.deepEqual([out(), replies(), composio.of("GMAIL_DELETE_DRAFT")], [[NEW], [NEW], []]);
});

for (const source of ["Home", "Home after restart", "Mail"]) for (const changed of [true, false]) test(`a recovered ${source} delivery only retires the original revision: changed ${changed}`, async (t) => {
  const { mine, item, say, compose, composio, restart, replies, out, inside } = await both(t);
  const { draft, version, revision } = await say({ type: "mail.draft.save", compose: compose(NEW), base: 0 });
  const press = async (current: typeof inside) => {
    if (source !== "Mail") {
      const answer = await say(fromHome(item, NEW, { over: version }));
      return answer.failed?.[0].maybe_sent ? "unsure" : answer.sent?.includes(item) ? "sent" : "failed";
    }
    const mail = compose(NEW, { draft, opened: revision, base: version, shown: ["a1"] });
    await say({ type: "mail.send", compose: mail, hold: 10_000 });
    inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", Date.now());
    const box = current.mailDesk.desk.outbox;
    box.recheckMs = 1;
    await box.run();
    return box.item(mail.key).state;
  };
  composio.fault = unclear("lost");
  assert.equal(await press(inside), "unsure");
  composio.fault = undefined;
  if (changed) mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, thread_id: "a", recipient_email: "dana@acme.example", body: NEW, attachment: { s3key: "new", name: "annex.pdf", mimetype: "application/pdf" } });
  const current = mine.drafts.get(draft)!;
  assert.equal(current !== revision, changed);
  assert.equal(await press(source === "Home" ? inside : restart()), "sent");
  restart();
  await say({ type: "mail.thread", account: work, thread: "a" });
  const keep = changed || source === "Home after restart";
  assert.deepEqual([out(), replies(), [...mine.drafts], composio.of("GMAIL_DELETE_DRAFT").length], [[NEW], [NEW], keep ? [[draft, current]] : [], Number(!keep)]);
  if (changed) assert.deepEqual(mine.get(current)?.files?.map(({ id }) => id), ["new"]);
});


for (const view of ["quoted MIME", "newline", "truncated", "different", "missing to", "missing MIME", "unrelated", "unrelated omitted", "unrelated person", "missing bounded proof"]) test(`Home checks full Sent evidence behind a ${view} summary`, async (t) => {
  const { mine, item, say, composio, restart, replies } = await both(t);
  const press = (key: string, text = NEW) => say(fromHome(item, text, { key }));
  const unrelated = view.startsWith("unrelated");
  composio.fault = unclear(unrelated ? { status: 503 } : "lost");
  assert.equal((await press("compose-1")).failed?.[0].maybe_sent, true);
  if (view === "quoted MIME") mine.messages.find((one) => one.labels.includes("SENT"))!.bytes = new TextEncoder().encode(NEW + "\n\nOn Dec 27, Dana wrote:\n> …");
  if (unrelated) mine.add({ thread: "a", from: mine.address, to: "sam@acme.example", text: view === "unrelated person" ? NEW : "A separate errand", labels: ["SENT"], at: Date.now() });
  if (view === "missing bounded proof") for (let i = 0; i < 20; i++) {
    mine.add({ thread: "a", from: mine.address, to: "dana@acme.example", text: "Different", labels: ["SENT"], at: Date.now() });
  }
  restart();
  composio.fault = undefined;
  const run = mine.run.bind(mine);
  mine.run = (tool, args) => {
    const data = run(tool, args) as any;
    if (tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID") for (const one of data.messages) if (one.labelIds.includes("SENT")) {
      if (view === "newline") one.messageText += "\r\n";
      if (view === "truncated") one.messageText = NEW.slice(0, 5);
      if (view === "different") one.messageText = "An abbreviated summary";
      if (view === "unrelated omitted") delete one.messageText;
      if (view === "unrelated") one.messageText = NEW;
    }
    if (tool === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" && data.labelIds.includes("SENT")) {
      if (view === "missing to") {
        delete data.to;
        data.payload.headers = data.payload.headers.filter((one: any) => one.name !== "To");
      }
      if (view === "missing MIME") delete data.payload.parts[0].parts[0].body.data;
    }
    return data;
  };
  const response = unrelated ? await press("compose-later", "Later") : await press("compose-2");
  const held = view.startsWith("missing");
  assert.deepEqual([response.sent, response.failed?.[0].maybe_sent, replies()], [held ? [] : [item], held ? true : undefined, unrelated ? [NEW, "Later"] : [NEW]]);
  if (held) assert.equal((await press("compose-later", "Later")).failed?.[0].maybe_sent, true);
});

for (const second of ["lost", "refused"]) test(`replaying the first Home approval cannot claim a different one: ${second}`, async (t) => {
  const { mine, item, say, composio, restart, inside, replies, out } = await both(t);
  const press = (key: string) => say(fromHome(item, NEW, { key }));
  const run = mine.run.bind(mine);
  let hidden = true;
  mine.run = (tool, args) => {
    const data = run(tool, args) as any;
    if (hidden && tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID") data.messages = data.messages.filter((one: any) => !one.labelIds.includes("SENT"));
    return data;
  };
  composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? second === "lost" ? { status: 503 } : "lost" : undefined;
  assert.equal((await press("compose-1")).failed?.[0].maybe_sent, true);
  composio.fault = unclear(second === "lost" ? "lost" : { status: 400 });
  const next = await press("compose-2");
  assert.equal(replies().length, 2);
  assert.equal(next.failed?.[0].maybe_sent, second === "lost" ? true : undefined);
  assert.deepEqual(out(), [NEW]);
  composio.fault = undefined;
  const counts = inside.feed.sql.exec("SELECT unsure FROM mail_from_home ORDER BY at").toArray().map((row: any) => row.unsure);
  restart();
  hidden = false;
  const replay = await press("compose-1");
  assert.deepEqual([replay.sent, replay.failed?.[0].maybe_sent, replies().length], second === "lost" ? [[], true, 2] : [[item], undefined, 2], JSON.stringify({ counts, replay: [replay.type, replay.sent, replay.failed] }));
});

for (const stage of ["check", "retry"]) for (const when of ["both rounded", "question rounded", "answer rounded", "later", "before", "same second"]) test(`Mail will not attribute Q2 to Q1 on ${stage}: ${when}`, async (t) => {
  const start = Math.floor(Date.now() / 1000) * 1000;
  let now = start;
  t.mock.method(Date, "now", () => now);
  const { mine, say, compose, composio, inside, restart, out, replies } = await both(t);
  const ack = await say({ type: "mail.draft.save", compose: compose("Yes"), base: 0 });
  const { draft, revision, version } = ack;
  assert.ok(draft && revision && version);
  const mail = compose("Yes", { draft, opened: revision, base: version, shown: ["a1"] });
  const answer = () => {
    const next = start + (when === "same second" ? 0 : 1000);
    now += 5000;
    mine.add({ id: "a2", thread: "a", from: "dana@acme.example", text: "Tomorrow too?", at: next + (["answer rounded", "later", "before"].includes(when) ? 19 : 0) });
    mine.add({ id: "receipt", thread: "a", from: mine.address, to: "dana@acme.example", labels: ["SENT"], text: "Yes", at: next + (when === "before" ? 5 : ["answer rounded", "both rounded"].includes(when) ? 0 : 32) });
  };
  const send = async (current: typeof inside, copy: unknown) => {
    const box = current.mailDesk.desk.outbox;
    box.recheckMs = 1;
    await say({ type: "mail.send", compose: copy, hold: 0 });
    await box.run();
    await until(() => ["sent", "unsure", "failed"].includes(box.item(mail.key).state));
    return box.item(mail.key);
  };
  composio.fault = (tool) => {
    if (tool !== "GMAIL_REPLY_TO_THREAD") return;
    if (stage === "check") answer();
    return { status: 503 };
  };
  let result = await send(inside, mail);
  composio.fault = undefined;
  if (stage === "retry") {
    assert.equal(result.state, "unsure");
    answer();
    const current = restart(true);
    const { item } = await say({ type: "mail.outbox.item", key: mail.key });
    result = await send(current, item.compose);
  }
  const before = when === "before";
  assert.deepEqual([result.state, mine.drafts.get(draft), composio.of("GMAIL_DELETE_DRAFT").length, out(), replies()], [before ? "sent" : "unsure", before ? undefined : revision, Number(before), ["Yes"], ["Yes"]]);
  if (!before) {
    assert.deepEqual(result.compose.shown, ["a1"]);
    const again = restart(true);
    const { item } = await say({ type: "mail.outbox.item", key: mail.key });
    assert.deepEqual(item.compose, result.compose);
    assert.equal((await send(again, item.compose)).state, "unsure");
    assert.deepEqual([mine.drafts.get(draft), composio.of("GMAIL_DELETE_DRAFT"), replies()], [revision, [], ["Yes"]]);
  }
});


for (const enabled of [false, true]) for (const mode of ["seconds", "summary", "detail", "tie", "rounded question", "earlier summary", "earlier detail", "precise", "later second"]) test(`a Home receipt across a new Mail question: ${mode}, Mail ${enabled}`, async (t) => {
  let now = Math.floor(Date.now() / 1000) * 1000;
  t.mock.method(Date, "now", () => now);
  const { mine, inside, item, say, compose, composio, restart, replies, out } = await both(t, enabled);
  const run = mine.run.bind(mine);
  let hidden = true;
  mine.run = (tool, args) => {
    const data = run(tool, args) as { messages?: { labelIds: string[] }[]; labelIds?: string[] };
    if (hidden && data.messages) data.messages = data.messages.filter((one) => !one.labelIds.includes("SENT"));
    if (!hidden) for (const one of data.messages ?? [data]) {
      if (!one.labelIds?.includes("SENT")) continue;
      const earlier = mode === "precise" || mode === "rounded question" || mode === (data.messages ? "earlier summary" : "earlier detail");
      const later = mode === (data.messages ? "detail" : "summary");
      Object.assign(one, { messageTimestamp: earlier || later ? new Date(start + (earlier ? 5 : 32)).toISOString() : start / 1000 });
    }
    return data;
  };
  const start = now;
  composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? "lost" : undefined;
  assert.equal((await say(fromHome(item, "Yes", { key: "compose-home" }))).failed[0].maybe_sent, true);
  composio.fault = undefined;
  mine.add({ id: "a2", thread: "a", from: "dana@acme.example", text: "And tomorrow?", at: start + (mode === "later second" ? 1019 : mode === "tie" || mode === "rounded question" ? 0 : 19) });
  now += 5 * 60_000;
  hidden = false;
  const key = "compose-fresh", mail = compose("Yes", { key, shown: ["a1", "a2"] });
  const send = async () => {
    const current = restart(true);
    await say({ type: "mail.send", compose: mail, hold: 10_000 });
    inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", now);
    const box = current.mailDesk.desk.outbox;
    await box.run();
    return box.item(key);
  };
  const answer = await send();
  if (mode === "precise" || mode === "later second") return assert.deepEqual([answer.state, out(), replies()], ["sent", ["Yes", "Yes"], ["Yes", "Yes"]]);
  assert.deepEqual([answer.state, answer.compose?.shown, (await send()).state, out(), replies()], ["unsure", ["a1", "a2"], "unsure", ["Yes"], ["Yes"]]);
});

for (const enabled of [false, true]) for (const view of ["hidden", "visible", "delay", "newline", "aliases", "dismiss", "new question"]) test(`Mail checks an earlier Home press without making another: Mail ${enabled}, ${view}`, async (t) => {
  const { mine, inside, item, say, compose, composio, restart, out, replies } = await both(t, enabled);
  const aliases = view === "aliases" || view === "dismiss";
  const key = view === "new question" ? "compose-fresh" : aliases ? "compose-first" : "compose-home";
  const words = view === "newline" ? NEW + "\n" : NEW;
  const press = () => say(fromHome(item, words, { key: "compose-home" }));
  const run = mine.run.bind(mine);
  let hidden = true;
  mine.run = (tool, args) => {
    const data = run(tool, args) as { messages?: { labelIds: string[] }[] };
    if (hidden && data.messages) data.messages = data.messages.filter((one) => !one.labelIds.includes("SENT"));
    return data;
  };
  composio.fault = unclear("lost");
  assert.equal((await press()).failed?.[0].maybe_sent, true);
  assert.deepEqual(out(), [NEW]);
  let current = restart(true);
  composio.fault = undefined;
  const newer = view === "new question";
  if (newer) {
    await new Promise((done) => setTimeout(done, 15));
    mine.add({ id: "a2", thread: "a", from: "dana@acme.example", text: "And the kitchen?", at: Date.now() });
  }
  hidden = view !== "visible";
  const send = async (attempt = key) => {
    const mail = compose(words, { key: attempt, shown: newer ? ["a1", "a2"] : ["a1"] });
    await say({ type: "mail.send", compose: mail, hold: 10_000 });
    const box = current.mailDesk.desk.outbox;
    inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", Date.now());
    await box.run();
    return box.item(attempt).state;
  };
  assert.deepEqual([await send(), out(), replies().length], newer ? ["sent", [NEW, NEW], 2] : [hidden ? "unsure" : "sent", [NEW], 1]);
  if (newer) return;
  if (aliases) {
    assert.deepEqual([await send("compose-second"), out(), replies().length], ["unsure", [NEW], 1]);
    if (view === "dismiss") await say({ type: "mail.outbox.clear", key });
    current = restart(true);
  }
  hidden = false;
  if (view === "delay" || view === "newline" || view === "aliases") assert.equal(await send(), "sent");
  if (aliases) assert.equal(await send("compose-second"), "sent");
  restart(true);
  const replay = await press();
  assert.deepEqual([replay.sent, replay.failed?.[0].maybe_sent, out(), replies().length], [[item], undefined, [NEW], 1]);
});

for (const enabled of [false, true]) for (const opened of [true, false]) for (const order of ["old", "new", "dismiss"]) test(`a no-write check cannot claim a later answer: Mail ${enabled}, ${order} first, opened ${opened}`, async (t) => {
  let now = Math.floor(Date.now() / 1000) * 1000;
  t.mock.method(Date, "now", () => now);
  const { mine, inside, item, say, compose, composio, restart, replies, out, open, settle } = await both(t, enabled);
  if (opened) assert.equal((await open()).id, item);
  composio.fault = unclear({ status: 503 });
  assert.equal((await say(fromHome(item, "Yes", { key: "compose-home" }))).failed[0].maybe_sent, true);
  composio.fault = undefined;
  let current = enabled ? inside : restart(true);
  const send = async (key: string, shown: string[]) => {
    await say({ type: "mail.send", compose: compose("Yes", { key, shown }), hold: 10_000 });
    const box = current.mailDesk.desk.outbox;
    box.recheckMs = 1;
    inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", now);
    await box.run();
    return box.item(key).state;
  };
  const old = () => send("compose-check", ["a1"]);
  const fresh = () => send("compose-later", ["a1", "a2"]);
  assert.deepEqual([await old(), replies(), out()], ["unsure", ["Yes"], []]);
  now += 5 * 60_000;
  mine.add({ id: "a2", thread: "a", from: "dana@acme.example", text: "And the kitchen?", at: now });
  now += 1000;
  composio.fault = unclear("lost");
  assert.deepEqual([await fresh(), replies(), out()], ["unsure", ["Yes", "Yes"], ["Yes"]]);
  composio.fault = undefined;
  mine.messages.find((one) => one.labels.includes("SENT"))!.at = now + 1000;
  now += 2000;
  current = restart(true);
  if (order !== "old") assert.equal(await fresh(), "sent");
  if (order === "dismiss") await say({ type: "mail.outbox.clear", key: "compose-later" });
  assert.equal(await old(), "unsure");
  if (order === "old") assert.equal(await fresh(), "sent");
  assert.deepEqual([replies(), out(), composio.of("GMAIL_DELETE_DRAFT")], [["Yes", "Yes"], ["Yes"], []]);
  await settle();
  const available = !!current.answerable(item);
  if (opened) assert.ok(available);
  const replay = await say(fromHome(item, "Yes", { key: "compose-home" }));
  if (available) assert.deepEqual([replay.sent, replay.failed[0].maybe_sent], [[], true]);
  else assert.deepEqual([replay.type, replay.error, replay.sent], ["error", "That item can't be answered here.", undefined]);
  assert.deepEqual([current.feed.unsent(item)?.text, replies(), out(), composio.of("GMAIL_DELETE_DRAFT")], ["Yes", ["Yes", "Yes"], ["Yes"], []]);
});

for (const enabled of [false, true]) for (const lookup of ["visible", "restart", "two", "untouched"]) test(`same answer to a later question after a Mail-only check of Home: Mail ${enabled}, ${lookup}`, async (t) => {
  let now = Math.floor(Date.now() / 1000) * 1000;
  t.mock.method(Date, "now", () => now);
  const { mine, inside, item, say, compose, composio, restart, replies } = await both(t, enabled);
  let hidden = true;
  const run = mine.run.bind(mine);
  mine.run = (tool, args) => {
    const data = run(tool, args) as { id: string; messages?: { labelIds: string[] }[] };
    if (tool === "GMAIL_REPLY_TO_THREAD" && replies().length === 2) {
      now += 1000;
      const second = mine.get(data.id)!;
      second.at = now;
      hidden = lookup === "restart" || lookup === "untouched";
      if (lookup === "two") mine.add({ ...second, id: "another" });
    }
    if (hidden && data.messages) data.messages = data.messages.filter((one) => !one.labelIds.includes("SENT"));
    return data;
  };
  composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? "lost" : undefined;
  assert.equal((await say(fromHome(item, "Yes", { key: "compose-home" }))).failed[0].maybe_sent, true);
  let current = enabled ? inside : restart(true);
  const send = async (key: string, shown: string[]) => {
    await say({ type: "mail.send", compose: compose("Yes", { key, shown }), hold: 10_000 });
    const box = current.mailDesk.desk.outbox;
    box.recheckMs = 1;
    inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", now);
    await box.run();
    return box.item(key).state;
  };
  assert.deepEqual([await send("compose-check", ["a1"]), replies()], ["unsure", ["Yes"]]);
  if (lookup === "untouched") assert.deepEqual([await send("compose-third", ["a1"]), replies()], ["unsure", ["Yes"]]);
  hidden = false;
  assert.deepEqual([await send("compose-check", ["a1"]), replies()], ["sent", ["Yes"]]);
  now += 5 * 60_000;
  mine.add({ id: "a2", thread: "a", from: "Dana Wu <dana@acme.example>", subject: "Contract", text: "And the kitchen?", at: now });
  now += 1000;
  const answer = () => send("compose-later", ["a1", "a2"]);
  assert.deepEqual([await answer(), replies()], [lookup === "visible" ? "sent" : "unsure", ["Yes", "Yes"]]);
  hidden = false;
  current = restart(true);
  assert.deepEqual([await answer(), replies(), composio.of("GMAIL_DELETE_DRAFT")], [lookup === "two" ? "unsure" : "sent", ["Yes", "Yes"], []]);
  if (lookup === "untouched") {
    assert.ok(current.answerable(item), "the original question must still be available at the press");
    const replay = await say(fromHome(item, "Yes", { key: "compose-home" }));
    assert.equal(replay.type, "feed", replay.error);
    assert.deepEqual([replay.sent, await send("compose-third", ["a1"]), replies()], [[item], "sent", ["Yes", "Yes"]]);
  }
});

test("HTML alone cannot settle a lost Home reply", async (t) => {
  const { mine, item, say, composio, restart, replies } = await both(t);
  const press = () => say(fromHome(item, NEW, { key: "compose-home" }));
  composio.fault = unclear({ status: 503 });
  assert.equal((await press()).failed[0].maybe_sent, true);
  mine.add({ thread: "a", from: mine.address, to: "dana@acme.example", labels: ["SENT"], text: "Other", html: `<p>${NEW}</p>`, at: Date.now() });
  restart();
  composio.fault = undefined;
  const result = await press();
  assert.deepEqual([result.sent, result.failed?.[0].maybe_sent, replies()], [[], true, [NEW]]);
});

for (const html of ["<p>Other</p>", "<p>Other, rendered differently</p>"]) test(`an unrelated multipart Sent message is not a receipt: ${html}`, async (t) => {
  const { mine, item, say, composio, restart, replies } = await both(t);
  composio.fault = unclear({ status: 503 });
  assert.equal((await say(fromHome(item, NEW, { key: "compose-first" }))).failed[0].maybe_sent, true);
  mine.add({ thread: "a", from: mine.address, to: "sam@acme.example", labels: ["SENT"], text: "Other", html, at: Date.now() });
  restart();
  composio.fault = undefined;
  const later = await say(fromHome(item, "Later", { key: "compose-later" }));
  assert.deepEqual([later.sent, replies()], [[item], [NEW, "Later"]]);
});

for (const lookup of ["hidden", "seconds", "offline", "both", "threadless", "later", "two", "incomplete", "unreadable", "failed"]) test(`dismissing an uncertain Mail copy keeps Home's attempt unresolved: ${lookup}`, async (t) => {
  let now = Math.floor(Date.now() / 1000) * 1000;
  t.mock.method(Date, "now", () => now);
  const two = ["two", "incomplete", "unreadable", "failed"].includes(lookup);
  const accepted = lookup === "threadless" || two;
  const { mine, inside, item, say, compose, composio, restart } = await both(t, lookup === "both" || two);
  const home = () => say(fromHome(item, "Noon?", { key: "compose-home" }));
  let hidden = lookup !== "threadless";
  const run = mine.run.bind(mine);
  mine.run = (tool, args) => {
    const data = run(tool, args) as any;
    if (tool === "GMAIL_SEND_EMAIL") mine.get(data.id)!.thread = data.threadId = "a";
    if (accepted && tool === "GMAIL_SEND_EMAIL") return { id: data.id, labelIds: ["SENT"] };
    if (tool.startsWith("GMAIL_FETCH_")) {
      if (hidden && data.messages) data.messages = data.messages.filter((one: any) => !one.labelIds.includes("SENT"));
      if (!hidden && lookup === "incomplete" && data.messages) data.nextPageToken = "missing";
      if (!hidden && lookup === "unreadable") for (const one of data.messages ?? [data]) {
        if (one.messageId === mine.messages.find((message) => message.labels.includes("SENT"))?.id) {
          delete one.payload;
          delete one.messageText;
        }
      }
      if (lookup === "seconds") for (const one of data.messages ?? [data]) if (one.labelIds?.includes("SENT")) one.messageTimestamp = Math.floor(Date.parse(one.messageTimestamp) / 1000);
    }
    return data;
  };
  composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? two ? "lost" : { status: 503 } : undefined;
  assert.equal((await home()).failed[0].maybe_sent, true);
  const current = restart(true);
  now += 500;
  composio.fault = (tool) => tool === "GMAIL_SEND_EMAIL" && !accepted ? "lost" : lookup === "offline" && tool.startsWith("GMAIL_FETCH_") ? { status: 503 } : undefined;
  const mail = compose("Noon?", { key: "compose-mail", thread: undefined });
  const send = async (host: any, key: string, thread?: string) => {
    await say({ type: "mail.send", compose: { ...mail, key, thread }, hold: 10_000 });
    const box = host.mailDesk.desk.outbox;
    box.recheckMs = 1;
    inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", Date.now());
    await box.run();
    return box.item(key).state;
  };
  assert.equal(await send(current, mail.key), accepted ? "sent" : "unsure");
  await say({ type: "mail.outbox.clear", key: mail.key });
  assert.deepEqual((await say({ type: "mail.outbox" })).items, []);
  const again = restart(true);
  now += 1500;
  hidden = false;
  composio.fault = undefined;
  const replay = await home();
  assert.deepEqual([replay.sent, replay.failed?.[0].maybe_sent, composio.of("GMAIL_REPLY_TO_THREAD").length, composio.of("GMAIL_SEND_EMAIL").length], [[], true, 1, 1]);
  if (lookup === "later" || two) {
    for (const [key, text] of [[undefined, "Later"], ["compose-home", "Later"], ["compose-next", "Noon?"]] as const) {
      const held = await say(fromHome(item, text, { key }));
      assert.deepEqual([held.sent, held.failed?.[0].maybe_sent, composio.of("GMAIL_REPLY_TO_THREAD").length], [[], true, 1]);
    }
    if (lookup === "failed") composio.fault = (tool) => tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" ? { status: 503 } : undefined;
    const later = await say(fromHome(item, "Later", { key: "compose-next" }));
    const seen = mine.messages.filter((one) => one.labels.includes("SENT")).map((one) => one.text);
    if (two && lookup !== "two") {
      assert.deepEqual([later.sent, later.failed?.[0].maybe_sent, composio.of("GMAIL_REPLY_TO_THREAD").length, seen], [[], true, 1, ["Noon?", "Noon?"]]);
      return;
    }
    assert.deepEqual([later.sent, composio.of("GMAIL_REPLY_TO_THREAD").length, seen], [[item], 2, two ? ["Noon?", "Noon?", "Later"] : ["Noon?", "Later"]]);
    restart(true);
    const firstAgain = await home();
    assert.deepEqual([firstAgain.sent, firstAgain.failed?.[0].maybe_sent, composio.of("GMAIL_REPLY_TO_THREAD").length], [[], true, 2]);
    return;
  }
  if (lookup === "both") {
    assert.equal(await send(again, "compose-reply", "a"), "unsure");
    assert.equal(composio.of("GMAIL_REPLY_TO_THREAD").length, 1);
  }
  assert.equal(await send(again, "compose-fresh"), "sent");
  assert.equal(composio.of("GMAIL_SEND_EMAIL").length, 2);
});

for (const homeFirst of [true, false]) for (const rival of ["confirmed", "later", "pending", "empty", "accepted"]) test(`Home and standalone Mail check the same Sent evidence across restart: Home first ${homeFirst}, ${rival}`, async (t) => {
  const first = Math.floor(Date.now() / 1000) * 1000;
  let now = first, hidden = true;
  t.mock.method(Date, "now", () => now);
  const { mine, inside, item, say, compose, composio, restart } = await both(t, !homeFirst);
  let current = inside;
  const run = mine.run.bind(mine);
  mine.run = (tool, args) => {
    const data = run(tool, args) as any;
    if ((!homeFirst || rival === "accepted") && tool === "GMAIL_SEND_EMAIL") mine.get(data.id)!.thread = data.threadId = "a";
    if (tool.startsWith("GMAIL_FETCH_")) {
      if (hidden && data.messages) data.messages = data.messages.filter((one: any) => !one.labelIds.includes("SENT"));
      for (const one of data.messages ?? [data]) if (one.labelIds?.includes("SENT")) one.messageTimestamp = Math.floor(Date.parse(one.messageTimestamp) / 1000);
    }
    return data;
  };
  const home = () => say(fromHome(item, "Noon?", { key: "compose-home" }));
  const mail = compose("Noon?", { key: "compose-mail", thread: undefined });
  let draft: string | undefined, revision: string | undefined;
  const send = async () => {
    if (!draft) ({ draft, revision } = await say({ type: "mail.draft.save", compose: mail }));
    assert.ok(draft && revision);
    const result = await say({ type: "mail.send", compose: { ...mail, draft, opened: revision }, hold: 10_000 });
    assert.equal(result.type, "mail.outbox");
    const box = current.mailDesk.desk.outbox;
    box.recheckMs = 1;
    inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", Date.now());
    await box.run();
    return box.item(mail.key).state;
  };
  const pending = rival === "pending" || rival === "empty" || rival === "accepted";
  const tool = homeFirst ? "GMAIL_REPLY_TO_THREAD" : "GMAIL_SEND_EMAIL";
  composio.fault = (name) => name === tool && pending ? "lost" : undefined;
  if (homeFirst) assert.deepEqual((await home()).sent, pending ? [] : [item]);
  else assert.equal(await send(), pending ? "unsure" : "sent");
  const a = mine.messages.find((one) => one.labels.includes("SENT"))!;
  assert.equal(a.subject, "Re: Contract");
  assert.equal(a.thread, "a");
  if (pending) a.at = first + 1000;
  current = restart(homeFirst);
  now += 500;
  if (rival === "accepted") {
    mine.messages.splice(mine.messages.indexOf(a), 1);
    composio.fault = undefined;
    if (homeFirst) assert.equal(await send(), "sent");
    else assert.deepEqual((await home()).sent, [item]);
    now += 1000;
    current = restart(!homeFirst);
    hidden = false;
    if (homeFirst) {
      const result = await home();
      assert.deepEqual([result.sent, result.failed?.[0].maybe_sent], [[], true]);
    } else assert.equal(await send(), "unsure");
    assert.deepEqual([composio.of("GMAIL_REPLY_TO_THREAD").length, composio.of("GMAIL_SEND_EMAIL").length], [1, 1]);
    return;
  }
  const other = homeFirst ? "GMAIL_SEND_EMAIL" : "GMAIL_REPLY_TO_THREAD";
  composio.fault = (name) => name !== other ? undefined : rival === "later" ? "lost" : { status: 503 };
  if (homeFirst) assert.equal(await send(), "unsure");
  else assert.equal((await home()).failed?.[0].maybe_sent, true);
  if (rival === "later") mine.messages.find((one) => one.labels.includes("SENT") && one !== a)!.at = first + 1000;
  now += 1000;
  current = restart(homeFirst);
  hidden = rival === "empty";
  composio.fault = undefined;
  if (homeFirst) {
    const state = await send();
    assert.deepEqual([state, mine.drafts.get(draft!), composio.of("GMAIL_DELETE_DRAFT").length], rival === "later" ? ["sent", undefined, 1] : ["unsure", revision, 0]);
  } else {
    const result = await home();
    assert.deepEqual([result.sent, result.failed?.[0].maybe_sent], rival === "later" ? [[item], undefined] : [[], true]);
  }
  assert.deepEqual([composio.of(tool).length, composio.of(other).length], [1, 1]);
  if (!homeFirst && rival === "confirmed") {
    mine.whole = false;
    composio.fault = (name) => name === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" ? { status: 503 } : undefined;
    const unreadable = await say(fromHome(item, "Later", { key: "compose-later" }));
    assert.deepEqual([unreadable.sent, unreadable.failed?.[0].maybe_sent, composio.of(other).length], [[], true, 1]);
    composio.fault = undefined;
    for (const [key, text] of [["compose-home", "Later"], ["compose-later", "Noon?"]]) {
      const held = await say(fromHome(item, text, { key }));
      assert.deepEqual([held.sent, held.failed?.[0].maybe_sent, composio.of(other).length], [[], true, 1]);
    }
    const later = await say(fromHome(item, "Later", { key: "compose-later" }));
    assert.deepEqual([later.sent, composio.of(other).length], [[item], 2]);
    restart(true);
    const replay = await home();
    assert.deepEqual([replay.sent, replay.failed?.[0].maybe_sent, composio.of(other).length], [[], true, 2]);
  }
});

for (const prune of [true, false]) test(`Home's reply cannot settle an independent new message after restart, pruned: ${prune}`, async (t) => {
  const { say, compose, mine, composio, sent, inside, reply, out, restart } = await both(t);
  const mail = compose(OLD, { thread: undefined });
  const { draft, revision } = await say({ type: "mail.draft.save", compose: mail });
  const press = () => say({ type: "mail.send", compose: { ...mail, draft, opened: revision }, hold: 0 });
  composio.fault = (tool) => tool === "GMAIL_SEND_EMAIL" ? { status: 503 } : undefined;
  await press();
  await until(() => sent.some((one) => one.items?.some((item: any) => item.state === "unsure")));
  composio.fault = undefined;
  await reply(OLD);
  assert.deepEqual(out(), [OLD]);
  const sql = inside.feed.sql;
  if (prune) sql.exec("UPDATE mail_from_home SET at = at - 991000");
  await say({ type: "mail.outbox" });
  assert.equal(sql.exec("SELECT id FROM mail_from_home").toArray().length, prune ? 0 : 1);
  restart();
  sent.length = 0;
  await press();
  await until(() => sent.some((one) => one.items?.some((item: any) => ["unsure", "sent", "failed"].includes(item.state))));
  assert.deepEqual([(await say({ type: "mail.outbox" })).items[0].state, composio.of("GMAIL_SEND_EMAIL").length, mine.drafts.get(draft), composio.of("GMAIL_DELETE_DRAFT").length], ["unsure", 1, revision, 0]);
});

for (const source of ["other words", "other subject", "refused"]) test(`an unrelated Home reply does not contest a real delivery: ${source}`, async (t) => {
  const { say, compose, mine, composio, sent, reply, restart, mailed } = await both(t);
  const mail = compose(OLD, { thread: undefined, ...(source === "other subject" && { subject: "Dinner" }) });
  const { draft, revision } = await say({ type: "mail.draft.save", compose: mail });
  const press = () => say({ type: "mail.send", compose: { ...mail, draft, opened: revision }, hold: 0 });
  composio.fault = (tool) => tool === "GMAIL_SEND_EMAIL" ? "lost" : tool === "GMAIL_FETCH_EMAILS" ? { status: 503 } : undefined;
  await press();
  await until(() => sent.some((one) => one.items?.some((item: any) => item.state === "unsure")));
  composio.fault = (tool) => source === "refused" && tool === "GMAIL_REPLY_TO_THREAD" ? { status: 400 } : undefined;
  await reply(source === "other words" ? NEW : OLD);
  assert.equal(composio.of("GMAIL_REPLY_TO_THREAD").length, 1);
  composio.fault = undefined;
  restart();
  await press();
  await mailed();
  assert.deepEqual([composio.of("GMAIL_SEND_EMAIL").length, mine.drafts.size], [1, 0]);
});

for (const pinned of [true, false]) test(`saving another reply needs the version he read: ${pinned}`, async (t) => {
  const { say, compose, mine, row } = await both(t);
  const args = { thread_id: "a", recipient_email: "lawyer@law.example", body: "First" };
  mine.run("GMAIL_CREATE_EMAIL_DRAFT", args);
  const [[draft, opened]] = mine.drafts;
  const { version } = await say({ type: "mail.draft.save", compose: compose(NEW), base: 0 });
  if (pinned) mine.run("GMAIL_UPDATE_DRAFT", { ...args, draft_id: draft, body: "Newer" });
  const before = mine.drafts.get(draft);
  const result = await say({ type: "mail.draft.save", compose: compose("Local", { key: "compose-2", to: [args.recipient_email], draft, ...(pinned && { opened }) }) });
  assert.deepEqual([result.type, mine.drafts.get(draft), (await row()).saved_reply.version, draftsOf(mine).sort()], ["error", before, version, [NEW, pinned ? "Newer" : "First"].sort()]);
});

test("of several drafts in a conversation Mail hears which one Home shows, and saving another leaves that one be", async (t) => {
  const { say, compose, mine, row } = await both(t);
  mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "lawyer@law.example", body: "To the lawyer" });
  const lawyer = [...mine.drafts.keys()][0];
  const { draft, version } = await say({ type: "mail.draft.save", compose: compose(NEW), base: 0 });
  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  assert.deepEqual([thread.saved, thread.saved_draft], [version, draft]);
  assert.equal((await say({ type: "mail.draft.save", compose: compose("To the lawyer again", { key: "compose-2", to: ["lawyer@law.example"], draft: lawyer, opened: mine.drafts.get(lawyer) }) })).draft, lawyer);
  assert.deepEqual([(await row()).draft, (await row()).saved_reply.version, draftsOf(mine).sort()], [NEW, version, [NEW, "To the lawyer again"].sort()]);
  assert.ok((await say({ type: "mail.draft.save", compose: compose(OLD, { key: "compose-3", draft }), base: version - 1 })).changed);
});

test("sending an old copy leaves the words he has since put in its draft in Gmail", async (t) => {
  const { say, compose, mine, settle, mailed, out, said, replies } = await both(t);
  const { draft, version } = await say({ type: "mail.draft.save", compose: compose(OLD), base: 0 });
  mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, thread_id: "a", recipient_email: "dana@acme.example", body: NEW });
  await say({ type: "mail.send", compose: compose(OLD, { draft, base: version }), hold: 0 });
  await until(() => said("mail.outbox").some((one) => one.items?.some((item: any) => item.state === "failed")));
  await settle();
  assert.deepEqual([replies(), out(), draftsOf(mine)], [[], [], [NEW]]);
  await say({ type: "mail.send", compose: compose(NEW, { key: "compose-2", draft, opened: mine.drafts.get(draft) }), hold: 0 });
  await mailed("compose-2");
  assert.deepEqual([out(), draftsOf(mine)], [[NEW], [NEW]]);
});

test("an old copy that would go with the draft's files isn't sent over newer words in it", async (t) => {
  for (const where of ["window", "gmail"]) {
    const { say, compose, mine, sent, settle, out } = await both(t);
    const { draft, version } = await say({ type: "mail.draft.save", compose: compose(OLD, { files: [{ key: "k", name: "a.pdf", mime: "application/pdf", size: 5 }] }), base: 0 });
    if (where === "window") {
      const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
      const opened = thread.messages.find((one: any) => one.draft === draft);
      const edited = await say({ type: "mail.draft.save", compose: compose(NEW, { key: "compose-2", draft, draft_files: true }), base: version, opened: opened.id });
      assert.equal(edited.draft, draft);
    } else mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, thread_id: "a", recipient_email: "dana@acme.example", body: NEW });
    await say({ type: "mail.send", compose: compose("Older still", { key: "compose-3", draft, draft_files: true, base: version }), hold: 0 });
    const failed = () => sent.flatMap((one) => one.type === "mail.outbox" ? one.items ?? [] : []).find((one: any) => one.state === "failed");
    await until(() => Boolean(failed()));
    await settle();
    assert.match(failed().error, /changed this draft somewhere else/);
    assert.deepEqual([out(), draftsOf(mine)], [[], [NEW]]);
  }
});

test("a draft of his own he discarded can't be sent from a window that was away, but what he has rewritten can", async (t) => {
  for (const thread of [undefined, "a"]) {
    const { say, compose, mine, mailed, said, out } = await both(t);
    if (thread) mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body: NEW });
    const mail = compose(NEW, { thread });
    const draft = thread ? [...mine.drafts.keys()][0] : (await say({ type: "mail.draft.save", compose: mail })).draft;
    await say({ type: "mail.draft.discard", opened: mine.drafts.get(draft), account: work, draft });
    assert.equal(said("mail.replied").at(-1).draft, draft);
    for (const type of ["mail.send", "mail.draft.save"]) assert.match((await say({ type, compose: { ...mail, draft }, hold: 0 })).error, /You discarded this draft/);
    assert.deepEqual(draftsOf(mine), []);
    await say({ type: "mail.send", compose: { ...mail, text: "Something else", draft }, hold: 0 });
    await mailed();
    assert.deepEqual(out(), ["Something else"]);
  }
});

const oldPress = (item: string, seq: number) => ({
  type: "feed.send", id: `write-home-0-ui-${Date.now().toString(36)}-${seq.toString(36)}`, replies: [{ item, text: NEW }],
});

for (const owner of [false, true]) for (const source of ["upgrade", "rollback", "candidate"]) {
  for (const delivered of [true, false]) test(`old Home: ${source} after a lost answer, delivered ${delivered}, owner ${owner}`, async (t) => {
    let now = Math.floor(Date.now() / 1000) * 1000 + 13;
    t.mock.method(Date, "now", () => now);
    const current = source === "candidate";
    const { inside, item, open, say, composio, replies, out, restart, asksAgain } = await both(t, current && owner);
    const reopen = () => restart(owner, owner ? "owner" : "off");
    const held = (answer: any) => assert.deepEqual([answer.sent, answer.failed?.[0]?.item, answer.failed?.[0]?.maybe_sent], [[], item, true]);
    const counts = (writes: number, copies: number) => {
      assert.deepEqual(replies(), Array(writes).fill(NEW));
      assert.deepEqual(out(), Array(copies).fill(NEW));
    };
    assert.equal((await open()).id, item);
    const sql = inside.feed.sql;
    if (source === "rollback") {
      composio.fault = unclear({ status: 503 });
      held(await say(oldPress(item, 0)));
      assert.equal(inside.feed.unsent(item).approvals.length, 1);
      now += 5000;
    }
    const first = oldPress(item, 1);
    const at = now;
    composio.fault = unclear(delivered ? "lost" : { status: 503 });
    if (current) {
      held(await say(first));
    } else {
      const apps = await inside.apps("owner");
      const question = inside.answerable(item);
      await assert.rejects(SOURCES.gmail.reply!((tool, args) => apps.execute(tool, args, undefined, question.gmailAccount), question, NEW));
      if (source === "upgrade") {
        sql.exec("DROP TABLE feed_unsure");
        sql.exec("CREATE TABLE feed_unsure (item TEXT PRIMARY KEY, at INTEGER NOT NULL, text TEXT NOT NULL)");
      }
      sql.exec("INSERT OR REPLACE INTO feed_unsure (item, at, text) VALUES (?, ?, ?)", item, at, NEW);
    }
    const writes = source === "rollback" ? 2 : 1;
    counts(writes, Number(delivered));
    const home = reopen();
    assert.equal(home.coreOn, owner);
    const original = home.feed.unsent(item);
    assert.deepEqual([original.at, original.text, original.approvals?.length], [at, NEW, current ? 1 : undefined]);
    held(await say(first));
    counts(writes, Number(delivered));
    composio.fault = undefined;
    const again = reopen();
    if (!delivered) {
      held(await say(first));
      counts(writes, 0);
      const fresh = await say(oldPress(item, 2));
      if (current) {
        assert.deepEqual(fresh.sent, [item]);
        counts(2, 1);
      } else {
        held(fresh);
        counts(writes, 0);
        assert.deepEqual(again.feed.unsent(item), original);
        assert.equal(again.feed.hidden(item), false);
        now += 5000;
        const next = await asksAgain(now);
        assert.notEqual(next.id, item);
        now += 5000;
        assert.deepEqual((await say(oldPress(next.id, 3))).sent, [next.id]);
        const last = reopen();
        held(await say(first));
        assert.deepEqual(last.feed.unsent(item), original);
        assert.equal(last.feed.hidden(item), false);
        assert.equal(last.feed.hidden(next.id), true);
        counts(writes + 1, 1);
        return;
      }
    } else {
      assert.deepEqual((await say(first)).sent, [item]);
      counts(writes, 1);
    }
    assert.equal(again.feed.unsent(item), undefined);
    assert.equal(again.feed.hidden(item), true);
    if (current && owner) assert.deepEqual(sql.exec("SELECT id FROM mail_from_home WHERE unsure IS NOT NULL").toArray(), []);
    now += 5000;
    const next = await asksAgain(now);
    assert.notEqual(next.id, item);
    assert.equal(next.maybe_sent, undefined);
    counts(writes + Number(!delivered), 1);
    now += 5000;
    const last = reopen();
    assert.deepEqual((await say(oldPress(next.id, 3))).sent, [next.id]);
    counts(writes + Number(!delivered) + 1, 2);
    assert.equal(last.feed.hidden(next.id), true);
  });
}

for (const cold of [false, true]) for (const edited of [false, true]) test(`old Home settles only its own saved reply: restart ${cold}, edited ${edited}`, async (t) => {
  const { inside, item, composio, say, save, mine, replies, out, restart, said } = await both(t);
  const draft = await save(NEW);
  const frame = oldPress(item, 1);
  composio.fault = unclear("lost");
  const lost = await say(frame);
  assert.deepEqual([lost.sent, lost.failed?.[0]?.maybe_sent, replies(), out()], [[], true, [NEW], [NEW]]);
  composio.fault = undefined;
  if (edited) assert.equal(await save(OLD, { draft }), draft);
  const revision = mine.drafts.get(draft);
  assert.ok(revision);
  const home = cold ? restart(true, "owner") : inside;
  assert.deepEqual((await say(frame)).sent, [item]);
  assert.deepEqual([home.feed.hidden(item), home.feed.unsent(item), replies(), out()], [true, undefined, [NEW], [NEW]]);
  const keep = edited || cold;
  assert.deepEqual([...mine.drafts], keep ? [[draft, revision]] : []);
  assert.equal(composio.of("GMAIL_DELETE_DRAFT").length, Number(!keep));
  assert.equal(said("mail.replied").length, Number(!keep));
  const saved = restart().feed.sql.exec("SELECT draft, text, tried FROM feed_saved").toArray();
  assert.deepEqual(saved.map((one: any) => [one.draft, one.text, one.tried]), keep ? [[draft, edited ? OLD : NEW, null]] : []);
});

for (const owner of [false, true]) for (const recovered of [false, true]) {
  for (const later of [false, true]) test(`old Home cannot replay a confirmed press: owner ${owner}, recovered ${recovered}, later question ${later}`, async (t) => {
    const start = Math.floor(Date.now() / 1000) * 1000 + 13;
    let now = start;
    t.mock.method(Date, "now", () => now);
    const { item, open, composio, say, restart, asksAgain, out, replies } = await both(t, owner);
    const reopen = () => restart(owner, owner ? "owner" : "off");
    assert.equal((await open()).id, item);
    const first = oldPress(item, 1);
    if (recovered) {
      composio.fault = unclear("lost");
      assert.equal((await say(first)).failed?.[0]?.maybe_sent, true);
      composio.fault = undefined;
      reopen();
    }
    assert.deepEqual((await say(first)).sent, [item]);
    const copies = [NEW];
    const replay = async (elapsed: number) => {
      now = start + elapsed;
      const home = reopen();
      assert.ok(home.feed.wasAnswering(item));
      const answer = await say(first);
      assert.deepEqual([replies(), out()], [copies, copies], `writes and Sent after ${elapsed} ms`);
      assert.deepEqual([answer.sent, answer.failed?.[0]?.maybe_sent], [[], true]);
      assert.equal(home.feed.hidden(item), true);
      assert.equal(home.feed.unsent(item), undefined);
    };
    if (later) {
      now += 60_000;
      const next = await asksAgain(now);
      assert.notEqual(next.id, item);
      now += 4 * 60_000;
      assert.deepEqual((await say(oldPress(next.id, 2))).sent, [next.id]);
      copies.push(NEW);
      await replay(63 * 60_000);
    } else {
      await replay(63 * 60_000);
      await replay(24 * HOUR - 1);
    }
  });
}

test("old Home rechecks a hidden reply only with a current receipt, never as another send", async (t) => {
  const start = Math.floor(Date.now() / 1000) * 1000 + 13;
  let now = start;
  t.mock.method(Date, "now", () => now);
  const { item, open, composio, say, mine, restart, out, replies } = await both(t);
  await open();
  const first = oldPress(item, 1);
  assert.deepEqual((await say(first)).sent, [item]);
  const replay = async (elapsed: number, confirmed: boolean) => {
    now = start + elapsed;
    restart();
    const answer = await say(first);
    assert.deepEqual([replies(), out()], [[NEW], [NEW]]);
    assert.deepEqual([answer.sent, answer.failed?.[0]?.maybe_sent], confirmed ? [[item], undefined] : [[], true]);
  };
  composio.fault = (tool) => tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" ? { status: 503 } : undefined;
  await replay(1000, false);
  composio.fault = undefined;
  const run = mine.run.bind(mine);
  mine.run = (tool, args) => {
    const data = run(tool, args) as any;
    if (tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID") data.messages = data.messages.filter((one: any) => !one.labelIds.includes("SENT"));
    return data;
  };
  await replay(2000, false);
  mine.run = (tool, args) => {
    const data = run(tool, args) as any;
    if (tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID") data.messages = data.messages.filter((one: any) => one.messageId !== "a1");
    return data;
  };
  await replay(3000, false);
  mine.run = run;
  await replay(HOUR, true);
  await replay(HOUR + 1, false);
  await replay(HOUR + 120_000, false);
  await replay(HOUR + 120_001, false);
});

for (const owner of [false, true]) {
  test(`old Home: a different recovery press cannot release the first action, owner ${owner}`, async (t) => {
    let now = Math.floor(Date.now() / 1000) * 1000 + 13;
    t.mock.method(Date, "now", () => now);
    const { item, open, say, restart, composio, out, replies } = await both(t, owner);
    const reopen = () => restart(owner, owner ? "owner" : "off");
    assert.equal((await open()).id, item);
    const first = oldPress(item, 1);
    const edit = (seq: number) => ({ ...oldPress(item, seq), replies: [{ item, text: OLD }] });
    composio.fault = unclear("lost");
    assert.equal((await say(first)).failed?.[0]?.maybe_sent, true);
    composio.fault = undefined;
    now += 1000;
    const second = edit(2);
    const changed = await say(second);
    assert.deepEqual([changed.sent, replies(), out()], [[], [NEW], [NEW]]);
    assert.match(changed.failed[0].error, /before this one did go/);
    reopen();
    assert.deepEqual((await say(second)).sent, []);
    await say(first);
    assert.deepEqual([replies(), out()], [[NEW], [NEW]]);
    now += 63 * 60_000;
    reopen();
    const late = await say(first);
    assert.deepEqual([late.sent, late.failed?.[0]?.maybe_sent, replies(), out()], [[], true, [NEW], [NEW]]);
    assert.deepEqual((await say(edit(3))).sent, [item]);
    assert.deepEqual([replies(), out()], [[NEW, OLD], [NEW, OLD]]);
  });

  test(`old Home can answer a snoozed email from the mail list, owner ${owner}`, async (t) => {
    let now = Math.floor(Date.now() / 1000) * 1000 + 13;
    t.mock.method(Date, "now", () => now);
    const { item, open, row, say, restart, out, replies } = await both(t, owner);
    const snooze = () => say({ type: "feed.act", item, action: "snooze", until: now + 2 * HOUR });
    assert.equal((await snooze()).type, "feed");
    restart(owner, owner ? "owner" : "off");
    const card = await row();
    assert.deepEqual([card.id, card.dealt, card.answered, card.can_reply], [item, true, undefined, true]);
    assert.equal((await open()).id, item);
    const first = oldPress(item, 1);
    assert.deepEqual((await say(first)).sent, [item]);
    assert.deepEqual([replies(), out()], [[NEW], [NEW]]);
    assert.equal((await snooze()).type, "feed");
    now += 63 * 60_000;
    restart(owner, owner ? "owner" : "off");
    const replay = await say(first);
    assert.deepEqual([replay.sent, replay.failed?.[0]?.maybe_sent, replies(), out()], [[], true, [NEW], [NEW]]);
  });
}

for (const gap of ["write", "prune"]) test(`old Home won't release a replay after an edited recovery with a record gap: ${gap}`, async (t) => {
  let now = Math.floor(Date.now() / 1000) * 1000 + 13;
  t.mock.method(Date, "now", () => now);
  const { item, open, inside, say, restart, composio, replies, out } = await both(t);
  await open();
  const first = oldPress(item, 1);
  composio.fault = unclear("lost");
  assert.equal((await say(first)).failed[0].maybe_sent, true);
  composio.fault = undefined;
  if (gap === "write") t.mock.method(inside.record, "record", () => { throw new Error("write failed"); });
  const edit = { ...oldPress(item, 2), replies: [{ item, text: OLD }] };
  assert.deepEqual((await say(edit)).sent, []);
  now += 63 * 60_000;
  if (gap === "prune") {
    const { DID_ROWS } = await import("../src/did.ts");
    for (let i = 0; i < DID_ROWS; i++) inside.feed.sql.exec("INSERT INTO did (id, at, agent, data) VALUES (?, ?, 'remy', '{}')", `other-${i}`, now);
    inside.record.prune();
  } else {
    assert.equal(inside.feed.unsent(item)?.text, NEW);
  }
  restart();
  const answer = await say(first);
  assert.deepEqual([answer.sent, answer.failed?.[0]?.maybe_sent], gap === "write" ? [[item], undefined] : [[], true]);
  assert.deepEqual([replies(), out()], [[NEW], [NEW]]);
});

test("old Home can review the next question after its first press found the earlier delivery", async (t) => {
  let now = Math.floor(Date.now() / 1000) * 1000 + 13;
  t.mock.method(Date, "now", () => now);
  const { item, open, say, asksAgain, restart, composio, replies, out } = await both(t);
  await open();
  composio.fault = unclear("lost");
  assert.equal((await say(oldPress(item, 1))).failed[0].maybe_sent, true);
  composio.fault = undefined;
  now += 5000;
  const next = await asksAgain(now);
  assert.notEqual(next.id, item);
  now += 5000;
  const check = await say(oldPress(next.id, 2));
  assert.deepEqual([check.sent, replies(), out()], [[], [NEW], [NEW]]);
  assert.match(check.failed[0].error, /before this one did go/);
  restart();
  assert.deepEqual((await say(oldPress(next.id, 3))).sent, [next.id]);
  assert.deepEqual([replies(), out()], [[NEW, NEW], [NEW, NEW]]);
});

for (const mail of [false, true]) test(`old Home keeps the original attempt when edited words find no receipt, Mail ${mail}`, async (t) => {
  let now = Math.floor(Date.now() / 1000) * 1000 + 13;
  t.mock.method(Date, "now", () => now);
  const { inside, item, open, say, restart, composio, mine, replies, out } = await both(t, mail);
  await open();
  const first = oldPress(item, 1);
  composio.fault = unclear("lost");
  assert.equal((await say(first)).failed[0].maybe_sent, true);
  const original = inside.feed.unsent(item);
  composio.fault = undefined;
  const run = mine.run.bind(mine);
  mine.run = (tool, args) => {
    const data = run(tool, args) as any;
    if (tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID") data.messages = data.messages.filter((one: any) => !one.labelIds.includes("SENT"));
    return data;
  };
  now += 1000;
  const edit = { ...oldPress(item, 2), replies: [{ item, text: OLD }] };
  const changed = await say(edit);
  assert.deepEqual([changed.sent, changed.failed?.[0]?.maybe_sent], [[], true]);
  now += 63 * 60_000;
  assert.deepEqual(restart().feed.unsent(item), original);
  assert.equal((await say(first)).failed[0].maybe_sent, true);
  mine.run = run;
  restart();
  assert.deepEqual((await say(first)).sent, [item]);
  assert.deepEqual([replies(), out()], [[NEW], [NEW]]);
});

const homeFrame = (item: string, seq: number, keyed: boolean, text = NEW) => ({
  ...oldPress(item, seq), replies: [{ item, text, ...(keyed && { key: crypto.randomUUID(), seen: [] }) }],
});

for (const keyed of [true, false]) for (const recoverKeyed of [true, false]) for (const edited of [true, false]) {
  for (const write of [true, false]) test(`Home recovery: keyed first ${keyed}, keyed check ${recoverKeyed}, edited ${edited}, record available ${write}`, async (t) => {
    let now = Math.floor(Date.now() / 1000) * 1000 + 13;
    t.mock.method(Date, "now", () => now);
    const { inside, item, open, composio, say, restart, replies, out } = await both(t);
    await open();
    const first = homeFrame(item, 1, keyed);
    composio.fault = unclear("lost");
    assert.equal((await say(first)).failed[0].maybe_sent, true);
    const original = inside.feed.unsent(item);
    assert.equal(original.approvals.length, 1);
    composio.fault = undefined;
    if (!write) t.mock.method(inside.record, "record", () => { throw new Error("write failed"); });
    now += 1000;
    const check = homeFrame(item, 2, recoverKeyed, edited ? OLD : NEW);
    const result = await say(check);
    const remaining = inside.feed.unsent(item);
    if (write) {
      if (edited) assert.match(result.failed[0].error, /before this one did go/);
      else assert.deepEqual(result.sent, [item]);
      assert.equal(inside.feed.unsent(item), undefined);
      await say(first);
      assert.deepEqual([replies(), out()], [[NEW], [NEW]]);
    }
    assert.equal((await say({ type: "feed.act", item, action: "snooze", until: now + 2 * HOUR })).type, "feed");
    now += 63 * 60_000;
    restart();
    const late = await say(first);
    assert.deepEqual([replies(), out()], [[NEW], [NEW]]);
    if (write) {
      assert.deepEqual([late.sent, late.failed?.[0]?.maybe_sent], [[], true]);
      if (keyed) {
        const again = await say({ ...first, id: oldPress(item, 3).id });
        assert.deepEqual([again.sent, again.failed?.[0]?.maybe_sent], [[], true]);
      }
      if (edited) assert.deepEqual((await say(homeFrame(item, 4, recoverKeyed, OLD))).sent, [item]);
      const expected = edited ? [NEW, OLD] : [NEW];
      assert.deepEqual([replies(), out()], [expected, expected]);
    } else {
      assert.deepEqual([result.sent, result.failed?.[0]?.maybe_sent], [[], true]);
      assert.deepEqual(remaining, original);
      assert.deepEqual(late.sent, [item]);
    }
  });
}

test("a snoozed later question checks the first Home attempt in its own interval", async (t) => {
  let now = Math.floor(Date.now() / 1000) * 1000 + 13;
  t.mock.method(Date, "now", () => now);
  const { item, open, composio, say, asksAgain, restart, replies, out } = await both(t);
  await open();
  const first = oldPress(item, 1);
  composio.fault = unclear("lost");
  assert.equal((await say(first)).failed[0].maybe_sent, true);
  composio.fault = undefined;
  now += 63 * 60_000;
  const next = await asksAgain(now);
  assert.notEqual(next.id, item);
  now += 5000;
  assert.equal((await say({ type: "feed.act", item: next.id, action: "snooze", until: now + 2 * HOUR })).type, "feed");
  assert.equal((await say({ type: "feed.detail", item: next.id })).item.id, next.id);
  const check = await say(oldPress(next.id, 2));
  assert.deepEqual([check.sent, replies(), out()], [[], [NEW], [NEW]]);
  assert.match(check.failed[0].error, /before this one did go/);
  restart();
  assert.deepEqual((await say(oldPress(next.id, 3))).sent, [next.id]);
  await say(first);
  assert.deepEqual([replies(), out()], [[NEW, NEW], [NEW, NEW]]);
});

for (const keyed of [false, true]) test(`an immediate Home readback preserves its attempt if recording failed, keyed ${keyed}`, async (t) => {
  let now = Math.floor(Date.now() / 1000) * 1000 + 13;
  t.mock.method(Date, "now", () => now);
  const { inside, item, open, composio, say, restart, replies, out } = await both(t);
  await open();
  const first = homeFrame(item, 1, keyed);
  t.mock.method(inside.record, "record", () => { throw new Error("write failed"); });
  composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? "lost" : undefined;
  assert.equal((await say(first)).failed[0].maybe_sent, true);
  assert.equal(inside.feed.unsent(item)?.text, NEW);
  composio.fault = undefined;
  await say({ type: "feed.act", item, action: "snooze", until: now + 2 * HOUR });
  now += 63 * 60_000;
  restart();
  assert.deepEqual((await say(first)).sent, [item]);
  assert.deepEqual([replies(), out()], [[NEW], [NEW]]);
});

for (const keyed of [false, true]) for (const prior of ["none", "sent", "lost", "uncertain", "unrecorded"]) {
  test(`Mark done is not a reply: keyed ${keyed}, previous delivery ${prior}`, async (t) => {
    let now = Math.floor(Date.now() / 1000) * 1000 + 13;
    t.mock.method(Date, "now", () => now);
    const { inside, item, open, row, say, restart, composio, mine, replies, out } = await both(t);
    const run = mine.run.bind(mine);
    mine.run = (tool, args) => {
      if (tool !== "GMAIL_ADD_LABEL_TO_EMAIL") return run(tool, args);
      const one = mine.get(args.message_id)!;
      one.labels = one.labels.filter((label) => !args.remove_label_ids.includes(label));
      return { id: one.id, labelIds: one.labels };
    };
    assert.equal((await open()).id, item);
    const first = homeFrame(item, 1, keyed);
    const delivered = prior !== "uncertain";
    if (prior !== "none") {
      if (prior === "unrecorded") t.mock.method(inside.record, "record", () => { throw new Error("write failed"); });
      if (prior === "lost" || !delivered) composio.fault = unclear(delivered ? "lost" : { status: 503 });
      const result = await say(first);
      if (composio.fault) assert.equal(result.failed[0].maybe_sent, true);
      else assert.deepEqual(result.sent, [item]);
      composio.fault = undefined;
      now += 63 * 60_000;
    }
    assert.equal((await say({ type: "feed.act", item, action: "done" })).type, "feed");
    assert.deepEqual(composio.of("GMAIL_ADD_LABEL_TO_EMAIL").map(({ args }) => args), [{ message_id: "a1", remove_label_ids: ["UNREAD"] }]);
    assert.ok(!mine.get("a1")!.labels.includes("UNREAD"));
    const home = restart();
    assert.equal(home.feed.hidden(item), true);
    if (prior === "none") {
      const card = await row();
      assert.deepEqual([card.id, card.dealt, card.answered, card.can_reply], [item, true, undefined, true]);
      assert.equal((await open()).id, item);
      assert.deepEqual([replies(), out()], [[], []]);
    }
    now += 1000;
    const answer = await say(prior === "none" ? homeFrame(item, 2, keyed) : first);
    assert.deepEqual([replies(), out()], [[NEW], delivered ? [NEW] : []]);
    if (prior === "none" || prior === "lost") assert.deepEqual(answer.sent, [item]);
    else assert.deepEqual([answer.sent, answer.failed?.[0]?.maybe_sent], [[], true]);
    if (!delivered) assert.equal(home.feed.unsent(item)?.text, NEW);
  });
}

for (const mail of [false, true]) test(`Mark done cannot replace missing Home activity with permission to resend, Mail ${mail}`, async (t) => {
  let now = Math.floor(Date.now() / 1000) * 1000 + 13;
  t.mock.method(Date, "now", () => now);
  const { inside, item, open, say, restart, mine, replies, out } = await both(t, mail);
  await open();
  const first = homeFrame(item, 1, true);
  t.mock.method(inside.record, "record", () => { throw new Error("write failed"); });
  assert.deepEqual((await say(first)).sent, [item]);
  const run = mine.run.bind(mine);
  mine.run = (tool, args) => {
    if (tool === "GMAIL_ADD_LABEL_TO_EMAIL") return {};
    const data = run(tool, args) as any;
    if (mail && tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID") data.messages = data.messages.filter((one: any) => !one.labelIds.includes("SENT"));
    return data;
  };
  now += mail ? 1000 : 63 * 60_000;
  assert.equal((await say({ type: "feed.act", item, action: "done" })).type, "feed");
  restart();
  const again = await say({ ...first, id: oldPress(item, 2).id });
  assert.deepEqual([again.sent, again.failed?.[0]?.maybe_sent, replies(), out()], [[], true, [NEW], [NEW]]);
});

for (const shape of ["old", "current", "composer"]) test(`Home first and repeated presses after Done, Mail off: ${shape}`, async (t) => {
  const start = Math.floor(Date.now() / 1000) * 1000 + 13;
  let now = start;
  t.mock.method(Date, "now", () => now);
  const key = crypto.randomUUID();
  const history = async (delivered: boolean) => {
    now = start;
    const { inside, item, open, row, say, wire, restart, mine, replies, out, stored, said } = await both(t, false);
    const sql = inside.feed.sql;
    const run = mine.run.bind(mine);
    const pages: unknown[] = [];
    mine.run = (tool, args) => {
      if (tool === "GMAIL_ADD_LABEL_TO_EMAIL") {
        const one = mine.get(args.message_id)!;
        one.labels = one.labels.filter((label) => !args.remove_label_ids.includes(label));
        return { id: one.id, labelIds: one.labels };
      }
      const data = run(tool, args) as any;
      if (tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID") {
        data.messages = data.messages.filter((one: any) => !one.labelIds.includes("SENT"));
        pages.push(structuredClone(data));
      }
      return data;
    };
    await open();
    assert.equal((await say({ type: "feed.act", item, action: "done" })).type, "feed");
    const card = await row();
    assert.deepEqual([card.id, card.dealt, card.answered, card.can_reply], [item, true, undefined, true]);
    assert.equal((await open()).id, item);
    now += 1000;
    const frame = { ...oldPress(item, 1), replies: [{ item, text: NEW, ...(shape !== "old" && { seen: [] }), ...(shape === "composer" && { key }) }] };
    const bound = frame.replies.map((one) => ({ ...one, route: { account: work, thread: "a", to: "dana@acme.example", version: null } }));
    const prepare = () => wire({ type: "feed.prepare", replies: bound });
    const commit = (permit: string) => ({ ...frame, type: "feed.commit", replies: bound, permit });
    assert.match((await wire(frame)).error, /Update Remy/);
    assert.deepEqual([replies(), out()], [[], []]);
    const approval = await prepare();
    assert.ok(approval.permit);
    assert.deepEqual([replies(), out()], [[], []]);
    if (delivered) {
      const writes = t.mock.method(inside.record, "record");
      sql.exec("CREATE TEMP TRIGGER unavailable BEFORE INSERT ON did WHEN NEW.app = 'gmail' BEGIN SELECT RAISE(FAIL, 'activity unavailable'); END");
      const first = await wire(commit(approval.permit));
      sql.exec("DROP TRIGGER unavailable");
      assert.ok(writes.mock.calls.some((call: any) => String(call.error).includes("activity unavailable")));
      assert.deepEqual([first.type, first.sent, first.failed, replies(), out()], ["feed", [item], undefined, [NEW], [NEW]]);
      assert.equal(said("activity").at(-1).item.verified, true);
    }
    now += 15_000;
    const home = restart(false);
    assert.ok(home.feed.wasAnswering(item));
    assert.equal(home.feed.unsent(item), undefined);
    const tables = sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").toArray().map(({ name }: any) => name as string);
    assert.ok(!tables.includes("mail_from_home") && !tables.includes("mail_outbox"));
    const db = Object.fromEntries(tables.map((name: string) => [name, sql.exec('SELECT * FROM "' + name + '"').toArray()]));
    assert.deepEqual([db.did, db.feed_unsure, db.feed_saved, db.feed_hidden.map((one: any) => one.until)], [[], [], [], [Number.MAX_SAFE_INTEGER]]);
    const kv = structuredClone(stored);
    assert.match((await wire(frame)).error, /Update Remy/);
    const stale = await wire(commit(approval.permit));
    assert.match(stale.error, /Check Sent/);
    assert.deepEqual([replies().length, out().length], [Number(delivered), Number(delivered)]);
    const visible = mine.run("GMAIL_FETCH_MESSAGE_BY_THREAD_ID", { thread_id: "a" }) as any;
    const answer = delivered ? stale : await wire(commit((await prepare()).permit));
    assert.deepEqual([visible.nextPageToken, visible.next_page_token, visible.messages.map((one: any) => one.messageId)], [undefined, undefined, ["a1"]]);
    const result = { writes: replies().length, copies: out().length, confirmed: !!answer.sent?.includes(item), warning: /Check Sent/.test(answer.error) };
    return { db, kv, frame, visible, result };
  };
  const fresh = await history(false), repeated = await history(true);
  assert.deepEqual([fresh.frame, fresh.visible], [repeated.frame, repeated.visible]);
  assert.deepEqual(fresh.result, { writes: 1, copies: 1, confirmed: true, warning: false });
  const tables = Object.keys(fresh.db).filter((name) => JSON.stringify(fresh.db[name]) !== JSON.stringify(repeated.db[name]));
  const keys = [...new Set([...fresh.kv.keys(), ...repeated.kv.keys()])].filter((name) => JSON.stringify(fresh.kv.get(name)) !== JSON.stringify(repeated.kv.get(name)));
  assert.deepEqual(repeated.result, { writes: 1, copies: 1, confirmed: false, warning: true }, JSON.stringify({ tables, keys, fresh: fresh.result, repeated: repeated.result }));
});

for (const enabled of [false, true]) for (const action of ["done", "snooze"]) test(`a reviewed Home reply is good once after ${action}, Mail ${enabled}`, async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const { item, open, wire, replies, out, restart, mine, inside } = await both(t, enabled);
  const run = mine.run.bind(mine);
  mine.run = (tool, args) => {
    if (tool === "GMAIL_ADD_LABEL_TO_EMAIL") return { id: "a1", labelIds: ["INBOX"] };
    const result = run(tool, args) as any;
    if (tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID") result.messages = result.messages.filter((one: any) => !one.labelIds.includes("SENT"));
    return result;
  };
  await open();
  assert.equal((await wire({ type: "feed.act", action, item, until: now + HOUR })).type, "feed");
  const raw = { item, text: NEW };
  const repliesShown = [{ ...raw, seen: [], route: { account: work, thread: "a", to: "dana@acme.example", version: null } }];
  const prepare = () => wire({ type: "feed.prepare", replies: repliesShown });
  const commit = (permit: string, replies = repliesShown) => wire({ type: "feed.commit", replies, permit });
  const stale = await prepare(), active = await prepare();
  assert.ok(stale.permit && active.permit);
  assert.match((await commit(stale.permit)).error, /Check Sent/);
  assert.match((await commit(active.permit, [{ ...repliesShown[0], text: OLD }])).error, /Check Sent/);
  assert.match((await commit(active.permit)).error, /Check Sent/);
  const expired = await prepare();
  now += 30_000;
  assert.match((await commit(expired.permit)).error, /Check Sent/);
  const check = await prepare();
  assert.deepEqual([replies(), out()], [[], []]);
  const duplicate = await Promise.all([commit(check.permit), commit(check.permit)]);
  assert.equal(duplicate.filter((one) => one.sent?.includes(item)).length, 1);
  assert.equal(duplicate.filter((one) => /Check Sent/.test(one.error)).length, 1);
  assert.deepEqual([replies(), out()], [[NEW], [NEW]]);
  inside.feed.sql.exec("DELETE FROM did WHERE app = 'gmail'");
  now += 63 * 60_000;
  restart(!enabled);
  for (const one of [raw, { ...raw, seen: [] }, { ...raw, seen: [], key: "compose-original" }]) {
    assert.match((await wire({ type: "feed.send", id: "ios-send-1-A1B2C3D4", replies: [one] })).error, /Update Remy/);
  }
  assert.match((await wire({ type: "feed.send", replies: [{ item: "slack:C1:1", text: OLD }, raw] })).error, /Update Remy/);
  assert.match((await commit(check.permit)).error, /Check Sent/);
  assert.deepEqual([replies(), out()], [[NEW], [NEW]]);
});

test("Home checks a newer message and a changed draft after the press", async (t) => {
  const { item, wire, mine, save, open, out, replies, composio } = await both(t);
  await open();
  const shown = [{ item, text: NEW, seen: ["a1"], route: { account: work, thread: "a", to: "dana@acme.example", version: null } }];
  const issue = () => wire({ type: "feed.prepare", replies: shown });
  const commit = (permit: string) => wire({ type: "feed.commit", replies: shown, permit });
  const incoming = await issue();
  mine.add({ id: "a2", thread: "a", from: "dana@acme.example", text: "Wait", at: Date.now() });
  assert.ok((await commit(incoming.permit)).failed[0].newer.seen.includes("a2"));
  const older = await issue();
  assert.ok(older.permit);
  const draft = await save(OLD);
  assert.match((await commit(older.permit)).error, /Check Sent/);
  assert.ok(mine.drafts.has(draft));
  assert.deepEqual([replies(), out(), composio.of("GMAIL_DELETE_DRAFT")], [[], [], []]);
});

test("Mail checks the same review once across Home, Undo, other windows and restart", async (t) => {
  const { item, wire, sent, inside, compose, restart, replies, out, ws, settle } = await both(t);
  const body = { compose: compose(NEW, { shown: ["a1"] }), hold: 10_000 };
  const issue = async () => {
    const ready = await wire({ type: "mail.prepare", ...body });
    assert.equal(ready.type, "mail.ready");
    return ready.permit;
  };
  const commit = (permit: string) => ({ type: "mail.commit", ...body, permit });
  const key = body.compose.key;
  assert.match((await wire({ type: "mail.send", ...body })).error, /Update Remy/);
  assert.match((await wire({ type: "mail.prepare", ...body, compose: compose(NEW) })).error, /Check Sent/);
  const fromHome = [{ item, text: NEW, route: { account: work, thread: "a", to: "dana@acme.example", version: null } }];
  const home = await wire({ type: "feed.prepare", replies: fromHome });
  const other = { ...ws };
  inside.ctx.getWebSockets().push(other);
  const permit = await issue();
  assert.match((await wire({ type: "feed.commit", replies: fromHome, permit: home.permit })).error, /Check Sent/);
  await inside.webSocketMessage(other, JSON.stringify({ ...commit(permit), id: "other" }));
  await settle();
  assert.match(sent.find((one) => one.id === "other").error, /Check Sent/);
  for (const change of [{ to: ["sam@example.com"] }, { text: OLD }, { thread: "b" }, { files: [{ key: "another", name: "annex.pdf", size: 2, mime: "application/pdf" }] }]) {
    const checked = commit(await issue());
    assert.equal((await wire({ ...checked, compose: { ...body.compose, ...change } })).type, "error");
    assert.match((await wire(checked)).error, /Check Sent/);
  }
  const cancelled = await issue();
  await wire({ type: "mail.unsend", key });
  assert.match((await wire(commit(cancelled))).error, /Check Sent/);
  const used = await issue();
  const held = await wire(commit(used));
  assert.equal(held.items.find((one: any) => one.key === key).state, "held");
  assert.match((await wire(commit(used))).error, /Check Sent/);
  assert.equal((await wire({ type: "mail.unsend", key })).type, "mail.outbox");
  assert.match((await wire(commit(used))).error, /Check Sent/);
  const lost = await issue();
  restart();
  assert.match((await wire(commit(lost))).error, /Check Sent/);
  assert.deepEqual([replies(), out()], [[], []]);
});

test("Mail prepares without a write, then a deliberate review answers each new question once", async (t) => {
  const { wire, compose, mailed, replies, out, asksAgain } = await both(t);
  for (const [key, shown] of [["compose-first", ["a1"]], ["compose-second", ["a1", "a2"]]] as const) {
    if (shown.length === 2) await asksAgain(Date.now() + 10);
    const body = { compose: compose(NEW, { key, shown }), hold: 0 };
    const { permit } = await wire({ type: "mail.prepare", ...body });
    assert.ok(permit);
    assert.equal(replies().length, shown.length - 1);
    const checked = { type: "mail.commit", ...body, permit };
    assert.equal((await wire(checked)).type, "mail.outbox");
    await mailed(key);
    assert.match((await wire(checked)).error, /Check Sent/);
    assert.match((await wire({ type: "mail.send", ...body })).error, /Update Remy/);
    assert.deepEqual([replies().length, out().length], [shown.length, shown.length]);
  }
});

for (const visible of [false, true]) test(`a card replaced between review and commit can only check the original receipt: visible ${visible}`, async (t) => {
  const { inside, composio, item, wire, out, replies, mine } = await both(t);
  const shown = [{ item, text: NEW, seen: ["a1"], route: { account: work, thread: "a", to: "dana@acme.example", version: null } }];
  const run = mine.run.bind(mine);
  let hide = true;
  mine.run = (tool, args) => {
    const result = run(tool, args) as any;
    if (hide && tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID") result.messages = result.messages.filter((one: any) => !one.labelIds.includes("SENT"));
    return result;
  };
  composio.fault = unclear("lost");
  const first = await wire({ type: "feed.prepare", replies: shown });
  assert.equal((await wire({ type: "feed.commit", replies: shown, permit: first.permit })).failed[0].maybe_sent, true);
  const review = shown.map((one) => ({ ...one, retry: true }));
  const again = await wire({ type: "feed.prepare", replies: review });
  assert.ok(again.permit);
  hide = !visible;
  composio.fault = undefined;
  t.mock.method(inside, "answerable", () => undefined);
  const result = await wire({ type: "feed.commit", replies: review, permit: again.permit });
  assert.deepEqual([result.sent, result.failed?.[0].maybe_sent], visible ? [[item], undefined] : [[], true]);
  assert.deepEqual([replies(), out(), composio.of("GMAIL_DELETE_DRAFT")], [[NEW], [NEW], []]);
});

test("a Gmail question found only by search supplies its own reply route on the row and in detail", async (t) => {
  const { mine, inside, wire, replies, out, composio } = await both(t, false);
  mine.add({ id: "b1", thread: "b", from: "Dana Wu <dana@acme.example>", subject: "Bicycle", text: "Can I borrow the bicycle?", at: Date.now() - 45 * 24 * HOUR, labels: ["INBOX"] });
  const list = await wire({ type: "feed.get", mail: true });
  assert.ok(![...list.items, ...list.mail].some((one) => one.title === "Bicycle"));
  const found = await wire({ type: "feed.find", query: "Bicycle" });
  const [row] = found.items;
  assert.equal(row.can_reply, true);
  assert.equal(inside.answerable(row.id).ref.thread, "b");
  const detail = (await wire({ type: "feed.detail", item: row.id })).item;
  for (const one of [row, detail]) {
    assert.deepEqual([one.connection_key, one.conversation, one.from.handle, one.ref, one.gmailAccount], [work, "b", "dana@acme.example", undefined, undefined]);
  }
  const route = { account: row.connection_key, thread: row.conversation, to: detail.from.handle, version: null };
  const displayed = [{ item: row.id, route, text: NEW, seen: [] }];
  const { permit } = await wire({ type: "feed.prepare", replies: displayed });
  assert.ok(permit);
  assert.deepEqual(replies(), []);
  const commit = { type: "feed.commit", replies: displayed, permit };
  assert.deepEqual((await wire(commit)).sent, [row.id]);
  assert.match((await wire(commit)).error, /Check Sent/);
  assert.deepEqual(composio.of("GMAIL_REPLY_TO_THREAD").map(({ args }) => [args.thread_id, args.recipient_email]), [["b", "dana@acme.example"]]);
  assert.deepEqual([replies(), out()], [[NEW], [NEW]]);
});

test("only a confirmed Undo can replace the key of a restored reply during a fresh review", async (t) => {
  const { wire, compose, replies, out, restart, mailed } = await both(t);
  const body = { compose: compose(NEW, { shown: ["a1"] }), hold: 10_000 };
  const { key } = body.compose;
  const prepare = (resume = false) => wire({ type: "mail.prepare", ...body, ...(resume && { resume: true }) });
  const commit = (permit: string, use = key) => wire({ type: "mail.commit", ...body, compose: { ...body.compose, key: use }, permit });
  assert.equal((await prepare(true)).replacement, undefined);
  const old = await prepare();
  assert.equal((await commit(old.permit)).items[0].state, "held");
  assert.equal((await prepare(true)).replacement, undefined);
  assert.equal((await wire({ type: "mail.unsend", key })).type, "mail.outbox");
  restart();
  assert.match((await commit(old.permit)).error, /Check Sent/);
  assert.equal((await prepare()).replacement, undefined);
  const first = await prepare(true), next = await prepare(true);
  assert.ok(first.replacement && first.replacement !== key);
  assert.equal(next.replacement, first.replacement);
  assert.match((await commit(first.permit, first.replacement)).error, /Check Sent/);
  assert.match((await commit(next.permit)).error, /Check Sent/);
  assert.deepEqual([replies(), out()], [[], []]);
  const fresh = await wire({ type: "mail.prepare", ...body, hold: 0, resume: true });
  const pressed = { type: "mail.commit", ...body, hold: 0, compose: { ...body.compose, key: fresh.replacement }, permit: fresh.permit };
  assert.equal((await wire(pressed)).type, "mail.outbox");
  await mailed(fresh.replacement);
  assert.match((await wire(pressed)).error, /Check Sent/);
  assert.equal((await prepare(true)).replacement, undefined);
  assert.deepEqual([replies(), out()], [[NEW], [NEW]]);
});

for (const event of ["reply", "Undo another", "leave another", "Undo this", "leave this", "prepare another"]) test(`a delayed Mail review respects its own conversation and window: ${event}`, async (t) => {
  const { ws, inside, compose, wire, sent, settle, item, replies, out, mailed } = await both(t);
  const desk = await inside.homeMailDesk();
  const other = { ...ws, deserializeAttachment: () => ({ ...ws.deserializeAttachment() as object, conn: "c2" }) };
  inside.ctx.getWebSockets().push(other);
  const body = { compose: compose(OLD, { shown: ["a1"] }), hold: 0 };
  const another = { key: "other-mail", account: work, to: ["ana@acme.example"], subject: "Dinner", text: "Seven?" };
  if (event === "Undo another") assert.equal((await wire({ type: "mail.send", compose: another, hold: 10_000 })).items[0].state, "held");
  const reached = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const route = desk.route.bind(desk);
  t.mock.method(desk, "route", async (key: string) => {
    reached.resolve();
    await release.promise;
    return route(key);
  }, { times: 1 });
  const waiting = wire({ type: "mail.prepare", ...body });
  await reached.promise;
  const there = async (frame: object, id: string) => {
    await inside.webSocketMessage(other, JSON.stringify({ ...frame, id }));
    await settle();
    return sent.find((one) => one.id === id);
  };
  try {
    if (event === "reply") {
      const batch = [{ item, text: NEW, seen: ["a1"], route: { account: work, thread: "a", to: "dana@acme.example", version: null } }];
      const ready = await there({ type: "feed.prepare", replies: batch }, "new-review");
      assert.ok(ready.permit);
      assert.deepEqual((await there({ type: "feed.commit", replies: batch, permit: ready.permit }, "new-commit")).sent, [item]);
      assert.deepEqual([replies(), out()], [[NEW], [NEW]]);
    } else if (event.startsWith("Undo")) {
      const answer = await there({ type: "mail.unsend", key: event === "Undo another" ? another.key : body.compose.key }, "undo");
      if (event === "Undo another") assert.deepEqual(answer.items, []);
    } else if (event === "prepare another") {
      assert.ok((await there({ type: "mail.prepare", ...body, compose: compose(NEW, { key: another.key, thread: "b", shown: ["b1"] }) }, "other")).permit);
    } else await inside.webSocketClose(event === "leave this" ? ws : other);
  } finally { release.resolve(); }
  const result = await waiting;
  if (result.permit) {
    const accepted = await wire({ type: "mail.commit", ...body, permit: result.permit });
    if (accepted.items?.some((row: any) => row.key === body.compose.key && row.state === "held")) await mailed();
  }
  const expected = event === "reply" ? [NEW] : event.endsWith("this") ? [] : [OLD];
  assert.deepEqual([replies(), out()], [expected, expected]);
  if (event === "reply" || event.endsWith("this")) assert.match(result.error, /Check Sent/);
  else assert.ok(result.permit);
});

test("a first reviewed reply to a search-only Gmail question is independent of an unrelated full activity log", async (t) => {
  const { mine, inside, wire, replies, out } = await both(t, false);
  mine.add({ id: "b1", thread: "b", from: "Dana Wu <dana@acme.example>", subject: "Bicycle", text: "Can I borrow the bicycle?", at: Date.now() - 45 * 24 * HOUR, labels: ["INBOX"] });
  const [row] = (await wire({ type: "feed.find", query: "Bicycle" })).items;
  const { DID_ROWS } = await import("../src/did.ts");
  for (let i = 0; i < DID_ROWS; i++) inside.feed.sql.exec("INSERT INTO did (id, at, agent, data) VALUES (?, ?, 'remy', '{}')", `other-${i}`, Date.now() - 1000);
  assert.equal(inside.feed.hidden(row.id), false);
  const route = { account: row.connection_key, thread: row.conversation, to: row.from.handle, version: null };
  const batch = [{ item: row.id, route, text: NEW, seen: [] }];
  const { permit } = await wire({ type: "feed.prepare", replies: batch });
  assert.ok(permit);
  assert.deepEqual(replies(), []);
  const press = { type: "feed.commit", id: oldPress(row.id, 1).id, replies: batch, permit };
  const answer = await wire(press);
  assert.deepEqual([answer.sent, answer.failed?.[0]?.maybe_sent, replies(), out()], [[row.id], undefined, [NEW], [NEW]]);
  assert.match((await wire(press)).error, /Check Sent/);
  assert.deepEqual([replies(), out()], [[NEW], [NEW]]);
});

test("a full unrelated activity log cannot turn an uncertain Gmail reply into a fresh Send", async (t) => {
  const { item, wire, composio, inside, replies, out } = await both(t, false);
  const route = { account: work, thread: "a", to: "dana@acme.example", version: null };
  const send = async (seq: number, retry = false) => {
    const batch = [{ item, text: NEW, seen: ["a1"], route, ...(retry && { retry: true }) }];
    const { permit } = await wire({ type: "feed.prepare", replies: batch });
    assert.ok(permit);
    return wire({ type: "feed.commit", id: oldPress(item, seq).id, replies: batch, permit });
  };
  composio.fault = unclear({ status: 503 });
  assert.equal((await send(1)).failed[0].maybe_sent, true);
  const { DID_ROWS } = await import("../src/did.ts");
  for (let i = 0; i < DID_ROWS; i++) inside.feed.sql.exec("INSERT INTO did (id, at, agent, data) VALUES (?, ?, 'remy', '{}')", `other-${i}`, Date.now());
  inside.record.prune();
  composio.fault = undefined;
  const held = await send(2);
  assert.equal(held.failed[0].maybe_sent, true);
  assert.match(held.failed[0].error, /Check Gmail/);
  assert.deepEqual([replies(), out()], [[NEW], []]);
  assert.deepEqual((await send(3, true)).sent, [item]);
  assert.deepEqual([replies(), out()], [[NEW, NEW], [NEW]]);
});

test("an older search detail with empty Sent needs a fresh decision after a 503", async (t) => {
  const { wire, mine, replies, out, composio } = await both(t, false);
  mine.add({ id: "b1", thread: "b", from: "Dana Wu <dana@acme.example>", subject: "Bicycle", text: "Can I borrow the bicycle?", at: Date.now() - 45 * 24 * HOUR, labels: ["INBOX"] });
  const list = await wire({ type: "feed.get", mail: true });
  assert.ok(![...list.items, ...list.mail].some((one) => one.title === "Bicycle"));
  const find = async () => (await wire({ type: "feed.find", query: "Bicycle" })).items[0];
  const { id: item } = await find();
  const open = async () => (await wire({ type: "feed.detail", item })).item;
  const detail = await open();
  const route = { account: detail.connection_key, thread: detail.conversation, to: detail.from.handle, version: null };
  const press = async (seq: number, retry = false) => {
    const batch = [{ item, route, seen: detail.seen ?? [], text: NEW, ...(retry && { retry: true }) }];
    const { permit } = await wire({ type: "feed.prepare", replies: batch });
    assert.ok(permit);
    return { type: "feed.commit", id: oldPress(item, seq).id, replies: batch, permit };
  };
  composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? { status: 503 } : undefined;
  assert.equal((await wire(await press(1))).failed[0].maybe_sent, true);
  composio.fault = undefined;
  await wire({ type: "feed.get", mail: true });
  assert.equal((await find()).id, item);
  assert.equal((await open()).conversation, "b");
  assert.equal((await wire(await press(2))).failed[0].maybe_sent, true);
  assert.deepEqual([replies(), out()], [[NEW], []]);
  const fresh = await press(3, true);
  assert.deepEqual((await wire(fresh)).sent, [item]);
  assert.match((await wire(fresh)).error, /Check Sent/);
  assert.deepEqual([replies(), out(), mine.drafts.size], [[NEW, NEW], [NEW], 0]);
});

test("review alone leaves the failed Mail row and original draft intact for the next press", async (t) => {
  const { wire, compose, replies, out, composio, mine, said, mailed, settle, restart } = await both(t);
  const { draft, version, revision } = await wire({ type: "mail.draft.save", compose: compose(NEW) });
  assert.ok(draft && revision);
  const body = { compose: compose(NEW, { shown: ["a1"], draft, base: version, opened: revision }), hold: 0 };
  const prepare = async () => {
    const { permit } = await wire({ type: "mail.prepare", ...body });
    assert.ok(permit);
    return { type: "mail.commit", ...body, permit };
  };
  const list = async () => (await wire({ type: "mail.outbox" })).items;
  composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? { status: 400 } : undefined;
  assert.equal((await wire(await prepare())).type, "mail.outbox");
  await until(() => said("mail.outbox").some((one) => one.items?.some((it: any) => it.state === "failed")));
  composio.fault = undefined;
  const [original] = await list();
  assert.equal(original.state, "failed");
  assert.equal(original.compose.key, body.compose.key);
  const abandoned = await prepare();
  assert.deepEqual(await list(), [original]);
  restart();
  assert.deepEqual(await list(), [original]);
  assert.match((await wire(abandoned)).error, /Check Sent/);
  assert.deepEqual([replies(), out(), mine.drafts.size, mine.drafts.get(draft)], [[NEW], [], 1, revision]);
  const fresh = await prepare();
  assert.equal((await wire(fresh)).type, "mail.outbox");
  await mailed();
  await settle();
  assert.match((await wire(fresh)).error, /Check Sent/);
  assert.deepEqual((await list()).map((one: any) => [one.key, one.state]), [[original.key, "sent"]]);
  assert.deepEqual([replies(), out(), mine.drafts.size], [[NEW, NEW], [NEW], 0]);
});

for (const enabled of [true, false]) for (const keyed of [true, false]) for (const proof of ["empty", "late", "still unclear"]) test(`search retry on the same composer: Mail ${enabled}, keyed ${keyed}, ${proof}`, async (t) => {
  const { wire, mine, replies, out, composio, inside } = await both(t, enabled);
  mine.add({ id: "b1", thread: "b", from: "Dana Wu <dana@acme.example>", subject: "Bicycle", text: "Can I borrow the bicycle?", at: Date.now() - 45 * 24 * HOUR, labels: ["INBOX"] });
  const search = async () => {
    const list = await wire({ type: "feed.get", mail: true });
    assert.ok(![...list.items, ...list.mail].some((one) => one.title === "Bicycle"));
    const [{ id }] = (await wire({ type: "feed.find", query: "Bicycle" })).items;
    return (await wire({ type: "feed.detail", item: id })).item;
  };
  const detail = await search(), item = detail.id;
  const route = { account: detail.connection_key, thread: detail.conversation, to: detail.from.handle, version: null };
  const prepare = async (id: string, retry = false) => {
    const batch = [{ item, text: NEW, seen: detail.seen ?? [], route, ...(keyed && { key: "same-composer" }), ...(retry && { retry: true }) }];
    const { permit } = await wire({ type: "feed.prepare", replies: batch });
    assert.ok(permit);
    return { type: "feed.commit", replies: batch, id, permit };
  };
  const first = await prepare(oldPress(item, 1).id);
  composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? { status: 503 } : undefined;
  assert.equal((await wire(first)).failed[0].maybe_sent, true);
  const pending = inside.feed.unsent(item);
  assert.equal(pending.approvals.length, 1);
  composio.fault = undefined;
  assert.equal((await search()).id, item);
  assert.match((await wire(first)).error, /Check Sent/);
  assert.equal((await wire(await prepare(oldPress(item, 2).id))).failed[0].maybe_sent, true);
  assert.equal((await wire(await prepare(first.id, true))).failed[0].maybe_sent, true);
  assert.deepEqual(inside.feed.unsent(item), pending);
  assert.deepEqual([replies(), out()], [[NEW], []]);
  const retry = await prepare(oldPress(item, 3).id, true);
  if (proof === "late") mine.add({ id: "s1", thread: "b", from: mine.address, to: route.to, labels: ["SENT"], text: NEW, at: Date.now() });
  if (proof === "still unclear") composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? { status: 503 } : undefined;
  const answer = await wire(retry);
  assert.match((await wire(retry)).error, /Check Sent/);
  if (proof === "still unclear") {
    assert.equal(answer.failed[0].maybe_sent, true);
    assert.deepEqual([replies(), out()], [[NEW, NEW], []]);
    const next = inside.feed.unsent(item);
    assert.deepEqual([next.approvals.length, next.approvals[0], next.disputed], [2, pending.approvals[0], true]);
    assert.deepEqual(next.approvals.map((one: string) => one.length), [64, 64]);
    composio.fault = undefined;
    for (const id of [first.id, retry.id]) assert.equal((await wire(await prepare(id, true))).failed[0].maybe_sent, true);
    assert.deepEqual([replies(), out(), inside.feed.unsent(item)], [[NEW, NEW], [], next]);
    mine.add({ id: "rival", thread: "b", from: mine.address, to: route.to, labels: ["SENT"], text: NEW, at: Date.now() });
    assert.equal((await wire(await prepare(oldPress(item, 4).id, true))).failed[0].maybe_sent, true);
    const batch = [{ ...retry.replies[0], text: OLD }];
    const { permit } = await wire({ type: "feed.prepare", replies: batch });
    assert.ok(permit);
    assert.equal((await wire({ ...retry, replies: batch, permit, id: oldPress(item, 5).id })).failed[0].maybe_sent, true);
    assert.deepEqual([replies(), out(), inside.feed.unsent(item)], [[NEW, NEW], [NEW], next]);
  } else {
    assert.deepEqual(answer.sent, [item]);
    assert.deepEqual([replies(), out(), inside.feed.unsent(item), mine.drafts.size], [proof === "late" ? [NEW] : [NEW, NEW], [NEW], undefined, 0]);
  }
});

for (const change of ["remove B", "refusal B", "remove A", "draft A"]) test(`review of mailbox A after ${change}`, async (t) => {
  const { compose, wire, replies, out, composio, inside, save, mailed } = await both(t);
  const other = await connectionKey("gmail", "ca_other");
  composio.connect("ca_other", new FakeMailbox("other@work.example"));
  const desk = await inside.homeMailDesk();
  await desk.forget();
  const body = { compose: compose(NEW, { shown: ["a1"] }), hold: 0 };
  const { permit } = await wire({ type: "mail.prepare", ...body });
  assert.ok(permit);
  if (change === "refusal B") {
    composio.fault = (_tool, account) => account === "ca_other" ? { status: 403 } : undefined;
    assert.equal((await wire({ type: "mail.body", account: other, message: "b1" })).type, "error");
    assert.ok(composio.calls.some(({ account }) => account === "ca_other"));
    composio.fault = undefined;
  } else if (change === "draft A") await save(OLD);
  else {
    const id = change === "remove A" ? "ca_work" : "ca_other";
    composio.mailboxes.delete(id);
    await inside.connectionRemoved("gmail", id);
  }
  const commit = { type: "mail.commit", ...body, permit };
  const result = await wire(commit);
  if (change.endsWith("B")) {
    assert.equal(result.type, "mail.outbox");
    await mailed();
    assert.deepEqual(composio.of("GMAIL_REPLY_TO_THREAD").map(({ account }) => account), ["ca_work"]);
    assert.deepEqual([replies(), out()], [[NEW], [NEW]]);
  } else {
    assert.equal(result.type, "error");
    assert.deepEqual([replies(), out(), (await wire({ type: "mail.outbox" })).items], [[], [], []]);
  }
  assert.equal((await wire(commit)).type, "error");
});

for (const change of ["B", "Undo A", "draft A", "remove A", "replace A", "lose A"]) test(`mailbox review while checking the final route: ${change}`, async (t) => {
  const { compose, wire, replies, out, composio, inside, save, mailed } = await both(t);
  const desk = await inside.homeMailDesk();
  composio.connect("ca_other", new FakeMailbox("other@work.example"));
  await desk.forget();
  const body = { compose: compose(NEW, { shown: ["a1"] }), hold: 0 };
  const { permit } = await wire({ type: "mail.prepare", ...body });
  assert.ok(permit);
  const session = inside.replySession.bind(inside);
  const reached = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  t.mock.method(inside, "replySession", (...args: unknown[]) => {
    const current = session(...args);
    return { ...current, take: async (...check: unknown[]) => {
      const taken = await current.take(...check);
      composio.mailboxes.delete("ca_other");
      await inside.connectionRemoved("gmail", "ca_other");
      const route = desk.route.bind(desk);
      t.mock.method(desk, "route", async (key: string) => {
        const found = await route(key);
        reached.resolve();
        await release.promise;
        return found;
      }, { times: 1 });
      return taken;
    } };
  }, { times: 1 });
  const commit = { type: "mail.commit", ...body, permit };
  const waiting = wire(commit);
  try {
    assert.equal(await Promise.race([reached.promise.then(() => true), waiting.then(() => false)]), true);
    if (change === "Undo A") await wire({ type: "mail.unsend", key: body.compose.key });
    if (change === "draft A") await save(OLD);
    if (change === "replace A") assert.ok((await wire({ type: "mail.prepare", ...body })).permit);
    if (change === "remove A") await inside.connectionRemoved("gmail", "ca_work");
    if (change === "lose A") {
      composio.mailboxes.delete("ca_work");
      await desk.forget();
    }
  } finally { release.resolve(); }
  const result = await waiting;
  if (change === "B") {
    assert.equal(result.type, "mail.outbox");
    await mailed();
    assert.deepEqual([replies(), out()], [[NEW], [NEW]]);
    assert.deepEqual(composio.of("GMAIL_REPLY_TO_THREAD").map(({ account }) => account), ["ca_work"]);
  } else {
    assert.equal(result.type, "error");
    assert.deepEqual([replies(), out(), (await wire({ type: "mail.outbox" })).items], [[], [], []]);
  }
  assert.equal((await wire(commit)).type, "error");
});

test("an abbreviated outbox keeps the failed Gmail draft linked without its body", async (t) => {
  const { compose, wire, composio, said, out, replies, mine } = await both(t);
  const { draft, revision, version } = await wire({ type: "mail.draft.save", compose: compose(NEW) });
  assert.ok(draft && revision);
  const body = { compose: compose(NEW, { shown: ["a1"], draft, opened: revision, base: version }), hold: 0 };
  const { key } = body.compose;
  const { permit } = await wire({ type: "mail.prepare", ...body });
  composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? { status: 400 } : undefined;
  assert.equal((await wire({ type: "mail.commit", ...body, permit })).type, "mail.outbox");
  await until(() => said("mail.outbox").some((one) => one.items?.some((it: any) => it.state === "failed")));
  composio.fault = undefined;
  const [full] = (await wire({ type: "mail.outbox" })).items;
  assert.equal(full.compose.draft, draft);
  for (const other of ["newer-one", "newer-two"]) {
    const next = { key: other, account: work, to: ["ana@example.com"], subject: other, text: "a".repeat(360_000) };
    assert.equal((await wire({ type: "mail.send", compose: next, hold: 30_000 })).type, "mail.outbox");
  }
  const items = (await wire({ type: "mail.outbox" })).items;
  const { compose: _, ...receipt } = full;
  assert.deepEqual(items.find((one: any) => one.key === key), { ...receipt, draft, more: true });
  assert.deepEqual((await wire({ type: "mail.outbox.item", key })).item, full);
  const back = await wire({ type: "mail.unsend", key: "newer-two" });
  assert.deepEqual(back.items.find((one: any) => one.key === key), full);
  assert.deepEqual([replies(), out(), mine.drafts.get(draft)], [[NEW], [], revision]);
});

for (const moment of ["Undo held", "socket closed", "incoming", "working"]) test(`an accepted Mail hold and provider dispatch: ${moment}`, async (t) => {
  const { compose, wire, inside, ws, mine, out, replies } = await both(t);
  const body = { compose: compose(NEW, { shown: ["a1"] }), hold: 30_000 };
  const { key } = body.compose;
  const desk = await inside.homeMailDesk();
  const { permit } = await wire({ type: "mail.prepare", ...body });
  const held = await wire({ type: "mail.commit", ...body, permit });
  assert.deepEqual([held.items[0].state, replies(), out()], ["held", [], []]);
  if (moment === "Undo held") assert.deepEqual((await wire({ type: "mail.unsend", key })).items, []);
  if (moment === "socket closed") await inside.webSocketClose(ws);
  if (moment === "incoming") mine.add({ id: "a2", thread: "a", from: "dana@acme.example", text: "Wait", labels: ["INBOX"], at: Date.now() });
  const reached = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  if (moment === "working") {
    const original = desk.pendingHome.bind(desk);
    t.mock.method(desk, "pendingHome", async (mail: unknown) => {
      reached.resolve();
      await resume.promise;
      return original(mail);
    });
  }
  inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", Date.now());
  const running = desk.outbox.run();
  if (moment === "working") {
    try {
      await reached.promise;
      assert.deepEqual([desk.outbox.item(key).state, replies(), out()], ["held", [], []]);
      assert.equal((await wire({ type: "mail.unsend", key })).type, "error");
    } finally { resume.resolve(); }
  }
  await running;
  const deliver = moment === "socket closed" || moment === "working";
  assert.deepEqual([replies(), out()], deliver ? [[NEW], [NEW]] : [[], []]);
  assert.deepEqual(desk.outbox.items().map((item: any) => item.state), deliver ? ["sent"] : moment === "incoming" ? ["failed"] : []);
});

for (const proof of ["late", "empty", "missing detail", "two copies", "new question", "wrong recipient", "old copy", "no start", "rival", "Undo", "new check", "remove", "disconnect", "clear", "draft changed"]) test(`checking an older unsure reply never resends it: ${proof}`, async (t) => {
  const { wire, compose, mine, composio, inside, restart, replies, ws } = await both(t);
  const { draft, revision, version } = await wire({ type: "mail.draft.save", compose: compose(NEW), base: 0 });
  assert.ok(draft && revision);
  const original = compose(NEW, { draft, opened: revision, base: version });
  const box = inside.mailDesk.desk.outbox;
  box.recheckMs = 1;
  composio.fault = unclear({ status: 503 });
  box.hold(original, 0, { draft, revision, version });
  await box.run();
  await until(() => box.item(original.key).state === "unsure");
  composio.fault = undefined;
  if (proof === "no start") inside.feed.sql.exec("UPDATE mail_outbox SET tried = NULL WHERE key = ?", original.key);
  const row = box.row(original.key);
  const tried = row.tried ?? row.at;
  if (proof === "rival") inside.feed.sql.exec("INSERT INTO mail_outbox (key, account, state, at, tried, mail) VALUES (?, ?, 'unsure', ?, ?, ?)", "other-key", work, row.at, tried, JSON.stringify({ ...original, key: "other-key" }));
  const current = restart(true);
  const before = (await wire({ type: "mail.outbox.item", key: original.key })).item;
  assert.deepEqual(before.compose, JSON.parse(JSON.stringify(original)));
  const live = current.mailDesk.desk.outbox;
  if (proof === "new question") mine.add({ id: "a2", thread: "a", from: original.to[0], text: "Tomorrow too?", at: tried + 1000 });
  const { thread } = await wire({ type: "mail.thread", account: work, thread: "a" });
  assert.ok(thread.seen.includes(proof === "new question" ? "a2" : "a1"));
  const body = { compose: before.compose, hold: 0, retry: true };
  const prepare = { type: "mail.prepare", ...body };
  const start = composio.calls.length;
  if (proof === "late") {
    assert.equal((await wire({ ...prepare, retry: undefined })).type, "error");
    for (const change of [{ key: "another-key" }, { account: "other" }, { thread: "b" }, { text: OLD }, { shown: thread.seen }, { seen: thread.seen }, { to: ["other@work.example"] }, { opened: "other" }]) {
      assert.equal((await wire({ ...prepare, compose: { ...before.compose, ...change } })).type, "error");
    }
    const { permit } = await wire(prepare);
    assert.ok(permit);
    assert.equal((await wire({ type: "mail.commit", ...body, hold: 100, permit })).type, "error");
    assert.equal((await wire({ type: "mail.commit", ...body, permit })).type, "error");
    assert.deepEqual(live.row(original.key), row);
  }
  const { permit } = await wire(prepare);
  assert.ok(permit);
  assert.deepEqual(live.row(original.key), row);
  assert.equal(composio.calls.slice(start).some(({ tool }) => tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID"), false);
  const commit = { type: "mail.commit", ...body, permit };
  const copy = { thread: "a", from: mine.address, to: proof === "wrong recipient" ? "other@work.example" : original.to[0], subject: original.subject, labels: ["SENT"], text: NEW, at: tried + (proof === "old copy" ? -3000 : 3000) };
  if (proof !== "empty") mine.add({ ...copy, id: "s1" });
  if (proof === "two copies") mine.add({ ...copy, id: "s2" });
  if (proof === "missing detail") composio.fault = (tool) => tool === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" ? { status: 503 } : undefined;
  const pause = ["Undo", "new check", "remove", "disconnect", "clear", "draft changed"].includes(proof);
  const reached = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  if (pause) composio.delay = (tool) => {
    if (tool !== "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID") return;
    reached.resolve();
    return release.promise;
  };
  const waiting = wire(commit);
  try {
    if (pause) {
      assert.equal(await Promise.race([reached.promise.then(() => true), waiting.then(() => false)]), true);
      assert.deepEqual(live.row(original.key), row);
      if (proof === "Undo") await wire({ type: "mail.unsend", key: original.key });
      if (proof === "new check") assert.ok((await wire(prepare)).permit);
      if (proof === "remove") await current.connectionRemoved("gmail", "ca_work");
      if (proof === "disconnect") await current.webSocketClose(ws);
      if (proof === "clear") await wire({ type: "mail.outbox.clear", key: original.key });
      if (proof === "draft changed") current.feed.sql.exec("UPDATE feed_saved SET version = version + 1");
    }
  } finally { release.resolve(); }
  const result = await waiting;
  if (!pause) assert.equal(result.type, "mail.outbox");
  if (proof === "late") {
    assert.equal(result.items[0].key, original.key);
    assert.equal(result.items[0].state, "sent");
    assert.equal(result.items[0].compose, undefined);
  } else if (proof === "remove" || proof === "clear") assert.equal(live.row(original.key).state, "gone");
  else assert.deepEqual(live.row(original.key), row);
  assert.equal((await wire(commit))?.type, "error");
  await live.run();
  const reads = composio.calls.slice(start);
  assert.equal(reads.some(({ tool }) => tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID"), proof !== "no start");
  assert.deepEqual(reads.filter(({ tool }) => /GMAIL_(REPLY|SEND|DELETE|UPDATE_DRAFT|CREATE_EMAIL_DRAFT)/.test(tool)), []);
  assert.deepEqual([replies(), mine.drafts.get(draft)], [[NEW], revision]);
});

for (const when of ["before review", "after ready", "during commit"]) test(`a fresh permit cannot replace a failed reply: ${when}`, async (t) => {
  const { compose, wire, replies, out, inside, composio, said, mine } = await both(t);
  const mail = compose(NEW, { shown: ["a1"] });
  const prepare = async (compose = mail, hold = 30_000) => {
    const { permit } = await wire({ type: "mail.prepare", compose, hold });
    assert.ok(permit);
    return { type: "mail.commit", compose, hold, permit };
  };
  composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? { status: 400 } : undefined;
  assert.equal((await wire(await prepare(mail, 0))).type, "mail.outbox");
  await until(() => said("mail.outbox").some((one) => one.items.some((row: any) => row.key === mail.key && row.state === "failed")));
  composio.fault = undefined;
  const box = inside.mailDesk.desk.outbox;
  const first = box.row(mail.key);
  const changed = { ...first.mail, text: OLD };
  const replace = () => inside.feed.sql.exec("UPDATE mail_outbox SET mail = ? WHERE key = ?", JSON.stringify(changed), mail.key);
  if (when === "before review") replace();
  const stale = await prepare();
  if (when === "after ready") replace();
  if (when === "during commit") {
    const session = inside.replySession.bind(inside);
    t.mock.method(inside, "replySession", (...args: unknown[]) => {
      const current = session(...args);
      return { ...current, take: async (...check: unknown[]) => {
        const taken = await current.take(...check);
        replace();
        return taken;
      } };
    }, { times: 1 });
  }
  for (const attempt of [stale, stale, undefined]) {
    assert.equal((await wire(attempt ?? await prepare())).type, "error");
    assert.deepEqual(box.row(mail.key), { ...first, mail: changed });
  }
  mine.add({ id: "a2", thread: "a", from: mail.to[0], text: "Friday instead?", at: Date.now() });
  const { thread } = await wire({ type: "mail.thread", thread: "a", account: work });
  assert.ok(thread.seen.includes("a2"));
  const { item } = await wire({ type: "mail.outbox.item", key: mail.key });
  const current = { ...item.compose, shown: thread.seen };
  const accepted = await wire(await prepare(current));
  assert.equal(accepted.items[0].state, "held");
  assert.deepEqual(accepted.items[0].compose, current);
  assert.equal(current.text, OLD);
  assert.deepEqual((await wire({ type: "mail.unsend", key: mail.key })).items, []);
  assert.deepEqual([replies(), out()], [[NEW], []]);
});
