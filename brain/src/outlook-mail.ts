import type { Detail, Execute, Kept } from "./feed.ts";
import { scanAll, type ScanRead } from "./bulk.ts";
import { bulkHeaders, gmailHeaders, marketingAddress } from "./gmail-metadata.ts";
import { mailKind } from "./mail-kind.ts";
import { humanMailSender, type IncomingMail, MAIL_DAY_MS, MAIL_SCAN_MS, MAIL_WINDOW_DAYS, mailThreadCloser, ownMail } from "./mail-source.ts";

const PAGE_SIZE = 50;
const FIELDS = ["id", "conversationId", "subject", "from", "toRecipients", "receivedDateTime", "sentDateTime", "bodyPreview", "isRead", "isDraft", "webLink", "flag"];
const ADDRESS = /^[\w.!#$%&'*+/=?^`{|}~-]+@[\w-]+(?:\.[\w-]+)+$/;
const MAIL_HOSTS = new Set(["outlook.live.com", "outlook.office.com", "outlook.office365.com"]);
const BOOKING_TERMS = ["flight", "itinerary", "booking", "reservation", "hotel", "check-in", "invitation"];
const OLDER_FILTER = ["flag/flagStatus eq 'flagged'", ...BOOKING_TERMS.map((term) => `contains(subject,'${term}')`)].join(" or ");

type GraphMessage = Record<string, unknown>;
type MailAddress = NonNullable<IncomingMail["from"]>;

export const outlookMessageId = (value: unknown): value is string =>
  typeof value === "string" && /^[\w+/=-]{1,512}$/.test(value);

const record = (value: unknown): GraphMessage | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as GraphMessage : undefined;
const text = (value: unknown, max: number) => typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";
const date = (value: unknown) =>
  typeof value === "string" && /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/i.test(value) ? Date.parse(value) : NaN;

function address(value: unknown): MailAddress | undefined {
  const email = record(record(value)?.emailAddress);
  const handle = text(email?.address, 254).toLowerCase();
  if (handle && ADDRESS.test(handle)) return { name: text(email?.name, 160) || handle, handle, id: handle };
}

function sourceUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2048) return;
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && MAIL_HOSTS.has(url.hostname) && !url.username && !url.password && !url.port) return url.href;
  } catch { return undefined; }
}

async function folder(run: ScanRead, name: string, from: number, to: number, maxPages: number, deadline: AbortSignal, older = false) {
  const field = name === "sentitems" ? "sentDateTime" : "receivedDateTime";
  const seen = new Set<string>();
  let invalid = false;
  const result = await scanAll(async (tool, args, signal) => {
    const raw = record(await run(tool, args, signal));
    const data = record(raw?.response_data) ?? raw;
    const values = data?.value ?? data?.messages;
    if (!Array.isArray(values)) {
      invalid = true;
      return { values: [] };
    }
    const next = raw?.next_page_token ?? data?.next_page_token;
    if (values.length > PAGE_SIZE || (next ? typeof next !== "string" || next.length > 8192 || seen.has(next) : Boolean(data?.["@odata.nextLink"]))) invalid = true;
    if (typeof next === "string" && !invalid) seen.add(next);
    return { values, next: invalid ? undefined : next };
  }, {
    tool: "OUTLOOK_LIST_MESSAGES", cursor: "page_token",
    args: { user_id: "me", folder: name, top: PAGE_SIZE, select: [...FIELDS, "internetMessageHeaders"],
      filter: `${field} ge ${new Date(from).toISOString()} and ${field} le ${new Date(to).toISOString()}${older ? ` and (${OLDER_FILTER})` : ""}`,
      orderby: [`${field} desc`] },
    items: (page) => (page.values as unknown[]).slice(0, PAGE_SIZE).flatMap((value) => {
      const entry = record(value);
      if (entry && outlookMessageId(entry.id) && outlookMessageId(entry.conversationId)) return [entry];
      invalid = true;
      return [];
    }),
    next: (page) => typeof page.next === "string" ? page.next : undefined,
  }, { deadline, maxPages, limits: { items: PAGE_SIZE * maxPages, ms: MAIL_SCAN_MS }, key: (entry) => outlookMessageId(entry.id) ? entry.id : undefined });
  return { messages: result.items, incomplete: invalid || result.stopped !== undefined };
}

