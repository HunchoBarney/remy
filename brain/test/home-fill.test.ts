import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test, { type TestContext } from "node:test";
import { fakeComposio, type FakeAccount, type FakeMail } from "./fake-composio.ts";
import { memorySql } from "./sqlite.ts";
import { checkGmailReply } from "../src/feed.ts";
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

const looks = (calls: { tool: string; arguments: any }[]) => calls.filter(({ arguments: args }) => args.ids_only === true).length;
const titles = (feed: any) => feed.items.map((item: any) => item.title).sort();

test("an open window shows new mail at its next look, and a look that finds nothing reads no mail and sends nothing", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const accounts: FakeAccount[] = [{ app: "gmail", id: "ca_mail", mail: [ask()] }];
  const { say, settle, sent, feeds, calls } = await digest(t, accounts);
  const look = async () => {
    t.mock.timers.tick(45_000);
    const before = [calls.length, feeds().length, looks(calls)];
    await say({ type: "feed.get", id: "look", mail: true, contacts: true, check: true });
    await settle();
    return [calls.length - before[0], feeds().length - before[1], looks(calls) - before[2]];
  };
  await look();
  assert.deepEqual(await look(), [1, 0, 1], "one list of ids, and no mail read");
  assert.deepEqual(sent.at(-1), { type: "ok", id: "look" });
  accounts[0].mail!.push(mail("new", "Omar <omar@studio.test>", "Quick question", "Are you free tomorrow?", 0));
  assert.equal((await look())[1], 1);
  assert.deepEqual(titles(feeds().at(-1)), ["Contract question", "Quick question"]);
  assert.deepEqual(feeds().at(-1).mail.map((row: any) => row.title), ["Quick question", "Contract question"]);
  assert.deepEqual(await look(), [1, 0, 1]);
  accounts[0].fail = 503;
  assert.equal((await look())[1], 0, "a look that fails leaves the list alone");
});

test("new mail that couldn't be read at first shows at the next look, in every window", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const accounts: FakeAccount[] = [{ app: "gmail", id: "ca_mail", mail: [ask()] }];
  const { say, settle, feeds, calls, inside } = await digest(t, accounts);
  const other: any[] = [];
  let link: unknown = { home: "owner", node: "other", conn: "other", kind: "mac", mailActions: true, fed: { at: Date.now(), contacts: false, mail: true } };
  inside.ctx.getWebSockets().push({ readyState: 1, serializeAttachment: (value: unknown) => { link = value; }, deserializeAttachment: () => link, send: (message: string) => { other.push(JSON.parse(message)); }, close() {} });
  const look = async () => { t.mock.timers.tick(45_000); await say({ type: "feed.get", id: "look", mail: true, check: true }); await settle(); };
  accounts[0].mail!.push(mail("new", "Omar <omar@studio.test>", "Quick question", "Are you free tomorrow?", 0));
  accounts[0].reads = false;
  await look();
  assert.deepEqual([feeds().at(-1), other.at(-1)].map(titles), [["Contract question"], ["Contract question"]]);
  delete accounts[0].reads;
  await look();
  for (const feed of [feeds().at(-1), other.at(-1)]) {
    assert.deepEqual(titles(feed), ["Contract question", "Quick question"]);
    assert.deepEqual(feed.mail.map((row: any) => row.title), ["Quick question", "Contract question"]);
  }
  const before = calls.length;
  await look();
  assert.equal(calls.length - before, 1, "once read, a look is one list of ids again");
});

test("opening Remy answers at once with the list it had, then with the mail that came in since", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const accounts: FakeAccount[] = [{ app: "gmail", id: "ca_mail", mail: [ask()] }];
  const { say, settle, feeds } = await digest(t, accounts);
  for (let n = 0; n < 2; n++) {
    t.mock.timers.tick(60_000);
    await say({ type: "feed.get", id: "earlier", mail: true });
    await settle();
  }
  t.mock.timers.tick(60_000);
  accounts[0].mail!.push(mail("new", "Omar <omar@studio.test>", "Quick question", "Are you free tomorrow?", 0));
  const before = feeds().length;
  await say({ type: "feed.get", id: "open", mail: true });
  await settle();
  assert.deepEqual(feeds().slice(before).map((feed: any) => [feed.id, titles(feed)]), [["open", ["Contract question"]], [undefined, ["Contract question", "Quick question"]]]);
});

