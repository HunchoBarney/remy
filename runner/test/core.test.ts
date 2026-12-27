import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Codex } from "../src/codex.ts";
import { CoreWire } from "../src/core-wire.ts";
import type { Engine } from "../src/engine.ts";
import type { Command, Folder, FolderSpec, QuestionPart, RunEvent, RunSpec, Up } from "../src/protocol.ts";
import { coreBrain, hasCore } from "./core-brain.ts";
import { fix, git, env, setUp } from "./harness.ts";
import { Model } from "./model.ts";
import type { Step } from "./scripted.ts";

const skip = !hasCore && "the Brain's core isn't here: set REMY_BRAIN to a brain folder that has it, with its packages installed";
const say = (steps: Step[]) => JSON.stringify(steps);

async function withCore(t: Parameters<typeof setUp>[0], engine = "scripted") {
  const all = await setUp(t);
  const core = await coreBrain();
  t.after(() => core.down());
  const start = (change = {}) => all.start({ link: { url: core.url, token: () => "ticket" }, core: { engine }, ...change });
  return { ...all, core, start };
}

test("the Brain's own core starts a run, follows it, reads its changes and goes on in the same place", { skip }, async (t) => {
  const { remote, core, start } = await withCore(t);
  start();
  await core.online();
  const project = core.project();
  const thread = core.thread(project, say([fix, { text: "It adds now." }]));
  const [run] = core.runs(thread);
  const { state, reason } = await core.ended(run!.id);
  assert.deepEqual({ state, reason }, { state: "done", reason: "Did every step" });
  const { workspace } = core.get("thread", thread);
  assert.match(workspace.branch, /^remy\/[a-z0-9-]+-[0-9a-f]{6}$/);
  assert.equal(git(remote, "show", `${workspace.branch}:sum.js`), "exports.sum = (a, b) => a + b;");
  const log = core.log(thread);
  assert.ok(log.some((body) => body.type === "message" && body.from === "agent" && body.text === "It adds now."));
  assert.ok(log.some((body) => body.type === "step" && body.title === "Check: test" && body.state === "done"));
  const [changes] = core.results(thread);
  assert.deepEqual(changes!.stats, { files: 1, added: 1, removed: 1 });
  assert.match((await core.fetch(changes!.id)).text, /^\+exports.sum = \(a, b\) => a \+ b;$/m);

  // Stopped with an edit nobody committed. The next run in the thread finds it.
  core.change({ op: "thread.send", thread, text: say([{ write: "half.txt", text: "half" }, { wait: 60_000 }]) });
  const second = core.runs(thread)[1]!.id;
  await core.wait("an edit", () => core.log(thread).some((body) => body.title === "Edited half.txt"));
  core.change({ op: "run.stop", run: second });
  assert.equal((await core.ended(second)).state, "stopped");
  core.change({ op: "thread.send", thread, text: say([{ write: "whole.txt", text: "whole" }]) });
  assert.equal((await core.ended(core.runs(thread)[2]!.id)).state, "done");
  assert.equal(git(remote, "show", `${workspace.branch}:half.txt`), "half");
  assert.equal(git(remote, "show", `${workspace.branch}:whole.txt`), "whole");
});

test("a yes and a message from the Brain's core reach the run", { skip }, async (t) => {
  const { remote, core, start } = await withCore(t);
  start();
  await core.online();
  const thread = core.thread(core.project(), say([fix, { ask: "Go on?" }, { hear: "heard.txt" }]));
  const request = await core.wait("a request", () => core.requests()[0]);
  assert.equal(request.title, "Go on?");
  assert.equal(core.get("run", request.run).state, "needs_you");
  core.change({ op: "request.answer", request: request.id, yes: true });
  await core.wait("the answer", () => core.log(thread).some((body) => body.text === "Allowed"));
  core.change({ op: "thread.send", thread, text: "hello" });
  assert.equal((await core.ended(request.run)).state, "done");
  assert.equal(core.runs(thread).length, 1);
  assert.equal(git(remote, "show", `${core.get("thread", thread).workspace.branch}:heard.txt`), "hello");
});

