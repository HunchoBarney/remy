import { feedFailure } from "./feed.ts";
import { AIRPORTS, appointmentTitle, datesIn, type DueNotice, readDue, readItinerary, type Segment, timesIn, undatedTicket } from "./itinerary.ts";
import { htmlText, mailBody } from "./mail-read.ts";
import { type IncomingMail, MAIL_DAY_MS, MAIL_HISTORY_DAYS, type MailSource, mailWritten } from "./mail-source.ts";
import type { Sql } from "./memory.ts";

const AT_ONCE = 8;
/** As much of one email as is read; the rest only makes it `clipped`. */
const CHARS = 40_000;
const KEEP_MS = MAIL_HISTORY_DAYS * MAIL_DAY_MS;
/** No booking or bill prints this many dates and times, and reading them would hold up the home. */
const DATES = 200;
/** A pass stops after this many failures: the mailbox is the trouble then, not the email. */
const FAILURES = 3;
/** An email that couldn't be read waits this long before it is asked for again: a moment once, then half an hour, then a day. */
const AGAIN_MS = [60_000, 30 * 60_000, MAIL_DAY_MS];
/** Raised when the readers in itinerary.ts learn something, so the emails are fetched and read again. */
const VERSION = 1;

/** What one whole email says that Home shows: what, when, where, the amount and the reference. Never its words. */
export interface MailFacts { /** The time zone its times were read in. */ zone: string; segments: Segment[]; due?: DueNotice; ticket?: { title: string; place?: string }; /** Nothing was found in as much as could be read, so its preview still stands. */ partial?: true }
export interface WholeBody { body: string; clipped: boolean }

const TAG = /<(\/?)([a-z][a-z0-9]*)([^<>]*)>/iy;
const HIDDEN = /^(?:style|script|head|title)$/i;
const BREAKS = /^(?:br|p|div|tr|td|th|li|h[1-6])$/i;
const FORWARDED = /(?<!-)-{2,}\s*Forwarded message|Begin forwarded message/i;

