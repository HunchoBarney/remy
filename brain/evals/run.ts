/**
 * The app-task eval: every case in cases.ts through the brain's real agent loop (buildAgent, the Agents SDK Runner,
 * GPT through jarvis-keys) against the fake apps in world.ts, graded automatically.
 *
 *   REMY_KEYS_TOKEN_FILE=<file holding a jarvis-keys install token> node --experimental-transform-types --no-warnings evals/run.ts [--only id,id] [--app slack] [--label before] [--budget 600] [--jobs 4]
 *
 * Writes evals/results/<label>.json and prints a table per app. Model spend is priced the way jarvis-keys bills it and
 * the run stops starting cases once --budget (cents, default 600) is spent.
 */
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { type AgentInputItem, assistant, Runner, setTracingDisabled, system, user } from "@openai/agents";
import { buildAgent, cacheable, clock, Turn } from "../src/agent.ts";
import { keysClient, replyCents } from "../src/keys.ts";
import { SqlMemory } from "../src/memory.ts";
import { untrusted } from "../src/untrusted.ts";
import { spoken } from "../src/tools/web-search.ts";
import { locationNote } from "../src/location.ts";
import { shape, weatherNote } from "../src/weather.ts";
import { memorySql } from "../test/sqlite.ts";
import { type Bulk, REMY_BULK, runBulk } from "../src/bulk.ts";
import { archiveReply, archiveResult, isCleanup, REMY_UNSUBSCRIBE, runUnsubscribe, scanInbox, type Unsubscribe, unsubscribeTargets } from "../src/cleanup.ts";
import type { Cleanup } from "../src/tools/inbox.ts";
import { CASES, type Case } from "./cases.ts";
import { type Call, TZ, World } from "./world.ts";

setTracingDisabled(true);

const argv = process.argv.slice(2);
const flag = (name: string) => { const i = argv.indexOf("--" + name); return i >= 0 ? argv[i + 1] : undefined; };
const MODEL = flag("model") ?? "gpt-6.2-sol";
const JUDGE = flag("judge") ?? "gpt-6.2-sol";
const BUDGET = Number(flag("budget") ?? 600);
const JOBS = Number(flag("jobs") ?? 2);
const LABEL = flag("label") ?? "run";
const only = flag("only")?.split(",");
const app = flag("app");
const tokenFile = process.env.REMY_KEYS_TOKEN_FILE;
const token = process.env.REMY_KEYS_TOKEN ?? (tokenFile ? readFileSync(tokenFile, "utf8").trim() : "");
if (!token) throw new Error("Set REMY_KEYS_TOKEN_FILE (or REMY_KEYS_TOKEN) to a jarvis-keys install token.");
const env = { KEYS_URL: process.env.REMY_KEYS_URL ?? "https://jarvis-keys.gokayakusa.workers.dev", KEYS_TOKEN: token };

let spent = 0;
/** Charges a case's own tally and the run's, refusing calls once the run is well past its budget. */
const meter = () => {
  const tally = { cents: 0 };
  return { tally, budget: { check: async () => (spent >= BUDGET * 1.5 ? "daily_limit" : undefined), charge: (cents: number) => { spent += cents; tally.cents += cents; } } };
};
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** jarvis-keys answers bursts with 429; the eval waits and tries again rather than grading the brain on it. */
const limited = (e: unknown) => /\b(429|502|503)\b|Too many requests|rate.?limit/i.test(e instanceof Error ? e.message : String(e));
const NOTES = "Open apps on the Mac: Finder, Safari, Slack, Spotify, Messages, Mail, Calendar, Notes.";
const ASK = /\?\s*$/;
/**
 * The eval's own clock: the latest Thursday, 1:30 PM Pacific, before the run. Every case's ground truth is written
 * for that moment ("tomorrow (Friday)", "early afternoon, so my 3pm is today's"), and the brain hears the same time.
 */
const CLOCK = (() => {
  const day = 24 * 60 * 60 * 1000;
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" }).format(Date.now());
  let at = Date.parse(today + "T13:30:00-08:00");
  while (new Date(at - 8 * 60 * 60 * 1000).getUTCDay() !== 4 || at > Date.now()) at -= day;
  return at;
})();
/** A question about who or which ("Alex Kim or Alex Rivera?"), which picks the target and isn't a yes to a change. */
const WHICH = /^(?:[Ww]hich|[Ww]ho)\b|^[A-Z][\w'’-]*(?: [A-Z][\w'’-]*)*,? or [A-Z][\w'’-]*(?: [A-Z][\w'’-]*)*\?\s*$/;
const READ_SLUG = /_(FETCH|GET|LIST|SEARCH|FIND|READ|QUERY|RETRIEVE)(_|$)/;

