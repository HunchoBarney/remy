import { type Bulk, fmt, REMY_BULK, type ScanRead, type Scanned, SCAN_LIMITS, scanAll, WithdrawnRecipient } from "./bulk.ts";
import { type AppAction, unknownOutcome } from "./apps.ts";
import { type Execute, list as rows, person } from "./feed.ts";
import { clutterCategories, gmailAddresses, gmailHeaders, gmailLabels } from "./gmail-metadata.ts";
import { fields } from "./json-fields.ts";
import { listed } from "./runs.ts";
import type { Sql } from "./memory.ts";

/**
 * Gmail inbox cleanup. A metadata-only read of a first page, or a full-inbox scan through Gmail's own search (IDs,
 * sender, labels and date; never a body), a plan in the person's words, and on his yes an archive in batches (INBOX and UNREAD off) that undo puts back.
 * Real spam already sits in Gmail's Spam folder, so here "spam" means clutter: what Gmail files under Promotions,
 * Social, Updates and Forums. Mail from people, starred or important mail and Primary are never part of it unless
 * he names them.
 */

/** GMAIL_FETCH_EMAILS returns at most 500 messages a page. */
export const PAGE = 500;
export const PREVIEW_PAGE = 100;
/** GMAIL_BATCH_MODIFY_MESSAGES takes at most 1,000 ids a call. */
export const BATCH = 1000;

const DAY = 24 * 60 * 60 * 1000;
/** Updates newer than this (a fresh receipt, a security alert) stay in the inbox. */
const UPDATES_AFTER = 30 * DAY;
/** Automated Primary mail older than this is offered, never included unless he asks. */
const OLD_AFTER = 365 * DAY;

export type Kind = "promotions" | "social" | "updates" | "forums" | "old";
export type InboxScope = "preview" | "full";
export const KINDS: Kind[] = ["promotions", "social", "updates", "forums", "old"];
/** What a cleanup covers when he doesn't name kinds. */
export const DEFAULT_KINDS: Kind[] = ["promotions", "social", "updates", "forums"];

/** Where a sender sends from, and how many of a kind it sent under each display name. */
interface Sender { names: Map<string, number>; count: number; /** One of its messages of this kind, the newest, and the name it came from, for its headers; none when only search counted it. */ sample?: { id: string; name: string } }
interface Bucket { ids: string[]; unread: string[]; senders: Map<string, Sender> }

export interface Scan {
  gmailAccount?: string;
  /** Gmail's own count for the inbox, when it gave one. */
  inbox?: { total: number; unread: number };
  scanned: number;
  /** Why this does not cover the full inbox. */
  stopped?: "preview" | "incomplete" | "limit" | "time" | "error";
  sentIncomplete?: boolean;
  /** Gmail couldn't finish listing what stays (starred, important, read, from people), so nothing may be offered. */
  keepIncomplete?: boolean;
  /** Remy hasn't finished learning who he writes to from his newest 2,000 sent emails, so nothing may be offered yet. */
  peopleIncomplete?: boolean;
  /** Senders were named from a sample, so the buckets hold the biggest senders, not every one. */
  sampled?: boolean;
  /** Primary mail over a year old and not from people that wasn't checked for automated senders. */
  oldUnchecked?: number;
  /** The old Primary check stopped before it read every candidate. */
  oldStopped?: boolean;
  kinds: Record<Kind, Bucket>;
  /** Mail left alone: from people, starred or important, recent updates, and the rest of Primary. */
  people: number;
  marked: number;
  ms: number;
  inboxPages: number;
  inboxMs: number;
  sentMs: number;
  classifyMs: number;
  /** A full scan's phases: listing IDs, naming senders, checking old Primary mail, and how many Gmail calls it made. */
  phases?: { listMs: number; sendersMs: number; oldMs: number; calls: number };
}

type Message = Record<string, unknown>;
const count = (value: unknown) => (Number.isFinite(Number(value)) && value !== null && value !== "" ? Number(value) : undefined);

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

/** His sent mail, newest first: who he writes to and which threads he answered. */
const SENT = {
  tool: "GMAIL_FETCH_EMAILS", args: { query: "in:sent", max_results: PAGE, include_payload: false, verbose: false }, cursor: "page_token",
  items: (page: unknown) => rows(fields(page).messages),
  next: (page: unknown) => {
    const { nextPageToken, next_page_token } = fields(page);
    return [nextPageToken, next_page_token].find((token): token is string => typeof token === "string" && Boolean(token));
  },
};
/** How much sent mail a cleanup reads to learn his people. */
const SENT_LIMITS = { items: 2_000, ms: 60_000 };
/** A full scan's read of who he writes to: his newest 2,000 sent emails, given longer, since it is done once per account. */
const WRITTEN_TO_LIMITS = { items: 2_000, ms: 3 * 60_000 };
/** A top-up reads everything he sent since the last read; one that can't finish within these is refused and its cursor stays put. */
const TOP_UP_LIMITS = { items: SCAN_LIMITS.items, ms: 5 * 60_000 };

/**
 * Who he writes to, from the To lines of his newest 2,000 sent emails, or with `held` all of those sent since its newest
 * (a day's overlap). Undefined when Gmail couldn't finish, so a top-up never skips past mail it didn't read. Reading 2,000 costs Gmail about 40 s of his quota, so a home
 * keeps the result (WrittenTo) and pays it once.
 */
export async function readWrittenTo(run: ScanRead, held: { newest: number } | undefined, options: { signal?: AbortSignal; deadline?: AbortSignal; now?: number } = {}): Promise<{ addresses: string[]; newest: number } | undefined> {
  const query = held ? `in:sent after:${gmailDay(held.newest - DAY)}` : "in:sent";
  const sent = await scanAll(checkedPages(run), { ...SENT, args: { ...SENT.args, query } }, { signal: options.signal, deadline: options.deadline, limits: held ? TOP_UP_LIMITS : WRITTEN_TO_LIMITS, key: messageId });
  options.signal?.throwIfAborted();
  if (sent.stopped === "error" || sent.stopped === "time" || (held && sent.stopped === "limit")) return undefined;
  const newest = Math.max(held?.newest ?? 0, ...sent.items.map((message) => Date.parse(String(message.messageTimestamp ?? "")) || 0));
  return { addresses: [...new Set(sent.items.flatMap((message) => gmailAddresses(message.to)))], newest: newest || (options.now ?? Date.now()) };
}

