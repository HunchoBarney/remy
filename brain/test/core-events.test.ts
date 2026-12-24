import assert from "node:assert/strict";
import { test } from "node:test";
import { GoogleEvents } from "./google-events.ts";
import { type Ask, type Item, lab, last, say, use } from "./agent-lab.ts";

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
