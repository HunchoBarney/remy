import { DurableObject } from "cloudflare:workers";
import type { AuditEntry } from "../shared/types.ts";

const KEEP = 10_000;

/** Every dashboard action, done or refused: who, what, on which account, and how it ended. Never a code or token. */
export class AuditLog extends DurableObject<Record<string, never>> {
  private readonly sql = this.ctx.storage.sql;

  constructor(ctx: DurableObjectState, env: Record<string, never>) {
    super(ctx, env);
    this.sql.exec("CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, target TEXT, outcome TEXT NOT NULL, detail TEXT)");
  }

  record(entry: Omit<AuditEntry, "id" | "at">): void {
    this.sql.exec("INSERT INTO audit (at, actor, action, target, outcome, detail) VALUES (?, ?, ?, ?, ?, ?)",
      Date.now(), entry.actor.slice(0, 200), entry.action.slice(0, 64), entry.target?.slice(0, 80) ?? null, entry.outcome, entry.detail?.slice(0, 200) ?? null);
    this.sql.exec("DELETE FROM audit WHERE id <= (SELECT MAX(id) FROM audit) - ?", KEEP);
  }

  list(limit: number): AuditEntry[] {
    return this.sql.exec("SELECT id, at, actor, action, target, outcome, detail FROM audit ORDER BY id DESC LIMIT ?", limit).toArray().map((row) => ({
      id: Number(row.id), at: Number(row.at), actor: row.actor as string, action: row.action as string,
      ...(row.target ? { target: row.target as string } : {}), outcome: row.outcome as AuditEntry["outcome"], ...(row.detail ? { detail: row.detail as string } : {}),
    }));
  }
}
