// A task's pull request, against a stand-in for GitHub's API and real Git.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { Harness } from "../src/harness/harness.ts";
import { cleanup, onServer } from "./task.mjs";
import { git, write } from "./repos.mjs";

const until = async (ready, label) => {
  for (const end = Date.now() + 10_000; Date.now() < end; await new Promise((done) => setTimeout(done, 20))) if (ready()) return;
  assert.fail(`timed out waiting for ${label}`);
};

/** A task on a server whose API knows one repository. `hub` is what GitHub has. */
const onHub = async () => {
  const run = await onServer();
  const hub = { pulls: [], comments: [], reviews: [], threads: [], squash: true, merge: true, rebase: false, name: "thing", calls: [], reads: 0, refuse: undefined };
  // Lists as GitHub gives them: a hundred forward or some backward from a cursor, which here is a position.
  const threads = (all, after = 0) => ({ nodes: all.slice(after, after + 100), pageInfo: { hasNextPage: all.length > after + 100, endCursor: after + 100 } });
  const last = (all, count, before = all.length) => ({ nodes: all.slice(Math.max(0, before - count), before), pageInfo: { hasPreviousPage: before > count, startCursor: Math.max(0, before - count) } });
  const states = (nodes, kind) => nodes.filter(({ __typename }) => __typename === kind).map(({ status, state }) => ({ state: state ?? status, count: 1 }));
  const rollup = (checks) => checks ? { ...checks, contexts: { checkRunCountsByState: states(checks.contexts.nodes, "CheckRun"), statusContextCountsByState: states(checks.contexts.nodes, "StatusContext"), ...checks.contexts } } : null;
  const node = ({ unresolved, ...pull }) => ({ url: `http://github.test/${pull.number}`, isDraft: false, isCrossRepository: false, state: "OPEN", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", reviewDecision: null, reviewRequests: { totalCount: 0 }, updatedAt: "2026-01-01T00:00:00Z", reviewThreads: threads([]), commits: { nodes: [{ commit: { statusCheckRollup: rollup(pull.checks) } }] }, ...pull, ...(unresolved === undefined ? {} : { reviewThreads: threads(unresolved) }) });
  run.server.api = async (method, path, body) => {
    if (path === "/graphql") {
      hub.reads++;
      assert.deepEqual([body.variables.owner, body.variables.name], ["someone", hub.name]);
      const { number, after, ...before } = body.variables;
      const repository = { defaultBranchRef: { name: "main" }, squashMergeAllowed: hub.squash, mergeCommitAllowed: hub.merge, rebaseMergeAllowed: hub.rebase };
      const numbered = hub.pulls.find((pull) => pull.number === number);
      if (after !== undefined) return [200, { data: { repository: { pullRequest: { reviewThreads: threads(numbered.unresolved, after) } } } }];
      if (body.query.includes("$threads")) return [200, { data: { repository: { pullRequest: { comments: last(hub.comments, 100, before.comments ?? undefined), reviews: last(hub.reviews, 100, before.reviews ?? undefined), reviewThreads: last(hub.threads, 50, before.threads ?? undefined) } } } }];
      if (number !== undefined) return [200, { data: { repository: { ...repository, pullRequest: numbered ? node(numbered) : null } } }];
      const nodes = hub.pulls.filter(({ headRefName }) => headRefName === body.variables.branch).map(node).reverse();
      return [200, { data: { repository: { ...repository, pullRequests: { nodes } } } }];
    }
    hub.calls.push([method, path, body]);
    if (hub.refuse) return hub.refuse;
    if (method === "POST") {
      hub.pulls.push({ number: hub.pulls.length + 1, title: body.title, isDraft: body.draft, headRefName: body.head, headRefOid: git(run.bare, "rev-parse", body.head), baseRefName: body.base });
      return [201, {}];
    }
    Object.assign(hub.pulls.find((pull) => path.endsWith(`/${pull.number}/merge`)), { state: "MERGED" });
    return [200, { sha: "merge-commit", merged: true }];
  };
  await run.call("github.token", { host: run.server.host, repository: "someone/thing", token: run.server.token });
  run.hub = hub;
  run.pushed = async () => {
    write(run.path, { "x.txt": `${Math.random()}\n` });
    const { commit } = await run.call("changes.commit", { message: "x" });
    await run.call("changes.push");
    return commit;
  };
  run.updates = () => run.events.filter(({ event }) => event === "pr.updated").map(({ params }) => params.pullRequest);
  cleanup.push(() => run.harness.watches.close());
  return run;
};

test("a pull request opens once, for pushed commits, to the branch the task began from", async () => {
  const run = await onHub();
  assert.deepEqual(run.project.remote, { host: run.server.host, owner: "someone", name: "thing", url: `http://${run.server.host}/someone/thing` });
  assert.deepEqual(await run.call("pr.get"), {});
  assert.deepEqual(await run.call("pr.comments"), { comments: [] });
  write(run.path, { "x.txt": "x\n" });
  await run.call("changes.commit", { message: "x" });
  assert.equal((await run.refuses("pr.open", { title: "Fix it" })).reason, "notPushed");
  await run.call("changes.push");
  const opened = await run.call("pr.open", { title: "Fix it", body: "Why", draft: true });
  assert.deepEqual([opened.number, opened.title, opened.state, opened.head, opened.base, opened.checks.state], [1, "Fix it", "draft", run.plan.branch, "main", "none"]);
  assert.deepEqual(run.hub.calls, [["POST", "/repos/someone/thing/pulls", { title: "Fix it", body: "Why", draft: true, head: run.plan.branch, base: "main" }]]);
  assert.equal((await run.call("pr.open", { title: "Again" })).number, 1);
  assert.equal(run.hub.calls.length, 1, "the open one is returned, not a second one made");
  assert.deepEqual((await run.call("pr.get")).pullRequest, opened);
});

test("a pull request GitHub refuses says why", async () => {
  const run = await onHub();
  await run.pushed();
  const refused = async (message, extra = {}) => {
    run.hub.refuse = [422, { message: "Validation Failed", errors: [{ message, ...extra }] }];
    return (await run.refuses("pr.open", { title: "Fix it" })).reason;
  };
  assert.equal(await refused("No commits between main and x"), "nothingToOpen");
  assert.equal(await refused("invalid", { field: "base" }), "unknownBase");
  assert.equal(await refused("Draft pull requests are not supported in this repository."), "draftUnsupported");
  assert.equal(await refused("Something else"), "pullRequestRefused");
  run.hub.refuse = [403, { message: "Resource not accessible by integration" }];
  assert.equal((await run.refuses("pr.open", { title: "Fix it" })).reason, "github");
  run.hub.refuse = [403, { message: "API rate limit exceeded" }];
  assert.equal((await run.refuses("pr.open", { title: "Fix it" })).reason, "rateLimited");
});

test("a pull request reads with its checks, review and comments", async () => {
  const run = await onHub();
  const head = await run.pushed();
  await run.call("pr.open", { title: "Fix it" });
  const mine = run.hub.pulls[0];
  run.hub.pulls.push({ ...mine, number: 9, isCrossRepository: true });
  Object.assign(mine, {
    mergeStateStatus: "BLOCKED", reviewDecision: "CHANGES_REQUESTED", unresolved: [...Array(120).fill({ isResolved: true }), { isResolved: false }],
    checks: { state: "FAILURE", contexts: { nodes: [
      { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://ci.test/1" },
      { __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "SKIPPED", detailsUrl: "javascript:x" },
      { __typename: "CheckRun", name: "build", status: "IN_PROGRESS", conclusion: null, detailsUrl: null },
      { __typename: "StatusContext", context: "deploy", state: "SUCCESS", targetUrl: null },
    ] } },
  });
  const { pullRequest } = await run.call("pr.get");
  assert.deepEqual(pullRequest, {
    number: 1, url: "http://github.test/1", title: "Fix it", state: "open", head: run.plan.branch, headCommit: head, base: "main", mergeable: "blocked", review: "changesRequested", unresolved: 1, updatedAt: "2026-01-01T00:00:00Z",
    checks: { state: "failing", pending: 1, items: [{ name: "test", state: "failing", url: "https://ci.test/1" }, { name: "lint", state: "passing" }, { name: "build", state: "pending" }, { name: "deploy", state: "passing" }] },
  });

  const said = (id, body, minute) => ({ id, author: { login: "someone" }, body, url: `https://github.test/${id}`, createdAt: `2026-01-01T00:${minute}:00Z` });
  run.hub.comments = [said("b", "Second <!-- a tool's note -->", "02"), said("note", "<!-- only a note -->", "03")];
  run.hub.reviews = [{ ...said("c", "Third", "04"), author: null }, said("empty", "", "05")];
  run.hub.threads = [{ isResolved: true, path: "a.txt", line: 3, comments: { nodes: [said("a", "First", "01")] } }];
  const { comments } = await run.call("pr.comments");
  assert.deepEqual(comments.map(({ id, author, body, path, line, resolved }) => [id, author, body, path, line, resolved]), [
    ["a", "someone", "First", "a.txt", 3, true],
    ["b", "someone", "Second", undefined, undefined, false],
    ["c", "ghost", "Third", undefined, undefined, false],
  ]);
  run.hub.comments = Array.from({ length: 100 }, (_, i) => said(`${i}`, "\u0001".repeat(60_000), "06"));
  const reply = { ...said("reply", "New", "59") };
  run.hub.threads = Array.from({ length: 130 }, (_, i) => ({ isResolved: false, path: "a.txt", line: null, comments: { nodes: [said(`t${i}`, "Old", "00"), ...(i === 0 ? [reply] : [])] } }));
  assert.equal((await run.call("pr.comments")).comments.at(-1).id, "reply", "a new reply in the oldest thread is there");
  const loud = run.hub.comments;
  run.hub.comments = Array.from({ length: 150 }, (_, i) => said(`c${i}`, "Recent", "50"));
  run.hub.reviews = Array.from({ length: 100 }, (_, i) => said(`r${i}`, i % 2 ? "Older" : "", "10"));
  run.hub.threads = [];
  assert.equal((await run.call("pr.comments")).comments.filter(({ body }) => body === "Recent").length, 150, "older reviews don't push out recent comments");
  run.hub.reviews = [];
  run.hub.threads = Array.from({ length: 151 }, (_, i) => ({ isResolved: false, path: "a.txt", line: null, comments: { nodes: [said(`t${i}`, "Old", "00")] } }));
  assert.equal(new Set((await run.call("pr.comments")).comments.map(({ id }) => id)).size, 200, "each once, however long the other lists are");
  Object.assign(run.hub, { comments: loud, threads: [] });
  run.hub.threads = [];
  const long = await run.call("pr.comments");
  assert.ok(Buffer.byteLength(JSON.stringify(long)) < 1024 * 1024);
  assert.equal(long.comments.at(-1).id, "99", "the newest are kept");
});

test("a merge happens only at the commit he looked at, and in a way the repository allows", async () => {
  const run = await onHub();
  assert.equal((await run.refuses("pr.merge", { number: 1, url: "http://github.test/1", base: "main", expectedHead: "x" })).reason, "noPullRequest");
  const first = await run.pushed();
  await run.call("pr.open", { title: "Fix it" });
  const mine = run.hub.pulls[0];
  run.hub.calls.length = 0;
  mine.headRefOid = await run.pushed();
  assert.equal((await run.refuses("pr.merge", { number: 1, url: "http://github.test/1", base: "main", expectedHead: first })).reason, "headMoved");
  const merge = { number: 1, url: "http://github.test/1", base: "main", expectedHead: mine.headRefOid };
  const refused = async (state) => {
    const before = { ...mine };
    Object.assign(mine, state);
    const { reason } = await run.refuses("pr.merge", merge);
    Object.assign(mine, { isDraft: false, mergeable: "MERGEABLE", state: "OPEN" }, before);
    return reason;
  };
  assert.equal(await refused({ isDraft: true }), "draft");
  assert.equal(await refused({ mergeable: "CONFLICTING" }), "conflicts");
  assert.equal(await refused({ state: "CLOSED" }), "closed");
  assert.deepEqual((await run.refuses("pr.merge", { ...merge, method: "rebase" })).allowed, ["squash", "merge"]);
  assert.equal((await run.refuses("pr.merge", { ...merge, base: "release" })).reason, "baseChanged");
  run.hub.pulls.push({ ...mine, number: 2, headRefName: "someone/else" });
  assert.equal((await run.refuses("pr.merge", { ...merge, number: 2 })).reason, "noPullRequest");
  Object.assign(run.hub, { name: "mirror" });
  git(run.folder, "remote", "set-url", "origin", `http://${run.server.host}/someone/mirror.git`);
  await run.call("github.token", { host: run.server.host, repository: "someone/mirror", token: run.server.token });
  mine.url = "http://github.test/mirror/1";
  assert.equal((await run.refuses("pr.merge", merge)).reason, "noPullRequest", "the same number in another repository");
  delete mine.url;
  Object.assign(run.hub, { name: "thing" });
  git(run.folder, "remote", "set-url", "origin", `http://${run.server.host}/someone/thing.git`);
  assert.deepEqual(run.hub.calls, [], "nothing reached GitHub");
  run.hub.pulls[1] = { ...mine, number: 2, baseRefName: "release" };
  run.hub.refuse = [405, { message: "Required status check is expected." }];
  assert.equal((await run.refuses("pr.merge", merge)).reason, "mergeRefused");
  run.hub.refuse = [409, { message: "Head branch was modified." }];
  assert.equal((await run.refuses("pr.merge", merge)).reason, "headMoved");
  run.hub.refuse = undefined;
  run.hub.calls.length = 0;
  assert.deepEqual(await run.call("pr.merge", merge), { merged: true, commit: "merge-commit" });
  assert.deepEqual(run.hub.calls, [["PUT", "/repos/someone/thing/pulls/1/merge", { sha: mine.headRefOid, merge_method: "squash" }]]);
  assert.deepEqual(await run.call("pr.merge", merge), { merged: true }, "asking again does nothing more");
  assert.equal(run.hub.calls.length, 1);
});

test("a token GitHub no longer takes is replaced once", async () => {
  const run = await onHub();
  run.server.token = "second-token";
  run.onEvent = (event, params) => event === "github.needed" && setImmediate(() => run.call("github.token", { ...params, token: run.server.token }));
  assert.deepEqual(await run.call("pr.get"), {});
  assert.deepEqual(run.events.filter(({ event }) => event === "github.needed").map(({ params }) => params.reason), ["refused"]);
  run.onEvent = (event, params) => event === "github.needed" && setImmediate(() => run.call("github.token", { ...params, token: "wrong" }));
  run.server.token = "third-token";
  assert.equal((await run.refuses("pr.get")).reason, "github");
});

test("a watched pull request is told about when it changes, goes on after a restart, and ends when it merges", async () => {
  const run = await onHub();
  await run.pushed();
  await run.call("pr.open", { title: "Fix it" });
  assert.equal((await run.refuses("pr.watch", { autoFix: true })).reason, "autoFix");
  assert.deepEqual(await run.call("pr.watch", { autoFix: false }), { watching: true });
  await until(() => run.updates().length === 1, "the first reading");
  assert.equal(run.harness.watches.busy, false);
  const hint = (params = {}) => run.call("github.changed", { host: run.server.host, repository: "Someone/Thing", ...params });
  const reads = run.hub.reads;
  await hint();
  await until(() => run.hub.reads > reads, "another reading");
  await hint({ number: 42 });
  await run.call("github.changed", { host: run.server.host, repository: "someone/else" });
  assert.equal(run.updates().length, 1, "nothing changed, so nothing is said");

  const mine = run.hub.pulls[0];
  mine.updatedAt = "2026-01-02T00:00:00Z";
  await hint({ number: 1 });
  await until(() => run.updates().length === 2, "a new comment");
  assert.equal(run.harness.watches.busy, false);
  const check = (name, status, conclusion) => ({ __typename: "CheckRun", name, status, conclusion, detailsUrl: null });
  mine.checks = { state: "FAILURE", contexts: { nodes: [check("lint", "COMPLETED", "FAILURE"), check("tests", "IN_PROGRESS", null)] } };
  await hint({ number: 1 });
  await until(() => run.updates().length === 3, "one check that failed and one that still runs");
  assert.equal(run.harness.watches.busy, true, "the helper stays up while checks run");
  run.harness.watches.close();

  mine.checks = { state: "FAILURE", contexts: { nodes: [check("lint", "COMPLETED", "FAILURE")], checkRunCountsByState: [{ state: "QUEUED", count: 3 }] } };
  assert.equal((await run.call("pr.get")).pullRequest.checks.pending, 3, "also those beyond the first hundred");
  run.hub.pulls.push({ ...mine, number: 2, baseRefName: "release" });
  mine.checks = { state: "SUCCESS", contexts: { nodes: [] } };
  const events = [];
  const again = new Harness({ baseDir: join(run.root, "base"), worktrees: join(run.root, "worktrees"), userHome: run.home, path: process.env.PATH, running: () => false, log: () => {}, emit: (event, params) => events.push({ event, params }) });
  cleanup.push(() => again.watches.close());
  await again.handle("github.token", { host: run.server.host, repository: "someone/thing", token: run.server.token });
  assert.deepEqual((await again.threads({}, () => undefined, () => false)).threads[0].watching, { autoFix: false });
  again.resumeWatches();
  await until(() => events.some(({ event, params }) => event === "pr.updated" && params.pullRequest.checks.state === "passing"), "the passing checks");
  await again.handle("pr.merge", { threadId: "task", number: 1, url: "http://github.test/1", base: "main", expectedHead: mine.headRefOid });
  await until(() => events.at(-1).params.pullRequest?.state === "merged", "the merge");
  await until(() => !again.watches.has("task"), "the end of watching");
  assert.equal(again.state.task("task").watching, undefined);
});

test("watching again follows the branch's pull request of now, whatever an earlier look still brings", async () => {
  const run = await onHub();
  await run.pushed();
  await run.call("pr.open", { title: "First" });
  await run.call("pr.watch", { autoFix: false });
  await until(() => run.updates().length === 1, "the first reading");
  const { api } = run.server;
  let answer;
  run.server.api = async (...request) => {
    const reply = await api(...request);
    if (request[2].variables?.number === 1 && !answer) await new Promise((done) => (answer = done));
    return reply;
  };
  run.hub.pulls[0].state = "CLOSED";
  await run.call("github.changed", { host: run.server.host, repository: "someone/thing" });
  await until(() => answer, "a look at the first one");
  await run.call("pr.open", { title: "Second" });
  await run.call("pr.watch", { autoFix: false });
  await until(() => run.updates().length === 2, "the second one");
  answer();
  await new Promise((done) => setTimeout(done, 200));
  assert.deepEqual(run.updates().map(({ number, state }) => [number, state]), [[1, "open"], [2, "open"]]);
  assert.ok(run.harness.watches.has("task"));
  assert.equal(run.harness.state.task("task").watching.pullRequest.number, 2);
});
