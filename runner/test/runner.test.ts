import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, chmodSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Journal } from "../src/journal.ts";
import { Workspaces } from "../src/workspace.ts";
import { env, fix, git, node, setUp, spec, test as suite } from "./harness.ts";

const interruptedChecks = "Checks were interrupted and not repeated. Delivered files are unverified.";

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** A process that starts a second one, both refusing to end when asked, and records their ids. */
const stubborn = (file: string) => `${node} -e "process.on('SIGTERM',()=>{});if(process.argv[2]!=='x')require('child_process').spawn(process.execPath,['-e',process.execArgv.at(-1)??'',process.argv[1],'x'],{stdio:'ignore'});require('fs').appendFileSync(process.argv[1],process.pid+'\\n');setInterval(()=>{},1e3)" ${JSON.stringify(file)}`;

test("a job is cloned, edited in its own worktree, checked, pushed and cleaned up", async (t) => {
  const { root, remote, brain, start } = await setUp(t);
  start();
  const again = { name: "again", command: `${node} -e "setTimeout(()=>{},700)"` };
  assert.deepEqual(await brain.command("run.start", spec("a", [{ text: "Fixing it" }, fix], { checks: [suite, again, { ...again, name: "third" }] })), { state: "running" });
  assert.deepEqual(await brain.ended("a"), { state: "done", summary: "Did every step" });

  assert.equal(git(remote, "show", "remy/a:sum.js"), "exports.sum = (a, b) => a + b;");
  assert.equal(git(remote, "log", "-1", "--format=%an", "remy/a"), "Remy");
  assert.equal(git(remote, "show", "main:sum.js"), "exports.sum = (a, b) => a - b;");
  const events = brain.of("a");
  assert.deepEqual(events.map((event) => event.seq), events.map((_, i) => i + 1));
  const checks = events.filter((event) => event.kind === "check");
  assert.equal(checks.length, 3);
  assert.ok(events.some(({ kind, data }) => kind === "step" && data.title === "Checks ran on working files; delivered files are unverified."));
  const took = checks.map((check) => Number(check.data.ms));
  assert.ok(checks.at(-1)!.at - checks[0]!.at < took.reduce((a, b) => a + b) - Math.max(...took), "checks ran at the same time");
  assert.deepEqual({ ...events.find((event) => event.kind === "commit")!.data, commit: "" }, { branch: "remy/a", commit: "", files: 1, added: 1, removed: 1 });

  assert.match((await brain.command("run.read", { runId: "a", what: "diff" })).text, /^-.*a - b.*\n\+.*a \+ b/m);
  assert.match((await brain.command("run.read", { runId: "a", what: "log", name: "test" })).text, /pass 1/);
  await assert.rejects(brain.command("run.read", { runId: "a", what: "log", name: "../run" }), { code: "invalid" });
  assert.deepEqual(await brain.command("run.close", { runId: "a" }), { closed: true });
  assert.deepEqual(readdirSync(join(root, "runner", "work", "trees")), []);
  assert.deepEqual(readdirSync(join(root, "runner", "runs")), []);
  await assert.rejects(brain.command("run.start", spec("a", [fix])), { code: "refused" });
});

test("a repeated command does its work once", async (t) => {
  const { brain, start } = await setUp(t);
  start();
  const job = spec("a", [{ hear: "said.txt" }]);
  await Promise.all([brain.command("run.start", job, "same"), brain.command("run.start", job, "other")]);
  await assert.rejects(brain.command("run.start", { ...job, prompt: "[]" }), { code: "refused" });
  await assert.rejects(brain.command("run.start", { ...job, runId: "b" }, "taken"), { code: "refused" }, "two runs on one branch");
  await brain.state("a", "running");
  assert.deepEqual(await brain.command("run.say", { runId: "a", text: "hello" }, "say"), { accepted: true });
  await brain.ended("a");
  assert.deepEqual(await brain.command("run.say", { runId: "a", text: "hello" }, "say"), { accepted: true });
  assert.deepEqual(await brain.command("run.say", { runId: "a", text: "hello" }, "say again"), { accepted: false });
  assert.deepEqual(brain.states("a"), ["queued", "running", "done"]);
  // The branch is free now, but a refusal is an answer too.
  await assert.rejects(brain.command("run.start", { ...job, runId: "b" }, "taken"), { code: "refused" });
});

test("a run carries on through lost connections, and no event is lost or repeated", async (t) => {
  const { brain, start } = await setUp(t);
  start();
  const lines = Array.from({ length: 40 }, (_, i) => [{ text: `line ${i}` }, { wait: 50 }]).flat();
  await brain.command("run.start", spec("a", [...lines, fix]));
  await brain.event("a", (event) => event.data.text === "line 3");
  brain.cut();
  await brain.event("a", (event) => event.data.text === "line 12");
  await brain.down();
  await sleep(2_500);
  await brain.listen();
  assert.equal((await brain.ended("a")).state, "done");
  assert.deepEqual(brain.of("a").filter((event) => event.kind === "text").map((event) => event.data.text), lines.flatMap((step) => ("text" in step ? [step.text] : [])));
  assert.ok(brain.hellos.length >= 3);
});

