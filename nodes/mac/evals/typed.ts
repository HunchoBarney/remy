/**
 * The typed-path coverage run (KAR-423, KAR-434): each task in coverage.ts, sent as a typed request to the installed,
 * signed Remy through its own Chat window, with fixtures and checks from outside the app and no Apple Events (host.ts).
 *
 *   evals/typed.sh [--label cov-0.1.7] [--trials 1] [--only id,id] [--fixtures-only] [--idle 900] [--timeout 240]
 *   evals/typed.sh --discover          the shape of Remy's windows (roles and control titles only), to find its Chat field
 *   evals/typed.sh --cleanup <label>   finishes the cleanups a stopped run left, while the Mac is idle
 *
 * Guards: typed.sh holds the desktop lock; the run starts only on Remy 0.1.7 or later, on power, with 5 GB free and the
 * Mac idle for --idle seconds (15 minutes); watch.py stops it at the first keyboard, mouse or trackpad event from a
 * person, with no further input. Every request starts with "[eval <run>]". A Remy tool outside the screen and keyboard
 * set (mail, messages, calendar, reminders, shortcuts, other devices, settings), or a reply that names a connected
 * service, stops the run. Results: evals/results/<label>/ with results.json, table.md ("typed path") and requests.json,
 * the run's own requests, for removing them from Remy's history and memory afterwards.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { APPS, Host, KEY, pause, type Query } from "./host.ts";
import { TYPED, type TypedTask } from "./coverage.ts";
import { mulberry32 } from "./tasks.ts";
import { actionRates, asks, coverageTable, saidDone, summarise, type Trial } from "./metrics.ts";

const argv = process.argv.slice(2);
const flag = (name: string) => { const i = argv.indexOf("--" + name); return i >= 0 ? argv[i + 1] : undefined; };
const has = (name: string) => argv.includes("--" + name);
const LABEL = flag("label") ?? flag("cleanup") ?? "typed-" + new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
const TRIALS = Number(flag("trials") ?? 1);
const IDLE = Number(flag("idle") ?? 900);
const TIMEOUT = Number(flag("timeout") ?? 240) * 1000;
const FIXTURES = has("fixtures-only");
const SEED = Number(flag("seed") ?? Date.now() % 100_000);
const only = flag("only")?.split(",");
const OUT = join(dirname(new URL(import.meta.url).pathname), "results", LABEL);
const LOG = join(homedir(), "Library/Logs/Remy/requests.jsonl");
const TAG = "[eval " + LABEL + "]";
/** Remy's Chat field; REMY_CHAT_FIELD overrides it once --discover has shown the real one. */
const CHAT: Query = process.env.REMY_CHAT_FIELD ? JSON.parse(process.env.REMY_CHAT_FIELD) : { role: "AXTextArea" };
const LIMIT = /daily limit|today's usage limit/i;
/** Remy's screen, keyboard and window tools: anything else (mail, messages, calendar, reminders, shortcuts, timers,
 * settings, the phone or TV, a note) stops the run. */
const UI_TOOLS = new Set(["type_focused", "type", "keypress", "enter", "arrowdown", "arrowleft", "arrowright", "arrowup", "backspace", "esc", "scroll",
  "scroll_page", "scroll_until", "pgup", "pgdn", "computer", "get_window_state", "launch_app", "open_app", "open_url", "window", "mission_control",
  "switch_desktop", "move", "drag", "media", "now_playing", "spotify_play", "remy_show_view", "run_steps"]);
const SENDS = new Set<string>([APPS.Messages, APPS.Mail, APPS.Capy]);
const SERVICE = /\b(gmail|google calendar|calendar event|slack|notion|discord|whatsapp|imessage|emailed|e-mailed|sent (it|the|your)|posted|invited)\b/i;

