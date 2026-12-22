import assert from "node:assert/strict";
import { test } from "node:test";
import { bearer, join, knows } from "../src/sign-in.ts";
import { Brain } from "./brain.ts";
import { setUp } from "./harness.ts";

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
