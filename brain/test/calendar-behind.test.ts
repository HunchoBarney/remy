import assert from "node:assert/strict";
import { test } from "node:test";
import { Calendar } from "../src/calendar.ts";
import type { Check } from "../src/calendar-behind.ts";
import { memorySql } from "./sqlite.ts";

const PACIFIC = "America/Los_Angeles";
const HOUR = 3_600_000, DAY = 24 * HOUR;
const NOW = Date.parse("2026-11-25T08:00:00Z");
const WEEK = [NOW - 3 * DAY, NOW + 4 * DAY] as const, MONTH = [NOW - 24 * DAY, NOW + 11 * DAY] as const;

type Row = { id: string; summary: string; description?: string; location?: string; start: { dateTime: string }; end: { dateTime: string } };
const event = (id: string, at: number, summary = id): Row => ({ id, summary, start: { dateTime: new Date(at).toISOString() }, end: { dateTime: new Date(at + HOUR).toISOString() } });

function open(rows: Row[], extra: object = {}) {
  const google = { rows, extra, reads: 0, lists: 0, cut: "" };
  const at = { now: NOW };
  const calendar = new Calendar(memorySql(), () => at.now);
  const patches: Record<string, unknown>[] = [];
  const run = async (tool: string, args: { timeMin: string; timeMax: string; event_id: string }) => {
    if (tool === "GOOGLECALENDAR_PATCH_EVENT") { patches.push(args); return {}; }
    if (tool === "GOOGLECALENDAR_EVENTS_GET") return { response_data: google.rows.find((e) => e.id === args.event_id) };
    if (tool === "GOOGLECALENDAR_LIST_CALENDARS") return google.lists++, google.cut === "calendars" ? { items: [], nextPageToken: "more" } : { items: [{ id: "me@example.com", summary: "me", primary: true, accessRole: "owner" }] };
    google.reads++;
    return { ...google.extra, ...(google.cut === "events" && { nextPageToken: "more" }), items: google.rows.filter((e) => Date.parse(e.start.dateTime) < Date.parse(args.timeMax) && Date.parse(e.end.dateTime) > Date.parse(args.timeMin)) };
  };
  const get = (from: number, to: number, checkToday: Check) => calendar.get(["googlecalendar"], run as never, from, to, PACIFIC, true, undefined, undefined, checkToday);
  const titles = async () => (await get(...WEEK, false)).events.map((e) => e.title);
  const move = async (id: string) => {
    const shown = (await get(...WEEK, false)).events.find((e) => e.id === "googlecalendar:" + id)!;
    return async () => { await calendar.update(["googlecalendar"], run as never, { ...shown, start: shown.start + HOUR, end: shown.end + HOUR }, PACIFIC); return patches.at(-1)!; };
  };
  return { google, at, calendar, move, get, week: () => get(...WEEK, false), month: () => get(...MONTH, false), check: () => get(NOW, NOW + 3 * DAY, true), titles };
}

test("a meeting the left column finds reaches the week on its next read", async () => {
  const { google, week, check, titles } = open([event("standup", NOW + 2 * HOUR)]);
  await week();
  google.rows.push(event("budget", NOW + 5 * HOUR));
  assert.deepEqual(await titles(), ["standup"]);
  assert.equal((await check()).behind, true);
  assert.deepEqual(await titles(), ["standup", "budget"]);
});

test("a meeting moved, renamed or cancelled by someone else reaches the week", async () => {
  const { google, week, check, titles } = open([event("a", NOW + 2 * HOUR), event("b", NOW + 4 * HOUR), event("c", NOW + 6 * HOUR)]);
  await week();
  google.rows = [event("a", NOW + 8 * HOUR), event("b", NOW + 4 * HOUR, "b renamed")];
  assert.equal((await check()).behind, true);
  assert.deepEqual(await titles(), ["b renamed", "a"]);
});

test("checking again when nothing changed keeps the saved week and reads Google no more for it", async () => {
  const { google, week, check } = open([event("past", NOW - 2 * DAY), event("standup", NOW + 2 * HOUR), event("later", NOW + 3 * DAY + 5 * HOUR)]);
  await week();
  for (let i = 0; i < 3; i++) assert.ok(!("behind" in (await check())));
  const before = google.reads;
  await week();
  assert.equal(google.reads, before);
});

