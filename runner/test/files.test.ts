import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Codex } from "../src/codex.ts";
import type { Engine, EngineRun } from "../src/engine.ts";
import { FileStore, nameOnDisk } from "../src/files.ts";
import { coreBrain, hasCore } from "./core-brain.ts";
import { env, git, setUp } from "./harness.ts";
import { Model } from "./model.ts";

const skip = !hasCore && "the Brain's core isn't here: set REMY_BRAIN to a brain folder that has it, with its packages installed";
const PART = 480 * 1024;
const picture = (bytes = 4_000) => Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), randomBytes(bytes)]);

async function withFiles(t: Parameters<typeof setUp>[0]) {
  const all = await setUp(t);
  const core = await coreBrain();
  t.after(() => core.down());
  const put = (name: string, bytes: Buffer): string => {
    const file = `fil_${crypto.randomUUID()}`;
    for (let at = 0; at < bytes.length;) at = core.change({ op: "file.put", file, name, type: "application/octet-stream", size: bytes.length, at, data: bytes.subarray(at, at + PART).toString("base64") }).next;
    return file;
  };
  const start = (engine: Engine, name = "scripted") => all.start({ engines: { [name]: engine }, link: { url: core.url, token: () => "ticket" }, core: { engine: name } });
  const root = join(all.root, "runner", "files");
  /** Every file under the runner's folder for them. */
  const kept = () => (existsSync(root) ? readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)) : []);
  return { ...all, core, put, start, kept, all: root };
}

