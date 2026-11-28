import type { AuditEntry, AuditOutcome } from "../shared/types.ts";
import { csrfRefusal, csrfToken, type Identity, SECURITY_HEADERS } from "./security.ts";
import { ACCOUNT_ID, NAME_CHARS, SHORT_INSTALL, type Source, SourceError } from "./source.ts";

export interface Audit {
  record(entry: Omit<AuditEntry, "id" | "at">): Promise<void>;
  list(limit: number): Promise<AuditEntry[]>;
}

export interface Deps {
  identify(request: Request): Promise<Identity | null>;
  csrfSecret: string;
  source: Source;
  audit: Audit;
  assets(request: Request): Promise<Response>;
  demo: boolean;
}

const withHeaders = (response: Response) => {
  const reply = new Response(response.body, response);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) reply.headers.set(name, value);
  return reply;
};
const json = (body: unknown, status = 200) => withHeaders(Response.json(body, { status }));
const refuse = (status: number, error: string) => json({ error }, status);

/** The body of an action, at most 2 KB of JSON object; null when it isn't one. */
async function body(request: Request): Promise<Record<string, unknown> | null> {
  const text = await request.text();
  if (text.length > 2048) return null;
  if (!text) return {};
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

type Action = { name: string; target?: string; run: (input: Record<string, unknown>) => Promise<{ reply: unknown; target?: string; detail?: string }> };

/** The state-changing routes, by path. */
function action(method: string, path: string, source: Source): Action | null | undefined {
  if (method !== "POST") return undefined;
  if (path === "/api/invites") {
    return {
      name: "invite.issue",
      run: async (input) => {
        const name = input.name === undefined || input.name === "" ? undefined : input.name;
        if (name !== undefined && (typeof name !== "string" || name.trim().length > NAME_CHARS)) throw new SourceError(400, "invalid");
        const issued = await source.invite((name as string | undefined)?.trim() || undefined);
        return { reply: issued, target: issued.account.id };
      },
    };
  }
  if (path === "/api/owner-code") {
    return { name: "owner.code", target: "owner", run: async () => ({ reply: await source.ownerCode() }) };
  }
  let match = /^\/api\/accounts\/([^/]+)\/(reissue|revoke)$/.exec(path);
  if (match) {
    const [, id, verb] = match;
    if (!ACCOUNT_ID.test(id)) return null;
    if (verb === "reissue") return { name: "invite.reissue", target: id, run: async () => ({ reply: await source.reissue(id) }) };
    return {
      name: "account.revoke", target: id,
      run: async () => {
        const done = await source.revoke(id);
        return { reply: done, detail: `installs ${done.installs}, failed ${done.failed}` };
      },
    };
  }
  match = /^\/api\/homes\/([^/]+)\/installs\/([^/]+)\/revoke$/.exec(path);
  if (match) {
    const [, home, short] = match;
    if ((home !== "owner" && !ACCOUNT_ID.test(home)) || !SHORT_INSTALL.test(short)) return null;
    return { name: "install.revoke", target: `${home}/${short}`, run: async () => (await source.revokeInstall(home, short), { reply: { revoked: true } }) };
  }
  return null;
}

/**
 * The dashboard: the owner's page and its API. Every request must come from the owner through
 * Cloudflare Access; every action must also pass the CSRF check, and every action, done or
 * refused, goes in the audit log.
 */
export async function handle(request: Request, deps: Deps): Promise<Response> {
  const { pathname } = new URL(request.url);
  const api = pathname.startsWith("/api/");
  const who = await deps.identify(request);
  if (!who) return api ? refuse(403, "forbidden") : withHeaders(new Response("Forbidden\n", { status: 403 }));
  if (!api) return request.method === "GET" || request.method === "HEAD" ? withHeaders(await deps.assets(request)) : refuse(405, "method_not_allowed");

  const found = action(request.method, pathname, deps.source);
  if (found === null) return refuse(404, "not_found");
  if (found) {
    const log = (outcome: AuditOutcome, detail?: string, target = found.target) =>
      deps.audit.record({ actor: who.email, action: found.name, ...(target ? { target } : {}), outcome, ...(detail ? { detail } : {}) });
    const refused = await csrfRefusal(request, deps.csrfSecret, who.session);
    if (refused) {
      await log("refused", refused);
      return refuse(403, refused);
    }
    const input = await body(request);
    if (!input) {
      await log("refused", "invalid");
      return refuse(400, "invalid");
    }
    try {
      const { reply, detail, target } = await found.run(input);
      await log("ok", detail, target ?? found.target);
      return json(reply, 200);
    } catch (error) {
      const known = error instanceof SourceError;
      await log(known && error.status < 500 ? "refused" : "failed", known ? error.code : "error");
      return known ? refuse(error.status, error.code) : refuse(502, "unavailable");
    }
  }

  if (request.method !== "GET") return refuse(405, "method_not_allowed");
  try {
    switch (pathname) {
      case "/api/session":
        return json({ email: who.email, csrf: await csrfToken(deps.csrfSecret, who.session), demo: deps.demo });
      case "/api/overview":
        return json(await deps.source.overview());
      case "/api/people":
        return json({ people: await deps.source.people() });
      case "/api/invites":
        return json({ invites: await deps.source.invites() });
      case "/api/inbox":
        return json(await deps.source.inbox());
      case "/api/audit":
        return json({ entries: await deps.audit.list(200) });
      default:
        return refuse(404, "not_found");
    }
  } catch (error) {
    return error instanceof SourceError ? refuse(error.status, error.code) : refuse(502, "unavailable");
  }
}
