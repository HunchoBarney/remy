import type { Sql } from "./memory.ts";

export const REMOTE_CONSEQUENTIAL_PER_HOUR = 10;
const HOUR = 60 * 60 * 1000;

export class RemoteUsage {
  private readonly pushing = new Set<string>();

  constructor(private readonly sql: Sql) {
    sql.exec("CREATE TABLE IF NOT EXISTS remote_yes_usage (install TEXT NOT NULL, at INTEGER NOT NULL)");
    sql.exec("CREATE INDEX IF NOT EXISTS remote_yes_by_install ON remote_yes_usage (install, at)");
    sql.exec("CREATE TABLE IF NOT EXISTS remote_yes_push_sent (install TEXT NOT NULL, day TEXT NOT NULL, PRIMARY KEY (install, day))");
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

  async pushOnce(install: string, now: number, send: () => Promise<boolean>): Promise<void> {
    const day = new Date(now).toISOString().slice(0, 10);
    const key = install + ":" + day;
    if (this.pushing.has(key) || this.sql.exec("SELECT 1 FROM remote_yes_push_sent WHERE install = ? AND day = ?", install, day).toArray().length > 0) return;
    this.pushing.add(key);
    try {
      if (await send()) {
        this.sql.exec("DELETE FROM remote_yes_push_sent WHERE day < ?", day);
        this.sql.exec("INSERT OR IGNORE INTO remote_yes_push_sent (install, day) VALUES (?, ?)", install, day);
      }
    } finally {
      this.pushing.delete(key);
    }
  }
}
