import assert from "node:assert/strict";
import { test } from "node:test";
import { dueCard, tripCard } from "../src/cards.ts";
import * as itinerary from "../src/itinerary.ts";
import { billMail, carMail, concertMail, flightMail, sent } from "./fixtures/travel-mail.ts";

const home = "America/Los_Angeles";
const iso = (at: number) => new Date(at).toISOString();
const ticket = (text: string) => ({ ...concertMail, text });

test("a flight number before the route keeps its own dates, airports and clocks on each leg", () => {
  const text = "Flight UA 563: JFK → SFO on Dec 18, 2026 at 7:05 AM, arrives 9:31 AM. "
    + "Flight UA 568: SFO → JFK on Dec 21, 2026 at 6:40 PM, arrives 2:59 AM.";
  const legs = itinerary.readItinerary({ ...flightMail, text }, home);
  const card = tripCard(legs, sent, home)!;
  assert.deepEqual(card.steps[0].events!.map((e) => [e.title, iso(e.start), iso(e.end)]), [
    ["Flight UA 563 JFK → SFO", "2026-12-18T12:05:00.000Z", "2026-12-18T17:31:00.000Z"],
    ["Flight UA 568 SFO → JFK", "2026-12-22T02:40:00.000Z", "2026-12-22T07:59:00.000Z"],
  ]);
  assert.equal(card.steps.find((step) => step.id.startsWith("checkin:"))!.task!.due, legs[0].start - 86_400_000);
});

test("a printed check-in lead overrides the default and does not produce a late reminder", () => {
  const legs = itinerary.readItinerary({ ...flightMail, text: flightMail.text.replace("24 hours", "36 hours") }, home);
  const opens = legs[0].start - 36 * 3_600_000;
  const reminder = (now: number) => tripCard(legs, now, home)!.steps.find((step) => step.id.startsWith("checkin:"));
  assert.equal(reminder(sent)?.task?.due, opens);
  assert.match(reminder(sent)!.detail!, /36 h before departure/);
  assert.equal(reminder(opens), undefined);
});

test("a flight number after its route stays with that leg, including adjacent AM clocks", () => {
  const text = "Dec 18, 2026 JFK → SFO UA 563 7:05 AM 9:31 AM. Dec 21, 2026 SFO → JFK UA 568 6:40 PM 2:59 AM.";
  assert.deepEqual(itinerary.readItinerary({ ...flightMail, text }, home).map((one) => [one.flight, iso(one.start)]), [
    ["UA 563", "2026-12-18T12:05:00.000Z"], ["UA 568", "2026-12-22T02:40:00.000Z"],
  ]);
});

test("departure and arrival labels in title case identify a flight, not its purchase date", () => {
  const text = "Order date: Dec 2, 2026. Flight UA 563 Departs JFK on Dec 18, 2026 at 7:05 AM. Arrives SFO at 9:31 AM.";
  const legs = itinerary.readItinerary({ ...flightMail, text }, home);
  assert.deepEqual(legs.map((one) => [one.flight, iso(one.start)]), [["UA 563", "2026-12-18T12:05:00.000Z"]]);
});

test("a trailing arrival date belongs to the previous leg, not the next flight", () => {
  const text = "Flight UA 568: SFO → JFK on Dec 21, 2026 at 6:40 PM, arrives 2:59 AM Dec 22, 2026. "
    + "Flight UA 574: JFK → LAX on Dec 26, 2026 at 9:00 AM, arrives 11:00 AM.";
  const legs = itinerary.readItinerary({ ...flightMail, text }, home);
  assert.deepEqual(legs.map((leg) => [leg.flight, iso(leg.start)]), [
    ["UA 568", "2026-12-22T02:40:00.000Z"], ["UA 574", "2026-12-26T14:00:00.000Z"],
  ]);
  assert.doesNotMatch(legs[1].quote, /Dec 22/);
});