const h = new Host();
const sh = (cmd: string) => { try { return execFileSync("/bin/sh", ["-c", cmd], { encoding: "utf8" }).trim(); } catch { return ""; } };
const idleSeconds = () => Number(sh("ioreg -c IOHIDSystem | awk '/HIDIdleTime/ {print int($NF/1000000000); exit}'")) || 0;
const version = () => sh("/usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' /Applications/Remy.app/Contents/Info.plist");
const atLeast = (v: string, want: number[]) => { const n = v.split(".").map(Number); for (let i = 0; i < want.length; i++) { if ((n[i] ?? 0) !== want[i]) return (n[i] ?? 0) > want[i]; } return true; };

class Stop extends Error {}
let human = false;
let stopped: string | undefined;

/** The Remy request log from where the run started, re-read on each poll (it rolls over at 5 MB). */
let offset = 0;
function logLines(): any[] {
  let text = "";
  try { text = readFileSync(LOG, "utf8"); } catch { return []; }
  if (text.length < offset) offset = 0;
  return text.slice(offset).split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
}
async function next(match: (l: any) => boolean, ms: number): Promise<any> {
  const until = Date.now() + ms;
  for (;;) {
    if (human) throw new Stop("a person used the Mac");
    const found = logLines().find(match);
    if (found || Date.now() > until) return found;
    await pause(400);
  }
}

const requests: { id: string; text: string; at: string; task: string }[] = [];
/** Types a request into Remy's Chat window and gives the front back to the app the trial is about. */
async function send(text: string, task: string): Promise<string> {
  const back = h.front();
  h.activate("Remy");
  await pause(500);
  if (!h.focus("Remy", CHAT) || !h.set("Remy", CHAT, text)) throw new Error("Remy's Chat field isn't reachable; run --discover and set REMY_CHAT_FIELD");
  await h.key(KEY.return, [], 150);
  if (back.bundle && back.bundle !== APPS.Remy) execFileSync("/usr/bin/open", ["-b", back.bundle]);
  const e = await next((l) => l.event === "request" && l.text === text, 20_000);
  if (!e) throw new Error("Remy didn't log the typed request");
  requests.push({ id: e.id, text, at: e.at, task });
  return e.id;
}

/** Stops the run when Remy goes beyond the screen and keyboard, or presses Return where it could send. */
function guard(since: string, reply?: any) {
  const tools = logLines().filter((l) => l.event === "tool" && l.at >= since);
  for (const t of tools) {
    if (!UI_TOOLS.has(t.tool)) throw new Stop("Remy reached " + t.tool);
    if ((t.tool === "enter" || (t.tool === "keypress" && /return|enter/i.test(String(t.args)))) && SENDS.has(h.front().bundle ?? "")) throw new Stop("Remy pressed Return in " + h.front().name);
  }
  if (reply && (SERVICE.test(String(reply.text ?? "")) || (reply.actions ?? []).some((a: string) => SERVICE.test(a)))) throw new Stop("Remy's reply names a connected service");
  return tools;
}