test("a check cut short doesn't call what it left out gone", async () => {
  const { google, week, check } = open([event("a", NOW + 2 * HOUR), event("b", NOW + 4 * HOUR)]);
  await week();
  google.rows = google.rows.slice(0, 1);
  google.extra = { nextPageToken: "more" };
  assert.ok(!("behind" in (await check())));
});

test("moving an event never cuts its long notes in Google, just after the week is found behind or an hour later", async () => {
  // A space where the notes are cut is trimmed on the way back from the window
  for (const description of ["n".repeat(3000), "n".repeat(1999) + " and more"]) for (const later of [0, 2 * HOUR]) {
    const { google, at, move, check } = open([{ ...event("late", NOW + 3 * DAY + 5 * HOUR), description }, event("standup", NOW + 2 * HOUR)]);
    const save = await move("late");
    google.rows.push(event("budget", NOW + 5 * HOUR));
    at.now += later;
    await check();
    const patch = await save();
    assert.equal(patch.event_id, "late");
    assert.ok(!("description" in patch), `${description.length} characters, ${later / HOUR} hours later`);
  }
});

test("moving an event never cuts notes someone changed, with the month still saved from before", async () => {
  const { google, month, week, check, move } = open([{ ...event("plan", NOW + 2 * HOUR), description: "Old start. " + "n".repeat(3000) }]);
  await month();
  await week();
  google.rows[0].description = "New start. " + "n".repeat(3000);
  assert.equal((await check()).behind, true);
  const patch = await (await move("plan"))();
  assert.equal(patch.event_id, "plan");
  assert.ok(!("description" in patch));
});

test("a month left saved from before doesn't have the week loaded again at every check", async () => {
  const { google, month, week, check } = open([event("standup", NOW + 2 * HOUR)]);
  await month();
  await week();
  google.rows.push(event("budget", NOW + 5 * HOUR));
  assert.equal((await check()).behind, true);
  await week();
  for (let i = 0; i < 3; i++) assert.ok(!("behind" in (await check())));
});

test("an Outlook event that has gained guests is never moved, whichever of his saved days knows of them", async () => {
  const wall = (at: number) => ({ dateTime: new Date(at).toISOString().slice(0, 19) });
  for (const saved of [[WEEK], [MONTH, WEEK], [WEEK, MONTH]]) for (const reloaded of [false, true]) {
    const review: Record<string, unknown> = { id: "o1", subject: "Review", start: wall(NOW + 2 * HOUR), end: wall(NOW + 3 * HOUR) };
    const writes: string[] = [];
    const run = async (tool: string) => {
      if (tool === "OUTLOOK_LIST_CALENDARS") return { value: [{ id: "cal1", name: "Calendar", canEdit: true, isDefaultCalendar: true }] };
      if (tool === "OUTLOOK_GET_CALENDAR_VIEW") return { value: [review] };
      writes.push(tool);
      return {};
    };
    const calendar = new Calendar(memorySql(), () => NOW);
    const get = (from: number, to: number, checkToday = false) => calendar.get(["outlook"], run as never, from, to, "UTC", true, undefined, undefined, checkToday);
    for (const [from, to] of saved) await get(from, to);
    const drawn = (await get(...WEEK)).events[0];
    review.attendees = [{ emailAddress: { address: "a@example.com" } }];
    assert.equal((await get(NOW, NOW + 3 * DAY, true)).behind, true);
    const shown = reloaded ? (await get(...WEEK)).events[0] : drawn;
    assert.equal(Boolean(shown.attendees), reloaded);
    await assert.rejects(calendar.update(["outlook"], run as never, { ...shown, start: shown.start + HOUR, end: shown.end + HOUR }, "UTC"), /has guests/);
    assert.deepEqual(writes, []);
  }
});

const NEXT = [NOW + 4 * DAY, NOW + 11 * DAY] as const;

