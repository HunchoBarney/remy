import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test, { type TestContext } from "node:test";
import { fakeComposio, type FakeAccount, type FakeMail } from "./fake-composio.ts";
import { memorySql } from "./sqlite.ts";
import { gist } from "../src/recent-mail.ts";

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
async function window(t: TestContext, accounts: FakeAccount[], env: Record<string, unknown> = {}) {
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
  const instance = new Home(ctx as never, { COMPOSIO_API_KEY: "fixture", BRAIN_URL: "https://brain.test", ...env,
    DIRECTORY: { idFromName: (name: string) => name, get: () => new Proxy(directory, { get: (target, name) => (target as any)[name] ?? (async () => undefined) }) } } as never);
  const inside = instance as any;
  inside.admitted = async () => true;
  inside.feed.wait = WAIT;
  inside.mailWaits = [WAIT / 4, WAIT];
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

test("a mailbox that is rate limited for a moment is asked again and fills Home, without ever being called broken", async (t) => {
  const accounts: FakeAccount[] = [{ app: "gmail", id: "ca_mail", mail: [ask()], fail: 429 }];
  const { feeds, mail: rows } = await digest(t, accounts, {}, () => setTimeout(() => { accounts[0].fail = undefined; }, WAIT / 2));
  assert.ok(feeds().every(({ checks }: any) => checks.every(({ status }: any) => status !== "failed")));
  assert.deepEqual(rows().map((row) => row.title), ["Contract question"]);
  assert.deepEqual([feeds().at(-1).partial, feeds().at(-1).reading], [undefined, undefined]);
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

const digest = async (t: TestContext, accounts: FakeAccount[], env?: Record<string, unknown>, before = () => {}) => {
  const home = await window(t, accounts, env);
  before();
  await home.say({ type: "feed.get", id: "first", mail: true });
  await home.settle();
  return { ...home, mail: () => home.feeds().at(-1).mail as any[] };
};
const newsletter = (n: number, ago: number) => mail("news" + n, "Morning Brew <crew@morningbrew.test>", "Issue #" + n + ": top stories", "Unsubscribe any time. Markets rose.", ago, ["INBOX", "CATEGORY_PROMOTIONS"]);

test("a quiet mailbox he keeps read still fills Home: mail already read and weeks old is listed", async (t) => {
  const { feeds, mail: rows } = await digest(t, [{ app: "gmail", id: "ca_mail", delay: 3 * WAIT, mail: [
    { ...ask(), id: "old", labels: ["INBOX"], at: Date.now() - 20 * DAY },
    mail("bill", "City Power <billing@citypower.test>", "Your bill is ready", "Amount due: $48.00 by Dec 28.", 9 * DAY, ["INBOX", "CATEGORY_UPDATES"]),
  ] }]);
  assert.deepEqual([feeds()[0].mail, feeds()[0].reading], [[], ["gmail"]]);
  assert.deepEqual(rows().map((row) => [row.title, row.mail_kind, row.matters, row.unread]), [["Your bill is ready", "bill", true, undefined], ["Contract question", "person", true, undefined]]);
  assert.equal(rows()[0].snippet, "Amount due: $48.00 by Dec 28.");
  assert.ok(rows().every((row) => row.connection_key && !("ref" in row) && !("gmailAccount" in row)));
});

test("a mailbox of newsletters is shown as what it is, with nothing claimed to need him", async (t) => {
  const { feeds, mail: rows } = await digest(t, [{ app: "gmail", id: "ca_mail", mail: Array.from({ length: 30 }, (_, n) => newsletter(n, n * HOUR)) }]);
  assert.equal(rows().length, 30);
  assert.ok(rows().every((row) => !row.matters && row.reply_expected === false));
  assert.deepEqual(feeds().at(-1).items, []);
});

test("a busy mailbox lists its newest conversations once each and marks the ones he already answered", async (t) => {
  const busy = Array.from({ length: 300 }, (_, n) => mail("m" + n, "Sam " + n + " <sam" + n + "@work.test>", "Topic " + n, "Can you look at this?", (n + 1) * HOUR));
  busy[0].thread = busy[5].thread = "same";
  const { mail: rows } = await digest(t, [{ app: "gmail", id: "ca_mail", mail: [...busy, { ...mail("sent", "me@example.test", "Re: Topic 1", "Done", HOUR / 2, ["SENT"]), thread: "m1", to: "sam1@work.test" }] }]);
  assert.equal(rows().length, 49);
  assert.deepEqual(rows().slice(0, 3).map((row) => [row.title, row.answered ?? false, row.matters]), [["Topic 0", false, true], ["Topic 1", true, false], ["Topic 2", false, true]]);
});

test("someone waiting behind a full page of newsletters is still listed, opens, and the page says there is more", async (t) => {
  const { inside, say, settle, feeds, sent, mail: rows } = await digest(t, [{ app: "gmail", id: "ca_mail", mail: [
    ...Array.from({ length: 120 }, (_, n) => newsletter(n, n * HOUR / 2)), { ...ask(), at: Date.now() - 3 * DAY, labels: ["INBOX"] },
  ] }]);
  assert.equal(feeds().at(-1).mail_more, true);
  const sources = (await inside.cloudReads("owner", false)).gmail;
  await inside.feed.scanMail(sources);
  await say({ type: "feed.get", id: "scanned", mail: true });
  await settle();
  const found = rows().find((row) => row.title === "Contract question");
  assert.deepEqual([found?.matters, found?.mail_kind, "ref" in found, "gmailAccount" in found], [true, "person", false, false]);
  await say({ type: "feed.detail", id: "open", item: found.id });
  await settle();
  assert.match(JSON.stringify(sent.filter(({ id }: any) => id === "open")), /confirm the start date/);
});

test("his own last word is only waited on when it asks for something or nobody wrote first", async (t) => {
  const mine = (id: string, thread: string, to: string, text: string): FakeMail => ({ ...mail(id, "me@example.test", "Re: " + thread, text, 2 * DAY, ["SENT"]), thread, to });
  const { feeds } = await digest(t, [{ app: "gmail", id: "ca_mail", mail: [
    { ...mail("lunch", "Omar <omar@studio.test>", "lunch", "Friday?", 3 * DAY, ["INBOX"]) }, mine("yes", "lunch", "Omar <omar@studio.test>", "Friday at noon works."),
    { ...mail("quote", "Lee <lee@studio.test>", "quote", "Here is the price.", 3 * DAY, ["INBOX"]) }, mine("terms", "quote", "Lee <lee@studio.test>", "Could you do it for less?"),
    mine("first", "intro", "Kim <kim@studio.test>", "I would like 250 cards on thick stock."),
  ] }]);
  assert.deepEqual(feeds().at(-1).items.filter((item: any) => item.kind === "waiting").map((item: any) => item.from?.name).sort(), ["Kim", "Lee"]);
});

test("a sign-in that ends while Home is open is told to the window at the next mail check", async (t) => {
  const accounts: FakeAccount[] = [{ app: "gmail", id: "ca_mail", mail: [ask()] }];
  const { inside, say, sent, stored, settle } = await digest(t, accounts);
  await say({ type: "apps.list", id: "apps" });
  accounts[0].status = "EXPIRED";
  stored.set("mailCheckAt", Date.now() - 1);
  await inside.alarm();
  await settle();
  const apps = sent.filter(({ type }: any) => type === "apps").at(-1)?.apps;
  assert.deepEqual(apps?.map(({ slug, status }: any) => [slug, status]), [["gmail", "needs_auth"]]);
});

test("every connected mailbox is listed together, and one that fails doesn't hide the others", async (t) => {
  const accounts: FakeAccount[] = [
    { app: "gmail", id: "ca_home", mail: [ask()] }, { app: "gmail", id: "ca_work", mail: [mail("w", "Lee <lee@work.test>", "Standup", "Moving to ten.", HOUR)] },
    { app: "gmail", id: "ca_broken", fail: 500 },
  ];
  const { feeds, mail: rows } = await digest(t, accounts);
  assert.deepEqual(rows().map((row) => row.title), ["Standup", "Contract question"]);
  assert.equal(new Set(rows().map((row) => row.connection_key)).size, 2);
  assert.deepEqual([feeds().at(-1).partial, feeds().at(-1).reading], [["gmail"], undefined]);
});

test("mail that comes in after the last read reaches what needs him, without waiting out the hour", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const accounts: FakeAccount[] = [{ app: "gmail", id: "ca_mail", mail: [ask()] }];
  const { say, settle, feeds } = await digest(t, accounts);
  t.mock.timers.tick(6 * 60_000);
  accounts[0].mail!.push(mail("new", "Omar <omar@studio.test>", "Quick question", "Are you free tomorrow?", 60_000));
  await say({ type: "feed.get", id: "again", mail: true });
  await settle();
  assert.deepEqual(feeds().at(-1).items.map((item: any) => item.title).sort(), ["Contract question", "Quick question"]);
});

/** A stand-in for the small model: answers each email by its subject, and keeps what it was sent. */
function judge(says: Record<string, Record<string, unknown>>) {
  const asked: any[] = [];
  const KEYS = { fetch: async (request: Request) => {
    const body = await request.json() as any;
    const said = (text: unknown) => Response.json({ id: "r", object: "response", status: "completed", model: body.model, output: [{ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: JSON.stringify(text), annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1 } });
    if (body.text.format.name === "drafts") return said({ drafts: ["Yes, go ahead."] });
    asked.push(body);
    const mails = JSON.parse(/\[\{[\s\S]*\}\]/.exec(body.input)![0]) as { n: number; subject: string }[];
    const emails = mails.map(({ n, subject }) => ({ n, matters: false, reply: "no", act: "none", why: "Nothing to do", due: null, ...says[subject] }));
    return said({ emails });
  } };
  return { asked, env: { KEYS, KEYS_URL: "https://keys.test", KEYS_TOKEN: "t", MODEL: "m", MAIL_JUDGE: "on" } };
}

test("Needs you leads with who is really waiting on him, and drops the photos nobody asked about", async (t) => {
  const { asked, env } = judge({ "Contract redlines": { matters: true, reply: "yes", act: "draft", why: "Wants your OK on two contract changes" }, "Old thread": { matters: true, reply: "yes", act: "draft", why: "Asked for your address" } });
  const accounts: FakeAccount[] = [{ app: "gmail", id: "ca_mail", mail: [
    mail("photos", "Lena <lena@studio.test>", "Photos from Tahoe", "Finally uploaded them!", HOUR),
    mail("contract", "Dana <dana@studio.test>", "Contract redlines", "Legal came back with two changes. If you agree I'll send it for signature.", 5 * HOUR),
    mail("old", "Omar <omar@studio.test>", "Old thread", "I still need your address.", 6 * DAY, ["INBOX"]),
    newsletter(1, HOUR),
  ] }];
  const { say, settle, feeds, mail: rows } = await digest(t, accounts, env);
  const items = [...feeds().at(-1).items].sort((a: any, b: any) => (a.rank ?? 50) - (b.rank ?? 50) || b.at - a.at);
  assert.deepEqual(items.map((item: any) => [item.title, item.reply_expected, item.ask]), [["Contract redlines", true, "Wants your OK on two contract changes"], ["Old thread", true, "Asked for your address"]]);
  assert.deepEqual(rows().find((row) => row.title === "Photos from Tahoe").matters, false);
  assert.equal(rows().length, 4);
  assert.ok(feeds().every((feed: any) => !("open" in feed) && feed.mail.every((row: any) => !("first" in row) && !("text" in row))));
  assert.equal(asked.length, 1);
  assert.ok(!asked[0].input.includes("@studio.test"));
  await say({ type: "feed.get", id: "again", mail: true });
  await settle();
  assert.equal(asked.length, 1);
  await say({ type: "feed.act", id: "done", item: items[1].id, action: "done" });
  await settle();
  assert.deepEqual(feeds().at(-1).items.map((item: any) => item.title), ["Contract redlines"]);
  assert.equal(feeds().at(-1).mail.length, 4);
});

test("an email judged to need an answer gets its draft unasked, opens as one, and stays put when new mail is pushed", async (t) => {
  const { env } = judge({ "Old thread": { matters: true, reply: "yes", act: "draft", why: "Asked for your address" } });
  const accounts: FakeAccount[] = [{ app: "gmail", id: "ca_mail", mail: [
    mail("photos", "Lena <lena@studio.test>", "Photos from Tahoe", "Finally uploaded them!", HOUR),
    mail("old", "Omar <omar@studio.test>", "Old thread", "I still need your address.", 6 * DAY, ["INBOX"]),
  ] }];
  const { say, settle, sent, feeds, inside, ws } = await digest(t, accounts, env);
  const needs = () => feeds().at(-1).items.map((item: any) => [item.title, item.reply_expected, item.draft]);
  assert.deepEqual(needs(), [["Old thread", true, undefined]]);
  const { id } = feeds().at(-1).items[0];
  await say({ type: "feed.draft", id: "draft", items: [id] });
  await settle();
  assert.deepEqual(needs(), [["Old thread", true, "Yes, go ahead."]]);
  await say({ type: "feed.detail", id: "open", item: id });
  await settle();
  assert.equal(sent.find((frame) => frame.type === "feed.detail" && frame.id === "open")?.item.reply_expected, true);
  ws.serializeAttachment({ ...ws.deserializeAttachment() as object, updateInventory: "now" });
  const { gmail } = await inside.cloudReads("owner", false);
  await inside.pushMailFeed([ws], "owner", "UTC", gmail, [], true, () => true);
  assert.equal(feeds().at(-1).updates_for, "now");
  assert.deepEqual(needs(), [["Old thread", true, "Yes, go ahead."]]);
  assert.equal(feeds().at(-1).mail.length, 2);
  assert.ok(!("open" in feeds().at(-1)));
});

test("with the judge off or failing, Home keeps every person's mail and asks for nothing", async (t) => {
  const accounts: FakeAccount[] = [{ app: "gmail", id: "ca_mail", mail: [ask()] }];
  const off = judge({});
  const quiet = await digest(t, accounts, { ...off.env, MAIL_JUDGE: undefined });
  assert.deepEqual([quiet.feeds().at(-1).items.map((item: any) => item.reply_expected), off.asked.length], [[null], 0]);
  t.mock.restoreAll();
  const broken = await digest(t, accounts, { ...off.env, KEYS: { fetch: async () => Response.json({ error: { message: "down" } }, { status: 500 }) } });
  assert.deepEqual(broken.feeds().at(-1).items.map((item: any) => item.title), ["Contract question"]);
  assert.ok(broken.mail()[0].matters);
});

test("any listed mail opens, muted senders stop mattering, and a removed mailbox leaves nothing behind", async (t) => {
  const accounts: FakeAccount[] = [{ app: "gmail", id: "ca_mail", mail: [{ ...ask(), labels: ["INBOX"], at: Date.now() - 6 * DAY }, newsletter(1, HOUR)] }];
  const { say, settle, sent, feeds, inside, mail: rows } = await digest(t, accounts);
  const asked = rows().find((row) => row.title === "Contract question");
  await say({ type: "feed.detail", id: "open", item: asked.id });
  await settle();
  assert.equal(sent.find(({ type, id }) => type === "feed.detail" && id === "open")?.item.thread[0].text, "Can you confirm the start date by Friday?");
  await say({ type: "feed.act", id: "mute", item: asked.id, action: "mute" });
  await settle();
  await say({ type: "feed.get", id: "muted", mail: true });
  await settle();
  assert.deepEqual(rows().map((row) => row.matters), [false, false]);
  await say({ type: "feed.act", id: "later", item: asked.id, action: "snooze", until: Date.now() + DAY });
  await settle();
  await say({ type: "feed.detail", id: "snoozed", item: asked.id });
  await settle();
  assert.equal(sent.find(({ type, id }) => type === "feed.detail" && id === "snoozed")?.item.title, "Contract question");
  accounts.pop();
  await inside.connectionRemoved("gmail", "ca_mail");
  await say({ type: "feed.get", id: "gone", mail: true });
  await settle();
  assert.deepEqual(feeds().at(-1).mail, []);
  assert.equal(inside.feed.item(asked.id), undefined);
});

test("the preview line is the message's own first words", () => {
  assert.equal(gist("Hi Alex,\n\nCan you send the deck? https://x.test/a?b=1\n\nOn Mon, Lee wrote:\n> old"), "Can you send the deck?");
  assert.equal(gist("<html><head><style>p{color:red}</style></head><body><p>Your order&nbsp;shipped.</p></body></html>"), "Your order shipped.");
  assert.equal(gist("\u034f\u200c\u00ad\u034f View in browser | Sale ends soon"), "Sale ends soon");
  assert.ok(gist("word ".repeat(200)).length <= 161);
});
