import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { RunContext } from "@openai/agents";
import type { CoreCommand, Runner } from "../src/core-contract.ts";
import { workTools } from "../src/tools/work.ts";
import { lab, say } from "./agent-lab.ts";
import { RunnerStandIn } from "./runner-standin.ts";

async function setup(t: TestContext) {
  const h = lab(t, () => say("Ordinary answer"), { BOT_SCHEDULES: "on" });
  await h.open();
  const mac = new RunnerStandIn("Mac", 1);
  const runner = await h.mac(mac);
  const project = h.list("project").find((p) => p.folders.some((f) => f.runner === runner))!.id;
  const hello = mac.link!;
  const plan = async (codex?: Runner["codex"]) => {
    mac.link = (message) => hello({ ...message, codex });
    mac.hello();
    await h.until(() => h.object("runner", runner).codex === codex);
    mac.link = hello;
  };
  const refused = (command: CoreCommand, reason = /ChatGPT|subscription|coding bot/i) => {
    const result = h.core.handle({ type: "core.change", id: crypto.randomUUID(), key: crypto.randomUUID(), command }, "test");
    assert.equal(result.code, "refused", JSON.stringify(result));
    assert.match(result.error, reason);
  };
  const invoke = (name: string, args: object) => {
    const tool = workTools(h.core, { agent: h.object("agent", "remy") }, () => assert.fail("unsupported work asked for approval")).find((tool: any) => tool.name === name) as any;
    return tool.invoke(new RunContext(), JSON.stringify(args));
  };
  const bot = { name: "Builder", instructions: "Check the build.", tools: ["code"] as ["code"], runner, project };
  return { h, mac, runner, project, plan, refused, invoke, bot };
}

test("Create, Bots and Chat delegation fail closed without a route; ordinary Chat still answers", async (t) => {
  const { h, runner, project, refused, invoke, bot } = await setup(t);
  refused({ op: "thread.create", project, runner, text: "Build" });
  refused({ op: "thread.create", project, text: "Build" });
  refused({ op: "plan.create", project, goal: "Split this" });
  refused({ op: "agent.create", agent: bot });
  refused({ op: "agent.create", agent: { name: "Other", instructions: "Run a bot" } });
  assert.throws(() => h.home.bots.change({ op: "run", bot: "writer", version: 1 }, {}), /subscription/);
  assert.equal(h.home.bots.nextDue(Date.now(), "UTC"), undefined);
  for (const code of [false, true]) assert.match(await invoke("start_work", { work: [{ title: "Job", text: "Build", code, project }] }), /Not done:.*(subscription|ChatGPT)/);
  assert.match(await invoke("manage", { change: { op: "agent.create", agent: bot } }), /Not done:.*ChatGPT/);
  assert.equal(h.list("run").length, 0);
  assert.equal(h.asks.length, 0);
  const { made } = await h.change({ op: "thread.create", text: "Hello" });
  await h.ended(made);
  assert.deepEqual(h.said(made), ["Ordinary answer"]);
  assert.match(await invoke("tell_work", { thread: made, text: "Build" }), /Not done:.*subscription/);
  assert.equal(h.asks.length, 1);
});

