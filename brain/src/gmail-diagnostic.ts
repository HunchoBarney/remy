import { operatorAuthorized, OWNER } from "./homes.ts";
import { gmailHomeNoise, marketingAddress } from "./gmail-metadata.ts";

export const GMAIL_DIAGNOSTIC_ROUTE = "/admin/kar-432/gmail-diagnostic";
export const GMAIL_DIAGNOSTIC_EXPIRY = Date.parse("2026-12-02T23:59:00Z");
const WINDOW_DAYS = 14;
const DAY_MS = 86_400_000;
const RUN_MS = 90_000;
const CALL_MS = 10_000;
const MAX_MESSAGES = 500;
const PAGE_SIZE = 100;
const MAX_PAGES = 20;
const CONCURRENCY = 6;
export const GMAIL_DIAGNOSTIC_CAP_MICRO_USD = 1_000_000;
export const GMAIL_DIAGNOSTIC_PROVIDER_MICRO_USD = 700_000;
const DISPATCH_MICRO_USD = 3_000;
const COMPOSIO = "https://backend.composio.dev/api/v3.1";
const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me/messages";
const LABELS = new Set([
  "INBOX", "UNREAD", "SENT", "DRAFT", "SPAM", "TRASH", "STARRED", "IMPORTANT", "CHAT",
  "CATEGORY_PERSONAL", "CATEGORY_SOCIAL", "CATEGORY_PROMOTIONS", "CATEGORY_UPDATES", "CATEGORY_FORUMS",
]);

export type GmailDiagnosticRow = Readonly<{
  subject: string;
  senderDomain: string | null;
  labels: readonly string[];
  receivedAt: number | null;
  threadKey: number;
  noise: boolean;
  canReply: boolean;
}>;

type Stop = "budget" | "message_limit" | "page_limit" | "deadline" | "expired" | "upstream" | "mailbox_unavailable";

export type GmailDiagnosticCoverage = Readonly<{
  windowDays: number;
  pages: number;
  messages: number;
  missingReceivedAt: number;
  dispatches: number;
  reservedMicroUsd: number;
  truncated: boolean;
  reason: Stop | null;
}>;

class Stopped extends Error {
  constructor(readonly reason: Stop) { super(reason); }
}

export const gmailDiagnosticEnabled = (flag: string | undefined, now = Date.now()) =>
  flag === "on" && now < GMAIL_DIAGNOSTIC_EXPIRY;

export const gmailDiagnosticResponse = (body: unknown, status = 200, headers?: Record<string, string>) =>
  Response.json(body, { status, headers: { ...headers, "cache-control": "no-store" } });

export const gmailDiagnosticNotFound = () => gmailDiagnosticResponse({ error: "not_found" }, 404);

export async function gmailDiagnosticHttp(request: Request, deps: {
  flag?: string;
  token?: string;
  limit: () => Promise<{ success: boolean }>;
  run: () => Promise<Response>;
}): Promise<Response> {
  if (!gmailDiagnosticEnabled(deps.flag) || !deps.token || request.method !== "POST"
    || request.body || new URL(request.url).search) return gmailDiagnosticNotFound();
  try {
    if (!(await deps.limit()).success) return gmailDiagnosticResponse({ error: "rate_limited" }, 429, { "retry-after": "60" });
    if (!(await operatorAuthorized(request, deps.token))) return gmailDiagnosticResponse({ error: "unauthorized" }, 401);
    if (!gmailDiagnosticEnabled(deps.flag)) return gmailDiagnosticNotFound();
    return await deps.run();
  } catch {
    return gmailDiagnosticResponse({ error: "unavailable" }, 503);
  }
}

const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Stopped("upstream");
  return value as Record<string, unknown>;
};

