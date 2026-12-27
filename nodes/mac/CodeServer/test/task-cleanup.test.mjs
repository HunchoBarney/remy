import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SentFiles } from "../src/core/files.ts";
import { Journal } from "../src/core/journal.ts";
import { inspectCopy } from "../src/core/localCopies.ts";
import { own } from "../src/owner.ts";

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
