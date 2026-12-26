import type { Sql } from "./memory.ts";

export type RemovalTarget = { account: string; project: string; link?: string; empty?: boolean };
/** Home keeps a saved snapshot for three days; a verified receipt outlives it by a day so a reopened Home can still apply it. */
export const REMOVAL_HISTORY_MS = 4 * 24 * 60 * 60 * 1000;
/**
 * How long after its DELETE exchange settled a still-listed account counts as not removed. Composio documents that a
 * successful delete stops the account immediately, so a later listing only means the request never took effect, unless
 * it was still queued behind the client's deadline. Ten minutes is several times the 60 s client deadline plus the
 * 100 s an edge proxy holds an origin request, so no exchange we gave up on can still land after it.
 */
export const REMOVAL_GRACE_MS = 10 * 60 * 1000;
type RemovalState = "pending" | "absent" | "verified" | "released";
export type RemovalJournal = { begin(target: RemovalTarget): void; settled(): void; refused(): void; absent(empty: boolean): void };

/**
 * Each scoped removal by home and opaque key: pending from before its one DELETE is sent until a complete owned
 * inventory shows the account gone, absent until its local cleanup finishes, then a verified receipt kept for
 * REMOVAL_HISTORY_MS. A pending account is never read. A documented refusal, or a complete inventory still listing the
 * account REMOVAL_GRACE_MS after the exchange settled, releases it as not removed, so only a fresh explicit Remove can
 * send another DELETE. Nothing here ever sends one on its own.
 */
export class ConnectionRemovals {
  constructor(private readonly sql: Sql, private readonly now = () => Date.now()) {
    sql.exec(`CREATE TABLE IF NOT EXISTS connection_removal_journal (home TEXT NOT NULL, key TEXT NOT NULL, slug TEXT NOT NULL, state TEXT NOT NULL,
      target TEXT, at INTEGER NOT NULL, announced INTEGER NOT NULL DEFAULT 0, attempt TEXT, settled INTEGER, PRIMARY KEY (home, key))`);
  }

  list(home: string) {
    this.sql.exec("DELETE FROM connection_removal_journal WHERE home = ? AND state IN ('verified', 'released') AND at < ?", home, this.now() - REMOVAL_HISTORY_MS);
    return this.sql.exec("SELECT slug, key, state, target, at, announced, settled FROM connection_removal_journal WHERE home = ?", home).toArray()
      .map(({ slug, key, state, target, at, announced, settled }) => ({ slug: String(slug), key: String(key), state: String(state) as RemovalState,
        target: target ? JSON.parse(String(target)) as RemovalTarget : undefined, at: Number(at), announced: Number(announced) === 1,
        settled: settled === null || settled === undefined ? undefined : Number(settled) }));
  }

  /** The accounts and opaque keys whose removal isn't resolved, which nothing may read. */
  unresolved(home: string) {
    const rows = this.sql.exec("SELECT key, slug, target FROM connection_removal_journal WHERE home = ? AND state IN ('pending', 'absent')", home).toArray()
      .map(({ key, slug, target }) => ({ key: String(key), slug: String(slug), target: JSON.parse(String(target)) as RemovalTarget }));
    return { keys: new Set(rows.map(({ key }) => key)), accounts: new Set(rows.map(({ target }) => target.account)),
      apps: new Set(rows.flatMap(({ slug, target }) => target.link ? [] : [slug])),
      links: new Set(rows.flatMap(({ target }) => target.link ? [target.link] : [])) };
  }

  journal(home: string, slug: string, key: string, link?: string): RemovalJournal {
    const attempt = crypto.randomUUID();
    let target: RemovalTarget | undefined;
    const pending = "home = ? AND key = ? AND attempt = ? AND state = 'pending'";
    return {
      begin: (begun) => {
        target = { ...begun, ...(link ? { link } : {}) };
        this.sql.exec("INSERT OR REPLACE INTO connection_removal_journal (home, key, slug, state, target, at, announced, attempt, settled) VALUES (?, ?, ?, 'pending', ?, ?, 0, ?, NULL)",
          home, key, slug, JSON.stringify(target), this.now(), attempt);
      },
      settled: () => { this.sql.exec(`UPDATE connection_removal_journal SET settled = ? WHERE settled IS NULL AND ${pending}`, this.now(), home, key, attempt); },
      refused: () => { this.sql.exec(`UPDATE connection_removal_journal SET state = 'released', at = ? WHERE ${pending}`, this.now(), home, key, attempt); },
      absent: (empty) => {
        if (target) this.sql.exec(`UPDATE connection_removal_journal SET state = 'absent', target = ? WHERE ${pending}`, JSON.stringify({ ...target, empty }), home, key, attempt);
      },
    };
  }

  /** A complete owned inventory still lists the account after its exchange settled and the grace passed: it wasn't removed. */
  notRemoved(home: string, key: string) {
    this.sql.exec("UPDATE connection_removal_journal SET state = 'released', at = ? WHERE home = ? AND key = ? AND state = 'pending'", this.now(), home, key);
  }

  absent(home: string, key: string, target: RemovalTarget) {
    this.sql.exec("UPDATE connection_removal_journal SET state = 'absent', target = ? WHERE home = ? AND key = ? AND state = 'pending'", JSON.stringify(target), home, key);
  }

  verified(home: string, key: string) {
    this.sql.exec("UPDATE connection_removal_journal SET state = 'verified', target = NULL, at = ?, announced = 0 WHERE home = ? AND key = ? AND state = 'absent'", this.now(), home, key);
  }

  announced(home: string, keys: string[]) {
    for (const key of keys) this.sql.exec("UPDATE connection_removal_journal SET announced = 1 WHERE home = ? AND key = ? AND state = 'verified'", home, key);
  }
}
