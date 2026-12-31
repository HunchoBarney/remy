import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import type { AuditOutcome, DeviceKind, Plan } from "../shared/types.ts";
import { attention, inboxWithMarks } from "./insights.ts";
import { bodyHash, passkeyOptions, passkeyVerify, site, STEP_UP_ACTIONS } from "./passkey.ts";
import { reservationCsv, reservationSummary } from "./reservations.ts";
import { csrfRefusal, csrfToken, type Identity, SECURITY_HEADERS } from "./security.ts";
import { ACCOUNT_ID, type Assertion, MAX_EXTRA_CENTS, NAME_CHARS, SHORT_INSTALL, type Source, SourceError } from "./source.ts";
import type { Store } from "./store.ts";

export interface Deps {
  identify(request: Request): Promise<Identity | null>;
  csrfSecret: string;
  source: Source;
  store: Store;
  assets(request: Request): Promise<Response>;
  demo: boolean;
  reservationsDb?: D1Database;
  /** PASSKEY_ENROLL: the one-time secret a passkey registration needs; none means no passkey can be registered. */
  enroll?: string;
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
/** A POST route. Those in STEP_UP_ACTIONS change a person, a code or an allowance, so they need a Touch ID grant for that action and target. */
type Action = { name: string; target?: string; run: Run };
const REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;
const HOME = /^(owner|acct_[0-9a-f]{20}|install:[0-9a-f]{64})$/;
const ACCOUNT_HOME = /^(owner|acct_[0-9a-f]{20})$/;
const PLANS = new Set<unknown>(["standard", "pro", "max", null]);
const ids = (input: Record<string, unknown>) => {
  const list = input.ids;
  if (!Array.isArray(list) || list.length > 500 || !list.every((id) => typeof id === "string" && REQUEST_ID.test(id))) throw new SourceError(400, "invalid");
  return list as string[];
};

const PLAN_NAMES: Record<string, string> = { standard: "Standard", pro: "Pro", max: "Max" };
const KIND_NAMES: Record<string, string> = { mac: "Mac", windows: "PC", ios: "iPhone", tv: "TV" };
/** POSTs that only fetch a challenge: they change nothing, so they're audited only when refused. */
const CHALLENGES = new Set(["passkey.options", "approvals.passkey.options", "approvals.passkey.endorse.options", "approvals.passkey.remove.options", "approvals.key.options"]);
/** How long the browser waits on a brain passkey ceremony; the brain's challenge lasts as long. */
const CEREMONY_MS = 120_000;
/** The user handle of the brain's passkeys, apart from the dashboard's own so one never replaces the other. */
const APPROVALS_USER = "cmVteS1hcHByb3ZhbHM";
const CREDENTIAL = /^[A-Za-z0-9_-]{1,512}$/;
const digest = async (text: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
const hex = async (text: string) => [...(await digest(text))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
/** The brain's WebAuthn challenge for a message it has a passkey sign: the message's SHA-256, base64url (brain/src/passkeys.ts rootChallenge). */
const webauthnChallenge = async (message: string) => btoa(String.fromCharCode(...(await digest(message)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
/** A browser's WebAuthn assertion as the brain takes it; refused when a field is missing. */
function signed(response: unknown): Assertion {
  const { id, response: made } = (response ?? {}) as Partial<AuthenticationResponseJSON>;
  if (typeof id !== "string" || typeof made?.authenticatorData !== "string" || typeof made.clientDataJSON !== "string" || typeof made.signature !== "string") throw new SourceError(400, "invalid");
  return { credential: id, authenticatorData: made.authenticatorData, clientDataJson: made.clientDataJSON, signature: made.signature };
}

/** What a Touch ID confirmation approves, in words the owner can check: who, which device, how much. */
async function approval(name: string, target: string, input: Record<string, unknown>, source: Source): Promise<string> {
  const [home, short] = target.split("/");
  const who = home === "owner" ? "you" : (await source.people().catch(() => [])).find((person) => person.id === home)?.name ?? "this tester";
  switch (name) {
    case "invite.issue": return typeof input.name === "string" && input.name.trim() ? `Issue an invite for ${input.name.trim().slice(0, NAME_CHARS)}` : "Issue an invite";
    case "invite.reissue": return `Make a new code for ${who}`;
    case "account.revoke": return `Revoke ${who} and delete their data`;
    case "install.revoke": return `Sign out device ${short} (${who})`;
    case "home.allowance": return typeof input.cents === "number" ? `Give ${who} $${(input.cents / 100).toFixed(2)} more today` : `Give ${who} more today`;
    case "account.plan": return `Move ${who} to ${PLAN_NAMES[String(input.plan)] ?? "Beta"}`;
    case "install.owner": return Object.hasOwn(KIND_NAMES, String(input.kind)) ? `Add ${KIND_NAMES[String(input.kind)]} ${short} to your home` : `Add device ${short} to your home, its kind pinned on first connect`;
    case "approvals.passkey.add": return "Add a passkey for trusting devices";
    case "approvals.passkey.remove": return "Remove a passkey for trusting devices";
    case "approvals.key.trust": {
      const key = (await source.approvals().catch(() => null))?.keys.find((row) => row.home === "owner" && row.short === short && !row.trusted && row.keySha256 === input.keySha256);
      return key ? `Trust ${key.name ?? `device ${short}`}, key ${key.fingerprint}` : `Trust device ${short}, whose waiting key has changed`;
    }
    default: return "Add a Mac to your home";
  }
}

function action(path: string, request: Request, who: Identity, deps: Deps): Action | null {
  const { source, store, demo } = deps;
  const brainPasskeys = async () => ((await source.approvals())?.passkeys ?? []).map(({ credential, transports }) => ({ id: credential, type: "public-key", transports }));
  /** WebAuthn get options for one of the brain's passkeys to sign `challenge`, user verification required. */
  const signOptions = async (challenge: string) => ({ challenge, rpId: site(request).rpID, timeout: CEREMONY_MS, userVerification: "required", allowCredentials: await brainPasskeys() });
  if (path === "/api/passkey/options") {
    return {
      name: "passkey.options",
      run: async (input) => {
        const made = await passkeyOptions(store, request, who.session, demo, input, deps.enroll);
        const body = (input.body ?? {}) as Record<string, unknown>;
        return { reply: { ...made, label: await approval(String(input.action), String(input.target ?? ""), body, source) } };
      },
    };
  }
  if (path === "/api/passkey/verify") {
    return {
      name: "passkey.verify",       run: async (input) => {
        const done = await passkeyVerify(store, request, who.session, demo, input.response, deps.enroll);
        return { reply: { until: done.until }, detail: done.kind };
      },
    };
  }
  if (path === "/api/invites") {
    return {
      name: "invite.issue",       run: async (input) => {
        const name = input.name === undefined || input.name === "" ? undefined : input.name;
        if (name !== undefined && (typeof name !== "string" || name.trim().length > NAME_CHARS)) throw new SourceError(400, "invalid");
        const issued = await source.invite((name as string | undefined)?.trim() || undefined);
        return { reply: issued, target: issued.account.id };
      },
    };
  }
  if (path === "/api/feedback/read") {
    return { name: "feedback.read", run: async (input) => { const list = ids(input); await store.mark("read", list); return { reply: { read: list.length }, detail: String(list.length) }; } };
  }
  if (path === "/api/crashes/seen") {
    return { name: "crashes.seen", run: async (input) => { const list = ids(input); await store.mark("seen", list); return { reply: { seen: list.length }, detail: String(list.length) }; } };
  }
  if (path === "/api/approvals/passkey-options") {
    return {
      name: "approvals.passkey.options",
      run: async () => {
        const [{ nonce, challenge, endorse }, passkeys] = await Promise.all([source.passkeyChallenge(), brainPasskeys()]);
        return { reply: { nonce, endorse, options: {
          challenge, rp: { id: site(request).rpID, name: "Remy approvals" }, user: { id: APPROVALS_USER, name: "owner-approvals", displayName: "Remy owner, approvals" },
          pubKeyCredParams: [{ type: "public-key", alg: -7 }], timeout: CEREMONY_MS, attestation: "none", excludeCredentials: passkeys,
          authenticatorSelection: { userVerification: "required", residentKey: "preferred" },
        } } };
      },
    };
  }
  if (path === "/api/approvals/passkey-endorse-options") {
    return {
      name: "approvals.passkey.endorse.options",
      run: async (input) => {
        const { nonce, credential, key } = input;
        if (typeof nonce !== "string" || typeof credential !== "string" || !CREDENTIAL.test(credential) || typeof key !== "string" || !CREDENTIAL.test(key)) throw new SourceError(400, "invalid");
        return { reply: { options: await signOptions(await webauthnChallenge(`remy-passkey-add-v1\n${credential}\n${await hex(key)}\n${nonce}`)) } };
      },
    };
  }
  if (path === "/api/approvals/passkeys") {
    return {
      name: "approvals.passkey.add", target: "owner",
      run: async (input) => {
        const { nonce, response } = input as { nonce?: unknown; response?: RegistrationResponseJSON };
        const made = response?.response;
        if (typeof nonce !== "string" || typeof response?.id !== "string" || !CREDENTIAL.test(response.id) || typeof made?.publicKey !== "string"
          || typeof made.authenticatorData !== "string" || typeof made.clientDataJSON !== "string") throw new SourceError(400, "passkey_unsupported");
        const { rpID, origin } = site(request);
        const assertion = input.assertion === undefined ? undefined : signed(input.assertion);
        await source.addPasskey({ nonce, credential: response.id, key: made.publicKey, authenticatorData: made.authenticatorData, clientDataJson: made.clientDataJSON, transports: made.transports ?? [], rp: rpID, origin, ...(assertion ? { assertion } : {}) });
        return { reply: { added: true }, detail: response.id.slice(0, 12) };
      },
    };
  }
  if (path === "/api/approvals/passkeys/remove-options") {
    return {
      name: "approvals.passkey.remove.options",
      run: async (input) => {
        if (typeof input.credential !== "string" || !CREDENTIAL.test(input.credential)) throw new SourceError(400, "invalid");
        const { nonce, challenge } = await source.removeChallenge(input.credential);
        return { reply: { nonce, options: await signOptions(challenge) } };
      },
    };
  }
  if (path === "/api/approvals/passkeys/remove") {
    return {
      name: "approvals.passkey.remove", target: "owner",
      run: async (input) => {
        const { credential, nonce } = input;
        if (typeof credential !== "string" || !CREDENTIAL.test(credential) || typeof nonce !== "string") throw new SourceError(400, "invalid");
        await source.removePasskey(credential, nonce, signed(input.response));
        return { reply: { removed: true }, detail: credential.slice(0, 12) };
      },
    };
  }
  const key = /^\/api\/approvals\/owner\/([0-9a-f]{12})\/(options|trust)$/.exec(path);
  if (key) {
    const [, short, verb] = key;
    if (verb === "options") {
      return {
        name: "approvals.key.options",
        run: async () => {
          const made = await source.trustChallenge(short);
          return { reply: { nonce: made.nonce, keySha256: made.keySha256, fingerprint: made.fingerprint, options: await signOptions(made.challenge) } };
        },
      };
    }
    return {
      name: "approvals.key.trust", target: `owner/${short}`,
      run: async (input) => {
        const { nonce, keySha256 } = input;
        if (typeof nonce !== "string" || typeof keySha256 !== "string") throw new SourceError(400, "invalid");
        const { fingerprint } = await source.trust(short, { nonce, keySha256, ...signed(input.response) });
        return { reply: { fingerprint }, detail: fingerprint };
      },
    };
  }
  if (path === "/api/owner-code") return { name: "owner.code", target: "owner", run: async () => ({ reply: await source.ownerCode() }) };
  const bind = /^\/api\/installs\/([0-9a-f]{64})\/owner$/.exec(path);
  if (bind) {
    const [, install] = bind;
    return {
      name: "install.owner", target: `owner/${install.slice(0, 12)}`,
      run: async (input) => {
        const kind = input.kind ?? undefined;
        if (input.install !== install || (kind !== undefined && !(typeof kind === "string" && Object.hasOwn(KIND_NAMES, kind)))) throw new SourceError(400, "invalid");
        await source.bindOwner(install, kind as DeviceKind | undefined);
        return { reply: { bound: true }, detail: String(kind ?? "first_hello") };
      },
    };
  }
  let match = /^\/api\/accounts\/([^/]+)\/(reissue|revoke)$/.exec(path);
  if (match) {
    const [, id, verb] = match;
    if (!ACCOUNT_ID.test(id)) return null;
    if (verb === "reissue") return { name: "invite.reissue", target: id, run: async () => ({ reply: await source.reissue(id) }) };
    return {
      name: "account.revoke", target: id,       run: async () => {
        const done = await source.revoke(id);
        return { reply: done, detail: `installs ${done.installs}, failed ${done.failed}` };
      },
    };
  }
  match = /^\/api\/accounts\/([^/]+)\/plan$/.exec(path);
  if (match) {
    const [, id] = match;
    if (!ACCOUNT_ID.test(id)) return null;
    return {
      name: "account.plan", target: id,
      run: async (input) => {
        const plan = input.plan ?? null;
        if (!PLANS.has(plan)) throw new SourceError(400, "invalid");
        const { installs, failed } = await source.setPlan(id, plan as Plan | null);
        return { reply: { plan, installs, failed }, detail: `${plan ?? "beta"} saved; devices synced ${installs}, failed ${failed}` };
      },
    };
  }
  match = /^\/api\/homes\/([^/]+)\/allowance$/.exec(path);
  if (match) {
    const [, home] = match;
    if (!ACCOUNT_ID.test(home)) return null;
    return {
      name: "home.allowance", target: home,
      run: async (input) => {
        const { cents } = input;
        if (typeof cents !== "number" || !Number.isInteger(cents) || cents < 1 || cents > MAX_EXTRA_CENTS) throw new SourceError(400, "invalid");
        const done = await source.allowance(home, cents);
        return { reply: done, detail: `+${cents}¢, ${done.extraToday}¢ today` };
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
 * The dashboard: the owner's page and its API. Every request must come from the owner through Cloudflare
 * Access. Every POST must also pass the CSRF check, every change needs a Touch ID grant for exactly that
 * action, target and body (a browser Remy drives can't make one), and every POST, done or refused, goes in the audit log.
 */
export async function handle(request: Request, deps: Deps): Promise<Response> {
  const { pathname } = new URL(request.url);
  const api = pathname.startsWith("/api/");
  const who = await deps.identify(request);
  if (!who) return api ? refuse(403, "forbidden") : withHeaders(new Response("Forbidden\n", { status: 403 }));
  if (!api) return request.method === "GET" || request.method === "HEAD" ? withHeaders(await deps.assets(request)) : refuse(405, "method_not_allowed");

  if (pathname === "/api/reservations.csv") {
    if (deps.demo) return refuse(404, "not_found");
    if (request.method !== "POST") {
      const reply = refuse(405, "method_not_allowed");
      reply.headers.set("allow", "POST");
      return reply;
    }
    const refused = await csrfRefusal(request, deps.csrfSecret, who.session);
    if (refused) return refuse(403, refused);
    if (!(await body(request))) return refuse(400, "invalid");
    if (!deps.reservationsDb) return refuse(503, "reservations_unavailable");
    try {
      return withHeaders(await reservationCsv(deps.reservationsDb));
    } catch {
      return refuse(503, "reservations_unavailable");
    }
  }

  if (request.method === "POST") {
    const found = action(pathname, request, who, deps);
    if (!found) return refuse(404, "not_found");
    const log = (outcome: AuditOutcome, detail?: string, target = found.target) =>
      deps.store.record({ actor: who.email, action: found.name, ...(target ? { target } : {}), outcome, ...(detail ? { detail } : {}) });
    /** An outcome the audit log couldn't take after the action ran: one line in Workers Logs, never a code or token, and false. */
    const outcome = (result: AuditOutcome, detail?: string, target = found.target) => log(result, detail, target).then(() => true, () => {
      console.error(JSON.stringify({ audit: "outcome_lost", action: found.name, ...(target ? { target } : {}), outcome: result }));
      return false;
    });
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
    if (STEP_UP_ACTIONS.has(found.name) && !(await deps.store.consumeGrant(who.session, found.name, found.target ?? "", await bodyHash(input), Date.now()))) {
      await log("refused", "step_up");
      return json({ error: "step_up", action: found.name, target: found.target ?? "" }, 403);
    }
    if (!CHALLENGES.has(found.name)) {
      try {
        await log("started");
      } catch {
        return refuse(503, "audit_unavailable");
      }
    }
    let done: Awaited<ReturnType<Run>>;
    try {
      done = await found.run(input);
    } catch (error) {
      const known = error instanceof SourceError;
      await outcome(known && error.status < 500 ? "refused" : "failed", known ? error.code : "error");
      return known ? refuse(error.status, error.code) : refuse(502, "unavailable");
    }
    const reply = json(done.reply, 200);
    if (!CHALLENGES.has(found.name) && !(await outcome("ok", done.detail, done.target ?? found.target))) reply.headers.set("x-audit", "incomplete");
    return reply;
  }

  if (request.method !== "GET") return refuse(405, "method_not_allowed");
  try {
    switch (pathname) {
      case "/api/session":
        return json({ email: who.email, csrf: await csrfToken(deps.csrfSecret, who.session), demo: deps.demo, reservationsAvailable: !deps.demo && !!deps.reservationsDb });
      case "/api/reservations/summary": {
        if (deps.demo) return refuse(404, "not_found");
        if (!deps.reservationsDb) return refuse(503, "reservations_unavailable");
        try {
          return json({ days: await reservationSummary(deps.reservationsDb) });
        } catch {
          return refuse(503, "reservations_unavailable");
        }
      }
      case "/api/overview":
        return json(await deps.source.overview());
      case "/api/people":
        return json({ people: await deps.source.people() });
      case "/api/invites":
        return json({ invites: await deps.source.invites() });
      case "/api/inbox":
        return json(await inboxWithMarks(deps.source, deps.store));
      case "/api/attention":
        return json(await attention(deps.source, deps.store));
      case "/api/requests": {
        const query = new URL(request.url).searchParams;
        const pick = (name: string) => query.get(name)?.slice(0, 64) || undefined;
        return json({ requests: await deps.source.requests({ outcome: pick("outcome"), app: pick("app"), reason: pick("reason"), home: pick("home"), since: Number(query.get("since")) || undefined }) });
      }
      case "/api/failures":
        return json({ groups: await deps.source.failures() });
      case "/api/funnel":
        return json({ funnel: await deps.source.funnel() });
      case "/api/live":
        return json({ runs: await deps.source.live() });
      case "/api/approvals":
        return json(await deps.source.approvals());
      case "/api/relinks": {
        const home = new URL(request.url).searchParams.get("home");
        if (home !== null && !ACCOUNT_HOME.test(home)) return refuse(400, "invalid");
        return json({ relinks: await deps.source.relinks(home ?? undefined) });
      }
      case "/api/system":
        return json(await deps.source.system());
      case "/api/audit":
        return json({ entries: await deps.store.list(200) });
      default: {
        const one = /^\/api\/requests\/([^/]+)$/.exec(pathname);
        if (one && REQUEST_ID.test(one[1])) {
          const home = new URL(request.url).searchParams.get("home") ?? undefined;
          if (home !== undefined && !HOME.test(home)) return refuse(400, "invalid");
          const { text, ...detail } = await deps.source.request(one[1], home);
          return json(detail.attached && text ? { ...detail, text } : detail);
        }
        return refuse(404, "not_found");
      }
    }
  } catch (error) {
    return error instanceof SourceError ? refuse(error.status, error.code) : refuse(502, "unavailable");
  }
}
