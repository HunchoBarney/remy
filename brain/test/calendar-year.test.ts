import assert from "node:assert/strict";
import { test } from "node:test";
import { Calendar } from "../src/calendar.ts";
import { readYear } from "../src/calendar-year.ts";
import { memorySql } from "./sqlite.ts";

const PACIFIC = "America/Los_Angeles";
const HOUR = 3_600_000, DAY = 24 * HOUR;
const NOW = Date.parse("2026-12-22T19:00:00Z");
const YEAR = [Date.parse("2026-01-01T08:00:00Z"), Date.parse("2027-01-01T08:00:00Z")] as const;
const ME = "me@example.com";

type Row = { id: string; summary: string; start: object; end: object; attendees?: object[] };
const timed = (id: string, at: number, extra: object = {}): Row => ({ id, summary: id, start: { dateTime: new Date(at).toISOString() }, end: { dateTime: new Date(at + HOUR).toISOString() }, ...extra });
const whole = (id: string, from: string, to: string): Row => ({ id, summary: id, start: { date: from }, end: { date: to } });
const starts = (row: Row) => Date.parse((row.start as { dateTime?: string }).dateTime ?? (row.start as { date: string }).date + "T08:00:00Z");
const ends = (row: Row) => Date.parse((row.end as { dateTime?: string }).dateTime ?? (row.end as { date: string }).date + "T08:00:00Z");

/** Google with these events by calendar, answering at most `page` of them at a time. */
function open(events: Record<string, Row[]>, page = 2500) {
  const google = { events, page, reads: [] as { calendar: string; from: number; to: number; token?: string }[], fails: (_calendar: string, _token?: string) => false };
  const at = { now: NOW };
  const sql = memorySql(), calendar = new Calendar(sql, () => at.now);
  const run = async (tool: string, args: { calendarId: string; timeMin: string; timeMax: string; pageToken?: string; maxResults?: number }) => {
    if (tool === "GOOGLECALENDAR_LIST_CALENDARS") return { items: Object.keys(google.events).map((id) => ({ id, summary: id, ...(id === ME && { primary: true }), accessRole: "owner" })) };
    const from = Date.parse(args.timeMin), to = Date.parse(args.timeMax);
    google.reads.push({ calendar: args.calendarId, from, to, token: args.pageToken });
    if (google.fails(args.calendarId, args.pageToken)) throw new Error("down");
    const found = google.events[args.calendarId].filter((row) => starts(row) < to && ends(row) > from).sort((a, b) => starts(a) - starts(b));
    const first = Number(args.pageToken ?? 0), size = Math.min(google.page, args.maxResults ?? 250);
    return { items: found.slice(first, first + size), ...(first + size < found.length && { nextPageToken: String(first + size) }) };
  };
  const year = (from: number = YEAR[0], to: number = YEAR[1], retry = false) => readYear(calendar, { apps: ["googlecalendar"], run: run as never }, from, to, PACIFIC, retry);
  const get = (from: number, to: number) => calendar.get(["googlecalendar"], run as never, from, to, PACIFIC, true, undefined, undefined, true);
  return { google, at, sql, calendar, year, get };
}
const mine = "googlecalendar:" + ME;

test("a year has every event from January to December, with whole days and what he declined marked", async () => {
  const at = Date.parse("2026-08-04T17:00:00Z");
  const { google, year } = open({ [ME]: [
    timed("january", YEAR[0] + 10 * HOUR), whole("trip", "2026-06-10", "2026-06-13"), timed("august", at),
    timed("declined", at + DAY, { attendees: [{ email: ME, self: true, responseStatus: "declined" }] }), timed("december", YEAR[1] - 2 * HOUR),
  ] });
  const { marks, events, incomplete } = await year();
  assert.deepEqual(marks[mine], [
    [YEAR[0] + 10 * HOUR, YEAR[0] + 11 * HOUR],
    [Date.parse("2026-06-10T07:00:00Z"), Date.parse("2026-06-13T07:00:00Z"), 1],
    [at, at + HOUR], [at + DAY, at + DAY + HOUR, 2],
    [YEAR[1] - 2 * HOUR, YEAR[1] - HOUR],
  ]);
  assert.deepEqual([events, incomplete, google.reads.length], [[], [], 1]);
});