test("a lost connection and a restarted runner lose nothing, and a question from before is asked again", { skip }, async (t) => {
  const { core, start } = await withCore(t);
  const first = start();
  await core.online();
  const project = core.project();
  const thread = core.thread(project, say([{ wait: 700 }, fix]));
  await core.wait("it runs", () => core.runs(thread)[0]!.state === "running");
  await core.down();
  await core.wait("it is marked lost", () => core.runs(thread)[0]!.lost);
  await sleep(1_500);
  await core.listen();
  assert.equal((await core.ended(core.runs(thread)[0]!.id)).state, "done");
  assert.equal(core.log(thread).filter((body) => body.title === "Edited sum.js").length, 1);

  const asking = core.thread(project, say([fix, { ask: "Go on?" }]));
  const before = await core.wait("a request", () => core.requests()[0]);
  await first.close();
  start();
  const after = await core.wait("a new request", () => core.requests().find((request) => request.id !== before.id));
  assert.equal(core.get("request", before.id).state, "canceled");
  core.change({ op: "request.answer", request: after.id, yes: true });
  assert.equal((await core.ended(core.runs(asking)[0]!.id)).state, "done");
});

test("a message the run took is never done twice, though the news of it was lost", { skip }, async (t) => {
  const { core, start } = await withCore(t);
  start();
  await core.online();
  const thread = core.thread(core.project({ checks: [] }), say([fix, { hear: "heard.txt" }]));
  await core.wait("it runs", () => core.log(thread).some((body) => body.title === "Edited sum.js"));
  core.deaf = true;
  core.change({ op: "thread.send", thread, text: "hello" });
  // The runner takes it, and the run ends, while nothing it says arrives.
  await sleep(1_500);
  await core.down();
  core.deaf = false;
  await core.listen();
  assert.equal((await core.ended(core.runs(thread)[0]!.id)).state, "done");
  await sleep(500);
  assert.equal(core.runs(thread).length, 1);
});

