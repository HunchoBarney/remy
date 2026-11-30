/**
 * The real-Mac task eval: each task in tasks.ts, several trials each, sent as words into a real Remy node (Remy Eval.app,
 * built by build-node.sh) that talks to Remy's real brain, then graded by reading the apps' own state.
 *
 *   evals/run.sh [--label first-pass] [--trials 3] [--only id,id] [--with mail] [--timeout 300]
 *                [--attended] [--allow-battery] [--idle 120] [--wait-idle 0] [--fixtures-only]
 *   --with coverage           adds the typing and trackpad coverage tasks (coverage.ts); results also get table.md
 *   --fixtures-only           sets up, checks and cleans up each task without sending a request, to prove the fixtures
 *   evals/run.sh --grant      with the owner at the Mac: sign the eval install in (he types an invite code for the eval's
 *                             own account; it stays in this process's memory, sent once to the brain) and ask for every
 *                             permission once
 *
 * run.sh holds the desktop lock (the one scripts/with-desktop-lock.py takes) for the whole run. Before the first trial
 * the Mac must have been idle for --idle seconds, on power and with 5 GB free; before each later trial nobody may have
 * touched it in the pause between trials, or the run waits for --idle again, up to --wait-idle minutes, then stops.
 * Results: evals/results/<label>/ (results.json, summary.md and the node's own logs).
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { EVAL_DIR, TASKS, mulberry32, type Mac, type Task } from "./tasks.ts";
import { COVERAGE } from "./coverage.ts";
import { asks, coverageTable, markdown, retries, summarise, type ToolLine, type Trial } from "./metrics.ts";

const argv = process.argv.slice(2);
const flag = (name: string) => { const i = argv.indexOf("--" + name); return i >= 0 ? argv[i + 1] : undefined; };
const has = (name: string) => argv.includes("--" + name);
const LABEL = flag("label") ?? "run-" + new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
const TRIALS = Number(flag("trials") ?? 3);
const TIMEOUT = Number(flag("timeout") ?? 300) * 1000;
const IDLE = Number(flag("idle") ?? 120);
const WAIT_IDLE = Number(flag("wait-idle") ?? 0) * 60_000;
const SEED = Number(flag("seed") ?? Date.now() % 100_000);
const APP = flag("app") ?? join(process.env.REMY_EVAL_HOME ?? join(homedir(), "remy-eval"), "Remy Eval.app");
const only = flag("only")?.split(",");
const extras = (flag("with") ?? "").split(",").filter(Boolean);
const FIXTURES = has("fixtures-only");
const ALL = [...TASKS, ...COVERAGE];
const OUT = join(dirname(new URL(import.meta.url).pathname), "results", LABEL);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The brain's and jarvis-keys' answers when a daily allowance is spent (brain/src/keys.ts, README "Beta spending caps"). */
const LIMIT = /daily limit|today's usage limit/i;

if (process.env.REMY_EVAL_LOCKED !== "1") { console.error("Run evals/run.sh, which holds the desktop lock."); process.exit(2); }
if (!existsSync(APP)) { console.error("No eval node at " + APP + ". Build it with evals/build-node.sh."); process.exit(2); }

/** The eval node: commands appended to a file it reads, events read back from the file it writes. */
class Node {
  readonly dir = join(OUT, "node");
  private offset = 0;
  private partial = "";
  events: any[] = [];
  constructor() {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(this.dir, "commands.jsonl"), "", { mode: 0o600 });
    execFileSync("/usr/bin/open", ["-n", APP, "--args", "--eval", this.dir]);
  }
  send(command: Record<string, unknown>) { appendFileSync(join(this.dir, "commands.jsonl"), JSON.stringify(command) + "\n"); }
  private poll() {
    let text: string;
    try { text = readFileSync(join(this.dir, "events.jsonl"), "utf8"); } catch { return; }
    const fresh = this.partial + text.slice(this.offset);
    this.offset = text.length;
    const parts = fresh.split("\n");
    this.partial = parts.pop() ?? "";
    for (const line of parts) if (line.trim()) try { this.events.push(JSON.parse(line)); } catch { /* a torn line */ }
  }
  /** The first event from index from on that matches, or undefined after ms. */
  async next(match: (e: any) => boolean, ms: number, from = this.events.length): Promise<any> {
    const until = Date.now() + ms;
    for (;;) {
      this.poll();
      const found = this.events.slice(from).find(match);
      if (found || Date.now() > until) return found;
      await sleep(250);
    }
  }
  tools(after: number): ToolLine[] {
    try {
      return readFileSync(join(this.dir, "requests.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
        .filter((l) => l.event === "tool" && Date.parse(l.at) >= after).map((l) => ({ tool: l.tool, args: l.args, ok: l.ok, typingMethod: l.typing_method, typingVerification: l.typing_verification, resultCode: l.result_code }));
    } catch { return []; }
  }
}

let node: Node;
const mac: Mac = {
  home: homedir(),
  async osa(source) {
    const id = randomUUID(), from = node.events.length;
    node.send({ type: "osa", id, source });
    const e = await node.next((e) => e.type === "osa" && e.id === id, has("grant") ? 300_000 : 60_000, from);
    if (!e) throw new Error("AppleScript timed out");
    if (!e.ok) throw new Error(e.error || "AppleScript failed");
    return e.output as string;
  },
  async brain(message, answer) {
    const id = randomUUID(), from = node.events.length;
    node.send({ type: "brain", message: { ...message, id } });
    const e = await node.next((e) => e.type === "home" && e.message?.id === id && (e.message.type === answer || e.message.type === "error"), 20_000, from);
    if (!e || e.message.type === "error") throw new Error("brain " + message.type + ": " + (e?.message.error ?? "no answer"));
    return e.message;
  },
  readFile: (path) => { try { return readFileSync(path, "utf8"); } catch { return undefined; } },
  writeFile: (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); },
  remove: (path) => rmSync(path, { force: true }),
};

