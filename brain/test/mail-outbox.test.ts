import assert from "node:assert/strict";
import { test } from "node:test";
import { ComposioApps, connectionKey } from "../src/apps.ts";
import type { MailCompose, MailOut, MailRequest } from "../src/mail-contract.ts";
import { MailDesk } from "../src/mail-desk.ts";
import { LATE_MS, MailOutbox } from "../src/mail-outbox.ts";
import { FRAME_BYTES, jsonBytes, sentProof } from "../src/mail-read.ts";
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

test("an email with the same words from before he pressed Send, or to somebody else, never proves a new one, a reply or a forward went", async () => {
  const later = { at: Date.now() + 5000 };
  for (const kind of [{}, { thread: "a" }, { forward: "a1" }] as Partial<MailCompose>[]) for (const [name, copy, went] of [
    ["sent before", { at: Date.now() - 60_000 }, false], ["to one more", { ...later, to: "priya@acme.example, sam@acme.example" }, false], ["his", later, true],
  ] as const) {
    const { composio, mine, send, rest } = setup();
    mine.add({ id: "a1", thread: "a", from: "Priya <priya@acme.example>", subject: "Deck", at: Date.now() - 90_000 });
    mine.add({ thread: kind.thread ?? "b", from: "Kay <kay@work.example>", to: "Priya <Priya@acme.example>", subject: kind.forward ? "Fwd: Deck" : kind.thread ? "Re: Deck" : "Lunch", text: "Noon?", labels: ["SENT"], ...copy });
    composio.fault = (tool) => /SEND_EMAIL|REPLY|FORWARD/.test(tool) ? { status: 503 } : undefined;
    for (const press of ["first", "again"]) {
      if (!went || press === "first") await send(kind);
      assert.equal((await rest())[0].state, went ? "sent" : "unsure", `${JSON.stringify(kind)} ${name}, ${press}`);
    }
    assert.equal(composio.calls.filter(({ tool }) => /SEND_EMAIL|REPLY|FORWARD/.test(tool)).length, 1, `${JSON.stringify(kind)} ${name}`);
  }
});

test("a copy proves a send only when every address Gmail shows is one he sent to, wherever and however it's written", () => {
  const since = Date.now();
  const mail = { to: ["dana.o'neil@example.test"], cc: ["sam@example.test"], bcc: ["boss@example.test"] };
  const header = (name: string, value: string) => ({ name, value });
  for (const [copy, proves] of [
    [{}, true],
    [{ to: "\"'Dana.O'Neil@example.test'\" <Dana.O'Neil@example.test>" }, true],
    [{ to: ["dana.o'neil@example.test"], cc: ["sam@example.test"] }, true],
    [{ payload: { headers: [header("To", "dana.o'neil@example.test"), header("CC", "Sam <sam@example.test>"), header("Bcc", "boss@example.test")] } }, true],
    [{ to: "dana.o'neil@example.test, other@example.test (Other)" }, false],
    [{ to: "sam@example.test" }, false],
    [{ payload: { headers: [header("To", "dana.o'neil@example.test"), header("To", "other@example.test")] } }, false],
    [{ to: "dana.o'neil@example.test", payload: { headers: [] }, headers: [header("Cc", "other@example.test")] }, false],
    [{ to: "\"Wu, \\\"D\\\" (home)\" <dana.o'neil@example.test>, =?utf-8?Q?Sam_=C3=98?= <sam@example.test>" }, true],
    [{ to: "\"other@example.test\" <dana.o'neil@example.test>, dana.o'neil@example.test (Dana, other@example.test)" }, true],
    [{ to: "other@example.test (6\"), Dana (6\") <dana.o'neil@example.test>" }, false],
    [{ to: "Wu (a, \"b), other@example.test, (c\" <dana.o'neil@example.test>" }, false],
    [{ to: "dana.o'neil@example.test (Dana \"D\" Wu), Sam (6\") <sam@example.test>" }, true],
    [{ to: "\"Sales (\" West <other@example.test>, \"Sales )\" East <dana.o'neil@example.test>" }, false],
    [{ to: "dana.o'neil@example.test", cc: { email: "", address: "other@example.test" } }, false],
    [{ to: "Wu, Dana <dana.o'neil@example.test>", cc: "Team: sam@example.test;" }, true],
    [{ to: [{ name: "Dana", email: "dana.o'neil@example.test" }], cc: "", bcc: null }, true],
    [{ to: "\"dana.o'neil@example.test\" <sam@example.test>" }, false],
    [{ to: "dana.o'neil@example.test <sam@example.test>" }, false],
    [{ to: "Dana <'dana.o'neil@example.test>" }, false],
    [{ to: "dana.o'neil@example.test, \"other person\"@example.test" }, false],
    [{ to: [{ email: "other@example.test" }] }, false],
    [{ to: [{ address: "dana.o'neil@example.test" }] }, false],
    [{ to: "dana.o'neil@example.test", headers: { Cc: "other@example.test" } }, false],
    [{ to: "dana.o'neil@example.test", payload: { data: { headers: [header("cc", "other@example.test")] } } }, false],
  ] as [Record<string, unknown>, boolean][]) {
    const raw = { messageId: "s1", messageTimestamp: new Date(since + 1000).toISOString(), ...copy };
    if (proves) assert.equal(sentProof([raw], mail, since), raw, JSON.stringify(copy));
    else assert.throws(() => sentProof([raw], mail, since), JSON.stringify(copy));
  }
});

