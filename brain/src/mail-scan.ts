import { scanAll, type ScanRead } from "./bulk.ts";
import { time } from "./feed.ts";
import { gmailLabels } from "./gmail-metadata.ts";
import { MAIL_HISTORY_DAYS, MAIL_RETRY_MS, MAIL_SCAN_MS, MAIL_WINDOW_DAYS } from "./mail-source.ts";

export { MAIL_HISTORY_DAYS, MAIL_SCAN_MS, MAIL_WINDOW_DAYS } from "./mail-source.ts";
const DAY = 86_400_000;
const PAGE = 50;
const RECENT_PAGES = 40;
const OLDER_PAGES = 10;
/** A connect scan with more than one page of mail reads this many equal stretches of the window at once. */
const STRETCHES = 5;
/** Pages the older stretches leave for the newest until it is done, so a mailbox too big for one scan still gets its last days read. */
const NEWEST_PAGES = 10;
const BOOKING_SEARCH = "subject:flight subject:itinerary subject:reservation subject:booking";

type GmailRow = Record<string, any>;
type GmailPage = { messages?: unknown; resultSizeEstimate?: number; result_size_estimate?: number; nextPageToken?: string; next_page_token?: string };

export interface MailScan {
  messages: GmailRow[];
  cutoff: number;
  /** Every email after this time was read, his replies too, however many there were before; unset when part of the read failed or it may have gaps. */
  since?: number;
  olderRepliesVerified: boolean;
  read: number;
  pages: number;
  requests: number;
  partial: boolean;
  /** Partial only because the mailbox holds more than one scan reads, so reading again finds no more. */
  capped: boolean;
  ms: number;
}

const id = (row: GmailRow) => typeof row.messageId === "string" && /^[\w-]{1,128}$/.test(row.messageId) ? row.messageId : undefined;
const cursor = (page: GmailPage | null | undefined) =>
  [page?.nextPageToken, page?.next_page_token].find((value) => typeof value === "string" && value.length > 0);
const rows = (page: GmailPage) =>
  Array.isArray(page.messages) ? page.messages.filter((value): value is GmailRow => !!value && typeof value === "object") : [];

