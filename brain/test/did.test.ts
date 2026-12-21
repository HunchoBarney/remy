import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { Core } from "../src/core/core.ts";
import { acted, because, botRan, connected, coreEnded, type Did, DID_DAYS, DID_ROWS, DidLog, drafted, onDevice, plain, ranFor, removed, replied, told } from "../src/did.ts";
import { fakeComposio, type FakeAccount } from "./fake-composio.ts";
import { memorySql } from "./sqlite.ts";

registerHooks({
  resolve: (specifier, context, next) => specifier === "cloudflare:workers"
    ? { url: "data:text/javascript,export class DurableObject { constructor(ctx,env){this.ctx=ctx;this.env=env} } export class WorkerEntrypoint {}", shortCircuit: true }
    : next(specifier, context),
});
const { Home } = await import("../src/index.ts");

const HOUR = 3_600_000;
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
      const say = async (message: Record<string, unknown>) => {
        await instance.webSocketMessage(ws as never, JSON.stringify(message));
        while (work.size) await Promise.all(work);
        return sent.find((one) => one.id === message.id);
      };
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
  assert.equal(rows[0].why, "You asked: “Plan the review”");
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

const log = (options: ConstructorParameters<typeof DidLog>[1] = {}) => {
  let now = 1_000 * DAY;
  const pushed: { items: Did[]; gone: string[] }[] = [];
  const record = new DidLog(memorySql(), { now: () => now, changed: (items, gone) => pushed.push({ items, gone }), ...options });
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

test("removing an account takes its names, titles and links out, and leaves the other account's", () => {
  const { record, tick, rows } = log();
  const item = (account: string) => ({ id: `gmail:${hash(account)}:m1`, app: "gmail", kind: "reply", from: { name: "Dana Wu" }, title: "Kitchen quote", url: "https://mail.google.com/x", at: 1 });
  record.record(replied("one", item("gone"), "done"));
  tick(1);
  record.record(replied("two", item("kept"), "done"));
  tick(1);
  record.record(drafted(item("gone"), false));
  tick(1);
  record.record(acted("three", { tool: "GMAIL_SEND_EMAIL", arguments: { recipient_email: "dana@example.test", subject: "Kitchen quote" } }, { slug: "gmail", name: "Gmail" }, { ok: true })!);
  record.forgetAccount("gmail", hash("gone"));
  record.account(removed("gmail", "gone"));
  const text = JSON.stringify(rows().filter(({ id }) => id !== "two"));
  assert.doesNotMatch(text, /Dana|dana|Kitchen|https:/);
  assert.deepEqual(rows().map((row) => row.text), ["Removed Gmail", "Sent an email", "Drafted a reply", "Sent your reply to Dana Wu", "Sent a reply"]);
});

test("an account that comes, goes and comes back has a row for each", () => {
  const { record, tick, rows } = log();
  const hear = (entry: Parameters<DidLog["account"]>[0]) => { tick(1); record.account(entry); };
  hear(connected("gmail", "k", "h", "me@example.test"));
  hear(connected("gmail", "k", "h"));
  hear(removed("gmail"));
  hear(removed("gmail"));
  hear(connected("gmail", "k", "h"));
  assert.deepEqual(rows().map(({ text, about }) => [text, about]), [["Connected Gmail", undefined], ["Removed Gmail", undefined], ["Connected Gmail", "me@example.test"]]);
});

test("no line carries a message, a code or an amount", () => {
  assert.equal(plain("Your security code is 482913"), "Your security code is …");
  assert.equal(plain("Invoice for $1,240.50\ndue"), "Invoice for … due");
  assert.equal(because("Text mom that the alarm code is 1234"), "You asked Remy to.");
  assert.equal(because("Add dentist on Friday"), "You asked: “Add dentist on Friday”");
  assert.equal(because("Add dentist on Friday", true), "You asked Remy to.");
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

test("what failed or can't be confirmed never reads as done", () => {
  assert.equal(told("Added “Dentist” to Remy", "failed"), "Couldn't add “Dentist” to Remy");
  assert.equal(told("Checked off “Milk”", "unconfirmed"), "Tried to check off “Milk”, but couldn't confirm it");
  const app = { slug: "linear", name: "Linear" };
  const issue = { tool: "LINEAR_CREATE_LINEAR_ISSUE", arguments: { title: "Fix login" } };
  assert.deepEqual([acted("a", issue, app, { ok: true })!.text, acted("b", issue, app, { ok: false })!.text, acted("c", issue, app, { ok: false, unsure: true })!.state],
    ["Created the issue “Fix login” in Linear", "Couldn't create the issue “Fix login” in Linear", "unconfirmed"]);
  assert.equal(onDevice("r", "messages_send", { chat: "Mom" }, { ok: false, error: "Send it to Mom?" }), undefined);
  assert.equal(ranFor("r", "open the notes and sort them", false, "failed").text, "Didn't finish “open the notes and sort them”");
  assert.equal(botRan(undefined, { id: "1", bot: "x", state: "failed", request: "Sort it" } as never).text, "A bot didn't finish its run");
});

test("with the core on, a bot's run and Remy's work on an issue are rows once they end, and a chat answer isn't", () => {
  const db = new DatabaseSync(":memory:");
  const sql = { exec: (query: string, ...bindings: any[]) => { const rows = db.prepare(query).all(...bindings) as Record<string, unknown>[]; return { toArray: () => rows }; } };
  const core = new Core(sql, (work) => work(), () => []);
  const { record, rows } = log();
  core.heard = (changed) => { for (const entry of coreEnded(changed, core.store)) record.record(entry); };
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
    ["bot", "Coder", "Coder finished “Fix login”", "done", "You asked Remy to.", "Fix the login loop"],
    ["remy", undefined, "Didn't finish “Login loop”", "failed", "The checks never passed.", issue],
  ].sort());
  assert.deepEqual(rows().find(({ state }) => state === "done")!.item, { kind: "pull_request", title: "Fix the login loop", url: "https://github.com/o/r/pull/7" });
});
