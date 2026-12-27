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

function brain(t: TestContext, env: Record<string, unknown> = { MAIL_VIEW: "on" }) {
  const composio = new FakeComposio();
  const mine = composio.connect("ca_work", new FakeMailbox("kay@work.example"));
  t.mock.method(globalThis, "fetch", composio.fetch as typeof fetch);
  const stored = new Map<string, unknown>([["homeName", "owner"]]);
  const sql = memorySql();
  const alarms: number[] = [];
  const sockets: unknown[] = [];
  const work: Promise<unknown>[] = [];
  const directory = { idFromName: String, get: () => ({ callsTake: async (_home: string, _service: string, count: number) => ({ granted: count }), milestone: async () => {} }) };
  const ctx = {
    storage: {
      sql, get: async (key: string) => structuredClone(stored.get(key)), setAlarm: async (at: number) => { alarms.push(at); },
      put: async (key: string, value: unknown) => { stored.set(key, structuredClone(value)); },
      delete: async (keys: string | string[]) => [keys].flat().filter((key) => stored.delete(key)).length,
    },
    getWebSockets: () => sockets, waitUntil: (promise: Promise<unknown>) => { work.push(promise); },
  };
  const wake = (changed: Record<string, unknown> = {}) => new Home(ctx as never, { COMPOSIO_API_KEY: "key", DIRECTORY: directory, ...env, ...changed } as never);
  let instance = wake();
  let attachment: unknown = { home: "owner", node: "mac", conn: "c1", kind: "mac" };
  const sent: any[] = [];
  const ws = {
    readyState: 1, serializeAttachment: (value: unknown) => { attachment = structuredClone(value); }, deserializeAttachment: () => structuredClone(attachment),
    send: (message: string) => { sent.push(JSON.parse(message)); },
  };
  sockets.push(ws);
  const say = async (message: Record<string, unknown>) => {
    const from = sent.length;
    await instance.webSocketMessage(ws as never, JSON.stringify(message));
    while (work.length) await work.shift();
    return sent.slice(from);
  };
  return { composio, mine, say, stored, ws, sql, sent, alarms, settle: async () => { while (work.length) await work.shift(); }, sleep: (changed?: Record<string, unknown>) => { instance = wake(changed); }, inside: () => instance as any };
}

test("with MAIL_VIEW unset the brain neither offers Mail nor reads any", async (t) => {
  const { composio, say, inside } = brain(t, {});
  assert.equal(inside().mailDeskFor("owner"), undefined);
  assert.deepEqual(await say({ type: "mail.list", id: "1", view: {} }), [{ type: "error", id: "1", error: "Mail isn't available" }]);
  assert.equal(composio.requests.length, 0);
});

test("Home hears that there's a Mail view only while MAIL_VIEW is on", async (t) => {
  for (const [env, offered] of [[{ MAIL_VIEW: "on" }, true], [{}, false], [{ MAIL_VIEW: "off" }, false]] as const) {
    const features = (await brain(t, env).say({ type: "hello", tools: [] })).find((answer) => answer.type === "features");
    assert.equal(features.types.includes("mail.v1"), offered);
    t.mock.restoreAll();
  }
});

test("Home reads its inbox and opens a mail through the brain, before and after the brain sleeps", async (t) => {
  const { composio, mine, say, sleep } = brain(t);
  mine.add({ id: "a", from: "Priya <priya@acme.example>", subject: "Deck", html: "<b>hi</b>" });
  const [list] = await say({ type: "mail.list", id: "1", view: { label: "INBOX" } });
  assert.deepEqual([list.type, list.id, list.left, list.page.rows[0].subject], ["mail.page", "1", 0, "Deck"]);
  sleep();
  composio.requests.length = 0;
  const [opened] = await say({ type: "mail.thread", id: "2", account: work, thread: "a" });
  assert.equal(opened.thread.messages[0].html, "<b>hi</b>");
  assert.deepEqual(composio.requests, ["POST /tool_router/session/*/execute"]);
});

