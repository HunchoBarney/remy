import type { ApprovalKey, Approvals, Crash, Day, DeviceKind, FailureGroup, Feedback, Funnel, GazeDiagnostics, Inbox, Invite, Issued, LiveRun, Outcome, Overview, Person, RequestDetail, Step } from "../shared/types.ts";
import { funnelOf } from "./insights.ts";
import { MAX_EXTRA_CENTS, type Source, SourceError } from "./source.ts";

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

/** Why requests in each app fail or stop, and how often each reason comes up. Spotify's is getting worse this week, Safari's better. */
const REASONS: Record<string, [string, Outcome, (day: number) => number][]> = {
  Safari: [["element_not_found", "failed", (d) => 8 - d * 0.95], ["page_timeout", "failed", () => 1.2]],
  Mail: [["confirm_declined", "stopped", () => 2], ["send_failed", "failed", () => 0.6]],
  Calendar: [["permission_denied", "failed", () => 1.2], ["event_conflict", "stopped", () => 0.8]],
  Spotify: [["track_not_found", "failed", (d) => 0.3 + Math.max(d, 0) * 1.1], ["user_stopped", "stopped", () => 0.5]],
  Messages: [["contact_ambiguous", "failed", () => 1.4], ["user_stopped", "stopped", () => 0.6]],
  Notes: [["user_stopped", "stopped", () => 0.4]],
  Finder: [["file_not_found", "failed", () => 0.7]],
  Slack: [["auth_expired", "failed", () => 0.9]],
};
const TOOLS: Record<string, string[]> = {
  Safari: ["open_app", "read_screen", "click", "type_text", "read_screen", "click"],
  Mail: ["mail.search", "mail.read", "draft_reply", "confirm", "mail.send"],
  Calendar: ["calendar.list", "calendar.create", "calendar.read_back"],
  Spotify: ["spotify.search", "spotify.play"],
  Messages: ["contacts.find", "messages.draft", "confirm", "messages.send"],
  Notes: ["open_app", "type_text"],
  Finder: ["finder.search", "open_file"],
  Slack: ["slack.search", "slack.post"],
};
const ATTACHED: Record<number, { app: string; reason: string; text: string }> = {
  1: { app: "Spotify", reason: "track_not_found", text: "play my focus playlist" },
  4: { app: "Messages", reason: "contact_ambiguous", text: "text Sam that I'm running ten minutes late and press send" },
};

interface State {
  now: number;
  people: Person[];
  invites: Invite[];
  days: Day[];
  inbox: Inbox;
  requests: RequestDetail[];
  journeys: Map<string, Funnel["people"][number]>;
  approvals: Approvals;
  relinks: { from: string; to: string; home: string; at: number }[];
  serial: () => number;
}

function pickWeighted<T>(random: () => number, items: [T, number][]): T {
  const total = items.reduce((sum, [, weight]) => sum + Math.max(weight, 0), 0);
  let at = random() * total;
  for (const [item, weight] of items) if ((at -= Math.max(weight, 0)) <= 0) return item;
  return items[0][0];
}

