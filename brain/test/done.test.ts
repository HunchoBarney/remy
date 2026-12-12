import assert from "node:assert/strict";
import { test } from "node:test";
import { type AgentInputItem, system, user } from "@openai/agents";
import { type NodeLink, type NodeResult, Turn } from "../src/agent.ts";
import { checkedRun, claimsDone, consequentialPress, goal, handsBack, MAC_UNCONFIRMED, type Ran, screenWrite, UNCONFIRMED, windowCheck } from "../src/done.ts";
import { keysClient } from "../src/keys.ts";

/** Node results shaped as cua-driver 0.38.0 reports them (platform-macos click.rs, set_value.rs), with `effect` forwarded from structuredContent. */
const CLICKED: NodeResult = { ok: true, text: "Pressed AXButton \"Subtitles/closed captions (c)\".", effect: "unverifiable" };
const SET: NodeResult = { ok: true, text: "✅ Set AXValue on [2] AXTextField.", effect: "confirmed" };
const OUTLINE = '- [4] AXButton "Subtitles/closed captions (c)" = "on"';
const BUTTON = { pid: 501, window_id: 77, element_token: "s00000001:4" };
const scope = { pid: 501, window_id: 77 };
const state = (id: number, body = OUTLINE, { pid, window_id } = scope) =>
  `window_id=${window_id} pid=${pid} elements=1 snapshot_id=s${id.toString(16).padStart(8, "0")}\n\n${body}`;
const getWindow = { name: "get_window_state", description: "Read the window", input_schema: {} };

function mac(screen = false, click: NodeResult = CLICKED, kind: NodeLink["kind"] = "mac") {
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  const results: Record<string, NodeResult> = { click, set_value: SET };
  let next = 1;
  const node: NodeLink = {
    device: kind, kind, tools: [getWindow], screen,
    call: async (tool, args) => {
      calls.push({ tool, args });
      if (tool === "computer") return (args.action as { type: string }).type === "screenshot" ? { ok: true, image: "iVBORw0KGgo=" } : { ok: true, text: "Clicked." };
      if (tool === "get_window_state") return { ok: true, text: state(++next, OUTLINE, { pid: Number(args.pid), window_id: Number(args.window_id) }) };
      return results[tool] ?? { ok: true, text: "done" };
    },
    status: () => {},
  };
  return { node, calls };
}

function model(...verdicts: { achieved: boolean; evidence: string }[]) {
  const bodies: any[] = [];
  const client = { responses: { create: async (body: any) => {
    bodies.push(body);
    return { output_text: JSON.stringify(verdicts[bodies.length - 1]) };
  } } } as any;
  return { client, bodies };
}

/** A scripted agent: each run does its steps on the turn, then replies. */
function agent(turn: Turn, ...runs: { steps: [string, Record<string, unknown>][]; reply: string }[]) {
  const inputs: AgentInputItem[][] = [];
  const run = async (input: AgentInputItem[]): Promise<Ran> => {
    const script = runs[inputs.length];
    inputs.push(input);
    for (const [tool, args] of script.steps) await turn.call(tool, args, tool);
    return { finalOutput: script.reply, history: [...input, { type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: script.reply }] } as AgentInputItem] };
  };
  return { run, inputs };
}

const ASKED = "turn the captions off";

test("a false done over an unconfirmed click is checked, and the failed check sends the agent back to finish it", async () => {
  const { node, calls } = mac(false, CLICKED, "windows");
  const turn = new Turn(node, ASKED);
  const bodies: Record<string, unknown>[] = [];
  const client = keysClient({ KEYS_URL: "https://keys.invalid", KEYS_TOKEN: "fixture", KEYS: { async fetch(request: Request) {
    bodies.push(await request.json());
    return Response.json({ id: "r1", object: "response", status: "completed", output: [
      { type: "message", id: "m1", role: "assistant", status: "completed", content: [{ type: "output_text",
        text: JSON.stringify({ achieved: false, evidence: "the captions button still reads on" }), annotations: [] }] },
    ] });
  } } as unknown as Fetcher });
  const { run, inputs } = agent(turn,
    { steps: [["click", BUTTON]], reply: "Done, captions are off." },
    { steps: [["press_key", { pid: 501, window_id: 77, key: "c" }], ["get_window_state", { pid: 501, window_id: 77 }]], reply: "Captions are off now." });
  const reply = await checkedRun(turn, run, [user(ASKED)], windowCheck(client, "sol", turn, ASKED));
  assert.equal(reply, "Captions are off now.");
  assert.equal(inputs.length, 2);
  assert.deepEqual(bodies.map((body) => body.service_tier), ["default"]);
  assert.match(JSON.stringify(inputs[1].at(-1)), /Not done: a fresh look at the window/);
  assert.match(JSON.stringify(inputs[1].at(-1)), /Read the window first with get_window_state\. Never repeat a step whose effect is already visible/);
  assert.match(JSON.stringify(inputs[1].at(-1)), /still reads on/);
  assert.deepEqual(calls.map((call) => call.tool), ["click", "get_window_state", "press_key", "get_window_state"]);
  assert.deepEqual(calls[1].args, { pid: 501, window_id: 77, include_screenshot: false });
});

test("a done that fails its check twice is spoken as not confirmed, never as done", async () => {
  const { node } = mac(false, CLICKED, "windows");
  const turn = new Turn(node, ASKED);
  const { client, bodies } = model({ achieved: false, evidence: "captions on" }, { achieved: false, evidence: "captions still on" });
  const { run, inputs } = agent(turn,
    { steps: [["click", BUTTON]], reply: "Done." },
    { steps: [], reply: "All done, captions are off." });
  const reply = await checkedRun(turn, run, [user(ASKED)], windowCheck(client, "sol", turn, ASKED));
  assert.equal(reply, UNCONFIRMED);
  assert.equal(inputs.length, 2);
  assert.equal(bodies.length, 2);
});

test("a Mac write first dispatched on the hands-back recovery pass still needs proof", async () => {
  const { node, calls } = mac(true);
  const turn = new Turn(node, ASKED);
  const { client, bodies } = model();
  const { run, inputs } = agent(turn,
    { steps: [], reply: "Please click the captions button." },
    { steps: [["computer", { action: { type: "click", x: 10, y: 20 } }]], reply: "Captions are off." });
  assert.equal(await checkedRun(turn, run, [user(ASKED)], windowCheck(client, "sol", turn, ASKED)), MAC_UNCONFIRMED);
  assert.equal(inputs.length, 2);
  assert.deepEqual(calls.map((call) => call.tool), ["computer"]);
  assert.equal(bodies.length, 0);
});

test("native text read-back proves the dispatched value but still has to match the requested field", async () => {
  for (const achieved of [true, false]) {
    const { node, calls } = mac();
    const forwarded = node.call;
    node.call = async (tool, args) => {
      const result = await forwarded(tool, args);
      return tool === "get_window_state"
        ? { ok: true, text: state(2, '- [2] AXTextField "Search box" = "hello"') }
        : result;
    };
    const turn = new Turn(node, achieved ? "type hello in the search box" : "type hello in the message box");
    const { client, bodies } = model({ achieved, evidence: "the search box holds hello" });
    const { run, inputs } = agent(turn, { steps: [["set_value", { ...scope, element_token: "s00000001:2", value: "hello" }]], reply: "Typed hello." });
    assert.equal(await checkedRun(turn, run, [user(turn.request)], windowCheck(client, "sol", turn, turn.request)), achieved ? "Typed hello." : MAC_UNCONFIRMED);
    assert.equal(inputs.length, 1);
    assert.equal(bodies.length, 1);
    assert.deepEqual(calls.map((call) => call.tool), ["set_value", "get_window_state"]);
  }
});

