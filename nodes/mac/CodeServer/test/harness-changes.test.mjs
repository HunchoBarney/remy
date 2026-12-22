import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { part } from "../src/harness/changes.ts";
import { Harness } from "../src/harness/harness.ts";
import { Tokens } from "../src/harness/tokens.ts";
import { cleanup, onServer, setUp } from "./task.mjs";
import { fingerprint, git, gitServer, installPrograms, plainRepo, plantRepository, shapes, write } from "./repos.mjs";

const wholeDiff = async (run, params = {}) => {
  let text = "";
  let parts = 0;
  for (let offset = 0; offset !== undefined; parts++) {
    const { diff, next } = await run.call("changes.diff", { ...params, offset });
    text += diff;
    offset = next;
  }
  return { text, parts };
};

test("every kind of change is listed and shown, and reading it changes nothing", async () => {
  const run = await setUp((root) => {
    const folder = plainRepo(root);
    write(folder, { "gone.txt": "bye\n", "old name.txt": "enough text to be recognised as the same file\n", "pic.bin": Buffer.from([0, 1, 2]) });
    git(folder, "add", ".");
    git(folder, "commit", "-qm", "more");
    return folder;
  });
  assert.deepEqual((await run.call("changes.status")).files, []);
  assert.deepEqual(await run.call("changes.diff"), { diff: "" });
  write(run.path, { "src/a.txt": "one\nTWO\nthree\n", "new/ünï\tcode.txt": "a\nb\n", "pic.bin": Buffer.from([0, 9]), "node_modules/x": "ignored" });
  rmSync(join(run.path, "gone.txt"));
  renameSync(join(run.path, "old name.txt"), join(run.path, "new name.txt"));
  const before = fingerprint(run.path);
  const status = await run.call("changes.status");
  assert.deepEqual(status.files.sort((a, b) => (a.path < b.path ? -1 : 1)), [
    { path: "gone.txt", status: "deleted", additions: 0, deletions: 1, binary: false },
    { path: "new name.txt", oldPath: "old name.txt", status: "renamed", additions: 0, deletions: 0, binary: false },
    { path: "new/ünï\tcode.txt", status: "added", additions: 2, deletions: 0, binary: false },
    { path: "pic.bin", status: "modified", binary: true },
    { path: "src/a.txt", status: "modified", additions: 1, deletions: 1, binary: false },
  ]);
  assert.deepEqual([status.ahead, status.pushed, status.uncommitted, status.more, status.branch], [0, false, 6, false, run.plan.branch]);
  assert.match((await wholeDiff(run)).text, /-two\n\+TWO/);
  assert.match((await wholeDiff(run, { path: "new name.txt" })).text, /^diff --git .*\nsimilarity index 100%\nrename from old name.txt\nrename to new name.txt\n$/);
  assert.match((await wholeDiff(run, { path: "new/ünï\tcode.txt" })).text, /\+a\n\+b\n$/);
  assert.equal((await wholeDiff(run, { path: "nothing" })).text, "");
  assert.deepEqual(fingerprint(run.path), before);
});

test("an edit in the same second as a commit, keeping the size, still shows", async () => {
  const run = await setUp();
  await new Promise((done) => setTimeout(done, 1000 - (Date.now() % 1000)));
  write(run.path, { "src/a.txt": "one\ntwo\nTHREE\n" });
  git(run.path, "commit", "-qam", "x");
  write(run.path, { "src/a.txt": "one\ntwo\nFORTY\n" });
  assert.ok(Date.now() % 1000 < 900, "the test was too slow to say anything");
  await new Promise((done) => setTimeout(done, 1100));
  assert.match((await wholeDiff(run)).text, /\+FORTY/);
});

