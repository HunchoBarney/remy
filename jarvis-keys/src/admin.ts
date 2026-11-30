import { sha256Hex } from "./app.ts";
import { ACCOUNT_ID } from "./billing-state.ts";
import { MEMBER_PLANS, type MemberPlan } from "./config.ts";
import { type LedgerClient, MAX_TRIAL_MS, type Tier, utcPeriod } from "./ledger.ts";

/** The tiers the brain assigns: `developer` for the owner, `member` for an invited person, `none` to take access away. */
export const INSTALL_TIERS = ["developer", "member", "none"] as const;
export type InstallTier = (typeof INSTALL_TIERS)[number];
/**
 * A `member` install's plan, which sets its Live minutes (MEMBER_PLAN_LIVE_MINUTES) and spend caps (MEMBER_PLAN_CAPS);
 * `trial`'s are for the whole trial.
 */
export type { MemberPlan } from "./config.ts";

/** An install, named by its raw `jv1_` token or by that token's SHA-256 in lowercase hex. */
export type InstallRef = string | { tokenHash: string };

/**
 * `account` is present while the brain has put the install on an account,
 * whose tier, plan and trial these then are; `trialEndsAt`, in epoch
 * milliseconds, while it's on the `trial` plan.
 */
export type InstallState =
  | { ok: true; installID: string; tier: string | null; plan: string | null; revoked: boolean; account?: string; trialEndsAt?: number }
  | { ok: false; error: "unknown_install" | "unknown_tier" | "unknown_plan" | "bad_request" }
  | { ok: false; status: 409; error: "billing_managed" | "linked_to_account" }
  | { ok: false; status: 503; error: "billing_unavailable" };

/** An install after a top-up: this month's top-ups and its Live limit for the month, as `/v1/usage` reports it. */
export type TopupState =
  | (Extract<InstallState, { ok: true }> & { topups: number; liveSecondsLimit: number | null })
  | { ok: false; error: "unknown_install" | "not_member" | "bad_request" | "wrong_month" | "topup_limit" };

const TOKEN_HASH = /^[0-9a-f]{64}$/;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

/**
 * The brain's admin interface over installs (KAR-213). The Worker serves it
 * only as the `InstallAdmin` RPC entrypoint, which a service binding from a
 * Worker on the same account reaches and no HTTP request does. A token is
 * hashed on arrival and every log line names the install id alone.
 */
