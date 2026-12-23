// What a task's work asks before it goes to GitHub, and that only what was agreed to goes there. Against real Git and a stand-in for GitHub's API.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { gitHub } from "./hub.mjs";
import { anew, cleanup, onServer, setUp } from "./task.mjs";
import { git, plainRepo, write } from "./repos.mjs";

const onHub = async () => {
  const run = await onServer();
  run.hub = gitHub(run.bare);
  run.server.api = run.hub.api;
  const connect = () => run.call("github.token", { host: run.server.host, repository: "someone/thing", token: run.server.token });
  await connect();
  run.never = new AbortController().signal;
  run.propose = (more = {}, signal = run.never) => run.harness.propose("task", { title: "Fix the sum", words: `I fixed ${run.path}/x.txt.`, repo: undefined, ...more }, signal);
  run.publish = (offer, signal = run.never) => run.harness.publish("task", offer, signal);
  run.refused = async (asked) => (await asked.then(() => assert.fail("it should be refused"), (error) => error)).extra;
  run.remote = (ref = run.plan.branch) => git(run.bare, "for-each-ref", "--format=%(objectname)", `refs/heads/${ref}`);
  run.posts = () => run.hub.calls.filter(([method]) => method === "POST").length;
  run.again = async () => {
    run.harness = anew(run);
    await run.call("project.open", { path: run.folder });
    await connect();
  };
  cleanup.push(() => run.harness.watches.close());
  return run;
};
const detail = ({ question }, label) => question.details.find((one) => one.label === label)?.value;

test("he sees all that a yes is for, and nothing has left before it", async () => {
  const run = await onHub();
  write(run.path, { "x.txt": "x\n", "src/a.txt": "one\n" });
  const found = await run.propose();
  assert.equal(run.remote(), "");
  assert.equal(run.posts(), 0);
  const { branch, title } = run.plan;
  const commit = git(run.path, "rev-parse", "HEAD");
  assert.deepEqual(found.offer, { repository: `${run.server.host}/someone/thing`, branch, base: "main", commit, title, body: "I fixed x.txt.", last: 0 });
  assert.equal(found.question.title, "Publish this and open a pull request?");
  assert.equal(detail(found, "Pull request"), `${title} (new)`);
  assert.equal(detail(found, "Repository"), `${run.server.host}/someone/thing`);
  assert.equal(detail(found, "Branch"), `${branch} into main`);
  assert.equal(detail(found, "Commit"), `${commit} Fix the sum, by Test Person <person@example.invalid>`);
  assert.equal(detail(found, "Changes"), "2 files, 1 line added, 2 removed\nNot tested\n\nsrc/a.txt\nx.txt (added)");
  assert.equal(detail(found, "Description"), "I fixed x.txt.");
  assert.equal(git(run.path, "status", "--porcelain"), "");
});

test("only the commit he agreed to goes out, once, whatever changed since and however often it is tried", async () => {
  const run = await onHub();
  write(run.path, { "x.txt": "agreed\n" });
  const { offer } = await run.propose();
  write(run.path, { "x.txt": "later\n" });
  await run.call("changes.commit", { message: "Later" });
  write(run.path, { "secret.txt": "not agreed\n" });
  const pull = await run.publish(offer);
  assert.equal(run.remote(), offer.commit);
  assert.equal(git(run.bare, "show", `${run.plan.branch}:x.txt`), "agreed");
  assert.deepEqual([pull.number, pull.state, pull.title, pull.headCommit, pull.base], [1, "open", offer.title, offer.commit, "main"]);
  await run.again();
  assert.equal((await run.publish(offer)).number, 1);
  assert.equal(run.posts(), 1);

  // The rest of it needs a yes of its own, which is for the same pull request.
  const more = await run.propose();
  assert.equal(more.question.title, "Add this to pull request #1?");
  assert.equal(detail(more, "Pull request"), `#1 ${offer.title}`);
  assert.match(detail(more, "Commit"), /2 commits in all:\n.* Fix the sum\n.* Later$/);
  assert.equal(run.remote(), offer.commit);
  run.hub.pulls[0].headRefOid = more.offer.commit;
  assert.equal((await run.publish(more.offer)).number, 1);
  assert.equal(run.posts(), 1);
  assert.deepEqual((await run.propose()).pullRequest.number, 1, "nothing is left to ask about");
});

test("a pull request whose answer got lost, or that a crash came before, isn't opened twice", async () => {
  const run = await onHub();
  write(run.path, { "x.txt": "x\n" });
  const { offer } = await run.propose();
  const { api } = run.server;
  run.server.api = async (method, path, body) => {
    const answer = await api(method, path, body);
    return path.endsWith("/pulls") ? [502, {}] : answer;
  };
  assert.equal((await run.publish(offer)).number, 1);
  assert.equal(run.posts(), 1);

  const crashed = await onHub();
  write(crashed.path, { "x.txt": "x\n" });
  const { offer: pushed } = await crashed.propose();
  await crashed.call("changes.push");
  await crashed.again();
  assert.equal((await crashed.publish(pushed)).headCommit, pushed.commit);
  assert.equal(crashed.posts(), 1);
});

