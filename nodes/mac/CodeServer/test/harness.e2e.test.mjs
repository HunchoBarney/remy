import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { codexFrames, makeScratch, removeScratch, sleep, startHelper } from "./harness.mjs";
import { fingerprint, git, plainRepo, write } from "./repos.mjs";

const APPROVAL = "[replay:tool_call_read_only_on_request] Create .codex-probe-write-action.txt.";
const INTERRUPT = "[replay:turn_interrupt] Run sleep 30, then answer.";
const PROBE = ".codex-probe-write-action.txt";

const scratches = [];
const helpers = [];
after(() => {
  for (const helper of helpers) helper.child.kill("SIGKILL");
  scratches.forEach(removeScratch);
});
const scratch = () => {
  const run = makeScratch();
  scratches.push(run);
  run.repo = plainRepo(run.root, "project");
  run.worktrees = join(run.root, "worktrees");
  return run;
};
const start = async (run, harness = true) => {
  const helper = startHelper(run, { args: harness ? ["--worktrees", run.worktrees, "--user-home", run.home] : [] });
  helpers.push(helper);
  helper.hello = await helper.ok("hello", { protocol: 1 }, 60_000);
  return helper;
};
const answerProbe = async (helper, turnId) => {
  const { params } = await helper.event("turn.approval", (event) => event.turnId === turnId, 60_000);
  assert.deepEqual(await helper.ok("turn.answer", { turnId, approvalId: params.approvalId, allow: true }), { accepted: true });
  return helper.event("turn.finished", (event) => event.turnId === turnId, 60_000);
};

describe("without --worktrees the harness is off", { timeout: 120_000 }, () => {
  test("nothing is advertised, added methods are unknown and added fields are refused", async () => {
    const run = scratch();
    const helper = await start(run, false);
    assert.equal("features" in helper.hello, false);
    for (const method of ["project.open", "thread.list", "models.list", "tools.list"]) {
      assert.equal((await helper.request(method, { path: run.repo })).error.code, "unsupported");
    }
    const refused = await helper.request("turn.start", { cwd: run.workspace, prompt: "x", mode: "readOnly", workspace: { projectId: "x" } });
    assert.equal(refused.error.code, "invalid");
    assert.equal(existsSync(join(run.base, "harness")), false);
    assert.equal(existsSync(run.worktrees), false);
  });
});

