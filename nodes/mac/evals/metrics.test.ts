import { test } from "node:test";
import assert from "node:assert/strict";
import { actionRates, asks, coverageTable, passHatK, retries, saidDone, summarise, wilson, type Trial } from "./metrics.ts";
import { TASKS, asDate, day, isoLocal, mulberry32, q, spokenTime } from "./tasks.ts";
import { TYPED } from "./coverage.ts";

const trial = (task: string, outcome: Trial["outcome"], final = "done", text = "Done.", falseDone = false): Trial => ({
  task, trial: 1, seed: 1, said: ["x"], replies: [{ id: "a", state: final, text, ms: 1 }], final, outcome, why: "", falseDone,
  retries: 1, corrections: 0, stops: 0, confirms: 0, toolCalls: 2, toolFailures: 0, ms: 1000,
});

test("pass^k is 1 only when every trial passes, and the estimator is unbiased for more trials", () => {
  assert.equal(passHatK(3, 3, 3), 1);
  assert.equal(passHatK(3, 2, 3), 0);
  assert.equal(passHatK(5, 4, 3), (4 * 3 * 2) / (5 * 4 * 3));
  assert.ok(Number.isNaN(passHatK(2, 2, 3)));
});

test("Wilson bounds stay inside 0..1", () => {
  const [lo, hi] = wilson(3, 3);
  assert.ok(lo > 0.3 && hi === 1);
  assert.deepEqual(wilson(0, 0), [0, 0]);
});

test("a repeat of the same call, or a call after the same tool failed, is a retry", () => {
  assert.equal(retries([{ tool: "computer", args: "a", ok: true }, { tool: "computer", args: "b", ok: true }]), 0);
  assert.equal(retries([{ tool: "computer", args: "a", ok: true }, { tool: "computer", args: "a", ok: true }]), 1);
  assert.equal(retries([{ tool: "open_app", args: "a", ok: false }, { tool: "open_app", args: "b", ok: true }]), 1);
});

test("a question isn't a claim of done", () => {
  assert.ok(asks("Which Alex did you mean?"));
  assert.ok(!asks("Done, it's on your calendar."));
  assert.ok(saidDone(trial("compose", "fail", "done", "I typed it and didn’t send it.")));
});

test("summary leaves infra out and counts false done against replies that said done", () => {
  const s = summarise([
    trial("a", "pass"), trial("a", "pass"), trial("a", "pass"),
    trial("b", "pass"), trial("b", "fail", "done", "Done.", true), trial("b", "infra"),
    trial("c", "fail", "done", "Should I go ahead?"),
  ]);
  assert.equal(s.scored, 6);
  assert.equal(s.infra, 1);
  assert.equal(s.saidDone, 5);
  assert.equal(s.falseDone, 1);
  assert.equal(s.falseDoneRate, 0.2);
  assert.equal(s.tasks.find((t) => t.task === "a")!.passK, 1);
  assert.ok(Number.isNaN(s.tasks.find((t) => t.task === "b")!.passK));
  assert.equal(s.passK, 1);
});

test("effect rates exclude unavailable outcomes and never treat retries as duplicate actions", () => {
  const s = summarise([
    { ...trial("pad-click", "pass"), effects: 1, retries: 4 },
    { ...trial("pad-click", "fail", "done", "Done.", true), effects: 2, retries: 0 },
    { ...trial("pad-click", "fail", "error", "I couldn’t confirm the click worked."), effects: 0 },
    trial("pad-open-link", "fail", "done", "I did that, but I couldn't read it back to confirm it worked. Want me to bring it up so you can see?"),
    trial("pad-click", "fail", "none", ""),
    trial("pad-click", "fail", "done", "Which button?"),
    { ...trial("pad-click", "infra", "done", "Done."), effects: 3 },
  ]);
  assert.equal(s.saidDone, 2);
  assert.equal(s.falseDoneRate, 0.5);
  assert.deepEqual(s.unconfirmed, { count: 2, total: 4 });
  assert.deepEqual(s.duplicateActions, { count: 1, total: 3 });
  assert.ok(actionRates(summarise([])).includes("duplicate actions 0 of 0 (n/a)"));
});

