import assert from "node:assert/strict";
import { test } from "node:test";
import { Feed, HOME_MAIL_REFRESH_MS } from "../src/feed.ts";
import { MailActions } from "../src/mail-actions.ts";
import { localMailEvidence } from "../src/mail-local.ts";
import { scanHomeMail } from "../src/mail-scan.ts";
import { Suggestions } from "../src/suggest.ts";
import { memorySql } from "./sqlite.ts";

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-01T18:00:00Z");

const message = (id: string, subject: string, days: number, sender: string, labelIds = ["INBOX"], threadId = id) => ({
  messageId: id, threadId, subject, sender, labelIds, messageTimestamp: new Date(NOW - days * DAY).toISOString(),
  messageText: subject,
});

test("local date offers require an unambiguous future date in the source", () => {
  const item = { id: "gmail:fixture", thread: "thread", from: { name: "Bank" }, subject: "Invoice", text: "Payment is due Dec 20, 2026.", at: NOW, canReply: false };
  assert.equal(localMailEvidence(item, NOW, "UTC")?.due_at, "2026-12-20T00:00:00.000Z");
  for (const text of [
    "Payment is due Dec 20.", "Payment is due Nov 25, 2026.", "Payment is due Feb 31, 2027.",
    "Payment is due 2026-12-200.",
    "Payment is due Dec 20, 2026. Pay by Dec 22, 2026.", "Payment is due Dec 20, 2026. Already paid.",
    "Payment is due Friday, Dec 20, 2026.", "Payment is due Dec 20, 2026 (Friday).", "Payment is due Dec 20, 2026 or Dec 22, 2026.",
    "Payment is due Dec 20, 2026 through 22.",
  ]) assert.equal(localMailEvidence({ ...item, text }, NOW, "UTC"), undefined, text);
  assert.equal(localMailEvidence({ ...item, subject: "Hotel booking Dec 20, 2026", text: "Your booking is not confirmed." }, NOW, "UTC"), undefined);
  const invite = { ...item, subject: "Studio invitation" };
  assert.equal(localMailEvidence({ ...invite, text: "Please RSVP by Dec 20, 2026. The date is to be announced." }, NOW, "UTC"), undefined);
  assert.equal(localMailEvidence({ ...invite, text: "You’re invited Friday, Dec 11, 2026. Please RSVP by Dec 8, 2026." }, NOW, "UTC")?.due_at,
    "2026-12-11T00:00:00.000Z");
  assert.equal(localMailEvidence({ ...invite, text: "You’re invited Thursday, Dec 11, 2026." }, NOW, "UTC"), undefined);
  const flight = { ...item, from: { name: "Airline" }, subject: "Flight confirmation", text: "Airline confirmed your outbound flight on Dec 20, 2026: 6:30 pm UTC." };
  assert.ok(localMailEvidence(flight, NOW, "UTC")?.due_at);
  assert.equal(localMailEvidence({ ...flight, text: flight.text + " Outbound: Feb 31, 2027: 9:00 am UTC." }, NOW, "UTC")?.due_at, undefined);
  assert.equal(localMailEvidence({ ...flight, text: "Your hotel is confirmed. Outbound: Dec 20, 2026: 6:30 pm UTC." }, NOW, "UTC")?.due_at, undefined);
  assert.equal(localMailEvidence({ ...flight, text: "Airline confirmed your outbound flight on Friday, Dec 20, 2026: 6:30 pm UTC." }, NOW, "UTC")?.due_at, undefined);
  assert.equal(localMailEvidence({ ...flight, text: flight.text.replace("UTC.", "UTC or Dec 21, 2026.") }, NOW, "UTC")?.due_at, undefined);
});

