import { ComposioError, DraftNotStarted, unknownOutcome } from "./apps.ts";
import { Refusal } from "./calendar-store.ts";
import { sha256 } from "./homes.ts";
import { same } from "./feed-core.ts";
import { gmailLabels } from "./gmail-metadata.ts";
import { AGENT_DRAFT } from "./saved-replies.ts";
import { DRAFT_CHANGED, DRAFT_INCOMING, type MailChange, type MailCompose, type MailRequest, type MailThread, type MailUpload } from "./mail-contract.ts";
import { addresses, ccProof, keptProof, draftMade, gmailId, peopleProof, jsonBytes, savedContent, mailSubject, type MailRun, messageAt, messageId, type Raw, sentProof, threadId, threadMessages } from "./mail-read.ts";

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
    ...(from.thread ? { thread: from.thread, ...(from.seen ? { seen: from.seen } : {}), ...(from.shown ? { shown: from.shown } : {}), ...(!draft && Number.isSafeInteger(from.base) ? { base: from.base } : {}) } : {}), ...(from.forward ? { forward: from.forward } : {}), ...(files.length || count !== undefined ? { files } : {}), ...(from.draft ? { draft: from.draft } : {}), ...((draft || from.draft_files || (from.thread && !from.forward)) && from.draft && gmailId(from.opened) ? { opened: from.opened } : {}), ...(opened_cc !== undefined ? { opened_cc } : {}), ...(opened_people !== undefined ? { opened_people } : {}), ...(count !== undefined ? { opened_files: count, ...(opened_uploads && { opened_uploads }) } : {}), ...(from.draft_files ? { draft_files: true, ...(kept && { opened_kept: kept }) } : {}) };
}

const attachment = (files: MailUpload[] = []) => files.length ? { attachment: files.map(({ key, name, mime }) => ({ s3key: key, name, mimetype: mime })) } : {};
const people = ({ to, cc = [], bcc = [] }: MailCompose) => {
  const [recipient_email, ...extra_recipients] = to;
  return { ...(recipient_email ? { recipient_email } : {}), ...(extra_recipients.length ? { extra_recipients } : {}), ...(cc.length ? { cc } : {}), ...(bcc.length ? { bcc } : {}) };
};

export async function afterRefusal(mail: MailCompose, opened: string, tracked: boolean): Promise<MailCompose> {
  if (!mail.opened || !mail.shown) throw new Refusal(DRAFT_CHANGED);
  const next: MailCompose = { ...mail, opened, updated_from: mail.updated_from ?? { opened: mail.opened, base: mail.base, tracked } };
  next.opened_cc = await ccProof(next, next.cc ?? []);
  next.opened_people = await peopleProof(next, { to: next.to, bcc: next.bcc ?? [] });
  return next;
}

/** The one call that sends it. Returns the conversation it's in, when Gmail says. */
export async function deliver(run: MailRun, mail: MailCompose, timezone?: string, accepted?: (id: string) => void): Promise<string | undefined> {
  if (mail.draft_files && mail.draft) {
    // Gmail keeps a draft's files when an update doesn't name any. Until the draft is sent, nothing has gone.
    await saveDraft(run, mail, true).catch(() => { throw new Refusal("Gmail couldn't save what you changed"); });
    const thread = threadId(await run("GMAIL_SEND_DRAFT", { draft_id: mail.draft }) as Raw ?? {}) ?? mail.thread;
    return gmailId(thread) ? thread : undefined;
  }
  const said = { is_html: false, include_signature: !mail.signed, ...attachment(mail.files) };
  const sent = await (mail.forward
    ? run("GMAIL_FORWARD_MESSAGE", { message_id: mail.forward, recipients: mail.to, ...(mail.cc ? { cc: mail.cc } : {}), ...(mail.bcc ? { bcc: mail.bcc } : {}), ...(mail.text.trim() ? { additional_text: mail.text } : {}), include_signature: true })
    : mail.thread
      ? run("GMAIL_REPLY_TO_THREAD", { thread_id: mail.thread, ...people(mail), message_body: mail.text, ...(timezone ? { timezone } : {}), ...said })
      : run("GMAIL_SEND_EMAIL", { ...people(mail), subject: mail.subject, body: mail.text, ...said })) as Raw | undefined;
  if (mail.thread && !mail.forward && sent && threadId(sent) === mail.thread) {
    const id = messageId(sent);
    if (id && id !== mail.opened && !gmailLabels(sent).has("DRAFT") && !gmailLabels(sent).has("TRASH")) accepted?.(id);
  }
  const thread = threadId(sent ?? {}) ?? mail.thread;
  return gmailId(thread) ? thread : undefined;
}

const plain = (value: string) => value.replace(/^(?:\s*(?:re|fwd?)\s*:\s*)+/i, "").replace(/\s+/g, " ").trim().toLowerCase();

/** Whether Gmail's Sent mail already holds it, and in which conversation: the answer to a send nobody confirmed. Only mail that is surely this one counts; throws when some may be. With `pressed`, a reply from before the last email he had by then answered something else. */
export async function sentCopy(run: MailRun, mail: MailCompose, since: number, pressed?: number): Promise<{ thread?: string } | undefined> {
  if (mail.thread && !mail.forward) {
    const all = await threadMessages(run, mail.thread);
    const asked = pressed === undefined ? 0 : Math.max(0, ...all.filter((raw) => !gmailLabels(raw).has("SENT") && !gmailLabels(raw).has("DRAFT")).map(messageAt).filter((at) => at <= pressed));
    const later = (at: number) => !at || at >= (at % 1000 ? asked : Math.floor(asked / 1000) * 1000);
    const copies = all.filter((raw) => gmailLabels(raw).has("SENT") && later(messageAt(raw)) && (!mail.text.trim() || same(raw.messageText ?? raw.preview?.body, mail.text)));
    return sentProof(copies, mail, since) ? { thread: mail.thread } : undefined;
  }
  const about = plain(mail.forward ? await mailSubject(run, mail.forward) : mail.subject);
  const data = await run("GMAIL_FETCH_EMAILS", { query: `in:sent to:${mail.to[0]}`, max_results: 20, include_payload: false, verbose: true }) as Raw | null;
  if (!Array.isArray(data?.messages)) {
    if ((data?.resultSizeEstimate ?? data?.result_size_estimate) === 0) return undefined;
    throw new Error("Gmail did not list his sent mail");
  }
  const found = sentProof(data.messages.filter((raw: Raw) => raw && messageId(raw) && gmailLabels(raw).has("SENT") && plain(String(raw.subject ?? "")) === about
    && (!mail.forward || /^\s*fwd?\s*:/i.test(String(raw.subject))) && (!mail.text.trim() || same(raw.messageText, mail.text))), mail, since);
  return found ? { ...(threadId(found) ? { thread: threadId(found) } : {}) } : undefined;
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
