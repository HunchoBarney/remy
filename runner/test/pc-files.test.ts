import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs, { existsSync, readdirSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { FileStore } from "../src/files.ts";
import { Journal } from "../src/journal.ts";
import { checkSpec } from "../src/protocol.ts";
import { download } from "../src/pc-copy.ts";
import { PcFiles } from "../src/pc-files.ts";
import { retireProofs } from "../src/retire-proofs.ts";
import { spec } from "./harness.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "remy-pc-files-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const work = "run_" + randomUUID(), id = "fil_" + randomUUID();
  const runs = join(root, "runs"), files = join(root, "files");
  const dir = join(files, work, id);
  mkdirSync(dir, { recursive: true });
  const run = Journal.create(runs, spec(work, []));
  const record = join(root, "local-copies", work);
  const saved = () => existsSync(record) ? JSON.parse(readFileSync(record, "utf8")) : undefined;
  const path = join(dir, "task.txt");
  const coming = dir + ".1.2";
  const begin = () => {
    const copy = download(run, id, coming, path);
    copy.append(Buffer.from("first"));
    return copy;
  };
  const restart = () => new PcFiles(files, () => assert.fail(), new Map(Journal.open(runs).map((run) => [run.id, run])));
  return { root, work, id, run, record, saved, path, coming, begin, restart };
}

test("a restart uses only the committed record, including both names at publication", (t) => {
  const { id, record, saved, path, coming, begin, restart } = fixture(t);
  const copy = begin();
  copy.publish();
  copy.close();
  const info = statSync(path, { bigint: true });
  assert.deepEqual(saved(), { [id]: {
    device: String(info.dev), inode: String(info.ino), birth: String(info.birthtimeNs),
    sha256: createHash("sha256").update("first").digest("hex"),
  } });
  linkSync(path, coming);
  writeFileSync(record + ".next", "{");
  restart().forget([id]);
  assert.ok(!existsSync(path) && !existsSync(coming));
  assert.equal(saved(), undefined);
  assert.equal(readFileSync(record + ".next", "utf8"), "{");
});

test("a same-byte replacement and a legacy download are not adopted", (t) => {
  const { id, saved, path, begin, restart } = fixture(t);
  const copy = begin();
  copy.publish();
  copy.close();
  renameSync(path, path + ".outside");
  writeFileSync(path, "first");
  const outside = join(path, "../../../../original");
  renameSync(path + ".outside", outside);
  assert.throws(() => restart().forget([id]), /confirm/);
  assert.equal(saved(), undefined);
  assert.throws(() => restart().forget([id]), /confirm/);
  assert.equal(readFileSync(path, "utf8"), "first");
  assert.equal(readFileSync(outside, "utf8"), "first");
});

test("a copy interrupted before publication stays unconfirmed without its record", (t) => {
  const { id, saved, path, coming, begin, restart } = fixture(t);
  const copy = begin();
  renameSync(coming, path);
  copy.close();
  assert.throws(() => restart().forget([id]), /confirm/);
  assert.equal(saved(), undefined);
  assert.equal(readFileSync(path, "utf8"), "first");
});

test("local retirement clears only fingerprints and reports an interrupted record", (t) => {
  const { root, run, saved, path, record, begin } = fixture(t);
  const journal = join(run.dir, "run.json");
  const before = readFileSync(journal, "utf8");
  const copy = begin();
  copy.publish();
  copy.close();
  writeFileSync(record + ".next", "{");
  assert.equal(retireProofs(root), false);
  assert.ok(saved());
  assert.equal(readFileSync(record + ".next", "utf8"), "{");
  rmSync(record + ".next");
  assert.equal(retireProofs(root), true);
  assert.equal(saved(), undefined);
  assert.equal(readFileSync(journal, "utf8"), before);
  assert.equal(readFileSync(path, "utf8"), "first");
  writeFileSync(record, JSON.stringify({ localCopies: {}, future: true }));
  assert.equal(retireProofs(root), false);
  assert.deepEqual(saved(), { localCopies: {}, future: true });
});

test("a download interrupted between its record and publication can start again", async (t) => {
  const { id, work, root, path, coming, begin, saved } = fixture(t);
  const copy = begin();
  copy.publish();
  copy.close();
  renameSync(path, coming);
  const stale = join(path, "..") + "." + process.pid + ".1";
  writeFileSync(stale, "unproven");
  const runs = Journal.open(join(root, "runs"));
  const store = new PcFiles(join(root, "files"), ({ read }) => {
    store.got({ type: "file", read, data: Buffer.from("first").toString("base64") });
  }, new Map(runs.map((run) => [run.id, run])));
  const message = await store.bring({
    work, runId: work, text: "Read", files: [{ id, name: "task.txt", size: 5, type: "text/plain" }],
    signal: new AbortController().signal,
  });
  assert.ok(message.includes("task.txt"));
  assert.equal(readFileSync(path, "utf8"), "first");
  assert.ok(!existsSync(coming));
  assert.ok(saved()[id]);
  assert.throws(() => store.forget([id]), /confirm/);
  assert.equal(readFileSync(stale, "utf8"), "unproven");
  assert.equal(existsSync(path), false);
});

