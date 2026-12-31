// Tasks while they run: adding to one, answering its questions, waiting for a place, and the agents it starts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe } from "node:test";
import { isolated } from "./isolated.mjs";
import { agentTools, codexFrames, codexPids, descendants, isAlive, makeScratch, removeScratch, serverAllowing, sleep, startHelper } from "./harness.mjs";
import { plainRepo } from "./repos.mjs";

const RUNS_ON = "[replay:turn_interrupt] Run sleep 30, then answer.";
const APPROVAL = "[replay:tool_call_read_only_on_request] Create .codex-probe-write-action.txt.";
const SCENARIOS = "simple,turn_interrupt,tool_call_read_only_on_request,message_steering,plan_questions,subagent_v2,subagent_v2_approval";

// Each test's engines go with it: together they take more memory than a computer has.
const { test, fixture } = isolated(() => ({ helpers: [], scratches: [] }), async ({ helpers, scratches }) => {
  for (const helper of helpers) helper.child.stdin.end();
  await Promise.all(helpers.map((helper) => helper.exited));
  scratches.forEach(removeScratch);
});
const scratch = () => {
  const run = makeScratch();
  fixture().scratches.push(run);
  run.repo = plainRepo(run.root, "project");
  run.worktrees = join(run.root, "worktrees");
  return run;
};
const start = async (run, args = [], options = {}) => {
  const helper = startHelper(run, { ...options, env: { FAKE_CODEX_SCENARIOS: SCENARIOS, ...options.env }, args: ["--worktrees", run.worktrees, "--user-home", run.home, ...args] });
  fixture().helpers.push(helper);
  await helper.ok("hello", { protocol: 1 }, 60_000);
  const { projectId } = await helper.ok("project.open", { path: run.repo });
  helper.task = (prompt, params = {}) => helper.ok("turn.start", { prompt, mode: "workspaceWrite", workspace: { projectId }, ...params }, 60_000);
  helper.say = (threadId, text, delivery) => helper.ok("turn.message", { threadId, text, delivery }, 60_000);
  helper.ended = async (turnId) => (await helper.event("turn.finished", (event) => event.turnId === turnId, 60_000)).params.outcome;
  helper.asked = async (turnId) => (await helper.event("turn.approval", (event) => event.turnId === turnId, 60_000)).params;
  helper.thread = async (threadId) => (await helper.ok("thread.list", {})).threads.find((thread) => thread.threadId === threadId);
  return helper;
};
const received = (run, method) => codexFrames(run).filter(({ direction, frame }) => direction === "in" && frame.method === method).map(({ frame }) => frame.params);
const inputs = (run) => received(run, "turn/start").map(({ input }) => input.map(({ text }) => text).join(""));
/** Codex has said that it began, and T3 has had time to hear it. */
const underWay = async (run) => {
  await until(() => codexFrames(run).some(({ direction, frame }) => direction === "out" && frame.method === "turn/started"), "the turn to begin");
  await sleep(1_000);
};
const savedRow = (run, sql, threadId) => {
  const db = new DatabaseSync(join(run.base, "userdata", "statev2.sqlite"), { readOnly: true });
  try {
    return db.prepare(sql).get(threadId);
  } finally {
    db.close();
  }
};
const providerStarted = (run, threadId) =>
  !!savedRow(run, "SELECT 1 FROM orchestration_v2_projection_provider_turns WHERE thread_id = ? AND run_attempt_id IS NOT NULL", threadId);
const openingItem = (run, threadId) =>
  savedRow(run, "SELECT turn_item_id AS id FROM orchestration_v2_projection_turn_items WHERE thread_id = ? AND type = 'user_message' ORDER BY ordinal LIMIT 1", threadId).id;
const holdNewThreads = (run) => {
  const marker = join(run.root, "codex.ndjson.hold-threads");
  writeFileSync(marker, "");
  return () => unlinkSync(marker);
};
const reached = (run, text) => until(() => inputs(run).includes(text), `${text} at Codex`);
const until = async (ready, label, interval = 50) => {
  for (const end = Date.now() + 60_000; Date.now() < end; await sleep(interval)) if (ready()) return;
  throw new Error(`timed out waiting for ${label}`);
};