/** An HTML body in one pass, with only the tags that separate its words, and without what it quotes from an earlier email. */
function compact(html: string): WholeBody {
  let out = "", at = 0;
  const quotes: number[] = [];
  /** A quote goes unless it is an email somebody passed on. */
  const unquote = () => { const from = quotes.pop(); if (from !== undefined && !FORWARDED.test(out.slice(from, from + 400))) out = out.slice(0, from); };
  while (at < html.length && out.length <= CHARS) {
    const tag = html.indexOf("<", at);
    out += html.slice(at, tag < 0 ? html.length : tag).slice(0, 2 * CHARS).replace(/\s+/g, " ");
    if (tag < 0) { at = html.length; break; }
    if (html.startsWith("<!--", tag)) {
      const end = html.indexOf("-->", tag + 4);
      at = end < 0 ? html.length : end + 3;
      continue;
    }
    TAG.lastIndex = tag;
    const found = TAG.exec(html);
    if (!found) { at = tag + 1; continue; }
    const [whole, slash, name, rest] = found;
    at = tag + whole.length;
    if (!slash && HIDDEN.test(name)) {
      const close = new RegExp(`</${name}\\s*>`, "gi");
      close.lastIndex = at;
      at = close.exec(html) ? close.lastIndex : html.length;
    } else if (name.toLowerCase() === "blockquote") {
      if (slash) unquote();
      else quotes.push(/type\s*=\s*["']?cite|gmail_quote/i.test(rest) ? out.length : Infinity);
    } else if (BREAKS.test(name)) out += `<${slash}${name.toLowerCase()}>`;
  }
  const clipped = at < html.length || out.length > CHARS;
  while (quotes.length) unquote();
  return { body: out.slice(0, CHARS).trim(), clipped: clipped && out.length >= CHARS };
}
/** Where an HTML reply starts quoting the conversation under it, as mailWritten finds it in text. */
const QUOTED = /(?:<[^<>]+>|^)\s*(?:On\b(?:[^<]|<[^<>]+>){1,300}?\bwrote:|-{2,}\s*Original Message)/i;
/** What somebody writes above an email they pass on that isn't theirs or his to act on. */
const DISOWNED = /\b(?:not (?:my|mine|ours?|yours?|for (?:me|us|you))|(?:is|was|are|were)n['’]?t (?:my|mine|ours?|yours?|for (?:me|us|you))|wrong (?:person|email|address)|by mistake|someone else['’]?s|no longer|just an example|cancell?ed)\b/i;

/** The words of one email as they were written to him, without what they quote. */
function own({ text = "", html = "" }: { text?: string; html?: string }): WholeBody {
  if (!text.trim() && !html.trim()) throw new Error("Gmail returned that message without its words");
  let whole: WholeBody;
  if (html.trim()) {
    const { body, clipped } = compact(html);
    const said = body.split(QUOTED)[0]!;
    whole = { body: said, clipped: clipped && said === body };
  } else {
    const said = mailWritten(text.slice(0, CHARS));
    whole = { body: said, clipped: text.length > CHARS && said === text.slice(0, CHARS).trim() };
  }
  const passed = whole.body.search(FORWARDED);
  return passed > 0 && DISOWNED.test(whole.body.slice(0, passed)) ? { body: whole.body.slice(0, passed), clipped: false } : whole;
}
/** A body as words, for the model and for the rules that read sentences. */
export const wholeWords = (body: string) => /<\/?[a-z][a-z0-9]*>/i.test(body) ? htmlText(body.replace(/<\/t[dh]>/gi, " ")) : body;

/** Gmail's lists carry only a short preview of each email. This fetches emails whole and hands on their text, keeping none of it. */
export class WholeMail {
  /** Fetches still running, so two readers of one email pay for it once. */
  private readonly fetching = new Map<string, Promise<WholeBody>>();

  private fetch(source: MailSource, id: string, signal?: AbortSignal): Promise<WholeBody> {
    const running = this.fetching.get(id);
    if (running) return running;
    const fetching = mailBody(source.run, id.slice(id.lastIndexOf(":") + 1), signal).then(own).finally(() => this.fetching.delete(id));
    this.fetching.set(id, fetching);
    return fetching;
  }

  /** Hands on each email's text, or undefined when it couldn't be read. True when it got through them all. */
  async read(source: MailSource, ids: readonly string[], each: (id: string, whole?: WholeBody) => void, signal?: AbortSignal): Promise<boolean> {
    if ((source.app ?? "gmail") !== "gmail" || !ids.length) return true;
    const wanted = [...ids];
    let done = 0, failed = 0;
    const live = () => !signal?.aborted && source.allowed?.() !== false;
    const work = async () => {
      while (live() && failed < FAILURES && wanted.length) {
        const id = wanted.shift()!;
        try {
          const whole = await this.fetch(source, id, signal);
          if (source.allowed?.() === false) return;
          each(id, whole);
          done++;
        } catch (error) {
          failed++;
          each(id);
          console.warn(JSON.stringify({ event: "mail_whole_failed", ...feedFailure(error) }));
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(AT_ONCE, ids.length) }, work));
    console.log(JSON.stringify({ event: "mail_whole", asked: ids.length, read: done, failed }));
    return failed < FAILURES;
  }
}

const words = (text: string) => ` ${(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(" ")} `;
const SPEECH = /\b(?:i|i'm|me|my|you|your|we|our|us|he|she|they|it|is|are|was|were|will|can|could|should|please|never|don['’]?t|not|tell|hide|ask|call|secret|password)\b/i;
const HOTEL = /\b(?:hotel|inn|resort|suites?|lodge|hostel|motel|marriott|hilton|hyatt|sheraton|westin|ritz-carlton|four seasons|fairmont|radisson|wyndham)\b/i;
const DOCTOR = /^Dr\.? [\p{Lu}][\p{L}'’-]{1,20}(?: [\p{Lu}][\p{L}'’-]{1,20}){0,2}$/u;
const ADDRESS = /\b\d{1,6}[A-Z]? (?:[A-Z0-9][\w.'’-]{0,20} ){1,4}?(?:Street|St|Avenue|Ave|Boulevard|Blvd|Road|Rd|Drive|Dr|Lane|Ln|Way|Place|Pl|Court|Ct|Parkway|Pkwy|Highway|Hwy|Square|Sq|Terrace|Broadway)\b\.?(?:,? (?:Suite|Ste|Unit|Floor|Fl|Room|Rm|#) ?[A-Z0-9-]{1,6}\b)?(?:, [A-Z][\p{L}.'’-]{1,20}(?: [A-Z][\p{L}.'’-]{1,20}){0,2})?(?:,? [A-Z]{2})?(?: (?:\d{5}(?:-\d{4})?|[A-Z]\d[A-Z] ?\d[A-Z]\d))?(?![\p{L}\p{N}])/u;

/**
 * The facts of one email. A name is kept only when his mail list already shows it, in the subject or the sender, or when it is
 * plainly a hotel's or a doctor's, and a place only as a street address or an airport: anything looser could be a sentence.
 */
function factsIn(mail: IncomingMail, body: string, zone: string): MailFacts {
  const whole = { id: mail.id, subject: mail.subject, text: body, body, at: mail.at, from: mail.from.name };
  const listed = words(mail.subject) + words(mail.from.name);
  const name = (value: string | undefined, like?: RegExp) => value && (listed.includes(words(value)) || like?.test(value) && value.length <= 60 && !SPEECH.test(value)) ? value : undefined;
  const place = (value: string | undefined) => name(value) ?? (value && ADDRESS.exec(value)?.[0]);
  const at = (value: string | undefined) => { const kept = place(value); return kept ? { place: kept } : {}; };
  const segments = readItinerary(whole, zone).map((found): Segment => {
    const { provider, place: said, ...rest } = found;
    const one = { ...rest, quote: "" };
    if (one.kind === "hotel") { const hotel = name(said, HOTEL); return { ...one, title: hotel ? `Stay at ${hotel}` : "Hotel stay", ...(hotel ? { place: hotel } : {}) }; }
    if (one.kind === "car") return { ...one, ...(one.from ? { place: `${AIRPORTS[one.from]![1]} (${one.from})` } : at(said)) };
    if (one.kind === "event") return { ...one, title: name(one.title) ?? "Tickets", ...at(said) };
    if (one.kind !== "appointment") return one;
    const who = name(provider, DOCTOR);
    return { ...one, title: who ? `Appointment with ${who}` : appointmentTitle(mail.subject), ...(who ? { provider: who } : {}), ...at(said) };
  });
  const due = readDue(whole, zone), ticket = undatedTicket(whole);
  return { zone, segments, ...(due ? { due: { ...due, quote: "" } } : {}), ...(ticket ? { ticket: { title: name(ticket.title) ?? "Tickets", ...at(ticket.place) } } : {}) };
}

/** The facts read from whole emails. Each email is fetched once, and again only when his time zone or the readers change. */
export class MailFactsStore {
  private revision = 0;

  constructor(private readonly sql: Sql, private readonly whole: WholeMail, private readonly now: () => number = Date.now) {
    sql.exec("CREATE TABLE IF NOT EXISTS mail_facts (id TEXT PRIMARY KEY, at INTEGER NOT NULL, read_as TEXT NOT NULL, value TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS mail_unread (id TEXT PRIMARY KEY, tries INTEGER NOT NULL, at INTEGER NOT NULL)");
  }

  get(id: string): MailFacts | undefined {
    const row = this.sql.exec("SELECT value FROM mail_facts WHERE id = ?", id).toArray()[0];
    return row && JSON.parse(String(row.value)) as MailFacts;
  }

  remove(prefix: string): void {
    this.revision++;
    for (const table of ["mail_facts", "mail_unread"]) this.sql.exec(`DELETE FROM ${table} WHERE substr(id, 1, ?) = ?`, prefix.length, prefix);
  }

  /** Reads the first `max` of these emails that haven't been read yet, those never tried first. True when more can be read soon. */
  async read(source: MailSource, mails: readonly IncomingMail[], zone: string, max: number, signal?: AbortSignal): Promise<boolean> {
    const revision = this.revision, readAs = VERSION + ":" + zone, now = this.now();
    for (const table of ["mail_facts", "mail_unread"]) this.sql.exec(`DELETE FROM ${table} WHERE at < ?`, now - KEEP_MS);
    const tried = (id: string) => this.sql.exec("SELECT tries, at FROM mail_unread WHERE id = ?", id).toArray()[0];
    const open = mails.flatMap((mail) => {
      if (this.sql.exec("SELECT 1 FROM mail_facts WHERE id = ? AND read_as = ?", mail.id, readAs).toArray().length) return [];
      const last = tried(mail.id), tries = Number(last?.tries ?? 0);
      return tries && now - Number(last!.at) < AGAIN_MS[Math.min(tries, AGAIN_MS.length) - 1]! ? [] : [{ mail, tries }];
    }).sort((a, b) => a.tries - b.tries);
    const wanted = new Map(open.slice(0, max).map(({ mail }) => [mail.id, mail]));
    let soon = open.length > wanted.size;
    const through = await this.whole.read(source, [...wanted.keys()], (id, whole) => {
      if (this.revision !== revision) return;
      if (!whole) {
        const tries = Number(tried(id)?.tries ?? 0) + 1;
        soon ||= tries === 1;
        this.sql.exec("INSERT OR REPLACE INTO mail_unread (id, tries, at) VALUES (?, ?, ?)", id, tries, this.now());
        return;
      }
      const mail = wanted.get(id)!, crowded = datesIn(whole.body, mail.at).length + timesIn(whole.body).length > DATES;
      const facts: MailFacts = crowded ? { zone, segments: [] } : factsIn(mail, whole.body, zone);
      const partial = (crowded || whole.clipped || !whole.body) && !facts.segments.length && !facts.due && !facts.ticket;
      this.sql.exec("DELETE FROM mail_unread WHERE id = ?", id);
      this.sql.exec("INSERT OR REPLACE INTO mail_facts (id, at, read_as, value) VALUES (?, ?, ?, ?)", id, mail.at, readAs, JSON.stringify({ ...facts, ...(partial ? { partial } : {}) }));
      wanted.delete(id);
    }, signal);
    return through && this.revision === revision && (soon || [...wanted.keys()].some((id) => !tried(id)));
  }
}
