import { ComposioError, DraftNotStarted, unknownOutcome, UnconfirmedWrite } from "./apps.ts";
import { Refusal } from "./calendar-store.ts";
import { sha256 } from "./homes.ts";
import { reviewConversation } from "./gmail-conversation.ts";
import { gmailLabels } from "./gmail-metadata.ts";
import { recordedReplies } from "./did.ts";
import type { Sql } from "./memory.ts";
import { AGENT_DRAFT, reviewable, savedSource, sameBeside, sameNative, type SavedReply, type SavedReplies } from "./saved-replies.ts";
import { DRAFT_CHANGED, DRAFT_INCOMING, OVER_ERROR, type MailChange, type MailCompose, type MailRequest, type MailThread, type MailUpload } from "./mail-contract.ts";
import { addresses, carries, draftIds, editingDraft, onlyTo, sameReplyDraft, threadMessages, type UnsentDraft, unseenIn, unsentDraft, ccProof, keptProof, draftMade, peopleProof, savedContent, couldBeHome, gmailId, jsonBytes, replyHeaders, mailBody, mailSubject, type MailRun, messageAt, messageId, messageThrough, onlyEarlierSent, type Raw, sender, sentReceipt, threadId, sentRows, uniqueSent } from "./mail-read.ts";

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
  if (draft && from.thread && !from.forward && from.opened !== undefined && (!from.draft || !gmailId(from.opened))) throw new Refusal("Open this draft again and check who it goes to");
  const to = emails(from.to, "To");
  const cc = emails(from.cc, "Cc").filter((one) => !to.includes(one));
  const bcc = emails(from.bcc, "Bcc").filter((one) => !to.includes(one) && !cc.includes(one));
  const files = uploads(from.files);
  const count = from.opened_files;
  if (count !== undefined && (!from.thread || from.forward || !from.draft || !gmailId(from.opened) || from.draft_files || !from.files
    || !Number.isSafeInteger(count) || count < 1 || count > FILES_MAX)) throw new Refusal("Check the files on this draft");
  let opened_uploads: MailCompose["opened_uploads"];
  if (from.opened_uploads !== undefined) {
    opened_uploads = typeof from.opened_uploads === "string" ? from.opened_uploads : uploads(from.opened_uploads);
    if (!from.shown || !count || (typeof opened_uploads === "string" ? !/^[a-f0-9]{64}$/.test(opened_uploads) : opened_uploads.length !== count)) throw new Refusal("Check the files on this draft");
  }
  let opened_people: MailCompose["opened_people"];
  if (from.opened_people !== undefined) {
    const people = from.opened_people;
    const check = new Refusal("Open this draft again and check who it goes to");
    if (!from.thread || from.forward || !from.draft || !gmailId(from.opened) || !from.shown) throw check;
    if (typeof people === "string") {
      if (!/^[a-f0-9]{64}$/.test(people)) throw check;
      opened_people = people;
    } else {
      if (!Array.isArray(people?.to) || !Array.isArray(people.bcc) || people.to.length + people.bcc.length > RECIPIENTS_MAX) throw check;
      opened_people = { to: emails(people.to, "To"), bcc: emails(people.bcc, "Bcc") };
    }
  }
  let opened_cc: MailCompose["opened_cc"];
  if (from.opened_cc !== undefined) {
    if (!from.thread || from.forward || !from.draft || !gmailId(from.opened)) throw new Refusal("Open this draft again and check who it goes to");
    opened_cc = typeof from.opened_cc === "string" && /^[a-f0-9]{64}$/.test(from.opened_cc) ? from.opened_cc : emails(from.opened_cc, "Cc");
    if (Array.isArray(opened_cc) && opened_cc.length > RECIPIENTS_MAX) throw new Refusal("Check the Cc addresses");
  }
  const kept = from.opened_kept;
  if (kept !== undefined && (!from.draft_files || !from.thread || !gmailId(from.opened)
    || (typeof kept === "string" ? !/^[a-f0-9]{64}$/.test(kept) : !Array.isArray(kept) || !kept.length || kept.length > FILES_MAX
      || kept.some((file) => typeof file?.id !== "string" || !file.id || file.id.length > 4096 || typeof file.name !== "string"
        || typeof file.mime !== "string" || (file.size !== undefined && (!Number.isSafeInteger(file.size) || file.size < 0)))))) throw new Refusal("Check the files on this draft");
  if (from.draft_files && (from.draft_files !== true || !from.draft || files.length || from.forward)) throw new Refusal("Those files can't be sent together");
  const subject = from.subject.replace(/[\p{Cc}]+/gu, " ").trim().slice(0, 900);
  if (!draft) {
    if (!to.length) throw new Refusal("Add someone to send it to");
    if (to.length + cc.length + bcc.length > RECIPIENTS_MAX) throw new Refusal(`Send to at most ${RECIPIENTS_MAX} people at once`);
    if (!from.forward && !files.length && !from.draft_files && !from.text.trim() && (from.thread || !subject)) throw new Refusal("There's nothing to send yet");
    if (from.forward && files.length) throw new Refusal("A forward can't take more files yet");
  }
  return { key: from.key, account: from.account, to, subject, text: from.text, ...(from.signed === true ? { signed: true } : {}), ...(cc.length ? { cc } : {}), ...(bcc.length ? { bcc } : {}),
    ...(from.thread ? { thread: from.thread, ...(from.seen ? { seen: from.seen } : {}), ...(from.shown ? { shown: from.shown } : {}), ...(!draft && Number.isSafeInteger(from.base) ? { base: from.base } : {}) } : {}), ...(from.forward ? { forward: from.forward } : {}), ...(files.length || count !== undefined ? { files } : {}), ...(from.draft ? { draft: from.draft } : {}), ...((!from.thread || draft || from.draft_files || (from.thread && !from.forward)) && from.draft && gmailId(from.opened) ? { opened: from.opened } : {}), ...(opened_cc !== undefined ? { opened_cc } : {}), ...(opened_people !== undefined ? { opened_people } : {}), ...(count !== undefined ? { opened_files: count, ...(opened_uploads && { opened_uploads }) } : {}), ...(from.draft_files ? { draft_files: true, ...(kept && { opened_kept: kept }) } : {}) };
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

