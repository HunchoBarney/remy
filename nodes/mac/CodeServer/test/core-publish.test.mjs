// What a run does with his answer to its question whether to publish, whatever comes in between. Driven without T3, Codex or GitHub.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { Journal } from "../src/core/journal.ts";
import { CoreRuns } from "../src/core/runs.ts";
import { failedOf } from "../src/core/words.ts";
import { Children } from "../src/harness/children.ts";
import { ProtocolError } from "../src/protocol.ts";

const cleanup = [];
after(() => cleanup.reverse().forEach((run) => run()));

const folder = () => {
  const root = mkdtempSync(join(process.env.REMY_TEST_TMPDIR ?? tmpdir(), "remy-core-publish-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
};
const RUN = "run_x";
const command = (op, more = {}) => ({ command: `${op}-${JSON.stringify(more)}`, op, run: RUN, ...more });
const words = command("message", { text: "One more thing" });
const yes = command("answer", { request: "q2", yes: true });
const no = command("answer", { request: "q2", yes: false });
const stop = command("stop");
const PULL = { url: "https://example.invalid/pull/1", title: "A", state: "open", head: "a" };
const lost = () => new ProtocolError("unavailable", "Offline.", { reason: "offline", sent: true, detail: "It may be on GitHub already." });
const refused = () => new ProtocolError("invalid", "No.", { reason: "pullRequestRefused", detail: "GitHub refused this pull request." });
const tick = async () => {
  for (let at = 0; at < 20; at++) await new Promise((done) => setImmediate(done));
};
const until = async (what) => {
  for (let at = 0; at < 1_000 && !what(); at++) await new Promise((done) => setTimeout(done, 10));
  assert.ok(what());
};

/** A run that asked him, in `root` if a helper left one there. */
const asking = (root = folder()) => {
  if (Journal.all(root).length === 0) {
    const journal = Journal.create(root, RUN, { runId: RUN, engine: "codex", title: "A", prompt: "A", access: "write", repo: "a/b" });
    journal.add("state", { state: "running" });
    journal.add("request", { title: "Publish?", yes: "Publish", details: [{ label: "Changes", value: "Not tested" }] });
    journal.save({ started: true, publish: { state: "asked", seq: 2, offer: { commit: "a" }, mark: "a", tests: "Not tested" } });
  }
  const run = { root, calls: [], sent: [], live: true, at: { threadId: "task", active: false, queued: false, sent: false, agents: false, branch: "b", base: "main", outcome: "completed" } };
  run.changes = { mark: "a", tests: "Not tested", files: 1, additions: 1, deletions: 0 };
  run.host = {
    idle() {}, log() {}, parallel: 1, look: () => ({ ...run.at }), had: () => false,
    changes: async () => run.changes,
    usage: async () => undefined,
    propose: async () => void run.calls.push("propose"),
    publish: async () => (run.calls.push("publish"), { pull: PULL }),
    next: async (threadId, { text }) => (run.calls.push(text), (run.at.active = true), { threadId, go() {} }),
    stop: async () => true,
  };
  run.core = new CoreRuns({ root, host: run.host, send: (text) => run.sent.push(JSON.parse(text)) });
  run.connect = (publish = true) => run.core.connect("Mac", [], publish);
  run.ready = async (...commands) => {
    run.core.receive(JSON.stringify({ type: "runner.ready", runner: "m", acked: { [RUN]: 2 }, commands, live: run.live }), false);
    await tick();
  };
  run.gets = async (one) => {
    run.core.receive(JSON.stringify({ type: "runner.command", command: one }), false);
    await tick();
  };
  run.saved = () => Journal.all(root)[0].saved;
  run.told = (kind) => {
    const all = Journal.all(root)[0].owed;
    return all.filter((event) => event.kind === kind).map(({ data }) => data);
  };
  run.finish = () => (run.at.active = false, run.core.ended("task"), tick());
  run.connect();
  cleanup.push(() => run.core.shut());
  return run;
};

test("a plan's completion journals the final checkout even without a diff or publishing", async () => {
  const root = folder();
  const journal = Journal.create(root, RUN, { runId: RUN, engine: "codex", title: "A", prompt: "A", access: "read", reportCheckout: true });
  journal.add("state", { state: "running" });
  journal.save({ started: true });
  const run = asking(root);
  run.changes = undefined;
  const checkout = { folder: "f1", head: "a".repeat(40) };
  run.host.checkout = async (thread) => thread === "task" ? checkout : undefined;
  run.core.receive(JSON.stringify({ type: "runner.ready", runner: "m", acked: {}, commands: [] }), false);
  await until(() => run.saved().state === "done");
  const done = { state: "done", checkout: { ...checkout, workspace: RUN } };
  assert.deepEqual(run.told("state").at(-1), done);
  assert.deepEqual(run.sent.flatMap((frame) => frame.reports ?? []).at(-1), { type: "state", ...done });
  assert.deepEqual(run.calls, []);
});

test("a run that hasn't begun tells why it waits and its place in line, and one that works doesn't", async () => {
  const root = folder();
  const journal = Journal.create(root, RUN, { runId: RUN, engine: "codex", title: "A", prompt: "A", access: "write", repo: "a/b" });
  journal.save({ started: true, state: "queued" });
  const run = asking(root);
  const queued = (position, why) => run.core.heard("task", "turn.queued", { turnId: "one", position, ...(why && { why }) });
  run.at.active = true;
  run.core.receive(JSON.stringify({ type: "runner.ready", runner: "m", acked: {}, commands: [] }), false);
  await tick();
  queued(1, "memory");
  queued(12, "limit");
  queued(0);
  assert.deepEqual(run.told("waiting"), [{ reason: "This Mac is low on memory · 1st in line" }, { reason: "Other tasks are running · 12th in line" }, {}]);

  const works = asking();
  await works.ready();
  works.core.heard("task", "turn.queued", { turnId: "two", position: 1, why: "memory" });
  assert.deepEqual(works.told("waiting"), []);
});

test("his words, or a turn of his own, take the question back before an older yes counts", async () => {
  const run = asking();
  await run.ready(words, yes);
  assert.deepEqual(run.calls, ["One more thing"]);
  assert.deepEqual(run.told("answered"), [{ requestId: `${RUN}.2` }]);

  const own = asking();
  await own.ready();
  own.core.moving("task");
  own.at.active = true;
  await own.gets(yes);
  own.core.moved("task");
  await tick();
  assert.deepEqual(own.calls, []);
  await own.finish();
  assert.deepEqual(own.calls, ["propose"], "he is asked about what is there now");

  const unseen = asking();
  await unseen.ready();
  unseen.at.active = true;
  await unseen.gets(yes);
  assert.deepEqual(unseen.calls, []);
  assert.equal(unseen.saved().publish, undefined);
});

test("what couldn't be published doesn't end a run that goes on with something newer", async () => {
  const run = asking();
  let fail;
  run.host.publish = () => new Promise((_, no) => (fail = no));
  await run.ready(yes);
  run.at.active = true;
  fail(refused());
  await tick();
  assert.equal(run.saved().state, "running");
  assert.deepEqual(run.told("step").map(({ title, ok }) => ({ title, ok })), [{ title: "GitHub refused this pull request.", ok: false }]);
  await run.finish();
  assert.deepEqual(run.calls, ["propose"]);
  assert.equal(run.saved().state, "done");
});

test("whenever its helper is killed, what became of his yes is told once and the same", async () => {
  for (const [how, publish] of [["done", async () => ({ pull: PULL })], ["failed", async () => Promise.reject(refused())], ["failed", async () => ({ pull: PULL, why: "It has another commit." })]]) {
    const run = asking();
    run.host.publish = publish;
    const left = [];
    const { save, add } = Journal.prototype;
    const keep = () => {
      const copy = folder();
      cpSync(run.root, copy, { recursive: true });
      left.push(copy);
    };
    Journal.prototype.save = function (change) {
      save.call(this, change);
      if (this.saved.publish?.state !== "asked") keep();
    };
    Journal.prototype.add = function (...event) {
      const added = add.apply(this, event);
      if (this.saved.publish?.state !== "asked") keep();
      return added;
    };
    try {
      await run.ready(yes);
    } finally {
      Object.assign(Journal.prototype, { save, add });
    }
    const outcome = ({ saved, told }) => ({ state: saved().state, reason: told("state").at(-1).reason, pulls: told("pull").length, steps: told("step").length });
    const expected = outcome(run);
    assert.equal(expected.state, how);
    assert.ok(left.length >= 5);
    for (const copy of left) {
      const next = asking(copy);
      // Once its outcome is known, GitHub isn't asked again.
      next.host.publish = async () => (next.calls.push("publish"), publish());
      const known = !["yes", undefined].includes(next.saved().publish?.state);
      await next.ready();
      assert.deepEqual(outcome(next), expected);
      if (known) assert.deepEqual(next.calls, []);
    }
  }
});

test("a lost answer is tried again, also by the next helper, until his words wait", async () => {
  const run = asking();
  run.host.publish = async () => {
    run.calls.push("publish");
    if (run.calls.length === 1) throw lost();
    return { pull: PULL };
  };
  await run.ready(yes);
  assert.equal(run.saved().state, "running");
  assert.equal(run.saved().publish.state, "yes");
  const next = asking((() => {
    const copy = folder();
    cpSync(run.root, copy, { recursive: true });
    return copy;
  })());
  await next.ready();
  assert.deepEqual([next.calls, next.saved().state], [["publish"], "done"]);
  await until(() => run.saved().state === "done");
  assert.deepEqual(run.calls, ["publish", "publish"]);
  assert.equal(run.told("pull").length, 1);

  const spoken = asking();
  spoken.host.publish = async () => Promise.reject(lost());
  await spoken.ready(yes);
  await spoken.gets(words);
  assert.deepEqual(spoken.calls, ["One more thing"]);
  assert.deepEqual(spoken.told("step").map(({ title }) => title), ["It may be on GitHub already."]);
  assert.equal(spoken.saved().state, "running");
});

test("turned off, it stops what is being published and says so", async () => {
  const run = asking();
  let signal;
  run.host.publish = (_, offer, given) => new Promise((_yes, no) => given.addEventListener("abort", () => no(given.reason), { once: !!(signal = given) }));
  await run.ready(yes);
  run.connect(false);
  assert.ok(signal.aborted);
  await run.ready();
  assert.equal(run.saved().state, "failed");
  assert.match(run.told("state").at(-1).reason, /may not publish from this computer any more, so nothing was published/);

  const looking = asking();
  looking.changes = { ...looking.changes, mark: "b" };
  let left;
  looking.host.propose = (_, input, given) => new Promise((_yes, no) => given.addEventListener("abort", () => no((left = given.reason)), { once: true }));
  await looking.ready();
  looking.connect(false);
  await looking.ready();
  assert.ok(left);
  assert.equal(looking.saved().state, "done");
});

test("a Stop says what may have gone out already, and is quiet when nothing had", async () => {
  for (const [error, steps] of [[undefined, []], [new ProtocolError("stale", "Stopped.", { reason: "stopped", sent: true, detail: "Stopped while publishing. b is on GitHub." }), ["Stopped while publishing. b is on GitHub."]]]) {
    const run = asking();
    run.host.publish = (_, offer, signal) => new Promise((_yes, no) => signal.addEventListener("abort", () => no(error ?? signal.reason), { once: true }));
    await run.ready(yes);
    await run.gets(stop);
    assert.equal(run.saved().state, "stopped");
    assert.deepEqual(run.told("step").map(({ title }) => title), steps);
  }

  // One that reached a run whose helper was killed over it.
  const run = asking();
  run.host.publish = () => new Promise(() => {});
  await run.ready(yes);
  const copy = folder();
  cpSync(run.root, copy, { recursive: true });
  const next = asking(copy);
  await next.ready(stop);
  assert.equal(next.saved().state, "stopped");
  assert.deepEqual(next.calls, []);
  assert.match(next.told("step")[0].title, /may be on GitHub already/);
});

test("he is asked again once his tests say something else, and a no stays one", async () => {
  const run = asking();
  await run.ready();
  assert.deepEqual(run.calls, []);
  run.changes = { ...run.changes, tests: "Tests failed" };
  await run.core.changed("task");
  await tick();
  assert.deepEqual(run.calls, ["propose"]);
  assert.equal(run.told("answered").length, 1);

  const refusal = asking();
  await refusal.ready(no, yes);
  assert.deepEqual(refusal.calls, []);
  assert.equal(refusal.saved().state, "done");

  // Work that took everything back can still have to be published.
  const undone = asking();
  undone.changes = { mark: "", tests: "", files: 0, additions: 0, deletions: 0 };
  await undone.ready();
  assert.deepEqual(undone.calls, ["propose"]);
});

test("his words take the question back in the same write that keeps them", async () => {
  const run = asking();
  const copy = folder();
  const { save } = Journal.prototype;
  Journal.prototype.save = function (change) {
    save.call(this, change);
    if (change.said && !change.said[0].given) cpSync(run.root, copy, { recursive: true });
  };
  try {
    await run.ready(words);
  } finally {
    Journal.prototype.save = save;
  }
  const next = asking(copy);
  await next.ready(words, yes);
  assert.deepEqual(next.calls, ["One more thing"]);
});

test("a turn of his that is over before his older yes is dealt with gets its own question", async () => {
  for (const [settle, steps] of [[(done) => done({ pull: PULL }), 0], [(_, no) => no(refused()), 1]]) {
    const run = asking();
    let over;
    run.host.publish = () => new Promise((done, no) => (over = () => settle(done, no)));
    let asked;
    run.host.propose = async () => (run.calls.push("propose"), asked = { offer: { commit: "b" }, question: { title: "Publish?", yes: "Publish", details: [] }, mark: "b", tests: "Not tested" });
    await run.ready(yes);
    run.core.moving("task");
    run.at.active = true;
    run.core.moved("task");
    await tick();
    run.changes = { ...run.changes, mark: "b" };
    await run.finish();
    over();
    await tick();
    assert.ok(asked);
    assert.deepEqual([run.saved().state, run.saved().publish.state, run.saved().publish.offer], ["running", "asked", { commit: "b" }]);
    assert.equal(run.told("step").length, steps);
  }
});

test("a yes that comes while his failed tests are being counted doesn't publish", async () => {
  const run = asking();
  await run.ready();
  let release;
  const counted = new Promise((done) => (release = done));
  run.host.changes = async () => (await counted, { ...run.changes, tests: "Tests failed" });
  const changed = run.core.changed("task");
  await tick();
  await run.gets(yes);
  assert.deepEqual(run.calls, []);
  release();
  await changed;
  await tick();
  assert.deepEqual(run.calls, ["propose"]);
});

/** From here on what its task changed can't be read. */
const unreadable = (run) => {
  run.reads = 0;
  run.host.changes = async () => {
    run.reads++;
    throw new Error("Git failed.");
  };
};
/** It ended without publishing, and says why. */
const refusedFor = (run) => {
  assert.deepEqual(run.calls, []);
  assert.equal(run.saved().state, "failed");
  assert.match(run.told("state").at(-1).reason, /couldn't check .* nothing was published/);
};

test("a yes that comes while his tests are being counted doesn't publish when that fails, nor with the next helper", async () => {
  // His yes comes while the tests he ran again are being counted, and that fails.
  const during = asking();
  await during.ready();
  let release;
  const held = new Promise((done) => (release = done));
  during.host.changes = async () => (await held, Promise.reject(new Error("Git failed.")));
  const changed = during.core.changed("task");
  await tick();
  await during.gets(yes);
  assert.equal(during.saved().publish.check, true);
  const copy = folder();
  cpSync(during.root, copy, { recursive: true });
  release();
  await changed;
  await tick();
  refusedFor(during);

  // The next helper has that yes too.
  const next = asking(copy);
  unreadable(next);
  await next.ready();
  refusedFor(next);
  assert.ok(next.reads <= 2, "it isn't read over and over");
});

test("a question that couldn't be compared stays, says so once, and a yes to it is compared first", async () => {
  for (const [now, calls] of [[undefined, []], [{ tests: "Tests failed" }, ["propose"]], [{}, ["publish"]]]) {
    const open = asking();
    await open.ready();
    unreadable(open);
    await open.core.changed("task");
    await open.core.changed("task");
    await tick();
    const { reads } = open;
    await tick();
    assert.equal(open.reads, reads, "it isn't read over and over");
    assert.deepEqual([open.calls, open.saved().publish.state], [[], "asked"]);
    assert.equal(open.told("step").filter(({ title }) => /couldn't check/.test(title)).length, 1);
    if (now) open.host.changes = async () => ({ ...open.changes, ...now });
    await open.gets(yes);
    if (now) assert.deepEqual(open.calls, calls);
    else refusedFor(open);
  }
});

test("what may have gone out already is followed up, also when the changes can't be read", async () => {
  const root = folder();
  asking(root).core.shut();
  const [journal] = Journal.all(root);
  journal.save({ publish: { ...journal.saved.publish, state: "yes", sent: true, tries: 1 } });
  const sent = asking(root);
  unreadable(sent);
  await sent.ready();
  assert.deepEqual([sent.calls, sent.saved().state], [["publish"], "done"]);
});

test("while the link is gone nothing more is sent, and no helper tries it forever", async () => {
  const run = asking();
  run.host.publish = async () => {
    run.calls.push("publish");
    throw lost();
  };
  await run.ready(yes);
  run.core.disconnect();
  await new Promise((done) => setTimeout(done, 2_000));
  assert.deepEqual(run.calls, ["publish"]);
  assert.equal(run.saved().publish.tries, 1);
  run.host.publish = async () => (run.calls.push("publish"), { pull: PULL });
  run.connect();
  await run.ready();
  await until(() => run.saved().state === "done");
  assert.deepEqual(run.calls, ["publish", "publish"]);

  for (const [tries, calls] of [[7, ["publish"]], [8, []]]) {
    const root = folder();
    const first = asking(root);
    first.core.shut();
    const [journal] = Journal.all(root);
    journal.save({ publish: { ...journal.saved.publish, state: "yes", sent: true, tries } });
    const next = asking(root);
    next.host.publish = async () => {
      next.calls.push("publish");
      throw lost();
    };
    await next.ready();
    assert.deepEqual(next.calls, calls);
    assert.equal(next.saved().state, "failed");
    assert.match(next.told("state").at(-1).reason, /may be on GitHub already/);
  }
});

/** A run that Remy's closing cut off, as the next opening finds it. */
const closed = (saved, at) => {
  const root = folder();
  const journal = Journal.create(root, RUN, { runId: RUN, engine: "codex", title: "A", prompt: "A", access: "write", repo: "a/b" });
  journal.add("state", { state: "running" });
  journal.save({ started: true, app: "opening-1", ...saved });
  const run = asking(root);
  Object.assign(run.at, { outcome: undefined }, at);
  run.connect = () => run.core.connect("Mac", [], true, false, "opening-2");
  run.connect();
  run.host.unread = async () => [{ turnId: "one", text: "Unread" }, { turnId: "two", text: "Go on." }];
  run.host.take = (_, turnIds) => run.calls.push(turnIds);
  return run;
};

test("a run that Remy's closing cut off isn't ended while the engine can't say what the agent read", async () => {
  const run = closed({ cut: true }, { sent: true });
  const { unread } = run.host;
  run.host.unread = async () => {
    throw new ProtocolError("unavailable", "Gone.");
  };
  await run.ready();
  assert.deepEqual([run.saved().state, run.calls], ["running", []]);
  run.host.unread = unread;
  await run.gets(command("diff"));
  assert.deepEqual([run.saved().state, run.saved().left, run.calls], ["stopped", ["Unread"], [["one", "two"]]]);
});

test("words a helper had set aside before it died are taken from the task by the next one", async () => {
  const run = closed({ cut: true, left: ["Unread"], taken: ["one"] });
  await run.ready();
  assert.deepEqual([run.saved().state, run.saved().left, run.calls], ["stopped", ["Unread"], [["one"]]]);
});

test("the Brain knows that a run took his words before it hears that closing cut that run off", async () => {
  const again = command("message", { text: "One more thing" });
  const run = closed({ cut: true, said: [{ key: again.command, text: again.text }] });
  const heard = () => run.sent.flatMap(({ type, reports }) => (reports ?? [{ type }]).map((report) => report.state ?? report.type)).filter((what) => what === "runner.accept" || what === "stopped");
  await run.ready(again);
  assert.deepEqual([run.saved().state, run.saved().left.at(-1)], ["stopped", "One more thing"]);
  assert.deepEqual(heard(), ["runner.accept"]);
  await run.ready();
  assert.deepEqual(heard(), ["runner.accept", "stopped"]);
});

test("a run whose agents were cut off is stopped, not done", async () => {
  const lost = closed({}, { outcome: "completed", lost: true });
  await lost.ready();
  assert.equal(lost.saved().state, "stopped");

  const alone = closed({ app: "opening-2" }, { outcome: "completed", lost: true });
  await alone.ready();
  assert.deepEqual([alone.saved().state, alone.calls], ["running", ["Go on."]], "it goes on when only the helper died");

  const works = closed({}, { outcome: "completed", agents: true });
  await works.ready();
  works.core.shut();
  assert.equal(works.saved().cut, true);
  works.at.agents = false;

  const saved = (status) => new Children({ state: { children: () => [["child", { status }]] } });
  assert.deepEqual(["running", "waiting", "completed", "stopped"].map((status) => saved(status).lost("task")), [true, true, false, false]);
});

test("what Codex says about its limit is shown without the engine's own line", () => {
  assert.equal(failedOf("failed", "The provider rate-limited the request and the retry timed out.\nToo many requests. Try again in 20 minutes.", undefined), "Too many requests. Try again in 20 minutes.");
  assert.match(failedOf("failed", "Provider turn failed.", undefined), /^Codex stopped unexpectedly/);
});

/** A run that works, and what the Brain was sent of the message its agent is writing. */
const writing = async (root) => {
  const run = asking(root);
  await run.ready();
  Object.assign(run.at, { active: true, sent: true });
  run.core.launched("task");
  run.write = (id, text, turnId = "one") => run.core.heard("task", "turn.delta", { turnId, id, text });
  run.shown = () => run.sent.filter(({ type }) => type === "runner.live").map(({ from, text }) => [from, text]);
  run.texts = () => run.told("text").map(({ text }) => text);
  return run;
};
const pause = () => new Promise((done) => setTimeout(done, 400));

test("the Brain gets a message while it is written, a few words at once and each saying where it belongs", async () => {
  const run = await writing();
  for (const word of ["It’s ", "in ", "the "]) run.write("m1", word);
  assert.deepEqual(run.shown(), []);
  await pause();
  assert.deepEqual(run.shown(), [[0, "It’s in the "]]);
  run.write("m1", "login");
  await pause();
  assert.deepEqual(run.shown().slice(1), [[12, "login"]]);

  run.core.disconnect();
  run.write("m1", " form");
  await pause();
  assert.equal(run.shown().length, 2, "nothing goes out while the link is gone");
  run.connect();
  await run.ready();
  assert.deepEqual(run.shown().slice(2), [[0, "It’s in the login form"]], "after that the Brain gets all of it");

  run.core.spoke("task", "m1", "It’s in the login form.");
  run.write("m1", ".");
  await pause();
  assert.equal(run.shown().length, 3, "a finished one is told whole, and only once");
  run.write("m2", "Never");
  await pause();
  run.core.spoke("task", "m2", "");
  assert.deepEqual(run.shown().slice(3), [[0, "Never"], [0, ""]], "one that Codex takes back goes");
  assert.deepEqual(run.texts(), ["It’s in the login form."]);

  const long = `${"a".repeat(15_999)}😀${"b".repeat(60_000)}`;
  run.write("m3", long);
  await pause();
  const parts = run.shown().slice(5);
  assert.ok(parts.every(([, text]) => text.length <= 16_000 && text.isWellFormed()));
  assert.equal(parts.map(([, text]) => text).join(""), long.slice(0, 64_000));
  assert.deepEqual(parts.map(([from]) => from), parts.map((_, at) => parts.slice(0, at).reduce((sum, [, text]) => sum + text.length, 0)));
});

test("only what the agent says to him is shown while it is written, never a file, a diff or what a command printed", async () => {
  const run = await writing();
  const secret = "SECRET=1";
  const heard = (event, params) => run.core.heard("task", event, { turnId: "one", ...params });
  heard("turn.output", { id: "c1:output", text: secret });
  heard("turn.diff", { text: secret });
  heard("turn.correction", { id: "m1", text: secret });
  run.write("m1", "Done");
  await pause();
  assert.deepEqual(run.shown(), [[0, "Done"]]);
  assert.doesNotMatch(JSON.stringify([run.sent, run.saved()]), /SECRET/);
});

test("what the agent had written of a message stays, whatever ends it", async () => {
  const finished = (outcome) => (run) => run.core.heard("task", "turn.finished", { turnId: "one", outcome });
  const ways = { "his Stop": (run) => run.gets(stop), "a Stop of its turn": finished("stopped"), "a failure": finished("failed") };
  for (const [what, end] of Object.entries(ways)) {
    const run = await writing();
    run.write("m1", "It’s in the ");
    run.write("m2", " ");
    await end(run);
    await tick();
    assert.deepEqual(run.texts(), ["It’s in the "], what);
    assert.equal(run.saved().writing, undefined, what);
  }

  const killed = await writing();
  killed.write("m1", "It’s in the ");
  await pause();
  killed.write("m1", "login");
  assert.deepEqual(killed.saved().writing, [{ id: "m1", text: "It’s in the " }]);
  const next = await writing(killed.root);
  assert.deepEqual(next.texts(), ["It’s in the "], "and the next helper tells it when this one is killed");
  assert.equal((await writing(killed.root)).texts().length, 1);
});

test("a message whose turn lost the engine is told whole once the task takes that turn up again", async () => {
  const lost = async () => {
    const run = await writing();
    run.write("m1", "It’s in the ");
    await pause();
    run.core.heard("task", "turn.finished", { turnId: "one", outcome: "crashed" });
    assert.deepEqual(run.texts(), []);
    assert.equal(run.saved().writing.length, 1);
    return run;
  };
  const same = await lost();
  same.core.launched("task", true);
  same.write("m1", "It’s in the login", "two");
  await pause();
  same.write("m1", " form", "two");
  await pause();
  assert.deepEqual(same.shown().slice(1), [[0, "It’s in the login"], [17, " form"]]);
  same.core.spoke("task", "m1", "It’s in the login form.");
  await same.finish();
  assert.deepEqual(same.texts(), ["It’s in the login form."]);

  const killed = await lost();
  killed.core.shut();
  const next = asking(killed.root);
  await next.ready();
  next.core.launched("task", true);
  next.core.spoke("task", "m1", "It’s in the login form.");
  assert.deepEqual(next.told("text").map(({ text }) => text), ["It’s in the login form."], "also by the next helper");

  const other = await lost();
  other.core.launched("task");
  other.write("m2", "Again", "two");
  other.core.spoke("task", "m2", "Again.");
  assert.deepEqual(other.texts(), ["It’s in the ", "Again."], "and what there was of it comes before what the next turn says");

  const ends = await lost();
  await ends.gets(stop);
  assert.deepEqual(ends.texts(), ["It’s in the "]);
});

test("a finished message isn't shown as unfinished again by the next helper", async () => {
  for (const [what, end] of Object.entries({ "it was told whole": (run) => run.core.spoke("task", "m1", "One, two."), "a part of it was kept": (run) => run.core.launched("task") })) {
    const run = await writing();
    run.write("m1", "One, ");
    await pause();
    const { writing: before } = run.saved();
    end(run);
    // It is killed before that is off its disk.
    const file = join(run.root, RUN, "run.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), writing: before }));
    const next = asking(run.root);
    await next.ready();
    assert.deepEqual(next.sent.filter(({ type }) => type === "runner.live"), [], what);
    await next.gets(stop);
    assert.equal(next.told("text").length, 1, what);
  }
});

test("one message that ends after the next has begun doesn't hold up what is shown of that", async () => {
  const run = await writing();
  run.write("m1", "One");
  run.write("m2", "Two");
  await pause();
  run.core.spoke("task", "m1", "One.");
  run.write("m2", " more");
  await pause();
  assert.deepEqual(run.shown(), [[0, "Two"], [0, "Two more"]]);
});

test("a Brain that can't put live words in their place gets only the finished message", async () => {
  const run = await writing();
  run.live = undefined;
  await run.ready();
  run.write("m1", "It’s in the ");
  await pause();
  run.core.spoke("task", "m1", "It’s in the login form.");
  assert.deepEqual([run.shown(), run.texts()], [[], ["It’s in the login form."]]);
});