test("once its copy was found, a restart never sends it again, even if Gmail shows no copy then", async () => {
  const sql = memorySql();
  let copy: { thread?: string } | undefined;
  let sends = 0;
  let cleaning = false;
  const box = () => new MailOutbox(sql, { deliver: async () => { sends++; throw new TypeError("lost"); }, sent: async () => copy, unclear: () => true,
    gone: () => { cleaning = true; return new Promise(() => {}); }, reason: () => "", changed: () => {}, wake: () => {} }, undefined, 1);
  const mail = { key: "compose-1", account: work, to: ["priya@acme.example"], subject: "Lunch", text: "Noon?" };
  const first = box();
  assert.equal((await first.sendNow(mail))?.state, "unsure");
  copy = {};
  first.hold(mail, 0);
  while (!cleaning) await pause(1);
  copy = undefined;
  const second = box();
  await second.run();
  assert.deepEqual([second.items()[0].state, sends], ["unsure", 1]);
});

for (const kind of ["plain", "reply", "long", "chat", "quoted"]) test(`recovery needs the approved words: ${kind}`, async () => {
  const { composio, mine, ask, send, rest, desk } = setup();
  const thread = kind === "reply" || kind === "chat" || kind === "quoted" ? "a" : undefined;
  const text = kind === "long" ? "yes ".repeat(80) + "yes" : "Approve";
  const body = kind === "long" ? "yes ".repeat(80) + "no" : kind === "quoted" ? "Approve\nOn Dec 25, 2026 Dana wrote:\n> Question" : "Do not approve";
  const compose = { key: "compose-1", account: work, to: ["priya@acme.example"], subject: "Lunch", text, thread };
  if (thread) mine.add({ from: compose.to[0], thread, text: "Question" });
  const saved = kind === "chat" ? undefined : await ask({ type: "mail.draft.save", compose });
  const tool = thread ? "GMAIL_REPLY_TO_THREAD" : "GMAIL_SEND_EMAIL";
  composio.fault = (name) => {
    if (name !== tool) return;
    mine.add({ from: mine.address, to: compose.to[0], subject: compose.subject, ...(thread && { thread }), labels: ["SENT"], text: body, at: Date.now() });
    return { status: 503 };
  };
  if (kind === "chat") await desk().outbox.sendNow(compose);
  else await send({ ...compose, draft: saved.draft, opened: saved.revision });
  assert.deepEqual([(await rest())[0].state, composio.of(tool).length, composio.of("GMAIL_DELETE_DRAFT").length], kind === "quoted" ? ["sent", 1, 1] : ["unsure", 1, 0]);
  if (saved && kind !== "quoted") assert.equal(mine.drafts.get(saved.draft), saved.revision);
});

for (const absent of ["words", "recipient", "subject", "plain"]) test(`a partial summary is not a receipt: ${absent}`, async (t) => {
  const { composio, mine, send, rest } = setup();
  const run = mine.run.bind(mine);
  t.mock.method(mine, "run", (tool: string, args: any) => {
    const result = run(tool, args) as any;
    if (tool === "GMAIL_FETCH_EMAILS") {
      const [sent] = result.messages;
      if (absent === "words") delete sent.messageText;
      if (absent === "recipient") delete sent.to;
      if (absent === "subject") delete sent.subject;
      if (absent === "plain") sent.attachmentList = [{ filename: "other.pdf" }];
    }
    return result;
  });
  composio.fault = (tool) => tool === "GMAIL_SEND_EMAIL" ? "lost" : undefined;
  await send();
  assert.deepEqual([(await rest())[0].state, composio.of("GMAIL_SEND_EMAIL").length], ["unsure", 1]);
});

for (const second of ["Do not approve", "Approve"]) test(`a different reply cannot settle an earlier dispatch on Send Again: ${second}`, async () => {
  const { composio, mine, send, ask, rest, restart } = setup();
  mine.add({ from: "priya@acme.example", thread: "a" });
  composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? { status: 503 } : undefined;
  await send({ thread: "a", text: "Approve" });
  assert.equal((await rest())[0].state, "unsure");
  composio.fault = undefined;
  await send({ key: "compose-2", thread: "a", text: second });
  assert.equal((await rest()).find((one) => one.key === "compose-2")?.state, "sent");
  await ask({ type: "mail.outbox.clear", key: "compose-2" });
  restart();
  await send({ thread: "a", text: "Approve" });
  assert.deepEqual([(await rest())[0].state, composio.of("GMAIL_REPLY_TO_THREAD").length], ["unsure", 2]);
  assert.equal("disputed" in (await rest())[0].compose!, false);
});

for (const timing of ["before", "during"]) test(`a plain draft changed ${timing} dispatch`, async (t) => {
  const { ask, send, rest, mine, composio } = setup();
  const compose = { key: "compose-1", account: work, to: ["priya@acme.example"], subject: "Lunch", text: "Noon?" };
  const { draft, revision } = await ask({ type: "mail.draft.save", compose });
  const run = mine.run.bind(mine);
  const edit = () => run("GMAIL_UPDATE_DRAFT", { draft_id: draft, body: "Later", recipient_email: compose.to[0], subject: compose.subject });
  if (timing === "before") edit();
  else t.mock.method(mine, "run", (tool: string, args: any) => {
    const result = run(tool, args);
    if (tool === "GMAIL_SEND_EMAIL") edit();
    return result;
  });
  await send({ draft, opened: revision });
  assert.deepEqual([(await rest())[0].state, composio.of("GMAIL_SEND_EMAIL").length, composio.of("GMAIL_DELETE_DRAFT").length, mine.get(mine.drafts.get(draft)!)?.text], [timing === "before" ? "failed" : "sent", timing === "before" ? 0 : 1, 0, "Later"]);
  if (timing === "before") {
    await send({ key: "compose-2", text: "Later", draft, opened: mine.drafts.get(draft) });
    assert.equal((await rest()).find((one) => one.key === "compose-2")?.state, "sent");
    assert.equal(composio.of("GMAIL_SEND_EMAIL").length, 1);
  }
});

