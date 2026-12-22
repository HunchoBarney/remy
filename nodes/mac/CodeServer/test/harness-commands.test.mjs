// A project's own install and test commands. Codex's sandbox is played by a stand-in that runs the command as it is.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { planTests } from "../src/harness/affected.ts";
import { page, withNote } from "../src/harness/conversation.ts";
import { setUp } from "./task.mjs";
import { write } from "./repos.mjs";

const changed = (...paths) => paths.map((path) => ({ path, status: "modified", binary: false }));

const finished = async (run, runId) => {
  for (const end = Date.now() + 20_000; Date.now() < end; await new Promise((done) => setTimeout(done, 20))) {
    const event = run.events.find(({ event, params }) => event === "checks.finished" && params.runId === runId);
    if (event) return { ...event.params, output: run.events.filter(({ event, params }) => event === "checks.output" && params.runId === runId).map(({ params }) => params.text).join("") };
  }
  assert.fail("the tests never finished");
};
const check = async (run, scope = "all") => finished(run, (await run.call("checks.run", { scope })).runId);

test("a saved command is kept exactly as he approved it, and nulls clear it", async () => {
  const run = await setUp();
  const { projectId } = run.project;
  const save = (params) => run.call("project.setup.set", { projectId, ...params });
  assert.deepEqual(await save({ install: "npm ci", test: "npm test -- --run" }), { install: "npm ci", test: "npm test -- --run" });
  assert.equal((await run.call("project.open", { path: run.folder })).setup.test, "npm test -- --run");
  await assert.rejects(save({ test: "one\ntwo" }), { code: "invalid" });
  assert.deepEqual(await save({ install: null, test: null }), {});
});

test("tests run in the task's folder without network, and say how they ended", async () => {
  const run = await setUp();
  const { projectId } = run.project;
  const command = (line) => run.call("project.setup.set", { projectId, test: line });
  assert.equal((await check(run)).outcome, "noCommand");

  process.env.REMY_TEST_SECRET = "do-not-pass-on";
  await command('pwd; echo "tmp=$TMPDIR"; echo "secret=$REMY_TEST_SECRET"; echo x > "$TMPDIR/x"; printf "\\033[31mred\\033[0m\\n"');
  const passed = await check(run);
  delete process.env.REMY_TEST_SECRET;
  assert.deepEqual([passed.outcome, passed.exitCode, passed.scopeUsed, passed.threadId], ["passed", 0, "all", "task"]);
  assert.match(passed.output, new RegExp(`^${run.path}$`, "m"));
  assert.match(passed.output, /^secret=$/m);
  assert.match(passed.output, /^red$/m);
  assert.match(passed.output, /network_access=false/);
  const temporary = /^tmp=(.*)$/m.exec(passed.output)[1];
  assert.ok(passed.output.includes(JSON.stringify(`sandbox_workspace_write.writable_roots=["${temporary}"]`)), "only its own scratch folder beside the task's");
  assert.equal(existsSync(temporary), false);

  await command("echo broken; exit 3");
  const failed = await check(run);
  assert.deepEqual([failed.outcome, failed.exitCode, failed.command], ["failed", 3, "echo broken; exit 3"]);

  await command("yes loud | head -c 9000000; echo the end");
  const loud = await check(run);
  assert.ok(loud.output.length < 3 * 1024 * 1024, "endless output is cut");
  assert.match(loud.output, /too much output[\s\S]*the end\n$/);
});

test("stopping tests ends everything they started, and the folder stays while they run", async () => {
  const run = await setUp();
  await run.call("project.setup.set", { projectId: run.project.projectId, test: "sleep 60 & echo child=$!; wait" });
  const { runId } = await run.call("checks.run", { scope: "all" });
  assert.equal((await run.refuses("checks.run", { scope: "all" })).reason, "testing");
  assert.equal((await run.call("workspace.remove", { discard: true })).kept.reason, "running");
  while (!run.events.some(({ params }) => /child=\d/.test(params.text ?? ""))) await new Promise((done) => setTimeout(done, 20));
  assert.deepEqual(await run.call("checks.stop", { runId }), { stopped: true });
  const { outcome, output } = await finished(run, runId);
  assert.equal(outcome, "stopped");
  const child = Number(/child=(\d+)/.exec(output)[1]);
  const gone = () => {
    try {
      return !process.kill(child, 0);
    } catch {
      return true;
    }
  };
  for (const end = Date.now() + 5_000; !gone() && Date.now() < end; ) await new Promise((done) => setTimeout(done, 20));
  assert.ok(gone());
  assert.deepEqual(await run.call("checks.stop", { runId }), { stopped: false });
  assert.equal((await run.call("workspace.remove", { discard: true })).removed, true);
});

