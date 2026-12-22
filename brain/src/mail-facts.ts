import { feedFailure } from "./feed.ts";
import { type DueNotice, readDue, readItinerary, type Segment, undatedTicket } from "./itinerary.ts";
import { htmlText, mailBody } from "./mail-read.ts";
import { type IncomingMail, MAIL_HISTORY_DAYS, type MailSource, mailWritten } from "./mail-source.ts";
import type { Sql } from "./memory.ts";

const AT_ONCE = 8;
const CHARS = 12_000;
const KEEP_MS = MAIL_HISTORY_DAYS * 86_400_000;
const FAILURES = 3;
/** Raised when the readers in itinerary.ts learn something, so the emails are fetched and read again. */
const VERSION = 1;

/** What one whole email says that Home shows: what, when, where, the amount and the reference. Never its words. */
export interface MailFacts { segments: Segment[]; due?: DueNotice; ticket?: { title: string; place?: string } }

/** An HTML body with only the tags that separate its words, which is what the local readers go by. */
const compact = (html: string) => html.replace(/<(style|script|head|title)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, "").replace(/<!--[\s\S]*?(?:-->|$)/g, "")
  .replace(/<(?!\/?(?:br|p|div|tr|td|th|li|h[1-6])\b)[^>]*>/gi, "").replace(/<(\/?[a-z0-9]+)[^>]*>/gi, "<$1>").replace(/\s+/g, " ").trim();
/** Where an HTML reply starts quoting the conversation under it, as mailWritten finds it in text. */
const QUOTED = /(?:<[^>]+>|^)\s*(?:On\b(?:[^<]|<[^>]+>){1,300}?\bwrote:|-{2,}\s*Original Message)/i;
/** A body as words, for the model and for the rules that read sentences. */
export const wholeWords = (body: string) => /<\/?[a-z][a-z0-9]*>/i.test(body) ? htmlText(body.replace(/<\/t[dh]>/gi, " ")) : body;

/** Gmail's lists carry only a short preview of each email. This fetches emails whole and hands on their text, keeping none of it. */
export class WholeMail {
  /** Fetches still running, so two readers of one email pay for it once. */
  private readonly fetching = new Map<string, Promise<string>>();

  private fetch(source: MailSource, id: string, signal?: AbortSignal): Promise<string> {
    const running = this.fetching.get(id);
    if (running) return running;
    const fetching = mailBody(source.run, id.slice(id.lastIndexOf(":") + 1), signal)
      .then(({ text, html }) => (html ? compact(html).split(QUOTED)[0] : mailWritten(text)).slice(0, CHARS))
      .finally(() => this.fetching.delete(id));
    this.fetching.set(id, fetching);
    return fetching;
  }

  async read(source: MailSource, ids: readonly string[], each: (id: string, body: string) => void, signal?: AbortSignal): Promise<void> {
    if ((source.app ?? "gmail") !== "gmail" || !ids.length) return;
    const wanted = [...ids];
    let done = 0, failed = 0;
    const live = () => !signal?.aborted && source.allowed?.() !== false;
    const work = async () => {
      while (live() && failed < FAILURES && wanted.length) {
        const id = wanted.shift()!;
        try {
          const body = await this.fetch(source, id, signal);
          if (!live()) return;
          each(id, body);
          done++;
        } catch (error) {
          failed++;
          console.warn(JSON.stringify({ event: "mail_whole_failed", ...feedFailure(error) }));
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(AT_ONCE, ids.length) }, work));
    console.log(JSON.stringify({ event: "mail_whole", asked: ids.length, read: done, failed }));
  }
}

function factsIn(mail: IncomingMail, body: string, zone: string): MailFacts {
  const whole = { id: mail.id, subject: mail.subject, text: body, body, at: mail.at, from: mail.from.name };
  const due = readDue(whole, zone), ticket = undatedTicket(whole);
  return { segments: readItinerary(whole, zone).map((segment) => ({ ...segment, quote: "" })), ...(due ? { due: { ...due, quote: "" } } : {}), ...(ticket ? { ticket } : {}) };
}

/** The facts read from whole emails. Each email is fetched once, and again only when his time zone or the readers change. */
export class MailFactsStore {
  private revision = 0;

  constructor(private readonly sql: Sql, private readonly whole: WholeMail, private readonly now: () => number = Date.now) {
    sql.exec("CREATE TABLE IF NOT EXISTS mail_facts (id TEXT PRIMARY KEY, at INTEGER NOT NULL, read_as TEXT NOT NULL, value TEXT NOT NULL)");
  }

  get(id: string): MailFacts | undefined {
    const row = this.sql.exec("SELECT value FROM mail_facts WHERE id = ?", id).toArray()[0];
    return row && JSON.parse(String(row.value)) as MailFacts;
  }

  remove(prefix: string): void {
    this.revision++;
    this.sql.exec("DELETE FROM mail_facts WHERE substr(id, 1, ?) = ?", prefix.length, prefix);
  }

  /** Reads the first `max` of these emails that haven't been read yet. Whatever fails is left for the next time. */
  async read(source: MailSource, mails: readonly IncomingMail[], zone: string, max: number, signal?: AbortSignal): Promise<void> {
    const revision = this.revision, readAs = VERSION + ":" + zone;
    this.sql.exec("DELETE FROM mail_facts WHERE at < ?", this.now() - KEEP_MS);
    const wanted = new Map(mails.filter(({ id }) => !this.sql.exec("SELECT 1 FROM mail_facts WHERE id = ? AND read_as = ?", id, readAs).toArray().length).slice(0, max).map((mail) => [mail.id, mail]));
    await this.whole.read(source, [...wanted.keys()], (id, body) => {
      if (this.revision !== revision) return;
      const mail = wanted.get(id)!;
      this.sql.exec("INSERT OR REPLACE INTO mail_facts (id, at, read_as, value) VALUES (?, ?, ?, ?)", id, mail.at, readAs, JSON.stringify(factsIn(mail, body, zone)));
    }, signal);
  }
}
