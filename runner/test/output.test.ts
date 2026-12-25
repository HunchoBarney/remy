import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { bare, clip, KEPT, Mask, plain, Printed } from "../src/output.ts";
import type { RunEvent } from "../src/protocol.ts";
import type { Brain } from "./brain.ts";
import { env, fix, git, node, setUp, spec } from "./harness.ts";
import { scripted } from "./scripted.ts";

const SECRET = "stand-in-secret-0123456789";
const began = (event: RunEvent) => event.data.started === true;
const step = async (brain: Brain, runId: string, seq: number) => (await brain.command("run.read", { runId, what: "step", step: seq })).text;
/** Every file below a folder. */
const files = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)) : []);

test("a known secret is taken out wherever it is split", () => {
  const text = `a ${SECRET} b ${SECRET.slice(0, 9)} c ${SECRET}`;
  const clean = `a [hidden] b ${SECRET.slice(0, 9)} c [hidden]`;
  for (let one = 0; one <= text.length; one++) for (let two = one; two <= text.length; two += 3) {
    const mask = new Mask([SECRET, "short"]);
    const out = [text.slice(0, one), text.slice(one, two), text.slice(two)].map((part) => mask.add(part)).join("");
    assert.equal(out + mask.end(), clean);
  }
  const letters = new Mask([SECRET]);
  assert.equal([...text].map((letter) => letters.add(letter)).join("") + letters.end(), clean);
  assert.equal(new Mask(["short"]).add("a short word"), "a short word");
});

test("a command is shown without the shell it was given to", () => {
  assert.equal(bare("/bin/zsh -lc 'npm test'"), "npm test");
  assert.equal(bare("bash -lc ls"), "ls");
  assert.equal(bare(String.raw`/bin/zsh -lc "echo \"\$HOME\" "'$i; '"'x'"`), String.raw`echo "$HOME" $i; 'x'`);
  assert.equal(bare(`/bin/bash -lc '${"x".repeat(200_000)}'`).length, 200_000);
  for (const same of ["npm test", "bash -c 'ls' extra", "sh -c 'open", "bash run.sh"]) assert.equal(bare(same), same);
});

test("long output keeps its start and its end, and says how much is missing", () => {
  const lines = Array.from({ length: 20_000 }, (_, i) => `line ${i}\n`);
  const all = lines.join("");
  const printed = new Printed([]);
  for (const line of lines) printed.add(line);
  const note = `\n… ${(all.length - KEPT).toLocaleString("en-US")} characters left out …\n`;
  assert.equal(printed.end().text, all.slice(0, KEPT / 2) + note + all.slice(-KEPT / 2));
  assert.equal(clip(all), printed.text);
  const exact = new Printed([]);
  exact.add("x".repeat(KEPT));
  assert.equal(exact.end().text, "x".repeat(KEPT));
});

test("terminal codes go, and a line written over shows what it ended as", () => {
  assert.equal(plain("\x1b[1;32mok\x1b[0m\x1b]0;title\x07\n 10%\r 50%\rdone\r\nnext\x08\n\tin"), "ok\ndone\nnext\n\tin");
  assert.equal(plain("half\r"), "half");
  const began = Date.now();
  for (const text of ["x", "\r", "\x1b", "\x1b]", " \r"]) plain(text.repeat(KEPT));
  assert.ok(Date.now() - began < 1_000, "a long line is no slower");
});

