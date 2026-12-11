import type { Sql } from "./memory.ts";

export const REQUEST_RECEIPTS_CAPABILITY = "request.receipts.v1";
/** A Mac whose receipt profile was chosen before it connected: it sends nothing plain, so a socket that offers this but isn't under receipts takes no fresh request. */
export const REQUEST_RECEIPTS_REQUIRED_CAPABILITY = "request.receipts.required.v1";
/** Reserve and submit in one `request {reserve: true}` frame, saving the reserve round trip. The brain reserves and submits in one step,
 *  handles a connection's receipt frames in the order they arrived, and starts the run only once the frames that connection sent before it
 *  started are handled, so a Stop sent right behind that request applies before any model call or action. */
export const REQUEST_RECEIPTS_PIPELINE_CAPABILITY = "request.receipts.pipeline.v1";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RETAIN = 24 * 60 * 60_000;
const MAX_LIVE = 500;
const MAX_LEGACY_UNKNOWN = 128;
const LEGACY_ID = /^[\w-]{1,80}$/;

export function validReceiptID(id: unknown): id is string {
  return typeof id === "string" && id.length === 36 && UUID.test(id);
}

export function isReceiptRun(id: string): boolean {
  return typeof id === "string" && id.startsWith("rr_") && validReceiptID(id.slice(3));
}

export type ReceiptOutcome = "done" | "error" | "stopped";
export type ReceiptView = {
  state: "reserved" | "unsent" | "accepted" | "completed" | "unknown";
  run?: string;
  outcome?: ReceiptOutcome;
  reply_available?: false;
  result_acknowledged?: boolean;
  stop_requested?: boolean;
};

type Receipt = {
  generation: number;
  run: string | null;
  outcome: ReceiptOutcome | null;
  acknowledged: number;
  stop_requested: number;
};

const validInstall = (install: string) => typeof install === "string" && install.length === 64 && /^[0-9a-f]+$/.test(install);
const validGeneration = (generation: number) => Number.isSafeInteger(generation) && generation > 0;
const validTime = (now: number) => Number.isSafeInteger(now) && now >= 0 && now <= Number.MAX_SAFE_INTEGER - RETAIN;

export class RequestReceipts {
  constructor(private readonly sql: Sql) {
    sql.exec(`CREATE TABLE IF NOT EXISTS request_receipt_admission (
      install TEXT PRIMARY KEY NOT NULL, generation INTEGER NOT NULL, opened INTEGER NOT NULL
    )`);
    sql.exec(`CREATE TABLE IF NOT EXISTS request_receipts (
      install TEXT NOT NULL, id TEXT NOT NULL, generation INTEGER NOT NULL, expires INTEGER NOT NULL,
      run TEXT UNIQUE, outcome TEXT, dispatched INTEGER NOT NULL DEFAULT 0,
      acknowledged INTEGER NOT NULL DEFAULT 0, stop_requested INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (install, id)
    )`);
    sql.exec("CREATE INDEX IF NOT EXISTS request_receipts_expiry ON request_receipts (expires)");
    sql.exec(`CREATE TABLE IF NOT EXISTS request_legacy_unknown (
      install TEXT NOT NULL, id TEXT NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY (install, id)
    )`);
  }

  open(install: string): number {
    if (!validInstall(install)) return 0;
    const [row] = this.sql.exec(`INSERT INTO request_receipt_admission (install, generation, opened) VALUES (?, 1, 1)
      ON CONFLICT (install) DO UPDATE SET generation = generation + 1, opened = 1
      WHERE generation < ? RETURNING generation`, install, Number.MAX_SAFE_INTEGER).toArray();
    return Number(row?.generation ?? 0);
  }

  close(install: string, generation: number): void {
    if (!validInstall(install) || !validGeneration(generation)) return;
    this.sql.exec("UPDATE request_receipt_admission SET opened = 0 WHERE install = ? AND generation = ? AND opened = 1", install, generation);
  }

