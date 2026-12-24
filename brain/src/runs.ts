import { withoutDevice } from "./devices.ts";
import type { CallStop } from "./phone/store.ts";
import { OWNER_AGENTS, type Plan, PLANS } from "./plans.ts";
import type { Where } from "./tools/apps.ts";

/**
 * Several agent runs at once in one home. A run is one request the brain is working on: it has an id (the
 * request's), a short label the person can call it by ("the desk one") and a colour slot, which the Mac turns
 * into that run's agent cursor colour and Home into its card colour. How many may run together comes from the
 * home's tier.
 */

export type Tier = Plan | "owner";

/** Agents at once per tier (src/plans.ts): one cursor colour each, so never more than the palette (SLOTS). RUN_LIMITS overrides them. */
export const DEFAULT_LIMITS: Record<Tier, number> = {
  trial: PLANS.trial.agents, standard: PLANS.standard.agents, pro: PLANS.pro.agents, max: PLANS.max.agents, owner: OWNER_AGENTS,
};

/** Cursor colours: slot n is the nth colour on the Mac and in Home. */
export const SLOTS = 8;

/** The concurrency limit for `tier`, from RUN_LIMITS (JSON such as {"standard":4}) over the defaults, between 1 and SLOTS. */
export function runLimit(tier: Tier, configured?: string): number {
  let limits: Partial<Record<Tier, unknown>> = {};
  try { limits = configured ? JSON.parse(configured) : {}; } catch {}
  const limit = Math.floor(Number(limits?.[tier] ?? DEFAULT_LIMITS[tier]));
  return Number.isFinite(limit) ? Math.min(Math.max(limit, 1), SLOTS) : DEFAULT_LIMITS[tier];
}

/** The lowest colour slot no running run holds, below `limit`; undefined when all are taken. */
export function freeSlot(taken: Iterable<number>, limit: number): number | undefined {
  const used = new Set(taken);
  for (let slot = 0; slot < Math.min(limit, SLOTS); slot++) if (!used.has(slot)) return slot;
  return undefined;
}

