import assert from "node:assert/strict";
import { test } from "node:test";
import { Runner, system, user } from "@openai/agents";
import { buildAgent, cacheable, Turn, type NodeLink } from "../src/agent.ts";
import { checkedRun, windowCheck } from "../src/done.ts";
import { keysClient } from "../src/keys.ts";
import { openItemNote, openRequest } from "../src/open-item.ts";
import { untrusted } from "../src/untrusted.ts";

const ASK = "Open Issues";
const MODEL = "gpt-6.2-sol";
const SCOPE = { pid: 501, window_id: 77 };
const LIST_CALL: [string, Record<string, unknown>] = ["list_windows", {}];
const LIST = 'Found 1 window(s).\n- Capy (pid 501) "Capy" [window_id: 77]';
const PRESS = '✅ Performed AXPress on [1] AXLink "Issues".';
const HEADER = "run_steps: 1/1 steps ok\n1. click ok: " + PRESS;
const OBSERVED = "\nobservation: get_window_state ok (below)\n";
const outline = (page: string) => `- AXWindow "Capy"\n  - [1] AXLink "Issues"\n  - AXHeading "${page}"\n  - AXStaticText "Fixture Workspace"`;
const state = (page: string, id: string, windowId = SCOPE.window_id) =>
  `window_id=${windowId} pid=501 elements=1 snapshot_id=${id}\nelement_token for row [N] = ${id}:N (row [1] is "${id}:1")\n\n${outline(page)}`;
const HOME = state("Home", "s00000001");
const OPEN = state("Issues", "s00000002");
const INDEPENDENT = state("Issues", "s00000003");
const READ = { ...SCOPE, include_screenshot: false };
const FULL = { since: null };

async function replay({
  observe = FULL as Record<string, unknown> | boolean,
  batchText = HEADER + OBSERVED + OPEN,
  fresh = INDEPENDENT,
  kind = "mac" as NodeLink["kind"],
  consent = false,
  relist = false,
  appBound = false,
  overlap = false,
  judgeError = 0,
} = {}) {
  const batch = { ...SCOPE, steps: [{ tool: "click", args: { ...SCOPE, element_token: "s00000001:1" } }], observe };
  const script: [string, Record<string, unknown>][] = [["get_window_state", READ], ["run_steps", batch]];
  if (appBound) script.unshift(LIST_CALL);
  if (relist) script.push(LIST_CALL);
  const calls: [string, Record<string, unknown>][] = [];
  const judging: string[] = [];
  let page = "Home";
  let release!: () => void;
  let competing: Promise<unknown> | undefined;
  const node: NodeLink = {
    device: "Fixture Mac", kind, screen: false, status() {},
    tools: ["list_windows", "get_window_state", "run_steps"].map((name) => ({ name, description: name, input_schema: { type: "object" } })),
    async call(name, args) {
      calls.push([name, args]);
      if (name === "list_windows") return { ok: true, text: LIST };
      if (name === "scroll_page") {
        await new Promise<void>((resolve) => { release = resolve; });
        return { ok: true, text: "Scrolled down." };
      }
      if (name === "get_window_state") return { ok: true, text: page === "Home" ? HOME : fresh };
      assert.equal(name, "run_steps");
      assert.equal(page, "Home", "never repeat a dispatched click");
      if (consent) return { ok: false, consent: "Allow this press?" };
      page = "Issues";
      return { ok: true, text: batchText };
    },
  };
  let planning = 0;
  const client = keysClient({ KEYS_URL: "https://keys.invalid", KEYS_TOKEN: "fixture", KEYS: { async fetch(request: Request) {
    const body = await request.json();
    const judge = body.text?.format?.name === "remy_check";
    const i = judge ? judging.length : planning++;
    const step = !judge && script[i];
    if (overlap && step?.[0] === "run_steps") competing = turn.call("scroll_page", { direction: "down" }, "Scrolling Capy");
    let text = "Issues is open.";
    if (judge) {
      const input = body.input[0].content[0].text as string;
      judging.push(input);
      assert.match(body.instructions, /active content or selection must show that exact item/);
      assert.match(input, /Open the exact item .*Issues.*Window list for identifying the app:.*Capy/s);
      if (appBound) assert.match(input, /reported open app.*Capy/s);
      if (i === 0 && judgeError) {
        return Response.json({ error: { message: "Fixture judgment unavailable", code: judgeError === 402 ? "daily_limit" : "fixture_error" } }, { status: judgeError });
      }
      const achieved = input.includes('AXHeading "Issues"');
      text = JSON.stringify({ achieved, evidence: achieved ? "The active Issues heading is visible." : "No active Issues view." });
    }
    assert.ok(judge || i <= script.length, "don't start the planner again");
    return Response.json({
      id: `response_${i}`, object: "response", status: "completed",
      output: step ? [{ type: "function_call", id: `tool_${i}`, call_id: `call_${i}`, name: step[0], arguments: JSON.stringify(step[1]), status: "completed" }]
        : [{ type: "message", id: `message_${i}`, role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] }],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    });
  } } } as Parameters<typeof keysClient>[0]);
  const turn = new Turn(node, ASK);
  turn.openApps = ["Capy"];
  turn.opening = openRequest(ASK, turn.openApps);
  assert.deepEqual(turn.opening, { label: "Issues", launch: false, appFallback: "Issues" });
  turn.openItem = appBound ? { label: turn.opening.label, app: "Capy" } : { label: turn.opening.label, appFallback: turn.opening.appFallback };
  const agent = buildAgent(client, MODEL, turn, {}, "UTC", {} as never);
  const runner = new Runner({ tracingDisabled: true, callModelInputFilter: cacheable });
  const run = async () => {
    const input = [system(openItemNote(turn.openItem!))];
    if (!appBound) {
      await turn.call("list_windows", {}, "Looking for the requested item");
      input.push(system(untrusted(node.device, turn.openItem!.windows!)));
    }
    return checkedRun(turn, (input) => runner.run(agent, input, { signal: turn.abort.signal, maxTurns: 40 }),
      [...input, user(ASK)], windowCheck(client, MODEL, turn, ASK));
  };
  const reply = consent ? await assert.rejects(run) : await run();
  if (competing) {
    release();
    await competing;
  }
  return { reply, verified: turn.openItem.verified, consent: turn.consent, planning, judging, calls, dispatched: appBound ? script : [LIST_CALL, ...script] };
}