export function createInstallAdmin(deps: {
  ledger: LedgerClient; tiers: Record<string, Tier>; now: () => number; log: (line: string) => void; billingEnabled?: boolean;
}) {
  const { ledger } = deps;
  const find = async (install: unknown) => {
    let tokenHash: string | undefined;
    if (typeof install === "string" && install) tokenHash = await sha256Hex(install);
    else if (install && typeof install === "object" && typeof (install as { tokenHash?: unknown }).tokenHash === "string") {
      tokenHash = (install as { tokenHash: string }).tokenHash;
    }
    return tokenHash !== undefined && TOKEN_HASH.test(tokenHash) ? ledger.installState({ tokenHash, now: deps.now() }) : null;
  };
  const state = (found: NonNullable<Awaited<ReturnType<LedgerClient["installState"]>>>): Extract<InstallState, { ok: true }> =>
    ({ ok: true, ...found });
  const unknown: InstallState = { ok: false, error: "unknown_install" };
  const log = (action: string, installID: string, tier?: string, plan?: string) =>
    deps.log(JSON.stringify({ event: "install_admin", action, installID, tier, plan }));

  return {
    async getInstall(install: InstallRef): Promise<InstallState> {
      const found = await find(install);
      return found ? state(found) : unknown;
    },

    async linkInstall(install: InstallRef, options: { account: string }): Promise<InstallState> {
      if (!deps.billingEnabled) return { ok: false, status: 503, error: "billing_unavailable" };
      const { account } = options ?? {};
      if (typeof account !== "string" || !ACCOUNT_ID.test(account)) return { ok: false, error: "bad_request" };
      const found = await find(install);
      if (!found) return unknown;
      const linked = await ledger.linkBillingInstall({ installID: found.installID, account });
      if (linked === "linked_to_account") return { ok: false, status: 409, error: linked };
      if (linked && found.account !== account) log("link_install", found.installID);
      const after = await find(install);
      return after ? state(after) : unknown;
    },

    /**
     * Puts an install on `tier`, and a `member` install on `plan` or, when
     * it's omitted, on no plan (a free beta tester: standard's Live minutes,
     * the no-plan spend caps); a plan with any other tier is refused.
     * With `options.account`, the brain's account id, the tier and plan are
     * set for that account, and the install shares its plan, Live minutes,
     * caps, trial and top-ups with the account's other installs; without
     * it the install leaves any account and counts on its own.
     * A `trial` needs an account (else `bad_request`), so the first trial
     * call starts the account's trial, which ends at `options.trialEndsAt`
     * (epoch ms) or TRIAL_DAYS later; a later `trialEndsAt` moves the end of
     * a running trial, at most 31 days after it started, and nothing
     * restarts it, so an account gets one trial ever. An end past that, or a
     * move once the trial has ended, is `bad_request`.
     * Once it ends the install reads as tier `none` until the brain puts it
     * on another plan. Idempotent; it never restores a revoked install.
     */
    async setTier(
      install: InstallRef, tier: InstallTier, plan?: MemberPlan, options?: { account?: string; trialEndsAt?: number },
    ): Promise<InstallState> {
      if (!(INSTALL_TIERS as readonly unknown[]).includes(tier) || !Object.hasOwn(deps.tiers, tier)) {
        return { ok: false, error: "unknown_tier" };
      }
      if (plan !== undefined && (tier !== "member" || !(MEMBER_PLANS as readonly unknown[]).includes(plan))) {
        return { ok: false, error: "unknown_plan" };
      }
      const endsAt = options?.trialEndsAt;
      const now = deps.now();
      if (endsAt !== undefined && (plan !== "trial" || typeof endsAt !== "number" || !Number.isFinite(endsAt) || endsAt > now + MAX_TRIAL_MS)) {
        return { ok: false, error: "bad_request" };
      }
      const account = options?.account;
      if (account !== undefined && (typeof account !== "string" || !ACCOUNT_ID.test(account))) return { ok: false, error: "bad_request" };
      if (deps.billingEnabled && tier === "member") return { ok: false, status: 409, error: "billing_managed" };
      if (plan === "trial" && account === undefined) return { ok: false, error: "bad_request" };
      const found = await find(install);
      if (!found) return unknown;
      for (const linked of new Set([account, found.account])) {
        if (linked !== undefined && await ledger.billingManaged(linked)) return { ok: false, status: 409, error: "billing_managed" };
      }
      const stored = tier === "member" ? plan ?? null : null;
      const trialMoves = stored === "trial" && (found.trialEndsAt === undefined || (endsAt !== undefined && endsAt !== found.trialEndsAt));
      if (found.tier !== tier || found.plan !== stored || found.account !== account || trialMoves) {
        const set = await ledger.setTier({
          installID: found.installID, tier, plan: stored ?? undefined, account: account ?? null, trial: stored === "trial" ? { now, endsAt } : undefined,
        });
        if (set === "trial_end_refused") return { ok: false, error: "bad_request" };
        if (set === "billing_managed" || set === "linked_to_account") return { ok: false, status: 409, error: set };
        log("set_tier", found.installID, tier, stored ?? undefined);
      }
      const after = await find(install);
      return after ? state(after) : unknown;
    },

    /**
     * Applies an "Add more this month" top-up the person bought: for the
     * current UTC `month` (YYYY-MM) only, it adds TOPUP_LIVE_MINUTES to the
     * Live minutes and TOPUP_BACKSTOP_CENTS to the monthly spend cap of the
     * install's account, or of the install's Mac when it has none. Only for
     * a `member` install that isn't revoked or past its trial, else
     * `not_member`. Idempotent
     * per `purchaseId` across the account's installs; at most
     * TOPUP_MAX_PER_MONTH a month.
     */
    async addTopup(install: InstallRef, purchaseId: string, month: string): Promise<TopupState> {
      if (typeof purchaseId !== "string" || !purchaseId || purchaseId.length > 200 || typeof month !== "string" || !MONTH.test(month)) {
        return { ok: false, error: "bad_request" };
      }
      const found = await find(install);
      if (!found) return { ok: false, error: "unknown_install" };
      const now = deps.now();
      if (found.tier !== "member" || found.revoked || (found.plan === "trial" && (found.trialEndsAt ?? 0) <= now)) {
        return { ok: false, error: "not_member" };
      }
      if (month !== utcPeriod(now)) return { ok: false, error: "wrong_month" };
      const added = await ledger.addTopup({ installID: found.installID, purchaseID: purchaseId, period: month, now });
      if (!added) return { ok: false, error: "topup_limit" };
      if (added.applied) deps.log(JSON.stringify({ event: "install_admin", action: "topup", installID: found.installID, month }));
      const live = await ledger.liveStatus(found.installID, now);
      return { ...state(found), topups: added.count, liveSecondsLimit: live.liveSecondsLimit };
    },

    /** Turns an install off: every route answers it with 403 `revoked`. Idempotent. */
    async revoke(install: InstallRef): Promise<InstallState> {
      const found = await find(install);
      if (!found) return unknown;
      if (!found.revoked) {
        await ledger.setRevoked({ installID: found.installID, revoked: true, now: deps.now() });
        log("revoke", found.installID);
      }
      return state({ ...found, revoked: true });
    },
  };
}