test("manual plans validate the whole team, never draft on the server and start only the reviewed copy", async (t) => {
  const { h, mac, project, runner, bot, plan, refused } = await setup(t);
  const a = { id: "a", title: "Build", text: "Build the page", agent: "remy", runner, after: [] };
  const manual = { op: "plan.manual" as const, project, goal: "Launch the page", pieces: [a] };
  const send = (command: CoreCommand, key = crypto.randomUUID()) => h.core.handle({ type: "core.change", id: crypto.randomUUID(), key, command }, "test");
  refused(manual);
  await plan("managed");
  refused({ ...manual, pieces: [{ ...a, runner: "brain" }] });
  assert.equal(send({ ...manual, pieces: [{ ...a, text: "  " }] }).code, "invalid");
  const { made: agent } = await h.change({ op: "agent.create", agent: bot });
  const b = { ...a, id: "b", title: "Test", text: "Check the page", agent, after: ["a"] };
  const cycle = [{ ...a, after: ["b"] }, b];
  assert.equal(send({ ...manual, pieces: cycle }).code, "invalid");
  assert.equal(h.list("plan").length, 0);
  const key = crypto.randomUUID();
  const draft = send(manual, key);
  assert.equal(draft.type, "core");
  const id = draft.made!;
  assert.equal(send(manual, key).made, id);
  assert.equal(h.list("plan").length, 1);
  const read = () => h.object("plan", id);
  const first = read().revision;
  assert.equal(read().thread, undefined);
  refused({ op: "plan.draft", plan: id, expect: first });
  assert.equal(send({ op: "plan.update", plan: id, expect: first, pieces: cycle }).code, "invalid");
  await h.change({ op: "plan.update", plan: id, expect: first, pieces: [a, b] });
  assert.equal(send({ op: "plan.start", plan: id, expect: first }).code, "conflict");
  assert.equal(send({ op: "plan.update", plan: id, expect: first, pieces: [a] }).code, "conflict");
  const start = { op: "plan.start" as const, plan: id, expect: read().revision };
  await plan("limited");
  refused(start, /limit/);
  await plan("refused");
  refused(start, /declined/);
  await plan("managed");
  h.core.runners.gone(runner);
  refused(start);
  assert.deepEqual(read().pieces, [a, b]);
  assert.equal(read().state, "ready");
  assert.deepEqual([h.list("thread").length, h.list("run").length, mac.started.length, h.asks.length], [0, 0, 0, 0]);
});

test("a managed Mac only unlocks that device; revocation stops queued starts and keeps Stop and history", async (t) => {
  const { h, mac, runner, project, plan, refused, invoke, bot } = await setup(t);
  await plan("managed");
  refused({ op: "plan.create", project, goal: "Split this" });
  refused({ op: "thread.create", project, text: "Do it on the server" });
  refused({ op: "agent.create", agent: { ...bot, tools: [] } });
  const { made: agent } = await h.change({ op: "agent.create", agent: bot });
  const { made: thread } = await h.change({ op: "agent.run", agent });
  await h.until(() => h.object("thread", thread).state === "running");
  assert.equal(mac.started[0].agent.id, agent);
  assert.match(await invoke("start_work", { work: [{ title: "Check", text: "Check", code: true, project }] }), /Started/);
  const queued = h.list("run").find((run) => !run.sent)!;
  assert.equal(queued.runner, runner);
  await plan("limited");
  await h.until(() => h.object("run", queued.id).state === "stopped");
  assert.match(h.object("run", queued.id).reason!, /limit/);
  refused({ op: "thread.send", thread, text: "Continue" }, /limit/);
  await h.change({ op: "run.stop", thread });
  await h.ended(thread);
  assert.ok(h.log(thread).length);
  await plan("refused");
  refused({ op: "agent.run", agent }, /declined/);
  await plan();
  refused({ op: "thread.send", thread, text: "Continue" });
  assert.equal(mac.started.length, 1);
  assert.equal(h.asks.length, 0);
});

test("a Mac disconnect holds accepted work until managed access returns; new work stays blocked", async (t) => {
  const { h, mac, runner, project, plan, refused } = await setup(t);
  await plan("managed");
  const start = { op: "thread.create", project, runner, text: "Build" } as const;
  const { made: first } = await h.change(start);
  await h.until(() => h.object("thread", first).state === "running");
  const { made: next } = await h.change(start);
  h.core.runners.gone(runner);
  refused(start);
  assert.equal(h.object("thread", next).state, "queued");
  assert.equal(mac.started.length, 1);
  await plan("managed");
  mac.report(mac.started[0].run, { type: "state", state: "done" });
  await h.until(() => h.object("thread", next).state === "running");
  assert.equal(mac.started.length, 2);
  assert.equal(h.asks.length, 0);
});

