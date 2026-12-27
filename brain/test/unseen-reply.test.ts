import { reviewing } from "./reviewing.ts";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test, type TestContext } from "node:test";
import { connectionKey } from "../src/apps.ts";
import { FakeComposio, FakeMailbox, type FakeMessage } from "./fake-gmail.ts";
import { memorySql } from "./sqlite.ts";

registerHooks({
  resolve: (specifier, context, next) => specifier === "cloudflare:workers"
    ? { url: "data:text/javascript,export class DurableObject { constructor(ctx,env){this.ctx=ctx;this.env=env} } export class WorkerEntrypoint {}", shortCircuit: true }
    : next(specifier, context),
});
const { Home } = await import("../src/index.ts");

/** Gmail's reply action quotes the newest message in the conversation, so a reply waits while there's one he hasn't seen. */
const work = await connectionKey("gmail", "ca_work");
const HOUR = 3_600_000;
const YES = "Yes, 60 days is fine.";
const until = async (ready: () => boolean) => { for (let tries = 0; tries < 500 && !ready(); tries++) await new Promise((done) => setTimeout(done, 20)); };
const DANA = "Dana Wu <dana@acme.example>", PRIYA = "Priya Shah <priya@acme.example>";

/** Kay's Home and Mail on one brain, with Dana's question waiting. */
async function kay(t: TestContext) {
  const logged: string[] = [];
  for (const name of ["log", "warn", "error"] as const) t.mock.method(console, name, (line: unknown) => { logged.push(String(line)); });
  const composio = new FakeComposio();
  const mine = composio.connect("ca_work", new FakeMailbox("kay@work.example"));
  t.mock.method(globalThis, "fetch", composio.fetch as typeof fetch);
  const stored = new Map<string, unknown>([["homeName", "owner"]]);
  const sockets: unknown[] = [];
  const pending: Promise<unknown>[] = [];
  const directory = { idFromName: String, get: () => ({ callsTake: async (_home: string, _service: string, count: number) => ({ granted: count }), milestone: async () => {} }) };
  const inside = new Home({
    storage: {
      sql: memorySql(), get: async (key: string) => structuredClone(stored.get(key)), setAlarm: async () => {},
      put: async (key: string, value: unknown) => { stored.set(key, structuredClone(value)); },
      delete: async (keys: string | string[]) => [keys].flat().filter((key) => stored.delete(key)).length,
    },
    getWebSockets: () => sockets, waitUntil: (promise: Promise<unknown>) => { pending.push(promise); },
  } as never, { COMPOSIO_API_KEY: "key", DIRECTORY: directory, MAIL_VIEW: "on" } as never) as any;
  t.after(() => { for (const timer of inside.mailDesk?.desk.outbox.timers.values() ?? []) clearTimeout(timer); });
  let attachment: unknown = { home: "owner", node: "mac", conn: "c1", kind: "mac" };
  const sent: any[] = [];
  const ws = { readyState: 1, serializeAttachment: (value: unknown) => { attachment = structuredClone(value); }, deserializeAttachment: () => structuredClone(attachment), send: (message: string) => { sent.push(JSON.parse(message)); } };
  sockets.push(ws);
  const settle = async () => { while (pending.length) await pending.shift(); };
  let asked = 0;
  const wire = async (message: Record<string, unknown>) => {
    const id = String(message.id ?? ++asked);
    await inside.webSocketMessage(ws as never, JSON.stringify({ id, ...message }));
    await settle();
    return sent.filter((answer) => answer.id === id).at(-1);
  };
  const say = reviewing(wire);
  const writes = (id: string, from: string, text: string, more: Partial<FakeMessage> = {}) =>
    mine.add({ id, thread: "a", from, subject: "Contract", text, at: Date.now() - 1_000, labels: ["INBOX", "UNREAD"], ...more });
  writes("a1", DANA, "Can you confirm the 60 day exit?", { at: Date.now() - HOUR });
  const rows = async () => (await say({ type: "feed.get", mail: true })).mail.filter((one: any) => one.title === "Contract");
  const [{ id: item }] = await rows();
  return {
    composio, mine, inside, item, logged, say, wire, writes, rows, sent,
    /** Home hears of new mail, as it does when Gmail tells it. */
    arrives: async (...message: Parameters<typeof writes>) => { writes(...message); inside.mailChanged("owner"); await settle(); },
    card: (seen?: string[], of = item, text = YES) => say({ type: "feed.send", replies: [{ item: of, text, ...(seen && { seen }) }] }),
    mail: async (key: string, shown?: string[], more: Record<string, unknown> = {}) => {
      const from = sent.length;
      const answer = await say({ type: "mail.send", compose: { key, account: work, to: ["dana@acme.example"], subject: "Re: Contract", text: YES, thread: "a", ...(shown && { shown }), ...more }, hold: 0 });
      if (answer?.type === "error") return answer;
      const last = () => sent.slice(from).flatMap((one) => one.type === "mail.outbox" ? one.items ?? [] : []).filter((one: any) => one.key === key && ["sent", "failed", "unsure"].includes(one.state)).at(-1);
      await until(() => Boolean(last()));
      await settle();
      return last();
    },
    replies: () => composio.of("GMAIL_REPLY_TO_THREAD").map(({ args }) => args.message_body),
    reads: () => composio.of("GMAIL_FETCH_MESSAGE_BY_THREAD_ID").length,
  };
}