test("a travel offer binds the date and confirmation to the same source record", () => {
  const flight = { id: "gmail:fixture", thread: "thread", from: { name: "Airline" }, subject: "Flight confirmed",
    text: "Airline confirmed your outbound flight on Dec 20, 2026: 6:30 pm UTC.", at: NOW, canReply: false };
  const mail = new MailActions(memorySql());
  function checkFallback(item: typeof flight) {
    const [card] = mail.candidates([item], NOW, {}, { timeZone: "UTC", localOnly: true });
    assert.equal(card?.suggestion.title, "Review travel email", item.text);
    assert.deepEqual(card.suggestion.mail_actions, []);
    assert.equal(card.deadline, undefined);
    assert.equal(card.suggestion.mail_facts, undefined);
    assert.equal(card.suggestion.source?.[0].url, "https://mail.google.com/mail/u/0/#all/thread");
  }
  assert.deepEqual(localMailEvidence(flight, NOW, "UTC")?.actions, ["calendar"]);
  for (const text of [
    "Outbound: Dec 20, 2026: 6:30 pm UTC.",
    "The original flight was confirmed. Outbound: Dec 20, 2026: 6:30 pm UTC.",
    "If Airline confirmed your outbound flight on Dec 20, 2026: 6:30 pm UTC, save it.",
    "They wrote “Airline confirmed your flight.” The other itinerary is pending. Outbound: Dec 20, 2026: 6:30 pm UTC.",
    "Airline confirmed your outbound flight on Dec 20, 2026: 6:30 pm UTC if the waitlist clears.",
  ]) checkFallback({ ...flight, text });
  const hotel = { ...flight, subject: "Hotel booking confirmed", text: "Your hotel reservation is confirmed — check-in: Dec 20, 2026." };
  assert.deepEqual(localMailEvidence(hotel, NOW, "UTC")?.actions, ["calendar"]);
  for (const text of [
    "Check-in: Dec 20, 2026.",
    "Your hotel reservation is confirmed. For the other hotel: check-in: Dec 20, 2026.",
    "If your hotel reservation is confirmed — check-in: Dec 20, 2026.",
    "Your hotel reservation is confirmed — check-in: Dec 20, 2026 for a different booking.",
  ]) checkFallback({ ...hotel, text });
});

test("the 14-day mail read follows cursors after empty pages and reports a repeated cursor as partial", async () => {
  const calls: [string, unknown][] = [];
  const found = await scanHomeMail(async (tool, args) => {
    assert.equal(tool, "GMAIL_FETCH_EMAILS");
    const query = String(args.query);
    calls.push([query, args.page_token]);
    if (query.includes("subject:invitation")) return { resultSizeEstimate: 0 };
    assert.equal(query, `after:${(NOW - 14 * DAY) / 1000} before:${NOW / 1000 + 1} {in:inbox in:sent category:primary category:updates subject:flight subject:itinerary subject:reservation subject:booking}`);
    assert.equal(args.include_spam_trash, false);
    if (!args.page_token) return { messages: [], nextPageToken: "second" };
    return { messages: [message("flight", "Flight confirmed", 9, "no-reply@airline.test")], next_page_token: "second" };
  }, NOW);
  assert.deepEqual([found.partial, found.capped], [true, false]);
  assert.equal(found.pages, 3);
  assert.equal(found.requests, 3);
  assert.equal(found.cutoff, NOW - 14 * DAY);
  assert.deepEqual(found.messages.map((row) => row.messageId), ["flight"]);
  assert.deepEqual(calls.filter(([, token]) => token).map(([, token]) => token), ["second"]);
});

test("a scan that stops at its limit knows about every email since the last one it got to, and one that failed doesn't claim to", async () => {
  const mailbox = (count: number, fail: (page: number, query: string) => boolean = () => false) => async (_tool: string, args: Record<string, unknown>) => {
    const query = String(args.query);
    const from = Number(args.page_token ?? 0);
    if (fail(from / 50, query)) throw new Error("Gmail is down");
    if (!query.startsWith(`after:${(NOW - 14 * DAY) / 1000} `)) return { resultSizeEstimate: 0 };
    const rows = Array.from({ length: Math.min(50, count - from) }, (_, n) => message("m" + (from + n), "Note", (from + n) * 14 / count, "lee@example.test"));
    return { messages: rows, ...(count > from + 50 ? { nextPageToken: String(from + 50) } : {}) };
  };
  const whole = await scanHomeMail(mailbox(120), NOW);
  assert.deepEqual([whole.partial, whole.since], [false, whole.cutoff]);
  const huge = await scanHomeMail(mailbox(4_000), NOW);
  assert.deepEqual([huge.partial, huge.read], [true, 2_000]);
  assert.equal(huge.since, NOW - 1_950 * 14 * DAY / 4_000);
  const failed = await scanHomeMail(mailbox(4_000, (page) => page === 2), NOW);
  assert.deepEqual([failed.partial, failed.since], [true, undefined]);
  const older = await scanHomeMail(mailbox(120, (_, query) => query.includes("subject:invitation")), NOW);
  assert.deepEqual([older.partial, older.since], [true, undefined]);
  assert.equal((await scanHomeMail(mailbox(4_000), NOW, { recentOnly: true })).since, undefined);
  assert.equal((await scanHomeMail(mailbox(4_000, (page) => page === 0), NOW)).since, undefined);
});