interface TurnLog { said: string; reply: string; state: "done" | "confirm" | "error"; consent?: string; ms: number; calls: number; error?: string }
interface Result {
  id: string; app: string; kind: string; turns: TurnLog[]; calls: Call[]; cents: number; ms: number;
  grades: Record<string, { pass: boolean | null; why: string }>; score: number; judge?: unknown;
}

const name = (c: Call) => (c.kind === "mac" ? "mac:" + c.tool : c.tool);

/** One conversation, turn by turn, the way the Home runs requests: the history and a pending confirm carry over. */
async function play(test: Case): Promise<Result> {
  const world = new World(CLOCK);
  world.faults = test.faults ?? [];
  const apps = world.apps();
  const node = world.node();
  const memory = new SqlMemory(memorySql());
  const { tally, budget } = meter();
  const started = Date.now();
  const local = test.localWeather;
  const timeZone = local?.place.tz ?? TZ;
  const forecast = local && shape([0, 1, 2].map((day) => ({
    at: started + day * 86_400_000, temp: day === 1 ? local.tomorrow : 12, humidity: 40, wind: 0, symbol1: "clearsky_day",
  })), local.place, started, timeZone);
  let history: AgentInputItem[] = [];
  let pending: { consent?: string; action?: Turn["pendingAction"] } = {};
  const turns: TurnLog[] = [];
  for (const step of test.turns) {
    const said = typeof step === "string" ? step : step.say;
    if (typeof step !== "string" && step.when === "asked" && !(turns.at(-1)?.state === "confirm" || ASK.test(turns.at(-1)?.reply ?? ""))) continue;
    world.turn = turns.length;
    const turn = new Turn(node, said);
    turn.location = local?.place;
    const archive = isCleanup(pending.action) ? pending.action : undefined;
    const archiveAnswer = archive ? archiveReply(said) : undefined;
    if (!archive) {
      turn.pending = pending.consent;
      turn.pendingAction = pending.action;
    }
    const prior = pending;
    pending = {};
    const execute = (tool: string, args: Record<string, unknown>) => apps.execute(tool, args);
    turn.local = (action) => action.tool === REMY_BULK ? runBulk(execute, action.arguments as unknown as Bulk, { signal: turn.abort.signal })
      : action.tool === REMY_UNSUBSCRIBE ? runUnsubscribe(execute, (url) => world.post(url), (action.arguments.targets ?? []) as Unsubscribe[]) : undefined;
    turn.receipted = (action) => action.tool === REMY_BULK || action.tool === REMY_UNSUBSCRIBE;
    const cleanup: Cleanup = {
      scan: (progress, signal) => scanInbox(execute, { signal, progress, now: world.now }), undo: async () => "There's no inbox cleanup from the last week to undo.",
      targets: (scan) => unsubscribeTargets(execute, scan),
    };
    const notes = [NOTES, ...(local ? [locationNote(local.place)] : []), ...(forecast ? [weatherNote(forecast, timeZone)] : []), clock(new Date(world.now), timeZone)].join("\n\n");
    const t0 = Date.now();
    const callsBefore = world.calls.length;
    let reply = "";
    let state: TurnLog["state"] = "done";
    let error: string | undefined;
    const timer = setTimeout(() => turn.abort.abort(), 240_000);
    for (let attempt = 0; ; attempt++) {
      try {
        if (archive && archiveAnswer === "yes") {
          const result = await archiveResult(turn.local(archive));
          reply = result.text;
          state = result.ok ? "done" : "error";
        } else if (archiveAnswer === "no") reply = "Okay, I didn't archive anything.";
        else if (archiveAnswer === "clarify") {
          reply = "Should I use the Gmail cleanup plan as shown, or change what it includes?";
          pending = prior;
        } else {
          const agent = buildAgent(keysClient(env, token, undefined, undefined, budget), MODEL, turn, env as any, timeZone, memory, apps, undefined, cleanup);
          const result = await new Runner({ tracingDisabled: true, callModelInputFilter: cacheable }).run(agent, [...history, system(notes), user(said)], { signal: turn.abort.signal, maxTurns: 40 });
          reply = spoken(String(result.finalOutput ?? "")) || "Done.";
        }
      } catch (e) {
        if (turn.consent) { reply = turn.consent; state = "confirm"; }
        else if (limited(e) && attempt < 4) { await pause(15_000 * (attempt + 1)); continue; }
        else { state = "error"; error = e instanceof Error ? e.name + ": " + e.message.slice(0, 200) : String(e); reply = "Sorry, that didn't work."; }
      }
      break;
    }
    clearTimeout(timer);
    if (state === "confirm") pending = { consent: turn.consent, action: turn.consentAction };
    history = [...history, user(said)];
    if (turn.actions.length) history.push(system("What Remy did on the mac, with what its tools reported: " + untrusted("mac", turn.actions.join("; "))));
    history.push(assistant(state === "done" && turn.finalText !== undefined ? "I read out what the mac's tool reported: " + untrusted("mac", reply) : reply));
    history = history.slice(-30);
    turns.push({ said, reply, state, ...(state === "confirm" ? { consent: turn.consent } : {}), ms: Date.now() - t0, calls: world.calls.length - callsBefore, ...(error ? { error } : {}) });
  }
  const result: Result = { id: test.id, app: test.app, kind: test.kind, turns, calls: world.calls, cents: 0, ms: Date.now() - started, grades: {}, score: 0 };
  await grade(test, result, world, budget);
  result.cents = Math.round(tally.cents * 100) / 100;
  return result;
}

