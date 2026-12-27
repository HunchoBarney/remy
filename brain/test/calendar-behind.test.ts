import assert from "node:assert/strict";
import { test } from "node:test";
import { Calendar, eventKey, type GoogleCalendarRoute, Undos } from "../src/calendar.ts";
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
  const sql = memorySql(), calendar = new Calendar(sql, () => at.now);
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
  return { google, at, calendar, sql, move, get, week: () => get(...WEEK, false), month: () => get(...MONTH, false), check: () => get(NOW, NOW + 3 * DAY, true), titles };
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

test("only a partial page that keeps an earlier row keeps its original hour", async () => {
  const a = event("a", NOW + HOUR), b = event("b", NOW + 2 * HOUR);
  for (const saved of [[a, b], [], [a], [event("a", NOW + HOUR, "old")]]) {
    const { at, google, week, get } = open(saved);
    await week();
    at.now += 45 * 60_000;
    google.rows = [a];
    google.cut = "events";
    const fresh = await get(...WEEK, true);
    assert.equal(fresh.oldest_at, at.now);
    const merged = await week();
    const kept = saved.includes(b);
    assert.deepEqual(merged.events.map((event) => event.title), kept ? ["a", "b"] : ["a"]);
    assert.equal(merged.checks?.[0].status, "partial");
    assert.equal(merged.checks?.[0].checked_at, at.now);
    assert.equal(merged.oldest_at, kept ? NOW : at.now);
    assert.equal(merged.age, kept ? 45 * 60_000 : 0);
    assert.equal(google.reads, 2);
  }
});

test("Undo keeps the title already checked when the next check was cut short and another calendar failed", async () => {
  let now = NOW, reads = 0;
  const sql = memorySql(), calendar = new Calendar(sql, () => now);
  let title = "Old", fail = false, cut = false;
  const run = async (tool: string, { calendarId }: { calendarId: string }) => {
    if (tool === "GOOGLECALENDAR_LIST_CALENDARS") return { items: [
      { id: "work", summary: "Work", primary: true, accessRole: "owner" },
      { id: "other", summary: "Other", accessRole: "owner" },
    ] };
    assert.equal(tool, "GOOGLECALENDAR_EVENTS_LIST");
    reads++;
    if (calendarId === "other") {
      if (fail) throw new Error("Unavailable");
      return { items: [] };
    }
    return { items: title ? [event("a", NOW + HOUR, title)] : [], ...(cut && { nextPageToken: "more" }) };
  };
  const read = (check: boolean) => calendar.get(["googlecalendar"], run as never, NOW, NOW + 3 * DAY, PACIFIC, check, undefined, undefined, check);
  const first = await read(false);
  assert.equal(first.calendars.filter(c => c.shown && c.source === "googlecalendar").length, 2);
  assert.equal(first.events[0].title, "Old");
  const added = await calendar.create([], undefined, { calendar: "remy", title: "Undo me", start: NOW + 2 * HOUR, end: NOW + 3 * HOUR }, PACIFIC);
  now += 45 * 60_000;
  title = "New";
  assert.deepEqual((await read(true)).events.map(e => e.title), ["New", "Undo me"]);
  now += 60_000;
  title = "";
  cut = true;
  fail = true;
  await assert.rejects(read(true), /Connected app read failed/);
  now += 60_000;
  const undo = new Undos(sql, () => now).take(added.id)!;
  assert.equal(calendar.deleteOwn(String(undo.arguments.id)), true);
  const push = await read(false);
  assert.equal(reads, 6);
  assert.equal(push.checks?.[0].status, "partial");
  assert.equal(push.checks?.[0].checked_at, NOW + 46 * 60_000);
  assert.equal(push.age, 2 * 60_000);
  assert.deepEqual(push.events.map(e => e.title), ["New"]);
  assert.equal(push.oldest_at, NOW);

  now += 60_000;
  fail = false;
  assert.deepEqual((await read(true)).events, []);
  const again = await read(false);
  assert.equal(again.events[0].title, "New");
  assert.equal(again.age, 3 * 60_000);
  assert.equal(again.oldest_at, NOW);
  now += 60_000;
  title = "Changed";
  assert.equal((await read(true)).events[0].title, "Changed");
  const changed = await read(false);
  assert.equal(changed.events[0].title, "Changed");
  assert.equal(changed.oldest_at, now);
});