test("on Brain wake queued work waits for a fresh Mac hello, not the stored route", async (t) => {
  const { h, mac, runner, project, plan, refused } = await setup(t);
  await plan("managed");
  const start = { op: "thread.create", project, runner, text: "Build" } as const;
  const { made: first } = await h.change(start);
  await h.until(() => h.object("thread", first).state === "running");
  const { made: next } = await h.change(start);
  const link = mac.link!;
  let checking = false;
  mac.link = (message) => { if ("type" in message && message.type === "runner.hello") checking = true; };
  h.restart();
  assert.equal(h.object("runner", runner).codex, undefined);
  refused(start);
  mac.report(mac.started[0].run, { type: "state", state: "done" });
  await h.until(() => checking);
  assert.equal(h.object("thread", next).state, "queued");
  assert.equal(mac.started.length, 1);
  mac.link = link;
  await plan("managed");
  await h.until(() => h.object("thread", next).state === "running");
  assert.equal(mac.started.length, 2);
  assert.equal(h.asks.length, 0);
});

test("a schedule due on wake waits for the connected Mac to confirm access and fires once", async (t) => {
  const { h, mac, runner, plan, bot } = await setup(t);
  await plan("managed");
  const now = new Date();
  const schedule = { minute: (now.getUTCHours() * 60 + now.getUTCMinutes() + 1439) % 1440, time_zone: "UTC" };
  const { made: agent } = await h.change({ op: "agent.create", agent: { ...bot, schedule } });
  h.core.change(() => h.core.store.setFired(agent, 0));
  mac.link = undefined;
  h.restart();
  await h.home.alarm();
  assert.equal(h.object("runner", runner).codex, undefined);
  assert.equal(h.list("run").length, 0);
  await plan("managed");
  await h.until(() => mac.started.length > 0);
  await h.home.alarm();
  assert.equal(h.list("run").length, 1);
  assert.equal(mac.started[0].agent.id, agent);
  assert.equal(h.asks.length, 0);
});

const due = Date.parse("2026-05-04T09:00:00Z");
const day = 24 * 60 * 60_000;

async function sleepingBot(t: TestContext, approval: { ask_first?: true; ask_always?: true } = {}) {
  t.mock.timers.enable({ apis: ["Date"], now: due - 60_000 });
  const ready = await setup(t);
  const { h, runner, bot, plan } = ready;
  await plan("managed");
  const schedule = { minute: 9 * 60, time_zone: "UTC" };
  const { made: agent } = await h.change({ op: "agent.create", agent: { ...bot, ...approval, schedule } });
  h.core.runners.gone(runner);
  return { ...ready, agent };
}

test("returning before the next Brain alarm dispatches once on the chosen Mac", async (t) => {
  const { h, mac, runner, plan, agent } = await sleepingBot(t);
  const starts: string[] = [];
  const hear = mac.hear.bind(mac);
  mac.hear = (message) => {
    const orders = message.type === "runner.ready" ? message.commands : message.type === "runner.command" ? [message.command] : [];
    for (const order of orders) if (order.op === "start") starts.push(order.run);
    hear(message);
  };
  t.mock.timers.setTime(due + 15 * 60_000);
  await plan("managed");
  await h.until(() => h.list("run")[0]?.state === "running");
  h.core.runners.gone(runner);
  await plan("managed");
  await h.home.alarm();
  const [run] = h.list("run");
  assert.deepEqual([run.agent, run.runner, run.scheduled], [agent, runner, true]);
  assert.deepEqual(starts, [run.id]);
  assert.deepEqual([h.list("run").length, mac.started.length, h.list("request").length, h.asks.length], [1, 1, 0, 0]);
});

