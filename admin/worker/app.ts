import type { AuditOutcome } from "../shared/types.ts";
import { passkeyOptions, passkeyVerify } from "./passkey.ts";
import { csrfRefusal, csrfToken, type Identity, SECURITY_HEADERS } from "./security.ts";
import { ACCOUNT_ID, NAME_CHARS, SHORT_INSTALL, type Source, SourceError } from "./source.ts";
import type { Store } from "./store.ts";

export interface Deps {
  identify(request: Request): Promise<Identity | null>;
  csrfSecret: string;
  source: Source;
  store: Store;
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

/** The body of a POST, at most 16 KB of JSON object (a passkey answer is the largest); null when it isn't one. */
async function body(request: Request): Promise<Record<string, unknown> | null> {
  const text = await request.text();
  if (text.length > 16_384) return null;
  if (!text) return {};
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

type Run = (input: Record<string, unknown>) => Promise<{ reply: unknown; target?: string; detail?: string }>;
/** A POST route. `stepUp`: it changes something, so it needs a fresh Touch ID grant as well as the CSRF check. */
type Action = { name: string; target?: string; stepUp: boolean; run: Run };

function action(path: string, request: Request, who: Identity, deps: Deps): Action | null {
  const { source, store, demo } = deps;
  if (path === "/api/passkey/options") {
    return { name: "passkey.options", stepUp: false, run: async (input) => ({ reply: await passkeyOptions(store, request, who.session, demo, input) }) };
  }
  if (path === "/api/passkey/verify") {
    return {
      name: "passkey.verify", stepUp: false,
      run: async (input) => {
        const done = await passkeyVerify(store, request, who.session, demo, input.response);
        return { reply: { until: done.until }, detail: done.kind };
      },
    };
  }
  if (path === "/api/invites") {
    return {
      name: "invite.issue", stepUp: true,
      run: async (input) => {
        const name = input.name === undefined || input.name === "" ? undefined : input.name;
        if (name !== undefined && (typeof name !== "string" || name.trim().length > NAME_CHARS)) throw new SourceError(400, "invalid");
        const issued = await source.invite((name as string | undefined)?.trim() || undefined);
        return { reply: issued, target: issued.account.id };
      },
    };
  }
  if (path === "/api/owner-code") return { name: "owner.code", target: "owner", stepUp: true, run: async () => ({ reply: await source.ownerCode() }) };
  let match = /^\/api\/accounts\/([^/]+)\/(reissue|revoke)$/.exec(path);
  if (match) {
    const [, id, verb] = match;
    if (!ACCOUNT_ID.test(id)) return null;
    if (verb === "reissue") return { name: "invite.reissue", target: id, stepUp: true, run: async () => ({ reply: await source.reissue(id) }) };
    return {
      name: "account.revoke", target: id, stepUp: true,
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
    return { name: "install.revoke", target: `${home}/${short}`, stepUp: true, run: async () => (await source.revokeInstall(home, short), { reply: { revoked: true } }) };
  }
  return null;
}

/**
 * The dashboard: the owner's page and its API. Every request must come from the owner through Cloudflare
 * Access. Every POST must also pass the CSRF check, every change needs a Touch ID grant from the last two
 * minutes (a browser Remy drives can't make one), and every POST, done or refused, goes in the audit log.
 */
export async function handle(request: Request, deps: Deps): Promise<Response> {
  const { pathname } = new URL(request.url);
  const api = pathname.startsWith("/api/");
  const who = await deps.identify(request);
  if (!who) return api ? refuse(403, "forbidden") : withHeaders(new Response("Forbidden\n", { status: 403 }));
  if (!api) return request.method === "GET" || request.method === "HEAD" ? withHeaders(await deps.assets(request)) : refuse(405, "method_not_allowed");

  if (request.method === "POST") {
    const found = action(pathname, request, who, deps);
    if (!found) return refuse(404, "not_found");
    const log = (outcome: AuditOutcome, detail?: string, target = found.target) =>
      deps.store.record({ actor: who.email, action: found.name, ...(target ? { target } : {}), outcome, ...(detail ? { detail } : {}) });
    const refused = await csrfRefusal(request, deps.csrfSecret, who.session);
    if (refused) {
      await log("refused", refused);
      return refuse(403, refused);
    }
    if (found.stepUp && !(await deps.store.granted(who.session, Date.now()))) {
      await log("refused", "step_up");
      return refuse(401, "step_up");
    }
    const input = await body(request);
    if (!input) {
      await log("refused", "invalid");
      return refuse(400, "invalid");
    }
    try {
      const { reply, detail, target } = await found.run(input);
      if (found.name !== "passkey.options") await log("ok", detail, target ?? found.target);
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
        return json({ entries: await deps.store.list(200) });
      default:
        return refuse(404, "not_found");
    }
  } catch (error) {
    return error instanceof SourceError ? refuse(error.status, error.code) : refuse(502, "unavailable");
  }
}
