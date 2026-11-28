import { DurableObject } from "cloudflare:workers";
import type { AuditEntry } from "../shared/types.ts";
import type { ChallengeKind, Passkey } from "./store.ts";

const KEEP = 10_000;

/** The dashboard's one Durable Object: the audit log (never a code or token), the owner's passkeys, challenges and step-up grants. */
export class AdminStore extends DurableObject<Record<string, never>> {
  private readonly sql = this.ctx.storage.sql;

  constructor(ctx: DurableObjectState, env: Record<string, never>) {
    super(ctx, env);
    this.sql.exec("CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, target TEXT, outcome TEXT NOT NULL, detail TEXT)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS passkeys (id TEXT PRIMARY KEY, public_key TEXT NOT NULL, counter INTEGER NOT NULL, transports TEXT, at INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS challenges (session TEXT PRIMARY KEY, challenge TEXT NOT NULL, kind TEXT NOT NULL, expires INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS grants (session TEXT PRIMARY KEY, until INTEGER NOT NULL)");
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

  setCounter(id: string, counter: number): void {
    this.sql.exec("UPDATE passkeys SET counter = ? WHERE id = ?", counter, id);
  }

  putChallenge(session: string, challenge: string, kind: ChallengeKind, expires: number): void {
    this.sql.exec("DELETE FROM challenges WHERE expires < ?", Date.now());
    this.sql.exec("INSERT OR REPLACE INTO challenges (session, challenge, kind, expires) VALUES (?, ?, ?, ?)", session, challenge, kind, expires);
  }

  takeChallenge(session: string, now: number): { challenge: string; kind: ChallengeKind } | null {
    const row = this.sql.exec("SELECT challenge, kind, expires FROM challenges WHERE session = ?", session).toArray()[0];
    this.sql.exec("DELETE FROM challenges WHERE session = ?", session);
    return row && Number(row.expires) >= now ? { challenge: row.challenge as string, kind: row.kind as ChallengeKind } : null;
  }

  grant(session: string, until: number): void {
    this.sql.exec("DELETE FROM grants WHERE until < ?", Date.now());
    this.sql.exec("INSERT OR REPLACE INTO grants (session, until) VALUES (?, ?)", session, until);
  }

  granted(session: string, now: number): boolean {
    return Number(this.sql.exec("SELECT until FROM grants WHERE session = ?", session).toArray()[0]?.until ?? 0) >= now;
  }
}