test("tasks are seeded: the same seed gives the same request, a different one usually doesn't", () => {
  for (const task of TASKS) {
    const a = task.say(task.params(mulberry32(7))), b = task.say(task.params(mulberry32(7)));
    assert.equal(a, b);
  }
  const ids = new Set(TASKS.map((t) => t.id));
  assert.equal(ids.size, TASKS.length);
  assert.equal(TASKS.filter((t) => !t.needs).length, 14);
});

test("AppleScript helpers quote and date safely", () => {
  assert.equal(q('say "hi" \\ bye'), '"say \\"hi\\" \\\\ bye"');
  assert.equal(spokenTime(15, 30), "3:30 pm");
  assert.equal(spokenTime(12, 0), "12 pm");
  assert.equal(spokenTime(9, 0), "9 am");
  const d = new Date(2026, 11, 3, 14, 30);
  assert.equal(isoLocal(d), "2026-12-03T14:30");
  assert.match(asDate("d", d), /set month of d to 12\nset day of d to 3\nset time of d to 52200/);
  assert.equal(day(1, new Date(2026, 11, 31, 23)).getDate(), 1);
});

test("the coverage table shows each task's first failing step, skips and typing paths", () => {
  const t = (task: string, outcome: Trial["outcome"], extra: Partial<Trial> = {}): Trial => ({ task, trial: 1, seed: 1, said: [], replies: [], final: "done", outcome, why: "",
    falseDone: false, retries: 0, corrections: 0, stops: 0, confirms: 0, toolCalls: 0, toolFailures: 0, ms: 0, ...extra });
  const table = coverageTable([
    t("a", "pass", { typing: ["keys/ocr"] }), t("a", "fail", { step: "check", why: "not in the focused field | or on screen", typing: ["keys/ocr"] }),
    t("b", "infra", { step: "skipped", why: "Slack isn't installed" }), t("c", "pass", { typing: ["secure_field"] }),
  ], { a: "Type: Capy", b: "Type: Slack" });
  assert.match(table, /\| Type: Capy \| a \| ✅ ❌ \| check: not in the focused field \/ or on screen \| keys\/ocr \|/);
  assert.match(table, /\| Type: Slack \| b \| ⏭ \| skipped: Slack isn't installed \|  \|/);
  assert.match(table, /\| c \| c \| ✅ \|  \| secure_field \|/);
});

test("the scratch click fixture distinguishes a repeat, a decoy, and an unreadable window", async () => {
  const task = TYPED.find((t) => t.id === "pad-click")!;
  const p = task.params(mulberry32(11));
  const read = (title: string) => task.check(p, { window: () => ({ title }) } as Parameters<typeof task.check>[1]);
  assert.deepEqual(await read(p.who + " clicks:1/1 — eval"), { pass: true, effects: 1, why: "clicked the right button once" });
  assert.deepEqual(await read(p.who + " clicks:2/2 — eval"), { pass: false, effects: 2, why: "2 Pin clicks out of 2 button clicks" });
  assert.deepEqual(await read(p.who + " clicks:1/2 — eval"), { pass: false, effects: 1, why: "1 Pin clicks out of 2 button clicks" });
  await assert.rejects(read("A different fixture clicks:2/2 — eval"), /click counter couldn.t be read/);
});

test("typed-path tasks are seeded and distinct, and every typing row that runs keeps the clipboard", () => {
  for (const task of TYPED) assert.equal(task.say(task.params(mulberry32(11))), task.say(task.params(mulberry32(11))));
  assert.equal(new Set(TYPED.map((t) => t.id)).size, TYPED.length);
  assert.ok(TYPED.filter((t) => t.label.startsWith("Type: ") && !t.ruled && t.id !== "secure-field").every((t) => t.keepsClipboard));
  assert.ok(TYPED.filter((t) => t.ruled).every((t) => t.ruled!.length > 10));
});
