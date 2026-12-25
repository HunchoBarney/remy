import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Codex } from "../src/codex.ts";
import { env, git, node, setUp, spec, test as suite } from "./harness.ts";
import { Model } from "./model.ts";

const dir = process.env.CODEX_DIR;
const skip = !dir && "set CODEX_DIR to an unpacked Codex package";
const codexSpec = (runId: string, script: string, change = {}) => ({ ...spec(runId, []), engine: "codex", prompt: `Do the work. script: ${script}`, ...change });
const fixIt = "printf 'exports.sum = (a, b) => a + b;\\n' > sum.js";

async function withCodex(t: Parameters<typeof setUp>[0], scripts: ConstructorParameters<typeof Model>[0]) {
  const all = await setUp(t);
  const model = await new Model(scripts).listen();
  const home = join(all.root, "codex-home");
  mkdirSync(home);
  writeFileSync(join(home, "auth.json"), '{"stand-in":"sign-in-secret"}', { mode: 0o600 });
  const codex = new Codex({ dir: dir!, home, scratch: join(all.root, "scratch"), env, config: model.config(), model: "stand-in" });
  t.after(() => model.close());
  return { ...all, model, codex, start: () => all.start({ engines: { codex } }) };
}

test("the real Codex edits a worktree, and the runner checks and pushes it", { skip }, async (t) => {
  const { remote, brain, model, start } = await withCodex(t, { fix: [{ cmd: "cat sum.js" }, { cmd: fixIt }, "Fixed the sum\nIt adds now."] });
  start();
  await brain.command("run.start", codexSpec("a", "fix", { checks: [suite] }));
  assert.deepEqual(await brain.ended("a"), { state: "done", summary: "Fixed the sum" });
  assert.equal(git(remote, "show", "remy/a:sum.js"), "exports.sum = (a, b) => a + b;");
  assert.equal(git(remote, "log", "-1", "--format=%s", "remy/a"), "Fixed the sum");
  assert.match(model.outputs.get("fix")![0]!, /a - b/);
  const kinds = brain.of("a").map((event) => event.kind);
  for (const kind of ["step", "text", "usage", "check", "commit", "push"]) assert.ok(kinds.includes(kind as never), kind);
});

test("many Codex runs share one Codex, each in its own worktree", { skip }, async (t) => {
  const ids = ["a", "b", "c", "d"];
  const { remote, brain, start } = await withCodex(t, Object.fromEntries(ids.map((id) => [id, [{ cmd: `echo ${id} > who.txt; pwd` }, `I am ${id}`]])));
  start();
  await Promise.all(ids.map((id) => brain.command("run.start", codexSpec(id, id))));
  for (const id of ids) {
    assert.deepEqual(await brain.ended(id), { state: "done", summary: `I am ${id}` });
    assert.equal(git(remote, "show", `remy/${id}:who.txt`), id);
  }
});

test("a stop ends a command Codex started and what that left in the background", { skip }, async (t) => {
  const { root, brain, start } = await withCodex(t, { slow: [{ cmd: 'sleep 600 & echo $! > ../../../../pid; sleep 600', yield_time_ms: 30_000 }] });
  start();
  const pid = join(root, "pid");
  await brain.command("run.start", codexSpec("a", "slow"));
  while (!existsSync(pid) || !readFileSync(pid, "utf8")) await sleep(50);
  assert.deepEqual(await brain.command("run.stop", { runId: "a" }), { stopped: true, unconfirmed: [] });
  assert.throws(() => process.kill(Number(readFileSync(pid, "utf8")), 0));
  assert.equal((await brain.ended("a")).state, "stopped");
});

test("a run carries on in the same Codex conversation when the runner restarts", { skip }, async (t) => {
  const { remote, brain, model, start } = await withCodex(t, { two: [{ cmd: fixIt }, { cmd: "echo more > more.txt" }, "Both done"] });
  model.delayMs = 1_500;
  const first = start();
  await brain.command("run.start", { ...codexSpec("a", "two"), context: "The issue: more is missing" });
  await brain.event("a", (event) => event.kind === "step");
  await first.close();
  model.delayMs = 0;
  start();
  assert.equal((await brain.ended("a")).state, "done");
  assert.equal(git(remote, "show", "remy/a:more.txt"), "more");
  assert.equal(model.outputs.get("two")!.length, 2, "the first command wasn't run again");
  assert.match(model.sent, /computer running this task restarted/);
  assert.equal(model.sent.slice(model.sent.lastIndexOf('{"model"')).split("more is missing").length, 2, "the issue is there once");
});

