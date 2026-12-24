import assert from "node:assert/strict";
import { test } from "node:test";
import { appointmentCard, dueCard, groupTrips, shownName, shownPlace, tripCard } from "../src/cards.ts";
import { AIRPORTS, readDue, readItinerary, withoutReferences } from "../src/itinerary.ts";
import { MailActions, MAIL_RULE, MAIL_RULES } from "../src/mail-actions.ts";
import type { IncomingMail } from "../src/mail-source.ts";
import { memorySql } from "./sqlite.ts";
import * as F from "./fixtures/travel-mail.ts";

const home = "America/Los_Angeles";
const now = F.sent;
const iso = (at: number) => new Date(at).toISOString();
const mail = (one: { id: string; subject: string; text: string; at: number }, extra: Partial<IncomingMail> = {}): IncomingMail =>
  ({ ...one, thread: one.id.replace("gmail:", "t-"), from: { name: "Fixture sender" }, canReply: false, ...extra });

test("every airport zone is a real IANA zone", () => {
  for (const [code, [zone]] of Object.entries(AIRPORTS)) {
    assert.doesNotThrow(() => new Intl.DateTimeFormat("en-US", { timeZone: zone }), code);
  }
});

test("a flight confirmation yields both legs at the airports' local times, with the booking code", () => {
  const legs = readItinerary(F.flightMail, home);
  assert.deepEqual(legs.map((one) => [one.flight, one.from, one.to]), [["AC 563", "YVR", "SFO"], ["AC 568", "SFO", "YVR"]]);
  const back = legs[1];
  assert.equal(iso(back.start), "2026-12-22T02:40:00.000Z");
  assert.ok(back.end_known && back.end > back.start);
  assert.ok(legs.every((one) => one.confirmation === "QX7K2M"));
  assert.match(legs[0].quote, /Dec 18, 2026 AC 563 YVR → SFO Depart 7:05 AM/);
});

test("a schedule change keeps the new times and drops the superseded ones", () => {
  const legs = readItinerary(F.changedMail, home);
  assert.equal(legs.length, 1);
  assert.match(legs[0].quote, /New schedule|Air Canada flight AC 563/);
  assert.equal(legs[0].start, readItinerary(F.flightMail, home)[0].start);
});

test("a labeled flight across table cells still offers its flight, check-in, leave and packing steps", () => {
  const cells = ["Fri, Dec 18, 2026", "Flight AC 563", "departs 7:05 AM", "YVR", "arrives 9:31 AM", "SFO"];
  const body = `<table><tr><td>${cells.join("</td><td>")}</td></tr></table>`;
  const item = mail(F.flightMail, { text: "Booking confirmed", body });
  const card = new MailActions(memorySql()).candidates([item], now, {}, { timeZone: home, localOnly: true })[0]?.suggestion.card;
  assert.equal(card?.title, "Flight to SFO, Fri 7:05 am");
  assert.equal(card.zone, "America/Vancouver");
  assert.deepEqual(card.steps.map((step) => step.label), ["Add the flight to your calendar", "Check-in reminder", "Leave-by reminder", "Packing list"]);
  const flight = card.steps[0].events![0];
  assert.equal(flight.title, "Flight AC 563 YVR → SFO");
  assert.equal(flight.start, readItinerary(F.flightMail, home)[0].start);
  assert.equal(iso(flight.end), "2026-12-18T17:31:00.000Z");
});

test("cancelled bookings, fare sales and bills give no trip", () => {
  for (const one of [F.cancelledMail, F.saleMail, F.billMail]) assert.deepEqual(readItinerary(one, home), [], one.id);
});

test("car, hotel, tickets and an appointment are read with their own facts", () => {
  const [car] = readItinerary(F.carMail, home);
  assert.equal(car.kind, "car");
  assert.equal(car.company, "Hertz");
  assert.equal(iso(car.start), "2026-12-18T18:00:00.000Z");
  assert.equal(iso(car.end), "2026-12-22T00:00:00.000Z");
  const [hotel] = readItinerary(F.hotelMail, home);
  assert.equal(hotel.title, "Stay at Hotel Juniper Bay");
  assert.equal(hotel.all_day, true);
  assert.equal(hotel.confirmation, "77301459");
  const [park] = readItinerary(F.ticketMail, home);
  assert.equal(park.title, "Walt Disney World");
  assert.equal(park.all_day, true);
  assert.equal(Math.round((park.end - park.start) / 86_400_000), 2);
  assert.equal(park.place, "Magic Kingdom");
  const [show] = readItinerary(F.concertMail, home);
  assert.equal(show.title, "Northern Lights Orchestra");
  assert.equal(show.place, "Orpheum Theatre");
  assert.equal(show.end_known, false);
  const [dentist] = readItinerary(F.appointmentMail, home);
  assert.equal(dentist.kind, "appointment");
  assert.equal(dentist.title, "Appointment with Dr. Rivera Dental");
  assert.equal(iso(dentist.start), "2026-12-08T22:30:00.000Z");
  assert.equal(dentist.cancel_by, dentist.start - 86_400_000);
});

