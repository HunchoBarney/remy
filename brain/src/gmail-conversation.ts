import { Refusal } from "./calendar.ts";
import { gmailLabels } from "./gmail-metadata.ts";
import { REVIEW_REPLY } from "./gmail-review.ts";
import { sha256 } from "./homes.ts";
import { addresses, draftIds, type MailRun, mailSender, messageAt, messageId, sender, sentRows, threadId } from "./mail-read.ts";

export async function reviewConversation(run: MailRun, thread: string, to: string[], revision: () => unknown, question?: string, draftId?: string) {
  const saved = JSON.stringify(revision());
  const identity = await mailSender(run);
  if (!identity.address) throw new Refusal("Open Gmail and check the sending address, then try again.");
  const rows = await sentRows(run, { thread });
  const ids = new Set<string>();
  const messages = [];
  let addressed = !question;
  const drafts = [];
  const history = [];
  for (const raw of rows) {
    const id = messageId(raw), at = messageAt(raw), labels = gmailLabels(raw);
    if (!id || !at || threadId(raw) !== thread || ids.has(id)) throw new Refusal(REVIEW_REPLY);
    ids.add(id);
    const from = sender(raw).email, text = String(raw.messageText ?? raw.preview?.body ?? "");
    const draft = labels.has("DRAFT"), sent = labels.has("SENT"), trash = labels.has("TRASH");
    if (!draft || !draftId) history.push([id, at, from, draft, sent, trash, text]);
    if (draft && !trash) drafts.push(id);
    if (!draft && !trash && id === question) {
      const targets = sent ? addresses(raw.to).map((address) => address.email.toLowerCase()) : [from.toLowerCase()];
      addressed = targets.includes(to[0]?.toLowerCase());
    }
    if (!draft && !trash) messages.push({ id, from, text: text.slice(0, 4096), sent, at });
  }
  if (!messages.length || messages.length > 100 || !addressed) throw new Refusal(REVIEW_REPLY);
  const links = drafts.length ? await draftIds(run) : undefined;
  const versions = drafts.flatMap((id) => !draftId || links?.get(id) === draftId ? [[id, links?.get(id)]] : []);
  if (draftId && drafts.length && !versions.length) throw new Refusal(REVIEW_REPLY);
  const snapshot = await sha256(JSON.stringify([identity, saved, history, versions]));
  if (saved !== JSON.stringify(revision())) throw new Refusal(REVIEW_REPLY);
  return { snapshot, view: { from: identity.address, to, messages: messages.sort((a, b) => a.at - b.at) } };
}