test("alarms while the Mac sleeps leave just the latest slot for its return, up to an hour late", async (t) => {
  const { h, mac, runner, plan, agent } = await sleepingBot(t, { ask_first: true });
  for (const at of [due, due + day, due + 2 * day]) {
    t.mock.timers.setTime(at);
    await h.home.alarm();
  }
  assert.deepEqual([h.list("request"), h.list("run"), mac.started], [[], [], []]);
  t.mock.timers.setTime(due + 2 * day + 60 * 60_000);
  await plan("managed");
  const [ask] = await h.asked();
  assert.equal(h.core.store.fired(agent, 0), due + 2 * day);
  h.core.runners.gone(runner);
  await plan("managed");
  await h.home.alarm();
  assert.deepEqual(h.list("request").map((r) => r.id), [ask.id]);
  assert.equal(h.list("run").length, 0);
  assert.equal(mac.started.length, 0);
  await h.change({ op: "request.answer", request: ask.id, yes: true });
  await h.until(() => mac.started.length === 1);
  const [start] = mac.started;
  assert.equal(start.agent.id, agent);
  assert.equal(start.folder, "f1");
  assert.equal(h.object("run", start.run).scheduled, true);
  mac.report(start.run, { type: "state", state: "done" });
  await h.ended(h.object("run", start.run).thread);
  h.core.runners.gone(runner);
  await plan("managed");
  await h.home.alarm();
  assert.deepEqual([h.list("request").length, h.list("run").length, mac.started.length, h.asks.length], [1, 1, 1, 0]);
});

for (const [reason, route, late] of [
  ["the catch-up window", "managed", 60 * 60_000 + 1],
  ["sign-out", undefined, 60_000],
  ["refused access", "refused", 60_000],
  ["a usage limit", "limited", 60_000],
] as const) test(`a missed slot doesn't replay after ${reason}`, async (t) => {
  const { h, mac, runner, plan, agent } = await sleepingBot(t);
  t.mock.timers.setTime(due + late);
  await plan(route);
  await h.until(() => h.object("runner", runner).online);
  assert.equal(h.core.store.fired(agent, 0), due);
  h.core.runners.gone(runner);
  await plan("managed");
  await h.home.alarm();
  assert.deepEqual([h.list("request"), h.list("run"), mac.started, h.asks], [[], [], [], []]);
});

test("manual mode cancels a queued occurrence but keeps running and separately requested work", async (t) => {
  const { h, mac, runner, project, plan, agent } = await sleepingBot(t);
  await plan("managed");
  const start = { op: "thread.create", project, runner, agent, text: "Check it for me" } as const;
  const { made: active } = await h.change(start);
  await h.until(() => h.object("thread", active).state === "running");
  t.mock.timers.setTime(due);
  await h.home.alarm();
  const occurrence = h.list("run").find((run) => run.scheduled)!;
  assert.deepEqual([occurrence.state, occurrence.sent], ["queued", undefined]);
  const { made: manual } = await h.change(start);
  const requested = h.list("run", { thread: manual })[0];
  assert.deepEqual([requested.state, requested.scheduled], ["queued", undefined]);

  h.core.runners.gone(runner);
  await h.change({ op: "agent.update", agent, set: { schedule: null } });
  const skipped = h.object("run", occurrence.id);
  assert.deepEqual([skipped.state, skipped.sent, skipped.started_at], ["stopped", undefined, undefined]);
  assert.match(skipped.reason!, /schedule was turned off/);
  assert.equal(h.object("thread", active).state, "running");
  assert.equal(h.object("run", requested.id).state, "queued");

  await plan("managed");
  mac.report(mac.started[0].run, { type: "state", state: "done" });
  await h.until(() => h.object("thread", manual).state === "running");
  t.mock.timers.setTime(due + day);
  await h.home.alarm();
  assert.deepEqual(mac.started.map((start) => start.thread), [active, manual]);
  assert.equal(h.list("run").length, 3);
  assert.equal(h.asks.length, 0);
});

for (const approval of ["ask_first", "ask_always"] as const) test(`manual mode closes a scheduled approval with ${approval}`, async (t) => {
  const { h, mac, plan, agent } = await sleepingBot(t, { [approval]: true });
  t.mock.timers.setTime(due + 60_000);
  await plan("managed");
  const [ask] = await h.asked();
  await h.change({ op: "agent.update", agent, set: { schedule: null } });
  assert.equal(h.object("request", ask.id).state, "canceled");
  await assert.rejects(h.change({ op: "request.answer", request: ask.id, yes: true }), /already answered/);
  await h.home.alarm();
  const runs = h.list("run");
  assert.deepEqual(runs.map(({ id, state, sent }) => [id, state, sent]), ask.run ? [[ask.run, "stopped", undefined]] : []);
  assert.equal(mac.started.length, 0);
});