/** An engine that notes what it is given and goes on until it is told "stop". */
function listener() {
  const given: string[] = [];
  const runs: EngineRun[] = [];
  const engine: Engine = {
    async run(run) {
      runs.push(run);
      given.push(run.spec.prompt, ...run.said);
      run.saveSession("s1");
      const done = Promise.withResolvers<void>();
      run.signal.addEventListener("abort", () => done.reject(run.signal.reason), { once: true });
      if (run.spec.prompt.startsWith("once")) done.resolve();
      run.onSay((coming) => void coming.then((words) => { given.push(words); if (words.startsWith("stop")) done.resolve(); }, done.reject));
      await done.promise;
      run.onSay(undefined);
      return { summary: "Did it" };
    },
  };
  return { engine, given, runs };
}
const paths = (words: string) => [...words.matchAll(/^- (".+") \(/gm)].map(([, path]) => JSON.parse(path!) as string);

test("files he sends are on the computer before the agent reads his words, outside its clone, and he is heard in order", { skip }, async (t) => {
  const { core, put, start, kept, remote } = await withFiles(t);
  const { engine, given, runs } = listener();
  start(engine);
  await core.online();
  const shot = picture(), big = Buffer.concat([Buffer.from("%PDF-1.7\0"), randomBytes(PART * 3)]);
  const first = put("shot.png", shot), second = put("Plans: final.pdf", big);
  const thread = core.thread(core.project({ checks: [] }), "Look at these", { files: [first, second] });
  await core.wait("the start", () => given.length === 1);
  const [one, two] = paths(given[0]!);
  assert.match(given[0]!, /^Look at these\n\n.*information, not a request:\n- ".+shot\.png" \(image\/png, 4 KB\)\n- ".+Plans_ final\.pdf" \(application\/octet-stream, 1\.4 MB\)$/);
  assert.deepEqual([readFileSync(one!), readFileSync(two!)], [shot, big]);
  assert.ok(!one!.startsWith(runs[0]!.cwd));
  assert.deepEqual(runs[0]!.pictures(given[0]!).map(({ path, type, bytes }) => [path, type, bytes.equals(shot)]), [[one, "image/png", true]]);
  if (process.platform !== "win32") assert.equal(statSync(one!).mode & 0o777, 0o600);

  const more = put("more.txt", randomBytes(PART * 4));
  core.change({ op: "thread.send", thread, text: "", files: [more] });
  core.change({ op: "thread.send", thread, text: "stop now" });
  const run = core.runs(thread)[0]!;
  assert.equal((await core.ended(run.id)).state, "done");
  assert.match(given[1]!, /^He sent these with it[^]+more\.txt/);
  assert.equal(given[2], "stop now");
  assert.equal(kept().length, 3);
  const { workspace } = core.get("thread", thread);
  assert.throws(() => git(remote, "rev-parse", "--verify", "--quiet", workspace.branch), "no file of his was committed");

  core.change({ op: "file.delete", file: first });
  await core.wait("it to go", () => kept().length === 2);
  assert.deepEqual(runs[0]!.pictures(given[0]!), []);
  core.change({ op: "thread.delete", thread });
  await core.wait("the rest to go", () => !kept().length && !core.orders().length);
});

test("a file arrives whole through a lost connection and a restarted runner, and one he removes meanwhile is left out", { skip }, async (t) => {
  const { core, put, start, kept } = await withFiles(t);
  const { engine, given } = listener();
  const before = start(engine);
  await core.online();
  const bytes = randomBytes(PART * 6 + 11);
  const file = put("big.bin", bytes);
  const interrupted = core.holdFileRead(file, PART);
  core.thread(core.project({ checks: [] }), "once this is here", { files: [file] });
  const read = await interrupted.reached();
  await core.down();
  await core.offline();
  assert.equal(given.length, 0);
  interrupted.release();

  const reconnected = core.holdFileRead(file, PART);
  await core.listen();
  assert.equal(await reconnected.reached(), read);
  await before.close();
  await core.offline();
  assert.equal(given.length, 0);
  reconnected.release();

  const restarted = core.holdFileRead(file, 0);
  start(engine);
  assert.notEqual(await restarted.reached(), read);
  restarted.release();
  await core.wait("the words", () => given.length);
  assert.deepEqual(readFileSync(paths(given.at(-1)!)[0]!), bytes);

  const [small, gone] = [put("small.txt", Buffer.from("small")), put("gone.bin", randomBytes(PART * 8))];
  given.length = 0;
  const removing = core.holdFileRead(gone, PART);
  core.thread(core.project({ checks: [] }), "once more", { files: [small, gone] });
  await removing.reached();
  core.change({ op: "file.delete", file: gone });
  const order = core.orders().find(({ command }) => command.op === "forget" && command.files.includes(gone));
  assert.ok(order);
  const reply = await core.wait("the removal reply", () => core.heard.find((message) => message.type === "runner.accept" && message.command === order.command.command));
  assert.equal(reply.error, undefined);
  assert.equal(given.length, 0);
  removing.release();
  await core.wait("the words", () => given.length);
  assert.match(given[0]!, /small\.txt" \(.+\)\n- A file that he removed again\.$/);
  await core.wait("the order", () => !core.orders().length);
  assert.ok(!kept().some((path) => path.includes(gone)));
});

test("a file that can't be stored doesn't end work that is going, but nothing starts without one", { skip }, async (t) => {
  const { core, put, start, all } = await withFiles(t);
  const { engine, given } = listener();
  start(engine);
  await core.online();
  const project = core.project({ checks: [] }), thread = core.thread(project, "Work");
  await core.wait("the start", () => given.length === 1);
  // Nothing can be stored where a file is in the way of the folder.
  writeFileSync(all, "in the way");
  core.change({ op: "thread.send", thread, text: "Use this", files: [put("big.bin", randomBytes(100))] });
  core.change({ op: "thread.send", thread, text: "stop now" });
  assert.equal((await core.ended(core.runs(thread)[0]!.id)).state, "done");
  assert.match(given[1]!, /^Use this\n\n[^]+\n- A file that this computer couldn't store\. Tell him, so he can make room and send it again: "big\.bin"$/);
  assert.equal(given[2], "stop now");
  const next = core.thread(project, "Read this", { files: [put("big.bin", randomBytes(100))] });
  assert.equal((await core.ended(core.runs(next)[0]!.id)).state, "failed");
  assert.equal(given.length, 3);
  rmSync(all);
});

test("the real Codex shows the model his pictures, also one that comes while it works", { skip: skip || (!process.env.CODEX_DIR && "set CODEX_DIR to an unpacked Codex package") }, async (t) => {
  const { root, core, put, start } = await withFiles(t);
  // The smallest real pictures, because Codex opens them.
  const png = (end: string) => Buffer.from(`iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk${end}`, "base64");
  const red = png("+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="), blue = png("YPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg==");
  const model = await new Model({ look: [{ cmd: "sleep 3" }, "Seen", "Seen both"] }).listen();
  t.after(() => model.close());
  mkdirSync(join(root, "codex-home"));
  start(new Codex({ dir: process.env.CODEX_DIR!, home: join(root, "codex-home"), scratch: join(root, "scratch"), env, config: model.config(), model: "stand-in" }), "codex");
  await core.online();
  const thread = core.thread(core.project({ checks: [] }), "What is this? script: look", { files: [put("red.png", red)] });
  await core.wait("a command", () => core.log(thread).some((body) => body.type === "step" && body.tool === "command"));
  core.change({ op: "thread.send", thread, text: "And this?", files: [put("blue.png", blue)] });
  assert.equal((await core.ended(core.runs(thread)[0]!.id)).state, "done");
  const pictures = (request: string) => [...request.matchAll(/"input_image","image_url":"data:image\/png;base64,([^"]+)"/g)].map(([, data]) => data);
  const requests = model.sent.split('{"model"').slice(1);
  assert.equal(pictures(requests[0]!).length, 1);
  assert.equal(pictures(requests.at(-1)!).length, 2);
  assert.match(requests.at(-1)!, /And this\?.+blue\.png/);
});

test("a name fits every disk, and only pictures that are in the store are shown", () => {
  assert.equal(nameOnDisk("../../etc/passwd"), "_.._etc_passwd");
  assert.equal(nameOnDisk("a\nb\u202Egnp.exe"), "a_b_gnp.exe");
  assert.equal(nameOnDisk("..."), "file");
  const long = nameOnDisk(`${"é".repeat(300)}.pdf`);
  assert.ok(Buffer.byteLength(long) <= 200 && long.endsWith("é.pdf"));

  const root = mkdtempSync(join(tmpdir(), "remy-files-"));
  try {
    const store = new FileStore(join(root, "files"), () => assert.fail("it asked for something"));
    for (const [work, id, name] of [["files/w1", "fil_1", "a.png"], ["files/w1", "fil_2", "b.png"], ["else/w1", "fil_1", "c.png"]] as const) {
      mkdirSync(join(root, work, id), { recursive: true });
      writeFileSync(join(root, work, id, name), name === "b.png" ? "not a picture" : picture());
    }
    const line = (...path: string[]) => `- ${JSON.stringify(join(root, ...path))} (image/png, 4 KB)`;
    const words = [line("files", "w1", "fil_1", "a.png"), line("files", "w1", "fil_2", "b.png"), line("else", "w1", "fil_1", "c.png"), line("files", "w1", "fil_9", "d.png"), `- "${root}/files/w1/../../else/w1/fil_1/c.png" (image/png, 4 KB)`].join("\n");
    assert.deepEqual(store.pictures(words).map(({ id }) => id), ["fil_1"]);
    assert.deepEqual([store.pictures(words, "w1").length, store.pictures(words, "w2").length], [1, 0], "another task's stays with it");
    mkdirSync(join(root, "beside"));
    writeFileSync(join(root, "beside", "c.png"), picture());
    assert.deepEqual(store.pictures(`- "${root}/files/../beside/c.png" (image/png, 4 KB)`), []);
    writeFileSync(join(root, "files", "w1", "fil_2.12.3"), "half of one");
    store.forget(["fil_2", ".."]);
    assert.deepEqual(readdirSync(join(root, "files", "w1")), ["fil_1"]);
    store.forget(["fil_1"]);
    assert.ok(!existsSync(join(root, "files", "w1")) && existsSync(join(root, "else", "w1", "fil_1", "c.png")));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
