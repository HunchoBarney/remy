import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { bundle } from "../build.mjs";
import { Journal } from "../src/core/journal.ts";

const outfile = join(process.env.REMY_TEST_TMPDIR ?? tmpdir(), `remy-harness-${process.pid}.mjs`);
let harness;
before(async () => {
  await bundle("test/harness-exports.ts", outfile);
  harness = await import(outfile);
});
after(() => rmSync(outfile, { force: true }));

const model = (slug, ...efforts) => ({
  slug,
  name: slug.toUpperCase(),
  capabilities: { optionDescriptors: [{ id: "reasoningEffort", label: "Reasoning", type: "select", options: efforts.map((id, index) => ({ id, label: id, ...(index === 1 ? { isDefault: true } : {}) })) }] },
});
const MODELS = [model("large", "low", "medium", "high"), model("small", "low", "medium")];

test("models list their efforts and the default", () => {
  assert.deepEqual(harness.listModels(MODELS), {
    models: [
      { id: "large", name: "LARGE", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
      { id: "small", name: "SMALL", efforts: ["low", "medium"], defaultEffort: "medium" },
    ],
    defaultModel: "large",
  });
  assert.deepEqual(harness.listModels([]), { models: [] });
});

test("the model asked for must exist, and the one used before gives way when it is gone", () => {
  const pick = (...args) => {
    const selection = harness.selectModel(...args);
    return [selection.model, harness.effortOf(selection)];
  };
  assert.deepEqual(pick(MODELS, "readOnly", {}), ["large", undefined]);
  assert.deepEqual(pick(MODELS, "readOnly", { model: "small", effort: "low" }), ["small", "low"]);
  assert.throws(() => pick(MODELS, "readOnly", { model: "gone" }), (error) => error.extra.reason === "unknownModel");
  assert.throws(() => pick(MODELS, "readOnly", { model: "small", effort: "high" }), (error) => error.extra.reason === "unknownEffort");
  assert.deepEqual(pick(MODELS, "readOnly", {}, { model: "small", effort: "low" }), ["small", "low"]);
  assert.deepEqual(pick(MODELS, "readOnly", { model: "large" }, { model: "small", effort: "low" }), ["large", undefined]);
  assert.deepEqual(pick(MODELS, "readOnly", {}, { model: "gone", effort: "low" }), ["large", undefined]);
  assert.deepEqual(pick([], "readOnly", { model: "small", effort: "high" }), ["small", "high"], "no list to check against");
  assert.deepEqual(harness.selectModel(MODELS, "workspaceWrite", {}).options, [{ id: "remySandbox", value: "workspaceWrite" }]);
});

const at = { epochMilliseconds: Date.UTC(2026, 0, 2) };
const item = (ordinal, type, fields) => ({ id: `item-${ordinal}`, ordinal, type, startedAt: at, updatedAt: at, nativeItemRef: {}, ...fields });

test("a conversation is read a page at a time, oldest first, without the engine's own steps", async () => {
  const items = [
    item(3, "assistant_message", { text: "done" }),
    item(1, "user_message", { text: "do it" }),
    item(2, "command_execution", { input: "npm test", output: "x".repeat(20_000) + "end" }),
    item(0, "command_execution", { input: "Preparing workspace", nativeItemRef: null }),
    item(4, "checkpoint", {}),
  ];
  const whole = (items) => async () => ({ items, older: undefined });
  const all = await harness.page(whole(items), undefined, 100);
  assert.deepEqual(all.items.map(({ kind }) => kind), ["user", "step", "output", "assistant"]);
  assert.equal(all.more, false);
  assert.equal(all.items[0].at, "2026-01-02T00:00:00.000Z");
  assert.ok(all.items[2].text.endsWith("end") && all.items[2].truncated, "output keeps its end");
  const last = await harness.page(whole(items), undefined, 2);
  assert.deepEqual([last.items.map(({ id }) => id), last.more], [["item-2:output", "item-3"], true]);
  assert.deepEqual((await harness.page(whole(items), "item-2:output", 2)).items.map(({ id }) => id), ["item-1", "item-2"]);
  await assert.rejects(harness.page(whole(items), "unknown", 2), { code: "invalid" });
  const waits = [...items, item(5, "user_message", { text: "and this", messageId: "waits" })];
  assert.equal((await harness.page(whole(waits), undefined, 1, ["waits"])).items[0].id, "item-3");
  assert.deepEqual((await harness.page(whole(waits), "item-5", 1, ["waits"])).items.map(({ id }) => id), ["item-3"], "one that is hidden by now still marks its place");
  const long = Array.from({ length: 100 }, (_, index) => item(index, "assistant_message", { text: "y".repeat(16_000) }));
  const page = await harness.page(whole(long), undefined, 100);
  assert.ok(page.more && page.items.length < 20, "a page stays far below one protocol line");
});

test("a page crosses the engine's own parts without losing or repeating an item", async () => {
  const text = Array.from({ length: 10 }, (_, index) => item(index, "assistant_message", { text: `${index}` }));
  // Parts of 4, 3 and 3, newest first; the middle one holds nothing to show.
  const parts = { undefined: { items: text.slice(6), older: "a" }, a: { items: [item(5.5, "checkpoint", {})], older: "b" }, b: { items: text.slice(3, 6), older: "c" }, c: { items: text.slice(0, 3), older: undefined } };
  const read = async (cursor) => parts[cursor];
  const seen = [];
  let before;
  for (let more = true; more; ) {
    const page = await harness.page(read, before, 3);
    seen.unshift(...page.items.map((shown) => shown.text));
    ({ more } = page);
    before = page.items[0].id;
  }
  assert.deepEqual(seen, text.map((shown) => shown.text));
});

test("thread.read labels only a final reply backed by its own local Codex turn", async () => {
  const root = mkdtempSync(join(process.env.REMY_TEST_TMPDIR ?? tmpdir(), "remy-reported-model-"));
  try {
    const adapter = new harness.Adapter({
      options: { baseDir: join(root, "base"), worktrees: join(root, "worktrees"), allowedRoots: [root], serverEntry: "unused", idleExitSeconds: 0 },
      diagnostics: { log: () => {}, redact: () => {} }, write: () => {}, exit: () => {},
    });
    const date = "2026-01-02T00:00:00.000Z";
    const native = (nativeId) => ({ driver: "codex", nativeId, strength: "strong" });
    const turn = (id, model, extra = {}) => ({
      id, providerThreadId: "provider", nodeId: "root", runAttemptId: null,
      nativeTurnRef: native(id), ordinal: 1, status: "completed", startedAt: date, completedAt: date,
      ...(model !== undefined && { model }), ...extra,
    });
    const provider = {
      id: "provider", driver: "codex", providerInstanceId: "codex", providerSessionId: null,
      appThreadId: "task", ownerNodeId: "root", nativeThreadRef: native("native"), nativeConversationHeadRef: null,
      status: "idle", firstRunOrdinal: 1, lastRunOrdinal: 1, handoffIds: [], forkedFrom: null, createdAt: date, updatedAt: date,
    };
    const row = (ordinal, providerTurnId, itemFields = {}, rowFields = {}) => {
      const id = `reply-${ordinal}`;
      return {
        position: ordinal, visibility: "local", sourceThreadId: "task", sourceItemId: id,
        item: {
          id, threadId: "task", runId: "one-job", nodeId: `message-${ordinal}`, providerThreadId: "provider",
          providerTurnId, nativeItemRef: native(id), parentItemId: null, ordinal, status: "completed", title: null,
          startedAt: date, completedAt: date, updatedAt: date, type: "assistant_message", phase: "final_answer",
          messageId: id, text: id, streaming: false, ...itemFields,
        },
        ...rowFields,
      };
    };
    const rows = [
      row(2, "initial"), row(3, "cancelled"), row(4, "retry"), row(5, "old"), row(6, "missing"),
      row(7, "duplicate"), row(8, "retry", { providerThreadId: "worker" }), row(9, "retry", {}, { visibility: "inherited" }),
      row(10, "retry", { delivery: "async" }), row(11, "retry", { streaming: true }),
      row(12, "worker-turn", { providerThreadId: "worker" }), row(13, "pending"), row(14, "dropped"),
      row(15, "retry", { phase: "commentary" }), row(16, "retry", {}, { sourceThreadId: "other" }),
      row(17, "retry", { type: "user_message", text: "A steer.", createdBy: "user", creationSource: "server", inputIntent: "steer", attachments: [] }),
    ];
    const projection = {
      thread: {
        id: "task", projectId: "project", title: "Task", createdBy: "user", creationSource: "server",
        modelSelection: { instanceId: "codex", model: "requested-not-reported" },
        providerInstanceId: "codex", runtimeMode: "approval-required", interactionMode: "default",
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "task" },
        branch: null, worktreePath: null, activeProviderThreadId: "provider", forkedFrom: null,
        createdAt: date, updatedAt: date, archivedAt: null, deletedAt: null,
      },
      providerThreads: [provider, { ...provider, id: "worker", appThreadId: "helper" }],
      providerTurns: [
        turn("retry", "reported-c"), turn("old"), turn("cancelled", "not-the-retry", { status: "cancelled" }),
        turn("initial", "reported-a"), turn("duplicate", "not-unique-a"), turn("duplicate", "not-unique-b"),
        turn("worker-turn", "helper-model", { providerThreadId: "worker" }),
        turn("pending", "not-finished", { status: "running", completedAt: null }),
        turn("dropped", "not-delivered", { promptDropped: true }),
      ],
      visibleTurnItems: rows, runs: [], attempts: [], nodes: [], subagents: [], providerSessions: [],
      runtimeRequests: [], messages: [], plans: [], turnItems: [], checkpointScopes: [], checkpoints: [],
      contextHandoffs: [], contextTransfers: [], updatedAt: date,
    };
    const reads = [];
    adapter.connect = async () => ({ server: { get: async (path) => {
      reads.push(path);
      return Response.json(path.includes("/history?") ? {
        snapshotSequence: 0, items: [row(1, "initial")], nextCursor: null, hasMoreHistory: false,
      } : { snapshotSequence: 0, projection, historyCursor: "past", hasMoreHistory: true, latestLocalTurnOrdinal: 17 });
    } } });
    const tasks = { owner: (id) => id === "task" || id === "helper", task: (id) => id === "task" ? {} : undefined };
    const full = await adapter.threadRead(tasks, { threadId: "task" });
    assert.deepEqual(full.items.filter(({ reportedModel }) => reportedModel).map(({ id, reportedModel }) => [id, reportedModel]),
      [["reply-2", "reported-a"], ["reply-4", "reported-c"]]);
    assert.equal(full.items[0].id, "reply-1");
    assert.equal(full.items[0].reportedModel, undefined, "older pages have no turn records");
    assert.deepEqual(reads, ["/api/orchestration/threads/task/bounded", "/api/orchestration/threads/task/history?cursor=past"]);
    const older = await adapter.threadRead(tasks, { threadId: "task", before: "reply-2" });
    assert.deepEqual(older.items.map(({ id, reportedModel }) => [id, reportedModel]), [["reply-1", undefined]]);
    const child = await adapter.threadRead(tasks, { threadId: "helper" });
    assert.ok(child.items.every(({ reportedModel }) => reportedModel === undefined));
    await assert.rejects(adapter.threadRead(tasks, { threadId: "other" }), { code: "stale" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a message taken back while its turn is being readied never runs, and the next one does", async () => {
  const root = mkdtempSync(join(process.env.REMY_TEST_TMPDIR ?? tmpdir(), "remy-queue-"));
  try {
    const adapter = new harness.Adapter({
      options: { baseDir: join(root, "base"), worktrees: join(root, "worktrees"), allowedRoots: [root], serverEntry: "unused", idleExitSeconds: 0 },
      diagnostics: { log: () => {}, redact: () => {} }, write: () => {}, exit: () => {},
    });
    const path = join(root, "task");
    adapter.harness.folder = () => path;
    const queue = ["first", "second"].map((turnId) => ({ turnId, text: turnId }));
    adapter.harness.state.saveTask({ threadId: "task", projectId: "p", root, commonDir: root, path, branch: "b", base: "main", baseCommit: "0", title: "t", createdAt: "0", updatedAt: "0", turnId: "done", firstTurnId: "done", mode: "readOnly", model: "m", launched: true, outcome: "completed", queue });
    const lookups = [];
    adapter.modelSelection = () => new Promise((done) => lookups.push(() => done({ instanceId: "codex", model: "m", options: [] })));
    const launched = [];
    adapter.launch = async (_, turn) => void launched.push(turn.turnId);
    const until = async (ready) => {
      for (const end = Date.now() + 5_000; !ready() && Date.now() < end; ) await new Promise((done) => setTimeout(done, 5));
      assert.ok(ready());
    };
    adapter.resumeQueues(adapter.harness);
    await until(() => lookups.length === 1);
    assert.equal(await adapter.unqueue(adapter.harness, "first"), true);
    lookups[0]();
    await until(() => lookups.length === 2);
    lookups[1]();
    await until(() => launched.length > 0);
    assert.deepEqual(launched, ["second"]);
    assert.deepEqual(adapter.harness.state.task("task").queue, [queue[1]]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a message and its answer are saved together, however it is taken", async () => {
  const root = mkdtempSync(join(process.env.REMY_TEST_TMPDIR ?? tmpdir(), "remy-said-"));
  try {
    const adapter = new harness.Adapter({
      options: { baseDir: join(root, "base"), worktrees: join(root, "worktrees"), allowedRoots: [root], serverEntry: "unused", idleExitSeconds: 0 },
      diagnostics: { log: () => {}, redact: () => {} }, write: () => {}, exit: () => {},
    });
    const { state } = adapter.harness;
    adapter.harness.folder = () => root;
    adapter.codex = async () => ({
      driver: "codex", instanceId: "codex", installed: true, enabled: true, status: "ready",
      auth: { status: "authenticated", type: "chatgpt", subscriptionSharing: true }, models: [{ slug: "m" }],
    });
    adapter.launch = () => new Promise(() => {});
    adapter.greeted = true;
    state.saveTask({ threadId: "task", projectId: "p", root, commonDir: root, path: root, branch: "b", base: "main", baseCommit: "0", title: "t", createdAt: "0", updatedAt: "0", turnId: "done", firstTurnId: "done", mode: "readOnly", model: "m", launched: true, outcome: "completed" });
    const saves = [];
    const write = state.write.bind(state);
    state.write = () => (write(), saves.push(JSON.parse(readFileSync(join(root, "base", "harness", "state.json"), "utf8"))));
    const sends = [
      ["starts", { method: "turn.start", params: { prompt: "starts", mode: "readOnly" } }],
      ["joins", { method: "turn.message", params: { text: "joins", delivery: "steer" } }],
      ["waits", { method: "turn.message", params: { text: "waits", delivery: "queue" } }],
    ];
    for (const [commandId, { method, params }] of sends) await adapter.dispatch({ id: 1, method, params: { ...params, threadId: "task", commandId } });
    for (const [commandId] of sends) {
      assert.ok(saves.at(-1).commands[commandId], commandId);
      for (const { tasks, commands } of saves) assert.equal(tasks.task.queue.some(({ text }) => text.includes(commandId)), commands[commandId] !== undefined, commandId);
    }
    assert.deepEqual(state.task("task").queue.map(({ text }) => text), ["starts\n\njoins", "waits"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an answer is known for a week, however many came after it", (t) => {
  const root = mkdtempSync(join(process.env.REMY_TEST_TMPDIR ?? tmpdir(), "remy-answers-"));
  try {
    t.mock.timers.enable({ apis: ["Date"] });
    const state = new harness.State(join(root, "state.json"));
    const answer = (name) => {
      for (let i = 0; i < 1_001; i++) state.saveCommand(`${name}-${i}`, { turnId: `${name}-${i}` });
    };
    answer("first");
    t.mock.timers.tick(6 * 24 * 60 * 60 * 1000);
    answer("second");
    assert.deepEqual(state.command("first-0"), { turnId: "first-0" });
    t.mock.timers.tick(2 * 24 * 60 * 60 * 1000);
    answer("third");
    assert.equal(state.command("first-0"), undefined);
    assert.deepEqual(state.command("second-0"), { turnId: "second-0" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a message that couldn't be saved is refused and gone, and may be sent again", () => {
  const root = mkdtempSync(join(process.env.REMY_TEST_TMPDIR ?? tmpdir(), "remy-unsaved-"));
  try {
    const state = new harness.State(join(root, "state.json"));
    const task = { threadId: "task", turnId: "first", outcome: "stopped" };
    state.saveTask(task);
    chmodSync(root, 0o500);
    const next = [{ ...task, queue: [{ turnId: "second", text: "Go on." }] }, { commandId: "sent", turnId: "second" }];
    assert.throws(() => state.saveTask(...next), ({ code, extra }) => code === "busy" && extra.reason === "notKept" && extra.detail === "Remy couldn't keep your message on this Mac.");
    assert.deepEqual([state.task("task"), state.command("sent")], [task, undefined]);
    chmodSync(root, 0o700);
    state.saveTask(...next);
    assert.deepEqual(new harness.State(join(root, "state.json")).command("sent"), { turnId: "second", threadId: "task" });
  } finally {
    chmodSync(root, 0o700);
    rmSync(root, { recursive: true, force: true });
  }
});

describe("on a full disk", () => {
  /** An adapter with one task and a stand-in engine, whose saves can be made to fail. */
  const full = async (task, run) => {
    const root = mkdtempSync(join(process.env.REMY_TEST_TMPDIR ?? tmpdir(), "remy-full-"));
    const events = [], sent = [];
    const adapter = new harness.Adapter({
      options: { baseDir: join(root, "base"), worktrees: join(root, "worktrees"), allowedRoots: [root], serverEntry: "unused", idleExitSeconds: 0 },
      diagnostics: { log: () => {}, redact: () => {} }, write: (line) => events.push(line), exit: () => {},
    });
    adapter.harness.folder = () => root;
    adapter.modelSelection = async () => ({ instanceId: "codex", model: "m", options: [] });
    Object.assign(adapter, { call: (go) => go({}), ensureProject: async () => "p", continueThread: async (...given) => void sent.push(given.at(-1)), follow: () => {}, checkFolder: () => {} });
    const { state } = adapter.harness;
    const base = { threadId: "task", projectId: "p", root, commonDir: root, path: root, branch: "b", base: "main", baseCommit: "0", title: "t", createdAt: "0", updatedAt: "0", turnId: "done", firstTurnId: "done", mode: "readOnly", model: "m", launched: true, outcome: "completed" };
    state.saveTask({ ...base, ...task });
    const write = state.write.bind(state);
    let left = Infinity;
    state.write = () => {
      if (left-- <= 0) throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      write();
    };
    try {
      await run({ adapter, state, sent, events, base, root, fills: (after = 0) => (left = after), frees: () => (left = Infinity), saved: () => new harness.State(join(root, "base", "harness", "state.json")) });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const notKept = ({ code, extra }) => code === "busy" && extra.reason === "notKept";
  const say = (adapter, text, delivery) => adapter.turnMessage(adapter.harness, { threadId: "task", text, delivery, commandId: text });

  test("a message to a running turn that is refused never runs", () =>
    full({ turnId: "now", outcome: undefined }, async ({ adapter, state, fills, frees, saved }) => {
      const turn = { threadId: "task", turnId: "now", sent: true, running: true, runId: "run", begun: Promise.resolve() };
      fills();
      await assert.rejects(adapter.steer(adapter.harness, turn, "Steered.", () => true, "steered"), notKept);
      frees();
      state.saveSetup("p", {});
      assert.equal(state.task("task").sent, undefined);
      assert.equal(saved().task("task").sent, undefined);
      assert.equal(saved().command("steered"), undefined);
    }));

  test("a new task that is refused never starts, also after a restart", () =>
    full({}, async ({ adapter, state, base, fills, frees, saved }) => {
      const begin = () => adapter.harness.begin(base, { threadId: "new", turnId: "first", prompt: "New.", commandId: "new", mode: "readOnly", model: "m" });
      fills();
      assert.throws(begin, notKept);
      frees();
      state.saveSetup("p", {});
      assert.deepEqual([saved().task("new"), saved().command("new")], [undefined, undefined]);
      begin();
      assert.deepEqual(saved().command("new"), { turnId: "first", threadId: "new" });
    }));

  test("a follow-up refused behind a held message leaves that one running", () =>
    full({ outcome: "stopped", queue: [{ turnId: "held", text: "Held." }] }, async ({ adapter, state, sent, fills, frees }) => {
      fills(1);
      await assert.rejects(say(adapter, "Next.", "queue"), notKept);
      frees();
      for (const end = Date.now() + 5_000; sent.length === 0 && Date.now() < end; ) await new Promise((done) => setTimeout(done, 5));
      assert.deepEqual(sent, ["Held."]);
      assert.deepEqual(state.task("task").queue, []);
    }));

  test("a turn that can't be saved as it starts fails and says so, and its message waits", () =>
    full({}, async ({ adapter, state, sent, events, fills, frees, saved }) => {
      const begun = await say(adapter, "Go on.", "steer");
      const turn = adapter.turns.get(begun.result.turnId);
      fills();
      begun.after();
      assert.equal(await turn.finished, "failed");
      assert.match(JSON.stringify(events), /It may be full\. Your message waits, and goes after your next one\./);
      frees();
      state.saveSetup("p", {});
      const { queue, outcome } = saved().task("task");
      assert.deepEqual([outcome, queue.map(({ text }) => text), sent], ["failed", ["Go on."], []]);
      assert.notEqual(queue[0].turnId, turn.turnId);
      const next = await say(adapter, "Next.", "steer");
      next.after();
      for (const end = Date.now() + 5_000; sent.length === 0 && Date.now() < end; ) await new Promise((done) => setTimeout(done, 5));
      assert.deepEqual([sent, state.task("task").queue.map(({ text }) => text)], [["Next."], ["Go on."]]);
    }));

  test("stop everything takes what waits in any task, listed or not", () =>
    full({ outcome: "stopped", queue: [{ turnId: "held", text: "Held." }] }, async ({ adapter, state, events, saved }) => {
      state.saveTask({ ...state.task("task"), threadId: "hidden", projectId: "off the list", queue: [{ turnId: "a", text: "A." }, { turnId: "b", text: "B." }] });
      const stop = (params) => adapter.harnessRequest(adapter.harness, "runner.stop", params);
      assert.deepEqual((await stop({ threadId: "task" })).result, { stopped: true });
      assert.equal(state.task("task").queue.length, 1, "a Stop of one task holds what waits there");
      assert.deepEqual((await stop({})).result, { stopped: true });
      for (const id of ["task", "hidden"]) assert.deepEqual([state.task(id).queue, saved().task(id).queue], [[], []]);
      const told = events.map((line) => (typeof line === "string" ? JSON.parse(line) : line)).filter(({ event }) => event === "turn.finished");
      assert.deepEqual(told.map(({ params }) => params.turnId).sort(), ["a", "b", "held"]);
    }));

  const told = (events, name) => events.map((line) => (typeof line === "string" ? JSON.parse(line) : line)).filter(({ event }) => event === name).map(({ params }) => params);

  test("stop everything also ends what works in a task Swift doesn't list, and says when it couldn't", () =>
    full({ turnId: "now", outcome: undefined }, async ({ adapter }) => {
      const stopped = [];
      let ends = false;
      adapter.activeByThread.set("task", { threadId: "task", turnId: "now", sent: true, running: true });
      Object.assign(adapter, { stopTurn: async ({ turnId }) => (stopped.push(turnId), ends) });
      const stop = async () => (await adapter.harnessRequest(adapter.harness, "runner.stop", {})).result;
      assert.deepEqual([await stop(), stopped], [{ stopped: false }, ["now"]]);
      ends = true;
      assert.deepEqual([await stop(), stopped], [{ stopped: true }, ["now", "now"]]);
    }));

  test("stop everything answers no in time when the engine says nothing", (t) =>
    full({ outcome: "stopped", queue: [{ turnId: "held", text: "Held." }] }, async ({ adapter, state }) => {
      adapter.isOver = () => new Promise(() => {});
      t.mock.timers.enable({ apis: ["setTimeout"] });
      let answer;
      const asked = adapter.harnessRequest(adapter.harness, "runner.stop", {}).then(({ result }) => (answer = result));
      for (let i = 0; i < 20; i++) await Promise.resolve();
      assert.deepEqual([answer, state.task("task").queue], [undefined, []]);
      t.mock.timers.tick(10_000);
      for (let i = 0; i < 20; i++) await Promise.resolve();
      assert.deepEqual(answer, { stopped: false });
      await asked;
    }));

  test("Swift hears of each waiting message that went with a Stop", () =>
    full({ outcome: "stopped", queue: [{ turnId: "a", text: "A." }, { turnId: "b", text: "B." }] }, async ({ adapter, events }) => {
      adapter.isOver = async () => true;
      assert.equal((await adapter.threadStop(adapter.harness, { threadId: "task" })).stopped, true);
      assert.deepEqual(told(events, "turn.finished").map(({ turnId, outcome }) => [turnId, outcome]), [["a", "stopped"], ["b", "stopped"]]);
    }));

  test("a message the helper has isn't refused while the engine can't be asked about it", () =>
    full({ sent: [{ messageId: "m", turnId: "done", text: "Steer.", commandId: "Steer." }] }, async ({ adapter, state }) => {
      adapter.adopt = async () => { throw new Error("no engine"); };
      const unsettled = ({ code, extra }) => code === "unavailable" && extra.reason === "unsettled";
      await assert.rejects(say(adapter, "Steer.", "steer"), unsettled);
      assert.equal(state.task("task").sent[0].over, undefined);
      await assert.rejects(say(adapter, "Another.", "steer"), (error) => !unsettled({ extra: {}, ...error }));
    }));

  test("what he says to a run of the Brain's while its engine dies runs once, also when nobody can say yet what became of it", () =>
    full({ commandId: "core:run_x", turnId: "one", outcome: undefined }, async ({ adapter, state, root, sent }) => {
      const journal = Journal.create(join(root, "base", "harness", "runs"), "run_x", { runId: "run_x", engine: "codex", title: "A", prompt: "A", access: "read", repo: "a/b" });
      journal.add("state", { state: "running" });
      journal.save({ started: true, said: [{ key: "k", text: "And this." }] });
      const begin = (turn) => {
        adapter.activeByThread.set("task", turn);
        adapter.turns.set(turn.turnId, turn);
        Object.assign(turn, { runId: `run-${turn.turnId}`, begun: Promise.resolve() });
      };
      const turn = adapter.newTurn("task", root, "readOnly", "one", "first");
      begin(turn);
      // The engine goes over that message, and the next one takes a moment to be there.
      let asked = 0;
      adapter.call = async (go) => {
        if (turn.running) turn.finish("crashed");
        else if (asked > 1) return go({});
        throw new Error("no engine");
      };
      adapter.conversation = async () => {
        if (++asked === 1) throw new Error("no engine");
        return { runs: [], messages: [], turnItems: [], providerTurns: [] };
      };
      adapter.follow = (one) => setTimeout(() => one.finish("completed"), 20);
      const { core } = adapter;
      adapter.offered = new Set(["p"]);
      try {
        core.ready = true;
        core.add(journal);
        core.kickAll();
        for (const end = Date.now() + 5_000; !journal.ended && Date.now() < end; ) await new Promise((done) => setTimeout(done, 5));
        assert.deepEqual([sent.filter((text) => text.endsWith("And this.")).length, state.task("task").sent, journal.saved.state], [1, undefined, "done"]);
      } finally {
        core.shut();
      }
    }));

  test("a message put back that can't begin yet is answered as waiting, so he doesn't send it again", () =>
    full({ sent: [{ messageId: "m", turnId: "done", text: "Go on.", commandId: "Go on." }] }, async ({ adapter, state, sent, saved }) => {
      // The helper before this one had it and gave no answer, and he signed out since.
      adapter.adopt = async (at) => {
        const { sent: _, ...task } = at.state.task("task");
        at.state.saveTask({ ...task, sent: [], queue: [] });
        at.queue("task", { turnId: "again", text: "Go on." }, "Go on.");
        return "waits";
      };
      const choose = adapter.modelSelection;
      adapter.modelSelection = async () => { throw Object.assign(new Error("Sign in."), { code: "authRequired" }); };
      const { result, after } = await say(adapter, "Go on.", "steer");
      assert.deepEqual([result.turnId, after, saved().task("task").queue.map(({ turnId }) => turnId)], ["again", undefined, ["again"]]);
      await assert.rejects(say(adapter, "Another.", "steer"), { code: "authRequired" });
      adapter.adopt = async () => "waits";
      adapter.modelSelection = choose;
      const again = await say(adapter, "Go on.", "steer");
      assert.equal(again.result.turnId, "again");
      again.after();
      for (const end = Date.now() + 5_000; sent.length === 0 && Date.now() < end; ) await new Promise((done) => setTimeout(done, 5));
      assert.deepEqual([sent, state.task("task").queue], [["Go on."], []]);
    }));

  test("Swift hears which turn a held message has now, so he sees it and doesn't send it again", () =>
    full({ queue: [{ turnId: "later", text: "Later." }] }, async ({ adapter, state, events, fills }) => {
      const begun = await say(adapter, "Go on.", "steer");
      const turn = adapter.turns.get(begun.result.turnId);
      fills();
      begun.after();
      assert.equal(await turn.finished, "failed");
      const held = state.task("task").queue[0];
      assert.equal(held.text, "Go on.");
      const told = events.map((line) => (typeof line === "string" ? JSON.parse(line) : line)).filter(({ event }) => ["turn.waits", "turn.finished"].includes(event));
      assert.deepEqual(told.map(({ event, params }) => [event, params.turnId, params.text]), [["turn.waits", held.turnId, "Go on."], ["turn.finished", turn.turnId, undefined]]);
      assert.equal(told[0].params.threadId, "task");
    }));

  test("his Stop still stops the task", () =>
    full({ turnId: "now", outcome: undefined, queue: [{ turnId: "now", text: "Now." }] }, async ({ adapter, state, fills }) => {
      const stopped = [];
      Object.assign(adapter, { stopTurn: async ({ turnId }) => (stopped.push(turnId), true), isOver: async () => true });
      fills();
      assert.equal(await adapter.cancel({ threadId: "task", turnId: "now", running: true }), true);
      assert.deepEqual([stopped, state.task("task").queue], [["now"], []]);
    }));
});

test("a message taken back while its turn waits for an earlier helper's command never runs", async () => {
  const root = mkdtempSync(join(process.env.REMY_TEST_TMPDIR ?? tmpdir(), "remy-queue-"));
  try {
    const adapter = new harness.Adapter({
      options: { baseDir: join(root, "base"), worktrees: join(root, "worktrees"), allowedRoots: [root], serverEntry: "unused", idleExitSeconds: 0 },
      diagnostics: { log: () => {}, redact: () => {} }, write: () => {}, exit: () => {},
    });
    const path = join(root, "task");
    adapter.harness.folder = () => path;
    adapter.harness.state.saveTask({ threadId: "task", projectId: "p", root, commonDir: root, path, branch: "b", base: "main", baseCommit: "0", title: "t", createdAt: "0", updatedAt: "0", turnId: "done", firstTurnId: "done", mode: "readOnly", model: "m", launched: true, outcome: "completed", queue: [{ turnId: "only", text: "only" }] });
    adapter.modelSelection = async () => ({ instanceId: "codex", model: "m", options: [] });
    const waiting = [];
    adapter.harness.install = () => new Promise((done) => waiting.push(done));
    const sent = [];
    Object.assign(adapter, { call: (run) => run({}), ensureProject: async () => "p", continueThread: async (_, turn) => void sent.push(turn.turnId), follow: () => {} });
    adapter.resumeQueues(adapter.harness);
    for (const end = Date.now() + 5_000; waiting.length === 0 && Date.now() < end; ) await new Promise((done) => setTimeout(done, 5));
    const turn = adapter.turns.get("only");
    const taken = adapter.unqueue(adapter.harness, "only");
    waiting[0]();
    assert.equal(await taken, true);
    assert.equal(await turn.finished, "stopped");
    assert.deepEqual(sent, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a revoke cut off after its first write still stops the message when it is repeated", async () => {
  const root = mkdtempSync(join(process.env.REMY_TEST_TMPDIR ?? tmpdir(), "remy-revoke-"));
  try {
    const next = () => {
      const adapter = new harness.Adapter({
        options: { baseDir: join(root, "base"), worktrees: join(root, "worktrees"), allowedRoots: [root], serverEntry: "unused", idleExitSeconds: 0 },
        diagnostics: { log: () => {}, redact: () => {} }, write: () => {}, exit: () => {},
      });
      adapter.isOver = async () => true;
      return adapter;
    };
    const first = next();
    first.harness.state.saveTask({ threadId: "task", projectId: "p", root, commonDir: root, path: root, branch: "b", base: "main", baseCommit: "0", title: "t", createdAt: "0", updatedAt: "0", turnId: "now", firstTurnId: "now", mode: "readOnly", model: "m", launched: true, sent: [{ messageId: "m", turnId: "now", text: "steer", commandId: "steer" }] });
    first.harness.overSent = () => { throw new Error("the disk is full"); };
    await assert.rejects(first.revoke(first.harness, ["steer"]), /disk is full/);
    const second = next();
    assert.equal(second.harness.task("task").sent[0].over, undefined);
    assert.equal(await second.revoke(second.harness, ["steer"]), true);
    assert.equal(second.harness.task("task").sent[0].over, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("his Stop forgets the message at once, also while it is on its way to the engine", async () => {
  const root = mkdtempSync(join(process.env.REMY_TEST_TMPDIR ?? tmpdir(), "remy-stop-"));
  try {
    const adapter = new harness.Adapter({
      options: { baseDir: join(root, "base"), worktrees: join(root, "worktrees"), allowedRoots: [root], serverEntry: "unused", idleExitSeconds: 0 },
      diagnostics: { log: () => {}, redact: () => {} }, write: () => {}, exit: () => {},
    });
    adapter.harness.state.saveTask({ threadId: "task", projectId: "p", root, commonDir: root, path: root, branch: "b", base: "main", baseCommit: "0", title: "t", createdAt: "0", updatedAt: "0", turnId: "now", firstTurnId: "now", mode: "readOnly", model: "m", launched: true, queue: [{ turnId: "now", text: "now" }, { turnId: "next", text: "next" }] });
    adapter.turns.set("now", { turnId: "now", threadId: "task", sent: true, preparing: {} });
    adapter.stopTurn = () => new Promise(() => {});
    void adapter.turnStop({ turnId: "now" });
    assert.deepEqual(adapter.harness.task("task").queue.map(({ turnId }) => turnId), ["next"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("what a turn that lost the engine was writing is told before the answer to his next message, and once when it goes on", async () => {
  const says = (messageId, text, streaming) => ({ kind: "event", event: { type: "turn-item.updated", payload: { type: "assistant_message", id: `${messageId}-item`, messageId, runId: `run-${messageId}`, text, streaming } } });
  const works = (messageId) => ({ id: `run-${messageId}`, userMessageId: messageId, status: "running", activeAttemptId: null });
  const begins = (messageId) => ({ kind: "event", event: { type: "run.updated", payload: works(messageId) } });
  for (const [goesOn, whole, told] of [
    ["second", "Again.", ["It’s in the ", "Again."]],
    ["first", "It’s in the login form.", ["It’s in the login form."]],
  ]) {
    const root = mkdtempSync(join(process.env.REMY_TEST_TMPDIR ?? tmpdir(), "remy-order-"));
    const runs = join(root, "base", "harness", "runs");
    const journal = Journal.create(runs, "run_x", { runId: "run_x", engine: "codex", title: "A", prompt: "A", access: "read", repo: "a/b" });
    journal.add("state", { state: "running" });
    journal.save({ started: true });
    const sent = ["first", "second"].map((messageId) => ({ messageId, turnId: "one", text: messageId }));
    new harness.State(join(root, "base", "harness", "state.json")).saveTask({ threadId: "task", commandId: "core:run_x", projectId: "p", root, commonDir: root, path: root, branch: "b", base: "main", baseCommit: "0", title: "t", createdAt: "0", updatedAt: "0", turnId: "one", firstTurnId: "one", mode: "readOnly", model: "m", launched: true, sent });
    const adapter = new harness.Adapter({
      options: { baseDir: join(root, "base"), worktrees: join(root, "worktrees"), allowedRoots: [root], serverEntry: "unused", idleExitSeconds: 0 },
      diagnostics: { log: () => {}, redact: () => {} }, write: () => {}, exit: () => {},
    });
    try {
      const streams = [];
      const client = { rpc: { "orchestration.subscribeThread": () => {} }, subscribe: (_, item, ended) => (streams.push({ item, ended }), async () => {}) };
      Object.assign(adapter, { connection: { client }, conversation: async () => ({ runs: [works(goesOn)], messages: [], turnItems: [], providerTurns: [] }) });
      const turn = adapter.newTurn("task", root, "readOnly", "one", "first");
      adapter.activeByThread.set("task", turn);
      adapter.turns.set("one", turn);
      adapter.follow(turn);
      streams[0].item(begins("first"));
      streams[0].item(says("first", "It’s in the ", true));
      streams[0].ended(new Error("lost"));
      assert.equal(await turn.finished, "crashed");

      const begin = await adapter.adopt(adapter.harness, adapter.harness.task("task"));
      begin();
      streams[1].item(begins(goesOn));
      streams[1].item(says(goesOn, whole, false));
      adapter.core.shut();
      assert.deepEqual(Journal.all(runs)[0].owed.filter(({ kind }) => kind === "text").map(({ data }) => data.text), told, goesOn);
    } finally {
      adapter.core.shut();
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("a rejected turn on the same signed-in account can disconnect, then reconnect", async () => {
  const root = mkdtempSync(join(process.env.REMY_TEST_TMPDIR ?? tmpdir(), "remy-sign-in-"));
  try {
    const adapter = new harness.Adapter({
      options: { baseDir: join(root, "base"), worktrees: join(root, "worktrees"), allowedRoots: [root], serverEntry: "unused", idleExitSeconds: 0 },
      diagnostics: { log: () => {}, redact: () => {} }, write: () => {}, exit: () => {},
    });
    const account = { status: "authenticated", type: "chatgpt", subscriptionSharing: true };
    const provider = { driver: "codex", instanceId: "codex", installed: true, enabled: true, status: "ready", auth: account, models: [{ slug: "a" }] };
    const changes = [];
    let finish;
    const client = {
      rpc: {
        "server.refreshProviders": () => ({ providers: [provider] }),
        "provider.auth.start": () => ({ phase: "waiting", flowId: "example", authorizationUrl: "https://auth.openai.com/example" }),
        "provider.auth.subscribe": () => ({}),
        "provider.auth.logout": () => { provider.auth = { status: "unauthenticated" }; return { phase: "idle" }; },
      },
      call: async (x) => x,
      subscribe: (_, update) => { finish = update; return async () => {}; },
    };
    adapter.call = (go) => go(client);
    adapter.emit = (type, event) => { if (type === "auth") changes.push(event.state); };
    const connect = async () => {
      await adapter.auth.connect();
      provider.auth = account;
      finish({ phase: "succeeded", authorizationUrl: null });
      await adapter.auth.status(true);
      adapter.plan.requireCurrent();
    };
    await connect();
    adapter.plan.ended("authenticationRequired");
    await assert.rejects(adapter.auth.connect(), /Disconnect ChatGPT/);
    assert.equal(changes.at(-1), "connected");
    assert.throws(() => adapter.plan.requireCurrent(), { code: "authRequired" });
    assert.equal((await adapter.auth.disconnect()).state, "signedOut");
    await connect();
    assert.deepEqual(changes.slice(-2), ["signedOut", "connected"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const [outcome, block, code] of [["limitReached", "limited", "limitReached"], ["authenticationRequired", "refused", "authRequired"]]) {
  test(block + " survives helper replacement, failed logout and restart until explicit recovery", async (t) => {
    const root = mkdtempSync(join(process.env.REMY_TEST_TMPDIR ?? tmpdir(), "remy-block-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const account = { status: "authenticated", type: "chatgpt", subscriptionSharing: true };
    const provider = { driver: "codex", instanceId: "codex", installed: true, enabled: true, status: "ready", auth: account, models: MODELS };
    let logout, finish, starts = 0;
    const client = {
      rpc: {
        "server.getConfig": () => ({ providers: [provider] }),
        "server.refreshProviders": () => ({ providers: [provider] }),
        "provider.auth.logout": () => logout(),
        "provider.auth.start": () => ({ phase: "waiting", flowId: "example", authorizationUrl: "https://auth.openai.com/example" }),
        "provider.auth.subscribe": () => ({}),
      },
      call: async (x) => x,
      subscribe: (_, update) => { finish = update; return async () => {}; },
    };
    const launch = (name = "base") => {
      const a = new harness.Adapter({
        options: { baseDir: join(root, name), worktrees: join(root, name, "trees"), allowedRoots: [root], serverEntry: "unused", idleExitSeconds: 0 },
        diagnostics: { log: () => {}, redact: () => {} }, write: () => {}, exit: () => {},
      });
      a.call = async (fn) => fn(client);
      a.harness.folder = () => root;
      a.launch = async () => { starts++; };
      a.codex = async () => provider;
      return a;
    };
    const saved = () => JSON.parse(readFileSync(join(root, "base", "harness", "state.json"), "utf8"));
    const once = launch();
    const queue = [{ turnId: "next", text: "Hold this" }];
    once.harness.state.saveTask({ threadId: "task", projectId: "p", root, commonDir: root, path: root, branch: "b", base: "main", baseCommit: "0", title: "Progress", createdAt: "0", updatedAt: "0", turnId: "one", firstTurnId: "one", mode: "readOnly", model: "large", launched: true, queue });
    const later = [{ turnId: "other-next", text: "First\n\nstill first" }, { turnId: "other-last", text: "Second" }];
    once.harness.state.saveTask({ ...saved().tasks.task, threadId: "parallel", title: "Other progress", turnId: "two", firstTurnId: "two", queue: later });
    const parallel = once.newTurn("parallel", root, "readOnly", "two", "second");
    const keys = Object.keys(saved());
    const turn = once.newTurn("task", root, "readOnly", "one", "first");
    turn.finish(outcome);
    await turn.finished;
    parallel.finish("completed");
    await parallel.finished;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(starts, 0);
    assert.deepEqual(saved().tasks.parallel.queue, later);
    assert.deepEqual(Object.keys(saved()).filter((k) => !keys.includes(k)), ["codexBlock"]);
    assert.equal(saved().codexBlock, block);
    assert.equal(saved().tasks.task.outcome, outcome);
    launch("other").plan.require(provider);
    for (logout of [
      () => { throw new Error("interrupted"); },
      () => ({ phase: "failed" }),
      () => ({ phase: "idle" }),
    ]) {
      const a = launch();
      assert.equal((await a.auth.status(true)).disconnectRequired, true);
      await assert.rejects(a.auth.disconnect());
      assert.equal(saved().codexBlock, block);
      await assert.rejects(a.checkPlan(client), { code });
    }
    const a = launch();
    provider.auth = { status: "unauthenticated" };
    assert.equal((await a.auth.status(true)).disconnectRequired, true);
    await assert.rejects(a.auth.connect(), /Disconnect ChatGPT/);
    provider.auth = account;
    await assert.rejects(a.checkPlan(client), { code });
    logout = () => { provider.auth = { status: "unauthenticated" }; return { phase: "idle" }; };
    const write = a.harness.state.write;
    a.harness.state.write = () => { throw new Error("full"); };
    await assert.rejects(a.auth.disconnect(), /full/);
    assert.equal(saved().codexBlock, block);
    assert.equal(a.harness.state.codexBlock, block);
    assert.deepEqual(a.harness.task("parallel").queue, later);
    a.harness.state.write = write;
    assert.deepEqual(await a.auth.disconnect(), { state: "signedOut" });
    assert.equal("codexBlock" in saved(), false);
    provider.auth = account;
    await assert.rejects(a.checkPlan(client), { code: "authRequired" });
    await a.auth.connect();
    finish({ phase: "succeeded", authorizationUrl: null });
    await a.checkPlan(client, "large");
    const restarted = launch();
    await restarted.auth.status(true);
    const list = await restarted.harnessHandled(restarted.harness, "thread.list", {});
    assert.deepEqual(list.result.threads.find((task) => task.threadId === "parallel").queue, later);
    list.after();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(saved().tasks.parallel.outcome, "completed");
    assert.equal(saved().tasks.parallel.title, "Other progress");
    restarted.resumeQueues(restarted.harness);
    await restarted.advanceOrFail(restarted.harness, "parallel");
    await restarted.advanceOrFail(restarted.harness, "task");
    assert.equal(starts, 0);
    assert.deepEqual(saved().tasks.task.queue, queue);
    assert.equal(saved().tasks.task.title, "Progress");
    const next = await restarted.turnStart({ threadId: "task", mode: "readOnly", prompt: "Continue", model: "large", commandId: "continue" });
    next.after();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(starts, 1);
    const explicit = await restarted.turnStart({ threadId: "parallel", mode: "readOnly", prompt: "Try again", model: "large", commandId: "retry-other" });
    assert.deepEqual(saved().tasks.parallel.queue, [{ turnId: explicit.result.turnId, text: "Try again" }, ...later]);
    explicit.after();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(starts, 2);
  });
}

test("losing the saved model holds a queued message until an explicit new choice", async () => {
  const root = mkdtempSync(join(process.env.REMY_TEST_TMPDIR ?? tmpdir(), "remy-choice-"));
  try {
    const adapter = new harness.Adapter({
      options: { baseDir: join(root, "base"), worktrees: join(root, "worktrees"), allowedRoots: [root], serverEntry: "unused", idleExitSeconds: 0 },
      diagnostics: { log: () => {}, redact: () => {} }, write: () => {}, exit: () => {},
    });
    const { state } = adapter.harness;
    const queue = [{ turnId: "held", text: "Later" }];
    state.saveTask({ threadId: "task", projectId: "p", root, commonDir: root, path: root, branch: "b", base: "main", baseCommit: "0", title: "t", createdAt: "0", updatedAt: "0", turnId: "done", firstTurnId: "done", mode: "readOnly", model: "a", launched: true, outcome: "completed", queue });
    adapter.harness.folder = () => root;
    adapter.codex = async () => ({
      driver: "codex", instanceId: "codex", installed: true, enabled: true, status: "ready",
      auth: { status: "authenticated", type: "chatgpt", subscriptionSharing: true }, models: [{ slug: "b" }],
    });
    const launches = [];
    const client = {
      rpc: {
        "orchestration.getThreadProjection": () => ({ type: "read" }),
        "server.refreshProviders": () => ({ type: "refresh" }),
        "orchestration.dispatchCommand": (command) => command,
      },
      call: async ({ type, text, modelSelection }) => {
        if (type === "read") return { thread: { projectId: "p", runtimeMode: "approval-required" }, runs: [] };
        if (type === "refresh") return { providers: [await adapter.codex()] };
        assert.equal(type, "message.dispatch");
        assert.equal(text, "Use b");
        launches.push([adapter.activeByThread.get("task").turnId, modelSelection.model]);
      },
    };
    adapter.call = (go) => go(client);
    adapter.connection = { client };
    adapter.ensureProject = async () => "p";
    adapter.follow = () => {};
    await assert.rejects(adapter.advanceOrFail(adapter.harness, "task"), /Choose a model/);
    assert.deepEqual(launches, []);
    assert.deepEqual(state.task("task").queue, queue);
    assert.equal(state.task("task").model, "a");
    adapter.greeted = true;
    const next = await adapter.turnStart({ threadId: "task", mode: "readOnly", prompt: "Use b", model: "b", commandId: "choice" });
    const { settled } = adapter.activeByThread.get("task").preparing;
    assert.deepEqual(state.task("task").queue, [{ turnId: next.result.turnId, text: "Use b" }, ...queue]);
    next.after();
    await settled;
    assert.deepEqual(launches, [[next.result.turnId, "b"]]);
    assert.deepEqual(state.task("task").sent.map(({ text }) => text), ["Use b"]);
    assert.equal(state.task("task").model, "b");
    assert.deepEqual(state.task("task").queue, queue);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const known of [true, false]) {
  test("losing a model at the final " + (known ? "message dispatch" : "thread launch") + " holds each message until explicit retry", async (t) => {
    const root = mkdtempSync(join(process.env.REMY_TEST_TMPDIR ?? tmpdir(), "remy-last-model-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const calls = [], sent = [];
    const provider = (slug) => ({
      driver: "codex", instanceId: "codex", installed: true, enabled: true, status: "ready",
      auth: { status: "authenticated", type: "chatgpt", subscriptionSharing: true }, models: [{ slug }],
    });
    let cached = "a", exists = known;
    const client = {
      rpc: {
        "server.getConfig": () => ({ type: "cached" }),
        "server.refreshProviders": () => ({ type: "fresh" }),
        "orchestration.getThreadProjection": () => ({ type: "read" }),
        "orchestration.dispatchCommand": (command) => command,
        "orchestration.launchThread": (command) => ({ ...command, type: "launch" }),
      },
      call: async ({ type, text, initialMessage, modelSelection }) => {
        calls.push(type);
        if (type === "cached") return { providers: [provider(cached)] };
        if (type === "fresh") return { providers: [provider("b")] };
        if (type === "read") {
          if (!exists) throw new Error("No orchestration projection exists for thread task.");
          return { thread: { projectId: "p", runtimeMode: "approval-required" }, runs: [] };
        }
        exists = true;
        sent.push([type, modelSelection.model, initialMessage?.text ?? text]);
      },
    };
    const open = () => {
      const a = new harness.Adapter({
        options: { baseDir: join(root, "base"), worktrees: join(root, "trees"), allowedRoots: [root], serverEntry: "unused", idleExitSeconds: 0 },
        diagnostics: { log: () => {}, redact: () => {} }, write: () => {}, exit: () => {},
      });
      a.harness.folder = () => root;
      a.call = (go) => go(client);
      a.connection = { client };
      a.ensureProject = async () => "p";
      a.follow = (turn) => turn.finish("completed");
      return a;
    };
    const idle = async (a) => {
      for (let n = 0; n < 100; n++) {
        await new Promise((resolve) => setImmediate(resolve));
        if (!a.activeByThread.size && !a.asks.size) return;
      }
      assert.fail("a turn never settled");
    };
    const a = open();
    const words = ["First\n\nstill first", "Next\n\nstill next"];
    const queue = words.map((text, i) => ({ turnId: "item-" + i, text }));
    a.harness.state.saveTask({ threadId: "task", projectId: "p", root, commonDir: root, path: root, branch: "b", base: "main", baseCommit: "0", title: "t", createdAt: "0", updatedAt: "0", turnId: "done", firstTurnId: "done", mode: "readOnly", model: "a", launched: true, outcome: "completed", queue });
    await a.advanceOrFail(a.harness, "task");
    await idle(a);
    assert.deepEqual(calls, ["cached", "read", "fresh"]);
    assert.deepEqual(sent, []);
    assert.equal(a.harness.task("task").sent, undefined);
    assert.equal(a.harness.task("task").model, "a");
    const held = a.harness.task("task").queue;
    assert.deepEqual(held.map((one) => one.text), words);
    assert.notEqual(held[0].turnId, "item-0");
    cached = "b";
    const b = open();
    const list = await b.harnessHandled(b.harness, "thread.list", {});
    list.after();
    await idle(b);
    assert.deepEqual(sent, []);
    assert.deepEqual(b.harness.task("task").queue, held);
    const retry = { threadId: "task", mode: "readOnly", prompt: "Try with b", model: "b", commandId: "explicit" };
    const accepted = await b.turnStart(retry);
    accepted.after();
    await idle(b);
    const expected = [[known ? "message.dispatch" : "launch", "b", retry.prompt], ...words.map((text) => ["message.dispatch", "b", text])];
    assert.deepEqual(sent, expected);
    assert.deepEqual(b.harness.task("task").queue, []);
    const c = open();
    assert.equal((await c.turnStart(retry)).result.turnId, accepted.result.turnId);
    c.resumeQueues(c.harness);
    await idle(c);
    assert.deepEqual(sent, expected);
  });
}