test("removing Gmail forgets the mailbox even when the brain slept since it was read", async (t) => {
  const { composio, mine, say, sleep, inside } = brain(t);
  mine.add({ id: "a", from: "a@b.example" });
  await say({ type: "mail.list", id: "1", view: {} });
  sleep();
  composio.mailboxes.delete("ca_work");
  await inside().connectionRemoved("gmail", "ca_work");
  assert.deepEqual(await say({ type: "mail.list", id: "2", view: {} }), [{ type: "mail.page", id: "2", left: 0 }]);
});

test("Mail keeps no mail: after reading, storage holds only which mailboxes there are", async (t) => {
  const { mine, say, stored } = brain(t);
  mine.add({ id: "a", from: "Priya <priya@acme.example>", subject: "private subject", text: "private words" });
  await say({ type: "mail.accounts", id: "0" });
  await say({ type: "mail.list", id: "1", view: {} });
  await say({ type: "mail.thread", id: "2", account: work, thread: "a" });
  assert.doesNotMatch(JSON.stringify([...stored]), /private|priya|kay@/);
});

test("reading mail fast doesn't use up the allowance Home's other requests share", async (t) => {
  const { mine, say } = brain(t);
  mine.add({ id: "a", from: "a@b.example" });
  for (let i = 0; i < 100; i++) assert.equal((await say({ type: "mail.thread", id: String(i), account: work, thread: "a" }))[0].type, "mail.thread");
  assert.notEqual((await say({ type: "feed.mutes", id: "after" }))[0].type, "error");
});

const letter = { key: "compose-1", account: work, to: ["priya@acme.example"], subject: "Lunch", text: "Noon?" };

test("a message he sent still goes out, once, when the brain is restarted before Undo ran out", async (t) => {
  const { composio, say, sleep, inside, sent, alarms, settle } = brain(t);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.UTC(2026, 11, 21) });
  const [held] = (await say({ type: "mail.send", id: "1", compose: letter })).filter((answer) => answer.id === "1");
  assert.equal(held.items[0].state, "held");
  assert.ok(alarms.includes(held.items[0].due), "the alarm is set for when Undo runs out");
  sleep();
  t.mock.timers.setTime(held.items[0].due + 1);
  await inside().alarm();
  await settle();
  assert.equal(composio.of("GMAIL_SEND_EMAIL").length, 1);
  assert.equal(sent.at(-1).items[0].state, "sent");
  await inside().alarm();
  await settle();
  assert.equal(composio.of("GMAIL_SEND_EMAIL").length, 1);
});

test("switching Mail off after he pressed Send doesn't stop the message, which goes out on time and once", async (t) => {
  const { composio, say, sleep, inside, alarms, settle } = brain(t);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.UTC(2026, 11, 21) });
  const [held] = (await say({ type: "mail.send", id: "1", compose: letter })).filter((answer) => answer.id === "1");
  const { due } = held.items[0];
  alarms.length = 0;
  sleep({ MAIL_VIEW: "off" });
  await inside().alarm();
  assert.equal(composio.of("GMAIL_SEND_EMAIL").length, 0);
  assert.ok(alarms.includes(due), "it still wakes for the message");
  t.mock.timers.setTime(due + 1);
  await inside().alarm();
  await settle();
  assert.equal(composio.of("GMAIL_SEND_EMAIL").length, 1);
  sleep();
  await inside().alarm();
  await settle();
  assert.equal(composio.of("GMAIL_SEND_EMAIL").length, 1);
  assert.equal((await say({ type: "mail.outbox", id: "2" })).at(-1).items[0].state, "sent");
});

test("a message that couldn't go within a few minutes never goes by itself, and he can send it again", async (t) => {
  const { composio, say, sleep, inside, settle } = brain(t);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.UTC(2026, 11, 21) });
  const [held] = (await say({ type: "mail.send", id: "1", compose: letter })).filter((answer) => answer.id === "1");
  t.mock.timers.setTime(held.items[0].due + 4 * 60_000);
  sleep({ MAIL_VIEW: "off" });
  await inside().alarm();
  await settle();
  sleep();
  await inside().alarm();
  await settle();
  assert.equal(composio.of("GMAIL_SEND_EMAIL").length, 0);
  const [late] = (await say({ type: "mail.outbox", id: "2" })).at(-1).items;
  assert.deepEqual([late.state, late.error, late.compose.text], ["failed", "It wasn't sent in time", "Noon?"]);
  await say({ type: "mail.send", id: "3", compose: letter, hold: 0 });
  await inside().alarm();
  await settle();
  assert.equal(composio.of("GMAIL_SEND_EMAIL").length, 1);
});

