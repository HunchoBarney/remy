import assert from "node:assert/strict";
import { test } from "node:test";
import { MailActions } from "../src/mail-actions.ts";
import { alertKind } from "../src/offer-alerts.ts";
import type { Suggestion } from "../src/suggest.ts";
import { memorySql } from "./sqlite.ts";

const NOW = Date.parse("2026-12-18T18:00:00Z");
const HOUR = 60 * 60 * 1000;
const mail = (id: string, subject: string, text: string, canReply = false) => ({
  id: "gmail:" + id, thread: id, from: { name: "Airline", handle: "private@example.test" }, subject, text, canReply, at: NOW - HOUR,
});
const found = (item: ReturnType<typeof mail>) =>
  new MailActions(memorySql()).candidates([item], NOW, {}, { timeZone: "UTC", localOnly: true })[0];

test("a trip, a bill due within 48 hours and an unanswered invite alert; other offers wait in Home", () => {
  const trip = found(mail("flight", "Flight", "Airline confirmed your outbound flight on Dec 20, 2026: 6:30 pm UTC."));
  assert.equal(alertKind(trip.suggestion, NOW, trip.deadline), "trip");
  const soon = found(mail("soon", "Statement", "Payment is due Dec 19, 2026."));
  assert.equal(alertKind(soon.suggestion, NOW, soon.deadline), "bill");
  const later = found(mail("later", "Statement", "Payment is due Dec 28, 2026."));
  assert.ok(later, "a bill further out is still an offer in Home");
  assert.equal(alertKind(later.suggestion, NOW, later.deadline), undefined);
  assert.equal(alertKind(soon.suggestion, NOW, undefined), undefined, "a bill with no found due date never alerts on its expiry");
  const concert = found(mail("concert", "Your tickets for Northern Lights Live", "Order confirmed. Date: Sat, Dec 19, 2026 at 7 PM. Venue: Rogers Arena"));
  assert.equal(concert.suggestion.card?.type, "event");
  assert.equal(alertKind(concert.suggestion, NOW, concert.deadline), undefined, "a ticket sorts with travel but never alerts as a trip");
  const reply = found(mail("ask", "Question", "Please reply.", true));
  assert.equal(alertKind(reply.suggestion, NOW, reply.deadline), undefined);

  const offer = (rule: string, extra: Partial<Suggestion> = {}): Suggestion => ({ id: rule + ":x", kind: "nudge", rule: { id: rule, label: rule }, title: "x", at: NOW, ...extra });
  assert.equal(alertKind(offer("calendar.rsvp"), NOW), "invite");
  assert.equal(alertKind(offer("calendar.connect"), NOW), "invite");
  assert.equal(alertKind(offer("gmail.next", { mail_rank: 3 }), NOW), "invite");
  for (const rule of ["linear.due", "github.review", "gmail.reply", "slack.catchup", "brief.morning"]) assert.equal(alertKind(offer(rule), NOW), undefined, rule);
});
