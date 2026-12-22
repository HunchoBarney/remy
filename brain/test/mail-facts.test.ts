import assert from "node:assert/strict";
import { test } from "node:test";
import { MailActions } from "../src/mail-actions.ts";
import { MailFactsStore, WholeMail } from "../src/mail-facts.ts";
import type { IncomingMail, MailSource } from "../src/mail-source.ts";
import { keepable } from "../src/mail-judge.ts";
import { memorySql } from "./sqlite.ts";

const NOW = Date.UTC(2026, 11, 21, 18), HOUR = 3_600_000;
const FILLER = "Thank you for choosing us, we look forward to seeing you soon. ".repeat(5);

interface Told { id?: string; subject: string; from?: string; body?: string; html?: string; kind?: IncomingMail["kind"]; text?: string }
/** A mailbox whose emails can each be read whole, broken or empty, over one store. */
function mailbox(...told: Told[]) {
  let now = NOW;
  const sql = memorySql(), whole = new WholeMail(), store = new MailFactsStore(sql, whole, () => now), asked: string[] = [], broken = new Set<string>(), empty = new Set<string>();
  const mails = told.map((one, n): IncomingMail => ({ id: "gmail:k:" + (one.id ?? "m" + n), thread: "t" + n, from: { name: one.from ?? "Bookings" }, subject: one.subject, text: one.text ?? FILLER.slice(0, 200), at: NOW - (n + 1) * HOUR, canReply: false, kind: one.kind ?? "travel" }));
  const source = { app: "gmail", account: "a", key: "k", multi: false, run: async (_tool: string, args: any) => {
    const id = args.message_id, at = mails.findIndex((mail) => mail.id.endsWith(":" + id)), one = told[at]!;
    asked.push(id);
    if (broken.has(id)) throw new Error("down");
    const part = one.html !== undefined ? ["text/html", one.html] : ["text/plain", one.body ?? ""];
    return { messageId: id, threadId: "t", ...(empty.has(id) ? {} : { payload: { mimeType: part[0], body: { data: Buffer.from(part[1]!).toString("base64url") } } }) };
  } } as unknown as MailSource;
  const read = (zone = "UTC", max = 40) => store.read(source, mails, zone, max);
  const outlook = () => store.read({ ...source, app: "outlook" }, mails.map((mail) => ({ ...mail, id: mail.id.replace("gmail", "outlook") })), "UTC", 40);
  const cards = (zone = "UTC") => new MailActions(sql).candidates(mails.map((mail) => ({ ...mail, facts: store.get(mail.id) })), now, {}, { timeZone: zone, localOnly: true }).map(({ suggestion }) => suggestion);
  return { sql, store, asked, broken, empty, read, outlook, cards, pass: (ms: number) => { now += ms; }, facts: (id = "m0") => store.get("gmail:k:" + id), stored: () => JSON.stringify([sql.exec("SELECT * FROM mail_facts").toArray(), sql.exec("SELECT * FROM mail_unread").toArray()]) };
}
const FLIGHT = "Confirmation code HKQWTR\nAS 1121 San Francisco (SFO) to Seattle (SEA)\nSunday, January 10, 2027, departs 8:15 AM, arrives 10:24 AM\n";
const flight = (id: string): Told => ({ id, subject: "Your trip to Seattle is confirmed", from: "Alaska Airlines", body: FILLER + "\n" + FLIGHT });