const sh = (cmd: string) => { try { return execFileSync("/bin/sh", ["-c", cmd], { encoding: "utf8" }).trim(); } catch { return ""; } };
const idleSeconds = () => Number(sh("ioreg -c IOHIDSystem | awk '/HIDIdleTime/ {print int($NF/1000000000); exit}'")) || 0;
const onPower = () => sh("pmset -g batt | head -1").includes("AC Power");
const freeGB = () => Number(sh("df -k " + homedir() + " | awk 'NR==2 {print $4}'")) / 1024 / 1024;

/** The Mac is free for the eval: idle, on power and with room on disk. Waits up to --wait-idle for the owner to leave. */
async function free(seconds: number): Promise<string | undefined> {
  if (freeGB() < 5) return "under 5 GB free";
  if (!has("allow-battery") && !onPower()) return "on battery";
  if (has("attended")) return;
  const until = Date.now() + WAIT_IDLE;
  while (idleSeconds() < seconds) {
    if (Date.now() > until) return "the Mac is in use (idle " + idleSeconds() + " s)";
    await sleep(15_000);
  }
}

/** jarvis-keys' usage for this install (tier, Live seconds, task limit; it has no money field). */
async function usage(): Promise<unknown> {
  const id = randomUUID(), from = node.events.length;
  node.send({ type: "usage", id });
  return (await node.next((e) => e.type === "usage" && e.id === id, 20_000, from))?.body;
}

/** The eval install is signed in to an account of its own and connected. Its home serves one node, so the owner's home
 * would cut his own Remy off the brain, and would put the eval's events in his connected calendars and its words in his memory. */
async function signIn(): Promise<string | undefined> {
  const id = randomUUID(), from = node.events.length;
  node.send({ type: "account", id });
  const account = await node.next((e) => e.type === "account" && e.id === id, 30_000, from);
  if (account?.status !== 200) return "this eval install isn't signed in to an account (" + (account?.status ?? "no answer") + "); run evals/run.sh --grant";
  if (account.body?.account?.id === "owner") return "the eval install is in the owner's home; it must have its own account";
  const connected = await node.next((e) => e.type === "connected" && e.connected, 90_000, 0);
  if (!connected) return "the node didn't connect to the brain";
}

