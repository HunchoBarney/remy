import assert from "node:assert/strict";
import fs, { chmodSync, existsSync, linkSync, mkdirSync, symlinkSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { bundle } from "../build.mjs";
import { Brought, SentFiles } from "../src/core/files.ts";
import { Journal } from "../src/core/journal.ts";
import { download, inspectCopy } from "../src/core/localCopies.ts";
import { checkTaskFiles, own } from "../src/owner.ts";

test("retirement fences a late part, old pictures and a replacement helper", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "remy-cleanup-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "harness", "files");
  const shown = join(base, "userdata", "attachments");
  const marker = join(root, ".cleanup-pending");
  const lock = await own(base, assert.fail);
  const work = "run_00000000-0000-4000-8000-000000000001";
  const file = { id: "fil_00000000-0000-4000-8000-000000000002", name: "a.gif", size: 6, type: "image/gif" };
  const next = { ...file, id: "fil_00000000-0000-4000-8000-000000000003" };
  const journal = Journal.create(join(base, "harness", "runs"), work, { runId: work, files: [file, next] });
  let request;
  const store = new SentFiles({ root, shown, journal: () => journal, ask: (part) => { request = part; } });
  const bring = (item) => store.bring({ runId: work, work, text: "", files: [item], signal: new AbortController().signal });
  const first = bring(file);
  store.got({ ...request, data: Buffer.from("GIF89a").toString("base64") });
  const text = await first;
  const proof = journal.saved.localCopies[file.id];
  assert.deepEqual(Object.keys(proof).sort(), ["createdNs", "inode", "sha256", "volume"]);
  assert.ok(JSON.stringify(Journal.all(join(base, "harness", "runs"))[0].saved.localCopies[file.id]) === JSON.stringify(proof));
  assert.equal(inspectCopy(join(root, work, file.id, file.name), proof), "same");
  const late = bring(next);
  store.got({ ...request, data: "R0lG", next: 3 });
  await new Promise((done) => setImmediate(done));
  assert.equal(request.offset, 3);
  assert.equal(journal.saved.localCopies[next.id], undefined);
  writeFileSync(marker, "", { mode: 0o600 });
  store.got({ ...request, data: "ODlh" });
  await assert.rejects(late, /not available/);
  await assert.rejects(bring(file), /not available/);
  await assert.rejects(bring(next), /not available/);
  assert.throws(() => store.attach("thread", text), /not available/);
  assert.equal(existsSync(shown), false);
  assert.deepEqual(readdirSync(join(root, work, next.id)), []);
  assert.equal(readdirSync(join(root, work)).length, 2);
  lock.close();
  await assert.rejects(own(base, assert.fail), /not available/);
  unlinkSync(marker);
  (await own(base, assert.fail)).close();
});

test("a new helper cannot present a leftover as an attachment for the next login", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "remy-rejoin-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "files");
  const shown = join(base, "shown");
  const work = "run_00000000-0000-4000-8000-000000000001";
  const file = { id: "fil_00000000-0000-4000-8000-000000000002", name: "a.gif", size: 6, type: "image/gif" };
  const path = join(root, work, file.id, file.name);
  const journal = Journal.create(join(base, "runs"), work, { runId: work, files: [file] });
  const fixture = (bytes) => {
    const store = new SentFiles({ root, shown, journal: () => journal, ask: (part) => queueMicrotask(() => store.got({
      ...part, ...(bytes ? { data: Buffer.from(bytes).toString("base64") } : { error: "removed" }),
    })) });
    return store;
  };
  const bring = (store) => store.bring({ runId: work, work, text: "", files: [file], signal: new AbortController().signal });
  const text = await bring(fixture("GIF89a"));
  const refused = fixture();
  assert.deepEqual(refused.attach("thread", text), []);
  assert.ok(!(await bring(refused)).includes(path));
  const rejoined = fixture("GIF89a");
  assert.equal(await bring(rejoined), text);
  writeFileSync(path, "GIF87a");
  assert.equal(inspectCopy(path, journal.saved.localCopies[file.id]), "different");
  const fresh = fixture("GIF89a");
  assert.ok(!(await bring(fresh)).includes(path));
  assert.deepEqual(fresh.attach("thread", text), []);
  assert.ok(!Journal.all(join(base, "runs"))[0].saved.localCopies);
  assert.ok(!journal.saved.localCopies);
  assert.equal(readFileSync(path, "utf8"), "GIF87a");
  assert.equal(existsSync(shown), false);
});

