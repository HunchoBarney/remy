// What becomes of his words where a task is both the Brain's and his: Remy closed on a run there, or its helper died. Driven
// with the real adapter, runs and state on a stand-in engine that has read nothing.
import assert from "node:assert/strict";
import { mkdtempSync, renameSync, rmSync } from "node:fs";
import { git, plainRepo } from "./repos.mjs";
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
    journal.add("state", { state: saved?.state ?? "running" });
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
  if (found.task.sent.some((message) => message.checkPin)) {
    assert.equal(mac.saved().left, undefined);
    assert.ok(mac.saved().pinnedLeft.words.includes("Words."));
  } else assert.ok(mac.saved().left.includes("Words."));
  await run(mac, again);
});

const pinnedUnread = { task: { pinned: true, sent: [{ ...word("Words.", "swift-1", "remy-one"), checkPin: true }] } };

const makePinned = async (first) => {
  const h = first.adapter.harness;
  const folder = plainRepo(first.state.task("task").root);
  const { projectId } = await h.handle("project.open", { path: folder });
  const [{ repository, folder: offered }] = await h.offered([projectId]);
  const base = git(folder, "rev-parse", "HEAD");
  const plan = await h.plan({ projectId, repository, pinned: true, base }, "Words.", undefined);
  first.state.dropTask("task", false);
  h.begin(plan, { threadId: "task", turnId: "one", prompt: "Words.", commandId: "core:run_x", mode: "readOnly", model: "m" });
  await h.build(plan, new AbortController().signal, () => {});
  h.update("task", { ready: true });
  return { h, folder, projectId, offered, base, plan };
};