test("the agent's own get_window_state after a write is its read-back, so its done needs no check", async () => {
  const { node, calls } = mac(false, CLICKED, "windows");
  const turn = new Turn(node, ASKED);
  const { client, bodies } = model();
  const { run } = agent(turn, { steps: [["click", BUTTON], ["get_window_state", { pid: 501, window_id: 77 }]], reply: "Captions are off." });
  assert.equal(await checkedRun(turn, run, [user(ASKED)], windowCheck(client, "sol", turn, ASKED)), "Captions are off.");
  assert.equal(bodies.length, 0);
  assert.equal(calls.length, 2);
});

test("a check that passes keeps the reply, and the checker sees the request and the window but never the agent's claim", async () => {
  const { node } = mac();
  const turn = new Turn(node, ASKED);
  const forwarded = node.call;
  node.call = async (tool, args) => {
    const result = await forwarded(tool, args);
    return tool === "get_window_state" ? { ...result, text: state(2, OUTLINE.replace('"on"', '"off"')) } : result;
  };
  const { client, bodies } = model({ achieved: true, evidence: "captions button reads off" });
  const { run, inputs } = agent(turn, { steps: [["click", BUTTON]], reply: "Done, captions are off." });
  assert.equal(await checkedRun(turn, run, [user(ASKED)], windowCheck(client, "sol", turn, ASKED)), "Done, captions are off.");
  assert.equal(inputs.length, 1);
  const sent = JSON.stringify(bodies[0].input);
  assert.match(sent, /turn the captions off/);
  assert.match(sent, / = .*off/);
  assert.doesNotMatch(sent, /Done, captions are off/);
  assert.equal(bodies[0].reasoning.effort, "low");
});

test("a successful one-click batch reuses its own window observation, but still requires a goal check", async () => {
  const { node, calls } = mac();
  const next = node.call;
  const observed = state(2, '- [1] AXHeading "Project Atlas"').replace("elements=1 snapshot_id=s00000002", "elements=12");
  node.call = async (tool, args) => {
    const result = await next(tool, args);
    return tool === "run_steps" ? { ok: true, text: `Element tokens from this read are s00000002:<index>, like s00000002:1.\nrun_steps: 1/1 steps ok\n1. click ok\nobservation: get_window_state ok (below)\n${observed}` } : result;
  };
  const request = "go back to Project Atlas";
  const turn = new Turn(node, request);
  const { client, bodies } = model({ achieved: true, evidence: "the Project Atlas heading is visible" });
  const { run } = agent(turn, { steps: [
    ["run_steps", { pid: 501, window_id: 77, steps: [{ click: { element_token: "s00000001:4" } }], observe: { query: "Project Atlas" } }],
    ["list_windows", {}],
  ], reply: "Project Atlas is open." });
  assert.equal(await checkedRun(turn, run, [user(request)], windowCheck(client, "sol", turn, request)), "Project Atlas is open.");
  assert.deepEqual(calls.map((c) => c.tool), ["run_steps", "list_windows"]);
  assert.equal(bodies.length, 1);
  assert.match(JSON.stringify(bodies[0].input), /AXHeading/);
  assert.doesNotMatch(JSON.stringify(bodies[0].input), /1\/1 steps ok/);
});

test("a partial, failed, or different-window observation cannot skip a fresh read", async () => {
  const base = { pid: 501, window_id: 77, steps: [{ tool: "click", args: { element_token: "s1:4" } }], observe: { query: "Project Atlas" } };
  const header = "run_steps: 1/1 steps ok\n1. click ok\n";
  const observed = 'window_id=77 pid=501 elements=1 snapshot_id=s00000002\n\n[1] AXHeading "Project Atlas"';
  const done = "observation: get_window_state ok (below)\n" + observed;
  const request = "go back to Project Atlas";
  for (const [args, text, firstCheck] of [
    [base, header + done, true],
    [{ ...base, observe: { window_id: 78 } }, header + done, false],
    [base, header + done.replace("window_id=77", "window_id=78"), false],
    [{ ...base, steps: [{ click: { role: "AXLink", name: "Project Atlas" }, wait_for: { pid: 501, window_id: 78, text: "Projects" } }], observe: { pid: 501, window_id: 77 } }, header + done, false],
    [{ ...base, steps: [{ click: { pid: 501, element_token: "s1:4" } }] }, header + done, false],
    [{ ...base, steps: [{ click: { x: 100, y: 100 } }] }, header + done, false],
    [base, header + "observation: no change since latest (below)\n" + observed, false],
    [base, header + "observation: get_window_state ERROR: no window\n" + observed, false],
    [base, header + "observation: get_window_state ok (below)\n", false],
  ] as const) {
    const { node, calls } = mac(false, CLICKED, "windows");
    const next = node.call;
    node.call = async (tool, args) => {
      const result = await next(tool, args);
      return tool === "run_steps" ? { ok: true, text } : result;
    };
    const turn = new Turn(node, request);
    const falseVerdict = { achieved: false, evidence: "the result isn't visible" };
    const { client, bodies } = model(...(firstCheck ? [falseVerdict] : []), { achieved: true, evidence: "fresh window confirms it" });
    const { run } = agent(turn, { steps: [["run_steps", args]], reply: "Project Atlas is open." });
    assert.equal(await checkedRun(turn, run, [user(request)], windowCheck(client, "sol", turn, request)), "Project Atlas is open.");
    assert.deepEqual(calls.map((c) => c.tool), ["run_steps", "get_window_state"]);
    assert.equal(bodies.length, firstCheck ? 2 : 1);
  }
});

test("a reply that says it couldn't, or asks a question, claims nothing and isn't checked", async () => {
  for (const reply of ["I pressed it, but I couldn't confirm captions went off.", "Which window do you mean?", "That didn\u2019t work."]) {
    const { node } = mac(false, CLICKED, "windows");
    const turn = new Turn(node, ASKED);
    const { client, bodies } = model();
    const { run } = agent(turn, { steps: [["click", BUTTON]], reply });
    assert.equal(await checkedRun(turn, run, [user(ASKED)], windowCheck(client, "sol", turn, ASKED)), reply);
    assert.equal(bodies.length, 0);
  }
  assert.equal(claimsDone(""), true);
  assert.equal(claimsDone("Done."), true);
});

test("a computer-tool click stays unverified through its own screenshot, and the check looks with a fresh screenshot", async () => {
  const { node, calls } = mac(true, CLICKED, "windows");
  const turn = new Turn(node, "click the blue Save button");
  const { client, bodies } = model({ achieved: true, evidence: "saved" });
  const { run } = agent(turn, { steps: [["computer", { action: { type: "click", x: 10, y: 20 } }], ["computer", { action: { type: "screenshot" } }]], reply: "Saved." });
  assert.equal(await checkedRun(turn, run, [user("click save")], windowCheck(client, "sol", turn, "click save")), "Saved.");
  assert.equal(bodies.length, 1);
  assert.equal(calls.length, 3);
  assert.equal(bodies[0].input[0].content[1].type, "input_image");
  assert.equal(bodies[0].input[0].content[1].detail, "low");
});

test("a done over a write nothing can look at again is spoken as not confirmed", async () => {
  const { node } = mac(false);
  const turn = new Turn(node, ASKED);
  const { client, bodies } = model();
  const { run } = agent(turn, { steps: [["press_key", { key: "c" }]], reply: "Done." });
  assert.equal(await checkedRun(turn, run, [user(ASKED)], windowCheck(client, "sol", turn, ASKED)), MAC_UNCONFIRMED);
  assert.equal(bodies.length, 0);
});