test("an appointment named only by its subject leaves out the day and time shown beside it", () => {
  const title = (subject: string) => readItinerary({ ...F.appointmentMail, subject, text: "Your appointment is confirmed for Tue, Dec 8, 2026 at 2:30 PM." }, home)[0].title;
  assert.deepEqual(["Appointment confirmed: December 8, 2:30 PM", "Your appointment on Tue, Dec 8 at 2:30 PM is confirmed", "Eye exam: Dec 8", "Follow-up visit booked", "Jan 8 at 11:30 AM - eye exam"].map(title),
    ["Appointment", "Your appointment", "Eye exam", "Follow-up visit", "eye exam"]);
});

test("flight, car and hotel emails make one trip card that one yes can act on", () => {
  const segments = [F.flightMail, F.carMail, F.hotelMail].flatMap((one) => readItinerary(one, home));
  const trips = groupTrips(segments);
  assert.equal(trips.length, 1);
  const card = tripCard(trips[0], now, home)!;
  assert.equal(card.type, "trip");
  assert.equal(card.title, "Flight to SFO, Fri 7:05 am");
  assert.equal(card.subtitle, "Trip to San Francisco · Dec 18 – 21");
  assert.deepEqual(card.steps.map((one) => one.label), ["Add 2 flights to your calendar", "Add the hotel stay", "Add car pick-up and return",
    "Check-in reminder", "Leave-by reminder", "Packing list"]);
  assert.ok(card.steps.every((one) => one.checked));
  assert.equal(card.steps[0].events!.length, 2);
  assert.equal(card.steps[2].events!.length, 2);
  const checkIn = card.steps[3];
  assert.equal(checkIn.task!.due, segments[0].start - 86_400_000);
  assert.match(checkIn.detail!, /24 h before departure/);
  assert.match(card.steps[4].detail!, /3 h before an international flight/);
  assert.deepEqual(card.steps[5].task!.notes!.split("\n"), ["• Passport", "• Phone charger", "• Medications", "• Clothes for 3 nights", "• Toiletries"]);
  assert.deepEqual(card.facts.map((one) => one.label), ["Flight", "Car", "Hotel", "Flight", "Confirmation"]);
  assert.equal(card.facts.at(-1)!.value, "QX7K2M (flight) · H48211907 (car) · 77301459 (hotel)");
  assert.ok(!card.facts.some((one) => one.label === "Weather"));
  assert.ok(!card.steps.some((one) => one.label === "Documents to check"));
});

test("the packing list counts the nights he is away, however late he flies home", () => {
  const clothes = (...mails: IncomingMail[]) => {
    const card = tripCard(groupTrips(mails.flatMap((one) => readItinerary(one, home)))[0], now, home)!;
    return card.steps.find((one) => one.label === "Packing list")!.detail!.match(/Clothes for [^,]+/)![0];
  };
  const back = (day: string, arrive: string) => mail(F.flightMail, { text: F.flightMail.text.replace("Mon, Dec 21, 2026", day).replace("Arrive 8:59 PM", "Arrive " + arrive) });
  const stay = (day: string) => mail(F.hotelMail, { text: F.hotelMail.text.replace("Monday, December 21, 2026", day).replace("3 nights, ", "") });
  assert.equal(clothes(back("Sun, Dec 20, 2026", "8:59 PM")), "Clothes for 2 nights");
  assert.equal(clothes(back("Sat, Dec 19, 2026", "8:59 PM")), "Clothes for 1 night");
  assert.equal(clothes(back("Sun, Dec 20, 2026", "8:59 PM"), stay("Sunday, December 20, 2026")), "Clothes for 2 nights");
  assert.equal(clothes(stay("Sunday, December 20, 2026")), "Clothes for 2 nights");
});

test("rental pickup and return use their own airports and local times, without guessing a one-way drop-off", () => {
  const rental = (extra: string) => {
    const item = mail(F.carMail, { text: F.carMail.text.replace("Vehicle:", extra + " Vehicle:") });
    const [offer] = new MailActions(memorySql()).candidates([item], now, {}, { timeZone: home, localOnly: true });
    return offer.suggestion.card!;
  };
  const places = (extra: string) => rental(extra).steps[0].events!.map((event) => event.place);
  const pickup = "San Francisco (SFO)";
  assert.deepEqual(places(""), [pickup, pickup]);
  assert.deepEqual(places("Return location: Los Angeles International Airport (LAX)."), [pickup, "Los Angeles (LAX)"]);
  assert.deepEqual(places("Drop-off location: Downtown office."), [pickup, undefined]);
  assert.deepEqual(places("Return location: SAN JOSE DOWNTOWN."), [pickup, undefined]);
  assert.deepEqual(places("Return location: SAN FRANCISCO DOWNTOWN."), [pickup, undefined]);
  assert.deepEqual(places("Return location: SAN."), [pickup, "San Diego (SAN)"]);
  assert.deepEqual(places("One-way rental."), [pickup, undefined]);
  const trip = rental("Drop-off location: JFK.");
  const back = trip.steps[0].events![1];
  assert.equal(back.place, "New York (JFK)");
  assert.equal(iso(back.start), "2026-12-21T21:00:00.000Z");
  assert.match(trip.facts[0].value, /return Mon, Dec 21 4:00 pm/);
});

