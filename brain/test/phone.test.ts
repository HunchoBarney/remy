import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { buildAgent, gated, trimScreenshots, Turn, type NodeLink, type NodeResult } from "../src/agent.ts";
import { SqlMemory } from "../src/memory.ts";
import { masked, phoneCall } from "../src/tools/phone.ts";
import { memorySql } from "./sqlite.ts";

const WORKERS = "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }";
registerHooks({
  resolve: (specifier, context, next) => specifier === "cloudflare:workers"
    ? { url: "data:text/javascript," + encodeURIComponent(WORKERS), shortCircuit: true }
    : next(specifier, context),
});
const { Home } = await import("../src/index.ts");

function node(phone: boolean, answer: (tool: string) => NodeResult = () => ({ ok: true, text: "GitHub 123 456" })) {
  const calls: [string, Record<string, unknown>][] = [];
  const link = { device: "mac", tools: [], screen: true, phone, status() {}, async call(tool: string, args: Record<string, unknown>) { calls.push([tool, args]); return answer(tool); } } as unknown as NodeLink;
  return { link, calls };
}

const agentFor = (turn: Turn) => buildAgent({} as any, "gpt-6.2-sol", turn, {} as any, "UTC", new SqlMemory(memorySql()));

test("each phone action is one node call with a step he can read", () => {
  assert.deepEqual(phoneCall({ action: "read", app: "Authenticator", query: "GitHub" }), ["phone_read", { app: "Authenticator", query: "GitHub", look: false }, "Reading Authenticator on your iPhone"]);
  assert.deepEqual(phoneCall({ action: "open", app: "Lyft" }), ["phone_open", { app: "Lyft" }, "Opening Lyft on your iPhone"]);
  assert.deepEqual(phoneCall({ action: "tap", text: "Request Lyft" }), ["phone_tap", { text: "Request Lyft" }, "Tapping “Request Lyft” on your iPhone"]);
  assert.deepEqual(phoneCall({ action: "tap", x: 10, y: 20, long: true }), ["phone_tap", { x: 10, y: 20, long: true }, "Long-pressing a spot on your iPhone"]);
  assert.deepEqual(phoneCall({ action: "type", text: "SFO", submit: true }), ["phone_type", { text: "SFO", submit: true }, "Typing on your iPhone"]);
  assert.deepEqual(phoneCall({ action: "back" }), ["phone_go", { to: "back" }, "Going back on your iPhone"]);
  assert.deepEqual(phoneCall({ action: "scroll", direction: "up" }), ["phone_scroll", { direction: "up" }, "Scrolling up on your iPhone"]);
});

test("taps, typing and drags on the phone spend an approval; reads and navigation don't", () => {
  for (const tool of ["phone_tap", "phone_type", "phone_drag"]) assert.equal(gated(tool, {}), true, tool);
  for (const tool of ["phone_read", "phone_open", "phone_go", "phone_scroll", "phone_swipe"]) assert.equal(gated(tool, {}), false, tool);
});

test("the phone tool and its guide are there only when the node offers the phone", () => {
  const off = agentFor(new Turn(node(false).link, "what's my GitHub code"));
  assert.equal(off.tools.some((t: any) => t.name === "phone"), false);
  assert.doesNotMatch(String(off.instructions), /iPhone Mirroring/);
  const on = agentFor(new Turn(node(true).link, "what's my GitHub code"));
  assert.equal(on.tools.some((t: any) => t.name === "phone"), true);
  assert.match(String(on.instructions), /never remember them/);
});

test("after a phone read, the run's calls go private and what it keeps has no codes", async () => {
  const { link, calls } = node(true, (tool) => (tool === "phone_read" ? { ok: true, text: "GitHub 123 456" } : { ok: true, text: "Typed 123456 into the field" }));
  const turn = new Turn(link, "fill in my GitHub code");
  await turn.call("get_window_state", { pid: 1 }, "Looking");
  const phone = agentFor(turn).tools.find((t: any) => t.name === "phone") as any;
  const said = await phone.invoke({}, JSON.stringify({ action: "read", app: "Authenticator", query: "GitHub" }));
  assert.match(String(said), /123 456/);
  await turn.call("type_text", { text: "123456" }, "Typing the code");
  assert.deepEqual(calls.map(([, args]) => args.private), [undefined, true, true]);
  assert.equal(turn.private, true);
  assert.deepEqual(turn.actions, ["Looking: Typed 123456 into the field", "Reading Authenticator on your iPhone: done", "Typing the code: Typed [number] into the field"]);
  assert.equal(masked("Your code is 123 456, or 804-112."), "Your code is [number], or [number].");
});