export async function scanHomeMail(run: ScanRead, now: number,
  options: { deadline?: AbortSignal; cancel?: AbortSignal; progress?: (read: number) => void; recentOnly?: boolean } = {}): Promise<MailScan> {
  const started = Date.now();
  const cutoff = Math.floor((now - MAIL_WINDOW_DAYS * DAY) / 1000) * 1000;
  const deadline = options.deadline ?? AbortSignal.timeout(MAIL_SCAN_MS);
  let requests = 0;
  let recentCount = 0;
  let olderCount = 0;
  const read = async (query: string, maxPages: number, progress?: (read: number) => void, more: () => boolean = () => true) => {
    const seen = new Set<string>();
    let invalid = false;
    let full = false;
    const found = await scanAll(async (tool, args, signal) => {
      requests++;
      const page = await run(tool, args, signal) as GmailPage | null | undefined;
      if (!page || (!Array.isArray(page.messages) && (page.messages != null
        || (page.resultSizeEstimate ?? page.result_size_estimate) !== 0 || cursor(page)))) {
        throw new Error("Gmail did not return message metadata");
      }
      return page;
    }, {
      tool: "GMAIL_FETCH_EMAILS", cursor: "page_token",
      args: { query, max_results: PAGE, include_payload: false, verbose: false, include_spam_trash: false },
      items: rows,
      next: (page) => {
        const next = cursor(page);
        if (next && !more()) { full = true; return undefined; }
        if (next && seen.has(next)) { invalid = true; return undefined; }
        if (next) seen.add(next);
        return next;
      },
    }, { deadline, signal: options.cancel, maxPages, waits: MAIL_RETRY_MS, limits: { items: PAGE * maxPages, ms: MAIL_SCAN_MS }, key: id, progress });
    const capped = !invalid && (full || found.stopped === "limit");
    return { ...found, partial: invalid || full || found.stopped !== undefined, capped };
  };

  const olderFrom = Math.floor((now - MAIL_HISTORY_DAYS * DAY) / 1000);
  const from = cutoff / 1000, until = Math.ceil(now / 1000) + 1;
  const window = (after: number, before: number) => `after:${after} before:${before} {in:inbox in:sent category:primary category:updates ${BOOKING_SEARCH}}`;
  const readRecent = (progress: (read: number) => void) => read(window(from, until), RECENT_PAGES, progress);
  const readAtOnce = async (progress: (read: number) => void) => {
    const first = await read(window(from, until), 1, progress);
    if (first.stopped !== "limit") return first;
    const size = (until - from) / STRETCHES;
    let pages = 0, kept = NEWEST_PAGES;
    const spend = (newest: boolean) => {
      if (newest && kept) kept--;
      if (pages >= RECENT_PAGES - STRETCHES - (newest ? 0 : kept)) return false;
      pages++;
      return true;
    };
    const counts = Array<number>(STRETCHES).fill(0);
    const stretches = await Promise.all(counts.map((_, n) => read(window(from + Math.floor(n * size), n === STRETCHES - 1 ? until : from + Math.floor((n + 1) * size) + 1),
      RECENT_PAGES, (count) => {
        counts[n] = count;
        progress(Math.max(first.scanned, counts.reduce((sum, one) => sum + one, 0)));
      }, () => spend(n === STRETCHES - 1)).finally(() => { if (n === STRETCHES - 1) kept = 0; })));
    const items = [...new Map([first, ...stretches].flatMap((one) => one.items).map((row) => [id(row), row])).values()];
    return { ...first, items, scanned: items.length, pages: stretches.reduce((sum, { pages }) => sum + pages, first.pages),
      partial: stretches.some(({ partial }) => partial), capped: stretches.some(({ capped }) => capped) && stretches.every(({ partial, capped }) => !partial || capped) };
  };
  const [recent, older] = await Promise.all([
    (options.recentOnly ? readAtOnce : readRecent)((count) => {
      recentCount = count;
      options.progress?.(recentCount + olderCount);
    }),
    options.recentOnly ? undefined : read(`after:${olderFrom} before:${cutoff / 1000} {(in:inbox {is:important is:starred}) (in:sent {is:important is:starred}) ${BOOKING_SEARCH} subject:check-in subject:invitation}`, OLDER_PAGES, (count) => {
      olderCount = count;
      options.progress?.(recentCount + olderCount);
    }),
  ]);
  const olderSent = older?.items.some((message) => !gmailLabels(message).has("SENT"))
    ? await read(`after:${olderFrom} before:${cutoff / 1000} in:sent`, OLDER_PAGES, (count) => options.progress?.(recentCount + olderCount + count))
    : undefined;

  const unique = new Map<string, GmailRow>();
  for (const message of [...recent.items, ...(older?.items ?? []), ...(olderSent?.items ?? []).filter((message) => gmailLabels(message).has("SENT"))]) {
    const key = id(message);
    if (!key || unique.has(key)) continue;
    const labels = gmailLabels(message);
    if (["SPAM", "TRASH", "DRAFT"].some((label) => labels.has(label))) continue;
    unique.set(key, message);
  }
  const failed = [recent, older, olderSent].some((one) => one?.partial && !one.capped);
  const since = failed ? undefined : !recent.partial ? cutoff
    : !options.recentOnly && recent.items.length ? Math.max(cutoff, ...recent.items.slice(-PAGE).map((message) => time(message.messageTimestamp, 0))) : undefined;
  return { messages: [...unique.values()], cutoff, ...(since ? { since } : {}), olderRepliesVerified: olderSent?.partial === false && !recent.partial,
    read: recent.scanned + (older?.scanned ?? 0) + (olderSent?.scanned ?? 0),
    pages: recent.pages + (older?.pages ?? 0) + (olderSent?.pages ?? 0), requests,
    partial: recent.partial || (older?.partial ?? false) || (olderSent?.partial ?? false),
    capped: recent.capped && !older?.partial && !olderSent?.partial, ms: Date.now() - started };
}
