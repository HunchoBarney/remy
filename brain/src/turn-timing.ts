import type { ModelStats } from "./keys.ts";
import { fields } from "./json-fields.ts";
import type { Step } from "./requests.ts";

/**
 * One request's timing, content-free: stage marks in ms after the brain received it, how many model calls of each kind
 * it made with each call's time and cached share, and each tool step's kind, time and result. Every string is from a
 * fixed vocabulary the brain owns: no request id, words, names, apps, devices, homes or installs. The Home's own logs
 * never reach Workers Logs (console output from a hibernatable WebSocket handler is dropped, cloudflare/workerd#2089),
 * so the Directory logs this line for it.
 */
export interface BrainTiming {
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
/** The Mac's cua-driver tools and the brain's own direct tools, by the names the brain calls them. */
const TOOLS = new Set([
  "list_windows", "get_window_state", "click", "type_focused", "type_text", "set_value", "press_key", "hotkey", "invoke_menu", "run_steps", "computer",
  "add_reminder", "calendar_events", "cancel_timer", "clipboard_read", "clipboard_write", "complete_reminder", "dark_mode", "delete_event",
  "list_shortcuts", "mail_draft", "mail_inbox", "mail_read", "mail_reply", "mail_search", "mail_send", "media", "messages_send", "mission_control",
  "move_event", "new_event", "new_note", "now_playing", "open_app", "open_url", "reminders", "run_shortcut", "scroll_page", "scroll_until",
  "set_bluetooth", "set_focus", "set_night_shift", "set_timer", "spotify_play", "switch_desktop", "system", "timers", "tv_screen", "window", "remy_show_view",
]);
/** A cloud app's action slug (GMAIL_FETCH_EMAILS): logged as its kind, not its name. */
const CLOUD_ACTION = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;
const FAILURES = new Set([
  "not_found", "element_not_found", "timeout", "page_timeout", "denied", "permission_denied", "not_allowed", "app_busy", "app_failed", "app_error",
  "app_not_running", "no_window", "cancelled", "invalid_arguments", "unknown_tool", "rate_limited", "tool_failed", "run_failed",
  "open_item_unconfirmed", "outlook_source_unavailable", "remy_views_unavailable", "unconfirmed", "user_stopped",
  "daily_limit", "monthly_limit", "owner_monthly_limit", "service_daily_limit", "revoked", "beta_daily_limit", "beta_service_limit", "plan_monthly_limit", "plan_big_job",
  "trial_ended", "billing_plan_required", "billing_plan_ended", "billing_status_unavailable",
]);
const FAMILIES = new Set(["agent", "judge", "simple", "mail", "mail-research"]);
const LANES = new Set(["weather"]);

const toolKind = (tool: unknown) => typeof tool !== "string" ? "other" : TOOLS.has(tool) ? tool : CLOUD_ACTION.test(tool) ? "cloud_app" : "other";
const count = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;

/** Keeps only what BrainTiming allows, each value checked again; undefined when it isn't one. */
export function timingLine(value: unknown): BrainTiming | undefined {
  if (!value || typeof value !== "object") return undefined;
  const row = value as Record<string, unknown>;
  const state = row.state;
  const ms = count(row.ms);
  if ((state !== "done" && state !== "confirm" && state !== "error") || ms === undefined) return undefined;
  const marks: Record<string, number> = {};
  for (const key of ["context_ms", "first_model_ms", "first_call_ms"] as const) {
    const mark = count(row[key]);
    if (mark !== undefined) marks[key] = mark;
  }
  const byFamily: Record<string, number> = {};
  if (row.by_family && typeof row.by_family === "object") {
    for (const [family, calls] of Object.entries(row.by_family)) {
      const n = count(calls);
      if (FAMILIES.has(family) && n !== undefined) byFamily[family] = n;
    }
  }
  const calls = (Array.isArray(row.calls) ? row.calls : []).slice(0, MAX_CALLS).map((value: unknown) => {
    const call = fields(value);
    return { ms: count(call.ms) ?? 0, input: count(call.input) ?? 0, cached: count(call.cached) ?? 0, output: count(call.output) ?? 0 };
  });
  const tools = (Array.isArray(row.tools) ? row.tools : []).slice(0, MAX_TOOLS).map((value: unknown) => {
    const step = fields(value);
    return { tool: toolKind(step.tool), ms: count(step.ms) ?? 0, ok: step.ok === true };
  });
  const openItem = row.open_item && typeof row.open_item === "object" ? { verified: (row.open_item as { verified?: unknown }).verified === true } : undefined;
  return {
    state,
    ...(row.failure !== undefined ? { failure: typeof row.failure === "string" && FAILURES.has(row.failure) ? row.failure : "other" } : {}),
    ...(row.stopped === true ? { stopped: true as const } : {}),
    ...(typeof row.lane === "string" && LANES.has(row.lane) ? { lane: row.lane } : {}),
    ...(openItem ? { open_item: openItem } : {}),
    ms, ...marks, memory_ms: count(row.memory_ms) ?? 0,
    model_calls: count(row.model_calls) ?? 0, model_ms: count(row.model_ms) ?? 0, by_family: byFamily, calls,
    tool_calls: count(row.tool_calls) ?? 0, tool_ms: count(row.tool_ms) ?? 0, tools,
  };
}

/** A finished request's timing from what the Home measured. */
export function brainTiming(outcome: { state: "done" | "confirm" | "error"; failure?: string; stopped?: boolean; lane?: string; openItem?: { verified?: boolean } },
  marks: Record<string, number>, ms: number, memoryMs: number, model: ModelStats, steps: Step[], toolMs: number): BrainTiming | undefined {
  return timingLine({
    state: outcome.state, failure: outcome.failure, stopped: outcome.stopped || undefined, lane: outcome.lane,
    open_item: outcome.openItem ? { verified: outcome.openItem.verified === true } : undefined,
    ms, ...marks, memory_ms: memoryMs, model_calls: model.calls, model_ms: model.ms, by_family: model.families ?? {},
    calls: model.usage, tool_calls: steps.length, tool_ms: toolMs, tools: steps,
  });
}
