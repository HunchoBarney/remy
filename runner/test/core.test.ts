import assert from "node:assert/strict";
import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Codex } from "../src/codex.ts";
import { CoreWire } from "../src/core-wire.ts";
import type { Engine } from "../src/engine.ts";
import type { RunEvent, RunSpec } from "../src/protocol.ts";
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
});
