import { sha256Hex } from "./app.ts";
import type { LedgerClient, Tier } from "./ledger.ts";

/** The tiers the brain assigns: `developer` for the owner, `member` for an invited person, `none` to take access away. */
export const INSTALL_TIERS = ["developer", "member", "none"] as const;
export type InstallTier = (typeof INSTALL_TIERS)[number];

/** An install, named by its raw `jv1_` token or by that token's SHA-256 in lowercase hex. */
export type InstallRef = string | { tokenHash: string };

export type InstallState =
  | { ok: true; installID: string; tier: string | null; revoked: boolean }
  | { ok: false; error: "unknown_install" | "unknown_tier" };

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
  const state = (found: { installID: string; tier: string | null; revoked: boolean }): InstallState => ({ ok: true, ...found });
  const unknown: InstallState = { ok: false, error: "unknown_install" };
  const log = (action: string, installID: string, tier?: string) =>
    deps.log(JSON.stringify({ event: "install_admin", action, installID, tier }));

  return {
    async getInstall(install: InstallRef): Promise<InstallState> {
      const found = await find(install);
      return found ? state(found) : unknown;
    },

    /** Puts an install on `tier`. Idempotent; it never restores a revoked install. */
    async setTier(install: InstallRef, tier: InstallTier): Promise<InstallState> {
      if (!(INSTALL_TIERS as readonly unknown[]).includes(tier) || !Object.hasOwn(deps.tiers, tier)) {
        return { ok: false, error: "unknown_tier" };
      }
      const found = await find(install);
      if (!found) return unknown;
      if (found.tier !== tier) {
        await ledger.setTier({ installID: found.installID, tier });
        log("set_tier", found.installID, tier);
      }
      return state({ ...found, tier });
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