test("publication waits for the journal and never adopts pre-existing bytes", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "remy-publish-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "files");
  const work = "run_00000000-0000-4000-8000-000000000001";
  const file = { id: "fil_00000000-0000-4000-8000-000000000002", name: "a.txt", size: 1, type: "text/plain" };
  const path = join(root, work, file.id, file.name);
  const journal = Journal.create(join(base, "runs"), work, { runId: work, files: [file] });
  const store = new SentFiles({ root, shown: join(base, "shown"), journal: () => journal,
    ask: (part) => queueMicrotask(() => store.got({ ...part, data: "AQ==" })) });
  const bring = () => store.bring({ runId: work, work, text: "", files: [file], signal: new AbortController().signal });
  const save = journal.save.bind(journal);
  journal.save = () => {
    assert.ok(!existsSync(path));
    throw new Error("unavailable journal");
  };
  await assert.rejects(bring(), /unavailable journal/);
  assert.ok(!existsSync(path) && !journal.saved.localCopies);
  assert.deepEqual(readdirSync(join(root, work)), [file.id]);
  journal.save = save;
  writeFileSync(path, Buffer.from([1]));
  assert.ok((await bring()).includes(path));
  assert.ok(!journal.saved.localCopies);
  unlinkSync(path);
  await bring();
  assert.ok(journal.saved.localCopies?.[file.id]);
  unlinkSync(path);
  store.reconcile(journal);
  assert.ok(!Journal.all(join(base, "runs"))[0].saved.localCopies);
});