test("a departure date and clock before the route stay with each flight", () => {
  const text = "Dec 18, 2026 at 7:05 AM JFK → SFO Flight UA 563 arrives 9:31 AM. "
    + "Dec 21, 2026 at 6:40 PM SFO → JFK Flight UA 568 arrives 2:59 AM.";
  const legs = itinerary.readItinerary({ ...flightMail, text }, home);
  assert.deepEqual(tripCard(legs, sent, home)?.steps[0].events?.map((e) => [e.title, iso(e.start), iso(e.end)]), [
    ["Flight UA 563 JFK → SFO", "2026-12-18T12:05:00.000Z", "2026-12-18T17:31:00.000Z"],
    ["Flight UA 568 SFO → JFK", "2026-12-22T02:40:00.000Z", "2026-12-22T07:59:00.000Z"],
  ]);
});

test("an order timestamp inside the flight section cannot replace the departure", () => {
  for (const text of [
    "Flight UA 568. Order date: Dec 2, 2026. Departs SFO on Dec 21, 2026 at 6:40 PM. Arrives JFK at 2:59 AM.",
    "Flight UA 568: SFO → JFK. Order date: Dec 2, 2026 at 9:00 AM. Departure: Dec 21, 2026 at 6:40 PM. Arrival: 2:59 AM.",
    "Flight UA 568: SFO → JFK. Order date: Dec 2, 2026. Order time: 9:00 AM. Departure: Dec 21, 2026 at 6:40 PM. Arrival: 2:59 AM.",
    "Flight UA 568: SFO → JFK. Booking date: Dec 2, 2026. Time: 9:00 AM. Departure: Dec 21, 2026 at 6:40 PM. Arrival: 2:59 AM.",
    "Flight UA 568: SFO → JFK. Purchased on Dec 2, 2026. Purchase time: 9:00 AM. Departure: Dec 21, 2026 at 6:40 PM. Arrival: 2:59 AM.",
    "Flight UA 568: SFO → JFK. Date of issue: Dec 2, 2026. Departure: Dec 21, 2026 at 6:40 PM. Arrival: 2:59 AM.",
    "Flight UA 568: SFO → JFK. Date of purchase: Dec 2, 2026 at 9:00 AM. Departs Dec 21, 2026 at 6:40 PM, arrives 2:59 AM.",
    "Flight UA 568: SFO → JFK. Reservation date: Dec 2, 2026. Departure: Dec 21, 2026 at 6:40 PM. Arrival: 2:59 AM.",
    "Flight UA 568: SFO → JFK. Reservation date Dec 2 10:12 AM. Departure: Dec 21 at 6:40 PM. Arrival: 2:59 AM.",
    "Flight UA 568: SFO → JFK. Ticketed: Nov 30. Departs Dec 21, 2026 at 6:40 PM, arrives 2:59 AM.",
    "Flight UA 568: SFO → JFK\nReceipt date\nDec 2, 2026\nDeparture\nDec 21, 2026 6:40 PM\nArrival\n2:59 AM",
    "Flight UA 568: SFO → JFK. Boarding pass sent on Dec 2 at 9:00 AM. Departs Dec 21 at 6:40 PM, arrives 2:59 AM.",
    "Flight UA 568: SFO → JFK. Reserved Dec 2, 2026. Departs Dec 21, 2026 at 6:40 PM, arrives 2:59 AM.",
    "Dec 2, 2026. Thanks for booking with United. Flight UA 568: SFO → JFK, Dec 21, 2026 at 6:40 PM, arrives 2:59 AM.",
  ]) {
    const [leg] = itinerary.readItinerary({ ...flightMail, text }, home);
    assert.equal(iso(leg.start), "2026-12-22T02:40:00.000Z");
    assert.equal(iso(leg.end), "2026-12-22T07:59:00.000Z");
  }
});