/** Who he writes to, kept per Gmail account (its hash) in the home's SQLite; the addresses are only for searching his inbox and are never logged. */
export class WrittenTo {
  private generation = 0;
  private unlinking = 0;
  private stop = new AbortController();

  constructor(private readonly sql: Sql) {
    sql.exec("CREATE TABLE IF NOT EXISTS written_to (account TEXT NOT NULL, address TEXT NOT NULL, PRIMARY KEY (account, address))");
    sql.exec("CREATE TABLE IF NOT EXISTS written_to_read (account TEXT PRIMARY KEY, newest INTEGER NOT NULL, at INTEGER NOT NULL)");
  }

  /** Forgets who he writes to for `account`, or for every account. */
  forget(account?: string): void {
    this.generation++;
    this.stop.abort();
    this.stop = new AbortController();
    for (const table of ["written_to", "written_to_read"]) {
      if (account === undefined) this.sql.exec(`DELETE FROM ${table}`);
      else this.sql.exec(`DELETE FROM ${table} WHERE account = ?`, account);
    }
  }

  /** Forgets every account and stops reads in flight; no read starts or keeps anything until the returned release, which forgets again. */
  unlink(): () => void {
    this.unlinking++;
    this.forget();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.forget();
      this.unlinking--;
    };
  }

  /** When `account` was last read, if a full read ever finished. */
  read(account: string): { newest: number; at: number } | undefined {
    const row = this.sql.exec("SELECT newest, at FROM written_to_read WHERE account = ?", account).toArray()[0];
    return row ? { newest: Number(row.newest), at: Number(row.at) } : undefined;
  }

  /**
   * His addresses for `account`: a full read the first time, then only what he sent since, unless the last read is
   * younger than `fresh` ms. Undefined until a full read finishes, or when the top-up can't, so nothing is offered on less.
   */
  async addresses(account: string, run: ScanRead, options: { signal?: AbortSignal; now?: number; fresh?: number } = {}): Promise<string[] | undefined> {
    if (this.unlinking) return undefined;
    const generation = this.generation;
    const now = options.now ?? Date.now();
    const held = this.read(account);
    if (!held || now - held.at >= (options.fresh ?? 0)) {
      const signal = options.signal ? AbortSignal.any([options.signal, this.stop.signal]) : this.stop.signal;
      const found = await readWrittenTo(run, held, { signal, now });
      if (!found || generation !== this.generation || this.unlinking) return undefined;
      for (const address of found.addresses) this.sql.exec("INSERT OR IGNORE INTO written_to (account, address) VALUES (?, ?)", account, address);
      this.sql.exec("INSERT OR REPLACE INTO written_to_read (account, newest, at) VALUES (?, ?, ?)", account, found.newest, now);
    }
    return this.sql.exec("SELECT address FROM written_to WHERE account = ? ORDER BY address", account).toArray().map((row) => String(row.address));
  }
}

/** The inbox, newest first, a page of metadata (sender, labels, date) at a time. */
const INBOX = {
  ...SENT, args: { ...SENT.args, query: "in:inbox" },
};

/**
 * Reads the requested inbox scope and sorts every message it finds into a kind or leaves it. A preview reads the
 * first page of metadata; a full scan goes through Gmail's search (fullScan). `progress` gets the run card's step.
 * An abort stops it and throws.
 */
export async function scanInbox(run: ScanRead, options: { scope?: InboxScope; signal?: AbortSignal; progress?: (step: string) => void; now?: number; limits?: typeof SCAN_LIMITS; clock?: () => number; old?: boolean; people?: Promise<string[] | undefined> } = {}): Promise<Scan> {
  if (options.scope !== "preview") return fullScan(run, options);
  const now = options.now ?? Date.now();
  const started = Date.now();
  const limits = options.limits ?? SCAN_LIMITS;
  options.signal?.throwIfAborted();
  let inbox: Scan["inbox"];
  const [, sent, read] = await Promise.all([
    inboxLabel(run, options.signal).then((label) => { inbox = label; }),
    scanAll(checkedPages(run), SENT, { signal: options.signal, limits: SENT_LIMITS }),
    scanAll(run, { ...INBOX, args: { ...INBOX.args, max_results: PREVIEW_PAGE } }, {
      signal: options.signal, limits, maxPages: 1, clock: options.clock, key: messageId,
      progress: (n) => options.progress?.(`Checked ${counted(n, "inbox email")} on the first page`),
    }),
  ]);
  options.signal?.throwIfAborted();
  const classifying = Date.now();
  const known = new Set(sent.items.flatMap((message) => gmailAddresses(message.to)));
  const threads = new Set(sent.items.map((message) => String(message.threadId ?? "")).filter(Boolean));
  const stopped = read.stopped === "limit" ? "preview" : read.stopped ?? (inbox?.total !== read.scanned ? "incomplete" : undefined);
  const scan: Scan = { ...(inbox ? { inbox } : {}), scanned: read.scanned, ...(stopped ? { stopped } : {}),
    ...(sent.stopped === "error" || sent.stopped === "time" ? { sentIncomplete: true } : {}),
    kinds: empty(), people: 0, marked: 0, ms: 0, inboxPages: read.pages, inboxMs: read.ms, sentMs: sent.ms, classifyMs: 0 };
  for (const message of read.items) sort(scan, message, String(message.messageId ?? message.id), known, threads, now);
  scan.classifyMs = Date.now() - classifying;
  scan.ms = Date.now() - started;
  return scan;
}

const messageId = (message: Message) => String(message.messageId ?? message.id ?? "") || undefined;

/** Gmail's own count for the inbox, or undefined when it doesn't give one. */
const inboxLabel = (run: ScanRead, signal?: AbortSignal): Promise<Scan["inbox"]> => Promise.resolve(run("GMAIL_GET_LABEL", { id: "INBOX" }, signal)).then((result) => {
  const label = fields(result);
  const total = count(label.messagesTotal ?? label.messages_total);
  const unread = count(label.messagesUnread ?? label.messages_unread);
  return total !== undefined && unread !== undefined ? { total, unread } : undefined;
}).catch(() => undefined);