test("Google's paging drops nothing from a busy year", async () => {
  const rows = Array.from({ length: 700 }, (_, i) => timed("e" + i, YEAR[0] + i * 12 * HOUR));
  const { google, year } = open({ [ME]: rows }, 250);
  const { marks, incomplete } = await year();
  assert.equal(marks[mine].length, 700);
  assert.deepEqual(incomplete, []);
  assert.equal(google.reads.length, 3);
});

test("a year is kept, so opening it again reads Google no more, and days read since are put in it", async () => {
  const { google, year, get } = open({ [ME]: [timed("old", NOW + 2 * HOUR), timed("spring", YEAR[0] + 100 * DAY)] });
  await year();
  await year();
  assert.equal(google.reads.length, 1);
  google.events[ME] = [timed("new", NOW + 5 * HOUR), timed("spring", YEAR[0] + 100 * DAY)];
  await get(NOW, NOW + 3 * DAY);
  const { marks } = await year();
  assert.deepEqual(marks[mine].map(([start]) => start).sort(), [YEAR[0] + 100 * DAY, NOW + 5 * HOUR]);
  assert.equal(google.reads.length, 2);
});

test("rewriting Year from a fresh day doesn't renew the original hour or write the marks", async () => {
  const { google, at, sql, year, get } = open({ [ME]: [timed("old", NOW + HOUR)] });
  assert.deepEqual((await year()).marks[mine], [[NOW + HOUR, NOW + 2 * HOUR]]);
  assert.equal(google.reads.length, 1);
  at.now += HOUR - 1;
  google.events[ME] = [timed("new", NOW + 2 * HOUR)];
  await get(NOW, NOW + DAY);
  assert.deepEqual((await year()).marks[mine], [[NOW + 2 * HOUR, NOW + 3 * HOUR]]);
  assert.equal(google.reads.length, 2);
  assert.deepEqual(sql.exec("SELECT key FROM plan_cache ORDER BY key").toArray().map(row => row.key), ["cal:googlecalendar:calendars", "cal:googlecalendar:calendars:today"]);
  at.now++;
  google.fails = () => true;
  const expired = await year();
  assert.equal(expired.marks[mine], undefined);
  assert.ok(expired.incomplete.includes("Google Calendar"));
  assert.equal(google.reads.length, 3);
  google.fails = () => false;
  assert.deepEqual((await year()).marks[mine], [[NOW + 2 * HOUR, NOW + 3 * HOUR]]);
  assert.equal(google.reads.length, 4);
  assert.deepEqual(sql.exec("SELECT key FROM plan_cache WHERE instr(key, ':events:') > 0").toArray(), []);
});


test("a Year patched by an overlapping day keeps the day's earlier deadline", async () => {
  const { at, calendar, google, year } = open({ [ME]: [timed("original", NOW + HOUR)] });
  let begin!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { begin = resolve; });
  const pause = new Promise<void>(resolve => { release = resolve; });
  const day = calendar.get(["googlecalendar"], async (tool) => {
    if (tool === "GOOGLECALENDAR_LIST_CALENDARS") return { items: [{ id: ME, summary: ME, primary: true, accessRole: "owner" }] };
    begin();
    await pause;
    return { items: [timed("changed", NOW + 2 * HOUR)] };
  }, NOW, NOW + DAY, PACIFIC, true);
  await started;
  at.now += 10_000;
  assert.deepEqual((await year()).marks[mine], [[NOW + HOUR, NOW + 2 * HOUR]]);
  at.now += 10_000;
  release();
  await day;
  at.now = NOW + HOUR - 1;
  assert.deepEqual((await year()).marks[mine], [[NOW + 2 * HOUR, NOW + 3 * HOUR]]);
  assert.equal(google.reads.length, 1);
  at.now++;
  assert.deepEqual((await year()).marks[mine], [[NOW + HOUR, NOW + 2 * HOUR]]);
  assert.equal(google.reads.length, 2);
});

