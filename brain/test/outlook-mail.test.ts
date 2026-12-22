import assert from "node:assert/strict";
import test from "node:test";
import type OpenAI from "openai";
import { buildAgent, Turn, type NodeLink } from "../src/agent.ts";
import { type AppAction, type Apps, ComposioApps } from "../src/apps.ts";
import { type Execute, Feed, HOME_MAIL_REFRESH_MS } from "../src/feed.ts";
import type { MailSource } from "../src/mail-source.ts";
import { OUTLOOK_MAIL_USER_PREFIX, OutlookLinks } from "../src/outlook-grants.ts";
import { SqlMemory } from "../src/memory.ts";
import { outlookMailDetail, readOutlookMail } from "../src/outlook-mail.ts";
import { memorySql } from "./sqlite.ts";

const now = Date.parse("2026-11-30T20:00:00Z");
const day = 86_400_000;
const person = (handle: string) => ({ emailAddress: { name: "Test Person", address: handle } });
const message = (id: string, age: number, extra = {}) => ({
  id, conversationId: `thread_${id}`, subject: "Test subject", bodyPreview: "Test preview",
  from: person("person@example.com"), toRecipients: [person("recipient@example.com")],
  receivedDateTime: new Date(now - age * day).toISOString(), sentDateTime: new Date(now - age * day).toISOString(),
  isRead: false, ...extra,
});

test("Outlook reads both read and unread mail across the 14-day window and follows opaque continuation tokens", async () => {
  const calls: Record<string, unknown>[] = [];
  const run: Execute = async (tool, args) => {
    assert.equal(tool, "OUTLOOK_LIST_MESSAGES");
    calls.push(args);
    if (args.folder === "archive") return { value: [message("archive-read", 12, { isRead: true })] };
    if (args.folder === "sentitems") return { value: [] };
    if (!args.page_token) return { response_data: { value: [] }, next_page_token: "opaque:next" };
    assert.equal(args.page_token, "opaque:next");
    return { value: [message("unread", 13), message("read", 14, { isRead: true }), message("old", 14.01),
      message("future", -1), message("invalid", 0.1, { receivedDateTime: "bad" }),
      message("marketing", 1, { internetMessageHeaders: [{ name: "List-Unsubscribe", value: "<https://example.com>" }] })] };
  };
  const result = await readOutlookMail(run, now);
  assert.equal(result.incomplete, undefined);
  assert.deepEqual(result.mail.map(({ id, canReply }) => [id, canReply]).sort(), [
    ["outlook:archive-read", true], ["outlook:read", true], ["outlook:unread", true],
  ]);
  assert.deepEqual(result.items.map(({ id, kind }) => [id, kind]), [["outlook:unread", "reply"]]);
  assert.equal(calls.length, 4);
  for (const call of calls) assert.match(String(call.filter), /2026-11-16T20:00:00.000Z.*2026-11-30T20:00:00.000Z/);
  assert.ok(calls.every((call) => !("is_read" in call) && call.user_id === "me"));
});

test("Outlook offers older unanswered sent mail, never a conversation with a newer reply", async () => {
  const run: Execute = async (_, { folder }) => ({ value: folder === "sentitems"
    ? [message("waiting", 8), message("sent-too-recent", 0.2), message("sent-answered", 8), message("sent-then-closed", 1, { conversationId: "thread-replied", bodyPreview: "Thanks, got it!" })]
    : folder === "inbox" ? [message("answered", 2, { conversationId: "thread_sent-answered", isRead: true }),
      message("received-then-replied", 3, { conversationId: "thread-replied" })] : [] });
  const result = await readOutlookMail(run, now);
  assert.deepEqual(result.items.map(({ id, kind }) => [id, kind]), [["outlook:waiting", "waiting"]]);
  assert.deepEqual(result.mail.map(({ id }) => id), ["outlook:answered"]);
});

