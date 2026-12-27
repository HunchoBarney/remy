// What becomes of his words where a task is both the Brain's and his: Remy closed on a run there, or its helper died. Driven
// with the real adapter, runs and state on a stand-in engine that has read nothing.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { bundle } from "../build.mjs";
import { Journal } from "../src/core/journal.ts";
import { existsSync, linkSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { SentFiles } from "../src/core/files.ts";

const outfile = join(process.env.REMY_TEST_TMPDIR ?? tmpdir(), `remy-core-left-${process.pid}.mjs`);
let harness;
before(async () => {
  await bundle("test/harness-exports.ts", outfile);
  harness = await import(outfile);
});
after(() => rmSync(outfile, { force: true }));

const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const until = async (what) => {
  for (const end = Date.now() + 5_000; !what() && Date.now() < end; ) await wait(5);
  assert.ok(what(), String(what));
};
const NOTHING = { runs: [], messages: [], turnItems: [], providerTurns: [] };
const SPEC = { engine: "codex", title: "A", access: "read", repo: "a/b", thread: "thread" };
const noSpace = () => Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
const word = (text, commandId, messageId = commandId) => ({ messageId, turnId: "one", text, commandId });

/** A helper that finds the run `run_x` in the task `task`, as an opening of Remy before this one left it. */
const open = async (root, { task, saved } = {}) => {
  const runs = join(root, "base", "harness", "runs");
  if (task) {
    const journal = Journal.create(runs, "run_x", { runId: "run_x", prompt: "A", ...SPEC });
    journal.add("state", { state: "running" });
    journal.save({ started: true, app: "opening-1", ...saved });
    new harness.State(join(root, "base", "harness", "state.json")).saveTask({
      ...{ threadId: "task", projectId: "p", root, commonDir: root, path: root, branch: "b", base: "main", baseCommit: "0", title: "t", createdAt: "0", updatedAt: "0" },
      ...{ turnId: "one", firstTurnId: "one", mode: "readOnly", model: "m", launched: true, ready: true, commandId: "core:run_x" }, ...task,
    });
  }
  const answers = new Map(), sent = [], over = [], back = [];
  const adapter = new harness.Adapter({
    options: { baseDir: join(root, "base"), worktrees: join(root, "worktrees"), allowedRoots: [root], serverEntry: "unused", idleExitSeconds: 0 },
    diagnostics: { log: () => {}, redact: () => {} }, write: (line) => void ((one) => (one.id ? answers.set(one.id, one) : ({ "turn.finished": over, "turn.waits": back })[one.event]?.push(one.params?.turnId ?? one.turnId)))(JSON.parse(line)), exit: () => {},
  });
  adapter.greeted = true;
  adapter.harness.folder = () => root;
  adapter.offered = new Set(["p"]);
  const { core } = adapter;
  Object.assign(adapter, {
    modelSelection: async () => ({ instanceId: "codex", model: "m", options: [] }),
    call: (go) => go({}), ensureProject: async () => "p", checkFolder: () => {}, conversation: async () => NOTHING,
    continueThread: async (...given) => void sent.push(given.at(-1)),
    follow: (turn) => (core.launched(turn.threadId), setTimeout(() => turn.finish("completed"), 20)),
  });
  Object.assign(core.host, { changes: async () => undefined, usage: async () => undefined });
  let id = 0;
  const ask = async (method, params) => (await adapter.dispatch({ id: ++id, method, params }), answers.get(id));
  return {
    adapter, core, sent, over, back, ask,
    /** What Swift is told waits in the task. */
    waits: async () => (await ask("thread.list", {})).result.threads[0].queue?.map(({ text }) => text),
    state: adapter.harness.state,
    say: (text, commandId, delivery = "steer") => ask("turn.message", { threadId: "task", text, delivery, commandId }),
    /** The Brain is heard for the first time. */
    ready: () => (core.connect("Mac", [], false, false, "opening-2"), (core.ready = true), core.kickAll()),
    /** His next message in the Brain's thread. */
    next: (text) => (core.perform({ method: "run.start", key: "y", params: { runId: "run_y", prompt: text, workspace: "run_x", ...SPEC } }), core.kickAll()),
    saved: (run = "run_x") => core.runs.get(run).journal.saved,
    rests: () => until(() => !adapter.activeByThread.has("task") && !adapter.asks.has("task")),
  };
};
const trial = async (found, run) => {
  const root = mkdtempSync(join(process.env.REMY_TEST_TMPDIR ?? tmpdir(), "remy-left-")), opened = [];
  const again = async (more) => (opened.push(await open(root, more)), opened.at(-1));
  try {
    await run(await again({ task: {}, ...found }), again);
  } finally {
    for (const { core } of opened) core.shut();
    rmSync(root, { recursive: true, force: true });
  }
};
const unread = { task: { sent: [word("Words.", "swift-1")] } };
/** Remy closed on the run before its agent read his words, and the Brain has heard that. */
const left = (found, run) => trial(found, async (mac, again) => {
  mac.ready();
  await until(() => mac.saved().state === "stopped");
  assert.ok(mac.saved().left.includes("Words."));
  await run(mac, again);
});

describe("words that a closed run left", () => {
  test("go with his next message in Code, once, and never again with one from the Brain, also after another restart", () =>
    left(unread, async (mac, again) => {
      await mac.say("Go on.", "swift-2");
      await mac.rests();
      assert.deepEqual(mac.sent, ["Words.\n\nGo on."]);
      await mac.say("More.", "swift-3");
      await mac.rests();
      mac.core.shut();
      const later = await again();
      later.ready();
      later.next("From the Brain.");
      await until(() => later.saved("run_y").state === "done");
      assert.deepEqual([...mac.sent, ...later.sent], ["Words.\n\nGo on.", "More.", "From the Brain."]);
    }));

  test("are listed as waiting, also after another restart, until his next message takes them along", () =>
    left(unread, async (first, again) => {
      assert.deepEqual(await first.waits(), ["Words."]);
      first.core.shut();
      const mac = await again();
      assert.deepEqual(await mac.waits(), ["Words."]);
      const { turnId } = (await mac.say("Words.", "swift-1")).result;
      assert.deepEqual([first.back, mac.sent, mac.over], [[turnId], [], []]);
      await mac.rests();
      await mac.say("Go on.", "swift-2");
      assert.equal(mac.over[0], turnId);
      await mac.rests();
      assert.deepEqual([await mac.waits(), mac.sent], [undefined, ["Words.\n\nGo on."]]);
    }));

  test("wait no more once a message from the Brain took them along", () =>
    left(unread, async (mac) => {
      const { turnId } = (await mac.say("Words.", "swift-1")).result;
      mac.next("From the Brain.");
      await until(() => mac.saved("run_y").state === "done");
      assert.equal(mac.over[0], turnId);
      assert.equal(await mac.waits(), undefined);
      assert.match(mac.sent.join("|"), /^[^|]*Words\.\n\nFrom the Brain\.$/);
    }));

  test("can be taken back while they wait, and not after", () =>
    left(unread, async (mac) => {
      const { turnId } = (await mac.say("Words.", "swift-1")).result;
      assert.equal((await mac.ask("turn.unqueue", { turnId })).result.removed, true);
      assert.equal(await mac.waits(), undefined);
      await mac.say("Go on.", "swift-2");
      await mac.rests();
      assert.deepEqual(mac.sent, ["Go on."]);
      assert.equal((await mac.ask("turn.unqueue", { turnId })).result.removed, false);
    }));

  test("aren't said twice when he writes them again", () =>
    left(unread, async (mac) => {
      await mac.say("Words.", "swift-2");
      await mac.rests();
      mac.next("From the Brain.");
      await until(() => mac.saved("run_y").state === "done");
      assert.deepEqual(mac.sent, ["Words.", "From the Brain."]);
    }));

  test("stay for his next message when one in Code couldn't be saved", () =>
    left(unread, async (mac) => {
      const { write } = mac.state;
      mac.state.write = () => { throw noSpace(); };
      assert.equal((await mac.say("Go on.", "swift-2")).error.code, "busy");
      mac.state.write = write;
      mac.next("From the Brain.");
      await until(() => mac.saved("run_y").state === "done");
      assert.equal(mac.sent.length, 1);
      assert.match(mac.sent[0], /Words\.\n\nFrom the Brain\.$/);
    }));

  for (const [what, method, params] of [
    ["he stops the task", "thread.stop", { threadId: "task" }],
    ["he stops everything", "runner.stop", {}],
    ["he takes them back", "turn.revoke", { commandIds: ["swift-1"] }],
  ]) test(`go nowhere once ${what}`, () =>
    left(unread, async (mac) => {
      assert.equal((await mac.ask(method, params)).result.stopped, true);
      mac.next("From the Brain.");
      await until(() => mac.saved("run_y").state === "done");
      assert.equal(mac.sent.length, 1);
      assert.doesNotMatch(mac.sent[0], /Words/);
      assert.match(mac.sent[0], /From the Brain\.$/);
    }));

  test("still go without the one he took back", () =>
    left({ task: { sent: [word("Others.", "swift-0"), word("Words.", "swift-1")] } }, async (mac) => {
      await mac.ask("turn.revoke", { commandIds: ["swift-0"] });
      await mac.say("Go on.", "swift-2");
      await mac.rests();
      assert.deepEqual(mac.sent, ["Words.\n\nGo on."]);
    }));

  test("are kept when the disk is full as Remy opens, and he can go on with them", () =>
    trial({ task: { sent: [word("From him.", "core:k"), word("Words.", "swift-1")] }, saved: { said: [{ key: "k", text: "From him.", given: true }] } }, async (mac) => {
      const { journal } = mac.core.runs.get("run_x"), { save, add } = journal, { write } = mac.state;
      let full = true;
      const unless = (one, on) => (...given) => { if (full) throw noSpace(); return one.apply(on, given); };
      Object.assign(journal, { save: unless(save, journal), add: unless(add, journal) });
      mac.state.write = unless(write, mac.state);
      mac.ready();
      await wait(100);
      assert.deepEqual(mac.state.task("task").sent.map(({ over }) => over), [undefined, undefined]);
      full = false;
      mac.core.kickAll();
      await until(() => mac.saved().state === "stopped");
      assert.deepEqual(mac.saved().left, ["From him.", "Words."]);
      assert.deepEqual(mac.sent, []);
    }));
});

describe("a run that Remy closed on", () => {
  test("isn't started again by a message Swift repeats before the Brain is heard", () =>
    trial({ task: { sent: [word("From him.", "core:k"), word("Words.", "swift-1")] }, saved: { cut: true, said: [{ key: "k", text: "From him.", given: true }] } }, async (mac) => {
      const { error } = await mac.say("Words.", "swift-1");
      assert.deepEqual([error.code, error.reason ?? error.data?.reason], ["unavailable", "unsettled"]);
      mac.ready();
      await until(() => mac.saved().state === "stopped");
      assert.deepEqual([mac.sent, mac.saved().left], [[], ["From him.", "Words."]]);
      // By then the helper knows, and says so.
      assert.equal((await mac.say("Words.", "swift-1")).result.threadId, "task");
      assert.deepEqual(mac.sent, []);
    }));

  test("leaves a turn whole that his message began while the Brain connected", () =>
    trial(unread, async (mac) => {
      mac.adapter.conversation = async () => (await wait(100), NOTHING);
      // The turn waits a moment for its place, with his words still in the task.
      mac.adapter.harness.install = async () => void (await wait(100));
      const said = mac.say("Go on.", "swift-2");
      await wait(20);
      mac.ready();
      await said;
      await until(() => mac.saved().state === "done");
      const all = mac.sent.join("\n");
      assert.deepEqual([all.split("Words.").length, all.split("Go on.").length, mac.sent.every((text) => text.trim() !== "")], [2, 2, true]);
    }));

  test("doesn't go on by itself when the engine ran one of his messages and can't say what became of another", () =>
    trial({ task: { sent: [word("First.", undefined, "m1"), word("Second.", undefined, "m2")] } }, async (mac) => {
      const { adapter, core } = mac, { follow } = adapter;
      let over = false;
      adapter.conversation = async () => ({ ...NOTHING, runs: [{ id: "r", userMessageId: "m1", status: over ? "cancelled" : "running", activeAttemptId: null }] });
      adapter.follow = ({ threadId }) => (core.launched(threadId), core.spoke(threadId, "part", "I look."));
      adapter.stopTurn = async (turn) => ((over = true), (turn.stopRequested = true), turn.finish("stopped"), true);
      mac.ready();
      await until(() => over);
      adapter.follow = follow;
      await wait(500);
      core.kickAll();
      await until(() => mac.saved().state === "stopped");
      assert.deepEqual([mac.sent, mac.saved().left], [[], ["Second."]]);
    }));
});

test("Stop everything ends his own turn also when a run of the Brain's waits behind it", () =>
  trial({ task: { outcome: "completed" } }, async (mac) => {
    mac.core.runs.get("run_x").journal.add("state", { state: "done" });
    mac.adapter.follow = () => {};
    mac.adapter.stopTurn = async (turn) => (turn.finish("stopped"), true);
    mac.ready();
    await mac.say("His.", "swift-1");
    await mac.say("His next.", "swift-2", "queue");
    await until(() => mac.sent.length === 1);
    mac.next("From the Brain.");
    await wait(50);
    assert.equal((await mac.ask("runner.stop", {})).result.stopped, true);
    assert.deepEqual([mac.adapter.activeByThread.size, mac.state.task("task").queue, mac.saved("run_y").state, mac.sent], [0, [], "stopped", ["His."]]);
  }));

test("words that a working run took aren't said again when only that couldn't be saved", () =>
  trial({ saved: { app: "opening-2", said: [{ key: "k", text: "From him." }] } }, async (mac) => {
    const { adapter } = mac, steered = [], turn = adapter.newTurn("task", "/", "readOnly", "one", "first");
    adapter.activeByThread.set("task", turn);
    adapter.turns.set("one", turn);
    Object.assign(turn, { runId: "run-one", begun: Promise.resolve(), sent: true });
    const rpc = new Proxy({}, { get: () => (request) => request });
    adapter.call = async (go) => go({ rpc, call: async ({ type, text }) => (type === "message.dispatch" ? void steered.push(text) : { runs: [] }) });
    const { journal } = mac.core.runs.get("run_x"), save = journal.save.bind(journal);
    let failed = false;
    journal.save = (change) => {
      if (change.said && !failed) throw ((failed = true), noSpace());
      save(change);
    };
    mac.ready();
    await until(() => journal.saved.said[0].given || journal.saved.said[0].queue);
    assert.deepEqual([failed, steered, journal.saved.said[0].given], [true, ["From him."], true]);
  }));

test("a returning Mac applies the stop for its prior run before delivering any more work", () =>
  trial(unread, async (mac, again) => {
    const reconnect = (host) => {
      host.core.connect("Mac", [], false, false, "opening-2");
      host.core.receive(JSON.stringify({ type: "runner.ready", acked: {}, commands: [
        { command: "old-message", op: "message", run: "run_x", text: "No longer wanted" },
        { command: "stop-old", op: "stop", run: "run_x" },
      ] }), false);
    };
    reconnect(mac);
    await until(() => mac.saved().state === "stopped");
    assert.deepEqual(mac.sent, []);
    assert.equal(mac.saved().said.some((word) => word.key === "old-message"), false);
    mac.core.shut();
    const fresh = await again();
    reconnect(fresh);
    await fresh.rests();
    assert.equal(fresh.saved().state, "stopped");
    assert.deepEqual(fresh.sent, []);
  }));

for (const kind of ["unrelated", "hardlink", "symlink", "foreign", "interrupted", "missing"]) {
  test("ordinary helper startup respects a pending journal path: " + kind, async (t) => {
    const root = mkdtempSync(join(tmpdir(), "remy-startup-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const base = join(root, "base");
    const runId = "run_00000000-0000-4000-8000-000000000001";
    const file = { id: "fil_00000000-0000-4000-8000-000000000002", name: "a.txt", size: 1, type: "text/plain" };
    const journal = Journal.create(join(base, "harness", "runs"), runId, { runId, prompt: "A", ...SPEC, files: [file] });
    const files = join(base, "harness", "files");
    const store = new SentFiles({ root: files, shown: join(base, "userdata", "attachments"), journal: () => journal,
      ask: (part) => queueMicrotask(() => store.got({ ...part, data: "AQ==" })) });
    await store.bring({ runId, work: runId, text: "", files: [file], signal: new AbortController().signal });
    journal.save({ state: "done" });
    assert.ok(journal.saved.localCopies?.[file.id]);
    rmSync(join(files, runId, file.id, file.name));
    const record = join(base, "harness", "runs", runId, "run.json");
    const staged = record + ".next";
    const neighbor = join(root, "neighbor");
    const original = readFileSync(record);
    writeFileSync(neighbor, "keep", { mode: 0o600 });
    const pending = kind === "foreign" ? original.toString().replace(runId, runId.slice(0, -1) + "9") : "keep";
    if (kind === "unrelated" || kind === "foreign") writeFileSync(staged, pending, { mode: 0o600 });
    if (kind === "hardlink") linkSync(neighbor, staged);
    if (kind === "symlink") symlinkSync(neighbor, staged);
    if (kind === "interrupted") writeFileSync(staged, original.subarray(0, 72), { mode: 0o600 });
    const mac = await open(root);
    t.after(() => mac.core.shut());
    if (kind === "interrupted" || kind === "missing") {
      assert.ok(!mac.saved(runId).localCopies && !JSON.parse(readFileSync(record, "utf8")).localCopies);
      assert.equal(existsSync(staged), false);
    } else {
      assert.ok(readFileSync(neighbor, "utf8") === "keep");
      assert.ok(existsSync(staged) && readFileSync(staged, "utf8") === pending);
      assert.ok(original.equals(readFileSync(record)) && mac.saved(runId).localCopies?.[file.id]);
    }
  });
}

test("an older helper shuts down without changing the next helper's record", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "remy-cut-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const mac = await open(root, { task: {} });
  mac.core.host.look = () => ({ threadId: "task", active: true, sent: true });
  const runs = join(root, "base", "harness", "runs");
  Journal.all(runs)[0].save({ app: "opening-2" });
  const record = join(runs, "run_x", "run.json");
  const before = readFileSync(record);
  mac.core.shut();
  assert.ok(readFileSync(record).equals(before));
  assert.equal(existsSync(record + ".next"), false);
});
