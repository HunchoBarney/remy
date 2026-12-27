import { reviewing } from "./reviewing.ts";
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
  const socket = {};
  const ask = reviewing(async (message) => {
    let last: unknown;
    const frame = { id: "1", ...message } as MailRequest;
    desk.reviewSession(frame, { home: desk, socket, live: () => true });
    await desk.handle(frame, (answer) => { last = answer; });
    return last;
  });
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

test("a send found in Sent, now or after a restart, leaves no draft behind", async () => {
  for (const restarts of [false, true]) {
    const { composio, mine, ask, send, restart, rest, desk } = setup();
    const { draft, opened } = await ask({ type: "mail.draft.save", compose: { key: "compose-1", account: work, to: ["priya@acme.example"], subject: "Lunch", text: "Noon?" } });
    composio.fault = (tool) => tool === "GMAIL_SEND_EMAIL" ? restarts ? "hang" : "lost" : undefined;
    await send({ draft, opened });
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

test("a repeated send after a restart only checks Sent while the accepted copy is delayed", async (t) => {
  const { composio, mine, ask, send, rest, restart } = setup();
  const { draft, opened } = await ask({ type: "mail.draft.save", compose: { key: "compose-1", account: work, to: ["priya@acme.example"], subject: "Lunch", text: "Noon?" } });
  const run = mine.run.bind(mine);
  const hidden = t.mock.method(mine, "run", (tool: string, args: Record<string, unknown>) => tool === "GMAIL_FETCH_EMAILS" ? { messages: [] } : run(tool, args));
  composio.fault = (tool) => tool === "GMAIL_SEND_EMAIL" ? "lost" : undefined;
  await send({ draft, opened });
  assert.equal((await rest())[0].state, "unsure");
  assert.equal(mine.messages.filter((one) => one.labels.includes("SENT")).length, 1);
  restart();
  composio.fault = undefined;
  await send({ draft, opened });
  const [out] = await rest();
  assert.deepEqual([composio.of("GMAIL_SEND_EMAIL").length, out.state, out.compose?.text, mine.drafts.has(draft)], [1, "unsure", "Noon?", true]);
  hidden.mock.restore();
  await send({ draft, opened });
  assert.deepEqual([(await rest())[0].state, mine.drafts.size, composio.of("GMAIL_SEND_EMAIL").length], ["sent", 0, 1]);
});

test("finding a delayed send never deletes a new draft revision in Gmail", async (t) => {
  for (const change of [{ body: "Later?" }, { subject: "Dinner" }, { bcc: ["sam@acme.example"] }, { attachment: [{ name: "new.pdf", mimetype: "application/pdf", s3key: "file" }] }]) {
    const { composio, mine, ask, send, rest, restart } = setup();
    const { draft, opened } = await ask({ type: "mail.draft.save", compose: { key: "compose-1", account: work, to: ["priya@acme.example"], subject: "Lunch", text: "Noon?" } });
    const run = mine.run.bind(mine);
    const hidden = t.mock.method(mine, "run", (tool: string, args: Record<string, unknown>) => tool === "GMAIL_FETCH_EMAILS" ? { messages: [] } : run(tool, args));
    composio.fault = (tool) => tool === "GMAIL_SEND_EMAIL" ? "lost" : undefined;
    await send({ draft, opened });
    assert.equal((await rest())[0].state, "unsure");
    hidden.mock.restore();
    mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, recipient_email: "priya@acme.example", body: "Noon?", subject: "Lunch", ...change });
    const edited = mine.drafts.get(draft);
    assert.ok(edited);
    restart();
    const answer = await ask({ type: "mail.outbox", check: "compose-1" });
    assert.deepEqual([answer.items[0].state, mine.drafts.get(draft), composio.of("GMAIL_DELETE_DRAFT").length, composio.of("GMAIL_SEND_EMAIL").length], ["sent", edited, 0, 1]);
  }
});

test("an uploaded file goes with a new message, but only its unchanged saved revision can be retired", async (t) => {
  for (const scenario of ["immediate", "delayed", "removed", "replaced", "unknown"]) {
    const { ask, send, mine, composio, restart, rest, sql } = setup();
    const files = [{ key: "uploaded-1", name: "menu.pdf", mime: "application/pdf", size: 10 }];
    const compose = { key: "compose-1", account: work, to: ["priya@acme.example"], subject: "Lunch", text: "Noon?", files };
    const { draft, opened } = await ask({ type: "mail.draft.save", compose });
    const original = mine.drafts.get(draft)!;
    assert.equal(mine.get(original)?.files?.length, 1);
    const run = mine.run.bind(mine);
    const hidden = t.mock.method(mine, "run", (tool: string, args: Record<string, unknown>) => tool === "GMAIL_FETCH_EMAILS" ? { messages: [] } : run(tool, args));
    if (scenario !== "immediate") composio.fault = (tool) => tool === "GMAIL_SEND_EMAIL" ? "lost" : undefined;
    await send({ ...compose, draft, opened });
    const [out] = await rest();
    hidden.mock.restore();
    if (scenario !== "immediate") {
      assert.deepEqual([out.state, mine.drafts.get(draft)], ["unsure", original]);
      if (scenario === "removed" || scenario === "replaced") {
        const edited = mine.add({ from: mine.address, to: compose.to[0], subject: compose.subject, text: compose.text, labels: ["DRAFT"],
          files: scenario === "removed" ? [] : [{ id: "replacement", name: files[0].name, mime: files[0].mime, size: files[0].size }] });
        mine.drafts.set(draft, edited.id);
      }
      if (scenario === "unknown") sql.exec("DELETE FROM feed_made WHERE draft = ?", draft);
      restart();
      assert.equal((await ask({ type: "mail.outbox", check: compose.key })).items[0].state, "sent");
    } else assert.equal(out.state, "sent");
    const unchanged = scenario === "immediate" || scenario === "delayed";
    assert.deepEqual([mine.drafts.has(draft), composio.of("GMAIL_DELETE_DRAFT").length], [!unchanged, unchanged ? 1 : 0], scenario);
    assert.deepEqual([composio.of("GMAIL_SEND_EMAIL").length, composio.of("GMAIL_SEND_DRAFT").length], [1, 0]);
  }
});

for (const delayed of [false, true]) test(`a new message keeps a different Remy save with the same file metadata on ${delayed ? "Check Sent" : "delivery"}`, async (t) => {
  for (const when of ["before", "same composer", "during Undo", "same upload during Undo"]) {
    const { ask, send, mine, composio, desk, restart, rest, sql } = setup();
    const file = { key: "upload-A", name: "menu.pdf", mime: "application/pdf", size: 10 };
    const compose = { key: "compose-1", account: work, to: ["priya@acme.example"], subject: "Lunch", text: "Noon?", files: [file] };
    const { draft, opened } = await ask({ type: "mail.draft.save", compose });
    const original = mine.drafts.get(draft);
    const during = when.includes("Undo"), same = when === "same upload during Undo";
    const replacement = { ...compose, draft, opened, key: when === "same composer" || same ? compose.key : "compose-2", files: [{ ...file, key: same ? file.key : "upload-B" }] };
    let release = () => {}, entered = () => {};
    const updating = new Promise<void>((resolve) => { entered = resolve; });
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    composio.delay = (tool) => {
      if (tool !== "GMAIL_UPDATE_DRAFT") return;
      entered();
      return during ? waiting : undefined;
    };
    const saving = ask({ type: "mail.draft.save", compose: replacement });
    if (during) {
      await updating;
      const box = desk().outbox;
      t.after(() => { for (const timer of (box as any).timers.values()) clearTimeout(timer); });
      assert.equal((await send({ ...compose, draft, opened }, 30_000)).items[0].state, "held");
      release();
    }
    assert.equal((await saving).draft, draft);
    const edited = mine.drafts.get(draft);
    assert.ok(edited && edited !== original);
    const run = mine.run.bind(mine);
    const hidden = t.mock.method(mine, "run", (tool: string, args: Record<string, unknown>) => tool === "GMAIL_FETCH_EMAILS" ? { messages: [] } : run(tool, args));
    if (delayed) composio.fault = (tool) => tool === "GMAIL_SEND_EMAIL" ? "lost" : undefined;
    if (during) {
      sql.exec("UPDATE mail_outbox SET due = ?", Date.now() - 1);
      await desk().outbox.run();
    } else await send({ ...compose, draft, opened });
    const [out] = await rest();
    hidden.mock.restore();
    assert.deepEqual([out.state, composio.of("GMAIL_SEND_EMAIL").length], ["failed", 0], when);
    if (delayed) {
      restart();
      assert.equal((await ask({ type: "mail.outbox", check: compose.key })).items[0].state, "failed");
      assert.equal(composio.of("GMAIL_SEND_EMAIL").length, 0);
    }
    assert.deepEqual([mine.drafts.get(draft), composio.of("GMAIL_DELETE_DRAFT").length], [edited, 0], when);
  }
});

for (const mode of ["page", "last page", "unidentified", "preview", "unreadable", "truncated", "partial", "newline page", "clipped page", "different page", "subject page", "no subject page", "no recipient page", "no Cc page", "no size page", "no file ID page", "no filename page", "no type page", "other"]) {
  test("Check Sent requires complete standalone results: " + mode, async (t) => {
    const { ask, send, mine, composio, restart, rest } = setup();
    const original = { key: "compose-1", account: work, to: ["priya@acme.example"], subject: "Lunch", text: "Noon?", ...(mode === "no Cc page" && { cc: ["cc@acme.example"] }), ...(["no size page", "no file ID page", "no filename page", "no type page"].includes(mode) && { files: [{ key: "menu", name: "menu.pdf", mime: "application/pdf", size: 10 }] }) };
    const { draft, opened } = await ask({ type: "mail.draft.save", compose: original });
    assert.ok(draft && opened);
    const reopened = { ...original, draft, opened, key: "compose-2" };
    const run = mine.run.bind(mine);
    let hidden = true;
    t.mock.method(mine, "run", (tool: string, args: Parameters<typeof run>[1]) => {
      const data = run(tool, args) as any;
      if (tool === "GMAIL_FETCH_EMAILS") {
        if (hidden) return { messages: [] };
        if (mode === "partial") data.next_page_token = "more";
        if (mode === "unidentified") delete data.messages[0].messageId;
        if (["preview", "truncated", "unreadable"].includes(mode)) {
          delete data.messages[0].messageText;
          if (mode === "truncated") data.messages[0].preview.body = "No";
        }
        if (args.page_token) {
          const row = data.messages[0];
          if (mode === "newline page") row.messageText += "\r\n";
          if (mode === "clipped page") row.messageText = "No";
          if (mode === "different page") row.messageText = row.preview.body = "Elsewhere";
          if (mode === "subject page") row.subject = "Something else";
        }
      }
      if (tool === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" && !hidden && args.message_id === copy.id) {
        if (mode === "no size page") delete data.payload.parts[1].body.size;
        if (mode === "no file ID page") delete data.payload.parts[1].body.attachmentId;
        if (mode === "no filename page") delete data.payload.parts[1].filename;
        if (mode === "no type page") delete data.payload.parts[1].mimeType;
        const field = mode === "no recipient page" ? "To" : mode === "no subject page" ? "Subject" : mode === "no Cc page" ? "Cc" : undefined;
        if (field) {
          delete data[field.toLowerCase()];
          data.payload.headers = data.payload.headers.filter((h: any) => h.name !== field);
        }
      }
      return data;
    });
    composio.fault = (tool) => tool === "GMAIL_SEND_EMAIL" ? "lost" : undefined;
    await send(reopened);
    assert.deepEqual([(await rest())[0].state, mine.drafts.get(draft)], ["unsure", opened]);
    restart();
    const copy = mine.messages.find((one) => one.labels.includes("SENT"))!;
    hidden = false;
    if (mode.endsWith("page")) for (let i = 1; i <= (mode === "last page" ? 20 : 19); i++) mine.add({ ...copy, id: "other" + i, text: "Elsewhere", at: copy.at + i });
    if ((mode.endsWith("page") && mode !== "last page") || ["unidentified", "unreadable"].includes(mode)) mine.add({ ...copy, id: "second", at: copy.at + 25 });
    if (mode === "other") mine.add({ ...copy, id: "unrelated", text: "Other", at: copy.at + 25 });
    composio.fault = (tool, _account, args) => mode === "unreadable" && tool === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" && args.message_id === "second" ? { status: 503 } : undefined;
    const checked = await ask({ type: "mail.outbox", check: reopened.key });
    if (mode.endsWith("page")) assert.ok(composio.of("GMAIL_FETCH_EMAILS").some(({ args }) => args.page_token === "20"));
    const verified = mode === "preview" || mode === "truncated" || mode === "last page" || mode === "other";
    assert.equal(checked.checked, verified ? reopened.key : undefined);
    assert.deepEqual([checked.items[0].state, mine.drafts.get(draft), composio.of("GMAIL_DELETE_DRAFT").length, composio.of("GMAIL_SEND_EMAIL").length],
      [verified ? "sent" : "unsure", verified ? undefined : opened, verified ? 1 : 0, 1]);
  });
}

for (const delayed of [false, true]) test(`a new message can change keys before ${delayed ? "Check Sent" : "delivery"} and retire only the approved save`, async (t) => {
  for (const when of ["reopened", "edited", "undo", "undo with replacement"]) {
    const { ask, send, mine, composio, restart, rest } = setup();
    const file = { key: "upload-A", name: "menu.pdf", mime: "application/pdf", size: 10 };
    const original = { key: "compose-1", account: work, to: ["priya@acme.example"], subject: "Lunch", text: "Noon?", ...(when === "reopened" ? {} : { files: [file] }) };
    const { draft, opened } = await ask({ type: "mail.draft.save", compose: original });
    const reopened = { ...original, draft, opened, key: "compose-2", text: when === "edited" ? "One?" : original.text };
    if (when === "edited") {
      const saved = await ask({ type: "mail.draft.save", compose: reopened });
      assert.equal(saved.draft, draft);
      assert.ok(saved.opened && saved.opened !== opened);
      reopened.opened = saved.opened;
    }
    if (when.startsWith("undo")) {
      assert.equal((await send({ ...original, draft, opened }, 30_000)).items[0].state, "held");
      assert.equal((await ask({ type: "mail.unsend", key: original.key })).items.length, 0);
      assert.equal(composio.of("GMAIL_SEND_EMAIL").length, 0);
    }
    const changed = when === "undo with replacement";
    if (changed) {
      const replacement = { ...original, draft, opened, key: "compose-3", files: [{ ...file, key: "upload-B" }] };
      assert.equal((await ask({ type: "mail.draft.save", compose: replacement })).draft, draft);
    }
    const revision = mine.drafts.get(draft);
    assert.ok(revision);
    const run = mine.run.bind(mine);
    const hidden = t.mock.method(mine, "run", (tool: string, args: Record<string, unknown>) => tool === "GMAIL_FETCH_EMAILS" ? { messages: [] } : run(tool, args));
    if (delayed) composio.fault = (tool) => tool === "GMAIL_SEND_EMAIL" ? "lost" : undefined;
    await send(reopened);
    const [out] = await rest();
    hidden.mock.restore();
    if (changed) assert.equal(out.state, "failed");
    else if (delayed) {
      assert.deepEqual([out.state, mine.drafts.get(draft)], ["unsure", revision]);
      restart();
      assert.equal((await ask({ type: "mail.outbox", check: reopened.key })).items[0].state, "sent");
    } else assert.equal(out.state, "sent");
    assert.deepEqual(composio.of("GMAIL_SEND_EMAIL").map(({ args }) => args.attachment?.[0].s3key), changed ? [] : [reopened.files?.[0].key]);
    assert.deepEqual([mine.drafts.get(draft), composio.of("GMAIL_DELETE_DRAFT").length], [changed ? revision : undefined, changed ? 0 : 1], when);
  }
});

for (const delayed of [false, true]) test(`Undo cannot adopt an identical newer save on ${delayed ? "Check Sent" : "delivery"}`, async (t) => {
  for (const attached of [false, true]) {
    const { ask, send, mine, composio, rest, restart } = setup();
    const files = attached ? [{ key: "upload", name: "menu.pdf", mime: "application/pdf", size: 10 }] : [];
    const compose = { key: "compose-1", account: work, to: ["priya@acme.example"], subject: "Lunch", text: "Noon?", files };
    const { draft } = await ask({ type: "mail.draft.save", compose });
    const opened = mine.drafts.get(draft);
    assert.ok(opened);
    const first = { ...compose, draft, opened };
    await send(first, 30_000);
    await ask({ type: "mail.unsend", key: first.key });
    assert.equal((await ask({ type: "mail.draft.save", compose: { ...first, key: "compose-2" } })).draft, draft);
    const newer = mine.drafts.get(draft);
    assert.notEqual(newer, opened);
    const run = mine.run.bind(mine);
    const hidden = t.mock.method(mine, "run", (tool: string, args: Record<string, unknown>) => tool === "GMAIL_FETCH_EMAILS" ? { messages: [] } : run(tool, args));
    if (delayed) composio.fault = (tool) => tool === "GMAIL_SEND_EMAIL" ? "lost" : undefined;
    await send({ ...first, key: "compose-3" });
    const [out] = await rest();
    hidden.mock.restore();
    assert.equal(out.state, "failed");
    if (delayed) {
      restart();
      assert.equal((await ask({ type: "mail.outbox", check: "compose-3" })).items[0].state, "failed");
    }
    assert.deepEqual([mine.drafts.get(draft), composio.of("GMAIL_DELETE_DRAFT").length, composio.of("GMAIL_SEND_EMAIL").length], [newer, 0, 0]);
  }
});

for (const mismatch of ["words", "filename", "upload", "missing", "subject", "both", "trimmed", "quoted"]) test(`Check Sent rejects a standalone near match: ${mismatch}`, async () => {
  const { ask, send, mine, composio, rest, restart } = setup();
  const file = { key: "upload", name: "menu.pdf", mime: "application/pdf", size: 10 };
  const compose = { key: "compose-1", account: work, to: ["priya@acme.example"], subject: "Lunch", text: mismatch === "trimmed" ? "Noon?\n" : "Noon?", files: [file] };
  const { draft } = await ask({ type: "mail.draft.save", compose });
  const opened = mine.drafts.get(draft);
  composio.fault = (tool) => tool === "GMAIL_SEND_EMAIL" ? { status: 503 } : undefined;
  const reopened = { ...compose, key: "compose-2", draft, opened };
  await send(reopened);
  assert.equal((await rest())[0].state, "unsure");
  mine.add({ from: mine.address, to: compose.to[0], subject: mismatch === "subject" ? "Re: Lunch" : "Lunch",
    text: mismatch === "words" || mismatch === "both" ? "Not at noon?" : mismatch === "quoted" ? "Noon?\n\nOn Dec 27, Priya wrote:\n> Lunch?" : "Noon?", at: Date.now(), labels: ["SENT"],
    files: mismatch === "missing" ? [] : [{ id: mismatch === "upload" ? "another" : file.key, name: mismatch === "filename" || mismatch === "both" ? "other.pdf" : file.name, mime: file.mime, size: file.size }] });
  restart();
  const checked = await ask({ type: "mail.outbox", check: reopened.key });
  assert.deepEqual([checked.items[0].state, mine.drafts.get(draft), composio.of("GMAIL_DELETE_DRAFT").length, composio.of("GMAIL_SEND_EMAIL").length], ["unsure", opened, 0, 1]);
});

for (const change of ["replaced", "unknown"]) test(`a standalone Gmail attachment cannot go after its revision is ${change}`, async (t) => {
  const { mine, composio, send, rest, sql, desk } = setup();
  const saved = (id: string) => mine.add({ from: mine.address, to: "priya@acme.example", text: "Noon?", subject: "Lunch", labels: ["DRAFT"], files: [{ id, name: "menu.pdf", mime: "application/pdf" }] }).id;
  const opened = saved("one");
  mine.drafts.set("d1", opened);
  const box = desk().outbox;
  t.after(() => { for (const timer of (box as any).timers.values()) clearTimeout(timer); });
  const compose = { draft: "d1", draft_files: true as const, ...(change === "replaced" && { opened }) };
  await send(compose, 30_000);
  const current = change === "replaced" ? saved("two") : opened;
  mine.drafts.set("d1", current);
  sql.exec("UPDATE mail_outbox SET due = ?", Date.now() - 1);
  await box.run();
  assert.deepEqual([(await rest())[0].state, mine.drafts.get("d1"), composio.of("GMAIL_UPDATE_DRAFT").length, composio.of("GMAIL_SEND_DRAFT").length], ["failed", current, 0, 0]);
});

test("a standalone approval without a displayed revision cannot retire the latest draft", async () => {
  const { ask, mine, composio, send, rest } = setup();
  const compose = { key: "compose-1", account: work, to: ["priya@acme.example"], subject: "Lunch", text: "Noon?" };
  const { draft, opened } = await ask({ type: "mail.draft.save", compose });
  assert.ok(opened);
  await send({ ...compose, draft });
  assert.deepEqual([(await rest())[0].state, mine.drafts.get(draft), composio.of("GMAIL_DELETE_DRAFT").length], ["sent", opened, 0]);
});

for (const clear of [false, true]) test(`a confirmed standalone delivery cannot settle another approval${clear ? " after clearing and restarting" : ""}`, async () => {
  const { ask, send, mine, composio, rest, restart } = setup();
  const compose = { key: "compose-A", account: work, to: ["priya@acme.example"], subject: "Lunch", text: "Noon?" };
  const { draft, opened } = await ask({ type: "mail.draft.save", compose });
  composio.fault = (tool) => tool === "GMAIL_SEND_EMAIL" ? { status: 503 } : undefined;
  await send({ ...compose, draft, opened });
  assert.equal((await rest())[0].state, "unsure");
  composio.fault = undefined;
  await send({ ...compose, key: "compose-B" });
  assert.equal((await rest()).find((item) => item.key === "compose-B")?.state, "sent");
  assert.equal(mine.messages.filter((one) => one.labels.includes("SENT")).length, 1);
  if (clear) {
    await ask({ type: "mail.outbox.clear", key: "compose-B" });
    restart();
  }
  const reads = composio.of("GMAIL_FETCH_EMAILS").length;
  const checked = await ask({ type: "mail.outbox", check: compose.key });
  assert.equal(checked.checked, compose.key);
  assert.equal(composio.of("GMAIL_FETCH_EMAILS").length, reads + 1);
  assert.deepEqual([checked.items.find((item: MailOut) => item.key === compose.key).state, mine.drafts.get(draft), composio.of("GMAIL_DELETE_DRAFT").length], ["unsure", opened, 0]);
  await send({ ...compose, draft, opened });
  assert.equal((await rest()).find((item) => item.key === compose.key)?.state, "unsure");
  assert.equal(composio.of("GMAIL_SEND_EMAIL").length, 2);
});

for (const route of ["saved files", "reply"]) test("the same Sent evidence from another delivery stays disputed: " + route, async () => {
  const { ask, mine, send, rest, composio, restart } = setup();
  const files = [{ key: "upload", name: "menu.pdf", mime: "application/pdf", size: 10 }];
  const compose = { key: "compose-A", account: work, to: ["priya@acme.example"], subject: route === "reply" ? "Re: Lunch" : "Lunch", text: "Noon?", ...(route !== "reply" && { files }) };
  const { draft, opened } = await ask({ type: "mail.draft.save", compose });
  composio.fault = (tool) => tool === "GMAIL_SEND_EMAIL" ? { status: 503 } : undefined;
  await send({ ...compose, draft, opened });
  assert.equal((await rest())[0].state, "unsure");
  composio.fault = undefined;
  const other = { ...compose, key: "compose-B" };
  if (route === "reply") {
    const { thread } = mine.add({ from: compose.to[0], subject: "Lunch" });
    await send({ ...other, thread });
  } else {
    const saved = await ask({ type: "mail.draft.save", compose: other });
    assert.ok(saved.draft && saved.draft !== draft);
    await send({ ...other, files: undefined, draft_files: true, draft: saved.draft, opened: saved.opened });
  }
  assert.equal((await rest()).find((item) => item.key === other.key)?.state, "sent");
  assert.equal(mine.messages.filter((one) => one.labels.includes("SENT")).length, 1);
  await ask({ type: "mail.outbox.clear", key: other.key });
  restart();
  const checked = await ask({ type: "mail.outbox", check: compose.key });
  assert.deepEqual([checked.items[0].state, mine.drafts.get(draft), composio.of("GMAIL_DELETE_DRAFT").length], ["unsure", opened, 0]);
  assert.equal(composio.of("GMAIL_SEND_EMAIL").length, 1);
});

for (const delayed of [false, true]) test("an accepted send preserves a newer upload on " + (delayed ? "Check Sent" : "delivery"), async (t) => {
  const { ask, composio, mine, rest, restart, send } = setup();
  const file = { key: "upload-A", name: "menu.pdf", mime: "application/pdf", size: 10 };
  const mail = { key: "compose-1", account: work, to: ["priya@acme.example"], subject: "Lunch", text: "Noon?", files: [file] };
  const { draft, opened } = await ask({ type: "mail.draft.save", compose: mail });
  const run = mine.run.bind(mine);
  const hidden = t.mock.method(mine, "run", (tool: string, args: Record<string, unknown>) => tool === "GMAIL_FETCH_EMAILS" ? { messages: [] } : run(tool, args));
  if (delayed) composio.fault = (tool) => tool === "GMAIL_SEND_EMAIL" ? "lost" : undefined;
  composio.delay = async (tool) => {
    if (tool === "GMAIL_SEND_EMAIL") run("GMAIL_UPDATE_DRAFT", { draft_id: draft, recipient_email: mail.to[0], subject: mail.subject, body: mail.text, attachment: [{ s3key: "upload-B", name: file.name, mimetype: file.mime }] });
  };
  await send({ ...mail, draft, opened });
  const [out] = await rest();
  hidden.mock.restore();
  const newer = mine.drafts.get(draft);
  assert.ok(newer && newer !== opened);
  if (delayed) {
    assert.equal(out.state, "unsure");
    restart();
    assert.equal((await ask({ type: "mail.outbox", check: mail.key })).items[0].state, "sent");
  } else assert.equal(out.state, "sent");
  assert.deepEqual(composio.of("GMAIL_SEND_EMAIL").map(({ args }) => args.attachment[0].s3key), [file.key]);
  assert.deepEqual([mine.drafts.get(draft), composio.of("GMAIL_DELETE_DRAFT").length], [newer, 0]);
});

for (const timing of ["visible", "delayed", "cleared", "later success", "same instant"]) test("a prior delivery in the same second is not proof of a later one: " + timing, async (t) => {
  const { mine, composio, send, rest, ask, restart } = setup();
  let clock = Math.floor(Date.now() / 1000) * 1000;
  t.mock.method(Date, "now", () => clock);
  const mail = { key: "compose-A", account: work, to: ["priya@acme.example"], subject: "Lunch", text: "Noon?" };
  const { draft, opened } = await ask({ type: "mail.draft.save", compose: mail });
  await send({ ...mail, key: "compose-B" });
  assert.equal((await rest())[0].state, "sent");
  if (timing === "cleared") await ask({ type: "mail.outbox.clear", key: "compose-B" });
  if (timing !== "same instant") clock += 500;
  const run = mine.run.bind(mine);
  const hidden = t.mock.method(mine, "run", (tool: string, args: Record<string, unknown>) => timing !== "visible" && tool === "GMAIL_FETCH_EMAILS" ? { messages: [] } : run(tool, args));
  const delivered = timing === "later success";
  composio.fault = (tool) => tool === "GMAIL_SEND_EMAIL" ? delivered ? "lost" : { status: 503 } : undefined;
  await send({ ...mail, draft, opened });
  assert.equal((await rest()).find((row) => row.key === mail.key)?.state, "unsure");
  hidden.mock.restore();
  restart();
  const checked = await ask({ type: "mail.outbox", check: mail.key });
  assert.deepEqual([checked.items.find((row: MailOut) => row.key === mail.key).state, mine.drafts.get(draft), composio.of("GMAIL_DELETE_DRAFT").length],
    delivered ? ["sent", undefined, 1] : ["unsure", opened, 0]);
  assert.equal(composio.of("GMAIL_SEND_EMAIL").length, 2);
});

test("reusing a key with no draft fields continues its successful save on the same Brain", async () => {
  const { mine, ask, composio } = setup();
  const original = { key: "compose-1", account: work, to: ["priya@acme.example"], subject: "Lunch", text: "One" };
  const first = await ask({ type: "mail.draft.save", compose: original });
  const saved = await ask({ type: "mail.draft.save", compose: { ...original, draft: first.draft, opened: first.opened, text: "In Gmail" } });
  const continued = await ask({ type: "mail.draft.save", compose: { ...original, text: "Local edits" } });
  assert.deepEqual([continued.draft, mine.drafts.size, mine.get(continued.opened)?.text, composio.of("GMAIL_UPDATE_DRAFT").length], [saved.draft, 1, "Local edits", 2]);
});

test("a detached local copy creates another draft even if the previous autosave finished on this Brain", async () => {
  const { mine, ask, composio } = setup();
  const original = { key: "compose-1", account: work, to: ["priya@acme.example"], subject: "Lunch", text: "One" };
  const first = await ask({ type: "mail.draft.save", compose: original });
  const saved = await ask({ type: "mail.draft.save", compose: { ...original, draft: first.draft, opened: first.opened, text: "In Gmail" } });
  assert.ok(first.draft === saved.draft && first.opened !== saved.opened);
  const local = await ask({ type: "mail.draft.save", compose: { ...original, key: "compose-2", text: "Local edits" } });
  assert.ok(local.draft && local.draft !== saved.draft);
  assert.deepEqual([...mine.drafts.values()].map((id) => mine.get(id)?.text).sort(), ["In Gmail", "Local edits"]);
  assert.deepEqual([mine.drafts.get(saved.draft), composio.of("GMAIL_UPDATE_DRAFT").length, composio.of("GMAIL_DELETE_DRAFT").length], [saved.opened, 1, 0]);
});

for (const timing of ["before", "during"]) test("a standalone draft changes " + timing + " dispatch", async () => {
  const { ask, mine, send, rest, composio } = setup();
  const compose = { key: "compose-1", account: work, to: ["priya@acme.example"], subject: "Lunch", text: "Noon?" };
  const { draft, opened } = await ask({ type: "mail.draft.save", compose });
  const next = mine.add({ from: mine.address, subject: "Lunch", text: "One?", labels: ["DRAFT"] });
  if (timing === "before") mine.drafts.set(draft, next.id);
  else composio.delay = async (tool) => { if (tool === "GMAIL_SEND_EMAIL") mine.drafts.set(draft, next.id); };
  await send({ ...compose, draft, opened });
  const [out] = await rest();
  assert.deepEqual([mine.drafts.get(draft), composio.of("GMAIL_DELETE_DRAFT").length], [next.id, 0]);
  assert.deepEqual([out.state, composio.of("GMAIL_SEND_EMAIL").length], timing === "before" ? ["failed", 0] : ["sent", 1]);
});

for (const other of ["Do not approve", "Approve", "same prefix"]) test("a reply cannot reuse another approval's receipt: " + other, async () => {
  const { ask, mine, send, rest, composio, restart } = setup();
  const { thread } = mine.add({ from: "priya@acme.example", subject: "Lunch" });
  const prefix = other === "same prefix" ? "x".repeat(300) : "";
  composio.fault = (tool) => tool === "GMAIL_REPLY_TO_THREAD" ? { status: 503 } : undefined;
  await send({ thread, text: prefix + "Approve" });
  assert.equal((await rest())[0].state, "unsure");
  composio.fault = undefined;
  await send({ thread, text: prefix + other, key: "compose-2" });
  assert.equal((await rest()).find((out) => out.key === "compose-2")?.state, "sent");
  await ask({ type: "mail.outbox.clear", key: "compose-2" });
  restart();
  const checked = await ask({ type: "mail.outbox", check: "compose-1" });
  assert.deepEqual([checked.items[0].state, composio.of("GMAIL_REPLY_TO_THREAD").length], ["unsure", 2]);
});

for (const attachment of ["none", "different"]) test("complete attachment evidence distinguishes a delayed send from a later one: " + attachment, async (t) => {
  const { ask, mine, send, rest, composio, restart } = setup();
  const run = mine.run.bind(mine);
  const hidden = t.mock.method(mine, "run", (tool: string, args: Record<string, unknown>) => tool === "GMAIL_FETCH_EMAILS" ? { messages: [] } : run(tool, args));
  const file = { key: "first", name: "menu.pdf", mime: "application/pdf", size: 10 };
  composio.fault = (tool) => tool === "GMAIL_SEND_EMAIL" ? "lost" : undefined;
  await send({ files: [file] });
  assert.equal((await rest())[0].state, "unsure");
  composio.fault = undefined;
  await send({ key: "compose-2", files: attachment === "none" ? undefined : [{ ...file, key: "second" }] });
  assert.equal((await rest()).find((out) => out.key === "compose-2")?.state, "sent");
  await ask({ type: "mail.outbox.clear", key: "compose-2" });
  hidden.mock.restore();
  restart();
  const checked = await ask({ type: "mail.outbox", check: "compose-1" });
  assert.deepEqual([checked.items[0].state, composio.of("GMAIL_SEND_EMAIL").length], ["sent", 2]);
});

test("a later reply in the same thread does not own an earlier standalone copy", async (t) => {
  const { ask, send, mine, composio, rest, restart } = setup();
  const run = mine.run.bind(mine);
  const hidden = t.mock.method(mine, "run", (tool: string, args: Record<string, unknown>) => tool === "GMAIL_FETCH_EMAILS" ? { messages: [] } : run(tool, args));
  composio.fault = (tool) => tool === "GMAIL_SEND_EMAIL" ? "lost" : undefined;
  await send({ key: "compose-A" });
  assert.equal((await rest())[0].state, "unsure");
  hidden.mock.restore();
  composio.fault = undefined;
  const thread = mine.messages.find((one) => one.labels.includes("SENT"))!.thread;
  await send({ key: "compose-B", thread, subject: "Re: Lunch", text: "One?" });
  assert.equal((await rest()).find((item) => item.key === "compose-B")?.state, "sent");
  restart();
  const checked = await ask({ type: "mail.outbox", check: "compose-A" });
  assert.equal(checked.items.find((item: MailOut) => item.key === "compose-A").state, "sent");
  assert.deepEqual([composio.of("GMAIL_SEND_EMAIL").length, composio.of("GMAIL_REPLY_TO_THREAD").length], [1, 1]);
});

test("reopening an old failure without a revision cannot autosave over a newer draft", async () => {
  const { mine, ask, send, rest, restart, composio } = setup();
  const compose = { key: "compose-A", account: work, to: ["priya@acme.example"], subject: "Lunch", text: "Noon?" };
  const { draft } = await ask({ type: "mail.draft.save", compose });
  composio.fault = (tool) => tool === "GMAIL_SEND_EMAIL" ? { status: 400 } : undefined;
  await send({ ...compose, draft });
  const [failed] = await rest();
  assert.equal(failed.state, "failed");
  mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, body: "Elsewhere" });
  const newer = mine.drafts.get(draft);
  restart();
  await ask({ type: "mail.outbox.clear", key: compose.key });
  const saved = await ask({ type: "mail.draft.save", compose: { ...failed.compose, key: "compose-B" } });
  assert.deepEqual([mine.drafts.get(draft), composio.of("GMAIL_UPDATE_DRAFT").length], [newer, 0]);
  assert.ok(saved.type === "error" || (saved.draft && saved.draft !== draft));
});