test("unreliable local identity cannot confirm a removal or erase its record", (t) => {
  const { id, record, path, begin, saved, restart } = fixture(t);
  const copy = begin();
  copy.publish();
  copy.close();
  const unsure = saved();
  unsure[id].birth = "0";
  writeFileSync(record, JSON.stringify(unsure));
  assert.throws(() => restart().forget([id]), /confirm/);
  assert.equal(readFileSync(path, "utf8"), "first");
  assert.deepEqual(saved(), unsure);
});

test("one edited copy cannot block removal in another workspace for the same file", (t) => {
  const { id, root, path, begin, restart } = fixture(t);
  const other = "run_" + randomUUID();
  const second = Journal.create(join(root, "runs"), spec(other, []));
  const dir = join(root, "files", other, id);
  mkdirSync(dir, { recursive: true });
  const copy = begin(), another = download(second, id, dir + ".1.2", join(dir, "task.txt"));
  another.append(Buffer.from("first"));
  for (const item of [copy, another]) {
    item.publish();
    item.close();
  }
  const [edited, unchanged] = readdirSync(join(root, "files")).map((name) => join(root, "files", name, id, "task.txt"));
  assert.deepEqual(new Set([edited, unchanged]), new Set([path, join(dir, "task.txt")]));
  writeFileSync(edited!, "edits");
  assert.throws(() => restart().forget([id]), /confirm/);
  assert.equal(readFileSync(edited!, "utf8"), "edits");
  assert.equal(existsSync(unchanged!), false);
  assert.throws(() => restart().forget([id]), /confirm/);
  rmSync(edited!);
  restart().forget([id]);
});

test("a stop before the task owns the download leaves no published file", (t) => {
  const { run, id, path, coming } = fixture(t);
  const stop = t.mock.method(fs, "fchownSync", () => { throw new Error("stopped"); });
  syncBuiltinESMExports();
  try {
    const copy = download(run, id, coming, path, { uid: 21345, gid: 21345 });
    copy.append(Buffer.from("first"));
    assert.throws(() => copy.publish(), /stopped/);
    copy.close();
    assert.equal(existsSync(path), false);
  } finally {
    stop.mock.restore();
    syncBuiltinESMExports();
  }
});

test("the run loader sees no task after close and retirement drops only the remaining proof", (t) => {
  const { root, run, path, record, begin, restart } = fixture(t);
  const journal = join(run.dir, "run.json");
  const before = readFileSync(journal, "utf8");
  const copy = begin();
  copy.publish();
  copy.close();
  assert.equal(readFileSync(journal, "utf8"), before);
  run.delete();
  assert.deepEqual(Journal.open(join(root, "runs")), []);
  const dir = join(path, "..");
  renameSync(dir, dir + ".away");
  writeFileSync(dir, "busy");
  assert.ok(existsSync(record));
  restart().clear();
  assert.equal(existsSync(record), false);
  assert.equal(readFileSync(dir + ".away/task.txt", "utf8"), "first");
});