test("a stop asked for while the runner is away is done when it returns", async (t) => {
  const { root, brain, start } = await setUp(t);
  const pids = join(root, "pids");
  start();
  await brain.command("run.start", spec("a", [{ sh: stubborn(pids) }]));
  while (!existsSync(pids) || readFileSync(pids, "utf8").trim().split("\n").length < 2) await sleep(50);
  await brain.down();
  const stopping = brain.command("run.stop", { runId: "a" });
  await sleep(300);
  await brain.listen();
  assert.deepEqual(await stopping, { stopped: true, unconfirmed: [] });
  assert.deepEqual(readFileSync(pids, "utf8").trim().split("\n").map(Number).filter(alive), []);
  assert.equal((await brain.ended("a")).state, "stopped");
});

test("a stop repeated on reconnect waits for the worker to exit before it is confirmed", async (t) => {
  const exiting = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  const { brain, start } = await setUp(t);
  let starts = 0;
  start({ engines: { scripted: {
    async run({ signal, emit }) {
      starts++;
      signal.addEventListener("abort", () => exiting.resolve(), { once: true });
      emit("text", { text: "Working" });
      await release.promise;
      return { summary: "Finished" };
    },
  } } });
  const job = spec("a", [], { access: "read" });
  await brain.command("run.start", job);
  await brain.event("a", (event) => event.data.text === "Working");
  let confirmed = false;
  const stop = brain.command("run.stop", { runId: "a" }).then((result) => { confirmed = true; return result; });
  await exiting.promise;
  await brain.down();
  brain.commandsInWelcome = true;
  const duplicate = brain.command("run.start", job);
  await brain.listen();
  await duplicate;
  assert.equal(confirmed, false);
  assert.deepEqual(brain.states("a"), ["queued", "running"]);
  release.resolve();
  assert.deepEqual(await stop, { stopped: true, unconfirmed: [] });
  assert.equal((await brain.ended("a")).state, "stopped");
  assert.equal(starts, 1);
});

test("stopping a run stops its children, waiting ones too", async (t) => {
  const { brain, start } = await setUp(t);
  start({ info: { id: "r1", kind: "pc", name: "Test", os: "", arch: "", cpus: 1, memoryMb: 1, parallel: 2 } });
  await brain.command("run.start", spec("parent", [{ wait: 60_000 }]));
  await brain.command("run.start", spec("child", [{ wait: 60_000 }], { parentRunId: "parent" }));
  await brain.command("run.start", spec("grandchild", [{ wait: 60_000 }], { parentRunId: "child" }));
  await brain.state("child", "running");
  assert.deepEqual(brain.states("grandchild"), ["queued"]);
  assert.deepEqual(await brain.command("run.stop", { runId: "parent" }), { stopped: true, unconfirmed: [] });
  for (const id of ["parent", "child", "grandchild"]) assert.equal((await brain.ended(id)).state, "stopped");
  await assert.rejects(brain.command("run.start", spec("late", [fix], { parentRunId: "parent" })), { code: "refused" });
});

test("a read run can't start a run that writes, and leaves nothing behind itself", async (t) => {
  const { remote, brain, start } = await setUp(t);
  start();
  await brain.command("run.start", spec("reader", [fix, { hear: "x" }], { access: "read" }));
  await assert.rejects(brain.command("run.start", spec("writer", [fix], { parentRunId: "reader" })), { code: "refused" });
  await brain.command("run.say", { runId: "reader", text: "go on" });
  assert.equal((await brain.ended("reader")).state, "done");
  assert.equal(git(remote, "branch", "--list", "remy/*"), "");
});

test("a question waits for the person across a lost connection", async (t) => {
  const { brain, start } = await setUp(t);
  start();
  await brain.command("run.start", spec("a", [{ ask: "Use the network?" }, { ask: "And again?" }]));
  const first = await brain.event("a", (event) => event.kind === "request");
  await brain.state("a", "needs_you");
  brain.cut();
  const requestId = String(first.data.requestId);
  assert.deepEqual(await brain.command("run.answer", { runId: "a", requestId, allow: true }), { accepted: true });
  assert.deepEqual(await brain.command("run.answer", { runId: "a", requestId, allow: false }), { accepted: false });
  const second = await brain.event("a", (event) => event.kind === "request" && event.data.requestId !== requestId);
  await brain.command("run.answer", { runId: "a", requestId: String(second.data.requestId), allow: false });
  await brain.ended("a");
  assert.deepEqual(brain.of("a").filter((event) => event.kind === "text").map((event) => event.data.text), ["Allowed", "Refused"]);
  assert.deepEqual(brain.states("a"), ["queued", "running", "needs_you", "running", "needs_you", "running", "done"]);
});