test("a sentence printed where a place or a name belongs is never kept", async () => {
  const box = mailbox(
    { subject: "Your appointment is confirmed", kind: "appointment", body: FILLER + "\nAppointment with Please Hide My Secrets on January 8, 2027 at 11:30 AM\nLocation: My marmalade is in the fridge." },
    { subject: "Your tickets", kind: "event", body: FILLER + "\nTicket confirmation\nEvent: Please Hide My Secrets\nVenue: Can you hide the berries?\n" },
    { subject: "Booking confirmed", body: FILLER + "\nStay at Never Tell The Boss.\nCheck-in: January 8, 2027\nCheck-out: January 10, 2027" },
    { subject: "Your rental is confirmed", body: FILLER + "\nPick-up: January 8, 2027 10:00 AM\nPick-up location: Behind the shed with Grandma\nReturn: January 9, 2027 10:00 AM" },
  );
  await box.read();
  assert.doesNotMatch(box.stored() + JSON.stringify(box.cards()), /marmalade|Secrets|berries|Boss|shed|Grandma/i);
  assert.deepEqual([0, 2, 3].map((n) => box.facts("m" + n)?.segments[0]?.title), ["Your appointment", "Hotel stay", "Rental car pick-up"]);
  assert.equal(box.facts("m1")?.ticket?.title, "Tickets");
});

test("words that only look like a hotel, a doctor or an address are not kept either", async () => {
  const box = mailbox(
    { subject: "Booking confirmed", body: FILLER + "\nStay at Hotel Staff Found The Wallet.\nCheck-in: January 8, 2027\nCheck-out: January 10, 2027" },
    { subject: "Appointment confirmed", kind: "appointment", body: FILLER + "\nAppointment with Dr. Jones Left Town on January 8, 2027 at 11:30 AM\nLocation: 123 Baker Street, Bring Your Passport" },
    { subject: "Your rental is confirmed", body: FILLER + "\nPick-up: January 8, 2027 10:00 AM\nPick-up location: 151 Main Street, Bring Extra Cash\nReturn: January 9, 2027 10:00 AM" },
    { subject: "Appointment confirmed", kind: "appointment", body: FILLER + "\nAppointment on January 8, 2027 at 11:30 AM\nLocation: 2 People Blocked Main Street." },
    { subject: "Appointment confirmed", kind: "appointment", body: FILLER + "\nAppointment on January 9, 2027 at 11:30 AM\nLocation: 2 Children Crossed The Road." },
  );
  await box.read();
  assert.doesNotMatch(box.stored() + JSON.stringify(box.cards()), /Staff|Wallet|Jones|Left Town|Passport|Extra Cash|Blocked|Children|Crossed/);
  assert.deepEqual([1, 2, 3, 4].map((n) => [box.facts("m" + n)?.segments.length, box.facts("m" + n)?.segments[0]?.place]), Array(4).fill([1, undefined]));
});

test("a street never takes another address's city or postcode", async () => {
  const places = ["2 People Blocked Main Street, use 800 Pine Avenue, Seattle, WA 98101", "400 Market Street, San Francisco, parking at 50 Main Street, Oakland, CA 94607",
    "400 Market Street, San Francisco, CA 94105, parking at 50 Main Street, Oakland, CA 94607", "12 Oak Lane, Mill Valley, CA 94941", "12 Oak Lane, CA 94941"];
  const box = mailbox(...places.map((place): Told => ({ subject: "Appointment confirmed", kind: "appointment", body: FILLER + "\nAppointment on January 8, 2027 at 11:30 AM\nLocation: " + place })));
  await box.read();
  assert.deepEqual(places.map((_, n) => box.facts("m" + n)?.segments[0]?.place), [undefined, "400 Market Street, San Francisco", "400 Market Street, San Francisco, CA 94105", "12 Oak Lane, CA 94941", "12 Oak Lane, CA 94941"]);
});

