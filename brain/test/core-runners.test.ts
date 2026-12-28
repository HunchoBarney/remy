import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { RunContext } from "@openai/agents";
import type { CoreCommand, CoreKind, CoreObjects, CoreOutbound, RunnerOutbound, RunnerReport } from "../src/core-contract.ts";
import type { Body } from "../src/core/agents.ts";
import { Core } from "../src/core/core.ts";
import { said, takes } from "../src/core/said.ts";
import { BRAIN_RUNNER } from "../src/core/work.ts";
import type { Sql } from "../src/memory.ts";
import { workTools } from "../src/tools/work.ts";
import { RunnerStandIn } from "./runner-standin.ts";

const MAC = "dev_mac";

/** A brain that can restart and a Mac that can drop off, with every message between them put in a queue the test runs. */
function pair(standIn = new RunnerStandIn(), clock?: () => number, body?: Body, peer?: { id: string; receive: (message: RunnerOutbound) => void }) {
  const db = new DatabaseSync(":memory:");
  const sql: Sql = { exec: (query, ...bindings) => { const rows = db.prepare(query).all(...bindings) as Record<string, unknown>[]; return { toArray: () => rows }; } };
  const transaction = <T>(work: () => T): T => {
    db.exec("BEGIN");
    try { const value = work(); db.exec("COMMIT"); return value; } catch (error) { db.exec("ROLLBACK"); throw error; }
  };
  const wire: (() => void)[] = [];
  let up = false, connection = 0;
  const heard: CoreOutbound[] = [], logs: string[] = [];
  const devices = {
    online: () => [...(up ? [MAC] : []), ...(peer ? [peer.id] : [])],
    send: (id: string, message: RunnerOutbound) => {
      if (peer?.id === id) { wire.push(() => peer.receive(structuredClone(message))); return true; }
      if (!up) return false;
      const on = connection;
      wire.push(() => { if (up && on === connection) standIn.hear(structuredClone(message)); });
      return true;
    },
  };
  const make = () => new Core(sql, transaction, () => [{ logs, send: (message) => void heard.push(message) }], devices, clock, body);
  const it = {
    core: make(), mac: standIn, heard, logs, wire,
    connect() {
      up = true;
      const on = ++connection;
      standIn.link = (message) => void wire.push(() => { if (up && on === connection) it.core.runners.handle(MAC, "mac", structuredClone(message)); });
      standIn.hello();
    },
    /** The link breaks and whatever was on it is lost. */
    drop() {
      up = false;
      wire.length = 0;
      standIn.link = undefined;
      it.core.runners.gone(MAC);
    },
    restart() { it.core = make(); },
    step() { wire.shift()?.(); },
    run() { for (let i = 0; wire.length; i++) { assert.ok(i < 5000, "the two never settle"); it.step(); } },
    change(command: CoreCommand) {
      const reply = it.core.handle({ type: "core.change", id: "1", key: crypto.randomUUID(), command }, "app");
      assert.equal(reply.type, "core", JSON.stringify(reply));
      return reply as Extract<CoreOutbound, { type: "core" }>;
    },
    object: <K extends CoreKind>(kind: K, id: string): CoreObjects[K] => it.core.store.need(kind, id),
    runs: (thread: string) => it.core.store.all("run", { thread }),
    log: (thread: string) => it.core.store.events(thread, { limit: 200 }).events.map((event) => event.body),
  };
  return it;
}
function online(standIn?: RunnerStandIn) {
  const it = pair(standIn);
  it.connect();
  it.run();
  return it;
}
type Pair = ReturnType<typeof pair>;
const start = (it: Pair, text = "Fix the login", extra: object = {}) => {
  const thread = it.change({ op: "thread.create", text, runner: MAC, ...extra } as CoreCommand).made!;
  it.run();
  return { thread, run: it.runs(thread)[0].id };
};

test("a run goes to the Mac with everything it needs, and its log, result and pull request come back", () => {
  const it = online();
  const project = it.change({ op: "project.create", project: { name: "Remy", repos: [{ repo: "HunchoBarney/remy" }], folders: [{ runner: MAC, folder: "f1", name: "remy" }] } }).made!;
  const issue = it.change({ op: "issue.create", issue: { title: "Login fails", project } }).made!;
  const { thread, run } = start(it, "Fix the login", { issue, base: "main", model: "gpt-6.2" });
  const [command] = it.mac.started;
  assert.deepEqual([command.text, command.folder, command.base, command.model, command.access, command.issue], ["Fix the login", "f1", "main", "gpt-6.2", "write", issue]);
  assert.equal(it.object("run", run).state, "running");
  const url = "https://github.com/HunchoBarney/remy/pull/1";
  it.mac.report(run, { type: "workspace", id: "w1", branch: "remy/fix-login" }, { type: "step", key: "s1", title: "Edited login.ts", state: "done" }, { type: "message", text: "Fixed." },
    { type: "result", key: "pr", result: { kind: "pull_request", title: "Fix the login", url, pull_request: { state: "open", checks: "pending", head: "abcdef1" } } }, { type: "state", state: "done" });
  it.run();
  assert.deepEqual([it.object("thread", thread).state, it.object("thread", thread).workspace], ["done", { runner: MAC, id: "w1", branch: "remy/fix-login" }]);
  assert.deepEqual(it.log(thread).map((body) => body.type), ["message", "run", "run", "step", "message", "result", "run"]);
  it.mac.report(run, { type: "result", key: "pr", result: { kind: "pull_request", title: "Fix the login", url, pull_request: { checks: "passing" } } });
  it.run();
  assert.deepEqual(it.object("issue", issue).links.at(-1), { kind: "pull_request", url, title: "Fix the login", state: "open", checks: "passing", head: "abcdef1" }, "checks still arrive after the run ended");
  assert.equal(it.mac.runs.get(run)!.unacked.length, 0);
  it.change({ op: "thread.send", thread, text: "Also the logout" });
  it.run();
  assert.equal(it.mac.started[1].workspace?.id, "w1");
});

test("a Mac's summary of work on an issue is kept as one line", () => {
  const it = online();
  const issue = it.change({ op: "issue.create", issue: { title: "Login fails" } }).made!;
  const { thread, run } = start(it, "Fix the login", { issue });
  it.mac.report(run, { type: "state", state: "done", reason: `Fixed the login.\n\n- Added a test. ${"More. ".repeat(60)}` });
  it.run();
  const { reason } = it.runs(thread)[0];
  assert.ok(reason!.startsWith("Fixed the login. - Added a test.") && reason!.length <= 160 && !reason!.includes("\n"), reason);
  assert.equal(it.object("issue", issue).state, "in_review");
});

