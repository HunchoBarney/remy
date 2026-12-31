import { passportFromFact } from "./mail-research.ts";

/**
 * What Remy remembers about the person: preferences, people, places,
 * routines and anything they asked it to remember. The agent sees it only
 * through this interface: the home's SQLite facts, or Supermemory on top of
 * them (src/supermemory.ts).
 */
export interface Memory {
  /** Facts that matter for `query`, best first, at most `limit`; an empty query lists the newest. */
  recall(query: string, limit: number): Promise<Fact[]>;
  /** Saves a fact, or refreshes the same fact said again; `replaces` drops the facts it supersedes. */
  remember(text: string, kind: FactKind, replaces?: number[]): Promise<Fact>;
  /** Drops these facts, or every fact when `ids` is "all"; returns what was dropped. */
  forget(ids: number[] | "all"): Promise<Fact[]>;
  /** Forgets what is about `topic`, by meaning where the store can; returns what was forgotten. */
  forgetAbout(topic: string): Promise<string[]>;
  /** The note a request carries: what's worth knowing about the person for `query`. */
  context(query: string): Promise<string>;
  /**
   * Hands one finished exchange to the store to learn from; `timeZone` dates it in the person's day,
   * and `facts` are the ids remembered in it, so forgetting one of them also reaches the exchange.
   * Returns the stored exchange's id, if the store keeps one.
   */
  learn(exchange: string, timeZone: string, facts?: number[]): string | undefined;
  /** Deletes these stored exchanges and what was learned from them, as when the person deletes them from the chat. */
  unlearn(exchanges: string[]): void;
  /** The Memory page: saved facts and what the store learned from conversations, best first for `query`, newest first without one. */
  list(query: string, limit: number): Promise<MemoryItem[]>;
  /** Forgets learned memories by id; returns how many went and the text of those it could confirm. */
  forgetLearned(ids: string[]): Promise<{ count: number; texts: string[] }>;
}

/** What Remy never keeps: passwords, codes, card and social security numbers. */
export const SECRETS = /\b(passwords?|passcodes?|pins?|(?:pin|door|gate|garage|alarm|lock|access|security|verification|one[- ]time) codes?|card numbers?|cvv|ssn|social security)\b/i;

export const FACT_KINDS = ["preference", "person", "place", "routine", "note"] as const;
export type FactKind = (typeof FACT_KINDS)[number];

export interface Fact { id: number; kind: FactKind; text: string; at: number; fromNote?: true }

/** One entry on the Memory page: a fact saved with remember (`fact-<id>`), or something learned from conversations (the store's own id). */
export interface MemoryItem { id: string; kind: FactKind; text: string; at: number; source: "saved" | "learned"; fromNote?: true }

export const saved = (fact: Fact): MemoryItem => ({ ...fact, id: `fact-${fact.id}`, source: "saved" });

/** The part of a Durable Object's `ctx.storage.sql` the store uses. */
export interface Sql {
  /** How much the home's storage holds, in bytes. */
  readonly databaseSize?: number;
  exec(query: string, ...bindings: (string | number | null)[]): { toArray(): Record<string, unknown>[] };
}

const STOP = new Set([
  "the", "and", "for", "you", "your", "what", "who", "whats", "where", "when", "how", "does", "did", "are", "was", "is",
  "about", "that", "this", "with", "from", "have", "has", "remy", "please", "can", "could", "would", "tell", "me", "my",
  "mine", "its", "it's", "do", "of", "to", "in", "on", "at", "a", "an", "i", "im", "i'm",
  "he", "his", "him", "she", "her", "hers", "they", "them", "their", "user",
]);