/** A list page that says it has results or another page but carries no list is a failed read, never an empty one. */
const checkedPages = (run: ScanRead): ScanRead => async (tool, args, signal) => {
  const page = await run(tool, args, signal) as { messages?: unknown; resultSizeEstimate?: unknown; result_size_estimate?: unknown } | undefined;
  if (tool === "GMAIL_FETCH_EMAILS" && !Array.isArray(page?.messages)
    && (page?.messages != null || (page?.resultSizeEstimate ?? page?.result_size_estimate) !== 0 || INBOX.next(page))) {
    throw new Error("Gmail did not return a message list");
  }
  return page;
};

/**
 * Gmail charges 5 quota units for each message's metadata and lets one person spend 250 a second, so reading every
 * message tops out near 50 a second: 15,900 took 376 s (KAR-328). A page of up to 500 IDs costs 5. So the full scan
 * asks Gmail's search for each set it needs, IDs only: each category, what's read, what's starred or important, mail
 * from personal mailboxes and from people he writes to, and the threads he answered. It reads metadata only for his
 * newest sent mail and a sample of clutter that names the biggest senders, whose exact counts come from search again.
 */
const IDS = { max_results: PAGE, ids_only: true, include_payload: false, verbose: false };
const METADATA = { include_payload: false, verbose: false };
/** Each query runs once per window between these edges (days), so a big category reads in parallel, not page after page. */
const EDGES = [30, 90, 365, 730, 1460];
/** The first window wholly over a year back, where Primary may hold old automated mail. */
const OLD_WINDOW = 3;
/** Gmail calls in flight at once. */
const CONCURRENT = 8;
/** Clutter metadata read per window to find the biggest senders, and how many of those are counted exactly. */
const SAMPLE = 25;
const TOP_SENDERS = 12;
const FROM_CHUNK = 20;
/** A full scan stops listing after this long and says so; it never offers what it didn't list. */
export const FULL_LIMITS = { items: SCAN_LIMITS.items, ms: 45_000 };
/** The ID-only recheck right before an archive, and the readback after one that didn't confirm. */
export const RECHECK_LIMITS = { items: SCAN_LIMITS.items, ms: 30_000 };
/** Gmail's categories in the precedence clutterCategories gives them. */
const CLUTTER = ["promotions", "social", "forums", "updates"] as const;

/** Gmail's own estimate of the inbox's clutter, all of it and the last 30 days': two searches of one ID each. Undefined when Gmail doesn't say. */
export async function clutterEstimate(run: ScanRead, now = Date.now(), signal?: AbortSignal): Promise<{ total: number; month: number } | undefined> {
  const clutter = `in:inbox {${CLUTTER.map((kind) => `category:${kind}`).join(" ")}}`;
  const estimate = (query: string) => Promise.resolve(run("GMAIL_FETCH_EMAILS", { ...IDS, max_results: 1, query }, signal))
    .then((result) => {
      const page = fields(result);
      return count(page.resultSizeEstimate ?? page.result_size_estimate);
    });
  const [total, month] = await Promise.all([estimate(clutter), estimate(`${clutter} after:${gmailDay(now - 30 * DAY)}`)]).catch(() => [undefined, undefined]);
  return total === undefined ? undefined : { total, month: month ?? 0 };
}

const gmailDay = (at: number) => new Date(at).toISOString().slice(0, 10).replaceAll("-", "/");

/** Search windows, newest first, each a day wider than its edges so no message falls between two; one in two belongs to the newer. */
export function windows(now: number): string[] {
  return [0, ...EDGES].map((from, i) => [
    i < EDGES.length ? `after:${gmailDay(now - (EDGES[i] + 1) * DAY)}` : "",
    from ? `before:${gmailDay(now - (from - 1) * DAY)}` : "",
  ].filter(Boolean).join(" "));
}

/** `run` with at most `n` calls in flight; the rest wait their turn, `first` ones ahead of the others. */
function limited(run: ScanRead, n: number): (first?: boolean) => ScanRead {
  let active = 0;
  const waiting: [(() => void)[], (() => void)[]] = [[], []];
  return (first = false) => async (tool, args, signal) => {
    if (active < n) active++;
    else await new Promise<void>((resolve) => waiting[first ? 0 : 1].push(resolve));
    try {
      signal?.throwIfAborted();
      return await run(tool, args, signal);
    } finally {
      const next = waiting[0].shift() ?? waiting[1].shift();
      if (next) next(); else active--;
    }
  };
}

const search = (query: string, args: Record<string, unknown> = IDS) => ({ ...INBOX, args: { ...args, query } });
const anyOf = (terms: string[]) => `{${terms.join(" ")}}`;
const ids = (chains: Scanned<Message>[]) => chains.flatMap((chain) => chain.items.map(messageId).filter((id): id is string => Boolean(id)));
const stoppedOf = (chains: Scanned<unknown>[]) => (["error", "time", "limit"] as const).find((reason) => chains.some((chain) => chain.stopped === reason));

type Offered = (id: string) => { kind: typeof CLUTTER[number]; window: number } | undefined;

function topSenders(samples: Scanned<Message>[], perWindow: number[], offered: Offered) {
  const sites = new Map<string, { hosts: Set<string>; names: Map<string, number>; weight: number; letters: number; samples: Map<typeof CLUTTER[number], { id: string; name: string }> }>();
  samples.forEach((chain, window) => {
    const found = chain.items.filter((message) => offered(messageId(message) ?? "")?.window === window);
    for (const message of found) {
      const from = person(message.sender);
      const host = from?.handle?.split("@")[1]?.toLowerCase();
      if (!host) continue;
      const domain = site(from!.handle!);
      const entry = sites.get(domain) ?? { hosts: new Set<string>(), names: new Map<string, number>(), weight: 0, letters: 0, samples: new Map() };
      const { kind } = offered(messageId(message)!)!;
      const name = spokenName(from!.name, domain);
      if (!entry.samples.has(kind)) entry.samples.set(kind, { id: messageId(message)!, name });
      entry.hosts.add(host);
      entry.names.set(name, (entry.names.get(name) ?? 0) + 1);
      entry.weight += perWindow[window] / found.length;
      if (NEWSLETTERS.includes(kind)) entry.letters += perWindow[window] / found.length;
      sites.set(domain, entry);
    }
  });
  const ranked = (by: "weight" | "letters") => [...sites.entries()].filter(([, entry]) => entry[by] > 0).sort((a, b) => b[1][by] - a[1][by]);
  return [...new Map([...ranked("weight").slice(0, TOP_SENDERS), ...ranked("letters").slice(0, UNSUBSCRIBE_TOP)])];
}

