import { sha256Hex } from "./app.ts";
import { MEMBER_PLANS } from "./config.ts";
import type { LedgerClient, Tier } from "./ledger.ts";

/** The tiers the brain assigns: `developer` for the owner, `member` for an invited person, `none` to take access away. */
export const INSTALL_TIERS = ["developer", "member", "none"] as const;
export type InstallTier = (typeof INSTALL_TIERS)[number];
/** A `member` install's plan, which sets its Live minutes (MEMBER_PLAN_LIVE_MINUTES) and spend caps (MEMBER_PLAN_CAPS). */
export type MemberPlan = (typeof MEMBER_PLANS)[number];

/** An install, named by its raw `jv1_` token or by that token's SHA-256 in lowercase hex. */
export type InstallRef = string | { tokenHash: string };

export type InstallState =
  | { ok: true; installID: string; tier: string | null; plan: string | null; revoked: boolean }
  | { ok: false; error: "unknown_install" | "unknown_tier" | "unknown_plan" };

const TOKEN_HASH = /^[0-9a-f]{64}$/;

/**
 * The brain's admin interface over installs (KAR-213). The Worker serves it
 * only as the `InstallAdmin` RPC entrypoint, which a service binding from a
 * Worker on the same account reaches and no HTTP request does. A token is
 * hashed on arrival and every log line names the install id alone.
 */
export function createInstallAdmin(deps: {
  ledger: LedgerClient; tiers: Record<string, Tier>; now: () => number; log: (line: string) => void;
}) {
  const { ledger } = deps;
  const find = async (install: unknown) => {
    let tokenHash: string | undefined;
    if (typeof install === "string" && install) tokenHash = await sha256Hex(install);
    else if (install && typeof install === "object" && typeof (install as { tokenHash?: unknown }).tokenHash === "string") {
      tokenHash = (install as { tokenHash: string }).tokenHash;
    }
    return tokenHash !== undefined && TOKEN_HASH.test(tokenHash) ? ledger.installState({ tokenHash }) : null;
  };
  const state = (found: { installID: string; tier: string | null; plan: string | null; revoked: boolean }): InstallState =>
    ({ ok: true, ...found });
  const unknown: InstallState = { ok: false, error: "unknown_install" };
  const log = (action: string, installID: string, tier?: string, plan?: string) =>
    deps.log(JSON.stringify({ event: "install_admin", action, installID, tier, plan }));

  return {
    async getInstall(install: InstallRef): Promise<InstallState> {
      const found = await find(install);
      return found ? state(found) : unknown;
    },

    /**
     * Puts an install on `tier`, and a `member` install on `plan` or, when
     * it's omitted, on no plan (a free beta tester: standard's Live minutes,
     * the no-plan spend caps); a plan with any other tier is refused.
     * Idempotent; it never restores a revoked install.
     */
    async setTier(install: InstallRef, tier: InstallTier, plan?: MemberPlan): Promise<InstallState> {
      if (!(INSTALL_TIERS as readonly unknown[]).includes(tier) || !Object.hasOwn(deps.tiers, tier)) {
        return { ok: false, error: "unknown_tier" };
      }
      if (plan !== undefined && (tier !== "member" || !(MEMBER_PLANS as readonly unknown[]).includes(plan))) {
        return { ok: false, error: "unknown_plan" };
      }
      const found = await find(install);
      if (!found) return unknown;
      const stored = tier === "member" ? plan ?? null : null;
      if (found.tier !== tier || found.plan !== stored) {
        await ledger.setTier({ installID: found.installID, tier, plan: stored ?? undefined });
        log("set_tier", found.installID, tier, stored ?? undefined);
      }
      return state({ ...found, tier, plan: stored });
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