test("Mail: a reply waits while someone has written since he opened the conversation, and goes once he has seen it", async (t) => {
  const { say, writes, mail, replies } = await kay(t);
  const { thread } = await say({ type: "mail.thread", account: work, thread: "a" });
  assert.deepEqual(thread.seen, ["a1"]);
  writes("a2", PRIYA, "Please hold off until Monday.");
  const held = await mail("reply-0001", thread.seen);
  assert.deepEqual([held.state, held.error, replies()], ["failed", "Priya Shah wrote after you opened this", []]);
  assert.equal(held.compose?.text ?? held.text ?? YES, YES);
  const { thread: now } = await say({ type: "mail.thread", account: work, thread: "a" });
  assert.deepEqual([now.seen, now.messages.at(-1).text], [["a1", "a2"], "Please hold off until Monday."]);
  assert.equal((await mail("reply-0002", now.seen)).state, "sent");
  assert.deepEqual(replies(), [YES]);
});

test("Mail: a conversation that can't be read sends nothing, and the same reply goes once it can", async (t) => {
  const { composio, mail, replies } = await kay(t);
  composio.fault = (tool) => tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" ? { status: 500 } : undefined;
  const held = await mail("reply-0001", ["a1"]);
  assert.deepEqual([held.state, held.error, replies()], ["failed", "That conversation couldn't be read", []]);
  composio.fault = undefined;
  assert.equal((await mail("reply-0002", ["a1"])).state, "sent");
});

test("Mail: new mail, a forward and a reply from an older Home are sent without reading the conversation", async (t) => {
  const { writes, mail, reads, composio, wire } = await kay(t);
  writes("a2", PRIYA, "Please hold off.");
  const before = reads();
  assert.equal((await mail("new-0001", undefined, { thread: undefined, subject: "Lunch" })).state, "sent");
  assert.equal(composio.of("GMAIL_SEND_EMAIL").length, 1);
  await mail("forward-0001", undefined, { thread: undefined, forward: "a1", subject: "Fwd: Contract" });
  assert.equal(composio.of("GMAIL_FORWARD_MESSAGE").length, 1);
  assert.equal(reads(), before);
  const old = await wire({ type: "mail.send", compose: { key: "reply-0001", account: work, to: ["dana@acme.example"], subject: "Re: Contract", text: YES, thread: "a" }, hold: 0 });
  assert.match(old.error, /update remy/i);
  assert.equal(composio.of("GMAIL_REPLY_TO_THREAD").length, 0);
  assert.equal((await mail("reply-0001", ["a1", "a2"])).state, "sent");
  assert.equal(composio.of("GMAIL_REPLY_TO_THREAD").length, 1);
});

for (const where of ["Mail", "Home"] as const) {
  const send = ({ mail, card }: Awaited<ReturnType<typeof kay>>) => where === "Mail" ? mail("reply-0001", ["a1"]).then((one) => one.state) : card(["a1"]).then((one) => one.sent?.length ? "sent" : "failed");

  test(`${where}: his own newer message${where === "Mail" ? ", and an unsent draft, don't" : " doesn't"} hold his reply`, async (t) => {
    const it = await kay(t);
    it.writes("a2", "Kay <kay@work.example>", "One moment.", { labels: ["SENT"] });
    if (where === "Mail") it.writes("a3", "Kay <kay@work.example>", "Not finished", { labels: ["DRAFT"] });
    assert.equal(await send(it), "sent");
    assert.deepEqual(it.replies(), [YES]);
  });

  test(`${where}: his own newer message doesn't hold his reply when Gmail leaves out its labels`, async (t) => {
    const it = await kay(t);
    it.writes("a0", "Kay <kay@work.example>", "Here it is.", { labels: ["SENT"], at: Date.now() - 2 * HOUR });
    const real = globalThis.fetch;
    const messages = [["a0", "Kay <Kay@work.example>", 2, ["SENT"]], ["a1", DANA, 1, ["INBOX"]], ["a2", "Kay <kay@work.example>", 0]].map(([messageId, sender, hours, labelIds]) =>
      ({ messageId, sender, threadId: "a", messageTimestamp: new Date(Date.now() - Number(hours) * HOUR).toISOString(), ...(labelIds ? { labelIds } : {}) }));
    t.mock.method(globalThis, "fetch", (async (url: string, init: RequestInit) => String(url).endsWith("/execute") && JSON.parse(String(init.body)).tool_slug === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID"
      ? Response.json({ result_type: "completed", data: { messages } }) : real(url, init)) as typeof fetch);
    assert.equal(await send(it), "sent");
  });

  for (const [what, answer] of [
    ["a conversation too long to read to its end", (page: number) => ({ messages: [{ messageId: "a1", threadId: "a", sender: DANA, labelIds: ["INBOX"] }], nextPageToken: `p${page}` })],
    ["messages without a sender, a date or labels", () => ({ messages: [{ messageId: "a1", threadId: "a" }] })],
  ] as const) test(`${where}: ${what} doesn't hold his reply`, async (t) => {
    const it = await kay(t);
    const real = globalThis.fetch;
    let page = 0;
    t.mock.method(globalThis, "fetch", (async (url: string, init: RequestInit) => {
      if (!String(url).endsWith("/execute") || JSON.parse(String(init.body)).tool_slug !== "GMAIL_FETCH_MESSAGE_BY_THREAD_ID") return real(url, init);
      return Response.json({ result_type: "completed", data: answer(++page) });
    }) as typeof fetch);
    assert.equal(await send(it), "failed");
    assert.deepEqual(it.replies(), []);
    assert.equal(it.logged.some((line) => line.includes("gmail_thread_unproven")), !what.startsWith("messages"));
  });

  test(`${where}: an answer without its messages ${where === "Mail" ? "doesn't hold his reply" : "sends nothing, as a draft of his may be there"}`, async (t) => {
    const it = await kay(t);
    const real = globalThis.fetch;
    t.mock.method(globalThis, "fetch", (async (url: string, init: RequestInit) => String(url).endsWith("/execute") && JSON.parse(String(init.body)).tool_slug === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID"
      ? Response.json({ result_type: "completed", data: { historyId: "7" } }) : real(url, init)) as typeof fetch);
    assert.equal(await send(it), "failed");
    assert.deepEqual(it.replies(), []);
  });
}