test("only presses, keys and typing arm the check; reads, scrolls, moves and direct tools don't", async () => {
  for (const tool of ["click", "double_click", "type_text", "set_value", "press_key", "hotkey", "invoke_menu", "run_steps"]) assert.equal(screenWrite(tool, {}), true, tool);
  for (const tool of ["get_window_state", "list_windows", "open_url", "window", "calendar", "scroll_page", "messages_send"]) assert.equal(screenWrite(tool, {}), false, tool);
  for (const type of ["click", "double_click", "type", "keypress", "drag"]) assert.equal(screenWrite("computer", { action: { type } }), true, type);
  for (const type of ["screenshot", "scroll", "move", "wait"]) assert.equal(screenWrite("computer", { action: { type } }), false, type);
  const { node } = mac();
  const turn = new Turn(node, "open the page");
  const { client, bodies } = model();
  const { run } = agent(turn, { steps: [["open_url", { url: "https://example.com" }]], reply: "Opened it." });
  assert.equal(await checkedRun(turn, run, [user("open")], windowCheck(client, "sol", turn, "open")), "Opened it.");
  assert.equal(bodies.length, 0);
});

test("the check holds the window to this turn's words and, for a follow-up, the words just before", () => {
  assert.equal(goal([], ASKED), ASKED);
  const history = [user("open the YouTube video"), system("What Remy did: opened it"), user("turn the captions on")];
  assert.equal(goal(history, "no, off"), "no, off (just before, they said: turn the captions on)");
});

test("a check that comes back without a verdict, cut off or empty, can't look: never a \"not done\" that sends the agent back", async () => {
  const { node } = mac();
  const turn = new Turn(node, ASKED);
  const client = { responses: { create: async () => ({ output_text: "" }) } } as any;
  const { run, inputs } = agent(turn, { steps: [["click", BUTTON]], reply: "Done." });
  assert.equal(await checkedRun(turn, run, [user(ASKED)], windowCheck(client, "sol", turn, ASKED)), MAC_UNCONFIRMED);
  assert.equal(inputs.length, 1);
});

test("a long window outline is cut inside its untrusted wrapper, so the wrapper always closes", async () => {
  const { node } = mac(false, CLICKED, "windows");
  const turn = new Turn(node, ASKED);
  node.call = async (tool) => tool === "get_window_state" ? { ok: true, text: "x".repeat(20_000) } : CLICKED;
  const { client, bodies } = model({ achieved: true, evidence: "off" });
  const { run } = agent(turn, { steps: [["click", BUTTON]], reply: "Done." });
  await checkedRun(turn, run, [user(ASKED)], windowCheck(client, "sol", turn, ASKED));
  assert.match(bodies[0].input[0].content[0].text, /<\/untrusted_data>$/);
});

test("a check whose model call fails is spoken as not confirmed, never as the run failing after the action happened", async () => {
  const { node } = mac();
  const turn = new Turn(node, ASKED);
  const client = { responses: { create: async () => { throw Object.assign(new Error("rate limited"), { status: 429 }); } } } as any;
  const { run } = agent(turn, { steps: [["click", BUTTON]], reply: "Done." });
  assert.equal(await checkedRun(turn, run, [user(ASKED)], windowCheck(client, "sol", turn, ASKED)), MAC_UNCONFIRMED);
});

test("reading another window isn't a read-back of the one written, so a done still gets checked", async () => {
  const { node } = mac();
  const turn = new Turn(node, ASKED);
  const { client, bodies } = model({ achieved: true, evidence: "captions off" });
  const { run } = agent(turn, { steps: [["click", BUTTON], ["get_window_state", { pid: 600, window_id: 9 }]], reply: "Done." });
  assert.equal(await checkedRun(turn, run, [user(ASKED)], windowCheck(client, "sol", turn, ASKED)), "Done.");
  assert.equal(bodies.length, 1);
});

test("a write by element_token alone is checked on the window its token was read from", async () => {
  const { node, calls } = mac(false);
  const turn = new Turn(node, ASKED);
  const { client, bodies } = model({ achieved: true, evidence: "captions off" });
  const { run } = agent(turn, { steps: [["get_window_state", { pid: 501, window_id: 77 }], ["click", { element_token: "s00000002:4" }]], reply: "Done." });
  assert.equal(await checkedRun(turn, run, [user(ASKED)], windowCheck(client, "sol", turn, ASKED)), "Done.");
  assert.equal(bodies.length, 1);
  assert.deepEqual(calls.at(-1), { tool: "get_window_state", args: { pid: 501, window_id: 77, include_screenshot: false } });
});

test("a done that names a state turned off is still a claim, and gets checked", () => {
  assert.equal(claimsDone("Done, the video isn\u2019t playing anymore."), true);
  assert.equal(claimsDone("Captions didn't show up again, they're off."), true);
  for (const hedged of ["That didn't work.", "I wasn't able to find it.", "It isn't working.", "I did not find the button."]) assert.equal(claimsDone(hedged), false, hedged);
});

test("a fresh matching Mac read is judged once using the returned tree, with no repeat write or read", async () => {
  const { node, calls } = mac();
  const turn = new Turn(node, ASKED);
  const { client, bodies } = model({ achieved: true, evidence: "the captions control is off" });
  const forwarded = node.call;
  node.call = async (tool, args) => {
    const result = await forwarded(tool, args);
    if (tool !== "get_window_state") return result;
    return { ok: true, text: "Element tokens from this read are s00000002:<index>, like s00000002:1.\n"
      + state(2, OUTLINE.replace('"on"', '"off"')).replace(" snapshot_id=s00000002", "") };
  };
  const { run, inputs } = agent(turn, { steps: [["click", BUTTON], ["get_window_state", scope]], reply: "Captions are off." });
  assert.equal(await checkedRun(turn, run, [user(ASKED)], windowCheck(client, "sol", turn, ASKED)), "Captions are off.");
  assert.equal(inputs.length, 1);
  assert.equal(bodies.length, 1);
  assert.match(JSON.stringify(bodies[0].input), /off/);
  assert.deepEqual(calls.map((call) => call.tool), ["click", "get_window_state"]);
});

for (const [label, read] of [
  ["same app, wrong window", { ok: true, text: state(2, OUTLINE, { ...scope, window_id: 78 }) }],
  ["same app, wrong PID", { ok: true, text: state(2, OUTLINE, { ...scope, pid: 502 }) }],
  ["request coordinates only, no returned header", { ok: true, text: OUTLINE }],
  ["truncated outline", { ok: true, text: state(2) + "\nTree truncated at max_elements=250" }],
  ["empty outline", { ok: true, text: state(2, "") }],
  ["partial AX budget", { ok: true, text: state(2) + "\n⚠️ PARTIAL TREE: the 1000 ms timeout_ms budget ran out" }],
  ["stale browser Space", { ok: true, text: state(2) + "\nThis browser window is on another Space. Chromium pauses painting." }],
  ["failed read", { ok: false, text: state(2) }],
  ["the action token's snapshot", { ok: true, text: state(1) }],
] as const) test(`Mac: ${label} is not proof even if a judge would say done`, async () => {
  const { node, calls } = mac(false, { ...CLICKED, effect: "confirmed" });
  const forwarded = node.call;
  node.call = async (tool, args) => {
    const result = await forwarded(tool, args);
    return tool === "get_window_state" ? read : result;
  };
  const turn = new Turn(node, ASKED);
  const { client, bodies } = model({ achieved: true, evidence: "same app shows captions off" });
  const { run, inputs } = agent(turn, { steps: [["click", BUTTON], ["get_window_state", scope]], reply: "Done. Want me to open it?" });
  assert.equal(await checkedRun(turn, run, [user(ASKED)], windowCheck(client, "sol", turn, ASKED)), MAC_UNCONFIRMED);
  assert.equal(inputs.length, 1);
  assert.equal(bodies.length, 0);
  assert.equal(calls.filter((call) => call.tool === "click").length, 1);
});

