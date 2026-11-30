import assert from "node:assert/strict";
import { test } from "node:test";
import { run, setTracingDisabled } from "@openai/agents";
import { buildAgent, Turn, type NodeLink, type NodeResult } from "../src/agent.ts";
import { keysClient } from "../src/keys.ts";

setTracingDisabled(true);

type Call = [name: string, args: Record<string, unknown>];

async function scripted(request: string, script: Call[], respond: (name: string, args: Call[1]) => NodeResult, windowLayout = false) {
  const calls: Call[] = [];
  let modelCalls = 0;
  const node: NodeLink = {
    device: "Mac", kind: "mac", screen: true, windowLayout, status() {},
    tools: ["list_windows", "get_window_state", "run_steps"].map((name) => ({ name, description: name, input_schema: { type: "object", properties: {} } })),
    async call(name, args) { calls.push([name, args]); return respond(name, args); },
  };
  const client = keysClient({ KEYS_URL: "https://keys.invalid", KEYS_TOKEN: "fixture", KEYS: { async fetch(request: Request) {
    const body = await request.json() as { tools: { name?: string; parameters?: { properties?: Record<string, { enum?: unknown[] }> } }[] };
    const i = modelCalls++;
    const step = script[i];
    if (step) {
      const shape = body.tools.find(({ name }) => name === step[0])?.parameters?.properties;
      assert.ok(shape, step[0]);
      for (const [key, value] of Object.entries(step[1])) {
        assert.ok(shape[key], `${step[0]}.${key}`);
        if (shape[key].enum) assert.ok(shape[key].enum.includes(value), String(value));
      }
    }
    return Response.json({
      id: `response_${i}`, object: "response", status: "completed",
      output: step ? [{ type: "function_call", id: `tool_${i}`, call_id: `call_${i}`, name: step[0], arguments: JSON.stringify(step[1]), status: "completed" }]
        : [{ type: "message", id: `message_${i}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: "The tool didn't finish the request.", annotations: [] }] }],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    });
  } } } as Parameters<typeof keysClient>[0]);
  const turn = new Turn(node, request);
  const agent = buildAgent(client, "gpt-6.2-sol", turn, {}, "UTC", {} as never);
  const result = await run(agent, request);
  return { calls, modelCalls, reply: result.finalOutput };
}

test("open and arrange a Mac app in one model call, with no screen steps", async () => {
  let opened = false;
  const report = "Safari moved to the left.";
  const result = await scripted("Open Safari and put it on the left half", [["window", { action: "left", app: "Safari", open_first: true, final: true }]], (name) => {
    if (name === "open_app") { opened = true; return { ok: true, text: "Safari is open and in front." }; }
    if (name === "window" && opened) return { ok: true, text: report };
    return { ok: false, error: "Safari isn't open." };
  }, true);
  assert.deepEqual(result, { modelCalls: 1, reply: report, calls: [
    ["open_app", { name: "Safari" }], ["window", { action: "left", app: "Safari", wait_for_window: true }],
  ] });
});

test("side-by-side sends the two named apps to the direct window action and stops on its report", async () => {
  const args = { action: "side_by_side", app: "Safari", other_app: "Notes" };
  const report = "Safari and Notes are side by side.";
  const result = await scripted("Put Safari and Notes side by side", [["window", { ...args, final: true }]], (name) =>
    name === "window" ? { ok: true, text: report } : { ok: false }, true);
  assert.deepEqual(result, { modelCalls: 1, reply: report, calls: [["window", args]] });
});

test("an app that fails to open never dispatches its window action or finishes as success", async () => {
  const result = await scripted("Open Safari and fill the screen", [
    ["window", { action: "fill", app: "Safari", open_first: true, final: true }],
  ], () => ({ ok: false, error: "There's no app called Safari on this Mac." }));
  assert.equal(result.modelCalls, 2);
  assert.deepEqual(result.calls, [["open_app", { name: "Safari" }]]);
});

test("opening Spotify and playing a song uses two direct calls without a third model reply", async () => {
  const playing = "Spotify is playing “Marvins Room” by Drake";
  const result = await scripted("Open Spotify and play Marvins Room by Drake", [
    ["open", { app: "Spotify" }], ["spotify_play", { track: "Marvins Room", artist: "Drake", final: true }],
  ], (name) => name === "open_app" ? { ok: true, text: "Spotify is open and in front." }
    : { ok: true, text: `${playing}, which matches “Marvins Room”. Other results: “Another song”.` });
  assert.equal(result.modelCalls, 2);
  assert.equal(result.reply, playing + ".");
  assert.deepEqual(result.calls.map(([name]) => name), ["open_app", "spotify_play"]);
});

test("Spotify only finishes on confirmed playback of the requested track and artist", async () => {
  const request = "Play Marvins Room by Drake";
  const script: Call[] = [["spotify_play", { track: "Marvins Room", artist: "Drake", final: true }]];
  for (const text of [
    "Spotify is playing “Marvins Room” by Drake.",
    "Spotify is playing “Marvins Room” by Someone Else, which matches “Marvins Room”.",
    "Spotify is playing “Another song” by Drake, which does NOT match “Marvins Room”.",
    "Spotify is playing “Marvins Room Remix” by Drake, which matches “Marvins Room”.",
  ]) assert.equal((await scripted(request, script, () => ({ ok: true, text }))).modelCalls, 2, text);
  assert.equal((await scripted(request, script, () => ({ ok: true,
    text: "Spotify is playing “Marvins Room” by Drake, which matches “Marvins Room”.",
  }))).modelCalls, 1);
});