test("a leg's own labels keep the flight; order cells, check-in and forwarded headers never date it", () => {
  for (const text of [
    "Flight UA 568: SFO → JFK\nConfirmation QX7K2M | Order date | Dec 2, 2026\nDeparture | Dec 21, 2026 | 6:40 PM\nArrival | 2:59 AM",
    "Updated departure: Mon, Dec 21, 2026 at 6:40 PM, UA 568 SFO → JFK, arrives 2:59 AM.",
    "Changed to: Mon, Dec 21, 2026 at 6:40 PM, UA 568 SFO → JFK, arrives 2:59 AM.",
    "Reservation details: Dec 21, 2026 · UA 568 SFO → JFK · departs 6:40 PM, arrives 2:59 AM.",
    "Booking confirmed: Dec 21, 2026 · UA 568 SFO → JFK · departs 6:40 PM, arrives 2:59 AM.",
    "Your booking: Dec 21, 2026 · UA 568 SFO → JFK · departs 6:40 PM, arrives 2:59 AM.",
    "Flight UA 568: SFO → JFK. Check-in opens Dec 20, 2026 at 6:40 PM. Departs Dec 21, 2026 at 6:40 PM, arrives 2:59 AM.",
    "From: United <trips@united.example>\nSubject: Your trip\nDate: Tue, Dec 1, 2026 at 10:12 AM\nFlight UA 568 SFO → JFK departs 6:40 PM Mon, Dec 21, 2026, arrives 2:59 AM.",
    "---------- Forwarded message ---------\nDate: Tue, Dec 1, 2026 at 10:12 AM\nFlight UA 568 SFO → JFK departs 6:40 PM Mon, Dec 21, 2026, arrives 2:59 AM.",
    "Confirmation QX7K2M Order date Dec 2, 2026 Flight UA 568 SFO → JFK departs 6:40 PM Mon, Dec 21, 2026, arrives 2:59 AM.",
  ]) {
    const legs = itinerary.readItinerary({ ...flightMail, text }, home);
    assert.deepEqual(legs.map((leg) => [iso(leg.start), iso(leg.end)]), [["2026-12-22T02:40:00.000Z", "2026-12-22T07:59:00.000Z"]], text);
  }
});

test("an HTML order-date cell and an itinerary's own From/Date fields keep the departure", () => {
  const cells = (row: string[]) => `<tr><td>${row.join("</td><td>")}</td></tr>`;
  const body = `<table>${cells(["Confirmation QX7K2M", "Order date", "Dec 2, 2026"])}${cells(["Flight UA 568", "SFO → JFK"])}${cells(["Departs", "6:40 PM"])}${cells(["Date", "Dec 21, 2026"])}</table>`;
  for (const mail of [
    { ...flightMail, text: "Your flight", body },
    { ...flightMail, text: "Your flight", body: "<table><tr><td>UA 568 SFO → JFK</td><td>1 checked bag hold</td><td>Mon, Dec 21, 2026 6:40 PM</td><td>2:59 AM</td></tr></table>" },
    { ...flightMail, text: "Flight UA 568 SFO → JFK\nFrom: SFO To: JFK\nDate: Dec 21, 2026\nTime: 6:40 PM - 2:59 AM" },
  ]) {
    const legs = itinerary.readItinerary(mail, home);
    assert.deepEqual(legs.map((leg) => iso(leg.start)), ["2026-12-22T02:40:00.000Z"], mail.body ?? mail.text);
  }
});

test("a forwarded header block never hides the itinerary's own Date, and a leg never borrows its arrival", () => {
  const forwarded = "---------- Forwarded message ---------\nFrom: United <trips@united.example>\nDate: Tue, Dec 1, 2026 at 10:12 AM\nSubject: Your trip\nTo: <me@example.test>\n\n";
  for (const text of [
    forwarded + "Flight UA 568 SFO → JFK\nDate: Mon, Dec 21, 2026\nDeparts: 6:40 PM\nArrives: Tue, Dec 22, 2026 2:59 AM",
    forwarded + "Flight UA 568 SFO → JFK\nDate: Mon, Dec 21, 2026\nDeparts: 6:40 PM\nArrives: 2:59 AM +1",
  ]) {
    const legs = itinerary.readItinerary({ ...flightMail, text }, home);
    assert.deepEqual(legs.map((leg) => [iso(leg.start), iso(leg.end)]), [["2026-12-22T02:40:00.000Z", "2026-12-22T07:59:00.000Z"]], text);
  }
  for (const text of [
    "UA 568 SFO → JFK\nDepart: San Francisco\nArrive: New York\nMon, Dec 21, 2026\n6:40 PM - 2:59 AM",
    "Flight UA 568 SFO → JFK\nArrival terminal: Terminal C\nMon, Dec 21, 2026 6:40 PM - 2:59 AM",
    "Flight UA 568 SFO → JFK\nLands at JFK Terminal 7\nMon, Dec 21, 2026 6:40 PM - 2:59 AM",
    "Flight UA 568 SFO → JFK - check in online\nMon, Dec 21, 2026 6:40 PM - 2:59 AM",
    "UA 568 SFO → JFK Terminal 3 Gate\nMon, Dec 21, 2026 6:40 PM - 2:59 AM",
    "Flight UA 568 SFO → JFK, free changes after\nMon, Dec 21, 2026 6:40 PM - 2:59 AM",
  ]) assert.deepEqual(itinerary.readItinerary({ ...flightMail, text }, home).map((leg) => iso(leg.start)), ["2026-12-22T02:40:00.000Z"], text);
  for (const text of [
    "Flight UA 568 SFO → JFK\nArrival:\nTue, Dec 22, 2026 2:59 AM",
    "Flight UA 568 SFO → JFK. Order date: Dec 2, 2026. Arrives: Tue, Dec 22, 2026 at 2:59 AM.",
    "Flight UA 568 SFO → JFK. Arrival: Tue, Dec 22, 2026. Arrival time: 2:59 AM.",
  ]) assert.deepEqual(itinerary.readItinerary({ ...flightMail, text }, home), [], text);
});