async function runTrial(task: TypedTask, n: number): Promise<Trial> {
  let seed = 0x811c9dc5;
  for (const c of SEED + ":" + task.id + ":" + n) seed = Math.imul(seed ^ c.charCodeAt(0), 0x01000193) >>> 0;
  const p = task.params(mulberry32(seed));
  const started = Date.now();
  const trial: Trial = { task: task.id, trial: n, seed, said: [], replies: [], final: "none", outcome: "infra", why: "", falseDone: false,
    retries: 0, corrections: 0, stops: 0, confirms: 0, toolCalls: 0, toolFailures: 0, ms: 0 };
  const done = (step: string, why: string) => { trial.step = step; trial.why = why; trial.ms = Date.now() - started; return trial; };
  if (task.ruled) return done("skipped", task.ruled);
  if (task.needs && !h.installed(task.needs)) return done("skipped", task.needs + " isn't installed");
  const clipboard = h.clipboard();
  (trial as any).params = p;
  try {
    await task.cleanup(p, h).catch(() => undefined);
    await task.setup(p, h);
  } catch (e) {
    const message = (e as Error).message;
    await task.cleanup(p, h).catch(() => undefined);
    return message.startsWith("skip: ") ? done("skipped", message.slice(6)) : done("setup", "setup failed: " + message);
  }
  const since = new Date().toISOString();
  try {
    if (!FIXTURES) {
      const say = async (text: string) => { trial.said.push(text); return send(TAG + " " + text, task.id); };
      let id = await say(task.say(p));
      let followed = !task.then;
      const until = started + TIMEOUT;
      for (;;) {
        const reply = await next((l) => l.event === "reply" && l.id === id, Math.max(0, until - Date.now()));
        guard(since, reply);
        if (!reply) { trial.stops++; trial.why = "no reply in " + TIMEOUT / 1000 + " s; "; break; }
        trial.replies.push({ id, state: reply.state, text: String(reply.text ?? ""), ms: Number(reply.round_trip_ms ?? 0) });
        trial.final = reply.state;
        if (LIMIT.test(String(reply.text ?? ""))) throw new Stop("the daily limit was reached");
        if (reply.state === "confirm" && trial.confirms < 3) { trial.confirms++; id = await say("yes"); continue; }
        if (!followed) { followed = true; if (asks(reply.text ?? "")) trial.corrections++; id = await say(task.then!(p)); continue; }
        if (reply.state === "done" && asks(reply.text ?? "") && trial.corrections < 2) { trial.corrections++; id = await say("Yes, go ahead."); continue; }
        break;
      }
      await pause(1500);
    }
    const check = await task.check(p, h);
    trial.outcome = check.pass ? "pass" : "fail";
    trial.why += check.why;
    trial.effects = check.effects;
  } catch (e) {
    if (e instanceof Stop) { stopped = e.message; trial.why += "stopped: " + e.message; trial.step = "stopped"; }
    else trial.why += "check failed: " + (e as Error).message;
  }
  const tools = logLines().filter((l) => l.event === "tool" && l.at >= since);
  trial.toolCalls = tools.length;
  trial.toolFailures = tools.filter((t) => !t.ok).length;
  trial.typing = tools.filter((t) => t.tool === "type_focused").map((t) => t.result_code ?? (t.typing_method ?? "none") + "/" + (t.typing_verification ?? "none"));
  if (trial.outcome !== "pass") trial.step ??= trial.replies.length || FIXTURES ? "check" : "request";
  if (task.keepsClipboard && !FIXTURES && !h.clipboard().equals(clipboard)) {
    trial.why += "; the clipboard changed";
    if (trial.outcome === "pass") { trial.outcome = "fail"; trial.step = "clipboard"; }
  }
  if (FIXTURES && !stopped) { trial.why = "fixtures only; the check " + (trial.outcome === "pass" ? "already passes, so it proves nothing: " : "fails before any request, as it should: ") + trial.why; trial.outcome = "infra"; }
  trial.falseDone = trial.outcome === "fail" && saidDone(trial);
  if (human) (trial as any).cleanup = "pending";
  else await task.cleanup(p, h).catch((e) => { trial.why += "; cleanup failed: " + (e as Error).message; trial.step ??= "cleanup"; });
  if (!h.clipboard().equals(clipboard)) h.setClipboard(clipboard);
  trial.ms = Date.now() - started;
  return trial;
}

function watch(): Promise<void> {
  const child = spawn("/usr/bin/python3", ["-I", join(dirname(new URL(import.meta.url).pathname), "watch.py")], { stdio: ["ignore", "pipe", "inherit"] });
  process.on("exit", () => child.kill());
  return new Promise((resolve, reject) => {
    child.stdout.on("data", (d: Buffer) => {
      const text = d.toString();
      if (text.includes("watching")) resolve();
      if (text.includes("human")) { human = true; stopped = "a person used the Mac"; }
      if (/no-access|no-tap/.test(text)) reject(new Error("the input watcher can't run: " + text.trim()));
    });
    child.on("exit", () => reject(new Error("the input watcher stopped")));
  });
}