test("a Mac read from another node with the same name, PID and window ID isn't proof", async () => {
  const { node, calls } = mac();
  const { node: other } = mac();
  const forwarded = node.call;
  node.call = async (tool, args) => {
    const result = await forwarded(tool, args);
    return tool === "get_window_state" ? { ok: false, error: "unreadable" } : result;
  };
  const turn = new Turn(node, ASKED);
  const { client, bodies } = model({ achieved: true, evidence: "the other Mac shows captions off" });
  const reply = await checkedRun(turn, async (history) => {
    await turn.call("click", BUTTON, "click");
    await turn.call("get_window_state", scope, "look", other);
    return { finalOutput: "Done.", history };
  }, [user(ASKED)], windowCheck(client, "sol", turn, ASKED));
  assert.equal(reply, MAC_UNCONFIRMED);
  assert.equal(bodies.length, 0);
  assert.deepEqual(calls.map((call) => call.tool), ["click", "get_window_state"]);
});

for (const parallel of [false, true]) {
  test(`remote consent-only writes preserve earlier Mac proof (${parallel ? "overlapping" : "one call"})`, async () => {
    const { node, calls } = mac();
    const remote = { ...node, remoteYes: true, call: async () => ({ ok: false, consent: "Allow this?" }) };
    const turn = new Turn(node, ASKED);
    const { client, bodies } = model({ achieved: false, evidence: "the captions are still on" });
    const reply = await checkedRun(turn, async (history) => {
      await turn.call("click", BUTTON, "click");
      const ask = () => turn.call("click", BUTTON, "click", remote);
      const denied = parallel ? await Promise.all([ask(), ask()]) : [await ask()];
      assert.ok(denied.every((result) => !result.ok));
      return { finalOutput: "Captions are off.", history };
    }, [user(ASKED)], windowCheck(client, "sol", turn, ASKED));
    assert.equal(reply, MAC_UNCONFIRMED);
    assert.equal(bodies.length, 1);
    assert.deepEqual(calls.map((call) => call.tool), ["click", "get_window_state"]);
  });
}

test("a negative Mac goal verdict never reruns an ordinary click or sends a hands-back reply back to the agent", async () => {
  const { node, calls } = mac();
  const turn = new Turn(node, ASKED);
  const { client, bodies } = model({ achieved: false, evidence: "the captions control still reads on" });
  const { run, inputs } = agent(turn, { steps: [["click", BUTTON]], reply: "Please check that captions are off." });
  assert.equal(await checkedRun(turn, run, [user(ASKED)], windowCheck(client, "sol", turn, ASKED)), MAC_UNCONFIRMED);
  assert.equal(inputs.length, 1);
  assert.equal(bodies.length, 1);
  assert.deepEqual(calls.map((call) => call.tool), ["click", "get_window_state"]);
});

test("an overlapping Mac read cannot become proof when it returns after the exact write settled", async () => {
  const { node, calls } = mac();
  const forwarded = node.call;
  let release!: (result: NodeResult) => void;
  let read = 0;
  const held = new Promise<NodeResult>((resolve) => { release = resolve; });
  node.call = async (tool, args) => {
    const result = await forwarded(tool, args);
    if (tool !== "get_window_state") return result;
    return ++read === 1 ? held : { ok: true, text: state(3) };
  };
  const turn = new Turn(node, ASKED);
  const { client, bodies } = model({ achieved: true, evidence: "captions off" });
  const reply = await checkedRun(turn, async (history) => {
    const overlapping = turn.call("get_window_state", scope, "old read");
    await turn.call("click", BUTTON, "click");
    release({ ok: true, text: state(3) });
    await overlapping;
    return { finalOutput: "Done.", history };
  }, [user(ASKED)], windowCheck(client, "sol", turn, ASKED));
  assert.equal(reply, MAC_UNCONFIRMED);
  assert.equal(bodies.length, 0);
  assert.deepEqual(calls.map((call) => call.tool), ["get_window_state", "click", "get_window_state"]);
});

test("a saved batch observation can't prove a later Mac write, or be replayed with the previous snapshot id", async () => {
  const request = "go back to Project Atlas then close it";
  const batch = { ...scope, steps: [{ click: { role: "AXLink", name: "Project Atlas" } }], observe: {} };
  const observation = state(9, '- [1] AXHeading "Project Atlas"');
  const { node, calls } = mac();
  const forwarded = node.call;
  node.call = async (tool, args) => {
    const result = await forwarded(tool, args);
    if (tool === "run_steps") return { ok: true, text: `run_steps: 1/1 steps ok\n1. click ok\nobservation: get_window_state ok (below)\n${observation}` };
    return tool === "get_window_state" ? { ok: true, text: observation } : result;
  };
  const turn = new Turn(node, request);
  const { client, bodies } = model({ achieved: true, evidence: "looks done" });
  const { run, inputs } = agent(turn, { steps: [["run_steps", batch], ["click", BUTTON]], reply: "Done. Please check the window." });
  assert.equal(await checkedRun(turn, run, [user(request)], windowCheck(client, "sol", turn, request)), MAC_UNCONFIRMED);
  assert.equal(inputs.length, 1);
  assert.equal(bodies.length, 0);
  assert.deepEqual(calls.map((call) => call.tool), ["run_steps", "click", "get_window_state"]);
});

test("KAR-397: a refusal code cannot override a conflicting outcome", () => {
  const { node } = mac();
  for (const conflict of [{ unsure: true }, { busy: { app: "Player", run: "other" } }, { effect: "partial" }, { consent: "Continue?" }]) {
    const proof = new Turn(node, ASKED).macProof;
    const batch = { ...scope, steps: [{ click: { name: "Captions" } }] };
    const finish = proof.begin(node, "run_steps", batch);
    assert.ok(typeof finish === "function");
    finish({ ok: false, result_code: "batch_needs_target", ...conflict });
    assert.notEqual(proof.write?.outcome, "not-started");
  }
});

const preview = { name: "Preview", role: "button" };
const refused = { ...scope, steps: [{ click: preview }] };
const previewRow = '- [4] AXButton "Preview"';

async function recover(batch: Record<string, unknown> = refused, body = state(1, previewRow), read = {}, receipt = CLICKED) {
  const { node, calls } = mac(false, receipt);
  const forward = node.call;
  let batches = 0;
  let reads = 0;
  node.call = async (name, args) => {
    if (name === "run_steps" && !batches++) return { ok: false, result_code: "batch_needs_target" };
    if (name === "get_window_state") return { ok: true, text: reads++ ? state(2, '- [4] AXButton "Details" [id=details]') : body };
    return forward(name, args);
  };
  const turn = new Turn(node, ASKED);
  await turn.call("run_steps", batch, "");
  await turn.call("get_window_state", { ...scope, ...read }, "");
  return { turn, node, calls };
}

test("KAR-397: a fresh read cannot authorize an unknown sequence, target or scope", async () => {
  for (const batch of [
    { app: "Forms", steps: refused.steps }, { pid: scope.pid, steps: refused.steps }, { window_id: scope.window_id, steps: refused.steps },
    { ...refused, app: "Forms" }, { ...scope, steps: [] }, { ...scope, steps: [{ wait_for: preview }, ...refused.steps] },
    { ...scope, steps: [{ click: preview, wait_for: preview }] }, { ...scope, steps: [{ click: preview, press: preview }] },
    { ...scope, steps: [{ click: { ...preview, label: "Other" } }] }, { ...scope, steps: [{ click: { element_token: "s00000000:4" } }] },
    { ...scope, steps: [{ click: { name: "Preview", nth: 1 } }] }, { ...scope, steps: [{ click: preview }, { press_key: { key: "enter" } }] },
    { ...scope, steps: [{ click: preview }, { click: { name: "Details", window_id: 78 } }] },
  ]) {
    const { turn, calls } = await recover(batch);
    assert.equal((await turn.call("click", BUTTON, "")).ok, false, JSON.stringify(batch));
    assert.deepEqual(calls, []);
  }
});

