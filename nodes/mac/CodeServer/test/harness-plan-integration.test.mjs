import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Harness } from "../src/harness/harness.ts";
import { combinePlanRevisions } from "../src/harness/planIntegration.ts";
import { fingerprint, git, plainRepo, write } from "./repos.mjs";

const head = (path) => git(path, "rev-parse", "HEAD");

async function fixture(t) {
  const root = realpathSync(mkdtempSync(join(process.env.REMY_TEST_TMPDIR ?? tmpdir(), "remy-pair-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = plainRepo(root);
  write(folder, { "src/a.txt": "0", "src/b.txt": "0", ".gitattributes": "*.txt merge=local\n" });
  git(folder, "add", ".");
  git(folder, "commit", "-qm", "Both changes needed");
  const start = head(folder);
  const harness = new Harness({ baseDir: join(root, "base"), worktrees: join(root, "worktrees"), path: process.env.PATH, log: () => {} });
  const { projectId } = await harness.handle("project.open", { path: folder });
  const [{ repository }] = await harness.offered([projectId]);

  async function open(threadId, base = start) {
    const plan = await harness.plan({ projectId, repository, pinned: true, base }, threadId);
    harness.begin(plan, { threadId, turnId: "turn-" + threadId, mode: "workspaceWrite", model: "m" });
    await harness.build(plan, new AbortController().signal, () => {});
    return plan.path;
  }

  async function finish(threadId, files, base) {
    const path = await open(threadId, base);
    write(path, files);
    git(path, "add", ".");
    git(path, "commit", "-qm", threadId, "--allow-empty");
    harness.update(threadId, { launched: true, ready: true, outcome: "completed" });
    const task = harness.task(threadId);
    const checkout = { threadId, turnId: task.turnId, ...await harness.checkout(threadId) };
    assert.equal(checkout.head, head(path));
    return { task, checkout };
  }
  const combine = (...builders) => combinePlanRevisions(harness.git, builders);
  return { folder, start, open, finish, combine, harness };
}

const assertion = [
  'const read = (name) => require("node:fs").readFileSync("src/" + name + ".txt", "utf8");',
  'const values = read("a") + read("b");',
  'console.log(values);',
  'require("node:assert/strict").equal(values, "11", "requires both fixes");',
].join("\n");

function check(t, path, revision, expected) {
  assert.equal(head(path), revision);
  const result = spawnSync(process.execPath, ["-e", assertion], { cwd: path, encoding: "utf8", env: {} });
  t.diagnostic(JSON.stringify({ revision, stdout: result.stdout.trim(), exit: result.status }));
  assert.equal(result.stdout, expected + "\n");
  assert.equal(result.status, expected === "11" ? 0 : 1);
  if (result.status) assert.match(result.stderr, /AssertionError.*requires both fixes/);
}

test("only the pinned two-parent tester passes, including after both branches move", async (t) => {
  const { folder, start, open, finish, combine, harness } = await fixture(t);
  const a = await finish("a", { "src/a.txt": "1" });
  const b = await finish("b", { "src/b.txt": "1" });
  check(t, folder, start, "00");
  check(t, a.task.path, a.checkout.head, "10");
  check(t, b.task.path, b.checkout.head, "01");
  const clean = [folder, a.task.path, b.task.path].map(fingerprint);
  const first = await combine(a, b);
  assert.deepEqual([folder, a.task.path, b.task.path].map(fingerprint), clean);
  assert.equal(first.folder, a.checkout.folder);
  assert.equal(first.start, start);
  assert.deepEqual(first.parents, [a, b].map(({ checkout: { threadId, turnId, head } }) => ({ threadId, turnId, head })));
  for (const { task, checkout } of [a, b]) {
    write(task.path, { "src/a.txt": "later", "src/b.txt": "later" });
    git(task.path, "commit", "-qam", "Later work");
    assert.notEqual(head(task.path), checkout.head);
  }
  write(folder, { "README.md": "staged" });
  git(folder, "add", "README.md");
  write(folder, { "README.md": "unstaged", "notes": "untracked" });
  git(folder, "config", "merge.local.driver", "false");
  git(folder, "config", "commit.gpgSign", "true");
  const paths = [folder, a.task.path, b.task.path];
  const before = paths.map(fingerprint);
  const refs = git(folder, "show-ref");
  assert.deepEqual(await combine(a, b), first);
  const reversed = await combine(b, a);
  assert.equal(git(folder, "show-ref"), refs);
  assert.equal(git(folder, "show", "-s", "--format=%P", reversed.commit), b.checkout.head + " " + a.checkout.head);
  assert.equal(git(folder, "show", "-s", "--format=%T", reversed.commit), git(folder, "show", "-s", "--format=%T", first.commit));
  const tester = await open("tester", first.commit);
  const { turnId, installs } = harness.task("tester");
  assert.equal(installs, false);
  harness.sending("tester", { turnId, messageId: "check", text: "Check" }, true);
  assert.equal(harness.needsPin(harness.task("tester"), turnId), true);
  await harness.verifyPin("tester", turnId);
  assert.equal(git(tester, "show", "-s", "--format=%P"), a.checkout.head + " " + b.checkout.head);
  check(t, tester, first.commit, "11");
  assert.deepEqual(paths.map(fingerprint), before);
});

test("the original successful tasks, their exact local objects and a single shared start are required", async (t) => {
  const { folder, finish, combine } = await fixture(t);
  const a = await finish("a", { "src/a.txt": "1" });
  const b = await finish("b", { "src/b.txt": "1" });
  const foreign = await fixture(t);
  const different = await foreign.finish("elsewhere", { "src/b.txt": "1" });
  const wrongTask = (fields) => ({ ...b, task: { ...b.task, ...fields } });
  const wrongReceipt = (fields) => ({ ...b, checkout: { ...b.checkout, ...fields } });
  for (const inputs of [
    [], [a], [a, a], [a, different], [a, b, b], [a, wrongTask({ outcome: "failed" })], [a, wrongTask({ outcome: "stopped" })],
    [a, wrongTask({ repository: "another" })], [a, wrongTask({ baseCommit: a.checkout.head })],
    [a, wrongReceipt({ threadId: "other" })], [a, wrongReceipt({ turnId: "other" })], [a, wrongReceipt({ folder: "another" })],
    ...[null, "main", b.checkout.head.slice(0, 8), a.checkout.head, "f".repeat(40), git(folder, "rev-parse", "HEAD^{tree}")].map((head) => [a, wrongReceipt({ head })]),
  ]) await assert.rejects(combine(...inputs), (error) => error.extra?.reason === "unknownBase");

  const earlier = git(folder, "rev-parse", "HEAD^");
  await assert.rejects(combine({ ...a, task: { ...a.task, baseCommit: earlier } }, wrongTask({ baseCommit: earlier })), (error) => error.extra?.reason === "unknownBase");
  git(folder, "replace", b.checkout.head, a.checkout.head);
  await assert.rejects(combine(a, b), (error) => error.extra?.reason === "unknownBase");
});

test("even identical overlapping edits are refused, as are empty, structural and incomplete inputs", async (t) => {
  const { folder, finish, combine } = await fixture(t);
  const a = await finish("a", { "src/a.txt": "1" });
  const refs = () => git(folder, "show-ref");
  for (const value of ["1", "2"]) {
    const other = await finish("other" + value, { "src/a.txt": value });
    const before = refs();
    await assert.rejects(combine(a, other), (error) => error.extra?.reason === "overlappingChanges");
    assert.equal(refs(), before);
  }
  for (const other of [await finish("empty", {}), await finish("added", { "new": "1" })]) {
    await assert.rejects(combine(a, other), (error) => error.extra?.reason === "unsupportedIntegration");
  }
  const b = await finish("b", { "src/b.txt": "2" });
  symlinkSync("a.txt", join(b.task.path, "src", "link"));
  git(b.task.path, "add", ".");
  git(b.task.path, "commit", "-qm", "Link");
  await assert.rejects(combine(a, { ...b, checkout: { ...b.checkout, head: head(b.task.path) } }), (error) => error.extra?.reason === "unsupportedIntegration");
  const blob = git(folder, "rev-parse", b.checkout.head + ":src/b.txt");
  rmSync(join(b.task.commonDir, "objects", blob.slice(0, 2), blob.slice(2)));
  await assert.rejects(combine(a, b), (error) => error.extra?.reason === "unknownBase");
});