test("a Date/Flight/Route/Depart/Arrive column table dates each leg from its own column", () => {
  const head = ["Date", "Flight", "Route", "Depart", "Arrive"];
  const row = ["Mon, Dec 21, 2026", "UA 568", "SFO → JFK", "6:40 PM", "Tue, Dec 22, 2026 2:59 AM"];
  const html = (cells: string[], tag: string) => `<tr>${cells.map((cell) => `<${tag}>${cell}</${tag}>`).join("")}</tr>`;
  for (const mail of [
    { ...flightMail, text: "Your flight", body: `<table>${html(head, "th")}${html(row, "td")}</table>` },
    { ...flightMail, text: `${head.join(" | ")}\n${row.join(" | ")}` },
  ]) {
    const legs = itinerary.readItinerary(mail, home);
    assert.deepEqual(legs.map((leg) => [iso(leg.start), iso(leg.end)]), [["2026-12-22T02:40:00.000Z", "2026-12-22T07:59:00.000Z"]], mail.body ?? mail.text);
  }
});

test("a boarding-pass heading or an unlabeled boarding time never becomes the departure", () => {
  for (const text of [
    "Boarding pass\n6:10 PM · UA 568 · SFO → JFK · Mon, Dec 21, 2026 · 6:40 PM · 2:59 AM",
    "Your boarding pass\nUA 568 SFO → JFK · Mon, Dec 21, 2026 · Boarding 6:10 PM · Departs 6:40 PM · Arrives 2:59 AM",
    "Boarding pass\nUA 568 SFO → JFK · Mon, Dec 21, 2026 · 6:10 PM · Departure 6:40 PM · 2:59 AM",
    "Boarding\n6:10 PM\nUA 568 SFO → JFK\nMon, Dec 21, 2026\n6:40 PM - 2:59 AM",
  ]) assert.deepEqual(itinerary.readItinerary({ ...flightMail, text }, home).map((leg) => [iso(leg.start), iso(leg.end)]), [["2026-12-22T02:40:00.000Z", "2026-12-22T07:59:00.000Z"]], text);
  assert.deepEqual(itinerary.readItinerary({ ...flightMail, text: "Your boarding pass\nUA 568 · Depart SFO · Mon, Dec 21, 2026 · 6:40 PM · Arrive JFK · 2:59 AM" }, home)
    .map((leg) => [iso(leg.start), iso(leg.end)]), [["2026-12-22T02:40:00.000Z", "2026-12-22T07:59:00.000Z"]]);
  for (const text of [
    "UA 568 SFO → JFK\nMon, Dec 21, 2026\nCheck-in 6:40 PM\n2:59 AM",
    "Boarding pass\nMon, Dec 21, 2026 · 6:10 PM · UA 568 SFO → JFK · 6:40 PM → 2:59 AM",
    "Boarding pass\nUA 568 SFO → JFK · Mon, Dec 21, 2026 · 6:10 PM · 6:40 PM · 2:59 AM",
  ]) assert.deepEqual(itinerary.readItinerary({ ...flightMail, text }, home), [], text);
});