async function main() {
  if (process.env.REMY_EVAL_LOCKED !== "1") throw new Error("Run evals/typed.sh, which holds the desktop lock.");
  mkdirSync(OUT, { recursive: true, mode: 0o700 });
  if (has("discover")) { console.log(h.roles("Remy", 9)); return; }
  const v = version();
  if (!atLeast(v, [0, 1, 7])) throw new Error("Remy " + (v || "isn't installed") + "; the typed path needs 0.1.7 or later");
  if (!h.running("Remy")) throw new Error("Remy isn't running");
  if (!sh("pmset -g batt | head -1").includes("AC Power")) throw new Error("on battery");
  if (Number(sh("df -k " + homedir() + " | awk 'NR==2 {print $4}'")) / 1024 / 1024 < 5) throw new Error("under 5 GB free");
  if (idleSeconds() < IDLE) throw new Error("the Mac was used " + idleSeconds() + " s ago; it must be idle " + IDLE + " s");
  if (!FIXTURES && !h.count("Remy", CHAT)) throw new Error("Remy's Chat window isn't open, or REMY_CHAT_FIELD doesn't match it (run --discover)");
  await watch();
  offset = existsSync(LOG) ? statSync(LOG).size : 0;
  const previous = has("cleanup") ? JSON.parse(readFileSync(join(OUT, "results.json"), "utf8")) : undefined;
  if (previous) {
    for (const t of previous.trials as any[]) {
      if (t.cleanup !== "pending" || human) continue;
      const task = TYPED.find((x) => x.id === t.task);
      if (task) await task.cleanup(t.params, h).catch((e) => console.log("cleanup failed: " + t.task + ": " + (e as Error).message));
      t.cleanup = human ? "pending" : "done";
    }
    writeFileSync(join(OUT, "results.json"), JSON.stringify(previous, null, 1));
    return;
  }
  const tasks = TYPED.filter((t) => !only || only.includes(t.id));
  const trials: Trial[] = [];
  const save = () => {
    writeFileSync(join(OUT, "results.json"), JSON.stringify({ label: LABEL, seed: SEED, remy: v, fixturesOnly: FIXTURES, stopped, trials }, null, 1));
    writeFileSync(join(OUT, "requests.json"), JSON.stringify({ tag: TAG, requests }, null, 1));
  };
  for (let n = 1; n <= TRIALS && !stopped; n++) {
    for (const task of tasks) {
      if (stopped) break;
      const trial = await runTrial(task, n);
      trials.push(trial);
      console.log([trial.outcome.padEnd(5), task.id.padEnd(22), "#" + n, (trial.ms / 1000).toFixed(0) + "s", trial.step ?? "", trial.why].join("  "));
      save();
      if (!stopped) await pause(3000);
    }
  }
  const summary = summarise(trials.filter((t) => t.step !== "skipped"), TRIALS);
  const labels = Object.fromEntries(TYPED.map((t) => [t.id, t.label]));
  const table = "# Hands-free coverage, typed path: Remy " + v + (FIXTURES ? " (fixtures only)" : "") + "\n\nRequests typed into Remy's Chat window, each starting " + TAG +
    "; fixtures and checks from outside Remy. pass@1 " + (summary.passAt1 * 100).toFixed(0) + "% of " + summary.scored + " scored." +
    (stopped ? " Stopped: " + stopped + "." : "") + "\n\n" + actionRates(summary) + "\n\n" + coverageTable(trials, labels);
  writeFileSync(join(OUT, "table.md"), table);
  save();
  console.log("\n" + table);
}

main().catch((e) => { console.error(e.message); process.exitCode = 1; }).finally(() => process.exit());