for (const legacy of [false, true]) test(`alternating partial pages date only the versions kept from a ${legacy ? "legacy" : "timed"} check`, async () => {
  const a = (name: string) => event("a", NOW + HOUR, name);
  const b = (name: string) => event("b", NOW + 2 * HOUR, name);
  const { at, google, week, get, calendar } = open([a("A0"), b("B0")]);
  await week();
  at.now += 10 * 60_000;
  google.rows = [a("A1"), b("B1")];
  await get(...WEEK, true);
  at.now += 20 * 60_000;
  google.cut = "events";
  google.rows = [a("A2")];
  await get(...WEEK, true);
  if (legacy) {
    const [[key, page]] = calendar.cache.entries<{ rows: unknown[]; checked_at: number; rows_at: number }>("cal:googlecalendar:events:me@example.com:today:");
    calendar.cache.rewrite(key, { rows: page.rows, checked_at: page.checked_at, rows_at: page.rows_at, incomplete: true });
  }
  at.now += 60_000;
  google.rows = [b("B2")];
  await get(...WEEK, true);
  at.now += 60_000;
  const latest = await week();
  assert.deepEqual(latest.events.map(e => e.title), ["A2", "B2"]);
  assert.equal(latest.oldest_at, NOW);
  assert.equal(latest.age, (legacy ? 22 : 2) * 60_000);
  assert.equal(google.reads, 4);

  google.rows = [a("A3")];
  await get(...WEEK, true);
  at.now += 60_000;
  const next = await week();
  assert.deepEqual(next.events.map(e => e.title), ["A3", "B2"]);
  assert.equal(next.oldest_at, NOW);
  assert.equal(next.age, 2 * 60_000);
  assert.equal(google.reads, 5);
});

for (const mode of ["timed", "legacy", "unchanged"]) test(`a confirmed match keeps its read time without another copy of the saved event: ${mode}`, async () => {
  const a = event("a", NOW + HOUR, "A0"), b = event("b", NOW + 2 * HOUR, "B0");
  const { at, google, week, get, calendar } = open([a, b]);
  const checked = () => calendar.cache.entries<{ rows: { title: string }[]; checked_at: number; rows_at?: number }>("cal:googlecalendar:events:me@example.com:today:")[0];
  await week();
  at.now += 10 * 60_000;
  if (mode !== "unchanged") google.rows = [event("a", NOW + HOUR, "A1"), event("b", NOW + 2 * HOUR, "B1")];
  await get(...WEEK, true);
  at.now += 20 * 60_000;
  google.cut = "events";
  google.rows = [a];
  await get(...WEEK, true);
  if (mode === "legacy") {
    const [key, page] = checked();
    calendar.cache.rewrite(key, { rows: page.rows, checked_at: page.checked_at, rows_at: page.rows_at, incomplete: true });
  }
  at.now += 60_000;
  const last = mode === "unchanged" ? b : event("b", NOW + 2 * HOUR, "B2");
  google.rows = [last];
  assert.deepEqual((await get(...WEEK, true)).events.map(e => e.title), [last.summary]);
  assert.deepEqual(checked()[1].rows.map(e => e.title), [last.summary]);
  at.now += 60_000;
  for (const empty of [false, true]) {
    if (empty) {
      google.rows = [];
      assert.deepEqual((await get(...WEEK, true)).events, []);
    }
    const merged = await week();
    assert.deepEqual(merged.events.map(e => e.title), ["A0", last.summary]);
    assert.equal(merged.oldest_at, NOW);
    assert.equal(merged.age, (mode === "legacy" ? 22 : 2) * 60_000);
  }
  assert.equal(google.reads, 5);
});