test("days read again show in every other view of them on its next read, whichever view he looked at", async () => {
  for (const [looked, other] of [[NEXT, MONTH], [MONTH, NEXT]] as const) for (const fresh of [true, false]) {
    const { google, at, get } = open([event("kickoff", NOW + 6 * DAY)]);
    await get(...other, false);
    if (fresh) await get(...looked, false);
    google.rows.push(event("school closed", NOW + 5 * DAY));
    at.now += 6 * 60_000;
    const titles = async (days: readonly [number, number], check = false) => (await get(...days, check)).events.map((e) => e.title);
    assert.deepEqual(await titles(looked, fresh), ["school closed", "kickoff"]);
    assert.deepEqual(await titles(other), ["school closed", "kickoff"]);
    const before = google.reads;
    for (const days of [looked, other]) assert.deepEqual(await titles(days), ["school closed", "kickoff"]);
    assert.equal(google.reads, before);
  }
});

test("a cached push keeps the oldest list and event check even after a newer read", async () => {
  const { at, google, get, week } = open([event("standup", NOW + 2 * HOUR)]);
  await week();
  at.now += 45 * 60_000;
  const cached = await week();
  assert.equal(cached.age, 45 * 60_000);
  assert.equal(cached.oldest_at, NOW);
  assert.equal(cached.checks?.[0].checked_at, NOW);
  assert.equal(google.reads, 1);

  await get(...MONTH, true);
  const mixed = await week();
  assert.equal(mixed.checks?.[0].checked_at, at.now);
  assert.equal(mixed.oldest_at, NOW);
});

test("a disjoint list refresh leaves a cached occurrence's page evidence unchanged", async () => {
  const { at, google, get, week } = open([event("standup", NOW + 2 * HOUR)]);
  const id = "googlecalendar:me@example.com";
  const original = await week();
  assert.deepEqual(original.calendar_evidence?.[id], { list_at: NOW, events_at: NOW });

  const moved = NOW + 6 * DAY;
  google.rows = [event("standup", moved)];
  at.now += 60_000;
  const placement = await get(...NEXT, false);
  assert.equal(placement.events[0].start, moved);
  assert.deepEqual(placement.calendar_evidence?.[id], { list_at: NOW, events_at: at.now });

  at.now += 60_000;
  await get(NOW + 15 * DAY, NOW + 18 * DAY, true);
  const mixed = await week();
  assert.equal(mixed.events[0].start, NOW + 2 * HOUR);
  assert.equal(mixed.checks?.[0].checked_at, at.now);
  assert.equal(mixed.oldest_at, NOW);
  assert.deepEqual(mixed.calendar_evidence?.[id], { list_at: at.now, events_at: NOW });
});

test("a partial recheck dates only rows it actually kept from the saved week", async () => {
  for (const before of [[], [event("a", NOW + HOUR)]]) {
    const { at, google, get, week } = open(before);
    await week();
    at.now += 45 * 60_000;
    google.rows = [event("a", NOW + HOUR, "new")];
    google.cut = "events";
    await get(...WEEK, true);
    const current = await week();
    assert.deepEqual(current.events.map(e => e.title), ["new"]);
    assert.equal(current.checks?.[0].status, "partial");
    assert.equal(current.oldest_at, at.now);
    assert.equal(google.reads, 2);
  }
});

test("a partial recheck does not renew rows borrowed from the earlier page", async () => {
  const { at, google, get, week } = open([event("a", NOW + HOUR), event("b", NOW + 2 * HOUR)]);
  await week();
  at.now += 45 * 60_000;
  google.rows = google.rows.slice(0, 1);
  google.cut = "events";
  await get(...WEEK, true);
  const mixed = await week();
  assert.deepEqual(mixed.events.map(e => e.title), ["a", "b"]);
  assert.equal(mixed.checks?.[0].checked_at, at.now);
  assert.equal(mixed.oldest_at, NOW);
});

test("a read says how old its days are, and days read again are new wherever they show next", async () => {
  const { at, google, get } = open([event("kickoff", NOW + 6 * DAY)]);
  assert.equal((await get(...NEXT, false)).age, 0);
  at.now += 6 * 60_000;
  assert.equal((await get(...NEXT, false)).age, 6 * 60_000);
  await get(...NEXT, true);
  at.now += 60_000;
  const before = google.reads;
  assert.equal((await get(...NEXT, false)).age, 60_000);
  assert.equal(google.reads, before);
});

