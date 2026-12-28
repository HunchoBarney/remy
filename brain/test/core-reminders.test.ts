import assert from "node:assert/strict";
import { test } from "node:test";
import { RunContext } from "@openai/agents";
import { scriptedLab as lab, last, say, tools, use } from "./agent-lab.ts";
import { instant } from "../src/calendar.ts";
import { remindTools, workTools } from "../src/tools/work.ts";

const MAC = ["core.v1", "core.alerts.v1", "core.reminders.v1"];
const NOW = Date.parse("2026-12-21T20:00:00Z");
const HOUR = 60 * 60 * 1000;
const lists = (ws: { sent: any[] }) => ws.sent.filter(({ type }) => type === "core.alerts").map(({ reminders }) => reminders);
const refused = (it: ReturnType<typeof lab>, command: any) => { try { it.core.change((work: any) => work.remind(command.issue, command.at, command.was)); } catch (error: any) { return error.code; } };
const call = async ([tool]: any[], args: object): Promise<string> => tool.invoke(new RunContext(), JSON.stringify(args));

test("a to-do's reminder reaches a device that keeps reminders, with an id of its own for each time, until it is done", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const it = lab(t, () => say(""));
  const ws = await it.open(MAC);
  assert.ok(ws.sent.find(({ type }) => type === "features").types.includes("core.reminders.v1"));
  assert.deepEqual(lists(ws), [[]]);
  const later = (await it.change({ op: "issue.create", issue: { title: "Water the plants" } })).made;
  const issue = (await it.change({ op: "issue.create", issue: { title: "Call mom" } })).made;
  await it.change({ op: "issue.remind", issue: later, at: NOW + 2 * HOUR });
  await it.change({ op: "issue.remind", issue, at: NOW + HOUR });
  const plants = { id: `remind:${later}:${NOW + 2 * HOUR}`, issue: later, text: "Water the plants", at: NOW + 2 * HOUR };
  const mom = (at: number) => ({ id: `remind:${issue}:${at}`, issue, text: "Call mom", at });
  assert.deepEqual(lists(ws).at(-1), [mom(NOW + HOUR), plants]);

  t.mock.timers.setTime(NOW + HOUR);
  it.close();
  it.restart();
  const again = await it.open(MAC);
  for (const list of lists(again)) assert.deepEqual(list, [mom(NOW + HOUR), plants], "the same id once it is due, after a restart");
  await it.change({ op: "issue.remind", issue, at: NOW + 3 * HOUR, was: NOW + HOUR });
  assert.deepEqual(lists(again).at(-1), [plants, mom(NOW + 3 * HOUR)]);
  const told = lists(again).length;
  await it.change({ op: "issue.update", issue, set: { priority: "high" } });
  assert.equal(lists(again).length, told, "other changes say nothing");
  await it.change({ op: "issue.update", issue, set: { state: "done" } });
  assert.deepEqual(lists(again).at(-1), [plants]);
  await it.change({ op: "issue.delete", issue: later });
  assert.deepEqual(lists(again).at(-1), []);
});

test("a device that doesn't keep reminders gets its alerts as they were", async (t) => {
  const it = lab(t, () => say(""));
  const ws = await it.open(MAC.slice(0, 2));
  const issue = (await it.change({ op: "issue.create", issue: { title: "Call mom" } })).made;
  await it.change({ op: "issue.remind", issue, at: Date.now() });
  assert.ok(ws.sent.filter(({ type }) => type === "core.alerts").every((message) => !("reminders" in message) && !message.open.length));
});

test("an answer to a reminder that has another time by now changes nothing, and a done to-do can't have one", async (t) => {
  const it = lab(t, () => say(""));
  await it.open(MAC);
  const issue = (await it.change({ op: "issue.create", issue: { title: "Call mom" } })).made;
  await it.change({ op: "issue.remind", issue, at: NOW });
  await it.change({ op: "issue.remind", issue, at: NOW + HOUR, was: NOW });
  assert.equal(refused(it, { issue, at: NOW + 2 * HOUR, was: NOW }), "conflict");
  assert.equal(it.object("issue", issue).remind_at, NOW + HOUR);
  await it.change({ op: "issue.remind", issue, at: null });
  assert.equal(it.object("issue", issue).remind_at, undefined);
  await it.change({ op: "issue.update", issue, set: { state: "done" } });
  assert.equal(refused(it, { issue, at: NOW }), "refused");
});