test("Year doesn't return marks that age out while another calendar responds", async () => {
  const { at, calendar, year } = open({ [ME]: [timed("old", NOW + HOUR)], other: [] });
  await year();
  calendar.cache.forget(`cal:googlecalendar:events:other:${YEAR[0]}:${YEAR[1]}:year`);
  at.now += HOUR - 1;
  const result = await readYear(calendar, { apps: ["googlecalendar"], run: (async (_tool: string, args: { calendarId: string }) => {
    assert.equal(args.calendarId, "other");
    at.now++;
    return { items: [] };
  }) as never }, ...YEAR, PACIFIC, false);
  assert.equal(result.marks[mine], undefined);
  assert.deepEqual(result.marks["googlecalendar:other"], []);
  assert.deepEqual(result.incomplete, ["Google Calendar"]);
});

test("a year read in two parts keeps each, and an event across both is in both", async () => {
  const { google, year } = open({ [ME]: [whole("trip", "2026-10-30", "2026-11-03")] });
  const split = Date.parse("2026-11-01T07:00:00Z");
  for (let i = 0; i < 2; i++) {
    assert.equal((await year(split, YEAR[1])).marks[mine].length, 1);
    assert.equal((await year(YEAR[0], split)).marks[mine].length, 1);
  }
  assert.equal(google.reads.length, 2);
});

test("a calendar that can't be read is named, the others still come, and Retry asks again only for what was cut short", async () => {
  const { google, year } = open({ [ME]: [timed("a", NOW)], team: Array.from({ length: 3 }, (_, i) => timed("t" + i, NOW + i * DAY)) }, 2);
  google.fails = (calendar) => calendar === "team";
  const failed = await year();
  assert.deepEqual([Object.keys(failed.marks), failed.incomplete], [[mine, "remy"], ["Google Calendar"]]);
  google.fails = (_, token) => token !== undefined;
  const cut = await year();
  assert.deepEqual([cut.marks["googlecalendar:team"].length, cut.incomplete, cut.cut], [2, ["Google Calendar"], { calendars: ["googlecalendar:team"], lists: [] }]);
  google.fails = () => false;
  google.reads = [];
  assert.deepEqual((await year()).incomplete, ["Google Calendar"]);
  assert.equal(google.reads.length, 0);
  const all = await year(...YEAR, true);
  assert.deepEqual([all.marks["googlecalendar:team"].length, all.incomplete], [3, []]);
  assert.ok(google.reads.every(({ calendar }) => calendar === "team"));
});

test("a week's read cut short takes nothing out of the saved year", async () => {
  const { google, year, get } = open({ [ME]: [timed("a", NOW + HOUR), timed("b", NOW + 3 * HOUR)] });
  await year();
  google.page = 1;
  await get(NOW, NOW + 3 * DAY);
  assert.equal((await year()).marks[mine].length, 2);
});

test("other reads still stop at 93 days, for a Home that doesn't ask for a year's marks", async () => {
  const { google, get } = open({ [ME]: [timed("january", YEAR[0] + HOUR), timed("december", NOW)] });
  const { events } = await get(...YEAR);
  assert.deepEqual(events.map(({ title }) => title), ["january"]);
  assert.equal(google.reads[0].to - google.reads[0].from, 93 * DAY);
});

