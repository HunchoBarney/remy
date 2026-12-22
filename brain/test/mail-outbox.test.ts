import assert from "node:assert/strict";
import { test } from "node:test";
import { ComposioApps, connectionKey } from "../src/apps.ts";
import type { MailCompose, MailOut, MailRequest } from "../src/mail-contract.ts";
import { MailDesk } from "../src/mail-desk.ts";
import { LATE_MS, MailOutbox } from "../src/mail-outbox.ts";
import { FRAME_BYTES, jsonBytes } from "../src/mail-read.ts";
import { FakeComposio, FakeMailbox } from "./fake-gmail.ts";
import { memorySql } from "./sqlite.ts";

const work = await connectionKey("gmail", "ca_work");
const home = await connectionKey("gmail", "ca_home");
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function setup() {
  const composio = new FakeComposio();
  const mine = composio.connect("ca_work", new FakeMailbox("kay@work.example"));
  const other = composio.connect("ca_home", new FakeMailbox("kay@home.example"));
  const sql = memorySql();
  const pushed: MailOut[][] = [];
  const stored = new Map<string, unknown>();
  const wake = () => new MailDesk({
    apps: async () => new ComposioApps("key", "owner", { get: async () => undefined, put: async () => {} }, composio.fetch as typeof fetch, undefined, 60),
    storage: { get: async (key) => structuredClone(stored.get(key)) as any, put: async (key, value) => { stored.set(key, value); }, delete: async (key) => stored.delete(key) },
    sql, push: (items) => { pushed.push(items); }, wake: () => {}, timeZone: async () => "America/Los_Angeles", readMs: 60, recheckMs: 1,
  });
  let desk = wake();
  const ask = async (message: Record<string, unknown>): Promise<any> => {
    let last: unknown;
    await desk.handle({ id: "1", ...message } as MailRequest, (answer) => { last = answer; });
    return last;
  };
  const send = (compose: Partial<MailCompose> = {}, hold = 0) => ask({ type: "mail.send", hold, compose: { key: "compose-1", account: work, to: ["priya@acme.example"], subject: "Lunch", text: "Noon?", ...compose } });
  /** Waits for the outbox to come to rest and returns what it says. */
  const rest = async (): Promise<MailOut[]> => {
    for (let i = 0; i < 400; i++) {
      const items = desk.outbox.items();
      if (items.every((item) => item.state !== "held" && item.state !== "sending")) return items;
      await pause(5);
    }
    throw new Error("the outbox never settled");
  };
  return { composio, mine, other, sql, pushed, ask, send, rest, desk: () => desk, restart: () => { desk = wake(); return desk; } };
}
const states = (pushed: MailOut[][]) => pushed.map((items) => items[0]?.state).filter((state, i, all) => state !== all[i - 1]);

test("a new message is held, sent from the mailbox he chose, and its words leave storage", async () => {
  const { composio, mine, other, send, rest, pushed, sql } = setup();
  const answer = await send({ account: home, to: ["Priya <priya@acme.example>", "sam@acme.example"], cc: ["jo@acme.example", "sam@acme.example"], bcc: ["boss@acme.example"] });
  assert.equal(answer.type, "mail.outbox");
  assert.equal(answer.items[0].compose.text, "Noon?");
  const [out] = await rest();
  assert.deepEqual([out.state, out.compose], ["sent", undefined]);
  assert.deepEqual(states(pushed), ["held", "sending", "sent"]);
  const [call] = composio.of("GMAIL_SEND_EMAIL");
  assert.equal(call.account, "ca_home");
  assert.deepEqual([call.args.recipient_email, call.args.extra_recipients, call.args.cc, call.args.bcc, call.args.is_html], ["priya@acme.example", ["sam@acme.example"], ["jo@acme.example"], ["boss@acme.example"], false]);
  assert.equal(other.messages[0].text, "Noon?");
  assert.equal(mine.messages.length, 0);
  assert.equal(out.thread, other.messages[0].thread);
  assert.doesNotMatch(JSON.stringify(sql.exec("SELECT * FROM mail_outbox").toArray()), /Noon|boss/);
});

