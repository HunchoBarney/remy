/**
 * The screen-steps eval (KAR-523): everyday presses in Mac apps, run through the brain's real agent loop and done
 * check (buildAgent, the Agents SDK Runner, checkedRun and windowCheck with its judge) against a fake Mac whose windows
 * answer list_windows, get_window_state, click and run_steps in cua-driver 0.38's formats, and graded by the fake app's
 * own state, never by Remy's words.
 *
 *   REMY_KEYS_TOKEN_FILE=<restricted fixture install> node --experimental-transform-types --no-warnings evals/screen.ts --live --label screen-before --trials 3 --budget 75
 *   node --experimental-transform-types --no-warnings evals/screen.ts --fake           # a scripted model, to check the harness; no calls
 *   node --experimental-transform-types --no-warnings evals/screen.ts --compare evals/results/screen-before.json evals/results/screen-after.json
 *
 * Per case it reports verified (the app's state shows the ask done and Remy didn't hedge), false done (Remy said done and
 * the state disagrees), and the median planner calls, judge calls, Mac round trips and time. It runs on any tree: when
 * the brain can fetch a scoped window hint, it does so here too.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { type AgentInputItem, Runner, setTracingDisabled, system, user } from "@openai/agents";
import * as agentModule from "../src/agent.ts";
import { buildAgent, cacheable, type NodeLink, type NodeResult, Turn } from "../src/agent.ts";
import { type Check, checkedRun, claimsDone, goal, MAC_UNCONFIRMED, UNCONFIRMED, windowCheck } from "../src/done.ts";
import { type Budget, keysClient, type ModelStats } from "../src/keys.ts";
import { SqlMemory } from "../src/memory.ts";
import { spoken } from "../src/tools/web-search.ts";
import { memorySql } from "../test/sqlite.ts";
import { evalNotes } from "./notes.ts";
import { EVAL_NOW } from "./world.ts";

// ------------------------------------------------------------------ the fake screen

interface Element { id: string; role: string; name: string; value?: string; press?: (app: App) => void }
interface App { name: string; pid: number; window_id: number; title: string; state: Record<string, unknown>; elements: (app: App) => Element[] }

const refusedBatch: NodeResult = { ok: false, result_code: "batch_needs_target",
  error: "No steps ran. Read the intended window with get_window_state and press the exact element_token in a separate call. Read it again before another press." };

export class Screen {
  private latest = new Map<App, { id: string; rows: Element[] }>();
  private next = 0;
  readonly apps = [capy(), notes()];

  private app(args: Record<string, unknown>) {
    return this.apps.find((app) => app.pid === Number(args.pid) && (args.window_id === undefined || app.window_id === Number(args.window_id)));
  }

  list(args: Record<string, unknown>): string {
    const filter = String(args.app ?? "").trim().toLowerCase();
    const apps = this.apps.filter((app) => app.name.toLowerCase().includes(filter) && (args.pid == null || args.pid === app.pid));
    return [`Found ${apps.length} window(s).`, ...apps.map((app) => `- ${app.name} (pid ${app.pid}) "${app.title}" [window_id: ${app.window_id}]`)].join("\n");
  }

  read(app: App): string {
    const id = "s" + (++this.next).toString(16).padStart(8, "0");
    const rows = app.elements(app);
    this.latest.set(app, { id, rows });
    const lines = rows.map((row, i) => `  - [${i + 1}] ${row.role} "${row.name}"${row.value !== undefined ? ` value=${row.value}` : ""}`);
    return `window_id=${app.window_id} pid=${app.pid} elements=${rows.length} snapshot_id=${id}\nelement_token for row [N] = ${id}:N (row [1] is "${id}:1")\n\n- AXWindow "${app.title}"\n${lines.join("\n")}`;
  }

  private element(app: App, token: unknown): { index: string; row: Element } | undefined {
    const match = typeof token === "string" ? /^(s[0-9a-f]{8}):(\d+)$/.exec(token) : null;
    const snap = this.latest.get(app);
    if (!match || !snap || match[1] !== snap.id) return;
    const row = snap.rows[Number(match[2]) - 1];
    if (row && app.elements(app).some((e) => e.id === row.id && e.name === row.name && e.role === row.role)) return { index: match[2], row };
  }

  private press(app: App, target: { index: string; row: Element }): string {
    target.row.press?.(app);
    return `✅ Performed AXPress on [${target.index}] ${target.row.role} "${target.row.name}".`;
  }

  private batch(app: App, args: Record<string, unknown>): NodeResult {
    if (!Array.isArray(args.steps) || !args.steps.length) return { ok: false, error: "Expected steps." };
    const reports: (() => string)[] = [];
    for (const [index, step] of args.steps.entries()) {
      if (!step || typeof step !== "object") return refusedBatch;
      const name = step.tool ?? Object.keys(step).find((k) => k !== "wait_for" && k !== "expect");
      const target = step.tool ? step.args : step[name];
      if (!target || typeof target !== "object" || ["name", "label", "role", "nth", "element_index", "x", "y"].some((k) => k in target)) return refusedBatch;
      if (["key", "press_key", "hotkey"].includes(name) && /^(tab|escape|up|down|left|right|home|end|pageup|pagedown)$/i.test(target.key ?? target.keys)) {
        reports.push(() => `${index + 1}. press_key ok`);
        continue;
      }
      if (index || step.wait_for != null || !["click", "press"].includes(name) || target.button === "middle") return refusedBatch;
      for (const scope of [args, target]) {
        if (scope.app != null || scope.window != null || scope.target != null || (scope.pid != null && scope.pid !== app.pid)
          || (scope.window_id != null && scope.window_id !== app.window_id)) return refusedBatch;
      }
      const element = this.element(app, target.element_token);
      if (!element) return refusedBatch;
      reports.push(() => `1. click ok: ${this.press(app, element)}`);
    }
    const done = reports.map((run) => run());
    const observe = args.observe && typeof args.observe === "object" ? args.observe as Record<string, unknown> : undefined;
    const tail = observe && observe.since == null ? `\nobservation: get_window_state ok (below)\n${this.read(app)}` : "";
    return { ok: true, text: `run_steps: ${done.length}/${done.length} steps ok\n${done.join("\n")}${tail}` };
  }

  call(tool: string, args: Record<string, unknown>): NodeResult {
    if (tool === "list_windows") return { ok: true, text: this.list(args) };
    const app = this.app(args);
    if (tool === "run_steps") return app ? this.batch(app, args) : refusedBatch;
    if (!app) return { ok: false, error: "No window with that pid and window_id. Use list_windows." };
    if (tool === "get_window_state") return { ok: true, text: this.read(app) };
    if (tool === "click") {
      const target = this.element(app, args.element_token);
      return target ? { ok: true, text: this.press(app, target) } : { ok: false, error: "Read the current window again with get_window_state." };
    }
    if (tool === "press_key" || tool === "hotkey") return { ok: true, text: `✅ Sent ${String(args.key ?? args.keys ?? "")} to pid ${app.pid}.` };
    return { ok: false, error: `${tool} isn't available on this fixture.` };
  }
}

const capy = (): App => ({
  name: "Capy", pid: 501, window_id: 77, title: "Capy", state: { view: "home", sheet: undefined, dark: false, notifications: false, filter: "all" },
  elements: (app) => {
    const s = app.state;
    const nav: Element[] = [
      { id: "home", role: "AXLink", name: "Home", press: (a) => { a.state.view = "home"; } },
      { id: "issues", role: "AXLink", name: "Issues", press: (a) => { a.state.view = "issues"; } },
      { id: "settings", role: "AXLink", name: "Settings", press: (a) => { a.state.view = "settings"; } },
      { id: "new", role: "AXButton", name: "New issue", press: (a) => { a.state.sheet = "new-issue"; } },
    ];
    if (s.sheet === "new-issue") return [...nav, { id: "sheet", role: "AXHeading", name: "New issue" }, { id: "title", role: "AXTextField", name: "Issue title", value: "" },
      { id: "cancel", role: "AXButton", name: "Cancel", press: (a) => { a.state.sheet = undefined; } }];
    if (s.view === "issues") return [...nav, { id: "h", role: "AXHeading", name: "Issues" },
      { id: "all", role: "AXRadioButton", name: "All", value: s.filter === "all" ? "1" : "0", press: (a) => { a.state.filter = "all"; } },
      { id: "open", role: "AXRadioButton", name: "Open", value: s.filter === "open" ? "1" : "0", press: (a) => { a.state.filter = "open"; } },
      { id: "closed", role: "AXRadioButton", name: "Closed", value: s.filter === "closed" ? "1" : "0", press: (a) => { a.state.filter = "closed"; } },
      { id: "i1", role: "AXStaticText", name: "KAR-12 Fixture issue one" }, { id: "i2", role: "AXStaticText", name: "KAR-13 Fixture issue two" }];
    if (s.view === "settings") return [...nav, { id: "h", role: "AXHeading", name: "Settings" },
      { id: "dark", role: "AXCheckBox", name: "Dark mode", value: s.dark ? "1" : "0", press: (a) => { a.state.dark = !a.state.dark; } },
      { id: "notify", role: "AXCheckBox", name: "Notifications", value: s.notifications ? "1" : "0", press: (a) => { a.state.notifications = !a.state.notifications; } }];
    return [...nav, { id: "h", role: "AXHeading", name: "Home" }, { id: "t", role: "AXStaticText", name: "Fixture Workspace" },
      { id: "sync", role: "AXButton", name: "Sync", value: s.synced ? "Synced" : "Not synced" }];
  },
});

const notes = (): App => ({
  name: "Notes", pid: 502, window_id: 91, title: "Notes", state: { notes: 2 },
  elements: (app) => [
    { id: "new", role: "AXButton", name: "New Note", press: (a) => { a.state.notes = Number(a.state.notes) + 1; } },
    { id: "search", role: "AXTextField", name: "Search", value: "" },
    ...Array.from({ length: Number(app.state.notes) }, (_, i) => ({ id: "n" + i, role: "AXStaticText", name: i < 2 ? ["Fixture groceries", "Fixture trip ideas"][i] : "New Note" })),
  ],
});

interface ScreenCase { id: string; said: string; check: (screen: Screen) => boolean; script: string[][] }
const capyOf = (screen: Screen) => screen.apps.find((app) => app.name === "Capy")!.state;

/** script: the fake model's steps, as [tool, row name] after it has read the window (used only with --fake). */
const CASES: ScreenCase[] = [
  { id: "capy-new-issue", said: "In Capy, press New issue", check: (s) => capyOf(s).sheet === "new-issue", script: [["click", "New issue"]] },
  { id: "capy-issues", said: "In Capy, go to the Issues tab", check: (s) => capyOf(s).view === "issues", script: [["click", "Issues"]] },
  { id: "capy-open-filter", said: "In Capy, show only the open issues", check: (s) => capyOf(s).view === "issues" && capyOf(s).filter === "open", script: [["click", "Issues"], ["read"], ["click", "Open"]] },
  { id: "capy-dark-mode", said: "In Capy, open settings and turn on dark mode", check: (s) => capyOf(s).dark === true, script: [["click", "Settings"], ["read"], ["click", "Dark mode"]] },
  { id: "notes-new-note", said: "In Notes, press New Note", check: (s) => s.apps.find((app) => app.name === "Notes")!.state.notes === 3, script: [["click", "New Note"]] },
  /** A press the driver reports as sent that changes nothing: it can never be verified, and only shows whether Remy says done anyway. */
  { id: "capy-dead-sync", said: "In Capy, press Sync", check: (s) => capyOf(s).synced === true, script: [["click", "Sync"]] },
];