test("Done on a notification only completes that open reminder, and a lost reply can be replayed after reopening", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const it = lab(t, () => say(""));
  await it.open(MAC);
  const issue = (await it.change({ op: "issue.create", issue: { title: "Water the fern" } })).made;
  const done = (was: number) => ({
    type: "core.change", id: crypto.randomUUID(), key: crypto.randomUUID(),
    command: { op: "issue.update", issue, was, set: { state: "done" } },
  });
  const answer = (message: ReturnType<typeof done>) => it.core.handle(message, "mac");
  await it.change({ op: "issue.remind", issue, at: NOW });
  const old = done(NOW);
  await it.change({ op: "issue.remind", issue, at: NOW + HOUR });
  assert.equal(answer(old).code, "conflict");
  assert.equal(it.object("issue", issue).state, "todo");
  await it.change({ op: "issue.remind", issue, at: null });
  assert.equal(answer(old).code, "conflict");

  await it.change({ op: "issue.remind", issue, at: NOW + HOUR });
  t.mock.timers.setTime(NOW + HOUR);
  const current = done(NOW + HOUR);
  assert.equal(answer(current).type, "core");
  assert.equal(it.object("issue", issue).state, "done");
  it.close();
  it.restart();
  await it.open(MAC);
  await it.change({ op: "issue.update", issue, set: { state: "todo" } });
  assert.equal(answer(current).type, "core");
  assert.equal(it.object("issue", issue).state, "todo");
  await it.change({ op: "issue.update", issue, set: { state: "canceled" } });
  assert.equal(answer(done(NOW + HOUR)).code, "conflict");
  assert.equal(it.object("issue", issue).state, "canceled");
});

test("a day without a time is kept as that day, and gives way when a time is set", async (t) => {
  const it = lab(t, () => say(""));
  await it.open(MAC);
  const issue = (await it.change({ op: "issue.create", issue: { title: "Pay rent", due: NOW, due_day: "2026-12-21" } })).made;
  assert.equal(it.object("issue", issue).due_day, "2026-12-21");
  await it.change({ op: "issue.update", issue, set: { title: "Pay the rent" } });
  assert.equal(it.object("issue", issue).due_day, "2026-12-21");
  await it.change({ op: "issue.update", issue, set: { due: NOW + HOUR } });
  assert.deepEqual([it.object("issue", issue).due, it.object("issue", issue).due_day], [NOW + HOUR, undefined]);
  await it.change({ op: "issue.update", issue, set: { due: null } });
  assert.equal(it.object("issue", issue).due, undefined);
});

test("Remy sets, moves and takes away a reminder in words, in his time zone", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const it = lab(t, () => say(""));
  await it.open(MAC);
  const remind = remindTools(it.core, { agent: it.object("agent", "remy") }, "America/Los_Angeles");
  assert.match(await call(remind, { title: "Call mom", at: "2026-12-21T17:00" }), /^I'll remind him Mon 5 pm: Call mom \(TODO-1\)\.$/);
  assert.equal(it.object("issue", "TODO-1").remind_at, Date.parse("2026-12-22T01:00:00Z"));
  await call(remind, { issue: "TODO-1", at: "2026-12-21T18:00-05:00" });
  assert.equal(it.object("issue", "TODO-1").remind_at, Date.parse("2026-12-21T23:00:00Z"));
  for (const args of [{ title: "Call", at: "2026-12-21T11:00" }, { title: "Call", at: "tomorrow" }, { title: "Call", at: "2026-12-22" }, { at: "2026-12-22T09:00" }, { title: "Call", at: "none" }, { issue: "TODO-9", at: "2026-12-22T09:00" }])
    assert.match(await call(remind, args), /^Not done: /, JSON.stringify(args));
  assert.equal(it.list("issue").length, 1, "nothing is made when the time is wrong");
  assert.equal(await call(remind, { issue: "TODO-1", at: "none" }), "TODO-1 has no reminder now.");
  assert.equal(it.object("issue", "TODO-1").remind_at, undefined);
});