test("the historical scan scopes older mail to bookings and flagged threads", async () => {
  const calls: Record<string, unknown>[] = [];
  const result = await readOutlookMail(async (_, args) => {
    calls.push(args);
    if (args.folder === "sentitems" && String(args.filter).includes("2026-06-03")) return { value: [
      message("old-answer", 20, { conversationId: "thread_old-replied" }),
    ] };
    if (!String(args.filter).includes("flag/flagStatus")) return { value: [] };
    if (args.folder === "archive") return { value: [
      message("old-booking", 50, { subject: "Flight booking", isRead: true, from: person("no-reply@example.com") }),
    ] };
    return { value: [
      message("old-replied", 30, { flag: { flagStatus: "flagged" } }),
      message("old-pending", 121, { flag: { flagStatus: "flagged" }, isRead: true }),
      message("old-unmatched", 30), message("too-old", 181, { subject: "Flight booking" }),
    ] };
  }, now, { olderDays: 180 });
  assert.deepEqual(result.mail.map(({ id, canReply }) => [id, canReply]).sort(), [
    ["outlook:old-booking", false], ["outlook:old-pending", true],
  ]);
  assert.deepEqual(calls.filter(({ filter }) => String(filter).includes("flag/flagStatus")).length, 2);
});

test("Outlook marks a broken or capped page incomplete and retains mail already read", async () => {
  let sent = 0;
  const result = await readOutlookMail(async (_, args) => {
    if (args.folder === "archive") throw new Error("fixture 403");
    if (args.folder === "inbox") return { value: [message("safe", 1)] };
    return { value: ++sent === 1 ? [message("not-verified", 8)] : [], next_page_token: "repeated" };
  }, now);
  assert.equal(sent, 2);
  assert.equal(result.incomplete, true);
  assert.deepEqual(result.items, []);
  assert.deepEqual(result.mail.map(({ id, canReply }) => [id, canReply]), [["outlook:safe", false]]);
});

test("Outlook detail reads the exact message in the mailbox, using plain text and vetted links only", async () => {
  const snapshot = await readOutlookMail(async (_, args) => ({ value: args.folder === "inbox"
    ? [message("A+test/=", 1, { webLink: "https://outlook.office.com.evil.example/message" })] : [] }), now);
  const [item] = snapshot.items;
  assert.equal(item.url, undefined);
  const run: Execute = async (tool, args) => {
    assert.equal(tool, "OUTLOOK_GET_MESSAGE");
    assert.equal(args.user_id, "me");
    assert.equal(args.message_id, "A+test/=");
    return { response_data: message("A+test/=", 1, { body: { contentType: "html", content: "<a>not trusted</a>" },
      webLink: "https://outlook.live.com/mail/0/inbox/id/synthetic" }) };
  };
  const detail = await outlookMailDetail(run, item);
  assert.equal(detail.thread?.[0].text, "Test preview");
  assert.equal(detail.thread?.[0].url, "https://outlook.live.com/mail/0/inbox/id/synthetic");
  await assert.rejects(outlookMailDetail(async () => message("wrong-message", 1), item), /didn’t return that message/);
});

