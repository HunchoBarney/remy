import assert from "node:assert/strict";
import { test } from "node:test";
import { GoogleEvents } from "./google-events.ts";
import { type Ask, type Item, scriptedLab as lab, last, say, use } from "./agent-lab.ts";

const DAY = 86_400_000;
/** The first Wednesday at least a week away, so nothing here is in the past. */
const wednesday = () => { const at = new Date(Date.now() + 7 * DAY); at.setUTCHours(17, 0, 0, 0); while (at.getUTCDay() !== 3) at.setTime(at.getTime() + DAY); return at.getTime(); };
const iso = (at: number) => new Date(at).toISOString();
const day = (at: number) => iso(at).slice(0, 10);
const time = (at: number) => ({ dateTime: iso(at), timeZone: "UTC" });
const guest = (name: string, responseStatus = "accepted") => ({ email: `${name}@example.com`, displayName: name, responseStatus });
const ME = { email: "me@example.com", responseStatus: "accepted" };

const list = (at: number) => () => use("agenda", { action: "list", from: day(at), to: day(at) });

/** A home whose Google Calendar is the made-up one, and a model that makes each of `calls` in turn, then speaks. */
function rig(t: Parameters<typeof lab>[0], calls: ((ask: Ask, ids: string[]) => Item)[]) {
  const google = new GoogleEvents("me@example.com", "UTC");
  let n = 0;
  let ids: string[] = [];
  const it = lab(t, (ask) => {
    const text = last(ask.input);
    const found = [...text.matchAll(/"id":"(googlecalendar:[^"]+)"/g)].map(([, id]) => id);
    if (found.length) ids = found;
    if (/He said|has been asked/.test(text) || !calls[n]) return say("OK.");
    return calls[n++](ask, ids);
  });
  it.onApp(async (tool) => {
    if (tool === "GOOGLECALENDAR_LIST_CALENDARS") return Response.json({ result_type: "completed", data: { items: [{ id: "me@example.com", summary: "Personal", primary: true, accessRole: "owner" }] } });
    try { return Response.json({ result_type: "completed", data: google.run(tool, it.ran.at(-1)!.args) }); }
    catch (error) { return Response.json({ error: { message: (error as Error).message } }, { status: (error as { status?: number }).status ?? 500 }); }
  });
  const writes = () => it.ran.filter(({ tool }) => tool === "GOOGLECALENDAR_BATCH_EVENTS").map(({ args }) => args.operations[0]);
  const ask = async (text: string) => { await it.open(); return (await it.change({ op: "thread.create", text })).made; };
  return { it, google, writes, ask };
}

test("Remy invites someone to one date of a repeating event only after his yes, which names who is emailed", async (t) => {
  const at = wednesday();
  const { it, google, writes, ask } = rig(t, [list(at), (_, [id]) => use("agenda", { action: "open", id }), (_, [id]) => use("agenda", { action: "change", id, add_guests: [{ email: "jo@example.com", name: "Jo" }] }),
    () => use("agenda", { action: "change", id: ids(), dates: "one", add_guests: [{ email: "jo@example.com", name: "Jo" }] })]);
  const ids = () => /"id":"(googlecalendar:[^"]+)"/.exec(it.asks[1].all)![1];
  google.add({ id: "standup", summary: "Standup", start: time(at), end: time(at + 30 * 60_000), recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=WE"], attendees: [ME, guest("ana")] });
  const thread = await ask("Invite Jo to standup next Wednesday");
  const [request] = await it.asked();
  assert.match(it.asks[2].all, /"email":"ana@example\.com","status":"yes"[\s\S]*every week on Wed/);
  assert.match(it.asks[3].all, /Not done: That event repeats\. Say which dates/);
  assert.deepEqual([request.title, request.yes], ['Invite Jo to "Standup"', "Invite"]);
  assert.deepEqual(request.details.map(({ label }) => label), ["Event", "Dates", "Adds", "Email"]);
  assert.match(request.details[0].value, /^Standup, Wed \w+ \d+ 9 am to 9:30 am$/);
  assert.deepEqual(request.details.slice(1).map(({ value }) => value), ["Only this date", "Jo (jo@example.com)", "Google Calendar emails ana (ana@example.com), Jo (jo@example.com)"]);
  assert.deepEqual([writes(), google.emails], [[], []], "nothing goes before his yes");
  await it.change({ op: "request.answer", request: request.id, yes: true });
  await it.ended(thread);
  assert.equal(writes().length, 1);
  assert.match(writes()[0].event_id, /^standup_/);
  assert.equal(writes()[0].query_params.sendUpdates, "all");
  assert.match(it.asks.at(-1)!.all, /it's done[\s\S]*Updated \\?"Standup/);
});

test("a no, or a change made since the card, sends nothing", async (t) => {
  const at = wednesday();
  const { it, google, writes, ask } = rig(t, [list(at), (_, [id]) => use("agenda", { action: "change", id, remove_guests: ["bo@example.com"] })]);
  google.add({ id: "lunch", summary: "Lunch", start: time(at), end: time(at + 3_600_000), attendees: [ME, guest("ana"), guest("bo")] });
  const thread = await ask("Take Bo off lunch");
  const [request] = await it.asked();
  assert.equal(request.title, 'Take bo off "Lunch"');
  google.rows.get("lunch")!.summary = "Team lunch";
  await it.change({ op: "request.answer", request: request.id, yes: true });
  await it.ended(thread);
  assert.deepEqual([writes(), google.emails], [[], []]);
  assert.match(it.asks.at(-1)!.all, /it failed and nothing changed[\s\S]*has changed since/);
});

test("his own event repeats at once when he asks; a delete always waits for his yes", async (t) => {
  const at = wednesday();
  const { it, google, writes, ask } = rig(t, [list(at), (_, [id]) => use("agenda", { action: "change", id, repeat: { every: "week", days: ["TU"] } }), () => use("agenda", { action: "change", id: gym(), repeat: { every: "week", count: 6 } }),
    () => use("agenda", { action: "delete", id: gym(), dates: "all" })]);
  const gym = () => /"id":"(googlecalendar:[^"]+)"/.exec(it.asks[1].all)![1];
  google.add({ id: "gym", summary: "Gym", start: time(at), end: time(at + 3_600_000) });
  await ask("Make gym weekly for six weeks, then delete it");
  await it.until(() => writes().length === 1);
  assert.match(it.asks[2].all, /doesn't fall on/);
  assert.deepEqual(writes()[0].body.recurrence, ["RRULE:FREQ=WEEKLY;BYDAY=WE;COUNT=6"]);
  const [request] = await it.asked();
  assert.deepEqual([request.title, request.yes, writes().length], ['Delete "Gym"', "Delete", 1]);
});