test("taking away code access cancels the queued catch-up and prevents later starts", async (t) => {
  const { h, mac, runner, plan, agent } = await sleepingBot(t, { ask_always: true });
  t.mock.timers.setTime(due + 15 * 60_000);
  await plan("managed");
  const [ask] = await h.asked();
  assert.equal(h.object("run", ask.run!).state, "queued");
  assert.equal(mac.started.length, 0);
  await h.change({ op: "agent.update", agent, set: { tools: [] } });
  assert.equal(h.object("request", ask.id).state, "canceled");
  assert.equal(h.object("run", ask.run!).state, "stopped");
  h.core.runners.gone(runner);
  await plan("managed");
  t.mock.timers.setTime(due + day);
  await h.home.alarm();
  assert.deepEqual([h.list("request").length, h.list("run").length, mac.started.length, h.asks.length], [1, 1, 0, 0]);
});

test("a previously dispatched API project run cannot resume after an upgrade", async (t) => {
  const { h, project } = await setup(t);
  const { made: thread } = await h.change({ op: "thread.create", title: "Before upgrade", project });
  const id = `run_${crypto.randomUUID()}`;
  h.core.store.change(() => {
    h.core.store.add("run", { id, root: id, thread, agent: "remy", title: "Old work", runner: "brain", state: "running", sent: true, access: "read", depth: 0 });
    h.core.store.setBody(id, "Continue");
  });
  h.restart();
  await h.until(() => h.object("run", id).state === "failed");
  assert.match(h.object("run", id).reason!, /subscription/);
  assert.equal(h.asks.length, 0);
});

test("old API work, due schedules and pending bot approvals cannot escape after loss or restart", async (t) => {
  const { h, mac, project, plan, refused, bot } = await setup(t);
  await plan("managed");
  const now = new Date();
  const schedule = { minute: (now.getUTCHours() * 60 + now.getUTCMinutes() + 1439) % 1440, time_zone: "UTC" };
  const { made: agent } = await h.change({ op: "agent.create", agent: { ...bot, schedule, ask_first: true } });
  h.core.change(() => h.core.store.setFired(agent, 0));
  await h.home.alarm();
  const [ask] = await h.asked();
  await plan();
  refused({ op: "request.answer", request: ask.id, yes: true });
  await h.change({ op: "request.answer", request: ask.id, yes: false });
  const { made: thread } = await h.change({ op: "thread.create", project, title: "History" });
  await h.change({ op: "thread.update", thread, set: { project: null } });
  refused({ op: "thread.send", thread, text: "Resume" });
  h.core.change(() => h.core.store.setFired(agent, 0));
  h.restart();
  await h.home.alarm();
  assert.equal(h.list("request", { state: ["open"] }).length, 0);
  assert.equal(h.list("run").length, 0);
  assert.equal(mac.started.length, 0);
  assert.equal(h.asks.length, 0);
});

test("missing and mismatched offers block a fresh start until the matching folder is open", async (t) => {
  const { h, mac, project, runner, bot, plan, refused } = await setup(t);
  const hello = mac.link!;
  const start = { op: "thread.create", project, runner, text: "Build" } as const;
  for (const folders of [[], [{ folder: "f1", name: "remy", repo: "other/app" }]]) {
    mac.link = (message) => hello({ ...message, codex: "managed", folders });
    mac.hello();
    await h.until(() => h.object("runner", runner).folders?.[0]?.repo === folders[0]?.repo);
    refused(start, /folder/);
    refused({ op: "agent.create", agent: bot }, /folder/);
  }
  assert.equal(mac.started.length, 0);
  mac.link = hello;
  await plan("managed");
  await h.until(() => h.object("runner", runner).folders?.[0]?.repo === "HunchoBarney/remy");
  await h.change(start);
  await h.until(() => mac.started.length === 1);
  assert.equal(mac.started[0].folder, "f1");
  assert.equal(h.asks.length, 0);
});