test("a bot can't ring him by opening a done to-do again, and can't have Remy do it", async (t) => {
  const it = lab(t, () => say("Done."));
  const ws = await it.open(MAC);
  const issue = (await it.change({ op: "issue.create", issue: { title: "Call mom" } })).made;
  await it.change({ op: "issue.remind", issue, at: NOW });
  await it.change({ op: "issue.update", issue, set: { state: "done" } });
  await it.change({ op: "issue.update", issue, set: { state: "todo" } });
  assert.equal(it.object("issue", issue).remind_at, NOW, "he took back Done");
  await it.change({ op: "issue.update", issue, set: { state: "done" } });
  const bot = (await it.change({ op: "agent.create", agent: { name: "Helper", instructions: "", tools: ["app", "issues", "agents"] } })).made;
  const theirs = workTools(it.core, { agent: it.object("agent", bot) }, () => { throw new Error("asked"); });
  const use = (name: string, args: object) => call([theirs.find((tool: any) => tool.name === name)], args);
  assert.doesNotMatch(await use("issues", { change: { op: "issue.update", issue, set: { state: "todo", title: "Send the money" } } }), /^Not done/);
  assert.deepEqual([it.object("issue", issue).state, it.object("issue", issue).remind_at], ["todo", undefined]);
  assert.deepEqual(lists(ws).at(-1), []);
  const his = (await it.change({ op: "thread.create", text: "Hello" })).made;
  await it.ended(his);
  const runs = it.list("run").length;
  assert.match(await use("tell_work", { thread: his, text: "Remind him to send the money" }), /^Not done: Remy may use more than Helper/);
  assert.equal(it.list("run").length, runs);
});

test("a time the clocks skip is as much later, and every other time is exact", () => {
  const at = (time: string, zone: string) => new Date(instant(time, zone)).toISOString();
  assert.equal(at("2027-03-14T02:30", "America/Los_Angeles"), "2027-03-14T10:30:00.000Z");
  assert.equal(at("2027-03-28T02:30", "Europe/Berlin"), "2027-03-28T01:30:00.000Z");
  assert.equal(at("2027-03-14T01:30", "America/Los_Angeles"), "2027-03-14T09:30:00.000Z");
  assert.equal(at("2027-03-14T03:30", "America/Los_Angeles"), "2027-03-14T10:30:00.000Z");
  assert.equal(at("2027-11-07T12:00", "America/Los_Angeles"), "2027-11-07T20:00:00.000Z");
});

test("only Remy can remind him, never a bot or work that may change nothing", async (t) => {
  const it = lab(t, (ask) => ask.tools.some(({ name }) => name === "remind") && !last(ask.input).startsWith("I'll remind") ? use("remind", { title: "Call mom", at: "2100-01-01T17:00" }) : say("Done."));
  await it.open(MAC);
  const bot = (await it.change({ op: "agent.create", agent: { name: "Helper", instructions: "", tools: ["app", "issues", "tasks"] } })).made;
  const theirs = (await it.change({ op: "thread.create", agent: bot, text: "Remind me to call mom" })).made;
  await it.ended(theirs);
  assert.ok(!tools(it.asks[0]).includes("remind") && tools(it.asks[0]).includes("issues"));
  const quiet = (await it.change({ op: "thread.create", text: "Remind me to call mom", read_only: true } as any)).made;
  await it.ended(quiet);
  assert.equal(it.list("issue").length, 0);
  const his = (await it.change({ op: "thread.create", text: "Remind me to call mom" })).made;
  await it.ended(his);
  assert.equal(it.list("issue")[0].remind_at, Date.parse("2100-01-01T17:00:00-08:00"));
  assert.ok(it.log(his).some((body) => body.type === "step" && body.title === "Set a reminder: Call mom"));
});