describe("adding to a task", { timeout: 900_000, concurrency: 2 }, () => {
  test("a message for a task that is still being made joins its first one", async () => {
    const run = scratch();
    const helper = await start(run);
    const { turnId, threadId } = await helper.task("Begin.");
    assert.deepEqual(await helper.say(threadId, "And this.", "steer"), { turnId, threadId });
    assert.equal(await helper.ended(turnId), "completed");
    assert.deepEqual(inputs(run), ["Begin.\n\nAnd this."]);
  });

  test("a message into a turn that is well under way is steered, not started", async () => {
    const run = scratch();
    const helper = await start(run);
    const { turnId, threadId } = await helper.task("[replay:message_steering] Begin.");
    await until(() => received(run, "turn/start").length === 1, "the turn at Codex");
    assert.deepEqual(await helper.say(threadId, "Say this instead.", "steer"), { turnId, threadId });
    await until(() => received(run, "turn/steer").length === 1, "the message at Codex");
    assert.equal(received(run, "turn/start").length, 1);
    assert.equal(await helper.ended(turnId), "completed");
    const { items } = await helper.ok("thread.read", { threadId });
    assert.deepEqual(items.filter(({ kind }) => kind === "user").map(({ text }) => text), ["[replay:message_steering] Begin.", "Say this instead."]);
  });

  for (const [how, end] of [["was closed", (helper) => helper.ok("shutdown", {}, 60_000)], ["crashed", (helper) => helper.child.kill("SIGKILL")]]) {
    for (const answered of [true, false]) {
      test(`a message the agent hadn't read when Remy ${how} runs once after that${answered ? "" : ", also when he had no answer yet"}`, async () => {
        const run = scratch();
        let helper = await start(run);
        const { turnId, threadId } = await helper.task(RUNS_ON);
        await until(() => received(run, "turn/start").length === 1, "the turn at Codex");
        await until(() => providerStarted(run, threadId), "the opening provider turn to be saved");
        const say = (commandId, text) => helper.ok("turn.message", { threadId, text, delivery: "steer", commandId }, 60_000);
        const file = join(run.base, "harness", "state.json");
        const saved = () => JSON.parse(readFileSync(file, "utf8"));
        if (answered) assert.deepEqual(await say("unread", "And this."), { turnId, threadId });
        else {
          say("unread", "And this.").catch(() => {});
          await until(() => saved().tasks[threadId].sent.some(({ commandId }) => commandId === "unread"), "the message to be noted");
        }
        const queued = answered ? await helper.say(threadId, "After that.", "queue") : undefined;
        await end(helper);
        await helper.exited;

        helper = await start(run);
        const { status, turnId: next } = await helper.thread(threadId);
        assert.ok(["queued", "running"].includes(status), status);
        assert.notEqual(next, turnId);
        const again = await say("unread", "And this.");
        // Closing may still have answered it.
        if (again.turnId !== next && again.turnId !== turnId) {
          const { queue = [], sent = [], turnId: current } = saved().tasks[threadId];
          console.error("Unread receipt after restart", {
            listedCurrent: next === current, replyCurrent: again.turnId === current,
            listedQueue: queue.findIndex((one) => one.turnId === next), replyQueue: queue.findIndex((one) => one.turnId === again.turnId),
            listedSent: sent.some((one) => one.turnId === next), replySent: sent.some((one) => one.turnId === again.turnId),
            starts: inputs(run).length,
          });
        }
        assert.ok(again.turnId === next || again.turnId === turnId);
        if (answered) assert.equal(again.turnId, turnId, "the first answer stays");
        assert.equal(await helper.ended(next), "completed");
        if (queued) assert.equal(await helper.ended(queued.turnId), "completed");
        const later = await say("later", "And one more.");
        assert.equal(await helper.ended(later.turnId), "completed");
        const said = ["And this.", ...(answered ? ["After that."] : []), "And one more."];
        assert.deepEqual(inputs(run), [RUNS_ON, ...said]);
        const { items } = await helper.ok("thread.read", { threadId });
        assert.deepEqual(items.filter(({ kind }) => kind === "user").map(({ text }) => text), [RUNS_ON, ...said]);
        assert.equal(saved().tasks[threadId].sent, undefined);
      });
    }
  }

  /** A task whose agent works on with these messages unread, in the helper's state under their own words. */
  const unread = async (run, helper, ...texts) => {
    const { turnId, threadId } = await helper.task(RUNS_ON);
    await until(() => received(run, "turn/start").length === 1, "the turn at Codex");
    for (const text of texts) assert.deepEqual(await helper.ok("turn.message", { threadId, text, delivery: "steer", commandId: text }, 60_000), { turnId, threadId });
    return { turnId, threadId, task: () => JSON.parse(readFileSync(join(run.base, "harness", "state.json"), "utf8")).tasks[threadId] };
  };
  const crash = async (helper) => {
    helper.child.kill("SIGKILL");
    await helper.exited;
  };

  const interruptOpening = async (taken) => {
    const run = scratch();
    const helper = await start(run);
    const marker = join(run.root, "codex.ndjson.hold-replies");
    if (taken) writeFileSync(marker, "");
    const release = taken ? () => unlinkSync(marker) : holdNewThreads(run);
    const original = await helper.task("Begin.", { commandId: "opening" });
    const { threadId } = original;
    const reads = () => codexFrames(run).filter(({ direction, frame }) => ["out", "withheld"].includes(direction) && frame.method === "item/completed" && frame.params.item.type === "userMessage").length;
    await until(() => taken ? reads() === 1 : codexFrames(run).some(({ direction }) => direction === "waiting"), "the interruption boundary");
    const behind = await helper.say(threadId, "Later.", "queue");
    const id = helper.nextId++;
    helper.send({ id, method: "turn.message", params: { threadId, text: "And this.", delivery: "steer", commandId: "unread" } });
    const saved = () => JSON.parse(readFileSync(join(run.base, "harness", "state.json"), "utf8"));
    await until(() => saved().tasks[threadId].sent?.some(({ commandId }) => commandId === "unread"), "the steer to be noted");
    assert.equal(helper.lines.find(line => line.id === id), undefined);
    assert.equal(saved().commands.unread, undefined);
    assert.equal(providerStarted(run, threadId), false);
    const unchanged = () => {
      assert.deepEqual(inputs(run), taken ? ["Begin."] : []);
      assert.equal(reads(), Number(taken));
      assert.equal(received(run, "turn/steer").length, 0);
    };
    unchanged();
    assert.deepEqual(saved().tasks[threadId].sent.map(one => one.text), ["Begin.", "And this."]);
    assert.deepEqual(saved().tasks[threadId].queue.map(one => one.text), ["Later."]);
    const itemId = openingItem(run, threadId);
    await crash(helper);
    release();
    return { run, original, behind, saved, reads, unchanged, itemId };
  };

  for (const taken of [false, true]) {
    for (const stop of ["turn.revoke", "thread.stop"]) {
      test(`${stop} before listing preserves an uncertain opening the fake ${taken ? "read" : "never got"}`, async () => {
        const { run, original, behind, saved, reads, unchanged, itemId } = await interruptOpening(taken);
        const { threadId } = original;
        let helper = await start(run);
        const revoke = stop === "turn.revoke";
        const params = revoke ? { commandIds: ["unread"] } : { threadId };
        assert.equal((await helper.ok(stop, params, 60_000)).stopped, true);
        unchanged();
        const history = async () => (await helper.ok("thread.read", { threadId })).items.filter(one => one.kind === "user");
        const verify = async () => {
          const task = await helper.thread(threadId);
          assert.equal(task.status, "stopped");
          assert.equal(task.turnId, undefined);
          assert.deepEqual(task.queue, revoke ? [{ turnId: behind.turnId, text: "Later.", uncertain: true }] : undefined);
          assert.equal(saved().tasks[threadId].sent, undefined);
          assert.deepEqual(saved().tasks[threadId].queue, []);
          assert.deepEqual(await helper.task("Begin.", { commandId: "opening" }), original);
          const repeat = () => helper.ok("turn.message", { threadId, text: "And this.", delivery: "steer", commandId: "unread" });
          if (revoke) {
            await assert.rejects(repeat(), /revoked/);
            for (const delivery of ["steer", "queue"]) await assert.rejects(helper.say(threadId, "Go on.", delivery), /heldQueue/);
          } else assert.deepEqual(await repeat(), original);
          const users = await history();
          assert.deepEqual(users.map(one => one.text), ["Begin."]);
          assert.equal(users[0].id, itemId);
          unchanged();
          return users[0];
        };
        const opening = await verify();
        await crash(helper);
        helper = await start(run);
        assert.deepEqual(await verify(), opening);
        if (revoke) assert.deepEqual(await helper.ok("turn.unqueue", { turnId: behind.turnId }), { removed: true });
        unchanged();
        const send = () => helper.ok("turn.message", { threadId, text: "Only this.", delivery: "steer", commandId: "new" });
        const [one, two] = await Promise.all([send(), send()]);
        assert.deepEqual(one, two);
        assert.equal(await helper.ended(one.turnId), "completed");
        assert.deepEqual(inputs(run), [...(taken ? ["Begin."] : []), "Only this."]);
        assert.equal(reads(), Number(taken) + 1);
        assert.equal(received(run, "turn/steer").length, 0);
        const users = await history();
        assert.deepEqual(users.map(one => one.text), ["Begin.", "Only this."]);
        assert.deepEqual(users[0], opening);
        assert.equal((await helper.thread(threadId)).queue, undefined);
      });
    }

    test(`a local opening with no durable provider turn stays held when the fake ${taken ? "read it" : "never got it"}`, async () => {
      const { run, original, behind, saved, reads, unchanged, itemId } = await interruptOpening(taken);
      const { threadId, turnId } = original;
      let helper = await start(run);
      const startAgain = () => helper.task("Begin.", { commandId: "opening" });
      const repeat = () => helper.ok("turn.message", { threadId, text: "And this.", delivery: "steer", commandId: "unread" });
      const listed = await helper.thread(threadId);
      const { queue } = listed;
      assert.equal(listed.status, "stopped");
      assert.equal(listed.turnId, undefined);
      assert.deepEqual(queue.map(({ text, uncertain }) => [text, uncertain]), [["Begin.", true], ["And this.", true], ["Later.", true]]);
      assert.equal(new Set(queue.map(one => one.turnId)).size, 3);
      assert.equal(queue[2].turnId, behind.turnId);
      const receipt = { threadId, turnId: queue[1].turnId };
      assert.deepEqual(await Promise.all([startAgain(), repeat(), repeat()]), [original, receipt, receipt]);
      assert.deepEqual((await helper.ok("thread.read", { threadId })).items.filter(one => one.kind === "user").map(one => one.text), ["Begin."]);
      for (const delivery of ["queue", "steer"]) await assert.rejects(helper.say(threadId, "Go on.", delivery), /heldQueue/);
      await assert.rejects(helper.ok("turn.start", { threadId, prompt: "Go on.", mode: "workspaceWrite" }), /heldQueue/);
      unchanged();
      assert.equal(saved().tasks[threadId].sent, undefined);
      assert.deepEqual(saved().tasks[threadId].queue, []);
      await crash(helper);
      helper = await start(run);
      assert.deepEqual((await helper.thread(threadId)).queue, queue);
      assert.deepEqual(await repeat(), receipt);
      assert.deepEqual(inputs(run), taken ? ["Begin."] : []);
      assert.equal(reads(), Number(taken));
      assert.equal(received(run, "turn/steer").length, 0);
      if (taken) {
        assert.equal((await helper.ok("turn.stop", { turnId })).stopped, true);
        assert.deepEqual((await helper.thread(threadId)).queue, [queue[2]]);
      } else {
        for (const message of queue.slice(0, 2)) assert.equal((await helper.ok("turn.unqueue", { turnId: message.turnId })).removed, true);
      }
      await assert.rejects(helper.say(threadId, "Go on.", "steer"), /heldQueue/);
      const remove = () => helper.ok("turn.unqueue", { turnId: behind.turnId });
      assert.deepEqual(await remove(), { removed: true });
      assert.deepEqual(await remove(), { removed: false });
      assert.deepEqual(await Promise.all([startAgain(), repeat()]), [original, receipt]);
      const check = (commandId) => helper.ok("turn.message", { threadId, text: "And this.", delivery: "steer", commandId, receiptOnly: true });
      assert.deepEqual(await check("unread"), receipt);
      await assert.rejects(check("missing"), /no receipt/);
      const history = async () => (await helper.ok("thread.read", { threadId })).items.filter(one => one.kind === "user");
      const [opening] = await history();
      assert.equal(opening.text, "Begin.");
      assert.equal(opening.id, itemId);
      unchanged();
      const fresh = () => helper.ok("turn.message", { threadId, text: "Only this.", delivery: "steer", commandId: "fresh" });
      const [one, two] = await Promise.all([fresh(), fresh()]);
      assert.deepEqual(one, two);
      assert.equal(await helper.ended(one.turnId), "completed");
      assert.deepEqual(inputs(run), [...(taken ? ["Begin."] : []), "Only this."]);
      assert.equal(reads(), Number(taken) + 1);
      const users = await history();
      assert.deepEqual(users.map(one => one.text), ["Begin.", "Only this."]);
      assert.equal(users[0].id, opening.id);
      const older = await helper.ok("thread.read", { threadId, before: users[1].id });
      assert.deepEqual(older.items.filter(one => one.kind === "user"), [opening]);
      assert.equal(received(run, "turn/steer").length, 0);
      assert.equal((await helper.thread(threadId)).queue, undefined);
      assert.equal(saved().tasks[threadId].sent, undefined);
    });
  }

  test("what is revoked before the first list after a crash never runs, and neither does what comes later", async () => {
    const run = scratch();
    let helper = await start(run);
    const { threadId } = await helper.task(RUNS_ON);
    await until(() => received(run, "turn/start").length === 1, "the turn at Codex");
    const release = holdNewThreads(run);
    const file = join(run.base, "harness", "state.json");
    const sends = [
      [() => helper.request("turn.message", { threadId, text: "Queue.", delivery: "queue", commandId: "queue" }, 60_000), ({ tasks }) => tasks[threadId].queue?.length === 1],
      [() => helper.task("Launched.", { commandId: "launched" }), ({ tasks }) => Object.values(tasks).some(({ commandId, sent }) => commandId === "launched" && sent)],
      [() => helper.task("Making.", { commandId: "making" }), ({ tasks }) => Object.values(tasks).some(({ commandId }) => commandId === "making")],
      // T3 answers nothing more, so this one never has a reply noted.
      [() => (process.kill(t3, "SIGSTOP"), helper.request("turn.message", { threadId, text: "Steer.", delivery: "steer", commandId: "steer" }, 10_000)), ({ tasks }) => tasks[threadId].sent.length === 2],
    ];
    const t3 = t3Of(helper);
    for (const [send, noted] of sends) {
      send().catch(() => {});
      await until(() => noted(JSON.parse(readFileSync(file, "utf8"))), "it to be noted");
    }
    assert.equal(JSON.parse(readFileSync(file, "utf8")).commands.steer, undefined);
    helper.child.kill("SIGKILL");
    process.kill(t3, "SIGKILL");
    endCodex(run);
    await helper.exited;
    release();
    assert.deepEqual(inputs(run), [RUNS_ON]);

    helper = await start(run);
    assert.deepEqual(await helper.ok("turn.revoke", { commandIds: ["steer", "queue", "launched", "making", "never"] }, 60_000), { stopped: true });
    const { threads } = await helper.ok("thread.list", {}, 60_000);
    assert.deepEqual(threads.map(({ status, queue }) => [status, queue]), threads.map(() => ["stopped", undefined]));
    assert.ok(threads.some(({ commandId }) => commandId === "launched"));
    await assert.rejects(helper.task("Late.", { commandId: "never" }), /revoked/);
    const [revoked, behind] = await Promise.allSettled([helper.ok("turn.revoke", { commandIds: ["behind"] }), helper.task("Behind.", { commandId: "behind" })]);
    assert.deepEqual([revoked.value, behind.status], [{ stopped: true }, "rejected"]);
    await sleep(4_000);
    assert.deepEqual(inputs(run), [RUNS_ON]);
    const { turnId } = await helper.say(threadId, "Go on.", "queue");
    assert.equal(await helper.ended(turnId), "completed");
    assert.deepEqual(inputs(run), [RUNS_ON, "Go on."]);
  });

  test("a message revoked behind a task that still waits leaves the task, also when it is revoked again", async () => {
    const run = scratch();
    const one = ["--max-running", "1"];
    let helper = await start(run, one);
    await helper.task(RUNS_ON);
    await reached(run, RUNS_ON);
    const { turnId, threadId } = await helper.task("Second.", { commandId: "second" });
    await helper.event("turn.queued", (event) => event.turnId === turnId, 60_000);
    for (const commandId of ["taken", "back"]) await helper.ok("turn.message", { threadId, text: commandId, delivery: "queue", commandId }, 60_000);
    assert.deepEqual(await helper.ok("turn.revoke", { commandIds: ["taken"] }, 60_000), { stopped: true });
    await crash(helper);

    helper = await start(run, one);
    assert.deepEqual(await helper.ok("turn.revoke", { commandIds: ["taken", "back"] }, 60_000), { stopped: true });
    const { status, queue } = await helper.thread(threadId);
    assert.deepEqual([status, queue], ["queued", [{ turnId, text: "Second." }]]);
    assert.equal(await helper.ended(turnId), "completed");
    await sleep(1_000);
    assert.deepEqual(inputs(run), [RUNS_ON, "Second."]);
  });

  for (const crashed of [false, true]) {
    test(`a message behind a task he stopped before it began waits for him${crashed ? ", also when he stopped it after a crash" : ""}`, async () => {
      const run = scratch();
      const one = ["--max-running", "1"];
      let helper = await start(run, one);
      const blocker = await helper.task(RUNS_ON);
      await reached(run, RUNS_ON);
      const { turnId, threadId } = await helper.task("Second.", { commandId: "second" });
      const { turnId: later } = await helper.say(threadId, "After that.", "queue");
      if (crashed) await crash(helper);
      else assert.equal((await helper.ok("turn.stop", { turnId }, 60_000)).stopped, true);
      if (crashed) {
        helper = await start(run, one);
        assert.deepEqual(await helper.ok("turn.revoke", { commandIds: ["second"] }, 60_000), { stopped: true });
      } else await helper.ok("turn.stop", { turnId: blocker.turnId }, 60_000);
      const shown = async () => {
        const { status, queue } = await helper.thread(threadId);
        return [status, queue];
      };
      const waits = ["stopped", [{ turnId: later, text: "After that." }]];
      assert.deepEqual(await shown(), waits);
      await sleep(2_000);
      await helper.ok("shutdown", {}, 60_000);
      await helper.exited;
      helper = await start(run, one);
      assert.deepEqual(await shown(), waits);
      await sleep(2_000);
      assert.deepEqual(inputs(run), [RUNS_ON]);
      const { turnId: next } = await helper.say(threadId, "Go on.", "steer");
      assert.equal(await helper.ended(next), "completed");
      assert.equal(await helper.ended(later), "completed");
      assert.deepEqual(inputs(run), [RUNS_ON, "Go on.", "After that."]);
      assert.equal(existsSync((await helper.thread(threadId)).path), true);
    });
  }

  for (const delivery of ["steer", "queue"]) {
    test(`a ${delivery === "steer" ? "message to" : "message that waited behind"} a task he stopped before it began stays when its folder can't be made`, async () => {
      const run = scratch();
      const one = ["--max-running", "1"];
      let helper = await start(run, one);
      const blocker = await helper.task(RUNS_ON);
      await reached(run, RUNS_ON);
      const { turnId, threadId } = await helper.task("Second.");
      const { turnId: held } = await helper.say(threadId, "Held.", "queue");
      for (const stopped of [turnId, blocker.turnId]) await helper.ok("turn.stop", { turnId: stopped }, 60_000);
      const shown = async () => {
        const { status, queue } = await helper.thread(threadId);
        return [status, queue.map(({ text }) => text)];
      };
      const folders = join(run.worktrees, readdirSync(run.worktrees)[0]);
      chmodSync(folders, 0o500);
      try {
        const { turnId: next } = await helper.say(threadId, "Go on.", delivery);
        assert.equal(await helper.ended(delivery === "steer" ? next : held), "failed");
        const failed = helper.events("turn.setup").at(-1).params;
        assert.deepEqual([failed.status, failed.detail], ["failed", "Git couldn't make a folder for this task. Your message waits, and goes after your next one."]);
        const waits = ["failed", delivery === "steer" ? ["Go on.", "Held."] : ["Held.", "Go on."]];
        assert.deepEqual(await shown(), waits);
        for (let again = 0; again < 2; again++) {
          await helper.ok("shutdown", {}, 60_000);
          await helper.exited;
          helper = await start(run, one);
          assert.deepEqual(await shown(), waits);
        }
        await sleep(2_000);
        assert.deepEqual(inputs(run), [RUNS_ON], "nothing he was told failed starts by itself");
      } finally {
        chmodSync(folders, 0o700);
      }
      const { turnId: last } = await helper.say(threadId, "Last.", "queue");
      assert.equal(await helper.ended(last), "completed");
      assert.deepEqual(inputs(run), [RUNS_ON, ...(delivery === "steer" ? ["Go on.", "Held."] : ["Held.", "Go on."]), "Last."]);
      assert.equal((await helper.thread(threadId)).queue, undefined);
    });
  }

  test("a message whose folder can't be made at the next launch waits for him, who can still stop it", async () => {
    const run = scratch();
    const one = ["--max-running", "1"];
    let helper = await start(run, one);
    await helper.task(RUNS_ON);
    await reached(run, RUNS_ON);
    const { turnId, threadId } = await helper.task("Second.");
    await helper.event("turn.queued", (event) => event.turnId === turnId, 60_000);
    // Without its folder the next helper has to make another one.
    const saved = join(run.base, "harness", "state.json");
    await helper.ok("shutdown", {}, 60_000);
    await helper.exited;
    const state = JSON.parse(readFileSync(saved, "utf8"));
    delete state.tasks[threadId].ready;
    writeFileSync(saved, JSON.stringify(state));
    const folders = join(run.worktrees, readdirSync(run.worktrees)[0]);
    chmodSync(folders, 0o500);
    try {
      helper = await start(run, one);
      await helper.ok("thread.list", {});
      assert.equal(await helper.ended(turnId), "failed");
      const { status, queue } = await helper.thread(threadId);
      assert.deepEqual([status, queue.map(({ text }) => text)], ["failed", ["Second."]]);
      assert.notEqual(queue[0].turnId, turnId);
    } finally {
      chmodSync(folders, 0o700);
    }
    assert.equal((await helper.ok("turn.stop", { turnId }, 60_000)).stopped, true);
    assert.equal((await helper.thread(threadId)).queue, undefined);
    assert.deepEqual(inputs(run), [RUNS_ON]);
  });

  test("a task that ends while nothing can be saved leaves the helper at work, which saves it later", async () => {
    const run = scratch();
    let helper = await start(run);
    const { turnId, threadId } = await helper.task(RUNS_ON);
    await reached(run, RUNS_ON);
    const folder = join(run.base, "harness");
    chmodSync(folder, 0o500);
    try {
      for (const pid of codexPids(run).filter(isAlive)) try { process.kill(pid, "SIGKILL"); } catch {}
      assert.equal(await helper.ended(turnId), "failed");
      assert.equal((await helper.thread(threadId)).status, "failed");
    } finally {
      chmodSync(folder, 0o700);
    }
    const { turnId: next } = await helper.say(threadId, "Go on.", "queue");
    assert.equal(await helper.ended(next), "completed");
    await helper.ok("shutdown", {}, 60_000);
    await helper.exited;
    helper = await start(run);
    assert.equal((await helper.thread(threadId)).status, "completed");
  });

  test("what waited behind a stopped task runs in its own project, though his folder holds another one by now", async () => {
    const run = scratch();
    const first = run.repo;
    run.repo = join(run.root, "picked");
    const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
    git(first, "worktree", "add", "-q", "-b", "picked", run.repo);
    const one = ["--max-running", "1"];
    let helper = await start(run, one);
    const blocker = await helper.task(RUNS_ON);
    await reached(run, RUNS_ON);
    const { turnId, threadId } = await helper.task("Second.");
    const { turnId: held } = await helper.say(threadId, "Held.", "queue");
    for (const stopped of [turnId, blocker.turnId]) await helper.ok("turn.stop", { turnId: stopped }, 60_000);
    await helper.ok("shutdown", {}, 60_000);
    await helper.exited;
    git(first, "worktree", "move", run.repo, join(run.root, "his"));
    git(run.root, "clone", "-q", first, run.repo);

    helper = await start(run, one);
    await helper.ok("thread.list", {});
    const { turnId: next } = await helper.say(threadId, "Go on.", "queue");
    assert.equal(await helper.ended(held), "completed", helper.stderr.slice(-2000));
    assert.equal(await helper.ended(next), "completed");
    assert.deepEqual(inputs(run), [RUNS_ON, "Held.", "Go on."]);
    assert.equal(git(run.repo, "worktree", "list", "--porcelain").match(/^worktree /gm).length, 1);
  });

  test("a message the agent hadn't read when Remy was closed is shown once while it waits for a place", async () => {
    const run = scratch();
    let helper = await start(run);
    const again = `${RUNS_ON} Again.`;
    await unread(run, helper, again);
    const { turnId, threadId } = await helper.task(RUNS_ON);
    await until(() => received(run, "turn/start").length === 2, "the second turn at Codex");
    await helper.say(threadId, again, "steer");
    await helper.ok("shutdown", {}, 60_000);
    await helper.exited;

    helper = await start(run, ["--max-running", "1"]);
    await helper.ok("thread.list", {}, 60_000);
    await until(() => received(run, "turn/start").length === 3, "the first message at Codex");
    const { threads } = await helper.ok("thread.list", {});
    assert.deepEqual(threads.map(({ status }) => status).sort(), ["queued", "running"]);
    const [waits, runs] = ["queued", "running"].map((status) => threads.find((thread) => thread.status === status));
    const said = async () => (await helper.ok("thread.read", { threadId: waits.threadId })).items.filter(({ kind }) => kind === "user").map(({ text }) => text);
    assert.deepEqual([waits.queue.map(({ text }) => text), await said()], [[again], [RUNS_ON]]);
    await helper.ok("turn.stop", { turnId: runs.turnId }, 60_000);
    await until(() => received(run, "turn/start").length === 4, "the waiting message at Codex");
    assert.deepEqual(await said(), [RUNS_ON, again]);
    await helper.ok("turn.stop", { turnId: waits.turnId }, 60_000);
  });

  test("Stop together with the first list after a crash leaves nothing to run", async () => {
    const run = scratch();
    let helper = await start(run);
    const { threadId } = await unread(run, helper, "A.", "B.");
    await crash(helper);
    helper = await start(run);
    const [, stop] = await Promise.all([helper.thread(threadId), helper.ok("thread.stop", { threadId }, 60_000)]);
    assert.deepEqual(stop, { stopped: true, unconfirmed: [] });
    const { turnId } = await helper.say(threadId, "Go on.", "steer");
    assert.equal(await helper.ended(turnId), "completed");
    assert.deepEqual(inputs(run), [RUNS_ON, "Go on."]);
  });

  test("Stop right after the first list also ends the second message", async () => {
    const run = scratch();
    let helper = await start(run);
    const { threadId } = await unread(run, helper, "A.", "B.");
    await crash(helper);
    helper = await start(run);
    await helper.thread(threadId);
    assert.deepEqual(await helper.ok("thread.stop", { threadId }, 60_000), { stopped: true, unconfirmed: [] });
    const { turnId } = await helper.say(threadId, "Go on.", "steer");
    assert.equal(await helper.ended(turnId), "completed");
    assert.deepEqual(inputs(run).filter((text) => text !== "A."), [RUNS_ON, "Go on."]);
  });

  test("a second crash, right after the first list, loses no message", async () => {
    const run = scratch();
    let helper = await start(run);
    const { turnId: first, threadId, task } = await unread(run, helper, "A.");
    await crash(helper);
    helper = await start(run);
    helper.thread(threadId).catch(() => {});
    while (task().turnId === first) await sleep(1);
    await crash(helper);
    assert.deepEqual([...task().queue, ...(task().sent ?? [])].map(({ text }) => text), ["A."]);
    helper = await start(run);
    const { status, turnId } = await helper.thread(threadId);
    assert.equal(status, "queued");
    assert.equal(await helper.ended(turnId), "completed");
    assert.deepEqual(inputs(run), [RUNS_ON, "A."]);
  });

  test("messages Codex never got run in their order after a crash", async () => {
    const run = scratch();
    let helper = await start(run);
    const { turnId, threadId } = await helper.task(RUNS_ON);
    await underWay(run);
    const all = [...descendants(helper.pid), ...codexPids(run)];
    for (const pid of codexPids(run).filter(isAlive)) process.kill(pid, "SIGSTOP");
    const behind = await helper.say(threadId, "Behind.", "queue");
    for (const text of ["A.", "B."]) assert.deepEqual(await helper.say(threadId, text, "steer"), { turnId, threadId });
    for (const pid of all.filter(isAlive)) process.kill(pid, "SIGKILL");
    await helper.exited;
    helper = await start(run);
    await helper.thread(threadId);
    assert.equal(await helper.ended(behind.turnId), "completed");
    assert.deepEqual(inputs(run), [RUNS_ON, "A.", "B.", "Behind."]);
  });

  const t3Of = (helper) => {
    const below = new Set(descendants(helper.pid));
    const all = execFileSync("ps", ["-A", "-ww", "-o", "pid=,args="], { encoding: "utf8" }).split("\n");
    const t3 = all.filter((line) => line.includes("--bootstrap-fd")).map((line) => Number.parseInt(line, 10)).filter((pid) => below.has(pid));
    assert.equal(t3.length, 1);
    return t3[0];
  };
  const codexOf = (run) => codexPids(run).filter(isAlive);
  const freeze = (run) => codexOf(run).forEach((pid) => process.kill(pid, "SIGSTOP"));
  const endCodex = (run) => codexOf(run).forEach((pid) => process.kill(pid, "SIGKILL"));

  for (const [how, end] of [["was closed", (helper) => helper.ok("shutdown", {}, 60_000)], ["crashed", (helper) => helper.child.kill("SIGKILL")]]) {
    test(`a message to a Codex that hangs runs once after Remy ${how}`, async () => {
      const run = scratch();
      let helper = await start(run);
      const { threadId } = await helper.task(RUNS_ON);
      await underWay(run);
      freeze(run);
      await helper.say(threadId, "A.", "steer");
      await sleep(1_000);
      await end(helper);
      endCodex(run);
      await helper.exited;
      helper = await start(run);
      const { turnId } = await helper.thread(threadId);
      assert.equal(await helper.ended(turnId), "completed");
      assert.deepEqual(inputs(run), [RUNS_ON, "A."]);
    });

    test(`a turn that Codex never got begins once after Remy ${how}`, async () => {
      const run = scratch();
      let helper = await start(run);
      const { turnId: first, threadId } = await helper.task("Begin.");
      assert.equal(await helper.ended(first), "completed");
      freeze(run);
      const { turnId: cut } = await helper.say(threadId, "Next.", "steer");
      const behind = await helper.say(threadId, "Behind.", "queue");
      await until(() => JSON.parse(readFileSync(join(run.base, "harness", "state.json"), "utf8")).tasks[threadId].sent?.some(({ turnId }) => turnId === cut), "the message to be sent");
      await sleep(1_000);
      await end(helper);
      endCodex(run);
      await helper.exited;
      helper = await start(run);
      await helper.thread(threadId);
      const later = await helper.say(threadId, "Go on.", "queue");
      assert.equal(await helper.ended(later.turnId), "completed");
      assert.equal(await helper.ended(behind.turnId), "completed");
      assert.deepEqual(inputs(run), ["Begin.", "Next.", "Behind.", "Go on."]);
      const { items } = await helper.ok("thread.read", { threadId });
      assert.deepEqual(items.filter(({ kind }) => kind === "user").map(({ text }) => text), ["Begin.", "Next.", "Behind.", "Go on."]);
    });
  }

  test("a message to a Codex that hangs runs once after Codex crashed", async () => {
    const run = scratch();
    const helper = await start(run);
    const { turnId, threadId } = await helper.task(RUNS_ON);
    await underWay(run);
    freeze(run);
    await helper.say(threadId, "A.", "steer");
    await sleep(1_000);
    endCodex(run);
    await helper.ended(turnId);
    // T3 tells the agent ahead of it why its last turn ended.
    const said = () => inputs(run).map((text) => text.split("User message:\n").at(-1));
    await until(() => said().includes("A."), "A. at Codex");
    const { turnId: next } = await helper.say(threadId, "Go on.", "queue");
    assert.equal(await helper.ended(next), "completed");
    assert.deepEqual(said(), [RUNS_ON, "A.", "Go on."]);
  });

  test("a message Codex refused runs once the turn is over", async () => {
    const run = scratch();
    const helper = await start(run);
    const { threadId } = await unread(run, helper, "A [refused].", "B [last].");
    const { turnId } = await helper.say(threadId, "Go on.", "queue");
    assert.equal(await helper.ended(turnId), "completed");
    const [first, ...said] = inputs(run);
    assert.deepEqual([first, said.slice(0, 2).sort(), said.slice(2)], [RUNS_ON, ["A [refused].", "B [last]."], ["Go on."]]);
  });

  test("a message T3 begins by itself runs once, and its first answer stays", async () => {
    const run = scratch();
    const helper = await start(run);
    const { turnId, threadId } = await unread(run, helper, "A [last].");
    assert.equal(await helper.ended(turnId), "completed");
    const { params } = await helper.event("turn.thread", (event) => event.threadId === threadId && event.turnId !== turnId, 60_000);
    assert.equal(await helper.ended(params.turnId), "completed");
    assert.deepEqual(await helper.ok("turn.message", { threadId, text: "A [last].", delivery: "steer", commandId: "A [last]." }), { turnId, threadId });
    assert.deepEqual(inputs(run), [RUNS_ON, "A [last]."]);
  });

  for (const [what, end] of [["Remy", async (helper) => crash(helper)], ["T3", (helper) => process.kill(t3Of(helper), "SIGKILL")]]) {
    test(`a message T3 had begun by itself runs once after ${what} crashed`, async () => {
      const run = scratch();
      let helper = await start(run);
      const { turnId, threadId, task } = await unread(run, helper, "A [last] [hangs].");
      assert.equal(await helper.ended(turnId), "completed");
      await until(() => task().turnId !== turnId, "T3's own run");
      await sleep(500);
      await end(helper);
      endCodex(run);
      if (what === "Remy") {
        helper = await start(run);
        await helper.thread(threadId);
      }
      await reached(run, "A [last] [hangs].");
      const { turnId: next } = await helper.say(threadId, "Go on.", "queue");
      assert.equal(await helper.ended(next), "completed");
      assert.deepEqual(inputs(run), [RUNS_ON, "A [last] [hangs].", "Go on."]);
    });
  }

  for (const queued of [true, false]) {
    test(`messages outlast a T3 that doesn't answer for a while after a crash${queued ? "" : ", also with nothing behind them"}`, async () => {
      const run = scratch();
      let helper = await start(run);
      const { threadId } = await unread(run, helper, "A.", "B.");
      if (queued) await helper.say(threadId, "Behind.", "queue");
      await crash(helper);
      helper = await start(run);
      const t3 = t3Of(helper);
      const listed = helper.ok("thread.list", {}, 60_000);
      process.kill(t3, "SIGSTOP");
      await sleep(12_000);
      process.kill(t3, "SIGCONT");
      await listed;
      const last = queued ? "Behind." : "B.";
      await reached(run, last);
      assert.deepEqual(inputs(run), [RUNS_ON, "A.", "B.", ...(queued ? ["Behind."] : [])]);
    });
  }

  test("a message T3 crashed on before it could answer runs once", async () => {
    const run = scratch();
    const helper = await start(run);
    const { turnId, threadId } = await helper.task("Begin.");
    assert.equal(await helper.ended(turnId), "completed");
    freeze(run);
    const requestedAt = Date.now();
    const { turnId: cut } = await helper.say(threadId, "Next.", "steer");
    const file = join(run.base, "harness", "state.json");
    while (!JSON.parse(readFileSync(file, "utf8")).tasks[threadId].sent?.some((message) => message.turnId === cut)) await sleep(1);
    process.kill(t3Of(helper), "SIGKILL");
    endCodex(run);
    assert.equal(await helper.ended(cut), "crashed");
    const crashedAt = Date.now();
    try {
      await reached(run, "Next.");
    } catch (error) {
      const { tasks, codexBlock } = JSON.parse(readFileSync(file, "utf8"));
      const { turnId: current, outcome, sent = [], queue = [] } = tasks[threadId];
      const stages = ["T3 exited unexpectedly", "T3 start failed", "launch failed", "RpcClientError", "queue:", "thread stream ended", "Could not read the provider"];
      console.error("Unanswered T3 turn", {
        crashMs: crashedAt - requestedAt, replayMs: Date.now() - crashedAt,
        outcome, blocked: !!codexBlock, current: !current ? "none" : current === cut ? "original" : "other",
        sent: sent.length, over: sent.filter((one) => one.over).length, queued: queue.length,
        waiting: helper.events("turn.waits").length, turns: helper.events("turn.thread").length,
        finishes: helper.events("turn.finished").map(({ params }) => params.outcome),
        starts: inputs(run).length, codex: codexPids(run).length, alive: codexOf(run).length,
        stages: stages.filter((stage) => helper.stderr.includes(stage)),
      });
      throw error;
    }
    const { turnId: later } = await helper.say(threadId, "Go on.", "queue");
    assert.equal(await helper.ended(later), "completed");
    assert.deepEqual(inputs(run), ["Begin.", "Next.", "Go on."]);
  });

  test("a message the agent hadn't read when only T3 crashed runs by itself", async () => {
    const run = scratch();
    const helper = await start(run);
    await helper.ok("thread.list", {});
    const { turnId, threadId } = await unread(run, helper, "A.");
    process.kill(t3Of(helper), "SIGKILL");
    assert.equal(await helper.ended(turnId), "crashed");
    const { params } = await helper.event("turn.thread", (event) => event.threadId === threadId && event.turnId !== turnId, 60_000);
    assert.equal(await helper.ended(params.turnId), "completed");
    const { turnId: next } = await helper.say(threadId, "Go on.", "steer");
    assert.equal(await helper.ended(next), "completed");
    assert.deepEqual(inputs(run), [RUNS_ON, "A.", "Go on."]);
  });

  for (const [stops, reopened] of [[undefined, false], ["first", false], ["second", false], ["first", true]]) {
    test(`a message T3 crashes on twice waits for him${stops ? `, who can stop it by its ${stops} turn` : ""}${reopened ? ", also after Remy was opened again" : ""}`, async () => {
      const run = scratch();
      let helper = await start(run);
      const { turnId, threadId } = await helper.task("Begin.");
      assert.equal(await helper.ended(turnId), "completed");
      freeze(run);
      const firstServer = t3Of(helper);
      const { turnId: once } = await helper.say(threadId, "Next.", "steer");
      const file = join(run.base, "harness", "state.json");
      const crashT3 = async (turn, server) => {
        await until(() => JSON.parse(readFileSync(file, "utf8")).tasks[threadId].sent?.some(({ turnId }) => turnId === turn), "the unread message to be recorded", 1);
        process.kill(server, "SIGKILL");
        endCodex(run);
        assert.equal(await helper.ended(turn), "crashed");
      };
      const release = holdNewThreads(run);
      await crashT3(once, firstServer);
      const { params } = await helper.event("turn.thread", (event) => event.threadId === threadId && ![turnId, once].includes(event.turnId), 60_000);
      try {
        await until(() => codexFrames(run).some(({ direction }) => direction === "waiting"), "the replay to reach thread setup");
      } catch (error) {
        const { tasks, codexBlock } = JSON.parse(readFileSync(file, "utf8"));
        const { outcome, sent = [], queue = [] } = tasks[threadId];
        console.error("Replay before second crash", {
          outcome, blocked: !!codexBlock, sent: sent.length, queued: queue.length,
          finishes: helper.events("turn.finished").map(({ params }) => params.outcome),
          codex: codexPids(run).length, starts: inputs(run).length, resumes: received(run, "thread/resume").length,
          stages: ["T3 start failed", "launch failed", "RpcClientError", "queue:", "Could not read the provider"].filter((stage) => helper.stderr.includes(stage)),
        });
        throw error;
      }
      await crashT3(params.turnId, t3Of(helper));
      release();
      assert.deepEqual(inputs(run), ["Begin."]);
      await sleep(5_000);
      const { status, queue } = await helper.thread(threadId);
      assert.deepEqual([status, queue.map(({ text }) => text)], ["failed", ["Next."]]);
      assert.deepEqual(helper.events("turn.waits").map(({ params }) => params), [{ turnId: params.turnId, threadId, text: "Next." }, { ...queue[0], threadId }]);
      await sleep(3_000);
      assert.equal(helper.events("turn.thread").length, 3);
      if (reopened) {
        await helper.ok("shutdown", {}, 60_000);
        await helper.exited;
        helper = await start(run);
        assert.deepEqual((await helper.thread(threadId)).queue, queue);
      }
      if (stops) assert.equal((await helper.ok("turn.stop", { turnId: stops === "first" ? once : params.turnId }, 60_000)).stopped, true);
      const { turnId: later } = await helper.say(threadId, "Go on.", "queue");
      assert.equal(await helper.ended(later), "completed");
      assert.deepEqual(inputs(run), ["Begin.", ...(stops ? [] : ["Next."]), "Go on."]);
    });
  }

  test("the first list and repeats of a message at the same moment agree on its turn", async () => {
    const run = scratch();
    let helper = await start(run);
    const { threadId } = await unread(run, helper);
    helper.ok("turn.message", { threadId, text: "A.", delivery: "steer", commandId: "A." }, 60_000).catch(() => {});
    await until(() => received(run, "turn/steer").length === 1, "the message at Codex");
    await crash(helper);
    helper = await start(run);
    const again = () => helper.ok("turn.message", { threadId, text: "A.", delivery: "steer", commandId: "A." }, 60_000);
    const [listed, ...said] = await Promise.all([helper.thread(threadId), again(), again()]);
    assert.deepEqual(said, [said[0], said[0]]);
    assert.equal(await helper.ended(listed.turnId), "completed");
    assert.deepEqual(helper.events("turn.thread").map(({ params }) => params.turnId), [listed.turnId]);
    assert.deepEqual(inputs(run), [RUNS_ON, "A."]);
  });

  test("Stop is confirmed although he writes again before it has replied", async () => {
    const run = scratch();
    const helper = await start(run);
    const { turnId, threadId } = await unread(run, helper, "A.");
    const [stop, next] = await Promise.all([helper.ok("turn.stop", { turnId }, 60_000), helper.say(threadId, "Go on.", "steer")]);
    assert.equal(stop.stopped, true);
    assert.notEqual(next.turnId, turnId);
    assert.equal(await helper.ended(next.turnId), "completed");
    assert.deepEqual(inputs(run), [RUNS_ON, "Go on."]);
  });

  test("Stop is confirmed when T3 crashes during it", async () => {
    for (const wait of [0, 300]) {
      const run = scratch();
      const helper = await start(run);
      const { turnId, threadId } = await unread(run, helper, "A.");
      const stop = helper.ok("turn.stop", { turnId }, 60_000);
      await sleep(wait);
      process.kill(t3Of(helper), "SIGKILL");
      assert.equal((await stop).stopped, true);
      const { turnId: next } = await helper.say(threadId, "Go on.", "steer");
      assert.equal(await helper.ended(next), "completed");
      assert.deepEqual(inputs(run), [RUNS_ON, "Go on."]);
    }
  });

  test("a message into a turn he then stops is over with it", async () => {
    const run = scratch();
    let helper = await start(run);
    const { turnId, threadId } = await helper.task(RUNS_ON);
    await until(() => received(run, "turn/start").length === 1, "the turn at Codex");
    await helper.say(threadId, "And this.", "steer");
    assert.equal((await helper.ok("turn.stop", { turnId }, 60_000)).stopped, true);
    helper.child.kill("SIGKILL");
    await helper.exited;
    helper = await start(run);
    assert.equal((await helper.thread(threadId)).status, "stopped");
    const { turnId: next } = await helper.say(threadId, "Go on.", "steer");
    assert.equal(await helper.ended(next), "completed");
    assert.deepEqual(inputs(run), [RUNS_ON, "Go on."]);
  });

  test("queued messages run in order, can be taken back, and wait after a Stop", async () => {
    const run = scratch();
    const helper = await start(run);
    const first = await helper.task(APPROVAL);
    const { threadId } = first;
    const { approvalId } = await helper.asked(first.turnId);
    const second = await helper.say(threadId, RUNS_ON, "queue");
    const third = await helper.say(threadId, "Third.", "queue");
    const fourth = await helper.say(threadId, "Fourth.", "queue");
    assert.equal(new Set([first, second, third, fourth].map(({ turnId }) => turnId)).size, 4);
    assert.deepEqual(await helper.ok("turn.unqueue", { turnId: third.turnId }), { removed: true });
    assert.deepEqual(await helper.ok("turn.unqueue", { turnId: third.turnId }), { removed: false });
    assert.deepEqual(await helper.ok("turn.unqueue", { turnId: first.turnId }), { removed: false }, "one that began isn't in the queue");
    assert.deepEqual((await helper.thread(threadId)).queue, [{ turnId: second.turnId, text: RUNS_ON }, { turnId: fourth.turnId, text: "Fourth." }]);

    await helper.ok("turn.answer", { turnId: first.turnId, approvalId, allow: true });
    assert.equal(await helper.ended(first.turnId), "completed");
    await helper.event("turn.thread", (event) => event.turnId === second.turnId, 60_000);
    await reached(run, RUNS_ON);
    assert.deepEqual(await helper.ok("turn.stop", { turnId: second.turnId }, 60_000), { stopped: true });
    await sleep(500);
    const held = await helper.thread(threadId);
    assert.deepEqual([held.status, held.queue], ["stopped", [{ turnId: fourth.turnId, text: "Fourth." }]]);

    const now = await helper.say(threadId, "Do this first.", "steer");
    assert.equal(await helper.ended(now.turnId), "completed");
    assert.equal(await helper.ended(fourth.turnId), "completed");
    assert.deepEqual(inputs(run), [APPROVAL, RUNS_ON, "Do this first.", "Fourth."]);
    assert.equal((await helper.thread(threadId)).queue, undefined);
  });

  test("stopping a task whole empties its queue", async () => {
    const run = scratch();
    const helper = await start(run);
    const { turnId, threadId } = await helper.task(RUNS_ON);
    await reached(run, RUNS_ON);
    await helper.say(threadId, "Later.", "queue");
    assert.deepEqual(await helper.ok("thread.stop", { threadId }, 60_000), { stopped: true, unconfirmed: [] });
    const { status, queue } = await helper.thread(threadId);
    assert.deepEqual([status, queue], ["stopped", undefined]);
    assert.deepEqual(inputs(run), [RUNS_ON]);
  });
});