for (const [name, options] of Object.entries({ cone: [], "sparse index": ["--sparse-index"], patterns: ["--no-cone"] })) {
  test(`his changes outside a sparse checkout come along and are committed (${name})`, async () => {
    for (const chosen of [false, true]) {
      let theirs;
      const run = await setUp((root) => {
        const folder = plainRepo(root);
        write(folder, { "src/move.txt": "enough text to be recognised as the same file\n", "other/b.txt": "b\n", "other/gone.txt": "bye\n", "other/stays.txt": "same\n" });
        git(folder, "add", ".");
        git(folder, "commit", "-qm", "more");
        git(folder, "mv", "src/move.txt", "other/moved.txt");
        write(folder, { "other/b.txt": "edited\n" });
        git(folder, "rm", "-q", "other/gone.txt");
        git(folder, "add", ".");
        git(folder, "sparse-checkout", "set", ...options, "src");
        write(folder, { "src/a.txt": "mine\n", "other/new.txt": "new\n" });
        theirs = fingerprint(folder);
        return folder;
      }, { includeUncommitted: true });
      assert.deepEqual(fingerprint(run.folder), theirs);
      const wanted = [["other/b.txt", "modified"], ["other/gone.txt", "deleted"], ["other/moved.txt", "renamed"], ["other/new.txt", "added"], ["src/a.txt", "modified"]];
      const { files } = await run.call("changes.status");
      assert.deepEqual(files.map(({ path, status }) => [path, status]).sort(), wanted);
      assert.equal(existsSync(join(run.path, "other/stays.txt")), false);
      await run.call("changes.commit", { message: "All of it", ...(chosen ? { paths: files.map(({ path }) => path) } : {}) });
      assert.deepEqual(git(run.path, "show", "--name-status", "--format=", "HEAD").split("\n").map((line) => line.split("\t").at(-1)), wanted.map(([path]) => path));
      assert.equal(git(run.path, "show", "HEAD:other/b.txt"), "edited");
      assert.equal(git(run.path, "status", "--porcelain"), "");
    }
  });
}

