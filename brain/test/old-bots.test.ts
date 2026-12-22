import assert from "node:assert/strict";
import { test } from "node:test";
import { type Ask, type Item, lab, say, tools, use } from "./agent-lab.ts";
import { RunnerStandIn } from "./runner-standin.ts";

const bot = { avatar: 3, instructions: "Say what is due.", trigger: "manual", tasks: "off", calendar: "off" };
/** Where the lab's Mac is, and this minute there, counted from midnight. */
const ZONE = "America/Los_Angeles";
const [hours, minutes] = new Date().toLocaleTimeString("en-GB", { timeZone: ZONE }).split(":").map(Number);
const lately = hours * 60 + minutes;

/** A home with the core and today's bots; `env.CORE` turns the core off and on over a restart. */
function home(t: Parameters<typeof lab>[0], answer: (ask: Ask) => Item | Item[] = () => say("Rent is due.")) {
  const env: Record<string, unknown> = { BOT_SCHEDULES: "on" };
  const it = lab(t, answer, env);
  const old = {
    get bots() { return it.home.bots; },
    change: (command: object) => it.home.bots.change(command, { zone: ZONE, node: "a", taken: [], limit: 4, wait: () => {}, answer: async () => "" }),
    find: (name: string) => old.bots.snapshot().bots.find((bot: any) => bot.name === name),
    save: (bot: { name: string }, edit = false) => old.change({ op: "save", bot, consent: true, ...(edit ? { edit: old.find(bot.name).id, version: old.find(bot.name).version } : {}) }),
    due: () => old.bots.due(Date.now(), ZONE).map((bot: any) => bot.name),
  };
  return {
    it, old,
    /** Opens the new app, which loads the core. */
    async load() {
      const ws = await it.open();
      await it.home.webSocketMessage(ws, JSON.stringify({ type: "core.get", id: "1", query: { op: "open" } }));
      assert.equal(ws.sent.find((message: any) => message.id === "1").type, "core");
    },
    core(on: boolean) { it.close(); env.CORE = on ? "on" : "off"; it.restart(); },
    agent: (name: string) => it.list("agent").find((agent) => agent.name === name && !agent.deleted)!,
  };
}

/** A copied bot that does nothing until he says so. */
const PLAIN = { avatar: 3, instructions: "Say what is due.", connections: [], read_only: true, glance: true, schedule: undefined, ask_first: undefined, ask_always: undefined, paused: undefined };

test("his bots are in the core once he opens the new app, able to do no more than before, and opening again copies nothing twice", async (t) => {
  const { it, old, load, agent } = home(t);
  old.save({ ...bot, name: "Bills", tasks: "allow", trigger: "daily", time: 540 });
  old.save({ ...bot, name: "Careful", calendar: "ask" });
  old.save({ ...bot, name: "Visits", trigger: "daily" });
  old.change({ op: "pause", bot: old.find("Careful").id, version: 1, paused: true });
  // Without the revision: in the hour after 8:00 there, opening records that day's visit of "Visits" and counts it.
  const asWas = () => { const { bots, history } = old.bots.snapshot(); return JSON.stringify({ bots, history }); };
  const before = asWas();
  await load();
  const kept = ({ name, avatar, instructions, tools, connections, read_only, glance, schedule, ask_first, ask_always, paused }: any) => ({ name, avatar, instructions, tools, connections, read_only, glance, schedule, ask_first, ask_always, paused });
  assert.deepEqual(["Bills", "Careful", "Visits"].map((name) => kept(agent(name))), [
    { ...PLAIN, name: "Bills", tools: ["tasks"], schedule: { minute: 540, time_zone: ZONE } },
    { ...PLAIN, name: "Careful", tools: ["calendar"], ask_always: true, paused: true },
    { ...PLAIN, name: "Visits", tools: [], schedule: { minute: 480, time_zone: ZONE }, ask_first: true },
  ]);
  assert.equal(agent("Bills").old_bot, old.find("Bills").id);
  assert.equal(asWas(), before, "the old bots stay as they were");
  const { revision } = it.core.store;
  await load();
  it.restart();
  await load();
  assert.equal(it.core.store.revision, revision);

  await it.ended((await it.change({ op: "thread.create", agent: agent("Bills").id, text: "Add a task" })).made);
  assert.deepEqual(tools(it.asks.at(-1)!), ["ask_him", "to_dos"]);
  assert.doesNotMatch(JSON.stringify(it.asks.at(-1)!.tools), /reopen/);
});

