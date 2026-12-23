import assert from "node:assert/strict";
import { test } from "node:test";
import { arrange, Feed, why } from "../src/feed.ts";
import { type Extract, PROMISE_READS_PER_DAY, Promises } from "../src/promises.ts";
import { memorySql } from "./sqlite.ts";

const TZ = "America/Los_Angeles";
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
/** Wednesday 2026-11-25, 10:00 in Los Angeles. */
const WED = Date.parse("2026-11-25T18:00:00Z");
const FRI = WED + 2 * DAY;

const sent = (id: string, thread: string, at: number, text: string, to = "Sam Lee <sam@example.com>") =>
  ({ messageId: id, threadId: thread, messageTimestamp: new Date(at).toISOString(), to, subject: "Q4", messageText: text, labelIds: ["SENT"] });

function gmail(messages: unknown[]) {
  const calls: { tool: string; args: any }[] = [];
  const run = async (tool: string, args: any) => {
    calls.push({ tool, args });
    if (tool === "GMAIL_FETCH_EMAILS" && String(args.query).startsWith("in:sent")) return { messages };
    return { messages: [] };
  };
  return { run, calls };
}

/** A model that finds "deck" promises due Friday and nothing else, counting what it read. */
function model() {
  const read: string[][] = [];
  const extract: Extract = async (said) => {
    read.push(said.map((one) => one.text));
    return said.map((one) => (/deck/.test(one.text) ? { promise: "Send Sam the Q4 deck", due: "2026-11-27" } : null));
  };
  return { extract, read };
}

const cache = async (_: string, find: () => Promise<string>) => find();

test("a promise he made in Gmail reaches the feed on its day, as something for whoever he promised, and not before", async () => {
  const { run } = gmail([sent("m1", "t1", WED - 2 * HOUR, "Sounds good, I'll send the deck Friday.\n\nOn Tue, Sam wrote:\n> can you send it?")]);
  const { extract, read } = model();
  let now = WED;
  const promises = new Promises(memorySql(), () => now);
  assert.deepEqual(await promises.items("gmail", run, extract, TZ, cache), []);
  now = FRI + 2 * HOUR;
  const [item] = await promises.items("gmail", run, extract, TZ, cache);
  assert.deepEqual({ ...item, due_at: new Date(item.due_at!).toISOString() }, {
    id: "gmail:promise:m1", app: "gmail", kind: "promised", from: { name: "Sam Lee", handle: "sam@example.com", id: "sam@example.com" },
    title: "Send Sam the Q4 deck", snippet: "You: “Sounds good, I'll send the deck Friday.”", at: WED - 2 * HOUR, sent_at: WED - 2 * HOUR,
    due_at: "2026-11-28T07:59:59.000Z", url: "https://mail.google.com/mail/u/0/#sent/t1", ref: { message: "m1", thread: "t1" },
  });
  assert.deepEqual(read, [["Sounds good, I'll send the deck Friday."]]);
  now = FRI + 4 * DAY;
  assert.deepEqual(await promises.items("gmail", run, extract, TZ, cache), []);
});

test("only his latest message in a thread can still be owed, and a message with no promise in its words is never read", async () => {
  const { run } = gmail([
    sent("m1", "t1", WED - 3 * HOUR, "I'll send the deck Friday."),
    sent("m2", "t1", WED - HOUR, "Here it is, attached."),
    sent("m3", "t2", WED - HOUR, "Thanks for lunch!"),
    sent("m4", "t3", WED - HOUR, "I'll send the deck Friday.", "Kim <kim@example.com>"),
    { ...sent("m5", "t3", WED, "I'll send a different deck Monday."), labelIds: ["DRAFT", "SENT"] },
  ]);
  const { extract, read } = model();
  const promises = new Promises(memorySql(), () => FRI);
  const items = await promises.items("gmail", run, extract, TZ, cache);
  assert.deepEqual(items.map((item) => item.id), ["gmail:promise:m4"]);
  assert.deepEqual(read, [["I'll send the deck Friday."]]);
});

test("the model read is bounded: each message is read once, and at most the day's allowance, in small batches", async () => {
  const messages = Array.from({ length: PROMISE_READS_PER_DAY + 10 }, (_, n) => sent("m" + n, "t" + n, WED - n * 60_000, "I'll look at it " + n));
  const { run } = gmail(messages);
  const { extract, read } = model();
  let now = WED;
  const promises = new Promises(memorySql(), () => now);
  await promises.items("gmail", run, extract, TZ, cache);
  await promises.items("gmail", run, extract, TZ, cache);
  assert.equal(read.flat().length, PROMISE_READS_PER_DAY);
  assert.ok(read.every((batch) => batch.length <= 15));
  assert.equal(read[0][0], "I'll look at it 0");
  now = WED + DAY;
  await promises.items("gmail", run, extract, TZ, cache);
  assert.equal(read.flat().length, PROMISE_READS_PER_DAY + 10);
  assert.equal(new Set(read.flat()).size, PROMISE_READS_PER_DAY + 10);
});