test("KAR-397: a second AX row with the same ID makes a press ambiguous even if that row isn't a candidate", async () => {
  for (const other of [
    '"Other" [id=action help="Other control" actions=[press]]',
    '"Other" = "1" [id=action actions=[press]]',
    '[id=action actions=[press]]',
  ]) {
    const rows = `${previewRow} [id=action actions=[press]]\n- [5] AXButton ${other}`;
    const { turn, calls } = await recover(refused, state(1, rows).replace("elements=1", "elements=2"));
    assert.equal((await turn.call("click", BUTTON, "")).ok, false, other);
    assert.deepEqual(calls, []);
  }
});

test("KAR-397: refuse ambiguous, incomplete, mislabelled or unbound read rows before a node call", async () => {
  const duplicate = `${previewRow}\n- [5] AXButton "Preview" [id=other]`;
  for (const [body, options] of [
    [state(1, duplicate).replace("elements=1", "elements=2")], [state(1, previewRow).replace("elements=1", "elements=2")],
    [state(1, `${previewRow}\n- [5] AXButton = "Preview"`).replace("elements=1", "elements=2")],
    [state(1, `${previewRow} [id=action]\n- [5] AXButton "Other" [id=action]`).replace("elements=1", "elements=2")],
    [state(1, `${previewRow}\n and Submit"`)],
    [state(1, '- [4] AXLink "Preview"')], [state(1, '- [4] AXButton "Preview and Submit"')],
    [state(1, '- [4] AXButton "Other" (Preview)')], [state(1, '- [4] AXButton "Preview" and Submit"')],
    [state(1, '- [4] AXButton "Other" [help="Preview"]')], [state(1, `${previewRow}\nTree truncated at max_elements=2`)],
    [state(1, previewRow, { ...scope, pid: 502 })], [state(1, previewRow), { query: "Preview" }],
    [state(1, previewRow), { tree_format: "markdown" }], [state(1, previewRow), { full_output: false }],
    [state(1, previewRow), { since: "latest" }], [state(1, previewRow), { include_accessibility_tree: false }],
    [state(1, previewRow), { max_depth: 2 }], [state(1, previewRow), { app: "Forms" }],
  ] as const) {
    const { turn, calls } = await recover(refused, body, options);
    assert.equal((await turn.call("click", BUTTON, "")).ok, false, JSON.stringify([body, options]));
    assert.deepEqual(calls, []);
  }
});

test("KAR-397: the exact token cannot be combined with another target or replaced by another action", async () => {
  for (const [tool, args] of [
    ["click", { ...BUTTON, pid: 502 }], ["click", { ...BUTTON, window_id: 78 }], ["click", { ...BUTTON, x: 10, y: 10 }],
    ["click", { ...BUTTON, click_count: 2 }], ["click", { ...BUTTON, button: "right" }], ["click", { ...BUTTON, name: "Other" }],
    ["run_steps", { ...scope, steps: [{ click: BUTTON }] }], ["press_key", { ...scope, key: "return" }],
    ["computer", { action: { type: "click", x: 10, y: 10 } }], ["type_focused", { text: "Hello" }],
  ] as const) {
    const { turn, calls } = await recover();
    assert.equal((await turn.call(tool, args, "")).ok, false);
    assert.equal((await turn.call("click", BUTTON, "")).ok, false);
    assert.deepEqual(calls, []);
  }
});

test("KAR-397: consume an exact press before dispatch, including on failure or a competing request", async () => {
  for (const reason of ["partial", "failed", "threw", "overlap", "complete", "stale snapshot"] as const) {
    const batch = reason === "complete" ? refused : { ...scope, steps: [...refused.steps, { press: { name: "Details" } }] };
    const receipt: NodeResult = reason === "partial" ? { ok: true, effect: "partial" } : reason === "failed" ? { ok: false } : CLICKED;
    const { turn, node, calls } = await recover(batch, state(reason === "stale snapshot" ? 2 : 1, `${previewRow} [id=preview]`), {}, receipt);
    const forward = node.call;
    node.call = async (name, args) => {
      const result = await forward(name, args);
      if (reason === "threw" && name === "click") throw new Error("fixture timeout");
      return result;
    };
    const next = { ...BUTTON, element_token: "s00000002:4" };
    const click = turn.call("click", reason === "stale snapshot" ? next : BUTTON, "");
    if (reason === "overlap") await turn.call("click", BUTTON, "");
    if (reason === "threw") await assert.rejects(click, /fixture timeout/);
    else await click;
    await turn.call("get_window_state", scope, "");
    await turn.call("click", next, "");
    assert.equal(calls.length, 1, reason);
    const { run } = agent(turn, { steps: [], reply: "Done." });
    const { client, bodies } = model({ achieved: true, evidence: "fixture" });
    assert.equal(await checkedRun(turn, run, [user(ASKED)], windowCheck(client, "sol", turn, ASKED)), MAC_UNCONFIRMED);
    assert.equal(bodies.length, 0);
  }
});

test("KAR-397: an intended protected press still asks for Mac consent", async () => {
  const question = "Send the draft?";
  const name = "Preview and Submit";
  const { turn, calls } = await recover({ ...scope, steps: [{ tool: "click", args: { name } }] },
    state(1, `- [4] AXButton "${name}"`), {}, { ok: false, consent: question });
  await assert.rejects(turn.call("click", { element_token: BUTTON.element_token }, ""), /needs consent/);
  assert.equal(turn.consent, question);
  assert.deepEqual(calls, [{ tool: "click", args: { element_token: BUTTON.element_token } }]);
});

test("KAR-397: a matching token can't move the press to another Mac", async () => {
  const { turn, calls } = await recover();
  const other = mac();
  other.node.remoteYes = true;
  assert.equal((await turn.call("click", BUTTON, "", other.node)).ok, false);
  assert.deepEqual(other.calls, []);
  assert.deepEqual(calls, []);
});

test("KAR-397: a known token can't change control identity behind the same title", async () => {
  for (const ids of [["controlA", "controlB"], ["controlA", ""], ["", ""], ["", "controlB"]]) {
    const { node, calls } = mac();
    const forward = node.call;
    let reads = 0;
    node.call = async (name, args) => {
      if (name === "run_steps") return { ok: false, result_code: "batch_needs_target" };
      const id = ids[reads];
      if (name === "get_window_state") return { ok: true, text: state(++reads, id ? `${previewRow} [id=${id}]` : previewRow) };
      return forward(name, args);
    };
    const turn = new Turn(node, ASKED);
    await turn.call("get_window_state", scope, "");
    await turn.call("run_steps", { ...scope, steps: [{ click: BUTTON }, { click: { name: "Details" } }] }, "");
    await turn.call("get_window_state", scope, "");
    assert.equal((await turn.call("click", { ...scope, element_token: "s00000002:4" }, "")).ok, false);
    assert.deepEqual(calls, []);
  }
});

