import assert from "node:assert/strict";
import { test } from "node:test";
import { instructions, Turn, windowApp, windowHint } from "../src/agent.ts";

test("KAR-523: a request acts in an open app when it names the app by its whole name and asks for work in its window", () => {
  const apps = ["Capy", "Google Chrome", "Notes", "Calendar", "X"];
  assert.equal(windowApp("In Capy, press New issue", apps), "Capy");
  assert.equal(windowApp("click the blue button in google chrome", apps), "Google Chrome");
  assert.equal(windowApp("in Notes’ sidebar select Groceries", apps), "Notes");
  assert.equal(windowApp("turn on Capy's dark mode", apps), "Capy");
  assert.equal(windowApp("what's on my calendar", apps), undefined);
  assert.equal(windowApp("add lunch to my calendar", apps), undefined);
  assert.equal(windowApp("click the capybara", apps), undefined);
  assert.equal(windowApp("press x", apps), undefined);
  assert.equal(windowApp("In Capy, press New issue", []), undefined);
});

test("KAR-523: checking hint eligibility never marks a receipt dispatched before the node call", async () => {
  const calls: string[] = [];
  const turn = new Turn({
    device: "Fixture Mac", kind: "mac", screen: false, status() {},
    tools: [
      { name: "list_windows", description: "", input_schema: { properties: { app: { type: "string" }, on_screen_only: { type: "boolean" } } } },
      { name: "get_window_state", description: "", input_schema: {} },
    ],
    async call(tool) { calls.push(tool); return { ok: false }; },
  }, "In Capy, press New issue");
  turn.canDispatch = () => assert.fail("Only the node dispatch boundary should update the receipt");
  await windowHint(turn);
  assert.deepEqual(calls, []);
  turn.openApps = ["Capy"];
  await windowHint(turn);
  assert.deepEqual(calls, ["list_windows"]);
  turn.abort.abort();
  await windowHint(turn);
  assert.deepEqual(calls, ["list_windows"]);
});

test("KAR-523: the guide leaves a final press's check to the brain and reads only to choose the next step", () => {
  const guide = instructions(true);
  assert.match(guide, /when a press or key is the last step, don't read the window again just to check it/);
  assert.match(guide, /only when you need to see the result to choose the next step/);
  assert.doesNotMatch(guide, /To verify it, read the exact pid and window_id with get_window_state after it returns/);
});
