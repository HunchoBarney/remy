import { type Accounts, USES_PER_CODE } from "./accounts.ts";
import { bearer, INSTALL_TOKEN, sha256 } from "./homes.ts";
import type { Inbox } from "./inbox.ts";
import { isHome, type RequestStats, type TurnFilter, type TurnRow, type TurnSummary } from "./requests.ts";
import { OWNER } from "./homes.ts";

/** Largest bodies each route reads. */
const JSON_BYTES = 16 * 1024;
export const CRASH_BYTES = 512 * 1024;

export interface ApiDeps {
  /** jarvis-keys' answer for this install token: 200, or the status it refused it with. */
  checkInstall(token: string): Promise<number>;
  accounts: Accounts;
  inbox: Inbox;
  /** The admin command's bearer token (the ADMIN_TOKEN secret); without it there are no admin routes. */
  adminToken?: string;
  /** Today's spend counter (src/spend.ts). */
  usage?(): unknown;
  /** Signs out the nodes connected to a revoked account's home. */
  signOut?(home: string): Promise<void>;
  /** The request log for the dashboard (src/requests.ts): the rollup here, each home's own rows on demand, and spend per day. */
  requests?: {
    stats: RequestStats;
    list(home: string, filter: TurnFilter): Promise<TurnSummary[]>;
    get(home: string, id: string): Promise<TurnRow | null>;
    spend(since: number): { home: string; day: string; cents: number }[];
  };
}

const DAY_MS = 86_400_000;
const OUTCOMES = new Set(["ok", "failed", "stopped"]);
const LABEL = /^[\p{L}\p{N} ._-]{1,40}$/u;
const REQUEST = /^[A-Za-z0-9_-]{1,64}$/;

const json = (body: unknown, status = 200) => Response.json(body, { status });
const error = (status: number, code: string) => json({ error: code }, status);

/** The body as JSON, or the refusal: 413 past `limit` bytes, 415 when it isn't JSON, 400 when it doesn't parse to an object. */
async function readJSON(request: Request, limit: number): Promise<Record<string, unknown> | Response> {
  if (!/^application\/json\b/i.test(request.headers.get("content-type") ?? "")) return error(415, "unsupported_media_type");
  if (Number(request.headers.get("content-length") ?? 0) > limit) return error(413, "too_large");
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (let read = await reader?.read(); read && !read.done; read = await reader!.read()) {
    size += read.value.byteLength;
    if (size > limit) {
      await reader!.cancel();
      return error(413, "too_large");
    }
    chunks.push(read.value);
  }
  const bytes = new Uint8Array(size);
  chunks.reduce((at, chunk) => (bytes.set(chunk, at), at + chunk.byteLength), 0);
  try {
    const value = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : error(400, "invalid");
  } catch {
    return error(400, "invalid");
  }
}

/**
 * The brain's HTTP routes for the Mac before its node connects (sign-in,
 * feedback, crash reports) and for the owner's admin command. Null for a
 * path that isn't one of them.
 */
export async function api(request: Request, deps: ApiDeps): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  const method = request.method;
  if (pathname.startsWith("/admin/")) return admin(request, pathname, method, deps);
  const route = `${method} ${pathname}`;
  if (!["GET /v1/account", "POST /v1/account/redeem", "POST /v1/feedback", "POST /v1/crash-reports"].includes(route)) return null;
  const token = bearer(request);
  if (!INSTALL_TOKEN.test(token)) return error(401, "unknown_install");
  const status = await deps.checkInstall(token);
  if (status === 401 || status === 403) return error(401, "unknown_install");
  if (status !== 200) return error(503, "unavailable");
  const install = await sha256(token);
  if ((route === "POST /v1/feedback" || route === "POST /v1/crash-reports") && !deps.accounts.account(install)) return error(403, "no_account");
  switch (route) {
    case "GET /v1/account": {
      const account = deps.accounts.account(install);
      return account ? json({ account }) : error(404, "no_account");
    }
    case "POST /v1/account/redeem": {
      const body = await readJSON(request, JSON_BYTES);
      if (body instanceof Response) return body;
      const redeemed = await deps.accounts.redeem(install, typeof body.code === "string" ? body.code : "");
      return "account" in redeemed ? json(redeemed) : error(redeemed.status, redeemed.error);
    }
    case "POST /v1/feedback": {
      const body = await readJSON(request, JSON_BYTES);
      if (body instanceof Response) return body;
      const stored = deps.inbox.feedback(install, body);
      return "id" in stored ? json(stored, 201) : error(stored.status, stored.error);
    }
    default: {
      const body = await readJSON(request, CRASH_BYTES);
      if (body instanceof Response) return body;
      const stored = deps.inbox.crash(install, body);
      return "id" in stored ? json(stored, 201) : error(stored.status, stored.error);
    }
  }
}

/** The feedback that attached each request, by request id. */
function attachments(inbox: Inbox): Map<string, { id: string; text: string }> {
  const attached = new Map<string, { id: string; text: string }>();
  for (const note of inbox.feedbackList(500)) for (const id of note.requests) if (!attached.has(id)) attached.set(id, { id: note.id, text: note.text });
  return attached;
}