test("a daily bot runs once: in the core while that is on, and in today's app again when it is off", async (t) => {
  const { it, old, load, core, agent } = home(t);
  old.save({ ...bot, name: "Bills", trigger: "daily", time: lately });
  assert.deepEqual(old.due(), ["Bills"]);
  await load();
  assert.deepEqual([old.due(), old.bots.nextDue(Date.now(), ZONE)], [[], undefined]);
  const { id } = agent("Bills");
  await it.home.alarm();
  await it.until(() => it.list("run", { agent: id })[0]?.state === "done");
  it.restart();
  await it.home.alarm();
  assert.equal(it.list("run", { agent: id }).length, 1);
  core(false);
  assert.deepEqual(old.due(), [], "it already ran today");
  assert.ok(old.bots.nextDue(Date.now(), ZONE) > Date.now());
  assert.deepEqual([old.find("Bills").time, old.find("Bills").paused], [lately, false]);
  old.save({ ...bot, name: "Late", trigger: "daily", time: lately });
  assert.deepEqual(old.due(), ["Late"]);
});

test("going back and forth brings over only what he changed in today's app, and keeps what he did in the new one", async (t) => {
  const { it, old, load, core, agent } = home(t);
  for (const name of ["Bills", "Gone"]) old.save({ ...bot, name, trigger: "daily", time: 540 });
  await load();
  await it.change({ op: "agent.update", agent: agent("Bills").id, set: { instructions: "Mine.", tools: ["mail"] } });
  await it.change({ op: "agent.delete", agent: agent("Gone").id });
  await it.change({ op: "agent.create", agent: { name: "new", instructions: "Already here." } });
  core(false);
  old.save({ ...bot, name: "Bills", trigger: "daily", time: 600 }, true);
  old.save({ ...bot, name: "Gone", trigger: "manual" }, true);
  old.save({ ...bot, name: "New" });
  core(true);
  await load();
  const { schedule, instructions, tools } = agent("Bills");
  assert.deepEqual([schedule, instructions, tools], [{ minute: 600, time_zone: ZONE }, "Mine.", ["mail"]]);
  assert.deepEqual([agent("Gone"), agent("New 2").instructions], [undefined, "Say what is due."]);
});

/** The Mac's clock, at `time` there on a day in December. */
const clock = (t: any, time: string) => t.mock.timers.enable({ apis: ["Date"], now: Date.parse(`${time}:00-08:00`) });
const at = (t: any, time: string) => t.mock.timers.setTime(Date.parse(`${time}:00-08:00`));
const wait = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

test("a bot that asked before each run still does, whoever starts it", async (t) => {
  const { it, old, load, agent } = home(t, (ask) => ask.tools.some(({ name }) => name === "start_work") ? (ask.all.includes("Started") ? say("On it.") : use("start_work", { work: [{ title: "Bills", text: "List them", agent: "Bills" }] }))
    : ask.input.some(({ output }) => output) ? say("Rent.") : use("to_dos", {}));
  await it.home.tasks.create([], undefined, { list: "remy", title: "Pay rent" }, ZONE);
  old.save({ ...bot, name: "Bills", tasks: "ask" });
  await load();
  const { id } = agent("Bills");
  const read = () => it.asks.filter(({ all }) => all.includes("Pay rent")).length;
  const answer = async (yes: boolean) => { const [asked] = await it.asked(); assert.equal(asked.title, "Run Bills now?"); await it.change({ op: "request.answer", request: asked.id, yes }); };

  const { made } = await it.change({ op: "thread.create", agent: id, text: "What is due?" });
  await it.asked();
  it.restart();
  await wait();
  assert.deepEqual([it.asks.length, it.list("run", { agent: id }).map(({ state, reason }) => [state, reason])], [0, [["queued", "Waiting for your OK."]]]);
  await answer(false);
  assert.deepEqual([it.asks.length, it.object("thread", made).state, it.list("request", { state: ["open"] })], [0, "stopped", []]);

  await it.change({ op: "thread.send", thread: made, text: "Do look." });
  await answer(true);
  await it.ended(made);
  assert.deepEqual([read(), it.said(made)], [1, ["Rent."]]);

  const { made: asker } = await it.change({ op: "thread.create", text: "Have Bills list them" });
  await it.asked();
  await wait();
  assert.equal(read(), 1);
  await answer(true);
  await it.ended(asker);
  assert.equal(read(), 2);
});