export async function readOutlookMail(run: ScanRead, now: number, options: { olderDays?: number; deadline?: AbortSignal } = {}): Promise<{
  items: Kept[]; mail: IncomingMail[]; scanned: number; mailSent: Record<string, number>; mailAnswered: Record<string, number>; incomplete?: true;
}> {
  const cutoff = now - MAIL_WINDOW_DAYS * MAIL_DAY_MS;
  const oldest = now - Math.max(options.olderDays ?? 0, MAIL_WINDOW_DAYS) * MAIL_DAY_MS;
  const deadline = options.deadline ? AbortSignal.any([options.deadline, AbortSignal.timeout(MAIL_SCAN_MS)]) : AbortSignal.timeout(MAIL_SCAN_MS);
  const [inbox, archive, sent, olderInbox, olderArchive] = await Promise.all([
    folder(run, "inbox", cutoff, now, 24, deadline),
    folder(run, "archive", cutoff, now, 8, deadline),
    folder(run, "sentitems", cutoff, now, 8, deadline),
    oldest < cutoff ? folder(run, "inbox", oldest, cutoff - 1, 4, deadline, true) : undefined,
    oldest < cutoff ? folder(run, "archive", oldest, cutoff - 1, 3, deadline, true) : undefined,
  ]);
  const olderSent = olderInbox?.messages.length || olderArchive?.messages.length
    ? await folder(run, "sentitems", oldest, cutoff - 1, 10, deadline) : undefined;
  const recentIncomplete = inbox.incomplete || archive.incomplete || sent.incomplete;
  const incomplete = recentIncomplete || olderInbox?.incomplete || olderArchive?.incomplete || olderSent?.incomplete;
  const latest = new Map<string, { raw: GraphMessage; id: string; at: number; sent: boolean }>();
  const mailSent = new Map<string, number>();
  const received = new Map<string, { thread: string; at: number }>();
  for (const [rows, outgoing, floor, ceiling] of [
    [inbox.messages, false, cutoff, now], [archive.messages, false, cutoff, now], [sent.messages, true, cutoff, now],
    [olderInbox?.messages ?? [], false, oldest, cutoff - 1], [olderArchive?.messages ?? [], false, oldest, cutoff - 1],
    [olderSent?.messages ?? [], true, oldest, cutoff - 1],
  ] as const) {
    for (const raw of rows) {
      const at = date(outgoing ? raw.sentDateTime : raw.receivedDateTime);
      if (!Number.isFinite(at) || at < floor || at > ceiling || raw.isDraft === true || !outlookMessageId(raw.id) || !outlookMessageId(raw.conversationId)) continue;
      if (!outgoing && at < cutoff && record(raw.flag)?.flagStatus !== "flagged" && !BOOKING_TERMS.some((term) => text(raw.subject, 200).toLowerCase().includes(term))) continue;
      if (outgoing) mailSent.set(raw.conversationId, Math.max(mailSent.get(raw.conversationId) ?? 0, at));
      else received.set(`outlook:${raw.id}`, { thread: raw.conversationId, at });
      const prev = latest.get(raw.conversationId);
      if (!prev || at > prev.at || (at === prev.at && outgoing)) latest.set(raw.conversationId, { raw, id: raw.id, at, sent: outgoing });
    }
  }
  const items: Kept[] = [];
  const mail: IncomingMail[] = [];
  for (const [thread, entry] of latest) {
    const { raw, id: message, at, sent: outgoing } = entry;
    const to = Array.isArray(raw.toRecipients) && raw.toRecipients.length === 1 ? raw.toRecipients[0] : undefined;
    const from = address(outgoing ? to : raw.from);
    if (!from) continue;
    const id = `outlook:${message}`;
    const subject = text(raw.subject, 200) || "(no subject)";
    const preview = typeof raw.bodyPreview === "string" ? text(ownMail(raw.bodyPreview), 900) : "";
    const url = sourceUrl(raw.webLink);
    const headers = gmailHeaders(raw.internetMessageHeaders);
    const handle = from.handle ?? "";
    const verdict = outgoing ? undefined : mailKind({ from, subject, text: preview, headers, known: mailSent.has(String(raw.conversationId)) });
    if (verdict && !verdict.home) continue;
    const human = humanMailSender(from) && !marketingAddress(handle) && !bulkHeaders(headers);
    const older = at < cutoff;
    const marked = record(raw.flag)?.flagStatus === "flagged";
    const unread = raw.isRead === false;
    const canReply = human && !sent.incomplete && (!older || olderSent?.incomplete === false);
    if (!outgoing) mail.push({ id, app: "outlook", message, thread, from, subject, text: preview, at, canReply: canReply && !!verdict?.person, kind: verdict?.kind,
      labels: [...(unread ? ["UNREAD"] : []), ...(marked ? ["STARRED"] : [])], ...(url ? { url } : {}) });
    if (outgoing ? older || recentIncomplete || !human || now - at < MAIL_DAY_MS || mailThreadCloser(preview) || address(raw.from)?.id === from.id : !unread || !canReply) continue;
    items.push({ id, app: "outlook", kind: outgoing ? "waiting" : "reply", from, title: subject, snippet: preview.slice(0, 500), at,
      ref: { message, thread }, ...(outgoing ? { sent_at: at } : {}), ...(url ? { url } : {}), ...(verdict && !verdict.person ? { reply_expected: false } : {}) });
  }
  const scanned = [inbox, archive, sent, olderInbox, olderArchive, olderSent].reduce((sum, page) => sum + (page?.messages.length ?? 0), 0);
  const mailAnswered = Object.fromEntries([...received].flatMap(([id, { at, thread }]) => {
    const sentAt = mailSent.get(thread);
    return sentAt && at <= sentAt ? [[id, sentAt]] : [];
  }));
  return { items, mail, scanned, mailSent: Object.fromEntries(mailSent), mailAnswered, ...(incomplete ? { incomplete: true as const } : {}) };
}

