import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { buildAgent, gated, Turn, type NodeLink, type NodeResult } from "../src/agent.ts";
import { SqlMemory } from "../src/memory.ts";
import { tvAllowed, tvCall } from "../src/tools/tv.ts";
import { memorySql } from "./sqlite.ts";

const WORKERS = "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }";
registerHooks({
  resolve: (specifier, context, next) => specifier === "cloudflare:workers"
    ? { url: "data:text/javascript," + encodeURIComponent(WORKERS), shortCircuit: true }
    : next(specifier, context),
});
const { Home } = await import("../src/index.ts");

function node(tv: boolean, answer: (tool: string, args: Record<string, unknown>) => NodeResult = () => ({ ok: true, text: "The TV is on, in Netflix." })) {
  const calls: [string, Record<string, unknown>][] = [];
  const link = { device: "mac", tools: [], screen: true, tv, status() {}, async call(tool: string, args: Record<string, unknown>) { calls.push([tool, args]); return answer(tool, args); } } as unknown as NodeLink;
  return { link, calls };
}

const agentFor = (turn: Turn) => buildAgent({} as any, "gpt-6.2-sol", turn, {} as any, "UTC", new SqlMemory(memorySql()));
const tvOf = (turn: Turn) => agentFor(turn).tools.find((t: any) => t.name === "tv") as any;

test("each TV action is one node call with a step he can read", () => {
  assert.deepEqual(tvCall({ action: "status" }), ["tv_status", {}, "Checking the TV"]);
  assert.deepEqual(tvCall({ action: "open", app: "YouTube", query: "lofi" }), ["tv_open", { app: "YouTube", query: "lofi" }, "Opening YouTube on the TV"]);
  assert.deepEqual(tvCall({ action: "open", app: "Apple TV", url: "https://tv.apple.com/us/show/severance/umc.cmc.1srk2goyh2q2zdxcx605w8vtx" }),
    ["tv_open", { app: "Apple TV", url: "https://tv.apple.com/us/show/severance/umc.cmc.1srk2goyh2q2zdxcx605w8vtx" }, "Opening Apple TV on the TV"]);
  assert.deepEqual(tvCall({ action: "key", keys: ["down", "select"], times: 2 }), ["tv_key", { keys: ["down", "select"], times: 2 }, "Pressing down, select on the TV"]);
  assert.deepEqual(tvCall({ action: "key", keys: "play_pause" }), ["tv_key", { keys: ["play_pause"] }, "Pressing play pause on the TV"]);
  assert.deepEqual(tvCall({ action: "type", text: "severance", submit: true }), ["tv_type", { text: "severance", submit: true }, "Typing on the TV"]);
  assert.deepEqual(tvCall({ action: "volume", volume: "set", level: 15 }), ["tv_volume", { action: "set", level: 15 }, "Setting the TV's volume to 15"]);
  assert.deepEqual(tvCall({ action: "power", power: "off" }), ["tv_power", { action: "off" }, "Turning the TV off"]);
  assert.deepEqual(tvCall({ action: "setup", host: " 192.168.1.154 " }), ["tv_setup", { host: "192.168.1.154" }, "Connecting to the TV"]);
});

test("a select on the TV spends an approval; arrows, typing, volume and power don't", () => {
  assert.equal(gated("tv_key", { keys: ["select"] }), true);
  assert.equal(gated("tv_key", { keys: ["down", "ok"] }), true);
  assert.equal(gated("tv_type", { text: "x", submit: true }), true);
  for (const [tool, args] of [["tv_key", { keys: ["down", "back"] }], ["tv_open", { app: "Netflix" }], ["tv_type", { text: "x" }], ["tv_volume", { action: "up" }], ["tv_power", { action: "off" }], ["tv_status", {}]] as const) {
    assert.equal(gated(tool, args), false, tool);
  }
});