/** The dashboard's request routes; null for any other path. No route returns what was said, apart from the feedback a tester attached a request to. */
async function requestRoutes(pathname: string, query: URLSearchParams, limit: number, requests: NonNullable<ApiDeps["requests"]>, inbox: Inbox): Promise<Response | null> {
  const now = Date.now();
  if (pathname === "/admin/requests") {
    const home = query.get("home") ?? undefined;
    const since = query.has("since") ? Number(query.get("since")) : now - 7 * DAY_MS;
    const outcome = query.get("outcome") ?? undefined;
    const app = query.get("app") ?? undefined;
    const reason = query.get("reason") ?? undefined;
    if ((home !== undefined && !isHome(home)) || !Number.isFinite(since) || (outcome !== undefined && !OUTCOMES.has(outcome))
      || [app, reason].some((value) => value !== undefined && !LABEL.test(value))) return error(400, "invalid");
    const filter: TurnFilter = { since, limit, ...(outcome ? { outcome } : {}), ...(app ? { app } : {}), ...(reason ? { reason } : {}) };
    const homes = home ? [home] : requests.stats.homesSince(since);
    const rows = (await Promise.all(homes.map(async (name) => (await requests.list(name, filter)).map((row) => ({ ...row, home: name })))))
      .flat().sort((a, b) => b.at - a.at).slice(0, limit);
    const attached = attachments(inbox);
    return json({ requests: rows.map((row) => ({ ...row, attached: attached.has(row.id) })) });
  }
  const one = /^\/admin\/requests\/([^/]+)$/.exec(pathname);
  if (one) {
    const [, id] = one;
    const named = query.get("home") ?? undefined;
    if ((named !== undefined && !isHome(named)) || !REQUEST.test(id)) return error(400, "invalid");
    let found: { home: string; row: TurnRow } | undefined;
    for (const home of named ? [named] : requests.stats.homesSince(now - 30 * DAY_MS)) {
      const row = await requests.get(home, id);
      if (row) {
        found = { home, row };
        break;
      }
    }
    if (!found) return error(404, "not_found");
    const { home, row } = found;
    const feedback = attachments(inbox).get(id);
    return json({ ...row, home, attached: !!feedback, ...(feedback ? { feedback } : {}) });
  }
  if (pathname === "/admin/failures") {
    const days = Number(query.get("days") ?? 7);
    if (!Number.isInteger(days) || days < 1 || days > 14) return error(400, "invalid");
    return json({ groups: requests.stats.failures(days, now) });
  }
  if (pathname === "/admin/funnel") return json({ homes: requests.stats.funnel() });
  if (pathname === "/admin/live") return json({ runs: requests.stats.live(now) });
  if (pathname === "/admin/overview") {
    const overview = requests.stats.overview(14, now);
    const spent = requests.spend(now - 31 * DAY_MS);
    const month = new Date(now).toISOString().slice(0, 7);
    const days = overview.days.map((day) => {
      const that = spent.filter((row) => row.day === day.day);
      const sum = (rows: typeof that) => Math.round(rows.reduce((total, row) => total + row.cents, 0) * 100) / 100;
      return { ...day, testerCents: sum(that.filter((row) => row.home !== OWNER)), ownerCents: sum(that.filter((row) => row.home === OWNER)) };
    });
    const homes: Record<string, { lastRequest?: number; requestsWeek?: number; centsMonth?: number }> = { ...overview.homes };
    for (const row of spent.filter((entry) => entry.day.startsWith(month))) {
      const home = (homes[row.home] ??= {});
      home.centsMonth = Math.round(((home.centsMonth ?? 0) + row.cents) * 100) / 100;
    }
    return json({ ...overview, days, homes });
  }
  return null;
}

async function admin(request: Request, pathname: string, method: string, deps: ApiDeps): Promise<Response> {
  if (!deps.adminToken) return new Response("Not found\n", { status: 404 });
  if ((await sha256(bearer(request))) !== (await sha256(deps.adminToken))) return error(401, "unauthorized");
  const limit = Math.min(Math.max(Number(new URL(request.url).searchParams.get("limit")) || 50, 1), 500);
  if (method === "POST" && pathname === "/admin/invites") {
    const body = await readJSON(request, JSON_BYTES);
    if (body instanceof Response) return body;
    const { name, uses = USES_PER_CODE } = body;
    if ((name !== undefined && (typeof name !== "string" || name.length > 60)) || !Number.isInteger(uses) || (uses as number) < 1 || (uses as number) > 20) {
      return error(400, "invalid");
    }
    return json(await deps.accounts.invite({ name: name as string | undefined, uses: uses as number }), 201);
  }
  if (method === "GET" && pathname === "/admin/accounts") return json({ accounts: deps.accounts.list() });
  if (method === "GET" && pathname === "/admin/usage" && deps.usage) return json(deps.usage());
  const revoke = /^\/admin\/accounts\/([^/]+)\/revoke$/.exec(pathname);
  if (method === "POST" && revoke) {
    if (!deps.accounts.revoke(revoke[1])) return error(404, "not_found");
    await deps.signOut?.(revoke[1]);
    deps.requests?.stats.forget(revoke[1]);
    return json({ id: revoke[1], revoked: true });
  }
  if (method === "GET" && pathname === "/admin/feedback") return json({ feedback: deps.inbox.feedbackList(limit) });
  if (deps.requests && method === "GET") {
    const found = await requestRoutes(pathname, new URL(request.url).searchParams, limit, deps.requests, deps.inbox);
    if (found) return found;
  }
  if (method === "GET" && pathname === "/admin/crashes") return json({ crashes: deps.inbox.crashList(limit) });
  const crash = /^\/admin\/crashes\/([^/]+)$/.exec(pathname);
  if (method === "GET" && crash) {
    const report = deps.inbox.crashReport(crash[1]);
    return report ? json(report) : error(404, "not_found");
  }
  return new Response("Not found\n", { status: 404 });
}
