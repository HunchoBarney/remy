import { sentProof, type DeviceKeys } from "./device-keys.ts";
import { bearer, INSTALL_TOKEN, sha256, type InstallAdmin, type InstallState, type PCJoinActivation, type PCJoinCommand, type PCJoinGrant, type PCJoinOutcome } from "./homes.ts";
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
  grant(home: string): PCJoinGrant;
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

function gateway(deps: PCJoinDeps, command: PCJoinCommand, input: PCJoinActivation): Promise<PCJoinOutcome | null> {
  try { return deps.admission?.pcJoin(command, input).catch(() => null) ?? Promise.resolve(null); }
  catch { return Promise.resolve(null); }
}

const confirmed = (outcome: PCJoinOutcome | null) => outcome === "confirmed" || outcome === "confirmed_revoked";

function terminal(outcome: PCJoinOutcome | null): "expired" | "revoked" | null {
  return outcome === "expired" ? "expired" : outcome === "revoked" || outcome === "superseded" ? "revoked" : null;
}

async function settle(deps: PCJoinDeps, input: PCJoinActivation, outcome: PCJoinOutcome | null): Promise<boolean> {
  let ticket = deps.joins.get(input.join);
  if (ticket?.state !== "committing") return true;
  if ((outcome === "applied" || confirmed(outcome)) && !ticket.closing) {
    outcome = await gateway(deps, "status", input);
    ticket = deps.joins.get(input.join);
    if (ticket?.state !== "committing") return true;
  }
  let reason = ticket.closing ?? terminal(outcome) ??
    (deps.joins.homeRevoked(ticket.home) || deps.joins.applicantRetired(input.applicant) ? "revoked" : null);
  if (outcome === "applied" && !reason) {
    if (!deps.joins.prepareBinding(ticket)) return false;
    outcome = await gateway(deps, "confirm", input);
    ticket = deps.joins.get(input.join);
    if (ticket?.state !== "committing") return true;
    reason = ticket.closing ?? terminal(outcome) ??
      (deps.joins.homeRevoked(ticket.home) || deps.joins.applicantRetired(input.applicant) ? "revoked" : null);
  }
  if (reason) {
    const closing = deps.joins.startClosing(ticket.id, reason);
    if (!closing) return true;
    if (await gateway(deps, "withdraw", input) !== "revoked") return false;
    deps.joins.change(ticket.id, "committing", closing);
    return true;
  }
  if (!confirmed(outcome) || !deps.joins.finish(ticket)) return false;
  deps.added(ticket.home, input.applicant);
  return true;
}

export async function sweepPCJoins(deps: PCJoinDeps): Promise<boolean> {
  for (const ticket of deps.joins.pending()) {
    await deps.joins.serialized(ticket.id, async () => {
      const current = deps.joins.get(ticket.id);
      if (!current || current.state !== "committing") return;
      const input = deps.joins.authorization(current);
      if (input) {
        await settle(deps, input, current.closing ? null : await gateway(deps, "status", input));
      } else if (ticket.expires <= Date.now()) deps.joins.change(ticket.id, "committing", "expired");
    });
  }
  return deps.joins.pending().length > 0;
}

export async function fencePCJoins(deps: PCJoinDeps, matches: (ticket: PCJoinTicket) => boolean, command: "cancel" | "withdraw" = "cancel"): Promise<boolean> {
  for (const ticket of deps.joins.pending().filter(matches)) {
    const input = deps.joins.authorization(ticket);
    if (input && !(await settle(deps, input, await gateway(deps, command, input)))) return false;
  }
  return true;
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
    return (await deps.joins.serialized(ticket.id, () => completePCJoin(deps, ticket.id, install, token, stored))) ?? refused("join_pending", 409);
  }
  return readJoin(deps, ticket, token, stored, op === "cancel");
}

async function readJoin(deps: PCJoinDeps, ticket: PCJoinTicket, token: string, stored: string | null, cancel = false): Promise<Response> {
  const install = ticket.applicant!;
  if (ticket.state === "bound") return boundReceipt(deps, ticket, token);
  if (ticket.state !== "pending" && ticket.state !== "approved" && ticket.state !== "committing") return view(deps, ticket);
  const [live, applicant, issuer] = await Promise.all([
    deps.checkInstall(token).catch(() => 0), installRecord(deps.admission, install), installRecord(deps.admission, ticket.issuer),
  ]);
  const current = deps.joins.get(ticket.id)!;
  if (current.state === "bound") return boundReceipt(deps, current, token);
  if (deps.devices.key(install) !== stored) return refused("device_proof_invalid", 401);
  if (current.state !== "pending" && current.state !== "approved" && current.state !== "committing") return view(deps, current);
  const revoked = !deps.joins.issuerLive(current) || deps.joins.applicantRetired(install) ||
    (applicant?.ok && applicant.revoked) || (issuer?.ok && issuer.revoked);
  const authorization = deps.joins.authorization(current);
  if (authorization) {
    const result = current.closing ? null : await gateway(deps, revoked ? "cancel" : "status", authorization);
    const latest = deps.joins.get(current.id)!;
    if (latest.state === "bound") return boundReceipt(deps, latest, token);
    if (latest.state !== "committing") return view(deps, latest);
    if (latest.closing || terminal(result)) {
      return await settle(deps, authorization, result) ? view(deps, deps.joins.get(current.id)!) : refused("unavailable");
    }
    return result === "pending" || result === "applied" || confirmed(result) ? view(deps, latest) : refused("unavailable");
  }
  const ended = current.expires <= Date.now() ? "expired" : revoked ? "revoked" : null;
  if (ended) {
    deps.joins.change(current.id, current.state, ended);
    return view(deps, deps.joins.get(current.id)!);
  }
  if (!applicant || !issuer || deps.joins.issuerChanging(current.issuer, current.home)) return refused("unavailable");
  if (!applicant.ok) return applicant.error === "unknown_install" ? refused("unknown_install", 401) : refused("unavailable");
  if (live !== 200 || !issuer.ok || !deps.joins.eligible(install)) return refused("unavailable");
  const next = deps.joins.state(current);
  if (cancel && (next === "pending" || next === "approved")) deps.joins.change(current.id, next, "cancelled");
  return view(deps, deps.joins.get(current.id)!);
}

