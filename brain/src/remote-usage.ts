import type { Sql } from "./memory.ts";

export const REMOTE_CONSEQUENTIAL_PER_HOUR = 10;
const HOUR = 60 * 60 * 1000;

export class RemoteUsage {
  constructor(private readonly sql: Sql) {
    sql.exec("CREATE TABLE IF NOT EXISTS remote_yes_usage (install TEXT NOT NULL, at INTEGER NOT NULL)");
    sql.exec("CREATE INDEX IF NOT EXISTS remote_yes_by_install ON remote_yes_usage (install, at)");
    sql.exec("CREATE TABLE IF NOT EXISTS remote_yes_push (day TEXT PRIMARY KEY)");
  }

  atLimit(install: string, now = Date.now()): boolean {
    const row = this.sql.exec("SELECT count(*) AS n FROM remote_yes_usage WHERE install = ? AND at > ?", install, now - HOUR).toArray()[0];
    return Number(row?.n) >= REMOTE_CONSEQUENTIAL_PER_HOUR;
  }

  record(install: string, payment: boolean, now: number): boolean {
    if (!payment && this.atLimit(install, now)) return false;
    this.sql.exec("DELETE FROM remote_yes_usage WHERE at <= ?", now - HOUR);
    this.sql.exec("INSERT INTO remote_yes_usage (install, at) VALUES (?, ?)", install, now);
    return true;
  }

  firstPush(now: number): boolean {
    const day = new Date(now).toISOString().slice(0, 10);
    this.sql.exec("DELETE FROM remote_yes_push WHERE day < ?", day);
    return this.sql.exec("INSERT OR IGNORE INTO remote_yes_push (day) VALUES (?) RETURNING day", day).toArray().length === 1;
  }
}
