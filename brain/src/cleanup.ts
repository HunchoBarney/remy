import { type Bulk, fmt, SCAN_LIMITS, scanAll } from "./bulk.ts";
import { type Execute, person } from "./feed.ts";
import { listed } from "./runs.ts";

/**
 * Gmail inbox cleanup. One pass over the whole inbox by metadata only (sender, labels and date; never a body), a
 * plan in the person's words, and on his yes an archive in batches (INBOX and UNREAD off) that undo puts back.
 * Real spam already sits in Gmail's Spam folder, so here "spam" means clutter: what Gmail files under Promotions,
 * Social, Updates and Forums. Mail from people, starred or important mail and Primary are never part of it unless
 * he names them.
 */

/** GMAIL_FETCH_EMAILS returns at most 500 messages a page. */
export const PAGE = 500;
/** GMAIL_BATCH_MODIFY_MESSAGES takes at most 1,000 ids a call. */
export const BATCH = 1000;

const DAY = 24 * 60 * 60 * 1000;
/** Updates newer than this (a fresh receipt, a security alert) stay in the inbox. */
const UPDATES_AFTER = 30 * DAY;
/** Automated Primary mail older than this is offered, never included unless he asks. */
const OLD_AFTER = 365 * DAY;

export type Kind = "promotions" | "social" | "updates" | "forums" | "old";
export const KINDS: Kind[] = ["promotions", "social", "updates", "forums", "old"];
/** What a cleanup covers when he doesn't name kinds. */
export const DEFAULT_KINDS: Kind[] = ["promotions", "social", "updates", "forums"];

/** Where a sender sends from, and how many of a kind it sent under each display name. */
interface Sender { names: Map<string, number>; count: number }
interface Bucket { ids: string[]; unread: string[]; senders: Map<string, Sender> }

export interface Scan {
  /** Gmail's own count for the inbox, when it gave one. */
  inbox?: { total: number; unread: number };
  scanned: number;
  /** Why it stopped before the end of the inbox: it read `SCAN_LIMITS.items`, ran out of time, or Gmail failed. */
  stopped?: "limit" | "time" | "error";
  kinds: Record<Kind, Bucket>;
  /** Mail left alone: from people, starred or important, recent updates, and the rest of Primary. */
  people: number;
  marked: number;
  ms: number;
}

const list = (value: unknown): Record<string, any>[] => (Array.isArray(value) ? value.filter((item) => item && typeof item === "object") : []);
const count = (value: unknown) => (Number.isFinite(Number(value)) && value !== null && value !== "" ? Number(value) : undefined);

