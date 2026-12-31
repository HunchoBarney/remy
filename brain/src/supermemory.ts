import { type Fact, type FactKind, factsNote, type Memory, type MemoryItem, keywords, mentionsForgotten, SECRETS, type SqlMemory } from "./memory.ts";
import { passportFromFact } from "./mail-research.ts";

/** The day `at` falls on in `timeZone`, as YYYY-MM-DD. */
export function localDay(at: number, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
  } catch {
    return new Date(at).toISOString().slice(0, 10);
  }
}

/**
 * Memory in Supermemory, on top of the home's SQLite facts. Each home is one
 * Supermemory namespace. The facts table stays the exact record: each eligible fact
 * is also a Supermemory document (`fact-<id>`), so the profile and search
 * see it, and switching vendors never starts from zero. Each finished
 * exchange goes in as its own conversation document, which is what the
 * profile learns from, and the home keeps a copy of each so a forget can
 * find the exchanges that mention what was forgotten and delete them, with
 * what was learned from them: no raw text of a forgotten fact stays behind.
 * Reads on the request path wait at most READ_MS and fall back to the local
 * facts; writes run after the reply.
 */
const API = "https://api.supermemory.ai";
const READ_MS = 400;
/** How long "forget about X" waits for Supermemory before queueing the forget for retry. */
const FORGET_MS = 1500;
/** The most of one exchange Supermemory takes in, which it bills by size. */
const EXCHANGE_CHARS = 8000;
const PROFILE_TTL_MS = 10 * 60 * 1000;
/** How long the Memory page waits for what Supermemory learned before showing the saved facts alone. */
const LIST_MS = 3000;
/** How many learned memories the home keeps the text of, as the Memory page last showed them, so a forget Supermemory can't confirm still finds what mentions them. */
const LISTED_KEPT = 1000;

interface Entry { id: string; memory?: string }
interface Learned extends Entry { createdAt?: string; updatedAt?: string; system?: { createdAt?: string; updatedAt?: string } }

const quoteWords = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();

export class SupermemoryMemory implements Memory {
  private profile?: { at: number; text: string };
  /** Facts being sent right now, so a request in the meantime doesn't send them twice. */
  private readonly sending = new Set<number>();
  /** Deletes being sent right now, by their record in supermemory_deletes. */
  private readonly deleting = new Set<string>();
  private readonly namespace: string;