describe("questions", { timeout: 120_000 }, () => {
  test("each part of a question gets its answer, and the turn goes on", async () => {
    const run = scratch();
    const helper = await start(run);
    const { turnId } = await helper.task("[replay:plan_questions] Ask me.", { mode: "readOnly" });
    const { approvalId, kind, questions } = await helper.asked(turnId);
    assert.equal(kind, "question");
    assert.ok(questions.length > 0);
    for (const question of questions) {
      assert.deepEqual(Object.keys(question), ["id", "header", "question", "options", "multiple", "freeText"]);
      assert.ok(question.options.every(({ label, description }) => typeof label === "string" && typeof description === "string"));
    }
    for (const answers of [{}, { other: ["x"] }, Object.fromEntries(questions.map(({ id }) => [id, []])), Object.fromEntries(questions.map(({ id }) => [id, "x"]))]) {
      assert.equal((await helper.request("turn.answer", { turnId, approvalId, answers })).error.code, "invalid");
    }
    const answers = Object.fromEntries(questions.map(({ id, options }) => [id, [options[0].label]]));
    assert.deepEqual(await helper.ok("turn.answer", { turnId, approvalId, answers }), { accepted: true });
    assert.equal(await helper.ended(turnId), "completed");
    const replies = codexFrames(run).filter(({ direction, frame }) => direction === "in" && frame.result?.answers).map(({ frame }) => frame.result.answers);
    assert.equal(replies.length, 1);
    assert.deepEqual(Object.values(replies[0]).map(({ answers }) => answers), questions.map(({ options }) => [options[0].label]));
  });

  test("a skipped question is told to Codex, and the turn goes on", async () => {
    const run = scratch();
    const helper = await start(run);
    const { turnId } = await helper.task("[replay:plan_questions] Ask me.", { mode: "readOnly" });
    const { approvalId, questions } = await helper.asked(turnId);
    assert.deepEqual(await helper.ok("turn.answer", { turnId, approvalId, allow: false }), { accepted: true });
    assert.equal(await helper.ended(turnId), "completed");
    const [reply] = codexFrames(run).filter(({ direction, frame }) => direction === "in" && frame.result?.answers).map(({ frame }) => frame.result.answers);
    assert.deepEqual(Object.values(reply), questions.map(() => ({ answers: [] })));
  });
});

