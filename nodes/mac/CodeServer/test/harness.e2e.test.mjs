import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { delimiter, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { codexFrames, makeScratch, removeScratch, sleep, startHelper } from "./harness.mjs";
import { fingerprint, git, installPrograms, plainRepo, plantRepository, write } from "./repos.mjs";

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
const start = async (run, harness = true, env = {}) => {
  const helper = startHelper(run, { env, args: harness ? ["--worktrees", run.worktrees, "--user-home", run.home] : [] });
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
    for (const added of [{ title: "x" }, { commandId: "x" }, { model: "x" }, { effort: "x" }]) {
      assert.equal((await helper.request("turn.start", { cwd: run.workspace, prompt: "x", mode: "readOnly", ...added })).error?.code, "invalid", Object.keys(added)[0]);
    }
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
    assert.deepEqual(fingerprint(run.repo), his);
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

  test("a finished task is committed once, cleaned up, restored, and goes on", async () => {
    write(run.home, { ".gitconfig": "[user]\n\tname = Test Person\n\temail = person@example.invalid\n" });
    await helper.ok("project.open", { path: run.repo });
    const { turnId, threadId } = await startTask();
    await helper.event("turn.approval", (event) => event.turnId === turnId, 60_000);
    assert.equal((await helper.ok("workspace.remove", { threadId, discard: true })).kept.reason, "running");
    await answerProbe(helper, turnId);
    const size = await helper.event("changes.updated", (event) => event.threadId === threadId);
    assert.equal(size.params.files, 1);
    assert.match((await helper.ok("changes.diff", { threadId, path: PROBE })).diff, /codex app-server approval fixture/);
    const press = { threadId, message: "Add the probe", commandId: "commit-1" };
    const [committed, again] = await Promise.all([helper.ok("changes.commit", press), helper.ok("changes.commit", press)]);
    assert.deepEqual(again, committed);
    const { path, branch } = (await helper.ok("thread.list", {})).threads.find((thread) => thread.threadId === threadId);
    assert.equal(git(run.repo, "log", "-1", "--format=%H %an %s", branch), `${committed.commit} Test Person Add the probe`);

    assert.equal((await helper.ok("workspace.remove", { threadId })).kept.reason, "unmerged");
    assert.deepEqual(await helper.ok("workspace.remove", { threadId, discard: true }), { removed: true, branchDeleted: false });
    assert.equal(existsSync(path), false);
    assert.deepEqual(await helper.ok("workspace.restore", { threadId }), { path, branch });
    const next = await helper.ok("turn.start", { prompt: APPROVAL, mode: "workspaceWrite", threadId });
    assert.equal((await answerProbe(helper, next.turnId)).params.outcome, "completed");
    assert.equal((await helper.request("changes.push", { threadId })).error.reason, "noRemote");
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
    assert.deepEqual(await helper.ok("thread.forget", { threadId: first }), { forgotten: true });
    assert.equal(git(run.repo, "for-each-ref", "refs/t3"), "", "the engine left nothing in his repository");
  });
});