const FILES_GONE = "The draft with these files was sent or deleted. Add the files again.";

export class DraftSaves extends Map<string, { id: Promise<string>; files: boolean; version?: number; uncertain?: string; uploads?: { scope: string; files: string[]; keys: string[]; original?: string; source: string } }> {
  constructor(private free: (mail: MailCompose, draft?: string) => string | undefined) { super(); }

  async unchangedReply(run: MailRun, replies: SavedReplies, account: string, thread: string, draft: string, to: string | null, text: string, reviewed?: SavedReply["reviewed"]) {
    const saved = replies.messageIn(draft);
    const id = saved ?? reviewed?.id;
    if (!gmailId(id)) return false;
    const mailbox = await sha256(account);
    return await sameReplyDraft(run, thread, draft, id, to, reviewed?.text ?? text)
      && replies.messageIn(draft) === saved && !replies.threadOf(mailbox, draft);
  }

  async rewritten(run: MailRun, replies: SavedReplies, account: string, mail: MailCompose, updated?: string): Promise<boolean> {
    const { thread, draft, base } = mail;
    const opened = updated ?? mail.opened;
    if (!thread) return false;
    if (!draft || !opened) return true;
    const mailbox = await sha256(account);
    const [messages, ids] = await Promise.all([threadMessages(run, thread, undefined, "receipt"), draftIds(run)]).catch(() => { throw new Refusal(DRAFT_CHANGED); });
    if (messages.some((one) => !messageId(one) || threadId(one) !== thread)) return true;
    const unsent = mail.seen
      ? await unseenIn(messages, mail.seen, undefined, (drafts) => replies.his(mailbox, thread, drafts))
      : mail.shown && await unseenIn(messages, mail.shown, { after: "you opened this" });
    if (unsent) throw new Refusal(mail.seen ? unsent.text : unsent.why);
    const raw = messages.find((one) => messageId(one) === opened && gmailLabels(one).has("DRAFT") && !gmailLabels(one).has("TRASH"));
    if (!raw || ids.get(opened) !== draft || (updated && !mail.opened_kept)) return true;
    const current = unsentDraft(raw);
    if (updated) return !!current.bodyIssue || !await editingDraft(raw, mail.text, { ...mail, opened_cc: undefined, opened_people: undefined, opened_files: undefined });
    const row = replies.find(mailbox, thread);
    const uploaded = await this.uploaded(mail, opened);
    if (carries(raw) && !mail.draft_files && !uploaded) return true;
    if (row?.draft === draft && (uploaded || mail.draft_files || mail.shown || mail.opened_cc !== undefined || mail.opened_people !== undefined || mail.opened_files !== undefined) && !await editingDraft(raw, current.text, savedSource(row, mail, base) ?? mail, uploaded)) return true;
    if (row?.draft === draft) return base !== row.version || row.state !== "saved" || !replies.tracked(row, current) || (!!row.to && current.plainTo !== row.to);
    return !!current.bodyIssue || !await editingDraft(raw, current.text, mail, uploaded);
  }

