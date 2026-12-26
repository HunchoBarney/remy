import { accountState, rateLimited } from "./account-state.ts";
import type { Accounts } from "./accounts.ts";
import { type ApprovalKeys, fingerprint } from "./approval-keys.ts";
import { type DeviceKeys, sentProof } from "./device-keys.ts";
import { type OwnerPasskeys, removeMessage, rootChallenge, rootMessage } from "./passkeys.ts";
import { KIND, type Kind } from "./devices.ts";
import { type JoinAsk, linkCode, type Links } from "./links.ts";
import { fencePCJoins, pcJoin, type PCJoinDeps, type PCJoinOperation } from "./pc-join-api.ts";
import { ACCOUNT, bearer, type InstallAdmin, type InstallRef, type InstallState, type PCJoinGrant, type InstallTier, INSTALL_TOKEN, OWNER, sha256, tierFor } from "./homes.ts";
import { isPlan, type Plan } from "./plans.ts";
import type { Inbox } from "./inbox.ts";
import { isHome, type RequestStats, type TurnFilter, type TurnRow, type TurnSummary } from "./requests.ts";

/** Largest bodies each route reads. */
const JSON_BYTES = 16 * 1024;
export const CRASH_BYTES = 512 * 1024;

export interface ApiDeps {
  /** jarvis-keys' answer for this install token: 200, or the status it refused it with. */
  checkInstall(token: string): Promise<number>;
  accounts: Accounts;
  accountStateIP?: (request: Request) => Promise<string>;
  inviteReplacementReceipts?: boolean;
  pcJoin?: PCJoinDeps;
  pcJoinEnabled?: boolean;
  /** Each install's device key and challenge (src/device-keys.ts). */
  devices: DeviceKeys;
  /** Each install's approval key, and the nonces it signs (src/approval-keys.ts). */
  approvals: ApprovalKeys;
  /** The owner's dashboard passkeys, which trust approval keys in his home (src/passkeys.ts). */
  passkeys?: OwnerPasskeys;
  /** Whether redeem refuses an install with no device key (DEVICE_KEYS = "required"). */
  deviceKeysRequired?: boolean;
  deviceRelinkUntil?: string;
  inbox: Inbox;
  /** admin.mjs's bearer token on the public URL (the CLI_TOKEN secret); without it the public URL has no admin routes. */
  cliToken?: string;
  /** Today's spend counter (src/spend.ts). */
  usage?(): unknown;
  /** Signs out the nodes connected to a revoked account's home. */
  signOut?(home: string): Promise<void>;
  /** Closes one install's sockets in its home (4003) after it signed itself out, and drops its push token and tools there. */
  installSignedOut?(home: string, install: string): Promise<void>;
  removeInstall?(home: string, install: string): Promise<"removed" | "not_found" | "unavailable">;
  /** Whether a Mac may sign itself out (ACCOUNT_SIGN_OUT = "on"); off, the route signs nothing out. */
  signOutEnabled?: boolean;
  /** Has the Directory's alarm finish sign-outs that are still pending (finishSignOut) in a minute. */
  retrySignOuts?(): Promise<void>;
  /** Tells a home that bind-owner added an install to it, of the kind it was registered as if any. */
  added?(home: string, install: string, kind: Kind | null): Promise<void>;
  /** Device links (src/links.ts): a 6-character code a signed-in device minted, redeemed where an invite would be. */
  links?: Links;
  /** Asks the device that minted a link to Allow or Deny the install that redeemed it. */
  askJoin?(ask: JoinAsk): Promise<void>;
  /** Closes an install's sockets in its home after its device key was reset, so it connects again with a proof. */
  reverify?(home: string, install: string, retired?: boolean): Promise<void>;
  /** Puts an account on a paid plan (src/plans.ts), or back on the beta's caps with null; false when there's no such account. */
  setPlan?(id: string, plan: Plan | null): boolean;
  /** The plan an account is on (src/spend.ts), which its installs carry at jarvis-keys; null on no plan. */
  planOf?(id: string): Plan | null;
  /** When an account's trial ends (epoch ms), which its installs carry at jarvis-keys with the trial; null when it isn't on one. */
  trialEndsOf?(id: string): number | null;
  /**
   * Records one "Add more this month" for an account under the idempotency key `id` (src/spend.ts topup); why not
   * when there's no such account or it's on no plan.
   */
  topup?(account: string, id: string): Promise<{ month: string; usage: unknown } | "not_found" | "no_plan">;
  /** Has an account's Home push its usage to its windows, once a top-up has reached jarvis-keys. */
  usageChanged?(account: string): void;
  /** The request log for the dashboard (src/requests.ts): the rollup here, each home's own rows on demand, and spend per day. */
  requests?: {
    stats: RequestStats;
    list(home: string, filter: TurnFilter): Promise<TurnSummary[]>;
    get(home: string, id: string): Promise<TurnRow | null>;
    spend(since: number): { home: string; day: string; cents: number }[];
  };
  /** Shows a security notice on every device connected to a home, such as the owner's when his passkeys change. */
  notify?(home: string, text: string): Promise<void>;
  /** Whether a locked owner's home with no passkey may add one (APPROVAL_RECOVERY = "on", for RECOVERY_MS). */
  approvalRecovery?: boolean;
  /** Signs out a removed account's home and deletes its apps, memory and storage. */
  wipe?(home: string): Promise<void>;
  /**
   * Whether the admin command may put a Mac in the owner's home, by owner code or by hash (ADMIN_OWNER_GRANT = "on").
   * Off by default, so the dashboard alone can't grant the owner's home: turning it on needs the Cloudflare account.
   */
  ownerGrant?: boolean;
  /** jarvis-keys' InstallAdmin, which admits installs; without it (local runs) nothing is admitted there. */
  admission?: InstallAdmin;
  billingManaged?: boolean;
}

const HASH = /^[0-9a-f]{64}$/;
/** A top-up's idempotency key, as the dashboard or a payment sends it. */
const TOPUP_ID = /^[\w-]{1,100}$/;
/** InstallAdmin calls the backfill keeps in flight at once: jarvis-keys' RPC drops some when every install is sent together. */
const ADMIT_AT_ONCE = 4;

/** How long the dashboard has to get the owner's passkey assertion for a root trust. */
const ROOT_MS = 2 * 60 * 1000;

