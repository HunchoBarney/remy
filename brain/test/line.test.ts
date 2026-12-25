import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { type Leave, ModelLine, RANK, type Rank } from "../src/line.ts";

const MINUTE = Date.parse("2026-12-21T10:00:00Z");

/** A line that jarvis-keys has told its limits, on a clock the test moves. `calls` is who was sent, in order. */
function line(t: TestContext, limits: { places?: number; perMinute?: number }, now = MINUTE) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now });
  const it = new ModelLine();
  it.learn(new Headers({ "x-remy-places": String(limits.places ?? 100), "x-remy-per-minute": String(limits.perMinute ?? 1000) }));
  const calls: string[] = [], ends = new Map<string, Leave>();
  const settle = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
  return {
    it, calls, settle,
    ask(name: string, rank: Rank, signal?: AbortSignal) {
      return it.enter(it.turn(rank), signal).then((leave) => { calls.push(name); ends.set(name, leave); });
    },
    async end(name: string) { ends.get(name)!(); await settle(); },
    async after(ms: number) { t.mock.timers.tick(ms); await settle(); },
  };
}
const many = (n: number, name: string) => Array.from({ length: n }, (_, i) => `${name}${i + 1}`);

test("what he waits for goes first, then what he asked for, then Remy's own reading, each in the order it came", async (t) => {
  const { ask, calls, end, settle } = line(t, { places: 1 });
  void ask("going", RANK.asked);
  for (const [name, rank] of [["mail", RANK.later], ["task 1", RANK.asked], ["mail 2", RANK.later], ["chat", RANK.first], ["task 2", RANK.asked]] as const) void ask(name, rank);
  await settle();
  for (const name of ["going", "chat", "task 1", "task 2", "mail"]) { assert.equal(calls.at(-1), name); await end(name); }
  assert.deepEqual(calls, ["going", "chat", "task 1", "task 2", "mail", "mail 2"]);
});

test("no more calls run at once than fit, and work always leaves a place free for what he presses", async (t) => {
  const { ask, calls, end, after, settle } = line(t, { places: 4 });
  for (const name of many(8, "task ")) void ask(name, RANK.asked);
  await settle();
  assert.deepEqual(calls, ["task 1", "task 2", "task 3"]);
  await after(50_000);
  assert.equal(calls.length, 3, "the last place is his, however long he presses nothing");
  void ask("his yes", RANK.first);
  await settle();
  assert.equal(calls.at(-1), "his yes");
  await end("his yes");
  assert.equal(calls.length, 4);
  await end("task 1");
  assert.equal(calls.at(-1), "task 4");
});

test("a call counts as what it is now, not as what it was when it was sent", async (t) => {
  const { it, ask, calls, settle } = line(t, { places: 4, perMinute: 20 });
  let open = false;
  void it.enter(it.turn(() => (open ? RANK.first : RANK.asked)));
  for (const name of many(20, "task ")) void ask(name, RANK.asked);
  await settle();
  assert.equal(calls.length, 2);
  open = true;
  it.look();
  await settle();
  assert.equal(calls.length, 3, "his own question, once he has it open, no longer takes a place from the other work");
});

test("work leaves him a quarter of a minute's calls, and all but the last tenth at the end of it", async (t) => {
  const { ask, calls, after, settle } = line(t, { perMinute: 20 });
  for (const name of many(40, "task ")) void ask(name, RANK.asked);
  await settle();
  assert.equal(calls.length, 15);
  void ask("chat", RANK.first);
  await settle();
  assert.equal(calls.at(-1), "chat", "a question in a busy minute doesn't wait for the next");
  await after(44_999);
  assert.equal(calls.length, 16);
  await after(1);
  assert.equal(calls.length, 18);
  await after(14_000);
  void ask("his yes", RANK.first);
  await settle();
  assert.equal(calls.at(-1), "his yes", "what he presses last in a busy minute doesn't wait for the next");
  await after(999);
  assert.equal(calls.length, 19);
  await after(1);
  assert.equal(calls.length, 34);
});

test("a call that is refused keeps its place in line, and nothing is sent until it may be", async (t) => {
  const { it, ask, calls, after, settle } = line(t, {});
  const turn = it.turn(RANK.asked);
  const leave = await it.enter(turn);
  void ask("task 2", RANK.asked);
  await settle();
  leave(45_000);
  void it.enter(turn).then(() => calls.push("task 1 again"));
  void ask("task 3", RANK.asked);
  await after(44_999);
  assert.deepEqual(calls, ["task 2"]);
  await after(1);
  assert.deepEqual(calls, ["task 2", "task 1 again", "task 3"]);
});

test("a jarvis-keys that doesn't say its limits is held to the usual ones from its first refusal", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: MINUTE });
  const it = new ModelLine();
  let sent = 0;
  const first = await Promise.all(many(6, "task ").map(() => it.enter(it.turn(RANK.asked))));
  it.learn(new Headers());
  void it.enter(it.turn(RANK.asked)).then(() => sent++);
  await Promise.resolve();
  assert.equal(sent, 1, "nothing is held back before that");
  it.learn(new Headers(), true);
  first[0](400);
  void it.enter(it.turn(RANK.asked)).then(() => sent++);
  t.mock.timers.tick(400);
  await Promise.resolve();
  assert.equal(sent, 1);
  for (const leave of first.slice(1, 5)) leave();
  await Promise.resolve();
  assert.equal(sent, 2);
});

test("a call that is stopped leaves the line, and the rest go on", async (t) => {
  const { ask, calls, end, settle } = line(t, { places: 1 });
  const stop = new AbortController();
  void ask("task 1", RANK.asked);
  const stopped = ask("task 2", RANK.asked, stop.signal);
  void ask("task 3", RANK.asked);
  await settle();
  stop.abort(new Error("stopped"));
  await assert.rejects(stopped, /stopped/);
  await assert.rejects(ask("task 4", RANK.asked, stop.signal), /stopped/);
  await end("task 1");
  assert.deepEqual(calls, ["task 1", "task 3"]);
});

test("Remy's own reading still gets its turn while he keeps asking for more", async (t) => {
  const { ask, calls, end, after, settle } = line(t, { places: 1 });
  void ask("task 0", RANK.asked);
  void ask("mail", RANK.later);
  for (let n = 0; n < 6; n++) {
    void ask(`task ${n + 1}`, RANK.asked);
    await after(59_000);
    await end(calls.at(-1)!);
  }
  await settle();
  assert.deepEqual(calls, ["task 0", "task 1", "task 2", "task 3", "task 4", "task 5", "mail"]);
});

test("nothing that waits is sent once the home is gone", async (t) => {
  const { it, ask, calls, end, settle } = line(t, { places: 1 });
  void ask("task 1", RANK.asked);
  const waits = ask("task 2", RANK.asked);
  await settle();
  it.close();
  await assert.rejects(waits, /removed/);
  await end("task 1");
  await assert.rejects(ask("chat", RANK.first), /removed/);
  assert.deepEqual(calls, ["task 1"]);
});