describe("only as many turns as the computer can hold", { timeout: 300_000 }, () => {
  test("one more waits its turn, can be added to, and starts when a place is free", async () => {
    const run = scratch();
    const helper = await start(run, ["--max-running", "1"]);
    const one = await helper.task(RUNS_ON);
    await reached(run, RUNS_ON);
    const two = await helper.task("Second.");
    const three = await helper.task("Never.");
    const waiting = await helper.event("turn.queued", ({ turnId }) => turnId === two.turnId, 60_000);
    assert.deepEqual(waiting.params, { turnId: two.turnId, position: 1, why: "limit" });
    await helper.event("turn.queued", ({ turnId, position }) => turnId === three.turnId && position === 2, 60_000);
    const listed = await helper.thread(two.threadId);
    assert.deepEqual([listed.status, listed.turnId, listed.queue], ["queued", two.turnId, [{ turnId: two.turnId, text: "Second." }]]);
    assert.deepEqual(await helper.say(two.threadId, "And this.", "steer"), two);
    const { path } = await helper.thread(three.threadId);
    assert.deepEqual(await helper.ok("turn.stop", { turnId: three.turnId }, 60_000), { stopped: true });
    assert.equal(existsSync(path), false, "a task nothing ran in leaves nothing");
    assert.deepEqual(inputs(run), [RUNS_ON]);

    await helper.ok("turn.stop", { turnId: one.turnId }, 60_000);
    assert.equal(await helper.ended(two.turnId), "completed");
    assert.equal(helper.events("turn.queued", two.turnId).at(-1).params.position, 0);
    assert.deepEqual(inputs(run), [RUNS_ON, "Second.\n\nAnd this."]);
  });

  test("a task whose folder was replaced while it waited never starts", async () => {
    const run = scratch();
    const helper = await start(run, ["--max-running", "1"]);
    const one = await helper.task(RUNS_ON);
    await reached(run, RUNS_ON);
    const two = await helper.task("Second.");
    await helper.event("turn.queued", ({ turnId }) => turnId === two.turnId, 60_000);
    const { path } = await helper.thread(two.threadId);
    renameSync(path, `${path}-moved`);
    symlinkSync(run.repo, path);
    await helper.ok("turn.stop", { turnId: one.turnId }, 60_000);
    assert.equal(await helper.ended(two.turnId), "failed");
    assert.deepEqual(inputs(run), [RUNS_ON]);
  });

  test("a turn waiting for an answer gives its place away", async () => {
    const run = scratch();
    const helper = await start(run, ["--max-running", "1"]);
    const one = await helper.task(APPROVAL);
    const { approvalId } = await helper.asked(one.turnId);
    const two = await helper.task("Second.");
    assert.equal(await helper.ended(two.turnId), "completed");
    await helper.ok("turn.answer", { turnId: one.turnId, approvalId, allow: true });
    assert.equal(await helper.ended(one.turnId), "completed");
  });

  test("what waited when Remy quit goes on after it, and what was cut off is not repeated", async () => {
    const run = scratch();
    let helper = await start(run, ["--max-running", "1"]);
    const one = await helper.task(RUNS_ON);
    await reached(run, RUNS_ON);
    await helper.say(one.threadId, "Held.", "queue");
    const two = await helper.task("Second.");
    await helper.event("turn.queued", ({ turnId }) => turnId === two.turnId, 60_000);
    assert.deepEqual(await helper.ok("shutdown", {}, 60_000), { stopped: true });
    await helper.exited;

    helper = await start(run, ["--max-running", "1"]);
    const { threads } = await helper.ok("thread.list", {});
    const of = ({ threadId }) => threads.find((thread) => thread.threadId === threadId);
    assert.deepEqual([of(one).status, of(one).queue.map(({ text }) => text), of(two).status, of(two).queue], ["stopped", ["Held."], "queued", [{ turnId: two.turnId, text: "Second." }]]);
    await helper.event("turn.thread", (event) => event.turnId === two.turnId, 60_000);
    assert.equal(await helper.ended(two.turnId), "completed");
    await sleep(500);
    assert.deepEqual(inputs(run), [RUNS_ON, "Second."]);
    assert.equal(readdirSync(join(run.worktrees, readdirSync(run.worktrees)[0])).length, 2);
  });

  for (const [how, end] of [["was closed", (helper) => helper.ok("shutdown", {}, 60_000)], ["crashed", (helper) => helper.child.kill("SIGKILL")]]) {
    test(`a task Remy ${how} on while making its folder goes on, and one he stopped first doesn't`, async () => {
      const run = scratch();
      let helper = await start(run);
      const stopped = await helper.task("Not this.", { commandId: "first" });
      helper.request("turn.stop", { turnId: stopped.turnId }, 60_000).catch(() => {});
      await helper.ok("thread.list", {});
      const commandId = "press";
      const task = await helper.task("Do this.", { commandId });
      await end(helper);
      await helper.exited;

      helper = await start(run);
      assert.deepEqual(await helper.task("Do this.", { commandId }), task, "the same press is the same task");
      assert.deepEqual(await helper.task("Not this.", { commandId: "first" }), stopped, "also for the one he stopped");
      const { threads } = await helper.ok("thread.list", {});
      assert.deepEqual(threads.map(({ threadId, turnId, title, status, queue, workspaceMissing }) => ({ threadId, turnId, title, status, queue, workspaceMissing })), [
        { threadId: task.threadId, turnId: task.turnId, title: "Do this.", status: "queued", queue: [{ turnId: task.turnId, text: "Do this." }], workspaceMissing: false },
      ]);
      assert.equal(await helper.ended(task.turnId), "completed");
      assert.deepEqual(inputs(run), ["Do this."]);
      const [project] = readdirSync(run.worktrees);
      assert.equal(readdirSync(join(run.worktrees, project)).length, 1);
    });
  }
});