test("weather and documents appear only with a citation, and an uncited claim is never used", () => {
  const trip = groupTrips(readItinerary(F.flightMail, home))[0];
  const uncited = tripCard(trip, now, home, [
    { text: "Rain 2026-12-18 to 2026-12-21; pack a rain jacket.", sources: [] },
    { text: "US entry needs a valid passport.", sources: [] },
  ])!;
  assert.ok(!uncited.facts.some((one) => one.label === "Weather"));
  assert.ok(!uncited.steps.some((one) => one.label === "Documents to check"));
  const cited = tripCard(trip, now, home, [
    { text: "Showers 2026-12-18 to 2026-12-21; pack a rain jacket.", sources: [{ url: "https://weather.gov/forecast" }] },
    { text: "Canadian citizens need a valid passport to enter the US by air.", sources: [{ url: "https://travel.gc.ca/destinations/united-states" }] },
  ])!;
  assert.equal(cited.facts.find((one) => one.label === "Weather")?.url, "https://weather.gov/forecast");
  assert.match(cited.steps.find((one) => one.label === "Packing list")!.task!.exact!.notes!, /rain jacket\. \(https:\/\/weather\.gov\/forecast\)/);
  const docs = cited.steps.find((one) => one.label === "Documents to check")!;
  assert.deepEqual(docs.sources, [{ url: "https://travel.gc.ca/destinations/united-states" }]);
  assert.match(cited.steps.find((one) => one.label === "Packing list")!.detail!, /^Passport/);
});

test("a check-in time from research replaces the 24-hour default; past steps are left out", () => {
  const trip = groupTrips(readItinerary(F.flightMail, home))[0];
  const opens = trip[0].start - 36 * 3_600_000;
  assert.equal(tripCard(trip, now, home, [], opens)!.steps.find((one) => one.label === "Check-in reminder")!.task!.due, opens);
  const late = tripCard(trip, trip[0].start + 3_600_000, home)!;
  assert.ok(!late.steps.some((one) => one.label === "Check-in reminder" || one.label === "Leave-by reminder"));
  assert.equal(late.steps[0].events!.length, 1);
  assert.equal(tripCard(trip, trip[1].end + 1, home), undefined);
});

test("tickets alone are an event card with the dates on the calendar and no packing", () => {
  const card = tripCard(groupTrips(readItinerary(F.ticketMail, home))[0], now, home)!;
  assert.equal(card.type, "event");
  assert.equal(card.title, "Walt Disney World, Jan 9 – 10");
  assert.deepEqual(card.steps.map((one) => one.label), ["Add Walt Disney World to your calendar"]);
  assert.equal(card.steps[0].events![0].all_day, true);
});

test("a ticket with an hour-only time is a timed event, not an all-day admission", () => {
  const [concert] = readItinerary({ id: "gmail:fx-concert", subject: "Your tickets for Northern Lights Live", at: now,
    text: "Order confirmed. Date: Sat, Dec 12, 2026 at 7 PM. Venue: Rogers Arena" }, home);
  assert.equal(concert.all_day, undefined);
  assert.equal(iso(concert.start), "2026-12-13T03:00:00.000Z");
});

test("an appointment adds the visit and a reminder the day before", () => {
  const card = appointmentCard(readItinerary(F.appointmentMail, home)[0], now, home)!;
  assert.equal(card.title, "Appointment with Dr. Rivera Dental, Tue 2:30 pm");
  assert.deepEqual(card.steps.map((one) => one.label), ["Add to your calendar", "Reminder the day before"]);
  assert.ok(card.facts.some((one) => one.label === "Cancel by"));
});

test("an appointment's printed time zone wins over home's", () => {
  const [visit] = readItinerary({ id: "gmail:fx-zone", subject: "Appointment confirmed", at: now,
    text: "Your appointment with Dr. Lee is confirmed. Date: Dec 18, 2026 at 3:00 PM PST." }, "America/New_York");
  assert.equal(iso(visit.start), "2026-12-18T23:00:00.000Z");
  assert.equal(visit.zone, "America/Los_Angeles");
  const [plain] = readItinerary({ id: "gmail:fx-zone", subject: "Appointment confirmed", at: now,
    text: "Your appointment with Dr. Lee is confirmed. Date: Dec 18, 2026 at 3:00 PM. Please arrive early." }, "America/New_York");
  assert.equal(iso(plain.start), "2026-12-18T20:00:00.000Z");
});

