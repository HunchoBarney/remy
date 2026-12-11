import assert from "node:assert/strict";
import { test } from "node:test";
import { brainTiming, timingLine } from "../src/turn-timing.ts";

test("KAR-523: the timing line keeps stage times and counts, and only strings from the brain's own vocabulary", () => {
  const line = timingLine({
    request: "maya_chen_2026", state: "done", failure: "maya_chen", lane: "maya", ms: 812.4, context_ms: 40, first_model_ms: -3, first_call_ms: "9",
    memory_ms: 30, model_calls: 2, model_ms: 700, by_family: { agent: 2, karan_kang: 1, judge: "x" }, text: "text Maya about dinner", home: "acct_1", app: "Messages",
    calls: [{ ms: 400, input: 900, cached: 800, output: 20, tier: "ultrafast", text: "secret" }],
    tool_calls: 4, tool_ms: 50, tools: [
      { tool: "list_windows", app: "Messages", ms: 20, ok: true }, { tool: "maya_chen_pc", ms: 30, ok: false, error: "x" },
      { tool: "GMAIL_FETCH_EMAILS", ms: 5, ok: true }, { tool: "Send to Maya", ms: 1, ok: true },
    ],
  });
  assert.deepEqual(line, {
    state: "done", failure: "other", ms: 812, context_ms: 40, memory_ms: 30, model_calls: 2, model_ms: 700, by_family: { agent: 2 },
    calls: [{ ms: 400, input: 900, cached: 800, output: 20 }], tool_calls: 4, tool_ms: 50,
    tools: [{ tool: "list_windows", ms: 20, ok: true }, { tool: "other", ms: 30, ok: false }, { tool: "cloud_app", ms: 5, ok: true }, { tool: "other", ms: 1, ok: true }],
  });
  assert.doesNotMatch(JSON.stringify(line), /maya|karan|acct|Messages|GMAIL/i);
  assert.equal(timingLine({ state: "sent", ms: 1 }), undefined);
  assert.equal(timingLine("done"), undefined);
});

test("KAR-523: a request's timing counts its model calls by kind and keeps no app a step named", () => {
  const timing = brainTiming({ state: "error", failure: "open_item_unconfirmed", stopped: false, lane: "weather", openItem: { verified: false } }, { context_ms: 5, first_model_ms: 9 }, 30, 4,
    { calls: 2, ms: 20, tiered: 0, usage: [{ input: 10, cached: 0, cache_write: 0, output: 1, ms: 9 }, { input: 10, cached: 8, cache_write: 0, output: 1, ms: 6 }], families: { agent: 1, judge: 1 } },
    [{ tool: "run_steps", app: "Capy", ms: 7, ok: true }], 7);
  assert.deepEqual(timing, {
    state: "error", failure: "open_item_unconfirmed", lane: "weather", open_item: { verified: false }, ms: 30, context_ms: 5, first_model_ms: 9, memory_ms: 4,
    model_calls: 2, model_ms: 20, by_family: { agent: 1, judge: 1 },
    calls: [{ ms: 9, input: 10, cached: 0, output: 1 }, { ms: 6, input: 10, cached: 8, output: 1 }],
    tool_calls: 1, tool_ms: 7, tools: [{ tool: "run_steps", ms: 7, ok: true }],
  });
});