test("a new event with guests waits for his yes, and one that only repeats is added at once", async (t) => {
  const at = wednesday(), start = iso(at);
  const { it, google, writes, ask } = rig(t, [() => use("add_event", { title: "Yoga", start, repeat: { every: "week", days: ["MO", "WE"] } }), () => use("add_event", { title: "Review", start, guests: [{ email: "ana@example.com", name: "Ana" }], repeat: { every: "month" }, email_guests: false })]);
  const thread = await ask("Add yoga and a monthly review with Ana");
  const [request] = await it.asked();
  assert.deepEqual(writes().map(({ method, body }) => [method, body.summary, body.recurrence]), [["POST", "Yoga", ["RRULE:FREQ=WEEKLY;BYDAY=MO,WE"]]]);
  assert.deepEqual([request.title, request.details.at(-1)!.value], ['Add "Review" with Ana', "Nobody gets an email about this"]);
  await it.change({ op: "request.answer", request: request.id, yes: true });
  await it.ended(thread);
  assert.deepEqual([writes().length, writes()[1].query_params.sendUpdates, google.emails], [2, "none", []]);
});

test("a yes whose answer Google never gave isn't sent again, and he's told to check", async (t) => {
  const at = wednesday();
  const { it, google, writes, ask } = rig(t, [list(at), (_, [id]) => use("agenda", { action: "change", id, title: "Long lunch" })]);
  google.add({ id: "lunch", summary: "Lunch", start: time(at), end: time(at + 3_600_000), attendees: [ME, guest("ana")] });
  const thread = await ask("Rename lunch");
  const [request] = await it.asked();
  google.next.push("lost");
  await it.change({ op: "request.answer", request: request.id, yes: true });
  await it.ended(thread);
  assert.equal(writes().length, 1);
  assert.match(it.asks.at(-1)!.all, /didn't confirm, so it may have gone through\. Don't run it again/);
});

test("a bot he limited to some accounts gets no guests or repeats", async (t) => {
  const it = lab(t, () => say("OK."));
  await it.open();
  const fields = async (name: string, connections: "all" | { app: string; access: "write" }[]) => {
    const agent = (await it.change({ op: "agent.create", agent: { name, instructions: "", tools: ["calendar"], connections } })).made;
    await it.ended((await it.change({ op: "thread.create", agent, text: "Hi" })).made);
    const tool = it.asks.at(-1)!.tools.find(({ name }) => name === "agenda")!;
    return [Object.hasOwn(tool.parameters.properties, "add_guests"), tool.parameters.properties.action.enum.includes("open")];
  };
  assert.deepEqual(await fields("Planner", "all"), [true, true]);
  assert.deepEqual(await fields("Helper", [{ app: "googlecalendar", access: "write" }]), [false, false]);
});

