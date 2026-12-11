import type { ModelStats } from "./keys.ts";
import { isRequestId, type Step } from "./requests.ts";

/**
 * One request's timing, content-free: stage marks in ms after the brain received it, how many model calls of each kind
 * it made with each call's time and cached share, and each tool step's name, time and result. No words, names, apps,
 * homes or installs: only the request's random id. The Home's own logs never reach Workers Logs (console output from a
 * hibernatable WebSocket handler is dropped, cloudflare/workerd#2089), so the Directory logs this line for it.
 */
export interface BrainTiming {
  request: string;
  state: "done" | "confirm" | "error";
  failure?: string;
  stopped?: true;
  lane?: string;
  open_item?: { verified: boolean };
  ms: number;
  context_ms?: number;
  first_model_ms?: number;
  first_call_ms?: number;
  memory_ms: number;
  model_calls: number;
  model_ms: number;
  by_family: Record<string, number>;
  calls: { ms: number; input: number; cached: number; output: number }[];
  tool_calls: number;
  tool_ms: number;
  tools: { tool: string; ms: number; ok: boolean }[];
}

const MAX_CALLS = 24;
const MAX_TOOLS = 32;
const CODE = /^[a-z][a-z0-9_]{0,39}$/;
const TOOL = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const FAMILY = /^[a-z][a-z-]{0,23}$/;

const count = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;

/** Keeps only what BrainTiming allows, each value checked again; undefined when it isn't one. */
export function timingLine(value: unknown): BrainTiming | undefined {
  if (!value || typeof value !== "object") return undefined;
  const row = value as Record<string, unknown>;
  const state = row.state;
  const ms = count(row.ms);
  if (typeof row.request !== "string" || !isRequestId(row.request) || (state !== "done" && state !== "confirm" && state !== "error") || ms === undefined) return undefined;
  const marks: Record<string, number> = {};
  for (const key of ["context_ms", "first_model_ms", "first_call_ms"] as const) {
    const mark = count(row[key]);
    if (mark !== undefined) marks[key] = mark;
  }
  const byFamily: Record<string, number> = {};
  if (row.by_family && typeof row.by_family === "object") {
    for (const [family, calls] of Object.entries(row.by_family)) {
      const n = count(calls);
      if (FAMILY.test(family) && n !== undefined && Object.keys(byFamily).length < 8) byFamily[family] = n;
    }
  }
  const calls = (Array.isArray(row.calls) ? row.calls : []).slice(0, MAX_CALLS).map((call: any) => ({
    ms: count(call?.ms) ?? 0, input: count(call?.input) ?? 0, cached: count(call?.cached) ?? 0, output: count(call?.output) ?? 0,
  }));
  const tools = (Array.isArray(row.tools) ? row.tools : []).slice(0, MAX_TOOLS).map((step: any) => ({
    tool: typeof step?.tool === "string" && TOOL.test(step.tool) ? step.tool : "other", ms: count(step?.ms) ?? 0, ok: step?.ok === true,
  }));
  const openItem = row.open_item && typeof row.open_item === "object" ? { verified: (row.open_item as { verified?: unknown }).verified === true } : undefined;
  return {
    request: row.request, state,
    ...(typeof row.failure === "string" && CODE.test(row.failure) ? { failure: row.failure } : {}),
    ...(row.stopped === true ? { stopped: true as const } : {}),
    ...(typeof row.lane === "string" && CODE.test(row.lane) ? { lane: row.lane } : {}),
    ...(openItem ? { open_item: openItem } : {}),
    ms, ...marks, memory_ms: count(row.memory_ms) ?? 0,
    model_calls: count(row.model_calls) ?? 0, model_ms: count(row.model_ms) ?? 0, by_family: byFamily, calls,
    tool_calls: count(row.tool_calls) ?? 0, tool_ms: count(row.tool_ms) ?? 0, tools,
  };
}

/** A finished request's timing from what the Home measured. */
export function brainTiming(request: string, outcome: { state: "done" | "confirm" | "error"; failure?: string; stopped?: boolean; lane?: string; openItem?: { verified?: boolean } },
  marks: Record<string, number>, ms: number, memoryMs: number, model: ModelStats, steps: Step[], toolMs: number): BrainTiming | undefined {
  return timingLine({
    request, state: outcome.state, failure: outcome.failure, stopped: outcome.stopped || undefined, lane: outcome.lane,
    open_item: outcome.openItem ? { verified: outcome.openItem.verified === true } : undefined,
    ms, ...marks, memory_ms: memoryMs, model_calls: model.calls, model_ms: model.ms, by_family: model.families ?? {},
    calls: model.usage, tool_calls: steps.length, tool_ms: toolMs, tools: steps,
  });
}
