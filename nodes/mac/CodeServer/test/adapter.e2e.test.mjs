import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import {
  assertEngineGit,
  codexFrames,
  codexPids,
  descendants,
  fixtures,
  isAlive,
  makeScratch,
  removeScratch,
  seedManagedCodex,
  sleep,
  startHelper,
} from "./harness.mjs";
import { git, installPrograms, plantRepository } from "./repos.mjs";

const APPROVAL = "[replay:tool_call_read_only_on_request] Create .codex-probe-write-action.txt.";
const INTERRUPT = "[replay:turn_interrupt] Run sleep 30, then answer.";

const scratches = [];
const scratch = () => {
  const made = makeScratch();
  scratches.push(made);
  return made;
};
const helpers = [];
const start = (...args) => {
  const helper = startHelper(...args);
  helpers.push(helper);
  return helper;
};
after(() => {
  for (const helper of helpers) helper.child.kill("SIGKILL");
  scratches.forEach(removeScratch);
});

const greet = async (helper) => {
  const hello = await helper.ok("hello", { protocol: 1 }, 60_000);
  assert.equal(hello.protocol, 1);
  return hello;
};

/** The helper and everything under it, for checking that shutdown leaves nothing behind. */
const tree = (helper, run) => [...new Set([...descendants(helper.pid), ...codexPids(run)])];

const assertAllGone = async (pids) => {
  for (let attempt = 0; attempt < 50 && pids.some(isAlive); attempt++) await sleep(100);
  assert.deepEqual(pids.filter(isAlive), [], "every helper process has exited");
};

const lineIndex = (helper, predicate) => helper.lines.findIndex(predicate);

test("a Codex that starts slowly is waited for, when it opens and after signing out", { timeout: 120_000 }, async () => {
  const run = scratch();
  const helper = start(run, { env: { FAKE_CODEX_START_MS: "4000" } });
  assert.deepEqual((await greet(helper)).auth, { state: "connected", account: "replay@example.invalid" });
  assert.deepEqual(await helper.ok("auth.disconnect", {}, 60_000), { state: "signedOut" });
  assert.deepEqual(helper.events("auth").map(({ params }) => params.state).filter((state) => state === "unavailable"), []);
});

test("a question that is declined lets the turn go on", { timeout: 120_000 }, async () => {
  const run = scratch();
  const helper = start(run, { env: { FAKE_CODEX_SCENARIOS: "plan_questions" } });
  await greet(helper);
  const { turnId } = await helper.ok("turn.start", { cwd: run.workspace, prompt: "Ask me.", mode: "readOnly" }, 60_000);
  const { params } = await helper.event("turn.approval", (event) => event.turnId === turnId, 60_000);
  assert.deepEqual([params.kind, "questions" in params], ["question", false]);
  assert.deepEqual(await helper.ok("turn.answer", { turnId, approvalId: params.approvalId, allow: false }), { accepted: true });
  assert.equal((await helper.event("turn.finished", (event) => event.turnId === turnId, 60_000)).params.outcome, "completed");
});

