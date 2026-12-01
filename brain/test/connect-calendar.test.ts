import assert from "node:assert/strict";
import { test } from "node:test";
import { calendarConnectOffers, readConnectedCalendar } from "../src/connect-calendar.ts";
import { Calendar } from "../src/calendar.ts";
import { calendarConnectScope, Suggestions } from "../src/suggest.ts";
import { memorySql } from "./sqlite.ts";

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
  const malformed = await readConnectedCalendar(async () =>
    ({ items: [{ ...event("missing", "A broken row"), id: null }] }), NOW, "UTC", new AbortController().signal);
  assert.deepEqual(malformed, { read: 0, incomplete: true, events: [] });
});

test("Calendar connection offers retire only on the matching account and event evidence", async () => {
  const rows = await readConnectedCalendar(async () => ({ items: [event("invite", "Studio invite")] }),
    NOW, "UTC", new AbortController().signal);
  const first = calendarConnectOffers(rows.events, "account-one", NOW, "UTC")[0];
  const second = calendarConnectOffers(rows.events, "account-two", NOW, "UTC")[0];
  const suggestions = new Suggestions(memorySql());
  suggestions.found([first, second], NOW, []);
  suggestions.found([second], NOW, [calendarConnectScope("account-two")]);
  assert.deepEqual(new Set(suggestions.open(NOW, () => false).map(({ id }) => id)), new Set([first.suggestion.id, second.suggestion.id]));
  assert.equal(suggestions.reconcileCalendarConnect("account-one", NOW, NOW + 7 * 86_400_000, [], true), true);
  assert.deepEqual(suggestions.open(NOW, () => false).map(({ id }) => id), [second.suggestion.id]);
  assert.deepEqual(suggestions.open(NOW, (id) => id === second.item), [], "an answered event hides its connect card");
});

test("a fresh ordinary Calendar page cannot retract an invitation on an unread page", async () => {
  const sql = memorySql();
  const suggestions = new Suggestions(sql);
  const calendar = new Calendar(sql, () => NOW);
  const end = NOW + 7 * 86_400_000;
  const rows = await readConnectedCalendar(async () => ({ items: [event("invite", "Studio invite")] }),
    NOW, "UTC", new AbortController().signal);
  const offers = calendarConnectOffers(rows.events, "account", NOW, "UTC");
  suggestions.found(offers, NOW, []);
  let more = true;
  const run = async (tool: string) => {
    if (tool === "GOOGLECALENDAR_LIST_CALENDARS") return { items: [{ id: "primary-key", summary: "Calendar", primary: true, accessRole: "owner" }] };
    assert.equal(tool, "GOOGLECALENDAR_EVENTS_LIST");
    return { response_data: { items: [], ...(more ? { nextPageToken: "page-two" } : {}) } };
  };
  const route = { account: { id: "account", app: "googlecalendar" }, key: "account", writable: true, run };
  const reconcile = (events: Parameters<Suggestions["reconcileCalendarConnect"]>[3], from: number, to: number, complete: boolean) =>
    suggestions.reconcileCalendarConnect("account", from, to, events, complete);
  await calendar.get(["googlecalendar"], run, NOW, end, "UTC", true, route, reconcile);
  assert.equal(suggestions.open(NOW, () => false).length, 1);
  more = false;
  calendar.invalidate("googlecalendar");
  await calendar.get(["googlecalendar"], run, NOW, end, "UTC", true, route, reconcile);
  assert.equal(suggestions.open(NOW, () => false).length, 0);
});