test("removing Gmail with Mail switched off deletes what was waiting to go from it", async (t) => {
  const { composio, say, sleep, inside, settle, sql } = brain(t);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.UTC(2026, 11, 21) });
  await say({ type: "mail.send", id: "1", compose: letter });
  sleep({ MAIL_VIEW: "off" });
  await inside().connectionRemoved("gmail", "ca_work");
  assert.doesNotMatch(JSON.stringify(sql.exec("SELECT * FROM mail_outbox").toArray()), /Noon|priya/);
  t.mock.timers.setTime(Date.now() + 60_000);
  await inside().alarm();
  await settle();
  assert.equal(composio.of("GMAIL_SEND_EMAIL").length, 0);
});

test("sending, changing and drafting need a device that proved its key; reading and seeing the outbox don't", async (t) => {
  const { composio, mine, say } = brain(t, { MAIL_VIEW: "on", DEVICE_KEYS: "required" });
  mine.add({ id: "a", from: "a@b.example" });
  for (const message of [{ type: "mail.send", compose: letter }, { type: "mail.change", account: work, threads: ["a"], change: "trash" }, { type: "mail.draft.save", compose: letter },
    { type: "mail.draft.discard", account: work, draft: "r-1" }, { type: "mail.upload", account: work, name: "a.pdf", mime: "application/pdf", md5: "0".repeat(32), size: 1 }, { type: "mail.unsend", key: letter.key }, { type: "mail.outbox.clear", key: letter.key }, { type: "mail.outbox", check: letter.key }]) {
    assert.deepEqual(await say({ id: "1", ...message }), [{ type: "error", id: "1", error: "device_key_required" }], message.type);
  }
  assert.equal(composio.calls.length, 0);
  assert.equal((await say({ type: "mail.thread", id: "2", account: work, thread: "a" }))[0].type, "mail.thread");
  assert.deepEqual((await say({ type: "mail.outbox", id: "3" }))[0].items, []);
});

test("Home gets somewhere to put a file through the brain's socket", async (t) => {
  const { say } = brain(t);
  const [put] = await say({ type: "mail.upload", id: "1", account: work, name: "a.pdf", mime: "application/pdf", md5: "0".repeat(32), size: 1 });
  assert.deepEqual([put.type, put.id, put.url], ["mail.upload", "1", "https://files.example.com/put"]);
});

test("disconnecting the mailbox deletes the words waiting in its outbox and sends nothing", async (t) => {
  const { composio, say, inside, sql, settle } = brain(t);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.UTC(2026, 11, 21) });
  const [held] = (await say({ type: "mail.send", id: "1", compose: letter, hold: 20 })).filter((answer) => answer.id === "1");
  assert.equal(held.items[0].state, "held");
  const run = t.mock.method(inside().mailDeskFor("owner").outbox, "run");
  await inside().connectionRemoved("gmail", "ca_work");
  t.mock.timers.tick(60);
  for (const call of run.mock.calls) await call.result;
  await settle();
  assert.equal(composio.of("GMAIL_SEND_EMAIL").length, 0);
  assert.doesNotMatch(JSON.stringify(sql.exec("SELECT * FROM mail_outbox").toArray()), /Noon|priya|Lunch/);
});

