import { Refusal } from "./calendar.ts";
import { same } from "./feed.ts";
import { sha256 } from "./homes.ts";
import { gmailLabels } from "./gmail-metadata.ts";
import type { MailChange, MailCompose, MailFile, MailMessage, MailUpload } from "./mail-contract.ts";
import { addresses, draftIndex, draftMade, gmailId, jsonBytes, mailBody, forwardSource, type MailRun, messageAt, messageId, replyPeriod, sentMessage, threadId, threadMessages, unseen } from "./mail-read.ts";
import { unchanged } from "./saved-replies.ts";

const RECIPIENTS_MAX = 100;
/** Leaves room for everything else about a message in one answer to the Mac. */
const TEXT_BYTES = 500_000;
export const FILES_MAX = 100;
export const FILES_MAX_BYTES = 20 * 1024 * 1024;
const TOO_BIG = "Gmail takes up to 20 MB of files";
const MIME = /^[\w.+-]+\/[\w.+-]+$/;
type Raw = Record<string, any>;

function emails(value: unknown, what: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((one) => typeof one !== "string")) throw new Refusal(`Check the ${what} addresses`);
  return [...new Set((value as string[]).filter((one) => one.trim()).map((one) => {
    const found = addresses(one);
    if (found.length !== 1) throw new Refusal(`"${one.trim().slice(0, 80)}" isn't an email address`);
    return found[0].email;
  }))];
}

function uploads(value: unknown): MailUpload[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > FILES_MAX) throw new Refusal("Those files can't be sent");
  const files = value.map((file): MailUpload => {
    if (typeof file?.key !== "string" || !file.key || file.key.length > 1024 || typeof file.name !== "string" || !MIME.test(file.mime) || !Number.isSafeInteger(file.size) || file.size < 0) throw new Refusal("Those files can't be sent");
    return { key: file.key, name: file.name.slice(0, 255), mime: file.mime, size: file.size };
  });
  if (files.reduce((sum, file) => sum + file.size, 0) > FILES_MAX_BYTES) throw new Refusal(TOO_BIG);
  return files;
}

/** A file he's about to attach, checked before it has anywhere to go. */
export function fileOf(value: { name?: unknown; mime?: unknown; md5?: unknown; size?: unknown }) {
  const { name, mime, md5, size } = value;
  if (typeof name !== "string" || typeof mime !== "string" || !MIME.test(mime) || typeof md5 !== "string" || !/^[0-9a-f]{32}$/.test(md5) || !Number.isSafeInteger(size) || (size as number) < 0) throw new Refusal("That file can't be attached");
  if ((size as number) > FILES_MAX_BYTES) throw new Refusal(TOO_BIG);
  return { name: name.replace(/[\p{Cc}/\\]+/gu, " ").trim().slice(-255) || "file", mime, md5 };
}

/** What Home sent, checked field by field: a draft may be unfinished, a message on its way out may not. */
export function composeOf(value: unknown, draft = false): MailCompose {
  const from = (value ?? {}) as Partial<MailCompose>;
  if (typeof from.key !== "string" || !/^[\w-]{8,100}$/.test(from.key) || typeof from.account !== "string") throw new Refusal("That message couldn't be read");
  if (typeof from.subject !== "string" || typeof from.text !== "string") throw new Refusal("That message couldn't be read");
  if (jsonBytes(from.text) > TEXT_BYTES) throw new Refusal("That message is too long");
  for (const id of [from.thread, from.forward]) if (id !== undefined && !gmailId(id)) throw new Refusal("That conversation is gone");
  for (const ids of [from.seen, from.shown]) if (ids !== undefined && (!Array.isArray(ids) || !ids.every(gmailId))) throw new Refusal("That message couldn't be read");
  if (from.draft !== undefined && (typeof from.draft !== "string" || !/^[\w-]{1,128}$/.test(from.draft))) throw new Refusal("That draft is gone");
  const to = emails(from.to, "To");
  const cc = emails(from.cc, "Cc").filter((one) => !to.includes(one));
  const bcc = emails(from.bcc, "Bcc").filter((one) => !to.includes(one) && !cc.includes(one));
  const files = uploads(from.files);
  if (from.draft_files && (from.draft_files !== true || !from.draft || files.length || from.forward)) throw new Refusal("Those files can't be sent together");
  const subject = from.subject.replace(/[\p{Cc}]+/gu, " ").trim().slice(0, 900);
  if (!draft) {
    if (!to.length) throw new Refusal("Add someone to send it to");
    if (to.length + cc.length + bcc.length > RECIPIENTS_MAX) throw new Refusal(`Send to at most ${RECIPIENTS_MAX} people at once`);
    if (!from.forward && !files.length && !from.draft_files && !from.text.trim() && (from.thread || !subject)) throw new Refusal("There's nothing to send yet");
    if (from.forward && files.length) throw new Refusal("A forward can't take more files yet");
  }
  return { key: from.key, account: from.account, to, subject, text: from.text, ...(from.signed === true ? { signed: true } : {}), ...(cc.length ? { cc } : {}), ...(bcc.length ? { bcc } : {}),
    ...(from.draft && gmailId(from.opened) ? { opened: from.opened } : {}),
    ...(from.thread ? { thread: from.thread, ...(from.seen ? { seen: from.seen } : {}), ...(from.shown ? { shown: from.shown } : {}), ...(!draft && Number.isSafeInteger(from.base) ? { base: from.base } : {}) } : {}), ...(from.forward ? { forward: from.forward } : {}), ...(files.length || (!draft && from.thread && from.draft && gmailId(from.opened) && !from.draft_files && from.files) ? { files } : {}), ...(from.draft ? { draft: from.draft } : {}), ...(from.draft_files ? { draft_files: true } : {}) };
}