for (const changed of ["before", "after"]) test("moving From preserves an external edit " + changed + " autosave", async () => {
  const { ask, mine, other, composio } = setup();
  const compose = { key: "compose-A", account: work, to: ["priya@acme.example"], subject: "Lunch", text: "Noon?" };
  const { draft, opened } = await ask({ type: "mail.draft.save", compose });
  const external = () => mine.run("GMAIL_UPDATE_DRAFT", { draft_id: draft, body: "Elsewhere" });
  if (changed === "before") external();
  const result = await ask({ type: "mail.draft.save", compose: { ...compose, draft, opened, text: "One?" } });
  if (changed === "after") {
    assert.ok(result.opened && result.opened !== opened && result.draft === draft);
    external();
    const discard = await ask({ type: "mail.draft.discard", account: work, draft: { id: draft, opened: result.opened } });
    assert.equal(discard.type, "error");
  } else assert.equal(result.type, "error");
  const moved = await ask({ type: "mail.draft.save", compose: { ...compose, account: home, text: "One?" } });
  assert.deepEqual([mine.get(mine.drafts.get(draft)!)?.text, other.get(other.drafts.get(moved.draft)!)?.text], ["Elsewhere", "One?"]);
  assert.deepEqual([composio.of("GMAIL_UPDATE_DRAFT").length, composio.of("GMAIL_DELETE_DRAFT").length], [changed === "after" ? 1 : 0, 0]);
});