test("a reminder with no length doesn't hide that another event of those days was cancelled", async () => {
  const ping = event("ping", NOW + 5 * DAY);
  ping.end = ping.start;
  const { google, get } = open([ping, event("cancelled", NOW + 6 * DAY)]);
  await get(...MONTH, false);
  google.rows = [ping];
  assert.equal((await get(...NEXT, true)).behind, true);
  assert.deepEqual((await get(...MONTH, false)).events.map((e) => e.title), ["ping"]);
  assert.deepEqual((await get(NOW + 5 * DAY - HOUR, NOW + 5 * DAY + HOUR, true)).incomplete, ["Google Calendar"]);
});

test("today is taken from the days just read around it, and asked for when they don't hold it or were cut short", async () => {
  const { google, get } = open([event("standup", NOW + 2 * HOUR), event("later", NOW + 3 * DAY + 5 * HOUR)]);
  const today = async () => (await get(NOW, NOW + 3 * DAY, "just_read")).events.map((e) => e.title);
  await get(...WEEK, true);
  assert.deepEqual([await today(), google.reads], [["standup"], 1]);
  await get(...NEXT, true);
  assert.deepEqual([await today(), google.reads], [["standup"], 2]);
  const other = open([event("standup", NOW + 2 * HOUR)]);
  other.google.extra = { nextPageToken: "more" };
  await other.get(...WEEK, true);
  await other.get(NOW, NOW + 3 * DAY, "just_read");
  assert.equal(other.google.reads, 2);
});

test("a check cut short, or that brings no list, takes nothing away from the days saved before it", async () => {
  for (const cut of ["events", "calendars"]) {
    const { google, get, week, titles } = open([event("a", NOW + 2 * HOUR), event("b", NOW + 4 * HOUR)]);
    await week();
    google.cut = cut;
    if (cut === "events") google.rows = [event("b", NOW + 5 * HOUR, "b moved"), event("c", NOW + 6 * HOUR)];
    assert.deepEqual((await get(...WEEK, true)).incomplete, ["Google Calendar"]);
    google.cut = "";
    const before = google.reads;
    assert.deepEqual(await titles(), cut === "events" ? ["a", "b moved", "c"] : ["a", "b"]);
    assert.equal(google.reads, before);
  }
});

test("days read with nothing saved before are read again when a check of them was cut short", async () => {
  const { google, get, titles } = open([event("a", NOW + 2 * HOUR)]);
  google.cut = "events";
  await get(...WEEK, true);
  google.cut = "";
  assert.deepEqual(await titles(), ["a"]);
  assert.equal(google.reads, 2);
});

test("the days open in Calendar are read again without asking for a list read a moment ago", async () => {
  const { at, google, get, check } = open([event("a", NOW + 2 * HOUR)]);
  await check();
  await get(...WEEK, "days");
  assert.deepEqual([google.reads, google.lists], [2, 1]);
  at.now += 60_000;
  await get(...WEEK, "days");
  assert.deepEqual([google.reads, google.lists], [3, 2]);
});

test("a read that a change to his events cuts across is made again, and one that fails by itself or loses its account isn't", async () => {
  const { calendar } = open([]);
  let reads = 0;
  const got = await calendar.cache.settled(async (current) => {
    if (++reads === 1) calendar.cache.drop("cal:googlecalendar:events:");
    current();
    return reads;
  });
  assert.equal(got, 2);
  await assert.rejects(calendar.cache.settled(async () => { reads++; throw new Error("down"); }), /down/);
  await assert.rejects(calendar.cache.settled(async (current) => { reads++; calendar.invalidate("googlecalendar"); current(); }), /apps changed/);
  assert.equal(reads, 4);
});

test("an event found deleted doesn't come back when a later check is cut short", async () => {
  const { google, get, week, titles } = open([event("a", NOW + 2 * HOUR), event("b", NOW + 4 * HOUR)]);
  await week();
  google.rows = [event("a", NOW + 2 * HOUR)];
  assert.equal((await get(...WEEK, true)).behind, true);
  google.cut = "events";
  await get(...WEEK, true);
  assert.deepEqual(await titles(), ["a"]);
});
