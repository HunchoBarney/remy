/** What the dashboard Worker serves its page: counts and ids only, never a token, hash or code (except a code just issued). */

export type Tier = "developer" | "member" | "none";

export interface Session {
  email: string;
  csrf: string;
  demo: boolean;
  reservationsAvailable: boolean;
}

export interface ReservationDay {
  day: string;
  signups: number;
  yes: number;
  maybe: number;
  no: number;
  medianFairPrice: number | null;
  reserved: number;
  plans: { remy: number; pro: number; max: number };
}

export interface Day {
  /** UTC day, YYYY-MM-DD. */
  day: string;
  ok: number;
  failed: number;
  stopped: number;
  /** Homes that made a request. */
  active: number;
  /** What testers' homes spent, in cents. */
  testerCents: number;
  ownerCents: number;
  feedback: number;
  crashes: number;
}

export interface Overview {
  day: string;
  activeToday: number | null;
  activeWeek: number | null;
  /** Whole-day spend of homes currently on the beta's caps. */
  currentBetaCentsToday: number;
  /** The last 14 UTC days, oldest first. */
  days: Day[];
  latencyMs: { avg: number; p95: number } | null;
  topApps: { app: string; requests: number }[] | null;
  caps: { home: number; all: number };
  /** Metrics this brain doesn't report yet, shown as a dash. */
  missing: string[];
}

export interface Install {
  /** The first 12 hex characters of the install's hash: enough to name it, never enough to use it. */
  short: string;
  at: number;
  lastSeen?: number;
  version?: string;
  /** What it registered as: unset until bind-owner names it or its first hello does. */
  kind?: DeviceKind;
}

export interface Person {
  /** "owner" or the account id. */
  id: string;
  name: string;
  owner: boolean;
  tier: Tier | null;
  revoked: boolean;
  installs: Install[];
  lastSeen?: number;
  centsToday: number;
  centsMonth: number | null;
  /** Connected cloud apps, as a count. */
  apps: number | null;
  requestsWeek: number | null;
  /** A paid plan and how much of it is used (0-100); null on the beta's caps. */
  plan?: { name: Plan | "trial"; percent: number } | null;
  /** Extra allowance given for today, in cents. */
  extraToday?: number;
}

export type InviteStatus = "unused" | "redeemed" | "revoked";

export interface Invite {
  id: string;
  name?: string;
  status: InviteStatus;
  issuedAt: number;
  installs: number;
}

export interface GazeDiagnostics {
  allowed?: boolean;
  buttons?: boolean;
  on?: boolean;
  calibrated?: boolean;
  camera?: string;
  sigma?: [number, number];
  counts?: Record<string, number>;
}

export interface Feedback {
  id: string;
  read?: boolean;
  day: string;
  text: string;
  /** Who sent it. Shown only on this dashboard. */
  person?: string;
  /** The sender's home, which scopes the requests it attached. */
  home?: string;
  version?: string;
  build?: string;
  os?: string;
  requests: number;
  /** The requests the tester attached, whose words this feedback lets the owner see. */
  requestIds?: string[];
  gaze?: GazeDiagnostics;
}

export interface Crash {
  id: string;
  day: string;
  version?: string;
  build?: string;
  os?: string;
  arch?: string;
  bytes: number;
}

export interface Inbox {
  feedback: Feedback[];
  crashes: Crash[];
  /** Crash ids the owner hadn't seen when this was read. */
  newCrashes?: string[];
}

export type AuditOutcome = "started" | "ok" | "refused" | "failed";

export interface AuditEntry {
  id: number;
  at: number;
  actor: string;
  action: string;
  target?: string;
  outcome: AuditOutcome;
  detail?: string;
}

export interface Issued {
  /** Shown once in the page; the dashboard never stores or logs it. */
  code: string;
  account: { id: string; name?: string };
  expires?: number;
}

export type Outcome = "ok" | "failed" | "stopped";

/** One step of a request: the tool it called, where, how long it took and how it ended. Never its arguments. */
export interface Step {
  tool: string;
  app?: string;
  ms: number;
  ok: boolean;
  /** The error class, such as "element_not_found" or "timeout"; never the message text. */
  error?: string;
}

export interface RequestRow {
  id: string;
  at: number;
  home: string;
  person: string;
  app: string;
  outcome: Outcome;
  /** Why it failed or stopped: the failing step's error class, or "user_stopped". */
  reason?: string;
  ms: number;
  cents: number;
  steps: number;
  /** The tester attached it to feedback, so its words may be shown. */
  attached: boolean;
}

export interface RequestDetail extends RequestRow {
  stepList: Step[];
  /** Only when the tester attached this request to feedback. */
  text?: string;
  feedbackId?: string;
}

export interface FailureGroup {
  app: string;
  reason: string;
  /** The last 7 UTC days, oldest first. */
  days: number[];
  total: number;
  /** The same 7 days a week earlier. */
  prior: number;
}

export interface Attention {
  /** Failed and stopped requests since yesterday (UTC), by app and reason, most first. */
  failures: { app: string; reason: string; outcome: Outcome; count: number }[];
  /** Current beta testers at or past their cap, using the whole day's spend. */
  capped: { id: string; name: string; cents: number; cap: number }[];
  /** Crash reports since the owner last opened the inbox. */
  newCrashes: number;
  unreadFeedback: number;
  /** Devices that took over a sign-in since yesterday (UTC) and are still signed in. */
  relinks: { home: string; name: string; to: string; at: number }[];
  missing: string[];
}

export interface Journey {
  invited: number;
  installed?: number;
  onboarded?: number;
  firstRequest?: number;
  day2?: boolean;
  day7?: boolean;
}

export interface Funnel {
  stages: { key: keyof Journey; label: string; count: number; of: number }[];
  people: ({ id: string; name: string } & Journey)[];
}

export interface LiveRun {
  id: string;
  person: string;
  home: string;
  app: string;
  startedAt: number;
}

export interface System {
  brain: string | null;
  keys: string | null;
  /** Everything spent today against jarvis-keys' global pool, in cents. */
  poolCents: number | null;
  poolCap: number | null;
}

export type Plan = "standard" | "pro" | "max";

export interface PlanSync {
  installs: number;
  failed: number;
}

/** What a device registers as with the brain (docs/node-protocol.md). */
export type DeviceKind = "mac" | "windows" | "ios" | "tv";

/** A device's approval key (KAR-286): it signs the device's approvals once the owner trusts it with his passkey. */
export interface ApprovalKey {
  /** The install's first 12 hex characters. */
  short: string;
  home: string;
  /** What the device itself shows, like B663-H6XU-75BU-64RN, for the owner to compare before trusting it. */
  fingerprint: string;
  /** The SHA-256 of its public key: what the owner's passkey signs over. */
  keySha256: string;
  trusted: boolean;
  at: number;
  kind?: DeviceKind;
  name?: string;
}

/** A passkey the brain accepts when the owner trusts an approval key. */
export interface ApprovalPasskey {
  credential: string;
  transports: string[];
  at: number;
}

export interface Approvals {
  keys: ApprovalKey[];
  passkeys: ApprovalPasskey[];
}

/** A device that took over another's sign-in (KAR-286 self re-link), as install prefixes. */
export interface Relink {
  /** The install it replaced, retired for good. */
  from: string;
  to: string;
  /** Whether the new install is still signed in to the home. */
  bound: boolean;
  home: string;
  /** When the sign-in moved. */
  at: number;
}
