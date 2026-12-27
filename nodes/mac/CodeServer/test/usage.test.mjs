import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  accumulateCodexTurnTokenUsage,
  completeCodexTurnTokenUsage,
  getCodexTurnAccumulator,
  makeCodexTurnTokenUsageState,
} from "../../../../vendor/t3code/apps/server/src/provider/CodexTurnTokenUsage.ts";
import { Journal } from "../src/core/journal.ts";
import { CoreRuns } from "../src/core/runs.ts";
import { usedBy } from "../src/t3results.ts";

const tokens = ([inputTokens, cachedInputTokens, outputTokens]) => ({
  inputTokens, cachedInputTokens, outputTokens, reasoningOutputTokens: 0, totalTokens: inputTokens + outputTokens,
});

const replay = (providerThreadId) => {
  const state = makeCodexTurnTokenUsageState();
  let ordinal = 0;
  return (id, updates, { status = "completed", children = false } = {}) => {
    state.activeTurnId = id;
    getCodexTurnAccumulator(state, id).hasSubagents = children;
    for (const [total, last = total] of updates) {
      accumulateCodexTurnTokenUsage(state, id, { total: tokens(total), last: tokens(last) });
    }
    const turnTokenUsage = completeCodexTurnTokenUsage(state, id, status === "completed");
    return { id, providerThreadId, nodeId: id, ordinal: ++ordinal, startedAt: 1, status, turnTokenUsage };
  };
};

const child = (parentNodeId, childThreadId) => ({
  parentNodeId, childThreadId, providerThreadId: childThreadId, origin: "provider_native", status: "completed",
});
const count = (tree, known = [], inventory) => usedBy("root", async (id) => tree[id], () => known, async () => inventory);

test("replayed cumulative notifications and later turns yield replacement totals, not sums of snapshots", async () => {
  const turn = replay("root");
  const first = turn("a", [[[70, 20, 7]], [[100, 40, 10], [30, 20, 3]], [[100, 40, 10], [30, 20, 3]]]);
  const root = { providerTurns: [first], subagents: [] };
  assert.deepEqual(await count({ root }), { input: 100, cached: 40, output: 10 });
  root.providerTurns.push(turn("b", [[[120, 48, 15], [20, 8, 5]]]));
  assert.deepEqual(await count({ root }), { input: 120, cached: 48, output: 15 });
});

test("an interruption prevents a complete retry total; a cancellation before start does not", async () => {
  const turn = replay("root");
  const stopped = turn("a", [[[70, 20, 7]]], { status: "interrupted" });
  const retry = turn("b", [[[100, 40, 10], [30, 20, 3]]]);
  const root = { providerTurns: [stopped, retry], subagents: [] };
  assert.equal(await count({ root }), undefined);
  assert.equal(stopped.turnTokenUsage.usageStatus, "partial");
  assert.equal(stopped.turnTokenUsage.inputTokens, 70);
  const cancelled = { startedAt: null, status: "cancelled" };
  const next = replay("root")("c", [[[30, 20, 3]]]);
  assert.deepEqual(await count({ root: { providerTurns: [cancelled, next], subagents: [] } }), { input: 30, cached: 20, output: 3 });
});

const family = () => {
  const turn = replay("worker");
  return {
    root: {
      providerTurns: [replay("root")("a", [[[100, 40, 10]]], { children: true })],
      subagents: [child("a", "worker"), child("a", "worker")],
    },
    worker: {
      providerThreads: [{ id: "worker", forkedFrom: { providerThreadId: "root", providerTurnId: "a" } }],
      providerTurns: [turn("b", [[[15, 6, 4]]], { children: true }), turn("c", [[[20, 8, 5], [5, 2, 1]]])],
      subagents: [child("b", "leaf")],
    },
    leaf: { providerTurns: [replay("leaf")("d", [[[12, 4, 1]]])], subagents: [] },
  };
};

test("a reused worker and its helper reach runner.report once under the task's session, also after reconnect", async (t) => {
  const root = mkdtempSync(join(process.env.REMY_TEST_TMPDIR ?? tmpdir(), "remy-usage-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const journal = Journal.create(root, "run_a", { runId: "run_a", engine: "codex", thread: "thread" });
  journal.save({ started: true });
  journal.add("state", { state: "done" });
  const sent = [], reads = [], tree = family();
  const core = new CoreRuns({
    root, shown: root, send: (text) => sent.push(JSON.parse(text)),
    host: {
      idle: () => {}, log: assert.fail, parallel: 1, look: () => ({ threadId: "root" }), changes: async () => undefined,
      usage: (id) => usedBy(id, async (thread) => (reads.push(thread), tree[thread]), () => ["worker", "leaf"]),
    },
  });
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      core.connect("Mac", []);
      core.receive(JSON.stringify({ type: "runner.ready", acked: { run_a: 1 }, commands: [] }), false);
      await setImmediate();
      core.disconnect();
    }
    const report = { type: "runner.report", run: "run_a", seq: 2, reports: [{ type: "usage", usage: { input: 132, cached: 52, output: 16, session: "root" } }] };
    assert.deepEqual(sent.filter(({ type }) => type === "runner.report"), [report, report]);
    assert.deepEqual(reads, ["root", "worker", "leaf"]);
  } finally {
    core.shut();
  }
});