for (const revert of [false, true]) test(`Today keeps borrowed versions only to the original hour (reverted: ${revert})`, async () => {
  const { at, google, week, get, sql, calendar } = open([event("a", NOW + HOUR, "Original")]);
  const prefix = "cal:googlecalendar:events:";
  const stored = () => sql.exec("SELECT key, value FROM plan_cache WHERE substr(key, 1, ?) = ?", prefix.length, prefix).toArray();
  await week();
  assert.deepEqual(stored(), []);
  at.now += 10 * 60_000;
  google.rows = [event("a", NOW + HOUR, "Changed")];
  await get(...WEEK, true);
  if (revert) {
    at.now += 20 * 60_000;
    google.rows = [event("a", NOW + HOUR, "Original")];
    await get(...WEEK, true);
  }
  google.cut = "events";
  google.rows = [event("b", NOW + 2 * HOUR, "Fresh")];
  at.now = NOW + HOUR - 1;
  assert.deepEqual((await get(...WEEK, true)).events.map(e => e.title), ["Fresh"]);
  const warm = await week();
  assert.deepEqual(warm.events.map(e => e.title), [revert ? "Original" : "Changed", "Fresh"]);
  assert.equal(warm.oldest_at, NOW);
  assert.deepEqual(stored(), []);
  assert.equal(calendar.cached("googlecalendar:a"), true);
  at.now++;
  assert.equal(calendar.cached("googlecalendar:a"), false);
  assert.deepEqual(calendar.cache.entries<{ rows: { title: string }[] }>(prefix).map(([, page]) => page.rows.map(row => row.title)), [["Fresh"]]);
  assert.deepEqual((await week()).events.map(e => e.title), ["Fresh"]);
  assert.deepEqual(stored(), []);
});


test("overlapping Today reads keep the hour of the version they carry, even if the range started later", async () => {
  const { at, calendar } = open([]);
  let begin!: () => void, release!: () => void, reads = 0;
  const started = new Promise<void>(resolve => { begin = resolve; });
  const wait = new Promise<void>(resolve => { release = resolve; });
  let items = [event("a", NOW + HOUR, "Original")], partial = false;
  const run = async (tool: string) => {
    if (tool === "GOOGLECALENDAR_LIST_CALENDARS") return { items: [{ id: "work", summary: "Work", primary: true, accessRole: "owner" }] };
    if (++reads === 1) {
      begin();
      await wait;
      return { items: [event("a", NOW + HOUR, "Changed")], nextPageToken: "next" };
    }
    return { items, ...(partial ? { nextPageToken: "next" } : {}) };
  };
  const get = (check: boolean) => calendar.get(["googlecalendar"], run, ...WEEK, PACIFIC, true, undefined, undefined, check);
  const today = get(true);
  await started;
  at.now += 10_000;
  assert.equal((await get(false)).events[0].title, "Original");
  at.now += 10_000;
  release();
  assert.equal((await today).events[0].title, "Changed");
  at.now += 10_000;
  items = [event("b", NOW + 2 * HOUR, "Fresh")];
  partial = true;
  await get(true);
  at.now = NOW + HOUR - 1;
  const before = await get(false);
  assert.deepEqual(before.events.map(e => e.title), ["Changed", "Fresh"]);
  assert.equal(before.age, HOUR - 20_001);
  assert.equal(reads, 3);
  at.now++;
  assert.ok(!calendar.cache.entries<{ rows: { title: string }[] }>("cal:googlecalendar:events:work:").some(([, page]) => page.rows.some(row => row.title === "Changed")));
  assert.deepEqual((await get(false)).events.map(e => e.title), ["Fresh"]);
  assert.equal(reads, 4);
});

