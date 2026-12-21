import { readFileSync } from "node:fs";
import type OpenAI from "openai";
import { localDay } from "../src/calendar.ts";
import { Feed } from "../src/feed.ts";
import { sha256 } from "../src/homes.ts";
import { keysClient, type Budget } from "../src/keys.ts";
import { classifyMail, MailActions } from "../src/mail-actions.ts";
import type { MailSource } from "../src/mail-source.ts";
import { candidates } from "../src/suggest.ts";
import { memorySql } from "../test/sqlite.ts";
import { MAIL_CASES, MAIL_DAY, MAIL_NOW } from "./mail-cases.ts";

const live = process.argv.includes("--live");
const missingSources = process.argv.includes("--missing-sources");
const metadataOnly = process.argv.includes("--metadata-only");
const app = process.argv.includes("--outlook") ? "outlook" : "gmail";
if (live && (missingSources || metadataOnly || app === "outlook")) throw new Error("These fixture lanes are offline only.");
const dateNotInSubject = new Set<string>(["flight", "invite", "bill"]);
let cents = 0;
let classifyCalls = 0;
const budget: Budget = { check: async (held) => ({ held }), charge: (cost) => { cents += cost; } };
const makeClient = async () => {
  const file = process.env.REMY_KEYS_TOKEN_FILE;
  if (!file) throw new Error("Live mail eval needs REMY_KEYS_TOKEN_FILE for the capped eval install.");
  const token = readFileSync(file, "utf8").trim();
  const fingerprint = await sha256(token);
  if (!token || fingerprint !== process.env.REMY_CACHE_EVAL_INSTALL_SHA256) throw new Error("Eval install fingerprint doesn't match.");
  return keysClient({ KEYS_URL: process.env.REMY_KEYS_URL ?? "https://jarvis-keys.gokayakusa.workers.dev", KEYS_TOKEN: token },
    token, undefined, undefined, budget, undefined, { retry: false });
};
const model = {
  responses: { create: async (request: OpenAI.Responses.ResponseCreateParams) => {
    const input = String(request.input);
    const given = JSON.parse(input.split("\n")[2]) as { n: number; subject: string }[];
    return { status: "completed", output_text: JSON.stringify({ emails: given.map(({ n, subject }) => {
      const test = MAIL_CASES.find((entry) => entry.subject === subject)!;
      if (dateNotInSubject.has(test.id)) return { n, intent: test.intent, actions: [], summary: subject, reply_expected: false, research: null };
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
  if (app === "outlook") {
    if (tool !== "OUTLOOK_LIST_MESSAGES") throw new Error("Unexpected Outlook tool in mail eval");
    return { value: args.folder === "inbox" && !String(args.filter).includes("flag/flagStatus") ? messages.map((message) => {
      const [, name, address] = /^(.*?) <([^>]+)>$/.exec(message.sender)!;
      return { id: message.messageId, conversationId: message.threadId, from: { emailAddress: { name, address } },
        isRead: !message.labelIds.includes("UNREAD"), subject: message.subject, bodyPreview: message.messageText.slice(0, 255),
        receivedDateTime: message.messageTimestamp, webLink: `https://outlook.live.com/mail/0/inbox/id/${message.messageId}` };
    }) : [] };
  }
  if (tool !== "GMAIL_FETCH_EMAILS") throw new Error("Unexpected Gmail tool in mail eval");
  const query = String(args.query);
  if (query.startsWith("after:")) return { messages: query.includes("subject:invitation") ? [] : messages };
  return { messages: query.includes("is:unread") ? messages.filter((message) => message.labelIds.includes("UNREAD")) : [] };
};
const account = "mail-eval-fixture";
const key = await sha256(account);
const sources: MailSource[] = [{ app, account, key, multi: false, run }];
const { items } = await feed.get([app], run, undefined, timezone, true, undefined, sources);
if (await feed.scanMail(sources)) throw new Error("Incomplete fixture mail scan");
const legacy = feed.newMail(sources, true);
const allowedSubjects = new Set(legacy.map(({ subject }) => subject));
const widened = feed.newMail(sources);
const transport = live ? await makeClient() : model;
const client = {
  responses: { create: (request: OpenAI.Responses.ResponseCreateParamsNonStreaming, options?: { signal?: AbortSignal }) => {
    if (request.tools?.length || ++classifyCalls > 1) throw new Error("Mail eval allows only one metadata classification.");
    const given = JSON.parse(String(request.input).split("\n")[2]) as { subject: string; text?: string; snippet?: string }[];
    if (given.some((row) => row.text !== undefined || row.snippet !== undefined || (!metadataOnly && !allowedSubjects.has(row.subject)))) {
      throw new Error("Mail classifier crossed its allowed fixture cohort");
    }
    return transport.responses.create(request, options);
  } },
} as unknown as OpenAI;
await mail.check(metadataOnly ? widened : legacy, MAIL_NOW, (fresh) => classifyMail(client, fresh, MAIL_DAY, AbortSignal.timeout(25_000)));
const found = metadataOnly ? mail.candidates(widened, MAIL_NOW) : [
  ...mail.candidates(widened, MAIL_NOW, {}, { timeZone: timezone, localOnly: true }),
  ...mail.candidates(legacy, MAIL_NOW, {}, { timeZone: timezone }),
];

const { updates, no_reply } = mail.updates(legacy, MAIL_NOW, timezone);
for (const test of MAIL_CASES) {
  const id = `${app}:${key}:${test.id}`;
  const oldItem = items.find((item) => item.id === id);
  const legacyOffers = candidates(oldItem ? [oldItem] : [], MAIL_NOW, timezone);
  const beforeReply = oldItem?.kind === "reply";
  const before = legacyOffers.length || beforeReply ? ["draft_reply"] : [];
  const suggestion = found.find((entry) => entry.item === id)?.suggestion;
  const after: string[] = suggestion?.mail_actions?.map((action) => action.kind) ?? [];
  const card = suggestion?.card;
  if (card) for (const step of card.steps) {
    const reminder = card.type === "bill" && step.checked && step.kind === "task" && step.task?.due
      && localDay(step.task.due, timezone) === "2026-12-16" && localDay(card.ends_at, timezone) === "2026-12-18";
    after.push(reminder ? "reminder" : `unexpected ${step.kind}`);
  }
  const afterReply = after.includes("draft_reply");
  const replyExpected = oldItem?.kind === "reply" && oldItem.reply_expected !== false && mail.get(id, oldItem.at)?.reply_expected === true;
  const expected = test.actions.filter((action) => action !== "travel_checklist");
  const beforeScore = Number(same(before, expected)) + Number(beforeReply === test.reply);
  const needsSummary = test.id === "informational" && app === "gmail" && !metadataOnly;
  const summary = needsSummary && no_reply.length === 1 && no_reply[0] === id && updates.length === 1
    && (live ? !!updates[0].trim() : updates[0] === test.model.summary);
  const offered = same(after, expected) && (!needsSummary || (summary && !suggestion))
    && (test.id !== "bill" || metadataOnly || card?.type === "bill");
  const afterScore = Number(offered) + Number(afterReply === test.reply && (app !== "gmail" || replyExpected === test.reply));
  rows.push({ case: test.id, expected: expected.join(", "), before: before.join(", "), after: after.join(", "), reply: `${beforeReply} → ${afterReply}`, beforeScore, afterScore,
    summary, sourced: suggestion?.source?.[0]?.app === app && !!suggestion.source[0].url });
}

console.table(rows);
const expectedCards = rows.filter((row) => row.expected);
const shown = rows.filter((row) => row.after);
const relevant = shown.filter((row) => row.expected).length;
console.log(JSON.stringify({
  provider: app, lane: live ? "live model on synthetic cohort" : metadataOnly ? "metadata-only fixture" : "local window fixture",
  messages: rows.length, before: rows.reduce((n, row) => n + row.beforeScore, 0),
  after: rows.reduce((n, row) => n + row.afterScore, 0), possible: rows.length * 2,
  cards: { shown: shown.length, relevant, expected: expectedCards.length,
    precision: shown.length ? relevant / shown.length : null, recall: expectedCards.length ? relevant / expectedCards.length : null },
  sourced: shown.filter((row) => row.sourced).length, classifyCalls, snippetCount: 0, researchCalls: 0, cents,
}));
if (metadataOnly) {
  if (classifyCalls !== 1 || rows.some((row) => row.expected && (dateNotInSubject.has(row.case) === Boolean(row.after)))) process.exitCode = 1;
} else if (rows.some((row) => row.afterScore !== 2 || (row.after && !row.sourced)) || classifyCalls !== 1) process.exitCode = 1;