  async checkDraft(run: MailRun, replies: SavedReplies, mailbox: string, thread: string, other: SavedReply, given: MailCompose, base?: number): Promise<{ changedDrafts?: UnsentDraft[]; beside?: UnsentDraft }> {
    const check = new Refusal(given.draft_files ? "Open this draft again and check its files before saving." : "Check your draft in Gmail, then open the conversation again before saving.");
    const messages = await threadMessages(run, thread, undefined, true).catch(() => { throw check; });
    if (given.shown && await unseenIn(messages, given.shown, { after: "you opened this" })) throw new Refusal(DRAFT_INCOMING);
    const drafts = messages.filter((one) => gmailLabels(one).has("DRAFT") && !gmailLabels(one).has("TRASH"));
    const current = replies.active(mailbox, thread, drafts.map(unsentDraft));
    const first = other.revisions?.[0];
    const raw = drafts.find((one) => messageId(one) === first?.id);
    if (!first?.id || !raw) return { changedDrafts: current };
    const observed = unsentDraft(raw);
    if (observed.bodyIssue || (given.draft_files && !carries(raw))) throw check;
    if (other.state === "native" ? !sameNative(other, current) : !replies.tracked(other, observed)) return { changedDrafts: current };
    const opened = given.draft && given.opened === first.id;
    const inMail = given.draft_files ? check : new Refusal("Review your unsent reply in Mail before replacing it.");
    const uploaded = await this.uploaded(given, first.id);
    if (given.draft && carries(raw) && !given.draft_files && !uploaded) throw inMail;
    const has = given.opened_cc !== undefined || given.opened_people !== undefined || given.opened_files !== undefined;
    if ((has || ((given.shown || given.draft_files) && given.opened)) && !opened) throw inMail;
    if (given.draft_files && !given.opened && base === other.version && given.draft === other.draft) given.opened = first.id;
    const source = savedSource(other, given, base, "save");
    if ((source || uploaded || given.draft_files || (opened && given.shown) || has) && !await editingDraft(raw, source ? other.text : observed.text, source ?? given, uploaded)) throw inMail;
    const retry = other.state === "failed";
    if (retry) {
      if (!first.savedVersion || first.savedVersion !== base || other.composer !== given.key || !given.draft || given.draft !== other.draft
        || other.copies[1] === undefined || !await editingDraft(raw, other.copies[1], given, uploaded)) throw inMail;
    } else if (other.state === "native") {
      if (!given.draft && current.some((one) => one.copied)) throw inMail;
    } else if (other.to) {
      if (observed.plainTo !== other.to) throw check;
      if (!opened && !source && (base !== undefined || other.composer !== given.key) && (given.to.length !== 1 || given.to[0].toLowerCase() !== other.to)) throw inMail;
    } else if (!opened && (base !== undefined || given.draft)) {
      const kept = given.draft && (given.draft_files || given.cc?.length || given.bcc?.length || given.to.length > 1 || given.files?.length);
      const continuing = other.state === "saved" && other.composer === given.key && base === other.version
        && given.draft === other.draft && observed.plainTo && !other.text;
      if ((!kept && !continuing) || !await editingDraft(raw, other.copies[0], given, uploaded)) throw inMail;
    }
    if (other.state === "native" && !given.draft && (current.length !== 1 || given.to.length !== 1 || !onlyTo(raw, given.to[0].toLowerCase()))) return {};
    const ids = await draftIds(run).catch(() => { throw check; });
    const draft = ids.get(first.id);
    if (!draft || (first.draft && first.draft !== draft) || (given.draft && given.draft !== draft)) throw check;
    if (other.state === "native") {
      if (given.draft) {
        if (!opened || current.length !== 1 || !await editingDraft(raw, other.copies[0], given, uploaded)) throw check;
      } else if (!reviewable(other, given.to[0]) || current[0].plainTo !== given.to[0].toLowerCase()) throw check;
    }
    const beside = first.beside;
    if (beside && (retry || (other.state === "saved" && base === other.version)) && given.draft === draft
      && current.some((one) => sameBeside(one, beside)) && (!beside.draft || ids.get(beside.id) === beside.draft)) return { beside };
    return {};
  }

