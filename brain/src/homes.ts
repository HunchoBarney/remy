/**
 * Which home a node connection belongs to. A Mac proves itself with its
 * jarvis-keys install token, which the brain checks with jarvis-keys and
 * forwards on every model call, so caps, tiers and revocation apply per
 * install. An install reaches a home only once it's bound to one: an invited
 * person's, by redeeming their invite code (src/accounts.ts), or the
 * owner's. The owner's Mac, paired before installs had homes, sends its old
 * node token once, and that binds its install to the owner's home.
 */
export const OWNER = "owner";

/** An invited person's account id, which is also the name of their home. */
export const ACCOUNT = /^acct_[0-9a-f]{20}$/;

/** jarvis-keys' install token format; anything else is an old node token. */
export const INSTALL_TOKEN = /^jv1_[A-Za-z0-9_-]{43}$/;

/** Why an install that hasn't signed in is refused; the Mac then shows its sign-in step. */
export const INVITE_REQUIRED = "invite_required";

export interface Directory {
  /** The home an install is bound to, if any. */
  home(install: string): Promise<string | null>;
  /** Binds an install to a home unless it's bound already; returns its home. */
  bind(install: string, home: string): Promise<string>;
}

export interface Routing {
  /** jarvis-keys' answer for this install token: 200, or the status it refused it with. */
  checkInstall(token: string): Promise<number>;
  directory: Directory;
  /** Whether this is the owner home's node token. */
  ownsNode(token: string): Promise<boolean>;
}

/** The home and the install token to bill, or the refusal. A connection with no install token bills the brain's own. */
export type Route = { home: string; install?: string } | { refused: number; reason: string };

export async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const bearer = (request: Request) => /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1] ?? "";

export async function route(request: Request, routing: Routing): Promise<Route> {
  const token = bearer(request);
  if (!INSTALL_TOKEN.test(token)) {
    return token && (await routing.ownsNode(token)) ? { home: OWNER } : { refused: 401, reason: "Unknown node" };
  }
  const status = await routing.checkInstall(token);
  if (status === 401 || status === 403) return { refused: status, reason: "Unknown install" };
  if (status !== 200) return { refused: 503, reason: "Remy's service is unavailable" };
  const install = await sha256(token);
  const bound = await routing.directory.home(install);
  if (bound === OWNER || (bound && ACCOUNT.test(bound))) return { home: bound, install: token };
  const node = request.headers.get("x-remy-node") ?? "";
  if (!bound && node && (await routing.ownsNode(node))) return { home: await routing.directory.bind(install, OWNER), install: token };
  return { refused: 403, reason: INVITE_REQUIRED };
}
