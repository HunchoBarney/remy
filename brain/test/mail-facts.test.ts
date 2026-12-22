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
  const cards = (zone = "UTC") => new MailActions(sql).candidates(mails.map((mail) => ({ ...mail, facts: store.get(mail.id) })), now, {}, { timeZone: zone, localOnly: true }).map(({ suggestion }) => suggestion);
  return { sql, store, asked, broken, empty, read, cards, pass: (ms: number) => { now += ms; }, facts: (id = "m0") => store.get("gmail:k:" + id), stored: () => JSON.stringify([sql.exec("SELECT * FROM mail_facts").toArray(), sql.exec("SELECT * FROM mail_unread").toArray()]) };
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

test("the names and places Home shows are kept", async () => {
  const box = mailbox(
    { subject: "Your appointment is confirmed", kind: "appointment", body: FILLER + "\nAppointment with Dr. Maya Chen on January 8, 2027 at 11:30 AM\nLocation: 450 Sutter Street, Suite 1200, San Francisco, CA 94108\n" },
    { subject: "Your booking at The Alder House is confirmed", body: FILLER + "\nThank you for booking at The Alder House.\nCheck-in: January 8, 2027\nCheck-out: January 10, 2027" },
    { subject: "Booking confirmed", body: FILLER + "\nYour stay at Hotel Max is booked.\nCheck-in: January 12, 2027\nCheck-out: January 13, 2027" },
    { subject: "Your Hertz rental is confirmed", from: "Hertz", body: FILLER + "\nPick-up: January 8, 2027 10:00 AM\nPick-up location: Seattle Airport (SEA)\nReturn: January 9, 2027 10:00 AM" },
    { subject: "Your tickets for Rigoletto", kind: "event", body: FILLER + "\nTicket confirmation\nVenue: 301 Van Ness Avenue, San Francisco, CA\n" },
  );
  await box.read();
  const found = [0, 1, 2, 3].map((n) => box.facts("m" + n)!.segments[0]!);
  assert.deepEqual(found.map(({ title }) => title), ["Appointment with Dr. Maya Chen", "Stay at The Alder House", "Stay at Hotel Max", "Hertz pick-up"]);
  assert.deepEqual([found[0]!.place, found[3]!.place], ["450 Sutter Street, Suite 1200, San Francisco, CA 94108", "Seattle (SEA)"]);
  assert.deepEqual(box.facts("m4")?.ticket, { title: "Rigoletto", place: "301 Van Ness Avenue, San Francisco, CA" });
});

test("emails that keep failing go behind the ones never tried, and wait longer each time", async () => {
  const box = mailbox(...Array.from({ length: 12 }, (_, n) => flight("bad" + n)), flight("good"));
  for (let n = 0; n < 12; n++) box.broken.add("bad" + n);
  await box.read();
  assert.equal(box.facts("good"), undefined);
  box.pass(2 * 60_000);
  await box.read();
  assert.equal(box.facts("good")?.segments.length, 1);
  const first = box.asked.length;
  box.pass(1000);
  await box.read();
  const twice = box.asked.slice(10, first).filter((id) => id !== "good" && box.asked.indexOf(id) < 10);
  assert.ok(twice.length && twice.every((id) => !box.asked.slice(first).includes(id)), "one that failed twice waits");
  box.broken.clear();
  for (let n = 0; n < 2; n++) { box.pass(25 * HOUR); await box.read(); }
  assert.equal(box.facts("bad11")?.segments.length, 1);
});

test("it says when more is left to read soon, and not when the mailbox itself is failing", async () => {
  const box = mailbox(...Array.from({ length: 5 }, (_, n) => flight("m" + n)));
  assert.equal(await box.read("UTC", 3), true);
  assert.equal(await box.read("UTC", 3), false);
  const down = mailbox(...Array.from({ length: 20 }, (_, n) => flight("m" + n)));
  for (let n = 0; n < 20; n++) down.broken.add("m" + n);
  assert.equal(await down.read(), false);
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
  box.pass(2 * 60_000);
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
    { subject: "Your flight is confirmed", html: "<blockquote style=\"margin:0\">" + html + "</blockquote>" },
  );
  await box.read();
  assert.deepEqual([0, 1, 2, 3, 4, 5].map((n) => box.facts("m" + n)?.segments.length), [0, 0, 0, 1, 1, 1]);
});

test("a flight past what Remy reads leaves the preview's own trip standing, and one deep in a long email is found", async () => {
  const box = mailbox({ ...flight("deep"), body: FILLER.repeat(60) + FLIGHT }, { ...flight("beyond"), text: FLIGHT, body: FILLER.repeat(200) + FLIGHT });
  await box.read();
  assert.equal(box.facts("deep")?.segments.length, 1);
  assert.equal(box.facts("beyond")?.partial, true);
  assert.equal(box.cards()[0]?.card?.type, "flight");
});

test("a hostile email a megabyte long can't hold up the home", async () => {
  for (const seed of ["<", "<div ", "<a<", "<blockquote type=cite>", "<p>On 1 ", "\n", "\t \n", "-", "Jan 8 11:30 AM ", "AC 123 SFO to SEA Jan 8 8:15 AM "]) for (const mime of ["html", "body"] as const) {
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
});
