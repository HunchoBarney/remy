import assert from "node:assert/strict";
import { test } from "node:test";
import { ComposioApps, connectionKey } from "../src/apps.ts";
import type { MailAnswer, MailPage, MailRequest, MailThread } from "../src/mail-contract.ts";
import { MailDesk, type MailHost } from "../src/mail-desk.ts";
import { addresses, FRAME_BYTES, headerText, htmlText, jsonBytes } from "../src/mail-read.ts";
import { FakeComposio, FakeMailbox } from "./fake-gmail.ts";
import { memorySql } from "./sqlite.ts";

const work = await connectionKey("gmail", "ca_work");
const home = await connectionKey("gmail", "ca_home");

function setup(readMs = 1000, judged?: MailHost["judged"]) {
  const composio = new FakeComposio();
  const mine = composio.connect("ca_work", new FakeMailbox("kay@work.example"));
  const stored = new Map<string, unknown>();
  const storage = { get: async (key: string) => structuredClone(stored.get(key)) as any, put: async (key: string, value: unknown) => { stored.set(key, structuredClone(value)); }, delete: async (key: string) => stored.delete(key) };
  /** A brain that has just woken: nothing in memory, only what it stored. */
  const wake = () => {
    const apps = new ComposioApps("key", "owner", {
      get: async () => undefined, put: async () => {},
      accounts: { get: async (key) => storage.get(`session:${key}`), put: async (key, id) => { if (id) await storage.put(`session:${key}`, id); else await storage.delete(`session:${key}`); } },
    }, composio.fetch as typeof fetch);
    return new MailDesk({ apps: async () => apps, storage, sql: memorySql(), push: () => {}, wake: () => {}, fetch: composio.fetch as typeof fetch, readMs, judged });
  };
  const desk = wake();
  const ask = async (message: Record<string, unknown>, on = desk): Promise<any[]> => {
    const sent: (MailAnswer | { type: "error" })[] = [];
    await on.handle({ id: "1", ...message } as MailRequest, (answer) => { sent.push(answer); });
    return sent;
  };
  return { composio, mine, desk, ask, wake, stored };
}
const pages = (answers: any[]): MailPage[] => answers.map((answer) => answer.page);

test("the inbox arrives as conversations, newest first, with everything a row shows", async () => {
  const { mine, ask } = setup();
  mine.add({ id: "a1", thread: "a", from: "Priya Shah <priya@acme.example>", subject: "Deck", at: 1000, text: "first" });
  mine.add({ id: "a2", thread: "a", from: "Kay <kay@work.example>", subject: "Re: Deck", at: 2000, labels: ["INBOX", "SENT"], text: "second" });
  mine.add({ id: "a3", thread: "a", from: "Sam <sam@acme.example>", subject: "Re: Deck", at: 3000, labels: ["INBOX", "UNREAD", "STARRED", "Label_1"], text: "third &amp; last",
    files: [{ id: "f1", name: "deck.pdf", mime: "application/pdf" }] });
  mine.add({ id: "b1", thread: "b", from: "Jo <jo@acme.example>", at: 4000 });
  mine.add({ id: "x1", thread: "x", from: "Archived <old@acme.example>", labels: [], at: 9000 });
  const [answer] = await ask({ type: "mail.list", view: { label: "INBOX" } });
  assert.equal(answer.left, 0);
  assert.deepEqual(answer.page.rows.map((row: any) => row.id), ["b", "a"]);
  const row = answer.page.rows[1];
  assert.deepEqual(row.people.map((one: any) => [one.name, one.you]), [["Priya Shah", undefined], ["Kay", true], ["Sam", undefined]]);
  assert.deepEqual([row.subject, row.snippet, row.at, row.unread, row.starred, row.files, row.messages, row.sort.kind],
    ["Deck", "third & last", 3000, true, true, true, ["a1", "a2", "a3"], "person"]);
  assert.equal(row.account, work);
  assert.doesNotMatch(JSON.stringify(answer), /ca_work/);
});