test("the names and places Home shows are kept", async () => {
  const box = mailbox(
    { subject: "Your appointment with Dr. Maya Chen is confirmed", kind: "appointment", body: FILLER + "\nAppointment with Dr. Maya Chen on January 8, 2027 at 11:30 AM\nLocation: 450 Sutter Street, Suite 1200, San Francisco, CA 94108\n" },
    { subject: "Your stay at The Hotel at Monterey Bay is confirmed", body: FILLER + "\nCheck-in: January 8, 2027\nCheck-out: January 10, 2027" },
    { subject: "Booking confirmed", body: FILLER + "\nThank you for your stay at Hilton Union Square.\nCheck-in: January 12, 2027\nCheck-out: January 13, 2027" },
    { subject: "Your Hertz rental is confirmed", from: "Hertz", body: FILLER + "\nPick-up: January 8, 2027 10:00 AM\nPick-up location: Seattle Airport (SEA)\nReturn: January 9, 2027 10:00 AM" },
    { subject: "Your tickets for Rigoletto", kind: "event", body: FILLER + "\nTicket confirmation\nVenue: 301 Van Ness Avenue, San Francisco, CA\n" },
    { subject: "Your tickets", kind: "event", text: "Ticket confirmation. Event: Northern Lights Orchestra", body: "Ticket confirmation\nEvent: Northern Lights Orchestra\nVenue: Orpheum Theatre\n" },
  );
  await box.read();
  const found = [0, 1, 2, 3].map((n) => box.facts("m" + n)!.segments[0]!);
  assert.deepEqual(found.map(({ title }) => title), ["Appointment with Dr. Maya Chen", "Stay at The Hotel at Monterey Bay", "Stay at Hilton", "Hertz pick-up"]);
  assert.deepEqual([found[0]!.place, found[3]!.place], ["450 Sutter Street, Suite 1200, San Francisco, CA 94108", "Seattle (SEA)"]);
  assert.deepEqual([box.facts("m4")?.ticket, box.facts("m5")?.ticket], [{ title: "Rigoletto", place: "301 Van Ness Avenue, San Francisco, CA" }, { title: "Northern Lights Orchestra" }]);
});

test("emails that can't be read go behind the ones never tried, and wait longer each time", async () => {
  const box = mailbox(...Array.from({ length: 12 }, (_, n) => flight("bad" + n)), flight("good"));
  for (let n = 0; n < 12; n++) box.empty.add("bad" + n);
  await box.read("UTC", 10);
  assert.equal(box.facts("good"), undefined);
  box.pass(2 * 60_000);
  await box.read("UTC", 3);
  assert.deepEqual([box.facts("good")?.segments.length, box.asked.length], [1, 13]);
  box.pass(1000);
  await box.read();
  const first = box.asked.length;
  assert.equal(first, 23, "the first ten again, and not the two just tried");
  box.pass(2 * 60_000);
  await box.read();
  assert.equal(box.asked.length, first + 2, "one that failed twice waits half an hour");
  box.empty.clear();
  box.pass(31 * 60_000);
  await box.read();
  assert.equal(box.facts("bad11")?.segments.length, 1);
});

test("it says when to come back, and leaves a mailbox that isn't answering alone meanwhile", async () => {
  const MIN = 60_000;
  const box = mailbox(...Array.from({ length: 5 }, (_, n) => flight("m" + n)));
  assert.equal(await box.read("UTC", 3), NOW + 2 * MIN);
  assert.equal(await box.read("UTC", 3), undefined);
  const down = mailbox(...Array.from({ length: 20 }, (_, n) => flight("m" + n)));
  for (let n = 0; n < 20; n++) down.broken.add("m" + n);
  assert.equal(await down.read(), NOW + 10 * MIN);
  const asked = down.asked.length;
  assert.ok(asked <= 10);
  for (let n = 0; n < 5; n++) { down.pass(MIN); assert.equal(await down.read(), NOW + 10 * MIN); }
  assert.equal(down.asked.length, asked);
  down.broken.clear();
  down.pass(6 * MIN);
  assert.equal(await down.read(), undefined);
  assert.equal(down.facts("m19")?.segments.length, 1);
});