test("Remy's help goes through the home's own model route, and a phone with no proved key can ask for it", async (t) => {
  const bodies: any[] = [];
  const KEYS = { fetch: async (request: Request) => {
    bodies.push(await request.json());
    return Response.json({ id: "r1", object: "response", status: "completed", output: [{ type: "message", id: "o1", role: "assistant", status: "completed",
      content: [{ type: "output_text", text: JSON.stringify({ summary: "Lunch at noon.", points: [], asks: [] }), annotations: [] }] }] });
  } };
  const { mine, say } = brain(t, { MAIL_VIEW: "on", DEVICE_KEYS: "required", KEYS, KEYS_URL: "https://keys.test", KEYS_TOKEN: "fixture", MODEL: "fixture" });
  mine.add({ id: "a", from: "Priya <priya@acme.example>", text: "Lunch at noon?" });
  const [answer] = await say({ type: "mail.help", id: "1", account: work, thread: "a", kind: "summary" });
  assert.deepEqual([answer.type, answer.summary], ["mail.help", "Lunch at noon."]);
  assert.deepEqual([bodies.length, bodies[0].store, bodies[0].tools], [1, false, undefined]);
});

for (const [outcome, status, name] of [
  ["sent", undefined, "a reply sent from Mail stops Home waiting on that email"],
  ["failed", 400, "a reply from Mail that didn't send leaves its email waiting on Home"],
  ["unsure", 500, "a reply from Mail that Gmail never confirmed leaves its email waiting on Home"],
] as const) {
  test(name, async (t) => {
    const { composio, mine, say, sent, settle } = brain(t);
    mine.add({ id: "a1", thread: "a", from: "Priya <priya@acme.example>", subject: "Deck", text: "Can you send me the deck?", at: Date.now() - 3_600_000, labels: ["INBOX", "UNREAD"] });
    const rows = (answer: any) => answer.mail.map((row: any) => [row.title, row.matters, row.dealt]);
    const [first] = (await say({ type: "feed.get", id: "1", mail: true })).filter((answer) => answer.type === "feed" && answer.id === "1");
    assert.deepEqual(rows(first), [["Deck", true, undefined]]);
    if (status) composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? { status } : undefined;
    composio.calls.length = 0;
    const from = sent.length;
    const compose = { key: "reply-0001", account: work, to: ["priya@acme.example"], subject: "Re: Deck", text: "Sent.", thread: "a" };
    const [{ review }] = await say({ type: "mail.review", id: "view", compose });
    await say({ type: "mail.submit", id: "2", ticket: review.ticket, compose, hold: 0 });
    const state = () => sent.slice(from).some((answer) => answer.type === "mail.outbox" && answer.items?.some((one: any) => one.state === outcome));
    for (let tries = 0; tries < 500 && !state(); tries++) await new Promise((done) => setTimeout(done, 20));
    await settle();
    assert.ok(state());
    const told = sent.slice(from).filter((answer) => answer.type === "feed" && answer.mail).at(-1);
    assert.equal(told?.mail[0].answered, outcome === "sent" ? true : undefined);
    if (outcome !== "sent") assert.equal(told, undefined);
  });
}

test("an older reply of the same words doesn't answer the newer email when the send fails", async (t) => {
  const { composio, mine, say, sent, settle } = brain(t);
  const hour = 3_600_000;
  mine.add({ id: "a1", thread: "a", from: "Priya <priya@acme.example>", subject: "Deck", text: "Can you send me the deck?", at: Date.now() - hour, labels: ["INBOX"] });
  mine.add({ id: "a2", thread: "a", from: work, to: ["priya@acme.example"], subject: "Re: Deck", text: "Sent.", at: Date.now() - 90_000, labels: ["SENT"] });
  mine.add({ id: "a3", thread: "a", from: "Priya <priya@acme.example>", subject: "Re: Deck", text: "Can you send the numbers too?", at: Date.now() - 30_000, labels: ["INBOX", "UNREAD"] });
  await say({ type: "feed.get", id: "1", mail: true });
  composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? { status: 500 } : undefined;
  const from = sent.length;
  const compose = { key: "reply-0001", account: work, to: ["priya@acme.example"], subject: "Re: Deck", text: "Sent.", thread: "a" };
  const [{ review }] = await say({ type: "mail.review", id: "view", compose });
  await say({ type: "mail.submit", id: "2", ticket: review.ticket, compose, hold: 0 });
  const ended = () => sent.slice(from).some((answer) => answer.type === "mail.outbox" && answer.items?.some((one: any) => one.state === "sent" || one.state === "unsure"));
  for (let tries = 0; tries < 500 && !ended(); tries++) await new Promise((done) => setTimeout(done, 20));
  await settle();
  assert.ok(ended());
  const outcome = sent.slice(from).flatMap((answer) => answer.type === "mail.outbox" ? answer.items ?? [] : []).filter((one: any) => one.key === "reply-0001").at(-1) as any;
  assert.equal(outcome.state, "unsure");
  const [after] = (await say({ type: "feed.get", id: "3", mail: true })).filter((answer) => answer.type === "feed" && answer.id === "3");
  assert.deepEqual(after.mail.map((row: any) => [row.id.split(":").at(-1), row.answered, row.dealt]), [["a3", undefined, undefined]]);
});