test("pressing Send twice, on two windows, or again after it went sends one message", async () => {
  const { composio, send, rest } = setup();
  await Promise.all([send({}, 20), send({}, 20), send({ text: "changed" }, 0)]);
  await rest();
  await send();
  await pause(20);
  assert.equal(composio.of("GMAIL_SEND_EMAIL").length, 1);
  assert.equal(composio.of("GMAIL_SEND_EMAIL")[0].args.body, "Noon?");
});

test("a timer that fires a moment before the message is due still sends it", async () => {
  let clock = 1000;
  let sent = 0;
  const box = new MailOutbox(memorySql(), { deliver: async () => { sent++; return "t"; }, sent: async () => undefined, unclear: () => false, gone: async () => {}, reason: () => "", changed: () => {}, wake: () => {} }, () => clock);
  box.hold({ key: "k", account: work, to: ["priya@acme.example"], subject: "", text: "Noon?" }, 5);
  clock = 1004;
  await pause(30);
  assert.equal(sent, 0);
  clock = 1005;
  await pause(30);
  assert.equal(sent, 1);
});

test("Undo stops it for good, even when the Send frame arrives again; after it went, Undo says so", async () => {
  const { composio, ask, send, rest, sql } = setup();
  await send({}, 30);
  assert.deepEqual((await ask({ type: "mail.unsend", key: "compose-1" })).items, []);
  assert.doesNotMatch(JSON.stringify(sql.exec("SELECT * FROM mail_outbox").toArray()), /Noon|priya/);
  await send();
  await pause(60);
  assert.equal(composio.of("GMAIL_SEND_EMAIL").length, 0);
  await send({ key: "compose-2" });
  await rest();
  assert.equal((await ask({ type: "mail.unsend", key: "compose-2" })).error, "It already went");
  assert.equal((await ask({ type: "mail.unsend", key: "nope" })).error, "There's nothing to undo");
});

test("a reply goes to its conversation, a forward carries the message, and a saved draft goes once it's sent", async () => {
  const { composio, mine, ask, send, rest } = setup();
  mine.add({ id: "a1", thread: "a", from: "Priya <priya@acme.example>", subject: "Deck", text: "see attached" });
  const { draft } = await ask({ type: "mail.draft.save", compose: { key: "compose-1", account: work, to: ["priya@acme.example"], subject: "", text: "Tha", thread: "a" } });
  assert.equal(mine.thread("a").length, 2);
  await send({ thread: "a", text: "Thanks", draft });
  assert.equal((await rest())[0].thread, "a");
  assert.deepEqual(mine.thread("a").map((one) => [one.labels[0], one.text]), [["INBOX", "see attached"], ["SENT", "Thanks"]]);
  assert.equal(composio.of("GMAIL_REPLY_TO_THREAD")[0].args.timezone, "America/Los_Angeles");
  await send({ key: "compose-2", forward: "a1", text: "fyi", to: ["sam@acme.example"] });
  await rest();
  assert.deepEqual(mine.messages.at(-1)!.text, "fyi\nsee attached");
});

test("Gmail refusing keeps his words to try again; the same message can then go", async () => {
  const { composio, send, rest, mine } = setup();
  composio.fault = (tool) => tool === "GMAIL_SEND_EMAIL" ? { status: 400 } : undefined;
  await send();
  const [out] = await rest();
  assert.deepEqual([out.state, out.error, out.compose?.text], ["failed", "Gmail turned that down", "Noon?"]);
  composio.fault = undefined;
  await send({ text: "One o'clock?" });
  assert.equal((await rest())[0].state, "sent");
  assert.deepEqual(mine.messages.map((one) => one.text), ["One o'clock?"]);
});

test("an answer that got lost after Gmail sent it is found in Sent, for a new message, a reply and a forward", async () => {
  const { composio, mine, send, rest } = setup();
  mine.add({ id: "a1", thread: "a", from: "Priya <priya@acme.example>", subject: "Deck" });
  composio.fault = (tool) => /SEND_EMAIL|REPLY|FORWARD/.test(tool) ? "lost" : undefined;
  await send();
  await send({ key: "compose-2", thread: "a", text: "Thanks" });
  await send({ key: "compose-3", forward: "a1", text: "" });
  assert.deepEqual((await rest()).map((out) => out.state), ["sent", "sent", "sent"]);
  assert.equal(composio.calls.filter((call) => /SEND_EMAIL|REPLY|FORWARD/.test(call.tool)).length, 3);
});