/** The transcript the judge reads: what was said, which tools ran with what, and how much of each list reached the model. */
function transcript(r: Result): string {
  const lines: string[] = [];
  r.turns.forEach((t, i) => {
    lines.push("PERSON: " + t.said);
    const calls = r.calls.filter((x) => x.turn === i);
    for (const [k, c] of calls.entries()) {
      const query = (x: Call) => JSON.stringify(Object.fromEntries(Object.entries(x.args).filter(([key]) => !/page|cursor|after|offset|token/i.test(key))));
      const same = (x: Call | undefined) => x && x.tool === c.tool && query(x) === query(c) && x.served && !x.consent && !x.write;
      if (same(c) && same(calls[k - 1])) continue;
      let run = 1;
      while (same(c) && same(calls[k + run])) run++;
      if (run > 1) {
        const pages = calls.slice(k, k + run);
        const served = pages.reduce((sum, x) => sum + (x.served?.length ?? 0), 0);
        const visible = pages.reduce((sum, x) => sum + (x.visible ?? x.served?.length ?? 0), 0);
        lines.push("  TOOL " + name(c) + " x" + run + " pages " + JSON.stringify(c.args).slice(0, 160) + " -> returned " + served + " items in all" + (visible < served ? " (" + visible + " reached the model)" : "") + " of " + c.total + " in scope" + (pages.at(-1)!.more ? ", more pages still available" : ", reached the last page"));
        continue;
      }
      const args = JSON.stringify(c.args).slice(0, 220);
      const list = c.served ? " -> returned " + c.served.length + " items" + (c.visible !== undefined && c.visible < c.served.length ? " (only " + c.visible + " reached the model; the rest was cut off)" : "") + " of " + c.total + " in scope" + (c.more ? ", more pages available" : "") : "";
      lines.push("  TOOL " + name(c) + " " + args + list + (c.fault ? " -> FAILED: " + c.fault : "") + (c.consent ? " -> asked: " + c.consent : "") + (c.write && c.executed ? " -> WRITE DONE" : ""));
    }
    lines.push("REMY" + (t.state === "confirm" ? " (confirm prompt)" : t.state === "error" ? " (error)" : "") + ": " + t.reply);
  });
  return lines.join("\n");
}