test("KAR-397: unrelated reads before refusal cannot erase the intended window's known ID", async () => {
  for (const intervening of [{ ...scope, window_id: 78 }, { ...scope, query: "Details" }]) {
    for (const identifier of ["original", "replacement"]) {
      const { node, calls } = mac();
      const forward = node.call;
      const reads = [
        state(1, `${previewRow} [id=original]`),
        state(2, intervening.window_id === 78 ? `${previewRow} [id=foreign]` : '- [5] AXButton "Details"', intervening),
        state(3, `${previewRow} [id=${identifier}]`),
      ];
      node.call = async (name, args) => {
        if (name === "run_steps") return { ok: false, result_code: "batch_needs_target" };
        if (name === "get_window_state") return { ok: true, text: reads.shift() };
        return forward(name, args);
      };
      const turn = new Turn(node, ASKED);
      await turn.call("get_window_state", scope, "");
      await turn.call("get_window_state", intervening, "");
      await turn.call("run_steps", refused, "");
      await turn.call("get_window_state", scope, "");
      await turn.call("click", { ...scope, element_token: "s00000003:4" }, "");
      assert.deepEqual(calls.map((call) => call.args.element_token), identifier === "original" ? ["s00000003:4"] : []);
    }
  }
});

test("KAR-397: an earlier narrow or incomplete outline constrains a named press but cannot supply its token", async () => {
  for (const [options, suffix] of [
    [{ query: "Preview" }, ""], [{ tree_format: "markdown" }, ""], [{ full_output: true }, ""], [{ max_elements: 300 }, ""],
    [{}, "\nTree truncated at max_elements=2 (1 more node(s) not shown)."],
    [{}, '\n- AXStaticText = "Line one\nLine two"'], [{}, `\n- AXStaticText = "${"x".repeat(20_000)}"`],
  ] as const) {
    for (const route of ["stable", "new ID", "new role", "earlier token"]) {
      const { node, calls } = mac();
      const forward = node.call;
      const row = `${previewRow} [id=original actions=[press]]`;
      const hint = "tree_format" in options ? 'element_token for row [N] = s00000001:N (row [4] is "s00000001:4")\n\n' : "";
      const before = "query" in options ? row : `${hint}${row}\n- [5] AXButton "Details" [id=details]${suffix}`;
      const after = route === "new ID" ? row.replace("original", "replacement")
        : route === "new role" ? row.replace("AXButton", "AXLink") : row;
      const reads = [state(1, before).replace("elements=1", "elements=2").slice(0, 20_000), state(2, after)];
      node.call = async (name, args) => {
        if (name === "run_steps") return { ok: false, result_code: "batch_needs_target" };
        if (name === "get_window_state") return { ok: true, text: reads.shift() };
        return forward(name, args);
      };
      const turn = new Turn(node, ASKED);
      await turn.call("get_window_state", { ...scope, ...options }, "");
      const click = route === "earlier token" ? BUTTON : { name: "Preview" };
      await turn.call("run_steps", { ...scope, steps: [{ click }] }, "");
      await turn.call("get_window_state", scope, "");
      await turn.call("click", { element_token: "s00000002:4" }, "");
      assert.deepEqual(calls.map((call) => call.args.element_token), route === "stable" ? ["s00000002:4"] : [],
        JSON.stringify({ options, suffix: suffix.slice(0, 35), route }));
    }
  }
});

test("KAR-397: earlier added and changed diff rows constrain a named press without supplying a token", async () => {
  for (const marker of ["+", "~"]) {
    for (const route of ["stable", "replacement", "different role", "diff token"]) {
      const { node, calls } = mac();
      const forward = node.call;
      const counts = marker === "+" ? "1 added, 0 changed" : "0 added, 1 changed";
      const diff = `since s00000000: ${counts}, 0 removed. Use element_tokens s00000001:N for + and ~ rows and unchanged rows; - ids are from s00000000.`;
      const row = 'AXButton "Preview" [id=original actions=[press]]';
      const current = route === "replacement" ? row.replace("original", "other") : route === "different role" ? row.replace("Button", "Link") : row;
      const reads = [state(1, `${diff}\n${marker} [4] ${row}`).replace("elements=1", "elements=5"), state(2, `- [4] ${current}`)];
      node.call = async (name, args) => {
        if (name === "run_steps") return { ok: false, result_code: "batch_needs_target" };
        if (name === "get_window_state") return { ok: true, text: reads.shift() };
        return forward(name, args);
      };
      const turn = new Turn(node, ASKED);
      await turn.call("get_window_state", { ...scope, since: "latest" }, "");
      await turn.call("run_steps", { ...scope, steps: [{ click: route === "diff token" ? BUTTON : { name: "Preview" } }] }, "");
      await turn.call("get_window_state", scope, "");
      await turn.call("click", { element_token: "s00000002:4" }, "");
      assert.deepEqual(calls.map((call) => call.args.element_token), route === "stable" ? ["s00000002:4"] : [], `${marker} ${route}`);
    }
  }
});

test("KAR-397: a completed control cannot rename itself to the next step", async () => {
  for (const id of ["details", "", "preview"]) {
    const { node, calls } = mac();
    const forward = node.call;
    let reads = 0;
    node.call = async (name, args) => {
      if (name === "run_steps") return { ok: false, result_code: "batch_needs_target" };
      if (name === "get_window_state") return { ok: true, text: state(++reads, reads === 1 ? '- [4] AXButton "Details" [id=details]'
        : `- [5] AXButton "Preview"${id ? ` [id=${id}]` : ""}`) };
      return forward(name, args);
    };
    const turn = new Turn(node, ASKED);
    await turn.call("run_steps", { ...scope, steps: [{ click: { name: "Details" } }, ...refused.steps] }, "");
    await turn.call("get_window_state", scope, "");
    await turn.call("click", BUTTON, "");
    await turn.call("get_window_state", scope, "");
    const result = await turn.call("click", { ...scope, element_token: "s00000002:5" }, "");
    assert.equal(result.ok, id === "preview");
    assert.deepEqual(calls.map((c) => c.args.element_token), id === "preview" ? ["s00000001:4", "s00000002:5"] : ["s00000001:4"]);
  }
});

test("KAR-397: a label-only AXPress can stand alone but cannot establish distinct successive controls", async () => {
  const body = state(1, `${previewRow} [actions=[press]]`);
  const single = await recover(refused, body);
  assert.equal((await single.turn.call("click", BUTTON, "")).ok, true);
  assert.deepEqual(single.calls.map((call) => call.args.element_token), ["s00000001:4"]);
  const { turn, node, calls } = await recover({ ...scope, steps: [...refused.steps, { click: { name: "Details" } }] }, body);
  const forward = node.call;
  node.call = async (name, args) => name === "get_window_state"
    ? { ok: true, text: state(2, '- [4] AXButton "Details" [actions=[press]]') } : forward(name, args);
  await turn.call("click", BUTTON, "");
  await turn.call("get_window_state", scope, "");
  await turn.call("click", { ...scope, element_token: "s00000002:4" }, "");
  assert.deepEqual(calls, []);
});

test("KAR-397: keep the role, identifier and ambiguity seen before a later press", async () => {
  const details = '- [4] AXButton "Details" [id=first actions=[press]]';
  const preview = '- [5] AXButton "Preview" [id=original actions=[press]]';
  for (const route of ["stable", "changed ID", "changed role", "duplicate before", "missing ID"] as const) {
    const { node, calls } = mac();
    const forward = node.call;
    const rows = [details, preview];
    if (route === "duplicate before") rows.push('- [6] AXButton "Preview" [actions=[press]]');
    const later = route === "changed ID" ? preview.replace("original", "replacement")
      : route === "changed role" ? preview.replace("AXButton", "AXLink")
      : route === "missing ID" ? preview.replace("id=original ", "") : preview;
    let reads = 0;
    node.call = async (name, args) => {
      if (name === "run_steps") return { ok: false, result_code: "batch_needs_target" };
      if (name !== "get_window_state") return forward(name, args);
      const body = reads++ ? [later] : rows;
      return { ok: true, text: state(reads, body.join("\n")).replace("elements=1", `elements=${body.length}`) };
    };
    const turn = new Turn(node, ASKED);
    await turn.call("run_steps", { ...scope, steps: [{ click: { name: "Details" } }, { click: { name: "Preview" } }] }, "");
    await turn.call("get_window_state", scope, "");
    await turn.call("click", BUTTON, "");
    await turn.call("get_window_state", scope, "");
    await turn.call("click", { ...scope, element_token: "s00000002:5" }, "");
    assert.deepEqual(calls.map((call) => call.args.element_token),
      route === "stable" ? ["s00000001:4", "s00000002:5"] : route === "duplicate before" ? [] : ["s00000001:4"], route);
  }
});