  /**
   * @param home the home's name; its namespace is `remy:<home>`.
   * @param defer keeps a write running after the reply (the Durable Object's waitUntil).
   */
  constructor(
    private readonly local: SqlMemory,
    private readonly apiKey: string,
    home: string,
    private readonly defer: (work: Promise<unknown>) => void,
    private readonly send: typeof fetch = (input, init) => fetch(input, init),
    private readonly now: () => number = Date.now,
  ) {
    this.namespace = `remy:${home}`;
    const tables = new Set(local.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'").toArray().map((row) => String(row.name)));
    local.sql.exec("CREATE TABLE IF NOT EXISTS supermemory_facts (fact INTEGER PRIMARY KEY)");
    local.sql.exec("CREATE TABLE IF NOT EXISTS supermemory_deletes (op TEXT PRIMARY KEY)");
    local.sql.exec("CREATE TABLE IF NOT EXISTS supermemory_exchanges (id TEXT PRIMARY KEY, text TEXT NOT NULL, at INTEGER NOT NULL, facts TEXT NOT NULL DEFAULT '')");
    local.sql.exec("CREATE TABLE IF NOT EXISTS supermemory_listed (id TEXT PRIMARY KEY, text TEXT NOT NULL, at INTEGER NOT NULL)");
    if (tables.has("supermemory_facts") && !tables.has("supermemory_exchanges")) this.queueLegacyDays();
  }

  /**
   * Queues deletes for the day documents (`chat-<UTC day>`) a home wrote before
   * exchanges were kept one by one, which no forget could reach. They exist only
   * in homes that used Supermemory then, from 2026-11-24 on; the next request sends them.
   */
  private queueLegacyDays(): void {
    const ids: string[] = [];
    for (let at = Date.UTC(2026, 10, 24); at <= this.now(); at += 86_400_000) ids.push(`chat-${new Date(at).toISOString().slice(0, 10)}`);
    for (let i = 0; i < ids.length; i += 100) {
      this.local.sql.exec("INSERT OR IGNORE INTO supermemory_deletes (op) VALUES (?)", JSON.stringify({ path: "/document", body: { ids: ids.slice(i, i + 100) } }));
    }
  }

  private async call<T>(method: string, path: string, body?: unknown, timeout?: number): Promise<T> {
    const reply = await this.send(`${API}/ns/${this.namespace}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.apiKey}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: timeout ? AbortSignal.timeout(timeout) : undefined,
    });
    if (!reply.ok) throw Object.assign(new Error(`Supermemory answered ${reply.status} to ${method} ${path}`), { status: reply.status });
    return (await reply.json().catch(() => ({}))) as T;
  }

  /** Deletes the whole namespace now, for a home being removed; throws unless Supermemory confirms it (or never had it). */
  async erase(): Promise<void> {
    await this.call("DELETE", "", undefined, 10_000).catch((error) => {
      if ((error as { status?: unknown }).status !== 404) throw error;
    });
  }

  /** Runs a write after the reply; a failure is logged, and an unsynced fact is retried on the next request. */
  private write(work: () => Promise<unknown>): void {
    this.defer(work().catch((error) => console.error("supermemory write failed", String(error))));
  }

  /**
   * Deletes `path` in the namespace after the reply. The delete is recorded
   * until Supermemory confirms it, so one that fails is retried on the next
   * request and a forgotten fact can't survive an outage.
   */
  private delete(path: string, body?: unknown): void {
    const op = JSON.stringify({ path, body });
    this.local.sql.exec("INSERT OR IGNORE INTO supermemory_deletes (op) VALUES (?)", op);
    this.retryDelete(op);
  }

  private retryDelete(op: string): void {
    if (this.deleting.has(op)) return;
    this.deleting.add(op);
    const { path, body } = JSON.parse(op) as { path: string; body?: unknown };
    this.write(async () => {
      try {
        const result: { errors?: { id?: string; error?: string }[]; matches?: Entry[] } = await this.call<{ errors?: { id?: string; error?: string }[]; matches?: Entry[] }>("DELETE", path, body)
          .catch((error) => {
            if ((error as { status?: number }).status !== 404) throw error;
            return {};
          });
        const stuck = (result.errors ?? []).filter((failed) => !/not found|missing|already/i.test(failed.error ?? ""));
        if (stuck.length) throw new Error(`Supermemory kept ${stuck.length} of them: ${stuck.map((failed) => failed.error).join("; ")}`);
        this.local.sql.exec("DELETE FROM supermemory_deletes WHERE op = ?", op);
        if (path === "") this.local.sql.exec("DELETE FROM supermemory_facts");
        if (path === "/memories") this.dropExchanges((result.matches ?? []).map((match) => match.memory ?? "").filter(Boolean));
      } finally {
        this.deleting.delete(op);
      }
    });
  }

  /** Sends every fact Supermemory doesn't have yet (the migration on first use, and any write that failed) and retries failed deletes. */
  private sync(): void {
    for (const { op } of this.local.sql.exec("SELECT op FROM supermemory_deletes").toArray()) this.retryDelete(String(op));
    const unsynced = this.local.sql.exec(
      "SELECT id, kind, text FROM facts WHERE from_note = 0 AND id NOT IN (SELECT fact FROM supermemory_facts) ORDER BY id").toArray();
    for (const fact of unsynced) {
      const id = Number(fact.id);
      if (this.sending.has(id) || passportFromFact(String(fact.text))) continue;
      this.sending.add(id);
      this.write(async () => {
        try {
          await this.call("POST", "/document", {
            id: `fact-${id}`, content: String(fact.text), metadata: { source: "fact", kind: String(fact.kind) }, dreaming: "instant",
          });
          if (this.local.sql.exec("SELECT id FROM facts WHERE id = ?", id).toArray().length) {
            this.local.sql.exec("INSERT OR IGNORE INTO supermemory_facts (fact) VALUES (?)", id);
          } else {
            this.delete("/document", { ids: [`fact-${id}`] });
          }
        } finally {
          this.sending.delete(id);
        }
      });
    }
  }

  /** Deletes the exchanges that mention any of `forgotten` or taught one of `facts`, with what Supermemory learned from them. */
  private dropExchanges(forgotten: string[], facts: number[] = []): void {
    if (!forgotten.length && !facts.length) return;
    const { sql } = this.local;
    const exact = forgotten.filter((text) => /[^\x00-\x7f]/.test(text) && !keywords(text).size);
    const linked = new Set<string>();
    if (exact.length && sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'transcript'").toArray().length) {
      for (const row of sql.exec("SELECT exchange, text, markdown FROM transcript WHERE exchange IS NOT NULL").toArray()) {
        if (mentionsForgotten(String(row.text), exact) || mentionsForgotten(String(row.markdown ?? ""), exact)) linked.add(String(row.exchange));
      }
    }
    const ids = sql.exec("SELECT id, text, facts FROM supermemory_exchanges").toArray()
      .filter((row) => linked.has(String(row.id)) || mentionsForgotten(String(row.text), forgotten, []) || facts.some((fact) => String(row.facts).includes(`,${fact},`)))
      .map((row) => String(row.id));
    if (ids.length) this.local.sql.exec("DELETE FROM supermemory_listed");
    for (const id of ids) this.local.sql.exec("DELETE FROM supermemory_exchanges WHERE id = ?", id);
    for (let i = 0; i < ids.length; i += 100) this.delete("/document", { ids: ids.slice(i, i + 100) });
  }

  private unsync(facts: Fact[]): void {
    for (const fact of facts) this.local.sql.exec("DELETE FROM supermemory_facts WHERE fact = ?", fact.id);
  }

  recall(query: string, limit: number): Promise<Fact[]> {
    return this.local.recall(query, limit);
  }

  async remember(text: string, kind: FactKind, replaces: number[] = []): Promise<Fact> {
    const replaced = (await this.local.recall("", 1000)).filter((fact) => replaces.includes(fact.id));
    const fact = await this.local.remember(text, kind, replaces);
    const dropped = replaced.filter((old) => old.id !== fact.id);
    this.unsync([fact, ...dropped]);
    if (dropped.length) this.delete("/document", { ids: dropped.map((old) => `fact-${old.id}`) });
    this.dropExchanges(dropped.map((old) => old.text), dropped.map((old) => old.id));
    this.sync();
    this.profile = undefined;
    return fact;
  }

  async forget(ids: number[] | "all"): Promise<Fact[]> {
    const gone = await this.local.forget(ids);
    this.unsync(gone);
    this.profile = undefined;
    if (ids === "all") {
      this.local.sql.exec("DELETE FROM supermemory_exchanges");
      this.local.sql.exec("DELETE FROM supermemory_listed");
      this.delete("");
      return gone;
    }
    for (let i = 0; i < gone.length; i += 100) this.delete("/document", { ids: gone.slice(i, i + 100).map((fact) => `fact-${fact.id}`) });
    this.dropExchanges(gone.map((fact) => fact.text), gone.map((fact) => fact.id));
    return gone;
  }

  async forgetAbout(topic: string): Promise<string[]> {
    const about = (await this.local.recall("", Number.MAX_SAFE_INTEGER)).filter((fact) => mentionsForgotten(fact.text, [topic]));
    const local = (about.length ? await this.forget(about.map((fact) => fact.id)) : []).map((fact) => fact.text);
    this.profile = undefined;
    this.dropExchanges([topic]);
    const remote = await this.call<{ matches?: { memory: string }[] }>("DELETE", "/memories/semantic", { query: topic, dryRun: false }, FORGET_MS)
      .catch((error) => {
        console.error("supermemory forget failed", String(error));
        this.delete("/memories/semantic", { query: topic, dryRun: false });
        return { matches: [] };
      });
    const texts = [...local, ...(remote.matches ?? []).map((match) => match.memory)];
    for (const row of this.local.sql.exec("SELECT id, text FROM supermemory_listed").toArray()) {
      if (texts.includes(String(row.text)) || mentionsForgotten(String(row.text), [topic])) this.local.sql.exec("DELETE FROM supermemory_listed WHERE id = ?", String(row.id));
    }
    return texts;
  }

  async context(query: string): Promise<string> {
    this.sync();
    const [facts, profile, related] = await Promise.all([
      this.local.recall(query, 15),
      this.profileNote(),
      query.trim()
        ? this.call<{ results?: Entry[] }>("POST", "/search", { query, searchMode: "memories", limit: 8, threshold: 0.5 }, READ_MS)
          .then((found) => found.results ?? []).catch(() => [] as Entry[])
        : Promise.resolve([] as Entry[]),
    ]);
    const known = new Set(facts.map((fact) => fact.text.toLowerCase()));
    const lines = related.map((entry) => (entry.memory ?? "").replace(/\s+/g, " ").trim().slice(0, 400))
      .filter((line) => line && !known.has(line.toLowerCase()));
    return [
      factsNote(facts),
      profile,
      lines.length ? `Related things you know:\n${lines.map((line) => `- ${line}`).join("\n")}` : "",
    ].filter(Boolean).join("\n\n");
  }

  /** The profile, from a 10-minute cache; empty when Supermemory is slow or down. */
  private async profileNote(): Promise<string> {
    if (this.profile && this.now() - this.profile.at < PROFILE_TTL_MS) return this.profile.text;
    try {
      const { profile } = await this.call<{ profile?: { static?: Entry[]; dynamic?: Entry[] } }>("POST", "/profile", {}, READ_MS);
      const about = (profile?.static ?? []).map((entry) => entry.memory).filter(Boolean);
      const lately = (profile?.dynamic ?? []).map((entry) => entry.memory).filter(Boolean);
      const text = [
        about.length ? `About the person:\n${about.map((line) => `- ${line}`).join("\n")}` : "",
        lately.length ? `Lately:\n${lately.map((line) => `- ${line}`).join("\n")}` : "",
      ].filter(Boolean).join("\n\n");
      this.profile = { at: this.now(), text };
      return text;
    } catch {
      return "";
    }
  }

  learn(exchange: string, timeZone: string, facts: number[] = []): string | undefined {
    if (SECRETS.test(exchange)) return undefined;
    const excerpts = this.local.sql.exec("SELECT id, text FROM facts WHERE from_note = 1").toArray();
    if (excerpts.length) {
      const content = exchange.replace(/^user: /, "").replace("\nassistant: ", "\n");
      const words = ` ${quoteWords(content)} `;
      for (const excerpt of excerpts) {
        if (facts.includes(Number(excerpt.id))) return undefined;
        const quote = quoteWords(String(excerpt.text));
        if (quote ? words.includes(` ${quote} `) : content.includes(String(excerpt.text))) return undefined;
      }
    }
    const at = this.now();
    const day = localDay(at, timeZone);
    const id = `chat-${day}-${at}`;
    this.local.sql.exec("INSERT OR REPLACE INTO supermemory_exchanges (id, text, at, facts) VALUES (?, ?, ?, ?)",
      id, exchange, at, facts.length ? `,${facts.join(",")},` : "");
    this.write(async () => {
      await this.call("POST", "/document", { id, content: exchange.slice(0, EXCHANGE_CHARS), metadata: { source: "conversation", day } });
      if (!this.local.sql.exec("SELECT id FROM supermemory_exchanges WHERE id = ?", id).toArray().length) this.delete("/document", { ids: [id] });
    });
    return id;
  }

  async list(query: string, limit: number): Promise<MemoryItem[]> {
    this.sync();
    const savedItems = await this.local.list(query, limit);
    const known = new Set((await this.local.recall("", Number.MAX_SAFE_INTEGER)).map((fact) => fact.text.toLowerCase()));
    const size = Math.min(Math.max(limit, 1), 100);
    const found = await (query.trim()
      ? this.call<{ results?: Learned[] }>("POST", "/search", { query, searchMode: "memories", limit: size }, LIST_MS).then((reply) => reply.results ?? [])
      : this.call<{ memories?: Learned[] }>("POST", `/list/memories?limit=${size}&sort=updatedAt&order=desc`, {}, LIST_MS).then((reply) => reply.memories ?? []))
      .catch((error) => {
        console.error(JSON.stringify({ event: "memory_list_failed", status: (error as { status?: number }).status ?? null }));
        return [] as Learned[];
      });
    const learned = found.filter((entry) => entry.id && entry.memory?.trim() && !known.has(entry.memory.trim().toLowerCase())).map((entry): MemoryItem => {
      const at = Date.parse(entry.system?.updatedAt ?? entry.updatedAt ?? entry.system?.createdAt ?? entry.createdAt ?? "");
      return { id: entry.id, kind: "note", text: entry.memory!.trim(), at: Number.isFinite(at) ? at : 0, source: "learned" };
    });
    for (const item of learned) this.local.sql.exec("INSERT OR REPLACE INTO supermemory_listed (id, text, at) VALUES (?, ?, ?)", item.id, item.text, this.now());
    this.local.sql.exec("DELETE FROM supermemory_listed WHERE id NOT IN (SELECT id FROM supermemory_listed ORDER BY at DESC LIMIT ?)", LISTED_KEPT);
    return (query.trim() ? [...savedItems, ...learned] : [...savedItems, ...learned].sort((a, b) => b.at - a.at)).slice(0, limit);
  }

  async forgetLearned(ids: string[]): Promise<{ count: number; texts: string[] }> {
    ids = ids.filter(Boolean);
    if (!ids.length) return { count: 0, texts: [] };
    this.profile = undefined;
    const done = await this.call<{ matches?: Entry[]; errors?: { id?: string; error?: string }[] }>("DELETE", "/memories", { ids }, FORGET_MS).catch((error) => {
      console.error("supermemory forget failed", String(error));
      this.delete("/memories", { ids });
      return undefined;
    });
    const confirmed = (done?.matches ?? []).map((match) => match.memory ?? "").filter(Boolean);
    const stuck = (done?.errors ?? []).filter((failed) => failed.id && !/not found|missing|already/i.test(failed.error ?? "")).map((failed) => String(failed.id));
    if (stuck.length) this.delete("/memories", { ids: stuck });
    const listed = (done ? stuck : ids).map((id) => this.local.sql.exec("SELECT text FROM supermemory_listed WHERE id = ?", id).toArray()[0]?.text)
      .filter((text): text is string => typeof text === "string" && text.length > 0);
    for (const id of ids) this.local.sql.exec("DELETE FROM supermemory_listed WHERE id = ?", id);
    const texts = [...confirmed, ...listed];
    this.dropExchanges(texts);
    return { count: done ? confirmed.length + stuck.length : ids.length, texts };
  }

  unlearn(exchanges: string[]): void {
    const ids = exchanges.filter((id) => this.local.sql.exec("SELECT id FROM supermemory_exchanges WHERE id = ?", id).toArray().length);
    if (!ids.length) return;
    this.profile = undefined;
    this.local.sql.exec("DELETE FROM supermemory_listed");
    for (const id of ids) this.local.sql.exec("DELETE FROM supermemory_exchanges WHERE id = ?", id);
    for (let i = 0; i < ids.length; i += 100) this.delete("/document", { ids: ids.slice(i, i + 100) });
  }
}