  bind(mail: MailCompose, replies: SavedReplies, mailbox: string, known: () => boolean) {
    const over = replies.overAs(mailbox, mail);
    if (over && !(over === "sent" && known())) throw new Refusal(OVER_ERROR[over]);
    const row = mail.thread && !mail.forward ? replies.find(mailbox, mail.thread) : undefined;
    if (mail.thread && !mail.forward && mail.draft && !mail.opened && mail.base === undefined && !mail.draft_files && !over && replies.discarded(mailbox, mail.draft)) delete mail.draft;
    if (over === "sent" && !row && mail.thread && mail.draft && !mail.opened && mail.base === undefined && !mail.draft_files) mail.opened = replies.sentRevision(mailbox, mail.thread, mail);
    const revision = row?.revisions?.[0]?.id;
    if (row?.state === "saved" && row.draft && revision && (!mail.draft || mail.draft === row.draft)) {
      const own = row.composer === mail.key && this.get(mail.key)?.version === row.version;
      const approved = mail.base === row.version && (mail.draft === row.draft || own);
      const saved = mail.base === undefined && own && (mail.draft === row.draft
        || (!mail.draft && row.copies[0] === mail.text && row.to && mail.to.length === 1 && row.to === mail.to[0].toLowerCase()));
      if ((approved || saved) && (!mail.opened || mail.opened === revision) && replies.messageIn(row.draft) === revision) {
        const undo = approved && !mail.opened;
        mail.base = row.version;
        mail.draft = row.draft;
        mail.opened = revision;
        if (undo) return savedSource(row, mail, mail.base);
      }
    }
  }

  uploadScope(mail: Pick<MailCompose, "account" | "thread">, draft: string, revision: string) {
    return sha256(JSON.stringify([mail.account, mail.thread, draft, revision]));
  }

  private async fileProof(mail: MailCompose, draft: string, revision: string) {
    const scope = await this.uploadScope(mail, draft, revision);
    const list = mail.files ?? [];
    if (!list.length) return { scope, files: [], keys: [] };
    const [files, keys] = await Promise.all([
      Promise.all(list.map((file) => sha256(JSON.stringify([scope, file])))),
      Promise.all(list.map(({ key }) => sha256(JSON.stringify([scope, key])))),
    ]);
    return { scope, files, keys };
  }

  async uploadProof(mail: MailCompose, draft: string, revision: string) {
    const [proof, source, original] = await Promise.all([this.fileProof(mail, draft, revision), savedContent(mail.text, mail), mail.files?.length ? this.original(mail, mail.files, draft, revision) : undefined]);
    return { ...proof, source, original };
  }

  original(mail: MailCompose, files: MailUpload[], draft: string, revision: string) {
    return sha256(JSON.stringify([mail.account, mail.thread, draft, revision, files]));
  }

  async resume(thread: MailThread, { key, draft, opened, base }: NonNullable<Extract<MailRequest, { type: "mail.thread" }>["resume"]>) {
    if (!draft || !thread.messages.some((one) => one.draft === draft && one.id === opened && !one.labels.includes("TRASH"))) return;
    if (base === undefined ? thread.saved_draft === draft : thread.saved_draft !== draft || thread.saved !== base) return;
    const scope = await this.uploadScope({ account: thread.account, thread: thread.id }, draft, opened);
    const name = base === undefined ? `draft:${thread.account}:${draft}` : key;
    const entry = this.get(name);
    const uploads = entry?.uploads;
    if (!entry || entry.version !== base || uploads?.scope !== scope || !uploads.original) return;
    if (await entry.id.catch(() => undefined) !== draft || this.get(name) !== entry || entry.uploads !== uploads) return;
    if ([...this.values()].some((one) => one.uncertain === scope)) return;
    return { id: opened, count: uploads.files.length, original: uploads.original };
  }

  async forOutbox(mail: MailCompose) {
    if (Array.isArray(mail.opened_kept)) mail.opened_kept = await keptProof(mail, mail.opened_kept);
    if (mail.draft && mail.opened && Array.isArray(mail.opened_uploads)) mail.opened_uploads = await this.original(mail, mail.opened_uploads, mail.draft, mail.opened);
    if (mail.thread && !mail.forward && mail.draft && mail.opened && mail.files?.length && mail.opened_files === undefined) {
      const saved = await this.uploaded(mail, mail.opened);
      if (saved?.files.length) {
        mail.opened_files = saved.files.length;
        mail.opened_uploads = saved.original;
      }
    }
    if (Array.isArray(mail.opened_cc)) mail.opened_cc = await ccProof(mail, mail.opened_cc);
    if (typeof mail.opened_people === "object") mail.opened_people = await peopleProof(mail, mail.opened_people);
  }

