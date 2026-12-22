import type { Sql } from "./memory.ts";

/** What was still open: a request being answered or waiting its turn, one that had started a change, or a card waiting for his yes. */
export type OpenState = "working" | "changing" | "card";
export interface OpenChat {
  run: string;
  node: string;
  /** The turn holding what he asked. */
  turn: string;
  /** Whether asking those same words again would ask the same thing. */
  repeats: boolean;
  state: OpenState;
  at: number;
  /** The id of the card waiting for his yes, or the one he said yes to. */
  card?: string;
}

/** The Chat requests without an answer yet. The runs and cards themselves are only in memory, so whatever is still here when a home starts was cut off: by a restart, or, for a card, also by the home going to sleep while it waited. */
export class OpenChats {
  private gone = false;

  constructor(private readonly sql: Sql) {
    sql.exec(`CREATE TABLE IF NOT EXISTS open_chats (run TEXT PRIMARY KEY, node TEXT NOT NULL, turn TEXT NOT NULL,
      repeats INTEGER NOT NULL, state TEXT NOT NULL, at INTEGER NOT NULL, card TEXT)`);
  }

  put({ run, node, turn, repeats, state, at, card }: OpenChat): void {
    if (!this.gone) this.sql.exec("INSERT OR REPLACE INTO open_chats (run, node, turn, repeats, state, at, card) VALUES (?, ?, ?, ?, ?, ?, ?)", run, node, turn, repeats ? 1 : 0, state, at, card ?? null);
  }

  /** A change is about to go out, so a restart from here on can't say it didn't. */
  changing(run: string): void {
    if (!this.gone) this.sql.exec("UPDATE open_chats SET state = 'changing' WHERE run = ? AND state = 'working'", run);
  }

  /** Forgets a request that ended; with `state`, only while it is still in that one. */
  end(run: string, state?: OpenState): void {
    if (this.gone) return;
    if (state) this.sql.exec("DELETE FROM open_chats WHERE run = ? AND state = ?", run, state);
    else this.sql.exec("DELETE FROM open_chats WHERE run = ?", run);
  }

  /** What was cut off, oldest first, once: all of it except the run whose card was itself kept. */
  take(kept?: string): OpenChat[] {
    const rows = this.sql.exec("SELECT * FROM open_chats WHERE run IS NOT ? ORDER BY CAST(turn AS INTEGER), at", kept ?? null).toArray();
    this.sql.exec("DELETE FROM open_chats WHERE run IS NOT ?", kept ?? null);
    return rows.map((row) => ({ run: String(row.run), node: String(row.node), turn: String(row.turn), repeats: row.repeats === 1, state: row.state as OpenState, at: Number(row.at), ...(row.card ? { card: String(row.card) } : {}) }));
  }

  /** The home was wiped, and its tables with it. */
  close(): void {
    this.gone = true;
  }
}

/** What he's told about a request that was cut off. */
export function cutOffReply(asked: string, state: OpenState): string {
  const line = asked.replace(/\s+/g, " ").trim();
  const words = [...line].length > 90 ? [...line].slice(0, 89).join("").trimEnd() + "…" : line;
  if (state === "card") return `I lost the card for “${words}”. It wasn’t approved, so nothing on it was sent or changed.`;
  if (state === "changing") return `I restarted while I was working on “${words}”. A change may already have gone through, so check before asking again.`;
  return `I restarted before I could answer “${words}”.`;
}
