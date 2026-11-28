import assert from "node:assert/strict";
import { test } from "node:test";
import { CASES } from "../evals/cases.ts";
import { evalNotes } from "../evals/notes.ts";
import { EVAL_NOW, World } from "../evals/world.ts";

test("the app-task eval's clock and forecast share a fixed Thursday in Pacific standard time", () => {
  const world = new World(EVAL_NOW);
  const local = CASES.find((one) => one.id === "weather-device-city")!.localWeather;
  const { notes } = evalNotes(world.now, local);
  assert.match(notes, /Thursday, November 26, 2026 at 1:30 PM \(America\/Los_Angeles\)/);
  assert.match(notes, /Tomorrow \(2026-11-27\): clear, high 64°F/);
});