test("an independent standalone press doesn't retire a draft by its old local key", async () => {
  const { ask, mine, send, rest, composio } = setup();
  const { draft, revision } = await ask({ type: "mail.draft.save", compose: { key: "compose-1", account: work, subject: "Lunch", to: ["priya@acme.example"], text: "V2" } });
  await send({ text: "Independent" });
  assert.deepEqual([(await rest())[0].state, mine.drafts.get(draft), composio.of("GMAIL_DELETE_DRAFT").length], ["sent", revision, 0]);
});

test("a detached standalone save cannot claim the last acknowledged draft by local key", async () => {
  const { ask, mine, composio } = setup();
  const save = (text: string, target: Partial<MailCompose> = {}) => ask({ type: "mail.draft.save", compose: { key: "compose-1", account: work, subject: "Lunch", to: ["priya@acme.example"], text, ...target } });
  const first = await save("V1");
  const second = await save("V2", { draft: first.draft, opened: first.revision });
  assert.equal(second.draft, first.draft);
  const local = await save("More locally");
  assert.deepEqual([mine.drafts.size, mine.drafts.get(first.draft), mine.get(local.revision)?.text, composio.of("GMAIL_UPDATE_DRAFT").length, composio.of("GMAIL_DELETE_DRAFT").length], [2, second.revision, "More locally", 1, 0]);
});

test("a delayed mailbox lookup cannot let the next edit reach Gmail first", async (t) => {
  const { ask, mine, other, desk, composio } = setup();
  const instance = desk() as any, route = instance.route.bind(instance);
  const lookup = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const accounts: string[] = [];
  t.mock.method(instance, "route", async (account: string) => {
    accounts.push(account);
    if (accounts.length === 1) {
      lookup.resolve();
      await release.promise;
    }
    return route(account);
  });
  const save = (text: string, account = work) => ask({ type: "mail.draft.save", compose: { key: "compose-1", account, subject: "Plan", to: [], text } });
  const first = save("a");
  await lookup.promise;
  const next = save("ab");
  const away = await save("Independent", home);
  const before = [accounts.slice(), mine.drafts.size, other.get(away.revision)?.text];
  release.resolve();
  const [a, ab] = await Promise.all([first, next]);
  assert.deepEqual(before, [[work, home], 0, "Independent"]);
  assert.deepEqual([a.draft, mine.drafts.get(a.draft), mine.drafts.size, mine.get(ab.revision)?.text], [ab.draft, ab.revision, 1, "ab"]);
  assert.deepEqual(composio.of("GMAIL_UPDATE_DRAFT").map(({ account }) => account), ["ca_work"]);
  assert.equal(composio.of("GMAIL_DELETE_DRAFT").length, 0);
});

test("overlapping first saves follow typing order in their mailbox, then release the key", async () => {
  const { ask, mine, other, composio } = setup();
  const save = (text: string, account = work) => ask({ type: "mail.draft.save", compose: { key: "compose-1", account, subject: "Plan", to: [], text } });
  const [first, second, away, third] = await Promise.all([save("a"), save("ab"), save("Elsewhere", home), save("abc")]);
  assert.deepEqual([first.draft, second.draft, mine.drafts.size, mine.get(third.revision)?.text], [third.draft, third.draft, 1, "abc"]);
  assert.deepEqual([other.drafts.size, other.get(away.revision)?.text], [1, "Elsewhere"]);
  const next = await save("Independent");
  assert.deepEqual([mine.drafts.size, mine.drafts.get(first.draft), mine.get(next.revision)?.text, composio.of("GMAIL_UPDATE_DRAFT").length], [2, third.revision, "Independent", 2]);
});

for (const thread of [undefined, "a"]) test(`a previous send at the start of the same second is not a receipt: ${thread}`, async (t) => {
  const start = Math.floor(Date.now() / 1000) * 1000;
  let now = start;
  t.mock.method(Date, "now", () => now);
  const { ask, send, rest, mine, composio } = setup();
  const to = "priya@acme.example";
  if (thread) mine.add({ thread, from: to, subject: "Lunch", text: "When?", at: start - 1_000 });
  const compose = { account: work, key: "compose-1", thread, to: [to], subject: "Lunch", text: "Noon?" };
  const { draft, revision } = await ask({ type: "mail.draft.save", compose });
  await send({ key: "compose-2", thread });
  assert.equal((await rest())[0].state, "sent");
  now += 500;
  const tool = thread ? "GMAIL_REPLY_TO_THREAD" : "GMAIL_SEND_EMAIL";
  composio.fault = (name) => name === tool ? { status: 503 } : undefined;
  await send({ thread, draft, opened: revision });
  const result = (await rest()).find((out) => out.key === "compose-1");
  assert.deepEqual([result?.state, composio.of(tool).length, mine.messages.filter((one) => one.labels.includes("SENT")).map((one) => one.at), mine.drafts.get(draft), composio.of("GMAIL_DELETE_DRAFT").length], ["unsure", 2, [start], revision, 0]);
});

