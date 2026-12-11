import { ACCOUNT, OWNER } from "./homes.ts";
import type { Sql } from "./memory.ts";

/**
 * What each request did, for the owner's dashboard, and never what was said:
 * each Home keeps its own turn rows (app, steps, outcome, error class, cost)
 * for 30 days, so they go with the home's data; the Directory keeps a daily
 * rollup per home, the funnel's first-seen milestones and the runs going now.
 */

export type Outcome = "ok" | "failed" | "stopped";

/** One tool call in a request: the tool, the app it worked in, how long it took and how it ended. Never its arguments or its words. */
export interface Step { tool: string; app?: string; ms: number; ok: boolean; error?: string; verified?: "ax" | "ocr" }

export interface TurnRow { id: string; at: number; app: string; outcome: Outcome; reason?: string; ms: number; cents: number; steps: Step[] }
export type TurnSummary = Omit<TurnRow, "steps"> & { steps: number };
export interface TurnFilter { since?: number; outcome?: string; app?: string; reason?: string; limit: number }

export type Milestone = "installed" | "onboarded" | "first_request" | "day2" | "day7";

const KEEP_DAYS = 30;
const DAY = 86_400_000;
const LIVE_MS = 30 * 60_000;
/** Upper bounds of the latency histogram's buckets, in ms; p50 and p95 are read off them. */
const BUCKETS = [500, 1000, 2000, 3000, 5000, 8000, 13_000, 20_000, 30_000, 60_000, 120_000, Infinity];
const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);
const short = (text: string, max = 40) => text.slice(0, max);

export const isHome = (name: string) => name === OWNER || ACCOUNT.test(name) || /^install:[0-9a-f]{64}$/.test(name);

export const isRequestId = (id: string) => /^[A-Za-z0-9_-]{1,64}$/.test(id);

const byName = (names: string[]) => new Map(names.map((name) => [name.toLowerCase(), name]));
/** Mac apps a step may name without the Mac listing them open (open_app starts one). */
const MAC_APPS = byName([
  "Safari", "Google Chrome", "Chrome", "Arc", "Firefox", "Mail", "Messages", "Calendar", "Notes", "Reminders", "Music", "Spotify", "Finder",
  "System Settings", "Photos", "Maps", "FaceTime", "Contacts", "Preview", "TextEdit", "Terminal", "Slack", "Notion", "Zoom", "Discord",
  "WhatsApp", "Telegram", "Pages", "Numbers", "Keynote", "Xcode", "Visual Studio Code", "Microsoft Word", "Microsoft Excel", "Microsoft Outlook",
  "Microsoft Teams", "App Store", "Podcasts", "TV", "Books", "News", "Stocks", "Weather", "Clock", "Calculator", "Shortcuts", "Home", "Freeform",
]);
export const knownMacApp = (name: string): string | undefined => MAC_APPS.get(name.trim().toLowerCase());
/** Composio toolkits by the prefix of their tool names (GMAIL_SEND_EMAIL is Gmail). */
const TOOLKITS = new Map(Object.entries({
  gmail: "Gmail", googlecalendar: "Google Calendar", googledrive: "Google Drive", googledocs: "Google Docs", googlesheets: "Google Sheets",
  googletasks: "Google Tasks", googlemeet: "Google Meet", outlook: "Outlook", slack: "Slack", notion: "Notion", github: "GitHub", gitlab: "GitLab",
  linear: "Linear", jira: "Jira", confluence: "Confluence", trello: "Trello", asana: "Asana", todoist: "Todoist", clickup: "ClickUp",
  spotify: "Spotify", dropbox: "Dropbox", onedrive: "OneDrive", box: "Box", discord: "Discord", twitter: "X", linkedin: "LinkedIn",
  reddit: "Reddit", youtube: "YouTube", zoom: "Zoom", microsoftteams: "Microsoft Teams", airtable: "Airtable", figma: "Figma",
  hubspot: "HubSpot", salesforce: "Salesforce", calendly: "Calendly", shopify: "Shopify", stripe: "Stripe", telegram: "Telegram",
  whatsapp: "WhatsApp", zendesk: "Zendesk", intercom: "Intercom", mailchimp: "Mailchimp", supabase: "Supabase", composio: "Composio",
}));

/**
 * The app a tool worked in, only ever a name the brain can vouch for, since the model fills `app` and could put
 * anything there: an app the Mac reported open (`open`), a known Mac app, or a known toolkit; "Other" for the rest.
 */