const attachment = (files: MailUpload[] = []) => files.length ? { attachment: files.map(({ key, name, mime }) => ({ s3key: key, name, mimetype: mime })) } : {};
const people = ({ to, cc = [], bcc = [] }: MailCompose) => {
  const [recipient_email, ...extra_recipients] = to;
  return { ...(recipient_email ? { recipient_email } : {}), ...(extra_recipients.length ? { extra_recipients } : {}), ...(cc.length ? { cc } : {}), ...(bcc.length ? { bcc } : {}) };
};

export async function checkDraft(run: MailRun, draft: string, opened?: string, allowMissing = false, approved?: MailCompose): Promise<MailMessage | undefined> {
  const body = opened ? await mailBody(run, opened, undefined, approved).catch(() => undefined) : undefined;
  const index = opened || allowMissing ? await draftIndex(run).catch(() => undefined) : undefined;
  if (allowMissing && index?.missing(draft)) return;
  if (!opened || index?.ids.get(opened) !== draft || !body?.labels.includes("DRAFT") || body.labels.includes("TRASH") || body.more || body.hidden || body.clipped) {
    throw new Refusal("You changed this draft somewhere else or Gmail couldn't verify it. Open it again to check its files");
  }
  return body;
}

export interface WrittenDraft { revision: string; files?: MailFile[]; evidence?: string }

export function fileEvidence(body: MailMessage, label: "DRAFT" | "SENT"): MailFile[] | undefined {
  if (!body.labels.includes(label) || body.labels.includes("TRASH") || body.more || body.hidden || body.clipped || body.inline) return;
  const files = body.files;
  if (files.length && new Set(files.map((file) => file.id)).size === files.length &&
    files.every((file) => file.id && !file.id.startsWith("part:") && file.name && file.mime && file.size)) return files;
}

export async function draftEvidence(mail: MailCompose, files: MailFile[] | string) {
  if (typeof files === "string" && /^[a-f0-9]{64}$/.test(files)) return files;
  if (!Array.isArray(files) || !files.length || files.length > FILES_MAX || files.some((file) => !file || typeof file.id !== "string" ||
      typeof file.name !== "string" || typeof file.mime !== "string" || !Number.isSafeInteger(file.size))) throw new Refusal("Open this draft again to check its files");
  return sha256(JSON.stringify([mail.account, mail.thread, mail.draft, files.map(({ id, name, mime, size }) => [id, name, mime, size])]));
}

export async function checkedFiles(mail: MailCompose, body: MailMessage | undefined) {
  const files = body && fileEvidence(body, "DRAFT");
  if (!files) throw new Refusal("Open this draft again to check its files");
  const evidence = await draftEvidence(mail, files);
  if (mail.draft_evidence !== undefined && mail.draft_evidence !== evidence) throw new Refusal("Open this draft again to check its files");
  return { files, evidence };
}

