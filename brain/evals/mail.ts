import { readFileSync } from "node:fs";
import type OpenAI from "openai";
import { Feed } from "../src/feed.ts";
import { sha256 } from "../src/homes.ts";
import { keysClient, type Budget } from "../src/keys.ts";
import { classifyMail, classifyMailWithEvidence, MailActions, MAIL_SNIPPET_LIMIT } from "../src/mail-actions.ts";
import { researchMail } from "../src/mail-research.ts";
import { PromptCache } from "../src/prompt-cache.ts";
import { candidates } from "../src/suggest.ts";
import { memorySql } from "../test/sqlite.ts";
import { annotatedResearch, MAIL_CASES, MAIL_DAY, MAIL_NOW, MAIL_PROFILE } from "./mail-cases.ts";
import { gradeMailSources } from "./mail-source-grades.ts";

const live = process.argv.includes("--live");
const missingSources = process.argv.includes("--missing-sources");
const metadataOnly = process.argv.includes("--metadata-only");
if (live && (missingSources || metadataOnly)) throw new Error("These fixture lanes are offline only.");
const dateNotInSubject = new Set<string>(["flight", "invite", "bill"]);
let cents = 0;
let classifyCalls = 0;
let snippetCount = 0;
let researchCalls = 0;
const budget: Budget = { check: async (held) => ({ held }), charge: (cost) => { cents += cost; } };
const makeClient = async () => {
  const file = process.env.REMY_KEYS_TOKEN_FILE;
  if (!file) throw new Error("Live mail eval needs REMY_KEYS_TOKEN_FILE for the capped eval install.");
  const token = readFileSync(file, "utf8").trim();
  const fingerprint = await sha256(token);
  if (!token || fingerprint !== process.env.REMY_CACHE_EVAL_INSTALL_SHA256) throw new Error("Eval install fingerprint doesn't match.");
  const cache = new PromptCache({ PROMPT_CACHE_DIAGNOSTICS: "on" }).for(fingerprint, "mail")!;
  return keysClient({ KEYS_URL: process.env.REMY_KEYS_URL ?? "https://jarvis-keys.gokayakusa.workers.dev", KEYS_TOKEN: token },
    token, undefined, undefined, budget, { ...cache, prior: () => undefined }, { retry: false });
};
const model = {
  responses: { create: async (request: OpenAI.Responses.ResponseCreateParams) => {
    const input = String(request.input);
    if (request.tools?.some((tool) => tool.type === "web_search")) {
      const { targets } = JSON.parse(input.split("\n")[1]) as { targets: { n: number }[] };
      return annotatedResearch(targets.map(({ n }) => ({ n, intent: "travel" as const })), missingSources);
    }
    const given = JSON.parse(input.split("\n")[2]) as { n: number; subject: string; snippet?: string }[];
    return { status: "completed", output_text: JSON.stringify({ emails: given.map(({ n, subject, snippet }) => {
      const test = MAIL_CASES.find((entry) => entry.subject === subject)!;
      if (!snippet && dateNotInSubject.has(test.id)) return { n, intent: test.intent, actions: [], summary: subject, reply_expected: false, research: null };
      return { n, intent: test.intent, reply_expected: test.reply, weather: "unspecified", length: "unspecified",
        research: null, ...test.model };
    }) }) };
  } },
} as unknown as OpenAI;

const same = (actual: readonly string[], expected: readonly string[]) =>
  actual.length === expected.length && expected.every((value) => actual.includes(value));
const rows = [];
const timezone = "America/Los_Angeles";
const sql = memorySql();
const feed = new Feed(sql, () => {}, () => MAIL_NOW);
const mail = new MailActions(sql);
const flightCase = "flight";
const messages = MAIL_CASES.map((test, i) => ({
  messageId: test.id, threadId: `thread-${test.id}`, sender: test.sender, subject: test.subject,
  messageText: test.text, messageTimestamp: new Date(MAIL_NOW - (test.id === flightCase ? 8 * 86_400_000 : i * 1000)).toISOString(),
  labelIds: ["INBOX", ...(test.id === flightCase ? [] : ["UNREAD"]), ...(test.category ? [test.category] : [])],
  payload: { headers: [{ name: "From", value: test.sender }] },
}));
const run = async (tool: string, args: Record<string, unknown>) => {
  if (tool !== "GMAIL_FETCH_EMAILS") throw new Error("Unexpected Gmail tool in mail eval");
  const query = String(args.query);
  if (query.startsWith("after:")) return { messages: query.includes("subject:invitation") ? [] : messages };
  return { messages: query.includes("is:unread") ? messages.filter((message) => message.labelIds.includes("UNREAD")) : [] };
};
const account = "mail-eval-fixture";
const key = await sha256(account);
const gmail = [{ account, key, multi: false, run }];
const { items } = await feed.get(["gmail"], run, undefined, timezone, true, undefined, gmail);
if (await feed.scanMail(gmail)) throw new Error("Incomplete fixture mail scan");
const transport = live ? await makeClient() : model;
const client = {
  responses: { create: (request: OpenAI.Responses.ResponseCreateParamsNonStreaming, options?: { signal?: AbortSignal }) => {
    if (request.tools?.some((tool) => tool.type === "web_search")) {
      if (++researchCalls !== 1) throw new Error("Mail eval allows only one research request.");
    } else {
      if (++classifyCalls > 2) throw new Error("Mail eval allows only one metadata call and one evidence call.");
      const given = JSON.parse(String(request.input).split("\n")[2]) as { snippet?: string }[];
      snippetCount += given.filter((row) => row.snippet !== undefined).length;
      if (snippetCount > MAIL_SNIPPET_LIMIT || given.some((row) => (row.snippet?.length ?? 0) > 320)) throw new Error("Mail evidence cap exceeded");
    }
    return transport.responses.create(request, options);
  } },
} as unknown as OpenAI;
let researchFailure: unknown;
const evidence = { remaining: MAIL_SNIPPET_LIMIT };
const found = await mail.check(feed.newMail(gmail), MAIL_NOW, (fresh) => metadataOnly ? classifyMail(client, fresh, MAIL_DAY, AbortSignal.timeout(25_000))
  : classifyMailWithEvidence(client, fresh, MAIL_DAY, evidence, AbortSignal.timeout(25_000)), {
  profile: MAIL_PROFILE,
  lookup: async (batch, profile) => {
    try {
      return await researchMail(client, batch, profile, AbortSignal.timeout(25_000));
    } catch (error) {
      researchFailure = error;
      throw error;
    }
  },
});
if (researchFailure) throw researchFailure;

