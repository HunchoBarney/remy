import assert from "node:assert/strict";
import { test } from "node:test";
import { lab, say, tools } from "./agent-lab.ts";

const bot = { avatar: 3, instructions: "Say what is due.", trigger: "manual", tasks: "off", calendar: "off" };
/** Where the lab's Mac is, and this minute there, counted from midnight. */
const ZONE = "America/Los_Angeles";
const [hours, minutes] = new Date().toLocaleTimeString("en-GB", { timeZone: ZONE }).split(":").map(Number);
const lately = hours * 60 + minutes;

/** A home with the core and today's bots; `env.CORE` turns the core off and on over a restart. */
function home(t: Parameters<typeof lab>[0]) {
  const env: Record<string, unknown> = {};
  const it = lab(t, () => say("Rent is due."), env);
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
    agent: (name: string) => it.list("agent").find((agent) => agent.name === name)!,
  };
}

test("his bots are in the core once he opens the new app, able to do no more than before, and opening again copies nothing twice", async (t) => {
  const { it, old, load, agent } = home(t);
  old.save({ ...bot, name: "Bills", tasks: "allow", trigger: "daily", time: 540 });
  old.save({ ...bot, name: "Careful", calendar: "ask" });
  old.save({ ...bot, name: "Visits", trigger: "daily" });
  old.change({ op: "pause", bot: old.find("Careful").id, version: 1, paused: true });
  const before = JSON.stringify(old.bots.snapshot());
  await it.open();
  await it.change({ op: "agent.create", agent: { name: "bills", instructions: "Already here." } });
  await load();
  const kept = ({ name, avatar, instructions, tools, connections, read_only, schedule, ask_first, paused }: any) => ({ name, avatar, instructions, tools, connections, read_only, schedule, ask_first, paused });
  assert.deepEqual(["Bills 2", "Careful", "Visits"].map((name) => kept(agent(name))), [
    { name: "Bills 2", avatar: 3, instructions: "Say what is due.", tools: ["tasks"], connections: [], read_only: true, schedule: { minute: 540, time_zone: ZONE }, ask_first: undefined, paused: undefined },
    { name: "Careful", avatar: 3, instructions: "Say what is due.", tools: ["calendar"], connections: [], read_only: true, schedule: undefined, ask_first: true, paused: true },
    { name: "Visits", avatar: 3, instructions: "Say what is due.", tools: [], connections: [], read_only: true, schedule: { minute: 480, time_zone: ZONE }, ask_first: true, paused: undefined },
  ]);
  assert.equal(agent("Bills 2").old_bot, old.find("Bills").id);
  assert.equal(JSON.stringify(old.bots.snapshot()), before, "the old bots stay as they were");
  const { revision } = it.core.store;
  await load();
  it.restart();
  await load();
  assert.equal(it.core.store.revision, revision);

  await it.ended((await it.change({ op: "thread.create", agent: agent("Bills 2").id, text: "Add a task" })).made);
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
  it.core.change(() => it.core.store.setFired(id, 0));
  await it.home.alarm();
  await it.until(() => it.list("run", { agent: id })[0]?.state === "done");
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
  core(false);
  old.save({ ...bot, name: "Bills", trigger: "daily", time: 600 }, true);
  old.save({ ...bot, name: "Gone", trigger: "manual" }, true);
  old.save({ ...bot, name: "New" });
  core(true);
  await load();
  const { schedule, instructions, tools } = agent("Bills");
  assert.deepEqual([schedule, instructions, tools], [{ minute: 600, time_zone: ZONE }, "Mine.", ["mail"]]);
  assert.deepEqual([agent("Gone"), agent("New").instructions], [undefined, "Say what is due."]);
});