test("bills and renewals become one to-do with the due date and amount from the email", () => {
  const bill = readDue({ ...F.billMail, from: "Xfinity" }, home)!;
  assert.equal(bill.type, "bill");
  assert.equal(bill.amount, "$48.00");
  assert.equal(new Date(bill.due).toISOString().slice(0, 10), "2026-12-17");
  const card = dueCard({ source: F.billMail.id, notice: bill, url: "https://mail.google.com/mail/u/0/#all/t", now, home })!;
  assert.equal(card.title, "Pay Xfinity bill, due Thu, Dec 17");
  assert.equal(card.steps[0].label, "Add to to-dos");
  assert.equal(card.steps[0].task!.due, bill.due - 2 * 86_400_000);
  assert.deepEqual([card.steps[0].task!.title, card.steps[0].task!.notes], ["Pay Xfinity bill", "Due Thu, Dec 17"]);
  assert.equal(card.steps[0].task!.exact!.title, "Pay Xfinity bill, $48.00");
  assert.match(card.steps[0].task!.exact!.notes!, /mail\.google\.com/);
  const renewal = readDue({ ...F.renewalMail, from: "Streamly" }, home)!;
  assert.equal(renewal.type, "renewal");
  assert.equal(renewal.amount, "$119.99");
  assert.equal(renewal.autopay, true);
  assert.equal(readDue({ ...F.billMail, subject: "Thank you for your payment", from: "Xfinity" }, home), undefined);
});

test("a bill's amount is read whole, with or without thousands separators", () => {
  const amount = (text: string) => readDue({ id: "gmail:fx-amount", subject: "Your bill", text, at: now, from: "Hydro" }, home)?.amount;
  assert.equal(amount("Amount due: $1234.56 by Dec 17, 2026"), "$1234.56");
  assert.equal(amount("Amount due: $1000.00 by Dec 17, 2026"), "$1000.00");
  assert.equal(amount("Amount due: $1,234.56 by Dec 17, 2026"), "$1,234.56");
  assert.equal(amount("Amount due: 1234.56 USD by Dec 17, 2026"), "1234.56 USD");
});

test("Home gets one typed card per trip with its own rule, and no separate offers for the emails in it", () => {
  const actions = new MailActions(memorySql());
  const items = [F.flightMail, F.carMail, F.hotelMail, F.ticketMail, F.billMail, F.saleMail, F.appointmentMail].map((one) => mail(one));
  const found = actions.candidates(items, now, {}, { timeZone: home, localOnly: true });
  const cards = found.filter((one) => one.suggestion.card);
  assert.deepEqual(cards.map((one) => [one.suggestion.rule.id, one.suggestion.card!.type]).sort(), [
    [MAIL_RULES.appointment.id, "appointment"], [MAIL_RULES.bill.id, "bill"], [MAIL_RULES.event.id, "event"], [MAIL_RULES.travel.id, "trip"],
  ].sort());
  const trip = cards.find((one) => one.suggestion.card!.type === "trip")!;
  assert.equal(trip.suggestion.id, MAIL_RULE.id + ":" + F.flightMail.id);
  assert.equal(trip.suggestion.source!.length, 3);
  assert.deepEqual(trip.suggestion.mail_actions, []);
  const covered = new Set(cards.flatMap((one) => one.suggestion.card!.sources));
  assert.ok(!found.some((one) => !one.suggestion.card && covered.has(one.item!)));
  assert.ok(!found.some((one) => one.item === F.saleMail.id && one.suggestion.card));
});

test("the reader uses the email's full body when the feed's one-line text is cut short", () => {
  const actions = new MailActions(memorySql());
  const short = mail(F.flightMail, { text: "Your trip is confirmed. Booking reference: QX7K2M.", body: F.flightMail.text.replaceAll(". ", ".\n") });
  const [card] = actions.candidates([short], now, {}, { timeZone: home, localOnly: true }).filter((one) => one.suggestion.card);
  assert.equal(card.suggestion.card!.title, "Flight to SFO, Fri 7:05 am");
  assert.equal(actions.candidates([{ ...short, body: undefined }], now, {}, { timeZone: home, localOnly: true }).filter((one) => one.suggestion.card).length, 0);
});

