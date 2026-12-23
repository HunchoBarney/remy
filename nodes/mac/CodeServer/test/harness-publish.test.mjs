// What a task's work asks before it goes to GitHub, and that only what was agreed to goes there. Against real Git and a stand-in for GitHub's API.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { gitHub } from "./hub.mjs";
import { anew, cleanup, onServer, setUp } from "./task.mjs";
import { git, plainRepo, write } from "./repos.mjs";

const onHub = async (prepare) => {
  const run = await onServer(undefined, prepare);
  run.hub = gitHub(run.bare);
  run.server.api = run.hub.api;
  const connect = () => run.call("github.token", { host: run.server.host, repository: "someone/thing", token: run.server.token });
  await connect();
  run.never = new AbortController().signal;
  run.propose = (more = {}, signal = run.never) => run.harness.propose("task", { title: "Fix the sum", words: `I fixed ${run.path}/x.txt.`, repo: undefined, ...more }, signal);
  run.published = (offer, signal = run.never) => run.harness.publish("task", offer, signal);
  run.publish = async (offer) => (await run.published(offer)).pullRequest;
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
  const { reason, detail: said } = await run.refused(run.publish(offer));
  assert.equal(reason, "offline");
  assert.match(said, /is on GitHub, and its pull request may be open already/);
  assert.equal((await run.publish(offer)).number, 1, "trying again finds it");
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
  await assert.rejects(run.published(offer, early.signal), { name: "AbortError" });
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
  assert.match(said, /^Stopped while publishing\./);
  assert.equal(run.posts(), 0, "no pull request follows");
});

/** Someone else's commit on the branch, on top of what is there. */
const theirs = ({ root, bare, plan }) => {
  const other = join(root, "theirs");
  git(root, "clone", "-q", bare, other);
  git(other, "checkout", "-q", plan.branch);
  git(other, "commit", "-q", "--allow-empty", "-m", "theirs");
  git(other, "push", "-q", "origin", plan.branch);
  return git(other, "rev-parse", "HEAD");
};