test("mail he answers or archives in Gmail leaves what needs him at the next look", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const accounts: FakeAccount[] = [{ app: "gmail", id: "ca_mail", mail: [ask(), mail("omar", "Omar <omar@studio.test>", "Quick question", "Are you free tomorrow?", HOUR)] }];
  const { say, settle, feeds } = await digest(t, accounts);
  const look = async () => { t.mock.timers.tick(45_000); await say({ type: "feed.get", id: "look", mail: true, check: true }); await settle(); return feeds().at(-1); };
  accounts[0].mail!.push({ ...mail("sent", "me@example.test", "Re: Contract question", "Friday is fine.", 0, ["SENT"]), thread: "ask", to: "priya@studio.test" });
  const answered = await look();
  assert.deepEqual(titles(answered), ["Quick question"]);
  assert.equal(answered.mail.find((row: any) => row.title === "Contract question").answered, true);
  accounts[0].mail!.find(({ id }) => id === "omar")!.labels = [];
  assert.deepEqual(titles(await look()), []);
});

test("mail Remy answers from Chat leaves every open window's list right away", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const accounts: FakeAccount[] = [{ app: "gmail", id: "ca_mail", mail: [ask()] }];
  const { settle, feeds, inside, ws } = await digest(t, accounts);
  t.mock.timers.tick(1000);
  accounts[0].mail!.push({ ...mail("sent", "me@example.test", "Re: Contract question", "Friday is fine.", 0, ["SENT"]), thread: "ask", to: "priya@studio.test" });
  await inside.approved(ws, "owner", "UTC", ["GMAIL_FETCH_EMAILS: done"]);
  await settle();
  assert.deepEqual(titles(feeds().at(-1)), ["Contract question"], "reading mail changes nothing");
  await inside.approved(ws, "owner", "UTC", ["GMAIL_REPLY_TO_THREAD: done"]);
  await settle();
  assert.deepEqual(titles(feeds().at(-1)), []);
});

test("every open window hears of new mail, whichever one looked", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const accounts: FakeAccount[] = [{ app: "gmail", id: "ca_mail", mail: [ask()] }];
  const { say, settle, inside } = await digest(t, accounts);
  const heard: any[] = [];
  let link: unknown = { home: "owner", node: "other", conn: "other", kind: "mac", mailActions: true, fed: { at: Date.now(), contacts: false, mail: true } };
  inside.ctx.getWebSockets().push({ readyState: 1, serializeAttachment: (value: unknown) => { link = value; }, deserializeAttachment: () => link, send: (message: string) => { heard.push(JSON.parse(message)); }, close() {} });
  t.mock.timers.tick(45_000);
  accounts[0].mail!.push(mail("new", "Omar <omar@studio.test>", "Quick question", "Are you free tomorrow?", 0));
  await say({ type: "feed.get", id: "look", mail: true, check: true });
  await settle();
  assert.deepEqual(heard.map(titles), [["Contract question", "Quick question"]]);
});

test("while a slow mailbox is read again, the list he had stays up", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const accounts: FakeAccount[] = [{ app: "gmail", id: "ca_mail", mail: [ask()] }];
  const { say, settle, feeds } = await digest(t, accounts);
  t.mock.timers.tick(45_000);
  accounts[0].delay = 3 * WAIT;
  accounts[0].mail!.push(mail("new", "Omar <omar@studio.test>", "Quick question", "Are you free tomorrow?", 0));
  const before = feeds().length;
  await say({ type: "feed.get", id: "look", mail: true, check: true });
  await settle();
  const after = feeds().slice(before);
  assert.deepEqual([titles(after[0]), after[0].reading], [["Contract question"], ["gmail"]]);
  assert.deepEqual([titles(after.at(-1)), after.at(-1).reading], [["Contract question", "Quick question"], undefined]);
});

test("Home keeps Gmail drafts out of conversation and history and leaves the reply to Gmail", async (t) => {
  const draft = { ...mail("draft", "me@example.test", "Unfinished", "Monday instead.", HOUR, ["DRAFT"]), thread: "ask", to: ask().from };
  const account = { app: "gmail", id: "ca_mail", mail: [ask(), draft, { ...draft, id: "other", thread: "other" }] };
  const { say, settle, sent, inside, calls, mail: rows } = await digest(t, [account]);
  inside.mayApprove = () => true;
  const item = rows()[0].id;
  inside.feed.keepDraft(inside.answerable(item), "Friday works.");
  calls.length = 0;
  await say({ type: "feed.detail", id: "open", item });
  await settle();
  const detail = sent.find((one) => one.id === "open").item;
  assert.deepEqual([detail.thread.map((one: any) => one.text), detail.history, detail.draft || "", detail.reply_expected],
    [[ask().text], [], "", false]);
  assert.match(detail.why, /finish.*Gmail/i);
  assert.equal(calls.length, 2);
  await say({ type: "feed.get", id: "again", mail: true });
  await settle();
  assert.equal(rows()[0].draft, undefined);
  assert.match(rows()[0].why, /finish.*Gmail/i);
  assert.equal(calls.length, 2);
  draft.text = "Tuesday instead.";
  await say({ type: "feed.send", id: "send", replies: [{ item, text: "Friday works." }] });
  await settle();
  assert.match(sent.find((one) => one.id === "send").error, /finish.*Gmail/i);
  assert.deepEqual(calls.slice(2).map(({ tool, account }) => [tool, account]), [["GMAIL_FETCH_MESSAGE_BY_THREAD_ID", "ca_mail"]]);
});