test("an Outlook offer can expose only the prevalidated message and cannot send or write a calendar", async () => {
  const called: AppAction[] = [];
  const apps = {
    appOf: async () => ({ slug: "outlook", name: "Outlook" }),
    run: async (action: AppAction) => { called.push(action); return { ok: true, text: "Test message" }; },
  } as unknown as Apps;
  const node = { device: "Mac", tools: [], status() {}, call: async () => { throw new Error("must not dispatch a native calendar write"); } } as NodeLink;
  const turn = new Turn(node, "Preview the reply", undefined, { app: "outlook", kind: "draft_reply",
    message: "A+test/=", thread: "thread", account: "test-mailbox", label: "Draft reply" });
  let stillLinked = true;
  turn.outlookSource = { content: { subject: "Fixture", text: "Test message" }, fingerprint: "fixture", stillLinked: () => stillLinked };
  const agent = buildAgent({} as OpenAI, "m", turn, {}, "UTC", new SqlMemory(memorySql()), apps);
  const tool = agent.tools.find((tool) => tool.name === "apps") as any;
  const invoke = (name: string, message_id: string) => tool.invoke({}, JSON.stringify({
    action: "run", tool: name, arguments: { message_id, user_id: "somebody@example.com", account: "other" },
  }));
  for (const command of ["GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", "OUTLOOK_LIST_MESSAGES", "OUTLOOK_SEND_EMAIL"]) {
    assert.match(await invoke(command, "A+test/="), /isn't available/);
  }
  assert.match(await invoke("OUTLOOK_GET_MESSAGE", "wrong"), /isn't available/);
  assert.match(await invoke("OUTLOOK_GET_MESSAGE", "A+test/="), /Test message/);
  assert.equal((await turn.call("new_event", {}, "Write calendar")).ok, false);
  assert.deepEqual(called, []);
  stillLinked = false;
  assert.match(await invoke("OUTLOOK_GET_MESSAGE", "A+test/="), /no longer available/);

  const preview = new Turn(node, "Preview event", undefined, { ...turn.mailScope!, kind: "calendar" });
  preview.outlookSource = { content: { subject: "Fixture", text: "Test preview" }, fingerprint: "fixture", stillLinked: () => true };
  const tools = buildAgent({} as OpenAI, "m", preview, {}, "UTC", new SqlMemory(memorySql()), apps).tools;
  const invokeFrom = (name: string, args: object) => (tools.find((entry) => entry.name === name) as any).invoke({}, JSON.stringify(args));
  assert.match(await invokeFrom("apps", { action: "run", tool: "GOOGLECALENDAR_CREATE_EVENT" }), /isn't available/);
  assert.match(await invokeFrom("apps", { action: "run", tool: "OUTLOOK_CREATE_EVENT" }), /isn't available/);
  assert.match(await invokeFrom("calendar", { action: "add", title: "Fixture" }), /No event was saved/);
  assert.deepEqual(called, []);
});

test("Outlook onboarding links the chosen OAuth config, home, and callback attempt without creating defaults", async () => {
  let requests = 0;
  const fetcher: typeof fetch = async (input, init) => {
    requests++;
    assert.equal(new URL(String(input)).pathname, "/api/v3.1/connected_accounts/link");
    assert.equal(init?.method, "POST");
    const request = JSON.parse(String(init?.body));
    assert.equal(request.user_id, OUTLOOK_MAIL_USER_PREFIX + "fixture-home");
    assert.equal(request.auth_config_id, "ac_managed_outlook");
    const query = new URL(request.callback_url).searchParams;
    assert.equal(query.get("home"), "fixture-home");
    assert.equal(query.get("app"), "outlook");
    assert.equal(query.get("attempt"), "server-generated-attempt");
    return Response.json({ redirect_url: "https://composio.example/connect", connected_account_id: "ca_fixture" });
  };
  const apps = new ComposioApps("fixture-key", OUTLOOK_MAIL_USER_PREFIX + "fixture-home", { get: async () => "session-unused", put: async () => {} }, fetcher,
    "https://remy.example/v1/apps/connected?home=fixture-home&key=fixture-return");
  assert.deepEqual(await apps.connectOutlookMail("ac_managed_outlook", "server-generated-attempt"),
    { url: "https://composio.example/connect", account: "ca_fixture" });
  assert.equal(requests, 1);
});

test("Outlook Home and suggestions share one cached scan, partitioned by active mailbox and refreshed on the mail cadence", async () => {
  let clock = now;
  let inboxReads = 0;
  let received = "same-id";
  const feed = new Feed(memorySql(), () => {}, () => clock);
  const source = (id: string): MailSource => ({
    app: "outlook", account: id, key: id.repeat(64), multi: true,
    run: async (_, args) => {
      if (args.folder !== "inbox" || String(args.filter).includes("flag/flagStatus")) return { value: [] };
      inboxReads++;
      return { value: [message(received, 1, { subject: `Only in ${id}`, webLink: "https://outlook.live.com/mail/inbox/id/fixture" })] };
    },
  });
  const first = source("a"), second = source("b");
  const noDefault: Execute = async () => { throw new Error("Outlook must never use the default session"); };
  const show = (sources: MailSource[]) => feed.get(["outlook"], noDefault, undefined, "UTC", true, undefined, sources);

  assert.deepEqual((await show([])).items, []);
  assert.deepEqual((await show([first, second])).items.map(({ app, title, url }) => [app, title, url]), [
    ["outlook", "Only in a", undefined], ["outlook", "Only in b", undefined],
  ]);
  assert.equal(await feed.scanMail([first, second]), false);
  assert.equal(inboxReads, 2);
  assert.deepEqual(feed.newMail([second]).map(({ id, account, subject }) => [id, account, subject]), [
    [`outlook:${second.key}:same-id`, "b", "Only in b"],
  ]);
  received = "new-mail";
  clock += HOME_MAIL_REFRESH_MS + 1;
  assert.equal(await feed.scanMail([second]), false);
  assert.equal(inboxReads, 3);
  assert.deepEqual((await show([second])).items.map(({ id }) => id), [`outlook:${second.key}:new-mail`]);
});

test("an Outlook link is retired in the same step that clears, removes or replaces it, and only then", () => {
  const sql = memorySql();
  const retired: string[] = [];
  const links: OutlookLinks = new OutlookLinks(sql, (id) => { assert.equal(links.get(id), undefined); retired.push(id); });
  const identity = { audience: "a", issuer: "i", tenant: "t", principal: "p", generation: "g" };
  const connect = (linkId: string, account: string, done = true) => {
    const pending = { user: "u", config: "c", project: "m", account, attempt: `try-${linkId}`, linkId, audience: "a", started: 1, keys: { genericFingerprint: "g", mailFingerprint: "m" } };
    links.begin(pending.attempt);
    assert.ok(links.ready(pending));
    links.finish(pending.attempt, done ? pending : undefined, done ? identity : undefined);
    return retired.splice(0);
  };
  assert.deepEqual(connect("one", "ca_1"), []);
  assert.deepEqual(connect("two", "ca_2"), []);
  assert.deepEqual(connect("failed", "ca_1", false), []);
  assert.deepEqual(connect("three", "ca_1"), ["one"]);
  assert.equal(links.remove("two", "ca_1"), false);
  assert.deepEqual(retired.splice(0), []);
  assert.equal(links.remove("two", "ca_2"), true);
  assert.deepEqual(retired.splice(0), ["two"]);
  connect("four", "ca_4");
  links.clear();
  assert.deepEqual(retired.sort(), ["four", "three"]);
});

test("a cancelled Outlook scan cannot cache a late mailbox response", async () => {
  const feed = new Feed(memorySql(), () => {}, () => now);
  const stop = new AbortController();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const source: MailSource = { app: "outlook", account: "a", key: "a".repeat(64), multi: false,
    run: async (_, args) => {
      if (args.folder !== "inbox" || String(args.filter).includes("flag/flagStatus")) return { value: [] };
      started.resolve();
      await release.promise;
      return { value: [message("late", 1)] };
    },
  };
  const scan = feed.scanMail([source], stop.signal);
  await started.promise;
  stop.abort();
  release.resolve();
  assert.equal(await scan, true);
  assert.equal(feed.mailScanState([source]).incomplete, false);
  assert.equal(await feed.scanMail([source]), false);
  assert.deepEqual(feed.newMail([source]).map(({ id }) => id), [`outlook:${source.key}:late`]);
});

test("a revoked Outlook mailbox cannot publish or cache the successful parts of an in-flight feed read", async () => {
  const sql = memorySql();
  const feed = new Feed(sql, () => {}, () => now);
  const inbox = Promise.withResolvers<void>();
  const archive = Promise.withResolvers<void>();
  let linked = true;
  const source: MailSource = { app: "outlook", account: "a", key: "a".repeat(64), multi: false, allowed: () => linked,
    run: async (_, args) => {
      if (args.folder === "archive") await archive.promise;
      if (args.folder !== "inbox") return { value: [] };
      inbox.resolve();
      return { value: [message("already-read", 1)] };
    },
  };
  const loading = feed.get(["outlook"], source.run, undefined, "UTC", true, undefined, [source]);
  await inbox.promise;
  linked = false;
  archive.resolve();
  assert.deepEqual((await loading).items, []);
  assert.deepEqual(sql.exec("SELECT key FROM feed_cache").toArray(), []);
});