/** The one call that sends it. Returns the conversation it's in, when Gmail says. */
export async function deliver(run: MailRun, mail: MailCompose, timezone?: string, read = run, written?: (draft: WrittenDraft) => void): Promise<string | undefined> {
  if (mail.draft_files && mail.draft) {
    // Gmail keeps a draft's files when an update doesn't name any. Until the draft is sent, nothing has gone.
    const draft = mail.draft;
    const check = async (revision?: string, approved?: MailCompose) => {
      const body = await checkDraft(read, draft, revision, false, approved);
      const proof = await checkedFiles(mail, body);
      if (mail.thread && (mail.seen || mail.shown)) {
        const held = await unseen(read, mail.thread, mail.seen ?? mail.shown, undefined, mail.seen ? undefined : { after: "you opened this", replacing: true }, undefined, revision, proof.files, approved);
        if (held) throw new Refusal(held.why);
      }
      return proof;
    };
    const original = await check(mail.opened);
    const updated = await saveDraftCopy(run, mail, true).catch(() => { throw new Refusal("Gmail couldn't save what you changed"); });
    if (updated.draft !== draft || !updated.revision) throw new Refusal("Gmail couldn't verify the updated draft");
    const current = await check(updated.revision, mail);
    if (current.evidence !== original.evidence) throw new Refusal("Open this draft again to check its files");
    written?.({ revision: updated.revision, ...current });
    const thread = threadId(await run("GMAIL_SEND_DRAFT", { draft_id: mail.draft }) as Raw ?? {}) ?? mail.thread;
    return gmailId(thread) ? thread : undefined;
  }
  const said = { is_html: false, include_signature: !mail.signed, ...attachment(mail.files) };
  const sent = await (mail.forward
    ? run("GMAIL_FORWARD_MESSAGE", { message_id: mail.forward, recipients: mail.to, ...(mail.cc ? { cc: mail.cc } : {}), ...(mail.bcc ? { bcc: mail.bcc } : {}), ...(mail.text.trim() ? { additional_text: mail.text } : {}), include_signature: true })
    : mail.thread
      ? run("GMAIL_REPLY_TO_THREAD", { thread_id: mail.thread, ...people(mail), message_body: mail.text, ...(timezone ? { timezone } : {}), ...said })
      : run("GMAIL_SEND_EMAIL", { ...people(mail), subject: mail.subject, body: mail.text, ...said })) as Raw | undefined;
  const thread = threadId(sent ?? {}) ?? mail.thread;
  return gmailId(thread) ? thread : undefined;
}

const plain = (value: string) => value.replace(/^(?:\s*(?:re|fwd?)\s*:\s*)+/i, "").replace(/\s+/g, " ").trim().toLowerCase();

async function verifyFiles(run: MailRun, mail: MailCompose, copy: Raw | undefined, written?: WrittenDraft) {
  if (!copy || !(mail.draft_files || mail.files?.length)) return;
  if (mail.draft_files && written?.files && messageId(copy) === written.revision) {
    const files = fileEvidence(await mailBody(run, written.revision), "SENT");
    if (files && files.length === written.files.length && files.every(({ id, name, mime, size }, i) => {
      const expected = written.files![i];
      return expected.id === id && expected.name === name && expected.mime === mime && expected.size === size;
    })) return;
  }
  throw new Error("Gmail didn't confirm the files on this message");
}

/** Whether Gmail's Sent mail already holds it, and in which conversation: the answer to a send nobody confirmed. Only mail that is surely this one counts; throws when some may be. With `pressed`, a reply from before the last email he had by then answered something else. */
export async function sentCopy(run: MailRun, mail: MailCompose, since: number, pressed?: number, written?: WrittenDraft): Promise<{ thread?: string } | undefined> {
  const possible = (raw: Raw) => !mail.text.trim() || unchanged(raw.messageText, mail.text) || same(raw.messageText, mail.text);
  if (mail.thread && !mail.forward) {
    const all = await threadMessages(run, mail.thread, undefined, true);
    if (all.some((raw) => !Array.isArray(raw.labelIds))) throw new Error("Gmail didn't identify every message");
    const shown = mail.seen ?? mail.shown;
    const { after: asked, before } = replyPeriod(all, pressed ?? since, shown, pressed !== undefined || !shown ? { at: since } : undefined);
    const later = (at: number) => pressed === undefined || !at || at >= Math.floor(asked / 1000) * 1000;
    const copies = all.filter((raw) => later(messageAt(raw)) && gmailLabels(raw).has("SENT"));
    const found = await sentMessage(run, possible, copies, { ...mail, before, question: asked, revision: written?.revision }, since);
    if (pressed !== undefined && !found && asked <= since) throw new Error("The earlier reply remains unconfirmed");
    await verifyFiles(run, mail, found, written);
    return found ? { thread: mail.thread } : undefined;
  }
  const source = mail.forward ? await forwardSource(run, mail.forward) : undefined;
  const topic = (subject: string) => source ? plain(subject) : subject.replace(/\s+/g, " ").trim();
  const about = topic(source?.subject ?? mail.subject);
  const data = await run("GMAIL_FETCH_EMAILS", { query: `in:sent to:${mail.to[0]}`, max_results: 20, include_payload: false, verbose: true }) as Raw | null;
  if (data?.nextPageToken || data?.next_page_token) throw new Error("Gmail didn't list all the sent mail");
  if (!Array.isArray(data?.messages)) {
    if ((data?.resultSizeEstimate ?? data?.result_size_estimate) === 0) return undefined;
    throw new Error("Gmail did not list his sent mail");
  }
  if (data.messages.some((raw: Raw) => !raw || !messageId(raw) || !gmailLabels(raw).has("SENT")) ||
      Number(data.resultSizeEstimate ?? data.result_size_estimate) > data.messages.length) throw new Error("Gmail didn't identify every sent message");
  const matches = (raw: Raw) => possible(raw) && topic(raw.subject) === about && (!mail.forward || /^\s*fwd?\s*:/i.test(raw.subject));
  const found = await sentMessage(run, matches, data.messages, { ...mail, revision: written?.revision, forwarded: source?.text }, since);
  await verifyFiles(run, mail, found, written);
  return found ? { ...(threadId(found) ? { thread: threadId(found) } : {}) } : undefined;
}

