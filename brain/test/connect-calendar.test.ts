import assert from "node:assert/strict";
import { test } from "node:test";
import { readConnectedCalendar } from "../src/connect-calendar.ts";

const NOW = Date.parse("2026-12-01T18:00:00Z");
const event = (id: string, summary: string, status = "needsAction") => ({
  id, summary, status: "confirmed", start: { dateTime: "2026-12-04T19:30:00Z" }, end: { dateTime: "2026-12-04T20:30:00Z" },
  htmlLink: "https://calendar.google.com/calendar/event?eid=fixture", attendees: [{ self: true, responseStatus: status }],
});

test("connect reads the next 30 calendar days from primary and follows the provider cursor", async () => {
  const calls: unknown[] = [];
  const result = await readConnectedCalendar(async (tool, args, signal) => {
    assert.equal(tool, "GOOGLECALENDAR_EVENTS_LIST");
    assert.ok(signal && !signal.aborted);
    assert.equal(args.calendarId, "primary");
    assert.equal(args.timeMin, "2026-12-01T18:00:00.000Z");
    assert.equal(args.timeMax, "2026-12-31T00:00:00.000Z");
    calls.push(args.pageToken);
    if (!args.pageToken) return { items: [], nextPageToken: "next-fixture-page" };
    return { response_data: { items: [
      event("invite", "Studio invite"),
      { ...event("accepted", "Already scheduled", "accepted"), htmlLink: "https://not-calendar.test/calendar/event?eid=fixture" },
      { ...event("cancelled", "Cancelled"), status: "cancelled" },
    ] } };
  }, NOW, "UTC", new AbortController().signal);
  assert.deepEqual(calls, [undefined, "next-fixture-page"]);
  assert.equal(result.read, 3);
  assert.equal(result.incomplete, false);
  assert.deepEqual(result.events.map(({ id, needsReply, url }) => [id, needsReply, url]),
    [["invite", true, "https://calendar.google.com/calendar/event?eid=fixture"], ["accepted", false, undefined]]);
});

test("connect retains Calendar evidence but reports repeated, malformed and interrupted pages honestly", async () => {
  const aborted = new AbortController();
  const notRun = await readConnectedCalendar(async () => assert.fail("Aborted scan dispatched a read"), NOW, "UTC", AbortSignal.abort());
  assert.deepEqual(notRun, { read: 0, incomplete: true, events: [] });
  const interrupted = await readConnectedCalendar(async (_tool, args) => {
    if (args.pageToken) { aborted.abort(); return { items: [] }; }
    return { items: [event("invite", "Studio invite")], nextPageToken: "next" };
  }, NOW, "UTC", aborted.signal);
  assert.equal(interrupted.incomplete, true);
  assert.deepEqual(interrupted.events.map(({ id }) => id), ["invite"]);
  for (const nextPageToken of ["same", 42]) {
    const result = await readConnectedCalendar(async () =>
      ({ items: [event("invite", "Studio invite")], nextPageToken }), NOW, "UTC", new AbortController().signal);
    assert.equal(result.incomplete, true);
    assert.equal(result.read, 1);
  }
});
