import assert from "node:assert/strict";
import { test } from "node:test";
import { affirmative, buildAgent, DATA_GUIDE, gated, instructions, Turn, type NodeLink } from "../src/agent.ts";
import { SqlMemory } from "../src/memory.ts";
import { memorySql } from "./sqlite.ts";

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

test("JARA-139-10: only a short yes approves; a yes that goes on to ask for something else is a new request", () => {
  for (const said of ["ok what's the weather", "sure, but who is it going to?", "yes play some music", "yeah and also text mom", "okay so what's next on my calendar today"]) assert.equal(affirmative(said), false, said);
  for (const said of ["yes", "yes please", "go ahead", "Yes, send it.", "yeah go ahead and send it", "ok do it", "sure thanks", "yep delete it", "absolutely", "yes, run it", "yes, call", "allow"]) assert.equal(affirmative(said), true, said);
});

test("KAR-353: spoken approval understands first-person yeses but not a new recipient", () => {
  for (const said of ["Yes, go ahead", "Yeah, I approve", "I approve", "approve it", "send it"]) assert.ok(affirmative(said), said);
  for (const said of ["I approve for Sam", "Yeah, send it to Alex", "I don't approve", "I approve?"]) assert.equal(affirmative(said), false, said);
});

test("Mission Control opens and closes through the node's own tool, never a key to an app", async () => {
  const calls: [string, Record<string, unknown>][] = [];
  const node = { device: "mac", tools: [], screen: false, status() {}, async call(tool: string, args: Record<string, unknown>) { calls.push([tool, args]); return { ok: true, text: "done" }; } } as unknown as NodeLink;
  const agent = buildAgent({} as any, "gpt-6.2-sol", new Turn(node, "open screen view"), {} as any, "UTC", new SqlMemory(memorySql()));
  const window = agent.tools.find((t: any) => t.name === "window") as any;
  await window.invoke({}, JSON.stringify({ action: "mission_control" }));
  await window.invoke({}, JSON.stringify({ action: "close_mission_control" }));
  await window.invoke({}, JSON.stringify({ action: "desktop", to: "1" }));
  assert.deepEqual(calls, [["mission_control", { open: true }], ["mission_control", { open: false }], ["switch_desktop", { to: "1" }]]);
});

test("the agent is told to act where he is, use an app's own keys and say only what it checked", () => {
  const text = instructions(true);
  assert.match(text, /never guess a URL/);
  assert.match(text, /c captions on or off/);
  assert.match(text, /Verify before you say done/);
  assert.match(text, /Never ask him to spell a name/);
});

test("reads never wait on a yes or a question; changes that are ambiguous still ask once", () => {
  assert.match(instructions(true), /a read never waits on a question/);
  assert.match(DATA_GUIDE, /Reading needs no yes/);
  assert.match(DATA_GUIDE, /not Gmail's Spam folder/);
  assert.match(DATA_GUIDE, /say exactly what you covered/);
  assert.match(DATA_GUIDE, /resultSizeEstimate is only an estimate/);
  assert.match(DATA_GUIDE, /one yes-or-no question/);
  const agent = buildAgent({} as any, "gpt-6.2-sol", new Turn({ device: "mac", tools: [], screen: false, status() {}, call: async () => ({ ok: true }) } as unknown as NodeLink, "hi"), {} as any, "UTC", new SqlMemory(memorySql()));
  assert.ok(String(agent.instructions).includes(DATA_GUIDE));
});

test("JARA-148-03: a question or a sarcastic yes doesn't approve", () => {
  for (const said of ["yes?", "Yes?", "ok, send it?", "yeah right", "right"]) assert.equal(affirmative(said), false, said);
  assert.equal(affirmative("yes that's right"), true);
});