const weekly = (google: GoogleEvents, at: number, attendees: object[] = [ME, guest("ana"), guest("bo")]) => {
  google.add({ id: "standup", summary: "Standup", start: time(at), end: time(at + 30 * 60_000), recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=WE"], attendees });
  return `standup_${iso(at + 7 * DAY).replace(/[-:]|\.\d{3}/g, "")}`;
};

test("a change to every date waits for his yes when only other dates have guests", async (t) => {
  const at = wednesday(), next = at + 7 * DAY;
  const { it, google, writes, ask } = rig(t, [list(next), (_, [id]) => use("agenda", { action: "change", id, dates: "all", start: iso(next + 3_600_000) })]);
  google.change({ method: "PATCH", event_id: weekly(google, at), body: { attendees: [ME] } });
  const thread = await ask("Move every standup an hour later");
  const [request] = await it.asked();
  assert.equal(writes().length, 0);
  assert.deepEqual(request.details.slice(-2).map(({ value }) => value), ["One date that was changed or deleted on its own may go back to how the rest are", "Google Calendar emails ana (ana@example.com), bo (bo@example.com)"]);
  await it.change({ op: "request.answer", request: request.id, yes: true });
  await it.ended(thread);
  assert.deepEqual([...new Set(google.emails.map(({ to }) => to))], ["ana@example.com", "bo@example.com"]);
});

test("a delete of every date names everyone Google emails, not only who is on the date he opened", async (t) => {
  const at = wednesday(), next = at + 7 * DAY;
  const { it, google, ask } = rig(t, [list(next), (_, [id]) => use("agenda", { action: "delete", id, dates: "all" })]);
  google.change({ method: "PATCH", event_id: weekly(google, at), body: { attendees: [ME, guest("ana")] } });
  await ask("Delete standup");
  assert.equal((await it.asked())[0].details.at(-1)!.value, "Google Calendar emails ana (ana@example.com), bo (bo@example.com)");
});

test("resetting dates changed on their own waits for his yes even when he's alone on it", async (t) => {
  const at = wednesday();
  const { it, google, writes, ask } = rig(t, [list(at), (_, [id]) => use("agenda", { action: "change", id, dates: "all", start: iso(at + 3_600_000) })]);
  google.change({ method: "DELETE", event_id: weekly(google, at, []) });
  await ask("Move my standup an hour later, always");
  assert.match((await it.asked())[0].details.at(-1)!.value, /^One date that was changed or deleted on its own may go back/);
  assert.equal(writes().length, 0);
});

test("a place or notes the model leaves empty are left as they are", async (t) => {
  const at = wednesday();
  const { it, google, writes, ask } = rig(t, [list(at), (_, [id]) => use("agenda", { action: "change", id, title: "Gym!", notes: null, place: null })]);
  google.add({ id: "gym", summary: "Gym", description: "locker 12", location: "Y", start: time(at), end: time(at + 1_800_000) });
  await it.ended(await ask("Rename gym"));
  assert.deepEqual(writes().map(({ body }) => body), [{ summary: "Gym!" }]);
});

test("ending a repeat waits for his yes even when he's alone on it", async (t) => {
  const at = wednesday();
  const { it, google, writes, ask } = rig(t, [list(at), (_, [id]) => use("agenda", { action: "change", id, dates: "all", title: "Gym!", repeat: null })]);
  weekly(google, at, []);
  await ask("Stop my standup repeating");
  assert.deepEqual((await it.asked())[0].details.filter(({ label }) => label === "Repeats").map(({ value }) => value), ["No longer"]);
  assert.equal(writes().length, 0);
});

test("from a date moved on its own, his yes is to the day the series is on", async (t) => {
  const at = wednesday(), thursday = at + 8 * DAY;
  const { it, google, writes, ask } = rig(t, [list(thursday), (_, [id]) => use("agenda", { action: "change", id, dates: "all", repeat: { every: "week", count: 5 } })]);
  google.change({ method: "PATCH", event_id: weekly(google, at), body: { start: time(thursday), end: time(thursday + 1_800_000) } });
  const thread = await ask("Five standups only");
  const [request] = await it.asked();
  assert.deepEqual(request.details.filter(({ label }) => label === "Repeats").map(({ value }) => value), ["every week on Wed, 5 times"]);
  await it.change({ op: "request.answer", request: request.id, yes: true });
  await it.ended(thread);
  assert.deepEqual(writes().map(({ body }) => body.recurrence), [["RRULE:FREQ=WEEKLY;BYDAY=WE;COUNT=5"]]);
});

test("a date moved on its own can't take the others to its day, and Remy hears which to use", async (t) => {
  const at = wednesday(), thursday = at + 8 * DAY;
  const { it, google, writes, ask } = rig(t, [list(thursday), (_, [id]) => use("agenda", { action: "change", id, dates: "all", repeat: { every: "week", days: ["TH"] } })]);
  google.change({ method: "PATCH", event_id: weekly(google, at), body: { start: time(thursday), end: time(thursday + 1_800_000) } });
  await it.ended(await ask("Standups on Thursdays from now on"));
  assert.match(JSON.stringify(it.asks.at(-1)!.input), /Use another date of it to move them all/);
  assert.equal(writes().length, 0);
});