describe("words that a closed run left", () => {
  for (const via of ["Code", "Brain"]) test(`keep the unread first turn pinned when he goes on from ${via}`, () =>
    left(pinnedUnread, async (first, again) => {
      first.core.shut();
      const mac = await again();
      mac.ready();
      if (via === "Brain") {
        mac.next("Go on.");
        assert.equal(mac.saved().left, undefined);
        await until(() => mac.saved("run_y").state === "failed");
        const events = mac.core.runs.get("run_y").journal.owed;
        assert.equal(events.findLast((event) => event.kind === "state").data.pinRefused, true);
        mac.core.kickAll();
      } else {
        await mac.say("Go on.", "swift-2");
        await mac.rests();
      }
      assert.equal(mac.state.task("task").outcome, "failed");
      assert.deepEqual(mac.sent, []);
    }));

  for (const withdraw of [true, false]) test(`the Brain takes words and pin together after model selection (withdraw: ${withdraw})`, () =>
    left({ task: { pinned: true, sent: [...pinnedUnread.task.sent, word("Others.", "swift-2")] } }, async (mac) => {
      const { turnId } = mac.saved().pinnedLeft;
      const select = mac.adapter.modelSelection;
      let resume;
      mac.adapter.modelSelection = () => new Promise((resolve) => { resume = () => resolve(select()); });
      mac.next("Go on.");
      await until(() => resume);
      if (withdraw) assert.equal((await mac.ask("turn.unqueue", { turnId })).result.removed, true);
      mac.adapter.modelSelection = select;
      resume();
      await until(() => mac.saved("run_y").state === (withdraw ? "done" : "failed"));
      if (withdraw) {
        assert.equal(mac.sent.length, 1);
        assert.doesNotMatch(mac.sent[0], /Words\./);
        assert.match(mac.sent[0], /Others\.\n\nGo on\.$/);
      } else {
        assert.equal(mac.saved("run_y").pinRefused, true);
        assert.deepEqual(mac.sent, []);
      }
      assert.equal((await mac.ask("turn.unqueue", { turnId })).result.removed, false);
    }));

  for (const original of [true, false]) test(`a lost worktree refuses only the unread pinned original (original: ${original})`, () =>
    left(original ? pinnedUnread : { task: { ...unread.task, pinned: true, firstTurnId: "earlier" } }, async (mac) => {
      delete mac.adapter.harness.folder;
      mac.next("Go on.");
      await until(() => mac.saved("run_y").state === "failed");
      const state = mac.core.runs.get("run_y").journal.owed.findLast((event) => event.kind === "state").data;
      assert.match(state.reason, /folder is gone/);
      assert.equal(state.pinRefused, original ? true : undefined);
      assert.deepEqual(mac.sent, []);
      if (original) {
        assert.deepEqual(await mac.waits(), ["Words."]);
        assert.equal(mac.core.left("task"), undefined);
      }
    }));

  test("a refused queued original stays unsent after restoring the exact worktree, listing and reconnecting", () =>
    trial({}, async (first, again) => {
      const { h, folder, projectId, offered, base, plan } = await makePinned(first);
      h.queue("task", { turnId: "later", text: "Another request." }, "swift-2");
      assert.equal((await h.checkout("task")).head, base);
      first.core.shut();
      renameSync(plan.path, plan.path + "-away");
      const mac = await again();
      delete mac.adapter.harness.folder;
      delete mac.adapter.checkFolder;
      mac.ready();
      await until(() => mac.saved().state === "failed");
      assert.equal(mac.saved().pinRefused, true);
      assert.deepEqual(mac.state.task("task").queue, []);
      assert.deepEqual(mac.state.task("task").refused.map((one) => one.turnId), ["one", "later"]);
      renameSync(plan.path + "-away", plan.path);
      const check = async (current) => {
        assert.equal((await current.adapter.harness.checkout("task")).head, base);
        assert.deepEqual(await current.waits(), ["Words.", "Another request."]);
        current.adapter.connected();
        await current.rests();
        assert.deepEqual(current.sent, []);
        assert.equal(current.state.task("task").outcome, "failed");
      };
      await check(mac);
      mac.core.shut();
      const reopened = await again();
      delete reopened.adapter.harness.folder;
      delete reopened.adapter.checkFolder;
      await check(reopened);
      reopened.ready();
      await check(reopened);
      git(folder, "commit", "-qm", "Moved", "--allow-empty");
      const opened = await reopened.adapter.harness.handle("project.open", { path: folder });
      assert.equal(opened.projectId, projectId);
      reopened.adapter.offered.add(projectId);
      const retry = { ...SPEC, runId: "run_retry", thread: "fresh", prompt: "Words.", folder: offered.folder, repo: offered.repo, pinned: true, base };
      reopened.core.perform({ method: "run.start", key: "retry", params: retry });
      reopened.core.kickAll();
      await until(() => reopened.saved(retry.runId).state === "done");
      const fresh = reopened.core.runs.get(retry.runId).threadId;
      assert.notEqual(fresh, "task");
      assert.equal((await reopened.adapter.harness.checkout(fresh)).head, base);
      assert.equal(reopened.state.task("task").outcome, "failed");
      const pending = async () => (await reopened.ask("thread.list", {})).result.threads.find((one) => one.threadId === "task").queue.map((one) => one.text);
      assert.deepEqual(await pending(), ["Words.", "Another request."]);
      assert.equal((await reopened.ask("turn.unqueue", { turnId: "one" })).result.removed, true);
      assert.deepEqual(await pending(), ["Another request."]);
      await reopened.say("New", "swift-3", "queue");
      await reopened.rests();
      assert.deepEqual(await pending(), ["Another request."]);
      await reopened.say("New steer", "swift-4");
      await reopened.rests();
      assert.deepEqual(reopened.sent, ["Words.", "New", "New steer"]);
      assert.deepEqual(await pending(), ["Another request."]);
      assert.equal((await reopened.ask("turn.unqueue", { turnId: "later" })).result.removed, true);
      assert.equal((await reopened.ask("turn.unqueue", { turnId: "later" })).result.removed, false);
    }));

  for (const delivery of ["steer", "queue"]) test(`a refused Code resume keeps every message separate across restart and a fresh ${delivery}`, () =>
    trial({}, async (mac, again) => {
      const { h, plan, base } = await makePinned(mac);
      delete h.folder;
      delete mac.adapter.checkFolder;
      h.sending("task", word("Words.", "swift-1", "remy-one"), true);
      mac.ready();
      await until(() => mac.saved().state === "stopped");
      git(plan.path, "commit", "-qm", "Changed", "--allow-empty");
      assert.notEqual((await h.checkout("task")).head, base);
      h.queue("task", { turnId: "later", text: "Other." }, "swift-3");
      h.queue("task", { turnId: "another", text: "More." }, "swift-4");
      const { turnId } = (await mac.say("Go on.\n\nCheck both.", "swift-2")).result;
      await mac.rests();
      assert.deepEqual(mac.sent, []);
      assert.equal(mac.state.task("task").outcome, "failed");
      const expected = ["Words.", "Go on.\n\nCheck both.", "Other.", "More."];
      assert.deepEqual(await mac.waits(), expected);
      mac.core.shut();
      const reopened = await again();
      delete reopened.adapter.harness.folder;
      delete reopened.adapter.checkFolder;
      reopened.ready();
      assert.deepEqual(await reopened.waits(), expected);
      const take = async (turnId) => assert.equal((await reopened.ask("turn.unqueue", { turnId })).result.removed, true);
      await take(turnId);
      await take("later");
      assert.deepEqual(await reopened.waits(), ["Words.", "More."]);
      await reopened.say("New", "swift-5", delivery);
      await reopened.rests();
      assert.deepEqual(reopened.sent, ["New"]);
      const [original] = (await reopened.ask("thread.list", {})).result.threads[0].queue;
      await take(original.turnId);
      assert.deepEqual(await reopened.waits(), ["More."]);
      await take("another");
      assert.equal(await reopened.waits(), undefined);
    }));

  for (const withdraw of [true, false]) test(`a cut keeps a preparing steer separate from the pinned message (withdraw before resume: ${withdraw})`, () =>
    trial({}, async (first, again) => {
      const { h, plan } = await makePinned(first);
      const steer = "Also.\n\nCheck this.";
      h.amend("task", "one", steer, "swift-extra");
      h.sending("task", word(h.queued("task", "one"), "swift-1", "remy-one"), true);
      first.ready();
      await until(() => first.saved().state === "stopped");
      const { pinnedLeft, leftTurns, taken } = first.saved();
      assert.deepEqual(pinnedLeft.words, ["Words.", steer]);
      assert.equal(pinnedLeft.turnId, leftTurns[0]);
      assert.equal(new Set(leftTurns).size, 2);
      assert.deepEqual(taken, [leftTurns[0]]);
      first.core.shut();
      const mac = await again();
      delete mac.adapter.harness.folder;
      delete mac.adapter.checkFolder;
      mac.ready();
      const listed = async (app) => (await app.ask("thread.list", {})).result.threads[0].queue;
      const take = async (app, turnId) => assert.equal((await app.ask("turn.unqueue", { turnId })).result.removed, true);
      assert.deepEqual((await listed(mac)).map(({ turnId }) => turnId), leftTurns);
      if (withdraw) {
        await take(mac, leftTurns[1]);
        assert.deepEqual(mac.saved().pinnedLeft, { turnId: leftTurns[0], words: ["Words."] });
      }
      git(plan.path, "commit", "-qm", "Changed", "--allow-empty");
      mac.adapter.harness.queue("task", { turnId: "later", text: "Other." }, "swift-3");
      const { turnId } = (await mac.say("Go on.", "swift-2")).result;
      await mac.rests();
      assert.equal(mac.state.task("task").outcome, "failed");
      assert.deepEqual(mac.sent, []);
      const expected = ["Words.", ...(withdraw ? [] : [steer]), "Go on.", "Other."];
      assert.deepEqual(await mac.waits(), expected);
      mac.core.shut();
      const reopened = await again();
      reopened.ready();
      const held = await listed(reopened);
      assert.deepEqual(held.map((one) => one.text), expected);
      assert.equal(new Set(held.map((one) => one.turnId)).size, expected.length);
      if (!withdraw) await take(reopened, held[1].turnId);
      assert.deepEqual(await reopened.waits(), ["Words.", "Go on.", "Other."]);
      await take(reopened, turnId);
      await take(reopened, "later");
      assert.deepEqual(await reopened.waits(), ["Words."]);
      await take(reopened, held[0].turnId);
      assert.equal(await reopened.waits(), undefined);
    }));

  for (const retry of [false, true]) for (const moved of [true, false]) test(`the pin is checked after project setup on ${retry ? "fresh retry" : "resume"} (moved: ${moved})`, () =>
    trial({}, async (mac) => {
      const { h, plan, folder, base, offered, projectId } = await makePinned(mac);
      delete h.folder;
      delete mac.adapter.checkFolder;
      h.sending("task", word("Words.", "swift-1", "remy-one"), true);
      mac.ready();
      await until(() => mac.saved().state === "stopped");
      if (retry) {
        git(plan.path, "commit", "-qm", "Changed", "--allow-empty");
        await mac.say("Go on.", "swift-2");
        await mac.rests();
        assert.deepEqual(await mac.waits(), ["Words.", "Go on."]);
        assert.deepEqual(mac.sent, []);
        await h.handle("project.open", { path: folder });
        mac.adapter.offered.add(projectId);
      }
      let release, path;
      mac.adapter.ensureProject = (_, cwd) => new Promise((resolve) => {
        path = cwd;
        release = () => resolve("p");
      });
      if (retry) {
        const params = { ...SPEC, runId: "run_retry", thread: "fresh", prompt: "Words.", folder: offered.folder, repo: offered.repo, pinned: true, base };
        mac.core.perform({ method: "run.start", key: "retry", params });
        mac.core.kickAll();
      } else await mac.say("Go on.", "swift-2");
      await until(() => release);
      assert.equal(git(path, "rev-parse", "HEAD"), base);
      assert.equal(path !== plan.path, retry);
      if (moved) git(path, "commit", "-qm", "During setup", "--allow-empty");
      assert.equal(git(path, "rev-parse", "HEAD") !== base, moved);
      release();
      if (retry) {
        await until(() => mac.saved("run_retry").state === (moved ? "failed" : "done"));
        assert.equal(mac.saved("run_retry").pinRefused, moved ? true : undefined);
        assert.deepEqual(mac.state.task("task").refused.map((one) => one.text), ["Words.", "Go on."]);
      } else {
        await mac.rests();
        assert.equal(mac.state.task("task").outcome, moved ? "failed" : "completed");
        assert.deepEqual(await mac.waits(), moved ? ["Words.", "Go on."] : undefined);
      }
      assert.deepEqual(mac.sent, moved ? [] : [retry ? "Words." : "Words.\n\nGo on."]);
    }));

  for (const known of [true, false]) test(`a check after T3 setup protects the final ${known ? "message dispatch" : "thread launch"}`, () =>
    trial({}, async (mac) => {
      const { h, plan, base } = await makePinned(mac);
      delete h.folder;
      delete mac.adapter.checkFolder;
      h.sending("task", word("Words.", "swift-1", "remy-one"), true);
      mac.ready();
      await until(() => mac.saved().state === "stopped");
      delete mac.adapter.continueThread;
      const rpc = {
        "orchestration.getThreadProjection": () => ({ type: "read" }),
        "orchestration.dispatchCommand": (command) => command,
        "orchestration.launchThread": (command) => command,
      };
      const client = { rpc, call: async ({ type, initialMessage, text }) => {
        if (type === "read" && known) return { thread: { projectId: "p" }, runs: [] };
        if (type === "read" || type === "thread.runtime-mode.set") {
          git(plan.path, "commit", "-qm", "During T3 setup", "--allow-empty");
          if (!known) throw new Error("No orchestration projection exists for thread task.");
          return;
        }
        mac.sent.push(initialMessage?.text ?? text);
      } };
      mac.adapter.call = (go) => go(client);
      mac.adapter.connection = { client };
      await mac.say("Go on.", "swift-2");
      await mac.rests();
      assert.notEqual(git(plan.path, "rev-parse", "HEAD"), base);
      assert.deepEqual(mac.sent, []);
      assert.equal(mac.state.task("task").outcome, "failed");
      assert.deepEqual(await mac.waits(), ["Words.", "Go on."]);
    }));

  for (const rejects of [true, false]) test(`Stop during pin verification cancels the whole Code resume (late rejection: ${rejects})`, () =>
    left(pinnedUnread, async (mac, again) => {
      let release;
      const h = mac.adapter.harness;
      h.verifyPin = () => new Promise((resolve, reject) => {
        release = () => rejects ? reject(new Error("Changed")) : resolve();
      });
      await mac.say("Go on.", "swift-2");
      await until(() => release);
      h.queue("task", { turnId: "later", text: "Other." }, "swift-3");
      const stopped = mac.ask("thread.stop", { threadId: "task" });
      await until(() => mac.adapter.activeByThread.get("task")?.stopRequested);
      release();
      assert.equal((await stopped).result.stopped, true);
      await mac.rests();
      const empty = async (app) => {
        assert.deepEqual(app.sent, []);
        assert.equal(app.state.task("task").outcome, "stopped");
        assert.equal(app.state.task("task").refused?.length ?? 0, 0);
        assert.equal(app.core.left("task"), undefined);
        assert.equal(app.saved().pinRefused, undefined);
        assert.equal(await app.waits(), undefined);
      };
      await empty(mac);
      mac.core.shut();
      const reopened = await again();
      reopened.ready();
      await empty(reopened);
      await reopened.say("New", "swift-4");
      await reopened.rests();
      assert.deepEqual(reopened.sent, ["New"]);
    }));

  test("the older single refusal keeps its follow-ups out of replay after the original is withdrawn", () =>
    trial({ task: { pinned: true, outcome: "failed", refused: { turnId: "one", text: "Words." }, queue: [{ turnId: "two", text: "Other." }] }, saved: { state: "failed", pinRefused: true } }, async (first, again) => {
      first.core.shut();
      const reopened = await again();
      reopened.ready();
      assert.deepEqual(await reopened.waits(), ["Words.", "Other."]);
      assert.equal((await reopened.ask("turn.unqueue", { turnId: "one" })).result.removed, true);
      await reopened.say("New", "swift-3", "queue");
      await reopened.rests();
      assert.deepEqual(reopened.sent, ["New"]);
      assert.deepEqual(await reopened.waits(), ["Other."]);
    }));

  test("the pinned checkout can also disappear just before the engine receives it", () =>
    left(pinnedUnread, async (mac) => {
      delete mac.adapter.checkFolder;
      let verified = false;
      const verify = mac.adapter.harness.verifyPin.bind(mac.adapter.harness);
      mac.adapter.harness.verifyPin = (...args) => { verified = true; return verify(...args); };
      const { sending } = mac.adapter.harness;
      mac.adapter.harness.sending = function (...args) {
        sending.apply(this, args);
        delete this.folder;
      };
      mac.next("Go on.");
      await until(() => mac.saved("run_y").state === "failed");
      assert.equal(mac.saved("run_y").pinRefused, true);
      assert.equal(verified, false);
      assert.deepEqual(mac.sent, []);
    }));

  test("protect a previous helper's saved first-message ancestry when it reopens", () =>
    trial({ task: { pinned: true }, saved: { state: "stopped", left: ["Words."], leftTurns: ["replacement"], leftFrom: { replacement: ["one"] } } }, async (mac) => {
      assert.equal(mac.saved().left, undefined);
      assert.deepEqual(mac.saved().pinnedLeft, { words: ["Words."], turnId: "replacement" });
      mac.ready();
      await mac.say("Go on.", "swift-2");
      await mac.rests();
      assert.deepEqual(mac.sent, []);
    }));

  test("an unread steer shares the first turn but not its pin", () =>
    left({ task: { pinned: true, sent: [word("Words.", "swift-1", "remy-steer-swift-1")] } }, async (mac) => {
      assert.equal(mac.saved().pinnedLeft, undefined);
      mac.next("Go on.");
      await until(() => mac.saved("run_y").state === "done");
      assert.match(mac.sent.join("|"), /Words\.\n\nGo on\.$/);
    }));

  test("a Stop discards even a pinned message before the next local turn", () =>
    left(pinnedUnread, async (mac) => {
      assert.equal((await mac.ask("thread.stop", { threadId: "task" })).result.stopped, true);
      await mac.say("Go on.", "swift-2");
      await mac.rests();
      assert.deepEqual(mac.sent, ["Go on."]);
    }));

  test("do not pin a later unread message after the first was read", () =>
    left({ task: { ...unread.task, pinned: true, firstTurnId: "earlier" } }, async (mac) => {
      await mac.say("Go on.", "swift-2");
      await mac.rests();
      assert.deepEqual(mac.sent, ["Words.\n\nGo on."]);
    }));

  test("do not carry a pin from a message he took back", () =>
    left(pinnedUnread, async (mac) => {
      const { turnId } = (await mac.say("Words.", "swift-1")).result;
      assert.equal((await mac.ask("turn.unqueue", { turnId })).result.removed, true);
      await mac.say("Go on.", "swift-2");
      await mac.rests();
      assert.deepEqual(mac.sent, ["Go on."]);
    }));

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