for (const when of ["late", "visible", "unchanged"]) test(`Home: a pending autosave cannot extend approval of incoming mail (${when})`, async (t) => {
  const it = await kay(t);
  const compose = { key: "compose-1", account: work, to: ["dana@acme.example"], subject: "Re: Contract", text: YES, thread: "a" };
  const pending = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  it.composio.delay = (tool) => {
    if (tool !== "GMAIL_CREATE_EMAIL_DRAFT") return;
    pending.resolve();
    return release.promise;
  };
  const saving = it.say({ type: "mail.draft.save", compose, base: 0 });
  assert.equal(await Promise.race([pending.promise.then(() => true), saving.then(() => false)]), true);
  const delivery = () => it.writes("a2", DANA, "Wait until Monday.");
  const detail = async () => (await it.say({ type: "feed.detail", item: it.item, fresh: true })).item;
  let shown: string[] = [];
  try {
    if (when === "visible") {
      delivery();
      shown = (await detail()).seen;
      assert.deepEqual(shown, ["a1", "a2"]);
    }
    if (when === "late") {
      delivery();
      assert.deepEqual((await detail()).seen, ["a1", "a2"]);
    }
  } finally { release.resolve(); }
  const { draft, version } = await saving;
  const revision = it.mine.drafts.get(draft);
  assert.ok(revision && version);
  const send = (seen: string[]) => it.say({ type: "feed.send", replies: [{ item: it.item, text: YES, key: compose.key, over: version, seen }] });
  let result = await send(shown);
  if (when === "late") {
    assert.deepEqual([result.sent, it.replies(), it.mine.drafts.get(draft), it.composio.of("GMAIL_UPDATE_DRAFT").length, it.composio.of("GMAIL_DELETE_DRAFT").length], [[], [], revision, 0, 0]);
    const { newer } = result.failed[0];
    assert.deepEqual([newer.seen, newer.messages.map((one: any) => one.text)], [["a1", "a2"], ["Wait until Monday."]]);
    result = await send(newer.seen);
  }
  assert.deepEqual([result.sent, it.replies()], [[it.item], [YES]]);
});

test("Home: a card's reply waits while someone has written since, says who and what, and goes once he has seen it", async (t) => {
  const { arrives, card, item, replies, rows, say } = await kay(t);
  const opened = (await say({ type: "feed.detail", item })).item;
  assert.deepEqual(opened.seen, ["a1"]);
  await arrives("a2", PRIYA, "Please hold off until Monday.");
  const held = await card(opened.seen);
  assert.deepEqual([held.sent, replies()], [[], []]);
  const [failure] = held.failed;
  assert.deepEqual([failure.item, failure.error, failure.maybe_sent], [item, "Priya Shah wrote after you opened this, so nothing was sent", undefined]);
  assert.deepEqual([failure.newer.seen, failure.newer.messages.map((one: any) => [one.from.name, one.text])], [["a1", "a2"], [["Priya Shah", "Please hold off until Monday."]]]);
  const again = await card(failure.newer.seen);
  assert.deepEqual([again.sent, replies()], [[item], [YES]]);
  assert.deepEqual((await rows()).filter((row: any) => row.matters).map((row: any) => row.from.name), ["Priya Shah"]);
});

test("Home: a card he never opened is held only for mail that came after its email", async (t) => {
  const { writes, card, replies } = await kay(t);
  writes("a0", PRIYA, "Before all this.", { at: Date.now() - 2 * HOUR });
  writes("a2", DANA, "Still sure?");
  const held = await card([]);
  assert.deepEqual([held.failed[0].error, replies()], ["Dana Wu wrote after this, so nothing was sent", []]);
  assert.deepEqual(held.failed[0].newer.messages.map((one: any) => one.text), ["Still sure?"]);
  assert.deepEqual((await card(held.failed[0].newer.seen)).sent.length, 1);
});

test("Home: an older Home, which can't show what came since, keeps its card and his words", async (t) => {
  const { writes, card, replies } = await kay(t);
  writes("a2", DANA, "Still sure?");
  const held = await card();
  assert.deepEqual([held.type, held.error, replies()], ["error", "Dana Wu wrote after this, so nothing was sent", []]);
});

for (const [action, more] of [["done", {}], ["snooze", { until: Date.now() + HOUR }], ["mute", {}]] as const) test(`Home: ${action} works on the card he is answering once a newer email has taken its place`, async (t) => {
  const { arrives, item, say } = await kay(t);
  await say({ type: "feed.detail", item });
  await arrives("a2", PRIYA, "Still sure?");
  assert.equal((await say({ type: "feed.act", item, action, ...more })).type, "feed");
});

test("Home: a card whose conversation can't be read sends nothing, and can be sent again once it can", async (t) => {
  const { composio, card, item, replies } = await kay(t);
  composio.fault = (tool) => tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" ? { status: 500 } : undefined;
  const held = await card(["a1"]);
  assert.deepEqual([held.failed[0].error, held.failed[0].newer, replies()], ["That conversation couldn't be read, so nothing was sent", undefined, []]);
  composio.fault = undefined;
  assert.deepEqual((await card(["a1"])).sent, [item]);
});

