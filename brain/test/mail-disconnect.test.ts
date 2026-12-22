import assert from "node:assert/strict";
import { test } from "node:test";
import { BotFollowups } from "../src/bot-followups.ts";
import { Feed, type Kept } from "../src/feed.ts";
import { MAIL_DAY_MS, type MailSource } from "../src/mail-source.ts";
import { memorySql } from "./sqlite.ts";

const now = Date.UTC(2026, 8, 1);
const mail = (key: string, wait?: Promise<void>): MailSource => ({
  app: "gmail", key: key.repeat(64), account: `account-${key}`, multi: true,
  async run(tool, args) {
    await wait;
    assert.equal(tool, "GMAIL_FETCH_EMAILS");
    if (String(args.query).startsWith("in:inbox")) return { messages: [] };
    const sent = String(args.query).startsWith("newer_than:");
    return { messages: [{
      messageId: sent ? "question" : "incoming", threadId: sent ? "out" : "in", subject: `Subject ${key}`,
      labelIds: [sent ? "SENT" : "INBOX"], sender: sent ? "me@example.test" : "Lee <lee@example.test>",
      to: "Support <support@example.test>", messageText: "Can you help me sign in?",
      messageTimestamp: new Date(now - 2 * MAIL_DAY_MS).toISOString(),
    }] };
  },
});
const inbox = (feed: Feed, sources: MailSource[]) =>
  feed.get(["gmail"], sources[0].run, undefined, "UTC", true, undefined, sources, undefined, false, true);

test("a disconnected provider's late Gmail feed and expanded scan cannot publish, persist or create follow-ups", async () => {
  const sql = memorySql();
  const feed = new Feed(sql, () => {}, () => now);
  const tracker = new BotFollowups(sql);
  const slow = Promise.withResolvers<void>();
  const sources = [mail("a", slow.promise)];
  const get = inbox(feed, sources);
  const scan = feed.scanMail(sources, undefined, true);
  feed.disconnect("gmail");
  tracker.disconnect("gmail");
  slow.resolve();
  const result = await get;
  await scan;
  const items = result.items.flatMap(({ id }) => feed.item(id, true) ?? []);
  tracker.observe({ enabled: true, sources, items, mail: feed.newMail(sources) });
  assert.deepEqual(tracker.list(sources), []);
  assert.deepEqual(result.items, []);
  assert.deepEqual(result.contacts, []);
  assert.deepEqual(feed.newMail(sources), []);
  assert.deepEqual(sql.exec("SELECT key FROM feed_cache").toArray(), []);
});

test("a cached Gmail result is retired even if it was ready before a connected sibling", async () => {
  const sql = memorySql();
  const feed = new Feed(sql, () => {}, () => now);
  const first = mail("a");
  const slow = Promise.withResolvers<void>();
  const second = mail("b", slow.promise);
  const warm = await inbox(feed, [first]);
  assert.equal(warm.items.length, 1);
  assert.equal(await feed.scanMail([first], undefined, true), false);
  const request = inbox(feed, [first, second]);
  feed.removeConnection("gmail", first.key);
  slow.resolve();
  const reply = await request;
  assert.deepEqual(reply.items.map(item => item.id), [`gmail:${second.key}:question`]);
  assert.ok(reply.contacts?.length && reply.contacts.every(row => row.id.startsWith(`gmail:${second.key}:`)));
  assert.deepEqual(feed.newMail([first]), []);
  assert.ok(feed.item(reply.items[0].id, true));
});

test("an inactive Gmail detail retires that mailbox's running feed read but keeps its drafts", async () => {
  const sql = memorySql();
  const feed = new Feed(sql, () => {}, () => now);
  const first = mail("a");
  const slow = Promise.withResolvers<void>();
  const second = mail("b", slow.promise);
  const warm = await inbox(feed, [first]);
  feed.keepDraft(feed.item(warm.items[0].id, true) as Kept, "Draft for a");
  const request = inbox(feed, [first, second]);
  feed.retireMailbox("gmail", first.key);
  slow.resolve();
  const reply = await request;
  assert.deepEqual(reply.items.map(item => item.id), [`gmail:${second.key}:question`]);
  assert.equal(feed.item(warm.items[0].id, true), undefined);
  assert.deepEqual(sql.exec("SELECT draft FROM feed_drafts").toArray().map(row => row.draft), ["Draft for a"]);
});

test("reconnecting does not join a retired read or let that read overwrite a new result", async () => {
  const feed = new Feed(memorySql(), () => {}, () => now);
  const slow = Promise.withResolvers<void>();
  const first = mail("a", slow.promise);
  const stale = inbox(feed, [first]);
  feed.retireMailbox("gmail", first.key);
  const fresh = inbox(feed, [{ ...first, run: async () => ({ messages: [] }) }]);
  slow.resolve();
  assert.deepEqual((await fresh).items, []);
  assert.deepEqual((await stale).items, []);
  assert.equal(feed.item(`gmail:${first.key}:question`, true), undefined);
});

test("a removal between inventory and observation invalidates automatic and manual tracking for just that scope", async () => {
  const sql = memorySql();
  const feed = new Feed(sql, () => {}, () => now);
  const tracker = new BotFollowups(sql);
  const current = feed.current();
  const sources = [mail("a"), mail("b")].map(source => ({ ...source, allowed: () => current(`gmail:${source.key}:`) }));
  const { items } = await inbox(feed, sources);
  const kept = items.map(({ id }) => feed.item(id, true) as Kept);
  const [first, second] = sources;
  feed.removeConnection("gmail", first.key);
  tracker.disconnect("gmail", first.key);
  tracker.observe({ enabled: true, sources, items: kept });
  assert.equal(tracker.track(kept.find(item => item.gmailAccount === first.account)!, sources), false);
  assert.deepEqual(tracker.list([mail("a"), mail("b")]).map(row => row.item), [`gmail:${second.key}:question`]);
  assert.equal(feed.item(`gmail:${first.key}:question`, true), undefined);
  assert.ok(feed.item(`gmail:${second.key}:question`, true));
});

test("a late Gmail detail cannot refill the cache or return a disconnected subject", async () => {
  const sql = memorySql();
  const feed = new Feed(sql, () => {}, () => now);
  const source = mail("a");
  const { items } = await inbox(feed, [source]);
  const slow = Promise.withResolvers<void>();
  const detail = feed.detail(feed.item(items[0].id, true)!, async () => {
    await slow.promise;
    return { messages: [] };
  });
  feed.removeConnection("gmail", source.key);
  slow.resolve();
  await assert.rejects(detail, /item has gone/);
  assert.deepEqual(sql.exec("SELECT key FROM feed_cache").toArray(), []);
});
