import { Refusal } from "./calendar.ts";
import { gmailLabels } from "./gmail-metadata.ts";
import { MAIL_PAGE_SIZE, type MailAccount, type MailAddress, type MailCompose, type MailFile, type MailLabel, type MailMessage, type MailPage, type MailRow, type MailSort, type MailThread, type MailView } from "./mail-contract.ts";
import { gmailMailKind } from "./mail-kind.ts";
import { TEXT_MAX, sameWords, unchanged } from "./saved-replies.ts";

/** One mailbox's Gmail tools: the brain's scoped Composio call, or a stand-in in tests. */
export type MailRun = (tool: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;
export type Raw = Record<string, any>;
export type Recheck = { page?: Raw; replay?: boolean };

/** The Mac's socket refuses a message over 1 MiB, so an answer stays well under it. */
export const FRAME_BYTES = 700_000;
const BODY_CHARS = 400_000;
const INLINE_BYTES = 480_000;
const FULL_READS = 3;

const list = (value: unknown): Raw[] => Array.isArray(value) ? value.filter((item): item is Raw => !!item && typeof item === "object") : [];
const text = (value: unknown) => typeof value === "string" ? value : "";
export const gmailId = (value: unknown): value is string => typeof value === "string" && /^[\w-]{1,128}$/.test(value);
export const jsonBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

function bytes(data: string): Uint8Array<ArrayBuffer> | undefined {
  try {
    return Uint8Array.from(atob(data.replace(/-/g, "+").replace(/_/g, "/").replace(/\s/g, "")), (c) => c.charCodeAt(0));
  } catch {
    return undefined;
  }
}

function decode(data: Uint8Array | undefined, charset = ""): string {
  if (!data) return "";
  if (/^(?:|utf-?8|us-ascii|ascii)$/i.test(charset)) {
    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(data);
    } catch {
      return new TextDecoder(/^utf/i.test(charset) ? "utf-8" : "windows-1252").decode(data);
    }
  }
  try {
    return new TextDecoder(charset).decode(data);
  } catch {
    return new TextDecoder().decode(data);
  }
}

/** A header with RFC 2047 words ("=?utf-8?Q?Caf=C3=A9?=") written out. */
export function headerText(value: unknown): string {
  return text(value).replace(/(=\?[^?\s]+\?[bq]\?[^?]*\?=)\s+(?==\?)/gi, "$1").replace(/=\?([^?\s*]+)(?:\*[^?\s]*)?\?([bq])\?([^?]*)\?=/gi, (_, charset, kind, word) =>
    decode(kind.toLowerCase() === "b" ? bytes(word)
      : Uint8Array.from(word.replace(/_/g, " ").replace(/=([0-9a-f]{2})/gi, (_all: string, hex: string) => String.fromCharCode(parseInt(hex, 16))), (c: string) => c.charCodeAt(0) & 0xff), charset))
    .replace(/[\p{Cc}]+/gu, " ").trim();
}

const EMAIL = /^[^\s<>"(),:;@]+@[^\s<>"(),:;@]+$/;

/** Every address in a To-style header, or in Composio's list of them, once each. */
export function addresses(value: unknown): MailAddress[] {
  const found = new Map<string, MailAddress>();
  for (const header of Array.isArray(value) ? value : [value]) {
    for (const [part] of text(header).matchAll(/(?:"(?:[^"\\]|\\.)*"|<[^>]*>|[^,;"<])+/g)) {
      const angled = /<([^<>]*)>\s*$/.exec(part);
      const email = (angled ? angled[1] : part.replace(/^[^":]*:/, "")).trim();
      if (!EMAIL.test(email)) continue;
      const name = angled ? headerText(part.slice(0, angled.index).trim().replace(/^"(.*)"$/s, "$1").replace(/\\(.)/g, "$1")) : "";
      const key = email.toLowerCase();
      if (!found.has(key)) found.set(key, { name: (name || email).slice(0, 200), email });
    }
  }
  return [...found.values()];
}

const when = (value: unknown): number => {
  const number = typeof value === "number" ? value : /^\d{10,}$/.test(text(value)) ? Number(value) : NaN;
  const at = Number.isFinite(number) ? (number < 1e11 ? number * 1000 : number) : Date.parse(text(value));
  return Number.isFinite(at) && Math.abs(at) <= 8.64e15 ? at : 0;
};

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", zwnj: "", zwj: "", shy: "" };
const unescape = (value: string) => value.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,8}));/gi, (all, decimal, hex, name) => {
  if (name) return ENTITIES[name.toLowerCase()] ?? all;
  const code = decimal ? Number(decimal) : parseInt(hex, 16);
  return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "";
});

