import { sentProof, type DeviceKeys } from "./device-keys.ts";
import { bearer, INSTALL_TOKEN, sha256, type InstallAdmin, type InstallState } from "./homes.ts";
import type { JoinAsk } from "./links.ts";
import { PC_JOIN_ID, PC_JOIN_OP, type PCJoins, type PCJoinTicket } from "./pc-joins.ts";

export type PCJoinOperation = "start" | "status" | "cancel" | "complete";

export interface PCJoinDeps {
  joins: PCJoins;
  devices: DeviceKeys;
  admission?: InstallAdmin;
  checkInstall(token: string): Promise<number>;
  ip(request: Request): Promise<string>;
  schedule(): Promise<void>;
  grant(install: string, home: string): Promise<boolean>;
  ask(ask: JoinAsk, key: string): Promise<void>;
  added(home: string, install: string): void;
}

const reply = (body: object, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const refused = (error: string, status = 503) => reply({ error }, status);
const view = (deps: PCJoinDeps, ticket: PCJoinTicket) => {
  const state = deps.joins.state(ticket);
  const ask = deps.joins.ask(ticket);
  return reply({ join: ticket.id, state: state === "committing" ? "approved" : state, expires_at: ticket.expires, fingerprint: ask.fingerprint });
};

export function installRecord(admin: InstallAdmin | undefined, install: string): Promise<InstallState | null> {
  return admin ? admin.getInstall({ tokenHash: install }).catch(() => null) : Promise.resolve(null);
}

export const freshInstall = (state: InstallState | null) => state?.ok === true && !state.revoked && state.tier === null && !state.account;

async function abort(deps: PCJoinDeps, ticket: PCJoinTicket, reason: "expired" | "revoked"): Promise<boolean> {
  const current = deps.joins.get(ticket.id);
  if (!current?.applicant || current.state !== "committing") return true;
  if (current.grant_started && deps.joins.eligible(current.applicant)) {
    if (!deps.admission) return false;
    const state = await deps.admission.revoke({ tokenHash: current.applicant }).catch(() => null);
    if (!(state?.ok ? state.revoked : state?.error === "unknown_install")) return false;
  }
  deps.joins.change(current.id, "committing", reason);
  return true;
}

export async function sweepPCJoins(deps: PCJoinDeps): Promise<boolean> {
  for (const ticket of deps.joins.pending()) {
    if (ticket.expires <= Date.now()) await deps.joins.serialized(ticket.id, () => abort(deps, ticket, "expired"));
  }
  return deps.joins.pending().length > 0;
}

export async function pcJoin(request: Request, body: Record<string, unknown>, op: PCJoinOperation, deps: PCJoinDeps): Promise<Response> {
  const token = bearer(request);
  if (!INSTALL_TOKEN.test(token)) return refused("unknown_install", 401);
  const install = await sha256(token);
  const stored = deps.devices.key(install);
  const checked = await deps.devices.check(install, `pc_join_${op}`, sentProof(request), false);
  if ("refused" in checked) return refused(checked.refused, 401);
  if (deps.devices.key(install) !== stored) return refused("device_proof_invalid", 401);
  const key = checked.keyed ? stored : checked.unregistered;
  if (!key) return refused("device_proof_required", 401);

  if (op === "start") {
    if (typeof body.operation !== "string" || !PC_JOIN_OP.test(body.operation) || typeof body.code !== "string" || body.code.length > 24) return refused("invalid_join", 400);
    const operation = body.operation.toLowerCase();
    const prior = await deps.joins.replay(install, key, operation, body.code);
    if (prior === "invalid") return refused("invalid_join", 403);
    if (prior) return readJoin(deps, prior, token, stored);
    const [live, record] = await Promise.all([deps.checkInstall(token).catch(() => 0), installRecord(deps.admission, install)]);
    if (record && !record.ok && record.error === "unknown_install") return refused("unknown_install", 401);
    if (record?.ok && record.revoked) return refused("revoked", 410);
    if (live !== 200 || !record) return refused("unavailable");
    if (!freshInstall(record)) return refused("not_allowed", 403);
    const claimed = await deps.joins.claim(install, key, operation, body.code, await deps.ip(request), async (issuer) => {
      const [state, candidate] = await Promise.all([installRecord(deps.admission, issuer), installRecord(deps.admission, install)]);
      return state?.ok === true && !state.revoked && freshInstall(candidate);
    });
    if ("error" in claimed) return refused(claimed.error, claimed.error === "rate_limited" ? 429 :
      claimed.error === "join_pending" ? 409 : claimed.error === "unavailable" ? 503 : 403);
    if (!claimed.ask) return readJoin(deps, claimed.ticket, token, stored);
    await deps.ask(claimed.ask, claimed.ticket.issuer_key).catch(() => {});
    const current = deps.joins.get(claimed.ticket.id);
    return current ? readJoin(deps, current, token, stored) : refused("unknown_join", 404);
  }

  if (typeof body.join !== "string" || !PC_JOIN_ID.test(body.join)) return refused("invalid_join", 400);
  const ticket = deps.joins.get(body.join);
  if (!ticket || ticket.applicant !== install || ticket.applicant_key !== key) return refused("unknown_join", 404);
  if (op === "complete") {
    return (await deps.joins.serialized(ticket.id, () => completePCJoin(deps, ticket.id, install, token, key))) ?? refused("join_pending", 409);
  }
  return readJoin(deps, ticket, token, stored, op === "cancel");
}

async function readJoin(deps: PCJoinDeps, ticket: PCJoinTicket, token: string, stored: string | null, cancel = false): Promise<Response> {
  const install = ticket.applicant!;
  if (ticket.state === "bound") return boundReceipt(deps, ticket, token);
  const state = deps.joins.state(ticket);
  if (state !== "pending" && state !== "approved" && state !== "committing") return view(deps, ticket);
  const [live, applicant, issuer] = await Promise.all([
    deps.checkInstall(token).catch(() => 0), installRecord(deps.admission, install), installRecord(deps.admission, ticket.issuer),
  ]);
  const current = deps.joins.get(ticket.id)!;
  if (current.state === "bound") return boundReceipt(deps, current, token);
  if (deps.devices.key(install) !== stored) return refused("device_proof_invalid", 401);
  if (!applicant || !issuer) return refused("unavailable");
  if (!applicant.ok) return applicant.error === "unknown_install" ? refused("unknown_install", 401) : refused("unavailable");
  if (applicant.revoked || (issuer.ok && issuer.revoked) || !deps.joins.eligible(install)) {
    return reply({ join: ticket.id, state: "revoked", expires_at: ticket.expires });
  }
  if (live !== 200 || !issuer.ok) return refused("unavailable");
  const next = deps.joins.state(current);
  if (cancel && (next === "pending" || next === "approved")) deps.joins.change(current.id, next, "cancelled");
  return view(deps, deps.joins.get(current.id)!);
}

function grantMatches(ticket: PCJoinTicket, applicant: InstallState | null) {
  return applicant?.ok && !applicant.revoked && (ticket.home === "owner"
    ? applicant.tier === "developer" && !applicant.account : applicant.account === ticket.home);
}

async function boundReceipt(deps: PCJoinDeps, ticket: PCJoinTicket, token: string): Promise<Response> {
  if (!ticket.applicant) return refused("unknown_join", 404);
  const [live, applicant] = await Promise.all([deps.checkInstall(token).catch(() => 0), installRecord(deps.admission, ticket.applicant)]);
  if (!deps.joins.ownsBinding(ticket) || (applicant?.ok && applicant.revoked)) {
    return reply({ join: ticket.id, state: "revoked", expires_at: ticket.expires });
  }
  if (live !== 200 || !grantMatches(ticket, applicant)) return refused("unavailable");
  return view(deps, ticket);
}

async function completePCJoin(deps: PCJoinDeps, id: string, install: string, token: string, key: string): Promise<Response> {
  let ticket = deps.joins.get(id)!;
  if (ticket.applicant !== install || ticket.applicant_key !== key) return refused("unknown_join", 404);
  if (ticket.state === "bound") return boundReceipt(deps, ticket, token);
  if (ticket.state !== "approved" && ticket.state !== "committing") return view(deps, ticket);
  const current = () => Promise.all([
    deps.checkInstall(token).catch(() => 0),
    installRecord(deps.admission, install),
    installRecord(deps.admission, ticket.issuer),
  ]);
  const verify = ([live, applicant, issuer]: Awaited<ReturnType<typeof current>>) => {
    ticket = deps.joins.get(id)!;
    if (ticket.state !== "committing" && ticket.state !== "approved") return view(deps, ticket);
    const reason = ticket.expires <= Date.now() ? "expired" : !deps.joins.issuerLive(ticket) || !deps.joins.eligible(install)
      || (issuer?.ok && issuer.revoked) || (applicant?.ok && applicant.revoked) ? "revoked" : null;
    if (reason) {
      if (ticket.state === "committing") {
        return abort(deps, ticket, reason).then((done) => done ? view(deps, deps.joins.get(id)!) : refused("unavailable"));
      }
      deps.joins.change(id, "approved", reason);
      return view(deps, deps.joins.get(id)!);
    }
    if (live !== 200 || !applicant?.ok || !issuer?.ok) return refused("unavailable");
    return null;
  };

  const before = await current();
  const refusedBefore = verify(before);
  if (refusedBefore) return refusedBefore;
  if (ticket.state === "approved") {
    if (!freshInstall(before[1]) || !deps.joins.startCommit(ticket)) return refused("not_allowed", 403);
    ticket = deps.joins.get(id)!;
  }
  try { await deps.schedule(); }
  catch {
    if (!ticket.grant_started) deps.joins.change(id, "committing", "approved");
    return refused("unavailable");
  }

  const scheduled = await current();
  const refusedScheduled = verify(scheduled);
  if (refusedScheduled) return refusedScheduled;
  if (!grantMatches(ticket, scheduled[1]) || !ticket.grant_started) {
    if (!freshInstall(scheduled[1])) {
      deps.joins.change(id, "committing", "revoked");
      return view(deps, deps.joins.get(id)!);
    }
    deps.joins.markGrant(id);
    if (!(await deps.grant(install, ticket.home))) return refused("unavailable");
  }

  const after = await current();
  const refusedAfter = verify(after);
  if (refusedAfter) return refusedAfter;
  if (!grantMatches(ticket, after[1]) || !deps.joins.finish(ticket)) return refused("unavailable");
  deps.added(ticket.home, install);
  return view(deps, deps.joins.get(id)!);
}