function countSenders(scan: Scan, top: ReturnType<typeof topSenders>, counts: Scanned<Message>[], offered: Offered): number {
  let attributed = 0;
  top.forEach(([domain, entry], i) => {
    if (counts[i].stopped && counts[i].stopped !== "limit") return;
    const per = new Map<typeof CLUTTER[number], number>();
    for (const id of ids([counts[i]])) {
      const at = offered(id);
      if (at) per.set(at.kind, (per.get(at.kind) ?? 0) + 1);
    }
    for (const [kind, n] of per) {
      const sample = entry.samples.get(kind);
      scan.kinds[kind].senders.set(domain, { names: entry.names, count: n, ...(sample ? { sample } : {}) });
      attributed += n;
    }
  });
  return attributed;
}

async function fullScan(run: ScanRead, options: { signal?: AbortSignal; progress?: (step: string) => void; now?: number; limits?: typeof SCAN_LIMITS; clock?: () => number; old?: boolean; people?: Promise<string[] | undefined> }): Promise<Scan> {
  const now = options.now ?? Date.now();
  const started = Date.now();
  const limits = options.limits ?? FULL_LIMITS;
  options.signal?.throwIfAborted();
  const deadline = AbortSignal.timeout(limits.ms);
  let calls = 0;
  const pool = limited(checkedPages((tool, args, signal) => { calls++; return run(tool, args, signal); }), CONCURRENT);
  const gmail = pool();
  const urgent = pool(true);
  const spans = windows(now);
  const read = { signal: options.signal, deadline, limits, clock: options.clock, key: messageId };
  const list = (query: string, extra: Parameters<typeof scanAll>[2] = {}, via = gmail) => scanAll(via, search(query), { ...read, ...extra });
  const each = (query: string, from = 0) => Promise.all(spans.slice(from).map((span) => list(`${query} ${span}`)));
  const sample = (query: string, size: number) => scanAll(gmail, search(query, { ...METADATA, max_results: size }), { ...read, maxPages: 1 });

  let inbox: Scan["inbox"];
  let listedSoFar = 0;
  const tally = () => {
    let last = 0;
    return (n: number) => {
      if (n === last) return;
      listedSoFar += n - last;
      last = n;
      options.progress?.(`Scanning your full inbox: ${fmt(inbox ? Math.min(listedSoFar, inbox.total) : listedSoFar)}${inbox ? ` of ${fmt(inbox.total)}` : ""}`);
    };
  };
  const label = inboxLabel(gmail, options.signal).then((found) => { inbox = found; });
  const categoryChains = Promise.all(CLUTTER.map((kind) => Promise.all(spans.map((span) => list(`in:inbox category:${kind} ${span}`, { progress: tally() }, urgent)))));
  const firstLook = categoryChains.then((chains) => {
    const found = new Set(ids(chains.flat())).size;
    if (found) options.progress?.(`Found ${counted(found, "promotion, social, update or forum email", "promotions, social, updates and forum emails")}; checking which to keep`);
  });
  const lists = [
    each(`in:inbox is:read ${anyOf(CLUTTER.map((kind) => `category:${kind}`))}`),
    each(`in:inbox ${anyOf(["is:starred", "is:important"])}`),
    each(`in:inbox ${anyOf([...PERSONAL].map((domain) => `from:${domain}`))}`),
    each("in:inbox category:primary"),
    each("in:sent"),
  ] as const;
  const timedOut = new Promise<"pending">((resolve) => deadline.addEventListener("abort", () => resolve("pending"), { once: true }));
  const writing = Promise.race([options.people ?? readWrittenTo(gmail, undefined, { signal: options.signal, deadline }).then((found) => found?.addresses), timedOut]);
  const knownLists = writing.then((addresses): Promise<Scanned<Message>[]> | undefined => !Array.isArray(addresses) ? undefined : Promise.all(Array.from({ length: Math.ceil(addresses.length / FROM_CHUNK) }, (_, i) =>
    list(`in:inbox ${anyOf(addresses.slice(i * FROM_CHUNK, (i + 1) * FROM_CHUNK).map((address) => `from:${address}`))}`))));
  const sampled = firstLook.then(() => Promise.all(spans.map((span) => sample(`in:inbox ${anyOf(CLUTTER.map((kind) => `category:${kind}`))} ${span}`, SAMPLE))));
  const [, categories, reads, marked, personal, oldPrimary, threads, addresses, knownFound, samples] = await Promise.all([
    label, categoryChains, ...lists, writing, knownLists, sampled, firstLook,
  ]);
  const knownChains = knownFound ?? [];
  options.signal?.throwIfAborted();
  const listMs = Date.now() - started;
  const classifying = Date.now();

  const where = new Map<string, { kind: typeof CLUTTER[number]; window: number; thread: string }>();
  CLUTTER.forEach((kind, k) => categories[k].forEach((chain, window) => {
    for (const message of chain.items) {
      const id = messageId(message)!;
      if (!where.has(id)) where.set(id, { kind, window, thread: String(message.threadId ?? "") });
    }
  }));
  const markedIds = new Set(ids(marked));
  const primaryIds = new Set(ids(oldPrimary));
  const people = new Set([...ids(personal), ...ids(knownChains)]);
  const answered = new Set(threads.flatMap((chain) => chain.items.map((message) => String(message.threadId ?? ""))).filter(Boolean));
  const readIds = new Set(ids(reads));
  const fromPeople = (id: string, thread: string) => people.has(id) || answered.has(thread);
  const offered = (id: string) => {
    const at = where.get(id);
    return at && !markedIds.has(id) && !primaryIds.has(id) && !fromPeople(id, at.thread) && !(at.kind === "updates" && at.window === 0) ? at : undefined;
  };
  const listedChains = categories.flat();
  const stopped = stoppedOf(listedChains);
  const scan: Scan = { ...(inbox ? { inbox } : {}), scanned: new Set([...where.keys(), ...markedIds, ...ids(oldPrimary)]).size, ...(stopped ? { stopped } : {}),
    ...(addresses === undefined || threads.some((chain) => chain.stopped === "error" || chain.stopped === "time")
      || [...listedChains, ...threads].some((chain) => chain.items.some((message) => !message.threadId)) ? { sentIncomplete: true } : {}),
    ...(stoppedOf([...marked, ...personal, ...knownChains, ...reads, ...oldPrimary]) ? { keepIncomplete: true } : {}),
    ...(addresses === "pending" ? { peopleIncomplete: true } : {}),
    sampled: true, kinds: empty(), people: 0, marked: markedIds.size, ms: 0,
    inboxPages: listedChains.reduce((sum, chain) => sum + chain.pages, 0), inboxMs: listMs, sentMs: Math.max(...threads.map((chain) => chain.ms)), classifyMs: 0 };
  const perWindow = spans.map(() => 0);
  for (const [id, at] of where) {
    if (markedIds.has(id) || primaryIds.has(id)) continue;
    if (fromPeople(id, at.thread)) { scan.people++; continue; }
    if (!offered(id)) continue;
    const bucket = scan.kinds[at.kind];
    bucket.ids.push(id);
    if (!readIds.has(id)) bucket.unread.push(id);
    perWindow[at.window]++;
  }
  const old = new Set(oldPrimary.slice(OLD_WINDOW).flatMap((chain) => chain.items).filter((message) => {
    const id = messageId(message)!;
    return !where.has(id) && !markedIds.has(id) && !fromPeople(id, String(message.threadId ?? ""));
  }).map((message) => messageId(message)!));
  scan.classifyMs = Date.now() - classifying;
  const eligible = CLUTTER.reduce((sum, kind) => sum + scan.kinds[kind].ids.length, 0);
  if (eligible) options.progress?.(`Found ${counted(eligible, "email")} to clear${inbox ? ` in ${fmt(inbox.total)}` : ""}; naming the biggest senders`);

  const naming = Date.now();
  const top = topSenders(samples, perWindow, offered);
  const counts = await Promise.all(top.map(([, entry]) => list(`in:inbox ${anyOf([...entry.hosts].map((host) => `from:${host}`))}`)));
  options.signal?.throwIfAborted();
  scan.sampled = countSenders(scan, top, counts, offered) < eligible;
  const sendersMs = Date.now() - naming;

  const checking = Date.now();
  if (old.size && !options.old) scan.oldUnchecked = old.size;
  if (old.size && options.old) {
    options.progress?.(`Checking ${counted(old.size, "older Primary email")} for automated senders`);
    const known = new Set(Array.isArray(addresses) ? addresses : []);
    const metadata = await scanAll(gmail, search(`in:inbox category:primary before:${gmailDay(now - (365 - 1) * DAY)}`, { ...METADATA, max_results: PAGE }), read);
    options.signal?.throwIfAborted();
    const checked: Scan = { ...scan, kinds: empty(), people: 0, marked: 0 };
    for (const message of metadata.items) {
      const id = messageId(message)!;
      if (old.has(id)) sort(checked, message, id, known, answered, now);
    }
    scan.kinds.old = checked.kinds.old;
    scan.people += checked.people;
    if (metadata.stopped) scan.oldStopped = true;
  }
  scan.phases = { listMs, sendersMs, oldMs: Date.now() - checking, calls };
  scan.ms = Date.now() - started;
  return scan;
}

