import assert from "node:assert/strict";
import { test } from "node:test";
import { Calendar, Undos } from "../src/calendar.ts";
import type { Check } from "../src/calendar-behind.ts";
import { memorySql } from "./sqlite.ts";

const PACIFIC = "America/Los_Angeles";
const HOUR = 3_600_000, DAY = 24 * HOUR;
const NOW = Date.parse("2026-11-25T08:00:00Z");
const WEEK = [NOW - 3 * DAY, NOW + 4 * DAY] as const, MONTH = [NOW - 24 * DAY, NOW + 11 * DAY] as const;

type Row = { id: string; summary: string; description?: string; location?: string; start: { dateTime: string }; end: { dateTime: string } };
const event = (id: string, at: number, summary = id): Row => ({ id, summary, start: { dateTime: new Date(at).toISOString() }, end: { dateTime: new Date(at + HOUR).toISOString() } });

function open(rows: Row[], extra: object = {}) {
  const google = { rows, extra, reads: 0, lists: 0, cut: "", down: false };
  const at = { now: NOW };
  const sql = memorySql(), calendar = new Calendar(sql, () => at.now);
  const patches: Record<string, unknown>[] = [];
  const run = async (tool: string, args: { timeMin: string; timeMax: string; event_id: string }) => {
    if (tool === "GOOGLECALENDAR_PATCH_EVENT") { patches.push(args); return {}; }
    if (tool === "GOOGLECALENDAR_EVENTS_GET") return { response_data: google.rows.find((e) => e.id === args.event_id) };
    if (tool === "GOOGLECALENDAR_LIST_CALENDARS") return google.lists++, google.cut === "calendars" ? { items: [], nextPageToken: "more" } : { items: [{ id: "me@example.com", summary: "me", primary: true, accessRole: "owner" }] };
    google.reads++;
    if (google.down) throw new Error("Unavailable");
    return { ...google.extra, ...(google.cut === "events" && { nextPageToken: "more" }), items: google.rows.filter((e) => Date.parse(e.start.dateTime) < Date.parse(args.timeMax) && Date.parse(e.end.dateTime) > Date.parse(args.timeMin)) };
  };
  const get = (from: number, to: number, checkToday: Check) => calendar.get(["googlecalendar"], run as never, from, to, PACIFIC, true, undefined, undefined, checkToday);
  const titles = async () => (await get(...WEEK, false)).events.map((e) => e.title);
  const move = async (id: string) => {
    const shown = (await get(...WEEK, false)).events.find((e) => e.id === "googlecalendar:" + id)!;
    return async () => { await calendar.update(["googlecalendar"], run as never, { ...shown, start: shown.start + HOUR, end: shown.end + HOUR }, PACIFIC); return patches.at(-1)!; };
  };
  return { sql, google, at, calendar, move, get, week: () => get(...WEEK, false), month: () => get(...MONTH, false), check: () => get(NOW, NOW + 3 * DAY, true), titles };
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
  assert.deepEqual(original.calendar_evidence?.[id], { list_at: NOW, events_from: NOW, events_at: NOW });

  const moved = NOW + 6 * DAY;
  google.rows = [event("standup", moved)];
  at.now += 60_000;
  const placement = await get(...NEXT, false);
  assert.equal(placement.events[0].start, moved);
  assert.deepEqual(placement.calendar_evidence?.[id], { list_at: NOW, events_from: at.now, events_at: at.now });

  at.now += 60_000;
  await get(NOW + 15 * DAY, NOW + 18 * DAY, true);
  const mixed = await week();
  assert.equal(mixed.events[0].start, NOW + 2 * HOUR);
  assert.equal(mixed.checks?.[0].checked_at, at.now);
  assert.equal(mixed.oldest_at, NOW);
  assert.deepEqual(mixed.calendar_evidence?.[id], { list_at: at.now, events_from: NOW, events_at: NOW });
});