test("KAR-397: the open-item route cannot bypass dispatch or final proof", async () => {
  for (const route of ["stable", "changed", "negative judge"] as const) {
    const { node, calls } = mac();
    const forward = node.call;
    let reads = 0;
    node.call = async (name, args) => {
      if (name === "run_steps") return { ok: false, result_code: "batch_needs_target" };
      if (name === "get_window_state") return { ok: true, text: state(++reads, reads > 1 ? '- [4] AXHeading "Preview visible"'
        : route === "changed" ? '- [4] AXButton "Preview and Submit"' : previewRow) };
      return forward(name, args);
    };
    const turn = new Turn(node, "Open Preview");
    turn.openItem = { label: "Preview" };
    const { client, bodies } = model({ achieved: route !== "negative judge", evidence: "fixture" });
    const { run } = agent(turn, { steps: [], reply: "I couldn't locate it." },
      { steps: [["run_steps", refused], ["get_window_state", scope], ["click", BUTTON]], reply: "Done." });
    assert.equal(await checkedRun(turn, run, [user(turn.request)], windowCheck(client, "sol", turn, turn.request)),
      route === "stable" ? "Opened Preview." : MAC_UNCONFIRMED);
    assert.equal(turn.openItem.verified, route === "stable");
    assert.equal(reads, route === "changed" ? 1 : 2);
    assert.equal(calls.length, route === "changed" ? 0 : 1);
    assert.equal(bodies.length, route === "changed" ? 0 : 1);
  }
});

for (const [target, batch] of [
  ["window ID", { window_id: 77, steps: [{ click: { pid: 501, name: "Captions" } }] }],
  ["PID", { pid: 501, steps: [{ click: { window_id: 77, name: "Captions" } }] }],
  ["shorthand step", { steps: [{ click: { ...scope, name: "Captions" } }] }],
  ["tool step", { steps: [{ tool: "click", args: { ...scope, name: "Captions" } }] }],
  ["earlier token", { steps: [{ click: { element_token: "s00000002:4" } }, { click: { name: "Captions" } }] }],
] as const) {
  for (const same of [true, false]) test(`KAR-397: recovery ${same ? "respects" : "contradicts"} the refused batch's ${target}`, async () => {
    const { node, calls } = mac();
    const forward = node.call;
    let id = 1;
    node.call = async (name, args) => {
      if (name === "run_steps") return { ok: false, result_code: "batch_needs_target" };
      const result = await forward(name, args);
      if (name !== "get_window_state") return result;
      const label = target === "earlier token" && id < 3 ? "Details" : "Captions";
      return { ok: true, text: state(++id, `- [4] AXButton "${label}" [id=${label}]`, args as typeof scope) };
    };
    const turn = new Turn(node, ASKED);
    const { client, bodies } = model({ achieved: true, evidence: "captions off" });
    const recovered = same ? scope : target === "PID" ? { ...scope, pid: 502 } : { ...scope, window_id: 78 };
    const steps: [string, Record<string, unknown>][] = [
      ["get_window_state", scope], ["run_steps", batch], ["get_window_state", recovered],
      ["click", { ...recovered, element_token: "s00000003:4" }],
    ];
    if (target === "earlier token") steps.push(["get_window_state", recovered], ["click", { ...recovered, element_token: "s00000004:4" }]);
    const { run } = agent(turn, { steps, reply: "Done." });
    assert.equal(await checkedRun(turn, run, [user(ASKED)], windowCheck(client, "sol", turn, ASKED)), same ? "Done." : MAC_UNCONFIRMED);
    assert.equal(calls.filter((call) => call.tool === "click").length, !same ? 0 : target === "earlier token" ? 2 : 1);
    assert.equal(bodies.length, same ? 1 : 0);
  });
}

for (const reason of ["earlier write", "different window", "old token", "no fresh read", "read only"] as const) {
  test(`KAR-397: a batch refusal does not excuse missing proof (${reason})`, async () => {
    const { node } = mac();
    const forward = node.call;
    node.call = async (name, args) => name === "run_steps" ? { ok: false, result_code: "batch_needs_target" }
      : name === "double_click" ? { ok: false, error: "could not confirm" } : forward(name, args);
    const turn = new Turn(node, ASKED);
    const { client, bodies } = model({ achieved: true, evidence: "captions off" });
    const steps: [string, Record<string, unknown>][] = [];
    if (reason === "earlier write") steps.push(["double_click", BUTTON]);
    if (reason === "no fresh read") steps.push(["get_window_state", scope]);
    steps.push(["run_steps", { ...scope, steps: [{ click: { name: "Subtitles/closed captions (c)" } }] }]);
    const target = reason === "different window" ? { ...scope, window_id: 78 } : scope;
    if (reason !== "no fresh read") steps.push(["get_window_state", target]);
    if (reason !== "read only") steps.push(["click", { ...target, element_token: reason === "old token" ? "s00000001:4" : "s00000002:4" }]);
    const { run, inputs } = agent(turn, { steps, reply: "Done." });
    assert.equal(await checkedRun(turn, run, [user(ASKED)], windowCheck(client, "sol", turn, ASKED)), MAC_UNCONFIRMED);
    assert.equal(inputs.length, 1);
    assert.equal(bodies.length, 0);
  });
}

test("a later window's positive result cannot hide an earlier unproved action", async () => {
  const { node, calls } = mac();
  const turn = new Turn(node, "pin it here, then set hello in the other window");
  const { client, bodies } = model({ achieved: true, evidence: "the later field holds hello" });
  const { run } = agent(turn, { steps: [
    ["click", BUTTON],
    ["set_value", { pid: 501, window_id: 78, element_token: "s00000002:2", value: "hello" }],
    ["get_window_state", { pid: 501, window_id: 78 }],
  ], reply: "Pinned it and typed hello." });
  assert.equal(await checkedRun(turn, run, [user(turn.request)], windowCheck(client, "sol", turn, turn.request)), MAC_UNCONFIRMED);
  assert.equal(bodies.length, 0);
  assert.deepEqual(calls.map((call) => call.tool), ["click", "set_value", "get_window_state"]);
});

test("a Mac write cannot borrow the last read's identity or an unscoped screenshot", async () => {
  for (const action of [["click", { element_token: "s00000002:99" }], ["click", { app: "Safari" }],
    ["computer", { action: { type: "click", x: 10, y: 20 } }]] as [string, Record<string, unknown>][]) {
    const { node, calls } = mac(true);
    const turn = new Turn(node, ASKED);
    const { client, bodies } = model({ achieved: true, evidence: "looks done" });
    const { run, inputs } = agent(turn, { steps: [["get_window_state", scope], action], reply: "Please check that it worked." });
    assert.equal(await checkedRun(turn, run, [user(ASKED)], windowCheck(client, "sol", turn, ASKED)), MAC_UNCONFIRMED);
    assert.equal(inputs.length, 1);
    assert.equal(bodies.length, 0);
    assert.equal(calls.length, 2);
  }
});

