import { DurableObject } from "cloudflare:workers";
import type { AuditEntry } from "../shared/types.ts";
import type { Passkey, Pending } from "./store.ts";

const KEEP = 10_000;

/** The dashboard's one Durable Object: the audit log (never a code or token), the owner's passkeys, challenges and step-up grants. */
export class AdminStore extends DurableObject<Record<string, never>> {
  private readonly sql = this.ctx.storage.sql;

  constructor(ctx: DurableObjectState, env: Record<string, never>) {
    super(ctx, env);
    for (const table of ["challenges", "grants"]) {
      if (!this.sql.exec(`PRAGMA table_info(${table})`).toArray().some((column) => column.name === "body")) this.sql.exec(`DROP TABLE IF EXISTS ${table}`);
    }
    this.sql.exec("CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, target TEXT, outcome TEXT NOT NULL, detail TEXT)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS passkeys (id TEXT PRIMARY KEY, public_key TEXT NOT NULL, counter INTEGER NOT NULL, transports TEXT, at INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS challenges (session TEXT PRIMARY KEY, challenge TEXT NOT NULL, kind TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL, body TEXT NOT NULL, expires INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS grants (session TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL, body TEXT NOT NULL, until INTEGER NOT NULL, PRIMARY KEY (session, action, target))");
    this.sql.exec("CREATE TABLE IF NOT EXISTS enroll_used (hash TEXT PRIMARY KEY, at INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS marks (kind TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (kind, id))");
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

  passkeys(): Passkey[] {
    return this.sql.exec("SELECT id, public_key, counter, transports, at FROM passkeys ORDER BY at").toArray().map((row) => ({
      id: row.id as string, publicKey: row.public_key as string, counter: Number(row.counter), at: Number(row.at),
      ...(row.transports ? { transports: JSON.parse(row.transports as string) as string[] } : {}),
    }));
  }

  addPasskey(passkey: Passkey): void {
    this.sql.exec("INSERT INTO passkeys (id, public_key, counter, transports, at) VALUES (?, ?, ?, ?, ?)",
      passkey.id, passkey.publicKey, passkey.counter, passkey.transports ? JSON.stringify(passkey.transports) : null, passkey.at);
  }

  enrollUsed(hash: string): boolean {
    return this.sql.exec("SELECT 1 FROM enroll_used WHERE hash = ?", hash).toArray().length > 0;
  }

  claimEnroll(hash: string): boolean {
    return this.sql.exec("INSERT INTO enroll_used (hash, at) VALUES (?, ?) ON CONFLICT DO NOTHING RETURNING hash", hash, Date.now()).toArray().length > 0;
  }

  replacePasskeys(passkey: Passkey): void {
    this.sql.exec("DELETE FROM passkeys");
    this.addPasskey(passkey);
  }

  setCounter(id: string, counter: number): void {
    this.sql.exec("UPDATE passkeys SET counter = ? WHERE id = ?", counter, id);
  }

  putChallenge(session: string, pending: Pending, expires: number): void {
    this.sql.exec("DELETE FROM challenges WHERE expires < ?", Date.now());
    this.sql.exec("INSERT OR REPLACE INTO challenges (session, challenge, kind, action, target, body, expires) VALUES (?, ?, ?, ?, ?, ?, ?)",
      session, pending.challenge, pending.kind, pending.action, pending.target, pending.body, expires);
  }

  takeChallenge(session: string, now: number): Pending | null {
    const row = this.sql.exec("SELECT challenge, kind, action, target, body, expires FROM challenges WHERE session = ?", session).toArray()[0];
    this.sql.exec("DELETE FROM challenges WHERE session = ?", session);
    return row && Number(row.expires) >= now
      ? { challenge: row.challenge as string, kind: row.kind as Pending["kind"], action: row.action as string, target: row.target as string, body: row.body as string }
      : null;
  }

  marked(kind: "read" | "seen"): Set<string> {
    return new Set(this.sql.exec("SELECT id FROM marks WHERE kind = ?", kind).toArray().map((row) => row.id as string));
  }

  mark(kind: "read" | "seen", ids: string[]): void {
    const now = Date.now();
    for (const id of ids.slice(0, 500)) this.sql.exec("INSERT OR IGNORE INTO marks (kind, id, at) VALUES (?, ?, ?)", kind, id.slice(0, 64), now);
    this.sql.exec("DELETE FROM marks WHERE at < ?", now - 90 * 86_400_000);
  }

  grant(session: string, action: string, target: string, body: string, until: number): void {
    this.sql.exec("DELETE FROM grants WHERE until < ?", Date.now());
    this.sql.exec("INSERT OR REPLACE INTO grants (session, action, target, body, until) VALUES (?, ?, ?, ?, ?)", session, action, target, body, until);
  }

  consumeGrant(session: string, action: string, target: string, body: string, now: number): boolean {
    const row = this.sql.exec("SELECT body, until FROM grants WHERE session = ? AND action = ? AND target = ?", session, action, target).toArray()[0];
    this.sql.exec("DELETE FROM grants WHERE session = ? AND action = ? AND target = ?", session, action, target);
    return row?.body === body && Number(row.until) >= now;
  }
}