test("another eligible Mac cannot take a saved bot's issue, delegated work or schedule consent", async (t) => {
  const { h, mac, project, bot, plan, refused, invoke } = await setup(t);
  await plan("managed");
  const other = new RunnerStandIn("Studio");
  const runner = await h.mac(other, "c".repeat(64));
  const send = other.link!;
  other.link = (message) => send({ ...message, codex: "managed", folders: [{ folder: "f1", name: "remy", repo: "HunchoBarney/remy" }, { folder: "f2", name: "other" }] });
  other.hello();
  await h.until(() => h.object("runner", runner).codex === "managed");
  const now = new Date();
  const schedule = { minute: (now.getUTCHours() * 60 + now.getUTCMinutes() + 1439) % 1440, time_zone: "UTC" };
  const { made: agent } = await h.change({ op: "agent.create", agent: { ...bot, schedule, ask_first: true } });
  const { made: issue } = await h.change({ op: "issue.create", issue: { project, title: "Check the build" } });
  h.core.change(() => h.core.store.setFired(agent, 0));
  await h.home.alarm();
  const [ask] = await h.asked();
  await plan("limited");
  refused({ op: "thread.create", issue, runner, agent, text: "Work on it" }, /saved project/);
  assert.match(await invoke("start_work", { work: [{ title: "Check", text: "Check", code: true, agent, project }] }), /Not done:.*limit/);
  await h.change({ op: "agent.update", agent, set: { runner } });
  assert.equal(h.object("request", ask.id).state, "canceled");
  assert.equal(h.list("run").length, 0);
  assert.equal(mac.started.length + other.started.length, 0);
  h.core.change(() => h.core.store.setFired(agent, 0));
  await h.home.alarm();
  const [next] = await h.asked();
  const otherProject = h.list("project").find((p) => p.folders.some((f) => f.folder === "f2"))!.id;
  await h.change({ op: "agent.update", agent, set: { project: otherProject } });
  assert.equal(h.object("request", next.id).state, "canceled");
  assert.equal(h.list("run").length, 0);
  await h.change({ op: "agent.run", agent });
  await h.until(() => other.started.length === 1);
  assert.equal(other.started[0].folder, "f2");
  assert.equal(h.asks.length, 0);
});

test("issue Start checks the saved description and plan on first arrival, not on accepted replay", async (t) => {
  const { h, mac, project, runner, plan, bot, refused } = await setup(t);
  await plan("managed");
  const { made: agent } = await h.change({ op: "agent.create", agent: bot });
  const title = "Repair the build";
  const { made: issue } = await h.change({ op: "issue.create", issue: { project, title, body: "Before" } });
  const command = () => ({
    op: "thread.create", agent, issue, runner, text: "Work on this issue.", repo: "HunchoBarney/remy",
    expect_issue: { title, body_revision: h.object("issue", issue).body_revision ?? null, assignee: null, instructions: bot.instructions },
  } as const);
  const before = command();
  await h.change({ op: "issue.update", issue, set: { body: "After" } });
  refused(before, /issue changed/);
  const after = command();
  await plan("limited");
  refused(after, /limit/);
  assert.equal(h.list("run").length, 0);
  await plan("managed");
  const key = crypto.randomUUID();
  const press = () => h.core.handle({ type: "core.change", id: crypto.randomUUID(), key, command: after }, "test");
  const accepted = press();
  assert.ok(accepted.made);
  await h.until(() => mac.started.length === 1);
  await plan("refused");
  assert.equal(press().made, accepted.made);
  assert.equal(h.list("run").length, 1);
  assert.equal(mac.started[0].folder, "f1");
  assert.equal(h.asks.length, 0);
});

