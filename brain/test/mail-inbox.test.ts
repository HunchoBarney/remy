import assert from "node:assert/strict";
import { test } from "node:test";
import { MailActions, MAIL_RULE, MAIL_RULES } from "../src/mail-actions.ts";
import { CALENDAR_CONNECT_RULE, Suggestions, type Candidate } from "../src/suggest.ts";
import { memorySql } from "./sqlite.ts";

const now = Date.parse("2026-12-01T18:00:00Z");
const hour = 3_600_000;
const mail = (id: string, hours: number, rank = 1): Candidate => ({
  item: id, app: "gmail", deadline: now + hours * hour,
  suggestion: {
    id: `gmail.next:${id}`, title: id, at: now, kind: "offer", rule: MAIL_RULE, mail_rank: rank, mail_actions: [],
    source: [{ from: { name: "Demo" }, app: "gmail", text: id, at: now }],
  },
});

test("the complete Inbox survives the five-item briefing limit and still respects individual decisions", () => {
  const home = new Suggestions(memorySql());
  const found = Array.from({ length: 7 }, (_, i) => mail(`mail-${i}`, 7 - i));
  const invite = mail("invite", 24, 3);
  invite.suggestion.rule = CALENDAR_CONNECT_RULE;
  home.found([...found, invite], now, []);
  const titles = () => home.open(now, () => false).map((s) => s.title);
  assert.deepEqual(titles(), ["mail-6", "mail-5", "mail-4", "mail-3", "mail-2", "mail-1", "mail-0", "invite"]);
  home.act(found[0].suggestion.id, "dismiss");
  home.act(found[1].suggestion.id, "snooze", now + hour);
  assert.deepEqual(titles(), ["mail-6", "mail-5", "mail-4", "mail-3", "mail-2", "invite"]);
  assert.equal(home.open(now, (item) => item === "mail-6", (s) => s.rule.id !== CALENDAR_CONNECT_RULE.id).length, 4);
  assert.ok(home.open(now + hour, () => false).some((s) => s.title === "mail-1"));
});

test("rank by the next useful step without moving the due date or expiration", () => {
  const home = new Suggestions(memorySql());
  const bill = mail("bill", 50, 2);
  bill.suggestion.rule = MAIL_RULES.bill;
  bill.suggestion.card = {
    version: 1, type: "bill", title: "Bill", facts: [], sources: ["bill"], ends_at: bill.deadline!,
    steps: [{ id: "remind", kind: "task", label: "Remind", checked: true, task: { title: "Bill", due: now + 2 * hour } }],
  };
  const flight = mail("flight", 5);
  const delivery = mail("delivery", 3, 4);
  home.found([flight, delivery, bill], now, []);
  assert.deepEqual(home.open(now, () => false).map((s) => s.title), ["bill", "delivery", "flight"]);
  assert.deepEqual(home.open(now + 2.5 * hour, () => false).map((s) => s.title), ["delivery", "flight", "bill"]);
  assert.equal(home.get(bill.suggestion.id)?.card?.ends_at, bill.deadline);
});

test("confirmed tickets with no event date ask for one without requesting a reply or writing", () => {
  const actions = new MailActions(memorySql());
  const item = {
    id: "gmail:concert", thread: "concert", kind: "event" as const, at: now, canReply: false,
    subject: "Your Symphony tickets", text: "Tickets confirmed. Venue: River Hall. Date to be announced.", from: { name: "Box Office" },
  };
  const offers = (text: string) => actions.candidates([{ ...item, text }], now, {}, { timeZone: "UTC", localOnly: true });
  const pending = offers(item.text);
  assert.equal(pending.length, 1);
  const { suggestion, deadline } = pending[0];
  assert.equal(suggestion.rule.id, MAIL_RULES.event.id);
  assert.match(suggestion.detail!, /date/i);
  assert.match(suggestion.detail!, /River Hall/);
  assert.equal(suggestion.source?.[0].text, item.text);
  assert.deepEqual(suggestion.mail_actions, []);
  assert.equal(suggestion.card, undefined);
  assert.equal(deadline, undefined);
  assert.deepEqual(offers("Tickets cancelled. Venue: River Hall."), []);
  assert.deepEqual(offers("Venue: River Hall. Date: Nov 12, 2026."), []);
});