function returning(t) {
  const base = mkdtempSync(join(tmpdir(), "remy-return-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "files");
  const shown = join(base, "shown");
  const work = "run_00000000-0000-4000-8000-000000000001";
  const a = { id: "fil_00000000-0000-4000-8000-000000000002", name: "a.gif", size: 6, type: "image/gif" };
  const b = { ...a, id: "fil_00000000-0000-4000-8000-000000000003", name: "b.txt", type: "text/plain", size: 1 };
  const path = join(root, work, a.id, a.name);
  const journal = Journal.create(join(base, "runs"), work, { runId: work, files: [a, b] });
  mkdirSync(join(root, work, a.id), { recursive: true });
  writeFileSync(path, "GIF89a");
  const open = (beforeSecond = () => {}) => {
    const store = new SentFiles({ root, shown, journal: () => journal, ask: (part) => queueMicrotask(() => {
      if (part.file === b.id) beforeSecond();
      store.got({ ...part, data: part.file === b.id ? "AQ==" : "R0lGODlh" });
    }) });
    const message = new Brought(store, work, work);
    return { store, bring: (files, late) => message.bring({ text: "carry on", files }, late) };
  };
  return { base, a, b, path, shown, open, journal };
}

for (const when of ["waiting", "presenting"]) {
  test("a returning helper skips a picture edited while " + when, async (t) => {
    const { a, b, path, shown, open } = returning(t);
    const prior = await open().bring([a]);
    const edit = () => writeFileSync(path, "GIF87a");
    const { store, bring } = open(when === "waiting" ? edit : undefined);
    const text = await bring([a, b]);
    assert.ok(text.includes("b.txt"));
    if (when === "presenting") {
      assert.ok(text.includes(path));
      edit();
    }
    const pictures = store.attach("thread", prior);
    assert.deepEqual({ listed: when === "waiting" && text.includes(path), pictures: pictures.length, linked: existsSync(shown) },
      { listed: false, pictures: 0, linked: false });
    assert.equal(readFileSync(path, "utf8"), "GIF87a");
  });
}

for (const kind of ["permission", "link", "recorded"]) {
  test("a late message continues with its other file after a cached open fails: " + kind, async (t) => {
    const { base, a, b, path, open, journal } = returning(t);
    if (kind === "recorded") {
      unlinkSync(path);
      await open().bring([a]);
      assert.ok(journal.saved.localCopies?.[a.id]);
    }
    if (kind === "link") {
      const other = join(base, "neighbor");
      writeFileSync(other, "GIF89a");
      unlinkSync(path);
      symlinkSync(other, path);
    } else {
      chmodSync(path, 0);
    }
    const { store, bring } = open();
    await assert.rejects(bring([a], false), /EACCES|ELOOP/);
    const text = await bring([a, b]);
    assert.ok(text.includes("carry on") && !text.includes(path) && text.includes("b.txt"));
    assert.deepEqual(store.attach("thread", text), []);
    if (kind === "recorded") assert.ok(journal.saved.localCopies?.[a.id]);
  });
}

test("an unchanged cached picture remains usable without adopting it", async (t) => {
  const { a, b, open, journal } = returning(t);
  const { store, bring } = open();
  const text = await bring([a, b]);
  assert.equal(store.attach("thread", text).length, 1);
  assert.equal(store.attach("thread", text).length, 1);
  assert.ok(!journal.saved.localCopies?.[a.id]);
});

test("an access hold still interrupts a late message", async (t) => {
  const { a, b, path, open } = returning(t);
  const { bring } = open(() => writeFileSync(join(path, "..", "..", "..", ".cleanup-pending"), ""));
  await assert.rejects(bring([a, b]), /not available/);
});

for (const kind of ["edit", "present", "replaced", "missing", "other-link", "unreadable", "unreadable-folder"]) {
  test("a newly downloaded file keeps its record only while a copy could remain: " + kind, async (t) => {
    const { base, a, b, path, shown, open, journal } = returning(t);
    unlinkSync(path);
    const record = () => Journal.all(join(base, "runs"))[0].saved.localCopies?.[a.id];
    const change = () => {
      assert.ok(record());
      if (kind === "other-link") {
        mkdirSync(shown, { recursive: true });
        linkSync(path, join(shown, "thread-" + a.id.slice(4) + ".gif"));
      }
      if (kind === "unreadable") return chmodSync(path, 0);
      if (kind === "missing") return unlinkSync(path);
      if (kind === "unreadable-folder") {
        mkdirSync(shown, { recursive: true });
        chmodSync(shown, 0);
      }
      if (kind === "replaced" || kind === "other-link") unlinkSync(path);
      writeFileSync(path, "GIF87a");
    };
    const { store, bring } = open(kind === "present" ? undefined : change);
    const text = await bring([a, b]);
    assert.ok(text.includes("b.txt"));
    if (kind === "present") {
      assert.ok(text.includes(path));
      change();
      assert.deepEqual(store.attach("thread", text), []);
    } else {
      assert.ok(!text.includes(path));
    }
    if (kind === "unreadable-folder") chmodSync(shown, 0o700);
    const keep = kind === "other-link" || kind === "unreadable" || kind === "unreadable-folder";
    assert.equal(Boolean(record()), keep);
    assert.equal(Boolean(journal.saved.localCopies?.[a.id]), keep);
    assert.ok(journal.saved.localCopies?.[b.id]);
    if (kind !== "unreadable" && kind !== "missing") assert.equal(readFileSync(path, "utf8"), "GIF87a");
  });
}

test("a changed task record is not replaced by an older helper snapshot", (t) => {
  const { base, journal } = returning(t);
  const record = join(base, "runs", journal.runId, "run.json");
  const next = record + ".next";
  const newer = Journal.all(join(base, "runs"))[0];
  newer.save({ seen: 8 });
  assert.throws(() => journal.save({ seen: 1 }));
  assert.equal(JSON.parse(readFileSync(record, "utf8")).seen, 8);
  assert.equal(existsSync(next), false);
});

for (const kind of ["edit", "denied", "changed-reply", "remaining-link", "unreadable", "missing", "replaced"]) {
  test("cached file changes during its own read: " + kind, async (t) => {
    const { base, a, path, shown, open, journal } = returning(t);
    unlinkSync(path);
    await open().bring([a]);
    const record = () => Journal.all(join(base, "runs"))[0].saved.localCopies?.[a.id];
    const saved = record();
    assert.ok(saved);
    const store = new SentFiles({ root: join(base, "files"), shown, journal: () => journal, ask: (part) => queueMicrotask(() => {
      if (kind === "remaining-link") {
        mkdirSync(shown, { recursive: true });
        linkSync(path, join(shown, "thread-" + a.id.slice(4) + ".gif"));
      }
      if (["replaced", "remaining-link", "missing"].includes(kind)) unlinkSync(path);
      if (["edit", "replaced", "remaining-link", "unreadable"].includes(kind)) writeFileSync(path, "GIF87a");
      if (kind === "unreadable") chmodSync(path, 0);
      store.got({ ...part, ...(kind === "denied" ? { error: "removed" } : { data: kind === "changed-reply" ? "R0lGODdh" : "R0lGODlh" }) });
    }) });
    const text = await new Brought(store, journal.runId, journal.runId).bring({ files: [a], text: "hello" });
    assert.ok(!text.includes(path));
    assert.deepEqual(store.attach("thread", text), []);
    if (kind === "unreadable") chmodSync(path, 0o600);
    const expected = ["edit", "missing", "replaced"].includes(kind) ? undefined : saved;
    assert.deepEqual(record(), expected);
    assert.deepEqual(journal.saved.localCopies?.[a.id], expected);
    if (kind !== "missing") assert.equal(readFileSync(path, "utf8"), ["denied", "changed-reply"].includes(kind) ? "GIF89a" : "GIF87a");
  });
}

test("removal during attachment preparation stops the message before handoff", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "remy-handoff-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const module = join(dir, "engine.mjs");
  await bundle("src/turnEngine.ts", module);
  const { TurnEngine } = await import(module);
  for (const picture of [false, true]) {
    for (const launch of [false, true]) {
      await t.test((launch ? "first" : "later") + " message with " + (picture ? "a cached picture" : "a document"), async (t) => {
        const { base, a, b, path, shown, open, journal } = returning(t);
        const { store, bring } = open();
        const text = await bring([picture ? a : b]);
        const source = picture ? path : join(base, "files", journal.runId, b.id, b.name);
        assert.ok(text.includes(source));
        const data = readFileSync(source);
        const record = join(base, "runs", journal.runId, "run.json");
        const before = readFileSync(record);
        const sent = [];
        const client = {
          rpc: {
            "server.refreshProviders": () => ({ providers: [{
              driver: "codex", instanceId: "codex", installed: true, enabled: true, status: "ready",
              auth: { status: "authenticated", type: "chatgpt", subscriptionSharing: true }, models: [{ slug: "m" }],
            }] }),
            "orchestration.getThreadProjection": () => ({ thread: { projectId: "p", runtimeMode: "approval-required" }, runs: [] }),
            "orchestration.launchThread": ({ initialMessage }) => sent.push(initialMessage),
            "orchestration.dispatchCommand": (message) => sent.push(message),
          },
          call: async (result) => result,
        };
        const engine = new TurnEngine({ maxRunning: 1 }, { log: assert.fail });
        engine.core = { files: store, planChanged: (route) => assert.equal(route, "managed") };
        const send = async (threadId) => {
          const turn = { threadId, messageId: "message" };
          if (launch) return engine.launchThread(client, turn, "p", { model: "m" }, text, "test");
          return engine.continueThread(client, turn, "p", { model: "m" }, text);
        };
        await send("normal");
        assert.equal(sent.length, 1);
        assert.equal(sent[0].text, text);
        assert.equal(sent[0].attachments.length, picture ? 1 : 0);
        const links = () => existsSync(shown) ? readdirSync(shown) : [];
        const existing = links();
        assert.equal(existing.length, picture ? 1 : 0);
        const marker = join(base, "files", ".cleanup-pending");
        const info = fs.statSync(source);
        const read = fs.readSync;
        let checks = 0;
        const hook = t.mock.method(fs, "readSync", (fd, buffer, ...rest) => {
          const count = read(fd, buffer, ...rest);
          if (count && buffer.length === 64 * 1024 && fs.fstatSync(fd).ino === info.ino && ++checks === (picture ? 2 : 1)) {
            writeFileSync(marker, "", { mode: 0o600, flag: "wx" });
          }
          return count;
        });
        syncBuiltinESMExports();
        let failure;
        try {
          await send("held").catch((error) => { failure = error; });
        } finally {
          hook.mock.restore();
          syncBuiltinESMExports();
        }
        assert.ok(existsSync(marker));
        assert.equal(sent.length, 1);
        assert.deepEqual(links(), existing);
        assert.match(failure?.message ?? "", /not available/);
        assert.deepEqual(readFileSync(source), data);
        assert.deepEqual(readFileSync(record), before);
        assert.ok(!journal.saved.localCopies?.[a.id]);
        if (picture) assert.deepEqual(readFileSync(join(shown, existing[0])), data);
      });
    }
  }
});

test("every publication and removal cut can restart without adopting a replacement", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "remy-replay-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const work = "run_00000000-0000-4000-8000-000000000001";
  const file = { id: "fil_00000000-0000-4000-8000-000000000002", name: "a.gif", size: 6, type: "image/gif" };
  const bytes = Buffer.from("GIF89a");
  for (const cut of ["partial", "published", "linked", "one", "last", "source", "cleared", "shown"]) {
    const root = join(base, cut, "files");
    const runs = join(base, cut, "runs");
    const shown = join(base, cut, "shown");
    const path = join(root, work, file.id, file.name);
    const part = join(root, work, file.id + ".1.1");
    const moved = join(path, "..", "moved.gif");
    let journal = Journal.create(runs, work, { runId: work, files: [file] });
    const store = () => new SentFiles({ root, shown, journal: () => journal, ask: assert.fail });
    mkdirSync(join(root, work, file.id), { recursive: true });
    const copy = download(journal, file.id, part, path, () => checkTaskFiles(root));
    copy.append(bytes);
    copy.publish();
    copy.close();
    if (cut === "partial") renameSync(path, part);
    else if (cut === "published") linkSync(path, part);
    else {
      mkdirSync(shown);
      const links = ["first", "second"].map((thread) => join(shown, thread + "-" + file.id.slice(4) + ".gif"));
      for (const link of links) linkSync(path, link);
      renameSync(path, moved);
      if (cut === "shown") unlinkSync(moved);
      else {
        writeFileSync(path, bytes, { flag: "wx" });
        if (cut !== "linked") unlinkSync(links[0]);
        if (["last", "source", "cleared"].includes(cut)) unlinkSync(links[1]);
        if (["source", "cleared"].includes(cut)) unlinkSync(moved);
        if (cut === "cleared") store().reconcile(journal);
      }
    }
    journal = Journal.all(runs)[0];
    const again = store();
    again.reconcile(journal);
    if (cut === "source" || cut === "cleared") assert.throws(() => again.forget([file.id]));
    else again.forget([file.id]);
    assert.ok(!existsSync(part) && !existsSync(moved) && !journal.saved.localCopies);
    if (existsSync(shown)) assert.deepEqual(readdirSync(shown), []);
    if (["partial", "published", "shown"].includes(cut)) {
      assert.ok(!existsSync(path));
      again.forget([file.id]);
    } else {
      assert.deepEqual(readFileSync(path), bytes);
      assert.throws(() => again.forget([file.id]));
      assert.deepEqual(readFileSync(path), bytes);
    }
    assert.ok(!Journal.all(runs)[0].saved.localCopies);
  }
});

