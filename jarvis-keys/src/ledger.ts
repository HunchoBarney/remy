import { ACCOUNT_ID, billingSnapshot, type BetaGrant, type BillingRecord, type StoredBilling } from "./billing-state.ts";
import { MEMBER_PLANS, type MemberPlan } from "./config.ts";

export type PcJoinCommand = "activate" | "cancel" | "status" | "withdraw" | "confirm";
export type PcJoinOutcome = "applied" | "confirmed" | "confirmed_revoked" | "revoked" | "expired" | "refused" | "pending" | "superseded";
export type PcJoinInput = {
  join: string;
  applicant: string;
  issuer: string;
  home: string;
  expires: number;
  grant: { kind: "owner" } | { kind: "member"; plan?: MemberPlan; trialEndsAt?: number } | { kind: "billing" };
};

const PC_JOIN_ID = /^pcj_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PC_JOIN_HASH = /^[0-9a-f]{64}$/;

export type Route = "live" | "responses" | "jev";

export interface Limits {
  perMinute: Record<Route, number>;
  /** Responses calls running at once, per install and across the service. */
  inFlight: { perInstall: number; global: number };
  /**
   * The owner's own (see `isOwner`): Responses calls a minute and at once for
   * each of his installs, in place of everyone's, and what his home may
   * spend in a UTC month, metered Live included, before new work is refused;
   * no cap without one. One left out is everyone's. A Worker on a version
   * before this sends none.
   */
  owner?: {
    responsesPerMinute?: number; inFlight?: number; monthlyCents?: number;
    admission?: { monthlyCents: number; jevCallCents?: number };
  };
  /** Estimated spend per install per UTC day, except `member` and `developer` installs. */
  installDailyCents: number;
  /**
   * A `member` install's daily and monthly spend caps by its plan, and under
   * `none` for one on no plan; `developer` has no per-install cap.
   */
  memberCaps: Record<string, { dailyCents: number; monthlyCents: number }>;
  /** The whole service's daily spend ceiling, which every install's spend counts toward. */
  globalDailyCents: number;
  /**
   * The share of `globalDailyCents` installs on no assigned tier may spend a
   * day, so they can't drain what paid and developer accounts rely on.
   */
  anonymousDailyCents: number;
  /** New devices per network per day before the accounts signed in there add to it. */
  registrationsPerIPPerDay: number;
  /** The most the accounts signed in on a network can raise its daily allowance to. */
  registrationsPerNetworkMax: number;
  registrationsPerDevicePerDay: number;
  newDevicesPerAccountPerDay: number;
  registrationsPerDay: number;
}

export interface Denial {
  status: number;
  code: string;
  message: string;
  retryAfter?: number;
  /** The install is the owner's, so `Limits.owner` holds for it. */
  owner?: true;
  /** How much of the owner's monthly cap is used. */
  monthPercent?: number;
}

export type SqlValue = string | number | null;

/** An operator alert: the day's global spend or the owner's month near or at its cap, or failing Stripe webhooks. */
export interface Alert {
  kind: "global_warning" | "global_cap" | "webhook_failures" | "owner_warning" | "owner_cap";
  day: string;
  globalCents: number;
  globalDailyCents: number;
  webhookFailures: number;
  /** The owner's month, on his two alerts. */
  owner?: { cents: number; monthlyCents: number };
}

export interface Sql {
  all<Row = Record<string, SqlValue>>(query: string, ...params: SqlValue[]): Row[];
}

export interface Usage {
  day: string;
  paused: boolean;
  installs: number;
  revoked: number;
  globalCents: number;
  /** Today's spend by installs in the anonymous pool, which `anonymousDailyCents` caps. */
  anonymousCents: number;
  top: { installID: string; cents: number }[];
  /** What the owner's home spent in each of the last six UTC months with any spend, metered Live included, newest first. */
  ownerMonths: { month: string; cents: number }[];
  /** Today's busiest registration counters: `register:ip:<hashed network>`, `register:device:<hashed id>`, `register:account:<id>` and `register:all`. */
  registrations: { key: string; count: number }[];
}

export interface Tier {
  liveMinutes: number | null;
  tasks: number | null;
  priceUSD: number;
}

export interface Plans {
  tiers: Record<string, Tier>;
  defaultTier: string;
  /**
   * Live minutes a month for each plan a `member` install can be on;
   * `standard`'s for one on no plan, and `trial`'s for the whole trial.
   */
  memberLiveMinutes: Record<string, number>;
  /** What one "Add more this month" top-up adds for its UTC month, and how many an install can have a month. */
  topup: { liveMinutes: number; backstopCents: number; maxPerMonth: number };
  /** How long a trial lasts when the brain doesn't set its end. */
  trialDays: number;
}

export interface LiveStatus {
  tier: string;
  period: string;
  periodEnds: string;
  liveSeconds: number;
  liveSecondsLimit: number | null;
  tasksLimit: number | null;
  capped: boolean;
}

interface BudgetSubject {
  key: string;
  holder: string;
  account?: string;
  tier?: string;
  plan?: string;
  trialEnded?: boolean;
  billingManaged?: boolean;
  trial?: { startedAt: number; endsAt: number; baseSeconds: number; baseCents: number };
}

export interface BudgetScope extends BudgetSubject {
  own: string;
  anonymous: boolean;
}

/** The owner's: the Brain puts only his installs on `developer`, and never on an account of its own (an invited person's). */
const isOwner = (subject: Pick<BudgetSubject, "tier" | "account">) => subject.tier === "developer" && subject.account === undefined;

interface LiveHold {
  slot: string;
  install_id: string;
  cents: number;
  opened_at: number;
  budget: string | null;
}

interface UnresolvedLive {
  installID: string;
  budget?: BudgetScope;
  observedAt: number;
  recordedAt: number;
  seconds?: number;
  cents?: number;
}

interface Reservation {
  install_id: string;
  admitted_at: number;
  cents: number;
  budget: string;
  generation: number | null;
}

type ReturnedResponse = { idHash: string; returnedAt: number };

/** A person, signed in with Google; installs on any of their Macs link to it. */
export interface Account {
  id: string;
  email: string;
  trialUsed: boolean;
  /** The tier the account gets now; null before any subscription. */
  tier: string | null;
  /** The live subscription's own tier, which a paid invoice restores; null with none. */
  plan: string | null;
  /** When the trial ends or the paid period renews, in ms. */
  endsAt: number | null;
  customer: string | null;
}

