import assert from "node:assert/strict";
import { test } from "node:test";
import { calendarConnectOffers, readConnectedCalendar } from "../src/connect-calendar.ts";
import { Calendar } from "../src/calendar.ts";
import { Suggestions } from "../src/suggest.ts";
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

test("connect follows wrapped snake-case and nonempty outer cursors", async () => {
  for (const first of [
    { response_data: { items: [], next_page_token: "page-two" } },
    { nextPageToken: "page-two", response_data: { items: [], nextPageToken: "" } },
  ]) {
    const result = await readConnectedCalendar(async (_tool, args) => args.pageToken === "page-two"
      ? { items: [event("invite", "Studio invite")] } : first, NOW, "UTC", new AbortController().signal);
    assert.equal(result.incomplete, false);
    assert.deepEqual(result.events.map(({ id }) => id), ["invite"]);
  }
  const conflict = await readConnectedCalendar(async (_tool, args) => {
    assert.equal(args.pageToken, undefined, "no arbitrary cursor chosen from contradictory tokens");
    return { nextPageToken: "page-two", response_data: { items: [], next_page_token: "other-page" } };
  }, NOW, "UTC", new AbortController().signal);
  assert.equal(conflict.incomplete, true);
});

test("connect retains Calendar evidence but reports repeated, malformed and interrupted pages honestly", async () => {
  const aborted = new AbortController();
  const notRun = await readConnectedCalendar(async () => assert.fail("Aborted scan dispatched a read"), NOW, "UTC", AbortSignal.abort());
  assert.equal(notRun.incomplete, true);
  assert.deepEqual(notRun.events, []);
  assert.equal(notRun.read, 0);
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
  assert.equal(malformed.incomplete, true);
  assert.deepEqual(malformed.events, []);
  assert.equal(malformed.read, 0);
  const malformedPage = await readConnectedCalendar(async (_tool, args) => args.pageToken
    ? { unexpected: [] } : { items: [event("invite", "Studio invite")], next_page_token: "next" },
  NOW, "UTC", new AbortController().signal);
  assert.equal(malformedPage.incomplete, true);
  assert.equal(malformedPage.read, 1);
});

test("Calendar connection offers retire only on the matching account and event evidence", async () => {
  const rows = await readConnectedCalendar(async () => ({ items: [event("invite", "Studio invite")] }),
    NOW, "UTC", new AbortController().signal);
  const first = calendarConnectOffers(rows.events, "account-one", NOW, "UTC")[0];
  const second = calendarConnectOffers(rows.events, "account-two", NOW, "UTC")[0];
  const suggestions = new Suggestions(memorySql());
  suggestions.found([first, second], NOW, []);
  assert.equal(suggestions.reconcileCalendarConnect("account-two", NOW, rows.until, rows.evidence, true), false);
  assert.deepEqual(new Set(suggestions.open(NOW, () => false).map(({ id }) => id)), new Set([first.suggestion.id, second.suggestion.id]));
  assert.equal(suggestions.reconcileCalendarConnect("account-one", NOW, NOW + 7 * 86_400_000, new Map(), true), true);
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

test("a partial Calendar read retires only invites with a verified answer, cancellation, or move", async () => {
  const sql = memorySql();
  const suggestions = new Suggestions(sql);
  const calendar = new Calendar(sql, () => NOW);
  const names = ["unknown-time", "unknown-answer", "declined", "cancelled", "moved", "unread"];
  const initial = await readConnectedCalendar(async () => ({ items: names.map((id) => event(id, id)) }),
    NOW, "UTC", new AbortController().signal);
  suggestions.found(calendarConnectOffers(initial.events, "account", NOW, "UTC"), NOW, []);
  const items = [
    { ...event("unknown-time", "unknown-time"), start: undefined, end: undefined },
    { ...event("unknown-answer", "unknown-answer"), attendees: undefined },
    { id: "declined", attendees: [{ self: true, responseStatus: "declined" }] },
    { id: "cancelled", status: "cancelled" },
    { ...event("moved", "moved"), start: { dateTime: "2026-12-04T19:00:00Z" } },
  ];
  const run = async (tool: string) => {
    if (tool === "GOOGLECALENDAR_LIST_CALENDARS") return { items: [{ id: "primary-key", summary: "Calendar", primary: true, accessRole: "owner" }] };
    return { response_data: { items, next_page_token: "page-two" } };
  };
  const route = { account: { id: "account", app: "googlecalendar" }, key: "account", writable: true, run };
  await calendar.get(["googlecalendar"], run, NOW, initial.until, "UTC", true, route, (events, from, to, complete) =>
    suggestions.reconcileCalendarConnect("account", from, to, events, complete));
  const remaining = () => suggestions.open(NOW, () => false).map(({ title }) => title).sort();
  assert.deepEqual(remaining(), ["unknown-answer", "unknown-time", "unread"]);

  suggestions.found(calendarConnectOffers(initial.events, "account", NOW, "UTC"), NOW, []);
  const partial = await readConnectedCalendar(async (_tool, args) => args.pageToken ? { unexpected: [] }
    : { response_data: { items, next_page_token: "page-two" } }, NOW, "UTC", new AbortController().signal);
  suggestions.reconcileCalendarConnect("account", NOW, partial.until, partial.evidence, !partial.incomplete);
  assert.deepEqual(remaining(), ["unknown-answer", "unknown-time", "unread"]);
});