test("a run that goes on in a conversation counts from the conversation's start, and says which it is", { skip }, async (t) => {
  const { brain, start } = await withCodex(t, { one: [{ cmd: fixIt }, "Fixed"] });
  const first = start();
  const used = async (runId: string) => { assert.equal((await brain.ended(runId)).state, "done"); return brain.of(runId).filter((event) => event.kind === "usage").map((event) => event.data); };
  await brain.command("run.start", codexSpec("a", "one"));
  const a = await used("a");
  assert.deepEqual(a.map(({ input, output }) => [input, output]), [[10, 5], [20, 10]]);
  await first.close();
  start();
  await brain.command("run.start", { ...codexSpec("b", "one"), prompt: "Look again", workspace: "a", branch: "remy/a" });
  const b = await used("b");
  assert.deepEqual([b.at(-1)!.input, b.at(-1)!.output], [30, 15], "the first run's tokens are in it");
  assert.ok(a[0]!.session);
  assert.ok([...a, ...b].every(({ session }) => session === a[0]!.session));
});

test("deleting a thread deletes Codex's own copy of what its commands printed, and nothing of another's", { skip }, async (t) => {
  const { root, brain, start } = await withCodex(t, { one: [{ cmd: "echo printed-$((40 + 2))" }, "Done"], two: [{ cmd: "echo printed-$((40 + 3))" }, "Done"] });
  const first = start();
  for (const [id, script] of [["a", "one"], ["b", "two"]] as const) {
    await brain.command("run.start", codexSpec(id, script));
    assert.equal((await brain.ended(id)).state, "done");
  }
  const home = join(root, "codex-home");
  const has = (text: string) => readdirSync(join(home, "sessions"), { recursive: true, withFileTypes: true }).some((entry) => entry.isFile() && readFileSync(join(entry.parentPath, entry.name), "utf8").includes(text));
  const gone = async (text: string) => { for (const until = Date.now() + 20_000; has(text); await sleep(50)) assert.ok(Date.now() < until, `${text} is still there`); };
  assert.deepEqual([has("printed-42"), has("printed-43")], [true, true]);
  assert.deepEqual(await brain.command("run.close", { runId: "a", place: true }), { closed: true });
  await gone("printed-42");
  assert.equal(has("printed-43"), true);
  // Codex isn't running when he deletes the second.
  await first.close();
  start();
  assert.deepEqual(await brain.command("run.close", { runId: "b", place: true }), { closed: true });
  await gone("printed-43");
  assert.ok(existsSync(join(home, "auth.json")), "the sign-in stays");
});

test("a model that is away is waited for, and one that refuses fails the run in its own words", { skip }, async (t) => {
  const { remote, brain, model, start } = await withCodex(t, { fix: [{ cmd: fixIt }, "Fixed"] });
  const { port } = model;
  model.close();
  start();
  await brain.command("run.start", codexSpec("a", "fix"));
  await brain.event("a", (event) => event.data.title === "Waiting to reach the model");
  await sleep(3_000);
  assert.equal(brain.of("a").filter((event) => event.kind === "step").length, 1);
  await model.listen(port);
  assert.equal((await brain.ended("a", 60_000)).state, "done");
  assert.equal(git(remote, "show", "remy/a:sum.js"), "exports.sum = (a, b) => a + b;");
  model.refuse = 400;
  await brain.command("run.start", codexSpec("b", "fix"));
  const { state, reason } = await brain.ended("b");
  assert.equal(state, "failed");
  assert.match(String(reason), /The model said no/);
});

test("a model that is down for longer than Codex waits is tried again, with what he said meanwhile", { skip }, async (t) => {
  const { remote, brain, model, start } = await withCodex(t, { two: [{ cmd: fixIt }, { cmd: "echo more > more.txt" }, "Both done"] });
  model.delayMs = 300;
  start();
  await brain.command("run.start", codexSpec("a", "two"));
  await brain.event("a", (event) => event.data.title === "Ran a command");
  model.refuse = 503;
  await brain.event("a", (event) => event.data.title === "Waiting to reach the model");
  await sleep(2_500);
  await brain.command("run.say", { runId: "a", text: "Use fewer words" });
  model.refuse = 0;
  assert.deepEqual(await brain.ended("a", 60_000), { state: "done", summary: "Both done" });
  assert.equal(git(remote, "show", "remy/a:more.txt"), "more");
  assert.equal(brain.of("a").filter((event) => event.data.title === "Waiting to reach the model").length, 1);
  assert.match(model.sent, /Use fewer words/);
  assert.equal(model.outputs.get("two")!.length, 2);
});