test("a helper started while an earlier one still ends waits for it, and then takes over its tasks", { timeout: 180_000 }, async () => {
  const run = scratch();
  const earlier = await start(run);
  const { turnId, threadId } = await earlier.task("Do this.");
  earlier.child.kill("SIGSTOP");
  earlier.child.stdin.end();
  const unwanted = startHelper(run, { args: ["--worktrees", run.worktrees] });
  unwanted.request("hello", { protocol: 1 }, 60_000).catch(() => {});
  let answered = false;
  const starting = start(run).then((helper) => ((answered = true), helper));
  await sleep(2_000);
  unwanted.child.stdin.end();
  assert.deepEqual(await unwanted.exited, { code: 0, signal: null }, "one nobody waits for any more ends");
  assert.deepEqual([answered, unwanted.lines], [false, []]);
  earlier.child.kill("SIGCONT");
  const helper = await starting;
  assert.notEqual(earlier.child.exitCode, null);
  assert.deepEqual((await helper.ok("thread.list", {})).threads.map((thread) => [thread.threadId, thread.status]), [[threadId, "queued"]]);
  assert.equal(await helper.ended(turnId), "completed");
  assert.deepEqual(inputs(run), ["Do this."]);
});

test("a helper started while a crashed one's engine still ends waits for that too", { timeout: 180_000 }, async () => {
  const run = scratch();
  const earlier = await start(run);
  const engine = descendants(earlier.pid).filter((pid) => pid !== earlier.pid);
  assert.ok(engine.length > 0);
  // A short one may end by itself meanwhile.
  const signal = (name) =>
    engine.forEach((pid) => {
      try {
        process.kill(pid, name);
      } catch {}
    });
  signal("SIGSTOP");
  earlier.child.kill("SIGKILL");
  await earlier.exited;
  const helper = startHelper(run, { args: ["--worktrees", run.worktrees] });
  fixture().helpers.push(helper);
  const greeting = helper.ok("hello", { protocol: 1 }, 60_000);
  await until(() => helper.stderr.includes("already owns"), "the engine to be refused");
  signal("SIGCONT");
  assert.equal((await greeting).protocol, 1);
});

