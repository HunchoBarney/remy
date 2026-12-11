import assert from "node:assert/strict";
import { test } from "node:test";
import { instructions, actsInOpenApp } from "../src/agent.ts";

test("KAR-523: a request acts in an open app when it names the app by its whole name and asks for work in its window", () => {
  const apps = ["Capy", "Google Chrome", "Notes", "Calendar", "X"];
  assert.equal(actsInOpenApp("In Capy, press New issue", apps), true);
  assert.equal(actsInOpenApp("click the blue button in google chrome", apps), true);
  assert.equal(actsInOpenApp("in Notes’ sidebar select Groceries", apps), true);
  assert.equal(actsInOpenApp("turn on Capy's dark mode", apps), true);
  assert.equal(actsInOpenApp("what's on my calendar", apps), false);
  assert.equal(actsInOpenApp("add lunch to my calendar", apps), false);
  assert.equal(actsInOpenApp("click the capybara", apps), false);
  assert.equal(actsInOpenApp("press x", apps), false);
  assert.equal(actsInOpenApp("In Capy, press New issue", []), false);
});

test("KAR-523: the guide leaves a final press's check to the brain and reads only to choose the next step", () => {
  const guide = instructions(true);
  assert.match(guide, /when a press or key is the last step, don't read the window again just to check it/);
  assert.match(guide, /only when you need to see the result to choose the next step/);
  assert.doesNotMatch(guide, /To verify it, read the exact pid and window_id with get_window_state after it returns/);
});
