import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join as path } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { bearer, join, knows } from "../src/sign-in.ts";
import { Brain } from "./brain.ts";
import { setUp, spec } from "./harness.ts";

test("a code is traded for a sign-in whose secrets never leave, and a wrong one says so", async (t) => {
  const brain = await new Brain().listen();
  t.after(() => brain.down());
  const at = `http://127.0.0.1:${brain.port}`;
  await assert.rejects(join(at, "XXXX-XXXX-XXXX", "His PC", "pc"), /That code isn't right/);
  const { runner, gateway } = await join(at, brain.code, "His PC", "pc");
  assert.deepEqual({ ...runner, secret: "" }, { brain: at, runner: brain.joined[0]!.runner, name: "His PC", kind: "pc", secret: "" });
  assert.notEqual(runner.secret, gateway.secret);
  const git = (signIn: typeof runner) => fetch(`${at}/v1/runner/git`, { method: "POST", headers: { authorization: bearer(signIn) }, body: '{"run":"x"}' }).then(({ status }) => status);
  assert.deepEqual([await git(runner), await git(gateway)], [401, 404], "each opens its own door only");
  await brain.down();
  await assert.rejects(join(at, brain.code, "His PC", "pc", 2), /can't be reached/);
  await brain.listen();
});

test("an answer that breaks off halfway is asked for again, and the code isn't lost", async (t) => {
  const brain = await new Brain().listen();
  t.after(() => brain.down());
  brain.broken = 1;
  brain.garbled.push("<html>", "{}");
  const at = `http://127.0.0.1:${brain.port}`;
  const { runner } = await join(at, brain.code, "His PC", "pc");
  assert.deepEqual([brain.joined.length, runner.runner], [1, brain.joined[0]!.runner]);
  assert.equal(await knows(runner), 426);
});

test("a runner says when it is connected, and doesn't hammer a Brain that turned it away", async (t) => {
  const { brain, start } = await setUp(t);
  const { runner } = await join(`http://127.0.0.1:${brain.port}`, brain.code, "His PC", "pc");
  const states: boolean[] = [];
  start({ link: { url: brain.url, token: () => `${runner.runner}.${runner.secret}`, online: (is) => states.push(is) } });
  const until = async (count: number) => { while (states.length < count) await new Promise((done) => setTimeout(done, 20)); };
  await until(1);
  brain.cut();
  await until(3);
  assert.deepEqual(states, [true, false, true]);
  const hellos = brain.hellos.length;
  brain.remove(runner.runner);
  await until(4);
  await new Promise((done) => setTimeout(done, 1_500));
  assert.deepEqual([states.at(-1), brain.hellos.length], [false, hellos]);
});

for (const away of [false, true]) test(`a computer he removed stops its work${away ? ", also when it was away as he did" : ""}`, async (t) => {
  const { root, brain, start } = await setUp(t);
  const { runner } = await join(`http://127.0.0.1:${brain.port}`, brain.code, "His PC", "pc");
  start({ link: { url: brain.url, token: () => `${runner.runner}.${runner.secret}`, removed: async () => (await knows(runner)) === 401 } });
  await brain.command("run.start", spec("a", [{ text: "Working" }, { wait: 60_000 }]));
  await brain.event("a", (event) => event.data.text === "Working");
  const sent = path(root, "runner", "files", "w1", "fil_1");
  mkdirSync(sent, { recursive: true });
  if (away) await brain.down();
  brain.remove(runner.runner);
  if (away) await brain.listen();
  const state = () => JSON.parse(readFileSync(path(root, "runner", "runs", "a", "run.json"), "utf8")).state;
  // run.json lags its log by one change, so the log is what counts.
  const log = () => readFileSync(path(root, "runner", "runs", "a", "events.jsonl"), "utf8");
  for (const end = Date.now() + 15_000; Date.now() < end && !log().includes('"stopped"'); ) await sleep(50);
  assert.match(log(), /"state":"stopped"/, state());
  assert.ok(!existsSync(sent), "what he sent to it goes too");
});

test("a Brain that takes no hello is left alone for longer each time", async (t) => {
  const { brain, start } = await setUp(t);
  brain.busy = true;
  start();
  await sleep(2_500);
  assert.ok(brain.hellos.length >= 2 && brain.hellos.length <= 6, `${brain.hellos.length} hellos`);
  brain.busy = false;
  await brain.command("run.start", spec("a", []));
});

test("a Brain that keeps refusing a message is left alone for longer each time", async (t) => {
  const { brain, start } = await setUp(t);
  start();
  await brain.command("run.start", spec("a", [{ wait: 200 }, { text: "Not taken" }]));
  brain.picky = true;
  await sleep(2_700);
  assert.ok(brain.hellos.length >= 3 && brain.hellos.length <= 6, `${brain.hellos.length} hellos`);
  brain.picky = false;
  assert.equal((await brain.ended("a")).state, "done");
});

test("a runner whose place was taken doesn't take it back", async (t) => {
  const { root, brain, start } = await setUp(t);
  start();
  await brain.command("run.start", spec("a", [{ text: "Working" }, { wait: 60_000 }]));
  await brain.event("a", (event) => event.data.text === "Working");
  brain.replace();
  await sleep(1_500);
  assert.deepEqual([brain.hellos.length, brain.connected], [1, false]);
  assert.match(readFileSync(path(root, "runner", "runs", "a", "events.jsonl"), "utf8"), /"state":"stopped"/, "its work stops too");
});

test("being told of a removal late doesn't stop the work of a runner that is connected again", async (t) => {
  const { brain, start } = await setUp(t);
  await brain.down();
  const late: ((is: boolean) => void)[] = [];
  start({ link: { url: brain.url, token: () => "ticket", removed: () => new Promise((done) => late.push(done)) } });
  while (!late.length) await sleep(20);
  await brain.listen();
  await brain.command("run.start", spec("a", [{ text: "Working" }, { wait: 500 }]));
  await brain.event("a", (event) => event.data.text === "Working");
  for (const tell of late) tell(true);
  assert.equal((await brain.ended("a")).state, "done");
});