test("a Stop that comes with a later helper's first list counts", { timeout: 180_000 }, async () => {
  for (const [stop, answer] of [["turn.stop", "stopped"], ["thread.stop", "stopped"], ["turn.unqueue", "removed"]]) {
    const run = scratch();
    let helper = await start(run);
    const { turnId, threadId } = await helper.task("Not this.");
    helper.child.kill("SIGKILL");
    await helper.exited;
    helper = await start(run);
    const id = helper.nextId;
    helper.nextId += 2;
    const params = { turnId, threadId };
    helper.send(`${JSON.stringify({ id, method: "thread.list", params: {} })}\n${JSON.stringify({ id: id + 1, method: stop, params })}`);
    const [listed, stopped] = await Promise.all([id, id + 1].map((wanted) => helper.waitFor((line) => line.id === wanted, `reply ${wanted}`, 60_000)));
    assert.equal(stopped.result?.[answer], true, stop);
    assert.deepEqual(listed.result.threads.filter(({ queue }) => queue), [], stop);
    await helper.ok("thread.list", {});
    await sleep(2_000);
    assert.deepEqual(inputs(run), [], stop);
  }
});

test("a message sent with the Stop of a task that never began is refused", { timeout: 60_000 }, async () => {
  const run = scratch();
  const helper = await start(run);
  for (const stop of ["turn.stop", "thread.stop"]) {
    const { turnId, threadId } = await helper.task("Not this.");
    const [stopped, said] = await Promise.all([helper.ok(stop, { turnId, threadId }, 60_000), helper.request("turn.message", { threadId, text: "But this.", delivery: "steer" }, 60_000)]);
    assert.equal(stopped.stopped, true);
    assert.equal(said.error?.code, "stale");
  }
  assert.deepEqual((await helper.ok("thread.list", {})).threads, []);
  assert.deepEqual(inputs(run), []);
});

