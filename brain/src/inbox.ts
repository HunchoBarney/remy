import type { Sql } from "./memory.ts";

/** Feedback and crash reports each install may send in a UTC day. */
const PER_DAY = 20;
/** Feedback and crash reports every install together may send in a UTC day, and the crash bytes they may store, so the Directory can't be filled. */
const ALL_PER_DAY = 500;
const CRASH_BYTES_PER_DAY = 25 * 1024 * 1024;
/** Crash reports older than this are dropped. */
const KEEP_CRASH_DAYS = 30;
const DAY = 24 * 60 * 60 * 1000;
export const FEEDBACK_CHARS = 4000;
const REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;
export const CRASH_BUNDLES = new Set(["com.karanvirkang.jarvis", "com.karanvirkang.remy"]);

const GAZE_FLAGS = ["allowed", "buttons", "on", "calibrated"];
const GAZE_CAMERA = new Set(["allowed", "denied", "ask", "unavailable"]);
const GAZE_COUNTS = ["camera_sessions", "frames", "face_frames", "requests", "unsure", "windows", "regions", "targets", "badges", "picks", "nexts", "calibrations", "calibration_failures"];

/**
 * The Mac's gaze diagnostics (Eyes.diagnostics), kept only as known keys of
 * the right type: four flags, the camera state, the two calibration sigmas
 * and non-negative counts. Anything else is dropped, so no text rides along.
 * Undefined when nothing is left.
 */
export function gazeDiagnostics(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const given = value as Record<string, unknown>;
  const kept: Record<string, unknown> = {};
  for (const key of GAZE_FLAGS) if (typeof given[key] === "boolean") kept[key] = given[key];
  if (typeof given.camera === "string" && GAZE_CAMERA.has(given.camera)) kept.camera = given.camera;
  const { sigma } = given;
  if (Array.isArray(sigma) && sigma.length === 2 && sigma.every((n) => typeof n === "number" && Number.isFinite(n))) kept.sigma = sigma;
  const givenCounts = given.counts && typeof given.counts === "object" && !Array.isArray(given.counts) ? given.counts as Record<string, unknown> : {};
  const counts: Record<string, number> = {};
  for (const key of GAZE_COUNTS) {
    const n = givenCounts[key];
    if (typeof n === "number" && Number.isSafeInteger(n) && n >= 0) counts[key] = n;
  }
  if (Object.keys(counts).length) kept.counts = counts;
  return Object.keys(kept).length ? kept : undefined;
}

const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10);
const short = (value: unknown, max = 64) => (typeof value === "string" ? printable(value).slice(0, max) : undefined);

/** Control characters other than newline and tab (C0, DEL and C1), which could drive a terminal that prints the text. */
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;
/** `text` with no control characters left: escape sequences lose their ESC and can't rewrite the owner's terminal. */
export const printable = (text: string) => text.replace(CONTROL, "");