test("a screenshot goes to the model only when the read asks to look", async () => {
  const { link } = node(true, () => ({ ok: true, text: "Settings", image: "iVBORw0" }));
  const phone = agentFor(new Turn(link, "what's on my phone")).tools.find((t: any) => t.name === "phone") as any;
  const shown = await phone.invoke({}, JSON.stringify({ action: "read", look: true }));
  assert.ok(Array.isArray(shown) && shown[1].type === "image" && shown[1].image === "data:image/png;base64,iVBORw0");
});

test("nothing is remembered from a run that read the phone", async () => {
  const { link } = node(true);
  const turn = new Turn(link, "remember my usual Lyft is XL");
  const agent = agentFor(turn);
  await (agent.tools.find((t: any) => t.name === "phone") as any).invoke({}, JSON.stringify({ action: "read" }));
  const saved = await (agent.tools.find((t: any) => t.name === "remember") as any).invoke({}, JSON.stringify({ fact: "His usual Lyft is XL.", kind: "preference" }));
  assert.match(String(saved), /Not saved/);
  assert.equal(turn.remembered.length, 0);
});

test("older phone screenshots are dropped from the model's input like computer ones, a batch at a time", () => {
  const shot = (n: number) => ({ type: "function_call_result", output: [{ type: "input_text", text: "read " + n }, { type: "input_image", image: "data:" + n }] });
  const computer = (n: number) => ({ type: "computer_call_result", output: { type: "computer_screenshot", data: "data:" + n } });
  const kept = (items: any[]) => items.map((item) => (item.type === "computer_call_result" ? (item.output.data.startsWith("data:image/png") ? "dropped" : item.output.data) : item.output[1].image ?? "dropped"));
  const shots = (n: number) => Array.from({ length: n }, (_, i) => (i % 2 ? computer(i + 1) : shot(i + 1)));
  assert.deepEqual(kept(trimScreenshots(shots(7) as any) as any[]), ["data:1", "data:2", "data:3", "data:4", "data:5", "data:6", "data:7"]);
  const eight = kept(trimScreenshots(shots(8) as any) as any[]);
  assert.deepEqual(eight.slice(6), ["data:7", "data:8"]);
  assert.deepEqual(eight.slice(0, 6), Array(6).fill("dropped"));
  const thirteen = trimScreenshots(shots(13) as any) as any[];
  assert.deepEqual(thirteen.slice(0, 8), trimScreenshots(shots(8) as any).slice(0, 8), "the blanked prefix stays the same until the next batch");
  assert.deepEqual(kept(thirteen).slice(6), ["data:7", "data:8", "data:9", "data:10", "data:11", "data:12", "data:13"]);
  assert.deepEqual(kept(trimScreenshots(shots(14) as any) as any[]).slice(10), ["dropped", "dropped", "data:13", "data:14"]);
});

test("only the owner's home gets the phone, and only when his Mac's flag is on", async () => {
  const home = new Home({ storage: { sql: memorySql(), get: async () => undefined, put: async () => {}, delete: async () => {}, setAlarm: async () => {} }, getWebSockets: () => [], waitUntil() {} } as never, {} as never);
  const linkFor = async (attachment: Record<string, unknown>) => {
    const ws = { deserializeAttachment: () => ({ device: "mac", timeZone: "UTC", screen: true, ...attachment }), send() {} };
    const link = await (home as any).link(ws, "r1", Date.now());
    link.close();
    return link.phone;
  };
  assert.equal(await linkFor({ home: "owner", phone: true }), true);
  assert.equal(await linkFor({ home: "owner" }), false);
  assert.equal(await linkFor({ home: "acct_tester", phone: true }), false);
  assert.equal(await linkFor({ home: "install:" + "a".repeat(64), phone: true }), false);
});