export function appOf(tool: string, args?: Record<string, unknown>, open: string[] = []): string | undefined {
  const named = typeof args?.app === "string" ? args.app : tool === "open_app" && typeof args?.name === "string" ? args.name : undefined;
  if (named?.trim()) {
    const wanted = named.trim().toLowerCase();
    return short(open.find((app) => app.toLowerCase() === wanted) ?? knownMacApp(wanted) ?? "Other");
  }
  if (!/^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/.test(tool)) return undefined;
  return TOOLKITS.get(tool.split("_")[0].toLowerCase()) ?? "Other";
}

/** The error classes a step or request may be stored with; anything else becomes the fallback. */
const CODES = new Set([
  "not_found", "element_not_found", "timeout", "page_timeout", "denied", "permission_denied", "not_allowed", "app_busy", "app_failed", "app_error",
  "app_not_running", "no_window", "cancelled", "invalid_arguments", "unknown_tool", "rate_limited", "tool_failed", "run_failed",
]);

/** A short error class for what went wrong, never its message: a known code, an error class's own name, a few known kinds, else `fallback`. */
export function errorClass(value: unknown, fallback: string): string {
  if (value instanceof Error && /^[A-Z][A-Za-z]{1,30}(Error|Exception)$/.test(value.name)) return value.name.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
  const text = typeof value === "string" ? value : value instanceof Error ? value.message : "";
  if (CODES.has(text.trim().toLowerCase())) return text.trim().toLowerCase();
  if (/timed? ?out/i.test(text)) return "timeout";
  if (/not (be )?found|no such|couldn't find|can't find/i.test(text)) return "not_found";
  if (/denied|not allowed|permission|not permitted/i.test(text)) return "denied";
  return fallback;
}

/** One request's row: its app is the one most of its steps worked in, "Remy" when none did. */
export function turnRow(id: string, at: number, steps: Step[], outcome: Outcome, reason: string | undefined, cents: number, now = Date.now()): TurnRow {
  const counts = new Map<string, number>();
  for (const step of steps) if (step.app) counts.set(step.app, (counts.get(step.app) ?? 0) + 1);
  const app = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "Remy";
  return { id, at, app, outcome, ...(reason ? { reason } : {}), ms: now - at, cents, steps };
}

/** `apps` with every `run` and `execute` noted as a step, for the request it works on. */
export function recording<T extends { run(action: { tool: string }, signal?: AbortSignal, gmailAccount?: string): Promise<{ ok: boolean }>; execute?(tool: string, args: Record<string, unknown>, signal?: AbortSignal, account?: string): Promise<unknown> }>(apps: T, step: (step: Step) => void): T {
  const timed = async <R>(tool: string, work: () => Promise<R>, ok: (result: R) => boolean): Promise<R> => {
    const started = Date.now();
    const app = appOf(tool);
    const noted = (passed: boolean, error?: string) => step({ tool: short(tool, 80), ...(app ? { app } : {}), ms: Date.now() - started, ok: passed, ...(error ? { error } : {}) });
    try {
      const result = await work();
      noted(ok(result), ok(result) ? undefined : "app_failed");
      return result;
    } catch (error) {
      noted(false, errorClass(error, "app_error"));
      throw error;
    }
  };
  const run = apps.run.bind(apps);
  const execute = apps.execute?.bind(apps);
  return Object.assign(Object.create(apps) as T, {
    run: (action: Parameters<T["run"]>[0], signal?: AbortSignal, gmailAccount?: string) => timed(action.tool, () => run(action, signal, gmailAccount), (result) => result.ok),
    ...(execute ? { execute: (tool: string, args: Record<string, unknown>, signal?: AbortSignal, account?: string) => timed(tool, () => execute(tool, args, signal, account), () => true) } : {}),
  });
}

/** One home's requests, in its own SQLite, kept 30 days. */
export class TurnLog {
  constructor(private readonly sql: Sql) {
    sql.exec("CREATE TABLE IF NOT EXISTS turns (id TEXT PRIMARY KEY, at INTEGER NOT NULL, app TEXT NOT NULL, outcome TEXT NOT NULL, reason TEXT, ms INTEGER NOT NULL, cents REAL NOT NULL, steps TEXT NOT NULL)");
    sql.exec("CREATE INDEX IF NOT EXISTS turns_at ON turns (at)");
  }

