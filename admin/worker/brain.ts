import type { ApprovalKey, Crash, Day, DeviceKind, FailureGroup, Feedback, Inbox, Install, Invite, Issued, Overview, Person, Plan, PlanSync, Relink, RequestDetail, RequestRow, System, Tier } from "../shared/types.ts";
import { funnelOf } from "./insights.ts";
import { type Assertion, type Source, SourceError } from "./source.ts";

interface BrainKey { install: string; home: string; fingerprint: string; keySha256: string; at: number; kind?: DeviceKind | null; name?: string | null }
interface BrainPasskey { credential: string; transports?: string[]; at: number }
/** An assertion in the brain's field names (brain/src/passkeys.ts). */
const signedBy = ({ credential, authenticatorData, clientDataJson, signature }: Assertion) =>
  ({ credential, authenticator_data: authenticatorData, client_data_json: clientDataJson, signature });
interface Account { id: string; name?: string; uses: number; used: number; signedIn: boolean; revoked: boolean; at: number }
interface BoundInstall { install: string; home: string; at: number; kind?: DeviceKind | null }
/** `plan` is JARA-153's planUsage (#113); `extraCents` is today's extra allowance (proposed, with POST /admin/homes/:id/allowance). */
interface Usage {
  day: string; caps: { home: number; all: number }; testers: number; owner: number;
  homes: { home: string; cents: number; extraCents?: number; plan?: { plan: Plan | "trial" | null; percent: number } }[];
}
/** GET /admin/overview (remy#121, src/requests.ts): per-day counts and per-home figures, no content. */
interface BrainOverview {
  days: Omit<Day, "feedback" | "crashes">[];
  activeToday: number;
  activeWeek: number;
  latencyMs: { avg: number; p95: number } | null;
  topApps: { app: string; requests: number }[];
  homes: Record<string, { lastSeen?: number; lastRequest?: number; centsMonth?: number; apps?: number; requestsWeek?: number; installs?: Record<string, { lastSeen?: number; version?: string }> }>;
}
/** One request as remy#121 keeps it: no words, steps only in the detail, and the feedback text only when a tester attached it. */
type BrainRequest = Omit<RequestRow, "person">;
type BrainDetail = Omit<RequestRow, "person" | "steps"> & { steps: RequestDetail["stepList"]; feedback?: { id: string; text: string } };
interface Milestones { home: string; installed?: number; onboarded?: number; firstRequest?: number; day2?: number; day7?: number }

const OWNER = "owner";
const DAYS = 14;
const DAY_MS = 86_400_000;
const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);

/** Not on this brain yet: a route that isn't deployed answers 404 with plain text. */
class Missing extends Error {}