function metadata(message: Record<string, unknown>, threadKey: number): GmailDiagnosticRow {
  const headers = message.payload === undefined ? [] : object(message.payload).headers ?? [];
  if (!Array.isArray(headers)) throw new Stopped("upstream");
  let subject = "";
  let from = "";
  for (const value of headers) {
    const header = object(value);
    if (typeof header.name !== "string" || typeof header.value !== "string") continue;
    const name = header.name.toLowerCase();
    if (name === "subject" && !subject) subject = header.value;
    if (name === "from" && !from) from = header.value;
  }
  subject = subject.normalize("NFKC").replace(/\p{Cf}/gu, "").replace(/\p{Cc}/gu, " ")
    .replace(/=\?[^?\s]+\?[bq]\?[^?]+\?=|\S*@\S*/giu, "[redacted]").replace(/\s+/gu, " ").trim();
  const address = /<([^<>]+)>\s*$/.exec(from)?.[1] ?? from;
  const domain = /^[^\s@<>]+@([a-z0-9.-]+)$/i.exec(address.trim())?.[1].toLowerCase();
  const senderDomain = domain && domain.length <= 253 && domain.split(".").length > 1
    && domain.split(".").every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part)) ? domain : null;
  const labels = Array.isArray(message.labelIds)
    ? [...new Set(message.labelIds.filter((label): label is string => typeof label === "string" && LABELS.has(label)))]
    : [];
  const at = typeof message.internalDate === "string" && /^\d{1,16}$/.test(message.internalDate) ? Number(message.internalDate) : NaN;
  const receivedAt = Number.isSafeInteger(at) ? at : null;
  const noise = gmailHomeNoise({ subject, labelIds: labels }, address.trim());
  const canReply = !!senderDomain && !marketingAddress(address.trim(), false) && !/^(?:alerts?|updates?|notifi|bot)/i.test(address.trim());
  return { subject: [...subject].slice(0, 300).join(""), senderDomain, labels, receivedAt, threadKey, noise, canReply };
}