test("a repository's setup runs first, and deleting a thread clears its copy unless something is only there", { skip }, async (t) => {
  const { root, core, start } = await withCore(t);
  start();
  await core.online();
  const trees = () => readdirSync(join(root, "runner", "work", "trees"));
  const project = core.project({ setup: "echo ready > node_modules.txt" });
  const pushed = core.thread(project, say([{ sh: "cat node_modules.txt" }, fix]));
  assert.equal((await core.ended(core.runs(pushed)[0]!.id)).state, "done");
  core.change({ op: "thread.send", thread: pushed, text: say([{ text: "Nothing more to do." }]) });
  assert.equal((await core.ended(core.runs(pushed)[1]!.id)).state, "done");
  const kept = core.thread(project, say([{ write: "half.txt", text: "half" }, { wait: 60_000 }]));
  await core.wait("an edit", () => core.log(kept).some((body) => body.title === "Edited half.txt"));
  core.change({ op: "run.stop", run: core.runs(kept)[0]!.id });
  await core.ended(core.runs(kept)[0]!.id);
  assert.equal(trees().length, 2);
  const { workspace } = core.get("thread", kept);

  core.change({ op: "thread.delete", thread: pushed });
  await core.wait("its copy is cleared", () => trees().length === 1);
  core.change({ op: "thread.delete", thread: kept });
  const refused = await core.wait("a refusal", () => core.heard.find((message) => message.type === "runner.accept" && message.error));
  assert.match(refused.error, /isn't pushed/);
  assert.deepEqual(trees(), [workspace.id]);
});

test("a computer that was away when he deleted a thread deletes what its commands printed when it is back", { skip }, async (t) => {
  const { root, core, start } = await withCore(t);
  start();
  await core.online();
  const thread = core.thread(core.project(), say([{ write: "half.txt", text: "half" }, { print: ["printed here"] }, { wait: 60_000 }]));
  const run: string = core.runs(thread)[0]!.id;
  const { step } = await core.wait("a command", () => core.log(thread).find((body) => body.type === "step" && body.full && body.tool === "command"));
  await core.wait("its end", () => core.log(thread).some((body) => body.step === step && body.state === "done"));
  core.change({ op: "run.stop", run });
  await core.ended(run);
  assert.equal((await core.read(run, step)).text, "printed here");
  const printed = () => { const dir = join(root, "runner", "runs", run, "printed"); return existsSync(dir) ? readdirSync(dir) : []; };
  assert.equal(printed().length, 1);

  await core.down();
  await core.wait("it is offline", () => core.all("runner").some((runner) => runner.name === core.get("runner", "dev_test").name && !runner.online));
  assert.match((await core.read(run, step)).error, /is offline/);
  core.change({ op: "thread.delete", thread });
  assert.match((await core.read(run, step)).error, /gone/);
  await sleep(300);
  assert.equal(printed().length, 1);
  await core.listen();
  await core.wait("the answer", () => !core.orders().length);
  assert.equal(printed().length, 0);
  // The work itself was never pushed, so that stays.
  assert.equal(readdirSync(join(root, "runner", "work", "trees")).length, 1);
});

test("the issue comes with the first message of a conversation, and again only when it changed", { skip }, async (t) => {
  const { core, start } = await withCore(t);
  const given: (string | undefined)[] = [];
  let fail = false;
  const engine: Engine = { run: async ({ context, saveSession, gaveContext }) => {
    given.push(context);
    saveSession("s1");
    if (fail) throw new Error("The engine didn't start.");
    gaveContext();
    return { summary: "Did it" };
  } };
  start({ engines: { scripted: engine } });
  await core.online();
  const issue: string = core.change({ op: "issue.create", issue: { title: "The sum is wrong", body: "It takes away." } }).made;
  const thread = core.thread(core.project(), "Fix it", { issue });
  const next = async (text: string) => {
    core.change({ op: "thread.send", thread, text });
    await core.ended(core.runs(thread).at(-1)!.id);
  };
  await core.ended(core.runs(thread)[0]!.id);
  assert.match(given[0]!, /The sum is wrong\nIt takes away\./);
  await next("Go on");
  core.change({ op: "issue.update", issue, set: { body: "It takes away, and slowly." } });
  fail = true;
  await next("And now?");
  fail = false;
  await next("Try again");
  await next("Anything else?");
  assert.deepEqual(given.slice(1).map((context) => context?.includes("and slowly")), [undefined, true, true, undefined], "one that never reached the conversation is given again");
  assert.ok(!core.log(thread).some((body) => body.type === "message" && /takes away/.test(body.text)), "it isn't shown as something anyone said");
});

test("the next message in a thread goes on in the same Codex conversation", { skip: skip || (!process.env.CODEX_DIR && "set CODEX_DIR to an unpacked Codex package") }, async (t) => {
  const { root, remote, core, start } = await withCore(t, "codex");
  const model = await new Model({ one: [{ cmd: "printf 'exports.sum = (a, b) => a + b;\\n' > sum.js" }, "Fixed", "Hello again"] }).listen();
  t.after(() => model.close());
  mkdirSync(join(root, "codex-home"));
  start({ engines: { codex: new Codex({ dir: process.env.CODEX_DIR!, home: join(root, "codex-home"), scratch: join(root, "scratch"), env, config: model.config(), model: "stand-in" }) } });
  await core.online();
  const issue: string = core.change({ op: "issue.create", issue: { title: "The sum is wrong" } }).made;
  const thread = core.thread(core.project(), "Fix it. script: one", { effort: "high", issue });
  assert.equal((await core.ended(core.runs(thread)[0]!.id)).reason, "Fixed");
  core.change({ op: "thread.send", thread, text: "And now this" });
  const again = await core.ended(core.runs(thread)[1]!.id);
  assert.equal(again.state, "done");
  assert.ok(again.ended_at - again.started_at < 15_000, "it doesn't wait for the first run's command server");
  const last = model.sent.slice(model.sent.lastIndexOf('{"model"'));
  assert.match(last, /And now this/);
  assert.match(last, /The sum is wrong.*Fix it\. script: one/);
  assert.equal(last.split("The sum is wrong").length, 2, "the issue is there once");
  assert.match(last, /"effort":"high"/);
  assert.match(git(remote, "show", `${core.get("thread", thread).workspace.branch}:sum.js`), /a \+ b/);
});

/** His own computer, as far as its messages go: it has folders, takes what the Brain sends and says what a test tells it to. */
async function hisComputer(t: { after(run: () => unknown): void }, folders: Folder[]) {
  const core = await coreBrain();
  const got: Command[] = [];
  const seen: { runId: string; seq: number }[] = [];
  const specs = new Map<string, RunSpec | FolderSpec>();
  const runs = new Map<string, { runId: string; state: "running" | "done"; seq: number; seen: number; begun?: string }>();
  const wire = new CoreWire({ engine: "codex", spec: (runId) => specs.get(runId) });
  const socket = new WebSocket(core.url);
  const send = (message: Up) => wire.up(message).forEach((one) => socket.send(JSON.stringify(one)));
  const hello = () => send({ type: "hello", protocol: 1, runner: { id: "x", kind: "mac", name: "Studio Mac", os: "", arch: "", cpus: 1, memoryMb: 1, parallel: 9, engines: ["codex"] }, folders, runs: [...runs.values()] });
  const take = (command: Command) => {
    got.push(command);
    if (command.method === "run.start") {
      specs.set(command.params.runId, command.params);
      runs.set(command.params.runId, { runId: command.params.runId, state: "running", seq: 0, seen: 0 });
    }
    send({ type: "reply", key: command.key, result: { accepted: true, stopped: true } });
  };
  socket.onmessage = ({ data }) => {
    const { down, up } = wire.down(JSON.parse(String(data)));
    up.forEach((one) => socket.send(JSON.stringify(one)));
    for (const one of down) {
      if (one.type === "welcome") one.commands?.forEach(take);
      else if (one.type === "seen") seen.push({ runId: one.runId, seq: one.seq });
      else if (one.type === "command") take(one);
    }
  };
  await new Promise((open) => { socket.onopen = open; });
  t.after(() => { socket.close(); return core.down(); });
  const event = (runId: string, kind: RunEvent["kind"], data: RunEvent["data"]) => send({ type: "event", event: { runId, seq: ++runs.get(runId)!.seq, at: 0, kind, data } });
  hello();
  await core.online();
  return { core, got, seen, runs, send, hello, event, starts: () => got.flatMap((command) => (command.method === "run.start" ? [command.params as FolderSpec] : [])) };
}

const api = { folder: "f-api", name: "api", repo: "owner/api" }, web: Folder = { folder: "f-web", name: "web", repo: "owner/web", branch: "main" };
const placed = (...folders: Folder[]) => ({ folders: folders.map(({ folder, name }) => ({ runner: "dev_test", folder, name })) });
const both = (core: Awaited<ReturnType<typeof coreBrain>>, ...folders: Folder[]): string => core.change({ op: "project.create", project: { name: "App", repos: [{ repo: "owner/api", setup: "npm ci" }, { repo: "owner/web" }], ...placed(...folders) } }).made;

test("work from the Brain's core starts in the folder of its repository, with his uncommitted changes, and in no other", { skip }, async (t) => {
  const folders = [web];
  const { core, starts, hello, event } = await hisComputer(t, folders);
  const project = both(core, web);
  const refused = core.thread(project, "Fix it");
  assert.equal((await core.ended(core.runs(refused)[0]!.id)).reason, "owner/api isn't one of the projects on this computer.");
  assert.deepEqual(starts(), []);

  folders.push(api);
  hello();
  await core.wait("both folders", () => core.get("runner", "dev_test").folders.length === 2);
  core.change({ op: "project.update", project, set: placed(web, api) });
  const thread = core.thread(project, "Fix it", { include_uncommitted: true });
  const [run] = core.runs(thread);
  await core.wait("a start", () => starts().length);
  assert.deepEqual(starts()[0], {
    runId: run!.id, engine: "codex", prompt: "Fix it", access: "write", setup: "npm ci",
    thread, title: "Fix it", folder: "f-api", repo: "owner/api", includeUncommitted: true,
  });
  event(run!.id, "state", { state: "queued" });
  event(run!.id, "state", { state: "done" });
  await core.ended(run!.id);
  core.change({ op: "project.update", project, set: { repos: [{ repo: "owner/web" }] } });
  core.change({ op: "thread.send", thread, text: "Go on" });
  await core.wait("the next run", () => starts()[1]);
  const { workspace, folder, repo } = starts()[1]!;
  assert.deepEqual([workspace, folder, repo], [run!.id, undefined, "owner/api"], "it goes on in its own copy");
});

test("a question in several parts reaches him whole, and his answers come back in the order they were asked", { skip }, async (t) => {
  const { core, got, starts, event } = await hisComputer(t, [api]);
  const thread = core.thread(both(core, api), "Fix it");
  const [run] = core.runs(thread);
  await core.wait("a start", () => starts().length);
  const long = `Which of these? ${"And why? ".repeat(80)}`;
  const questions: QuestionPart[] = [...Array.from({ length: 8 }, (_, at) => ({ text: `Part ${at + 1}?` })), { text: long, options: ["Red", "Blue"], several: true }, { text: "How big?", options: ["Small", "Large"], open: true }];
  event(run!.id, "request", { requestId: `${run!.id}.1`, title: "Two things", questions });
  const request = await core.wait("a question", () => core.requests()[0]);
  assert.deepEqual([request.kind, request.title, request.questions.length], ["question", "Two things", 10]);
  assert.deepEqual(request.questions.at(-1), { id: "10", text: "How big?", options: ["Small", "Large"], open: true });
  assert.equal(request.details[0].value, long, "a part too long for its place is there in full");
  const answers = Object.fromEntries(Array.from({ length: 8 }, (_, at) => [String(at + 1), [`Answer ${at + 1}`]]));
  core.change({ op: "request.answer", request: request.id, answers: { "10": ["Huge"], "9": ["Red", "Blue"], ...answers } });
  const answer = await core.wait("his answers", () => got.find((command) => command.method === "run.answer"));
  assert.deepEqual(answer.params, { runId: run!.id, requestId: `${run!.id}.1`, answers: [...Object.values(answers), ["Red", "Blue"], ["Huge"]] });

  event(run!.id, "request", { requestId: `${run!.id}.2`, title: "Too many", questions: Array.from({ length: 11 }, () => ({ text: "And?" })) });
  const no = await core.wait("a no", () => got.find((command) => command.method === "run.answer" && command !== answer));
  assert.deepEqual(no.params, { runId: run!.id, requestId: `${run!.id}.2`, allow: false });
});

test("work he began on the computer arrives once, whatever its fields, and stays unanswered until the Brain says so", { skip }, async (t) => {
  const { core, got, seen, runs, send, hello, event } = await hisComputer(t, [api]);
  const project = both(core, api);
  const runId = `run_${crypto.randomUUID()}`, thread = `thr_${crypto.randomUUID()}`;
  runs.set(runId, { runId, state: "running", seq: 0, seen: 0, begun: thread });
  hello();
  await core.wait("the hello", () => core.heard.findLast((message) => message.type === "runner.hello")!.runs[0]?.begun === thread);
  assert.equal(seen.length, 0, "the welcome doesn't answer it");
  const begin: Up = { type: "begin", runId, thread, title: `  ${"Fix the header. ".repeat(60)}`, by: "me", prompt: "Fix the header", folder: "f-api", access: "write", model: "m".repeat(90), effort: "xhigh" };
  send(begin);
  send(begin);
  event(runId, "text", { text: "And the footer", from: "me" });
  event(runId, "state", { state: "done" });
  await core.wait("it", () => core.runs(thread)[0]?.state === "done");
  assert.deepEqual(seen.slice(0, 2), [{ runId, seq: 0 }, { runId, seq: 0 }]);
  assert.equal(core.get("thread", thread).project, project);
  assert.deepEqual(core.log(thread).filter((body) => body.type === "message").map(({ from, text }) => [from, text]), [["me", "Fix the header"], ["me", "And the footer"]]);
  assert.ok(!got.some((command) => "runId" in command.params && command.params.runId === runId), "it never comes back as a start");

  const unwanted = `run_${crypto.randomUUID()}`;
  runs.set(unwanted, { runId: unwanted, state: "running", seq: 0, seen: 0, begun: `thr_${crypto.randomUUID()}` });
  send({ type: "begin", runId: unwanted, thread: runs.get(unwanted)!.begun!, title: "A helper", parentRunId: runId });
  await core.wait("a stop", () => got.find((command) => command.method === "run.stop" && command.params.runId === unwanted));
  assert.ok(!seen.some((one) => one.runId === unwanted));
});

test("a start is refused in a folder that isn't the one it is for, but one it has already goes on", () => {
  const specs = new Map<string, FolderSpec>();
  const wire = new CoreWire({ engine: "codex", spec: (runId) => specs.get(runId) });
  const info = { id: "x", kind: "mac" as const, name: "Mac", os: "", arch: "", cpus: 1, memoryMb: 1, parallel: 1, engines: [] };
  const hello = (...folders: Folder[]) => wire.up({ type: "hello", protocol: 1, runner: info, folders, runs: [] })[0] as any;
  const start = (more: object) => {
    const { down, up } = wire.down({ type: "runner.command", command: { command: "c", run: "run_1", op: "start", thread: "thr_1", title: "Fix it", text: "", access: "write", agent: {}, project: { repos: [{ repo: "owner/api" }, { repo: "owner/web" }] }, ...more } }) as any;
    return up[0]?.error ?? down[0].params;
  };
  assert.deepEqual(hello(api, { ...web, name: " " }).folders, [api, { ...web, name: "f-web" }]);
  assert.equal(start({ folder: "f-web", repo: "owner/api" }), "This work is for owner/api, but f-web is owner/web.");
  assert.equal(start({ folder: "f-api", repo: "Owner/API" }).folder, "f-api");
  assert.match(start({ folder: "f-web", project: { repos: [{ repo: "owner/web" }] } }), /needs an update/, "a Brain from before `repo` doesn't say that he sent it for one that left the project");
  assert.equal(start({ folder: "f-web", repo: null }).repo, "owner/web", "sent for none, it is the folder's");
  hello(web);
  assert.equal(start({ folder: "f-api", repo: "owner/api" }), "That folder isn't in Remy on this computer any more.");
  assert.equal(start({ project: undefined, repo: null }), "This work has no folder on this computer.");
  assert.equal(start({ workspace: { id: "run_0" } }).repo, undefined, "its copy has no known repository, so none is made up");
  specs.set("run_1", start({ folder: "f-web", repo: "owner/web" }));
  hello();
  assert.equal(start({ folder: "f-web", repo: "owner/web" }).folder, "f-web");
});

test("a question can show several things and name its yes, and a pull request is a result", () => {
  const wire = new CoreWire({ engine: "codex", spec: () => undefined });
  const report = (kind: RunEvent["kind"], data: Record<string, unknown>) => (wire.up({ type: "event", event: { runId: "run_1", seq: 4, at: 1, kind, data } })[0] as any).reports[0];
  const details = [{ label: "Branch", value: "remy/x into main" }, { label: "Description", value: "x".repeat(9_000) }];
  assert.deepEqual(report("request", { title: "Publish this?", yes: "Publish", details }), {
    type: "request", key: "q4", kind: "approval", title: "Publish this?", yes: "Publish", details: [details[0], { label: "Description", value: "x".repeat(8_000) }],
  });
  assert.deepEqual(report("pull", { url: "https://github.com/owner/app/pull/1", title: "Fix it", state: "open", head: "abc" }), {
    type: "result", key: "pull", result: { kind: "pull_request", title: "Fix it", url: "https://github.com/owner/app/pull/1", pull_request: { state: "open", head: "abc" } },
  });
  assert.equal(report("step", { title: "Couldn't ask", ok: false }).state, "failed");
  assert.equal(report("step", { title: "Read a file" }).state, "done");
});

test("a pinned start requires an exact local commit in a new folder worktree", () => {
  const wire = new CoreWire({ engine: "codex", spec: () => undefined });
  const base = "d".repeat(40);
  const start = (extra = {}) => wire.down({ type: "runner.command", command: {
    command: "c", run: "run_1", op: "start", thread: "thr_1", title: "Test", text: "Test", access: "read",
    folder: api.folder, repo: api.repo, project: { repos: [api] }, pinned: true, base, ...extra,
  } });
  assert.equal(start().down.length, 0);
  const runner = { id: "x", kind: "mac", name: "Mac", os: "", arch: "", cpus: 1, memoryMb: 1, parallel: 2, engines: ["codex"] } as const;
  assert.equal(wire.up({ type: "hello", protocol: 1, runner, folders: [api], runs: [] } as any)[0]!.pins, true);
  for (const change of [{ base: "main" }, { base: base.slice(0, 12) }, { include_uncommitted: true }, { workspace: { id: "another" } }]) {
    const result = start(change);
    assert.equal(result.down.length, 0);
    assert.match(String(result.up[0]!.error), /exact commit/);
  }
  const spec = (start().down[0] as any).params;
  assert.deepEqual([spec.base, spec.pinned, spec.access, spec.workspace], [base, true, "read", undefined]);
  const failure = wire.up({ type: "event", event: { runId: "run_1", seq: 1, at: 1, kind: "state", data: { state: "failed", pinRefused: true } } })[0] as any;
  assert.deepEqual(failure.reports[0], { type: "state", state: "failed", pin_refused: true });
});

test("a merge is a command of its own, and only a computer that may merge says so", () => {
  const wire = new CoreWire({ engine: "codex", spec: () => undefined });
  const runner = { id: "x", kind: "mac", name: "Mac", os: "", arch: "", cpus: 1, memoryMb: 1, parallel: 2, engines: ["codex"] } as const;
  const hello = (more: object) => wire.up({ type: "hello", protocol: 1, runner, folders: [], runs: [], ...more } as any)[0] as any;
  assert.equal(hello({ merges: true }).merges, true);
  assert.ok(!("merges" in hello({})));
  const url = "https://github.com/owner/app/pull/1";
  const { down, up } = wire.down({ type: "runner.command", command: { command: "c1", run: "run_1", op: "merge", thread: "thr_1", workspace: { runner: "dev_mac", id: "w1" }, url } });
  assert.deepEqual([down, up], [[{ type: "command", key: "c1", method: "run.merge", params: { runId: "run_1", workspace: "w1", url } }], []]);
  assert.deepEqual(wire.up({ type: "reply", key: "c1", error: { code: "refused", message: "Not from here." } }), [{ type: "runner.accept", command: "c1", error: "Not from here." }]);
});

test("the core's messages are translated without the core", () => {
  const specs = new Map<string, RunSpec>();
  const wire = new CoreWire({ engine: "codex", spec: (runId) => specs.get(runId) });
  const start = { command: "c1", run: "run_1", op: "start", thread: "thr_abcdef", title: "Fix: the Sum!", text: "Do it", access: "write", context: "The issue", agent: { instructions: "Be kind" }, project: { repos: [{ repo: "owner/app", setup: "npm ci", checks: [{ name: "test", command: "npm test" }] }] } };
  const { down, up } = wire.down({ type: "runner.ready", acked: { run_0: 3 }, commands: [start, { ...start, command: "c2", project: undefined }, { command: "c3", run: "run_9", op: "stop" }] });
  const { commands, ...welcome } = down[0] as any;
  assert.deepEqual(welcome, { type: "welcome", protocol: 1, seen: { run_0: 3 } });
  assert.deepEqual(commands[0], { type: "command", key: "c1", method: "run.start", params: {
    runId: "run_1", repo: "owner/app", engine: "codex", prompt: "Do it", context: "The issue", access: "write", base: "main", branch: "remy/fix-the-sum-abcdef", instructions: "Be kind",
    setup: "npm ci", checks: [{ name: "test", command: "npm test" }],
  } });
  assert.deepEqual(up, [{ type: "runner.accept", command: "c2", error: "This work has no repository." }]);
  assert.deepEqual(wire.up({ type: "reply", key: "c1", result: { state: "queued" } }), [{ type: "runner.accept", command: "c1" }]);
  assert.deepEqual(wire.up({ type: "reply", key: "c3", error: { code: "unknown", message: "No." } }), [
    { type: "runner.accept", command: "c3" }, { type: "runner.report", run: "run_9", seq: 1, reports: [{ type: "state", state: "stopped" }] },
  ]);
  specs.set("run_1", { runId: "run_1", repo: "owner/app", base: "main", branch: "remy/x", engine: "codex", prompt: "", access: "write" });
  const event = (kind: RunEvent["kind"], data: RunEvent["data"]) => (wire.up({ type: "event", event: { runId: "run_1", seq: 7, at: 0, kind, data } })[0] as any).reports[0];
  assert.deepEqual(event("state", { state: "queued" }), { type: "workspace", id: "run_1", repo: "owner/app", branch: "remy/x", base: "main" });
  assert.deepEqual(event("state", { state: "needs_you" }), { type: "state", state: "running" });
  assert.deepEqual(event("request", { requestId: "run_1.7", title: "Write outside", detail: "echo" }), { type: "request", key: "q7", kind: "approval", title: "Write outside", details: [{ label: "What", value: "echo" }] });
  assert.deepEqual(event("answered", { requestId: "run_1.5", allow: true }), { type: "request.closed", key: "q5" });
  assert.deepEqual(event("usage", { input: 30, cached: 10, output: 15, session: "talk" }), { type: "usage", usage: { input: 30, cached: 10, output: 15, session: "talk" } });
  assert.equal(event("push", { branch: "remy/x", ok: false }).state, "failed");
  const runs = Array.from({ length: 1_200 }, (_, i) => ({ runId: `r${i}`, state: i ? "done" : "running", seq: 4, seen: i === 1 ? 2 : 4 }) as const);
  const hello = wire.up({ type: "hello", protocol: 1, runner: { id: "x", kind: "cloud", name: "Cloud", os: "", arch: "", cpus: 1, memoryMb: 1, parallel: 2, engines: ["codex"] }, runs: [...runs] })[0] as any;
  assert.equal(hello.runs.length, 1_000);
  assert.ok(hello.runs.some((run: any) => run.run === "r0" && run.active));
  assert.ok(hello.runs.some((run: any) => run.run === "r1"), "the Brain hasn't had all of it");
  assert.equal((wire.down({ type: "runner.ready", acked: {}, commands: [] }).down[0] as any).seen.r2, 4);
  // A diff longer than one read goes on until its end.
  const part = (offset: number, text: string, truncated: boolean) => {
    const [read] = wire.down({ type: "runner.fetch", fetch: "f", run: "run_1", key: "changes", offset }).down as any[];
    assert.equal(read.params.offset, offset);
    return wire.up({ type: "reply", key: "f", result: { text, truncated } })[0] as any;
  };
  assert.equal(part(400_000, "x".repeat(200_000), true).next, 600_000);
  assert.equal(part(600_000, "x".repeat(10), false).next, undefined);
  wire.down({ type: "runner.fetch", fetch: "f", run: "run_1", key: "changes", offset: 0 });
  assert.equal((wire.up({ type: "reply", key: "f", result: { text: "x", truncated: true, next: 2 ** 32 + 1 } })[0] as any).next, 2 ** 32 + 1, "a runner may name what comes next itself");
  const failed = (code: string) => {
    wire.down({ type: "runner.fetch", fetch: "f", run: "run_1", key: "e4", offset: 0 });
    return wire.up({ type: "reply", key: "f", error: { code, message: "No." } } as any);
  };
  assert.deepEqual(failed("unknown"), [{ type: "runner.part", fetch: "f", error: "No.", gone: true }]);
  assert.deepEqual(failed("failed"), [{ type: "runner.part", fetch: "f", error: "No." }]);
});