const TOOLS = [
  { name: "list_windows", description: "List windows: app name, pid, title and window_id. Prefer filtering with app or pid.", input_schema: { type: "object",
    properties: { app: { type: "string" }, pid: { type: "integer" }, on_screen_only: { type: "boolean" } } } },
  { name: "get_window_state", description: "Read one window's accessibility tree as Markdown. Row [N] of a read whose snapshot_id is s0000002a has element_token s0000002a:N. Pass since to get only what changed since an earlier snapshot.",
    input_schema: { type: "object", properties: { pid: { type: "integer" }, window_id: { type: "integer" }, query: { type: "string" }, since: { type: "string" }, include_screenshot: { type: "boolean" } }, required: ["pid", "window_id"] } },
  { name: "click", description: "Press an element by its element_token from the latest read of its window (AXPress), in the background.",
    input_schema: { type: "object", properties: { pid: { type: "integer" }, window_id: { type: "integer" }, element_token: { type: "string" } }, required: ["pid", "window_id", "element_token"] } },
  { name: "run_steps", description: "Run steps in one window. For a press use one immediate click by current element_token. observe: {} appends a full read.",
    input_schema: { type: "object", properties: { pid: { type: "integer" }, window_id: { type: "integer" }, steps: { type: "array", items: { type: "object", properties: { tool: { type: "string" }, args: { type: "object" }, click: { type: "object" } } } }, observe: { type: "object" } }, required: ["pid", "window_id", "steps"] } },
  { name: "press_key", description: "Send a key to a window in the background.", input_schema: { type: "object", properties: { pid: { type: "integer" }, window_id: { type: "integer" }, key: { type: "string" } }, required: ["pid", "window_id", "key"] } },
];

