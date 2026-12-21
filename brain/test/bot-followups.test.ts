import assert from "node:assert/strict";
import { test } from "node:test";
import { BotFollowups } from "../src/bot-followups.ts";
import { Feed, type Kept } from "../src/feed.ts";
import { type IncomingMail, MAIL_DAY_MS, type MailSource } from "../src/mail-source.ts";
import { memorySql } from "./sqlite.ts";

const sent = Date.UTC(2026, 7, 22);
const gmail: MailSource = {
  app: "gmail", key: "a".repeat(64), account: "private-account", multi: false,
  run: async () => assert.fail("the tracker must not call a connector"),
};
const outlook: MailSource = { ...gmail, app: "outlook", account: "other-account" };
const sources = [gmail, outlook];
const support = { name: "Help Desk", handle: "support@example.test" };
const waiting = (source = gmail, message = "one", thread = "case"): Kept => ({
  id: `${source.app}:${source.key}:${message}`, app: source.app!, kind: "waiting", from: support,
  title: "Login issue", snippet: "I still can't sign in.", at: sent, sent_at: sent, ref: { message, thread },
  ...(source.app === "outlook" ? { outlookAccount: source.account } : { gmailAccount: source.account }),
});
const reply: IncomingMail = {
  id: `gmail:${gmail.key}:two`, account: gmail.account, thread: "case", subject: "Re: Login issue",
  text: "We're investigating your support request.", from: support, at: sent + MAIL_DAY_MS, canReply: false,
};

test("an opted-in support case survives the real Gmail waiting window, empty scans and restart", async () => {
  const sql = memorySql();
  let now = sent + 2 * MAIL_DAY_MS;
  const run: MailSource["run"] = async (tool, args) => {
    assert.equal(tool, "GMAIL_FETCH_EMAILS");
    return { messages: String(args.query).includes("in:sent") ? [{
      messageId: "one", threadId: "case", subject: "Login issue", messageText: "Can you help me sign in?",
      messageTimestamp: new Date(sent).toISOString(), labelIds: ["SENT"], to: "Help Desk <support@example.test>", sender: "me@example.test",
    }] : [] };
  };
  const feed = new Feed(sql, () => {}, () => now);
  const scan = async () => {
    const { items } = await feed.get(["gmail"], run, undefined, "UTC", true, undefined, [{ ...gmail, run }]);
    return items.filter((item) => item.kind === "waiting").map((item) => feed.item(item.id, true)!);
  };
  const items = await scan();
  assert.equal(items.length, 1);
  const tracker = new BotFollowups(sql);
  tracker.observe({ sources, items });
  tracker.observe({ enabled: false, sources, items });
  assert.deepEqual(tracker.list(sources), []);
  tracker.observe({ enabled: true, sources, items });
  const [saved] = tracker.list(sources);
  assert.equal(saved.item, waiting().id);
  assert.equal(saved.at, sent);
  assert.equal(saved.title, "Login issue");
  assert.match(saved.detail, /Help Desk/);
  assert.doesNotMatch(JSON.stringify(saved), /private-account|sign in|support@example/);
  now += 56 * MAIL_DAY_MS;
  const restarted = new BotFollowups(sql);
  const later = await scan();
  assert.deepEqual(later, []);
  restarted.observe({ enabled: true, sources, items: later });
  assert.deepEqual(restarted.list(sources), [saved]);
});

test("match explicit asks and support progress, not FYIs, quoted messages, bulk, closers or unrelated apps", () => {
  const tracker = new BotFollowups(memorySql());
  const ask = { ...waiting(gmail, "ask", "budget"), from: { name: "Sam", handle: "sam@example.test" },
    title: "Budget", snippet: "Could you confirm the revised estimate?" };
  tracker.observe({ enabled: true, sources, items: [
    ask, { ...waiting(), app: "slack" }, { ...waiting(), id: "gmail:legacy" }, { ...waiting(), gmailAccount: "wrong" },
    { ...waiting(), kind: "promised" }, { ...waiting(), title: "All fixed", snippet: "Thank you!" },
    { ...waiting(), title: "FYI", snippet: "Shared for reference. On Monday wrote: Could you confirm?" },
  ], mail: [
    { ...reply, text: "Your support request is closed." },
    { ...reply, from: { name: "News", handle: "news@example.test" }, labels: ["CATEGORY_PROMOTIONS"] },
    { ...reply, text: "Are you interested in a free trial?" },
  ] });
  assert.deepEqual(tracker.list(sources).map((row) => row.item), [ask.id]);
  tracker.observe({ enabled: true, sources, mail: [reply] });
  assert.deepEqual(tracker.list(sources).map((row) => row.item), [reply.id, ask.id]);
});

test("a newer reply updates the same case; resolution survives replays, and a fresh ask can start again", () => {
  const sql = memorySql();
  const tracker = new BotFollowups(sql);
  const items = [waiting()];
  tracker.observe({ enabled: true, sources, items });
  const [old] = tracker.list(sources);
  const update = { ...reply, text: "Try signing in again." };
  tracker.observe({ enabled: true, sources, mail: [update], items });
  const [current] = tracker.list(sources);
  assert.equal(current.item, reply.id);
  assert.equal(tracker.resolve(old.id, sources), false);
  assert.equal(tracker.resolve(current.id, [outlook]), false);
  assert.equal(tracker.resolve(current.id, sources), true);
  assert.equal(tracker.resolve(current.id, sources), false);
  const restarted = new BotFollowups(sql);
  restarted.observe({ enabled: true, sources, items, mail: [reply, { ...reply, at: reply.at + 1 }] });
  assert.equal(restarted.track(reply, sources), false);
  assert.deepEqual(restarted.list(sources), []);
  const fresh = { ...waiting(gmail, "three"), at: reply.at + MAIL_DAY_MS };
  restarted.observe({ enabled: true, sources, items: [fresh, waiting(), fresh], mail: [reply] });
  const [reopened] = restarted.list(sources);
  assert.equal(reopened.item, fresh.id);
  assert.equal(restarted.resolve(current.id, sources), false);
  assert.deepEqual(restarted.list(sources), [reopened]);
});

test("manual tracking is scoped to the connected account, provider and home; removal forgets only that scope", () => {
  const sql = memorySql();
  const tracker = new BotFollowups(sql);
  const second = { ...gmail, account: "second", key: "b".repeat(64) };
  const active = [...sources, second];
  const plain = { ...reply, text: "For reference." };
  assert.equal(tracker.track(plain, [second]), false);
  assert.equal(tracker.track({ ...plain, account: second.account }, active), false);
  assert.equal(tracker.track({ ...waiting(), app: "slack" }, active), false);
  assert.equal(tracker.track(plain, active), true);
  assert.equal(tracker.track(plain, active), true);
  assert.equal(tracker.track(waiting(outlook, "msg==", "case"), active), true);
  assert.equal(tracker.track(waiting(second), active), true);
  assert.equal(tracker.list(active).length, 3);
  assert.deepEqual(new BotFollowups(memorySql()).list(active), []);
  assert.deepEqual(tracker.list([]), []);
  assert.deepEqual(tracker.list([{ ...gmail, allowed: () => false }]), []);
  assert.deepEqual(tracker.list([second]).map((row) => row.item), [waiting(second).id]);
  tracker.disconnect("gmail", gmail.key);
  assert.deepEqual(tracker.list([gmail]), []);
  assert.equal(tracker.list(active).length, 2);
  tracker.disconnect("outlook");
  assert.deepEqual(tracker.list(active).map((row) => row.item), [waiting(second).id]);
});
