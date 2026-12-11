/**
 * The screen-steps eval (KAR-523): everyday presses in Mac apps, run through the brain's real agent loop and done
 * check (buildAgent, the Agents SDK Runner, checkedRun and windowCheck with its judge) against a fake Mac whose windows
 * answer list_windows, get_window_state, click and run_steps in cua-driver 0.38's formats, and graded by the fake app's
 * own state, never by Remy's words.
 *
 *   REMY_KEYS_TOKEN_FILE=<file with a jarvis-keys install token> node --experimental-transform-types --no-warnings evals/screen.ts --label before [--trials 3] [--budget 150]
 *   node --experimental-transform-types --no-warnings evals/screen.ts --fake           # a scripted model, to check the harness; no calls
 *   node --experimental-transform-types --no-warnings evals/screen.ts --compare evals/results/screen-before.json evals/results/screen-after.json
 *
 * Per case it reports verified (the app's state shows the ask done and Remy didn't hedge), false done (Remy said done and
 * the state disagrees), and the median planner calls, judge calls, Mac round trips and time. It runs on any tree: when
 * the brain lists the windows of an app the request names (actsInOpenApp in src/agent.ts), it does so here too.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { type AgentInputItem, Runner, setTracingDisabled, system, user } from "@openai/agents";
import * as agentModule from "../src/agent.ts";
import { buildAgent, cacheable, type NodeLink, type NodeResult, Turn } from "../src/agent.ts";
import { checkedRun, goal, MAC_UNCONFIRMED, UNCONFIRMED, windowCheck } from "../src/done.ts";
import { type Budget, keysClient, type ModelStats } from "../src/keys.ts";
import { SqlMemory } from "../src/memory.ts";
import { spoken } from "../src/tools/web-search.ts";
import { memorySql } from "../test/sqlite.ts";
import { evalNotes } from "./notes.ts";
import { EVAL_NOW } from "./world.ts";

setTracingDisabled(true);

const argv = process.argv.slice(2);
const flag = (name: string) => { const i = argv.indexOf("--" + name); return i >= 0 ? argv[i + 1] : undefined; };

// ------------------------------------------------------------------ the fake screen

interface Element { id: string; role: string; name: string; value?: string; press?: (app: App) => void }
interface App { name: string; pid: number; window_id: number; title: string; state: Record<string, unknown>; elements: (app: App) => Element[] }

class Screen {
  private snapshots = new Map<string, { app: App; rows: Element[] }>();
  private next = 0;
  constructor(readonly apps: App[]) {}

  private app(args: Record<string, unknown>) {
    return this.apps.find((app) => app.pid === Number(args.pid) && (args.window_id === undefined || app.window_id === Number(args.window_id)));
  }

  list(): string {
    return `Found ${this.apps.length} window(s).\n` + this.apps.map((app) => `- ${app.name} (pid ${app.pid}) "${app.title}" [window_id: ${app.window_id}]`).join("\n");
  }

  read(app: App): string {
    const id = "s" + (++this.next).toString(16).padStart(8, "0");
    const rows = app.elements(app);
    this.snapshots.set(id, { app, rows });
    const lines = rows.map((row, i) => `  - [${i + 1}] ${row.role} "${row.name}"${row.value !== undefined ? ` value=${row.value}` : ""}`);
    return `window_id=${app.window_id} pid=${app.pid} elements=${rows.length} snapshot_id=${id}\nelement_token for row [N] = ${id}:N (row [1] is "${id}:1")\n\n- AXWindow "${app.title}"\n${lines.join("\n")}`;
  }

  /** Presses the row a token names, if that element is still in its window. */
  press(token: unknown): { ok: boolean; text: string } {
    const match = typeof token === "string" ? /^(s[0-9a-f]{8}):(\d+)$/.exec(token) : null;
    const snap = match && this.snapshots.get(match[1]);
    const row = snap?.rows[Number(match![2]) - 1];
    if (!snap || !row) return { ok: false, text: "That element_token isn't from a read of this window. Read it again with get_window_state." };
    const live = snap.app.elements(snap.app).find((element) => element.id === row.id);
    if (!live) return { ok: false, text: "That element is no longer in the window. Read it again with get_window_state." };
    live.press?.(snap.app);
    return { ok: true, text: `✅ Performed AXPress on [${match![2]}] ${row.role} "${row.name}".` };
  }

  call(tool: string, args: Record<string, unknown>): NodeResult {
    if (tool === "list_windows") return { ok: true, text: this.list() };
    const app = this.app(args);
    if (!app) return { ok: false, error: "No window with that pid and window_id. Use list_windows." };
    if (tool === "get_window_state") return { ok: true, text: this.read(app) };
    if (tool === "click") {
      const pressed = this.press(args.element_token);
      return pressed.ok ? { ok: true, text: pressed.text } : { ok: false, error: pressed.text };
    }
    if (tool === "run_steps") {
      const steps = Array.isArray(args.steps) ? args.steps as Record<string, any>[] : [];
      const done: string[] = [];
      for (const [i, step] of steps.entries()) {
        const target = step.args ?? step.click ?? {};
        if ((step.tool ?? "click") !== "click") return { ok: false, error: `run_steps: step ${i + 1} uses a tool this fixture can't run.` };
        const pressed = this.press(target.element_token);
        if (!pressed.ok) return { ok: false, error: `run_steps: ${i}/${steps.length} steps ok\n${i + 1}. click failed: ${pressed.text}` };
        done.push(`${i + 1}. click ok: ${pressed.text}`);
      }
      const observe = args.observe && typeof args.observe === "object" ? args.observe as Record<string, unknown> : undefined;
      const tail = observe && observe.since == null ? `\nobservation: get_window_state ok (below)\n${this.read(app)}` : "";
      return { ok: true, text: `run_steps: ${steps.length}/${steps.length} steps ok\n${done.join("\n")}${tail}` };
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
  { name: "list_windows", description: "List on-screen windows: app name, pid, title and window_id for each.", input_schema: { type: "object", properties: {} } },
  { name: "get_window_state", description: "Read one window's accessibility tree as Markdown. Row [N] of a read whose snapshot_id is s0000002a has element_token s0000002a:N. Pass since to get only what changed since an earlier snapshot.",
    input_schema: { type: "object", properties: { pid: { type: "integer" }, window_id: { type: "integer" }, query: { type: "string" }, since: { type: "string" }, include_screenshot: { type: "boolean" } }, required: ["pid", "window_id"] } },
  { name: "click", description: "Press an element by its element_token from the latest read of its window (AXPress), in the background.",
    input_schema: { type: "object", properties: { pid: { type: "integer" }, window_id: { type: "integer" }, element_token: { type: "string" } }, required: ["pid", "window_id", "element_token"] } },
  { name: "run_steps", description: "Run known steps in one window in order, stopping at the first failure. observe: {since: null} appends a full read of the window after the last step.",
    input_schema: { type: "object", properties: { pid: { type: "integer" }, window_id: { type: "integer" }, steps: { type: "array", items: { type: "object", properties: { tool: { type: "string" }, args: { type: "object" } } } }, observe: { type: "object" } }, required: ["pid", "window_id", "steps"] } },
  { name: "press_key", description: "Send a key to a window in the background.", input_schema: { type: "object", properties: { pid: { type: "integer" }, window_id: { type: "integer" }, key: { type: "string" } }, required: ["pid", "window_id", "key"] } },
];

// ------------------------------------------------------------------ the model

const fake = argv.includes("--fake");
const MODEL = flag("model") ?? "gpt-6.2-sol";
const BUDGET = Number(flag("budget") ?? 150);
const tokenFile = process.env.REMY_KEYS_TOKEN_FILE;
const token = fake ? "fixture" : process.env.REMY_KEYS_TOKEN ?? (tokenFile ? readFileSync(tokenFile, "utf8").trim() : "");
if (!token && !argv.includes("--compare")) throw new Error("Set REMY_KEYS_TOKEN_FILE (or REMY_KEYS_TOKEN) to a jarvis-keys install token, or pass --fake.");
let spent = 0;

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
      const seen = JSON.stringify(body.input);
      const achieved = /value=1|AXHeading \\"(New issue|Issues)\\"|New Note[\s\S]*New Note[\s\S]*New Note/.test(seen);
      return say(JSON.stringify({ achieved, evidence: achieved ? "It shows." : "It doesn't." }));
    }
    const all = JSON.stringify(body.input);
    const outputs = body.input.filter((item) => item.type === "function_call_output").map((item) => typeof item.output === "string" ? item.output : JSON.stringify(item.output));
    const last = outputs.at(-1) ?? "";
    const listed = /pid (\d+)\) \\?"([^"\\]+)\\?" \[window_id: (\d+)\]/g;
    const want = test.said.includes("Notes") ? "Notes" : "Capy";
    const window = [...all.matchAll(listed)].find((m) => m[2] === want);
    const call = (name: string, args: Record<string, unknown>) => Response.json({ id: "r" + made, object: "response", status: "completed", usage,
      output: [{ type: "function_call", id: "fc" + made, call_id: "c" + made, name, arguments: JSON.stringify(args), status: "completed" }] });
    if (!window) return call("list_windows", {});
    const scope = { pid: Number(window[1]), window_id: Number(window[3]) };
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