test("ordinary removal denies a late delivery and cached access even while unconfirmed", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "remy-late-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const work = "run_00000000-0000-4000-8000-000000000001";
  const file = { id: "fil_00000000-0000-4000-8000-000000000002", name: "a.gif", size: 6, type: "image/gif" };
  const root = join(base, "files");
  const path = join(root, work, file.id, file.name);
  const journal = Journal.create(join(base, "runs"), work, { runId: work, files: [file] });
  let request;
  const store = new SentFiles({ root, shown: join(base, "shown"), journal: () => journal, ask: (part) => { request = part; } });
  const bring = () => store.bring({ runId: work, work, files: [file], text: "", signal: new AbortController().signal });
  const first = bring();
  store.got({ ...request, data: "R0lGODlh" });
  assert.throws(() => store.forget([file.id]));
  assert.ok(!(await first).includes(path));
  assert.ok(!existsSync(path) && !journal.saved.localCopies);
  store.forget([file.id]);
  const second = bring();
  store.got({ ...request, data: "R0lGODlh" });
  const text = await second;
  assert.ok(text.includes(path));
  writeFileSync(path, "GIF87a");
  assert.throws(() => store.forget([file.id]));
  assert.ok(!journal.saved.localCopies);
  assert.deepEqual(store.attach("thread", text), []);
  assert.equal(readFileSync(path, "utf8"), "GIF87a");
});

