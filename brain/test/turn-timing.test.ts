import assert from "node:assert/strict";
import { test } from "node:test";
import { brainTiming, timingLine } from "../src/turn-timing.ts";

test("KAR-523: the timing line keeps only stage times, counts and code identifiers", () => {
  const line = timingLine({
    request: "r-1", state: "done", failure: "Maya's failure", lane: "weather", ms: 812.4, context_ms: 40, first_model_ms: -3, first_call_ms: "9",
    memory_ms: 30, model_calls: 2, model_ms: 700, by_family: { agent: 2, "Karan Kang": 1 }, text: "text Maya about dinner", home: "acct_1", app: "Messages",
    calls: [{ ms: 400, input: 900, cached: 800, output: 20, tier: "ultrafast", text: "secret" }],
    tool_calls: 2, tool_ms: 50, tools: [{ tool: "list_windows", app: "Messages", ms: 20, ok: true }, { tool: "Send to Maya", ms: 30, ok: false, error: "x" }],
  });
  assert.deepEqual(line, {
    request: "r-1", state: "done", lane: "weather", ms: 812, context_ms: 40, memory_ms: 30, model_calls: 2, model_ms: 700, by_family: { agent: 2 },
    calls: [{ ms: 400, input: 900, cached: 800, output: 20 }], tool_calls: 2, tool_ms: 50,
    tools: [{ tool: "list_windows", ms: 20, ok: true }, { tool: "other", ms: 30, ok: false }],
  });
  assert.equal(timingLine({ request: "not a request id!", state: "done", ms: 1 }), undefined);
  assert.equal(timingLine({ request: "r-1", state: "sent", ms: 1 }), undefined);
  assert.equal(timingLine("r-1"), undefined);
});

test("KAR-523: a request's timing counts its model calls by kind and keeps no app a step named", () => {
  const timing = brainTiming("r-2", { state: "error", failure: "open_item_unconfirmed", stopped: false, openItem: { verified: false } }, { context_ms: 5, first_model_ms: 9 }, 30, 4,
    { calls: 2, ms: 20, tiered: 0, usage: [{ input: 10, cached: 0, cache_write: 0, output: 1, ms: 9 }, { input: 10, cached: 8, cache_write: 0, output: 1, ms: 6 }], families: { agent: 1, judge: 1 } },
    [{ tool: "run_steps", app: "Capy", ms: 7, ok: true }], 7);
  assert.deepEqual(timing, {
    request: "r-2", state: "error", failure: "open_item_unconfirmed", open_item: { verified: false }, ms: 30, context_ms: 5, first_model_ms: 9, memory_ms: 4,
    model_calls: 2, model_ms: 20, by_family: { agent: 1, judge: 1 },
    calls: [{ ms: 9, input: 10, cached: 0, output: 1 }, { ms: 6, input: 10, cached: 8, output: 1 }],
    tool_calls: 1, tool_ms: 7, tools: [{ tool: "run_steps", ms: 7, ok: true }],
  });
});
