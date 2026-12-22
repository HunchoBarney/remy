// A project's own install and test commands. Codex's sandbox is played by a stand-in that runs the command as it is.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { planTests } from "../src/harness/affected.ts";
import { Commands } from "../src/harness/commands.ts";
import { page, withNote } from "../src/harness/conversation.ts";
import { anew, setUp } from "./task.mjs";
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

test("a command dies with the helper, however the helper went, and the next one waits for that", async () => {
  const run = await setUp();
  const notes = join(run.root, "notes");
  const line = "trap '' TERM; echo $$ > started; sleep 2; echo x > survived";
  const helper = spawn(process.execPath, ["--input-type=module", "-e", `
    import { Commands } from ${JSON.stringify(new URL("../src/harness/commands.ts", import.meta.url).href)};
    const command = ${JSON.stringify({ line, path: process.env.PATH, packages: join(run.root, "packages"), installs: true, timeoutMs: 60_000 })};
    await new Commands(${JSON.stringify(notes)}).run(${JSON.stringify(join(import.meta.dirname, "fake-codex", "codex"))}, { ...command, cwd: () => ${JSON.stringify(run.path)}, signal: new AbortController().signal });
  `], { stdio: "inherit" });
  for (const end = Date.now() + 20_000; !existsSync(join(run.path, "started")) && Date.now() < end; ) await new Promise((done) => setTimeout(done, 20));
  const [group] = readdirSync(notes);
  const scratch = readFileSync(join(notes, group), "utf8");
  assert.ok(existsSync(scratch));
  helper.kill("SIGKILL");
  await new Commands(notes).settled;
  assert.throws(() => process.kill(-Number(group), 0));
  assert.deepEqual([readdirSync(notes), existsSync(scratch)], [[], false]);
  await new Promise((done) => setTimeout(done, 2_500));
  assert.equal(existsSync(join(run.path, "survived")), false);
});

test("nothing runs in another folder that took the task's place", async () => {
  const run = await setUp();
  await run.call("project.setup.set", { projectId: run.project.projectId, install: "touch installed", test: "touch tested" });
  const { runId } = await run.call("checks.run", { scope: "all" });
  renameSync(run.path, `${run.path}-moved`);
  symlinkSync(run.folder, run.path);
  await finished(run, runId);
  assert.equal((await run.refuses("checks.run", { scope: "all" })).reason, "workspaceMissing");
  run.harness.state.saveTask({ ...run.harness.state.task("task"), launched: false, installs: true });
  assert.equal(await run.harness.install("task", new AbortController().signal, () => {}), undefined);
  assert.deepEqual(readdirSync(run.folder).filter((name) => /ed$/.test(name)), []);
});

test("a test run asked for twice, or cut off by a restart, still has an end", async () => {
  const run = await setUp();
  await run.call("project.setup.set", { projectId: run.project.projectId, test: "echo ran >> ran; exit 4" });
  const ask = async (harness, commandId) => {
    const { result, after } = await harness.once(commandId, async () => ({ result: await harness.handle("checks.run", { threadId: "task", scope: "all" }) }));
    after?.();
    return result.runId;
  };
  const runId = await ask(run.harness, "one");
  const first = await finished(run, runId);
  run.events.length = 0;
  const next = anew(run);
  assert.equal(await ask(next, "one"), runId);
  const { output: _, ...again } = await finished(run, runId);
  assert.deepEqual({ ...again, output: first.output }, first);
  assert.equal(readFileSync(join(run.path, "ran"), "utf8"), "ran\n");

  await finished(run, await ask(next, "later"));
  run.events.length = 0;
  assert.equal(await ask(anew(run), "one"), runId);
  assert.equal((await finished(run, runId)).exitCode, 4, "also after another run of the same tests");

  await run.call("project.setup.set", { projectId: run.project.projectId, test: "sleep 60" });
  const cut = await ask(next, "two");
  run.events.length = 0;
  anew(run).endLostChecks();
  assert.equal((await finished(run, cut)).outcome, "stopped");
  await next.checks.close();
});

test("tests read the downloads an install made, and have caches of their own", async () => {
  const run = await setUp();
  const packages = join(run.root, "base", "harness", "packages", run.project.projectId);
  mkdirSync(join(packages, "go"), { recursive: true });
  await run.call("project.setup.set", { projectId: run.project.projectId, test: 'echo "$GOMODCACHE"; echo "cargo=$CARGO_HOME"; for folder in "$GOCACHE" "$UV_CACHE_DIR" "$npm_config_cache" "$XDG_CACHE_HOME"; do case "$folder" in "$TMPDIR"/*) echo own ;; esac; done' });
  const { output } = await check(run);
  assert.ok(output.includes(`${join(packages, "go")}\ncargo=\nown\nown\nown\nown\n`), output);
  assert.ok(!/writable_roots=[^\n]*packages/.test(output), "and can't change the downloads");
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
  const installed = (name, text = "") => {
    write(run.path, { [`node_modules/.bin/${name}`]: `#!/bin/sh\n${text}\n` });
    chmodSync(join(run.path, "node_modules", ".bin", name), 0o755);
  };
  script("vitest run");
  assert.equal(plan("npm test", "src/a.ts").scopeUsed, "all", "not where it is looked for");
  installed("vitest");
  installed("jest");
  assert.deepEqual(plan("npm test", "src/a.ts", "it's.js"), {
    line: "./node_modules/.bin/vitest related --run --reporter=default './src/a.ts' './it'\\''s.js'",
    scopeUsed: "affected",
    why: "Only the tests that import the 2 files this task changed.",
    instead: { line: "npm test", scopeUsed: "all", why: "No test imports the 2 files this task changed, so this ran everything." },
  });
  for (const path of ["package-lock.json", "README.md", "vitest.config.ts", "test/setup.ts"]) assert.equal(plan("npm test", path).scopeUsed, "all", path);
  assert.equal(plan("npm test").scopeUsed, "all");
  assert.equal(planTests(run.path, "npm test", "affected", [{ path: "src/a.ts", status: "deleted", binary: false }]).scopeUsed, "all");
  write(run.path, { "package.json": JSON.stringify({ scripts: { pretest: "tsc", test: "vitest run" } }) });
  assert.equal(plan("npm test", "src/a.ts").scopeUsed, "all", "what runs before the tests would be left out");
  script("jest");
  assert.match(plan("pnpm test", "src/a.ts").line, /jest .*--findRelatedTests '\.\/src\/a\.ts'$/);
  script("npm run lint && vitest run");
  assert.deepEqual([plan("npm test", "src/a.ts").scopeUsed, plan("npm test", "src/a.ts").line], ["all", "npm test"]);
  assert.equal(plan("cargo test", "src/a.rs").scopeUsed, "all");

  rmSync(join(run.path, "package.json"));
  write(run.folder, { ".git/info/exclude": "node_modules\n" });
  write(run.path, { "a.js": "export {};\n" });
  await run.call("project.setup.set", { projectId: run.project.projectId, test: "vitest run" });
  for (const said of ["No test files found, exiting with code 0", "No affected test files found, exiting with code 0", "Tests  2 skipped (2)", ""]) {
    installed("vitest", `echo '${said}'`);
    const none = await check(run, "affected");
    assert.deepEqual([none.command, none.scopeUsed], ["vitest run", "all"], "no test at all is not a pass");
  }
  installed("vitest", "echo 'Tests  1 passed (1)'");
  const some = await check(run, "affected");
  assert.deepEqual([some.outcome, some.scopeUsed], ["passed", "affected"]);
});