for (const crossing of [false, true]) test(`a sibling calendar cannot extend a borrowed row's hour (crossed: ${crossing})`, async () => {
  const { at, calendar } = open([]);
  let begin!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { begin = resolve; });
  const wait = new Promise<void>(resolve => { release = resolve; });
  let partial = false, pause = false;
  const run = async (tool: string, { calendarId }: { calendarId?: string }) => {
    if (tool === "GOOGLECALENDAR_LIST_CALENDARS") return { items: [
      { id: "work", summary: "Work", primary: true, accessRole: "owner" },
      { id: "other", summary: "Other", accessRole: "owner" },
    ] };
    if (calendarId === "other") {
      if (pause) { begin(); await wait; }
      return { items: [event("b", NOW + 2 * HOUR)] };
    }
    return partial ? { items: [], nextPageToken: "next" } : { items: [event("a", NOW + HOUR)] };
  };
  const get = (check: boolean) => calendar.get(["googlecalendar"], run, ...WEEK, PACIFIC, true, undefined, undefined, check);
  await get(false);
  at.now += HOUR / 2;
  await get(true);
  at.now += 60_000;
  partial = true;
  await get(true);
  for (const [key] of calendar.cache.entries("cal:googlecalendar:events:other:")) calendar.cache.forget(key);
  at.now = NOW + HOUR - 1;
  pause = true;
  const result = get(false);
  await started;
  if (crossing) at.now++;
  release();
  if (crossing) await assert.rejects(result, /Calendar reads expired/);
  else {
    const before = await result;
    assert.deepEqual(before.events.map(e => e.title), ["a", "b"]);
    assert.equal(before.age, HOUR / 2 - 1);
    assert.equal(before.oldest_at, NOW);
  }
});

test("Calendar checks the provider deadline again after saving the requested window bounds", async () => {
  const { at, calendar } = open([]);
  const run = async (tool: string) => tool === "GOOGLECALENDAR_LIST_CALENDARS"
    ? { items: [{ id: "work", summary: "Work", primary: true, accessRole: "owner" }] } : { items: [event("a", NOW + HOUR)] };
  await calendar.get(["googlecalendar"], run, ...WEEK, PACIFIC, true);
  at.now += HOUR - 1;
  let written = false;
  await assert.rejects(calendar.get(["googlecalendar"], run, ...WEEK, PACIFIC, true, undefined, undefined, false, false, undefined, async () => {
    written = true;
    at.now++;
  }), /Calendar reads expired/);
  assert.ok(written);
});

test("restart keeps lists and source data but does not restore any server provider pages", async () => {
  const { at, week, sql, calendar } = open([event("a", NOW + HOUR, "Original")]);
  await calendar.create([], undefined, { calendar: "remy", title: "Owned", start: NOW + HOUR, end: NOW + 2 * HOUR }, PACIFIC);
  await week();
  calendar.show("outlook:elsewhere", false);
  const put = (key: string) => sql.exec("INSERT OR REPLACE INTO plan_cache (key, at, value) VALUES (?, ?, ?)", key, NOW, "not a JSON page");
  const who = "a".repeat(64);
  for (const key of [
    `cal:googlecalendar:events:me@example.com:${WEEK[0]}:${WEEK[1]}`,
    `cal:googlecalendar:~googlecalendar=sample~:view:${who}:events:me@example.com:today:${WEEK[0]}-${WEEK[1]}`,
    `cal:outlook:events:synthetic:calendar:${WEEK[0]}:${WEEK[1]}:year`,
    `cal:outlook:events:synthetic:calendar:${WEEK[0]}:${WEEK[1]}`,
  ]) put(key);
  const uncertain = "cal:outlook:events:unrecognized";
  put(uncertain);
  put("tasks:outlook:lists");
  const next = new Calendar(sql, () => at.now);
  const keys = sql.exec("SELECT key FROM plan_cache ORDER BY key").toArray().map(row => row.key);
  assert.deepEqual(keys, ["cal:googlecalendar:calendars", uncertain, "tasks:outlook:lists"]);
  assert.equal(next.cached("googlecalendar:a"), false);
  let eventReads = 0;
  const fail = async () => { eventReads++; throw new Error("Unavailable"); };
  await assert.rejects(next.get(["googlecalendar"], fail, ...WEEK, PACIFIC, true), /Connected app read failed/);
  assert.equal(eventReads, 1);
  assert.deepEqual(next.own(...WEEK).map(event => event.title), ["Owned"]);
  assert.deepEqual(sql.exec("SELECT * FROM calendar_shown").toArray().map(({ id, shown }) => [id, shown]), [["outlook:elsewhere", 0]]);
  assert.deepEqual(sql.exec("SELECT key FROM plan_cache ORDER BY key").toArray().map(row => row.key), keys);
});