/**
 * Holds the approval key a fresh redeem carries, signed over the same nonce as its device proof, and trusts it when the
 * home has no trusted approval key yet: the single-use invite or owner code is the home's root (D-1). A locked owner's
 * home isn't rooted again by a code, so its key stays pending for his passkey. Each root is announced to the home.
 */
async function rootApproval(deps: ApiDeps, install: string, home: string, nonce: string, sent: Record<string, unknown>): Promise<"trusted" | "pending" | "invalid"> {
  const eligible = () => !deps.accounts.retired(install);
  const held = await deps.approvals.hold(install, home, nonce, { alg: sent.alg, key: sent.key, signature: sent.signature }, deps.devices.key(install), Date.now(), eligible);
  if (!held || !eligible()) return "invalid";
  if (deps.approvals.rooted(home) || deps.approvals.locked(home) || !deps.approvals.trust(install, held.keySha, home === OWNER ? "owner_code" : "redeem")) return "pending";
  await notice(deps, home, `A new device can now approve purchases in your home (key ${fingerprint(held.keySha)}). If that wasn't you, remove it in Remy.`);
  return "trusted";
}

/**
 * Redeems a re-link code (K-02): a new token on the same Mac, proving the Secure Enclave key the old keyless install
 * proved when it asked for the code, takes over the old install's home. Its key registers and the home moves in one
 * synchronous step; then the old token is revoked at jarvis-keys before the new one gets its tier, the old install's keys
 * go, its sockets close, and the home hears about it. A retry by the same new install picks up after the move.
 */
async function relink(deps: ApiDeps, install: string, code: NonNullable<Awaited<ReturnType<Accounts["relinking"]>>>, key: string | undefined): Promise<Response> {
  if (key !== code.key) return error(401, "device_proof_invalid");
  if (!deps.admission || !deps.reverify) return error(503, "unavailable");
  let source: InstallState | null = null;
  if (code.movedTo === null) {
    if (!relinkOpen(deps.deviceRelinkUntil, deps.deviceKeysRequired)) return error(403, "relink_closed");
    if (code.expires < Date.now()) return error(410, "used_up");
    try {
      source = await deps.admission.getInstall({ tokenHash: code.install });
    } catch {
      console.error(JSON.stringify({ event: "relink_source_check_failed" }));
    }
    const current = deps.accounts.relinkByHash(code.hash);
    if (!current) return error(410, "used_up");
    code = current;
  }
  if (code.movedTo !== install) {
    if (!relinkOpen(deps.deviceRelinkUntil, deps.deviceKeysRequired)) return error(403, "relink_closed");
    if (code.movedTo !== null || code.expires < Date.now()) return error(410, "used_up");
    if (!source) return error(503, "unavailable");
    if (!source.ok || source.revoked || deps.devices.key(code.install) !== null) return error(410, "used_up");
    if (deps.accounts.home(install) || deps.accounts.everSignedIn(install)) return error(409, "already_bound");
    if (deps.pcJoin?.joins.committing(install)) return error(503, "unavailable");
    const moved = deps.accounts.relink(code.install, install, () => deps.devices.register(install, key));
    if (moved !== "moved") return error(moved === "used_up" ? 410 : 401, moved);
  }
  if (deps.accounts.home(install) !== code.home || !deps.accounts.account(install)) return error(410, "used_up");
  if (!code.finished) {
    deps.devices.forget([code.install]);
    await dropApprovals(deps, [code.install]);
    try {
      await deps.reverify(code.home, code.install, true);
    } catch {
      console.error(JSON.stringify({ event: "reverify_failed" }));
      return error(503, "unavailable");
    }
    if (await revokeAll(deps.admission, [code.install])) return error(503, "unavailable");
    if (deps.accounts.home(install) !== code.home) return error(410, "used_up");
    const grant = grantFor(deps, code.home);
    if (!(await writeTier(deps, { tokenHash: install }, grant))) return error(503, "unavailable");
    if (deps.accounts.home(install) !== code.home) {
      await revokeAll(deps.admission, [install]);
      return error(410, "used_up");
    }
    const current = grantFor(deps, code.home);
    if (current.plan !== grant.plan || current.trialEndsAt !== grant.trialEndsAt) return error(503, "unavailable");
    if (deps.accounts.finishRelink(install)) await notice(deps, code.home, `This Mac secured its sign-in. Install ${install.slice(0, 12)}.`);
  }
  return json({ account: deps.accounts.account(install), device_key: "registered", relinked: true });
}

export function relinkOpen(until: string | undefined, keysRequired = false, now = Date.now()): boolean {
  const cutoff = until ? Date.parse(until) : NaN;
  return !keysRequired && cutoff > now && cutoff <= now + 7 * 86_400_000;
}

/**
 * Finishes an install's own sign-out once its token is revoked, revoking it first when `revoked` is false (an alarm
 * resuming one whose request didn't finish). Each step is safe to run again, and the sign-out is dropped only once its
 * home has closed the install's sockets; false while it's still pending.
 */
export async function finishSignOut(deps: ApiDeps, install: string, revoked = false): Promise<boolean> {
  const pending = deps.accounts.signingOut(install);
  if (!pending) return true;
  if (!revoked && (!deps.admission || (await revokeSigningOut(deps.admission, deps.accounts, install)) !== "revoked")) return false;
  deps.accounts.leave(install);
  deps.devices.forget([install]);
  await dropApprovals(deps, [install]);
  try {
    await deps.installSignedOut?.(pending.home, install);
  } catch {
    console.error(JSON.stringify({ event: "sign_out_close_failed", install: install.slice(0, 12) }));
    return false;
  }
  deps.accounts.signedOut(install);
  console.log(JSON.stringify({ event: "account_signed_out", install: install.slice(0, 12) }));
  return true;
}

/** Drops installs' approval keys, and tells the owner's devices when that locked his home. */
export async function dropApprovals(deps: ApiDeps, installs: string[]): Promise<void> {
  if (deps.approvals.forget(installs)) await notice(deps, OWNER, "Your home's last approval key was removed. Until you trust a device with your dashboard passkey, no new device can approve purchases.");
}

/** Tells a home's devices its approval keys or the owner's passkeys changed; a notice that can't be shown is logged, never a failed change. */
async function notice(deps: ApiDeps, home: string, text: string): Promise<void> {
  try {
    await deps.notify?.(home, text);
  } catch {
    console.error(JSON.stringify({ event: "security_notice_failed" }));
  }
}