interface Trial { id: string; verified: boolean; false_done: boolean; hedged: boolean; ok: boolean; planner: number; judge: number; rpcs: number; ms: number; reply: string; tools: string[] }

async function trial(test: ScreenCase): Promise<Trial> {
  const screen = new Screen([capy(), notes()]);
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
  const budget: Budget = {
    check: async (held) => spent >= BUDGET * 1.5 ? { refused: "daily_limit" } : { held },
    charge: (cents) => { spent += cents; },
  };
  const env = { KEYS_URL: process.env.REMY_KEYS_URL ?? "https://jarvis-keys.gokayakusa.workers.dev", KEYS_TOKEN: token, ...(fake ? { KEYS: fakeKeys(test) } : {}) };
  const agentClient = keysClient(env as any, token, planner, undefined, budget);
  const judgeClient = keysClient(env as any, token, judging, undefined, budget);
  const { notes: clockNotes, timeZone } = evalNotes(EVAL_NOW);
  const input: AgentInputItem[] = [system(`Open apps on the Mac: ${apps.join(", ")}.\n\n${clockNotes.split("\n\n").at(-1)}`)];
  const started = Date.now();
  const actsInOpenApp = (agentModule as Record<string, unknown>).actsInOpenApp as ((text: string, apps: string[]) => boolean) | undefined;
  const windowsNote = (agentModule as Record<string, unknown>).windowsNote as ((device: string, windows: string) => string) | undefined;
  if (actsInOpenApp && windowsNote && actsInOpenApp(test.said, apps)) {
    const listed = await turn.call("list_windows", {}, "Looking at your windows");
    if (listed.ok && listed.text) input.push(system(windowsNote(node.device, listed.text)));
  }
  input.push(user(test.said));
  const agent = buildAgent(agentClient, MODEL, turn, env as any, timeZone, new SqlMemory(memorySql()));
  const runner = new Runner({ tracingDisabled: true, callModelInputFilter: cacheable });
  let reply: string;
  try {
    reply = spoken(await checkedRun(turn, (asked) => runner.run(agent, asked, { signal: turn.abort.signal, maxTurns: 40 }), input,
      windowCheck(judgeClient, MODEL, turn, goal([], test.said)))) || "Done.";
  } catch (error) {
    reply = turn.macProof.write && !turn.uncertain ? MAC_UNCONFIRMED : `error: ${error instanceof Error ? error.message.slice(0, 160) : String(error)}`;
  }
  const ok = test.check(screen);
  const hedged = reply === MAC_UNCONFIRMED || reply === UNCONFIRMED || /couldn['’]t confirm|not sure|didn['’]t work|^error:/i.test(reply) || (reply.trim().endsWith("?") && !turn.macProof.write);
  return { id: test.id, verified: ok && !hedged, false_done: !ok && !hedged, hedged, ok, planner: planner.calls, judge: judging.calls, rpcs: tools.length, ms: Date.now() - started, reply, tools };
}

