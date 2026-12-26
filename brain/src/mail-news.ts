import { feedFailure } from "./feed-core.ts";
import type { MailProvider, MailSource } from "./mail-source.ts";
import type { Sql } from "./memory.ts";

/** How often an open Home asks, less the time an answer takes. */
const GAP_MS = 20_000;
const NEWEST = 25;
/** One look can fail by chance. Two in a row, about a minute and a half of an open Home, are worth saying. */
const MISSED = 2;
const cacheKey = (source: Pick<MailSource, "app" | "key">) => (source.app ?? "gmail") + ":" + source.key + ":newest:v1";
const lookKey = (source: Pick<MailSource, "app" | "key">) => (source.app ?? "gmail") + ":" + source.key + ":look:v1";

/** How the looks at one mailbox have gone: the last that worked, how many failed since, and when he should have been told of a change. */
interface Looked { good?: number; missed: number; turned?: number }

const ids = (rows: unknown) => Array.isArray(rows) ? rows.flatMap((row) => [row?.messageId ?? row?.id].filter((id): id is string => typeof id === "string")) : undefined;

async function gmail({ run }: MailSource): Promise<string[]> {
  const data = await run("GMAIL_FETCH_EMAILS", { query: "{in:inbox in:sent} -in:chats", max_results: NEWEST, ids_only: true, include_payload: false, verbose: false }) as Record<string, unknown> | null;
  const found = ids(data?.messages) ?? (data?.resultSizeEstimate === 0 ? [] : undefined);
  if (!found) throw new Error("Gmail didn't return a list.");
  return found;
}

async function outlook({ run }: MailSource): Promise<string[]> {
  type Page = { value?: unknown; messages?: unknown };
  const folders = await Promise.all([["inbox", "receivedDateTime"], ["sentitems", "sentDateTime"]].map(async ([folder, field]) => {
    const raw = await run("OUTLOOK_LIST_MESSAGES", { user_id: "me", folder, top: NEWEST, orderby: [field + " desc"], select: ["id"] }) as Page & { response_data?: Page } | null;
    const data = raw?.response_data ?? raw;
    const found = ids(data?.value ?? data?.messages);
    if (!found) throw new Error("Outlook didn't return a list.");
    return found;
  }));
  return folders.flat();
}

/**
 * Whether mail came in, was sent or left the inbox since the last look, from the newest ids alone: one small list a mailbox,
 * so an open Home can ask every minute and read the mail itself only when something changed.
 */
export class MailNews {
  private readonly looking = new Map<string, Promise<void>>();
  private readonly looked = new Map<string, number>();

  constructor(private readonly sql: Sql, private readonly now: () => number = Date.now) {}

  private saved(key: string): { at: number; ids: string } | undefined {
    const row = this.sql.exec("SELECT at, value FROM feed_cache WHERE key = ?", key).toArray()[0];
    return row && { at: Number(row.at), ids: String(row.value) };
  }

  /** Counts a mailbox as changed at the next look, because reading what the last one found failed. */
  forget(source: Pick<MailSource, "app" | "key">): void {
    this.sql.exec("DELETE FROM feed_cache WHERE key = ?", cacheKey(source));
  }

  /** The mailboxes of `app` it has looked at, or tried to, that aren't among `kept` any more, such as when a sign-in ended; each is told once. */
  lost(app: MailProvider, kept: ReadonlySet<string>): string[] {
    const keys = this.sql.exec("SELECT key FROM feed_cache WHERE key LIKE ? OR key LIKE ?", app + ":%:newest:v1", app + ":%:look:v1").toArray().map(({ key }) => String(key).split(":")[1]);
    const gone = [...new Set(keys)].filter((key) => !kept.has(key));
    for (const key of gone) {
      this.forget({ app, key });
      this.sql.exec("DELETE FROM feed_cache WHERE key = ?", lookKey({ app, key }));
    }
    return gone;
  }

  private looks(source: MailSource): { at: number; value: Looked } | undefined {
    const row = this.sql.exec("SELECT at, value FROM feed_cache WHERE key = ?", lookKey(source)).toArray()[0];
    return row && { at: Number(row.at), value: JSON.parse(String(row.value)) as Looked };
  }

  private note(source: MailSource, worked: boolean): void {
    if (source.allowed?.() === false) return;
    const now = this.now();
    const { at = -Infinity, value: { good, missed, turned } = { missed: 0 } as Looked } = this.looks(source) ?? {};
    const next = worked ? 0 : now - at < GAP_MS ? missed : missed + 1;
    const changed = missed >= MISSED !== next >= MISSED;
    const value: Looked = { good: worked ? now : good, missed: next, turned: changed ? now : turned };
    this.sql.exec("INSERT OR REPLACE INTO feed_cache (key, at, value) VALUES (?, ?, ?)", lookKey(source), next === missed && !worked ? at : now, JSON.stringify(value));
  }

  /** Set while a mailbox can't be looked at: when the last look failed, and when one last worked. */
  trouble(source: MailSource): { at: number; good?: number } | undefined {
    const last = this.looks(source);
    return last && last.value.missed >= MISSED ? { at: last.at, good: last.value.good } : undefined;
  }

  /**
   * Looks at each mailbox not looked at just now, telling `moved` about the ones that changed; returns when any of them
   * last did, or last stopped or started answering.
   */
  async look(sources: readonly MailSource[], moved: (source: MailSource) => Promise<unknown>): Promise<number> {
    const wanted = sources.filter((source) => source.allowed?.() !== false);
    await Promise.all(wanted.map((source) => {
      const key = cacheKey(source);
      const running = this.looking.get(key);
      if (running) return running;
      if (this.now() - (this.looked.get(key) ?? -Infinity) < GAP_MS) return Promise.resolve();
      const looking = (source.app === "outlook" ? outlook : gmail)(source).then(async (found) => {
        this.looked.set(key, this.now());
        this.note(source, true);
        const newest = JSON.stringify(found);
        const last = this.saved(key);
        if (last?.ids === newest || source.allowed?.() === false) return;
        await moved(source);
        if (source.allowed?.() === false) return;
        this.sql.exec("INSERT OR REPLACE INTO feed_cache (key, at, value) VALUES (?, ?, ?)", key, this.now(), newest);
      }, (error) => {
        this.note(source, false);
        throw error;
      }).catch((error) => console.warn(JSON.stringify({ event: "mail_news_failed", app: source.app ?? "gmail", ...feedFailure(error) })))
        .finally(() => { this.looking.delete(key); });
      this.looking.set(key, looking);
      return looking;
    }));
    return Math.max(0, ...wanted.flatMap((source) => [this.saved(cacheKey(source))?.at ?? 0, this.looks(source)?.value.turned ?? 0]));
  }
}
