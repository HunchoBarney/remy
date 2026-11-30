import type { ApiDeps } from "./api.ts";
import { sentProof } from "./device-keys.ts";
import { bearer, INSTALL_TOKEN, sha256 } from "./homes.ts";

export const retryWindow = (reset_at: number, now = Date.now()) =>
  ({ reset_at, retry_after: Math.max(0, Math.ceil((reset_at - now) / 1000)) });

export function rateLimited(reset?: number): Response {
  if (reset === undefined) return Response.json({ error: "rate_limited" }, { status: 429 });
  const window = retryWindow(reset);
  return Response.json({ error: "rate_limited", ...window }, { status: 429, headers: { "Retry-After": String(window.retry_after) } });
}

type StateDeps = Pick<ApiDeps, "accounts" | "devices" | "admission" | "checkInstall">;

export async function accountState(request: Request, deps: StateDeps, address: (request: Request) => Promise<string>, challenge: boolean): Promise<Response> {
  const json = (body: object, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
  const token = bearer(request);
  if (!INSTALL_TOKEN.test(token)) return json({ state: "unknown" }, 401);
  const [install, ipHash] = await Promise.all([sha256(token), address(request)]);
  const limited = deps.accounts.accountStateLimit(install, ipHash);
  if (limited) {
    const reply = rateLimited(limited.reset_at);
    reply.headers.set("Cache-Control", "no-store");
    return reply;
  }
  const lookup = () => deps.admission?.getInstall({ tokenHash: install }).catch(() => null);
  if (challenge) {
    const known = await lookup();
    if (!known?.ok) return known?.error === "unknown_install" ? json({ state: "unknown" }, 401) : json({ state: "unavailable" }, 503);
    if (!deps.devices.key(install)) return json({ error: "device_key_required" }, 401);
    const issued = deps.devices.challenge(install, Date.now(), "account_state");
    if (issued) return json(issued);
    const reply = rateLimited(deps.devices.challengeReset(install, "account_state"));
    reply.headers.set("Cache-Control", "no-store");
    return reply;
  }
  const key = deps.devices.key(install);
  const bound = deps.accounts.account(install)?.id;
  const revoke = deps.accounts.accountRevocation(install);
  const checked = await deps.devices.check(install, "account_state", sentProof(request), false);
  if ("refused" in checked) return json({ error: checked.refused }, 401);
  const [state, admitted] = await Promise.all([
    lookup(),
    deps.checkInstall(token).catch(() => null),
  ]);
  if (deps.devices.key(install) !== key) return json({ error: "device_proof_invalid" }, 401);
  const at = deps.accounts.movedAt(install);
  if (at !== null) return json({ state: "moved", at }, 410);
  if ((state?.ok && state.revoked) || (deps.accounts.retired(install) && !deps.accounts.signingOut(install))) {
    return json({ state: "revoked" }, 410);
  }
  const current = deps.accounts.accountRevocation(install);
  if (!state || revoke.pending || current.pending || current.generation !== revoke.generation
      || deps.accounts.signingOut(install) || deps.accounts.pendingRelink(install) || deps.accounts.deviceRemovalPending(install)) return json({ state: "unavailable" }, 503);
  if (!state.ok && state.error === "unknown_install" && (admitted === 401 || admitted === 403)) return json({ state: "unknown" }, 401);
  const account = deps.accounts.account(install);
  if (!state.ok || admitted !== 200 || account?.id !== bound) return json({ state: "unavailable" }, 503);
  if (!account) return json({ state: "unbound" });
  const name = checked.keyed && account.name?.normalize("NFC").replace(/[^\p{L}\p{M}\p{N} ._’'()-]/gu, "").trim();
  const home_name = name ? [...name].slice(0, 40).join("").trim() : undefined;
  return json({ state: "bound", ...(home_name ? { home_name } : {}) });
}