test("a promise he made in Slack is found in what he posted, one per thread, and answered in its own thread", async () => {
  const runs: any[] = [];
  const run = async (tool: string, args: any) => {
    runs.push({ tool, args });
    if (tool === "SLACK_WHO_AM_I") return { data: { user_id: "UME" } };
    return { messages: { matches: [
      { ts: String((WED - 2 * HOUR) / 1000), user: "UME", text: "I'll send the deck today", channel: { id: "C1", name: "eng" }, permalink: "https://acme.slack.com/archives/C1/p2?thread_ts=111.000&cid=C1" },
      { ts: String((WED - HOUR) / 1000), user: "UME", text: "<@U2> yep, I'll send the deck today", channel: { id: "C1", name: "eng" }, permalink: "https://acme.slack.com/archives/C1/p1?thread_ts=111.000&cid=C1" },
      { ts: String((WED - HOUR) / 1000), user: "UME", text: "Thanks all, see you at lunch", channel: { id: "C2", name: "random" }, permalink: "https://acme.slack.com/archives/C2/p3" },
    ] } };
  };
  const read: string[] = [];
  const extract: Extract = async (said) => (read.push(...said.map((one) => one.text)), said.map(() => ({ promise: "Send the team the deck", due: "2026-11-25" })));
  const [item, ...rest] = await new Promises(memorySql(), () => WED).items("slack", run, extract, TZ, cache);
  assert.equal(rest.length, 0);
  assert.deepEqual(read, ["@someone yep, I'll send the deck today"]);
  assert.equal(runs.find((one) => one.tool === "SLACK_SEARCH_MESSAGES").args.query, "from:<@UME> after:2026-11-17");
  assert.deepEqual([item.id, item.kind, item.title, item.snippet, item.ref], ["slack:promise:C1:" + String((WED - HOUR) / 1000), "promised", "Send the team the deck",
    "You: “@someone yep, I'll send the deck today”", { channel: "C1", ts: String((WED - HOUR) / 1000), thread: "111.000" }]);
});

test("in the feed a promise due today comes right after what's due and says so; a failed promise read loses only the promises", async () => {
  const { run } = gmail([sent("m1", "t1", WED - 2 * HOUR, "I'll send the deck today")]);
  const today: Extract = async (said) => said.map(() => ({ promise: "Send Sam the Q4 deck", due: "2026-11-25" }));
  const feed = new Feed(memorySql(), () => {}, () => WED);
  const { items } = await feed.get(["gmail"], run, undefined, TZ, true, today);
  assert.deepEqual(items.map((item) => [item.id, item.kind, item.chip, item.why, item.rank]), [["gmail:promise:m1", "promised", "said today", "You said you would today", 0]]);
  assert.equal(feed.item("gmail:promise:m1")?.ref?.thread, "t1");
  const ranked = arrange([
    { id: "a", app: "gmail", kind: "reply", title: "x", at: WED - HOUR },
    { id: "b", app: "gmail", kind: "promised", title: "y", at: WED - DAY, due_at: WED + HOUR },
    { id: "c", app: "linear", kind: "due", title: "z", at: WED - DAY, due_at: WED + HOUR },
  ], WED, TZ);
  assert.deepEqual(ranked.sort((x, y) => x.rank! - y.rank!).map((item) => item.id), ["c", "b", "a"]);
  assert.equal(why({ id: "b", app: "gmail", kind: "promised", title: "y", at: WED - 3 * DAY, due_at: WED - DAY }, WED, TZ), "You said you'd do it by Tue");
  const broken = new Feed(memorySql(), () => {}, () => WED);
  const failing: Extract = async () => { throw new Error("model down"); };
  const inbox = async (tool: string, args: any) => (tool === "GMAIL_FETCH_EMAILS" && String(args.query).startsWith("in:inbox")
    ? { messages: [{ messageId: "i1", threadId: "t2", messageTimestamp: new Date(WED - HOUR).toISOString(), sender: "Kim <kim@example.com>", subject: "Lunch?", messageText: "Lunch Friday?",
      payload: { headers: [{ name: "From", value: "Kim <kim@example.com>" }] } }] }
    : run(tool, args));
  const original = console.error;
  console.error = () => {};
  try {
    assert.deepEqual((await broken.get(["gmail"], inbox, undefined, TZ, true, failing)).items.map((item) => [item.id, item.kind]), [["gmail:i1", "reply"]]);
  } finally {
    console.error = original;
  }
});

test("the day's allowance is taken before the model is asked, so reads at the same time can't pass it", async () => {
  const { run } = gmail(Array.from({ length: PROMISE_READS_PER_DAY }, (_, n) => sent("m" + n, "t" + n, WED - n * 60_000, "I'll look at it " + n)));
  const { extract, read } = model();
  const promises = new Promises(memorySql(), () => WED);
  await Promise.all([promises.items("gmail", run, extract, TZ, cache), promises.items("gmail", run, extract, TZ, cache)]);
  assert.equal(read.flat().length, PROMISE_READS_PER_DAY);
});