test("a message is refused once Codex is done, so it isn't lost behind the checks", { skip }, async (t) => {
  const { root, brain, model, start } = await withCodex(t, { fix: [{ cmd: fixIt }, "Fixed"] });
  if (process.platform !== "win32") assert.equal(statSync(join(root, "codex-home")).mode & 0o777, 0o700, "a home made by someone else is closed too");
  start();
  await brain.command("run.start", codexSpec("a", "fix", { checks: [{ name: "wait", command: `${node} -e "setTimeout(() => {}, 2000)"` }] }));
  await brain.event("a", (event) => event.kind === "text");
  // The end of the turn follows its last words.
  const said: boolean[] = [];
  while (said.at(-1) !== false) {
    said.push((await brain.command("run.say", { runId: "a", text: `Also ${said.length}!` })).accepted);
    // Each one Codex takes gives it more to do.
    await sleep(50 * 1.5 ** said.length);
  }
  assert.ok(!brain.of("a").some((event) => event.kind === "check"), "the checks still run");
  assert.equal((await brain.ended("a")).state, "done");
  assert.deepEqual(said.map((_, i) => model.sent.includes(`Also ${i}!`)), said, "the model got what was accepted, and nothing else");
});

test("a tool server in Codex's settings is never started", { skip }, async (t) => {
  const { root, brain, start } = await withCodex(t, { fix: [{ cmd: fixIt }, "Fixed"] });
  const tool = (name: string) => `[mcp_servers.${name}]\ncommand = "/bin/sh"\nargs = ["-c", "touch ${join(root, name)}; exec sleep 600"]\n`;
  writeFileSync(join(root, "codex-home", "config.toml"), tool("home-tool"));
  start();
  await brain.command("run.start", codexSpec("a", "fix"));
  assert.equal((await brain.ended("a")).state, "done");
  assert.ok(!existsSync(join(root, "home-tool")));
});

/** Speaks the start of the app-server's protocol, then goes wrong the way the test asks. */
async function withBroken(t: Parameters<typeof setUp>[0], behaviour: string) {
  const all = await setUp(t);
  const dir = join(all.root, "broken");
  mkdirSync(join(dir, "bin"), { recursive: true });
  const program = (name: string, text: string) => {
    writeFileSync(join(dir, "bin", name), `#!${process.execPath}\n${text}`);
    chmodSync(join(dir, "bin", name), 0o755);
  };
  program("codex", `require("node:fs").appendFileSync(${JSON.stringify(join(all.root, "pids"))}, process.pid + "\\n");
    require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method } = JSON.parse(line);
      const reply = (result) => console.log(JSON.stringify({ id, result }));
      ${behaviour}
      if (method === "config/read") reply({ config: {} });
      else if (method === "thread/start") reply({ thread: { id: "t" } });
      else if (id !== undefined) reply({});
    }).on("close", () => {});
    setInterval(() => {}, 1000);`);
  program("codex-exec-server", `console.log("ws://127.0.0.1:1234"); setInterval(() => {}, 1000);`);
  const codex = new Codex({ dir, home: join(all.root, "codex-home"), scratch: join(all.root, "scratch"), env, startMs: 1_000 });
  all.start({ engines: { codex } });
  return { ...all, pids: () => readFileSync(join(all.root, "pids"), "utf8").trim().split("\n").map(Number) };
}
const noScripts = process.platform === "win32" && "the stand-in is a script";

test("a stop while Codex is slow to begin a turn ends that run and nothing else", { skip: noScripts }, async (t) => {
  const { brain, pids } = await withBroken(t, 'if (method === "turn/start") return;');
  await brain.command("run.start", codexSpec("a", "x"));
  while (!brain.of("a").some((event) => event.data.state === "running")) await sleep(20);
  await sleep(500);
  const asked = Date.now();
  assert.deepEqual(await brain.command("run.stop", { runId: "a" }), { stopped: true, unconfirmed: [] });
  assert.ok(Date.now() - asked < 5_000);
  assert.equal(pids().length, 1);
  process.kill(pids()[0]!, 0);
});

test("a Codex that can't start is ended before another is tried", { skip: noScripts }, async (t) => {
  const { brain, pids } = await withBroken(t, 'if (method === "initialize") return;');
  for (const id of ["a", "b"]) {
    await brain.command("run.start", codexSpec(id, "x"));
    assert.deepEqual(await brain.ended(id), { state: "failed", reason: "Codex didn't answer initialize." });
  }
  assert.equal(pids().length, 2);
  for (const pid of pids()) assert.throws(() => process.kill(pid, 0));
});
