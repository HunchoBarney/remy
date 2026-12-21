import { feedFailure } from "./feed.ts";
import { htmlText, mailBody } from "./mail-read.ts";
import type { MailSource } from "./mail-source.ts";
import type { Sql } from "./memory.ts";

const AT_ONCE = 8;
const CHARS = 12_000;
const KEEP_MS = 180 * 86_400_000;
const FAILURES = 3;

/** An HTML body with only the tags that separate its words, which is what the local readers go by. */
const compact = (html: string) => html.replace(/<(style|script|head|title)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, "").replace(/<!--[\s\S]*?(?:-->|$)/g, "")
  .replace(/<(?!\/?(?:br|p|div|tr|td|th|li|h[1-6])\b)[^>]*>/gi, "").replace(/<(\/?[a-z0-9]+)[^>]*>/gi, "<$1>").replace(/\s+/g, " ").trim();
/** A body as words, for the model and for the rules that read sentences. */
export const wholeWords = (body: string) => /<\/?[a-z][a-z0-9]*>/i.test(body) ? htmlText(body.replace(/<\/t[dh]>/gi, " ")) : body;

/** Gmail's lists carry only a short preview of each email. The ones worth understanding are read whole, once each, and kept here. */
export class WholeMail {
  private revision = 0;

  constructor(private readonly sql: Sql, private readonly now: () => number = Date.now) {
    sql.exec("CREATE TABLE IF NOT EXISTS mail_whole (id TEXT PRIMARY KEY, at INTEGER NOT NULL, body TEXT NOT NULL)");
  }

  get(id: string): string | undefined {
    const row = this.sql.exec("SELECT body FROM mail_whole WHERE id = ?", id).toArray()[0];
    return row && String(row.body) || undefined;
  }

  remove(prefix: string): void {
    this.revision++;
    this.sql.exec("DELETE FROM mail_whole WHERE substr(id, 1, ?) = ?", prefix.length, prefix);
  }

  /** Reads up to `max` of a mailbox's emails that aren't kept yet, in the order given. Whatever fails is left for the next time. */
  async read(source: MailSource, ids: readonly string[], max: number, signal?: AbortSignal): Promise<void> {
    if ((source.app ?? "gmail") !== "gmail") return;
    const revision = this.revision;
    const live = () => !signal?.aborted && this.revision === revision && source.allowed?.() !== false;
    this.sql.exec("DELETE FROM mail_whole WHERE at < ?", this.now() - KEEP_MS);
    const wanted = ids.filter((id) => !this.sql.exec("SELECT 1 FROM mail_whole WHERE id = ?", id).toArray().length).slice(0, max);
    if (!wanted.length) return;
    const asked = wanted.length;
    let read = 0, failed = 0;
    const work = async () => {
      while (live() && failed < FAILURES && wanted.length) {
        const id = wanted.shift()!;
        try {
          const { text, html } = await mailBody(source.run, id.slice(id.lastIndexOf(":") + 1), signal);
          if (!live()) return;
          this.sql.exec("INSERT OR REPLACE INTO mail_whole (id, at, body) VALUES (?, ?, ?)", id, this.now(), (html ? compact(html) : text ?? "").slice(0, CHARS));
          read++;
        } catch (error) {
          failed++;
          console.warn(JSON.stringify({ event: "mail_whole_failed", ...feedFailure(error) }));
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(AT_ONCE, asked) }, work));
    console.log(JSON.stringify({ event: "mail_whole", asked, read, failed }));
  }
}