  current(install: string, generation: number): boolean {
    if (!validInstall(install) || !validGeneration(generation)) return false;
    return this.sql.exec("SELECT 1 FROM request_receipt_admission WHERE install = ? AND generation = ? AND opened = 1", install, generation).toArray().length > 0;
  }

  has(install: string, id: string, now = Date.now()): boolean {
    return validInstall(install) && validReceiptID(id) && validTime(now) && !!this.find(install, id.toLowerCase(), now);
  }

  legacyUnknown(install: string, id: string, now = Date.now()): boolean {
    return LEGACY_ID.test(id) && this.sql.exec("SELECT 1 FROM request_legacy_unknown WHERE install = ? AND id = ? AND expires > ?",
      install, id.toLowerCase(), now).toArray().length > 0;
  }

  markLegacyUnknown(install: string, id: string, now = Date.now()): void {
    if (!LEGACY_ID.test(id)) return;
    this.sql.exec("DELETE FROM request_legacy_unknown WHERE expires <= ?", now);
    this.sql.exec("INSERT OR REPLACE INTO request_legacy_unknown (install, id, expires) VALUES (?, ?, ?)", install, id.toLowerCase(), now + RETAIN);
    this.sql.exec(`DELETE FROM request_legacy_unknown WHERE install = ? AND id IN (
      SELECT id FROM request_legacy_unknown WHERE install = ? ORDER BY expires DESC, rowid DESC LIMIT -1 OFFSET ?
    )`, install, install, MAX_LEGACY_UNKNOWN);
  }

  reserve(install: string, generation: number, id: string, now = Date.now()): ReceiptView {
    if (!validReceiptID(id) || !validTime(now) || !this.current(install, generation)) return { state: "unknown" };
    id = id.toLowerCase();
    const prior = this.find(install, id, now);
    if (prior) {
      if (prior.run || prior.outcome || prior.generation > generation) return this.view(prior, generation);
      if (prior.generation < generation) {
        this.sql.exec("UPDATE request_receipts SET generation = ? WHERE install = ? AND id = ?", generation, install, id);
      }
      return { state: "reserved" };
    }

    this.sql.exec("DELETE FROM request_receipts WHERE expires <= ?", now);
    const inserted = this.sql.exec(`INSERT INTO request_receipts (install, id, generation, expires)
      SELECT ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM request_receipts WHERE install = ?) < ? RETURNING id`,
      install, id, generation, now + RETAIN, install, MAX_LIVE).toArray();
    return { state: inserted.length ? "reserved" : "unknown" };
  }

  submit(install: string, generation: number, id: string, now = Date.now()): string | null {
    if (!validReceiptID(id) || !validTime(now) || !this.current(install, generation)) return null;
    const [row] = this.sql.exec(`UPDATE request_receipts SET run = ?
      WHERE install = ? AND id = ? AND generation = ? AND expires > ? AND run IS NULL AND outcome IS NULL RETURNING run`,
      "rr_" + crypto.randomUUID(), install, id.toLowerCase(), generation, now).toArray();
    return typeof row?.run === "string" ? row.run : null;
  }

  status(install: string, generation: number, id: string, active: (run: string) => boolean, now = Date.now()): ReceiptView {
    if (!validReceiptID(id) || !validTime(now) || !this.current(install, generation)) return { state: "unknown" };
    const receipt = this.find(install, id.toLowerCase(), now);
    return receipt ? this.view(receipt, generation, active) : { state: "unknown" };
  }

  dispatch(run: string, now = Date.now()): boolean {
    if (!isReceiptRun(run) || !validTime(now)) return false;
    return this.sql.exec(`UPDATE request_receipts SET dispatched = 1
      WHERE run = ? AND expires > ? AND outcome IS NULL AND stop_requested = 0 RETURNING run`, run, now).toArray().length > 0;
  }

