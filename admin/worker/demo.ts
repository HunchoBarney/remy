import type { Crash, Day, Feedback, GazeDiagnostics, Inbox, Invite, Issued, Overview, Person } from "../shared/types.ts";
import { type Source, SourceError } from "./source.ts";

/** The preview's made-up beta: nine testers, a few open invites and two weeks of use. Actions change it until the isolate restarts. */

const DAY_MS = 86_400_000;
const HOUR = 3_600_000;
const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);

function seeded(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const hex = (random: () => number, n: number) => Array.from({ length: n }, () => Math.floor(random() * 16).toString(16)).join("");
const code = (random: () => number) => {
  const plain = Array.from({ length: 8 }, () => ALPHABET[Math.floor(random() * ALPHABET.length)]).join("");
  return `REMY-${plain.slice(0, 4)}-${plain.slice(4)}`;
};

const TESTERS: [string, number][] = [
  ["Maya Chen", 0.9], ["Dev Patel", 0.75], ["Jordan Alvarez", 0.6], ["Priya Raman", 0.55], ["Sam Okafor", 0.45],
  ["Lena Fischer", 0.35], ["Theo Martin", 0.25], ["Aisha Bello", 0.15], ["Chris Nakamura", 0.05],
];
const APPS: [string, number][] = [["Safari", 31], ["Mail", 22], ["Calendar", 19], ["Spotify", 14], ["Messages", 11], ["Notes", 8], ["Finder", 6], ["Slack", 5]];
const FEEDBACK = [
  "Asked it to move my 3pm to Thursday and it did it before I finished the sentence. Wild.",
  "It opened Spotify but played the wrong playlist — I said \"focus\" and got \"Focus Flow\" instead of my own one.",
  "Wake word misses me when the dishwasher is running. Otherwise great.",
  "<b>not bold</b> — testing whether your inbox escapes HTML. It should show the tags.",
  "Gaze picking the Send button felt slow, maybe half a second. The ring was in the right place though.",
  "Could Remy read back what it's about to send before sending? I'd feel safer.",
  "Crashed once after waking from sleep, sent the report.",
];

const GAZE: Record<number, GazeDiagnostics> = {
  2: { allowed: true, on: false, camera: "denied", counts: { camera_sessions: 0 } },
  4: { allowed: true, on: true, buttons: true, calibrated: true, camera: "allowed", sigma: [1.4, 1.9], counts: { camera_sessions: 3, frames: 18240, face_frames: 17102, requests: 14, picks: 11, unsure: 2, calibrations: 1 } },
};

interface State {
  now: number;
  people: Person[];
  invites: Invite[];
  days: Day[];
  inbox: Inbox;
  serial: () => number;
}

let state: State | undefined;

function build(now: number): State {
  const random = seeded(245);
  const days: Day[] = Array.from({ length: 14 }, (_, i) => {
    const growth = 0.55 + (i / 13) * 0.45;
    const weekend = [0, 6].includes(new Date(now - (13 - i) * DAY_MS).getUTCDay()) ? 0.7 : 1;
    const total = Math.round((60 + random() * 30) * growth * weekend);
    const failed = Math.round(total * (0.04 + random() * 0.05));
    const stopped = Math.round(total * (0.03 + random() * 0.03));
    return {
      day: utcDay(now - (13 - i) * DAY_MS), ok: total - failed - stopped, failed, stopped,
      active: Math.min(9, Math.round(4 + growth * 5 * weekend - random())),
      testerCents: Math.round(total * (7 + random() * 4)), ownerCents: Math.round(90 + random() * 160),
      feedback: random() < 0.55 ? Math.ceil(random() * 3) : 0, crashes: random() < 0.2 ? 1 : 0,
    };
  });
  const people: Person[] = [
    {
      id: "owner", name: "You", owner: true, tier: "developer", revoked: false,
      installs: [{ short: hex(random, 12), at: now - 20 * DAY_MS, lastSeen: now - 4 * 60_000, version: "0.9.3" }, { short: hex(random, 12), at: now - 6 * DAY_MS, lastSeen: now - 30 * HOUR, version: "0.9.3" }],
      lastSeen: now - 4 * 60_000, centsToday: days[13].ownerCents, centsMonth: days.reduce((sum, day) => sum + day.ownerCents, 0) + 1840, apps: 5, requestsWeek: 212,
    },
    ...TESTERS.map(([name, use], i): Person => {
      const today = Math.round(use * (120 + random() * 80));
      const seen = now - (use > 0.4 ? random() * 3 * HOUR : (1 + random() * 5) * DAY_MS);
      return {
        id: `acct_${hex(random, 20)}`, name, owner: false, tier: "member", revoked: false,
        installs: [{ short: hex(random, 12), at: now - (12 - i) * DAY_MS, lastSeen: seen, version: i % 3 ? "0.9.3" : "0.9.2" }],
        lastSeen: seen, centsToday: today, centsMonth: Math.round(today * (5 + random() * 6)), apps: Math.floor(random() * 4),
        requestsWeek: Math.round(use * 140),
      };
    }),
  ];
  const invites: Invite[] = [
    ...people.filter((person) => !person.owner).map((person, i) => ({ id: person.id, name: person.name, status: "redeemed" as const, issuedAt: now - (13 - i) * DAY_MS, installs: 1 })),
    { id: `acct_${hex(random, 20)}`, name: "Rosa (RSI group)", status: "unused", issuedAt: now - 5 * HOUR, installs: 0 },
    { id: `acct_${hex(random, 20)}`, name: "Ben", status: "unused", issuedAt: now - 2 * DAY_MS, installs: 0 },
    { id: `acct_${hex(random, 20)}`, name: "Old test code", status: "revoked", issuedAt: now - 11 * DAY_MS, installs: 0 },
  ];
  invites.sort((a, b) => b.issuedAt - a.issuedAt);
  const feedback: Feedback[] = FEEDBACK.map((text, i) => ({
    id: crypto.randomUUID(), day: utcDay(now - Math.floor(i * 1.6) * DAY_MS), text, version: "0.9.3", build: String(412 - i), os: "macOS 26.1", requests: (i * 2) % 4,
    ...(GAZE[i] ? { gaze: GAZE[i] } : {}),
  }));
  const crashes: Crash[] = days.flatMap((day) => (day.crashes ? [{ id: crypto.randomUUID(), day: day.day, version: "0.9.2", build: "398", os: "macOS 26.1", arch: "arm64", bytes: 48_000 + Math.round(random() * 90_000) }] : [])).reverse();
  let id = 0;
  return { now, people, invites, days, inbox: { feedback, crashes }, serial: () => ++id };
}

export function demoSource(): Source {
  const now = Date.now();
  if (!state || utcDay(state.now) !== utcDay(now)) state = build(now);
  const s = state;
  const random = seeded(Date.now() & 0xffff);
  const issue = (account: { id: string; name?: string }): Issued => ({ code: code(random), account });
  const find = (id: string) => {
    const invite = s.invites.find((row) => row.id === id);
    if (!invite) throw new SourceError(404, "not_found");
    return invite;
  };
  return {
    async overview(): Promise<Overview> {
      const week = s.days.slice(-7);
      return {
        day: utcDay(now), days: s.days, activeToday: s.days[13].active,
        activeWeek: s.people.filter((person) => !person.owner && !person.revoked && (person.lastSeen ?? 0) > now - 7 * DAY_MS).length,
        latencyMs: { avg: 2380, p95: 6900 },
        topApps: APPS.map(([app, share]) => ({ app, requests: Math.round(share * week.reduce((sum, day) => sum + day.ok + day.failed + day.stopped, 0) / 100) })),
        caps: { home: 200, all: 2500 }, missing: [],
      };
    },
    people: async () => s.people,
    invites: async () => s.invites,
    inbox: async () => s.inbox,
    async invite(name) {
      const invite: Invite = { id: `acct_${hex(random, 20)}`, ...(name ? { name } : {}), status: "unused", issuedAt: Date.now(), installs: 0 };
      s.invites.unshift(invite);
      return issue({ id: invite.id, ...(name ? { name } : {}) });
    },
    async reissue(id) {
      const invite = find(id);
      if (invite.status === "revoked") throw new SourceError(409, "revoked");
      return issue({ id, ...(invite.name ? { name: invite.name } : {}) });
    },
    async revoke(id) {
      const invite = find(id);
      const person = s.people.find((row) => row.id === id);
      const installs = person?.installs.length ?? 0;
      invite.status = "revoked";
      if (person) Object.assign(person, { revoked: true, tier: "none", installs: [], apps: 0, centsToday: 0 });
      return { installs, failed: 0 };
    },
    async revokeInstall(home, short) {
      const person = s.people.find((row) => row.id === home);
      const at = person?.installs.findIndex((row) => row.short === short) ?? -1;
      if (!person || at < 0) throw new SourceError(404, "not_found");
      person.installs.splice(at, 1);
    },
    ownerCode: async () => ({ code: code(random), expires: Date.now() + 15 * 60_000, account: { id: "owner" } }),
  };
}