for (const recover of [false, true]) {
  test(`a flushed fingerprint update before rename survives a cut through ${recover ? "recovery" : "uninstall"}`, (t) => {
    const { root, run, work, id, record, saved, path, begin, restart } = fixture(t);
    const other = "fil_" + randomUUID();
    const dir = join(root, "files", work, other);
    mkdirSync(dir);
    const second = join(dir, "second.txt");
    const copy = begin(), another = download(run, other, dir + ".1.2", second);
    another.append(Buffer.from("other"));
    for (const item of [copy, another]) {
      item.publish();
      item.close();
    }
    const both = saved();
    const stop = t.mock.method(fs, "renameSync", () => { throw new Error("stopped"); });
    syncBuiltinESMExports();
    try {
      assert.throws(() => restart().forget([id]), /confirm/);
    } finally {
      stop.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(existsSync(path), false);
    assert.deepEqual(saved(), both);
    assert.deepEqual(JSON.parse(readFileSync(record + ".next", "utf8")), { [other]: both[other] });
    if (recover) {
      restart().forget([id]);
      assert.deepEqual(saved(), { [other]: both[other] });
      assert.equal(existsSync(record + ".next"), false);
    }
    assert.equal(retireProofs(root), true);
    assert.equal(existsSync(record), false);
    assert.equal(existsSync(record + ".next"), false);
    assert.equal(readFileSync(second, "utf8"), "other");
  });
}

test("retirement checks a staged-only record and leaves unrelated files alone", (t) => {
  const { root, record, path, begin } = fixture(t);
  const copy = begin();
  copy.publish();
  copy.close();
  const next = record + ".next";
  renameSync(record, next);
  const other = record + ".backup";
  writeFileSync(other, "keep");
  assert.equal(retireProofs(root), false);
  assert.equal(existsSync(next), false);
  assert.equal(readFileSync(other, "utf8"), "keep");
  assert.equal(readFileSync(path, "utf8"), "first");
});

test("an uncertain staged record is never overwritten during retirement", (t) => {
  const { root, record, path, begin, restart } = fixture(t);
  const copy = begin();
  copy.publish();
  copy.close();
  const next = record + ".next";
  linkSync(record, next);
  assert.equal(retireProofs(root), false);
  assert.ok(existsSync(record) && existsSync(next));
  rmSync(next);
  writeFileSync(next, "{");
  writeFileSync(path, "edits");
  assert.throws(() => restart().clear(), /confirm/);
  assert.equal(readFileSync(next, "utf8"), "{");
  assert.ok(existsSync(record));
  assert.equal(readFileSync(path, "utf8"), "edits");
});

for (const cut of ["renameSync", "linkSync"] as const) {
  test(`an addition interrupted at ${cut} keeps only its verified neighbor`, (t) => {
    const { root, run, work, id, record, saved, begin, restart, path } = fixture(t);
    const other = "fil_" + randomUUID();
    const dir = join(root, "files", work, other);
    mkdirSync(dir);
    const second = join(dir, "second.txt");
    const neighbor = download(run, other, dir + ".1.2", second);
    neighbor.append(Buffer.from("other"));
    neighbor.publish();
    neighbor.close();
    const before = saved();
    const copy = begin();
    const stop = t.mock.method(fs, cut, () => { throw new Error("stopped"); });
    syncBuiltinESMExports();
    try {
      assert.throws(() => copy.publish(), /stopped/);
      const written = cut === "renameSync" ? record + ".next" : record;
      assert.ok(JSON.parse(readFileSync(written, "utf8"))[id]);
    } finally {
      stop.mock.restore();
      syncBuiltinESMExports();
      copy.close();
    }
    assert.equal(existsSync(path), false);
    assert.equal(existsSync(record + ".next"), false);
    assert.deepEqual(saved(), before);
    restart().forget([id]);
    assert.equal(readFileSync(second, "utf8"), "other");
    assert.deepEqual(saved(), before);
    restart().forget([other]);
    assert.equal(existsSync(second), false);
  });
}

test("a staged record alone never authorizes removing a matching file", (t) => {
  const { id, record, path, begin, restart } = fixture(t);
  const copy = begin();
  copy.publish();
  copy.close();
  renameSync(record, record + ".next");
  assert.throws(() => restart().forget([id]), /confirm/);
  assert.equal(readFileSync(path, "utf8"), "first");
  assert.equal(existsSync(record + ".next"), false);
});

test("an interrupted read is not evidence of a changed copy", async (t) => {
  const { root, work, id, path, saved, begin, run } = fixture(t);
  const copy = begin();
  copy.publish();
  copy.close();
  const before = saved();
  const store = new PcFiles(join(root, "files"), ({ read }) => {
    store.got({ type: "file", read, error: "unavailable" });
  }, new Map([[work, run]]));
  await store.bring({
    work, runId: work, text: "Read", files: [{ id, name: "task.txt", size: 5, type: "text/plain" }],
    signal: new AbortController().signal,
  });
  assert.deepEqual(saved(), before);
  assert.equal(readFileSync(path, "utf8"), "first");
});

test("confirmed absence also clears a staged-only record without its workspace", (t) => {
  const { root, work, id, record, begin, restart } = fixture(t);
  const store = restart();
  const copy = begin();
  copy.publish();
  copy.close();
  renameSync(record, record + ".next");
  rmSync(join(root, "files", work), { recursive: true });
  store.forget([id]);
  assert.equal(existsSync(record + ".next"), false);
  assert.equal(existsSync(record), false);
});

test("a short local inspection cannot retire the proof or the copy", (t) => {
  const { id, saved, path, begin, restart } = fixture(t);
  const copy = begin();
  copy.publish();
  copy.close();
  const before = saved();
  const store = restart();
  const stop = t.mock.method(fs, "readSync", () => 0);
  syncBuiltinESMExports();
  try {
    assert.throws(() => store.forget([id]), /confirm/);
  } finally {
    stop.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(saved(), before);
  assert.equal(readFileSync(path, "utf8"), "first");
});

test("a successful read of a same-byte replacement does not renew the old proof", async (t) => {
  const { root, work, id, path, saved, begin, run } = fixture(t);
  const copy = begin();
  copy.publish();
  copy.close();
  renameSync(path, join(root, "old"));
  writeFileSync(path, "first");
  const store = new PcFiles(join(root, "files"), ({ read }) => {
    store.got({ type: "file", read, data: Buffer.from("first").toString("base64") });
  }, new Map([[work, run]]));
  const message = await store.bring({
    work, runId: work, text: "Read", files: [{ id, name: "task.txt", size: 5, type: "text/plain" }],
    signal: new AbortController().signal,
  });
  assert.ok(message.includes("task.txt"));
  assert.equal(saved(), undefined);
  assert.throws(() => store.forget([id]), /confirm/);
  assert.equal(readFileSync(path, "utf8"), "first");
});

for (const retiring of [false, true]) {
  test(`${retiring ? "retirement" : "close"} removes only known empty attachment directories`, (t) => {
    const { root, work, run, id, restart } = fixture(t);
    const files = join(root, "files");
    const other = "fil_" + randomUUID(), unknown = "fil_" + randomUUID();
    const another = "run_" + randomUUID();
    const ref = (id: string) => ({ id, name: "task.txt", type: "text/plain", size: 5 });
    run.saved.spec.files = [ref(id)];
    run.update({ said: [{ key: "later", text: "Read", files: [ref(other)] }] });
    mkdirSync(join(files, work, other));
    mkdirSync(join(files, work, unknown));
    mkdirSync(join(files, another));
    restart().clear(retiring ? undefined : work);
    assert.deepEqual(readdirSync(join(files, work)), [unknown]);
    assert.deepEqual(readdirSync(join(files, another)), []);
    rmSync(join(files, work, unknown), { recursive: true });
    restart().clear(retiring ? undefined : work);
    assert.deepEqual(readdirSync(files), [another]);
  });
}

test("cleanup waits for an active PC fetch and prunes its empty path on rejection", async (t) => {
  const { root, work, run, id } = fixture(t);
  const files = join(root, "files");
  const refs = [{ id, name: "task.txt", type: "text/plain", size: 5 }];
  run.saved.spec.files = refs;
  let pending = "";
  const store = new PcFiles(files, ({ read }) => { pending = read; }, new Map([[work, run]]));
  const fetch = store.bring({ work, runId: work, text: "Read", files: refs, signal: new AbortController().signal });
  assert.ok(pending);
  const active = readdirSync(join(files, work));
  assert.ok(active.includes(id) && active.length === 2);
  store.clear(work);
  store.clear();
  assert.deepEqual(readdirSync(join(files, work)), active);
  store.got({ type: "file", read: pending, error: "gone" });
  assert.match(await fetch, /removed again/);
  assert.deepEqual(readdirSync(files), []);
});

for (const cut of ["parent", "staged", "committed"] as const) {
  for (const action of ["retry", "reconnect", "close", "retire", "reopen and close", "reopen and retire"] as const) {
    test(`PC ${action} finishes the last attachment after a ${cut} cleanup interruption`, (t) => {
      const { root, run, work, id, path, record, saved, begin, restart } = fixture(t);
      const copy = begin();
      copy.publish();
      copy.close();
      run.delete();
      const files = join(root, "files"), parent = join(files, work);
      const unrelated = "run_" + randomUUID();
      mkdirSync(join(files, unrelated));
      const store = restart();
      const rmdir = fs.rmdirSync, rename = fs.renameSync, unlink = fs.unlinkSync;
      let busy = true;
      const interrupt = () => { busy = false; throw new Error("busy"); };
      const stop = cut === "parent" ? t.mock.method(fs, "rmdirSync", (dir: string) => {
        if (busy && dir === parent) interrupt();
        rmdir(dir);
      }) : cut === "staged" ? t.mock.method(fs, "renameSync", (from: string, to: string) => {
        if (busy && to === record) interrupt();
        rename(from, to);
      }) : t.mock.method(fs, "unlinkSync", (file: string) => {
        if (busy && file === record) interrupt();
        unlink(file);
      });
      syncBuiltinESMExports();
      try {
        assert.throws(() => store.forget([id]), /confirm/);
        assert.equal(busy, false);
      } finally {
        stop.mock.restore();
        syncBuiltinESMExports();
      }
      assert.equal(existsSync(path), false);
      if (cut === "parent") {
        assert.deepEqual(readdirSync(parent), []);
        assert.equal(saved()?.[id], undefined);
      }
      if (cut === "staged") {
        assert.ok(saved()[id]);
        assert.deepEqual(JSON.parse(readFileSync(record + ".next", "utf8")), {});
      }
      if (cut === "committed") {
        assert.deepEqual(saved(), {});
        assert.equal(existsSync(parent), false);
      }
      const again = action === "reconnect" || action.startsWith("reopen") ? restart() : store;
      if (action === "retry" || action === "reconnect") again.forget([id]);
      else again.clear(action.endsWith("close") ? work : undefined);
      assert.deepEqual({
        files: readdirSync(files, { recursive: true }),
        records: readdirSync(join(root, "local-copies")),
      }, { files: [unrelated], records: [] });
    });
  }
}

test("an empty committed map is recovered on startup without sweeping neighboring folders", (t) => {
  const { root, record, work, path, begin, restart, run } = fixture(t);
  const copy = begin();
  copy.publish();
  copy.close();
  run.delete();
  const files = join(root, "files");
  const other = "run_" + randomUUID();
  mkdirSync(join(files, other));
  const unrelated = join(files, work, "fil_" + randomUUID());
  mkdirSync(unrelated);
  writeFileSync(record, "{}");
  restart();
  assert.equal(existsSync(record), false);
  assert.deepEqual(readdirSync(join(files, other)), []);
  assert.deepEqual(readdirSync(unrelated), []);
  assert.equal(readFileSync(path, "utf8"), "first");
});

test("an unrelated interrupted first write cannot hold up confirmation in another workspace", (t) => {
  const { root, work, id, path, record, begin, restart } = fixture(t);
  const copy = begin();
  copy.publish();
  copy.close();
  const other = "run_" + randomUUID();
  const torn = join(root, "local-copies", other + ".next");
  writeFileSync(torn, "");
  restart().forget([id]);
  assert.ok(!existsSync(path) && !existsSync(record) && !existsSync(join(root, "files", work)));
  restart().forget([id]);
  assert.equal(readFileSync(torn, "utf8"), "");
  const dir = join(root, "files", other, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "old.txt"), "old");
  assert.throws(() => restart().forget([id]), /confirm/);
  assert.equal(readFileSync(join(dir, "old.txt"), "utf8"), "old");
  assert.equal(readFileSync(torn, "utf8"), "");
});

for (const reopen of [false, true]) {
  test(`a busy last file directory is cleared before ${reopen ? "reopening and " : ""}retiring without a journal`, (t) => {
    const { root, work, id, run, saved, path, begin, restart } = fixture(t);
    const copy = begin();
    copy.publish();
    copy.close();
    run.delete();
    const store = restart();
    const files = join(root, "files"), dir = join(files, work, id);
    const unrelated = "run_" + randomUUID();
    mkdirSync(join(files, unrelated));
    const rmdir = fs.rmdirSync;
    let busy = true;
    const stop = t.mock.method(fs, "rmdirSync", (folder: string) => {
      if (busy && folder === dir) {
        busy = false;
        throw new Error("busy");
      }
      rmdir(folder);
    });
    syncBuiltinESMExports();
    try {
      store.forget([id]);
    } finally {
      stop.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(busy, false);
    assert.equal(existsSync(path), false);
    assert.equal(saved()?.[id], undefined);
    (reopen ? restart() : store).clear();
    assert.deepEqual(readdirSync(files, { recursive: true }), [unrelated]);
    assert.deepEqual(readdirSync(join(root, "local-copies")), []);
  });
}

test("an unresolved or changed directory stays unconfirmed without keeping a fingerprint", (t) => {
  const { root, work, id, run, saved, path, begin, restart } = fixture(t);
  const copy = begin();
  copy.publish();
  copy.close();
  run.delete();
  const store = restart();
  const dir = join(root, "files", work, id);
  const rmdir = fs.rmdirSync;
  let attempts = 0;
  const stop = t.mock.method(fs, "rmdirSync", (folder: string) => {
    if (folder !== dir) return rmdir(folder);
    attempts++;
    if (attempts === 2) writeFileSync(path, "new");
    throw new Error("busy");
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => store.forget([id]), /confirm/);
  } finally {
    stop.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(attempts, 2);
  assert.equal(saved()?.[id], undefined);
  assert.throws(() => restart().forget([id]), /confirm/);
  restart().clear();
  assert.equal(readFileSync(path, "utf8"), "new");
});

function siblings(t: TestContext) {
  const one = fixture(t);
  const { root, run, work, begin, id, saved } = one;
  const copy = begin();
  copy.publish();
  copy.close();
  const others = ["second", "third", "fourth"].map((text) => {
    const key = "fil_" + randomUUID();
    const dir = join(root, "files", work, key), path = join(dir, "task.txt");
    mkdirSync(dir);
    const next = download(run, key, dir + ".1.2", path);
    next.append(Buffer.from(text));
    next.publish();
    next.close();
    return { key, path, text };
  });
  const before = saved();
  const expected = { ...before };
  delete expected[id];
  const check = () => {
    assert.deepEqual(saved(), expected);
    for (const { path, text } of others) assert.equal(readFileSync(path, "utf8"), text);
  };
  return { ...one, before, expected, others, check };
}

for (const state of ["same", "missing", "edited"]) {
  for (const stage of ["empty", "torn"]) {
    test(`a ${stage} write leaves only sibling proof after checking a ${state} copy`, (t) => {
      const { root, id, path, record, restart, before, check, others, saved, expected } = siblings(t);
      const torn = stage === "empty" ? "" : JSON.stringify(before).slice(0, 45);
      writeFileSync(record + ".next", torn);
      if (state === "missing") rmSync(path);
      if (state === "edited") writeFileSync(path, "mine");
      const remove = () => restart().forget([id]);
      if (state === "edited") assert.throws(remove, /confirm/);
      else remove();
      check();
      if (state === "edited") {
        assert.equal(readFileSync(path, "utf8"), "mine");
        assert.throws(remove, /confirm/);
        rmSync(path);
      }
      remove();
      assert.equal(existsSync(path), false);
      check();
      const second = others[0]!;
      restart().forget([second.key]);
      delete expected[second.key];
      assert.deepEqual(saved(), expected);
      assert.equal(existsSync(second.path), false);
      for (const { path, text } of others.slice(1)) assert.equal(readFileSync(path, "utf8"), text);
      if (stage === "torn") assert.equal(readFileSync(record + ".next", "utf8"), torn);
      else assert.equal(retireProofs(root), true);
    });
  }
}

for (const cut of ["short", "flushed"]) {
  test(`interrupted sibling repair recovers again after a ${cut} write`, (t) => {
    const { id, path, record, saved, restart, before, check } = siblings(t);
    writeFileSync(record + ".next", "{");
    const store = restart();
    const rename = fs.renameSync;
    let stops = 0;
    const stop = t.mock.method(fs, "renameSync", (from: string, to: string) => {
      if (to !== record) return rename(from, to);
      stops++;
      if (cut === "short") writeFileSync(from, readFileSync(from).subarray(0, 25));
      throw new Error("interrupted");
    });
    syncBuiltinESMExports();
    try {
      assert.throws(() => store.forget([id]), /confirm/);
      assert.equal(existsSync(path), false);
      assert.deepEqual(saved(), before);
      restart();
      assert.equal(stops, 2);
      assert.deepEqual(saved(), before);
    } finally {
      stop.mock.restore();
      syncBuiltinESMExports();
    }
    restart();
    check();
    restart().forget([id]);
    check();
    assert.equal(existsSync(record + ".retry"), false);
    assert.equal(readFileSync(record + ".next", "utf8"), "{");
  });
}

test("a sibling repair never adopts a staged map or replaces unknown data", (t) => {
  const { id, path, record, restart, saved, before, expected } = siblings(t);
  writeFileSync(record + ".next", "{");
  writeFileSync(record + ".retry", JSON.stringify(expected));
  restart();
  assert.deepEqual(saved(), before);
  assert.equal(readFileSync(path, "utf8"), "first");
  writeFileSync(record + ".retry", "unknown");
  writeFileSync(path, "edited");
  assert.throws(() => restart().forget([id]), /confirm/);
  assert.equal(readFileSync(path, "utf8"), "edited");
  assert.equal(readFileSync(record + ".retry", "utf8"), "unknown");
  assert.equal(readFileSync(record + ".next", "utf8"), "{");
});

test("a truncated duplicate of verified entries leaves no retired fingerprint", (t) => {
  const { root, id, before, record, check, restart } = siblings(t);
  writeFileSync(record + ".next", JSON.stringify(before).slice(0, -1));
  restart().forget([id]);
  check();
  assert.equal(existsSync(record + ".next"), false);
  assert.equal(retireProofs(root), true);
  assert.deepEqual(readdirSync(join(root, "local-copies")), []);
});

function interruptFirstWrite(t: TestContext) {
  const one = fixture(t);
  const { run, work, id, record, coming, path } = one;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const [source, dir, work, id, record, coming, path] = process.argv.slice(1);
    const { download } = await import(source);
    const copy = download({ dir, saved: { spec: { workspace: work } } }, id, coming, path);
    copy.append(Buffer.from("first"));
    const write = fs.writeFileSync;
    fs.writeFileSync = (file, data, options) => {
      if (file !== record + ".next") return write(file, data, options);
      fs.openSync(file, "wx", 0o600);
      process.exit(71);
    };
    syncBuiltinESMExports();
    copy.publish();
  `, new URL("../src/pc-copy.ts", import.meta.url).href, run.dir, work, id, record, coming, path], { encoding: "utf8" });
  assert.equal(child.status, 71, child.stderr);
  assert.equal(existsSync(record), false);
  assert.equal(existsSync(path), false);
  assert.equal(readFileSync(coming, "utf8"), "first");
  const info = statSync(record + ".next");
  assert.ok(info.isFile() && info.size === 0 && info.nlink === 1);
  return one;
}

for (const same of [false, true]) {
  test(`a stopped first proof write allows another download of ${same ? "the same" : "a different"} file after restart`, async (t) => {
    const { root, work, run, id, record, saved, coming, restart } = interruptFirstWrite(t);
    const key = same ? id : "fil_" + randomUUID();
    const next = new PcFiles(join(root, "files"), ({ read }) => {
      next.got({ type: "file", read, data: Buffer.from("fresh").toString("base64") });
    }, new Map([[work, run]]));
    await next.bring({
      work, runId: work, text: "Read", files: [{ id: key, name: "task.txt", type: "text/plain", size: 5 }],
      signal: new AbortController().signal,
    });
    const published = join(root, "files", work, key, "task.txt");
    assert.equal(readFileSync(published, "utf8"), "fresh");
    assert.deepEqual(Object.keys(saved()), [key]);
    assert.equal(existsSync(record + ".next"), false);
    if (same) assert.throws(() => restart().forget([key]), /confirm/);
    else restart().forget([key]);
    assert.equal(existsSync(published), false);
    assert.equal(existsSync(record), false);
    assert.equal(readFileSync(coming, "utf8"), "first");
    assert.throws(() => restart().forget([id]), /confirm/);
    rmSync(coming);
    restart().forget([id]);
    assert.deepEqual(readdirSync(join(root, "files")), []);
  });
}

for (const live of [true, false]) {
  test(`an empty first stage can retire through ${live ? "runner removal" : "stopped sign-out retry"}`, (t) => {
    const { root, record, coming, restart } = interruptFirstWrite(t);
    const next = record + ".next";
    if (live) restart().clear();
    else {
      const unlink = fs.unlinkSync;
      const stop = t.mock.method(fs, "unlinkSync", (file: string) => {
        if (file === next) throw new Error("busy");
        unlink(file);
      });
      syncBuiltinESMExports();
      try { assert.equal(retireProofs(root), false); } finally {
        stop.mock.restore();
        syncBuiltinESMExports();
      }
      assert.equal(statSync(next).size, 0);
      assert.equal(retireProofs(root), true);
    }
    assert.equal(existsSync(next), false);
    assert.equal(readFileSync(coming, "utf8"), "first");
  });
}

test("an active PC download keeps its empty stage until it stops", async (t) => {
  const { root, work, id, run, record } = fixture(t);
  mkdirSync(join(root, "local-copies"));
  writeFileSync(record + ".next", "");
  let pending = "";
  const store = new PcFiles(join(root, "files"), ({ read }) => { pending = read; }, new Map([[work, run]]));
  const fetch = store.bring({
    work, runId: work, text: "Read", files: [{ id, name: "task.txt", type: "text/plain", size: 5 }],
    signal: new AbortController().signal,
  });
  assert.ok(pending);
  assert.throws(() => store.clear(), /confirm/);
  assert.equal(statSync(record + ".next").size, 0);
  store.got({ type: "file", read: pending, error: "gone" });
  await fetch;
  store.clear();
  assert.equal(existsSync(record + ".next"), false);
});

test("only an empty private first stage can be reused or retired", (t) => {
  const { root, record, path, begin } = fixture(t);
  const stage = record + ".next", other = join(root, "other");
  mkdirSync(join(root, "local-copies"));
  writeFileSync(other, "");
  linkSync(other, stage);
  const copy = begin();
  assert.throws(() => copy.publish());
  assert.throws(() => copy.close());
  assert.equal(existsSync(path), false);
  assert.equal(retireProofs(root), false);
  assert.equal(statSync(other).nlink, 2);
  rmSync(stage);
  for (const file of [record, record + ".retry", record + ".other"]) {
    writeFileSync(file, "");
    assert.equal(retireProofs(root), false);
    assert.equal(statSync(file).size, 0);
    rmSync(file);
  }
  writeFileSync(stage, "{");
  const next = begin();
  assert.throws(() => next.publish());
  assert.throws(() => next.close());
  assert.equal(retireProofs(root), false);
  assert.equal(readFileSync(stage, "utf8"), "{");
  assert.equal(existsSync(path), false);
});

for (const change of ["edited", "partial", "populated", "replaced"] as const) {
  test(`a busy workspace after owner cleanup without a proof or journal: ${change}`, (t) => {
    const { root, work, id, run, path, coming, record, begin, restart } = fixture(t);
    const partial = change === "partial";
    if (partial) writeFileSync(coming, "partial");
    else {
      const copy = begin();
      copy.publish();
      copy.close();
      writeFileSync(path, "edited");
    }
    assert.throws(() => restart().forget([id]), /confirm/);
    run.delete();
    const files = join(root, "files"), parent = join(files, work);
    const unrelated = "run_" + randomUUID();
    mkdirSync(join(files, unrelated));
    assert.equal(existsSync(record), false);
    assert.equal(readFileSync(partial ? coming : path, "utf8"), partial ? "partial" : "edited");
    rmSync(partial ? coming : path);
    assert.deepEqual(readdirSync(parent), [id]);
    const store = restart();
    const rmdir = fs.rmdirSync;
    let attempts = 0;
    const stop = t.mock.method(fs, "rmdirSync", (dir: string) => {
      if (dir !== parent || ++attempts > 1) return rmdir(dir);
      assert.deepEqual(readdirSync(parent), []);
      if (change === "populated") writeFileSync(join(parent, "new.txt"), "new");
      if (change === "replaced") {
        renameSync(parent, join(root, "old"));
        mkdirSync(parent);
      }
      throw new Error("busy");
    });
    syncBuiltinESMExports();
    let confirmed = false;
    try {
      store.forget([id]);
      confirmed = true;
    } catch (error) {
      assert.match(String(error), /confirm/);
    } finally {
      stop.mock.restore();
      syncBuiltinESMExports();
    }
    restart().forget([id]);
    restart().clear();
    assert.deepEqual(readdirSync(join(files, unrelated)), []);
    assert.equal(existsSync(record), false);
    if (change === "edited" || partial) {
      assert.deepEqual({ confirmed, attempts, remains: existsSync(parent) }, { confirmed: true, attempts: 2, remains: false });
    } else {
      assert.deepEqual({ confirmed, attempts }, { confirmed: false, attempts: 1 });
      if (change === "populated") assert.equal(readFileSync(join(parent, "new.txt"), "utf8"), "new");
      else {
        assert.deepEqual(readdirSync(parent), []);
        assert.deepEqual(readdirSync(join(root, "old")), []);
      }
    }
  });
}

for (const empty of [false, true]) {
  for (const checked of [false, true]) {
    test(`${checked ? "checked PC" : "original file store"} confirms absence beside an ${empty ? "empty" : "ordinary"} legacy workspace`, (t) => {
      const { root, id, work, path, record, begin, restart } = fixture(t);
      const files = join(root, "files");
      const legacy = join(files, checkSpec(spec(work, [], { workspace: "legacy" })).workspace!);
      mkdirSync(legacy);
      const keep = join(legacy, "keep.txt");
      if (!empty) writeFileSync(keep, "keep");
      if (checked) {
        const copy = begin();
        copy.publish();
        copy.close();
      } else writeFileSync(path, "first");
      const open = () => checked ? restart() : new FileStore(files, () => assert.fail());
      open().forget([id]);
      assert.equal(existsSync(path), false);
      assert.equal(existsSync(record), false);
      open().forget([id]);
      if (!empty) assert.equal(readFileSync(keep, "utf8"), "keep");
      else if (checked) assert.deepEqual(readdirSync(legacy), []);
    });
  }
}

for (const partial of [false, true]) {
  test(`a real legacy ${partial ? "partial" : "download"} stays unconfirmed alongside a verified PC copy`, (t) => {
    const { root, work, id, path, record, begin, restart } = fixture(t);
    const files = join(root, "files");
    const request = checkSpec(spec(work, [], { workspace: "Legacy-1_A", files: [{ id, name: "old.txt", type: "text/plain", size: 5 }] }));
    const legacy = join(files, request.workspace!);
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
      const [source, files, input, stop] = process.argv.slice(1);
      const { FileStore } = await import(source);
      const store = new FileStore(files, ({ read, offset }) => {
        if (offset) process.exit(71);
        const data = Buffer.from(stop ? "fi" : "first").toString("base64");
        store.got({ type: "file", read, data, ...(stop && { next: 2 }) });
      });
      await store.bring({ ...JSON.parse(input), text: "Read", signal: new AbortController().signal });
    `, new URL("../src/files.ts", import.meta.url).href, files, JSON.stringify({ runId: work, work: request.workspace, files: request.files }), partial ? "stop" : ""], { encoding: "utf8" });
    assert.equal(child.status, partial ? 71 : 0, child.stderr);
    const dir = join(legacy, id);
    if (partial) fs.rmdirSync(dir);
    const target = partial ? join(legacy, id + "." + child.pid + ".1") : join(dir, "old.txt");
    const copy = begin();
    copy.publish();
    copy.close();
    assert.throws(() => restart().forget([id]), /confirm/);
    assert.ok(!existsSync(path) && !existsSync(record));
    assert.throws(() => restart().forget([id]), /confirm/);
    assert.equal(readFileSync(target, "utf8"), partial ? "fi" : "first");
    rmSync(target);
    if (!partial) fs.rmdirSync(dir);
    restart().forget([id]);
    assert.deepEqual(readdirSync(legacy), []);
  });
}

