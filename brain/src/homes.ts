import type { Plan } from "./plans.ts";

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

import { type Checked, type SentProof, sentProof } from "./device-keys.ts";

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
/** jarvis-keys' plan for a `member` install, which sets its Live minutes; null is a member on no plan (a free beta tester) and every other tier. */
export type InstallState =
  | { ok: true; installID: string; tier: string | null; plan: Plan | null; revoked: boolean; trialEndsAt: number | null; account?: string }
  | { ok: false; error: "unknown_install" | "unknown_tier" | "unknown_plan" };

/** jarvis-keys' answer to a top-up: the install afterwards, with its top-ups and Live seconds limit, or why it refused. */
export type TopupState =
  | { ok: true; installID: string; tier: string | null; plan: Plan | null; revoked: boolean; trialEndsAt: number | null; topups: number; liveSecondsLimit: number | null }
  | { ok: false; error: "unknown_install" | "bad_request" | "wrong_month" | "topup_limit" };

export type PCJoinGrant = { kind: "owner" } | { kind: "member"; plan?: Plan; trialEndsAt?: number } | { kind: "billing" };
export type PCJoinActivation = { join: string; applicant: string; issuer: string; home: string; expires: number; grant: PCJoinGrant };
export type PCJoinCommand = "activate" | "cancel" | "status" | "withdraw" | "confirm";
export type PCJoinOutcome = "applied" | "confirmed" | "confirmed_revoked" | "revoked" | "expired" | "refused" | "pending" | "superseded";

/** jarvis-keys' InstallAdmin entrypoint, reached only over the KEYS_ADMIN service binding. Each call is idempotent; a throw is a transport failure to retry. */
export interface InstallAdmin {
  /**
   * A plan is only for `member`; leaving it out puts the install on no plan, so each member call passes its account's
   * current one, and a trial's end (epoch ms) with it every time; a repeat never restarts the trial. A member also
   * passes its `account` (the brain's account id), which jarvis-keys counts plans, caps, Live minutes, the trial and
   * top-ups once per; developer and none calls never do.
   */
  setTier(install: InstallRef, tier: InstallTier, plan?: Plan, options?: { account?: string; trialEndsAt?: number }): Promise<InstallState>;
  linkInstall?(install: InstallRef, options: { account: string }): Promise<{ ok: boolean }>;
  pcJoin(command: PCJoinCommand, input: PCJoinActivation): Promise<PCJoinOutcome>;
  /**
   * Adds one "Add more this month" top-up's Live minutes (jarvis-keys' own config) for `month`, the current UTC month
   * as "YYYY-MM"; on an install linked to an account it counts once per account and `purchaseId`, so one install of
   * the account is enough. Call it on the stub itself: a service-binding stub answers every property, so reading the
   * method off it (`.bind`, `?.`) calls jarvis-keys instead, and a jarvis-keys without it throws "does not implement".
   */
  addTopup(install: InstallRef, purchaseId: string, month: string): Promise<TopupState>;
  revoke(install: InstallRef): Promise<InstallState>;
  getInstall(install: InstallRef): Promise<InstallState>;
}

/** The tier an install bound to `home` should have at jarvis-keys. */
export const tierFor = (home: string | null): InstallTier => (home === OWNER ? "developer" : home && ACCOUNT.test(home) ? "member" : "none");

export interface Directory {
  /** The home an install is bound to, if any. */
  home(install: string): Promise<string | null>;
  /** Checks the device proof a connection carries for an install (src/device-keys.ts). */
  proof(install: string, sent: SentProof): Promise<Checked & { registeredKey?: string }>;
}

export interface Routing {
  /** jarvis-keys' answer for this install token: 200, or the status it refused it with. */
  checkInstall(token: string): Promise<number>;
  directory: Directory;
}

/** The home and the install token to bill, or the refusal. */
/** `keyed`: the connection proved the install's registered device key. `proven`: it proved a key the install hasn't registered. */
export type Route = { home: string; install: string; keyed?: true; registeredKey?: string; proven?: string } | { refused: number; reason: string };

export async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const bearer = (request: Request) => /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1] ?? "";

export async function operatorAuthorized(request: Request, token: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const expected = encoder.encode(token);
  const key = await crypto.subtle.importKey("raw", expected, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  const signature = await crypto.subtle.sign("HMAC", key, expected);
  return crypto.subtle.verify("HMAC", key, signature, encoder.encode(bearer(request)));
}

export async function route(request: Request, routing: Routing): Promise<Route> {
  const token = bearer(request);
  if (!INSTALL_TOKEN.test(token)) return { refused: 401, reason: "Unknown node" };
  const status = await routing.checkInstall(token);
  if (status === 401 || status === 403) return { refused: status, reason: "Unknown install" };
  if (status !== 200) return { refused: 503, reason: "Remy's service is unavailable" };
  const install = await sha256(token);
  const bound = await routing.directory.home(install);
  if (bound !== OWNER && !(bound && ACCOUNT.test(bound))) return { refused: 403, reason: INVITE_REQUIRED };
  const checked = await routing.directory.proof(install, sentProof(request));
  if ("refused" in checked) return { refused: 401, reason: checked.refused };
  return { home: bound, install: token, ...("keyed" in checked && checked.keyed ? { keyed: true as const, ...(checked.registeredKey ? { registeredKey: checked.registeredKey } : {}) } : {}), ...("unregistered" in checked && checked.unregistered ? { proven: checked.unregistered } : {}) };
}