test("label management uses one verified mailbox and keeps messages, even with matching label and thread IDs", async (t) => {
  const { composio, mine, say } = brain(t);
  const other = composio.connect("ca_home", new FakeMailbox("kay@home.example"));
  for (const box of [mine, other]) box.add({ id: "a", from: "team@example.org", labels: ["INBOX", "Label_1"] });
  other.labels.push({ id: "Label_101", name: "Travel", type: "user" });
  const saved = structuredClone([other.messages, other.labels]);
  const [{ accounts }] = await say({ type: "mail.accounts", id: "0" });
  const address = accounts.find((box: { key: string }) => box.key === work).labelsFor;
  assert.equal(address, mine.address);
  const act = async (edit: object) => (await say({ type: "mail.label", id: "1", account: work, address, edit }))[0];
  const { label, done } = await act({ kind: "create", name: "Travel", threads: ["a"] });
  assert.deepEqual(done, ["a"]);
  assert.deepEqual(mine.get("a")?.labels, ["INBOX", "Label_1", label]);
  assert.equal((await act({ kind: "rename", label, before: "Travel", name: "旅行" })).type, "mail.labelled");
  assert.equal((await act({ kind: "remove", label, before: "旅行", threads: ["a"] })).type, "mail.labelled");
  assert.ok(mine.labels.some((item) => item.id === label && item.name === "旅行"));
  assert.deepEqual(mine.get("a")?.labels, ["INBOX", "Label_1"]);
  assert.equal((await act({ kind: "apply", label, before: "旅行", threads: ["a"] })).type, "mail.labelled");
  assert.equal((await act({ kind: "delete", label, before: "旅行" })).type, "mail.labelled");
  assert.ok(!mine.labels.some((item) => item.id === label));
  assert.deepEqual(mine.get("a")?.labels, ["INBOX", "Label_1"]);
  assert.deepEqual([other.messages, other.labels], saved);
  assert.deepEqual(composio.of("GMAIL_DELETE_LABEL").map(({ account, args }) => [account, args]), [["ca_work", { label_id: label }]]);
});