const REQUEST_PREFIX = /^(?:(?:hey remy|remy|please|(?:can|could|would|will) you|i (?:want|need) you to)[,\s]+)+/i;
const CLAUSE_END = /[,;:!?“"—–]|\.(?=\s)|\s-\s/;
const DELEGATE = /^(?:(?:ask|have|get|let|use|run)\s+(?:(?:an?|the|another|new|one|two|\d+)\s+)*(?:(?:ai|background)\s+)?agents?\s+[^.?!\s]|(?:start|launch|spin up)\s+(?:(?:an?|the|another|new)\s+)*(?:(?:ai|background)\s+)?agents?\b|(?:delegate|hand off)\b[^.?!]*\bto\s+(?:(?:an?|the|another)\s+)?agents?\b)/i;
const BACKGROUND = /^(?:in the background[,:]\s+|(?:do|run|handle|work on|find|look up|research|compare|search|book|draft|check)\b[^.?!]*\bin the background[.?!\s]*$)/i;
const BACKGROUND_QUESTION = /^(?:check|find out|look up|research)\s+(?:how|what|which|whether|if|why)\b[^,.;?!]*\b(?:runs?|running|works?|working)\s+in the background[.?!\s]*$/i;

export function isHandoff(text: string): boolean {
  const request = text.trim().replace(REQUEST_PREFIX, "");
  return DELEGATE.test(request) || (BACKGROUND.test(request) && !BACKGROUND_QUESTION.test(request));
}

const FILLER = new Set(("hey remy hi hello ok okay so please can could would will you u i me my we our us let lets let's want need like have has "
  + "go and then also just now quickly real quick a an the some this that these those it its to for of on in at by with from "
  + "agent agents background up out back into over about around using via another new other one").split(" "));
const VERBS = new Set(("find look search book reserve order buy get grab open check make write draft compose send reply answer play put "
  + "add create set start research compare fill plan schedule read show tell help do clean sort organize organise tidy update "
  + "fix review summarize summarise watch track keep pick choose get see figure work handle take sign apply pay cancel move copy "
  + "download upload email text message call price shop browse").split(" "));
/** Verbs that also name the work they start: "stop the research" is the run asked to research something. */
const WORK = new Set(["research", "search", "review"]);
const BREAK = new Set("at on in for to from by with near before after under over about tonight today tomorrow and or but while when then than so".split(" "));

const tokens = (text: string) => text.toLowerCase().replace(/[’']/g, "'").split(/[^\p{L}\p{N}']+/u).filter(Boolean);
const wordOf = (token: string) => token.replace(/'s$/, "");
const words = (text: string) => tokens(text).map(wordOf);

export interface RecipientLookup { query?: unknown; id?: unknown; where?: Where[]; user?: unknown; page?: unknown }
export interface MailMatches { user?: unknown; query?: unknown; next?: string; messages: Set<string>; threads: Set<string> }
export interface InterruptedDraft { recipient: string; hints: string[]; messages?: Set<number>; gmail?: MailMatches; outlook?: MailMatches }

export function trackRecipientLookup(draft: InterruptedDraft, tool: string, lookup?: RecipientLookup): boolean | MailMatches {
  if (!lookup) return false;
  if (tool === "mail_read") return typeof lookup.id === "number" && draft.messages?.has(lookup.id) === true;
  if (tool === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" || tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" || tool === "OUTLOOK_GET_MESSAGE") {
    const results = tool === "OUTLOOK_GET_MESSAGE" ? draft.outlook : draft.gmail;
    const ids = tool === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" ? results?.threads : results?.messages;
    return typeof lookup.id === "string" && results?.user === lookup.user && ids?.has(lookup.id) === true;
  }
  const source = tool === "GMAIL_FETCH_EMAILS" ? "gmail" : tool === "OUTLOOK_LIST_MESSAGES" ? "outlook" : undefined;
  if (!source) return seeksContact(draft.recipient, tool, lookup);
  const previous = draft[source];
  if (previous?.next && previous.next === lookup.page && previous.user === lookup.user
      && (lookup.query === undefined || previous.query === lookup.query)) {
    previous.next = undefined;
    return previous;
  }
  draft[source] = undefined;
  if (!seeksContact(draft.recipient, tool, lookup)) return false;
  return draft[source] = { user: lookup.user, query: lookup.query, messages: new Set<string>(), threads: new Set<string>() };
}

function seeksContact(addressed: string, tool: string, lookup: RecipientLookup): boolean {
  const name = addressed.toLowerCase(), recipient = words(name);
  if (!recipient.length) return false;
  const at = (parts: string[], i: number) => recipient.every((part, j) => parts[i + j] === part);
  const matches = (value: unknown) => {
    if (typeof value !== "string") return false;
    const parts = words(value);
    return parts.some((_, i) => at(parts, i));
  };
  const query = typeof lookup.query === "string" ? lookup.query.trim().toLowerCase() : "";
  if (tool === "mail_search") return query === name;
  if (tool === "find") {
    const parts = words(query);
    return parts.some((_, i) => {
      if (!at(parts, i)) return false;
      const after = i + recipient.length;
      return parts[after] === "contact" || parts[after] === "address" || (parts[after] === "email" && parts[after + 1] === "address")
        || (parts[i - 1] === "for" && (parts[i - 2] === "contact" || (parts[i - 2] === "address" && parts[i - 3] === "email")));
    });
  }
  if (!/^(?:GMAIL|OUTLOOK)_/.test(tool)) return false;
  const senders = new Set<string>(), excluded = new Set<string>();
  for (const [, negative, quoted, plain] of query.matchAll(/(?:^|\s)(-?)from:(?:"([^"]+)"|(\S+))/g)) {
    (negative ? excluded : senders).add(quoted ?? plain);
  }
  if (excluded.has(name)) return false;
  const where = lookup.where ?? [];
  return [...senders].some((sender) => matches(sender) && !excluded.has(sender)) || where.some((filter) => {
    if (!/^(?:sender|from)(?:\.emailAddress)?(?:\.name|\.address)?$/i.test(filter?.path) || !matches(filter.value)) return false;
    if (filter.op === "contains") return true;
    return (filter.op === undefined || filter.op === "eq")
      && !where.some((other) => other?.op === "ne" && other.path === filter.path && other.value === filter.value);
  });
}

/** A word's rough stem, so "booking", "booked" and "book" match. */
export function stem(word: string): string {
  if (word.length > 5 && word.endsWith("ing")) return word.slice(0, -3);
  if (word.length > 4 && word.endsWith("ed")) return word.slice(0, -2);
  if (word.length > 4 && word.endsWith("es")) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

const MESSAGING = new Set("reply respond answer email text message dm call ring".split(" "));
const COMPOSING = new Set("write draft send compose".split(" "));
const CHANNEL = new Set("email emails mail message messages text texts dm dms note thread chat call".split(" "));
const NOT_WHO = new Set("latest last recent newest oldest first next previous unread mr mrs ms dr".split(" "));
const PLACE = new Set("window windows document doc file tab app titled called named".split(" "));
const TITLE = /\b(?:titled|called|named)\s+(?:"[^"]*"|“[^”]*”|[^\s,;:!?"“]+(?:\s+(?!and\b)[^\s,;:!?"“]+)?)/giu;

/**
 * What a run is about in a word or two, for its card and cursor badge: "book a table at Nopa" is "Table" and "reply to
 * the email from Dana" is "Reply to Dana". The apps it names (`apps`, those running on the Mac) and the window it
 * points at are where it works, not what it's about, so they never name it.
 */
export function runLabel(text: string, apps: string[] = []): string {
  const app = new Set(apps.flatMap((name) => words(name)));
  const all = text.replace(TITLE, " ").toLowerCase().replace(/[’']/g, "'").split(/[^\p{L}\p{N}'-]+/u).map((word) => word.replace(/^-+|-+$/g, "").replace(/'s$/, "")).filter(Boolean);
  const kept = all.filter((word) => !PLACE.has(word) && !app.has(word));
  const first = kept.findIndex((word) => !FILLER.has(word));
  const next = kept.slice(first + 1).find((word) => !FILLER.has(word));
  const verb = MESSAGING.has(kept[first]) ? kept[first] : COMPOSING.has(kept[first]) && next && MESSAGING.has(next.replace(/s$/, "")) ? next : undefined;
  if (verb) {
    const to = kept.slice(first + 1).find((word) => !FILLER.has(word) && !CHANNEL.has(word) && !BREAK.has(word) && !VERBS.has(word) && !NOT_WHO.has(word));
    if (to) return capitalised(`${verb.replace(/s$/, "")}${["reply", "respond"].includes(verb) ? " to" : ""} ${capitalised(to)}`);
  }
  let start = 0;
  while (start < kept.length && (FILLER.has(kept[start]) || VERBS.has(kept[start]))) start++;
  const phrase: string[] = [];
  for (const word of kept.slice(start)) {
    if (BREAK.has(word) || FILLER.has(word)) { if (phrase.length) break; continue; }
    phrase.push(word);
    if (phrase.length === 2) break;
  }
  const fallback = all.find((word) => !FILLER.has(word) && !VERBS.has(word)) ?? all.find((word) => !FILLER.has(word));
  return capitalised((phrase.length ? phrase.join(" ") : fallback) || "task");
}

/** `label` with its first letter capitalised, cut to fit the cursor badge. */
function capitalised(label: string): string {
  return (label.charAt(0).toUpperCase() + label.slice(1)).slice(0, 24);
}

interface EditSpan { words: string[]; minimum: number }
export interface TaskIdentity {
  subject: string[]; recipient?: string[]; batchRecipient?: string[]; editSpan?: EditSpan; label?: string;
  followingSource?: { words: string[]; heading?: number };
}

/** A run as voice addresses it. */
export interface Addressable { id: string; request: string; label: string; started: number; turn?: { openApps?: string[]; pendingAction?: unknown }; sendHints?: string[]; retiredSend?: boolean; chat?: string; editOf?: TaskIdentity; approval?: StopAction; approvalFor?: string; nonSendApproval?: boolean; asking?: boolean }

/** What a request says about the runs already going. `runs` are ids, newest first. */
export type Control =
  | { kind: "stop"; runs: string[]; clarifyExclusion?: string; clarifyRecipient?: boolean }
  | { kind: "keep" }
  | { kind: "clarify" }
  | { kind: "status"; runs: string[] }
  | { kind: "redirect"; run: string };

const STOP = /^(?:(?:ok(?:ay)?|hey remy|remy|please|wait|no)[, ]+)*(?:stop|cancel|kill|end|abort|halt|quit)\b(.*)$|^(?:never ?mind|forget (?:it|that))\b(.*)$/i;
const STOP_EXCLUSION = /\b(?:but\s+)?(?:(?<!\bdo\s+)not|except|(?:don['’]?t|do\s+not)\s+(?:stop|cancel|kill|end|abort|halt|quit))\b/i;
const NOT_NOW = /\bnot\s+(?:now|yet)(?:[,\s]+(?:please|thanks|thank you))?$/i;
const QUESTION = /^(?:(?:hey remy|remy|so|and|ok(?:ay)?)[, ]+)*(?:how|what|where|is|are|any|status|update|give me|tell me|check on)\b/i;
const PROGRESS = /\b(?:going|doing|coming along|progress|status|done|finished|update|news|luck|up to|how far)\b/i;
const EVERY = /^(?:(?:all|everything|every|both|them|of|the|my|your|you|you're|are|it|that|those|these|agents?|tasks?|runs?|ones?|doing|going|now|right|please)\b[\s,]*)*$/i;
const EVERY_WORD = /\b(?:all|everything|every|both|them|agents)\b/i;
/** "Stop everything", "cancel all of them": it covers work in every thread, not only what Chat is doing. */
export const stopsEverything = (text: string) => {
  const stop = text.includes("?") ? null : STOP.exec(text.trim().replace(/[.!]+$/, ""));
  const rest = stop && (stop[1] ?? stop[2] ?? "").trim().replace(/^(?:the|my|your)\s+/i, "");
  return Boolean(rest) && EVERY_WORD.test(rest!) && EVERY.test(rest!);
};
const HANG_UP = /^hang\s+up(?:\s+(?:the|that|this)\s+(?:phone|(?:phone\s+)?call)|\s+(?:on|with)\s+(.+?))?(?:\s+(?:right\s+)?now)?$/i;
const END_CALL = /^(?:stop|cancel|end|kill|abort|drop)\s+((?:(?:the|that|this|your|all)\s+)*(?:phone\s+)?calls?)(?:\s+to\s+(.+?))?(?:\s+(?:right\s+)?now)?$/i;
/** "Don't call me now" and "don't call them today" say when, so they aren't these. */
const NO_CALL = /^(?:(?:stop|quit)\s+calling|(?:don['’]?t|do\s+not|no\s+need\s+to)\s+(?:call|phone|ring|dial)(?=\s))(?:\s+(.+?)(?:\s+(?:again|any\s?more))?)?$/i;
const ANYONE = /^(?:them|him|her)$/i;
const BEFORE = /^(?:ok(?:ay)?|hey|remy|please|wait|actually|just|never\s?mind)(?:\s+|$)/i;
const AFTER = /(?:^|\s+)(?:please|thanks|thank\s+you|remy)$/i;
const bare = (text: string, courtesy: RegExp): string => { const less = text.replace(courtesy, ""); return less === text ? text : bare(less, courtesy); };
const CALLS = /\b(?:hang\s+up|(?:phone\s+)?calls?|calling|phone|phoning|ring|ringing|dial|dialing)\b/i;
const NOT_CALLING = /\b(?:stop|quit|cancel|end|kill|abort|halt|drop|not|no\s+need|never\s?mind)\b|n['’]?t\b/i;
/** Whether a message is about stopping calls or asks about stopping, whatever it means. */
export const speaksOfCalls = (text: string) => (CALLS.test(text) && (NOT_CALLING.test(text) || /\bhang\s+up\b/i.test(text))) || (text.includes("?") && STOP.test(text.trim()));
/**
 * How people say just that out loud: "um, can you stop", "stop it now, Remy", "stop, stop", "stop working on that". After
 * a yes only a bare "stop" counts: "Yes, stop it" and "Yes, forget it" can answer a question about doing just that. So
 * can "Can you cancel it?", so only "stop", "never mind" and "forget it" are taken this widely.
 */
const SPOKEN_STOP = (() => {
  const words = "ok(?:ay)?|alright|all right|so|hey|remy|please|wait|no|oh|um+|uh+|just|actually|(?:can|could|would|will) you|i (?:want|need) you to";
  const stop = "(?:stop(?: (?:it|that|this|that one|this one|the agent|the task|what you(?:'re| are) doing|working(?: on (?:it|that|this))?))?|never ?mind(?: (?:it|that|this))?|forget (?:it|that))";
  const after = "now|right now|please|remy|thanks|thank you";
  return new RegExp(`^(?:(?:(?:${words}) )*${stop}(?: (?:${stop}|${after}))*|(?:(?:${words}|yes|yeah) )*stop(?: (?:stop|${after}))*)$`, "i");
})();
/** Just "stop" or "never mind", with nothing it names. */
export const stopsThis = (text: string) => {
  if (text.length > 200) return false;
  if (SPOKEN_STOP.test(text.replace(/’/g, "'").replace(/[\s,.!?…]+/g, " ").trim())) return true;
  const stop = text.includes("?") ? null : STOP.exec(text.trim().replace(/[.!]+$/, ""));
  return stop !== null && THIS.test((stop[1] ?? stop[2] ?? "").replace(/^[\s,]+/, ""));
};
/**
 * Which calls a message tells Remy to stop, when that is all it says: "hang up", "stop the call to the store", "stop
 * everything" or, with nothing else going, `alone`, just "stop". A question, a quote, a condition or a change of mind
 * is more than that, and a name counts only for the call that has it. Doubt leaves it to Cancel, Hang up and Stop.
 */
export function callStop(text: string, alone = false): CallStop | undefined {
  const said = text.trim().replace(/[.!]+$/, "");
  if (said.length > 200 || said.includes("?")) return;
  if (stopsEverything(said)) return {};
  if (alone && stopsThis(said)) return {};
  let found: CallStop | undefined;
  for (const part of said.split(/[.!,\n]+/).map((one) => one.trim()).filter(Boolean)) {
    const command = bare(found ? part : bare(part, BEFORE), AFTER);
    if (!command || (!found && /^(?:no|stop)$/i.test(command))) continue;
    const ended = END_CALL.exec(command);
    const match = HANG_UP.exec(command) ?? NO_CALL.exec(command) ?? ended;
    if (!match || found?.who) return;
    const name = ended ? ended[2] : match[1];
    // He hangs up on himself by hanging up.
    if (/^me$/i.test(name ?? "") && /^hang/i.test(command)) return;
    if (name && !ANYONE.test(name) && !/^me$/i.test(name)) {
      if (found || /^(?:me|them|him|her|it)\s/i.test(name)) return;
      found = { who: name };
    } else found = /^me$/i.test(name ?? "") ? { ...(found ?? { mine: true }), later: true } : { later: found?.later || Boolean(ended && !name && /\ball\b|calls$/i.test(ended[1])) };
  }
  return found;
}
const THIS = /^(?:it|that|this|that one|this one|the agent|the task|what you'?re doing|what you are doing|now|please|right now)?$/i;
const REDIRECT = /^(?:no|nope|not that|wrong|actually|wait|i meant|instead)\b[,.!]?\s+(?=\S)/i;
const NEGATED = /^(?:don['’]?t|do\s+not)\s+(.+)/i;
const NAME_SEPARATOR = /,|&|\band\b|\bplus\b/i;
const ADDRESS_FILLER = new Set([...FILLER, "stop", "cancel", "kill", "end", "abort", "halt", "quit", "doing", "going", "go", "how", "what", "where",
  "is", "are", "was", "s", "status", "progress", "update", "news", "luck", "far", "done", "yet", "task", "job", "run", "thing"]);

/**
 * The runs each part of `phrase` names, newest first: a part names the runs whose request shares the most meaningful
 * words with it, so "the packing list" is the packing list run, not the grocery list too, "the lists" is both, and
 * "the grocery list and the calendar" is the grocery list run and the calendar run.
 */
function addressed(phrase: string, runs: Addressable[]): string[] {
  const named = new Set(phrase.split(NAME_SEPARATOR).flatMap((part) => {
    const wanted = new Set(words(part).filter((word) => !ADDRESS_FILLER.has(word) && !VERBS.has(word)).map(stem));
    if (!wanted.size) return [];
    const shared = runs.map((run) => ({ id: run.id, count: new Set(words(`${run.request} ${run.label}`).map(stem).filter((word) => wanted.has(word))).size }));
    const most = Math.max(0, ...shared.map((run) => run.count));
    return most ? shared.filter((run) => run.count === most).map((run) => run.id) : [];
  }));
  return runs.filter((run) => named.has(run.id)).map((run) => run.id);
}

const nameStem = (word: string) => CHANNEL.has(word) ? word.replace(/s$/, "") : stem(word.replace(/ies$/, "y"));
const meaningful = (word: string) => word !== "ones" && !ADDRESS_FILLER.has(word);
const termsOf = (raw: string[]) => raw.filter(meaningful).map(nameStem);
const stopTerms = (part: string) => termsOf(words(part));

interface StopName { words: ReadonlySet<string>; subjects: ReadonlySet<string>; recipients: string[][]; addressed?: string[]; editSpan?: EditSpan; literalRecipients?: string[] }
export interface StopAction extends StopName {
  label: string[]; sending: boolean; completed?: boolean; unknownRecipient?: boolean; resolvingRecipient?: boolean; resolvingChat?: boolean;
  opaqueGroup?: boolean; groupTitle?: string; unresolvedChat?: string; continued?: boolean; unresolvedContinuation?: boolean;
  mailboxes?: string[]; mailboxRecipient?: string[]; possibleRecipients?: string[][];
  mailRequest?: Pick<PendingTask, "requestSubject" | "recipient" | "contact" | "editSpan" | "needsName">;
  mailHold?: { mailboxes: string[]; names: string[][]; needsName?: boolean; ambiguous?: boolean };
  nextRecipient?: number; members?: { alias: string[]; local: string[] }[]; unassigned?: string[][]; following?: string[] | "unresolved";
}
interface Reference { literal?: ReturnType<typeof stopName>; terms: string[]; recipient: string[]; conversation?: StopAction; mailbox?: string }

function stopName(part: string) {
  const raw = tokens(part);
  const owner = raw.findIndex((token) => token.endsWith("'s"));
  const to = raw.findIndex((token) => token === "to" || token === "from");
  return raw.flatMap((token, i) => {
    const word = wordOf(token);
    const person = i <= owner || (to >= 0 && i > to);
    return person || meaningful(word) ? [{ word, person }] : [];
  });
}

function taskWords(run: Pick<Addressable, "request" | "turn">, bounded: boolean | "send" = false) {
  const source = withoutDevice(run.request).replace(REQUEST_PREFIX, "");
  const raw = words(source);
  const first = raw.findIndex((word) => !FILLER.has(word));
  if (first < 0) return [];
  const placed = raw.slice(0, first).some((word) => BREAK.has(word) || word === "using" || word === "via");
  let start = first;
  for (const app of run.turn?.openApps ?? []) {
    const name = words(app);
    const end = first + name.length;
    if (end > start && (placed || VERBS.has(raw[end])) && name.every((word, i) => raw[first + i] === word)) start = end;
  }
  if (placed && start === first && !VERBS.has(raw[first])) {
    const boundary = words(source.split(CLAUSE_END, 1)[0]).length;
    for (let i = first + 1; i < raw.length && i <= boundary && !BREAK.has(raw[i]) && !FILLER.has(raw[i]); i++) {
      if (QUESTION.test(raw[i]) || /^(?:who|whom|whose|which|why|whether|did|does|was|were)\b/.test(raw[i])) break;
      if (!VERBS.has(raw[i])) continue;
      if (i === first + 1 || i === boundary || COMPOSING.has(raw[i])) start = i;
      break;
    }
  }
  if (placed && start === first && CHANNEL.has(raw[first])) start++;
  if (!bounded && !source.includes("@")) return raw.slice(start);
  const at = [...source.matchAll(/[\p{L}\p{N}'’]+/gu)][start]?.index;
  if (at === undefined) return [];
  const span = source.slice(at);
  if (bounded === "send") return sendTokens(span);
  const clause = bounded ? span.split(CLAUSE_END, 1)[0] : span;
  const parts = sendTokens(clause).filter((token) => !punctuation(token));
  return bounded ? parts : parts.map(wordOf);
}

function taskSubject(clause: string[]) {
  const request = clause.filter((word) => !FILLER.has(word));
  const subject = request.slice(0, 1).map(nameStem);
  const first = subject[0];
  const second = nameStem(request[1] ?? "");
  const after = clause[clause.indexOf(request[1]) + 1];
  if ((COMPOSING.has(first) || (MESSAGING.has(first) && !CHANNEL.has(first))) && CHANNEL.has(second) && (!after || BREAK.has(after))) subject.push(second);
  return { request, subject, first };
}

function recipientWords(clause: string[], start = 0, total?: number) {
  const body = clause.indexOf("saying", start + 1);
  return clause.slice(start, body > 0 && (total === undefined || body + 1 < total) ? body : undefined);
}

function taskName(run: Addressable, resolveAddress = false) {
  const raw = taskWords(run);
  const clause = taskWords(run, true);
  const { request, subject, first } = taskSubject(clause);
  const heading = new Set(subject.slice(0, 1));
  if (COMPOSING.has(first)) {
    for (let i = raw.indexOf(request[0]) + 1; i < raw.length && !BREAK.has(raw[i]); i++) heading.add(nameStem(raw[i]));
  }
  const target = resolveAddress ? messageAddress(clause) : undefined;
  const leading = target && (target.source || target.end < clause.length || COMPOSING.has(target.role)) ? target : undefined;
  if (leading) subject.push(leading.source ?? leading.role);
  const channel = subject.findIndex((word) => CHANNEL.has(word));
  const address = channel >= 0 ? channel : subject.findIndex((word) => MESSAGING.has(word));
  const start = clause.indexOf(request[address]) + 1;
  const to = start + (clause[start] === "to" || clause[start] === "from" ? 1 : 0);
  const recipient = run.chat ? tokens(run.chat) : run.editOf ? run.editOf.recipient
    : leading ? clause.slice(leading.start, leading.end)
    : address >= 0 ? recipientWords(clause, to, raw.length)
    : COMPOSING.has(first) && [...heading].some((word) => CHANNEL.has(word)) ? [] : undefined;
  return { run, heading, subject: run.editOf?.subject ?? subject, recipient, words: new Set([...raw, ...words(run.label)].map(nameStem)) };
}

function correctedCommand(text: string) {
  while (REDIRECT.test(text)) text = text.replace(REDIRECT, "").replace(REQUEST_PREFIX, "");
  return text;
}

function addressHeading(recipient: string[]) {
  const heading = recipientWords(recipient);
  for (const [i, token] of heading.entries()) {
    if (!token.includes("@") && NAME_SEPARATOR.test(token)) {
      const next = heading.slice(i + 1);
      const end = next.findIndex((word) => BREAK.has(word) || NAME_SEPARATOR.test(word));
      const part = next.slice(0, end < 0 ? next.length : end);
      const instruction = FILLER.has(part[1]) && (next[end] === "to" || (part.length > 2 && VERBS.has(part[0])));
      if (messageAddress(part) || instruction || part.some((word) => COMPOSING.has(word))) return heading.slice(0, i);
    } else if (BREAK.has(wordOf(token)) || heading[i - 1]?.includes("@")) return heading.slice(0, i);
  }
  return heading;
}

export function editIdentity(run: Addressable, text: string): TaskIdentity | undefined {
  const [verb, ...object] = taskWords({ ...run, request: correctedCommand(text) }, "send");
  if (verb !== "make" && verb !== "fix" && verb !== "update") return;
  const previous = steeringTask(run);
  const { subject, recipient } = taskName(previous, true);
  const heading = object[0] === "it" ? 0 : object.findIndex((word) => !FILLER.has(word));
  const target = nameStem(object[heading] ?? "");
  if (object[0] !== "it" && !((CHANNEL.has(target) || COMPOSING.has(target)) && subject.includes(target))) return;
  const prior = previous.editOf ?? { subject, recipient, batchRecipient: batchRecipient(previous) };
  const parts = sendParts(object);
  const next = afterUnspecifiedBody(object, parts.address ? parts.address.start + 1 : 0);
  const followingSource = next.length ? { words: object, heading } : previous.editOf?.followingSource ?? { words: taskWords(previous, "send") };
  if (!parts.address || !["to", "from"].includes(object[parts.address.start - 1])) {
    return { ...prior, followingSource };
  }
  const current = addressHeading(parts.recipient);
  const last = addressedNames(current).at(-1);
  const old = addressedNames(prior.batchRecipient ?? []);
  const confirmed = old.filter((name) => name.every((word, i) => last?.[i] === word));
  const priorSpan = previous.editOf?.editSpan;
  const minimum = confirmed.length !== 1 ? 1 : priorSpan && confirmed[0] === old.at(-1) ? priorSpan.minimum : confirmed[0].length;
  const literal = current.some((token) => token.includes("@") && words(token).every((word, i) => last?.[i] === word));
  const editSpan = last && last.length > minimum && !literal ? { words: last, minimum } : undefined;
  return { subject, recipient: directRecipient(current), batchRecipient: current, editSpan, label: runLabel(object.join(" ")), followingSource };
}

export function steeringTask(run: Addressable): Addressable {
  if (run.editOf || !REDIRECT.test(run.request)) return run;
  const request = correctedCommand(run.request).replace(/\s+instead[.!?]*$/i, "");
  return { ...run, request, label: runLabel(withoutDevice(request) || request, run.turn?.openApps) };
}

export function sendRoles(run: Addressable, classify?: (text: string) => string | undefined) {
  if (run.sendHints && (!classify || run.editOf)) return run.sendHints;
  if (run.sendHints) run = steeringTask(run);
  const { heading, subject } = taskName(run);
  const roles = new Set(run.sendHints);
  const messaging = (word: string) => MESSAGING.has(word) && word !== "call" && word !== "ring";
  if (subject[0] === "send" || messaging(subject[0])) roles.add("send");
  if (subject[0] === "tell" || !VERBS.has(subject[0])) {
    const source = withoutDevice(run.request).replace(REQUEST_PREFIX, "");
    const end = [...source.matchAll(/[\p{L}\p{N}'’]+/gu)].find(([word]) => BREAK.has(word.toLowerCase()));
    const primary = source.slice(0, end?.index);
    if (classify?.(primary)) roles.add("send");
    const clause = taskWords(run, true);
    const via = clause.findIndex((word) => word === "by" || word === "via" || word === "using");
    if (via > 0 && messaging(nameStem(clause[via + 1] ?? "")) && !clause.slice(0, via).includes("to")) roles.add("send");
    if (REDIRECT.test(run.request)) {
      const inherited = words(run.label).map(nameStem);
      if (inherited.includes("send")) roles.add("send");
      if (inherited.some(messaging)) roles.add("message");
    }
  }
  if (roles.has("send") || subject.some(messaging) || messaging([...heading].at(-1) ?? "")) roles.add("message");
  return [...roles];
}

function messageAddress(raw: string[]) {
  const first = raw.findIndex((word) => !FILLER.has(word));
  if (first < 0 || raw.slice(0, first).some((word) => NAME_SEPARATOR.test(word))) return;
  let channel = first;
  const composing = nameStem(raw[first]);
  if (COMPOSING.has(composing)) {
    if (raw[first + 1] === "to") return { role: composing, start: first + 2, end: raw.length };
    channel = -1;
    for (let i = first + 1; i < raw.length && !BREAK.has(raw[i]); i++) {
      if (channel < 0 && composing === "send" && COMPOSING.has(nameStem(raw[i])) && raw[i + 1] === "to"
        && raw.slice(first + 1, i).every((word) => FILLER.has(word))) {
        return { role: nameStem(raw[i]), start: i + 2, end: raw.length };
      }
      if (!MESSAGING.has(nameStem(raw[i]))) continue;
      if (channel < 0) channel = i;
      if (FILLER.has(raw[i - 1])) { channel = i; break; }
    }
  }
  if (channel < 0 || !MESSAGING.has(nameStem(raw[channel]))) return;
  const end = FILLER.has(raw[channel - 1]) ? channel - 1 : channel;
  const role = nameStem(raw[channel]);
  if (end > first + 1 && raw[channel + 1] !== "to" && raw[channel + 1] !== "from") return { role, start: first + 1, end };
  if (first !== channel && raw[channel + 1] && !BREAK.has(raw[channel + 1])) return;
  const start = channel + (raw[channel + 1] === "to" || raw[channel + 1] === "from" ? 2 : 1);
  if (!CHANNEL.has(role)) {
    for (let i = start; i < raw.length; i++) {
      const word = raw[i];
      if (CHANNEL.has(word) && raw[i + 1] === "from") return { role, source: nameStem(word), start: i + 2, end: raw.length };
      if ((BREAK.has(word) && word !== "to") || (!FILLER.has(word) && !NOT_WHO.has(word) && !EVERY_WORD.test(word))) break;
    }
  }
  return { role, start, end: raw.length };
}

function batchRecipient(run: Pick<Addressable, "request" | "turn">, body?: string, count?: number) {
  return recipientWords(sendParts(taskWords(run, "send"), body, true, count).recipient);
}

export function intendedGroup(run: Pick<Addressable, "request" | "turn" | "editOf">, body?: unknown) {
  const { address, recipient } = sendParts(taskWords(run, "send"), body);
  const role = run.editOf?.subject.find((word) => MESSAGING.has(word)) ?? address?.role;
  if (!role) return;
  return addressedGroup(role, run.editOf?.batchRecipient ?? recipient);
}

function addressedGroup(role: string, recipient: string[]) {
  const names = addressedNames(recipient);
  const literals = addressHeading(recipient).filter((word) => word.includes("@"));
  if (names.length > 1) return { role, names, ...(literals.length && { literalRecipients: literals }) };
}

export function groupConversation(action: StopAction, title?: string, chat?: unknown): StopAction {
  if (action.opaqueGroup) {
    const requested = action.recipients.map((name) => name.join(" ")).join(" and ");
    const first = action.recipients[0].join(" ");
    const qualified = [title, chat].some((label) => {
      if (typeof label !== "string") return false;
      const whole = words(label.replace(/[,&]/g, " and ")).join(" ");
      const prefix = requested.length - whole.length - 1;
      return prefix > 0 && prefix < first.length && requested.endsWith(` ${whole}`);
    });
    if (!qualified) return { ...action, groupTitle: title };
  }
  return { ...action, opaqueGroup: false, groupTitle: undefined, nextRecipient: undefined, recipients: [[]], unknownRecipient: true, unresolvedChat: title };
}

function addressedNames(recipient: string[]) {
  const names: string[][] = [];
  let name: string[] = [];
  for (const token of addressHeading(recipient)) {
    if (!token.includes("@") && NAME_SEPARATOR.test(token)) {
      if (name.length) names.push(name);
      name = [];
      continue;
    }
    name.push(...words(token));
  }
  if (name.length) names.push(name);
  return names;
}

export function retainRequestedContact(action: StopAction, run: Pick<Addressable, "request" | "turn"> | string[], body: unknown) {
  const { address, recipient } = sendParts(Array.isArray(run) ? run : taskWords(run, "send"), body);
  if (!address || !action.subjects.has(address.role)) return;
  const names = addressedNames(recipient);
  if (names.length !== 1) return;
  const [full] = names;
  if (action.recipients.some((name) => name.length && name.length < full.length && name.every((part, i) => part === full[i]))) {
    action.recipients.push(full);
  }
}

export function sendMailboxes(args: Record<string, unknown>): (string | undefined)[] {
  const primary: string[] = [], copies: string[] = [];
  const collect = (value: unknown, into: string[]) => {
    if (Array.isArray(value)) {
      for (const item of value) collect(item, into);
    } else if (typeof value === "string") {
      for (const part of value.split(/[,;]/)) if (part.trim()) into.push(part.trim());
    } else if (value && typeof value === "object") {
      const entry = value as Record<string, unknown>;
      collect(entry.emailAddress ?? entry.email_address ?? entry.address ?? entry.email, into);
    }
  };
  const message = args.message;
  for (const fields of [args, ...(message && typeof message === "object" ? [message] : [])]) {
    for (const [key, value] of Object.entries(fields)) {
      const field = key.replaceAll("_", "").toLowerCase();
      if (/^(?:to|recipients?|recipientemails?|torecipients?|toemails?)$/.test(field)) collect(value, primary);
      if (/^(?:(?:cc|bcc)(?:recipients?|emails?)?|extrarecipients?)$/.test(field)) collect(value, copies);
    }
  }
  return [...(primary.length ? primary : [undefined]), ...copies];
}

function messageBody(args?: Record<string, unknown>) {
  const message = args?.message;
  const body = args?.body ?? args?.message_body ?? args?.text
    ?? (message && typeof message === "object" && "body" in message ? message.body : undefined);
  const content = body && typeof body === "object" && "content" in body ? body.content : body;
  return typeof content === "string" ? content : undefined;
}

export function sendBody(args?: Record<string, unknown>) {
  if (!Array.isArray(args?.ids) || typeof args.idsArg !== "string") return messageBody(args);
  const shared = args.args as Record<string, unknown> | undefined;
  if (!Array.isArray(args.groups) || !args.groups.length) return messageBody(shared);
  const bodies = new Set(args.groups.map((group) => {
    const body = messageBody({ ...shared, ...group.args });
    return body && bodyTokens(body).join(" ");
  }));
  if (bodies.size === 1) return bodies.values().next().value;
}

export function stopRecipient(request: string, args?: Record<string, unknown>, openApps?: string[], editOf?: TaskIdentity): string[] {
  const run = { request, turn: { openApps } };
  const body = sendBody(args);
  if (args && Array.isArray(args.ids)) return editOf?.batchRecipient ?? batchRecipient(run, body);
  const count = args ? sendMailboxes(args).length : 0;
  if (count > 1) return editOf?.batchRecipient ?? batchRecipient(run, body, count);
  if (editOf?.batchRecipient?.[0]?.includes("@")) return [editOf.batchRecipient[0]];
  if (editOf?.recipient?.length) return editOf.recipient;
  if (typeof args?.chat === "string" && args.chat.trim()) return words(args.chat);
  return singleSend(taskWords(run, "send"), body).recipient;
}

const MAILBOX_TOKEN = /(?<![^\s<>,;:()“”"])[^\s@<>,;:()“”"]+@[\p{L}\p{N}._-]*[\p{L}\p{N}]/gu;
const SEND_TOKEN = new RegExp(String.raw`${MAILBOX_TOKEN.source}|[\p{L}\p{N}']+|[,;&:!?“”"—–]|\.(?=\s)|\s-\s`, "gu");

function sendTokens(text: string) {
  return text.toLowerCase().replace(/[’']/g, "'").match(SEND_TOKEN) ?? [];
}

function stopParts(text: string, separator: RegExp) {
  if (!text.includes("@")) return text.split(separator);
  const masked = text.replace(MAILBOX_TOKEN, (token) => "x".repeat(token.length));
  const parts: string[] = [];
  let start = 0;
  for (const match of masked.matchAll(new RegExp(separator, "gi"))) {
    parts.push(text.slice(start, match.index));
    start = match.index + match[0].length;
  }
  return [...parts, text.slice(start)];
}

const separator = (word: string) => word === "," || word === "&";
const punctuation = (word: string) => !/[\p{L}\p{N}']/u.test(word);

function bodyTokens(body: string) {
  return sendTokens(body).filter((word) => !punctuation(word));
}

function directRecipient(recipient: string[]) {
  return recipient.flatMap((word) => word.includes("@") ? tokens(word) : word);
}

function sendParts(raw: string[], content?: unknown, list = true, count?: number, editHeading?: number) {
  const boundary = raw.findIndex((word) => punctuation(word) && !(list && separator(word)));
  const clause = raw.slice(0, boundary < 0 ? raw.length : boundary).map((word) => separator(word) ? "and" : word);
  const target = messageAddress(clause);
  const address = target ?? (editHeading !== undefined ? { start: editHeading, end: clause.length } : undefined);
  if (!address) return { clause, recipient: [], start: -1, end: -1 };
  const body = typeof content === "string" ? bodyTokens(content) : [];
  const marker = clause.indexOf("saying", address.start + 1);
  const heading = clause.slice(address.start + 1, marker < 0 ? clause.length : marker);
  const current = !heading.some((word) => BREAK.has(word) && !NAME_SEPARATOR.test(word));
  const declared = current && marker >= 0;
  let opening = declared ? marker + 1 : clause.length;
  while (opening < raw.length && punctuation(raw[opening]) && raw[opening] !== "“" && raw[opening] !== '"') opening++;
  const quoted = current && (raw[opening] === "“" || raw[opening] === '"');
  let start = -1, end = -1;
  if (quoted) {
    start = opening;
    end = raw.indexOf(raw[opening] === "“" ? "”" : '"', opening + 1) + 1;
  } else if (body.length) {
    for (let i = declared ? marker + 1 : address.start + 1; i < raw.length; i++) {
      if (punctuation(raw[i])) continue;
      if (raw[i] === body[0]) {
        let j = i, k = 0;
        while (j < raw.length && k < body.length) {
          if (punctuation(raw[j])) { j++; continue; }
          if (raw[j] !== body[k]) break;
          j++;
          k++;
        }
        if (k === body.length) {
          start = i;
          end = j;
          if (declared) break;
        }
      }
      if (start >= 0 && i >= end && ((BREAK.has(raw[i]) && !NAME_SEPARATOR.test(raw[i])) || VERBS.has(raw[i]))) break;
    }
  }
  let stop = start < 0 ? address.end : Math.min(address.end, start);
  if (count && !body.length && !declared && !quoted) {
    for (let i = address.start + 1; i < stop; i++) {
      if (raw[i] === "," && addressedNames(clause.slice(address.start, i)).length >= count) {
        stop = i;
        break;
      }
    }
  }
  if (start >= 0) {
    while (stop > address.start && punctuation(raw[stop - 1])) stop--;
    if (raw[stop - 1] === "saying") stop--;
  }
  return { clause, address: target, after: address.start + 1, recipient: clause.slice(address.start, stop), start, end, quoted, declared: declared ? marker + 1 : undefined };
}

function singleSend(raw: string[], body?: string) {
  return sendParts(raw, body, false);
}

export function draftAddressees(run: Pick<Addressable, "request" | "turn"> | StopAction["following"], suppliedBody: string | undefined,
  mailbox: unknown, suppliedTo?: string) {
  if (!suppliedBody || !run || run === "unresolved") return;
  const raw = Array.isArray(run) ? run : taskWords(run, "send");
  const list = Array.isArray(mailbox);
  const { start, address, quoted, declared, clause, recipient } = sendParts(raw, suppliedBody, list);
  if (!address || start < 0 || start >= address.end || quoted || declared) return;
  if (!list && suppliedTo && !suppliedTo.includes("@") && words(suppliedTo).join(" ") === recipient.map(wordOf).join(" ")) return;
  if (list && raw[start - 1] === "," && addressedNames(clause.slice(address.start, start)).length >= mailbox.length) return;
  return addressedNames(clause.slice(address.start, address.end));
}

function afterUnspecifiedBody(raw: string[], start: number): string[] | "unresolved" {
  let next: string[] | undefined, recipient = -1;
  for (let i = start; i < raw.length; i++) {
    const word = raw[i];
    if (word === "“" || word === '"') {
      i = raw.indexOf(word === "“" ? "”" : '"', i + 1);
      if (i < 0) return "unresolved";
      continue;
    }
    if (!NAME_SEPARATOR.test(word) && word !== "then") continue;
    const rest = raw.slice(i + 1);
    const address = messageAddress(rest);
    if (!address) continue;
    const at = i + 1 + address.start;
    if (at === recipient) continue;
    if (next) return "unresolved";
    recipient = at;
    next = rest;
  }
  return next ?? [];
}

export function followingSend(run: Pick<Addressable, "request" | "turn" | "editOf"> | string[] | "unresolved",
  args?: Record<string, unknown>, clipped = false, preview?: string): string[] | "unresolved" {
  if (run === "unresolved") return run;
  const source = Array.isArray(run) ? undefined : run.editOf?.followingSource;
  const raw = Array.isArray(run) ? run : source?.words ?? taskWords(run, "send");
  const { after, clause, start, end, quoted, declared } = sendParts(raw, sendBody(args), true, undefined, source?.heading);
  if (after === undefined) return [];
  if (quoted && !end) return "unresolved";
  if (!quoted && !declared && !clipped) {
    const next = afterUnspecifiedBody(raw, after);
    if (next === "unresolved") {
      if (source?.heading !== undefined) return next;
    } else if (next.length) {
      const boundary = raw.length - next.length - 1;
      if (end <= boundary) return next;
      if (start >= boundary) {
        const address = messageAddress(next);
        if (address) {
          const first = boundary + 1 + address.start;
          const names = addressHeading(next.slice(address.start, address.end));
          if (end <= first || start >= first + names.length || (source?.heading !== undefined && start >= first)) return next;
          return [];
        }
      }
    }
  }
  if (start < 0) {
    const next = afterUnspecifiedBody(raw, after);
    if (!declared || afterUnspecifiedBody(raw.slice(0, declared), after).length) return next;
    if (clipped || (source && next.length)) return "unresolved";
    if (next !== "unresolved" || !preview || clause.length === raw.length) return next;
    const dictated = raw.slice(declared, clause.length).filter((word) => !punctuation(word));
    if (dictated.join(" ") !== bodyTokens(preview).join(" ")) return next;
    const bounded = afterUnspecifiedBody(raw, clause.length + 1);
    return bounded.length ? bounded : next;
  }
  if (!quoted && clipped) return "unresolved";
  const suppliedStart = !quoted ? declared : undefined;
  if (suppliedStart && start !== suppliedStart && afterUnspecifiedBody(raw, suppliedStart).length) return "unresolved";
  for (let i = after; i < raw.length; i++) {
    if (i === start) {
      i = end - 1;
      while (i + 1 < raw.length && punctuation(raw[i + 1]) && !separator(raw[i + 1])) i++;
      continue;
    }
    if (i >= clause.length && i < start && !punctuation(raw[i])) break;
    const word = separator(raw[i]) ? "and" : raw[i];
    if (suppliedStart && i > start && !NAME_SEPARATOR.test(word) && word !== "then") break;
    if (!BREAK.has(word)) continue;
    const next = raw.slice(i + 1);
    const target = messageAddress(next);
    if (target) {
      if (start < i || start >= i + 1 + target.start) return next;
      i = end - 1;
      continue;
    }
    if (!NAME_SEPARATOR.test(word)) break;
  }
  return suppliedStart && afterUnspecifiedBody(raw, end).length ? "unresolved" : [];
}

function subjects(raw: string[]): string[] {
  const { subject, first } = taskSubject(raw);
  const address = messageAddress(raw);
  if (address?.source) return [first, address.role, address.source];
  return address && COMPOSING.has(first) ? [first, address.role] : subject;
}

export function composingRoles(run: Addressable) {
  return (run.editOf?.subject ?? subjects(taskWords(run, true))).filter((word) => COMPOSING.has(word));
}

function taskAddressees(run: Addressable, original: string[]) {
  if (run.chat) return { recipients: [original] };
  const recipient = run.editOf ? run.editOf.batchRecipient ?? original : batchRecipient(run);
  const names = addressedNames(recipient);
  const first = directRecipient(original);
  if (!names[0]?.every((word, i) => word === first[i])) return { recipients: [first] };
  return { recipients: names, literalRecipients: addressHeading(recipient).filter((word) => word.includes("@")) };
}

function stopTask(run: Addressable, competing: boolean) {
  const { subject, recipient, words } = taskName(run, competing);
  if (!competing) {
    return { run, words, subjects: new Set(subject), recipients: [], addressed: recipient };
  }
  const primary = run.editOf ? [...subject] : subjects(taskWords(run, true));
  if (primary.includes("text") || primary.includes("message")) primary.push("text", "message");
  const settled = run.retiredSend && !run.chat;
  const addressed = !settled && recipient?.length ? recipient : undefined;
  const addressees = addressed ? taskAddressees(run, addressed)
    : { recipients: settled ? [] : [directRecipient(stopRecipient(run.request, undefined, run.turn?.openApps))] };
  return { run, words: new Set([...stopTerms(run.label), ...primary]), subjects: new Set(primary),
    ...addressees, addressed, editSpan: addressed && !run.chat ? run.editOf?.editSpan : undefined };
}

function possibleEdit({ terms, recipient, mailbox }: Reference, task: StopName): boolean {
  const span = task.editSpan;
  return !mailbox && !!span && recipient.length >= span.minimum && recipient.length < span.words.length
    && recipient.every((word, i) => span.words[i] === word) && terms.every((word) => task.subjects.has(word));
}

function possibleJob(name: Reference, task: StopName): boolean {
  if (!task.addressed || !task.subjects.has("send") || [...task.subjects].some((word) => CHANNEL.has(word))) return possibleEdit(name, task);
  const target = { ...name, terms: name.terms.filter((word) => !CHANNEL.has(word) || !MESSAGING.has(word)) };
  return !!target.recipient.length && (matches(target, task) || possibleEdit(target, task));
}

function references(targets: string, exclusions: string[], names: StopName[], competing: boolean) {
  const recipients = names.flatMap((name) => name.recipients).filter((name) => name.length);
  const reference = (part: string): Reference => {
    const literal = stopName(part);
    if (!competing) return { literal, terms: literal.map(({ word }) => nameStem(word)), recipient: [] };
    if (literal.some(({ person }) => person)) {
      return { terms: literal.filter(({ person }) => !person).map(({ word }) => nameStem(word)),
        mailbox: part.toLowerCase().match(MAILBOX_TOKEN)?.[0],
        recipient: literal.filter(({ person }) => person).map(({ word }) => word) };
    }
    const raw = words(part);
    const address = messageAddress(raw);
    let at = 0, length = 0;
    for (const recipient of recipients) {
      const i = address?.start ?? raw.indexOf(recipient[0]);
      if (i < 0) continue;
      let count = 0;
      while (count < recipient.length && i + count < (address?.end ?? raw.length) && raw[i + count] === recipient[count]) count++;
      if (count > length) { at = i; length = count; }
    }
    const recipient = raw.splice(at, length);
    return { terms: termsOf(raw), recipient };
  };
  const requested = stopParts(targets, NAME_SEPARATOR).map(reference).filter((name) => name.terms.length || name.recipient.length);
  const protectedNames = exclusions.flatMap((part) => stopParts(part, /,|&|\b(?:and|plus|or)\b/i))
    .map((part) => part.trim()).filter((part) => part && !/^please$/i.test(part)).map(reference);
  return { requested, protectedNames };
}

function matches({ terms, recipient, literal, conversation, mailbox }: Reference, task: StopName): boolean {
  if (conversation) return task === conversation;
  if (mailbox && task.literalRecipients && !task.literalRecipients.includes(mailbox)) return false;
  if (recipient.length) return task.recipients.some((name) => (!task.addressed || name.length === recipient.length)
    && recipient.every((word, i) => name[i] === word)) && terms.every((word) => task.subjects.has(word));
  if (task.recipients.some((name) => name.length && terms.includes(nameStem(name[0])))) return false;
  let at = 0;
  const match = !!terms.length && terms.every((word, i) => {
    if (literal?.[i].person && task.addressed) return task.addressed[at++] === literal[i].word;
    if (VERBS.has(word) || CHANNEL.has(word)) return task.subjects.has(word);
    return task.addressed ? task.addressed[at++] === literal?.[i].word : task.words.has(word);
  });
  return match && (!at || at === task.addressed?.length);
}

export function namesCurrentChat(text: string, action: StopAction, includeBroad = false) {
  const stop = STOP.exec(text.trim().replace(REQUEST_PREFIX, ""));
  if (!stop) return false;
  const [target, ...exclusions] = (stop[1] ?? stop[2] ?? "").split(STOP_EXCLUSION);
  const { requested } = references(target, [], [action], true);
  if (includeBroad && conversationLabel(requested, exclusions) && matches(requested[0], action)) return true;
  return requested.some((name) => name.recipient.length && action.recipients.some((addressed) =>
    matches(name, { ...action, recipients: [addressed], addressed })));
}

function moreSpecific(target: Reference, exclusion: Reference): boolean {
  const role = (word: string) => word === "text" ? "message" : word;
  return target.recipient.length > exclusion.recipient.length
    && exclusion.terms.every((word) => target.terms.some((term) => role(term) === role(word)));
}

function sameRecipient(a: Reference, b: Reference) {
  return a.mailbox && b.mailbox ? a.mailbox === b.mailbox : a.recipient.join(" ") === b.recipient.join(" ");
}

function jobRole(word: string) {
  return CHANNEL.has(word) || COMPOSING.has(word);
}

function namesJob(name: Reference) {
  return name.recipient.length > 0 && (!!name.mailbox || name.terms.some(jobRole));
}

function resolveNames(phrase: string, runs: Addressable[], cards: StopName[]) {
  const [targets, ...exclusions] = stopParts(phrase, STOP_EXCLUSION);
  const target = stopName(targets);
  const roles = target.filter(({ word, person }) => !person && jobRole(nameStem(word)));
  const addressed = !!cards.length || !!phrase.match(MAILBOX_TOKEN) || (roles.length > 0 &&
    (target.some((part) => part.person) || exclusions.some((part) => stopName(part).some((token) => token.person))));
  const names = runs.map((run) => stopTask(run, addressed));
  const refs = references(targets, exclusions, [...names, ...cards], addressed);
  const addressedJob = refs.requested.some(namesJob);
  const singular = addressedJob && refs.requested.length === 1 && !roles.some(({ word }) => word !== nameStem(word));
  const qualified = addressedJob || (roles.length > 0 && refs.protectedNames.some(namesJob));
  return { targets, exclusions, names, ...refs, addressedJob, singular, qualified };
}

function conversationLabel(requested: Reference[], exclusions: string[]) {
  if (exclusions.length !== 1 || requested.length !== 1 || requested[0].recipient.length || requested[0].terms.length !== 1) return;
  const [role] = requested[0].terms;
  if (role !== "message" && role !== "text" && role !== "send") return;
  const literal = stopName(exclusions[0]);
  const terms = literal.filter((part) => !part.person).map((part) => nameStem(part.word));
  const recipient = literal.filter((part) => part.person).map((part) => part.word);
  if (!recipient.length || !terms.length) return;
  const clause = exclusions[0].trim().toLowerCase();
  return { role, terms, recipient, clause };
}

function excludedConversation({ requested, exclusions, names }: ReturnType<typeof resolveNames>, cards: StopAction[]): Reference | undefined {
  const label = conversationLabel(requested, exclusions);
  if (!label) return;
  const { role, terms, recipient, clause } = label;
  const found = cards.filter((card) => {
    const title = card.groupTitle ?? card.unresolvedChat;
    return title && card.subjects.has(role) && terms.every((word) => card.subjects.has(word))
      && clause.endsWith(` ${title.toLowerCase()}`) && words(title).join(" ") === recipient.join(" ");
  });
  if (found.length !== 1 || [...names, ...cards.filter((card) => !card.opaqueGroup)].some((task) => matches({ terms, recipient }, task))) return;
  return { conversation: found[0], terms, recipient: [] };
}

function namedStop(phrase: string, runs: Addressable[], answering: boolean, cards: StopName[] = [], resolved = resolveNames(phrase, runs, cards)): Extract<Control, { kind: "stop" | "clarify" }> | undefined {
  const { targets, exclusions, names, requested, protectedNames, addressedJob, singular } = resolved;
  const label = words(targets).join(" ");
  const exact = runs.filter((run) => words(run.label).join(" ") === label);
  const direct = new Set(names.filter((task) => requested.some((name) => matches(name, task))));
  const candidates = names.filter((task) => direct.has(task) || requested.some((name) => possibleJob(name, task)));
  const specific = exact.length === 1 && !CHANNEL.has(label) ? candidates.find(({ run }) => run === exact[0]) : undefined;
  const excluded = new Set<string>();
  let clarifyExclusion: string | undefined;
  const selection = (): Extract<Control, { kind: "stop" | "clarify" }> => {
    const eligible = (specific && !addressedJob ? [specific] : candidates).filter(({ run }) => !excluded.has(run.id));
    const definite = eligible.filter((task) => direct.has(task));
    const pool = singular && definite.length ? definite : eligible;
    const selected = singular && specific && pool.includes(specific) ? [specific] : pool;
    if (!selected.length || ((singular || clarifyExclusion) && selected.length !== 1)) return { kind: "clarify" };
    return { kind: "stop", runs: selected.map(({ run }) => run.id), ...(selected.some((task) => !direct.has(task)) && { clarifyRecipient: true }),
      ...(clarifyExclusion && { clarifyExclusion }) };
  };
  if (!exclusions.length && !cards.length) {
    if (addressedJob) return selection();
    if (label === "message" || label === "send") {
      if (answering) return;
      const live = runs.filter((run) => sendRoles(run).includes(label));
      return live.length === 1 ? { kind: "stop", runs: [live[0].id] } : { kind: "clarify" };
    }
    const named = exact.length === 1 && !(answering && VERBS.has(label)) ? [exact[0].id] : addressed(phrase, runs);
    if (named.length || answering) return named.length ? { kind: "stop", runs: named } : undefined;
    const [kind, ...more] = words(targets).filter((word) => !ADDRESS_FILLER.has(word));
    const working = more.length || !WORK.has(kind) ? [] : runs.filter((run) => taskWords(run, true).find((word) => !FILLER.has(word)) === kind);
    return !working.length ? undefined : working.length === 1 ? { kind: "stop", runs: [working[0].id] } : { kind: "clarify" };
  }
  if (!candidates.length) return answering ? undefined : { kind: "clarify" };
  if (!exclusions.length) {
    if (requested.length > 1) return { kind: "stop", runs: candidates.map(({ run }) => run.id) };
    return specific ? { kind: "stop", runs: [specific.run.id] } : undefined;
  }
  const description = (text: string) => words(text.replace(/\b(?:don['’]?t|do\s+not)\b/gi, "not")).filter((word) => !FILLER.has(word));
  const descriptions = candidates.filter(({ addressed }) => !addressed).map(({ run }) => ({ id: run.id, words: description(run.request) }));
  if (descriptions.some(({ words }) => STOP_EXCLUSION.test(words.join(" ")))) {
    const asked = description(phrase);
    const literal = descriptions.filter(({ words }) => {
      let next = 0;
      for (const word of words) if (word === asked[next]) next++;
      return next === asked.length;
    });
    return literal.length === 1 ? { kind: "stop", runs: [literal[0].id] } : { kind: "clarify" };
  }
  if (!protectedNames.length) return { kind: "clarify" };
  for (const name of protectedNames) {
    const { terms, recipient } = name;
    if (!terms.length && !recipient.length) return { kind: "clarify" };
    const protectsCard = cards.some((card) => matches(name, card));
    let recognizedMember = false;
    const found = names.filter((task) => {
      if (!matches(name, task)) return false;
      if (name.recipient.length && task.recipients.length > 1 && requested.some((target) =>
        target.recipient.length && !sameRecipient(target, name) && (matches(target, task) || possibleJob(target, task)))) {
        recognizedMember = true;
        return false;
      }
      return (!recipient.length && !protectsCard) || !requested.some((target) => moreSpecific(target, name) && matches(target, task));
    });
    if (found.length > 1) return { kind: "clarify" };
    if (!found.length) {
      if (protectsCard || recognizedMember) continue;
      if (recipient.length && addressedJob && requested.length === 1 && candidates.every((task) => task.addressed)) {
        clarifyExclusion = targets.replace(/[,\s]+$/, "");
        continue;
      }
      if (!specific || requested.length !== 1 || terms.some((word) => NOT_WHO.has(word))) return { kind: "clarify" };
      const target = requested[0].terms;
      const shared = terms.filter((word) => specific.words.has(word));
      if (!shared.length || shared.some((word) => !target.includes(word)) || target.every((word) => terms.includes(word))) return { kind: "clarify" };
    } else excluded.add(found[0].run.id);
  }
  return selection();
}

/** Whether `text`, said while a question waits, starts like an answer to it: a yes, a no, a stop or a correction. */
export const startsAnswer = (text: string) => {
  const said = text.trim().replace(REQUEST_PREFIX, "");
  return STOP.test(said) || REDIRECT.test(said) || NEGATED.test(said) || /^(?:yes|yeah|yep|yup|sure|ok|okay|no|nope)\b/i.test(said) || declines(said, [], true);
};

export function declines(text: string, running: Addressable[], sending: boolean): boolean {
  const said = words(text.trim().replace(REQUEST_PREFIX, "")).join(" ").replace(/ (?:please|thanks|thank you)$/, "");
  if (/^(?:(?:no|nope) )?(?:no|nope|not (?:now|yet)|(?:don't|dont|do not)(?: (?:send|do) (?:it|that))?)$/.test(said)) return sending || !/\bsend\b/.test(said);
  if (stopsThis(text)) return true;
  const stop = STOP.exec(said);
  if (!stop) return false;
  const [target, ...exclusions] = (stop[1] ?? stop[2] ?? "").split(STOP_EXCLUSION);
  const subject = target.trim().replace(/^(?:the|my|your)\s+/i, "");
  const qualified = exclusions.length && !(exclusions.length === 1 && NOT_NOW.test(said));
  if (THIS.test(target.trim())) return !qualified;
  if (!sending || !(subject === "send" || subject === "message")) return false;
  if (running.some((run) => sendRoles(run).includes(subject))) return false;
  if (qualified) {
    const roles = exclusions.flatMap(words).filter((word) => !ADDRESS_FILLER.has(word));
    if (roles.length !== 1 || !VERBS.has(roles[0]) || CHANNEL.has(roles[0]) || MESSAGING.has(roles[0]) || COMPOSING.has(roles[0])) return false;
    if (running.filter((run) => taskWords(run).filter((word) => !FILLER.has(word)).slice(0, 2).includes(roles[0])).length !== 1) return false;
  }
  return !qualified || control(text, running, true) === undefined;
}

interface PendingTask {
  request?: string; requestSubject?: string[]; label?: string; tool?: string; sending?: boolean;
  recipient?: string[]; contact?: unknown; display?: string; mailbox?: unknown; labels?: (string | undefined)[];
  group?: ReturnType<typeof intendedGroup>; possibleRecipients?: string[][]; unresolvedEnvelope?: boolean; editSpan?: EditSpan; needsName?: boolean;
}

function batchNames(destinations: unknown[], { labels, recipient = [], unresolvedEnvelope }: PendingTask) {
  const mailboxes = destinations.map((mailbox) => typeof mailbox === "string" ? mailbox.trim() : "");
  const recipients = mailboxes.map(words);
  const owners = new Map<string, string | number | null>();
  const names = mailboxes.map((mailbox, i) => {
    const label = labels?.[i];
    if (!label || NAME_SEPARATOR.test(label)) return [];
    const name = words(label), key = name.join(" ");
    const owner = mailbox.toLowerCase() || i;
    owners.set(key, owners.has(key) && owners.get(key) !== owner ? null : owner);
    return name;
  });
  const members = names.map((name, i) => ({
    alias: owners.get(name.join(" ")) != null ? name : [],
    local: words(mailboxes[i].split("@", 1)[0]),
  }));
  const known = [...recipients, ...members.map(({ alias }) => alias)];
  const captions = labels?.flatMap((label, i) => label && !members[i].alias.length ? [label] : []) ?? [];
  const requested = addressedNames(recipient);
  const unassigned = [...requested, ...[...new Set(captions)].flatMap((text) => text.split(NAME_SEPARATOR)).map(words)]
    .filter((name) => name.length && !known.some((address) => name.every((word, i) => word === address[i])));
  const batch = { recipients, nextRecipient: 0, members, unassigned };
  if (!unresolvedEnvelope) return { ...batch, mailboxes };
  const remaining = new Set(requested.map((name) => name.join(" ")));
  const identified = remaining.size === members.length && requested.length === members.length
    && members.every(({ alias }) => remaining.delete(alias.join(" ")));
  return { ...batch, unresolvedContinuation: !identified };
}

function requestedMailboxName(mailbox: string, { recipient, contact, possibleRecipients }: PendingTask) {
  if (!mailbox || (possibleRecipients && possibleRecipients.length !== 1)) return;
  if (recipient?.length) {
    if (recipient[0].includes("@")) return;
    const address = words(mailbox);
    const requested = words(recipient.join(" "));
    if (address.length && address.every((word, i) => requested[i] === word)) return;
    const names = addressedNames(recipient);
    if (names.length) return names.length === 1 ? names[0] : undefined;
  }
  if (typeof contact === "string" && !contact.includes("@")) return words(contact);
}

export function stopAction(pending: PendingTask): StopAction {
  const label = pending.sending ? [] : stopTerms(pending.label ?? (pending.request ? runLabel(pending.request) : ""));
  const subject = pending.requestSubject ?? subjects(taskWords({ request: pending.request ?? "" }));
  const identity = new Set([...stopTerms(pending.tool ?? ""), ...label, ...subject]);
  if (pending.sending) identity.add("send");
  if (pending.tool === "mail_send" || (pending.sending && (pending.tool === "REMY_UNSUBSCRIBE" || /^(?:GMAIL|OUTLOOK)_/.test(pending.tool ?? "")))) {
    identity.add("email");
    identity.delete("message");
    identity.delete("text");
  }
  if (pending.tool === "messages_send") identity.add("text");
  const { editSpan, needsName } = pending;
  const mailRequest = pending.tool === "mail_send"
    ? { requestSubject: subject.length ? subject : undefined, recipient: pending.recipient, contact: pending.contact, editSpan, needsName } : undefined;
  if (pending.sending && Array.isArray(pending.mailbox) && pending.mailbox.length) {
    const batch = batchNames(pending.mailbox, pending);
    const unnamed = needsName && batch.members.some(({ alias }, i) => !alias.length || pending.labels?.[i]?.includes("@"));
    return { words: identity, subjects: identity, label, sending: true, mailRequest, editSpan, possibleRecipients: pending.possibleRecipients,
      ...batch, ...(unnamed && { unresolvedContinuation: true }) };
  }
  if (pending.sending && !pending.mailbox && !pending.contact && !pending.display) {
    const group = pending.group;
    if (group) {
      if (!identity.has("email")) identity.add(group.role);
      return { words: identity, subjects: identity, label, sending: true, recipients: group.names, editSpan,
        literalRecipients: group.literalRecipients, nextRecipient: 0, opaqueGroup: true };
    }
  }
  const recipients = [pending.contact, pending.display, pending.mailbox].flatMap((value) =>
    typeof value === "string" && value.trim() ? [words(value)] : []);
  const requested = pending.recipient?.length ? pending.recipient : !recipients.length ? stopRecipient(pending.request ?? "") : undefined;
  if (requested) recipients.push(directRecipient(requested));
  const mailbox = pending.sending && typeof pending.mailbox === "string" ? pending.mailbox.trim() : "";
  const literals = mailbox.includes("@") ? [mailbox.toLowerCase()] : requested && addressHeading(requested).filter((word) => word.includes("@"));
  const unnamed = needsName && ![pending.contact, pending.display].some((value) => typeof value === "string" && value.trim() && !value.includes("@"));
  return { words: identity, subjects: identity, recipients, label, sending: !!pending.sending, mailRequest, editSpan,
    ...(unnamed && { unresolvedContinuation: true }),
    literalRecipients: literals?.length ? literals : undefined,
    mailboxes: mailbox ? [mailbox] : undefined, mailboxRecipient: requestedMailboxName(mailbox, pending), possibleRecipients: pending.possibleRecipients,
    unknownRecipient: pending.sending && !recipients.some((name) => name.length) };
}

export function nextSendAction(previous: StopAction, request: string | undefined, tool: string, prompt: string, prior = previous.recipients[0],
  destinations: Pick<PendingTask, "mailbox" | "labels" | "display" | "contact" | "possibleRecipients" | "unresolvedEnvelope"> = {}, body?: string): StopAction {
  const end = prior.findIndex((word) => BREAK.has(word));
  const following = previous.following ?? (!previous.completed && end > 0 ? prior.slice(end + 1) : []);
  const mail = tool === "mail_send" || /^(?:GMAIL|OUTLOOK)_/.test(tool);
  const single = mail && typeof destinations.mailbox === "string";
  const raw = following === "unresolved" ? [] : following;
  const { address, recipient } = single ? singleSend(raw, body)
    : sendParts(raw, body, true, Array.isArray(destinations.mailbox) ? destinations.mailbox.length : undefined);
  const continued = (part: PendingTask) => {
    const action = stopAction({ ...part, tool, sending: true, ...destinations });
    action.continued = previous.completed;
    if (address?.source && ![...action.subjects].some((word) => CHANNEL.has(word))) {
      action.words = action.subjects = new Set([...action.subjects, address.source]);
    }
    return action;
  };
  if (address && single) return continued({ request: address.role, recipient });
  const group = address && addressedGroup(address.role, recipient);
  if ((!group || destinations.mailbox) && stopRecipient(prompt).length) return continued({ request: prompt });
  if (address && recipient.length) return continued({ request: address.role, recipient, group });
  const needsName = following === "unresolved" || (previous.completed && !following.length && mail && !!destinations.mailbox);
  const action = continued({ request: previous.completed || needsName ? undefined : request, needsName,
    requestSubject: previous.completed && tool === "mail_send" ? ["draft"] : undefined });
  if (needsName || (destinations.mailbox && !action.unknownRecipient)) return action;
  return { ...action, recipients: [[]], unknownRecipient: true, unresolvedContinuation: previous.completed || !request };
}

function withdrawalAddress(address: string) {
  const domain = address.lastIndexOf("@") + 1;
  return domain ? address.slice(0, domain) + address.slice(domain).toLowerCase() : address;
}

export function changedMailHold(prior: StopAction, current: Set<string>, possible?: Set<string>, ambiguous = false): StopAction["mailHold"] {
  const previous = prior.mailHold?.mailboxes ?? (possible ? [...possible] : prior.mailboxes);
  if (!previous) return;
  const candidates = new Set(Array.from(current, withdrawalAddress));
  const mailboxes = previous.length
    ? previous.filter((mailbox) => mailbox && (!current.size || candidates.has(withdrawalAddress(mailbox)))) : [...current];
  if (!mailboxes.length && current.size) return;
  if (possible || ambiguous || prior.mailHold?.ambiguous) return { mailboxes, names: [], ambiguous: true };
  if (prior.mailHold) return { ...prior.mailHold, mailboxes };
  const { recipient = [], needsName } = prior.mailRequest ?? {};
  const names = addressedNames(addressHeading(recipient).filter((word) => !word.includes("@")));
  if (!needsName && !names.length) return;
  return { mailboxes, names, needsName };
}

function namedMailbox(action: StopAction, name: Reference) {
  if (possibleEdit(name, action)) return;
  const { mailboxes, mailboxRecipient } = action;
  if (action.completed || action.resolvingRecipient || mailboxes?.length !== 1 || !/^[^\s@<>,;]+@[^\s@<>,;]+$/.test(mailboxes[0])) return;
  if (mailboxRecipient && name.recipient.every((word, i) => mailboxRecipient[i] === word)) return mailboxes[0];
}

interface ActionSelection {
  stopped: Set<string>; declines: Set<StopAction>; recipients: Map<StopAction, Set<number>>;
  clarifyExclusion?: string; clarifyRecipient?: boolean;
  resolve?: (results: Map<StopAction, StopAction | undefined>) => Map<StopAction, StopAction | undefined>;
}

function actionStop(phrase: string, runs: Addressable[], actions: StopAction[], generic = false, settled = false): ActionSelection | undefined {
  if (!actions.length) return;
  const cards = actions.flatMap<{ action: StopAction; card: StopAction; index?: number }>((action) => {
    if (action.nextRecipient === undefined || action.opaqueGroup) return [{ action, card: action }];
    const start = Math.min(action.nextRecipient, action.recipients.length - 1);
    return action.recipients.slice(start).map((recipient, i) => {
      const index = start + i;
      const alias = action.members?.[index].alias;
      const mailbox = action.mailboxes?.[index];
      const unknownRecipient = !recipient.length && !alias?.length;
      const literalRecipients = mailbox?.includes("@") ? [mailbox.toLowerCase()] : undefined;
      return { action, card: { ...action, recipients: alias?.length ? [recipient, alias] : [recipient], literalRecipients, unknownRecipient }, index };
    });
  });
  const identities = cards.map(({ card }) => card);
  const resolved = resolveNames(phrase, runs, identities);
  const conversation = excludedConversation(resolved, identities);
  if (conversation) resolved.protectedNames = [conversation];
  const { requested, protectedNames, names } = resolved;
  const declines = new Set<StopAction>();
  const resolvingChats = !settled && conversationLabel(requested, resolved.exclusions)
    && identities.some((card) => card.resolvingChat && matches(requested[0], card));
  const resolvingMail = !settled && identities.some((card) => card.resolvingRecipient && card.subjects.has("email")
    && requested.some((name) => name.recipient.length && name.terms.every((word) => card.subjects.has(word))));
  let clarifyRecipient = false;
  const decisions = cards.map(({ action, card, index }) => {
    const addressed = action.unresolvedContinuation || card.recipients.some((name) => name.length);
    const unknownChannel = card.sending && addressed && ![...card.subjects].some((word) => CHANNEL.has(word));
    const possible = (word: string) => unknownChannel && CHANNEL.has(word) && MESSAGING.has(word);
    const compatible = (name: Reference) => matches(name, card) || (unknownChannel && !!name.recipient.length
      && matches({ ...name, terms: name.terms.filter((word) => !possible(word)) }, card));
    if (generic && card.sending && ![...requested, ...protectedNames].some(compatible)) {
      const identity = new Set([...card.words, "message"]);
      card = { ...card, words: identity, subjects: identity };
    }
    const relevant = (name: Reference) => name.recipient.length && name.terms.every((word) => card.subjects.has(word) || possible(word)
      || (action.unresolvedContinuation && COMPOSING.has(word)));
    const unassigned = (name: Reference) => relevant(name) && !(name.mailbox && card.literalRecipients)
      && (card.possibleRecipients?.some((part) => name.recipient.every((word, i) => part[i] === word))
        || card.unassigned?.some((part) => part.some((_, start) => name.recipient.every((word, i) => part[start + i] === word))));
    const targets = requested.filter((name) => compatible(name) || possibleEdit(name, card)
      || (!name.recipient.length && name.terms.length === 1 && possible(name.terms[0]))
      || (unassigned(name) && !cards.some((other) => other.action === action && matches(name, other.card)))
      || (card.unknownRecipient && relevant(name)
        && !names.some((task) => matches(name, task)) && !cards.some((other) => matches(name, other.card))));
    const protectedCard = protectedNames.some((name) => !possibleEdit(name, card) && !(action.opaqueGroup && targets.length && name.recipient.length)
      && (matches(name, card) || (!targets.length && compatible(name))) && !targets.some((target) => moreSpecific(target, name))
      && (index === undefined || !name.recipient.length || [...card.recipients, action.members?.[index].local].some((address) =>
        address?.length === name.recipient.length && name.recipient.every((word, i) => address[i] === word))));
    if ((action.resolvingRecipient || action.unresolvedChat) && requested.some(relevant)) declines.add(action);
    if (action.unresolvedContinuation && !protectedCard && requested.some((name) => relevant(name)
      && !(name.mailbox && action.mailboxes && !action.mailboxes.some((mailbox) => mailbox.toLowerCase() === name.mailbox)))) declines.add(action);
    if (action.mailHold && !protectedCard && requested.some((name) => !name.mailbox && relevant(name)
      && action.mailHold?.names.some((part) => name.recipient.every((word, i) => part[i] === word))
      && !cards.some((other) => other.action === action && matches(name, other.card)))) {
      declines.add(action);
      clarifyRecipient = true;
    }
    if (resolvingChats && (action.resolvingChat || action.unresolvedChat || action.groupTitle) && targets.length) declines.add(action);
    if (resolvingMail && action.mailboxes?.length && !action.completed) declines.add(action);
    const unresolvedExclusion = protectedNames.some(unassigned) || (action.unresolvedChat && protectedNames.some(relevant));
    return { card, action, index, targets, protectedCard, unresolvedExclusion };
  });
  const namedSend = resolved.qualified && actions.some((action) => action.sending && !action.completed);
  const involved = declines.size || decisions.some(({ targets, protectedCard, unresolvedExclusion }) => targets.length || protectedCard || unresolvedExclusion);
  if (!involved && !namedSend) return;
  const steer = namedStop(phrase, runs, true, involved ? decisions.map(({ card }) => card) : [], resolved);
  const selected = steer?.kind === "stop" ? names.filter(({ run }) => steer.runs.includes(run.id)) : [];
  const stopped = new Set<string>();
  const recipients = new Map<StopAction, Set<number>>();
  const protectedActions = new Set(decisions.filter(({ protectedCard }) => protectedCard).map(({ action }) => action));
  for (const name of requested) {
    const jobs = selected.filter((task) => matches(name, task) || possibleJob(name, task));
    const withdraw = decisions.filter(({ card, targets, protectedCard }) => !protectedCard && targets.includes(name)
      && (name.recipient.length || jobs.length !== 1 || (!card.recipients[0].length && card.label.length && card.label.every((word) => name.terms.includes(word)))));
    if (name.recipient.length) {
      const identified = new Set(withdraw.map(({ action }) => namedMailbox(action, name)).filter((mailbox) => mailbox !== undefined));
      if (identified.size === 1) {
        const [mailbox] = identified;
        for (const candidate of decisions) {
          if (candidate.action.mailboxes?.[candidate.index ?? 0] === mailbox && !withdraw.includes(candidate)) withdraw.push(candidate);
        }
      }
    }
    if (!withdraw.length) for (const job of jobs) {
      stopped.add(job.run.id);
      if (!matches(name, job)) clarifyRecipient = true;
    }
    for (const { action, index } of withdraw) {
      if (possibleEdit(name, action)) clarifyRecipient = true;
      declines.add(action);
      if (index !== undefined && (name.recipient.length || protectedActions.has(action))) {
        const selected = recipients.get(action) ?? new Set<number>();
        selected.add(index);
        recipients.set(action, selected);
      }
    }
  }
  const captured = resolvingChats || resolvingMail ? {
    runs: runs.map((run) => ({ ...run })),
    actions: new Map(actions.map((action) => [action, { ...action }])),
  } : undefined;
  const resolve = captured ? (results: Map<StopAction, StopAction | undefined>) => {
    const originals = new Map<StopAction, StopAction | undefined>(captured.actions);
    for (const [original, actual] of results) if (originals.has(original)) originals.set(original, actual);
    const current = [...originals.values()].filter((action) => action !== undefined);
    const final = actionStop(phrase, captured.runs, current, generic, true);
    const decisions = new Map<StopAction, StopAction | undefined>();
    for (const original of declines) {
      const actual = originals.get(original);
      const keep = actual && final?.declines.has(actual) ? actual : undefined;
      decisions.set(original, keep);
      const indices = keep && final?.recipients.get(keep);
      if (indices) recipients.set(original, indices);
      else recipients.delete(original);
    }
    return decisions;
  } : undefined;
  return { stopped, declines, recipients, resolve, clarifyRecipient, clarifyExclusion: steer?.kind === "stop" ? steer.clarifyExclusion : undefined };
}

export function stopTargets(text: string, running: Addressable[], actions: StopAction[], focus?: StopAction,
  { bound = true, choosing = false, waiting = false, continuations = [] }: { bound?: boolean; choosing?: boolean; waiting?: boolean; continuations?: Addressable[] } = {}) {
  const command = text.trim().replace(REQUEST_PREFIX, "").replace(/[.!?]+$/, "");
  const stop = STOP.exec(command);
  const competing = running.some((run) => !run.nonSendApproval && (run.approvalFor !== undefined || run.turn?.pendingAction !== undefined));
  if (!competing && !choosing && focus?.sending && !focus.completed && actions.some((action) => action.completed)
      && actions.every((action) => action === focus || action.completed) && declines(text, running, true)) {
    return { stopped: new Set<string>(), declines: new Set([focus]) };
  }
  if (!competing && !stop && declines(text, running, true) && !declines(text, running, false)) {
    const sends = actions.filter((action) => action.sending);
    if (sends.length) return { stopped: new Set<string>(), declines: new Set(bound && focus?.sending ? [focus] : sends) };
  }
  const answering = choosing || competing;
  if (!answering && declines(text, running, !stop && (focus?.sending ?? actions.every((action) => action.sending)))) {
    return { stopped: new Set<string>(), declines: new Set(focus ? [focus] : actions) };
  }
  if (!stop) return;
  const phrase = (stop[1] ?? stop[2] ?? "").trim().replace(/^(?:the|my|your)\s+/i, "");
  if (EVERY_WORD.test(phrase) && EVERY.test(phrase) && actions.length) {
    return { stopped: new Set(running.map((run) => run.id)), declines: new Set(actions), all: true };
  }
  const role = phrase.toLowerCase();
  if (!bound && (role === "message" || role === "send") && actions.length && actions.every((action) => action.completed)) {
    const live = [...running, ...continuations].filter((run) => sendRoles(run).includes(role));
    const only = live.length === 1 ? live[0] : undefined;
    return { stopped: new Set(only && !only.approval ? [only.id] : []), declines: new Set(only?.approval ? [only.approval] : []) };
  }
  if (waiting && actions.length === 1 && focus?.sending && (role === "message" || role === "send")
      && running.some((run) => sendRoles(run).includes(role))) return;
  const generic = !answering && declines(text, running, true)
    && ((actions.length === 1 && focus?.sending) || (!bound && !actions.some((action) => action.subjects.has("message"))));
  const selected = actionStop(phrase, running.map(steeringTask).sort((a, b) => b.started - a.started), actions, generic);
  if (!selected && waiting && focus?.sending) {
    const target = words(phrase.split(STOP_EXCLUSION, 1)[0]).join(" ");
    if ((target === "message" || target === "send") && running.some((run) => run.editOf && sendRoles(run).includes(target))) {
      return { stopped: new Set<string>(), declines: new Set<StopAction>() };
    }
  }
  return selected;
}

function selectedRuns(running: Addressable[], selected: NonNullable<ReturnType<typeof stopTargets>>) {
  return running.filter((run) => run.approval ? selected.declines.has(run.approval) : selected.stopped.has(run.id)).map((run) => run.id);
}

type StopDecision = Extract<Control, { kind: "stop" | "clarify" }> | { kind: "decline"; runs?: string[] };

export function pendingReply(text: string, running: Addressable[], card = stopAction({})): StopDecision | undefined {
  const actions = running.flatMap((run) => run.approval ? [run.approval] : []);
  const selected = stopTargets(text, running.filter((run) => !run.approval), [...actions, card], card, { waiting: true });
  if (!selected) return;
  const ids = selectedRuns(running, selected);
  if (selected.declines.has(card)) return ids.length ? { kind: "decline", runs: ids } : { kind: "decline" };
  const clarifyExclusion = "clarifyExclusion" in selected ? selected.clarifyExclusion : undefined;
  return ids.length ? { kind: "stop", runs: ids, ...(clarifyExclusion && { clarifyExclusion }),
    ...("clarifyRecipient" in selected && selected.clarifyRecipient && { clarifyRecipient: true }) } : { kind: "clarify" };
}

/**
 * Whether `text` steers the runs going now rather than asking for something new: stop one, some or all of them,
 * ask how they're doing, or correct the newest. Undefined for a new request, including "stop the music" when no run
 * is about music. While Remy is `answering` a question it asked, "cancel" or "no, don't send it" answers that
 * question, so only a stop that names runs or all of them steers.
 */
export function control(text: string, running: Addressable[], answering = false, approval = false): Control | undefined {
  const runs = running.map(steeringTask).sort((a, b) => b.started - a.started);
  if (!runs.length) return undefined;
  const said = text.trim().replace(/[.!?]+$/, "");
  const correction = !answering && REDIRECT.test(said);
  const command = !answering && !approval ? correctedCommand(said) : said;
  const negated = correction && NEGATED.exec(command);
  if (negated && STOP.test(negated[1])) return { kind: "keep" };
  if (stopsThis(said)) return answering ? undefined : { kind: "stop", runs: [runs[0].id] };
  const stop = STOP.exec(command);
  if (stop) {
    const rest = (stop[1] ?? stop[2] ?? "").trim().replace(/^(?:the|my|your)\s+/i, "");
    if (EVERY_WORD.test(rest) && EVERY.test(rest)) return { kind: "stop", runs: runs.map((run) => run.id) };
    if (THIS.test(rest)) return answering ? undefined : { kind: "stop", runs: [runs[0].id] };
    if (approval) {
      const named = addressed(rest.replace(NOT_NOW, "").split(STOP_EXCLUSION).join(" "), runs);
      return named.length ? { kind: "stop", runs: named } : undefined;
    }
    const [all, exception] = rest.split(/\bbut\b/i, 2);
    if (exception !== undefined && EVERY_WORD.test(all) && EVERY.test(all)) return { kind: "clarify" };
    const jobs = runs.filter((run) => !run.approval);
    const action = actionStop(rest, jobs, runs.flatMap((run) => run.approval ? [run.approval] : []));
    if (!action) {
      const named = namedStop(rest, jobs, answering);
      if (!named && !answering && running.some((run) => words(run.label).join(" ") === words(rest).join(" "))) return { kind: "clarify" };
      return named;
    }
    const ids = selectedRuns(runs, action);
    return ids.length ? { kind: "stop", runs: ids, ...(action.clarifyExclusion && { clarifyExclusion: action.clarifyExclusion }),
      ...(action.clarifyRecipient && { clarifyRecipient: true }) } : { kind: "clarify" };
  }
  if (QUESTION.test(said) && PROGRESS.test(said)) {
    const named = addressed(said, runs);
    if (named.length) return { kind: "status", runs: named };
    return /\b(?:agents|everything|all|you|it|things|stuff)\b|^(?:status|update)\b|\bthe status\b/i.test(said) ? { kind: "status", runs: runs.map((run) => run.id) } : undefined;
  }
  if (correction) return { kind: "redirect", run: runs[0].id };
  return undefined;
}

/**
 * What a stop says about steps its runs had already started, which can't be called back: a step on the device goes on,
 * and cua-driver 0.38 can't cancel a run_steps batch partway, so it may still finish on screen. `alone`: one run was
 * stopped, so it's "it".
 */
export function midStep(cut: { name: string; place: string }[], alone: boolean): string {
  if (!cut.length) return "";
  const capital = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);
  if (cut.length === 1) return `${alone ? "It" : capital(cut[0].name)} was partway through a step ${cut[0].place}, so that step may still finish.`;
  return `${capital(listed(cut.map((run) => run.name)))} were partway through steps ${listed([...new Set(cut.map((run) => run.place))])}, so those may still finish.`;
}

/** "A, B and C". */
export function listed(items: string[]): string {
  return items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}