for (const test of MAIL_CASES) {
  const id = `gmail:${key}:${test.id}`;
  const oldItem = items.find((item) => item.id === id);
  const legacyOffers = candidates(oldItem ? [oldItem] : [], MAIL_NOW, timezone);
  const beforeReply = oldItem?.kind === "reply";
  const before = legacyOffers.length || beforeReply ? ["draft_reply"] : [];
  const suggestion = found.find((entry) => entry.item === id)?.suggestion;
  const after: string[] = suggestion?.mail_actions?.map((action) => action.kind) ?? [];
  if (test.intent === "travel" && suggestion?.mail_facts?.length) after.push("travel_checklist");
  if (test.intent === "informational" && suggestion?.detail) after.push("summary");
  const afterReply = Boolean(suggestion?.mail_actions?.some((action) => action.kind === "draft_reply"));
  const beforeScore = Number(same(before, test.actions)) + Number(beforeReply === test.reply);
  const afterScore = Number(same(after.filter((action) => action !== "check_in_reminder"), test.actions)) + Number(afterReply === test.reply);
  const sourceGrades = gradeMailSources(test.id, suggestion?.mail_facts);
  const checkIn = sourceGrades.verified.includes("checkIn");
  if (after.filter((action) => action === "check_in_reminder").length !== Number(checkIn)) sourceGrades.invalid.push("checkInReminder");
  const expected = checkIn ? [...test.actions, "check_in_reminder"] : test.actions;
  rows.push({ case: test.id, expected: expected.join(", "), before: before.join(", "), after: after.join(", "), reply: `${beforeReply} → ${afterReply}`, beforeScore, afterScore,
    verified: sourceGrades.verified.join(", "), fallback: sourceGrades.fallback.join(", "), invalid: sourceGrades.invalid.join(", "), sourceGrades });
}

console.table(rows.map(({ sourceGrades: _sourceGrades, ...row }) => row));
const verified = rows.reduce((n, row) => n + row.sourceGrades.verified.length, 0);
const fallback = rows.reduce((n, row) => n + row.sourceGrades.fallback.length, 0);
const sourcePossible = rows.reduce((n, row) => n + gradeMailSources(row.case).invalid.length, 0);
const expectedCards = rows.filter((row) => row.expected);
const shown = rows.filter((row) => row.after);
const relevant = shown.filter((row) => row.expected).length;
console.log(JSON.stringify({
  lane: live ? "live" : metadataOnly ? "metadata-only fixture" : missingSources ? "missing sources fixture" : "model fixture",
  messages: rows.length, before: rows.reduce((n, row) => n + row.beforeScore, 0),
  after: rows.reduce((n, row) => n + row.afterScore, 0), possible: rows.length * 2,
  cards: { shown: shown.length, relevant, expected: expectedCards.length,
    precision: shown.length ? relevant / shown.length : null, recall: expectedCards.length ? relevant / expectedCards.length : null },
  sources: { before: 0, verified, fallback, possible: sourcePossible },
  calls: classifyCalls + researchCalls, classifyCalls, snippetCount, researchCalls, cents, centsPerEmail: cents / rows.length,
}));
const flight = rows.find((row) => row.case === "flight")!.sourceGrades;
if (metadataOnly) {
  if (classifyCalls !== 1 || snippetCount !== 0 || rows.some((row) => dateNotInSubject.has(row.case) !== !row.after && row.expected)) process.exitCode = 1;
} else if (rows.some((row) => row.afterScore !== 2 || row.sourceGrades.invalid.length)
  || verified + fallback !== sourcePossible
  || (live ? !flight.verified.length : missingSources ? flight.verified.length !== 0 : verified !== sourcePossible)
  || classifyCalls !== 2 || researchCalls !== 1) process.exitCode = 1;