const ADDRESS = /[\w.+'-]+@[\w-]+(?:\.[\w-]+)+/g;
/** Mailboxes people own, as opposed to a company's domain. */
const PERSONAL = new Set(("gmail.com googlemail.com icloud.com me.com mac.com outlook.com hotmail.com live.com msn.com yahoo.com ymail.com aol.com "
  + "proton.me protonmail.com pm.me hey.com fastmail.com gmx.com zoho.com").split(" "));
/** A local part that a machine sends from. */
const AUTOMATED = /(?:^|[._+-])(?:no-?reply|do-?not-?reply|donotreply|bounces?|mailer|notifications?|notify|alerts?|news(?:letters?)?|digest|updates?|info|hello|team|support|marketing|promo(?:tions)?|offers?|deals|billing|receipts?|orders?|invoices?|account|service|postmaster|automated|community|members?|feedback|sales|store|shop|events?|reminders?|security|verify|admin|system)(?:$|[._+-])/i;

/** Whether `handle` is a person: someone he has written to, or a personal mailbox that isn't a machine's. An unknown sender counts as a person, so it stays. */
export function isPerson(handle: string | undefined, known: Set<string>): boolean {
  if (!handle) return true;
  const address = handle.toLowerCase();
  if (known.has(address)) return true;
  const [local, domain = ""] = address.split("@");
  return !AUTOMATED.test(local) && PERSONAL.has(domain);
}

/** The domain a sender is grouped by: `mail.hulu.com` and `hulu.com` are one sender. */
export function site(handle: string): string {
  const parts = (handle.split("@")[1] ?? "").toLowerCase().split(".").filter(Boolean);
  const country = parts.length > 2 && parts[parts.length - 1].length === 2 && ["co", "com", "org", "net", "ac", "gov", "edu"].includes(parts[parts.length - 2]);
  return parts.slice(country ? -3 : -2).join(".");
}

/** A display name fit to be spoken back to him: letters, digits and a little punctuation, short. */
function spokenName(name: string | undefined, domain: string): string {
  const clean = (name ?? "").replace(/\s+via\s+.*$/i, "").replace(/[^\p{L}\p{N}&.'’ +-]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 30);
  if (clean && !clean.includes("@")) return clean;
  const label = domain.split(".")[0] ?? "";
  return label ? label.charAt(0).toUpperCase() + label.slice(1) : "Unknown";
}

const empty = () => Object.fromEntries(KINDS.map((kind) => [kind, { ids: [], unread: [], senders: new Map() }])) as unknown as Record<Kind, Bucket>;

/** The inbox, newest first, a page of metadata (sender, labels, date) at a time. */
const INBOX = {
  tool: "GMAIL_FETCH_EMAILS", args: { query: "in:inbox", max_results: PAGE, include_payload: false, verbose: false }, cursor: "page_token",
  items: (page: any) => list(page?.messages),
  next: (page: any) => [page?.nextPageToken, page?.next_page_token].find((token) => typeof token === "string" && token) as string | undefined,
};

/**
 * Reads the whole inbox, newest first, a page of metadata at a time, and sorts every message into a kind or leaves it.
 * `progress` gets the run card's step after each page. An abort stops it between pages and throws.
 */
export async function scanInbox(run: Execute, options: { signal?: AbortSignal; progress?: (step: string) => void; now?: number; limits?: typeof SCAN_LIMITS; clock?: () => number } = {}): Promise<Scan> {
  const now = options.now ?? Date.now();
  const [label, sent] = await Promise.all([
    run("GMAIL_GET_LABEL", { id: "INBOX" }).catch(() => undefined) as Promise<any>,
    run("GMAIL_FETCH_EMAILS", { query: "in:sent", max_results: PAGE, include_payload: false, verbose: false }).catch(() => undefined) as Promise<any>,
  ]);
  const known = new Set(list(sent?.messages).flatMap((message) => String(message.to ?? "").toLowerCase().match(ADDRESS) ?? []));
  const total = count(label?.messagesTotal ?? label?.messages_total);
  const unread = count(label?.messagesUnread ?? label?.messages_unread);
  const inbox = total !== undefined && unread !== undefined ? { total, unread } : undefined;
  const read = await scanAll(run, INBOX, {
    signal: options.signal, limits: options.limits, clock: options.clock, key: (message) => String(message.messageId ?? message.id ?? "") || undefined,
    progress: (n) => options.progress?.(`Reading your inbox: ${fmt(n)}${inbox ? ` of ${fmt(inbox.total)}` : ""}`),
  });
  const scan: Scan = { ...(inbox ? { inbox } : {}), scanned: read.items.length, ...(read.stopped ? { stopped: read.stopped } : {}), kinds: empty(), people: 0, marked: 0, ms: read.ms };
  for (const message of read.items) sort(scan, message, String(message.messageId ?? message.id), known, now);
  return scan;
}

/** Puts one message in its kind's bucket, or counts it as left alone. */
function sort(scan: Scan, message: Record<string, any>, id: string, known: Set<string>, now: number): void {
  const labels = new Set(Array.isArray(message.labelIds) ? message.labelIds.map(String) : []);
  if (!labels.size) return;
  if (labels.has("STARRED") || labels.has("IMPORTANT")) { scan.marked++; return; }
  const from = person(message.sender);
  if (isPerson(from?.handle, known)) { scan.people++; return; }
  const at = Date.parse(String(message.messageTimestamp ?? ""));
  const age = Number.isFinite(at) ? now - at : 0;
  const kind: Kind | undefined = labels.has("CATEGORY_PROMOTIONS") ? "promotions" : labels.has("CATEGORY_SOCIAL") ? "social"
    : labels.has("CATEGORY_FORUMS") ? "forums" : labels.has("CATEGORY_UPDATES") ? (age > UPDATES_AFTER ? "updates" : undefined)
    : age > OLD_AFTER ? "old" : undefined;
  if (!kind) return;
  const bucket = scan.kinds[kind];
  bucket.ids.push(id);
  if (labels.has("UNREAD")) bucket.unread.push(id);
  const domain = site(from!.handle!);
  const sender = bucket.senders.get(domain) ?? { names: new Map(), count: 0 };
  const name = spokenName(from?.name, domain);
  sender.names.set(name, (sender.names.get(name) ?? 0) + 1);
  sender.count++;
  bucket.senders.set(domain, sender);
}

/** "1 email", "2 emails". */
const counted = (n: number, one: string, many = `${one}s`) => `${fmt(n)} ${n === 1 ? one : many}`;

const PHRASES: Record<Kind, (n: number) => string> = {
  promotions: (n) => n === 1 ? "1 is a promotion" : `${fmt(n)} are promotions`,
  social: (n) => n === 1 ? "1 is a social notification" : `${fmt(n)} are social notifications`,
  updates: (n) => n === 1 ? "1 is an update older than a month" : `${fmt(n)} are updates older than a month`,
  forums: (n) => n === 1 ? "1 is a forum email" : `${fmt(n)} are forum emails`,
  old: (n) => n === 1 ? "1 is an automated email in Primary over a year old" : `${fmt(n)} are automated emails in Primary over a year old`,
};

/** What he hears, and what his yes archives; nothing to archive when there's no clutter. */
export function cleanupPlan(scan: Scan, kinds: Kind[] = DEFAULT_KINDS): { text: string; bulk?: Bulk } {
  const chosen = KINDS.filter((kind) => kinds.includes(kind) && scan.kinds[kind].ids.length);
  const head = scan.inbox ? `Your inbox has ${counted(scan.inbox.total, "email")}, ${fmt(scan.inbox.unread)} unread.` : `I read ${counted(scan.scanned, "email")} in your inbox.`;
  const partial = scan.stopped
    ? ` I read the newest ${fmt(scan.scanned)} before ${scan.stopped === "time" ? "I ran out of time" : scan.stopped === "limit" ? "I reached my limit" : "Gmail stopped answering"}, so this covers those.` : "";
  const older = !kinds.includes("old") && scan.kinds.old.ids.length
    ? ` Another ${scan.kinds.old.ids.length === 1 ? "automated email in Primary is" : `${fmt(scan.kinds.old.ids.length)} automated emails in Primary are`} over a year old; say if you want ${scan.kinds.old.ids.length === 1 ? "it" : "those"} cleared too.` : "";
  const kept = ` Mail from real people${scan.people ? ` (${fmt(scan.people)})` : ""}, starred and important mail and the rest of Primary stay put.`;
  if (!chosen.length) return { text: `${head}${partial} There's no clutter to clear.${kept}${older}` };
  const senders = new Map<string, Sender>();
  for (const kind of chosen) {
    for (const [domain, sender] of scan.kinds[kind].senders) {
      const all = senders.get(domain) ?? { names: new Map(), count: 0 };
      all.count += sender.count;
      for (const [name, n] of sender.names) all.names.set(name, (all.names.get(name) ?? 0) + n);
      senders.set(domain, all);
    }
  }
  const parts = chosen.map((kind) => {
    const phrase = PHRASES[kind](scan.kinds[kind].ids.length);
    return kind === "promotions" ? `${phrase} from ${counted(scan.kinds.promotions.senders.size, "sender")}` : phrase;
  });
  const top = [...senders.values()].sort((a, b) => b.count - a.count).slice(0, 3)
    .map((sender) => `${[...sender.names].sort((a, b) => b[1] - a[1])[0][0]} (${fmt(sender.count)})`);
  const ids = chosen.flatMap((kind) => scan.kinds[kind].ids);
  const unread = chosen.flatMap((kind) => scan.kinds[kind].unread);
  const text = `${head}${partial} Of those, ${listed(parts)}. ${top.length === 1 ? `They're all from ${top[0]}` : `The biggest senders are ${listed(top)}`}.${kept}${older} ${ids.length === 1 ? "Archive it and mark it read?" : `Archive those ${fmt(ids.length)} and mark them read?`}`;
  return { text, bulk: archive(ids, unread) };
}

/** Archive and mark read `ids`, 1,000 at a time; undo puts them all back in the inbox, and the `unread` ones back to unread. */
export const archive = (ids: string[], unread: string[]): Bulk => ({
  app: "gmail", tool: "GMAIL_BATCH_MODIFY_MESSAGES", idsArg: "messageIds", batch: BATCH, args: { removeLabelIds: ["INBOX", "UNREAD"] },
  ids, noun: ids.length === 1 ? "email" : "emails", verb: "archived and marked read",
  undo: [
    { tool: "GMAIL_BATCH_MODIFY_MESSAGES", idsArg: "messageIds", batch: BATCH, args: { addLabelIds: ["INBOX"] } },
    { tool: "GMAIL_BATCH_MODIFY_MESSAGES", idsArg: "messageIds", batch: BATCH, args: { addLabelIds: ["UNREAD"] }, ids: unread },
  ],
});