test("a mixed page leaves the oldest event deadline separate from placement and the list", async () => {
  const { at, google, get, sql, calendar } = open([event("retained", NOW + 7 * DAY)]);
  const id = "googlecalendar:me@example.com";
  await get(...NEXT, false);
  at.now += 2 * 60_000;
  google.rows = [event("moved", NOW + 6 * DAY)];
  google.cut = "events";
  const fresh = await get(...NEXT, true);
  assert.deepEqual(fresh.events.map(e => e.title), ["moved"]);
  assert.deepEqual(fresh.calendar_evidence?.[id], { list_at: at.now, events_from: at.now, events_at: at.now });
  const mixed = await get(...NEXT, false);
  assert.deepEqual(mixed.events.map(e => e.title), ["moved", "retained"]);
  assert.deepEqual(mixed.calendar_evidence?.[id], { list_at: at.now, events_from: NOW, events_at: at.now });
  assert.equal(mixed.oldest_at, NOW);

  const kept = () => calendar.cache.entries<{ rows: { title: string }[] }>("cal:googlecalendar:events:me@example.com:")
    .map(([, page]) => page.rows.map(row => row.title));
  at.now = NOW + HOUR - 1;
  assert.equal((await get(...NEXT, false)).oldest_at, NOW);
  assert.deepEqual(kept(), [["retained"], ["moved"]]);
  assert.deepEqual(sql.exec("SELECT key FROM plan_cache WHERE key GLOB 'cal:*:events:*'").toArray(), []);
  at.now++;
  assert.deepEqual(kept(), [["moved"]]);
  at.now += 2 * 60_000 - 1;
  assert.deepEqual(kept(), [["moved"]]);
  at.now++;
  assert.deepEqual(kept(), []);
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

for (const format of ["per row", "same as saved", "oldest_at", "rows_at"]) test(`alternating short checks date only the versions still shown (${format})`, async () => {
  const a = (title: string) => event("a", NOW + HOUR, title);
  const b = (title: string) => event("b", NOW + 2 * HOUR, title);
  const { at, google, calendar, get, week } = open([a("A0"), b("B0")]);
  await week();
  at.now += 10 * 60_000;
  google.rows = [a("A1"), b("B1")];
  await get(...WEEK, true);
  at.now += 20 * 60_000;
  google.cut = "events";
  const title = format === "same as saved" ? "A0" : "A2";
  google.rows = [a(title)];
  assert.deepEqual((await get(...WEEK, true)).events.map(e => e.title), [title]);
  if (format.endsWith("_at")) {
    const [[key, page]] = calendar.cache.entries<{ rows: unknown[]; checked_at: number }>("cal:googlecalendar:events:me@example.com:today:");
    calendar.cache.rewrite(key, { rows: page.rows, checked_at: page.checked_at, incomplete: true, [format]: format === "rows_at" ? NOW + 10 * 60_000 : NOW });
  }

  at.now += 60_000;
  google.rows = [b("B2")];
  assert.deepEqual((await get(...WEEK, true)).events.map(e => e.title), ["B2"]);
  at.now += 60_000;
  const latest = await week();
  assert.deepEqual(latest.events.map(e => e.title), [title, "B2"]);
  assert.equal(latest.checks?.[0].checked_at, NOW + 31 * 60_000);
  assert.equal(latest.oldest_at, NOW);
  assert.equal(latest.age, (format === "oldest_at" ? 32 : format === "rows_at" ? 22 : 2) * 60_000);
  assert.equal(google.reads, 4);

  google.rows = [a("A3")];
  await get(...WEEK, true);
  at.now += 60_000;
  const next = await week();
  assert.deepEqual(next.events.map(e => e.title), ["A3", "B2"]);
  assert.equal(next.oldest_at, NOW);
  assert.equal(next.age, 2 * 60_000);
  at.now = NOW + 36 * 60_000;
  assert.equal((await week()).age, 5 * 60_000);
  at.now++;
  assert.equal((await week()).age, 5 * 60_000 + 1);
  at.now = NOW + HOUR - 1;
  assert.equal((await week()).oldest_at, NOW);
  assert.equal(google.reads, 5);

  at.now++;
  google.cut = "";
  google.rows = [b("B3")];
  const refreshed = await week();
  assert.equal(google.reads, 6);
  assert.deepEqual(refreshed.events.map(e => e.title), ["B3"]);
  assert.equal(refreshed.age, 0);
});

for (const carried of [false, true]) test(`pruning an earlier event keeps the remaining confirmation time (carried: ${carried})`, async () => {
  const a = (title: string) => event("a", NOW + 3 * DAY + HOUR, title), b = event("b", NOW + HOUR);
  const { at, google, week, get, check } = open([b, a("A0")]);
  await week();
  at.now += 10 * 60_000;
  google.rows = [b, a("A1")];
  await get(...WEEK, true);
  at.now = NOW + 31 * 60_000;
  google.cut = "events";
  google.rows = carried ? [] : [a("A2")];
  await get(...WEEK, true);
  at.now += 30_000;
  google.cut = "";
  google.rows = [];
  await check();
  at.now += 30_000;
  const page = await week();
  assert.deepEqual(page.events.map(e => e.title), [carried ? "A1" : "A2"]);
  assert.equal(page.age, (carried ? 22 : 1) * 60_000);
});

for (const cleanup of ["expiry", "restart", "fresh"]) test(`a partial Today check never persists or extends borrowed events (${cleanup})`, async () => {
  const a = (title: string) => event("a", NOW + HOUR, title);
  const { sql, calendar, at, google, week, get } = open([a("Old")]);
  const stored = () => sql.exec("SELECT key, at, value FROM plan_cache WHERE key GLOB 'cal:*:events:*'").toArray();
  const prefix = "cal:googlecalendar:events:";
  const kept = (cache = calendar.cache) => cache.entries<{ rows: { title: string }[]; oldest_at?: number }>(prefix)
    .map(([, page]) => [page.rows[0]?.title, page.oldest_at]);
  await week();
  at.now += 10 * 60_000;
  google.rows = [a("New")];
  await get(...WEEK, true);
  google.cut = "events";
  google.rows = [];
  for (const minute of [30, 59]) {
    at.now = NOW + minute * 60_000;
    await get(...WEEK, true);
  }
  assert.deepEqual(stored(), []);
  assert.deepEqual(kept(), [["Old", undefined], ["New", NOW]]);
  at.now = NOW + HOUR - 1;
  assert.deepEqual((await week()).events.map(({ title }) => title), ["New"]);
  assert.equal(google.reads, 4);
  if (cleanup === "restart") {
    assert.deepEqual(kept(new Calendar(sql, () => at.now).cache), []);
    assert.equal(kept().length, 2);
  } else if (cleanup === "fresh") {
    google.cut = "";
    google.rows = [a("Fresh")];
    await get(...WEEK, true);
  }
  at.now++;
  assert.deepEqual(kept(), cleanup === "fresh" ? [["Fresh", undefined]] : []);
  if (cleanup === "expiry") {
    google.down = true;
    await assert.rejects(week, /Connected app read failed/);
    assert.equal(google.reads, 5);
    google.down = false;
    google.cut = "";
    google.rows = [a("Refetched")];
    assert.deepEqual((await week()).events.map(({ title }) => title), ["Refetched"]);
    assert.equal(google.reads, 6);
  }
  assert.deepEqual(stored(), []);
});

test("a cold Calendar retires only legacy provider pages without carrying their data forward", async () => {
  const { calendar, sql, at, google, week } = open([event("provider", NOW + HOUR, "Synthetic source")]);
  await week();
  await calendar.create([], undefined, { calendar: "remy", title: "Local", start: NOW + HOUR, end: NOW + 2 * HOUR }, PACIFIC);
  calendar.show("remy", false);
  const [from, to] = WEEK, key = "cal:googlecalendar:events:me@example.com:";
  const account = "a".repeat(64);
  const disposable = [
    key + `${from}:${to}`, key + `today:${from}-${to}`, `cal:googlecalendar:${account}:events:primary:${from}:${to}:year`,
    `cal:googlecalendar:~googlecalendar=fixture~:view:${account}:events:primary:${from}:${to}`,
    `cal:outlook:events:work:today:${from}-${to}`, `cal:outlook:~outlook=fixture~:events:work:${from}:${to}:year`,
  ];
  const other = ["cal:future:events:source", "cal:outlook:source:events:unknown", "cal:googlecalendar:source:events:uncertain:100:200", "tasks:outlook:lists", "cal:googlecalendar:calendars:today"];
  for (const name of [...disposable, ...other]) sql.exec("INSERT OR REPLACE INTO plan_cache VALUES (?, ?, ?)", name, NOW, "{\"fixture\":true}");
  const raw = () => sql.exec("SELECT * FROM plan_cache ORDER BY key").toArray();
  const expected = raw().filter(({ key }) => !disposable.includes(String(key)));
  const sourceRows = () => [sql.exec("SELECT * FROM remy_events").toArray(), sql.exec("SELECT * FROM calendar_shown").toArray()];
  const sources = sourceRows();
  const restarted = new Calendar(sql, () => at.now);
  assert.deepEqual(raw(), expected);
  assert.deepEqual(sourceRows(), sources);
  for (const name of disposable) assert.equal(restarted.cache.saved(name), undefined);
  assert.equal(restarted.own(...WEEK)[0].title, "Local");
  assert.equal(google.lists, 1);
});

test("provider pages are separate per Home and account and drop across only the affected scopes", async () => {
  const a = "a".repeat(64), b = "b".repeat(64);
  const run = (title: string) => async (tool: string) => {
    if (tool === "GOOGLECALENDAR_LIST_CALENDARS") return { items: [{ id: "same", summary: "Same", accessRole: "owner" }] };
    assert.equal(tool, "GOOGLECALENDAR_EVENTS_LIST");
    return { items: [event("same", NOW + HOUR, title)] };
  };
  const sql = memorySql(), otherSql = memorySql();
  const home = new Calendar(sql, () => NOW), other = new Calendar(otherSql, () => NOW);
  const local = new Calendar(sql, () => NOW, "googlecalendar=fixture", home.cache);
  const titles = async (calendar: Calendar, key: string, title: string) => {
    const fetch = run(title);
    return (await calendar.get(["googlecalendar"], fetch, ...WEEK, PACIFIC, true, {
      account: { app: "googlecalendar", id: key }, key, run: fetch, writable: true,
    })).events.map(({ title }) => title);
  };
  assert.deepEqual(await titles(home, a, "First"), ["First"]);
  assert.deepEqual(await titles(home, b, "Second"), ["Second"]);
  assert.deepEqual(await titles(local, a, "Scoped"), ["Scoped"]);
  assert.deepEqual(await titles(other, a, "Other Home"), ["Other Home"]);
  assert.deepEqual(await titles(home, a, "Ignored"), ["First"]);
  home.invalidate("googlecalendar", a);
  assert.deepEqual(await titles(local, a, "Scoped Again"), ["Scoped Again"]);
  assert.deepEqual(await titles(home, a, "First Again"), ["First Again"]);
  assert.deepEqual(await titles(home, b, "Ignored"), ["Second"]);
  assert.deepEqual(await titles(other, a, "Ignored"), ["Other Home"]);
  for (const db of [sql, otherSql]) assert.deepEqual(db.exec("SELECT * FROM plan_cache WHERE key GLOB 'cal:*:events:*'").toArray(), []);
});

test("an ambiguous Outlook connection has fresh reads but no reusable event pages", async () => {
  const sql = memorySql(), calendar = new Calendar(sql, () => NOW);
  let reads = 0, title = "First";
  const run = async (tool: string) => {
    if (tool === "OUTLOOK_LIST_CALENDARS") return { value: [{ id: "same", name: "Same" }] };
    assert.equal(tool, "OUTLOOK_GET_CALENDAR_VIEW");
    reads++;
    return { value: [{ id: "same", subject: title, start: { dateTime: new Date(NOW + HOUR).toISOString() }, end: { dateTime: new Date(NOW + 2 * HOUR).toISOString() } }] };
  };
  const titles = async () => (await calendar.get(["outlook"], run, ...WEEK, "UTC", true)).events.map(({ title }) => title);
  calendar.cache.outlookCalendarAccount("first");
  assert.deepEqual(await titles(), ["First"]);
  title = "Second";
  assert.deepEqual(await titles(), ["First"]);
  calendar.cache.outlookCalendarAccount("second");
  assert.deepEqual(await titles(), ["Second"]);
  calendar.cache.outlookCalendarAccount(false);
  title = "Ambiguous";
  assert.deepEqual(await titles(), ["Ambiguous"]);
  assert.deepEqual(await titles(), ["Ambiguous"]);
  assert.equal(reads, 4);
  assert.deepEqual(sql.exec("SELECT key FROM plan_cache ORDER BY key").toArray().map(({ key }) => key), ["cal:outlook:calendars"]);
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
  assert.equal((await read(false)).events[0].title, "New");
  now += 60_000;
  title = "Changed";
  assert.equal((await read(true)).events[0].title, "Changed");
  const changed = await read(false);
  assert.equal(changed.events[0].title, "Changed");
  assert.equal(changed.oldest_at, now);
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
  const { google, get, sql } = open([event("standup", NOW + 2 * HOUR), event("later", NOW + 3 * DAY + 5 * HOUR)]);
  const today = async () => (await get(NOW, NOW + 3 * DAY, "just_read")).events.map((e) => e.title);
  await get(...WEEK, true);
  assert.deepEqual([await today(), google.reads], [["standup"], 1]);
  await get(...NEXT, true);
  assert.deepEqual([await today(), google.reads], [["standup"], 2]);
  assert.deepEqual(sql.exec("SELECT * FROM plan_cache WHERE key GLOB 'cal:*:events:*'").toArray(), []);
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

for (const order of ["Today finishes last", "range finishes last", "only the newer row is borrowed"]) test(
  "overlapping partial Today reads keep the supplying row's deadline (" + order + ")", async () => {
    const { calendar, at } = open([]);
    const a = (title: string) => event("a", NOW + HOUR, title), b = (title: string) => event("b", NOW + 2 * HOUR, title);
    const hold = <T>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((done) => { resolve = done; });
      return { promise, resolve };
    };
    const today = hold<unknown>(), range = hold<unknown>();
    const askedToday = hold<void>(), askedRange = hold<void>();
    let reads = 0;
    const run = async (tool: string) => {
      if (tool === "GOOGLECALENDAR_LIST_CALENDARS") return { items: [{ id: "primary", summary: "me", primary: true, accessRole: "owner" }] };
      if (++reads === 1) { askedToday.resolve(); return today.promise; }
      if (reads === 2) { askedRange.resolve(); return range.promise; }
      if (reads === 3) return { items: [b("B1")], nextPageToken: "more" };
      if (reads === 4 && order === "only the newer row is borrowed") return { items: [a("A2")], nextPageToken: "more" };
      return { items: [a("Fresh A"), b("Fresh B")] };
    };
    const get = (check: Check) => calendar.get(["googlecalendar"], run as never, ...WEEK, PACIFIC, true, undefined, undefined, check);
    const first = get(true);
    await askedToday.promise;
    at.now = NOW + 10_000;
    const saved = get(false);
    await askedRange.promise;
    const finishRange = async () => { range.resolve({ items: [a("A0"), b("B0")] }); await saved; };
    const finishToday = async () => { today.resolve({ items: [a("A1")], nextPageToken: "more" }); await first; };
    if (order !== "range finishes last") await finishRange();
    at.now = NOW + 20_000;
    await finishToday();
    if (order === "range finishes last") { at.now = NOW + 25_000; await finishRange(); }
    at.now = NOW + 30_000;
    await get(true);
    if (order === "only the newer row is borrowed") { at.now = NOW + 40_000; await get(true); }

    const deadline = NOW + HOUR + (order === "Today finishes last" ? 0 : 10_000);
    const titles = order === "only the newer row is borrowed" ? ["A2", "B1"] : [order === "Today finishes last" ? "A1" : "A0", "B1"];
    const count = reads;
    at.now = deadline - 1;
    const warm = await get(false);
    assert.deepEqual(warm.events.map(({ title }) => title), titles);
    assert.equal(reads, count);
    if (order === "only the newer row is borrowed") assert.equal(warm.age, at.now - (NOW + 30_000));
    at.now = deadline;
    const fresh = await get(false);
    assert.deepEqual(fresh.events.map(({ title }) => title), ["Fresh A", "Fresh B"]);
    assert.equal(reads, count + 1);
    assert.equal(fresh.age, 0);
  },
);
