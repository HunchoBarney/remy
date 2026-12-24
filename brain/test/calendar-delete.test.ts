import assert from "node:assert/strict";
import { test } from "node:test";
import { type Ask, Calendar } from "../src/calendar.ts";
import { deletePressed } from "../src/calendar-delete.ts";
import { memorySql } from "./sqlite.ts";

const PACIFIC = "America/Los_Angeles";
const HOUR = 60 * 60 * 1000;
const NOW = Date.UTC(2026, 10, 25, 18);
const live = () => false;

function outlook() {
  const rows: Record<string, unknown>[] = [
    { id: "o1", subject: "Focus", isOrganizer: true, start: { dateTime: "2026-11-26T13:00:00" }, end: { dateTime: "2026-11-26T14:00:00" } },
    { id: "o2", subject: "Review", isOrganizer: true, organizer: { emailAddress: { address: "me@example.com" } }, start: { dateTime: "2026-11-26T15:00:00" }, end: { dateTime: "2026-11-26T16:00:00" }, attendees: [{ emailAddress: { address: "Ana@example.com" } }] },
  ];
  const deleted: unknown[] = [];
  const run = async (tool: string, args: Record<string, unknown>) => {
    if (tool === "OUTLOOK_LIST_CALENDARS") return { value: [{ id: "cal1", name: "Calendar", canEdit: true, isDefaultCalendar: true }] };
    if (tool === "OUTLOOK_GET_CALENDAR_VIEW") return { value: rows };
    if (tool !== "OUTLOOK_DELETE_CALENDAR_EVENT") throw new Error(tool);
    deleted.push(args.event_id);
    return {};
  };
  return { rows, deleted, run };
}

async function opened() {
  const fake = outlook();
  const calendar = new Calendar(memorySql(), () => NOW);
  const { events } = await calendar.get(["outlook"], fake.run, NOW, NOW + 48 * HOUR, PACIFIC);
  const press = (id: string, seen: string[], stopped = live) => {
    const event = events.find((one) => one.id === `outlook:${id}`)!;
    return deletePressed(calendar, calendar.remove(event, PACIFIC) as Ask, { event, seen }, fake.run, PACIFIC, stopped);
  };
  return { ...fake, press };
}

test("his press deletes an Outlook event of his own, with nothing more to ask", async () => {
  const { deleted, press } = await opened();
  const done = await press("o1", []);
  assert.equal("prompt" in done, false);
  assert.match((done as { text: string }).text, /Deleted "Focus"/);
  assert.equal("afterYes" in done, false);
  assert.deepEqual(deleted, ["o1"]);
});

test("Outlook tells nobody he wasn't shown: a guest he didn't see, a move or a missing event stops the delete", async () => {
  const { rows, deleted, press } = await opened();
  await assert.rejects(press("o2", []), /changed or gone/);
  await press("o2", ["ana@example.com", "me@example.com"]);
  assert.deepEqual(deleted, ["o2"]);
  rows[0].attendees = [{ emailAddress: { address: "new@example.com" } }];
  await assert.rejects(press("o1", []), /changed or gone/);
  delete rows[0].attendees;
  await assert.rejects(press("o1", [], () => true), /Stopped/);
  rows[0].subject = "Focus, moved";
  await assert.rejects(press("o1", []), /changed or gone/);
  rows.shift();
  await assert.rejects(press("o1", []), /changed or gone/);
  assert.deepEqual(deleted, ["o2"]);
});

test("one of Remy's own events goes on his press, and Google's keeps its question", async () => {
  const calendar = new Calendar(memorySql(), () => NOW);
  await calendar.create([], undefined, { calendar: "remy", title: "Lunch", start: NOW + HOUR }, PACIFIC);
  const read = async () => (await calendar.get([], undefined, NOW, NOW + 24 * HOUR, PACIFIC)).events;
  const [lunch] = await read();
  const ask = calendar.remove(lunch, PACIFIC) as Ask;
  assert.ok(ask.prompt);
  const google = await deletePressed(calendar, ask.action ? { ...ask, action: { tool: "GOOGLECALENDAR_DELETE_EVENT", arguments: {} } } : ask, { event: { ...lunch, id: "googlecalendar:x" }, seen: [] }, async () => { throw new Error("sent"); }, PACIFIC, live);
  assert.ok("prompt" in google);
  assert.equal("prompt" in await deletePressed(calendar, ask, { event: lunch, seen: [] }, undefined, PACIFIC, live), false);
  assert.deepEqual(await read(), []);
});