/** What an install should be at jarvis-keys: only a member carries its account's id and plan, with a trial's end. */
type Grant = { tier: InstallTier; plan?: Plan | null; trialEndsAt?: number | null; account?: string | null };

/** Puts an install on a grant at jarvis-keys. No plan is no plan there. */
function sendTier(admission: InstallAdmin, install: InstallRef, { tier, plan = null, trialEndsAt = null, account = null }: Grant, billingManaged?: boolean): Promise<{ ok: boolean }> {
  if (tier !== "member") return admission.setTier(install, tier);
  if (billingManaged) return account && admission.linkInstall ? admission.linkInstall(install, { account }) : Promise.resolve({ ok: false });
  const options = { ...(account ? { account } : {}), ...(plan && trialEndsAt !== null ? { trialEndsAt } : {}) };
  if (Object.keys(options).length) return admission.setTier(install, tier, plan ?? undefined, options);
  return plan ? admission.setTier(install, tier, plan) : admission.setTier(install, tier);
}

/**
 * Sets an install's grant at jarvis-keys; false when it refused (unknown_plan included, as for a trial before JARA-121)
 * or couldn't be reached.
 */
async function writeTier({ admission, billingManaged }: ApiDeps, install: InstallRef, grant: Grant): Promise<boolean> {
  if (!admission) return true;
  try {
    return (await sendTier(admission, install, grant, billingManaged)).ok;
  } catch {
    return false;
  }
}

function sendOrdinaryTier(deps: ApiDeps, admission: InstallAdmin, install: string, grant: Grant, ref: InstallRef): Promise<{ ok: boolean } | null> {
  if (grant.tier !== "none" && deps.accounts.relinkRefusal(install)) return Promise.resolve(null);
  return sendTier(admission, ref, grant, deps.billingManaged);
}

async function setTier(deps: ApiDeps, install: string, grant: Grant, ref: InstallRef = { tokenHash: install }): Promise<boolean> {
  if (!deps.admission) return true;
  try {
    return (await sendOrdinaryTier(deps, deps.admission, install, grant, ref))?.ok ?? false;
  } catch {
    return false;
  }
}

/** The grant an install bound to `home` should have at jarvis-keys: a member carries its account's. */
function grantFor(deps: ApiDeps, home: string | null): Grant {
  const tier = tierFor(home);
  const account = tier === "member" ? home : null;
  const plan = account ? deps.planOf?.(account) ?? null : null;
  return { tier, plan, trialEndsAt: plan && account ? deps.trialEndsOf?.(account) ?? null : null, account };
}

export async function repairInviteDemotions(deps: ApiDeps, home: string, installs: string[]): Promise<void> {
  if (!deps.admission) return;
  for (const install of installs) {
    const tokenHash = { tokenHash: install };
    const state = await deps.admission.getInstall(tokenHash).catch(() => null);
    if (!state) continue;
    if (state.ok ? state.revoked : state.error === "unknown_install") {
      deps.accounts.finishInviteDemotion(home, install);
      continue;
    }
    if (!state.ok || deps.accounts.signingOut(install) || deps.accounts.pendingRelink(install)) continue;
    if (deps.accounts.retired(install)) {
      deps.accounts.finishInviteDemotion(home, install);
      continue;
    }
    const revoke = deps.accounts.accountRevocation(install);
    if (revoke.pending) continue;
    const bound = deps.accounts.account(install)?.id ?? null;
    const wanted = grantFor(deps, bound);
    if (!(await setTier(deps, install, wanted, tokenHash))) continue;
    const current = deps.accounts.accountRevocation(install);
    const currentHome = deps.accounts.account(install)?.id ?? null;
    const desired = grantFor(deps, currentHome);
    if (!current.pending && current.generation === revoke.generation && currentHome === bound
        && desired.tier === wanted.tier && desired.plan === wanted.plan && desired.trialEndsAt === wanted.trialEndsAt
        && !deps.accounts.signingOut(install) && !deps.accounts.pendingRelink(install)) deps.accounts.finishInviteDemotion(home, install);
  }
}

export function pcJoinGrant(deps: ApiDeps, home: string): PCJoinGrant {
  if (home === OWNER) return { kind: "owner" };
  if (deps.billingManaged) return { kind: "billing" };
  const { plan, trialEndsAt } = grantFor(deps, home);
  return { kind: "member", ...(plan ? { plan } : {}), ...(trialEndsAt != null ? { trialEndsAt } : {}) };
}

const revoking = new WeakMap<Accounts, Map<string, Promise<"revoked" | "refused" | "unknown">>>();

/**
 * Revokes a signing-out install's token, one call at a time: its own request and the alarm share a call in flight, so
 * one can't report a refusal while the other's revoke may still commit. "unknown" when the reply was lost.
 */
function revokeSigningOut(admission: InstallAdmin, accounts: Accounts, install: string): Promise<"revoked" | "refused" | "unknown"> {
  let flights = revoking.get(accounts);
  if (!flights) revoking.set(accounts, flights = new Map());
  const flying = flights.get(install);
  if (flying) return flying;
  const flight = admission.revoke({ tokenHash: install })
    .then((state) => (state.ok || state.error === "unknown_install" ? "revoked" as const : "refused" as const), () => "unknown" as const)
    .finally(() => flights.delete(install));
  flights.set(install, flight);
  return flight;
}

