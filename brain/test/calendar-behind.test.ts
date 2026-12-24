import assert from "node:assert/strict";
import { test } from "node:test";
import { Calendar } from "../src/calendar.ts";
import { memorySql } from "./sqlite.ts";

const PACIFIC = "America/Los_Angeles";
const HOUR = 3_600_000, DAY = 24 * HOUR;
const NOW = Date.parse("2026-11-25T08:00:00Z");
const WEEK = [NOW - 3 * DAY, NOW + 4 * DAY] as const, MONTH = [NOW - 24 * DAY, NOW + 11 * DAY] as const;

type Row = { id: string; summary: string; description?: string; location?: string; start: { dateTime: string }; end: { dateTime: string } };
const event = (id: string, at: number, summary = id): Row => ({ id, summary, start: { dateTime: new Date(at).toISOString() }, end: { dateTime: new Date(at + HOUR).toISOString() } });

function open(rows: Row[], extra: object = {}) {
  const google = { rows, extra, reads: 0 };
  const at = { now: NOW };
  const calendar = new Calendar(memorySql(), () => at.now);
  const patches: Record<string, unknown>[] = [];
  const run = async (tool: string, args: { timeMin: string; timeMax: string; event_id: string }) => {
    if (tool === "GOOGLECALENDAR_PATCH_EVENT") { patches.push(args); return {}; }
    if (tool === "GOOGLECALENDAR_EVENTS_GET") return { response_data: google.rows.find((e) => e.id === args.event_id) };
    if (tool === "GOOGLECALENDAR_LIST_CALENDARS") return { items: [{ id: "me@example.com", summary: "me", primary: true, accessRole: "owner" }] };
    google.reads++;
    return { ...google.extra, items: google.rows.filter((e) => Date.parse(e.start.dateTime) < Date.parse(args.timeMax) && Date.parse(e.end.dateTime) > Date.parse(args.timeMin)) };
  };
  const get = (from: number, to: number, checkToday: boolean) => calendar.get(["googlecalendar"], run as never, from, to, PACIFIC, true, undefined, undefined, checkToday);
  const titles = async () => (await get(...WEEK, false)).events.map((e) => e.title);
  const move = async (id: string) => {
    const shown = (await get(...WEEK, false)).events.find((e) => e.id === "googlecalendar:" + id)!;
    return async () => { await calendar.update(["googlecalendar"], run as never, { ...shown, start: shown.start + HOUR, end: shown.end + HOUR }, PACIFIC); return patches.at(-1)!; };
  };
  return { google, at, move, week: () => get(...WEEK, false), month: () => get(...MONTH, false), check: () => get(NOW, NOW + 3 * DAY, true), titles };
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