for (const opened of [true, false]) test(`a Gmail draft saved ${opened ? "after opening a card" : "before first open"} blocks only that mailbox, even in a batch`, async (t) => {
  const work = [ask()];
  const other = { ...ask(), subject: "Other question" };
  const { say, settle, sent, inside, calls, mail: rows } = await digest(t, [
    { app: "gmail", id: "ca_work", mail: work },
    { app: "gmail", id: "ca_other", mail: [other], tools: { GMAIL_REPLY_TO_THREAD: { labelIds: ["SENT"] } } },
  ]);
  inside.mayApprove = () => true;
  const item = rows().find((row) => row.title === ask().subject).id;
  const second = rows().find((row) => row.title === other.subject).id;
  inside.feed.keepDraft(inside.answerable(item), "Old suggestion");
  if (opened) {
    await say({ type: "feed.detail", id: "before", item });
    await settle();
    assert.equal(sent.find((one) => one.id === "before").item.thread.length, 1);
  }
  work.push({ ...mail("late", "me@example.test", "Re: Contract", "", HOUR, ["DRAFT"]), thread: "ask" });
  calls.length = 0;
  await say({ type: "feed.send", id: "batch", replies: [{ item, text: "Old suggestion" }, { item: second, text: "Yes" }] });
  await settle();
  const batch = sent.find((one) => one.id === "batch");
  assert.deepEqual(batch.sent, [second]);
  assert.match(batch.failed[0].error, /finish.*Gmail/i);
  assert.match(batch.mail.find((row: any) => row.id === item).why, /finish.*Gmail/i);
  assert.equal(batch.mail.find((row: any) => row.id === item).draft, undefined);
  assert.deepEqual(calls.map(({ tool, account }) => [tool, account]), [
    ["GMAIL_FETCH_MESSAGE_BY_THREAD_ID", "ca_work"], ["GMAIL_FETCH_MESSAGE_BY_THREAD_ID", "ca_other"], ["GMAIL_REPLY_TO_THREAD", "ca_other"],
  ]);
  await say({ type: "feed.detail", id: "after", item });
  await settle();
  const detail = sent.find((one) => one.id === "after").item;
  assert.deepEqual(detail.thread.map((one: any) => one.text), [ask().text]);
  assert.match(detail.why, /finish.*Gmail/i);
  assert.equal(calls.length, 5);
});

/** Answers Gmail might really give that don't prove the whole conversation came back, by the check each one fails. */
const UNPROVEN: [string, (messages: any[]) => object][] = [
  ["page", (messages) => ({ messages, nextPageToken: "later" })],
  ["page", (messages) => ({ messages, next_page_token: "later" })],
  ["partial", (messages) => ({ messages, truncated: true })],
  ["estimate", (messages) => ({ messages, resultSizeEstimate: 9 })],
  ["estimate", (messages) => ({ messages, result_size_estimate: 9 })],
  ["thread", (messages) => ({ messages: messages.map(({ threadId, ...message }) => message) })],
  ["thread", (messages) => ({ messages: messages.map((message) => ({ ...message, threadId: "other" })) })],
  ["item", (messages) => ({ messages: messages.filter(({ messageId }) => messageId !== "ask") })],
  ["id", (messages) => ({ messages: [...messages, ...messages] })],
  ["labels", (messages) => ({ messages: [...messages, { messageId: "new", threadId: "ask", messageText: "Private words", messageTimestamp: new Date(Date.now()).toISOString() }] })],
  ["labels", (messages) => ({ messages: [...messages, { messageId: "null", threadId: "ask", labelIds: null }] })],
];
const conversation = () => [{ messageId: "ask", threadId: "ask", labelIds: ["INBOX"], sender: ask().from, messageText: ask().text, messageTimestamp: new Date(ask().at).toISOString() }];
const logs = (event: string): string[] => (console.log as any).mock.calls.map((call: any) => String(call.arguments[0])).filter((line: string) => line.includes(event));
const unprovenLogs = () => logs("gmail_thread_unproven");
const replyLogs = () => logs("gmail_reply_unlabelled");

