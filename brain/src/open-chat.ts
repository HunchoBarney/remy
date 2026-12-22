import type { Sql } from "./memory.ts";

/** What was still open: a request being answered or waiting its turn, or a card waiting for his yes. */
export type OpenState = "working" | "card";
export interface OpenChat {
  run: string;
  node: string;
  /** The turn holding what he asked. */
  turn: string;
  /** Whether asking those same words again would ask the same thing. */
  repeats: boolean;
  /** Whether a change may already have gone out for it, before a card too. */
  changed: boolean;
  state: OpenState;
  at: number;
  /** The id of the card waiting for his yes, or the one he said yes to. */
  card?: string;
}

/** The Chat requests without an answer yet. The runs and cards themselves are only in memory, so whatever is still here when a home starts was cut off. */
export class OpenChats {
  private gone = false;
  /** How many changes each request here has let out. */
  private readonly changes = new Map<string, number>();

  constructor(private readonly sql: Sql) {
    sql.exec(`CREATE TABLE IF NOT EXISTS open_chats (run TEXT PRIMARY KEY, node TEXT NOT NULL, turn TEXT NOT NULL,
      repeats INTEGER NOT NULL, changed INTEGER NOT NULL, state TEXT NOT NULL, at INTEGER NOT NULL, card TEXT)`);
  }

  put({ run, node, turn, repeats, changed, state, at, card }: OpenChat): void {
    if (this.gone) return;
    this.changes.set(run, changed ? 1 : 0);
    this.sql.exec("INSERT OR REPLACE INTO open_chats (run, node, turn, repeats, changed, state, at, card) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", run, node, turn, repeats ? 1 : 0, changed ? 1 : 0, state, at, card ?? null);
  }

  /** A change is about to go out, so a restart from here on can't say it didn't. Returns what to call if it turns out that nothing was done, as when the Mac asks first. */
  changing(run: string): () => void {
    const add = (by: number) => {
      const before = this.changes.get(run);
      if (this.gone || before === undefined) return;
      this.changes.set(run, before + by);
      if (!before || before + by === 0) this.sql.exec("UPDATE open_chats SET changed = ? WHERE run = ?", before + by ? 1 : 0, run);
    };
    add(1);
    return () => add(-1);
  }

  changed(run: string): boolean {
    return Boolean(this.changes.get(run));
  }

  /** Forgets a request that ended. */
  end(run: string): void {
    this.changes.delete(run);
    if (!this.gone) this.sql.exec("DELETE FROM open_chats WHERE run = ?", run);
  }

  /** Forgets the card a request waited on, unless it has gone on since. */
  endCard(run: string): void {
    if (!this.gone && this.sql.exec("DELETE FROM open_chats WHERE run = ? AND state = 'card' RETURNING run", run).toArray().length) this.changes.delete(run);
  }

  /** What was cut off, oldest first, once: all of it except the run whose card was itself kept. */
  take(kept?: string): OpenChat[] {
    const rows = this.sql.exec("SELECT * FROM open_chats WHERE run IS NOT ? ORDER BY CAST(turn AS INTEGER), at", kept ?? null).toArray();
    this.sql.exec("DELETE FROM open_chats WHERE run IS NOT ?", kept ?? null);
    return rows.map((row) => ({ run: String(row.run), node: String(row.node), turn: String(row.turn), repeats: row.repeats === 1, changed: row.changed === 1, state: row.state as OpenState, at: Number(row.at), ...(row.card ? { card: String(row.card) } : {}) }));
  }

  /** The home was wiped, and its tables with it. */
  close(): void {
    this.gone = true;
  }
}

/** What he's told about a request that was cut off. */
export function cutOffReply(asked: string, { state, changed }: Pick<OpenChat, "state" | "changed">): string {
  const line = asked.replace(/\s+/g, " ").trim();
  const words = [...line].length > 90 ? [...line].slice(0, 89).join("").trimEnd() + "…" : line;
  if (state === "card") return `I lost the card for “${words}”. It wasn’t approved, so nothing on it was sent or changed.${changed ? " Something I did before it may already have gone through, so check before asking again." : ""}`;
  if (changed) return `I restarted while I was working on “${words}”. A change may already have gone through, so check before asking again.`;
  return `I restarted before I could answer “${words}”.`;
}