/** Saves what he has so far in Gmail's own Drafts; returns its draft id. */
export async function saveDraft(run: MailRun, mail: MailCompose, signature = false): Promise<string> {
  return (await saveDraftCopy(run, mail, signature)).draft;
}

export async function saveDraftCopy(run: MailRun, mail: MailCompose, signature = false): Promise<{ draft: string; revision?: string }> {
  const said = { ...people(mail), body: mail.text, is_html: false, include_signature: signature, ...attachment(mail.files) };
  const saved = await (mail.draft
    ? run("GMAIL_UPDATE_DRAFT", { draft_id: mail.draft, ...said, cc: mail.cc ?? [], bcc: mail.bcc ?? [], ...(mail.thread ? { thread_id: mail.thread } : { subject: mail.subject }) })
    : run("GMAIL_CREATE_EMAIL_DRAFT", { ...said, ...(mail.thread ? { thread_id: mail.thread } : { subject: mail.subject }) })) as Raw | undefined;
  const id = [saved?.id, saved?.draft_id, saved?.draftId, saved?.draft?.id, saved?.response_data?.id, mail.draft].find((value) => typeof value === "string" && value);
  if (!id) throw new Error("Gmail did not name the draft");
  const made = draftMade(saved);
  return { draft: id, ...(made && made.draft === id && { revision: made.message }) };
}

const LABELS: Record<string, { add?: string[]; remove?: string[] }> = {
  archive: { remove: ["INBOX"] }, inbox: { add: ["INBOX"] }, read: { remove: ["UNREAD"] }, unread: { add: ["UNREAD"] }, star: { add: ["STARRED"] }, unstar: { remove: ["STARRED"] },
  spam: { add: ["SPAM"], remove: ["INBOX"] }, not_spam: { add: ["INBOX"], remove: ["SPAM"] }, untrash: { add: ["INBOX"] },
};

export function changeOf(value: unknown): MailChange {
  if (typeof value === "string" && (value === "trash" || Object.hasOwn(LABELS, value))) return value as MailChange;
  const { label, on } = (value ?? {}) as { label?: unknown; on?: unknown };
  if (typeof label === "string" && /^Label_[\w-]{1,200}$/.test(label) && typeof on === "boolean") return { label, on };
  throw new Refusal("Mail can't do that yet");
}

/** One change to one whole conversation. Doing it twice does nothing more, so it's safe to try again. */
export async function changeThread(run: MailRun, thread: string, change: MailChange): Promise<void> {
  if (change === "trash") {
    await run("GMAIL_MOVE_THREAD_TO_TRASH", { thread_id: thread });
    return;
  }
  if (change === "untrash") await run("GMAIL_UNTRASH_THREAD", { thread_id: thread });
  const { add, remove } = typeof change === "string" ? LABELS[change] : change.on ? { add: [change.label], remove: undefined } : { add: undefined, remove: [change.label] };
  await run("GMAIL_MODIFY_THREAD_LABELS", { thread_id: thread, ...(add ? { add_label_ids: add } : {}), ...(remove ? { remove_label_ids: remove } : {}) });
}