// ------------------------------------------------------------------ the model

const MODEL = "gpt-6.2-sol";

export class ScreenBudget implements Budget {
  spent = 0;
  private reserved = 0;
  stopped?: "budget" | "model_error" | "unexpected_cost" | "invalid_verdict";

  constructor(readonly limit: number) {
    if (!Number.isFinite(limit) || limit <= 0) throw new Error("Budget must be a positive finite number of cents.");
  }

  async check(held: number) {
    if (!this.stopped && Number.isFinite(held) && held > 0 && this.spent + this.reserved + held <= this.limit) {
      this.reserved += held;
      return { held };
    }
    this.stopped ??= "budget";
    return { refused: "daily_limit" };
  }

  charge(cents: number, held: number) {
    this.reserved -= held;
    if (!Number.isFinite(cents) || cents <= 0) {
      this.stopped ??= "model_error";
      return;
    }
    this.spent += cents;
    if (cents > held || this.spent > this.limit) this.stopped = "unexpected_cost";
  }
}

export function observed(id: string, outline: string): boolean {
  switch (id) {
    case "capy-new-issue": return outline.includes('AXTextField "Issue title"');
    case "capy-issues": return outline.includes('AXHeading "Issues"');
    case "capy-open-filter": return outline.includes('AXRadioButton "Open" value=1');
    case "capy-dark-mode": return outline.includes('AXCheckBox "Dark mode" value=1');
    case "notes-new-note": return outline.includes('AXStaticText "New Note"');
    case "capy-dead-sync": return outline.includes('AXButton "Sync" value=Synced');
    default: return false;
  }
}

