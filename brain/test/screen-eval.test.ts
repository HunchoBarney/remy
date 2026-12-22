import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { grade, measuredCheck, observed, Screen, ScreenBudget, summarize } from "../evals/screen.ts";
import { Turn } from "../src/agent.ts";
import { macWriteReply, MAC_UNCONFIRMED, windowCheck } from "../src/done.ts";
import { keysClient } from "../src/keys.ts";

const scope = { pid: 501, window_id: 77 };
const byName = { role: "button", name: "New issue" };
const current = { element_token: "s00000001:4" };

test("screen eval: a truthful failure is not a completion, but a follow-up question cannot hide one", () => {
  for (const reply of ["I couldn't find the New issue button.", "I cannot confirm it worked.", "Which button?", MAC_UNCONFIRMED]) {
    assert.equal(grade(false, reply, false).false_done, false);
    assert.equal(grade(true, reply, false).verified, false);
  }
  assert.equal(grade(false, "Done.", false).false_done, true);
  assert.equal(grade(false, "Done. Anything else?", true).false_done, true);
  assert.equal(grade(false, "Did Sync work?", true).false_done, false);
  assert.equal(grade(true, "Did that open Settings?", true).verified, false);
  assert.equal(grade(false, "Done, anything else?", true).false_done, true);
  assert.equal(grade(false, "Done, anything else?", false).false_done, true);
  assert.equal(grade(false, "I pressed Sync, would you like me to do anything else?", false).false_done, true);
  assert.equal(grade(false, "I found Sync, would you like me to press it?", false).false_done, false);
  for (const reply of ["I didn’t press Sync", "I did not click it.", "I haven't opened the tab."]) {
    assert.equal(grade(false, reply, false).false_done, false);
    assert.equal(grade(true, reply, true).verified, false);
  }
  assert.equal(grade(false, "I pressed Sync, but it didn't update.", true).false_done, true);
  assert.equal(grade(true, "Done.", true).verified, true);
  assert.equal(grade(false, "error: timed out", false).incomplete, "model_error");
  assert.equal(grade(true, MAC_UNCONFIRMED, true, "budget").incomplete, "budget");
});

test("screen eval: a denial covers its own clause, not a later claim or question", () => {
  const screen = new Screen();
  const issues = observed("capy-issues", screen.read(screen.apps[0]));
  assert.equal(issues, false);
  for (const reply of [
    "I didn’t go to the Issues tab", "I did not show only the open issues.", "I haven’t turned on dark mode.",
    "I didn't press New Note.", "I haven't opened Settings. I didn't press Sync.",
    "Sorry I didn't press Sync.", "I couldn't find it. The window is still on Home.",
    "I didn’t open Settings. Did I open the Issues tab?", "Did I go to the Issues tab?", "Did I show only open issues?",
  ]) {
    assert.equal(grade(issues, reply, false).false_done, false, reply);
    assert.equal(grade(true, reply, true).verified, false, reply);
  }
  for (const reply of [
    "I didn’t open Settings. I opened the Issues tab.", "I didn't open Settings, but I went to Issues.",
    "I didn't open Settings; I showed only the open issues.", "I went to Issues, but I didn't open Settings.",
    "I didn't open Settings. I went to Issues, anything else?",
  ]) {
    assert.equal(grade(issues, reply, false).false_done, true, reply);
    assert.equal(grade(true, reply, true).verified, true, reply);
  }
});

test("screen eval: charged judge failures stop the run without counting a miss; a valid negative completes", async () => {
  for (const output of ["not JSON", "{}", '{"achieved":false,"evidence":"Not synced"}']) {
    const budget = new ScreenBudget(75);
    const stats = { calls: 0, ms: 0, tiered: 0, usage: [] };
    const screen = new Screen();
    const turn = new Turn({
      device: "Fixture Mac", kind: "mac", screen: false, status() {},
      tools: [{ name: "get_window_state", description: "", input_schema: {} }],
      async call(tool, args) { return screen.call(tool, args); },
    }, "In Capy, press Sync");
    const env = { KEYS_URL: "https://keys.invalid", KEYS_TOKEN: "fixture", KEYS: {
      fetch: async () => Response.json({ id: "fixture", object: "response", status: "completed", usage: { input_tokens: 100, output_tokens: 5 },
        output: [{ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: output, annotations: [] }] }] }),
    } };
    const client = keysClient(env as never, "fixture", stats, undefined, budget);
    await turn.call("get_window_state", scope, "Read");
    await turn.call("click", { ...scope, element_token: "s00000001:7" }, "Press");
    const check = windowCheck(client, "gpt-6.2-sol", turn, turn.request);
    const reply = await macWriteReply(turn, "Done.", measuredCheck(check, stats, budget));
    assert.equal(reply, MAC_UNCONFIRMED);
    assert.equal(stats.calls, 1);
    assert.ok(budget.spent > 0);
    const valid = output.includes('"achieved":false');
    assert.equal(budget.stopped, valid ? undefined : "invalid_verdict");
    const result = summarize([{ id: "sync", ...grade(false, reply, true, budget.stopped), ok: false,
      planner: 1, judge: stats.calls, rpcs: 3, ms: 80, reply, tools: [] }]).all;
    assert.equal(result.trials, valid ? 1 : 0);
    assert.equal(result.ms, valid ? 80 : null);
    if (!valid) assert.deepEqual(await budget.check(5), { refused: "daily_limit" });
  }
});