for (const appBound of [false, true]) test(`opening Issues reuses a fresh full observation from the same click and ends there, without another planning call (${appBound ? "named app" : "front window"})`, async () => {
  const { reply, verified, planning, judging, calls, dispatched } = await replay({ appBound });
  assert.equal(reply, "Opened Issues.");
  assert.equal(verified, true);
  assert.equal(planning, appBound ? 3 : 2);
  assert.equal(judging.length, 1);
  assert.deepEqual(calls, dispatched);
  assert.ok(judging[0].includes(OPEN));
  assert.doesNotMatch(judging[0], /steps ok|Performed AXPress/);
});

for (const [label, options] of [
  ["unsupported boolean observe", { observe: true }],
  ["a non-Mac node", { kind: "windows" }],
  ["default latest returns a diff", { observe: {}, batchText: HEADER
    + "\nobservation: changed since s00000001: 1 added, 0 changed, 1 removed (below)\n"
    + "window_id=77 pid=501 elements=1 snapshot_id=s00000002\n\nsince s00000001: 1 added, 0 changed, 1 removed. Use element_tokens s00000002:N for + and ~ rows and unchanged rows; - ids are from s00000001.\n"
    + '+ AXHeading "Issues"\n- AXHeading "Home"' }],
  ["reused snapshot", { batchText: HEADER + OBSERVED + state("Issues", "s00000001") }],
  ["wrong window", { batchText: HEADER + OBSERVED + state("Issues", "s00000002", 78) }],
  ["wrong requested observation scope", { observe: { since: null, pid: 501, window_id: 78 } }],
  ["no end observation", { batchText: HEADER }],
  ["missing snapshot ID", { batchText: HEADER + OBSERVED + OPEN.replace(/ snapshot_id=.*\nelement_token[^\n]*/, "") }],
  ["partial AX budget", { batchText: HEADER + OBSERVED + OPEN + "\n⚠️ PARTIAL TREE: the 1000 ms timeout_ms budget ran out after 4 node(s) (1 discovered but not visited). Every element listed is real; elements after the cut are missing. If the element you need is absent, retry with a larger timeout_ms (e.g. 5000) or narrow with query / max_depth." }],
  ["a truncated projection", { batchText: (HEADER + OBSERVED + OPEN).padEnd(20_000, " ") }],
  ["filtered tree", { observe: { since: null, query: "Issues" } }],
  ["depth-limited tree", { observe: { since: null, max_depth: 1 } }],
  ["a consequential result", { batchText: HEADER + OBSERVED + OPEN + '\n  - AXStaticText "Share"' }],
  ["a later tool call", { relist: true, judgeError: 500 }],
] as const) test(`opening Issues independently reads the original scoped window after ${label}`, async () => {
  const { reply, verified, planning, judging, calls, dispatched } = await replay(options);
  assert.equal(reply, "Opened Issues.");
  assert.equal(verified, true);
  assert.equal(planning, dispatched.length);
  assert.equal(judging.length, "judgeError" in options ? 2 : 1);
  assert.ok(judging.at(-1)!.includes(INDEPENDENT));
  assert.deepEqual(calls, [...dispatched, ["get_window_state", READ]]);
});