  isStopped(run: string, now = Date.now()): boolean {
    if (!isReceiptRun(run) || !validTime(now)) return false;
    return this.sql.exec("SELECT 1 FROM request_receipts WHERE run = ? AND expires > ? AND stop_requested = 1", run, now).toArray().length > 0;
  }

  openRun(run: string, now = Date.now()): boolean {
    if (!isReceiptRun(run) || !validTime(now)) return false;
    return this.sql.exec("SELECT 1 FROM request_receipts WHERE run = ? AND expires > ? AND outcome IS NULL AND stop_requested = 0", run, now).toArray().length > 0;
  }

  stop(run: string, now = Date.now()): void {
    if (isReceiptRun(run) && validTime(now)) this.stopWhere(now, run);
  }

  stopRequest(install: string, generation: number, id: string, now = Date.now()): string | null {
    if (!validInstall(install) || !validGeneration(generation) || !validReceiptID(id) || !validTime(now)) return null;
    return this.stopWhere(now, install, id.toLowerCase(), generation);
  }

  complete(run: string, outcome: ReceiptOutcome, now = Date.now()): void {
    if (!isReceiptRun(run) || !validTime(now) || (outcome !== "done" && outcome !== "error" && outcome !== "stopped")) return;
    this.sql.exec("UPDATE request_receipts SET outcome = ? WHERE run = ? AND expires > ? AND outcome IS NULL AND stop_requested = 0", outcome, run, now);
  }

  acknowledge(install: string, generation: number, id: string, now = Date.now()): void {
    if (!validReceiptID(id) || !validTime(now) || !this.current(install, generation)) return;
    this.sql.exec(`UPDATE request_receipts SET acknowledged = 1
      WHERE install = ? AND id = ? AND expires > ? AND run IS NOT NULL AND outcome IS NOT NULL AND acknowledged = 0`,
      install, id.toLowerCase(), now);
  }

  prune(now = Date.now()): number | undefined {
    if (!validTime(now)) return;
    this.sql.exec("DELETE FROM request_receipts WHERE expires <= ?", now);
    const [row] = this.sql.exec("SELECT MIN(expires) AS next FROM request_receipts").toArray();
    return typeof row?.next === "number" ? row.next : undefined;
  }

  private find(install: string, id: string, now: number): Receipt | undefined {
    return this.sql.exec(`SELECT generation, run, outcome, acknowledged, stop_requested
      FROM request_receipts WHERE install = ? AND id = ? AND expires > ?`, install, id, now).toArray()[0] as Receipt | undefined;
  }

  private view(receipt: Receipt, generation: number, active?: (run: string) => boolean): ReceiptView {
    const { run, outcome, stop_requested, acknowledged } = receipt;
    const stopped = stop_requested ? { stop_requested: true } : {};
    if (outcome) return { state: "completed", outcome, ...(run ? { run, reply_available: false, result_acknowledged: acknowledged === 1 } : {}), ...stopped };
    if (run) return { state: !stop_requested && typeof active === "function" && active(run) ? "accepted" : "unknown", run, ...stopped };
    if (receipt.generation === generation) return { state: "reserved" };
    return { state: receipt.generation < generation ? "unsent" : "unknown" };
  }

  private stopWhere(now: number, ...scope: [run: string] | [install: string, id: string, generation: number]): string | null {
    const where = scope.length === 1 ? "run = ?" : `install = ? AND id = ? AND EXISTS (
      SELECT 1 FROM request_receipt_admission AS admission
      WHERE admission.install = request_receipts.install AND admission.generation = ? AND admission.opened = 1
    )`;
    const [row] = this.sql.exec(`UPDATE request_receipts SET stop_requested = 1,
      outcome = CASE WHEN dispatched = 0 THEN 'stopped' ELSE NULL END
      WHERE ${where} AND expires > ? AND outcome IS NULL RETURNING run`, ...scope, now).toArray();
    return typeof row?.run === "string" ? row.run : null;
  }
}