test("other mail to the same person is never taken for a forward that didn't go", async () => {
  const { composio, mine, send, rest } = setup();
  mine.add({ id: "a1", thread: "a", from: "Sam <sam@acme.example>", subject: "Deck" });
  const wrote = (subject: string, text: string) => mine.add({ from: "Kay <kay@work.example>", to: "priya@acme.example", subject, text, labels: ["SENT"], at: Date.now() });
  wrote("Lunch", "Noon?");
  wrote("Re: Deck", "fyi, looks good");
  wrote("Fwd: Other deck", "fyi");
  wrote("Fwd: Deck", "another note");
  composio.fault = (tool) => tool === "GMAIL_FORWARD_MESSAGE" ? "hang" : undefined;
  await send({ forward: "a1", text: "fyi" });
  assert.deepEqual((await rest()).map((out) => [out.state, out.compose?.text]), [["unsure", "fyi"]]);
  wrote("Fwd: Deck", "fyi\nHi");
  composio.fault = undefined;
  await send({ forward: "a1", text: "fyi" });
  assert.equal((await rest())[0].state, "sent");
  assert.equal(composio.of("GMAIL_FORWARD_MESSAGE").length, 1);
});

/** Gmail never gets it, and Remy only hears that nobody knows. */
const neverGoes = (tool: string) => /SEND_EMAIL|REPLY|FORWARD/.test(tool) ? { status: 503 } : undefined;
const KINDS: Partial<MailCompose>[] = [{}, { thread: "a", text: "Noon?" }, { forward: "a1", text: "Noon?" }];

test("a send that never went isn't taken for an email that can't be it: older, to others, elsewhere or from another mailbox", async () => {
  const later = { at: Date.now() + 5000 };
  for (const kind of KINDS) for (const [name, copy] of [
    ["sent before", { at: Date.now() - 60_000 }], ["to someone else", { ...later, to: "sam@acme.example" }], ["to one more", { ...later, to: "priya@acme.example, sam@acme.example" }],
    ["with someone in Cc", { ...later, cc: "sam@acme.example" }], ["in another conversation", { ...later, thread: "b", subject: "Re: Other" }], ["from his other mailbox", later],
  ] as const) {
    const { composio, mine, other, send, rest } = setup();
    mine.add({ id: "a1", thread: "a", from: "Priya <priya@acme.example>", subject: "Deck" });
    (name === "from his other mailbox" ? other : mine).add({ from: "Kay <kay@work.example>", to: "priya@acme.example", subject: kind.forward ? "Fwd: Deck" : kind.thread ? "Re: Deck" : "Lunch", text: "Noon?", labels: ["SENT"], ...(kind.thread ? { thread: "a" } : {}), ...copy });
    composio.fault = neverGoes;
    await send(kind);
    assert.deepEqual((await rest()).map(({ state, error }) => [state, error]), [["unsure", "Gmail didn't say whether it sent"]], `${JSON.stringify(kind)} ${name}`);
    assert.equal(composio.calls.filter(({ tool }) => neverGoes(tool)).length, 1);
  }
});

test("one copy in Sent never proves two emails with the same words", async () => {
  for (const kind of KINDS) for (const first of ["sent", "lost"] as const) {
    const { composio, mine, send, rest, desk } = setup();
    mine.add({ id: "a1", thread: "a", from: "Priya <priya@acme.example>", subject: "Deck" });
    let sends = 0;
    composio.fault = (tool) => !neverGoes(tool) ? undefined : ++sends === 1 ? first === "lost" ? "lost" : undefined : { status: 503 };
    await send({ ...kind, key: "compose-1" });
    await rest();
    await send({ ...kind, key: "compose-2" });
    await rest();
    assert.deepEqual(["compose-1", "compose-2"].map((key) => desk().outbox.item(key).state), ["sent", "unsure"], `${JSON.stringify(kind)} ${first}`);
    // Once he sends it again, it's known not to be the first one, so it goes.
    composio.fault = undefined;
    await send({ ...kind, key: "compose-2" });
    await rest();
    assert.equal(desk().outbox.item("compose-2").state, "sent");
    assert.equal(mine.messages.filter(({ labels }) => labels.includes("SENT")).length, 2);
  }
});