test("a departure–arrival range keeps the leg beside packages, check-in, boarding and lounge clocks, but not a superseded range", () => {
  const leg = "Flight UA 568 SFO → JFK\nMon, Dec 21, 2026 6:40 PM - 2:59 AM";
  for (const text of [
    leg + "\nCar: Hertz at JFK, pick-up Tue, Dec 22, 2026 3:30 AM",
    leg + "\nHotel: Hotel Juniper, check-in Tue, Dec 22, 2026 3:00 PM, check-out Thu, Dec 24, 2026 11:00 AM",
    "UA 568 SFO → JFK\nMon, Dec 21, 2026\nCheck-in opens 4:40 PM\n6:40 PM - 2:59 AM",
    "UA 568 SFO → JFK\nMon, Dec 21, 2026\nBoarding 6:10 PM\n6:40 PM - 2:59 AM",
    leg + "\nLounge hours 5:00 AM - 11:00 PM",
  ]) {
    const legs = itinerary.readItinerary({ ...flightMail, text }, home).filter((one) => one.kind === "flight");
    assert.deepEqual(legs.map((one) => [iso(one.start), iso(one.end)]), [["2026-12-22T02:40:00.000Z", "2026-12-22T07:59:00.000Z"]], text);
  }
  const car = itinerary.readItinerary({ ...flightMail, text: leg + "\nCar: Hertz at JFK, pick-up Tue, Dec 22, 2026 3:30 AM" }, home).find((one) => one.kind === "car");
  if (car) assert.equal(iso(car.start), "2026-12-22T08:30:00.000Z");
  for (const text of [
    "UA 568 SFO → JFK Mon, Dec 21, 2026\nOriginal: 5:40 PM - 1:59 AM\nNew: 6:40 PM - 2:59 AM",
    "Your flight UA 568 SFO → JFK was moved to Mon, Dec 21, 2026 at 6:40 PM, arriving 2:59 AM",
    "UA 568 SFO → JFK\nYour flight time was changed:\nMon, Dec 21, 2026 6:40 PM - 2:59 AM",
    "UA 568 SFO → JFK was rescheduled for Mon, Dec 21, 2026 6:40 PM - 2:59 AM",
    "Your flight UA 568 SFO → JFK was moved to Dec 21; departs 6:40 PM, arrives 2:59 AM Dec 22.",
    "UA 568 SFO → JFK departs 6:40 PM, arrives 2:59 AM on Tue, Dec 22, 2026. Date: Mon, Dec 21, 2026",
  ]) assert.deepEqual(itinerary.readItinerary({ ...flightMail, text }, home).map((one) => [iso(one.start), iso(one.end)]), [["2026-12-22T02:40:00.000Z", "2026-12-22T07:59:00.000Z"]], text);
});

test("a date that starts the next leg is never the previous leg's arrival date", () => {
  const first = ["Flight UA 563 JFK → SFO", "2026-12-18T12:05:00.000Z", "2026-12-18T18:31:00.000Z"];
  const second = ["Flight UA 568 SFO → JFK", "2026-12-22T02:40:00.000Z", "2026-12-22T07:59:00.000Z"];
  for (const [text, legs] of [
    ["Fri, Dec 18, 2026: UA 563 JFK → SFO, departs 7:05 AM, arrives 10:31 AM, Mon, Dec 21, 2026: UA 568 SFO → JFK, departs 6:40 PM, arrives 2:59 AM", [first, second]],
    ["Fri, Dec 18, 2026 UA 563 JFK → SFO departs 7:05 AM arrives 10:31 AM Mon, Dec 21, 2026 UA 568 SFO → JFK departs 6:40 PM arrives 2:59 AM", [first, second]],
    ["UA 563 JFK → SFO departs 7:05 AM, arrives 10:31 AM, Mon, Dec 21, 2026 UA 568 SFO → JFK departs 6:40 PM, arrives 2:59 AM", [second]],
  ] as const) {
    const found = itinerary.readItinerary({ ...flightMail, text }, home).filter((one) => one.kind === "flight").map((one) => [one.title, iso(one.start), iso(one.end)]);
    assert.deepEqual(found, legs, text);
  }
});

test("overnight arrival is resolved on the destination's daylight-saving day", () => {
  for (const suffix of ["", " +1"]) {
    const text = `Flight UA 568: SFO → JFK on Mar 13, 2027 at 8:40 PM, arrives 4:59 AM${suffix}.`;
    const [leg] = itinerary.readItinerary({ ...flightMail, text }, home);
    assert.equal(iso(leg.end), "2027-03-14T08:59:00.000Z");
  }
});

