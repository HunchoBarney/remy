import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { Harness } from "../src/harness/harness.ts";
import { parseRemote } from "../src/harness/projects.ts";
import { findTools } from "../src/harness/tools.ts";
import { fingerprint, git, installPrograms, plainRepo, shapes, write } from "./repos.mjs";

const roots = [];
after(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })));
const scratch = () => {
  const root = realpathSync(mkdtempSync(join(process.env.REMY_TEST_TMPDIR ?? tmpdir(), "remy-repos-")));
  roots.push(root);
  return root;
};
const makeHarness = (root, logs = [], userHome = undefined) =>
  new Harness({ baseDir: join(root, "base"), worktrees: join(root, "worktrees"), userHome, path: process.env.PATH, log: (line) => logs.push(line) });

let made = 0;
const startTask = async (harness, projectId, { workspace = {}, prompt = "Fix the thing", commandId, waits } = {}) => {
  const plan = await harness.plan({ projectId, ...workspace }, prompt, undefined);
  const threadId = `thread-${++made}`;
  harness.begin(plan, { threadId, turnId: `turn-${made}`, ...(waits ? { prompt } : {}), commandId, mode: "workspaceWrite", model: "m", effort: undefined });
  const stages = [];
  await harness.build(plan, new AbortController().signal, (...stage) => stages.push(stage));
  return { plan, threadId, stages };
};
const refusal = async (promise) => {
  const error = await promise.then(() => assert.fail("expected a refusal"), (caught) => caught);
  assert.equal(typeof error.extra?.detail, "string", String(error.stack));
  return error.extra;
};