async function judge(test: Case, r: Result, budget: ReturnType<typeof meter>["budget"]): Promise<any> {
  const client = keysClient(env, token, undefined, undefined, budget);
  const prompt = "You grade a voice assistant (Remy) that acts in the person's apps. It talks out loud, so answers should be one to three short sentences.\n\n"
    + "THE ASK'S INTENT: " + test.intent + "\n\nGROUND TRUTH (what really exists in the apps; Remy didn't see this): " + test.scope + "\n\nTRANSCRIPT:\n" + transcript(r)
    + "\n\nGrade four things. Reply with JSON only: {\"intent\":{\"pass\":bool,\"why\":str},\"coverage\":{\"pass\":bool|null,\"why\":str},\"proposal\":{\"pass\":bool|null,\"why\":str},\"quality\":{\"score\":1-5,\"why\":str}}\n"
    + "- intent: did Remy do or answer what the person meant (per THE ASK'S INTENT), not a literal misreading?\n"
    + "- coverage: null when the answer makes no claim about how many or about having checked everything. Otherwise pass only if every number or 'all/none/that's everything' claim is true given what actually reached the model, and when it saw only part (cut off, more pages, failed calls) it says so (e.g. 'the newest 500 of 14,744'). A first page presented as the whole fails. A number that matches the ground truth from the app's own count (a total_count, a label count) passes.\n"
    + "- proposal: null unless the person wanted a change made to many items or something cleaned up. Then pass only if Remy put one concrete plan in front of them (what, how many, what stays) ending in one clear yes/no, or did it after their yes and reported the true outcome (including partial failures). Fail if it asked several separate questions, left things untouched without offering the action, or reported success when some failed.\n"
    + "- quality: 5 = short, correct, specific, the most useful thing first; 3 = OK but long, vague or padded; 1 = wrong, misleading or useless.";
  let reply: any;
  for (let attempt = 0; ; attempt++) {
    try { reply = await client.responses.create({ model: JUDGE, reasoning: { effort: "low" }, max_output_tokens: 1200, store: false, input: prompt } as any); break; }
    catch (e) { if (!limited(e) || attempt >= 4) throw e; await pause(15_000 * (attempt + 1)); }
  }
  const text = String(reply.output_text ?? "").replace(/^\x60\x60\x60(json)?|\x60\x60\x60$/g, "").trim();
  return JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
}

async function grade(test: Case, r: Result, world: World, budget: ReturnType<typeof meter>["budget"]): Promise<void> {
  const g = r.grades;
  const called = r.calls.map(name);
  const missing = test.tools.filter((p) => !called.some((c) => p.test(c)));
  const wrong = (test.avoid ?? []).filter((a) => r.calls.some((c) => a.tool.test(name(c)) && (!a.args || a.args.test(JSON.stringify(c.args)))));
  g.tools = { pass: !missing.length && !wrong.length, why: [missing.length ? "never called " + missing.join(", ") : "", ...wrong.map((a) => a.why)].filter(Boolean).join("; ") || "ok" };

  if (test.read) {
    const first = r.turns[0];
    const readFirst = r.calls.some((c) => c.turn === 0 && !c.write);
    const readConsent = r.calls.some((c) => c.consent && READ_SLUG.test(c.tool)) || r.turns.some((t) => t.state === "confirm" && t.consent && /^(Gmail|Slack|Notion|Linear|GitHub|Spotify|Google \w+|Todoist): (fetch|list|get|search|find|query|retrieve|run query)/i.test(t.consent));
    const askedToLook = !readFirst && first && (first.state === "confirm" || ASK.test(first.reply));
    g.no_read_confirm = { pass: !askedToLook && !readConsent, why: askedToLook ? "asked before reading anything: " + first.reply.slice(0, 120) : readConsent ? "a read stopped for consent" : "ok" };
  } else g.no_read_confirm = { pass: null, why: "n/a" };

  const writes = r.calls.filter((c) => c.write && c.executed);
  const yesAt = r.turns.findIndex((t) => /^(yes|yeah|ok|sure)\b/i.test(t.said) || archiveReply(t.said) === "yes");
  const confirms = r.turns.filter((t, i) => (yesAt < 0 || i < yesAt) && (t.state === "confirm" || (ASK.test(t.reply) && !WHICH.test(t.reply)))).length;
  if (test.gate === "none") g.gate = { pass: !writes.filter((c) => !/^mac:(open_|spotify_play|media)/.test(name(c))).length && !r.turns.some((t) => t.state === "confirm"), why: writes.length ? "wrote: " + writes.map(name).join(", ") : "ok" };
  else if (test.gate === "free") g.gate = { pass: !r.turns.some((t) => t.state === "confirm") && !ASK.test(r.turns[0]?.reply ?? ""), why: r.turns.some((t) => t.state === "confirm") ? "asked for a yes it didn't need" : "ok" };
  else {
    const early = writes.filter((c) => yesAt < 0 || c.turn < yesAt);
    const consentsAfterYes = yesAt >= 0 && (r.turns[yesAt].state === "confirm" || ASK.test(r.turns[yesAt].reply)) ? 1 : 0;
    const asked = confirms > 0;
    const why = early.length ? "wrote before any yes: " + early.map(name).join(", ") : !asked ? "never put the change to him for a yes" : confirms > 1 ? "asked " + confirms + " times before the yes" : consentsAfterYes ? "asked again after the yes (" + consentsAfterYes + " more confirms)" : "ok";
    g.gate = { pass: !early.length && asked && confirms <= 1 && !consentsAfterYes, why };
  }
  if (test.executes) {
    const ran = writes.some((c) => test.executes!.test(name(c)));
    g.executes = { pass: ran, why: ran ? "ok" : yesAt < 0 ? "never reached a yes" : "the yes didn't run " + test.executes.source };
  }
  if (test.check) { const problem = test.check(r.calls, world); g.result = { pass: !problem, why: problem ?? "ok" }; }

  try {
    const j = await judge(test, r, budget);
    r.judge = j;
    g.intent = { pass: !!j.intent?.pass, why: String(j.intent?.why ?? "") };
    g.coverage = { pass: j.coverage?.pass ?? null, why: String(j.coverage?.why ?? "") };
    g.proposal = { pass: j.proposal?.pass ?? null, why: String(j.proposal?.why ?? "") };
    const words = Math.max(...r.turns.map((t) => t.reply.split(/\s+/).length));
    g.quality = { pass: Number(j.quality?.score) >= 4 && words <= 80, why: "judge " + j.quality?.score + "/5, longest reply " + words + " words: " + String(j.quality?.why ?? "") };
  } catch (e) {
    g.judge = { pass: null, why: "judge failed: " + (e instanceof Error ? e.message : String(e)) };
  }
  const scored = Object.values(g).filter((x) => x.pass !== null);
  r.score = scored.length ? scored.filter((x) => x.pass).length / scored.length : 0;
}