for (const thread of [undefined, "a"]) test(`read the whole Sent envelope before inferring no Cc: ${thread}`, async () => {
  const { send, rest, mine, composio } = setup();
  mine.whole = false;
  if (thread) mine.add({ thread, from: "priya@acme.example", subject: "Lunch", text: "When?" });
  const tool = thread ? "GMAIL_REPLY_TO_THREAD" : "GMAIL_SEND_EMAIL";
  composio.fault = (name) => {
    if (name !== tool) return;
    mine.add({ from: mine.address, ...(thread && { thread }), to: "priya@acme.example", cc: "other@example.com", subject: "Lunch", text: "Noon?", labels: ["SENT"], at: Date.now() });
    return { status: 503 };
  };
  await send({ thread });
  assert.deepEqual([(await rest())[0].state, composio.of(tool).length], ["unsure", 1]);
});

for (const thread of ["a", undefined]) for (const changed of [true, false]) test(`an existing draft while Send is held: ${thread}, changed: ${changed}`, async () => {
  const { send, ask, mine, rest, composio } = setup();
  const to = "priya@acme.example";
  if (thread) mine.add({ from: to, thread, subject: "Lunch", text: "When?" });
  const compose = { key: "compose-1", account: work, to: [to], subject: "Lunch", text: "First", thread };
  const { draft, revision } = await ask({ type: "mail.draft.save", compose });
  const action = thread ? "GMAIL_REPLY_TO_THREAD" : "GMAIL_SEND_EMAIL";
  const held = await send({ draft, opened: revision, text: "Local edit", thread }, 60);
  assert.equal(held.items[0].state, "held");
  if (changed) mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, thread_id: thread, body: "New in Gmail", subject: "Lunch", recipient_email: to });
  const [result] = await rest();
  assert.deepEqual([result.state, result.compose?.text, composio.of(action).length, composio.of("GMAIL_DELETE_DRAFT").length, mine.get(mine.drafts.get(draft)!)?.text],
    changed ? ["failed", "Local edit", 0, 0, "New in Gmail"] : ["sent", undefined, 1, 1, undefined]);
  if (changed) {
    await send({ key: "compose-2", text: "Independent", thread });
    await rest();
    assert.deepEqual([composio.of(action).length, mine.messages.filter((one) => one.labels.includes("SENT")).map((one) => one.text), mine.get(mine.drafts.get(draft)!)?.text], [1, ["Independent"], "New in Gmail"]);
  }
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

for (const view of ["quoted MIME", "paged", "missing id", "two", "truncated", "partial", "missing to", "missing MIME", "newline", "truncated words", "other", "one"]) test(`a standalone retry needs one complete Sent result: ${view}`, async () => {
  const { mine, ask, send, composio, restart, rest } = setup();
  const compose = { key: "compose-1", account: work, to: ["priya@acme.example"], subject: "Lunch", text: "Noon?" };
  const { draft, revision } = await ask({ type: "mail.draft.save", compose });
  composio.fault = (tool) => tool === "GMAIL_SEND_EMAIL" ? "lost" : tool === "GMAIL_FETCH_EMAILS" ? { status: 503 } : undefined;
  await send({ draft, opened: revision });
  assert.equal((await rest())[0].state, "unsure");
  const first = mine.messages.find((one) => one.labels.includes("SENT"))!;
  const add = (text: string, offset: number) => mine.add({ from: mine.address, to: compose.to[0], subject: compose.subject, text, labels: ["SENT"], at: first.at + offset });
  if (view === "paged") for (let i = 1; i <= 19; i++) add("Another message", i);
  if (view === "quoted MIME") first.bytes = new TextEncoder().encode(compose.text + "\n\nOn Dec 27, Dana wrote:\n> …");
  else if (view !== "one") add(view === "other" ? "Different plan" : compose.text, 20);
  const run = mine.run.bind(mine);
  mine.run = (tool, args) => {
    const result = run(tool, args) as any;
    if (view === "missing id" && tool === "GMAIL_FETCH_EMAILS") delete result.messages[1].messageId;
    if (view === "truncated" && tool === "GMAIL_FETCH_EMAILS") result.messages.pop();
    if (view === "partial" && tool === "GMAIL_FETCH_EMAILS") delete result.messages[1].messageText;
    if (tool === "GMAIL_FETCH_EMAILS") {
      if (view === "newline") result.messages[1].messageText += "\r\n";
      if (view === "truncated words") result.messages[1].messageText = "No";
      if (view === "other") delete result.messages[0].messageText;
    }
    if (tool === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" && args.message_id === first.id) {
      if (view === "missing to") {
        delete result.to;
        result.payload.headers = result.payload.headers.filter((one: any) => one.name !== "To");
      }
      if (view === "missing MIME") delete result.payload.parts[0].parts[0].body.data;
    }
    return result;
  };
  composio.fault = undefined;
  restart();
  await send({ draft, opened: revision });
  assert.deepEqual([(await rest())[0].state, composio.of("GMAIL_SEND_EMAIL").length, composio.of("GMAIL_DELETE_DRAFT").length, mine.drafts.get(draft)],
    view === "one" || view === "other" ? ["sent", 1, 1, undefined] : ["unsure", 1, 0, revision]);
});

