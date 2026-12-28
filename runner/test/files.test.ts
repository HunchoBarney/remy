import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Codex } from "../src/codex.ts";
import type { Engine, EngineRun } from "../src/engine.ts";
import { FileStore, nameOnDisk } from "../src/files.ts";
import { PcFiles } from "../src/pc-files.ts";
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

async function sentPair(t: Parameters<typeof setUp>[0]) {
  const { core, put, start } = await withFiles(t);
  const { engine, given } = listener();
  let runner = start(engine);
  await core.online();
  const project = core.project({ checks: [] });
  const file = put("first.txt", Buffer.from("first"));
  const other = put("other.txt", Buffer.from("other"));
  const thread = core.thread(project, "once with both", { files: [file, other] });
  assert.equal((await core.ended(core.runs(thread)[0]!.id)).state, "done");
  const [target, beside] = paths(given[0]!);
  assert.equal(readFileSync(target!, "utf8"), "first");
  writeFileSync(beside!, "edited");
  const remove = () => {
    core.change({ op: "file.delete", file });
    assert.deepEqual(core.all("file").map((row) => row.id), [other]);
    const order = core.orders().find(({ command }) => command.op === "forget")!.command;
    assert.deepEqual(order.files, [file]);
    return order.command as string;
  };
  const disconnect = async () => {
    await runner.close();
    await core.down();
  };
  const again = async () => {
    core.deaf = false;
    await core.listen();
    runner = start(engine);
    await core.online();
    const next = core.thread(project, "once more");
    assert.equal((await core.ended(core.runs(next)[0]!.id)).state, "done");
    assert.equal(readFileSync(beside!, "utf8"), "edited");
  };
  return { core, file, target: target!, remove, disconnect, again };
}

for (const lost of [false, true]) {
  test(`a PC finishes a removal after a temporary error (${lost ? "lost" : "received"} reply)`, { skip }, async (t) => {
    const { core, file, target, remove, disconnect, again } = await sentPair(t);
    const forget = FileStore.prototype.forget;
    let attempts = 0;
    t.mock.method(FileStore.prototype, "forget", function (this: FileStore, ids: readonly string[]) {
      assert.deepEqual(ids, [file]);
      if (++attempts === 1) throw new Error("Temporarily busy");
      forget.call(this, ids);
    });
    core.deaf = lost;
    const key = remove();
    const replies = () => core.heard.filter((m) => m.type === "runner.accept" && m.command === key);
    await core.wait("first attempt", () => attempts > 0);
    if (!lost) {
      await core.wait("the reply", () => replies().length);
      assert.equal(replies()[0]!.error, "Temporarily busy");
    }
    assert.equal(readFileSync(target, "utf8"), "first");
    assert.equal(attempts, 1);
    const pending = core.orders().some(({ command }) => command.command === key);
    await disconnect();
    await again();
    assert.deepEqual({
      pending, attempts, replies: replies().map((m) => m.error ?? "done"),
      remains: existsSync(target), outstanding: core.orders().length,
    }, {
      pending: true, attempts: 2, replies: lost ? ["done"] : ["Temporarily busy", "done"],
      remains: false, outstanding: 0,
    });
  });
}

test("a PC acknowledges an absent copy again after the answer is lost", { skip }, async (t) => {
  const { core, target, remove, disconnect, again } = await sentPair(t);
  rmSync(target);
  core.deaf = true;
  const key = remove();
  await core.wait("empty directory removed", () => !existsSync(join(target, "..")));
  assert.ok(core.orders().some(({ command }) => command.command === key));
  await disconnect();
  await again();
  assert.deepEqual(core.heard.filter((m) => m.command === key).map((m) => m.error), [undefined]);
  assert.equal(core.orders().length, 0);
});

for (const edited of [false, true]) {
  test(`a removal ordered offline ${edited ? "preserves an edited" : "removes an unchanged"} copy on reconnect`, { skip }, async (t) => {
    const { target, remove, disconnect, again } = await sentPair(t);
    await disconnect();
    remove();
    if (edited) writeFileSync(target, "edits");
    await again();
    if (edited) assert.equal(existsSync(target) && readFileSync(target, "utf8"), "edits");
    else assert.equal(existsSync(target), false);
  });
}