test("a changed bot blocks its dependent piece without rolling back the worker's checkout or receipt", async (t) => {
  const { h, mac, project, runner, bot, plan, refused } = await setup(t);
  mac.pins = true;
  await plan("managed");
  const other = new RunnerStandIn("Studio");
  const studio = await h.mac(other, "c".repeat(64));
  const send = other.link!;
  other.link = (message) => send({ ...message, codex: "managed" });
  other.hello();
  await h.until(() => h.object("runner", studio).codex === "managed");
  const { made: agent } = await h.change({ op: "agent.create", agent: bot });
  const id = "pln_" + crypto.randomUUID();
  h.core.change(({ store }) => store.add("plan", { id, title: "Fix", goal: "Fix", project, state: "ready", pieces: [
    { id: "build", title: "Build", text: "Build it", runner, agent: "remy", after: [] },
    { id: "verify", title: "Verify", text: "Check it", runner, agent, after: ["build"] },
  ] }));
  const read = () => h.object("plan", id);
  await h.change({ op: "plan.start", plan: id, expect: read().revision });
  await h.until(() => mac.started.length === 1);
  const { run, folder, repo } = mac.started[0];
  await h.until(() => h.core.store.reported(run) === 1);
  await h.change({ op: "agent.update", agent, set: { runner: studio } });
  const checkout = { workspace: run, folder: folder!, head: "c".repeat(40) };
  const reports = [{ type: "workspace", id: run, repo: repo ?? undefined }, { type: "state", state: "done", checkout }] as const;
  mac.report(run, ...reports);
  await h.until(() => h.core.store.reported(run) === 3 && !mac.runs.get(run)!.unacked.length);
  assert.equal(h.object("run", run).state, "done");
  assert.deepEqual(h.object("run", run).checkout, checkout);
  assert.deepEqual(read().pieces.map((p) => p.state), ["done", "blocked"]);
  assert.equal(read().pieces[0].finished, run);
  assert.match(read().pieces[1].reason!, /saved project and Mac/);
  mac.link!({ type: "runner.report", run, seq: 2, reports });
  refused({ op: "plan.go", plan: id, piece: "verify" }, /saved project and Mac/);
  assert.deepEqual([mac.started.length, other.started.length, h.list("run").length, h.core.store.reported(run)], [1, 0, 1, 3]);
  await h.change({ op: "agent.update", agent, set: { runner } });
  await h.change({ op: "plan.go", plan: id, piece: "verify" });
  await h.until(() => mac.started.length === 2);
  assert.deepEqual([mac.started[1].base, mac.started[1].folder, other.started.length, h.asks.length], [checkout.head, folder, 0, 0]);
});

test("a read-only Create start is one fresh Mac root, not a hosted reply or delegation", async (t) => {
  const { h, mac, runner, project, plan, refused } = await setup(t);
  const { made: chat } = await h.change({ op: "thread.create", text: "History sentinel" });
  await h.ended(chat);
  const text = "Review the retry logic and propose a patch.";
  const command = { op: "thread.create", agent: "remy", project, runner, text, read_only: true } as const;
  refused(command);
  await plan("managed");
  const before = h.asks.length;
  const key = crypto.randomUUID();
  const start = () => h.core.handle({ type: "core.change", id: crypto.randomUUID(), command, key }, "test");
  const { made } = start();
  assert.ok(made && made !== chat);
  assert.equal(start().made, made);
  await h.until(() => mac.started.length === 1);
  const [order] = mac.started;
  const run = h.object("run", order.run);
  assert.deepEqual([run.root, run.runner, run.thread, run.parent], [order.run, runner, made, undefined]);
  assert.deepEqual([order.access, order.text, order.folder, order.project?.id], ["read", text, "f1", project]);
  assert.deepEqual([order.context, order.parent, order.issue, order.workspace, order.files], Array(5).fill(undefined));
  assert.doesNotMatch(JSON.stringify(order), /History sentinel/);
  assert.equal(h.object("thread", made).read_only, true);
  await h.change({ op: "run.stop", thread: made });
  await h.ended(made);
  assert.equal(h.object("run", order.run).state, "stopped");
  assert.deepEqual([h.asks.length - before, h.ran.length, h.list("plan").length, h.list("run", { thread: made }).length, mac.started.length], [0, 0, 0, 1, 1]);
});