describe("an answer as it is written", { timeout: 120_000 }, () => {
  test("arrives in parts while Codex writes it, and whole at the end", async () => {
    const run = scratch();
    const helper = start(run, { env: { FAKE_CODEX_SCENARIOS: "command_output_streaming", FAKE_CODEX_DELTA_MS: "150" } });
    await greet(helper);
    const { turnId } = await helper.ok("turn.start", { cwd: run.workspace, prompt: "x", mode: "readOnly" }, 60_000);
    await helper.event("turn.finished", (event) => event.turnId === turnId, 60_000);
    const parts = helper.events("turn.delta", turnId).map(({ params }) => params.text);
    assert.equal(parts.join(""), "I’ll run the command in the foreground and wait for it to finish.command output fixture complete");
    assert.ok(parts.length >= 5, `came in ${parts.length} parts`);
    assert.ok(parts[0].length < 40, "the first part didn't wait for the sentence");
  });

  test("an answer Codex begins again after losing its connection replaces its draft", async () => {
    const run = scratch();
    const recorded = readFileSync(join(fixtures, "command_output_streaming", "codex_transcript.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const at = recorded.findIndex(({ frame }) => frame?.method === "item/started" && frame.params.item.phase === "final_answer");
    const { item, threadId, turnId: codexTurn } = recorded[at].frame.params;
    const draft = recorded.slice(at, at + 4).map((entry) => JSON.parse(JSON.stringify(entry).replaceAll(item.id, "msg_draft")));
    const lost = { type: "emit_inbound", label: "error", frame: { method: "error", params: { threadId, turnId: codexTurn, willRetry: true, error: { message: "Reconnecting... 1/5", codexErrorInfo: null, additionalDetails: null } } } };
    const folder = join(run.root, "fixtures");
    mkdirSync(join(folder, "retried"), { recursive: true });
    writeFileSync(join(folder, "retried", "codex_transcript.ndjson"), [...recorded.slice(0, at), ...draft, lost, ...recorded.slice(at)].map((entry) => JSON.stringify(entry)).join("\n"));

    const helper = start(run, { env: { FAKE_CODEX_FIXTURES: folder, FAKE_CODEX_SCENARIOS: "retried", FAKE_CODEX_DELTA_MS: "300" } });
    await greet(helper);
    const { turnId } = await helper.ok("turn.start", { cwd: run.workspace, prompt: "x", mode: "readOnly" }, 60_000);
    await helper.event("turn.finished", (event) => event.turnId === turnId, 60_000);
    const shown = new Map();
    for (const { event, params } of helper.lines) {
      if (event === "turn.delta") shown.set(params.id, (shown.get(params.id) ?? "") + params.text);
      if (event === "turn.correction") shown.set(params.id, params.text);
    }
    assert.equal(helper.events("turn.correction", turnId).length, 1);
    assert.deepEqual([...shown.values()], ["I’ll run the command in the foreground and wait for it to finish.", "", "command output fixture complete"]);
  });
});

describe("a Swift session against the real T3 server and replayed Codex", { timeout: 240_000 }, () => {
  let run;
  let helper;
  before(() => {
    run = scratch();
    helper = start(run);
  });
  let approvalThread;

  test("only hello is accepted first, and hello reports protocol, upstream and auth", async () => {
    const early = await helper.request("auth.status");
    assert.equal(early.error.code, "invalid");
    assert.equal(existsSync(join(run.base, "userdata", "statev2.sqlite")), false, "nothing starts before hello");
    const wrong = await helper.request("hello", { protocol: 2 });
    assert.equal(wrong.error.code, "invalid");
    const hello = await greet(helper);
    assert.equal(hello.upstream, "t3code v0.1.17 7d83e0c");
    assert.equal(typeof hello.version, "string");
    assert.deepEqual(hello.auth, { state: "connected", account: "replay@example.invalid" });
  });

  test("framing and validation errors", async () => {
    assert.equal((await helper.request("no.such.method")).error.code, "unsupported");
    helper.send('{"id": 900, "method": "auth.status", oops}');
    assert.equal((await helper.waitFor((line) => line.id === 900, "malformed reply")).error.code, "invalid");
    helper.send(JSON.stringify({ id: 901, method: "turn.start", params: { prompt: "x".repeat(1024 * 1024) } }));
    assert.equal((await helper.waitFor((line) => line.id === 901, "oversize reply")).error.code, "invalid");
    const outside = await helper.request("turn.start", { cwd: run.root, prompt: "hi", mode: "readOnly" });
    assert.equal(outside.error.code, "invalid");
    const badMode = await helper.request("turn.start", { cwd: run.workspace, prompt: "hi", mode: "fullAccess" });
    assert.equal(badMode.error.code, "invalid");
    const stale = await helper.request("turn.start", {
      cwd: run.workspace,
      prompt: "hi",
      mode: "readOnly",
      threadId: "00000000-0000-4000-8000-000000000000",
    });
    assert.equal(stale.error.code, "stale");
  });

  test("a turn runs, asks for approval, applies Swift's one-shot allow and completes", async () => {
    const { turnId } = await helper.ok("turn.start", { cwd: run.workspace, prompt: APPROVAL, mode: "workspaceWrite" });
    const thread = await helper.event("turn.thread", (params) => params.turnId === turnId);
    approvalThread = thread.params.threadId;
    const approval = await helper.event("turn.approval", (params) => params.turnId === turnId);
    assert.equal(approval.params.kind, "command");
    assert.match(approval.params.command, /printf '%s' 'codex app-server approval fixture'/);
    assert.equal(approval.params.cwd, run.workspace);
    assert.match(approval.params.reason, /May I create/);

    const busy = await helper.request("turn.start", { cwd: run.workspace, prompt: APPROVAL, mode: "workspaceWrite", threadId: approvalThread });
    assert.equal(busy.error.code, "busy");
    assert.equal((await helper.request("thread.forget", { threadId: approvalThread })).error.code, "busy");

    const answer = await helper.ok("turn.answer", { turnId, approvalId: approval.params.approvalId, allow: true });
    assert.deepEqual(answer, { accepted: true });
    await helper.event("turn.finished", (params) => params.turnId === turnId);

    const events = helper.turnLines(turnId).filter((line) => line.event);
    assert.equal(events[0].event, "turn.thread", "turn.thread comes first");
    assert.deepEqual(events.at(-1).params, { turnId, outcome: "completed" });
    assert.equal(helper.events("turn.finished", turnId).length, 1);
    const names = events.map((line) => line.event);
    assert.ok(names.indexOf("turn.delta") > 0);
    assert.ok(names.indexOf("turn.approval") < names.indexOf("turn.resolved"));
    assert.ok(names.lastIndexOf("turn.delta") > names.indexOf("turn.resolved"), "the final answer streams after approval");
    assert.equal(readFileSync(join(run.workspace, ".codex-probe-write-action.txt"), "utf8"), "codex app-server approval fixture");

    const again = await helper.ok("turn.answer", { turnId, approvalId: approval.params.approvalId, allow: true });
    assert.deepEqual(again, { accepted: false });
    const unknown = await helper.ok("turn.answer", { turnId, approvalId: "approval-999", allow: false });
    assert.deepEqual(unknown, { accepted: false });
    assert.deepEqual(await helper.ok("turn.stop", { turnId }), { stopped: true });
  });

  test("Codex only ever saw Edit's working-copy sandbox and a one-shot accept", () => {
    const frames = codexFrames(run).filter((entry) => entry.direction === "in");
    const turnStarts = frames.filter((entry) => entry.frame.method === "turn/start");
    assert.ok(turnStarts.length >= 1);
    for (const { frame } of turnStarts) {
      assert.equal(frame.params.approvalPolicy, "on-request");
      assert.deepEqual(frame.params.sandboxPolicy, {
        type: "workspaceWrite",
        writableRoots: [],
        networkAccess: false,
        excludeSlashTmp: true,
        excludeTmpdirEnvVar: true,
      });
    }
    const decisions = frames.filter((entry) => entry.frame.result?.decision).map((entry) => entry.frame.result.decision);
    assert.deepEqual(decisions, ["accept"]);
    const raw = readFileSync(join(run.root, "codex.ndjson"), "utf8");
    assert.doesNotMatch(raw, /dangerFullAccess|danger-full-access|acceptForSession|acceptAlways/);
  });

  test("a second turn continues the same thread", async () => {
    const { turnId } = await helper.ok("turn.start", {
      cwd: run.workspace,
      prompt: APPROVAL,
      mode: "workspaceWrite",
      threadId: approvalThread,
    });
    const thread = await helper.event("turn.thread", (params) => params.turnId === turnId);
    assert.equal(thread.params.threadId, approvalThread);
    const approval = await helper.event("turn.approval", (params) => params.turnId === turnId);
    assert.deepEqual(await helper.ok("turn.answer", { turnId, approvalId: approval.params.approvalId, allow: false }), { accepted: true });
    const finished = await helper.event("turn.finished", (params) => params.turnId === turnId);
    assert.equal(finished.params.outcome, "completed");
  });

  test("Stop interrupts, force-stops and confirms after turn.finished stopped", async () => {
    const { turnId } = await helper.ok("turn.start", { cwd: run.workspace, prompt: INTERRUPT, mode: "readOnly" });
    const { params } = await helper.event("turn.thread", (event) => event.turnId === turnId);
    await sleep(1500);
    const id = helper.nextId;
    assert.deepEqual(await helper.ok("turn.stop", { turnId }), { stopped: true });
    const finishedAt = lineIndex(helper, (line) => line.event === "turn.finished" && line.params.turnId === turnId);
    const repliedAt = lineIndex(helper, (line) => line.id === id);
    assert.ok(finishedAt !== -1 && finishedAt < repliedAt, "turn.finished precedes the stop reply");
    assert.equal(helper.lines[finishedAt].params.outcome, "stopped");
    assert.equal(helper.turnLines(turnId).filter((line) => line.event).at(-1).event, "turn.finished");
    const interrupts = codexFrames(run).filter((entry) => entry.direction === "in" && entry.frame.method === "turn/interrupt");
    assert.ok(interrupts.length >= 1, "Codex received turn/interrupt");
    assert.deepEqual(await helper.ok("turn.stop", { turnId }), { stopped: true });

    assert.deepEqual(await helper.ok("thread.forget", { threadId: params.threadId }), { forgotten: true });
    assert.deepEqual(await helper.ok("thread.forget", { threadId: params.threadId }), { forgotten: true });
    assert.deepEqual(await helper.ok("thread.forget", { threadId: "00000000-0000-4000-8000-0000000000ff" }), { forgotten: true });
    const gone = await helper.request("turn.start", { cwd: run.workspace, prompt: "hi", mode: "readOnly", threadId: params.threadId });
    assert.equal(gone.error.code, "stale");
  });

  test("more than 64 requests in flight reply busy", async () => {
    const first = helper.nextId;
    const batch = Array.from({ length: 70 }, (_, index) => JSON.stringify({ id: first + index, method: "auth.status", params: {} }));
    helper.nextId += 70;
    helper.send(batch.join("\n"));
    const replies = await Promise.all(batch.map((_, index) => helper.waitFor((line) => line.id === first + index, "batch reply")));
    const busy = replies.filter((reply) => reply.error?.code === "busy").length;
    assert.equal(busy, 6);
    assert.equal(replies.filter((reply) => reply.result?.state === "connected").length, 64);
  });

  test("sign-in needs the network and fails cleanly without it", async () => {
    const reply = await helper.request("auth.connect", {}, 60_000);
    assert.equal(reply.error?.code, "unavailable");
  });

  test("disconnect signs out and announces it", async () => {
    const state = await helper.ok("auth.disconnect");
    assert.deepEqual(state, { state: "signedOut" });
    const event = await helper.event("auth", (params) => params.state === "signedOut");
    assert.deepEqual(event.params, { state: "signedOut" });
    assert.deepEqual(await helper.ok("auth.status"), { state: "signedOut" });
    const refused = await helper.request("turn.start", { cwd: run.workspace, prompt: "hi", mode: "readOnly" });
    assert.equal(refused.error.code, "authRequired");
  });

  test("shutdown confirms, the T3 child and Codex are gone, and the helper exits 0", async () => {
    const pids = tree(helper, run);
    assert.ok(pids.length >= 3, "helper, T3 and Codex were running");
    assert.deepEqual(await helper.ok("shutdown"), { stopped: true });
    assert.deepEqual(await helper.exited, { code: 0, signal: null });
    await assertAllGone(pids);
    assert.doesNotMatch(helper.stderr, /synthetic-replay-access-token|Create \.codex-probe/);
  });
});

describe("Read-only intake", { timeout: 120_000 }, () => {
  test("Read-only declines an approval request itself: Swift is never asked and nothing is written", async () => {
    const run = scratch();
    const helper = start(run);
    await greet(helper);
    const { turnId } = await helper.ok("turn.start", { cwd: run.workspace, prompt: APPROVAL, mode: "readOnly" });
    const finished = await helper.event("turn.finished", (params) => params.turnId === turnId);
    assert.equal(finished.params.outcome, "completed");
    assert.deepEqual(helper.events("turn.approval", turnId), []);
    assert.equal(existsSync(join(run.workspace, ".codex-probe-write-action.txt")), false);
    const decisions = codexFrames(run)
      .filter((entry) => entry.direction === "in" && entry.frame.result?.decision)
      .map((entry) => entry.frame.result.decision);
    assert.deepEqual(decisions, ["decline"]);
    assert.deepEqual(await helper.ok("shutdown"), { stopped: true });
  });
});

describe("shutdown and exits", { timeout: 180_000 }, () => {
  test("shutdown during a pending approval stops the turn first", async () => {
    const run = scratch();
    const helper = start(run);
    await greet(helper);
    const { turnId } = await helper.ok("turn.start", { cwd: run.workspace, prompt: APPROVAL, mode: "workspaceWrite" });
    await helper.event("turn.approval", (params) => params.turnId === turnId);
    const pids = tree(helper, run);
    const id = helper.nextId;
    assert.deepEqual(await helper.ok("shutdown"), { stopped: true });
    const finishedAt = lineIndex(helper, (line) => line.event === "turn.finished" && line.params.turnId === turnId);
    assert.ok(finishedAt !== -1 && finishedAt < lineIndex(helper, (line) => line.id === id));
    assert.equal(helper.lines[finishedAt].params.outcome, "stopped");
    assert.deepEqual(await helper.exited, { code: 0, signal: null });
    await assertAllGone(pids);
  });

  test("end of stdin shuts down without a reply", async () => {
    const run = scratch();
    const helper = start(run);
    await greet(helper);
    const pids = tree(helper, run);
    const before = helper.lines.length;
    helper.child.stdin.end();
    assert.deepEqual(await helper.exited, { code: 0, signal: null });
    assert.equal(helper.lines.length, before);
    await assertAllGone(pids);
  });

  test("an untouched helper starts nothing and exits when idle", async () => {
    const run = scratch();
    const helper = start(run, { idleExitSeconds: 1 });
    assert.deepEqual(await helper.exited, { code: 0, signal: null });
    assert.deepEqual(helper.lines, [{ event: "idle.exit", params: {} }]);
    assert.equal(existsSync(join(run.base, "userdata", "statev2.sqlite")), false, "T3 never started");
  });

  test("idle exit stops T3 and exits 0 after the idle deadline", async () => {
    const run = scratch();
    const helper = start(run, { idleExitSeconds: 2 });
    await greet(helper);
    const pids = tree(helper, run);
    const repliedAt = Date.now();
    await helper.event("idle.exit", () => true, 15_000);
    assert.ok(Date.now() - repliedAt >= 1900);
    assert.deepEqual(await helper.exited, { code: 0, signal: null });
    await assertAllGone(pids);
  });

  test("a request read after idle.exit is refused with its id and never processed", async () => {
    const run = scratch();
    const helper = start(run, { idleExitSeconds: 2 });
    await greet(helper);
    const pids = tree(helper, run);
    await helper.event("idle.exit", () => true, 15_000);
    const late = await helper.request("turn.start", { cwd: run.workspace, prompt: APPROVAL, mode: "readOnly" }, 15_000);
    assert.deepEqual(late.error?.code, "unavailable");
    assert.equal(helper.lines.filter((line) => line.event === "turn.thread").length, 0);
    assert.deepEqual(await helper.exited, { code: 0, signal: null });
    await assertAllGone(pids);
    assert.equal(codexFrames(run).filter((entry) => entry.frame.method === "turn/start").length, 0);
  });

  test("a SIGKILLed helper takes T3 and Codex down with it", async () => {
    const run = scratch();
    const helper = start(run);
    await greet(helper);
    const { turnId } = await helper.ok("turn.start", { cwd: run.workspace, prompt: APPROVAL, mode: "workspaceWrite" });
    await helper.event("turn.approval", (params) => params.turnId === turnId);
    const pids = tree(helper, run);
    try {
      process.kill(helper.pid, "SIGKILL");
      await helper.exited;
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline && pids.some(isAlive)) await sleep(100);
      assert.deepEqual(pids.filter(isAlive), [], "the whole tree exits within 10 s");
    } finally {
      for (const pid of pids.filter(isAlive)) process.kill(pid, "SIGKILL");
    }
  });

  test("a pending approval blocks idle exit until the turn finishes", async () => {
    const run = scratch();
    const helper = start(run, { idleExitSeconds: 2 });
    await greet(helper);
    const { turnId } = await helper.ok("turn.start", { cwd: run.workspace, prompt: APPROVAL, mode: "workspaceWrite" });
    const approval = await helper.event("turn.approval", (params) => params.turnId === turnId);
    await sleep(5000);
    assert.equal(helper.events("idle.exit").length, 0, "no idle exit while an approval is pending");
    assert.ok(isAlive(helper.pid));
    await helper.ok("turn.answer", { turnId, approvalId: approval.params.approvalId, allow: true });
    await helper.event("turn.finished", (params) => params.turnId === turnId);
    await helper.event("idle.exit", () => true, 15_000);
    assert.deepEqual(await helper.exited, { code: 0, signal: null });
  });
});

describe("Stop fences approval answers", { timeout: 120_000 }, () => {
  test("an allow sent right after turn.stop is not accepted and never reaches Codex", async () => {
    const run = scratch();
    const helper = start(run);
    await greet(helper);
    const { turnId } = await helper.ok("turn.start", { cwd: run.workspace, prompt: APPROVAL, mode: "workspaceWrite" });
    const approval = await helper.event("turn.approval", (params) => params.turnId === turnId);
    const stopId = helper.nextId++;
    const answerId = helper.nextId++;
    helper.child.stdin.write(
      `${JSON.stringify({ id: stopId, method: "turn.stop", params: { turnId } })}\n` +
        `${JSON.stringify({ id: answerId, method: "turn.answer", params: { turnId, approvalId: approval.params.approvalId, allow: true } })}\n`,
    );
    const answer = await helper.waitFor((line) => line.id === answerId, "reply to turn.answer");
    assert.deepEqual(answer.result, { accepted: false });
    const stop = await helper.waitFor((line) => line.id === stopId, "reply to turn.stop", 30_000);
    assert.deepEqual(stop.result, { stopped: true });
    const unknown = await helper.request("turn.answer", { turnId, approvalId: "approval-999", allow: true });
    assert.deepEqual(unknown.result, { accepted: false });
    const late = await helper.request("turn.answer", { turnId, approvalId: approval.params.approvalId, allow: true });
    assert.deepEqual(late.result, { accepted: false });
    assert.equal(helper.events("turn.finished", turnId).at(-1).params.outcome, "stopped");
    const decisions = codexFrames(run)
      .filter((entry) => entry.direction === "in" && entry.frame.result?.decision)
      .map((entry) => entry.frame.result.decision);
    assert.equal(decisions.includes("accept"), false, `Codex got ${JSON.stringify(decisions)}`);
    assert.deepEqual(await helper.ok("shutdown"), { stopped: true });
  });
});

/** Edit asks and Swift declines; Read-only never asks Swift, so the turn ends on its own. */
const declineIfAsked = async (helper, turnId, mode) => {
  if (mode === "readOnly") return;
  const approval = await helper.event("turn.approval", (params) => params.turnId === turnId);
  await helper.ok("turn.answer", { turnId, approvalId: approval.params.approvalId, allow: false });
};

describe("sandbox per turn", { timeout: 180_000 }, () => {
  test("workspaceWrite reaches Codex as a workspace-write sandbox and readOnly stays read-only", async () => {
    const run = scratch();
    const helper = start(run);
    await greet(helper);
    for (const mode of ["readOnly", "workspaceWrite"]) {
      const { turnId } = await helper.ok("turn.start", { cwd: run.workspace, prompt: APPROVAL, mode });
      await declineIfAsked(helper, turnId, mode);
      const finished = await helper.event("turn.finished", (params) => params.turnId === turnId);
      assert.equal(finished.params.outcome, "completed");
    }
    const turnStarts = codexFrames(run).filter((entry) => entry.direction === "in" && entry.frame.method === "turn/start");
    assert.equal(turnStarts.length, 2);
    assert.equal(turnStarts[0].frame.params.approvalPolicy, "never");
    assert.deepEqual(turnStarts[0].frame.params.sandboxPolicy, { type: "readOnly" });
    assert.equal(turnStarts[1].frame.params.approvalPolicy, "on-request");
    assert.deepEqual(turnStarts[1].frame.params.sandboxPolicy, {
      type: "workspaceWrite",
      writableRoots: [],
      networkAccess: false,
      excludeSlashTmp: true,
      excludeTmpdirEnvVar: true,
    });
    assert.deepEqual(await helper.ok("shutdown"), { stopped: true });
    assert.deepEqual(await helper.exited, { code: 0, signal: null });
  });

  test("a continued thread runs each turn in the mode its turn.start names", async () => {
    const run = scratch();
    const helper = start(run);
    await greet(helper);
    let threadId;
    for (const mode of ["workspaceWrite", "readOnly", "workspaceWrite"]) {
      const { turnId } = await helper.ok("turn.start", { cwd: run.workspace, prompt: APPROVAL, mode, ...(threadId ? { threadId } : {}) });
      const thread = await helper.event("turn.thread", (params) => params.turnId === turnId);
      threadId ??= thread.params.threadId;
      assert.equal(thread.params.threadId, threadId);
      await declineIfAsked(helper, turnId, mode);
      await helper.event("turn.finished", (params) => params.turnId === turnId);
    }
    const turnStarts = codexFrames(run).filter((entry) => entry.direction === "in" && entry.frame.method === "turn/start");
    assert.deepEqual(
      turnStarts.map((entry) => [entry.frame.params.approvalPolicy, entry.frame.params.sandboxPolicy.type]),
      [
        ["on-request", "workspaceWrite"],
        ["never", "readOnly"],
        ["on-request", "workspaceWrite"],
      ],
    );
    assert.deepEqual(await helper.ok("shutdown"), { stopped: true });
    assert.deepEqual(await helper.exited, { code: 0, signal: null });
  });
});

describe("Git in a working copy", { timeout: 240_000 }, () => {
  const turnWith = async (helper, run, name, threadId) => {
    const { turnId } = await helper.ok("turn.start", { cwd: run.workspace, prompt: APPROVAL, mode: "workspaceWrite", ...(threadId && { threadId }) });
    const thread = await helper.event("turn.thread", (params) => params.turnId === turnId);
    const approval = await helper.event("turn.approval", (params) => params.turnId === turnId);
    assert.equal(run.ran(), false, "nothing ran between the last turn and this one's question");
    plantRepository(run.root, run.workspace, name);
    rmSync(join(run.root, "hook-ran"), { force: true });
    await helper.ok("turn.answer", { turnId, approvalId: approval.params.approvalId, allow: true });
    assert.equal((await helper.event("turn.finished", (params) => params.turnId === turnId)).params.outcome, "completed");
    await sleep(1_000);
    return thread.params.threadId;
  };
  const prepared = () => {
    const run = scratch();
    installPrograms(run.root, run.workspace);
    run.ran = () => existsSync(join(run.root, "hook-ran"));
    return run;
  };

  test("the engine starts no program that a repository in a working copy names", async () => {
    const run = prepared();
    const helper = start(run);
    await greet(helper);
    const threadId = await turnWith(helper, run, "during");
    assert.equal(run.ran(), false);
    await turnWith(helper, run, "again", threadId);
    assert.equal(run.ran(), false);
    assertEngineGit(run, join(run.base, "bin"));
    assert.deepEqual(helper.events("turn.diff"), []);
    // Not status, which only runs it for files written in the same second as Git's index.
    git(join(run.workspace, "again"), "diff");
    assert.equal(run.ran(), true, "a plain Git runs it");
  });

  test("signing out and in again changes nothing about that, whatever the login shell's PATH", async () => {
    const run = prepared();
    const shells = join(run.root, "shells");
    mkdirSync(shells);
    writeFileSync(
      join(shells, "bash"),
      `#!/bin/sh\ntouch '${run.root}/shell-read'\nPATH="/usr/bin:/bin:$PATH"; export PATH\nfor last; do :; done\nexec /bin/sh -c "$last"\n`,
      { mode: 0o755 },
    );
    const helper = start(run, { env: { SHELL: join(shells, "bash") } });
    await greet(helper);
    assert.deepEqual(await helper.ok("auth.disconnect"), { state: "signedOut" });
    seedManagedCodex(run.base);
    for (let attempt = 0; attempt < 50 && (await helper.ok("auth.status")).state !== "connected"; attempt++) await sleep(200);
    await turnWith(helper, run, "later");
    assert.equal(run.ran(), false);
    assertEngineGit(run, join(run.base, "bin"));
    assert.equal(existsSync(join(run.root, "shell-read")), false);
  });
});

const environOf = (pid) =>
  Object.fromEntries(
    readFileSync(`/proc/${pid}/environ`, "utf8")
      .split("\0")
      .filter(Boolean)
      .map((entry) => [entry.slice(0, entry.indexOf("=")), entry.slice(entry.indexOf("=") + 1)]),
  );

describe("T3's environment", { timeout: 120_000 }, () => {
  test("T3 never inherits CODEX_HOME, and only T3 gets the parent watch", { skip: process.platform !== "linux" && "reads /proc/<pid>/environ" }, async () => {
    const run = scratch();
    const inherited = join(run.root, "inherited-codex-home");
    mkdirSync(inherited);
    const helper = start(run, { env: { CODEX_HOME: inherited } });
    await greet(helper);
    const { turnId } = await helper.ok("turn.start", { cwd: run.workspace, prompt: APPROVAL, mode: "workspaceWrite" });
    const approval = await helper.event("turn.approval", (params) => params.turnId === turnId);
    const adapterEnv = environOf(helper.pid);
    assert.equal(adapterEnv.CODEX_HOME, inherited);
    assert.equal("REMY_EXIT_ON_STDIN_CLOSE" in adapterEnv, false, "the adapter runs without the parent watch variable");
    const t3 = descendants(helper.pid).filter((pid) => {
      try {
        return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("--bootstrap-fd");
      } catch {
        return false;
      }
    });
    assert.equal(t3.length, 1);
    const t3Env = environOf(t3[0]);
    assert.equal("CODEX_HOME" in t3Env, false);
    assert.equal(t3Env.REMY_EXIT_ON_STDIN_CLOSE, "1");
    const codex = codexPids(run).filter(isAlive);
    assert.ok(codex.length >= 1, "the turn's Codex is running");
    for (const pid of codex) assert.notEqual(environOf(pid).CODEX_HOME, inherited);
    await helper.ok("turn.answer", { turnId, approvalId: approval.params.approvalId, allow: false });
    await helper.event("turn.finished", (params) => params.turnId === turnId);
    assert.deepEqual(await helper.ok("shutdown"), { stopped: true });
    assert.deepEqual(await helper.exited, { code: 0, signal: null });
  });
});
