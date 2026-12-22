import assert from "node:assert/strict";
import { test } from "node:test";
import { lab, say, use } from "./agent-lab.ts";

const MAC = ["core.v1", "core.alerts.v1"];
const lists = (ws: { sent: any[] }) => ws.sent.filter(({ type }) => type === "core.alerts").map(({ open }) => open);

test("a bot that needs him is announced once to a device that asks for it, without what it is about, and cleared by his answer", async (t) => {
  const it = lab(t, (ask) => /it's done|He said no/.test(ask.all) ? say("Done.") : ask.all.includes("He has been asked") ? say("Waiting for your OK.")
    : use("apps", { action: "run", tool: "GMAIL_SEND_EMAIL", arguments: { recipient_email: "priya@example.com", subject: "Secret plan", body: "See you at 7." } }));
  const first = await it.open(MAC);
  assert.ok(first.sent.find(({ type }) => type === "features").types.includes("core.alerts.v1"));
  assert.deepEqual(lists(first), [[]], "an empty list clears what was answered while it was away");
  const agent = (await it.change({ op: "agent.create", agent: { name: "Morning list", instructions: "", tools: ["mail"], connections: "all" } })).made;
  const thread = (await it.change({ op: "thread.create", agent, text: "Tell Priya" })).made;
  const [{ id, created_at: at }] = await it.asked();
  const waiting = [{ id, thread, agent, text: "Morning list needs your OK", at }];
  assert.deepEqual(lists(first).at(-1), waiting);
  assert.doesNotMatch(JSON.stringify(lists(first)), /priya|secret|email/i);

  it.close();
  it.restart();
  const plain = await it.open();
  assert.deepEqual(lists(plain), []);
  const again = await it.open(MAC);
  assert.deepEqual(lists(again), [waiting], "the same id after a reconnect and a restart");
  await it.change({ op: "request.answer", request: id, yes: false });
  assert.deepEqual(lists(again).at(-1), []);
  await it.ended(thread);
});

test("a question that expires is taken away without anyone answering", async (t) => {
  const it = lab(t, () => new Promise(() => {}));
  const ws = await it.open(MAC);
  const thread = (await it.change({ op: "thread.create", text: "Go" })).made;
  const [run] = it.list("run", { thread });
  const expires_at = Date.now() + 40;
  it.core.change((work: any) => work.ask({ kind: "question", title: "Which one?", questions: [{ id: "q", text: "Which one?" }], run: run.id, expires_at }));
  assert.equal(lists(ws).at(-1)[0].text, "Remy has a question");
  await it.until(() => it.alarms.includes(expires_at), "an alarm for it");
  await new Promise((resolve) => setTimeout(resolve, 50));
  await it.home.alarm();
  assert.deepEqual([lists(ws).at(-1), it.list("request")[0].state], [[], "expired"]);
});

test("a request that expires soon is taken away in time, whatever the alarm was set for before, and one that already expired is never shown", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-21T20:00:00Z") });
  const it = lab(t, () => new Promise(() => {}));
  const ws = await it.open(MAC);
  const [run] = it.list("run", { thread: (await it.change({ op: "thread.create", text: "Go" })).made });
  const ask = (seconds: number) => it.core.change((work: any) => work.ask({ kind: "approval", title: "Go on?", run: run.id, expires_at: Date.now() + seconds * 1000 })).value.id;
  const settled = () => new Promise((resolve) => setTimeout(resolve, 20));
  it.core.change((work: any) => work.moveRun(run.id, "running"));
  ask(-1);
  assert.ok(lists(ws).every((open) => !open.length));
  it.core.agents.end();
  const first = ask(60);
  await settled();
  it.core.change((work: any) => work.withdraw(first));
  await it.home.schedule();
  const second = ask(120);
  await settled();
  assert.ok(it.alarms.at(-1)! <= it.object("request", second).expires_at!);
});