test("a copied bot sees titles and times only: open to-dos, and events until the end of tomorrow", async (t) => {
  clock(t, "2026-12-21T09:00");
  const { it, old, load, agent } = home(t, (ask) => ask.input.some(({ output }) => output) ? say("Done.") : [use("to_dos", { action: "list" }), use("agenda", { action: "list", from: "2026-12-20", to: "2026-12-30" })]);
  const { tasks, calendar } = it.home;
  await tasks.create([], undefined, { list: "remy", title: "Pay rent", notes: "SECRET pin" }, ZONE);
  await tasks.create([], undefined, { list: "remy", title: "Old thing" }, ZONE);
  const done = (await tasks.get([], undefined, ZONE)).tasks.find(({ title }: Item) => title === "Old thing");
  await tasks.complete([], undefined, done, true, ZONE);
  const event = (title: string, day: string) => calendar.create([], undefined, { calendar: "remy", title, notes: "SECRET note", place: "SECRET place", start: Date.parse(`${day}T15:00:00-08:00`), end: Date.parse(`${day}T16:00:00-08:00`), all_day: false }, ZONE);
  await event("Dentist", "2026-12-22");
  await event("Far away", "2026-12-28");
  old.save({ ...bot, name: "Planner", tasks: "allow", calendar: "allow" });
  await load();
  await it.ended((await it.change({ op: "thread.create", agent: agent("Planner").id, text: "Plan" })).made);
  const { all } = it.asks.at(-1)!;
  assert.match(all, /Pay rent/);
  assert.match(all, /"title":"Dentist","start":"2026-12-22T15:00:00-08:00","end":"2026-12-22T16:00:00-08:00"\}/);
  assert.doesNotMatch(all, /SECRET|Far away|Old thing/);
});

test("what he took from an old bot while the core was off counts before anything runs again", async (t) => {
  clock(t, "2026-12-21T08:00");
  const { it, old, load, core, agent } = home(t);
  for (const name of ["Paused", "Less", "Edited"]) old.save({ ...bot, name, tasks: "allow", calendar: "allow", trigger: "daily", time: 540 });
  await load();
  await it.change({ op: "agent.update", agent: agent("Edited").id, set: { tools: ["tasks", "calendar", "web"] } });
  core(false);
  for (const name of ["Less", "Edited"]) old.save({ ...bot, name, tasks: "off", calendar: "allow", trigger: "daily", time: 540 }, true);
  old.change({ op: "pause", bot: old.find("Paused").id, version: 1, paused: true });
  core(true);
  at(t, "2026-12-21T09:01");
  await it.home.alarm();
  await it.until(() => it.list("run").length === 2 && it.list("run").every(({ state }) => state === "done"));
  assert.deepEqual(it.list("run").map(({ title }) => title).sort(), ["Edited", "Less"]);
  assert.ok(it.asks.every((ask) => !tools(ask).includes("to_dos") && tools(ask).includes("agenda")));
  assert.deepEqual([agent("Paused").paused, agent("Edited").tools], [true, ["calendar", "web"]]);
});

test("a schedule stays its bot's own when he gives its thread to another agent", async (t) => {
  clock(t, "2026-12-21T09:01");
  const { it, old, load, agent } = home(t);
  old.save({ ...bot, name: "Bills", trigger: "daily", time: 540 });
  await load();
  const { id } = agent("Bills");
  await it.until(() => it.list("run")[0]?.state === "done");
  const [{ thread }] = it.list("run");
  await it.change({ op: "thread.update", thread, set: { agent: "remy" } });
  for (const day of [22, 23]) {
    at(t, `2026-12-${day}T09:01`);
    await it.home.alarm();
    await it.until(() => it.list("run").length === day - 20 && it.list("run").every(({ state }) => state === "done"));
  }
  assert.deepEqual(it.list("run").map((run) => [run.agent, run.access, run.thread === thread]), [[id, "read", false], [id, "read", false], [id, "read", true]]);
  assert.equal(new Set(it.list("run").map((run) => run.thread)).size, 2);
  assert.ok(it.asks.every((ask) => !tools(ask).includes("apps")));
});

test("a day's run is done once across both, and one that came due as the core came on isn't missed", async (t) => {
  clock(t, "2026-12-21T08:00");
  const { it, old, load, core, agent } = home(t);
  old.save({ ...bot, name: "Bills", trigger: "daily", time: 540 });
  await load();
  core(false);
  at(t, "2026-12-21T09:01");
  old.change({ op: "visit" });
  assert.deepEqual(old.bots.snapshot().history.length, 1);
  old.save({ ...bot, name: "New", trigger: "daily", time: 540 });
  core(true);
  await it.home.alarm();
  await it.until(() => it.list("run")[0]?.state === "done");
  assert.deepEqual(it.list("run").map(({ title }) => title), ["New"]);
  core(false);
  assert.deepEqual(old.due(), []);
  core(true);
  await load();
  at(t, "2026-12-22T09:01");
  await it.home.alarm();
  await it.until(() => it.list("run").length === 3 && it.list("run").every(({ state }) => state === "done"));
  assert.deepEqual(it.list("run", { agent: agent("Bills").id }).length, 1);
});