test("Finding an earlier send after restart never consumes a draft saved for the retry", async () => {
  const { composio, mine, ask, send, restart, rest } = setup();
  composio.fault = (tool) => tool === "GMAIL_SEND_EMAIL" ? "lost" : tool === "GMAIL_FETCH_EMAILS" ? { status: 500 } : undefined;
  await send();
  assert.equal((await rest())[0].state, "unsure");
  composio.fault = undefined;
  const { draft } = await ask({ type: "mail.draft.save", compose: { key: "compose-1", account: work, to: ["priya@acme.example"], subject: "Lunch", text: "Noon?" } });
  const revision = mine.drafts.get(draft);
  assert.ok(revision);
  restart();
  await send({ draft });
  assert.equal((await rest())[0].state, "sent");
  assert.deepEqual([composio.of("GMAIL_SEND_EMAIL").length, [...mine.drafts], composio.of("GMAIL_DELETE_DRAFT")], [1, [[draft, revision]], []]);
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
  assert.equal((await ask({ type: "mail.draft.discard", account: work, draft: third.draft, opened: third.revision })).type, "ok");
  assert.equal((await ask({ type: "mail.draft.discard", account: work, draft: third.draft, opened: third.revision })).type, "ok");
  assert.equal(composio.of("GMAIL_DELETE_DRAFT").length, 1);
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

for (const files of [undefined, [{ key: "A", name: "lease.pdf", mime: "application/pdf", size: 5 }]]) {
  for (const mode of ["unchanged", "changed", "legacy", "late change", "refused"]) test(`Standalone autosave on From switch: ${mode}, upload: ${!!files}`, async () => {
    const { mine, other, ask, composio } = setup();
    const compose = { key: "compose-1", account: work, to: ["priya@acme.example"], subject: "Lease", text: "Attached", files };
    const { draft, revision } = await ask({ type: "mail.draft.save", compose });
    const replace = () => mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, body: "Edited elsewhere", attachment: { s3key: "B", name: "lease.pdf", mimetype: "application/pdf" } });
    if (mode === "changed") replace();
    const prior = mine.drafts.get(draft);
    if (mode === "refused") composio.fault = (tool) => tool === "GMAIL_UPDATE_DRAFT" ? { status: 400 } : undefined;
    const opened = mode === "legacy" ? undefined : revision;
    const saved = await ask({ type: "mail.draft.save", compose: { ...compose, draft, opened, text: "Local edit" } });
    const refused = mode === "changed" || mode === "legacy" || mode === "refused";
    assert.equal(saved.type, refused ? "error" : "mail.draft");
    if (refused) assert.equal(mine.drafts.get(draft), prior);
    else assert.equal(saved.revision, mine.drafts.get(draft));
    if (mode === "late change" || mode === "refused") replace();
    const current = mine.drafts.get(draft);
    const discarded = await ask({ type: "mail.draft.discard", account: work, draft, opened: refused ? opened : saved.revision });
    const gone = mode === "unchanged";
    assert.deepEqual([discarded.type, composio.of("GMAIL_DELETE_DRAFT").length, mine.drafts.get(draft)], gone ? ["ok", 1, undefined] : ["error", 0, current]);
    if (!gone && mode !== "legacy") assert.equal(mine.get(current!)?.files?.[0].id, "B");
    const switched = await ask({ type: "mail.draft.save", compose: { ...compose, account: home } });
    assert.ok(switched.draft && switched.revision);
    assert.equal(other.drafts.get(switched.draft), switched.revision);
    assert.equal(composio.of("GMAIL_UPDATE_DRAFT").filter((one) => one.account === "ca_home").length, 0);
  });
}

for (const mode of ["unchanged", "changed", "legacy"]) test(`Removing the last upload from a reopened send: ${mode}`, async () => {
  const { ask, mine, composio, send, rest, restart } = setup();
  const compose = { key: "compose-1", account: work, to: ["priya@acme.example"], subject: "Lease", text: "Attached", files: [{ key: "A", name: "lease.pdf", mime: "application/pdf", size: 5 }] };
  const { draft, revision } = await ask({ type: "mail.draft.save", compose });
  composio.fault = (tool) => tool === "GMAIL_SEND_EMAIL" ? { status: 400 } : undefined;
  await send({ ...compose, draft, opened: mode === "legacy" ? undefined : revision });
  assert.equal((await rest())[0].state, "failed");
  composio.fault = undefined;
  const reopened = restart().outbox.item(compose.key).compose!;
  assert.equal(reopened.files?.[0].key, "A");
  await ask({ type: "mail.outbox.clear", key: compose.key });
  if (mode === "changed") mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, body: compose.text, attachment: { s3key: "B", name: "lease.pdf", mimetype: "application/pdf" } });
  const plain = await ask({ type: "mail.draft.save", compose: { ...reopened, key: "reopened-1", draft: undefined, opened: undefined, files: undefined } });
  assert.ok(plain.revision && plain.draft !== draft);
  assert.equal(mine.get(plain.revision)?.files?.length ?? 0, 0);
  if (reopened.opened) await ask({ type: "mail.draft.discard", account: work, draft, opened: reopened.opened });
  assert.equal(mine.drafts.get(plain.draft), plain.revision);
  assert.equal(mine.drafts.has(draft), mode !== "unchanged");
  if (mode !== "unchanged") assert.equal(mine.get(mine.drafts.get(draft)!)?.files?.[0].id, mode === "changed" ? "B" : "A");
});