test("emails that run out of time go behind the ones never tried, and one stopped on purpose isn't counted", async () => {
  const sql = memorySql(), asked: string[] = [];
  let now = NOW;
  const store = new MailFactsStore(sql, new WholeMail(), () => now);
  const mails = Array.from({ length: 9 }, (_, n): IncomingMail => ({ id: "gmail:k:" + (n < 8 ? "slow" + n : "trip"), thread: "t" + n, from: { name: "Alaska Airlines" }, subject: "Your trip to Seattle is confirmed", text: "", at: NOW - n * HOUR, canReply: false, kind: "travel" }));
  const pass = (deadline: AbortSignal) => {
    const source = { app: "gmail", account: "a", key: "k", multi: false, run: async (_tool: string, args: any) => {
      asked.push(args.message_id);
      if (args.message_id === "trip") return { messageId: "trip", threadId: "t", payload: { mimeType: "text/plain", body: { data: Buffer.from(FILLER + "\n" + FLIGHT).toString("base64url") } } };
      return new Promise((_, reject) => deadline.addEventListener("abort", () => reject(deadline.reason), { once: true }));
    } } as unknown as MailSource;
    return store.read(source, mails, "UTC", 8, deadline);
  };
  const stopped = new AbortController();
  const stopping = pass(stopped.signal);
  stopped.abort();
  await stopping;
  assert.deepEqual(sql.exec("SELECT id FROM mail_unread WHERE id LIKE '%slow%'").toArray(), []);
  now += HOUR;
  const next = await pass(AbortSignal.timeout(30));
  asked.length = 0;
  now = next!;
  await pass(AbortSignal.timeout(30));
  assert.equal(asked[0], "trip");
  assert.equal(store.get("gmail:k:trip")?.segments.length, 1);
});

test("three readers who share one failed fetch count one failure, and Outlook has nothing to come back for", async () => {
  const box = mailbox(flight("trip"));
  box.broken.add("trip");
  const back = await Promise.all([box.read(), box.read(), box.read()]);
  assert.deepEqual([box.asked.length, back], [1, [1, 1, 1].map(() => NOW + 2 * 60_000)]);
  box.broken.clear();
  box.pass(2 * 60_000);
  await box.read();
  assert.equal(box.facts("trip")?.segments.length, 1);
  assert.equal(await box.outlook(), undefined);
});

test("an answer without the email's words is asked for again, and the preview's trip stays meanwhile", async () => {
  const box = mailbox({ ...flight("trip"), text: FLIGHT });
  box.empty.add("trip");
  await box.read();
  assert.equal(box.facts("trip"), undefined);
  assert.equal(box.cards()[0]?.card?.type, "flight");
  box.empty.clear();
  box.pass(2 * 60_000);
  await box.read();
  assert.equal(box.facts("trip")?.segments.length, 1);
});

test("a time read for one time zone is never shown in another", async () => {
  const box = mailbox({ subject: "Your appointment is confirmed", kind: "appointment", body: FILLER + "\nAppointment on January 8, 2027 at 11:30 AM" });
  await box.read();
  assert.match(box.cards()[0]!.title, /11:30/);
  box.broken.add("m0");
  await box.read("America/Los_Angeles");
  assert.deepEqual(box.cards("America/Los_Angeles").filter(({ card }) => card), []);
  box.broken.clear();
  box.pass(11 * 60_000);
  await box.read("America/Los_Angeles");
  assert.equal(box.facts()?.segments[0]?.start, Date.UTC(2027, 0, 8, 19, 30));
});