test("old replies cannot turn an edited PC copy into a confirmation", { skip }, async (t) => {
  const { core, file, target, remove, disconnect, again } = await sentPair(t);
  assert.equal(core.heard.find((m) => m.type === "runner.hello")?.checkedRemoval, true);
  await disconnect();
  const key = remove();
  const order = core.orders().find(({ command }) => command.command === key)!;
  const root = join(target, "../../../..");
  const original = core.all("run")[0]!.id;
  const answers = join(root, "answers.json");
  writeFileSync(answers, JSON.stringify([[key, { error: { code: "failed", message: "old answer" } }]]));
  writeFileSync(target, "edits");
  await again();
  const replies = () => core.heard.filter((m) => m.type === "runner.accept" && m.command === key);
  assert.equal(replies().length, 1);
  assert.match(replies()[0]!.error, /confirm/);
  assert.deepEqual(core.orders(), [order]);
  assert.equal(readFileSync(target, "utf8"), "edits");
  const record = join(root, "local-copies", original);
  assert.equal(JSON.parse(readFileSync(record, "utf8"))[file], undefined);
  await core.restart();
  await core.wait("the next handshake", () => replies().length === 2);
  assert.deepEqual(core.orders(), [order]);
  assert.equal(readFileSync(target, "utf8"), "edits");
  rmSync(target);
  await core.restart();
  await core.wait("confirmed absence", () => !core.orders().length);
  assert.equal(replies().at(-1)?.error, undefined);
});

test("deleting a thread still leaves its edited PC copy unconfirmed", { skip }, async (t) => {
  const { core, file, target, disconnect, again } = await sentPair(t);
  await disconnect();
  writeFileSync(target, "edits");
  core.change({ op: "thread.delete", thread: core.all("run")[0]!.thread });
  const order = core.orders().find(({ command }) => command.op === "forget" && command.files.includes(file));
  assert.ok(order);
  await again();
  assert.ok(core.orders().some(({ n }) => n === order.n));
  assert.ok(core.heard.some((m) => m.type === "runner.accept" && m.command === order.command.command && m.error));
  assert.equal(readFileSync(target, "utf8"), "edits");
});

test("a temporary failure through thread close retains just the proof for restart", { skip }, async (t) => {
  const { core, file, target, disconnect, again } = await sentPair(t);
  const { id, thread } = core.all("run")[0]!;
  const dir = join(target, ".."), journal = join(target, "../../../../runs", id);
  const record = join(journal, "run.json");
  const copies = join(target, "../../../../local-copies", id);
  const proof = JSON.parse(readFileSync(copies, "utf8"))[file];
  assert.ok(proof);
  await disconnect();
  renameSync(dir, dir + ".away");
  writeFileSync(dir, "temporarily unavailable");
  core.change({ op: "thread.delete", thread });
  const order = core.orders().find(({ command }) => command.op === "forget" && command.files.includes(file))!;
  const close = core.orders().find(({ command }) => command.op === "close")!;
  await again();
  await core.wait("workspace closed", () => !core.orders().some(({ n }) => n === close.n));
  assert.ok(core.orders().some(({ n }) => n === order.n));
  await disconnect();
  assert.ok(!existsSync(record));
  assert.equal(existsSync(journal), false);
  assert.deepEqual(JSON.parse(readFileSync(copies, "utf8")), { [file]: proof });
  rmSync(dir);
  renameSync(dir + ".away", dir);
  await again();
  await core.wait("same order confirmed", () => !core.orders().some(({ n }) => n === order.n));
  assert.ok(!existsSync(target) && !existsSync(copies));
  assert.equal(existsSync(dir), false);
  assert.equal(readdirSync(join(dir, "..")).length, 1);
  assert.ok(!existsSync(record));
});