test("when two emails with the same words are both unanswered and one is in Sent, neither is said to have gone", async () => {
  const { composio, mine, send, rest } = setup();
  composio.fault = neverGoes;
  composio.delay = (tool) => neverGoes(tool) ? pause(20) : undefined;
  await Promise.all([send(), send({ key: "compose-2" })]);
  mine.add({ from: "Kay <kay@work.example>", to: "priya@acme.example", subject: "Lunch", text: "Noon?", labels: ["SENT"], at: Date.now() + 1000 });
  assert.deepEqual((await rest()).map(({ state }) => state), ["unsure", "unsure"]);
});

test("a copy that shows up late still counts, even after a second try that Gmail refused", async () => {
  const { composio, mine, send, rest } = setup();
  composio.fault = neverGoes;
  await send();
  const at = Date.now();
  assert.equal((await rest())[0].state, "unsure");
  await pause(1100);
  composio.fault = (tool) => tool === "GMAIL_SEND_EMAIL" ? { status: 400 } : undefined;
  await send();
  assert.equal((await rest())[0].state, "failed");
  composio.fault = undefined;
  mine.add({ from: "Kay <kay@work.example>", to: "Priya <Priya@acme.example>", subject: "Lunch", text: "Noon?", labels: ["SENT"], at });
  await send();
  assert.equal((await rest())[0].state, "sent");
  assert.equal(composio.of("GMAIL_SEND_EMAIL").length, 2);
});

test("a lost answer is still found in Sent when it also went to people in Cc and Bcc", async () => {
  for (const kind of KINDS) {
    const { composio, mine, send, rest } = setup();
    mine.add({ id: "a1", thread: "a", from: "Priya <priya@acme.example>", subject: "Deck" });
    mine.whole = false;
    composio.fault = (tool) => neverGoes(tool) && "lost";
    await send({ ...kind, to: ["priya@acme.example", "sam@acme.example"], cc: ["jo@acme.example"], bcc: ["boss@acme.example"] });
    assert.equal((await rest())[0].state, "sent", JSON.stringify(kind));
  }
});

test("an outbox from before Remy kept Gmail's id for a message still opens", async () => {
  const sql = memorySql();
  sql.exec("CREATE TABLE mail_outbox (key TEXT PRIMARY KEY, account TEXT NOT NULL, state TEXT NOT NULL, at INTEGER NOT NULL, due INTEGER, tried INTEGER, mail TEXT, thread TEXT, error TEXT)");
  sql.exec("INSERT INTO mail_outbox (key, account, state, at, mail) VALUES ('compose-1', ?, 'unsure', 1, ?)", work, JSON.stringify({ key: "compose-1", account: work, to: ["priya@acme.example"], subject: "Lunch", text: "Noon?" }));
  const courier = { deliver: async () => ({}), sent: async () => [], unclear: () => false, gone: async () => {}, reason: () => "", changed: () => {}, wake: () => {} };
  for (let i = 0; i < 2; i++) assert.equal(new MailOutbox(sql, courier).items()[0].state, "unsure");
});

test("a send found in Sent, now or after a restart, leaves no draft behind", async () => {
  for (const restarts of [false, true]) {
    const { composio, mine, ask, send, restart, rest, desk } = setup();
    const { draft } = await ask({ type: "mail.draft.save", compose: { key: "compose-1", account: work, to: ["priya@acme.example"], subject: "Lunch", text: "Noon?" } });
    composio.fault = (tool) => tool === "GMAIL_SEND_EMAIL" ? restarts ? "hang" : "lost" : undefined;
    await send({ draft });
    if (restarts) {
      while (!composio.of("GMAIL_SEND_EMAIL").length) await pause(1);
      mine.add({ from: "Kay <kay@work.example>", to: "priya@acme.example", subject: "Lunch", text: "Noon?", labels: ["SENT"], at: Date.now() });
      restart();
      await desk().outbox.run();
    }
    assert.equal((await rest())[0].state, "sent");
    assert.equal(mine.drafts.size, 0);
  }
});