test("Home: the card he is answering can still be opened and sent once a newer email has taken its place, and both leave when it goes", async (t) => {
  const { arrives, card, item, rows, say } = await kay(t);
  await say({ type: "feed.detail", item });
  await arrives("a2", DANA, "Still sure?");
  const now = (await rows()).map((row: any) => row.id);
  assert.equal(now.length, 1);
  assert.notEqual(now[0], item);
  const opened = (await say({ type: "feed.detail", item, fresh: true })).item;
  assert.deepEqual([opened.id, opened.seen, opened.thread.map((one: any) => one.text)], [item, ["a1", "a2"], ["Can you confirm the 60 day exit?", "Still sure?"]]);
  assert.deepEqual((await card(opened.seen)).sent, [item]);
  assert.deepEqual((await rows()).filter((row: any) => row.matters), []);
});

const HIS = "You have an unsent draft in that conversation, so nothing was sent. Finish or delete it in Gmail first";
const TO = { thread_id: "a", recipient_email: "dana@acme.example" };
const write = (it: Awaited<ReturnType<typeof kay>>, body = "Not finished") => it.mine.run("GMAIL_CREATE_EMAIL_DRAFT", { ...TO, body }) as { id: string };

for (const [which, seen] of [["the new", ["a1"]], ["an older", undefined]] as const) test(`Home: a draft he began in Gmail holds his reply in ${which} app, and it goes once that draft is gone`, async (t) => {
  const it = await kay(t);
  await it.say({ type: "feed.detail", item: it.item });
  const { id } = write(it);
  const held = await it.card(seen && [...seen]);
  assert.equal(held.failed?.[0].error ?? held.error, HIS);
  assert.deepEqual([it.replies(), it.mine.drafts.size, (await it.rows()).length], [[], 1, 1]);
  it.mine.run("GMAIL_DELETE_DRAFT", { draft_id: id });
  if (!seen) {
    const old = await it.wire({ type: "feed.send", replies: [{ item: it.item, text: YES }] });
    assert.match(old.error, /update remy/i);
    assert.deepEqual(it.replies(), []);
  }
  await it.card(["a1"]);
  assert.deepEqual(it.replies(), [YES]);
});

test("Home: a held card points to the draft he began, and he can choose his reply on Home over it", async (t) => {
  const it = await kay(t);
  write(it);
  const over = async () => (await it.rows())[0].saved_reply?.version;
  assert.equal(await over(), undefined);
  await it.card(["a1"]);
  const version = await over();
  assert.ok(version);
  await it.say({ type: "feed.send", replies: [{ item: it.item, text: YES, seen: ["a1"], over: version }] });
  assert.deepEqual(it.replies(), [YES]);
});

test("Home: a draft he changes after he chose to send over it holds that reply", async (t) => {
  const it = await kay(t);
  const { id } = write(it);
  await it.card(["a1"]);
  const [{ saved_reply: { version } }] = await it.rows();
  it.mine.run("GMAIL_UPDATE_DRAFT", { ...TO, draft_id: id, body: "No, 30 days." });
  const held = await it.say({ type: "feed.send", replies: [{ item: it.item, text: YES, seen: ["a1"], over: version }] });
  assert.equal(held.failed[0].error, HIS);
  assert.deepEqual(it.replies(), []);
});

test("Home: a draft Remy wrote from Chat doesn't hold his reply until he changes it", async (t) => {
  for (const change of [undefined, "remy", "him"]) {
    const it = await kay(t);
    const apps = await it.inside.apps("owner");
    const account = { app: "gmail", id: "ca_work" };
    const made = await apps.run({ tool: "GMAIL_CREATE_EMAIL_DRAFT", account, arguments: { ...TO, body: "From Remy" } });
    assert.equal(made.ok, true);
    const words = { ...TO, draft_id: [...it.mine.drafts.keys()][0], body: "Changed" };
    if (change === "remy") await apps.run({ tool: "GMAIL_UPDATE_DRAFT", account, arguments: words });
    if (change === "him") it.mine.run("GMAIL_UPDATE_DRAFT", words);
    await it.card(["a1"]);
    assert.deepEqual(it.replies(), change === "him" ? [] : [YES], change);
  }
});

test("Home: the reply he saved goes although Gmail gives its words back differently, but not once he has changed it there", async (t) => {
  for (const changed of [false, true]) {
    const it = await kay(t);
    await it.say({ type: "mail.draft.save", compose: { key: "compose-1", account: work, to: ["dana@acme.example"], subject: "Re: Contract", text: YES, thread: "a" } });
    const [id] = it.mine.drafts.keys();
    if (changed) it.mine.run("GMAIL_UPDATE_DRAFT", { ...TO, draft_id: id, body: "No, 30 days." });
    else it.mine.get(it.mine.drafts.get(id)!)!.text = `${YES}\n--\nKay`;
    const [{ saved_reply: { version } }] = await it.rows();
    await it.say({ type: "feed.send", replies: [{ item: it.item, text: YES, seen: ["a1"], saved: version, key: "compose-1" }] });
    assert.deepEqual(it.replies(), changed ? [] : [YES]);
  }
});

test("Home: a draft that already went, and that Gmail wouldn't delete, doesn't hold his next reply", async (t) => {
  const it = await kay(t);
  await it.say({ type: "mail.draft.save", compose: { key: "compose-1", account: work, to: ["dana@acme.example"], subject: "Re: Contract", text: YES, thread: "a" } });
  const [{ saved_reply: { version } }] = await it.rows();
  it.composio.fault = (tool) => tool === "GMAIL_DELETE_DRAFT" ? { status: 500 } : undefined;
  await it.say({ type: "feed.send", replies: [{ item: it.item, text: YES, seen: ["a1"], saved: version }] });
  assert.deepEqual([it.replies(), it.mine.drafts.size], [[YES], 1]);
  await it.arrives("a2", DANA, "And the fee?", { at: Date.now() + 1_000 });
  const [{ id }] = await it.rows();
  await it.card(["a1", "a2"], id, "The fee is fine.");
  assert.deepEqual(it.replies(), [YES, "The fee is fine."]);
});

