import { gmailHeaders, gmailLabels } from "./gmail-metadata.ts";
import type { MailSort, MailView } from "./mail-contract.ts";
import { type Judged, settle } from "./mail-judge.ts";
import { personLike } from "./mail-kind.ts";
import { addresses, type MailRun, messageAt, messageId, sender, threadId } from "./mail-read.ts";
import { endOfDay } from "./recent-mail.ts";
import { triage, type TriageMail } from "./triage.ts";

type Raw = Record<string, any>;

const DAY_MS = 86_400_000;
const SENT_DAYS = 30;
/** Lists that hold nothing for him to answer. */
const UNSORTED = new Set(["SENT", "DRAFT", "SPAM", "TRASH"]);
export const sortedView = (view: MailView) => !UNSORTED.has(view.label ?? "");

/** When he last wrote in each conversation and to whom, for as far back as `since`. Ids, times and addresses only. */
export interface MailSent { since: number; threads: Map<string, number>; people: Set<string> }
export interface MailSorting { sent?: MailSent; judged?: (message: string) => Judged | undefined; timeZone?: string }

export async function mailSent(run: MailRun, now: number, signal?: AbortSignal): Promise<MailSent> {
  const data = await run("GMAIL_FETCH_EMAILS", { query: `in:sent newer_than:${SENT_DAYS}d -in:chats`, max_results: 50, include_payload: false, verbose: false }, signal) as Raw | null;
  if (!Array.isArray(data?.messages) && (data?.resultSizeEstimate ?? data?.result_size_estimate) !== 0) throw new Error("Gmail did not return his sent mail");
  const messages = ((data?.messages ?? []) as unknown[]).filter((one): one is Raw => !!one && typeof one === "object" && gmailLabels(one).has("SENT"));
  const threads = new Map<string, number>();
  for (const raw of messages) {
    const thread = threadId(raw);
    if (thread) threads.set(thread, Math.max(threads.get(thread) ?? 0, messageAt(raw)));
  }
  const more = Boolean(data?.nextPageToken || data?.next_page_token);
  return { since: more ? Math.min(...messages.map(messageAt)) : now - SENT_DAYS * DAY_MS, threads, people: new Set(messages.flatMap((raw) => addresses(raw.to).map(({ email }) => email.toLowerCase()))) };
}

/**
 * What a conversation asks of him, by its newest message from somebody else. `reply` is left out while only the rules have
 * read a person's mail he hasn't answered, and everything but the kind while it isn't known whether he has. `whole` is a
 * conversation with all its messages here, his included.
 */
export function mailSort(messages: Raw[], { sent, judged, timeZone }: MailSorting = {}, whole = false): MailSort | undefined {
  const his = (raw: Raw) => gmailLabels(raw).has("SENT");
  const incoming = messages.filter((raw) => !his(raw) && !gmailLabels(raw).has("DRAFT")).pop();
  const from = incoming && sender(incoming);
  if (!incoming || !from?.email) return;
  const at = messageAt(incoming);
  const wrote = Math.max(0, sent?.threads.get(threadId(incoming) ?? "") ?? 0, ...messages.filter(his).map(messageAt));
  const answered = wrote >= at;
  const mail: TriageMail = { from: { name: from.name, handle: from.email }, subject: String(incoming.subject ?? ""), text: String(incoming.messageText || incoming.preview?.body || ""),
    labels: gmailLabels(incoming), headers: gmailHeaders(incoming), known: messages.some(his) || sent?.people.has(from.email.toLowerCase()), at, answered };
  const first = triage(mail);
  if (!answered && !whole && first.reply === "maybe" && !(sent && at >= sent.since)) return { kind: first.kind };
  const said = first.sure ? undefined : judged?.(messageId(incoming)!);
  const { kind, matters, reply, due } = settle(first, said, at);
  return { kind, matters, ...(reply === "maybe" && !said ? {} : { reply }), ...(due === undefined || (!said && personLike(mail)) ? {} : { due: endOfDay(due, timeZone ?? "UTC") }) };
}