describe("agents a task starts", { timeout: 300_000 }, () => {
  test("a child is shown under its task, can be read, and stays after a restart", async () => {
    const run = scratch();
    let helper = await start(run);
    const { turnId, threadId } = await helper.task("[replay:subagent_v2] Start one.");
    assert.equal(await helper.ended(turnId), "completed");
    const news = helper.events("turn.child").map(({ params }) => params);
    assert.ok(news.length >= 2);
    assert.ok(news.every((child) => child.parentThreadId === threadId && child.title !== ""));
    assert.deepEqual([news[0].status, news.at(-1).status], ["running", "completed"]);
    const [{ threadId: childId, title }] = news;
    const { items } = await helper.ok("thread.read", { threadId: childId });
    assert.ok(items.some(({ kind }) => kind === "assistant"));
    assert.equal((await helper.request("turn.message", { threadId: childId, text: "x", delivery: "steer" })).error.reason, "child");
    await helper.ok("shutdown", {}, 60_000);
    await helper.exited;
    helper = await start(run);
    const child = await helper.thread(childId);
    assert.deepEqual([child.parentThreadId, child.title, child.status], [threadId, title, "completed"]);
  });

  test("a child's approval is asked on its task", async () => {
    const run = scratch();
    const helper = await start(run);
    const { turnId } = await helper.task("[replay:subagent_v2_approval] Start one that asks.");
    const { approvalId, kind } = await helper.asked(turnId);
    assert.equal(kind, "command");
    assert.deepEqual(await helper.ok("turn.answer", { turnId, approvalId, allow: true }), { accepted: true });
    assert.equal(await helper.ended(turnId), "completed");
  });

  test("stopping a task stops the agents it started", async () => {
    const run = scratch();
    const helper = await start(run);
    const { turnId, threadId } = await helper.task("[replay:subagent_v2_approval] Start one that asks.");
    await helper.asked(turnId);
    const [{ params }] = helper.events("turn.child");
    assert.deepEqual(await helper.ok("thread.stop", { threadId }, 60_000), { stopped: true, unconfirmed: [] });
    assert.equal((await helper.thread(params.threadId)).status, "stopped");
  });

  for (const stop of ["turn.stop", "thread.stop"]) {
    test(`what he writes while ${stop} still ends agents begins after it, and keeps its own agents`, async () => {
      const run = scratch();
      const helper = await start(run, [], { server: serverAllowing(run, ["create_threads"]) });
      const { turnId, threadId } = await helper.task(APPROVAL);
      await helper.asked(turnId);
      const tools = await agentTools(run);
      assert.ok((await tools.call("create_threads", { threads: [{ prompt: RUNS_ON, target: { options: { remySandbox: "workspaceWrite" } } }] })).result);
      await until(() => received(run, "turn/start").length === 2, "the agent to start");
      let answered = false;
      const stopping = helper.ok(stop, { turnId, threadId }, 60_000).finally(() => (answered = true));
      assert.equal(await helper.ended(turnId), "stopped");
      const next = await helper.say(threadId, "[replay:subagent_v2_approval] Start one that asks.", "steer");
      assert.equal(answered, false, "written while Stop still ran");
      await until(() => answered || inputs(run).some((text) => text.includes("Start one that asks.")), "Stop, or the next turn");
      assert.equal(answered, true, "the next turn began before Stop was done");
      assert.equal((await stopping).stopped, true);
      const { approvalId } = await helper.asked(next.turnId);
      assert.deepEqual(await helper.ok("turn.answer", { turnId: next.turnId, approvalId, allow: true }), { accepted: true });
      assert.equal(await helper.ended(next.turnId), "completed");
    });
  }

  test("a task's folder stays while an agent it started still works in it", async () => {
    const run = scratch();
    const helper = await start(run, [], { server: serverAllowing(run, ["create_threads"]) });
    const { turnId, threadId } = await helper.task(APPROVAL);
    const { approvalId } = await helper.asked(turnId);
    const tools = await agentTools(run);
    assert.ok((await tools.call("create_threads", { threads: [{ prompt: RUNS_ON, target: { options: { remySandbox: "workspaceWrite" } } }] })).result);
    await until(() => received(run, "turn/start").length === 2, "the agent to start");
    await helper.ok("turn.answer", { turnId, approvalId, allow: true });
    assert.equal(await helper.ended(turnId), "completed");
    const { path } = await helper.thread(threadId);
    for (const discard of [false, true]) {
      const { removed, kept } = await helper.ok("workspace.remove", { threadId, discard }, 60_000);
      assert.deepEqual([removed, kept?.reason, existsSync(path)], [false, "running", true]);
    }
    assert.deepEqual(await helper.ok("thread.stop", { threadId }, 60_000), { stopped: true, unconfirmed: [] });
    assert.equal((await helper.ok("workspace.remove", { threadId, discard: true }, 60_000)).removed, true);
  });
});