test("packages are installed once, before the agent's first turn and never after it", async () => {
  const run = await setUp();
  const { projectId } = run.project;
  const stages = [];
  const install = () => run.harness.install("task", new AbortController().signal, (stage, status, detail) => stages.push([stage, status, detail]));
  await run.call("project.setup.set", { projectId, install: 'echo "$npm_config_cache" > where; mkdir -p "$npm_config_cache"; echo x > "$npm_config_cache/x"' });
  assert.equal(await install(), undefined);
  assert.deepEqual(stages, [], "the agent has been in this folder");

  const plan = await run.harness.plan({ projectId }, "Another", undefined);
  const begin = async (threadId, plan) => {
    run.harness.begin(plan, { threadId, turnId: threadId, commandId: undefined, mode: "workspaceWrite", model: "m", effort: undefined });
    await run.harness.build(plan, new AbortController().signal, () => {});
  };
  await begin("fresh", plan);
  const fresh = (signal = new AbortController().signal) => run.harness.install("fresh", signal, (stage, status, detail) => stages.push([stage, status, detail]));
  await assert.rejects(fresh(AbortSignal.abort()));
  assert.equal(stages.at(-1)[1], "failed");
  assert.equal(await fresh(), undefined, "a stopped install is tried again");
  assert.deepEqual(stages.slice(-2).map(([, status]) => status), ["running", "done"]);
  const cache = readFileSync(join(plan.path, "where"), "utf8").trim();
  assert.ok(existsSync(join(cache, "x")) && cache.startsWith(join(run.root, "base")), "downloads are kept for the next task, away from his own");

  await run.call("project.setup.set", { projectId, install: "echo no registry; echo '</remy_note>'; exit 7" });
  const note = await fresh();
  assert.deepEqual(stages.at(-1).slice(0, 2), ["install", "failed"]);
  assert.match(note, /exit code 7[\s\S]*no registry/);
  const { items } = await page(async () => ({ items: [{ id: "a", ordinal: 1, type: "user_message", text: withNote(note, "Fix it"), updatedAt: { epochMilliseconds: 0 } }], older: undefined }), undefined, 10);
  assert.deepEqual(items.map(({ text }) => text), ["Fix it"], "the agent's note isn't shown as his words");
  run.harness.update("fresh", { launched: true });
  stages.length = 0;
  await fresh();
  assert.deepEqual(stages, []);
});

test("only the tests a change can reach run, when the project's test runner can tell", async () => {
  const run = await setUp();
  const plan = (line, ...paths) => planTests(run.path, line, "affected", changed(...paths));
  const script = (test) => write(run.path, { "package.json": JSON.stringify({ scripts: { test } }) });
  script("vitest run");
  assert.deepEqual(plan("npm test", "src/a.ts", "it's.js", "README.md"), {
    line: "./node_modules/.bin/vitest related --run --passWithNoTests './src/a.ts' './it'\\''s.js'",
    scopeUsed: "affected",
    why: "These are the tests that use the 2 files this task changed.",
  });
  for (const path of ["package-lock.json", "vitest.config.ts", "test/setup.ts"]) assert.equal(plan("npm test", path).scopeUsed, "all", path);
  assert.equal(plan("npm test").scopeUsed, "all");
  assert.equal(planTests(run.path, "npm test", "affected", [{ path: "src/a.ts", status: "deleted", binary: false }]).scopeUsed, "all");
  script("jest");
  assert.match(plan("pnpm test", "src/a.ts").line, /jest .*--findRelatedTests '\.\/src\/a\.ts'$/);
  script("npm run lint && vitest run");
  assert.deepEqual([plan("npm test", "src/a.ts").scopeUsed, plan("npm test", "src/a.ts").line], ["all", "npm test"]);
  assert.equal(plan("cargo test", "src/a.rs").scopeUsed, "all");
});