test("a Stop while GitHub wants another token sends nothing more", async () => {
  const run = await onHub();
  write(run.path, { "x.txt": "x\n" });
  const { offer } = await run.propose();
  const stop = new AbortController();
  const { api } = run.server;
  let posts = 0;
  run.server.api = async (method, path, body) => (method === "POST" && path.endsWith("/pulls") ? (posts++, [401, {}]) : api(method, path, body));
  run.onEvent = (event) => {
    if (event !== "github.needed") return;
    stop.abort();
    void run.call("github.token", { host: run.server.host, repository: "someone/thing", token: run.server.token });
  };
  const { reason, detail: said } = await run.refused(run.published(offer, stop.signal));
  assert.equal(reason, "stopped");
  assert.match(said, /is on GitHub, but its pull request isn't there yet/);
  assert.equal(posts, 1);
  assert.equal(run.posts(), 0);
});

test("a commit that someone else pushed meanwhile never passes for the one he agreed to", async () => {
  const run = await onHub();
  write(run.path, { "x.txt": "x\n" });
  const { offer } = await run.propose();
  const { api } = run.server;
  let head;
  run.server.api = async (method, path, body) => {
    if (!head && run.remote() === offer.commit) head = theirs(run);
    return api(method, path, body);
  };
  assert.equal((await run.refused(run.publish(offer))).reason, "headMoved");
  assert.equal(run.posts(), 0);
  assert.equal(run.remote(), head);

  // Right while it is opened, which GitHub can't be asked to rule out.
  const late = await onHub();
  write(late.path, { "x.txt": "x\n" });
  const { offer: other } = await late.propose();
  const { api: before } = late.server;
  late.server.api = async (method, path, body) => {
    if (path.endsWith("/pulls")) theirs(late);
    return before(method, path, body);
  };
  const { pullRequest, why } = await late.published(other);
  assert.equal(pullRequest.headCommit, late.remote());
  assert.match(why, /^Pull request #1 has [0-9a-f]{8} into main on GitHub now, which isn't what you said yes to/);
});

test("only the pull request he agreed to counts as his, at the commit GitHub says it has", async () => {
  const run = await onHub();
  write(run.path, { "x.txt": "x\n" });
  const { offer } = await run.propose();
  await run.call("changes.push");
  run.hub.pulls.push({ number: 1, title: "To another branch", headRefName: offer.branch, headRefOid: offer.commit, baseRefName: "release" });
  assert.equal((await run.refused(run.publish(offer))).reason, "pullRequestChanged");
  run.hub.pulls[0].baseRefName = "main";
  write(run.path, { "x.txt": "more\n" });
  const { offer: more } = await run.propose();
  assert.equal(more.number, 1);
  run.hub.pulls[0].state = "CLOSED";
  run.hub.pulls.push({ number: 2, title: "Another", headRefName: offer.branch, headRefOid: "c".repeat(40), baseRefName: "main" });
  assert.equal((await run.refused(run.publish(more))).reason, "pullRequestChanged");
  assert.equal(run.remote(), offer.commit);
});

test("a push that would change several pull requests, or has nowhere to go, isn't made", async () => {
  const run = await onHub();
  write(run.path, { "x.txt": "x\n" });
  const { offer } = await run.propose();
  const both = ["main", "release"].map((baseRefName, at) => ({ number: at + 1, title: baseRefName, headRefName: offer.branch, headRefOid: "0".repeat(40), baseRefName }));
  run.hub.pulls.push(...both);
  assert.equal((await run.refused(run.propose())).reason, "sharedBranch");
  assert.equal((await run.refused(run.publish(offer))).reason, "sharedBranch");
  run.hub.pulls.length = 0;
  git(run.bare, "branch", "-m", "main", "trunk");
  assert.equal((await run.refused(run.publish(offer))).reason, "unknownBase");
  assert.equal(run.remote(), "");
});

test("a push whose answer got lost may have arrived, and is found when it is tried again", async () => {
  const run = await onHub();
  write(run.path, { "x.txt": "x\n" });
  const { offer } = await run.propose();
  run.server.cut = (path) => path.endsWith("/git-receive-pack");
  const error = await run.publish(offer).then(() => assert.fail("it should fail"), (caught) => caught);
  assert.equal(error.code, "unavailable");
  assert.match(error.extra.detail, /may be on GitHub already/);
  assert.equal(run.remote(), offer.commit);
  run.server.cut = undefined;
  assert.equal((await run.publish(offer)).headCommit, offer.commit);
  assert.equal(run.posts(), 1);

  // Git tries it again by itself, and is refused because it is there.
  const once = await onHub();
  write(once.path, { "x.txt": "x\n" });
  const { offer: other } = await once.propose();
  let cuts = 0;
  once.server.cut = (path) => path.endsWith("/git-receive-pack") && ++cuts === 1;
  assert.equal((await once.publish(other)).headCommit, other.commit);
  assert.equal(once.posts(), 1);
});

test("the question names every file and commit that would leave, or isn't asked", async () => {
  const run = await onHub();
  write(run.path, { "passing.txt": "readable in the history\n" });
  await run.call("changes.commit", { message: "One\n\nWith more to say." });
  rmSync(join(run.path, "passing.txt"));
  const names = Array.from({ length: 150 }, (_, at) => `file-${at}-${"x".repeat(80)}.txt`);
  write(run.path, Object.fromEntries(names.map((name) => [name, "text\n"])));
  const { question } = await run.propose();
  const all = question.details.filter(({ label }) => label.startsWith("Changes")).map(({ value }) => value).join("\n");
  for (const name of names) assert.ok(all.includes(`${name} (added)`), name);
  assert.match(detail({ question }, "Also in its history"), /passing\.txt/);
  assert.match(detail({ question }, "Commit"), /2 commits in all:\n.* Fix the sum\n.* One\nWith more to say\.$/);
  assert.ok(question.details.length <= 20 && question.details.every(({ value }) => value.length <= 8_000));

  write(run.path, Object.fromEntries(Array.from({ length: 1_000 }, (_, at) => [`more-${at}-${"y".repeat(180)}.txt`, "text\n"])));
  assert.equal((await run.refused(run.propose())).reason, "tooMuch");
});

test("nothing public says where things are on his computer", async () => {
  const run = await onHub();
  write(run.path, { "x.txt": "x\n" });
  const { offer, question } = await run.propose({ title: `Fix ${run.folder}/x.txt`, words: `See ${run.path}/x.txt, ${run.folder}/README.md, ${run.home}/notes and /Users/someone.else/Downloads/log.txt.` });
  assert.equal(offer.body, "See x.txt, README.md, ~/notes and ~/Downloads/log.txt.");
  assert.match(detail({ question }, "Commit"), / Fix x\.txt, by /);
  assert.equal(git(run.path, "log", "-1", "--format=%s"), "Fix x.txt");
});

test("taking back all that was published is something to publish", async () => {
  const run = await onHub();
  write(run.path, { "x.txt": "x\n" });
  const { offer } = await run.propose();
  await run.publish(offer);
  rmSync(join(run.path, "x.txt"));
  const { offer: undo, question } = await run.propose();
  assert.equal(question.title, "Add this to pull request #1?");
  assert.match(detail({ question }, "Changes"), /x\.txt \(deleted\)/);
  const { api } = run.server;
  run.server.api = async (...call) => {
    run.hub.pulls[0].headRefOid = run.remote();
    return api(...call);
  };
  assert.equal((await run.publish(undo)).headCommit, undo.commit);
  assert.equal(git(run.bare, "ls-tree", "--name-only", run.plan.branch), git(run.bare, "ls-tree", "--name-only", "main"));
});

test("after a wait for another token, GitHub is looked at again before anything is sent", async () => {
  // Someone pushes while the pull request waits for it.
  const run = await onHub();
  write(run.path, { "x.txt": "x\n" });
  const { offer } = await run.propose();
  const { api } = run.server;
  let posts = 0;
  run.server.api = async (method, path, body) => (path.endsWith("/pulls") && ++posts === 1 ? [401, {}] : api(method, path, body));
  const give = () => void run.call("github.token", { host: run.server.host, repository: "someone/thing", token: run.server.token });
  run.onEvent = (event) => event === "github.needed" && (theirs(run), give());
  assert.equal((await run.refused(run.publish(offer))).reason, "headMoved");
  assert.equal(posts, 1);
  assert.equal(run.posts(), 0);

  // Without that it goes on with the new one.
  const calm = await onHub();
  write(calm.path, { "x.txt": "x\n" });
  const { offer: other } = await calm.propose();
  const { api: before } = calm.server;
  let asked = 0;
  calm.server.api = async (method, path, body) => (path.endsWith("/pulls") && ++asked === 1 ? [401, {}] : before(method, path, body));
  calm.onEvent = (event) => event === "github.needed" && void calm.call("github.token", { host: calm.server.host, repository: "someone/thing", token: calm.server.token });
  assert.equal((await calm.publish(other)).headCommit, other.commit);
  assert.equal(calm.posts(), 1);

  // Someone opens pull requests for the branch while the push waits for it.
  const push = await onHub();
  write(push.path, { "x.txt": "x\n" });
  const { offer: shared } = await push.propose();
  const { api: answer } = push.server;
  push.server.api = async (...call) => {
    const said = await answer(...call);
    push.server.token = "second-token";
    return said;
  };
  push.onEvent = (event) => {
    if (event !== "github.needed") return;
    push.hub.pulls.push(...["main", "release"].map((baseRefName, at) => ({ number: at + 1, title: baseRefName, headRefName: shared.branch, headRefOid: "0".repeat(40), baseRefName })));
    void push.call("github.token", { host: push.server.host, repository: "someone/thing", token: "second-token" });
  };
  assert.equal((await push.refused(push.publish(shared))).reason, "sharedBranch");
  assert.equal(push.remote(), "");
});

test("what GitHub still shows from before the push isn't taken for someone else's", async () => {
  const run = await onHub();
  const { api } = run.server;
  let behind = 0;
  let earlier = null;
  run.server.api = async (method, path, body) => {
    const [status, answer] = await api(method, path, body);
    const { head } = answer.data?.repository ?? {};
    if (head && head.target.oid !== earlier?.target.oid && behind-- > 0) answer.data.repository.head = earlier;
    return [status, answer];
  };
  write(run.path, { "x.txt": "x\n" });
  const { offer } = await run.propose();
  behind = 2;
  assert.equal((await run.publish(offer)).headCommit, offer.commit);
  assert.equal(run.posts(), 1);

  earlier = { target: { oid: offer.commit } };
  write(run.path, { "x.txt": "more\n" });
  const { offer: more } = await run.propose();
  behind = 2;
  const update = run.published(more);
  while (run.remote() !== more.commit || behind > 0) await new Promise((done) => setTimeout(done, 10));
  run.hub.pulls[0].headRefOid = more.commit;
  const { pullRequest, why } = await update;
  assert.deepEqual([pullRequest.headCommit, why], [more.commit, undefined]);
});

test("someone else's pull request for the same commit isn't the one he agreed to", async () => {
  for (const theirs of [{ title: "Another" }, { isDraft: true }, { body: "Other words" }]) {
    const run = await onHub();
    write(run.path, { "x.txt": "x\n" });
    const { offer } = await run.propose();
    await run.call("changes.push");
    run.hub.pulls.push({ number: 1, title: offer.title, body: offer.body, headRefName: offer.branch, headRefOid: offer.commit, baseRefName: "main", ...theirs });
    assert.equal((await run.refused(run.publish(offer))).reason, "pullRequestChanged");
    assert.equal(run.posts(), 0);
  }
});

test("commits of his own that GitHub never had are shown with their files", async () => {
  const run = await onHub((folder) => {
    git(folder, "checkout", "-qb", "feature");
    write(folder, { "own.txt": "his\n" });
    git(folder, "add", "own.txt");
    git(folder, "commit", "-qm", "My work");
    git(folder, "remote", "set-head", "origin", "--delete");
    git(folder, "update-ref", "-d", "refs/remotes/origin/main");
  });
  assert.equal(git(run.folder, "for-each-ref", "refs/remotes"), "");
  write(run.path, { "x.txt": "x\n" });
  const found = await run.propose();
  assert.equal(found.offer.base, "main");
  assert.match(detail(found, "Changes"), /^2 files, .*own\.txt \(added\)\nx\.txt \(added\)$/s);
  assert.match(detail(found, "Goes along"), /^1 commit from .* My work$/s);
  assert.deepEqual(git(run.path, "diff", "--name-only", "origin/main...HEAD").split("\n"), ["own.txt", "x.txt"]);
});

test("other folders of his computer aren't named in public either", async () => {
  const run = await onHub();
  write(run.path, { "x.txt": "x\n" });
  const { offer, question } = await run.propose({
    title: "Fix /private/var/folders/tt/example/T/report.txt",
    words: "Read /private/var/folders/tt/example/T/report.txt, [it](/Volumes/Work/Private/client.json:12), `/Volumes/My Disk/Client X/plan.md` and /tmp/a\\ b/log.txt. See https://example.com/tmp/page, src/private/var/x and ./tmp/y.",
  });
  assert.equal(offer.body, "Read report.txt, [it](client.json:12), `plan.md` and log.txt. See https://example.com/tmp/page, src/private/var/x and ./tmp/y.");
  assert.match(detail({ question }, "Commit"), / Fix report\.txt, by /);
});
