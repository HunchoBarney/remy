import type { Crash, Day, Feedback, Inbox, Install, Invite, Issued, Overview, Person, Tier } from "../shared/types.ts";
import { type Source, SourceError } from "./source.ts";

interface Account { id: string; name?: string; uses: number; used: number; signedIn: boolean; revoked: boolean; at: number }
interface BoundInstall { install: string; home: string; at: number }
interface Usage { day: string; caps: { home: number; all: number }; testers: number; owner: number; homes: { home: string; cents: number }[] }
/** GET /admin/overview, which the brain adds after JARA-142's admission PR (stats.ts): per-day counts and per-home figures, no content. */
interface BrainOverview {
  days: Omit<Day, "feedback" | "crashes">[];
  activeToday: number;
  activeWeek: number;
  latencyMs: { avg: number; p95: number } | null;
  topApps: { app: string; requests: number }[];
  homes: Record<string, { lastSeen?: number; centsMonth?: number; apps?: number; requestsWeek?: number; installs?: Record<string, { lastSeen?: number; version?: string }> }>;
}

const OWNER = "owner";
const DAYS = 14;
const DAY_MS = 86_400_000;
const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);

/** Not on this brain yet: a route that isn't deployed answers 404 with plain text. */
class Missing extends Error {}

/** The brain's /admin routes over the service binding, with the ADMIN_TOKEN it already checks. */
export function brainSource(brain: Fetcher, token: string): Source {
  async function call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const reply = await brain.fetch(`https://remy-brain${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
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
  const installs = async () => (await optional(call<{ installs: BoundInstall[] }>("GET", "/admin/installs")))?.installs;
  const usage = () => call<Usage>("GET", "/admin/usage");
  const overview = () => optional(call<BrainOverview>("GET", "/admin/overview"));
  const feedback = async () => (await call<{ feedback: { id: string; day: string; text: string; requests: string[]; app: { version?: string; build?: string }; os?: string; gaze?: Feedback["gaze"] }[] }>("GET", "/admin/feedback?limit=200")).feedback;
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
        day: spent.day, days, caps: spent.caps,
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
          short: row.install.slice(0, 12), at: row.at,
          ...(home?.installs?.[row.install]?.lastSeen ? { lastSeen: home.installs[row.install].lastSeen } : {}),
          ...(home?.installs?.[row.install]?.version ? { version: home.installs[row.install].version } : {}),
        }));
        const tier: Tier | null = owner ? "developer" : revoked ? "none" : signedIn ? "member" : null;
        return {
          id, name, owner, tier, revoked, installs: list,
          ...(home?.lastSeen ? { lastSeen: home.lastSeen } : {}),
          centsToday: spent.homes.find((row) => row.home === id)?.cents ?? 0,
          centsMonth: home?.centsMonth ?? null, apps: home?.apps ?? null, requestsWeek: home?.requestsWeek ?? null,
        };
      };
      return [
        person(OWNER, "You", true, false, true),
        ...rows.filter((row) => row.used > 0 || row.revoked).map((row) => person(row.id, row.name ?? "Unnamed", false, row.revoked, row.signedIn)),
      ];
    },

    async invites(): Promise<Invite[]> {
      return (await accounts()).map((row) => ({
        id: row.id, ...(row.name ? { name: row.name } : {}),
        status: row.revoked ? "revoked" : row.used > 0 ? "redeemed" : "unused", issuedAt: row.at, installs: row.used,
      }));
    },

    async inbox(): Promise<Inbox> {
      const [notes, reports] = await Promise.all([feedback(), crashes()]);
      return {
        feedback: notes.map((row) => ({
          id: row.id, day: row.day, text: row.text, requests: row.requests.length,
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
    async ownerCode() {
      const { code, expires } = await action(call<{ code: string; expires: number }>("POST", "/admin/owner-code", {}));
      return { code, expires, account: { id: OWNER } };
    },
  };
}