test("a rental keeps each printed time zone when there are no airport codes", () => {
  const text = "Pick-up: Dec 18, 2026 at 11 AM ET. Return: Dec 21, 2026 at 4 PM CT.";
  const card = tripCard(itinerary.readItinerary({ ...carMail, text }, home), sent, home)!;
  assert.deepEqual(card.steps[0].events!.map((e) => iso(e.start)), ["2026-12-18T16:00:00.000Z", "2026-12-21T22:00:00.000Z"]);
  assert.match(card.facts[0].value, /11:00 am.*return Mon, Dec 21 4:00 pm/);
});

test("overnight flights cross the destination's local midnight, not a fixed 24-hour boundary", () => {
  for (const [date, arrival] of [["Mar 13, 2027", "2027-03-14T08:00:00.000Z"], ["Nov 6, 2027", "2027-11-07T09:00:00.000Z"]]) {
    for (const suffix of ["", " +1"]) {
      const text = `Flight UA 568: SFO → JFK on ${date} at 8:00 PM, arrives 4:00 AM${suffix}.`;
      const [leg] = itinerary.readItinerary({ ...flightMail, text }, home);
      assert.equal(iso(leg.end), arrival);
    }
  }
});

test("a purchase timestamp after the flight number never becomes the departure", () => {
  const text = "Flight UA 563. Order date: Dec 2, 2026 at 3 PM. Departure JFK on Dec 18, 2026 at 7:05 AM. Arrives SFO at 9:31 AM.";
  const [leg] = itinerary.readItinerary({ ...flightMail, text }, home);
  assert.equal(iso(leg.start), "2026-12-18T12:05:00.000Z");
  assert.equal(iso(leg.end), "2026-12-18T17:31:00.000Z");
});

test("a rental date without a time cannot take the opening hour of the desk", () => {
  for (const drop of ["Return: Dec 21, 2026. Desk opens at 7 AM.", "Drop-off: TBD. Desk hours Dec 21, 2026 7 AM."]) {
    const text = `Pick-up: Dec 18, 2026 at 10 AM. ${drop}`;
    const [car] = itinerary.readItinerary({ ...carMail, text }, home);
    assert.equal(car.end_known, false);
    assert.equal(tripCard([car], sent, home)!.steps[0].events!.length, 1);
  }
});

test("rental clocks must belong to their own date fields, even across sentences", () => {
  const read = (text: string) => itinerary.readItinerary({ ...carMail, text }, home);
  assert.deepEqual(read("Pick-up date: Dec 18, 2026 Return time: 4 PM."), []);
  const [pickup] = read("Pick-up: Dec 18, 2026 at 10 AM. Return date: Dec 21, 2026 Pick-up time: 9 AM.");
  assert.equal(pickup.end_known, false);
  const [both] = read("Pick-up date: Dec 18, 2026. Pick-up time: 10:00 AM. Return date: Dec 21, 2026. Return time: 4:00 PM.");
  assert.deepEqual([iso(both.start), iso(both.end)], ["2026-12-18T18:00:00.000Z", "2026-12-22T00:00:00.000Z"]);
});

test("a rental cannot borrow the return date or time for an unspecified pickup", () => {
  for (const pick of ["Pick-up: Dec 18, 2026.", "Pick-up: TBD."]) {
    assert.deepEqual(itinerary.readItinerary({ ...carMail, text: `${pick} Return: Dec 21, 2026 at 3:00 PM.` }, home), []);
  }
});

test("after pickup the rental still offers just the upcoming return", () => {
  const legs = itinerary.readItinerary(carMail, home);
  const card = tripCard(legs, legs[0].start, home);
  assert.deepEqual(card?.steps[0].events?.map((e) => [e.title, e.start]), [["Return Hertz car", legs[0].end]]);
  assert.doesNotMatch(card!.steps[0].label, /pick/i);
  assert.equal(tripCard(legs, legs[0].end, home), undefined);
});