describe("a project's own commands", { timeout: 300_000 }, () => {
  test("a failed install is told to the agent and not shown as his words, and his tests run in the task", async () => {
    const run = scratch();
    const helper = await start(run);
    const { projectId } = await helper.ok("project.open", { path: run.repo });
    await helper.ok("project.setup.set", { projectId, install: "echo no registry; exit 7", test: "pwd; exit 1" });
    const { turnId, threadId } = await helper.task("Fix it.");
    assert.equal(await helper.ended(turnId), "completed");
    assert.deepEqual(helper.events("turn.setup", turnId).map(({ params }) => [params.stage, params.status]), [["worktree", "running"], ["worktree", "done"], ["install", "running"], ["install", "failed"]]);
    const [asked] = inputs(run);
    assert.match(asked, /exit code 7[\s\S]*no registry[\s\S]*\n\nFix it\.$/);
    const { items } = await helper.ok("thread.read", { threadId });
    assert.deepEqual(items.filter(({ kind }) => kind === "user").map(({ text }) => text), ["Fix it."]);

    const { runId } = await helper.ok("checks.run", { threadId, scope: "all", commandId: "tests" });
    const { params } = await helper.event("checks.finished", (event) => event.runId === runId, 60_000);
    assert.deepEqual([params.outcome, params.exitCode], ["failed", 1]);
    const { path } = await helper.thread(threadId);
    assert.ok(helper.events("checks.output").map(({ params }) => params.text).join("").includes(path));

    const next = await helper.say(threadId, "And this.", "steer");
    assert.equal(await helper.ended(next.turnId), "completed");
    assert.equal(inputs(run).at(-1), "And this.");
    assert.deepEqual(helper.events("turn.setup", next.turnId), [], "nothing is installed again");
  });
});
