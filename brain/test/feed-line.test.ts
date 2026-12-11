import assert from "node:assert/strict";
import test from "node:test";
import { arrange, type FeedItem, SOURCES } from "../src/feed.ts";
import { clip, deadline, explain, plain, quote, sentences, sourceLines, subject } from "../src/feed-line.ts";
const HOUR_MS = 60 * 60 * 1000;
import { ITEMS, NOW, TZ } from "./fixtures/needs-you.ts";

const rows = arrange(ITEMS.map(({ body, ...item }) => ({ ...item, ...explain(item, body, NOW, TZ) })), NOW, TZ);
const row = (id: string) => rows.find((item) => item.id === id)!;
const pt = (at: number | undefined) => at === undefined ? undefined : new Date(at).toLocaleString("en-US", { timeZone: TZ, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

test("every Needs you row says who or what, why in words specific to it, what a yes does and, when known, by when", () => {
  for (const item of rows) {
    assert.ok(item.title && !/^(re|fwd?|fw):/i.test(item.title) && !/&[#a-z0-9]+;/i.test(item.title), `${item.id} title ${item.title}`);
    assert.ok(item.why && !/&[#a-z0-9]+;/i.test(item.why), `${item.id} why`);
    assert.ok(item.yes?.label && item.yes.label.length <= 24, `${item.id} yes ${item.yes?.label}`);
    assert.ok(item.chip && item.chip.length <= 24 && !/\w…$/.test(item.chip), `${item.id} chip ${item.chip}`);
    if (item.snippet) assert.ok(!/&[#a-z0-9]+;/i.test(item.snippet) && (item.snippet.length < 140 || item.snippet.endsWith("…")), `${item.id} snippet ${item.snippet}`);
    if (item.quote) assert.ok(!/\S…\S/.test(item.quote) && item.quote.length <= 160, `${item.id} quote`);
  }
});

test("reply needed: the row quotes the question, names the person on its button and drops Re:/Fwd:", () => {
  assert.deepEqual([row("gmail:alex").title, row("gmail:alex").why, row("gmail:alex").yes], ["Friday design sync", "Asks “Does 3 pm Friday work for you?”", { kind: "reply", label: "Reply to Alex" }]);
  assert.deepEqual(row("gmail:alex").lines, ["Does 3 pm Friday work for you?"]);
});

test("bill and deadline: the amount and the day the message names become the chip and due_at", () => {
  assert.deepEqual([row("gmail:dana").chip, pt(row("gmail:dana").due_at)], ["$3,150 · due Mon", "Mon, Dec 14, 11:59 PM"]);
  assert.deepEqual(row("gmail:dana").lines, ["Rent goes to $3,150/month from February.", "Please sign by Monday so I can file it with the county."]);
  assert.deepEqual([row("gmail:marco").title, row("gmail:marco").why, row("gmail:marco").chip], ["Invoice #2291 – kitchen sink repair", "Asks “Could you pay by Dec 15?”", "$480.00 · due Tue"]);
});

test("a person's FYI needs no reply: the row says so with its first line and a yes marks it read", () => {
  assert.deepEqual([row("gmail:priya").title, row("gmail:priya").why, row("gmail:priya").yes], ["Q4 numbers", "“FYI, Q4 numbers are in the board deck now.”", { kind: "done", label: "Mark read" }]);
});

test("worst case: stacked prefixes, entities, HTML, an address for a name and a quoted reply all read cleanly", () => {
  const worst = row("gmail:worst");
  assert.equal(worst.title, "Northwind Industries Holdings — Q4 reconciliation & board pack (v12 FINAL final) — action needed");
  assert.equal(worst.why, "Asks “Could you approve the variance on tab 3 by EOD tomorrow so finance can lock the numbers before the audit committee meets?”");
  assert.equal(pt(worst.due_at), "Fri, Dec 11, 11:59 PM");
  assert.deepEqual(worst.yes, { kind: "reply", label: "Reply" }, "no first name from an address");
  assert.ok(!worst.lines!.some((one) => one.includes("earlier text")), "the quoted reply stays out");
});

test("no subject and no text: a fact instead of an empty line", () => {
  assert.deepEqual([row("gmail:empty").title, row("gmail:empty").why], ["No subject", "Unread for 4 hours"]);
  assert.deepEqual([row("gmail:wang").title, row("gmail:wang").why], ["下周的会议时间", "Asks “下周二下午三点可以吗？”"]);
});

test("Outlook, which Home can't reply in, says the reply happens in Outlook", () => {
  assert.deepEqual(row("outlook:lin").yes, { kind: "open", label: "Reply in Outlook" });
  assert.equal(row("outlook:lin").chip, "$1,200 · due Mon");
});

test("Slack: a direct message and a channel mention quote the ask, without markup", () => {
  assert.deepEqual([row("slack:D02:1").why, row("slack:D02:1").chip, row("slack:D02:1").yes?.label], ["Asks “Did the pricing page copy land?”", "due Wed", "Reply to Sam"]);
  assert.deepEqual([row("slack:C08:2").why, row("slack:C08:2").yes?.label], ["Asks “Can we move the launch review to Thursday?”", "Reply in #remy-launch"]);
});

test("review, assignment and deadline items say what they are and open in their app", () => {
  assert.deepEqual([row("github:41").why, row("github:41").yes?.label], ["Wants your review on hunchobarney/remy", "Review in GitHub"]);
  assert.deepEqual([row("linear:REM-230").why, row("linear:REM-230").yes?.label], ["Assigned to you yesterday · Todo", "Open in Linear"]);
  assert.deepEqual([row("linear:REM-212").why, row("linear:REM-212").chip], ["Due today · In Progress", "due today"]);
  assert.deepEqual([row("linear:REM-199").why, row("linear:REM-199").chip], ["Overdue since Mon, Dec 7 · Todo", "overdue 2 d"]);
});

test("invites carry the day and the clash; an all-day invite is never a midnight time", () => {
  assert.deepEqual([row("googlecalendar:qp").why, row("googlecalendar:qp").chip, row("googlecalendar:qp").yes], ["Invite for Thu, Dec 17, 10 AM · overlaps Standup", "Dec 17, 10 AM", { kind: "rsvp", label: "Accept invite" }]);
  assert.deepEqual([row("googlecalendar:offsite").title, row("googlecalendar:offsite").why, row("googlecalendar:offsite").chip], ["Team offsite & dinner", "Invite for Fri, Dec 18 (all day)", "Dec 18, all day"]);
});

test("waiting and promised quote his own words", () => {
  assert.deepEqual([row("gmail:jordan").title, row("gmail:jordan").why, row("gmail:jordan").yes?.label, row("gmail:jordan").chip],
    ["Contract redlines", "You asked “Can you confirm the indemnity change by Friday?” 4 days ago", "Nudge Jordan", "no reply 4 d"]);
  assert.deepEqual([row("gmail:promise:m9").why, row("gmail:promise:m9").yes?.label], ["You told Sam “I'll send you the Q4 deck today once finance signs off.”", "Write to Sam"]);
});

test("helpers: entities, prefixes, word cuts, sentences and deadlines", () => {
  assert.equal(plain("Q4 &amp; board &#39;pack&#x27; <b>now</b>&nbsp;ok"), "Q4 & board 'pack' now ok");
  assert.equal(subject("Re: RE: Fwd: [EXTERNAL] AW: Plan"), "Plan");
  assert.equal(subject("(no subject)"), undefined);
  assert.equal(clip("one two three four five", 12), "one two…");
  assert.deepEqual(quote("Hi Karan,\nThanks for this. Can you send it?\nBest,\nA"), { text: "Can you send it?", asks: true });
  assert.deepEqual(sourceLines("Hey,\nNice to meet you."), ["Nice to meet you."]);
  const thu = NOW;
  assert.equal(pt(deadline("please reply by tomorrow at 5pm", thu, TZ)), "Fri, Dec 11, 5:00 PM");
  assert.equal(pt(deadline("due by 12/24", thu, TZ)), "Thu, Dec 24, 11:59 PM");
  assert.equal(pt(deadline("by next Thursday", thu, TZ)), "Thu, Dec 17, 11:59 PM");
  assert.equal(pt(deadline("before Jan 3", thu, TZ)), "Sun, Jan 3, 11:59 PM");
  assert.equal(deadline("we met by the lake on Monday", thu, TZ), undefined);
  assert.equal(deadline("Standby Monday", thu, TZ), undefined);
});

test("feed.detail lines come from the latest message in the thread, not the whole email", async () => {
  const { Feed } = await import("../src/feed.ts");
  const { memorySql } = await import("./sqlite.ts");
  const feed = new Feed(memorySql(), () => {}, () => NOW);
  const item = { ...ITEMS[0] } as FeedItem;
  const run = async (tool: string) => tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID"
    ? { messages: [{ sender: "Alex Chen <alex@northwind.example>", messageTimestamp: String(NOW - 3 * 3600_000), messageText: "Hey Karan,\nLong context paragraph about rooms.\nDoes 3 pm Friday work for you? We could also do 4.\nThanks!" }] }
    : { messages: [] };
  const detail = await feed.detail({ ...item, ref: { thread: "t1", message: "m1" } }, run);
  assert.deepEqual(detail.lines, ["Does 3 pm Friday work for you?"]);
  assert.equal(detail.yes?.label, "Reply to Alex");
});

test("an all-day invite starts at midnight of its own day, also on the day the clocks spring forward", async () => {
  const day = (date: string) => ({ id: date, summary: "Offsite", start: { date }, end: { date }, organizer: { email: "lee@example.com" }, attendees: [{ email: "me@example.com", self: true, responseStatus: "needsAction" }] });
  const now = Date.parse("2027-03-10T18:00:00Z");
  const read = await SOURCES.googlecalendar.read(async () => ({ items: [day("2027-03-14"), day("2027-03-16")] }), now, async (_key, find) => find(), TZ);
  assert.deepEqual((Array.isArray(read) ? read : read.items).map((item) => pt(item.due_at)), ["Sun, Mar 14, 12:00 AM", "Tue, Mar 16, 12:00 AM"]);
});

test("an absence or a notice is not a deadline: \"until\" names none, and mail that needs no reply gets no due chip", () => {
  const written = Date.parse("2026-12-09T18:00:00Z");
  assert.equal(deadline("I'm out of office until Monday, can you cover?", written, TZ), undefined);
  assert.equal(deadline("Thanks for waiting until today.", written, TZ), undefined);
  const notice: FeedItem = { id: "gmail:ship", app: "gmail", kind: "reply", reply_expected: false, from: { name: "Shop" }, title: "Your order", at: written };
  assert.equal(explain(notice, "Your order arrives by Friday.", written, TZ).due_at, undefined);
  assert.equal(pt(explain({ ...notice, reply_expected: true }, "Can you sign by Friday?", written, TZ).due_at), "Fri, Dec 11, 11:59 PM");
});

test("a request that shares its sentence with a greeting or a thanks is still the row's quote", () => {
  const at = Date.parse("2026-12-09T18:00:00Z");
  const mail: FeedItem = { id: "gmail:short", app: "gmail", kind: "reply", from: { name: "Dana Whitfield" }, title: "Lease", at };
  const why = (body: string) => explain(mail, body, at + HOUR_MS, TZ).why;
  assert.equal(why("Hi Karan, please sign by Monday."), "Asks “Please sign by Monday.”");
  assert.equal(why("Thanks, please approve by Friday."), "Asks “Please approve by Friday.”");
  assert.equal(why("Thanks for the update, can you send the file?"), "Asks “Can you send the file?”");
  assert.equal(why("Best time to call you tomorrow?"), "Asks “Best time to call you tomorrow?”");
  assert.deepEqual(sentences("Hi Karan,\nThanks!\nBest,"), []);
});