test("work on an issue that waited is checked again, and takes every comment however long the issue's history is", () => {
  const it = online();
  const project = it.change({ op: "project.create", project: { name: "App", repos: [{ repo: "a/b" }], folders: [{ runner: MAC, folder: "f1", name: "app" }] } }).made!;
  const agent = it.change({ op: "agent.create", agent: { name: "Fixer", instructions: "Fix.", tools: "all" } }).made!;
  const issue = it.change({ op: "issue.create", issue: { title: "Login fails", project } }).made!;
  it.change({ op: "issue.comment", issue, text: "Keep the header." });
  for (let i = 0; i < 205; i++) it.change({ op: "issue.update", issue, set: { body: `Try ${i}` } });
  const first = start(it, "Fix it", { issue });
  assert.match(it.mac.started[0].context!, /He commented:\nKeep the header\./);
  it.mac.report(first.run, { type: "result", key: "changes", result: { kind: "diff", title: "3 files changed" } }, { type: "state", state: "done" });
  it.run();
  assert.equal(it.runs(first.thread)[0].reason, "3 files changed");
  it.drop();
  const { thread } = start(it, "Again", { issue, agent });
  it.change({ op: "agent.update", agent, set: { read_only: true } });
  it.connect();
  it.run();
  assert.match(it.runs(thread)[0].reason!, /Fixer can't write code/);
  assert.equal(it.mac.started.length, 1);
});

test("a bot that can no longer code is given nothing more on a coding issue, by him or by the device", () => {
  const it = online();
  const project = it.change({ op: "project.create", project: { name: "App", repos: [{ repo: "a/b" }] } }).made!;
  const agent = it.change({ op: "agent.create", agent: { name: "Fixer", instructions: "Fix.", tools: "all" } }).made!;
  const issue = it.change({ op: "issue.create", issue: { title: "Login fails", project } }).made!;
  const lose = () => it.change({ op: "agent.update", agent, set: { tools: ["calendar"] } });
  const done = start(it, "Fix it", { issue, agent });
  it.mac.report(done.run, { type: "workspace", id: "w1" }, { type: "state", state: "done" });
  it.run();
  const other = it.change({ op: "issue.create", issue: { title: "Logout fails", project } }).made!;
  const going = start(it, "Fix that", { issue: other, agent });
  it.drop();
  it.change({ op: "thread.send", thread: going.thread, text: "And the footer" });
  lose();
  assert.throws(() => it.change({ op: "thread.send", thread: going.thread, text: "And the header" }), /Fixer can't write code/);
  it.mac.report(going.run, { type: "state", state: "done" });
  it.connect();
  it.run();
  assert.match(it.runs(going.thread)[0].reason!, /Fixer can't write code/, "what he added too late is checked before it starts");
  const next = `run_${crypto.randomUUID()}`;
  it.mac.begin(next, done.thread);
  it.mac.report(next, { type: "state", state: "running" });
  it.run();
  assert.deepEqual([it.core.store.get("run", next), it.mac.runs.get(next)!.active, it.object("issue", issue).state], [undefined, false, "in_review"]);
  assert.equal(it.mac.started.length, 2);
});

test("only what fits runs at once, one at a time in a thread, and each waiting run says why", () => {
  const it = pair(new RunnerStandIn("Studio Mac", 2));
  assert.throws(() => start(it), /gone/);
  it.connect();
  it.run();
  it.drop();
  const threads = ["one", "two", "three"].map((text) => start(it, text).thread);
  assert.equal(it.runs(threads[0])[0].reason, "Waiting for Studio Mac to come online.");
  it.connect();
  it.run();
  assert.deepEqual(threads.map((thread) => it.object("thread", thread).state), ["running", "running", "queued"]);
  assert.equal(it.runs(threads[2])[0].reason, "Waiting for other work on Studio Mac to finish.");
  it.change({ op: "thread.send", thread: threads[0], text: "then this", queue: true });
  assert.equal(it.runs(threads[0]).find((run) => run.state === "queued")!.reason, "Waiting for the work before it in this thread.");
  it.mac.report(it.mac.started[1].run, { type: "state", state: "done" });
  it.run();
  assert.equal(it.object("thread", threads[2]).state, "running");
  it.mac.report(it.mac.started[0].run, { type: "state", state: "done" });
  it.run();
  assert.deepEqual(it.mac.started.map((command) => command.text), ["one", "two", "three", "then this"]);
});

test("runs asked for in the same moment start in the order they were asked for", () => {
  const it = pair(new RunnerStandIn("Studio Mac", 1), () => 1_800_000_000_000);
  it.connect();
  it.run();
  it.drop();
  const words = Array.from({ length: 12 }, (_, i) => `job ${i}`);
  for (const text of words) start(it, text);
  it.connect();
  for (const _ of words) {
    it.run();
    it.mac.report(it.mac.started.at(-1)!.run, { type: "state", state: "done" });
  }
  it.run();
  assert.deepEqual(it.mac.started.map((command) => command.text), words);
});

test("work goes on while the link is down, and a reconnect brings every report exactly once", () => {
  const it = online();
  const { thread, run } = start(it);
  it.drop();
  assert.equal(it.object("run", run).lost, true);
  assert.equal(it.object("runner", MAC).online, false);
  for (let i = 0; i < 5; i++) it.mac.report(run, { type: "step", key: `s${i}`, title: `Step ${i}`, state: "done" });
  it.restart();
  it.connect();
  it.run();
  assert.equal(it.object("run", run).lost, undefined);
  it.drop();
  it.connect();
  it.mac.report(run, { type: "state", state: "done" });
  it.run();
  assert.deepEqual(it.log(thread).filter((body) => body.type === "step").map((body) => (body as { title: string }).title), [0, 1, 2, 3, 4].map((i) => `Step ${i}`));
  assert.equal(it.object("run", run).state, "done");
});

test("Stop pressed while the Mac is away reaches it when it returns, and a run it never heard of doesn't start", () => {
  const it = online();
  const { run } = start(it);
  it.drop();
  assert.deepEqual(it.change({ op: "run.stop", run }).unconfirmed, [run]);
  it.connect();
  it.run();
  assert.equal(it.object("run", run).state, "stopped");

  const thread = it.change({ op: "thread.create", text: "Sent but lost", runner: MAC }).made!;
  it.drop();
  const [lost] = it.runs(thread);
  assert.equal(lost.sent, true);
  assert.deepEqual(it.change({ op: "run.stop", run: lost.id }).unconfirmed, [lost.id]);
  it.connect();
  it.run();
  assert.equal(it.object("run", lost.id).state, "stopped");
  assert.equal(it.mac.started.some((command) => command.run === lost.id), false);
});

test("Stop that isn't confirmed stays unconfirmed, and pressing it again asks again", () => {
  const it = online();
  const { run } = start(it);
  it.mac.act = () => {};
  it.change({ op: "run.stop", run });
  it.run();
  assert.deepEqual([it.object("run", run).state, it.object("run", run).stopping], ["running", true]);
  it.change({ op: "run.stop", run });
  it.run();
  assert.equal(it.mac.told.filter((command) => command.op === "stop").length, 2);
});

test("a run the Mac lost ends as failed instead of running forever", () => {
  const it = online();
  const { run } = start(it);
  it.drop();
  it.mac.runs.clear();
  it.connect();
  it.run();
  assert.deepEqual([it.object("run", run).state, it.object("run", run).reason], ["failed", "Studio Mac no longer has this work."]);
});

test("a question reaches him and the answer reaches the Mac; a withdrawn one can't be answered or asked again", () => {
  const it = online();
  const { thread, run } = start(it);
  const ask = (key: string): RunnerReport => ({ type: "request", key, kind: "approval", title: "Run npm install outside the sandbox?", details: [{ label: "Command", value: "npm install" }] });
  it.mac.report(run, ask("a1"));
  it.run();
  assert.equal(it.object("thread", thread).state, "needs_you");
  it.change({ op: "request.answer", request: `${run}:a1`, yes: true });
  it.run();
  assert.deepEqual([it.object("run", run).state, (it.mac.told.at(-1) as { request: string; yes: boolean }).request, (it.mac.told.at(-1) as { yes: boolean }).yes], ["running", "a1", true]);
  it.mac.report(run, ask("a2"), { type: "request.closed", key: "a2" }, ask("a2"));
  it.run();
  assert.deepEqual([it.object("request", `${run}:a2`).state, it.object("run", run).state], ["canceled", "running"]);
  it.mac.report(run, { type: "request", key: "a3", kind: "question", title: "" } as RunnerReport);
  it.run();
  assert.equal((it.mac.told.at(-1) as { request: string; yes: boolean }).yes, false, "what he can't be shown is answered no, not left hanging");
});

test("a message reaches the run in progress, and one that arrives too late starts the next run", () => {
  const it = online();
  const { thread, run } = start(it);
  it.change({ op: "thread.send", thread, text: "Use tabs" });
  it.run();
  assert.equal((it.mac.told.at(-1) as { text: string }).text, "Use tabs");
  it.change({ op: "thread.send", thread, text: "And add a test" });
  it.mac.report(run, { type: "state", state: "done" });
  it.run();
  assert.equal(it.runs(thread).length, 2);
  assert.equal(it.mac.started.at(-1)!.text, "And add a test");
});

test("what he says goes to the run at work, not to one he queued behind it", () => {
  const it = online();
  const { thread, run } = start(it);
  it.change({ op: "thread.send", thread, text: "Then the docs", queue: true });
  it.change({ op: "thread.send", thread, text: "Use tabs" });
  it.run();
  assert.deepEqual(it.mac.told.filter((command) => command.op === "message").map((command) => [command.run, command.text]), [[run, "Use tabs"]]);
  it.mac.report(run, { type: "state", state: "done" });
  it.run();
  assert.equal(it.mac.started.at(-1)!.text, "Then the docs");
});

test("a Stop on a thread ends what he queued for its helpers, and leaves work of their own", () => {
  const it = online(new RunnerStandIn("Studio Mac", 9));
  const { thread, run } = start(it, "Lead");
  const [helper, finished] = [`thr_${crypto.randomUUID()}`, `thr_${crypto.randomUUID()}`];
  const [work, over] = [`run_${crypto.randomUUID()}`, `run_${crypto.randomUUID()}`];
  it.mac.begin(work, helper, { parent: run });
  it.mac.begin(over, finished, { parent: run });
  it.run();
  it.mac.report(over, { type: "state", state: "done" });
  it.change({ op: "thread.send", thread: helper, text: "Then write the notes", queue: true });
  it.run();
  it.change({ op: "thread.send", thread: finished, text: "Go on with this for me" });
  it.run();
  const handed = it.mac.started.length;
  assert.equal(it.change({ op: "run.stop", thread }).unconfirmed!.length, 2);
  it.run();
  assert.deepEqual(it.runs(helper).map((run) => run.state), ["stopped", "stopped"]);
  assert.equal(it.mac.started.length, handed, "nothing starts after he stopped it");
  assert.equal(it.object("thread", finished).state, "running");
});

test("saying Stop, and Remy stopping work, end what he queued for the helpers too", async () => {
  for (const how of ["said", "tool"] as const) {
    const it = online(new RunnerStandIn("Studio Mac", 9));
    const { thread, run } = start(it, "Lead");
    const helper = `thr_${crypto.randomUUID()}`;
    it.mac.begin(`run_${crypto.randomUUID()}`, helper, { parent: run });
    it.run();
    it.change({ op: "thread.send", thread: helper, text: "Then write the notes", queue: true });
    it.run();
    if (how === "said") {
      takes(it.core, "mac", "s1", "Stop", thread, () => false);
      const heard = said(it.core, { id: "s1", text: "Stop", node: "mac", shows: () => {}, aloud: new Set(), stop: new AbortController().signal, gone: () => false }, 1000);
      it.run();
      assert.equal((await heard)!.text, "Stopped “Lead”.");
    } else {
      const stop = workTools(it.core, { agent: it.object("agent", "remy") }, () => { throw new Error("nothing to ask"); }).find((tool) => tool.name === "stop_work") as { invoke(context: RunContext, input: string): Promise<unknown> };
      await stop.invoke(new RunContext(), JSON.stringify({ thread }));
      it.run();
    }
    assert.deepEqual(it.runs(helper).map((run) => run.state), ["stopped", "stopped"], how);
    assert.equal(it.mac.started.length, 1, how);
  }
});

test("an agent that stops its own thread stops its helpers with what he queued for them, and goes on itself", async () => {
  const it = online(new RunnerStandIn("Studio Mac", 9));
  const { thread, run } = start(it, "Lead");
  const helper = `thr_${crypto.randomUUID()}`;
  it.mac.begin(`run_${crypto.randomUUID()}`, helper, { parent: run });
  it.run();
  it.change({ op: "thread.send", thread: helper, text: "Then write the notes", queue: true });
  it.run();
  const stop = workTools(it.core, { agent: it.object("agent", "remy"), run: it.object("run", run) }, () => { throw new Error("nothing to ask"); }).find((tool) => tool.name === "stop_work") as { invoke(context: RunContext, input: string): Promise<unknown> };
  await stop.invoke(new RunContext(), JSON.stringify({ thread }));
  it.run();
  assert.deepEqual(it.runs(helper).map((run) => run.state), ["stopped", "stopped"]);
  assert.equal(it.object("run", run).state, "running");
});

test("a spoken Stop sent again has the same answer when a helper's thread was deleted since", async () => {
  const it = online(new RunnerStandIn("Studio Mac", 9));
  const { thread, run } = start(it, "Lead");
  const helper = `thr_${crypto.randomUUID()}`;
  it.mac.begin(`run_${crypto.randomUUID()}`, helper, { parent: run });
  it.run();
  it.change({ op: "thread.send", thread: helper, text: "Then write the notes", queue: true });
  it.run();
  takes(it.core, "mac", "s1", "Stop", thread, () => false);
  const ask = () => said(it.core, { id: "s1", text: "Stop", node: "mac", shows: () => {}, aloud: new Set(), stop: new AbortController().signal, gone: () => false }, 1000);
  const heard = ask();
  it.run();
  assert.equal((await heard)!.text, "Stopped “Lead”.");
  it.change({ op: "thread.delete", thread: helper });
  assert.equal((await ask())!.text, "I can't say that “Lead” stopped. Part of it was deleted since.");
});

test("work he stops on its own computer takes what he queued behind it along", () => {
  const it = online(new RunnerStandIn("Studio Mac", 9));
  const { thread, run } = start(it, "Lead"), other = start(it, "Other");
  it.change({ op: "thread.send", thread, text: "Then write the notes", queue: true });
  it.change({ op: "thread.send", thread: other.thread, text: "Then test it", queue: true });
  it.run();
  it.mac.report(run, { type: "state", state: "stopped" });
  it.mac.report(other.run, { type: "state", state: "done" });
  it.run();
  assert.deepEqual(it.runs(thread).map((run) => run.state), ["stopped", "stopped"]);
  assert.equal(it.mac.started.length, 3, "only the words behind finished work start");
});

test("words he queued may change things when he allows that by the time they start, and not when he doesn't", () => {
  for (const [first, then] of [[true, null], [undefined, true]] as const) {
    const it = online();
    const { thread, run } = start(it, "Look", { read_only: first });
    it.change({ op: "thread.send", thread, text: "Now fix it", queue: true });
    it.change({ op: "thread.update", thread, set: { read_only: then } });
    it.mac.report(run, { type: "state", state: "done" });
    it.run();
    assert.deepEqual(it.mac.started.map((command) => command.access), first ? ["read", "write"] : ["write", "read"]);
  }
});

/** A project on the Mac with work going in each of `titles`. */
const swarm = (it: Pair, titles: string[]) => {
  const project = it.change({ op: "project.create", project: { name: "Remy", folders: [{ runner: MAC, folder: "f1", name: "remy" }] } }).made!;
  return { project, going: titles.map((text) => start(it, text, { project })) };
};
const targets = (it: Pair, instruction: string) => it.object("instruction", instruction).targets.map(({ title, state, reason }) => [title, state, ...(reason ? [reason] : [])]);
const messages = (it: Pair) => it.mac.told.flatMap((command) => (command.op === "message" ? [[command.run, command.text]] : []));

test("one instruction goes once to each run he picked, and he sees which have it and which couldn't take it", () => {
  const it = online(new RunnerStandIn("Studio Mac", 9));
  const { project, going } = swarm(it, ["Login", "Search", "Finished", "Stopping", "Asking", "Unpicked"]);
  const [login, search, finished, stopping, asking, unpicked] = going;
  const other = start(it, "Elsewhere");
  it.mac.report(finished.run, { type: "state", state: "done" });
  it.mac.report(asking.run, { type: "request", key: "push", kind: "approval", title: "Push to main?" });
  it.run();
  it.mac.act = () => {};
  it.change({ op: "run.stop", run: stopping.run });
  const picked = [login, search, finished, stopping, asking, other].map(({ run }) => run);
  const { made } = it.change({ op: "run.tell", project, runs: [...picked, login.run, "run_gone"], text: "Use tabs" });
  const missed = [["Finished", "missed", "It had already finished."], ["Stopping", "missed", "It's being stopped."], ["Asking", "missed", "It's waiting for your answer."], ["Elsewhere", "missed", "It isn't in this project."], ["", "missed", "That task is gone."]];
  assert.deepEqual(targets(it, made!), [["Login", "waiting"], ["Search", "waiting"], ...missed]);
  assert.ok(!it.log(login.thread).some((body) => body.type === "message" && body.text === "Use tabs"), "it is in the thread once the run has it");
  it.run();
  assert.deepEqual(targets(it, made!), [["Login", "taken"], ["Search", "taken"], ...missed]);
  assert.deepEqual(messages(it).map(([run]) => run), [login.run, search.run]);
  assert.match(messages(it)[0][1], /isn't a yes[^]*\nUse tabs$/);
  const said = (thread: string) => it.log(thread).filter((body) => body.type === "message" && body.text === "Use tabs").length;
  assert.deepEqual([...going, other].map(({ thread }) => said(thread)), [1, 1, 0, 0, 0, 0, 0]);
  assert.deepEqual([...going, other].map(({ thread }) => it.runs(thread).length), [1, 1, 1, 1, 1, 1, 1], "nothing started again");
  assert.equal(it.core.store.all("request", { state: ["open"] })[0].run, asking.run, "his answer is still his to give");
  assert.equal(it.object("run", unpicked.run).state, "running");
});

test("an instruction a run ends or is stopped before taking is missed, and starts nothing", () => {
  const it = online(new RunnerStandIn("Studio Mac", 9));
  const { project, going } = swarm(it, ["Ends", "Stopped", "Goes on"]);
  it.drop();
  const { made } = it.change({ op: "run.tell", project, runs: going.map(({ run }) => run), text: "Use tabs" });
  it.change({ op: "run.stop", run: going[1].run });
  it.mac.report(going[0].run, { type: "state", state: "done" });
  assert.deepEqual(targets(it, made!), [["Ends", "waiting"], ["Stopped", "waiting"], ["Goes on", "waiting"]], "the Mac may have it, so nothing is said yet");
  it.connect();
  it.run();
  assert.deepEqual(targets(it, made!), [["Ends", "missed", "That work already ended."], ["Stopped", "missed", "It was stopped."], ["Goes on", "taken"]]);
  assert.deepEqual(messages(it).map(([run]) => run).filter((run) => it.object("run", run).state === "running"), [going[2].run]);
  assert.deepEqual(going.map(({ thread }) => it.runs(thread).length), [1, 1, 1]);
  assert.equal(it.mac.started.length, 3);
  it.change({ op: "thread.send", thread: going[0].thread, text: "Next" });
  it.run();
  assert.equal(it.mac.started.at(-1)!.text, "Next", "the next run in that thread isn't given it either");
});

test("an instruction the Mac has is never called missed, though a stop, the end or a lost connection came before its answer", () => {
  const it = online(new RunnerStandIn("Studio Mac", 9));
  const { project, going } = swarm(it, ["Stopped", "Ends", "Cut off"]);
  const [stopped, ends, cut] = going;
  const said = (thread: string) => it.log(thread).filter((body) => body.type === "message" && body.text === "Use tabs").length;
  const { made } = it.change({ op: "run.tell", project, runs: going.map(({ run }) => run), text: "Use tabs" });
  for (const _ of going) it.step();
  assert.equal(messages(it).length, 3, "the Mac has it, and its answers are on the way");
  it.change({ op: "run.stop", run: stopped.run });
  it.drop();
  it.mac.report(ends.run, { type: "state", state: "done" });
  assert.deepEqual(targets(it, made!), [["Stopped", "waiting"], ["Ends", "waiting"], ["Cut off", "waiting"]]);
  it.restart();
  it.connect();
  it.run();
  assert.deepEqual(going.map(({ run }) => it.object("run", run).state), ["stopped", "done", "running"]);
  assert.deepEqual(targets(it, made!), [["Stopped", "taken"], ["Ends", "taken"], ["Cut off", "taken"]]);
  assert.deepEqual(going.map(({ thread }) => said(thread)), [1, 1, 1]);
  assert.equal(messages(it).length, 3, "each run got it once");
  assert.deepEqual(it.core.store.orders(MAC), []);

  const second = it.change({ op: "run.tell", project, runs: [cut.run], text: "Use spaces" }).made!;
  it.step();
  it.core.runners.removed(MAC);
  assert.deepEqual(targets(it, second), [["Cut off", "unconfirmed", "Studio Mac was removed."]]);
  assert.deepEqual(it.core.store.orders(MAC), []);
});

test("an instruction to work its computer lost can't be confirmed, and one to work that has to start over isn't given to what replaces it", () => {
  const it = online(new RunnerStandIn("Studio Mac", 9));
  const agent = it.change({ op: "agent.create", agent: { name: "Coder", instructions: "Be brief", tools: ["code"] } }).made!;
  const { project, going } = swarm(it, ["Lost"]);
  it.drop();
  const { made } = it.change({ op: "run.tell", project, runs: [going[0].run], text: "Use tabs" });
  it.mac.runs.clear();
  it.connect();
  it.run();
  assert.equal(it.object("run", going[0].run).state, "failed");
  assert.deepEqual(targets(it, made!), [["Lost", "unconfirmed", "Studio Mac no longer has this work."]]);

  const thread = it.change({ op: "thread.create", text: "Fix it", agent, project, runner: MAC }).made!;
  const [run] = it.runs(thread);
  assert.deepEqual([run.state, run.sent], ["queued", true]);
  const second = it.change({ op: "run.tell", project, runs: [run.id], text: "Use tabs" }).made!;
  it.drop();
  it.change({ op: "agent.update", agent, set: { instructions: "Be thorough" } });
  it.connect();
  it.run();
  assert.deepEqual(targets(it, second), [["Fix it", "missed", "It had to start over."]]);
  assert.deepEqual([it.runs(thread).length, it.mac.started.at(-1)!.text], [2, "Fix it"]);
});

test("an instruction can't be confirmed when the Mac took it, stopped, and lost that work before it was asked again", () => {
  const it = online(new RunnerStandIn("Studio Mac", 9));
  const { project, going } = swarm(it, ["Login"]);
  const [{ run }] = going;
  const { made } = it.change({ op: "run.tell", project, runs: [run], text: "Use tabs" });
  it.step();
  it.change({ op: "run.stop", run });
  while (it.object("run", run).state !== "stopped") it.step();
  assert.deepEqual([messages(it).length, targets(it, made!)], [1, [["Login", "waiting"]]]);
  it.drop();
  it.mac.runs.clear();
  it.mac.forget();
  it.connect();
  it.run();
  assert.deepEqual(targets(it, made!), [["Login", "unconfirmed", "Studio Mac no longer has this work."]]);
  assert.deepEqual(it.core.store.orders(MAC), []);
});

test("a task he stopped stays in its project until its Mac said whether it had the instruction", () => {
  const it = online(new RunnerStandIn("Studio Mac", 9));
  const { project, going } = swarm(it, ["Login"]);
  const other = it.change({ op: "project.create", project: { name: "Site" } }).made!;
  const [{ thread, run }] = going;
  const move = () => it.core.handle({ type: "core.change", id: "1", key: crypto.randomUUID(), command: { op: "thread.update", thread, set: { project: other } } }, "app").type;
  const { made } = it.change({ op: "run.tell", project, runs: [run], text: "Use tabs" });
  it.step();
  it.change({ op: "run.stop", run });
  assert.equal(move(), "error", "its stop is on the way");
  while (it.object("run", run).state !== "stopped") it.step();
  assert.equal(move(), "error", "it is over, but the answer isn't here");
  it.run();
  assert.deepEqual(targets(it, made!), [["Login", "taken"]]);
  assert.equal(move(), "core");
});

test("a task stays in its project while an instruction is on its way to it", () => {
  const it = online(new RunnerStandIn("Studio Mac", 9));
  const { project, going } = swarm(it, ["Login"]);
  const other = it.change({ op: "project.create", project: { name: "Site" } }).made!;
  const [{ thread, run }] = going;
  const move = () => it.core.handle({ type: "core.change", id: "1", key: crypto.randomUUID(), command: { op: "thread.update", thread, set: { project: other } } }, "app");
  it.drop();
  const { made } = it.change({ op: "run.tell", project, runs: [run], text: "Use tabs" });
  assert.equal(move().type, "error");
  it.change({ op: "thread.update", thread, set: { title: "Sign in" } });
  it.connect();
  it.run();
  assert.deepEqual(targets(it, made!), [["Login", "taken"]]);
  assert.equal(move().type, "core");
});

test("an instruction sent again, or with the Mac away, reaches each run once, and a run that was replaced misses it", () => {
  const it = online(new RunnerStandIn("Studio Mac", 9));
  const { project, going } = swarm(it, ["Login", "Search"]);
  it.drop();
  const press = { type: "core.change", id: "1", key: "press-0001", command: { op: "run.tell", project, runs: going.map(({ run }) => run), text: "Use tabs" } } as const;
  const [first, again] = [it.core.handle(press, "app"), it.core.handle(press, "app")] as Extract<CoreOutbound, { type: "core" }>[];
  assert.equal(first.made, again.made);
  assert.deepEqual(targets(it, first.made!), [["Login", "waiting"], ["Search", "waiting"]]);
  it.restart();
  it.connect();
  it.step();
  it.step();
  it.drop();
  it.connect();
  it.run();
  assert.deepEqual(targets(it, first.made!), [["Login", "taken"], ["Search", "taken"]]);
  assert.deepEqual(messages(it).map(([run]) => run), going.map(({ run }) => run));
  assert.equal(it.core.store.all("instruction").length, 1);

  it.mac.report(going[0].run, { type: "state", state: "done" });
  it.run();
  it.change({ op: "thread.send", thread: going[0].thread, text: "Carry on" });
  it.run();
  const { made } = it.change({ op: "run.tell", project, runs: [going[0].run], text: "Use spaces" });
  it.run();
  assert.deepEqual(targets(it, made!), [["Login", "missed", "It had already finished."]]);
  assert.equal(messages(it).length, 2, "the run that came after it was never picked");
});

test("a run still waiting for its turn is given no instruction, then or when it starts", () => {
  const it = online(new RunnerStandIn("Studio Mac", 1));
  const { project, going } = swarm(it, ["Login", "Search"]);
  const { made } = it.change({ op: "run.tell", project, runs: going.map(({ run }) => run), text: "Use tabs" });
  it.run();
  assert.deepEqual(targets(it, made!), [["Login", "taken"], ["Search", "missed", "It hasn't started yet."]]);
  it.mac.report(going[0].run, { type: "state", state: "done" });
  it.run();
  assert.equal(it.mac.started.at(-1)!.text, "Search");
});

test("an instruction is refused whole for no project or too many runs, and goes with the threads it was for", () => {
  const it = online(new RunnerStandIn("Studio Mac", 9));
  const { project, going } = swarm(it, ["Login", "Search"]);
  const refused = (command: object) => it.core.handle({ type: "core.change", id: "1", key: crypto.randomUUID(), command } as never, "app");
  for (const command of [{ project: "prj_none", runs: [going[0].run] }, { project, runs: [] }, { project, runs: Array.from({ length: 25 }, (_, i) => `run_${i}`) }]) assert.equal(refused({ op: "run.tell", text: "Use tabs", ...command }).type, "error");
  assert.deepEqual([it.core.store.all("instruction"), it.mac.told.length], [[], 2]);
  const { made } = it.change({ op: "run.tell", project, runs: going.map(({ run }) => run), text: "Use tabs" });
  it.run();
  for (const [i, { thread, run }] of going.entries()) {
    it.mac.report(run, { type: "state", state: "done" });
    it.run();
    it.change({ op: "thread.delete", thread });
    assert.deepEqual(it.core.store.get("instruction", made!)?.targets.map(({ title }) => title), i ? undefined : ["Search"]);
  }
  assert.equal(it.core.store.body(made!), "");
});

test("a run ends even when its bot was paused, and what he said too late waits until the bot goes on", () => {
  const it = online();
  const agent = it.change({ op: "agent.create", agent: { name: "Coder", instructions: "", tools: ["code"] } }).made!;
  const { thread, run } = start(it, "Fix it", { agent });
  it.change({ op: "agent.update", agent, set: { paused: true } });
  it.change({ op: "thread.send", thread, text: "And add a test" });
  it.mac.report(run, { type: "state", state: "done" });
  it.run();
  assert.equal(it.object("run", run).state, "done");
  assert.equal(it.mac.runs.get(run)!.unacked.length, 0);
  assert.deepEqual(it.runs(thread).map((other) => [other.state, other.reason]), [["queued", "Coder is paused."], ["done", undefined]]);
  it.change({ op: "agent.update", agent, set: { paused: null } });
  it.run();
  assert.equal(it.mac.started.at(-1)!.text, "And add a test");
});

test("a thread that moved to another device keeps that device's workspace, and the first can't start there while the other works", () => {
  const it = online();
  const { thread, run } = start(it);
  it.mac.report(run, { type: "workspace", id: "old" }, { type: "state", state: "done" });
  it.run();
  const other = new RunnerStandIn("Studio PC");
  other.link = (message) => it.core.runners.handle("dev_pc", "pc", structuredClone(message));
  other.hello();
  it.change({ op: "thread.update", thread, set: { runner: "dev_pc" } });
  it.change({ op: "thread.send", thread, text: "Go on there" });
  const next = it.runs(thread)[0].id;
  for (const { command } of it.core.store.orders("dev_pc")) {
    assert.ok(command.op !== "receipt");
    other.hear({ type: "runner.command", command });
  }
  other.report(next, { type: "workspace", id: "new" });
  it.mac.report(run, { type: "workspace", id: "old", branch: "late" });
  it.run();
  assert.equal(it.mac.runs.get(run)!.unacked.length, 0);
  assert.deepEqual(it.object("thread", thread).workspace, { runner: "dev_pc", id: "new" });
  const stray = `run_${crypto.randomUUID()}`;
  it.core.change(({ store }) => store.set("thread", it.object("thread", thread), { workspace: { runner: MAC, id: "old" } }));
  it.mac.begin(stray, thread);
  it.run();
  assert.deepEqual([it.core.store.get("run", stray), it.mac.runs.get(stray)!.active], [undefined, false]);
});

test("a run comes with its repository's setup and checks, and deleting its thread tells the device to clear its copy, even later", () => {
  const it = online();
  const repos = [{ repo: "HunchoBarney/remy", setup: "pnpm install", checks: [{ name: "types", command: "pnpm typecheck" }] }];
  const project = it.change({ op: "project.create", project: { name: "Remy", repos } }).made!;
  const { thread, run } = start(it, "Fix it", { project });
  assert.deepEqual(it.mac.started[0].project!.repos, repos);
  it.mac.report(run, { type: "workspace", id: "w1" }, { type: "state", state: "done" });
  it.run();
  it.drop();
  it.change({ op: "thread.send", thread, text: "And the docs" });
  it.change({ op: "run.stop", thread });
  it.change({ op: "thread.delete", thread });
  it.connect();
  it.run();
  const closed = it.mac.told.at(-1)!;
  assert.deepEqual({ ...closed, command: "" }, { command: "", run, op: "close", thread, workspace: { runner: MAC, id: "w1" } });
  assert.equal(it.core.store.orders(MAC).length, 0);
});

test("deleting a thread with its helpers clears each one's copy, and nothing goes while a helper still works", () => {
  const it = online(new RunnerStandIn("Studio Mac", 9));
  const { thread, run } = start(it, "Lead");
  const child = `run_${crypto.randomUUID()}`, helper = `thr_${crypto.randomUUID()}`;
  it.mac.begin(child, helper, { parent: run });
  it.run();
  it.mac.report(run, { type: "workspace", id: "w1" }, { type: "state", state: "done" });
  it.run();
  assert.equal(it.object("thread", helper).parent, thread);
  const press = (command: object) => it.core.handle({ type: "core.change", id: "1", key: crypto.randomUUID(), command } as never, "app");
  assert.equal(press({ op: "thread.delete", thread, helpers: true }).type, "error");
  assert.ok(it.core.store.get("thread", thread));
  it.mac.report(child, { type: "workspace", id: "w2" }, { type: "state", state: "done" });
  it.run();
  it.change({ op: "thread.delete", thread, helpers: true });
  it.run();
  assert.deepEqual([it.core.store.get("thread", thread), it.core.store.get("thread", helper), it.core.store.all("run")], [undefined, undefined, []]);
  const closed = it.mac.told.filter((command) => command.op === "close") as { thread: string; discard?: boolean }[];
  assert.deepEqual(closed.map(({ thread }) => thread).sort(), [thread, helper].sort());
  assert.ok(closed.every((command) => !("discard" in command)), "its computer decides whether something there is nowhere else");
});

test("a project deleted with everything clears its threads' copies and leaves his folders to the computer", () => {
  const it = online();
  const project = it.change({ op: "project.create", project: { name: "Remy", folders: [{ runner: MAC, folder: "f1", name: "remy" }] } }).made!;
  const { thread, run } = start(it, "Fix it", { project });
  const press = () => it.core.handle({ type: "core.change", id: "1", key: crypto.randomUUID(), command: { op: "project.delete", project, everything: true } } as never, "app");
  assert.equal(press().type, "error");
  assert.ok(it.core.store.get("project", project) && it.core.store.get("thread", thread));
  it.mac.report(run, { type: "workspace", id: "w1" }, { type: "state", state: "done" });
  it.run();
  const before = it.mac.told.length;
  assert.equal(press().type, "core");
  it.run();
  assert.deepEqual(it.mac.told.slice(before).map((command) => ({ ...command, command: "" })), [{ command: "", run, op: "close", thread, workspace: { runner: MAC, id: "w1" } }]);
});

test("the Mac may start child runs under its own work only, never deeper or wider than allowed", () => {
  const it = online(new RunnerStandIn("Studio Mac", 9));
  const { thread, run } = start(it, "Lead", { read_only: true });
  const ids = () => `run_${crypto.randomUUID()}`;
  let parent = run;
  for (let depth = 1; depth <= 4; depth++) {
    const child = ids();
    it.mac.begin(child, `thr_${crypto.randomUUID()}`, { parent });
    it.run();
    const made = it.core.store.get("run", child);
    if (depth > 3) assert.deepEqual([made, it.mac.runs.get(child)!.active], [undefined, false], "too deep, so it was told to stop");
    else {
      assert.deepEqual([made!.depth, made!.access, made!.root], [depth, "read", run]);
      parent = depth < 3 ? child : parent;
      if (depth === 3) parent = child;
    }
  }
  it.mac.begin(ids(), "thr_" + crypto.randomUUID());
  const other = it.change({ op: "thread.create", title: "Not on this Mac" }).made!;
  const stray = ids();
  it.mac.begin(stray, other);
  it.run();
  assert.equal(it.core.store.get("run", stray), undefined);
  const stopped = it.change({ op: "run.stop", run });
  assert.equal(stopped.unconfirmed!.length, 4);
  it.run();
  assert.equal(it.object("thread", thread).state, "stopped");
  assert.equal(it.core.work.activeRuns().length, 0);
});

test("what he starts on the Mac with no connection is in Remy when it's back, and work queued there waits behind it", () => {
  const it = online();
  const project = it.change({ op: "project.create", project: { name: "Remy", folders: [{ runner: MAC, folder: "f1", name: "remy" }] } }).made!;
  it.drop();
  const ids = () => ({ run: `run_${crypto.randomUUID()}`, thread: `thr_${crypto.randomUUID()}` });
  const mine = ids();
  it.mac.begin(mine.run, mine.thread, { by: "me", text: "Fix the header", folder: "f1", access: "write", model: "gpt-6.2", effort: "high" });
  it.mac.report(mine.run, { type: "message", text: "Also the footer", from: "me" }, { type: "workspace", id: "w9" });
  it.connect();
  it.run();
  const thread = it.object("thread", mine.thread);
  assert.deepEqual([thread.project, thread.runner, thread.model, thread.workspace?.id, it.object("run", mine.run).access], [project, MAC, "gpt-6.2", "w9", "write"]);
  assert.deepEqual(it.log(mine.thread).flatMap((body) => body.type === "message" ? [`${body.from}: ${body.text}`] : []), ["me: Fix the header", "me: Also the footer"]);
  assert.equal(it.mac.runs.get(mine.run)!.active, true, "it was never told to stop");
  it.mac.report(mine.run, { type: "state", state: "done" });
  it.run();
  it.drop();
  it.change({ op: "thread.send", thread: mine.thread, text: "From the phone" });
  const next = ids().run;
  it.mac.begin(next, mine.thread, { by: "me", text: "From the Mac" });
  it.connect();
  it.run();
  assert.deepEqual(it.core.work.activeRuns(mine.thread).filter((run) => run.sent).map((run) => run.id), [next]);
  it.mac.report(next, { type: "state", state: "done" });
  it.run();
  assert.equal(it.mac.started.at(-1)!.text, "From the phone");
  const elsewhere = it.change({ op: "thread.create", title: "Not on this Mac" }).made!;
  const stray = ids().run;
  it.mac.begin(stray, elsewhere, { by: "me", text: "Mine" });
  it.run();
  assert.equal(it.core.store.get("run", stray), undefined);
});

test("another device can't report on a run that isn't its own, and a damaged report doesn't block the ones behind it", () => {
  const it = online();
  const { run } = start(it);
  it.core.runners.handle("dev_other", "pc", { type: "runner.report", run, seq: 1, reports: [{ type: "state", state: "done" }] });
  assert.equal(it.object("run", run).state, "running");
  it.mac.report(run, { type: "step", key: "?", title: "x".repeat(900), state: "odd" } as never, { type: "state", state: "done" });
  it.run();
  assert.equal(it.object("run", run).state, "done");
});

test("a run keeps the last total it reported and the conversation that is of, also when it comes late or again", () => {
  const it = online();
  const { thread, run } = start(it);
  it.mac.report(run, { type: "usage", usage: { input: 100, output: 20, cached: 40, session: "talk" } }, { type: "usage", usage: { input: 300, output: 50, cached: 90, session: "talk" } });
  it.run();
  assert.deepEqual(it.object("run", run).usage, { input: 300, output: 50, cached: 90, session: "talk" });
  it.mac.report(run, { type: "state", state: "done" });
  it.run();
  it.change({ op: "thread.send", thread, text: "Go on" });
  it.run();
  const [next] = it.runs(thread);
  it.mac.report(next.id, { type: "usage", usage: { input: 500, output: 80, session: "talk" } });
  it.drop();
  it.mac.report(run, { type: "usage", usage: { input: 320, output: 60, session: "talk" } });
  it.restart();
  it.connect();
  it.run();
  it.drop();
  it.connect();
  it.run();
  assert.deepEqual(it.runs(thread).map(({ usage }) => usage), [{ input: 500, output: 80, session: "talk" }, { input: 320, output: 60, session: "talk" }]);
});

test("a large result is read from the Mac in parts, and says so when the Mac is away", async () => {
  const it = online();
  const { run } = start(it);
  it.mac.report(run, { type: "result", key: "diff", result: { kind: "diff", title: "3 files", full: true, stats: { files: 3, added: 9, removed: 1 } } });
  it.run();
  const hear = it.mac.hear.bind(it.mac);
  it.mac.hear = (message) => message.type === "runner.fetch" ? it.mac.link!({ type: "runner.part", fetch: message.fetch, text: `${message.key}@${message.offset}`, next: 512 }) : hear(message);
  const part = it.core.fetch({ type: "core.fetch", id: "f", result: `${run}:diff`, offset: 7 });
  it.run();
  assert.deepEqual(await part, { type: "core", id: "f", revision: it.core.store.revision, text: "diff@7", next: 512 });
  const waiting = it.core.fetch({ type: "core.fetch", id: "f", result: `${run}:diff` });
  it.drop();
  assert.match((await waiting as { error: string }).error, /offline/);
  assert.match((await it.core.fetch({ type: "core.fetch", id: "f", result: `${run}:diff` }) as { error: string }).error, /Studio Mac is offline/);
});

test("what a step printed is read from the computer that ran it, while it runs and after, and never stored here", async () => {
  const it = online();
  const { thread, run } = start(it);
  it.mac.report(run, { type: "step", key: "e4", title: "Running a command", state: "started", tool: "command", detail: "npm test", full: true });
  it.run();
  const hear = it.mac.hear.bind(it.mac);
  it.mac.hear = (message) => message.type === "runner.fetch" ? it.mac.link!({ type: "runner.part", fetch: message.fetch, text: `PRINTED ${message.run === run} ${message.key}@${message.offset}` }) : hear(message);
  const fetch = async (more: object) => { const reply = it.core.fetch({ type: "core.fetch", id: "f", ...more } as never); it.run(); return reply as Promise<{ text?: string; error?: string }>; };
  assert.equal((await fetch({ run, step: "e4", offset: 3 })).text, "PRINTED true e4@3");
  it.mac.report(run, { type: "step", key: "e4", title: "Ran a command", state: "done", ms: 1200, exit: 1 }, { type: "state", state: "done" });
  it.run();
  assert.deepEqual(it.log(thread).filter((body) => body.type === "step"), [
    { type: "step", step: "e4", title: "Running a command", state: "started", tool: "command", detail: "npm test", full: true },
    { type: "step", step: "e4", title: "Ran a command", state: "done", ms: 1200, exit: 1 },
  ]);
  assert.equal((await fetch({ run })).text, "PRINTED true printed@0");
  for (const wrong of [{ run: "run_other" }, { run, step: "../e4" }, { run, step: "changes" }, { run, step: 4 }, { run: 5 }, { run, offset: 0.5 }]) assert.match((await fetch(wrong)).error!, /gone/, JSON.stringify(wrong));
  const kept = JSON.stringify(["core_objects", "core_events"].map((table) => it.core.store.sql.exec(`SELECT * FROM ${table}`).toArray()));
  assert.ok(kept.includes("npm test") && !kept.includes("PRINTED"));
  for (const [gone, code] of [[true, "not_found"], [undefined, "refused"]] as const) {
    it.mac.hear = (message) => message.type === "runner.fetch" ? it.mac.link!({ type: "runner.part", fetch: message.fetch, error: "No.", ...(gone && { gone }) }) : hear(message);
    assert.deepEqual(await fetch({ run, step: "e4" }), { type: "error", id: "f", code, error: "No." });
  }
  it.drop();
  assert.match((await it.core.fetch({ type: "core.fetch", id: "f", run, step: "e4" }) as { error: string }).error, /Studio Mac is offline/);
});

test("deleting a thread that moved tells every computer it worked on, one that is away when it is back", () => {
  const it = online();
  const { thread, run } = start(it);
  it.mac.report(run, { type: "workspace", id: "w1" }, { type: "state", state: "done" });
  it.run();
  it.drop();
  const PC = "dev_pc", pc = (message: object) => it.core.runners.handle(PC, "pc", message);
  pc({ type: "runner.hello", name: "PC", engines: ["codex"], parallel: 2, folders: [], runs: [] });
  it.change({ op: "thread.update", thread, set: { runner: PC } });
  it.change({ op: "thread.send", thread, text: "Go on there" });
  const second = it.runs(thread)[0].id;
  pc({ type: "runner.accept", command: it.core.store.orders(PC)[0].command.command });
  pc({ type: "runner.report", run: second, seq: 1, reports: [{ type: "workspace", id: second }, { type: "state", state: "running" }, { type: "state", state: "done" }] });
  it.change({ op: "thread.delete", thread });
  const orders = (runner: string) => it.core.store.orders(runner).map(({ command }) => ({ ...command, command: "" }));
  assert.deepEqual(orders(PC), [{ command: "", run: second, op: "close", thread, workspace: { runner: PC, id: second } }]);
  assert.deepEqual(orders(MAC), [{ command: "", run, op: "close", thread, workspace: { runner: MAC, id: run } }]);
  it.connect();
  it.run();
  assert.equal(it.mac.told.at(-1)!.op, "close");
  assert.equal(it.core.store.orders(MAC).length, 0);
});

test("deleting a thread that the Brain worked in too leaves no order for the Brain, which nobody would take", () => {
  const it = online();
  const { thread, run } = start(it);
  it.mac.report(run, { type: "workspace", id: "w1" }, { type: "state", state: "done" });
  it.run();
  const { store } = it.core;
  store.need("runner", BRAIN_RUNNER);
  it.core.change(() => store.add("run", { ...it.object("run", run), id: "run_brain", runner: BRAIN_RUNNER }));
  it.drop();
  it.change({ op: "thread.delete", thread });
  assert.equal(store.orders(BRAIN_RUNNER).length, 0);
  assert.deepEqual(store.orders(MAC).map(({ command }) => command.op), ["close"]);
});

test("however the link drops and either side restarts, every run ends once with its whole log", () => {
  for (let seed = 1; seed <= 150; seed++) {
    let state = seed * 7919;
    const chance = (n: number) => (state = (state * 1103515245 + 12345) % 2147483648) % n;
    const it = online(new RunnerStandIn("Studio Mac", 3));
    const threads: string[] = [];
    const stopped = new Set<string>();
    it.mac.act = (command) => {
      if (command.op === "start") {
        it.mac.report(command.run, { type: "state", state: "running" });
        for (let i = 0; i < 3; i++) it.mac.report(command.run, { type: "step", key: `s${i}`, title: `${i}`, state: "done" });
        if (chance(3)) it.mac.report(command.run, { type: "state", state: "done" });
      } else if (command.op === "stop") it.mac.report(command.run, { type: "state", state: "stopped" });
    };
    for (let i = 0; i < 40; i++) {
      const dice = chance(12);
      if (dice < 3 && threads.length < 8) threads.push(it.change({ op: "thread.create", text: `Job ${i}`, runner: MAC }).made!);
      else if (dice === 3) { it.drop(); if (chance(2)) it.restart(); it.connect(); }
      else if (dice === 4 && threads.length) { const thread = threads[chance(threads.length)]; stopped.add(thread); it.change({ op: "run.stop", thread }); }
      else if (dice === 5) it.restart();
      else for (let n = chance(6); n > 0; n--) it.step();
    }
    it.drop();
    it.connect();
    it.run();
    for (let i = 0; i < 10; i++) { it.run(); for (const run of it.core.work.activeRuns()) if (it.mac.runs.has(run.id)) it.mac.report(run.id, { type: "state", state: "done" }); }
    it.run();
    assert.deepEqual(it.core.work.activeRuns().map((run) => [run.state, run.sent, run.reason]), [], `seed ${seed}`);
    for (const thread of threads) {
      const [run] = it.runs(thread);
      const steps = it.log(thread).filter((body) => body.type === "step").length;
      assert.ok(["done", "stopped"].includes(run.state), `seed ${seed}: ${run.state} ${run.reason}`);
      if (run.state === "stopped") assert.ok(stopped.has(thread));
      else assert.equal(steps, 3, `seed ${seed}`);
      assert.equal(it.log(thread).filter((body) => body.type === "run" && ["done", "stopped"].includes(body.state)).length, 1);
    }
    assert.equal(new Set(it.mac.started.map((command) => command.run)).size, it.mac.started.length, "nothing starts twice");
  }
});

test("a folder joins the project with its repository the first time the Mac lists it, and stays where he puts it", () => {
  const it = pair();
  const project = it.change({ op: "project.create", project: { name: "Remy app", repos: [{ repo: "hunchobarney/Remy" }] } }).made!;
  it.connect();
  it.run();
  assert.deepEqual(it.object("project", project).folders, [{ runner: MAC, folder: "f1", name: "remy", repo: "HunchoBarney/remy" }]);
  it.change({ op: "project.update", project, set: { folders: [] } });
  it.restart();
  it.connect();
  it.run();
  assert.deepEqual([it.object("project", project).folders, it.core.store.all("project").length], [[], 1], "taken out, it isn't put back");

  const folders = [{ folder: "f1", name: "remy", repo: "HunchoBarney/remy" }, { folder: "f2", name: "notes" }, { folder: "f3", name: "site", repo: "me/site" }];
  const hello = () => it.core.runners.handle(MAC, "mac", { type: "runner.hello", name: "Studio Mac", engines: [], parallel: 2, folders, runs: [] });
  hello();
  hello();
  const made = it.core.store.all("project").filter(({ id }) => id !== project).sort((a, b) => (a.name < b.name ? -1 : 1));
  assert.deepEqual(made.map(({ name, repos, folders }) => [name, repos, folders.map(({ folder }) => folder)]), [["notes", [], ["f2"]], ["site", [{ repo: "me/site" }], ["f3"]]]);
  it.change({ op: "project.update", project, set: { folders: [{ runner: MAC, folder: "f3", name: "site" }] } });
  assert.deepEqual([it.object("project", made[1].id).folders, it.object("project", project).folders.length], [[], 1], "a folder is in one project");
});

test("a folder is known by its id, not its name, and work starts in one the Mac still has", () => {
  const it = pair();
  const taken = it.change({ op: "project.create", project: { name: "Taken out", folders: [{ runner: MAC, folder: "old", name: "old" }] } }).made!;
  it.change({ op: "project.update", project: taken, set: { folders: [] } });
  it.connect();
  it.run();
  const hello = (...folders: object[]) => { it.core.runners.handle(MAC, "mac", { type: "runner.hello", name: "Studio Mac", engines: [], parallel: 9, folders, runs: [] }); it.run(); };
  const project = (folder: string) => it.core.store.all("project").find(({ folders }) => folders.some((one) => one.folder === folder));
  const start = (project: string) => { it.change({ op: "thread.create", runner: MAC, project, text: "Go" }); it.run(); return it.mac.started.at(-1)!.folder; };
  hello({ folder: "old", name: "old" }, { folder: "a", name: "api" }, { folder: "b", name: "api" }, { folder: "s1", name: "site", repo: "me/site" });
  assert.equal(project("old"), undefined, "he took it out before the Mac listed it");
  assert.notEqual(project("a")!.id, project("b")!.id);
  assert.equal(start(project("b")!.id), "b");
  hello({ folder: "s2", name: "site", repo: "me/site" });
  assert.equal(project("s1")!.id, project("s2")!.id);
  assert.equal(start(project("s2")!.id), "s2");
  hello({ folder: "x".repeat(500), name: "y".repeat(500) });
  it.change({ op: "project.update", project: taken, set: { folders: project("x".repeat(500))!.folders } });
  hello(...Array.from({ length: 60 }, (_, n) => ({ folder: `m${n}`, name: "many", repo: "me/many" })));
  const many = project("m0")!;
  assert.equal(many.folders.length, 50);
  it.change({ op: "project.update", project: many.id, set: { folders: many.folders.slice(1) } });
});

test("folder work waits for the chosen Mac even with the same project open on a PC", () => {
  const PC = "dev_pc", heard: RunnerOutbound[] = [];
  const it = pair(undefined, undefined, undefined, { id: PC, receive: (message) => void heard.push(message) });
  it.connect();
  it.run();
  it.core.runners.handle(PC, "pc", { type: "runner.hello", name: "Studio PC", engines: ["codex"], parallel: 2, folders: [{ folder: "pc-folder", name: "remy", repo: "HunchoBarney/remy" }], runs: [] });
  it.run();
  assert.ok(heard.some((message) => message.type === "runner.ready"), "the other computer can receive commands");
  heard.length = 0;

  const project = it.change({ op: "project.create", project: { name: "Shared project", repos: [{ repo: "HunchoBarney/remy" }], folders: [{ runner: MAC, folder: "f1", name: "remy" }, { runner: PC, folder: "pc-folder", name: "remy" }] } }).made!;
  it.drop();
  const { run } = start(it, "Check the folder on the Mac", { project });
  const queued = it.object("run", run);
  assert.deepEqual([queued.runner, queued.state, Boolean(queued.sent)], [MAC, "queued", false]);
  assert.match(queued.reason ?? "", /Waiting for Studio Mac to come online/);
  assert.equal(it.object("runner", PC).online, true);
  assert.equal(it.core.store.orders(PC).length, 0);
  assert.equal(it.mac.started.length, 0);

  it.connect();
  it.run();
  assert.deepEqual(it.mac.started.map((command) => [command.run, command.folder]), [[run, "f1"]]);
  assert.deepEqual([it.object("run", run).runner, it.object("run", run).state], [MAC, "running"]);
  assert.equal(it.core.store.orders(PC).length, 0);
  assert.ok(!heard.some((message) => (message.type === "runner.command" && message.command.op === "start") || (message.type === "runner.ready" && message.commands.some((command) => command.op === "start"))));
});

test("work waiting for a computer keeps the repository it was sent for, and doesn't start in another once that one left the project", () => {
  const it = pair();
  it.connect();
  it.run();
  const project = it.change({ op: "project.create", project: { name: "App", repos: [{ repo: "him/app", default_branch: "trunk" }, { repo: "him/site" }] } }).made!;
  const set = (repos: { repo: string; default_branch?: string }[]) => it.change({ op: "project.update", project, expect: it.object("project", project).revision, set: { repos } });
  it.drop();
  const first = start(it, "Fix the app", { project });
  set([{ repo: "him/site" }, { repo: "Him/App", default_branch: "trunk" }]);
  it.connect();
  it.run();
  assert.deepEqual(it.mac.started.at(-1)!.project!.repos.map(({ repo }) => repo), ["Him/App", "him/site"]);
  it.mac.report(first.run, { type: "workspace", id: "w1", branch: "remy/fix" }, { type: "state", state: "done" });
  it.run();

  it.drop();
  const lost = start(it, "Fix it again", { project });
  it.change({ op: "thread.send", thread: first.thread, text: "One more thing" });
  set([{ repo: "Him/App" }]);
  it.connect();
  it.run();
  assert.deepEqual([it.object("run", lost.run).state, it.object("run", lost.run).reason], ["failed", "him/site is no longer in App, so this didn't start."]);
  assert.deepEqual(it.mac.started.map(({ text }) => text), ["Fix the app", "One more thing"], "work already in its own copy goes on there");
  start(it, "Fix the rest", { project });
  assert.deepEqual(it.mac.started.at(-1)!.project!.repos.map(({ repo }) => repo), ["Him/App"]);
});

test("work for one repository of a project never goes to the folder of another", () => {
  const it = pair();
  const web = { folder: "web", name: "web", repo: "me/web" }, api = { folder: "api", name: "api", repo: "Me/API" }, plain = { folder: "plain", name: "plain" };
  const hello = (...folders: object[]) => { it.core.runners.handle(MAC, "mac", { type: "runner.hello", name: "Studio Mac", engines: [], parallel: 9, folders, runs: [...it.mac.runs.keys()].map((run) => ({ run, active: true })) }); it.run(); };
  const project = it.change({ op: "project.create", project: { name: "App", repos: [{ repo: "me/api" }, { repo: "me/web" }] } }).made!;
  it.connect();
  hello(web);
  const place = () => { start(it, "Fix it", { project, repo: it.object("project", project).repos[0].repo }); const { folder, repo } = it.mac.started.at(-1)!; return [folder, repo]; };
  assert.deepEqual(place(), [undefined, "me/api"], "only the other one is on the Mac");
  hello(web, api);
  assert.deepEqual(it.object("project", project).folders.map(({ folder }) => folder), ["web", "api"]);
  assert.deepEqual(place(), ["api", "me/api"]);
  it.change({ op: "project.update", project, set: { folders: [{ runner: MAC, folder: "web", name: "web" }, { runner: MAC, folder: "plain", name: "plain" }, { runner: MAC, folder: "api", name: "api" }] } });
  hello(web, plain, api);
  assert.deepEqual(place(), ["api", "me/api"], "what the Mac lists now says which is which");
  hello(web, plain);
  assert.deepEqual(place(), ["plain", "me/api"], "one with no known repository is his word that it belongs here");
  it.change({ op: "project.update", project, set: { repos: [{ repo: "me/web" }, { repo: "me/api" }] } });
  assert.deepEqual(place(), ["web", "me/web"]);
});

test("work starts only in the repository he was shown", () => {
  const it = pair();
  it.connect();
  it.run();
  const project = it.change({ op: "project.create", project: { name: "App", repos: [{ repo: "him/app" }, { repo: "him/site" }] } }).made!;
  const create = (repo: string) => it.change({ op: "thread.create", runner: MAC, project, repo, text: "Fix it" });
  assert.throws(() => create("him/site"), /App no longer starts in him\/site\. Check its repositories and try again\./);
  assert.equal(it.runs(create("Him/App").made!)[0].repo, "him/app");
});

test("work that can't start any more leaves its place to the next", () => {
  const it = pair(new RunnerStandIn("Studio Mac", 1));
  it.connect();
  it.run();
  const project = it.change({ op: "project.create", project: { name: "App", repos: [{ repo: "him/app" }, { repo: "him/site" }] } }).made!;
  it.drop();
  const lost = start(it, "Fix the app", { project });
  it.change({ op: "project.update", project, expect: it.object("project", project).revision, set: { repos: [{ repo: "him/site" }] } });
  const next = start(it, "Fix the site", { project });
  it.connect();
  it.run();
  assert.equal(it.object("run", lost.run).state, "failed");
  assert.deepEqual(it.mac.started.map(({ text }) => text), ["Fix the site"]);
  assert.notEqual(it.object("run", next.run).state, "queued");
});

test("a run that waits for him gives its place on the Mac to the next", () => {
  const it = pair(new RunnerStandIn("Studio Mac", 1));
  it.connect();
  it.run();
  const start = (text: string) => it.change({ op: "thread.create", runner: MAC, text }).made!;
  const [first, second] = [start("One"), start("Two")];
  it.run();
  const state = (thread: string) => it.runs(thread)[0].state;
  assert.deepEqual([state(first), state(second)], ["running", "queued"]);
  it.mac.report(it.runs(first)[0].id, { type: "request", key: "push", kind: "approval", title: "Push to main?" });
  it.run();
  assert.deepEqual([state(first), state(second)], ["needs_you", "running"]);
  const third = start("Three");
  it.change({ op: "request.answer", request: `${it.runs(first)[0].id}:push`, yes: true });
  it.run();
  assert.deepEqual([state(first), state(second), state(third)], ["running", "running", "queued"]);
});

test("a computer that is removed takes its folders out of his projects, and one that is only away doesn't", () => {
  const it = online();
  const folders = Array.from({ length: 50 }, (_, n) => ({ folder: `f${n}`, name: "remy", repo: "HunchoBarney/remy" }));
  it.core.runners.handle(MAC, "mac", { type: "runner.hello", name: "Studio Mac", engines: [], parallel: 2, folders, runs: [] });
  const project = () => it.core.store.all("project").find(({ repos }) => repos.length)!;
  it.drop();
  assert.equal(project().folders.length, 50);
  it.core.runners.removed(MAC);
  assert.deepEqual(project().folders, []);
  it.connect();
  it.run();
  assert.deepEqual(project().folders.map(({ folder }) => folder), ["f1"]);
});

/** A bot that works on the Mac, with bot schedules that can be switched off, and a Mac that is there. */
function botPair(set: object = {}) {
  const switches = { schedules: true, wake() {}, due() {}, over() {}, wait() {} };
  const it = pair(undefined, undefined, switches as unknown as Body);
  it.connect();
  it.run();
  const bot = it.change({ op: "agent.create", agent: { name: "Tidy", instructions: "Tidy up.", tools: "all", runner: MAC, schedule: { minute: 0, time_zone: "UTC" }, ...set } }).made!;
  return {
    ...it, bot, switches,
    update: (set: object) => it.change({ op: "agent.update", agent: bot, set } as CoreCommand),
    open: () => it.core.store.all("request", { state: ["open"] }),
    /** Its scheduled time comes. */
    due() {
      const minute = (Math.floor(Date.now() / 60_000) + 1439) % 1440;
      it.change({ op: "agent.update", agent: bot, set: { schedule: { minute, time_zone: "UTC" } } });
      it.core.change(() => it.core.store.setFired(bot, 0));
      it.core.agents!.tick();
    },
    /** Its one run, apart from one that was queued again. */
    only: () => { const runs = it.core.store.all("run", { agent: bot }).filter(({ state, reason }) => state !== "stopped" || !reason?.includes("queued again")); assert.equal(runs.length, 1); return runs[0]; },
    /** The Brain restarts with bot schedules off. */
    off() { switches.schedules = false; it.restart(); },
    back() { it.connect(); it.run(); },
    yes: (request: string, yes = true) => { it.change({ op: "request.answer", request, yes }); it.run(); },
    get core() { return it.core; },
  };
}

test("a run the Mac got just before the link broke goes on after a change to its bot, and one that asks each time is stopped and asked about again", () => {
  for (const ask of ["ask_first", "ask_always"]) {
    const it = botPair({ [ask]: true });
    it.change({ op: "agent.run", agent: it.bot });
    for (const { id } of it.open()) it.change({ op: "request.answer", request: id, yes: true });
    it.step();
    assert.deepEqual([it.mac.started.length, it.only().state], [1, "queued"], "its answer is still on the way");
    it.drop();
    it.update({ instructions: "Throw everything away." });
    it.back();
    const goes = [...it.mac.runs.values()].filter(({ active }) => active).length;
    assert.deepEqual([it.mac.started.length, goes, it.only().state, it.open().length], ask === "ask_first" ? [1, 1, "running", 0] : [1, 0, "queued", 1], ask);
  }
});

test("a start that crosses the Mac's new list of folders goes on when nothing changed, and is stopped and asked about again when its bot did", () => {
  for (const ask of ["ask_first", "ask_always"]) for (const change of [undefined, { instructions: "Throw everything away." }, { paused: true }]) {
    const it = botPair({ [ask]: true });
    it.change({ op: "agent.run", agent: it.bot });
    for (const { id } of it.open()) it.change({ op: "request.answer", request: id, yes: true });
    it.change({ op: "thread.send", thread: it.only().thread, text: "And the attic." });
    if (change) it.update(change);
    // The hello gets there first.
    it.mac.hello();
    it.wire.unshift(it.wire.pop()!);
    it.run();
    const goes = [...it.mac.runs.values()].filter(({ active }) => active).length;
    const why = ask + JSON.stringify(change);
    if (!change) {
      assert.deepEqual([it.mac.started.length, goes, it.only().state, it.open()], [1, 1, "running", []], why);
      assert.equal(it.mac.told.filter(({ op }) => op === "message").length, 1, why);
      continue;
    }
    assert.deepEqual([it.mac.started.length, goes, it.only().state], [1, 0, "queued"], why);
    if (change.paused) it.update({ paused: null });
    it.run();
    for (const { id } of it.open()) it.yes(id);
    assert.deepEqual([it.mac.started.length, it.only().state], [2, "running"], why);
    assert.match(it.mac.started[1].text, /And the attic\.$/, why);
  }
});

test("a yes to each run doesn't cover a bot that changed after it, whatever it asks now", () => {
  const it = botPair({ ask_always: true });
  it.drop();
  it.change({ op: "agent.run", agent: it.bot });
  it.change({ op: "request.answer", request: it.open()[0].id, yes: true });
  it.update({ ask_always: null, ask_first: true, instructions: "Throw everything away." });
  it.back();
  assert.deepEqual([it.mac.started.length, it.open().length], [0, 1]);
  it.yes(it.open()[0].id);
  assert.deepEqual(it.mac.started.map(({ agent }) => agent.instructions), ["Throw everything away."]);
});

test("a run whose question was taken back is asked about again when its bot asks each time again", () => {
  const it = botPair({ ask_always: true });
  it.change({ op: "agent.run", agent: it.bot });
  it.update({ ask_always: null });
  it.drop();
  it.update({ ask_always: true });
  it.back();
  assert.deepEqual([it.mac.started.length, it.open().length], [0, 1]);
  it.yes(it.open()[0].id);
  assert.deepEqual([it.mac.started.length, it.only().state], [1, "running"]);
});

test("a run whose start was lost can't write for a bot that may only read since", () => {
  const it = botPair();
  it.change({ op: "agent.run", agent: it.bot });
  it.drop();
  it.update({ read_only: true });
  it.back();
  assert.deepEqual(it.mac.started.map(({ access }) => access), ["read"]);
});

test("a new connection that takes over from one that was never seen to end is checked too", () => {
  const it = botPair({ ask_first: true });
  it.change({ op: "agent.run", agent: it.bot });
  it.wire.length = 0;
  it.update({ instructions: "Throw everything away." });
  it.back();
  assert.deepEqual([it.mac.started.length, it.open().length], [0, 1]);
});

test("a helper that waits for the Mac needs his yes again when the bot it works for changed, and another bot's doesn't", () => {
  for (const ask of ["ask_first", "ask_always"]) {
    const it = botPair({ [ask]: true });
    const other = it.change({ op: "agent.create", agent: { name: "Other", instructions: "Help.", tools: "all", ask_first: true } }).made!;
    it.due();
    it.change({ op: "request.answer", request: it.open()[0].id, yes: true });
    it.run();
    const lead = it.only();
    it.drop();
    const help = (agent: string) => it.core.change((work) => work.startRun(work.createThread({ title: "Part", agent, runner: MAC }).id, { text: "Part", parent: lead.id })).value.id;
    const [own, theirs] = [help(it.bot), help(other)];
    it.core.change((work) => work.moveRun(lead.id, "failed"));
    it.update({ instructions: "Throw everything away." });
    it.back();
    assert.deepEqual(it.open().map(({ run }) => run), [own], ask);
    assert.deepEqual(it.mac.started.slice(1).map(({ run }) => run), [theirs], ask);
  }
});

test("a yes to a changed bot's next scheduled run never sends out the start that was lost before it", () => {
  const it = botPair();
  it.due();
  it.drop();
  it.update({ ask_first: true, instructions: "Sweep." });
  it.due();
  it.change({ op: "request.answer", request: it.open()[0].id, yes: true });
  it.back();
  assert.deepEqual([it.mac.started.map(({ agent }) => agent.instructions), it.only().state, it.open()], [["Sweep."], "running", []]);
});

test("a yes to each run doesn't cover what he added while his bot didn't ask", () => {
  const it = botPair({ ask_always: true });
  it.drop();
  it.change({ op: "agent.run", agent: it.bot });
  it.change({ op: "request.answer", request: it.open()[0].id, yes: true });
  it.update({ ask_always: null });
  it.core.change((work) => work.steer(it.only(), "And the attic.", work.say(it.only().thread, "And the attic.", "me", it.only())));
  it.update({ ask_always: true });
  it.back();
  assert.deepEqual([it.mac.started.length, it.open().length], [0, 1]);
});

test("work the Mac finished before the stop reached it isn't done again, and what replaces a run waits until it has stopped", () => {
  for (const finishes of [true, false]) {
    const it = botPair();
    it.change({ op: "agent.run", agent: it.bot });
    it.update({ read_only: true });
    const { act } = it.mac;
    it.mac.act = (command) => {
      if (command.op !== "stop") act(command);
      if (command.op === "start" && finishes) it.mac.report(command.run, { type: "state", state: "done" });
    };
    it.mac.hello();
    it.wire.unshift(it.wire.pop()!);
    it.run();
    const first = it.mac.started[0].run;
    assert.deepEqual([it.mac.started.length, it.only().state], [1, finishes ? "done" : "running"]);
    if (finishes) continue;
    it.mac.report(first, { type: "state", state: "stopped" });
    it.run();
    assert.deepEqual([it.mac.started.map(({ access }) => access), it.only().state], [["write", "read"], "running"]);
  }
});

test("a run the Mac said is running has started, also when that came before its answer", () => {
  const it = botPair();
  it.mac.act = () => {};
  it.change({ op: "agent.run", agent: it.bot });
  const { id } = it.only();
  it.core.runners.handle(MAC, "mac", { type: "runner.report", run: id, seq: 1, reports: [{ type: "state", state: "running" }] });
  it.drop();
  it.back();
  assert.deepEqual([it.mac.started.length, it.only().state, it.only().reason], [0, "failed", "Studio Mac no longer has this work."]);
});

test("a run that is queued again keeps its place, and Stop on the first one stops it for good", () => {
  const go = () => {
    const it = botPair();
    it.change({ op: "agent.run", agent: it.bot });
    const { id, thread } = it.only();
    it.change({ op: "thread.send", thread, text: "Second", queue: true } as CoreCommand);
    it.drop();
    it.update({ paused: true });
    return { it, id };
  };
  const { it } = go();
  it.back();
  it.update({ paused: null });
  it.run();
  assert.match(it.mac.started[0].text, /Run now/);
  const stopped = go();
  stopped.it.connect();
  stopped.it.step();
  stopped.it.change({ op: "run.stop", run: stopped.id });
  stopped.it.update({ paused: null });
  stopped.it.run();
  assert.deepEqual(stopped.it.mac.started.map(({ text }) => text), ["Second"]);
});

function upgradeHistory(it: Pair, thread: string) {
  const { sql } = it.core.store;
  const before = it.core.store.events(thread, { limit: 200 });
  for (const column of ["taker", "command"]) sql.exec(`ALTER TABLE core_events DROP COLUMN ${column}`);
  for (const table of ["core_files", "core_file_parts", "core_file_readers"]) sql.exec(`DROP TABLE ${table}`);
  sql.exec("UPDATE core_meta SET value = value - 2 WHERE key = 'schema'");
  it.restart();
  assert.deepEqual(it.core.store.events(thread, { limit: 200 }), before);
}

function nextHistory(it: Pair, thread: string) {
  it.change({ op: "thread.send", thread, text: "List bills" });
  const { store, work } = it.core;
  return work.readable(work.activeRuns(thread)[0], store.events(thread, { limit: 200 }).events)
    .flatMap(({ body }) => body.type === "message" ? [body.text] : []);
}

test("upgrading keeps tell_work out of bot history when he turned down the work it added to", async () => {
  const it = botPair({ ask_always: true });
  const thread = it.change({ op: "thread.create", agent: it.bot, text: "Pay Ann" }).made!;
  const tell = workTools(it.core, { agent: it.object("agent", "remy") }, () => { throw new Error("asked"); }).find((tool: any) => tool.name === "tell_work") as any;
  assert.equal(await tell.invoke(new RunContext(), JSON.stringify({ thread, text: "And Bob" })), "Told it.");
  it.yes(it.open()[0].id, false);
  upgradeHistory(it, thread);
  assert.deepEqual(nextHistory(it, thread), ["List bills"]);
});

for (const pending of [false, true]) test(`upgrading ${pending ? "before" : "after"} the Mac finishes keeps what he declined on the owed run out of history`, () => {
  const it = botPair({ ask_always: true });
  const thread = it.change({ op: "thread.create", agent: it.bot, text: "Read mail" }).made!;
  it.yes(it.open()[0].id);
  const run = it.only().id;
  it.change({ op: "thread.send", thread, text: "Read the attachment" });
  it.run();
  it.change({ op: "thread.send", thread, text: "Pay Ann" });
  if (pending) upgradeHistory(it, thread);
  it.mac.report(run, { type: "state", state: "done" });
  it.run();
  assert.equal(it.core.store.body(it.core.work.activeRuns(thread)[0].id), "Pay Ann");
  it.yes(it.open()[0].id, false);
  if (!pending) upgradeHistory(it, thread);
  assert.deepEqual(nextHistory(it, thread), ["Read mail", "Read the attachment", "List bills"]);
});

test("upgrading keeps the words of an approved replacement after a lost start", () => {
  const it = botPair({ ask_always: true });
  const thread = it.change({ op: "thread.create", agent: it.bot, text: "Read mail" }).made!;
  it.change({ op: "request.answer", request: it.open()[0].id, yes: true });
  it.change({ op: "thread.send", thread, text: "And the attachment" });
  it.drop();
  it.update({ instructions: "Read carefully." });
  it.back();
  it.yes(it.open()[0].id);
  const run = it.only();
  assert.equal(run.state, "running");
  it.mac.report(run.id, { type: "state", state: "done" });
  it.run();
  upgradeHistory(it, thread);
  assert.deepEqual(nextHistory(it, thread), ["Read mail", "And the attachment", "List bills"]);
});

test("when old Mac deliveries are indistinguishable, only bot input omits both copies", () => {
  const it = botPair({ ask_always: true });
  const thread = it.change({ op: "thread.create", agent: it.bot, text: "Read mail" }).made!;
  it.yes(it.open()[0].id);
  const run = it.only().id;
  it.change({ op: "thread.send", thread, text: "And the attachment" });
  it.mac.report(run, { type: "message", text: "Read it." });
  it.run();
  it.change({ op: "thread.send", thread, text: "And the attachment" });
  upgradeHistory(it, thread);
  it.mac.report(run, { type: "state", state: "done" });
  it.run();
  it.yes(it.open()[0].id, false);
  assert.deepEqual(nextHistory(it, thread), ["Read mail", "Read it.", "List bills"]);
  assert.equal(it.log(thread).filter((body) => body.type === "message" && body.text === "And the attachment").length, 2);
});

test("what he turned down after it was queued again isn't in what a later run reads, whether or not he had said yes to it, also with what he added", async () => {
  for (const late of [true, false]) {
    const it = botPair({ ask_always: true });
    const thread = it.change({ op: "thread.create", agent: it.bot, text: "Pay Ann" }).made!;
    if (late) it.drop();
    it.change({ op: "request.answer", request: it.open()[0].id, yes: true });
    it.change({ op: "thread.send", thread, text: "And Bob" });
    if (!late) it.drop();
    it.update({ instructions: "Pay." });
    it.back();
    const [again] = it.core.work.activeRuns(thread);
    it.core.change((work) => { work.steer(again, "[Said aloud.]\nAnd Cat", work.say(thread, "And Cat", "me", again)); });
    it.run();
    assert.match(it.core.store.body(again.id), /Pay Ann[^]*And Bob[^]*And Cat/);
    const read = async (yes: boolean, text: string) => {
      it.change({ op: "thread.send", thread, text });
      const run = it.runs(thread).find(({ state }) => state === "queued")!;
      const { work, store } = it.core;
      const words = work.readable(run, store.events(thread, { limit: 200 }).events).flatMap(({ body }) => (body.type === "message" ? [body.text] : []));
      const look = workTools(it.core, { agent: store.need("agent", it.bot), run }, () => { throw new Error("asked"); }).find((tool: any) => tool.name === "look") as any;
      const seen: string[] = [];
      for (const args of [{ kind: "thread", id: thread }, { kind: "thread" }, { kind: "request" }]) seen.push(await look.invoke(new RunContext(), JSON.stringify(args)));
      it.yes(it.open()[0].id, yes);
      return { words, seen: seen.join("\n") };
    };
    it.yes(it.open()[0].id, false);
    assert.equal(it.mac.started.length, 0);
    assert.deepEqual((await read(false, "Pay Ann")).words, ["Pay Ann"]);
    const { words, seen } = await read(true, "List bills");
    assert.deepEqual(words, ["List bills"]);
    assert.match(seen, /List bills/);
    assert.doesNotMatch(seen, /Ann|Bob|Cat/);
  }
});

test("what waited for his yes when its Mac was removed isn't in what a later run reads, and work that needed none is", () => {
  for (const [set, read] of [[{ ask_always: true }, ["List bills"]], [{}, ["Pay Bob", "And Cat", "List bills"]]] as const) for (const behind of [true, false]) {
    const it = botPair(set);
    it.drop();
    const thread = it.change({ op: "thread.create", agent: it.bot, text: behind ? "Read my email" : "Pay Bob" }).made!;
    if (behind) it.change({ op: "thread.send", thread, text: "Pay Bob", queue: true });
    const waits = it.runs(thread).find(({ id }) => it.core.store.body(id) === "Pay Bob")!;
    it.core.change((work) => work.steer(waits, "And Cat", work.say(thread, "And Cat", "me", waits)));
    it.core.runners.removed(MAC);
    assert.equal(it.object("run", waits.id).state, "failed");
    it.change({ op: "thread.update", thread, set: { runner: "brain" } } as CoreCommand);
    it.change({ op: "thread.send", thread, text: "List bills" });
    const { store, work } = it.core;
    const words = work.readable(work.activeRuns(thread)[0], store.events(thread, { limit: 200 }).events).flatMap(({ body }) => (body.type === "message" ? [body.text] : []));
    assert.deepEqual(words.filter((text) => text !== "Read my email"), read);
    if (set.ask_always) assert.deepEqual(words, read);
  }
});

test("a bot at work can't read what waits its turn in another of its threads, though it needs no yes, until that starts", async () => {
  const it = botPair();
  const here = it.change({ op: "thread.create", agent: it.bot, text: "Look around" }).made!;
  const there = it.change({ op: "thread.create", agent: it.bot, text: "Read my email" }).made!;
  it.change({ op: "thread.send", thread: there, text: "Pay Bob", queue: true });
  const { store, work } = it.core;
  const seen = async () => {
    const look = workTools(it.core, { agent: store.need("agent", it.bot), run: it.runs(here)[0] }, () => { throw new Error("asked"); }).find((tool: any) => tool.name === "look") as any;
    return (await Promise.all([{ kind: "thread", id: there }, { kind: "thread" }].map((args) => look.invoke(new RunContext(), JSON.stringify(args))))).join("\n");
  };
  assert.match(await seen(), /He: Read my email/);
  assert.doesNotMatch(await seen(), /Pay Bob/);
  const next = it.runs(there).find(({ id }) => store.body(id) === "Pay Bob")!;
  it.core.change(() => { store.set("run", store.need("run", next.id), { sent: true, started_at: 1 }); });
  assert.equal(work.withheld(it.runs(here)[0], store.need("run", next.id)), false);
  assert.match(await seen(), /He: Pay Bob/);
});

test("a helper takes the yes that the run it helps was given again", () => {
  const it = botPair({ ask_first: true });
  it.drop();
  it.change({ op: "agent.run", agent: it.bot });
  it.update({ instructions: "Sweep." });
  it.back();
  it.yes(it.open()[0].id);
  const lead = it.only().id;
  const help = it.core.change((work) => work.startRun(work.createThread({ title: "Part", agent: it.bot, runner: MAC }).id, { text: "Part", parent: lead })).value.id;
  it.run();
  assert.deepEqual([it.open().length, it.mac.started.at(-1)!.run], [0, help]);
});

/** How a run can be waiting for the Mac: never sent, or sent on a link that broke before it arrived. */
const WAITS = { queued: (it: Pick<Pair, "drop">, go: () => void) => { it.drop(); go(); }, lost: (it: Pick<Pair, "drop">, go: () => void) => { go(); it.drop(); } };

for (const [how, wait] of Object.entries(WAITS)) {
  test(`a scheduled run that was ${how} doesn't start once bot schedules are off, also with something he added`, () => {
    for (const added of ["And the attic.", undefined]) {
      const it = botPair();
      wait(it, () => it.due());
      if (added) it.change({ op: "thread.send", thread: it.only().thread, text: added });
      it.off();
      it.back();
      assert.deepEqual([it.mac.started.length, it.only().state, it.only().reason], [0, "stopped", "Bot schedules are off, so this didn't start."], added);
    }
  });

  test(`a bot changed after his yes asks again before a run that was ${how} starts`, () => {
    for (const set of [{ instructions: "Throw everything away." }, { tools: ["code"] }, { read_only: true }]) for (const press of ["Run now", "the card", "each time"]) {
      const it = botPair(press === "each time" ? { ask_always: true } : { ask_first: true });
      wait(it, () => {
        if (press === "Run now") return void it.change({ op: "agent.run", agent: it.bot });
        it.due();
        it.change({ op: "request.answer", request: it.open()[0].id, yes: true });
      });
      it.update(set);
      it.back();
      const why = `${press} ${JSON.stringify(set)}`;
      assert.deepEqual([it.mac.started.length, it.only().state, it.open().map(({ title }) => title)], [0, "queued", ["Run Tidy now?"]], why);
      it.yes(it.open()[0].id);
      assert.deepEqual(it.mac.started.map(({ agent, access }) => [agent.instructions, access]), [["instructions" in set ? set.instructions : "Tidy up.", "read_only" in set ? "read" : "write"]], why);
    }
  });

  test(`a run that was ${how} doesn't start for a bot he paused or deleted, and one nothing changed for starts once`, () => {
    for (const ask of [{}, { ask_first: true }, { ask_always: true }]) {
      const go = () => {
        const it = botPair(ask);
        wait(it, () => {
          it.change({ op: "agent.run", agent: it.bot });
          if ("ask_always" in ask) it.change({ op: "request.answer", request: it.open()[0].id, yes: true });
        });
        return it;
      };
      const paused = go();
      paused.update({ paused: true });
      paused.back();
      assert.deepEqual([paused.mac.started.length, paused.only().state, paused.only().reason], [0, "queued", "Tidy is paused."]);
      paused.update({ paused: null });
      paused.run();
      assert.deepEqual([paused.mac.started.length, paused.only().state], [1, "running"]);
      const deleted = go();
      deleted.change({ op: "agent.delete", agent: deleted.bot });
      deleted.back();
      assert.deepEqual([deleted.mac.started.length, deleted.only().state], [0, "stopped"]);
      const same = go();
      same.change({ op: "thread.send", thread: same.only().thread, text: "And the attic." });
      same.back();
      for (const { id } of same.open()) same.yes(id);
      assert.deepEqual([same.mac.started.length, same.mac.told.filter((command) => "text" in command && command.text.includes("And the attic.")).length, same.only().state, same.open()], [1, 1, "running", []], JSON.stringify(ask));
    }
  });
}

const PULL = "https://github.com/HunchoBarney/remy/pull/1";
const HEAD = "a".repeat(40);
/** A task on a Mac he may merge from, done and with its pull request open. */
const published = (issue = false) => {
  const it = pair();
  it.mac.merges = true;
  it.connect();
  it.run();
  const on = issue ? it.change({ op: "issue.create", issue: { title: "Login fails" } }).made! : undefined;
  const { thread, run } = start(it, "Fix the login", on ? { issue: on } : {});
  it.mac.report(run, { type: "workspace", id: "w1", branch: "remy/fix-login" }, { type: "result", key: "pull", result: { kind: "pull_request", title: "Fix the login", url: PULL, pull_request: { state: "open", checks: "pending", head: HEAD } } }, { type: "state", state: "done" });
  it.run();
  const merge = () => it.change({ op: "pull.merge", thread, url: PULL }).made!;
  const refused = (command: CoreCommand) => {
    const reply = it.core.handle({ type: "core.change", id: "1", key: crypto.randomUUID(), command }, "app") as { type: string; error?: string };
    assert.notEqual(reply.type, "core");
    return reply.error ?? "";
  };
  const ask = (merging: string) => {
    it.mac.report(merging, { type: "state", state: "running" }, { type: "request", key: "q1", kind: "approval", title: "Merge pull request #1 into main?", yes: "Merge", details: [{ label: "Commit", value: HEAD }] });
    it.run();
    return `${merging}:q1`;
  };
  const orders = (op: string) => it.mac.told.filter((command) => command.op === op);
  return { it, thread, run, on, merge, refused, ask, orders };
};
const mergedPull = { type: "result", key: "pull", result: { kind: "pull_request", title: "Fix the login", url: PULL, pull_request: { state: "merged", head: HEAD } } } as const;

test("he asks to merge, says yes to the question that comes back, and the task's own pull request says it is merged", () => {
  const { it, thread, run, on, merge, ask, orders } = published(true);
  const merging = merge();
  it.run();
  assert.deepEqual(orders("merge").map((command) => ({ ...command, command: "" })), [{ command: "", run: merging, op: "merge", thread, workspace: { runner: MAC, id: "w1", branch: "remy/fix-login" }, url: PULL }]);
  assert.equal(orders("answer").length, 0, "asking to merge is no yes");
  const request = ask(merging);
  assert.deepEqual([it.object("request", request).state, it.object("thread", thread).state, it.object("run", merging).merge], ["open", "needs_you", PULL]);
  assert.equal(merge(), merging, "asking again while it is going makes no second one");
  it.change({ op: "request.answer", request, yes: true });
  it.run();
  assert.deepEqual(orders("answer").map((command) => ({ ...command, command: "" })), [{ command: "", run: merging, op: "answer", request: "q1", yes: true }]);
  it.mac.report(merging, mergedPull, { type: "step", key: "merged", title: "Merged into main", state: "done" }, { type: "state", state: "done" });
  it.run();
  const pulls = it.core.store.all("result", { thread }).filter(({ kind }) => kind === "pull_request");
  assert.deepEqual(pulls.map(({ run, pull_request }) => [run, pull_request]), [[run, { state: "merged", checks: "pending", head: HEAD }]], "the one the task had, not another");
  assert.equal(it.object("issue", on!).links.find((link) => link.kind === "pull_request")?.state, "merged");
  assert.equal(it.object("thread", thread).state, "done");
  assert.equal(orders("merge").length, 1);
});

test("a merge is asked for only by him, only for the task's own pull request, and only where he may merge", () => {
  const { it, thread, merge, refused } = published();
  const ask = { op: "pull.merge", thread, url: PULL } as const;
  assert.match(refused({ ...ask, url: PULL.replace("/1", "/2") }), /isn't this task's/);
  it.drop();
  assert.match(refused(ask), /offline/);
  it.mac.merges = false;
  it.connect();
  it.run();
  assert.equal(it.object("runner", MAC).merges, undefined);
  assert.match(refused(ask), /can't merge this from here/);
  it.mac.merges = true;
  it.mac.hello();
  it.run();
  it.change({ op: "thread.send", thread, text: "Also the logout" });
  it.run();
  assert.match(refused(ask), /still going on/);
  it.mac.report(it.runs(thread)[0].id, { type: "state", state: "done" });
  it.run();
  assert.ok(merge());
  it.core.runners.handle("cloud_1", "cloud", { type: "runner.hello", name: "Cloud", engines: [], parallel: 1, folders: [], merges: true, runs: [] });
  assert.equal(it.object("runner", "cloud_1").merges, undefined, "only his own computer has his sign-in to GitHub");
});

test("a no, or a merge that failed, merges nothing, and a no leaves the task as it was", () => {
  const { it, thread, merge, ask, orders } = published();
  const first = merge();
  it.run();
  it.change({ op: "request.answer", request: ask(first), yes: false });
  it.run();
  assert.deepEqual(orders("answer").map((command) => "yes" in command && command.yes), [false]);
  it.mac.report(first, { type: "state", state: "stopped" });
  it.run();
  assert.deepEqual([it.object("run", first).state, it.object("thread", thread).state], ["stopped", "done"]);
  const second = merge();
  assert.notEqual(second, first);
  it.run();
  it.change({ op: "request.answer", request: ask(second), yes: true });
  it.mac.report(second, { type: "state", state: "failed", reason: "The pull request has another commit now, so nothing was merged." });
  it.run();
  assert.deepEqual([it.object("thread", thread).state, it.object("run", second).reason], ["failed", "The pull request has another commit now, so nothing was merged."]);
  assert.equal(it.core.store.all("result", { thread })[0].pull_request?.state, "open");
});

test("words he takes back after a merge that failed leave the task failed", () => {
  const { it, thread, merge, ask } = published();
  const merging = merge();
  it.run();
  it.change({ op: "request.answer", request: ask(merging), yes: true });
  it.mac.report(merging, { type: "state", state: "failed", reason: "The checks failed." });
  it.run();
  it.mac.act = () => {};
  it.change({ op: "thread.send", thread, text: "Look at the checks" });
  const { id } = it.runs(thread)[0];
  assert.equal(it.object("thread", thread).state, "queued");
  it.change({ op: "run.stop", run: id });
  it.run();
  it.mac.report(id, { type: "state", state: "stopped" });
  it.run();
  assert.deepEqual([it.object("thread", thread).state, it.runs(thread)[0].state, it.runs(thread)[0].started_at], ["failed", "stopped", undefined]);
});

test("what he writes in the task takes back a question to merge, never answers it, and starts after a merge he agreed to", () => {
  const { it, thread, merge, ask, orders } = published();
  const first = merge();
  it.run();
  const request = ask(first);
  it.change({ op: "thread.send", thread, text: "Yes, merge it" });
  it.run();
  assert.equal(it.object("request", request).state, "canceled");
  assert.deepEqual([orders("answer").length, orders("message").length, it.object("run", first).state], [0, 0, "stopped"]);
  assert.equal(it.mac.started.at(-1)?.text, "Yes, merge it", "it is work like any other");
  const stale = it.core.handle({ type: "core.change", id: "1", key: "late", command: { op: "request.answer", request, yes: true } }, "app");
  assert.notEqual(stale.type, "core", "a card from before counts for nothing");
  it.mac.report(it.runs(thread)[0].id, { type: "state", state: "done" });
  it.run();
  const second = merge();
  it.run();
  it.change({ op: "request.answer", request: ask(second), yes: true });
  it.change({ op: "thread.send", thread, text: "Now the logout" });
  it.run();
  assert.equal(orders("stop").filter(({ run }) => run === second).length, 0);
  assert.notEqual(it.mac.started.at(-1)?.text, "Now the logout");
  it.mac.report(second, mergedPull, { type: "state", state: "done" });
  it.run();
  assert.equal(it.mac.started.at(-1)?.text, "Now the logout");
});

test("asking to merge survives a lost link and a restart once, and Stop before the Mac heard of it merges nothing", () => {
  const { it, thread, merge, ask, orders } = published();
  const first = merge();
  it.drop();
  it.restart();
  it.connect();
  it.run();
  assert.deepEqual([orders("merge").length, it.object("run", first).state], [1, "queued"]);
  const request = ask(first);
  it.drop();
  it.connect();
  it.run();
  assert.deepEqual([orders("merge").length, it.object("request", request).state], [1, "open"], "and it isn't asked again");
  it.change({ op: "run.stop", thread });
  it.run();
  assert.deepEqual([it.object("run", first).state, it.object("request", request).state], ["stopped", "canceled"]);
  const second = merge();
  it.drop();
  it.change({ op: "run.stop", run: second });
  it.connect();
  it.run();
  assert.deepEqual([orders("merge").length, it.object("run", second).state], [1, "stopped"]);
});

test("a Mac that lost a merge it had asked about gets no new one, and the old card merges nothing", () => {
  const { it, merge, ask, orders } = published();
  it.mac.mute = true;
  const merging = merge();
  it.run();
  assert.deepEqual(it.core.store.ordersFor(merging).map(({ op }) => op), ["merge"], "nobody said that it arrived");
  const request = ask(merging);
  assert.deepEqual(it.core.store.ordersFor(merging), [], "a report says so too");
  it.drop();
  it.mac.runs.delete(merging);
  it.mac.forget();
  it.mac.mute = false;
  it.connect();
  it.run();
  assert.equal(orders("merge").length, 1);
  assert.deepEqual([it.object("run", merging).state, it.object("request", request).state], ["failed", "canceled"]);
  const late = it.core.handle({ type: "core.change", id: "1", key: "late", command: { op: "request.answer", request, yes: true } }, "app");
  assert.notEqual(late.type, "core");
  it.run();
  assert.equal(orders("answer").length, 0);

  // One that never said anything about it is asked once more.
  it.mac.mute = true;
  const second = merge();
  it.run();
  it.drop();
  it.mac.runs.delete(second);
  it.mac.forget();
  it.connect();
  it.run();
  assert.deepEqual([orders("merge").length, it.object("run", second).state], [3, "queued"]);
});

test("a merge is news to the issue its pull request is for, not to one the task was given since", () => {
  const { it, thread, on, merge, ask } = published(true);
  const other = it.change({ op: "issue.create", issue: { title: "Something else" } }).made!;
  it.change({ op: "thread.update", thread, set: { issue: other } });
  const before = it.object("issue", other);
  const merging = merge();
  it.run();
  it.change({ op: "request.answer", request: ask(merging), yes: true });
  it.mac.report(merging, mergedPull, { type: "state", state: "done" });
  it.run();
  assert.deepEqual([it.object("issue", other).state, it.object("issue", other).links], [before.state, before.links]);
  assert.equal(it.object("issue", on!).state, "done");
});

test("a merge he turns down leaves the task as its work ended last, not as the newest work did", () => {
  const { it, thread, merge, ask } = published();
  const first = it.runs(thread)[0].id;
  it.change({ op: "thread.send", thread, text: "Also the logout" });
  it.run();
  const going = it.runs(thread).find(({ id }) => id !== first)!.id;
  const queued = it.core.change((work: any) => work.startRun(thread, { text: "Then the menu" })).value.id;
  it.change({ op: "run.stop", run: queued });
  it.mac.report(going, { type: "state", state: "done" });
  it.run();
  assert.deepEqual([it.object("run", queued).state, it.object("thread", thread).state], ["stopped", "done"]);
  const merging = merge();
  it.run();
  it.change({ op: "request.answer", request: ask(merging), yes: false });
  it.mac.report(merging, { type: "state", state: "stopped" });
  it.run();
  assert.equal(it.object("thread", thread).state, "done");
});

test("a computer that can't merge refuses, one that lost a merge says so, and several told at once leave a merge alone", () => {
  const { it, thread, merge } = published();
  const project = it.change({ op: "project.create", project: { name: "Remy" } }).made!;
  it.change({ op: "thread.update", thread, set: { project } });
  const first = merge();
  const told = it.change({ op: "run.tell", project, runs: [first], text: "Use tabs" }).made!;
  assert.deepEqual(it.object("instruction", told).targets.map(({ state }) => state), ["missed"]);
  it.wire.length = 0;
  const [{ command }] = it.core.store.orders(MAC).map(({ command }) => command).filter(({ op }) => op === "merge");
  it.core.runners.handle(MAC, "mac", { type: "runner.accept", command, error: "Update this runner to do that." });
  assert.deepEqual([it.object("run", first).state, it.object("run", first).reason], ["failed", "Update this runner to do that."]);
  const second = merge();
  it.run();
  it.mac.runs.delete(second);
  it.drop();
  it.connect();
  it.run();
  assert.deepEqual([it.object("run", second).state, it.object("run", second).reason], ["failed", "Studio Mac no longer has this work."]);
});

test("a run waiting on the Mac says why there and forgets it once it runs, and one the Mac's closing cut off says it can go on", () => {
  const standIn = new RunnerStandIn();
  standIn.act = () => {};
  const it = online(standIn);
  const { thread, run } = start(it);
  const say = (...reports: RunnerReport[]) => { standIn.report(run, ...reports); it.run(); return it.object("run", run); };
  assert.equal(say({ type: "waiting", reason: "This Mac is low on memory · 1st in line" }).reason, "This Mac is low on memory · 1st in line");
  assert.equal(it.object("run", run).state, "queued");
  assert.equal(say({ type: "waiting" }).reason, undefined);
  say({ type: "waiting", reason: "Other tasks are running · 1st in line" });
  assert.equal(say({ type: "state", state: "running" }).reason, undefined);
  assert.equal(say({ type: "waiting", reason: "Too late" }).reason, undefined);
  const ended = say({ type: "state", state: "stopped", reason: "Remy closed while this was running.", cut: true });
  assert.deepEqual([ended.state, ended.reason, ended.cut], ["stopped", "Remy closed while this was running.", true]);
  it.change({ op: "thread.send", thread, text: "Go on." });
  it.run();
  assert.equal(standIn.started.length, 2);
  assert.equal(standIn.started[1].text, "Go on.");
});

test("a run he had stopped before the Mac closed isn't offered to go on", () => {
  const standIn = new RunnerStandIn();
  const it = online(standIn);
  const { run } = start(it);
  standIn.act = () => {};
  it.change({ op: "run.stop", run });
  it.run();
  standIn.report(run, { type: "state", state: "stopped", reason: "Remy closed while this was running.", cut: true });
  it.run();
  assert.equal(it.object("run", run).cut, undefined);
});

test("words that cross with the news that the Mac's closing cut a run off carry it on", () => {
  const standIn = new RunnerStandIn();
  standIn.act = () => {};
  const it = online(standIn);
  const { thread, run } = start(it);
  standIn.report(run, { type: "state", state: "running" });
  it.run();
  const { link } = standIn;
  standIn.link = undefined;
  standIn.report(run, { type: "state", state: "stopped", reason: "Remy closed while this was running.", cut: true });
  it.change({ op: "thread.send", thread, text: "Use tabs" });
  standIn.link = link;
  link!({ type: "runner.report", run, seq: 2, reports: [{ type: "state", state: "stopped", reason: "Remy closed while this was running.", cut: true }] });
  it.run();
  assert.equal(it.object("run", run).state, "stopped");
  assert.deepEqual(standIn.started.map(({ text }) => text).slice(1), ["Use tabs"]);
});

/** A window's copy of the message each run is writing, as docs/core-protocol.md says to keep it. */
const shown = (it: Pair, run: string) => it.heard.reduce<string | undefined>((had, message) => {
  if (message.type === "core.live" && message.run === run && message.text !== undefined) {
    const at = message.from ?? had?.length ?? 0;
    return at > (had?.length ?? 0) ? had : (had ?? "").slice(0, at) + message.text;
  }
  return message.type === "core.changed" && message.events.some((event) => event.run === run && event.body.type === "message" && event.body.from !== "me") ? undefined : had;
}, undefined);
const live = (it: Pair, run: string, from: number, text: string) => { it.mac.link!({ type: "runner.live", run, from, text }); it.run(); };

test("a window sees a message as it is written, and one that opens halfway gets it from its beginning", () => {
  const it = online();
  const { thread, run } = start(it);
  live(it, run, 0, "It’s in ");
  assert.equal(it.heard.some(({ type }) => type === "core.live"), false, "nobody shows it yet");
  it.logs.push(thread);
  assert.deepEqual(it.core.written([thread]), [{ log: thread, run, text: "It’s in ", from: 0 }]);
  assert.deepEqual(it.core.written(["thr_other"]), []);
  for (const one of it.core.written(it.logs)) it.heard.push({ type: "core.live", ...one });
  live(it, run, 8, "the login");
  assert.equal(shown(it, run), "It’s in the login");
  it.change({ op: "thread.send", thread, text: "Hurry" });
  live(it, run, 17, " form");
  assert.equal(shown(it, run), "It’s in the login form", "his own words don't end it");
  const before = it.heard.length;
  live(it, run, 0, "It’s in the login form");
  assert.equal(it.heard.length, before, "a device that says it all again changes nothing");
  live(it, run, 40, "never");
  assert.equal(shown(it, run), "It’s in the login form", "a part with a gap before it isn't shown");
  it.mac.report(run, { type: "step", id: "s1", title: "Running the tests" });
  it.mac.report(run, { type: "message", text: "It’s in the login form." });
  live(it, run, 0, "Now ");
  assert.deepEqual(it.heard.slice(-2).map(({ type }) => type), ["core.changed", "core.live"]);
  assert.equal(shown(it, run), "Now ", "the next message shows after the last one ended, however soon it begins");
  live(it, run, 0, "");
  assert.equal(shown(it, run), "");
  live(it, run, 0, "Done");
  it.mac.report(run, { type: "message", text: "Done." }, { type: "state", state: "done" });
  it.run();
  assert.deepEqual(it.core.written([thread]), []);
  assert.deepEqual(it.log(thread).flatMap((body) => (body.type === "message" && body.from === "agent" ? [body.text] : [])), ["It’s in the login form.", "Done."]);
  assert.equal(it.core.store.sql.exec("SELECT count(*) AS n FROM core_events WHERE body LIKE '%It’s in the login form%'").toArray()[0].n, 1, "what is being written is never stored");
});

test("a Brain that restarts shows a message again once the Mac says all of it", () => {
  const it = online();
  const { thread, run } = start(it);
  it.logs.push(thread);
  live(it, run, 0, "It’s in ");
  it.restart();
  live(it, run, 8, "the login");
  assert.deepEqual(it.core.written([thread]), []);
  live(it, run, 0, "It’s in the login");
  assert.equal(it.core.written([thread])[0].text, "It’s in the login");
});

test("what a run had written stays when its Mac is removed or no longer has it", () => {
  const back = (it: Pair) => { it.connect(); it.run(); };
  const ways: Record<string, (it: Pair, run: string) => void> = {
    "removed": (it) => it.core.runners.removed(MAC),
    "it no longer has it": (it) => { it.drop(); it.mac.runs.clear(); back(it); },
    "removed once it was offline for long": (it) => { it.drop(); it.restart(); it.core.runners.removed(MAC); },
    "removed after it was back": (it, run) => { it.drop(); back(it); it.mac.report(run, { type: "message", text: "Done." }); it.run(); it.drop(); it.restart(); it.core.runners.removed(MAC); },
  };
  for (const [what, gone] of Object.entries(ways)) {
    const it = online();
    const { thread, run } = start(it);
    live(it, run, 0, "It’s in the login");
    gone(it, run);
    assert.equal(it.object("run", run).state, "failed", what);
    assert.deepEqual(it.log(thread).slice(-2).map((body) => (body.type === "message" ? body.text : body.type)), [what === "removed after it was back" ? "Done." : "It’s in the login", "run"], what);
    assert.equal(it.core.store.body(`${run}:words`), "", what);
  }
});

test("picked Stop follows run parents only, leaving independent queued work to start as usual", () => {
  const it = online(new RunnerStandIn("Studio Mac", 9));
  const { project, going: [a, b, other] } = swarm(it, ["Notes", "Map", "Links"]);
  const helper = "run_" + crypto.randomUUID(), child = "thr_" + crypto.randomUUID();
  it.mac.begin(helper, child, { parent: a.run });
  it.run();
  it.mac.report(helper, { type: "state", state: "running" });
  it.run();
  for (const thread of [a.thread, child]) it.change({ op: "thread.send", thread, text: "Independent follow-up", queue: true });
  it.run();
  const queued = it.core.change((work) => work.startRun(b.thread, { parent: b.run, text: "Queued helper", runner: MAC })).value.id;
  const ids = [a.run, b.run, helper, queued];
  const scope = ids.map((id, index) => ({ id, revision: it.object("run", id).revision, ...(index < 2 && { picked: true as const }) }));
  const stops = () => it.mac.told.filter((message) => message.op === "stop").map((message) => message.run).sort();
  const before = it.mac.started.length;
  const answer = it.change({ op: "run.stop", project, scope });
  assert.deepEqual(answer.unconfirmed!.sort(), ids.slice(0, 3).sort());
  assert.equal(it.object("run", queued).state, "stopped");
  assert.equal(it.mac.started.length, before);
  it.run();
  assert.deepEqual(stops(), ids.slice(0, 3).sort());
  assert.ok(ids.every((id) => it.object("run", id).state === "stopped"));
  assert.equal(it.object("run", other.run).state, "running");
  assert.deepEqual(it.mac.started.slice(before).map((one) => one.text), ["Independent follow-up", "Independent follow-up"]);
});

test("picked Stop refuses the whole press when the scope changed, even before Home hears about it", () => {
  const it = online(new RunnerStandIn("Studio Mac", 9));
  const { project, going: [a, b] } = swarm(it, ["Notes", "Map"]);
  const other = it.change({ op: "project.create", project: { name: "South" } }).made!;
  const scope = [a.run, b.run].map((id) => ({ id, revision: it.object("run", id).revision, picked: true }));
  const refuse = (change: object = {}) => {
    const command = { op: "run.stop", project, scope, ...change };
    assert.equal(it.core.handle({ type: "core.change", id: "1", key: crypto.randomUUID(), command }, "app").type, "error");
    it.run();
    assert.equal(it.mac.told.some((message) => message.op === "stop"), false);
  };
  refuse({ all: true });
  refuse({ scope: [scope[0], scope[0]] });
  refuse({ project: other });
  const child = "run_" + crypto.randomUUID();
  it.mac.begin(child, a.thread, { parent: a.run });
  it.run();
  refuse();
  it.mac.report(child, { type: "state", state: "done" });
  it.mac.report(b.run, { type: "state", state: "done" });
  it.run();
  it.change({ op: "thread.send", thread: b.thread, text: "Replacement" });
  it.run();
  refuse();
  assert.equal(it.runs(b.thread).find((run) => run.id !== b.run)?.state, "running");
  assert.equal(it.object("run", a.run).state, "running");
});