test("server provider pages stay within their Home, account and granted scope, and clearing them fences an in-flight fill", async () => {
  const { at, calendar, sql } = open([]);
  const nextHome = new Calendar(memorySql(), () => at.now);
  const scoped = new Calendar(sql, () => at.now, "googlecalendar=sample", calendar.cache);
  const url = (key: string, writable = true) => eventKey("googlecalendar", { key, writable } as GoogleCalendarRoute) + `primary:${WEEK[0]}:${WEEK[1]}`;
  const a = url("a".repeat(64)), b = url("b".repeat(64)), view = url("a".repeat(64), false);
  const read = (id: string) => async () => ({ rows: [{ id }], checked_at: at.now });
  await calendar.cache.read(a, read("owner"));
  await scoped.cache.read(a, read("scoped"));
  await calendar.cache.read(b, read("other-account"));
  assert.deepEqual(calendar.cache.saved(a), { rows: [{ id: "owner" }], checked_at: NOW });
  assert.deepEqual(scoped.cache.saved(a), { rows: [{ id: "scoped" }], checked_at: NOW });
  assert.equal(calendar.cache.saved(view), undefined);
  assert.equal(nextHome.cache.saved(a), undefined);
  const current = scoped.cache.guard();
  let release!: () => void;
  const pending = scoped.cache.read(view, () => new Promise<void>(resolve => { release = resolve; }).then(read("late")));
  calendar.cache.clearProviderPages();
  release();
  await pending;
  assert.throws(current, /apps changed/);
  for (const key of [a, b, view]) {
    assert.equal(calendar.cache.saved(key), undefined);
    assert.equal(scoped.cache.saved(key), undefined);
  }
  assert.deepEqual(sql.exec("SELECT * FROM plan_cache").toArray(), []);
});

for (const version of ["A2", "matched", "carried", "moved", "moved A2"]) test(`a narrow deletion keeps the confirmation of the remaining week: ${version}`, async () => {
  const a = (title: string) => event("a", NOW + 3 * DAY + HOUR, title);
  const b = event("b", NOW + HOUR, "B0"), c = event("c", NOW + 3 * DAY + 2 * HOUR, "C0");
  const extra = version === "matched" ? [c] : [];
  const { google, at, week, get, check } = open([b, version.startsWith("moved") ? event("a", NOW + HOUR, "A0") : a("A0"), ...extra]);
  await week();
  at.now += 10 * 60_000;
  google.rows = [b, a(version === "matched" ? "A0" : "A1"), ...extra];
  await get(...WEEK, true);
  at.now += 21 * 60_000;
  google.cut = "events";
  google.rows = version.endsWith("A2") ? [a("A2")] : version === "matched" ? [{ ...c, summary: "C2" }] : [];
  await get(...WEEK, true);
  at.now += 30_000;
  google.cut = "";
  google.rows = [];
  await check();
  at.now += 30_000;
  const current = await week();
  assert.deepEqual(current.events.map(e => e.title), version === "matched" ? ["A0", "C2"] : [version.endsWith("A2") ? "A2" : "A1"]);
  assert.equal(current.age, (version.endsWith("A2") ? 1 : 22) * 60_000);
  assert.equal(current.oldest_at, version.endsWith("A2") ? NOW + 31 * 60_000 : NOW);
  assert.equal(google.reads, 4);
  if (version.startsWith("moved")) {
    google.cut = "events";
    await get(...WEEK, true);
    at.now += 60_000;
    const again = await week();
    assert.deepEqual(again.events, current.events);
    assert.equal(again.age, current.age + 60_000);
    assert.equal(again.oldest_at, NOW);
  }
});

test("a retained calendar list row still bounds freshly read events", async () => {
  const { at, google, week, get } = open([event("a", NOW + HOUR)]);
  await week();
  at.now += 45 * 60_000;
  google.cut = "calendars";
  await get(...WEEK, true);
  google.cut = "";
  const fresh = await get(...MONTH, false);
  assert.equal(fresh.checks?.[0].checked_at, at.now);
  assert.equal(fresh.oldest_at, NOW);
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