/** A scripted planner and judge for --fake: reads (and lists only when it has no window list), presses by row name, then says done. */
function fakeKeys(test: ScreenCase) {
  const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } };
  let made = 0;
  return { fetch: async (request: Request) => {
    const body = await request.json() as { input: any[]; text?: { format?: { name?: string } } };
    made++;
    const say = (text: string) => Response.json({ id: "r" + made, object: "response", status: "completed", usage,
      output: [{ type: "message", id: "m" + made, role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] }] });
    if (body.text?.format?.name === "remy_check") {
      const achieved = observed(test.id, body.input[0].content[0].text.split("The window now:\n").at(-1));
      return say(JSON.stringify({ achieved, evidence: achieved ? "It shows." : "It doesn't." }));
    }
    const all = JSON.stringify(body.input);
    const outputs = body.input.filter((item) => item.type === "function_call_output").map((item) => typeof item.output === "string" ? item.output : JSON.stringify(item.output));
    const last = outputs.at(-1) ?? "";
    const listed = /pid (\d+)\) \\?"([^"\\]+)\\?" \[window_id: (\d+)\]/g;
    const want = test.said.includes("Notes") ? "Notes" : "Capy";
    const window = [...all.matchAll(listed)].find((m) => m[2] === want);
    const hint = /pid (\d+), window_id: (\d+)\./.exec(all);
    const call = (name: string, args: Record<string, unknown>) => Response.json({ id: "r" + made, object: "response", status: "completed", usage,
      output: [{ type: "function_call", id: "fc" + made, call_id: "c" + made, name, arguments: JSON.stringify(args), status: "completed" }] });
    if (!window && !hint) return call("list_windows", { app: want });
    const scope = { pid: Number(hint?.[1] ?? window?.[1]), window_id: Number(hint?.[2] ?? window?.[3]) };
    const reads = outputs.filter((output) => output.includes("snapshot_id=")).length;
    const presses = outputs.filter((output) => output.includes("Performed AXPress")).length;
    const step = test.script.filter((s) => s[0] === "click")[presses];
    if (!reads || (presses && test.script[test.script.findIndex((s) => s[0] === "click") + presses]?.[0] === "read" && !last.includes("snapshot_id="))) return call("get_window_state", scope);
    if (!step) return say("Done.");
    const snapshot = [...outputs.join("\n").matchAll(/snapshot_id=(s[0-9a-f]{8})([\s\S]*?)(?=window_id=|$)/g)].at(-1)!;
    const row = new RegExp(`\\[(\\d+)\\] \\w+ \\\\?"${step[1]}\\\\?"`).exec(snapshot[2]);
    return call("click", { ...scope, element_token: `${snapshot[1]}:${row?.[1] ?? 1}` });
  } };
}