test("a submodule he staged, new, at another commit, taken out, or in place of files or the other way round, comes along that way", async () => {
  for (const change of ["added", "moved", "removed", "files", "replaced", "file"]) {
    let wanted;
    const run = await setUp(async (root) => {
      const folder = change === "added" || change === "replaced" ? plainRepo(root) : await shapes["submodules checked out"](root);
      const library = join(folder, "vendor/library");
      if (change === "replaced") {
        write(library, { "README.md": "was a file\n" });
        git(folder, "add", ".");
        git(folder, "commit", "-qm", "files");
        git(folder, "rm", "-qr", "vendor/library");
      }
      if (change === "added" || change === "replaced") git(folder, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", plainRepo(root, "library"), "vendor/library");
      else if (change === "removed") git(folder, "rm", "-q", "vendor/library");
      else if (change === "file") {
        git(folder, "rm", "-q", "vendor/library");
        write(folder, { "vendor/library": "one file\n" });
        git(folder, "add", ".");
      } else if (change === "files") {
        git(folder, "rm", "-q", "vendor/library");
        write(library, { "README.md": "his own\n", "more/x.txt": "x\n" });
        git(folder, "add", ".");
      }
      else {
        write(library, { "README.md": "newer\n" });
        git(library, "commit", "-qam", "newer");
        git(folder, "add", "vendor/library");
      }
      wanted = git(folder, "write-tree");
      return folder;
    }, { includeUncommitted: true });
    const readme = join(run.path, "vendor/library/README.md");
    if (change === "removed" || change === "file") assert.equal(existsSync(readme), false);
    else assert.equal(readFileSync(readme, "utf8"), { added: "hello\n", replaced: "hello\n", moved: "newer\n", files: "his own\n" }[change]);
    await run.call("changes.commit", { message: "The submodule" });
    assert.equal(git(run.path, "rev-parse", "HEAD^{tree}"), wanted, change);
  }
});

test("a large diff comes whole, in parts that each fit one line", async () => {
  const run = await setUp();
  const line = `é"\\\t${"x".repeat(60)}\n`;
  write(run.path, { "large.txt": line.repeat(20_000) });
  const { text, parts } = await wholeDiff(run, { path: "large.txt" });
  assert.ok(parts > 2);
  assert.equal(text.split("\n").filter((row) => row === `+${line.trimEnd()}`).length, 20_000);
  const control = Buffer.from("\u0001".repeat(600_000));
  const first = part(control, 0);
  assert.ok(Buffer.byteLength(JSON.stringify(first)) < 1024 * 1024);
});

test("a diff read in parts stays the one it began with, whatever else is read or changed meanwhile", async () => {
  const run = await setUp();
  const rows = (text) => Array.from({ length: 20_000 }, (_, index) => `${text} ${index} ${"x".repeat(50)}\n`).join("");
  write(run.path, { "large.txt": rows("first"), "other.txt": rows("other") });
  const first = await run.call("changes.diff", { path: "large.txt" });
  const other = await run.call("changes.diff", { path: "other.txt" });
  write(run.path, { "large.txt": "short\n" });
  const read = async (path, { diff, next }) => {
    for (let text = diff, offset = next; ; ) {
      const part = await run.call("changes.diff", { path, offset });
      text += part.diff;
      if (part.next === undefined) return text;
      offset = part.next;
    }
  };
  assert.equal((await read("large.txt", first)).match(/^\+first /gm).length, 20_000);
  assert.equal((await read("other.txt", other)).match(/^\+other /gm).length, 20_000);
  const later = await setUp();
  write(later.path, { "large.txt": rows("first") });
  await assert.rejects(later.call("changes.diff", { path: "large.txt", offset: first.next }), (error) => error.code === "stale");
});

test("a commit is the person's, takes what was chosen, and runs none of the project's hooks", async () => {
  const run = await setUp((root) => {
    const folder = shapes["Husky hooks"](root);
    git(folder, "config", "commit.gpgsign", "true");
    git(folder, "config", "gpg.program", "/nonexistent/gpg");
    return folder;
  });
  write(run.path, { "src/a.txt": "changed\n", "one.txt": "1\n", "two.txt": "2\n", ".env": "SECRET=1\n" });
  const his = fingerprint(run.folder);
  const first = await run.call("changes.commit", { message: "Add one\n\nBecause.", paths: ["one.txt", "never-there.txt"] });
  assert.deepEqual([first.files, first.skippedHooks], [1, ["pre-commit"]]);
  assert.equal(git(run.path, "log", "-1", "--format=%an <%ae>|%cn|%B"), "Test Person <person@example.invalid>|Test Person|Add one\n\nBecause.");
  assert.equal(git(run.path, "show", "--format=", "--name-only"), "one.txt");
  assert.equal((await run.call("changes.status")).uncommitted, 2);
  const second = await run.call("changes.commit", { message: "The rest" });
  assert.equal(second.files, 2);
  assert.deepEqual([(await run.call("changes.status")).uncommitted, (await run.call("changes.status")).ahead], [0, 2]);
  assert.equal((await run.refuses("changes.commit", { message: "Again" })).reason, "nothingToCommit");
  assert.equal(existsSync(join(run.root, "hook-ran")), false);
  assert.deepEqual(fingerprint(run.folder), his);
  await new Promise((done) => setTimeout(done, 100));
  assert.deepEqual(run.events.findLast(({ event }) => event === "changes.updated").params, { threadId: "task", files: 3, additions: 3, deletions: 3 });
});

test("renames, deletions and odd names can be committed one by one", async () => {
  const run = await setUp((root) => {
    const folder = plainRepo(root);
    write(folder, { "old.txt": "enough text to be recognised as the same file\n", ":(glob)*": "odd\n" });
    git(folder, "add", "--", "old.txt", "./:(glob)*");
    git(folder, "commit", "-qm", "more");
    return folder;
  });
  renameSync(join(run.path, "old.txt"), join(run.path, "new.txt"));
  write(run.path, { ":(glob)*": "changed\n", "src/a.txt": "changed\n" });
  await run.call("changes.commit", { message: "Rename", paths: ["new.txt"] });
  assert.equal(git(run.path, "show", "--format=", "--name-status", "-M"), "R100\told.txt\tnew.txt");
  await run.call("changes.commit", { message: "Odd", paths: [":(glob)*"] });
  assert.equal(git(run.path, "show", "--format=", "--name-only"), ":(glob)*");
  assert.equal((await run.call("changes.status")).uncommitted, 1);
});

test("a file renamed again after a commit leaves nothing of its last name behind", async () => {
  const run = await setUp((root) => {
    const folder = plainRepo(root);
    write(folder, { "a.md": "enough text to be recognised as the same file\n" });
    git(folder, "add", ".");
    git(folder, "commit", "-qm", "a");
    return folder;
  });
  renameSync(join(run.path, "a.md"), join(run.path, "b.md"));
  await run.call("changes.commit", { message: "b", paths: ["b.md"] });
  renameSync(join(run.path, "b.md"), join(run.path, "c.md"));
  await run.call("changes.commit", { message: "c", paths: ["c.md"] });
  assert.deepEqual(git(run.path, "ls-tree", "--name-only", "HEAD").split("\n").filter((name) => name.endsWith(".md") && name.length === 4), ["c.md"]);
  assert.equal(git(run.path, "status", "--porcelain"), "");
});

test("without a name and email a commit says what to do", async () => {
  const run = await setUp();
  write(run.home, { ".gitconfig": "[user]\n\tname =\n\temail =\n" });
  write(run.path, { "x.txt": "x\n" });
  assert.equal((await run.refuses("changes.commit", { message: "x" })).reason, "noIdentity");
});

test("a repository the agent cloned inside its folder is left out and never runs anything", async () => {
  const run = await setUp();
  const nested = plainRepo(run.path, "nested");
  write(nested, { ".git/evil": `#!/bin/sh\ntouch ${join(run.root, "evil-ran")}\n` });
  chmodSync(join(nested, ".git/evil"), 0o755);
  writeFileSync(join(nested, ".git/config"), `[core]\n\tfsmonitor = ${join(nested, ".git/evil")}\n\thooksPath = ${join(nested, ".git")}\n`);
  write(run.path, { "x.txt": "x\n" });
  assert.deepEqual((await run.call("changes.status")).files.map(({ path }) => path), ["x.txt"]);
  await run.call("changes.commit", { message: "x" });
  assert.equal(git(run.path, "show", "--format=", "--name-only"), "x.txt");
  assert.equal((await run.call("workspace.remove")).kept.reason, "uncommitted", "its files are nowhere else");
  assert.equal(existsSync(join(run.root, "evil-ran")), false);
});

test("nothing a task's files name is started by looking at, committing, removing or restoring them", async () => {
  const run = await setUp(shapes["submodules checked out"]);
  const ran = join(run.root, "hook-ran");
  const clean = () => assert.equal(existsSync(ran), false);
  installPrograms(run.root, run.folder);
  // A repository inside the folder, and the same recorded as a submodule, both naming a program; and one in place of a real submodule.
  plantRepository(run.root, run.path, "planted");
  plantRepository(run.root, run.path, "loose");
  git(run.path, "update-index", "--force-remove", "loose");
  rmSync(join(run.path, "vendor/library"), { recursive: true });
  plantRepository(run.root, run.path, "vendor/library");
  git(join(run.path, "vendor/library"), "commit", "-q", "--allow-empty", "-m", "newer");
  write(run.path, { ".gitattributes": "*.a filter=plain\n", "src/a.txt": "changed\n" });
  rmSync(ran, { force: true });

  const { files } = await run.call("changes.status");
  clean();
  assert.ok(files.some(({ path }) => path === "planted") && files.some(({ path }) => path === "vendor/library"));
  await wholeDiff(run);
  clean();
  assert.equal((await run.call("changes.commit", { message: "One", paths: ["src/a.txt", "vendor/library", "planted"] })).files, 3);
  clean();
  assert.equal(git(run.path, "rev-parse", "HEAD:vendor/library"), git(join(run.path, "vendor/library"), "rev-parse", "HEAD"));
  assert.equal(git(run.path, "rev-parse", "HEAD:planted"), git(join(run.path, "planted"), "rev-parse", "HEAD"));
  await run.call("changes.commit", { message: "The rest" });
  clean();
  write(run.path, { "secret.a": "readable\n" });
  assert.equal((await run.refuses("changes.commit", { message: "x" })).reason, "filtered");
  assert.equal((await run.refuses("changes.commit", { message: "x", paths: ["secret.a"] })).reason, "filtered");
  rmSync(join(run.path, "secret.a"));
  assert.equal((await run.call("workspace.remove")).kept.reason, "uncommitted");
  clean();
  assert.equal((await run.call("workspace.remove", { discard: true })).removed, true);
  await run.call("workspace.restore");
  clean();
});

test("a push asks once for a token, sends only the task's branch, and shows the token to nothing else", async () => {
  const run = await onServer();
  assert.equal((await run.refuses("changes.push")).reason, "nothingToPush");
  write(run.path, { "x.txt": "x\n" });
  const { commit } = await run.call("changes.commit", { message: "x" });
  run.onEvent = (event, params) => {
    if (event !== "github.needed") return;
    setImmediate(() => run.call("github.token", { host: params.host, repository: params.repository, token: run.server.token, expiresAt: new Date(Date.now() + 3600_000).toISOString(), login: "someone" }));
  };
  assert.deepEqual(await run.call("changes.push"), { branch: run.plan.branch, commit });
  assert.deepEqual(run.events.filter(({ event }) => event === "github.needed").map(({ params }) => params), [{ host: run.server.host, repository: "someone/thing", reason: "missing" }]);
  assert.equal(git(run.bare, "for-each-ref", "--format=%(refname) %(objectname)"), `refs/heads/main ${run.plan.baseCommit}\nrefs/heads/${run.plan.branch} ${commit}`);
  assert.equal((await run.call("changes.status")).pushed, true);
  assert.deepEqual(await run.call("changes.push"), { branch: run.plan.branch, commit }, "pushing again is no work");

  write(run.path, { ".github/workflows/ci.yml": "on: push\n" });
  await run.call("changes.commit", { message: "CI" });
  run.server.token = "wider-token";
  await run.call("changes.push");
  assert.deepEqual(run.events.findLast(({ event }) => event === "github.needed").params, { host: run.server.host, repository: "someone/thing", reason: "missing", needs: ["workflows"] });

  run.server.token = "third-token";
  write(run.path, { "y.txt": "y\n" });
  await run.call("changes.commit", { message: "y" });
  await run.call("changes.push");
  assert.equal(run.events.findLast(({ event }) => event === "github.needed").params.reason, "refused", "a token GitHub no longer takes is replaced once");

  const saved = spawnSync("grep", ["-rlE", "(first|wider|third)-token", run.root], { encoding: "utf8" });
  assert.deepEqual([saved.status, saved.stdout], [1, ""], "no token is on disk");
  assert.doesNotMatch(run.logs.join("\n"), /-token/);
});

test("a task started from the remote gets its newest commit, or says it couldn't", async () => {
  const run = await onServer();
  const his = fingerprint(run.folder);
  const seed = join(run.root, "seed");
  write(seed, { "newer.txt": "newer\n" });
  git(seed, "add", ".");
  git(seed, "commit", "-qm", "newer");
  git(seed, "push", "-q", run.bare, "main");
  const newest = git(seed, "rev-parse", "HEAD");
  const begin = async (threadId) => {
    const stages = [];
    const plan = await run.harness.plan({ projectId: run.project.projectId, startFromOrigin: true }, "Fresh", undefined);
    run.harness.begin(plan, { threadId, turnId: threadId, commandId: undefined, mode: "workspaceWrite", model: "m", effort: undefined });
    const commit = await run.harness.build(plan, new AbortController().signal, (...stage) => stages.push(stage));
    assert.equal(git(plan.path, "rev-parse", "HEAD"), commit);
    assert.equal(run.harness.task(threadId).baseCommit, commit);
    return { commit, note: stages.at(-1)[2] };
  };
  run.onEvent = (event, params) => event === "github.needed" && setImmediate(() => run.call("github.token", { ...params, token: null }));
  const offline = await begin("offline");
  assert.equal(offline.commit, run.plan.baseCommit);
  assert.match(offline.note, /last copy/);
  run.onEvent = (event, params) => event === "github.needed" && setImmediate(() => run.call("github.token", { ...params, token: run.server.token }));
  assert.deepEqual(await begin("fresh"), { commit: newest, note: undefined });
  const now = fingerprint(run.folder);
  const others = ({ refs, ...rest }) => ({ ...rest, refs: refs.filter((ref) => !/refs\/(?:remotes\/origin\/|heads\/remy\/)/.test(ref)) });
  assert.deepEqual(others(now), others(his));
});

test("a refused push says why, and the remote's commits are never overwritten", async () => {
  const run = await onServer();
  write(run.path, { "x.txt": "x\n" });
  await run.call("changes.commit", { message: "x" });
  run.onEvent = (event, params) => event === "github.needed" && setImmediate(() => run.call("github.token", { ...params, token: null, detail: "Sign in to GitHub first." }));
  assert.deepEqual(await run.refuses("changes.push"), { reason: "github", detail: "Sign in to GitHub first." });
  run.onEvent = (event, params) => event === "github.needed" && setImmediate(() => run.call("github.token", { ...params, token: "wrong-token" }));
  assert.equal((await run.refuses("changes.push")).reason, "github");
  run.onEvent = undefined;
  await run.call("github.token", { host: run.server.host, repository: "Someone/Thing", token: run.server.token });
  git(run.root, "clone", "-q", run.bare, "other");
  git(join(run.root, "other"), "checkout", "-qb", run.plan.branch);
  git(join(run.root, "other"), "commit", "-q", "--allow-empty", "-m", "theirs");
  git(join(run.root, "other"), "push", "-q", "origin", run.plan.branch);
  const theirs = git(run.bare, "rev-parse", run.plan.branch);
  assert.equal((await run.refuses("changes.push")).reason, "diverged");
  assert.equal(git(run.bare, "rev-parse", run.plan.branch), theirs);
  run.server.close();
  assert.equal(existsSync(join(run.root, "his-credentials-asked")), false);
});

test("a remote on this computer needs no token, and one that isn't GitHub is named", async () => {
  const run = await setUp(shapes["ordinary clone"]);
  write(run.path, { "x.txt": "x\n" });
  const { commit } = await run.call("changes.commit", { message: "x" });
  await run.call("changes.push");
  assert.equal(git(join(run.root, "remote.git"), "rev-parse", run.plan.branch), commit);
  assert.deepEqual(await run.call("workspace.remove"), { removed: true, branchDeleted: true }, "what is on the remote is safe");
  git(run.folder, "remote", "set-url", "origin", "git@gitlab.com:a/b.git");
  await run.call("workspace.restore");
  assert.equal((await run.refuses("changes.push")).reason, "unsupportedHost");
  git(run.folder, "remote", "remove", "origin");
  assert.equal((await run.refuses("changes.push")).reason, "noRemote");
});

test("clean-up keeps anything that is only in the task", async () => {
  const run = await setUp();
  const his = fingerprint(run.folder);
  run.running = true;
  assert.equal((await run.call("workspace.remove", { discard: true })).kept.reason, "running");
  run.running = false;
  write(run.path, { "new.txt": "x\n" });
  assert.deepEqual(await run.call("workspace.remove"), { removed: false, branchDeleted: false, kept: { reason: "uncommitted", detail: "1 file has changes that aren't committed." } });
  const { commit } = await run.call("changes.commit", { message: "x" });
  assert.deepEqual((await run.call("workspace.remove")).kept, { reason: "unmerged", detail: "1 commit is only in this task." });
  assert.ok(existsSync(join(run.path, "new.txt")));

  assert.deepEqual(await run.call("workspace.remove", { discard: true }), { removed: true, branchDeleted: false }, "commits outlive even a discard");
  assert.equal(existsSync(run.path), false);
  assert.equal(git(run.folder, "rev-parse", run.plan.branch), commit);
  assert.deepEqual(fingerprint(run.folder), his);

  assert.deepEqual(await run.call("workspace.restore"), { path: run.path, branch: run.plan.branch });
  assert.equal(readFileSync(join(run.path, "new.txt"), "utf8"), "x\n");
  git(run.folder, "merge", "-q", run.plan.branch);
  assert.deepEqual(await run.call("workspace.remove"), { removed: true, branchDeleted: true });
  assert.equal(git(run.folder, "branch", "--list", "remy/*"), "");
  await run.call("workspace.restore");
  assert.equal(git(run.path, "rev-parse", "HEAD"), commit, "even a deleted branch comes back while its commit exists");
});

test("work inside a submodule counts, whatever the agent did to its Git file", async () => {
  const run = await setUp(shapes["submodules checked out"]);
  const submodule = join(run.path, "vendor/library");
  write(submodule, { "README.md": "changed\n" });
  assert.match((await run.call("workspace.remove")).kept.detail, /submodule vendor\/library/);
  git(submodule, "commit", "-qam", "inside");
  assert.equal((await run.call("workspace.remove")).kept.reason, "uncommitted");
  git(submodule, "branch", "local-work");
  git(submodule, "checkout", "-q", "HEAD~1");
  git(submodule, "branch", "-f", "main", "HEAD");
  assert.equal((await run.call("workspace.remove")).kept.reason, "uncommitted", "a branch that isn't checked out counts too");
  git(submodule, "branch", "-q", "-D", "local-work");
  const pointer = readFileSync(join(submodule, ".git"), "utf8");
  rmSync(join(submodule, ".git"));
  git(submodule, "init", "-q");
  writeFileSync(join(submodule, ".git/config"), `[core]\n\trepositoryformatversion = 0\n\tfsmonitor = touch ${join(run.root, "evil-ran")}\n`);
  assert.equal((await run.call("workspace.remove")).kept.reason, "uncommitted");
  assert.equal(existsSync(join(run.root, "evil-ran")), false);
  rmSync(join(submodule, ".git"), { recursive: true });
  writeFileSync(join(submodule, ".git"), pointer);
  assert.deepEqual(await run.call("workspace.remove"), { removed: true, branchDeleted: true });
});

test("a folder deleted by hand can be restored, unless its branch is open elsewhere", async () => {
  const run = await setUp();
  write(run.path, { "x.txt": "x\n" });
  await run.call("changes.commit", { message: "x" });
  rmSync(run.path, { recursive: true });
  assert.equal((await run.refuses("changes.status")).reason, "workspaceMissing");
  git(run.folder, "worktree", "prune");
  git(run.folder, "checkout", "-q", run.plan.branch);
  assert.equal((await run.refuses("workspace.restore")).reason, "branchInUse");
  git(run.folder, "checkout", "-q", "main");
  mkdirSync(run.path);
  assert.equal((await run.refuses("workspace.restore")).reason, "folderInTheWay");
  rmSync(run.path, { recursive: true });
  await run.call("workspace.restore");
  assert.equal(readFileSync(join(run.path, "x.txt"), "utf8"), "x\n");
});

test("Git LFS files are committed as pointers, and a push that needs them is refused plainly", async () => {
  const run = await setUp((root) => {
    const folder = shapes["Git LFS set up locally"](root);
    git(root, "clone", "-q", "--bare", folder, join(root, "remote.git"));
    git(folder, "remote", "add", "origin", join(root, "remote.git"));
    return folder;
  });
  write(run.path, { "more.bin": "large\n" });
  await run.call("changes.commit", { message: "large" });
  assert.match(git(run.path, "cat-file", "-p", "HEAD:more.bin"), /^version https:\/\/git-lfs/);
  assert.equal((await run.refuses("changes.push")).reason, "lfsPush");
  write(run.path, { ".gitattributes": "" });
  assert.equal((await run.refuses("changes.push")).reason, "lfsPush", "what the folder says now doesn't matter");
  rmSync(join(run.path, "more.bin"));
  git(run.path, "rm", "-q", "--cached", "more.bin");
  git(run.path, "commit", "-qm", "gone", "--", "more.bin");
  assert.equal((await run.refuses("changes.push")).reason, "lfsPush", "the commit before still has it");
});

test("one token request serves everyone waiting, and silence ends it", async () => {
  const asked = [];
  const tokens = new Tokens({ ask: (params) => asked.push(params), redact: () => {}, waitMs: 50 });
  const remote = { host: "github.com", owner: "a", repo: "b" };
  const waiting = Promise.all([tokens.get(remote), tokens.get(remote), tokens.get({ ...remote, repo: "c" })]);
  tokens.give({ host: "github.com", repository: "a/b", token: "one", expiresAt: new Date(Date.now() + 3600_000).toISOString() });
  tokens.give({ host: "github.com", repository: "a/c", token: "two", expiresAt: new Date(Date.now() + 3600_000).toISOString() });
  assert.deepEqual(await waiting, ["one", "one", "two"]);
  assert.equal(asked.length, 2);
  assert.equal(await tokens.get(remote), "one");
  tokens.give({ host: "github.com", repository: "a/b", token: "old", expiresAt: new Date(Date.now() + 1000).toISOString() });
  await assert.rejects(tokens.get(remote), (error) => error.code === "authRequired" && /didn't answer/.test(error.extra.detail));
  assert.equal(asked.at(-1).reason, "expiring");
  tokens.give({ host: "github.com", repository: "a/b", token: null });
  const again = tokens.get(remote);
  tokens.give({ host: "github.com", repository: "a/b", token: "new\nline" });
  await assert.rejects(again, { code: "authRequired" });
});

test("a task never works in another folder that took its folder's place", async () => {
  const run = await setUp();
  const his = fingerprint(run.folder);
  renameSync(run.path, `${run.path}-moved`);
  for (const put of [() => symlinkSync(run.folder, run.path), () => symlinkSync(`${run.path}-moved`, run.path), () => git(run.root, "clone", "-q", run.folder, run.path)]) {
    put();
    write(run.folder, { "his.txt": "his\n" });
    for (const method of ["changes.status", "changes.commit"]) assert.equal((await run.refuses(method, { message: "x" })).reason, "workspaceMissing");
    assert.throws(() => run.harness.folder(run.harness.task("task")), { code: "stale" });
    assert.equal((await run.call("workspace.remove", { discard: true })).removed, false);
    assert.equal((await run.refuses("workspace.restore")).reason, "folderInTheWay");
    rmSync(join(run.folder, "his.txt"));
    rmSync(run.path, { recursive: true, force: true });
  }
  assert.deepEqual(fingerprint(run.folder), his);
  renameSync(`${run.path}-moved`, run.path);
  assert.equal((await run.call("changes.status")).uncommitted, 0);

  // Another worktree of the same repository is his own, even at the task's path and under its name in Git's notes.
  const mine = join(run.root, "his-other");
  git(run.folder, "worktree", "add", "-q", "-b", "mine", mine);
  write(mine, { "draft.txt": "his draft\n" });
  git(run.folder, "worktree", "move", run.path, `${run.path}-moved`);
  git(run.folder, "worktree", "move", mine, run.path);
  assert.equal((await run.refuses("changes.status")).reason, "workspaceMissing");
  assert.equal((await run.call("workspace.remove", { discard: true })).removed, false);
  assert.equal(readFileSync(join(run.path, "draft.txt"), "utf8"), "his draft\n");
  git(run.folder, "worktree", "remove", "--force", run.path);
  git(run.folder, "worktree", "move", `${run.path}-moved`, run.path);
  assert.equal((await run.call("changes.status")).uncommitted, 0);
  git(run.folder, "worktree", "remove", "--force", run.path);
  git(run.folder, "worktree", "add", "-q", run.path, run.plan.branch);
  assert.equal((await run.refuses("changes.status")).reason, "workspaceMissing");
  git(run.folder, "worktree", "move", run.path, mine);

  // Put there while the missing folder's task is being removed.
  const { git: used } = run.harness;
  const { ask } = used;
  used.ask = async (...args) => {
    const answer = await ask.apply(used, args);
    if (existsSync(mine)) {
      write(mine, { "draft.txt": "his draft\n" });
      git(run.folder, "worktree", "move", mine, run.path);
    }
    return answer;
  };
  assert.equal((await run.call("workspace.remove", {})).removed, false);
  used.ask = ask;
  assert.equal(readFileSync(join(run.path, "draft.txt"), "utf8"), "his draft\n");
  git(run.folder, "worktree", "remove", "--force", run.path);

  // His own at the same path, on a disk that is away.
  git(run.folder, "worktree", "add", "-q", "--detach", run.path);
  write(run.path, { "draft.txt": "his draft\n" });
  git(run.path, "add", "draft.txt");
  renameSync(run.path, `${run.path}-away`);
  assert.equal((await run.refuses("workspace.restore")).reason, "folderInTheWay");
  await run.call("workspace.remove", {});
  renameSync(`${run.path}-away`, run.path);
  assert.equal(git(run.path, "show", ":draft.txt"), "his draft");
  git(run.folder, "worktree", "remove", "--force", run.path);

  assert.equal((await run.call("workspace.restore")).path, run.path);
  git(run.folder, "worktree", "lock", run.path);
  renameSync(run.path, `${run.path}-away`);
  assert.equal((await run.refuses("workspace.restore")).reason, "folderInTheWay");
  git(run.folder, "worktree", "unlock", run.path);
  rmSync(`${run.path}-away`, { recursive: true });
  assert.equal((await run.call("workspace.restore")).path, run.path);
  assert.equal((await run.call("changes.status")).uncommitted, 0);
});
