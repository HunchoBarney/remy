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
  const seen = ({ title, start, end, all_day, guests, rule }: EventDetails) => ({ title, start, end, ...(all_day ? { all_day } : {}), guests: guests.map((one) => one.email!), ...(rule ? { rule } : {}) });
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
  await save(undefined, undefined, { ...change, title: "Big party" });
  assert.deepEqual([...google.rows.values()].map(({ summary }) => summary), ["Big party"], "a later press with something changed changes the same event");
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