for (const lost of [false, true]) {
  test(`a repeated PC hello waits for a new connection to retry (${lost ? "lost" : "received"} failure)`, { skip }, async (t) => {
    const { core, file, target, remove } = await sentPair(t);
    const forget = FileStore.prototype.forget;
    const attempts: number[] = [];
    t.mock.method(FileStore.prototype, "forget", function (this: FileStore, ids: readonly string[]) {
      assert.deepEqual(ids, [file]);
      attempts.push(core.connections);
      if (attempts.length <= 2) throw new Error("Temporarily busy");
      forget.call(this, ids);
    });
    core.loseFailure = lost;
    const key = remove();
    const replies = () => core.heard.filter((m) => m.type === "runner.accept" && m.command === key);
    const hellos = () => core.heard.filter((m) => m.type === "runner.hello").length;
    await core.wait("the first failure", () => lost ? !core.loseFailure : replies().length === 1);
    const pending = core.orders();
    assert.equal(pending.length, 1);
    for (const connection of [1, 2]) {
      for (let repeat = 0; repeat < 2; repeat++) {
        const before = hellos();
        core.reopenHome();
        await core.wait("another hello on the same socket", () => hellos() > before);
      }
      const thread = core.thread(core.all("project")[0]!.id, "once without files");
      assert.equal((await core.ended(core.runs(thread)[0]!.id)).state, "done");
      assert.equal(core.connections, connection);
      assert.deepEqual(attempts, connection === 1 ? [1] : [1, 2]);
      assert.equal(replies().length, connection - Number(lost));
      assert.equal(readFileSync(target, "utf8"), "first");
      assert.deepEqual(core.orders(), pending);
      await core.restart();
      await core.wait("the next socket's reply", () => replies().length > connection - Number(lost));
    }
    assert.deepEqual(attempts, [1, 2, 3]);
    assert.equal(replies().at(-1)?.error, undefined);
    assert.equal(existsSync(target), false);
    assert.deepEqual(core.orders(), []);
  });
}

test("confirmed absence after a failed first publication leaves no staged fingerprint", { skip }, async (t) => {
  const { core, put, start, root } = await withFiles(t);
  const { engine } = listener();
  start(engine);
  await core.online();
  const file = put("first.txt", Buffer.from("first"));
  const dir = join(root, "runner", "local-copies");
  const rename = fs.renameSync;
  let staged: string | undefined;
  const stop = t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (!staged && from === to + ".next" && to.startsWith(dir)) {
      staged = readFileSync(from, "utf8");
      throw new Error("stopped");
    }
    rename(from, to);
  });
  syncBuiltinESMExports();
  let work: string;
  try {
    const thread = core.thread(core.project({ checks: [] }), "once", { files: [file] });
    work = core.runs(thread)[0]!.id;
    assert.equal((await core.ended(work)).state, "failed");
  } finally {
    stop.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(Object.keys(JSON.parse(staged!)), [file]);
  assert.equal(existsSync(join(root, "runner", "files", work, file, "first.txt")), false);
  core.change({ op: "file.delete", file });
  const order = core.orders().find(({ command }) => command.op === "forget")!;
  await core.wait("confirmed absence", () => !core.orders().some(({ n }) => n === order.n));
  assert.ok(core.heard.some((m) => m.type === "runner.accept" && m.command === order.command.command && !m.error));
  assert.deepEqual(readdirSync(dir), []);
});

test("reopening unfinished work retires only the edited attachment's fingerprint", { skip }, async (t) => {
  const { core, put, start, root } = await withFiles(t);
  const { engine, given } = listener();
  const runner = start(engine);
  await core.online();
  const first = put("first.txt", Buffer.from("first")), other = put("other.txt", Buffer.from("other"));
  const thread = core.thread(core.project({ checks: [] }), "Look at both", { files: [first, other] });
  await core.wait("both copies", () => given.length === 1);
  const [path, beside] = paths(given[0]!);
  const work = core.runs(thread)[0]!.id;
  const record = join(root, "runner", "local-copies", work);
  const before = JSON.parse(readFileSync(record, "utf8"));
  assert.ok(before[first] && before[other]);
  writeFileSync(path!, "edits");
  await runner.close();
  start(engine);
  await core.wait("unfinished work replayed", () => given.length === 2);
  assert.deepEqual(paths(given[1]!), [beside]);
  assert.equal(readFileSync(path!, "utf8"), "edits");
  assert.equal(readFileSync(beside!, "utf8"), "other");
  assert.deepEqual(JSON.parse(readFileSync(record, "utf8")), { [other]: before[other] });
  core.change({ op: "thread.send", thread, text: "stop now" });
  assert.equal((await core.ended(work)).state, "done");
});