  /** Deletes the rows past their 30 days; when the oldest row left expires, undefined when none is left. */
  prune(now = Date.now()): number | undefined {
    this.sql.exec("DELETE FROM turns WHERE at < ?", now - KEEP_DAYS * DAY);
    const oldest = this.sql.exec("SELECT MIN(at) AS at FROM turns").toArray()[0]?.at;
    return oldest == null ? undefined : Number(oldest) + KEEP_DAYS * DAY;
  }

  add(row: TurnRow, now = Date.now()): void {
    this.sql.exec("DELETE FROM turns WHERE at < ?", now - KEEP_DAYS * DAY);
    this.sql.exec("INSERT OR REPLACE INTO turns (id, at, app, outcome, reason, ms, cents, steps) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      row.id, row.at, row.app, row.outcome, row.reason ?? null, row.ms, row.cents, JSON.stringify(row.steps.slice(0, 100)));
  }

  /** The newest first. */
  list(filter: TurnFilter, now = Date.now()): TurnSummary[] {
    const where = ["at >= ?"];
    const bindings: (string | number)[] = [Math.max(filter.since ?? 0, now - KEEP_DAYS * DAY)];
    for (const key of ["outcome", "app", "reason"] as const) {
      if (filter[key] === undefined) continue;
      where.push(`${key} = ?`);
      bindings.push(filter[key]);
    }
    return this.sql.exec(`SELECT id, at, app, outcome, reason, ms, cents, steps FROM turns WHERE ${where.join(" AND ")} ORDER BY at DESC LIMIT ?`, ...bindings, filter.limit)
      .toArray().map((row) => ({ ...summary(row), steps: (JSON.parse(row.steps as string) as Step[]).length }));
  }

  get(id: string, now = Date.now()): TurnRow | null {
    const row = this.sql.exec("SELECT id, at, app, outcome, reason, ms, cents, steps FROM turns WHERE id = ? AND at >= ?", id, now - KEEP_DAYS * DAY).toArray()[0];
    return row ? { ...summary(row), steps: JSON.parse(row.steps as string) as Step[] } : null;
  }
}

const summary = (row: Record<string, unknown>) => ({
  id: row.id as string, at: Number(row.at), app: row.app as string, outcome: row.outcome as Outcome,
  ...(row.reason ? { reason: row.reason as string } : {}), ms: Number(row.ms), cents: Math.round(Number(row.cents) * 100) / 100,
});

/**
 * Every home's requests by day, the funnel's milestones and the runs going now, in the Directory. Day rollups are kept
 * 30 days; milestones, which are only first-seen times, stay until the account is revoked.
 */
export class RequestStats {
  /** @param revoked whether a home's account is revoked, so a request still running when it was can't put its rows back. */
  constructor(private readonly sql: Sql, private readonly revoked: (home: string) => boolean = () => false) {
    sql.exec("CREATE TABLE IF NOT EXISTS request_days (home TEXT NOT NULL, day TEXT NOT NULL, app TEXT NOT NULL, outcome TEXT NOT NULL, reason TEXT NOT NULL, n INTEGER NOT NULL, cents REAL NOT NULL, ms INTEGER NOT NULL, last INTEGER NOT NULL, PRIMARY KEY (home, day, app, outcome, reason))");
    sql.exec("CREATE TABLE IF NOT EXISTS latency_days (home TEXT NOT NULL, day TEXT NOT NULL, bucket INTEGER NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (home, day, bucket))");
    sql.exec("CREATE TABLE IF NOT EXISTS milestones (home TEXT NOT NULL, kind TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (home, kind))");
    sql.exec("CREATE TABLE IF NOT EXISTS live_runs (home TEXT NOT NULL, request TEXT NOT NULL, app TEXT, since INTEGER NOT NULL, PRIMARY KEY (home, request))");
  }

  /** The first time a home reached `kind`; later ones change nothing. */
  milestone(home: string, kind: Milestone, at = Date.now()): void {
    if (this.revoked(home)) return;
    this.sql.exec("INSERT OR IGNORE INTO milestones (home, kind, at) VALUES (?, ?, ?)", home, kind, at);
  }