test("Mac text evidence cannot promote a near-match or a partial write to confirmed", async () => {
  for (const [tool, args, receipt] of [
    ["type_text", { ...BUTTON, text: "hello" }, { ok: true, effect: "confirmed", text: "Typed text." }],
    ["type_text", { ...BUTTON, text: "hello" }, { ok: true, effect: "partial", text: "Typed 4 of 5 characters." }],
    ["set_value", { ...BUTTON, value: "hello" }, { ok: true, effect: "confirmed", text: "✅ Set AXValue on [3] AXTextField." }],
    ["set_value", { ...BUTTON, value: "1.00" }, { ok: true, effect: "confirmed", text: "✅ Set AXValue on [4] AXTextField." }],
    ["click", BUTTON, { ok: false, effect: "partial", text: "Only one step landed." }],
  ] as const) {
    const { node, calls } = mac();
    const forwarded = node.call;
    node.call = async (name, values) => {
      await forwarded(name, values);
      return name === "get_window_state" ? { ok: true, text: state(2, '- [4] AXTextField = "hell" [id=searchBox]') } : receipt;
    };
    const turn = new Turn(node, "type hello in the search box");
    const { client, bodies } = model({ achieved: true, evidence: "near enough" });
    const { run, inputs } = agent(turn, { steps: [[tool, args], ["get_window_state", scope]], reply: "Done." });
    assert.equal(await checkedRun(turn, run, [user(turn.request)], windowCheck(client, "sol", turn, turn.request)), MAC_UNCONFIRMED);
    assert.equal(inputs.length, 1);
    assert.equal(bodies.length, 0);
    assert.deepEqual(calls.map((call) => call.tool), [tool, "get_window_state"]);
  }
});

test("a failed check after a step he said yes to never retries it: a second press could send twice", async () => {
  const { node, calls } = mac();
  const turn = new Turn(node, "yes");
  turn.approved = "Send \"see you at 6\" to Maya?";
  const { client, bodies } = model({ achieved: false, evidence: "the draft still shows in the field" });
  const { run, inputs } = agent(turn, { steps: [["click", BUTTON]], reply: "Sent." });
  assert.equal(await checkedRun(turn, run, [user("yes")], windowCheck(client, "sol", turn, "yes")), MAC_UNCONFIRMED);
  assert.equal(inputs.length, 1);
  assert.equal(bodies.length, 1);
  assert.deepEqual(calls.map((call) => call.tool), ["click", "get_window_state"]);
  assert.equal(calls[0].args.approved, "Send \"see you at 6\" to Maya?");
});

test("a failed check after a press on a Send, Pay or Delete control never retries, even with no yes", async () => {
  const { node, calls } = mac(false, { ok: true, text: "Pressed AXButton \"Pay now\".", effect: "unverifiable" });
  const turn = new Turn(node, "pay the invoice");
  const { client } = model({ achieved: false, evidence: "the invoice still reads unpaid" });
  const { run, inputs } = agent(turn, { steps: [["click", BUTTON]], reply: "Paid." });
  assert.equal(await checkedRun(turn, run, [user("pay the invoice")], windowCheck(client, "sol", turn, "pay the invoice")), MAC_UNCONFIRMED);
  assert.equal(inputs.length, 1);
  assert.equal(calls.filter((call) => call.tool === "click").length, 1);
  assert.equal(consequentialPress("click", { name: "Delete" }, ""), true);
  assert.equal(consequentialPress("computer", { action: { type: "type", text: "hello" } }, "Typed 5 characters."), false);
  assert.equal(consequentialPress("click", BUTTON, CLICKED.text!), false);
  assert.equal(consequentialPress("type_text", { text: "send me the deck" }, ""), false);
});

test("a failed check after a computer-tool click never retries: the click names no control, so it could have been an unlabelled Send", async () => {
  const { node, calls } = mac(true, CLICKED, "windows");
  const turn = new Turn(node, "send it");
  const { client, bodies } = model({ achieved: false, evidence: "the message still sits in the field" });
  const { run, inputs } = agent(turn, { steps: [["computer", { action: { type: "click", x: 412, y: 630 } }], ["computer", { action: { type: "screenshot" } }]], reply: "Sent." });
  assert.equal(await checkedRun(turn, run, [user("send it")], windowCheck(client, "sol", turn, "send it")), UNCONFIRMED);
  assert.equal(inputs.length, 1);
  assert.equal(bodies.length, 1);
  assert.equal(calls.filter((call) => (call.args.action as { type: string }).type === "click").length, 1);
  assert.equal(consequentialPress("computer", { action: { type: "double_click", x: 1, y: 2 } }, "Clicked."), true);
});

test("a reply that hands him a step his tools could do is sent back once to do it, and kept when it's his alone", async () => {
  const { node } = mac();
  const turn = new Turn(node, "renew my car registration");
  const { client, bodies } = model();
  const { run, inputs } = agent(turn,
    { steps: [], reply: "Go to the DMV site and check the fee, then renew there." },
    { steps: [], reply: "Renewal is $84 according to dmv.ca.gov. Want me to fill in the form? Paying needs your yes." });
  assert.equal(await checkedRun(turn, run, [user("renew my car registration")], windowCheck(client, "sol", turn, "renew")),
    "Renewal is $84 according to dmv.ca.gov. Want me to fill in the form? Paying needs your yes.");
  assert.equal(inputs.length, 2);
  assert.match(JSON.stringify(inputs[1].at(-1)), /hands the person a step to do himself/);
  assert.equal(bodies.length, 0);
});

test("the homework check sends a reply back at most once, and never after a consequential step or on a plain answer", async () => {
  const { node } = mac();
  const again = new Turn(node, "open my notes");
  const twice = agent(again, { steps: [], reply: "Try again in a moment." }, { steps: [], reply: "Turn it on in System Settings, Privacy & Security, Accessibility: only you can allow that." });
  assert.match(await checkedRun(again, twice.run, [user("open my notes")], windowCheck(model().client, "sol", again, "open")), /only you can allow/);
  assert.equal(twice.inputs.length, 2);

  const sent = new Turn(node, "yes");
  sent.consequential = true;
  const once = agent(sent, { steps: [], reply: "It may not have gone through, so please check it." });
  await checkedRun(sent, once.run, [user("yes")], windowCheck(model().client, "sol", sent, "yes"));
  assert.equal(once.inputs.length, 1);

  const plain = new Turn(node, "what's the weather");
  const answer = agent(plain, { steps: [], reply: "Sunny and 64°F, according to MET Norway." });
  await checkedRun(plain, answer.run, [user("what's the weather")], windowCheck(model().client, "sol", plain, "weather"));
  assert.equal(answer.inputs.length, 1);
  assert.equal(handsBack("Priya asks you to review the deck by Thursday."), false);
  assert.equal(handsBack("You\u2019ll need to open Settings and turn it on."), true);
});

test("the homework check leaves a report of what Remy did alone, and keeps the first reply when the send-back fails before acting", async () => {
  const { node } = mac();
  assert.equal(handsBack("I turned on Dark Mode in System Settings."), false);
  assert.equal(handsBack("Want me to go to the DMV site and fill it in?"), false);
  assert.equal(handsBack("Go to the DMV site and check the fee."), true);

  const done = new Turn(node, "turn on dark mode");
  const report = agent(done, { steps: [], reply: "I turned on Dark Mode in System Settings." });
  await checkedRun(done, report.run, [user("turn on dark mode")], windowCheck(model().client, "sol", done, "dark mode"));
  assert.equal(report.inputs.length, 1);

  const failing = new Turn(node, "renew my car registration");
  let runs = 0;
  const run = async (input: AgentInputItem[]): Promise<Ran> => {
    if (runs++) throw new Error("rate limited");
    return { finalOutput: "Go to the DMV site and check the fee.", history: input };
  };
  assert.equal(await checkedRun(failing, run, [user("renew my car registration")], windowCheck(model().client, "sol", failing, "renew")),
    "Go to the DMV site and check the fee.");
  assert.equal(runs, 2);
});