test("Home: a draft among the messages Gmail did list holds his reply although the list isn't whole", async (t) => {
  const it = await kay(t);
  const real = globalThis.fetch;
  let page = 0;
  t.mock.method(globalThis, "fetch", (async (url: string, init: RequestInit) => String(url).endsWith("/execute") && JSON.parse(String(init.body)).tool_slug === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID"
    ? Response.json({ result_type: "completed", data: { nextPageToken: `p${++page}`, messages: [{ messageId: "a1", threadId: "a", sender: DANA, labelIds: ["INBOX"] }, { messageId: "d1", threadId: "a", labelIds: ["DRAFT"], messageText: "Not finished" }] } }) : real(url, init)) as typeof fetch);
  await it.card(["a1"]);
  assert.deepEqual(it.replies(), []);
});

test("Home: two windows send nothing over his draft, and one reply once it is gone", async (t) => {
  const it = await kay(t);
  const { id } = write(it);
  await Promise.all([it.card(["a1"]), it.card(["a1"])]);
  assert.deepEqual(it.replies(), []);
  it.mine.run("GMAIL_DELETE_DRAFT", { draft_id: id });
  await Promise.all([it.card(["a1"]), it.card(["a1"])]);
  assert.deepEqual(it.replies(), [YES]);
});

test("Home: a reply whose answer was lost isn't sent again after a draft of his held the next press", async (t) => {
  for (const went of [true, false]) {
    const it = await kay(t);
    let sending = false;
    it.composio.fault = (tool) => {
      if (tool === "GMAIL_REPLY_TO_THREAD") { sending = true; return went ? "lost" : { status: 504 }; }
      return sending && tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" ? { status: 500 } : undefined;
    };
    assert.equal((await it.card(["a1"])).failed[0].maybe_sent, true);
    it.composio.fault = undefined;
    const { id } = write(it);
    const second = await it.card(["a1"]);
    if (went) assert.deepEqual([second.sent, it.replies().length], [[it.item], 1]);
    else {
      assert.deepEqual([second.failed[0].maybe_sent, it.replies().length], [true, 1]);
      assert.match(second.failed[0].error, /You have an unsent draft in that conversation/);
      it.mine.run("GMAIL_DELETE_DRAFT", { draft_id: id });
      assert.deepEqual((await it.card(["a1"])).sent, [it.item]);
      assert.equal(it.mine.messages.filter((one) => one.labels.includes("SENT")).length, 1);
    }
  }
});

/** Gmail answers every read of a conversation with this, or not at all until whoever asked gives up. */
const answering = (t: TestContext, data?: unknown) => {
  const real = globalThis.fetch;
  return t.mock.method(globalThis, "fetch", ((url: string, init: RequestInit) => !String(url).endsWith("/execute") || JSON.parse(String(init.body)).tool_slug !== "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" ? real(url, init)
    : data ? Promise.resolve(Response.json({ result_type: "completed", data }))
    : new Promise((_, stop) => init.signal!.addEventListener("abort", () => stop(init.signal!.reason)))) as typeof fetch);
};

for (const [what, data] of [["no messages", { messages: [] }], ["messages it can't name", { messages: [{ labelIds: ["DRAFT"], messageText: "Not finished" }] }]] as const) test(`Home: a conversation Gmail says has ${what} sends nothing`, async (t) => {
  const it = await kay(t);
  answering(t, data);
  await it.card(["a1"]);
  assert.deepEqual(it.replies(), []);
});

test("Home: a Gmail too slow to say whether he has a draft sends nothing, and the next press sends once", async (t) => {
  const it = await kay(t);
  const limit = AbortSignal.timeout.bind(AbortSignal);
  const quick = t.mock.method(AbortSignal, "timeout", (ms: number) => limit(ms === 10_000 ? 20 : ms));
  const slow = answering(t);
  const held = await it.card(["a1"]);
  assert.equal(held.failed[0].error, "That conversation couldn't be read, so nothing was sent");
  assert.deepEqual(it.replies(), []);
  slow.mock.restore();
  quick.mock.restore();
  t.mock.method(globalThis, "fetch", it.composio.fetch as typeof fetch);
  await it.card(["a1"]);
  assert.deepEqual(it.replies(), [YES]);
});

test("Home: Remy's draft that he rewrote stays his when Remy only adds a Cc to it", async (t) => {
  const it = await kay(t);
  const apps = await it.inside.apps("owner");
  const account = { app: "gmail", id: "ca_work" };
  await apps.run({ tool: "GMAIL_CREATE_EMAIL_DRAFT", account, arguments: { ...TO, body: "From Remy" } });
  const [id] = it.mine.drafts.keys();
  it.mine.run("GMAIL_UPDATE_DRAFT", { ...TO, draft_id: id, body: "His own long answer" });
  assert.equal((await apps.run({ tool: "GMAIL_UPDATE_DRAFT", account, arguments: { ...TO, draft_id: id, cc: ["sam@acme.example"] } })).ok, true);
  assert.equal(it.mine.get(it.mine.drafts.get(id)!)!.text, "His own long answer");
  await it.card(["a1"]);
  assert.deepEqual(it.replies(), []);
});