test("a busy mailbox's first scan reads the whole window in stretches at once, misses nothing and reports as it goes", async () => {
  const all = Array.from({ length: 430 }, (_, n) => message("m" + n, "Note " + n, n * 14 / 430, "lee@example.test"));
  const at = (row: { messageTimestamp: string }) => Date.parse(row.messageTimestamp) / 1000;
  let running = 0, most = 0, requests = 0;
  const counts: number[] = [];
  const run = (rows: typeof all) => async (_tool: string, args: Record<string, unknown>) => {
    requests++;
    most = Math.max(most, ++running);
    await new Promise((resolve) => setTimeout(resolve, 5));
    running--;
    const [, after, before] = /^after:(\d+) before:(\d+) /.exec(String(args.query))!.map(Number);
    const found = rows.filter((row) => at(row) >= after && at(row) < before);
    const from = Number(args.page_token ?? 0);
    return { messages: found.slice(from, from + 50), ...(found.length > from + 50 ? { nextPageToken: String(from + 50) } : {}), resultSizeEstimate: found.length };
  };
  const found = await scanHomeMail(run(all), NOW, { recentOnly: true, progress: (read) => counts.push(read) });
  assert.deepEqual(new Set(found.messages.map(({ messageId }) => messageId)), new Set(all.map(({ messageId }) => messageId)));
  assert.equal(found.partial, false);
  assert.equal(found.read, 430);
  assert.equal(most, 5);
  assert.equal(counts[0], 50);
  assert.ok(counts.at(-1)! >= 430);
  assert.deepEqual(counts, counts.toSorted((a, b) => a - b));
  const today = all.map((row, n) => ({ ...row, messageTimestamp: new Date(NOW - n * 120_000).toISOString() }));
  const uneven = await scanHomeMail(run(today), NOW, { recentOnly: true });
  assert.deepEqual([uneven.read, uneven.partial], [430, false]);
  requests = 0;
  const huge = await scanHomeMail(run(Array.from({ length: 4_000 }, (_, n) => message("h" + n, "Note", n * 14 / 4_000, "lee@example.test"))), NOW, { recentOnly: true });
  assert.deepEqual([huge.partial, huge.capped], [true, true], "more than one scan reads is not a failure");
  assert.ok(huge.read >= 1_900 && requests <= 41, `${huge.read} read in ${requests} requests`);
  requests = 0;
  const quiet = await scanHomeMail(run(all.slice(0, 20)), NOW, { recentOnly: true });
  assert.deepEqual([quiet.read, quiet.partial, requests], [20, false, 1]);
});

test("a first scan of more mail than it can read still reads the last days whole, even when they come in slowest", async () => {
  const all = Array.from({ length: 2_240 }, (_, n) => message("m" + n, "Note " + n, n * 14 / 2_240, "lee@example.test"));
  let requests = 0;
  const run = (rows: typeof all, slow: number) => async (_tool: string, args: Record<string, unknown>) => {
    requests++;
    const [, after, before] = /^after:(\d+) before:(\d+) /.exec(String(args.query))!.map(Number);
    await new Promise((resolve) => setTimeout(resolve, before * 1000 > NOW ? slow : 1));
    const found = rows.filter((row) => Date.parse(row.messageTimestamp) / 1000 >= after && Date.parse(row.messageTimestamp) / 1000 < before);
    const from = Number(args.page_token ?? 0);
    return { messages: found.slice(from, from + 50), ...(found.length > from + 50 ? { nextPageToken: String(from + 50) } : {}), resultSizeEstimate: found.length };
  };
  const busy = await scanHomeMail(run(all, 10), NOW, { recentOnly: true });
  const read = new Set(busy.messages.map(({ messageId }) => messageId));
  assert.deepEqual(all.slice(0, 440).filter(({ messageId }) => !read.has(messageId)), []);
  assert.deepEqual([busy.partial, busy.capped], [true, true]);
  assert.ok(requests <= 41, `${requests} requests`);
  requests = 0;
  const away = await scanHomeMail(run(all.filter((_, n) => n < 60 || n > 450), 1), NOW, { recentOnly: true });
  assert.ok(away.read >= 1_800 && requests <= 41, `${away.read} read in ${requests} requests: a quiet last few days leave their pages to older mail`);
});

