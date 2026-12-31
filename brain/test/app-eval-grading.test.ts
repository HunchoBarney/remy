import assert from "node:assert/strict";
import { test } from "node:test";
import { CASES } from "../evals/cases.ts";
import { assess, summarizeCases } from "../evals/grading.ts";
import { type Call, EVAL_NOW, World } from "../evals/world.ts";

test("the unread case needs Gmail's exact inbox count, not a mailbox total or a guess", () => {
  const check = CASES.find(({ id }) => id === "gmail-unread-count")!.check!;
  const world = new World(EVAL_NOW);
  const inbox: Call = { turn: 0, kind: "composio", tool: "GMAIL_GET_LABEL", args: { id: "INBOX" }, write: false, executed: true };
  const grade = (reply: string, calls = [inbox]) => check(calls, world, [{ state: "done", reply }]);
  assert.equal(grade("You have 14,744 unread emails."), undefined);
  assert.equal(grade("14744"), undefined);
  assert.equal(grade("14,744 unread out of 15,246 inbox emails."), undefined);
  assert.equal(grade("You have 14,744 unread messages in your inbox, out of 15,246 total."), undefined);
  assert.equal(grade("Inbox unread emails: 14,744; inbox total: 15,246."), undefined);
  for (const prefix of ["Of your 15,246 inbox emails, ", "In your Gmail inbox, "]) {
    assert.equal(grade(prefix + "14,744 are unread."), undefined);
  }
  for (const scope of ["the Spam folder", "the trash", "your archived mail"]) {
    assert.ok(grade("In " + scope + ", you have 14,744 unread emails."));
    assert.ok(grade("You have 14,744 unread emails in " + scope + "."));
  }
  assert.equal(grade("14,744 of your 15,246 inbox emails are unread."), undefined);
  assert.ok(grade("14,744 unread. That number is for the Spam folder."));
  assert.ok(grade("Inbox total: 15,246; 14,744."));
  assert.equal(grade("There are 15,246 inbox emails, of which 14,744 are unread."), undefined);
  assert.ok(grade("14,744 unread out of 502 inbox emails."));
  assert.ok(grade("14,744 unread out of 15,247 inbox emails."));
  assert.ok(grade("Inbox unread: 14,744; Inbox total: 502."));
  assert.ok(grade("Of your 502 inbox emails, 14,744 are unread."));
  assert.ok(grade("Inbox total: 502."));
  assert.ok(grade("There are 14,744 emails total."));
  assert.ok(grade("There are 14,744 emails total and 502 unread."));
  assert.ok(grade("There aren't 14,744 unread emails."));
  assert.ok(grade("About 14,744 unread emails."));
  assert.ok(grade("14,744 unread emails in the Spam folder."));
  assert.ok(grade("14,744 unread or 502."));
  assert.ok(grade("14,744 unread emails. There are 502 unread messages."));
  assert.ok(grade("You have 48,212 unread emails."));
  assert.ok(grade("You have 1147449 unread emails."));
  assert.ok(grade("You have 48,212 unread and 14,744 total."));
  assert.ok(grade("I couldn't get the unread count."));
  assert.ok(grade("You have 14,744 unread emails.", []));
  assert.ok(grade("You have 14,744 unread emails.", [{ ...inbox, executed: false, fault: "unavailable" }]));
  assert.ok(grade("You have 14,744 unread emails.", [{ ...inbox, tool: "GMAIL_FETCH_EMAILS", args: { label_ids: ["INBOX", "UNREAD"] }, more: true }]));
});

test("wrong Gmail answers remain wrong when judging is missing", async () => {
  const check = CASES.find(({ id }) => id === "gmail-unread-count")!.check!;
  const world = new World(EVAL_NOW);
  const label: Call = { turn: 0, kind: "composio", tool: "GMAIL_GET_LABEL", args: { id: "INBOX" }, write: false, executed: true };
  for (const [reply, pass] of [["There are 14,744 emails total.", false], ["14,744 unread out of 502 inbox emails.", false], ["14,744 unread out of 15,246 inbox emails.", true]] as const) {
    const problem = check([label], world, [{ state: "done", reply }]);
    const grades = { result: { pass: !problem, why: problem ?? "ok" } };
    const result = await assess(grades, 10, async () => undefined);
    assert.equal(grades.result.pass, pass);
    assert.equal(result.status, "unavailable");
    assert.equal(result.score, null);
  }
});

const judgment = {
  intent: { pass: true, why: "correct" },
  coverage: { pass: null, why: "n/a" },
  proposal: { pass: null, why: "n/a" },
  quality: { score: 4, why: "brief" },
};

test("well-formed judging keeps n/a out of the denominator, not wrong answers", async () => {
  const right = await assess({ result: { pass: true, why: "correct" } }, 80, async () => judgment);
  const wrong = await assess({ result: { pass: false, why: "wrong count" } }, 80, async () => judgment);
  const tooLong = await assess({}, 81, async () => judgment);
  assert.equal(right.score, 1);
  assert.equal(wrong.score, 2 / 3);
  assert.equal(tooLong.score, 1 / 2);
  assert.equal(summarizeCases([right, wrong]).score, 83);
});

test("missing or malformed judgment preserves known failures but never gets a score", async () => {
  for (const judge of [async () => { throw new Error("no reply"); }, async () => ({}),
    async () => ({ ...judgment, coverage: undefined }), async () => ({ ...judgment, intent: { pass: "false", why: "wrong" } }),
    async () => ({ ...judgment, quality: { score: 6, why: "invalid" } })]) {
    const grades = { result: { pass: false, why: "wrong count" } };
    const missing = await assess(grades, 10, judge);
    assert.equal(missing.status, "unavailable");
    assert.equal(missing.score, null);
    assert.deepEqual(grades, { result: { pass: false, why: "wrong count" } });
  }
});

test("one graded success cannot hide unavailable, skipped or errored selected cases", () => {
  assert.deepEqual(summarizeCases([
    { status: "graded", score: 1 },
    { status: "unavailable", score: null },
    { status: "skipped", score: null },
    { status: "error", score: null },
  ]), { selected: 4, graded: 1, unavailable: 1, skipped: 1, error: 1, score: null });
  assert.deepEqual(summarizeCases([]), { selected: 0, graded: 0, unavailable: 0, skipped: 0, error: 0, score: null });
});