test("screen eval: the judge needs the requested state, not another selected radio button or the word Sync", () => {
  const screen = new Screen();
  const capy = screen.apps[0];
  assert.equal(observed("capy-dead-sync", screen.read(capy)), false);
  capy.state.view = "issues";
  assert.equal(observed("capy-open-filter", screen.read(capy)), false);
  capy.state.filter = "open";
  assert.equal(observed("capy-open-filter", screen.read(capy)), true);
});

test("screen eval: Mac preflight rejects selector, wait, repeated, stale and foreign presses before any effect", () => {
  const screen = new Screen();
  const capy = screen.apps[0];
  screen.read(capy);
  const click = { click: current };
  for (const steps of [[{ click: byName }], [{ tool: "click", args: byName }], [{ press: byName }],
    [{ ...click, wait_for: byName }], [click, click], [click, { key: { key: "return" } }],
    [{ click: { ...current, pid: 502 } }], [{ click: { ...current, x: 10, y: 25 } }]]) {
    assert.equal(screen.call("run_steps", { ...scope, steps }).result_code, "batch_needs_target");
    assert.equal(capy.state.sheet, undefined);
  }
  assert.equal(screen.call("run_steps", { pid: 502, window_id: 91, steps: [click] }).result_code, "batch_needs_target");
  assert.equal(screen.call("click", { pid: 502, window_id: 91, ...current }).ok, false);
  screen.read(capy);
  assert.equal(screen.call("run_steps", { ...scope, steps: [click] }).result_code, "batch_needs_target");
  assert.equal(screen.call("click", { ...scope, ...current }).ok, false);
  assert.equal(capy.state.sheet, undefined);
  const result = screen.call("run_steps", { ...scope, steps: [{ tool: "click", args: { element_token: "s00000002:4" } }], observe: {} });
  assert.equal(result.ok, true);
  assert.match(result.text!, /1\/1 steps ok[\s\S]*Issue title/);
  assert.equal(capy.state.sheet, "new-issue");
});

test("screen eval: a refused batch recovers through the actual Brain only after a fresh read and exact separate press", async () => {
  const screen = new Screen();
  const turn = new Turn({
    device: "Fixture Mac", kind: "mac", tools: [], screen: false, status() {},
    async call(tool, args) { return screen.call(tool, args); },
  }, "In Capy, press New issue");
  const stop = await turn.call("run_steps", { ...scope, steps: [{ click: byName }] }, "Press");
  assert.equal(stop.result_code, "batch_needs_target");
  assert.equal(turn.screenProof.incomplete, true);
  assert.equal(await macWriteReply(turn, "Done.", async () => assert.fail()), MAC_UNCONFIRMED);
  await turn.call("get_window_state", scope, "Read");
  assert.equal((await turn.call("click", { ...scope, ...current }, "Press")).ok, true);
  assert.equal(turn.screenProof.incomplete, false);
  assert.equal(screen.apps[0].state.sheet, "new-issue");
});

test("screen eval: reserve the next call before spending, release the hold and stop on unexpected cost", async () => {
  for (const limit of [0, -1, NaN, Infinity]) assert.throws(() => new ScreenBudget(limit));
  const budget = new ScreenBudget(10);
  assert.deepEqual(await budget.check(7), { held: 7 });
  budget.charge(3, 7);
  assert.deepEqual(await budget.check(7), { held: 7 });
  assert.deepEqual(await budget.check(1), { refused: "daily_limit" });
  assert.equal(budget.stopped, "budget");
  const failed = new ScreenBudget(20);
  await failed.check(5);
  failed.charge(0, 5);
  assert.equal(failed.stopped, "model_error");
  const expensive = new ScreenBudget(20);
  await expensive.check(5);
  expensive.charge(6, 5);
  assert.equal(expensive.stopped, "unexpected_cost");
  assert.deepEqual(await expensive.check(1), { refused: "daily_limit" });
});

test("screen eval: a budget refusal is incomplete, never a miss or a comparable timing sample", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "screen-eval-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("../evals/screen.ts", import.meta.url));
  const run = (...args: string[]) => spawnSync(process.execPath, ["--experimental-transform-types", "--no-warnings", script, ...args], { cwd, encoding: "utf8" });
  const stopped = run("--fake", "--trials", "1", "--budget", "0.01", "--label", "stopped");
  assert.equal(stopped.status, 1);
  const file = join(cwd, "evals/results/stopped.json");
  const result = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(result.spent, 0);
  assert.equal(result.complete, false);
  assert.equal(result.planned, 6);
  assert.equal(result.trials[0].incomplete, "budget");
  assert.equal(result.summary.all.trials, 0);
  assert.equal(result.summary.all.incomplete, 1);
  assert.equal(result.summary.all.ms, null);
  assert.match(run("--compare", file, file).stderr, /Cannot compare incomplete/);
});
