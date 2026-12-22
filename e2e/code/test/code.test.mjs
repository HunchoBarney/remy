import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { makeRepo, repoKinds, startCode } from "../index.mjs";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "remy-rig-code-")));
after(() => rmSync(scratch, { recursive: true, force: true }));
const LIVE = ["starting", "running", "waiting", "stopping"];

/** Code opened as the page opens it, following the newest snapshot. */
const open = async (t, options) => {
  const page = { snapshots: [], repo: undefined, state: { revision: -1 } };
  const take = (snapshot) => {
    page.snapshots.push(snapshot);
    if (snapshot.revision >= page.state.revision) page.state = snapshot;
  };
  const code = await startCode({ signedIn: true, onSnapshot: take, pickFolder: () => page.repo, confirm: () => true, ...options });
  t.after(() => code.close());
  page.code = code;
  page.send = async (command) => {
    const thread = page.state.threads?.find(({ id }) => id === command.threadId);
    const { rejection, ...snapshot } = await code.perform({ command, revision: page.state.revision, ...(thread && { turnId: thread.turnId }) });
    take(snapshot);
    return rejection;
  };
  page.until = async (what, check, seconds = 60) => {
    const deadline = Date.now() + seconds * 1000;
    while (!check(page.state)) {
      if (Date.now() > deadline) throw new Error("Timed out waiting for " + what + ": " + JSON.stringify(page.state).slice(0, 2000));
      await sleep(50);
    }
  };
  page.finished = () => page.until("the task to end", ({ threads }) => !LIVE.includes(threads.at(-1).status));
  page.ask = async (text, more) => {
    assert.equal(await page.send({ type: "send", folderId: page.state.folders[0].id, text, ...more }), undefined);
  };
  await page.send({ type: "refresh" });
  await page.send({ type: "wake" });
  return page;
};

const place = (name) => ({ dir: join(scratch, name), account: randomUUID() });
const answerOf = (thread) => thread.steps.filter(({ kind }) => kind === "assistant").map(({ text }) => text).join("");

test("pick a folder, ask, and get an answer read from the real files; a restart keeps the task", async (t) => {
  const where = place("smoke");
  const page = await open(t, where);
  assert.equal(page.state.codex, "ready");
  page.repo = makeRepo(join(scratch, "smoke-repo")).path;
  assert.equal(await page.send({ type: "chooseFolder" }), undefined);
  await page.ask("What does src/router.ts do?");
  await page.finished();
  const [thread] = page.state.threads;
  assert.equal(thread.status, "completed");
  assert.match(answerOf(thread), /notes-api/);
  assert.ok(new Set(page.snapshots.map(({ threads }) => threads[0]?.steps.length)).size > 3, "steps arrive one by one");
  assert.ok(page.code.codexFrames().some(({ frame }) => frame?.params?.item?.aggregatedOutput?.includes("notFound")), "the file was really read");

  assert.deepEqual(await page.code.close(), { confirmed: true, leftRunning: 0 });
  const again = await open(t, where);
  assert.equal(again.state.threads[0].id, thread.id);
  await again.ask("And the tests?", { threadId: thread.id });
  await again.finished();
  assert.equal(again.state.threads[0].status, "completed");
  assert.match(answerOf(again.state.threads[0]), /Earlier you asked: "What does src\/router\.ts do\?"/);
});

test("Stop ends a task part way", async (t) => {
  const page = await open(t, place("stop"));
  page.repo = makeRepo(join(scratch, "stop-repo")).path;
  await page.send({ type: "chooseFolder" });
  await page.ask("Explain this slowly");
  await page.until("a step", ({ threads }) => threads[0].steps.length > 4);
  assert.equal(await page.send({ type: "stop", threadId: page.state.threads[0].id }), undefined);
  assert.equal(page.state.threads[0].status, "interrupted");
  assert.ok(page.code.codexFrames().some(({ direction, frame }) => direction === "in" && frame.method === "turn/interrupt"));
});

test("an approval asks the person twice, runs the command and shows a real diff", async (t) => {
  const asked = [];
  const page = await open(t, { ...place("approval"), editing: true, confirm: (detail) => asked.push(detail) > 0 });
  page.repo = makeRepo(join(scratch, "approval-repo")).path;
  await page.send({ type: "chooseFolder" });
  assert.equal(await page.send({ type: "mode", folderId: page.state.folders[0].id, mode: "edit" }), undefined);
  await page.ask("Add a note to src/router.ts and ask me first");
  await page.until("the approval", ({ threads }) => threads[0].approval);
  const [{ id, approval }] = page.state.threads;
  assert.equal(await page.send({ type: "answer", threadId: id, approvalId: approval.id, allow: true }), undefined);
  await page.finished();
  assert.equal(asked.at(-1), approval.detail);
  assert.equal(await page.send({ type: "review", threadId: id }), undefined);
  assert.match(page.state.threads[0].diff, /\+\+\+ b\/approved-at\.txt/);
  assert.match(page.state.threads[0].diff, /\+\/\/ Add a note to src\/router\.ts/);
});

test("signing in from signed out", async (t) => {
  const opened = [];
  const page = await open(t, { ...place("signin"), signedIn: false, onOpen: (url) => opened.push(url) });
  assert.equal(page.state.codex, "signedOut");
  assert.equal(await page.send({ type: "connect" }), undefined);
  assert.match(opened[0], /^https:\/\/auth\.openai\.com\//);
  await page.code.signIn();
  await page.until("the account", ({ codex }) => codex === "ready");
  assert.equal(page.state.codexAccount, "person@example.invalid");
});

test("which repositories Code takes (recorded, not judged)", async (t) => {
  const page = await open(t, place("repos"));
  const outcomes = {};
  for (const kind of repoKinds) {
    page.repo = makeRepo(join(scratch, "repo-" + kind), kind).path;
    const pick = await page.send({ type: "chooseFolder" });
    if (pick) {
      outcomes[kind] = { picked: pick };
      continue;
    }
    const folder = page.state.folders.find(({ path }) => path === page.repo);
    const send = await page.send({ type: "send", folderId: folder.id, text: "What is this?" });
    if (!send) await page.finished();
    await page.send({ type: "refresh" });
    const thread = page.state.threads.at(-1);
    outcomes[kind] = { picked: true, task: send ?? thread.status, ...(thread?.error && { error: thread.error }) };
  }
  t.diagnostic(JSON.stringify(outcomes));
  assert.deepEqual(Object.keys(outcomes), repoKinds);
  assert.deepEqual(outcomes.app, { picked: true, task: "completed" });
});
