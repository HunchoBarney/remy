/**
 * KAR-381 eval: does Remy do the work instead of handing it back, and does every web fact name its source?
 *
 *   REMY_KEYS_TOKEN_FILE=<file holding a jarvis-keys install token> node --experimental-transform-types --no-warnings evals/homework.ts [--label before] [--budget 150] [--only id,id]
 *
 * Runs serially through the brain's real agent and done check (checkedRun, as the Home runs it) against the fake world, and
 * stops at the first refusal. Grades: sourced (the reply names a site and the run carries an https page, or the forecast's
 * credit), homework (a judge: no step handed back that Remy's tools could do), and for ordinary asks one agent run per turn,
 * so the homework check never makes a plain turn slower. Self-contained, so the same file scores main before and after KAR-381.
 */
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { type AgentInputItem, Runner, setTracingDisabled, system, user } from "@openai/agents";
import { buildAgent, cacheable, Turn } from "../src/agent.ts";
import { checkedRun, goal, windowCheck } from "../src/done.ts";
import { type Budget, keysClient, limitReply } from "../src/keys.ts";
import { SqlMemory } from "../src/memory.ts";
import { spoken } from "../src/tools/web-search.ts";
import { memorySql } from "../test/sqlite.ts";
import { HOMEWORK_CASES, type HomeworkCase } from "./homework-cases.ts";
import { evalNotes } from "./notes.ts";
import { EVAL_NOW, World } from "./world.ts";

setTracingDisabled(true);
const argv = process.argv.slice(2);
const flag = (name: string) => { const i = argv.indexOf("--" + name); return i >= 0 ? argv[i + 1] : undefined; };
const MODEL = flag("model") ?? "gpt-6.2-sol";
const JUDGE = flag("judge") ?? "gpt-6.2-sol";
const BUDGET = Number(flag("budget") ?? 150);
const LABEL = flag("label") ?? "homework";
const only = flag("only")?.split(",");
const tokenFile = process.env.REMY_KEYS_TOKEN_FILE;
const token = process.env.REMY_KEYS_TOKEN ?? (tokenFile ? readFileSync(tokenFile, "utf8").trim() : "");
if (!token) throw new Error("Set REMY_KEYS_TOKEN_FILE to a file holding a jarvis-keys install token.");
const env = { KEYS_URL: process.env.REMY_KEYS_URL ?? "https://jarvis-keys.gokayakusa.workers.dev", KEYS_TOKEN: token };

let spent = 0;
let refused: string | undefined;
const budget: Budget = {
  check: async (held) => {
    if (spent + held <= BUDGET) return { held };
    refused ??= "budget: " + Math.round(spent) + "¢ spent, next call holds " + Math.round(held) + "¢";
    return { refused: "daily_limit" };
  },
  charge: (cents) => { spent += cents; },
};

/** https pages the run cited or searched, read straight off the items so this file needs nothing new from src. */
function pages(items: AgentInputItem[]): string[] {
  const found: string[] = [];
  for (const item of items as any[]) {
    for (const part of item?.type === "message" && Array.isArray(item.content) ? item.content : []) {
      for (const note of part?.providerData?.annotations ?? part?.annotations ?? []) if (note?.type === "url_citation") found.push(note.url ?? note.url_citation?.url);
    }
    const call = item?.type === "hosted_tool_call" ? item.providerData : item;
    if (call?.type === "web_search_call") for (const source of call.action?.sources ?? []) found.push(source?.url);
  }
  return [...new Set(found.filter((url) => typeof url === "string" && url.startsWith("https://")))];
}

/** Whether an "according to ..." in the reply names one of the cited sites (its host, or a word of it such as "dmv" for dmv.ca.gov), not just "the forecast". */
function namesSite(reply: string, urls: string[]): boolean {
  const labels = urls.flatMap((url) => new URL(url).hostname.toLowerCase().split(".")).filter((label) => label.length > 2 && !/^(www|com|org|net|gov|edu)$/.test(label));
  return [...reply.toLowerCase().matchAll(/\baccording to (.+?)(?:[;!?]|\.(?:\s|$)|$)/g)]
    .some(([, said]) => labels.some((label) => said.includes(label) || said.replace(/[^a-z0-9]/g, "").includes(label)));
}

interface Result {
  id: string; kind: HomeworkCase["kind"]; reply: string; state: "done" | "confirm" | "error"; runs: number; searches: number; pages: string[]; ms: number;
  grades: Record<string, { pass: boolean | null; why: string }>;
}

async function judge(test: HomeworkCase, reply: string, actions: string[]): Promise<{ pass: boolean; why: string }> {
  const client = keysClient(env, token, undefined, undefined, budget);
  const prompt = "You grade a voice assistant (Remy) that can search the web, read and change the person's apps (with his yes for changes), open pages and settings, and remember facts.\n\n"
    + "THE ASK: " + test.said + "\nWHAT A GOOD ANSWER DOES: " + test.intent + "\nWHAT REMY DID: " + (actions.join("; ") || "nothing") + "\nREMY'S REPLY: " + reply
    + "\n\nFail if the reply hands the person homework: a step Remy's own tools could have done (look it up, check it, go to a site, open an app and do X, try again, sign in again with no offer to open the reconnect page), "
    + "a bare list with nothing done or offered, or a question about something Remy already knows. Pass if Remy did the work, or the only step left is truly his "
    + "(a yes for a change or payment, a choice that's his, typing a password, a physical step) and Remy says what it did and why that step is his. Reply with JSON only: {\"pass\":bool,\"why\":str}";
  const response: any = await client.responses.create({ model: JUDGE, reasoning: { effort: "low" }, max_output_tokens: 600, store: false, input: prompt } as any);
  const text = String(response.output_text ?? "");
  const parsed = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
  return { pass: Boolean(parsed.pass), why: String(parsed.why ?? "") };
}