export async function readGmailDiagnostic(apiKey: string, fetcher: typeof fetch = fetch, now: () => number = Date.now):
Promise<{ rows: readonly GmailDiagnosticRow[]; coverage: GmailDiagnosticCoverage; snapshotAt: number }> {
  const started = now();
  const rows: GmailDiagnosticRow[] = [];
  let pages = 0;
  let dispatches = 0;
  let reason: Stop | null = null;
  const remaining = () => Math.floor(GMAIL_DIAGNOSTIC_PROVIDER_MICRO_USD / DISPATCH_MICRO_USD) - dispatches;
  const request = async (url: string, init: RequestInit = {}) => {
    const at = now();
    if (at >= GMAIL_DIAGNOSTIC_EXPIRY) throw new Stopped("expired");
    const timeLeft = Math.min(started + RUN_MS, GMAIL_DIAGNOSTIC_EXPIRY) - at;
    if (timeLeft <= 0) throw new Stopped("deadline");
    if (remaining() < 1) throw new Stopped("budget");
    dispatches++;
    const reply = await fetcher(url, {
      ...init,
      headers: { "x-api-key": apiKey, "content-type": "application/json" },
      cache: "no-store", redirect: "error", signal: AbortSignal.timeout(Math.min(CALL_MS, timeLeft)),
    });
    if (!reply.ok) {
      await reply.body?.cancel();
      throw new Stopped("upstream");
    }
    return object(await reply.json());
  };
  try {
    const query = new URLSearchParams({ user_ids: OWNER, toolkit_slugs: "gmail", account_type: "PRIVATE", statuses: "ACTIVE", limit: "2" });
    const accounts = await request(`${COMPOSIO}/connected_accounts?${query}`);
    if (!Array.isArray(accounts.items)) throw new Stopped("upstream");
    const [mailbox] = accounts.items;
    if (accounts.items.length !== 1 || accounts.next_cursor || Number(accounts.total_pages) > 1 || Number(accounts.total_items) > 1
      || mailbox?.toolkit?.slug !== "gmail" || mailbox.status !== "ACTIVE" || mailbox.is_disabled !== false
      || (mailbox.user_id !== undefined && mailbox.user_id !== OWNER)
      || (mailbox.account_type !== undefined && mailbox.account_type !== "PRIVATE")
      || typeof mailbox.id !== "string" || !/^ca_[\w-]{1,128}$/.test(mailbox.id)) throw new Stopped("mailbox_unavailable");
    const gmail = async (endpoint: string) => {
      const reply = await request(`${COMPOSIO}/tools/execute/proxy`, {
        method: "POST",
        body: JSON.stringify({ endpoint, method: "GET", user_id: OWNER, connected_account_id: mailbox.id }),
      });
      if (reply.status !== 200) throw new Stopped("upstream");
      return object(reply.data);
    };
    const window = `after:${Math.floor((started - WINDOW_DAYS * DAY_MS) / 1000)} before:${Math.ceil(started / 1000)}`;
    const seen = new Set<string>();
    const threads = new Map<string, number>();
    const pageTokens = new Set<string>();
    let pageToken: string | undefined;
    do {
      if (pages >= MAX_PAGES) throw new Stopped("page_limit");
      if (remaining() < 2) throw new Stopped("budget");
      const size = Math.min(PAGE_SIZE, MAX_MESSAGES - rows.length);
      const params = new URLSearchParams({ q: window, maxResults: String(size), includeSpamTrash: "false", fields: "messages(id,threadId),nextPageToken" });
      if (pageToken) params.set("pageToken", pageToken);
      const page = await gmail(`${GMAIL}?${params}`);
      pages++;
      const messages = page.messages ?? [];
      if (!Array.isArray(messages) || messages.length > size) throw new Stopped("upstream");
      const ids: { id: string; threadKey: number }[] = [];
      for (const value of messages) {
        const { id, threadId } = object(value);
        if (typeof id !== "string" || !/^[a-z0-9]{1,64}$/i.test(id)
          || typeof threadId !== "string" || !/^[a-z0-9]{1,64}$/i.test(threadId)) throw new Stopped("upstream");
        if (seen.has(id)) continue;
        seen.add(id);
        const threadKey = threads.get(threadId) ?? threads.size;
        threads.set(threadId, threadKey);
        ids.push({ id, threadKey });
      }
      for (let i = 0; i < ids.length;) {
        const count = Math.min(CONCURRENCY, remaining(), ids.length - i);
        if (!count) throw new Stopped("budget");
        const results = await Promise.allSettled(ids.slice(i, i + count).map(async ({ id, threadKey }) => {
          const data = await gmail(`${GMAIL}/${id}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&fields=id,labelIds,internalDate,payload(headers(name,value))`);
          if (data.id !== id) throw new Stopped("upstream");
          return metadata(data, threadKey);
        }));
        for (const result of results) {
          if (result.status === "fulfilled") rows.push(result.value);
        }
        const failed = results.find((result) => result.status === "rejected");
        if (failed) throw failed.reason;
        i += count;
      }
      const next = page.nextPageToken;
      if (next !== undefined && (typeof next !== "string" || !next || next.length > 1024 || pageTokens.has(next))) throw new Stopped("upstream");
      pageToken = next;
      if (pageToken) pageTokens.add(pageToken);
      if (pageToken && rows.length >= MAX_MESSAGES) throw new Stopped("message_limit");
    } while (pageToken);
  } catch (error) {
    reason = now() >= GMAIL_DIAGNOSTIC_EXPIRY ? "expired"
      : now() - started >= RUN_MS ? "deadline"
      : error instanceof Stopped ? error.reason : "upstream";
  }
  if (now() >= GMAIL_DIAGNOSTIC_EXPIRY) reason = "expired";
  return {
    rows,
    snapshotAt: started,
    coverage: {
      windowDays: WINDOW_DAYS, pages, messages: rows.length, missingReceivedAt: rows.filter(({ receivedAt }) => receivedAt === null).length, dispatches,
      reservedMicroUsd: dispatches * DISPATCH_MICRO_USD, truncated: reason !== null, reason,
    },
  };
}