  /** No label: a run's label is made from what the person said. */
  started(home: string, request: string, at = Date.now()): void {
    if (this.revoked(home)) return;
    this.sql.exec("DELETE FROM live_runs WHERE since < ?", at - LIVE_MS);
    this.sql.exec("INSERT OR REPLACE INTO live_runs (request, home, app, since) VALUES (?, ?, NULL, ?)", request, home, at);
  }

  working(home: string, request: string, app: string): void {
    this.sql.exec("UPDATE live_runs SET app = ? WHERE home = ? AND request = ?", short(app), home, request);
  }

  /** A request ended: count it, note the milestones it reached, and take it off the runs going now. */
  recorded(home: string, row: Omit<TurnRow, "steps" | "id"> & { id: string }, now = Date.now()): void {
    const day = utcDay(row.at);
    this.sql.exec("DELETE FROM live_runs WHERE home = ? AND request = ?", home, row.id);
    if (this.revoked(home)) return;
    this.sql.exec("DELETE FROM request_days WHERE day < ?", utcDay(now - KEEP_DAYS * DAY));
    this.sql.exec("DELETE FROM latency_days WHERE day < ?", utcDay(now - KEEP_DAYS * DAY));
    this.sql.exec(`INSERT INTO request_days (home, day, app, outcome, reason, n, cents, ms, last) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)
      ON CONFLICT (home, day, app, outcome, reason) DO UPDATE SET n = n + 1, cents = cents + excluded.cents, ms = ms + excluded.ms, last = MAX(last, excluded.last)`,
      home, day, row.app, row.outcome, row.reason ?? "", row.cents, Math.round(row.ms), row.at);
    this.sql.exec("INSERT INTO latency_days (home, day, bucket, n) VALUES (?, ?, ?, 1) ON CONFLICT (home, day, bucket) DO UPDATE SET n = n + 1",
      home, day, BUCKETS.findIndex((top) => row.ms <= top));
    this.sql.exec("INSERT INTO milestones (home, kind, at) VALUES (?, 'first_request', ?) ON CONFLICT (home, kind) DO UPDATE SET at = MIN(at, excluded.at)", home, row.at);
    const first = Number(this.sql.exec("SELECT at FROM milestones WHERE home = ? AND kind = 'first_request'", home).toArray()[0]?.at);
    const after = Math.floor((row.at - first) / DAY);
    if (after === 1) this.milestone(home, "day2", row.at);
    if (after === 6 || after === 7) this.milestone(home, "day7", row.at);
  }

  /** Homes that made a request since `since`. */
  homesSince(since: number): string[] {
    return this.sql.exec("SELECT DISTINCT home FROM request_days WHERE day >= ?", utcDay(since)).toArray().map((row) => row.home as string);
  }

  live(now = Date.now()): { id: string; home: string; app?: string; startedAt: number }[] {
    return this.sql.exec("SELECT request, home, app, since FROM live_runs WHERE since >= ? ORDER BY since", now - LIVE_MS).toArray()
      .map((row) => ({ id: row.request as string, home: row.home as string, ...(row.app ? { app: row.app as string } : {}), startedAt: Number(row.since) }));
  }

  /** Failed and stopped requests by app and reason: per day over the last `days` UTC days, oldest first, and the total for the `days` before. */
  failures(days: number, now = Date.now()): { app: string; reason: string; outcome: Outcome; days: number[]; total: number; prior: number }[] {
    const labels = Array.from({ length: days }, (_, n) => utcDay(now - (days - 1 - n) * DAY));
    const groups = new Map<string, { app: string; reason: string; outcome: Outcome; days: number[]; total: number; prior: number }>();
    for (const row of this.sql.exec("SELECT day, app, outcome, reason, SUM(n) AS n FROM request_days WHERE outcome != 'ok' AND day >= ? GROUP BY day, app, outcome, reason",
      utcDay(now - (2 * days - 1) * DAY)).toArray()) {
      const key = `${row.app}|${row.outcome}|${row.reason}`;
      const group = groups.get(key) ?? { app: row.app as string, reason: (row.reason as string) || "unknown", outcome: row.outcome as Outcome, days: labels.map(() => 0), total: 0, prior: 0 };
      const at = labels.indexOf(row.day as string);
      if (at < 0) group.prior += Number(row.n);
      else {
        group.days[at] += Number(row.n);
        group.total += Number(row.n);
      }
      groups.set(key, group);
    }
    return [...groups.values()].filter((group) => group.total > 0).sort((a, b) => b.total - a.total);
  }

