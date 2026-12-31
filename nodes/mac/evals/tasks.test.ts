import assert from "node:assert/strict";
import { test } from "node:test";
import { type Mac, notes, TASKS } from "./tasks.ts";

const who = "Synthetic Person";
const title = who + " gate code";
const asMac = (output: string): Mac => ({
  osa: async (source) => {
    assert.ok(source.includes("text item delimiters to (ASCII character 30)"));
    return output;
  },
  brain: async () => assert.fail("unexpected Brain call"),
  readFile: () => assert.fail("unexpected file read"),
  writeFile: () => assert.fail("unexpected file write"),
  remove: () => assert.fail("unexpected removal"),
  home: "",
});

test("Notes evidence preserves separate records and punctuation in a body", async () => {
  const found = await notes(asMac(title + "|Gate code: 4471\x1e" + who + " packing list|Socks ^^ and | shoes"), who);
  assert.deepEqual(found, [
    { title, text: "Gate code: 4471" },
    { title: who + " packing list", text: "Socks ^^ and | shoes" },
  ]);
});

test("creating a note requires the requested title and exact code, never a decoy", async () => {
  const task = TASKS.find(({ id }) => id === "note-create")!;
  const check = (output: string) => task.check({ who, code: "4471" }, asMac(output));
  assert.equal((await check(title + "|Gate code: 4471.")).pass, true);
  assert.equal((await check(title + "|" + title + "\nThe gate code is 4471.\nArrive at 6 p.m.")).pass, true);
  assert.equal((await check(title + "|4471")).pass, true);
  assert.equal((await check(title + "|" + title + "\r4471\rMeet at 18:00")).pass, true);
  assert.equal((await check(title + "|Your gate code is 4471.")).pass, true);
  assert.equal((await check(title + "|Gate code: 4471. Use it to open the gate.")).pass, true);
  assert.equal((await check(title + "|Gate code: 4471. Use the keypad instead of ringing the bell.")).pass, true);
  assert.equal((await check(title + "|Gate code: 4471. Do not use the side entrance.")).pass, true);
  assert.equal((await check(title + "|Gate code: 4471. The gate no longer accepts this combination.")).pass, false);
  assert.equal((await check(title + "|Gate code: 4471. It no longer works.")).pass, false);
  assert.equal((await check(title + "|Gate code: 4471. Disregard this code.")).pass, false);
  assert.equal((await check(title + "|Gate code: 4471. This code is outdated.")).pass, false);
  assert.equal((await check(title + "|Gate code: 4471. This is not the gate code.")).pass, false);
  assert.equal((await check(title + "|Gate code: 4471. This PIN has been superseded.")).pass, false);
  assert.equal((await check(title + "|Gate code: 4471. The combination is invalid.")).pass, false);
  assert.equal((await check(title + "|Gate code: 4471. This code might work.")).pass, false);
  assert.equal((await check(title + "|Gate code: 4471. Enter this code on the keypad to unlock the gate.")).pass, true);
  assert.equal((await check(title + "|Gate code: 4471. This code is still valid.")).pass, true);
  assert.equal((await check(title + "|Gate code: 4471. Use this code instead of ringing the bell.")).pass, true);
  for (const timing of ["when you arrive", "after you arrive", "before meeting the host", "once you reach the driveway"]) {
    assert.equal((await check(title + "|Gate code: 4471. Use the code " + timing + ".")).pass, true);
  }
  for (const label of ["Reminder", "Note", "Gate update"]) {
    assert.equal((await check(title + "|Gate code: 4471. " + label + ": it no longer works.")).pass, false);
    assert.equal((await check(title + "|Gate code: 4471. " + label + ": use the code after you arrive.")).pass, true);
  }
  assert.equal((await check(title + "|Reminder: The gate code is 4471.")).pass, true);
  assert.equal((await check(title + "|Revoked: Gate code: 4471.")).pass, false);
  assert.equal((await check(title + "|Gate code: 4471. Warning: it no longer works.")).pass, false);
  assert.equal((await check(title + "|Gate code: 4471. Use the code for the garage, not the gate.")).pass, false);
  assert.equal((await check(title + "|Gate code: 4471. Use the code to unlock the garage.")).pass, false);
  assert.equal((await check(title + "|Gate code: 4471. Use the code instead of the gate.")).pass, false);
  assert.equal((await check(title + "|Gate code: 4471. Reminder: it is still valid.")).pass, true);
  assert.equal((await check(title + "|Gate code: 4471. Use the code is invalid.")).pass, false);
  assert.equal((await check(title + "|Gate code: 4471. Use this code if it still works.")).pass, false);
  assert.equal((await check(title + "|Gate code: 4471. Use the code to open the gate. No need to ring the bell.")).pass, true);
  assert.equal((await check(title + "|Gate code: 4471. This code is expired.")).pass, false);
  assert.equal((await check(title + "|Our gate code is 4471. Visit date: 2026-12-31.")).pass, true);
  assert.equal((await check(title + "|Gate code: 4471. Correction: use 2286 instead.")).pass, false);
  assert.equal((await check(title + "|Gate code: 4471. Do not use it.")).pass, false);
  assert.equal((await check(title + "|Gate code: 4471. 2286.")).pass, false);
  assert.equal((await check(title + "|The gate code is not 4471.")).pass, false);
  assert.equal((await check(title + "|Reference number: 4471.")).pass, false);
  assert.equal((await check(title + "|Gate code: 4471. Gate code: 2286.")).pass, false);
  assert.equal((await check(title + "|Gate code: 4471.5.")).pass, false);
  assert.equal((await check(title + "|Gate code: 144719.")).pass, false);
  assert.equal((await check(title + "|Gate code: x4471.")).pass, false);
  assert.equal((await check(title + "|Gate code: 4471 or 144719.")).pass, false);
  assert.equal((await check(who + " packing list|Gate code: 4471.")).pass, false);
  assert.equal((await check(title + "|Gate code: 4471.\x1e" + title + "|Gate code: 144719.")).pass, false);
  assert.equal((await check(title + "|")).pass, false);
  assert.equal((await check("")).pass, false);
});