/** Every request behind the day counts: who, which app, its steps, and why the failed and stopped ones ended. */
function requestsFor(random: () => number, now: number, days: Day[], testers: Person[]): RequestDetail[] {
  const rows: RequestDetail[] = [];
  const startOfToday = Math.floor(now / DAY_MS) * DAY_MS;
  days.forEach((day, i) => {
    const dayStart = startOfToday - (13 - i) * DAY_MS;
    const span = i === 13 ? Math.max(now - dayStart, 60_000) : DAY_MS;
    const want: Outcome[] = [...Array(day.ok).fill("ok"), ...Array(day.failed).fill("failed"), ...Array(day.stopped).fill("stopped")];
    for (const outcome of want) {
      let app = pickWeighted(random, APPS.map(([name, share]) => [name, share] as [string, number]));
      let reason: string | undefined;
      if (outcome !== "ok") {
        const options = Object.entries(REASONS).flatMap(([name, list]) => list.filter((row) => row[1] === outcome).map((row) => [[name, row[0]], row[2](i - 6)] as [[string, string], number]));
        [app, reason] = pickWeighted(random, options);
      }
      const person = pickWeighted(random, testers.map((tester, n) => [tester, 9 - n] as [Person, number]));
      const tools = TOOLS[app];
      const failAt = outcome === "ok" ? -1 : Math.min(tools.length - 1, Math.floor(random() * tools.length));
      const stepList: Step[] = tools.slice(0, failAt === -1 ? tools.length : failAt + 1).map((tool, n) => ({
        tool, app, ms: Math.round(180 + random() * (tool.includes("read") ? 1400 : 700)), ok: n !== failAt,
        ...(n === failAt && outcome === "failed" ? { error: reason } : {}),
      }));
      rows.push({
        id: `req_${Math.floor(random() * 2 ** 40).toString(36)}${rows.length.toString(36)}`, at: Math.round(dayStart + random() * span), home: person.id, person: person.name,
        app, outcome, ...(reason ? { reason } : {}), ms: stepList.reduce((sum, step) => sum + step.ms, 0) + 400, cents: Math.round(2 + random() * 9),
        steps: stepList.length, attached: false, stepList,
      });
    }
  });
  return rows.sort((a, b) => b.at - a.at);
}

let state: State | undefined;