for (const [i, [check, shape]] of UNPROVEN.entries()) test(`a Gmail conversation that fails the ${check} check (${i}) still sends once, holds nothing, and still stops for a draft`, async (t) => {
  let messages: any[] = conversation();
  const { say, settle, sent, inside, calls, mail: rows } = await digest(t, [{ app: "gmail", id: "ca_mail", mail: [ask()],
    tools: { GMAIL_FETCH_MESSAGE_BY_THREAD_ID: () => shape(messages), GMAIL_REPLY_TO_THREAD: { labelIds: ["SENT"] } } }]);
  inside.mayApprove = () => true;
  const item = rows()[0].id;
  const press = async (id: string) => { calls.length = 0; await say({ type: "feed.send", id, replies: [{ item, text: "Yes" }] }); await settle(); return sent.find((one) => one.id === id); };
  inside.feed.keepDraft(inside.answerable(item), "Friday works.");
  await say({ type: "feed.detail", id: "open", item });
  await settle();
  const detail = sent.find((one) => one.id === "open").item;
  assert.deepEqual([detail.draft, detail.reply_expected === false, /Gmail/.test(detail.why ?? "")], ["Friday works.", false, false]);
  assert.equal(inside.feed.gmailHolds()(inside.answerable(item)), undefined);
  assert.deepEqual(unprovenLogs(), [JSON.stringify({ event: "gmail_thread_unproven", read: "detail", checks: [check] })]);

  messages = [...conversation(), { ...conversation()[0], messageId: "draft", labelIds: ["DRAFT"], messageText: "Unfinished" }];
  assert.match((await press("draft")).error, /Finish it in Gmail/);
  assert.deepEqual(calls.map(({ tool }) => tool), ["GMAIL_FETCH_MESSAGE_BY_THREAD_ID"]);

  messages = [...conversation(), { ...conversation()[0], messageId: "answer", labelIds: ["SENT"], to: ask().from, messageTimestamp: new Date(Date.now()).toISOString() }];
  assert.match((await press("answered")).error, /Check the sent messages/);
  assert.deepEqual(calls.map(({ tool }) => tool), ["GMAIL_FETCH_MESSAGE_BY_THREAD_ID"]);

  messages = conversation();
  const before = unprovenLogs().length;
  assert.deepEqual((await press("send")).sent, [item]);
  assert.deepEqual(calls.map(({ tool }) => tool), ["GMAIL_FETCH_MESSAGE_BY_THREAD_ID", "GMAIL_REPLY_TO_THREAD"]);
  assert.deepEqual(unprovenLogs().slice(before), [JSON.stringify({ event: "gmail_thread_unproven", read: "send", checks: [check] })]);
});

test("a whole Gmail conversation logs nothing, and an empty one still sends", async (t) => {
  let messages: any[] = conversation();
  const { say, settle, sent, inside, mail: rows } = await digest(t, [{ app: "gmail", id: "ca_mail", mail: [ask()],
    tools: { GMAIL_FETCH_MESSAGE_BY_THREAD_ID: () => ({ messages }), GMAIL_REPLY_TO_THREAD: { labelIds: ["SENT"] } } }]);
  inside.mayApprove = () => true;
  const item = rows()[0].id;
  await say({ type: "feed.detail", id: "open", item });
  await settle();
  assert.deepEqual(unprovenLogs(), []);
  messages = [];
  await say({ type: "feed.send", id: "send", replies: [{ item, text: "Yes" }] });
  await settle();
  assert.deepEqual(sent.find((one) => one.id === "send").sent, [item]);
});

