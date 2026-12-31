// The Brain's real core gives the built helper its runs, through a stand-in for Swift that only passes frames on.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe } from "node:test";
import { isolated } from "./isolated.mjs";
import { coreBrain, hasCore } from "../../../../runner/test/core-brain.ts";
import { bundle } from "../build.mjs";
import { agentTools, codexFrames, codexPids, makeScratch, removeScratch, serverAllowing, sleep, startHelper } from "./harness.mjs";
import { gitHub } from "./hub.mjs";
import { git, gitServer, plainRepo } from "./repos.mjs";

const SCENARIOS = "simple,turn_interrupt,tool_call_read_only_on_request,message_steering,plan_questions,command_output_streaming,web_search,tool_call_restricted_granular";
const SIMPLE = "[replay:simple] Say it.";
const LONG = "[replay:turn_interrupt] Run sleep 30, then answer.";
const APPROVAL = "[replay:tool_call_read_only_on_request] Create .codex-probe-write-action.txt.";
const PROBE = ".codex-probe-write-action.txt";
const PART = 480 * 1024;
const picture = () => Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), randomBytes(4_000)]);
const pathsIn = (words) => [...words.matchAll(/^- (".+") \(/gm)].map(([, path]) => JSON.parse(path));
const skip = !hasCore && "the Brain's core isn't here: install brain's and runner's packages";

let brainCore;
let folder;
before(async () => {
  if (skip) return;
  folder = mkdtempSync(join(tmpdir(), "remy-core-"));
  brainCore = join(folder, "core.mjs");
  await bundle("../../../brain/src/core/core.ts", brainCore);
});
after(() => folder && rmSync(folder, { recursive: true, force: true }));
// After each test, because every helper has a T3 of its own, and all of them together fill a computer's memory.
const { test, fixture } = isolated(() => [], async (cleanup) => {
  for (const run of cleanup.reverse()) await run();
});

/** Passes the frames between a helper and the Brain, and saves, answers and repeats nothing. `lose` picks frames that get lost. */
const link = (helper, url, folders, { publish, merge, access, app } = {}) => {
  const swift = { lose: () => false, up: [], down: [], open: true };
  let socket;
  let read = 0;
  const connect = () => {
    if (!swift.open) return;
    const mine = new WebSocket(url);
    socket = mine;
    mine.onopen = () => helper.send({ id: helper.nextId++, method: "runner.connect", params: { name: "Studio Mac", folders, ...(publish && { publish }), ...(merge && { merge }), ...(app && { app }) } });
    mine.onmessage = ({ data }) => {
      const frame = JSON.parse(data);
      if (swift.lose(frame)) return;
      swift.down.push(frame);
      helper.send({ id: helper.nextId++, method: "runner.receive", params: { text: data } });
    };
    mine.onclose = () => {
      if (socket !== mine) return;
      helper.send({ id: helper.nextId++, method: "runner.disconnect", params: {} });
      setTimeout(connect, 100);
    };
  };
  const pass = () => {
    for (; read < helper.lines.length; read++) {
      const { event, params } = helper.lines[read];
      if (event === "github.needed" && access) helper.send({ id: helper.nextId++, method: "github.token", params: { host: params.host, repository: params.repository, ...access() } });
      if (event !== "runner.send" || socket?.readyState !== WebSocket.OPEN) continue;
      const frame = JSON.parse(params.text);
      if (swift.lose(frame)) continue;
      swift.up.push(frame);
      socket.send(params.text);
    }
  };
  helper.waiters.add(pass);
  swift.replay = (frame) => socket.send(JSON.stringify(frame));
  swift.close = () => {
    swift.open = false;
    helper.waiters.delete(pass);
    socket?.close();
  };
  connect();
  return swift;
};

/** A Mac with one open project, on the Brain's list. A `local` one has no GitHub repository, and `hub` is a stand-in for GitHub that has it. */
const setUp = async ({ subscription = false, env = {}, args = [], hub = false, local = hub, tools, publish = hub, merge = false } = {}) => {
  const run = makeScratch();
  const server = tools && serverAllowing(run, tools);
  const core = await coreBrain(brainCore, "mac", subscription);
  run.worktrees = join(run.root, "worktrees");
  run.repo = plainRepo(run.root, "app");
  if (hub) {
    run.bare = join(run.root, "bare.git");
    git(run.root, "clone", "-q", "--bare", run.repo, run.bare);
    git(run.bare, "config", "http.receivepack", "true");
    run.server = await gitServer(run.root, run.bare, "stand-in-token");
    run.hub = Object.assign(gitHub(run.bare), { site: "https://github.com/someone/thing/pull" });
    run.server.api = run.hub.api;
    git(run.repo, "remote", "add", "origin", `http://${run.server.host}/someone/thing.git`);
    git(run.repo, "update-ref", "refs/remotes/origin/main", "main");
    writeFileSync(join(run.home, ".gitconfig"), "[user]\n\tname = Test Person\n\temail = person@example.invalid\n");
  }
  if (!local) git(run.repo, "remote", "add", "origin", "https://github.com/owner/app.git");
  const mac = { ...run, core, publish, merge, app: "opening-1", access: () => ({ token: "stand-in-token" }) };
  mac.start = async (more = {}, limits = args) => {
    const helper = startHelper(run, { ...(server && { server }), env: { FAKE_CODEX_SCENARIOS: SCENARIOS, ...env, ...more }, args: ["--worktrees", run.worktrees, "--user-home", run.home, ...limits] });
    await helper.ok("hello", { protocol: 1 }, 60_000);
    const { projectId } = await helper.ok("project.open", { path: run.repo });
    mac.opened = projectId;
    mac.helper = helper;
    await mac.unlinked?.(helper);
    mac.swift = link(helper, core.url, [projectId], { publish: mac.publish, merge: mac.merge, access: () => mac.access(), app: mac.app });
    return helper;
  };
  mac.kill = async () => {
    mac.swift.close();
    mac.helper.child.kill("SIGKILL");
    await mac.helper.exited;
  };
  /** He quits Remy, or with `cut` the Mac loses its power. What starts next is another opening of it. */
  mac.quit = async (cut = false) => {
    if (cut) mac.helper.child.kill("SIGKILL");
    else mac.helper.child.stdin.end();
    await mac.helper.exited;
    mac.swift.close();
    mac.app = "opening-2";
  };
  fixture().push(async () => {
    await mac.kill();
    await core.down();
    run.server?.close();
    removeScratch(run);
  });
  await mac.start();
  await core.online();
  /** What the Brain knows of his folders. */
  mac.listed = () => core.get("runner", "dev_test").folders;
  mac.project = core.change({ op: "project.create", project: { name: "App", repos: local ? [] : [{ repo: "owner/app" }], folders: [{ runner: "dev_test", folder: mac.listed()[0].folder, name: "app" }] } }).made;
  mac.thread = (text, more = {}) => core.change({ op: "thread.create", project: mac.project, runner: "dev_test", title: "Fix the sum", text, ...more }).made;
  mac.send = (thread, text) => core.change({ op: "thread.send", thread, text });
  mac.first = (thread) => core.runs(thread)[0].id;
  mac.running = (thread) => core.wait("it runs", () => core.runs(thread).at(-1).state === "running" && core.get("thread", thread).workspace);
  mac.working = async (thread, count = 1) => {
    await mac.running(thread);
    await core.wait("Codex works on it", () => mac.given().length >= count);
  };
  mac.request = () => core.wait("a request", () => core.requests()[0]);
  /** What Codex was given to do, each turn's and each steer's, without what the processes in `before` got. */
  mac.given = (method = /^turn\/(start|steer)$/, before = []) => codexFrames(run).filter(({ pid, direction, frame }) => direction === "in" && method.test(frame.method) && !before.includes(pid)).map(({ frame }) => frame.params.input.map(({ text }) => text ?? "").join(" "));
  mac.begun = () => mac.given(/^turn\/start$/);
  mac.times = (text) => mac.given().filter((given) => given.includes(text)).length;
  mac.said = (thread) => core.log(thread).filter(({ type, from }) => type === "message" && from === "agent").map(({ text }) => text);
  mac.steps = (thread) => core.log(thread).filter(({ type }) => type === "step").map(({ title, state }) => (state === "failed" ? `${title}: failed` : title));
  /** The newest first. */
  mac.changes = (thread) => core.results(thread).filter(({ kind }) => kind === "diff").sort((a, b) => b.created_at - a.created_at);
  /** His own test command for the project. */
  mac.tests = (test) => mac.helper.ok("project.setup.set", { projectId: mac.opened, test });
  /** A thread that makes one new file. */
  mac.makes = async () => {
    const thread = mac.thread(APPROVAL);
    const request = await core.wait("its request", () => core.requests().find(({ run }) => run === mac.first(thread)));
    core.change({ op: "request.answer", request: request.id, yes: true });
    return thread;
  };
  /** The question whether to publish what a run did, another one than `before`. */
  /** Uploads a file of his, for a message to name. */
  mac.put = (name, bytes) => {
    const file = `fil_${randomUUID()}`;
    for (let at = 0; at < bytes.length; ) at = core.change({ op: "file.put", file, name, type: "application/octet-stream", size: bytes.length, at, data: bytes.subarray(at, at + PART).toString("base64") }).next;
    return file;
  };
  /** The pictures Codex was given to show the model, with each message. */
  mac.pictures = () => codexFrames(run).filter(({ direction, frame }) => direction === "in" && /^turn\/(start|steer)$/.test(frame.method)).map(({ frame }) => frame.params.input.flatMap(({ type, url }) => (type === "image" ? [Buffer.from(url.split(",")[1], "base64")] : [])));
  /** Every copy of his files on this Mac: Remy's, and those T3 shows a model. */
  mac.copies = () => [join(run.base, "harness", "files"), join(run.base, "userdata", "attachments")].map((folder) => (existsSync(folder) ? readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map(({ name }) => name).sort() : []));
  mac.asks = (thread, before) => core.wait("the question", () => core.requests().find(({ id, yes, run }) => yes && id !== before?.id && core.runs(thread).some((one) => one.id === run)));
  mac.pulls = (thread) => core.results(thread).filter(({ kind }) => kind === "pull_request");
  /** The branches GitHub has, and how often a pull request was opened. */
  mac.out = () => ({ branches: git(run.bare, "branch", "--format=%(refname:short)").split("\n").filter((name) => name !== "main"), opened: run.hub.calls.filter(([method]) => method === "POST").length });
  mac.trees = () => (existsSync(run.worktrees) ? readdirSync(run.worktrees).flatMap((name) => readdirSync(join(run.worktrees, name))) : []);
  mac.tasks = async () => (await mac.helper.ok("thread.list", {})).threads;
  return mac;
};
/** Loses the first frame that `which` picks. */
const loseOne = ({ swift }, which) => {
  let lost;
  swift.lose = (frame) => {
    if (lost || !which(frame)) return false;
    lost = frame;
    return true;
  };
  return () => lost;
};
/** For what only comes once the helper asks for it, which can take longer than `core.wait` does. */
const later = async (what, find) => {
  for (const until = Date.now() + 60_000; Date.now() < until; await sleep(100)) {
    const found = find();
    if (found) return found;
  }
  throw new Error(`timed out waiting for ${what}`);
};
/** Two repositories without a GitHub remote and with a first commit in common, so only where they are tells them apart. */
const twin = (mac) => {
  const other = join(mac.root, "other");
  git(mac.root, "clone", "-q", mac.repo, other);
  git(other, "remote", "remove", "origin");
  return other;
};
/** Runs `then` once, right before the helper's first Git command that has `when` in it. */
const beforeGit = (mac, when, then) => {
  const done = join(mac.root, "git-caught");
  const real = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const script = `#!/bin/sh\ncase " $* " in *"${when}"*) if mkdir '${done}' 2>/dev/null; then ${then}; cd "$PWD"; fi;; esac\nexec ${real} "$@"\n`;
  writeFileSync(join(mac.home, ".local", "bin", "git"), script, { mode: 0o755 });
  return () => existsSync(done);
};
const swap = (mac, other) => `mv '${mac.repo}' '${mac.repo}-moved'; mv '${other}' '${mac.repo}'`;
/** Nothing of the Brain's work is in the repository that is in the folder now, and Codex got none. */
const untouched = (mac) => {
  assert.equal(git(mac.repo, "branch", "--list", "remy/*").trim(), "");
  assert.equal(git(mac.repo, "worktree", "list").split("\n").length, 1);
  assert.equal(mac.given().length, 0);
};
const steady = async (read, ms = 1_500) => {
  const before = JSON.stringify(read());
  await sleep(ms);
  assert.equal(JSON.stringify(read()), before);
};

const retryWaiting = async (mac, thread, expected, reply) => {
  const { core } = mac;
  await core.wait("managed Mac back", () => core.get("runner", "dev_test").codex === "managed");
  const waiting = async () => (await mac.tasks()).find((task) => task.core === thread).queue;
  const queue = await waiting();
  assert.equal(queue.length, 1);
  assert.match(queue[0].text, expected);
  const before = mac.given();
  mac.send(thread, reply);
  const blocked = await core.ended(core.runs(thread)[1].id);
  assert.equal(blocked.state, "failed");
  assert.match(blocked.reason, /waiting/i);
  assert.deepEqual(await waiting(), queue);
  assert.deepEqual(mac.given(), before);
  const review = createHash("sha256").update(JSON.stringify(queue.map(({ turnId }) => turnId))).digest("hex");
  const { made } = core.change({ op: "thread.retry", thread, review });
  const { state, reason } = await core.ended(made);
  assert.deepEqual({ state, reason }, { state: "done", reason: undefined });
  assert.equal(mac.given().length, before.length + 1);
  assert.equal(mac.times(reply), 0);
  assert.equal(await waiting(), undefined);
};

const managedMac = async () => {
  const mac = await setUp({ subscription: true, env: { FAKE_CODEX_CATALOG: "managed" } });
  await mac.core.wait("managed Mac", () => mac.core.get("runner", "dev_test").codex === "managed");
  return mac;
};

const firstOrder = (mac, thread) => mac.swift.down.find(({ type, command }) => type === "runner.command" && command.op === "start" && command.run === mac.first(thread))?.command;

const firstTurn = (mac, task) => {
  const frames = codexFrames(mac).filter(({ direction }) => direction === "in").map(({ frame }) => frame);
  const starts = frames.filter(({ method }) => method === "thread/start");
  const turns = frames.filter(({ method }) => method === "turn/start");
  assert.equal(starts.length, 1);
  assert.equal(turns.length, 1);
  assert.equal(realpathSync(starts[0].params.cwd), realpathSync(task.path));
  assert.equal(realpathSync(turns[0].params.cwd), realpathSync(task.path));
  return turns[0].params;
};

describe("runs of the Brain's core", { skip, timeout: 900_000, concurrency: 2 }, () => {
  for (const scenario of ["combine", "overlap", "correction"]) test("manual plan on a managed Mac: " + scenario, async (t) => {
    const mac = await managedMac();
    const { core, helper, repo } = mac;
    symlinkSync(process.execPath, join(mac.home, ".local", "bin", "node"));
    const command = "node verify.cjs";
    await mac.tests(command);
    const assertion = [
      'const read = name => require("node:fs").readFileSync("src/" + name + ".txt", "utf8");',
      'const pair = read("a") + read("b");',
      'console.log(pair);',
      'require("node:assert/strict").equal(pair, "11", "requires both fixes");',
    ].join("\n");
    const write = (path, key, value) => writeFileSync(join(path, "src", key + ".txt"), value);
    const head = (path) => git(path, "rev-parse", "HEAD");
    write(repo, "a", "0");
    write(repo, "b", "0");
    writeFileSync(join(repo, "verify.cjs"), assertion);
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "Require both fixes");
    const base = head(repo);
    const check = async ({ path, threadId }, expected) => {
      const revision = head(path);
      assert.equal(readFileSync(join(path, "verify.cjs"), "utf8"), assertion);
      const { helper: current } = mac;
      const { runId } = await current.ok("checks.run", { threadId, scope: "all" });
      const { params } = await current.event("checks.finished", (one) => one.runId === runId, 60_000);
      const output = current.events("checks.output").filter((one) => one.params.runId === runId).map((one) => one.params.text).join("");
      assert.equal(params.command, command);
      assert.equal(head(path), revision);
      const [sandbox, stdout] = output.split("\n");
      assert.match(sandbox, /^sandbox \[/);
      assert.equal(stdout, expected, output);
      if (expected !== "11") assert.match(output, /AssertionError.*requires both fixes/);
      assert.deepEqual([params.outcome, params.exitCode], expected === "11" ? ["passed", 0] : ["failed", 1]);
      return { revision, stdout, exit: params.exitCode };
    };
    const pieces = ["Build left", "Build right", "Check both"].map((title, i) => ({
      id: "h0000000" + i, title, agent: "remy", runner: "dev_test", text: LONG + " " + (i === 2 ? command : title), after: [],
    }));
    const id = core.change({ op: "plan.manual", project: mac.project, goal: "Test both edits", pieces: pieces.slice(0, 1) }).made;
    const plan = () => core.get("plan", id);
    pieces[2].after = pieces.slice(0, 2).map(({ id }) => id);
    core.change({ op: "plan.update", plan: id, expect: plan().revision, pieces });
    assert.deepEqual([core.all("run").length, mac.given().length, plan().thread], [0, 0, undefined]);
    core.change({ op: "plan.start", plan: id, expect: plan().revision });
    const [a, b] = plan().pieces;
    const tester = () => plan().pieces[2];
    const working = async ({ thread }) => {
      await mac.running(thread);
      const task = (await mac.tasks()).find((one) => one.core === thread);
      await core.wait("turn in its own worktree", () => codexFrames(mac).some(({ direction, frame }) =>
        direction === "in" && frame.method === "turn/start" && frame.params.cwd === task.path));
      return task;
    };
    const finish = async ({ thread }) => {
      const run = core.runs(thread).at(-1).id;
      mac.send(thread, "[read] [last] Finish this part.");
      assert.equal((await core.ended(run)).state, "done");
    };
    const left = await working(a), right = await working(b);
    assert.equal(tester().state, "waiting");
    assert.deepEqual([head(left.path), head(right.path)], [base, base]);
    const evidence = { base: await check(left, "00") };
    write(left.path, "a", "1");
    git(left.path, "commit", "-qam", "Fix left");
    evidence.A = await check(left, "10");
    await finish(a);
    assert.equal(tester().state, "waiting");
    if (scenario === "correction") {
      mac.send(a.thread, LONG + " Correct the earlier work.");
      await mac.running(a.thread);
      await core.wait("the correction reached the builder", () => mac.begun().length === 3);
      write(left.path, "a", "2");
      git(left.path, "commit", "-qam", "Correct left");
      await finish(a);
      assert.notEqual(head(left.path), evidence.A.revision);
      assert.equal(plan().pieces[0].finished, mac.first(a.thread));
      assert.equal(tester().state, "waiting");
    }
    const overlap = scenario === "overlap";
    write(right.path, overlap ? "a" : "b", overlap ? "2" : "1");
    git(right.path, "commit", "-qam", "Fix right");
    evidence.B = await check(right, overlap ? "20" : "01");
    const moved = [];
    mac.swift.lose = ({ command }) => {
      if (command?.op === "start" && command.title === pieces[2].title && !moved.length) {
        for (const { path } of [left, right]) {
          write(path, "a", "later");
          git(path, "commit", "-qam", "Later work");
          moved.push(head(path));
        }
      }
      return false;
    };
    await finish(b);
    if (scenario !== "combine") {
      await core.wait("the tester blocked", () => tester().state === "blocked");
      assert.match(tester().reason, overlap ? /same file/ : /earlier tasks changed/);
      assert.equal(mac.begun().length, overlap ? 2 : 3);
      assert.equal((await mac.tasks()).length, 2);
      assert.equal(helper.events("checks.finished").length, 3);
      t.diagnostic(JSON.stringify({ scenario, reason: tester().reason, command, evidence }));
      return;
    }
    const c = await working(tester());
    const sources = [evidence.A.revision, evidence.B.revision];
    assert.equal(moved.length, 2);
    assert.deepEqual([head(left.path), head(right.path)], moved);
    assert.ok(moved.every((revision) => !sources.includes(revision)));
    const order = firstOrder(mac, tester().thread);
    assert.deepEqual(order.pair, sources.map((head, i) => ({ head, run: plan().pieces[i].finished })));
    assert.equal(new Set([repo, left.path, right.path, c.path]).size, 4);
    const parents = git(c.path, "show", "-s", "--format=%P").split(" ");
    assert.deepEqual(parents, sources);
    assert.ok(mac.begun()[2].includes("The combined starting commit is " + head(c.path)));
    evidence.C = await check(c, "11");
    const restart = async () => { await mac.kill(); await mac.start(); await core.online(); };
    const run = mac.first(tester().thread), saved = () => core.get("run", run);
    const unavailable = "Checkout evidence unavailable. Tests not verified.";
    const verification = () => core.review(run) ?? saved().verification ?? (saved().test_pass && unavailable);
    const configuredFailure = command + " && exit 7";
    await mac.tests(configuredFailure);
    const refused = await helper.ok("checks.run", { threadId: c.threadId, scope: "all" });
    const { params: failed } = await helper.event("checks.finished", (one) => one.runId === refused.runId, 60_000);
    const output = helper.events("checks.output").filter((one) => one.params.runId === refused.runId).map((one) => one.params.text).join("");
    assert.match(output, /^11$/m, "the failure command actually ran on both changes");
    assert.deepEqual([failed.command, failed.outcome, failed.exitCode], [configuredFailure, "failed", 7]);
    await finish(tester());
    assert.equal(plan().state, "done");
    assert.deepEqual([head(repo), head(left.path), head(right.path), head(c.path)], [base, ...moved, evidence.C.revision]);
    const failure = `Tests failed (exit 7) on ${evidence.C.revision}.`;
    assert.equal(verification(), failure, "normal completion did not turn exit 7 into a pass");
    assert.deepEqual(mac.changes(tester().thread), [], "checking without edits is not a diff");
    await restart();
    assert.equal(verification(), failure);
    assert.equal(core.get("run", run).state, "done");
    assert.equal(mac.begun().length, 3);

    await mac.tests(command);
    await check(c, "11");
    const passed = `Configured test passed (exit 0) on ${evidence.C.revision}.`;
    await core.wait("only a successful check replaces the failure", () => verification() === passed);
    const runningHelper = mac.helper;
    const refresh = () => core.read(run, "review");
    const status = () => runningHelper.ok("changes.status", { threadId: c.threadId });
    const stale = "Checkout changed after testing. Tests not verified.";
    assert.deepEqual(mac.changes(tester().thread), [], "a clean pass does not make a diff");
    assert.equal((await refresh()).text, "");
    assert.equal(verification(), passed, "opening an unchanged review preserves the exact result");
    const journal = () => readFileSync(join(mac.base, "harness", "runs", run, "events.jsonl"), "utf8").trim().split("\n").length;
    const beforeReads = journal();
    const readReplies = () => mac.swift.up.filter(({ type }) => type === "runner.part").length;
    let before = readReplies();
    await status();
    await core.wait("same-Mac reopen delivered its observation", () => readReplies() > before);
    before = readReplies();
    await core.down();
    await core.listen();
    await core.online();
    await core.wait("the running helper refreshed on reconnect", () => readReplies() > before);
    assert.equal((await refresh()).text, "");
    assert.equal(journal(), beforeReads, "unchanged local and remote reads and reconnect add no retained events");

    const durablePass = saved();
    assert.equal(durablePass.test_pass, evidence.C.revision);
    assert.equal(durablePass.verification, undefined);
    const oldReply = mac.swift.up.findLast(({ type }) => type === "runner.part");
    const oldReport = mac.swift.up.findLast(({ type, reports }) => type === "runner.report" && reports.some((one) => one.type === "verification" && one.text === passed));
    assert.ok(oldReply && oldReport, "a valid reply and its saved outcome can be replayed independently");
    const readiness = [];
    mac.swift.lose = (frame) => frame.type === "runner.ready" && (readiness.push(frame), true);
    core.reopenHome();
    assert.equal(core.review(run), undefined, "a fresh Brain cannot load an observation from storage");
    const beforeReset = core.reviewUpdates.length;
    await core.down();
    await core.offline();
    assert.ok(core.reviewUpdates.slice(beforeReset).some((frame) => frame.runner === durablePass.runner && frame.review === undefined),
      "already-open windows discard this Mac’s proof even if the Brain no longer had it");
    git(c.path, "commit", "--allow-empty", "-qm", "Move HEAD without changing any files");
    assert.notEqual(head(c.path), evidence.C.revision);
    for (let connection = 1; connection <= 2; connection++) {
      await core.listen();
      await core.online();
      await core.wait("the Brain said hello but the recount has not started", () => readiness.length === connection);
      const beforeReplay = core.heard.length;
      mac.swift.replay(oldReply);
      mac.swift.replay(oldReport);
      await core.wait("the new connection delivered both old frames", () => {
        const heard = core.heard.slice(beforeReplay);
        return heard.some(({ fetch }) => fetch === oldReply.fetch) && heard.some(({ run, seq }) => run === oldReport.run && seq === oldReport.seq);
      });
      assert.equal(verification(), unavailable, "online and old replay cannot make an offline edit look tested");
      assert.equal(core.review(run), undefined);
      if (connection === 1) { await core.down(); await core.offline(); }
    }
    mac.swift.lose = () => false;
    await runningHelper.ok("runner.receive", { text: JSON.stringify(readiness.at(-1)) });
    await core.wait("the new connection reads the newly moved HEAD", () => verification() === stale);
    assert.equal((await refresh()).text, "");
    assert.equal(verification(), stale, "remote Changes reads the current HEAD even without a diff result");
    assert.deepEqual(mac.changes(tester().thread), []);
    git(c.path, "reset", "--keep", evidence.C.revision);
    await status();
    await core.wait("the unchanged pin still has its exact receipt", () => verification() === passed);
    assert.deepEqual(saved(), durablePass, "checkout applicability is not a stored Brain row change");
    assert.equal(journal(), beforeReads, "changed applicability and restoration add no retained journal events");

    const cleanRead = [];
    mac.swift.lose = (frame) => frame.type === "runner.part" && (cleanRead.push(frame), true);
    const delayedRead = refresh();
    await core.wait("the remote clean observation is held", () => cleanRead.length === 1);
    git(c.path, "commit", "--allow-empty", "-qm", "Move HEAD while the old read is held");
    const hintCount = () => mac.swift.up.filter(({ type }) => type === "runner.review").length;
    const oldHints = hintCount();
    await status();
    await core.wait("the same Mac asked to refresh the newer checkout", () => hintCount() > oldHints);
    mac.swift.lose = () => false;
    mac.swift.replay(cleanRead[0]);
    assert.match((await delayedRead).error, /could not be verified/);
    await core.wait("the newer read proved the old result no longer applies", () => verification() === stale);
    git(c.path, "reset", "--keep", evidence.C.revision);
    assert.equal((await refresh()).text, "");
    assert.equal(verification(), passed);
    assert.deepEqual(saved(), durablePass);
    assert.equal(journal(), beforeReads, "a delayed observation and its replacement retain nothing");

    write(c.path, "a", "0");
    await status();
    await core.wait("same-Mac Changes refreshes the review without restarting the helper", () => verification() === stale);
    const rejected = await check(c, "01");
    assert.equal(rejected.revision, evidence.C.revision, "a matching HEAD does not make a dirty review copy equivalent");
    await core.wait("the failed command replaces the pass", () => verification() === "Tests failed (exit 1); tested revision unavailable.");
    assert.equal(tester().state, "done", "the already-finished turn did not fail retroactively");
    write(c.path, "a", "1");
    await check(c, "11");
    await core.wait("a fresh test restores evidence", () => verification() === passed);

    const held = [];
    mac.swift.lose = (frame) => {
      if (frame.type !== "runner.part" && !(frame.type === "runner.report" && frame.reports.some((r) => r.type === "verification"))) return false;
      held.push(frame);
      return true;
    };
    const oldClean = refresh();
    await core.wait("the clean review response is held", () => held.some(({ type }) => type === "runner.part"));
    write(c.path, "a", "0");
    const lostNewer = loseOne(mac, ({ type, key }) => type === "runner.fetch" && key === "review");
    const newer = refresh();
    await core.wait("the newer review request was lost after the edit", lostNewer);
    for (const frame of held) mac.swift.replay(frame);
    assert.match((await oldClean).error, /newer checkout review/);
    assert.match((await newer).error, /didn't answer/);
    assert.equal(verification(), unavailable, "an older clean observation cannot satisfy a newer unread review");
    write(c.path, "a", "1");
    assert.equal((await refresh()).text, "");
    assert.equal(verification(), passed);

    const gate = join(mac.root, "finish-check");
    await mac.tests(command + ` && { while [ ! -f "${gate}" ]; do sleep 0.1; done; exit 7; }`);
    const olderParts = [];
    mac.swift.lose = (frame) => frame.type === "runner.part" && (olderParts.push(frame), true);
    const beforeReplacement = refresh();
    await core.wait("the old pass was observed before a replacement began", () => olderParts.length);
    const pending = await runningHelper.ok("checks.run", { threadId: c.threadId, scope: "all" });
    try {
      await core.wait("a new check removes the old pass before it finishes", () => verification() === "Test result pending. Tests not verified.");
      assert.ok(!runningHelper.events("checks.finished").some(({ params }) => params.runId === pending.runId));
      mac.swift.replay(olderParts[0]);
      assert.match((await beforeReplacement).error, /could not be verified/);
      assert.equal(verification(), "Test result pending. Tests not verified.");
      mac.swift.lose = () => false;
      assert.equal(tester().state, "done");
    } finally {
      writeFileSync(gate, "");
    }
    assert.equal((await runningHelper.event("checks.finished", (one) => one.runId === pending.runId, 60_000)).params.exitCode, 7);
    await core.wait("the new test reports its own exit", () => verification() === failure);
    await mac.tests(command);
    await check(c, "11");
    await core.wait("the clean checkout passes again", () => verification() === passed);

    const metadata = join(c.path, ".git");
    renameSync(metadata, metadata + ".held");
    try {
      assert.ok((await runningHelper.request("changes.status", { threadId: c.threadId })).error);
      await core.wait("an unreadable same-Mac status clears the pass", () => verification() === unavailable);
    } finally {
      renameSync(metadata + ".held", metadata);
    }
    await status();
    await core.wait("a readable status restores the exact receipt", () => verification() === passed);

    const lost = loseOne(mac, ({ type, key }) => type === "runner.fetch" && key === "review");
    const late = refresh();
    await core.wait("the earlier refresh was lost", lost);
    assert.equal((await refresh()).text, "");
    assert.match((await late).error, /didn't answer/);
    assert.equal(verification(), passed, "a late refresh failure cannot overwrite a newer clean observation");

    const disconnecting = loseOne(mac, ({ type, key }) => type === "runner.fetch" && key === "review");
    const refusedRefresh = refresh();
    await core.wait("the refresh was in flight", disconnecting);
    await core.down();
    assert.match((await refusedRefresh).error, /offline/);
    assert.equal(verification(), unavailable);
    await core.listen();
    await core.online();
    await core.wait("the clean observation reaches the Brain after reconnect", () => verification() === passed);
    assert.equal((await refresh()).text, "");
    assert.equal(mac.helper, runningHelper, "status and replacement checks used the same helper process");

    await mac.tests("sleep 300");
    const stopped = await runningHelper.ok("checks.run", { threadId: c.threadId, scope: "all" });
    await core.wait("the stoppable test replaced the pass", () => verification() === "Test result pending. Tests not verified.");
    await runningHelper.ok("checks.stop", { runId: stopped.runId });
    assert.equal((await runningHelper.event("checks.finished", (one) => one.runId === stopped.runId, 60_000)).params.outcome, "stopped");
    await core.wait("Stop never acts as a test pass", () => verification() === "Tests stopped. No verified result.");
    await mac.tests();
    const { runId } = await mac.helper.ok("checks.run", { threadId: c.threadId, scope: "all" });
    assert.equal((await mac.helper.event("checks.finished", (one) => one.runId === runId, 60_000)).params.outcome, "noCommand");
    await core.wait("the newest attempt has no test", () => verification() === "No test command configured.");
    assert.equal(mac.begun().length, 3, "checking and recovering did not run the agent again");
    t.diagnostic(JSON.stringify({ scenario, command, evidence, configuredFailure: { command: failed.command, exit: failed.exitCode }, rejected, moved, parents, tree: git(c.path, "rev-parse", "HEAD^{tree}") }));
  });

  test("a managed Mac must offer the matching folder before CoreWire can start the first turn", async () => {
    const mac = await managedMac();
    const { core } = mac;
    const [offer] = mac.listed();
    assert.equal(offer.repo, "owner/app");
    await mac.helper.ok("runner.connect", { name: "Studio Mac", folders: [] });
    await core.wait("missing folder", () => !mac.listed().length && core.get("runner", "dev_test").codex === "managed");
    assert.throws(() => mac.thread(SIMPLE), /Open this project.*folder/);
    assert.equal(mac.given().length, 0);
    assert.equal(core.all("run").length, 0);
    await mac.helper.ok("runner.connect", { name: "Studio Mac", folders: [mac.opened] });
    await core.wait("folder back", () => mac.listed()[0]?.folder === offer.folder);
    const thread = mac.thread(SIMPLE);
    assert.equal((await core.ended(mac.first(thread))).state, "done");
    const start = mac.swift.down.find(({ command }) => command?.op === "start").command;
    assert.deepEqual([start.folder, start.repo], [offer.folder, offer.repo]);
    assert.equal(core.get("thread", thread).workspace.repo, "owner/app");
    assert.equal(mac.given().length, 1);
  });

  test("a task runs in the folder of its repository, and the next message goes on in the same place", async () => {
    const mac = await managedMac();
    const { core } = mac;
    git(mac.repo, "switch", "-qc", "selected");
    writeFileSync(join(mac.repo, "src/a.txt"), "on the selected branch\n");
    git(mac.repo, "commit", "-qam", "selected");
    const head = git(mac.repo, "rev-parse", "HEAD");
    const thread = mac.thread(SIMPLE, { repo: "owner/app" });
    const { state, reason } = await core.ended(mac.first(thread));
    assert.deepEqual({ state, reason }, { state: "done", reason: undefined });
    assert.deepEqual(mac.said(thread), ["fixture simple ok"]);
    const { folder, project, repo, base, access } = firstOrder(mac, thread);
    assert.deepEqual([folder, project.id, repo, base, access], [mac.listed()[0].folder, mac.project, "owner/app", undefined, "write"]);
    const { workspace } = core.get("thread", thread);
    assert.equal(workspace.runner, "dev_test");
    assert.equal(workspace.repo, "owner/app");
    assert.match(workspace.branch, /^remy\/replay-simple-say-it-[a-z]{4}$/);
    const [task] = await mac.tasks();
    assert.equal(task.branch, workspace.branch);
    const { cwd, sandboxPolicy, approvalPolicy } = firstTurn(mac, task);
    assert.notEqual(realpathSync(cwd), realpathSync(mac.repo));
    assert.equal(git(cwd, "rev-parse", "HEAD"), head);
    assert.equal(readFileSync(join(cwd, "src/a.txt"), "utf8"), "on the selected branch\n");
    assert.equal(sandboxPolicy.type, "workspaceWrite");
    assert.equal(sandboxPolicy.networkAccess, false);
    assert.equal(approvalPolicy, "on-request");

    mac.send(thread, `${SIMPLE} Again.`);
    await core.ended(core.runs(thread)[1].id);
    assert.deepEqual(mac.said(thread), ["fixture simple ok", "fixture simple ok"]);
    assert.equal((await mac.tasks()).length, 1);
    assert.equal(mac.times("Again."), 1);
    assert.equal(mac.given().length, 2);
    assert.equal(core.get("thread", thread).workspace.branch, workspace.branch);
  });

  test("a first read-only run copies requested edits without changing the original checkout", async () => {
    const mac = await managedMac();
    const { core } = mac;
    const head = git(mac.repo, "rev-parse", "HEAD");
    const file = join("src", "a.txt");
    writeFileSync(join(mac.repo, file), "staged\n");
    git(mac.repo, "add", "src/a.txt");
    writeFileSync(join(mac.repo, file), "unstaged\n");
    writeFileSync(join(mac.repo, "local.txt"), "untracked\n");
    const original = () => [
      git(mac.repo, "rev-parse", "HEAD"), git(mac.repo, "status", "--short"), git(mac.repo, "show", ":src/a.txt"),
      readFileSync(join(mac.repo, file), "utf8"), readFileSync(join(mac.repo, "local.txt"), "utf8"),
    ];
    const before = original();
    const thread = mac.thread(SIMPLE, { repo: "owner/app", base: head, include_uncommitted: true, read_only: true });
    assert.equal((await core.ended(mac.first(thread))).state, "done");
    const { base, access, include_uncommitted } = firstOrder(mac, thread);
    assert.deepEqual([base, access, include_uncommitted], [head, "read", true]);
    const [task] = await mac.tasks();
    const { cwd, sandboxPolicy, approvalPolicy } = firstTurn(mac, task);
    assert.notEqual(realpathSync(cwd), realpathSync(mac.repo));
    assert.equal(git(cwd, "rev-parse", "HEAD"), head);
    assert.equal(readFileSync(join(cwd, file), "utf8"), "unstaged\n");
    assert.equal(readFileSync(join(cwd, "local.txt"), "utf8"), "untracked\n");
    assert.deepEqual(sandboxPolicy, { type: "readOnly" });
    assert.equal(approvalPolicy, "never");
    assert.deepEqual(original(), before);
  });

  test("a first run with its Mac folder gone doesn't use the same project on another computer", async () => {
    const mac = await managedMac();
    const { core } = mac;
    const folder = mac.listed()[0].folder;
    const pc = core.standInPC("dev_other", [{ folder: "pc-app", name: "app", repo: "owner/app" }]);
    assert.ok(pc.some(({ type }) => type === "runner.ready"));
    core.change({ op: "project.update", project: mac.project, set: { folders: [
      { runner: "dev_test", folder, name: "app", repo: "owner/app" },
      { runner: "dev_other", folder: "pc-app", name: "app", repo: "owner/app" },
    ] } });
    assert.deepEqual(core.get("project", mac.project).folders.map(({ runner }) => runner), ["dev_test", "dev_other"]);

    renameSync(mac.repo, mac.repo + "-moved");
    const thread = mac.thread(SIMPLE, { repo: "owner/app" });
    const { state, reason, runner } = await core.ended(mac.first(thread));
    assert.deepEqual([state, runner], ["failed", "dev_test"]);
    assert.match(reason, /That folder isn't in Remy on this computer any more/);
    assert.equal(firstOrder(mac, thread)?.folder, folder);
    assert.equal(core.get("thread", thread).workspace, undefined);
    assert.equal(core.runs(thread).length, 1);
    assert.ok(!pc.some(({ type, command, commands }) => (type === "runner.command" && command.op === "start") || (type === "runner.ready" && commands.some(({ op }) => op === "start"))));
    assert.deepEqual(await mac.tasks(), []);
    assert.deepEqual(mac.trees(), []);
    assert.ok(!codexFrames(mac).some(({ direction, frame }) => direction === "in" && ["thread/start", "turn/start"].includes(frame.method)));
  });

  test("a yes, a no and a question's answer reach Codex", async () => {
    const mac = await setUp();
    const { core } = mac;
    const allowed = mac.thread(APPROVAL);
    const request = await mac.request();
    assert.equal(request.kind, "approval");
    assert.match(request.details[0].value, /printf/);
    assert.equal(core.get("run", request.run).state, "needs_you");
    core.change({ op: "request.answer", request: request.id, yes: true });
    assert.equal((await core.ended(request.run)).state, "done");
    const [{ path }] = await mac.tasks();
    assert.ok(existsSync(join(path, PROBE)));
    assert.equal(existsSync(join(mac.repo, PROBE)), false);

    const refused = mac.thread(APPROVAL);
    const second = await mac.request();
    core.change({ op: "request.answer", request: second.id, yes: false });
    await core.ended(mac.first(refused));
    assert.equal((await mac.tasks()).filter(({ path }) => existsSync(join(path, PROBE))).length, 1);

    const asking = mac.thread("[replay:plan_questions] Ask me.");
    const question = await mac.request();
    assert.equal(question.kind, "question");
    const [{ id, options }] = question.questions;
    core.change({ op: "request.answer", request: question.id, answers: { [id]: [options[1]] } });
    assert.equal((await core.ended(mac.first(asking))).state, "done");
    const answers = codexFrames(mac).filter(({ direction, frame }) => direction === "in" && frame.result?.answers).map(({ frame }) => Object.values(frame.result.answers)[0].answers);
    assert.deepEqual(answers, [[options[1]]]);
    assert.equal((await core.ended(mac.first(allowed))).state, "done");
  });

  test("what a step printed or changed is read from this Mac, while it runs and after, and the Brain never has it", async () => {
    const mac = await setUp();
    const { core } = mac;
    const steps = (thread) => core.log(thread).filter(({ type }) => type === "step");
    const prints = mac.thread("[replay:command_output_streaming] [slow] Run it.");
    const run = mac.first(prints);
    const begun = await core.wait("the command began", () => steps(prints).find(({ tool }) => tool === "command"));
    assert.equal(begun.state, "started");
    assert.equal(begun.full, true);
    assert.match(begun.detail, /^for i in 1 2 3 4; do printf/);
    let shown;
    for (const until = Date.now() + 10_000; Date.now() < until; await sleep(100)) {
      shown = await core.read(run, begun.step);
      if (shown.text) break;
    }
    assert.match(shown.text, /^stream line 2\n/);
    assert.doesNotMatch(shown.text, /100%/);
    assert.equal((await core.ended(run)).state, "done");
    const over = steps(prints).filter(({ step }) => step === begun.step).at(-1);
    assert.deepEqual([over.state, over.exit, over.title.startsWith("Ran for i in 1 2 3 4")], ["done", 0, true]);
    assert.ok(over.ms >= 0);
    const all = "stream line 2\nstream line 3\nstream line 4\nprogress 100%\n";
    assert.equal((await core.read(run, begun.step)).text, all);
    assert.deepEqual((await core.read(run)).text.trim().split("\n").map(JSON.parse), [{ step: begun.step, text: all }]);
    assert.doesNotMatch(JSON.stringify([core.log(prints), core.heard.filter(({ type }) => type !== "runner.part")]), /stream line 2\\n/);

    const huge = mac.thread("[replay:command_output_streaming] [huge] Run it.");
    await core.ended(mac.first(huge));
    const { text } = await core.read(mac.first(huge), steps(huge).find(({ tool }) => tool === "command").step);
    assert.ok(text.startsWith("the first line\n") && text.endsWith("the last line\n") && text.includes("… the middle is left out …"));
    assert.ok(text.length < 70_000);

    const edits = mac.thread("[replay:tool_call_restricted_granular] Make it.");
    const { id } = await mac.request();
    core.change({ op: "request.answer", request: id, yes: true });
    await core.ended(mac.first(edits));
    const doing = steps(edits).find(({ tool }) => tool === "edit");
    const done = steps(edits).filter(({ step }) => step === doing.step).at(-1);
    assert.deepEqual([doing.title, doing.detail, doing.state, done.title, done.state], [`Editing ${PROBE}`, PROBE, "started", `Edited ${PROBE}`, "done"]);
    assert.match((await core.read(mac.first(edits), doing.step)).text, /\+codex app-server approval fixture\./);

    const looks = mac.thread("[replay:web_search] Look it up.");
    await core.ended(mac.first(looks));
    const search = steps(looks).find(({ tool }) => tool === "search");
    const searched = steps(looks).filter(({ step }) => step === search.step).at(-1);
    assert.equal(searched.title, "Searched the web: FIFA World Cup 2026 ticket prices official");
    assert.match((await core.read(mac.first(looks), searched.step)).text, /FIFA World Cup 2026/);
    const none = await core.read(mac.first(looks), "e999");
    assert.match(none.error, /didn't keep more/);
    assert.equal(none.code, "not_found");
  });

  test("a step that was cut short is closed, also when the helper was killed meanwhile, and stays readable", async () => {
    const mac = await setUp();
    const { core } = mac;
    const steps = (thread) => core.log(thread).filter(({ type, tool }) => type === "step" && tool === "command");
    const thread = mac.thread("[replay:command_output_streaming] [slow] Run it.");
    await core.wait("the command began", () => steps(thread).length === 1);
    core.change({ op: "run.stop", run: mac.first(thread) });
    await core.ended(mac.first(thread));
    const last = core.log(thread).filter(({ type }) => type === "step").at(-1);
    assert.deepEqual([last.step, last.state, last.exit], [steps(thread)[0].step, "failed", undefined]);

    const second = mac.thread("[replay:command_output_streaming] [slow] Run it.");
    await core.wait("the command began", () => steps(second).length === 1);
    await mac.kill();
    await core.wait("the Brain knows it is gone", () => core.runs(second)[0].lost);
    assert.match((await core.read(mac.first(second), steps(second)[0].step)).error, /is offline/);
    await mac.start();
    core.change({ op: "run.stop", run: mac.first(second) });
    await core.ended(mac.first(second));
    const states = core.log(second).filter(({ type, step }) => type === "step" && step === steps(second)[0].step).map(({ state }) => state);
    assert.deepEqual(states, ["started", "failed"]);
    assert.equal((await core.read(mac.first(second), steps(second)[0].step)).error, undefined);
  });

  test("words to a run that works reach it once, and those its turn won't take go after it", async () => {
    const mac = await setUp();
    const { core } = mac;
    const steered = mac.thread("[replay:message_steering] Begin.");
    await mac.working(steered);
    await sleep(500);
    mac.send(steered, "Say this instead.");
    assert.equal((await core.ended(mac.first(steered))).state, "done");
    assert.equal(mac.times("Say this instead."), 1);
    assert.equal(core.runs(steered).length, 1);

    const refusing = mac.thread(LONG);
    await mac.working(refusing, 3);
    await sleep(500);
    mac.send(refusing, "[refused] Then this.");
    await sleep(1_000);
    mac.send(refusing, "[read] [last] And this.");
    assert.equal((await core.ended(mac.first(refusing))).state, "done");
    assert.equal(core.runs(refusing).length, 1);
    assert.equal(mac.times("And this."), 1);
    assert.equal(mac.begun().filter((text) => text.includes("Then this.")).length, 1);
    assert.equal(core.log(refusing).filter(({ type, from }) => type === "message" && from !== "agent").length, 3);
  });

  test("a Stop ends a run wherever it is, and a later message goes on", async () => {
    const mac = await setUp();
    const { core } = mac;
    const early = mac.thread(LONG);
    core.change({ op: "run.stop", run: mac.first(early) });
    assert.equal((await core.ended(mac.first(early))).state, "stopped");

    const thread = mac.thread(LONG);
    await mac.working(thread);
    core.change({ op: "run.stop", run: mac.first(thread) });
    assert.equal((await core.ended(mac.first(thread))).state, "stopped");
    mac.send(thread, SIMPLE);
    assert.equal((await core.ended(core.runs(thread)[1].id)).state, "done");

    const asking = mac.thread(APPROVAL);
    await mac.request();
    core.change({ op: "run.stop", run: mac.first(asking) });
    assert.equal((await core.ended(mac.first(asking))).state, "stopped");
    assert.deepEqual(core.requests(), []);

    const here = mac.thread(LONG);
    await mac.running(here);
    const { branch } = core.get("thread", here).workspace;
    const task = (await mac.tasks()).find((one) => one.branch === branch);
    assert.deepEqual(await mac.helper.ok("thread.stop", { threadId: task.threadId }, 60_000), { stopped: true, unconfirmed: [] });
    assert.equal((await core.ended(mac.first(here))).state, "stopped", "his Stop in Code ends the run");
    await steady(() => mac.given().length);
  });

  test("the link goes while a run works, and what it did meanwhile arrives once", async () => {
    const mac = await setUp({ env: { FAKE_CODEX_DELTA_MS: "400" } });
    const { core } = mac;
    const thread = mac.thread(SIMPLE);
    await mac.running(thread);
    await core.down();
    await core.wait("it is marked lost", () => core.runs(thread)[0].lost);
    await sleep(4_000);
    await core.listen();
    assert.equal((await core.ended(mac.first(thread))).state, "done");
    assert.deepEqual(mac.said(thread), ["fixture simple ok"]);
    assert.equal(mac.given().length, 1);

    // The news that it took his words is lost, and so is everything it says after that.
    const second = mac.thread(LONG);
    await mac.working(second, 2);
    await sleep(500);
    core.deaf = true;
    mac.send(second, "[read] [last] One more thing.");
    await sleep(2_500);
    await core.down();
    core.deaf = false;
    await core.listen();
    assert.equal((await core.ended(mac.first(second))).state, "done");
    await sleep(500);
    assert.equal(core.runs(second).length, 1);
    assert.equal(mac.times("One more thing."), 1);
  });

  test("only the news that his words were taken is lost, and they don't run again", async () => {
    const mac = await setUp();
    const { core } = mac;
    const thread = mac.thread(LONG);
    await mac.working(thread);
    await sleep(500);
    const lost = loseOne(mac, ({ type }) => type === "runner.accept");
    mac.send(thread, "[read] [last] One more thing.");
    assert.equal((await core.ended(mac.first(thread))).state, "done");
    assert.ok(lost());
    await steady(() => mac.given().length);
    assert.equal(core.runs(thread).length, 1);
    assert.equal(mac.times("One more thing."), 1);
  });

  test("a single lost start, answer or Stop is asked for again on a link that stays up", async () => {
    const mac = await setUp();
    const { core } = mac;
    const order = (op) => loseOne(mac, ({ type, command }) => type === "runner.command" && command.op === op);
    let lost = order("start");
    const thread = mac.thread(APPROVAL);
    const request = await later("the start", () => core.requests()[0]);
    assert.ok(lost());

    lost = order("answer");
    core.change({ op: "request.answer", request: request.id, yes: true });
    assert.equal((await later("the answer", () => core.runs(thread)[0].ended_at && core.runs(thread)[0])).state, "done");
    assert.ok(lost());

    lost = order("stop");
    const works = mac.thread(LONG);
    await mac.working(works, 2);
    core.change({ op: "run.stop", run: mac.first(works) });
    assert.equal((await later("the Stop", () => core.runs(works)[0].ended_at && core.runs(works)[0])).state, "stopped");
    assert.ok(lost());
    assert.equal(mac.given().length, 2);
  });

  test("a command that comes twice does nothing twice", async () => {
    const mac = await setUp();
    const { core } = mac;
    mac.swift.lose = ({ type }) => type === "runner.accept";
    const thread = mac.thread(LONG);
    await mac.working(thread);
    await core.down();
    await core.listen();
    await core.wait("the start came again", () => mac.swift.down.filter(({ type, commands }) => type === "runner.ready" && commands.some(({ op }) => op === "start")).length > 0);
    mac.swift.lose = () => false;
    await steady(() => mac.given().length);
    core.change({ op: "run.stop", run: mac.first(thread) });
    assert.equal((await core.ended(mac.first(thread))).state, "stopped");
    assert.equal(mac.given().length, 1);
    assert.equal((await mac.tasks()).length, 1);
  });

  test("a killed helper goes on with its runs, and first hears which ones he stopped", async () => {
    const mac = await setUp();
    const { core } = mac;
    const goes = mac.thread(LONG);
    const stops = mac.thread(`${LONG} Not this one.`);
    await mac.working(goes, 2);
    await mac.running(stops);
    const asking = mac.thread(APPROVAL);
    const before = await mac.request();
    await mac.kill();
    core.change({ op: "run.stop", run: mac.first(stops) });
    // What goes on names no recording, so it gets the first one here, which works until it is ended.
    const helper = await mac.start({ FAKE_CODEX_SCENARIOS: `turn_interrupt,${SCENARIOS}` });
    assert.equal((await core.ended(mac.first(stops))).state, "stopped");
    const goingOn = () => mac.begun().filter((text) => /Remy closed or lost its connection[\s\S]*Go on\.$/.test(text)).length;
    await core.wait("Codex is told to go on with both", () => goingOn() === 2);
    assert.equal(core.get("request", before.id).state, "canceled");
    await sleep(500);
    for (const thread of [goes, asking]) {
      assert.equal(core.runs(thread)[0].state, "running");
      mac.send(thread, "[read] [last] That's all.");
      assert.equal((await core.ended(mac.first(thread))).state, "done", helper.stderr.slice(-2000));
      assert.equal(core.runs(thread).length, 1);
    }
    assert.equal(mac.times("That's all."), 2);
    assert.equal(mac.times("Not this one."), 1);
    assert.equal(goingOn(), 2);
  });

  const CLOSED = "Remy closed while this was running.";
  const SAID = "fixture simple ok";
  /** Codex has written some of its message, and that was a moment ago. */
  const writes = async (mac) => {
    await mac.helper.event("turn.delta");
    await sleep(400);
  };
  /** He has what there was of it, once. */
  const kept = (mac, thread) => {
    const [text, ...more] = mac.said(thread);
    assert.deepEqual(more, []);
    assert.ok(text && text !== SAID && SAID.startsWith(text), `${text}`);
  };
  const WHILE = {
    "a command runs": { text: LONG },
    "Codex writes": { text: SIMPLE, env: { FAKE_CODEX_DELTA_MS: "700" }, until: writes },
    "Codex writes, by a power cut": { text: SIMPLE, env: { FAKE_CODEX_DELTA_MS: "700" }, until: writes, cut: true },
  };
  for (const [what, { text, env, until, cut }] of Object.entries(WHILE)) {
    test(`a run stays stopped when Remy closes while ${what}, says so, and goes on only once he says so`, async () => {
      const mac = await setUp({ env });
      const { core } = mac;
      const thread = mac.thread(text);
      await mac.working(thread);
      await until?.(mac);
      await mac.quit(cut);
      await mac.start();
      const { state, reason, cut: resumes } = await core.ended(mac.first(thread));
      assert.deepEqual({ state, reason, resumes }, { state: "stopped", reason: CLOSED, resumes: true });
      if (until) kept(mac, thread);
      await steady(() => mac.given().length);
      assert.equal(mac.given().length, 1);
      mac.send(thread, "[replay:simple] Go on.");
      assert.equal((await core.ended(core.runs(thread)[1].id)).state, "done");
      assert.match(mac.begun()[1], /^<remy_note>[\s\S]*Remy closed or lost its connection[\s\S]*Go on\.$/);
      assert.equal(mac.times(text), 1, "his first message isn't sent again");
      assert.equal(mac.given().length, 2);
      assert.equal((await mac.tasks()).length, 1);
    });
  }

  test("the Brain gets a reply while Codex writes it, and he keeps what there was after his Stop or when the helper dies", async () => {
    const mac = await setUp({ env: { FAKE_CODEX_DELTA_MS: "700" } });
    const { core } = mac;
    const whole = mac.thread(SIMPLE);
    await core.ended(mac.first(whole));
    const parts = core.heard.filter(({ type, run }) => type === "runner.live" && run === mac.first(whole));
    assert.ok(parts.length > 1, "it came in parts");
    assert.ok(SAID.startsWith(parts.reduce((had, { from, text }) => had.slice(0, from) + text, "")));
    assert.deepEqual(mac.said(whole), [SAID]);

    const stops = mac.thread(`${SIMPLE} Again.`);
    const begun = (thread) => core.wait("it is being written", () => core.heard.some(({ type, run }) => type === "runner.live" && run === mac.first(thread)));
    await begun(stops);
    core.change({ op: "run.stop", run: mac.first(stops) });
    assert.equal((await core.ended(mac.first(stops))).state, "stopped");
    kept(mac, stops);

    const dies = mac.thread(`${SIMPLE} More.`);
    await begun(dies);
    await sleep(400);
    await mac.kill();
    await mac.start({ FAKE_CODEX_SCENARIOS: `turn_interrupt,${SCENARIOS}` });
    await later("Codex goes on with it", () => mac.begun().some((text) => text.endsWith("Go on.")));
    kept(mac, dies);
  });

  test("a run that waits to go on after its helper died stays stopped once Remy closes too", async (t) => {
    const mac = await setUp();
    const { core } = mac;
    const prompts = [LONG, `${LONG} Too.`];
    const threads = prompts.map((prompt) => mac.thread(prompt));
    await core.wait("Codex works on both", () => mac.begun().length === 2);
    await mac.kill();
    await mac.start({ FAKE_CODEX_SCENARIOS: `turn_interrupt,${SCENARIOS}` }, ["--max-running", "1"]);
    await core.wait("one goes on", () => mac.begun().length === 3);
    await later("the other waits", () => mac.helper.events("turn.queued").some(({ params }) => params.position > 0));
    await mac.quit();
    await mac.start();
    for (const thread of threads) {
      const { state, cut, reason } = await core.ended(mac.first(thread));
      t.diagnostic("App exit while resuming: " + JSON.stringify({ state, cut, reason }));
      assert.deepEqual({ state, cut }, { state: "stopped", cut: true });
    }
    const tasks = await mac.tasks();
    await steady(() => mac.given().length, 4_000);
    assert.equal(mac.begun().length, 3);
    for (const [i, thread] of threads.entries()) {
      const { queue } = tasks.find((task) => task.core === thread);
      t.diagnostic("App exit unread before reply: " + JSON.stringify(queue?.map(({ text }) => text) ?? []));
      if (queue) {
        assert.deepEqual(queue.map(({ text }) => text), [prompts[i]]);
        const before = mac.given();
        const { removed } = await mac.helper.ok("turn.unqueue", { turnId: queue[0].turnId });
        assert.equal(removed, true);
        assert.deepEqual(mac.given(), before);
      }
      assert.equal((await mac.tasks()).find((task) => task.core === thread).queue, undefined);
      mac.send(thread, SIMPLE);
      const { state, reason } = await core.ended(core.runs(thread)[1].id);
      t.diagnostic("App exit new reply: " + JSON.stringify({ state, reason }));
      assert.deepEqual({ state, reason }, { state: "done", reason: undefined });
    }
    assert.equal(mac.begun().length, 5);
    assert.equal(mac.times(SIMPLE), 2);
    assert.ok(mac.begun().slice(3).every((text) => !text.includes(LONG)));
  });

  test("what he writes to a run while Remy is closed carries it on", async () => {
    const mac = await setUp();
    const { core } = mac;
    const thread = mac.thread(LONG);
    await mac.working(thread);
    await mac.quit();
    mac.send(thread, "[replay:simple] Do it another way.");
    await mac.start();
    const { state, reason } = await core.ended(mac.first(thread));
    assert.deepEqual({ state, reason }, { state: "stopped", reason: CLOSED });
    const next = await later("the run that goes on", () => core.runs(thread)[1]);
    assert.equal((await core.ended(next.id)).state, "done");
    assert.match(mac.begun()[1], /Remy closed or lost its connection[\s\S]*Do it another way\.$/);
    assert.equal(mac.times(LONG), 1);
    assert.equal(mac.times("Do it another way."), 1);
  });

  /** A run that works, his words to it, which Codex won't read, and whether the helper has them on disk. */
  const unreadIn = async (mac) => {
    const thread = mac.thread(LONG);
    await mac.working(thread);
    await sleep(500);
    return { thread, say: () => mac.send(thread, "One more thing."), had: () => readFileSync(join(mac.base, "harness", "state.json"), "utf8").includes("One more thing.") };
  };

  test("words that Codex hadn't read when the helper died run once", async () => {
    const mac = await setUp();
    const { core } = mac;
    const { thread, say, had } = await unreadIn(mac);
    say();
    await core.wait("the helper has it", had);
    await mac.kill();
    // The Codex that died with the helper may have been given them too, without having read them.
    const died = codexPids(mac);
    const again = () => mac.given(undefined, died).filter((text) => text.includes("One more thing.")).length;
    await mac.start();
    await later("the next Codex gets it", () => again() > 0);
    await core.ended(mac.first(thread));
    await mac.tasks();
    await steady(() => mac.given().length, 3_000);
    assert.equal(again(), 1);
    assert.equal(mac.times(LONG), 1);
    assert.equal(core.runs(thread).length, 1);
  });

  for (const cut of [false, true]) {
    test(`words that Codex hadn't read when Remy ${cut ? "lost its power" : "closed"} wait for him, and run once when he goes on`, async () => {
      const mac = await managedMac();
      const { core } = mac;
      const { thread, say, had } = await unreadIn(mac);
      say();
      await core.wait("the helper has it", had);
      await mac.quit(cut);
      await mac.start();
      const { state, reason } = await core.ended(mac.first(thread));
      assert.deepEqual({ state, reason }, { state: "stopped", reason: CLOSED });
      await mac.tasks();
      await steady(() => mac.given().length, 3_000);
      const before = mac.begun().length;
      await retryWaiting(mac, thread, /^One more thing\.$/, "[replay:simple] Go on.");
      await mac.tasks();
      await steady(() => mac.given().length, 3_000);
      assert.equal(mac.begun().length, before + 1);
      assert.match(mac.begun().at(-1), /One more thing\.$/);
      assert.equal(mac.begun().filter((text) => text.includes("One more thing.")).length, 1);
      assert.equal(mac.times(LONG), 1);
      assert.equal(core.runs(thread).length, 3);
    });
  }

  for (const [what, comes, picks] of [
    ["before the helper has them", 1, ({ type, command }) => type === "runner.command" && command.op === "message"],
    ["before the Brain hears that they were taken", 2, ({ type }) => type === "runner.accept"],
  ]) {
    test(`words run once when the link drops ${what}, also when the helper then dies`, async () => {
      const mac = await setUp();
      const { core } = mac;
      const { thread, say } = await unreadIn(mac);
      const lost = loseOne(mac, picks);
      say();
      await core.wait("it was on its way", lost);
      await core.down();
      await core.listen();
      await later("the words at Codex", () => mac.times("One more thing.") > 0);
      await steady(() => mac.given().length);
      assert.equal(mac.times("One more thing."), 1);
      assert.equal(mac.swift.down.filter((frame) => JSON.stringify(frame).includes("One more thing.")).length, comes, "how often the helper got it");
      await mac.kill();
      await mac.start();
      await later("the words at the next Codex", () => mac.begun().some((text) => text.includes("One more thing.")));
      await core.ended(mac.first(thread));
      await mac.tasks();
      await steady(() => mac.given().length, 3_000);
      assert.equal(mac.begun().filter((text) => text.includes("One more thing.")).length, 1);
      assert.equal(mac.times(LONG), 1);
      assert.equal(core.runs(thread).length, 1);
    });
  }

  test("a run that waits says why and its place in line, and one that never began starts by itself once Remy is open again", async () => {
    const mac = await setUp({ args: ["--max-running", "1"] });
    const { core } = mac;
    // A task of his own on the Mac, which the Brain doesn't know of.
    await mac.helper.ok("turn.start", { prompt: LONG, mode: "workspaceWrite", workspace: { projectId: mac.opened } }, 60_000);
    await core.wait("Codex works on it", () => mac.given().length === 1);
    const waits = mac.thread(SIMPLE);
    const why = () => core.runs(waits)[0];
    await core.wait("its reason", () => why().reason);
    assert.deepEqual([why().state, why().reason], ["queued", "Other tasks are running · 1st in line"]);
    await mac.quit();
    await mac.start();
    const { state, reason } = await core.ended(mac.first(waits));
    assert.deepEqual([state, reason], ["done", undefined]);
    assert.equal(mac.times(SIMPLE), 1);
  });

  test("a run whose Codex dies says so in plain words, and goes on when he replies", async () => {
    const mac = await setUp();
    const { core } = mac;
    const thread = mac.thread(LONG);
    await mac.working(thread);
    process.kill(codexFrames(mac).findLast(({ frame }) => frame.method === "turn/start").pid, "SIGKILL");
    const { state, reason } = await core.ended(mac.first(thread));
    assert.deepEqual([state, reason], ["failed", "Codex stopped unexpectedly. Reply here to go on from where it was."]);
    mac.send(thread, SIMPLE);
    assert.equal((await core.ended(core.runs(thread)[1].id)).state, "done");
    assert.equal(mac.times(LONG), 1);
  });

  test("a Stop pressed here while the helper is down ends the run before the next one hears from the Brain", async () => {
    const mac = await setUp();
    const { core } = mac;
    const stops = mac.thread(LONG);
    const goes = mac.thread(`${LONG} This one too.`);
    await mac.working(stops);
    await mac.working(goes, 2);
    const { branch } = core.get("thread", stops).workspace;
    const { threadId } = (await mac.tasks()).find((one) => one.branch === branch);
    await mac.kill();
    const answers = [];
    mac.unlinked = async (helper) => {
      answers.push(await helper.ok("runner.stop", { threadId }, 30_000));
      // Again, and for a task that is nobody's.
      answers.push(await helper.ok("runner.stop", { threadId }, 30_000), await helper.ok("runner.stop", { threadId: "gone" }));
    };
    await mac.start({ FAKE_CODEX_SCENARIOS: `turn_interrupt,${SCENARIOS}` });
    assert.deepEqual(answers, [{ stopped: true }, { stopped: true }, { stopped: true }]);
    assert.equal((await core.ended(mac.first(stops))).state, "stopped");
    // With "Go on.", or his words again when it was killed before T3 said that their turn began.
    const goingOn = () => mac.begun().filter((text) => text.startsWith("<remy_note>")).length;
    await core.wait("the other one goes on", () => goingOn() === 1);
    await steady(() => mac.given().length);
    assert.equal(goingOn(), 1);
    assert.equal(core.runs(goes)[0].state, "running");
    mac.send(stops, SIMPLE);
    assert.equal((await core.ended(core.runs(stops)[1].id)).state, "done", "what he writes later goes on");
  });

  test("Stop everything ends every run a new helper still has, and nothing goes on", async () => {
    const mac = await setUp();
    const { core } = mac;
    const both = [mac.thread(LONG), mac.thread(`${LONG} This one too.`)];
    await mac.working(both[0]);
    await mac.working(both[1], 2);
    await mac.kill();
    let answer;
    mac.unlinked = async (helper) => (answer = await helper.ok("runner.stop", {}, 30_000));
    await mac.start({ FAKE_CODEX_SCENARIOS: `turn_interrupt,${SCENARIOS}` });
    assert.deepEqual(answer, { stopped: true });
    for (const thread of both) assert.equal((await core.ended(mac.first(thread))).state, "stopped");
    await steady(() => mac.given().length);
    assert.equal(mac.begun().length, 2);
    mac.send(both[0], SIMPLE);
    assert.equal((await core.ended(core.runs(both[0])[1].id)).state, "done", "what he writes later goes on");
  });

  test("words for a task whose project he removed here are refused, and go on once it is open again", async () => {
    const mac = await setUp();
    const { core } = mac;
    const thread = mac.thread(SIMPLE);
    await core.ended(mac.first(thread));
    await mac.helper.ok("runner.connect", { name: "Studio Mac", folders: [] });
    mac.send(thread, `${SIMPLE} Again.`);
    const { state, reason } = await core.ended(core.runs(thread)[1].id);
    assert.deepEqual({ state, reason }, { state: "failed", reason: "This task's project isn't open in Remy on this computer any more." });
    assert.equal(mac.times("Again."), 0);
    await mac.helper.ok("runner.connect", { name: "Studio Mac", folders: [mac.opened] });
    mac.send(thread, `${SIMPLE} Once more.`);
    assert.equal((await core.ended(core.runs(thread)[2].id)).state, "done");
  });

  test("a run that was only on disk when its helper was killed begins once", async () => {
    const mac = await setUp();
    const { core } = mac;
    const thread = mac.thread(SIMPLE);
    await core.wait("it is taken", () => mac.swift.up.some(({ type }) => type === "runner.accept"));
    await mac.kill();
    await mac.start();
    assert.equal((await core.ended(mac.first(thread))).state, "done");
    assert.deepEqual(mac.said(thread), ["fixture simple ok"]);
    assert.equal((await mac.tasks()).length, 1);
  });

  test("the Brain restarts while runs work, one ends and he stops another", async () => {
    const mac = await setUp({ env: { FAKE_CODEX_DELTA_MS: "400" } });
    const { core } = mac;
    const ends = mac.thread(SIMPLE);
    const stops = mac.thread(LONG);
    await Promise.all([mac.running(ends), mac.running(stops)]);
    await core.down();
    core.change({ op: "run.stop", run: mac.first(stops) });
    await sleep(3_000);
    await core.restart();
    assert.equal((await core.ended(mac.first(ends))).state, "done");
    assert.equal((await core.ended(mac.first(stops))).state, "stopped");
    assert.deepEqual(mac.said(ends), ["fixture simple ok"]);
    mac.send(ends, SIMPLE);
    assert.equal((await core.ended(core.runs(ends)[1].id)).state, "done");
    assert.equal(mac.given().length, 3);
  });

  test("a run stopped before it came here never starts", async () => {
    const mac = await setUp();
    const { core } = mac;
    mac.swift.lose = ({ type }) => type === "runner.command";
    const thread = mac.thread(LONG);
    core.change({ op: "run.stop", run: mac.first(thread) });
    await sleep(300);
    mac.swift.lose = () => false;
    await core.down();
    await core.listen();
    assert.equal((await core.ended(mac.first(thread))).state, "stopped");
    await steady(() => mac.given().length);
    assert.equal(mac.given().length, 0);
    assert.deepEqual(await mac.tasks(), []);
  });

  test("work for another repository than the folder's is refused, and nothing starts", async () => {
    const mac = await setUp();
    const { core } = mac;
    git(mac.repo, "remote", "set-url", "origin", "https://github.com/owner/other.git");
    const thread = mac.thread(SIMPLE);
    const { state, reason } = await core.ended(mac.first(thread));
    assert.equal(state, "failed");
    assert.match(reason, /This work is for owner\/app, but app is owner\/other/);
    assert.deepEqual(mac.trees(), []);
    assert.equal(mac.given().length, 0);
  });

  test("another repository put in the folder's place is never worked in", async () => {
    const mac = await setUp();
    const { core } = mac;
    const other = plainRepo(mac.root, "other");
    renameSync(mac.repo, `${mac.repo}-moved`);
    symlinkSync(other, mac.repo);
    const thread = mac.thread(SIMPLE);
    const { state, reason } = await core.ended(mac.first(thread));
    assert.equal(state, "failed");
    assert.match(reason, /isn't in Remy on this computer any more/);

    // Right in its place, and without a remote.
    rmSync(mac.repo);
    renameSync(other, mac.repo);
    const next = await core.ended(mac.first(mac.thread(SIMPLE)));
    assert.equal(next.state, "failed");
    assert.match(next.reason, /This work is for owner\/app, but app is another project now/);
    assert.deepEqual(mac.trees(), []);
    assert.equal(git(mac.repo, "branch", "--list", "remy/*").trim(), "");
    assert.equal(mac.given().length, 0);
  });

  test("a project without a GitHub repository gets its work, and another repository put in its place gets none of it", async () => {
    const mac = await setUp({ local: true });
    const { core } = mac;
    const thread = mac.thread(SIMPLE);
    const { state, reason } = await core.ended(mac.first(thread));
    assert.deepEqual({ state, reason }, { state: "done", reason: undefined });
    const before = mac.listed();

    const other = plainRepo(mac.root, "other");
    git(other, "commit", "-q", "--allow-empty", "-m", "another project");
    renameSync(mac.repo, `${mac.repo}-moved`);
    renameSync(other, mac.repo);
    const next = await core.ended(mac.first(mac.thread(SIMPLE)));
    assert.equal(next.state, "failed");
    assert.match(next.reason, /app is another project now/);
    mac.send(thread, SIMPLE);
    assert.equal((await core.ended(core.runs(thread)[1].id)).state, "failed");

    // The Brain hears of the folder again, and now it is a project of its own.
    await mac.helper.ok("project.open", { path: mac.repo });
    await mac.helper.ok("runner.connect", { name: "Studio Mac", folders: [mac.opened] });
    await core.wait("the other project", () => mac.listed()[0].folder !== before[0].folder);
    const late = await core.ended(mac.first(mac.thread(SIMPLE)));
    assert.equal(late.state, "failed");
    assert.match(late.reason, /isn't in Remy on this computer any more/);
    assert.equal(git(mac.repo, "branch", "--list", "remy/*").trim(), "");
    assert.equal(mac.given().length, 1);

    // Work for that one does begin there.
    const own = core.all("project").find(({ folders }) => folders.some(({ folder }) => folder === mac.listed()[0].folder));
    assert.notEqual(own.id, mac.project);
    const theirs = mac.thread(SIMPLE, { project: own.id });
    assert.equal((await core.ended(mac.first(theirs))).state, "done");
    assert.notEqual(git(mac.repo, "branch", "--list", "remy/*").trim(), "");
  });

  test("a GitHub repository that he cloned again at the same place goes on getting its work", async () => {
    const mac = await setUp();
    const { core } = mac;
    const [{ folder }] = mac.listed();
    const projects = core.all("project").length;
    rmSync(mac.repo, { recursive: true });
    plainRepo(mac.root, "app");
    git(mac.repo, "remote", "add", "origin", "https://github.com/owner/app.git");
    assert.equal((await core.ended(mac.first(mac.thread(SIMPLE)))).state, "done");
    await mac.helper.ok("runner.connect", { name: "Studio Mac", folders: [mac.opened] });
    await core.wait("the new clone", () => mac.listed()[0].folder !== folder);
    assert.equal((await core.ended(mac.first(mac.thread(SIMPLE)))).state, "done");
    assert.equal(core.all("project").length, projects);
  });

  test("a repository that is replaced while work begins there gets none of it", async () => {
    for (const [when, why] of [[" rev-parse HEAD ", /moved or replaced/], [" worktree add ", /moved or replaced/], [" reset --quiet --hard ", /couldn't make a folder/]]) {
      const mac = await setUp({ local: true });
      const other = twin(mac);
      const caught = beforeGit(mac, when, swap(mac, other));
      const { state, reason } = await mac.core.ended(mac.first(mac.thread(SIMPLE)));
      assert.ok(caught(), when);
      assert.equal(state, "failed", when);
      assert.match(reason, why, when);
      untouched(mac);
    }
  });

  test("a repository that was replaced while the helper was gone gets none of what waited", async () => {
    // Before the work has a task, and before its task has a folder.
    for (const [when, why] of [[" --is-bare-repository ", /another project now/], [" worktree add ", /moved or replaced/]]) {
      const mac = await setUp({ local: true });
      const { core } = mac;
      const other = twin(mac);
      const caught = beforeGit(mac, when, `kill -9 $PPID; ${swap(mac, other)}; exit 1`);
      const thread = mac.thread(SIMPLE);
      await mac.helper.exited;
      assert.ok(caught(), when);
      assert.ok(core.runs(thread)[0].sent, when);
      mac.swift.close();
      await core.wait("the swap", () => !existsSync(other));
      await mac.start();
      const { state, reason } = await core.ended(mac.first(thread));
      assert.equal(state, "failed", when);
      assert.match(reason, why, when);
      untouched(mac);
    }
  });

  test("a yes says where a command runs, and what can't be shown whole gets a no", async () => {
    const mac = await setUp();
    const { core } = mac;
    const elsewhere = mac.thread(`${APPROVAL} [elsewhere]`);
    const request = await mac.request();
    assert.match(request.details[0].value, /printf[\s\S]*\ncwd \/elsewhere/);
    core.change({ op: "request.answer", request: request.id, yes: false });
    await core.ended(mac.first(elsewhere));

    const here = mac.thread(APPROVAL);
    const plain = await mac.request();
    assert.doesNotMatch(plain.details[0].value, /cwd/);
    core.change({ op: "request.answer", request: plain.id, yes: false });
    await core.ended(mac.first(here));

    const form = mac.thread(`${APPROVAL} [form]`);
    assert.equal((await core.ended(mac.first(form))).state, "done");
    assert.deepEqual(core.requests(), []);
    assert.deepEqual(codexFrames(mac).filter(({ direction, frame }) => direction === "in" && frame.result?.action).map(({ frame }) => frame.result.action), ["decline"]);
  });

  test("a Stop in Code ends what works in the task, his own turn and tests too, and one for an older turn ends nothing", async () => {
    const mac = await setUp();
    const { core } = mac;
    const { projectId } = await mac.helper.ok("project.open", { path: mac.repo });
    await mac.helper.ok("project.setup.set", { projectId, test: "sleep 300" });
    const thread = mac.thread(SIMPLE);
    await core.ended(mac.first(thread));
    const [{ threadId }] = await mac.tasks();
    const { params: { turnId: old } } = await mac.helper.event("turn.finished");

    // His own turn works there, and a run waits for it.
    const own = await mac.helper.ok("turn.message", { threadId, text: LONG, delivery: "steer" }, 60_000);
    await core.wait("his turn works", () => mac.given().length === 2);
    await sleep(500);
    mac.send(thread, `${SIMPLE} Later.`);
    await core.wait("the run is taken", () => core.runs(thread)[1]?.sent);
    await sleep(500);
    assert.deepEqual(await mac.helper.ok("thread.stop", { threadId }, 60_000), { stopped: true, unconfirmed: [] });
    assert.equal((await mac.helper.event("turn.finished", ({ turnId }) => turnId === own.turnId, 60_000)).params.outcome, "stopped");
    assert.equal((await core.ended(core.runs(thread)[1].id)).state, "stopped");
    assert.equal(mac.times("Later."), 0);

    const { runId } = await mac.helper.ok("checks.run", { threadId, scope: "all" });
    mac.send(thread, LONG);
    await mac.working(thread, 3);
    await sleep(500);
    await mac.helper.ok("turn.stop", { turnId: old }, 60_000);
    await steady(() => core.runs(thread)[2].state);
    assert.equal(core.runs(thread)[2].state, "running");
    core.change({ op: "run.stop", run: core.runs(thread)[2].id });
    assert.equal((await core.ended(core.runs(thread)[2].id)).state, "stopped");
    assert.equal((await mac.helper.event("checks.finished", (event) => event.runId === runId, 10_000)).params.outcome, "stopped");
  });

  test("what a run changed and used is in its thread, and the diff is read from the Mac", async () => {
    const mac = await setUp();
    const { core } = mac;
    const thread = await mac.makes();
    const ended = await core.ended(mac.first(thread));
    assert.equal(ended.state, "done");
    const [task] = await mac.tasks();
    assert.deepEqual(ended.usage, { input: 45_221, output: 315, cached: 44_544, session: task.threadId });
    const [result, ...others] = mac.changes(thread);
    assert.deepEqual(others, []);
    assert.deepEqual({ run: result.run, title: result.title, stats: result.stats, full: result.full }, { run: ended.id, title: "1 file changed · Not tested", stats: { files: 1, added: 1, removed: 0 }, full: true });
    assert.equal(core.heard.some((frame) => JSON.stringify(frame).includes("diff --git")), false, "no part of the diff is sent before he asks");
    const { text, next } = await core.fetch(result.id);
    assert.match(text, /^diff --git a\/\.codex-probe-write-action\.txt/);
    assert.equal(next, undefined);

    // The same conversation goes on and changes nothing more.
    mac.send(thread, SIMPLE);
    const second = await core.ended(core.runs(thread)[1].id);
    assert.equal(mac.changes(thread).length, 1);
    assert.deepEqual(second.usage, { input: 67_951, output: 322, cached: 51_456, session: task.threadId });

    writeFileSync(join(task.path, "big.txt"), "a line \u0001 and more\n".repeat(20_000));
    let whole = "";
    for (let offset = 0; offset !== undefined; ) {
      const part = await core.fetch(result.id, offset);
      whole += part.text;
      offset = part.next;
    }
    assert.equal(whole.split("\n+a line \uFFFD and more").length, 20_001);

    const nothing = mac.thread(SIMPLE);
    await core.ended(mac.first(nothing));
    assert.deepEqual(mac.changes(nothing), []);
  });

  test("an unread initial diff is unavailable and can be read again without rerunning the edit", async () => {
    const mac = await setUp();
    const { core } = mac;
    const block = join(mac.root, "fail-diff");
    const real = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    writeFileSync(join(mac.home, ".local", "bin", "git"), `#!/bin/sh\ncase "$*" in *--intent-to-add*) [ ! -e "${block}" ] || exit 73;; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
    writeFileSync(block, "");
    const thread = await mac.makes();
    assert.equal((await core.ended(mac.first(thread))).state, "done");
    const [result] = mac.changes(thread);
    assert.deepEqual([result?.title, result?.unavailable, result?.stats], ["Changes unavailable", true, undefined]);
    assert.ok((await core.fetch(result.id)).error);
    const attempts = mac.begun().length;
    rmSync(block);
    const patch = await core.fetch(result.id);
    assert.match(patch.text, /^diff --git a\/\.codex-probe-write-action\.txt/);
    const recovered = await core.wait("changes recovered", () => mac.changes(thread).find((one) => one.id === result.id && !one.unavailable));
    assert.deepEqual([recovered.title, recovered.stats.files, mac.begun().length], ["1 file changed · Not tested", 1, attempts]);
    assert.deepEqual(mac.helper.events("checks.finished"), []);
  });

  test("a run starts no tests, and says how his own went of exactly what it changed", async () => {
    const mac = await setUp();
    const { core } = mac;
    await mac.tests("echo ran >> ../ran");
    const thread = await mac.makes();
    assert.equal((await core.ended(mac.first(thread))).state, "done");
    const says = (title) => core.wait(title, () => mac.changes(thread)[0]?.title === title);
    await says("1 file changed · Not tested");
    core.change({ op: "thread.update", thread, set: { read_only: true } });
    mac.send(thread, SIMPLE);
    const { state, access } = await core.ended(core.runs(thread)[1].id);
    assert.deepEqual({ state, access }, { state: "done", access: "read" });
    assert.deepEqual(mac.helper.events("checks.finished"), []);
    const [{ threadId, path }] = await mac.tasks();
    assert.equal(existsSync(join(path, "..", "ran")), false);

    // He presses Test after its end.
    const look = () => core.fetch(mac.changes(thread)[0].id);
    await mac.helper.ok("checks.run", { threadId, scope: "all" });
    await says("1 file changed · Tests passed");
    assert.equal(readFileSync(join(path, "..", "ran"), "utf8"), "ran\n");

    // Tests that saw files change count for none of them.
    await mac.tests("echo made > made.txt");
    await mac.helper.ok("checks.run", { threadId, scope: "all" });
    await says("2 files changed · Not tested since the last change");
    rmSync(join(path, "made.txt"));
    await look();
    await says("1 file changed · Tests passed");

    // What he changes by hand is told before it shows.
    writeFileSync(join(path, "more.txt"), "more\n");
    assert.match((await look()).text, /more\.txt/);
    assert.equal(mac.changes(thread)[0].title, "2 files changed · Not tested since the last change");
    await mac.tests("exit 3");
    await mac.helper.ok("checks.run", { threadId, scope: "all" });
    await says("2 files changed · Tests failed");
    rmSync(join(path, "more.txt"));
    await look();
    await says("1 file changed · Tests passed");

    // Tests that failed don't fail the work.
    await mac.helper.ok("checks.run", { threadId, scope: "all" });
    await says("1 file changed · Tests failed");
    core.change({ op: "thread.update", thread, set: { read_only: null } });
    mac.send(thread, SIMPLE);
    assert.equal((await core.ended(core.runs(thread)[2].id)).state, "done");
    assert.equal(mac.helper.events("checks.finished").length, 4);
    assert.equal(mac.changes(thread)[0].title, "1 file changed · Tests failed");
    assert.deepEqual(core.runs(thread).map(({ state }) => state), ["done", "done", "done"]);
  });

  test("a long diff is read to its end as it was, also while someone opens a newer one", async () => {
    const mac = await setUp();
    const { core } = mac;
    const thread = await mac.makes();
    await core.ended(mac.first(thread));
    const [{ path }] = await mac.tasks();
    const [{ id }] = mac.changes(thread);
    const rest = async ({ text, next }) => {
      for (let part; next !== undefined; next = part.next) text += (part = await core.fetch(id, next)).text;
      return text;
    };
    writeFileSync(join(path, "big.txt"), "old\n".repeat(80_000));
    const older = await core.fetch(id);
    writeFileSync(join(path, "big.txt"), "new\n".repeat(80_000));
    const newer = await core.fetch(id);
    const [first, second] = [await rest(older), await rest(newer)];
    assert.deepEqual([first.split("+old").length, first.includes("+new")], [80_001, false]);
    assert.deepEqual([second.split("+new").length, second.includes("+old")], [80_001, false]);
    assert.match((await core.fetch(id, 400_000)).error, /Open them again/);
    const other = await mac.makes();
    await core.ended(mac.first(other));
    const { next } = await core.fetch(id);
    assert.match((await core.fetch(mac.changes(other)[0].id, next)).error, /Open them again/);
  });

  test("neither his Stop nor his words wait until a run's changes are counted, and a helper that goes meanwhile counts them later", async () => {
    const mac = await setUp();
    const flag = join(mac.root, "slow");
    const real = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    writeFileSync(join(mac.home, ".local", "bin", "git"), `#!/bin/sh\ncase "$*" in *--intent-to-add*) [ -e "${flag}" ] && touch "${flag}.now" && sleep 15;; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
    const { core } = mac;
    const thread = mac.thread(APPROVAL);
    const request = await core.wait("its request", () => core.requests().find(({ run }) => run === mac.first(thread)));
    writeFileSync(flag, "");
    core.change({ op: "request.answer", request: request.id, yes: true });
    await core.wait("it is counted", () => existsSync(`${flag}.now`));
    const from = Date.now();
    mac.send(thread, `${LONG} One more thing.`);
    await core.wait("Codex has his words", () => mac.times("One more thing.") === 1);
    assert.ok(Date.now() - from < 8_000);
    assert.equal(core.runs(thread).length, 1);
    core.change({ op: "run.stop", run: mac.first(thread) });
    assert.equal((await core.ended(mac.first(thread))).state, "stopped");
    rmSync(flag);
    await core.wait("its changes", () => mac.changes(thread)[0]);

    // How his tests went is still told when the helper goes before it has looked again.
    const [{ threadId }] = await mac.tasks();
    await mac.tests(`touch "${flag}"; exit 3`);
    const { runId } = await mac.helper.ok("checks.run", { threadId, scope: "all" });
    await mac.helper.event("checks.finished", (event) => event.runId === runId, 60_000);
    await mac.kill();
    assert.equal(mac.changes(thread)[0].title, "1 file changed · Not tested");
    rmSync(flag);
    await mac.start();
    await later("how his tests went", () => mac.changes(thread)[0].title === "1 file changed · Tests failed");
  });

  test("a stopped run still says what it changed", async () => {
    const mac = await setUp();
    const { core } = mac;
    const thread = mac.thread(LONG);
    await mac.working(thread);
    await sleep(500);
    const [{ path }] = await mac.tasks();
    writeFileSync(join(path, "half.txt"), "half\n");
    core.change({ op: "run.stop", run: mac.first(thread) });
    assert.equal((await core.ended(mac.first(thread))).state, "stopped");
    const result = await core.wait("its changes", () => mac.changes(thread)[0]);
    assert.match((await core.fetch(result.id)).text, /half\.txt/);

    // Codex never said all that the stopped turn used, so no later total has it.
    mac.send(thread, SIMPLE);
    const next = await core.ended(core.runs(thread)[1].id);
    assert.deepEqual({ state: next.state, usage: next.usage }, { state: "done", usage: undefined });
  });

  test("results that are lost, or whose helper is killed over them, arrive once", async () => {
    const mac = await setUp();
    const { core } = mac;
    const lost = loseOne(mac, ({ type, reports }) => type === "runner.report" && reports.some(({ type }) => type === "result"));
    const thread = await mac.makes();
    assert.equal((await later("its end", () => core.runs(thread)[0].ended_at && core.runs(thread)[0])).state, "done");
    assert.ok(lost());
    assert.equal(mac.changes(thread).length, 1);
    assert.equal(core.log(thread).filter(({ type }) => type === "result").length, 1);
    assert.equal(core.runs(thread)[0].usage.input, 45_221);

    // Nor does the news of his tests go missing. Tests that a crash cut off say nothing.
    const [{ threadId }] = await mac.tasks();
    await mac.tests("sleep 300");
    await mac.helper.ok("checks.run", { threadId, scope: "all" });
    await mac.kill();
    await mac.start();
    assert.equal(mac.changes(thread)[0].title, "1 file changed · Not tested");
    await mac.tests("true");
    const again = loseOne(mac, ({ type, reports }) => type === "runner.report" && reports.some(({ type }) => type === "result"));
    await mac.helper.ok("checks.run", { threadId, scope: "all" });
    await later("how his tests went", () => mac.changes(thread)[0].title === "1 file changed · Tests passed");
    assert.ok(again());
    assert.equal(core.log(thread).filter(({ type }) => type === "result").length, 1);
    assert.equal(mac.begun().length, 1, "Codex isn't asked again");
  });

  test("the agents that a run's agent starts are steps of it, and its tokens aren't told without theirs", async () => {
    const mac = await setUp({ tools: ["delegate_task"] });
    const { core } = mac;
    const thread = mac.thread(APPROVAL);
    const request = await mac.request();
    const tools = await agentTools(mac);
    assert.ok((await tools.call("delegate_task", { task: LONG, mode: "async", target: { options: { remySandbox: "workspaceWrite" } } })).result);
    await core.wait("it is told", () => mac.steps(thread).some((step) => step.startsWith("Started a helper")));
    core.change({ op: "request.answer", request: request.id, yes: true });
    await sleep(2_000);
    assert.equal(core.runs(thread)[0].state, "running", "it goes on while a helper works");
    core.change({ op: "run.stop", run: mac.first(thread) });
    assert.equal((await core.ended(mac.first(thread))).state, "stopped");
    assert.equal(mac.steps(thread).filter((step) => step.startsWith("Started a helper")).length, 1);
    await core.wait("its changes", () => mac.changes(thread)[0]);
    assert.equal(core.runs(thread)[0].usage, undefined);
  });

  test("a deleted thread's folder goes, unless something in it is only there", async () => {
    const mac = await setUp();
    const { core } = mac;
    const clean = mac.thread(SIMPLE);
    await core.ended(mac.first(clean));
    const kept = mac.thread(APPROVAL);
    core.change({ op: "request.answer", request: (await mac.request()).id, yes: true });
    await core.ended(mac.first(kept));
    assert.equal(mac.trees().length, 2);
    core.change({ op: "thread.delete", thread: clean });
    await core.wait("its folder is gone", () => mac.trees().length === 1);
    await core.wait("so is its task", () => core.heard.filter(({ type }) => type === "runner.accept").length === 4);
    core.change({ op: "thread.delete", thread: kept });
    await core.wait("it is refused", () => core.heard.some(({ type, error }) => type === "runner.accept" && error));
    assert.equal(mac.trees().length, 1);
    assert.equal((await mac.tasks()).length, 1);
  });

  test("the model sees his pictures, any other file is there by its path, and what he removes goes from this Mac", async () => {
    const mac = await setUp();
    const { core } = mac;
    const [shot, more, pdf] = [picture(), picture(), Buffer.concat([Buffer.from("%PDF-1.7\0"), randomBytes(PART * 2)])];
    const first = mac.put("shot.png", shot);
    const thread = mac.thread(LONG, { files: [first, mac.put("Plans: final.pdf", pdf)] });
    await mac.working(thread);
    const paths = pathsIn(mac.given()[0]);
    assert.deepEqual(paths.map((path) => readFileSync(path)), [shot, pdf]);
    assert.deepEqual(mac.pictures(), [[shot]]);
    await sleep(500);
    mac.send(thread, "[refused] Then this.");
    core.change({ op: "thread.send", thread, text: "[read] [last] And this.", files: [mac.put("more.png", more)] });
    mac.send(thread, "At last.");
    assert.equal((await core.ended(mac.first(thread))).state, "done");
    assert.equal(core.runs(thread).length, 1);
    const [with_] = mac.pictures().slice(1).filter((pictures) => pictures.length > 0);
    assert.deepEqual(with_, [more]);
    const order = ["And this.", "At last."].map((text) => mac.given().findIndex((given) => given.includes(text)));
    assert.ok(order[0] > 0 && order[0] < order[1], "he is heard in the order he spoke");
    const [{ path }] = await mac.tasks();
    assert.equal(git(path, "status", "--porcelain").trim(), "", "none of it is in the project");
    assert.deepEqual(mac.copies().map(({ length }) => length), [3, 2]);

    core.change({ op: "file.delete", file: first });
    await core.wait("its copies to go", () => mac.copies().flat().length === 3);
    assert.ok(!existsSync(paths[0]));
    core.change({ op: "thread.delete", thread });
    await core.wait("the rest to go", () => mac.copies().flat().length === 0);
  });

  test("removing pictures, now and on reconnect, takes only their copies and hard links", async () => {
    const mac = await setUp();
    const { core } = mac;
    const shots = [picture(), picture()];
    const files = shots.map((shot, i) => mac.put(`shot${i}.png`, shot));
    const thread = mac.thread(SIMPLE, { files });
    assert.equal((await core.ended(mac.first(thread))).state, "done");
    const paths = pathsIn(mac.given()[0]);
    const shown = join(mac.base, "userdata", "attachments");
    const links = mac.copies()[1];
    const pictures = files.map((id, i) => {
      const suffix = `-${id.slice(4)}.png`;
      const link = join(shown, links.find((name) => name.endsWith(suffix)));
      const other = join(shown, "else" + suffix);
      writeFileSync(other, shots[i], { flag: "wx" });
      const extra = join(shown, "second" + suffix);
      linkSync(paths[i], extra);
      return { link, other, extra };
    });
    const partial = join(paths[0], "..", "..", files[0] + ".15.2");
    const note = join(paths[0], "..", "..", files[0] + ".notes");
    const sidecar = join(paths[0], "..", ".DS_Store");
    writeFileSync(sidecar, "keep");
    linkSync(paths[0], partial);
    writeFileSync(note, "keep");

    mac.swift.lose = ({ type }) => type === "runner.accept";
    core.change({ op: "file.delete", file: files[0] });
    await core.wait("the first copy to go", () => !existsSync(paths[0]) && !existsSync(partial));
    assert.ok(!existsSync(pictures[0].link) && !existsSync(pictures[0].extra));
    assert.equal(readFileSync(sidecar, "utf8"), "keep");
    assert.equal(readFileSync(note, "utf8"), "keep");
    assert.deepEqual(readFileSync(pictures[0].other), shots[0]);
    assert.deepEqual(readFileSync(pictures[1].link), shots[1]);

    await core.down();
    core.change({ op: "file.delete", file: files[1] });
    mac.swift.lose = () => false;
    await core.listen();
    const orders = await core.wait("both removals on reconnect", () => mac.swift.down.find(({ type, commands }) => type === "runner.ready" && commands.filter(({ op }) => op === "forget").length === 2));
    for (const { command, op } of orders.commands) {
      if (op !== "forget") continue;
      const reply = await core.wait("the Mac confirms removal", () => core.heard.find((frame) => frame.type === "runner.accept" && frame.command === command));
      assert.equal(reply.error, undefined);
    }
    assert.equal(readFileSync(sidecar, "utf8"), "keep");
    for (const [i, { link, other, extra }] of pictures.entries()) {
      assert.ok(!existsSync(paths[i]) && !existsSync(link) && !existsSync(extra));
      assert.deepEqual(readFileSync(other), shots[i]);
    }
  });

  test("an explicit removal error keeps the same order for reconnect, without blocking an ordinary file", async () => {
    const mac = await setUp();
    const { core } = mac;
    const shot = picture();
    const photo = mac.put("shot.png", shot);
    const pdf = mac.put("plan.pdf", Buffer.from("%PDF-1.7"));
    const thread = mac.thread(SIMPLE, { files: [photo, pdf] });
    assert.equal((await core.ended(mac.first(thread))).state, "done");
    const [copy, plan] = pathsIn(mac.given()[0]);
    const shown = join(mac.base, "userdata", "attachments");
    const [link] = mac.copies()[1];
    const sidecar = join(copy, "..", "keep.txt");
    writeFileSync(sidecar, "keep");
    const partial = join(copy, "..", "..", photo + ".15.2");
    linkSync(copy, partial);

    let key;
    renameSync(shown, shown + ".away");
    try {
      writeFileSync(shown, "unavailable", { flag: "wx" });
      core.change({ op: "file.delete", file: photo });
      const order = core.orders().find(({ command }) => command.op === "forget" && command.files.includes(photo));
      key = order.command.command;
      await core.wait("a reported failure", () => core.heard.some((frame) => frame.type === "runner.accept" && frame.command === key && frame.error));
      assert.ok(core.orders().some(({ n }) => n === order.n));
      assert.deepEqual(readFileSync(copy), shot);
      assert.ok(!existsSync(partial));
      core.change({ op: "file.delete", file: pdf });
      await core.wait("the PDF to go", () => !existsSync(plan));
      assert.equal(mac.swift.down.filter((frame) => frame.type === "runner.command" && frame.command.command === key).length, 1);
      await core.down();
    } finally {
      rmSync(shown, { force: true });
      renameSync(shown + ".away", shown);
    }
    await core.listen();
    await core.wait("the same removal to succeed", () => !core.orders().some(({ command }) => command.op === "forget"));
    assert.ok(mac.swift.down.some((frame) => frame.type === "runner.ready" && frame.commands.some((order) => order.command === key)));
    assert.ok(core.heard.some((frame) => frame.type === "runner.accept" && frame.command === key && !frame.error));
    assert.ok(!existsSync(copy) && !existsSync(join(shown, link)));
    assert.equal(readFileSync(sidecar, "utf8"), "keep");
  });

  test("a renamed picture is still the one linked to its task", async () => {
    const mac = await setUp();
    const { core } = mac;
    const bytes = picture();
    const file = mac.put("shot.png", bytes);
    const thread = mac.thread(SIMPLE, { files: [file] });
    assert.equal((await core.ended(mac.first(thread))).state, "done");
    const [copy] = pathsIn(mac.given()[0]);
    const moved = join(copy, "..", "renamed.png");
    const sidecar = join(copy, "..", ".DS_Store");
    const other = join(copy, "..", "other.png");
    const shown = join(mac.base, "userdata", "attachments", mac.copies()[1][0]);
    assert.deepEqual(readFileSync(shown), bytes);
    renameSync(copy, moved);
    writeFileSync(sidecar, "keep");
    writeFileSync(other, bytes);

    core.change({ op: "file.delete", file });
    await core.wait("the removal to be confirmed", () => !core.orders().some(({ command }) => command.op === "forget"));
    assert.ok(!existsSync(moved) && !existsSync(shown));
    assert.equal(readFileSync(sidecar, "utf8"), "keep");
    assert.deepEqual(readFileSync(other), bytes);
  });

  test("a broken event log does not hide the copies, but missing proof waits for reconnect", async () => {
    const mac = await setUp();
    const { core } = mac;
    const pdf = Buffer.from("%PDF-1.7");
    const files = [mac.put("plan.pdf", pdf), mac.put("shot.png", picture()), mac.put("later.pdf", pdf), mac.put("gone.pdf", pdf)];
    const thread = mac.thread(SIMPLE, { files });
    const run = mac.first(thread);
    assert.equal((await core.ended(run)).state, "done");
    const [plan, photo, later, gone] = pathsIn(mac.given()[0]);
    const folder = join(mac.base, "harness", "runs", run);
    const log = join(folder, "events.jsonl");
    const record = join(folder, "run.json");
    await mac.kill();
    renameSync(log, log + ".away");
    mkdirSync(log);
    assert.deepEqual(readFileSync(plan), pdf);
    assert.ok(existsSync(photo));
    const moved = join(photo, "..", "renamed.png");
    renameSync(photo, moved);
    writeFileSync(join(photo, "..", ".DS_Store"), "keep");
    rmSync(join(mac.base, "userdata", "attachments", mac.copies()[1][0]));
    await mac.start();
    await core.wait("the new helper to connect", () => mac.swift.down.some(({ type }) => type === "runner.ready"));

    const remove = (file) => {
      core.change({ op: "file.delete", file });
      return core.orders().find(({ command }) => command.op === "forget" && command.files.includes(file)).command.command;
    };
    const reply = (key) => core.wait("the removal reply", () => core.heard.find((frame) => frame.type === "runner.accept" && frame.command === key));
    assert.equal((await reply(remove(files[0]))).error, undefined);
    assert.equal((await reply(remove(files[1]))).error, undefined);
    assert.ok(!existsSync(plan) && !existsSync(photo) && !existsSync(moved));
    const saved = JSON.parse(readFileSync(record, "utf8"));
    assert.ok(!saved.localCopies[files[0]] && !saved.localCopies[files[1]] && saved.localCopies[files[2]]);

    renameSync(record, record + ".away");
    rmSync(gone);
    assert.equal((await reply(remove(files[3]))).error, undefined);
    const key = remove(files[2]);
    assert.ok((await reply(key)).error);
    assert.deepEqual(readFileSync(later), pdf);
    assert.ok(core.orders().some(({ command }) => command.command === key));
    await core.down();
    renameSync(record + ".away", record);
    await core.listen();
    await core.wait("the restored record to allow removal", () => core.heard.some((frame) => frame.type === "runner.accept" && frame.command === key && !frame.error));
    assert.ok(!existsSync(later));
    assert.ok(!core.orders().some(({ command }) => command.op === "forget"));
  });

  test("a lost reply and a helper restart never make a replacement a task copy", async () => {
    const mac = await setUp();
    const { core } = mac;
    const bytes = picture();
    const file = mac.put("shot.png", bytes);
    const thread = mac.thread(SIMPLE, { files: [file] });
    const run = mac.first(thread);
    assert.equal((await core.ended(run)).state, "done");
    const [copy] = pathsIn(mac.given()[0]);
    const moved = join(copy, "..", "renamed.png");
    const sidecar = join(copy, "..", ".DS_Store");
    const shown = join(mac.base, "userdata", "attachments", mac.copies()[1][0]);
    const record = join(mac.base, "harness", "runs", run, "run.json");
    const proved = () => Boolean(JSON.parse(readFileSync(record, "utf8")).localCopies?.[file]);
    assert.ok(proved());
    assert.ok(!JSON.stringify(mac.swift.up).includes("localCopies"));
    renameSync(copy, moved);
    writeFileSync(sidecar, "keep");
    writeFileSync(copy, bytes, { flag: "wx" });

    let lost;
    mac.swift.lose = (frame) => {
      if (frame.type !== "runner.accept") return false;
      lost = frame;
      return true;
    };
    core.change({ op: "file.delete", file });
    const order = core.orders().find(({ command }) => command.op === "forget");
    await core.wait("the dropped confirmation", () => lost?.command === order.command.command);
    assert.equal(lost.error, undefined);
    assert.ok(!existsSync(moved) && !existsSync(shown) && !proved());
    assert.deepEqual(readFileSync(copy), bytes);
    await mac.kill();
    await mac.start();
    const key = order.command.command;
    await core.wait("an unconfirmed replay", () => core.heard.some((frame) => frame.type === "runner.accept" && frame.command === key && frame.error));
    assert.ok(mac.swift.down.some((frame) => frame.type === "runner.ready" && frame.commands.some((one) => one.command === key)));
    assert.ok(core.orders().some(({ n }) => n === order.n));
    assert.deepEqual(readFileSync(copy), bytes);
    assert.equal(readFileSync(sidecar, "utf8"), "keep");
    assert.ok(!proved());
    assert.equal((await core.ended(mac.first(mac.thread(SIMPLE)))).state, "done");
    assert.ok(!mac.swift.down.some((frame) => frame.type === "runner.command" && frame.command.command === key));
    await core.down();
    renameSync(copy, join(mac.base, "kept.png"));
    await core.listen();
    await core.wait("verified absence to settle the same order", () => !core.orders().some(({ n }) => n === order.n));
    assert.deepEqual(readFileSync(join(mac.base, "kept.png")), bytes);
  });

  test("restart preserves edits, legacy copies, numeric neighbors and ambiguous source links", async () => {
    const mac = await setUp();
    const { core } = mac;
    const pdf = Buffer.from("%PDF-1.7");
    const files = ["legacy.pdf", "edit.pdf", "alias.pdf", "other.pdf", "standalone.pdf"].map((name) => mac.put(name, pdf));
    const run = mac.first(mac.thread(SIMPLE, { files }));
    assert.equal((await core.ended(run)).state, "done");
    const [legacy, edited, source, other, standalone] = pathsIn(mac.given()[0]);
    const record = join(mac.base, "harness", "runs", run, "run.json");
    const saved = () => JSON.parse(readFileSync(record, "utf8"));
    await mac.kill();
    const old = saved();
    assert.ok(files.every((id) => old.localCopies[id]));
    delete old.localCopies[files[0]];
    writeFileSync(record, JSON.stringify(old));
    writeFileSync(edited, "%PDF-1.6");
    const alias = join(source, "..", "moved.pdf");
    linkSync(source, alias);
    const independent = join(other, "..", "..", files[3] + ".15.2");
    writeFileSync(independent, pdf, { flag: "wx" });
    const replaced = join(mac.base, "moved.pdf");
    renameSync(other, replaced);
    writeFileSync(other, pdf, { flag: "wx" });
    await mac.start();
    await core.wait("the helper to reconnect", () => mac.swift.down.some(({ type }) => type === "runner.ready"));
    assert.ok(!saved().localCopies[files[1]] && !saved().localCopies[files[3]]);
    for (const [i, file] of files.entries()) {
      core.change({ op: "file.delete", file });
      const order = core.orders().find(({ command }) => command.op === "forget" && command.files.includes(file));
      const answer = await core.wait("the removal outcome", () => core.heard.find((frame) => frame.type === "runner.accept" && frame.command === order.command.command));
      assert.equal(Boolean(answer.error), i !== 4);
      assert.equal(core.orders().some(({ n }) => n === order.n), i !== 4);
    }
    assert.ok(!existsSync(standalone));
    assert.deepEqual(Object.keys(saved().localCopies), [files[2]]);
    for (const path of [legacy, source, alias, other, independent, replaced]) assert.deepEqual(readFileSync(path), pdf);
    assert.equal(readFileSync(edited, "utf8"), "%PDF-1.6");
    await core.down();
    rmSync(alias);
    await core.listen();
    await core.wait("the sole remaining verified source to go", () => !existsSync(source) && !saved().localCopies);
    assert.equal(readFileSync(edited, "utf8"), "%PDF-1.6");
    for (const path of [legacy, other, independent, replaced]) assert.deepEqual(readFileSync(path), pdf);
  });

  test("a run waits for a file through a lost link and a killed helper, and his Stop doesn't wait for it", async () => {
    const mac = await setUp();
    const { core } = mac;
    const lose = ({ type }) => type === "runner.file";
    mac.swift.lose = lose;
    const reads = () => core.heard.filter(({ type }) => type === "runner.read").length;
    const bytes = randomBytes(PART * 2 + 7);
    const thread = mac.thread(SIMPLE, { files: [mac.put("big.bin", bytes)] });
    await core.wait("it asks for the file", () => reads() > 0);
    const stopped = mac.thread(SIMPLE, { files: [mac.put("other.bin", bytes)] });
    await core.wait("it asks for the other", () => reads() > 1);
    core.change({ op: "run.stop", run: mac.first(stopped) });
    assert.equal((await core.ended(mac.first(stopped))).state, "stopped");
    await core.down();
    await core.listen();
    const before = reads();
    await core.wait("it asks again", () => reads() > before);
    assert.equal(mac.given().length, 0);
    await mac.kill();
    await mac.start();
    assert.equal((await core.ended(mac.first(thread))).state, "done");
    assert.equal(mac.given().length, 1);
    assert.deepEqual(readFileSync(pathsIn(mac.given()[0])[0]), bytes);
  });

  test("a file that was still on its way when Remy closed goes along once he goes on", async () => {
    const mac = await managedMac();
    const { core } = mac;
    const thread = mac.thread(LONG);
    await mac.working(thread);
    mac.swift.lose = ({ type }) => type === "runner.file";
    const shot = picture();
    core.change({ op: "thread.send", thread, text: "Look at this.", files: [mac.put("shot.png", shot)] });
    await core.wait("it asks for the file", () => core.heard.some(({ type }) => type === "runner.read"));
    await mac.quit();
    await mac.start();
    assert.equal((await core.ended(mac.first(thread))).state, "stopped");
    assert.equal(mac.pictures().flat().length, 0);
    await retryWaiting(mac, thread, /Look at this\./, SIMPLE);
    assert.deepEqual(mac.pictures().flat(), [shot]);
    assert.equal(mac.times("Look at this."), 1);
  });

  test("the bot's instructions go ahead of his words, once", async () => {
    const mac = await setUp();
    const { core } = mac;
    const agent = core.change({ op: "agent.create", agent: { name: "Coder", instructions: "Keep it short.", tools: ["code"] } }).made;
    const thread = mac.thread(SIMPLE, { agent });
    await core.ended(mac.first(thread));
    mac.send(thread, `${SIMPLE} Again.`);
    await core.ended(core.runs(thread)[1].id);
    const [first, second] = mac.given();
    assert.match(first, /Keep it short\./);
    assert.doesNotMatch(second, /Keep it short\./);
    const { threads: [{ threadId }] } = await mac.helper.ok("thread.list", {});
    const { items } = await mac.helper.ok("thread.read", { threadId });
    assert.ok(items.every(({ text }) => !text?.includes("Keep it short.")), "the note isn't shown as his");
  });

  test("a run's files say what it is before the Brain hears that it was taken", async () => {
    const mac = await setUp();
    const { core } = mac;
    const seen = [];
    mac.swift.lose = (frame) => {
      if (frame.type === "runner.accept") seen.push(readdirSync(join(mac.base, "harness", "runs")).map((name) => JSON.parse(readFileSync(join(mac.base, "harness", "runs", name, "run.json"), "utf8")).spec.prompt));
      return false;
    };
    const thread = mac.thread(SIMPLE);
    await core.ended(mac.first(thread));
    assert.deepEqual(seen, [[SIMPLE]]);
  });
});

describe("publishing what a run did", { skip, timeout: 900_000 }, () => {
  const NOTHING = { branches: [], opened: 0 };
  const detail = ({ details }, label) => details.find((one) => one.label === label)?.value;
  const asked = (core, thread) => core.log(thread).filter(({ type, state }) => type === "request" && state === "open").length;
  const answer = ({ core }, { id }, yes) => core.change({ op: "request.answer", request: id, yes });

  test("one yes publishes the commit it names, and the pull request shows in the run's thread", async () => {
    const mac = await setUp({ hub: true });
    const { core } = mac;
    const thread = await mac.makes();
    const other = mac.thread(SIMPLE);
    const question = await mac.asks(thread);
    const [task] = (await mac.tasks()).filter(({ branch }) => branch === core.get("thread", thread).workspace.branch);
    const commit = git(task.path, "rev-parse", "HEAD");
    assert.deepEqual({ kind: question.kind, title: question.title, yes: question.yes }, { kind: "approval", title: "Publish this and open a pull request?", yes: "Publish" });
    assert.equal(detail(question, "Repository"), `${mac.server.host}/someone/thing`);
    assert.equal(detail(question, "Branch"), `${task.branch} into main`);
    assert.ok(detail(question, "Commit").startsWith(`${commit} [replay:tool_call_read_only_on_request] Create`));
    assert.match(detail(question, "Changes"), /^1 file, 1 line added, 0 removed\nNot tested\n\n\.codex-probe-write-action\.txt \(added\)$/);
    assert.equal(core.runs(thread)[0].state, "needs_you");
    assert.equal(mac.changes(thread).length, 1, "he can read the diff before he answers");
    assert.deepEqual(mac.out(), NOTHING);

    writeFileSync(join(task.path, "later.txt"), "later\n");
    answer(mac, question, true);
    assert.equal((await core.ended(mac.first(thread))).state, "done");
    assert.deepEqual(mac.out(), { branches: [task.branch], opened: 1 });
    assert.equal(git(mac.bare, "rev-parse", task.branch), commit);
    assert.deepEqual(mac.pulls(thread).map(({ run, title, url, pull_request }) => ({ run, title, url, pull_request })), [
      { run: mac.first(thread), title: detail(question, "Pull request").replace(/ \(new\)$/, ""), url: "https://github.com/someone/thing/pull/1", pull_request: { state: "open", head: commit } },
    ]);
    assert.equal(asked(core, thread), 2, "Codex's own and this one");
    await core.ended(mac.first(other));
    assert.deepEqual(mac.pulls(other), []);
    assert.equal(mac.begun().length, 2, "Codex has no part in it");

    // What came later needs a yes of its own.
    mac.send(thread, SIMPLE);
    const more = await mac.asks(thread, question);
    assert.equal(more.title, "Add this to pull request #1?");
    assert.equal(git(mac.bare, "rev-parse", task.branch), commit);
    answer(mac, more, false);
    assert.equal((await core.ended(core.runs(thread)[1].id)).state, "done");
    assert.equal(git(mac.bare, "rev-parse", task.branch), commit);
    assert.deepEqual(mac.out(), { branches: [task.branch], opened: 1 });
  });

  test("nothing is asked, committed or sent when it is off, can only be read, changed nothing or GitHub isn't connected", async () => {
    const off = await setUp({ hub: true, publish: false });
    const quiet = await off.makes();
    assert.equal((await off.core.ended(off.first(quiet))).state, "done");
    const [{ path }] = await off.tasks();
    assert.equal(git(path, "log", "--format=%s"), "first");
    assert.deepEqual(off.helper.events("github.needed"), []);
    assert.deepEqual(off.out(), NOTHING);
    assert.equal(off.hub.reads, 0);

    const mac = await setUp({ hub: true });
    const { core } = mac;
    const unchanged = mac.thread(SIMPLE);
    assert.equal((await core.ended(mac.first(unchanged))).state, "done");
    mac.access = () => ({ detail: "Connect GitHub to do this." });
    const thread = await mac.makes();
    assert.equal((await core.ended(mac.first(thread))).state, "done", "the work itself went well");
    assert.ok(mac.steps(thread).includes("Remy couldn't ask you to publish this. Connect GitHub to do this.: failed"), mac.steps(thread).join("\n"));
    const task = (await mac.tasks()).find(({ branch }) => branch === core.get("thread", thread).workspace.branch);
    assert.equal(git(task.path, "log", "--format=%s"), "first");
    mac.access = () => ({ token: "stand-in-token" });
    core.change({ op: "thread.update", thread, set: { read_only: true } });
    mac.send(thread, SIMPLE);
    assert.equal((await core.ended(core.runs(thread)[1].id)).state, "done");
    assert.deepEqual(core.requests(), []);
    assert.deepEqual(mac.out(), NOTHING);

    // Once it is connected, the next turn asks.
    core.change({ op: "thread.update", thread, set: { read_only: null } });
    mac.send(thread, SIMPLE);
    answer(mac, await mac.asks(thread), true);
    assert.equal((await core.ended(core.runs(thread)[2].id)).state, "done");
    assert.equal(mac.pulls(thread).length, 1);
  });

  test("a no or a Stop publishes nothing, whenever it comes", async () => {
    const mac = await setUp({ hub: true });
    const { core } = mac;
    const refused = await mac.makes();
    answer(mac, await mac.asks(refused), false);
    assert.equal((await core.ended(mac.first(refused))).state, "done");
    await steady(() => core.requests());

    const stopped = await mac.makes();
    const question = await mac.asks(stopped);
    core.change({ op: "run.stop", run: mac.first(stopped) });
    assert.equal((await core.ended(mac.first(stopped))).state, "stopped");
    assert.equal(core.get("request", question.id).state, "canceled");

    // After his yes, before anything has gone out.
    const late = await mac.makes();
    const agreed = await mac.asks(late);
    let looked, go;
    const held = new Promise((done) => (go = done));
    mac.server.api = async (...call) => {
      looked = true;
      await held;
      return mac.hub.api(...call);
    };
    answer(mac, agreed, true);
    await core.wait("it looks at GitHub", () => looked);
    core.change({ op: "run.stop", run: mac.first(late) });
    assert.equal((await core.ended(mac.first(late))).state, "stopped");
    go();
    await steady(() => mac.out());
    assert.deepEqual(mac.out(), NOTHING);
    assert.deepEqual([refused, stopped, late].flatMap(mac.pulls), []);
  });

  test("a question for work that isn't what is there any more is withdrawn, and an old yes counts for nothing", async () => {
    const mac = await setUp({ hub: true });
    const { core } = mac;
    const thread = await mac.makes();
    const first = await mac.asks(thread);
    const [{ threadId, path, branch }] = await mac.tasks();

    // His words go on in the same run.
    writeFileSync(join(path, "more.txt"), "more\n");
    mac.send(thread, SIMPLE);
    const second = await mac.asks(thread, first);
    assert.equal(core.get("request", first.id).state, "canceled");
    assert.equal(core.runs(thread).length, 1);
    assert.notEqual(detail(second, "Commit"), detail(first, "Commit"));
    assert.match(detail(second, "Changes"), /more\.txt \(added\)/);
    assert.throws(() => answer(mac, first, true));

    // So do his own changes, once Remy sees them, and his own commit.
    writeFileSync(join(path, "hand.txt"), "by hand\n");
    await core.fetch(mac.changes(thread)[0].id);
    const third = await mac.asks(thread, second);
    assert.match(detail(third, "Changes"), /hand\.txt \(added\)/);
    writeFileSync(join(path, "hand.txt"), "by hand again\n");
    await mac.helper.ok("changes.commit", { threadId, message: "Mine" });
    const fourth = await mac.asks(thread, third);
    assert.match(detail(fourth, "Commit"), /Mine, by Test Person/);
    assert.deepEqual(mac.out(), NOTHING);

    // A pull request he opened himself needs no yes any more.
    await mac.helper.ok("changes.push", { threadId });
    const fifth = await mac.asks(thread, fourth);
    await mac.helper.ok("pr.open", { threadId, title: "My own title", body: "" });
    assert.equal((await core.ended(mac.first(thread))).state, "done");
    assert.equal(core.get("request", fifth.id).state, "canceled");
    assert.deepEqual(mac.pulls(thread).map(({ title }) => title), ["My own title"]);
    assert.deepEqual(mac.out(), { branches: [branch], opened: 1 });

    // Turned off while he is asked.
    const last = await mac.makes();
    const question = await mac.asks(last);
    await mac.helper.ok("runner.connect", { name: "Studio Mac", folders: [mac.opened] });
    assert.equal((await core.ended(mac.first(last))).state, "done");
    assert.equal(core.get("request", question.id).state, "canceled");
    assert.equal(mac.out().opened, 1);
  });

  test("a yes publishes nothing while what is there can't be read, and he can be asked again", async () => {
    const mac = await setUp({ hub: true });
    const { core } = mac;
    const thread = await mac.makes();
    const question = await mac.asks(thread);
    const [{ path }] = await mac.tasks();
    const index = git(path, "rev-parse", "--path-format=absolute", "--git-path", "index");
    const whole = readFileSync(index);
    writeFileSync(index, "not an index");
    await mac.kill();
    await mac.start();
    await core.online();
    await core.wait("it says so", () => mac.steps(thread).some((step) => /couldn't check whether this question/.test(step)));
    assert.deepEqual(core.requests().map(({ id }) => id), [question.id]);
    answer(mac, question, true);
    const run = await core.ended(mac.first(thread));
    assert.equal(run.state, "failed");
    assert.match(JSON.stringify(run), /couldn't check whether the changes and tests/);
    assert.deepEqual(mac.out(), NOTHING);

    writeFileSync(index, whole);
    mac.send(thread, SIMPLE);
    answer(mac, await mac.asks(thread, question), true);
    assert.equal((await core.ended(core.runs(thread)[1].id)).state, "done");
    assert.equal(mac.pulls(thread).length, 1);
  });

  test("the question and his yes last through lost links and killed helpers, and it is published once", async () => {
    const mac = await setUp({ hub: true });
    const { core } = mac;
    const thread = await mac.makes();
    const question = await mac.asks(thread);
    const [{ branch, path }] = await mac.tasks();
    const commit = git(path, "rev-parse", "HEAD");
    await core.down();
    await core.listen();
    await core.online();
    await mac.kill();
    await mac.start();
    await core.online();
    await steady(() => core.requests());
    assert.deepEqual(core.requests().map(({ id }) => id), [question.id], "it is the same one");

    // He says yes while the helper is gone. The next one is killed right after the pull request was opened, and never hears so.
    await mac.kill();
    answer(mac, question, true);
    let posts = 0;
    mac.server.api = async (...call) => {
      const reply = await mac.hub.api(...call);
      if (call[0] === "POST" && call[1].endsWith("/pulls") && ++posts === 1) {
        mac.helper.child.kill("SIGKILL");
        await mac.helper.exited;
      }
      return reply;
    };
    await mac.start();
    await core.wait("it was opened", () => posts === 1);
    await mac.kill();
    assert.equal(mac.pulls(thread).length, 0);
    await mac.start();
    assert.equal((await core.ended(mac.first(thread))).state, "done");
    assert.deepEqual(mac.out(), { branches: [branch], opened: 1 });
    assert.deepEqual(mac.pulls(thread).map(({ url, pull_request }) => ({ url, head: pull_request.head })), [{ url: "https://github.com/someone/thing/pull/1", head: commit }]);
    assert.equal(asked(core, thread), 2);
    assert.equal(mac.begun().length, 1, "Codex isn't asked again");
  });

  test("what can't be published after his yes fails with the reason, and the next message asks again", async () => {
    const mac = await setUp({ hub: true });
    const { core } = mac;
    const thread = await mac.makes();
    const question = await mac.asks(thread);
    const { branch } = core.get("thread", thread).workspace;
    mac.hub.refuse = [422, { message: "Validation Failed", errors: [{ message: "Something else" }] }];
    answer(mac, question, true);
    const { state, reason } = await core.ended(mac.first(thread));
    assert.equal(state, "failed");
    assert.match(reason, /is on GitHub, but its pull request isn't there yet\. GitHub refused this pull request/);
    assert.deepEqual(mac.pulls(thread), []);

    mac.hub.refuse = undefined;
    mac.send(thread, SIMPLE);
    answer(mac, await mac.asks(thread), true);
    assert.equal((await core.ended(core.runs(thread)[1].id)).state, "done");
    assert.deepEqual(mac.out().branches, [branch]);
    assert.equal(mac.pulls(thread).length, 1);
    assert.equal(mac.hub.pulls.length, 1);
  });
});

describe("merging a pull request from the Brain", { skip, timeout: 900_000 }, () => {
  const URL_1 = "https://github.com/someone/thing/pull/1";
  const detail = ({ details }, label) => details.find((one) => one.label === label)?.value;
  const answer = ({ core }, { id }, yes) => core.change({ op: "request.answer", request: id, yes });
  const puts = (mac) => mac.hub.calls.filter(([method]) => method === "PUT");
  /** A task that is done, with its pull request open and nothing asked about it. */
  const opened = async () => {
    const mac = await setUp({ hub: true, merge: true });
    const thread = await mac.makes();
    answer(mac, await mac.asks(thread), true);
    await mac.core.ended(mac.first(thread));
    await steady(() => mac.core.requests());
    assert.deepEqual([mac.core.requests().length, puts(mac).length], [0, 0], "publishing asks for no merge and is no yes to one");
    return { mac, core: mac.core, thread, merge: () => mac.core.change({ op: "pull.merge", thread, url: URL_1 }).made };
  };

  test("he asks to merge, and only his yes to the commit he is shown merges it, with the outcome in the task", async () => {
    const { mac, core, thread, merge } = await opened();
    const { head } = mac.pulls(thread)[0].pull_request;
    const run = merge();
    assert.equal(merge(), run, "a second press is the same merge");
    const question = await mac.request();
    assert.deepEqual([question.run, question.title, question.yes], [run, "Merge pull request #1 into main?", "Merge"]);
    assert.ok(detail(question, "Commit").startsWith(head));
    await steady(() => puts(mac));
    assert.equal(puts(mac).length, 0);
    answer(mac, question, true);
    assert.equal((await core.ended(run)).state, "done");
    assert.deepEqual(puts(mac).map(([, path, body]) => [path.split("/").slice(-3).join("/"), body.sha]), [["pulls/1/merge", head]]);
    assert.deepEqual(mac.pulls(thread).map(({ run, url, pull_request }) => [run, url, pull_request.state]), [[mac.first(thread), URL_1, "merged"]]);
    assert.ok(mac.steps(thread).includes("Merged into main"));
    assert.equal(core.get("thread", thread).state, "done");
    assert.equal(mac.begun().length, 1, "Codex has no part in it");
  });

  test("a commit pushed after the question, or a message in the task, merges nothing", async () => {
    const { mac, core, thread, merge } = await opened();
    const first = merge();
    const question = await mac.request();
    mac.hub.pulls[0].headRefOid = "b".repeat(40);
    answer(mac, question, true);
    const { state, reason } = await core.ended(first);
    assert.equal(state, "failed");
    assert.ok(reason, "it says why");
    await steady(() => core.requests());
    assert.equal(core.requests().length, 0, "and he isn't asked again by itself");
    const second = merge();
    const again = await mac.request();
    assert.ok(detail(again, "Commit").startsWith("b".repeat(40)));
    mac.send(thread, SIMPLE);
    assert.equal((await core.ended(second)).state, "stopped");
    assert.throws(() => answer(mac, again, true), /already answered/);
    await core.ended(core.runs(thread).at(-1).id);
    assert.equal(puts(mac).length, 0);
  });

  test("the question and his yes last through a lost link and a killed helper, and it is merged once", async () => {
    const { mac, core, thread, merge } = await opened();
    const run = merge();
    const question = await mac.request();
    await core.down();
    await core.listen();
    await core.online();
    await mac.kill();
    await mac.start();
    await core.online();
    await steady(() => core.requests());
    assert.deepEqual(core.requests().map(({ id }) => id), [question.id], "it is the same one");
    await mac.kill();
    answer(mac, question, true);
    let sent = 0;
    mac.server.api = async (...call) => {
      const reply = await mac.hub.api(...call);
      if (call[0] === "PUT" && ++sent === 1) {
        mac.helper.child.kill("SIGKILL");
        await mac.helper.exited;
      }
      return reply;
    };
    await mac.start();
    await core.wait("it was merged", () => sent === 1);
    await mac.kill();
    assert.equal(mac.pulls(thread)[0].pull_request.state, "open", "nobody heard of it");
    await mac.start();
    assert.equal((await core.ended(run)).state, "done");
    assert.deepEqual([sent, mac.pulls(thread).map(({ pull_request }) => pull_request.state)], [1, ["merged"]]);
  });

  test("nothing can be merged from a Mac whose app doesn't allow it, also when that changes after he asked", async () => {
    const { mac, core, thread, merge } = await opened();
    const run = merge();
    const question = await mac.request();
    await mac.kill();
    mac.merge = false;
    answer(mac, question, true);
    await mac.start();
    await core.online();
    assert.equal((await core.ended(run)).state, "failed");
    assert.equal(core.get("runner", "dev_test").merges, undefined);
    assert.throws(merge, /can't merge this from here/);
    assert.deepEqual([puts(mac).length, mac.pulls(thread)[0].pull_request.state], [0, "open"]);
  });
});