  /** Deletes day rollups past their 30 days and runs that never ended; whether any rollup is left to expire. */
  prune(now = Date.now()): boolean {
    this.sql.exec("DELETE FROM request_days WHERE day < ?", utcDay(now - KEEP_DAYS * DAY));
    this.sql.exec("DELETE FROM latency_days WHERE day < ?", utcDay(now - KEEP_DAYS * DAY));
    this.sql.exec("DELETE FROM live_runs WHERE since < ?", now - LIVE_MS);
    return this.sql.exec("SELECT 1 FROM request_days UNION ALL SELECT 1 FROM latency_days LIMIT 1").toArray().length > 0;
  }

  /** Each home's first-seen time for every milestone it has reached. */
  funnel(): { home: string; installed?: number; onboarded?: number; firstRequest?: number; day2?: number; day7?: number }[] {
    const homes = new Map<string, Record<string, number>>();
    const keys: Record<string, string> = { installed: "installed", onboarded: "onboarded", first_request: "firstRequest", day2: "day2", day7: "day7" };
    for (const row of this.sql.exec("SELECT home, kind, at FROM milestones").toArray()) {
      const home = homes.get(row.home as string) ?? {};
      home[keys[row.kind as string]] = Number(row.at);
      homes.set(row.home as string, home);
    }
    return [...homes].map(([home, at]) => ({ home, ...at }));
  }

  /** Per UTC day over the last `days`, oldest first, then this week's figures. Average latency is exact; p50 and p95 are read off a histogram, so each is its bucket's upper bound. */
  overview(days: number, now = Date.now()) {
    const labels = Array.from({ length: days }, (_, n) => utcDay(now - (days - 1 - n) * DAY));
    const week = utcDay(now - 6 * DAY);
    const rows = this.sql.exec("SELECT home, day, app, outcome, n, cents, ms, last FROM request_days WHERE day >= ?", labels[0]).toArray();
    const thisWeek = rows.filter((row) => (row.day as string) >= week);
    const weekCount = thisWeek.reduce((sum, row) => sum + Number(row.n), 0);
    const perDay = labels.map((day) => {
      const today = rows.filter((row) => row.day === day);
      const count = (outcome: Outcome) => today.filter((row) => row.outcome === outcome).reduce((sum, row) => sum + Number(row.n), 0);
      return { day, ok: count("ok"), failed: count("failed"), stopped: count("stopped"), active: new Set(today.map((row) => row.home)).size };
    });
    const apps = new Map<string, number>();
    const homes: Record<string, { lastRequest: number; requestsWeek: number }> = {};
    for (const row of rows) {
      const home = (homes[row.home as string] ??= { lastRequest: 0, requestsWeek: 0 });
      home.lastRequest = Math.max(home.lastRequest, Number(row.last));
      if ((row.day as string) < week) continue;
      home.requestsWeek += Number(row.n);
      apps.set(row.app as string, (apps.get(row.app as string) ?? 0) + Number(row.n));
    }
    const histogram = this.sql.exec("SELECT bucket, SUM(n) AS n FROM latency_days WHERE day >= ? GROUP BY bucket ORDER BY bucket", week).toArray()
      .map((row) => ({ bucket: Number(row.bucket), n: Number(row.n) }));
    const total = histogram.reduce((sum, row) => sum + row.n, 0);
    const at = (share: number) => {
      let seen = 0;
      const row = histogram.find((entry) => (seen += entry.n) >= share * total)!;
      return Number.isFinite(BUCKETS[row.bucket]) ? BUCKETS[row.bucket] : BUCKETS.at(-2)!;
    };
    return {
      days: perDay,
      activeToday: perDay.at(-1)?.active ?? 0,
      activeWeek: new Set(rows.filter((row) => (row.day as string) >= week).map((row) => row.home)).size,
      latencyMs: total && weekCount ? { avg: Math.round(thisWeek.reduce((sum, row) => sum + Number(row.ms), 0) / weekCount), p50: at(0.5), p95: at(0.95) } : null,
      topApps: [...apps].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([app, requests]) => ({ app, requests })),
      homes,
    };
  }

  /** A revoked home's rows go with its data. */
  forget(home: string): void {
    for (const table of ["request_days", "latency_days", "milestones", "live_runs"]) this.sql.exec(`DELETE FROM ${table} WHERE home = ?`, home);
  }
}
