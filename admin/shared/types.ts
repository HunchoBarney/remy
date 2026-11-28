/** What the dashboard Worker serves its page: counts and ids only, never a token, hash or code (except a code just issued). */

export type Tier = "developer" | "member" | "none";

export interface Session {
  email: string;
  csrf: string;
  demo: boolean;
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
  day: string;
  text: string;
  version?: string;
  build?: string;
  os?: string;
  requests: number;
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
}

export type AuditOutcome = "ok" | "refused" | "failed";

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