export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS installs (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    revoked_at INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS response_comparisons (
    install_id TEXT NOT NULL,
    id_hash TEXT NOT NULL,
    returned_at INTEGER NOT NULL,
    PRIMARY KEY (install_id, id_hash)
  )`,
  "CREATE INDEX IF NOT EXISTS response_comparisons_age ON response_comparisons (returned_at)",
  `CREATE TABLE IF NOT EXISTS response_comparison_generations (
    install_id TEXT PRIMARY KEY,
    generation INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS counters (
    key TEXT PRIMARY KEY,
    bucket INTEGER NOT NULL,
    count INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS spend (
    scope TEXT NOT NULL,
    day TEXT NOT NULL,
    cents REAL NOT NULL,
    PRIMARY KEY (scope, day)
  )`,
  `CREATE TABLE IF NOT EXISTS in_flight (
    id TEXT PRIMARY KEY,
    install_id TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    renewed_at INTEGER
  )`,
  "CREATE INDEX IF NOT EXISTS in_flight_install ON in_flight (install_id)",
  `CREATE TABLE IF NOT EXISTS reservations (
    id TEXT PRIMARY KEY,
    install_id TEXT NOT NULL,
    admitted_at INTEGER NOT NULL,
    cents REAL NOT NULL,
    budget TEXT NOT NULL,
    generation INTEGER
  )`,
  "CREATE INDEX IF NOT EXISTS reservations_age ON reservations (admitted_at)",
  `CREATE TABLE IF NOT EXISTS reservation_reconciliation (
    id TEXT PRIMARY KEY,
    spent_cents REAL NOT NULL,
    recorded_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS owner_days (
    scope TEXT NOT NULL,
    day TEXT NOT NULL,
    PRIMARY KEY (scope, day)
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS owner_work (
    id TEXT PRIMARY KEY,
    began_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS install_tiers (
    install_id TEXT PRIMARY KEY,
    tier TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS install_plans (
    install_id TEXT PRIMARY KEY,
    plan TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS brain_accounts (
    account_id TEXT PRIMARY KEY,
    tier TEXT NOT NULL,
    plan TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS install_brain_accounts (
    install_id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS pc_join_receipts (
    id TEXT PRIMARY KEY,
    identity TEXT NOT NULL,
    outcome TEXT NOT NULL CHECK (outcome IN ('applied', 'revoked'))
  )`,
  `CREATE TABLE IF NOT EXISTS pc_join_grants (
    install_id TEXT PRIMARY KEY,
    join_id TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL CHECK (kind IN ('owner', 'member', 'billing')),
    state TEXT NOT NULL DEFAULT 'unconfirmed' CHECK (state IN ('unconfirmed', 'confirmed', 'revoked'))
  )`,
  `CREATE TABLE IF NOT EXISTS billing_customers (
    account_id TEXT PRIMARY KEY,
    customer TEXT NOT NULL UNIQUE,
    managed INTEGER NOT NULL DEFAULT 0,
    had_grant INTEGER NOT NULL DEFAULT 0,
    prior_grant TEXT CHECK (prior_grant IN ('member', 'developer'))
  )`,
  `CREATE TABLE IF NOT EXISTS billing_subscriptions (
    account_id TEXT PRIMARY KEY,
    record TEXT NOT NULL,
    as_of INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS billing_snapshot_versions (
    account_id TEXT PRIMARY KEY,
    snapshot TEXT NOT NULL,
    revision INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS billing_events (id TEXT PRIMARY KEY)`,
  `CREATE TABLE IF NOT EXISTS billing_trial_sources (
    account_id TEXT PRIMARY KEY,
    subscription TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS install_trials (
    install_id TEXT PRIMARY KEY,
    started_at INTEGER NOT NULL,
    ends_at INTEGER NOT NULL,
    base_seconds REAL NOT NULL,
    base_cents REAL NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS install_topups (
    install_id TEXT NOT NULL,
    purchase_id TEXT NOT NULL,
    period TEXT NOT NULL,
    PRIMARY KEY (install_id, purchase_id)
  )`,
  `CREATE TABLE IF NOT EXISTS live_usage (
    install_id TEXT NOT NULL,
    period TEXT NOT NULL,
    seconds REAL NOT NULL,
    PRIMARY KEY (install_id, period)
  )`,
  `CREATE TABLE IF NOT EXISTS live_sessions (
    session_id TEXT PRIMARY KEY,
    seconds REAL NOT NULL,
    cents REAL NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    tier TEXT,
    trial_used INTEGER NOT NULL DEFAULT 0,
    plan TEXT,
    ends_at INTEGER,
    stripe_customer TEXT UNIQUE,
    billing_at INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS install_accounts (
    install_id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS install_devices (
    install_id TEXT PRIMARY KEY,
    device TEXT NOT NULL
  )`,
  "CREATE INDEX IF NOT EXISTS install_devices_device ON install_devices (device)",
  `CREATE TABLE IF NOT EXISTS install_networks (
    install_id TEXT PRIMARY KEY,
    network TEXT NOT NULL
  )`,
  "CREATE INDEX IF NOT EXISTS install_networks_network ON install_networks (network)",
  `CREATE TABLE IF NOT EXISTS live_open (
    slot TEXT PRIMARY KEY,
    install_id TEXT NOT NULL,
    session_id TEXT,
    cents REAL NOT NULL,
    opened_at INTEGER NOT NULL,
    budget TEXT
  )`,
  "CREATE INDEX IF NOT EXISTS live_open_session ON live_open (session_id)",
  `CREATE TABLE IF NOT EXISTS unresolved_live (
    session_id TEXT PRIMARY KEY,
    install_id TEXT NOT NULL,
    budget TEXT,
    observed_at INTEGER NOT NULL,
    recorded_at INTEGER NOT NULL,
    seconds REAL NOT NULL,
    cents REAL NOT NULL
  )`,
];

const DAY = 86_400_000;
const MINUTE = 60_000;
const COMPARISON_EXPIRY = 60 * MINUTE;
const COMPARISON_LIMIT = 64;
/** How long a call holds its in-flight slot after it was last renewed when its settlement never arrives; its reserve stays charged. */
const IN_FLIGHT_LEASE = 75_000;
/** The same for a call from a Worker that doesn't renew, counted from its start. */
const IN_FLIGHT_EXPIRY = 10 * MINUTE;
const RESERVATION_EXPIRY = 7 * DAY;

export const PAUSED: Denial = {
  status: 503,
  code: "paused",
  message: "Remy's service is paused by its owner.",
  retryAfter: 300,
};

export const SIGN_IN_REQUIRED: Denial = {
  status: 401,
  code: "sign_in_required",
  message: "Sign in to Remy to use its voice and AI.",
};

/** A signed-in account with no plan or tier yet: its access is pending, not refused for a limit. */
export const NOT_ADMITTED: Denial = {
  status: 403,
  code: "not_admitted",
  message: "Your Remy access is pending.",
};

/** A brain install whose trial has ended: it gets no hosted AI until the brain puts it on a plan. */
export const TRIAL_ENDED: Denial = {
  status: 403,
  code: "trial_ended",
  message: "Your Remy trial has ended.",
};

/** The longest a trial can run from its start, however the brain moves its end. */
export const MAX_TRIAL_MS = 31 * DAY;

const NETWORK_LIMITED = "Too many new Macs were set up on this network today. Sign in to continue, or try again tomorrow.";

/** The spend scope that books the anonymous pool's daily spend beside each install's own and the global one. */
const ANONYMOUS_POOL = "pool:anonymous";
/** How long after it began the owner's work may go on past his monthly cap. */
const OWNER_WORK_MS = DAY;

const untilTomorrow = (now: number) => Math.ceil((DAY - (now % DAY)) / 1000);
const untilNextMonth = (now: number) => {
  const date = new Date(now);
  return Math.ceil((Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1) - now) / 1000);
};
const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10);
/** The metering period: the UTC calendar month, such as "2026-11". */
export const utcPeriod = (now: number) => new Date(now).toISOString().slice(0, 7);
const periodEnds = (now: number) => {
  const date = new Date(now);
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1)).toISOString();
};

/**
 * The service's state: installs, per-minute counters, daily spend, tiers,
 * monthly Live usage and the kill switch. Every method is synchronous, so
 * inside one Durable Object each call is atomic and two requests can't both
 * take the last slot.
 */
export class Ledger {
  constructor(
    private readonly sql: Sql, private readonly plans: Plans, private readonly billingEnabled = false,
    private readonly betaFallbackUntil: number | null = null,
  ) {
    for (const statement of SCHEMA) sql.all(statement);
    if (!sql.all<{ name: string }>("PRAGMA table_info(live_open)").some((column) => column.name === "budget")) {
      sql.all("ALTER TABLE live_open ADD COLUMN budget TEXT");
    }
    if (!sql.all<{ name: string }>("PRAGMA table_info(in_flight)").some((column) => column.name === "renewed_at")) {
      sql.all("ALTER TABLE in_flight ADD COLUMN renewed_at INTEGER");
    }
    this.markOwnerDays();
  }

  /**
   * Registers an anonymous install. A Mac the service has seen before
   * (`deviceKey`, the hash of the app's random device id) doesn't count
   * against its network, so a rebuilt or reinstalled app registers again
   * freely, and it shares that Mac's usage. A new Mac counts against its
   * network's allowance: `registrationsPerIPPerDay`, plus one for each
   * account signed in on an install from that network, up to
   * `registrationsPerNetworkMax`. Every registration counts against the
   * device's and the global daily limit.
   */
  register(input: {
    installID: string; tokenHash: string; ipKey: string; deviceKey?: string; limits: Limits; now: number;
  }): Denial | null {
    const { ipKey, deviceKey, limits, now } = input;
    if (this.paused()) return PAUSED;
    const known = deviceKey !== undefined
      && this.sql.all("SELECT install_id FROM install_devices WHERE device = ? LIMIT 1", deviceKey).length > 0;
    const denial = this.admitRegistration(now, [
      ...(known ? [] : [{ key: `register:ip:${ipKey}`, limit: this.networkAllowance(ipKey, limits), message: NETWORK_LIMITED }]),
    ], deviceKey, limits);
    if (denial) return denial;
    this.addInstall(input);
    return null;
  }

  /**
   * Registers an install already signed in to `accountID`, for a Mac whose
   * network is out of new installs: it counts against the account's new
   * devices for the day instead of the network.
   */
  registerSignedIn(input: {
    installID: string; tokenHash: string; ipKey: string; deviceKey: string; accountID: string; email: string;
    limits: Limits; now: number;
  }): Denial | null {
    const { accountID, deviceKey, limits, now } = input;
    if (this.paused()) return PAUSED;
    const denial = this.admitRegistration(now, [{
      key: `register:account:${accountID}`, limit: limits.newDevicesPerAccountPerDay,
      message: "This Google account set up too many Macs today. Try again tomorrow.",
    }], deviceKey, limits);
    if (denial) return denial;
    this.addInstall(input);
    this.linkAccount(input);
    return null;
  }

  /** Counts a registration against `checks`, the device's and the global limit, or refuses without counting any. */
  private admitRegistration(
    now: number, checks: { key: string; limit: number; message: string }[], deviceKey: string | undefined, limits: Limits,
  ): Denial | null {
    const day = Math.floor(now / DAY);
    const all = [
      ...checks,
      ...(deviceKey === undefined ? [] : [{
        key: `register:device:${deviceKey}`, limit: limits.registrationsPerDevicePerDay,
        message: "This Mac registered with Remy's service too many times today. Try again tomorrow.",
      }]),
      { key: "register:all", limit: limits.registrationsPerDay, message: "Remy can't set up new Macs right now. Try again tomorrow." },
    ];
    const over = all.find((check) => this.count(check.key, day) >= check.limit);
    if (over) return { status: 429, code: "registration_limited", message: over.message, retryAfter: untilTomorrow(now) };
    for (const check of all) this.hit(check.key, day, check.limit);
    return null;
  }

  /**
   * A network's new devices a day: the base plus one per account signed in
   * on an install from it, up to the maximum. One account signed in on many
   * installs counts once, so it can't ratchet the allowance up alone.
   */
  private networkAllowance(ipKey: string, limits: Limits): number {
    const signedIn = this.sql.all<{ count: number }>(
      `SELECT COUNT(DISTINCT a.account_id) AS count FROM install_networks n JOIN install_accounts a ON a.install_id = n.install_id
       WHERE n.network = ?`, ipKey)[0]?.count ?? 0;
    return Math.max(limits.registrationsPerIPPerDay, Math.min(limits.registrationsPerIPPerDay + signedIn, limits.registrationsPerNetworkMax));
  }

  private addInstall(input: { installID: string; tokenHash: string; ipKey: string; deviceKey?: string; now: number }): void {
    this.sql.all("INSERT INTO installs (id, token_hash, created_at) VALUES (?, ?, ?)", input.installID, input.tokenHash, input.now);
    this.sql.all("INSERT INTO install_networks (install_id, network) VALUES (?, ?)", input.installID, input.ipKey);
    if (input.deviceKey !== undefined) {
      this.sql.all("INSERT INTO install_devices (install_id, device) VALUES (?, ?)", input.installID, input.deviceKey);
    }
  }

  /**
   * Checks the kill switch, the install, that it's signed in to an account
   * or on the brain's `member` or `developer` tier (any other install gets
   * 401 `sign_in_required`, KAR-213), that a signed-in account has a plan or
   * tier of its own (else 403 `not_admitted`), its budget and its rate
   * and its account's rate, then charges `reserveCents` at once, so requests in
   * flight together can't spend past a cap. The caller settles the
   * difference with `charge`. A `live` request (metered Live) is bounded by
   * the tier's monthly minutes, so it skips the install's daily cap and its
   * spend is booked apart from it; the global cap still applies. An install
   * in the anonymous pool (see `pool`) must also fit `anonymousDailyCents`.
   * A `member` install's daily cap is its plan's `memberCaps` (`none` with no
   * plan), and its month's spend, Live included, must fit that plan's monthly
   * cap raised by the month's top-ups; on a `trial` the monthly cap counts
   * the spend since the trial started instead; a `developer`
   * install has no per-install cap, only the global one and, for the owner,
   * the month's in `limits.owner`, which also has his Responses limits. Past
   * the month's cap a Responses call still runs when its `work` began under
   * the cap within OWNER_WORK_MS.
   * A call admitted with an `inFlight` id also takes one of the install's
   * and the service's in-flight slots until it settles or the slot
   * expires; the reservation remains independent of the slot. With
   * `renews` the caller keeps the slot by calling `renew` while it runs.
   * A metered Live session also takes `slot`: it's refused while the
   * install has `perInstall` sessions open or the service `global`, and
   * otherwise the reserve stays held on the slot until the session's first
   * usage report. Slots opened a day ago or more no longer count.
   */
  admit(input: {
    tokenHash: string; route: Route; reserveCents: number; limits: Limits; now: number; live?: boolean; inFlight?: string; renews?: boolean; work?: string;
    slot?: { id: string; perInstall: number; global: number };
    comparisonHash?: string; reservationID?: string;
  }): { installID: string; budget: BudgetScope; comparisonGeneration?: number; owner?: true; monthPercent?: number } | Denial {
    const { route, reserveCents, limits, now, live = false, inFlight, slot } = input;
    const access = this.hostedSubject(input);
    if ("status" in access) return access;
    const { installID, googleAccount, subject } = access;
    const { tier, plan, trial, holder, account: accountScope } = subject;
    const owner = isOwner(subject);
    const admission = owner ? limits.owner?.admission : undefined;
    if (admission !== undefined) {
      const { monthlyCents, jevCallCents } = admission;
      const unbounded = { status: 403, code: "owner_cost_unbounded", message: "This call has no confirmed cost within the monthly limit." };
      if (route !== "jev" || live || slot || inFlight !== undefined || !input.reservationID?.trim()
        || jevCallCents === undefined || !(jevCallCents > 0) || !Number.isSafeInteger(jevCallCents * 2)
        || reserveCents !== jevCallCents || !Number.isSafeInteger(monthlyCents) || monthlyCents < 0
        || !Number.isSafeInteger(monthlyCents * 2)) return unbounded;
      const committed = this.ownerCommitted(now, this.spendScope(installID));
      if (committed === undefined) return unbounded;
      if (committed > monthlyCents - jevCallCents) {
        return {
          status: 429, code: "owner_admission_limit", message: "This call would exceed the monthly admission limit.",
          retryAfter: untilNextMonth(now),
        };
      }
    }
    const whose = owner ? { owner } : {};
    if (input.comparisonHash !== undefined && !this.sql.all(
      "SELECT 1 FROM response_comparisons WHERE install_id = ? AND id_hash = ? AND returned_at > ?",
      installID, input.comparisonHash, now - COMPARISON_EXPIRY,
    ).length) {
      return { status: 400, code: "comparison_not_owned", message: "This install doesn't own a recent response with that ID." };
    }
    if (slot) {
      for (const hold of this.sql.all<LiveHold & { session_id: string | null }>(
        "SELECT slot, install_id, session_id, cents, opened_at, budget FROM live_open WHERE opened_at <= ?", now - DAY)) {
        if (hold.session_id !== null) {
          const last = this.sql.all<{ updated_at: number; seconds: number; cents: number }>(
            "SELECT updated_at, seconds, cents FROM live_sessions WHERE session_id = ?", hold.session_id)[0];
          this.recordUnresolvedLive(hold.session_id, {
            installID: hold.install_id, budget: hold.budget ? JSON.parse(hold.budget) as BudgetScope : undefined,
            observedAt: last?.updated_at ?? hold.opened_at, recordedAt: now, seconds: last?.seconds, cents: last?.cents,
          });
        }
        if (hold.cents !== 0) this.refundLiveHold(hold);
      }
      this.sql.all("DELETE FROM live_open WHERE opened_at <= ?", now - DAY);
    }
    const day = utcDay(now);
    const overCap = (scope: string, cap: number) => {
      const spent = this.spent(scope, day);
      return spent >= cap || spent + reserveCents > cap;
    };
    const serviceLimit: Denial = {
      status: 503,
      code: "service_daily_limit",
      message: "Remy's service reached its daily limit. It resets at midnight UTC.",
      retryAfter: untilTomorrow(now),
    };
    if (overCap("global", limits.globalDailyCents)) {
      this.hit("global_refusals", Math.floor(now / DAY), Number.MAX_SAFE_INTEGER);
      return serviceLimit;
    }
    const budget = this.budgetScope(installID, subject);
    if (budget.anonymous && overCap(ANONYMOUS_POOL, limits.anonymousDailyCents)) return serviceLimit;
    const { own } = budget;
    const caps = tier === "member" ? limits.memberCaps[plan ?? "none"] ?? limits.memberCaps.none : undefined;
    const scopes = caps && accountScope !== undefined ? [own, accountScope] : [own];
    if (!live && tier !== "developer" && scopes.some((scope) => overCap(scope, caps?.dailyCents ?? limits.installDailyCents))) {
      return {
        status: 429,
        code: "daily_limit",
        message: "This Mac reached today's limit. It resets at midnight UTC.",
        retryAfter: untilTomorrow(now),
      };
    }
    if (caps && this.periodSpend(accountScope ?? own, now, trial) + reserveCents > this.periodCap(holder, caps, now)) {
      if (trial) {
        return {
          status: 429,
          code: "monthly_limit",
          message: "This Mac reached its trial's limit.",
          retryAfter: Math.ceil((trial.endsAt - now) / 1000),
        };
      }
      return {
        status: 429,
        code: "monthly_limit",
        message: "This Mac reached this month's limit. It resets on the 1st, UTC.",
        retryAfter: untilNextMonth(now),
      };
    }
    const cap = owner ? limits.owner?.monthlyCents : undefined;
    const month = cap === undefined ? 0 : this.ownerSpend(now);
    const used = cap === undefined ? {} : { monthPercent: cap > 0 ? Math.floor((100 * month) / cap) : 100 };
    const work = owner && route === "responses" ? input.work : undefined;
    if (cap !== undefined && month >= cap && !(work !== undefined
      && this.sql.all("SELECT 1 FROM owner_work WHERE id = ? AND began_at > ?", work, now - OWNER_WORK_MS).length)) {
      return {
        ...used,
        status: 429,
        code: "owner_monthly_limit",
        message: "Remy reached this month's spending limit. It resets on the 1st, UTC.",
        retryAfter: untilNextMonth(now),
      };
    }
    if (inFlight !== undefined) {
      this.sql.all("DELETE FROM in_flight WHERE renewed_at <= ? OR (renewed_at IS NULL AND started_at <= ?)",
        now - IN_FLIGHT_LEASE, now - IN_FLIGHT_EXPIRY);
      const running = (where = "", ...params: SqlValue[]) =>
        this.sql.all<{ count: number }>(`SELECT COUNT(*) AS count FROM in_flight ${where}`, ...params)[0]?.count ?? 0;
      if (running("WHERE install_id = ?", installID) >= ((owner ? limits.owner?.inFlight : undefined) ?? limits.inFlight.perInstall)) {
        return { ...whose, status: 429, code: "too_many_in_flight", message: "This Mac has too many requests running. Try again in a moment.", retryAfter: 5 };
      }
      if (running() >= limits.inFlight.global) {
        return { ...whose, status: 503, code: "service_busy", message: "Remy's service is busy. Try again shortly.", retryAfter: 5 };
      }
    }
    if (slot) {
      const open = this.sql.all<{ total: number; mine: number }>(
        "SELECT COUNT(*) AS total, COALESCE(SUM(install_id = ?), 0) AS mine FROM live_open", installID)[0];
      if (open.mine >= slot.perInstall) {
        return {
          status: 429,
          code: "live_sessions_limited",
          message: "This Mac has too many Live voice sessions open. End one and try again.",
          retryAfter: 60,
        };
      }
      if (open.total >= slot.global) {
        return {
          status: 503,
          code: "service_busy",
          message: "Remy's Live voice is busy right now. Try again in a moment.",
          retryAfter: 60,
        };
      }
    }
    const minute = Math.floor(now / MINUTE);
    const ownRate = owner && route === "responses" ? limits.owner?.responsesPerMinute : undefined;
    if (!this.hit(`rate:${installID}:${route}`, minute, ownRate ?? limits.perMinute[route])
      || (ownRate === undefined && googleAccount !== undefined && !this.hit(`rate:account:${googleAccount}:${route}`, minute, limits.perMinute[route]))) {
      return {
        ...whose,
        status: 429,
        code: "rate_limited",
        message: "Too many requests. Try again in a moment.",
        retryAfter: Math.ceil((MINUTE - (now % MINUTE)) / 1000),
      };
    }
    if (inFlight !== undefined) {
      this.sql.all("INSERT INTO in_flight (id, install_id, started_at, renewed_at) VALUES (?, ?, ?, ?)",
        inFlight, installID, now, input.renews ? now : null);
    }
    if (slot) {
      this.sql.all("INSERT INTO live_open (slot, install_id, cents, opened_at, budget) VALUES (?, ?, ?, ?, ?)",
        slot.id, installID, reserveCents, now, JSON.stringify(budget));
    }
    const comparisonGeneration = route === "responses" ? this.comparisonGeneration(installID) : undefined;
    if (input.reservationID !== undefined) {
      this.sql.all("INSERT INTO reservations (id, install_id, admitted_at, cents, budget, generation) VALUES (?, ?, ?, ?, ?, ?)",
        input.reservationID, installID, now, reserveCents, JSON.stringify(budget), comparisonGeneration ?? null);
    }
    this.addSpend(budget, reserveCents, now, live);
    if (work !== undefined && (cap === undefined || month < cap)) {
      this.sql.all("DELETE FROM owner_work WHERE began_at <= ?", now - OWNER_WORK_MS);
      this.sql.all("INSERT OR IGNORE INTO owner_work (id, began_at) VALUES (?, ?)", work, now);
    }
    return { installID, budget, ...(comparisonGeneration === undefined ? {} : { comparisonGeneration }), ...whose, ...used };
  }

  /** Keeps a running call's in-flight slot. One that was freed stays freed: the call may have settled, or another may have its place. */
  renew(input: { id: string; now: number }): void {
    this.sql.all("UPDATE in_flight SET renewed_at = ? WHERE id = ?", input.now, input.id);
  }

  /** Records the Live session a slot admitted, so its usage reports and its end find the slot. */
  openLiveSession(input: { slot: string; sessionID: string }): void {
    this.sql.all("UPDATE live_open SET session_id = ? WHERE slot = ? AND session_id IS NULL", input.sessionID, input.slot);
  }

  /** Frees an ended Live session's slot, refunding any reserve it still holds. */
  endLiveSession(input: { sessionID: string; unresolved?: UnresolvedLive }): void {
    if (input.unresolved) this.recordUnresolvedLive(input.sessionID, input.unresolved);
    else this.sql.all("DELETE FROM unresolved_live WHERE session_id = ?", input.sessionID);
    this.releaseHold(input.sessionID);
    this.sql.all("DELETE FROM live_open WHERE session_id = ?", input.sessionID);
  }

  private recordUnresolvedLive(sessionID: string, record: UnresolvedLive): void {
    this.sql.all(`INSERT INTO unresolved_live (session_id, install_id, budget, observed_at, recorded_at, seconds, cents)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (session_id) DO UPDATE SET
      observed_at = MAX(observed_at, excluded.observed_at), seconds = MAX(seconds, excluded.seconds), cents = MAX(cents, excluded.cents)`,
      sessionID, record.installID, record.budget ? JSON.stringify(record.budget) : null,
      record.observedAt, record.recordedAt, record.seconds ?? 0, record.cents ?? 0);
  }

  /**
   * Refunds the reserve a Live session's slot still holds, on the day it
   * was booked, so a session opened before midnight doesn't free the next
   * day's spend. The slot stays open with nothing held.
   */
  private releaseHold(sessionID: string): void {
    for (const hold of this.sql.all<LiveHold>(
      "SELECT slot, install_id, cents, opened_at, budget FROM live_open WHERE session_id = ? AND cents != 0", sessionID)) {
      this.sql.all("UPDATE live_open SET cents = 0 WHERE slot = ?", hold.slot);
      this.refundLiveHold(hold);
    }
  }

  private refundLiveHold(hold: LiveHold): void {
    if (hold.budget) this.adjustReservation(JSON.parse(hold.budget) as BudgetScope, -hold.cents, hold.opened_at, true);
    else this.addSpend({ own: this.spendScope(hold.install_id), anonymous: false }, -hold.cents, hold.opened_at, true);
  }

  /** Finds a registered, unrevoked install by its token's hash, without charging or counting. */
  lookup(input: { tokenHash: string }): { installID: string } | Denial {
    if (this.paused()) return PAUSED;
    const install = this.sql.all<{ id: string; revoked_at: number | null }>(
      "SELECT id, revoked_at FROM installs WHERE token_hash = ?", input.tokenHash)[0];
    if (!install) {
      return { status: 401, code: "unknown_install", message: "This install isn't registered." };
    }
    if (install.revoked_at !== null) {
      return { status: 403, code: "revoked", message: "This Mac's access to Remy's service was turned off." };
    }
    return { installID: install.id };
  }

  checkHostedAccess(input: { tokenHash: string; now: number }): Denial | null {
    const access = this.hostedSubject(input);
    return "status" in access ? access : null;
  }

  pcJoin(command: PcJoinCommand, input: PcJoinInput, now: number, configuredPaused: boolean): PcJoinOutcome {
    if (command !== "activate" && command !== "cancel" && command !== "status" && command !== "withdraw" && command !== "confirm") return "refused";
    if (!input || typeof input !== "object") return "refused";
    const { join, applicant, issuer, home, expires, grant } = input;
    if (typeof join !== "string" || !PC_JOIN_ID.test(join)
      || typeof applicant !== "string" || !PC_JOIN_HASH.test(applicant)
      || typeof issuer !== "string" || !PC_JOIN_HASH.test(issuer) || issuer === applicant
      || typeof home !== "string" || !ACCOUNT_ID.test(home)
      || !Number.isSafeInteger(expires) || expires <= 0 || !grant || typeof grant !== "object") return "refused";
    const { kind } = grant;
    if ((kind !== "owner" && kind !== "member" && kind !== "billing") || (kind === "owner") !== (home === "owner")) return "refused";
    if (Object.keys(grant).some((key) => key !== "kind" && (kind !== "member" || (key !== "plan" && key !== "trialEndsAt")))) return "refused";
    const plan = kind === "member" ? grant.plan : undefined;
    const trialEndsAt = kind === "member" ? grant.trialEndsAt : undefined;
    if ((plan !== undefined && !MEMBER_PLANS.includes(plan))
      || (trialEndsAt !== undefined && (plan !== "trial" || !Number.isSafeInteger(trialEndsAt) || trialEndsAt <= 0))) return "refused";

    const identity = JSON.stringify([applicant, issuer, home, expires, kind, plan ?? null, trialEndsAt ?? null]);
    const receipt = this.sql.all<{ identity: string; outcome: "applied" | "revoked" }>(
      "SELECT identity, outcome FROM pc_join_receipts WHERE id = ?", join)[0];
    if (receipt) {
      if (receipt.identity !== identity) return "refused";
      if (receipt.outcome === "revoked") return "revoked";
      if (command !== "withdraw") {
        const current = this.installState({ tokenHash: applicant, now });
        if (!current) return "superseded";
        const grant = this.sql.all<{ state: "unconfirmed" | "confirmed" | "revoked" }>(
          "SELECT state FROM pc_join_grants WHERE install_id = ? AND join_id = ? AND kind = ?", current.installID, join, kind)[0];
        if (!grant) return current.revoked ? "revoked" : "superseded";
        if (grant.state === "revoked") return "revoked";
        const matches = kind === "owner" ? current.tier === "developer" && current.account === undefined
          : current.account === home && (kind === "billing" || current.tier === "member");
        if (!matches) return "superseded";
        if (grant.state === "confirmed") return current.revoked ? "confirmed_revoked" : "confirmed";
        if (current.revoked) return "revoked";
        if (command !== "confirm") return "applied";
        this.sql.all("UPDATE pc_join_grants SET state = 'confirmed' WHERE install_id = ? AND join_id = ?", current.installID, join);
        return "confirmed";
      }
      this.withdrawPcJoin(join, applicant, home, kind);
      this.sql.all("UPDATE pc_join_receipts SET outcome = 'revoked' WHERE id = ?", join);
      return "revoked";
    }
    const record = (outcome: "applied" | "revoked") => {
      this.sql.all("INSERT INTO pc_join_receipts (id, identity, outcome) VALUES (?, ?, ?)", join, identity, outcome);
      return outcome;
    };
    if (command === "cancel" || command === "withdraw") return record("revoked");
    if (expires <= now) return "expired";
    if (command === "status") return "pending";
    if (command === "confirm") return "refused";
    if (configuredPaused || this.paused()) return "refused";

    const candidate = this.sql.all<{ id: string; revoked_at: number | null; granted: number }>(
      `SELECT i.id, i.revoked_at, (
        EXISTS (SELECT 1 FROM install_tiers t WHERE t.install_id = i.id)
        OR EXISTS (SELECT 1 FROM install_brain_accounts b WHERE b.install_id = i.id)
        OR EXISTS (SELECT 1 FROM install_accounts a WHERE a.install_id = i.id)
      ) AS granted FROM installs i WHERE i.token_hash = ?`, applicant)[0];
    if (candidate && candidate.revoked_at !== null) return record("revoked");
    const source = this.installState({ tokenHash: issuer, now });
    if (source?.revoked) return record("revoked");
    if (!candidate || candidate.granted || !source) return "refused";

    if (kind === "billing") {
      if (!this.billingEnabled || source.account !== home) return "refused";
      if (this.linkBillingInstall({ installID: candidate.id, account: home }) !== true) return "refused";
    } else {
      const tier = kind === "owner" ? "developer" : "member";
      if (!Object.hasOwn(this.plans.tiers, tier) || source.tier !== tier) return "refused";
      if (kind === "owner") {
        if (source.account !== undefined || this.sql.all("SELECT 1 FROM install_accounts WHERE install_id = ?", source.installID).length) return "refused";
      } else if (this.billingEnabled || source.account !== home || source.plan !== (plan ?? null)
        || (trialEndsAt !== undefined && (trialEndsAt > now + MAX_TRIAL_MS || source.trialEndsAt !== trialEndsAt))) {
        return "refused";
      }
      if (this.setTier({
        installID: candidate.id, tier, plan, account: kind === "member" ? home : null,
        trial: plan === "trial" ? { now, endsAt: trialEndsAt } : undefined,
      }) !== true) return "refused";
    }
    this.sql.all("INSERT INTO pc_join_grants (install_id, join_id, kind) VALUES (?, ?, ?)", candidate.id, join, kind);
    return record("applied");
  }

  private withdrawPcJoin(join: string, applicant: string, home: string, kind: PcJoinInput["grant"]["kind"]): void {
    const owned = this.sql.all<{ install_id: string }>(`DELETE FROM pc_join_grants WHERE join_id = ? AND kind = ?
      AND install_id = (SELECT id FROM installs WHERE token_hash = ?) RETURNING install_id`, join, kind, applicant)[0];
    if (!owned) return;
    const installID = owned.install_id;
    if (kind !== "owner" && !this.sql.all(
      "DELETE FROM install_brain_accounts WHERE install_id = ? AND account_id = ? RETURNING install_id", installID, home,
    ).length) return;
    if (kind === "billing") {
      this.sql.all("INSERT OR IGNORE INTO install_tiers (install_id, tier) VALUES (?, 'none')", installID);
    } else if (this.sql.all(
      "UPDATE install_tiers SET tier = 'none' WHERE install_id = ? AND tier = ? RETURNING install_id",
      installID, kind === "owner" ? "developer" : "member",
    ).length) this.sql.all("DELETE FROM install_plans WHERE install_id = ?", installID);
    this.resetResponseComparisons(installID);
  }

  private hostedSubject(input: { tokenHash: string; now: number }) {
    const found = this.lookup(input);
    if ("status" in found) return found;
    const { installID } = found;
    const googleAccount = this.sql.all<{ account_id: string }>(
      "SELECT account_id FROM install_accounts WHERE install_id = ?", installID)[0]?.account_id;
    const subject = this.subject(installID, input.now);
    if (subject.trialEnded) return TRIAL_ENDED;
    const signedIn = googleAccount !== undefined || subject.billingManaged || (this.billingEnabled && subject.account !== undefined);
    if (!signedIn && subject.tier !== "member" && subject.tier !== "developer") return SIGN_IN_REQUIRED;
    const pool = this.pool(subject.tier);
    if (signedIn && pool === "anonymous") return NOT_ADMITTED;
    return { installID, googleAccount, subject };
  }

  /**
   * Puts an install on a tier, and a `member` install on `plan`, or on no
   * plan when it's omitted; false for an unknown install. The caller checks
   * both exist. With `account` (the brain's account id) the tier and plan
   * are that account's and the install draws on it (see `subject`); with
   * `null` the install leaves any account and stands alone; leaving it out
   * is refused (`"linked_to_account"`) for an install on an account, whose
   * tier is the account's, and otherwise changes only the install's. The
   * first time the account, or with none the install's Mac (see
   * `spendScope`), goes on `trial` the trial starts at `trial.now` and ends
   * at `trial.endsAt`, or `trialDays` later. Later calls never restart it. An
   * `endsAt` moves the end of a running trial up to `MAX_TRIAL_MS` after it
   * started; moving it further, or moving the end of a trial that has
   * ended, is refused before anything changes.
   */
  setTier(input: {
    installID: string; tier: string; plan?: string; account?: string | null; trial?: { now: number; endsAt?: number };
  }): boolean | "trial_end_refused" | "linked_to_account" | "billing_managed" {
    if (this.sql.all("SELECT id FROM installs WHERE id = ?", input.installID).length === 0) return false;
    const linked = this.sql.all<{ account_id: string }>("SELECT account_id FROM install_brain_accounts WHERE install_id = ?", input.installID)[0];
    if (input.account === undefined && linked) return "linked_to_account";
    if ((linked && this.billingManaged(linked.account_id)) || (input.account && this.billingManaged(input.account))) return "billing_managed";
    if (this.billingEnabled && input.account && linked && linked.account_id !== input.account) return "linked_to_account";
    if (this.billingEnabled && input.account !== undefined && input.tier === "member") return "billing_managed";
    const trialKey = typeof input.account === "string" ? `brain:${input.account}` : this.spendScope(input.installID);
    const endsAt = input.tier === "member" && input.plan === "trial" ? input.trial?.endsAt : undefined;
    const running = endsAt === undefined ? undefined : this.sql.all<{ started_at: number; ends_at: number }>(
      "SELECT started_at, ends_at FROM install_trials WHERE install_id = ?", trialKey)[0];
    if (running && endsAt !== undefined && endsAt !== running.ends_at
      && (running.ends_at <= (input.trial?.now ?? 0) || endsAt > running.started_at + MAX_TRIAL_MS)) return "trial_end_refused";
    const currentAccount = linked?.account_id ?? null;
    const accountChanged = input.account !== undefined && input.account !== currentAccount;
    const retainedJoinKind = accountChanged ? null : currentAccount === null && input.tier === "developer" ? "owner"
      : currentAccount !== null && input.tier === "member" ? "member" : null;
    this.sql.all("DELETE FROM pc_join_grants WHERE install_id = ? AND kind IS NOT ?", input.installID, retainedJoinKind);
    this.sql.all(
      "INSERT INTO install_tiers (install_id, tier) VALUES (?, ?) ON CONFLICT (install_id) DO UPDATE SET tier = excluded.tier",
      input.installID, input.tier);
    if (input.tier === "member" && input.plan !== undefined) {
      this.sql.all(
        "INSERT INTO install_plans (install_id, plan) VALUES (?, ?) ON CONFLICT (install_id) DO UPDATE SET plan = excluded.plan",
        input.installID, input.plan);
    } else {
      this.sql.all("DELETE FROM install_plans WHERE install_id = ?", input.installID);
    }
    const plan = input.tier === "member" ? input.plan ?? null : null;
    if (input.account === null) {
      this.sql.all("DELETE FROM install_brain_accounts WHERE install_id = ?", input.installID);
    } else if (input.account !== undefined) {
      this.sql.all(
        "INSERT INTO install_brain_accounts (install_id, account_id) VALUES (?, ?) ON CONFLICT (install_id) DO UPDATE SET account_id = excluded.account_id",
        input.installID, input.account);
      this.sql.all(
        "INSERT INTO brain_accounts (account_id, tier, plan) VALUES (?, ?, ?) ON CONFLICT (account_id) DO UPDATE SET tier = excluded.tier, plan = excluded.plan",
        input.account, input.tier, plan);
    }
    if (accountChanged) {
      this.resetResponseComparisons(input.installID);
    }
    if (plan === "trial" && input.trial) {
      const { now } = input.trial;
      this.startTrial(trialKey, now, endsAt ?? now + this.plans.trialDays * DAY);
      if (endsAt !== undefined) this.sql.all("UPDATE install_trials SET ends_at = ? WHERE install_id = ?", endsAt, trialKey);
    }
    return true;
  }

  /**
   * A registered install's tier and its plan when on `member` (its
   * account's when it has one), its account, when its trial ends while
   * it's on `trial`, and revocation, by its token's hash; null for none.
   */
  installState(input: { tokenHash: string; now?: number }): {
    installID: string; tier: string | null; plan: string | null; revoked: boolean; account?: string; trialEndsAt?: number;
  } | null {
    const row = this.sql.all<{
      id: string; revoked_at: number | null; account_id: string | null; tier: string | null; plan: string | null; ends_at: number | null;
      billing_managed: number | null;
    }>(
      `SELECT i.id, i.revoked_at, b.account_id, COALESCE(a.tier, t.tier) AS tier,
         CASE WHEN a.account_id IS NULL THEN p.plan ELSE a.plan END AS plan, r.ends_at, c.managed AS billing_managed
       FROM installs i LEFT JOIN install_tiers t ON t.install_id = i.id LEFT JOIN install_plans p ON p.install_id = i.id
       LEFT JOIN install_brain_accounts b ON b.install_id = i.id LEFT JOIN brain_accounts a ON a.account_id = b.account_id
       LEFT JOIN billing_customers c ON c.account_id = b.account_id
       LEFT JOIN install_devices d ON d.install_id = i.id
       LEFT JOIN install_trials r ON r.install_id = COALESCE('brain:' || b.account_id, 'device:' || d.device, i.id) WHERE i.token_hash = ?`,
      input.tokenHash)[0];
    if (!row) return null;
    const effective = (this.billingEnabled || row.billing_managed === 1) && row.account_id !== null
      ? this.billingGrant(row.account_id, input.now ?? Date.now()) : null;
    const tier = effective?.tier ?? row.tier;
    const plan = effective ? effective.plan ?? null : tier === "member" ? row.plan : null;
    return {
      installID: row.id, tier, plan, revoked: row.revoked_at !== null,
      ...(row.account_id !== null ? { account: row.account_id } : {}),
      ...(plan === "trial" && row.ends_at !== null ? { trialEndsAt: row.ends_at } : {}),
    };
  }

  linkBillingInstall(input: { installID: string; account: string }): boolean | "linked_to_account" {
    if (!this.sql.all("SELECT 1 FROM installs WHERE id = ?", input.installID).length) return false;
    if (this.sql.all(
      `INSERT INTO install_brain_accounts (install_id, account_id) VALUES (?, ?) ON CONFLICT (install_id) DO NOTHING RETURNING install_id`,
      input.installID, input.account).length) {
      this.sql.all("DELETE FROM pc_join_grants WHERE install_id = ? AND kind = 'owner'", input.installID);
      this.resetResponseComparisons(input.installID);
      return true;
    }
    const linked = this.sql.all<{ account_id: string }>(
      "SELECT account_id FROM install_brain_accounts WHERE install_id = ?", input.installID)[0];
    return linked.account_id === input.account || "linked_to_account";
  }

  billingCustomer(account: string): string | null {
    return this.sql.all<{ customer: string }>("SELECT customer FROM billing_customers WHERE account_id = ?", account)[0]?.customer ?? null;
  }

  bindBillingCustomer(input: { account: string; customer: string }): boolean {
    this.sql.all("INSERT INTO billing_customers (account_id, customer) VALUES (?, ?) ON CONFLICT DO NOTHING", input.account, input.customer);
    return this.billingCustomer(input.account) === input.customer;
  }

  seenBillingEvent(id: string): boolean {
    return this.sql.all("SELECT 1 FROM billing_events WHERE id = ?", id).length !== 0;
  }

  billingManaged(account: string): boolean {
    return this.sql.all("SELECT 1 FROM billing_customers WHERE account_id = ? AND managed = 1", account).length !== 0;
  }

  billingState(account: string): {
    stored: StoredBilling | null; trialEnd: number | null; trialSubscription: string | null;
    managed: boolean; hadGrant: boolean; priorGrant: BetaGrant | null;
  } {
    const row = this.sql.all<{ record: string; as_of: number }>(
      "SELECT record, as_of FROM billing_subscriptions WHERE account_id = ?", account)[0];
    const customer = this.sql.all<{ managed: number; had_grant: number; prior_grant: BetaGrant | null }>(
      "SELECT managed, had_grant, prior_grant FROM billing_customers WHERE account_id = ?", account)[0];
    return {
      stored: row ? { ...JSON.parse(row.record) as BillingRecord, asOf: row.as_of } : null,
      trialEnd: this.sql.all<{ ends_at: number }>(
        "SELECT ends_at FROM install_trials WHERE install_id = ?", `brain:${account}`)[0]?.ends_at ?? null,
      trialSubscription: this.sql.all<{ subscription: string }>(
        "SELECT subscription FROM billing_trial_sources WHERE account_id = ?", account)[0]?.subscription ?? null,
      managed: customer?.managed === 1, hadGrant: customer?.had_grant === 1, priorGrant: customer?.prior_grant ?? null,
    };
  }

  recordBillingEvent(input: {
    id: string; account: string; customer: string; at: number; record?: BillingRecord;
    trial?: { startedAt: number; endsAt: number };
  }): boolean {
    if (this.billingCustomer(input.account) !== input.customer) return false;
    if (this.seenBillingEvent(input.id)) return true;
    let startedTrial = false;
    if (input.record) {
      const prior = this.billingState(input.account);
      const firstTrial = prior.trialEnd === null ? input.trial : undefined;
      if (firstTrial) {
        this.startTrial(`brain:${input.account}`, firstTrial.startedAt, firstTrial.endsAt);
        this.sql.all("INSERT INTO billing_trial_sources (account_id, subscription) VALUES (?, ?)", input.account, input.record.subscription);
        startedTrial = true;
      }
      const { asOf, ...previous } = prior.stored ?? { asOf: 0 };
      const nextAt = Math.max(asOf, input.at);
      if (nextAt !== asOf || JSON.stringify(previous) !== JSON.stringify(input.record)) {
        this.sql.all(
          `INSERT INTO billing_subscriptions (account_id, record, as_of) VALUES (?, ?, ?)
           ON CONFLICT (account_id) DO UPDATE SET record = excluded.record, as_of = excluded.as_of`,
          input.account, JSON.stringify(input.record), nextAt);
      }
    }
    this.sql.all(
      `UPDATE billing_customers SET prior_grant = CASE WHEN managed = 0 THEN (
        SELECT tier FROM brain_accounts WHERE account_id = ? AND (tier = 'developer' OR (tier = 'member' AND plan IS NOT 'trial'))
      ) ELSE prior_grant END, managed = 1, had_grant = MAX(had_grant, ?) WHERE account_id = ?`,
      input.account, Number(startedTrial || input.record?.settled != null), input.account);
    this.billingSnapshot(input.account);
    this.sql.all("INSERT INTO billing_events (id) VALUES (?)", input.id);
    return true;
  }

  billingSnapshot(account: string) {
    const { snapshot } = this.billingView(account, Date.now());
    const stored = this.sql.all<{ snapshot: string; revision: number }>(
      "SELECT snapshot, revision FROM billing_snapshot_versions WHERE account_id = ?", account)[0];
    const json = JSON.stringify(snapshot);
    if (stored?.snapshot === json) return { ...snapshot, revision: stored.revision };
    if (!stored && snapshot.as_of === null && snapshot.grant_source === "none") return { ...snapshot, revision: 0 };
    const revision = (stored?.revision ?? 0) + 1;
    this.sql.all(
      `INSERT INTO billing_snapshot_versions (account_id, snapshot, revision) VALUES (?, ?, ?)
       ON CONFLICT (account_id) DO UPDATE SET snapshot = excluded.snapshot, revision = excluded.revision`, account, json, revision);
    return { ...snapshot, revision };
  }

  private billingView(account: string, now: number) {
    const { stored, trialEnd, managed, hadGrant, priorGrant } = this.billingState(account);
    const beforeStripe = managed ? priorGrant : this.sql.all<{ tier: BetaGrant }>(
      "SELECT tier FROM brain_accounts WHERE account_id = ? AND (tier = 'developer' OR (tier = 'member' AND plan IS NOT 'trial'))",
      account)[0]?.tier ?? null;
    const beta = !hadGrant || (this.betaFallbackUntil !== null && now < this.betaFallbackUntil) ? beforeStripe : null;
    return { stored, snapshot: billingSnapshot(account, stored, trialEnd, beta, now) };
  }

  private billingGrant(account: string, now: number) {
    const { stored, snapshot } = this.billingView(account, now);
    const plan = snapshot.grant_source !== "billing" ? undefined
      : snapshot.state === "trial" ? "trial" : snapshot.plan === "remy" ? "standard" : snapshot.plan ?? undefined;
    return { tier: snapshot.grant, plan, trialEnded: stored?.state === "trial" && snapshot.grant === "none" };
  }

  private startTrial(scope: string, now: number, endsAt: number) {
    const seconds = this.sql.all<{ seconds: number }>(
      "SELECT seconds FROM live_usage WHERE install_id = ? AND period = ?", scope, utcPeriod(now))[0]?.seconds ?? 0;
    const cents = this.sql.all<{ cents: number }>(
      "SELECT COALESCE(SUM(cents), 0) AS cents FROM spend WHERE scope IN (?, ?) AND day = ?", scope, `live:${scope}`, utcDay(now))[0]?.cents ?? 0;
    this.sql.all(
      "INSERT INTO install_trials (install_id, started_at, ends_at, base_seconds, base_cents) VALUES (?, ?, ?, ?, ?) ON CONFLICT (install_id) DO NOTHING",
      scope, now, endsAt, seconds, cents);
  }

  /**
   * Records an "Add more this month" top-up for `period` on the install's
   * account, or the install when it has none, once per `purchaseID`, so a
   * replay on any of the account's installs changes nothing. Null when
   * the account or install already has `topup.maxPerMonth` that month;
   * `count` is the month's top-ups afterwards.
   */
  addTopup(input: { installID: string; purchaseID: string; period: string; now: number }): { applied: boolean; count: number } | null {
    const { holder } = this.subject(input.installID, input.now);
    const count = this.topups(holder, input.period);
    if (this.sql.all("SELECT 1 FROM install_topups WHERE install_id = ? AND purchase_id = ?", holder, input.purchaseID).length > 0) {
      return { applied: false, count };
    }
    if (count >= this.plans.topup.maxPerMonth) return null;
    this.sql.all("INSERT INTO install_topups (install_id, purchase_id, period) VALUES (?, ?, ?)", holder, input.purchaseID, input.period);
    return { applied: true, count: count + 1 };
  }

  /** Top-ups for a UTC month, by holder: `brain:<account>`, or an install's Mac (see `spendScope`). */
  private topups(holder: string, period: string): number {
    return this.sql.all<{ count: number }>(
      "SELECT COUNT(*) AS count FROM install_topups WHERE install_id = ? AND period = ?", holder, period)[0]?.count ?? 0;
  }

  /**
   * A member's spend, metered Live included, that counts toward its monthly
   * cap: since the start of the UTC month, or on a trial since the trial
   * started, less what the scope spent earlier that day.
   */
  private periodSpend(scope: string, now: number, trial?: { startedAt: number; baseCents: number }): number {
    const spent = this.sql.all<{ cents: number }>(
      "SELECT COALESCE(SUM(cents), 0) AS cents FROM spend WHERE scope IN (?, ?) AND day >= ?",
      scope, `live:${scope}`, trial ? utcDay(trial.startedAt) : `${utcPeriod(now)}-01`)[0]?.cents ?? 0;
    return spent - (trial?.baseCents ?? 0);
  }

  /**
   * What the owner's home spent by UTC month from `since` on, newest first,
   * metered Live and holds included. It sums what his installs booked for
   * themselves on the days they were his (`owner_days`), so removing one
   * takes nothing out, and an older version of this code, which books the
   * same rows, leaves nothing to reconcile.
   */
  private ownerMonths(since = ""): { month: string; cents: number }[] {
    return this.sql.all<{ month: string; cents: number }>(
      `SELECT substr(s.day, 1, 7) AS month, SUM(s.cents) AS cents FROM owner_days o
       JOIN spend s ON s.day = o.day AND s.scope IN (o.scope, 'live:' || o.scope)
       WHERE o.day >= ? GROUP BY month ORDER BY month DESC LIMIT 6`, since);
  }

  private ownerCommitted(now: number, scope: string): number | undefined {
    const start = Date.parse(`${utcPeriod(now)}-01T00:00:00Z`);
    const end = Date.parse(periodEnds(now));
    const row = this.sql.all<{ cents: number; unknown: number }>(
      `WITH days AS (
         SELECT scope, day FROM owner_days WHERE day >= ? AND day < ?
         UNION SELECT ?, ?
       ), pending AS (
         SELECT r.generation, r.cents, c.spent_cents
         FROM reservations r LEFT JOIN reservation_reconciliation c ON c.id = r.id
         WHERE r.admitted_at >= ? AND r.admitted_at < ?
           AND ((json_extract(r.budget, '$.tier') = 'developer' AND json_extract(r.budget, '$.account') IS NULL)
             OR EXISTS (SELECT 1 FROM days d WHERE d.scope = json_extract(r.budget, '$.own')
               AND d.day = date(r.admitted_at / 1000, 'unixepoch')))
       ), untracked AS (
         SELECT 1 FROM in_flight f LEFT JOIN install_devices i ON i.install_id = f.install_id
         JOIN days d ON d.scope = COALESCE('device:' || i.device, f.install_id)
           AND d.day = date(f.started_at / 1000, 'unixepoch')
         WHERE NOT EXISTS (SELECT 1 FROM reservations r WHERE r.id = f.id)
       ), voice AS (
         SELECT budget, opened_at AS since FROM live_open
         UNION ALL
         SELECT budget, MIN(observed_at, recorded_at) FROM unresolved_live
       )
       SELECT
         COALESCE((SELECT SUM(s.cents) FROM days d JOIN spend s ON s.day = d.day
           AND s.scope IN (d.scope, 'live:' || d.scope)), 0)
         + COALESCE((SELECT SUM(spent_cents - cents) FROM pending WHERE spent_cents > cents), 0) AS cents,
         EXISTS (SELECT 1 FROM pending WHERE generation IS NOT NULL AND spent_cents IS NULL)
         OR EXISTS (SELECT 1 FROM untracked)
         OR EXISTS (SELECT 1 FROM voice WHERE budget IS NULL
           OR (json_extract(budget, '$.tier') = 'developer' AND json_extract(budget, '$.account') IS NULL)
           OR EXISTS (SELECT 1 FROM days d WHERE d.scope = json_extract(voice.budget, '$.own')
             AND d.day BETWEEN date(voice.since / 1000, 'unixepoch') AND ?)) AS unknown`,
      utcDay(start), utcDay(end), scope, utcDay(now), start, end, utcDay(now))[0];
    return row && !row.unknown && Number.isFinite(row.cents) && row.cents >= 0 ? row.cents : undefined;
  }

  private ownerSpend(now: number): number {
    return this.ownerMonths(`${utcPeriod(now)}-01`).find((row) => row.month === utcPeriod(now))?.cents ?? 0;
  }

  /**
   * Marks the days the owner's installs spent on without this code: before it
   * was first deployed, or while it was rolled back. A device whose only
   * installs in use are his counts whole, and so does one he removed that
   * nobody else has had. One that someone else has now is left out, since
   * its days can't be told apart.
   */
  private markOwnerDays(): void {
    this.sql.all(
      `WITH known AS (
        SELECT COALESCE('device:' || d.device, i.id) AS scope, i.revoked_at IS NULL AS used, b.account_id IS NULL AS alone,
          COALESCE(CASE WHEN l.install_id IS NULL THEN t.tier ELSE a.tier END, 'none') AS tier
        FROM installs i
        LEFT JOIN install_devices d ON d.install_id = i.id
        LEFT JOIN install_tiers t ON t.install_id = i.id
        LEFT JOIN install_accounts l ON l.install_id = i.id
        LEFT JOIN accounts a ON a.id = l.account_id
        LEFT JOIN install_brain_accounts b ON b.install_id = i.id),
      counted AS (
        SELECT scope, SUM(alone AND tier = 'developer') AS mine, SUM(used AND alone AND tier = 'developer') AS mine_used,
          SUM(NOT alone OR tier NOT IN ('developer', 'none')) AS theirs, SUM(used AND (NOT alone OR tier NOT IN ('developer', 'none'))) AS theirs_used
        FROM known GROUP BY scope),
      his AS (SELECT scope FROM counted WHERE theirs_used = 0 AND (mine_used > 0 OR (mine > 0 AND theirs = 0)))
      INSERT OR IGNORE INTO owner_days (scope, day)
      SELECT his.scope, s.day FROM his JOIN spend s ON s.scope IN (his.scope, 'live:' || his.scope)`);
  }

  /** A member's monthly cap, or its trial's cap, raised by its holder's top-ups for the month (see `topups`). */
  private periodCap(holder: string, caps: { monthlyCents: number }, now: number): number {
    return caps.monthlyCents + this.topups(holder, utcPeriod(now)) * this.plans.topup.backstopCents;
  }

  /**
   * Links an install to an account, creating the account on its first
   * sign-in and keeping its email current. From then on the install's tier
   * and monthly Live usage are the account's, on every Mac it signs in on.
   */
  linkAccount(input: { installID: string; accountID: string; email: string; now: number }): Account | null {
    if (this.sql.all("SELECT id FROM installs WHERE id = ?", input.installID).length === 0) return null;
    this.sql.all(
      "INSERT INTO accounts (id, email, created_at) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET email = excluded.email",
      input.accountID, input.email, input.now);
    if (this.sql.all(
      `INSERT INTO install_accounts (install_id, account_id) VALUES (?, ?)
       ON CONFLICT (install_id) DO UPDATE SET account_id = excluded.account_id
       WHERE install_accounts.account_id <> excluded.account_id RETURNING install_id`,
      input.installID, input.accountID).length) {
      this.resetResponseComparisons(input.installID);
    }
    return this.account(input.installID);
  }

  /** Signs an install out; its usage and tier are its own again. */
  unlinkAccount(input: { installID: string }): void {
    if (this.sql.all("DELETE FROM install_accounts WHERE install_id = ? RETURNING install_id", input.installID).length) {
      this.resetResponseComparisons(input.installID);
    }
  }

  /** The account an install is signed in to, or null. */
  account(installID: string): Account | null {
    const row = this.sql.all<{
      id: string; email: string; trial_used: number; tier: string | null; plan: string | null;
      ends_at: number | null; stripe_customer: string | null;
    }>(
      `SELECT a.id, a.email, a.trial_used, a.tier, a.plan, a.ends_at, a.stripe_customer
       FROM install_accounts l JOIN accounts a ON a.id = l.account_id WHERE l.install_id = ?`,
      installID)[0];
    return row ? {
      id: row.id, email: row.email, trialUsed: row.trial_used !== 0, tier: row.tier, plan: row.plan,
      endsAt: row.ends_at, customer: row.stripe_customer,
    } : null;
  }

  /** Puts the account with `email` on `tier` until a Stripe event changes it; its id, or null. */
  setAccountTier(input: { email: string; tier: string }): string | null {
    const row = this.sql.all<{ id: string }>("SELECT id FROM accounts WHERE email = ?", input.email)[0];
    if (!row) return null;
    this.sql.all("UPDATE accounts SET tier = ? WHERE id = ?", input.tier, row.id);
    return row.id;
  }

  /** Counts one Live session that starts talking for the install's Mac today; false, without counting, past `perDay`. */
  countSpeaksFirst(input: { installID: string; now: number; perDay: number }): boolean {
    return this.hit(`speaks_first:${this.spendScope(input.installID)}`, Math.floor(input.now / DAY), input.perDay);
  }

  /** Counts one crash report for the install today; false, without counting, past `perDay`. */
  countCrashReport(input: { installID: string; now: number; perDay: number }): boolean {
    return this.hit(`crash:${input.installID}`, Math.floor(input.now / DAY), input.perDay);
  }

  /**
   * Whose daily spend an install books: its Mac's (`device:<key>`) when it
   * registered with a device id, so registering again doesn't reset the
   * Mac's daily cap; else its own.
   */
  private spendScope(installID: string): string {
    const device = this.sql.all<{ device: string }>("SELECT device FROM install_devices WHERE install_id = ?", installID)[0]?.device;
    return device === undefined ? installID : `device:${device}`;
  }

  /**
   * Whose usage and tier an install draws on: for an install the brain put
   * on an account, that account's
   * (`brain:<account>`, which is also `holder`, whose trial and top-ups
   * count, and `account`, the spend scope its caps sum), else its Mac's
   * usage, trial and top-ups (see `spendScope`, also `holder`) with its
   * own tier, or with its Google account's tier and usage when it's signed
   * in. A `trial` that has ended reads as tier `none`, with `trialEnded`.
   */
  private subject(installID: string, now: number, originalAccount?: string): BudgetSubject {
    const brain = this.sql.all<{ account_id: string; tier: string | null; plan: string | null; billing_managed: number | null }>(
      originalAccount !== undefined
        ? `SELECT l.account_id, a.tier, a.plan, c.managed AS billing_managed
           FROM (SELECT ? AS account_id) l LEFT JOIN brain_accounts a ON a.account_id = l.account_id
           LEFT JOIN billing_customers c ON c.account_id = l.account_id`
        : `SELECT l.account_id, a.tier, a.plan, c.managed AS billing_managed
           FROM install_brain_accounts l LEFT JOIN brain_accounts a ON a.account_id = l.account_id
           LEFT JOIN billing_customers c ON c.account_id = l.account_id
           WHERE l.install_id = ?`,
      originalAccount ?? installID)[0];
    const linked = brain ? undefined : this.sql.all<{ id: string; tier: string | null }>(
      "SELECT a.id, a.tier FROM install_accounts l JOIN accounts a ON a.id = l.account_id WHERE l.install_id = ?",
      installID)[0];
    if (linked) return { key: `account:${linked.id}`, holder: this.spendScope(installID), tier: linked.tier ?? undefined };
    const effective = brain && (this.billingEnabled || brain.billing_managed === 1) ? this.billingGrant(brain.account_id, now) : null;
    const own = effective ?? brain ?? this.sql.all<{ tier: string; plan: string | null }>(
      "SELECT t.tier, p.plan FROM install_tiers t LEFT JOIN install_plans p ON p.install_id = t.install_id WHERE t.install_id = ?",
      installID)[0];
    const holder = brain ? `brain:${brain.account_id}` : this.spendScope(installID);
    const base = { key: holder, holder, ...(brain ? { account: holder, billingManaged: brain.billing_managed === 1 } : {}) };
    if (effective?.trialEnded) return { ...base, tier: "none", trialEnded: true };
    if (own?.tier === "member" && own.plan === "trial") {
      const row = this.sql.all<{ started_at: number; ends_at: number; base_seconds: number; base_cents: number }>(
        "SELECT started_at, ends_at, base_seconds, base_cents FROM install_trials WHERE install_id = ?", holder)[0];
      if (!row || row.ends_at <= now) return { ...base, tier: "none", trialEnded: true };
      return {
        ...base, tier: "member", plan: "trial",
        trial: { startedAt: row.started_at, endsAt: row.ends_at, baseSeconds: row.base_seconds, baseCents: row.base_cents },
      };
    }
    return { ...base, tier: own?.tier ?? undefined, plan: own?.plan ?? undefined };
  }

  private liveEntitlement(installID: string, budget: BudgetScope, now: number): BudgetSubject {
    if (budget.account?.startsWith("brain:")) return this.subject(installID, now, budget.account.slice(6));
    if (budget.key.startsWith("account:")) {
      const grant = this.sql.all<{ tier: string | null }>("SELECT tier FROM accounts WHERE id = ?", budget.key.slice(8))[0];
      return { key: budget.key, holder: budget.holder, tier: grant?.tier ?? "none" };
    }
    const current = this.subject(installID, now);
    return current.key === budget.key ? current : { key: budget.key, holder: budget.holder, tier: "none" };
  }

  /**
   * Which daily spend pool an install draws on: `member` when its tier (see
   * `subject`) was assigned, by Stripe or the admin, and is a known tier
   * other than `none`; else `anonymous`, which includes signed-in accounts
   * with no plan and installs on the default tier.
   */
  private pool(tier: string | undefined): "member" | "anonymous" {
    return tier !== undefined && tier !== "none" && Object.hasOwn(this.plans.tiers, tier) ? "member" : "anonymous";
  }

  private budgetScope(installID: string, subject: BudgetSubject): BudgetScope {
    return { ...subject, own: this.spendScope(installID), anonymous: this.pool(subject.tier) === "anonymous" };
  }

  /**
   * Records a metered Live session's totals so far, in weighted seconds and
   * cents. Only the increase since the session's last report is added to the
   * install's usage for the month and to the day's spend, so a replayed
   * report counts once. An increase whose window, from the last report (or
   * `startedAt`) to now, spans a UTC month boundary is split between the two
   * months in proportion to the time on each side. Live spend counts toward
   * the global cap but not the install's daily cap. The first report
   * releases the reserve the session's slot held since admission, so spend
   * never counts both. `capped` is true once
   * the month's minutes are used up, the day's global spend reaches
   * `globalDailyCents`, for an install in the anonymous pool the pool's
   * spend reaches `anonymousDailyCents`, or for a `member` its spend reaches
   * its plan's monthly (or trial) cap in `memberCaps`, so the meter hangs
   * up in any case. The owner's monthly cap only refuses new sessions.
   */
  addLiveUsage(input: {
    installID: string; sessionID: string; weightedSeconds: number; cents: number; now: number;
    budget?: BudgetScope; legacy?: boolean;
    startedAt?: number; globalDailyCents?: number; anonymousDailyCents?: number; memberCaps?: Limits["memberCaps"];
  }): {
    used: number; limit: number | null; capped: boolean;
  } {
    const { installID, sessionID, now } = input;
    const stored = input.budget === undefined ? this.sql.all<{ budget: string }>(
      "SELECT budget FROM live_open WHERE session_id = ? AND install_id = ? AND budget IS NOT NULL LIMIT 1", sessionID, installID)[0] : undefined;
    const captured = input.budget ?? (stored ? JSON.parse(stored.budget) as BudgetScope : undefined);
    const unknownLegacy = captured === undefined && input.legacy === true;
    const own = unknownLegacy ? this.spendScope(installID) : undefined;
    const budget = captured ?? (own !== undefined ? { key: own, holder: own, own, anonymous: false }
      : this.budgetScope(installID, this.subject(installID, now)));
    const prior = this.sql.all<{ seconds: number; cents: number; updated_at: number }>(
      "SELECT seconds, cents, updated_at FROM live_sessions WHERE session_id = ?", sessionID)[0]
      ?? { seconds: 0, cents: 0, updated_at: input.startedAt ?? now };
    const total = (value: number, before: number) => (Number.isFinite(value) ? Math.max(value, before) : before);
    const seconds = total(input.weightedSeconds, prior.seconds);
    const cents = total(input.cents, prior.cents);
    if (seconds > prior.seconds || cents > prior.cents) {
      this.sql.all(`DELETE FROM live_sessions WHERE updated_at < ?
        AND NOT EXISTS (SELECT 1 FROM live_open WHERE session_id = live_sessions.session_id)
        AND NOT EXISTS (SELECT 1 FROM unresolved_live WHERE session_id = live_sessions.session_id)`, now - 7 * DAY);
      this.sql.all(
        "INSERT INTO live_sessions (session_id, seconds, cents, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (session_id) DO UPDATE SET seconds = excluded.seconds, cents = excluded.cents, updated_at = MAX(updated_at, excluded.updated_at)",
        sessionID, seconds, cents, now);
    }
    if (!unknownLegacy && seconds > prior.seconds) {
      const add = (period: string, amount: number) => {
        if (amount <= 0) return;
        this.sql.all(
          "INSERT INTO live_usage (install_id, period, seconds) VALUES (?, ?, ?) ON CONFLICT (install_id, period) DO UPDATE SET seconds = seconds + excluded.seconds",
          budget.key, period, amount);
      };
      const since = Math.min(prior.updated_at, now);
      const boundary = Date.parse(`${utcPeriod(now)}-01T00:00:00Z`);
      const before = since < boundary ? (boundary - since) / (now - since) : 0;
      add(utcPeriod(since), (seconds - prior.seconds) * before);
      add(utcPeriod(now), (seconds - prior.seconds) * (1 - before));
    }
    this.releaseHold(sessionID);
    this.addSpend(budget, cents - prior.cents, now, true);
    const subject = captured === undefined ? budget : this.liveEntitlement(installID, budget, now);
    const status = this.budgetLiveStatus(subject, now);
    const day = utcDay(now);
    const overGlobal = input.globalDailyCents !== undefined && this.spent("global", day) >= input.globalDailyCents;
    const { tier, plan, trial } = subject;
    const overPool = input.anonymousDailyCents !== undefined && budget.anonymous
      && this.spent(ANONYMOUS_POOL, day) >= input.anonymousDailyCents;
    const caps = tier === "member" && input.memberCaps ? input.memberCaps[plan ?? "none"] ?? input.memberCaps.none : undefined;
    const overMember = caps !== undefined
      && this.periodSpend(budget.account ?? budget.own, now, trial) >= this.periodCap(budget.holder, caps, now);
    const revoked = this.sql.all("SELECT 1 FROM installs WHERE id = ? AND revoked_at IS NOT NULL", installID).length > 0;
    return { used: status.liveSeconds, limit: status.liveSecondsLimit,
      capped: unknownLegacy || revoked || (captured !== undefined && subject.tier === "none")
        || status.capped || overGlobal || overPool || overMember || subject.trialEnded === true
        || (trial !== undefined && trial.endsAt <= now) };
  }

  liveStatus(installID: string, now: number): LiveStatus {
    return this.budgetLiveStatus(this.subject(installID, now), now);
  }

  private budgetLiveStatus(subject: BudgetSubject, now: number): LiveStatus {
    const stored = subject.tier;
    const name = stored !== undefined && Object.hasOwn(this.plans.tiers, stored) ? stored : this.plans.defaultTier;
    const tier = this.plans.tiers[name];
    const period = utcPeriod(now);
    const { trial } = subject;
    const used = trial
      ? Math.max(0, (this.sql.all<{ seconds: number }>(
        "SELECT COALESCE(SUM(seconds), 0) AS seconds FROM live_usage WHERE install_id = ? AND period >= ? AND period <= ?",
        subject.key, utcPeriod(trial.startedAt), period)[0]?.seconds ?? 0) - trial.baseSeconds)
      : this.sql.all<{ seconds: number }>(
        "SELECT seconds FROM live_usage WHERE install_id = ? AND period = ?", subject.key, period)[0]?.seconds ?? 0;
    const minutes = name === "member" ? this.plans.memberLiveMinutes[subject.plan ?? "standard"] ?? this.plans.memberLiveMinutes.standard
      : tier.liveMinutes;
    const topups = name === "none" ? 0 : this.topups(subject.holder, period);
    const limit = minutes === null ? null : (minutes + topups * this.plans.topup.liveMinutes) * 60;
    return {
      tier: name,
      period,
      periodEnds: periodEnds(now),
      liveSeconds: used,
      liveSecondsLimit: limit,
      tasksLimit: tier.tasks,
      capped: limit !== null && used >= limit,
    };
  }

  settle(input: { reservationID: string; spentCents: number; returnedResponse?: ReturnedResponse } | { slot: string }): void {
    if ("slot" in input) {
      const hold = this.sql.all<LiveHold>(`DELETE FROM live_open WHERE slot = ? AND session_id IS NULL
        RETURNING slot, install_id, cents, opened_at, budget`, input.slot)[0];
      if (hold) this.refundLiveHold(hold);
      return;
    }
    if (!Number.isFinite(input.spentCents) || input.spentCents < 0) return;
    const reservation = this.sql.all<Reservation>(`DELETE FROM reservations WHERE id = ?
      RETURNING install_id, admitted_at, cents, budget, generation`, input.reservationID)[0];
    if (!reservation) return;
    this.sql.all("DELETE FROM reservation_reconciliation WHERE id = ?", input.reservationID);
    if (reservation.generation !== null) {
      this.sql.all("DELETE FROM in_flight WHERE id = ?", input.reservationID);
      this.recordReturnedResponse(reservation.install_id, input.returnedResponse, reservation.generation);
    }
    this.adjustReservation(JSON.parse(reservation.budget) as BudgetScope,
      input.spentCents - reservation.cents, reservation.admitted_at, false);
  }

  noteUnresolvedSettlement(input: { reservationID: string; spentCents: number; now: number }): void {
    if (!Number.isFinite(input.spentCents) || input.spentCents < 0) return;
    this.sql.all(`INSERT OR IGNORE INTO reservation_reconciliation (id, spent_cents, recorded_at)
      SELECT id, ?, ? FROM reservations WHERE id = ?`, input.spentCents, input.now, input.reservationID);
  }

  /** Settles the provable part of a request from before reservations had their own identity. */
  settleLegacy(input: {
    installID: string; cents: number; now: number; live?: boolean; inFlight?: string; slot?: string;
    returnedResponse?: ReturnedResponse & { generation: number };
  }): void {
    if (input.slot !== undefined) return this.settle({ slot: input.slot });
    if (input.inFlight === undefined) return;
    const old = this.sql.all<{ started_at: number }>(
      "DELETE FROM in_flight WHERE id = ? AND install_id = ? RETURNING started_at", input.inFlight, input.installID)[0];
    if (!old) return;
    const response = input.returnedResponse;
    if (response) this.recordReturnedResponse(input.installID, response, response.generation);
    this.addSpend({ own: this.spendScope(input.installID), anonymous: false }, input.cents, old.started_at, input.live ?? false);
  }

  charge(input: { installID: string; cents: number; now: number }): void {
    this.addSpend(this.budgetScope(input.installID, this.subject(input.installID, input.now)), input.cents, input.now, false);
  }

  private recordReturnedResponse(installID: string, response: ReturnedResponse | undefined, generation: number): void {
    if (response && generation === this.comparisonGeneration(installID)) {
      this.pruneResponseComparisons(response.returnedAt);
      this.sql.all("INSERT OR REPLACE INTO response_comparisons (install_id, id_hash, returned_at) VALUES (?, ?, ?)",
        installID, response.idHash, response.returnedAt);
      this.sql.all(`DELETE FROM response_comparisons WHERE rowid IN (
        SELECT rowid FROM response_comparisons WHERE install_id = ? ORDER BY returned_at DESC, rowid DESC LIMIT -1 OFFSET ?
      )`, installID, COMPARISON_LIMIT);
    }
  }

  private adjustReservation(budget: BudgetScope, cents: number, admittedAt: number, live: boolean): void {
    if (!Number.isFinite(cents) || cents === 0) return;
    this.addSpend(budget, cents, admittedAt, live);
    const scope = budget.account ?? budget.own;
    this.sql.all(`UPDATE install_trials SET base_cents = base_cents + ?
      WHERE install_id = ? AND started_at >= ? AND started_at < ? AND started_at IS NOT ?`,
      cents, scope, admittedAt, (Math.floor(admittedAt / DAY) + 1) * DAY, budget.trial?.startedAt ?? null);
  }

  private addSpend(budget: Pick<BudgetScope, "own" | "account" | "anonymous" | "tier">, cents: number, now: number, live: boolean): void {
    if (!Number.isFinite(cents) || cents === 0) return;
    const day = utcDay(now);
    const mine = [budget.own, ...(budget.account === undefined ? [] : [budget.account])];
    for (const scope of [...mine.map((scope) => (live ? `live:${scope}` : scope)), "global", ...(budget.anonymous ? [ANONYMOUS_POOL] : [])]) {
      this.sql.all(
        "INSERT INTO spend (scope, day, cents) VALUES (?, ?, ?) ON CONFLICT (scope, day) DO UPDATE SET cents = cents + excluded.cents",
        scope, day, cents);
    }
    if (isOwner(budget)) this.sql.all("INSERT OR IGNORE INTO owner_days (scope, day) VALUES (?, ?)", budget.own, day);
  }

  pruneResponseComparisons(now: number): void {
    this.sql.all("DELETE FROM response_comparisons WHERE returned_at <= ?", now - COMPARISON_EXPIRY);
  }

  pruneReservations(now: number): void {
    this.sql.all(`DELETE FROM reservations WHERE admitted_at <= ? AND NOT EXISTS
      (SELECT 1 FROM reservation_reconciliation WHERE id = reservations.id)`, now - RESERVATION_EXPIRY);
  }

  private comparisonGeneration(installID: string): number {
    return this.sql.all<{ generation: number }>("SELECT generation FROM response_comparison_generations WHERE install_id = ?", installID)[0]
      ?.generation ?? 0;
  }

  private resetResponseComparisons(installID: string): void {
    this.sql.all(`INSERT INTO response_comparison_generations (install_id, generation) VALUES (?, 1)
      ON CONFLICT (install_id) DO UPDATE SET generation = generation + 1`, installID);
    this.sql.all("DELETE FROM response_comparisons WHERE install_id = ?", installID);
  }

  setPaused(paused: boolean): void {
    this.sql.all(
      "INSERT INTO settings (key, value) VALUES ('paused', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      paused ? "1" : "0");
  }

  setRevoked(input: { installID: string; revoked: boolean; now: number }): boolean | "join_pending" {
    const install = this.sql.all<{ revoked_at: number | null }>("SELECT revoked_at FROM installs WHERE id = ?", input.installID)[0];
    if (!install) return false;
    if ((install.revoked_at !== null) !== input.revoked) {
      if (!input.revoked && this.sql.all("SELECT 1 FROM pc_join_grants WHERE install_id = ? AND state <> 'confirmed'", input.installID).length) return "join_pending";
      this.sql.all("UPDATE installs SET revoked_at = ? WHERE id = ?", input.revoked ? input.now : null, input.installID);
      if (input.revoked) {
        this.sql.all("UPDATE pc_join_grants SET state = 'revoked' WHERE install_id = ? AND state = 'unconfirmed'", input.installID);
        this.resetResponseComparisons(input.installID);
      }
    }
    return true;
  }

  usage(now: number): Usage {
    const day = utcDay(now);
    const counts = this.sql.all<{ installs: number; revoked: number }>(
      "SELECT COUNT(*) AS installs, COUNT(revoked_at) AS revoked FROM installs")[0];
    const top = this.sql.all<{ scope: string; cents: number }>(
      "SELECT scope, cents FROM spend WHERE day = ? AND scope != 'global' AND scope NOT LIKE 'pool:%' AND scope NOT LIKE 'brain:%' AND scope NOT LIKE 'live:brain:%' ORDER BY cents DESC LIMIT 20", day);
    return {
      day,
      paused: this.paused(),
      installs: counts?.installs ?? 0,
      revoked: counts?.revoked ?? 0,
      globalCents: this.spent("global", day),
      anonymousCents: this.spent(ANONYMOUS_POOL, day),
      top: top.map((row) => ({ installID: row.scope, cents: row.cents })),
      ownerMonths: this.ownerMonths(),
      registrations: this.sql.all<{ key: string; count: number }>(
        "SELECT key, count FROM counters WHERE key LIKE 'register:%' AND bucket = ? ORDER BY count DESC LIMIT 20",
        Math.floor(now / DAY)),
    };
  }

  /** Counts a Stripe webhook the service answered with a 5xx, for the day's alert. */
  noteWebhookFailure(now: number): void {
    this.hit("webhook_failures", Math.floor(now / DAY), Number.MAX_SAFE_INTEGER);
  }

  /**
   * The alerts due now, each returned once per UTC day: the day's global
   * spend at `warnFraction` of the cap, at the cap or the first call the
   * cap refused (the kill switch has tripped), and the first Stripe webhook
   * answered with a 5xx. The owner's month at `warnFraction` of his cap, and
   * at the cap, are each returned once a UTC month, and again for a new cap.
   */
  dueAlerts(input: { now: number; globalDailyCents: number; warnFraction: number; ownerMonthlyCents?: number }): Alert[] {
    const { now, globalDailyCents: cap } = input;
    const day = utcDay(now);
    const globalCents = this.spent("global", day);
    const today = (key: string) => {
      const row = this.sql.all<{ bucket: number; count: number }>("SELECT bucket, count FROM counters WHERE key = ?", key)[0];
      return row?.bucket === Math.floor(now / DAY) ? row.count : 0;
    };
    const webhookFailures = today("webhook_failures");
    const due: Alert["kind"][] = [];
    if (globalCents >= cap || today("global_refusals") > 0) due.push("global_cap");
    else if (globalCents >= cap * input.warnFraction) due.push("global_warning");
    if (webhookFailures > 0) due.push("webhook_failures");
    const ownerMonthlyCents = input.ownerMonthlyCents ?? 0;
    const ownerCents = ownerMonthlyCents ? this.ownerSpend(now) : 0;
    if (ownerMonthlyCents && ownerCents >= ownerMonthlyCents) due.push("owner_cap");
    else if (ownerMonthlyCents && ownerCents >= ownerMonthlyCents * input.warnFraction) due.push("owner_warning");
    const once = (kind: Alert["kind"]) => kind.startsWith("owner_") ? `${utcPeriod(now)}:${ownerMonthlyCents}` : day;
    return due.filter((kind) => this.sql.all(
      "INSERT INTO settings (key, value) VALUES (?, '1') ON CONFLICT (key) DO NOTHING RETURNING key", `alert:${once(kind)}:${kind}`).length > 0)
      .map((kind) => ({ kind, day, globalCents, globalDailyCents: cap, webhookFailures,
        ...(kind.startsWith("owner_") ? { owner: { cents: ownerCents, monthlyCents: ownerMonthlyCents } } : {}) }));
  }

  private paused(): boolean {
    return this.sql.all<{ value: string }>("SELECT value FROM settings WHERE key = 'paused'")[0]?.value === "1";
  }

  private spent(scope: string, day: string): number {
    return this.sql.all<{ cents: number }>("SELECT cents FROM spend WHERE scope = ? AND day = ?", scope, day)[0]?.cents ?? 0;
  }

  /** Uses of `key` counted in `bucket`. */
  private count(key: string, bucket: number): number {
    const row = this.sql.all<{ bucket: number; count: number }>("SELECT bucket, count FROM counters WHERE key = ?", key)[0];
    return row && row.bucket === bucket ? row.count : 0;
  }

  /** Counts one use of `key` in `bucket`; false, without counting, once `limit` is reached. */
  private hit(key: string, bucket: number, limit: number): boolean {
    const count = this.count(key, bucket) + 1;
    if (count > limit) return false;
    this.sql.all(
      "INSERT INTO counters (key, bucket, count) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET bucket = excluded.bucket, count = excluded.count",
      key, bucket, count);
    return true;
  }
}

/** How the app reaches a Ledger: a Durable Object stub in production, a local one in tests. */
export type LedgerClient = {
  [K in "register" | "registerSignedIn" | "admit" | "renew" | "settle" | "noteUnresolvedSettlement" | "setPaused" | "setRevoked" | "usage" | "lookup" | "checkHostedAccess" | "setTier" | "installState" | "addTopup" | "addLiveUsage" | "liveStatus"
    | "linkAccount" | "unlinkAccount" | "account" | "setAccountTier"
    | "countCrashReport" | "countSpeaksFirst" | "noteWebhookFailure" | "dueAlerts" | "pruneResponseComparisons" | "pruneReservations"
    | "openLiveSession" | "endLiveSession" | "linkBillingInstall" | "billingCustomer" | "bindBillingCustomer"
    | "seenBillingEvent" | "billingState" | "billingManaged" | "billingSnapshot" | "recordBillingEvent"]:
    (...args: Parameters<Ledger[K]>) => Promise<ReturnType<Ledger[K]>>;
} & { pcJoin(command: PcJoinCommand, input: PcJoinInput): Promise<PcJoinOutcome> };
