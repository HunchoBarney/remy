import assert from "node:assert/strict";
import { test } from "node:test";
import { affirmative, gated, Turn, type NodeLink } from "../src/agent.ts";

test("quit and Wi-Fi off spend an approval; Wi-Fi on, close and clipboard don't", () => {
  assert.equal(gated("window", { action: "quit_app", app: "Safari" }), true);
  assert.equal(gated("system", { action: "wifi", on: false }), true);
  assert.equal(gated("system", { action: "wifi", on: true }), false);
  assert.equal(gated("system", { action: "wifi" }), false);
  assert.equal(gated("set_bluetooth", { on: false }), true);
  assert.equal(gated("set_bluetooth", { on: true }), false);
  assert.equal(gated("window", { action: "close" }), false);
  assert.equal(gated("window", { action: "hide_app" }), false);
  assert.equal(gated("clipboard_write", { text: "hi" }), false);
});

test("an approval goes with the next quit and is spent once it succeeds", async () => {
  const sent: Record<string, unknown>[] = [];
  const node = { device: "mac", tools: [], screen: false, status() {}, async call(_: string, args: Record<string, unknown>) { sent.push(args); return { ok: true, text: "done" }; } } as unknown as NodeLink;
  const turn = new Turn(node, "yes");
  turn.approved = "Quit Messages?";
  await turn.call("window", { action: "show_app", app: "Mail" }, "show");
  await turn.call("window", { action: "quit_app", app: "Messages" }, "quit");
  await turn.call("window", { action: "quit_app", app: "Mail" }, "quit");
  assert.deepEqual(sent.map((a) => a.approved), ["Quit Messages?", "Quit Messages?", undefined]);
});

test("a no is never read as a yes", () => {
  for (const no of ["no", "no don't quit it", "wait", "yes, no, stop", "don't turn it off"]) assert.equal(affirmative(no), false, no);
  assert.equal(affirmative("yes"), true);
});
