import { withoutDevice } from "./devices.ts";

export const REQUEST_PREFIX = /^(?:(?:hey remy|remy|please|(?:can|could|would|will) you|i (?:want|need) you to)[,\s]+)+/i;
const CLAUSE_END = /[,;:!?“"—–]|\.(?=\s)|\s-\s/;
export const FILLER = new Set(("hey remy hi hello ok okay so please can could would will you u i me my we our us let lets let's want need like have has "
  + "go and then also just now quickly real quick a an the some this that these those it its to for of on in at by with from "
  + "agent agents background up out back into over about around using via another new other one").split(" "));
export const VERBS = new Set(("find look search book reserve order buy get grab open check make write draft compose send reply answer play put "
  + "add create set start research compare fill plan schedule read show tell help do clean sort organize organise tidy update "
  + "fix review summarize summarise watch track keep pick choose get see figure work handle take sign apply pay cancel move copy "
  + "download upload email text message call price shop browse").split(" "));
const BREAK = new Set("at on in for to from by with near before after under over about tonight today tomorrow and or but while when then than so".split(" "));

const tokens = (text: string) => text.toLowerCase().replace(/[’']/g, "'").split(/[^\p{L}\p{N}']+/u).filter(Boolean);
const wordOf = (token: string) => token.replace(/'s$/, "");
export const words = (text: string) => tokens(text).map(wordOf);

/** A word's rough stem, so "booking", "booked" and "book" match. */
export function stem(word: string): string {
  if (word.length > 5 && word.endsWith("ing")) return word.slice(0, -3);
  if (word.length > 4 && word.endsWith("ed")) return word.slice(0, -2);
  if (word.length > 4 && word.endsWith("es")) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

export const MESSAGING = new Set("reply respond answer email text message dm call ring".split(" "));
export const COMPOSING = new Set("write draft send compose".split(" "));
export const CHANNEL = new Set("email emails mail message messages text texts dm dms note thread chat call".split(" "));
export const NOT_WHO = new Set("latest last recent newest oldest first next previous unread mr mrs ms dr".split(" "));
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

export const QUESTION = /^(?:(?:hey remy|remy|so|and|ok(?:ay)?)[, ]+)*(?:how|what|where|is|are|any|status|update|give me|tell me|check on)\b/i;
export const EVERY_WORD = /\b(?:all|everything|every|both|them|agents)\b/i;
export const REDIRECT = /^(?:no|nope|not that|wrong|actually|wait|i meant|instead)\b[,.!]?\s+(?=\S)/i;
export const NAME_SEPARATOR = /,|&|\band\b|\bplus\b/i;
export const ADDRESS_FILLER = new Set([...FILLER, "stop", "cancel", "kill", "end", "abort", "halt", "quit", "doing", "going", "go", "how", "what", "where",
  "is", "are", "was", "s", "status", "progress", "update", "news", "luck", "far", "done", "yet", "task", "job", "run", "thing"]);

export const nameStem = (word: string) => CHANNEL.has(word) ? word.replace(/s$/, "") : stem(word.replace(/ies$/, "y"));
const meaningful = (word: string) => word !== "ones" && !ADDRESS_FILLER.has(word);
export const termsOf = (raw: string[]) => raw.filter(meaningful).map(nameStem);
const stopTerms = (part: string) => termsOf(words(part));

export interface StopName { words: ReadonlySet<string>; subjects: ReadonlySet<string>; recipients: string[][]; addressed?: string[]; editSpan?: EditSpan; literalRecipients?: string[] }
export interface StopAction extends StopName {
  label: string[]; sending: boolean; completed?: boolean; unknownRecipient?: boolean; resolvingRecipient?: boolean; resolvingChat?: boolean;
  opaqueGroup?: boolean; groupTitle?: string; unresolvedChat?: string; continued?: boolean; unresolvedContinuation?: boolean;
  mailboxes?: string[]; mailboxRecipient?: string[]; possibleRecipients?: string[][];
  mailRequest?: Pick<PendingTask, "requestSubject" | "recipient" | "contact" | "editSpan" | "needsName">;
  mailHold?: { mailboxes: string[]; names: string[][]; needsName?: boolean; ambiguous?: boolean };
  nextRecipient?: number; members?: { alias: string[]; local: string[] }[]; unassigned?: string[][]; following?: string[] | "unresolved";
}

export function stopName(part: string) {
  const raw = tokens(part);
  const owner = raw.findIndex((token) => token.endsWith("'s"));
  const to = raw.findIndex((token) => token === "to" || token === "from");
  return raw.flatMap((token, i) => {
    const word = wordOf(token);
    const person = i <= owner || (to >= 0 && i > to);
    return person || meaningful(word) ? [{ word, person }] : [];
  });
}

export function taskWords(run: Pick<Addressable, "request" | "turn">, bounded: boolean | "send" = false) {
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

export function correctedCommand(text: string) {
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

export function messageAddress(raw: string[]) {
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

export const MAILBOX_TOKEN = /(?<![^\s<>,;:()“”"])[^\s@<>,;:()“”"]+@[\p{L}\p{N}._-]*[\p{L}\p{N}]/gu;
const SEND_TOKEN = new RegExp(String.raw`${MAILBOX_TOKEN.source}|[\p{L}\p{N}']+|[,;&:!?“”"—–]|\.(?=\s)|\s-\s`, "gu");

function sendTokens(text: string) {
  return text.toLowerCase().replace(/[’']/g, "'").match(SEND_TOKEN) ?? [];
}

export function stopParts(text: string, separator: RegExp) {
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

export function stopTask(run: Addressable, competing: boolean) {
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