  async uploaded(mail: MailCompose, revision: string) {
    if (!mail.draft || (mail.opened && mail.opened !== revision)) return;
    const original = Array.isArray(mail.opened_uploads) ? await this.original(mail, mail.opened_uploads, mail.draft, revision) : mail.opened_uploads;
    const { scope, files: next, keys } = await this.fileProof(mail, mail.draft, revision);
    if ([...this.values()].some((entry) => entry.uncertain === scope)) throw new Refusal(DRAFT_CHANGED);
    if (mail.draft_files) return;
    const distinct = new Set((mail.files ?? []).map((file) => file.key)).size === next.length;
    return [...this.values()].find(({ uploads }) => {
      if (uploads?.scope !== scope) return false;
      const saved = uploads.files;
      if (!saved.length) return mail.opened === revision && mail.opened_files === undefined;
      if (mail.opened_files === undefined) return saved.length === next.length && saved.every((id, i) => next[i] === id);
      if (!distinct || mail.opened !== revision || mail.opened_files !== saved.length) return false;
      if (original !== undefined) {
        if (original !== uploads.original || new Set(uploads.keys).size !== saved.length) return false;
        let at = 0;
        for (let i = 0; i < keys.length; i++) {
          const old = uploads.keys.indexOf(keys[i]);
          if (old < 0) at = saved.length;
          else if (old < at || next[i] !== saved[old]) return false;
          else at = old + 1;
        }
        return true;
      }
      if (saved.length < next.length) return saved.every((id, i) => next[i] === id);
      let kept = 0;
      for (const id of saved) if (next[kept] === id) kept++;
      return kept === next.length;
    })?.uploads;
  }