/** What an HTML body says, as plain text with its line breaks: for a signature, a summary or a search, never for showing. */
export function htmlText(html: string): string {
  return unescape(html.replace(/<(style|script|head|title)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, "").replace(/<!--[\s\S]*?(?:-->|$)/g, "")
    .replace(/\s+/g, " ").replace(/<(?:br|\/p|\/div|\/tr|\/li|\/h[1-6]|\/blockquote)\b[^<>]*>/gi, "\n").replace(/<[^<>]*>/g, ""))
    .replace(/[^\S\n]+/g, " ").replace(/ ?\n ?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

const HTML = /<(?:!doctype|html|body|head|div|table|p|br|span|a|img)\b[^<>]*>/i;
/** One line, without the invisible padding newsletters put after their preview text. */
const line = (value: string, max: number) => unescape(value).replace(/[\p{Cc}\p{Default_Ignorable_Code_Point}\s]+/gu, " ").trim().slice(0, max);

export const messageId = (raw: Raw) => [raw.messageId, raw.message_id, raw.id].find(gmailId);
export const threadId = (raw: Raw) => [raw.threadId, raw.thread_id].find(gmailId);

function header(raw: Raw, name: string): string | undefined {
  const headers = list(raw.payload?.headers ?? raw.headers);
  return headers.find((one) => text(one.name).toLowerCase() === name)?.value;
}

export const messageAt = (raw: Raw) => when(raw.messageTimestamp ?? raw.internalDate) || when(header(raw, "date"));
const subject = (raw: Raw) => headerText(raw.subject ?? raw.preview?.subject ?? header(raw, "subject")).slice(0, 500);
export const sender = (raw: Raw): MailAddress => addresses(raw.sender ?? raw.from ?? header(raw, "from"))[0]
  ?? { name: headerText(raw.sender ?? raw.from ?? header(raw, "from")).slice(0, 200) || "Unknown", email: "" };
const recipients = (raw: Raw, name: "to" | "cc" | "bcc" | "reply-to") => addresses(header(raw, name) ?? raw[name === "reply-to" ? "replyTo" : name]);

/** Everyone a To-style field names. Unlike `addresses`, whatever it can't read is kept as it's written, so it never passes for nobody. */
function named(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(named);
  if (value && typeof value === "object") return named((value as Raw).email || JSON.stringify(value) + "@");
  // Quoted names and comments can hold anything, even addresses: a comment goes, and a quoted name leaves a backslash, which no address has.
  const field = text(value).replace(/\s+/g, " ").replace(/"(?:[^"\\]|\\.)*"|\((?:[^()\\]|\\.)*\)|\\./g, (one) => one[0] === "(" ? " " : one[0] === '"' ? "\\" : one);
  if (/["()]/.test(field)) return [field];
  return field.split(/[,;]/).filter((part) => /[<>@\\]/.test(part))
    .map((part) => (/^[^<>]*<([^<>]*)> *$/.exec(part)?.[1] ?? part.replace(/^[^:<>@]*:/, "")).trim().replace(/^'(.*)'$/, "$1"));
}

/** Everyone in a message's To, Cc or Bcc, from every place Gmail's answer names them. */
function shown(raw: unknown, field: string): string[] {
  return (Array.isArray(raw) ? raw : [raw]).flatMap((one) => !one || typeof one !== "object" ? [] : [
    ...(text(one.name).toLowerCase() === field ? named(one.value) : []),
    ...Object.entries(one).flatMap(([key, inner]) => key.toLowerCase() === field ? named(inner) : /^(?:payload|headers|data)$/i.test(key) ? shown(inner, field) : []),
  ]);
}

/** How far before a send Gmail's copy may be stamped, for clocks that disagree. A copy that early may be the send or an older email. */
const SLACK_MS = 2 * 60_000;

function nearSent(copies: Raw[], since: number, stamp: (one: Raw) => number) {
  return copies.filter((raw) => {
    const at = (stamp(raw) < Date.now() + 86_400_000 && stamp(raw)) || messageAt(raw);
    return !at || at >= since - SLACK_MS;
  });
}

const sameBody = (mail: Partial<MailCompose>, copy: unknown, text: string) => mail.thread && !mail.forward ? unchanged(copy, text) : sameWords(copy, text);

export function replyPeriod(messages: Raw[], pressed: number, shown?: string[], home?: { at: number; message?: string }) {
  let after = 0, before = Infinity;
  for (const one of messages) {
    const labels = gmailLabels(one);
    if (labels.has("SENT") || labels.has("DRAFT")) continue;
    const at = messageAt(one);
    if (!at) throw new Error("Gmail didn't date the conversation");
    const id = messageId(one);
    const known = at <= pressed && (!shown || !!id && shown.includes(id));
    if (known) after = Math.max(after, at);
    if (!known || (home && (!home.message || id !== home.message) && (at % 1000 ? at : at + 999) >= home.at)) before = Math.min(before, at);
  }
  return { after, before };
}

/**
 * The one of `copies`, his mail in Sent with the same words, that proves an email handed to Gmail at `since` went: no older than that
 * or than the email it answers (`after`), and to nobody else as far as Gmail shows. Throws when a copy may be it and nothing proves that.
 */
export function sentProof(copies: Raw[], mail: Pick<MailCompose, "to"> & Partial<MailCompose> & { revision?: string; forwarded?: string; before?: number; question?: number }, since: number, after = 0, stamp = messageAt): Raw | undefined {
  /** When Gmail says it went, or 0: a time that hasn't come yet is one that was misread. */
  const time = (raw: Raw) => stamp(raw) < Date.now() + 86_400_000 ? stamp(raw) : 0;
  const near = nearSent(copies, since, stamp);
  const lower = (all: string[] = []) => all.map((email) => email.toLowerCase());
  const meant = lower([...mail.to, ...mail.cc ?? [], ...mail.bcc ?? []]);
  const proof = near.find((raw) => {
    const at = time(raw);
    const to = lower(shown(raw, "to"));
    if (mail.text !== undefined) {
      if ((!mail.thread && mail.subject !== undefined && typeof raw.subject !== "string") || !messageId(raw) || !to.length || gmailLabels(raw).has("TRASH") || gmailLabels(raw).has("DRAFT")) return false;
      if (!sameBody(mail, raw.messageText, mail.text) && !(mail.forwarded !== undefined && sameWords(raw.messageText, mail.text + "\n" + mail.forwarded))) return false;
      if (mail.revision && messageId(raw) !== mail.revision) return false;
      if (!mail.forward && !mail.files?.length && !mail.draft_files && carries(raw)) return false;
      for (const field of ["cc", "bcc"] as const) {
        const found = lower(shown(raw, field));
        if (lower(mail[field]).some((email) => !found.includes(email))) return false;
      }
    }
    return at >= since && at >= after
      && [...to, ...lower(shown(raw, "cc")), ...lower(shown(raw, "bcc"))].every((email) => meant.includes(email)) && (!to.length || lower(mail.to).every((email) => to.includes(email)));
  });
  if (!proof && near.length) throw new Error("Nothing says which email that is");
  return proof;
}

async function sentDetail(run: MailRun, row: Raw, id: string, mail: Parameters<typeof sentProof>[1]): Promise<{ raw: Raw; full: Raw; inconsistent: boolean }> {
  const data = await run("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", { message_id: id, format: "full" }) as Raw | undefined;
  const full = answered(data) ?? (Array.isArray(data?.messages) && data.messages.length === 1 ? answered(data.messages[0]) : undefined);
  if (!full || data?.nextPageToken || data?.next_page_token || messageId(full) !== id || !gmailLabels(full).has("SENT") ||
      gmailLabels(full).has("TRASH") || gmailLabels(full).has("DRAFT") || !named(header(full, "to")).some((email) => EMAIL.test(email)) ||
      (threadId(row) && threadId(full) !== threadId(row)) || (mail.thread && !mail.forward && threadId(full) !== mail.thread) ||
      ((!mail.thread || mail.forward) && (typeof full.subject !== "string" || (mail.subject && !full.subject)))) throw new Error("Gmail didn't identify the sent message");
  const body = hasParts(full) || full.payload?.mimeType || full.payload?.parts || full.payload?.body ? parts(full) : undefined;
  const words = body ? body.text : full.messageText;
  if (body?.incomplete || typeof words !== "string" || (!body && !words.trim() && mail.text?.trim())) {
    throw new Error("Gmail didn't return the whole message");
  }
  return { raw: full, full: { ...full, messageText: words }, inconsistent: !!body?.html && !sameBody(mail, htmlText(body.html), words) };
}

export async function sentMessage(run: MailRun, possible: (one: Raw) => boolean, ...args: Parameters<typeof sentProof>): Promise<Raw | undefined> {
  const [copies, mail, since, after = mail.question, stamp = messageAt] = args;
  const near = nearSent(copies, since, stamp);
  if (near.length > 20) throw new Error("Too many sent messages to check");
  let match: Raw | undefined, conflict = false, unmatched = false;
  for (const row of near) {
    const at = stamp(row), id = messageId(row);
    if (!id || !at || at >= Date.now() + 86_400_000) throw new Error("Gmail didn't identify a sent message");
    if (mail.revision && id !== mail.revision) continue;
    const { raw, full, inconsistent } = await sentDetail(run, row, id, mail);
    const time = stamp(full);
    if (!time || time >= Date.now() + 86_400_000 || (time < since) !== (at < since)) throw new Error("Gmail didn't confirm when it went");
    if (mail.question && at < mail.question && time < mail.question && at % 1000 && time % 1000) {
      if (mail.question <= since && (inconsistent || possible(full) || (typeof raw.messageText === "string" && possible(raw)))) unmatched = true;
      continue;
    }
    const to = shown([row, full], "to").map((email) => email.toLowerCase());
    const elsewhere = mail.thread && !mail.forward && mail.to.length === 1 && !mail.cc?.length && !mail.bcc?.length &&
        shown(row, "to").length && new Set(to).size === 1 && EMAIL.test(to[0]) && to[0] !== mail.to[0].toLowerCase() &&
        !shown([row, full], "cc").length && !shown([row, full], "bcc").length;
    if (inconsistent && !elsewhere) throw new Error("Gmail didn't confirm the message body");
    if (!possible(full)) {
      if (typeof raw.messageText === "string" && possible(raw)) throw new Error("Gmail didn't confirm the message body");
      continue;
    }
    if (elsewhere) {
      unmatched = true;
      continue;
    }
    if (mail.question && mail.question % 1000 === 0 && Math.min(at, time) < mail.question + 1000) throw new Error("Gmail didn't confirm which question that answered");
    const lower = Math.min(at, since);
    const summary = mail.thread || typeof row.messageText === "string" ? { ...row, messageText: full.messageText } : row;
    if ((row.subject !== undefined && full.subject !== row.subject) || !sentProof([summary], mail, lower, after, stamp) ||
        !sentProof([full], mail, lower, after, stamp)) throw new Error("Gmail didn't confirm the sent message");
    const later = (date: number) => mail.before !== undefined && date >= (date % 1000 ? mail.before : Math.floor(mail.before / 1000) * 1000);
    if (later(at) !== later(time)) throw new Error("Gmail didn't confirm which question that answered");
    if (at < since || later(at)) unmatched = true;
    else {
      if (match && messageId(match) !== id) conflict = true;
      match = full;
    }
  }
  if (mail.revision && near.length && !match) throw new Error("Gmail didn't confirm the written message");
  if (conflict || (unmatched && !match)) throw new DisputedSent("Gmail couldn't tie the matching mail to this send.");
  return match;
}

export class DisputedSent extends Error {}

export async function sentReply(
  run: MailRun, mail: { to: string[]; thread: string; message?: string; text: string }, since: number, after: number,
  same: (copy: string, text: string) => boolean, stamp: (message: Raw) => number, receipt?: Recheck,
) {
  const data = await run("GMAIL_FETCH_MESSAGE_BY_THREAD_ID", { thread_id: mail.thread }) as Raw | undefined;
  if (!Array.isArray(data?.messages) || data.nextPageToken || data.next_page_token) throw new Error("Gmail didn't list the whole thread.");
  if (receipt) receipt.page = data;
  const messages = list(data.messages);
  if (messages.length !== data.messages.length || messages.some((one) => !Array.isArray(one.labelIds))) throw new Error("Gmail didn't identify the thread's messages.");
  const copies = messages.filter((one) => one.labelIds.includes("SENT"));
  if (receipt?.replay && (!after || !mail.message || !messages.some((one) => messageId(one) === mail.message && messageAt(one) === after))) {
    throw new Error("Gmail didn't confirm the original question");
  }
  const { before } = replyPeriod(messages, since, undefined, { at: receipt?.replay ? after : since, message: after ? mail.message : undefined });
  const possible = (one: Raw) => unchanged(one.messageText, mail.text) || same(one.messageText, mail.text);
  if (receipt?.replay && copies.some((one) => {
    const at = stamp(one);
    return at >= after && at < before && at < since - SLACK_MS && (!text(one.messageText) || possible(one));
  })) throw new DisputedSent("Gmail showed a possible earlier reply outside the check.");
  return !!(await sentMessage(run, possible, copies, { ...mail, before }, since, after, stamp));
}

function snippet(raw: Raw): string {
  const said = text(raw.snippet) || text(raw.preview?.body) || text(raw.messageText);
  return line(HTML.test(said) ? htmlText(said) : said, 200);
}

/** The attachments Composio lists itself, for a list row or a message that came without its parts. */
const attached = (raw: Raw): MailFile[] => list(raw.attachmentList).filter((file) => text(file.filename)).map((file) => ({
  id: text(file.attachmentId), name: headerText(file.filename).slice(0, 255), mime: text(file.mimeType) || "application/octet-stream", ...(Number(file.size) > 0 ? { size: Number(file.size) } : {}),
}));

/** A small file whose bytes Gmail put in the message itself, by where its part is: "part:0.2". */
const PART = /^part:(\d{1,4}(?:\.\d{1,4}){0,12})$/;
const partAt = (raw: Raw, path: string): Raw | undefined => path.split(".").slice(1).reduce<Raw | undefined>((part, n) => list(part?.parts)[Number(n)], raw.payload);

interface Body { incomplete?: true; html?: string; text?: string; files: MailFile[]; inline: Record<string, MailFile> }

/** The parts a mail app shows: the richest body, the files beside it, and the pictures its HTML points at. */
function parts(raw: Raw): Body {
  const found: Body = { files: [], inline: {} };
  const walk = (part: Raw, depth: number, path: string) => {
    if (depth > 12) { found.incomplete = true; return; }
    const mime = text(part.mimeType).toLowerCase();
    const of = (name: string) => text(list(part.headers).find((one) => text(one.name).toLowerCase() === name)?.value);
    const name = headerText(part.filename);
    const attachment = text(part.body?.attachmentId);
    if ((name || attachment) && !mime.startsWith("multipart/")) {
      const file = { id: attachment || `part:${path}`, name: name.slice(0, 255) || "Attachment", mime: mime || "application/octet-stream", ...(Number(part.body?.size) > 0 ? { size: Number(part.body.size) } : {}) };
      const cid = of("content-id").replace(/^<|>$/g, "").trim();
      if (cid && mime.startsWith("image/") && !/^\s*attachment/i.test(of("content-disposition"))) found.inline[cid] = file;
      else found.files.push(file);
      return;
    }
    if (mime === "text/html" || mime === "text/plain") {
      const encoded = part.body?.data;
      const data = typeof encoded === "string" ? bytes(encoded) : undefined;
      if (!data || (encoded && !data.length) || (part.body?.size != null && Number(part.body.size) !== data.length)) {
        found.incomplete = true;
        return;
      }
      const key = mime === "text/html" ? "html" : "text";
      const body = decode(data, /;\s*charset\s*=\s*"?([^\s";]+)/i.exec(of("content-type"))?.[1]);
      found[key] = found[key] === undefined ? body : `${found[key]}${key === "html" ? "<br>" : "\n\n"}${body}`;
    } else if ((!mime.startsWith("multipart/") && !list(part.parts).length) || part.body?.data || part.body?.size > 0) found.incomplete = true;
    list(part.parts).forEach((inner, n) => walk(inner, depth + 1, `${path}.${n}`));
  };
  if (raw.payload && typeof raw.payload === "object") walk(raw.payload, 0, "0");
  const html = found.html;
  if (html !== undefined) {
    for (const [cid, file] of Object.entries(found.inline)) {
      if (html.includes(`cid:${cid}`) || html.includes(`cid:${encodeURIComponent(cid)}`)) continue;
      delete found.inline[cid];
      found.files.push(file);
    }
  } else {
    found.files.push(...Object.values(found.inline));
    found.inline = {};
  }
  return found;
}

const hasParts = (raw: Raw) => Boolean(raw.payload && (typeof raw.payload.body?.data === "string" || /^text\/(plain|html)$/i.test(raw.payload.mimeType) || list(raw.payload.parts).length));

function message(raw: Raw, whole: boolean): MailMessage | undefined {
  const id = messageId(raw);
  if (!id) return;
  const labels = [...gmailLabels(raw)];
  const body: Body = hasParts(raw) ? parts(raw) : { files: attached(raw), inline: {} };
  if (body.html && body.text === "") delete body.text;
  if (labels.includes("DRAFT") && (body.incomplete || (!body.text && !body.html && hasParts(raw) && text(raw.messageText).trim()))) {
    delete body.text;
    delete body.html;
  } else if (whole && typeof raw.messageText === "string" && (!labels.includes("DRAFT") || raw.messageText.trim()) && body.html === undefined && body.text === undefined) {
    const said = text(raw.messageText);
    body[HTML.test(said) ? "html" : "text"] = said;
  }
  const clipped = [body.html, body.text].some((value) => (value?.length ?? 0) > BODY_CHARS);
  const people = { to: recipients(raw, "to"), cc: recipients(raw, "cc"), bcc: recipients(raw, "bcc") };
  const { to, cc, bcc } = people;
  const hidden = labels.includes("DRAFT") && (["to", "cc", "bcc"] as const).reduce((count, field) => {
    const known = new Set(people[field].map((one) => one.email.toLowerCase()));
    return count + new Set(shown(raw, field).map((email) => email.toLowerCase()).filter((email) => !known.has(email))).size;
  }, 0);
  const reply = recipients(raw, "reply-to");
  const from = sender(raw);
  return {
    id, from: { ...from, ...(labels.includes("SENT") || labels.includes("DRAFT") ? { you: true as const } : {}) }, to, cc, ...(hidden ? { hidden } : {}),
    ...(bcc.length ? { bcc } : {}), ...(reply.length && reply.some(({ email }) => email.toLowerCase() !== from.email.toLowerCase()) ? { reply_to: reply } : {}),
    at: messageAt(raw), labels, snippet: snippet(raw), files: body.files,
    ...(body.html !== undefined ? { html: body.html.slice(0, BODY_CHARS) } : {}), ...(body.text !== undefined ? { text: body.text.slice(0, BODY_CHARS) } : {}),
    ...(Object.keys(body.inline).length ? { inline: body.inline } : {}), ...(clipped ? { clipped: true as const } : {}),
    ...(labels.includes("DRAFT") ? { draft: "" } : {}),
    ...(body.html === undefined && body.text === undefined ? { more: true as const } : {}),
  };
}

/** Whether a message has files or pictures. */
export function carries(raw: Raw): boolean {
  const { files, inline } = message(raw, true) ?? { files: [] };
  return files.length > 0 || Boolean(inline) || attached(raw).length > 0;
}

export function draftBody(raw: Raw) {
  const body = message(raw, false);
  if (body?.labels.includes("DRAFT") && !body.labels.includes("TRASH") && !body.hidden && !body.more && !body.clipped) return body;
}

export function readableDraft(raw: Raw) {
  return !!draftBody(raw);
}

export function plainDraft(raw: Raw, words: string): boolean {
  const body = message(raw, false);
  return raw.messageText === words && body?.text === words && !body.hidden && !body.clipped && !body.html && !carries(raw);
}

/** Whether a message goes to this one address, with no copies, files or pictures. */
export function onlyTo(raw: Raw, email: string | null): boolean {
  const { to, cc, bcc = [], files, inline, hidden } = message(raw, true) ?? { to: [], cc: [], files: [] };
  return !hidden && to.length === 1 && (email === null || to[0].email.toLowerCase() === email) && !cc.length && !bcc.length && !files.length && !inline && !attached(raw).length;
}

const bare = ({ html: _html, text: _text, inline: _inline, clipped: _clipped, ...rest }: MailMessage): MailMessage => ({ ...rest, more: true });

function fewer(message: MailMessage, most: number): MailMessage {
  const cut = { to: message.to.slice(0, most), cc: message.cc.slice(0, most), ...(message.bcc ? { bcc: message.bcc.slice(0, most) } : {}) };
  const count = (one: Pick<MailMessage, "to" | "cc" | "bcc">) => one.to.length + one.cc.length + (one.bcc?.length ?? 0);
  const left = count(message) - count(cut);
  return left ? { ...message, ...cut, hidden: (message.hidden ?? 0) + left } : message;
}

/** Leaves out bodies, then long recipient lists, then whole messages, oldest first each time, until the answer fits the Mac's socket. */
export function fitThread(thread: MailThread, limit = FRAME_BYTES): MailThread {
  const messages = [...thread.messages];
  let size = jsonBytes(thread);
  for (const shrink of [bare, (one: MailMessage) => fewer(one, 20), (one: MailMessage) => fewer(one, 3)]) {
    for (let i = 0; i < messages.length && size > limit; i++) {
      const smaller = shrink(messages[i]);
      size -= jsonBytes(messages[i]) - jsonBytes(smaller);
      messages[i] = smaller;
    }
  }
  let older = 0;
  while (size > limit && messages.length > 1) {
    size -= jsonBytes(messages.shift()) + 1;
    older++;
  }
  return { ...thread, messages, ...(older ? { older } : {}) };
}

/** One page of a mailbox, its messages joined into conversations, newest first. */
export async function mailPage(run: MailRun, account: string, view: MailView, cursor?: string, signal?: AbortSignal, sorting?: () => Promise<Sorter>): Promise<MailPage> {
  const label = view.label;
  const query = view.query?.trim();
  const sorter = soon(sorting?.());
  const data = await run("GMAIL_FETCH_EMAILS", {
    max_results: MAIL_PAGE_SIZE, include_payload: false, verbose: false, include_spam_trash: label === "SPAM" || label === "TRASH",
    ...(label ? { label_ids: [label] } : {}), ...(query ? { query } : {}), ...(cursor ? { page_token: cursor } : {}),
  }, signal) as Raw | null;
  if (!data || (!Array.isArray(data.messages) && data.messages != null)
    || (!Array.isArray(data.messages) && (data.resultSizeEstimate ?? data.result_size_estimate) !== 0)) throw new Error("Gmail did not return a message list");
  const next = [data.nextPageToken, data.next_page_token].map(text).find(Boolean);
  const threads = new Map<string, Raw[]>();
  for (const raw of list(data.messages)) {
    const id = messageId(raw);
    const thread = threadId(raw) ?? id;
    if (!id || !thread) continue;
    const rest = threads.get(thread) ?? [];
    if (!rest.some((one) => messageId(one) === id)) threads.set(thread, [...rest, raw]);
  }
  const sort = threads.size ? sorter.now() ?? await sorter.wait() : sorted;
  const rows = [...threads].map(([id, raws]) => row(id, account, raws, sort)).sort((a, b) => b.at - a.at);
  return { account, rows, ...(next ? { next } : {}) };
}

function row(id: string, account: string, raws: Raw[], sort: Sorter): MailRow {
  const messages = raws.sort((a, b) => messageAt(a) - messageAt(b));
  const newest = messages[messages.length - 1];
  const labels = new Set(messages.flatMap((raw) => [...gmailLabels(raw)]));
  const said = sort(messages);
  const people = new Map<string, MailRow["people"][number]>();
  for (const raw of messages) {
    const own = gmailLabels(raw);
    const you = own.has("SENT") || own.has("DRAFT");
    const from = sender(raw);
    const key = you ? "you" : from.email.toLowerCase() || from.name;
    if (!people.has(key)) people.set(key, { ...from, ...(you ? { you: true as const } : {}) });
  }
  if ([...people.values()].every((one) => one.you)) {
    for (const one of messages.flatMap((raw) => recipients(raw, "to")).slice(0, 20)) people.set(`to:${one.email.toLowerCase()}`, { ...one, to: true });
  }
  return {
    id, account, subject: subject(messages[0]) || subject(newest), people: [...people.values()], snippet: snippet(newest), at: messageAt(newest),
    unread: labels.has("UNREAD"), starred: labels.has("STARRED"), labels: [...labels], messages: messages.map((raw) => messageId(raw)!),
    ...(messages.some((raw) => attached(raw).length) ? { files: true as const } : {}), ...(labels.has("DRAFT") ? { draft: true as const } : {}),
    ...(said ? { sort: said } : {}),
  };
}

/** What Remy says of a conversation, from its messages oldest first. */
export type Sorter = (messages: Raw[]) => MailSort | undefined;

/** The mail doesn't wait long for its sorting: the next read has it. */
const SORT_MS = 1_000;
function soon(wanted?: Promise<Sorter>) {
  let found = wanted ? undefined : sorted;
  void wanted?.then((sorter) => { found = sorter; }, () => { found = sorted; });
  return { now: () => found, wait: () => new Promise<Sorter>((resolve) => {
    const timer = setTimeout(() => resolve(sorted), SORT_MS);
    void wanted?.then(resolve, () => resolve(sorted)).finally(() => clearTimeout(timer));
  }) };
}

/** The kind of the newest message somebody else wrote. */
function sorted(messages: Raw[]): MailSort | undefined {
  const incoming = messages.filter((raw) => !["SENT", "DRAFT"].some((label) => gmailLabels(raw).has(label))).pop();
  const from = incoming && sender(incoming);
  return incoming && from?.email ? { kind: gmailMailKind(incoming, { name: from.name, handle: from.email }).kind } : undefined;
}

const answered = (data: unknown): Raw | undefined => {
  const value = data as Raw | null | undefined;
  return [value, value?.message, value?.response_data, value?.data].find((one) => one && typeof one === "object" && messageId(one));
};

/** Gmail answered without the message, or without its words: that email is the trouble, not the mailbox. */
export class NoWords extends Error { constructor() { super("Gmail did not return that message"); } }

/** What a message is called, for telling its forward apart from other mail to the same person. */
export async function forwardSource(run: MailRun, id: string) {
  const raw = answered(await run("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", { message_id: id, format: "full" }));
  if (!raw || messageId(raw) !== id) throw new Error("Gmail did not return that message");
  return { subject: subject(raw), text: typeof raw.messageText === "string" ? raw.messageText : undefined };
}

function approvedDraft(raw: Raw, body: MailMessage, approved: MailCompose) {
  const matches = (text: unknown) => typeof text === "string" && text.replace(/\r\n/g, "\n") === approved.text.replace(/\r\n/g, "\n");
  if (body.html !== undefined || !matches(body.text) || (raw.messageText !== undefined && !matches(raw.messageText))) return false;
  if (approved.thread ? threadId(raw) !== approved.thread : subject(raw) !== approved.subject) return false;
  return (["to", "cc", "bcc"] as const).every((field) => {
    const expected = (approved[field] ?? []).map((email) => email.toLowerCase()).sort();
    const actual = (body[field] ?? []).map(({ email }) => email.toLowerCase()).sort();
    return actual.length === expected.length && actual.every((email, i) => email === expected[i]);
  });
}

/** One message with its whole body. */
export async function mailBody(run: MailRun, id: string, signal?: AbortSignal, approved?: MailCompose): Promise<MailMessage> {
  const raw = answered(await run("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", { message_id: id, format: "full" }, signal));
  const found = raw && message(raw, true);
  if (!raw || !found || found.id !== id || (approved && !approvedDraft(raw, found, approved))) throw new NoWords();
  if (jsonBytes(found) <= FRAME_BYTES) return found;
  if (found.html !== undefined && found.text !== undefined) delete found.text;
  const key = found.html !== undefined ? "html" : "text";
  while (jsonBytes(found) > FRAME_BYTES && found[key]) {
    found[key] = found[key]!.slice(0, Math.floor(found[key]!.length / 2));
    found.clipped = true;
  }
  return found;
}

/** Gmail answered, but not with a conversation Remy can be sure is all of it: `found` is what there was. */
class Unproven extends Error {
  constructor(message: string, readonly found: Raw[]) { super(message); }
}
const oldestFirst = (found: Map<string, Raw>) => [...found.values()].sort((a, b) => messageAt(a) - messageAt(b));

/** Every message Gmail has for a conversation, oldest first. With `whole`, one too long to read to its end fails. */
export async function threadMessages(run: MailRun, thread: string, signal?: AbortSignal, whole = false): Promise<Raw[]> {
  const found = new Map<string, Raw>();
  const seen = new Set<string>();
  let cursor = "";
  for (let page = 0; page < 5; page++) {
    const data = await run("GMAIL_FETCH_MESSAGE_BY_THREAD_ID", { thread_id: thread, ...(cursor ? { page_token: cursor } : {}) }, signal) as Raw | null;
    if (!Array.isArray(data?.messages)) throw new Unproven("Gmail did not return that conversation", oldestFirst(found));
    const messages = list(data.messages);
    if (whole && (messages.length !== data.messages.length || messages.some((raw) => !messageId(raw)))) throw new Error("Gmail did not identify every message in that conversation");
    for (const raw of messages) {
      const id = messageId(raw);
      if (id && !found.has(id)) found.set(id, raw);
    }
    cursor = [data.nextPageToken, data.next_page_token].map(text).find(Boolean) ?? "";
    if (!cursor || seen.has(cursor)) break;
    seen.add(cursor);
  }
  if (whole && cursor) throw new Unproven("Gmail did not return all of that conversation", oldestFirst(found));
  return oldestFirst(found);
}

/** Told of the unsent drafts in a conversation, says which are over and so aren't shown, and which version his reply is. */
export type Drafts = (drafts: { id?: string; message: string; text: string }[]) => { over: boolean[]; saved?: number; saved_draft?: string };

/** A whole conversation. A message Gmail sent without its parts is read again when it's one he'll see open, and left for mail.body otherwise. */
export async function mailThread(run: MailRun, account: string, thread: string, signal?: AbortSignal, sorting?: () => Promise<Sorter>, unsent?: Drafts): Promise<MailThread> {
  const sorter = soon(sorting?.());
  const raws = await threadMessages(run, thread, signal);
  if (!raws.length) throw new Error("Gmail did not return that conversation");
  const drafts = raws.some((raw) => gmailLabels(raw).has("DRAFT")) ? draftIds(run, signal).catch(() => new Map<string, string>()) : undefined;
  const open = new Set(raws.filter((raw, i) => !hasParts(raw) && (i === raws.length - 1 || gmailLabels(raw).has("UNREAD"))).slice(-FULL_READS).map(messageId));
  const messages = await Promise.all(raws.map(async (raw) => {
    if (open.has(messageId(raw))) return mailBody(run, messageId(raw)!, signal).catch((error) => {
      if (error instanceof Refusal) throw error;
      return message(raw, !gmailLabels(raw).has("DRAFT"));
    });
    return message(raw, hasParts(raw));
  }));
  const ids = await drafts;
  const sort = (sorter.now() ?? await sorter.wait())(raws);
  const written = raws.filter((raw) => gmailLabels(raw).has("DRAFT") && !gmailLabels(raw).has("TRASH"));
  const { over, ...his } = unsent?.(written.map((raw) => ({ id: ids?.get(messageId(raw)!), message: messageId(raw)!, text: text(raw.messageText ?? raw.preview?.body) }))) ?? { over: [] };
  const hidden = new Set(written.filter((_, i) => over[i]).map(messageId));
  const all = messages.filter((one): one is MailMessage => one !== undefined && !hidden.has(one.id)).map((one) => one.draft === undefined ? one : { ...one, draft: ids?.get(one.id) ?? "" });
  const kept = all.some((one) => !one.labels.includes("TRASH")) ? all.filter((one) => !one.labels.includes("TRASH")) : all;
  return fitThread({ id: thread, account, subject: subject(raws[0]), labels: [...new Set(raws.flatMap((raw) => hidden.has(messageId(raw)) ? [] : [...gmailLabels(raw)]))], messages: kept, seen: delivered(raws).map((raw) => messageId(raw)!),
    ...(sort ? { sort } : {}), ...his });
}

/** A conversation's messages with whatever words Gmail gave for each, for Remy to read rather than for showing. */
export async function mailWords(run: MailRun, thread: string, signal?: AbortSignal): Promise<{ subject: string; messages: MailMessage[]; /** Every message there is, for `unseen`. */ seen: string[] }> {
  const all = await threadMessages(run, thread, signal);
  const kept = all.filter((raw) => !gmailLabels(raw).has("TRASH"));
  const raws = kept.length ? kept : all;
  return { subject: raws[0] ? subject(raws[0]) : "", messages: raws.flatMap((raw) => message(raw, true) ?? []), seen: delivered(all).map((raw) => messageId(raw)!) };
}

/** A draft gets quoted by nothing, and sending it makes it a new message. */
const delivered = (raws: Raw[]) => raws.filter((raw) => !gmailLabels(raw).has("DRAFT"));
const UNSEEN_MS = 10_000;

/** A reply he writes or approves himself, rather than one of a bot's. */
export interface HisReply {
  replacing?: boolean;
  nativeTo?: string;
  /** Ends "Priya wrote …": what he had done by then. */
  after: string;
  /** The newest he had been told of: when he was asked, or when the email he answers came. Whatever is dated by then, or not dated, he isn't held for. */
  at?: number;
  /** When he was asked, if `at` is earlier. */
  asked?: number;
}
/** An unsent draft in a conversation. Gmail gives it a new `id` whenever its words change. */
export interface UnsentDraft { id: string; text: string; plain?: boolean }

export function draftChoices(drafts: Raw[], recipient: string): UnsentDraft[] {
  return drafts.map((message) => {
    const text = String(message.messageText ?? message.preview?.body ?? "");
    const plain = drafts.length === 1 && gmailId(message.messageId) && !gmailLabels(message).has("TRASH") &&
      text.length <= TEXT_MAX && !unchanged(text, "") && plainDraft(message, text) && onlyTo(message, recipient);
    return { id: String(message.messageId ?? ""), text, plain };
  });
}
/** Which of a conversation's unsent drafts he wrote himself, so that a reply waits for them. */
export type HisDrafts = (drafts: UnsentDraft[]) => UnsentDraft[] | Promise<UnsentDraft[]>;
/** Whether he took everything out of a draft, going by all Gmail gives of it. */
const emptied = (raw: Raw) => {
  const body = message(raw, false);
  if (!body || body.more || body.clipped) return false;
  const { text: plain, html = "" } = body;
  return (raw.attachmentList === undefined || (Array.isArray(raw.attachmentList) && !raw.attachmentList.length)) &&
    [raw.messageText, raw.preview?.body].every((said) => typeof said === "string" && !said.trim()) && !plain?.trim() && !htmlText(html).trim() && !carries(raw);
};
/** Why a reply can't go: `why` alone, or as a sentence in `text`. `seen` is every message there is now and `newer` the ones he wasn't shown, oldest first. `drafts` is every unsent one, when it waits for his. */
export interface Held { why: string; text: string; seen: string[]; newer: Raw[]; drafts?: UnsentDraft[] }
const held = (why: string, seen: string[] = [], newer: Raw[] = []): Held => ({ why, text: `${why}, so nothing was sent`, seen, newer });

/**
 * Why a reply he said yes to can't go. Gmail's reply action quotes the newest message there is, and nothing turns that
 * off, so his yes covers only a conversation that has no message besides `seen`, those from when he was asked.
 * His own reply isn't held for mail he sent himself, nor because Gmail's answer can't be proven to be all of it, or he could never answer a very long one.
 * With `written`, it also waits for a draft he began there himself, and goes only when Gmail listed something to look for one in.
 */
export async function unseen(run: MailRun, thread: string, seen: string[] = [], signal?: AbortSignal, his?: HisReply, written?: HisDrafts, revision?: string, files?: MailFile[], approved?: MailCompose): Promise<Held | undefined> {
  const timeout = AbortSignal.timeout(UNSEEN_MS);
  const limit = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const all = (his || seen.length) && await threadMessages(run, thread, limit, true).catch((error) => {
    if (!his || his.replacing || !(error instanceof Unproven) || (written && !error.found.length)) return undefined;
    console.warn(JSON.stringify({ event: "gmail_thread_unproven", stage: "reply", messages: error.found.length }));
    return error.found;
  });
  if (!all || ((!his || written) && !all.length) || (his?.replacing && all.some((raw) => !Array.isArray(raw.labelIds)))) return held("That conversation couldn't be read");
  if (revision) {
    const raw = all.find((one) => messageId(one) === revision), body = raw && draftBody(raw);
    if (!body || (approved && !approvedDraft(raw!, body, approved)) || (files && (body.inline || JSON.stringify(files) !== JSON.stringify(body.files)))) return held("You changed this draft somewhere else");
  }
  const there = delivered(all);
  const from = (raw: Raw) => sender(raw).email.toLowerCase();
  const me = new Set(there.filter((raw) => gmailLabels(raw).has("SENT")).map(from).filter(Boolean));
  const own = (raw: Raw) => gmailLabels(raw).has("SENT") || (!gmailLabels(raw).size && me.has(from(raw)));
  const newer = there.filter((raw) => !seen.includes(messageId(raw)!) && (!his || (!own(raw) && (his.at === undefined || messageAt(raw) > his.at))));
  const last = newer.at(-1);
  if (!last) {
    const unsent = written ? all.filter((raw) => gmailLabels(raw).has("DRAFT") && !gmailLabels(raw).has("TRASH") && (his?.replacing || !emptied(raw))) : [];
    const drafts = unsent.map((raw) => ({ id: messageId(raw)!, text: text(raw.messageText ?? raw.preview?.body) }));
    if (!drafts.length) return undefined;
    if (!(await written!(drafts)).length) {
      if (his?.nativeTo === undefined) return undefined;
      if (unsent.length === 1 && plainDraft(unsent[0], drafts[0].text) && onlyTo(unsent[0], his.nativeTo)) {
        if (revision === drafts[0].id) return undefined;
        const ids = await draftIds(run, limit).catch(() => undefined);
        if (ids?.get(drafts[0].id)) return unseen(run, thread, seen, limit, his, written, drafts[0].id);
      }
    }
    const why = "You have an unsent draft in that conversation";
    return { ...held(why, there.map((raw) => messageId(raw)!)), text: `${why}, so nothing was sent. Finish or delete it in Gmail first`, drafts };
  }
  const { name, email } = sender(last);
  const who = gmailLabels(last).has("SENT") ? "You" : name && !name.includes("@") ? name.slice(0, 60) : email || "Someone";
  const after = his?.asked !== undefined && messageAt(last) <= his.asked ? "the email you're answering" : his?.after ?? "you were asked";
  return held(`${who} wrote after ${after}`, there.map((raw) => messageId(raw)!), newer);
}

/** The words of his latest sent mail, all of it or only to one address, newest first. */
export async function sentWords(run: MailRun, max: number, to?: string, signal?: AbortSignal): Promise<string[]> {
  const data = await run("GMAIL_FETCH_EMAILS", { query: `in:sent${to ? ` to:${to}` : ""}`, max_results: max, include_payload: false, verbose: true }, signal) as Raw | null;
  return list(data?.messages).filter((raw) => gmailLabels(raw).has("SENT")).map((raw) => text(raw.messageText)).map((said) => HTML.test(said) ? htmlText(said) : said).filter((said) => said.trim());
}

/** Gmail's draft id for each draft message, which its message id can't stand in for. */
export async function draftIds(run: MailRun, signal?: AbortSignal): Promise<Map<string, string>> {
  return (await draftIndex(run, signal)).ids;
}

export async function draftIndex(run: MailRun, signal?: AbortSignal) {
  const data = await run("GMAIL_LIST_DRAFTS", { max_results: 100, verbose: false }, signal) as Raw | null;
  const rows = list(data?.drafts).map((draft) => ({
    id: draft.id,
    messages: new Set([draft.message?.id, draft.message?.messageId, draft.messageId, draft.message_id].filter(gmailId)),
  }));
  const ids = new Map(rows.flatMap(({ id, messages }) => {
    const [message] = messages;
    if (typeof id !== "string" || !message || messages.size !== 1 || rows.filter((one) => one.id === id || one.messages.has(message)).length !== 1) return [];
    return [[message, id] as [string, string]];
  }));
  const complete = !!data && Array.isArray(data.drafts) && data.drafts.length === rows.length && rows.length < 100 &&
    rows.every(({ id }) => gmailId(id)) && !data.nextPageToken && !data.next_page_token;
  return { ids, missing: (id: string) => complete && !rows.some((one) => one.id === id) };
}

/** The draft Gmail says it has just written, and the message in it, when it names both. */
export function draftMade(data: unknown): { draft: string; message: string } | undefined {
  const value = data as Raw | null | undefined;
  const made = [value, value?.data, value?.response_data, value?.data?.response_data].find((one) => typeof one?.id === "string" && gmailId(one.message?.id));
  return made && { draft: made.id, message: made.message.id };
}

const HIDDEN_LABELS = /^(?:UNREAD|CHAT|[A-Z]+_(?:STAR|CIRCLE|SQUARE|CHECK|BANG|INFO|GUILLEMET|QUESTION))$/;

function mailLabels(data: unknown): MailLabel[] {
  const labels = (data as Raw | null)?.labels;
  if (!Array.isArray(labels)) throw new Error("Gmail did not return its labels");
  return list(labels).flatMap((label): MailLabel[] => {
    if (typeof label.id !== "string" || !label.id || HIDDEN_LABELS.test(label.id) || label.labelListVisibility === "labelHide") return [];
    const unread = Number(label.threadsUnread ?? label.messagesUnread);
    return [{ id: label.id, name: text(label.name).slice(0, 225) || label.id, kind: text(label.type).toLowerCase() === "user" ? "user" : "system", ...(Number.isSafeInteger(unread) && unread >= 0 ? { unread } : {}) }];
  });
}

/** One mailbox: its labels with what's unread, and who he is there. Only the labels have to answer. */
export async function mailAccount(run: MailRun, key: string, signal?: AbortSignal): Promise<MailAccount> {
  const [labels, me] = await Promise.all([
    run("GMAIL_LIST_LABELS", { include_details: true }, signal).then(mailLabels).catch(async (error) => {
      if (signal?.aborted) throw error;
      return mailLabels(await run("GMAIL_LIST_LABELS", {}, signal));
    }),
    mailSender(run, signal),
  ]);
  return { key, labels, ...me };
}

/** Who mail sent from this mailbox comes from. */
export async function mailSender(run: MailRun, signal?: AbortSignal): Promise<Pick<MailAccount, "address" | "name" | "signature">> {
  const [sendAs, profile] = await Promise.all([
    run("GMAIL_LIST_SEND_AS", {}, signal).catch(() => undefined) as Promise<Raw | undefined>,
    run("GMAIL_GET_PROFILE", {}, signal).catch(() => undefined) as Promise<Raw | undefined>,
  ]);
  const identities = list(sendAs?.sendAs ?? sendAs?.send_as);
  const me = identities.find((one) => one.isDefault) ?? identities.find((one) => one.isPrimary) ?? identities[0];
  const address = addresses(me?.sendAsEmail)[0]?.email ?? addresses(profile?.emailAddress ?? profile?.email_address)[0]?.email;
  const name = headerText(me?.displayName);
  const signature = htmlText(text(me?.signature)).slice(0, 2000);
  return { ...(address ? { address } : {}), ...(name ? { name } : {}), ...(signature ? { signature } : {}) };
}

/** The https link in Composio's answer for a file, wherever its version of the tool puts it. */
function fileUrl(data: unknown, depth = 0): string | undefined {
  if (!data || typeof data !== "object" || depth > 4) return;
  for (const key of ["s3url", "s3_url", "download_url", "url", "uri"]) if (/^https:\/\//.test(text((data as Raw)[key]))) return (data as Raw)[key];
  for (const inner of Object.values(data)) {
    const found = fileUrl(inner, depth + 1);
    if (found) return found;
  }
}

const PICTURE = /^image\/(?:png|jpe?g|gif|webp|avif|bmp|heic)$/;
function dataUrl(mime: string, data: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < data.length; i += 0x8000) binary += String.fromCharCode(...data.subarray(i, i + 0x8000));
  return `data:${/^[\w.+-]+\/[\w.+-]+$/.test(mime) ? mime : "application/octet-stream"};base64,${btoa(binary)}`;
}

/** A link that downloads one attachment. A picture inside a message, and a file Gmail put in the message itself, come as a data: URL. */
export async function mailFile(run: MailRun, message: string, file: MailFile, inline: boolean, signal?: AbortSignal, send: typeof fetch = (input, init) => fetch(input, init)) {
  const name = file.name.replace(/[/\\\p{Cc}]/gu, "_").slice(0, 255) || "Attachment";
  const part = PART.exec(file.id)?.[1];
  if (part) {
    if (inline && !PICTURE.test(file.mime)) throw new Error("Not a picture Remy shows");
    const raw = answered(await run("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", { message_id: message, format: "full" }, signal));
    const said = raw && partAt(raw, part)?.body?.data;
    const data = typeof said === "string" ? bytes(said) : undefined;
    if (!data) throw new Error("Gmail did not return that file");
    if (data.length > INLINE_BYTES) throw new Refusal("That file is too large to open here");
    return { name, mime: file.mime, url: dataUrl(file.mime, data) };
  }
  const url = fileUrl(await run("GMAIL_GET_ATTACHMENT", { message_id: message, attachment_id: file.id, file_name: name }, signal));
  if (!url) throw new Error("Gmail did not return that file");
  if (!inline) return { name, mime: file.mime, url };
  if (!PICTURE.test(file.mime)) throw new Error("Not a picture Remy shows");
  const reply = await send(url, { signal });
  if (!reply.ok || Number(reply.headers.get("content-length") ?? 0) > INLINE_BYTES) throw new Error("The picture is too large");
  const data = new Uint8Array(await reply.arrayBuffer());
  if (data.length > INLINE_BYTES) throw new Error("The picture is too large");
  return { name, mime: file.mime, url: dataUrl(file.mime, data) };
}