test("a busy Outlook year is read in ranges short enough to hold every event", async () => {
  const wall = (at: number) => ({ dateTime: new Date(at).toISOString().slice(0, 19) });
  const rows = Array.from({ length: 365 * 5 }, (_, i) => YEAR[0] + Math.floor(i / 5) * DAY + (i % 5) * HOUR).map((at, i) => ({ id: "o" + i, subject: "Work", start: wall(at), end: wall(at + HOUR / 2), at }));
  let reads = 0;
  const run = async (tool: string, args: { start_datetime: string; end_datetime: string; top: number }) => {
    if (!args.start_datetime) return { value: [{ id: "work", name: "Work", isDefaultCalendar: true, canEdit: true }] };
    reads++;
    return { value: rows.filter(({ at }) => at < Date.parse(args.end_datetime) && at + HOUR / 2 > Date.parse(args.start_datetime)).slice(0, args.top) };
  };
  const sql = memorySql(), calendar = new Calendar(sql, () => NOW);
  const { marks, incomplete, cut } = await readYear(calendar, { apps: ["outlook"], run: run as never }, ...YEAR, "UTC", false);
  assert.equal(marks["outlook:work"].length, rows.length);
  assert.deepEqual([incomplete, cut], [[], { calendars: [], lists: [] }]);
  assert.ok(reads <= 16, reads + " reads");
  const first = reads;
  const range = () => calendar.get(["outlook"], run as never, YEAR[0], YEAR[0] + DAY, "UTC", true);
  assert.equal((await range()).events.length, 5);
  assert.equal((await range()).events.length, 5);
  assert.equal(reads, first + 1);
  assert.equal((await calendar.get(["outlook"], run as never, YEAR[0], YEAR[0] + DAY, "UTC", true, undefined, undefined, true)).events.length, 5);
  assert.equal(reads, first + 2);
  assert.deepEqual(sql.exec("SELECT key FROM plan_cache ORDER BY key").toArray().map(row => row.key), ["cal:outlook:calendars", "cal:outlook:calendars:today"]);
});

test("an event someone moves from another month leaves its old day, in whichever part of the year it was", async () => {
  const { google, year, get } = open({ [ME]: [timed("moved", YEAR[0] + 70 * DAY), timed("stays", YEAR[0] + 80 * DAY)] });
  const split = Date.parse("2026-11-01T07:00:00Z");
  await year();
  await year(split, YEAR[1]);
  await year(YEAR[0], split);
  google.events[ME][0] = timed("moved", NOW + 2 * HOUR);
  await get(NOW, NOW + 3 * DAY);
  const days = async (...part: [number, number]) => (await year(...part)).marks[mine].map(([start]) => start).sort();
  assert.deepEqual(await days(...YEAR), [YEAR[0] + 80 * DAY, NOW + 2 * HOUR]);
  assert.deepEqual([await days(YEAR[0], split), await days(split, YEAR[1])], [[YEAR[0] + 80 * DAY], [NOW + 2 * HOUR]]);
});

test("a slow read of a year doesn't put back what a newer check found changed", async () => {
  const { google, calendar, year, get } = open({ [ME]: [timed("moved", NOW + 2 * HOUR), timed("stays", YEAR[0] + 80 * DAY)] });
  let answer = () => {}, asked = () => {};
  const slow = new Promise<void>((done) => { answer = done; }), started = new Promise<void>((done) => { asked = done; });
  const old = google.events[ME];
  const reading = readYear(calendar, { apps: ["googlecalendar"], run: (async (tool: string) => {
    if (tool === "GOOGLECALENDAR_LIST_CALENDARS") return { items: [{ id: ME, summary: ME, primary: true, accessRole: "owner" }] };
    asked();
    await slow;
    return { items: old };
  }) as never }, ...YEAR, PACIFIC, false);
  await started;
  google.events[ME] = [timed("moved", NOW + 5 * HOUR), old[1], timed("added", NOW + 9 * HOUR)];
  await get(NOW, NOW + 3 * DAY);
  answer();
  const now = [YEAR[0] + 80 * DAY, NOW + 5 * HOUR, NOW + 9 * HOUR];
  assert.deepEqual((await reading).marks[mine].map(([start]) => start).sort(), now);
  assert.deepEqual((await year()).marks[mine].map(([start]) => start).sort(), now);
});
