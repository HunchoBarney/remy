import { readFileSync } from "node:fs";
import { sha256 } from "../src/homes.ts";
import { type Budget, keysClient } from "../src/keys.ts";
import { type Answer, JUDGE_BATCH, type Judged, judgeInput, judgeMail, keepable, settle } from "../src/mail-judge.ts";
import { triage, type TriageMail } from "../src/triage.ts";

/**
 * Scores the mail judgment against a labelled set: node --experimental-transform-types evals/triage.ts [file] [--judged answers.json] [--misses] [--no-headers].
 * `--live` asks the real model through the Brain's own call, and reports what that cost; it needs REMY_KEYS_TOKEN_FILE and REMY_CACHE_EVAL_INSTALL_SHA256 for the capped eval install.
 * `--ask` prints what the judge would be sent for the emails the rules leave open; `--judged` reads its answers, by id.
 */
export interface Case { id: string; from: string; to: string | string[]; cc?: string | string[]; subject: string; text: string; hours_ago: number; labels: string[]; headers?: Record<string, string>;
  known: boolean; answered: boolean; matters: "must" | "nice" | "no"; reply: "yes" | "no" | "either"; act: string; also_ok: string[] }

const NOW = Date.parse("2026-12-15T18:00:00Z");

export function mailOf(test: Case, headers = true): TriageMail {
  const [, name, handle] = /^\s*"?(.*?)"?\s*<([^>]+)>$/.exec(test.from) ?? [, test.from, test.from];
  return { from: { name: name!, handle: handle!.toLowerCase() }, subject: test.subject, text: test.text, at: NOW - test.hours_ago * 3_600_000, labels: test.labels, known: test.known, answered: test.answered,
    headers: new Map(headers ? Object.entries(test.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]) : []) };
}

export function score(cases: Case[], judged: Record<string, Judged> = {}, headers = true) {
  const misses: string[] = [];
  const count = { mails: cases.length, needed: 0, needed_shown: 0, noise: 0, noise_shown: 0, answers: 0, answers_sure: 0, answers_unsure: 0, no_answer: 0, wrongly_asked: 0, unsure_no: 0, acts: 0, acts_right: 0, acted_wrongly: 0, quiet: 0, settled_by_rules: 0, settled_wrongly: 0 };
  for (const test of cases) {
    const mail = mailOf(test, headers);
    const first = triage(mail);
    const found = settle(first, judged[test.id]);
    const wrong: string[] = [];
    if (test.matters === "must") { count.needed++; if (found.matters) count.needed_shown++; else wrong.push("missed"); }
    if (test.matters === "no") { count.noise++; if (found.matters) { count.noise_shown++; wrong.push("noise shown"); } }
    if (test.reply === "yes") { count.answers++; if (found.reply === "yes") count.answers_sure++; else if (found.reply === "maybe") count.answers_unsure++; else wrong.push("answer missed"); }
    if (test.reply === "no") { count.no_answer++; if (found.reply === "yes") { count.wrongly_asked++; wrong.push("reply not wanted"); } else if (found.reply === "maybe") count.unsure_no++; }
    if (test.act === "none") { count.quiet++; if (found.act !== "none" && !test.also_ok.includes(found.act)) { count.acted_wrongly++; wrong.push("acted: " + found.act); } }
    else { count.acts++; if (found.act === test.act || test.also_ok.includes(found.act)) count.acts_right++; else wrong.push("act " + found.act + ", wanted " + test.act); }
    if (first.sure) { count.settled_by_rules++; if (wrong.length) count.settled_wrongly++; }
    if (wrong.length) misses.push(`${test.id}: ${wrong.join("; ")} (${found.kind}, "${found.why}")`);
  }
  return { count, misses };
}

/** Judges every email the rules leave open, as the Brain does: the same call, in the same batches. */
export async function judgeCases(cases: Case[], ask: (mails: TriageMail[]) => ReturnType<typeof judgeMail>, headers = true): Promise<Record<string, Judged>> {
  const open = cases.map((test) => ({ id: test.id, mail: mailOf(test, headers) })).filter(({ mail }) => !triage(mail).sure);
  const judged: Record<string, Judged> = {};
  for (let from = 0; from < open.length; from += JUDGE_BATCH) {
    const batch = open.slice(from, from + JUDGE_BATCH);
    const answers = await ask(batch.map(({ mail }) => mail));
    for (const [n, { id }] of batch.entries()) if (answers[n]) judged[id] = answers[n];
  }
  return judged;
}

async function live(cases: Case[], headers: boolean) {
  const file = process.env.REMY_KEYS_TOKEN_FILE;
  const token = file && readFileSync(file, "utf8").trim();
  if (!token || await sha256(token) !== process.env.REMY_CACHE_EVAL_INSTALL_SHA256) throw new Error("The live lane needs REMY_KEYS_TOKEN_FILE and REMY_CACHE_EVAL_INSTALL_SHA256 for the capped eval install.");
  let cents = 0, failed = 0;
  const budget: Budget = { check: async (held) => ({ held }), charge: (cost) => { cents += cost; } };
  const client = keysClient({ KEYS_URL: process.env.REMY_KEYS_URL ?? "https://jarvis-keys.gokayakusa.workers.dev", KEYS_TOKEN: token }, token, undefined, undefined, budget, undefined, { retry: false });
  const judged = await judgeCases(cases, (mails) => judgeMail(client, mails, "2026-12-15", AbortSignal.timeout(20_000)).catch(() => { failed++; return []; }), headers);
  const emails = Object.keys(judged).length;
  return { judged, cost: { emails, failed_batches: failed, cents: Number(cents.toFixed(3)), dollars_a_month_at_200_a_day: Number((cents / Math.max(1, emails) * 200 * 30 / 100).toFixed(2)) } };
}

if (process.argv[1]?.endsWith("evals/triage.ts")) {
  const flag = (name: string) => process.argv.includes("--" + name);
  const judgedFile = flag("judged") ? process.argv[process.argv.indexOf("--judged") + 1] : undefined;
  const file = process.argv.slice(2).find((one) => !one.startsWith("--") && one !== judgedFile) ?? new URL("./triage-cases.json", import.meta.url);
  const cases = JSON.parse(readFileSync(file, "utf8")) as Case[];
  if (flag("ask")) {
    const open = cases.filter((test) => !triage(mailOf(test, !flag("no-headers"))).sure);
    console.log(JSON.stringify(judgeInput(open.map((test) => mailOf(test))).map((one, n) => ({ ...one, n: undefined, id: open[n]!.id }))));
  } else {
    const asked = flag("live") ? await live(cases, !flag("no-headers")) : undefined;
    if (asked) console.log(JSON.stringify(asked.cost));
    const stored = judgedFile ? JSON.parse(readFileSync(judgedFile, "utf8")) as Record<string, Answer> : {};
    const kept = Object.fromEntries(cases.flatMap((test) => stored[test.id] ? [[test.id, keepable(stored[test.id]!, mailOf(test))]] : []));
    const { count, misses } = score(cases, asked?.judged ?? kept, !flag("no-headers"));
    if (flag("misses")) console.log(misses.join("\n"));
    console.log(JSON.stringify(count));
  }
}