test("an outbox full of long messages still fits one answer, and each can be asked for whole", async () => {
  const { ask, send } = setup();
  for (let i = 0; i < 4; i++) await send({ key: `compose-${i}`, text: `${i}${"é".repeat(200_000)}` }, 30_000);
  const answer = await ask({ type: "mail.outbox" });
  assert.ok(jsonBytes(answer) < FRAME_BYTES + 1000);
  assert.deepEqual(answer.items.map((item: MailOut) => [item.state, !!item.compose, !!item.more]).sort(), [["held", false, true], ["held", false, true], ["held", false, true], ["held", true, false]]);
  for (let i = 0; i < 4; i++) assert.equal((await ask({ type: "mail.outbox.item", key: `compose-${i}` })).item.compose.text[0], String(i));
  assert.equal((await ask({ type: "mail.outbox.item", key: "nope" })).type, "error");
  for (let i = 0; i < 4; i++) await ask({ type: "mail.unsend", key: `compose-${i}` });
});

test("no answer and nothing in Sent is unsure, never sent again on its own, and looked for before he sends it again", async () => {
  const { composio, mine, send, rest } = setup();
  composio.fault = (tool) => tool === "GMAIL_SEND_EMAIL" ? "hang" : undefined;
  await send();
  const [out] = await rest();
  assert.deepEqual([out.state, out.error, out.compose?.text], ["unsure", "Gmail didn't say whether it sent", "Noon?"]);
  assert.equal(composio.of("GMAIL_SEND_EMAIL").length, 1);
  mine.add({ from: "Kay <kay@work.example>", to: "priya@acme.example", subject: "Lunch", text: "Noon?", labels: ["SENT"], at: Date.now() });
  composio.fault = undefined;
  await send();
  assert.equal((await rest())[0].state, "sent");
  assert.equal(composio.of("GMAIL_SEND_EMAIL").length, 1);
});

test("an app that only says it wasn't successful is unsure, looked for before a second try; so is one whose Sent can't be read", async () => {
  const { composio, mine, send, rest } = setup();
  composio.fault = (tool) => tool === "GMAIL_SEND_EMAIL" ? "refused" : undefined;
  await send();
  assert.equal((await rest())[0].state, "unsure");
  composio.fault = undefined;
  mine.add({ from: "Kay <kay@work.example>", to: "priya@acme.example", subject: "Lunch", text: "Noon?", labels: ["SENT"], at: Date.now() });
  await send();
  assert.equal((await rest())[0].state, "sent");
  assert.equal(composio.of("GMAIL_SEND_EMAIL").length, 1);
  composio.fault = () => ({ status: 500 });
  await send({ key: "compose-2" });
  assert.equal((await rest())[0].state, "unsure");
});

test("a restart in the middle of sending looks in Sent and never sends it a second time", async () => {
  for (const arrived of [true, false]) {
    const { composio, mine, send, restart, rest, desk } = setup();
    composio.fault = (tool) => tool === "GMAIL_SEND_EMAIL" ? "hang" : undefined;
    await send();
    while (!composio.of("GMAIL_SEND_EMAIL").length) await pause(1);
    if (arrived) mine.add({ from: "Kay <kay@work.example>", to: "priya@acme.example", subject: "Lunch", text: "Noon?", labels: ["SENT"], at: Date.now() });
    restart();
    assert.ok(desk().outbox.next(), "the brain is woken for it");
    await desk().outbox.run();
    assert.equal((await rest())[0].state, arrived ? "sent" : "unsure");
    assert.equal(composio.of("GMAIL_SEND_EMAIL").length, 1);
  }
});

test("a message the brain couldn't send for a long while waits for him instead of going out late", async () => {
  const { composio, send, sql, restart, rest } = setup();
  await send({}, 500);
  sql.exec("UPDATE mail_outbox SET due = ?", Date.now() - LATE_MS - 1);
  const desk = restart();
  await desk.outbox.run();
  assert.deepEqual((await rest()).map((out) => [out.state, out.error]), [["failed", "It wasn't sent in time"]]);
  assert.equal(composio.of("GMAIL_SEND_EMAIL").length, 0);
});