/**
 * Whether a message is from a person, leaning towards yes, since a person's mail is never archived: someone he writes to,
 * a thread he answered, a personal mailbox that isn't a machine's, or Primary mail that isn't from a machine or is a reply.
 */
function fromPerson(message: Message, labels: Set<string>, handle: string | undefined, known: Set<string>, threads: Set<string>): boolean {
  if (isPerson(handle, known) || threads.has(String(message.threadId ?? ""))) return true;
  const primary = labels.has("CATEGORY_PERSONAL") || ![...labels].some((label) => label.startsWith("CATEGORY_"));
  return primary && (!AUTOMATED.test((handle ?? "").split("@")[0]) || /^re:/i.test(String(message.subject ?? "")));
}

/** Puts one message in its kind's bucket, or counts it as left alone. */
function sort(scan: Scan, message: Message, id: string, known: Set<string>, threads: Set<string>, now: number): void {
  const labels = gmailLabels(message);
  if (!labels.size) return;
  if (labels.has("STARRED") || labels.has("IMPORTANT")) { scan.marked++; return; }
  const from = person(message.sender);
  if (fromPerson(message, labels, from?.handle, known, threads)) { scan.people++; return; }
  const at = Date.parse(String(message.messageTimestamp ?? ""));
  const age = Number.isFinite(at) ? now - at : 0;
  const kind = clutterCategories(labels)[0] ?? (age > OLD_AFTER ? "old" : undefined);
  if (!kind || (kind === "updates" && age <= UPDATES_AFTER)) return;
  const bucket = scan.kinds[kind];
  bucket.ids.push(id);
  if (labels.has("UNREAD")) bucket.unread.push(id);
  const domain = site(from!.handle!);
  const name = spokenName(from?.name, domain);
  const sender = bucket.senders.get(domain) ?? { names: new Map(), count: 0, sample: { id, name } };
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
export function cleanupPlan(scan: Scan, kinds: Kind[] = DEFAULT_KINDS, compact = false): { text: string; bulk?: Bulk } {
  const chosen = KINDS.filter((kind) => kinds.includes(kind) && scan.kinds[kind].ids.length);
  const head = scan.inbox ? `Your inbox has ${counted(scan.inbox.total, "email")}, ${fmt(scan.inbox.unread)} unread.` : `I read ${counted(scan.scanned, "email")} in your inbox.`;
  if (scan.stopped && !scan.scanned) return { text: "I couldn't check any emails. No emails were changed." };
  const partial = scan.stopped === "preview"
    ? ` On the first page I checked ${counted(scan.scanned, "email")}. The rest of the inbox wasn't checked. You can ask for a full inbox scan.`
    : scan.stopped === "incomplete"
    ? ` I couldn't verify the full inbox, so this only covers the ${counted(scan.scanned, "email")} I checked.`
    : scan.stopped
    ? ` I read ${fmt(scan.scanned)} before ${scan.stopped === "time" ? "I ran out of time" : scan.stopped === "limit" ? "I reached my limit" : "Gmail stopped answering"}, so this only covers those.` : "";
  const unchecked = scan.oldUnchecked ?? 0;
  const older = !kinds.includes("old") && scan.kinds.old.ids.length
    ? ` Another ${scan.kinds.old.ids.length === 1 ? "automated email in Primary is" : `${fmt(scan.kinds.old.ids.length)} automated emails in Primary are`} over a year old; say if you want ${scan.kinds.old.ids.length === 1 ? "it" : "those"} cleared too.`
    : !kinds.includes("old") && unchecked
    ? ` Another ${unchecked === 1 ? "email in Primary is" : `${fmt(unchecked)} emails in Primary are`} over a year old; say if you want me to check ${unchecked === 1 ? "it" : "those"} for automated mail.`
    : kinds.includes("old") && scan.oldStopped ? " I couldn't check all the older Primary mail, so the old ones here are only those I checked." : "";
  const kept = ` Mail from real people${scan.people ? ` (${fmt(scan.people)})` : ""}, starred and important mail${scan.marked ? ` (${fmt(scan.marked)})` : ""} and the rest of Primary stay put.`;
  if (!chosen.length) return { text: `${head}${partial} ${scan.stopped ? "I didn't find any clutter in the emails I checked." : "There's no clutter to clear."}${kept}${older}` };
  const ids = chosen.flatMap((kind) => scan.kinds[kind].ids);
  const unread = chosen.flatMap((kind) => scan.kinds[kind].unread);
  const senders = new Map<string, Sender>();
  for (const kind of chosen) {
    for (const [domain, sender] of scan.kinds[kind].senders) {
      const all = senders.get(domain) ?? { names: new Map(), count: 0 };
      all.count += sender.count;
      for (const [name, n] of sender.names) all.names.set(name, (all.names.get(name) ?? 0) + n);
      senders.set(domain, all);
    }
  }
  const biggest = [...senders.values()].sort((a, b) => b.count - a.count)
    .map((sender) => ({ label: [...sender.names].sort((a, b) => b[1] - a[1])[0][0], count: sender.count }));
  const bulk = archive(ids, unread, scan.gmailAccount, biggest.slice(0, BREAKDOWN), chosen.includes("old") ? scan.kinds.old.ids : []);
  if (compact) {
    const categories = listed(chosen.map((kind) => kind === "updates" ? "older updates" : kind));
    const scope = scan.stopped === "preview" ? `I checked ${counted(scan.scanned, "email")} on Gmail's first page only.`
      : scan.stopped ? `I checked ${counted(scan.scanned, "email")} before I had to stop.` : `I checked all ${counted(scan.scanned, "email")} in your inbox.`;
    return { bulk, text: `${scope} Personal, starred, important and Primary mail stays put. Archive and mark read ${counted(ids.length, "email")} (${categories})?` };
  }
  const parts = chosen.map((kind) => {
    const phrase = PHRASES[kind](scan.kinds[kind].ids.length);
    return kind === "promotions" && !scan.sampled ? `${phrase} from ${counted(scan.kinds.promotions.senders.size, "sender")}` : phrase;
  });
  const top = biggest.slice(0, 3).map((sender) => `${sender.label} (${fmt(sender.count)})`);
  const named = !top.length ? "" : top.length === 1 ? (scan.sampled ? ` The biggest sender is ${top[0]}.` : ` They're all from ${top[0]}.`) : ` The biggest senders are ${listed(top)}.`;
  const text = `${head}${partial} Of those, ${listed(parts)}.${named}${kept}${older} ${ids.length === 1 ? "Archive it and mark it read?" : `Archive those ${fmt(ids.length)} and mark them read?`}`;
  return { text, bulk };
}

/** How many of the biggest senders the confirm card lists with their counts. */
const BREAKDOWN = 5;

/** Archive and mark read `ids`, 1,000 at a time; undo puts them all back in the inbox, and the `unread` ones back to unread. `breakdown` is the biggest senders the card lists. */
export const archive = (ids: string[], unread: string[], account?: string, breakdown: { label: string; count: number }[] = [], primary: string[] = []): Bulk => ({
  app: "gmail", tool: "GMAIL_BATCH_MODIFY_MESSAGES", idsArg: "messageIds", batch: BATCH, args: { removeLabelIds: ["INBOX", "UNREAD"] },
  ids, noun: ids.length === 1 ? "email" : "emails", verb: "archived and marked read",
  gmailCleanup: { account, ...(breakdown.length ? { breakdown } : {}), ...(primary.length ? { primary } : {}) },
  undo: [
    { tool: "GMAIL_BATCH_MODIFY_MESSAGES", idsArg: "messageIds", batch: BATCH, args: { addLabelIds: ["INBOX"] } },
    { tool: "GMAIL_BATCH_MODIFY_MESSAGES", idsArg: "messageIds", batch: BATCH, args: { addLabelIds: ["UNREAD"] }, ids: unread },
  ],
});

/** Each query's message IDs across the whole inbox, one search per date window; undefined when any list didn't finish. */
async function listedIds(run: ScanRead, queries: string[], options: { signal?: AbortSignal; now?: number; limits?: typeof SCAN_LIMITS }): Promise<Set<string>[] | undefined> {
  const limits = options.limits ?? RECHECK_LIMITS;
  const gmail = limited(checkedPages(run), CONCURRENT)();
  const read = { signal: options.signal, deadline: AbortSignal.timeout(limits.ms), limits, key: messageId };
  const spans = windows(options.now ?? Date.now());
  const lists = await Promise.all(queries.map((query) => Promise.all(spans.map((span) => scanAll(gmail, search(`${query} ${span}`), read)))));
  options.signal?.throwIfAborted();
  return stoppedOf(lists.flat()) ? undefined : lists.map((chains) => new Set(ids(chains)));
}

/**
 * Right before a cleanup's archive: the planned emails still in the inbox and not starred, important or in Primary
 * (unless he asked for old Primary mail), and which of those are unread now, so the write and its Undo cover only
 * what it changes. Undefined when Gmail couldn't list it all, so nothing is changed.
 */
export async function recheck(run: ScanRead, bulk: Bulk, options: { signal?: AbortSignal; now?: number; limits?: typeof SCAN_LIMITS } = {}): Promise<{ bulk: Bulk; changed: number } | undefined> {
  const lists = await listedIds(run, ["in:inbox", "in:inbox is:unread", `in:inbox ${anyOf(["is:starred", "is:important"])}`, "in:inbox category:primary"], options);
  if (!lists) return undefined;
  const [inbox, unread, marked, primary] = lists;
  const asked = new Set(bulk.gmailCleanup?.primary ?? []);
  const planned = (Array.isArray(bulk.ids) ? bulk.ids : []).map(String);
  const kept = planned.filter((id) => inbox.has(id) && !marked.has(id) && (!primary.has(id) || asked.has(id)));
  const cleanup = bulk.gmailCleanup ?? {};
  return { bulk: archive(kept, kept.filter((id) => unread.has(id)), cleanup.account, cleanup.breakdown, cleanup.primary?.filter((id) => kept.includes(id))), changed: planned.length - kept.length };
}

export const isCleanup = (action: AppAction | undefined): action is AppAction & { tool: typeof REMY_BULK; arguments: { gmailCleanup: NonNullable<Bulk["gmailCleanup"]> } } =>
  action?.tool === REMY_BULK && Boolean(action.arguments.gmailCleanup);

const YES = /^(?:yes|yeah|yep|yup|sure|ok|okay|go ahead|do it|please do|absolutely|sounds good|confirm(?: it)?|approve(?: it)?|run it)\b/i;
const ARCHIVE = /^archive (?:them|it|(?:all )?(?:those|these)(?: [0-9][0-9,.]*)?(?: e-?mails?)?)(?: and mark (?:them|it) (?:as )?read)?$/i;

/** Whether a count he typed is the plan's: the same digits, or them with one extra digit typed in (12,1974 for 12,974). */
const sameCount = (typed: string, planned: number) => {
  const digits = typed.replace(/\D/g, "");
  const want = String(planned);
  if (digits === want) return true;
  if (digits.length !== want.length + 1) return false;
  return [...digits].some((_, i) => digits.slice(0, i) + digits.slice(i + 1) === want);
};

/** His answer to a cleanup plan; a count that isn't the plan's `planned` is a change, not a yes. */
export function archiveReply(text: string, planned?: number): "yes" | "no" | "clarify" | undefined {
  const words = text.trim().replace(/[.!]+$/, "").replace(/\s+/g, " ");
  if (/^(?:no|nope|cancel|never mind|(?:please )?(?:don't|do not) (?:do it|archive (?:them|it|those)))[.!]*$/i.test(words)) return "no";
  const said = words.replace(/(?:,? (?:please|thanks|thank you))+$/i, "").trim();
  const rest = said.replace(YES, "").replace(/^[, ]+/, "");
  const count = /\d[\d,.]*/.exec(rest)?.[0];
  if (count && (planned === undefined || !sameCount(count, planned))) return "clarify";
  if ((YES.test(said) && !rest)
      || ARCHIVE.test(rest.replace(/^(?:go ahead )?and /i, "")) || /^(?:go ahead|do it)$/i.test(rest)) return "yes";
  if (YES.test(words) || /^(?:maybe|i guess|probably|archive)\b/i.test(words)) return "clarify";
  return undefined;
}

export async function archiveResult(run: Promise<{ ok: boolean; text: string; unsure?: boolean }> | undefined):
  Promise<{ ok: boolean; text: string; unsure?: boolean }> {
  if (!run) return { ok: false, text: "Gmail isn't connected, so I archived 0 emails." };
  try {
    return await run;
  } catch (error) {
    console.error(JSON.stringify({ event: "cleanup_result_unknown", error: error instanceof Error ? error.name : "error" }));
    return { ok: false, unsure: true, text: "I couldn't confirm how many emails Gmail archived. Check Gmail before trying again." };
  }
}

/** The action one yes to an unsubscribe runs; the home runs it itself. Its arguments are `{ targets: Unsubscribe[] }`. */
export const REMY_UNSUBSCRIBE = "REMY_UNSUBSCRIBE";
/** How many of the biggest newsletter senders an unsubscribe looks at. */
export const UNSUBSCRIBE_TOP = 10;

/** The kinds whose senders an unsubscribe looks at; the scan names their biggest senders apart from the others' so these always get looked at. */
const NEWSLETTERS: readonly typeof CLUTTER[number][] = ["promotions", "forums"];

/**
 * One sender and how it takes an unsubscribe: an RFC 8058 one-click POST, or an email to its list address. Either is
 * on the sender's own `domain` (its registrable part), so a newsletter can't point the person's Gmail at anyone else.
 */
export interface Unsubscribe { name: string; count: number; domain: string; post?: string; mailto?: { to: string } }

/** What an unsubscribe email says, whatever the newsletter asked for. */
const UNSUBSCRIBE_MAIL = { subject: "unsubscribe", body: "unsubscribe" };

/** A host fit for a POST from the brain: a name with a dot, never an address or localhost. */
const publicHost = (url: URL) => {
  const host = url.hostname.replace(/\.$/, "");
  return url.protocol === "https:" && host.includes(".") && !/^[\d.]+$|^\[|localhost$|\.local$|\.internal$/i.test(host);
};

/**
 * How a message's sender takes an unsubscribe, from its List-Unsubscribe and List-Unsubscribe-Post headers, wherever
 * Composio puts them (Gmail's payload.headers as name and value pairs, or plain keys). An https link counts only with
 * One-Click, since a plain link opens a page that wants clicks; otherwise a mailto address. Either must be on the
 * sender's own domain, from its From header or else `domain` (JARA-139-03, 16). Undefined when there's neither.
 */
export function unsubscribeOf(message: unknown, domain?: string): Pick<Unsubscribe, "domain" | "post" | "mailto"> | undefined {
  const headers = gmailHeaders(message);
  const from = headers.get("from") ?? "";
  const own = (from ? site(/<([^>]+)>/.exec(from)?.[1] ?? from) : "") || (domain ? site(`x@${domain}`) : "");
  if (!own) return undefined;
  const links = [...(headers.get("list-unsubscribe") ?? "").matchAll(/<([^>]+)>/g)].map((match) => match[1].trim());
  const parse = (link: string) => { try { return new URL(link); } catch { return undefined; } };
  if (/list-unsubscribe=one-click/i.test(headers.get("list-unsubscribe-post") ?? "")) {
    const post = links.map(parse).find((url) => url && publicHost(url) && site(`x@${url.hostname.replace(/\.$/, "")}`) === own);
    if (post) return { domain: own, post: post.href };
  }
  const to = links.map(parse).filter((url) => url?.protocol === "mailto:").map((url) => { try { return decodeURIComponent(url!.pathname); } catch { return ""; } })
    .find((address) => /^[^@\s,]+@[^@\s,]+\.[^@\s,]+$/.test(address) && site(address) === own);
  return to ? { domain: own, mailto: { to } } : undefined;
}

/** The biggest newsletter senders (promotions and forums), each with how it takes an unsubscribe, read from one of its emails. */
export async function unsubscribeTargets(run: Execute, scan: Scan, top = UNSUBSCRIBE_TOP): Promise<{ targets: Unsubscribe[]; without: string[]; senders: number; sampled?: boolean; emails: number; scanned: number; stopped?: Scan["stopped"] }> {
  const senders = new Map<string, Sender>();
  for (const kind of NEWSLETTERS) {
    for (const [domain, sender] of scan.kinds[kind].senders) {
      const seen = senders.get(domain);
      senders.set(domain, seen ? { ...seen, count: seen.count + sender.count, ...(seen.sample ?? sender.sample ? { sample: seen.sample ?? sender.sample } : {}) } : sender);
    }
  }
  const biggest = [...senders.entries()].flatMap(([domain, sender]) => sender.sample ? [[domain, { ...sender, sample: sender.sample }] as const] : [])
    .sort((a, b) => b[1].count - a[1].count).slice(0, top);
  const read = await Promise.all(biggest.map(([domain, sender]) => run("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", { message_id: sender.sample.id, format: "metadata" })
    .then((message) => unsubscribeOf(message, domain)).catch(() => undefined)
    .then((how) => ({ name: sender.sample.name, count: sender.count, how }))));
  return {
    targets: read.filter((sender) => sender.how).map((sender) => ({ name: sender.name, count: sender.count, ...sender.how! })),
    without: read.filter((sender) => !sender.how).map((sender) => sender.name),
    senders: senders.size,
    ...(scan.sampled ? { sampled: true } : {}),
    emails: scan.kinds.promotions.ids.length + scan.kinds.forums.ids.length,
    scanned: scan.scanned,
    ...(scan.stopped ? { stopped: scan.stopped } : {}),
  };
}

/** What he hears before an unsubscribe, ending with the exact action, and the action his yes runs; no action when no sender offers one. */
export function unsubscribePlan(found: Awaited<ReturnType<typeof unsubscribeTargets>>): { text: string; action?: AppAction } {
  if (found.stopped && !found.scanned) return { text: "I couldn't check any emails. I didn't unsubscribe you from anything." };
  const head = `${found.stopped ? `In the ${fmt(found.scanned)} inbox emails I could check` : `In all ${fmt(found.scanned)} emails in your inbox`}, ${found.sampled ? `there are ${counted(found.emails, "newsletter email")}` : `newsletters come from ${counted(found.senders, "sender")} (${counted(found.emails, "email")})`}.`;
  const looked = found.targets.length + found.without.length;
  if (!found.targets.length) return { text: `${head} None of the biggest ${fmt(looked)} offer an unsubscribe I can do from here, so it has to be done from a link in one of their emails. I can archive their emails instead.` };
  const named = listed(found.targets.map((target) => target.mailto ? `${target.name} (an email to ${target.mailto.to})` : target.name));
  const rest = found.without.length ? ` ${listed(found.without)} ${found.without.length === 1 ? "doesn't" : "don't"} offer one I can use.` : "";
  const posts = found.targets.filter((target) => target.post).length;
  const mails = found.targets.length - posts;
  const how = [posts ? `${fmt(posts)} by one-click link` : "", mails ? `${fmt(mails)} by email to their list address` : ""].filter(Boolean).join(", ");
  return {
    text: `${head} Of the biggest ${fmt(looked)}, I can unsubscribe you from ${named}.${rest} Their emails stay, and it can't be undone. Unsubscribe from those ${fmt(found.targets.length)}? (Gmail: unsubscribe, ${counted(found.targets.length, "sender")}: ${how})`,
    action: { tool: REMY_UNSUBSCRIBE, arguments: { targets: found.targets } },
  };
}

/** Runs an approved unsubscribe: a one-click POST through `post`, or an email to the list address, one sender at a time. */
export async function runUnsubscribe(run: Execute, post: (url: string) => Promise<boolean>, targets: Unsubscribe[], signal?: AbortSignal, withdrawn = () => false): Promise<{ ok: boolean; done: number; unconfirmed: number; text: string; unsure?: boolean }> {
  const failed: string[] = [];
  let done = 0;
  let unconfirmed = 0;
  let skipped = false;
  for (const target of targets) {
    if (signal?.aborted || withdrawn()) break;
    try {
      const ours = (host: string) => Boolean(target.domain) && site(`x@${host}`) === target.domain;
      if (target.post && publicHost(new URL(target.post)) && ours(new URL(target.post).hostname.replace(/\.$/, ""))) {
        if (await post(target.post)) done++; else if (!withdrawn()) failed.push(target.name);
      } else if (target.mailto && ours(target.mailto.to.split("@")[1] ?? "")) {
        await run("GMAIL_SEND_EMAIL", { recipient_email: target.mailto.to, ...UNSUBSCRIBE_MAIL });
        done++;
      } else failed.push(target.name);
    } catch (error) {
      if (error instanceof WithdrawnRecipient) skipped = true;
      else if (unknownOutcome(error)) unconfirmed++;
      else if (!withdrawn()) failed.push(target.name);
    }
  }
  console.log(JSON.stringify({ event: "unsubscribed", done, failed: failed.length }));
  return {
    done,
    unconfirmed,
    ok: done > 0,
    ...(unconfirmed ? { unsure: true } : {}),
    text: `Unsubscribed from ${fmt(done)} of ${counted(targets.length, "sender")}${failed.length ? `; ${listed(failed)} didn't take it` : ""}${unconfirmed ? `; ${fmt(unconfirmed)} unconfirmed` : ""}${skipped || signal?.aborted || (withdrawn() && done < targets.length) ? "; stopped" : ""}. Senders can take a few days to stop.`,
  };
}