/** The words of `text` worth matching on: lower case, no punctuation, no filler, a trailing plural s dropped. */
export function keywords(text: string): Set<string> {
  return new Set(text.toLowerCase().replace(/[^a-z0-9' ]/g, " ").split(/\s+/)
    .map((word) => word.replace(/'s$/, "").replace(/'/g, ""))
    .filter((word) => word.length > 1 && !STOP.has(word))
    .map((word) => (word.length > 3 && word.endsWith("s") ? word.slice(0, -1) : word)));
}

const row = (r: Record<string, unknown>): Fact => ({
  id: Number(r.id), kind: r.kind as FactKind, text: String(r.text), at: Number(r.at), ...(r.from_note ? { fromNote: true } : {}),
});

/** Memory in the home Durable Object's SQLite: one `facts` table. */
export class SqlMemory implements Memory {
  constructor(readonly sql: Sql, private readonly now: () => number = Date.now) {
    sql.exec("CREATE TABLE IF NOT EXISTS facts (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL)");
    try {
      sql.exec("ALTER TABLE facts ADD COLUMN from_note INTEGER NOT NULL DEFAULT 0");
    } catch (error) {
      if (!/duplicate column/i.test(String(error))) throw error;
    }
  }

  private all(): Fact[] {
    return this.sql.exec("SELECT id, kind, text, at, from_note FROM facts ORDER BY at DESC, id DESC").toArray().map(row);
  }

  async recall(query: string, limit: number): Promise<Fact[]> {
    const wanted = keywords(query);
    const score = (fact: Fact) => [...keywords(fact.text)].filter((word) => wanted.has(word)).length;
    return this.all()
      .map((fact, newest) => ({ fact, newest, score: score(fact) }))
      .sort((a, b) => b.score - a.score || a.newest - b.newest)
      .slice(0, limit)
      .map(({ fact }) => fact);
  }

  async remember(text: string, kind: FactKind, replaces: number[] = [], options?: { fromNote: true }): Promise<Fact> {
    const clean = text.trim().replace(/\s+/g, " ");
    const facts = this.all();
    const same = facts.find((fact) => fact.text.toLowerCase() === clean.toLowerCase());
    const fromNote = options?.fromNote || same?.fromNote || facts.some((fact) => fact.fromNote && replaces.includes(fact.id));
    for (const id of replaces) if (id !== same?.id) this.sql.exec("DELETE FROM facts WHERE id = ?", id);
    const at = this.now();
    if (same) {
      if (options?.fromNote) kind = same.kind;
      const spelling = replaces.includes(same.id) ? clean : same.text;
      const [updated] = this.sql.exec("UPDATE facts SET kind = ?, text = ?, at = ?, from_note = ? WHERE id = ? RETURNING id, kind, text, at, from_note", kind, spelling, at, Number(fromNote), same.id)
        .toArray().map(row);
      return updated;
    }
    const [inserted] = this.sql.exec("INSERT INTO facts (kind, text, at, from_note) VALUES (?, ?, ?, ?) RETURNING id, kind, text, at, from_note", kind, clean, at, Number(fromNote))
      .toArray().map(row);
    return inserted;
  }

  async forget(ids: number[] | "all"): Promise<Fact[]> {
    const gone = this.all().filter((fact) => ids === "all" || ids.includes(fact.id));
    for (const fact of gone) this.sql.exec("DELETE FROM facts WHERE id = ?", fact.id);
    return gone;
  }

  /** Here "about" means the fact shares the topic's words. */
  async forgetAbout(topic: string): Promise<string[]> {
    const about = this.all().filter((fact) => mentionsForgotten(fact.text, [topic]));
    return (await this.forget(about.map((fact) => fact.id))).map((fact) => fact.text);
  }

  async context(query: string): Promise<string> {
    return factsNote(await this.recall(query, 15));
  }

  learn(): undefined {}

  unlearn(): void {}

  /** Here a search keeps the facts that share a word with `query`. */
  async list(query: string, limit: number): Promise<MemoryItem[]> {
    const wanted = keywords(query);
    return (await this.recall(query, limit)).filter((fact) => !wanted.size || [...keywords(fact.text)].some((word) => wanted.has(word))).map(saved);
  }

  async forgetLearned(): Promise<{ count: number; texts: string[] }> {
    return { count: 0, texts: [] };
  }
}

/**
 * Whether `text` mentions one of the forgotten facts: it shares two of the
 * fact's words (all of them for a one-word fact), so a forgotten fact can't
 * come back from the conversation history.
 */
export function mentionsForgotten(text: string, forgotten: string[]): boolean {
  const words = keywords(text);
  return forgotten.some((fact) => {
    const wanted = keywords(fact);
    if (wanted.size) return [...wanted].filter((word) => words.has(word)).length >= Math.min(2, wanted.size);
    const literal = fact.trim().normalize().replace(/\s+/g, " ");
    if (!literal || !/[^\x00-\x7f]/.test(literal)) return false;
    const line = text.trim().normalize().replace(/\s+/g, " ");
    return line === literal || (Array.from(literal).length > 1 && line.includes(literal));
  });
}

/** The words a history item says: its text content, without the item's JSON keys such as "user", "message" or "text". */
export function itemText(item: unknown): string {
  const content = (item as { content?: unknown })?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (typeof part?.text === "string" ? part.text : "")).join(" ");
}

/** The facts a request carries, one per line with its id so the agent can forget or replace it. */
export function factsNote(facts: Fact[]): string {
  const shared = facts.filter((fact) => !passportFromFact(fact.text));
  return shared.length
    ? `What you remember about the person (id, kind, fact):\n${shared.map((f) => `#${f.id} ${f.kind}: ${f.text}`).join("\n")}`
    : "";
}