export async function getOutlookMessage(run: Execute, id: string, thread?: string): Promise<GraphMessage> {
  if (!outlookMessageId(id)) throw new TypeError("Invalid Outlook message ID.");
  const response = record(await run("OUTLOOK_GET_MESSAGE", { user_id: "me", message_id: id, select: [...FIELDS, "body"] }));
  const data = record(response?.response_data) ?? record(response?.message) ?? response;
  if (!data || data.id !== id || (thread !== undefined && data.conversationId !== thread)) throw new TypeError("Outlook didn’t return that message.");
  return data;
}

const messageText = (data: GraphMessage) => {
  const body = record(data.body);
  return (body?.contentType === "text" ? text(body.content, 16_000) : "") || text(data.bodyPreview, 2000);
};

export async function outlookActionSource(run: Execute, id: string, thread: string) {
  const data = await getOutlookMessage(run, id, thread);
  return { subject: text(data.subject, 200), from: address(data.from)?.name, text: messageText(data) };
}

export async function outlookMailDetail(run: Execute, item: Kept): Promise<Detail> {
  const data = await getOutlookMessage(run, item.ref?.message ?? "", item.ref?.thread);
  const from = address(data.from);
  const url = item.outlookMulti ? undefined : sourceUrl(data.webLink);
  if (!from) throw new TypeError("Outlook didn’t return a message sender.");
  return { thread: [{ from: { name: from.name, email: from.handle, ...(item.kind === "waiting" ? { you: true } : {}) },
    at: item.at, text: messageText(data),
    app: "outlook", ...(url ? { url } : {}) }] };
}