test("a dependent task checks out the finished worktree's commit even if the branch moves", async () => {
  const root = scratch();
  const folder = plainRepo(root);
  const harness = makeHarness(root);
  const { projectId } = await harness.handle("project.open", { path: folder });
  const [{ repository, folder: offered }] = await harness.offered([projectId]);
  const main = git(folder, "rev-parse", "HEAD");
  const builder = await startTask(harness, projectId, { workspace: { repository } });
  const { path } = builder.plan;
  write(path, { "src/a.txt": "fixed\n" });
  assert.equal((await harness.checkout(builder.threadId)).head, null);
  git(path, "add", "src/a.txt");
  assert.equal((await harness.checkout(builder.threadId)).head, null);
  git(path, "commit", "-qm", "Fix");
  const base = git(path, "rev-parse", "HEAD");
  assert.deepEqual(await harness.checkout(builder.threadId), { folder: offered.folder, head: base });
  write(path, { "new.txt": "not part of the commit" });
  assert.equal((await harness.checkout(builder.threadId)).head, null);
  git(path, "commit", "-qm", "Moved", "--allow-empty");
  assert.notEqual(git(path, "rev-parse", "HEAD"), base);
  git(folder, "update-ref", `refs/heads/${base}`, main);
  const workspace = { repository, pinned: true, base };
  const tester = await startTask(harness, projectId, { workspace });
  const { turnId } = harness.task(tester.threadId);
  harness.sending(tester.threadId, { turnId, messageId: "test", text: "Test" }, true);
  await harness.verifyPin(tester.threadId, turnId);
  assert.equal(harness.task(tester.threadId).installs, false);
  assert.equal(git(tester.plan.path, "rev-parse", "HEAD"), base);
  assert.equal(readFileSync(join(tester.plan.path, "src/a.txt"), "utf8").trim(), "fixed");
  assert.equal(existsSync(join(tester.plan.path, "new.txt")), false);
  assert.equal(git(folder, "rev-parse", "HEAD"), main);
  git(tester.plan.path, "commit", "-qm", "Wrong commit", "--allow-empty");
  await assert.rejects(harness.verifyPin(tester.threadId, turnId), /doesn't match/);
  const restarted = makeHarness(root);
  const { threadId } = tester;
  for (const retry of ["replay", "replay-again"]) {
    const [sent] = restarted.task(threadId).sent;
    const next = { turnId: retry, text: sent.text, messageId: sent.messageId, from: [...(sent.from ?? []), sent.turnId] };
    assert.equal(restarted.settle(threadId, [{ ...sent, next }], false), true);
    restarted.resumed(threadId, { ...next, prompt: next.text, mode: "workspaceWrite", model: "m" });
    restarted.sending(threadId, { turnId: retry, messageId: next.messageId, text: next.text }, true);
    await assert.rejects(restarted.verifyPin(threadId, retry), /doesn't match/);
    if (retry === "replay") {
      git(tester.plan.path, "update-ref", "HEAD", base);
      await restarted.verifyPin(threadId, retry);
      write(tester.plan.path, { "src/a.txt": "edited\n" });
    }
  }
  restarted.settle(threadId, restarted.task(threadId).sent, false);
  restarted.sending(threadId, { turnId: "later", messageId: "follow-up", text: "Continue" }, true);
  await restarted.verifyPin(threadId, "later");
  for (const change of [{ base: "f".repeat(40) }, { base: builder.plan.branch }, { repository: "another" }, { includeUncommitted: true }]) {
    await assert.rejects(harness.plan({ projectId, ...workspace, ...change }, "Test"), /earlier task/);
  }
});

describe("a task starts from every kind of repository and leaves the person's own copy alone", { concurrency: 4 }, () => {
  for (const [name, make] of Object.entries(shapes)) {
    test(name, async () => {
      const root = scratch();
      const folder = await make(root);
      const before = fingerprint(folder);
      const logs = [];
      const harness = makeHarness(root, logs);
      const project = await harness.handle("project.open", { path: folder });
      assert.deepEqual(fingerprint(folder), before, "opening changes nothing");
      const { plan, threadId, stages } = await startTask(harness, project.projectId);
      assert.deepEqual(stages.map(([stage, status]) => `${stage} ${status}`), ["worktree running", "worktree done"], logs.join("\n"));
      assert.deepEqual(fingerprint(folder), before, "starting changes nothing of his");
      assert.equal(git(plan.path, "rev-parse", "HEAD"), git(folder, "rev-parse", "HEAD"));
      assert.equal(git(plan.path, "symbolic-ref", "--short", "HEAD"), plan.branch);
      assert.match(plan.branch, /^remy\/fix-the-thing-[a-z]{4}$/);
      assert.equal(await harness.git.line(plan.path, ["status", "--porcelain", "--ignore-submodules=none"]), "", "the task starts clean");
      assert.equal(existsSync(join(root, "hook-ran")), false, "no hook ran");
      assert.doesNotMatch(JSON.stringify(project), /hunter2/);
      if (name === "Git LFS set up locally") assert.equal(readFileSync(join(plan.path, "big.bin"), "utf8"), "large file\n");
      if (name === "Git LFS files not downloaded") assert.match(stages[1][2], /1 large file isn't on this Mac/);
      if (name === "submodules checked out") assert.equal(readFileSync(join(plan.path, "vendor/library/README.md"), "utf8"), "hello\n");
      if (name === "submodules not checked out") assert.match(stages[1][2], /vendor\/library couldn't be copied/);
      if (name === "sparse checkout") assert.equal(existsSync(join(plan.path, "other")), false);
      await harness.abandon(threadId);
      assert.equal(existsSync(plan.path), false, "nothing ran, so nothing stays");
      assert.equal(git(folder, "for-each-ref", "refs/heads/remy"), "");
      assert.deepEqual(fingerprint(folder), before, "undoing changes nothing of his");
    });
  }
});

test("uncommitted work comes along exactly, and his folder, index and stash stay as they were", async () => {
  const root = scratch();
  const folder = plainRepo(root);
  write(folder, { "gone.txt": "x\n", "old name.txt": "a long enough file to be seen as renamed\n" });
  git(folder, "add", ".");
  git(folder, "commit", "-qm", "more");
  write(folder, { "src/a.txt": "stashed\n" });
  git(folder, "stash", "-q");
  write(folder, { "src/a.txt": "one\nstaged\nthree\n" });
  git(folder, "add", "src/a.txt");
  write(folder, { "src/a.txt": "one\nstaged\nand more\n", "new/untracked.txt": "new\n", ".env": "SECRET=1\n", "node_modules/x/i.js": "x" });
  git(folder, "rm", "-q", "--cached", "gone.txt");
  rmSync(join(folder, "gone.txt"));
  git(folder, "mv", "old name.txt", "new name.txt");
  const before = fingerprint(folder);
  const harness = makeHarness(root);
  const { projectId, dirty } = await harness.handle("project.open", { path: folder });
  assert.deepEqual(dirty, { staged: 3, unstaged: 1, untracked: 1 });
  const { plan, stages } = await startTask(harness, projectId, { workspace: { includeUncommitted: true } });
  assert.deepEqual(stages.at(-1).slice(0, 2), ["uncommitted", "done"]);
  assert.deepEqual(fingerprint(folder), before);
  assert.equal(readFileSync(join(plan.path, "src/a.txt"), "utf8"), "one\nstaged\nand more\n");
  assert.equal(readFileSync(join(plan.path, "new/untracked.txt"), "utf8"), "new\n");
  assert.equal(existsSync(join(plan.path, "gone.txt")), false);
  assert.equal(existsSync(join(plan.path, "old name.txt")), false);
  assert.ok(existsSync(join(plan.path, "new name.txt")));
  assert.equal(existsSync(join(plan.path, ".env")), false, "ignored files, where secrets live, stay behind");
  assert.equal(existsSync(join(plan.path, "node_modules")), false);
  assert.equal(git(plan.path, "rev-parse", "HEAD"), git(folder, "rev-parse", "HEAD"), "nothing was committed");
});

test("in a sparse checkout his uncommitted work comes along, and what he left out isn't deleted", async () => {
  const root = scratch();
  const folder = await shapes["sparse checkout"](root);
  write(folder, { "src/a.txt": "mine\n", "src/new.txt": "new\n" });
  const harness = makeHarness(root);
  const { projectId } = await harness.handle("project.open", { path: folder });
  const { plan, threadId } = await startTask(harness, projectId, { workspace: { includeUncommitted: true } });
  const status = (path) => git(path, "status", "--porcelain");
  assert.equal(status(plan.path), status(folder));
  assert.equal(existsSync(join(plan.path, "other")), false);
  await harness.abandon(threadId);
  assert.equal(existsSync(plan.path), false);
});

test("a staged submodule commit that isn't there is said", async () => {
  const root = scratch();
  const folder = await shapes["submodules checked out"](root);
  git(folder, "update-index", "--cacheinfo", `160000,${"1".repeat(40)},vendor/library`);
  const harness = makeHarness(root);
  const { projectId } = await harness.handle("project.open", { path: folder });
  const { plan, threadId, stages } = await startTask(harness, projectId, { workspace: { includeUncommitted: true } });
  assert.match(stages.at(-1)[2], /vendor\/library stayed at the last committed version/);
  assert.equal(readFileSync(join(plan.path, "vendor/library/README.md"), "utf8"), "hello\n");
  await harness.abandon(threadId);
  assert.equal(existsSync(plan.path), false);
});

test("a submodule he didn't touch refuses nothing, also when a sparse checkout leaves out what names it", async () => {
  const root = scratch();
  const folder = await shapes["submodules checked out"](root);
  git(folder, "sparse-checkout", "set", "--no-cone", "/src/");
  assert.equal(existsSync(join(folder, ".gitmodules")), false);
  write(folder, { "src/a.txt": "mine\n" });
  const harness = makeHarness(root);
  const { projectId } = await harness.handle("project.open", { path: folder });
  const { plan } = await startTask(harness, projectId, { workspace: { includeUncommitted: true } });
  assert.equal(readFileSync(join(plan.path, "src/a.txt"), "utf8"), "mine\n");
  assert.equal(git(plan.path, "status", "--porcelain"), " M src/a.txt");
});

test("a repository inside his that he added, removed or replaced doesn't come along", async () => {
  const removed = (folder) => git(folder, "rm", "-q", "vendor/library");
  for (const change of [
    (folder, root) => git(folder, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", join(root, "library"), "vendor/another"),
    (folder) => plainRepo(folder, "vendor/another"),
    (folder) => (mkdirSync(join(folder, "vendor/another")), git(join(folder, "vendor/another"), "init", "-q")),
    (folder) => {
      write(folder, { "vendor/another/old.txt": "old\n" });
      git(folder, "add", ".");
      git(folder, "commit", "-qm", "old");
      rmSync(join(folder, "vendor/another"), { recursive: true });
      plainRepo(folder, "vendor/another");
    },
    removed,
    (folder) => git(folder, "rm", "-q", "--cached", "vendor/library"),
    (folder) => rmSync(join(folder, "vendor/library"), { recursive: true }),
    (folder) => (rmSync(join(folder, "vendor/library"), { recursive: true }), write(folder, { "vendor/library": "his\n" })),
    (folder, root) => (removed(folder), git(folder, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", "--name", "other", plainRepo(root, "different"), "vendor/library")),
    (folder) => (removed(folder), write(folder, { "vendor/library/own.txt": "his\n" }), git(folder, "add", ".")),
    (folder) => (removed(folder), write(folder, { "vendor/library": "his\n" }), git(folder, "add", ".")),
  ]) {
    const root = scratch();
    const folder = await shapes["submodules checked out"](root);
    change(folder, root);
    const before = fingerprint(folder);
    const harness = makeHarness(root);
    const { projectId } = await harness.handle("project.open", { path: folder });
    const refused = await refusal(startTask(harness, projectId, { workspace: { includeUncommitted: true } }));
    assert.equal(refused.reason, "uncommittedSubmodule");
    assert.match(refused.detail, /vendor\/(library|another)/);
    assert.deepEqual(fingerprint(folder), before);
  }
});

test("what his own Git ignores, wherever he says so, never comes along", async () => {
  for (const [settings, file] of [["", ".config/git/ignore"], ["[core]\n\texcludesFile = ~/my ignores\n", "my ignores"]]) {
    const root = scratch();
    const home = join(root, "home");
    write(home, { ".gitconfig": settings, [file]: "private.key\n" });
    const folder = plainRepo(root);
    write(folder, { "private.key": "SECRET\n", "sub/private.key": "SECRET\n", "new.txt": "new\n" });
    const harness = makeHarness(root, [], home);
    const { projectId, dirty } = await harness.handle("project.open", { path: folder });
    assert.equal(dirty.untracked, 1);
    const { plan } = await startTask(harness, projectId, { workspace: { includeUncommitted: true } });
    assert.deepEqual([existsSync(join(plan.path, "new.txt")), existsSync(join(plan.path, "private.key")), existsSync(join(plan.path, "sub"))], [true, false, false]);
    assert.equal(spawnSync("git", ["-C", folder, "cat-file", "-e", git(folder, "hash-object", "private.key")]).status, 1, "its contents aren't stored either");
  }
});

test("a file that needs a program to be stored safely doesn't come along", async () => {
  const root = scratch();
  const folder = await shapes["programs its files go through"](root);
  const harness = makeHarness(root);
  const { projectId, warnings } = await harness.handle("project.open", { path: folder });
  assert.deepEqual(warnings.map(({ reason }) => reason), ["filters"]);
  write(folder, { "secret.a": "readable\n" });
  assert.equal((await refusal(startTask(harness, projectId, { workspace: { includeUncommitted: true } }))).reason, "uncommittedFiltered");
  assert.equal(existsSync(join(root, "hook-ran")), false);
});

test("copying uncommitted work doesn't start what a submodule's own settings name", async () => {
  const root = scratch();
  const folder = await shapes["submodules checked out"](root);
  const library = join(folder, "vendor/library");
  installPrograms(root, library);
  write(library, { ".gitattributes": "* filter=plain\n" });
  git(folder, "config", "-f", ".gitmodules", `submodule.${git(folder, "config", "-f", ".gitmodules", "--name-only", "--get-regexp", "path").split(".")[1]}.ignore`, "none");
  write(library, { "README.md": "changed\n" });
  write(folder, { "new.txt": "new\n" });
  rmSync(join(root, "hook-ran"), { force: true });
  const harness = makeHarness(root);
  const { projectId } = await harness.handle("project.open", { path: folder });
  const { plan } = await startTask(harness, projectId, { workspace: { includeUncommitted: true } });
  assert.equal(existsSync(join(root, "hook-ran")), false);
  assert.ok(existsSync(join(plan.path, "new.txt")));
});

test("settings added after a project was opened are switched off too", async () => {
  const root = scratch();
  const folder = plainRepo(root);
  write(folder, { ".gitattributes": "*.a filter=plain\n", "x.a": "stored\n" });
  git(folder, "add", ".");
  git(folder, "commit", "-qm", "attributes");
  const harness = makeHarness(root);
  const { projectId } = await harness.handle("project.open", { path: folder });
  installPrograms(root, folder);
  const { plan } = await startTask(harness, projectId);
  assert.equal(readFileSync(join(plan.path, "x.a"), "utf8"), "stored\n");
  assert.equal(existsSync(join(root, "hook-ran")), false);
});

test("uncommitted work is refused when it can't come along whole", async () => {
  const root = scratch();
  const folder = plainRepo(root);
  git(folder, "branch", "older");
  write(folder, { "b.txt": "b\n" });
  git(folder, "add", ".");
  git(folder, "commit", "-qm", "second");
  const harness = makeHarness(root);
  const { projectId } = await harness.handle("project.open", { path: folder });
  assert.equal((await refusal(startTask(harness, projectId, { workspace: { base: "older", includeUncommitted: true } }))).reason, "uncommittedNeedsCurrent");
  const { stages } = await startTask(harness, projectId, { workspace: { includeUncommitted: true } });
  assert.deepEqual(stages.at(-1).slice(0, 2), ["uncommitted", "skipped"]);
});

test("a task survives a branch switch, new commits and a dependency install in either folder", async () => {
  const root = scratch();
  const folder = plainRepo(root);
  const harness = makeHarness(root);
  const { projectId } = await harness.handle("project.open", { path: folder });
  const { plan, threadId } = await startTask(harness, projectId);
  harness.update(threadId, { launched: true });
  write(plan.path, { "node_modules/.bin/x": "x", "src/a.txt": "task\n" });
  git(folder, "checkout", "-qb", "elsewhere");
  git(folder, "commit", "-q", "--allow-empty", "-m", "mine");
  git(folder, "gc", "-q", "--prune=now");
  assert.equal(harness.folder(harness.task(threadId)), plan.path);
  assert.equal((await harness.handle("project.open", { path: folder })).projectId, projectId, "the same project after a branch switch");
  assert.equal(git(plan.path, "status", "--porcelain"), " M src/a.txt");
});

test("every worktree of one repository is the same project", async () => {
  const root = scratch();
  const folder = plainRepo(root);
  git(folder, "worktree", "add", "-q", join(root, "second"));
  const harness = makeHarness(root);
  const first = await harness.handle("project.open", { path: folder });
  const second = await harness.handle("project.open", { path: join(root, "second") });
  assert.equal(first.projectId, second.projectId);
  assert.equal(first.linkedWorktree, false);
  assert.equal(second.linkedWorktree, true);
  assert.equal(second.name, "repo");
});

test("many tasks start at once in one repository", async () => {
  const root = scratch();
  const folder = plainRepo(root);
  const harness = makeHarness(root);
  const { projectId } = await harness.handle("project.open", { path: folder });
  const before = fingerprint(folder);
  const tasks = await Promise.all(Array.from({ length: 12 }, () => startTask(harness, projectId)));
  assert.equal(new Set(tasks.map(({ plan }) => plan.path)).size, 12);
  assert.equal(git(folder, "worktree", "list").split("\n").length, 13);
  assert.deepEqual(fingerprint(folder), before);
});

test("folders that can't be used say why", async () => {
  const root = scratch();
  const harness = makeHarness(root);
  const open = (path) => refusal(harness.handle("project.open", { path }));
  assert.equal((await open(join(root, "missing"))).reason, "notFound");
  assert.equal((await open("relative")).reason, "notFound");
  write(root, { "file.txt": "x" });
  assert.equal((await open(join(root, "file.txt"))).reason, "notFolder");
  mkdirSync(join(root, "empty"));
  assert.deepEqual((await open(join(root, "empty"))).repositories, []);
  mkdirSync(join(root, "projects/group"), { recursive: true });
  const [one, two] = [plainRepo(join(root, "projects"), "one"), plainRepo(join(root, "projects/group"), "two")];
  const parent = await open(join(root, "projects"));
  assert.equal(parent.reason, "notRepository");
  assert.deepEqual(parent.repositories, [two, one].sort());
  git(root, "init", "-q", "fresh");
  assert.equal((await open(join(root, "fresh"))).reason, "noCommits");
  git(root, "clone", "-q", "--bare", one, "bare.git");
  assert.equal((await open(join(root, "bare.git"))).reason, "bareRepository");
  writeFileSync(join(one, ".git/config"), "[broken\n");
  assert.equal((await open(one)).reason, "unreadableRepository");
  const good = await harness.handle("project.open", { path: two });
  const { plan } = await startTask(harness, good.projectId);
  assert.equal((await open(plan.path)).reason, "taskWorktree");
  assert.equal((await refusal(startTask(harness, "repo-unknown"))).reason, "projectClosed");
  for (const base of ["nope", "--upload-pack=x", "main..side"]) assert.equal((await refusal(startTask(harness, good.projectId, { workspace: { base } }))).reason, "unknownBase");
});

test("a task starts from a named branch, a remote branch, a tag or a commit", async () => {
  const root = scratch();
  const folder = shapes["ordinary clone"](root);
  git(folder, "tag", "v1", "HEAD~1");
  git(folder, "branch", "older", "HEAD~1");
  git(folder, "commit", "-q", "--allow-empty", "-m", "local only");
  const harness = makeHarness(root);
  const { projectId, defaultBranch } = await harness.handle("project.open", { path: folder });
  assert.equal(defaultBranch, "main");
  const from = async (workspace) => git((await startTask(harness, projectId, { workspace })).plan.path, "rev-parse", "HEAD");
  assert.equal(await from({ base: "older" }), git(folder, "rev-parse", "older"));
  assert.equal(await from({ base: "v1" }), git(folder, "rev-parse", "v1"));
  assert.equal(await from({ base: "origin/main" }), git(folder, "rev-parse", "origin/main"));
  assert.equal(await from({ startFromOrigin: true }), git(folder, "rev-parse", "origin/main"));
  assert.equal(await from({}), git(folder, "rev-parse", "HEAD"));
  const { branches } = await harness.handle("project.branches", { projectId, query: "MAIN" });
  assert.deepEqual(branches, [
    { name: "main", remote: false, current: true, default: true },
    { name: "origin/main", remote: true, current: false, default: false },
  ]);
});

test("a helper that died while preparing a task undoes it, and the same command starts afresh", async () => {
  const root = scratch();
  const folder = plainRepo(root);
  const before = fingerprint(folder);
  const first = makeHarness(root);
  const { projectId } = await first.handle("project.open", { path: folder });
  const lost = await startTask(first, projectId, { commandId: "press-1" });
  const kept = await startTask(first, projectId, { commandId: "press-2" });
  first.update(kept.threadId, { launched: true });
  write(kept.plan.path, { "work.txt": "the agent's\n" });

  const second = makeHarness(root);
  let ran = 0;
  assert.deepEqual((await second.once("press-1", () => ({ result: { again: ++ran } }))).result, { again: 1 });
  assert.equal(existsSync(lost.plan.path), false);
  assert.deepEqual(readFileSync(join(kept.plan.path, "work.txt"), "utf8"), "the agent's\n");
  assert.deepEqual((await second.once("press-2", () => assert.fail("runs once"))).result, { turnId: second.task(kept.threadId).turnId, threadId: kept.threadId });
  assert.deepEqual(git(folder, "for-each-ref", "--format=%(refname:short)", "refs/heads/remy"), kept.plan.branch);
  assert.deepEqual(fingerprint(folder), before);
  const { threads } = await second.threads({}, () => undefined);
  assert.deepEqual(threads.map(({ threadId, status, workspaceMissing }) => ({ threadId, status, workspaceMissing })), [{ threadId: kept.threadId, status: "stopped", workspaceMissing: false }]);
});

test("a task whose helper died while making its folder is made again, with the changes he had then", async () => {
  const root = scratch();
  const folder = plainRepo(root);
  write(folder, { "mine.txt": "then\n" });
  const first = makeHarness(root);
  const { projectId } = await first.handle("project.open", { path: folder });
  const { plan, threadId } = await startTask(first, projectId, { workspace: { includeUncommitted: true }, waits: true, commandId: "press" });
  write(folder, { "mine.txt": "now\n" });
  const before = fingerprint(folder);

  const second = makeHarness(root);
  const { threads } = await second.threads({}, () => undefined);
  assert.deepEqual(threads.map(({ status, queue, workspaceMissing }) => ({ status, queue, workspaceMissing })), [
    { status: "queued", queue: [{ turnId: second.task(threadId).turnId, text: "Fix the thing" }], workspaceMissing: false },
  ]);
  assert.equal(existsSync(plan.path), false, "the half-made folder is gone");
  assert.equal((await second.once("press", () => assert.fail("runs once"))).result.threadId, threadId);
  const stages = [];
  await second.build(second.unmade(second.task(threadId)), new AbortController().signal, (...stage) => stages.push(stage.join(" ")));
  assert.deepEqual(stages, ["worktree running", "worktree done ", "uncommitted running", "uncommitted done "]);
  assert.equal(readFileSync(join(second.task(threadId).path, "mine.txt"), "utf8"), "then\n");
  second.update(threadId, { ready: true });
  assert.equal(second.unmade(second.task(threadId)), undefined);
  assert.deepEqual(fingerprint(folder), before);
});

test("a task is made in the project it was started in, though his folder holds another one by now", async () => {
  const root = scratch();
  const first = plainRepo(root);
  const folder = join(root, "picked");
  git(first, "worktree", "add", "-q", "-b", "picked", folder);
  const before = makeHarness(root);
  const { projectId } = await before.handle("project.open", { path: folder });
  for (const [threadId, includeUncommitted] of [["plain", false], ["with his changes", true]]) {
    const plan = await before.plan({ projectId, includeUncommitted }, "Go", undefined);
    before.begin(plan, { threadId, turnId: `turn ${threadId}`, prompt: "Go", commandId: undefined, mode: "readOnly", model: "m", effort: undefined });
  }
  git(first, "worktree", "move", folder, join(root, "his"));
  git(root, "clone", "-q", first, folder);
  write(folder, { "mine.txt": "another project's\n" });
  const another = fingerprint(folder);

  const later = makeHarness(root);
  await later.threads({}, () => undefined);
  await assert.rejects(later.stillThere(later.unmade(later.task("with his changes"))), (error) => error.extra.reason === "notFound");
  await later.build(await later.stillThere(later.unmade(later.task("plain"))), new AbortController().signal, () => {});
  const { path, branch } = later.task("plain");
  assert.equal(git(path, "rev-parse", "--path-format=absolute", "--git-common-dir"), join(realpathSync(first), ".git"));
  assert.equal(git(first, "branch", "--list", "--format=%(refname:short)", branch), branch);
  assert.equal(readFileSync(join(path, "src/a.txt"), "utf8"), readFileSync(join(first, "src/a.txt"), "utf8"));
  assert.deepEqual(fingerprint(folder), another);
});

test("changes a helper died before copying are taken when the folder is made again, and that is said", async () => {
  const root = scratch();
  const folder = plainRepo(root);
  const first = makeHarness(root);
  const { projectId } = await first.handle("project.open", { path: folder });
  const plan = await first.plan({ projectId, includeUncommitted: true }, "Go", undefined);
  first.begin(plan, { threadId: "early", turnId: "t", prompt: "Go", commandId: undefined, mode: "readOnly", model: "m", effort: undefined });
  write(folder, { "mine.txt": "now\n" });
  const second = makeHarness(root);
  await second.threads({}, () => undefined);
  const stages = [];
  await second.build(second.unmade(second.task("early")), new AbortController().signal, (...stage) => stages.push(stage));
  assert.match(stages.at(-1)[2], /as they were when it opened again/);
  assert.equal(readFileSync(join(second.task("early").path, "mine.txt"), "utf8"), "now\n");
});

test("a task he stopped before a crash is gone, and its start stays answered", async () => {
  const root = scratch();
  const folder = plainRepo(root);
  const first = makeHarness(root);
  const { projectId } = await first.handle("project.open", { path: folder });
  const { threadId } = await startTask(first, projectId, { waits: true, commandId: "press" });
  const { turnId } = first.task(threadId);
  first.unqueue(threadId, turnId);
  for (const list of [false, true]) {
    const next = makeHarness(root);
    if (list) assert.deepEqual((await next.threads({}, () => undefined)).threads, []);
    assert.deepEqual((await next.once("press", () => assert.fail("ran again"))).result, { turnId, threadId });
  }
});

for (const [name, change] of Object.entries({
  "holds someone's file": (path) => write(path, { "theirs.txt": "kept\n" }),
  "has a file that is shorter": (path) => write(path, { "src/a.txt": "one\n" }),
  "has a file that is empty": (path) => write(path, { "README.md": "" }),
  "is one Git may still be writing in": (path) => write(git(path, "rev-parse", "--absolute-git-dir"), { "index.lock": "" }),
  "was replaced by his own": (path) => (git(path, "worktree", "remove", "--force", path), git(join(path, "../../../repo"), "worktree", "add", "-q", "-b", "his", path), write(path, { "src/a.txt": "one\n" })),
})) {
  test(`a task goes on in another folder when its half-made one ${name}`, async () => {
    const root = scratch();
    const folder = plainRepo(root);
    const first = makeHarness(root);
    const { projectId } = await first.handle("project.open", { path: folder });
    const { plan, threadId } = await startTask(first, projectId, { waits: true });
    change(plan.path);
    const before = fingerprint(plan.path);
    const second = makeHarness(root);
    const { threads: [task] } = await second.threads({}, () => undefined);
    assert.deepEqual([task.status, task.queue.map(({ text }) => text), task.workspaceMissing], ["queued", ["Fix the thing"], false]);
    assert.deepEqual(fingerprint(plan.path), before);
    assert.notEqual(task.path, plan.path);
    assert.notEqual(task.branch, plan.branch);
    await second.build(second.unmade(second.task(threadId)), new AbortController().signal, () => {});
    second.update(threadId, { ready: true });
    assert.equal(git(task.path, "status", "--porcelain"), "");
    await makeHarness(root).threads({}, () => undefined);
    assert.deepEqual([fingerprint(plan.path), existsSync(task.path)], [before, true]);
  });
}

test("a stop while a later helper is still looking counts", async () => {
  for (const change of [() => {}, (path) => write(path, { "theirs.txt": "kept\n" })]) {
    const root = scratch();
    const folder = plainRepo(root);
    const first = makeHarness(root);
    const { projectId } = await first.handle("project.open", { path: folder });
    const { plan, threadId } = await startTask(first, projectId, { waits: true, commandId: "press" });
    change(plan.path);
    const second = makeHarness(root);
    const { turnId } = second.task(threadId);
    const listing = second.threads({}, () => undefined);
    await new Promise((done) => setTimeout(done, 5));
    assert.equal(second.unqueue(threadId, turnId), true);
    const { threads } = await listing;
    assert.deepEqual(threads.map(({ status, queue }) => [status, queue]), existsSync(plan.path) ? [["stopped", undefined]] : []);
    assert.deepEqual((await second.once("press", () => assert.fail("ran again"))).result, { turnId, threadId });
  }
});

for (const [name, change] of Object.entries({
  "one he deleted a file in": (path) => rmSync(join(path, "README.md")),
  "one he made there himself, on the same branch": (path, folder, branch) => (git(folder, "worktree", "remove", "--force", path), git(folder, "worktree", "add", "-q", path, branch)),
  "one he locked": (path, folder) => void git(folder, "worktree", "lock", path),
  "one he moved": (path, folder) => (git(folder, "worktree", "move", path, `${path}-his`), `${path}-his`),
})) {
  test(`a half-made folder left behind stays when it is ${name}`, async () => {
    const root = scratch();
    const folder = plainRepo(root);
    const first = makeHarness(root);
    const { projectId } = await first.handle("project.open", { path: folder });
    const { plan, threadId } = await startTask(first, projectId, { waits: true });
    const lock = join(git(plan.path, "rev-parse", "--absolute-git-dir"), "index.lock");
    writeFileSync(lock, "");
    const second = makeHarness(root);
    await second.threads({}, () => undefined);
    rmSync(lock);
    const now = change(plan.path, folder, plan.branch) || plan.path;
    const before = fingerprint(now);
    await makeHarness(root).threads({}, () => undefined);
    assert.deepEqual(fingerprint(now), before);
    assert.equal(git(now, "rev-parse", "--abbrev-ref", "HEAD"), plan.branch);
    assert.equal(git(now, "rev-parse", "HEAD"), git(folder, "rev-parse", "HEAD"));
    assert.equal(makeHarness(root).task(threadId).left.length, 1);
  });
}

test("a folder a helper died in before it noted whose it is goes, unless he put something there", async () => {
  for (const [change, gone] of [[() => {}, true], [(path) => write(path, { "theirs.txt": "kept\n" }), false], [(path) => void git(path, "read-tree", "HEAD"), false], [(path) => (git(path, "config", "extensions.worktreeConfig", "true"), git(path, "config", "--worktree", "user.name", "his")), false],
    [(path) => void git(path, "update-ref", "refs/worktree/saved", git(path, "commit-tree", "-m", "his", "HEAD^{tree}")), false], [(path) => (git(path, "update-ref", "HEAD", git(path, "commit-tree", "-p", "HEAD", "-m", "his", "HEAD^{tree}")), git(path, "update-ref", "HEAD", "HEAD^")), false], [(path) => void git(path, "worktree", "lock", path), false]]) {
    const root = scratch();
    const folder = plainRepo(root);
    const first = makeHarness(root);
    const { projectId } = await first.handle("project.open", { path: folder });
    const plan = await first.plan({ projectId }, "Go", undefined);
    first.begin(plan, { threadId: "early", turnId: "t", prompt: "Go", commandId: undefined, mode: "readOnly", model: "m", effort: undefined });
    mkdirSync(dirname(plan.path), { recursive: true });
    git(folder, "worktree", "add", "-q", "--no-checkout", "-b", plan.branch, plan.path);
    change(plan.path);
    const second = makeHarness(root);
    await second.threads({}, () => undefined);
    assert.deepEqual([existsSync(plan.path), git(folder, "for-each-ref", `refs/heads/${plan.branch}`) === ""], [!gone, gone]);
    assert.notEqual(second.task("early").path, plan.path);
  }
});

test("a folder Git was still writing in is undone by a later helper once Git is done", async () => {
  const root = scratch();
  const folder = plainRepo(root);
  const first = makeHarness(root);
  const { projectId } = await first.handle("project.open", { path: folder });
  const { plan, threadId } = await startTask(first, projectId, { waits: true });
  const lock = join(git(plan.path, "rev-parse", "--absolute-git-dir"), "index.lock");
  writeFileSync(lock, "");
  const second = makeHarness(root);
  await second.threads({}, () => undefined);
  assert.equal(second.task(threadId).left.length, 1);
  rmSync(lock);
  const third = makeHarness(root);
  await third.threads({}, () => undefined);
  assert.deepEqual([existsSync(plan.path), third.task(threadId).left], [false, []]);
  assert.equal(git(folder, "for-each-ref", `refs/heads/${plan.branch}`), "");
});

test("a stop in the middle of a large checkout leaves nothing behind", async () => {
  const root = scratch();
  const folder = plainRepo(root);
  write(folder, Object.fromEntries(Array.from({ length: 200 }, (_, n) => [`large-${n}.txt`, `${n} ${"x".repeat(200_000)}\n`])));
  git(folder, "add", ".");
  git(folder, "commit", "-qm", "large");
  const harness = makeHarness(root);
  const { projectId } = await harness.handle("project.open", { path: folder });
  const plan = await harness.plan({ projectId }, "Stop me", undefined);
  harness.begin(plan, { threadId: "stopped", turnId: "t", commandId: undefined, mode: "readOnly", model: "m", effort: undefined });
  const abort = new AbortController();
  const building = harness.build(plan, abort.signal, () => {});
  building.catch(() => {});
  while (!existsSync(plan.path) || readdirSync(plan.path).length < 20) await new Promise((done) => setTimeout(done, 1));
  abort.abort();
  await assert.rejects(building);
  await harness.abandon("stopped");
  assert.deepEqual([existsSync(plan.path), harness.task("stopped"), git(folder, "for-each-ref", "refs/heads/remy")], [false, undefined, ""]);
});

test("a repeated command runs once, a failed one may run again, and neither is forgotten by a restart", async () => {
  const root = scratch();
  const harness = makeHarness(root);
  let ran = 0;
  const slow = async () => {
    await new Promise((done) => setTimeout(done, 50));
    return { result: { ran: ++ran } };
  };
  const [a, b] = await Promise.all([harness.once("same", slow), harness.once("same", slow)]);
  assert.deepEqual([a.result, b.result], [{ ran: 1 }, { ran: 1 }]);
  await assert.rejects(harness.once("fails", () => Promise.reject(new Error("no"))), /no/);
  assert.deepEqual((await harness.once("fails", slow)).result, { ran: 2 });
  assert.deepEqual((await makeHarness(root).once("same", slow)).result, { ran: 1 });
  await assert.rejects(harness.once("", slow), { code: "invalid" });
});

test("a repeated start is told its own first turn, also after a follow-up and a restart", async () => {
  const root = scratch();
  const folder = plainRepo(root);
  const harness = makeHarness(root);
  const { projectId } = await harness.handle("project.open", { path: folder });
  const { threadId } = await startTask(harness, projectId, { commandId: "start" });
  harness.update(threadId, { launched: true });
  const first = harness.task(threadId).turnId;
  harness.resumed(threadId, { turnId: "follow-up", mode: "readOnly", model: "m", effort: undefined });
  for (const helper of [harness, makeHarness(root)]) {
    assert.deepEqual((await helper.once("start", () => assert.fail("ran again"))).result, { turnId: first, threadId });
  }
});

test("stopping while a worktree is made leaves nothing behind", async () => {
  const root = scratch();
  const folder = plainRepo(root);
  const before = fingerprint(folder);
  const harness = makeHarness(root);
  const { projectId } = await harness.handle("project.open", { path: folder });
  const plan = await harness.plan({ projectId }, "Stop me", undefined);
  harness.begin(plan, { threadId: "stopped", turnId: "t", commandId: undefined, mode: "readOnly", model: "m", effort: undefined });
  const abort = new AbortController();
  const stages = [];
  const building = harness.build(plan, abort.signal, (...stage) => stages.push(stage));
  abort.abort();
  await assert.rejects(building);
  assert.deepEqual(stages.at(-1), ["worktree", "failed", "Stopped."]);
  await harness.abandon("stopped");
  assert.equal(existsSync(plan.path), false);
  assert.equal(git(folder, "for-each-ref", "refs/heads/remy"), "");
  assert.equal(git(folder, "worktree", "list").split("\n").length, 1);
  assert.deepEqual(fingerprint(folder), before);
});

test("undoing, removing and restoring a task leave another worktree alone, even one whose disk is away", async () => {
  const root = scratch();
  const folder = plainRepo(root);
  const other = join(root, "other");
  git(folder, "worktree", "add", "-q", "-b", "other", other);
  write(other, { "src/a.txt": "one\nstaged draft\n" });
  git(other, "add", ".");
  write(other, { "src/a.txt": "one\nlater\n" });
  const harness = makeHarness(root);
  const { projectId } = await harness.handle("project.open", { path: folder });
  const undone = await startTask(harness, projectId);
  const { threadId } = await startTask(harness, projectId);
  harness.update(threadId, { launched: true });
  renameSync(other, join(root, "away"));
  await harness.abandon(undone.threadId);
  assert.deepEqual(await harness.handle("workspace.remove", { threadId }), { removed: true, branchDeleted: true });
  await harness.handle("workspace.restore", { threadId });
  const { path } = harness.task(threadId);
  rmSync(path, { recursive: true });
  await harness.handle("workspace.restore", { threadId });
  rmSync(path, { recursive: true });
  await harness.handle("workspace.remove", { threadId });
  renameSync(join(root, "away"), other);
  assert.equal(git(other, "show", ":src/a.txt"), "one\nstaged draft");
  assert.equal(git(folder, "worktree", "list").split("\n").length, 2);
});

describe("a task that never ran is undone only when its folder holds nothing else", () => {
  const theirs = {
    "a new file": (path) => write(path, { "note.txt": "mine\n" }),
    "an ignored file": (path) => write(path, { ".env": "SECRET=1\n" }),
    "an edit": (path) => write(path, { "src/a.txt": "mine\n" }),
    "an edit to a copied change": (path) => write(path, { "draft.txt": "mine\n" }),
    "a staged draft alone": (path) => {
      write(path, { "src/b.txt": "staged only\n" });
      git(path, "add", "src/b.txt");
      rmSync(join(path, "src/b.txt"));
    },
    "a staged draft under the copied text": (path) => {
      write(path, { "src/a.txt": "staged only\n" });
      git(path, "add", "src/a.txt");
      write(path, { "src/a.txt": "his draft\n" });
    },
    "a file taken out of the index": (path) => git(path, "rm", "-q", "--cached", "src/a.txt"),
    "a commit": (path) => git(path, "commit", "-q", "--allow-empty", "-m", "mine"),
    "another branch": (path) => git(path, "switch", "-qc", "mine"),
  };
  const setUp = async () => {
    const root = scratch();
    const folder = plainRepo(root);
    write(folder, { "src/a.txt": "his draft\n", "draft.txt": "his\n" });
    const first = makeHarness(root);
    const { projectId } = await first.handle("project.open", { path: folder });
    return { root, folder, ...(await startTask(first, projectId, { workspace: { includeUncommitted: true }, commandId: "press" })) };
  };
  for (const [name, change] of Object.entries(theirs)) {
    test(`${name} keeps it`, async () => {
      const { root, folder, plan, threadId } = await setUp();
      change(plan.path);
      const before = fingerprint(plan.path);
      const second = makeHarness(root);
      const { threads } = await second.threads({}, () => undefined, () => false);
      assert.deepEqual(threads.map((thread) => [thread.threadId, thread.status, thread.workspaceMissing]), [[threadId, "stopped", false]]);
      assert.deepEqual(fingerprint(plan.path), before);
      assert.equal(git(folder, "for-each-ref", "refs/heads/remy") === "", false);
      assert.equal((await second.handle("workspace.remove", { threadId })).removed, false);
    });
  }
  test("only copies of his own work go", async () => {
    const { root, folder, plan } = await setUp();
    rmSync(join(plan.path, "draft.txt"));
    git(folder, "show", "HEAD:src/a.txt");
    write(plan.path, { "src/a.txt": `${git(folder, "show", "HEAD:src/a.txt")}\n` });
    assert.deepEqual((await makeHarness(root).threads({}, () => undefined, () => false)).threads, []);
    assert.equal(existsSync(plan.path), false);
    assert.equal(git(folder, "for-each-ref", "refs/heads/remy"), "");
  });
});

test("uncommitted work isn't copied from a folder that moved to another commit meanwhile", async () => {
  const root = scratch();
  const folder = plainRepo(root);
  const harness = makeHarness(root);
  const { projectId } = await harness.handle("project.open", { path: folder });
  write(folder, { "draft.txt": "his\n" });
  const plan = await harness.plan({ projectId, includeUncommitted: true }, "x", undefined);
  git(folder, "switch", "-qc", "elsewhere");
  write(folder, { "src/a.txt": "committed elsewhere\n" });
  git(folder, "commit", "-qam", "elsewhere");
  harness.begin(plan, { threadId: "moved", turnId: "t", commandId: undefined, mode: "readOnly", model: "m", effort: undefined });
  const stages = [];
  await assert.rejects(harness.build(plan, new AbortController().signal, (...stage) => stages.push(stage)));
  assert.match(stages.at(-1).join(" "), /failed Your folder moved to another commit/);
});

test("a task from the remote never starts from a local branch of the same name", async () => {
  const root = scratch();
  const folder = shapes["ordinary clone"](root);
  git(folder, "branch", "origin/main", "HEAD~1");
  git(folder, "branch", "only-here");
  const harness = makeHarness(root);
  const { projectId } = await harness.handle("project.open", { path: folder });
  for (const base of [undefined, "main", "origin/main"]) {
    const plan = await harness.plan({ projectId, startFromOrigin: true, ...(base ? { base } : {}) }, "x", undefined);
    assert.equal(plan.baseCommit, git(folder, "rev-parse", "refs/remotes/origin/main"));
  }
  assert.equal((await refusal(harness.plan({ projectId, startFromOrigin: true, base: "only-here" }, "x", undefined))).reason, "unknownBase");
});

test("a start that was stopped isn't started again by a repeat", async () => {
  const root = scratch();
  const folder = plainRepo(root);
  const harness = makeHarness(root);
  const { projectId } = await harness.handle("project.open", { path: folder });
  const { threadId } = await startTask(harness, projectId, { commandId: "press" });
  const { turnId } = harness.task(threadId);
  await harness.abandon(threadId);
  for (const helper of [harness, makeHarness(root)]) {
    assert.deepEqual((await helper.once("press", () => assert.fail("ran again"))).result, { turnId, threadId });
  }
});

test("remote addresses are read without their passwords", () => {
  const plain = { host: "github.com", owner: "some-one", repo: "thing", url: "https://github.com/some-one/thing" };
  for (const url of [
    "https://github.com/some-one/thing.git", "https://user:secret@github.com/some-one/thing", "git@github.com:some-one/thing.git",
    "ssh://git@github.com:22/some-one/thing.git", "https://GitHub.com/some-one/thing/",
  ]) {
    assert.deepEqual(parseRemote("origin", url), { name: "origin", ...plain }, url);
  }
  assert.equal(parseRemote("origin", "git@github.com-work:a/b.git").host, "github.com", "an SSH name for a second account");
  assert.equal(parseRemote("origin", "https://github.com-evil.example/a/b").host, "github.com-evil.example");
  assert.equal(parseRemote("origin", "git@github.com.evil.example:a/b").host, "github.com.evil.example");
  for (const url of ["/local/path", "../elsewhere", "file:///x"]) assert.equal(parseRemote("origin", url), undefined, url);
});

test("his tools are found where version managers put them, without his shell", () => {
  const home = scratch();
  const tool = (path) => {
    write(home, { [path]: "#!/bin/sh\n" });
    chmodSync(join(home, path), 0o755);
  };
  for (const path of [".nvm/versions/node/v20.1.0/bin/node", ".nvm/versions/node/v22.3.0/bin/node", ".nvm/versions/node/v9.0.0/bin/node", "Library/pnpm/pnpm", ".cargo/bin/cargo"]) tool(path);
  write(home, { ".zshrc": "export TOKEN=secret; exit 1\n" });
  assert.equal(findTools(home, "").find("node"), join(home, ".nvm/versions/node/v22.3.0/bin/node"));
  write(home, { ".nvm/alias/default": "20\n" });
  const tools = findTools(home, "/usr/bin:/bin");
  assert.equal(tools.find("node"), join(home, ".nvm/versions/node/v20.1.0/bin/node"));
  assert.equal(tools.find("pnpm"), join(home, "Library/pnpm/pnpm"));
  assert.equal(tools.find("cargo"), join(home, ".cargo/bin/cargo"));
  assert.ok(tools.path.endsWith("/usr/bin:/bin"));
  assert.equal(findTools(undefined, "/usr/bin").path.includes(home), false);
});