for (const first of ["chip", "picker"] as const) test(`only one request path changes the same Gmail label at a time (${first} first)`, async (t) => {
  const { mine, composio, say } = brain(t);
  const label = "Label_1";
  const other = "Label_2";
  mine.labels.push({ id: other, name: "Plans", type: "user" });
  mine.add({ id: "a", from: "team@example.org", labels: ["INBOX", label] });
  const chip = (id: string, target = label, on = false) => say({ type: "mail.change", id, account: work, change: { label: target, on }, threads: ["a"] });
  const picker = (id: string) => say({ type: "mail.label", id, account: work, address: mine.address, edit: { kind: "remove", label, before: "Work/Clients", threads: ["a"] } });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let held = false;
  composio.delay = (tool) => {
    if (tool !== "GMAIL_MODIFY_THREAD_LABELS" || held) return;
    held = true;
    entered.resolve();
    return release.promise;
  };
  const pending = first === "chip" ? chip("first") : picker("first");
  await entered.promise;
  try {
    const reports = await (first === "chip" ? picker("contested") : chip("contested"));
    assert.deepEqual(reports.find((item) => item.id === "contested"), { type: "error", id: "contested", error: "Wait for the other label change to finish." });
    assert.equal((await chip("unrelated", other, true)).find((item) => item.id === "unrelated").type, "mail.changed");
    assert.equal(composio.of("GMAIL_MODIFY_THREAD_LABELS").length, 2);
    if (first === "chip") composio.fault = (tool) => tool === "GMAIL_MODIFY_THREAD_LABELS" ? { status: 503 } : undefined;
  } finally {
    release.resolve();
  }
  const result = (await pending).find((item) => item.id === "first");
  assert.deepEqual(result.done, first === "chip" ? [] : ["a"]);
  assert.deepEqual(mine.get("a")?.labels, first === "chip" ? ["INBOX", label, other] : ["INBOX", other]);
  assert.equal(composio.of("GMAIL_MODIFY_THREAD_LABELS").length, 2);
  composio.fault = undefined;
  const after = await (first === "chip" ? picker("after") : chip("after", label, true));
  assert.deepEqual(after.find((item) => item.id === "after").done, ["a"]);
  assert.equal(mine.get("a")?.labels.includes(label), first === "picker");
  assert.equal(composio.of("GMAIL_MODIFY_THREAD_LABELS").length, 3);
});

test("label actions require a device key, current mailbox, exact user label and unused name", async (t) => {
  const { mine, composio, say, sleep } = brain(t, { MAIL_VIEW: "on", DEVICE_KEYS: "required" });
  const act = async (edit: object, address = mine.address) => (await say({ type: "mail.label", account: work, address, id: "1", edit }))[0];
  const drop = { kind: "delete", label: "Label_1", before: "Work/Clients" };
  assert.equal((await act(drop)).error, "device_key_required");
  assert.equal(composio.calls.length, 0);
  sleep({ DEVICE_KEYS: "off" });
  mine.labels.push({ id: "Label_2", name: "Old", type: "system" });
  for (const edit of [{ ...drop, before: "Changed" }, { ...drop, label: "Label_2", before: "Old" }, { ...drop, label: "INBOX", before: "INBOX" },
    { kind: "create", name: "work/CLIENTS", threads: ["a"] }, { kind: "create", name: "  ", threads: ["a"] }, { ...drop, kind: "rename", name: "Inbox" }]) {
    assert.equal((await act(edit)).type, "error");
  }
  assert.equal((await act(drop, "other@example.org")).type, "error");
  composio.fault = (tool) => tool === "GMAIL_LIST_LABELS" ? { status: 403 } : undefined;
  assert.equal((await act(drop)).type, "error");
  assert.equal(composio.calls.filter(({ tool }) => /CREATE|DELETE|PATCH|MODIFY/.test(tool)).length, 0);
});

test("a lost deletion is not retried; only a complete Gmail list can confirm absence", async (t) => {
  const { mine, composio, say } = brain(t);
  const other = composio.connect("ca_home", new FakeMailbox("kay@home.example"));
  const label = "Label_1";
  mine.add({ id: "a", from: "team@example.org", labels: ["INBOX", label] });
  composio.fault = (tool) => tool === "GMAIL_DELETE_LABEL" ? "lost" : undefined;
  const [answer] = await say({ type: "mail.label", account: work, address: mine.address, id: "1", edit: { kind: "delete", label, before: "Work/Clients" } });
  assert.equal(answer.type, "error");
  assert.deepEqual(mine.get("a")?.labels, ["INBOX"]);
  const read = async (ids = [label]) => (await say({ type: "mail.accounts", id: "2", checks: ids.map((label) => ({ account: work, label })) }))[0].accounts;
  const accounts = await read();
  assert.deepEqual(accounts.map((box: { absentLabels?: string[] }) => box.absentLabels).filter(Boolean), [[label]]);
  const batch = await read([label, "Label_2", "INBOX"]);
  assert.deepEqual(batch.find((box: { key: string }) => box.key === work).absentLabels, [label, "Label_2"]);
  assert.equal(batch.find((box: { key: string }) => box.key !== work).absentLabels, undefined);
  assert.equal(accounts.find((box: { key: string }) => box.key === work).labelsFor, mine.address);
  assert.ok(other.labels.some((item) => item.id === label));
  const original = mine.run.bind(mine);
  for (const raw of [{ labels: [...mine.labels, { id: label, name: "Hidden", type: "user", labelListVisibility: "labelHide" }] },
    { labels: [...mine.labels, null] }, { labels: [] }, { labels: mine.labels, nextPageToken: "more" }]) {
    mine.run = (tool, args) => tool === "GMAIL_LIST_LABELS" ? raw : original(tool, args);
    const box = (await read()).find((item: { key: string }) => item.key === work);
    assert.equal(box.absentLabels, undefined);
  }
  assert.equal(composio.of("GMAIL_DELETE_LABEL").length, 1);
});