test("the shared mail classifier picks the reader: a bill reads only as a bill, and booking mail never becomes a bill", () => {
  const actions = new MailActions(memorySql());
  const typed = (item: IncomingMail) => actions.candidates([item], now, {}, { timeZone: home, localOnly: true }).flatMap((one) => one.suggestion.card ? [one.suggestion.card.type] : []);
  assert.deepEqual(typed(mail(F.flightMail, { kind: "travel" })), ["trip"]);
  assert.deepEqual(typed(mail(F.billMail, { kind: "bill" })), ["bill"]);
  assert.deepEqual(typed(mail(F.billMail, { kind: "travel" })), []);
  assert.deepEqual(typed(mail(F.flightMail, { kind: "account" })), []);
});

test("a calendar title taken from a subject carries no booking or account reference", () => {
  assert.equal(withoutReferences("Dental cleaning (Conf: XK29P7)"), "Dental cleaning");
  assert.equal(withoutReferences("Your visit - Ref #A12345"), "Your visit");
  assert.equal(withoutReferences("Physio session, booking no. BK-20391"), "Physio session");
  assert.equal(withoutReferences("Haircut at Studio 54 on Dec 15"), "Haircut at Studio 54 on Dec 15");
  const [visit] = readItinerary({ ...F.appointmentMail, subject: "Physio session confirmed, booking no. BK-20391", text: F.appointmentMail.text.replace(/Dr\. Rivera Dental/g, "the clinic") }, home);
  assert.ok(visit && !/BK-20391/.test(visit.title), visit?.title);
});

test("what a yes writes by default names the trip, place and provider as the card shows them, and leaves amounts and email links for the person to include", () => {
  const [visit] = readItinerary(F.appointmentMail, home);
  const card = appointmentCard(visit, now, home)!;
  assert.equal(card.steps[0].events![0].title, visit.title);
  assert.equal(card.steps[0].events![0].place, undefined);
  const trip = tripCard(groupTrips([F.flightMail, F.carMail, F.hotelMail].flatMap((one) => readItinerary(one, home)))[0], now, home, [])!;
  const written = JSON.stringify(trip.steps.map((step) => [step.events, step.task && (({ exact, ...rest }) => rest)(step.task)]));
  for (const named of ["SFO", "AC 563", "Hertz", "Juniper"]) assert.ok(written.includes(named), named);
  assert.ok(!/QX7K2M|https?:/.test(written));
  const bill = dueCard({ source: F.billMail.id, notice: readDue({ ...F.billMail, from: "Xfinity" }, home)!, url: "https://mail.google.com/mail/u/0/#all/t", now, home })!;
  const task = bill.steps[0].task!;
  assert.ok(!/\$|mail\.google/.test(task.title + task.notes));
  assert.match(task.exact!.title! + task.exact!.notes!, /\$48\.00[\s\S]*mail\.google\.com/);
});

test("a calendar location is a known airport named from the catalog, never text from the mail", () => {
  assert.equal(shownPlace("Rivera Dental, 412 Pine St"), undefined);
  assert.equal(shownPlace("1375 E Buena Vista Dr, Orlando, FL 32830"), undefined);
  assert.equal(shownPlace("412 Pine St, door code 4821"), undefined);
  assert.equal(shownPlace("Suite 3, buzz #12 at the side gate"), undefined);
  assert.equal(shownPlace("Clinic, call (415) 555-0134 on arrival"), undefined);
  const [visit] = readItinerary({ ...F.appointmentMail, text: F.appointmentMail.text.replace(/Location: [^\n.;]*/, "Location: 412 Pine St, door code 4821") }, home);
  const card = appointmentCard(visit, now, home)!;
  assert.equal(card.steps[0].events![0].place, undefined);
});

test("a bill's default to-do names the provider only when the label carries no money, figures or account words", () => {
  assert.equal(shownName("Pay Xfinity bill"), true);
  assert.equal(shownName("Pay Hydro - balance $412.08 bill"), false);
  assert.equal(shownName("Pay Acct 4471 bill"), false);
  const notice = { ...readDue({ ...F.billMail, from: "Xfinity" }, home)!, title: "Pay Hydro (balance 412.08) bill" };
  const task = dueCard({ source: F.billMail.id, notice, now, home })!.steps[0].task!;
  assert.equal(task.title, "Pay a bill");
  assert.doesNotMatch(task.exact!.title!, /Hydro|412/);
});

