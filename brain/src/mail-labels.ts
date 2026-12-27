import { Refusal } from "./calendar-store.ts";
import { isGmailRow } from "./gmail-metadata.ts";
import type { LabelEdit } from "./mail-contract.ts";
import { addresses, gmailId, type MailRun, messageId, threadId, threadMessages } from "./mail-read.ts";

const userId = (id: unknown): id is string => typeof id === "string" && /^Label_[\w-]{1,194}$/.test(id);
const same = (name: string) => name.trim().normalize("NFKC").toLowerCase();
const stale = () => new Refusal("The labels changed. Reopen Labels to check them.");
const unavailable = () => new Refusal("This label change isn’t available through Gmail.");
const uncertain = () => new Refusal("Gmail didn’t confirm the change. Check your labels before trying again.");

async function labels(run: MailRun) {
  const raw = await run("GMAIL_LIST_LABELS", {});
  if (!isGmailRow(raw) || !Array.isArray(raw.labels) || !raw.labels.length || raw.nextPageToken || raw.next_page_token) throw stale();
  const found = new Map<string, { name: string; user: boolean }>();
  for (const item of raw.labels) {
    if (!isGmailRow(item) || typeof item.id !== "string" || !item.id || found.has(item.id) || typeof item.name !== "string" || !item.name) throw stale();
    found.set(item.id, { name: item.name, user: String(item.type).toLowerCase() === "user" && userId(item.id) });
  }
  if (!found.has("INBOX")) throw stale();
  return found;
}

async function confirmed(run: MailRun, thread: string, label: string, on: boolean) {
  const seen = new Set<string>();
  const rows = await threadMessages(async (tool, args) => {
    const page = await run(tool, args);
    if (!isGmailRow(page) || !Array.isArray(page.messages) || !page.messages.length
      || [page.nextPageToken, page.next_page_token].some((token) => token != null && typeof token !== "string")
      || [page.id, page.threadId, page.thread_id].some((id) => id !== undefined && id !== thread)) throw uncertain();
    for (const message of page.messages) {
      if (!isGmailRow(message) || threadId(message) !== thread
        || [message.threadId, message.thread_id].some((id) => id !== undefined && id !== thread)) throw uncertain();
      const id = messageId(message);
      if (!id || seen.has(id) || !Array.isArray(message.labelIds) || !message.labelIds.every(gmailId)
        || message.labelIds.includes(label) !== on) throw uncertain();
      seen.add(id);
    }
    return page;
  }, thread, undefined, true);
  return rows.length > 0 && rows.length === seen.size;
}

export async function editLabel(run: MailRun, address: string, edit: LabelEdit, fields: (tool: string) => Promise<string[]>) {
  if (!edit || !["create", "rename", "delete", "apply", "remove"].includes(edit.kind) || !address) throw stale();
  const threads = edit.kind === "delete" || edit.kind === "rename" ? [] : edit.threads;
  if (edit.kind !== "delete" && edit.kind !== "rename" && (!Array.isArray(threads) || !threads.length || threads.length > 100
    || !threads.every(gmailId) || new Set(threads).size !== threads.length)) throw new Refusal("Choose between 1 and 100 conversations.");
  const tool = edit.kind === "create" ? "GMAIL_CREATE_LABEL" : edit.kind === "rename" ? "GMAIL_PATCH_LABEL" : edit.kind === "delete" ? "GMAIL_DELETE_LABEL" : undefined;
  const keys = tool ? await fields(tool) : [];
  const profile = await run("GMAIL_GET_PROFILE", {});
  if (!isGmailRow(profile) || addresses(profile.emailAddress ?? profile.email_address)[0]?.email !== address) throw new Refusal("That mailbox changed. Reopen Labels.");
  const before = await labels(run);
  let label = "";
  if (edit.kind !== "create") {
    label = edit.label;
    const old = before.get(label);
    if (!old?.user || old.name !== edit.before) throw stale();
  }
  if (edit.kind === "create" || edit.kind === "rename") {
    const name = edit.name;
    if (typeof name !== "string" || !name || name.length > 225 || name !== name.trim() || /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(name)) throw new Refusal("Use a label name of 1 to 225 characters.");
    if ([...before].some(([id, entry]) => id !== label && (same(entry.name) === same(name) || (!entry.user && same(id) === same(name))))) throw new Refusal("That label already exists in this mailbox.");
  }
  if (tool) {
    const args: Record<string, string> = {};
    if (edit.kind !== "create") {
      const id = keys.find((key) => key === "label_id" || key === "id");
      if (!id) throw unavailable();
      args[id] = label;
    }
    if (edit.kind === "create" || edit.kind === "rename") {
      const key = keys.find((key) => key === "name" || key === "label_name" || (edit.kind === "rename" && key === "new_name"));
      if (!key) throw unavailable();
      args[key] = edit.name;
    }
    const result = await run(tool, args).catch(() => { throw uncertain(); });
    if (edit.kind === "create") {
      const made = isGmailRow(result) && isGmailRow(result.label) ? result.label : result;
      if (!isGmailRow(made) || !userId(made.id) || before.has(made.id)) throw uncertain();
      label = made.id;
    }
    const after = await labels(run).catch(() => { throw uncertain(); });
    const current = after.get(label);
    if (edit.kind === "delete" ? current : !current?.user || !("name" in edit) || current.name !== edit.name) throw uncertain();
  }
  const done: string[] = [];
  const on = edit.kind !== "remove";
  for (const thread of threads) {
    try {
      const result = await run("GMAIL_MODIFY_THREAD_LABELS", { thread_id: thread, [on ? "add_label_ids" : "remove_label_ids"]: [label] });
      const ids = isGmailRow(result) ? [result.id, result.thread_id, result.threadId].filter((id) => id != null) : [];
      if (ids.length ? ids.some((id) => id !== thread) : !await confirmed(run, thread, label, on)) break;
      done.push(thread);
    } catch {
      break;
    }
  }
  return { label, done };
}