for (const body of ["empty summary", "bad base64", "bad UTF-8", "missing part", "empty part"]) test("standalone mutation needs a readable body: " + body, async (t) => {
  const { ask, mine, composio } = setup();
  const draft = mine.add({ from: mine.address, labels: ["DRAFT"], cc: "priya@acme.example", to: "", text: "" });
  mine.drafts.set("d1", draft.id);
  const run = mine.run.bind(mine);
  const data = body === "bad base64" ? "!" : body === "bad UTF-8" ? "_w" : body === "missing part" ? undefined : "";
  const message = { messageId: draft.id, threadId: draft.thread, labelIds: draft.labels, sender: mine.address, cc: draft.cc, messageText: "",
    ...(body !== "empty summary" && { payload: { mimeType: "text/plain", body: { data } } }) };
  t.mock.method(mine, "run", (tool: string, args: Record<string, unknown>) => {
    if (tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID") return { messages: [message] };
    if (tool === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" && args.message_id === draft.id) return message;
    return run(tool, args);
  });
  const { thread } = await ask({ type: "mail.thread", thread: draft.thread, account: work });
  const apply = body === "empty part";
  assert.deepEqual([thread.messages[0].more, thread.messages[0].text], apply ? [undefined, ""] : [true, undefined]);
  const save = await ask({ type: "mail.draft.save", compose: { key: "compose-A", account: work, draft: "d1", opened: draft.id,
    to: [], cc: [draft.cc], subject: "", text: "First line" } });
  const discard = await ask({ type: "mail.draft.discard", account: work, draft: { id: "d1", opened: save.opened ?? draft.id } });
  assert.deepEqual([save.type, discard.type, composio.of("GMAIL_UPDATE_DRAFT").length, composio.of("GMAIL_DELETE_DRAFT").length],
    apply ? ["mail.draft", "ok", 1, 1] : ["error", "error", 0, 0]);
});

for (const body of ["empty summary", "bad base64", "empty part"]) test("a subject-only send needs proof of the empty Sent body: " + body, async (t) => {
  const { mine, send, rest, composio } = setup();
  const run = mine.run.bind(mine);
  composio.fault = (tool) => tool === "GMAIL_SEND_EMAIL" ? "lost" : undefined;
  t.mock.method(mine, "run", (tool: string, args: Record<string, unknown>) => {
    const raw = run(tool, args) as any;
    if (tool === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID") {
      if (body === "empty summary") raw.payload.parts = [{ mimeType: "multipart/alternative", parts: [] }];
      if (body === "bad base64") raw.payload.parts[0].parts[0].body.data = "!";
    }
    return raw;
  });
  await send({ text: "" });
  assert.deepEqual([(await rest())[0].state, composio.of("GMAIL_SEND_EMAIL").length], [body === "empty part" ? "sent" : "unsure", 1]);
});

test("Gmail-owned files do not let corrupt draft text be overwritten and sent", async (t) => {
  const { mine, send, rest, composio } = setup();
  const opened = mine.add({ from: mine.address, labels: ["DRAFT"], text: "", files: [{ id: "a", name: "menu.pdf", mime: "application/pdf" }] }).id;
  mine.drafts.set("d1", opened);
  const run = mine.run.bind(mine);
  t.mock.method(mine, "run", (tool: string, args: Record<string, unknown>) => {
    const raw = run(tool, args) as any;
    if (tool === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID") raw.payload.parts[0].parts[0].body.data = "!";
    return raw;
  });
  await send({ opened, draft: "d1", draft_files: true });
  assert.deepEqual([(await rest())[0].state, composio.of("GMAIL_UPDATE_DRAFT").length, composio.of("GMAIL_SEND_DRAFT").length], ["failed", 0, 0]);
});

test("a full read can supply the draft body as messageText without MIME parts", async (t) => {
  const { ask, mine, composio } = setup();
  const draft = mine.add({ from: mine.address, labels: ["DRAFT"], text: "Slide 7 is fixed." });
  mine.drafts.set("d1", draft.id);
  const run = mine.run.bind(mine);
  mine.whole = false;
  t.mock.method(mine, "run", (tool: string, args: Record<string, unknown>) => {
    if (tool !== "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID") return run(tool, args);
    return { messageId: draft.id, threadId: draft.thread, labelIds: draft.labels, sender: mine.address, messageText: draft.text };
  });
  const { thread } = await ask({ type: "mail.thread", thread: draft.thread, account: work });
  assert.deepEqual([thread.messages[0].text, thread.messages[0].more], [draft.text, undefined]);
  const result = await ask({ type: "mail.draft.discard", account: work, draft: { id: "d1", opened: draft.id } });
  assert.deepEqual([result.type, composio.of("GMAIL_DELETE_DRAFT").length], ["ok", 1]);
});

for (const failure of ["offline", "metadata"]) test("an unread draft stays incomplete and cannot be discarded: " + failure, async (t) => {
  const { ask, mine, composio } = setup();
  const draft = mine.add({ from: mine.address, labels: ["DRAFT"], text: "Not empty" });
  mine.drafts.set("d1", draft.id);
  const run = mine.run.bind(mine);
  const metadata = { messageId: draft.id, threadId: draft.thread, labelIds: draft.labels, sender: mine.address };
  t.mock.method(mine, "run", (tool: string, args: Record<string, unknown>) => {
    if (tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID") return { messages: [metadata] };
    if (tool === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID") return metadata;
    return run(tool, args);
  });
  if (failure === "offline") composio.fault = (tool) => tool === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" ? { status: 503 } : undefined;
  const { thread } = await ask({ type: "mail.thread", thread: draft.thread, account: work });
  const result = await ask({ type: "mail.draft.discard", account: work, draft: { id: "d1", opened: draft.id } });
  assert.deepEqual([thread.messages[0].more, result.type, mine.drafts.get("d1"), composio.of("GMAIL_DELETE_DRAFT").length], [true, "error", draft.id, 0]);
});

for (const outcome of ["missing", "different", "lost"]) test("dispatch recovery needs the sent Gmail draft with its files: " + outcome, async () => {
  const { mine, send, rest, composio } = setup();
  const files = [{ id: "a", name: "menu.pdf", mime: "application/pdf" }];
  const message = { from: mine.address, to: "priya@acme.example", subject: "Lunch", text: "Noon?" };
  const opened = mine.add({ ...message, labels: ["DRAFT"], files }).id;
  mine.drafts.set("d1", opened);
  composio.fault = (tool) => {
    if (tool !== "GMAIL_SEND_DRAFT") return;
    if (outcome === "lost") return "lost";
    mine.add({ ...message, at: Date.now(), labels: ["SENT"], files: outcome === "missing" ? [] : [{ ...files[0], id: "b" }] });
    return { status: 503 };
  };
  await send({ draft: "d1", opened, draft_files: true });
  assert.deepEqual([(await rest())[0].state, mine.drafts.has("d1"), composio.of("GMAIL_SEND_DRAFT").length],
    [outcome === "lost" ? "sent" : "unsure", outcome !== "lost", 1]);
});

test("manual discard only removes the revision open in the composer", async () => {
  const { ask, mine, composio, restart } = setup();
  const compose = { key: "compose-A", account: work, to: ["priya@acme.example"], subject: "Lunch", text: "Noon?" };
  const { draft, opened } = await ask({ type: "mail.draft.save", compose });
  const second = await ask({ type: "mail.draft.save", compose: { ...compose, key: "compose-B", draft, opened } });
  assert.ok(second.opened && opened && second.opened !== opened && second.draft === draft);
  restart();
  const discard = (revision?: string) => ask({ type: "mail.draft.discard", account: work, draft: { id: draft, opened: revision } });
  assert.equal((await discard()).type, "error");
  assert.equal((await discard(opened)).type, "error");
  assert.deepEqual([mine.drafts.get(draft), composio.of("GMAIL_DELETE_DRAFT").length], [second.opened, 0]);
  assert.equal((await discard(second.opened)).type, "ok");
  assert.deepEqual([mine.drafts.has(draft), composio.of("GMAIL_DELETE_DRAFT").length], [false, 1]);
});

test("a failed standalone outbox item keeps its opened revision after restart", async () => {
  const { ask, send, rest, composio, restart } = setup();
  const compose = { key: "compose-A", account: work, to: ["priya@acme.example"], subject: "Lunch", text: "Noon?" };
  const { draft, opened } = await ask({ type: "mail.draft.save", compose });
  assert.ok(opened);
  composio.fault = (tool) => tool === "GMAIL_SEND_EMAIL" ? { status: 400 } : undefined;
  await send({ ...compose, draft, opened });
  assert.equal((await rest())[0].state, "failed");
  restart();
  assert.equal((await ask({ type: "mail.outbox" })).items[0].compose.opened, opened);
  assert.equal((await ask({ type: "mail.outbox.item", key: compose.key })).item.compose.opened, opened);
});

test("last-file autosave can retire only the exact draft the first window edited", async () => {
  for (const changed of [false, true]) {
    const { ask, mine, composio } = setup();
    const first = { key: "compose-A", account: work, to: ["priya@acme.example"], subject: "Lunch", text: "Noon?" };
    const files = [{ key: "upload", name: "menu.pdf", mime: "application/pdf", size: 10 }];
    const { draft, opened } = await ask({ type: "mail.draft.save", compose: { ...first, files } });
    assert.ok(opened);
    if (changed) {
      const second = { ...first, key: "compose-B", draft, opened, draft_files: true };
      const newer = await ask({ type: "mail.draft.save", compose: second });
      assert.equal(newer.draft, draft);
      assert.ok(newer.opened && newer.opened !== opened);
    }
    const current = mine.drafts.get(draft);
    const result = await ask({ type: "mail.draft.save", compose: first, replaces: { draft, opened } });
    assert.ok(result.draft && result.draft !== draft);
    assert.equal(mine.get(mine.drafts.get(result.draft)!)?.files?.length ?? 0, 0);
    assert.deepEqual([mine.drafts.get(draft), composio.of("GMAIL_DELETE_DRAFT").length], [changed ? current : undefined, changed ? 0 : 1]);
  }
});

test("a different standalone delivery cannot hide the only copy matching an earlier approval", async (t) => {
  const { ask, send, rest, mine, composio, restart } = setup();
  const run = mine.run.bind(mine);
  const hidden = t.mock.method(mine, "run", (tool: string, args: Record<string, unknown>) => tool === "GMAIL_FETCH_EMAILS" ? { messages: [] } : run(tool, args));
  composio.fault = (tool) => tool === "GMAIL_SEND_EMAIL" ? "lost" : undefined;
  await send({ key: "compose-A" });
  assert.equal((await rest())[0].state, "unsure");
  hidden.mock.restore();
  composio.fault = undefined;
  await send({ key: "compose-B", text: "One?" });
  assert.equal((await rest()).find((item) => item.key === "compose-B")?.state, "sent");
  restart();
  const checked = await ask({ type: "mail.outbox", check: "compose-A" });
  assert.deepEqual(checked.items.map((item: MailOut) => item.state), ["sent", "sent"]);
  assert.deepEqual([composio.of("GMAIL_SEND_EMAIL").length, mine.messages.filter((one) => one.labels.includes("SENT")).length], [2, 2]);
});

test("Check Sent looks up only an uncertain key, never delivering it or a refused message", async () => {
  const { composio, mine, ask, send, rest } = setup();
  const check = (key: string) => ask({ type: "mail.outbox", check: key });
  assert.equal((await check("unknown")).checked, undefined);
  composio.fault = (tool) => tool === "GMAIL_SEND_EMAIL" ? { status: 400 } : undefined;
  await send({ key: "rejected-1" });
  assert.equal((await rest())[0].state, "failed");
  assert.equal((await check("rejected-1")).checked, undefined);
  composio.fault = (tool) => tool === "GMAIL_SEND_EMAIL" ? { status: 503 } : undefined;
  await send();
  await rest();
  composio.fault = undefined;
  const reads = composio.of("GMAIL_FETCH_EMAILS").length;
  const missing = await check("compose-1");
  assert.equal(missing.checked, "compose-1");
  assert.equal(missing.items.find((item: MailOut) => item.key === "compose-1").state, "unsure");
  assert.equal(composio.of("GMAIL_FETCH_EMAILS").length, reads + 1);
  mine.add({ from: mine.address, to: "priya@acme.example", subject: "Lunch", text: "Noon?", labels: ["SENT"], at: Date.now() });
  const confirmed = await check("compose-1");
  assert.equal(confirmed.items.find((item: MailOut) => item.key === "compose-1").state, "sent");
  assert.equal(composio.of("GMAIL_SEND_EMAIL").length, 2);
});

test("Mail distinguishes two questions answered with the same words, even if a Home receipt was lost", async () => {
  for (const secondUnclear of [true, false]) {
    const { composio, mine, desk, send, rest, restart, sql, ask } = setup();
    const now = Date.now(), to = "priya@acme.example";
    const answer = (at: number) => mine.add({ thread: "a", from: mine.address, to, text: "Yes", labels: ["SENT"], at });
    mine.add({ thread: "a", from: to, text: "Lunch?", at: now - 90_000 });
    answer(now - 60_000);
    desk().outbox.sendingFromHome(work, "a", to, "Yes")(false, !secondUnclear);
    sql.exec("UPDATE mail_from_home SET at = ?", now - 61_000);
    mine.add({ thread: "a", from: to, text: "Noon?", at: now - 30_000 });
    if (secondUnclear) desk().outbox.sendingFromHome(work, "a", to, "Yes")(false, true);
    restart();
    await send({ thread: "a", text: "Yes" });
    assert.deepEqual([(await rest())[0].state, composio.of("GMAIL_REPLY_TO_THREAD").length], secondUnclear ? ["unsure", 0] : ["sent", 1]);
    if (secondUnclear) {
      answer(Date.now());
      assert.equal((await ask({ type: "mail.outbox", check: "compose-1" })).items[0].state, "sent");
      assert.equal(composio.of("GMAIL_REPLY_TO_THREAD").length, 0);
    }
  }
});

test("Mail does not deliver a reply Home may already have sent while Sent is empty", async () => {
  const { composio, mine, desk, send, rest, restart } = setup();
  mine.add({ id: "a1", thread: "a", from: "Priya <priya@acme.example>", subject: "Lunch" });
  desk().outbox.sendingFromHome(work, "a", "priya@acme.example", "Noon?")(false, true);
  restart();
  await send({ thread: "a" });
  assert.deepEqual([(await rest())[0].state, composio.of("GMAIL_REPLY_TO_THREAD").length], ["unsure", 0]);
  mine.add({ thread: "a", from: mine.address, to: "priya@acme.example", text: "Noon?", labels: ["SENT"], at: Date.now() });
  await send({ thread: "a" });
  assert.deepEqual([(await rest())[0].state, composio.of("GMAIL_REPLY_TO_THREAD").length], ["sent", 0]);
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
  assert.equal((await ask({ type: "mail.draft.discard", account: work, draft: third.draft })).type, "error");
  assert.equal(mine.messages.length, 1);
  assert.equal((await ask({ type: "mail.draft.discard", account: work, draft: { id: third.draft, opened: third.opened } })).type, "ok");
  assert.equal((await ask({ type: "mail.draft.discard", account: work, draft: { id: third.draft, opened: third.opened } })).type, "ok");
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
  await ask({ type: "mail.draft.save", compose: { key: "compose-1", account: work, to: ["priya@acme.example"], subject: "Lease", text: "nearly", draft: "r-1", opened: mine.drafts.get("r-1") } });
  await send({ subject: "Lease", text: "Signed", draft: "r-1", opened: mine.drafts.get("r-1"), draft_files: true });
  assert.equal((await rest())[0].state, "sent");
  assert.deepEqual(mine.messages.map((one) => [one.labels, one.text, one.files]), [[["SENT"], "Signed", files]]);
  assert.deepEqual([composio.of("GMAIL_SEND_EMAIL").length, composio.of("GMAIL_SEND_DRAFT").length, composio.of("GMAIL_DELETE_DRAFT").length], [0, 1, 0]);

  saved("r-2");
  composio.fault = (tool) => tool === "GMAIL_UPDATE_DRAFT" ? { status: 500 } : undefined;
  await send({ key: "compose-2", text: "Changed", draft: "r-2", opened: mine.drafts.get("r-2"), draft_files: true });
  assert.deepEqual((await rest())[0].error, "Gmail couldn't save what you changed");
  assert.equal((await rest())[0].state, "failed");
  assert.equal(composio.of("GMAIL_SEND_DRAFT").length, 1);

  composio.fault = (tool) => tool === "GMAIL_SEND_DRAFT" ? "lost" : undefined;
  await send({ key: "compose-2", subject: "Lease", text: "Changed", draft: "r-2", opened: mine.drafts.get("r-2"), draft_files: true });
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