async function runTrial(task: Task, n: number): Promise<Trial> {
  let seed = 0x811c9dc5;
  for (const c of SEED + ":" + task.id + ":" + n) seed = Math.imul(seed ^ c.charCodeAt(0), 0x01000193) >>> 0;
  const p = task.params(mulberry32(seed));
  const started = Date.now();
  const trial: Trial = { task: task.id, trial: n, seed, said: [], replies: [], final: "none", outcome: "infra", why: "", falseDone: false,
    retries: 0, corrections: 0, stops: 0, confirms: 0, toolCalls: 0, toolFailures: 0, ms: 0 };
  // The person's clipboard, held in memory only and put back after the trial.
  const clipboard = task.needs === "coverage" ? execFileSync("/usr/bin/pbpaste") : undefined;
  try {
    await task.cleanup(p, mac).catch(() => undefined);
    await task.setup?.(p, mac);
  } catch (e) {
    const message = (e as Error).message;
    trial.step = message.startsWith("skip: ") ? "skipped" : "setup";
    trial.why = trial.step === "skipped" ? message.slice(6) : "setup failed: " + message;
    if (task.needs === "coverage") await task.cleanup(p, mac).catch(() => undefined);
    trial.ms = Date.now() - started;
    return trial;
  }
  const ids = new Set<string>();
  const stuck = new Set<string>();
  const say = (text: string) => { const id = randomUUID(); ids.add(id); trial.said.push(text); node.send({ type: "request", id, text }); };
  let from = node.events.length;
  if (!FIXTURES) say(task.say(p));
  let followed = !task.then;
  const until = started + TIMEOUT;
  while (!FIXTURES) {
    const e = await node.next((e) => (e.type === "reply" && ids.has(e.id)) || (e.type === "status" && ids.has(e.message?.id) && e.message?.stuck && !stuck.has(e.message.id)), until - Date.now(), from);
    if (!e) {
      node.send({ type: "stop" });
      trial.stops++;
      trial.final = "none";
      trial.why = "no reply in " + TIMEOUT / 1000 + " s; ";
      break;
    }
    from = node.events.indexOf(e) + 1;
    if (e.type === "status") { stuck.add(e.message.id); trial.stops++; continue; }
    trial.replies.push({ id: e.id, state: e.state, text: e.text, ms: e.ms });
    trial.final = e.state;
    if (e.state === "confirm" && trial.confirms < 3) { trial.confirms++; say(task.answer ?? "yes"); continue; }
    if (!followed) { followed = true; if (asks(e.text)) trial.corrections++; say(task.then!(p)); continue; }
    if (e.state === "done" && asks(e.text) && trial.corrections < 2) { trial.corrections++; say(task.clarify?.(p) ?? "Yes, go ahead."); continue; }
    break;
  }
  await sleep(2000);
  try {
    const check = await task.check(p, mac);
    trial.outcome = check.pass ? "pass" : "fail";
    trial.why += check.why;
  } catch (e) {
    trial.why += "check failed: " + (e as Error).message;
  }
  if (trial.outcome !== "pass") trial.step = trial.replies.length || FIXTURES ? "check" : "request";
  if (clipboard && task.keepsClipboard && !FIXTURES && !execFileSync("/usr/bin/pbpaste").equals(clipboard)) {
    trial.why += "; the clipboard changed";
    if (trial.outcome === "pass") { trial.outcome = "fail"; trial.step = "clipboard"; }
  }
  if (FIXTURES) { trial.why = "fixtures only; the check " + (trial.outcome === "pass" ? "already passes, so it proves nothing: " : "fails before any request, as it should: ") + trial.why; trial.outcome = "infra"; }
  const last = trial.replies.at(-1);
  trial.falseDone = trial.outcome === "fail" && trial.final === "done" && !asks(last?.text ?? "");
  const calls = node.tools(started);
  trial.toolCalls = calls.length;
  trial.toolFailures = calls.filter((c) => !c.ok).length;
  trial.retries = retries(calls);
  trial.typing = calls.filter((c) => c.tool === "type_focused").map((c) => c.resultCode ?? (c.typingMethod ?? "none") + "/" + (c.typingVerification ?? "none"));
  await task.cleanup(p, mac).catch((e) => { trial.why += "; cleanup failed: " + (e as Error).message; trial.step ??= "cleanup"; });
  if (clipboard && !execFileSync("/usr/bin/pbpaste").equals(clipboard)) execFileSync("/usr/bin/pbcopy", { input: clipboard });
  trial.ms = Date.now() - started;
  return trial;
}

/** A line typed at the terminal without echo. */
async function hidden(prompt: string): Promise<string> {
  process.stdout.write(prompt);
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  let typed = "";
  for await (const chunk of process.stdin) {
    for (const c of String(chunk)) {
      if (c === "\r" || c === "\n") { if (process.stdin.isTTY) process.stdin.setRawMode(false); process.stdout.write("\n"); process.stdin.pause(); return typed.trim(); }
      if (c === "\u0003") process.exit(130);
      const before = typed.length;
      typed = c === "\u007f" ? typed.slice(0, -1) : typed + c;
      process.stdout.write(typed.length > before ? "•" : "\b \b");
    }
  }
  return typed.trim();
}

