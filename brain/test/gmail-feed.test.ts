import assert from "node:assert/strict";
import { test } from "node:test";
import { World } from "../evals/world.ts";
import { Feed, type Kept, SOURCES } from "../src/feed.ts";
import { memorySql } from "./sqlite.ts";

const NOW = Date.UTC(2026, 10, 25, 18);
const arrived = new Date(NOW - 30 * 60_000).toISOString();

test("Gmail Needs you checks the actual labels, sender and message headers before ranking", async () => {
  const message = (id: string, sender = `Lee <${id}@shop.test>`, labels = ["CATEGORY_PERSONAL"], subject = "An invoice for $40") => ({
    messageId: id, threadId: `thread-${id}`, sender, subject, labelIds: ["INBOX", "UNREAD", ...labels], messageTimestamp: arrived,
  });
  const primary = [
    message("person", "Shah, Lee <lee@shop.test>"), message("transaction", "billing@shop.test"),
    message("cars", "Cars.com <offers@cars.com>", ["CATEGORY_PERSONAL"], "Price drop! Claim your Tesla before it's gone — $2572"),
    message("kalshi", "Kalshi <member@kalshi.com>", ["CATEGORY_PERSONAL"], "Your $25 bonus is waiting, Karanvir"),
    message("listid"), message("bulk"), message("list"), message("auto"), message("auto-no"), message("failed"), message("missing"), message("mismatch"),
    message("no-reply", "NO-REPLY+orders@shop.test"), message("news", "news@shop.test"), message("marketing", "marketing@shop.test"),
    message("hello", "hello@email.shop.test"),
    ...["SOCIAL", "UPDATES", "FORUMS"].map((label) => message(label, undefined, [`CATEGORY_${label}`])),
    message("spam", "Lee <lee@shop.test>", ["SPAM", "CATEGORY_PROMOTIONS"]),
  ];
  const promoted = [
    message("known", "Lee <LEE@SHOP.TEST>", ["CATEGORY_PROMOTIONS"]),
    message("known-array", "Sam <sam@shop.test>", ["CATEGORY_PROMOTIONS"]),
    message("other", "Another Lee <other@shop.test>", ["CATEGORY_PROMOTIONS"]),
    message("known-list", "Lee <lee@shop.test>", ["CATEGORY_PROMOTIONS"]),
    message("known-social", "Lee <lee@shop.test>", ["CATEGORY_PROMOTIONS", "CATEGORY_SOCIAL"]),
  ];
  const metadataReads: string[] = [];
  let promotionsQuery = "";
  const feed = new Feed(memorySql(), () => {}, () => NOW);
  const run = async (tool: string, args: Record<string, unknown>) => {
    if (tool === "GMAIL_FETCH_EMAILS") {
      const query = String(args.query);
      if (query.includes("category:promotions")) {
        promotionsQuery = query;
        return { messages: promoted };
      }
      if (query.startsWith("in:inbox")) return { messages: primary };
      return { messages: [
        { messageId: "out", labelIds: ["SENT"], to: '"Another Lee, other@shop.test" <ari@shop.test>, Lee <Lee@shop.test>', messageTimestamp: arrived },
        { messageId: "array", labelIds: ["SENT"], to: ["Ari <ari@shop.test>", "Sam <sam@shop.test>"], messageTimestamp: arrived },
        { messageId: "unsent", labelIds: ["DRAFT"], to: "Another Lee <other@shop.test>", messageTimestamp: arrived },
      ] };
    }
    assert.equal(tool, "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID");
    assert.equal(args.format, "metadata");
    const id = String(args.message_id);
    metadataReads.push(id);
    if (id === "failed") throw new Error("Gmail is unavailable");
    if (id === "missing") return {};
    const signals: Record<string, [string, string]> = {
      kalshi: ["lIsT-uNsUbScRiBe", ""], listid: ["List-Id", "<updates.shop.test>"],
      bulk: ["Precedence", " BULK "], list: ["Precedence", "list"],
      auto: ["Auto-Submitted", "auto-generated"], "known-list": ["List-Id", "<offers.shop.test>"],
      "auto-no": ["Auto-Submitted", "No; reason=manual"],
    };
    const names = [["From", id === "mismatch" ? "other@shop.test" : [...primary, ...promoted].find((item) => item.messageId === id)!.sender]];
    if (signals[id]) names.push(signals[id]);
    return { payload: { headers: names.map(([name, value]) => ({ name, value })) } };
  };
  const { items } = await feed.get(["gmail"], run, undefined, "UTC", true);
  assert.deepEqual(items.map((item) => item.id), ["gmail:person", "gmail:transaction", "gmail:auto-no", "gmail:known", "gmail:known-array"]);
  assert.match(promotionsQuery, /from:"lee@shop\.test"/);
  assert.match(promotionsQuery, /from:"sam@shop\.test"/);
  assert.doesNotMatch(promotionsQuery, /from:"other@shop\.test"/);
  assert.equal(items.find((item) => item.id === "gmail:transaction")?.chip, "$40");
  for (const id of ["cars", "kalshi", "known-list", "spam", "failed"]) assert.equal(feed.item(`gmail:${id}`), undefined);
  assert.ok(!metadataReads.includes("cars"), "a clear sender signal needs no metadata call");
});

