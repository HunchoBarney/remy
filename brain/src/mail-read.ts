import { Refusal } from "./calendar-store.ts";
import { gmailLabels, type GmailRow, isGmailRow } from "./gmail-metadata.ts";
import { MAIL_PAGE_SIZE, type MailAccount, type MailAddress, type MailCompose, type MailFile, type MailLabel, type MailMessage, type MailPage, type MailRow, type MailSort, type MailThread, type MailView } from "./mail-contract.ts";
import { sha256 } from "./homes.ts";
import { gmailMailKind } from "./mail-kind.ts";

/** One mailbox's Gmail tools: the brain's scoped Composio call, or a stand-in in tests. */
export type MailRun = (tool: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;
export type Raw = GmailRow;

/** The Mac's socket refuses a message over 1 MiB, so an answer stays well under it. */
export const FRAME_BYTES = 700_000;
const BODY_CHARS = 400_000;
const INLINE_BYTES = 480_000;
const FULL_READS = 3;

const list = (value: unknown): Raw[] => Array.isArray(value) ? value.filter(isGmailRow) : [];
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

export function sentReceipt(raw: unknown, expected?: string): raw is Raw {
  if (!isGmailRow(raw)) return false;
  const thread = threadId(raw);
  if (expected && thread && thread !== expected) return false;
  return raw.labelIds == null ? Boolean(messageId(raw) && thread) : gmailLabels(raw).has("SENT");
}

function header(raw: Raw, name: string): unknown {
  const headers = list(raw.payload?.headers ?? raw.headers);
  return headers.find((one) => text(one.name).toLowerCase() === name)?.value;
}

export const messageAt = (raw: Raw) => when(raw.messageTimestamp ?? raw.internalDate) || when(header(raw, "date"));
export function messageThrough(raw: Raw) {
  const stamp = raw.messageTimestamp ?? raw.internalDate;
  const at = messageAt(raw);
  return at && /^\d{10}$/.test(String(stamp)) ? at + 999 : at;
}

const subject = (raw: Raw) => headerText(raw.subject ?? raw.preview?.subject ?? header(raw, "subject")).slice(0, 500);
export const sender = (raw: Raw): MailAddress => addresses(raw.sender ?? raw.from ?? header(raw, "from"))[0]
  ?? { name: headerText(raw.sender ?? raw.from ?? header(raw, "from")).slice(0, 200) || "Unknown", email: "" };
const recipients = (raw: Raw, name: "to" | "cc" | "bcc" | "reply-to") => addresses(header(raw, name) ?? raw[name === "reply-to" ? "replyTo" : name]);

/** Everyone a To-style field names. Unlike `addresses`, whatever it can't read is kept as it's written, so it never passes for nobody. */
function named(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(named);
  if (isGmailRow(value)) return named(value.email || JSON.stringify(value) + "@");
  // Quoted names and comments can hold anything, even addresses: a comment goes, and a quoted name leaves a backslash, which no address has.
  const field = text(value).replace(/\s+/g, " ").replace(/"(?:[^"\\]|\\.)*"|\((?:[^()\\]|\\.)*\)|\\./g, (one) => one[0] === "(" ? " " : one[0] === '"' ? "\\" : one);
  if (/["()]/.test(field)) return [field];
  return field.split(/[,;]/).filter((part) => /[<>@\\]/.test(part))
    .map((part) => (/^[^<>]*<([^<>]*)> *$/.exec(part)?.[1] ?? part.replace(/^[^:<>@]*:/, "")).trim().replace(/^'(.*)'$/, "$1"));
}

function headerValues(raw: unknown, matches: (key: string) => boolean): unknown[] {
  return (Array.isArray(raw) ? raw : [raw]).flatMap((one) => !isGmailRow(one) ? [] : [
    ...(matches(text(one.name)) ? [one.value] : []),
    ...Object.entries(one).flatMap(([key, inner]) => matches(key) ? [inner] : /^(?:payload|headers|data)$/i.test(key) ? headerValues(inner, matches) : []),
  ]);
}

/** Everyone in a message's To, Cc or Bcc, from every place Gmail's answer names them. */
function shown(raw: unknown, field: string): string[] {
  return headerValues(raw, (key) => key.toLowerCase() === field).flatMap(named);
}

/** How far before a send Gmail's copy may be stamped, for clocks that disagree. A copy that early may be the send or an older email. */
const SLACK_MS = 2 * 60_000;

/**
 * The one of `copies`, his mail in Sent with the same words, that proves an email handed to Gmail at `since` went: no older than that
 * or than the email it answers (`after`), and to nobody else as far as Gmail shows. Throws when a copy may be it and nothing proves that.
 */
export function sentProof(copies: Raw[], mail: Pick<MailCompose, "to" | "cc" | "bcc">, since: number, after = 0, stamp = messageAt): Raw | undefined {
  /** When Gmail says it went, or 0: a time that hasn't come yet is one that was misread. */
  const time = (raw: Raw) => stamp(raw) < Date.now() + 86_400_000 ? stamp(raw) : 0;
  const near = copies.filter((raw) => {
    const at = time(raw) || messageAt(raw);
    return !at || at >= since - SLACK_MS;
  });
  const lower = (all: string[] = []) => all.map((email) => email.toLowerCase());
  const meant = lower([...mail.to, ...mail.cc ?? [], ...mail.bcc ?? []]);
  const proof = near.find((raw) => {
    const at = time(raw);
    const to = lower(shown(raw, "to"));
    // Gmail stamps some mail to the second.
    return at >= (at % 1000 ? since : Math.floor(since / 1000) * 1000) && at >= after
      && [...to, ...lower(shown(raw, "cc")), ...lower(shown(raw, "bcc"))].every((email) => meant.includes(email)) && (!to.length || lower(mail.to).every((email) => to.includes(email)));
  });
  if (!proof && near.length) throw new Error("Nothing says which email that is");
  return proof;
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

interface Body { unreadable?: boolean; html?: string; text?: string; files: MailFile[]; inline: Record<string, MailFile> }

/** The parts a mail app shows: the richest body, the files beside it, and the pictures its HTML points at. */
function parts(raw: Raw, strict: boolean): Body {
  const draft = gmailLabels(raw).has("DRAFT");
  let incomplete = false;
  const found: Body = { files: [], inline: {} };
  const walk = (part: Raw, depth: number, path: string) => {
    if (depth > 12) { found.unreadable = true; return; }
    const mime = text(part.mimeType).toLowerCase();
    const of = (name: string) => text(list(part.headers).find((one) => text(one.name).toLowerCase() === name)?.value);
    const name = headerText(part.filename);
    const attachment = text(part.body?.attachmentId);
    const words = mime === "text/plain" || mime === "text/html";
    if (words && !name && attachment) incomplete = true;
    if ((name || attachment) && !mime.startsWith("multipart/")) {
      const size = Number(part.body?.size);
      if (strict && gmailLabels(raw).has("SENT") && (!name || !mime || !attachment || !Number.isSafeInteger(size) || size <= 0)) found.unreadable = true;
      const file = { id: attachment || `part:${path}`, name: name.slice(0, 255) || "Attachment", mime: mime || "application/octet-stream", ...(size > 0 ? { size } : {}) };
      const cid = of("content-id").replace(/^<|>$/g, "").trim();
      if (cid && mime.startsWith("image/") && !/^\s*attachment/i.test(of("content-disposition"))) found.inline[cid] = file;
      else found.files.push(file);
      return;
    }
    if (mime === "text/html" || mime === "text/plain") {
      const data = part.body?.data;
      const decoded = typeof data === "string" ? bytes(data) : undefined;
      if (!decoded || (!decoded.length && data !== "") || (part.body?.size !== undefined && Number(part.body.size) !== decoded.length)) {
        found.unreadable = true;
        return;
      }
      const key = mime === "text/html" ? "html" : "text";
      const charset = /;\s*charset\s*=\s*"?([^\s";]+)/i.exec(of("content-type"))?.[1];
      let body: string;
      try {
        body = strict ? new TextDecoder(charset || "utf-8", { fatal: true, ignoreBOM: false }).decode(decoded) : decode(decoded, charset);
      } catch {
        found.unreadable = true;
        return;
      }
      found[key] = found[key] === undefined ? body : `${found[key]}${key === "html" ? "<br>" : "\n\n"}${body}`;
    }
    const children = list(part.parts);
    if (draft && !words && (!mime.startsWith("multipart/") || !children.length || !Array.isArray(part.parts) || children.length !== part.parts.length)) incomplete = true;
    children.forEach((inner, n) => walk(inner, depth + 1, `${path}.${n}`));
  };
  if (raw.payload && typeof raw.payload === "object") walk(raw.payload, 0, "0");
  if (draft && (incomplete || (!found.text && !found.html && (raw.messageText || raw.preview?.body)))) return { files: found.files, inline: {}, unreadable: true };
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

const hasParts = (raw: Raw) => Boolean(raw.payload && (text(raw.payload.body?.data) || list(raw.payload.parts).length || (typeof raw.payload.body?.data === "string" && (gmailLabels(raw).has("DRAFT") || ["text/plain", "text/html"].includes(text(raw.payload.mimeType).toLowerCase())))));

function message(raw: Raw, whole: boolean): MailMessage | undefined {
  const id = messageId(raw);
  if (!id) return;
  const labels = [...gmailLabels(raw)];
  const draft = labels.includes("DRAFT");
  const strict = draft || (!whole && labels.includes("SENT"));
  const mime = hasParts(raw);
  const body: Body = mime ? parts(raw, strict) : { files: attached(raw), inline: {} };
  if (strict && (body.unreadable || (mime && !body.text && !body.html && text(raw.messageText).trim()))) {
    body.text = body.html = undefined;
  } else if (whole && body.html === undefined && body.text === undefined && (!draft || ((!raw.payload || (Array.isArray(raw.payload.headers) && Object.keys(raw.payload).length === 1)) && text(raw.messageText).trim()))) {
    const said = text(raw.messageText);
    body[HTML.test(said) ? "html" : "text"] = said;
  }
  const clipped = [body.html, body.text].some((value) => (value?.length ?? 0) > BODY_CHARS);
  const bcc = recipients(raw, "bcc");
  const reply = recipients(raw, "reply-to");
  const from = sender(raw);
  return {
    id, from: { ...from, ...(labels.includes("SENT") || labels.includes("DRAFT") ? { you: true as const } : {}) }, to: recipients(raw, "to"), cc: recipients(raw, "cc"),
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

/** Whether a message goes to this one address, with no copies, files or pictures. */
export function onlyTo(raw: Raw, email: string): boolean {
  const { to, cc, bcc = [], files, inline } = message(raw, true) ?? { to: [], cc: [], files: [] };
  return to.length === 1 && to[0].email.toLowerCase() === email && !cc.length && !bcc.length && !files.length && !inline && !attached(raw).length
    && shown(raw, "to").every((one) => one.toLowerCase() === email) && !shown(raw, "cc").length && !shown(raw, "bcc").length;
}

export function keptProof(mail: MailCompose, files: MailFile[]) {
  return sha256(JSON.stringify([mail.account, mail.thread, mail.draft, files.map(({ id, name, mime, size }) => [id, name, mime, size])]));
}

async function keptFiles(raw: Raw, files: MailFile[], mail: MailCompose) {
  if (!files.length || files.some(({ id }) => !id || id.startsWith("part:")) || new Set(files.map(({ id }) => id)).size !== files.length) return false;
  const listed = attached(raw);
  if (listed.length && (listed.length !== files.length || listed.some(({ id, name, mime, size }, i) => {
    const file = files[i];
    return id !== file.id || name !== file.name || mime !== file.mime || (size !== undefined && size !== file.size);
  }))) return false;
  const proof = await keptProof(mail, files);
  const expected = Array.isArray(mail.opened_kept) ? await keptProof(mail, mail.opened_kept) : mail.opened_kept;
  if (expected === undefined && (mail.updated_from || !mail.opened || mail.opened !== messageId(raw))) return false;
  if (expected !== undefined && proof !== expected) return false;
  mail.opened_kept = proof;
  return true;
}

export function peopleProof(mail: MailCompose, { to, bcc }: { to: string[]; bcc: string[] }) {
  return sha256(JSON.stringify([mail.account, mail.thread, mail.draft, mail.opened, ...[to, bcc].map((list) => list.map((one) => one.toLowerCase()))]));
}

export function ccProof(mail: MailCompose, cc: string[]) {
  return sha256(JSON.stringify([mail.account, mail.thread, mail.draft, mail.opened, cc.map((one) => one.toLowerCase())]));
}

export function savedContent(text: string, { to, cc = [], bcc = [] }: Pick<MailCompose, "to" | "cc" | "bcc">) {
  return sha256(JSON.stringify([text, ...[to, cc, bcc].map((list) => list.map((email) => email.toLowerCase()))]));
}

export async function editingDraft(raw: Raw, copy: string, mail: MailCompose, uploaded?: { source: string; files: string[] }): Promise<boolean> {
  const body = message(raw, false);
  if (mail.opened_files !== undefined && mail.opened_files !== uploaded?.files.length) return false;
  if (uploaded && carries(raw) !== !!uploaded.files.length) return false;
  if (!body || body.text !== copy || body.html || body.clipped || body.inline || (carries(raw) && !mail.draft_files && !uploaded)) return false;
  if (mail.draft_files && !await keptFiles(raw, body.files, mail)) return false;
  const emails = (list: MailAddress[] = []) => list.map(({ email }) => email);
  const people = { to: emails(body.to), bcc: emails(body.bcc) };
  if (mail.opened_people !== undefined) {
    const expected = typeof mail.opened_people === "string" ? mail.opened_people : await peopleProof(mail, mail.opened_people);
    if (await peopleProof(mail, people) !== expected) return false;
  }
  for (const key of ["to", "cc", "bcc"] as const) {
    const kept = (body[key] ?? []).map(({ email }) => email.toLowerCase());
    if (shown(raw, key).some((email) => !kept.includes(email.toLowerCase()))) return false;
    if (key === "cc" ? uploaded && mail.opened_cc === undefined : uploaded || mail.opened_people !== undefined) continue;
    const source = key === "cc" && mail.opened_cc !== undefined ? mail.opened_cc : mail[key] ?? [];
    if (typeof source === "string") {
      if (await ccProof(mail, kept) !== source) return false;
    } else if (kept.length !== source.length || kept.some((email, i) => email !== source[i].toLowerCase())) return false;
  }
  if (!uploaded) return true;
  if (uploaded.files.length && !mail.shown && uploaded.source !== await savedContent(copy, mail)) return false;
  return uploaded.source === await savedContent(copy, { ...people, cc: emails(body.cc) });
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
  return [value, value?.message, value?.response_data, value?.data].find((one): one is Raw => isGmailRow(one) && !!messageId(one));
};

/** Gmail answered without the message, or without its words: that email is the trouble, not the mailbox. */
export class NoWords extends Error { constructor() { super("Gmail did not return that message"); } }

/** What a message is called, for telling its forward apart from other mail to the same person. */
export async function mailSubject(run: MailRun, id: string): Promise<string> {
  const raw = answered(await run("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", { message_id: id, format: "metadata" }));
  if (!raw) throw new Error("Gmail did not return that message");
  return subject(raw);
}

/** One message with its whole body. */
export async function mailBody(run: MailRun, id: string, signal?: AbortSignal): Promise<MailMessage> {
  const raw = answered(await run("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", { message_id: id, format: "full" }, signal));
  const found = raw && message(raw, true);
  if (!found || found.id !== id || found.more) throw new NoWords();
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
export async function threadMessages(run: MailRun, thread: string, signal?: AbortSignal, whole: boolean | "receipt" = false): Promise<Raw[]> {
  const found = new Map<string, Raw>();
  const unidentified: Raw[] = [];
  const seen = new Set<string>();
  let cursor = "";
  for (let page = 0; page < 5; page++) {
    const data = await run("GMAIL_FETCH_MESSAGE_BY_THREAD_ID", { thread_id: thread, ...(cursor ? { page_token: cursor } : {}) }, signal) as Raw | null;
    if (!Array.isArray(data?.messages)) throw new Unproven("Gmail did not return that conversation", oldestFirst(found));
    const rows = list(data.messages);
    if (whole === "receipt" && (rows.length !== data.messages.length || [data.nextPageToken, data.next_page_token].some((token) => token != null && typeof token !== "string"))) throw new Unproven("Gmail did not return the whole conversation", oldestFirst(found));
    for (const raw of rows) {
      const id = messageId(raw);
      if (whole === "receipt") {
        const inThread = threadId(raw);
        if ((id && found.has(id)) || (inThread && inThread !== thread)) throw new Unproven("Gmail did not identify every message", oldestFirst(found));
        if (!id) unidentified.push(raw);
      }
      if (whole && !id && gmailLabels(raw).has("DRAFT")) throw new Refusal("Check the draft in Gmail first");
      if (id && !found.has(id)) found.set(id, raw);
    }
    cursor = [data.nextPageToken, data.next_page_token].map(text).find(Boolean) ?? "";
    if (!cursor || seen.has(cursor)) break;
    seen.add(cursor);
  }
  if (whole && cursor) throw new Unproven("Gmail did not return all of that conversation", oldestFirst(found));
  return oldestFirst(found).concat(unidentified);
}

/** Told of the unsent drafts in a conversation, says which are over and so aren't shown, and which version his reply is. */
export type Drafts = (drafts: UnsentDraft[]) => { over: boolean[] } & Pick<MailThread, "saved" | "saved_draft" | "saved_opened">;

/** A whole conversation. A message Gmail sent without its parts is read again when it's one he'll see open, and left for mail.body otherwise. */
export async function mailThread(run: MailRun, account: string, thread: string, signal?: AbortSignal, sorting?: () => Promise<Sorter>, unsent?: Drafts): Promise<MailThread> {
  const sorter = soon(sorting?.());
  const raws = await threadMessages(run, thread, signal);
  if (!raws.length) throw new Error("Gmail did not return that conversation");
  const drafts = raws.some((raw) => gmailLabels(raw).has("DRAFT")) ? draftIds(run, signal).catch(() => new Map<string, string>()) : undefined;
  const open = new Set(raws.filter((raw, i) => !hasParts(raw) && (i === raws.length - 1 || gmailLabels(raw).has("UNREAD"))).slice(-FULL_READS).map(messageId));
  const messages = await Promise.all(raws.map(async (raw) => {
    if (open.has(messageId(raw))) return mailBody(run, messageId(raw)!, signal).then((whole) =>
      gmailLabels(raw).has("DRAFT") && whole.draft === undefined ? message(raw, false) : whole
    ).catch((error) => {
      if (error instanceof Refusal) throw error;
      return message(raw, !gmailLabels(raw).has("DRAFT"));
    });
    return message(raw, hasParts(raw));
  }));
  const ids = await drafts;
  const sort = (sorter.now() ?? await sorter.wait())(raws);
  const written = raws.filter((raw) => gmailLabels(raw).has("DRAFT") && !gmailLabels(raw).has("TRASH"));
  const { over, ...his } = unsent?.(written.map((raw) => ({ ...unsentDraft(raw), draft: ids?.get(messageId(raw)!) }))) ?? { over: [] };
  const hidden = new Set(written.filter((_, i) => over[i]).map(messageId));
  const all = messages.filter((one): one is MailMessage => one !== undefined && !hidden.has(one.id)).map((one) => one.draft === undefined ? one : { ...one, draft: ids?.get(one.id) ?? "" });
  const kept = all.some((one) => !one.labels.includes("TRASH")) ? all.filter((one) => !one.labels.includes("TRASH")) : all;
  return fitThread({ id: thread, account, subject: subject(raws[0]), labels: [...new Set(raws.flatMap((raw) => hidden.has(messageId(raw)) ? [] : [...gmailLabels(raw)]))], messages: kept, seen: delivered(raws).map((raw) => messageId(raw)!),
    ...(sort ? { sort } : {}), ...his });
}

function draftAddress(field: string) {
  const email = /^(?:"[^"\\]*"|[^<>"(),:;@]*)\s*<([^<>]+)>$/.exec(field)?.[1] ?? field;
  return EMAIL.test(email) ? email : undefined;
}

export function draftRecipients(value: string | undefined, field: "To" | "Cc"): string[] {
  if (value === undefined || value === "") return [];
  const why = () => new Refusal(`Give every ${field} recipient as a plain email address, separated by commas. I couldn't read the whole list.`);
  if (typeof value !== "string") throw why();
  const recipients: string[] = [];
  let start = 0;
  for (const part of (value + ",").matchAll(/"[^"\\]*"|[,;]/g)) {
    if (part[0].startsWith('"')) continue;
    const address = draftAddress(value.slice(start, part.index).trim());
    if (!address) throw why();
    recipients.push(address);
    start = part.index + 1;
  }
  return recipients;
}

function draftReply(raw: Raw, last: MailMessage, complete: boolean) {
  const headers = [raw.payload?.headers, raw.headers].filter((value) => value !== undefined);
  const fields = (name: string) => headerValues(raw, (key) => key.trim().toLowerCase().replace(/[-_]/g, "") === name);
  const replies = fields("replyto");
  const values = replies.length ? replies : [...fields("from"), ...fields("sender")];
  const targets = values.map((value) => {
    const field = text(value).trim();
    const clean = field.replace(/\s*\([^()]*\)$/, "").trim();
    if (field !== clean) complete = false;
    return draftAddress(clean);
  });
  const to = targets[0];
  if (!to || !targets.every((address) => address === to)) return;
  const full = headers.length > 0 && headers.every((rows) => Array.isArray(rows) && rows.length && rows.every((row) => isGmailRow(row) && text(row.name).trim()));
  const answering = last.reply_to ?? [last.from];
  return { to, bound: complete && full && replies.length <= 1 && answering.length === 1 && answering[0].email === to };
}

/** A conversation's messages with whatever words Gmail gave for each, for Remy to read rather than for showing. */
export async function mailWords(run: MailRun, thread: string, signal?: AbortSignal, draft = false): Promise<{ subject: string; messages: MailMessage[]; /** Every message there is, for `unseen`. */ seen: string[]; reply?: { to: string; bound: boolean } }> {
  let complete = true;
  let count = 0;
  const checked: MailRun = async (...args) => {
    const page = await run(...args) as Raw | null;
    if (!Array.isArray(page?.messages) || page.messages.some((raw: unknown) => !isGmailRow(raw) || !messageId(raw) || threadId(raw) !== thread)) complete = false;
    if ([page?.nextPageToken, page?.next_page_token].some((token) => token != null && typeof token !== "string")) complete = false;
    if (Array.isArray(page?.messages)) count += page.messages.length;
    return page;
  };
  const all = await threadMessages(draft ? checked : run, thread, signal, draft).catch((error) => {
    if (!draft || !(error instanceof Unproven)) throw error;
    complete = false;
    return error.found;
  });
  const kept = all.filter((raw) => !gmailLabels(raw).has("TRASH"));
  const raws = kept.length ? kept : all;
  const messages = raws.flatMap((raw) => message(raw, true) ?? []);
  const result = { subject: raws[0] ? subject(raws[0]) : "", messages, seen: delivered(all).map((raw) => messageId(raw)!) };
  if (!draft) return result;
  const incoming = messages.filter((one) => !one.from.you);
  const last = incoming.at(-1);
  const ordered = incoming.length === 1 || incoming.every(({ at }, i) => at && (!i || incoming[i - 1].at < at));
  return last ? { ...result, reply: draftReply(raws.find((raw) => messageId(raw) === last.id)!, last, complete && count === all.length && ordered) } : result;
}

/** A draft gets quoted by nothing, and sending it makes it a new message. */
const delivered = (raws: Raw[]) => raws.filter((raw) => !gmailLabels(raw).has("DRAFT"));
const UNSEEN_MS = 10_000;

/** A reply he writes or approves himself, rather than one of a bot's. */
export interface HisReply {
  draft?: boolean;
  /** Ends "Priya wrote …": what he had done by then. */
  after: string;
  /** The newest he had been told of: when he was asked, or when the email he answers came. Whatever is dated by then, or not dated, he isn't held for. */
  at?: number;
  /** When he was asked, if `at` is earlier. */
  asked?: number;
}
/** An unsent draft in a conversation. Gmail gives it a new `id` whenever its words change. */
export interface UnsentDraft { id: string; text: string; draft?: string; plainTo?: string; signature?: string; copied?: true; bodyIssue?: "unread" | "different" }
export function unsentDraft(raw: Raw): UnsentDraft {
  const id = messageId(raw) ?? "", copy = text(raw.messageText ?? raw.preview?.body);
  const body = message(raw, false), to = body?.to[0]?.email.toLowerCase();
  const plain = to && body?.text === copy && !body.html && !body.clipped && onlyTo(raw, to);
  const signature = plain && /\r?\n-- ?\r?\n([^\r\n]+)$/.exec(copy);
  const copied = shown(raw, "cc").length || shown(raw, "bcc").length || (body?.to.length ?? 0) > 1;
  const bodyIssue: UnsentDraft["bodyIssue"] = !body || body.more || body.clipped ? "unread" : body.text !== copy ? "different" : undefined;
  return { id, text: copy, ...(bodyIssue && { bodyIssue }), ...(copied ? { copied: true } : {}), ...(plain ? { plainTo: to } : {}), ...(signature && signature[1] === body?.from.name ? { signature: signature[0] } : {}) };
}
/** Which of a conversation's unsent drafts he wrote himself, so that a reply waits for them. */
export type HisDrafts = (drafts: UnsentDraft[]) => UnsentDraft[] | Promise<UnsentDraft[]>;
/** Whether he took everything out of a draft, going by all Gmail gives of it. */
const emptied = (raw: Raw) => {
  if (shown(raw, "cc").length || shown(raw, "bcc").length) return false;
  const body = message(raw, false);
  if (!body || body.more || body.clipped) return false;
  const { text: plain, html = "" } = body;
  return [raw.messageText, raw.preview?.body].every((said) => typeof said === "string" && !said.trim()) && !plain?.trim() && !htmlText(html).trim() && !carries(raw);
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
export async function unseen(run: MailRun, thread: string, seen: string[] = [], signal?: AbortSignal, his?: HisReply, written?: HisDrafts): Promise<Held | undefined> {
  const limit = AbortSignal.timeout(UNSEEN_MS);
  const all = (his || seen.length) && await threadMessages(run, thread, signal ? AbortSignal.any([signal, limit]) : limit, true).catch((error) => {
    if (!his || his.draft || !(error instanceof Unproven) || (written && !error.found.length)) return undefined;
    console.warn(JSON.stringify({ event: "gmail_thread_unproven", stage: "reply", messages: error.found.length }));
    return error.found;
  });
  if (!all) return held("That conversation couldn't be read");
  return unseenIn(all, seen, his, written);
}

export async function unseenIn(all: Raw[], seen: string[], his?: HisReply, written?: HisDrafts): Promise<Held | undefined> {
  if ((!his || written) && !all.length) return held("That conversation couldn't be read");
  const there = delivered(all);
  const from = (raw: Raw) => sender(raw).email.toLowerCase();
  const me = new Set(there.filter((raw) => gmailLabels(raw).has("SENT")).map(from).filter(Boolean));
  const own = (raw: Raw) => gmailLabels(raw).has("SENT") || (!gmailLabels(raw).size && me.has(from(raw)));
  const newer = there.filter((raw) => !seen.includes(messageId(raw)!) && (!his || (!own(raw) && (his.at === undefined || messageAt(raw) > his.at))));
  const last = newer.at(-1);
  if (!last) {
    if (!written) return;
    const drafts = all.filter((raw) => gmailLabels(raw).has("DRAFT") && !gmailLabels(raw).has("TRASH") && (his?.draft || !emptied(raw))).map(unsentDraft);
    if (!drafts.length || !(await written(drafts)).length) return;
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
  const data = await run("GMAIL_LIST_DRAFTS", { max_results: 100, verbose: false }, signal) as Raw | null;
  const ids = new Map<string, string>();
  const seen = new Set<string>();
  for (const draft of list(data?.drafts)) {
    const message = [draft.message?.id, draft.message?.messageId, draft.messageId, draft.message_id].find(gmailId);
    if (!message || typeof draft.id !== "string" || !draft.id) continue;
    if (ids.has(message) || seen.has(draft.id)) throw new Refusal("Check your drafts in Gmail first");
    ids.set(message, draft.id);
    seen.add(draft.id);
  }
  return ids;
}

const agrees = (raw: Raw, files: MailFile[]) => {
  if (raw.attachmentList === undefined) return true;
  const list = attached(raw);
  return Array.isArray(raw.attachmentList) && raw.attachmentList.length === files.length && list.length === files.length
    && list.every((file, i) => file.name === files[i].name && file.mime.toLowerCase() === files[i].mime
      && (!file.id || file.id === files[i].id) && (file.size === undefined || file.size === files[i].size));
};

async function exactMessage(run: MailRun, id: string, mail: MailCompose, sent?: Raw): Promise<boolean> {
  const raw = answered(await run("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", { message_id: id, format: "full" }));
  return matchesMessage(raw, id, mail, sent) === true;
}

export class DisputedCopy extends Error {}

export async function sentEvidence(run: MailRun, id: string) {
  const raw = answered(await run("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", { message_id: id, format: "full" }));
  if (!raw || messageId(raw) !== id || !gmailLabels(raw).has("SENT")) return;
  const matches = (mail: MailCompose) => {
    if (mail.forward) {
      const title = subject(raw);
      return !title || /^\s*fwd?\s*:/i.test(title);
    }
    if (mail.thread && !threadId(raw)) return true;
    const match = matchesMessage(raw, id, mail, raw);
    return match !== false && match !== "other recipients";
  };
  return { thread: threadId(raw), matches };
}

function matchingRecipients(raw: Raw, mail: Pick<MailCompose, "to" | "cc" | "bcc">, partial = false): boolean | undefined {
  for (const field of ["to", "cc", "bcc"] as const) {
    const fields = headerValues(raw, (key) => key.trim().toLowerCase() === field);
    if (partial && !fields.length) continue;
    const expected = (mail[field] ?? []).map((email) => email.toLowerCase());
    const actual = fields.flatMap(named).map((email) => email.toLowerCase());
    if (actual.some((email) => !EMAIL.test(email))) return;
    if (actual.some((email) => !expected.includes(email))) return false;
    if (expected.some((email) => !actual.includes(email))) return;
  }
  return true;
}

const plain = (value: string) => value.replace(/^(?:\s*(?:re|fwd?)\s*:\s*)+/i, "").replace(/\s+/g, " ").trim().toLowerCase();

export type KeptReply = { opened: string; from: string; subject: string; files: MailFile[] };
export const inFlightDraft = Symbol("Gmail draft at dispatch");

function draftHeaders(raw: Raw, full: boolean) {
  const values = (field: string) => headerValues(raw, (key) => key.trim().toLowerCase() === field);
  const senders = [...values("from"), ...values("sender")].map((value) => draftAddress(text(value).trim()));
  const titles = values("subject");
  const from = senders[0], subject = headerText(titles[0]);
  if (full && (typeof header(raw, "from") !== "string" || typeof header(raw, "subject") !== "string")) return;
  if (!from || senders.some((address) => address !== from) || !titles.length
    || titles.some((title) => typeof title !== "string" || headerText(title) !== subject)) return;
  return { from, subject };
}

function agreesWithDraft(raw: Raw, kept: KeptReply) {
  const headers = draftHeaders(raw, false);
  return headers?.from === kept.from && headers.subject === kept.subject && agrees(raw, kept.files)
    && (!hasParts(raw) || JSON.stringify(message(raw, false)?.files) === JSON.stringify(kept.files));
}

export function reviewedDraftRow(raw: Raw, kept: KeptReply, mail: MailCompose) {
  if (!agreesWithDraft(raw, kept)) return false;
  if (hasParts(raw)) return !!raw.payload && matchingRecipients(raw.payload, mail) === true
    && matchesMessage(raw, kept.opened, { ...mail, opened: kept.opened, subject: kept.subject }) === true;
  return matchingRecipients(raw, mail, true) === true;
}

export async function readKeptReply(run: MailRun, mail: MailCompose, opened: string) {
  const raw = answered(await run("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", { message_id: opened, format: "full" }));
  if (!raw || !mail.draft || threadId(raw) !== mail.thread || gmailLabels(raw).has("SENT")) return;
  const headers = draftHeaders(raw, true);
  if (!headers || matchesMessage(raw, opened, { ...mail, opened, subject: headers.subject }) !== true) return;
  const files = message(raw, false)?.files;
  if (!files?.length || files.some((file) => !file.id || file.id.startsWith("part:"))) return;
  const ids = [...await draftIds(run)].filter(([, draft]) => draft === mail.draft);
  if (ids.length !== 1 || ids[0][0] !== opened) return;
  const kept = { opened, ...headers, files };
  const latest = answered(await run("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", { message_id: opened, format: "full" }));
  if (latest && threadId(latest) === mail.thread && !gmailLabels(latest).has("SENT") && hasParts(latest)
    && draftHeaders(latest, true) && reviewedDraftRow(latest, kept, mail)) return kept;
}

function matchesMessage(raw: Raw | undefined, id: string, mail: MailCompose & { [inFlightDraft]?: KeptReply }, sent?: Raw): boolean | "other recipients" | "possible" | undefined {
  const flat = sent && raw && mail.thread && !hasParts(raw) && !raw.payload?.body && !raw.payload?.parts && typeof raw.messageText === "string" && !!raw.messageText.trim();
  const current = raw && message(raw, !!flat);
  if (!raw || !current || current.more || current.id !== id || !current.labels.includes(sent ? "SENT" : "DRAFT") || current.labels.includes("TRASH")
    || (!flat && !hasParts(raw)) || current.clipped || !agrees(raw, current.files) || (sent && !agrees(sent, current.files))) return;
  if (sent && messageAt(raw) !== messageAt(sent)) return;
  if (sent && threadId(sent) && threadId(raw) && threadId(sent) !== threadId(raw)) return;
  if (sent && mail.thread && threadId(raw) && threadId(raw) !== mail.thread) return false;
  const body = current.text === undefined ? undefined : deliveryText(current.text);
  const expected = deliveryText(mail.text);
  const possibleQuote = sent && mail.thread && body?.startsWith(expected) && /^[ \t]*\n/.test(body.slice(expected.length));
  if (body !== undefined && body !== expected && !possibleQuote) return false;
  if (current.html !== undefined || current.inline) {
    if (!sent) return;
    if (matchingRecipients(raw, mail) === false) return current.text === undefined ? false : "other recipients";
    if (!mail.thread || !body || current.inline || current.files.length || mail.files?.length || mail.draft_files) return;
  }
  if (flat && current.files.length) return;
  if (mail.draft_files) {
    if (sent && mail.thread) {
      const kept = mail[inFlightDraft];
      if (!kept || flat || kept.opened !== id || current.labels.includes("DRAFT") || threadId(raw) !== mail.thread
        || !draftHeaders(raw, true) || !agreesWithDraft(raw, kept) || !agreesWithDraft(sent, kept)) return;
    } else if (mail.opened !== id || !current.files.length) return false;
  } else {
    const files = mail.files ?? [];
    if (current.files.length !== files.length || files.some((file, i) => current.files[i].name !== file.name || current.files[i].mime !== file.mime.toLowerCase()
      || current.files[i].size !== file.size || (sent && current.files[i].id !== file.key))) return false;
  }
  if (body === undefined) return;
  if (!sent || !mail.thread) {
    const value = header(raw, "subject") ?? raw.subject;
    if (sent && typeof value !== "string") return;
    const title = headerText(value);
    if (sent && mail.forward) {
      if (!/^\s*fwd?\s*:/i.test(title) || plain(title) !== plain(mail.subject)) return false;
    } else if (title !== mail.subject) return false;
  }
  const recipients = matchingRecipients(raw, mail);
  if (recipients === false) return "other recipients";
  if (body === expected && current.html === undefined) return recipients;
  return recipients && threadId(raw) === mail.thread ? "possible" : undefined;
}

export const deliveryText = (text: string) => text.replace(/\r\n/g, "\n");

export function replyHeaders(raw: Raw) {
  return header(raw, "in-reply-to") != null || header(raw, "references") != null;
}

export function couldBeHome(mail: MailCompose) {
  return !mail.forward && !mail.files?.length && !mail.draft_files && mail.to.length === 1 && !mail.cc?.length && !mail.bcc?.length;
}

export async function sentRows(run: MailRun, scope: { thread: string } | { to: string }) {
  const thread = "thread" in scope;
  const tool = thread ? "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" : "GMAIL_FETCH_EMAILS";
  const args = thread ? { thread_id: scope.thread } : { query: `in:sent to:${scope.to}`, max_results: 20, include_payload: false, verbose: true };
  const rows: Raw[] = [];
  const seen = new Set<string>();
  let cursor = "";
  for (let page = 0; page < 5; page++) {
    const data = await run(tool, { ...args, ...(cursor && { page_token: cursor }) }) as Raw | null;
    const tokens = [data?.nextPageToken, data?.next_page_token].filter((value) => value != null && value !== "");
    const next = tokens[0] ?? "";
    if (typeof next !== "string" || (next && !next.trim()) || tokens.some((value) => value !== next)) break;
    if (!Array.isArray(data?.messages)) {
      if (!thread && !page && !next && (data?.resultSizeEstimate ?? data?.result_size_estimate) === 0) return [];
      break;
    }
    for (const row of data.messages) {
      if (!isGmailRow(row) || (!thread && !gmailLabels(row).has("SENT"))) throw new Error("Gmail didn't identify that message");
      rows.push(row);
    }
    if (!next) return rows;
    if (seen.has(next)) break;
    seen.add(next);
    cursor = next;
  }
  throw new Error("Gmail didn't list all matching messages");
}

async function verifiedSent(copies: Raw[], mail: MailCompose, since: number, run: MailRun, after = 0, stamp = messageAt, eligible?: (thread: string | undefined, at: number) => Promise<boolean>, forwarded?: string, other?: (text: string) => void) {
  const earliest = Math.max(0, since - SLACK_MS);
  const near = copies.filter((copy) => {
    const stamped = stamp(copy);
    const at = stamped && stamped < Date.now() + 86_400_000 ? stamped : messageAt(copy);
    return !at || at >= earliest;
  });
  if (near.length > 100) throw new Error("Too many Sent messages to check");
  let earlier = false, otherRecipients = false;
  const verified = new Map<string, { copy: Raw; exact: boolean }>();
  for (const copy of near) {
    const at = stamp(copy);
    const seconds = /^\d{10}$/.test(String(copy.messageTimestamp));
    const id = messageId(copy);
    if (!id || !at || at >= Date.now() + 86_400_000) throw new Error("Gmail didn't identify that copy");
    if (copy.payload && hasParts(copy) && matchingRecipients(copy.payload, mail) === false && matchesMessage(copy, id, mail, copy) === "other recipients") {
      otherRecipients = true;
      continue;
    }
    const raw = answered(await run("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", { message_id: id, format: "full" }));
    let match = matchesMessage(raw, id, mail, copy);
    if (match === false && forwarded !== undefined) match = matchesMessage(raw, id, { ...mail, text: forwarded }, copy);
    if (match === "other recipients") {
      otherRecipients = true;
      continue;
    }
    if (match === false) {
      if (other && raw && at <= since && at >= after && threadId(raw) === mail.thread) {
        const text = message(raw, true)?.text;
        if (text && matchesMessage(raw, id, { ...mail, text }, copy) === true) other(deliveryText(text));
      }
      continue;
    }
    if (!match || verified.has(id)) throw new Error("Gmail did not identify a single matching copy");
    sentProof([copy], mail, earliest, 0, stamp);
    if (match === "possible") {
      verified.set(id, { copy, exact: false });
      continue;
    }
    if (at < (seconds ? Math.floor(since / 1000) * 1000 : since) || at < after) {
      earlier = true;
      continue;
    }
    if (eligible) {
      const thread = threadId(raw!);
      if (!thread || (threadId(copy) && threadId(copy) !== thread)) throw new Error("Gmail didn't identify the conversation");
      if (!mail.thread && at <= since && couldBeHome(mail) && (thread !== id || replyHeaders(raw!) || replyHeaders(copy))) continue;
      if (!await eligible(thread, at)) continue;
    }
    verified.set(id, { copy: eligible || messageThrough(raw!) > messageThrough(copy) ? raw! : copy, exact: true });
  }
  if (!verified.size && mail.thread && otherRecipients) throw new DisputedCopy("The same reply went to someone else");
  if (!verified.size && earlier) throw new DisputedCopy("That copy could belong to an earlier send");
  return [...verified.values()];
}

export async function uniqueSent(...args: Parameters<typeof verifiedSent>) {
  const found = await verifiedSent(...args);
  if (found.some(({ exact }) => !exact)) throw new Error("Gmail did not identify a single matching copy");
  if (found.length > 1) throw new DisputedCopy("More than one Sent copy matches this reply");
  return found.at(0)?.copy;
}

export async function onlyEarlierSent(copies: Raw[], mail: MailCompose, since: number, run: MailRun, later: (raw: Raw) => boolean) {
  const found = await verifiedSent(copies, mail, since, run);
  return found.some(({ exact }) => exact) && found.every(({ copy }) => !later(copy));
}

export async function sameReplyDraft(run: MailRun, thread: string, draft: string, id: string, to: string | null, text: string): Promise<boolean> {
  const raw = answered(await run("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", { message_id: id, format: "full" }));
  const current = raw && message(raw, true);
  if (!raw || !current || current.id !== id || threadId(raw) !== thread || !current.labels.includes("DRAFT") || current.labels.includes("TRASH")
    || (!hasParts(raw) && (raw.payload?.body || raw.payload?.parts || !current.text?.trim()))
    || current.more || current.clipped || current.inline || current.html !== undefined || current.files.length || !agrees(raw, current.files)
    || current.text === undefined || deliveryText(current.text) !== deliveryText(text) || (to !== null && !matchingRecipients(raw, { to: [to] }))) return false;
  const ids = [...await draftIds(run)].filter(([, value]) => value === draft);
  return ids.length === 1 && ids[0][0] === id;
}

export async function sameDraft(run: MailRun, draft: string, mail: MailCompose): Promise<boolean> {
  return !!mail.opened && mail.draft === draft && await exactMessage(run, mail.opened, mail) && (await draftIds(run)).get(mail.opened) === draft;
}

export async function draftFiles(run: MailRun, draft: string, opened?: string): Promise<string | undefined> {
  if (!opened) return;
  const raw = answered(await run("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", { message_id: opened, format: "full" }));
  const current = raw && message(raw, false);
  if (!raw || !current || current.more || current.clipped || current.id !== opened || !current.labels.includes("DRAFT") || current.labels.includes("TRASH") || !hasParts(raw)
    || current.inline || !current.files.length || !agrees(raw, current.files) || current.files.some((file) => !file.id || file.id.startsWith("part:"))) return;
  if ((await draftIds(run)).get(opened) === draft) return JSON.stringify(current.files);
}

/** The draft Gmail says it has just written, and the message in it, when it names both. */
export function draftMade(data: unknown): { draft: string; message: string } | undefined {
  const value = data as Raw | null | undefined, inner = value?.data as Raw | null | undefined;
  for (const one of [value, inner, value?.response_data as Raw | null | undefined, inner?.response_data as Raw | null | undefined]) {
    const message = one?.message?.id;
    if (typeof one?.id === "string" && gmailId(message)) return { draft: one.id, message };
  }
  return undefined;
}

const HIDDEN_LABELS = /^(?:UNREAD|CHAT|[A-Z]+_(?:STAR|CIRCLE|SQUARE|CHECK|BANG|INFO|GUILLEMET|QUESTION))$/;

export const userLabelId = (id: unknown): id is string => typeof id === "string" && /^Label_[\w-]{1,194}$/.test(id);

export function labelIndex(raw: unknown) {
  if (!isGmailRow(raw) || !Array.isArray(raw.labels) || !raw.labels.length || [raw.nextPageToken, raw.next_page_token].some((token) => token != null && token !== "")) return;
  const found = new Map<string, { name: string; user: boolean }>();
  for (const item of raw.labels) {
    if (!isGmailRow(item) || typeof item.id !== "string" || !item.id || found.has(item.id) || typeof item.name !== "string" || !item.name) return;
    found.set(item.id, { name: item.name, user: String(item.type).toLowerCase() === "user" && userLabelId(item.id) });
  }
  if (!found.has("INBOX")) return;
  return found;
}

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
export async function mailAccount(run: MailRun, key: string, signal?: AbortSignal, checks: string[] = []): Promise<MailAccount> {
  const read = (raw: unknown) => {
    const index = checks.length ? labelIndex(raw) : undefined;
    const absentLabels = index && checks.filter((id) => userLabelId(id) && !index.has(id));
    return { labels: mailLabels(raw), ...(absentLabels?.length ? { absentLabels } : {}) };
  };
  const [result, me] = await Promise.all([
    run("GMAIL_LIST_LABELS", { include_details: true }, signal).then(read).catch(async (error) => {
      if (signal?.aborted) throw error;
      return read(await run("GMAIL_LIST_LABELS", {}, signal));
    }),
    mailSender(run, signal, false, true),
  ]);
  return { key, ...result, ...me };
}

export const REVIEW_SENDER = "Check the sending address and review the email again before sending.";

export async function confirmedSender(run: MailRun, signal?: AbortSignal) {
  const [sendAs, profile] = await Promise.all([
    run("GMAIL_LIST_SEND_AS", {}, signal) as Promise<Raw>,
    run("GMAIL_GET_PROFILE", {}, signal) as Promise<Raw>,
  ]);
  const rows = sendAs?.sendAs ?? sendAs?.send_as;
  const primary = text(profile?.emailAddress ?? profile?.email_address).trim();
  if (!EMAIL.test(primary) || !Array.isArray(rows) || !rows.every(isGmailRow)) throw new Refusal(REVIEW_SENDER);
  if (rows.some((one) => (one.isDefault !== undefined && typeof one.isDefault !== "boolean")
    || (one.isPrimary !== undefined && typeof one.isPrimary !== "boolean")
    || (one.isPrimary && one.sendAsEmail !== primary))) throw new Refusal(REVIEW_SENDER);
  const defaults = rows.filter((one) => one.isDefault === true);
  const sender = defaults.length === 1 ? defaults[0]
    : rows.length === 1 && rows[0].isPrimary === true && rows[0].isDefault === undefined ? rows[0] : undefined;
  const address = text(sender?.sendAsEmail).trim();
  if (!EMAIL.test(address) || (sender?.verificationStatus !== undefined && sender.verificationStatus !== "accepted")) throw new Refusal(REVIEW_SENDER);
  return { address, primary, signature: htmlText(text(sender?.signature)).slice(0, 2000) };
}

/** Who mail sent from this mailbox comes from. */
export async function mailSender(run: MailRun, signal?: AbortSignal, draft = false, labels = false): Promise<Pick<MailAccount, "address" | "name" | "signature" | "labelsFor"> & { primary?: string }> {
  const failed = (error: unknown) => { if (draft) throw error; return undefined; };
  const [sendAs, profile] = await Promise.all([
    run("GMAIL_LIST_SEND_AS", {}, signal).catch(failed) as Promise<Raw | undefined>,
    run("GMAIL_GET_PROFILE", {}, signal).catch(failed) as Promise<Raw | undefined>,
  ]);
  const identities = list(sendAs?.sendAs ?? sendAs?.send_as);
  const me = identities.find((one) => one.isDefault) ?? identities.find((one) => one.isPrimary) ?? identities[0];
  const primary = text(profile?.emailAddress ?? profile?.email_address).trim();
  const address = addresses(me?.sendAsEmail)[0]?.email ?? addresses(profile?.emailAddress ?? profile?.email_address)[0]?.email;
  const name = headerText(me?.displayName);
  const signature = htmlText(text(me?.signature)).slice(0, 2000);
  return { ...(draft && EMAIL.test(primary) ? { primary } : {}), ...(labels ? { labelsFor: addresses(primary)[0]?.email ?? null } : {}), ...(address ? { address } : {}), ...(name ? { name } : {}), ...(signature ? { signature } : {}) };
}

/** The https link in Composio's answer for a file, wherever its version of the tool puts it. */
function fileUrl(data: unknown, depth = 0): string | undefined {
  if (!isGmailRow(data) || depth > 4) return;
  for (const key of ["s3url", "s3_url", "download_url", "url", "uri"]) {
    const url = text(data[key]);
    if (/^https:\/\//.test(url)) return url;
  }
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