test("the connect window preserves older evidence without opening the hosted path during overlap", async () => {
  const feed = new Feed(memorySql(), () => {}, () => NOW);
  const older = message("future", "Hotel booking", 20, "no-reply@hotel.test");
  const reading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let connectOnly = false;
  const account = { key: "f".repeat(64), account: "fixture", multi: false, run: async (_tool: string, args: Record<string, unknown>) => {
    const query = String(args.query);
    if (connectOnly) {
      assert.ok(query.startsWith("after:" + (NOW - 14 * DAY) / 1000 + " "));
      reading.resolve();
      await release.promise;
      return { messages: [] };
    }
    return { messages: query.includes("subject:invitation") ? [older] : [] };
  } };
  assert.equal(await feed.scanMail([account]), false);
  assert.ok(feed.newMail([account]).some(({ id }) => id.endsWith(":future")));
  connectOnly = true;
  const connecting = feed.scanMail([account], undefined, true);
  await reading.promise;
  const ordinary = feed.scanMail([account]);
  release.resolve();
  assert.equal(await connecting, false);
  assert.equal(await ordinary, true);
  assert.equal(feed.mailScanState([account]).incomplete, true);
  assert.ok(feed.newMail([account]).some(({ id }) => id.endsWith(":future")));
});

test("revocation blocks every cache commit; a deadline can preserve authorized earlier pages", async () => {
  for (const mode of ["cancel", "replaced", "deadline"] as const) {
    const feed = new Feed(memorySql(), () => {}, () => NOW);
    const cancel = new AbortController();
    const deadline = new AbortController();
    const account = { key: "e".repeat(64), account: "fixture", multi: false, run: async (_tool: string, args: Record<string, unknown>) => {
      if (!args.page_token) return { messages: [message("answer", "Prior page", 1, "sender@example.test")], nextPageToken: "more" };
      if (mode === "cancel") cancel.abort();
      if (mode === "deadline") deadline.abort();
      return { messages: [] };
    } };
    assert.equal(await feed.scanMail([account], deadline.signal, true, { cancel: cancel.signal, current: async () => mode !== "replaced" }), true);
    assert.equal(feed.newMail([account]).length, mode === "deadline" ? 1 : 0, mode);
  }
});