describe("tasks in worktrees of a real repository", { timeout: 300_000 }, () => {
  let run;
  let helper;
  let projectId;
  let his;
  const startTask = (params = {}) =>
    helper.ok("turn.start", { prompt: APPROVAL, mode: "workspaceWrite", title: "Add the probe", workspace: { projectId }, ...params }, 60_000);

  before(async () => {
    run = scratch();
    write(run.repo, { "src/a.txt": "his unfinished work\n" });
    his = fingerprint(run.repo);
    helper = await start(run);
    assert.deepEqual(helper.hello.features, ["harness"]);
    ({ projectId } = await helper.ok("project.open", { path: run.repo }));
  });

  let first;
  test("a task runs in its own worktree and branch, and his folder stays as it was", async () => {
    const started = await startTask({ commandId: "press-1" });
    first = started.threadId;
    assert.deepEqual(await startTask({ commandId: "press-1" }), started, "a repeated press starts nothing");
    const { params: place } = await helper.event("turn.workspace", (event) => event.turnId === started.turnId);
    assert.match(place.branch, /^remy\/add-the-probe-[a-z]{4}$/);
    assert.equal(place.baseCommit, git(run.repo, "rev-parse", "HEAD"));
    assert.ok(place.path.startsWith(run.worktrees));
    const live = await helper.event("turn.approval", (event) => event.turnId === started.turnId, 60_000);
    assert.equal(live.params.cwd, place.path);
    const [listed] = (await helper.ok("thread.list", { projectId })).threads;
    assert.equal(listed.status, "waiting");
    assert.equal(listed.turnId, started.turnId);
    const finished = await answerProbe(helper, started.turnId);
    assert.equal(finished.params.outcome, "completed");

    const names = helper.turnLines(started.turnId).filter((line) => line.event).map((line) => line.event);
    assert.deepEqual(names.slice(0, 4), ["turn.thread", "turn.setup", "turn.setup", "turn.workspace"]);
    assert.equal(names.at(-1), "turn.finished");
    assert.equal(names.filter((name) => name === "turn.thread").length, 1);
    assert.ok(existsSync(join(place.path, PROBE)), "the edit landed in the worktree");
    assert.equal(existsSync(join(run.repo, PROBE)), false);
    assert.match(helper.events("turn.diff", started.turnId)[0].params.diff, /codex app-server approval fixture/);
    const after = fingerprint(run.repo);
    // The engine keeps its checkpoints under a private ref namespace.
    after.refs = after.refs.filter((ref) => !ref.startsWith("refs/t3/"));
    assert.deepEqual(after, his);
  });

  test("Codex gets the worktree as its only writable folder and no network", () => {
    const turns = codexFrames(run).filter(({ direction, frame }) => direction === "in" && frame.method === "turn/start");
    assert.ok(turns.length > 0);
    for (const { frame } of turns) {
      assert.deepEqual(frame.params.sandboxPolicy, { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeSlashTmp: true, excludeTmpdirEnvVar: true });
    }
    const starts = codexFrames(run).filter(({ direction, frame }) => direction === "in" && frame.method === "thread/start");
    for (const { frame } of starts) assert.ok(frame.params.cwd.startsWith(run.worktrees), frame.params.cwd);
  });

  test("three tasks run at once in one project, and Stop ends only the one it names", async () => {
    const tasks = await Promise.all([startTask(), startTask(), startTask({ prompt: INTERRUPT })]);
    const [one, two, three] = tasks;
    await Promise.all([one, two].map(({ turnId }) => helper.event("turn.approval", (event) => event.turnId === turnId, 60_000)));
    await helper.event("turn.workspace", (event) => event.turnId === three.turnId);
    await sleep(1500);
    assert.deepEqual(await helper.ok("turn.stop", { turnId: three.turnId }, 60_000), { stopped: true });
    const { threads } = await helper.ok("thread.list", {});
    const status = Object.fromEntries(threads.map((thread) => [thread.threadId, thread.status]));
    assert.deepEqual([status[one.threadId], status[two.threadId], status[three.threadId], status[first]], ["waiting", "waiting", "stopped", "completed"]);
    await Promise.all([one, two].map(({ turnId }) => answerProbe(helper, turnId)));
    assert.equal(new Set(threads.map(({ path }) => path)).size, 4);
  });

  test("Stop while the worktree is still being made confirms and leaves nothing", async () => {
    const before = readdirSync(join(run.worktrees, readdirSync(run.worktrees)[0])).length;
    const { turnId, threadId } = await startTask();
    assert.deepEqual(await helper.ok("turn.stop", { turnId }, 60_000), { stopped: true });
    const finished = await helper.event("turn.finished", (event) => event.turnId === turnId);
    assert.equal(finished.params.outcome, "stopped");
    const { threads } = await helper.ok("thread.list", {});
    if (threads.some((thread) => thread.threadId === threadId)) return; // It was already running, which other tests cover.
    assert.equal(readdirSync(join(run.worktrees, readdirSync(run.worktrees)[0])).length, before);
  });

  test("a task runs on the model and effort it was given, and read-only stays read-only", async () => {
    const { turnId, threadId } = await startTask({ mode: "readOnly", model: "replay-small", effort: "high" });
    await helper.event("turn.finished", (event) => event.turnId === turnId, 60_000);
    const turn = codexFrames(run).findLast(({ direction, frame }) => direction === "in" && frame.method === "turn/start").frame;
    assert.deepEqual([turn.params.model, turn.params.effort, turn.params.sandboxPolicy.type], ["replay-small", "high", "readOnly"]);
    const listed = (await helper.ok("thread.list", {})).threads.find((thread) => thread.threadId === threadId);
    assert.deepEqual([listed.model, listed.effort, listed.mode], ["replay-small", "high", "readOnly"]);
  });

  test("after a restart the tasks, their conversations and their worktrees are still there", async () => {
    const place = helper.events("turn.workspace")[0].params;
    assert.deepEqual(await helper.ok("shutdown", {}, 60_000), { stopped: true });
    await helper.exited;
    helper = await start(run);
    const { threads } = await helper.ok("thread.list", {});
    const saved = threads.find(({ threadId }) => threadId === first);
    assert.deepEqual([saved.title, saved.status, saved.path, saved.branch], ["Add the probe", "completed", place.path, place.branch]);

    const whole = await helper.ok("thread.read", { threadId: first });
    assert.equal(whole.more, false);
    assert.deepEqual([whole.items[0].kind, whole.items[0].text], ["user", APPROVAL]);
    assert.deepEqual(whole.items.map(({ kind }) => kind), ["user", "assistant", "step", "assistant"]);
    assert.match(whole.items[0].at, /^\d{4}-\d\d-\d\dT/);
    const last = await helper.ok("thread.read", { threadId: first, limit: 1 });
    assert.deepEqual(last, { items: whole.items.slice(-1), more: true });
    const earlier = await helper.ok("thread.read", { threadId: first, limit: 500, before: last.items[0].id });
    assert.deepEqual(earlier.items, whole.items.slice(0, -1));

    const { turnId, threadId } = await helper.ok("turn.start", { prompt: APPROVAL, mode: "workspaceWrite", threadId: first });
    assert.equal(threadId, first);
    assert.equal((await answerProbe(helper, turnId)).params.outcome, "completed");
    assert.equal((await helper.ok("thread.read", { threadId: first })).items.filter(({ kind }) => kind === "user").length, 2);
  });

  test("a task's folder is never forgotten by accident, and a missing one is named", async () => {
    const kept = await helper.request("thread.forget", { threadId: first });
    assert.deepEqual([kept.error.code, kept.error.reason], ["busy", "workspaceKept"]);
    const { path } = (await helper.ok("thread.list", {})).threads.find(({ threadId }) => threadId === first);
    assert.ok(readFileSync(join(path, PROBE), "utf8"));
    git(run.repo, "worktree", "remove", "--force", path);
    const gone = await helper.request("turn.start", { prompt: "x", mode: "readOnly", threadId: first });
    assert.deepEqual([gone.error.code, gone.error.reason], ["stale", "workspaceMissing"]);
    assert.equal((await helper.ok("thread.list", {})).threads.find(({ threadId }) => threadId === first).workspaceMissing, true);
    const checkpoints = () => git(run.repo, "for-each-ref", "refs/t3").split("\n").filter(Boolean).length;
    const before = checkpoints();
    assert.deepEqual(await helper.ok("thread.forget", { threadId: first }), { forgotten: true });
    assert.ok(checkpoints() < before, "forgetting a task takes its checkpoints out of his repository");
  });
});