  save(run: MailRun, mail: MailCompose, version?: number, key = mail.key): Promise<string> {
    const files = Boolean(mail.files?.length || mail.draft_files);
    const kept = this.get(key);
    // Gmail keeps a draft's files when it's saved without any, so once he has removed them all Mail asks for a new one.
    const earlier = kept?.files && !files && !mail.draft ? undefined : kept?.id;
    const uncertain = async () => {
      if (!mail.thread || !mail.draft || !mail.opened) return;
      const scope = await this.uploadScope(mail, mail.draft, mail.opened);
      const entry = this.get(key);
      if (entry?.id === saving) {
        entry.uploads = undefined;
        entry.uncertain = scope;
      }
    };
    const write: MailRun = async (tool, args) => {
      let data: unknown;
      try {
        data = await run(tool, args);
      } catch (error) {
        if (tool === "GMAIL_UPDATE_DRAFT") {
          if (unknownOutcome(error)) await uncertain();
          else if (key !== mail.key && kept && this.get(key)?.id === saving && (error instanceof DraftNotStarted || (error instanceof Refusal && error.message === DRAFT_INCOMING) || (error instanceof ComposioError && error.status !== 404))) this.set(key, kept);
        }
        throw error;
      }
      const made = draftMade(data);
      if (tool === "GMAIL_UPDATE_DRAFT" && (!made || made.draft !== args.draft_id || made.message === mail.opened)) {
        await uncertain();
        return data;
      }
      const uploads = mail.thread && made && !mail.draft_files ? await this.uploadProof(mail, made.draft, made.message) : undefined;
      const entry = this.get(key);
      if (entry?.id === saving) entry.uploads = uploads;
      return data;
    };
    const saving: Promise<string> = (async () => {
      const draft = this.free(mail, await earlier?.catch(() => undefined) ?? mail.draft);
      if (mail.draft_files && !draft) throw new Refusal(FILES_GONE);
      return saveDraft(write, { ...mail, draft }).catch((error) => {
        if (!draft || !(error instanceof ComposioError) || error.status !== 404) throw error;
        if (mail.draft_files) throw new Refusal(FILES_GONE);
        return saveDraft(write, { ...mail, draft: undefined });
      });
    })();
    this.set(key, { id: saving, files, version, uploads: kept?.uploads, uncertain: kept?.uncertain });
    if (this.size > 50) this.delete(this.keys().next().value!);
    return saving;
  }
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

export function replyHistory(sql: Sql, read: (account: string) => Promise<{ id: string; run: MailRun }>) {
  return {
    reviewedReply: async (mail: MailCompose, pressed: number) => {
      const scope = mail.seen ?? mail.shown;
      if (!mail.thread || !scope?.length) return true;
      const { id, run } = await read(mail.account);
      const prefix = "gmail:" + await sha256(id) + ":";
      const prior = recordedReplies(sql, new Set(scope.map((id) => prefix + id)), mail.text);
      if (!prior.length) return true;
      const rows = await sentRows(run, { thread: mail.thread });
      const incoming = rows.filter((row) => !gmailLabels(row).has("DRAFT") && !gmailLabels(row).has("SENT"));
      const asked = Math.max(0, ...incoming.map(messageAt).filter((at) => at <= pressed));
      if (!asked || incoming.some((row) => !messageAt(row) || !messageId(row) || (messageAt(row) === asked && !scope.includes(messageId(row)!)))) return false;
      if (prior.some(({ item }) => !incoming.some((row) => prefix + messageId(row) === item && messageThrough(row) < asked))) return false;
      return onlyEarlierSent(rows.filter((row) => gmailLabels(row).has("SENT")), mail, 0, run, (raw) => messageThrough(raw) >= asked);
    },
    firstReply: async (mail: MailCompose) => {
      const { id, run } = await read(mail.account);
      const rows = await sentRows(run, { thread: mail.thread! });
      const incoming = rows.filter((row) => !gmailLabels(row).has("DRAFT") && !gmailLabels(row).has("SENT"));
      if (incoming.length !== 1 || !messageId(incoming[0])) return false;
      const item = "gmail:" + await sha256(id) + ":" + messageId(incoming[0]);
      if (recordedReplies(sql, new Set([item]), mail.text).length) return false;
      return !await uniqueSent(rows.filter((row) => gmailLabels(row).has("SENT")), mail, 0, run);
    },
  };
}

export function reviewSource(run: MailRun, replies: SavedReplies, account: string, mailbox: string, thread: string, mail: MailCompose) {
  const revision = () => {
    const saved = replies.find(mailbox, thread);
    return mail.draft ? [mail.draft, replies.messageIn(mail.draft), saved?.version, saved?.revisions?.[0]?.id]
      : [saved?.version, saved?.draft, saved?.state, saved?.text];
  };
  return { account, thread, body: ["mail", { ...mail }] as const,
    plain: mail.to.length === 1 && !mail.cc?.length && !mail.bcc?.length && !mail.files?.length && !mail.draft_files
      ? [mail.to[0], mail.text] : undefined,
    read: () => reviewConversation(run, thread, mail.to, revision, undefined, mail) };
}

export class StandaloneSaves extends Map<string, { saved: Promise<{ draft: string; opened?: string }>; files: boolean; account: string }> {
  constructor(private readonly free: (mail: MailCompose, draft: string) => string | undefined) { super(); }

  save(replies: SavedReplies, run: MailRun, mail: MailCompose, standaloneAccount?: string): Promise<string> {
    const files = Boolean(mail.files?.length || mail.draft_files);
    const kept = this.get(mail.key);
    // Gmail keeps a draft's files when it's saved without any, so once he has removed them all Mail asks for a new one.
    const earlier = kept?.account === mail.account && !(kept.files && !files && !mail.draft) ? kept.saved : undefined;
    const saving = (async () => {
      const prior = await earlier?.catch(() => undefined);
      if (standaloneAccount !== undefined) {
        const over = replies.overAs(await sha256(standaloneAccount), mail);
        if (over) throw new Refusal(OVER_ERROR[over]);
      }
      if (!mail.thread && !mail.draft && prior?.opened) mail.opened = prior.opened;
      const target = mail.thread ? prior?.draft ?? mail.draft : mail.opened ? mail.draft ?? prior?.draft : undefined;
      const draft = target && this.free(mail, target);
      if (mail.draft_files && !draft) throw new Refusal(FILES_GONE);
      const id = await saveDraft(run, { ...mail, draft }).catch((error) => {
        if (!draft || !(error instanceof ComposioError) || error.status !== 404) throw error;
        if (mail.draft_files) throw new Refusal(FILES_GONE);
        return saveDraft(run, { ...mail, draft: undefined });
      });
      return { draft: id, opened: mail.opened };
    })();
    this.set(mail.key, { saved: saving, files, account: mail.account });
    if (this.size > 50) this.delete(this.keys().next().value!);
    return saving.then(({ draft }) => draft);
  }
}