/** A home folder, `/Users/<name>`, becomes `~`, so a path never carries a person's account name. */
export const scrubPaths = (text: string) => text.replace(/\/Users\/[^/\s"'\\]+/g, "~");

/** `text` without email addresses, phone numbers or home-folder names. */
export function redact(text: string): string {
  return scrubPaths(text)
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g, "[email]")
    .replace(/(?<![\d+])\+?\d(?:[\s().-]{0,2}\d){8,14}(?!\d)/g, "[phone]");
}

export type Stored = { id: string } | { status: 400 | 422 | 429; error: "invalid" | "rate_limited" };

/**
 * What testers send the owner: feedback from the menu bar or Home, and
 * MetricKit crash and hang reports. Feedback keeps the home that sent it, so
 * the owner can follow up, and it is deleted when that account is revoked.
 * Crash reports keep no install, account or address. Feedback text has emails,
 * phone numbers and home-folder names taken out. Only a per-install daily count
 * is kept, to cap how many each Mac sends.
 */
export class Inbox {
  constructor(private readonly sql: Sql) {
    sql.exec("CREATE TABLE IF NOT EXISTS feedback (id TEXT PRIMARY KEY, day TEXT NOT NULL, text TEXT NOT NULL, requests TEXT NOT NULL, app TEXT NOT NULL, os TEXT, at INTEGER NOT NULL)");
    for (const column of ["gaze TEXT", "home TEXT"]) {
      try {
        sql.exec(`ALTER TABLE feedback ADD COLUMN ${column}`);
      } catch (error) {
        if (!/duplicate column/i.test(String(error))) throw error;
      }
    }
    sql.exec("CREATE TABLE IF NOT EXISTS crashes (id TEXT PRIMARY KEY, day TEXT NOT NULL, app TEXT NOT NULL, os TEXT, arch TEXT, payload TEXT NOT NULL, at INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS sent_today (key TEXT NOT NULL, day TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (key, day))");
  }

  /**
   * Counts one of today's sends of `kind` from `install` (and `bytes` toward the day's crash bytes); false once the
   * install, or every install together, is over the day's allowance.
   */
  private allow(kind: string, install: string, now: number, bytes = 0): boolean {
    const day = utcDay(now);
    this.sql.exec("DELETE FROM sent_today WHERE day < ?", day);
    const sent = (key: string) => Number(this.sql.exec("SELECT count FROM sent_today WHERE key = ? AND day = ?", key, day).toArray()[0]?.count ?? 0);
    const own = `${kind}:${install}`;
    if (sent(own) >= PER_DAY || sent("all") >= ALL_PER_DAY || sent("crash_bytes") + bytes > CRASH_BYTES_PER_DAY) return false;
    const add = (key: string, count: number) =>
      this.sql.exec("INSERT INTO sent_today (key, day, count) VALUES (?, ?, ?) ON CONFLICT (key, day) DO UPDATE SET count = count + excluded.count", key, day, count);
    add(own, 1);
    add("all", 1);
    if (bytes) add("crash_bytes", bytes);
    return true;
  }

  /** `{text, requests, app: {version, build}, os, gaze?}` from the window of `home`. */
  feedback(install: string, body: Record<string, unknown>, home?: string | null, now = Date.now()): Stored {
    const { text, requests = [], app, os } = body;
    if (typeof text !== "string" || !text.trim() || text.length > FEEDBACK_CHARS) return { status: 400, error: "invalid" };
    if (!Array.isArray(requests) || requests.length > 10 || !requests.every((id) => typeof id === "string" && REQUEST_ID.test(id))) return { status: 400, error: "invalid" };
    if (!this.allow("feedback", install, now)) return { status: 429, error: "rate_limited" };
    const version = app && typeof app === "object" ? app as Record<string, unknown> : {};
    const id = crypto.randomUUID();
    const gaze = gazeDiagnostics(body.gaze);
    this.sql.exec("INSERT INTO feedback (id, day, text, requests, app, os, gaze, home, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      id, utcDay(now), redact(printable(text).trim()), JSON.stringify(requests),
      JSON.stringify({ version: short(version.version), build: short(version.build) }), short(os, 128) ?? null, gaze ? JSON.stringify(gaze) : null, home ?? null, now);
    return { id };
  }

  /** The Mac's schema-1 envelope, kept without its `install` id and with home folders scrubbed again. */
  crash(install: string, body: Record<string, unknown>, now = Date.now()): Stored {
    const app = body.app && typeof body.app === "object" ? body.app as Record<string, unknown> : {};
    if (body.schema !== 1 || body.kind !== "diagnostic" || typeof app.bundle !== "string" || !CRASH_BUNDLES.has(app.bundle)
      || !body.payload || typeof body.payload !== "object") return { status: 422, error: "invalid" };
    const payload = scrubPaths(JSON.stringify(body.payload));
    if (!this.allow("crash", install, now, new TextEncoder().encode(payload).byteLength)) return { status: 429, error: "rate_limited" };
    const id = crypto.randomUUID();
    this.expireCrashes(now);
    this.sql.exec("INSERT INTO crashes (id, day, app, os, arch, payload, at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      id, utcDay(now), JSON.stringify({ bundle: app.bundle, version: short(app.version), build: short(app.build) }),
      short(body.os, 128) ?? null, short(body.arch, 32) ?? null, payload, now);
    return { id };
  }

  /** The newest feedback first. */
  feedbackList(limit = 50): { id: string; day: string; text: string; requests: string[]; app: unknown; os?: string; gaze?: unknown; home?: string }[] {
    return this.sql.exec("SELECT id, day, text, requests, app, os, gaze, home FROM feedback ORDER BY at DESC LIMIT ?", limit).toArray()
      .map((row) => ({ id: row.id as string, day: row.day as string, text: row.text as string, requests: JSON.parse(row.requests as string), app: JSON.parse(row.app as string),
        ...(row.os ? { os: row.os as string } : {}), ...(row.gaze ? { gaze: JSON.parse(row.gaze as string) } : {}), ...(row.home ? { home: row.home as string } : {}) }));
  }

  /** Deletes the feedback a revoked home sent. */
  forget(home: string): void {
    this.sql.exec("DELETE FROM feedback WHERE home = ?", home);
  }

  /** Drops crash reports past their 30 days, so none is kept or shown longer, even with no new uploads. */
  private expireCrashes(now: number): void {
    this.sql.exec("DELETE FROM crashes WHERE at < ?", now - KEEP_CRASH_DAYS * DAY);
  }

  /** The newest crash reports first, without their payloads. */
  crashList(limit = 50, now = Date.now()): { id: string; day: string; app: unknown; os?: string; arch?: string; bytes: number }[] {
    this.expireCrashes(now);
    return this.sql.exec("SELECT id, day, app, os, arch, LENGTH(payload) AS bytes FROM crashes ORDER BY at DESC LIMIT ?", limit).toArray()
      .map((row) => ({ id: row.id as string, day: row.day as string, app: JSON.parse(row.app as string), ...(row.os ? { os: row.os as string } : {}), ...(row.arch ? { arch: row.arch as string } : {}), bytes: Number(row.bytes) }));
  }

  /** One crash report with its payload. */
  crashReport(id: string, now = Date.now()): Record<string, unknown> | null {
    this.expireCrashes(now);
    const row = this.sql.exec("SELECT id, day, app, os, arch, payload FROM crashes WHERE id = ?", id).toArray()[0];
    return row ? { id: row.id, day: row.day, app: JSON.parse(row.app as string), os: row.os, arch: row.arch, payload: JSON.parse(row.payload as string) } : null;
  }
}