/** The brain's /admin routes on its BrainAdmin entrypoint; the service binding is what lets the dashboard in, so there's no token. */
export function brainSource(brain: Fetcher): Source {
  async function call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const reply = await brain.fetch(`https://remy-brain${path}`, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const json = /application\/json/.test(reply.headers.get("content-type") ?? "") ? ((await reply.json()) as Record<string, unknown>) : undefined;
    if (!json) await reply.body?.cancel();
    if (reply.ok && json) return json as T;
    if (reply.status === 404 && !json) throw new Missing(path);
    const code = typeof json?.error === "string" ? json.error : `brain_${reply.status}`;
    throw new SourceError(reply.status >= 500 ? 502 : reply.status === 401 ? 502 : reply.status, code);
  }
  const optional = async <T>(promise: Promise<T>): Promise<T | undefined> => {
    try {
      return await promise;
    } catch (error) {
      if (error instanceof Missing) return undefined;
      throw error;
    }
  };
  const action = async <T>(promise: Promise<T>): Promise<T> => {
    try {
      return await promise;
    } catch (error) {
      throw error instanceof Missing ? new SourceError(501, "not_on_brain_yet") : error;
    }
  };

  const accounts = async () => (await call<{ accounts: Account[] }>("GET", "/admin/accounts")).accounts;
  const installs = async (home?: string) =>
    (await optional(call<{ installs: BoundInstall[] }>("GET", `/admin/installs${home ? `?home=${encodeURIComponent(home)}` : ""}`)))?.installs;
  const usage = () => call<Usage>("GET", "/admin/usage");
  const keys = (home?: string) => call<{ trusted: BrainKey[]; pending: BrainKey[] }>("GET", `/admin/approval-keys${home ? `?home=${encodeURIComponent(home)}` : ""}`);
  /** The full install hash of the owner's one pending key that a 12-character prefix names. */
  const pendingInstall = async (short: string) => {
    const matches = (await action(keys(OWNER))).pending.filter((row) => row.install.startsWith(short));
    if (matches.length !== 1) throw new SourceError(404, "no_pending_key");
    return matches[0].install;
  };
  const names = async () => new Map<string, string>([[OWNER, "You"], ...(await accounts()).map((row): [string, string] => [row.id, row.name ?? "Unnamed"])]);
  const overview = () => optional(call<BrainOverview>("GET", "/admin/overview"));
  const feedback = async () => (await call<{ feedback: { id: string; day: string; text: string; requests: string[]; app: { version?: string; build?: string }; os?: string; gaze?: Feedback["gaze"]; home?: string }[] }>("GET", "/admin/feedback?limit=200")).feedback;
  const crashes = async () => (await call<{ crashes: { id: string; day: string; app: { version?: string; build?: string }; os?: string; arch?: string; bytes: number }[] }>("GET", "/admin/crashes?limit=200")).crashes;

  return {
    async overview(): Promise<Overview> {
      const [stats, spent, notes, reports] = await Promise.all([overview(), usage(), feedback(), crashes()]);
      const now = Date.now();
      const days: Day[] = Array.from({ length: DAYS }, (_, i) => {
        const day = utcDay(now - (DAYS - 1 - i) * DAY_MS);
        const counted = stats?.days.find((row) => row.day === day);
        return {
          day, ok: counted?.ok ?? 0, failed: counted?.failed ?? 0, stopped: counted?.stopped ?? 0, active: counted?.active ?? 0,
          testerCents: counted?.testerCents ?? (day === spent.day ? spent.testers : 0), ownerCents: counted?.ownerCents ?? (day === spent.day ? spent.owner : 0),
          feedback: notes.filter((row) => row.day === day).length, crashes: reports.filter((row) => row.day === day).length,
        };
      });
      return {
        day: spent.day, days, caps: spent.caps, currentBetaCentsToday: spent.testers,
        activeToday: stats?.activeToday ?? null, activeWeek: stats?.activeWeek ?? null,
        latencyMs: stats?.latencyMs ?? null, topApps: stats?.topApps ?? null,
        missing: stats ? [] : ["requests", "active", "latency", "apps", "past spend"],
      };
    },

    async people(): Promise<Person[]> {
      const [rows, bound, spent, stats] = await Promise.all([accounts(), installs(), usage(), overview()]);
      const person = (id: string, name: string, owner: boolean, revoked: boolean, signedIn: boolean): Person => {
        const home = stats?.homes[id];
        const list: Install[] = (bound ?? []).filter((row) => row.home === id).map((row) => ({
          short: row.install.slice(0, 12), at: row.at, ...(row.kind ? { kind: row.kind } : {}),
          ...(home?.installs?.[row.install]?.lastSeen ? { lastSeen: home.installs[row.install].lastSeen } : {}),
          ...(home?.installs?.[row.install]?.version ? { version: home.installs[row.install].version } : {}),
        }));
        const tier: Tier | null = owner ? "developer" : revoked ? "none" : signedIn ? "member" : null;
        return {
          id, name, owner, tier, revoked, installs: list,
          ...(home?.lastSeen ?? home?.lastRequest ? { lastSeen: home.lastSeen ?? home.lastRequest } : {}),
          centsToday: spent.homes.find((row) => row.home === id)?.cents ?? 0,
          extraToday: spent.homes.find((row) => row.home === id)?.extraCents ?? 0,
          plan: ((usage) => (usage?.plan ? { name: usage.plan, percent: usage.percent } : null))(spent.homes.find((row) => row.home === id)?.plan),
          centsMonth: home?.centsMonth ?? null, apps: home?.apps ?? null, requestsWeek: home?.requestsWeek ?? null,
        };
      };
      return [
        person(OWNER, "You", true, false, true),
        ...rows.filter((row) => row.used > 0 || row.signedIn || row.revoked).map((row) => person(row.id, row.name ?? "Unnamed", false, row.revoked, row.signedIn)),
      ];
    },

    async invites(): Promise<Invite[]> {
      return (await accounts()).map((row) => ({
        id: row.id, ...(row.name ? { name: row.name } : {}),
        status: row.revoked ? "revoked" : row.used > 0 || row.signedIn ? "redeemed" : "unused", issuedAt: row.at, installs: row.used,
      }));
    },

    async inbox(): Promise<Inbox> {
      const [notes, reports, named] = await Promise.all([feedback(), crashes(), names()]);
      return {
        feedback: notes.map((row) => ({
          id: row.id, day: row.day, text: row.text, ...(row.home ? { home: row.home, person: named.get(row.home) ?? "Unknown" } : {}), requests: row.requests.length, requestIds: row.requests,
          ...(row.app.version ? { version: row.app.version } : {}), ...(row.app.build ? { build: row.app.build } : {}),
          ...(row.os ? { os: row.os } : {}), ...(row.gaze ? { gaze: row.gaze } : {}),
        })),
        crashes: reports.map((row): Crash => ({
          id: row.id, day: row.day, bytes: row.bytes,
          ...(row.app.version ? { version: row.app.version } : {}), ...(row.app.build ? { build: row.app.build } : {}),
          ...(row.os ? { os: row.os } : {}), ...(row.arch ? { arch: row.arch } : {}),
        })),
      };
    },

    invite: (name) => action(call<Issued>("POST", "/admin/invites", name ? { name } : {})),
    reissue: (account) => action(call<Issued>("POST", `/admin/accounts/${account}/code`, {})),
    async revoke(account) {
      const done = await action(call<{ installs?: number; failed?: number }>("POST", `/admin/accounts/${account}/revoke`, {}));
      if (typeof done.installs !== "number" || typeof done.failed !== "number") throw new SourceError(502, "not_deleted");
      return { installs: done.installs, failed: done.failed };
    },
    async revokeInstall(home, short) {
      const matches = ((await action(call<{ installs: BoundInstall[] }>("GET", `/admin/installs?home=${encodeURIComponent(home)}`))).installs)
        .filter((row) => row.home === home && row.install.startsWith(short));
      if (matches.length !== 1) throw new SourceError(404, "not_found");
      await action(call("POST", `/admin/installs/${matches[0].install}/revoke`, {}));
    },
    async bindOwner(install, kind) {
      await action(call("POST", `/admin/installs/${install}/owner${kind ? `?kind=${kind}` : ""}`, {}));
    },

    async relinks(home) {
      const found = await optional(call<{ relinks: { from: string; to: string; home: string; at: number }[] }>("GET", `/admin/relinks${home ? `?home=${encodeURIComponent(home)}` : ""}`));
      if (!found) return null;
      if (!found.relinks.length) return [];
      const bound = await installs(home);
      if (!bound) throw new SourceError(502, "unavailable");
      const live = new Map(bound.map((row) => [row.install, row.home]));
      return found.relinks.map((row): Relink => ({ from: row.from.slice(0, 12), to: row.to.slice(0, 12), bound: live.get(row.to) === row.home, home: row.home, at: row.at }));
    },

    async approvals() {
      const [found, passkeys] = await Promise.all([optional(keys()), optional(call<{ passkeys: BrainPasskey[] }>("GET", "/admin/passkeys"))]);
      if (!found) return null;
      const row = (trusted: boolean) => (key: BrainKey): ApprovalKey => ({
        short: key.install.slice(0, 12), home: key.home, fingerprint: key.fingerprint, keySha256: key.keySha256, trusted, at: key.at,
        ...(key.kind ? { kind: key.kind } : {}), ...(key.name ? { name: key.name } : {}),
      });
      return {
        keys: [...found.pending.map(row(false)), ...found.trusted.map(row(true))],
        passkeys: (passkeys?.passkeys ?? []).map(({ credential, transports, at }) => ({ credential, transports: transports ?? [], at })),
      };
    },

    async passkeyChallenge() {
      const { nonce, challenge, endorse } = await action(call<{ nonce: string; challenge: string; endorse?: boolean }>("POST", "/admin/passkeys/challenge", {}));
      return { nonce, challenge, endorse: endorse === true };
    },

    async addPasskey(added) {
      await action(call("POST", "/admin/passkeys", {
        nonce: added.nonce, credential: added.credential, key: added.key, authenticator_data: added.authenticatorData,
        client_data_json: added.clientDataJson, transports: added.transports, rp: added.rp, origin: added.origin,
        ...(added.assertion ? { assertion: signedBy(added.assertion) } : {}),
      }));
    },

    async removeChallenge(credential) {
      const { nonce, challenge } = await action(call<{ nonce: string; challenge: string }>("POST", `/admin/passkeys/${encodeURIComponent(credential)}/challenge`, {}));
      return { nonce, challenge };
    },

    async removePasskey(credential, nonce, assertion) {
      await action(call("POST", `/admin/passkeys/${encodeURIComponent(credential)}/remove`, { nonce, assertion: signedBy(assertion) }));
    },

    async trustChallenge(short) {
      const made = await action(call<{ nonce: string; challenge: string; keySha256: string; fingerprint: string }>("POST", `/admin/approval-keys/${await pendingInstall(short)}/challenge`, {}));
      return { nonce: made.nonce, challenge: made.challenge, keySha256: made.keySha256, fingerprint: made.fingerprint };
    },

    async trust(short, signed) {
      const { fingerprint } = await action(call<{ fingerprint: string }>("POST", `/admin/approval-keys/${await pendingInstall(short)}/trust`, {
        key_sha256: signed.keySha256, nonce: signed.nonce, ...signedBy(signed),
      }));
      return { fingerprint };
    },

    async ownerCode() {
      const { code, expires } = await action(call<{ code: string; expires: number }>("POST", "/admin/owner-code", {}));
      return { code, expires, account: { id: OWNER } };
    },

    // The request log (remy#121); until the brain has it, the page says so.
    async requests(filter) {
      const { outcome, ...scope } = filter;
      const limit = 200;
      const query = new URLSearchParams({ limit: String(limit) });
      for (const [key, value] of Object.entries(scope)) if (value !== undefined) query.set(key, String(value));
      const outcomes = outcome === "problems" ? ["failed", "stopped"] : [outcome];
      const [found, named] = await Promise.all([
        Promise.all(outcomes.map((value) => {
          const params = new URLSearchParams(query);
          if (value !== undefined) params.set("outcome", value);
          return optional(call<{ requests: BrainRequest[] }>("GET", `/admin/requests?${params}`));
        })),
        names(),
      ]);
      if (found.some((batch) => !batch)) return null;
      return found.flatMap((batch) => batch?.requests ?? []).sort((a, b) => b.at - a.at).slice(0, limit)
        .map((row) => ({ ...row, person: named.get(row.home) ?? "Unknown" }));
    },
    async request(id, home) {
      const [{ steps, feedback: note, ...row }, named] = await Promise.all([action(call<BrainDetail>("GET", `/admin/requests/${encodeURIComponent(id)}${home ? `?home=${encodeURIComponent(home)}` : ""}`)), names()]);
      return { ...row, person: named.get(row.home) ?? "Unknown", steps: steps.length, stepList: steps, ...(note ? { text: note.text, feedbackId: note.id } : {}) };
    },
    failures: async () => (await optional(call<{ groups: FailureGroup[] }>("GET", "/admin/failures?days=7")))?.groups ?? null,
    async funnel() {
      const [found, rows] = await Promise.all([optional(call<{ homes: Milestones[] }>("GET", "/admin/funnel")), accounts()]);
      if (!found) return null;
      const now = Date.now();
      const reached = new Map(found.homes.map((row) => [row.home, row]));
      return funnelOf(rows.filter((row) => !row.revoked).map((row) => {
        const at = reached.get(row.id);
        const first = at?.firstRequest;
        return {
          id: row.id, name: row.name ?? "Unnamed", invited: row.at,
          ...(at?.installed ? { installed: at.installed } : {}), ...(at?.onboarded ? { onboarded: at.onboarded } : {}), ...(first ? { firstRequest: first } : {}),
          ...(first && now - first > 2 * DAY_MS ? { day2: !!at?.day2 } : {}), ...(first && now - first > 8 * DAY_MS ? { day7: !!at?.day7 } : {}),
        };
      }));
    },
    async live() {
      const [found, named] = await Promise.all([optional(call<{ runs: { id: string; home: string; app?: string; startedAt: number }[] }>("GET", "/admin/live")), names()]);
      return found ? found.runs.map((run) => ({ ...run, app: run.app ?? "Starting", person: named.get(run.home) ?? "Unknown" })) : null;
    },
    system: async () => (await optional(call<System>("GET", "/admin/version"))) ?? { brain: null, keys: null, poolCents: null, poolCap: null },
    allowance: (home, cents) => action(call<{ extraToday: number }>("POST", `/admin/homes/${home}/allowance`, { cents })),
    async setPlan(account, plan) {
      const { installs, failed } = await action(call<PlanSync>("POST", `/admin/accounts/${account}/plan`, { plan }));
      return { installs, failed };
    },
  };
}