test("without access he isn't asked, and nothing is committed", async () => {
  const run = await onHub();
  write(run.path, { "x.txt": "x\n" });
  await run.call("github.token", { host: run.server.host, repository: "someone/thing", detail: "Connect GitHub first." });
  run.onEvent = (event, params) => event === "github.needed" && run.harness.handle("github.token", { ...params, detail: "Connect GitHub first." });
  assert.equal((await run.refused(run.propose())).detail, "Connect GitHub first.");
  assert.equal(git(run.path, "rev-parse", "HEAD"), run.plan.baseCommit);
  assert.equal(git(run.path, "status", "--porcelain"), "?? x.txt");

  const local = await setUp();
  write(local.path, { "x.txt": "x\n" });
  const ask = () => local.harness.propose("task", { title: "Fix it", words: "", repo: undefined }, new AbortController().signal);
  assert.equal(await ask(), undefined, "there is no GitHub to publish it to");
  git(local.folder, "remote", "add", "origin", plainRepo(local.root, "elsewhere"));
  assert.equal(await ask(), undefined);
  assert.equal(git(local.path, "rev-parse", "HEAD"), local.plan.baseCommit);
});

test("a yes doesn't count for a repository, branch or pull request that is another one by now", async () => {
  const run = await onHub();
  assert.equal(await run.propose(), undefined, "nothing changed");
  write(run.path, { "x.txt": "x\n" });
  assert.equal((await run.refused(run.propose({ repo: "someone/other" }))).reason, "otherRepository");
  const { offer } = await run.propose({ repo: "Someone/Thing" });
  git(run.folder, "remote", "set-url", "origin", `http://${run.server.host}/someone/other.git`);
  assert.equal((await run.refused(run.publish(offer))).reason, "otherRepository");
  git(run.folder, "remote", "set-url", "origin", `http://${run.server.host}/someone/thing.git`);
  run.hub.pulls.push({ number: 1, title: "Someone's", state: "CLOSED", headRefName: offer.branch, headRefOid: "0".repeat(40), baseRefName: "main" });
  assert.equal((await run.refused(run.publish(offer))).reason, "pullRequestChanged");
  assert.equal(run.remote(), "");

  // Asked again, he agrees to a new one beside the closed one.
  const next = await run.propose();
  assert.equal(next.offer.last, 1);
  assert.equal((await run.publish(next.offer)).number, 2);
  write(run.path, { "x.txt": "more\n" });
  const more = await run.propose();
  assert.equal(more.offer.number, 2);
  run.hub.pulls[1].baseRefName = "release";
  assert.equal((await run.refused(run.publish(more.offer))).reason, "baseChanged");
  Object.assign(run.hub.pulls[1], { baseRefName: "main", state: "MERGED" });
  assert.equal((await run.refused(run.publish(more.offer))).reason, "pullRequestChanged");
  assert.equal(run.remote(), next.offer.commit);
});

test("commits that someone else pushed there are never overwritten", async () => {
  const run = await onHub();
  write(run.path, { "x.txt": "x\n" });
  const { offer } = await run.propose();
  const other = join(run.root, "other");
  git(run.root, "clone", "-q", run.bare, other);
  git(other, "checkout", "-qb", run.plan.branch);
  git(other, "commit", "-q", "--allow-empty", "-m", "theirs");
  git(other, "push", "-q", "origin", run.plan.branch);
  const theirs = run.remote();
  assert.equal((await run.refused(run.publish(offer))).reason, "diverged");
  assert.equal(run.remote(), theirs);
  assert.equal(run.posts(), 0);
});

test("a Stop keeps back what hasn't gone out, and says what has", async () => {
  const run = await onHub();
  write(run.path, { "x.txt": "x\n" });
  const early = new AbortController();
  early.abort();
  await assert.rejects(run.propose({}, early.signal), { name: "AbortError" });
  const { offer } = await run.propose();
  await assert.rejects(run.publish(offer, early.signal), { name: "AbortError" });
  assert.equal(run.remote(), "");

  const { api } = run.server;
  const late = new AbortController();
  const seen = run.server.seen.length;
  run.server.api = async (...asked) => api(...asked);
  const push = run.harness.publish("task", offer, late.signal);
  while (run.server.seen.length === seen) await new Promise((done) => setTimeout(done, 1));
  late.abort();
  const { reason, detail: said } = await run.refused(push);
  assert.equal(reason, "stopped");
  assert.match(said, /^Stopped (while|after)/);
  assert.equal(run.posts(), 0, "no pull request follows");
});