test("the TV tool and its guide are there only when the node offers the TV", () => {
  const off = agentFor(new Turn(node(false).link, "put on lofi on the TV"));
  assert.equal(off.tools.some((t: any) => t.name === "tv"), false);
  assert.doesNotMatch(String(off.instructions), /Fire TV/);
  const on = agentFor(new Turn(node(true).link, "put on lofi on the TV"));
  assert.equal(on.tools.some((t: any) => t.name === "tv"), true);
  assert.match(String(on.instructions), /side by side/);
});

test("a one-call TV request is the whole answer with final", async () => {
  const { link, calls } = node(true, () => ({ ok: true, text: "Pressed play pause on the TV. It's in Netflix." }));
  const turn = new Turn(link, "pause the TV");
  await tvOf(turn).invoke({}, JSON.stringify({ action: "key", keys: ["play_pause"], final: true }));
  assert.deepEqual(calls, [["tv_key", { keys: ["play_pause"] }]]);
  assert.equal(turn.finalText, "Pressed play pause on the TV. It's in Netflix.");
});

test("look sends the TV's screenshot to the model", async () => {
  const { link } = node(true, () => ({ ok: true, text: "The TV is in YouTube.", image: "iVBORw0" }));
  const shown = await tvOf(new Turn(link, "what's on the TV")).invoke({}, JSON.stringify({ action: "look" }));
  assert.ok(Array.isArray(shown) && shown[1].type === "image" && shown[1].image === "data:image/png;base64,iVBORw0");
});

test("a select the Mac asks about stops the run with his question, and his yes goes with the retried select only", async () => {
  const question = "Select “Rent HD $3.99” on the TV? It may buy, rent or subscribe.";
  const { link, calls } = node(true, (tool, args) => (tool === "tv_key" && args.approved !== question ? { ok: false, consent: question } : { ok: true, text: "done" }));
  const turn = new Turn(link, "rent Dune");
  await tvOf(turn).invoke({}, JSON.stringify({ action: "key", keys: ["select"] })).catch(() => undefined);
  assert.equal(turn.consent, question);
  assert.equal(turn.abort.signal.aborted, true);
  const yes = new Turn(link, "yes");
  yes.approved = question;
  await tvOf(yes).invoke({}, JSON.stringify({ action: "key", keys: ["select"] }));
  await tvOf(yes).invoke({}, JSON.stringify({ action: "key", keys: ["down"] }));
  assert.equal(calls[1][1].approved, question);
  assert.equal(calls[2][1].approved, undefined);
});

test("only the owner's home gets the TV, and only when his Mac's flag is on", async () => {
  const home = new Home({ storage: { sql: memorySql(), get: async () => undefined, put: async () => {}, delete: async () => {}, setAlarm: async () => {} }, getWebSockets: () => [], waitUntil() {} } as never, {} as never);
  const linkFor = async (attachment: Record<string, unknown>) => {
    const ws = { deserializeAttachment: () => ({ device: "mac", timeZone: "UTC", screen: true, ...attachment }), send() {} };
    const link = await (home as any).link(ws, "r1", Date.now());
    link.close();
    return link.tv;
  };
  assert.equal(await linkFor({ home: "owner", tv: true }), true);
  assert.equal(await linkFor({ home: "owner" }), false);
  assert.equal(await linkFor({ home: "acct_tester", tv: true }), false);
});

test("testers' homes get the TV once the TV var says testers, and still only with their Mac's flag on", async () => {
  const home = new Home({ storage: { sql: memorySql(), get: async () => undefined, put: async () => {}, delete: async () => {}, setAlarm: async () => {} }, getWebSockets: () => [], waitUntil() {} } as never, { TV: "testers" } as never);
  const linkFor = async (attachment: Record<string, unknown>) => {
    const ws = { deserializeAttachment: () => ({ device: "mac", timeZone: "UTC", screen: true, ...attachment }), send() {} };
    const link = await (home as any).link(ws, "r1", Date.now());
    link.close();
    return link.tv;
  };
  assert.equal(await linkFor({ home: "acct_tester", tv: true }), true);
  assert.equal(await linkFor({ home: "acct_tester" }), false);
  assert.equal(tvAllowed(false, undefined), false);
  assert.equal(tvAllowed(false, "testers"), true);
  assert.equal(tvAllowed(true, undefined), true);
});