test("removal and replay of an unfinished task leave no empty attachment directories", { skip }, async (t) => {
  const { core, put, start, all, root } = await withFiles(t);
  const { engine, given } = listener();
  const before = start(engine);
  await core.online();
  const file = put("first.txt", Buffer.from("first"));
  const thread = core.thread(core.project({ checks: [] }), "Look", { files: [file] });
  await core.wait("an attachment", () => given.length === 1);
  const work = core.runs(thread)[0]!.id;
  const directories = () => readdirSync(all, { recursive: true });
  assert.equal(readFileSync(paths(given[0]!)[0]!, "utf8"), "first");
  core.change({ op: "file.delete", file });
  const order = core.orders().find(({ command }) => command.op === "forget")!;
  await core.wait("confirmed removal", () => !core.orders().some(({ n }) => n === order.n));
  assert.ok(core.heard.some((m) => m.command === order.command.command && !m.error));
  const removed = directories();
  await before.close();
  const after = start(engine);
  await core.wait("work resumed without the attachment", () => given.length === 2);
  assert.match(given[1]!, /removed again/);
  const replayed = directories();
  core.change({ op: "thread.send", thread, text: "stop now" });
  assert.equal((await core.ended(work)).state, "done");
  core.change({ op: "thread.delete", thread });
  assert.deepEqual(core.orders().map(({ command }) => command.op), ["close"]);
  await core.wait("closed", () => !core.orders().length);
  assert.equal(existsSync(join(root, "runner", "runs", work)), false);
  const closed = directories();
  await after.close();
  new PcFiles(all, () => assert.fail(), new Map()).clear();
  assert.deepEqual({ removed, replayed, closed, retired: directories() }, {
    removed: [], replayed: [], closed: [], retired: [],
  });
});

test("shared PC close retries an empty attachment path before losing its first journal", { skip }, async (t) => {
  const { core, put, start, all, root } = await withFiles(t);
  const { engine, given } = listener();
  const before = start(engine);
  await core.online();
  const file = put("first.txt", Buffer.from("first"));
  const thread = core.thread(core.project({ checks: [] }), "Look", { files: [file] });
  await core.wait("an attachment", () => given.length === 1);
  const work = core.runs(thread)[0]!.id;
  core.change({ op: "file.delete", file });
  await core.wait("confirmed removal", () => !core.orders().length);
  await before.close();
  const dir = join(all, work, file);
  const rmdir = fs.rmdirSync;
  let busy = true;
  const stop = t.mock.method(fs, "rmdirSync", (path: string) => {
    if (busy && path === dir) {
      busy = false;
      throw new Error("busy");
    }
    rmdir(path);
  });
  syncBuiltinESMExports();
  const after = start(engine);
  try {
    await core.wait("replayed without the attachment", () => given.length === 2);
    assert.equal(busy, false);
    assert.match(given[1]!, /removed again/);
  } finally {
    stop.mock.restore();
    syncBuiltinESMExports();
  }
  core.change({ op: "thread.send", thread, text: "stop now" });
  assert.equal((await core.ended(work)).state, "done");
  core.change({ op: "thread.send", thread, text: "once without files" });
  const later = core.runs(thread).find((run) => run.id !== work)!.id;
  assert.equal((await core.ended(later)).state, "done");
  const journal = (id: string) => join(root, "runner", "runs", id);
  const spec = JSON.parse(readFileSync(join(journal(later), "run.json"), "utf8")).spec;
  assert.equal(spec.workspace, work);
  assert.equal(spec.files?.length ?? 0, 0);
  core.change({ op: "thread.delete", thread });
  assert.deepEqual(core.orders().map(({ command }) => command.op), ["close"]);
  await core.wait("workspace closed", () => !core.orders().length);
  assert.ok(!existsSync(journal(work)) && !existsSync(journal(later)));
  const closed = readdirSync(all, { recursive: true });
  await after.close();
  new PcFiles(all, () => assert.fail(), new Map()).clear();
  assert.deepEqual({ closed, retired: readdirSync(all, { recursive: true }) }, { closed: [], retired: [] });
});
