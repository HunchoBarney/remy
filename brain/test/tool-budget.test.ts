import assert from "node:assert/strict";
import { test } from "node:test";
import { run, setTracingDisabled } from "@openai/agents";
import { buildAgent, Turn, type NodeLink } from "../src/agent.ts";
import { keysClient } from "../src/keys.ts";
import type { Location } from "../src/location.ts";

setTracingDisabled(true);

const cua = ["list_windows", "get_window_state", "click", "type_text", "set_value", "press_key", "hotkey", "invoke_menu", "run_steps"];
const tools = cua.map((name) => ({ name, description: "Fixture tool", input_schema: { type: "object", properties: {} } }));
const mac = (options: Partial<NodeLink> = {}): NodeLink => ({
  device: "Mac", kind: "mac", screen: true, tv: true, tools, status() {},
  async call() { assert.fail("The fixture cannot run tools"); },
  ...options,
});

function getTool(agent: ReturnType<typeof buildAgent>, name: string) {
  const found = agent.tools.find((tool) => tool.name === name);
  assert.ok(found?.type === "function", name);
  return found;
}

function fixture(request: string, options: Partial<NodeLink> = {}, limit?: string, others: NodeLink[] = [], pending?: Pick<Turn, "pending" | "pendingToken">,
  location?: Location, screenless = false) {
  const turn = new Turn(mac(options), request);
  turn.others = others;
  turn.location = location;
  turn.screenless = screenless;
  Object.assign(turn, pending);
  let body: { tools: { type: string; name?: string }[] } | undefined;
  const client = keysClient({ KEYS_URL: "https://keys.invalid", KEYS_TOKEN: "fixture", KEYS: { async fetch(request: Request) {
    body = await request.json();
    if (!body || body.tools.length > Number(limit ?? "32")) return Response.json({ error: { code: "field_not_allowed" } }, { status: 400 });
    return Response.json({
      id: "response_fixture", object: "response", status: "completed",
      output: [{ type: "message", id: "message_fixture", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Done.", annotations: [] }] }],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    });
  } } } as Parameters<typeof keysClient>[0]);
  const agent = buildAgent(client, "gpt-6.2-sol", turn, { RESPONSES_MAX_TOOLS: limit }, "UTC", {} as never, {} as never, {} as never, {} as never);
  return { agent, turn, body: () => body };
}

test("Screen Recording and unpaired TV stay within the gateway budget and finish the turn", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const request = "Open the project in the browser";
  const { agent, body } = fixture(request, { tvPaired: false });
  assert.equal((await run(agent, request)).finalOutput, "Done.");
  assert.equal(body()?.tools.length, 32);
  assert.ok(body()?.tools.some((tool) => tool.type === "computer"));
  assert.ok(cua.every((name) => body()?.tools.some((tool) => tool.name === name)));
  assert.ok(body()?.tools.some((tool) => tool.name === "confirm_pending"));
  assert.ok(!body()?.tools.some((tool) => tool.name === "tv"));
  assert.doesNotMatch(String(agent.instructions), /His TV \(/);
  assert.deepEqual(log.mock.calls.map((entry) => JSON.parse(entry.arguments[0])), [
    { event: "responses_tools_trimmed", offered: 33, sent: 32, limit: 32 },
  ]);
});

test("equivalent device catalogs reach the gateway as identical tool bytes after reconnect", async () => {
  const first = { type: "object", properties: { z: { enum: ["last", "first"], type: "string" }, a: { type: "string" } }, required: ["z", "a"] };
  const second = { required: ["z", "a"], properties: { a: { type: "string" }, z: { type: "string", enum: ["last", "first"] } }, type: "object" };
  const device = (prefix: string) => mac({
    device: prefix, prefix, kind: "windows",
    tools: [{ name: "computer", description: "Fixture PC", input_schema: { type: "object", properties: {} } }],
  });
  const advertisements = (schema: unknown) => tools.map((t) => t.name === "click" ? { ...t, input_schema: schema } : t);
  const pc = device("pc"), desk = device("desk");
  const before = fixture("Open the browser", { tools: advertisements(first), phone: true, tvPaired: true }, "128", [pc, desk]);
  const after = fixture("What's the score?", { tools: advertisements(second).reverse(), phone: true, tvPaired: true }, "128", [desk, pc]);
  for (const example of [before, after]) await run(example.agent, example.turn.request);
  assert.equal(JSON.stringify(after.body()?.tools), JSON.stringify(before.body()?.tools));
  const names = after.body()!.tools.map((t) => t.name ?? t.type);
  for (const name of ["confirm_pending", "click", "pc__computer", "desk__computer", "phone", "tv", "computer", "web_search"]) {
    assert.ok(names.includes(name), name);
  }
  const click = after.body()!.tools.find((t) => t.name === "click") as { parameters?: unknown };
  assert.deepEqual(click.parameters, first);
});

test("local search keeps its hosted location, and a screenless request still gets a distinct catalog", async () => {
  const place = { city: "Oakland", region: "California", country: "US", tz: "America/Los_Angeles", source: "tz" } as const;
  const nearby = fixture("Coffee near me", {}, "128", [], undefined, place);
  const named = fixture("Coffee in Oakland", {}, "128");
  const screenless = fixture("Coffee near me", {}, "128", [], undefined, place, true);
  for (const example of [nearby, named, screenless]) await run(example.agent, example.turn.request);
  const search = (example: ReturnType<typeof fixture>) => example.body()!.tools.find((t) => t.type === "web_search") as { user_location?: unknown };
  assert.deepEqual(search(nearby).user_location, { type: "approximate", city: "Oakland", region: "California", country: "US", timezone: "America/Los_Angeles" });
  assert.deepEqual(search(named).user_location, { type: "approximate", timezone: "UTC" });
  assert.deepEqual(search(screenless), search(nearby));
  assert.ok(!screenless.body()!.tools.some((t) => t.type === "computer" || t.name === "click"));
  assert.ok(nearby.body()!.tools.some((t) => t.type === "computer"));
});

test("explicit TV and saved TV survive overflow; the config can retain the full catalog", () => {
  const named = fixture("Turn off the TV", { tvPaired: false });
  const streaming = fixture("Open YouTube Kids");
  const paired = fixture("Open the browser", { phone: true, tvPaired: true }, "33");
  const headroom = fixture("Open the browser", {}, "128");
  for (const { agent } of [named, paired, headroom, streaming]) {
    assert.ok(agent.tools.some((tool) => tool.name === "tv"));
    assert.match(String(agent.instructions), /His TV \(/);
  }
  assert.equal(named.agent.tools.length, 32);
  assert.equal(paired.agent.tools.length, 33);
  assert.ok(paired.agent.tools.some((tool) => tool.name === "phone"));
  assert.ok(!streaming.agent.tools.some((tool) => tool.name === "run_steps"));
  assert.equal(streaming.agent.tools.length, 32);
  assert.equal(headroom.agent.tools.length, 33);
});

test("overflow keeps the selected remote device and the consent tool", () => {
  const pc = mac({
    device: "pc", prefix: "pc", kind: "windows",
    tools: [{ name: "computer", description: "Fixture PC", input_schema: { type: "object", properties: {} } }],
  });
  const { agent } = fixture("On my PC, open the browser", { tvPaired: false }, "32", [pc]);
  assert.equal(agent.tools.length, 32);
  assert.ok(agent.tools.some((tool) => tool.name === "pc__computer"));
  assert.ok(agent.tools.some((tool) => tool.name === "confirm_pending"));
  assert.ok(!agent.tools.some((tool) => tool.name === "tv"));
});

test("invalid limits fall back to 32 and a small configured limit stays bounded", () => {
  for (const bad of ["0", "-2", "3.5", "bad"]) assert.equal(fixture("Open the browser", {}, bad).agent.tools.length, 32);
  assert.deepEqual(fixture("Open the browser", {}, "1").agent.tools.map((t) => t.name), ["confirm_pending"]);
});

test("phone-only intents and the approved second turn retain the phone at 32", async () => {
  const unpaired = { phone: true, tvPaired: false };
  const codeRequest = fixture("Read my GitHub code from Authenticator", unpaired);
  assert.ok(codeRequest.agent.tools.some((tool) => tool.name === "phone"));

  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const ask = fixture("Tap Confirm in the fixture app", {
    ...unpaired,
    async call(name, args) {
      calls.push({ name, args });
      return { ok: false, consent: "Press Confirm on the iPhone?", consent_token: "fixture-consent" };
    },
  });
  const input = JSON.stringify({ action: "tap", text: "Confirm" });
  await getTool(ask.agent, "phone").invoke({} as never, input);
  assert.equal(ask.turn.consent, "Press Confirm on the iPhone?");
  assert.ok(ask.turn.abort.signal.aborted);

  const yes = fixture("yes", {
    ...unpaired,
    async call(name, args) {
      calls.push({ name, args });
      return { ok: true, text: "Confirmed" };
    },
  }, undefined, [], { pending: ask.turn.consent, pendingToken: ask.turn.consentToken });
  assert.match(String(await getTool(yes.agent, "confirm_pending").invoke({} as never, "{}")), /^Approved:/);
  await getTool(yes.agent, "phone").invoke({} as never, input);
  assert.equal(yes.agent.tools.length, 32);
  assert.deepEqual(calls.map(({ name, args }) => [name, args.approval]), [
    ["phone_tap", undefined], ["phone_tap", "fixture-consent"],
  ]);
});

test("an unrelated unpaired TV does not displace a Mac batch when the owner says yes", async () => {
  const input = JSON.stringify({ steps: [{ action: "click" }] });
  const question = "Run the fixture batch?";
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const ask = fixture("Run the fixture batch", {
    tvPaired: false,
    async call(name, args) {
      calls.push({ name, args });
      return { ok: false, consent: question, consent_token: "fixture-batch" };
    },
  });
  await getTool(ask.agent, "run_steps").invoke({} as never, input);
  assert.equal(ask.turn.consent, question);
  assert.ok(!ask.agent.tools.some((t) => t.name === "tv"));

  const yes = fixture("yes", {
    tvPaired: false, phone: true,
    async call(name, args) {
      calls.push({ name, args });
      return { ok: true, text: "Done" };
    },
  }, undefined, [], { pending: ask.turn.consent, pendingToken: ask.turn.consentToken });
  assert.equal(yes.agent.tools.length, 32);
  assert.ok(cua.every((name) => yes.agent.tools.some((tool) => tool.name === name)));
  assert.ok(!yes.agent.tools.some((tool) => tool.name === "web_search" || tool.name === "recall"));
  assert.match(String(await getTool(yes.agent, "confirm_pending").invoke({} as never, "{}")), /^Approved:/);
  await getTool(yes.agent, "run_steps").invoke({} as never, input);
  assert.deepEqual(calls.map(({ name, args }) => [name, args.approval]), [
    ["run_steps", undefined], ["run_steps", "fixture-batch"],
  ]);
});