test("a click whose own observation proves the item open ends the run before any later step the planner had in mind", async () => {
  const { reply, verified, planning, judging, calls, dispatched } = await replay({ relist: true });
  assert.equal(reply, "Opened Issues.");
  assert.equal(verified, true);
  assert.equal(planning, 2);
  assert.equal(judging.length, 1);
  assert.ok(judging[0].includes(OPEN));
  assert.deepEqual(calls, dispatched.slice(0, -1));
});

test("an earlier outstanding scroll prevents batch reuse even if it started first", async () => {
  const { reply, verified, judging, calls } = await replay({ overlap: true, appBound: true });
  assert.equal(reply, "Opened Issues.");
  assert.equal(verified, true);
  assert.equal(judging.length, 1);
  assert.ok(judging[0].includes(INDEPENDENT));
  assert.deepEqual(calls.map(([tool]) => tool), ["list_windows", "get_window_state", "scroll_page", "run_steps", "get_window_state"]);
});

test("a valid batch read without the exact active item falls back but never repeats the click", async () => {
  const { reply, verified, planning, judging, calls, dispatched } = await replay({
    batchText: HEADER + OBSERVED + state("Home", "s00000002"),
    fresh: state("Home", "s00000003"),
  });
  assert.equal(reply, "I couldn't confirm that Issues opened.");
  assert.equal(verified, undefined);
  assert.equal(planning, 3);
  assert.equal(judging.length, 2);
  assert.deepEqual(calls, [...dispatched, ["get_window_state", READ]]);
});

test("a transient batch judge failure takes an independent read without repeating the click", async () => {
  const { reply, verified, planning, judging, calls, dispatched } = await replay({ judgeError: 500 });
  assert.equal(reply, "Opened Issues.");
  assert.equal(verified, true);
  assert.equal(planning, 3);
  assert.equal(judging.length, 2);
  assert.ok(judging[0].includes(OPEN));
  assert.ok(judging[1].includes(INDEPENDENT));
  assert.deepEqual(calls, [...dispatched, ["get_window_state", READ]]);
});

test("a budget refusal on the batch judge does not make another read or judgment", async () => {
  const { reply, verified, judging, calls, dispatched } = await replay({ judgeError: 402 });
  assert.equal(reply, "I couldn't confirm that Issues opened.");
  assert.equal(verified, undefined);
  assert.equal(judging.length, 1);
  assert.deepEqual(calls, dispatched);
});

test("open-item proof cannot bypass the node's consent request", async () => {
  const { consent, verified, calls, dispatched, judging } = await replay({ consent: true });
  assert.equal(consent, "Allow this press?");
  assert.equal(verified, undefined);
  assert.deepEqual(calls, dispatched);
  assert.equal(judging.length, 0);
});
