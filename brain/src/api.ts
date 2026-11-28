import { type Accounts, USES_PER_CODE } from "./accounts.ts";
import { bearer, INSTALL_TOKEN, sha256 } from "./homes.ts";
import { isPlan, type Plan } from "./plans.ts";
import type { Inbox } from "./inbox.ts";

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
  /** Puts an account on a paid plan (src/plans.ts), or back on the beta's caps with null; false when there's no such account. */
  setPlan?(id: string, plan: Plan | null): boolean;
}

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
    return json({ id: revoke[1], revoked: true });
  }
  const plan = /^\/admin\/accounts\/([^/]+)\/plan$/.exec(pathname);
  if (method === "POST" && plan && deps.setPlan) {
    const body = await readJSON(request, JSON_BYTES);
    if (body instanceof Response) return body;
    if (body.plan !== null && !isPlan(body.plan)) return error(400, "invalid");
    if (!deps.setPlan(plan[1], body.plan)) return error(404, "not_found");
    return json({ id: plan[1], plan: body.plan });
  }
  if (method === "GET" && pathname === "/admin/feedback") return json({ feedback: deps.inbox.feedbackList(limit) });
  if (method === "GET" && pathname === "/admin/crashes") return json({ crashes: deps.inbox.crashList(limit) });
  const crash = /^\/admin\/crashes\/([^/]+)$/.exec(pathname);
  if (method === "GET" && crash) {
    const report = deps.inbox.crashReport(crash[1]);
    return report ? json(report) : error(404, "not_found");
  }
  return new Response("Not found\n", { status: 404 });
}