test("Home keeps the older future booking and a read reply, ranks Gmail, and leaves noise unoffered", async () => {
  let now = NOW;
  const sql = memorySql();
  const feed = new Feed(sql, () => {}, () => now);
  const mail = new MailActions(sql);
  const suggestions = new Suggestions(sql);
  const recent = [
    { ...message("update-flight", "You're all set", 8, "no-reply@airline.test", ["CATEGORY_UPDATES"]), messageText: "Flight departs Dec 20." },
    message("question", "Which version should we use?", 10, "pat@example.test", ["CATEGORY_PERSONAL"]),
    message("bill", "Internet bill due", 3, "billing@isp.test"),
    message("delivery", "Delivery on Friday", 2, "no-reply@shipper.test"),
    message("github", "Re: [org/repo] Codex review running", 1, "notifications@github.com"),
    { ...message("security", "Security alert", 1, "no-reply@accounts.google.com"), messageText: "Composio was granted access" },
    message("newsletter", "Weekly digest", 1, "news@example.test"),
    message("receipt", "Your receipt", 4, "receipt@shop.test", ["INBOX", "CATEGORY_UPDATES"]),
    message("asked", "Can you reply?", 6, "lee@example.test", ["INBOX", "UNREAD"], "answered"),
    message("answered", "Re: Can you reply?", 5, "me@example.test", ["SENT"], "answered"),
  ];
  const old = [
    message("future", "Hotel booking Dec 20", 45, "no-reply@hotel.test", ["IMPORTANT"]),
    message("past", "Hotel booking Nov 25", 45, "no-reply@hotel.test", ["IMPORTANT"]),
  ];
  let pages = 0;
  const gmail = [{ key: "a".repeat(64), account: "fixture-gmail", multi: false, run: async (_tool: string, args: Record<string, unknown>) => {
    pages++;
    const query = String(args.query);
    if (query.endsWith(" in:sent")) return { messages: [] };
    return { messages: query.includes("subject:invitation") ? old
      : recent.filter((row) => !row.labelIds.includes("CATEGORY_PERSONAL") || query.includes("category:primary")) };
  } }];
  assert.equal(await feed.scanMail(gmail), false);
  assert.equal(await feed.scanMail(gmail), false);
  assert.equal(pages, 3);
  const items = feed.newMail(gmail);
  assert.deepEqual(items.map((row) => row.id.split(":").at(-1)).sort(), ["bill", "delivery", "future", "past", "question", "update-flight"]);
  assert.equal(items.find((row) => row.subject === "You're all set")?.canReply, false);
  assert.equal(items.find((row) => row.subject === "Which version should we use?")?.canReply, true);
  const found = await mail.check(items, now, async (batch) => batch.map(({ subject }) => {
    if (subject === "Which version should we use?") return { intent: "request", actions: [], reply_expected: true, summary: "Pat asked which version to use." };
    if (subject === "Your receipt") return { intent: "informational", actions: [], reply_expected: false, summary: "Purchase receipt." };
    if (subject === "Internet bill due") return { intent: "bill", actions: ["reminder"], reply_expected: false, summary: "Internet bill is due soon." };
    if (subject === "Delivery on Friday") return { intent: "delivery", actions: ["tracking"], reply_expected: false, summary: "Delivery expected Friday." };
    const due_at = subject.includes("Dec 20") ? "2026-12-20T18:00:00Z" : subject.includes("Nov 25") ? "2026-11-25T18:00:00Z" : undefined;
    return { intent: "travel", actions: ["calendar"], reply_expected: false, summary: subject, due_at };
  }));
  suggestions.found(found, now, ["gmail"]);
  const cards = suggestions.open(now, () => false);
  assert.deepEqual(cards.map((card) => card.mail_rank), [0, 1, 1, 2, 4]);
  assert.ok(cards.some((card) => card.title === "Hotel booking Dec 20"));
  assert.match(cards[0].detail!, /Draft reply\?/);
  assert.match(cards[0].source![0].url!, /#all\/question$/);
  now += HOME_MAIL_REFRESH_MS;
  assert.equal(await feed.scanMail(gmail), false);
  assert.equal(pages, 6);
});

test("older replies require a complete sent check and suppress questions answered by unmarked mail", async () => {
  let now = NOW;
  let partial = true;
  const feed = new Feed(memorySql(), () => {}, () => now);
  const account = { key: "b".repeat(64), account: "fixture-gmail", multi: false, run: async (_tool: string, args: Record<string, unknown>) => {
    const query = String(args.query);
    if (query.endsWith(" in:sent")) {
      if (partial) throw new Error("Sent mail unavailable");
      return args.page_token
        ? { messages: [message("answer", "Re: Can you check?", 40, "me@example.test", ["SENT"], "answered")] }
        : { messages: [], nextPageToken: "sent-page-two" };
    }
    if (query.includes("subject:invitation")) return { messages: [
      message("asked", "Can you check?", 45, "lee@example.test", ["INBOX", "STARRED"], "answered"),
      message("pending", "Can you review?", 45, "lee@example.test", ["INBOX", "STARRED"]),
    ] };
    return { messages: [] };
  } };
  assert.equal(await feed.scanMail([account]), true);
  assert.deepEqual(feed.newMail([account]).map(({ subject, canReply }) => [subject, canReply]), [
    ["Can you check?", false], ["Can you review?", false],
  ]);
  partial = false;
  now += HOME_MAIL_REFRESH_MS;
  assert.equal(await feed.scanMail([account]), false);
  assert.deepEqual(feed.newMail([account]).map(({ subject, canReply }) => [subject, canReply]), [["Can you review?", true]]);
});

test("Home reclassifies legacy and changed reply eligibility without bringing back dismissed cards", async () => {
  const sql = memorySql();
  const mail = new MailActions(sql);
  const suggestions = new Suggestions(sql);
  const item = { id: "gmail:fixture", thread: "thread", from: { name: "Fixture" }, at: NOW - DAY,
    subject: "Flight confirmed", text: "Flight departs Dec 20.", canReply: false };
  sql.exec("INSERT INTO mail_intents (id, at, value) VALUES (?, ?, ?)", item.id, item.at,
    JSON.stringify({ intent: "ignore", actions: [], reply_expected: false, summary: "" }));

  let calls = 0;
  const check = (canReply: boolean) => mail.check([{ ...item, canReply }], NOW, async ([source]) => {
    calls++;
    return [{ intent: "travel", actions: ["calendar"], reply_expected: source.canReply, summary: "Upcoming flight." }];
  });
  const initial = await check(false);
  assert.equal(calls, 1);
  assert.deepEqual(initial[0]?.suggestion.mail_actions?.map(({ kind }) => kind), ["calendar"]);
  suggestions.found(initial, NOW, ["gmail"]);
  suggestions.found([], NOW, ["gmail"]);
  const verified = await check(true);
  assert.equal(calls, 2);
  assert.deepEqual(verified[0]?.suggestion.mail_actions?.map(({ kind }) => kind), ["draft_reply", "calendar"]);
  suggestions.found(verified, NOW, ["gmail"]);
  assert.equal(suggestions.open(NOW, () => false).length, 1);
  suggestions.act(verified[0].suggestion.id, "dismiss");
  suggestions.found(await check(true), NOW, ["gmail"]);
  assert.equal(calls, 2);
  assert.deepEqual(suggestions.open(NOW, () => false), []);
});