test("a partial application reports only confirmed conversations; a lost creation is never repeated", async (t) => {
  const { mine, say, composio } = brain(t);
  for (const id of ["a", "b"]) mine.add({ id, from: "team@example.org" });
  const create = async (name: string) => (await say({ type: "mail.label", account: work, address: mine.address, id: "1", edit: { kind: "create", name, threads: ["a", "b"] } }))[0];
  composio.fault = (tool, _, args) => tool === "GMAIL_MODIFY_THREAD_LABELS" && args.thread_id === "b" ? { status: 403 } : undefined;
  const answer = await create("Expenses");
  assert.deepEqual(answer.done, ["a"]);
  assert.ok(mine.get("a")?.labels.includes(answer.label));
  assert.deepEqual(mine.get("b")?.labels, ["INBOX"]);
  composio.fault = (tool) => tool === "GMAIL_CREATE_LABEL" ? "lost" : undefined;
  assert.equal((await create("Receipts")).type, "error");
  assert.equal(composio.of("GMAIL_CREATE_LABEL").length, 2);
  assert.equal(composio.of("GMAIL_MODIFY_THREAD_LABELS").length, 2);
});

test("an interrupted mailbox review cannot reach a label write", async (t) => {
  const { mine, composio, say, ws } = brain(t);
  composio.delay = async (tool) => { if (tool === "GMAIL_LIST_LABELS") ws.readyState = 3; };
  await say({ type: "mail.label", account: work, address: mine.address, id: "1", edit: { kind: "delete", label: "Label_1", before: "Work/Clients" } });
  assert.equal(composio.of("GMAIL_LIST_LABELS").length, 1);
  assert.equal(composio.of("GMAIL_DELETE_LABEL").length, 0);
});

test("a missing label receipt needs every raw row to confirm the requested conversation", async (t) => {
  const { mine, say, composio } = brain(t);
  const original = mine.run.bind(mine);
  const one = { messageId: "m", threadId: "a", labelIds: ["INBOX"] };
  let data: unknown;
  mine.run = (tool, args) => {
    if (tool === "GMAIL_MODIFY_THREAD_LABELS") return args.thread_id === "a" ? {} : { id: args.thread_id };
    if (tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID") return data;
    return original(tool, args);
  };
  const remove = async () => (await say({ type: "mail.label", account: work, address: mine.address, id: "1",
    edit: { kind: "remove", label: "Label_1", before: "Work/Clients", threads: ["first", "a", "last"] } }))[0];
  for (const messages of [[{ ...one, threadId: "b" }], [one, { threadId: "a", labelIds: [] }], [one, null],
    [one, { ...one, messageId: "n", labelIds: undefined }], [one, { ...one, messageId: "n", labelIds: ["Label_1"] }], []]) {
    data = { messages };
    const start = composio.of("GMAIL_MODIFY_THREAD_LABELS").length;
    assert.deepEqual((await remove()).done, ["first"]);
    assert.deepEqual(composio.of("GMAIL_MODIFY_THREAD_LABELS").slice(start).map(({ args }) => args.thread_id), ["first", "a"]);
  }
  data = { messages: [one, { ...one, messageId: "n", labelIds: [] }] };
  assert.deepEqual((await remove()).done, ["first", "a", "last"]);
});