test("failures say what happened and keep the work", async (t) => {
  const { remote, brain, start } = await setUp(t);
  let path = remote;
  const { pathToFileURL } = await import("node:url");
  start({ remote: () => pathToFileURL(path).href });
  await brain.command("run.start", spec("engine", [fix, { fail: "The model is unavailable." }]));
  assert.deepEqual(await brain.ended("engine"), { state: "failed", reason: "The model is unavailable." });
  assert.equal((await brain.command("run.close", { runId: "engine" })).closed, false, "its edit is nowhere else");
  assert.equal((await brain.command("run.close", { runId: "engine", discard: true })).closed, true);
  await brain.command("run.start", spec("setup", [fix], { setup: "exit 3" }));
  assert.deepEqual(await brain.ended("setup"), { state: "failed", reason: "Setup failed (exit 3)." });
  await brain.command("run.start", spec("time", [{ wait: 60_000 }], { minutes: 0.01 }));
  assert.deepEqual(await brain.ended("time"), { state: "failed", reason: "It reached its time limit." });
  await brain.command("run.start", spec("nothing", [{ text: "Nothing to change" }]));
  assert.equal((await brain.ended("nothing")).state, "done");

  // Failing checks still push, so the work isn't only on this machine.
  await brain.command("run.start", spec("checks", [{ write: "note.txt", text: "still broken" }], { checks: [suite] }));
  assert.deepEqual(await brain.ended("checks"), { state: "failed", reason: "Failing: test." });
  assert.equal(git(remote, "show", "remy/checks:note.txt"), "still broken");

  await brain.command("run.start", spec("push", [fix, { hear: "go.txt" }]));
  await brain.event("push", (event) => event.kind === "step");
  path = `${remote}.gone`;
  await brain.command("run.say", { runId: "push", text: "go" });
  assert.match(String((await brain.ended("push")).reason), /committed on the runner, but it couldn't be pushed/);
  assert.equal((await brain.command("run.close", { runId: "push" })).closed, false);
  assert.equal((await brain.command("run.push", { runId: "push" }, "one")).pushed, false);
  path = remote;
  assert.deepEqual(await brain.command("run.push", { runId: "push" }, "two"), { pushed: true });
  assert.equal(git(remote, "show", "remy/push:go.txt"), "go");
  assert.equal((await brain.command("run.close", { runId: "push" })).closed, true);
});

test("Stop interrupts a check without reporting a pass or pushing its work", async (t) => {
  const { brain, remote, start } = await setUp(t);
  start();
  const check = { name: "hold", command: `${node} -e "setInterval(()=>{},500)"` };
  await brain.command("run.start", spec("a", [fix], { checks: [check] }));
  await brain.event("a", ({ kind, data }) => kind === "step" && data.title === "Check: hold" && data.started === true);
  assert.deepEqual(await brain.command("run.stop", { runId: "a" }), { stopped: true, unconfirmed: [] });
  assert.equal((await brain.ended("a")).state, "stopped");
  assert.equal(brain.of("a").some(({ kind }) => kind === "check"), false);
  assert.equal(git(remote, "branch", "--list", "remy/a"), "");
});

test("a check that changes its own input does not verify the files it leaves", async (t) => {
  const { brain, remote, start } = await setUp(t);
  const source = [
    "require('node:assert/strict').equal(require('./sum').sum(2, 3), 5);",
    "require('node:fs').writeFileSync('sum.js', 'exports.sum = (a, b) => a - b;\\n');",
  ].join("\n");
  start();
  await brain.command("run.start", spec("a", [fix, { write: "mutate.cjs", text: source }], {
    checks: [{ name: "mutate", command: `${node} mutate.cjs` }],
  }));
  assert.equal((await brain.ended("a")).state, "done");
  assert.ok(brain.of("a").some(({ kind, data }) => kind === "step" && data.title === "Check inputs differed; delivered files are unverified."));
  const check = brain.of("a").find(({ kind }) => kind === "check")!;
  assert.equal(check.data.code, 0);
  assert.equal(check.data.ok, true);
  assert.equal(git(remote, "show", "remy/a:sum.js"), "exports.sum = (a, b) => a - b;");
});

test("a change after a successful check does not verify a different staged tree", async (t) => {
  const { brain, remote, start } = await setUp(t);
  const commit = Workspaces.prototype.commit;
  t.mock.method(Workspaces.prototype, "commit", function (this: Workspaces, ...args: Parameters<typeof commit>) {
    writeFileSync(join(this.tree(args[0]), "sum.js"), "exports.sum = (a, b) => a * b;\n");
    return commit.apply(this, args);
  });
  start();
  await brain.command("run.start", spec("a", [fix], { checks: [suite] }));
  assert.equal((await brain.ended("a")).state, "done");
  assert.ok(brain.of("a").some(({ kind, data }) => kind === "step" && data.title === "Check inputs differed; delivered files are unverified."));
  assert.equal(brain.of("a").find(({ kind }) => kind === "check")!.data.code, 0);
  assert.equal(git(remote, "show", "remy/a:sum.js"), "exports.sum = (a, b) => a * b;");
});

test("a zero exit is unverified when Git cannot capture the input", async (t) => {
  const { brain, remote, start } = await setUp(t);
  start();
  await brain.command("run.start", spec("a", [fix, { write: "unreadable\ufffd.txt", text: "name cannot be distinguished from a decoding error" }], { checks: [suite] }));
  assert.equal((await brain.ended("a")).state, "done");
  assert.ok(brain.of("a").some(({ kind, data }) => kind === "step" && data.title === "Check inputs could not be established; delivered files are unverified."));
  const check = brain.of("a").find(({ kind }) => kind === "check")!;
  assert.equal(check.data.code, 0);
  assert.equal(check.data.ok, true);
  assert.equal(git(remote, "show", "remy/a:sum.js"), "exports.sum = (a, b) => a + b;");
});

test("a check that reads normalized bytes is not evidence for the delivered blob", async (t) => {
  const { brain, remote, start } = await setUp(t);
  start();
  await brain.command("run.start", spec("a", [
    { write: ".gitattributes", text: "line.txt text eol=lf\n" },
    { write: "line.txt", text: "line\r\n" },
    { write: "read.cjs", text: "require('node:assert/strict').equal(require('node:fs').readFileSync('line.txt', 'utf8'), 'line\\r\\n');" },
  ], { checks: [{ name: "read", command: `${node} read.cjs` }] }));
  assert.equal((await brain.ended("a")).state, "done");
  assert.equal(brain.of("a").find(({ kind }) => kind === "check")!.data.code, 0);
  assert.ok(brain.of("a").some(({ kind, data }) => kind === "step" && data.title === "Check inputs differed; delivered files are unverified."));
  assert.equal(git(remote, "rev-parse", "remy/a:line.txt"), "a999a0c211215fd28e77d6a7c66ade6ec76ccbcb");
});

test("concurrent checks that swap and restore a directory produce only observations", async (t) => {
  for (const interrupted of [false, true]) await t.test(interrupted ? "restart" : "uninterrupted", async (t) => {
    const { brain, remote, start } = await setUp(t);
    const runner = start();
    const write = [
      "const fs = require('node:fs');",
      "setTimeout(() => process.exit(9), 10000).unref();",
      "fs.renameSync('fixture', 'swapped'); fs.renameSync('reserve', 'fixture');",
      "fs.writeFileSync('.git/input-ready', '');",
      "const timer = setInterval(() => { if (fs.existsSync('.git/input-read')) { fs.renameSync('fixture', 'reserve'); fs.renameSync('swapped', 'fixture'); clearInterval(timer); } }, 20);",
    ].join("\n");
    const read = [
      "const fs = require('node:fs');",
      "setTimeout(() => process.exit(9), 10000).unref();",
      "const timer = setInterval(() => { if (fs.existsSync('.git/input-ready')) { require('node:assert/strict').equal(fs.readFileSync('fixture/line.txt', 'utf8'), 'temporary'); fs.writeFileSync('.git/input-read', ''); clearInterval(timer); } }, 20);",
    ].join("\n");
    const checks = [{ name: "write", command: `${node} substitute.cjs` }, { name: "read", command: `${node} reader.cjs` }];
    if (interrupted) checks.push({ name: "hold", command: `${node} -e "setInterval(()=>{},500)"` });
    await brain.command("run.start", spec("a", [
      { write: "fixture/line.txt", text: "original" }, { write: "reserve/line.txt", text: "temporary" },
      { write: "substitute.cjs", text: write }, { write: "reader.cjs", text: read },
    ], { checks }));
    if (interrupted) {
      for (const name of ["write", "read"]) await brain.event("a", ({ kind, data }) => kind === "check" && data.name === name && data.ok === true);
      await runner.close();
      start();
      assert.deepEqual(await brain.ended("a"), { state: "failed", reason: interruptedChecks });
    } else {
      assert.equal((await brain.ended("a")).state, "done");
      assert.ok(brain.of("a").some(({ kind, data }) => kind === "step" && /^Check inputs (?:may have changed|differed); delivered files are unverified\.$/.test(String(data.title))));
    }
    const outcomes = brain.of("a").filter(({ kind }) => kind === "check");
    assert.deepEqual(outcomes.map(({ data }) => data.code), [0, 0]);
    assert.equal(git(remote, "show", "remy/a:fixture/line.txt"), "original");
  });
});

test("an interrupted check is neither repeated nor counted on restart", async (t) => {
  const scenarios = ["changed", "normalized", "unchanged", ...(process.platform === "win32" ? [] : ["mode"])] as const;
  for (const scenario of scenarios) await t.test(scenario, async (t) => {
    const { root, brain, remote, start } = await setUp(t);
    const runner = start();
    const hold = { name: "hold", command: `${node} -e "setInterval(()=>{},500)"` };
    const path = join(root, "runner", "work", "trees", "a");
    const inputs = scenario === "mode" ? [fix, { write: "mode.sh", text: "#!/bin/sh\nexit 0\n" }, { sh: "chmod +x mode.sh" }] as const : [fix, { write: ".gitattributes", text: "line.txt text eol=lf\n" }, { write: "line.txt", text: "line\n" }] as const;
    const check = scenario === "mode" ? { name: "test", command: "./mode.sh" } : suite;
    await brain.command("run.start", spec("a", [...inputs], { checks: [check, hold] }));
    await brain.event("a", ({ kind, data }) => kind === "check" && data.name === "test" && data.ok === true);
    await runner.close();

    if (scenario === "changed") writeFileSync(join(path, "sum.js"), "exports.sum = (a, b) => a - b;\n");
    if (scenario === "normalized") writeFileSync(join(path, "line.txt"), "line\r\n");
    if (scenario === "mode") chmodSync(join(path, "mode.sh"), 0o644);
    start();
    assert.deepEqual(await brain.ended("a"), { state: "failed", reason: interruptedChecks });
    const events = brain.of("a");
    assert.deepEqual(events.filter(({ kind }) => kind === "check").map(({ data }) => [data.name, data.code]), [["test", 0]]);
    assert.equal(events.filter(({ kind, data }) => kind === "step" && data.started && String(data.title).startsWith("Check: ")).length, 2);
    assert.equal(git(remote, "show", "remy/a:sum.js"), scenario === "changed" ? "exports.sum = (a, b) => a - b;" : "exports.sum = (a, b) => a + b;");
    if (scenario === "mode") assert.match(git(remote, "ls-tree", "remy/a", "mode.sh"), /^100644 /);
  });
});

test("a recorded push is recovered before resume or a queued Stop", async (t) => {
  for (const scenario of ["resume", "stop", "dirty", "unpushed"] as const) await t.test(scenario, async (t) => {
    const { root, brain, remote, start } = await setUp(t);
    const pushed = Promise.withResolvers<void>();
    const push = Workspaces.prototype.push;
    let attempts = 0;
    t.mock.method(Workspaces.prototype, "push", async function (this: Workspaces, ...args: Parameters<typeof push>) {
      attempts++;
      if (scenario !== "unpushed") await push.apply(this, args);
      if (attempts === 1) {
        pushed.resolve();
        await new Promise<never>((_, reject) => args[3].addEventListener("abort", () => reject(args[3].reason), { once: true }));
      }
    });
    const runner = start();
    await brain.command("run.start", spec("a", [fix], { checks: [suite] }));
    await pushed.promise;
    await runner.close();

    const runs = join(root, "runner", "runs");
    const journal = Journal.open(runs).find((run) => run.id === "a")!;
    const head = journal.saved.commit!;
    assert.match(head, /^[0-9a-f]+$/);
    assert.equal(journal.saved.pushed, undefined);
    journal.append("push", { branch: "remy/a", commit: scenario === "unpushed" ? git(remote, "rev-parse", "main") : head, ok: true });
    const tree = join(root, "runner", "work", "trees", "a");
    if (scenario === "dirty") writeFileSync(join(tree, "after.txt"), "not pushed");

    brain.commandsInWelcome = true;
    const stop = scenario === "resume" ? undefined : brain.command("run.stop", { runId: "a" });
    start();
    if (stop) assert.deepEqual(await stop, { stopped: true, unconfirmed: [] });
    assert.deepEqual(await brain.ended("a"), stop ? { state: "stopped" } : { state: "failed", reason: interruptedChecks });

    const { pushed: recovered } = JSON.parse(readFileSync(join(runs, "a", "run.json"), "utf8"));
    assert.equal(recovered, scenario === "unpushed" ? undefined : head);
    if (scenario !== "unpushed") {
      assert.equal(git(remote, "rev-parse", "remy/a"), head);
      assert.deepEqual(await brain.command("run.push", { runId: "a" }), { pushed: true });
    }
    assert.equal(attempts, 1);
    const kept = scenario === "dirty" || scenario === "unpushed";
    assert.deepEqual(await brain.command("run.close", { runId: "a" }), kept ? { closed: false, reason: "Its work isn't pushed yet." } : { closed: true });
    assert.equal(existsSync(tree), kept);
    if (scenario === "dirty") assert.equal(readFileSync(join(tree, "after.txt"), "utf8"), "not pushed");
  });
});

test("a restart before any check starts can still check the recovered work", async (t) => {
  const { brain, remote, start } = await setUp(t);
  const opening = Promise.withResolvers<void>();
  const capture = Workspaces.prototype.checkInput;
  let reads = 0;
  t.mock.method(Workspaces.prototype, "checkInput", async function (this: Workspaces, ...args: Parameters<typeof capture>) {
    if (reads++ === 0) {
      opening.resolve();
      await new Promise<never>((_, reject) => args[1].addEventListener("abort", () => reject(args[1].reason), { once: true }));
    }
    return capture.apply(this, args);
  });
  const runner = start();
  await brain.command("run.start", spec("a", [fix], { checks: [suite] }));
  await opening.promise;
  await runner.close();
  start();
  assert.equal((await brain.ended("a")).state, "done");
  assert.deepEqual(brain.of("a").filter(({ kind }) => kind === "check").map(({ data }) => data.code), [0]);
  assert.equal(git(remote, "show", "remy/a:sum.js"), "exports.sum = (a, b) => a + b;");
});

test("deleting a thread keeps a copy whose work is nowhere else", async (t) => {
  const { remote, brain, start } = await setUp(t);
  let path = remote;
  const { pathToFileURL } = await import("node:url");
  start({ remote: () => pathToFileURL(path).href });
  const close = (runId: string) => brain.command("run.close", { runId, place: true });
  await brain.command("run.start", spec("edited", [fix, { fail: "The model is unavailable." }]));
  await brain.ended("edited");
  await brain.command("run.start", spec("unpushed", [fix, { hear: "go.txt" }]));
  await brain.event("unpushed", (event) => event.kind === "step");
  assert.deepEqual(await close("unpushed"), { closed: false, reason: "Work is still going there." });
  path = `${remote}.gone`;
  await brain.command("run.say", { runId: "unpushed", text: "go" });
  await brain.ended("unpushed");
  for (const runId of ["edited", "unpushed"]) {
    assert.deepEqual(await close(runId), { closed: false, reason: "Some of its work isn't pushed, so this computer kept its copy." });
    assert.match((await brain.command("run.read", { runId, what: "diff" })).text, /a \+ b/);
  }
  path = remote;
  await brain.command("run.push", { runId: "unpushed" });
  assert.deepEqual(await close("unpushed"), { closed: true });
});

test("a long diff is given from its start, and says when it was cut", async (t) => {
  const { brain, start } = await setUp(t);
  start();
  for (const [id, lines] of [["long", 5_000], ["cut", 20_000]] as const) {
    await brain.command("run.start", spec(id, [{ write: "big.txt", text: `${"x".repeat(31)}\n`, times: lines }]));
    await brain.ended(id);
    const { text, truncated } = await brain.command("run.read", { runId: id, what: "diff" });
    assert.match(text, /^diff --git a\/big.txt/);
    assert.equal(truncated, id === "cut");
    assert.ok(text.length > 32 * Math.min(lines, 16_000));
    if (truncated) {
      const rest = await brain.command("run.read", { runId: id, what: "diff", offset: text.length });
      assert.equal((text + rest.text).split(`+${"x".repeat(31)}`).length - 1, lines);
      assert.equal(rest.truncated, false);
    }
  }
});

test("a push never overwrites work someone else added to the branch", async (t) => {
  const { root, remote, brain, start } = await setUp(t);
  start();
  await brain.command("run.start", spec("a", [fix, { hear: "go.txt" }]));
  await brain.event("a", (event) => event.kind === "step");
  const other = join(root, "other");
  git(root, "clone", "--quiet", remote, other);
  git(other, "switch", "--quiet", "-c", "remy/a");
  git(other, "-c", "user.name=O", "-c", "user.email=o@example.invalid", "commit", "--quiet", "--allow-empty", "-m", "Theirs");
  git(other, "push", "--quiet", "origin", "remy/a");
  await brain.command("run.say", { runId: "a", text: "go" });
  assert.equal((await brain.ended("a")).state, "failed");
  assert.equal(git(remote, "log", "-1", "--format=%s", "remy/a"), "Theirs");
  // A later run on that branch starts from what is there.
  await brain.command("run.start", spec("b", [fix], { branch: "remy/a", repo: "Owner/App" })).catch(() => {});
  assert.equal((await brain.ended("b")).state, "done");
  assert.deepEqual(git(remote, "log", "-2", "--format=%s", "remy/a").split("\n"), ["Did every step", "Theirs"]);
});

test("many runs share one clone and wait their turn", async (t) => {
  const { root, remote, brain, start } = await setUp(t);
  start();
  const ids = Array.from({ length: 12 }, (_, i) => `run-${i}`);
  await Promise.all(ids.map((id) => brain.command("run.start", spec(id, [fix, { write: "who.txt", text: id }, { wait: 200 }]))));
  await Promise.all(ids.map((id) => brain.ended(id)));
  for (const id of ids) assert.equal(git(remote, "show", `remy/${id}:who.txt`), id);
  assert.equal(readdirSync(join(root, "runner", "work", "repos")).length, 1);
  let now = 0;
  let most = 0;
  for (const event of ids.flatMap((id) => brain.of(id)).filter((event) => event.kind === "state").sort((a, b) => a.at - b.at || (a.data.state === "running" ? 1 : -1))) {
    now += event.data.state === "running" ? 1 : event.data.state === "queued" ? 0 : -1;
    most = Math.max(most, now);
  }
  assert.ok(most <= 4, `${most} at once`);
});

test("a killed runner picks its runs up again, with their files and session", async (t) => {
  const { root, remote, brain } = await setUp(t);
  const options = { root: join(root, "runner"), url: brain.url, remote, env, parallel: 1 };
  const launch = () => {
    const child = spawn(process.execPath, [fileURLToPath(new URL("scripted-runner.ts", import.meta.url)), JSON.stringify(options)], { stdio: ["ignore", "ignore", "inherit"] });
    t.after(() => child.kill("SIGKILL"));
    return child;
  };
  const first = launch();
  const starting = brain.command("run.start", spec("a", [fix, { crash: "session.txt" }]));
  await starting;
  await brain.command("run.start", spec("b", [fix]));
  await brain.event("a", (event) => event.data.title === "Saved a session");
  first.kill("SIGKILL");
  await once(first, "exit");
  // The last line it was writing was cut short.
  appendFileSync(join(root, "runner", "runs", "a", "events.jsonl"), '{"runId":"a","seq":');
  launch();
  assert.equal((await brain.ended("a")).state, "done");
  assert.equal((await brain.ended("b")).state, "done");
  assert.equal(git(remote, "show", "remy/a:session.txt"), "session of a");
  assert.equal(git(remote, "show", "remy/a:sum.js"), "exports.sum = (a, b) => a + b;");
  assert.deepEqual(brain.states("a"), ["queued", "running", "queued", "running", "done"]);
});

test("a runner killed once its work is done finishes what is left, and does nothing twice", async (t) => {
  const { root, remote, brain } = await setUp(t);
  const options = { root: join(root, "runner"), url: brain.url, remote, env, parallel: 2 };
  const launch = () => {
    const child = spawn(process.execPath, [fileURLToPath(new URL("scripted-runner.ts", import.meta.url)), JSON.stringify(options)], { stdio: ["ignore", "ignore", "inherit"] });
    t.after(() => child.kill("SIGKILL"));
    return child;
  };
  const again = async (child: ReturnType<typeof launch>) => { child.kill("SIGKILL"); await once(child, "exit"); return launch(); };
  let runner = launch();
  // Killed during its last check, and again as soon as the push is known.
  const slow = { name: "slow", command: `${node} -e "require('fs').appendFileSync('.git/slow','x');setTimeout(()=>{},1500)"` };
  await brain.command("run.start", spec("a", [fix, { sh: "echo once >> count.txt" }], { checks: [suite, slow] }));
  await brain.event("a", (event) => event.data.name === "test");
  runner = await again(runner);
  await brain.event("a", (event) => event.kind === "push");
  runner = await again(runner);
  assert.deepEqual(await brain.ended("a"), { state: "failed", reason: interruptedChecks });
  assert.equal(git(remote, "show", "remy/a:count.txt"), "once");
  const kinds = brain.of("a").map((event) => event.kind);
  for (const kind of ["commit", "push"]) assert.equal(kinds.filter((one) => one === kind).length, 1, kind);
  assert.deepEqual(brain.of("a").filter((event) => event.kind === "check").map((event) => event.data.name), ["test"]);

  // What he said before the kill still reaches the work.
  await brain.command("run.start", spec("b", [fix, { wait: 1_500 }, { hear: "said.txt" }]));
  await brain.event("b", (event) => event.kind === "step");
  assert.deepEqual(await brain.command("run.say", { runId: "b", text: "Use tabs" }), { accepted: true });
  await again(runner);
  assert.equal((await brain.ended("b")).state, "done");
  assert.equal(git(remote, "show", "remy/b:said.txt"), "Use tabs");
});

test("a stop that was waiting for a killed runner beats the runs it would pick up", async (t) => {
  const { root, remote, brain } = await setUp(t);
  const options = { root: join(root, "runner"), url: brain.url, remote, env, parallel: 1 };
  const launch = () => {
    const child = spawn(process.execPath, [fileURLToPath(new URL("scripted-runner.ts", import.meta.url)), JSON.stringify(options)], { stdio: ["ignore", "ignore", "inherit"] });
    t.after(() => child.kill("SIGKILL"));
    return child;
  };
  const first = launch();
  await brain.command("run.start", spec("a", [{ crash: "session.txt" }]));
  await brain.command("run.start", spec("b", [fix]));
  await brain.event("a", (event) => event.data.title === "Saved a session");
  first.kill("SIGKILL");
  await once(first, "exit");
  const stopping = Promise.all(["a", "b"].map((runId) => brain.command("run.stop", { runId })));
  launch();
  assert.deepEqual(await stopping, [{ stopped: true, unconfirmed: [] }, { stopped: true, unconfirmed: [] }]);
  for (const id of ["a", "b"]) assert.equal((await brain.ended(id)).state, "stopped");
  await sleep(500);
  assert.equal(git(remote, "branch", "--list", "remy/*"), "");
});

test("a restart waits for pending stops before resuming work, even when starts are repeated", async (t) => {
  const { brain, start } = await setUp(t);
  const info = { id: "r1", kind: "pc" as const, name: "Test", os: "", arch: "", cpus: 1, memoryMb: 1, parallel: 1 };
  const first = start({ info });
  const active = spec("a", [{ crash: "session.txt" }], { access: "read" });
  const next = spec("b", [{ text: "Started once" }], { access: "read" });
  await brain.command("run.start", active);
  await brain.event("a", (event) => event.data.title === "Saved a session");
  await brain.command("run.start", next);
  await brain.down();
  const stop = brain.command("run.stop", { runId: "a" });
  await first.close();

  brain.commandsInWelcome = true;
  const again = brain.command("run.start", active);
  const repeated = brain.command("run.start", next);
  start({ info });
  await brain.listen();
  assert.deepEqual(await stop, { stopped: true, unconfirmed: [] });
  await Promise.all([again, repeated]);
  assert.equal((await brain.ended("a")).state, "stopped");
  assert.equal((await brain.ended("b")).state, "done");
  assert.deepEqual(brain.states("a"), ["queued", "running", "queued", "stopped"]);
  assert.equal(brain.of("b").filter((event) => event.data.text === "Started once").length, 1);
});

test("runs that share a workspace keep their own changes, and stopping the first leaves the second alone", async (t) => {
  const { brain, start } = await setUp(t);
  start();
  const place = { workspace: "w1", branch: "remy/shared" };
  await brain.command("run.start", spec("one", [fix], place));
  assert.equal((await brain.ended("one")).state, "done");
  await brain.command("run.start", spec("two", [{ write: "two.txt", text: "two\n" }, { sh: `${node} -e "setTimeout(()=>{},2500)"` }], place));
  await brain.event("two", (event) => event.kind === "step" && event.data.title === "Running a command");
  await sleep(300);
  assert.deepEqual(await brain.command("run.stop", { runId: "one" }), { stopped: true, unconfirmed: [] });
  const changes = async (runId: string) => (await brain.command("run.read", { runId, what: "diff" })).text.match(/^diff .*$/gm);
  assert.deepEqual(await changes("one"), ["diff --git a/sum.js b/sum.js"]);
  assert.deepEqual(await changes("two"), ["diff --git a/sum.js b/sum.js", "diff --git a/two.txt b/two.txt"]);
  assert.equal((await brain.ended("two")).state, "done", "its command wasn't ended");
});

test("a message for a run that waits after a restart reaches it once, or is refused if its work is done", async (t) => {
  const { root, remote, brain } = await setUp(t);
  const launch = (parallel: number) => {
    const options = { root: join(root, "runner"), url: brain.url, remote, env, parallel };
    const child = spawn(process.execPath, [fileURLToPath(new URL("scripted-runner.ts", import.meta.url)), JSON.stringify(options)], { stdio: ["ignore", "ignore", "inherit"] });
    t.after(() => child.kill("SIGKILL"));
    return child;
  };
  const first = launch(3);
  const slow = { name: "slow", command: `${node} -e "setTimeout(()=>{},2000)"` };
  await brain.command("run.start", spec("a", [{ wait: 3_000 }]));
  await brain.command("run.start", spec("b", [fix, { wait: 3_000 }, { heard: "heard.json" }]));
  await brain.command("run.start", spec("c", [fix], { checks: [suite, slow] }));
  await brain.command("run.say", { runId: "b", text: "Before" }, "before");
  await brain.event("c", (event) => event.data.name === "test");
  first.kill("SIGKILL");
  await once(first, "exit");
  // The kill came before the answer to the first message was kept.
  rmSync(join(root, "runner", "answers.json"));
  const second = launch(1);
  await brain.event("b", (event) => event.data.reason === "The runner restarted.");
  assert.deepEqual(await brain.command("run.say", { runId: "b", text: "Before" }, "before"), { accepted: true });
  assert.deepEqual(await brain.command("run.say", { runId: "b", text: "After" }), { accepted: true });
  assert.deepEqual(await brain.command("run.say", { runId: "c", text: "Too late" }), { accepted: false });
  assert.equal((await brain.ended("b")).state, "done");
  assert.deepEqual(await brain.ended("c"), { state: "failed", reason: interruptedChecks });
  assert.equal(git(remote, "show", "remy/b:heard.json"), '["Before","After"]');
  rmSync(join(root, "runner", "answers.json"));
  second.kill("SIGKILL");
  await once(second, "exit");
  launch(1);
  assert.deepEqual(await brain.command("run.say", { runId: "b", text: "Before" }, "before"), { accepted: true }, "also once the run has ended");
});

test("a run that waits after a restart isn't stopped until what it had started is gone", { skip: process.platform !== "linux" && "only Linux can see it" }, async (t) => {
  const { root, remote, brain } = await setUp(t);
  const launch = (parallel: number) => {
    const options = { root: join(root, "runner"), url: brain.url, remote, env, parallel };
    const child = spawn(process.execPath, [fileURLToPath(new URL("scripted-runner.ts", import.meta.url)), JSON.stringify(options)], { stdio: ["ignore", "ignore", "inherit"] });
    t.after(() => child.kill("SIGKILL"));
    return child;
  };
  const first = launch(2);
  const beats = join(root, "beats");
  await brain.command("run.start", spec("a", [{ wait: 600_000 }]));
  await brain.command("run.start", spec("b", [{ sh: `setsid ${node} -e "setInterval(()=>require('fs').appendFileSync('${beats}',Date.now()+' '),1)" > /dev/null 2>&1 &` }, { wait: 600_000 }]));
  while (!existsSync(beats)) await sleep(50);
  first.kill("SIGKILL");
  await once(first, "exit");
  launch(1);
  await brain.event("b", (event) => event.data.reason === "The runner restarted.");
  assert.deepEqual(await brain.command("run.stop", { runId: "b" }), { stopped: true, unconfirmed: [] });
  const { at } = await brain.state("b", "stopped");
  const last = Number(readFileSync(beats, "utf8").trim().split(" ").at(-1));
  assert.ok(last <= at, `it still ran ${last - at} ms after it was called stopped`);
  await brain.command("run.stop", { runId: "a" });
});

test("a stop finds a process that left the run's group", { skip: process.platform !== "linux" && "only Linux can see it" }, async (t) => {
  // Another runner on this computer has a run of the same name, which must be left alone.
  const [mine, other] = await Promise.all([1, 2].map(async () => {
    const { root, brain, start } = await setUp(t);
    const file = join(root, "daemon");
    start();
    await brain.command("run.start", spec("a", [{ sh: `setsid sh -c 'echo $$ > "${file}"; exec sleep 600' & exec sleep 600` }]));
    while (!existsSync(file) || !readFileSync(file, "utf8")) await sleep(50);
    return { brain, pid: Number(readFileSync(file, "utf8")) };
  }));
  assert.ok(alive(mine!.pid) && alive(other!.pid));
  assert.deepEqual(await mine!.brain.command("run.stop", { runId: "a" }), { stopped: true, unconfirmed: [] });
  assert.ok(!alive(mine!.pid));
  assert.ok(alive(other!.pid));
});

test("runs don't see the runner's own environment", async (t) => {
  const { remote, brain, start } = await setUp(t);
  process.env.RUNNER_ONLY = "secret";
  t.after(() => delete process.env.RUNNER_ONLY);
  start();
  await brain.command("run.start", spec("a", [{ sh: `${node} -e "require('fs').writeFileSync('env.json',JSON.stringify(Object.keys(process.env)))"` }]));
  await brain.ended("a");
  const names: string[] = JSON.parse(git(remote, "show", "remy/a:env.json"));
  assert.ok(!names.includes("RUNNER_ONLY"));
  assert.ok(names.includes("REMY_RUN_TREE"));
});

test("a bad job is refused by name", async (t) => {
  const { brain, start } = await setUp(t);
  start();
  const good = spec("a", [fix]);
  for (const [change, what] of [
    [{ runId: "../a" }, "run id"], [{ repo: "owner/../app" }, "repo"], [{ repo: "-x/app" }, "repo"], [{ base: "--upload-pack=x" }, "base"],
    [{ branch: "main" }, "branch"], [{ branch: "a..b" }, "branch"], [{ branch: "refs/heads/main" }, "branch"], [{ access: "all" }, "access"],
    [{ checks: [{ name: "../../x", command: "true" }] }, "check name"], [{ minutes: 0 }, "minutes"],
  ] as [object, string][]) {
    await assert.rejects(brain.command("run.start", { ...good, ...change }), { code: "invalid", message: `Bad ${what}.` });
  }
  await assert.rejects(brain.command("run.start", { ...good, checks: [suite, { ...suite, command: "true" }] }), { code: "invalid", message: "Two checks have the same name." });
  await assert.rejects(brain.command("run.start", { ...good, engine: "none" }), { code: "refused" });
  await assert.rejects(brain.command("run.stop", { runId: "zz" }), { code: "unknown" });
});
