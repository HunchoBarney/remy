import { reviewing } from "./reviewing.ts";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test, type TestContext } from "node:test";
import { connectionKey } from "../src/apps.ts";
import { sha256 } from "../src/homes.ts";
import { FakeComposio, FakeMailbox, type Fault } from "./fake-gmail.ts";
import { memorySql } from "./sqlite.ts";

registerHooks({
  resolve: (specifier, context, next) => specifier === "cloudflare:workers"
    ? { url: "data:text/javascript,export class DurableObject { constructor(ctx,env){this.ctx=ctx;this.env=env} } export class WorkerEntrypoint {}", shortCircuit: true }
    : next(specifier, context),
});
const { Home } = await import("../src/index.ts");
const { Feed } = await import("../src/feed.ts");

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
async function both(t: TestContext, mail = true, firstAt = Date.now() - HOUR) {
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
  } as never, { COMPOSIO_API_KEY: "key", DIRECTORY: directory, MAIL_VIEW: mail ? "on" : undefined } as never);
  const inside = instance as any;
  const homes = [inside];
  t.after(() => { for (const one of homes) for (const timer of one.mailDesk?.desk.outbox.timers.values() ?? []) clearTimeout(timer); });
  let attachment: unknown = { home: "owner", node: "mac", conn: "c1", kind: "mac" };
  const sent: any[] = [];
  const ws = { readyState: 1, serializeAttachment: (value: unknown) => { attachment = structuredClone(value); }, deserializeAttachment: () => structuredClone(attachment), send: (message: string) => { sent.push(JSON.parse(message)); } };
  sockets.push(ws);
  const settle = async () => { while (pending.length) await pending.shift(); };
  t.after(settle);
  let asked = 0;
  /** What answers a request, once everything it started is done. */
  const other = { ...ws, deserializeAttachment: () => ({ home: "owner", node: "mac", conn: "c2", kind: "mac" }) };
  const wire = async (message: Record<string, unknown>, socket = ws) => {
    const id = String(message.id ?? ++asked);
    await instance.webSocketMessage(socket as never, JSON.stringify({ id, ...message }));
    await settle();
    if (message.type === "mail.draft.save") await until(() => sent.some((answer) => answer.id === id));
    return sent.filter((answer) => answer.id === id).at(-1);
  };
  const say = reviewing(wire);
  mine.add({ id: "a1", thread: "a", from: "Dana Wu <dana@acme.example>", subject: "Contract", text: "Can you confirm the 60 day exit?", at: firstAt, labels: ["INBOX", "UNREAD"] });
  const row = async () => (await say({ type: "feed.get", mail: true })).mail.find((one: any) => one.title === "Contract");
  const { id: item } = await row();
  inside.feed.keepDraft(inside.feed.item(item, true) ?? inside.feed.listed(item), OLD);
  const compose = (text: string, more: Record<string, unknown> = {}) => ({ key: "compose-1", account: work, to: ["dana@acme.example"], subject: "Re: Contract", text, thread: "a", ...more });
  return {
    composio, mine, inside, item, sent, row, say, wire, settle, compose, desk: () => (instance as any).mailDeskFor("owner"),
    replace: () => ws.serializeAttachment({ home: "owner", node: "mac", conn: "c3", kind: "mac" }),
    second: (message: Record<string, unknown>) => {
      if (!sockets.includes(other)) sockets.push(other);
      return wire(message, other);
    },
    restart: (enabled = mail) => { homes.push(instance = new Home(inside.ctx, { ...inside.env, MAIL_VIEW: enabled ? "on" : undefined })); },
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

for (const change of ["none", "mapping", "revision", "duplicate", "copied", "incoming"]) test(`Home first, Mail Send before autosave: ${change}`, async (t) => {
  const { say, open, compose, mine, inside, composio, settle, out, mailed } = await both(t);
  const to = "dana@acme.example", args = { thread_id: "a", recipient_email: to, body: OLD };
  const { id, message } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", args) as { id: string; message: { id: string } };
  const { saved_reply: choice } = await open();
  assert.equal(choice.gmail, OLD);
  const entry = () => inside.feed.sql.exec("SELECT version, since, revisions FROM feed_saved").toArray()[0];
  inside.feed.sql.exec("UPDATE feed_saved SET since = since - 10000");
  const before = entry(), first = JSON.parse(before.revisions);
  assert.deepEqual([before.version, first[0].id, first[0].draft], [choice.version, message.id, undefined]);
  const read = async () => (await say({ type: "mail.thread", account: work, thread: "a" })).thread;
  if (change === "duplicate") mine.drafts.set("another", message.id);
  if (change === "revision" || change === "copied") mine.run("GMAIL_UPDATE_DRAFT", { ...args, draft_id: id, ...(change === "copied" && { cc: ["copy@acme.example"] }) });
  const one = await read();
  if (change === "duplicate" || change === "copied") return assert.equal(one.saved_opened, undefined);
  if (change === "revision") return assert.ok(one.saved > choice.version);
  assert.deepEqual([one.saved, one.saved_draft, one.saved_opened], [choice.version, id, message.id]);
  assert.deepEqual(JSON.parse(entry().revisions), [{ ...first[0], draft: id }]);
  assert.equal(entry().since, before.since);
  const files = [{ key: "terms", name: "Terms.pdf", mime: "application/pdf", size: 1 }];
  const mail = compose(NEW, { draft: id, opened: message.id, base: choice.version, shown: ["a1"], opened_cc: [], opened_people: { to: [to], bcc: [] },
    to: ["lee@acme.example", to], cc: ["ana@acme.example"], bcc: ["sam@acme.example"], files });
  await say({ type: "mail.send", compose: mail, hold: 30_000 });
  const box = inside.mailDesk.desk.outbox;
  assert.equal(box.item(mail.key).state, "held");
  if (change === "mapping") {
    mine.drafts.delete(id);
    mine.drafts.set("another", message.id);
    assert.ok((await read()).saved > choice.version);
  }
  if (change === "incoming") mine.add({ id: "a2", thread: "a", from: to, subject: "Contract", text: "Wait", at: Date.now(), labels: ["INBOX"] });
  inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", Date.now() - 10);
  await box.run();
  await settle();
  if (change === "none") {
    await mailed();
    const sent = composio.of("GMAIL_REPLY_TO_THREAD")[0].args;
    assert.deepEqual([sent.recipient_email, sent.extra_recipients, sent.cc, sent.bcc, sent.attachment],
      ["lee@acme.example", [to], ["ana@acme.example"], ["sam@acme.example"], [{ s3key: "terms", name: "Terms.pdf", mimetype: "application/pdf" }]]);
  } else assert.equal(box.item(mail.key).state, "failed");
  assert.deepEqual(out(), change === "none" ? [NEW] : []);
  for (const tool of ["GMAIL_CREATE_EMAIL_DRAFT", "GMAIL_UPDATE_DRAFT", "GMAIL_DELETE_DRAFT", "GMAIL_SEND_DRAFT"]) assert.equal(composio.of(tool).length, 0);
});

for (const upload of [false, true]) for (const cold of [false, true]) for (const action of ["save", "bound save", "restored save", "send"]) for (const change of ["to", "cc", "bcc", "revision", "mapping", "incoming", "base", "missing", "wrong revision", "invalid revision", "wrong draft"]) {
  if (action === "send" && ["missing", "wrong revision", "invalid revision", "wrong draft"].includes(change)) continue;
  test(`a plain Mail reply chosen on Home, ${action} with edited recipients: ${change}, restarted: ${cold}${upload ? ", first upload" : ""}`, async (t) => {
    const { say, compose, open, mine, composio, restart, mailed, out, sent } = await both(t);
    const first = await say({ type: "mail.draft.save", compose: compose(OLD), base: 0 });
    const { draft, opened } = first, key = "compose-2", to = "dana@acme.example", add = ["pat@acme.example"];
    const choice = (await open()).saved_reply;
    assert.deepEqual([choice.version, first.opened], [first.version, mine.drafts.get(draft)]);
    assert.ok(opened);
    if (cold) restart();
    const current = (await say({ type: "mail.thread", account: work, thread: "a" })).thread;
    assert.deepEqual([current.saved, current.saved_draft, current.saved_opened], [choice.version, draft, undefined]);
    const base = choice.version - Number(change === "base");
    const edit = change === "cc" ? { cc: add } : change === "bcc" ? { bcc: add } : { to: [to, ...add] };
    if (change === "revision") {
      mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, thread_id: "a", recipient_email: to, body: OLD });
      assert.notEqual(mine.drafts.get(draft), opened);
    }
    if (change === "mapping") {
      mine.drafts.delete(draft);
      mine.drafts.set("another", opened);
    }
    if (change === "incoming") mine.add({ id: "a2", thread: "a", from: to, subject: "Contract", text: "Wait", at: Date.now(), labels: ["INBOX"] });
    const writes = () => [...mutations(composio), composio.of("GMAIL_CREATE_EMAIL_DRAFT").length];
    const before = writes(), save = action !== "send", allowed = ["to", "cc", "bcc"].includes(change);
    const mail = compose(NEW, { key, ...edit, ...(change !== "missing" && { shown: ["a1"] }),
      ...(upload && { files: [{ key: "new", name: "terms.pdf", mime: "application/pdf", size: 10 }] }),
      ...(action === "bound save" && { draft }), ...(action === "restored save" && { draft, opened, opened_people: { to: [to], bcc: [] }, opened_cc: [] }),
      ...(change === "wrong revision" && { opened: "a1" }),
      ...(change === "invalid revision" && { opened: "?" }),
      ...(change === "wrong draft" && { draft: "another" }) });
    if (save) {
      const saved = await say({ type: "mail.draft.save", compose: mail, base });
      if (allowed) {
        assert.equal(saved.draft, draft);
        assert.ok(saved.version > base && saved.opened && saved.opened !== opened && saved.opened === mine.drafts.get(draft));
      } else assert.ok(saved.changed || saved.type === "error");
    } else {
      await say({ type: "mail.send", compose: { ...mail, draft, base }, hold: 0 });
      if (allowed) await mailed(key);
      else await until(() => sent.some((one) => one.type === "mail.outbox" && one.items?.some((it: any) => it.key === key && it.state === "failed")));
    }
    if (!allowed) return assert.deepEqual([out(), writes(), draftsOf(mine)], [[], before, [OLD]]);
    const calls = composio.of(save ? "GMAIL_UPDATE_DRAFT" : "GMAIL_REPLY_TO_THREAD");
    assert.equal(calls.length, 1);
    const args = calls[0].args;
    assert.deepEqual(args.attachment, upload ? [{ s3key: "new", name: "terms.pdf", mimetype: "application/pdf" }] : undefined);
    assert.equal(composio.of("GMAIL_UPDATE_DRAFT").length, Number(save));
    if (save) assert.equal(args.draft_id, draft);
    assert.deepEqual([args.recipient_email, args.extra_recipients, args.cc ?? [], args.bcc ?? [], args.body ?? args.message_body],
      [to, change === "to" ? add : undefined, edit.cc ?? [], edit.bcc ?? [], NEW]);
    assert.deepEqual(out(), save ? [] : [NEW]);
  });
}

for (const native of [true, false]) for (const home of [true, false]) for (const when of ["before", "during", "after"]) for (const action of ["send", "undo", "edited", "incoming"]) {
  test(`Mail delivery of a chosen ${native ? "Gmail" : "Mail"} draft from ${home ? "Home" : "Mail"}: ${when} autosave, ${action}`, async (t) => {
    const { say, compose, row, mine, inside, composio, settle, out, mailed } = await both(t);
    const args = { thread_id: "a", recipient_email: "dana@acme.example", body: OLD };
    const first = native ? mine.run("GMAIL_CREATE_EMAIL_DRAFT", args) : await say({ type: "mail.draft.save", compose: compose(OLD), base: 0 });
    const read = async () => (await say({ type: "mail.thread", account: work, thread: "a" })).thread;
    const original = await read();
    const choice = (await row()).saved_reply;
    assert.equal(choice.version, original.saved);
    if (native) assert.equal(choice.gmail, OLD);
    const current = await read();
    let draft = current.saved_draft, opened = current.saved_opened, base = current.saved, key = "compose-2";
    assert.deepEqual([base, draft, opened], [choice.version, native ? first.id : first.draft, native ? first.message.id : undefined]);
    if (!home) opened = current.messages.find((one: any) => one.draft === draft).id;
    if (when !== "before") {
      const source = home ? {} : { draft, opened, shown: ["a1"] };
      const saved = await say({ type: "mail.draft.save", compose: compose(NEW, { key, ...source }), base });
      assert.ok(saved.opened && saved.version > base);
      draft = saved.draft;
      base = saved.version;
      opened = when === "during" ? saved.opened : undefined;
      await settle();
    }
    const send = () => say({ type: "mail.send", compose: compose(NEW, { key, draft, base, opened, shown: ["a1"] }), hold: 30_000 });
    await send();
    const held = inside.mailDesk.desk.outbox.item(key);
    const reviewed = mine.drafts.get(draft), words = when === "before" ? OLD : NEW;
    assert.ok(reviewed);
    assert.equal(held.compose.opened, reviewed);
    if (action === "undo") {
      await say({ type: "mail.unsend", key });
      assert.deepEqual([out(), draftsOf(mine), mine.drafts.get(draft)], [[], [words], reviewed]);
      key = "compose-3";
      await send();
    }
    if (action === "edited") {
      mine.run("GMAIL_UPDATE_DRAFT", { ...args, draft_id: draft, body: words });
      assert.notEqual(mine.drafts.get(draft), reviewed);
    }
    if (action === "incoming") mine.add({ id: "a2", thread: "a", from: "dana@acme.example", subject: "Contract", text: "Wait", at: Date.now(), labels: ["INBOX"] });
    const before = mutations(composio), revision = mine.drafts.get(draft);
    inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", Date.now() - 5);
    await inside.mailDesk.desk.outbox.run();
    await settle();
    if (action === "edited" || action === "incoming") {
      assert.equal(inside.mailDesk.desk.outbox.item(key).state, "failed");
      assert.deepEqual([out(), mutations(composio), mine.drafts.get(draft)], [[], before, revision]);
    } else {
      await mailed(key);
      assert.deepEqual(out(), [NEW]);
    }
  });
}

for (const action of ["keep", "use", "newer", "Gmail", "incoming"]) {
  test(`a second window sends its choice before autosave: ${action}`, async (t) => {
    const { say, compose, mine, inside, composio, settle, out, mailed } = await both(t);
    const key = "compose-2";
    const first = await say({ type: "mail.draft.save", compose: compose(OLD), base: 0 });
    const conflict = await say({ type: "mail.draft.save", compose: compose(NEW, { key }), base: 0 });
    const { draft, changed: { version: base, text } } = conflict;
    assert.deepEqual([draft, base, text], [first.draft, first.version, OLD]);
    const picked = action === "use" ? text : NEW;
    if (action === "newer") {
      const next = await say({ type: "mail.draft.save", compose: compose("Wait", { draft }), base });
      assert.ok(next.version > base);
    }
    await say({ type: "mail.send", compose: compose(picked, { key, draft, base, shown: ["a1"] }), hold: 30_000 });
    if (action === "Gmail") mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, thread_id: "a", recipient_email: "dana@acme.example", body: "Wait" });
    if (action === "incoming") mine.add({ id: "a2", thread: "a", from: "dana@acme.example", subject: "Contract", text: "Wait", at: Date.now(), labels: ["INBOX"] });
    const before = mutations(composio), drafts = draftsOf(mine);
    inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", Date.now() - 5);
    await inside.mailDesk.desk.outbox.run();
    await settle();
    if (action === "keep" || action === "use") {
      await mailed(key);
      assert.deepEqual([out(), draftsOf(mine)], [[picked], []]);
    } else {
      assert.equal(inside.mailDesk.desk.outbox.item(key).state, "failed");
      assert.deepEqual([out(), mutations(composio), draftsOf(mine)], [[], before, drafts]);
    }
  });
}

for (const changed of [false, true]) test(`clearing the only attachment discards just that revision (edited: ${changed})`, async (t) => {
  const { say, compose, mine, composio, settle } = await both(t);
  const files = [{ key: "upload", name: "terms.pdf", mime: "application/pdf", size: 10 }];
  const { draft, opened } = await say({ type: "mail.draft.save", compose: compose("", { files }), base: 0 });
  assert.ok(draft && opened);
  const other = mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body: "Beside" });
  if (changed) mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, thread_id: "a", recipient_email: "dana@acme.example", body: "Wait" });
  const result = await say({ type: "mail.draft.discard", account: work, draft, opened });
  await settle();
  assert.equal(result.type, changed ? "error" : "ok");
  assert.equal(composio.of("GMAIL_DELETE_DRAFT").length, changed ? 0 : 1);
  assert.equal(mine.drafts.get(other.id), other.message.id);
  assert.deepEqual(draftsOf(mine), changed ? ["Beside", "Wait"] : ["Beside"]);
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

test("Keep this one: a second composer cannot replace a saved reply edited in Gmail since the choice", async (t) => {
  const { say, compose, mine, composio } = await both(t);
  const first = await say({ type: "mail.draft.save", compose: compose(OLD), base: 0 });
  const keep = (base: number) => say({ type: "mail.draft.save", compose: compose(NEW, { key: "compose-2" }), base });
  assert.equal((await keep(0)).changed.version, first.version);
  const { message } = mine.run("GMAIL_UPDATE_DRAFT", { draft_id: first.draft, thread_id: "a", recipient_email: "dana@acme.example", body: "Wait for the new terms." });
  const answer = await keep(first.version);
  assert.deepEqual([mine.drafts.get(first.draft), composio.of("GMAIL_UPDATE_DRAFT").length, composio.of("GMAIL_DELETE_DRAFT").length], [message.id, 0, 0]);
  assert.ok(answer.changed?.version && answer.changed.version !== first.version);
});

test("Mail cannot save over a phone edit from the version-only autosave refusal", async (t) => {
  const { say, compose, mine, composio, settle } = await both(t);
  const args = { thread_id: "a", recipient_email: "dana@acme.example", body: OLD };
  const { id: draft, message } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", args);
  const read = async () => (await say({ type: "mail.thread", account: work, thread: "a" })).thread;
  const first = await read();
  const edit = (base: number, opened?: string) => say({ type: "mail.draft.save", compose: compose(NEW, { draft, opened }), base });
  const phone = () => mine.run("GMAIL_UPDATE_DRAFT", { ...args, draft_id: draft, body: "Wait for me" }).message.id;
  const second = phone();
  const { changed } = await edit(first.saved, message.id);
  assert.ok(changed.version > first.saved && changed.text === undefined);
  for (const opened of [undefined, message.id]) assert.equal((await edit(changed.version, opened)).type, "error");
  const seen = await read();
  const current = seen.messages.find((one: any) => one.draft === draft);
  assert.deepEqual([current.id, current.text], [second, "Wait for me"]);
  const third = phone();
  assert.ok((await edit(seen.saved, current.id)).changed);
  assert.deepEqual([mine.drafts.get(draft), ...mutations(composio)], [third, 0, 0, 0, 0]);
  const latest = await read();
  assert.equal((await edit(latest.saved, latest.messages.find((one: any) => one.draft === draft).id)).draft, draft);
  await settle();
  assert.deepEqual([draftsOf(mine), ...mutations(composio)], [[NEW], 0, 1, 0, 0]);
});

for (const file of [false, true]) for (const changed of [false, true]) test(`a restored phone edit needs the same revision at dispatch (file: ${file}, changed: ${changed})`, async (t) => {
  const { say, compose, mine, inside, composio, settle, out, mailed } = await both(t);
  const { draft } = await say({ type: "mail.draft.save", compose: compose(OLD), base: 0 });
  const phone = () => mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, thread_id: "a", recipient_email: "dana@acme.example", body: NEW,
    ...(file && { attachment: { s3key: "k", name: "terms.pdf", mimetype: "application/pdf" } }) }).message.id;
  const second = phone();
  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  const current = thread.messages.find((one: any) => one.draft === draft);
  assert.deepEqual([current.id, current.text, current.files.length], [second, NEW, Number(file)]);
  const mail = compose(current.text, { draft, opened: current.id, base: thread.saved, ...(file && { draft_files: true }) });
  await say({ type: "mail.send", compose: mail, hold: 30_000 });
  const revision = changed ? phone() : second;
  inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", Date.now() - 5);
  await inside.mailDesk.desk.outbox.run();
  await settle();
  if (changed) {
    assert.equal(inside.mailDesk.desk.outbox.item(mail.key).state, "failed");
    assert.deepEqual([out(), mine.drafts.get(draft), ...mutations(composio)], [[], revision, 0, 0, 0, 0]);
  } else {
    await mailed();
    assert.deepEqual(out(), [NEW]);
    assert.equal(composio.of("GMAIL_SEND_DRAFT").length, Number(file));
  }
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

test("a reply that went from Chat reports success without retiring unapproved copies", async (t) => {
  const chat = (text: string) => ({ tool: "GMAIL_REPLY_TO_THREAD", account: { app: "gmail", id: "ca_work" }, arguments: { thread_id: "a", recipient_email: "dana@acme.example", message_body: text } });
  for (const text of [NEW, "Call me first."]) {
    const { save, inside, mine, settle, said, row, composio } = await both(t);
    const draft = await save(NEW), revision = mine.drafts.get(draft);
    await inside.mailSentBy("owner", chat(text));
    await settle();
    assert.deepEqual(said("mail.replied"), [{ type: "mail.replied", account: work, thread: "a" }]);
    assert.deepEqual([mine.drafts.get(draft), (await row()).draft, composio.of("GMAIL_DELETE_DRAFT").length], [revision, NEW, 0]);
  }
  const { inside, mine, settle, compose, row, said, composio } = await both(t);
  await inside.mailDeskFor("owner").saveForAgent(work, compose(NEW), []);
  assert.deepEqual([mine.drafts.size, (await row()).draft], [1, NEW]);
  const [draft] = mine.drafts.keys();
  const revision = mine.drafts.get(draft);
  await inside.mailSentBy("owner", chat("Call me first."));
  await inside.mailSentBy("owner", { ...chat(NEW), drafts: [draft] });
  await settle();
  assert.deepEqual([mine.drafts.get(draft), said("mail.replied").length, composio.of("GMAIL_DELETE_DRAFT").length], [revision, 2, 0]);
});

test("a Chat draft handle or a promise to keep it never retires a later save", async (t) => {
  for (const promised of [false, true]) {
    const { say, compose, inside, mine, settle, said, composio, row } = await both(t);
    const first = await say({ type: "mail.draft.save", compose: compose(NEW), base: 0 });
    const action = { tool: "GMAIL_SEND_DRAFT", account: { app: "gmail", id: "ca_work" }, arguments: { draft_id: first.draft }, ...(promised && { drafts: [first.draft] }) };
    const next = await say({ type: "mail.draft.save", compose: compose(NEW, { key: "compose-2", draft: first.draft }), base: first.version });
    const revision = mine.drafts.get(next.draft);
    assert.ok(revision && next.version > first.version);
    await inside.mailSentBy("owner", action);
    await settle();
    assert.deepEqual(said("mail.replied"), [{ type: "mail.replied", account: work, thread: "a" }]);
    assert.deepEqual([mine.drafts.get(next.draft), (await row()).saved_reply.version, composio.of("GMAIL_DELETE_DRAFT").length], [revision, next.version, 0]);
  }
});

test("an agent's draft is the conversation's one draft, and never takes the place of his own", async (t) => {
  const { inside, mine, save, row, compose } = await both(t);
  const desk = inside.mailDeskFor("owner");
  await desk.saveForAgent(work, compose(OLD, { key: "one" }), []);
  await desk.saveForAgent(work, compose(NEW, { key: "two" }), [OLD]);
  assert.deepEqual([mine.drafts.size, (await row()).draft], [1, NEW]);
  await save("Mine.", { draft: [...mine.drafts.keys()][0] });
  await assert.rejects(desk.saveForAgent(work, compose(OLD, { key: "three" }), ["Mine."]), /already begun/);
  assert.deepEqual([mine.drafts.size, (await row()).draft], [1, "Mine."]);
});

test("an agent hears that a reply with a newer Gmail revision was not replaced", async (t) => {
  const { inside, mine, compose, composio } = await both(t);
  const desk = inside.mailDeskFor("owner");
  await desk.saveForAgent(work, compose(OLD, { key: "one" }), []);
  const [draft] = mine.drafts.keys();
  const { message } = mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, thread_id: "a", recipient_email: "dana@acme.example", body: OLD });
  composio.calls.length = 0;
  await assert.rejects(desk.saveForAgent(work, compose(NEW, { key: "two" }), [OLD]), /weren't saved/);
  assert.deepEqual([mine.drafts.get(draft), composio.of("GMAIL_CREATE_EMAIL_DRAFT").length, ...mutations(composio)], [message.id, 0, 0, 0, 0, 0]);
});

test("while Mail is saving, the older reply can't go from Home", async (t) => {
  const { composio, inside, say, compose, reply, replies, row } = await both(t);
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  composio.delay = (tool) => tool === "GMAIL_CREATE_EMAIL_DRAFT" ? held : undefined;
  const saving = say({ type: "mail.draft.save", compose: compose(NEW) });
  await until(() => !!inside.feed.sql.exec("SELECT 1 FROM feed_saved").toArray().length);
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
    inside.feed.sql.exec("UPDATE mail_outbox SET state = ?, due = NULL", state);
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
  await until(() => sent.some((answer) => answer.type === "mail.outbox" && answer.items?.some((one: any) => one.state === "sent")));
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
  assert.equal((await say({ type: "mail.draft.discard", draft, account: work })).type, "error");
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
  assert.ok(opened);
  const plain = await save(NEW);
  assert.notEqual(plain, draft);
  assert.equal((await say({ type: "mail.draft.discard", draft, account: work })).type, "error");
  assert.equal(mine.drafts.get(draft), opened);
  await say({ type: "mail.draft.discard", draft, opened, account: work });
  assert.deepEqual([[...mine.drafts.keys()], (await row()).draft], [[plain], NEW]);
});

async function reviewAgain(inside: any, say: (frame: any) => Promise<any>, out: () => string[], key = "compose-1") {
  const item = inside.mailDesk.desk.outbox.item(key);
  assert.deepEqual([item.state, out()], ["failed", []]);
  const { compose } = item;
  assert.ok(compose.draft && compose.base && compose.opened);
  await say({ type: "mail.send", compose: { ...compose, shown: ["a1"] }, hold: 0 });
  await inside.mailDesk.desk.outbox.run();
}

test("sending one message from Mail leaves another he began in the same conversation", async (t) => {
  const { save, say, compose, inside, sent, row, out } = await both(t);
  const draft = await save(OLD);
  await say({ type: "mail.send", compose: compose(OLD, { draft }), hold: 30_000 });
  await save(NEW, { key: "compose-2" });
  inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", Date.now() - 10);
  await inside.mailDesk.desk.outbox.run();
  await reviewAgain(inside, say, out);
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

for (const when of ["before", "during"]) test(`a file added in Gmail ${when} Home's Send stays with that exact revision`, async (t) => {
  const { save, row, reply, mine, said, composio, replies, out, item } = await both(t);
  const draft = await save(NEW);
  const saved = (await row()).saved_reply.version;
  let revision: string | undefined;
  const attach = () => {
    revision = mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, thread_id: "a", recipient_email: "dana@acme.example", attachment: [{ s3key: "x", name: "a.pdf", mimetype: "application/pdf" }], body: NEW }).message.id;
  };
  if (when === "before") attach();
  else composio.delay = async (tool) => { if (tool === "GMAIL_REPLY_TO_THREAD") attach(); };
  const result = await reply(NEW, { saved });
  assert.ok(revision);
  assert.deepEqual([mine.drafts.size, mine.drafts.get(draft), mine.get(revision)?.files?.[0].name, composio.of("GMAIL_DELETE_DRAFT").length], [1, revision, "a.pdf", 0]);
  if (when === "before") {
    assert.match(result.error, /unsent draft/);
    assert.deepEqual([result.type, replies(), out(), said("mail.replied")], ["error", [], [], []]);
  } else {
    assert.deepEqual([result.sent, replies(), out(), said("mail.replied").length, said("mail.replied")[0].draft], [[item], [NEW], [NEW], 1, undefined]);
  }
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

test("what another window saves in a draft that is going stays", async (t) => {
  const { save, say, compose, mine, inside, mailed, composio, row, out } = await both(t);
  const draft = await save(OLD);
  await say({ type: "mail.send", compose: compose(OLD, { draft }), hold: 30_000 });
  const second = await save(NEW, { draft, key: "compose-2" });
  inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", Date.now() - 5);
  await inside.mailDesk.desk.outbox.run();
  await reviewAgain(inside, say, out);
  await mailed();
  assert.deepEqual([...mine.drafts.keys()], [second]);
  const hold = Promise.withResolvers<void>();
  composio.delay = (tool) => tool === "GMAIL_DELETE_DRAFT" ? hold.promise : undefined;
  const discarding = say({ type: "mail.draft.discard", account: work, draft: second, opened: mine.drafts.get(second) });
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
  await second.say({ type: "mail.send", compose: second.compose("Yes"), hold: 0 });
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
    await say({ type: "mail.send", compose: compose("Yes", { draft }), hold: 0 });
    await mailed();
    assert.deepEqual(out(), ["Yes", "Yes"]);
  });
  await t.test("one that went doesn't go again once the first is forgotten", async (t) => {
    const { say, compose, draft, mailed, out, inside } = await again(t, false);
    inside.feed.sql.exec("UPDATE mail_from_home SET at = at - 660000 WHERE draft IS NULL");
    await say({ type: "mail.send", compose: compose("Yes", { draft }), hold: 0 });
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
  await say({ type: "mail.send", compose: compose("Yes", { key: "compose-2" }), hold: 0 });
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

test("a draft he discards in one window goes from the others", async (t) => {
  const { save, say, said, compose } = await both(t);
  const draft = await save(OLD);
  await say({ type: "mail.draft.discard", draft, account: work });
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

test("a reply Home couldn't show him stays when an older Home sends another without asking", async (t) => {
  for (const field of ["cc", "bcc"] as const) for (const native of [false, true]) {
    const { save, row, reply, replies, mine, say, compose, item, said, composio } = await both(t);
    const copies = { [field]: ["bob@acme.example"] };
    const id = native ? mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body: NEW, ...copies }).id : await save(NEW, copies);
    const revision = mine.drafts.get(id)!;
    await say({ type: "mail.thread", account: work, thread: "a" });
    const { draft, saved_reply } = await row();
    assert.deepEqual([draft, saved_reply.gmail], [undefined, undefined]);
    const over = saved_reply.version;
    assert.match((await reply("Call me first.", { over })).failed[0].error, /Review.*Mail/);
    for (const key of ["compose-1", "compose-2"]) {
      const answer = await say(fromHome(item, OLD, { key, over }));
      assert.deepEqual(answer.sent, []);
      for (const target of [undefined, id]) {
        const keep = await say({ type: "mail.draft.save", compose: compose(OLD, { key, draft: target }), base: over });
        assert.match(keep.error, /Mail|Gmail/);
      }
    }
    assert.deepEqual([replies(), said("mail.replied"), draftsOf(mine), mine.drafts.get(id), mine.get(revision)?.[field]], [[], [], [NEW], revision, "bob@acme.example"]);
    assert.deepEqual(["GMAIL_CREATE_EMAIL_DRAFT", "GMAIL_UPDATE_DRAFT", "GMAIL_DELETE_DRAFT"].map((tool) => composio.of(tool).length), [native ? 0 : 1, 0, 0]);
    const edit = await say({ type: "mail.draft.save", compose: compose(OLD, { key: "compose-2", draft: id, opened: revision, ...copies }), base: over });
    assert.equal(edit.draft, id);
    const updated = mine.get(mine.drafts.get(id)!)!;
    assert.deepEqual([updated.text, updated[field]], [OLD, "bob@acme.example"]);
  }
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

for (const body of ["", "Same preview"]) test(`Keep this one: changing a Gmail draft with ${body ? "the same" : "an empty"} preview before autosave needs a fresh choice`, async (t) => {
  const { say, compose, mine, composio } = await both(t);
  const args = { thread_id: "a", recipient_email: "dana@acme.example", body };
  const { id } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", args);
  mine.get(mine.drafts.get(id)!)!.bytes = Buffer.from("Not finished");
  const { saved } = (await say({ type: "mail.thread", account: work, thread: "a" })).thread;
  assert.ok(saved);
  const { message } = mine.run("GMAIL_UPDATE_DRAFT", { ...args, draft_id: id });
  mine.get(message.id)!.bytes = Buffer.from("No, please wait");
  const result = await say({ type: "mail.draft.save", compose: compose(NEW), base: saved });
  assert.deepEqual([mine.drafts.get(id), composio.of("GMAIL_DELETE_DRAFT").length], [message.id, 0]);
  assert.equal(composio.of("GMAIL_CREATE_EMAIL_DRAFT").length + composio.of("GMAIL_UPDATE_DRAFT").length, 0);
  assert.ok(result.changed?.version && result.changed.version !== saved);
});

test("Keep this one: a Gmail edit while saving survives cleanup even with the same words", async (t) => {
  const { say, compose, mine, composio } = await both(t);
  const args = { thread_id: "a", recipient_email: "dana@acme.example", body: "Written in Gmail" };
  const { id } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", args);
  const { saved } = (await say({ type: "mail.thread", account: work, thread: "a" })).thread;
  composio.delay = (tool) => {
    if (tool === "GMAIL_CREATE_EMAIL_DRAFT") mine.run("GMAIL_UPDATE_DRAFT", { ...args, draft_id: id });
    return undefined;
  };
  assert.ok((await say({ type: "mail.draft.save", compose: compose(NEW), base: saved })).draft);
  assert.deepEqual([draftsOf(mine), composio.of("GMAIL_DELETE_DRAFT").length], [[args.body, NEW].sort(), 0]);
});

test("Keep this one: a Gmail edit during CREATE holds Send even when the new words look like the saved reply", async (t) => {
  const { say, compose, mine, composio, item, replies } = await both(t);
  const args = { thread_id: "a", recipient_email: "dana@acme.example", body: OLD };
  const { id } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", args);
  const { saved } = (await say({ type: "mail.thread", account: work, thread: "a" })).thread;
  composio.delay = async (tool) => {
    if (tool !== "GMAIL_CREATE_EMAIL_DRAFT") return;
    const { message } = mine.run("GMAIL_UPDATE_DRAFT", { ...args, draft_id: id, body: `${NEW}\nOn Dec 25, 2026 Dana wrote:\n> Question` });
    mine.get(message.id)!.bytes = Buffer.from("Not the same reply.");
  };
  const kept = await say({ type: "mail.draft.save", compose: compose(NEW), base: saved });
  assert.ok(kept.version && mine.drafts.has(id));
  await say(fromHome(item, NEW, { over: kept.version }));
  assert.deepEqual([replies(), mine.drafts.size, composio.of("GMAIL_DELETE_DRAFT").length], [[], 2, 0]);
});

for (const when of ["immediately", "after autosave"]) test(`Keep this one: Send ${when} retires only the reviewed plain Gmail reply`, async (t) => {
  const { say, open, compose, mine, item, replies } = await both(t);
  mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body: OLD });
  const { saved_reply } = await open();
  const over = when === "immediately" ? saved_reply.version : (await say({ type: "mail.draft.save", compose: compose(NEW), base: saved_reply.version })).version;
  assert.ok(over);
  await say(fromHome(item, NEW, { over }));
  assert.deepEqual([replies(), draftsOf(mine)], [[NEW], []]);
  assert.equal(saved_reply.gmail, OLD);
});

test("Keep this one: an edit during immediate Send survives even with the same preview", async (t) => {
  const { say, open, mine, item, replies, composio } = await both(t);
  const args = { thread_id: "a", recipient_email: "dana@acme.example", body: OLD };
  const { id } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", args);
  const { saved_reply } = await open();
  let revision: string | undefined;
  composio.delay = async (tool) => {
    if (tool !== "GMAIL_REPLY_TO_THREAD") return;
    const { message } = mine.run("GMAIL_UPDATE_DRAFT", { ...args, draft_id: id });
    mine.get(message.id)!.bytes = Buffer.from("Still checking.");
    revision = message.id;
  };
  const sent = await say(fromHome(item, NEW, { over: saved_reply.version }));
  assert.ok(revision);
  assert.deepEqual([sent.sent, replies(), mine.drafts.get(id), composio.of("GMAIL_DELETE_DRAFT").length], [[item], [NEW], revision, 0]);
});

test("Keep this one: he can review the changed draft and choose again without reopening Mail", async (t) => {
  const { say, compose, mine, row } = await both(t);
  const args = { thread_id: "a", recipient_email: "dana@acme.example", body: OLD };
  const { id } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", args);
  const { saved } = (await say({ type: "mail.thread", account: work, thread: "a" })).thread;
  mine.run("GMAIL_UPDATE_DRAFT", { ...args, draft_id: id, body: "Please wait." });
  const save = (base: number) => say({ type: "mail.draft.save", compose: compose(NEW), base });
  const { changed } = await save(saved);
  const next = (await row()).saved_reply;
  assert.notEqual(changed.version, saved);
  assert.equal(next.version, changed.version);
  assert.ok((await save(changed.version)).version);
  assert.deepEqual([next.gmail, draftsOf(mine)], ["Please wait.", [NEW]]);
});

test("Home Send without a saved reply cannot retire one saved while Gmail answers", async (t) => {
  const { say, compose, item, sent, mine, composio, replies, said } = await both(t);
  const held = Promise.withResolvers<void>();
  composio.delay = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? held.promise : undefined;
  const sending = say(fromHome(item, OLD));
  await until(() => replies().length === 1);
  const saving = say({ type: "mail.draft.save", compose: compose(OLD, { key: "compose-2" }), base: 0 });
  const newer = () => sent.find((one) => one.type === "mail.draft" && one.version);
  try {
    await until(() => Boolean(newer()));
  } finally {
    held.resolve();
  }
  const revision = mine.drafts.get(newer().draft);
  assert.ok(revision);
  const [answer, saved] = await Promise.all([sending, saving]);
  assert.deepEqual([answer.sent, replies(), mine.drafts.get(saved.draft), composio.of("GMAIL_DELETE_DRAFT").length], [[item], [OLD], revision, 0]);
  assert.deepEqual(said("mail.replied"), [{ type: "mail.replied", account: work, thread: "a", key: "compose-1" }]);
});

for (const next of ["original", "saved again", "new inbound"]) test(`Mail checks which question Home answered after lost confirmation: ${next}`, async (t) => {
  const { say, compose, item, asksAgain, composio, mine, replies, out, restart, settle, sent, inside } = await both(t);
  const first = await say({ type: "mail.draft.save", compose: compose("Yes"), base: 0 });
  const original = mine.drafts.get(first.draft);
  composio.fault = unclear("lost");
  assert.ok((await say(fromHome(item, "Yes", { over: first.version }))).failed[0].maybe_sent);
  composio.fault = undefined;
  if (next === "new inbound") {
    const went = mine.messages.find((one) => one.labels.includes("SENT"))!;
    if (!(went.at % 1000)) went.at++;
    await new Promise((done) => setTimeout(done, 15));
    await asksAgain(Date.now());
  }
  const now = next === "original" ? first : await say({ type: "mail.draft.save", compose: compose("Yes", { draft: first.draft }), base: first.version });
  const revision = mine.drafts.get(now.draft);
  assert.ok(revision && now.draft === first.draft && (revision === original) === (next === "original"));
  restart();
  await say({ type: "mail.send", compose: compose("Yes", { draft: now.draft, base: now.version, ...(next === "new inbound" && { shown: ["a1", "a2"] }) }), hold: 0 });
  const held = next === "saved again";
  await until(() => sent.some((one) => one.type === "mail.outbox" && one.items?.some((it: any) => it.state === (held ? "failed" : "sent"))));
  await settle();
  if (next === "original") {
    assert.deepEqual([mine.drafts.get(now.draft), composio.of("GMAIL_DELETE_DRAFT").length], [original, 0]);
    assert.deepEqual((await say(fromHome(item, "Yes", { over: first.version }))).sent, [item]);
    await settle();
  }
  const answers = next === "new inbound" ? ["Yes", "Yes"] : ["Yes"];
  assert.deepEqual([replies(), out()], [answers, answers]);
  assert.deepEqual([mine.drafts.get(now.draft), composio.of("GMAIL_DELETE_DRAFT").length], [held ? revision : undefined, held ? 0 : 1]);
  assert.equal(inside.feed.sql.exec("SELECT version FROM feed_saved").toArray()[0]?.version, held ? now.version : undefined);
});

test("proof of an earlier send never retires a new save with the same words", async (t) => {
  for (const laterItem of [false, true]) {
    const { say, compose, item, asksAgain, composio, mine, replies } = await both(t);
    const first = await say({ type: "mail.draft.save", compose: compose(NEW), base: 0 });
    composio.fault = unclear("lost");
    assert.ok((await say(fromHome(item, NEW, { over: first.version }))).failed[0].maybe_sent);
    composio.fault = undefined;
    const next = await say({ type: "mail.draft.save", compose: compose(NEW, { draft: first.draft }), base: first.version });
    const revision = mine.drafts.get(next.draft);
    assert.ok(revision && next.version > first.version);
    const id = laterItem ? (await asksAgain(Date.now())).id : item;
    const proof = await say(fromHome(id, NEW, { over: next.version }));
    if (laterItem) assert.match(proof.failed[0].error, /did go/);
    else assert.deepEqual(proof.sent, [item]);
    assert.deepEqual([replies(), mine.drafts.get(next.draft), composio.of("GMAIL_DELETE_DRAFT").length], [[NEW], revision, 0]);
  }
});

test("a missed reply autosave acknowledgment cannot lend its cached draft to a separate answer", async (t) => {
  const { say, compose, mine, composio, settle } = await both(t);
  const first = await say({ type: "mail.draft.save", compose: compose(OLD), base: 0 });
  const changed = await say({ type: "mail.draft.save", compose: compose(NEW, { draft: first.draft }), base: first.version });
  const revision = mine.drafts.get(first.draft);
  assert.ok(revision && revision !== first.opened);
  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  assert.equal(thread.saved, changed.version);
  const before = mutations(composio);
  for (const base of [0, first.version]) {
    const stale = await say({ type: "mail.draft.save", compose: compose("My local edit", base ? { draft: first.draft } : {}), base });
    assert.equal(stale.changed?.version, changed.version);
    assert.deepEqual([mine.drafts.get(first.draft), mutations(composio)], [revision, before]);
  }
  const separate = await say({ type: "mail.draft.save", compose: compose("My local edit", { key: "compose-2" }) });
  await settle();
  assert.ok(separate.draft && separate.draft !== first.draft);
  assert.deepEqual([mine.drafts.get(first.draft), draftsOf(mine).sort(), mutations(composio)], [revision, [NEW, "My local edit"].sort(), before]);
});

function mutations(composio: Awaited<ReturnType<typeof both>>["composio"]) {
  return ["GMAIL_REPLY_TO_THREAD", "GMAIL_UPDATE_DRAFT", "GMAIL_SEND_DRAFT", "GMAIL_DELETE_DRAFT"].map((tool) => composio.of(tool).length);
}

test("an explicit older Gmail revision cannot borrow a newer base or the primary draft's approval", async (t) => {
  for (const secondary of [true, false]) {
    const { say, compose, mine, composio, inside, mailed, out } = await both(t);
    const first = await say({ type: "mail.draft.save", compose: compose(OLD), base: 0 });
    const other = { thread_id: "a", recipient_email: "dana@acme.example", body: OLD };
    const draft = secondary ? (mine.run("GMAIL_CREATE_EMAIL_DRAFT", other) as { id: string }).id : first.draft;
    const opened = mine.drafts.get(draft);
    const next = secondary ? undefined : await say({ type: "mail.draft.save", compose: compose(OLD, { draft }), base: first.version });
    if (secondary) mine.run("GMAIL_UPDATE_DRAFT", { ...other, draft_id: draft });
    const revision = mine.drafts.get(draft);
    assert.ok(opened && revision && opened !== revision);
    const writes = mutations(composio);
    await say({ type: "mail.send", compose: compose(NEW, { draft, base: next?.version, opened }), hold: 0 });
    await until(() => inside.mailDesk.desk.outbox.item("compose-1").state === "failed");
    assert.deepEqual([out(), mine.drafts.get(draft), mutations(composio)], [[], revision, writes]);
    await say({ type: "mail.outbox.clear", key: "compose-1" });
    const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
    const read = thread.messages.find((one: any) => one.draft === draft);
    assert.equal(read.id, revision);
    await say({ type: "mail.send", compose: compose(NEW, { key: "compose-2", draft, base: next?.version, opened: read.id }), hold: 0 });
    await mailed("compose-2");
    assert.deepEqual(out(), [NEW]);
  }
});

test("an edit after Gmail accepts Mail's reply keeps the replacement and one delivery", async (t) => {
  const { say, compose, mine, composio, mailed, out, settle } = await both(t);
  const { draft, version, opened } = await say({ type: "mail.draft.save", compose: compose(OLD), base: 0 });
  const run = mine.run.bind(mine);
  mine.run = (tool, args) => {
    const result = run(tool, args);
    if (tool === "GMAIL_REPLY_TO_THREAD") run("GMAIL_UPDATE_DRAFT", { draft_id: draft, thread_id: "a", recipient_email: "dana@acme.example", body: NEW });
    return result;
  };
  const action = { type: "mail.send", compose: compose(OLD, { draft, base: version, opened }), hold: 0 };
  await say(action);
  await mailed();
  await settle();
  await say(action);
  assert.deepEqual([out(), draftsOf(mine), ...mutations(composio)], [[OLD], [NEW], 1, 0, 0, 0]);
});

for (const changed of [false, true]) test(`Mail sends a final edit against its own confirmed autosave (changed: ${changed})`, async (t) => {
  const { say, compose, save, mine, out, composio, mailed, settle, inside } = await both(t);
  const draft = await save(OLD);
  await say({ type: "mail.send", compose: compose(NEW, { draft }), hold: 30_000 });
  if (changed) mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, thread_id: "a", recipient_email: "dana@acme.example", body: OLD });
  const revision = mine.drafts.get(draft);
  assert.ok(revision);
  inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", Date.now() - 5);
  await inside.mailDesk.desk.outbox.run();
  if (changed) {
    const held = inside.mailDesk.desk.outbox.item("compose-1");
    assert.deepEqual([held.state, held.compose.text], ["failed", NEW]);
    assert.match(held.error, /changed this draft somewhere else/);
    assert.deepEqual([out(), mine.drafts.get(draft), ...mutations(composio)], [[], revision, 0, 0, 0, 0]);
    await say({ type: "mail.outbox.clear", key: held.key });
    const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
    const opened = thread.messages.find((one: any) => one.draft === draft).id;
    assert.equal(opened, revision);
    await say({ type: "mail.send", compose: compose(NEW, { key: "compose-2", draft, base: thread.saved, opened }), hold: 0 });
  }
  await mailed(changed ? "compose-2" : "compose-1");
  await settle();
  assert.deepEqual([out(), mine.drafts.get(draft), composio.of("GMAIL_DELETE_DRAFT").length], [[NEW], changed ? revision : undefined, changed ? 0 : 1]);
});

for (const undo of [false, true]) for (const edited of [false, true]) for (const refresh of [false, true]) test(`a first autosave pending at Send stays (Undo: ${undo}, Gmail edit: ${edited}, refresh: ${refresh})`, async (t) => {
  const { say, compose, mine, composio, inside, mailed, settle, replies, out } = await both(t);
  const hold = Promise.withResolvers<void>();
  composio.delay = (tool) => tool === "GMAIL_CREATE_EMAIL_DRAFT" ? hold.promise : undefined;
  const saving = say({ type: "mail.draft.save", compose: compose(OLD), base: 0 });
  await until(() => composio.of("GMAIL_CREATE_EMAIL_DRAFT").length === 1);
  try {
    await say({ type: "mail.send", compose: compose(OLD), hold: 30_000 });
  } finally { hold.resolve(); }
  const { draft, version } = await saving;
  if (edited) mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, thread_id: "a", recipient_email: "dana@acme.example", body: OLD });
  const revision = mine.drafts.get(draft);
  assert.ok(revision);
  const current = () => inside.feed.sql.exec("SELECT version, state, draft, composer, revisions FROM feed_saved").toArray()[0];
  if (refresh) {
    const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
    assert.equal(thread.saved_draft, draft);
    assert.equal(thread.saved, current().version);
  }
  const before = current();
  if (refresh && edited) {
    assert.ok(before.version > version);
    assert.deepEqual([before.state, before.draft, before.composer], ["native", null, ""]);
    assert.deepEqual(JSON.parse(before.revisions).map((one: { id: string; draft: string }) => [one.id, one.draft]), [[revision, draft]]);
  } else assert.equal(before.version, version);
  if (refresh && edited) assert.equal((await say({ type: "mail.draft.discard", account: work, draft, opened: revision })).type, "error");
  const discard = () => say({ type: "mail.draft.discard", account: work, draft });
  assert.equal((await discard()).type, "error");
  if (undo) await say({ type: "mail.unsend", key: "compose-1" });
  else {
    inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", Date.now() - 10);
    await inside.mailDesk.desk.outbox.run();
    assert.deepEqual([inside.mailDesk.desk.outbox.item("compose-1").state, replies(), out()], ["failed", [], []]);
    await say({ type: "mail.send", compose: compose(OLD, { key: "compose-2", shown: ["a1"] }), hold: 0 });
    await mailed("compose-2");
  }
  await settle();
  if (edited) assert.equal((await discard()).type, "error");
  assert.deepEqual([replies(), out()], undo ? [[], []] : [[OLD], [OLD]]);
  assert.deepEqual([mine.drafts.get(draft), composio.of("GMAIL_DELETE_DRAFT").length], [revision, 0]);
  assert.deepEqual(current(), before);
});

test("a Gmail edit stays when only the older draft mapping survives", async (t) => {
  const { say, save, mine, composio } = await both(t);
  const draft = await save(OLD, { files: [{ key: "k", name: "a.pdf", mime: "application/pdf", size: 1 }] });
  const plain = await save(NEW);
  const { message } = mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, thread_id: "a", recipient_email: "dana@acme.example", body: OLD });
  assert.notEqual(plain, draft);
  assert.equal((await say({ type: "mail.draft.discard", account: work, draft })).type, "error");
  assert.deepEqual([mine.drafts.get(draft), composio.of("GMAIL_DELETE_DRAFT").length], [message.id, 0]);
});

test("a refreshed Gmail reply needs its newly opened revision even without the original save mapping", async (t) => {
  const { say, save, mine, composio, inside } = await both(t);
  const draft = await save(OLD);
  const old = mine.drafts.get(draft);
  const { message } = mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, thread_id: "a", recipient_email: "dana@acme.example", body: OLD });
  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  const opened = thread.messages.find((one: { draft?: string }) => one.draft === draft).id;
  assert.equal(opened, message.id);
  inside.feed.sql.exec("DELETE FROM feed_made WHERE draft = ?", draft);
  const discard = (opened?: string) => say({ type: "mail.draft.discard", account: work, draft, opened });
  for (const stale of [undefined, old]) assert.equal((await discard(stale)).type, "error");
  assert.deepEqual([mine.drafts.get(draft), composio.of("GMAIL_DELETE_DRAFT").length], [opened, 0]);
  assert.equal((await discard(opened)).type, "ok");
  assert.deepEqual([mine.drafts.has(draft), composio.of("GMAIL_DELETE_DRAFT").length], [false, 1]);
});

test("an ID-only update cannot borrow the previous Gmail acknowledgment", async (t) => {
  const { say, compose, mine, composio, inside } = await both(t);
  const first = await say({ type: "mail.draft.save", compose: compose(OLD), base: 0 });
  const run = mine.run.bind(mine);
  mine.run = (tool, args) => {
    const result = run(tool, args);
    return tool === "GMAIL_UPDATE_DRAFT" ? { id: args.draft_id } : result;
  };
  const second = await say({ type: "mail.draft.save", compose: compose(NEW, { draft: first.draft }), base: first.version });
  const { draft } = second;
  const current = mine.drafts.get(draft);
  assert.ok(current && first.opened && current !== first.opened && second.version > first.version);
  assert.equal(draft, first.draft);
  assert.equal(second.opened, undefined);
  assert.equal(inside.feed.sql.exec("SELECT revisions FROM feed_saved").toArray()[0].revisions, null);
  const discard = (opened?: string) => say({ type: "mail.draft.discard", account: work, draft, opened });
  for (const stale of [undefined, first.opened]) assert.equal((await discard(stale)).type, "error");
  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  const shown = thread.messages.find((one: { draft?: string }) => one.draft === draft);
  assert.deepEqual([shown.id, shown.text, mine.drafts.get(draft), composio.of("GMAIL_DELETE_DRAFT").length], [current, NEW, current, 0]);
  assert.equal((await discard(shown.id)).type, "ok");
  assert.equal(mine.drafts.has(draft), false);
});

for (const missing of ["failed", "metadata"]) test(`a preview cannot stand in for a Gmail edit after restart (full read: ${missing})`, async (t) => {
  const { say, compose, mine, restart, composio } = await both(t);
  const { draft, opened } = await say({ type: "mail.draft.save", compose: compose(OLD), base: 0 });
  mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, thread_id: "a", recipient_email: "dana@acme.example", body: NEW });
  const current = mine.drafts.get(draft);
  assert.ok(current && current !== opened);
  restart();
  const run = mine.run.bind(mine);
  const preview = { messageId: current, threadId: "a", labelIds: ["DRAFT"], messageTimestamp: new Date().toISOString(), preview: { body: "Please hold" } };
  mine.run = (tool, args) => {
    if (tool === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" && args.message_id === current) return preview;
    const result = run(tool, args);
    if (tool !== "GMAIL_FETCH_MESSAGE_BY_THREAD_ID") return result;
    const { messages } = result as { messages: { messageId: string }[] };
    return { messages: messages.map((one) => one.messageId === current ? preview : one) };
  };
  if (missing === "failed") composio.fault = (tool, _, args) => tool === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" && args.message_id === current ? { status: 400 } : undefined;
  const read = async () => (await say({ type: "mail.thread", account: work, thread: "a" })).thread.messages.find((one: { draft?: string }) => one.draft === draft);
  const partial = await read();
  assert.deepEqual([partial.id, partial.more, partial.text, partial.html], [current, true, undefined, undefined]);
  assert.ok(composio.of("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID").some(({ args }) => args.message_id === current));
  assert.equal((await say({ type: "mail.body", account: work, message: current })).type, "error");
  mine.run = run;
  composio.fault = undefined;
  const discard = (revision?: string) => say({ type: "mail.draft.discard", account: work, draft, opened: revision });
  for (const stale of [undefined, opened]) assert.equal((await discard(stale)).type, "error");
  assert.deepEqual([mine.drafts.get(draft), composio.of("GMAIL_DELETE_DRAFT").length], [current, 0]);
  const whole = await read();
  assert.deepEqual([whole.id, whole.text, whole.more], [current, NEW, undefined]);
  assert.equal((await discard(whole.id)).type, "ok");
});

test("a replacement saved in Mail cannot be discarded with the first acknowledgment or ID alone", async (t) => {
  const { say, compose, mine, composio } = await both(t);
  const first = await say({ type: "mail.draft.save", compose: compose(OLD), base: 0 });
  const { draft, opened } = await say({ type: "mail.draft.save", compose: compose(OLD, { draft: first.draft, key: "compose-2" }), base: first.version });
  assert.equal(draft, first.draft);
  assert.ok(first.opened && opened && opened !== first.opened);
  const discard = (revision?: string) => say({ type: "mail.draft.discard", account: work, draft, opened: revision });
  for (const stale of [undefined, first.opened]) assert.equal((await discard(stale)).type, "error");
  assert.deepEqual([mine.drafts.get(draft), composio.of("GMAIL_DELETE_DRAFT").length], [opened, 0]);
  assert.equal((await discard(opened)).type, "ok");
  assert.deepEqual([mine.drafts.has(draft), composio.of("GMAIL_DELETE_DRAFT").length], [false, 1]);
});

for (const restore of [false, true]) test(`discard after two autosaves needs the last shown copy (Gmail edit and restart: ${restore})`, async (t) => {
  const { say, compose, mine, composio, restart } = await both(t);
  const first = await say({ type: "mail.draft.save", compose: compose(OLD), base: 0 });
  const second = await say({ type: "mail.draft.save", compose: compose(NEW, { draft: first.draft }), base: first.version });
  const { draft } = second;
  assert.equal(draft, first.draft);
  assert.ok(first.opened && second.opened && first.opened !== second.opened);
  const discard = (opened?: string) => say({ type: "mail.draft.discard", account: work, draft, opened });
  for (const stale of [undefined, first.opened]) assert.equal((await discard(stale)).type, "error");
  let reviewed = second.opened;
  if (restore) {
    restart();
    const { message } = mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, thread_id: "a", recipient_email: "dana@acme.example", body: "Edited in Gmail" });
    const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
    reviewed = thread.messages.find((one: { draft?: string }) => one.draft === draft).id;
    assert.equal(reviewed, message.id);
    assert.notEqual(reviewed, second.opened);
    assert.equal((await discard(second.opened)).type, "error");
  }
  assert.deepEqual([mine.drafts.get(draft), composio.of("GMAIL_DELETE_DRAFT").length], [reviewed, 0]);
  assert.equal((await discard(reviewed)).type, "ok");
  assert.deepEqual([mine.drafts.has(draft), composio.of("GMAIL_DELETE_DRAFT").length], [false, 1]);
});

test("Mail Send without a reviewed draft does not adopt a later save or an older base with matching words", async (t) => {
  for (const stale of [false, true]) {
    const { say, compose, inside, mailed, settle, mine, out, composio } = await both(t);
    const first = stale ? await say({ type: "mail.draft.save", compose: compose(OLD), base: 0 }) : undefined;
    const save = () => say({ type: "mail.draft.save", compose: compose(OLD, { key: "compose-2", draft: first?.draft }), base: first?.version ?? 0 });
    const before = stale && await save();
    await say({ type: "mail.send", compose: compose(OLD, { draft: first?.draft, base: first?.version }), hold: 30_000 });
    const next = before || await save();
    const revision = mine.drafts.get(next.draft);
    assert.ok(revision);
    inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", Date.now() - 5);
    await inside.mailDesk.desk.outbox.run();
    assert.deepEqual([inside.mailDesk.desk.outbox.item("compose-1").state, out()], ["failed", []]);
    if (!stale) {
      await say({ type: "mail.send", compose: compose(OLD, { key: "compose-3", shown: ["a1"] }), hold: 0 });
      await mailed("compose-3");
    }
    await settle();
    assert.deepEqual([out(), mine.drafts.get(next.draft), composio.of("GMAIL_DELETE_DRAFT").length], [stale ? [] : [OLD], revision, 0]);
    assert.equal(inside.feed.sql.exec("SELECT version FROM feed_saved").toArray()[0]?.version, next.version);
  }
});

for (const resumed of [false, true]) test(`an oversized Mail draft keeps autosaving after a confirmed save (resumed: ${resumed})`, async (t) => {
  const { say, compose, mine, composio, row } = await both(t);
  const text = "x".repeat(10_001);
  const native = resumed ? mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body: text }) : undefined;
  const base = resumed ? (await say({ type: "mail.thread", account: work, thread: "a" })).thread.saved : 0;
  const save = (text: string, draft: string | undefined, base: number, key = "compose-1") => say({ type: "mail.draft.save", compose: compose(text, { key, draft, opened: native?.message.id }), base });
  const first = await save(text + (resumed ? "a" : ""), native?.id, base);
  assert.ok(first.version);
  assert.equal((await row()).saved_reply.gmail, undefined);
  const second = await save(text + "b", first.draft, first.version);
  assert.ok(second.version > first.version);
  assert.deepEqual([second.draft, draftsOf(mine)], [first.draft, [text + "b"]]);
  assert.match((await save("replace", second.draft, second.version, "compose-2")).error, /review/i);
  const { message } = mine.run("GMAIL_UPDATE_DRAFT", { draft_id: second.draft, thread_id: "a", recipient_email: "dana@acme.example", body: text + "b" });
  assert.ok((await save(text + "c", second.draft, second.version)).changed?.version);
  assert.deepEqual([mine.drafts.get(second.draft), composio.of("GMAIL_DELETE_DRAFT").length], [message.id, 0]);
});

test("Send cleanup leaves a later save of the same words in another composer", async (t) => {
  const { say, compose, item, sent, mine, composio, replies } = await both(t);
  const first = await say({ type: "mail.draft.save", compose: compose(OLD), base: 0 });
  const held = Promise.withResolvers<void>();
  composio.delay = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? held.promise : undefined;
  const sending = say(fromHome(item, OLD, { over: first.version }));
  await until(() => replies().length === 1);
  const saving = say({ type: "mail.draft.save", compose: compose(OLD, { key: "compose-2" }), base: first.version });
  const newer = () => sent.find((one) => one.type === "mail.draft" && one.version > first.version);
  try {
    await until(() => Boolean(newer()));
  } finally {
    held.resolve();
  }
  const revision = mine.drafts.get(newer().draft);
  assert.ok(revision);
  const [sentReply, saved] = await Promise.all([sending, saving]);
  assert.deepEqual([sentReply.sent, replies(), mine.drafts.get(saved.draft)], [[item], [OLD], revision]);
  assert.ok(!composio.of("GMAIL_DELETE_DRAFT").some(({ args }) => args.draft_id === saved.draft));
});

test("Keep cannot use an old draft handle to edit a longer Gmail reply Home did not show", async (t) => {
  const { say, compose, mine, composio, row } = await both(t);
  const { draft, version } = await say({ type: "mail.draft.save", compose: compose(OLD), base: 0 });
  const old = mine.drafts.get(draft);
  const { message } = mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, thread_id: "a", recipient_email: "dana@acme.example", body: "x".repeat(10_001) });
  const keep = (base: number, opened?: string) => say({ type: "mail.draft.save", compose: compose(NEW, { draft, opened }), base });
  const { changed } = await keep(version);
  assert.ok(changed.version > version);
  assert.equal((await row()).saved_reply.gmail, undefined);
  for (const opened of [undefined, old]) assert.match((await keep(changed.version, opened)).error, /check your draft in Gmail/i);
  assert.deepEqual([mine.drafts.get(draft), composio.of("GMAIL_UPDATE_DRAFT").length, composio.of("GMAIL_DELETE_DRAFT").length], [message.id, 0, 0]);
  assert.equal((await keep(changed.version, message.id)).draft, draft);
});

for (const kind of ["copies", "long"]) test(`only the prior confirmed composer can retry a rejected ${kind} update`, async (t) => {
  const { say, compose, mine, composio, inside, restart, row } = await both(t);
  const extra = kind === "copies" ? { cc: ["lee@acme.example"], bcc: ["pat@acme.example"] } : {};
  const text = kind === "long" ? "x".repeat(10_001) : OLD;
  const { draft, version } = await say({ type: "mail.draft.save", compose: compose(text, extra), base: 0 });
  const original = mine.drafts.get(draft);
  assert.ok(original);
  const retry = (base = version, more = {}) => say({ type: "mail.draft.save", compose: compose(text + "!", { draft, ...extra, ...more }), base });
  composio.fault = (tool) => tool === "GMAIL_UPDATE_DRAFT" ? { status: 400 } : undefined;
  let last = version;
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal((await retry()).type, "error");
    const { draft: shown, saved_reply } = await row();
    assert.equal(shown, undefined);
    assert.ok(saved_reply.version > last);
    last = saved_reply.version;
    assert.deepEqual(saved_reply, { key: "compose-1", thread: "a", version: last, unconfirmed: true });
  }
  composio.fault = undefined;
  restart();
  const failed = inside.feed.sql.exec("SELECT version FROM feed_saved WHERE state = 'failed'").toArray()[0].version;
  assert.equal(failed, last);
  assert.match((await retry(failed, { key: "compose-2", opened: original })).error, /review/i);
  assert.match((await retry(failed)).error, /review/i);
  assert.match((await retry(version, { bcc: ["other@acme.example"] })).error, /review/i);
  assert.deepEqual([composio.of("GMAIL_UPDATE_DRAFT").length, mine.drafts.get(draft)], [2, original]);
  const saved = await retry();
  assert.deepEqual((await row()).saved_reply, { key: "compose-1", thread: "a", version: saved.version });
  assert.deepEqual([saved.draft, draftsOf(mine), composio.of("GMAIL_UPDATE_DRAFT").length], [draft, [text + "!"], 3]);
  assert.notEqual(mine.drafts.get(draft), original);
  assert.equal(composio.of("GMAIL_DELETE_DRAFT").length, 0);
});

for (const edit of [false, true]) test(`a rejected update is retried only against the last verified draft (edited: ${edit})`, async (t) => {
  const { say, compose, mine, composio } = await both(t);
  const { draft, version } = await say({ type: "mail.draft.save", compose: compose(OLD), base: 0 });
  const retry = () => say({ type: "mail.draft.save", compose: compose(NEW, { draft }), base: version });
  composio.fault = (tool) => tool === "GMAIL_UPDATE_DRAFT" ? { status: 400 } : undefined;
  assert.equal((await retry()).type, "error");
  composio.fault = undefined;
  if (edit) mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, thread_id: "a", recipient_email: "dana@acme.example", body: OLD });
  const revision = mine.drafts.get(draft);
  const answer = await retry();
  assert.deepEqual([composio.of("GMAIL_UPDATE_DRAFT").length, composio.of("GMAIL_DELETE_DRAFT").length], [edit ? 1 : 2, 0]);
  if (edit) {
    assert.ok(answer.changed?.version);
    assert.equal(mine.drafts.get(draft), revision);
  } else assert.deepEqual([answer.draft, draftsOf(mine)], [draft, [NEW]]);
});

for (const key of ["compose-1", "compose-2"]) for (const edit of ["none", "before", "after"]) test(`Keep and autosave preserve the attachment-only draft beside the reply (${key}, edited: ${edit})`, async (t) => {
  const { say, open, item, compose, mine, composio, replies, said } = await both(t);
  const args = { thread_id: "a", recipient_email: "dana@acme.example", body: "", attachment: { s3key: "k", name: "terms.pdf", mimetype: "application/pdf" } };
  const { id } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", args);
  const { saved_reply } = await open();
  const first = await say({ type: "mail.draft.save", compose: compose(OLD), base: saved_reply.version });
  assert.ok(first.draft && first.draft !== id);
  if (edit === "before") mine.run("GMAIL_UPDATE_DRAFT", { ...args, draft_id: id });
  const saved = await say({ type: "mail.draft.save", compose: compose(NEW, { key, draft: first.draft }), base: first.version });
  assert.ok(saved.version);
  if (edit === "after") mine.run("GMAIL_UPDATE_DRAFT", { ...args, draft_id: id });
  const revision = mine.drafts.get(id)!;
  await say(fromHome(item, NEW, { key, over: saved.version }));
  assert.deepEqual([replies(), said("mail.replied").length, mine.drafts.get(id), mine.get(revision)?.files?.[0]?.name], [edit === "none" ? [NEW] : [], edit === "none" ? 1 : 0, revision, "terms.pdf"]);
  assert.ok(!composio.of("GMAIL_DELETE_DRAFT").some(({ args }) => args.draft_id === id));
});

test("a saved reply without revision evidence needs a fresh choice even for identical words", async (t) => {
  const { say, compose, inside, mine, row, composio } = await both(t);
  const { draft, version } = await say({ type: "mail.draft.save", compose: compose(OLD), base: 0 });
  inside.feed.sql.exec("UPDATE feed_saved SET revisions = NULL");
  const save = (base: number) => say({ type: "mail.draft.save", compose: compose(NEW, { draft }), base });
  const { changed } = await save(version);
  assert.ok(changed.version > version);
  assert.deepEqual([(await row()).saved_reply.gmail, draftsOf(mine), composio.of("GMAIL_UPDATE_DRAFT").length], [OLD, [OLD], 0]);
  assert.equal((await save(changed.version)).type, "error");
  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  const opened = thread.messages.find((one: any) => one.draft === draft).id;
  assert.ok(thread.saved > changed.version);
  assert.ok((await say({ type: "mail.draft.save", compose: compose(NEW, { draft, opened }), base: changed.version })).changed);
  assert.equal((await say({ type: "mail.draft.save", compose: compose(NEW, { draft, opened }), base: thread.saved })).draft, draft);
  assert.deepEqual(draftsOf(mine), [NEW]);
});

for (const second of ["unchanged", "question", "removed", "dropped"]) {
  test(`Mail checks the final draft snapshot before dispatch: ${second}`, async (t) => {
    const { say, compose, mine, inside, composio, settle, out } = await both(t);
    const { draft, opened, version } = await say({ type: "mail.draft.save", compose: compose(OLD), base: 0 });
    const mail = compose(NEW, { draft, base: version, shown: ["a1"] });
    const { desk } = inside.mailDesk;
    const dispatch = async () => {
      inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", Date.now() - 5);
      await desk.outbox.run();
      await settle();
    };
    await say({ type: "mail.send", compose: mail, hold: 30_000 });
    let reads = 0;
    const before = mutations(composio);
    composio.delay = async (tool) => {
      if (tool !== "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" || ++reads !== 2) return;
      if (second === "question") mine.add({ id: "a2", thread: "a", from: "Dana Wu <dana@acme.example>", subject: "Contract", text: "Still sure?", at: Date.now(), labels: ["INBOX", "UNREAD"] });
      if (second === "removed") await desk.removed(work);
      if (second === "dropped") desk.outbox.drop(work);
    };
    await dispatch();
    assert.ok(reads >= 2);
    if (second !== "unchanged") {
      assert.deepEqual([out(), mine.drafts.get(draft), mutations(composio)], [[], opened, before]);
      if (second !== "question") return;
      const held = desk.outbox.item(mail.key);
      assert.deepEqual([held.state, held.compose.text, held.compose.shown], ["failed", NEW, ["a1"]]);
      assert.match(held.error, /wrote after/);
      const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
      assert.ok(thread.seen.includes("a2"));
      await say({ type: "mail.send", compose: { ...held.compose, shown: thread.seen }, hold: 30_000 });
      await dispatch();
    }
    assert.deepEqual(out(), [NEW]);
  });
}

for (const selected of [0, 1]) test(`a queued edit follows the replacement of native reply ${selected + 1} without another thread read`, async (t) => {
  const { say, compose, mine, composio } = await both(t);
  const drafts = [OLD, NEW].map((body) => mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body }));
  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  assert.ok(thread.saved && !thread.saved_draft);
  const { id: draft, message } = drafts[selected], other = drafts[1 - selected];
  const save = (text: string, more: Record<string, unknown>) => say({ type: "mail.draft.save", compose: compose(text, { ...more, shown: thread.seen }) });
  const a = await save("With A", { draft, opened: message.id, files: [{ key: "a", name: "a.pdf", mime: "application/pdf", size: 10 }] });
  assert.equal(a.opened, mine.drafts.get(draft));
  const plain = await save("Without A", { draft, opened: a.opened, files: [], opened_files: 1 });
  assert.ok(plain.draft && plain.draft !== draft && !plain.version && !mine.drafts.has(draft));
  const final = await save("Final", { draft: plain.draft, opened: plain.opened, bcc: ["pat@acme.example"] });
  assert.ok(final.opened && final.draft === plain.draft && final.opened !== plain.opened && !final.version);
  const kept = mine.get(final.opened)!;
  assert.deepEqual([kept.text, kept.bcc, kept.files ?? [], mine.drafts.get(other.id), mutations(composio)], ["Final", "pat@acme.example", [], other.message.id, [0, 2, 0, 1]]);
});

for (const secondary of [false, true]) for (const action of ["retry", "send", "changed", "408", "500", "lost"]) test(`first update after replacing the last file: ${action}, secondary: ${secondary}`, async (t) => {
  const { say, compose, mine, composio, inside, settle, out, mailed } = await both(t);
  const primary = secondary && await say({ type: "mail.draft.save", compose: compose("Primary", { key: "compose-2" }), base: 0 });
  const { id: draft, message } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body: OLD });
  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  const shown = thread.seen;
  const a = await say({ type: "mail.draft.save", compose: compose(NEW, { draft, opened: message.id, shown, files: [{ key: "a", name: "a.pdf", mime: "application/pdf", size: 10 }] }), base: secondary ? undefined : thread.saved });
  const plain = await say({ type: "mail.draft.save", compose: compose("Plain", { draft, opened: a.opened, shown, files: [], opened_files: 1 }), base: a.version });
  assert.ok(plain.draft && plain.draft !== draft && plain.opened && !mine.drafts.has(draft));
  const mail = compose("Final", { draft: plain.draft, base: plain.version, opened: plain.opened, shown, bcc: ["pat@acme.example"] });
  const edit = () => say({ type: "mail.draft.save", compose: mail, base: plain.version });
  composio.fault = (tool) => tool === "GMAIL_UPDATE_DRAFT" ? action === "lost" ? "lost" : { status: Number(action) || 429 } : undefined;
  assert.ok((await edit()).error);
  composio.fault = undefined;
  if (action === "changed") mine.run("GMAIL_UPDATE_DRAFT", { draft_id: plain.draft, thread_id: "a", recipient_email: "dana@acme.example", body: "Plain" });
  const current = mine.drafts.get(plain.draft);
  const writes = mutations(composio);
  assert.deepEqual(writes, [0, 2, 0, 1]);
  const blocked = action !== "retry" && action !== "send";
  if (action !== "send") {
    const answer = await edit();
    if (blocked) assert.ok(answer.error || answer.changed);
    else {
      assert.ok(answer.opened && answer.draft === plain.draft);
      Object.assign(mail, { base: answer.version, opened: answer.opened });
    }
  }
  await say({ type: "mail.send", compose: mail, hold: 30_000 });
  inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", Date.now());
  await inside.mailDesk.desk.outbox.run();
  await settle();
  if (blocked) {
    assert.deepEqual([mutations(composio), mine.drafts.get(plain.draft), out()], [writes, current, []]);
    assert.equal(inside.mailDesk.desk.outbox.item(mail.key).state, "failed");
  } else {
    await mailed();
    const sent = mine.messages.find((one) => one.labels.includes("SENT"))!;
    assert.deepEqual([out(), sent.bcc, sent.files ?? [], mine.drafts.has(plain.draft)], [["Final"], "pat@acme.example", [], false]);
  }
  if (primary) assert.equal(mine.drafts.get(primary.draft), primary.opened);
});

for (const selected of [0, 1]) test(`editing native reply ${selected + 1} of two without a primary`, async (t) => {
  const { say, compose, mine, composio } = await both(t);
  const native = (body: string) => mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body });
  const drafts = [native(OLD), native(NEW)];
  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  assert.ok(thread.saved && !thread.saved_draft);
  const { id: draft, message } = drafts[selected], other = drafts[1 - selected];
  const save = (opened?: string) => say({ type: "mail.draft.save", compose: compose("Edited", { draft, opened }) });
  for (const bad of [undefined, other.message.id]) assert.equal((await save(bad)).type, "error");
  assert.deepEqual(mutations(composio), [0, 0, 0, 0]);
  const first = await save(message.id);
  assert.ok(first.opened && first.opened !== message.id && first.draft === draft && !first.version);
  const again = await save(first.opened);
  assert.ok(again.opened && again.opened !== first.opened && again.draft === draft && !again.version);
  const phone = mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, thread_id: "a", recipient_email: "dana@acme.example", body: "Edited" });
  assert.equal((await save(again.opened)).type, "error");
  assert.deepEqual([mine.drafts.get(draft), mine.drafts.get(other.id), mutations(composio)], [phone.message.id, other.message.id, [0, 2, 0, 0]]);
  assert.equal(composio.of("GMAIL_CREATE_EMAIL_DRAFT").length, 0);
});

for (const interruption of ["approval", "mailbox"]) test(`native update checks ${interruption} after its final read`, async (t) => {
  const { say, compose, mine, composio, inside } = await both(t);
  const { id: draft, message } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body: OLD });
  mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body: NEW });
  await say({ type: "mail.thread", account: work, thread: "a" });
  const mail = compose("Edited", { draft, opened: message.id });
  let delayed = false;
  composio.delay = async (tool) => {
    if (tool !== "GMAIL_FETCH_MESSAGE_BY_THREAD_ID") return;
    delayed = true;
    if (interruption === "approval") inside.mailDesk.desk.outbox.hold(mail, 30_000);
    else await inside.mailDesk.desk.removed(work);
  };
  assert.equal((await say({ type: "mail.draft.save", compose: mail })).type, "error");
  assert.ok(delayed);
  assert.deepEqual([mine.drafts.get(draft), mutations(composio)], [message.id, [0, 0, 0, 0]]);
});

for (const later of ["unchanged", "saved", "approved", "removed"]) test(`replacing a secondary upload with plain words: ${later}`, async (t) => {
  const { say, compose, mine, composio, inside } = await both(t);
  const primary = await say({ type: "mail.draft.save", compose: compose("Primary", { key: "compose-2" }), base: 0 });
  const { id: draft, message } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body: OLD });
  await say({ type: "mail.thread", account: work, thread: "a" });
  const files = [{ key: "upload", name: "terms.pdf", mime: "application/pdf", size: 10 }];
  const a = await say({ type: "mail.draft.save", compose: compose(NEW, { draft, opened: message.id, files }) });
  assert.ok(a.opened && a.draft === draft);
  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  const opened = thread.messages.find((one: { draft?: string }) => one.draft === draft).id;
  assert.equal(opened, a.opened);
  const b = compose("Another window", { key: "compose-3", draft, opened, draft_files: true });
  if (later === "saved") {
    const saved = await say({ type: "mail.draft.save", compose: b });
    assert.ok(saved.opened && saved.opened !== opened && saved.draft === draft);
  }
  const current = mine.drafts.get(draft);
  const plain = await say({ type: "mail.draft.save", compose: compose("Without it") });
  assert.ok(plain.opened && plain.draft !== draft && plain.draft !== primary.draft);
  const before = mutations(composio);
  composio.delay = async (tool) => {
    if (tool !== "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID") return;
    if (later === "approved") inside.mailDesk.desk.outbox.hold(b, 30_000);
    if (later === "removed") await inside.mailDesk.desk.removed(work);
  };
  const discard = await say({ type: "mail.draft.discard", account: work, draft, opened: a.opened });
  if (later === "unchanged") {
    assert.equal(discard.type, "ok");
    assert.equal(mine.drafts.has(draft), false);
    assert.equal(composio.of("GMAIL_DELETE_DRAFT").length, 1);
  } else {
    assert.equal(discard.type, "error");
    assert.deepEqual([mine.drafts.get(draft), mutations(composio)], [current, before]);
  }
  assert.deepEqual([mine.drafts.get(primary.draft), mine.drafts.get(plain.draft)], [primary.opened, plain.opened]);
});

for (const later of ["unchanged", "same words", "evicted", "unknown", "different thread", "missing list", "unread", "wrong mailbox", "claimed", "incomplete", "wrong id", "draft receipt", "recovered", "receipt lost"]) {
  test(`retiring an accepted secondary reply: ${later}`, async (t) => {
    const { say, compose, mine, inside, composio, settle, mailed, out } = await both(t);
    const primary = await say({ type: "mail.draft.save", compose: compose("Primary", { key: "compose-2" }), base: 0 });
    const args = { thread_id: "a", recipient_email: "dana@acme.example", body: OLD };
    const { id: draft, message } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", args);
    await say({ type: "mail.thread", account: work, thread: "a" });
    const saved = await say({ type: "mail.draft.save", compose: compose(NEW, { draft, opened: message.id }) });
    assert.ok(saved.opened && saved.draft === draft && saved.version === undefined);
    const mail = compose("Final", { draft, opened: saved.opened, shown: ["a1"] });
    const desk = inside.mailDesk.desk;
    if (later === "receipt lost") composio.fault = unclear("lost");
    if (later === "recovered") composio.fault = (name) => name === "GMAIL_REPLY_TO_THREAD" ? "lost" : undefined;
    const run = mine.run.bind(mine);
    let revision = saved.opened;
    mine.run = (tool, request) => {
      const result = run(tool, request) as any;
      if (tool === "GMAIL_REPLY_TO_THREAD") {
        if (later === "same words") revision = run("GMAIL_UPDATE_DRAFT", { ...args, draft_id: draft, body: NEW }).message.id;
        if (later === "evicted") desk.drafts.clear();
        if (later === "unknown") return { threadId: "a" };
        if (later === "wrong id") return { ...result, id: "a1" };
        if (later === "draft receipt") return { ...result, labelIds: ["DRAFT"] };
        if (later === "different thread") return { ...result, threadId: "b" };
        if (later === "missing list") composio.fault = (name) => name === "GMAIL_LIST_DRAFTS" ? { status: 403 } : undefined;
        if (later === "unread") composio.fault = (name) => name === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" ? { status: 403 } : undefined;
        composio.delay = async (name) => {
          if (name !== "GMAIL_FETCH_MESSAGE_BY_THREAD_ID") return;
          if (later === "wrong mailbox") await desk.forget();
          if (later === "claimed") desk.outbox.hold({ ...mail, key: "compose-3" }, 30_000);
        };
      }
      if (later === "incomplete" && tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" && out().length) {
        result.messages = result.messages.map((one: any) => one.messageId === saved.opened ? { messageId: saved.opened, threadId: "a", labelIds: ["DRAFT"] } : one);
      }
      return result;
    };
    await say({ type: "mail.send", compose: mail, hold: 30_000 });
    inside.feed.sql.exec("UPDATE mail_outbox SET due = ? WHERE key = ?", Date.now() - 5, mail.key);
    await desk.outbox.run();
    await settle();
    if (later !== "receipt lost") await mailed();
    assert.deepEqual(out(), ["Final"]);
    assert.deepEqual(composio.of("GMAIL_DELETE_DRAFT").map(({ args }) => args.draft_id), later === "unchanged" ? [draft] : []);
    assert.equal(mine.drafts.get(primary.draft), primary.opened);
    assert.equal(mine.messages.some((one) => one.id === revision), later !== "unchanged");
  });
}

for (const secondary of [false, true]) for (const mode of ["body", "cc", "pdf", "remove"]) {
  test(`a new message holds the correction until reviewed: ${mode} (secondary: ${secondary})`, async (t) => {
    const { say, compose, mine, composio, asksAgain } = await both(t);
    const primary = secondary && await say({ type: "mail.draft.save", compose: compose("Primary", { key: "compose-2" }), base: 0 });
    const { id: draft, message } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body: OLD });
    const read = (resume?: object) => say({ type: "mail.thread", account: work, thread: "a", resume });
    const { thread } = await read();
    const file = { key: "a", name: "a.pdf", mime: "application/pdf", size: 10 };
    const files = mode === "pdf" || mode === "remove" ? [file] : undefined;
    const { opened, version: base } = await say({ type: "mail.draft.save", compose: compose(NEW, { draft, opened: message.id, files }), base: secondary ? undefined : thread.saved });
    assert.ok(opened && mine.drafts.get(draft) === opened);
    const resume = { draft, opened, base, key: "compose-1" };
    const { uploads } = await read(resume);
    if (!secondary) assert.equal((await read({ ...resume, key: "compose-other" })).uploads, undefined);
    const proposal = mode === "remove" ? { files: [], opened_files: 1, opened_uploads: uploads.original }
      : mode === "cc" ? { cc: ["pat@acme.example"], opened_cc: [] } : { files };
    const save = (shown: string[]) => say({ type: "mail.draft.save", compose: compose(mode === "cc" ? NEW : "Edited", {
      ...resume, ...proposal, shown, ...(mode === "pdf" && !secondary && { opened: undefined }),
    }), base });
    await asksAgain(Date.now());
    const before = mutations(composio);
    assert.match((await save(["a1"])).error, /latest message/i);
    assert.deepEqual([mutations(composio), mine.drafts.get(draft)], [before, opened]);
    const fresh = await read(resume);
    if (files) assert.deepEqual(fresh.uploads, uploads);
    const result = await save(fresh.thread.seen);
    assert.ok(result.opened && result.opened !== opened && mine.drafts.get(result.draft) === result.opened, JSON.stringify(result));
    assert.equal(result.draft === draft, mode !== "remove");
    if (primary) assert.equal(mine.drafts.get(primary.draft), primary.opened);
  });
}

for (const secondary of [false, true]) for (const mode of ["add", "swap", "remove", "to", "cc", "bcc", "lost", "tampered"]) {
  test(`review the same uploaded draft after reopening: ${mode} (secondary: ${secondary})`, async (t) => {
    const { say, compose, mine, inside, composio, asksAgain } = await both(t);
    const primary = secondary && await say({ type: "mail.draft.save", compose: compose("Primary", { key: "compose-2" }), base: 0 });
    const { id: draft, message } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body: OLD });
    const read = (resume?: object) => say({ type: "mail.thread", account: work, thread: "a", resume });
    const { thread } = await read();
    const a = { key: "a", name: "a.pdf", mime: "application/pdf", size: 10 };
    const b = { ...a, key: "b", name: "b.pdf" };
    const saved = await say({ type: "mail.draft.save", compose: compose(NEW, { draft, opened: message.id, files: [a] }), base: secondary ? undefined : thread.saved });
    const { opened, version: base } = saved;
    assert.ok(opened && mine.drafts.get(draft) === opened);
    const resume = { key: "compose-1", draft, opened, base };
    const before = mutations(composio);
    const { uploads } = await read(resume);
    assert.match(uploads.original, /^[a-f0-9]{64}$/);
    assert.deepEqual([uploads.id, uploads.count], [opened, 1]);
    assert.equal((await read()).uploads, undefined);
    assert.equal((await read({ ...resume, opened: message.id })).uploads, undefined);
    assert.equal((await read({ ...resume, base: secondary ? 1 : base + 1 })).uploads, undefined);
    const recipient = ["to", "cc", "bcc"].includes(mode);
    const to = ["dana@acme.example"], extra = "pat@acme.example";
    const files = recipient ? [a] : mode === "add" ? [a, b] : mode === "remove" ? [] : [b];
    const change = recipient ? { [mode]: mode === "to" ? [...to, extra] : [extra] } : {};
    const proof = recipient ? mode === "cc" ? { opened_cc: [] } : { opened_people: { to, bcc: [] } }
      : { opened_files: 1, opened_uploads: mode === "tampered" ? "0".repeat(64) : uploads.original };
    const save = (more: object) => say({ type: "mail.draft.save", compose: compose("Edited", { draft, opened, base, files, ...change, ...more }), base });
    if (recipient) {
      assert.ok((await save({})).error);
      await asksAgain(Date.now());
      assert.ok((await save({ ...proof, shown: ["a1"] })).error);
    }
    if (mode === "lost") {
      inside.mailDesk.desk.drafts.clear();
      assert.equal((await read(resume)).uploads, undefined);
    }
    assert.deepEqual(mutations(composio), before);
    const result = await save({ ...proof, shown: recipient ? ["a1", "a2"] : ["a1"] });
    if (mode === "lost" || mode === "tampered") {
      assert.ok(result.error);
      assert.deepEqual([mutations(composio), mine.drafts.get(draft)], [before, opened]);
    } else {
      assert.ok(result.opened && result.opened !== opened && result.opened === mine.drafts.get(result.draft), JSON.stringify(result));
      assert.equal(result.draft === draft, mode !== "remove");
      assert.equal((await read(resume)).uploads, undefined);
    }
    if (primary) assert.equal(mine.drafts.get(primary.draft), primary.opened);
  });
}

for (const secondary of [false, true]) for (const action of ["to", "bcc", "save to", "save bcc", "save remove to", "save remove bcc", "undo", "retry", "send refused", "changed after refusal", "lost", "500", "408", "claimed", "newer", "changed", "missing", "hidden", "wrong cc", "restart", "restart clean"]) {
  test(`replace the last upload: ${action} (secondary: ${secondary})`, async (t) => {
    const { say, compose, mine, inside, composio, settle, mailed, out, restart } = await both(t);
    const primary = secondary && await say({ type: "mail.draft.save", compose: compose("Primary", { key: "compose-2" }), base: 0 });
    const { id: draft, message } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body: OLD });
    const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
    const a = { key: "a", name: "a.pdf", mime: "application/pdf", size: 10 };
    let saved = await say({ type: "mail.draft.save", compose: compose(NEW, { draft, opened: message.id, files: [a] }), base: secondary ? undefined : thread.saved });
    assert.equal(saved.opened, mine.drafts.get(draft));
    const original = saved.opened, extra = "pat@acme.example";
    const create = "GMAIL_CREATE_EMAIL_DRAFT", shown = ["a1"];
    const removing = action.startsWith("save remove");
    const removal = compose("No files", { draft, opened: original, opened_files: 1, files: [], shown, base: saved.version,
      ...(removing && (action.endsWith("to") ? { to: ["dana@acme.example", extra] } : { bcc: [extra] })) });
    const save = () => say({ type: "mail.draft.save", compose: removal, base: saved.version });
    const writes = () => [composio.of(create).length, ...mutations(composio)];
    const before = writes();
    const paused = Promise.withResolvers<void>();
    composio.delay = (tool) => tool === create ? paused.promise : undefined;
    const sending = action === "send refused";
    const refused = sending || action === "retry" || action === "changed after refusal";
    const unclear = ["lost", "500", "408"].includes(action);
    composio.fault = (tool) => tool !== create ? undefined : refused ? { status: 429 } : unclear ? action === "lost" ? "lost" : { status: Number(action) } : undefined;
    const pending = save();
    await until(() => composio.of(create).length > before[0]);
    if (action === "claimed") inside.mailDesk.desk.outbox.hold({ ...removal, key: "compose-4" }, 30_000);
    paused.resolve();
    const result = await pending;
    composio.fault = undefined;
    const change = (id: string) => mine.run("GMAIL_UPDATE_DRAFT", { draft_id: id, thread_id: "a", recipient_email: "dana@acme.example", body: OLD }).message.id;
    if (refused || unclear || action === "claimed") {
      assert.ok(result.error);
      assert.deepEqual(writes(), [before[0] + 1, ...before.slice(1)]);
      assert.equal(mine.drafts.get(draft), original);
      if (unclear || action === "claimed" || action === "changed after refusal") {
        const current = refused ? change(draft) : original;
        assert.ok((await save()).error);
        assert.deepEqual(writes(), [before[0] + 1, ...before.slice(1)]);
        assert.equal(mine.drafts.get(draft), current);
        assert.deepEqual(out(), []);
        if (primary) assert.equal(mine.drafts.get(primary.draft), primary.opened);
        return;
      }
    }
    saved = sending ? saved : refused ? await save() : result;
    assert.ok(saved.opened && mine.drafts.get(saved.draft) === saved.opened);
    assert.equal(mine.drafts.has(draft), sending);
    assert.equal(saved.version === undefined, secondary);
    let key = "compose-1";
    const to = ["dana@acme.example", ...(!removing && action.endsWith("to") ? [extra] : [])];
    const bcc = removing || action.endsWith("to") ? undefined : [extra];
    const final = () => compose("Final", { to, bcc, key, shown, draft: saved.draft, opened: secondary || sending ? saved.opened : undefined, base: saved.version,
      ...(sending && { files: [], opened_files: 1 }), ...(action === "wrong cc" && { opened: saved.opened, opened_cc: [extra] }) });
    const edit = () => say({ type: "mail.draft.save", compose: { ...final(), opened: saved.opened }, base: saved.version });
    if (removing) {
      const at = writes();
      assert.ok((await say({ type: "mail.draft.save", compose: { ...final(), opened: undefined }, base: saved.version })).error);
      assert.deepEqual(writes(), at);
      assert.equal(mine.drafts.get(saved.draft), saved.opened);
    }
    if (action.startsWith("save ")) {
      const next = await edit();
      assert.ok(next.opened && next.opened !== saved.opened && next.draft === saved.draft);
      saved = next;
    }
    const at = writes();
    if (action.startsWith("restart")) restart();
    if (action === "hidden") mine.get(saved.opened)!.bcc = "other@acme.example";
    if (action === "changed") change(saved.draft);
    if (action === "missing") mine.run("GMAIL_DELETE_DRAFT", { draft_id: saved.draft });
    if (action === "newer") mine.add({ thread: "a", from: "dana@acme.example", subject: "Contract", text: "Wait", labels: ["INBOX"], at: Date.now() });
    if (action.startsWith("restart")) {
      if (!secondary && action === "restart") mine.get(saved.opened)!.bcc = extra;
      const blocked = await edit();
      assert.ok(blocked.error || blocked.changed);
      assert.deepEqual(writes(), at);
      return;
    }
    const current = mine.drafts.get(saved.draft);
    if (action === "undo") {
      await say({ type: "mail.send", compose: final(), hold: 30_000 });
      await say({ type: "mail.unsend", key });
      key = "compose-3";
    }
    await say({ type: "mail.send", compose: final(), hold: 30_000 });
    const reads = () => composio.of("GMAIL_FETCH_MESSAGE_BY_THREAD_ID").length;
    const prior = reads();
    inside.feed.sql.exec("UPDATE mail_outbox SET due = ? WHERE key = ?", Date.now(), key);
    await inside.mailDesk.desk.outbox.run();
    await settle();
    assert.ok(reads() > prior);
    if (["hidden", "changed", "missing", "wrong cc", "newer"].includes(action)) {
      assert.equal(inside.mailDesk.desk.outbox.item(key).state, "failed");
      assert.deepEqual([out(), writes(), mine.drafts.get(saved.draft)], [[], at, current]);
    } else {
      await mailed(key);
      const sent = mine.messages.find((one) => one.labels.includes("SENT"))!;
      assert.deepEqual([out(), sent.to, sent.cc, sent.bcc, sent.files ?? []], [["Final"], to.join(", "), undefined, bcc?.[0], []]);
      assert.equal(mine.drafts.has(saved.draft), false);
    }
    if (primary) assert.equal(mine.drafts.get(primary.draft), primary.opened);
  });
}

for (const secondary of [false, true]) for (const action of ["to", "bcc", "save to", "save bcc", "open", "undo", "save open", "save undo", "save plain", "restart", "hidden", "wrong cc", "missing shown", "stale", "count", "scope", "newer", "claim", "changed during save", "lost receipt"]) {
  test(`edit an uploaded reply: ${action} (secondary: ${secondary})`, async (t) => {
    const { say, compose, mine, inside, composio, settle, mailed, out, restart } = await both(t);
    const primary = secondary && await say({ type: "mail.draft.save", compose: compose("Primary", { key: "compose-2" }), base: 0 });
    const { id: draft, message } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body: OLD });
    const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
    const a = { key: "a", name: "a.pdf", mime: "application/pdf", size: 10 };
    let saved = await say({ type: "mail.draft.save", compose: compose(NEW, { draft, opened: message.id, files: [a] }), base: secondary ? undefined : thread.saved });
    assert.equal(saved.opened, mine.drafts.get(draft));
    const original = saved.opened, extra = "pat@acme.example";
    const to = ["dana@acme.example", ...(action.endsWith("to") ? [extra] : [])];
    const keep = action.endsWith("to") || action.endsWith("bcc");
    const bcc = action.endsWith("bcc") ? [extra] : undefined;
    const cc = keep || action === "save plain" ? undefined : [extra];
    const shown = ["a1"];
    let key = "compose-1";
    if (!keep) {
      await say({ type: "mail.send", compose: compose(NEW, { draft, shown, files: [a], base: saved.version, opened: secondary ? original : undefined }), hold: 30_000 });
      inside.feed.sql.exec("UPDATE mail_outbox SET due = 1 WHERE key = ?", key);
      await inside.mailDesk.desk.outbox.run();
      await settle();
      const item = (await say({ type: "mail.outbox.item", key })).item;
      assert.deepEqual([item.state, item.compose.opened, item.compose.opened_files, item.compose.opened_cc], ["failed", original, 1, undefined]);
      if (action.endsWith("undo")) {
        await say({ type: "mail.send", compose: item.compose, hold: 30_000 });
        await say({ type: "mail.unsend", key });
      } else await say({ type: "mail.outbox.clear", key });
      key = "compose-3";
    }
    const words = (text: string) => compose(text, { key, to, cc, bcc, shown, draft: saved.draft, base: saved.version,
      opened: secondary || (!keep && saved.draft === draft) ? saved.opened : undefined,
      ...(keep ? { files: [a] } : saved.draft === draft ? { files: [], opened_files: 1 } : {}) });
    const save = (more = {}) => say({ type: "mail.draft.save", compose: { ...words("Edited"), ...more }, base: saved.version });
    const changes = () => [mutations(composio), composio.of("GMAIL_CREATE_EMAIL_DRAFT").length] as const;
    const before = changes();
    const verify = (one: any, text: string) => {
      const cleared = keep && one.labels.includes("DRAFT") ? "" : undefined;
      assert.deepEqual([one.text, one.to, one.cc, one.bcc, one.files?.map((file: any) => file.id) ?? []], [text, to.join(", "), cc?.[0] ?? cleared, bcc?.[0] ?? cleared, keep ? ["a"] : []]);
    };
    if (action.startsWith("save")) {
      saved = await save();
      assert.ok(saved.opened && saved.opened !== original && mine.drafts.get(saved.draft) === saved.opened);
      assert.equal(saved.draft === draft, keep);
      assert.equal(saved.version === undefined, secondary);
      assert.equal(mine.drafts.has(draft), keep);
      verify(mine.get(saved.opened), "Edited");
      const again = await save();
      assert.ok(again.draft === saved.draft && again.opened && again.opened !== saved.opened);
      saved = again;
    } else if (!keep && action !== "open" && action !== "undo") {
      if (action === "restart") restart();
      if (action === "hidden") mine.get(original)!.bcc = extra;
      if (action === "newer") mine.add({ thread: "a", from: "dana@acme.example", subject: "Contract", text: "Wait", labels: ["INBOX"], at: Date.now() });
      if (action === "claim") composio.delay = async (name) => {
        if (name === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID") inside.mailDesk.desk.outbox.hold({ ...words(NEW), key: "compose-4" }, 30_000);
      };
      const run = mine.run.bind(mine);
      const change = () => run("GMAIL_UPDATE_DRAFT", { draft_id: draft, thread_id: "a", recipient_email: to[0], body: NEW }).message.id;
      let current = action === "stale" ? change() : original;
      mine.run = (name, args) => {
        const result = run(name, args);
        if (name === "GMAIL_CREATE_EMAIL_DRAFT") {
          if (action === "changed during save") current = change();
          if (action === "lost receipt") return { id: result.id };
        }
        return result;
      };
      assert.ok((await save(action === "wrong cc" ? { opened_cc: [extra] } : action === "missing shown" ? { shown: undefined } : action === "scope" ? { thread: "b" } : action === "count" ? { opened_files: 2 } : {})).error);
      if (action === "lost receipt") assert.ok((await save()).error);
      assert.deepEqual(changes(), [before[0], before[1] + Number(action === "changed during save" || action === "lost receipt")]);
      assert.equal(mine.drafts.get(draft), current);
      assert.deepEqual(out(), []);
      if (primary) assert.equal(mine.drafts.get(primary.draft), primary.opened);
      return;
    }
    await say({ type: "mail.send", compose: words("Final"), hold: 0 });
    await mailed(key);
    await settle();
    assert.deepEqual(out(), ["Final"]);
    verify(mine.messages.find((one) => one.labels.includes("SENT")), "Final");
    assert.equal(mine.drafts.has(saved.draft), false);
    if (primary) assert.equal(mine.drafts.get(primary.draft), primary.opened);
  });
}

for (const secondary of [false, true]) for (const action of ["open", "undo", "restart open", "restart undo", "append", "subset", "swap", "metadata"]) {
  test(`restore an expired reply with uploads in another window: ${action} (secondary: ${secondary})`, async (t) => {
    const { say, compose, mine, inside, composio, settle, mailed, out, restart, sent } = await both(t);
    const primary = secondary && await say({ type: "mail.draft.save", compose: compose("Primary", { key: "compose-2" }), base: 0 });
    const { id: draft, message } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body: OLD });
    const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
    const a = { key: "a", name: "a.pdf", mime: "application/pdf", size: 10 }, b = { ...a, key: "b", name: "b.pdf" };
    const saved = action === "subset" ? [a, b] : [a];
    const receipt = await say({ type: "mail.draft.save", compose: compose(NEW, { draft, opened: message.id, files: saved }), base: secondary ? undefined : thread.saved });
    assert.ok(receipt.opened && receipt.opened !== message.id && receipt.draft === draft);
    const files = action === "append" ? [a, b] : action === "subset" ? [b] : action === "swap" ? [{ ...a, key: "b" }] : action === "metadata" ? [{ ...a, size: 11 }] : saved;
    const edited = files.length !== saved.length;
    const mail = compose(NEW, { draft, base: receipt.version, shown: ["a1"], files,
      opened: secondary || edited ? receipt.opened : undefined, opened_files: edited ? saved.length : undefined });
    const before = mutations(composio);
    const send = (compose: unknown, hold = 30_000) => say({ type: "mail.send", compose, hold });
    await send(mail);
    inside.feed.sql.exec("UPDATE mail_outbox SET due = 1 WHERE key = ?", mail.key);
    await inside.mailDesk.desk.outbox.run();
    await settle();
    const lost = action.startsWith("restart");
    if (lost) restart();
    const failed = (await say({ type: "mail.outbox" })).items.find((one: any) => one.key === mail.key);
    assert.equal(failed.error, "It wasn't sent in time");
    const { item } = await say({ type: "mail.outbox.item", key: mail.key });
    assert.deepEqual(item.compose, failed.compose);
    let restored = item.compose;
    const unmatched = action === "swap" || action === "metadata";
    assert.deepEqual([restored.opened, restored.base, restored.files, restored.opened_files], [receipt.opened, receipt.version, files, unmatched ? undefined : saved.length]);
    if (action.endsWith("undo")) {
      await send(restored);
      const held = (await say({ type: "mail.outbox.item", key: mail.key })).item;
      assert.equal(held.state, "held");
      assert.deepEqual(held.compose, restored);
      await say({ type: "mail.unsend", key: mail.key });
      restored = held.compose;
    } else await say({ type: "mail.outbox.clear", key: mail.key });
    assert.deepEqual([out(), mine.drafts.get(draft), mutations(composio)], [[], receipt.opened, before]);
    const key = "compose-3";
    await send({ ...restored, key, files: restored.opened_files ? [] : undefined }, 0);
    if (lost || unmatched) {
      await until(() => sent.some((one) => one.type === "mail.outbox" && one.items?.some((row: any) => row.key === key && row.state === "failed")));
      const { item } = await say({ type: "mail.outbox.item", key });
      assert.match(item.error, /changed this draft somewhere else/);
      assert.deepEqual([item.compose.text, out(), mine.drafts.get(draft), mutations(composio)], [NEW, [], receipt.opened, before]);
    } else {
      await mailed(key);
      await settle();
      assert.deepEqual(out(), [NEW]);
      assert.equal(composio.of("GMAIL_REPLY_TO_THREAD")[0].args.attachment, undefined);
      assert.deepEqual(mine.messages.find((one) => one.labels.includes("SENT"))?.files ?? [], []);
      assert.deepEqual(composio.of("GMAIL_DELETE_DRAFT").map(({ args }) => args.draft_id), [draft]);
      assert.equal(mine.drafts.has(draft), false);
    }
    if (primary) assert.equal(mine.drafts.get(primary.draft), primary.opened);
  });
}

for (const secondary of [false, true]) for (const action of ["send", "undo", "omitted", "unproved", "wrong count", "evicted", "changed", "wrong scope"]) {
  test(`remove the last acknowledged upload: ${action} (secondary: ${secondary})`, async (t) => {
    const { say, compose, mine, inside, composio, settle, mailed, out } = await both(t);
    const primary = secondary && await say({ type: "mail.draft.save", compose: compose("Primary", { key: "compose-2" }), base: 0 });
    const args = { thread_id: "a", recipient_email: "dana@acme.example", body: NEW };
    const { id: draft, message } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", args);
    const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
    const files = [{ key: "a", name: "a.pdf", mime: "application/pdf", size: 10 }];
    const a = await say({ type: "mail.draft.save", compose: compose(NEW, { draft, opened: message.id, files }), base: secondary ? undefined : thread.saved });
    assert.ok(a.opened && a.opened !== message.id && a.draft === draft);
    const before = mutations(composio);
    const desk = inside.mailDesk.desk, box = desk.outbox;
    const change = () => mine.run("GMAIL_UPDATE_DRAFT", { ...args, draft_id: draft }).message.id;
    const opened = action === "wrong scope" ? change() : a.opened;
    const mail = compose("Final", { draft, opened, base: a.version, shown: ["a1"], files: action === "omitted" ? undefined : [],
      opened_files: action === "unproved" ? undefined : action === "wrong count" ? 2 : 1 });
    const send = (compose: unknown) => say({ type: "mail.send", compose, hold: 30_000 });
    const answer = await send(mail);
    let key = mail.key;
    const run = async (due: number) => {
      inside.feed.sql.exec("UPDATE mail_outbox SET due = ? WHERE key = ?", due, key);
      await box.run();
      await settle();
    };
    if (action === "omitted") assert.equal(answer.type, "error");
    else {
      if (action === "undo") {
        await run(1);
        const retry = box.item(key).compose;
        assert.deepEqual([retry.files, retry.opened_files, retry.opened], [[], 1, a.opened]);
        await send(retry);
        const held = box.item(key).compose;
        await say({ type: "mail.unsend", key });
        assert.deepEqual([mine.drafts.get(draft), mutations(composio)], [a.opened, before]);
        key = "compose-3";
        await send({ ...held, key });
      }
      if (action === "changed") change();
      if (action === "evicted") desk.drafts.clear();
      const current = mine.drafts.get(draft);
      await run(Date.now() - 5);
      if (action === "send" || action === "undo") {
        await mailed(key);
        assert.deepEqual(out(), ["Final"]);
        assert.equal(composio.of("GMAIL_REPLY_TO_THREAD")[0].args.attachment, undefined);
        assert.deepEqual(mine.messages.find((one) => one.labels.includes("SENT"))?.files ?? [], []);
        assert.deepEqual(composio.of("GMAIL_DELETE_DRAFT").map(({ args }) => args.draft_id), [draft]);
        assert.equal(mine.drafts.has(draft), false);
      } else {
        assert.equal(box.item(key).state, "failed");
        assert.equal(mine.drafts.get(draft), current);
      }
    }
    if (action !== "send" && action !== "undo") assert.deepEqual([out(), mutations(composio)], [[], before]);
    if (primary) assert.equal(mine.drafts.get(primary.draft), primary.opened);
  });
}

for (const secondary of [false, true]) for (const action of ["send", "save", "append after removal", "wrong", "duplicate", "changed size", "insert", "swap", "evicted", "external", "incoming"]) {
  test(`replacing acknowledged uploads: ${action} (secondary: ${secondary})`, async (t) => {
    const { say, compose, mine, inside, composio, settle, mailed, out } = await both(t);
    const primary = secondary && await say({ type: "mail.draft.save", compose: compose("Primary", { key: "compose-2" }), base: 0 });
    const { id: draft, message } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body: OLD });
    const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
    const file = (key: string) => ({ key, name: key + ".pdf", mime: "application/pdf", size: 10 });
    const a = file("a"), b = file("b"), c = file("c");
    const save = (mail: unknown, base?: number) => say({ type: "mail.draft.save", compose: mail, base });
    const first = await save(compose(NEW, { draft, opened: message.id, files: action === "swap" || action === "append after removal" ? [a, b] : [a] }), secondary ? undefined : thread.saved);
    assert.ok(first.opened && first.opened !== message.id);
    const original = action === "swap" || action === "append after removal" ? [a, b] : [a];
    const files = action === "swap" ? [b, a] : action === "append after removal" ? [b, c] : action === "insert" ? [b, a]
      : action === "changed size" ? [{ ...a, size: 11 }] : action === "duplicate" ? [b, b] : [b];
    const edit = (receipt: any, proof?: typeof a[]) => compose("Final", { draft, opened: receipt.opened, base: receipt.version, files, opened_files: proof?.length, opened_uploads: proof, shown: ["a1"] });
    let mail = edit(first, action === "wrong" ? [b] : original);
    const before = mutations(composio);
    const ok = ["send", "save", "append after removal"].includes(action);
    if (action === "evicted") inside.mailDesk.desk.drafts.clear();
    if (action === "save" || !ok) {
      if (action === "incoming") mine.add({ id: "a2", thread: "a", from: "dana@acme.example", subject: "Contract", text: "Wait", at: Date.now(), labels: ["INBOX"] });
      if (action === "external") mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, thread_id: "a", recipient_email: "dana@acme.example", body: NEW });
      const current = mine.drafts.get(draft);
      const saved = await save(mail, first.version);
      if (ok) {
        assert.ok(saved.opened && saved.opened !== first.opened);
        mail = edit(saved);
      } else {
        assert.ok(saved.error || saved.changed);
        assert.deepEqual([mutations(composio), mine.drafts.get(draft)], [before, current]);
      }
    }
    const send = (compose: unknown) => say({ type: "mail.send", compose, hold: 30_000 });
    const box = inside.mailDesk.desk.outbox;
    await send(mail);
    let key = mail.key;
    if (ok) {
      inside.feed.sql.exec("UPDATE mail_outbox SET due = 1 WHERE key = ?", key);
      await box.run();
      const retry = box.item(key).compose;
      assert.deepEqual(retry.files, files);
      assert.match(retry.opened_uploads, /^[a-f0-9]{64}$/);
      assert.ok(!JSON.stringify(retry).includes("a.pdf"));
      await send(retry);
      const back = box.item(key).compose;
      await say({ type: "mail.unsend", key });
      key = "compose-3";
      await send({ ...back, key });
    }
    const current = mine.drafts.get(draft);
    inside.feed.sql.exec("UPDATE mail_outbox SET due = ? WHERE key = ?", Date.now() - 5, key);
    await box.run();
    await settle();
    if (ok) {
      await mailed(key);
      assert.deepEqual(out(), ["Final"]);
      assert.deepEqual(mine.messages.find((one) => one.labels.includes("SENT"))?.files?.map((one) => one.id), files.map((one) => one.key));
      assert.deepEqual(composio.of("GMAIL_DELETE_DRAFT").map(({ args }) => args.draft_id), [draft]);
      assert.equal(mine.drafts.has(draft), false);
    } else {
      assert.equal(box.item(key).state, "failed");
      assert.deepEqual([out(), mine.drafts.get(draft), mutations(composio)], [[], current, before]);
    }
    if (primary) assert.equal(mine.drafts.get(primary.draft), primary.opened);
  });
}

for (const secondary of [false, true]) for (const action of ["retry", "send", "changed", "408", "500", "lost"]) test(`first update with the same upload: ${action}, secondary: ${secondary}`, async (t) => {
  const { say, compose, mine, composio, inside, settle, out, mailed } = await both(t);
  const primary = secondary && await say({ type: "mail.draft.save", compose: compose("Primary", { key: "compose-2" }), base: 0 });
  const { id: draft, message } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body: OLD });
  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  const shown = thread.seen;
  const a = await say({ type: "mail.draft.save", compose: compose(NEW, { draft, opened: message.id, shown, files: [{ key: "a", name: "a.pdf", mime: "application/pdf", size: 10 }] }), base: secondary ? undefined : thread.saved });
  assert.equal(a.opened, mine.drafts.get(draft));
  const mail = compose("Final", { draft, base: a.version, opened: secondary ? a.opened : undefined, shown, bcc: ["pat@acme.example"],
    files: [{ key: "a", name: "a.pdf", mime: "application/pdf", size: 10 }] });
  const edit = () => say({ type: "mail.draft.save", compose: mail, base: a.version });
  composio.fault = (tool) => tool === "GMAIL_UPDATE_DRAFT" ? action === "lost" ? "lost" : { status: Number(action) || 429 } : undefined;
  assert.ok((await edit()).error);
  composio.fault = undefined;
  if (action === "changed") mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, thread_id: "a", recipient_email: "dana@acme.example", body: "Plain" });
  const current = mine.drafts.get(draft);
  const writes = mutations(composio);
  assert.deepEqual(writes, [0, 2, 0, 0]);
  const blocked = action !== "retry" && action !== "send";
  if (action !== "send") {
    const answer = await edit();
    if (blocked) assert.ok(answer.error || answer.changed);
    else {
      assert.ok(answer.opened && answer.draft === draft);
      Object.assign(mail, { base: answer.version, opened: answer.opened });
    }
  }
  const press = await say({ type: "mail.send", compose: mail, hold: 30_000 });
  inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", Date.now());
  await inside.mailDesk.desk.outbox.run();
  await settle();
  if (blocked) {
    assert.deepEqual([mutations(composio), mine.drafts.get(draft), out()], [writes, current, []]);
    if (secondary && action !== "changed") {
      assert.ok(press.error);
      assert.deepEqual(inside.mailDesk.desk.outbox.items(), []);
    } else assert.equal(inside.mailDesk.desk.outbox.item(mail.key).state, "failed");
  } else {
    await mailed();
    const sent = mine.messages.find((one) => one.labels.includes("SENT"))!;
    assert.deepEqual([out(), sent.bcc, sent.files?.map((one) => one.id), mine.drafts.has(draft)], [["Final"], "pat@acme.example", ["a"], false]);
  }
  if (primary) assert.equal(mine.drafts.get(primary.draft), primary.opened);
});

for (const secondary of [false, true]) for (const action of ["append", "remove", "save", "unproved", "replace", "change", "duplicate", "remove and add", "external", "unread"]) {
  test(`editing acknowledged reply uploads: ${action} (secondary: ${secondary})`, async (t) => {
    const { say, compose, mine, inside, composio, settle, mailed, out } = await both(t);
    const primary = secondary && await say({ type: "mail.draft.save", compose: compose("Primary", { key: "compose-2" }), base: 0 });
    const { id: draft, message } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body: OLD });
    const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
    const file = (key: string) => ({ key, name: key + ".pdf", mime: "application/pdf", size: 10 });
    const a = file("a"), b = file("b"), c = file("c");
    const save = (mail: unknown, base?: number) => say({ type: "mail.draft.save", compose: mail, base });
    const first = await save(compose(NEW, { draft, opened: message.id, files: [a] }), secondary ? undefined : thread.saved);
    assert.ok(first.opened && first.opened !== message.id);
    const edit = (receipt: any, files: typeof a[], count?: number) => compose("Final", { draft, opened: receipt.opened, base: receipt.version, files, opened_files: count, shown: ["a1"] });
    let latest = first;
    if (["remove", "save", "remove and add"].includes(action)) {
      latest = await save(edit(first, [a, b], 1), first.version);
      assert.ok(latest.opened && latest.opened !== first.opened);
      assert.deepEqual(mine.messages.find((one) => one.id === latest.opened)?.files?.map((one) => one.id), ["a", "b"]);
    }
    const files = action === "remove and add" ? [a, c, b] : action === "replace" ? [b] : action === "duplicate" ? [a, a]
      : action === "change" ? [{ ...a, size: 11 }, b] : latest === first ? [a, b] : [b];
    let mail = edit(latest, files, action === "unproved" ? undefined : latest === first ? 1 : 2);
    const before = mutations(composio);
    const ok = ["append", "remove", "save"].includes(action);
    if (action === "unread") composio.fault = (tool) => tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" ? { status: 500 } : undefined;
    if (action === "save" || (!ok && action !== "external")) {
      const saved = await save(mail, latest.version);
      if (ok) {
        assert.ok(saved.opened && saved.opened !== latest.opened);
        mail = edit(saved, files);
      } else {
        assert.ok(saved.error || saved.changed);
        assert.deepEqual([mutations(composio), mine.drafts.get(draft)], [before, latest.opened]);
      }
    }
    const send = (compose: unknown) => say({ type: "mail.send", compose, hold: 30_000 });
    const box = inside.mailDesk.desk.outbox;
    await send(mail);
    let key = mail.key;
    if (ok) {
      inside.feed.sql.exec("UPDATE mail_outbox SET due = 1 WHERE key = ?", key);
      await box.run();
      const retry = box.item(key).compose;
      assert.deepEqual(retry.files, files);
      await send(retry);
      const back = box.item(key).compose;
      await say({ type: "mail.unsend", key });
      key = "compose-3";
      await send({ ...back, key });
    }
    if (action === "external") mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, thread_id: "a", recipient_email: "dana@acme.example", body: NEW });
    const current = mine.drafts.get(draft);
    inside.feed.sql.exec("UPDATE mail_outbox SET due = ? WHERE key = ?", Date.now() - 5, key);
    await box.run();
    await settle();
    if (ok) {
      await mailed(key);
      assert.deepEqual(out(), ["Final"]);
      assert.deepEqual(mine.messages.find((one) => one.labels.includes("SENT"))?.files?.map((one) => one.id), files.map((one) => one.key));
      assert.deepEqual(composio.of("GMAIL_DELETE_DRAFT").map(({ args }) => args.draft_id), [draft]);
      assert.equal(mine.drafts.has(draft), false);
    } else {
      assert.equal(box.item(key).state, "failed");
      assert.deepEqual([out(), mine.drafts.get(draft), mutations(composio)], [[], current, before]);
    }
    if (primary) assert.equal(mine.drafts.get(primary.draft), primary.opened);
  });
}

for (const secondary of [false, true]) for (const scenario of ["save again", "replacement", "before save", "while held"]) {
  test(`uploaded reply: ${scenario} (secondary: ${secondary})`, async (t) => {
    const { say, compose, mine, inside, composio, settle, out, mailed } = await both(t);
    const primary = secondary && await say({ type: "mail.draft.save", compose: compose("Primary", { key: "compose-2" }), base: 0 });
    const { id: draft, message } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body: OLD });
    const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
    const files = [{ key: "upload", name: "terms.pdf", mime: "application/pdf", size: 10 }];
    const save = (text: string, opened: string, base?: number, attached = files) =>
      say({ type: "mail.draft.save", compose: compose(text, { draft, opened: secondary || opened === message.id ? opened : undefined, files: attached }), base });
    let latest = await save(NEW, message.id, secondary ? undefined : thread.saved);
    assert.equal(latest.draft, draft);
    assert.equal(latest.opened, mine.drafts.get(draft));
    const phone = () => mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, thread_id: "a", recipient_email: "dana@acme.example", body: NEW }).message.id;
    const attached = scenario === "replacement" ? [{ ...files[0], key: "other" }] : files;
    const before = mutations(composio);
    if (scenario !== "while held") {
      const current = scenario === "before save" ? phone() : latest.opened;
      const next = await save("One more line.", latest.opened, latest.version, attached);
      if (scenario === "save again") {
        assert.equal(next.draft, draft);
        assert.ok(next.opened && next.opened !== latest.opened);
        latest = next;
      } else {
        assert.ok(next.error || next.changed);
        assert.deepEqual([mine.drafts.get(draft), mutations(composio)], [current, before]);
      }
    }
    const mail = compose("Final", { draft, base: latest.version, opened: secondary ? latest.opened : undefined, files: attached });
    await say({ type: "mail.send", compose: mail, hold: 30_000 });
    const current = scenario === "while held" ? phone() : mine.drafts.get(draft);
    inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", Date.now() - 5);
    await inside.mailDesk.desk.outbox.run();
    await settle();
    if (scenario === "save again") {
      await mailed();
      assert.deepEqual(out(), ["Final"]);
      assert.deepEqual(mine.messages.find((one) => one.labels.includes("SENT"))?.files?.map((one) => one.id), ["upload"]);
    } else {
      assert.equal(inside.mailDesk.desk.outbox.item(mail.key).state, "failed");
      assert.deepEqual([out(), mine.drafts.get(draft), mutations(composio)], [[], current, before]);
    }
    if (primary) assert.equal(mine.drafts.get(primary.draft), primary.opened);
  });
}

for (const action of ["plain", "save", "send", "kept", "incoming", "held", "wrong", "hidden"]) {
  test(`reply after overlapping To, Cc and Bcc: ${action}`, async (t) => {
    const { say, compose, mine, composio, inside, settle, out, mailed } = await both(t);
    const to = ["dana@acme.example"], sam = "sam@acme.example", pat = "pat@acme.example";
    const shown = ["a1"];
    const plain = action === "plain";
    const copies = plain ? { bcc: to } : { cc: [...to, sam], bcc: [...to, sam, pat] };
    const native = action === "kept" && mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: to[0], body: OLD,
      ...copies, attachment: { s3key: "terms", name: "Terms.pdf", mimetype: "application/pdf" } });
    const thread = native && (await say({ type: "mail.thread", account: work, thread: "a" })).thread;
    const original = native && thread.messages.find((one: any) => one.draft === native.id);
    const file = original ? { draft_files: true, opened_kept: original.files } : {};
    const first = await say({ type: "mail.draft.save", base: thread ? thread.saved : 0, compose: compose(OLD, {
      shown, ...copies, ...file, ...(original && { draft: original.draft, opened: original.id, opened_cc: copies.cc, opened_people: { to, bcc: copies.bcc } }),
    }) });
    assert.ok(first.opened && first.draft);
    const copy = mine.get(first.opened)!;
    assert.deepEqual([copy.to, copy.cc ?? "", copy.bcc ?? ""], [to[0], plain ? "" : sam, plain ? "" : pat]);
    const before = mutations(composio);
    const edit = plain ? {} : { opened: first.opened, opened_cc: [sam], opened_people: { to, bcc: action === "wrong" ? copies.bcc : [pat] }, bcc: [sam] };
    let mail = compose(NEW, { draft: first.draft, base: first.version, shown, ...edit, ...file });
    if (action === "incoming") mine.add({ id: "a2", thread: "a", from: to[0], subject: "Contract", text: "Wait", at: Date.now(), labels: ["INBOX"] });
    if (action === "hidden") copy.headers = { Bcc: "else@acme.example" };
    const invalid = ["wrong", "hidden", "incoming"].includes(action);
    if (action === "kept") {
      assert.ok((await say({ type: "mail.send", compose: mail, hold: 0 })).error);
      assert.deepEqual(mutations(composio), before);
    }
    if (action === "save" || action === "kept" || invalid) {
      const saved = await say({ type: "mail.draft.save", compose: mail, base: mail.base });
      if (invalid) {
        assert.ok(saved.error || saved.changed);
        assert.deepEqual([mine.drafts.get(first.draft), mutations(composio)], [first.opened, before]);
      } else {
        assert.ok(saved.opened && saved.draft === first.draft);
        const updated = mine.get(saved.opened)!;
        assert.deepEqual([updated.to, updated.cc ?? "", updated.bcc], [to[0], "", sam]);
        mail = compose(NEW, { draft: saved.draft, base: saved.version, shown, bcc: [sam], ...file,
          ...(original && { opened: saved.opened, opened_cc: [], opened_people: { to, bcc: [sam] } }) });
      }
    }
    await say({ type: "mail.send", compose: mail, hold: 30_000 });
    if (action === "held") mine.run("GMAIL_UPDATE_DRAFT", { thread_id: "a", draft_id: first.draft, recipient_email: to[0], body: OLD });
    const current = mine.drafts.get(first.draft);
    inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", Date.now() - 5);
    await inside.mailDesk.desk.outbox.run();
    await settle();
    if (invalid || action === "held") {
      assert.equal(inside.mailDesk.desk.outbox.item(mail.key).state, "failed");
      assert.deepEqual([out(), mine.drafts.get(first.draft), mutations(composio)], [[], current, before]);
    } else {
      await mailed();
      const sent = mine.messages.find((one) => one.labels.includes("SENT"))!;
      assert.deepEqual([out(), sent.to, sent.cc ?? "", sent.bcc ?? "", sent.files?.map((one) => one.name) ?? []],
        [[NEW], to[0], "", plain ? "" : sam, original ? ["Terms.pdf"] : []]);
    }
  });
}

for (const secondary of [false, true]) for (const field of ["to", "bcc"]) for (const action of ["send", "save", "remove", "undo", "hidden", "missing", "wrong", "held", "incoming", "500"]) {
  test(`visible ${field} edit on a native reply: ${action}, secondary: ${secondary}`, async (t) => {
    const { say, compose, mine, composio, inside, out, settle, mailed } = await both(t);
    const primary = secondary && await say({ type: "mail.draft.save", compose: compose("Primary", { key: "compose-2" }), base: 0 });
    const to = ["dana@acme.example"], pat = "pat@acme.example";
    const args = { thread_id: "a", recipient_email: to[0], body: OLD };
    const { id: draft, message } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", args);
    const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
    const add = field === "to" ? { to: [...to, pat], bcc: [] } : { to, bcc: [pat] };
    const original = { to, bcc: [] };
    let mail = compose(NEW, { draft, shown: thread.seen, base: secondary ? undefined : thread.saved, opened: message.id, ...add,
      opened_people: action === "missing" ? undefined : action === "wrong" ? add : original });
    if (action === "hidden") mine.get(message.id)!.headers = { Bcc: "else@acme.example" };
    const before = mutations(composio);
    const invalid = ["missing", "wrong", "hidden"].includes(action);
    if (action === "save" || action === "remove" || action === "500" || invalid) {
      if (action === "500") composio.fault = (tool) => tool === "GMAIL_UPDATE_DRAFT" ? { status: 500 } : undefined;
      const saved = await say({ type: "mail.draft.save", compose: mail, base: mail.base });
      composio.fault = undefined;
      if (invalid || action === "500") assert.ok(saved.error || saved.changed);
      else {
        assert.ok(saved.opened && saved.draft === draft);
        const copy = mine.get(saved.opened)!;
        assert.deepEqual([copy.text, copy.to, copy.bcc], [NEW, add.to.join(", "), add.bcc.join(", ")]);
        mail = compose(NEW, { draft, shown: thread.seen, base: saved.version, opened: saved.opened,
          ...(action === "remove" ? { ...original, opened_people: add } : add) });
      }
    }
    const send = (compose: unknown) => say({ type: "mail.send", compose, hold: 30_000 });
    await send(mail);
    const held = inside.mailDesk.desk.outbox.item(mail.key).compose;
    if (mail.opened_people) assert.match(held.opened_people, /^[a-f0-9]{64}$/);
    if (action === "remove") assert.equal(JSON.stringify(held).includes(pat), false);
    if (action === "undo") {
      await say({ type: "mail.unsend", key: mail.key });
      assert.deepEqual([out(), mutations(composio)], [[], before]);
      await send({ ...held, key: "compose-3" });
    }
    if (action === "incoming") mine.add({ id: "a2", thread: "a", from: to[0], subject: "Contract", text: "Wait", at: Date.now(), labels: ["INBOX"] });
    if (action === "held") mine.run("GMAIL_UPDATE_DRAFT", { ...args, draft_id: draft });
    const current = mine.drafts.get(draft);
    inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", Date.now() - 5);
    await inside.mailDesk.desk.outbox.run();
    await settle();
    if (invalid || ["incoming", "held", "500"].includes(action)) {
      assert.equal(inside.mailDesk.desk.outbox.item(mail.key).state, "failed");
      assert.deepEqual([out(), mine.drafts.get(draft), mutations(composio)], [[], current, action === "500" ? [0, 1, 0, 0] : before]);
    } else {
      await mailed(action === "undo" ? "compose-3" : mail.key);
      const sent = mine.messages.find((one) => one.labels.includes("SENT"))!;
      const expected = action === "remove" ? original : add;
      assert.deepEqual([out(), sent.to, sent.bcc ?? "", sent.files ?? []], [[NEW], expected.to.join(", "), expected.bcc.join(", "), []]);
      assert.equal(mine.drafts.get(draft), action === "save" || action === "remove" ? undefined : current);
    }
    if (primary) assert.equal(mine.drafts.get(primary.draft), primary.opened);
  });
}

for (const field of ["to", "bcc"]) for (const action of ["open", "undo", "save", "hidden", "changed", "missing"]) {
  test(`a fresh window edits ${field} after an unchanged press: ${action}`, async (t) => {
    const { say, compose, mine, composio, inside, out, settle, mailed } = await both(t);
    const to = ["dana@acme.example"], pat = "pat@acme.example";
    const args = { thread_id: "a", recipient_email: to[0], body: OLD };
    const { id: draft, message } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", args);
    const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
    const send = (compose: unknown) => say({ type: "mail.send", compose, hold: 30_000 });
    const first = compose(OLD, { draft, base: thread.saved, opened: message.id, shown: thread.seen, opened_people: { to, bcc: [] }, opened_cc: [] });
    const box = inside.mailDesk.desk.outbox;
    await send(first);
    inside.feed.sql.exec("UPDATE mail_outbox SET due = 1");
    await box.run();
    const failed = box.item(first.key);
    assert.equal(failed.state, "failed");
    assert.match(failed.compose.opened_people, /^[a-f0-9]{64}$/);
    let copy = failed.compose;
    if (action === "undo") {
      await send(copy);
      copy = box.item(first.key).compose;
      await say({ type: "mail.unsend", key: first.key });
    } else await say({ type: "mail.outbox.clear", key: first.key });
    const edit = field === "to" ? { to: [...to, pat], bcc: [] } : { to, bcc: [pat] };
    let mail = { ...copy, key: "compose-3", ...edit };
    if (action === "missing") delete mail.opened_people;
    if (action === "changed") mine.run("GMAIL_UPDATE_DRAFT", { ...args, draft_id: draft });
    if (action === "hidden") mine.get(message.id)!.headers = { Bcc: "else@acme.example" };
    const current = mine.drafts.get(draft), before = mutations(composio);
    const blocked = ["missing", "hidden", "changed"].includes(action);
    if (blocked || action === "save") {
      const saved = await say({ type: "mail.draft.save", compose: mail, base: mail.base });
      if (blocked) assert.ok(saved.changed || saved.error);
      else {
        assert.ok(saved.opened && saved.opened !== message.id);
        mail = compose(OLD, { ...edit, key: mail.key, draft, base: saved.version, shown: thread.seen });
      }
    }
    await send(mail);
    inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", Date.now() - 5);
    await box.run();
    await settle();
    if (blocked) {
      assert.equal(box.item(mail.key).state, "failed");
      assert.deepEqual([out(), mine.drafts.get(draft), mutations(composio)], [[], current, before]);
    } else {
      await mailed(mail.key);
      const sent = mine.messages.find((one) => one.labels.includes("SENT"))!;
      assert.deepEqual([out(), sent.to, sent.bcc ?? "", sent.files ?? []], [[OLD], edit.to.join(", "), edit.bcc.join(", "), []]);
      assert.equal(mine.drafts.get(draft), action === "save" ? undefined : current);
    }
  });
}

for (const role of ["primary", "secondary", "native"]) for (const after of ["retry", "twice", "edited", "incoming", "approval", "mailbox", "408", "500", "lost"]) {
  test(`kept draft after Gmail refuses the send: ${role}, ${after}`, async (t) => {
    const { say, wire, compose, mine, composio, inside, mailed, out, settle } = await both(t);
    const files = [{ key: "k", name: "a.pdf", mime: "application/pdf", size: 5 }];
    const primary = role !== "native" && await say({ type: "mail.draft.save", compose: compose(OLD, { key: "compose-2", files }), base: 0 });
    const args = { thread_id: "a", recipient_email: "dana@acme.example", body: OLD, attachment: { s3key: "k", name: "a.pdf", mimetype: "application/pdf" } };
    const other = mine.run("GMAIL_CREATE_EMAIL_DRAFT", args);
    const draft = role === "primary" ? primary.draft : other.id;
    const untouched = role === "primary" ? other.id : primary?.draft;
    const opened = mine.drafts.get(draft), before = mine.drafts.get(untouched);
    const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
    const shown = thread.seen, base = role === "secondary" ? undefined : thread.saved;
    let mail = compose(NEW, { draft, opened, draft_files: true, opened_kept: thread.messages.find((one: any) => one.id === opened).files, shown, base, opened_people: { to: [args.recipient_email], bcc: [] }, opened_cc: [], bcc: ["pat@acme.example"] });
    const box = inside.mailDesk.desk.outbox;
    box.recheckMs = 1;
    const send = (compose: unknown) => say({ type: "mail.send", compose, hold: 30_000 });
    const run = async () => {
      inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", Date.now() - 5);
      await box.run();
      await settle();
      return box.item(mail.key);
    };
    composio.fault = (tool) => {
      if (tool !== "GMAIL_SEND_DRAFT") return;
      if (after === "mailbox") inside.mailDesk.desk.revision++;
      return after === "lost" ? "lost" : { status: Number(after) || 429 };
    };
    assert.ok((await send(mail)).error);
    assert.deepEqual(mutations(composio), [0, 0, 0, 0]);
    const ack = await say({ type: "mail.draft.save", compose: mail, base });
    assert.deepEqual([ack.draft, ack.opened], [draft, mine.drafts.get(draft)]);
    mail = { ...mail, base: ack.version, opened: ack.opened, opened_people: { to: mail.to, bcc: ["pat@acme.example"] } };
    assert.deepEqual(mutations(composio), [0, 1, 0, 0]);
    await send(mail);
    const failed = await run();
    await box.run();
    assert.deepEqual(mutations(composio), [0, 1, 1, 0]);
    assert.equal(mine.drafts.get(untouched), before);
    if (after === "lost") {
      assert.deepEqual(out(), [NEW]);
      assert.ok(["sent", "unsure"].includes(failed.state));
      assert.equal(failed.compose?.updated_from, undefined);
      return;
    }
    assert.deepEqual(out(), []);
    const updated = mine.drafts.get(draft);
    assert.ok(updated && updated !== opened);
    let retry = failed.compose;
    if (["408", "500", "mailbox"].includes(after)) {
      assert.equal(failed.state, after === "mailbox" ? "failed" : "unsure");
      assert.equal(retry.opened, updated);
      assert.equal(retry.updated_from, undefined);
      return;
    }
    assert.equal(failed.state, "failed");
    assert.deepEqual([retry.updated_from, retry.opened, retry.shown], [undefined, updated, ["a1"]]);
    if (role === "primary") assert.ok(retry.base > base);
    assert.match(retry.opened_people, /^[a-f0-9]{64}$/);
    const fresh = await say({ type: "mail.thread", account: work, thread: "a" });
    if (role === "primary") assert.equal(fresh.thread.saved, retry.base);
    if (after === "approval") {
      for (const edit of [{ shown: ["a1", "a2"] }, { opened }, { text: OLD }, { bcc: [] }, { draft_files: undefined }, { opened_kept: undefined }, { opened_kept: "0".repeat(64) }]) {
        const { review } = await wire({ type: "mail.review", compose: retry, draftHeaders: true });
        assert.ok(review?.ticket);
        assert.ok((await wire({ type: "mail.submit", ticket: review.ticket, compose: { ...retry, ...edit } })).error);
        assert.equal(box.item(mail.key).state, "failed");
      }
      assert.deepEqual(mutations(composio), [0, 1, 1, 0]);
      return;
    }
    if (after === "twice") {
      await send(retry);
      const again = await run();
      assert.equal(again.state, "failed");
      assert.deepEqual([again.compose.updated_from, again.compose.opened], [retry.updated_from, mine.drafts.get(draft)]);
      assert.equal(again.compose.opened, updated);
      retry = again.compose;
    }
    composio.fault = undefined;
    if (after === "edited") mine.run("GMAIL_UPDATE_DRAFT", { ...args, draft_id: draft, body: NEW });
    if (after === "incoming") mine.add({ id: "a2", thread: "a", from: args.recipient_email, subject: "Contract", text: "Wait", at: Date.now(), labels: ["INBOX"] });
    const current = mine.drafts.get(draft);
    await send(retry);
    const done = await run();
    assert.equal(mine.drafts.get(untouched), before);
    if (after === "edited" || after === "incoming") {
      assert.deepEqual([done.state, out(), mutations(composio), mine.drafts.get(draft)], ["failed", [], [0, 1, 1, 0], current]);
      return;
    }
    await mailed();
    const sent = mine.messages.find((one) => one.labels.includes("SENT"))!;
    assert.deepEqual([done.state, out(), sent.to, sent.bcc, sent.files?.map((one) => one.name), mine.drafts.has(draft)],
      ["sent", [NEW], args.recipient_email, "pat@acme.example", ["a.pdf"], false]);
    const n = after === "twice" ? 3 : 2;
    assert.deepEqual(mutations(composio), [0, 1, n, 0]);
  });
}

for (const initial of [[], ["sam@acme.example"]]) for (const action of ["send", "edit", "held", "wrong source", "hidden copy"]) {
  test(`native reply: ${action} with ${initial.length} original Cc`, async (t) => {
    const { say, compose, mine, inside, composio, settle, out, mailed } = await both(t);
    const args = { thread_id: "a", recipient_email: "dana@acme.example", body: OLD, cc: initial,
      ...(action === "hidden copy" && { bcc: ["bo@acme.example"] }) };
    const { id: draft, message } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", args);
    const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
    const cc = ["lee@acme.example"];
    const source = action === "wrong source" ? ["else@acme.example"] : initial;
    let mail = compose(NEW, { draft, opened: message.id, opened_cc: source, base: thread.saved, cc });
    if (action !== "send" && action !== "held") {
      const saved = await say({ type: "mail.draft.save", compose: mail, base: thread.saved });
      if (action === "edit") {
        assert.equal(saved.draft, draft);
        assert.equal(mine.get(saved.opened)?.cc, cc[0]);
        const removed = await say({ type: "mail.draft.save", compose: compose(NEW, { draft, opened: saved.opened, opened_cc: cc }), base: saved.version });
        assert.equal(removed.draft, draft);
        assert.ok(!mine.get(removed.opened)?.cc);
        mail = compose(NEW, { draft, opened: removed.opened, opened_cc: [], base: removed.version, cc });
      } else assert.ok(saved.error);
    }
    await say({ type: "mail.send", compose: mail, hold: 30_000 });
    const held = inside.mailDesk.desk.outbox.item(mail.key);
    assert.match(held.compose.opened_cc, /^[a-f0-9]{64}$/);
    const revision = action === "held" ? mine.run("GMAIL_UPDATE_DRAFT", { ...args, draft_id: draft }).message.id : message.id;
    inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", Date.now() - 5);
    await inside.mailDesk.desk.outbox.run();
    await settle();
    if (action === "send" || action === "edit") {
      await mailed();
      assert.deepEqual([out(), mine.messages.find((one) => one.labels.includes("SENT"))?.cc], [[NEW], cc[0]]);
    } else {
      assert.equal(inside.mailDesk.desk.outbox.item(mail.key).state, "failed");
      assert.deepEqual([out(), mine.drafts.get(draft), ...mutations(composio)], [[], revision, 0, 0, 0, 0]);
    }
  });
}

test("Mail can edit a verified native draft without losing copied recipients or a kept file", async (t) => {
  for (const file of [false, true]) {
    const { say, compose, mine } = await both(t);
    const cc = ["sam@acme.example"], bcc = ["bo@acme.example"];
    const { id } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body: OLD, cc, bcc,
      ...(file && { attachment: { s3key: "k", name: "terms.pdf", mimetype: "application/pdf" } }) });
    const { saved } = (await say({ type: "mail.thread", account: work, thread: "a" })).thread;
    const edit = (more: Record<string, unknown>) => say({ type: "mail.draft.save", compose: compose(NEW, { draft: id, opened: mine.drafts.get(id), ...more }), base: saved });
    assert.ok((await edit(file ? { cc, bcc } : { cc })).error);
    assert.equal((await edit({ cc, bcc, ...(file && { draft_files: true }) })).draft, id);
    const next = mine.get(mine.drafts.get(id)!)!;
    assert.deepEqual([next.text, next.cc, next.bcc, next.files?.[0]?.name], [NEW, cc[0], bcc[0], file ? "terms.pdf" : undefined]);
  }
});

test("a retired reply Gmail won't delete does not hold his explicit choice over a different native draft", async (t) => {
  const { save, row, reply, replies, mine, composio, asksAgain, say } = await both(t);
  await save(OLD);
  composio.fault = (tool) => tool === "GMAIL_DELETE_DRAFT" ? { status: 500 } : undefined;
  await reply("Call me.", { over: (await row()).saved_reply.version });
  const next = await asksAgain(Date.now() + 5);
  mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body: "Still checking." });
  const { saved } = (await say({ type: "mail.thread", account: work, thread: "a" })).thread;
  assert.ok(saved);
  await say({ type: "feed.send", replies: [{ item: next.id, text: NEW, over: saved, seen: ["a1", "a2"] }] });
  assert.deepEqual(replies(), ["Call me.", NEW]);
});

test("Keep this one: neither a hidden body nor an unverified Gmail draft is overwritten", async (t) => {
  for (const missing of ["body", "data", "payload", "listing"]) {
    const { say, compose, mine, composio } = await both(t);
    const { id, message } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body: "Preview" });
    if (missing === "body") mine.get(message.id)!.bytes = Buffer.from("More than the preview");
    if (missing === "data") mine.get(message.id)!.bytes = Buffer.alloc(0);
    if (missing === "payload") mine.whole = false;
    const { saved } = (await say({ type: "mail.thread", account: work, thread: "a" })).thread;
    if (missing === "listing") composio.fault = (tool) => tool === "GMAIL_LIST_DRAFTS" ? { status: 500 } : undefined;
    const result = await say({ type: "mail.draft.save", compose: compose(NEW, { draft: id }), base: saved });
    assert.match(result.error, /check your draft in Gmail/i);
    assert.deepEqual([mine.drafts.get(id), composio.of("GMAIL_UPDATE_DRAFT").length, composio.of("GMAIL_DELETE_DRAFT").length], [message.id, 0, 0]);
  }
});

test("a reply that may have gone isn't sent again from her next email, also once he has changed it and changed it back", async (t) => {
  for (const between of [[], ["Something else", NEW]]) {
    const { save, row, say, composio, asksAgain, replies, item, mine, out } = await both(t);
    const draft = await save(NEW);
    composio.fault = unclear("lost");
    const send = async (id: string, text: string) => say({ type: "feed.send", replies: [{ item: id, text, key: "compose-1", over: (await row())?.saved_reply?.version, seen: [] }] });
    assert.ok((await send(item, NEW)).failed[0].maybe_sent);
    composio.fault = undefined;
    for (const text of between) await save(text);
    const revision = mine.drafts.get(draft);
    assert.ok(revision);
    const next = await asksAgain(Date.now());
    composio.fault = (tool) => tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" ? { status: 500 } : undefined;
    assert.deepEqual((await send(next.id, NEW)).sent, []);
    composio.fault = undefined;
    assert.match((await send(next.id, NEW)).failed[0].error, /did go/);
    assert.deepEqual(replies(), [NEW]);
    assert.deepEqual([out(), mine.drafts.get(draft), composio.of("GMAIL_DELETE_DRAFT").length], [[NEW], between.length ? revision : undefined, between.length ? 0 : 1]);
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

for (const native of [true, false]) for (const neighbor of [true, false]) for (const action of ["send", "save", "failed"]) {
  test(`confirmed discard Undo: native ${native}, neighbor ${neighbor}, ${action}`, async (t) => {
    const { say, compose, mine, inside, composio, out, mailed, settle } = await both(t);
    const create = (body: string) => mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body });
    const first = native ? create(NEW) : await say({ type: "mail.draft.save", compose: compose(NEW), base: 0 });
    const draft = native ? first.id : first.draft, opened = native ? first.message.id : first.opened;
    const other = neighbor && create(OLD);
    const read = async () => (await say({ type: "mail.thread", account: work, thread: "a" })).thread;
    const before = await read();
    assert.ok(before.saved && opened && draft);
    const row = () => inside.feed.sql.exec("SELECT version, copies, revisions FROM feed_saved WHERE thread = 'a'").toArray()[0];
    if (action === "failed") composio.fault = (tool) => tool === "GMAIL_DELETE_DRAFT" ? { status: 500 } : undefined;
    const answer = await say({ type: "mail.draft.discard", account: work, draft, opened });
    if (action === "failed") {
      assert.equal(answer.type, "error");
      assert.equal(mine.drafts.get(draft), opened);
      assert.equal(row().version, before.saved);
      return;
    }
    assert.equal(answer.type, "ok");
    assert.equal(mine.drafts.has(draft), false);
    if (native && other) {
      assert.deepEqual(JSON.parse(row().copies), [OLD]);
      assert.deepEqual(JSON.parse(row().revisions).map((one: any) => one.id), [other.message.id]);
      assert.notEqual(row().version, before.saved);
    }
    if (!other) assert.equal(row(), undefined);
    const after = await read();
    assert.equal(after.saved_draft, other ? other.id : undefined);
    const key = "compose-2", fresh = compose(NEW, { key, shown: ["a1"], base: 0 });
    if (action === "save") {
      const save = await say({ type: "mail.draft.save", compose: fresh, base: 0 });
      if (other) assert.equal(save.changed.version, after.saved);
      else assert.ok(save.opened && save.draft && save.draft !== draft);
      assert.deepEqual(draftsOf(mine), [other ? OLD : NEW]);
    } else {
      await say({ type: "mail.send", compose: fresh, hold: 30_000 });
      inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", Date.now() - 5);
      await inside.mailDesk.desk.outbox.run();
      await settle();
      await mailed(key);
      assert.deepEqual([out(), draftsOf(mine)], [[NEW], other ? [OLD] : []]);
    }
    if (other) assert.equal(mine.drafts.get(other.id), other.message.id);
  });
}

for (const upload of [false, true]) for (const action of ["immediate", "saved", "incoming", "replacement", "stale"]) {
  test(`delivery after confirmed discard: ${action}, uploaded: ${upload}`, async (t) => {
    const { say, compose, mine, inside, composio, settle, out, mailed } = await both(t);
    const files = upload ? [{ key: "upload", name: "terms.pdf", mime: "application/pdf", size: 10 }] : undefined;
    const first = await say({ type: "mail.draft.save", compose: compose(NEW, { files }), base: 0 });
    assert.ok(first.draft && first.opened && first.version > 0);
    assert.equal((await say({ type: "mail.draft.discard", account: work, draft: first.draft, opened: first.opened })).type, "ok");
    await settle();
    assert.deepEqual(draftsOf(mine), []);
    const key = "compose-2", shown = ["a1"];
    const fresh = compose(NEW, { key, shown, files, base: 0 });
    const replacement = action === "replacement" && await say({ type: "mail.draft.save", compose: compose(OLD, { key: "compose-3" }), base: 0 });
    if (replacement) {
      const save = await say({ type: "mail.draft.save", compose: fresh, base: 0 });
      assert.equal(save.changed.version, replacement.version);
    }
    const saved = action === "saved" && await say({ type: "mail.draft.save", compose: fresh, base: 0 });
    if (saved) assert.ok(saved.opened && saved.draft !== first.draft);
    const mail = saved ? { ...fresh, draft: saved.draft, opened: saved.opened, base: saved.version }
      : action === "stale" ? { ...fresh, base: first.version } : fresh;
    const before = mutations(composio);
    await say({ type: "mail.send", compose: mail, hold: 30_000 });
    if (action === "incoming") mine.add({ id: "a2", thread: "a", from: "dana@acme.example", subject: "Contract", text: "Wait", at: Date.now(), labels: ["INBOX"] });
    inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", Date.now() - 5);
    await inside.mailDesk.desk.outbox.run();
    await settle();
    if (action === "incoming" || action === "stale") {
      assert.equal(inside.mailDesk.desk.outbox.item(key).state, "failed");
      assert.deepEqual([out(), mutations(composio)], [[], before]);
      return;
    }
    await mailed(key);
    const sent = mine.messages.find((one) => one.labels.includes("SENT"))!;
    assert.deepEqual([out(), sent.to, sent.files?.map((one) => one.id) ?? []], [[NEW], "dana@acme.example", upload ? ["upload"] : []]);
    assert.deepEqual(draftsOf(mine), replacement ? [OLD] : []);
    if (replacement) assert.equal(mine.drafts.get(replacement.draft), replacement.opened);
  });
}

test("a draft he discarded can't be sent or saved from a window that was away", async (t) => {
  const { save, say, compose, mine } = await both(t);
  const draft = await save(NEW);
  await say({ type: "mail.draft.discard", account: work, draft });
  assert.deepEqual((await say({ type: "mail.outbox", writing: ["compose-1", draft] })).over, ["compose-1", draft]);
  for (const type of ["mail.send", "mail.draft.save"]) assert.match((await say({ type, compose: compose(NEW, { draft }), hold: 0 })).error, /You discarded this draft/);
  assert.equal((await say({ type: "mail.draft.save", compose: compose("Something else", { draft }) })).type, "mail.draft");
  assert.deepEqual(draftsOf(mine), ["Something else"]);
});

test("a message on its way can be sent again although the draft it was saved in was thrown away", async (t) => {
  const { save, say, compose, composio, sent, out, mailed } = await both(t);
  const draft = await save(NEW);
  composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? { status: 400 } : undefined;
  await say({ type: "mail.send", compose: compose(NEW), hold: 0 });
  await until(() => sent.some((one) => one.type === "mail.outbox" && one.items?.some((it: any) => it.state === "failed")));
  await say({ type: "mail.draft.discard", account: work, draft });
  composio.fault = undefined;
  await say({ type: "mail.send", compose: compose(NEW), hold: 0 });
  await mailed();
  assert.deepEqual(out(), [NEW]);
});

test("sending an older copy leaves the newer words another window saved in the same draft", async (t) => {
  const { say, compose, mine, settle, mailed, said, out, inside, composio } = await both(t);
  const first = await say({ type: "mail.draft.save", compose: compose(OLD), base: 0 });
  const newer = await say({ type: "mail.draft.save", compose: compose(NEW, { key: "compose-2", draft: first.draft }), base: first.version });
  await say({ type: "mail.send", compose: compose(OLD, { draft: first.draft, base: first.version }), hold: 0 });
  await until(() => inside.mailDesk.desk.outbox.item("compose-1").state === "failed");
  assert.deepEqual(mutations(composio), [0, 1, 0, 0]);
  await settle();
  assert.deepEqual([out(), draftsOf(mine), said("mail.replied")], [[], [NEW], []]);
  await say({ type: "mail.outbox.clear", key: "compose-1" });
  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  assert.equal(thread.saved, newer.version);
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

for (const outcome of ["prior", "overlap", "direct", "later", "unrelated", "ambiguous", "other account", "In-Reply-To", "References", "older message", "missing root", "later with other account"]) for (const delayed of [false, true]) {
  test("a standalone draft after Home: " + JSON.stringify({ outcome, delayed }), async (t) => {
    const start = Math.floor(Date.now() / 1000) * 1000;
    let now = start;
    t.mock.method(Date, "now", () => now);
    const pair = outcome === "other account";
    const scenario = async (home: boolean) => {
      now = start;
      const { say, mine, open, item, compose, restart, inside, desk, replies, composio, settle } = await both(t, false);
      await open();
      const sql = inside.feed.sql;
      const mail = compose("Noon?", { key: "standalone-1", thread: undefined });
      const otherAccount = async () => {
        inside.feed.unsure("approval:another", await sha256(JSON.stringify(["ca_other", "a", mail.to[0], mail.text])), now);
        assert.deepEqual(sql.exec("SELECT item FROM feed_unsure").toArray().map((row: any) => row.item), ["approval:another"]);
      };
      if (pair) {
        await otherAccount();
        const add = mine.add.bind(mine);
        t.mock.method(mine, "add", (one: Parameters<typeof add>[0]) => add(one.labels?.includes("SENT") ? { ...one, id: "copy", thread: "a" } : one));
        if (home) {
          composio.fault = unclear("lost");
          assert.ok((await say(fromHome(item, mail.text))).failed[0].maybe_sent);
          restart();
          composio.fault = undefined;
          assert.match((await say(fromHome(item, OLD, { key: "compose-2" }))).failed[0].error, /did go/);
        }
      } else {
        assert.deepEqual((await say(fromHome(item, mail.text))).sent, [item]);
        assert.equal(sql.exec("SELECT 1 FROM feed_unsure").toArray().length, 0);
        if (outcome === "later with other account") await otherAccount();
      }
      restart(true);
      now += 500;
      const { draft, opened } = await say({ type: "mail.draft.save", compose: mail });
      assert.ok(draft && opened);
      const run = mine.run.bind(mine);
      let hidden = delayed;
      t.mock.method(mine, "run", (tool: string, args: Parameters<typeof run>[1]) => {
        const data = run(tool, args) as any;
        if (tool === "GMAIL_SEND_EMAIL") {
          const copy = mine.get(data.id)!;
          if (outcome === "In-Reply-To" || outcome === "References") copy.headers = { [outcome]: "<earlier@example.org>" };
          else if (outcome === "older message") mine.add({ thread: copy.thread, from: mail.to[0], at: start - HOUR });
          else if (outcome !== "unrelated" && outcome !== "missing root") copy.thread = data.threadId = "a";
          if (outcome.startsWith("later") || outcome === "ambiguous") {
            now += 1500;
            copy.at = now;
            if (outcome === "ambiguous") mine.add({ ...copy, id: "duplicate" });
          }
        }
        if (outcome === "missing root" && tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" && args.thread_id !== "a") data.messages = [];
        if (hidden && data?.messages) data.messages = data.messages.filter((one: any) => !one.labelIds.includes("SENT"));
        for (const one of data?.messages ?? [data]) if (one?.labelIds?.includes("SENT") && one.messageTimestamp) one.messageTimestamp = Math.floor(Date.parse(one.messageTimestamp) / 1000);
        return data;
      });
      const failed = outcome === "prior" || (pair && home);
      composio.fault = (tool) => tool !== "GMAIL_SEND_EMAIL" || outcome === "direct" ? undefined : failed ? { status: 503 } : "lost";
      desk().outbox.recheckMs = 0;
      await say({ type: "mail.send", compose: { ...mail, draft, opened }, hold: 0 });
      await desk().outbox.run();
      await settle();
      const proven = ["direct", "later", "unrelated", "later with other account"].includes(outcome);
      const status = () => [desk().outbox.items()[0].state, mine.drafts.get(draft), composio.of("GMAIL_DELETE_DRAFT").length];
      const sent = ["sent", undefined, 1], kept = ["unsure", opened, 0];
      assert.deepEqual(status(), proven && (!delayed || outcome === "direct") ? sent : kept);
      now += 500;
      if (pair) {
        sql.exec(`WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n < 2000)
          INSERT INTO did(id, at, agent, data) SELECT 'other:' || n, ?, 'remy', '{"state":"done","text":"other"}' FROM ids`, now);
        inside.record.prune();
        assert.equal(sql.exec("SELECT 1 FROM did WHERE app = 'gmail'").toArray().length, 0);
      }
      restart(true);
      composio.fault = undefined;
      hidden = false;
      const tables = ["feed_saved", "feed_over", "feed_made", "feed_unsure", "feed_hidden", "mail_from_home", "mail_outbox"];
      const state = pair && {
        data: tables.map((name) => sql.exec("SELECT * FROM " + name).toArray()),
        copy: mine.run("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", { message_id: "copy", format: "full" }),
        thread: mine.run("GMAIL_FETCH_MESSAGE_BY_THREAD_ID", { thread_id: "a" }),
        list: mine.run("GMAIL_FETCH_EMAILS", { query: "in:sent", max_results: 20 }),
      };
      await say({ type: "mail.outbox", check: mail.key });
      await settle();
      assert.deepEqual(status(), proven ? sent : kept);
      assert.deepEqual([replies().length, composio.of("GMAIL_SEND_EMAIL").length], [Number(home), 1]);
      return state;
    };
    const prior = await scenario(true);
    if (pair) assert.deepEqual(prior, await scenario(false));
  });
}

for (const homeFirst of [false, true]) for (const scenario of [
  "confirmed", "pending", "later", "precise", "separate", ...(homeFirst ? ["expired", "later expired", "other mailbox", "legacy", "visible"] : []),
]) {
  test("Home and standalone receipts: " + JSON.stringify({ homeFirst, scenario }), async (t) => {
    let now = Math.floor(Date.now() / 1000) * 1000;
    t.mock.method(Date, "now", () => now);
    const expired = scenario.endsWith("expired"), other = scenario === "other mailbox";
    const { item, say, mine, composio, restart, replies, out, open, compose, desk, inside } = await both(t, !homeFirst || expired);
    await open();
    let hidden = true;
    const run = mine.run.bind(mine);
    t.mock.method(mine, "run", (tool: string, args: Parameters<typeof run>[1]) => {
      const data = run(tool, args) as any;
      if (tool === "GMAIL_SEND_EMAIL" && scenario !== "separate") mine.get(data.id)!.thread = data.threadId = "a";
      if (hidden && data?.messages) data.messages = data.messages.filter((one: any) => !one.labelIds.includes("SENT"));
      if (scenario !== "precise") for (const one of data?.messages ?? [data]) {
        if (one?.messageTimestamp && one.labelIds?.includes("SENT")) one.messageTimestamp = Math.floor(Date.parse(one.messageTimestamp) / 1000);
      }
      return data;
    });
    const pending = scenario === "pending", later = other || scenario.startsWith("later") || scenario === "separate";
    const mail = compose("Noon?", { key: "standalone-1", thread: undefined });
    const home = () => say(fromHome(item, mail.text));
    let draft = "", opened = "";
    for (const first of [true, false]) {
      const unsure = !first || pending;
      composio.fault = (tool) => unsure && (tool === "GMAIL_REPLY_TO_THREAD" || tool === "GMAIL_SEND_EMAIL")
        ? first || later ? "lost" : { status: 503 } : undefined;
      if (first && other) {
        const hash = await sha256(JSON.stringify(["ca_other", "a", mail.to[0], mail.text]));
        inside.feed.unsure("approval:another", hash, now);
      } else if (first === homeFirst) {
        const result = await home();
        assert.deepEqual([result.sent, result.failed?.[0]?.maybe_sent], unsure ? [[], true] : [[item], undefined]);
        if (scenario === "legacy") inside.feed.sql.exec("UPDATE feed_unsure SET text = ? WHERE item GLOB 'approval:*'", await sha256(mail.text));
      } else {
        if (homeFirst) {
          ({ draft, opened } = await say({ type: "mail.draft.save", compose: mail }));
          assert.ok(draft && opened);
        }
        if (scenario === "visible") hidden = false;
        const box = desk().outbox;
        box.recheckMs = 0;
        await say({ type: "mail.send", compose: draft ? { ...mail, draft, opened } : mail, hold: 0 });
        await box.run();
        assert.equal((await say({ type: "mail.outbox" })).items[0].state, unsure ? "unsure" : "sent");
      }
      restart(true);
      now += 500;
    }
    if (scenario.startsWith("later")) {
      now += 1000;
      mine.messages.filter((m) => m.labels.includes("SENT")).at(-1)!.at = now;
    }
    if (expired) {
      now += 991000;
      await say({ type: "mail.outbox" });
      assert.equal(inside.feed.sql.exec("SELECT id FROM mail_from_home").toArray().length, 0);
      restart(true);
    }
    hidden = false;
    composio.fault = undefined;
    const checked = await say({ type: "mail.outbox", check: mail.key });
    const result = other || expired ? undefined : await home();
    assert.deepEqual([replies(), composio.of("GMAIL_SEND_EMAIL").length, out()], [other ? [] : [mail.text], 1, later && !other ? [mail.text, mail.text] : [mail.text]]);
    assert.deepEqual([checked.items[0].state, mine.drafts.get(draft), composio.of("GMAIL_DELETE_DRAFT").length],
      homeFirst ? later && !other ? ["sent", undefined, 1] : ["unsure", opened, 0] : [pending ? "unsure" : "sent", undefined, 0],
      other ? "The same rounded copy can be Home A alone or standalone B alone. Another mailbox proves neither." : scenario);
    if (!homeFirst || pending) assert.deepEqual([result.sent, result.failed?.[0]?.maybe_sent], later ? [[item], undefined] : [[], true]);
    if (!homeFirst && (scenario === "confirmed" || scenario === "precise")) {
      const later = () => say(fromHome(item, "Later", { key: "compose-later" }));
      composio.fault = (tool) => tool === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" ? { status: 503 } : undefined;
      assert.equal((await later()).failed[0].maybe_sent, true);
      assert.deepEqual(replies(), [mail.text]);
      composio.fault = undefined;
      assert.deepEqual([(await later()).sent, replies(), out()], [[item], [mail.text, "Later"], [mail.text, "Later"]]);
    }
  });
}

for (const enabled of [false, true]) for (const seconds of [false, true]) for (const mode of ["empty", "failed", "visible", "no thread", "no detail", "kept", "both sent"]) {
  test("a standalone receipt cannot become a Home receipt: " + JSON.stringify({ enabled, seconds, mode }), async (t) => {
    const twice = mode === "both sent";
    const confirmed = twice || ["no thread", "no detail", "kept"].includes(mode), unreadable = mode === "failed";
    let now = Math.floor(Date.now() / 1000) * 1000;
    t.mock.method(Date, "now", () => now);
    const { item, say, mine, composio, restart, replies, out, open, compose, desk, inside } = await both(t, enabled);
    await open();
    let hidden = true;
    const run = mine.run.bind(mine);
    t.mock.method(mine, "run", (tool: string, args: Parameters<typeof run>[1]) => {
      const data = run(tool, args) as any;
      if (tool === "GMAIL_SEND_EMAIL") mine.get(data.id)!.thread = data.threadId = "a";
      if (confirmed && tool === "GMAIL_SEND_EMAIL") return { id: data.id, labelIds: ["SENT"] };
      if (hidden && data?.messages) data.messages = data.messages.filter((one: any) => !one.labelIds.includes("SENT"));
      if (seconds) for (const one of data?.messages ?? [data]) {
        if (one?.messageTimestamp && one.labelIds?.includes("SENT")) one.messageTimestamp = Math.floor(Date.parse(one.messageTimestamp) / 1000);
      }
      return data;
    });
    const mail = compose("Noon?", { key: "standalone-1", thread: undefined });
    const home = () => say(fromHome(item, mail.text));
    composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? twice ? "lost" : { status: 503 } : undefined;
    assert.equal((await home()).failed[0].maybe_sent, true);
    restart(true);
    now += 500;
    const { draft, opened } = await say({ type: "mail.draft.save", compose: mail });
    assert.ok(draft && opened);
    const box = desk().outbox;
    box.recheckMs = 0;
    let failedReads = 0;
    composio.fault = (tool, _account, args) => {
      if (tool === "GMAIL_SEND_EMAIL") return confirmed ? undefined : "lost";
      if (mode === "no detail" && tool === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" && mine.get(args.message_id)?.labels.includes("SENT")) return { status: 404 };
      if (unreadable && tool === "GMAIL_FETCH_EMAILS" && args.query?.startsWith("in:sent")) {
        failedReads++;
        return { status: 503 };
      }
    };
    await say({ type: "mail.send", compose: { ...mail, draft, opened }, hold: 0 });
    await box.run();
    assert.equal((await say({ type: "mail.outbox" })).items[0].state, confirmed ? "sent" : "unsure");
    if (unreadable) assert.ok(failedReads >= 2);
    if (mode !== "kept") assert.deepEqual((await say({ type: "mail.outbox.clear", key: mail.key })).items, []);
    restart(true);
    hidden = false;
    composio.fault = undefined;
    const result = await home();
    assert.deepEqual([result.sent, result.failed?.[0]?.maybe_sent, inside.feed.hidden(item)], [[], true, false]);
    const delivered = twice ? [mail.text, mail.text] : [mail.text];
    assert.deepEqual([replies(), out(), composio.of("GMAIL_SEND_EMAIL").length, mine.drafts.get(draft), composio.of("GMAIL_DELETE_DRAFT").length],
      [[mail.text], delivered, 1, confirmed ? undefined : opened, confirmed ? 1 : 0]);
    if (twice) {
      const same = await say(fromHome(item, mail.text, { key: "compose-same" }));
      assert.deepEqual([same.sent, same.failed?.[0]?.maybe_sent, replies()], [[], true, [mail.text]]);
    }
    now += 3000;
    hidden = mode === "empty" || mode === "failed";
    if (unreadable || mode === "visible") composio.fault = (tool) => {
      if (tool !== "GMAIL_REPLY_TO_THREAD") return;
      hidden = false;
      return "lost";
    };
    const fresh = await say(fromHome(item, "Later", { key: "compose-later" }));
    assert.deepEqual([fresh.sent, replies(), out()], [[item], [mail.text, "Later"], [...delivered, "Later"]]);
  });
}

for (const incomplete of ["page", "repeated ID"]) {
  test("an incomplete list of matching copies is not a dispute: " + incomplete, async (t) => {
    const { item, say, mine, composio, restart, replies, open, inside } = await both(t);
    await open();
    composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? { status: 503 } : undefined;
    assert.equal((await say(fromHome(item, NEW))).failed[0].maybe_sent, true);
    composio.fault = undefined;
    const copy = mine.add({ from: mine.address, thread: "a", to: "dana@acme.example", text: NEW, at: Date.now(), labels: ["SENT"] });
    if (incomplete === "page") mine.add({ ...copy, id: "another" });
    restart();
    const run = mine.run.bind(mine);
    t.mock.method(mine, "run", (tool: string, args: Parameters<typeof run>[1]) => {
      const data = run(tool, args) as any;
      if (tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID") {
        if (incomplete === "page") data.nextPageToken = "more";
        else data.messages.push(data.messages.find((one: any) => one.messageId === copy.id));
      }
      return data;
    });
    const fresh = await say(fromHome(item, "Later", { key: "compose-later" }));
    assert.deepEqual([fresh.sent, fresh.failed?.[0]?.maybe_sent, replies(), inside.feed.hidden(item)], [[], true, [NEW], false]);
  });
}

for (const summary of [true, false]) for (const position of [0, 2]) for (const failure of ["missing", "corrupt", "failed"]) {
  test("a fresh reply still waits for every earlier copy: " + JSON.stringify({ summary, position, failure }), async (t) => {
    const { item, say, mine, composio, restart, replies, open, inside } = await both(t);
    await open();
    composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? { status: 503 } : undefined;
    assert.equal((await say(fromHome(item, NEW))).failed[0].maybe_sent, true);
    const copies = [1, 2, 3].map(() => mine.add({ from: mine.address, thread: "a", to: "dana@acme.example", text: NEW, at: Date.now(), labels: ["SENT"] })).reverse();
    restart();
    const reads: string[] = [];
    const run = mine.run.bind(mine);
    t.mock.method(mine, "run", (tool: string, args: Parameters<typeof run>[1]) => {
      const data = run(tool, args) as any;
      if (!summary && tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID") for (const row of data.messages) if (row.messageId === copies[position].id) delete row.messageText;
      if (tool === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" && args.message_id === copies[position].id) {
        if (failure === "missing") delete data.messageId;
        if (failure === "corrupt") data.payload.parts[0].parts[0].body.data = "!";
      }
      return data;
    });
    composio.fault = (tool, _account, args) => {
      if (tool !== "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" || !copies.some((copy) => copy.id === args.message_id)) return;
      reads.push(args.message_id);
      if (failure === "failed" && args.message_id === copies[position].id) return { status: 503 };
    };
    const fresh = await say(fromHome(item, "Later", { key: "compose-later" }));
    assert.deepEqual([fresh.sent, fresh.failed?.[0]?.maybe_sent, replies(), inside.feed.hidden(item), composio.of("GMAIL_DELETE_DRAFT").length], [[], true, [NEW], false, 0]);
    assert.deepEqual(reads.slice(0, position + 1), copies.slice(0, position + 1).map((copy) => copy.id));
  });
}

test("a Home receipt cannot settle an independent standalone send after Home history expires", async (t) => {
  const { say, item, compose, mine, inside, composio, restart, said, out } = await both(t);
  const mail = compose("Noon?", { key: "standalone-1", thread: undefined });
  const { draft, opened } = await say({ type: "mail.draft.save", compose: mail });
  assert.ok(draft && opened);
  composio.fault = (tool) => tool === "GMAIL_SEND_EMAIL" ? { status: 503 } : undefined;
  await say({ type: "mail.send", compose: { ...mail, draft, opened }, hold: 0 });
  await until(() => said("mail.outbox").some((one) => one.items.some((out: any) => out.state === "unsure")));
  composio.fault = undefined;
  assert.deepEqual((await say(fromHome(item, mail.text))).sent, [item]);
  const sql = inside.feed.sql;
  sql.exec("UPDATE mail_from_home SET at = at - 991000");
  await say({ type: "mail.outbox" });
  assert.equal(sql.exec("SELECT id FROM mail_from_home").toArray().length, 0);
  restart();
  const check = await say({ type: "mail.outbox", check: mail.key });
  assert.deepEqual([check.items[0].state, mine.drafts.get(draft), composio.of("GMAIL_DELETE_DRAFT").length, out()], ["unsure", opened, 0, ["Noon?"]]);
});

test("opposite words never confirm an uncertain Home approval", async (t) => {
  const { say, item, mine, composio, restart, replies } = await both(t);
  composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? { status: 503 } : undefined;
  const press = () => say(fromHome(item, "Approve"));
  assert.equal((await press()).failed[0].maybe_sent, true);
  composio.fault = undefined;
  mine.add({ from: mine.address, thread: "a", to: "dana@acme.example", text: "Do not approve", at: Date.now(), labels: ["SENT"] });
  restart();
  const again = await press();
  assert.deepEqual([again.sent, again.failed?.[0]?.maybe_sent, replies()], [[], true, ["Approve"]]);
});

for (const mail of [false, true]) for (const seconds of [false, true]) for (const first of ["A", "B"]) {
  for (const scenario of ["both unsure", "A confirmed", "later B"]) {
    test("one Home copy belongs to one approval: " + JSON.stringify({ mail, seconds, first, scenario }), async (t) => {
      let now = Math.floor(Date.now() / 1000) * 1000;
      t.mock.method(Date, "now", () => now);
      const { item, say, mine, composio, restart, replies, out, open, inside } = await both(t, mail);
      await open();
      const run = mine.run.bind(mine);
      let hidden = true;
      t.mock.method(mine, "run", (tool: string, args: Parameters<typeof run>[1]) => {
        const data = run(tool, args) as any;
        if (tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" && hidden) data.messages = data.messages.filter((one: any) => !one.labelIds.includes("SENT"));
        if (seconds) for (const one of data?.messages ?? [data]) {
          if (one?.labelIds?.includes("SENT")) one.messageTimestamp = Math.floor(Date.parse(one.messageTimestamp) / 1000);
        }
        return data;
      });
      const press = (key: string) => say(fromHome(item, NEW, { key: "compose-" + key }));
      const fail = () => { composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? { status: 503 } : undefined; };
      const bothUnsure = scenario === "both unsure", later = scenario === "later B";
      if (bothUnsure) fail();
      const a = await press("A");
      assert.deepEqual([a.sent, a.failed?.[0]?.maybe_sent], bothUnsure ? [[], true] : [[item], undefined]);
      now += 500;
      if (bothUnsure || later) composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? "lost" : undefined;
      else fail();
      assert.equal((await press("B")).failed[0].maybe_sent, true);
      assert.deepEqual([replies(), out()], [[NEW, NEW], later ? [NEW, NEW] : [NEW]]);
      assert.equal(inside.feed.sql.exec("SELECT name FROM sqlite_master WHERE name = 'mail_outbox'").toArray().length, Number(mail));
      if (later) {
        now += 1500;
        mine.messages.filter((one) => one.labels.includes("SENT")).at(-1)!.at = now;
      }
      restart();
      hidden = false;
      composio.fault = undefined;
      for (const key of [first, first === "A" ? "B" : "A", ...(bothUnsure ? ["fresh"] : [])]) {
        const answer = await press(key);
        if (bothUnsure || key === "B") assert.deepEqual([answer.sent, answer.failed?.[0]?.maybe_sent], later ? [[item], undefined] : [[], true]);
        else if (!later) assert.deepEqual([answer.sent, answer.failed?.[0]?.maybe_sent], [[], true],
          "The confirmed key was deleted. A and an unrelated C now look identical while B is pending.");
        assert.deepEqual([replies(), composio.of("GMAIL_DELETE_DRAFT").length], [[NEW, NEW], 0]);
      }
    });
  }
}

for (const enabled of [false, true]) for (const mode of ["newline", "spaces", "two checks", "dismiss first", "dismiss last", "separate write"]) {
  test("Mail observations of one Home attempt: " + JSON.stringify({ enabled, mode }), async (t) => {
    const now = Date.now();
    if (mode === "separate write") t.mock.method(Date, "now", () => now);
    const { item, say, mine, composio, restart, replies, out, open, compose, desk } = await both(t, enabled);
    await open();
    const text = mode === "newline" ? NEW + "\n" : mode === "spaces" ? " \t" + NEW + "\r\n " : NEW;
    const thread = mine.thread.bind(mine);
    const hidden = t.mock.method(mine, "thread", (id: string) => thread(id).filter((one) => !one.labels.includes("SENT")));
    composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? "lost" : undefined;
    const home = () => say(fromHome(item, text));
    assert.equal((await home()).failed[0].maybe_sent, true);
    restart(true);
    composio.fault = undefined;
    const submit = async (key: string) => {
      const box = desk().outbox;
      box.recheckMs = 0;
      await say({ type: "mail.send", compose: compose(text, { key, shown: ["a1"] }), hold: 0 });
      await box.run();
    };
    const first = "compose-1", last = "compose-2";
    const state = async (key: string, check = false) => (await say({ type: "mail.outbox", ...(check && { check: key }) })).items.find((one: any) => one.key === key)?.state;
    const immediate = mode === "spaces";
    if (immediate) hidden.mock.restore();
    await submit(first);
    assert.deepEqual([await state(first), replies(), out()], [immediate ? "sent" : "unsure", [NEW], [NEW]]);
    const keys = [first];
    if (mode.startsWith("dismiss") || mode === "two checks") {
      restart(true);
      await submit(last);
      assert.deepEqual([await state(last), replies()], ["unsure", [NEW]]);
      keys.push(last);
      if (mode.startsWith("dismiss")) await say({ type: "mail.outbox.clear", key: keys.splice(mode === "dismiss first" ? 0 : 1, 1)[0] });
    }
    const competing = mode === "separate write";
    if (competing) {
      composio.fault = (tool) => tool === "GMAIL_SEND_EMAIL" ? { status: 503 } : undefined;
      const box = desk().outbox;
      box.recheckMs = 0;
      await say({ type: "mail.send", compose: compose(NEW, { thread: undefined, key: last }), hold: 0 });
      await box.run();
      assert.equal(await state(last), "unsure");
      await say({ type: "mail.outbox.clear", key: last });
    }
    if (!immediate) hidden.mock.restore();
    for (const key of keys) {
      restart(true);
      assert.equal(await state(key, true), competing ? "unsure" : "sent");
    }
    restart(true);
    const replay = await home();
    assert.deepEqual([replay.sent, replay.failed?.[0]?.maybe_sent], competing ? [[], true] : [[item], undefined]);
    assert.deepEqual([replies(), out(), composio.of("GMAIL_SEND_EMAIL").length, composio.of("GMAIL_DELETE_DRAFT").length], [[NEW], [NEW], Number(competing), 0]);
  });
}

for (const enabled of [false, true]) for (const mode of ["quote", "multipart", "no summary", "changed words", "other recipient", "attachment"]) {
  test("a quoted Sent copy is possible, not proof: " + JSON.stringify({ enabled, mode }), async (t) => {
    const { item, say, mine, composio, restart, replies, open } = await both(t, enabled);
    await open();
    const thread = mine.thread.bind(mine);
    const hidden = t.mock.method(mine, "thread", (id: string) => thread(id).filter((one) => !one.labels.includes("SENT")));
    composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? "lost" : undefined;
    assert.equal((await say(fromHome(item, NEW))).failed[0].maybe_sent, true);
    hidden.mock.restore();
    const copy = mine.messages.find((one) => one.labels.includes("SENT"))!;
    const quoted = (mode === "changed words" ? "Other" : NEW) + "\n\nOn Dec 27, Dana wrote:\n> Can you confirm the 60 day exit?";
    copy.bytes = new TextEncoder().encode(quoted);
    if (mode === "multipart") copy.html = "<p>" + NEW + "</p><blockquote>Can you confirm?</blockquote>";
    if (mode === "other recipient") copy.to = "sam@acme.example";
    if (mode === "attachment") copy.files = [{ id: "file", name: "extra.pdf", mime: "application/pdf", size: 10 }];
    const run = mine.run.bind(mine);
    t.mock.method(mine, "run", (tool: string, args: Parameters<typeof run>[1]) => {
      const data = run(tool, args) as any;
      if (mode === "no summary" && tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID") for (const row of data.messages) if (row.messageId === copy.id) delete row.messageText;
      return data;
    });
    restart(enabled);
    composio.fault = undefined;
    const possible = ["quote", "multipart", "no summary"].includes(mode);
    const next = await say(fromHome(item, possible ? NEW : "Later", { key: "compose-2" }));
    assert.deepEqual([next.sent, next.failed?.[0]?.maybe_sent, replies(), composio.of("GMAIL_DELETE_DRAFT").length],
      possible ? [[], true, [NEW], 0] : [[item], undefined, [NEW, "Later"], 0]);
  });
}

for (const enabled of [false, true]) for (const delayed of [false, true]) {
  test("Mail checks Home's approval across activation and restart: " + JSON.stringify({ enabled, delayed }), async (t) => {
    const { item, say, mine, composio, restart, replies, out, open, compose, desk } = await both(t, enabled);
    await open();
    const thread = mine.thread.bind(mine);
    const hidden = t.mock.method(mine, "thread", (id: string) => thread(id).filter((one) => !one.labels.includes("SENT")));
    composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? "lost" : undefined;
    const home = () => say(fromHome(item, NEW));
    assert.equal((await home()).failed[0].maybe_sent, true);
    restart(true);
    composio.fault = undefined;
    if (!delayed) hidden.mock.restore();
    const mail = compose(NEW, { shown: ["a1"] });
    const box = desk().outbox;
    box.recheckMs = 0;
    await say({ type: "mail.send", compose: mail, hold: 0 });
    await box.run();
    assert.deepEqual([(await say({ type: "mail.outbox" })).items[0].state, replies(), out()], [delayed ? "unsure" : "sent", [NEW], [NEW]]);
    if (delayed) {
      restart(true);
      const check = () => say({ type: "mail.outbox", check: mail.key });
      assert.deepEqual([(await check()).items[0].state, replies()], ["unsure", [NEW]]);
      hidden.mock.restore();
      assert.equal((await check()).items[0].state, "sent");
    }
    restart(true);
    const replay = await home();
    assert.deepEqual([replay.sent, replay.failed?.[0]?.maybe_sent, replies(), out(), composio.of("GMAIL_DELETE_DRAFT").length], [[item], undefined, [NEW], [NEW], 0]);
  });
}

for (const enabled of [false, true]) for (const mode of ["immediate", "checked", "both checked", "second alias", "unverified", "competing"]) {
  test("two questions after Mail observes Home without a Home replay: " + JSON.stringify({ enabled, mode }), async (t) => {
    let now = Math.floor(Date.now() / 1000) * 1000 + 100;
    t.mock.method(Date, "now", () => now);
    const { item, say, mine, composio, restart, replies, out, open, compose, desk } = await both(t, enabled);
    await open();
    let hide = true, second = false;
    const run = mine.run.bind(mine);
    t.mock.method(mine, "run", (tool: string, args: Parameters<typeof run>[1]) => {
      const data = run(tool, args) as any;
      if (tool === "GMAIL_REPLY_TO_THREAD" && second) mine.get(data.id)!.at = now + 1000;
      if (tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" && hide) data.messages = data.messages.filter((one: any) => !one.labelIds.includes("SENT") || (second && Date.parse(one.messageTimestamp) < now));
      return data;
    });
    const first = "compose-1", last = "compose-2";
    const lost = () => { composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? "lost" : undefined; };
    lost();
    assert.equal((await say(fromHome(item, "Yes"))).failed[0].maybe_sent, true);
    if (mode === "competing") {
      composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? { status: 503 } : undefined;
      assert.equal((await say(fromHome(item, "Yes", { key: "compose-rival" }))).failed[0].maybe_sent, true);
    }
    restart(true);
    const submit = async (key: string, shown: string[]) => {
      const box = desk().outbox;
      box.recheckMs = 0;
      await say({ type: "mail.send", compose: compose("Yes", { key, shown }), hold: 0 });
      await box.run();
    };
    const states = async (check?: string) => {
      const { items } = await say({ type: "mail.outbox", check });
      return [first, last].map((key) => items.find((one: any) => one.key === key)?.state);
    };
    hide = mode !== "immediate";
    await submit(first, ["a1"]);
    if (hide) assert.deepEqual(await states(), ["unsure", undefined]);
    const alias = "compose-third";
    const status = async (check?: string) => (await say({ type: "mail.outbox", check })).items.find((one: any) => one.key === alias)?.state;
    if (mode === "second alias") {
      restart(true);
      now += 20;
      await submit(alias, ["a1"]);
      assert.equal(await status(), "unsure");
    }
    restart(true);
    hide = mode === "unverified";
    const held = hide || mode === "competing";
    const one = held ? "unsure" : "sent";
    assert.deepEqual([await states(first), replies().length, out()], [[one, undefined], mode === "competing" ? 2 : 1, ["Yes"]]);
    restart(true);
    now += 300_000;
    mine.add({ id: "a2", thread: "a", from: "Dana <dana@acme.example>", text: "And tomorrow?", at: now - 1000 });
    second = true;
    hide = mode === "both checked" || mode === "second alias";
    lost();
    await submit(last, ["a1", "a2"]);
    const before = await states();
    restart(true);
    hide = false;
    composio.fault = undefined;
    const after = await states(last);
    restart(true);
    const expected = [one, held ? "unsure" : "sent"];
    assert.deepEqual([before, after, await states(), replies().length, out(), composio.of("GMAIL_DELETE_DRAFT").length],
      [[one, mode === "both checked" || mode === "second alias" ? "unsure" : expected[1]], expected, expected, mode === "competing" ? 3 : 2, ["Yes", "Yes"], 0]);
    if (mode === "second alias") {
      const original = mine.messages.find((one) => one.labels.includes("SENT"))!;
      original.labels = [];
      assert.equal(await status(alias), "unsure");
      original.labels = ["SENT"];
      restart(true);
      assert.equal(await status(alias), "sent");
      restart(true);
      assert.deepEqual([await states(), await status(), replies().length, out(), composio.of("GMAIL_DELETE_DRAFT").length],
        [expected, "sent", 2, ["Yes", "Yes"], 0]);
    }
  });
}

for (const enabled of [false, true]) for (const mode of ["confirmed", "disputed", "unreadable", "two later", "new incoming", "multiline", "quote", "multipart quote", "only possible", "corrupt", "missing", "no detail", "equal", "later", "competing", "lost quote"]) {
  test("three reviewed questions with the same answer: " + JSON.stringify({ enabled, mode }), async (t) => {
    let now = Math.floor(Date.now() / 1000) * 1000 + 100;
    t.mock.method(Date, "now", () => now);
    const { item, say, mine, composio, restart, replies, out, open, compose, desk } = await both(t, enabled);
    await open();
    const disputed = mode === "disputed";
    const home = () => say(fromHome(item, "Yes"));
    if (disputed) composio.fault = unclear("lost");
    const first = await home();
    assert.deepEqual(first.sent, disputed ? [] : [item]);
    const original = mine.messages.find((one) => one.labels.includes("SENT"))!;
    restart(true);
    const ask = (id: string) => {
      now += 120_000;
      mine.add({ id, thread: "a", from: "Dana <dana@acme.example>", text: "What about " + id + "?", at: now - 1000 });
      return mine.thread("a").map((one) => one.id);
    };
    const submit = async (key: string, shown: string[], answer = "Yes") => {
      const box = desk().outbox;
      box.recheckMs = 0;
      await say({ type: "mail.send", compose: compose(answer, { key, shown }), hold: 0 });
      await box.run();
    };
    const state = async (key: string, check?: string) => (await say({ type: "mail.outbox", check })).items.find((one: any) => one.key === key)?.state;
    const second = "compose-2", third = "compose-3";
    composio.fault = (tool) => disputed && tool === "GMAIL_REPLY_TO_THREAD" ? "lost" : undefined;
    const answer = mode === "multiline" ? "Yes\nBut only until noon" : "Yes";
    await submit(second, ask("a2"), answer);
    const prior = disputed ? "unsure" : "sent";
    assert.deepEqual([await state(second), replies().length, out()], [prior, 2, ["Yes", answer]]);
    restart(true);
    const shown = ask("a3");
    const middle = mine.messages.filter((one) => one.labels.includes("SENT"))[1];
    const quoted = new TextEncoder().encode("Yes\n\nOn Dec 27, Dana wrote:\n> Still sure?");
    if (["quote", "multipart quote", "only possible", "equal", "later", "competing"].includes(mode)) middle.bytes = quoted;
    if (mode === "multipart quote") middle.html = "<p>Yes</p><blockquote>Still sure?</blockquote>";
    if (mode === "only possible") original.labels = [];
    if (mode === "corrupt") middle.bytes = Uint8Array.of(255);
    if (mode === "missing") middle.text = undefined;
    if (mode === "equal") middle.at = now - 1000;
    if (mode === "later" || mode === "competing") middle.at = now - 500;
    if (mode === "competing") mine.add({ ...original, id: "later", at: now - 400 });
    if (mode === "two later") for (const id of ["x", "y"]) mine.add({ ...original, id, at: now - 500 });
    composio.fault = (tool, _account, args) => {
      if (mode === "lost quote") {
        if (tool === "GMAIL_REPLY_TO_THREAD") return "lost";
        const last = mine.messages.filter((one) => one.labels.includes("SENT"))[2];
        if (last) { last.bytes = quoted; last.at = now + 1000; }
      }
      if (mode === "no detail" && tool === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" && args.message_id === middle.id) return { status: 503 };
      if (tool !== "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" || args.message_id !== original.id) return;
      if (mode === "unreadable") return { status: 503 };
      if (mode === "new incoming" && !mine.get("a4")) mine.add({ id: "a4", thread: "a", from: "dana@acme.example", text: "Wait", at: now + 1 });
    };
    const allowed = mode === "confirmed" || disputed || ["multiline", "quote", "multipart quote"].includes(mode);
    const expected = allowed ? "sent" : mode === "new incoming" ? "failed" : "unsure";
    const writes = allowed || mode === "lost quote" ? 3 : 2;
    const copies = mode === "two later" ? 4 : mode === "competing" ? 3 : mode === "only possible" ? 1 : writes;
    await submit(third, shown);
    const before = await state(third);
    restart(true);
    const after = await state(third, third);
    await submit(third, shown);
    restart(true);
    if (disputed) assert.equal((await home()).failed[0].maybe_sent, true);
    assert.deepEqual([before, after, await state(third), await state(second, second), replies().length, out().length, composio.of("GMAIL_DELETE_DRAFT").length],
      [expected, expected, expected, prior, writes, copies, 0]);
  });
}

for (const enabled of [false, true]) for (const delayed of [false, true]) {
  for (const mode of ["overlap", "equal", "competing", "precise earlier", "second earlier", "same attempt", "precise same",
    "five ms rounded question", "rounded question", "both rounded", "all equal", "saved rounded question", "saved both rounded", "saved all equal", "saved overlap",
    "same rounded question", "same both rounded", "same all equal", "later rounded question", "later both rounded", "missing question"]) {
    test("ordering a Home copy and a reviewed question: " + JSON.stringify({ enabled, delayed, mode }), async (t) => {
      const start = Math.floor(Date.now() / 1000) * 1000;
      const same = mode.startsWith("same") || mode === "precise same";
      const rounded = mode.endsWith("rounded question") || mode.endsWith("both rounded");
      const tied = mode.endsWith("all equal");
      const fiveMs = mode === "five ms rounded question";
      let now = start + (!fiveMs && (same || rounded || tied) ? 25 : 0);
      t.mock.method(Date, "now", () => now);
      const { item, say, mine, composio, restart, replies, out, open, compose, desk } = await both(t, enabled);
      if (fiveMs) mine.get("a1")!.at = start;
      if (same) mine.get("a1")!.at = start + (tied ? 25 : 10);
      if (rounded || tied) mine.add({ id: "a0", thread: "a", from: "dana@acme.example", text: "Earlier", at: start - 2 * HOUR });
      await open();
      const run = mine.run.bind(mine);
      let hidden = true;
      t.mock.method(mine, "run", (tool: string, args: Parameters<typeof run>[1]) => {
        const data = run(tool, args) as any;
        if (tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" && hidden) data.messages = data.messages.filter((one: any) => !one.labelIds.includes("SENT"));
        if (tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" && mode === "missing question") data.messages = data.messages.filter((one: any) => one.messageId !== "a2");
        for (const one of data?.messages ?? [data]) {
          const coarse = one?.labelIds?.includes("SENT") ? !mode.startsWith("precise") && mode !== "equal" && !tied && !mode.endsWith("rounded question") : rounded;
          if (one?.messageTimestamp && coarse && one.messageId !== "later") one.messageTimestamp = Math.floor(Date.parse(one.messageTimestamp) / 1000);
        }
        return data;
      });
      composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? "lost" : undefined;
      assert.equal((await say(fromHome(item, NEW))).failed[0].maybe_sent, true);
      const original = mine.messages.find((one) => one.labels.includes("SENT"))!;
      if (fiveMs) original.at = start + 5;
      if (mode === "equal") original.at = start + 19;
      const offset = mode === "second earlier" || mode.startsWith("later") ? 1000 : tied ? 25 : rounded && !fiveMs ? 500 : 19;
      if (!same) mine.add({ id: "a2", thread: "a", from: "dana@acme.example", text: "And now?", at: start + offset });
      if (mode === "competing") mine.add({ ...original, id: "later", at: start + 2000 });
      now += fiveMs ? 300_000 : 180_000;
      restart(true);
      hidden = delayed;
      composio.fault = undefined;
      const shown = [...(rounded || tied ? ["a0"] : []), "a1", ...(same ? [] : ["a2"])];
      const next = compose(NEW, { key: "compose-2", shown });
      const saved = mode.startsWith("saved") && await say({ type: "mail.draft.save", compose: next });
      const mail = saved ? { ...next, draft: saved.draft, base: saved.version } : next;
      if (saved) assert.ok(saved.draft && saved.version);
      const press = async () => {
        const box = desk().outbox;
        box.recheckMs = 0;
        await say({ type: "mail.send", compose: mail, hold: 0 });
        await box.run();
      };
      const status = async (check?: string) => {
        const row = (await say({ type: "mail.outbox", check })).items.find((one: any) => one.key === mail.key);
        return [row.state, row.compose];
      };
      await press();
      const before = await status();
      restart(true);
      hidden = false;
      const checked = await status(mail.key);
      restart(true);
      await press();
      const fresh = !delayed && (mode === "precise earlier" || mode === "second earlier" || mode.startsWith("later"));
      const held = ["unsure", saved ? { ...mail, opened: saved.opened } : mail], expected = same || fresh ? ["sent", undefined] : held;
      if (saved) {
        const kept = desk().replies.find(await sha256("ca_work"), "a");
        assert.deepEqual([kept?.composer, kept?.draft, kept?.version, kept?.text, mine.get(mine.drafts.get(saved.draft) ?? "")?.text],
          [mail.key, saved.draft, saved.version, NEW, NEW]);
      }
      assert.deepEqual([before, checked, await status(), replies().length, out().length, composio.of("GMAIL_DELETE_DRAFT").length],
        [delayed ? held : expected, expected, expected, fresh ? 2 : 1, fresh || mode === "competing" ? 2 : 1, 0]);
    });
  }
}

for (const enabled of [false, true]) for (const delayed of [false, true]) {
  for (const mode of ["tie", "later", "rounded", "rounded Sent", "rounded incoming", "earlier", "precise earlier", "no question"]) {
    test("matching a Mail write across an unseen question: " + JSON.stringify({ enabled, delayed, mode }), async (t) => {
      const start = Math.floor(Date.now() / 1000) * 1000;
      let now = start - 1000;
      t.mock.method(Date, "now", () => now);
      const { say, mine, composio, restart, replies, out, compose, desk } = await both(t, enabled);
      if (!enabled) restart(true);
      const next = compose(NEW, { shown: ["a1"] });
      const saved = await say({ type: "mail.draft.save", compose: next });
      assert.ok(saved.draft && saved.version);
      const mail = { ...next, draft: saved.draft, base: saved.version };
      const delivered = mode === "earlier" || mode === "precise earlier" || mode === "no question";
      const close = mode === "rounded Sent" || mode === "rounded incoming" || mode === "precise earlier";
      let attempted = false, hidden = delayed;
      composio.fault = (tool) => {
        if (tool !== "GMAIL_REPLY_TO_THREAD") return;
        attempted = true;
        return delivered ? "lost" : { status: 503 };
      };
      const run = mine.run.bind(mine);
      t.mock.method(mine, "run", (tool: string, args: Parameters<typeof run>[1]) => {
        if (attempted && tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" && now < start) {
          now = start + 2000;
          if (mode !== "no question") mine.add({ id: "a2", thread: "a", from: "dana@acme.example", text: "Another?", at: start + (close ? 19 : 0) });
          if (mode === "precise earlier") mine.messages.find((one) => one.labels.includes("SENT"))!.at = start + 5;
          if (!delivered) mine.add({ id: "other", thread: "a", from: mine.address, to: next.to[0], text: NEW, labels: ["SENT"], at: start + (mode === "later" ? 100 : close ? 5 : 0) });
        }
        const data = run(tool, args) as any;
        if (tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" && hidden) data.messages = data.messages.filter((one: any) => !one.labelIds.includes("SENT"));
        if (mode.startsWith("rounded")) for (const one of data?.messages ?? [data]) {
          if (!one?.messageTimestamp) continue;
          if (mode === "rounded" || mode === (one.labelIds.includes("SENT") ? "rounded Sent" : "rounded incoming")) one.messageTimestamp = Math.floor(Date.parse(one.messageTimestamp) / 1000);
        }
        return data;
      });
      const press = async () => {
        const box = desk().outbox;
        box.recheckMs = 0;
        await say({ type: "mail.send", compose: mail, hold: 0 });
        await box.run();
      };
      const status = async (check?: string) => {
        const row = (await say({ type: "mail.outbox", check })).items.find((one: any) => one.key === mail.key);
        return [row.state, row.compose];
      };
      await press();
      const before = await status();
      hidden = false;
      restart(true);
      const after = await status(mail.key);
      restart(true);
      await press();
      const held = ["unsure", { ...mail, opened: saved.opened }], expected = delivered ? ["sent", undefined] : held;
      const kept = desk().replies.find(await sha256("ca_work"), "a");
      assert.deepEqual([before, after, await status(), replies(), out(), composio.of("GMAIL_DELETE_DRAFT").length,
        kept?.version, mine.get(mine.drafts.get(saved.draft) ?? "")?.text],
        [delayed ? held : expected, expected, expected, [NEW], [NEW], Number(delivered),
          delivered ? undefined : saved.version, delivered ? undefined : NEW]);
    });
  }
}

for (const mode of ["competing", "new question", "same second", "other mailbox", "missing proof"]) {
  test("the first Mail approval still needs the right Home evidence: " + mode, async (t) => {
    const newer = mode === "new question" || mode === "same second";
    let now = Math.floor(Date.now() / 1000) * 1000 + (mode === "same second" ? 0 : 100);
    t.mock.method(Date, "now", () => now);
    const { item, say, mine, composio, restart, replies, out, open, compose, desk, inside } = await both(t, false);
    await open();
    const thread = mine.thread.bind(mine);
    const hidden = t.mock.method(mine, "thread", (id: string) => thread(id).filter((one) => !one.labels.includes("SENT")));
    if (mode === "other mailbox") {
      const hash = await sha256(JSON.stringify(["ca_other", "a", "dana@acme.example", NEW]));
      inside.feed.unsure("approval:another", hash, now);
    } else {
      composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? "lost" : undefined;
      assert.equal((await say(fromHome(item, NEW))).failed[0].maybe_sent, true);
      if (mode === "competing") {
        composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? { status: 503 } : undefined;
        assert.equal((await say(fromHome(item, NEW, { key: "compose-2" }))).failed[0].maybe_sent, true);
      }
    }
    now += mode === "same second" ? 20 : 2000;
    if (newer) mine.add({ id: "a2", thread: "a", from: "dana@acme.example", text: "And now?", at: now - 1 });
    restart(true);
    if (mode !== "missing proof") hidden.mock.restore();
    composio.fault = undefined;
    const mail = compose(NEW, { shown: newer ? ["a1", "a2"] : ["a1"] });
    const box = desk().outbox;
    box.recheckMs = 0;
    await say({ type: "mail.send", compose: mail, hold: 0 });
    await box.run();
    restart(true);
    if (mode === "missing proof") {
      hidden.mock.restore();
      composio.fault = (tool) => tool === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" ? { status: 503 } : undefined;
    }
    const checked = await say({ type: "mail.outbox", check: mail.key });
    const held = mode === "competing" || mode === "missing proof";
    assert.deepEqual([checked.items[0].state, replies(), out(), composio.of("GMAIL_DELETE_DRAFT").length],
      [held ? "unsure" : "sent", mode === "competing" || newer ? [NEW, NEW] : [NEW], newer ? [NEW, NEW] : [NEW], 0]);
  });
}

for (const samePerson of [false, true]) for (const sameWords of [false, true]) {
  test("multipart Sent evidence cannot prove a Home reply: " + JSON.stringify({ samePerson, sameWords }), async (t) => {
    const { item, say, mine, composio, restart, replies, open } = await both(t);
    await open();
    composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? { status: 503 } : undefined;
    assert.equal((await say(fromHome(item, NEW))).failed[0].maybe_sent, true);
    const text = sameWords ? NEW : "Other";
    const copy = mine.add({ from: mine.address, thread: "a", to: samePerson ? "dana@acme.example" : "sam@acme.example", text, html: `<p>${text}</p>`, at: Date.now(), labels: ["SENT"] });
    const run = mine.run.bind(mine);
    t.mock.method(mine, "run", (tool: string, args: Parameters<typeof run>[1]) => {
      const data = run(tool, args) as any;
      if (tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID") for (const row of data.messages) if (row.messageId === copy.id) delete row.messageText;
      return data;
    });
    restart();
    composio.fault = undefined;
    const replay = await say(fromHome(item, NEW));
    assert.deepEqual([replay.sent, replay.failed[0].maybe_sent, replies()], [[], true, [NEW]]);
    const fresh = await say(fromHome(item, "Later", { key: "compose-later" }));
    const held = samePerson && sameWords;
    assert.deepEqual([fresh.sent, fresh.failed?.[0]?.maybe_sent, replies()], held ? [[], true, [NEW]] : [[item], undefined, [NEW, "Later"]]);
  });
}

for (const enabled of [false, true]) for (const question of [false, true]) test("Home Mail change: " + JSON.stringify({ enabled, question }), async (t) => {
  const { item, say, composio, restart, replies, out, open, asksAgain } = await both(t, !enabled);
  await open();
  const send = fromHome(item, NEW);
  composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? { status: 503 } : undefined;
  assert.equal((await say(send)).failed[0].maybe_sent, true);
  composio.fault = undefined;
  restart(enabled);
  const reply = await say(question ? fromHome((await asksAgain(Date.now())).id, NEW) : send);
  if (question) assert.equal(reply.sent.length, 1);
  else assert.equal(reply.failed[0].maybe_sent, true);
  assert.deepEqual([replies(), out()], question ? [[NEW, NEW], [NEW]] : [[NEW], []]);
});

for (const mode of ["on", "off", "enable", "disable", "legacy"]) for (const first of ["A", "B"]) {
  for (const scenario of ["both unsure", "A confirmed", "later B", "different"]) {
    test("Home evidence after restart: " + JSON.stringify({ mode, first, scenario }), async (t) => {
      let now = Math.floor(Date.now() / 1000) * 1000;
      t.mock.method(Date, "now", () => now);
      const start = mode === "on" || mode === "disable", end = mode !== "disable" && mode !== "off";
      const { item, say, mine, composio, restart, replies, out, open, inside } = await both(t, start);
      await open();
      const run = mine.run.bind(mine);
      let hidden = true;
      t.mock.method(mine, "run", (tool: string, args: Parameters<typeof run>[1]) => {
        const data = run(tool, args) as any;
        if (tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" && hidden) data.messages = data.messages.filter((one: any) => !one.labelIds.includes("SENT"));
        for (const one of data?.messages ?? [data]) {
          if (one?.labelIds?.includes("SENT")) one.messageTimestamp = Math.floor(Date.parse(one.messageTimestamp) / 1000);
        }
        return data;
      });
      const unsure = scenario === "both unsure", later = scenario === "later B", different = scenario === "different";
      const a = "Yes\nThanks", b = different ? "Yes Thanks" : mode === "on" || mode === "off" || mode === "legacy" ? "Yes\r\nThanks" : a;
      const press = (key: string) => say(fromHome(item, key === "A" ? a : b, { key: "compose-" + key }));
      const fail = () => { composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? { status: 503 } : undefined; };
      if (unsure) fail();
      const sent = await press("A");
      assert.deepEqual([sent.sent, sent.failed?.[0]?.maybe_sent], unsure ? [[], true] : [[item], undefined]);
      if (mode === "legacy") inside.feed.sql.exec("UPDATE feed_unsure SET text = ? WHERE item GLOB 'approval:*'", await sha256(a));
      restart(end);
      now += 500;
      if (unsure || later || different) composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? "lost" : undefined;
      else fail();
      assert.equal((await press("B")).failed[0].maybe_sent, true);
      assert.deepEqual([replies(), out()], [[a, b], unsure ? [b] : later || different ? [a, b] : [a]]);
      if (later) {
        now += 1500;
        mine.messages.filter((one) => one.labels.includes("SENT")).at(-1)!.at = now;
      }
      restart(end);
      composio.fault = undefined;
      hidden = false;
      for (const key of [first, first === "A" ? "B" : "A"]) {
        const answer = await press(key);
        if (unsure || key === "B") assert.deepEqual([answer.sent, answer.failed?.[0]?.maybe_sent], later || different ? [[item], undefined] : [[], true]);
        assert.deepEqual([replies(), composio.of("GMAIL_DELETE_DRAFT").length], [[a, b], 0]);
      }
    });
  }
}

for (const reveal of ["first", "second", "fresh"]) test("an unresolved Home reply cannot claim another approval's copy: " + reveal, async (t) => {
  const { item, say, mine, composio, restart, replies, out } = await both(t);
  const thread = mine.thread.bind(mine);
  const hidden = t.mock.method(mine, "thread", (id: string) => thread(id).filter((one) => !one.labels.includes("SENT")));
  const press = (key: string) => say(fromHome(item, NEW, { key }));
  composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? { status: 503 } : undefined;
  assert.equal((await press("compose-1")).failed[0].maybe_sent, true);
  composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? "lost" : undefined;
  assert.equal((await press("compose-2")).failed[0].maybe_sent, true);
  restart();
  composio.fault = undefined;
  hidden.mock.restore();
  for (const key of [reveal === "first" ? "compose-1" : reveal === "second" ? "compose-2" : "compose-3", "compose-1", "compose-2"]) {
    const checked = await press(key);
    assert.deepEqual([checked.sent, checked.failed?.[0]?.maybe_sent, replies(), out()], [[], true, [NEW, NEW], [NEW]]);
  }
});

for (const whole of [true, false]) for (const cc of [true, false]) test("Home checks the full Sent recipients (whole: " + whole + ", Cc: " + cc + ")", async (t) => {
  const { item, say, mine, composio, restart, replies } = await both(t);
  const press = () => say(fromHome(item, NEW));
  composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? { status: 503 } : undefined;
  assert.equal((await press()).failed[0].maybe_sent, true);
  composio.fault = undefined;
  mine.whole = whole;
  const copy = mine.add({ from: mine.address, thread: "a", to: "dana@acme.example", ...(cc && { cc: "sam@acme.example" }), text: NEW, at: Date.now(), labels: ["SENT"] });
  restart();
  const checked = await press();
  assert.deepEqual([checked.sent, checked.failed?.[0]?.maybe_sent, replies()], [cc ? [] : [item], cc ? true : undefined, [NEW]]);
  const full = composio.of("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID").filter(({ args }) => args.message_id === copy.id && args.format === "full");
  assert.equal(full.length, whole && cc ? 0 : 1);
});

test("a refused second approval doesn't erase the first while Gmail's Sent copy is delayed", async (t) => {
  const { item, say, mine, composio, restart, replies, out } = await both(t);
  const thread = mine.thread.bind(mine);
  const hidden = t.mock.method(mine, "thread", (id: string) => thread(id).filter((one) => !one.labels.includes("SENT")));
  composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? "lost" : undefined;
  assert.equal((await say(fromHome(item, NEW))).failed[0].maybe_sent, true);
  composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? { status: 400 } : undefined;
  assert.equal((await say(fromHome(item, NEW, { key: "compose-2" }))).type, "error");
  restart();
  composio.fault = undefined;
  assert.equal((await say(fromHome(item, NEW))).failed[0].maybe_sent, true);
  assert.deepEqual([replies(), out()], [[NEW, NEW], [NEW]]);
  hidden.mock.restore();
  assert.deepEqual((await say(fromHome(item, NEW))).sent, [item]);
  assert.equal(replies().length, 2);
});

for (const whole of [true, false]) for (const same of [true, false]) {
  test("another recipient's mail does not block a distinct approval: " + JSON.stringify({ whole, same }), async (t) => {
    const { item, say, mine, composio, restart, replies, open } = await both(t);
    await open();
    composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? { status: 503 } : undefined;
    assert.equal((await say(fromHome(item, NEW))).failed[0].maybe_sent, true);
    const other = mine.add({ from: mine.address, thread: "a", to: "sam@acme.example", text: same ? NEW : "Other", at: Date.now(), labels: ["SENT"] });
    mine.whole = whole;
    const run = mine.run.bind(mine);
    t.mock.method(mine, "run", (tool: string, args: Parameters<typeof run>[1]) => {
      const data = run(tool, args) as any;
      if (tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID") for (const row of data.messages) if (row.messageId === other.id) delete row.messageText;
      return data;
    });
    restart();
    composio.fault = undefined;
    const replay = await say(fromHome(item, NEW));
    assert.deepEqual([replay.sent, replay.failed[0].maybe_sent, replies()], [[], true, [NEW]]);
    const fresh = await say(fromHome(item, "Later", { key: "compose-later" }));
    assert.deepEqual([fresh.sent, replies(), composio.of("GMAIL_DELETE_DRAFT").length], [[item], [NEW, "Later"], 0]);
  });
}

for (const mode of ["preview", "short", "absent", "unreadable", "missing ID", "preview only", "newline", "clipped", "different", "missing recipient", "invalid recipient"]) {
  test("Home checks the full Sent copy without messageText: " + mode, async (t) => {
    const { item, say, mine, composio, restart, replies, out } = await both(t);
    const thread = mine.thread.bind(mine);
    const hidden = t.mock.method(mine, "thread", (id: string) => thread(id).filter((one) => !one.labels.includes("SENT")));
    composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? "lost" : undefined;
    assert.equal((await say(fromHome(item, NEW))).failed[0].maybe_sent, true);
    restart();
    hidden.mock.restore();
    const run = mine.run.bind(mine);
    t.mock.method(mine, "run", (tool: string, args: Parameters<typeof run>[1]) => {
      const data = run(tool, args) as any;
      if (tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID") for (const row of data.messages) if (row.labelIds.includes("SENT")) {
        if (mode === "newline") row.messageText = NEW + "\r\n";
        else if (mode === "clipped") row.messageText = NEW.slice(0, 7);
        else if (mode === "different") row.messageText = row.preview.body = "Other";
        else if (!mode.endsWith("recipient")) delete row.messageText;
        if (mode === "short") row.preview.body = NEW.slice(0, 3);
        if (mode === "absent") delete row.preview;
        if (mode === "missing ID") delete row.messageId;
      }
      if (mode === "preview only" && tool === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID") {
        delete data.messageText;
        delete data.payload;
      }
      if (mode.endsWith("recipient") && tool === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID") {
        delete data.to;
        data.payload.headers = data.payload.headers.filter((h: any) => h.name !== "To");
        if (mode === "invalid recipient") data.to = "not-an-address";
      }
      return data;
    });
    composio.fault = (tool) => mode === "unreadable" && tool === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" ? { status: 503 } : undefined;
    const checked = await say(fromHome(item, NEW, { key: "compose-2" }));
    const proven = ["preview", "short", "absent", "newline", "clipped", "different"].includes(mode);
    assert.deepEqual([replies(), out(), checked.sent, checked.failed?.[0]?.maybe_sent], [[NEW], [NEW], proven ? [item] : [], proven ? undefined : true]);
    if (mode !== "missing ID") assert.ok(composio.of("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID").some(({ args }) => args.format === "full" && mine.get(args.message_id)?.labels.includes("SENT")));
  });
}

for (const enabled of [false, true]) for (const delayed of [false, true]) {
  for (const mode of ["later", "no summary", "tie", "rounded", "full seconds", "late sync", "earlier", "same"]) {
    test("Home recovers only its own reply: " + JSON.stringify({ enabled, delayed, mode }), async (t) => {
      let now = Math.floor(Date.now() / 1000) * 1000;
      t.mock.method(Date, "now", () => now);
      const { item, open, say, mine, composio, restart, replies, out } = await both(t, enabled);
      await open();
      const sent = mode === "earlier" || mode === "same";
      let tried = false, hide = delayed;
      composio.fault = (tool) => {
        if (tool !== "GMAIL_REPLY_TO_THREAD") return;
        tried = true;
        return sent ? "lost" : { status: 503 };
      };
      const run = mine.run.bind(mine);
      t.mock.method(mine, "run", (tool: string, args: Parameters<typeof run>[1]) => {
        if (!hide && tried && tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" && !mine.get("a2") && mode !== "same") {
          mine.add({ id: "a2", thread: "a", from: "dana@acme.example", text: "Now?", at: now + (mode === "late sync" ? -1 : 19) });
          if (!sent) mine.add({ id: "other", thread: "a", from: mine.address, to: "dana@acme.example", labels: ["SENT"], text: NEW, at: now + (mode === "tie" ? 19 : mode === "full seconds" ? 0 : 30) });
          now += 1000;
        }
        const data = run(tool, args) as any;
        if (tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" && hide) data.messages = data.messages.filter((one: any) => !one.labelIds.includes("SENT"));
        for (const one of data?.messages ?? [data]) {
          if (!one?.messageTimestamp) continue;
          if (mode === "rounded" || (mode === "full seconds" && tool === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID")) one.messageTimestamp = Math.floor(Date.parse(one.messageTimestamp) / 1000);
          if (tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" && mode !== "later" && one.labelIds.includes("SENT")) {
            delete one.preview.body;
            delete one.messageText;
          }
        }
        return data;
      });
      const press = () => say(fromHome(item, NEW));
      const first = await press();
      if (delayed) assert.equal(first.failed[0].maybe_sent, true);
      hide = false;
      restart();
      const result = delayed ? await press() : first;
      assert.deepEqual([result.sent, result.failed?.[0]?.maybe_sent, replies(), out()], [sent ? [item] : [], sent ? undefined : true, [NEW], [NEW]]);
    });
  }
}

for (const enabled of [false, true]) for (const via of ["Mail", "Home to Mail", "Home immediate", "Home replay"]) {
  test("the original approval still covers only Q1: " + JSON.stringify({ enabled, via }), async (t) => {
    const start = Math.floor(Date.now() / 1000) * 1000;
    let now = start + 700;
    t.mock.method(Date, "now", () => now);
    const { say, item, mine, composio, restart, replies, out, compose, desk, open } = await both(t, enabled, start + 50);
    const mail = compose(NEW, { shown: ["a1"], key: "another-key" });
    let attempted = false;
    composio.fault = (tool) => {
      if (tool === "GMAIL_REPLY_TO_THREAD") {
        attempted = true;
        return { status: 503 };
      }
    };
    const later = () => {
      now = start + 2500;
      mine.add({ id: "a2", thread: "a", from: mail.to[0], text: "A different question?", at: start + 850 });
      mine.add({ id: "answer", thread: "a", from: mine.address, to: mail.to[0], text: NEW, labels: ["SENT"], at: start + 1200 });
    };
    const run = mine.run.bind(mine);
    t.mock.method(mine, "run", (tool: string, args: Parameters<typeof run>[1]) => {
      if (via === "Home immediate" && attempted && !mine.get("a2") && tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID") later();
      const data = run(tool, args) as any;
      if (via.startsWith("Home ") && via !== "Home to Mail") for (const one of data?.messages ?? [data]) {
        if (one?.messageId === "a2") one.messageTimestamp = start / 1000;
      }
      return data;
    });
    const press = async () => {
      const box = desk().outbox;
      box.recheckMs = 0;
      await say({ type: "mail.send", compose: mail, hold: 0 });
      await box.run();
    };
    if (via === "Mail") {
      if (!enabled) restart(true);
      await press();
    } else {
      await open();
      assert.equal((await say(fromHome(item, NEW))).failed[0].maybe_sent, true);
    }
    if (!mine.get("a2")) later();
    if (via === "Home replay") {
      restart();
      const result = await say(fromHome(item, NEW, { seen: ["a1", "a2", "answer"] }));
      assert.deepEqual([result.sent, result.failed?.[0].maybe_sent], [[], true]);
    } else if (via === "Mail" || via === "Home to Mail") {
      restart(true);
      if (via === "Home to Mail") await press();
      const opened = await say({ type: "mail.thread", account: work, thread: "a" });
      assert.ok(opened.thread.messages.some((message: any) => message.id === "a2"));
      const checked = await say({ type: "mail.outbox", check: mail.key });
      assert.deepEqual([checked.checked, checked.items[0].state, checked.items[0].compose], [mail.key, "unsure", mail]);
    }
    assert.deepEqual([replies(), out(), composio.of("GMAIL_DELETE_DRAFT").length], [[NEW], [NEW], 0]);
  });
}

for (const via of ["Home", "Mail"]) for (const deferred of [false, true]) for (const body of ["Yes. Call me.", "Yes.\nCall me."]) {
  test("recovering an unsaved reply leaves a later save alone: " + JSON.stringify({ via, deferred, body }), async (t) => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const { say, compose, item, desk, mine, composio, replies, out, restart, open } = await both(t);
    const text = "Yes. Call me.";
    const press = () => say(fromHome(item, text));
    composio.fault = unclear("lost");
    if (via === "Home") {
      await open();
      assert.equal((await press()).failed[0].maybe_sent, true);
    } else {
      const box = desk().outbox;
      box.recheckMs = 0;
      await say({ type: "mail.send", compose: compose(text, { shown: ["a1"] }), hold: 0 });
      await box.run();
      assert.equal(box.items()[0].state, "unsure");
    }
    composio.fault = undefined;
    now += 1000;
    const saved = await say({ type: "mail.draft.save", compose: compose(body, { key: "compose-2" }) });
    const id = mine.drafts.get(saved.draft);
    assert.ok(id && saved.version);
    restart();
    const run = mine.run.bind(mine);
    t.mock.method(mine, "run", (tool: string, args: Parameters<typeof run>[1]) => {
      const data = run(tool, args) as any;
      if (tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID") for (const one of data.messages) if (one.labelIds.includes("SENT")) {
        delete one.messageText;
        delete one.preview.body;
      }
      return data;
    });
    composio.fault = (tool) => deferred && tool === "GMAIL_LIST_DRAFTS" ? { status: 503 } : undefined;
    if (via === "Home") assert.deepEqual((await press()).sent, [item]);
    else assert.equal((await say({ type: "mail.outbox", check: "compose-1" })).items[0].state, "sent");
    composio.fault = undefined;
    restart();
    await say({ type: "mail.thread", thread: "a", account: work });
    const current = desk().replies.find(await sha256("ca_work"), "a");
    assert.deepEqual([replies(), out(), current?.version, current?.composer, current?.text, mine.drafts.get(saved.draft), composio.of("GMAIL_DELETE_DRAFT").length],
      [[text], [text], saved.version, "compose-2", body, id, 0]);
  });
}

for (const enabled of [false, true]) test("Home recovery only hides the question answered, Mail: " + enabled, async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const { say, item, inside, asksAgain, open, replies, out, composio, restart } = await both(t, enabled);
  await open();
  composio.fault = unclear("lost");
  assert.equal((await say(fromHome(item, NEW))).failed[0].maybe_sent, true);
  composio.fault = undefined;
  now += 5000;
  const next = await asksAgain(now - 1000);
  assert.notEqual(next.id, item);
  const card = inside.feed.item(next.id, true);
  assert.ok(card);
  inside.feed.keepDraft(card, OLD);
  restart();
  const result = await say(fromHome(item, NEW, { seen: ["a1", "a2"] }));
  assert.deepEqual([result.sent, replies(), out(), inside.feed.hidden(item), inside.feed.hidden(next.id), inside.feed.draft(card)],
    [[item], [NEW], [NEW], true, false, OLD]);
});

for (const via of ["new key", "next question", "Mail alias"]) test("an earlier Home delivery leaves a later composer alone: " + via, async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const { say, item, compose, mine, composio, replies, out, asksAgain, restart, desk, said } = await both(t);
  composio.fault = unclear("lost");
  assert.equal((await say(fromHome(item, NEW))).failed[0].maybe_sent, true);
  composio.fault = undefined;
  now += 1000;
  const question = via === "next question" ? (await asksAgain(now)).id : item;
  const key = "compose-2";
  const saved = await say({ type: "mail.draft.save", compose: compose(NEW, { key }) });
  const id = mine.drafts.get(saved.draft);
  assert.ok(id && saved.version);
  restart();
  if (via === "Mail alias") {
    await say({ type: "mail.send", compose: compose(NEW, { key, draft: saved.draft, base: saved.version }), hold: 0 });
    await desk().outbox.run();
    assert.equal(desk().outbox.items()[0].state, "sent");
  } else {
    const result = await say(fromHome(question, NEW, { key, saved: saved.version }));
    if (question === item) assert.deepEqual(result.sent, [item]);
    else assert.match(result.failed[0].error, /did go/);
    assert.deepEqual((await say({ type: "mail.outbox", keys: [key] })).spent ?? [], []);
  }
  const current = desk().replies.find(await sha256("ca_work"), "a");
  assert.deepEqual([replies(), out(), current?.version, mine.drafts.get(saved.draft), said("mail.replied").some((one: any) => one.key === key || one.draft === saved.draft)],
    [[NEW], [NEW], saved.version, id, false]);
});

for (const when of ["before", "after"]) test("unversioned Mail uses only the save of its composer from before Send: " + when, async (t) => {
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const { say, compose, mine, composio, replies, out, restart, desk } = await both(t);
  const save = () => say({ type: "mail.draft.save", compose: compose(NEW) });
  const earlier = when === "before" ? await save() : undefined;
  composio.fault = unclear("lost");
  const box = desk().outbox;
  box.recheckMs = 0;
  await say({ type: "mail.send", compose: compose(NEW), hold: 0 });
  await box.run();
  assert.equal(box.items()[0].state, "unsure");
  composio.fault = undefined;
  const saved = earlier ?? await save();
  const id = mine.drafts.get(saved.draft);
  assert.ok(id && saved.version);
  restart();
  const checked = await say({ type: "mail.outbox", check: "compose-1" });
  const current = desk().replies.find(await sha256("ca_work"), "a");
  assert.deepEqual([checked.items[0].state, replies(), out(), current?.version, mine.drafts.get(saved.draft)],
    ["sent", [NEW], [NEW], earlier ? undefined : saved.version, earlier ? undefined : id]);
});

function omitSentPreview(t: TestContext, mine: FakeMailbox) {
  const run = mine.run.bind(mine);
  t.mock.method(mine, "run", (tool: string, args: Parameters<typeof run>[1]) => {
    const data = run(tool, args) as any;
    if (tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID") for (const one of data.messages) if (one.labelIds.includes("SENT")) {
      delete one.messageText;
      delete one.preview.body;
    }
    return data;
  });
}

for (const deferred of [false, true]) for (const change of ["different", "same", "original"]) {
  test("Home recovery tracks the save it sent within one tick: " + JSON.stringify({ change, deferred }), async (t) => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const { say, compose, item, open, mine, composio, replies, out, restart, desk } = await both(t);
    await open();
    const first = await say({ type: "mail.draft.save", compose: compose(NEW), base: 0 });
    const original = change === "original";
    const save = (text: string, key: string) => say({ type: "mail.draft.save", compose: compose(text, { key, draft: first.draft }), base: first.version });
    const used = original ? await save(NEW, "compose-1") : first;
    if (original) assert.equal(used.version, now + 1);
    else now += 1000;
    const press = () => say(fromHome(item, NEW, { saved: used.version }));
    composio.fault = unclear("lost");
    assert.equal((await press()).failed[0].maybe_sent, true);
    composio.fault = undefined;
    const later = original ? undefined : await save(change === "same" ? NEW : OLD, "compose-2");
    if (!original) assert.deepEqual([later.draft, later.version], [first.draft, now]);
    const id = mine.drafts.get(first.draft);
    assert.ok(id);
    restart();
    omitSentPreview(t, mine);
    composio.fault = (tool) => deferred && tool === "GMAIL_LIST_DRAFTS" ? { status: 503 } : undefined;
    assert.deepEqual((await press()).sent, [item]);
    composio.fault = undefined;
    restart();
    await say({ type: "mail.thread", thread: "a", account: work });
    const current = desk().replies.find(await sha256("ca_work"), "a");
    assert.deepEqual([replies(), out(), current?.version, mine.drafts.get(first.draft), composio.of("GMAIL_DELETE_DRAFT").length],
      [[NEW], [NEW], later?.version, original ? undefined : id, Number(original)]);
  });
}

for (const delayed of [false, true]) for (const changed of [false, true]) {
  test("Mail checks the original question when a draft ID is reused: " + JSON.stringify({ changed, delayed }), async (t) => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const { say, compose, item, open, mine, composio, replies, out, restart, desk, asksAgain } = await both(t);
    await open();
    const first = await say({ type: "mail.draft.save", compose: compose(NEW), base: 0 });
    const prior = mine.drafts.get(first.draft);
    composio.fault = unclear("lost");
    assert.equal((await say(fromHome(item, NEW, { saved: first.version }))).failed[0].maybe_sent, true);
    composio.fault = undefined;
    const sent = mine.messages.find((one) => one.labels.includes("SENT"))!;
    now += 5000;
    await asksAgain(now - 1000);
    restart();
    const key = "compose-2";
    const next = compose(NEW, { key, draft: first.draft, shown: changed ? ["a1", sent.id, "a2"] : ["a1"] });
    const saved = changed ? await say({ type: "mail.draft.save", compose: next, base: first.version }) : first;
    assert.equal(saved.draft, first.draft);
    assert.equal(mine.drafts.get(first.draft) !== prior, changed);
    restart();
    omitSentPreview(t, mine);
    composio.fault = (tool) => delayed && tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" ? { status: 503 } : undefined;
    const box = desk().outbox;
    box.recheckMs = 0;
    await say({ type: "mail.send", compose: { ...next, base: saved.version }, hold: 0 });
    await box.run();
    const state = box.items()[0].state;
    composio.fault = undefined;
    restart();
    const checked = (await say({ type: "mail.outbox", check: key })).items[0].state;
    const writes = changed && !delayed ? [NEW, NEW] : [NEW];
    assert.deepEqual([state, checked, replies(), out(), mine.drafts.size],
      [delayed ? "unsure" : "sent", delayed && changed ? "unsure" : "sent", writes, writes, Number(writes.length === 1)]);
  });
}

test("a legacy saved-reply marker keeps its hold without claiming this save", async (t) => {
  const { say, item, open, mine, compose, composio, inside, restart, replies, out, desk } = await both(t);
  await open();
  const saved = await say({ type: "mail.draft.save", compose: compose(NEW) });
  const press = () => say(fromHome(item, NEW, { saved: saved.version }));
  composio.fault = unclear("lost");
  assert.equal((await press()).failed[0].maybe_sent, true);
  inside.feed.sql.exec("UPDATE feed_saved SET tried = ?, tried_here = NULL", item);
  restart();
  assert.equal((await press()).failed[0].maybe_sent, true);
  composio.fault = undefined;
  assert.deepEqual((await press()).sent, [item]);
  const kept = desk().replies.find(await sha256("ca_work"), "a");
  assert.deepEqual([replies(), out(), kept?.version, kept?.tried, mine.drafts.size], [[NEW], [NEW], saved.version, undefined, 1]);
});

test("Mail matches the saved Home version token to the old question, not a Gmail draft ID", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const { saved, item, sql, mine, desk, restart, say, compose, asksAgain, replies, out, composio } = await homeWithSave(t, true);
  sql.exec("UPDATE feed_saved SET tried = ?, tried_here = NULL", "=" + item);
  sql.exec("UPDATE mail_from_home SET draft = ?, version = NULL, revision = NULL", "v:" + saved.version);
  const opened = mine.drafts.get(saved.draft);
  assert.ok(opened);
  now += 5000;
  await asksAgain(now - 1000);
  restart();
  await say({ type: "mail.send", compose: compose(NEW, { draft: saved.draft, base: saved.version, opened, shown: ["a1"] }), hold: 0 });
  await desk().outbox.run();
  assert.deepEqual([desk().outbox.items()[0].state, replies(), out(), mine.drafts.get(saved.draft)], ["sent", [NEW], [NEW], opened]);
  assert.deepEqual(mutations(composio), [1, 0, 0, 0]);
});

for (const inherited of [false, true]) test("tagged Home attempt and saved version survive upgrade: inherited " + inherited, async (t) => {
  const { saved, item, sql, mine, desk, mailbox, restart, say, compose, home, settle, replies, out, composio } = await homeWithSave(t, true);
  sql.exec("UPDATE feed_saved SET tried = ?, tried_here = NULL", "=" + item);
  sql.exec("UPDATE mail_from_home SET draft = ?, version = NULL, revision = NULL", "v:" + saved.version);
  restart();
  const held = () => desk().replies.find(mailbox, "a");
  assert.deepEqual([held().tried, held().triedHere], [item, true]);
  const first = mine.drafts.get(saved.draft);
  assert.ok(first);
  const original = compose(NEW, { draft: saved.draft, base: saved.version, opened: first });
  const next = inherited ? await say({ type: "mail.draft.save", compose: original, base: saved.version }) : saved;
  const revision = mine.drafts.get(saved.draft);
  assert.ok(revision && next.draft === saved.draft && (revision === first) !== inherited);
  restart();
  assert.deepEqual([held().tried, held().triedHere], [item, !inherited]);
  assert.deepEqual((await home()).sent, [item]);
  await settle();
  assert.deepEqual([replies(), out(), held()?.tried, mine.drafts.get(saved.draft)], [[NEW], [NEW], undefined, inherited ? revision : undefined]);
  assert.deepEqual(composio.of("GMAIL_DELETE_DRAFT").map((one) => one.args.draft_id), inherited ? [] : [saved.draft]);
});

async function homeWithSave(t: TestContext, enabled: boolean) {
  const all = await both(t, enabled);
  const { compose, item, inside, mine, open, say, composio } = all;
  await open();
  const mail = compose(NEW);
  const mailbox = await sha256("ca_work");
  const save = async () => {
    if (enabled) return say({ type: "mail.draft.save", compose: mail });
    const version = inside.feed.saved.saving(mailbox, "a", mail);
    mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: mail.to[0], body: NEW });
    const draft = [...mine.drafts.keys()][0];
    inside.feed.saved.made(draft, mine.drafts.get(draft), "saved");
    inside.feed.saved.saved(mailbox, "a", version, draft, NEW, undefined, false, { draft, message: mine.drafts.get(draft)! });
    return { draft, version };
  };
  const saved = await save();
  assert.ok(saved.draft && saved.version);
  const home = () => say(fromHome(item, NEW, { saved: saved.version }));
  composio.fault = unclear("lost");
  assert.equal((await home()).failed[0].maybe_sent, true);
  composio.fault = undefined;
  const sql = inside.feed.sql;
  assert.equal(sql.exec("SELECT 1 FROM feed_unsure WHERE item GLOB 'approval:*'").toArray().length, Number(!enabled));
  return { ...all, mail, saved, home, mailbox, sql };
}

for (const enabled of [false, true]) for (const delayed of [false, true]) for (const mode of ["late", "fresh", "no copy"]) {
  test("an older Home hold survives activation with the original Mail frame: " + JSON.stringify({ enabled, delayed, mode }), async (t) => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const { item, saved, sql, say, mine, composio, restart, compose, desk, asksAgain, replies, out } = await homeWithSave(t, enabled);
    sql.exec("UPDATE feed_saved SET tried = ?, tried_here = NULL", item);
    if (enabled) sql.exec("UPDATE mail_from_home SET id = ?, draft = ?, version = NULL, revision = NULL, unsure = 1", crypto.randomUUID(), saved.draft);
    else sql.exec("DELETE FROM feed_unsure WHERE item GLOB 'approval:*'");
    const sent = mine.messages.find((one) => one.labels.includes("SENT"))!;
    if (mode === "no copy") sent.labels = [];
    now += 5000;
    await asksAgain(now - 1000);
    restart(true);
    const fresh = mode === "fresh";
    const legacy = compose(NEW, { draft: saved.draft });
    const next = compose(NEW, { draft: saved.draft, key: "compose-2", shown: ["a1", sent.id, "a2"] });
    const later = fresh && await say({ type: "mail.draft.save", compose: next, base: saved.version });
    if (fresh) assert.equal(later.draft, saved.draft);
    const mail = fresh ? { ...next, base: later.version } : legacy;
    const box = desk().outbox;
    box.recheckMs = 0;
    composio.fault = (tool) => delayed && tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" ? { status: 503 } : undefined;
    await say({ type: "mail.send", compose: mail, hold: 0 });
    await box.run();
    const initial = box.items()[0].state;
    composio.fault = undefined;
    restart(true);
    const checked = (await say({ type: "mail.outbox", check: mail.key })).items[0].state;
    const written = fresh && !delayed;
    assert.deepEqual([initial, checked, replies(), out(), mine.drafts.size],
      [delayed || mode === "no copy" ? "unsure" : "sent", mode === "no copy" || (delayed && fresh) ? "unsure" : "sent",
        written ? [NEW, NEW] : [NEW], mode === "no copy" ? [] : written ? [NEW, NEW] : [NEW], Number(!written)]);
  });
}

for (const enabled of [false, true]) for (const delayed of [false, true]) for (const mode of ["original", "deferred", "changed"]) {
  test("Home finishes its own confirmed hold only once after Mail: " + JSON.stringify({ enabled, delayed, mode }), async (t) => {
    const { item, saved, mail, say, mine, composio, restart, compose, desk, inside, home, replies, out, said, mailbox } = await homeWithSave(t, enabled);
    restart(true);
    const next = { ...mail, draft: saved.draft, base: saved.version, shown: ["a1"] };
    composio.fault = (tool) => delayed && tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" ? { status: 503 } : undefined;
    const box = desk().outbox;
    box.recheckMs = 0;
    await say({ type: "mail.send", compose: next, hold: 0 });
    await box.run();
    assert.equal(box.items()[0].state, delayed ? "unsure" : "sent");
    composio.fault = undefined;
    restart(true);
    assert.equal((await say({ type: "mail.outbox", check: mail.key })).items[0].state, "sent");
    const changed = mode === "changed";
    const later = changed ? await say({ type: "mail.draft.save", compose: compose(NEW, { key: "compose-2", draft: saved.draft }), base: saved.version }) : undefined;
    const revision = mine.drafts.get(saved.draft);
    assert.ok(revision && (!changed || later.version));
    composio.fault = (tool) => mode === "deferred" && tool === "GMAIL_LIST_DRAFTS" ? { status: 503 } : undefined;
    restart(true);
    assert.deepEqual((await home()).sent, [item]);
    composio.fault = undefined;
    restart(true);
    await say({ type: "mail.thread", thread: "a", account: work });
    assert.deepEqual((await home()).sent, [item]);
    const current = desk().replies.find(mailbox, "a");
    assert.deepEqual([inside.feed.unsent(item), inside.feed.hidden(item), current?.version, current?.tried, mine.drafts.get(saved.draft),
      composio.of("GMAIL_DELETE_DRAFT").length, said("mail.replied").length, replies(), out()],
      [undefined, true, later?.version, undefined, changed ? revision : undefined, Number(!changed), 1, [NEW], [NEW]]);
  });
}

for (const enabled of [false, true]) test("an old Mail press cannot claim a later answer: " + enabled, async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const { item, saved, sql, say, mine, restart, compose, desk, asksAgain, replies, out } = await homeWithSave(t, enabled);
  sql.exec("UPDATE feed_saved SET tried = ?, tried_here = NULL", item);
  if (enabled) sql.exec("UPDATE mail_from_home SET id = ?, draft = ?, version = NULL, revision = NULL", crypto.randomUUID(), saved.draft);
  else sql.exec("DELETE FROM feed_unsure WHERE item GLOB 'approval:*'");
  const message = mine.messages.find((one) => one.labels.includes("SENT"))!;
  now += 5000;
  await asksAgain(now - 1000);
  message.at = now;
  restart(true);
  const box = desk().outbox;
  const mail = compose(NEW, { draft: saved.draft });
  await say({ type: "mail.send", compose: mail, hold: 0 });
  await box.run();
  restart(true);
  const check = await say({ type: "mail.outbox", check: mail.key });
  assert.deepEqual([check.items[0].state, replies(), out(), mine.drafts.size], ["unsure", [NEW], [NEW], 1]);
});

for (const enabled of [false, true]) for (const order of ["Home", "Mail", "queued", "replaced", "missing", "expired"]) {
  test("reviewing a saved reply across an upgrade: " + JSON.stringify({ enabled, order }), async (t) => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const { item, saved, sql, say, mine, composio, restart, compose, desk, asksAgain, replies, out, inside, home, mailbox, said } = await homeWithSave(t, enabled);
    sql.exec("UPDATE feed_saved SET tried = ?, tried_here = NULL", item);
    if (enabled) sql.exec("UPDATE mail_from_home SET id = ?, draft = ?, version = NULL, revision = NULL, unsure = 1", crypto.randomUUID(), saved.draft);
    else sql.exec("DELETE FROM feed_unsure WHERE item GLOB 'approval:*'");
    const sent = mine.messages.find((one) => one.labels.includes("SENT"))!;
    const old = compose(NEW, { draft: saved.draft });
    const press = (hold = 0) => say({ type: "mail.send", compose: old, hold });
    restart(enabled);
    if (order !== "Mail" && order !== "queued") assert.deepEqual((await home()).sent, [item]);
    now += order === "expired" ? 20 * 60_000 : 5000;
    const newer = await asksAgain(now - 1000);
    assert.ok(newer && newer.id !== item);
    restart(true);
    if (order === "Mail" || order === "queued") {
      await press(order === "Mail" ? 0 : 10_000);
      await desk().outbox.run();
      assert.deepEqual((await home()).sent, [item]);
      now += 10_000;
    }
    const next = compose(NEW, { key: "compose-2", draft: saved.draft, shown: ["a1", sent.id, "a2"] });
    const kept = order === "replaced" ? await say({ type: "mail.draft.save", compose: next, base: saved.version }) : saved;
    assert.equal(kept.draft, saved.draft);
    const revision = mine.drafts.get(kept.draft);
    assert.ok(revision);
    if (order === "missing") sent.labels = [];
    restart(true);
    const response = await press();
    await desk().outbox.run();
    restart(true);
    const check = await say({ type: "mail.outbox", check: old.key });
    const current = desk().replies.find(mailbox, "a");
    assert.deepEqual([replies(), out(), inside.feed.unsent(item), inside.feed.hidden(item), inside.feed.hidden(newer.id), current?.version,
      current?.tried, mine.drafts.get(kept.draft), composio.of("GMAIL_DELETE_DRAFT").length, said("mail.replied").some((one: any) => one.draft || one.key)],
      [[NEW], order === "missing" ? [] : [NEW], undefined, true, false, kept.version, undefined, revision, 0, false]);
    if (order === "Home" || order === "replaced" || order === "expired" || order === "missing") {
      assert.match(response.error ?? check.items[0]?.error ?? "", /check|review|open/i);
      assert.notEqual(check.items[0]?.state, "sent");
    }
    if (order === "missing") return;
    await say({ type: "mail.send", compose: { ...next, base: kept.version }, hold: 0 });
    await desk().outbox.run();
    assert.deepEqual([replies(), out()], [[NEW, NEW], [NEW, NEW]]);
  });
}

for (const deferred of [false, true]) for (const text of [NEW, OLD]) {
  test("a retired reply beside a new composer: " + JSON.stringify({ deferred, text }), async (t) => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const { save, reply, row, say, compose, mine, composio, restart, desk, asksAgain, replies, out, inside, said } = await both(t);
    const draft = await save(NEW);
    await reply(NEW, { saved: (await row()).saved_reply.version });
    assert.deepEqual([out(), mine.drafts.size], [[NEW], 0]);
    const sent = mine.messages.find((one) => one.labels.includes("SENT"))!;
    now += 5000;
    const newer = await asksAgain(now - 1000);
    const next = compose(text, { key: "compose-2", shown: ["a1", sent.id, "a2"] });
    const kept = await say({ type: "mail.draft.save", compose: next, base: 0 });
    assert.ok(kept.draft && kept.draft !== draft);
    const revision = mine.drafts.get(kept.draft);
    restart();
    composio.fault = (tool) => deferred && tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" ? { status: 503 } : undefined;
    const old = compose(NEW, { draft });
    await say({ type: "mail.send", compose: old, hold: 0 });
    await desk().outbox.run();
    composio.fault = undefined;
    restart();
    await say({ type: "mail.outbox", check: old.key });
    await say({ type: "mail.send", compose: old, hold: 0 });
    await desk().outbox.run();
    assert.deepEqual([replies(), out(), inside.feed.hidden(newer.id), mine.drafts.get(kept.draft),
      desk().replies.find(await sha256("ca_work"), "a")?.version, said("mail.replied").length], [[NEW], [NEW], false, revision, kept.version, 1]);
    await say({ type: "mail.send", compose: { ...next, draft: kept.draft, base: kept.version }, hold: 0 });
    await desk().outbox.run();
    assert.deepEqual([replies(), out()], [[NEW, text], [NEW, text]]);
  });
}

for (const enabled of [false, true]) for (const named of [false, true]) {
  test("review after a Home replay still owns the draft: " + JSON.stringify({ enabled, named }), async (t) => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const { item, saved, sql, say, mine, restart, compose, desk, asksAgain, replies, out, home, settle } = await homeWithSave(t, enabled);
    sql.exec("UPDATE feed_saved SET tried = ?, tried_here = NULL", item);
    if (enabled) sql.exec("UPDATE mail_from_home SET id = ?, draft = ?, version = NULL, revision = NULL, unsure = 1", crypto.randomUUID(), saved.draft);
    else sql.exec("DELETE FROM feed_unsure WHERE item GLOB 'approval:*'");
    restart(enabled);
    assert.deepEqual((await home()).sent, [item]);
    now += 5000;
    const newer = await asksAgain(now - 1000);
    const sent = mine.messages.find((one) => one.labels.includes("SENT"))!;
    restart(true);
    const old = compose(NEW, named ? { draft: saved.draft } : {});
    await say({ type: "mail.send", compose: old, hold: 0 });
    await desk().outbox.run();
    await settle();
    restart(true);
    assert.deepEqual([replies(), out(), mine.drafts.has(saved.draft)], [[NEW], [NEW], true]);
    const key = "compose-2";
    const later = await say({ type: "mail.draft.save", compose: compose(NEW, { key, draft: saved.draft }), base: saved.version });
    assert.equal(later.draft, saved.draft);
    const answer = await say(fromHome(newer.id, NEW, { key, saved: later.version, seen: ["a1", sent.id] }));
    assert.deepEqual([answer.sent, replies(), out()], [[newer.id], [NEW, NEW], [NEW, NEW]]);
  });
}

for (const named of [false, true]) test("confirming an old reply is not a new answer on Home: " + named, async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const { save, reply, row, say, compose, mine, restart, desk, asksAgain, replies, out } = await both(t);
  const draft = await save(NEW);
  await reply(NEW, { saved: (await row()).saved_reply.version });
  const sent = mine.messages.find((one) => one.labels.includes("SENT"))!;
  now += 5000;
  const newer = await asksAgain(now - 1000);
  const key = "compose-2";
  const later = await say({ type: "mail.draft.save", compose: compose(OLD, { key }), base: 0 });
  assert.ok(later.draft && later.draft !== draft);
  restart();
  await say({ type: "mail.send", compose: compose(NEW, named ? { draft } : {}), hold: 0 });
  await desk().outbox.run();
  assert.deepEqual([replies(), out(), mine.drafts.has(later.draft)], [[NEW], [NEW], true]);
  restart();
  const answer = await say(fromHome(newer.id, OLD, { key, saved: later.version, seen: ["a1", sent.id] }));
  assert.deepEqual([answer.sent, replies(), out()], [[newer.id], [NEW, OLD], [NEW, OLD]]);
});

for (const enabled of [false, true]) test("a resolved question does not become a first reply if Sent disappears: " + enabled, async (t) => {
  const { item, saved, sql, say, mine, restart, compose, desk, replies, home } = await homeWithSave(t, enabled);
  sql.exec("UPDATE feed_saved SET tried = ?, tried_here = NULL", item);
  if (enabled) sql.exec("UPDATE mail_from_home SET id = ?, draft = ?, version = NULL, revision = NULL, unsure = 1", crypto.randomUUID(), saved.draft);
  else sql.exec("DELETE FROM feed_unsure WHERE item GLOB 'approval:*'");
  restart(enabled);
  assert.deepEqual((await home()).sent, [item]);
  mine.messages.splice(mine.messages.findIndex((one) => one.labels.includes("SENT")), 1);
  restart(true);
  const old = compose(NEW, { draft: saved.draft });
  await say({ type: "mail.send", compose: old, hold: 0 });
  await desk().outbox.run();
  assert.deepEqual([replies(), mine.drafts.has(saved.draft), desk().outbox.items()[0].state], [[NEW], true, "failed"]);
});

async function resolvedSave(t: TestContext, enabled: boolean, changed: boolean) {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const all = await homeWithSave(t, enabled);
  const { item, saved, sql, say, mine, restart, inside, desk, home } = all;
  sql.exec("UPDATE feed_saved SET tried = ?, tried_here = NULL", item);
  if (enabled) sql.exec("UPDATE mail_from_home SET id = ?, draft = ?, version = NULL, revision = NULL, unsure = 1", crypto.randomUUID(), saved.draft);
  else sql.exec("DELETE FROM feed_unsure WHERE item GLOB 'approval:*'");
  restart(enabled);
  if (changed) assert.match((await say(fromHome(item, OLD, { saved: saved.version, edited: true }))).failed[0].error, /did go/);
  else assert.deepEqual((await home()).sent, [item]);
  assert.deepEqual([inside.feed.hidden(item), inside.feed.unsent(item)], [!changed, undefined]);
  const sent = mine.messages.find((one) => one.labels.includes("SENT"))!;
  const revision = mine.drafts.get(saved.draft);
  assert.ok(sent && revision);
  now += enabled ? 20 * 60_000 : 5000;
  restart(true);
  desk().outbox.next();
  assert.equal(sql.exec("SELECT 1 FROM mail_from_home").toArray().length, 0);
  return { ...all, sent, now, revision, advance: (ms: number) => { now += ms; } };
}

for (const enabled of [false, true]) for (const changed of [false, true]) for (const missing of [false, true]) {
  for (const named of [false, true]) for (const scope of ["absent", "shown", "seen"]) {
    test("an old reply after Home finishes checking: " + JSON.stringify({ enabled, changed, missing, named, scope }), async (t) => {
      const { saved, compose, say, sent, mine, restart, desk, replies, out, revision, mailbox, composio, settle, sql } = await resolvedSave(t, enabled, changed);
      if (missing) mine.messages.splice(mine.messages.indexOf(sent), 1);
      const old = compose(NEW, { ...named && { draft: saved.draft }, ...scope !== "absent" && { [scope]: ["a1"] } });
      await say({ type: "mail.send", compose: old, hold: 0 });
      await desk().outbox.run();
      await settle();
      restart(true);
      const checked = await say({ type: "mail.outbox", check: old.key });
      assert.deepEqual([replies(), out(), mine.drafts.get(saved.draft), desk().replies.find(mailbox, "a")?.version,
        composio.of("GMAIL_DELETE_DRAFT").length, sql.exec("SELECT 1 FROM mail_outbox WHERE tried IS NOT NULL").toArray().length],
        [[NEW], missing ? [] : [NEW], revision, saved.version, 0, 0]);
      assert.notEqual(checked.items[0]?.state, "sent");
      assert.equal(sql.exec("SELECT 1 FROM feed_over").toArray().length, 0);
    });
  }
}

for (const enabled of [false, true]) for (const fresh of ["new words", "second question"]) {
  test("a new review after Home finishes checking: " + JSON.stringify({ enabled, fresh }), async (t) => {
    const { saved, compose, say, sent, now, restart, desk, replies, out, asksAgain, settle } = await resolvedSave(t, enabled, true);
    const second = fresh === "second question";
    if (second) await asksAgain(now - 1000);
    const text = second ? NEW : OLD;
    const next = compose(text, { key: "compose-2", shown: ["a1", sent.id, ...second ? ["a2"] : []] });
    const kept = second ? saved : await say({ type: "mail.draft.save", compose: next });
    assert.ok(kept.version && kept.draft);
    restart(true);
    await say({ type: "mail.send", compose: { ...next, base: kept.version, draft: kept.draft }, hold: 0 });
    await desk().outbox.run();
    await settle();
    assert.deepEqual([replies(), out()], [[NEW, text], [NEW, text]]);
  });
}

test("snoozing the original question does not use the saved reply", async (t) => {
  const { inside, item, save, compose, say, desk, replies, out } = await both(t);
  const draft = await save(NEW);
  inside.feed.hide(item, Date.now() + HOUR);
  await say({ type: "mail.send", compose: compose(NEW, { draft }), hold: 0 });
  await desk().outbox.run();
  assert.deepEqual([replies(), out()], [[NEW], [NEW]]);
});

for (const enabled of [false, true]) for (const via of ["Home", "save", "queued", "unseen", "unknown"]) {
  test("the original review stays with the first answer: " + JSON.stringify({ enabled, via }), async (t) => {
    const { now, advance, sent, mine, saved, item, compose, say, sql, restart, desk, mailbox, replies, composio, settle, asksAgain } = await resolvedSave(t, enabled, true);
    const old = compose(NEW, { shown: ["a1"] });
    assert.equal(sql.exec("SELECT 1 FROM feed_unsure").toArray().length, 0);
    let current = saved;
    if (via === "save") current = await say({ type: "mail.draft.save", compose: compose(OLD, { key: "compose-2", draft: saved.draft }), base: saved.version });
    if (via === "unseen") await asksAgain(now - 1000);
    else if (via !== "unknown") mine.messages.splice(mine.messages.indexOf(sent), 1);
    const id = mine.drafts.get(current.draft);
    assert.ok(id);
    if (via === "queued") {
      await say({ type: "mail.send", compose: old, hold: 10000 });
      advance(10000);
    }
    restart(true);
    if (via === "unknown") composio.fault = (tool) => tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" ? { status: 503 } : undefined;
    if (via === "Home") assert.deepEqual((await say(fromHome(item, NEW, { saved: current.version }))).sent, []);
    else if (via !== "queued") await say({ type: "mail.send", compose: old, hold: 0 });
    await desk().outbox.run();
    await settle();
    const kept = desk().replies.find(mailbox, "a");
    assert.deepEqual([replies(), kept?.version, kept?.tried, mine.drafts.get(current.draft),
      composio.of("GMAIL_DELETE_DRAFT").length, sql.exec("SELECT 1 FROM mail_outbox WHERE tried IS NOT NULL OR state = 'sent'").toArray().length],
      [[NEW], current.version, undefined, id, 0, 0]);
    if (via === "save") {
      advance(8 * 24 * HOUR);
      desk().replies.saving(mailbox, "b", compose(OLD, { thread: "b" }));
      assert.equal(desk().replies.find(mailbox, "a").tried, undefined);
      advance(saved.version + 30 * 24 * HOUR + 1 - Date.now());
      desk().replies.saving(mailbox, "b", compose(OLD, { thread: "b" }));
      assert.equal(desk().replies.row(mailbox, "a")?.tried ?? null, null);
      assert.equal(sql.exec("SELECT 1 FROM feed_unsure WHERE item GLOB '!*'").toArray().length, 0);
    }
  });
}

for (const enabled of [false, true]) test("a rejected edit while Home is checking the first answer: " + enabled, async (t) => {
  const { item, saved, sql, mine, inside, home, compose, say, restart, desk, mailbox, replies, composio } = await homeWithSave(t, enabled);
  sql.exec("UPDATE feed_saved SET tried = ?, tried_here = NULL", item);
  const saving = inside.feed.saved;
  const row = saving.row(mailbox, "a");
  const version = saving.saving(mailbox, "a", compose(OLD, { key: "compose-2", draft: saved.draft }));
  assert.deepEqual((await home()).sent, [item]);
  saving.restore(row, version);
  restart(true);
  const old = compose(NEW, { shown: ["a1"], draft: saved.draft });
  await say({ type: "mail.send", compose: old, hold: 0 });
  await desk().outbox.run();
  const kept = desk().replies.find(mailbox, "a");
  assert.deepEqual([replies(), kept?.version, kept?.tried, sql.exec("SELECT 1 FROM feed_unsure").toArray().length, mine.drafts.has(saved.draft),
    composio.of("GMAIL_DELETE_DRAFT").length, sql.exec("SELECT 1 FROM mail_outbox WHERE tried IS NOT NULL OR state = 'sent'").toArray().length],
    [[NEW], saved.version, undefined, 0, true, 0, 0]);
});

for (const enabled of [false, true]) for (const later of ["sent", "held"]) {
  test("an earlier review when another answer takes the draft: " + JSON.stringify({ enabled, later }), async (t) => {
    const { now, advance, sent, saved, compose, say, desk, inside, mine, sql, replies, restart, settle, composio, asksAgain, mailbox } = await resolvedSave(t, enabled, true);
    assert.equal(sql.exec("SELECT 1 FROM feed_unsure").toArray().length, 0);
    const key = "compose-2";
    const next = compose(OLD, { key, draft: saved.draft, shown: ["a1", sent.id] });
    const kept = await say({ type: "mail.draft.save", compose: next, base: saved.version });
    assert.equal(kept.draft, saved.draft);
    if (later === "held") {
      const newer = await asksAgain(now - 1000);
      composio.fault = unclear("lost");
      assert.equal((await say(fromHome(newer.id, OLD, { key, saved: kept.version, seen: ["a1", sent.id] }))).failed[0].maybe_sent, true);
      composio.fault = undefined;
      assert.ok(inside.feed.unsent(newer.id));
    } else {
      await say({ type: "mail.send", compose: { ...next, base: kept.version }, hold: 0 });
      await desk().outbox.run();
      await settle();
      assert.equal(desk().replies.find(mailbox, "a"), undefined);
    }
    assert.deepEqual(replies(), [NEW, OLD]);
    const revision = mine.drafts.get(saved.draft);
    const deletes = composio.of("GMAIL_DELETE_DRAFT").length;
    mine.messages.splice(mine.messages.indexOf(sent), 1);
    restart(true);
    const old = compose(NEW, { shown: ["a1"] });
    await say({ type: "mail.send", compose: old, hold: 0 });
    await desk().outbox.run();
    await settle();
    assert.deepEqual([replies(), mine.drafts.get(saved.draft), composio.of("GMAIL_DELETE_DRAFT").length,
      sql.exec("SELECT 1 FROM mail_outbox WHERE key = ? AND (tried IS NOT NULL OR state = 'sent')", old.key).toArray().length],
      [[NEW, OLD], revision, deletes, 0]);
    const markers = () => sql.exec("SELECT 1 FROM feed_unsure WHERE item GLOB '!*' OR item GLOB 'approval:*:confirmed'").toArray().length;
    assert.equal(markers(), 0);
    advance(7 * 24 * HOUR);
    inside.feed.unsure("test", "test", Date.now());
    assert.equal(markers(), 0);
  });
}

for (const enabled of [true, false]) test("a later save before confirmation keeps its own lifetime: " + enabled, async (t) => {
  const start = Date.now();
  let now = start;
  t.mock.method(Date, "now", () => now);
  const { saved, home, mine, composio, item, sql, restart, open, mailbox, compose, desk, say, inside, replies } = await homeWithSave(t, enabled);
  assert.equal(saved.version, start);
  if (!enabled) {
    sql.exec("UPDATE feed_saved SET tried = ?, tried_here = NULL", item);
    sql.exec("DELETE FROM feed_unsure WHERE item GLOB 'approval:*'");
  }
  restart(true);
  now += 12 * HOUR;
  await open();
  now += 12 * HOUR;
  const later = await say({ type: "mail.draft.save", compose: compose(OLD, { key: "compose-2", draft: saved.draft }), base: saved.version });
  assert.deepEqual([later.draft, later.version], [saved.draft, now]);
  const revision = mine.drafts.get(later.draft);
  assert.ok(revision);
  restart(true);
  assert.deepEqual((await home()).sent, [item]);
  const rows = () => sql.exec("SELECT item, at, text FROM feed_unsure WHERE item != 'test'").toArray();
  const atConfirmation = rows().map((one: any) => [Number(one.at) - start, Number(one.text) - start]);
  now = start + 30.5 * 24 * HOUR;
  restart(true);
  desk().outbox.next();
  const active = () => desk().replies.find(mailbox, "a");
  const eligible = !!active()?.tried;
  inside.feed.unsure("test", "test", now);
  desk().replies.saving(mailbox, "b", compose(OLD, { thread: "b" }));
  restart(true);
  const kept = active();
  assert.deepEqual([kept?.draft, kept?.version, kept?.text, mine.drafts.get(later.draft), replies(), composio.of("GMAIL_DELETE_DRAFT").length],
    [saved.draft, later.version, OLD, revision, [NEW], 0]);
  assert.deepEqual({ atConfirmation, eligible, afterPrune: !!kept.tried, stored: rows().length, linked: !!desk().replies.row(mailbox, "a").tried },
    { atConfirmation: [], eligible: false, afterPrune: false, stored: 0, linked: false });
});

test("review distinguishes a first reply from another window after history rolls over", async (t) => {
  const start = Date.now();
  let now = start;
  t.mock.method(Date, "now", () => now);
  const scenario = async (recovered: boolean) => {
    now = start;
    const { open, item, composio, compose, say, wire, inside, restart, desk, mine, replies, settle } = await both(t);
    await open();
    const saved = await say({ type: "mail.draft.save", compose: compose(NEW) });
    const sql = inside.feed.sql;
    if (recovered) {
      composio.fault = unclear("lost");
      assert.equal((await say(fromHome(item, NEW, { saved: saved.version }))).failed[0].maybe_sent, true);
      composio.fault = undefined;
      sql.exec("UPDATE feed_saved SET tried = ?, tried_here = NULL", item);
      sql.exec("UPDATE mail_from_home SET id = ?, draft = ?, version = NULL, revision = NULL, unsure = 1", crypto.randomUUID(), saved.draft);
      restart();
      assert.match((await say(fromHome(item, OLD, { saved: saved.version, edited: true }))).failed[0].error, /did go/);
      const copy = mine.messages.findIndex((one) => one.labels.includes("SENT"));
      assert.ok(copy >= 0);
      mine.messages.splice(copy, 1);
      assert.equal(sql.exec("SELECT 1 FROM feed_unsure").toArray().length, 0);
      assert.equal(desk().replies.find(await sha256("ca_work"), "a").tried, undefined);
    }
    now += 20 * 60_000;
    sql.exec(`WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n < 2000)
      INSERT INTO did(id, at, agent, data) SELECT 'other:' || n, ?, 'remy', '{"state":"done","text":"other"}' FROM ids`, now);
    inside.record.prune();
    restart();
    desk().outbox.next();
    const tables = ["feed_saved", "feed_over", "feed_made", "feed_unsure", "feed_hidden", "mail_from_home", "mail_outbox"];
    const mail = compose(NEW, { draft: saved.draft, shown: ["a1"] });
    const state = { mail, messages: mine.messages.slice(), data: tables.map((name) => sql.exec("SELECT * FROM " + name).toArray()) };
    assert.equal(sql.exec("SELECT 1 FROM did WHERE app = 'gmail'").toArray().length, 0);
    const frame = { type: "mail.send", compose: mail, hold: 0 };
    assert.match((await wire(frame)).error, /update remy/i);
    if (!recovered) {
      await say(frame);
      await desk().outbox.run();
      await settle();
      assert.deepEqual([desk().outbox.items()[0].state, replies(), mine.drafts.get(saved.draft)], ["failed", [], saved.opened]);
      await say({ ...frame, compose: { ...mail, base: saved.version, opened: saved.opened } });
    }
    await desk().outbox.run();
    await settle();
    return { state, count: replies().length };
  };
  const first = await scenario(false);
  const again = await scenario(true);
  assert.deepEqual(again.state, first.state);
  assert.deepEqual([first.count, again.count], [1, 1]);
});

for (const via of ["Mail", "Home", "Home alone"]) test("an opened conversation with no save: " + via, async (t) => {
  const start = Date.now();
  let now = start;
  t.mock.method(Date, "now", () => now);
  const scenario = async (again: boolean) => {
    now = start;
    const { open, item, composio, compose, say, wire, inside, restart, desk, mine, replies, settle, sent } = await both(t, via !== "Home alone");
    await open();
    const sql = inside.feed.sql;
    const home = { id: "original-press", ...fromHome(item, NEW, { key: undefined, edited: true }) };
    if (again) {
      composio.fault = unclear("lost");
      await say(home);
      assert.equal(sent.find((one) => one.id === home.id).failed[0].maybe_sent, true);
      composio.fault = undefined;
      restart();
      assert.match((await say(fromHome(item, OLD, { key: undefined }))).failed[0].error, /did go/);
      const copy = mine.messages.findIndex((one) => one.labels.includes("SENT"));
      assert.ok(copy >= 0);
      mine.messages.splice(copy, 1);
    }
    now += 20 * 60_000;
    sql.exec(`WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n < 2000)
      INSERT INTO did(id, at, agent, data) SELECT 'other:' || n, ?, 'remy', '{"state":"done","text":"other"}' FROM ids`, now);
    inside.record.prune();
    restart();
    desk()?.outbox.next();
    const tables = ["feed_saved", "feed_over", "feed_made", "feed_unsure", "feed_hidden", "feed_drafts", ...(desk() ? ["mail_from_home", "mail_outbox"] : [])];
    const frame = via === "Mail" ? { id: "from-mail", type: "mail.send", compose: compose(NEW, { shown: ["a1"] }), hold: 0 } : home;
    const state = { frame, view: await open(), messages: mine.messages.slice(), data: tables.map((name) => sql.exec("SELECT * FROM " + name).toArray()) };
    assert.equal(sql.exec("SELECT 1 FROM did WHERE app = 'gmail'").toArray().length, 0);
    assert.equal(sql.exec("SELECT 1 FROM feed_unsure").toArray().length, 0);
    assert.match((await wire(frame)).error, /update remy/i);
    if (!again) await say(frame);
    await desk()?.outbox.run();
    await settle();
    return { state, count: replies().length };
  };
  const first = await scenario(false);
  const again = await scenario(true);
  assert.deepEqual(again.state, first.state);
  assert.deepEqual([first.count, again.count], [1, 1]);
});

for (const mapped of [true, false]) test(`Home keeps a quoted draft replaced after the final review (mapping: ${mapped})`, async (t) => {
  const { say, mine, composio, replies, out, compose, item, inside } = await both(t);
  const { draft, version } = await say({ type: "mail.draft.save", compose: compose(NEW) });
  const text = NEW + "\n\nOn Fri, Dec 25, 2026 Dana wrote:\n> Can you confirm?";
  mine.get(mine.drafts.get(draft)!)!.text = text;
  if (!mapped) inside.feed.sql.exec("DELETE FROM feed_made");
  composio.fault = (tool) => {
    if (tool === "GMAIL_REPLY_TO_THREAD") mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, body: text, thread_id: "a", recipient_email: "dana@acme.example" });
    return undefined;
  };
  await say(fromHome(item, NEW, { key: "compose-1", saved: version }));
  assert.deepEqual([replies(), out(), mine.drafts.has(draft), composio.of("GMAIL_DELETE_DRAFT").length], [mapped ? [NEW] : [], mapped ? [NEW] : [], true, 0]);
});

for (const mode of ["file", "recipient", "identical", "same ID", "no full", "missing revision", "newer save", "flat full", "preview only", "corrupt", "unchanged"]) {
  test("Check Sent verifies the saved reply separately: " + mode, async (t) => {
    const { say, mine, composio, restart, replies, out, compose, desk, inside } = await both(t);
    const next = compose(NEW, { shown: ["a1"] });
    const { draft, version } = await say({ type: "mail.draft.save", compose: next });
    composio.fault = unclear("lost");
    const box = desk().outbox;
    box.recheckMs = 0;
    await say({ type: "mail.send", compose: { ...next, draft, base: version }, hold: 0 });
    await box.run();
    assert.equal(box.items()[0].state, "unsure");
    if (["file", "recipient", "identical"].includes(mode)) mine.run("GMAIL_UPDATE_DRAFT", {
      draft_id: draft, body: NEW, thread_id: "a", recipient_email: mode === "recipient" ? "sam@acme.example" : next.to[0],
      ...(mode === "file" && { attachment: [{ s3key: "x", name: "a.pdf", mimetype: "application/pdf" }] }),
    });
    const current = mine.drafts.get(draft);
    assert.ok(current);
    if (mode === "same ID") mine.get(current)!.to = "sam@acme.example";
    const run = mine.run.bind(mine);
    t.mock.method(mine, "run", (tool: string, args: Parameters<typeof run>[1]) => {
      const data = run(tool, args) as any;
      if (tool === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" && args.message_id === current) {
        if (mode === "flat full" || mode === "preview only") data.payload = { headers: [] };
        if (mode === "preview only") delete data.messageText;
        if (mode === "corrupt") data.payload = { mimeType: "text/plain", body: { data: "!!" } };
      }
      return data;
    });
    if (mode === "missing revision") inside.feed.sql.exec("DELETE FROM feed_made WHERE draft = ?", draft);
    if (mode === "newer save") inside.feed.sql.exec("UPDATE feed_saved SET version = version + 1 WHERE draft = ?", draft);
    restart();
    composio.fault = (tool, _, args) => mode === "no full" && tool === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" && args.message_id === current ? { status: 503 } : undefined;
    const check = () => say({ type: "mail.outbox", check: next.key });
    const result = await check();
    restart();
    await check();
    await say({ type: "mail.thread", thread: "a", account: work });
    const clean = mode === "unchanged" || mode === "flat full";
    assert.deepEqual([result.items[0].state, replies(), out(), mine.drafts.get(draft), composio.of("GMAIL_DELETE_DRAFT").length],
      ["sent", [NEW], [NEW], clean ? undefined : current, Number(clean)]);
  });
}

for (const keyed of [true, false]) test(`replaying a Home ${keyed ? "compose key" : "request"} after restart waits for the accepted reply to appear in Sent`, async (t) => {
  const { item, say, sent, mine, composio, restart, replies, out } = await both(t);
  const press = async (id = "write-replay") => {
    const start = sent.length;
    await say({ id, ...fromHome(item, NEW, keyed ? {} : { key: undefined }) });
    return sent.slice(start).find((one) => one.id === id);
  };
  const thread = mine.thread.bind(mine);
  const hidden = t.mock.method(mine, "thread", (id: string) => thread(id).filter((one) => !one.labels.includes("SENT")));
  composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? "lost" : undefined;
  assert.equal((await press()).failed[0].maybe_sent, true);
  assert.deepEqual(out(), [NEW]);
  restart();
  composio.fault = undefined;
  const again = await press();
  assert.deepEqual([replies().length, again.sent, again.failed?.[0].maybe_sent], [1, [], true]);
  if (keyed) assert.equal((await press("write-reconnect")).failed?.[0].maybe_sent, true);
  hidden.mock.restore();
  assert.deepEqual((await press()).sent, [item]);
  assert.deepEqual(replies(), [NEW]);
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

for (const change of ["question", "saved and question", "draft", "removed", "mailbox", "unknown", "missing id", "duplicate id", "unrelated Sent without id"]) {
  test(`Home checks the conversation that ruled out an earlier delivery: ${change}`, async (t) => {
    const { save, say, mine, inside, composio, asksAgain, item, row, out, settle } = await both(t);
    const draft = ["saved and question", "draft", "removed"].includes(change) && await save(NEW);
    const over = (await row()).saved_reply?.version;
    composio.fault = unclear({ status: 500 });
    assert.ok((await say(fromHome(item, NEW, { over }))).failed[0].maybe_sent);
    composio.fault = undefined;
    const next = await asksAgain(Date.now()), before = mutations(composio);
    let reads = 0;
    composio.delay = async (tool) => {
      if (tool !== "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" || ++reads !== 2) return;
      if (change === "draft") mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, thread_id: "a", recipient_email: "dana@acme.example", body: NEW });
      else if (change === "removed") mine.run("GMAIL_DELETE_DRAFT", { draft_id: draft });
      else if (change === "mailbox") await inside.mailDesk.desk.forget();
      else if (change === "unknown") throw new Error("offline");
      else if (change === "unrelated Sent without id") mine.add({ id: "", thread: "a", from: mine.address, text: OLD, labels: ["SENT"] });
      else mine.add({ id: change === "missing id" ? "" : change === "duplicate id" ? "a1" : "a3", thread: "a", from: "Dana Wu <dana@acme.example>", subject: "Contract", text: "What about May?", at: Date.now() + 100, labels: ["INBOX", "UNREAD"] });
    };
    const result = await say(fromHome(next.id, NEW, { over }));
    assert.ok(reads >= 2 && result.failed?.length);
    const existing = change === "unrelated Sent without id" ? [OLD] : [];
    assert.deepEqual([result.sent, out(), mutations(composio)], [[], existing, before]);
    if (change.endsWith(" id")) assert.equal(result.failed[0].maybe_sent, true);
    if (!change.endsWith("question")) return;
    assert.ok(result.failed[0].newer.seen.includes("a3"));
    inside.mailChanged("owner");
    await settle();
    const fresh = await row();
    assert.deepEqual((await say(fromHome(fresh.id, NEW, { over, seen: ["a1", "a2", "a3"] }))).sent, [fresh.id]);
    assert.deepEqual(out(), [NEW]);
  });
}

test("an older failed Mail reply keeps the same review outside the outbox frame, on retry and after Undo", async (t) => {
  const { compose, say, inside, composio, mine, settle, out, mailed } = await both(t);
  const saved = await say({ type: "mail.draft.save", compose: compose(NEW) });
  const mail = compose(NEW, { draft: saved.draft, base: saved.version, shown: ["a1"] });
  const send = (compose: unknown) => say({ type: "mail.send", compose, hold: 30_000 });
  const box = inside.mailDesk.desk.outbox;
  const run = async (key: string, due = Date.now() - 5) => {
    inside.feed.sql.exec("UPDATE mail_outbox SET due = ? WHERE key = ?", due, key);
    await box.run();
    await settle();
  };
  await send(mail);
  await run(mail.key, 1);
  inside.feed.sql.exec("UPDATE mail_outbox SET at = at - 10 WHERE key = ?", mail.key);
  for (let i = 0; i < 18; i++) box.hold(compose("x".repeat(40_000), { key: "filler-" + i, thread: undefined }), 30_000);
  const older = box.items().find((item: any) => item.key === mail.key);
  assert.deepEqual([older.state, older.more, older.compose], ["failed", true, undefined]);
  mine.add({ id: "a2", thread: "a", from: "Dana Wu <dana@acme.example>", subject: "Contract", text: "Still sure?", at: Date.now(), labels: ["INBOX"] });
  const before = mutations(composio);
  const { item } = await say({ type: "mail.outbox.item", key: mail.key });
  assert.deepEqual(item.compose.shown, ["a1"]);
  for (const retry of [item.compose, { ...item.compose, shown: undefined }]) {
    await send(retry);
    await run(mail.key);
    assert.equal(box.item(mail.key).state, "failed");
    assert.deepEqual([out(), mutations(composio), mine.drafts.get(saved.draft)], [[], before, saved.opened]);
  }
  const reviewed = { ...item.compose, shown: ["a1", "a2"] };
  await send(reviewed);
  const back = box.item(mail.key).compose;
  await say({ type: "mail.unsend", key: mail.key });
  assert.deepEqual([back.shown, mutations(composio)], [reviewed.shown, before]);
  await send({ ...back, key: "compose-2" });
  await run("compose-2");
  await mailed("compose-2");
  assert.deepEqual(out(), [NEW]);
});

for (const enabled of [false, true]) for (const change of ["incoming", "draft", "unreadable", "none"]) {
  test("Home reviews Gmail after reading an earlier reply: " + JSON.stringify({ enabled, change }), async (t) => {
    const { item, say, mine, composio, asksAgain, replies, out } = await both(t, enabled);
    composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? { status: 503 } : undefined;
    assert.equal((await say(fromHome(item, "Yes"))).failed[0].maybe_sent, true);
    composio.fault = undefined;
    const at = Date.now();
    const other = mine.add({ from: mine.address, thread: "a", to: "dana@acme.example", text: "Other", at, labels: ["SENT"] });
    const next = await asksAgain(at + 10);
    let reads = 0, reviews = 0;
    composio.fault = (tool, _account, args) => {
      if (tool === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" && args.message_id === other.id && args.format === "full" && ++reads === 1) {
        if (change === "incoming") mine.add({ id: "a3", thread: "a", from: "dana@acme.example", text: "Wait", at: at + 20 });
        if (change === "draft") mine.add({ id: "d3", thread: "a", from: mine.address, text: "Not yet", at: at + 20, labels: ["DRAFT"] });
      }
      if (reads && tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" && replies().length === 1) {
        reviews++;
        if (change === "unreadable") return { status: 503 };
      }
    };
    const { sent, failed } = await say(fromHome(next.id, "Yes", { seen: ["a1", "a2"], key: "compose-2" }));
    const safe = change === "none";
    assert.deepEqual([sent, replies(), out(), composio.of("GMAIL_DELETE_DRAFT").length],
      safe ? [[next.id], ["Yes", "Yes"], ["Other", "Yes"], 0] : [[], ["Yes"], ["Other"], 0]);
    assert.equal(reads, 1);
    assert.equal(reviews, safe ? 2 : 1);
    if (change === "incoming") assert.ok(failed[0].newer.seen.includes("a3"));
    if (change === "draft") assert.match(failed[0].error, /unsent draft/);
    if (change === "unreadable") assert.match(failed[0].error, /couldn't be read/);
  });
}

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

test("a reply he sends in Mail while Remy checks whether the last one went is the only one that goes", async (t) => {
  const { say, compose, composio, asksAgain, item, replies } = await both(t);
  composio.fault = unclear({ status: 500 });
  assert.ok((await say(fromHome(item, NEW))).failed[0].maybe_sent);
  composio.fault = undefined;
  const next = await asksAgain(Date.now()), before = composio.calls.length;
  let mail: Promise<any> | undefined;
  composio.delay = (tool) => {
    if (mail || composio.calls.length === before || tool !== "GMAIL_FETCH_MESSAGE_BY_THREAD_ID") return undefined;
    mail = say({ type: "mail.send", compose: compose("Written in Mail", { key: "compose-2" }), hold: 10_000 });
    return mail.then(() => undefined);
  };
  const displaced = await say(fromHome(next.id, NEW));
  assert.equal((await mail).type, "mail.outbox");
  assert.match(displaced.error, /Review this conversation again/);
  assert.deepEqual(replies(), [NEW]);
  const refused = await say(fromHome(next.id, NEW));
  assert.deepEqual([refused.sent, refused.failed[0].error, replies()], [[], "Your reply from Mail is already on its way.", [NEW]]);
});

test("a reply he begins while the last one is on its way is saved beside it, and stays when that one has gone", async (t) => {
  const { save, say, compose, inside, mailed, settle, mine, out } = await both(t);
  const draft = await save(NEW);
  await say({ type: "mail.send", compose: compose(NEW, { draft }), hold: 10_000 });
  const second = await say({ type: "mail.draft.save", compose: compose("And one more thing", { key: "compose-2" }), base: 0 });
  assert.deepEqual([second.changed, second.draft === draft], [undefined, false]);
  inside.mailDesk.desk.outbox.sql.exec("UPDATE mail_outbox SET due = ?", Date.now());
  await inside.mailDesk.desk.outbox.run();
  await reviewAgain(inside, say, out);
  await mailed();
  await settle();
  assert.deepEqual([out(), draftsOf(mine)], [[NEW], ["And one more thing"]]);
});

for (const kind of ["native", "secondary", "tracked"]) test(`only a complete Gmail body authorizes a ${kind} edit or discard`, async (t) => {
  const { say, compose, mine, composio } = await both(t);
  const cc = ["sam@acme.example"], bcc = ["bo@acme.example"];
  if (kind === "secondary") await say({ type: "mail.draft.save", compose: compose(NEW), base: 0 });
  const initial = kind === "tracked" ? OLD : "";
  const draft = kind === "tracked" ? (await say({ type: "mail.draft.save", compose: compose(initial, { cc, bcc }), base: 0 })).draft
    : (mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body: initial, cc, bcc }) as { id: string }).id;
  const opened = mine.drafts.get(draft);
  assert.ok(opened);
  const read = async () => {
    const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
    const message = thread.messages.find((one: { draft?: string }) => one.draft === draft);
    assert.equal(message.id, opened);
    return { message, base: kind === "secondary" ? undefined : thread.saved };
  };
  const save = (base?: number) => say({ type: "mail.draft.save", compose: compose(NEW, { key: "compose-2", draft, opened, cc, bcc }), base });
  const calls = () => ["GMAIL_CREATE_EMAIL_DRAFT", "GMAIL_UPDATE_DRAFT", "GMAIL_DELETE_DRAFT"].map((tool) => composio.of(tool).length);
  const before = calls();
  const seen = await read();
  assert.equal(seen.message.text, initial);
  const run = mine.run.bind(mine);
  const plain = (data: string) => ({ mimeType: "text/plain", body: { data } });
  for (const payload of [{}, plain("!"), plain("_w"), { mimeType: "text/plain", body: {} },
    { mimeType: "multipart/alternative", parts: [plain(""), { mimeType: "text/html", body: { data: "!" } }] }]) {
    const broken = (one: { messageId: string }) => one.messageId === opened ? { ...one, cc: cc[0], bcc: bcc[0], payload } : one;
    mine.run = (tool, args) => {
      const result = run(tool, args);
      if (tool === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID") return broken(result as { messageId: string });
      if (tool !== "GMAIL_FETCH_MESSAGE_BY_THREAD_ID") return result;
      return { messages: (result as { messages: { messageId: string }[] }).messages.map(broken) };
    };
    const { message, base } = await read();
    assert.deepEqual([message.more, message.text, message.html], [true, undefined, undefined]);
    assert.equal((await say({ type: "mail.body", account: work, message: opened })).type, "error");
    assert.equal((await save(base)).type, "error");
    assert.equal((await say({ type: "mail.draft.discard", account: work, draft, opened })).type, "error");
    assert.deepEqual([calls(), mine.drafts.get(draft)], [before, opened]);
  }
  mine.run = run;
  const whole = await read();
  assert.equal(whole.message.text, initial);
  const saved = await save(whole.base);
  assert.ok(saved.opened && saved.opened !== opened);
  assert.deepEqual([saved.draft, saved.opened, calls()], [draft, mine.drafts.get(draft), [before[0], 1, 0]]);
  const next = mine.get(saved.opened)!;
  assert.deepEqual([next.text, next.cc, next.bcc], [NEW, cc[0], bcc[0]]);
});

test("an earlier save for the same composer cannot redirect a reviewed reply update", async (t) => {
  const { say, compose, composio, mine } = await both(t);
  const save = (text: string, extra: Record<string, unknown>) => say({ type: "mail.draft.save", compose: compose(text, extra) });
  const first = await save(OLD, {});
  const next = await save(NEW, { key: "compose-2" });
  assert.ok(first.draft && next.draft && next.opened && first.draft !== next.draft);
  mine.run("GMAIL_UPDATE_DRAFT", { draft_id: first.draft, thread_id: "a", recipient_email: "dana@acme.example", body: OLD });
  const changed = mine.drafts.get(first.draft);
  assert.ok(changed && changed !== first.opened);
  const edited = await save("A final edit", { draft: next.draft, opened: next.opened });
  assert.deepEqual(composio.of("GMAIL_UPDATE_DRAFT").map(({ args }) => args.draft_id), [next.draft]);
  assert.deepEqual([edited.draft, edited.opened, mine.drafts.get(first.draft)], [next.draft, mine.drafts.get(next.draft), changed]);
});

test("discarding the primary cannot authorize a stale save to the remaining draft", async (t) => {
  const { say, compose, mine, composio, inside } = await both(t);
  const mail = { thread_id: "a", recipient_email: "lawyer@law.example", body: "To the lawyer" };
  const { id: draft } = mine.run("GMAIL_CREATE_EMAIL_DRAFT", mail);
  const primary = await say({ type: "mail.draft.save", compose: compose(NEW), base: 0 });
  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  const first = thread.messages.find((one: { draft?: string }) => one.draft === draft).id;
  assert.equal((await say({ type: "mail.draft.discard", account: work, draft: primary.draft, opened: primary.opened })).type, "ok");
  assert.equal(inside.feed.sql.exec("SELECT 1 FROM feed_saved").toArray().length, 0);
  mine.run("GMAIL_UPDATE_DRAFT", { ...mail, draft_id: draft });
  const second = mine.drafts.get(draft);
  assert.ok(second && second !== first);
  const save = (opened?: string, base?: number) => say({ type: "mail.draft.save", compose: compose("Again", { key: "compose-2", to: [mail.recipient_email], draft, opened }), base });
  for (const base of [undefined, primary.version]) for (const opened of [undefined, first]) assert.equal((await save(opened, base)).type, "error");
  assert.deepEqual([mine.drafts.get(draft), composio.of("GMAIL_UPDATE_DRAFT").length, composio.of("GMAIL_CREATE_EMAIL_DRAFT").length], [second, 0, 1]);
  const { message } = await say({ type: "mail.body", account: work, message: second });
  assert.deepEqual([message.id, message.text], [second, mail.body]);
  const saved = await save(message.id);
  assert.ok(saved.opened && saved.opened !== second);
  assert.deepEqual([saved.draft, saved.opened, composio.of("GMAIL_UPDATE_DRAFT").length], [draft, mine.drafts.get(draft), 1]);
});

test("a second reply needs its own reviewed revision on every save, even with identical words", async (t) => {
  const { say, compose, mine, composio, row } = await both(t);
  const mail = { thread_id: "a", recipient_email: "lawyer@law.example", body: "To the lawyer" };
  mine.run("GMAIL_CREATE_EMAIL_DRAFT", mail);
  const [draft, first] = [...mine.drafts][0];
  const primary = await say({ type: "mail.draft.save", compose: compose(NEW), base: 0 });
  const read = async () => (await say({ type: "mail.thread", account: work, thread: "a" })).thread.messages.find((one: { draft?: string }) => one.draft === draft);
  const save = (opened?: string, text = "Again") => say({ type: "mail.draft.save", compose: compose(text, { key: "compose-2", to: [mail.recipient_email], draft, opened }) });
  assert.equal((await read()).id, first);
  mine.run("GMAIL_UPDATE_DRAFT", { ...mail, draft_id: draft });
  const second = mine.drafts.get(draft);
  assert.ok(second && second !== first);
  for (const stale of [first, undefined, primary.opened]) assert.equal((await save(stale)).type, "error");
  assert.deepEqual([mine.drafts.get(draft), composio.of("GMAIL_UPDATE_DRAFT").length, composio.of("GMAIL_CREATE_EMAIL_DRAFT").length], [second, 0, 1]);
  assert.equal((await read()).id, second);
  mine.whole = false;
  assert.equal((await save(second)).type, "error");
  mine.whole = true;
  assert.equal(composio.of("GMAIL_UPDATE_DRAFT").length, 0);
  const saved = await save(second);
  assert.ok(saved.opened && saved.opened !== second);
  assert.deepEqual([saved.draft, saved.opened, saved.version], [draft, mine.drafts.get(draft), undefined]);
  const run = mine.run.bind(mine);
  mine.run = (tool, args) => {
    const result = run(tool, args);
    return tool === "GMAIL_UPDATE_DRAFT" ? { id: args.draft_id } : result;
  };
  const next = await save(saved.opened, "Once more");
  assert.deepEqual([next.draft, next.opened], [draft, undefined]);
  assert.equal((await save(saved.opened)).type, "error");
  assert.deepEqual([composio.of("GMAIL_UPDATE_DRAFT").length, draftsOf(mine).sort()], [2, [NEW, "Once more"].sort()]);
  assert.deepEqual([mine.drafts.get(primary.draft), (await row()).draft, (await row()).saved_reply.version], [primary.opened, NEW, primary.version]);
});

test("of several drafts in a conversation Mail hears which one Home shows, and saving another leaves that one be", async (t) => {
  const { say, compose, mine, row } = await both(t);
  mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "lawyer@law.example", body: "To the lawyer" });
  const lawyer = [...mine.drafts.keys()][0];
  const { draft, version } = await say({ type: "mail.draft.save", compose: compose(NEW), base: 0 });
  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  assert.deepEqual([thread.saved, thread.saved_draft], [version, draft]);
  const opened = thread.messages.find((one: { draft?: string }) => one.draft === lawyer).id;
  assert.equal((await say({ type: "mail.draft.save", compose: compose("To the lawyer again", { key: "compose-2", to: ["lawyer@law.example"], draft: lawyer, opened }) })).draft, lawyer);
  assert.deepEqual([(await row()).draft, (await row()).saved_reply.version, draftsOf(mine).sort()], [NEW, version, [NEW, "To the lawyer again"].sort()]);
  assert.ok((await say({ type: "mail.draft.save", compose: compose(OLD, { key: "compose-3", draft }), base: version - 1 })).changed);
});

test("sending an old copy leaves the words he has since put in its draft in Gmail", async (t) => {
  const { say, compose, mine, settle, mailed, out, inside, composio } = await both(t);
  const { draft, version } = await say({ type: "mail.draft.save", compose: compose(OLD), base: 0 });
  mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, thread_id: "a", recipient_email: "dana@acme.example", body: NEW });
  await say({ type: "mail.send", compose: compose(OLD, { draft, base: version }), hold: 0 });
  const failed = () => inside.mailDesk.desk.outbox.item("compose-1");
  await until(() => failed().state === "failed");
  const revision = mine.drafts.get(draft);
  assert.deepEqual([failed().compose.text, out(), draftsOf(mine), ...mutations(composio)], [OLD, [], [NEW], 0, 0, 0, 0]);
  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  const current = thread.messages.find((one: any) => one.draft === draft);
  assert.deepEqual([current.id, current.text], [revision, NEW]);
  await say({ type: "mail.send", compose: failed().compose, hold: 0 });
  await until(() => failed().state === "failed");
  assert.deepEqual([mine.drafts.get(draft), ...mutations(composio)], [revision, 0, 0, 0, 0]);
  await say({ type: "mail.outbox.clear", key: "compose-1" });
  await say({ type: "mail.send", compose: compose(current.text, { key: "compose-2", draft, base: thread.saved, opened: current.id }), hold: 0 });
  await mailed("compose-2");
  await settle();
  assert.deepEqual([out(), mine.drafts.get(draft), ...mutations(composio)], [[NEW], revision, 1, 0, 0, 0]);
});

for (const role of ["primary", "secondary", "native"]) for (const save of [false, true]) {
  for (const mode of ["same", "none", "before", "after", "reordered", "replaced", "renamed", "type", "size", "extra", "unread", "to", "bcc", "words"]) {
    test(`kept reply verifies every original file (${role}, save: ${save}, ${mode})`, async (t) => {
      const { say, compose, mine, composio, inside, settle, out } = await both(t);
      const files = (mode === "none" ? ["a"] : ["a", "b"]).map((key) => ({ key, name: key + ".pdf", mime: "application/pdf", size: 10 }));
      const primary = role !== "native" && await say({ type: "mail.draft.save", compose: compose(OLD, { key: "compose-2", files }), base: 0 });
      const other = mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body: OLD,
        attachment: files.map(({ key, name, mime }) => ({ s3key: key, name, mimetype: mime })) });
      const draft = role === "primary" ? primary.draft : other.id, untouched = role === "primary" ? other.id : primary?.draft;
      const before = mine.drafts.get(untouched);
      const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
      const message = thread.messages.find((one: any) => one.draft === draft);
      const base = role === "secondary" ? undefined : thread.saved;
      const mail = compose(NEW, { draft, opened: message.id, draft_files: true, opened_kept: message.files, shown: thread.seen,
        opened_people: { to: ["dana@acme.example"], bcc: [] }, bcc: ["pat@acme.example"], base });
      const target = () => mine.get(mine.drafts.get(draft)!)!;
      const early = mode === "none" || mode === "before";
      if (early) target().files!.pop();
      const run = mine.run.bind(mine);
      mine.run = (tool, args) => {
        const result = run(tool, args);
        if (tool === "GMAIL_UPDATE_DRAFT") {
          if (mode === "to") target().to = "other@acme.example";
          if (mode === "bcc") target().bcc = "pat@acme.example, other@acme.example";
          if (mode === "words") target().text = "Changed";
          const list = target().files!;
          if (mode === "after") list.pop();
          if (mode === "reordered") list.reverse();
          if (mode === "replaced") list[0].id = "different";
          if (mode === "renamed") list[0].name = "new.pdf";
          if (mode === "type") list[0].mime = "text/plain";
          if (mode === "size") list[0].size = 99;
          if (mode === "extra") list.push({ ...list[0], id: "third" });
          if (mode === "unread") composio.fault = (tool) => tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" ? { status: 404 } : undefined;
        }
        return result;
      };
      const valid = mode === "same", sent = valid && !save;
      if (!save) {
        assert.ok((await say({ type: "mail.send", compose: mail, hold: 30_000 })).error);
        assert.equal(composio.of("GMAIL_UPDATE_DRAFT").length, 0);
      }
      const answer = await say({ type: "mail.draft.save", compose: mail, base });
      if (valid) assert.deepEqual([answer.draft, answer.opened], [draft, mine.drafts.get(draft)]);
      else assert.ok(answer.error);
      if (sent) {
        const box = inside.mailDesk.desk.outbox;
        const reviewed = { ...mail, base: answer.version, opened: answer.opened, opened_people: { to: mail.to, bcc: ["pat@acme.example"] } };
        await say({ type: "mail.send", compose: reviewed, hold: 30_000 });
        assert.match(box.item(mail.key).compose.opened_kept, /^[a-f0-9]{64}$/);
        inside.feed.sql.exec("UPDATE mail_outbox SET due = ?", Date.now() - 5);
        await box.run();
        await settle();
        assert.equal(box.item(mail.key).state, "sent");
      }
      assert.deepEqual([out(), mine.drafts.has(draft), mine.drafts.get(untouched)], [sent ? [NEW] : [], !sent, before]);
      assert.deepEqual([composio.of("GMAIL_UPDATE_DRAFT").length, composio.of("GMAIL_SEND_DRAFT").length, composio.of("GMAIL_DELETE_DRAFT").length], [early ? 0 : 1, Number(sent), 0]);
      if (mode === "to" || mode === "bcc" || mode === "words") {
        const left = target();
        assert.deepEqual([left.to, left.bcc, left.text, left.files?.map((one) => one.name)], [
          mode === "to" ? "other@acme.example" : "dana@acme.example", mode === "bcc" ? "pat@acme.example, other@acme.example" : "pat@acme.example",
          mode === "words" ? "Changed" : NEW, ["a.pdf", "b.pdf"],
        ]);
      }
      if (valid) {
        const final = sent ? mine.messages.find((one) => one.labels.includes("SENT"))! : target();
        assert.deepEqual([final.text, final.to, final.bcc, final.files?.map(({ id, name }) => [id, name])], [NEW, "dana@acme.example", "pat@acme.example", [["a", "a.pdf"], ["b", "b.pdf"]]]);
      }
    });
  }
}

for (const secondary of [false, true]) for (const during of ["nothing", "incoming", "edited", "missing", "receipt", "approval"]) test(`kept reply checks the saved revision after updating it (${secondary}, ${during})`, async (t) => {
  const { say, compose, mine, composio, inside, mailed, out, settle } = await both(t);
  const files = [{ key: "k", name: "a.pdf", mime: "application/pdf", size: 5 }];
  const primary = await say({ type: "mail.draft.save", compose: compose(OLD, { key: "compose-2", files }), base: 0 });
  const other = mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body: OLD, attachment: { s3key: "k", name: "a.pdf", mimetype: "application/pdf" } }) as { id: string };
  const draft = secondary ? other.id : primary.draft, untouched = secondary ? primary.draft : other.id;
  const opened = mine.drafts.get(draft), before = mine.drafts.get(untouched);
  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  assert.deepEqual(thread.seen, ["a1"]);
  const run = mine.run.bind(mine);
  mine.run = (tool, args) => {
    const answer = run(tool, args);
    if (tool === "GMAIL_UPDATE_DRAFT") {
      if (during === "receipt") return { id: draft };
      if (during === "edited") run(tool, { ...args, body: "Phone" });
      if (during === "missing") run("GMAIL_DELETE_DRAFT", { draft_id: draft });
    }
    return answer;
  };
  composio.delay = async (tool) => {
    if (tool === "GMAIL_UPDATE_DRAFT" && during === "incoming") mine.add({ id: "a2", thread: "a", from: "dana@acme.example", subject: "Contract", text: "Wait", at: Date.now(), labels: ["INBOX"] });
    if (during === "approval" && tool === "GMAIL_LIST_DRAFTS" && mine.drafts.get(draft) !== opened) inside.mailDesk.desk.revision++;
  };
  const base = secondary ? undefined : primary.version;
  const edit = compose(NEW, { draft, opened, draft_files: true, opened_cc: [], shown: thread.seen, base });
  assert.ok((await say({ type: "mail.send", compose: edit, hold: 0 })).error);
  assert.deepEqual(mutations(composio), [0, 0, 0, 0]);
  const ack = await say({ type: "mail.draft.save", compose: edit, base });
  if (during === "nothing") {
    assert.deepEqual([ack.draft, ack.opened], [draft, mine.drafts.get(draft)]);
    await say({ type: "mail.send", compose: { ...edit, opened: ack.opened, base: ack.version }, hold: 0 });
    await mailed();
  } else if (during !== "incoming") assert.ok(ack.error || ack.changed);
  else assert.ok(ack.error || ack.changed || ack.opened === mine.drafts.get(draft));
  await settle();
  assert.equal(mine.drafts.get(untouched), before);
  assert.deepEqual(mutations(composio), [0, 1, during === "nothing" ? 1 : 0, 0]);
  assert.deepEqual(out(), during === "nothing" ? [NEW] : []);
  const saved = mine.messages.find((one) => during === "nothing" ? one.labels.includes("SENT") : one.id === mine.drafts.get(draft));
  assert.equal(saved?.text, during === "missing" ? undefined : during === "edited" ? "Phone" : NEW);
  if (saved) assert.deepEqual([saved.to, saved.files?.map((one) => one.name)], ["dana@acme.example", ["a.pdf"]]);
});

for (const changed of [false, true]) test(`Mail sends kept files only from the reviewed Gmail revision (changed: ${changed})`, async (t) => {
  const { say, compose, mine, sent, composio, settle, mailed, out } = await both(t);
  const files = [{ key: "k", name: "a.pdf", mime: "application/pdf", size: 5 }];
  const { draft, version } = await say({ type: "mail.draft.save", compose: compose(OLD, { files }), base: 0 });
  if (changed) mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, thread_id: "a", recipient_email: "dana@acme.example", body: OLD, attachment: { s3key: "x", name: "b.pdf", mimetype: "application/pdf" } });
  const revision = mine.drafts.get(draft);
  assert.ok(revision);
  await say({ type: "mail.send", compose: compose(OLD, { draft, draft_files: true, base: version }), hold: 0 });
  if (changed) await until(() => sent.some((one) => one.type === "mail.outbox" && one.items?.some((it: any) => it.state === "failed")));
  else await mailed();
  await settle();
  assert.deepEqual([out(), mine.drafts.get(draft), composio.of("GMAIL_UPDATE_DRAFT").length, composio.of("GMAIL_SEND_DRAFT").length, composio.of("GMAIL_DELETE_DRAFT").length],
    changed ? [[], revision, 0, 0, 0] : [[OLD], undefined, 0, 1, 0]);
});

test("an old copy that would go with the draft's files isn't sent over newer words in it", async (t) => {
  for (const where of ["window", "gmail"]) {
    const { say, compose, mine, composio, settle, out } = await both(t);
    const { draft, version } = await say({ type: "mail.draft.save", compose: compose(OLD, { files: [{ key: "k", name: "a.pdf", mime: "application/pdf", size: 5 }] }), base: 0 });
    if (where === "window") await say({ type: "mail.draft.save", compose: compose(NEW, { key: "compose-2", draft, draft_files: true }), base: version });
    else mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, thread_id: "a", recipient_email: "dana@acme.example", body: NEW });
    const refused = await say({ type: "mail.send", compose: compose("Older still", { key: "compose-3", draft, draft_files: true, base: version }), hold: 0 });
    assert.ok(refused.error);
    await settle();
    assert.equal(composio.of("GMAIL_SEND_DRAFT").length, 0);
    assert.deepEqual([out(), draftsOf(mine)], [[], [NEW]]);
  }
});

test("a draft of his own he discarded can't be sent from a window that was away, but what he has rewritten can", async (t) => {
  for (const thread of [undefined, "a"]) {
    const { say, compose, mine, mailed, said, out } = await both(t);
    if (thread) mine.run("GMAIL_CREATE_EMAIL_DRAFT", { thread_id: "a", recipient_email: "dana@acme.example", body: NEW });
    const mail = compose(NEW, { thread });
    const draft = thread ? [...mine.drafts.keys()][0] : (await say({ type: "mail.draft.save", compose: mail })).draft;
    await say({ type: "mail.draft.discard", account: work, draft, opened: mine.drafts.get(draft) });
    assert.equal(said("mail.replied").at(-1).draft, draft);
    for (const type of ["mail.send", "mail.draft.save"]) assert.match((await say({ type, compose: { ...mail, draft }, hold: 0 })).error, /You discarded this draft/);
    assert.deepEqual(draftsOf(mine), []);
    await say({ type: "mail.send", compose: { ...mail, text: "Something else", draft }, hold: 0 });
    await mailed();
    assert.deepEqual(out(), ["Something else"]);
  }
});

for (const other of [false, true]) test("one later standalone copy with no earlier Home send: " + other, async (t) => {
  let now = Math.floor(Date.now() / 1000) * 1000;
  t.mock.method(Date, "now", () => now);
  const { say, mine, open, restart, compose, inside, desk, composio, settle, replies } = await both(t, false);
  await open();
  const mail = compose("Noon?", { key: "standalone-1", thread: undefined });
  if (other) inside.feed.unsure("approval:another", await sha256(JSON.stringify(["ca_other", "a", mail.to[0], mail.text])), now);
  restart(true);
  now += 500;
  const { draft, opened } = await say({ type: "mail.draft.save", compose: mail });
  assert.equal(opened, "m1");
  const run = mine.run.bind(mine);
  let hidden = true;
  t.mock.method(mine, "run", (tool: string, args: Parameters<typeof run>[1]) => {
    const data = run(tool, args) as any;
    if (tool === "GMAIL_SEND_EMAIL") {
      now += 1500;
      const copy = mine.get(data.id)!;
      copy.thread = data.threadId = "a";
      copy.at = now;
    }
    if (hidden && data?.messages) data.messages = data.messages.filter((one: any) => !one.labelIds.includes("SENT"));
    for (const one of data?.messages ?? [data]) if (one?.labelIds?.includes("SENT")) one.messageTimestamp = Math.floor(Date.parse(one.messageTimestamp) / 1000);
    return data;
  });
  composio.fault = (tool) => tool === "GMAIL_SEND_EMAIL" ? "lost" : undefined;
  desk().outbox.recheckMs = 0;
  await say({ type: "mail.send", compose: { ...mail, draft, opened }, hold: 0 });
  await desk().outbox.run();
  await settle();
  assert.deepEqual([desk().outbox.items()[0].state, mine.drafts.get(draft), composio.of("GMAIL_DELETE_DRAFT").length], ["unsure", opened, 0]);
  restart(true);
  hidden = false;
  composio.fault = undefined;
  for (let i = 0; i < 2; i++) assert.equal((await say({ type: "mail.outbox", check: mail.key })).items[0].state, "sent");
  await settle();
  assert.deepEqual([mine.drafts.get(draft), replies().length, composio.of("GMAIL_SEND_EMAIL").length, composio.of("GMAIL_DELETE_DRAFT").length], [undefined, 0, 1, 1]);
});

for (const missing of ["hold", "sender", "incoming", "none"]) test("a second Mail check of the same Home send needs the original question: " + missing, async (t) => {
  const { restart, open, item, say, mine, desk, compose, inside, composio, replies, said } = await both(t, false);
  await open();
  const thread = mine.thread.bind(mine);
  const hidden = t.mock.method(mine, "thread", (id: string) => thread(id).filter((one) => !one.labels.includes("SENT")));
  composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? "lost" : undefined;
  assert.equal((await say(fromHome(item, NEW))).failed[0].maybe_sent, true);
  composio.fault = undefined;
  restart(true);
  for (const key of ["compose-1", "compose-2"]) {
    await say({ type: "mail.send", compose: compose(NEW, { key, shown: ["a1"] }), hold: 0 });
    await desk().outbox.run();
  }
  hidden.mock.restore();
  const check = async (check: string) => (await say({ type: "mail.outbox", check })).items.find((one: any) => one.key === check).state;
  assert.equal(await check("compose-1"), "sent");
  assert.ok(inside.feed.unsent(item));
  if (missing === "hold") inside.feed.sure(item);
  if (missing === "sender") mine.get("a1")!.from = "Pat <pat@example.org>";
  if (missing === "incoming") mine.messages.splice(mine.messages.indexOf(mine.get("a1")!), 1);
  restart(true);
  assert.equal(await check("compose-2"), missing === "none" ? "sent" : "unsure");
  assert.deepEqual([replies(), said("mail.replied").length, composio.of("GMAIL_DELETE_DRAFT").length], [[NEW], 0, 0]);
});

for (const enabled of [false, true]) for (const evict of [false, true]) test("one rounded Home copy with an unresolved second send: " + JSON.stringify({ enabled, evict }), async (t) => {
  let now = Math.floor(Date.now() / 1000) * 1000;
  t.mock.method(Date, "now", () => now);
  const { inside, say, item, open, mine, replies, composio, restart, out, said } = await both(t, enabled);
  await open();
  const press = (key: string) => say(fromHome(item, NEW, { key: "compose-" + key }));
  assert.deepEqual((await press("A")).sent, [item]);
  const sql = inside.feed.sql;
  assert.equal(sql.exec("SELECT 1 FROM feed_unsure").toArray().length, 0);
  now += 500;
  if (evict) {
    sql.exec(`WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n < 2000)
      INSERT INTO did(id, at, agent, data) SELECT 'noise:' || n, ?, 'remy', '{"state":"done","text":"other"}' FROM ids`, now);
    inside.record.prune();
    assert.equal(sql.exec("SELECT 1 FROM did WHERE app = 'gmail'").toArray().length, 0);
  }
  const run = mine.run.bind(mine);
  let hidden = true;
  t.mock.method(mine, "run", (tool: string, args: Parameters<typeof run>[1]) => {
    const data = run(tool, args) as any;
    if (hidden && data?.messages) data.messages = data.messages.filter((one: any) => !one.labelIds.includes("SENT"));
    for (const one of data?.messages ?? [data]) if (one?.labelIds?.includes("SENT") && one.messageTimestamp) one.messageTimestamp = Math.floor(Date.parse(one.messageTimestamp) / 1000);
    return data;
  });
  composio.fault = (tool) => {
    if (tool !== "GMAIL_REPLY_TO_THREAD") return;
    hidden = false;
    return { status: 503 };
  };
  assert.equal((await press("B")).failed[0].maybe_sent, true);
  const pending = inside.feed.unsent(item);
  assert.ok(pending);
  composio.fault = undefined;
  for (const key of ["B", "C"]) {
    restart(enabled);
    const result = await press(key);
    assert.deepEqual([result.sent, result.failed[0].maybe_sent, inside.feed.unsent(item)], [[], true, pending]);
  }
  assert.deepEqual([replies(), out(), said("mail.replied").length, composio.of("GMAIL_DELETE_DRAFT").length], [[NEW, NEW], [NEW], Number(enabled), 0]);
});

test("with Mail off an earlier key and a third key cannot be distinguished after confirmation", async (t) => {
  const start = Math.floor(Date.now() / 1000) * 1000;
  let now = start;
  t.mock.method(Date, "now", () => now);
  const run = async (key: string) => {
    now = start;
    const { open, item, say, inside, composio, mine, restart, said, replies, out } = await both(t, false);
    await open();
    const frame = (name: string) => fromHome(item, NEW, { key: "compose-" + name });
    assert.deepEqual((await say(frame(key))).sent, [item]);
    const sql = inside.feed.sql;
    assert.equal(sql.exec("SELECT 1 FROM feed_unsure").toArray().length, 0);
    const thread = mine.thread.bind(mine);
    const hide = t.mock.method(mine, "thread", (id: string) => thread(id).filter((one) => !one.labels.includes("SENT")));
    now += 500;
    composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? { status: 503 } : undefined;
    assert.equal((await say(frame("B"))).failed[0].maybe_sent, true);
    hide.mock.restore();
    composio.fault = undefined;
    restart();
    const pending = inside.feed.unsent(item);
    assert.ok(pending);
    const state = {
      request: frame("A"),
      prior: sql.exec("SELECT id, at, key, data FROM did WHERE app = 'gmail' ORDER BY id").toArray(),
      rows: ["feed_saved", "feed_hidden", "feed_unsure", "feed_drafts"].map((name) => sql.exec("SELECT * FROM " + name).toArray()),
      conversation: mine.run("GMAIL_FETCH_MESSAGE_BY_THREAD_ID", { thread_id: "a" }),
    };
    assert.equal(sql.exec("SELECT 1 FROM sqlite_master WHERE name IN ('mail_outbox', 'mail_from_home')").toArray().length, 0);
    const result = await say(state.request);
    assert.deepEqual([result.sent, result.failed[0].maybe_sent], [[], true]);
    assert.deepEqual(inside.feed.unsent(item), pending);
    assert.deepEqual([replies(), out(), said("mail.replied").length, composio.of("GMAIL_DELETE_DRAFT").length], [[NEW, NEW], [NEW], 0, 0]);
    return state;
  };
  assert.deepEqual(await run("A"), await run("C"));
});

for (const mail of [false, true]) for (const again of [false, true]) test("Mark done does not authorize a Gmail reply: " + JSON.stringify({ mail, again }), async (t) => {
  const { item, open, wire, mine, restart, inside, replies, out, composio } = await both(t, mail);
  await open();
  const reply = { item, text: NEW, seen: ["a1"] };
  const legacy = { type: "feed.send", replies: [reply] };
  const prepare = async () => {
    const { review } = await wire({ type: "feed.review", reply });
    assert.deepEqual([review.from, review.to, review.messages.map((one: any) => one.id)], ["kay@work.example", ["dana@acme.example"], ["a1"]]);
    return { type: "feed.submit", replies: [{ ...reply, ticket: review.ticket }] };
  };
  const old = await prepare();
  assert.deepEqual(replies(), []);
  if (again) {
    assert.deepEqual((await wire(old)).sent, [item]);
    const copy = mine.messages.findIndex((one) => one.labels.includes("SENT"));
    assert.ok(copy >= 0);
    mine.messages.splice(copy, 1);
  } else await wire({ type: "feed.act", action: "done", item });
  const sql = inside.feed.sql;
  sql.exec(`WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n < 2000)
    INSERT INTO did(id, at, agent, data) SELECT 'noise:' || n, ?, 'remy', '{"state":"done","text":"other"}' FROM ids`, Date.now() + 1);
  inside.record.prune();
  restart();
  assert.equal(sql.exec("SELECT 1 FROM did WHERE app = 'gmail'").toArray().length, 0);
  assert.match((await wire(legacy)).error, /update remy/i);
  assert.equal((await wire(old)).type, "error");
  assert.deepEqual(replies(), again ? [NEW] : []);
  if (!again) {
    const fresh = await prepare();
    assert.deepEqual((await wire(fresh)).sent, [item]);
    assert.equal((await wire(fresh)).type, "error");
  }
  assert.deepEqual([replies(), out(), composio.of("GMAIL_DELETE_DRAFT").length], [[NEW], again ? [] : [NEW], 0]);
});

for (const reason of ["text", "recipient", "files", "cancel", "incoming", "restart", "undo", "other view"]) test("a Mail review cannot be reused after " + reason, async (t) => {
  const { item, open, wire, compose, desk, mine, restart, replies, composio } = await both(t);
  await open();
  const mail = compose(NEW, { shown: ["a1"] });
  const { review } = await wire({ type: "mail.review", compose: mail });
  assert.ok(review.ticket);
  assert.deepEqual(replies(), []);
  const frame = { type: "mail.submit", compose: mail, ticket: review.ticket, hold: 0 };
  if (reason === "undo" || reason === "restart") {
    await wire({ ...frame, hold: 5000 });
    assert.equal(desk().outbox.items()[0].state, "held");
    if (reason === "undo") await wire({ type: "mail.unsend", key: mail.key });
    restart();
    assert.equal(desk().outbox.items().some((one: any) => one.state === "held"), false);
  } else if (reason === "cancel") await wire({ type: "mail.review.cancel", ticket: review.ticket });
  else if (reason === "incoming") {
    mine.add({ id: "a2", thread: "a", from: "Dana Wu <dana@acme.example>", text: "Wait", at: Date.now(), labels: ["INBOX"] });
    await wire(frame);
    await desk().outbox.run();
  } else if (reason === "other view") {
    const reply = { item, text: OLD };
    await wire({ type: "feed.review", reply });
  } else {
    const change = reason === "files" ? { files: [{ key: "new", mime: "text/plain", name: "note.txt", size: 42 }] } : reason === "text" ? { text: OLD } : { to: ["pat@example.org"] };
    assert.equal((await wire({ ...frame, compose: { ...mail, ...change } })).type, "error");
  }
  assert.equal((await wire(frame)).type, "error");
  await desk().outbox.run();
  assert.deepEqual([replies(), composio.of("GMAIL_DELETE_DRAFT").length], [[], 0]);
});

for (const change of ["expiry", "replacement", "other socket", "competing send", "cancel"]) test("Gmail review stays with its original live session: " + change, async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const { item, open, wire, second, replace, replies, out, composio } = await both(t);
  await open();
  const reply = { item, text: NEW, seen: ["a1"] };
  const { review } = await wire({ type: "feed.review", reply });
  assert.equal(review.from, "kay@work.example");
  const frame = { type: "feed.submit", replies: [{ ...reply, ticket: review.ticket }] };
  if (change === "expiry") now += 300_000;
  if (change === "replacement") replace();
  if (change === "other socket") {
    assert.equal((await second(frame)).type, "error");
    assert.deepEqual(replies(), []);
    assert.deepEqual((await wire(frame)).sent, [item]);
  }
  if (change === "competing send") {
    const next = await second({ type: "feed.review", reply });
    assert.deepEqual((await second({ type: "feed.submit", replies: [{ ...reply, ticket: next.review.ticket }] })).sent, [item]);
  }
  if (change === "cancel") await wire({ type: "feed.review.cancel", ticket: review.ticket });
  assert.equal((await wire(frame)).type, "error");
  const sent = change === "competing send" || change === "other socket" ? [NEW] : [];
  assert.deepEqual([replies(), out(), composio.of("GMAIL_DELETE_DRAFT").length], [sent, sent, 0]);
});

for (const change of ["none", "file", "incoming during file check"]) test("reviewing Gmail's attached draft never rewrites it; changed: " + change, async (t) => {
  const changed = change !== "none";
  const { compose, wire, mine, desk, out, composio } = await both(t);
  const draft = "r-kept";
  const file = { id: "f1", name: "Lease.pdf", mime: "application/pdf", size: 10 };
  const version = mine.add({ id: "d1", thread: "a", subject: "Re: Contract", from: mine.address, to: "dana@acme.example", labels: ["DRAFT"], text: NEW, files: [file], at: Date.now() });
  mine.drafts.set(draft, version.id);
  const mail = compose(NEW, { draft, draft_files: true, shown: ["a1"] });
  const old = await wire({ type: "mail.review", compose: mail });
  assert.match(old.error, /Update Remy.*Check Sent/);
  const { review } = await wire({ type: "mail.review", compose: mail, draftHeaders: true });
  assert.deepEqual(review.files, [file]);
  assert.equal(composio.of("GMAIL_SEND_DRAFT").length, 0);
  if (change === "file") version.files = [{ ...file, id: "f2" }];
  if (change === "incoming during file check") composio.fault = (tool, _account, args) => {
    if (tool === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" && args.message_id === "d1" && !mine.get("a2")) {
      mine.add({ id: "a2", thread: "a", from: "dana@acme.example", text: "Wait", at: Date.now(), labels: ["INBOX"] });
    }
    return undefined;
  };
  const frame = { type: "mail.submit", ticket: review.ticket, compose: mail, hold: 0 };
  await wire(frame);
  await desk().outbox.run();
  assert.equal((await wire(frame)).type, "error");
  if (change === "incoming during file check") assert.ok(mine.get("a2"));
  assert.deepEqual([out(), mine.drafts.has(draft)], [changed ? [] : [NEW], changed]);
  assert.deepEqual(["GMAIL_SEND_DRAFT", "GMAIL_UPDATE_DRAFT", "GMAIL_DELETE_DRAFT", "GMAIL_REPLY_TO_THREAD"].map((tool) => composio.of(tool).length), [Number(!changed), 0, 0, 0]);
});

for (const first of ["Home", "Mail"]) test("the same reply displayed by two views of one connection goes only from " + first, async (t) => {
  const { item, open, wire, compose, out, desk, replies } = await both(t);
  await open();
  const reply = { item, text: NEW, seen: ["a1"] };
  const mail = compose(NEW, { shown: ["a1"] });
  const prepareHome = async () => {
    const { review } = await wire({ type: "feed.review", reply });
    assert.equal(review.from, "kay@work.example");
    return { type: "feed.submit", replies: [{ ...reply, ticket: review.ticket }] };
  };
  const prepareMail = async () => {
    const { review } = await wire({ type: "mail.review", compose: mail });
    assert.equal(review.from, "kay@work.example");
    return { type: "mail.submit", ticket: review.ticket, compose: mail, hold: 0 };
  };
  const [press, competing] = first === "Home" ? [await prepareHome(), await prepareMail()] : [await prepareMail(), await prepareHome()];
  assert.deepEqual(replies(), []);
  await wire(press);
  await desk().outbox.run();
  assert.deepEqual([replies(), out()], [[NEW], [NEW]]);
  assert.equal((await wire(competing)).type, "error");
  await desk().outbox.run();
  assert.deepEqual([replies(), out()], [[NEW], [NEW]]);
});

async function keptReply(t: TestContext, from?: string, subject = "Re: Contract") {
  const fixture = await both(t);
  const { compose, wire, mine, desk } = fixture;
  const draft = "r-kept";
  const file = { id: "f1", name: "Lease.pdf", mime: "application/pdf", size: 10 };
  const version = mine.add({ id: "d1", thread: "a", subject, from: from ?? mine.address, to: "dana@acme.example", labels: ["DRAFT"], text: NEW, files: [file], at: Date.now() });
  mine.drafts.set(draft, version.id);
  const mail = compose(NEW, { draft, draft_files: true, shown: ["a1"] });
  const review = async () => (await wire({ type: "mail.review", compose: mail, draftHeaders: true })).review;
  const send = async (ticket: string) => {
    const box = desk().outbox;
    box.recheckMs = 0;
    await wire({ type: "mail.submit", compose: mail, ticket, hold: 0 });
    await box.run();
    return box.items().find((one: any) => one.key === mail.key).state;
  };
  return { ...fixture, draft, file, version, mail, review, send };
}

for (const subject of ["AW: Contract", ""]) test("Gmail's own subject is shown even when it isn't derived from the incoming one: " + subject, async (t) => {
  const { review, send, version, composio, out } = await keptReply(t, "Alias <alias@work.example>", subject);
  const shown = await review();
  assert.deepEqual([shown.from, shown.subject, shown.files], ["alias@work.example", subject, version.files]);
  assert.equal(await send(shown.ticket), "sent");
  assert.deepEqual([out(), version.from, version.subject], [[NEW], "Alias <alias@work.example>", subject]);
  assert.deepEqual(["GMAIL_SEND_DRAFT", "GMAIL_UPDATE_DRAFT", "GMAIL_DELETE_DRAFT"].map((tool) => composio.of(tool).length), [1, 0, 0]);
});

for (const change of ["from", "subject", "conflict", "missing", "during"]) test("the Gmail draft and its review must still agree: " + change, async (t) => {
  const { review, send, version, composio, out, mine, draft } = await keptReply(t, "alias@work.example");
  const shown = await review();
  assert.equal(shown.from, version.from);
  if (change === "from") version.from = mine.address;
  if (change === "subject") version.subject = "Another subject";
  if (change === "conflict") version.headers = { From: mine.address };
  if (change === "missing") version.from = "";
  if (change === "during") composio.fault = (tool) => {
    if (tool === "GMAIL_LIST_DRAFTS" && composio.of("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID").length > before) version.subject = "Changed during verification";
    return undefined;
  };
  const before = composio.of("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID").length;
  assert.equal(await send(shown.ticket), "failed");
  if (change === "during") assert.equal(version.subject, "Changed during verification");
  assert.deepEqual([out(), mine.drafts.get(draft)], [[], version.id]);
  assert.deepEqual(["GMAIL_SEND_DRAFT", "GMAIL_UPDATE_DRAFT", "GMAIL_DELETE_DRAFT"].map((tool) => composio.of(tool).length), [0, 0, 0]);
});

for (const change of ["none", "words", "from", "subject", "file", "size", "recipient", "other copy", "other attempt", "missing", "summary only"]) test("a lost Gmail draft receipt needs its exact, unique Sent copy in the same attempt: " + change, async (t) => {
  const { review, send, version, composio, out, mine, file, mail, wire, restart, inside } = await keptReply(t);
  const shown = await review();
  assert.deepEqual(shown.files, [file]);
  const run = mine.run.bind(mine);
  t.mock.method(mine, "run", (tool: string, args: any) => {
    const result = run(tool, args);
    if (change === "summary only" && sent && tool === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" && args.message_id === version.id) {
      const copy = result as any;
      delete copy.attachmentList;
      delete copy.payload.parts;
    }
    if (tool === "GMAIL_SEND_DRAFT") {
      if (change === "words") version.text = OLD;
      if (change === "from") version.from = "alias@work.example";
      if (change === "subject") version.subject = "An edit";
      if (change === "file") version.files = [{ ...file, id: "f2" }];
      if (change === "size") version.files = [{ ...file, size: 42 }];
      if (change === "recipient") version.to = "other@acme.example";
      if (change === "other copy") mine.add({ ...version, id: "second" });
      if (change === "other attempt") inside.feed.sql.exec("INSERT INTO mail_outbox (key, account, state, at, tried, mail) VALUES (?, ?, 'unsure', ?, ?, ?)", "rival-key", mail.account, version.at - 5, version.at - 5, JSON.stringify({ ...mail, key: "rival-key" }));
    }
    return result;
  });
  let sent = false;
  composio.fault = (tool) => {
    if (tool === "GMAIL_SEND_DRAFT") { sent = true; return "lost"; }
    if (sent && change === "missing" && tool === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID") return { status: 404 };
    return undefined;
  };
  const expected = change === "none" ? "sent" : "unsure";
  assert.equal(await send(shown.ticket), expected);
  const row = inside.feed.sql.exec("SELECT mail FROM mail_outbox WHERE key = ?", mail.key).toArray()[0];
  if (expected === "unsure") assert.deepEqual(JSON.parse(row.mail), mail);
  composio.fault = undefined;
  for (const reset of [false, true]) {
    if (reset) restart();
    const result = await wire({ type: "mail.outbox", check: mail.key });
    assert.equal(result.items.find((one: any) => one.key === mail.key).state, expected);
  }
  assert.equal(out().length, change === "other copy" ? 2 : 1);
  assert.deepEqual(["GMAIL_SEND_DRAFT", "GMAIL_UPDATE_DRAFT", "GMAIL_DELETE_DRAFT", "GMAIL_REPLY_TO_THREAD"].map((tool) => composio.of(tool).length), [1, 0, 0, 0]);
});

test("a pre-review Mac sending two replies gets the update and Check Sent instruction", async (t) => {
  const { wire, mine, inside, settle, item, replies, out } = await both(t);
  mine.add({ id: "b1", thread: "b", from: "Lee <lee@acme.example>", subject: "Lunch", text: "Lunch tomorrow?", at: Date.now() - 10000, labels: ["INBOX", "UNREAD"] });
  inside.mailChanged("owner");
  await settle();
  const second = (await wire({ type: "feed.get", mail: true })).mail.find((one: any) => one.title === "Lunch").id;
  assert.notEqual(item, second);
  const result = await wire({ type: "feed.send", replies: [{ item, text: NEW, seen: ["a1"] }, { item: second, text: OLD, seen: ["b1"] }] });
  assert.equal(result.type, "error");
  assert.match(result.error, /Update Remy.*Check Sent/);
  assert.deepEqual([replies(), out()], [[], []]);
});

for (const field of ["to", "cc", "bcc"] as const) test("a new " + field + " during Gmail's last file check stops dispatch", async (t) => {
  const { review, send, version, composio, out, mine, draft } = await keptReply(t);
  const shown = await review();
  assert.deepEqual(shown.to, ["dana@acme.example"]);
  const before = composio.of("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID").length;
  composio.fault = (tool) => {
    if (tool === "GMAIL_LIST_DRAFTS" && composio.of("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID").length > before) version[field] = "other@work.example";
    return undefined;
  };
  const state = await send(shown.ticket);
  assert.equal(version[field], "other@work.example");
  assert.deepEqual(["GMAIL_SEND_DRAFT", "GMAIL_UPDATE_DRAFT", "GMAIL_DELETE_DRAFT", "GMAIL_REPLY_TO_THREAD"].map((tool) => composio.of(tool).length), [0, 0, 0, 0]);
  assert.deepEqual([state, out(), mine.drafts.get(draft)], ["failed", [], version.id]);
});

for (const whole of [true, false]) for (const field of ["none", "to", "cc", "bcc", "body", "from", "subject", "file"] as const) test("last thread evidence after the full Gmail check: " + field + ", whole: " + whole, async (t) => {
  const { wire, send, mail, version, composio, out, mine, draft } = await keptReply(t);
  mine.whole = whole;
  version.cc = "copy@work.example";
  version.bcc = "private@work.example";
  Object.assign(mail, { cc: [version.cc], bcc: [version.bcc] });
  const { review } = await wire({ type: "mail.review", compose: mail, draftHeaders: true });
  assert.deepEqual([review.cc, review.bcc], [[version.cc], [version.bcc]]);
  const run = mine.run.bind(mine);
  let checked = false, changed = false;
  t.mock.method(mine, "run", (tool: string, args: any) => {
    if (tool === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" && args.message_id === version.id) checked = true;
    if (checked && tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" && field !== "none") {
      if (field === "body") version.text = OLD;
      else if (field === "file") version.files = [{ id: "changed", name: "Lease.pdf", mime: "application/pdf", size: 10 }];
      else version[field] = "another@work.example";
      changed = true;
    }
    const result = run(tool, args) as any;
    const summary = result?.messages?.find((row: any) => row.messageId === version.id);
    if (summary && changed && !whole && (field === "cc" || field === "bcc")) summary[field] = version[field];
    return result;
  });
  const ok = field === "none";
  assert.equal(await send(review.ticket), ok ? "sent" : "failed");
  assert.deepEqual([changed, out(), mine.drafts.has(draft)], [!ok, ok ? [NEW] : [], !ok]);
  assert.deepEqual(["GMAIL_SEND_DRAFT", "GMAIL_UPDATE_DRAFT", "GMAIL_DELETE_DRAFT", "GMAIL_CREATE_EMAIL_DRAFT", "GMAIL_REPLY_TO_THREAD"].map((tool) => composio.of(tool).length), [Number(ok), 0, 0, 0, 0]);
});

test("an uncertain Gmail attachment and its newer edit survive a separate text draft", async (t) => {
  const { wire, review, send, mail, version, composio, mine, draft, restart, out, file } = await keptReply(t);
  const shown = await review();
  composio.fault = (tool) => tool === "GMAIL_SEND_DRAFT" ? { status: 503 } : undefined;
  assert.equal(await send(shown.ticket), "unsure");
  composio.fault = undefined;
  version.text = "I changed this in Gmail.";
  assert.equal((await wire({ type: "mail.outbox", check: mail.key })).items[0].state, "unsure");
  restart();
  await wire({ type: "mail.outbox.clear", key: mail.key });
  const counts = () => ["GMAIL_SEND_DRAFT", "GMAIL_REPLY_TO_THREAD", "GMAIL_CREATE_EMAIL_DRAFT", "GMAIL_UPDATE_DRAFT", "GMAIL_DELETE_DRAFT"].map((tool) => composio.of(tool).length);
  assert.deepEqual(counts(), [1, 0, 0, 0, 0]);
  const copy = { key: "new-copy-1", account: mail.account, to: mail.to, thread: mail.thread, subject: mail.subject, text: mail.text };
  const saved = await wire({ type: "mail.draft.save", compose: copy });
  assert.ok(saved.draft && saved.draft !== draft);
  assert.deepEqual(counts(), [1, 0, 1, 0, 0]);
  restart();
  const edited = await wire({ type: "mail.draft.save", compose: { ...copy, draft: saved.draft, text: "Edited the copy." }, base: saved.version });
  assert.equal(edited.draft, saved.draft);
  assert.deepEqual(counts(), [1, 0, 1, 1, 0]);
  assert.equal(composio.of("GMAIL_UPDATE_DRAFT")[0].args.draft_id, saved.draft);
  assert.deepEqual([mine.drafts.get(draft), mine.get(version.id)?.text, mine.get(version.id)?.files, out()], [version.id, "I changed this in Gmail.", [file], []]);
});

for (const view of ["Home", "Mail", "Gmail files"]) for (const change of ["none", "closed", "replaced", "expired", "refresh", "after dispatch", ...(view === "Home" ? ["meter timeout"] : [])]) {
  test(view + " reply at the final metered write: " + change, async (t) => {
    let now = Date.now(), refills = 0;
    t.mock.method(Date, "now", () => now);
    const tool = view === "Gmail files" ? "GMAIL_SEND_DRAFT" : "GMAIL_REPLY_TO_THREAD";
    const metered = Home.prototype.metered;
    let waiting = false;
    t.mock.method(Home.prototype, "metered", function (this: any, ...args: Parameters<typeof metered>) {
      const request = metered.apply(this, args);
      return (...call: Parameters<typeof request>) => {
        const [input, init] = call;
        if (String(input).endsWith("/execute") && typeof init?.body === "string" && JSON.parse(init.body).tool_slug === tool) {
          this.allowances.delete("composio");
          waiting = true;
        }
        return request(...call);
      };
    });
    const files = view === "Gmail files" ? await keptReply(t) : undefined;
    const { inside, replace, item, open, wire, composio, compose, desk, out } = files ?? await both(t);
    const directory = inside.env.DIRECTORY, service = directory.get("directory");
    const refill = Promise.withResolvers<void>();
    t.mock.method(directory, "get", () => ({ ...service, callsTake: async (...args: any[]) => {
      const grant = await service.callsTake(...args);
      if (waiting) {
        waiting = false;
        refills++;
        if (change === "meter timeout") {
          t.mock.timers.tick(20_001);
          await refill.promise;
        }
        if (change === "closed") inside.ctx.getWebSockets()[0].readyState = 3;
        if (change === "replaced") replace();
        if (change === "expired") now += 300_000;
        if (change === "refresh") {
          if (refills === 1) composio.expire();
          else replace();
        }
      }
      return grant;
    } }));
    if (change === "after dispatch") composio.fault = (name) => {
      if (name !== tool) return;
      replace();
      return { status: 503 };
    };
    const expected = change === "none" ? "sent" : change === "after dispatch" ? "unsure" : "failed";
    let state: string;
    if (view === "Home") {
      await open();
      const reply = { item, text: NEW, seen: ["a1"] };
      const { review } = await wire({ type: "feed.review", reply });
      if (change === "meter timeout") t.mock.timers.enable({ apis: ["setTimeout"] });
      const result = await wire({ type: "feed.submit", replies: [{ ...reply, ticket: review.ticket }] });
      if (change === "meter timeout") {
        t.mock.timers.reset();
        refill.resolve();
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.equal(result.type, "error");
      }
      state = result?.sent?.includes(item) ? "sent" : inside.feed.unsent(item) ? "unsure" : "failed";
    } else {
      const mail = files?.mail ?? compose(NEW, { shown: ["a1"] });
      const { review } = await wire({ type: "mail.review", compose: mail, draftHeaders: true });
      const box = desk().outbox;
      box.recheckMs = 0;
      await wire({ type: "mail.submit", compose: mail, ticket: review.ticket, hold: 0 });
      await box.run();
      state = box.items().find((one: any) => one.key === mail.key).state;
    }
    assert.equal(refills, change === "refresh" ? 2 : 1);
    assert.deepEqual(["GMAIL_REPLY_TO_THREAD", "GMAIL_SEND_DRAFT", "GMAIL_SEND_EMAIL", "GMAIL_CREATE_EMAIL_DRAFT", "GMAIL_UPDATE_DRAFT", "GMAIL_DELETE_DRAFT"].map((name) => composio.of(name).length),
      [Number(!files && expected !== "failed"), Number(!!files && expected !== "failed"), 0, 0, 0, 0]);
    assert.deepEqual([state, out()], [expected, expected === "sent" ? [NEW] : []]);
    if (files && expected !== "sent") assert.equal(files.mine.drafts.get(files.draft), files.version.id);
    if (view === "Home" && expected === "failed") assert.deepEqual(inside.ctx.storage.sql.exec("SELECT 1 FROM mail_from_home").toArray(), []);
  });
}