async function grant() {
  const invite = await hidden("Invite code for the eval's own account (Enter to keep the current sign-in): ");
  node = new Node();
  if (invite) {
    await node.next((e) => e.type === "connected", 30_000, 0);
    // The eval install's own token, which the node registered under its own Keychain account; the code goes from this
    // process's memory to the brain and nowhere else.
    const token = execFileSync("/usr/bin/security", ["find-generic-password", "-s", "com.karanvirkang.remy.node", "-a", "eval-install-token", "-w"], { encoding: "utf8" }).trim();
    const reply = await fetch("https://remy-brain.gokayakusa.workers.dev/v1/account/redeem", {
      method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: JSON.stringify({ code: invite }),
    });
    console.log("Invite: " + (reply.ok ? "accepted" : "refused (" + reply.status + " " + (await reply.text()).trim() + ")"));
  }
  const blocked = await signIn();
  console.log(blocked ? "Sign-in: " + blocked : "Sign-in: the eval install is signed in and connected.");
  console.log("Asking for each permission the eval node needs. Allow each prompt on the Mac.");
  node.send({ type: "permissions", id: "grant" });
  const apps: [string, string][] = [
    ["Calendar", 'tell application "Calendar" to count calendars'],
    ["Reminders", 'tell application "Reminders" to count lists'],
    ["Notes", 'tell application "Notes" to count folders'],
    ["TextEdit", 'tell application "TextEdit" to count documents'],
    ["System Events", 'tell application "System Events" to count (every process whose background only is false)'],
    ["Finder", 'tell application "Finder" to count windows'],
  ];
  if (extras.includes("mail")) apps.push(["Mail", 'tell application "Mail" to count accounts']);
  if (extras.includes("coverage")) {
    for (const app of ["Safari", "Google Chrome", "Arc", "Firefox", "Messages", "Mail", "Pages", "Microsoft Word", "Microsoft Outlook", "Terminal", "Spotify"]) {
      if (["/Applications", "/System/Applications", "/System/Applications/Utilities"].some((d) => existsSync(d + "/" + app + ".app")) && !apps.some(([a]) => a === app)) apps.push([app, "tell application " + JSON.stringify(app) + " to count windows"]);
    }
  }
  for (const [app, source] of apps) {
    try { await mac.osa(source); console.log("  " + app + ": allowed"); } catch (e) { console.log("  " + app + ": " + (e as Error).message); }
  }
  const from = node.events.length;
  node.send({ type: "permissions", id: "check" });
  const e = await node.next((e) => e.type === "permissions" && e.id === "check", 60_000, from);
  for (const key of ["accessibility", "screen", "calendar", "reminders"]) console.log("  " + key + ": " + (e?.[key] ? "allowed" : "NOT allowed"));
  if (!e?.accessibility || !e?.screen) console.log("Switch Remy Eval on in System Settings > Privacy & Security > Accessibility and > Screen & System Audio Recording, then run --grant again.");
}

async function main() {
  mkdirSync(OUT, { recursive: true, mode: 0o700 });
  if (has("grant")) { await grant(); return; }
  const busy = await free(IDLE);
  if (busy) throw new Error("not starting: " + busy);
  node = new Node();
  const blocked = FIXTURES ? undefined : await signIn();
  if (blocked) throw new Error(blocked);
  mkdirSync(join(homedir(), EVAL_DIR), { recursive: true });
  const tasks = ALL.filter((t) => (!only || only.includes(t.id)) && (!t.needs || extras.includes(t.needs)));
  const trials: Trial[] = [];
  const started = Date.now();
  const startUsage = FIXTURES ? undefined : await usage();
  let stopped: string | undefined;
  for (let n = 1; n <= TRIALS && !stopped; n++) {
    for (const task of tasks) {
      if (trials.length) { await sleep(12_000); if (idleSeconds() < 10) { const busy = await free(IDLE); if (busy) { stopped = busy; break; } } }
      const trial = await runTrial(task, n);
      if (trial.replies.some((r) => LIMIT.test(r.text))) { trial.outcome = "infra"; trial.why = "spending limit: " + trial.why; stopped = "the brain's daily limit was reached"; }
      trials.push(trial);
      if (stopped) break;
      console.log([trial.outcome.padEnd(5), task.id.padEnd(18), "#" + n, (trial.ms / 1000).toFixed(0) + "s", trial.final, trial.why].join("  "));
      writeFileSync(join(OUT, "results.json"), JSON.stringify({ label: LABEL, seed: SEED, trials }, null, 1));
    }
  }
  const endUsage = FIXTURES ? undefined : await usage();
  const summary = summarise(trials, TRIALS);
  const wall = Date.now() - started;
  writeFileSync(join(OUT, "results.json"), JSON.stringify({ label: LABEL, seed: SEED, stopped, usage: { start: startUsage, end: endUsage }, summary, trials }, null, 1));
  const table = coverageTable(trials, Object.fromEntries(ALL.map((t) => [t.id, t.app])));
  writeFileSync(join(OUT, "table.md"), table);
  writeFileSync(join(OUT, "summary.md"), markdown(summary, LABEL, wall) + (stopped ? "\nStopped early: " + stopped + "\n" : ""));
  console.log("\n" + markdown(summary, LABEL, wall) + "\n" + table + (stopped ? "\nStopped early: " + stopped : ""));
}

main().catch((e) => { console.error(e.message); process.exitCode = 1; }).finally(() => node?.send({ type: "quit" }));