test("a default write names an appointment, stay or event only when its name carries no money, figures, codes or contact words", () => {
  assert.equal(shownName("Appointment with Dr. Rivera Dental"), true);
  assert.equal(shownName("Dental appointment confirmed - $45 copay due at visit"), false);
  assert.equal(shownName("Cleaning, call 415-555-0142 to reschedule, gate code 4471"), false);
  assert.equal(shownName("Stay at The Lofts Lockbox K-4471"), false);
  assert.equal(shownName("Hamilton Order A7731X Section"), false);
  assert.equal(shownName("Pay billing@chase.com bill"), false);
  assert.equal(shownName("Pay chase.com bill"), false);
  assert.equal(shownName("Pay https://pay.example bill"), false);
  assert.equal(shownName("Appointment with St. Mary Clinic"), true);
  const at = now + 3 * 86_400_000;
  const seg = (kind: "appointment" | "hotel" | "event", title: string, place?: string) => ({ kind, source: "m1", title, start: at, end: at + 3_600_000, zone: home, ...(place ? { place } : {}) }) as never;
  const appt = appointmentCard(seg("appointment", "Dental appointment confirmed - $45 copay due at visit", "12 Elm St Unit 3, keypad 4471"), now, home)!;
  assert.equal(appt.steps[0].events![0].title, "Appointment");
  assert.equal(appt.steps[0].events![0].place, undefined);
  assert.match(appt.steps[1].task!.title, /^Appointment tomorrow at /);
  const stay = tripCard([seg("hotel", "Stay at The Lofts Lockbox K-4471", "The Lofts Lockbox K-4471")], now, home)!;
  const written = JSON.stringify(stay.steps.map((step) => [step.events, step.task]));
  assert.doesNotMatch(written, /4471|Lockbox/);
  assert.match(written, /Hotel stay/);
  const show = tripCard([seg("event", "Hamilton Order A7731X Section")], now, home)!;
  assert.equal(show.steps[0].events![0].title, "Event");
});