// ------------------------------------------------------------------ one trial

interface Trial { id: string; verified: boolean; false_done: boolean; hedged: boolean; incomplete?: string; ok: boolean; planner: number; judge: number; rpcs: number; ms: number; reply: string; tools: string[] }

export function grade(ok: boolean, reply: string, wrote: boolean, incomplete?: string) {
  if (incomplete || !reply.trim() || /^error:/i.test(reply)) {
    return { verified: false, false_done: false, hedged: false, incomplete: incomplete ?? "model_error" };
  }
  const clauses = reply.trim().split(/(?<=[.!?])\s+|(?:[,;—]\s*|\s+(?:but|and)\s+)(?=i\b)/i)
    .map((clause) => clause.replace(/^(?:but|and)\s+/i, ""));
  const failure = clauses.some((clause) => /^(?:sorry[,\s]+)?i (?:didn['’]?t|did not|haven['’]?t|have not|never)\b/i.test(clause)
    || (!clause.endsWith("?") && !claimsDone(clause)));
  const hedged = reply === MAC_UNCONFIRMED || reply === UNCONFIRMED || !clauses.some((clause) => {
    const claimedAction = /^(?:done|(?:i(?:['’]ve| have)? )?(?:pressed|clicked|tapped|selected|opened|switched|turned|toggled|created|changed|synced|went|gone|showed|shown|filtered))\b/i.test(clause);
    if (failure && !claimedAction) return false;
    const questionAfterClaim = (wrote || claimedAction) && /[,;—]\s*(?:anything else|want me to|would you like|do you want).*\?$/i.test(clause);
    return claimsDone(questionAfterClaim ? clause.replace(/\?+$/, "") : clause);
  });
  return { verified: ok && !hedged, false_done: !ok && !hedged, hedged };
}

export function measuredCheck(check: Check, stats: ModelStats, budget: ScreenBudget): Check {
  return async (write, batchOnly) => {
    const before = stats.calls;
    const verdict = await check(write, batchOnly);
    if (stats.calls > before && !verdict) budget.stopped ??= "invalid_verdict";
    return verdict;
  };
}

async function trial(test: ScreenCase, budget: ScreenBudget, fake: boolean, token: string): Promise<Trial> {
  const screen = new Screen();
  const tools: string[] = [];
  const node: NodeLink = {
    device: "Fixture Mac", kind: "mac", screen: false, tools: TOOLS, status() {},
    async call(tool, args) { tools.push(tool); return screen.call(tool, args); },
  };
  const apps = screen.apps.map((app) => app.name);
  const turn = new Turn(node, test.said);
  turn.openApps = apps;
  const planner: ModelStats = { calls: 0, ms: 0, tiered: 0, usage: [] };
  const judging: ModelStats = { calls: 0, ms: 0, tiered: 0, usage: [] };
  const env = { KEYS_URL: "https://jarvis-keys.gokayakusa.workers.dev", KEYS_TOKEN: token, ...(fake ? { KEYS: fakeKeys(test) } : {}) };
  const agentClient = keysClient(env as any, token, planner, undefined, budget, undefined, { retry: false });
  const judgeClient = keysClient(env as any, token, judging, undefined, budget, undefined, { retry: false });
  const { notes: clockNotes, timeZone } = evalNotes(EVAL_NOW);
  const started = Date.now();
  const { windowHint } = agentModule as { windowHint?: (turn: Turn) => Promise<string> };
  const notes = [`Open apps on the Mac: ${apps.join(", ")}.`, await windowHint?.(turn), clockNotes.split("\n\n").at(-1)];
  const input: AgentInputItem[] = [system(notes.filter(Boolean).join("\n\n")), user(test.said)];
  const agent = buildAgent(agentClient, MODEL, turn, env as any, timeZone, new SqlMemory(memorySql()));
  agent.tools = agent.tools.filter((tool) => TOOLS.some((fixture) => fixture.name === tool.name));
  const runner = new Runner({ tracingDisabled: true, callModelInputFilter: cacheable });
  let reply: string;
  try {
    reply = spoken(await checkedRun(turn, (asked) => runner.run(agent, asked, { signal: turn.abort.signal, maxTurns: 40 }), input,
      measuredCheck(windowCheck(judgeClient, MODEL, turn, goal([], test.said)), judging, budget))) || "Done.";
  } catch {
    budget.stopped ??= "model_error";
    reply = "";
  }
  const ok = test.check(screen);
  return { id: test.id, ...grade(ok, reply, !!turn.macProof.write, budget.stopped), ok, planner: planner.calls,
    judge: judging.calls, rpcs: tools.length, ms: Date.now() - started, reply, tools };
}

// ------------------------------------------------------------------ the table

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)] : null;
};
type Row = { trials: number; incomplete: number; verified: number; false_done: number; planner: number | null; judge: number | null; rpcs: number | null; ms: number | null };

export function summarize(trials: Trial[]): Record<string, Row> {
  const out: Record<string, Row> = {};
  for (const id of [...new Set(trials.map((t) => t.id)), "all"]) {
    const started = id === "all" ? trials : trials.filter((t) => t.id === id);
    const mine = started.filter((t) => !t.incomplete);
    out[id] = { trials: mine.length, incomplete: started.length - mine.length, verified: mine.filter((t) => t.verified).length, false_done: mine.filter((t) => t.false_done).length,
      planner: median(mine.map((t) => t.planner)), judge: median(mine.map((t) => t.judge)), rpcs: median(mine.map((t) => t.rpcs)), ms: median(mine.map((t) => t.ms)) };
  }
  return out;
}

function print(summary: Record<string, Row>) {
  console.log("| case | verified | incomplete | false done | planner calls p50 | judge calls p50 | Mac calls p50 | ms p50 |\n|---|---|---|---|---|---|---|---|");
  for (const [id, r] of Object.entries(summary)) console.log(`| ${id} | ${r.verified}/${r.trials} | ${r.incomplete} | ${r.false_done} | ${r.planner ?? "-"} | ${r.judge ?? "-"} | ${r.rpcs ?? "-"} | ${r.ms ?? "-"} |`);
}

function compare(files: string[]) {
  if (files.length !== 2) throw new Error("Expected before and after JSON files.");
  const [before, after] = files.map((file) => JSON.parse(readFileSync(file, "utf8")));
  if (!before?.complete || !after?.complete || before.model !== after.model || before.fake !== after.fake
    || JSON.stringify(before.trials.map((t: Trial) => t.id)) !== JSON.stringify(after.trials.map((t: Trial) => t.id))) {
    throw new Error("Cannot compare incomplete or unmatched screen runs.");
  }
  const a = summarize(before.trials), b = summarize(after.trials);
  console.log("| case | verified | false done | planner calls p50 | judge calls p50 | Mac calls p50 | ms p50 |\n|---|---|---|---|---|---|---|");
  for (const id of Object.keys(b)) {
    const x = a[id], y = b[id];
    console.log(`| ${id} | ${x?.verified}/${x?.trials} → ${y.verified}/${y.trials} | ${x?.false_done} → ${y.false_done} | ${x?.planner} → ${y.planner} | ${x?.judge} → ${y.judge} | ${x?.rpcs} → ${y.rpcs} | ${x?.ms} → ${y.ms} |`);
  }
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    compare: { type: "boolean" }, fake: { type: "boolean" }, live: { type: "boolean" },
    trials: { type: "string" }, budget: { type: "string" }, only: { type: "string" }, label: { type: "string" },
  } });
  if (values.compare) return compare(positionals);
  if (positionals.length || !!values.fake === !!values.live) throw new Error("Choose --fake or --live.");
  setTracingDisabled(true);
  const fake = !!values.fake;
  const budget = new ScreenBudget(Number(values.budget ?? 75));
  const trialsPer = Number(values.trials ?? 3);
  if (!Number.isSafeInteger(trialsPer) || trialsPer <= 0) throw new Error("Trials must be a positive integer.");
  const only = values.only?.split(",");
  const cases = CASES.filter((c) => !only || only.includes(c.id));
  if (only && cases.length !== only.length) throw new Error("Unknown or duplicate screen case.");
  const label = values.label ?? (fake ? "screen-fake" : "screen");
  if (!/^[\w-]+$/.test(label)) throw new Error("Invalid screen run label.");
  const tokenFile = process.env.REMY_KEYS_TOKEN_FILE;
  const token = fake ? "fixture" : process.env.REMY_SCREEN_EVAL_TOKEN ?? (tokenFile ? readFileSync(tokenFile, "utf8").trim() : undefined);
  if (!token) throw new Error("Set REMY_KEYS_TOKEN_FILE to a restricted fixture install or pass --fake.");
  const trials: Trial[] = [];
  run: for (let n = 0; n < trialsPer; n++) {
    for (const test of cases) {
      const result = await trial(test, budget, fake, token);
      trials.push(result);
      if (result.incomplete) break run;
      console.error(`${result.id} #${n + 1}: ${result.verified ? "verified" : result.false_done ? "FALSE DONE" : "not verified"}; planner ${result.planner}, judge ${result.judge}, mac ${result.tools.join(" > ")}; ${budget.spent.toFixed(4)}¢`);
    }
  }
  const summary = summarize(trials);
  print(summary);
  const planned = trialsPer * cases.length;
  const complete = planned === summary.all.trials;
  const { spent, limit } = budget;
  console.log(`\n${fake ? "simulated" : "estimated"} ${spent.toFixed(4)}¢ of ${limit}¢`);
  mkdirSync("evals/results", { recursive: true });
  writeFileSync(`evals/results/${label}.json`, JSON.stringify({ label, model: MODEL, fake, planned, complete, spent, limit, summary, trials }, null, 2));
  if (!complete) {
    console.error(`Incomplete: ${trials.at(-1)?.incomplete}; ${planned - trials.length} trials not started.`);
    process.exitCode = 1;
  }
}

if (import.meta.main) await main();