async function boundReceipt(deps: PCJoinDeps, ticket: PCJoinTicket, token: string): Promise<Response> {
  const input = deps.joins.authorization(ticket);
  if (!input) return refused("unavailable");
  const [live, owned] = await Promise.all([deps.checkInstall(token).catch(() => 0), gateway(deps, "status", input)]);
  if (!deps.joins.ownsBinding(ticket) || owned === "revoked" || owned === "superseded" || owned === "confirmed_revoked") {
    return reply({ join: ticket.id, state: "revoked", expires_at: ticket.expires });
  }
  if (live !== 200 || owned !== "confirmed" || deps.joins.bindingChanging(ticket)) return refused("unavailable");
  return view(deps, ticket);
}

async function completePCJoin(deps: PCJoinDeps, id: string, install: string, token: string, stored: string | null): Promise<Response> {
  let ticket = deps.joins.get(id)!;
  if (ticket.state !== "approved" && ticket.state !== "committing") return readJoin(deps, ticket, token, stored);
  const current = () => Promise.all([
    deps.checkInstall(token).catch(() => 0),
    installRecord(deps.admission, install),
    installRecord(deps.admission, ticket.issuer),
  ]);
  const verified = ([live, applicant, issuer]: Awaited<ReturnType<typeof current>>) => {
    ticket = deps.joins.get(id)!;
    if (ticket.state !== "committing" && ticket.state !== "approved") return view(deps, ticket);
    const reason = ticket.expires <= Date.now() ? "expired" : !deps.joins.issuerLive(ticket) || deps.joins.applicantRetired(install)
      || (issuer?.ok && issuer.revoked) || (applicant?.ok && applicant.revoked) ? "revoked" : null;
    if (reason) {
      deps.joins.change(id, ticket.state, reason);
      return view(deps, deps.joins.get(id)!);
    }
    if (live !== 200 || !applicant?.ok || !issuer?.ok || deps.joins.issuerChanging(ticket.issuer, ticket.home)) return refused("unavailable");
    if (!freshInstall(applicant) || !deps.joins.eligible(install)) return refused("not_allowed", 403);
    return null;
  };

  const prior = deps.joins.authorization(ticket);
  if (prior) {
    const outcome = ticket.closing ? null : await gateway(deps, "status", prior);
    if (outcome !== "pending") {
      return await settle(deps, prior, outcome) ? readJoin(deps, deps.joins.get(id)!, token, stored) : refused("unavailable");
    }
    const [live, applicant, issuer] = await current();
    ticket = deps.joins.get(id)!;
    if (ticket.state !== "committing" || ticket.closing) return readJoin(deps, ticket, token, stored);
    if (!deps.joins.issuerLive(ticket) || deps.joins.applicantRetired(install) || (issuer?.ok && issuer.revoked) || (applicant?.ok && applicant.revoked)) {
      const stopped = await gateway(deps, "cancel", prior);
      return await settle(deps, prior, stopped) ? readJoin(deps, deps.joins.get(id)!, token, stored) : refused("unavailable");
    }
    if (live !== 200 || !issuer?.ok || !freshInstall(applicant) || deps.joins.issuerChanging(ticket.issuer, ticket.home)) return refused("unavailable");
    const applied = await gateway(deps, "activate", prior);
    return await settle(deps, prior, applied) ? readJoin(deps, deps.joins.get(id)!, token, stored) : refused("unavailable");
  }

  const before = verified(await current());
  if (before) return before;
  if (ticket.state === "approved" && !deps.joins.startCommit(ticket)) return refused("unavailable");
  try { await deps.schedule(); }
  catch {
    deps.joins.change(id, "committing", "approved");
    return refused("unavailable");
  }
  const scheduled = verified(await current());
  if (scheduled) return scheduled;
  const input = deps.joins.authorize(ticket, deps.grant(ticket.home));
  if (!input) return refused("unavailable");
  const activated = await gateway(deps, "activate", input);
  return await settle(deps, input, activated) ? readJoin(deps, deps.joins.get(id)!, token, stored) : refused("unavailable");
}
