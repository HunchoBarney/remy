/**
 * Which home a node connection belongs to. A Mac proves itself with its
 * jarvis-keys install token, which the brain checks with jarvis-keys and
 * forwards on every model call, so caps, tiers and revocation apply per
 * install. An install reaches a home only once it's bound to one: an invited
 * person's, by redeeming their invite code, or the owner's, by redeeming a
 * one-time owner code from the admin command (src/accounts.ts). Nothing else
 * signs a Mac in: the old node token from before installs had homes is gone.
 */
export const OWNER = "owner";

import { type DeviceRefusal, type SentProof, sentProof } from "./devices.ts";

/** An invited person's account id, which is also the name of their home. */
export const ACCOUNT = /^acct_[0-9a-f]{20}$/;

/** jarvis-keys' install token format. */
export const INSTALL_TOKEN = /^jv1_[A-Za-z0-9_-]{43}$/;

/** Why an install that hasn't signed in is refused; the Mac then shows its sign-in step. */
export const INVITE_REQUIRED = "invite_required";

/** jarvis-keys' tier for an admitted install: the owner's is `developer`, an invited person's `member`; `none` takes the grant away. */
export type InstallTier = "developer" | "member" | "none";
/** An install as jarvis-keys' InstallAdmin takes it: its raw token, or its token's SHA-256 in lowercase hex, which is all the brain keeps. */
export type InstallRef = string | { tokenHash: string };
export type InstallState =
  | { ok: true; installID: string; tier: string | null; revoked: boolean }
  | { ok: false; error: "unknown_install" | "unknown_tier" };

/** jarvis-keys' InstallAdmin entrypoint, reached only over the KEYS_ADMIN service binding. Each call is idempotent; a throw is a transport failure to retry. */
export interface InstallAdmin {
  setTier(install: InstallRef, tier: InstallTier): Promise<InstallState>;
  revoke(install: InstallRef): Promise<InstallState>;
  getInstall(install: InstallRef): Promise<InstallState>;
}

/** The tier an install bound to `home` should have at jarvis-keys. */
export const tierFor = (home: string | null): InstallTier => (home === OWNER ? "developer" : home && ACCOUNT.test(home) ? "member" : "none");

export interface Directory {
  /** The home an install is bound to, if any. */
  home(install: string): Promise<string | null>;
  /** Checks the device proof a connection carries for an install (src/devices.ts); null admits it. */
  proof(install: string, sent: SentProof): Promise<DeviceRefusal | null>;
}

export interface Routing {
  /** jarvis-keys' answer for this install token: 200, or the status it refused it with. */
  checkInstall(token: string): Promise<number>;
  directory: Directory;
}

/** The home and the install token to bill, or the refusal. */
export type Route = { home: string; install: string } | { refused: number; reason: string };

export async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const bearer = (request: Request) => /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1] ?? "";

export async function route(request: Request, routing: Routing): Promise<Route> {
  const token = bearer(request);
  if (!INSTALL_TOKEN.test(token)) return { refused: 401, reason: "Unknown node" };
  const status = await routing.checkInstall(token);
  if (status === 401 || status === 403) return { refused: status, reason: "Unknown install" };
  if (status !== 200) return { refused: 503, reason: "Remy's service is unavailable" };
  const install = await sha256(token);
  const bound = await routing.directory.home(install);
  if (bound !== OWNER && !(bound && ACCOUNT.test(bound))) return { refused: 403, reason: INVITE_REQUIRED };
  const refusal = await routing.directory.proof(install, sentProof(request));
  if (refusal) return { refused: 401, reason: refusal };
  return { home: bound, install: token };
}