test("missing, unrelated, active or uncounted helpers cannot make a complete report", async () => {
  for (const change of [
    (tree) => delete tree.leaf,
    (tree) => tree.worker.subagents.pop(),
    (tree) => tree.worker.subagents[0].parentNodeId = "c",
    (tree) => tree.worker.subagents[0].status = "running",
    (tree) => tree.worker.subagents[0].childThreadId = null,
    (tree) => tree.worker.subagents[0].origin = "app_owned",
    (tree) => tree.root.providerTurns.push({ status: "pending", startedAt: null }),
    (tree) => tree.leaf.providerTurns[0].providerThreadId = "other",
    (tree) => tree.leaf.providerTurns.pop(),
    (tree) => tree.leaf.providerTurns[0] = replay("leaf")("d", []),
    (tree) => tree.leaf.providerTurns[0] = replay("leaf")("d", [[[12, 4, 1]]], { status: "interrupted" }),
    (tree) => tree.leaf.subagents.push(child("d", "root")),
  ]) {
    const tree = family();
    change(tree);
    assert.equal(await count(tree), undefined, String(change));
  }
  assert.equal(await count(family(), ["unlinked"]), undefined);
});

test("aliases of the same provider session cannot count it twice", async () => {
  const tree = family();
  tree.worker.subagents.push({ ...child("b", "alias"), providerThreadId: "leaf" });
  tree.alias = tree.leaf;
  assert.equal(await count(tree), undefined);
});

test("a later parent turn can interact with a helper still linked to the original turn", async () => {
  const tree = family();
  const turn = replay("root");
  const spawn = turn("a", [[[100, 40, 10]]], { children: true });
  const interact = turn("again", [[[110, 42, 13], [10, 2, 3]]], { children: true });
  tree.root.providerTurns = [interact, spawn];
  tree.root.subagents = [child("a", "worker")];
  assert.deepEqual(await count(tree), { input: 142, cached: 54, output: 19 });
  interact.providerThreadId = "other";
  assert.equal(await count(tree), undefined);
});

test("a reopened helper's current link replaces its first one, but the original fork remains", async () => {
  const tree = family();
  const turn = replay("root");
  tree.root.providerTurns = [
    turn("a", [[[100, 40, 10]]], { children: true }),
    turn("again", [[[110, 42, 13], [10, 2, 3]]]),
  ];
  tree.root.subagents = [child("again", "worker")];
  const { forkedFrom } = tree.worker.providerThreads[0];
  assert.deepEqual(await count(tree), { input: 142, cached: 54, output: 19 });
  const [first, second] = tree.worker.providerTurns;
  tree.worker.providerTurns = [second, first];
  assert.deepEqual(await count(tree), { input: 142, cached: 54, output: 19 });
  tree.worker.providerTurns = [{ ...second, ordinal: 3 }, first];
  assert.equal(await count(tree), undefined);
  tree.worker.providerTurns = [first, second];
  forkedFrom.providerTurnId = "other";
  assert.equal(await count(tree), undefined);
  forkedFrom.providerTurnId = "a";
  tree.worker.providerTurns.pop();
  assert.equal(await count(tree), undefined);
});

test("a native worker can message its root without spawning another worker", async () => {
  const tree = family();
  tree.worker.subagents = [];
  delete tree.leaf;
  const member = (id, parentThreadId) => ({
    id, activeRunId: null, status: "idle",
    lineage: { parentThreadId, relationshipToParent: parentThreadId ? "subagent" : null },
  });
  const inventory = [member("root", null), member("worker", "root")];
  assert.deepEqual(await count(tree, ["worker"], inventory), { input: 120, cached: 48, output: 15 });
  const [first, second] = tree.worker.providerTurns;
  tree.worker.providerTurns = [second, first];
  assert.deepEqual(await count(tree, ["worker"], inventory), { input: 120, cached: 48, output: 15 });
  tree.worker.providerTurns = [first, { ...second, ordinal: 3 }];
  assert.equal(await count(tree, ["worker"], inventory), undefined);
  tree.worker.providerTurns = [first, second];
  assert.equal(await count(tree, ["worker"]), undefined);
  assert.equal(await count(tree, ["worker", "lost"], inventory), undefined);
  assert.equal(await count(tree, ["worker"], [...inventory, member("lost", "worker")]), undefined);
  assert.equal(await count(tree, ["worker"], [inventory[0]]), undefined);
  assert.equal(await count(tree, ["worker"], [inventory[0], member("worker", "unknown")]), undefined);
  assert.equal(await count(tree, ["worker"], [inventory[0], { ...inventory[1], activeRunId: "running" }]), undefined);
});

test("native worker ordinals must be distinct and start at one", async () => {
  const tree = family();
  const [first, second] = tree.worker.providerTurns;
  tree.worker.providerTurns = [first, { ...second, ordinal: 1 }];
  assert.equal(await count(tree), undefined);
  tree.worker.providerTurns = [second, { ...first, ordinal: 3 }];
  assert.equal(await count(tree), undefined);
});

test("a delegated thread counts even without Codex's native helper flag", async () => {
  const tree = family();
  tree.root.providerTurns[0].turnTokenUsage.hasSubagents = false;
  tree.root.subagents = [{ ...child("a", "worker"), origin: "app_owned", providerThreadId: null }];
  assert.deepEqual(await count(tree), { input: 132, cached: 52, output: 16 });
  delete tree.worker;
  assert.equal(await count(tree), undefined);
});

test("unknown cache reads aren't zero and do not discard reported input and output", async () => {
  const tree = family();
  delete tree.worker.providerTurns[0].turnTokenUsage.cachedInputTokens;
  assert.deepEqual(await count(tree), { input: 132, output: 16 });
  const noCache = replay("root")("a", [[[12, 0, 1]]]);
  assert.deepEqual(await count({ root: { providerTurns: [noCache], subagents: [] } }), { input: 12, output: 1, cached: 0 });
});