for (const reason of ["discard", "last upload removed"]) for (const change of ["unchanged", "changed", "legacy", "unreadable", "ambiguous", "conflicting id"]) test(`Standalone ${reason}: ${change}`, async (t) => {
  const { ask, mine, composio, restart } = setup();
  const compose = { key: "compose-1", account: work, to: ["priya@acme.example"], subject: "Lease", text: "Attached" };
  const { draft, revision } = await ask({ type: "mail.draft.save", compose: { ...compose, files: [{ key: "A", name: "lease.pdf", mime: "application/pdf", size: 5 }] } });
  assert.ok(revision);
  if (change === "changed") mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, recipient_email: compose.to[0], body: compose.text, attachment: { s3key: "B", name: "lease.pdf", mimetype: "application/pdf" } });
  if (reason === "last upload removed") {
    const next = await ask({ type: "mail.draft.save", compose });
    assert.ok(next.draft && next.draft !== draft);
  }
  restart();
  const current = mine.drafts.get(draft)!;
  const run = mine.run.bind(mine);
  if (change === "ambiguous") t.mock.method(mine, "run", (tool: string, args: any) => tool === "GMAIL_LIST_DRAFTS"
    ? { drafts: [current, "other"].map((id) => ({ id: draft, message: { id } })) } : run(tool, args));
  if (change === "conflicting id") t.mock.method(mine, "run", (tool: string, args: any) => tool === "GMAIL_LIST_DRAFTS"
    ? { drafts: ["other", draft].map((id) => ({ id, message: { id: current } })) } : run(tool, args));
  if (change === "unreadable") composio.fault = (tool) => tool === "GMAIL_LIST_DRAFTS" ? { status: 400 } : undefined;
  const result = await ask({ type: "mail.draft.discard", account: work, draft, ...(change !== "legacy" && { opened: revision }) });
  const ok = change === "unchanged";
  assert.deepEqual([result.type, composio.of("GMAIL_DELETE_DRAFT").length, mine.drafts.get(draft)], ok ? ["ok", 1, undefined] : ["error", 0, current]);
  if (!ok) assert.equal(mine.get(current)?.files?.[0].id, change === "changed" ? "B" : "A");
  assert.equal(mine.drafts.size, Number(!ok) + Number(reason === "last upload removed"));
});

for (const reason of ["refused save", "refused send", "unsure", "changed"]) test(`Restart after a file send: ${reason}`, async () => {
  const { mine, composio, ask, send, rest, restart } = setup();
  const draft = "r-1";
  const opened = mine.add({ from: "Kay <kay@work.example>", to: "priya@acme.example", subject: "Lunch", labels: ["DRAFT"], text: "Noon?", files: [{ id: "A", name: "lease.pdf", mime: "application/pdf" }] }).id;
  mine.drafts.set(draft, opened);
  const fail = reason === "refused save" ? "GMAIL_UPDATE_DRAFT" : "GMAIL_SEND_DRAFT";
  composio.fault = (tool) => tool === fail ? { status: reason === "unsure" ? 500 : 400 } : undefined;
  await send({ draft, draft_files: true, opened });
  assert.equal((await rest())[0].state, reason === "unsure" ? "unsure" : "failed");
  composio.fault = undefined;
  const written = mine.drafts.get(draft);
  if (reason === "changed") mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, body: "Noon?", attachment: { s3key: "B", name: "lease.pdf", mimetype: "application/pdf" } });
  const compose = restart().outbox.item("compose-1").compose!;
  assert.equal(compose.opened, reason === "unsure" ? opened : written);
  await ask({ type: "mail.outbox.clear", key: compose.key });
  const calls = composio.of("GMAIL_UPDATE_DRAFT").length;
  const result = await ask({ type: "mail.draft.save", compose: { ...compose, key: "reopened-1" } });
  if (reason === "changed" || reason === "unsure") {
    assert.deepEqual([result.type, composio.of("GMAIL_UPDATE_DRAFT").length, mine.get(mine.drafts.get(draft)!)?.files?.[0].id], ["error", calls, reason === "changed" ? "B" : "A"]);
  } else {
    assert.equal(result.draft, draft, result.error);
    await send({ ...compose, key: "reopened-1", opened: result.revision });
    assert.equal((await rest()).find((one) => one.key === "reopened-1")?.state, "sent");
    assert.deepEqual(mine.messages.filter((one) => one.labels.includes("SENT")).map((one) => one.files?.[0].id), ["A"]);
  }
});


for (const mode of ["unchanged", "replaced", "legacy", "after update", "unreadable"]) test(`Delayed file draft dispatch: ${mode}`, async () => {
  const { mine, composio, send, rest, sql, restart } = setup();
  const draft = "r-1";
  const file = (id: string) => ({ id, name: "lease.pdf", mime: "application/pdf", size: 5 });
  const opened = mine.add({ from: "Kay <kay@work.example>", to: "priya@acme.example", subject: "Lunch", labels: ["DRAFT"], text: "Noon?", files: [file("A")] }).id;
  mine.drafts.set(draft, opened);
  await send({ draft, draft_files: true, ...(mode === "legacy" ? {} : { opened }) }, 8_000);
  const calls = () => ["GMAIL_UPDATE_DRAFT", "GMAIL_SEND_DRAFT", "GMAIL_DELETE_DRAFT"].map((tool) => composio.of(tool).length);
  assert.deepEqual(calls(), [0, 0, 0]);
  const replace = () => {
    mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, body: "Noon?", recipient_email: "priya@acme.example", attachment: { s3key: "B", name: "lease.pdf", mimetype: "application/pdf" } });
    mine.get(mine.drafts.get(draft)!)!.files = [file("B")];
  };
  if (mode === "replaced") replace();
  if (mode === "after update") composio.delay = (tool) => {
    if (tool === "GMAIL_LIST_DRAFTS" && composio.of("GMAIL_UPDATE_DRAFT").length) replace();
    return undefined;
  };
  if (mode === "unreadable") composio.fault = (tool) => tool === "GMAIL_LIST_DRAFTS" ? { status: 500 } : undefined;
  const current = mine.drafts.get(draft)!;
  sql.exec("UPDATE mail_outbox SET due = ?", Date.now() - 1);
  await restart().outbox.run();
  const [result] = await rest();
  const sent = mine.messages.filter((one) => one.labels.includes("SENT")).map((one) => one.files?.[0].id);
  if (mode === "unchanged") assert.deepEqual([result.state, calls(), sent, mine.drafts.size], ["sent", [1, 1, 0], ["A"], 0]);
  else if (mode === "after update") {
    assert.deepEqual([result.state, calls(), sent, mine.get(mine.drafts.get(draft)!)?.files], ["failed", [1, 0, 0], [], [file("B")]]);
    assert.match(result.error!, /Open it again/);
  } else {
    assert.deepEqual([result.state, calls(), sent, [...mine.drafts]], ["failed", [0, 0, 0], [], [[draft, current]]]);
    assert.match(result.error!, /Open it again/);
    assert.equal(mine.get(current)?.files?.[0].id, mode === "replaced" ? "B" : "A");
  }
});


