import { Refusal } from "./calendar.ts";
import { gmailLabels } from "./gmail-metadata.ts";
import type { MailCompose } from "./mail-contract.ts";
import { REVIEW_REPLY } from "./gmail-review.ts";
import { sha256 } from "./homes.ts";
import { addresses, draftIds, FRAME_BYTES, jsonBytes, type KeptReply, type MailRun, mailSender, messageAt, messageId, readKeptReply, reviewedDraftRow, sender, sentRows, threadId } from "./mail-read.ts";

export async function reviewConversation(run: MailRun, thread: string, to: string[], revision: () => unknown, question?: string, mail?: MailCompose) {
  const draftId = mail?.draft;
  const saved = JSON.stringify(revision());
  const identity = await mailSender(run);
  if (!identity.address) throw new Refusal("Open Gmail and check the sending address, then try again.");
  const rows = await sentRows(run, { thread });
  const ids = new Set<string>();
  const messages = [];
  let addressed = !question;
  const drafts = [];
  const history = [];
  const draftsRead = new Map<string, string>();
  for (const raw of rows) {
    const id = messageId(raw), at = messageAt(raw), labels = gmailLabels(raw);
    if (!id || !at || threadId(raw) !== thread || ids.has(id)) throw new Refusal(REVIEW_REPLY);
    ids.add(id);
    const from = sender(raw).email, text = String(raw.messageText ?? raw.preview?.body ?? "");
    const draft = labels.has("DRAFT"), sent = labels.has("SENT"), trash = labels.has("TRASH");
    if (!draft || !draftId) history.push([id, at, from, draft, sent, trash, text]);
    if (draft && !trash) {
      drafts.push(id);
      draftsRead.set(id, text);
    }
    if (!draft && !trash && id === question) {
      const targets = sent ? addresses(raw.to).map((address) => address.email.toLowerCase()) : [from.toLowerCase()];
      addressed = targets.includes(to[0]?.toLowerCase());
    }
    if (!draft && !trash) messages.push({ id, from, text: text.length > 4096 ? text.slice(0, 4095) + "…" : text, sent, at });
  }
  if (!messages.length || messages.length > 100 || !addressed) throw new Refusal(REVIEW_REPLY);
  const links = drafts.length ? await draftIds(run) : undefined;
  const versions = drafts.flatMap((id) => !draftId || links?.get(id) === draftId ? [[id, links?.get(id), draftsRead.get(id)]] : []);
  if (draftId && drafts.length && !versions.length) throw new Refusal(REVIEW_REPLY);
  let kept: KeptReply | undefined;
  if (mail?.draft_files) {
    const opened = versions[0]?.[0];
    if (!opened || versions.length !== 1 || !draftId) throw new Refusal(REVIEW_REPLY);
    kept = await readKeptReply(run, mail, opened);
    if (!kept || !reviewedDraftRow(rows.find((row) => messageId(row) === opened)!, kept, mail)) throw new Refusal(REVIEW_REPLY);
  }
  if (drafts.length) {
    const latest = await sentRows(run, { thread });
    if (latest.length !== rows.length || latest.some((raw, i) => {
      const was = rows[i], labels = gmailLabels(raw), before = gmailLabels(was);
      return messageId(raw) !== messageId(was) || threadId(raw) !== thread || messageAt(raw) !== messageAt(was)
        || (kept && messageId(raw) === kept.opened && (!mail || !reviewedDraftRow(raw, kept, mail)))
        || sender(raw).email !== sender(was).email || raw.messageText !== was.messageText || raw.preview?.body !== was.preview?.body
        || ["SENT", "DRAFT", "TRASH"].some((label) => labels.has(label) !== before.has(label));
    })) throw new Refusal(REVIEW_REPLY);
  }
  const view = { from: kept?.from ?? identity.address, to, messages: messages.sort((a, b) => a.at - b.at),
    ...(mail?.cc && { cc: mail.cc }), ...(mail?.bcc && { bcc: mail.bcc }), ...(kept && { files: kept.files, subject: kept.subject }),
    ...(mail && !mail.draft_files && !mail.signed && identity.signature && { signature: identity.signature }) };
  if (jsonBytes(view) > FRAME_BYTES - 512) throw new Refusal(REVIEW_REPLY);
  const snapshot = await sha256(JSON.stringify([identity, saved, history, versions, kept]));
  if (saved !== JSON.stringify(revision())) throw new Refusal(REVIEW_REPLY);
  return { snapshot, view, kept };
}