/** Revokes installs at jarvis-keys by their hashes; how many it couldn't. One jarvis-keys never had counts as revoked. */
export async function revokeAll(admission: InstallAdmin | undefined, installs: string[], confirmed?: (install: string) => void): Promise<number> {
  if (!admission) return 0;
  const results = await Promise.all(installs.map((tokenHash) => admission.revoke({ tokenHash }).then((state) => {
    if (state.ok ? state.revoked : state.error === "unknown_install") confirmed?.(tokenHash);
    return state.ok || state.error === "unknown_install";
  }, () => false)));
  return results.filter((ok) => !ok).length;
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
  const route = `${method} ${pathname}`;
  const joining = /^POST \/v1\/account\/join(?:\/(status|cancel|complete))?$/.exec(route);
  if (joining) {
    if (!deps.pcJoinEnabled || !deps.pcJoin) return null;
    const body = await readJSON(request, JSON_BYTES);
    return body instanceof Response ? body : pcJoin(request, body, (joining[1] ?? "start") as PCJoinOperation, deps.pcJoin);
  }
  const stateChallenge = route === "POST /v1/account/state/challenge";
  if (route === "GET /v1/account/state" || stateChallenge) {
    return deps.accountStateIP ? accountState(request, deps, deps.accountStateIP, stateChallenge) : null;
  }
  if (!["GET /v1/account", "POST /v1/account/sign-out", "POST /v1/account/redeem", "POST /v1/device/challenge", "POST /v1/feedback", "POST /v1/crash-reports"].includes(route)) return null;
  const token = bearer(request);
  if (!INSTALL_TOKEN.test(token)) return error(401, "unknown_install");
  const install = await sha256(token);
  const movedAt = deps.accounts.movedAt(install);
  if (movedAt !== null) return json({ error: "moved", at: movedAt }, 410);
  const status = await deps.checkInstall(token);
  const justMoved = deps.accounts.movedAt(install);
  if (justMoved !== null) return json({ error: "moved", at: justMoved }, 410);
  if (status === 401 || status === 403) return error(401, "unknown_install");
  if (status !== 200) return error(503, "unavailable");
  if (route !== "POST /v1/device/challenge" && deps.pcJoin?.joins.committing(install)) return error(503, "unavailable");
  if (route !== "POST /v1/device/challenge" && route !== "POST /v1/account/redeem" && deps.accounts.pendingRelink(install)) return error(503, "unavailable");
  if ((route === "POST /v1/feedback" || route === "POST /v1/crash-reports") && !deps.accounts.account(install)) return error(403, "no_account");
  switch (route) {
    case "GET /v1/account": {
      const account = deps.accounts.account(install);
      return account ? json({ account, device_key: deps.devices.key(install) ? "registered" : "none" }) : error(404, "no_account");
    }
    case "POST /v1/account/sign-out": return signOut(request, deps, install);
    case "POST /v1/account/redeem": return redeem(request, deps, install, token);
    case "POST /v1/device/challenge": {
      const challenge = deps.devices.challenge(install);
      return challenge ? json(challenge) : rateLimited(deps.accountStateIP ? deps.devices.challengeReset(install) : undefined);
    }
    case "POST /v1/feedback": {
      const body = await readJSON(request, JSON_BYTES);
      if (body instanceof Response) return body;
      const stored = deps.inbox.feedback(install, body, deps.accounts.home(install));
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

async function signOut(request: Request, deps: ApiDeps, install: string): Promise<Response> {
  if (deps.accounts.signingOut(install)) return error(409, "signing_out");
  if (!deps.signOutEnabled) return error(404, "not_found");
  if (!deps.admission || !deps.retrySignOuts) return error(503, "unavailable");
  const home = deps.accounts.home(install);
  if (!home || !deps.accounts.account(install)) return error(403, "no_account");
  if (home === OWNER) return error(409, "owner_home");
  const key = deps.devices.key(install);
  const checked = await deps.devices.check(install, "sign_out", sentProof(request), deps.deviceKeysRequired ?? false);
  if ("refused" in checked) return error(401, checked.refused);
  const begin = () => {
    if (deps.devices.key(install) !== key) return error(401, "device_proof_invalid");
    if (deps.accounts.home(install) !== home || !deps.accounts.account(install)) return error(403, "no_account");
    return deps.accounts.beginSignOut(install, key) ? true : error(409, "signing_out");
  };
  const joins = deps.pcJoin;
  const started = joins ? await joins.joins.duringChange("install", install, async () =>
    await fencePCJoins(joins, (ticket) => ticket.issuer === install) ? begin() : undefined) : begin();
  if (started !== true) return started ?? error(503, "unavailable");
  try {
    await deps.retrySignOuts();
  } catch {
    deps.accounts.abandonSignOut(install);
    console.error(JSON.stringify({ event: "sign_out_retry_unscheduled", install: install.slice(0, 12) }));
    return error(503, "unavailable");
  }
  const revoked = await revokeSigningOut(deps.admission, deps.accounts, install);
  if (revoked === "unknown") {
    console.error(JSON.stringify({ event: "sign_out_revoke_unknown", install: install.slice(0, 12) }));
    return error(503, "unavailable");
  }
  if (revoked === "refused") {
    deps.accounts.abandonSignOut(install);
    return error(502, "keys_unavailable");
  }
  await finishSignOut(deps, install, true);
  return json({ signed_out: true });
}

async function redeem(request: Request, deps: ApiDeps, install: string, token: string): Promise<Response> {
  const body = await readJSON(request, JSON_BYTES);
  if (body instanceof Response) return body;
  const registeredBeforeProof = deps.devices.key(install);
  const checked = await deps.devices.check(install, "redeem", sentProof(request), deps.deviceKeysRequired ?? false);
  if ("refused" in checked) return error(401, checked.refused);
  const relinking = typeof body.code === "string" ? await deps.accounts.relinking(body.code) : null;
  if (relinking) return relink(deps, install, relinking, checked.unregistered ?? (checked.keyed ? deps.devices.key(install) ?? undefined : undefined));
  const blocked = deps.accounts.relinkRefusal(install);
  if (blocked) return error(blocked.status, blocked.error);
  const fresh = !deps.accounts.home(install) && !deps.accounts.everSignedIn(install);
  const key = checked.unregistered;
  const needsRegisteredProof = key !== undefined && !fresh && deps.deviceKeysRequired;
  const code = typeof body.code === "string" ? body.code : "";
  if (deps.links && linkCode(code)) {
    const deviceKey = checked.keyed ? registeredBeforeProof
      : key && (fresh || deps.devices.key(install) === key) ? key : null;
    if (needsRegisteredProof && !deviceKey) return error(401, "device_key_required");
    const now = Date.now();
    if (deps.accounts.limited(install, now)) return rateLimited(deps.accountStateIP ? deps.accounts.redeemReset(install, now) : undefined);
    const claimed = await deps.links.claim(install, code, body.device, deviceKey);
    if (claimed) {
      if ("status" in claimed) return error(claimed.status, claimed.error);
      if ("waiting" in claimed) {
        const sent = claimed.ask && body.approval_key && typeof body.approval_key === "object" ? body.approval_key as Record<string, unknown> : undefined;
        const held = sent && claimed.ask
          ? await deps.approvals.hold(install, claimed.ask.home, (sentProof(request).proof ?? "").split(".")[0], { alg: sent.alg, key: sent.key, signature: sent.signature }, deviceKey,
            Date.now(), () => !deps.accounts.retired(install) && !deps.accounts.retired(claimed.ask!.by))
          : undefined;
        if (claimed.ask) await Promise.resolve(deps.askJoin?.(claimed.ask)).catch(() => console.error(JSON.stringify({ event: "join_ask_failed" })));
        return json({ waiting: true, expires_at: claimed.expires, fingerprint: claimed.fingerprint, ...(sent ? { approval_key: held ? "pending" : "invalid" } : {}) }, 202);
      }
      const grant = grantFor(deps, claimed.home);
      if (!(await setTier(deps, install, grant, token))) {
        console.error(JSON.stringify({ event: "admit_failed" }));
        return error(503, "unavailable");
      }
      return json({ account: deps.accounts.account(install) ?? { id: claimed.home }, ...(deps.devices.key(install) ? { device_key: "registered" } : {}) });
    }
  }
  if (needsRegisteredProof) return error(401, "device_key_required");
  let claimed = false;
  const claim = () => !deps.pcJoin?.joins.committing(install) && (!key || !fresh || (claimed = deps.devices.register(install, key)));
  const redeemed = await deps.accounts.redeem(install, code, Date.now(), claim, key);
  if (!("account" in redeemed)) {
    if (redeemed.status === 429) return rateLimited(deps.accountStateIP ? deps.accounts.redeemReset(install, Date.now()) : undefined);
    return error(redeemed.status, redeemed.error);
  }
  const moved = deps.accounts.relinkRefusal(install);
  if (moved) return error(moved.status, moved.error);
  const registered = claimed || (key !== undefined && deps.devices.key(install) === key);
  if (key && !registered && deps.devices.key(install) !== null) return error(401, "device_proof_invalid");
  const strays = deps.accounts.strays(redeemed.account.id);
  deps.devices.forget(strays);
  await dropApprovals(deps, strays);
  const approval = registered && body.approval_key && typeof body.approval_key === "object"
    ? await rootApproval(deps, install, redeemed.account.id, (sentProof(request).proof ?? "").split(".")[0], body.approval_key as Record<string, unknown>)
    : undefined;
  const grant = grantFor(deps, redeemed.account.id);
  const [admitted, ...demoted] = await Promise.all([
    setTier(deps, install, grant, token),
    ...deps.accounts.strays(redeemed.account.id).map((tokenHash) => setTier(deps, tokenHash, { tier: "none" })),
  ]);
  if (demoted.includes(false)) console.error(JSON.stringify({ event: "demote_failed", installs: demoted.filter((ok) => !ok).length }));
  if (!admitted) {
    console.error(JSON.stringify({ event: "admit_failed" }));
    return error(503, "unavailable");
  }
  return json({ account: redeemed.account, ...(key ? { device_key: registered ? "registered" : "relink_required" } : {}), ...(approval ? { approval_key: approval } : {}) });
}

/** The feedback that attached each request, by `${home} ${request id}`: a request id only attaches the sender's own request. */
function attachments(inbox: Inbox): Map<string, { id: string; text: string }> {
  const attached = new Map<string, { id: string; text: string }>();
  for (const note of inbox.feedbackList(500)) {
    if (!note.home) continue;
    for (const id of note.requests) if (!attached.has(`${note.home} ${id}`)) attached.set(`${note.home} ${id}`, { id: note.id, text: note.text });
  }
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
    return json({ requests: rows.map((row) => ({ ...row, attached: attached.has(`${row.home} ${row.id}`) })) });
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
    const feedback = attachments(inbox).get(`${home} ${id}`);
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

/**
 * The backfill: puts every install the brain knows at its tier in jarvis-keys, so turning anonymous access off
 * there leaves no admitted Mac behind. A bound install gets its home's tier (the owner's developer, an account's
 * member); one that signed in to an account and was moved off it, or sits in a pre-account install home, gets none;
 * one of a revoked account is revoked. A member also carries its account's plan, so a plan that differs there needs
 * a fix too. Each is read back. Safe to run again; `dry` only reads.
 */
async function admit(deps: ApiDeps, dry: boolean) {
  const admission = deps.admission;
  if (!admission) return { error: "no_keys_admin" };
  type Want = Omit<Grant, "tier"> & { tier: InstallTier | "revoked" };
  const wanted = new Map<string, Want>();
  for (const row of deps.accounts.installs()) {
    if (!deps.accounts.pendingRelink(row.install)) wanted.set(row.install, grantFor(deps, row.home));
  }
  for (const account of deps.accounts.list()) {
    for (const install of deps.accounts.strays(account.id)) wanted.set(install, { tier: account.revoked ? "revoked" : "none", plan: null });
  }
  const entries = [...wanted];
  const rows: { install: string; want: InstallTier | "revoked"; ok: boolean }[] = [];
  let next = 0;
  const one = async ([install, { tier: want, plan = null, ...grant }]: [string, Want]) => {
    const tokenHash = install;
    const wantPlan = want === "member" ? { wantPlan: plan } : {};
    try {
      if (!dry) {
        if (want === "revoked") await admission.revoke({ tokenHash });
        else await sendOrdinaryTier(deps, admission, tokenHash, { ...grant, tier: want, plan }, { tokenHash });
      }
      const state = await admission.getInstall({ tokenHash });
      const ok = state.ok && (want === "revoked"
        ? state.revoked
        : !state.revoked && (want !== "member" || state.account === grant.account) &&
          ((deps.billingManaged && want === "member") || (state.tier === want && (state.plan ?? null) === plan)));
      return { install: install.slice(0, 12), want, ...wantPlan, ...(state.ok ? { tier: state.tier, plan: state.plan ?? null, revoked: state.revoked } : { error: state.error }), ok };
    } catch {
      return { install: install.slice(0, 12), want, ...wantPlan, error: "unreachable", ok: false };
    }
  };
  await Promise.all(Array.from({ length: Math.min(ADMIT_AT_ONCE, entries.length) }, async () => {
    while (next < entries.length) {
      const at = next++;
      rows[at] = await one(entries[at]);
    }
  }));
  return { dry, total: rows.length, ok: rows.filter((row) => row.ok).length, installs: rows };
}

/**
 * Where an admin call came from: the owner's dashboard over the brain's BrainAdmin service binding, which no request
 * from the internet can reach, or admin.mjs on the public URL with CLI_TOKEN.
 */
export type AdminVia = "binding" | "cli";

/**
 * What admin.mjs may do on the public URL: read accounts, usage and installs, and run the backfill. Feedback, crash
 * reports, inviting, reissuing, revoking, wiping and granting the owner's home are the dashboard's, over the binding,
 * and so is every route added later.
 */
const CLI_ROUTES = /^(GET \/admin\/(accounts|usage|installs)|POST \/admin\/admit)$/;

/** The owner's admin routes (`/admin/*`), for the dashboard over the binding or the narrower set admin.mjs may call. */
export async function admin(request: Request, deps: ApiDeps, via: AdminVia): Promise<Response> {
  const { pathname } = new URL(request.url);
  const method = request.method;
  if (via === "cli") {
    if (!deps.cliToken) return new Response("Not found\n", { status: 404 });
    if ((await sha256(bearer(request))) !== (await sha256(deps.cliToken))) {
      console.error(JSON.stringify({ event: "admin_unauthorized" }));
      return error(401, "unauthorized");
    }
    if (!CLI_ROUTES.test(`${method} ${pathname}`)) return error(403, "binding_only");
  }
  const limit = Math.min(Math.max(Number(new URL(request.url).searchParams.get("limit")) || 50, 1), 500);
  if (method === "POST" && pathname === "/admin/invites") {
    const body = await readJSON(request, JSON_BYTES);
    if (body instanceof Response) return body;
    const { name } = body;
    if (name !== undefined && (typeof name !== "string" || name.length > 60)) {
      return error(400, "invalid");
    }
    return json(await deps.accounts.invite({ name: name as string | undefined }), 201);
  }
  if (method === "GET" && pathname === "/admin/accounts") return json({ accounts: deps.accounts.list() });
  const replacement = /^\/admin\/accounts\/([^/]+)\/code(\/replacement)?$/.exec(pathname);
  if (replacement && (method === "POST" || (method === "GET" && replacement[2]))) {
    return replaceInvite(request, deps, replacement[1], Boolean(replacement[2]));
  }
  if (method === "GET" && pathname === "/admin/usage" && deps.usage) return json(deps.usage());
  const revoke = /^\/admin\/accounts\/([^/]+)\/revoke$/.exec(pathname);
  if (method === "POST" && revoke) return revokeAccount(deps, revoke[1]);
  const plan = /^\/admin\/accounts\/([^/]+)\/plan$/.exec(pathname);
  if (method === "POST" && plan && deps.setPlan) {
    if (deps.billingManaged) return error(409, "billing_managed");
    const body = await readJSON(request, JSON_BYTES);
    if (body instanceof Response) return body;
    if (body.plan !== null && !isPlan(body.plan)) return error(400, "invalid");
    const id = plan[1];
    if (!deps.setPlan(id, body.plan)) return error(404, "not_found");
    const installs = deps.accounts.installs(id).map((row) => row.install).filter((install) => !deps.accounts.pendingRelink(install));
    const trialEndsAt = body.plan ? deps.trialEndsOf?.(id) ?? null : null;
    const set = await Promise.all(installs.map((tokenHash) => setTier(deps, tokenHash, { tier: "member", plan: body.plan as Plan | null, trialEndsAt, account: id })));
    const failed = set.filter((ok) => !ok).length;
    if (failed) console.error(JSON.stringify({ event: "plan_sync_failed", installs: failed }));
    return json({ id, plan: body.plan, installs: installs.length - failed, failed });
  }
  const topup = /^\/admin\/accounts\/([^/]+)\/topup$/.exec(pathname);
  if (method === "POST" && topup && deps.topup) {
    const body = await readJSON(request, JSON_BYTES);
    if (body instanceof Response) return body;
    if (body.id !== undefined && (typeof body.id !== "string" || !TOPUP_ID.test(body.id))) return error(400, "invalid");
    const id = typeof body.id === "string" ? body.id : crypto.randomUUID();
    const installs = deps.accounts.installs(topup[1]).map((row) => row.install);
    if (!installs.length && deps.accounts.list().some((row) => row.id === topup[1])) return error(409, "no_installs");
    const added = await deps.topup(topup[1], id);
    if (added === "not_found") return error(404, "not_found");
    if (added === "no_plan") return error(409, "no_plan");
    const admission = deps.admission;
    const errors: string[] = admission ? [] : ["no_keys_admin"];
    let applied = 0;
    for (const tokenHash of admission ? installs : []) {
      let code: string | undefined;
      try {
        const state = await admission!.addTopup({ tokenHash }, id, added.month);
        code = state.ok ? undefined : state.error;
      } catch (error) {
        code = /does not implement the method/.test(String((error as Error | undefined)?.message)) ? "no_add_topup" : "unreachable";
      }
      if (!code) {
        applied = 1;
        break;
      }
      errors.push(code);
      if (code === "wrong_month" || code === "topup_limit" || code === "no_add_topup") break;
    }
    if (errors.length) console.error(JSON.stringify({ event: "topup_sync_failed", errors }));
    deps.usageChanged?.(topup[1]);
    return json({ id, month: added.month, usage: added.usage, installs: applied, failed: errors.length });
  }
  if (method === "GET" && pathname === "/admin/installs") {
    const home = new URL(request.url).searchParams.get("home") ?? undefined;
    return json({ installs: deps.accounts.installs(home).map((row) => ({ ...row, deviceKey: deps.devices.key(row.install) !== null })) });
  }
  if (method === "GET" && pathname === "/admin/relinks") {
    const home = new URL(request.url).searchParams.get("home");
    if (home !== null && home !== OWNER && !ACCOUNT.test(home)) return error(400, "invalid_home");
    return json({ relinks: deps.accounts.relinks(home ?? undefined) });
  }
  if (method === "GET" && pathname === "/admin/approval-keys") {
    const { trusted, pending } = deps.approvals.list(new URL(request.url).searchParams.get("home") ?? undefined);
    const shown = (key: { install: string; home: string; alg: string; keySha: string; at: number }) =>
      ({ install: key.install, home: key.home, ...deps.accounts.device(key.install), alg: key.alg, keySha256: key.keySha, fingerprint: fingerprint(key.keySha), at: key.at });
    return json({ trusted: trusted.map((key) => ({ ...shown(key), by: key.by })), pending: pending.map(shown) });
  }
  const approval = /^\/admin\/approval-keys\/([^/]+)\/(challenge|trust|remove)$/.exec(pathname);
  if (method === "POST" && approval) return changeApprovalKey(request, deps, approval[1], approval[2]);
  if (method === "GET" && pathname === "/admin/passkeys") return json({ passkeys: deps.passkeys?.list() ?? [] });
  if (method === "POST" && pathname === "/admin/passkeys/challenge") {
    if (!deps.ownerGrant) return error(403, "owner_grant_off");
    if (!deps.passkeys) return error(404, "not_found");
    const issued = deps.passkeys.challenge("add");
    return issued ? json({ ...issued, challenge: issued.nonce, endorse: deps.passkeys.any() }) : error(429, "rate_limited");
  }
  if (method === "POST" && pathname === "/admin/passkeys") return addPasskey(request, deps);
  const passkey = /^\/admin\/passkeys\/([A-Za-z0-9_-]+)\/(challenge|remove)$/.exec(pathname);
  if (method === "POST" && passkey) return removePasskey(request, deps, passkey[1], passkey[2]);
  const reset = /^\/admin\/installs\/([^/]+)\/device-key\/reset$/.exec(pathname);
  if (method === "POST" && reset) return resetDeviceKey(deps, reset[1]);
  const unbind = /^\/admin\/installs\/([^/]+)\/revoke$/.exec(pathname);
  if (method === "POST" && unbind) return revokeInstall(deps, unbind[1]);
  const owned = /^\/admin\/installs\/([^/]+)\/owner$/.exec(pathname);
  if (method === "POST" && (owned || pathname === "/admin/owner-code") && !deps.ownerGrant) return error(403, "owner_grant_off");
  if (method === "POST" && owned) return bindOwner(request, deps, owned[1]);
  if (method === "POST" && pathname === "/admin/owner-code") return json(await deps.accounts.ownerCode(), 201);
  if (method === "POST" && pathname === "/admin/admit") return json(await admit(deps, new URL(request.url).searchParams.get("dry") === "1"));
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

async function replaceInvite(request: Request, deps: ApiDeps, id: string, optedIn: boolean): Promise<Response> {
  if (!id.startsWith("acct_") || (optedIn && !deps.inviteReplacementReceipts)) return error(404, "not_found");
  const respond = (body: unknown, status = 200) => optedIn
    ? Response.json(body, { status, headers: { "Cache-Control": "no-store" } }) : json(body, status);
  if (request.method === "GET") {
    const receipt = deps.accounts.inviteReceipt(id);
    return receipt ? respond(receipt) : respond({ error: "not_found" }, 404);
  }
  let expected: number | undefined;
  if (optedIn) {
    const body = await readJSON(request, JSON_BYTES);
    if (body instanceof Response) return body;
    const value = body.expected_generation;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return respond({ error: "invalid_generation" }, 400);
    expected = value;
  }
  const issued = await deps.accounts.reissue(id, {
    expected,
    fence: deps.pcJoin ? () => fencePCJoins(deps.pcJoin!, (ticket) => ticket.home === id) : undefined,
    repair: (holders) => repairInviteDemotions(deps, id, holders),
    schedule: deps.retrySignOuts,
    demote: async (holders) => {
      if (optedIn && !deps.admission) return false;
      const demoted = await Promise.all(holders.map((install) => setTier(deps, install, { tier: "none" })));
      return demoted.every(Boolean);
    },
    cleanup: async (holders) => {
      deps.devices.forget(holders);
      await dropApprovals(deps, holders);
      if (holders.length) await deps.signOut?.(id);
    },
  });
  if ("error" in issued) {
    if (issued.error === "stale_generation") return respond(issued, 412);
    return respond(issued, issued.error === "not_found" ? 404 : issued.error === "keys_unavailable" ? 502 : 409);
  }
  const { receipt, ...details } = issued;
  return respond({ ...details, ...(optedIn ? { receipt } : {}) }, 201);
}

async function revokeAccount(deps: ApiDeps, id: string): Promise<Response> {
  const joins = deps.pcJoin;
  const intents = joins ? await joins.joins.duringChange("home", id, async () =>
    await fencePCJoins(joins, (ticket) => ticket.home === id, "withdraw") ? deps.accounts.revoke(id) : undefined) : deps.accounts.revoke(id);
  if (intents === undefined) return error(502, "keys_unavailable");
  if (!intents) return error(404, "not_found");
  const installs = [...intents.keys()];
  deps.devices.forget(installs);
  await dropApprovals(deps, installs);
  const failed = await revokeAll(deps.admission, installs, (install) => deps.accounts.finishAccountRevocation(id, install, intents.get(install)!));
  deps.inbox.forget(id);
  try {
    await (deps.wipe ?? deps.signOut)?.(id);
  } catch {
    return error(502, "wipe_failed");
  }
  deps.requests?.stats.forget(id);
  return json({ id, revoked: true, installs: installs.length - failed, failed });
}

async function changeApprovalKey(request: Request, deps: ApiDeps, install: string, step: string): Promise<Response> {
  if (!HASH.test(install)) return error(400, "invalid");
  if (step === "remove") {
    await dropApprovals(deps, [install]);
    console.log(JSON.stringify({ event: "approval_key_removed", install: install.slice(0, 12) }));
    return json({ install, removed: true });
  }
  if (!deps.ownerGrant) return error(403, "owner_grant_off");
  if (deps.accounts.home(install) !== OWNER) return error(409, "not_owner_home");
  const pending = deps.approvals.pending(install);
  if (!pending || pending.home !== OWNER) return error(404, "no_pending_key");
  if (!deps.passkeys?.list().length) return error(409, "no_passkey");
  if (step === "challenge") {
    const issued = deps.approvals.nonce(install, "root", ROOT_MS);
    if (!issued) return error(429, "rate_limited");
    return json({ ...issued, keySha256: pending.keySha, fingerprint: fingerprint(pending.keySha), challenge: await rootChallenge(rootMessage(install, pending.keySha, issued.nonce)) });
  }
  const body = await readJSON(request, JSON_BYTES);
  if (body instanceof Response) return body;
  if (!deps.approvals.spend(install, "root", body.nonce)) return error(401, "nonce_invalid");
  if (body.key_sha256 !== pending.keySha) return error(409, "key_changed");
  const challenge = await rootChallenge(rootMessage(install, pending.keySha, body.nonce as string));
  if (!deps.passkeys || !(await deps.passkeys.verify({ credential: body.credential, authenticator_data: body.authenticator_data, client_data_json: body.client_data_json, signature: body.signature }, challenge))) return error(401, "passkey_invalid");
  if (!deps.approvals.trust(install, pending.keySha, "owner_passkey")) return error(404, "no_pending_key");
  return json({ install, fingerprint: fingerprint(pending.keySha), trusted: true });
}

async function addPasskey(request: Request, deps: ApiDeps): Promise<Response> {
  if (!deps.ownerGrant) return error(403, "owner_grant_off");
  const body = await readJSON(request, JSON_BYTES);
  if (body instanceof Response) return body;
  const { nonce, credential, key, authenticator_data, client_data_json, rp, origin, transports, assertion } = body;
  if (!deps.passkeys) return error(404, "not_found");
  const unendorsed = typeof assertion !== "object" || assertion === null;
  if (deps.passkeys.any() && unendorsed) return error(401, "passkey_required");
  const recovering = !deps.passkeys.any() && deps.approvals.locked(OWNER);
  if (recovering && !deps.approvals.recovery(deps.approvalRecovery ?? false)) return error(403, "home_locked");
  if (!(await deps.passkeys.add({ nonce, credential, key, authenticator_data, client_data_json, rp, origin, transports, assertion }))) return deps.passkeys.any() && unendorsed ? error(401, "passkey_required") : error(400, "invalid");
  if (recovering) console.log(JSON.stringify({ event: "approval_recovery_passkey_added" }));
  await notice(deps, OWNER, "A passkey was added to your Remy dashboard. If that wasn't you, remove it there.");
  return json({ credential: body.credential, added: true }, 201);
}

async function removePasskey(request: Request, deps: ApiDeps, credential: string, step: string): Promise<Response> {
  if (!deps.passkeys?.has(credential)) return error(404, "not_found");
  if (deps.passkeys.count() <= 1) return error(409, "last_passkey");
  if (step === "challenge") {
    const issued = deps.passkeys.challenge("remove");
    return issued ? json({ ...issued, challenge: await rootChallenge(removeMessage(credential, issued.nonce)) }) : error(429, "rate_limited");
  }
  const body = await readJSON(request, JSON_BYTES);
  if (body instanceof Response) return body;
  const removed = await deps.passkeys.remove(credential, body.nonce, body.assertion);
  if (removed !== "removed") return removed === "last" ? error(409, "last_passkey") : error(401, "passkey_invalid");
  await notice(deps, OWNER, "A passkey was removed from your Remy dashboard. If that wasn't you, check your passkeys there.");
  return json({ credential, removed: true });
}

async function resetDeviceKey(deps: ApiDeps, install: string): Promise<Response> {
  if (!HASH.test(install)) return error(400, "invalid");
  if (deps.pcJoin) {
    const joins = deps.pcJoin;
    const resetKey = await joins.joins.duringChange("install", install, async () => {
      if (!(await fencePCJoins(joins, (ticket) => ticket.issuer === install || ticket.applicant === install))) return false;
      deps.devices.forget([install]);
      return true;
    });
    if (!resetKey) return error(502, "keys_unavailable");
  } else deps.devices.forget([install]);
  await dropApprovals(deps, [install]);
  const home = deps.accounts.home(install);
  if (home) await Promise.resolve(deps.reverify?.(home, install)).catch(() => console.error(JSON.stringify({ event: "reverify_failed" })));
  console.log(JSON.stringify({ event: "device_key_reset", install: install.slice(0, 12) }));
  return json({ install, deviceKey: false });
}

async function revokeInstall(deps: ApiDeps, install: string): Promise<Response> {
  if (!HASH.test(install)) return error(400, "invalid");
  const home = deps.accounts.home(install);
  if (!home) return error(404, "not_found");
  if (deps.removeInstall) {
    const result = await deps.removeInstall(home, install);
    if (result !== "removed") return result === "not_found" ? error(404, "not_found") : error(502, "keys_unavailable");
  } else {
    if (await revokeAll(deps.admission, [install])) return error(502, "keys_unavailable");
    deps.accounts.unbind(install);
    deps.devices.forget([install]);
    await dropApprovals(deps, [install]);
  }
  await deps.signOut?.(home);
  return json({ install, home, revoked: true });
}

async function bindOwner(request: Request, deps: ApiDeps, install: string): Promise<Response> {
  const kind = new URL(request.url).searchParams.get("kind");
  if (!HASH.test(install) || (kind !== null && !Object.hasOwn(KIND, kind))) return error(400, "invalid");
  const pinned = deps.accounts.pinned(install);
  if (kind && pinned && pinned !== kind) return error(409, "kind_mismatch");
  const bound = deps.accounts.home(install);
  if (bound && bound !== OWNER && !bound.startsWith("install:")) return error(409, "already_bound");
  if (deps.admission) {
    let state: InstallState;
    try {
      state = await deps.admission.getInstall({ tokenHash: install });
    } catch {
      return error(502, "keys_unavailable");
    }
    if (!state.ok) return error(404, "unknown_install");
    if (state.revoked) return error(410, "revoked");
  }
  const moved = deps.accounts.relinkRefusal(install);
  if (moved) return error(moved.status === 503 ? 409 : 410, moved.status === 503 ? "relink_pending" : "used_up");
  if (deps.pcJoin?.joins.committing(install)) return error(409, "join_pending");
  const granted = await deps.accounts.withOwnerGrant(install, async () => {
    if (deps.accounts.home(install) !== bound) return error(409, "already_bound");
    if (!(await setTier(deps, install, { tier: "developer" }))) return error(502, "keys_unavailable");
    const current = deps.accounts.home(install);
    const repinned = kind ? deps.accounts.pinned(install) : null;
    if (current !== bound || (repinned && repinned !== kind)) {
      const grant = grantFor(deps, current);
      if (!(await setTier(deps, install, grant))) console.error(JSON.stringify({ event: "restore_tier_failed", install: install.slice(0, 12) }));
      return error(409, current !== bound ? "already_bound" : "kind_mismatch");
    }
    if (bound !== OWNER) deps.accounts.unbind(install);
    deps.accounts.bind(install, OWNER);
    if (kind) deps.accounts.setKind(install, kind);
    return true;
  });
  if (granted !== true) return granted ?? error(409, "already_bound");
  await dropApprovals(deps, [install]);
  const registered = deps.accounts.pinned(install) as Kind | null;
  console.log(JSON.stringify({ event: "owner_bound", install: install.slice(0, 12), ...(registered ? { kind: registered } : {}) }));
  await Promise.resolve(deps.added?.(OWNER, install, registered)).catch(() => console.error(JSON.stringify({ event: "device_added_failed" })));
  return json({ install, home: OWNER, tier: "developer", ...(registered ? { kind: registered } : {}) });
}