// ------------------------------------------------------------------ the table

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)] : NaN;
};
type Row = { trials: number; verified: number; false_done: number; planner: number; judge: number; rpcs: number; ms: number };

function summarize(trials: Trial[]): Record<string, Row> {
  const out: Record<string, Row> = {};
  for (const id of [...new Set(trials.map((t) => t.id)), "all"]) {
    const mine = id === "all" ? trials : trials.filter((t) => t.id === id);
    out[id] = { trials: mine.length, verified: mine.filter((t) => t.verified).length, false_done: mine.filter((t) => t.false_done).length,
      planner: median(mine.map((t) => t.planner)), judge: median(mine.map((t) => t.judge)), rpcs: median(mine.map((t) => t.rpcs)), ms: median(mine.map((t) => t.ms)) };
  }
  return out;
}

function print(summary: Record<string, Row>) {
  console.log("| case | verified | false done | planner calls p50 | judge calls p50 | Mac calls p50 | ms p50 |\n|---|---|---|---|---|---|---|");
  for (const [id, r] of Object.entries(summary)) console.log(`| ${id} | ${r.verified}/${r.trials} | ${r.false_done} | ${r.planner} | ${r.judge} | ${r.rpcs} | ${r.ms} |`);
}

if (argv.includes("--compare")) {
  const [a, b] = argv.slice(argv.indexOf("--compare") + 1).map((file) => JSON.parse(readFileSync(file, "utf8")).summary as Record<string, Row>);
  console.log("| case | verified | false done | planner calls p50 | judge calls p50 | Mac calls p50 | ms p50 |\n|---|---|---|---|---|---|---|");
  for (const id of Object.keys(b)) {
    const x = a[id], y = b[id];
    console.log(`| ${id} | ${x?.verified}/${x?.trials} → ${y.verified}/${y.trials} | ${x?.false_done} → ${y.false_done} | ${x?.planner} → ${y.planner} | ${x?.judge} → ${y.judge} | ${x?.rpcs} → ${y.rpcs} | ${x?.ms} → ${y.ms} |`);
  }
} else {
  const trialsPer = Number(flag("trials") ?? 3);
  const only = flag("only")?.split(",");
  const label = flag("label") ?? (fake ? "screen-fake" : "screen");
  const trials: Trial[] = [];
  for (let n = 0; n < trialsPer; n++) {
    for (const test of CASES.filter((c) => !only || only.includes(c.id))) {
      if (spent >= BUDGET) break;
      const result = await trial(test);
      trials.push(result);
      console.error(`${result.id} #${n + 1}: ${result.verified ? "verified" : result.false_done ? "FALSE DONE" : "not verified"}; planner ${result.planner}, judge ${result.judge}, mac ${result.tools.join(" > ")}; "${result.reply.slice(0, 80)}"`);
    }
  }
  const summary = summarize(trials);
  print(summary);
  console.log(`\nspent ${spent.toFixed(2)}¢ of ${BUDGET}¢`);
  mkdirSync("evals/results", { recursive: true });
  writeFileSync(`evals/results/${label}.json`, JSON.stringify({ label, model: MODEL, fake, spent, summary, trials }, null, 2));
}
