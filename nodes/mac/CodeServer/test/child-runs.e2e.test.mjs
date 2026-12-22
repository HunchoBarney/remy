// What a running task may start, against the real T3 server: nothing as shipped, and once a tool is
// allowed, only runs that Stop and idle exit account for and that keep the task's own sandbox.
import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { agentTools, codexFrames, makeScratch, removeScratch, serverAllowing, sleep, startHelper } from "./harness.mjs";

const RUNNING = "[replay:turn_interrupt] Run sleep 30, then answer.";
const ASKS = "[replay:tool_call_read_only_on_request] Create .codex-probe-write-action.txt.";
const EDIT = { options: { remySandbox: "workspaceWrite" } };

const scratches = [];
const helpers = [];
const scratch = () => {
  const made = makeScratch();
  scratches.push(made);
  return made;
};
after(async () => {
  for (const helper of helpers) helper.child.stdin.end();
  await Promise.all(helpers.map((helper) => helper.exited));
  scratches.forEach(removeScratch);
});

const start = async (run, options) => {
  const helper = startHelper(run, options);
  helpers.push(helper);
  await helper.ok("hello", { protocol: 1 }, 60_000);
  return helper;
};

const codexGot = (run, method) =>
  codexFrames(run)
    .filter((entry) => entry.direction === "in" && entry.frame.method === method)
    .map((entry) => entry.frame.params);

const until = async (check, label) => {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (check()) return;
    await sleep(100);
  }
  assert.fail(`timed out waiting for ${label}`);
};

const startTask = async (run, helper, mode) => {
  const before = codexGot(run, "turn/start").length;
  const { turnId } = await helper.ok("turn.start", { cwd: run.workspace, prompt: RUNNING, mode });
  await until(() => codexGot(run, "turn/start").length > before, "the task to run");
  return turnId;
};

describe("what a running task may start", { timeout: 240_000 }, () => {
  test("as shipped, a task is given no T3 tools", async () => {
    const run = scratch();
    const helper = await start(run);
    await startTask(run, helper, "readOnly");
    assert.equal(await agentTools(run), undefined);
    for (const { config } of codexGot(run, "thread/start")) {
      assert.deepEqual(Object.keys(config).filter((key) => key.startsWith("mcp_servers")), []);
    }
    for (const { additionalContext } of codexGot(run, "turn/start")) {
      assert.deepEqual(Object.keys(additionalContext ?? {}).filter((key) => key.includes("orchestration")), []);
    }
  });

  test("only an allowed tool works, its runs stay in the task's sandbox, and Stop stops them", async () => {
    const run = scratch();
    const helper = await start(run, { server: serverAllowing(run, ["delegate_task", "create_threads"]) });
    const reading = await startTask(run, helper, "readOnly");
    const tools = await agentTools(run);
    assert.deepEqual((await tools.list()).sort(), ["create_threads", "delegate_task"]);
    assert.match((await tools.call("schedule_task", {})).error.message, /not found/);

    assert.ok((await tools.call("delegate_task", { task: RUNNING, mode: "async", target: EDIT })).result);
    assert.ok((await tools.call("create_threads", { threads: [{ prompt: RUNNING, target: EDIT }] })).result);
    await until(() => codexGot(run, "turn/start").length === 3, "both runs to start");
    for (const { sandboxPolicy, approvalPolicy } of codexGot(run, "turn/start")) {
      assert.deepEqual(sandboxPolicy, { type: "readOnly" });
      assert.equal(approvalPolicy, "never");
    }

    assert.deepEqual(await helper.ok("turn.stop", { turnId: reading }), { stopped: true });
    const threads = codexGot(run, "turn/start").map(({ threadId }) => threadId);
    const finished = codexFrames(run)
      .filter((entry) => entry.direction === "out" && entry.frame.method === "turn/completed")
      .map((entry) => entry.frame.params.threadId);
    assert.deepEqual([...new Set(finished)].sort(), [...new Set(threads)].sort(), "every run ended");
    await sleep(1_000);
    assert.equal(codexGot(run, "turn/start").length, 3, "nothing started again after Stop");
  });

  test("a run a finished task left behind holds off idle exit, and Stop on that task ends it", async () => {
    const run = scratch();
    const helper = await start(run, { idleExitSeconds: 2, server: serverAllowing(run, ["create_threads"]) });
    const { turnId } = await helper.ok("turn.start", { cwd: run.workspace, prompt: ASKS, mode: "workspaceWrite" });
    const approval = await helper.event("turn.approval", (params) => params.turnId === turnId);
    const tools = await agentTools(run);
    assert.ok((await tools.call("create_threads", { threads: [{ prompt: RUNNING, target: EDIT }] })).result);
    await until(() => codexGot(run, "turn/start").length === 2, "the run to start");
    assert.equal(codexGot(run, "turn/start")[1].sandboxPolicy.type, "workspaceWrite", "a task that may write can pass that on");
    await helper.ok("turn.answer", { turnId, approvalId: approval.params.approvalId, allow: true });
    const finished = await helper.event("turn.finished", (params) => params.turnId === turnId);
    assert.equal(finished.params.outcome, "completed");

    await sleep(4_000);
    assert.equal(helper.events("idle.exit").length, 0, "the helper stays while that run works");
    assert.deepEqual(await helper.ok("turn.stop", { turnId }), { stopped: true });
    assert.ok(codexGot(run, "turn/interrupt").some(({ threadId }) => threadId === codexGot(run, "turn/start")[1].threadId));
    await helper.event("idle.exit");
    assert.equal((await helper.exited).code, 0);
  });
});