test("no address, venue, code, fee or instruction from mail is written as a location, in any form", () => {
  assert.equal(shownPlace("12 Elm St Unit 3, keypad 4471"), undefined);
  assert.equal(shownPlace("12 Elm St, ring 4471"), undefined);
  assert.equal(shownPlace("12 Elm St, side entrance 4471"), undefined);
  assert.equal(shownPlace("doxy.me/drrivera"), undefined);
  assert.equal(shownPlace("meet.google.com/abc-defg-hij"), undefined);
  assert.equal(shownPlace("zoom.us/my/drrivera"), undefined);
  assert.equal(shownPlace("12 Elm St, copay 45.00 USD due at visit"), undefined);
  assert.equal(shownPlace("１２ Elm St, ４４７１"), undefined);
  assert.equal(shownPlace("St. Mary Clinic, 412 Pine St"), undefined);
  assert.equal(shownPlace("Zoom meeting ID 812 345 678"), undefined);
  assert.equal(shownPlace("Microsoft Teams meeting 290 557 349 712"), undefined);
  assert.equal(shownPlace("Google Meet abc-defg-hij"), undefined);
  assert.equal(shownPlace("Unit 4, combo 452"), undefined);
  assert.equal(shownPlace("Back unit, keycode 452"), undefined);
  assert.equal(shownPlace("combination 452"), undefined);
  assert.equal(shownPlace("Suite 4, PW 4521"), undefined);
  assert.equal(shownPlace("Side lot, KC 4521"), undefined);
  assert.equal(shownPlace("4521"), undefined);
  assert.equal(shownPlace("12 Elm St, 030 12 34 56"), undefined);
  assert.equal(shownPlace("12 Elm St, 45 dollars at the desk"), undefined);
  assert.equal(shownPlace("Rear studio, 4521 then push"), undefined);
  assert.equal(shownPlace("Unit 4, 4521 to get in"), undefined);
  assert.equal(shownPlace("12 Elm St, 4521 unlocks the back"), undefined);
  assert.equal(shownPlace("Orpheum Theatre, 4521 at the box"), undefined);
  assert.equal(shownPlace("12 Elm St, 45 euros cash at the desk"), undefined);
  assert.equal(shownPlace("30 pounds on arrival"), undefined);
  assert.equal(shownPlace("45 to pay at the desk"), undefined);
  assert.equal(shownPlace("1 Market St, 812345 bridge line"), undefined);
  assert.equal(shownPlace("12 Elm St, 4471 to unlock"), undefined);
  assert.equal(shownPlace("Rooftop studio, 4521 unlocks the terrace"), undefined);
  assert.equal(shownPlace("Rear studio, 4521 then the lane"), undefined);
  assert.equal(shownPlace("Unit 4, 4521 opens the close"), undefined);
  assert.equal(shownPlace("12 Elm St, 4521 unlocks the side way"), undefined);
  assert.equal(shownPlace("Tennis centre, 45 euros at the front court"), undefined);
  assert.equal(shownPlace("Harbour Marina, 30 pounds parking at the Square"), undefined);
  assert.equal(shownPlace("Rivera Dental, 45 cash to the Dr"), undefined);
  assert.equal(shownPlace("Orpheum Theatre, 4521 at the box office plaza"), undefined);
  assert.equal(shownPlace("Union Station, 45 euros cash on the way"), undefined);
  assert.equal(shownPlace("The Lofts, X7K2M9"), undefined);
  assert.equal(shownPlace("The Lofts, K4P 7M2"), undefined);
  assert.equal(shownPlace("Rivera Dental, Patient ID 48213"), undefined);
  assert.equal(shownPlace("Rivera Dental, Member ID 48213"), undefined);
  assert.equal(shownPlace("Rivera Dental, ID 48213"), undefined);
  assert.equal(shownPlace("Rivera Dental, Guest ID 48213-2201"), undefined);
  assert.equal(shownPlace("Rivera Dental, Locker CA 45210"), undefined);
  assert.equal(shownPlace("Orpheum Theatre, Patron ID 48213"), undefined);
  assert.equal(shownPlace("Union Station, Renter ID 48213"), undefined);
  assert.equal(shownPlace("Rivera Dental, CA 45210"), undefined);
  assert.equal(shownPlace("Rivera Dental, ACT 4521"), undefined);
  assert.equal(shownPlace("Rivera Dental, ID 84213"), undefined);
  assert.equal(shownPlace("Rivera Dental, ID 80412"), undefined);
  assert.equal(shownPlace("Rivera Dental, ID 89977"), undefined);
  assert.equal(shownPlace("Rivera Dental, ID 84213-2201"), undefined);
  assert.equal(shownPlace("50 S Main St, Salt Lake City, UT 84111"), undefined);
  assert.equal(shownPlace("1375 E Buena Vista Dr, Orlando, FL 32830-1000"), undefined);
  assert.equal(shownPlace("4521 Way"), undefined);
  assert.equal(shownPlace("1 Main St, Boise, ID 83702"), undefined);
  assert.equal(shownPlace("Boise, ID 83702"), undefined);
  assert.equal(shownPlace("Rivera Dental, ID 83702"), undefined);
  assert.equal(shownPlace("Rivera Dental, 412 Pine St, ID 83702"), undefined);
  assert.equal(shownPlace("Rivera Dental, Boise ID 83702"), undefined);
  assert.equal(shownPlace("Studio, ON K4P 7M2"), undefined);
  assert.equal(shownPlace("Studio, London SW1A 2AA"), undefined);
  assert.equal(shownPlace("12 Elm St, keys in the glovebox."), undefined);
  assert.equal(shownPlace("12 Elm St, keys under the mat."), undefined);
  assert.equal(shownPlace("12 Elm St, spare under the blue planter"), undefined);
  assert.equal(shownPlace("12 Elm St, Keys In The Glovebox"), undefined);
  assert.equal(shownPlace("Orpheum Theatre, Keys At The Box Office"), undefined);
  assert.equal(shownPlace("1 Main St, Boise, ID 83702, Spare Under The Mat"), undefined);
  assert.equal(shownPlace("Rear studio, push hard"), undefined);
  assert.equal(shownPlace("12 Elm St, VIC 3412"), undefined);
  assert.equal(shownPlace("Hotel Juniper Bay"), undefined);
  assert.equal(shownPlace("Walt Disney World"), undefined);
  assert.equal(shownPlace("San Francisco International Airport (SFO)"), "San Francisco (SFO)");
  assert.equal(shownPlace("REAR STUDIO, 4521 UNLOCKS THE SIDE WAY"), undefined);
  assert.equal(shownPlace("UNIT 4, 4521 OPENS THE CLOSE"), undefined);
  assert.equal(shownPlace("TENNIS CENTRE, 45 EUROS AT THE FRONT COURT"), undefined);
  assert.equal(shownPlace("RIVERA DENTAL, 45 CASH TO THE DR"), undefined);
  assert.equal(shownPlace("Rear Studio, 4521 Unlocks The Side Way"), undefined);
  assert.equal(shownPlace("Union Station, 45 Euros Cash On The Way"), undefined);
  assert.equal(shownPlace("350 FIFTH AVE"), undefined);
  assert.equal(shownPlace("1 Market St"), undefined);
  assert.equal(shownPlace("Keys Under The Mat (ZZZ)"), undefined);
  assert.equal(shownPlace("Musée du Louvre"), undefined);
  assert.equal(shownPlace("Gare de Lyon"), undefined);
  assert.equal(shownPlace("Orpheum Theatre"), undefined);
  assert.equal(shownPlace("1 Martin Pl, Sydney NSW 2000"), undefined);
  assert.equal(shownPlace("10 Downing St, London SW1A 2AA"), undefined);
  assert.equal(shownPlace("200 Bay St, Toronto, ON M5J 2J2"), undefined);
  assert.equal(shownPlace("20 W 34th St, New York, NY 10001"), undefined);
  assert.equal(shownPlace("12 Martin Luther King Jr Blvd"), undefined);
  assert.equal(shownPlace("350 FIFTH AVE"), undefined);
  assert.equal(shownPlace("123 5th Ave"), undefined);
  assert.equal(shownPlace("12 Elm St Unit 3"), undefined);
  assert.equal(shownPlace("1 Martin Pl, Sydney NSW 2000"), undefined);
  assert.equal(shownPlace("100 Example Street, Suite 4"), undefined);
  assert.equal(shownPlace("412 Pine St Suite 200"), undefined);
  assert.equal(shownPlace("Orpheum Theatre, 1192 Market St, San Francisco, CA 94102"), undefined);
  assert.equal(shownPlace("1375 E Buena Vista Dr, Orlando, FL 32830"), undefined);
  assert.equal(shownPlace("Suite 400, 1 Market St, San Francisco, CA 94105"), undefined);
  assert.equal(shownPlace("200 Bay St, Toronto, ON M5J 2J2"), undefined);
  assert.equal(shownPlace("10 Downing St, London SW1A 2AA"), undefined);
  assert.equal(shownPlace("1600 Amphitheatre Pkwy, Mountain View, CA 94043, USA"), undefined);
  assert.equal(shownName("Massage booked - wifi password Sunflower"), false);
  assert.equal(shownPlace("12 Elm St, 4471"), undefined);
  assert.equal(shownPlace("1600 Amphitheatre Pkwy, Mountain View, CA 94043"), undefined);
  assert.equal(shownPlace("1 Martin Pl, Sydney NSW 2000"), undefined);
});

