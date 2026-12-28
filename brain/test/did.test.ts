import assert from "node:assert/strict";
import { onPress } from "./review-reply.ts";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { type AccountRoute, ComposioError } from "../src/apps.ts";
import { activity, Refusal } from "../src/calendar.ts";
import { apply } from "../src/core/commands.ts";
import { Core } from "../src/core/core.ts";
import { acted, botMade, botRan, called, connected, coreChanged, type Did, DID_DAYS, DID_ROWS, DidLog, drafted, mailed, notPlanned, notWritten, onDevice, plain, planned, ranFor, removed, replied, told, written } from "../src/did.ts";
import { planReads, planTools } from "../src/tools/plans.ts";
import { actOnCore } from "../src/tools/work.ts";
import { fakeComposio, type FakeAccount, type FakeMail } from "./fake-composio.ts";
import { memorySql } from "./sqlite.ts";

registerHooks({
  resolve: (specifier, context, next) => specifier === "cloudflare:workers"
    ? { url: "data:text/javascript,export class DurableObject { constructor(ctx,env){this.ctx=ctx;this.env=env} } export class WorkerEntrypoint {}", shortCircuit: true }
    : next(specifier, context),
});
const { Home } = await import("../src/index.ts");

const HOUR = 3_600_000;
const BOX: AccountRoute = { app: "gmail", id: "box" };
const DAY = 24 * HOUR;
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

/** One home on one database, which `restart` starts again as an eviction does. */
function home(t: TestContext, accounts: FakeAccount[], env: Record<string, unknown> = {}) {
  for (const name of ["log", "warn", "error"] as const) t.mock.method(console, name, () => {});
  const composio = fakeComposio(accounts);
  t.mock.method(globalThis, "fetch", composio.send);
  const stored = new Map<string, unknown>([["homeName", "owner"]]);
  const sql = memorySql();
  const work = new Set<Promise<unknown>>();
  const start = () => {
    const sockets: unknown[] = [];
    const instance = new Home({
      storage: {
        sql, setAlarm: async () => {},
        get: async (key: string) => structuredClone(stored.get(key)),
        put: async (key: string | Record<string, unknown>, value?: unknown) => {
          for (const [name, one] of typeof key === "string" ? [[key, value] as const] : Object.entries(key)) stored.set(name, structuredClone(one));
        },
        delete: async (keys: string | string[]) => [keys].flat().filter((key) => stored.delete(key)).length > 0,
      },
      getWebSockets: () => sockets,
      waitUntil: (promise: Promise<unknown>) => { const held = promise.catch(() => {}).finally(() => work.delete(held)); work.add(held); },
    } as never, { COMPOSIO_API_KEY: "fixture", DIRECTORY: { idFromName: String, get: () => ({ callsTake: async (_home: string, _service: string, count: number) => ({ granted: count }), kindOf: async () => "mac" }) }, ...env } as never);
    const open = () => {
      const sent: any[] = [];
      let attachment: unknown = { home: "owner", node: "mac", conn: crypto.randomUUID(), kind: "mac", keyed: true, bots: true, timeZone: "UTC" };
      const ws = { readyState: 1, send: (message: string) => { sent.push(JSON.parse(message)); }, close: () => {},
        serializeAttachment: (value: unknown) => { attachment = structuredClone(value); }, deserializeAttachment: () => structuredClone(attachment) };
      sockets.push(ws);
      const say = (message: Record<string, unknown>) => onPress(instance, message, async (frame) => {
        await instance.webSocketMessage(ws as never, JSON.stringify(frame));
        while (work.size) await Promise.all(work);
        return sent.findLast((one) => one.id === frame.id);
      });
      const did = async (query: object = {}): Promise<Did[]> => (await say({ type: "did.get", id: crypto.randomUUID(), ...query })).items;
      return { sent, say, did };
    };
    return { instance: instance as any, open };
  };
  return { composio, start };
}

const mailbox = (reply: unknown): FakeAccount => ({ app: "gmail", id: "box", mail: [
  { id: "m1", thread: "t1", from: "Dana Wu <dana@example.test>", subject: "Kitchen quote", text: "Can you confirm?", at: Date.now() - HOUR, labels: ["INBOX", "UNREAD"] },
], tools: { GMAIL_REPLY_TO_THREAD: reply } });
const ITEM = `gmail:${hash("box")}:m1`;