test("Home: drafts Remy made with one yes to several emails don't hold his reply", async (t) => {
  const it = await kay(t);
  const drafts = { app: "gmail", tool: "GMAIL_CREATE_EMAIL_DRAFT", idsArg: "thread_id", batch: 1, args: { body: "From Remy", recipient_email: "dana@acme.example" }, ids: ["a"], noun: "drafts", verb: "saved" };
  assert.equal((await it.inside.bulk({ tool: "REMY_BULK", arguments: drafts }, { home: "owner" })).ok, true);
  assert.equal(it.mine.drafts.size, 1);
  await it.card(["a1"]);
  assert.deepEqual(it.replies(), [YES]);
});

test("Home: Remy's suggestion stays on its card while a draft of his holds it, and goes once that draft is gone", async (t) => {
  const it = await kay(t);
  it.inside.feed.keepDraft(it.inside.feed.listed(it.item), YES);
  const { id } = write(it);
  assert.equal((await it.card(["a1"])).failed[0].error, HIS);
  assert.equal((await it.rows())[0].draft, YES);
  it.mine.run("GMAIL_DELETE_DRAFT", { draft_id: id });
  await it.card(["a1"]);
  assert.deepEqual(it.replies(), [YES]);
});

test("Home: a draft he has emptied doesn't hold his reply, but one with only a file in it does", async (t) => {
  for (const attachment of [undefined, { name: "terms.pdf" }]) {
    const it = await kay(t);
    it.mine.run("GMAIL_CREATE_EMAIL_DRAFT", { ...TO, body: "", ...(attachment && { attachment }) });
    await it.card(["a1"]);
    assert.deepEqual(it.replies(), attachment ? [] : [YES]);
  }
});

for (const kind of ["missing HTML data", "missing MIME type"]) test(`Home: an unread draft with empty summaries holds Send (${kind})`, async (t) => {
  const it = await kay(t);
  const body = { data: Buffer.from("Not finished").toString("base64url") };
  const parts = kind === "missing HTML data"
    ? [{ mimeType: "text/plain", body }, { mimeType: "text/html", body: {} }]
    : [{ mimeType: "text/plain", body: { data: "" } }, { body }];
  answering(t, { messages: [{ messageId: "a1", threadId: "a", sender: DANA, labelIds: ["INBOX"], messageText: "Can you confirm?", messageTimestamp: new Date(Date.now() - HOUR).toISOString() },
    { messageId: "d1", threadId: "a", sender: "kay@work.example", labelIds: ["DRAFT"], messageText: "", preview: { body: "" }, payload: { mimeType: "multipart/alternative", parts }, messageTimestamp: new Date().toISOString() }] });
  assert.equal((await it.card(["a1"])).failed[0].error, HIS);
  const [{ saved_reply: { version } }] = await it.rows();
  const picked = await it.say({ type: "feed.send", replies: [{ item: it.item, text: YES, seen: ["a1"], over: version }] });
  assert.deepEqual([picked.failed.length, it.replies(), it.composio.of("GMAIL_DELETE_DRAFT").length], [1, [], 0]);
});

test("Home: a draft whose words Gmail gives only among its parts holds his reply", async (t) => {
  const it = await kay(t);
  const payload = { mimeType: "multipart/alternative", parts: [{ mimeType: "text/plain", body: { data: Buffer.from("Not finished").toString("base64url") } }] };
  answering(t, { messages: [{ messageId: "a1", threadId: "a", sender: DANA, labelIds: ["INBOX"], messageText: "Can you confirm?", messageTimestamp: new Date(Date.now() - HOUR).toISOString() },
    { messageId: "d1", threadId: "a", sender: "kay@work.example", labelIds: ["DRAFT"], messageText: "", preview: { body: "" }, payload, messageTimestamp: new Date().toISOString() }] });
  assert.equal((await it.card(["a1"])).failed[0].error, HIS);
  assert.deepEqual(it.replies(), []);
});

for (const preview of ["", "\nOn Dec 25, 2026 Dana wrote:\n> Question"]) test(`Home: a draft Gmail gives no words for still holds his reply after he changed it there and picked Remy's${preview ? " (quoted preview)" : ""}`, async (t) => {
  const it = await kay(t);
  const draft = (id: string, words: string, body = "") => answering(t, { messages: [{ messageId: "a1", threadId: "a", sender: DANA, labelIds: ["INBOX"], messageText: "Can you confirm?", messageTimestamp: new Date(Date.now() - HOUR).toISOString() },
    { messageId: id, threadId: "a", sender: "kay@work.example", labelIds: ["DRAFT"], messageText: body, preview: { body }, messageTimestamp: new Date().toISOString(),
      payload: { mimeType: "multipart/alternative", parts: [{ mimeType: "text/plain", body: { data: Buffer.from(words).toString("base64url") } }] } }] });
  draft("d1", "Not finished");
  await it.say({ type: "feed.send", replies: [{ item: it.item, text: YES, seen: ["a1"] }] });
  const [{ saved_reply: { version } }] = await it.rows();
  draft("d2", "No, please wait", preview);
  const { failed } = await it.say({ type: "feed.send", replies: [{ item: it.item, text: YES, seen: ["a1"], over: version }] });
  assert.deepEqual(it.replies(), []);
  assert.equal(failed[0].error, HIS);
});