test("a name from mail stops at the end of its line or table cell, and a name with any digit or line break is written as its kind", () => {
  const [visit] = readItinerary({ ...F.appointmentMail, text: F.appointmentMail.text.replace("Dr. Rivera Dental is confirmed", "Harbor Physio\nBuzz Unit Four Upon Arrival. It is confirmed") }, home);
  assert.doesNotMatch(visit.title, /Buzz/);
  const [cell] = readItinerary({ ...F.appointmentMail, text: "", body: "<table><tr><td>Your appointment with Harbor Physio</td><td>Key Under Blue Planter</td></tr><tr><td>Tue, Dec 8, 2026 at 2:30 PM</td></tr></table>" }, home);
  assert.equal(cell.title, "Appointment with Harbor Physio");
  assert.equal(shownName("Appointment with Harbor Physio\nBuzz Unit Four"), false);
  assert.equal(shownName("Appointment confirmed – Dr. Sato ０３ １２３４ ５６７８"), false);
});

test("a default title never comes from a subject line: an appointment without a named provider, or a bill without a sender name, is written as its kind", () => {
  const [visit] = readItinerary({ ...F.appointmentMail, subject: "Appointment confirmed QXRTVZ", text: F.appointmentMail.text.replace("with Dr. Rivera Dental ", "") }, home);
  const card = appointmentCard(visit, now, home)!;
  assert.equal(card.steps[0].events![0].title, "Appointment");
  assert.match(card.steps[1].task!.title, /^Appointment tomorrow at /);
  const notice = readDue({ ...F.billMail, subject: "Final notice from Midland Credit" }, home)!;
  const task = dueCard({ source: F.billMail.id, notice, now, home })!.steps[0].task!;
  assert.equal(task.title, "Pay a bill");
  assert.doesNotMatch(task.exact!.title!, /Midland/);
});

test("a name that ends the subject stops there, and a name stops at the end of its sentence", () => {
  const [visit] = readItinerary({ ...F.appointmentMail, subject: "Your appointment at Harbor Physio", text: "Buzz Unit Four Upon Arrival. " + F.appointmentMail.text.replace("with Dr. Rivera Dental ", "") }, home);
  assert.equal(visit.title, "Appointment with Harbor Physio");
  const [dr] = readItinerary({ ...F.appointmentMail, text: F.appointmentMail.text.replace("Dr. Rivera Dental", "Dr. Maya Lee") }, home);
  assert.equal(dr.title, "Appointment with Dr. Maya Lee");
  const [same] = readItinerary({ ...F.appointmentMail, text: F.appointmentMail.text.replace("Dr. Rivera Dental is confirmed", "Harbor Physio. Key Under The Mat. It is confirmed") }, home);
  assert.equal(same.title, "Appointment with Harbor Physio");
});

test("an appointment's default title names a provider only when one was read from the mail, not when the subject merely starts like one", () => {
  const [visit] = readItinerary({ ...F.appointmentMail, subject: "Appointment with confirmed QXRTVZ", text: F.appointmentMail.text.replace("with Dr. Rivera Dental ", "") }, home);
  assert.equal(visit.provider, undefined);
  const card = appointmentCard(visit, now, home)!;
  assert.equal(card.steps[0].events![0].title, "Appointment");
  assert.match(card.steps[1].task!.title, /^Appointment tomorrow at /);
  const [named] = readItinerary(F.appointmentMail, home);
  assert.equal(appointmentCard(named, now, home)!.steps[0].events![0].title, "Appointment with Dr. Rivera Dental");
});