test("every kind of mail is in the list: sorting adds a kind and hides nothing", async () => {
  const { mine, ask } = setup();
  mine.add({ from: "Deals <offers@shop.example>", subject: "50% off everything", labels: ["INBOX", "CATEGORY_PROMOTIONS"] });
  mine.add({ from: "no-reply@service.example", subject: "Weekly digest", labels: ["INBOX", "CATEGORY_UPDATES"] });
  mine.add({ from: "Mom <mom@family.example>", subject: "Dinner?", text: "Are you free?" });
  const [{ page }] = await ask({ type: "mail.list", view: { label: "INBOX" } });
  assert.deepEqual(new Set(page.rows.map((row: any) => row.sort.kind)).size, 3);
  assert.equal(page.rows.length, 3);
});

const HOUR = 3_600_000;

test("a row says what the mail asks of him by the rules alone, and never offers a promotion", async () => {
  const { mine, ask, composio } = setup();
  const now = Date.now();
  mine.add({ id: "p1", thread: "p", from: "Priya <priya@acme.example>", text: "Can you send the deck?", at: now - 3 * HOUR });
  mine.add({ id: "q1", thread: "q", from: "Sam <sam@acme.example>", text: "Which room?", at: now - 5 * HOUR });
  mine.add({ id: "q2", thread: "q", from: "Kay <kay@work.example>", to: "Sam <sam@acme.example>", labels: ["SENT"], text: "2A", at: now - 4 * HOUR });
  mine.add({ id: "n", from: "Lee <lee@acme.example>", text: "Moved it to Tuesday. No reply needed.", at: now - 2 * HOUR });
  mine.add({ id: "b", from: "Bay Power <billing@baypower.example>", subject: "Your bill is ready", text: "Amount due: $84.12, due " + new Date(now + 5 * 24 * HOUR).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" }) + ".", at: now - HOUR });
  mine.add({ id: "o", from: "Deals <offers@shop.example>", subject: "50% off everything", text: "Shop now", labels: ["INBOX", "CATEGORY_PROMOTIONS"], at: now });
  mine.add({ id: "old", from: "Jo <jo@acme.example>", text: "Are you free?", at: now - 40 * 24 * HOUR });
  const [{ page }] = await ask({ type: "mail.list", view: { label: "INBOX" } });
  const sort = Object.fromEntries(page.rows.map((row: any) => [row.id, row.sort]));
  assert.deepEqual(sort.p, { kind: "person", matters: true });
  assert.deepEqual([sort.q.reply, sort.q.matters], ["no", false]);
  assert.equal(sort.n.reply, "no");
  assert.deepEqual([sort.b.kind, sort.b.matters, sort.b.reply, sort.b.due > now + 4 * 24 * HOUR], ["bill", true, "no", true]);
  assert.deepEqual([sort.o.kind, sort.o.matters], ["promotion", false]);
  assert.deepEqual(sort.old, { kind: "person" });
  assert.equal((await ask({ type: "mail.thread", account: work, thread: "q" }))[0].thread.sort.reply, "no");
  await ask({ type: "mail.list", view: { label: "INBOX" } });
  assert.equal(composio.of("GMAIL_FETCH_EMAILS").filter(({ args }) => /in:sent/.test(args.query)).length, 1);
});

test("mail still arrives when his sent mail can't be read, and doesn't claim he owes an answer", async () => {
  const { composio, mine, ask } = setup();
  mine.add({ id: "p", from: "Priya <priya@acme.example>", text: "Can you send the deck?", at: Date.now() });
  composio.fault = (_tool, _account, args) => /in:sent/.test(args.query ?? "") ? { status: 500 } : undefined;
  assert.deepEqual((await ask({ type: "mail.list", view: { label: "INBOX" } }))[0].page.rows[0].sort, { kind: "person" });
  composio.fault = undefined;
  assert.equal((await ask({ type: "mail.list", view: { label: "INBOX" } }))[0].page.rows[0].sort.matters, true);
});

test("what the judge said of a message is on its row, asked for under its mailbox", async () => {
  const asked: string[] = [];
  const { mine, ask } = setup(1000, async (account) => (id) => { asked.push(account + ":" + id); return { matters: true, reply: "yes", act: "draft", why: "Wants the deck", due: null }; });
  mine.add({ id: "p", from: "Priya <priya@acme.example>", text: "Can you send the deck?", at: Date.now() });
  mine.add({ id: "c", from: "Bank <no-reply@bank.example>", subject: "Your verification code", text: "Your verification code is 123456", at: Date.now() });
  const [{ page }] = await ask({ type: "mail.list", view: { label: "INBOX" } });
  assert.deepEqual(page.rows.find((row: any) => row.id === "p").sort, { kind: "person", matters: true, reply: "yes" });
  assert.deepEqual(asked, ["ca_work:p"]);
});

test("paging walks the whole mailbox once, and only the mailboxes named by a cursor", async () => {
  const { composio, mine, ask } = setup();
  composio.connect("ca_home", new FakeMailbox("kay@home.example")).add({ from: "a@b.example" });
  for (let i = 0; i < 120; i++) mine.add({ id: `m${i}`, from: "a@b.example", at: 1000 + i });
  const first = pages(await ask({ type: "mail.list", view: { label: "INBOX" } }));
  assert.deepEqual(new Set(first.map((page) => page.account)), new Set([work, home]));
  assert.equal(first.find((page) => page.account === home)!.next, undefined);
  const ids: string[] = [];
  let page = first.find((one) => one.account === work)!;
  for (;;) {
    ids.push(...page.rows.map((row) => row.id));
    if (!page.next) break;
    const next = pages(await ask({ type: "mail.list", view: { label: "INBOX" }, cursors: { [work]: page.next } }));
    assert.equal(next.length, 1);
    page = next[0];
  }
  assert.equal(ids.length, 120);
  assert.equal(new Set(ids).size, 120);
});

test("a mailbox that fails or hangs says so while the other's mail arrives, and Gmail's own words stay out", async () => {
  const { composio, mine, ask } = setup(80);
  mine.add({ from: "a@b.example" });
  composio.connect("ca_home", new FakeMailbox("kay@home.example"));
  for (const [fault, error] of [["hang", "Gmail didn't answer"], [{ status: 401 }, "Gmail signed Remy out"], [{ status: 500 }, "Gmail didn't answer"], ["refused", "Gmail turned that down"]] as const) {
    composio.fault = (_tool, account) => account === "ca_home" ? fault : undefined;
    const found = await ask({ type: "mail.list", view: { label: "INBOX" } });
    assert.deepEqual(found.map((answer) => answer.left), [1, 0]);
    assert.equal(found[0].page.rows.length, 1);
    assert.deepEqual(found[1].page, { account: home, rows: [], error });
  }
});

test("a read that Gmail was too busy for is tried once more", async () => {
  const { composio, mine, ask } = setup(5000);
  mine.add({ from: "a@b.example" });
  let busy = 1;
  composio.fault = () => busy-- > 0 ? { status: 429 } : undefined;
  assert.equal((await ask({ type: "mail.list", view: {} }))[0].page.rows.length, 1);
  busy = 5;
  assert.equal((await ask({ type: "mail.list", view: {} }))[0].page.error, "Gmail is limiting requests");
});

test("an answer from a mailbox removed while Gmail was reading never reaches Home", async () => {
  const { composio, mine, desk, ask } = setup();
  mine.add({ id: "a", from: "a@b.example", subject: "private" });
  const gate = Promise.withResolvers<void>();
  const asked = Promise.withResolvers<void>();
  composio.delay = async () => { asked.resolve(); await gate.promise; };
  const reading = ask({ type: "mail.thread", account: work, thread: "a" });
  await asked.promise;
  composio.connect("ca_home", new FakeMailbox("kay@home.example"));
  await desk.forget();
  composio.mailboxes.delete("ca_work");
  gate.resolve();
  const [answer] = await reading;
  assert.deepEqual([answer.type, answer.error], ["error", "That mailbox isn't connected"]);
});

test("after the brain slept, opening a mail is one request to Gmail, and a session Composio dropped is made again", async () => {
  const { composio, mine, ask, wake } = setup();
  mine.add({ id: "a", from: "a@b.example" });
  await ask({ type: "mail.list", view: {} });
  composio.requests.length = 0;
  assert.equal((await ask({ type: "mail.thread", account: work, thread: "a" }, wake()))[0].thread.messages.length, 1);
  assert.deepEqual(composio.requests, ["POST /tool_router/session/*/execute"]);
  composio.expire();
  assert.equal((await ask({ type: "mail.thread", account: work, thread: "a" }, wake()))[0].thread.messages.length, 1);
});

test("a conversation comes oldest first with bodies, files, pictures, reply address and draft id", async () => {
  const { mine, ask } = setup();
  mine.add({ id: "a1", thread: "a", from: '"Shah, Priya" <priya@acme.example>', to: 'Kay <kay@work.example>, "Lee, Jo" <jo@acme.example>', cc: "team@acme.example", replyTo: "desk@acme.example",
    subject: "Café", at: 1000, text: "plain", html: '<p>Rich ✓ <img src="cid:pic1"></p>',
    files: [{ id: "p", name: "pic.png", mime: "image/png", cid: "pic1" }, { id: "q", name: "unused.png", mime: "image/png", cid: "pic2" }, { id: "f", name: "a.pdf", mime: "application/pdf", size: 5 }] });
  const draft = mine.add({ id: "a2", thread: "a", from: "Kay <kay@work.example>", labels: ["DRAFT"], at: 2000, text: "so far" });
  mine.drafts.set("r-9", draft.id);
  mine.add({ id: "a3", thread: "a", from: "x@acme.example", labels: ["TRASH"], at: 3000 });
  const thread: MailThread = (await ask({ type: "mail.thread", account: work, thread: "a" }))[0].thread;
  assert.deepEqual(thread.messages.map((one) => one.id), ["a1", "a2"]);
  const [first, second] = thread.messages;
  assert.deepEqual(first.from, { name: "Shah, Priya", email: "priya@acme.example" });
  assert.deepEqual(first.to.map((one) => one.email), ["kay@work.example", "jo@acme.example"]);
  assert.equal(first.to[1].name, "Lee, Jo");
  assert.deepEqual([first.cc[0].email, first.reply_to?.[0].email, first.html, first.text], ["team@acme.example", "desk@acme.example", '<p>Rich ✓ <img src="cid:pic1"></p>', "plain"]);
  assert.deepEqual(Object.keys(first.inline ?? {}), ["pic1"]);
  assert.deepEqual(first.files.map((file) => file.name).sort(), ["a.pdf", "unused.png"]);
  assert.deepEqual([second.draft, second.from.you, second.text], ["r-9", true, "so far"]);
});

test("a conversation Gmail sends without parts still opens with its newest message whole, and the rest on request", async () => {
  const { composio, mine, ask } = setup();
  mine.whole = false;
  for (let i = 0; i < 6; i++) mine.add({ id: `a${i}`, thread: "a", from: "a@b.example", at: i + 1, text: `text ${i}`, html: `<p>html ${i}</p>` });
  const { messages } = (await ask({ type: "mail.thread", account: work, thread: "a" }))[0].thread as MailThread;
  assert.equal(messages[5].html, "<p>html 5</p>");
  assert.deepEqual(messages.slice(0, 5).map((one) => one.more), [true, true, true, true, true]);
  assert.equal(composio.of("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID").length, 1);
  assert.equal((await ask({ type: "mail.body", account: work, message: "a0" }))[0].message.html, "<p>html 0</p>");
});

test("no answer is ever too big for the Mac's socket", async () => {
  const { mine, ask } = setup();
  for (let i = 0; i < 8; i++) mine.add({ id: `a${i}`, thread: "a", from: "a@b.example", at: i + 1, html: `<p>${"é".repeat(150_000)}</p>` });
  mine.add({ id: "big", from: "a@b.example", html: "<p>" + "\u0001😀".repeat(900_000), text: "x".repeat(900_000) });
  const [thread] = await ask({ type: "mail.thread", account: work, thread: "a" });
  assert.ok(jsonBytes(thread) < FRAME_BYTES + 1000);
  assert.equal(thread.thread.messages.length, 8);
  assert.ok(thread.thread.messages[7].html);
  assert.equal(thread.thread.messages[0].more, true);
  const [body] = await ask({ type: "mail.body", account: work, message: "big" });
  assert.ok(jsonBytes(body) < FRAME_BYTES + 1000);
  assert.equal(body.message.clipped, true);
});

test("a conversation too big even without its bodies still opens, and says what it left out", async () => {
  const { mine, ask } = setup();
  const crowd = (n: number) => Array.from({ length: n }, (_, i) => `Person Number ${i} <person.number.${i}@a-long-company-name.example>`).join(", ");
  for (let i = 0; i < 100; i++) mine.add({ id: `a${i}`, thread: "a", from: "a@b.example", at: i + 1, to: crowd(500), text: `text ${i}` });
  const [answer] = await ask({ type: "mail.thread", account: work, thread: "a" });
  assert.ok(jsonBytes(answer) < FRAME_BYTES + 1000);
  const { messages, older } = answer.thread as MailThread;
  assert.deepEqual([messages.length, older, messages[0].to.length, messages[0].hidden, messages[0].more], [100, undefined, 20, 480, true]);
  assert.equal((await ask({ type: "mail.body", account: work, message: "a0" }))[0].message.to.length, 500);
  const long = "x".repeat(250);
  for (let i = 0; i < 100; i++) mine.add({ id: `b${i}`, thread: "b", from: "a@b.example", at: i + 1, files: Array.from({ length: 40 }, (_, n) => ({ id: `${n}`, name: long, mime: "application/pdf" })) });
  const [huge] = await ask({ type: "mail.thread", account: work, thread: "b" });
  assert.ok(jsonBytes(huge) < FRAME_BYTES + 1000);
  assert.equal(huge.thread.older + huge.thread.messages.length, 100);
  assert.equal(huge.thread.messages.at(-1).id, "b99");
});

test("text in an older charset reads as it was written, declared or not", async () => {
  const { mine, ask } = setup();
  const said = async (bytes: number[], charset?: string) => {
    const { id } = mine.add({ from: "a@b.example", text: "", bytes: Uint8Array.from(bytes), charset });
    return (await ask({ type: "mail.thread", account: work, thread: id }))[0].thread.messages[0].text;
  };
  const latin = [0x63, 0x61, 0x66, 0xe9], utf8 = [0x63, 0x61, 0x66, 0xc3, 0xa9];
  assert.deepEqual([await said(latin, "iso-8859-1"), await said(latin), await said(utf8), await said(utf8, "us-ascii"), await said(utf8, "UTF-8"), await said(utf8, "nonsense")], Array(6).fill("café"));
  assert.equal(await said([0x82, 0xb1, 0x82, 0xf1], "shift_jis"), "こん");
});

test("a small file Gmail puts in the message itself is listed and opens, as is a picture in its HTML", async () => {
  const { composio, mine, ask } = setup();
  mine.add({ id: "a", from: "a@b.example", html: '<img src="cid:dot">', files: [{ id: "f", name: "big.pdf", mime: "application/pdf" }, { id: "", name: "notes.txt", mime: "text/plain", data: "café" }, { id: "", name: "dot.png", mime: "image/png", cid: "dot", data: "png" }] });
  const { files, inline } = (await ask({ type: "mail.thread", account: work, thread: "a" }))[0].thread.messages[0];
  assert.deepEqual(files.map((file: any) => file.name), ["big.pdf", "notes.txt"]);
  const open = (file: unknown, more = {}) => ask({ type: "mail.file", account: work, message: "a", file, ...more }).then(([answer]) => answer);
  assert.equal((await open(files[1])).url, `data:text/plain;base64,${Buffer.from("café").toString("base64")}`);
  assert.equal((await open(inline.dot, { inline: true })).url, `data:image/png;base64,${Buffer.from("png").toString("base64")}`);
  assert.equal((await open(files[1], { inline: true })).type, "error");
  assert.equal((await open({ ...files[1], id: "part:0.9.9" })).type, "error");
  assert.equal(composio.of("GMAIL_GET_ATTACHMENT").length, 0);
});

test("a mailbox removed while a conversation's bodies are being read shows nothing of it", async () => {
  for (const fails of [false, true]) {
    const { composio, mine, desk, ask } = setup();
    mine.whole = false;
    mine.add({ id: "a", from: "a@b.example", text: "private words" });
    composio.delay = async (tool) => {
      if (tool !== "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID") return;
      composio.mailboxes.delete("ca_work");
      await desk.forget();
      if (fails) composio.fault = () => ({ status: 401 });
    };
    const [answer] = await ask({ type: "mail.thread", account: work, thread: "a" });
    assert.deepEqual([answer.type, answer.error], ["error", "That mailbox isn't connected"]);
  }
});

test("each mailbox says who he is there, his labels with what's unread, and his signature as text", async () => {
  const { composio, mine, ask } = setup();
  mine.signature = "<div>Kay<br>Acme &amp; Co</div><style>p{}</style>";
  mine.add({ from: "a@b.example", labels: ["INBOX", "UNREAD"] });
  composio.connect("ca_home", new FakeMailbox("kay@home.example"));
  composio.fault = (tool, account) => account === "ca_home" || tool === "GMAIL_GET_PROFILE" ? { status: 403 } : undefined;
  const { accounts } = (await ask({ type: "mail.accounts" }))[0];
  assert.deepEqual([accounts[0].address, accounts[0].name, accounts[0].signature], ["kay@work.example", "Kay", "Kay\nAcme & Co"]);
  assert.deepEqual(accounts[0].labels.map((label: any) => [label.id, label.kind, label.unread]), [["INBOX", "system", 1], ["SENT", "system", 0], ["Label_1", "user", 0]]);
  assert.deepEqual(accounts[1], { key: home, labels: [], error: "Gmail signed Remy out" });
});

test("files: a link for a download, bytes for a small picture, and nothing but pictures as bytes", async () => {
  const { ask } = setup();
  const file = { id: "f1", name: "../a/b.png", mime: "image/png" };
  assert.deepEqual((await ask({ type: "mail.file", account: work, message: "m1", file }))[0], { type: "mail.file", id: "1", name: ".._a_b.png", mime: "image/png", url: "https://files.example.com/f1" });
  assert.equal((await ask({ type: "mail.file", account: work, message: "m1", file, inline: true }))[0].url, "data:image/png;base64,AQID");
  for (const mime of ["image/svg+xml", "text/html"]) assert.equal((await ask({ type: "mail.file", account: work, message: "m1", file: { ...file, mime }, inline: true }))[0].type, "error");
});

test("no mailbox, a wrong mailbox and nonsense all answer instead of hanging", async () => {
  const { composio, ask } = setup();
  for (const message of [{ type: "mail.thread", account: "ca_work", thread: "a" }, { type: "mail.thread", account: work, thread: "../x" }, { type: "mail.body", account: work },
    { type: "mail.list", view: { label: "INBOX OR 1" } }, { type: "mail.list", view: { query: "x".repeat(2000) } }, { type: "mail.file", account: work, message: "m", file: null }, { type: "mail.wat" }]) {
    assert.equal((await ask(message)).at(-1).type, "error", JSON.stringify(message));
  }
  assert.equal(composio.calls.length, 0);
  composio.mailboxes.clear();
  const none = setup();
  none.composio.mailboxes.clear();
  assert.deepEqual(await none.ask({ type: "mail.list", view: {} }), [{ type: "mail.page", id: "1", left: 0 }]);
  assert.deepEqual(await none.ask({ type: "mail.accounts" }), [{ type: "mail.accounts", id: "1", accounts: [] }]);
});

test("nothing from a mail is logged when reading it fails", async (t) => {
  const { composio, mine, ask } = setup();
  mine.add({ id: "a", from: "Priya <priya@acme.example>", subject: "very private" });
  const logged: unknown[] = [];
  for (const level of ["log", "warn", "error"] as const) t.mock.method(console, level, (...args: unknown[]) => { logged.push(...args); });
  composio.fault = () => ({ status: 400 });
  await ask({ type: "mail.thread", account: work, thread: "a" });
  await ask({ type: "mail.list", view: { query: "from:priya private" } });
  assert.equal(logged.length, 2);
  assert.doesNotMatch(JSON.stringify(logged), /priya|private|secret|ca_work/i);
});

test("addresses, encoded headers and HTML read the way a mail app shows them", () => {
  assert.deepEqual(addresses('"Doe, \\"JD\\" Jane" <jane@x.example>, bob@x.example, Undisclosed recipients:;, <BOB@x.example>, junk'),
    [{ name: 'Doe, "JD" Jane', email: "jane@x.example" }, { name: "bob@x.example", email: "bob@x.example" }]);
  assert.deepEqual(addresses(["Team: a@x.example, b@x.example;"]).map((one) => one.email), ["a@x.example", "b@x.example"]);
  assert.equal(headerText("=?UTF-8?B?Q2Fmw6k=?= =?utf-8?Q?_cr=C3=A8me?= ok"), "Café crème ok");
  assert.equal(headerText("=?x-nope?Q?a?="), "a");
  assert.equal(htmlText("<head><title>no</title></head><p>One&nbsp;two</p><script>bad()</script><div>Three &#39;x&#39;</div><!-- hidden -->"), "One two\nThree 'x'");
});