test("the event date beats an order date and the venue stays on the card, not in shared calendar data", () => {
  const mail = ticket("Order date: Dec 5, 2026. Event date: Dec 19, 2026 at 7 PM ET. Venue: Blue Hall.");
  const card = tripCard(itinerary.readItinerary(mail, home), sent, home)!;
  assert.equal(iso(card.steps[0].events![0].start), "2026-12-20T00:00:00.000Z");
  assert.match(card.facts[0].value, /Dec 19 7:00 pm · Blue Hall/);
  assert.equal(card.steps[0].events![0].place, undefined);
  assert.equal(itinerary.undatedTicket(mail), undefined);
});

test("order, delivery and expiry dates are not visit dates on open tickets", () => {
  for (const line of ["Order date: Dec 5, 2026.", "Purchased on Dec 5, 2026.", "Delivery by Dec 5, 2026.", "Valid until Dec 5, 2026.", ""]) {
    const mail = ticket(`Order confirmed. ${line} Event date: TBD. Venue: Blue Hall.`);
    assert.deepEqual(itinerary.readItinerary(mail, home), [], line);
    assert.deepEqual(itinerary.undatedTicket(mail), { title: "Northern Lights Orchestra", place: "Blue Hall" });
  }
  assert.equal(itinerary.undatedTicket(ticket("Order cancelled. Event date: TBD.")), undefined);
});

test("an order date in another table cell and a season-long validity window both need a visit date", () => {
  for (const text of ["<table><tr><td>Order date:</td><td>Dec 10, 2026</td></tr><tr><td>Event date:</td><td>TBD</td></tr></table>",
    "Tickets are valid from Dec 15, 2026 until Dec 15, 2027. Choose your visit date."]) {
    assert.deepEqual(itinerary.readItinerary(ticket(text), home), []);
    assert.equal(itinerary.undatedTicket(ticket(text))?.title, "Northern Lights Orchestra");
  }
});

test("rental desk hours are not a return clock", () => {
  const text = "Pick-up: Dec 18, 2026 at 10:00 AM. Return: Dec 21, 2026. Desk hours: 8:00 AM to 6:00 PM.";
  const [leg] = itinerary.readItinerary({ ...carMail, text }, home);
  assert.equal(leg.end_known, false);
  assert.equal(tripCard([leg], sent, home)?.steps[0].events?.length, 1);
});

test("date choices and open admission windows are not a confirmed visit day", () => {
  for (const text of ["Order confirmed. Event date: Dec 20, 2026 or Dec 25, 2026.",
    "Order confirmed. Valid from Dec 20, 2026. Choose your visit date."]) {
    assert.deepEqual(itinerary.readItinerary(ticket(text), home), []);
    assert.ok(itinerary.undatedTicket(ticket(text)));
  }
});

test("explicitly unconfirmed orders do not offer an event or a visit-date picker", () => {
  for (const text of ["Your tickets are not yet confirmed.", "Your tickets are not confirmed. Date: Dec 18, 2026."]) {
    assert.deepEqual(itinerary.readItinerary(ticket(text), home), []);
    assert.equal(itinerary.undatedTicket(ticket(text)), undefined);
  }
});

test("support ticket acknowledgments and bare ticket subjects are not admission evidence", () => {
  for (const [subject, text] of [
    ["Your ticket has been received", "We received your request. A support agent will respond shortly."],
    ["Your ticket confirmation", "Support ticket opened. Date: Dec 18, 2026."],
    ["Your ticket confirmed", "Your support ticket has been received. A support agent will respond shortly."],
    ["Your tickets", "View the latest updates."],
    ["Your ticket confirmation", "Ticket confirmed. A technician will contact you within two business days."],
    ["Your ticket confirmation", "Your order is confirmed. Ticket #48211 is open with our team."],
    ["You got the tickets!", "Order confirmed. We'll email you when the repair is scheduled."],
    ["Your IT Ticket", "An agent will respond to your request within one business day."],
    ["Your Repair Ticket #4821", "A technician is assigned. Status: open."],
    ["Your Jira Ticket", "Priority: high. Assigned to the support team."],
    ["Your Jira Tickets", "Three tickets were assigned to you. Status: open."],
    ["Your Jira Tickets", "Three tickets created."],
    ["Your Zendesk Tickets", "Two tickets were opened for your account."],
  ]) {
    const mail = { ...concertMail, subject, text };
    assert.deepEqual(itinerary.readItinerary(mail, home), []);
    assert.equal(itinerary.undatedTicket(mail), undefined);
  }
});

