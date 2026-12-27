import { UnconfirmedWrite } from "./apps.ts";
import { Refusal } from "./calendar-store.ts";
import { gmailLabels } from "./gmail-metadata.ts";
import { AGENT_DRAFT } from "./saved-replies.ts";
import type { MailChange, MailCompose, MailUpload } from "./mail-contract.ts";
import { addresses, couldBeHome, gmailId, jsonBytes, replyHeaders, mailBody, mailSubject, type MailRun, messageAt, messageId, messageThrough, onlyEarlierSent, type Raw, sender, sentReceipt, threadId, sentRows, uniqueSent } from "./mail-read.ts";

const RECIPIENTS_MAX = 100;
/** Leaves room for everything else about a message in one answer to the Mac. */
const TEXT_BYTES = 500_000;
const FILES_MAX = 100;
export const FILES_MAX_BYTES = 20 * 1024 * 1024;
const TOO_BIG = "Gmail takes up to 20 MB of files";
const MIME = /^[\w.+-]+\/[\w.+-]+$/;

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
    ...(from.thread ? { thread: from.thread, ...(from.seen ? { seen: from.seen } : {}), ...(from.shown ? { shown: from.shown } : {}), ...(!draft && Number.isSafeInteger(from.base) ? { base: from.base } : {}) } : {}), ...(from.forward ? { forward: from.forward } : {}), ...(files.length ? { files } : {}), ...(from.draft ? { draft: from.draft } : {}), ...(!from.thread && from.draft && gmailId(from.opened) ? { opened: from.opened } : {}), ...(from.draft_files ? { draft_files: true } : {}) };
}

const attachment = (files: MailUpload[] = []) => files.length ? { attachment: files.map(({ key, name, mime }) => ({ s3key: key, name, mimetype: mime })) } : {};
const people = ({ to, cc = [], bcc = [] }: MailCompose) => {
  const [recipient_email, ...extra_recipients] = to;
  return { ...(recipient_email ? { recipient_email } : {}), ...(extra_recipients.length ? { extra_recipients } : {}), ...(cc.length ? { cc } : {}), ...(bcc.length ? { bcc } : {}) };
};

function receipt(result: unknown, mail: MailCompose) {
  const sent = result as Raw | undefined;
  if (!sentReceipt(sent, mail.forward ? undefined : mail.thread)) throw new UnconfirmedWrite();
  return { thread: threadId(sent) ?? mail.thread, id: messageId(sent) };
}

/** The one call that sends it. Returns the conversation it's in, when Gmail says. */
export async function deliver(run: MailRun, mail: MailCompose, timezone?: string, reviewedReply = false) {
  if (mail.draft_files && mail.draft) {
    // Gmail keeps a draft's files when an update doesn't name any. Until the draft is sent, nothing has gone.
    if (!reviewedReply) await saveDraft(run, mail, true).catch(() => { throw new Refusal("Gmail couldn't save what you changed"); });
    return receipt(await run("GMAIL_SEND_DRAFT", { draft_id: mail.draft }), mail);
  }
  const said = { is_html: false, include_signature: !mail.signed, ...attachment(mail.files) };
  const sent = await (mail.forward
    ? run("GMAIL_FORWARD_MESSAGE", { message_id: mail.forward, recipients: mail.to, ...(mail.cc ? { cc: mail.cc } : {}), ...(mail.bcc ? { bcc: mail.bcc } : {}), ...(mail.text.trim() ? { additional_text: mail.text } : {}), include_signature: true })
    : mail.thread
      ? run("GMAIL_REPLY_TO_THREAD", { thread_id: mail.thread, ...people(mail), message_body: mail.text, ...(timezone ? { timezone } : {}), ...said })
      : run("GMAIL_SEND_EMAIL", { ...people(mail), subject: mail.subject, body: mail.text, ...said }));
  return receipt(sent, mail);
}

