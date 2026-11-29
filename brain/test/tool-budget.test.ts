import assert from "node:assert/strict";
import { test } from "node:test";
import { run, setTracingDisabled } from "@openai/agents";
import { buildAgent, Turn, type NodeLink } from "../src/agent.ts";
import { keysClient } from "../src/keys.ts";

setTracingDisabled(true);

const cua = ["list_windows", "get_window_state", "click", "type_text", "set_value", "press_key", "hotkey", "invoke_menu", "run_steps"];
const tools = cua.map((name) => ({ name, description: "Fixture tool", input_schema: { type: "object", properties: {} } }));
const mac = (options: Partial<NodeLink> = {}): NodeLink => ({
  device: "Mac", kind: "mac", screen: true, tv: true, tools, status() {},
  async call() { assert.fail("The fixture cannot run tools"); },
  ...options,
});

function fixture(request: string, options: Partial<NodeLink> = {}, limit?: string, others: NodeLink[] = []) {
  const turn = new Turn(mac(options), request);
  turn.others = others;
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
  return { agent, body: () => body };
}

test("Screen Recording and legacy TV hello stay within the gateway budget and finish the turn", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const request = "Open the project in the browser";
  const { agent, body } = fixture(request);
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

test("explicit TV and saved TV survive overflow; the config can retain the full catalog", () => {
  const named = fixture("Turn off the TV");
  const paired = fixture("Open the browser", { phone: true, tvPaired: true }, "33");
  const headroom = fixture("Open the browser", {}, "128");
  for (const { agent } of [named, paired, headroom]) {
    assert.ok(agent.tools.some((tool) => tool.name === "tv"));
    assert.match(String(agent.instructions), /His TV \(/);
  }
  assert.equal(named.agent.tools.length, 32);
  assert.equal(paired.agent.tools.length, 33);
  assert.ok(!paired.agent.tools.some((tool) => tool.name === "phone"));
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