test("what can't be sent says why before it's held", async () => {
  const { composio, send } = setup();
  for (const [compose, error] of [
    [{ to: [] }, "Add someone to send it to"], [{ to: ["Priya"] }, '"Priya" isn\'t an email address'], [{ to: ["a@b.example, c@d.example"] }, /isn't an email address/],
    [{ subject: "", text: " " }, "There's nothing to send yet"], [{ thread: "a", text: "" }, "There's nothing to send yet"], [{ account: "ca_work" }, "That mailbox isn't connected"],
    [{ text: "字".repeat(200_000) }, "That message is too long"], [{ to: Array.from({ length: 101 }, (_, i) => `p${i}@x.example`) }, /at most 100/], [{ text: "x".repeat(500_001) }, "That message is too long"],
    [{ files: [{ key: "k", name: "a", mime: "text/plain", size: 21 * 1024 * 1024 }] }, /20 MB/], [{ key: "x" }, "That message couldn't be read"],
  ] as [Partial<MailCompose>, string | RegExp][]) {
    const answer = await send(compose);
    assert.equal(answer.type, "error");
    if (typeof error === "string") assert.equal(answer.error, error);
    else assert.match(answer.error, error);
  }
  assert.equal((await send({ subject: "a\r\nBcc: spy@x.example" }, 300)).items[0].subject, "a Bcc: spy@x.example");
  assert.equal(composio.calls.length, 0);
});

test("changes cover the whole conversation, undo themselves, and name the ones that failed", async () => {
  const { composio, mine, ask } = setup();
  for (const id of ["a", "b", "c"]) for (const n of [1, 2]) mine.add({ id: `${id}${n}`, thread: id, from: "x@y.example", labels: ["INBOX", "UNREAD"] });
  const labels = (id: string) => mine.thread(id).map((one) => [...one.labels].sort().join());
  const change = (change: unknown, threads = ["a", "b"]) => ask({ type: "mail.change", account: work, threads, change });
  const steps: [unknown, string][] = [["archive", "UNREAD"], ["inbox", "INBOX,UNREAD"], ["read", "INBOX"], ["star", "INBOX,STARRED"], ["unstar", "INBOX"], ["trash", "TRASH"], ["untrash", "INBOX"],
    ["spam", "SPAM"], ["not_spam", "INBOX"], [{ label: "Label_1", on: true }, "INBOX,Label_1"], [{ label: "Label_1", on: false }, "INBOX"], ["unread", "INBOX,UNREAD"]];
  for (const [what, after] of steps) {
    assert.deepEqual((await change(what)).failed, []);
    assert.deepEqual([...labels("a"), ...labels("b")], [after, after, after, after], JSON.stringify(what));
  }
  assert.deepEqual(labels("c"), ["INBOX,UNREAD", "INBOX,UNREAD"]);
  composio.fault = (_tool, _account, args) => args.thread_id === "b" ? { status: 400 } : undefined;
  const partly = await change("archive");
  assert.deepEqual([partly.done, partly.failed], [["a"], [{ thread: "b", error: "Gmail turned that down" }]]);
  for (const bad of ["explode", "constructor", { label: "INBOX", on: false }, { label: "Label_1" }, null]) assert.equal((await change(bad)).type, "error");
  assert.equal((await change("archive", Array.from({ length: 101 }, (_, i) => `t${i}`))).error, "Change up to 100 at a time");
});

test("saving while he types keeps one draft, survives it being deleted elsewhere, and stops once it's on its way", async () => {
  const { composio, mine, ask, send } = setup();
  const save = (text: string, extra: Partial<MailCompose> = {}) => ask({ type: "mail.draft.save", compose: { key: "compose-1", account: work, to: [], subject: "Plan", text, ...extra } });
  const [first, second] = await Promise.all([save("a"), save("ab")]);
  assert.equal(first.draft, second.draft);
  assert.deepEqual(mine.messages.map((one) => [one.labels.join(), one.text]), [["DRAFT", "ab"]]);
  mine.messages.length = 0;
  mine.drafts.clear();
  const third = await save("abc", { draft: first.draft });
  assert.deepEqual(mine.messages.map((one) => one.text), ["abc"]);
  assert.equal((await ask({ type: "mail.draft.discard", account: work, draft: third.draft })).type, "ok");
  assert.equal((await ask({ type: "mail.draft.discard", account: work, draft: third.draft })).type, "ok");
  assert.equal(mine.messages.length, 0);
  await send({}, 300);
  assert.equal((await save("late")).error, "It's already on its way");
  assert.equal(composio.of("GMAIL_CREATE_EMAIL_DRAFT").length, 2);
});

test("a file gets somewhere to go, and what's sent carries it", async () => {
  const { composio, other, ask, send, rest } = setup();
  const file = { type: "mail.upload", account: home, name: "../Deck final.pdf", mime: "application/pdf", md5: "0".repeat(32), size: 1000 };
  const put = await ask(file);
  assert.deepEqual([put.type, put.url, put.headers], ["mail.upload", "https://files.example.com/put", undefined]);
  assert.match(put.key, /^requests\/gmail\/GMAIL_SEND_EMAIL\/\d+-\.\. Deck final\.pdf$/);
  await send({ account: home, files: [{ key: put.key, name: "Deck final.pdf", mime: "application/pdf", size: 1000 }] });
  assert.equal((await rest())[0].state, "sent");
  assert.deepEqual(other.messages[0].files, [{ id: put.key, name: "Deck final.pdf", mime: "application/pdf" }]);
  composio.storage = "azure_blob_storage";
  assert.deepEqual((await ask(file)).headers, { "x-ms-blob-type": "BlockBlob" });
  const before = composio.requests.length;
  for (const wrong of [{ size: 21 * 1024 * 1024 }, { size: -1 }, { md5: "x" }, { mime: "pdf" }, { name: 4 }, { account: "nope" }]) assert.equal((await ask({ ...file, ...wrong })).type, "error");
  assert.equal(composio.requests.length, before);
  composio.refuseFiles = 503;
  assert.equal((await ask(file)).error, "Gmail didn't answer");
});

test("a draft goes with the files it already has in Gmail and his latest words, and only once", async () => {
  const { composio, mine, ask, send, rest } = setup();
  const files = [{ id: "f", name: "lease.pdf", mime: "application/pdf" }];
  const saved = (id: string) => mine.drafts.set(id, mine.add({ from: "Kay <kay@work.example>", to: "priya@acme.example", subject: "Lease", labels: ["DRAFT"], text: "so far", files }).id);
  saved("r-1");
  await ask({ type: "mail.draft.save", compose: { key: "compose-1", account: work, to: ["priya@acme.example"], subject: "Lease", text: "nearly", draft: "r-1" } });
  await send({ subject: "Lease", text: "Signed", draft: "r-1", draft_files: true });
  assert.equal((await rest())[0].state, "sent");
  assert.deepEqual(mine.messages.map((one) => [one.labels, one.text, one.files]), [[["SENT"], "Signed", files]]);
  assert.deepEqual([composio.of("GMAIL_SEND_EMAIL").length, composio.of("GMAIL_SEND_DRAFT").length, composio.of("GMAIL_DELETE_DRAFT").length], [0, 1, 0]);

  saved("r-2");
  composio.fault = (tool) => tool === "GMAIL_UPDATE_DRAFT" ? { status: 500 } : undefined;
  await send({ key: "compose-2", text: "Changed", draft: "r-2", draft_files: true });
  assert.deepEqual((await rest())[0].error, "Gmail couldn't save what you changed");
  assert.equal((await rest())[0].state, "failed");
  assert.equal(composio.of("GMAIL_SEND_DRAFT").length, 1);

  composio.fault = (tool) => tool === "GMAIL_SEND_DRAFT" ? "lost" : undefined;
  await send({ key: "compose-2", subject: "Lease", text: "Changed", draft: "r-2", draft_files: true });
  assert.equal((await rest())[0].state, "sent");
  for (const wrong of [{ draft: undefined }, { files: [{ key: "k", name: "a", mime: "a/b", size: 1 }] }, { forward: "a1" }]) assert.equal((await send({ key: "compose-3", draft: "r-2", draft_files: true, ...wrong })).type, "error");
});