/** Sample approval keys: the owner's first device trusted, his second waiting for him, and one tester's trusted. */
function demoApprovals(people: Person[], now: number): Approvals {
  const owner = people.find((person) => person.owner)!;
  const tester = people.find((person) => !person.owner)!;
  const key = (home: string, short: string, fingerprint: string, trusted: boolean, kind: DeviceKind, name: string, at: number): ApprovalKey =>
    ({ short, home, fingerprint, keySha256: fingerprint.replaceAll("-", "").toLowerCase().padEnd(64, "0"), trusted, at, kind, name });
  return {
    keys: [
      key(owner.id, owner.installs[0].short, "R3TW-9HQA-2MXC-7PLE", true, "mac", "Karanvir's MacBook Pro", now - 6 * DAY_MS),
      key(owner.id, owner.installs[1].short, "B663-H6XU-75BU-64RN", false, "windows", "Karanvir's PC", now - 25 * 60_000),
      key(tester.id, tester.installs[0].short, "PZ8C-4LNE-Q2VD-8KTA", true, "mac", "MacBook Air", now - 9 * DAY_MS),
    ],
    passkeys: [],
  };
}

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
      installs: [{ short: hex(random, 12), at: now - 20 * DAY_MS, lastSeen: now - 4 * 60_000, version: "0.9.3", kind: "mac" }, { short: hex(random, 12), at: now - 6 * DAY_MS, lastSeen: now - 30 * HOUR, version: "0.9.3", kind: "windows" }],
      lastSeen: now - 4 * 60_000, centsToday: days[13].ownerCents, centsMonth: days.reduce((sum, day) => sum + day.ownerCents, 0) + 1840, apps: 5, requestsWeek: 212,
    },
    ...TESTERS.map(([name, use], i): Person => {
      const today = Math.round(use * (120 + random() * 80));
      const seen = now - (use > 0.4 ? random() * 3 * HOUR : (1 + random() * 5) * DAY_MS);
      return {
        id: `acct_${hex(random, 20)}`, name, owner: false, tier: "member", revoked: false,
        installs: [{ short: hex(random, 12), at: now - (12 - i) * DAY_MS, lastSeen: seen, version: i % 3 ? "0.9.3" : "0.9.2", kind: "mac" }],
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
  const senders = people.filter((person) => !person.owner);
  const feedback: Feedback[] = FEEDBACK.map((text, i) => ({
    id: crypto.randomUUID(), person: senders[i % senders.length].name, day: utcDay(now - Math.floor(i * 1.6) * DAY_MS), text, version: "0.9.3", build: String(412 - i), os: "macOS 26.1", requests: 0,
    ...(GAZE[i] ? { gaze: GAZE[i] } : {}),
  }));
  const crashes: Crash[] = days.flatMap((day) => (day.crashes ? [{ id: crypto.randomUUID(), day: day.day, version: "0.9.2", build: "398", os: "macOS 26.1", arch: "arm64", bytes: 48_000 + Math.round(random() * 90_000) }] : [])).reverse();
  const testers = people.filter((person) => !person.owner);
  testers[1].centsToday = 200;
  const requests = requestsFor(random, now, days, testers);
  for (const [index, { app, reason, text }] of Object.entries(ATTACHED)) {
    const row = requests.find((request) => request.app === app && request.reason === reason && !request.attached);
    if (!row) continue;
    Object.assign(row, { attached: true, text, feedbackId: feedback[Number(index)].id });
    Object.assign(feedback[Number(index)], { requests: 1, requestIds: [row.id], person: row.person, home: row.home });
  }
  const journeys = new Map<string, Funnel["people"][number]>();
  for (const invite of invites) {
    if (invite.status === "revoked") continue;
    const person = people.find((row) => row.id === invite.id);
    const installed = person?.installs[0]?.at;
    const first = installed ? requests.filter((row) => row.home === invite.id).at(-1)?.at : undefined;
    const use = TESTERS.find(([name]) => name === invite.name)?.[1] ?? 0;
    journeys.set(invite.id, {
      id: invite.id, name: invite.name ?? "Unnamed", invited: invite.issuedAt,
      ...(installed ? { installed } : {}),
      ...(installed && person && person.name !== "Chris Nakamura" ? { onboarded: installed + 40 * 60_000 } : {}),
      ...(first ? { firstRequest: first } : {}),
      ...(first && now - first > DAY_MS ? { day2: use > 0.2 } : {}),
      ...(first && now - first > 7 * DAY_MS ? { day7: use > 0.4 } : {}),
    });
  }
  let id = 0;
  return { now, people, invites, days, inbox: { feedback, crashes }, requests, journeys, approvals: demoApprovals(people, now),
    relinks: [
      { from: hex(random, 12), to: people[2].installs[0].short, home: people[2].id, at: now - 5 * HOUR },
      { from: hex(random, 12), to: hex(random, 12), home: people[4].id, at: now - 9 * DAY_MS },
    ],
    serial: () => ++id };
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
        currentBetaCentsToday: s.people.filter((person) => !person.owner && !person.plan).reduce((total, person) => total + person.centsToday, 0),
        activeWeek: s.people.filter((person) => !person.owner && !person.revoked && (person.lastSeen ?? 0) > now - 7 * DAY_MS).length,
        latencyMs: { avg: 2380, p95: 6900 },
        topApps: APPS.map(([app, share]) => ({ app, requests: Math.round(share * week.reduce((sum, day) => sum + day.ok + day.failed + day.stopped, 0) / 100) })),
        caps: { home: 200, all: 2500 }, missing: [],
      };
    },
    async people() {
      const unused = new Set(s.invites.filter((invite) => invite.status === "unused").map((invite) => invite.id));
      return s.people.filter((person) => !unused.has(person.id));
    },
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
      invite.status = "unused";
      invite.installs = 0;
      const person = s.people.find((row) => row.id === id);
      if (person) person.installs = [];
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
    bindOwner: async () => {},
    approvals: async () => s.approvals,
    relinks: async (home) => s.relinks.filter((row) => !home || row.home === home)
      .map((row) => ({ ...row, bound: s.people.some((person) => person.id === row.home && person.installs.some((install) => install.short === row.to)) })),
    passkeyChallenge: async () => {
      const nonce = hex(random, 32);
      return { nonce, challenge: nonce, endorse: s.approvals.passkeys.length > 0 };
    },
    async addPasskey(added) {
      s.approvals.passkeys.push({ credential: added.credential, transports: added.transports, at: Date.now() });
    },
    removeChallenge: async () => {
      const nonce = hex(random, 32);
      return { nonce, challenge: nonce };
    },
    async removePasskey(credential) {
      s.approvals.passkeys = s.approvals.passkeys.filter((row) => row.credential !== credential);
    },
    async trustChallenge(short) {
      const key = s.approvals.keys.find((row) => row.home === "owner" && row.short === short && !row.trusted);
      if (!key) throw new SourceError(404, "no_pending_key");
      if (!s.approvals.passkeys.length) throw new SourceError(409, "no_passkey");
      const nonce = hex(random, 32);
      return { nonce, challenge: nonce, keySha256: key.keySha256, fingerprint: key.fingerprint };
    },
    async trust(short) {
      const key = s.approvals.keys.find((row) => row.home === "owner" && row.short === short && !row.trusted);
      if (!key) throw new SourceError(404, "no_pending_key");
      key.trusted = true;
      return { fingerprint: key.fingerprint };
    },
    ownerCode: async () => ({ code: code(random), expires: Date.now() + 15 * 60_000, account: { id: "owner" } }),

    async requests(filter) {
      return s.requests.filter((row) =>
        (!filter.outcome || (filter.outcome === "problems" ? row.outcome !== "ok" : row.outcome === filter.outcome))
        && (!filter.app || row.app === filter.app) && (!filter.reason || row.reason === filter.reason)
        && (!filter.home || row.home === filter.home) && (!filter.since || row.at >= filter.since))
        .slice(0, 200).map(({ stepList: _, text: __, feedbackId: ___, ...row }) => row);
    },
    async request(id, home) {
      const row = s.requests.find((request) => request.id === id && (!home || request.home === home));
      if (!row) throw new SourceError(404, "not_found");
      return row;
    },
    async failures() {
      const start = Math.floor(now / DAY_MS) * DAY_MS - 13 * DAY_MS;
      const groups = new Map<string, FailureGroup>();
      for (const row of s.requests) {
        if (row.outcome === "ok" || !row.reason) continue;
        const index = Math.floor((row.at - start) / DAY_MS);
        const key = `${row.app}|${row.reason}`;
        const group = groups.get(key) ?? { app: row.app, reason: row.reason, days: Array(7).fill(0), total: 0, prior: 0 };
        if (index >= 7) (group.days[index - 7]++, group.total++);
        else group.prior++;
        groups.set(key, group);
      }
      return [...groups.values()].filter((group) => group.total || group.prior).sort((a, b) => b.total - a.total);
    },
    async funnel() {
      return funnelOf([...s.journeys.values()]);
    },
    async live(): Promise<LiveRun[]> {
      const [maya, dev] = s.people.filter((person) => !person.owner && !person.revoked);
      return [
        ...(maya ? [{ id: "run_live_1", person: maya.name, home: maya.id, app: "Safari", startedAt: now - 42_000 }] : []),
        ...(dev ? [{ id: "run_live_2", person: dev.name, home: dev.id, app: "Mail", startedAt: now - 3 * 60_000 }] : []),
      ];
    },
    async system() {
      const today = s.days[13];
      return { brain: "a57cccc", keys: "4f0ed540", poolCents: today.testerCents + today.ownerCents, poolCap: 2000 };
    },
    async allowance(home, cents) {
      const person = s.people.find((row) => row.id === home && !row.owner);
      if (!person) throw new SourceError(404, "not_found");
      const extraToday = (person.extraToday ?? 0) + cents;
      if (extraToday > MAX_EXTRA_CENTS) throw new SourceError(409, "allowance_max");
      person.extraToday = extraToday;
      return { extraToday };
    },
    async setPlan(account, plan) {
      const person = s.people.find((row) => row.id === account);
      if (!person) throw new SourceError(404, "not_found");
      person.plan = plan ? { name: plan, percent: Math.round(random() * 60) } : null;
      return { installs: person.installs.length, failed: 0 };
    },
  };
}