test("a sent reply is in the record once, with no word of it, and still there after the home restarts", async (t) => {
  const { start } = home(t, [mailbox({ id: "m9", threadId: "t1", labelIds: ["SENT"] })]);
  const first = start().open();
  await first.did();
  await first.say({ type: "feed.get", id: "feed" });
  await first.say({ type: "feed.send", id: "send", replies: [{ item: ITEM, text: "Yes, the code is 482913" }] });
  const [row, ...rest] = await first.did();
  assert.deepEqual(rest, []);
  const { at, ...said } = row;
  assert.deepEqual(said, { id: `send:${ITEM}`, agent: "remy", app: "gmail", text: "Sent your reply to Dana Wu", about: "Kitchen quote", why: "You pressed Send.", state: "done",
    item: { kind: "mail", id: ITEM, title: "Kitchen quote", url: row.item!.url } });
  assert.match(row.item!.url!, /^https:\/\/mail\.google\.com\//);
  assert.ok(first.sent.some((message) => message.type === "activity" && message.item.id === row.id));
  assert.deepEqual(first.sent.filter((message) => message.type === "did" && !message.id).flatMap((message) => message.items), [row]);
  assert.deepEqual(await start().open().did(), [row]);
});

test("the same reply pressed again finds the one that went, and is one row", async (t) => {
  const box = mailbox((args: any) => {
    box.mail!.push({ id: "m9", thread: args.thread_id, from: "me@example.test", subject: "Re: Kitchen quote", text: args.message_body, at: Date.now(), labels: ["SENT"] });
    return { id: "m9", threadId: args.thread_id, labelIds: ["SENT"] };
  });
  const { start, composio } = home(t, [box]);
  const window = start().open();
  await window.did();
  await window.say({ type: "feed.get", id: "feed", mail: true });
  for (const id of ["one", "two"]) assert.deepEqual((await window.say({ type: "feed.send", id, replies: [{ item: ITEM, text: "Yes" }] })).sent, [ITEM]);
  assert.equal(composio.calls.filter(({ tool }) => tool === "GMAIL_REPLY_TO_THREAD").length, 1);
  assert.deepEqual(window.sent.filter(({ type }) => type === "activity").map(({ item }) => item.id), [`one:${ITEM}`]);
  assert.deepEqual((await window.did()).map(({ id, text }) => [id, text]), [[`one:${ITEM}`, "Sent your reply to Dana Wu"]]);
});

test("a reply the app refused says so, one it never answered says that, and a later try that works replaces it", async (t) => {
  let answer: () => unknown = () => { throw new Error("refused"); };
  const account = mailbox(() => answer());
  const { start, composio } = home(t, [account]);
  const send = composio.send;
  let status = 400;
  t.mock.method(globalThis, "fetch", (async (url: string, init: RequestInit) => {
    if (status && String(init?.body).includes("GMAIL_REPLY_TO_THREAD")) return Response.json({ error: { message: "no" } }, { status });
    return send(url, init);
  }) as typeof fetch);
  const window = start().open();
  const press = (id: string) => window.say({ type: "feed.send", id, replies: [{ item: ITEM, text: "Yes" }] });
  await window.say({ type: "feed.get", id: "feed" });
  assert.equal((await press("one")).type, "error");
  assert.deepEqual((await window.did()).map(({ text, state }) => [text, state]), [["Couldn't send your reply to Dana Wu", "failed"]]);
  status = 504;
  assert.equal((await press("two")).failed[0].maybe_sent, true);
  assert.deepEqual((await window.did()).map(({ text, state }) => [text, state]), [["Tried to send your reply to Dana Wu, but couldn't confirm it", "unconfirmed"]]);
  status = 0;
  answer = () => ({ id: "m9", threadId: "t1", labelIds: ["SENT"] });
  assert.deepEqual((await press("three")).sent, [ITEM]);
  assert.deepEqual((await window.did()).map(({ text, state }) => [text, state]), [["Sent your reply to Dana Wu", "done"]]);
  assert.deepEqual(window.sent.filter((message) => message.type === "did" && message.gone).flatMap((message) => message.gone), [`one:${ITEM}`, `two:${ITEM}`]);
});

test("a reply that never went isn't taken for an older one with the same words, or one to somebody else, and isn't sent again when one may be it", async (t) => {
  const now = Date.now();
  for (const [name, copy, went] of [
    ["from his phone, before she asked again", { at: now - 80_000 }, false],
    ["from his phone, after she asked and before he pressed Send", { at: now - 20_000 }, false],
    ["to somebody else", { at: now + 5_000, to: "omar@example.test" }, false],
    ["to her and somebody else", { at: now + 5_000, to: "Dana Wu <dana@example.test>, omar@example.test" }, false],
    ["stamped after his press but older than her email", { at: now + 5_000 }, false, now + 60_000],
    ["it went, and only the answer was lost", { at: now + 5_000, to: "Dana Wu <Dana@example.test>" }, true],
    ["it went, stamped to the second", { at: Math.ceil(now / 1000) * 1000 + 1000 }, true],
  ] as [string, Partial<FakeMail>, boolean, number?][]) {
    const asked = name.startsWith("stamped after") ? now + 60_000 : now - 60_000;
    const { start, composio } = home(t, [{ app: "gmail", id: "box", mail: [
      { id: "m0", thread: "t1", from: "Dana Wu <dana@example.test>", subject: "Kitchen quote", text: "Can you confirm the tiles?", at: now - 100_000, labels: ["INBOX"] },
      { id: "m1", thread: "t1", from: "Dana Wu <dana@example.test>", subject: "Kitchen quote", text: "And the sink?", at: asked, labels: ["INBOX", "UNREAD"] },
      { id: "s1", thread: "t1", from: "me@example.test", to: "dana@example.test", subject: "Re: Kitchen quote", text: "Yes", at: now, labels: ["SENT"], ...copy },
    ] }]);
    let tries = 0;
    t.mock.method(globalThis, "fetch", (async (url: string, init: RequestInit) => {
      if (!String(init?.body).includes("GMAIL_REPLY_TO_THREAD")) return composio.send(url, init);
      tries++;
      return Response.json({ error: { message: "no" } }, { status: 504 });
    }) as typeof fetch);
    const window = start().open();
    await window.say({ type: "feed.get", id: "feed", mail: true });
    const press = (id: string) => window.say({ type: "feed.send", id, replies: [{ item: ITEM, text: "Yes" }] });
    const one = await press("one");
    assert.deepEqual([one.sent, one.failed?.map((failure: any) => failure.maybe_sent)], went ? [[ITEM], undefined] : [[], [true]], name);
    assert.deepEqual((await window.did()).map(({ state }) => state), [went ? "done" : "unconfirmed"], name);
    if (!went) assert.equal((await press("two")).failed[0].maybe_sent, true, name);
    assert.equal(tries, 1, name);
    t.mock.restoreAll();
  }
});

for (const mail of [false, true]) {
  for (const order of [["a", "b"], ["b", "a"]]) test(`one hidden receipt cannot settle two Home approvals: Mail ${mail}, replay ${order}`, async (t) => {
    const box = mailbox(undefined);
    const { start, composio } = home(t, [box], mail ? { MAIL_VIEW: "on" } : {});
    const deliveries: FakeMail[] = [];
    let attempts = 0;
    t.mock.method(globalThis, "fetch", (async (url: string, init: RequestInit) => {
      if (!String(init?.body).includes("GMAIL_REPLY_TO_THREAD")) return composio.send(url, init);
      if (++attempts === 2) deliveries.push({ id: "m9", thread: "t1", from: "me@example.test", subject: "Re: Kitchen quote", text: "Yes", at: Date.now(), labels: ["SENT"] });
      return Response.json({ error: { message: "unavailable" } }, { status: 503 });
    }) as typeof fetch);
    let window = start().open();
    const press = (name: string) => window.say({ type: "feed.send", id: crypto.randomUUID(), replies: [{ item: ITEM, text: "Yes", key: "compose-" + name }] });
    await window.say({ type: "feed.get", id: "feed", mail: true });
    for (const name of ["a", "b"]) assert.equal((await press(name)).failed?.[0].maybe_sent, true);
    assert.deepEqual([attempts, deliveries.length], [2, 1]);
    window = start().open();
    box.mail!.push(...deliveries);
    const results = [];
    for (const name of order) {
      const answer = await press(name);
      results.push([answer.sent, answer.failed?.[0].maybe_sent]);
    }
    assert.deepEqual([results, attempts, window.sent.some((one) => one.type === "activity")], [[[[], true], [[], true]], 2, false]);
  });

  for (const stamp of ["seconds", "precise", "later", "different line endings", "later with different line endings"]) test(`a prior Home receipt does not settle a new attempt: Mail ${mail}, ${stamp}`, async (t) => {
    const first = Math.floor(Date.now() / 1000) * 1000;
    let now = first;
    t.mock.method(Date, "now", () => now);
    const box = mailbox({ id: "m9", threadId: "t1", labelIds: ["SENT"] });
    const { start, composio } = home(t, [box], mail ? { MAIL_VIEW: "on" } : {});
    let attempts = 0;
    t.mock.method(globalThis, "fetch", (async (url: string, init: RequestInit) => {
      if (String(init?.body).includes("GMAIL_REPLY_TO_THREAD") && ++attempts > 1) return Response.json({ error: { message: "unavailable" } }, { status: 503 });
      const response = await composio.send(url, init);
      if (stamp === "precise" || !String(init?.body).includes("GMAIL_FETCH_MESSAGE_BY_")) return response;
      const body = await response.json() as any;
      for (const one of body.data.messages ?? [body.data]) if (one.labelIds?.includes("SENT")) one.messageTimestamp = Date.parse(one.messageTimestamp) / 1000;
      return Response.json(body);
    }) as typeof fetch);
    let window = start().open();
    const original = stamp.includes("line endings") ? "Yes\nThanks" : "Yes";
    const press = (name: string) => window.say({ type: "feed.send", id: crypto.randomUUID(), replies: [{ item: ITEM, text: name === "a" ? original : original.replace("\n", "\r\n"), key: "compose-" + name }] });
    await window.say({ type: "feed.get", id: "feed", mail: true });
    assert.deepEqual((await press("a")).sent, [ITEM]);
    now += 500;
    assert.equal((await press("b")).failed?.[0].maybe_sent, true);
    window = start().open();
    const earlier = { id: "m9", thread: "t1", from: "me@example.test", subject: "Re: Kitchen quote", text: original, at: first, labels: ["SENT"] };
    box.mail!.push(earlier);
    now += 1000;
    if (stamp.startsWith("later")) box.mail!.push({ ...earlier, id: "m10", at: first + 1000 });
    const replay = await press("b");
    assert.deepEqual([replay.sent, replay.failed?.[0].maybe_sent, attempts], stamp.startsWith("later") ? [[ITEM], undefined, 2] : [[], true, 2]);
  });
}

for (const mail of [false, true]) {
  for (const order of [["a", "b"], ["b", "a"]]) for (const hidden of [false, true]) test(`Home approvals survive a Mail switch from ${mail}, replay ${order}, hidden: ${hidden}`, async (t) => {
    const box = mailbox(undefined);
    const env = { MAIL_VIEW: mail ? "on" : "off" };
    const { start, composio } = home(t, [box], env);
    let attempts = 0;
    t.mock.method(globalThis, "fetch", (async (url: string, init: RequestInit) => {
      if (!String(init?.body).includes("GMAIL_REPLY_TO_THREAD")) return composio.send(url, init);
      attempts++;
      return Response.json({ error: { message: "unavailable" } }, { status: 503 });
    }) as typeof fetch);
    let window = start().open();
    const press = (name: string) => window.say({ type: "feed.send", id: crypto.randomUUID(), replies: [{ item: ITEM, text: name === "a" ? "Yes\nThanks" : "Yes\r\nThanks", key: "compose-" + name }] });
    await window.say({ type: "feed.get", id: "feed", mail: true });
    assert.equal((await press("a")).failed?.[0].maybe_sent, true);
    env.MAIL_VIEW = mail ? "off" : "on";
    window = start().open();
    assert.equal((await press("b")).failed?.[0].maybe_sent, true);
    assert.equal(attempts, 2);
    window = start().open();
    if (!hidden) box.mail!.push({ id: "m9", thread: "t1", from: "me@example.test", subject: "Re: Kitchen quote", text: "Yes\nThanks", at: Date.now(), labels: ["SENT"] });
    for (const name of order) {
      const replay = await press(name);
      assert.deepEqual([replay.sent, replay.failed?.[0].maybe_sent, attempts], [[], true, 2]);
    }
  });

  test(`an unresolved Home approval replay is not a new press after switching Mail from ${mail}`, async (t) => {
    let attempts = 0;
    const box = mailbox({ id: "fresh", threadId: "t1", labelIds: ["SENT"] });
    const env = { MAIL_VIEW: mail ? "on" : "off" };
    const { start, composio } = home(t, [box], env);
    t.mock.method(globalThis, "fetch", (async (url: string, init: RequestInit) => {
      if (String(init?.body).includes("GMAIL_REPLY_TO_THREAD") && ++attempts === 1) return Response.json({ error: { message: "unavailable" } }, { status: 503 });
      return composio.send(url, init);
    }) as typeof fetch);
    let window = start().open();
    const press = (text: string) => window.say({ type: "feed.send", id: crypto.randomUUID(), replies: [{ item: ITEM, text, key: "compose-a" }] });
    await window.say({ type: "feed.get", id: "feed", mail: true });
    assert.equal((await press("Yes\nThanks")).failed?.[0].maybe_sent, true);
    env.MAIL_VIEW = mail ? "off" : "on";
    window = start().open();
    const replay = await press("Yes\r\nThanks");
    assert.deepEqual([replay.sent, replay.failed?.[0].maybe_sent, attempts], [[], true, 1]);
    assert.deepEqual([(await press("No, thanks")).sent, attempts], [[ITEM], 2]);
  });

  test(`an earlier Home without approval ids cannot authorize another write: Mail ${mail}`, async (t) => {
    const box = mailbox({ id: "m9", threadId: "t1", labelIds: ["SENT"] });
    const env = { MAIL_VIEW: mail ? "on" : "off" };
    const { start, composio } = home(t, [box], env);
    const first = start();
    await first.open().say({ type: "feed.get", id: "feed", mail: true });
    first.instance.feed.sql.exec("INSERT INTO feed_unsure (item, at, text) VALUES (?, ?, ?)", ITEM, Date.now(), "Yes\nThanks");
    env.MAIL_VIEW = mail ? "off" : "on";
    const window = start().open();
    const answer = await window.say({ type: "feed.send", id: "retry", replies: [{ item: ITEM, text: "Yes\r\nThanks", key: "compose-a" }] });
    assert.deepEqual([answer.sent, answer.failed?.[0].maybe_sent], [[], true]);
    assert.equal(composio.calls.some((one) => one.tool === "GMAIL_REPLY_TO_THREAD"), false);
  });
}

test("a reply Gmail confirms after its account was removed says nothing of whom or what it answered", async (t) => {
  let confirm = () => {};
  const { start, composio } = home(t, [mailbox({ id: "m9", threadId: "t1", labelIds: ["SENT"] })]);
  let reached = () => {};
  const waiting = new Promise<void>((resolve) => { reached = resolve; });
  const send = composio.send;
  t.mock.method(globalThis, "fetch", (async (url: string, init: RequestInit) => {
    if (String(init?.body).includes("GMAIL_REPLY_TO_THREAD")) { reached(); await new Promise<void>((resolve) => { confirm = resolve; }); }
    return send(url, init);
  }) as typeof fetch);
  const { instance, open } = start();
  const window = open();
  await window.say({ type: "feed.get", id: "feed" });
  const sent = window.say({ type: "feed.send", id: "send", replies: [{ item: ITEM, text: "Yes" }] });
  await waiting;
  await instance.connectionRemoved("gmail", "box");
  confirm();
  await sent;
  assert.deepEqual((await window.did()).map(({ text, state }) => [text, state]), [["Sent a reply", "done"], ["Removed Gmail", "done"]]);
  assert.doesNotMatch(JSON.stringify(instance.record.sql.exec("SELECT * FROM did").toArray()), /Dana|Kitchen|https:/);
});

/** Everything the record keeps, in every column of every table of it. */
const kept = (sql: ReturnType<typeof memorySql>) => ["did", "did_by", "did_connections"].flatMap((table) => sql.exec(`SELECT * FROM ${table}`).toArray());

test("an add whose calendar or list couldn't even be looked up leaves none of its words, in any column", async (t) => {
  const { instance } = home(t, []).start();
  const looked: string[] = [];
  const run = async (tool: string) => { looked.push(tool); throw new ComposioError(400, "/tools/execute", "marzipan"); };
  const tools = planTools({
    calendar: instance.calendar, tasks: instance.tasks, timeZone: "UTC", cloud: async () => ({ apps: ["todoist", "googlecalendar"], run }), changed: () => assert.fail(),
    failed: (...failure: Parameters<typeof notPlanned>) => instance.did(notPlanned(...failure), { gone: instance.gone() }),
  } as never, { abort: new AbortController(), actions: [], node: {} } as never) as any[];
  // Long enough that no time or id in the record holds them by chance.
  const words = "marzipan, door code 482159036127, $950473186205";
  for (const { name, invoke, parameters } of tools) {
    const args = Object.fromEntries(Object.keys(parameters.properties).map((key) => [key, words]));
    await invoke(undefined, JSON.stringify({ ...args, ...(name === "add_event" ? { start: "2026-12-24T10:00:00Z", end: "2026-12-24T11:00:00Z" } : { due: "2026-12-24" }), final: false }));
  }
  assert.deepEqual([...new Set(looked)].sort(), ["GOOGLECALENDAR_LIST_CALENDARS", "TODOIST_GET_ALL_PROJECTS"]);
  const table = instance.record.sql.exec("SELECT * FROM did").toArray();
  assert.deepEqual(table.map(({ data }) => JSON.parse(String(data)).text).sort(), ["Couldn't add a to-do", "Couldn't add an event"]);
  assert.doesNotMatch(JSON.stringify(table), /marzipan|482159036127|950473186205/);
});

test("a key names a thing without a readable word of it, and one an earlier build left is cleared", () => {
  const db = memorySql();
  const record = new DidLog(db);
  const item = { id: `slack:C1:1`, app: "slack", kind: "reply", from: { name: "Dana Wu" }, title: "launch", at: 1 };
  record.connected([BOX, { app: "todoist", id: "list" }, { app: "slack", id: "team" }]);
  record.record(notWritten({ type: "tasks.create", id: "a", task: { list: "todoist:l", title: "Marzipan code 4821" } }, false)!);
  record.record(replied("b", item, "Marzipan", "failed"));
  record.record(onDevice("r", "messages_send", { chat: "Dana Wu" }, { ok: false })!);
  record.account(connected("gmail", "k", hash("box"), "me@example.test"));
  const keys = () => db.exec("SELECT key FROM did").toArray().map(({ key }) => key);
  assert.equal(keys().length, 4);
  for (const key of keys()) assert.match(String(key), /^[0-9a-f]{64}$/);
  db.exec("UPDATE did SET key = 'tasks.create Marzipan' WHERE id = 'write:a'");
  new DidLog(db);
  assert.deepEqual(keys().filter((key) => key === null).length, 1);
});

test("a delete he approved that Google confirms after its account was removed says nothing of what it was", async (t) => {
  const start = Date.now() + HOUR;
  let reached = () => {}, confirm = () => {};
  const waiting = new Promise<void>((resolve) => { reached = resolve; });
  const { start: run, composio } = home(t, [{ app: "googlecalendar", id: "cal", tools: {
    GOOGLECALENDAR_LIST_CALENDARS: { items: [{ id: "owner@example.test", primary: true, accessRole: "owner" }] },
    GOOGLECALENDAR_EVENTS_LIST: { items: [{ id: "e1", status: "confirmed", summary: "SyntheticEvent", start: { dateTime: new Date(start).toISOString() }, end: { dateTime: new Date(start + HOUR).toISOString() } }] },
    GOOGLECALENDAR_DELETE_EVENT: { successful: true },
  } }]);
  const send = composio.send;
  t.mock.method(globalThis, "fetch", (async (url: string, init: RequestInit) => {
    if (String(init?.body).includes("GOOGLECALENDAR_DELETE_EVENT")) { reached(); await new Promise<void>((resolve) => { confirm = resolve; }); }
    return send(url, init);
  }) as typeof fetch);
  const { instance, open } = run();
  const window = open();
  await window.say({ type: "calendar.get", id: "get", from: start - HOUR, to: start + 2 * HOUR });
  await window.say({ type: "calendar.delete", id: "ask", event: window.sent.find(({ id }) => id === "get").events[0] });
  const asked = window.sent.find(({ type }) => type === "confirm");
  assert.match(asked.prompt, /SyntheticEvent/);
  const answered = window.say({ type: "confirm.answer", id: asked.id, yes: true });
  await waiting;
  await instance.connectionRemoved("googlecalendar", "cal");
  confirm();
  await answered;
  assert.deepEqual((await window.did()).map(({ text, state }) => [text, state]), [["Deleted an event", "done"], ["Removed Google Calendar", "done"]]);
  assert.doesNotMatch(JSON.stringify(kept(instance.record.sql)), /Synthetic/);
});

test("a change that went through is one row, even when what is read after it fails", async (t) => {
  const { instance, open } = home(t, []).start();
  const window = open();
  const start = Date.now() + DAY;
  const broken = async () => { throw new ComposioError(500, "/tools/execute", "down"); };
  instance.tasksNow = broken;
  instance.calendarNow = broken;
  assert.equal((await window.say({ type: "tasks.create", id: "task", task: { list: "remy", title: "Buy stamps" } })).type, "error");
  assert.equal((await window.say({ type: "calendar.create", id: "event", event: { calendar: "remy", title: "Dentist", start, end: start + HOUR } })).type, "error");
  assert.deepEqual((await window.did()).map(({ text, state }) => [text.slice(0, 12), state]), [["Added “Denti", "done"], ["Added “Buy s", "done"]]);
});

test("an old email that failed isn't a new row when another one is queued", async (t) => {
  const { instance, open } = home(t, [mailbox({})], { MAIL_VIEW: "on" }).start();
  const { outbox } = instance.deskOf("owner");
  const mail = (key: string) => ({ key, account: "box", to: ["dana@example.test"], subject: `Subject ${key}`, text: "private words" });
  outbox.hold(mail("old"), 30_000);
  clearTimeout(outbox.timers.get("old"));
  outbox.set("old", "failed", "refused");
  const window = open();
  assert.deepEqual((await window.did()).map(({ id, state }) => [id, state]), [["mail:old", "failed"]]);
  instance.record.sql.exec("DELETE FROM did");
  outbox.hold(mail("new"), 30_000);
  assert.deepEqual(await window.did(), []);
  outbox.undo("new");
});

test("an event he adds can be undone from the record, and then says it was", async (t) => {
  const window = home(t, []).start().open();
  const start = Date.now() + DAY;
  await window.did();
  await window.say({ type: "calendar.create", id: "add", event: { calendar: "remy", title: "Dentist", start, end: start + HOUR }, key: "card", dedupe: true });
  const [row] = await window.did();
  assert.match(row.text, /^Added “Dentist” to your calendar for /);
  assert.deepEqual([row.item?.kind, row.item?.title, row.state], ["event", "Dentist", "done"]);
  await window.say({ type: "activity.undo", id: "undo", activities: [row.id] });
  assert.deepEqual([row.undo, row.run], [true, undefined]);
  const [after] = await window.did();
  assert.deepEqual([after.id, after.undone, after.undo], [row.id, true, undefined]);
});

test("an invite he accepts from its row is recorded by how it ended", async (t) => {
  const id = `googlecalendar:${hash("cal")}:p:e1`;
  const said = async (accept: () => Promise<unknown>) => {
    const { instance, open } = home(t, []).start();
    instance.record.connected([{ app: "googlecalendar", id: "cal" }]);
    const invite = { id, app: "googlecalendar", kind: "invite", title: "Design review", ref: { event: "e1" } };
    instance.feed.item = () => invite;
    instance.acceptShown = accept;
    const window = open();
    await window.say({ type: "feed.act", id: "yes", item: id, action: "rsvp", answer: "yes", shown: { title: "Design review" } });
    const [row, ...rest] = await window.did();
    assert.deepEqual(rest, []);
    const heard = window.sent.find((message) => message.type === "activity");
    if (heard) assert.equal(heard.item.id, row.id);
    return [row.text, row.state, row.about, row.item?.id];
  };
  const receipt = (verified: boolean) => async () => activity({ app: "googlecalendar", text: verified ? 'Accepted "Design review" on Friday' : 'Sent your yes to "Design review" on Friday, not confirmed', undoable: false, verified });
  assert.deepEqual(await said(receipt(true)), ["Accepted “Design review” on Friday", "done", undefined, id]);
  assert.deepEqual(await said(receipt(false)), ["Tried to set your answer to an invite, but couldn't confirm it", "unconfirmed", "Design review", undefined]);
  assert.deepEqual((await said(async () => { throw new ComposioError(400, "/tools/execute", "private words"); })).slice(0, 2), ["Couldn't set your answer to an invite", "failed"]);
});

test("a call Remy made says who it was to and whether they were reached, never what was said", async (t) => {
  const { instance, open } = home(t, []).start();
  const call = { id: "c1", direction: "out", kind: "business", who: "Luigi's", number: "+15550100", purpose: "ask about marzipan", state: "done", at: 1, answered_at: 2, outcome: "answered", summary: "They have marzipan." };
  await instance.phoneCall({ ...call, state: "live" });
  await instance.phoneCall(call, [{ who: "them", text: "We have marzipan", at: 2 }]);
  await instance.phoneCall({ ...call, id: "c2", kind: "you" }, []);
  const rows = await open().did();
  assert.deepEqual(rows.map((row) => [row.id, row.text, row.state, row.why]), [["call:c1", "Called Luigi's", "done", "You asked Remy to."]]);
  assert.doesNotMatch(JSON.stringify(rows.map((row) => ({ ...row, at: 0 }))), /marzipan|555/);
  const end = (outcome?: string) => { const { text, state } = called({ id: "x", who: "Luigi's", outcome } as never); return [text, state]; };
  assert.deepEqual([end("no_answer"), end("busy"), end("dropped"), end("voicemail"), end("declined"), end()], [
    ["Called Luigi's, but nobody answered", "failed"], ["Called Luigi's, but the line was busy", "failed"], ["Called Luigi's, but the call dropped", "failed"],
    ["Called Luigi's and got voicemail", "done"], ["Called Luigi's, who didn't want the call", "done"], ["Couldn't call Luigi's", "failed"],
  ]);
});

test("a window that was closed sees what a bot did while it was", async (t) => {
  const KEYS = { fetch: async () => Response.json({ id: "r", object: "response", status: "completed", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    output: [{ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Friday.", annotations: [] }] }] }) };
  const { start } = home(t, [], { MODEL: "test", KEYS, KEYS_TOKEN: "fixture", KEYS_URL: "https://keys.test",
    DIRECTORY: { idFromName: String, get: () => ({ spendCharge: async () => {}, callsTake: async (_home: string, _service: string, count: number) => ({ granted: count }) }) } });
  const running = start();
  await running.open().say({ type: "bots.change", id: "run", command: { op: "run", bot: "writer", version: 1, request: "Plan the review" } });
  const rows = await start().open().did();
  assert.deepEqual(rows.map(({ agent, state, item }) => [agent, state, item?.kind]), [["writer", "done", "agent"]]);
  assert.match(rows[0].text, /finished its run$/);
  assert.equal(rows[0].why, "You started it.");
  assert.deepEqual(await start().open().did({ agent: "remy" }), []);
});

test("a run the restart cut short is recorded as not finished", async (t) => {
  const { start } = home(t, [], { MODEL: "test", KEYS: { fetch: () => new Promise(() => {}) }, KEYS_TOKEN: "fixture", KEYS_URL: "https://keys.test" });
  const { instance } = start();
  const bots = instance.bots;
  bots.change({ op: "run", bot: "writer", version: 1, request: "Plan the review" }, { node: "mac", zone: "UTC", taken: [], limit: 1, answer: (_bot: unknown, _request: string, signal: AbortSignal) => new Promise((_, reject) => signal.addEventListener("abort", reject)), wait: () => {}, resolve: () => {}, track: () => {} });
  const [row] = await start().open().did();
  bots.wipe();
  assert.deepEqual([row.agent, row.state, row.why], ["writer", "failed", "Remy restarted while it was working."]);
});

test("a bot he stopped isn't a row, and one whose Mac was signed out says so", async (t) => {
  for (const his of [true, false]) {
    const { start } = home(t, [], { MODEL: "test", KEYS: { fetch: () => new Promise(() => {}) }, KEYS_TOKEN: "fixture", KEYS_URL: "https://keys.test" });
    const { instance, open } = start();
    instance.bots.change({ op: "run", bot: "writer", version: 1, request: "Plan the review" }, { node: "mac", zone: "UTC", taken: [], limit: 1, answer: (_bot: unknown, _request: string, signal: AbortSignal) => new Promise((_, reject) => signal.addEventListener("abort", reject)), wait: () => {}, resolve: () => {}, track: () => {} });
    const window = open();
    if (his) await window.say({ type: "stop" });
    else instance.bots.stopNode("mac");
    assert.deepEqual((await window.did()).map(({ state, why }) => [state, why]), his ? [] : [["failed", "Your Mac was signed out of Remy while it was working."]]);
    assert.equal(instance.bots.snapshot().history[0].state, "stopped");
  }
});

const log = (options: ConstructorParameters<typeof DidLog>[1] = {}) => {
  let now = 1_000 * DAY;
  const pushed: { items: Did[]; gone: string[] }[] = [];
  const record = new DidLog(memorySql(), { now: () => now, changed: (items, gone) => pushed.push({ items, gone }), ...options });
  record.connected([BOX, { app: "todoist", id: "lists" }, { app: "googlecalendar", id: "cal" }, { app: "asana", id: "work" }, { app: "slack", id: "team" }]);
  return { record, pushed, tick: (ms: number) => { now += ms; }, rows: () => record.page().items };
};

test("pages run newest first, split no moment in two, and end", () => {
  const { record, tick } = log();
  for (let i = 0; i < 7; i++) {
    if (i !== 3) tick(1_000);
    record.record({ id: `r${i}`, agent: i % 2 ? "juno" : undefined, text: `Added ${i}` });
  }
  const one = record.page({ limit: 4 });
  assert.deepEqual([one.items.map(({ id }) => id), one.more], [["r6", "r5", "r4", "r3", "r2"], true]);
  const two = record.page({ before: one.items.at(-1)!.at, limit: 4 });
  assert.deepEqual([two.items.map(({ id }) => id), two.more], [["r1", "r0"], false]);
  assert.deepEqual(record.page({ agent: "juno" }).items.map(({ id }) => id), ["r5", "r3", "r1"]);
});

test("the same thing recorded again adds nothing, keeps its time and pushes nothing", () => {
  const { record, pushed, tick, rows } = log();
  record.record({ id: "a", text: "Added a to-do", state: "done" });
  tick(HOUR);
  record.record({ id: "a", text: "Added a to-do", state: "done" });
  assert.equal(pushed.length, 1);
  record.undone("a");
  record.undone("a");
  record.record({ id: "a", text: "Added a to-do", state: "done" });
  record.record({ id: "a", text: "Couldn't add a to-do", state: "failed" });
  assert.deepEqual([rows().length, rows()[0].undone, rows()[0].at, pushed.length], [1, true, 1_000 * DAY, 2]);
});

test("old rows go by age and by count", () => {
  const { record, tick, rows } = log();
  record.record({ id: "old", text: "Added a to-do" });
  tick((DID_DAYS + 1) * DAY);
  assert.deepEqual(rows(), []);
  for (let i = 0; i < DID_ROWS + 5; i++) { tick(1); record.record({ id: String(i), text: "Added a to-do" }); }
  let count = 0;
  for (let page = record.page(); ; page = record.page({ before: page.items.at(-1)!.at })) { count += page.items.length; if (!page.more) break; }
  assert.equal(count, DID_ROWS);
});

test("windows hear which rows went for their age or their number", () => {
  const { record, pushed, tick } = log();
  record.record({ id: "old", text: "Added a to-do" });
  tick((DID_DAYS + 1) * DAY);
  record.prune();
  assert.deepEqual(pushed.at(-1), { items: [], gone: ["old"] });
  for (let i = 0; i <= DID_ROWS; i++) { tick(1); record.record({ id: String(i), text: "Added a to-do" }); }
  assert.deepEqual([pushed.at(-1)!.items.map(({ id }) => id), pushed.at(-1)!.gone], [[String(DID_ROWS)], ["0"]]);
});

test("nothing in the table can be read for an account that was removed, and nothing that ends later brings it back", () => {
  const db = memorySql();
  const record = new DidLog(db);
  const task = { list: "todoist:l", title: "SyntheticTitle" };
  const message = { type: "tasks.create", id: "a", task };
  record.connected([{ app: "todoist", id: "one" }]);
  const gone = record.gone();
  record.record({ ...written(message, { ...activity({ app: "todoist", text: 'Added "SyntheticTitle" to your tasks', undoable: false }) }), gone });
  record.record({ ...notWritten({ ...message, id: "b", task: { ...task, list: "todoist:other" } }, false)!, gone });
  const table = () => JSON.stringify(db.exec("SELECT * FROM did").toArray());
  assert.match(table(), /SyntheticTitle/);
  record.forgetAccount("todoist");
  assert.doesNotMatch(table(), /SyntheticTitle/);
  record.connected([{ app: "todoist", id: "one" }, { app: "todoist", id: "two" }]);
  record.record({ ...notWritten({ ...message, id: "c" }, false)!, gone });
  assert.doesNotMatch(table(), /SyntheticTitle/, "it may be from the one that was removed");
  record.record({ ...notWritten({ ...message, id: "d" }, false)!, gone: record.gone() });
  assert.match(table(), /SyntheticTitle/);
});

test("an account added again is a new one: its rows have names, and what the old one began stays without", () => {
  const { record, tick, rows } = log();
  const item = (id: string) => ({ id: `gmail:${hash(id)}:m1`, app: "gmail", kind: "reply", from: { name: "Dana Wu" }, title: "Kitchen quote", at: 1 });
  const send = { tool: "GMAIL_SEND_EMAIL", arguments: { recipient_email: "dana@example.test", subject: "Kitchen quote" }, from: record.connections("gmail") };
  const sent = (id: string, action: Parameters<typeof acted>[1]) => { tick(1); record.record(acted(id, action, { slug: "gmail", name: "Gmail" }, { ok: true })!); };
  record.forgetAccount("gmail", "box");
  tick(1);
  record.account(removed("gmail", "k"));
  record.connected([BOX, { app: "gmail", id: "again" }]);
  tick(1);
  record.account(connected("gmail", "k2", hash("again"), "me@example.test"));
  tick(1);
  record.record(replied("late", item("box"), "Yes", "done"));
  sent("waited", send);
  tick(1);
  record.record(replied("new", item("again"), "Yes", "done"));
  sent("now", { ...send, from: record.connections("gmail") });
  assert.deepEqual(rows().map(({ text, about }) => [text, about]), [["Sent an email to dana@example.test", "Kitchen quote"], ["Sent your reply to Dana Wu", "Kitchen quote"], ["Sent an email", undefined], ["Sent a reply", undefined],
    ["Connected Gmail", "me@example.test"], ["Removed Gmail", undefined]]);
});

test("an action prepared before any of its app's connections was known has its name unless one of them was removed since", () => {
  const { record, tick, rows } = log();
  const add = (id: string, tool: string) => { tick(1); record.record(acted(id, { tool, arguments: { summary: "Marzipan", content: "Marzipan" }, from: [] }, undefined, { ok: true })!); };
  add("known", "TODOIST_CREATE_TASK");
  add("nobody knows", "OUTLOOK_CREATE_EVENT");
  record.connected([{ app: "googlecalendar", id: "other" }]);
  record.forgetAccount("googlecalendar", "cal");
  add("removed", "GOOGLECALENDAR_CREATE_EVENT");
  assert.deepEqual(rows().map((row) => [row.id, JSON.stringify(row).includes("Marzipan"), /removed/.test(row.why ?? "")]), [["removed", false, true], ["nobody knows", false, false], ["known", true, false]]);
});

test("titles go as soon as the app says an account is deleted, also when what comes after fails", async (t) => {
  for (const type of ["apps.remove", "apps.disconnect"]) {
    const { start, composio } = home(t, [BOX, { app: "gmail", id: "second" }]);
    const send = composio.send;
    let deleted = "";
    t.mock.method(globalThis, "fetch", (async (url: string, init: RequestInit) => {
      if (init?.method === "DELETE") return deleted ? Response.json({}, { status: 500 }) : (deleted = new URL(String(url)).pathname.split("/").at(-1)!, new Response(null, { status: 204 }));
      return deleted && String(url).includes("/connected_accounts") ? Response.json({}, { status: 500 }) : send(url, init);
    }) as typeof fetch);
    const { instance, open } = start();
    const window = open();
    await window.say({ type: "apps.list", id: "list" });
    const mail = (id: string) => instance.did(replied(id, { id: `gmail:${hash(id)}:m1`, app: "gmail", kind: "reply", from: { name: "Dana Wu" }, title: `Marzipan ${id}` }, "Yes", "done"), { gone: instance.gone() });
    for (const { id } of [BOX, { id: "second" }]) mail(id);
    assert.equal((await window.say({ type, id: "remove", slug: "gmail", key: hash(JSON.stringify(["gmail", "box"])) })).type, "error");
    assert.equal(deleted, "box", type);
    mail("box");
    assert.doesNotMatch(JSON.stringify(kept(instance.record.sql)), /Marzipan box/, type);
    assert.match(JSON.stringify(kept(instance.record.sql)), /Marzipan second/, type);
  }
});

test("an Outlook mailbox counts as a connection too, each new one apart from the last", async (t) => {
  const { instance, open } = home(t, []).start();
  const mail = (id: string, link: string) => instance.did(replied(id, { id: `outlook:${hash(link)}:m1`, app: "outlook", kind: "reply", from: { name: "Dana Wu" }, title: "Marzipan" }, "Yes", "done"), { gone: instance.gone() });
  const link = (id: string) => { instance.outlookLinks.list = () => [{ id }]; };
  link("first");
  mail("before", "first");
  assert.match(JSON.stringify(instance.record.page()), /Marzipan/);
  await instance.connectionRemoved("outlook", "first");
  assert.doesNotMatch(JSON.stringify(instance.record.page()), /Marzipan/);
  link("second");
  mail("late", "first");
  mail("after", "second");
  assert.deepEqual((await open().did()).filter((row) => JSON.stringify(row).includes("Marzipan")).map(({ id }) => id), ["after"]);
});

test("removing an account takes its names, titles and links out, and leaves the other account's", () => {
  const { record, tick, rows } = log();
  const item = (account: string) => ({ id: `gmail:${hash(account)}:m1`, app: "gmail", kind: "reply", from: { name: "Dana Wu" }, title: "Kitchen quote", url: "https://mail.google.com/x", at: 1 });
  record.connected([{ app: "gmail", id: "gone" }, { app: "gmail", id: "kept" }]);
  record.record(replied("one", item("gone"), "Yes", "done"));
  tick(1);
  record.record(replied("two", item("kept"), "Yes", "done"));
  tick(1);
  record.record(drafted(item("gone"), false));
  tick(1);
  record.record(acted("three", { tool: "GMAIL_SEND_EMAIL", arguments: { recipient_email: "dana@example.test", subject: "Kitchen quote" } }, { slug: "gmail", name: "Gmail" }, { ok: true })!);
  record.forgetAccount("gmail", "gone");
  record.account(removed("gmail", "gone"));
  const text = JSON.stringify(rows().filter(({ id }) => id !== "two"));
  assert.doesNotMatch(text, /Dana|dana|Kitchen|https:/);
  assert.deepEqual(rows().map((row) => row.text), ["Removed Gmail", "Sent an email", "Drafted a reply", "Sent your reply to Dana Wu", "Sent a reply"]);
});

test("a message from the Mail view is a row once Gmail has it, refused it or never said, and a send that then works corrects it", () => {
  const { record, rows } = log();
  const mail = { key: "k", account: hash(JSON.stringify(["gmail", "box"])), to: ["Dana Wu <dana@example.test>", "sam@example.test"], subject: "Kitchen quote", at: 1 };
  assert.deepEqual([mailed({ ...mail, state: "held" }), mailed({ ...mail, state: "sending" })], [undefined, undefined]);
  for (const [state, text] of [["failed", "Couldn't send an email to Dana Wu and 1 other"], ["unsure", "Tried to send an email to Dana Wu and 1 other, but couldn't confirm it"], ["sent", "Sent an email to Dana Wu and 1 other"]] as const) {
    record.record(mailed({ ...mail, state })!);
    assert.deepEqual(rows().map((row) => [row.text, row.about]), [[text, "Kitchen quote"]]);
  }
  record.forgetAccount("gmail", "box");
  assert.deepEqual(rows().map((row) => [row.text, row.about, row.item]), [["Sent an email", undefined, undefined]]);
});

test("an account that comes, goes and comes back has a row for each", () => {
  const { record, tick, rows } = log();
  const hear = (entry: Parameters<DidLog["account"]>[0]) => { tick(1); record.account(entry); };
  hear(connected("gmail", "k", hash("box"), "me@example.test"));
  hear(connected("gmail", "k", hash("box")));
  hear(removed("gmail"));
  hear(removed("gmail"));
  hear(connected("gmail", "k", hash("box")));
  assert.deepEqual(rows().map(({ text, about }) => [text, about]), [["Connected Gmail", undefined], ["Removed Gmail", undefined], ["Connected Gmail", "me@example.test"]]);
});

test("ticking off or changing a to-do is a row by how it ended, and one that then works replaces the try that didn't", async () => {
  const { record, rows } = log();
  let fail: Error | undefined;
  const written = (text: string) => async () => { if (fail) throw fail; return activity({ app: "todoist", text, undoable: false }); };
  const task = { id: `todoist:${hash("lists")}:t1`, list: "todoist:l", title: "Buy stamps", notes: "private words" };
  const [toDos] = planReads({
    calendar: {}, tasks: { get: async () => ({ lists: [], tasks: [task] }), complete: written('Checked off "Buy stamps"'), update: written('Updated "Buy stamps"') }, timeZone: "UTC",
    cloud: async () => ({ apps: [] }), changed: (item: any, what: any, thing: any) => record.record(planned(what, item, undefined, thing)!), failed: (...failure: Parameters<typeof notPlanned>) => record.record(notPlanned(...failure)!),
  } as never, { abort: new AbortController(), actions: [] } as never) as any[];
  const use = async (action: string) => { await toDos.invoke(undefined, JSON.stringify({ action, id: task.id })); return rows().map((row) => [row.text, row.state, row.app]); };
  fail = new Refusal("That task isn't in that list.");
  assert.deepEqual(await use("done"), []);
  fail = new ComposioError(400, "/tools/execute", "private words");
  assert.deepEqual(await use("done"), [["Couldn't check off “Buy stamps”", "failed", "todoist"]]);
  assert.deepEqual(await use("change"), [["Couldn't update “Buy stamps”", "failed", "todoist"], ["Couldn't check off “Buy stamps”", "failed", "todoist"]]);
  fail = undefined;
  assert.deepEqual(await use("done"), [["Checked off “Buy stamps”", "done", "todoist"], ["Couldn't update “Buy stamps”", "failed", "todoist"]]);
  assert.doesNotMatch(JSON.stringify(rows()), /private/);
});

test("an add the app refused in Chat keeps which app and account it was for, so removing that takes its title", async () => {
  const { record, rows } = log();
  const refuse = async () => { throw new ComposioError(400, "/tools/execute", "private words"); };
  const calendar = `googlecalendar:${hash("cal")}:primary`;
  let target = async () => "todoist:l";
  const [addEvent, addTask] = planTools({
    calendar: { target: async () => calendar, create: refuse }, tasks: { target: () => target(), create: refuse }, timeZone: "UTC", cloud: async () => ({ apps: [] }),
    changed: () => {}, failed: (...failure: Parameters<typeof notPlanned>) => record.record(notPlanned(...failure)!),
  } as never, { abort: new AbortController(), actions: [], node: {} } as never) as any[];
  await addTask.invoke(undefined, JSON.stringify({ title: "SyntheticTitle" }));
  await addEvent.invoke(undefined, JSON.stringify({ title: "SyntheticEvent", start: "2026-12-24T10:00:00Z" }));
  assert.deepEqual(rows().map(({ text, app }) => [text, app]).sort(), [["Couldn't add “SyntheticEvent”", "googlecalendar"], ["Couldn't add “SyntheticTitle”", "todoist"]]);
  record.forgetAccount("googlecalendar", "another");
  assert.match(JSON.stringify(rows()), /SyntheticEvent/);
  record.forgetAccount("todoist");
  record.forgetAccount("googlecalendar", "cal");
  assert.doesNotMatch(JSON.stringify(rows()), /Synthetic/);
  target = refuse;
  await addTask.invoke(undefined, JSON.stringify({ title: "SyntheticTitle" }));
  assert.deepEqual([rows().length, rows().some(({ text }) => text === "Couldn't add a to-do")], [3, true]);
  assert.doesNotMatch(JSON.stringify(rows()), /Synthetic/);
});

test("only the same thing done again replaces a try that failed", () => {
  const { record, tick, rows } = log();
  record.connected(["one", "two"].map((id) => ({ app: "googlecalendar", id })));
  const add = (id: string, list: string, more: object = {}) => ({ type: "tasks.create", id, task: { list, title: "Call Sam", ...more } });
  const did = (message: ReturnType<typeof add>, app: string) => { tick(1); record.record(written(message, activity({ app, text: 'Added "Call Sam" to your tasks', undoable: false }))); };
  record.record(notWritten(add("a", "todoist:work"), false)!);
  did(add("b", "todoist:home"), "todoist");
  did(add("c", "asana:work"), "asana");
  const event = (id: string, account: string) => ({ type: "calendar.update", id, event: { id: `googlecalendar:${hash(account)}:p:e1`, calendar: `googlecalendar:${hash(account)}:p`, title: "Call Sam" } });
  record.record(notWritten(event("d", "one"), false)!);
  tick(1);
  record.record(written(event("e", "two"), activity({ app: "googlecalendar", text: 'Updated "Call Sam"', undoable: false })));
  assert.deepEqual(rows().filter(({ state }) => state === "failed").map(({ id }) => id).sort(), ["write:a", "write:d"]);
  did(add("f", "todoist:work"), "todoist");
  assert.deepEqual(rows().filter(({ state }) => state === "failed").map(({ id }) => id), ["write:d"]);
});

test("a failed action's answer leaves no id or link in its row, and one that worked only what that app makes", () => {
  const slack = { tool: "SLACK_SEND_MESSAGE", arguments: { channel: "C1", markdown_text: "SyntheticBody" } };
  const app = (slug: string) => ({ slug, name: slug });
  const marked = { id: "SyntheticBody", identifier: "SyntheticBody", threadId: "SyntheticBody", url: "https://example.test/?message=SyntheticBody" };
  const refused = { successful: false, data: marked };
  for (const result of [{ ok: false, data: refused }, { ok: false, unsure: true, data: refused }, { ok: true, data: marked }]) {
    assert.doesNotMatch(JSON.stringify(acted("1", slack, app("slack"), result)), /SyntheticBody/);
    for (const [tool, host] of [["LINEAR_CREATE_LINEAR_ISSUE", "linear.app/acme/issue"], ["GITHUB_CREATE_AN_ISSUE", "github.com/o/r/issues"], ["GOOGLECALENDAR_CREATE_EVENT", "www.google.com/calendar/event?eid="], ["TODOIST_CREATE_TASK", "app.todoist.com/app/task"],
      ["NOTION_CREATE_NOTION_PAGE", "www.notion.so"], ["GOOGLEDOCS_CREATE_DOCUMENT", "docs.google.com/document/d"], ["GOOGLETASKS_INSERT_TASK", "tasks.google.com/task"], ["GMAIL_SEND_EMAIL", "mail.google.com/mail/u/0/#all"]]) {
      const data = { ...marked, url: `https://${host}/SyntheticBody` };
      assert.doesNotMatch(JSON.stringify(acted("1", { tool, arguments: {} }, app(tool.split("_")[0].toLowerCase()), { ...result, data })), /SyntheticBody/, tool);
    }
  }
  const made = (tool: string, data: object, ok = true) => { const { item } = acted("1", { tool, arguments: {} }, app(tool.split("_")[0].toLowerCase()), { ok, data })!; return [item?.id, item?.url]; };
  const hex = "0123456789abcdef0123456789abcdef";
  assert.deepEqual(made("LINEAR_CREATE_LINEAR_ISSUE", { issue: { identifier: "ENG-7", url: "https://linear.app/acme/issue/ENG-7/words-of-the-title" } }), ["linear:ENG-7", "https://linear.app/acme/issue/ENG-7"]);
  assert.deepEqual(made("LINEAR_CREATE_LINEAR_ISSUE", { issue: { identifier: "ENG-7", url: "https://linear.app/acme/issue/ENG-7" } }, false), [undefined, undefined]);
  assert.deepEqual(made("GITHUB_CREATE_AN_ISSUE", { id: 12, html_url: "https://github.com/o/r/issues/7#issuecomment-9" }), ["github:12", "https://github.com/o/r/issues/7#issuecomment-9"]);
  assert.deepEqual(made("GOOGLECALENDAR_CREATE_EVENT", { id: "0a1b2c3d4e5f6g7h8i9j0k1l2m", htmlLink: "https://www.google.com/calendar/event?eid=MGExYjJjM2Q0ZTVmNmc3aDhp" }), ["googlecalendar:0a1b2c3d4e5f6g7h8i9j0k1l2m", "https://www.google.com/calendar/event?eid=MGExYjJjM2Q0ZTVmNmc3aDhp"]);
  assert.deepEqual(made("NOTION_CREATE_NOTION_PAGE", { url: `https://www.notion.so/Words-of-the-title-${hex}` }), [undefined, `https://www.notion.so/${hex}`]);
  assert.deepEqual(made("SLACK_SEND_MESSAGE", { message: { permalink: "https://acme.slack.com/archives/C0123ABCD/p1766000000000100?thread_ts=1.2&cid=C0123ABCD" } }), [undefined, "https://acme.slack.com/archives/C0123ABCD/p1766000000000100"]);
  assert.deepEqual(made("TODOIST_CREATE_TASK", { id: "6X7rM8997g3RQmvh", url: "https://app.todoist.com/app/task/buy-stamps-6X7rM8997g3RQmvh" }), ["todoist:6X7rM8997g3RQmvh", "https://app.todoist.com/app/task/6X7rM8997g3RQmvh"]);
  assert.equal(made("GMAIL_SEND_EMAIL", { threadId: "19b4f0c2d3e4a5b6" })[1], "https://mail.google.com/mail/u/0/#all/19b4f0c2d3e4a5b6");
});

test("a try that failed is gone only once the very same thing is done, whatever else is done to it", async (t) => {
  const { instance, open } = home(t, []).start();
  const id = `googlecalendar:${hash("cal")}:p:e1`, start = Date.now() + DAY;
  instance.record.connected([{ app: "googlecalendar", id: "cal" }]);
  const event = { id, calendar: `googlecalendar:${hash("cal")}:p`, title: "Design review", start, end: start + HOUR, place: "Room 1" };
  let works = false;
  const answer = (text: string) => async () => { if (!works) throw new ComposioError(400, "/tools/execute", "no"); return activity({ app: "googlecalendar", text, undoable: false, verified: true }); };
  instance.calendar.update = answer('Updated "Design review"');
  instance.acceptShown = answer('Accepted "Design review"');
  instance.feed.item = () => ({ id, app: "googlecalendar", kind: "invite", title: "Design review", ref: { event: "e1" } });
  const window = open();
  const change = async (more: object, ok: boolean) => { works = ok; await window.say({ type: "calendar.update", id: crypto.randomUUID(), event: { ...event, ...more } }); };
  const reply = async (said: string, ok: boolean) => { works = ok; await window.say({ type: "feed.act", id: crypto.randomUUID(), item: id, action: "rsvp", answer: said, shown: { title: "Design review" } }); };
  const failed = async () => (await window.did()).filter(({ state }) => state === "failed").map(({ text }) => text);
  await change({ end: start + 2 * HOUR }, false);
  await change({ place: "Room 2" }, true);
  assert.deepEqual(await failed(), ["Couldn't update “Design review”"]);
  await change({ end: start + 2 * HOUR }, true);
  assert.deepEqual(await failed(), []);
  await reply("yes", false);
  await reply("no", true);
  assert.deepEqual(await failed(), ["Couldn't set your answer to an invite"]);
  await reply("yes", true);
  assert.deepEqual(await failed(), []);
});

test("a link in a receipt is kept without the title some apps put in it", () => {
  const link = (app: string, url: string) => written({ type: "tasks.update", id: "a", task: { id: `${app}:1`, title: "Door code 4821" } },
    activity({ app, text: 'Updated "Door code 4821"', undoable: false, proof: { label: "Open", url } })).item!.url;
  assert.equal(link("linear", "https://linear.app/acme/issue/ENG-7/door-code-4821"), "https://linear.app/acme/issue/ENG-7");
  assert.equal(link("todoist", "https://app.todoist.com/app/task/door-code-4821-6X7rM8997g3RQmvh"), "https://app.todoist.com/app/task/6X7rM8997g3RQmvh");
  assert.equal(link("asana", "https://app.asana.com/0/1200000000000001/1200000000000002/f"), "https://app.asana.com/0/1200000000000001/1200000000000002");
  assert.equal(link("asana", "https://app.asana.com/1/12000001/project/1200000000000001/task/1200000000000002"), "https://app.asana.com/1/12000001/project/1200000000000001/task/1200000000000002");
  assert.equal(link("asana", "https://app.asana.com/door-code-4821"), undefined);
});

test("no line carries a message, a code or an amount", () => {
  assert.equal(plain("Your security code is 482913"), "Your security code is …");
  assert.equal(plain("Invoice for $1,240.50\ndue"), "Invoice for … due");
  const rows = [
    acted("1", { tool: "SLACK_SEND_MESSAGE", arguments: { channel: "C1", markdown_text: "private words" } }, { slug: "slack", name: "Slack" }, { ok: true }),
    acted("2", { tool: "GMAIL_SEND_EMAIL", arguments: { recipient_email: "dana@example.test", subject: "Quote", body: "private words" } }, { slug: "gmail", name: "Gmail" }, { ok: true }),
    onDevice("r", "messages_send", { chat: "Mom", text: "private words" }, { ok: true }),
    acted("3", { tool: "DISCORDBOT_CREATE_MESSAGE", arguments: { channel_id: "1", content: "private words" } }, { slug: "discordbot", name: "Discord" }, { ok: true }),
    acted("4", { tool: "TODOIST_CREATE_COMMENT", arguments: { content: "private words" } }, { slug: "todoist", name: "Todoist" }, { ok: true }),
    acted("5", { tool: "GOOGLEDOCS_INSERT_TEXT", arguments: { content: "private words" } }, { slug: "googledocs", name: "Google Docs" }, { ok: true }),
    acted("6", { tool: "TODOIST_CREATE_TASK", arguments: { content: "Buy stamps" } }, { slug: "todoist", name: "Todoist" }, { ok: true }),
  ];
  assert.doesNotMatch(JSON.stringify(rows), /private/);
  assert.deepEqual(rows.map((row) => row!.text), ["Sent a message in Slack", "Sent an email to dana@example.test", "Sent a text to Mom",
    "Created a message in Discord", "Created a comment in Todoist", "Added a text in Google Docs", "Created the to-do “Buy stamps” in Todoist"]);
});

test("no word of a message, a post, a reply or a comment reaches the table, in any app", () => {
  const db = memorySql();
  const record = new DidLog(db);
  const words = Object.fromEntries(["text", "markdown_text", "body", "html_body", "message", "message_body", "content", "comment", "comment_body", "description", "title", "summary", "name", "task_name", "topic", "caption", "status", "note", "input", "query"].map((key) => [key, "marzipan"]));
  const nested = { ...words, blocks: [{ text: "marzipan" }], embeds: [{ title: "marzipan" }], rich_text: { text: { content: "marzipan" } } };
  const mail = { recipient_email: "dana@example.test", to: "dana@example.test" };
  const tools: [string, object?][] = [
    ["DISCORDBOT_CREATE_MESSAGE"], ["DISCORDBOT_UPDATE_MESSAGE"], ["DISCORDBOT_CREATE_FORUM_POST"], ["SLACK_SEND_MESSAGE"], ["SLACK_CHAT_POST_MESSAGE"], ["SLACK_REPLY_TO_A_MESSAGE_THREAD"], ["SLACK_CREATE_A_REMINDER"],
    ["GMAIL_SEND_EMAIL", mail], ["GMAIL_REPLY_TO_THREAD", mail], ["GMAIL_CREATE_EMAIL_DRAFT", mail], ["GMAIL_FORWARD_MESSAGE", mail], ["OUTLOOK_SEND_EMAIL", mail], ["OUTLOOK_REPLY_EMAIL", mail],
    ["GITHUB_CREATE_AN_ISSUE_COMMENT", { owner: "o", repo: "r", issue_number: 7 }], ["GITHUB_CREATE_A_REVIEW_COMMENT_FOR_A_PULL_REQUEST", { owner: "o", repo: "r", pull_number: 7 }], ["GITHUB_CREATE_A_REVIEW_FOR_A_PULL_REQUEST"],
    ["LINEAR_CREATE_LINEAR_COMMENT"], ["LINEAR_UPDATE_COMMENT"], ["LINEAR_CREATE_ISSUE_COMMENT"], ["TODOIST_CREATE_COMMENT"], ["TODOIST_CREATE_TASK_COMMENT"], ["NOTION_CREATE_COMMENT"], ["ASANA_CREATE_TASK_COMMENT"], ["GOOGLEDOCS_INSERT_TEXT"],
    ["PIGEON_SEND"], ["PIGEON_CREATE_TASK"], ["PIGEON_CREATE_EVENT"], ["PIGEON_CREATE_ISSUE"], ["PIGEON_REPLY_TO_TICKET"], ["PIGEON_DO"],
  ];
  const known = new Set(["discordbot", "slack", "gmail", "outlook", "github", "linear", "todoist", "notion", "asana", "googledocs"]);
  for (const [tool, args] of tools) {
    const slug = tool.split("_")[0].toLowerCase();
    const data = { ...nested, ...(known.has(slug) ? {} : { id: "marzipan", identifier: "marzipan", url: "https://pigeon.test/marzipan" }) };
    for (const [i, result] of [{ ok: true, data }, { ok: false, data }, { ok: false, unsure: true, data }].entries()) {
      record.record(acted(`${tool}:${i}`, { tool, arguments: { ...nested, subject: slug === "gmail" || slug === "outlook" ? "Kitchen quote" : "marzipan", ...args } }, i === 1 ? undefined : { slug, name: slug }, result)!);
    }
  }
  for (const tool of ["messages_send", "mail_send", "mail_reply", "mail_draft"]) record.record(onDevice("r", tool, { ...nested, chat: "Mom", to: "Dana Wu", subject: "Kitchen quote" }, { ok: true })!);
  record.record(botRan(undefined, { id: "1", bot: "x", state: "done", request: "Sort marzipan" } as never));
  const table = JSON.stringify(db.exec("SELECT * FROM did").toArray());
  assert.equal(db.exec("SELECT id FROM did").toArray().length, tools.length * 3 + 5);
  assert.doesNotMatch(table, /marzipan/i);
  assert.match(table, /Kitchen quote/);
});

test("what failed or can't be confirmed never reads as done", () => {
  assert.equal(told("Added “Dentist” to Remy", "failed"), "Couldn't add “Dentist” to Remy");
  assert.equal(told("Checked off “Milk”", "unconfirmed"), "Tried to check off “Milk”, but couldn't confirm it");
  const app = { slug: "linear", name: "Linear" };
  const issue = { tool: "LINEAR_CREATE_LINEAR_ISSUE", arguments: { title: "Fix login" } };
  assert.deepEqual([acted("a", issue, app, { ok: true })!.text, acted("b", issue, app, { ok: false })!.text, acted("c", issue, app, { ok: false, unsure: true })!.state],
    ["Created the issue “Fix login” in Linear", "Couldn't create the issue “Fix login” in Linear", "unconfirmed"]);
  assert.equal(onDevice("r", "messages_send", { chat: "Mom" }, { ok: false, error: "Send it to Mom?" }), undefined);
  assert.equal(ranFor("r", "failed").text, "Didn't finish what you asked");
  assert.equal(botRan(undefined, { id: "1", bot: "x", state: "failed", request: "Sort it" } as never).text, "A bot didn't finish its run");
});

test("with the core on, a bot's run and Remy's work on an issue are rows once they end, and a chat answer isn't", () => {
  const db = new DatabaseSync(":memory:");
  const sql = { exec: (query: string, ...bindings: any[]) => { const rows = db.prepare(query).all(...bindings) as Record<string, unknown>[]; return { toArray: () => rows }; } };
  const core = new Core(sql, (work) => work(), () => [], { online: () => [], send: () => false });
  const { record, rows } = log();
  core.heard = (changed) => { for (const entry of coreChanged(changed, core.store)) record.record(entry); };
  const run = (draft: object, title: string, state: "done" | "failed" | "stopped", reason?: string) => {
    const { value } = core.change((work) => work.startRun(work.createThread({ title, ...draft }).id, {}));
    core.change((work) => { work.moveRun(value.id, "running"); });
    if (state === "done" && title === "Fix login") {
      core.change((work) => { work.store.add("result", { id: "res", kind: "pull_request", title: "Fix the login loop", url: "https://github.com/o/r/pull/7", run: value.id, thread: value.thread }); });
    }
    core.change((work) => { work.moveRun(value.id, state, { reason }); });
    core.change((work) => { work.moveRun(value.id, "done"); });
  };
  const bot = core.change((work) => work.createAgent({ name: "Coder", instructions: "Code" })).value.id;
  const issue = core.change((work) => work.createIssue({ title: "Login loop" })).value.id;
  run({}, "What's the weather", "done");
  run({ agent: bot }, "Fix login", "done");
  run({ issue }, "Login loop", "failed", "The checks never passed.");
  run({ agent: bot }, "Sort it", "stopped");
  assert.deepEqual(rows().map(({ agent, name, text, state, why, about }) => [agent === bot ? "bot" : agent, name, text, state, why, about]).sort(), [
    ["bot", "Coder", "Coder finished its run", "done", "You asked Remy to.", "Fix the login loop"],
    ["remy", undefined, "Didn't finish “Login loop”", "failed", "Something went wrong while it was working.", issue],
  ].sort());
  assert.deepEqual(rows().find(({ state }) => state === "done")!.item, { kind: "pull_request", title: "Fix the login loop", url: "https://github.com/o/r/pull/7" });
});

const shared = () => {
  const db = new DatabaseSync(":memory:");
  const sql = { exec: (query: string, ...bindings: any[]) => { const rows = db.prepare(query).all(...bindings) as Record<string, unknown>[]; return { toArray: () => rows }; } };
  const core = new Core(sql, (work) => work(), () => [], { online: () => [], send: () => false });
  const kept = log();
  core.heard = (changed) => { for (const entry of coreChanged(changed, core.store)) kept.record.record(entry); };
  const project = core.change((work) => work.createProject({ name: "Atlas", prefix: "ATL" })).value.id;
  /** A run of a thread he started with ZEBRA words, running unless it is left queued. */
  const start = (draft: object = {}, queued = false) => {
    const { value } = core.change((work) => work.startRun(work.createThread({ title: "Please ZEBRA", ...draft }).id, { text: "Please ZEBRA" }));
    if (!queued) core.change((work) => { work.moveRun(value.id, "running"); });
    return value;
  };
  const end = (run: { id: string }, state: "done" | "failed" | "stopped") => core.change((work) => { work.moveRun(run.id, state, { reason: "ZEBRA" }); });
  const pull = (run: { id: string; thread: string }) => core.change((work) => { work.store.add("result", { id: `${run.id}:pr`, kind: "pull_request", title: "ZEBRA title", summary: "ZEBRA summary", url: "https://github.com/o/r/pull/7", run: run.id, thread: run.thread }); });
  const said = () => kept.rows().map(({ text }) => text).sort();
  return { ...kept, core, project, start, end, pull, said };
};

test("with the core on, coding work that failed or was stopped is a row, and what never began isn't", () => {
  const { rows, project, start, end, said } = shared();
  end(start({ project }), "failed");
  end(start({ project }), "stopped");
  end(start({ project }, true), "stopped");
  end(start(), "stopped");
  end(start(), "done");
  assert.deepEqual(said(), ["Didn't finish what you asked", "Stopped work in Atlas"]);
  assert.equal(rows().find(({ text }) => text.startsWith("Stopped"))!.state, "done");
  assert.deepEqual(rows().filter(({ stopped }) => stopped).map(({ text }) => text), ["Stopped work in Atlas"]);
  assert.doesNotMatch(JSON.stringify(rows()), /ZEBRA/);
});

test("with the core on, a pull request shows when it's opened, and how its run ends takes that line's place", () => {
  const { rows, tick, core, project, start, end, pull } = shared();
  const run = start({ project });
  tick(1_000);
  pull(run);
  assert.deepEqual(rows().map(({ text, item }) => [text, item]), [["Opened a pull request in Atlas", { kind: "pull_request", url: "https://github.com/o/r/pull/7" }]]);
  assert.doesNotMatch(JSON.stringify(rows()), /ZEBRA/);
  end(run, "done");
  assert.deepEqual(rows().map(({ id, text, at }) => [id, text, at]), [[`core:${run.id}`, "Finished what you asked", core.store.get("run", run.id)!.ended_at]]);
  core.change((work) => { work.store.set("result", work.store.need("result", `${run.id}:pr`), { title: "Renamed" }); });
  assert.deepEqual(rows().map(({ text }) => text), ["Finished what you asked"]);

  const stopped = start({ project });
  pull(stopped);
  end(stopped, "stopped");
  const row = rows().find(({ id }) => id === `core:${stopped.id}`)!;
  assert.equal(row.text, "Stopped work in Atlas");
  assert.doesNotMatch(JSON.stringify(row), /ZEBRA/);
});

test("with the core on, a merge he said yes to is a row, and one he turned down isn't", () => {
  const { rows, core, project, end } = shared();
  const url = "https://github.com/o/r/pull/7";
  core.change((work) => { work.store.add("runner", { id: "mac", kind: "mac", name: "Mac", engines: [], parallel: 1, online: true, merges: true }); });
  const merge = (yes: boolean, state: "done" | "failed" | "stopped") => {
    const run = core.change((work) => {
      const { id } = work.createThread({ title: "Please ZEBRA", project });
      work.store.set("thread", work.store.need("thread", id), { workspace: { runner: "mac", id: "w1" } });
      work.store.add("result", { id: `${id}:pr`, kind: "pull_request", title: "ZEBRA title", url, thread: id });
      return work.merge(id, url);
    }).value;
    const { id } = core.change((work) => { work.moveRun(run.id, "running"); return work.ask({ kind: "approval", title: "Merge?", run: run.id }); }).value;
    core.change((work) => { work.answer(id, { yes }); });
    end(run, state);
  };
  merge(false, "stopped");
  assert.deepEqual(rows(), []);
  merge(true, "done")
  merge(true, "failed");
  assert.deepEqual(rows().map(({ text, state, item }) => [text, state, item]).sort(), [
    ["Merged a pull request in Atlas", "done", { kind: "pull_request", url }], ["Tried to merge a pull request in Atlas", "failed", { kind: "pull_request", url }],
  ]);
  assert.doesNotMatch(JSON.stringify(rows()), /ZEBRA/);
});

test("with the core on, work on a computer without a project is coding work", () => {
  const { core, start, end, said } = shared();
  core.change((work) => { work.store.add("runner", { id: "mac", kind: "mac", name: "Mac", engines: [], parallel: 1, online: true }); });
  end(start({ runner: "mac" }), "stopped");
  end(start({ runner: "mac" }), "failed");
  assert.deepEqual(said(), ["Didn't finish what you asked", "Stopped work"]);
});

test("with the core on, a pull request link is built again from owner, repository and number, or not kept", () => {
  const { rows, core, project, start, end } = shared();
  const link = (url: string) => {
    const run = start({ project });
    core.change((work) => { work.store.add("result", { id: `${run.id}:ZEBRAKEY`, kind: "pull_request", title: "Export", url, run: run.id, thread: run.thread }); });
    const open = rows().find(({ id }) => id === `core:${run.id}`)!.item!.url;
    end(run, "done");
    assert.equal(rows().find(({ id }) => id === `core:${run.id}`)!.item!.url, open);
    return open;
  };
  const plain = "https://github.com/o/r/pull/3";
  for (const url of [plain, `${plain}?body=ZEBRA`, `${plain}#private_message_123`, `${plain}?q=ZEBRA#zebra_1`]) assert.equal(link(url), plain, url);
  for (const url of [`${plain}/ZEBRA`, `${plain}/files#zebra_1`, "https://github.com/o/r/pull/ZEBRA", "https://github.com/o/r/pull/3ZEBRA", "https://github.com/o/r/ZEBRA/pull/3", "https://github.com/o/r/issues/3", "https://ZEBRA.example/o/r/pull/3", "https://ZEBRA@github.com/o/r/pull/3"]) assert.equal(link(url), undefined, url);
  assert.doesNotMatch(JSON.stringify(rows()), /zebra|private_message/i);
});

test("with the core on, an issue ready for him says so", () => {
  const { rows, core, start, end } = shared();
  const issue = core.change((work) => work.createIssue({ title: "Login loop" })).value.id;
  end(start({ issue }), "done");
  assert.deepEqual(rows().map(({ text, item }) => [text, item]), [["Finished “Login loop”, ready for you", { kind: "issue", id: issue }]]);
  assert.doesNotMatch(JSON.stringify(rows()), /ZEBRA/);
});

test("with the core on, a bot Remy sets up is a row, and one he makes or brings over himself isn't", () => {
  const { rows, record, core } = shared();
  core.made = (by, bot, run) => record.record(botMade(by, bot, run, core.store));
  core.change((work) => apply(work, { op: "agent.create", agent: { name: "Mine", instructions: "ZEBRA" } }));
  core.change((work) => { work.createAgent({ name: "Old", instructions: "ZEBRA" }, "old-1"); });
  assert.deepEqual(rows(), []);
  const remy = core.store.need("agent", "remy");
  assert.equal(actOnCore(core, { agent: remy, readOnly: false }, { op: "agent.create", agent: { name: "Coder", instructions: "ZEBRA" } }).ok, true);
  const bot = core.store.all("agent").find(({ name }) => name === "Coder")!;
  assert.deepEqual(rows().map(({ text, item, agent, why }) => [text, item, agent, why]), [["Set up the bot Coder", { kind: "agent", id: bot.id, title: "Coder" }, "remy", "You asked Remy to."]]);
  assert.doesNotMatch(JSON.stringify(rows()), /ZEBRA/);
});
