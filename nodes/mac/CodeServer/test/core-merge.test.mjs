// A run of the Brain's that only merges: it asks once and merges what he said yes to, whatever comes in between. Driven without T3, Codex or GitHub.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { Journal } from "../src/core/journal.ts";
import { CoreRuns } from "../src/core/runs.ts";
import { ProtocolError } from "../src/protocol.ts";

const cleanup = [];
after(() => cleanup.forEach((run) => run()));

const folder = () => {
  const root = mkdtempSync(join(process.env.REMY_TEST_TMPDIR ?? tmpdir(), "remy-core-merge-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
};
const [WORK, RUN, URL_1] = ["run_work", "run_merge", "https://example.invalid/pull/1"];
const command = (op, more = {}) => ({ command: `${op}-${JSON.stringify(more)}`, op, run: RUN, ...more });
const merge = command("merge", { thread: "thr", url: URL_1, workspace: { id: WORK } });
const yes = command("answer", { request: "q2", yes: true });
const no = command("answer", { request: "q2", yes: false });
const stop = command("stop");
const later = { command: "start-later", op: "start", run: "run_later", thread: "thr", title: "More", text: "More", access: "write", workspace: { id: WORK }, repo: "a/b", project: { repos: [] } };
const OFFER = { commit: "a", base: "main", number: 1, url: URL_1 };
const pull = (state) => ({ url: URL_1, title: "A", state, head: "a" });
const refused = () => new ProtocolError("invalid", "No.", { reason: "changed", detail: "New commits arrived, so nothing was merged." });
const lost = () => new ProtocolError("unavailable", "Offline.", { reason: "offline", detail: "GitHub can't be reached." });
const tick = async () => {
  for (let at = 0; at < 20; at++) await new Promise((done) => setImmediate(done));
};
const until = async (what) => {
  for (let at = 0; at < 1_000 && !what(); at++) await new Promise((done) => setTimeout(done, 10));
  assert.ok(what());
};
const copyOf = ({ root }) => {
  const copy = folder();
  cpSync(root, copy, { recursive: true });
  return copy;
};

/** A task whose work is done, in `root` if a helper left one there. */
const done = (root = folder(), merges = true) => {
  if (Journal.all(root).length === 0) {
    const journal = Journal.create(root, WORK, { runId: WORK, engine: "codex", title: "A", prompt: "A", access: "write", repo: "a/b" });
    journal.add("state", { state: "running" });
    journal.add("state", { state: "done" });
    journal.save({ started: true, counted: true, seen: 2, at: 1 });
  }
  const run = { root, calls: [], sent: [], at: { threadId: "task", active: false, queued: false, sent: false, agents: false, branch: "b", base: "main", outcome: "completed" } };
  run.host = {
    idle() {}, log() {}, parallel: 1, look: (name) => (name === `core:${WORK}` ? { ...run.at } : undefined), had: () => false,
    changes: async () => undefined, usage: async () => undefined,
    propose: async () => void run.calls.push("propose"),
    proposeMerge: async () => (run.calls.push("ask"), { offer: OFFER, question: { title: "Merge pull request #1 into main?", yes: "Merge", details: [{ label: "Commit", value: "a" }] } }),
    merge: async (_, offer, signal, sending) => (sending(), run.calls.push(["merge", offer]), { pull: pull("merged") }),
    mergeOutcome: async () => (run.calls.push("look"), { pull: pull("merged") }),
    next: async (threadId, { text }) => (run.calls.push(text), (run.at.active = true), { threadId, go() {} }),
    stop: async () => (run.calls.push("stop"), true),
  };
  run.core = new CoreRuns({ root, host: run.host, send: (text) => run.sent.push(JSON.parse(text)) });
  run.connect = (merges = true) => run.core.connect("Mac", [], false, merges);
  run.ready = async (...commands) => {
    run.core.receive(JSON.stringify({ type: "runner.ready", runner: "m", acked: { [WORK]: 2 }, commands }), false);
    await tick();
  };
  run.gets = async (one) => {
    run.core.receive(JSON.stringify({ type: "runner.command", command: one }), false);
    await tick();
  };
  run.journal = () => Journal.all(root).find(({ runId }) => runId === RUN);
  run.saved = () => run.journal()?.saved;
  run.told = (kind) => run.journal().owed.filter((event) => event.kind === kind).map(({ data }) => data);
  run.accepts = () => run.sent.filter(({ type }) => type === "runner.accept");
  run.connect(merges);
  cleanup.push(() => run.core.shut());
  return run;
};

test("he asks for it, is asked once, and a yes merges what the question named", async () => {
  const run = done();
  await run.ready();
  assert.deepEqual(run.calls, [], "nothing asks by itself");
  assert.equal(run.sent.find(({ type }) => type === "runner.hello").merges, true);
  await run.gets(merge);
  await run.gets(merge);
  assert.deepEqual(run.calls, ["ask"]);
  const [asked] = run.sent.filter(({ type, run }) => type === "runner.report" && run === RUN).flatMap(({ reports }) => reports).filter(({ type }) => type === "request");
  assert.deepEqual([asked.key, asked.kind, asked.yes, asked.details], ["q2", "approval", "Merge", [{ label: "Commit", value: "a" }]]);
  await run.gets(yes);
  await run.gets(yes);
  assert.deepEqual(run.calls, ["ask", ["merge", OFFER]]);
  assert.equal(run.saved().state, "done");
  assert.deepEqual(run.told("pull").map(({ state }) => state), ["merged"]);
  assert.deepEqual(run.told("step").map(({ title }) => title), ["Merged into main"]);
});

test("a no, a Stop, his next words and moves of his own each end the question, and an older yes does nothing", async () => {
  for (const [end, state] of [
    [(run) => run.gets(no), "done"],
    [(run) => run.gets(stop), "stopped"],
    [(run) => run.gets(later), "stopped"],
    [async (run) => run.core.moving("task"), "stopped"],
  ]) {
    const run = done();
    await run.ready(merge);
    await end(run);
    await run.gets(yes);
    assert.equal(run.saved().state, state);
    assert.deepEqual(run.told("answered"), [{ requestId: `${RUN}.2` }]);
    assert.ok(!run.calls.some((call) => call[0] === "merge" || call === "stop"), "nothing is merged, and the task itself isn't stopped");
  }
});

test("a start that the Brain sends again takes no question back", async () => {
  const run = done();
  await run.ready(merge);
  await run.gets({ ...later, run: WORK, workspace: undefined });
  assert.equal(run.saved().merge.state, "asked");
});

test("words, an answer to something else, or other work are never a yes", async () => {
  const run = done();
  await run.ready(merge);
  await run.gets(command("message", { text: "Yes, merge it" }));
  await run.gets(command("answer", { request: "q1", yes: true }));
  await run.gets(command("answer", { request: "q2", answers: { 1: ["Merge"] } }));
  assert.deepEqual(run.calls, ["ask"]);
  assert.equal(run.saved().merge.state, "asked");
  assert.ok(run.accepts().find(({ command }) => command.startsWith("message")).error);
});

test("turned off, it asks and merges nothing, and takes back what it asked", async () => {
  const off = done(undefined, false);
  assert.equal(off.sent.find(({ type }) => type === "runner.hello").merges, undefined);
  await off.ready(merge);
  assert.match(off.accepts()[0].error, /may not merge from this computer/);
  assert.equal(off.saved(), undefined);

  const run = done();
  await run.ready(merge);
  run.connect(false);
  await run.ready(yes);
  assert.deepEqual(run.calls, ["ask"]);
  assert.equal(run.saved().state, "failed");
  assert.match(run.told("state").at(-1).reason, /may not merge from this computer any more, so nothing was merged/);

  const going = done();
  going.host.merge = (_, offer, signal) => new Promise((_yes, no) => signal.addEventListener("abort", () => no(signal.reason), { once: true }));
  await going.ready(merge);
  await going.gets(yes);
  going.connect(false);
  await tick();
  assert.match(going.told("state").at(-1).reason, /nothing was merged/);
});

test("what can't be merged ends with the reason and is never asked again by itself", async () => {
  for (const [state, why, ended] of [["open", "This pull request conflicts with main.", "failed"], ["merged", undefined, "done"]]) {
    const run = done();
    run.host.proposeMerge = async () => (run.calls.push("ask"), { pull: pull(state), ...(why && { why }) });
    await run.ready(merge);
    assert.deepEqual([run.calls, run.saved().state, run.told("state").at(-1).reason, run.told("request")], [["ask"], ended, why, []]);
    assert.deepEqual(run.told("pull").map(({ state }) => state), [state]);
  }
  const moved = done();
  moved.host.merge = async () => (moved.calls.push("merge"), { pull: pull("open"), why: "New commits arrived, so nothing was merged." });
  await moved.ready(merge);
  await moved.gets(yes);
  assert.deepEqual([moved.calls, moved.saved().state, moved.told("state").at(-1).reason], [["ask", "merge"], "failed", "New commits arrived, so nothing was merged."]);

  const busy = done();
  busy.at.active = true;
  await busy.ready(merge);
  assert.deepEqual([busy.calls, busy.saved().state], [[], "failed"]);
});

test("the question and his yes outlive a lost link and a helper that is killed, and one yes merges once", async () => {
  const run = done();
  await run.ready(merge);
  run.core.disconnect();
  run.connect();
  await run.ready(merge);
  assert.deepEqual(run.calls, ["ask"]);
  const next = done(copyOf(run));
  await next.ready(merge);
  assert.deepEqual([next.calls, next.saved().merge.state], [[], "asked"]);

  const left = [];
  const { save, add } = Journal.prototype;
  Journal.prototype.save = function (change) {
    save.call(this, change);
    if (this.saved.merge?.state === "yes") left.push(copyOf(next));
  };
  Journal.prototype.add = function (...event) {
    const added = add.apply(this, event);
    if (this.saved.merge?.state === "yes") left.push(copyOf(next));
    return added;
  };
  try {
    await next.gets(yes);
  } finally {
    Object.assign(Journal.prototype, { save, add });
  }
  assert.equal(next.saved().state, "done");
  assert.ok(left.length >= 5);
  const states = left.map((copy) => Journal.all(copy).find(({ runId }) => runId === RUN).saved.merge);
  assert.ok(states.some(({ sent, came }) => !sent && !came) && states.some(({ sent, came }) => sent && !came) && states.some(({ came }) => came));
  for (const copy of left) {
    const last = done(copy);
    await last.ready(yes);
    assert.deepEqual([last.saved().state, last.told("pull").length, last.told("step").length, last.told("state").length], ["done", 1, 1, 2]);
    const { sent, came } = states[left.indexOf(copy)];
    assert.deepEqual(last.calls, came ? [] : sent ? ["look"] : [["merge", OFFER]], "it goes out only when it can't have before");
  }
});

/** Runs `what` and keeps what a helper killed right after each write of the merge would leave. */
const killed = async (run, what) => {
  const left = [];
  const { save, add } = Journal.prototype;
  for (const [name, write] of Object.entries({ save, add })) Journal.prototype[name] = function (...given) {
    const made = write.apply(this, given);
    if (this.runId === RUN) left.push(copyOf(run));
    return made;
  };
  try {
    await what();
  } finally {
    Object.assign(Journal.prototype, { save, add });
  }
  return left;
};

test("a refusal that was told stays one, whatever changes before the next helper", async () => {
  const run = done();
  run.host.merge = async () => ({ pull: pull("open"), why: "The check build has failed since, so nothing was merged." });
  await run.ready(merge);
  const left = (await killed(run, () => run.gets(yes))).filter((root) => Journal.all(root).find(({ runId }) => runId === RUN).told.has("pull"));
  assert.ok(left.length > 0);
  for (const root of left) {
    const next = done(root);
    await next.ready();
    assert.deepEqual([next.calls, next.saved().state, next.told("state").at(-1).reason, next.told("pull").length], [[], "failed", "The check build has failed since, so nothing was merged.", 1]);
  }
});

test("once it may have gone out, the next helper only looks, and a Stop never says that nothing happened", async () => {
  const out = async () => {
    const run = done();
    run.host.merge = (_, offer, signal, sending) => (sending(), new Promise(() => {}));
    await run.ready(merge);
    await run.gets(yes);
    assert.equal(run.saved().merge.sent, true);
    return copyOf(run);
  };
  const looks = done(await out());
  let shown = 0;
  looks.host.mergeOutcome = async () => (looks.calls.push("look"), shown++ ? { pull: pull("merged") } : undefined);
  await looks.ready();
  await until(() => looks.saved().state === "done");
  assert.deepEqual(looks.calls, ["look", "look"], "it isn't sent again while GitHub still shows it open");

  const stopped = done(await out());
  stopped.host.mergeOutcome = () => new Promise(() => {});
  await stopped.ready(stop);
  assert.deepEqual([stopped.saved().state, stopped.calls], ["failed", []]);
  assert.match(stopped.told("state").at(-1).reason, /may be merged already/);

  const root = await out();
  Journal.all(root).find(({ runId }) => runId === RUN).save({ stopping: true });
  const stopping = done(root);
  await stopping.ready();
  assert.match(stopping.told("state").at(-1).reason, /may be merged already/);

  const often = done(await out());
  often.journal().save({ merge: { ...often.saved().merge, tries: 8 } });
  const last = done(copyOf(often));
  await last.ready();
  assert.deepEqual([last.calls, last.saved().state], [[], "failed"]);
  assert.match(last.told("state").at(-1).reason, /may be merged already/);
});

test("a merge goes on when only publishing is turned off", async () => {
  const run = done();
  run.core.connect("Mac", [], true, true);
  let finish;
  run.host.merge = (_, offer, signal) => new Promise((yes, no) => {
    finish = () => yes({ pull: pull("merged") });
    signal.addEventListener("abort", () => no(signal.reason), { once: true });
  });
  await run.ready(merge);
  await run.gets(yes);
  run.core.connect("Mac", [], false, true);
  await run.ready();
  finish();
  await tick();
  assert.equal(run.saved().state, "done");
});

test("a lost answer is looked up again, and what can't be known is said so", async () => {
  const run = done();
  run.host.merge = async (_, offer, signal, sending) => {
    run.calls.push("merge");
    sending();
    throw lost();
  };
  await run.ready(merge);
  await run.gets(yes);
  assert.equal(run.saved().state, "running");
  await until(() => run.saved().state === "done");
  assert.deepEqual(run.calls, ["ask", "merge", "look"]);

  // GitHub answered, so that one didn't merge anything and it may go out again.
  const slowed = done();
  slowed.host.merge = async (_, offer, signal, sending) => {
    slowed.calls.push("merge");
    sending();
    if (slowed.calls.length > 2) return { pull: pull("merged") };
    throw new ProtocolError("unavailable", "Slow down.", { reason: "rateLimited", detail: "GitHub asked Remy to slow down." });
  };
  await slowed.ready(merge);
  await slowed.gets(yes);
  await until(() => slowed.saved().state === "done");
  assert.deepEqual(slowed.calls, ["ask", "merge", "merge"]);

  // Stopped while nobody knows whether it went through.
  const stopped = done();
  stopped.host.merge = async (_, offer, signal, sending) => {
    signal.throwIfAborted();
    sending();
    throw lost();
  };
  await stopped.ready(merge);
  await stopped.gets(yes);
  await stopped.gets(stop);
  assert.match(stopped.told("state").at(-1).reason, /may be merged already/);

  // Stopped before anything went out.
  const early = done();
  early.host.merge = (_, offer, signal) => new Promise((_yes, no) => signal.addEventListener("abort", () => no(signal.reason), { once: true }));
  await early.ready(merge);
  await early.gets(yes);
  await early.gets(stop);
  assert.deepEqual([early.saved().state, early.told("step")], ["stopped", []]);

  const sure = done();
  sure.host.merge = async (_, offer, signal, sending) => (sending(), Promise.reject(refused()));
  await sure.ready(merge);
  await sure.gets(yes);
  assert.equal(sure.told("state").at(-1).reason, "New commits arrived, so nothing was merged.");
});

test("a yes from before his next words still merges that commit, and the new work waits for it", async () => {
  const run = done();
  let finish;
  run.host.merge = () => new Promise((yes) => (finish = () => yes({ pull: pull("merged") })));
  await run.ready(merge);
  await run.gets(yes);
  await run.gets(later);
  assert.deepEqual(run.calls, ["ask"]);
  finish();
  await tick();
  assert.equal(run.saved().state, "done");
  assert.deepEqual(run.calls, ["ask", "More"]);
});