test("a trip somebody only quotes or disowns is not his, and one passed on to him is", async () => {
  const html = FLIGHT.replaceAll("\n", "<br>"), subject = "Re: your flight is confirmed";
  const box = mailbox(
    { subject, html: "<div>That was not my flight.</div><blockquote type=\"cite\"><div>" + html + "</div></blockquote>" },
    { subject, body: "Thanks, booking confirmed!\n\nOn Mon, Dec 14, 2026 at 9:00 AM Alaska Airlines\n<no-reply@alaskaair.test> wrote:\n" + FLIGHT },
    { subject: "Fwd: your flight is confirmed", body: "This is not mine, wrong person.\n\n---------- Forwarded message ---------\n" + FLIGHT },
    { subject: "Fwd: your flight is confirmed", body: "Our flights!\n\n---------- Forwarded message ---------\n" + FLIGHT },
    { subject: "Fwd: your flight is confirmed", html: "<div>Our flights!</div><blockquote type=\"cite\"><div>Begin forwarded message:</div><div>" + html + "</div></blockquote>" },
    { subject: "Fwd: your flight is confirmed", html: "<div>Our flights!</div><div>Begin forwarded message:</div><br><blockquote type=\"cite\"><div>" + html + "</div></blockquote>" },
    { subject, html: "<div>That was not my flight.</div><div id=\"divRplyFwdMsg\"><hr><b>From:</b> Alaska<br><b>Sent:</b> Monday<br><b>To:</b> Me<br><b>Subject:</b> Your flight</div><div>" + html + "</div>" },
    { subject: "FW: your flight is confirmed", html: "<div>Our flights</div><div id=\"divRplyFwdMsg\"><b>From:</b> Alaska<br><b>Sent:</b> Monday<br><b>Subject:</b> Your flight</div><div>" + html + "</div>" },
    { subject: "Fwd: your flight is confirmed", body: "I no longer need a taxi; here are our flights.\n\n---------- Forwarded message ---------\n" + FLIGHT },
    { subject: "Your flight is confirmed", html: "<blockquote style=\"margin:0\">" + html + "</blockquote>" },
  );
  await box.read();
  assert.deepEqual(Array.from({ length: 10 }, (_, n) => box.facts("m" + n)?.segments.length), [0, 0, 0, 1, 1, 1, 0, 1, 1, 1]);
});

test("a flight past what Remy reads leaves the preview's own trip standing, and one deep in a long email is found", async () => {
  const box = mailbox({ ...flight("deep"), body: FILLER.repeat(60) + FLIGHT }, { ...flight("beyond"), text: FLIGHT, body: FILLER.repeat(200) + FLIGHT });
  await box.read();
  assert.equal(box.facts("deep")?.segments.length, 1);
  assert.equal(box.facts("beyond")?.partial, true);
  assert.equal(box.cards()[0]?.card?.type, "flight");
});

test("a hostile email a megabyte long can't hold up the home", async () => {
  for (const seed of ["<", "<" + "a".repeat(1_000_000), "<div ", "From: ", "From: Sent: ", "<a<", "<blockquote type=cite>", "<p>On 1 ", "\n", "\t \n", "-", "Jan 8 11:30 AM ", "AC 123 SFO to SEA Jan 8 8:15 AM "]) for (const mime of ["html", "body"] as const) {
    const box = mailbox({ subject: "Your booking is confirmed", [mime]: "<div>Your booking is confirmed</div>" + seed.repeat(Math.ceil(1_000_000 / seed.length)) });
    const started = performance.now();
    await box.read();
    const ms = performance.now() - started;
    assert.ok(ms < 3000, `${JSON.stringify(seed)} in ${mime}: ${ms}`);
  }
});

test("only the judge's decisions, a printed day and its own few words are kept", () => {
  const mail = { from: { name: "Dana" }, subject: "Notes", text: "Please bring my marmalade to the shed by January 8.", at: NOW };
  const says = (why: string, due: string | null = null) => keepable({ matters: true, reply: "yes", act: "draft", why, due }, mail);
  assert.deepEqual(says("Please bring my marmalade to the shed", "by January 8, the shed"), { matters: true, reply: "yes", act: "draft", day: Date.UTC(2027, 0, 8) });
  assert.deepEqual(says("Wants something brought over", "January 9"), { matters: true, reply: "yes", act: "draft", why: "Wants something brought over" });
  assert.equal(says("Needs ID ４１５０").why, undefined);
  const other = { ...mail, subject: "Lunch", text: "Bring the blue marmalade." };
  assert.equal(keepable({ matters: true, reply: "yes", act: "draft", why: "Bring The Blue Marmalade", due: null }, mail, [mail, other]).why, undefined, "nor the words of an email asked about with it");
});
