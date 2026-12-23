// What he is asked before a pull request is merged for the Brain, and what a yes does, against a stand-in for GitHub's API and real Git.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { gitHub } from "./hub.mjs";
import { cleanup, onServer } from "./task.mjs";
import { write } from "./repos.mjs";

const URL_1 = "http://github.test/1";
const checks = (...all) => ({ state: all.some(([, state]) => state === "FAILURE") ? "FAILURE" : all.some(([, state]) => state === "PENDING") ? "PENDING" : "SUCCESS", contexts: { nodes: all.map(([context, state]) => ({ __typename: "StatusContext", context, state, targetUrl: null })) } });

/** A task whose pull request is open on a stand-in for GitHub. */
const onPull = async (state = {}) => {
  const run = await onServer();
  const hub = gitHub(run.bare);
  run.server.api = hub.api;
  await run.call("github.token", { host: run.server.host, repository: "someone/thing", token: run.server.token });
  write(run.path, { "x.txt": "x\n" });
  await run.call("changes.commit", { message: "x" });
  await run.call("changes.push");
  await run.call("pr.open", { title: "Fix it" });
  Object.assign(hub.pulls[0], state);
  hub.calls.length = 0;
  cleanup.push(() => run.harness.watches.close());
  const threadId = "task";
  const stop = new AbortController();
  run.sent = 0;
  return Object.assign(run, {
    hub, stop, mine: hub.pulls[0],
    ask: (url = URL_1) => run.harness.proposeMerge(threadId, url, stop.signal),
    merge: (offer) => run.harness.mergeAgreed(threadId, offer, stop.signal, () => void run.sent++),
    valueOf: ({ question }, label) => question.details.find((one) => one.label === label)?.value,
  });
};
const why = async (promise) => promise.then(({ why }) => why, (error) => String(error.extra?.detail ?? error.message));

test("he is asked about one commit, with where it goes, what it changes and how its checks and review stand", async () => {
  const run = await onPull({ checks: checks(["build", "SUCCESS"], ["lint", "FAILURE"], ["slow", "PENDING"]), reviewDecision: "CHANGES_REQUESTED", unresolved: [{ isResolved: false }, { isResolved: true }], changedFiles: 130, additions: 12, deletions: 3 });
  const asked = await run.ask();
  assert.deepEqual([asked.question.title, asked.question.yes], ["Merge pull request #1 into main?", "Merge"]);
  assert.equal(run.valueOf(asked, "Pull request"), "#1 Fix it");
  assert.match(run.valueOf(asked, "Repository"), /someone\/thing$/);
  assert.equal(run.valueOf(asked, "Branch"), `${run.plan.branch} into main`);
  assert.equal(run.valueOf(asked, "Commit"), `${run.mine.headRefOid}\nx, by He`);
  assert.equal(run.valueOf(asked, "Changes"), "130 files, 12 lines added, 3 removed\n\nx.txt (added)\nand 129 more, which GitHub shows");
  assert.equal(run.valueOf(asked, "Checks"), "1 check failed:\nlint\n1 check still running");
  assert.equal(run.valueOf(asked, "Review"), "Changes are requested\n1 conversation not resolved");
  assert.match(run.valueOf(asked, "How"), /^Squash/);
  assert.equal(asked.offer.commit, run.mine.headRefOid);
  assert.deepEqual(run.hub.calls, [], "asking changes nothing on GitHub");
});

test("what GitHub wouldn't merge isn't asked, and never forced", async () => {
  for (const [state, words] of [
    [{ mergeStateStatus: "BLOCKED" }, /required check or review/],
    [{ mergeStateStatus: "BEHIND" }, /behind main/],
    [{ mergeable: "CONFLICTING" }, /conflicts with main/],
    [{ isDraft: true }, /still a draft/],
    [{ state: "CLOSED" }, /is closed/],
  ]) {
    const run = await onPull(state);
    const found = await run.ask();
    assert.ok(!("offer" in found));
    assert.match(found.why, words);
    assert.deepEqual(run.hub.calls, []);
  }
  const run = await onPull();
  assert.match(await why(run.ask("http://github.test/9")), /no such pull request/);
  run.mine.headRefName = "someone/else";
  assert.match(await why(run.ask()), /no such pull request/, "it is another branch's");
  Object.assign(run.mine, { headRefName: run.plan.branch, state: "MERGED" });
  const done = await run.ask();
  assert.deepEqual([done.pullRequest.state, done.why], ["merged", undefined]);
});