test("the eval mailbox's promotions stay out of Needs you without dropping real correspondents", async (t) => {
  const world = new World(NOW);
  const apps = world.apps();
  const feed = new Feed(memorySql(), () => {}, () => NOW);
  const { items } = await feed.get(["gmail"], (tool, args) => apps.execute(tool, args), undefined, "UTC", true);
  const replies = items.filter((item) => item.kind === "reply");
  const promos = replies.filter((item) => /^(offers@|news@)|@kalshi\.com$/i.test(item.from?.handle ?? ""));
  const promoTags = promos.filter((item) => /^[$€£]/.test(item.chip ?? ""));
  t.diagnostic(`Gmail reply candidates: ${replies.length}; promos: ${promos.length}; promo money tags: ${promoTags.length}`);
  assert.deepEqual(promos, []);
  assert.ok(replies.some((item) => item.from?.handle === "priya.shah@acme.co"));
  assert.ok(replies.some((item) => item.from?.handle === "sam@ortiz.dev"));
});

test("Gmail keeps verified replies available and retries a transient metadata failure", async () => {
  let now = NOW;
  let attempts = 0;
  const sql = memorySql();
  const feed = () => new Feed(sql, () => {}, () => now);
  const sender = "Lee <lee@shop.test>";
  const run = async (tool: string, args: Record<string, unknown>) => {
    if (tool === "GMAIL_FETCH_EMAILS") {
      return { messages: String(args.query).startsWith("in:inbox") ? ["clear", "retry"].map((id) => ({
        messageId: id, threadId: `thread-${id}`, sender, messageTimestamp: arrived,
      })) : [] };
    }
    assert.equal(tool, "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID");
    if (args.message_id === "retry" && ++attempts === 1) throw new Error("Temporary connector outage");
    return { payload: { headers: [{ name: "From", value: sender }] } };
  };
  const first = feed();
  const seen = await first.get(["gmail"], run, undefined, "UTC", true);
  assert.deepEqual(seen.items.map((item) => item.id), ["gmail:clear"]);
  assert.deepEqual(seen.partial, ["gmail"]);
  assert.deepEqual(seen.failed, ["gmail"]);
  assert.ok(first.item("gmail:clear"));
  assert.equal(first.item("gmail:retry"), undefined);

  const woken = feed();
  const cached = await woken.get(["gmail"], run, undefined, "UTC", true);
  assert.deepEqual(cached.partial, ["gmail"]);
  assert.deepEqual(cached.failed, ["gmail"]);
  assert.equal(attempts, 1);
  now += 60_000;
  const recovered = await woken.get(["gmail"], run, undefined, "UTC", true);
  assert.deepEqual(recovered.items.map((item) => item.id), ["gmail:clear", "gmail:retry"]);
  assert.deepEqual(recovered.partial, []);
  assert.deepEqual(recovered.failed, []);
  assert.equal(attempts, 2);
});

test("whether a reply from Home went is told by the time Gmail gives its copy, in any form it comes in, and by nothing else", async () => {
  const pressed = 1_790_000_000_150;
  const item = { ref: { thread: "t1" }, from: { name: "Dana", handle: "dana@example.test" }, at: pressed - 60_000 } as unknown as Kept;
  const sent = (copy: object) => SOURCES.gmail.sent!(async (tool, args) => {
    const row = { messageId: "s1", threadId: "t1", labelIds: ["SENT"], to: "dana@example.test", messageText: "Yes", ...copy };
    if (tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID") return { messages: [row] };
    assert.equal(tool, "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID");
    assert.deepEqual(args, { message_id: "s1", format: "full" });
    return row;
  }, item, "Yes", pressed);
  for (const messageTimestamp of ["1790000000.650", 1_790_000_000, new Date(pressed + 500).toISOString()]) assert.equal((await sent({ messageTimestamp }))?.verified, true, String(messageTimestamp));
  // Nothing here says it's older, so he must not be able to send it a second time.
  for (const copy of [{}, { messageTimestamp: "" }, { internalDate: String(pressed + 500) }, { messageTimestamp: "", payload: { headers: [{ name: "Date", value: new Date(pressed + 5000).toUTCString() }] } }]) await assert.rejects(sent(copy), JSON.stringify(copy));
  for (const copy of [{ messageTimestamp: "946684800000" }, { messageTimestamp: 946_684_800_000 }, { internalDate: String(pressed - 600_000) }]) assert.equal(await sent(copy), undefined, JSON.stringify(copy));
});
