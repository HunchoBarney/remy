import assert from "node:assert/strict";
import { test } from "node:test";
import { appRead, asksFirst, ComposioError } from "../src/apps.ts";
import { Calendar, type GoogleCalendarRoute } from "../src/calendar.ts";
import type { EventChange, EventDetails, Scope } from "../src/event-contract.ts";
import { EventEdits, eventPress } from "../src/event-edit.ts";
import { GoogleEvents } from "./google-events.ts";
import { memorySql } from "./sqlite.ts";

const NOW = Date.parse("2026-12-10T18:00:00Z");
const LA = "America/Los_Angeles";
const time = (at: string, timeZone = LA) => ({ dateTime: at, timeZone });
const guest = (name: string, responseStatus = "needsAction", more = {}) => ({ email: `${name}@example.com`, displayName: name, responseStatus, ...more });
const ME = { email: "me@example.com", responseStatus: "accepted" };

function rig(options: { writable?: boolean; zone?: string } = {}) {
  const google = new GoogleEvents("me@example.com", options.zone);
  const route: GoogleCalendarRoute = {
    account: { app: "googlecalendar", id: "one" }, key: "one", writable: options.writable !== false,
    run: async (tool, args) => { try { return google.run(tool, args); } catch (error) { throw new ComposioError((error as { status: number }).status ?? 500, (error as Error).message); } },
  };
  const edits = new EventEdits(new Calendar(memorySql(), () => NOW));
  const open = (id: string) => edits.details(route, "primary", id, LA);
  const seen = ({ title, start, end, all_day, guests, rule, everyone }: EventDetails) => ({ title, start, end, ...(all_day ? { all_day } : {}), guests: guests.map((one) => one.email!), ...(rule ? { rule } : {}), ...(everyone ? { everyone: everyone.map((one) => one.email!) } : {}) });
  const press = (id: string | undefined, was: EventDetails | undefined, change: EventChange, scope: Scope = "one", tell = true, name = "press-one") =>
    eventPress({ calendar: "primary", ...(id ? { event: id } : {}), press: name, scope, tell, ...(was ? { was: seen(was) } : {}), change }, NOW);
  const save = (...args: Parameters<typeof press>) => edits.save(route, press(...args), LA, () => false);
  const remove = async (id: string, scope: Scope, tell = true) => edits.remove(route, press(id, await open(id), {}, scope, tell), LA, () => false);
  const starts = (summary?: string) => google.list({ singleEvents: true, timeMin: "2026-12-01T00:00:00Z", timeMax: "2027-02-15T00:00:00Z" }).items.filter((one: any) => !summary || one.summary === summary).map((one: any) => one.start.date ?? one.start.dateTime);
  return { google, open, save, remove, starts, edits, route, press };
}
const weekly = (google: GoogleEvents, more = {}) => google.add({ id: "standup", summary: "Standup", start: time("2026-12-07T17:00:00Z"), end: time("2026-12-07T17:30:00Z"), recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=6"], attendees: [ME, guest("ana", "accepted"), guest("bo", "declined")], ...more });

test("the batch write is never taken for a read", () => {
  assert.equal(appRead("GOOGLECALENDAR_BATCH_EVENTS", {}), false);
  assert.equal(asksFirst("GOOGLECALENDAR_BATCH_EVENTS", {}), true);
});

test("adding and removing guests keeps every other guest's answer, and only those on it are told", async () => {
  const { google, open, save } = rig();
  google.add({ id: "lunch", summary: "Lunch", start: time("2026-12-12T20:00:00Z"), end: time("2026-12-12T21:00:00Z"), attendees: [ME, guest("ana", "accepted", { comment: "See you" }), guest("bo", "tentative"), guest("cy")] });
  const { item } = await save("lunch", await open("lunch"), { title: "Long lunch", add: [{ email: "Dee@example.com", name: "Dee" }, { email: "ANA@example.com", name: "Other Ana" }], remove: ["cy@example.com"] });
  assert.equal(item.text, 'Updated "Long lunch"');
  const { guests } = await open("lunch");
  assert.deepEqual(guests.map(({ email, status }) => [email, status]), [["me@example.com", "yes"], ["ana@example.com", "yes"], ["bo@example.com", "maybe"], ["Dee@example.com", "pending"]]);
  assert.equal(google.rows.get("lunch")!.attendees[1].comment, "See you");
  assert.deepEqual(google.emails.map(({ to, kind }) => [to, kind]), [["Dee@example.com", "invite"], ["cy@example.com", "cancel"], ["ana@example.com", "update"], ["bo@example.com", "update"]]);
  assert.equal(google.writes.length, 1);
});

test("nobody is told when he says not to, and an event with no guests gets him on it", async () => {
  const { google, open, save } = rig();
  google.add({ id: "solo", summary: "Walk", start: time("2026-12-12T20:00:00Z"), end: time("2026-12-12T21:00:00Z") });
  await save("solo", await open("solo"), { add: [{ email: "ana@example.com" }] }, "one", false);
  assert.deepEqual((await open("solo")).guests.map(({ email, status, you }) => [email, status, you]), [["me@example.com", "yes", true], ["ana@example.com", "pending", undefined]]);
  assert.deepEqual(google.emails, []);
  await save("solo", await open("solo"), { remove: ["ana@example.com"] }, "one", false);
  assert.deepEqual((await open("solo")).guests, [], "taking off the last guest leaves it his alone");
});

test("a change elsewhere sends nothing; a guest answering in the meantime doesn't stop him and is kept", async () => {
  const { google, open, save } = rig();
  google.add({ id: "lunch", summary: "Lunch", start: time("2026-12-12T20:00:00Z"), end: time("2026-12-12T21:00:00Z"), attendees: [ME, guest("ana"), guest("bo")] });
  const was = await open("lunch"), row = google.rows.get("lunch")!;
  row.attendees[1].responseStatus = "accepted";
  await save("lunch", was, { remove: ["bo@example.com"] });
  assert.deepEqual((await open("lunch")).guests.map(({ status }) => status), ["yes", "yes"]);
  const now = await open("lunch");
  row.attendees.push(guest("eve"));
  await assert.rejects(save("lunch", now, { add: [{ email: "dee@example.com" }] }), /has changed since you opened it, so nothing was saved/);
  row.status = "cancelled";
  await assert.rejects(save("lunch", now, { title: "Tea" }), /has gone/);
  assert.equal(google.writes.length, 1);
});

test("a refused save says so, and one Google never answered is sent once and settled by looking", async () => {
  const { google, open, save } = rig();
  google.add({ id: "lunch", summary: "Lunch", start: time("2026-12-12T20:00:00Z"), end: time("2026-12-12T21:00:00Z"), attendees: [ME, guest("ana")] });
  const was = await open("lunch"), change = { add: [{ email: "dee@example.com" }] };
  google.next.push("refuse");
  await assert.rejects(save("lunch", was, change), /doesn't let you change that event/);
  google.next.push("lost");
  await assert.rejects(save("lunch", was, change), /Couldn't confirm that/);
  assert.equal(google.writes.length, 2, "nothing is sent again by itself");
  google.next.push("land-lost");
  assert.equal((await save("lunch", was, change)).item.verified, true);
  assert.equal(google.emails.filter(({ to }) => to === "dee@example.com").length, 1);
  google.down = true;
  await assert.rejects(save("lunch", was, { title: "Tea" }), /Couldn't check that event in Google Calendar, so nothing was saved/);
  assert.equal(google.writes.length, 3);
});

test("a new event whose answer was lost is never added twice, nor its guests told twice", async () => {
  const { google, save } = rig();
  const change: EventChange = { title: "Party", start: Date.parse("2026-12-20T03:00:00Z"), end: Date.parse("2026-12-20T05:00:00Z"), add: [{ email: "ana@example.com", name: "Ana" }], repeat: { every: "year" } };
  google.next.push("lost");
  await assert.rejects(save(undefined, undefined, change), /Couldn't confirm/);
  google.next.push("land-lost");
  assert.match((await save(undefined, undefined, change)).item.text, /^Added "Party" to your calendar from/);
  await save(undefined, undefined, change);
  assert.equal(google.rows.size, 1);
  assert.deepEqual(google.emails, [{ to: "ana@example.com", about: "Party", kind: "invite" }]);
  assert.deepEqual([...google.rows.values()][0].recurrence, ["RRULE:FREQ=YEARLY"]);
  const row = [...google.rows.values()][0];
  row.attendees[0].responseStatus = "accepted";
  const { repeat: _, ...once } = change;
  for (const other of [{ ...change, title: "Dentist" }, once, { ...change, add: [] }, { ...change, place: "Home" }]) {
    await assert.rejects(save(undefined, undefined, other), /Your last try did add "Party" on Sat Dec 19 7 pm, so nothing more was added/, "it may be another event altogether");
  }
  assert.deepEqual([google.rows.size, row.summary, row.attendees[0].responseStatus, google.emails.length, google.writes.length], [1, "Party", "accepted", 1, 2]);
});

test("a new weekly event starts on the first of its days, and ends on the last day he picked", async () => {
  const { google, save, starts } = rig();
  await save(undefined, undefined, { title: "Gym", start: Date.parse("2026-12-10T19:00:00Z"), end: Date.parse("2026-12-10T20:00:00Z"), repeat: { every: "week", days: ["MO", "WE"], until: "2026-12-23" } });
  assert.deepEqual(starts("Gym"), ["2026-12-14T19:00:00Z", "2026-12-16T19:00:00Z", "2026-12-21T19:00:00Z", "2026-12-23T19:00:00Z"]);
  assert.deepEqual([...google.rows.values()][0].recurrence, ["RRULE:FREQ=WEEKLY;BYDAY=MO,WE;UNTIL=20261224T075959Z"]);
});

test("one date changes by itself; all of them keep their own days, clock and answers", async () => {
  const { google, open, save, starts } = rig();
  weekly(google, { recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO,TH;COUNT=6"] });
  const monday = "standup_20261214T170000Z";
  await save(monday, await open(monday), { title: "Planning" });
  assert.deepEqual(starts("Planning"), ["2026-12-14T17:00:00Z"]);
  const thursday = "standup_20261217T170000Z", was = await open(thursday);
  assert.deepEqual([was.says, was.scopes, was.odd], ["every week on Mon and Thu, 6 times", { change: ["one", "following", "all"], delete: ["one", "following", "all"] }, undefined]);
  assert.deepEqual((await open("standup_20261210T170000Z")).scopes!.change, ["one", "all"], "splitting before a date changed by itself would undo it");
  await save(thursday, was, { start: was.start + 26 * 3_600_000, end: was.end + 26 * 3_600_000 }, "all");
  assert.deepEqual(starts(), ["2026-12-07T19:00:00Z", "2026-12-11T19:00:00Z", "2026-12-14T19:00:00Z", "2026-12-18T19:00:00Z", "2026-12-21T19:00:00Z", "2026-12-25T19:00:00Z"]);
  assert.deepEqual(google.rows.get("standup")!.attendees.map((one: any) => one.responseStatus), ["accepted", "accepted", "declined"]);
});

test("a series moved from a date after the clocks change keeps the time he picked on both sides", async () => {
  const { google, open, save } = rig();
  google.add({ id: "class", summary: "Class", start: time("2026-10-05T16:00:00Z"), end: time("2026-10-05T17:00:00Z"), recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO"] });
  const id = "class_20261214T170000Z", was = await open(id);
  await save(id, was, { start: was.start + 3_600_000, end: was.end + 3_600_000 }, "all");
  assert.equal(google.rows.get("class")!.start.dateTime, "2026-10-05T17:00:00.000Z", "10 AM in October");
  assert.equal(google.get("class_20261214T180000Z").start.dateTime, "2026-12-14T18:00:00Z", "10 AM in December");
});

test("guests added to every date reach the ones with a guest list of their own", async () => {
  const { google, open, save } = rig();
  weekly(google);
  const own = "standup_20261221T170000Z", id = "standup_20261214T170000Z";
  await save(own, await open(own), { add: [{ email: "zed@example.com" }] });
  await save(id, await open(id), { add: [{ email: "dee@example.com" }], remove: ["bo@example.com"] }, "all");
  assert.deepEqual((await open(own)).guests.map(({ email }) => email), ["me@example.com", "ana@example.com", "zed@example.com", "dee@example.com"]);
  assert.deepEqual((await open(id)).guests.map(({ email, status }) => [email, status]), [["me@example.com", "yes"], ["ana@example.com", "yes"], ["dee@example.com", "pending"]]);
});

test("this and following makes a series from here and ends the old one before it, with the same number left", async () => {
  const { google, open, save, starts } = rig();
  weekly(google);
  const id = "standup_20261221T170000Z", was = await open(id);
  await save(id, was, { title: "Sync", start: was.start + 25 * 3_600_000, end: was.end + 25 * 3_600_000 }, "following");
  assert.deepEqual(starts("Standup"), ["2026-12-07T17:00:00Z", "2026-12-14T17:00:00Z"]);
  assert.deepEqual(starts("Sync"), ["2026-12-22T18:00:00Z", "2026-12-29T18:00:00Z", "2027-01-05T18:00:00Z", "2027-01-12T18:00:00Z"]);
  const made = [...google.rows.values()].find((one) => one.summary === "Sync")!;
  assert.deepEqual(made.attendees.map((one: any) => one.responseStatus), ["accepted", "accepted", "declined"]);
});

test("this and following that stops halfway loses nothing, says so, and finishes on the next Save", async () => {
  const { google, open, save, starts } = rig();
  weekly(google);
  const id = "standup_20261221T170000Z", was = await open(id);
  google.next.push("ok", "refuse");
  const half = await save(id, was, { title: "Sync" }, "following");
  assert.equal(half.half, true);
  assert.match(half.item.text, /old ones may still be there too\. Save again to finish/);
  assert.equal(starts("Standup").length, 6);
  assert.equal(starts("Sync").length, 4);
  const done = await save(id, was, { title: "Sync" }, "following");
  assert.equal(done.half, undefined);
  assert.equal(starts("Standup").length, 2);
  assert.equal(starts("Sync").length, 4, "no second copy");
  assert.equal(google.writes.filter(({ method }) => method === "POST").length, 1);
});

test("this and following from the last date left, whose answer was lost, is settled by looking on the next Save", async () => {
  const { google, open, save, starts } = rig();
  weekly(google);
  const id = "standup_20261221T170000Z", was = await open(id);
  google.next.push("ok", "land-lost");
  await save(id, was, { title: "Sync" }, "following").catch(() => undefined);
  const done = await save(id, was, { title: "Sync" }, "following");
  assert.equal(done.half, undefined);
  assert.deepEqual([starts("Standup").length, starts("Sync").length], [2, 4]);
  assert.equal(google.writes.length, 2);
  await assert.rejects(save(id, was, { title: "Other" }, "following", true, "press-two"), /has gone/);
});

test("a repeat that ends before the event is refused before anything is sent", async () => {
  const { google, open, save } = rig();
  google.add({ id: "lunch", summary: "Lunch", start: time("2026-12-12T20:00:00Z"), end: time("2026-12-12T21:00:00Z") });
  await assert.rejects(save("lunch", await open("lunch"), { repeat: { every: "day", until: "2026-12-11" } }), /ends before the event does/);
  assert.equal(google.writes.length, 0);
});

test("a new series that never landed leaves the old one alone", async () => {
  const { google, open, save, starts } = rig();
  weekly(google);
  const id = "standup_20261221T170000Z";
  google.next.push("lost");
  await assert.rejects(save(id, await open(id), { title: "Sync" }, "following"), /Couldn't confirm/);
  assert.equal(starts("Standup").length, 6);
  assert.equal(google.writes.length, 1);
});

test("turning repeats off partway keeps the one he opened and the ones before it", async () => {
  const { google, open, save, starts } = rig();
  weekly(google);
  const id = "standup_20261221T170000Z";
  await save(id, await open(id), { repeat: null }, "all");
  assert.deepEqual(starts(), ["2026-12-07T17:00:00Z", "2026-12-14T17:00:00Z", "2026-12-21T17:00:00Z"]);
});

test("a repeat that would miss the first event is refused for all of them", async () => {
  const { google, open, save, starts } = rig();
  weekly(google);
  const id = "standup_20261221T170000Z", was = await open(id);
  await assert.rejects(save(id, was, { repeat: { every: "month" } }, "all"), /doesn't fit the first of these events/);
  await save(id, was, { repeat: { every: "month" } }, "following");
  assert.deepEqual(starts(), ["2026-12-07T17:00:00Z", "2026-12-14T17:00:00Z", "2026-12-21T17:00:00Z", "2027-01-21T17:00:00Z"]);
});

test("a repeat Remy can't write is shown, never rewritten, and offers this one or all", async () => {
  const { google, open, save } = rig();
  const rule = ["RRULE:FREQ=MONTHLY;BYMONTHDAY=1,15"];
  weekly(google, { start: time("2026-12-01T17:00:00Z"), end: time("2026-12-01T17:30:00Z"), recurrence: rule });
  const id = "standup_20261215T170000Z", was = await open(id);
  assert.deepEqual([was.rule, was.repeat, was.scopes], [rule, undefined, { change: ["one", "all"], delete: ["one", "all"] }]);
  await assert.rejects(save(id, was, { repeat: { every: "week" } }, "all"), /can't change how that event repeats/);
  await assert.rejects(save(id, was, { start: was.start + 86_400_000, end: was.end + 86_400_000 }, "all"), /can't move every date/);
  await save(id, was, { title: "Payday", start: was.start + 3_600_000, end: was.end + 3_600_000 }, "all");
  assert.deepEqual([google.rows.get("standup")!.recurrence, google.rows.get("standup")!.start.dateTime], [rule, "2026-12-01T18:00:00.000Z"]);
});

test("someone else's event follows what its organizer allows", async () => {
  const { google, open, save } = rig();
  const theirs = { start: time("2026-12-12T20:00:00Z"), end: time("2026-12-12T21:00:00Z"), organizer: { email: "ana@example.com" }, attendees: [guest("ana", "accepted"), guest("bo"), ME] };
  google.add({ id: "open", summary: "Theirs", ...theirs });
  google.add({ id: "shut", summary: "Shut", ...theirs, guestsCanInviteOthers: false });
  google.add({ id: "shared", summary: "Shared", ...theirs, guestsCanModify: true });
  assert.deepEqual([(await open("open")).can, (await open("shut")).can, (await open("shared")).can], ["invite", "nothing", "change"]);
  await save("open", await open("open"), { add: [{ email: "dee@example.com" }] });
  await assert.rejects(save("open", await open("open"), { remove: ["bo@example.com"] }), /Only its organizer/);
  await assert.rejects(save("shut", await open("shut"), { add: [{ email: "dee@example.com" }] }), /can't change that event/);
  const view = rig({ writable: false });
  view.google.add({ id: "mine", summary: "Mine", start: time("2026-12-12T20:00:00Z"), end: time("2026-12-12T21:00:00Z") });
  assert.equal((await view.open("mine")).can, "nothing");
});

test("a whole-day series changes and ends on whole days", async () => {
  const { google, open, save, remove, starts } = rig();
  google.add({ id: "bins", summary: "Bins", start: { date: "2026-12-11" }, end: { date: "2026-12-12" }, recurrence: ["RRULE:FREQ=WEEKLY;COUNT=5"] });
  const id = "bins_20261225", was = await open(id);
  assert.equal(was.says, "every week on Fri, 5 times");
  await save(id, was, { start: was.start + 86_400_000, end: was.end + 86_400_000, all_day: true }, "following");
  assert.deepEqual(starts(), ["2026-12-11", "2026-12-18", "2026-12-26", "2027-01-02", "2027-01-09"]);
  await remove("bins_20261218", "following");
  assert.deepEqual(google.rows.get("bins")!.recurrence, ["RRULE:FREQ=WEEKLY;BYDAY=FR;UNTIL=20261211"]);
});

test("deleting takes one, the rest or all, tells guests only when he says, and a lost answer is settled by looking", async () => {
  const { google, remove, starts } = rig();
  weekly(google);
  await remove("standup_20261214T170000Z", "one", false);
  assert.deepEqual(google.emails, []);
  google.next.push("land-lost");
  await remove("standup_20261228T170000Z", "following");
  assert.deepEqual(starts(), ["2026-12-07T17:00:00Z", "2026-12-21T17:00:00Z"]);
  google.next.push("lost");
  await assert.rejects(remove("standup_20261221T170000Z", "all"), /Check the event before you delete it again/);
  assert.equal(starts().length, 2);
  await remove("standup_20261221T170000Z", "all");
  assert.deepEqual(starts(), []);
  assert.deepEqual(google.emails.filter(({ kind }) => kind === "cancel").map(({ to }) => to), ["ana@example.com", "bo@example.com"]);
});

const names = (guests: { email?: string }[] = []) => guests.map(({ email }) => email!.split("@")[0]);
const HOUR = 3_600_000, DAY = 24 * HOUR;

test("opening one date names everyone on any other, and a guest added to one of them since stops a change to them all", async () => {
  const { google, open, save } = rig();
  weekly(google);
  const own = "standup_20261221T170000Z", id = "standup_20261214T170000Z";
  await save(own, await open(own), { add: [{ email: "zed@example.com" }], remove: ["ana@example.com", "bo@example.com"] }, "one", false);
  const was = await open(own);
  assert.deepEqual([names(was.guests), names(was.everyone)], [["me", "zed"], ["ana", "bo", "zed"]]);
  assert.deepEqual(names((await open(id)).everyone), ["ana", "bo", "zed"]);
  google.rows.get("standup")!.attendees.push(guest("cy"));
  const writes = google.writes.length;
  for (const scope of ["all", "following"] as const) await assert.rejects(save(own, was, { title: "Sync" }, scope), /has changed since you opened it/);
  assert.equal(google.writes.length, writes);
  await save(own, was, { title: "Sync" }, "one", false);
  const now = await open(id);
  google.emails.length = 0;
  await save(id, now, { add: [{ email: "dee@example.com" }] }, "all");
  assert.deepEqual([...new Set(google.emails.map(({ to }) => to.split("@")[0]))].sort(), [...names(now.everyone), "dee"].sort(), "everyone emailed was named");
});

test("only one date can change when Google doesn't show them all", async () => {
  const { google, open, save, remove } = rig(), run = google.run.bind(google);
  weekly(google);
  google.run = (tool, args) => tool.endsWith("EVENTS_LIST") ? { ...run(tool, args), nextPageToken: "more" } : run(tool, args);
  const id = "standup_20261221T170000Z", was = await open(id);
  assert.deepEqual([was.scopes, was.everyone && names(was.everyone)], [{ change: ["one"], delete: ["one"] }, ["ana", "bo"]]);
  await assert.rejects(save(id, was, { title: "Sync" }, "all"), /didn't show every date/);
  await assert.rejects(remove(id, "all"), /didn't show every date/);
  assert.equal(google.writes.length, 0);
});

test("a split tried again with something changed keeps the answers guests gave since", async () => {
  const { google, open, save, starts } = rig();
  weekly(google);
  const id = "standup_20261221T170000Z", was = await open(id), run = google.run.bind(google);
  let gets = 0;
  google.run = (tool, args) => { if (tool.endsWith("EVENTS_GET") && ++gets === 3) throw Object.assign(new Error("Backend Error"), { status: 503 }); return run(tool, args); };
  await assert.rejects(save(id, was, { title: "Sync", place: "Room 4" }, "following"), /Couldn't confirm/);
  const made = [...google.rows.values()].find((one) => one.summary === "Sync")!;
  made.attendees[2].responseStatus = "accepted";
  await save(id, was, { title: "Sync up" }, "following");
  assert.deepEqual([made.summary, made.location, made.attendees.map((one: any) => one.responseStatus)], ["Sync up", "", ["accepted", "accepted", "accepted"]]);
  assert.deepEqual([starts("Standup").length, starts("Sync up").length], [2, 4]);
});

test("a series that ends on a day keeps all its dates when they move", async () => {
  const until = { recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20261222T075959Z"] }, id = "standup_20261214T170000Z";
  for (const [scope, kept] of [["all", ["2026-12-08T17:00:00Z"]], ["following", ["2026-12-07T17:00:00Z"]]] as const) {
    const { google, open, save, starts } = rig();
    weekly(google, until);
    const was = await open(id);
    await save(id, was, { start: was.start + DAY, end: was.end + DAY }, scope);
    assert.deepEqual(starts(), [...kept, "2026-12-15T17:00:00Z", "2026-12-22T17:00:00Z"], scope);
  }
});

test("dates changed or deleted on their own are counted, before and after the one he opened", async () => {
  const { google, open, save, remove } = rig();
  weekly(google);
  const id = "standup_20261221T170000Z";
  await remove("standup_20261214T170000Z", "one", false);
  assert.deepEqual([(await open(id)).apart, (await open(id)).odd], [1, undefined]);
  const later = "standup_20261228T170000Z";
  await save(later, await open(later), { title: "Planning" }, "one", false);
  assert.deepEqual([(await open(id)).apart, (await open(id)).odd], [2, 1]);
});

test("a date moved on its own never drags the others to its day", async () => {
  const { google, open, save, starts } = rig();
  weekly(google);
  const id = "standup_20261214T170000Z", first = await open(id);
  await save(id, first, { start: first.start + DAY, end: first.end + DAY }, "one", false);
  const was = await open(id);
  assert.deepEqual([was.day, was.says], ["2026-12-14", "every week on Mon, 6 times"]);
  await assert.rejects(save(id, was, { start: was.start + DAY, end: was.end + DAY }, "all"), /moved on its own, so it can't move the others/);
  await save(id, was, { repeat: { every: "week", count: 3 } }, "all");
  assert.deepEqual(starts(), ["2026-12-07T17:00:00Z", "2026-12-14T17:00:00Z", "2026-12-21T17:00:00Z"]);
  const again = "standup_20261214T170000Z", monday = await open(again);
  await save(again, monday, { start: monday.start + DAY, end: monday.end + DAY }, "one", false);
  const moved = await open(again);
  await save(again, moved, { start: moved.start + HOUR, end: moved.end + HOUR }, "all");
  assert.deepEqual(starts(), ["2026-12-07T18:00:00Z", "2026-12-14T18:00:00Z", "2026-12-21T18:00:00Z"]);
});

test("a move that would lose dates of a series, or change nothing, is refused", async () => {
  const { google, open, save, starts } = rig();
  weekly(google, { recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO,TH;COUNT=6"] });
  const id = "standup_20261210T170000Z", was = await open(id), before = starts();
  for (const by of [7, 4]) await assert.rejects(save(id, was, { start: was.start + by * DAY, end: was.end + by * DAY }, "all"), /can't move every date of that event to that day/);
  await assert.rejects(save(id, was, { start: was.start + 4 * DAY, end: was.end + 4 * DAY }, "following"), /can't move those dates to that day/);
  assert.deepEqual([starts(), google.writes.length], [before, 0]);
});

test("a repeat falls on the day he sees, whatever zone the event is kept in", async () => {
  const { google, open, save, starts } = rig();
  // Friday, December 18, 5 PM for him
  google.add({ id: "call", summary: "Call", start: time("2026-12-19T01:00:00Z", "UTC"), end: time("2026-12-19T02:00:00Z", "UTC") });
  await save("call", await open("call"), { repeat: { every: "week", days: ["MO", "TU", "WE", "TH", "FR"], count: 3 } });
  assert.deepEqual(starts("Call"), ["2026-12-19T01:00:00Z", "2026-12-22T01:00:00Z", "2026-12-23T01:00:00Z"]);
  // Kept as Tuesdays in UTC, which are his Mondays: shown without a day, and never rewritten a day off
  google.add({ id: "sync", summary: "Sync", start: time("2026-12-08T01:00:00Z", "UTC"), end: time("2026-12-08T02:00:00Z", "UTC"), recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=TU"] });
  const id = "sync_20261215T010000Z", was = await open(id);
  assert.deepEqual([was.repeat, was.says, was.scopes!.change], [undefined, "every week, on dates set in Google Calendar", ["one", "all"]]);
  await save(id, was, { start: was.start + HOUR, end: was.end + HOUR }, "all");
  assert.deepEqual(starts("Sync").slice(0, 2), ["2026-12-08T02:00:00Z", "2026-12-15T02:00:00Z"]);
});

test("a monthly repeat has to be on the week its first date is in", async () => {
  const { google, open, save } = rig();
  const third = { start: Date.parse("2026-12-16T18:00:00Z"), end: Date.parse("2026-12-16T19:00:00Z") };
  await assert.rejects(save(undefined, undefined, { title: "Board", ...third, repeat: { every: "month", nth: 1 } }), /doesn't fall on the event's own day/);
  google.add({ id: "board", summary: "Board", start: time("2026-12-16T18:00:00Z"), end: time("2026-12-16T19:00:00Z") });
  await assert.rejects(save("board", await open("board"), { repeat: { every: "month", nth: 1 } }), /doesn't fall on the event's own day/);
  assert.equal(google.writes.length, 0);
});

test("a series someone else organizes is never split, and what deleting does follows who organizes it", async () => {
  const { google, open, save } = rig();
  weekly(google, { organizer: { email: "ana@example.com" }, guestsCanModify: true });
  const id = "standup_20261221T170000Z", was = await open(id);
  assert.deepEqual([was.can, was.theirs, was.scopes], ["change", true, { change: ["one", "all"], delete: ["one", "all"] }]);
  await assert.rejects(save(id, was, { title: "Sync" }, "following"), /can't change this and the following/);
  google.add({ id: "town", summary: "Town hall", start: time("2026-12-12T20:00:00Z"), end: time("2026-12-12T21:00:00Z"), attendees: [ME, guest("ana")], attendeesOmitted: true });
  const town = await open("town");
  assert.deepEqual([town.can, town.theirs, town.unlisted], ["nothing", undefined, true]);
});

test("long notes come whole, so adding to them loses nothing", async () => {
  const { google, open, save } = rig(), notes = "a".repeat(8000) + "END";
  google.add({ id: "n", summary: "N", description: notes, start: time("2026-12-12T20:00:00Z"), end: time("2026-12-12T21:00:00Z") });
  await save("n", await open("n"), { notes: `${(await open("n")).notes} x` });
  assert.equal(google.rows.get("n")!.description, `${notes} x`);
});

test("deleting what is already gone counts as deleted only when all he asked for is gone", async () => {
  const { google, open, edits, route, press, starts } = rig();
  weekly(google);
  const id = "standup_20261221T170000Z", was = await open(id);
  const gone = (scope: Scope) => edits.remove(route, press(id, was, {}, scope), LA, () => false);
  google.change({ method: "DELETE", event_id: id });
  assert.match((await gone("one")).item.text, /^Deleted "Standup" on/);
  for (const scope of ["all", "following"] as const) await assert.rejects(gone(scope), /has gone/);
  assert.equal(starts().length, 5);
  google.change({ method: "DELETE", event_id: "standup" });
  assert.match((await gone("all")).item.text, /^Deleted every "Standup"/);
});

test("what a window sends is checked before Google hears of it", async () => {
  const { google, open, press } = rig();
  weekly(google);
  const was = await open("standup_20261214T170000Z");
  assert.throws(() => press("x", was, { add: [{ email: "not an address" }] }), /isn't an email address/);
  assert.throws(() => press("x", was, { add: [{ email: "" }] }), /needs an email address/);
  assert.throws(() => press("x", was, { start: 5, end: 1 }), /an end after it/);
  assert.throws(() => press("x", was, { repeat: { every: "week", count: 2, until: "2027-01-01" } }), /can't make an event repeat that way/);
  assert.throws(() => eventPress({ calendar: "primary", event: "x", press: "press-one", scope: "one", tell: true, change: {} }, NOW), /Refresh the calendar/);
  assert.throws(() => eventPress({ calendar: "primary", press: "press-one", scope: "one", change: {} }, NOW), /tell the guests/);
});

test("other days picked for every date keep the first of them", async () => {
  const { google, open, save, starts } = rig();
  weekly(google, { recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO,TH;COUNT=6"] });
  const id = "standup_20261217T170000Z", was = await open(id);
  // The window shows the Thursday he opened going to the next Monday
  await save(id, was, { start: was.start + 4 * DAY, end: was.end + 4 * DAY, repeat: { every: "week", days: ["MO"], count: 3 } }, "all");
  assert.deepEqual(starts(), ["2026-12-07T17:00:00Z", "2026-12-14T17:00:00Z", "2026-12-21T17:00:00Z"]);
});

test("a series on another zone's days is never made whole days a day off", async () => {
  const { google, open, save, starts } = rig();
  google.add({ id: "sync", summary: "Sync", start: time("2026-12-08T01:00:00Z", "UTC"), end: time("2026-12-08T02:00:00Z", "UTC"), recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=3"] });
  const id = "sync_20261215T010000Z", was = await open(id), monday = Date.parse("2026-12-14T08:00:00Z"), before = starts();
  await assert.rejects(save(id, was, { start: monday, end: monday + DAY, all_day: true }, "all"), /another time zone's clock/);
  assert.deepEqual([starts(), google.writes.length], [before, 0]);
});

test("moving one day of a repeat on several never drops or shifts the others", async () => {
  for (const [days, id, by, scope] of [["MO,WE,FR", "standup_20261216T170000Z", 3, "following"], ["MO,TH;INTERVAL=2", "standup_20261221T170000Z", -1, "following"], ["MO,TH;INTERVAL=2", "standup_20261207T170000Z", -1, "all"]] as const) {
    const { google, open, save, starts } = rig();
    weekly(google, { recurrence: [`RRULE:FREQ=WEEKLY;BYDAY=${days};COUNT=8`] });
    const was = await open(id), before = starts();
    await assert.rejects(save(id, was, { start: was.start + by * DAY, end: was.end + by * DAY }, scope), /Remy can't move/);
    assert.deepEqual([starts(), google.writes.length], [before, 0], days);
  }
});

test("a split tried again as whole days sends only a date", async () => {
  const { google, open, save } = rig();
  weekly(google);
  const id = "standup_20261221T170000Z", was = await open(id), start = Date.parse("2026-12-21T08:00:00Z");
  const run = google.run.bind(google);
  let reads = 0;
  google.run = (tool, args) => { if (tool.endsWith("EVENTS_GET") && ++reads === 3) throw Object.assign(new Error("Backend"), { status: 503 }); return run(tool, args); };
  await assert.rejects(save(id, was, { title: "Sync" }, "following"), /Couldn't confirm/);
  await save(id, was, { title: "Sync", start, end: start + DAY, all_day: true }, "following");
  assert.deepEqual([...google.rows.values()].filter(({ summary }) => summary === "Sync").map((one) => one.start), [{ date: "2026-12-21" }]);
});

test("the last weekday of the month moved for every date stays the last, or is refused", async () => {
  const { google, open, save } = rig();
  google.add({ id: "review", summary: "Review", start: time("2027-01-26T18:00:00Z"), end: time("2027-01-26T19:00:00Z"), recurrence: ["RRULE:FREQ=MONTHLY;BYDAY=-1TU"] });
  const id = "review_20270427T170000Z", was = await open(id);
  await assert.rejects(save(id, was, { start: was.start - 3 * DAY, end: was.end - 3 * DAY }, "all"), /can't move every date of that event to that day/);
  assert.equal(google.writes.length, 0);
});

test("a series on another zone's clock is measured on his too", async () => {
  const { google, open, save } = rig();
  // Tuesdays in UTC: his Mondays in winter, his Tuesdays in summer
  google.add({ id: "sync", summary: "Sync", start: time("2027-02-23T07:30:00Z", "UTC"), end: time("2027-02-23T08:00:00Z", "UTC"), recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=TU"] });
  const id = "sync_20270420T073000Z", was = await open(id), day = Date.parse("2027-04-20T07:00:00Z");
  await assert.rejects(save(id, was, { start: day, end: day + DAY, all_day: true }, "all"), /another time zone's clock/);
  assert.equal(google.writes.length, 0);
  // Moved to 1 am Monday in New York, which is Sunday evening for him
  const NY = "America/New_York";
  weekly(google, { start: time("2026-12-07T17:00:00Z", NY), end: time("2026-12-07T17:30:00Z", NY) });
  const own = "standup_20261214T170000Z", first = await open(own), at = Date.parse("2026-12-14T06:00:00Z");
  await save(own, first, { start: at, end: at + HOUR }, "one", false);
  assert.equal((await open(own)).day, "2026-12-14");
});