for (const kind of ["file", "quote", "parts"]) test(`Home: he can explicitly send beside the same ${kind}-only draft without deleting it`, async (t) => {
  const it = await kay(t);
  const { id } = it.mine.run("GMAIL_CREATE_EMAIL_DRAFT", { ...TO, body: kind === "quote" ? "\nOn Dec 25, 2026 Dana wrote:\n> Question" : "", ...(kind === "file" && { attachment: { name: "terms.pdf" } }) });
  const message = it.mine.drafts.get(id)!;
  if (kind === "parts") it.mine.get(message)!.bytes = Buffer.from("Still thinking");
  assert.equal((await it.card(["a1"])).failed[0].error, HIS);
  const [{ saved_reply: { version } }] = await it.rows();
  await it.say({ type: "feed.send", replies: [{ item: it.item, text: YES, seen: ["a1"], over: version }] });
  assert.deepEqual([it.replies(), it.mine.drafts.get(id)], [[YES], message]);
});

for (const missing of ["last page", "draft id", "earlier revision"]) test(`Home: Keep this one cannot send on a read missing the ${missing}`, async (t) => {
  const it = await kay(t);
  const { id, message } = it.mine.run("GMAIL_CREATE_EMAIL_DRAFT", { ...TO, body: "Please wait." });
  assert.equal((await it.card(["a1"])).failed[0].error, HIS);
  const [{ saved_reply: { version } }] = await it.rows();
  const messages: Record<string, unknown>[] = [{ messageId: "a1", labelIds: ["INBOX"], sender: DANA }];
  if (missing === "draft id") messages.push({ labelIds: ["DRAFT"], messageText: "Please wait." });
  if (missing === "earlier revision") messages.push({ messageId: "d2", labelIds: ["DRAFT"], messageText: "", preview: { body: "" } });
  answering(t, { messages, ...(missing === "last page" && { nextPageToken: "more" }) });
  const result = await it.say({ type: "feed.send", replies: [{ item: it.item, text: YES, seen: ["a1"], over: version }] });
  assert.deepEqual([result.failed?.length, it.replies(), it.mine.drafts.get(id), it.composio.of("GMAIL_DELETE_DRAFT").length], [1, [], message.id, 0]);
});

test("Home: a new Gmail message under the same draft and words needs a new choice right away", async (t) => {
  const it = await kay(t);
  const args = { ...TO, body: "Reviewing" };
  const { id } = it.mine.run("GMAIL_CREATE_EMAIL_DRAFT", args);
  await it.card(["a1"]);
  const version = async () => (await it.rows())[0].saved_reply.version;
  const choose = (over: number) => it.say({ type: "feed.send", replies: [{ item: it.item, text: YES, seen: ["a1"], over }] });
  const before = await version();
  const { message } = it.mine.run("GMAIL_UPDATE_DRAFT", { ...args, draft_id: id });
  assert.equal((await choose(before)).failed[0].error, HIS);
  assert.deepEqual(it.replies(), []);
  const after = await version();
  assert.notEqual(after, before);
  await choose(after);
  assert.deepEqual([it.replies(), it.mine.drafts.get(id)], [[YES], message.id]);
});

test("Home: an agent's draft he never touched doesn't hold his reply five weeks later", async (t) => {
  const it = await kay(t);
  const desk = await it.inside.homeMailDesk();
  await desk.saveForAgent(work, { key: "k-agent-1", account: work, to: ["dana@acme.example"], subject: "Re: Contract", text: "From a bot", thread: "a" }, []);
  it.inside.feed.sql.exec("DELETE FROM feed_saved");
  await it.card(["a1"]);
  assert.deepEqual(it.replies(), [YES]);
});

const quoted = `${YES}\r\n\r\nOn Fri, Dec 25, 2026 at 9:12 AM UTC, Dana Wu <dana@acme.example> wrote:\r\n\r\n> Can you confirm the 60 day exit?\r\n>\r\n`;

async function savedYes(t: TestContext) {
  const it = await kay(t);
  const compose = { key: "compose-1", account: work, to: ["dana@acme.example"], subject: "Re: Contract", text: YES, thread: "a" };
  const { draft } = await it.say({ type: "mail.draft.save", compose, base: 0 });
  const [{ saved_reply: { version } }] = await it.rows();
  const original = it.mine.drafts.get(draft)!;
  const send = () => it.say({ type: "feed.send", replies: [{ item: it.item, text: YES, seen: ["a1"], saved: version, key: compose.key }] });
  return { ...it, compose, draft, original, version, send };
}

for (const kind of ["same", "replaced", "other words", "wrong target", "Cc", "Bcc"]) test(`Home: a name after a signature separator cannot authorize cleanup or a new revision (${kind})`, async (t) => {
  const it = await savedYes(t);
  const body = `${YES}\n--\n${kind === "other words" ? "Wait a moment" : it.mine.name}`;
  if (kind === "replaced") it.mine.run("GMAIL_UPDATE_DRAFT", { ...TO, draft_id: it.draft, body });
  else {
    const draft = it.mine.get(it.original)!;
    draft.text = body;
    if (kind === "wrong target") draft.to = "another@acme.example";
    if (kind === "Cc") draft.cc = "another@acme.example";
    if (kind === "Bcc") draft.bcc = "another@acme.example";
  }
  const revision = it.mine.drafts.get(it.draft);
  await it.send();
  const went = kind === "same";
  assert.deepEqual([it.replies(), it.mine.drafts.get(it.draft), it.composio.of("GMAIL_DELETE_DRAFT").length], [went ? [YES] : [], revision, 0]);
  assert.deepEqual(it.composio.of("GMAIL_REPLY_TO_THREAD").map(({ args }) => [args.recipient_email, args.message_body, args.include_signature]), went ? [[TO.recipient_email, YES, false]] : []);
  assert.equal(it.sent.filter((one) => one.type === "mail.replied").length, Number(went));
});