async function copies(t: TestContext) {
  const context = await setup(t);
  const { h, mac, project, runner } = context;
  const repo = "HunchoBarney/remy";
  const hello = mac.link!;
  const offer = async (...ids: string[]) => {
    const folders = ids.map((folder) => ({ folder, name: "remy", repo }));
    mac.link = (message) => hello({ ...message, codex: "managed", folders });
    mac.hello();
    await h.until(() => h.object("runner", runner).codex === "managed" &&
      JSON.stringify(h.object("runner", runner).folders?.map((f) => f.folder)) === JSON.stringify(ids));
    mac.link = hello;
  };
  await offer("f1", "f2");
  const choose = (...ids: string[]) => h.change({ op: "project.update", project, set: {
    folders: ids.map((folder) => ({ runner, folder, name: "remy", repo })),
  } });
  await choose("f1");
  const start = { op: "thread.create", agent: "remy", text: "Check the build", project, runner, repo, expect_folder: "f1" } as const;
  return { ...context, start, choose, offer };
}

test("a first delivery needs the reviewed folder; a receipt still names only the original task", async (t) => {
  const { h, mac, start, choose, refused } = await copies(t);
  const key = crypto.randomUUID();
  const press = (expect_folder: string | null) => h.core.handle({ type: "core.change", id: crypto.randomUUID(), key,
    command: { ...start, read_only: true, expect_folder } }, "test");
  await choose("f2");
  assert.equal(press("f1").code, "refused");
  await choose();
  refused(start, /folder/);
  await choose("f1");
  assert.equal(press(null).code, "refused");
  assert.equal(h.list("thread").length, 0);
  const { made } = press("f1");
  assert.ok(made);
  await h.until(() => mac.started.length === 1);
  await choose("f2");
  assert.equal(press("f1").made, made);
  assert.equal(press(null).made, made);
  assert.deepEqual(mac.started.map(({ folder, access }) => [folder, access]), [["f1", "read"]]);
  assert.equal(h.list("run").length, 1);
  assert.equal(h.asks.length, 0);
});

test("queued work waits for the same copy through reconnect, never a replacement", async (t) => {
  const { h, mac, runner, start, choose, offer } = await copies(t);
  await h.change(start);
  await h.until(() => mac.started.length === 1);
  const pending = async () => {
    const { made } = await h.change(start);
    const [run] = h.list("run", { thread: made });
    assert.equal(run.sent, undefined);
    return run.id;
  };
  for (const folders of [["f2"], []]) {
    const run = await pending();
    await choose(...folders);
    assert.equal(h.object("run", run).state, "failed");
    assert.match(h.object("run", run).reason!, /folder/);
    await choose("f1");
  }
  await choose("f1", "f2");
  const changed = await pending();
  h.core.runners.gone(runner);
  await offer("f2");
  assert.equal(h.object("run", changed).state, "failed");
  await offer("f1", "f2");
  const same = await pending();
  h.core.runners.gone(runner);
  await offer("f1", "f2");
  mac.report(mac.started[0].run, { type: "state", state: "done" });
  await h.until(() => mac.started.length === 2);
  assert.deepEqual(mac.started.map(({ folder, access }) => [folder, access]), [["f1", "write"], ["f1", "write"]]);
  assert.equal(mac.started[1].run, same);
  assert.equal(h.asks.length, 0);
});

test("a missed start cannot be requeued on a different copy after a late stop", async (t) => {
  const { h, mac, runner, start, choose, offer } = await copies(t);
  const hear = mac.hear.bind(mac);
  let missed: string | undefined;
  mac.hear = (message) => {
    if (message.type === "runner.command" && message.command.op === "start" && !missed) missed = message.command.command;
    else hear(message);
  };
  const { made } = await h.change(start);
  await h.until(() => missed);
  h.core.runners.gone(runner);
  await choose("f2");
  await offer("f1", "f2");
  await h.ended(made);
  mac.link!({ type: "runner.accept", command: missed });
  await offer("f1", "f2");
  const runs = h.list("run", { thread: made });
  assert.equal(runs.length, 1);
  assert.equal(runs[0].state, "stopped");
  assert.match(runs[0].reason!, /folder/);
  assert.equal(mac.started.length, 0);
  assert.equal(h.asks.length, 0);
});