test("an undated order can supply the venue without creating an event from a sale date", () => {
  const mail = { ...concertMail, subject: "You got the tickets! Order confirmed for The Quartet at Blue Hall",
    text: "Your mobile tickets will be in the app 48 hours before the show." };
  assert.deepEqual(itinerary.undatedTicket(mail), { title: "The Quartet", place: "Blue Hall" });
  const generic = { ...mail, subject: "Your tickets", text: "Order confirmed. Venue: Blue Hall. Date: TBD." };
  assert.deepEqual(itinerary.undatedTicket(generic), { title: "Tickets", place: "Blue Hall" });
  assert.deepEqual(itinerary.readItinerary(ticket("Event date: TBD. Sale starts Jan 2, 2027."), home), []);
});

test("a standalone concert date keeps its time and a doors time isn't the performance time", () => {
  const [show] = itinerary.readItinerary(ticket("Order confirmed. Dec 12, 2026 at 7 PM ET. Venue: Blue Hall."), home);
  assert.equal(iso(show.start), "2026-12-13T00:00:00.000Z");
  const [day] = itinerary.readItinerary(ticket("Date: Dec 12, 2026. Doors open 6 PM. Venue: Blue Hall."), home);
  assert.equal(day.all_day, true);
});

test("an all-day ticket ends at the next local midnight even across daylight saving time", () => {
  const [show] = itinerary.readItinerary(ticket("Date: Mar 14, 2027. Venue: Blue Hall."), home);
  assert.equal(iso(show.end), "2027-03-15T07:00:00.000Z");
});

test("a generic ticket has an event date, not the start of a sale", () => {
  const mail = { ...concertMail, subject: "Your tickets", text: "Order confirmed. Event date: Dec 19, 2026 at 8 PM ET. Venue: Blue Hall." };
  const [event] = itinerary.readItinerary(mail, home);
  assert.equal(event?.place, "Blue Hall");
  assert.equal(iso(event.start), "2026-12-20T01:00:00.000Z");
  const sale = ticket("Your order is confirmed. Ticket sale starts Dec 20, 2026. Visit date to follow.");
  assert.deepEqual(itinerary.readItinerary(sale, home), []);
  assert.ok(itinerary.undatedTicket(sale));
});

test("the card shows the overnight landing day and the local zones for both legs", () => {
  const legs = itinerary.readItinerary({ ...flightMail, text: "Flight UA 568: SFO → JFK on Dec 21, 2026 at 6:40 PM, arrives 2:59 AM." }, home);
  const card = tripCard(legs, sent, home)!;
  assert.match(card.facts[0].value, /SFO 6:40 pm PST.*JFK 2:59 am EST.*Dec 22/);
  assert.ok(!tripCard(legs, legs[0].start - 60_000, home)?.steps.some((step) => step.task && step.task.due! > legs[0].start));
});

test("a bill takes its payment deadline, not an unrelated by-date, and rejects conflicting deadlines", () => {
  const read = (text: string) => itinerary.readDue({ ...billMail, text }, home);
  assert.equal(iso(read("Statement prepared by Dec 1, 2026. Payment due: Dec 17, 2026.")!.due), "2026-12-17T17:00:00.000Z");
  assert.equal(read("Statement prepared by Dec 1, 2026."), undefined);
  assert.equal(read("Payment is due Dec 20, 2026. Pay by Dec 22, 2026."), undefined);
});

test("an enrollment cutoff or a choice of dates is not an exact bill deadline", () => {
  for (const text of ["Amount due: $48.00. Enroll by Dec 22, 2026.", "Payment due: Dec 18, 2026 or Dec 22, 2026."]) {
    assert.equal(itinerary.readDue({ ...billMail, text }, home), undefined);
  }
});

test("a short-notice reminder never lands after the bill is due or claims two days of notice", () => {
  const notice = itinerary.readDue(billMail, home)!;
  for (const now of [notice.due - 10 * 60_000, notice.due - 86_400_000]) {
    const step = dueCard({ source: billMail.id, notice, now, home })!.steps[0];
    assert.ok(step.task!.due! > now && step.task!.due! <= notice.due);
    assert.doesNotMatch(step.detail!, /2 days before/);
    assert.doesNotMatch(step.task!.title + step.task!.notes, /\$48/);
  }
});
