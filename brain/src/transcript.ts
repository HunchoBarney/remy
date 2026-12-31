import { mentionsForgotten, type Sql } from "./memory.ts";
import type { Source } from "./sources.ts";

/** One line of the chat the Home window shows: what the person said or what Remy answered. */
export interface Turn {
  id: string;
  /** The conversation it belongs to: turns with no gap longer than an hour between them. */
  conversation: string;
  at: number;
  who: "you" | "remy";
  via?: "voice" | "typed";
  text: string;
  /** The same answer with its bold, links and headings as Markdown, when `text` had to leave some out. */
  markdown?: string;
  /** What Remy did, and the id of the device each action ran on (as in the home's device list) where a device ran it. */
  actions?: { summary: string; device_id?: string }[];
  /** The web pages a Remy answer took its facts from. */
  sources?: Source[];
  /** The turn whose question went unanswered, when he can ask it again as it was. */
  again?: string;
}

/** A gap longer than this starts a new conversation, the same hour after which the model forgets the chat. */
export const CONVERSATION_GAP_MS = 60 * 60 * 1000;
const PAGE = 50;

/**
 * The home's chat transcript, kept until the person deletes it: a turn, a
 * conversation, or everything with "forget everything". Each turn records the
 * Supermemory exchange it was learned into, so deleting it unlearns that too.
 */
export class Transcript {
  constructor(private readonly sql: Sql, private readonly now: () => number = Date.now) {
    sql.exec(`CREATE TABLE IF NOT EXISTS transcript (seq INTEGER PRIMARY KEY AUTOINCREMENT, conversation TEXT NOT NULL, at INTEGER NOT NULL,
      who TEXT NOT NULL, via TEXT, text TEXT NOT NULL, actions TEXT, exchange TEXT)`);
    for (const column of ["sources", "markdown", "again"]) try {
      sql.exec(`ALTER TABLE transcript ADD COLUMN ${column} TEXT`);
    } catch (error) {
      if (!/duplicate column/i.test(String(error))) throw error;
    }
  }

  add(turn: { who: Turn["who"]; via?: Turn["via"]; text: string; markdown?: string; actions?: string[]; ranOn?: ReadonlyMap<number, string>; sources?: Source[]; again?: string }): Turn {
    const at = this.now();
    const last = this.sql.exec("SELECT conversation, at FROM transcript ORDER BY seq DESC LIMIT 1").toArray()[0];
    const conversation = last && at - Number(last.at) <= CONVERSATION_GAP_MS ? String(last.conversation) : `c${at}`;
    const actions = turn.actions?.length ? JSON.stringify(turn.actions.map((summary, n) => {
      const device = turn.ranOn?.get(n);
      return device ? { summary, device_id: device } : { summary };
    })) : null;
    const seq = this.sql.exec("INSERT INTO transcript (conversation, at, who, via, text, actions, sources, markdown, again) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq",
      conversation, at, turn.who, turn.via ?? "", turn.text, actions ?? "", turn.sources?.length ? JSON.stringify(turn.sources) : "", turn.markdown ?? "", turn.again ?? "").toArray()[0].seq;
    return this.get(String(seq))!;
  }

  /** Records the Supermemory exchange these turns were learned into. */
  learned(turns: string[], exchange: string): void {
    for (const id of turns) this.sql.exec("UPDATE transcript SET exchange = ? WHERE seq = ?", exchange, Number(id));
  }

  get(id: string): Turn | undefined {
    const row = this.sql.exec("SELECT * FROM transcript WHERE seq = ?", Number(id)).toArray()[0];
    return row && toTurn(row);
  }

  /** The newest turns before `before` (all of them when it's unset), oldest first, and whether older ones remain. */
  page(options: { before?: string; limit?: number; conversation?: string } = {}): { turns: Turn[]; more: boolean } {
    const limit = Math.max(1, Math.min(PAGE, Math.floor(Number(options.limit) || PAGE)));
    const before = options.before ? Number(options.before) : Number.MAX_SAFE_INTEGER;
    const rows = options.conversation
      ? this.sql.exec("SELECT * FROM transcript WHERE seq < ? AND conversation = ? ORDER BY seq DESC LIMIT ?", before, options.conversation, limit + 1).toArray()
      : this.sql.exec("SELECT * FROM transcript WHERE seq < ? ORDER BY seq DESC LIMIT ?", before, limit + 1).toArray();
    return { turns: rows.slice(0, limit).reverse().map(toTurn), more: rows.length > limit };
  }

  /** Deletes these turns, or a whole conversation; returns the deleted turns' ids and the exchanges they were learned into. */
  remove(options: { turns?: string[]; conversation?: string }): { turns: Turn[]; exchanges: string[] } {
    const rows = [
      ...(options.turns ?? []).flatMap((id) => this.sql.exec("SELECT * FROM transcript WHERE seq = ?", Number(id)).toArray()),
      ...(options.conversation ? this.sql.exec("SELECT * FROM transcript WHERE conversation = ?", options.conversation).toArray() : []),
    ];
    return this.drop(rows);
  }

  /** Deletes every turn that mentions one of `forgotten`, so a forget reaches the chat too. */
  removeMentioning(forgotten: string[]): { turns: Turn[]; exchanges: string[] } {
    if (!forgotten.length) return { turns: [], exchanges: [] };
    return this.drop(this.sql.exec("SELECT * FROM transcript").toArray().filter((row) => {
      const fields = [String(row.text), String(row.markdown ?? "")];
      return mentionsForgotten(fields.join("\n"), forgotten, fields);
    }));
  }

  clear(): { turns: Turn[]; exchanges: string[] } {
    return this.drop(this.sql.exec("SELECT * FROM transcript").toArray());
  }

  private drop(rows: Record<string, unknown>[]): { turns: Turn[]; exchanges: string[] } {
    const turns = [...new Map(rows.map((row) => [Number(row.seq), toTurn(row)])).values()];
    for (const turn of turns) this.sql.exec("DELETE FROM transcript WHERE seq = ?", Number(turn.id));
    const exchanges = [...new Set(rows.map((row) => String(row.exchange ?? "")).filter(Boolean))];
    return { turns, exchanges };
  }
}

function toTurn(row: Record<string, unknown>): Turn {
  const turn: Turn = { id: String(row.seq), conversation: String(row.conversation), at: Number(row.at), who: row.who as Turn["who"], text: String(row.text) };
  if (row.via) turn.via = row.via as Turn["via"];
  if (row.actions) turn.actions = JSON.parse(String(row.actions));
  if (row.markdown) turn.markdown = String(row.markdown);
  if (row.sources) turn.sources = JSON.parse(String(row.sources));
  if (row.again) turn.again = String(row.again);
  return turn;
}
