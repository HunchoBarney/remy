import assert from "node:assert/strict";
import { test } from "node:test";
import { World } from "../evals/world.ts";
import { Feed } from "../src/feed.ts";
import { memorySql } from "./sqlite.ts";

const NOW = Date.UTC(2026, 10, 25, 18);
const arrived = new Date(NOW - 30 * 60_000).toISOString();

test("Gmail Needs you checks the actual labels, sender and message headers before ranking", async () => {
  const message = (id: string, sender = `Lee <${id}@shop.test>`, labels = ["CATEGORY_PERSONAL"], subject = "An invoice for $40") => ({
    messageId: id, threadId: `thread-${id}`, sender, subject, labelIds: ["INBOX", "UNREAD", ...labels], messageTimestamp: arrived,
  });
  const primary = [
    message("person", "Lee <lee@shop.test>"), message("transaction", "billing@shop.test"),
    message("cars", "Cars.com <offers@cars.com>", ["CATEGORY_PERSONAL"], "Price drop! Claim your Tesla before it's gone — $2572"),
    message("kalshi", "Kalshi <member@kalshi.com>", ["CATEGORY_PERSONAL"], "Your $25 bonus is waiting, Karanvir"),
    message("listid"), message("bulk"), message("list"), message("auto"), message("failed"), message("missing"),
    message("no-reply", "NO-REPLY+orders@shop.test"), message("news", "news@shop.test"), message("marketing", "marketing@shop.test"),
    message("hello", "hello@email.shop.test"),
    ...["SOCIAL", "UPDATES", "FORUMS"].map((label) => message(label, undefined, [`CATEGORY_${label}`])),
    message("spam", "Lee <lee@shop.test>", ["SPAM", "CATEGORY_PROMOTIONS"]),
  ];
  const promoted = [
    message("known", "Lee <LEE@SHOP.TEST>", ["CATEGORY_PROMOTIONS"]),
    message("other", "Another Lee <other@shop.test>", ["CATEGORY_PROMOTIONS"]),
    message("known-list", "Lee <lee@shop.test>", ["CATEGORY_PROMOTIONS"]),
    message("known-social", "Lee <lee@shop.test>", ["CATEGORY_PROMOTIONS", "CATEGORY_SOCIAL"]),
  ];
  const metadataReads: string[] = [];
  const feed = new Feed(memorySql(), () => {}, () => NOW);
  const run = async (tool: string, args: Record<string, unknown>) => {
    if (tool === "GMAIL_FETCH_EMAILS") {
      const query = String(args.query);
      if (query.includes("category:promotions")) {
        assert.match(query, /from:"lee@shop\.test"/);
        return { messages: promoted };
      }
      if (query.startsWith("in:inbox")) return { messages: primary };
      return { messages: [
        { messageId: "out", labelIds: ["SENT"], to: "Lee <Lee@shop.test>", messageTimestamp: arrived },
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
    };
    const names = [["From", [...primary, ...promoted].find((item) => item.messageId === id)!.sender]];
    if (signals[id]) names.push(signals[id]);
    return { payload: { headers: names.map(([name, value]) => ({ name, value })) } };
  };
  const { items } = await feed.get(["gmail"], run, undefined, "UTC", true);
  assert.deepEqual(items.map((item) => item.id), ["gmail:person", "gmail:transaction", "gmail:known"]);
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