/** Whether Gmail's Sent mail already holds it, and in which conversation: the answer to a send nobody confirmed. Only mail that is surely this one counts; throws when some may be. With `pressed`, a reply from before the last email he had by then answered something else. */
export async function sentCopy(run: MailRun, mail: MailCompose, since: number, pressed?: number, eligible?: (thread: string | undefined, at: number) => Promise<boolean>, homeQuestion?: () => Promise<string | undefined>): Promise<{ thread?: string; id?: string; at: number; question?: string } | "earlier" | undefined> {
  if (mail.thread && !mail.forward) {
    const all = await sentRows(run, { thread: mail.thread });
    const scope = mail.seen ?? mail.shown;
    const reviewed = new Set(scope);
    let unseen = Infinity;
    const questions: { id: string; at: number; through: number }[] = [];
    if (pressed !== undefined || scope) {
      const present = new Set<string>();
      for (const raw of all) {
        const labels = gmailLabels(raw), id = messageId(raw);
        if (labels.has("DRAFT")) continue;
        if (!labels.has("SENT")) {
          const at = messageAt(raw);
          if (!id || !at) return;
          if (scope && !reviewed.has(id)) unseen = Math.min(unseen, at);
          if (pressed !== undefined) {
            if (at > pressed) {
              if (!scope && pressed === since) unseen = Math.min(unseen, at);
              continue;
            }
            questions.push({ id, at, through: messageThrough(raw) });
          }
        }
        if (id) present.add(id);
      }
      for (const id of reviewed) if (!present.has(id)) return;
    }
    const asked = Math.max(0, ...questions.map((one) => one.at));
    const mayAnswer = (raw: Raw) => !messageAt(raw) || messageThrough(raw) >= asked;
    const copies = all.filter((raw) => gmailLabels(raw).has("SENT"));
    const found = await uniqueSent(copies.filter(mayAnswer), mail, since, run, 0, messageAt, eligible);
    if (found) {
      const at = messageAt(found);
      if (unseen !== Infinity && (messageThrough(found) >= unseen || copies.some((raw) => messageId(raw) === messageId(found) && messageThrough(raw) >= unseen))) return;
      const uncertain = questions.filter((one) => one.through >= since && (one.through >= at || reviewed.has(one.id)));
      const original = uncertain.length || (pressed !== undefined && scope) ? await homeQuestion?.() : undefined;
      if (uncertain.some((one) => one.id !== original)) return;
      const incoming = original && reviewed.has(original) && all.filter((raw) => messageId(raw) === original);
      const question = incoming && incoming.length === 1 && threadId(incoming[0]) === mail.thread
        && questions.some((one) => one.id === original && one.at === asked && one.through < since)
        && sender(incoming[0]).email.toLowerCase() === mail.to[0].toLowerCase() ? original : undefined;
      return { thread: mail.thread, id: messageId(found), at, ...(question && { question }) };
    }
    if (scope && questions.some((one) => one.at === asked && !reviewed.has(one.id))) return;
    return asked > since && await onlyEarlierSent(copies, mail, since, run, mayAnswer) ? "earlier" : undefined;
  }
  const rows = await sentRows(run, { to: mail.to[0] });
  const original = mail.forward ? await mailBody(run, mail.forward) : undefined;
  const forwarded = original?.text !== undefined && !original.clipped ? (mail.text.trim() ? mail.text : "") + "\n" + original.text : undefined;
  const expected = mail.forward ? { ...mail, thread: undefined, subject: await mailSubject(run, mail.forward) } : mail;
  const found = await uniqueSent(rows, expected, since, run, 0, messageAt, eligible, forwarded);
  if (!found) return;
  const id = messageId(found), thread = threadId(found), at = messageAt(found);
  if (eligible && at <= since && couldBeHome(mail)) {
    if (!thread || thread !== id) return;
    const conversation = await sentRows(run, { thread });
    if (conversation.some((row) => threadId(row) !== thread || !messageId(row))) return;
    const roots = conversation.filter((row) => messageId(row) === id);
    if (roots.length !== 1 || messageAt(roots[0]) !== at || replyHeaders(roots[0])) return;
    const labels = gmailLabels(roots[0]);
    if (!labels.has("SENT") || labels.has("DRAFT") || labels.has("TRASH")) return;
    if (conversation.some((row) => messageId(row) !== id && !gmailLabels(row).has("DRAFT") && messageAt(row) <= messageThrough(found))) return;
  }
  return { thread, id, at };
}

/** Saves what he has so far in Gmail's own Drafts; returns its draft id. */
export async function saveDraft(run: MailRun, mail: MailCompose, signature = false): Promise<string> {
  const said = { ...people(mail), body: mail.text, is_html: false, include_signature: signature, ...attachment(mail.files) };
  const saved = await (mail.draft
    ? run("GMAIL_UPDATE_DRAFT", { draft_id: mail.draft, ...said, cc: mail.cc ?? [], bcc: mail.bcc ?? [], ...(mail.thread ? { thread_id: mail.thread } : { subject: mail.subject }) })
    : run("GMAIL_CREATE_EMAIL_DRAFT", { ...said, ...(mail.thread ? { thread_id: mail.thread } : { subject: mail.subject }) })) as
      { id?: unknown; draft_id?: unknown; draftId?: unknown; draft?: { id?: unknown }; response_data?: { id?: unknown } } | undefined;
  const ids = [saved?.id, saved?.draft_id, saved?.draftId, saved?.draft?.id, saved?.response_data?.id];
  const id = mail.key.startsWith(AGENT_DRAFT) ? ids.find(gmailId)
    : [...ids, mail.draft].find((value): value is string => typeof value === "string" && !!value);
  if (!id) throw new MissingDraftReceipt("Gmail did not name the draft");
  return id;
}

export class MissingDraftReceipt extends Error {}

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