describe("what a repository's settings and a long conversation can do", { timeout: 300_000 }, () => {
  test("the engine starts no program that a repository in a task names", async () => {
    const run = scratch();
    write(run.repo, { ".gitattributes": "* filter=plain\n" });
    git(run.repo, "add", ".");
    git(run.repo, "commit", "-qm", "attributes");
    installPrograms(run.root, run.repo);
    const helper = await start(run);
    const { projectId } = await helper.ok("project.open", { path: run.repo });
    const { turnId, threadId } = await helper.ok("turn.start", { prompt: APPROVAL, mode: "workspaceWrite", workspace: { projectId } }, 60_000);
    await helper.event("turn.approval", (event) => event.turnId === turnId, 60_000);
    const { path } = (await helper.ok("thread.list", {})).threads[0];
    const ran = join(run.root, "hook-ran");
    const plant = (folder) => {
      assert.equal(existsSync(ran), false);
      plantRepository(run.root, path, folder);
      rmSync(ran, { force: true });
    };
    plant("during");
    assert.equal((await answerProbe(helper, turnId)).params.outcome, "completed");
    write(path, { "src/a.txt": "changed\n" });
    plant("after");
    const next = await helper.ok("turn.start", { prompt: APPROVAL, mode: "workspaceWrite", threadId });
    await answerProbe(helper, next.turnId);
    await sleep(500);
    assert.equal(existsSync(ran), false);
    git(path, "-c", "filter.plain.clean=cat", "status", "--porcelain");
    assert.equal(existsSync(ran), true, "a plain Git runs the agent's");
  });

  test("the engine finds a Git that stays out of task folders, and the agent finds the person's", async () => {
    const run = scratch();
    const helper = await start(run, true, { FAKE_CODEX_SCENARIOS: "simple" });
    const { projectId } = await helper.ok("project.open", { path: run.repo });
    const { turnId } = await helper.ok("turn.start", { prompt: "x", mode: "readOnly", workspace: { projectId } }, 60_000);
    await helper.event("turn.finished", (event) => event.turnId === turnId, 60_000);
    const { path } = (await helper.ok("thread.list", {})).threads[0];
    const engine = join(run.base, "harness", "bin", "git");
    const answer = (cwd, args, env = {}) => spawnSync(engine, args, { cwd, encoding: "utf8", env: { ...process.env, ...env } });
    mkdirSync(join(path, "inner"));
    symlinkSync(path, join(run.root, "link"));
    for (const [cwd, args, env] of [
      [path, ["status"]],
      [join(path, "inner"), ["status"]],
      [run.root, ["-C", path, "status"]],
      [run.root, ["-c", "a.b=c", "-C", run.worktrees, "-C", path.slice(run.worktrees.length + 1), "status"]],
      [run.root, ["-C", join(run.root, "link"), "status"]],
      [run.root, ["-C", join(path, "not there yet"), "status"]],
      [run.root, [`--git-dir=${join(path, ".git")}`, "status"]],
      [run.root, ["status"], { GIT_DIR: join(path, ".git") }],
    ]) {
      const { status, stderr } = answer(cwd, args, env);
      assert.equal(status, 128, args.join(" "));
      assert.match(stderr, /^fatal: not a git repository/);
    }
    assert.equal(answer(run.repo, ["rev-parse", "HEAD"]).stdout.trim(), git(run.repo, "rev-parse", "HEAD"));
    assert.equal(answer(run.root, ["-C", run.repo, "log", "-1", "--format=%s", "-C"]).status, 0, "only arguments before the command choose a folder");
    const [begun] = codexFrames(run).filter(({ direction, frame }) => direction === "in" && frame.method === "thread/start");
    const agents = begun.frame.params.config["shell_environment_policy.set.PATH"].split(delimiter);
    assert.ok(agents.length > 0 && !agents.includes(join(run.base, "harness", "bin")));
  });

  test("the start of a long conversation can still be read", async () => {
    const run = scratch();
    const helper = await start(run, true, { FAKE_CODEX_SCENARIOS: "simple" });
    const { projectId } = await helper.ok("project.open", { path: run.repo });
    const prompts = Array.from({ length: 14 }, (_, index) => `Question ${index}`);
    let threadId;
    for (const prompt of prompts) {
      const { turnId, ...started } = await helper.ok("turn.start", { prompt, mode: "readOnly", ...(threadId ? { threadId } : { workspace: { projectId } }) }, 60_000);
      threadId ??= started.threadId;
      await helper.event("turn.finished", (event) => event.turnId === turnId, 60_000);
    }
    const asked = [];
    let before;
    for (let more = true; more; ) {
      const page = await helper.ok("thread.read", { threadId, limit: 7, ...(before ? { before } : {}) });
      asked.unshift(...page.items.filter(({ kind }) => kind === "user").map(({ text }) => text));
      ({ more } = page);
      before = page.items[0].id;
    }
    assert.deepEqual(asked, prompts);
  });
});
