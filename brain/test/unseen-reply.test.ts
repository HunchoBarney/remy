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
  const say = async (message: Record<string, unknown>) => {
    const id = String(++asked);
    await inside.webSocketMessage(ws as never, JSON.stringify({ id, ...message }));
    await settle();
    return sent.filter((answer) => answer.id === id).at(-1);
  };
  const writes = (id: string, from: string, text: string, more: Partial<FakeMessage> = {}) =>
    mine.add({ id, thread: "a", from, subject: "Contract", text, at: Date.now() - 1_000, labels: ["INBOX", "UNREAD"], ...more });
  writes("a1", DANA, "Can you confirm the 60 day exit?", { at: Date.now() - HOUR });
  const rows = async () => (await say({ type: "feed.get", mail: true })).mail.filter((one: any) => one.title === "Contract");
  const [{ id: item }] = await rows();
  return {
    composio, inside, item, logged, say, writes, rows,
    /** Home hears of new mail, as it does when Gmail tells it. */
    arrives: async (...message: Parameters<typeof writes>) => { writes(...message); inside.mailChanged("owner"); await settle(); },
    card: (seen?: string[], of = item, text = YES) => say({ type: "feed.send", replies: [{ item: of, text, ...(seen && { seen }) }] }),
    mail: async (key: string, shown?: string[], more: Record<string, unknown> = {}) => {
      const from = sent.length;
      await say({ type: "mail.send", compose: { key, account: work, to: ["dana@acme.example"], subject: "Re: Contract", text: YES, thread: "a", ...(shown && { shown }), ...more }, hold: 0 });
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
  const { writes, mail, reads, composio } = await kay(t);
  writes("a2", PRIYA, "Please hold off.");
  const before = reads();
  assert.equal((await mail("new-0001", undefined, { thread: undefined, subject: "Lunch" })).state, "sent");
  assert.equal(composio.of("GMAIL_SEND_EMAIL").length, 1);
  await mail("forward-0001", undefined, { thread: undefined, forward: "a1", subject: "Fwd: Contract" });
  assert.equal(composio.of("GMAIL_FORWARD_MESSAGE").length, 1);
  assert.equal(reads(), before);
  assert.equal((await mail("reply-0001")).state, "sent");
});

for (const where of ["Mail", "Home"] as const) {
  const send = ({ mail, card }: Awaited<ReturnType<typeof kay>>) => where === "Mail" ? mail("reply-0001", ["a1"]).then((one) => one.state) : card(["a1"]).then((one) => one.sent?.length ? "sent" : "failed");

  test(`${where}: his own newer message, and an unsent draft, don't hold his reply`, async (t) => {
    const it = await kay(t);
    it.writes("a2", "Kay <kay@work.example>", "One moment.", { labels: ["SENT"] });
    it.writes("a3", "Kay <kay@work.example>", "Not finished", { labels: ["DRAFT"] });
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
    ["an answer without its messages", () => ({ historyId: "7" })],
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
    assert.equal(await send(it), "sent");
    assert.deepEqual(it.replies(), [YES]);
    assert.equal(it.logged.some((line) => line.includes("gmail_thread_unproven")), !what.startsWith("messages"));
  });
}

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