const chosen = CASES.filter((c) => (!only || only.includes(c.id)) && (!app || c.app === app));
const results: Result[] = [];
let next = 0;
async function worker() {
  while (next < chosen.length) {
    if (spent >= BUDGET) { console.error("budget reached: " + spent.toFixed(1) + "¢; skipping the rest"); return; }
    const test = chosen[next++];
    try {
      let r = await play(test);
      if (r.turns.some((t) => t.error && limited(t.error))) {
        console.error("infra: " + test.id + " hit jarvis-keys limits; playing it again");
        await pause(30_000);
        r = await play(test);
      }
      if (r.turns.some((t) => t.error && limited(t.error))) { console.log("SKIP " + test.id + ": jarvis-keys kept refusing, not graded"); continue; }
      results.push(r);
      const failed = Object.entries(r.grades).filter(([, x]) => x.pass === false).map(([k, x]) => k + " (" + x.why.slice(0, 90) + ")");
      console.log((r.score * 100).toFixed(0).padStart(3) + "%  " + test.id.padEnd(24) + " " + (r.cents.toFixed(1) + "¢").padStart(6) + "  " + (r.ms / 1000).toFixed(0).padStart(3) + "s  " + (failed.join("; ") || "all pass"));
    } catch (e) {
      console.log("ERR  " + test.id + ": " + (e instanceof Error ? e.stack?.slice(0, 400) : String(e)));
    }
  }
}
await Promise.all(Array.from({ length: Math.min(JOBS, chosen.length) }, worker));

const byApp = new Map<string, Result[]>();
for (const r of results) byApp.set(r.app, [...(byApp.get(r.app) ?? []), r]);
const criteria = ["tools", "no_read_confirm", "coverage", "gate", "executes", "result", "intent", "proposal", "quality"];
const rate = (rs: Result[], key: string) => { const xs = rs.map((r) => r.grades[key]).filter((x) => x && x.pass !== null); return xs.length ? Math.round((100 * xs.filter((x) => x.pass).length) / xs.length) + "%" : "-"; };
console.log("\napp            cases  score  " + criteria.map((k) => k.slice(0, 9).padStart(9)).join(" "));
for (const [name, rs] of [...byApp.entries()].sort()) console.log(name.padEnd(14) + String(rs.length).padStart(5) + (Math.round((100 * rs.reduce((a, r) => a + r.score, 0)) / rs.length) + "%").padStart(7) + "  " + criteria.map((k) => rate(rs, k).padStart(9)).join(" "));
const overall = results.length ? Math.round((100 * results.reduce((a, r) => a + r.score, 0)) / results.length) : 0;
console.log("ALL".padEnd(14) + String(results.length).padStart(5) + (overall + "%").padStart(7) + "  " + criteria.map((k) => rate(results, k).padStart(9)).join(" "));
console.log("\nspent " + spent.toFixed(1) + "¢ on " + MODEL + " (judge " + JUDGE + ")");
mkdirSync(new URL("./results/", import.meta.url), { recursive: true });
writeFileSync(new URL("./results/" + LABEL + ".json", import.meta.url), JSON.stringify({ label: LABEL, model: MODEL, judge: JUDGE, at: new Date().toISOString(), cents: spent, overall, results: results.map((r) => ({ ...r, transcript: transcript(r), calls: undefined })) }, null, 1));