test("an unreadable legacy workspace cannot confirm absence", (t) => {
  const { root, id, path, record, begin, restart } = fixture(t);
  const legacy = join(root, "files", "legacy");
  mkdirSync(legacy);
  const copy = begin();
  copy.publish();
  copy.close();
  const store = restart();
  const read = fs.readdirSync;
  const stop = t.mock.method(fs, "readdirSync", (dir: string) => {
    if (dir === legacy) throw new Error("unreadable");
    return read(dir);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => store.forget([id]), /confirm/);
    assert.ok(!existsSync(path) && !existsSync(record));
  } finally {
    stop.mock.restore();
    syncBuiltinESMExports();
  }
  restart().forget([id]);
  assert.deepEqual(readdirSync(legacy), []);
});

for (const state of ["verified", "edited", "replaced", "older", "uncertain"] as const) {
  test(`a checked PC workspace closes before file removal: ${state} copy`, (t) => {
    const { root, work, id, path, begin, restart, saved, run } = fixture(t);
    if (state === "older") writeFileSync(path, "first");
    else {
      const copy = begin();
      copy.publish();
      copy.close();
    }
    if (state === "edited") writeFileSync(path, "edited");
    if (state === "replaced") {
      renameSync(path, join(root, "original"));
      writeFileSync(path, "first");
    }
    const before = saved();
    const pc = restart();
    if (state === "uncertain") {
      const stop = t.mock.method(fs, "readSync", () => { throw new Error("busy"); });
      syncBuiltinESMExports();
      try {
        pc.clear(work);
        assert.ok(stop.mock.callCount());
      } finally {
        stop.mock.restore();
        syncBuiltinESMExports();
      }
    } else pc.clear(work);
    run.delete();
    if (state === "uncertain") {
      assert.equal(readFileSync(path, "utf8"), "first");
      assert.deepEqual(saved(), before);
    } else {
      assert.equal(saved(), undefined);
      assert.equal(existsSync(path), state !== "verified");
    }
    if (state === "verified" || state === "uncertain") {
      restart().forget([id]);
      assert.ok(!existsSync(path) && !saved());
    } else {
      assert.throws(() => restart().forget([id]), /confirm/);
      assert.equal(readFileSync(path, "utf8"), state === "edited" ? "edited" : "first");
      if (state === "replaced") assert.equal(readFileSync(join(root, "original"), "utf8"), "first");
    }
  });
}