test("a Gmail read that fails, times out or lists nothing never authorizes a reply", async (t) => {
  let answer: () => unknown = () => ({});
  const account: FakeAccount = { app: "gmail", id: "ca_mail", mail: [ask()], tools: { GMAIL_FETCH_MESSAGE_BY_THREAD_ID: () => answer() } };
  const { say, settle, sent, inside, calls, mail: rows } = await digest(t, [account]);
  inside.mayApprove = () => true;
  const item = rows()[0].id;
  for (const [i, one] of [() => ({}), () => ({ messages: null }), () => { throw new Error("down"); }].entries()) {
    answer = one;
    calls.length = 0;
    await say({ type: "feed.send", id: "failed" + i, replies: [{ item, text: "Yes" }] });
    await settle();
    assert.match(sent.find((one) => one.id === "failed" + i).error, /Couldn't check for a draft/);
    assert.ok(!calls.some(({ tool }) => tool === "GMAIL_REPLY_TO_THREAD"));
  }
  answer = () => ({ messages: conversation() });
  account.delay = 60_000;
  calls.length = 0;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const slow = say({ type: "feed.send", id: "slow", replies: [{ item, text: "Yes" }] });
  while (!calls.length) await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(20_000);
  await slow;
  await settle();
  assert.match(sent.find((one) => one.id === "slow").error, /Couldn't check for a draft/);
  assert.deepEqual(calls.map(({ tool }) => tool), ["GMAIL_FETCH_MESSAGE_BY_THREAD_ID"]);
});

test("an uncertain Gmail send is never repeated while the conversation can't be proven whole, and only a sent copy settles it", async (t) => {
  const asked = conversation()[0];
  let data: unknown = { messages: [asked] };
  const { say, settle, sent, inside, calls, mail: rows } = await digest(t, [{ app: "gmail", id: "ca_mail", mail: [ask()],
    tools: { GMAIL_FETCH_MESSAGE_BY_THREAD_ID: () => data, GMAIL_REPLY_TO_THREAD: { labelIds: ["DRAFT", "SENT"] } } }]);
  inside.mayApprove = () => true;
  const item = rows()[0].id;
  const press = async (id: string) => {
    calls.length = 0;
    await say({ type: "feed.send", id, replies: [{ item, text: "Yes" }] });
    await settle();
    return sent.find((one) => one.id === id);
  };
  assert.equal((await press("uncertain")).failed[0].maybe_sent, true);
  assert.deepEqual(calls.map(({ tool }) => tool), ["GMAIL_FETCH_MESSAGE_BY_THREAD_ID", "GMAIL_REPLY_TO_THREAD", "GMAIL_FETCH_MESSAGE_BY_THREAD_ID"]);
  const copy = { ...asked, messageId: "copy", labelIds: ["DRAFT", "SENT"], messageText: "Yes", to: ask().from, messageTimestamp: Date.now() + 1000 };
  const { labelIds, ...bare } = copy;
  for (const [i, result] of [{ messages: [asked, copy] }, { messages: [asked, bare] }, { messages: [asked, { ...bare, labelIds: [] }] },
    { messages: [asked, { ...copy, labelIds: ["SENT"], messageText: "", messageTimestamp: undefined }] }, { messages: [asked, { ...copy, labelIds: ["SENT"], messageText: "", to: undefined }] },
    {}, { messages: [] }, ...UNPROVEN.map(([, shape]) => shape([asked]))].entries()) {
    data = result;
    assert.equal((await press("again" + i)).failed[0].maybe_sent, true, JSON.stringify(result));
    assert.deepEqual(calls.map(({ tool }) => tool), ["GMAIL_FETCH_MESSAGE_BY_THREAD_ID"]);
    assert.ok(inside.feed.unsent(item));
  }
  data = { messages: [asked, copy, { ...copy, messageId: "sent", labelIds: ["SENT"] }], nextPageToken: "later" };
  assert.deepEqual((await press("proof")).sent, [item]);
  assert.deepEqual(calls.map(({ tool }) => tool), ["GMAIL_FETCH_MESSAGE_BY_THREAD_ID"]);
});

for (const [labels, answer] of [["missing", { id: "new", threadId: "ask" }], ["missing", null], ["missing", { labelIds: null }], ["empty", { labelIds: [] }], ["other", { labelIds: ["Private label"] }]] as const) test(`a Gmail reply that went without an error counts as sent when its answer is ${JSON.stringify(answer)}, even if no copy shows`, async (t) => {
  const { say, settle, sent, inside, calls, mail: rows } = await digest(t, [{ app: "gmail", id: "ca_mail", mail: [ask()],
    tools: { GMAIL_FETCH_MESSAGE_BY_THREAD_ID: () => ({ messages: conversation() }), GMAIL_REPLY_TO_THREAD: () => answer } }]);
  inside.mayApprove = () => true;
  const item = rows()[0].id;
  calls.length = 0;
  await say({ type: "feed.send", id: "send", replies: [{ item, text: "Yes" }] });
  await settle();
  const result = sent.find((one) => one.id === "send");
  assert.deepEqual([result.sent, result.failed, result.items.some((one: any) => one.id === item)], [[item], undefined, false]);
  assert.deepEqual(calls.map(({ tool }) => tool), ["GMAIL_FETCH_MESSAGE_BY_THREAD_ID", "GMAIL_REPLY_TO_THREAD"]);
  assert.equal(inside.feed.unsent(item), undefined);
  assert.deepEqual(replyLogs(), [JSON.stringify({ event: "gmail_reply_unlabelled", labels })]);
});

test("a Gmail reply whose own answer is only a draft is checked and never counted as sent, and one labelled sent logs nothing", async (t) => {
  let labelIds = ["DRAFT"];
  const { say, settle, sent, inside, calls, mail: rows } = await digest(t, [{ app: "gmail", id: "ca_mail", mail: [ask(), { ...ask(), id: "two", thread: "two" }],
    tools: { GMAIL_FETCH_MESSAGE_BY_THREAD_ID: () => ({ messages: conversation() }), GMAIL_REPLY_TO_THREAD: () => ({ labelIds }) } }]);
  inside.mayApprove = () => true;
  const [first, second] = rows().map((row) => row.id);
  const press = async (id: string, item: string) => { calls.length = 0; await say({ type: "feed.send", id, replies: [{ item, text: "Yes" }] }); await settle(); return sent.find((one) => one.id === id); };
  const draft = await press("draft", first);
  assert.deepEqual([draft.sent, draft.failed[0].maybe_sent, draft.items.some((one: any) => one.id === first)], [[], true, true]);
  assert.deepEqual(calls.map(({ tool }) => tool), ["GMAIL_FETCH_MESSAGE_BY_THREAD_ID", "GMAIL_REPLY_TO_THREAD", "GMAIL_FETCH_MESSAGE_BY_THREAD_ID"]);
  assert.ok(inside.feed.unsent(first));
  assert.deepEqual(replyLogs(), [JSON.stringify({ event: "gmail_reply_unlabelled", labels: "draft" })]);
  labelIds = ["SENT"];
  assert.deepEqual((await press("sent", second)).sent, [second]);
  assert.equal(replyLogs().length, 1);
});

test("an answer to someone else in the conversation doesn't block a reply, and one to the same person does", async (t) => {
  const omar = { ...mail("omar", "Omar <omar@studio.test>", "Re: Contract question", "Can you send the contract?", HOUR), thread: "ask" };
  const box = [ask(), omar];
  const { say, settle, sent, inside, calls, feeds } = await digest(t, [{ app: "gmail", id: "ca_mail", mail: box, tools: { GMAIL_REPLY_TO_THREAD: (args: any) => {
    box.push({ ...mail("sent" + box.length, "me@example.test", "Re: Contract question", args.message_body, 0, ["SENT"]), thread: args.thread_id, to: args.recipient_email });
    return { threadId: args.thread_id, labelIds: ["SENT"] };
  } } }]);
  inside.mayApprove = () => true;
  const card = (name: string) => feeds()[0].items.find((one: any) => one.from?.name === name).id;
  const [first, second] = [card("Priya Shah"), card("Omar")];
  const reply = async (id: string, item: string, text: string) => { await say({ type: "feed.send", id, replies: [{ item, text }] }); await settle(); return sent.find((one) => one.id === id); };
  assert.deepEqual((await reply("omar", second, "Attached.")).sent, [second]);
  const answered = { ...mail("answered", "me@example.test", "Re: Contract question", "Friday works.", 0, ["SENT"]), thread: "ask", to: "priya@studio.test" };
  box.push(answered);
  assert.match((await reply("answered", first, "Monday works.")).error, /Check the sent messages/);
  box.splice(box.indexOf(answered), 1);
  assert.deepEqual((await reply("priya", first, "Friday works.")).sent, [first]);
  assert.deepEqual(calls.filter(({ tool }) => tool === "GMAIL_REPLY_TO_THREAD").map(({ arguments: args }) => args.recipient_email), ["omar@studio.test", "priya@studio.test"]);
});

test("an answer that reached the person by Cc, Bcc or their Reply-To address blocks another", async () => {
  const item: any = { id: "gmail:key:ask", app: "gmail", at: 1000, from: { name: "Priya", handle: "priya@studio.test" }, gmailAccount: "ca_mail", ref: { message: "ask", thread: "ask" } };
  const asked = { messageId: "ask", threadId: "ask", labelIds: ["INBOX"], payload: { headers: [{ name: "Reply-To", value: "Priya <desk@studio.test>" }] } };
  const check = (answer: object) => checkGmailReply(async () => ({ messages: [asked, { messageId: "answer", threadId: "ask", labelIds: ["SENT"], messageTimestamp: new Date(2000).toISOString(), ...answer }] }), item);
  const to = "Omar <omar@studio.test>";
  for (const answer of [
    { to, payload: { headers: [{ name: "Cc", value: "Priya <Priya@studio.test>" }] } },
    { to, bcc: ["priya@studio.test"] },
    { to: "desk@studio.test" },
    { to: "priya@studio.test", messageTimestamp: undefined, internalDate: "1700000000000" },
    { messageTimestamp: undefined, payload: { headers: [{ name: "To", value: "priya@studio.test" }, { name: "Date", value: "Tue, 14 Nov 2023 22:13:20 +0000" }] } },
  ]) assert.match((await check(answer)).refusal ?? "", /Check the sent messages/, JSON.stringify(answer));
  for (const answer of [{ to }, {}, { to: "priya@studio.test", messageTimestamp: undefined }]) assert.equal((await check(answer)).refusal, undefined, JSON.stringify(answer));
});

for (const [name, labelIds] of [["a message", ["INBOX"]], ["a conversation", undefined]] as const) test(name + " Gmail gives without labels stays in the conversation and never blocks a reply", async (t) => {
  const row = (id: string, at: number, labelIds?: readonly string[]) => ({ messageId: id, threadId: "ask", sender: "Priya <priya@studio.test>", messageText: id, messageTimestamp: new Date(at).toISOString(), ...(labelIds ? { labelIds } : {}) });
  const asked = ask();
  const messages = [row("old", asked.at - DAY), row("ask", asked.at, labelIds), row("new", asked.at + HOUR)];
  const { say, settle, sent, inside, calls, mail: rows } = await digest(t, [{ app: "gmail", id: "ca_mail", mail: [asked],
    tools: { GMAIL_FETCH_MESSAGE_BY_THREAD_ID: () => ({ messages }), GMAIL_REPLY_TO_THREAD: { labelIds: ["SENT"] } } }]);
  inside.mayApprove = () => true;
  const item = rows()[0].id;
  await say({ type: "feed.detail", id: "open", item });
  await settle();
  const detail = sent.find((one) => one.id === "open").item;
  assert.deepEqual([detail.thread.map((one: any) => one.text), detail.reply_expected === false], [["old", "ask", "new"], false]);
  await say({ type: "feed.send", id: "send", replies: [{ item, text: "Yes" }] });
  await settle();
  assert.deepEqual(sent.find((one) => one.id === "send").sent, [item]);
  assert.equal(calls.filter(({ tool }) => tool === "GMAIL_REPLY_TO_THREAD").length, 1);
});

test("a card held for a Gmail draft drafts nothing, never says a reply may have gone, and is free once the draft is", async (t) => {
  let asked = 0;
  const KEYS = { fetch: async () => { asked++; return new Response("{}", { status: 500 }); } };
  const box = [ask(), { ...mail("draft", "me@example.test", "Re: Contract question", "Monday.", HOUR, ["DRAFT"]), thread: "ask" }];
  const { say, settle, sent, inside, calls, mail: rows } = await digest(t, [{ app: "gmail", id: "ca_mail", mail: box }], { KEYS, KEYS_URL: "https://keys.test", KEYS_TOKEN: "fixture" });
  inside.mayApprove = () => true;
  const item = rows()[0].id;
  const open = async (id: string) => { await say({ type: "feed.detail", id, item }); await settle(); return sent.find((one) => one.id === id).item; };
  assert.match((await open("held")).why, /Finish it in Gmail/);
  asked = 0;
  await say({ type: "feed.draft", id: "suggest", items: [item], explicit: true });
  await settle();
  assert.equal(asked, 0);
  inside.feed.hide(item);
  await say({ type: "feed.send", id: "hidden", replies: [{ item, text: "Friday works." }] });
  await settle();
  const refused = sent.find((one) => one.id === "hidden");
  assert.deepEqual([refused.type, refused.error, refused.failed], ["error", "You have a draft in this conversation. Finish it in Gmail.", undefined]);
  await open("held again");
  box.pop();
  calls.length = 0;
  const free = await open("free");
  assert.deepEqual([free.why === refused.error, free.reply_expected === false, calls.length], [false, false, 2]);
  await open("kept");
  assert.equal(calls.length, 2);
});

test("a mailbox that changes while Gmail is checked for a draft gets no reply", async (t) => {
  let change = () => {};
  const { say, settle, sent, inside, calls, mail: rows } = await digest(t, [{ app: "gmail", id: "ca_mail", mail: [ask()], tools: { GMAIL_FETCH_MESSAGE_BY_THREAD_ID: () => {
    change();
    return { messages: [{ messageId: "ask", threadId: "ask", labelIds: ["INBOX"] }] };
  } } }]);
  inside.mayApprove = () => true;
  const item = rows()[0].id;
  change = () => inside.feed.retireGmail(item.split(":")[1]);
  await say({ type: "feed.send", id: "send", replies: [{ item, text: "Yes" }] });
  await settle();
  assert.match(sent.find((one) => one.id === "send").error, /refresh the feed/);
  assert.ok(!calls.some(({ tool }) => tool === "GMAIL_REPLY_TO_THREAD"));
});

test("Gmail drafts make no cards, no known people, no waiting and no answered mail", async (t) => {
  const { feeds, mail: rows } = await digest(t, [{ app: "gmail", id: "ca_mail", mail: [
    ask(),
    { ...mail("reply", "me@example.test", "Re: Contract question", "Friday works.", HOUR, ["DRAFT", "SENT"]), thread: "ask" },
    mail("unsent", "Lee <lee@studio.test>", "Lunch", "Can you come?", HOUR, ["INBOX", "UNREAD", "DRAFT"]),
    { ...mail("owed", "me@example.test", "Budget", "Can you send the budget?", 3 * DAY, ["DRAFT", "SENT"]), to: "Kim <kim@studio.test>" },
    mail("promo", "Kim <kim@studio.test>", "Spring offer", "Shop now", HOUR, ["INBOX", "UNREAD", "CATEGORY_PROMOTIONS"]),
  ] }]);
  assert.deepEqual(feeds().at(-1).items.map((one: any) => [one.kind, one.title]), [["reply", "Contract question"]]);
  assert.deepEqual(rows().map((row) => [row.title, row.answered]), [["Spring offer", undefined], ["Contract question", undefined]]);
});

test("any listed email a person wrote can be answered, once, and a newsletter can't", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const box = [{ ...ask(), labels: ["INBOX"], at: Date.now() - 6 * DAY }, newsletter(1, HOUR)];
  const accounts: FakeAccount[] = [{ app: "gmail", id: "ca_mail", mail: box, tools: { GMAIL_REPLY_TO_THREAD: (args: any) => {
    box.push({ ...mail("sent", "me@example.test", "Re: Contract question", args.message_body, 0, ["SENT"]), thread: args.thread_id });
    return { id: "sent", threadId: args.thread_id, labelIds: ["SENT"] };
  } } }];
  const { say, settle, sent, inside, calls, mail: rows } = await digest(t, accounts);
  inside.mayApprove = () => true;
  const [news, asked] = rows();
  assert.deepEqual([asked.can_reply, news.can_reply], [true, undefined]);
  const reply = async (id: string, item: string) => { await say({ type: "feed.send", id, replies: [{ item, text: "Friday works." }] }); await settle(); return sent.find((one) => one.id === id); };
  assert.match((await reply("news", news.id)).error, /can't be answered here/);
  assert.deepEqual((await reply("reply", asked.id)).sent, [asked.id]);
  assert.deepEqual((await reply("again", asked.id)).sent, [asked.id], "the same words again find the reply already there");
  assert.deepEqual(calls.filter(({ tool }) => tool === "GMAIL_REPLY_TO_THREAD").map(({ arguments: args }) => [args.recipient_email, args.message_body]), [["priya@studio.test", "Friday works."]]);
});

test("the preview line is the message's own first words", () => {
  assert.equal(gist("Hi Alex,\n\nCan you send the deck? https://x.test/a?b=1\n\nOn Mon, Lee wrote:\n> old"), "Can you send the deck?");
  assert.equal(gist("<html><head><style>p{color:red}</style></head><body><p>Your order&nbsp;shipped.</p></body></html>"), "Your order shipped.");
  assert.equal(gist("\u034f\u200c\u00ad\u034f View in browser | Sale ends soon"), "Sale ends soon");
  assert.ok(gist("word ".repeat(200)).length <= 161);
});

test("with thousands of emails, the model still sorts the newest ones he hasn't answered", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const sorted: string[] = [];
  const KEYS = { fetch: async (request: Request) => {
    const { input } = await request.json() as { input: string };
    const rows = JSON.parse(input.split("\n")[2]) as { n: number; subject: string }[];
    sorted.push(...rows.map(({ subject }) => subject));
    return Response.json({ id: "r1", object: "response", status: "completed", output: [{ type: "message", id: "o1", role: "assistant", status: "completed",
      content: [{ type: "output_text", text: JSON.stringify({ emails: rows.map(({ n }) => ({ n, intent: "request", actions: [], reply_expected: true, summary: "Needs an answer." })) }), annotations: [] }] }] });
  } };
  const accounts: FakeAccount[] = [{ app: "gmail", id: "ca_mail", mail: [ask(),
    mail("done", "Omar <omar@studio.test>", "Lunch on Friday?", "Are you free?", 3 * HOUR),
    { ...mail("reply", "me@example.test", "Re: Lunch on Friday?", "Yes.", HOUR, ["SENT"]), thread: "done", to: "omar@studio.test" },
    ...Array.from({ length: 2_500 }, (_, n) => mail("bulk" + n, "Store <news@store.test>", "Sale " + n, "Shop now", 4 * HOUR + n * 7 * 60_000, ["INBOX", "CATEGORY_PROMOTIONS"])),
  ] }];
  const { inside, stored } = await digest(t, accounts, { KEYS, KEYS_URL: "https://keys.test", KEYS_TOKEN: "fixture" });
  stored.set("timeZone", "UTC");
  await inside.suggest();
  assert.ok(sorted.includes("Contract question"));
  assert.ok(!sorted.includes("Lunch on Friday?"));
});
