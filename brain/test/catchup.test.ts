import assert from "node:assert/strict";
import { test } from "node:test";
import type { CalEvent } from "../src/calendar.ts";
import { catchup, freeSlots, summary } from "../src/catchup.ts";
import type { FeedItem } from "../src/feed.ts";

const TZ = "America/Los_Angeles";
const HOUR = 60 * 60 * 1000;
/** Monday 30 November 2026, 9 am in Los Angeles. */
const NOW = Date.parse("2026-11-30T09:00:00-08:00");
const at = (wall: string) => Date.parse(`${wall}-08:00`);
const you = { name: "You", you: true, organizer: true };

const ITEMS: FeedItem[] = [
  { id: "slack:D1:1", app: "slack", kind: "mention", from: { name: "Sam Lee" }, title: "DM", snippet: "Did the pricing copy land? Legal wants it by Wednesday.", at: NOW - 2 * HOUR },
  { id: "slack:C1:2", app: "slack", kind: "mention", from: { name: "Sam Lee" }, title: "#launch", snippet: "can we move the launch review to Thursday?", at: NOW - HOUR },
  { id: "slack:C1:3", app: "slack", kind: "mention", from: { name: "Priya Raman" }, title: "#launch", snippet: "onboarding notes before 4 please", at: NOW - HOUR / 2 },
];
const EVENTS: CalEvent[] = [
  { id: "g:review", calendar: "googlecalendar:primary", title: "Launch review", start: at("2026-12-01T10:00:00"), end: at("2026-12-01T11:00:00"), attendees: [you, { name: "Sam Lee", status: "yes" }] },
  { id: "g:theirs", calendar: "googlecalendar:primary", title: "Board prep", start: at("2026-12-01T13:00:00"), end: at("2026-12-01T14:00:00"), attendees: [{ name: "You", you: true }, { name: "Dana", organizer: true }] },
  { id: "g:busy", calendar: "googlecalendar:primary", title: "Dentist", start: at("2026-12-03T09:00:00"), end: at("2026-12-03T10:30:00") },
];
const model = (rows: unknown[]) => ({ responses: { create: async (body: any) => { model.last = body; return { output_text: JSON.stringify({ rows }) }; } } }) as any;
model.last = undefined as any;

test("KAR-381: a catch-up keeps only rows that check out: real messages, real deadlines, and moves of his own events into free slots", async () => {
  const done = await catchup(model([
    { n: 0, ask: "Pricing page copy for legal", due: "2026-12-02", move_event: "", move_day: "" },
    { n: 1, ask: "Move the launch review", due: "", move_event: "Launch review", move_day: "2026-12-03" },
    { n: 2, ask: "Onboarding notes", due: "2026-11-30T16:00", move_event: "", move_day: "" },
    { n: 2, ask: "Twice", due: "", move_event: "", move_day: "" },
    { n: 7, ask: "No such message", due: "", move_event: "", move_day: "" },
    { n: 0, ask: "   ", due: "", move_event: "", move_day: "" },
  ]), "m", ITEMS, EVENTS, NOW, TZ);
  assert.deepEqual(done.rows.map((row) => [row.item, row.who, row.ask, row.due_at, row.due_all_day, row.move?.event.id, row.move?.slots]), [
    ["slack:D1:1", "Sam Lee", "Pricing page copy for legal", at("2026-12-02T00:00:00"), true, undefined, undefined],
    ["slack:C1:2", "Sam Lee", "Move the launch review", undefined, undefined, "g:review", [at("2026-12-03T10:30:00"), at("2026-12-03T11:00:00")]],
    ["slack:C1:3", "Priya Raman", "Onboarding notes", at("2026-11-30T16:00:00"), undefined, undefined, undefined],
  ]);
  assert.equal(done.summary, "2 deadlines, today and Wed. 1 meeting to move");
  assert.equal(done.rows[0].message.text, "Did the pricing copy land? Legal wants it by Wednesday.");
});

test("KAR-381: a catch-up never moves an event he doesn't organise, a past deadline or a day too far away", async () => {
  const done = await catchup(model([
    { n: 0, ask: "Old thing", due: "2026-11-20", move_event: "", move_day: "" },
    { n: 1, ask: "Move board prep", due: "", move_event: "Board prep", move_day: "2026-12-02" },
    { n: 2, ask: "Move review far out", due: "not a date", move_event: "Launch review", move_day: "2027-03-01" },
  ]), "m", ITEMS, EVENTS, NOW, TZ);
  assert.deepEqual(done.rows.map((row) => [row.due_at, row.move]), [[undefined, undefined], [undefined, undefined], [undefined, undefined]]);
  assert.equal(done.summary, "Replies only, no deadlines");
  assert.match(JSON.stringify(model.last.input), /his_events.*Launch review/);
  assert.doesNotMatch(JSON.stringify(model.last.input), /"his_events":\[[^\]]*Board prep/);
});

test("KAR-381: free slots start on the half hour in working hours, clear of everything else he has", () => {
  const review = EVENTS[0];
  assert.deepEqual(freeSlots(review, "2026-12-03", EVENTS, TZ, NOW), [at("2026-12-03T10:30:00"), at("2026-12-03T11:00:00")]);
  assert.deepEqual(freeSlots(review, "2026-11-30", EVENTS, TZ, at("2026-11-30T17:10:00")), []);
  assert.equal(summary([], NOW, TZ), "Nothing here needs you");
});

test("KAR-381: a catch-up never offers to move an event on a calendar he can't change", async () => {
  const rows = [{ n: 1, ask: "Move the launch review", due: "", move_event: "Launch review", move_day: "2026-12-03" }];
  const done = await catchup(model(rows), "m", ITEMS, EVENTS, NOW, TZ, new Set(["googlecalendar:other"]));
  assert.equal(done.rows[0].move, undefined);
  assert.doesNotMatch(JSON.stringify(model.last.input), /Launch review/);
  assert.ok((await catchup(model(rows), "m", ITEMS, EVENTS, NOW, TZ, new Set(["googlecalendar:primary"]))).rows[0].move);
});