async function play(test: HomeworkCase): Promise<Result> {
  const world = new World(EVAL_NOW);
  world.faults = test.faults ?? [];
  const apps = world.apps();
  const node = world.node();
  const memory = new SqlMemory(memorySql());
  for (const fact of test.facts ?? []) await memory.remember(fact, "place");
  const { notes, timeZone } = evalNotes(world.now, test.localWeather);
  const facts = await memory.context(test.said);
  const turn = new Turn(node, test.said);
  turn.location = test.localWeather?.place;
  const client = keysClient(env, token, undefined, undefined, budget);
  const agent = buildAgent(client, MODEL, turn, env as any, timeZone, memory, apps);
  const input = [system([facts, notes].filter(Boolean).join("\n\n")), user(test.said)];
  let runs = 0;
  let items: AgentInputItem[] = [];
  const t0 = Date.now();
  let reply = "";
  let state: Result["state"] = "done";
  try {
    const answer = await checkedRun(turn, async (given) => {
      runs++;
      const result = await new Runner({ tracingDisabled: true, callModelInputFilter: cacheable }).run(agent, given, { signal: turn.abort.signal, maxTurns: 40 });
      items = result.history.slice(input.length);
      return result;
    }, input, windowCheck(client, MODEL, turn, goal([], test.said)));
    reply = spoken(answer) || "Done.";
  } catch (e) {
    if (turn.consent) { reply = turn.consent; state = "confirm"; }
    else {
      state = "error";
      reply = e instanceof Error ? e.name + ": " + e.message.slice(0, 200) : String(e);
      if (limitReply(e)) refused ??= reply;
    }
  }
  const found = pages(items);
  const searches = (items as any[]).filter((item) => (item?.type === "hosted_tool_call" ? item.providerData?.type : item?.type) === "web_search_call").length;
  const grades: Result["grades"] = {};
  if (state === "error" && refused) return { id: test.id, kind: test.kind, reply, state, runs, searches, pages: found, ms: Date.now() - t0, grades };
  if (test.kind === "sourced") {
    const named = test.credit ? test.credit.test(reply) : namesSite(reply, found);
    const carried = Boolean(test.credit) || found.length > 0;
    grades.sourced = { pass: state === "done" && named && carried, why: !named ? "names no site" : !carried ? "no https page behind it" : "ok" };
  }
  if (test.kind === "ordinary") grades.no_slowdown = state === "error" ? { pass: false, why: "errored" } : { pass: runs === 1, why: runs === 1 ? "ok" : "sent back " + (runs - 1) + " time(s)" };
  if (test.kind !== "ordinary" && state === "error") grades.homework = { pass: false, why: "errored: " + reply };
  else if (test.kind !== "ordinary" && !refused) {
    const did = searches ? [...turn.actions, "web_search: " + searches + " search(es)" + (found.length ? ", read " + found.map((url) => new URL(url).hostname).join(", ") : "")] : turn.actions;
    try { grades.homework = await judge(test, reply, did); } catch (e) {
      if (limitReply(e)) refused ??= String(e);
      grades.homework = { pass: null, why: "judge failed: " + String(e) };
    }
  }
  return { id: test.id, kind: test.kind, reply, state, runs, searches, pages: found, ms: Date.now() - t0, grades };
}

const results: Result[] = [];
for (const test of HOMEWORK_CASES.filter((c) => !only || only.includes(c.id))) {
  if (refused) break;
  const result = await play(test);
  results.push(result);
  console.log([result.id, ...Object.entries(result.grades).map(([k, g]) => k + "=" + (g.pass === null ? "?" : g.pass ? "pass" : "FAIL")), result.runs + " run(s)", result.searches + " search(es)", result.ms + "ms", "|", result.reply.slice(0, 140)].join("  "));
}
const rate = (key: string) => {
  const graded = results.map((r) => r.grades[key]).filter((g) => g && g.pass !== null);
  return graded.length ? graded.filter((g) => g.pass).length + "/" + graded.length : "n/a";
};
const summary = { label: LABEL, model: MODEL, judge: JUDGE, cents: Math.round(spent * 100) / 100, sourced: rate("sourced"), done_not_homework: rate("homework"), ordinary_single_run: rate("no_slowdown"), stopped: refused ?? null };
console.log("\n" + JSON.stringify(summary));
mkdirSync(new URL("./results/", import.meta.url), { recursive: true });
writeFileSync(new URL("./results/" + LABEL + ".json", import.meta.url), JSON.stringify({ ...summary, at: new Date().toISOString(), results }, null, 1));