test("GitHub gets a moment to work out whether it can be merged", async () => {
  const run = await onPull({ mergeable: "UNKNOWN" });
  run.hub.onRead = () => run.hub.reads > 0 && setTimeout(() => (run.mine.mergeable = "MERGEABLE"), 100);
  assert.ok("offer" in (await run.ask()));
});

test("a yes merges that commit once, also when it is asked for again", async () => {
  const run = await onPull({ checks: checks(["build", "PENDING"]) });
  const { offer } = await run.ask();
  run.mine.checks = checks(["build", "SUCCESS"]);
  const { pullRequest, why } = await run.merge(offer);
  assert.deepEqual([pullRequest.state, pullRequest.headCommit, why], ["merged", offer.commit, undefined]);
  assert.deepEqual(run.hub.calls, [["PUT", "/repos/someone/thing/pulls/1/merge", { sha: offer.commit, merge_method: "squash" }]]);
  assert.equal(run.sent, 1);
  assert.equal((await run.merge(offer)).pullRequest.state, "merged");
  assert.equal(run.hub.calls.length, 1);
});

test("nothing is merged once anything he was told has moved or got worse", async () => {
  const before = { checks: checks(["build", "SUCCESS"], ["lint", "FAILURE"]), reviewDecision: "APPROVED", unresolved: [] };
  for (const [change, words] of [
    [{ headRefOid: "f".repeat(40) }, /New commits arrived/],
    [{ baseRefName: "release" }, /now goes to release/],
    [{ title: "Something else" }, /another title/],
    [{ checks: checks(["build", "FAILURE"], ["lint", "FAILURE"]) }, /check build has failed since/],
    [{ reviewDecision: "CHANGES_REQUESTED" }, /asks for changes/],
    [{ reviewDecision: null }, /approval was taken back/],
    [{ unresolved: [{ isResolved: false }] }, /new review comments/],
    [{ mergeStateStatus: "BLOCKED" }, /doesn't allow this merge yet/],
    [{ mergeable: "CONFLICTING" }, /conflicts/],
    [{ isDraft: true }, /draft/],
    [{ state: "CLOSED" }, /closed/],
  ]) {
    const run = await onPull(before);
    const { offer } = await run.ask();
    Object.assign(run.mine, change);
    assert.match(await why(run.merge(offer)), words);
    assert.deepEqual([run.hub.calls, run.sent], [[], 0]);
  }
  const passing = await onPull({ checks: checks(["build", "SUCCESS"]) });
  const { offer } = await passing.ask();
  passing.mine.checks = checks(["build", "PENDING"]);
  assert.match(await why(passing.merge(offer)), /running again/);
  Object.assign(passing.hub, { squash: false });
  passing.mine.checks = checks(["build", "SUCCESS"]);
  assert.match(await why(passing.merge(offer)), /doesn't allow merging with squash/, "another way of merging is another question");
  assert.deepEqual(passing.hub.calls, []);
});

test("GitHub's own no is told with what it has, and a lost answer is looked up", async () => {
  const run = await onPull();
  const { offer } = await run.ask();
  run.hub.refuse = [405, { message: "Required status check is expected." }];
  const refused = await run.merge(offer);
  assert.deepEqual([refused.pullRequest.state], ["open"]);
  assert.match(refused.why, /didn't merge this/);
  run.hub.refuse = [409, { message: "Head branch was modified." }];
  assert.match(await why(run.merge(offer)), /New commits arrived/);
  run.hub.refuse = undefined;
  run.hub.lose = [502, {}];
  await assert.rejects(run.merge(offer), ({ code }) => code === "unavailable");
  run.hub.calls.length = 0;
  assert.equal((await run.merge(offer)).pullRequest.state, "merged");
  assert.deepEqual(run.hub.calls, [], "it isn't sent twice");
});

test("a merge that is stopped before it goes out never does, and the task's folder needn't be there", async () => {
  const run = await onPull();
  rmSync(run.path, { recursive: true, force: true });
  const { offer } = await run.ask();
  run.hub.onRead = () => run.stop.abort();
  await assert.rejects(run.merge(offer), (error) => error === run.stop.signal.reason);
  assert.deepEqual([run.hub.calls, run.sent], [[], 0]);
});