test("ordinary removal cancels a cached check without blocking the next file", async (t) => {
  const { a, b, path, open, journal } = returning(t);
  const { store, bring } = open();
  const prior = await bring([a]);
  assert.ok(prior.includes(path));
  const pending = bring([a, b]);
  assert.throws(() => store.forget([a.id]));
  const text = await pending;
  assert.ok(text.includes("b.txt") && !text.includes(path));
  assert.deepEqual(store.attach("thread", prior), []);
  assert.equal(readFileSync(path, "utf8"), "GIF89a");
  assert.ok(!journal.saved.localCopies?.[a.id]);
});

test("ordinary removal waits for a readable, single-link record outside live runs", async (t) => {
  const { base, a, path, shown, open, journal } = returning(t);
  unlinkSync(path);
  await open().bring([a]);
  const runs = join(base, "runs");
  const record = join(runs, journal.runId, "run.json");
  const store = new SentFiles({ root: join(base, "files"), shown, journal: () => undefined, ask: assert.fail });
  const other = join(base, "other");
  linkSync(record, other);
  assert.throws(() => store.forget([a.id]));
  assert.equal(readFileSync(path, "utf8"), "GIF89a");
  assert.ok(JSON.parse(readFileSync(record, "utf8")).localCopies[a.id]);
  unlinkSync(other);
  store.forget([a.id]);
  assert.ok(!existsSync(path) && !Journal.all(runs)[0].saved.localCopies);
});