test("a due the model got wrong is dropped, never put in the feed: no 30 February, no 25:00", async () => {
  const { run } = gmail([
    sent("m1", "t1", WED - 3 * HOUR, "I'll send the deck today."),
    sent("m2", "t2", WED - 2 * HOUR, "I'll call you today.", "Kim <kim@example.com>"),
    sent("m3", "t3", WED - HOUR, "I'll write it up today.", "Lee <lee@example.com>"),
  ]);
  const dues: Record<string, string> = { "I'll send the deck today.": "2026-11-25T25:00", "I'll call you today.": "2026-02-30", "I'll write it up today.": "2026-11-25T16:30" };
  const extract: Extract = async (said) => said.map((one) => ({ promise: "Do it", due: dues[one.text] }));
  const items = await new Promises(memorySql(), () => WED).items("gmail", run, extract, TZ, cache);
  assert.deepEqual(items.map((item) => [item.id, new Date(item.due_at!).toISOString()]), [["gmail:promise:m3", "2026-11-26T00:30:00.000Z"]]);
  assert.doesNotThrow(() => arrange(items, WED, TZ));
});

test("a promise stays OVERDUE_DAYS local days past its day across a DST change, not a day more", async () => {
  /** Tuesday 2026-03-10, 00:30 in Los Angeles, two days after the clocks went forward. */
  const now = Date.parse("2026-03-10T07:30:00Z");
  const { run } = gmail([
    sent("m1", "t1", now - 5 * DAY, "I'll send the deck Friday."),
    sent("m2", "t2", now - 5 * DAY, "I'll send the notes Saturday.", "Kim <kim@example.com>"),
  ]);
  const extract: Extract = async (said) => said.map((one) => ({ promise: "Send it", due: /Friday/.test(one.text) ? "2026-03-06" : "2026-03-07" }));
  const items = await new Promises(memorySql(), () => now).items("gmail", run, extract, TZ, cache);
  assert.deepEqual(items.map((item) => item.id), ["gmail:promise:m2"]);
});

test("a failed read keeps the promises already found, and reads the new message again next time", async () => {
  const messages = [sent("m1", "t1", WED - 2 * HOUR, "I'll send the deck Friday.")];
  const { run } = gmail(messages);
  const { extract, read } = model();
  let now = WED;
  let down = false;
  const flaky: Extract = async (said) => { if (down) throw new Error("model down"); return extract(said); };
  const promises = new Promises(memorySql(), () => now);
  await promises.items("gmail", run, flaky, TZ, cache);
  messages.push(sent("m2", "t2", WED - HOUR, "I'll review the deck Friday.", "Kim <kim@example.com>"));
  now = FRI;
  down = true;
  const original = console.error;
  console.error = () => {};
  try {
    assert.deepEqual((await promises.items("gmail", run, flaky, TZ, cache)).map((item) => item.id), ["gmail:promise:m1"]);
  } finally {
    console.error = original;
  }
  down = false;
  assert.deepEqual((await promises.items("gmail", run, flaky, TZ, cache)).map((item) => item.id), ["gmail:promise:m2", "gmail:promise:m1"]);
  assert.deepEqual(read.flat(), ["I'll send the deck Friday.", "I'll review the deck Friday."]);
});

test("a promise in Gmail replaces the 'no reply yet' item for the same message, so he isn't offered a nudge and a follow-through", async () => {
  const run = async (tool: string, args: any) => (tool === "GMAIL_FETCH_EMAILS" && /in:sent/.test(String(args.query))
    ? { messages: [sent("m1", "t1", WED - 2 * DAY, "I'll send the deck Monday.")] } : { messages: [] });
  const monday: Extract = async (said) => said.map(() => ({ promise: "Send Sam the Q4 deck", due: "2026-11-23" }));
  const { items: without } = await new Feed(memorySql(), () => {}, () => WED).get(["gmail"], run, undefined, TZ, true);
  assert.deepEqual(without.map((item) => [item.id, item.kind]), [["gmail:m1", "waiting"]]);
  const { items } = await new Feed(memorySql(), () => {}, () => WED).get(["gmail"], run, undefined, TZ, true, monday);
  assert.deepEqual(items.map((item) => [item.id, item.kind]), [["gmail:promise:m1", "promised"]]);
});

test("a Slack promise he posted in a channel and then answered in its own thread is not owed", async () => {
  const root = String((WED - 2 * HOUR) / 1000);
  const run = async (tool: string) => (tool === "SLACK_WHO_AM_I" ? { data: { user_id: "UME" } } : { messages: { matches: [
    { ts: root, user: "UME", text: "I'll send the deck today", channel: { id: "C1", name: "eng" }, permalink: "https://acme.slack.com/archives/C1/p1" },
    { ts: String((WED - HOUR) / 1000), user: "UME", text: "Here it is", channel: { id: "C1", name: "eng" }, permalink: "https://acme.slack.com/archives/C1/p2?thread_ts=" + root + "&cid=C1" },
  ] } });
  const read: string[] = [];
  const extract: Extract = async (said) => (read.push(...said.map((one) => one.text)), said.map(() => ({ promise: "Send the deck", due: "2026-11-25" })));
  assert.deepEqual(await new Promises(memorySql(), () => WED).items("slack", run, extract, TZ, cache), []);
  assert.deepEqual(read, []);
});