for (const [below, holds] of [["", false], ["\n\nAnd one more thing.", true]] as const) test(`Home: his reply with the email it answers quoted under it is still his reply${holds ? ", but not with words below that" : ""}`, async (t) => {
  const it = await savedYes(t);
  if (holds) it.mine.run("GMAIL_UPDATE_DRAFT", { ...TO, draft_id: it.draft, body: quoted + below });
  else it.mine.get(it.original)!.text = quoted;
  await it.send();
  assert.deepEqual([it.replies(), it.mine.drafts.size], holds ? [[], 1] : [[YES], 0]);
});

for (const mapping of ["missing", "missing after edit", "refreshed"]) {
  for (const [shape, body] of [["plain", YES], ["quoted", quoted], ["below", quoted + "\n\nAnd one more thing."]]) {
    test(`Home: a ${mapping} mapping cannot approve the saved reply (${shape})`, async (t) => {
      const it = await savedYes(t);
      if (mapping === "missing") it.mine.get(it.original)!.text = body;
      else it.mine.run("GMAIL_UPDATE_DRAFT", { ...TO, draft_id: it.draft, body });
      const revision = it.mine.drafts.get(it.draft)!;
      if (mapping !== "missing") assert.notEqual(revision, it.original);
      if (mapping === "refreshed") it.inside.feed.saved.made(it.draft, revision, "again");
      else it.inside.feed.sql.exec("DELETE FROM feed_made");
      const held = await it.send();
      assert.deepEqual([held.sent, held.failed[0].error, it.replies(), it.sent.filter((one) => one.type === "mail.replied")], [[], HIS, [], []]);
      assert.deepEqual([it.mine.drafts.get(it.draft), it.mine.get(revision)?.text, it.composio.of("GMAIL_DELETE_DRAFT").length, it.composio.of("GMAIL_UPDATE_DRAFT").length], [revision, body, 0, 0]);
      const [{ saved_reply: fresh }] = await it.rows();
      assert.ok(fresh.version > it.version);
      assert.equal(fresh.gmail, body);
      if (mapping !== "refreshed") assert.equal(it.inside.feed.sql.exec("SELECT * FROM feed_made").toArray().length, 0);
      await it.say({ type: "feed.send", replies: [{ item: it.item, text: YES, seen: ["a1"], over: fresh.version }] });
      assert.deepEqual([it.replies(), it.mine.drafts.get(it.draft)], [[YES], revision]);
    });
  }
}

test("Home: a tracked revision with unexpected words below the quote is not normalized", async (t) => {
  const it = await savedYes(t);
  it.mine.get(it.original)!.text = quoted + "\n\nAnd one more thing.";
  assert.equal((await it.send()).failed[0].error, HIS);
  assert.deepEqual([it.replies(), it.mine.drafts.get(it.draft)], [[], it.original]);
});

test("Mail: autosave needs fresh approval when the mapping is gone even on the same revision", async (t) => {
  const it = await savedYes(t);
  it.inside.feed.sql.exec("DELETE FROM feed_made");
  const save = (base: number) => it.say({ type: "mail.draft.save", compose: { ...it.compose, draft: it.draft, text: "Hold off." }, base });
  const { changed } = await save(it.version);
  assert.ok(changed.version > it.version);
  assert.deepEqual([it.mine.drafts.get(it.draft), it.composio.of("GMAIL_UPDATE_DRAFT").length, it.composio.of("GMAIL_DELETE_DRAFT").length], [it.original, 0, 0]);
  assert.equal((await it.rows())[0].saved_reply.gmail, YES);
  assert.equal((await save(changed.version)).type, "error");
  const { thread } = await it.say({ type: "mail.thread", account: work, thread: "a" });
  const current = thread.messages.find((one: any) => one.draft === it.draft);
  assert.deepEqual([current.id, current.text, it.composio.of("GMAIL_UPDATE_DRAFT").length], [it.original, YES, 0]);
  const compose = { ...it.compose, draft: it.draft, opened: current.id, text: "Hold off." };
  assert.equal((await it.say({ type: "mail.draft.save", compose, base: thread.saved })).draft, it.draft);
  assert.equal(it.mine.get(it.mine.drafts.get(it.draft)!)?.text, "Hold off.");
});

test("Home: a mapping lost during Send prevents cleanup, not the successful receipt", async (t) => {
  const it = await savedYes(t);
  it.composio.delay = async (tool) => { if (tool === "GMAIL_REPLY_TO_THREAD") it.inside.feed.sql.exec("DELETE FROM feed_made"); };
  const result = await it.send();
  assert.deepEqual([result.sent, it.replies(), it.mine.drafts.get(it.draft), it.composio.of("GMAIL_DELETE_DRAFT").length], [[it.item], [YES], it.original, 0]);
  assert.equal(it.sent.filter((one) => one.type === "mail.replied").length, 1);
});

test("Home: a sentence of his that only looks like the start of a quoted email holds his reply", async (t) => {
  const it = await kay(t);
  await it.say({ type: "mail.draft.save", compose: { key: "compose-1", account: work, to: ["dana@acme.example"], subject: "Re: Contract", text: YES, thread: "a" } });
  const [id] = it.mine.drafts.keys();
  it.mine.run("GMAIL_UPDATE_DRAFT", { ...TO, draft_id: id, body: `${YES}\n\nOn second thought no, please ignore what Sam wrote:\n> 60 days` });
  const [{ saved_reply: { version } }] = await it.rows();
  await it.say({ type: "feed.send", replies: [{ item: it.item, text: YES, seen: ["a1"], saved: version, key: "compose-1" }] });
  assert.deepEqual([it.replies(), it.mine.drafts.size], [[], 1]);
});