test("where he changed the same thing in both, the new app's change stays", async (t) => {
  const { it, old, load, core, agent } = home(t);
  old.save({ ...bot, name: "Bills", trigger: "daily", time: 540 });
  await load();
  await it.change({ op: "agent.update", agent: agent("Bills").id, set: { instructions: "Mine.", schedule: { minute: 700, time_zone: ZONE }, name: "My bills" } });
  core(false);
  old.save({ ...bot, name: "Bills", avatar: 5, instructions: "Old.", trigger: "daily", time: 610 }, true);
  core(true);
  await load();
  const { name, avatar, instructions, schedule } = agent("My bills");
  assert.deepEqual([name, avatar, instructions, schedule?.minute], ["My bills", 5, "Mine.", 700]);
});

const LIMITS = "It can't change anything. Of to-dos and events it sees only titles and times.";

test("his yes counts for exactly the work he was shown", async (t) => {
  const { it, old, load, agent } = home(t);
  old.save({ ...bot, name: "Bills", confirmRun: true });
  await load();
  const { id } = agent("Bills");
  const { made } = await it.change({ op: "thread.create", agent: id, text: "Say hello" });
  const [first] = await it.asked();
  assert.deepEqual(first.details.map(({ value }) => value), ["Say what is due.", "Say hello", "Nothing", LIMITS]);
  await it.change({ op: "agent.update", agent: id, set: { tools: ["tasks"] } });
  await it.change({ op: "thread.send", thread: made, text: "And my to-dos" });
  const open = await it.asked();
  assert.equal(open.length, 1);
  assert.deepEqual(open[0].details.map(({ value }) => value), ["Say what is due.", "Say hello\n\nAnd my to-dos", "tasks", LIMITS]);
  assert.notEqual(open[0].id, first.id);
  assert.deepEqual([it.object("request", first.id).state, it.asks.length], ["canceled", 0]);
  let { id: asked } = open[0];
  for (const set of [{ glance: null }, { read_only: null }, { connections: [{ app: "gmail", key: "home", access: "read" }] }, { connections: [{ app: "gmail", key: "work", access: "read" }] }]) {
    await it.change({ op: "agent.update", agent: id, set: set as any });
    const [next, ...more] = await it.asked();
    assert.deepEqual([more, next.id === asked], [[], false], JSON.stringify(set));
    asked = next.id;
  }
  await it.change({ op: "agent.update", agent: id, set: { avatar: 1 } });
  assert.equal((await it.asked())[0].id, asked);
  await it.change({ op: "request.answer", request: asked, yes: true });
  await it.ended(made);
  assert.equal(it.asks.length, 1);
});

test("a run that was going when he made the bot ask first doesn't go on without his yes", async (t) => {
  const { it, old, load, core, agent } = home(t, (ask) => ask.input.some(({ output }) => output) ? say("Which day?") : use("ask_him", { questions: [{ text: "Which day?" }] }));
  old.save({ ...bot, name: "Bills" });
  await load();
  const { made } = await it.change({ op: "thread.create", agent: agent("Bills").id, text: "Look" });
  await it.asked();
  core(false);
  old.save({ ...bot, name: "Bills", tasks: "ask" }, true);
  core(true);
  await load();
  await it.ended(made);
  assert.deepEqual([it.object("thread", made).state, it.list("request", { state: ["open"] }), agent("Bills").tools], ["stopped", [], ["tasks"]]);
});

test("a device can't start a bot that asks before each run, or let one that may only look change things", async (t) => {
  const { it, old, load, agent } = home(t);
  old.save({ ...bot, name: "Asks", confirmRun: true });
  old.save({ ...bot, name: "Looks" });
  await load();
  const mac = new RunnerStandIn();
  const runner = await it.mac(mac);
  for (const name of ["Asks", "Looks"]) {
    const { made } = await it.change({ op: "thread.create", agent: agent(name).id, runner, title: name });
    const run = `run_${crypto.randomUUID()}`;
    mac.begin(run, made, { by: "me", text: "Go on", folder: "f1", access: "write" });
    await it.until(() => mac.told.some((command) => command.op === "stop" && command.run === run), "a stop");
    assert.deepEqual(it.list("run", { thread: made }), []);
  }
});

test("a run around midnight belongs to the day it was due", async (t) => {
  clock(t, "2026-12-21T12:00");
  const { it, old, load, core, agent } = home(t);
  old.save({ ...bot, name: "Late", trigger: "daily", time: 1430 });
  await load();
  const { id } = agent("Late");
  core(false);
  at(t, "2026-12-21T23:51");
  old.change({ op: "visit" });
  at(t, "2026-12-22T00:01");
  core(true);
  await it.home.alarm();
  await wait();
  assert.deepEqual(it.list("run", { agent: id }), [], "today's app already did it");
  at(t, "2026-12-23T00:01");
  await it.home.alarm();
  await it.until(() => it.list("run", { agent: id })[0]?.state === "done");
  core(false);
  at(t, "2026-12-23T23:51");
  assert.deepEqual(old.due(), ["Late"], "the core did the day before's");
});
