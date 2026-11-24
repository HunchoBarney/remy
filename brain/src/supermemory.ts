import { type Fact, type FactKind, factsNote, type Memory, mentionsForgotten, SECRETS, type SqlMemory } from "./memory.ts";

/**
 * Memory in Supermemory, on top of the home's SQLite facts. Each home is one
 * Supermemory namespace. The facts table stays the exact record: every fact
 * is also a Supermemory document (`fact-<id>`), so the profile and search
 * see it, and switching vendors never starts from zero. Each finished
 * exchange goes in as the day's conversation document, which is what the
 * profile learns from. Reads on the request path wait at most READ_MS and
 * fall back to the local facts; writes run after the reply.
 */
const API = "https://api.supermemory.ai";
const READ_MS = 400;
const PROFILE_TTL_MS = 10 * 60 * 1000;

interface Entry { id: string; memory?: string }

export class SupermemoryMemory implements Memory {
  private profile?: { at: number; text: string };
  /** Facts being sent right now, so a request in the meantime doesn't send them twice. */
  private readonly sending = new Set<number>();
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
    private readonly send: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {
    this.namespace = `remy:${home}`;
    local.sql.exec("CREATE TABLE IF NOT EXISTS supermemory_facts (fact INTEGER PRIMARY KEY)");
  }

  private async call<T>(method: string, path: string, body?: unknown, timeout?: number): Promise<T> {
    const reply = await this.send(`${API}/ns/${this.namespace}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.apiKey}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: timeout ? AbortSignal.timeout(timeout) : undefined,
    });
    if (!reply.ok) throw new Error(`Supermemory answered ${reply.status} to ${method} ${path}`);
    return (await reply.json().catch(() => ({}))) as T;
  }

  /** Runs a write after the reply; a failure is logged, and an unsynced fact is retried on the next request. */
  private write(work: () => Promise<unknown>): void {
    this.defer(work().catch((error) => console.error("supermemory write failed", String(error))));
  }

  /** Sends every fact Supermemory doesn't have yet: the migration on first use, and any write that failed. */
  private sync(): void {
    const unsynced = this.local.sql.exec(
      "SELECT id, kind, text FROM facts WHERE id NOT IN (SELECT fact FROM supermemory_facts) ORDER BY id").toArray();
    for (const fact of unsynced) {
      const id = Number(fact.id);
      if (this.sending.has(id)) continue;
      this.sending.add(id);
      this.write(async () => {
        try {
          await this.call("POST", "/document", {
            id: `fact-${id}`, content: String(fact.text), metadata: { source: "fact", kind: String(fact.kind) }, dreaming: "instant",
          });
          if (this.local.sql.exec("SELECT id FROM facts WHERE id = ?", id).toArray().length) {
            this.local.sql.exec("INSERT OR IGNORE INTO supermemory_facts (fact) VALUES (?)", id);
          } else {
            await this.call("DELETE", "/document", { ids: [`fact-${id}`] });
          }
        } finally {
          this.sending.delete(id);
        }
      });
    }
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
    if (dropped.length) this.write(() => this.call("DELETE", "/document", { ids: dropped.map((old) => `fact-${old.id}`) }));
    this.sync();
    this.profile = undefined;
    return fact;
  }

  async forget(ids: number[] | "all"): Promise<Fact[]> {
    const gone = await this.local.forget(ids);
    this.unsync(gone);
    this.profile = undefined;
    if (ids === "all") {
      this.write(() => this.call("DELETE", ""));
      return gone;
    }
    if (gone.length) {
      this.write(async () => {
        for (let i = 0; i < gone.length; i += 100) {
          await this.call("DELETE", "/document", { ids: gone.slice(i, i + 100).map((fact) => `fact-${fact.id}`) });
        }
        for (const fact of gone) await this.call("DELETE", "/memories/semantic", { query: fact.text, dryRun: false });
      });
    }
    return gone;
  }

  async forgetAbout(topic: string): Promise<string[]> {
    const about = (await this.local.recall("", Number.MAX_SAFE_INTEGER)).filter((fact) => mentionsForgotten(fact.text, [topic]));
    const local = (about.length ? await this.forget(about.map((fact) => fact.id)) : []).map((fact) => fact.text);
    this.profile = undefined;
    const remote = await this.call<{ matches?: { memory: string }[] }>("DELETE", "/memories/semantic", { query: topic, dryRun: false })
      .catch((error) => { console.error("supermemory forget failed", String(error)); return { matches: [] }; });
    return [...local, ...(remote.matches ?? []).map((match) => match.memory)];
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

  learn(exchange: string): void {
    if (SECRETS.test(exchange)) return;
    const day = new Date(this.now()).toISOString().slice(0, 10);
    this.write(() => this.call("POST", "/document", { id: `chat-${day}`, content: exchange, metadata: { source: "conversation" } }));
  }
}