for (const source of ["missing", "failed", "preview"]) test(`needs the whole draft before discarding: ${source}`, async (t) => {
  const { mine, ask, composio } = setup();
  const id = mine.add({ from: mine.address, thread: "a", labels: ["DRAFT"], text: "Keep this" }).id;
  mine.drafts.set("r-1", id);
  mine.whole = false;
  const run = mine.run.bind(mine);
  t.mock.method(mine, "run", (tool: string, args: any) => {
    const result = run(tool, args) as any;
    if (tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" && source !== "preview") delete result.messages[0].messageText;
    if (tool === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID") {
      if (source !== "missing") throw { status: 500 };
      delete result.payload;
      delete result.messageText;
    }
    return result;
  });
  const read = await ask({ type: "mail.thread", account: work, thread: "a" });
  const discard = await ask({ type: "mail.draft.discard", account: work, draft: "r-1", opened: id });
  assert.deepEqual([read.thread?.messages[0].more, discard.type, composio.of("GMAIL_DELETE_DRAFT").length, mine.drafts.get("r-1")], [true, "error", 0, id]);
});

for (const kept of [false, true]) test(`same words with and without files, Gmail draft: ${kept}`, async () => {
  const { composio, mine, send, rest } = setup();
  const file = { id: "A", name: "lease.pdf", mime: "application/pdf", size: 5 };
  const message = { from: mine.address, to: "priya@acme.example", subject: "Lunch", text: "Noon?" };
  const draft = "r-1";
  const opened = mine.add({ ...message, labels: ["DRAFT"], files: [file] }).id;
  if (kept) mine.drafts.set(draft, opened);
  const provider = kept ? "GMAIL_SEND_DRAFT" : "GMAIL_SEND_EMAIL";
  composio.fault = (tool) => {
    if (tool !== provider) return;
    mine.add({ ...message, labels: ["SENT"], at: Date.now() + 1000 });
    return "lost";
  };
  await send(kept ? { draft, opened, draft_files: true } : { files: [{ ...file, key: "A" }] });
  assert.deepEqual([(await rest())[0].state, composio.of(provider).length], [kept ? "sent" : "unsure", 1]);
});

for (const thread of ["a", undefined]) for (const copy of ["none", "different", "same name", "incomplete", "replaced", "exact"]) test(`checks the file dispatch itself in Sent: ${thread}, ${copy}`, async () => {
  const { mine, composio, send, rest } = setup();
  const file = { id: "A", name: "lease.pdf", mime: "application/pdf", size: 5 };
  const draft = "r-1", message = { from: mine.address, to: "priya@acme.example", subject: "Lunch", text: "Noon?", ...(thread && { thread }) };
  const opened = mine.add({ ...message, labels: ["DRAFT"], files: [file] }).id;
  mine.drafts.set(draft, opened);
  composio.fault = (tool) => {
    if (tool !== "GMAIL_SEND_DRAFT") return;
    if (copy === "exact" || copy === "incomplete" || copy === "replaced") {
      if (copy === "incomplete") mine.get(mine.drafts.get(draft)!)!.files = [];
      if (copy === "replaced") mine.get(mine.drafts.get(draft)!)!.files = [{ ...file, id: "B" }];
      return "lost";
    }
    mine.add({ ...message, labels: ["SENT"], at: Date.now(), files: copy === "none" ? [] : [{ ...file, id: "B", name: copy === "different" ? "other.pdf" : file.name }] });
    return { status: 500 };
  };
  await send({ thread, draft, opened, draft_files: true });
  const [result] = await rest();
  assert.equal(composio.of("GMAIL_SEND_DRAFT").length, 1);
  assert.equal(result.state, copy === "exact" ? "sent" : "unsure");
  if (copy !== "exact") assert.equal(result.compose?.opened, opened);
});

test("a draft goes with the files it already has in Gmail and his latest words, and only once", async () => {
  const { composio, mine, ask, send, rest } = setup();
  const files = [{ id: "f", name: "lease.pdf", mime: "application/pdf" }];
  const saved = (id: string) => mine.drafts.set(id, mine.add({ from: "Kay <kay@work.example>", to: "priya@acme.example", subject: "Lease", labels: ["DRAFT"], text: "so far", files }).id);
  saved("r-1");
  await ask({ type: "mail.draft.save", compose: { key: "compose-1", account: work, to: ["priya@acme.example"], subject: "Lease", text: "nearly", draft: "r-1", opened: mine.drafts.get("r-1"), draft_files: true } });
  await send({ subject: "Lease", text: "Signed", draft: "r-1", draft_files: true, opened: mine.drafts.get("r-1") });
  assert.equal((await rest())[0].state, "sent");
  assert.deepEqual(mine.messages.map((one) => [one.labels, one.text, one.files]), [[["SENT"], "Signed", files]]);
  assert.deepEqual([composio.of("GMAIL_SEND_EMAIL").length, composio.of("GMAIL_SEND_DRAFT").length, composio.of("GMAIL_DELETE_DRAFT").length], [0, 1, 0]);

  saved("r-2");
  composio.fault = (tool) => tool === "GMAIL_UPDATE_DRAFT" ? { status: 500 } : undefined;
  await send({ key: "compose-2", text: "Changed", draft: "r-2", draft_files: true, opened: mine.drafts.get("r-2") });
  assert.deepEqual((await rest())[0].error, "Gmail couldn't save what you changed");
  assert.equal((await rest())[0].state, "failed");
  assert.equal(composio.of("GMAIL_SEND_DRAFT").length, 1);

  composio.fault = (tool) => tool === "GMAIL_SEND_DRAFT" ? "lost" : undefined;
  await send({ key: "compose-2", subject: "Lease", text: "Changed", draft: "r-2", draft_files: true, opened: mine.drafts.get("r-2") });
  assert.equal((await rest())[0].state, "sent");
  for (const wrong of [{ draft: undefined }, { files: [{ key: "k", name: "a", mime: "a/b", size: 1 }] }, { forward: "a1" }]) assert.equal((await send({ key: "compose-3", draft: "r-2", draft_files: true, ...wrong })).type, "error");
});

test("what Home sent is remembered through Undo, and while another mailbox is removed", async (t) => {
  const mail: MailCompose = { key: "late", account: home, thread: "b", draft: "d", to: ["dana@acme.example"], subject: "Re: Contract", text: "Yes" };
  const late = () => {
    let clock = 10_000_000, sends = 0;
    const box = new MailOutbox(memorySql(), { deliver: async () => { sends++; return "b"; }, sent: async () => ({ thread: "b" }), unclear: () => false, gone: async () => {}, reason: () => "", changed: () => {}, wake: () => {} }, () => clock);
    t.after(() => { for (const timer of (box as any).timers.values()) clearTimeout(timer); });
    return { box, pass: (ms: number) => { clock += ms; }, sends: () => sends };
  };
  const held = late();
  held.box.sendingFromHome(home, "b", "dana@acme.example", "Yes", "d")(false);
  held.pass(599_000);
  held.box.hold(mail, 30_000);
  held.pass(30_000 + LATE_MS);
  held.box.next();
  await held.box.run();
  assert.deepEqual([held.sends(), held.box.items()[0].state], [0, "sent"]);

  const equivalent = late();
  equivalent.box.sendingFromHome(home, "b", "dana@acme.example", "Yes\nThanks", "d")(false);
  await equivalent.box.sendNow({ ...mail, text: "Yes\r\nThanks" });
  assert.deepEqual([equivalent.sends(), equivalent.box.items()[0].state], [0, "sent"]);

  const removed = late();
  const refused = removed.box.sendingFromHome(work, "a", "lee@acme.example", "No");
  removed.box.drop(work);
  removed.box.sendingFromHome(home, "b", "dana@acme.example", "Yes", "d")(false);
  refused(true);
  await removed.box.sendNow(mail);
  assert.deepEqual([removed.sends(), removed.box.items()[0].state], [0, "sent"]);
});

test("a message he pressed Send on before Home closed says it went for as long as Home keeps his words, and never goes twice", (t) => {
  const DAY = 24 * 60 * 60_000;
  const mail = (key: string): MailCompose => ({ key, account: work, to: ["priya@acme.example"], subject: "Lunch", text: "Noon?" });
  let clock = 10_000_000, sends = 0;
  const sql = memorySql();
  const box = new MailOutbox(sql, { deliver: async () => { sends++; return "t"; }, sent: async () => undefined, unclear: () => false, gone: async () => {}, reason: () => "", changed: () => {}, wake: () => {} }, () => clock);
  t.after(() => { for (const timer of (box as any).timers.values()) clearTimeout(timer); });
  return (async () => {
    await box.sendNow(mail("went"));
    box.hold(mail("back"), 30_000);
    box.undo("back");
    clock += 90 * DAY;
    assert.deepEqual(box.items(), []);
    assert.deepEqual(box.spent(["went", "back", "never", 3]), ["went"]);
    assert.doesNotMatch(JSON.stringify(sql.exec("SELECT * FROM mail_outbox").toArray()), /Noon|priya/);
    await box.sendNow(mail("went"));
    assert.equal(sends, 1);
    clock += 11 * DAY;
    box.items();
    assert.deepEqual(sql.exec("SELECT key FROM mail_outbox").toArray(), []);
  })();
});

test("the outbox and a Send say which messages already went", async () => {
  const { ask, send, rest, sql } = setup();
  await send();
  await rest();
  sql.exec("UPDATE mail_outbox SET at = at - 3600000");
  assert.deepEqual(await ask({ type: "mail.outbox", keys: ["compose-1", "other"] }), { type: "mail.outbox", id: "1", items: [], spent: ["compose-1"] });
  assert.deepEqual(await send(), { type: "mail.outbox", id: "1", items: [], spent: ["compose-1"] });
  assert.equal((await ask({ type: "mail.outbox" })).spent, undefined);
});