test("what a command prints is read while it runs and after, with known secrets gone before it is written", async (t) => {
  const { root, remote, brain, start } = await setUp(t);
  start({ secrets: new Set([SECRET]) });
  writeFileSync(join(root, "slow.cjs"), `
    process.stdout.write("first ${SECRET.slice(0, 8)}");
    setTimeout(() => process.stdout.write("${SECRET.slice(8)} then\\n"), 300);
    const wait = setInterval(() => { if (require("fs").existsSync("go")) { clearInterval(wait); console.error("engine-secret-1 last"); } }, 50);`);
  await brain.command("run.start", spec("a", [{ hide: "engine-secret-1" }, fix, { sh: `${node} ${JSON.stringify(join(root, "slow.cjs"))} engine-secret-1` }, { sh: `${node} -p 1+1` }]));
  const { seq, data } = await brain.event("a", began);
  assert.match(String(data.command), /slow\.cjs"? \[hidden\]$/);
  let text = "";
  for (const until = Date.now() + 20_000; !text.includes("then") && Date.now() < until; await sleep(50)) text = await step(brain, "a", seq);
  assert.equal(text, "first [hidden] then\n");
  const dir = join(root, "runner", "runs", "a", "printed");
  assert.equal(existsSync(dir), false, "nothing is written while it runs");
  writeFileSync(join(files(join(root, "runner", "work", "trees")).find((file) => file.endsWith("sum.js"))!, "..", "go"), "");
  await brain.ended("a");

  const end = brain.of("a").find((event) => event.data.of === seq)!;
  assert.equal(end.data.code, 0);
  assert.ok(Number(end.data.ms) >= 300);
  assert.equal(await step(brain, "a", seq), "first [hidden] then\n[hidden] last\n");
  assert.equal(readdirSync(dir).length, 2);
  if (process.platform !== "win32") {
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    for (const file of files(dir)) assert.equal(statSync(file).mode & 0o777, 0o600);
  }
  for (const file of files(dir)) assert.ok(![SECRET, "engine-secret-1"].some((secret) => readFileSync(file, "utf8").includes(secret)), file);
  assert.ok(!JSON.stringify(brain.of("a")).includes(" last"), "what it printed isn't in an event");
  assert.deepEqual(git(remote, "ls-tree", "-r", "--name-only", "remy/a").split("\n"), [".gitignore", "go", "sum.js", "sum.test.js"]);

  const all = await brain.command("run.read", { runId: "a", what: "printed" });
  assert.equal(all.truncated, false);
  assert.deepEqual(all.text.trim().split("\n").map((line) => JSON.parse(line).text), ["2\n", "first [hidden] then\n[hidden] last\n"]);
  await assert.rejects(brain.command("run.read", { runId: "a", what: "step", step: 1 }), { code: "unknown" });
});

test("a failed setup and a failed check show what they printed", async (t) => {
  const { brain, start } = await setUp(t);
  start();
  const says = (text: string, code: number) => `${node} -e "console.log('${text}');process.exitCode=${code}"`;
  await brain.command("run.start", spec("a", [fix], { checks: [{ name: "lint", command: says("bad line", 2) }] }));
  await brain.ended("a");
  const check = await brain.event("a", (event) => event.kind === "check");
  assert.equal(check.data.code, 2);
  assert.equal(await step(brain, "a", Number(check.data.of)), "bad line\n");
  await brain.command("run.start", spec("b", [fix], { setup: says("no network", 3) }));
  assert.equal((await brain.ended("b")).state, "failed");
  const { seq } = await brain.event("b", began);
  assert.equal(await step(brain, "b", seq), "no network\n");
  assert.equal(brain.of("b").find((event) => event.data.of === seq)!.data.code, 3);
});

test("a thread keeps its newest output, and says what is gone", async (t) => {
  const { root, brain, start } = await setUp(t);
  start();
  const place = { workspace: "place", branch: "remy/place" };
  // Letters of three bytes, so about 43 commands fill the 8 MB.
  for (const id of ["a", "b"]) {
    await brain.command("run.start", spec(id, [{ print: ["語".repeat(KEPT)], times: 30 }], place));
    await brain.ended(id);
  }
  const dirs = ["a", "b"].map((id) => join(root, "runner", "runs", id, "printed"));
  const kept = dirs.map((dir) => files(dir).length);
  const bytes = dirs.flatMap(files).reduce((sum, file) => sum + statSync(file).size, 0);
  assert.ok(bytes <= 8 * 2 ** 20 && bytes > 7.5 * 2 ** 20, String(bytes));
  assert.equal(kept[1], 30);
  assert.ok(kept[0]! > 0 && kept[0]! < 30);
  const begins = brain.of("a").filter(began);
  await assert.rejects(step(brain, "a", begins[0]!.seq), { message: "What this printed isn't here any more. This computer keeps the newest 8 MB of each task." });
  assert.equal((await step(brain, "a", begins.at(-1)!.seq)).length, KEPT);

  // In parts, newest first, each command once.
  const seen: { step: string; text?: string; error?: string; gone?: true }[] = [];
  for (let offset: number | undefined = 0; offset !== undefined;) {
    const part: { text: string; truncated: boolean; next?: number } = await brain.command("run.read", { runId: "a", what: "printed", offset });
    assert.ok(part.text.length <= 200_000);
    assert.equal(part.truncated, part.next !== undefined);
    seen.push(...part.text.trim().split("\n").map((line) => JSON.parse(line)));
    offset = part.next;
  }
  assert.deepEqual(seen.map((line) => line.step), begins.map(({ seq }) => `e${seq}`).reverse());
  assert.equal(seen.filter((line) => line.text).length, kept[0]);
  assert.match(seen.at(-1)!.error!, /newest 8 MB/);
  assert.equal(seen.at(-1)!.gone, true);
});

test("deleting a thread deletes what it printed, though its work or a run stays", async (t) => {
  const { root, remote, brain, start } = await setUp(t);
  let path = remote;
  start({ remote: () => pathToFileURL(path).href });
  const runs = join(root, "runner", "runs");
  await brain.command("run.start", spec("a", [fix, { print: ["printed early"] }, { hear: "go.txt" }, { print: ["printed late"] }]));
  await brain.event("a", (event) => event.data.of !== undefined);
  assert.equal(files(join(runs, "a", "printed")).length, 1);
  path = `${remote}.gone`;
  const close = () => brain.command("run.close", { runId: "a", place: true });
  assert.equal((await close()).closed, false);
  assert.deepEqual(files(join(runs, "a", "printed")), []);
  await brain.command("run.say", { runId: "a", text: "go" });
  await brain.ended("a");
  assert.deepEqual(files(join(runs, "a", "printed")), []);
  assert.equal((await close()).closed, false);
  assert.match((await brain.command("run.read", { runId: "a", what: "diff" })).text, /a \+ b/, "its work is still there");
});

test("a secret that a color splits is gone from the disk too", async (t) => {
  const { root, brain, start } = await setUp(t);
  start({ secrets: new Set([SECRET]) });
  await brain.command("run.start", spec("a", [{ print: [`key ${SECRET.slice(0, 9)}\x1b[31m${SECRET.slice(9)}\x1b[0m end`] }]));
  await brain.ended("a");
  assert.deepEqual(files(join(root, "runner", "runs", "a", "printed")).map((file) => readFileSync(file, "utf8")), ["key [hidden] end"]);
});

test("deleting a thread has the engine delete its conversation, once no run is in it, and again after one that failed", async (t) => {
  const { root, brain, start } = await setUp(t);
  const asked: string[] = [];
  let works = false;
  const engine = { ...scripted, forget: async (session: string) => { asked.push(session); if (!works) throw new Error("The engine is away."); },
    run: (run: Parameters<typeof scripted.run>[0]) => { run.saveSession("talk"); return scripted.run(run); } };
  const first = start({ engines: { scripted: engine } });
  const place = { workspace: "place", branch: "remy/place" };
  await brain.command("run.start", spec("a", [fix], place));
  await brain.ended("a");
  await brain.command("run.start", spec("b", [{ hear: "go.txt" }], place));
  await brain.event("b", (event) => event.data.state === "running");
  assert.equal((await brain.command("run.close", { runId: "a", place: true })).closed, false);
  assert.deepEqual(asked, [], "a run is still in it");
  await brain.command("run.say", { runId: "b", text: "go" });
  await brain.ended("b");
  const unwanted = () => JSON.parse(readFileSync(join(root, "runner", "unwanted.json"), "utf8"));
  for (const until = Date.now() + 5_000; !asked.length && Date.now() < until;) await sleep(20);
  assert.deepEqual(asked, ["talk"]);
  assert.equal(unwanted().length, 1);
  await first.close();
  works = true;
  start({ engines: { scripted: engine } });
  for (const until = Date.now() + 5_000; unwanted().length && Date.now() < until;) await sleep(20);
  assert.deepEqual([asked, unwanted()], [["talk", "talk"], []]);
});

test("an engine that is slow to delete a conversation holds nothing up, and a deletion that couldn't be noted is made after a restart", async (t) => {
  const { root, brain, start } = await setUp(t);
  const asked: string[] = [];
  const answers = Promise.withResolvers<void>();
  const names = ["talk a", "talk b"];
  const engine = { ...scripted, forget: (session: string) => { asked.push(session); return answers.promise; },
    run: (run: Parameters<typeof scripted.run>[0]) => { run.saveSession(names.shift()!); return scripted.run(run); } };
  const first = start({ engines: { scripted: engine } });
  for (const id of ["a", "b"]) {
    await brain.command("run.start", spec(id, [{ print: ["printed"] }]));
    await brain.ended(id);
  }
  assert.equal((await brain.command("run.close", { runId: "a", place: true })).closed, true);
  assert.deepEqual(asked, ["talk a"]);
  answers.resolve();
  const list = join(root, "runner", "unwanted.json");
  for (const until = Date.now() + 5_000; readFileSync(list, "utf8") !== "[]" && Date.now() < until;) await sleep(20);
  rmSync(list);
  mkdirSync(list);
  await assert.rejects(brain.command("run.close", { runId: "b", place: true }));
  assert.deepEqual(asked, ["talk a"]);
  await first.close();
  rmSync(list, { recursive: true });
  start({ engines: { scripted: engine } });
  for (const until = Date.now() + 5_000; asked.length < 2 && Date.now() < until;) await sleep(20);
  assert.deepEqual(asked, ["talk a", "talk b"]);
});

test("a command that was cut short is closed, and one from before a restart says why it is empty", async (t) => {
  const { root, remote, brain } = await setUp(t);
  const options = { root: join(root, "runner"), url: brain.url, remote, env, parallel: 1 };
  const launch = () => {
    const child = spawn(process.execPath, [fileURLToPath(new URL("scripted-runner.ts", import.meta.url)), JSON.stringify(options)], { stdio: ["ignore", "ignore", "inherit"] });
    t.after(() => child.kill("SIGKILL"));
    return child;
  };
  const first = launch();
  await brain.command("run.start", spec("a", [{ print: ["so far"], unfinished: true }, { crash: "session.txt" }]));
  await brain.event("a", (event) => event.data.title === "Saved a session");
  const { seq } = await brain.event("a", began);
  assert.equal(await step(brain, "a", seq), "so far");
  first.kill("SIGKILL");
  await once(first, "exit");
  launch();
  await brain.ended("a");
  const end = brain.of("a").find((event) => event.data.of === seq)!;
  assert.deepEqual([end.data.ok, end.data.cut], [false, true]);
  await assert.rejects(step(brain, "a", seq), { message: "The computer restarted while this ran, so what it printed is gone." });
  // The one after the restart still went on when the run ended.
  const again = brain.of("a").filter(began)[1]!;
  assert.equal(brain.of("a").find((event) => event.data.of === again.seq)!.data.ok, false);
  assert.equal(await step(brain, "a", again.seq), "so far");
});
