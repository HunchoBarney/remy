import { feedFailure } from "./feed-core.ts";
import { AIRPORTS, appointmentTitle, datesIn, type DueNotice, readDue, readItinerary, type Segment, timesIn, undatedTicket } from "./itinerary.ts";
import { htmlText, mailBody, NoWords } from "./mail-read.ts";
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
/** A mailbox that isn't answering is left alone this long, whatever he opens meanwhile. */
const DOWN_MS = 10 * 60_000;
/** The soonest a mail check comes back for emails still to be read whole. */
const SOON_MS = 2 * 60_000;
/** An email that couldn't be read waits this long before it is asked for again: a moment once, then half an hour, then a day. */
const AGAIN_MS = [60_000, 30 * 60_000, MAIL_DAY_MS];
/** Raised when the readers in itinerary.ts learn something, so the emails are fetched and read again. */
const VERSION = 1;

/** What one whole email says that Home shows: what, when, where, the amount and the reference. Never its words. */
export interface MailFacts { /** The time zone its times were read in. */ zone: string; segments: Segment[]; due?: DueNotice; ticket?: { title: string; place?: string }; /** Nothing was found in as much as could be read, so its preview still stands. */ partial?: true }
export interface WholeBody { body: string; clipped: boolean }

const NAME = /\/?[a-z][a-z0-9]*/iy;
const EDGE = /[<>]/g;
const HIDDEN = /^(?:style|script|head|title)$/i;
const BREAKS = /^(?:br|p|div|tr|td|th|li|h[1-6])$/i;
const FORWARDED = /(?<!-)-{2,}\s*Forwarded message|Begin forwarded message/i;
/** How far above or below the start of a quote the words "Begin forwarded message" may be. */
const NEAR = 200;

/** An HTML body in one pass, with only the tags that separate its words, and without what it quotes from an earlier email. */
function compact(html: string): WholeBody {
  let out = "", at = 0;
  const quotes: number[] = [];
  /** A quote goes unless it is an email somebody passed on. */
  const unquote = () => { const from = quotes.pop(); if (from !== undefined && !FORWARDED.test(out.slice(Math.max(0, from - NEAR), from + NEAR))) out = out.slice(0, from); };
  while (at < html.length && out.length <= CHARS) {
    const tag = html.indexOf("<", at);
    out += html.slice(at, tag < 0 ? html.length : tag).slice(0, 2 * CHARS).replace(/\s+/g, " ");
    if (tag < 0) { at = html.length; break; }
    if (html.startsWith("<!--", tag)) {
      const end = html.indexOf("-->", tag + 4);
      at = end < 0 ? html.length : end + 3;
      continue;
    }
    NAME.lastIndex = tag + 1;
    const [found] = NAME.exec(html) ?? [""];
    EDGE.lastIndex = tag + 1;
    const next = found ? EDGE.exec(html)?.index : undefined;
    if (next === undefined || html[next] !== ">") { at = tag + 1; continue; }
    const slash = found.startsWith("/") ? "/" : "", name = found.slice(slash.length), rest = html.slice(NAME.lastIndex, next);
    at = next + 1;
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
/** What somebody writes above a booking they pass on that isn't theirs or his to act on. */
const DISOWNED = /\b(?:not|isn['’]?t|wasn['’]?t|aren['’]?t|weren['’]?t) (?:(?:my|our|your) (?:flights?|trip|booking|reservation|order|tickets?|hotel|stay|rental|appointment|bill|email)\b|(?:mine|ours|yours)\b|for (?:me|us|you)\b)|\bwrong (?:person|email|address)\b|\bsomeone else['’]?s\b|\bjust an example\b/i;

/** Where Outlook's own header block (From, Sent, Subject) starts the email under a reply or a forward. */
function under(body: string): number {
  let looked = 0;
  for (const { index } of body.matchAll(/(?:^|[\n>])[^\S\n]?From:/g)) {
    if (/From:[\s\S]*?\b(?:Sent|Date):[\s\S]*?\bSubject:/.test(body.slice(index, index + 600))) return index;
    if (++looked === 20) break;
  }
  return -1;
}

/** The words of one email as they were written to him: without what a reply quotes, and with what a forward passes on unless its sender disowns it. */
function own({ text = "", html = "" }: { text?: string; html?: string }, subject: string): WholeBody {
  if (!text.trim() && !html.trim()) throw new NoWords();
  let whole: WholeBody;
  if (html.trim()) {
    const { body, clipped } = compact(html);
    const said = body.split(QUOTED)[0]!;
    whole = { body: said, clipped: clipped && said === body };
  } else {
    const said = mailWritten(text.slice(0, CHARS));
    whole = { body: said, clipped: text.length > CHARS && said === text.slice(0, CHARS).trim() };
  }
  const marked = whole.body.search(FORWARDED), header = marked < 0 ? under(whole.body) : -1;
  const passed = Math.max(marked, header);
  const quoted = header >= 0 && !/^\s*fwd?\s*:/i.test(subject);
  return passed >= 0 && (quoted || DISOWNED.test(whole.body.slice(0, passed))) ? { body: whole.body.slice(0, passed), clipped: false } : whole;
}
/** A body as words, for the model and for the rules that read sentences. */
export const wholeWords = (body: string) => /<\/?[a-z][a-z0-9]*>/i.test(body) ? htmlText(body.replace(/<\/t[dh]>/gi, " ")) : body;

type Asked = Pick<IncomingMail, "id" | "subject">;

/** Gmail's lists carry only a short preview of each email. This fetches emails whole and hands on their text, keeping none of it. */
export class WholeMail {
  /** Fetches still running, so two readers of one email pay for it once. */
  private readonly fetching = new Map<string, Promise<WholeBody>>();

  private fetch(source: MailSource, { id, subject }: Asked, signal?: AbortSignal): Promise<WholeBody> {
    const running = this.fetching.get(id);
    if (running) return running;
    const fetching = mailBody(source.run, id.slice(id.lastIndexOf(":") + 1), signal).then((found) => own(found, subject)).finally(() => this.fetching.delete(id));
    this.fetching.set(id, fetching);
    return fetching;
  }

  /** Hands on each email's text, or undefined when it couldn't be read. False when the mailbox itself isn't answering. */
  async read(source: MailSource, mails: readonly Asked[], each: (id: string, whole?: WholeBody) => void, signal?: AbortSignal): Promise<boolean> {
    if ((source.app ?? "gmail") !== "gmail" || !mails.length) return true;
    const wanted = [...mails];
    let done = 0, failed = 0, down = 0;
    const live = () => !signal?.aborted && source.allowed?.() !== false;
    const work = async () => {
      while (live() && down < FAILURES && wanted.length) {
        const mail = wanted.shift()!;
        try {
          const whole = await this.fetch(source, mail, signal);
          if (source.allowed?.() === false) return;
          each(mail.id, whole);
          done++;
        } catch (error) {
          const late = signal?.aborted && signal.reason?.name === "TimeoutError" && source.allowed?.() !== false;
          if (!live() && !late) return;
          failed++;
          if (!late && !(error instanceof NoWords)) down++;
          each(mail.id);
          console.warn(JSON.stringify({ event: "mail_whole_failed", ...feedFailure(error) }));
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(AT_ONCE, mails.length) }, work));
    console.log(JSON.stringify({ event: "mail_whole", asked: mails.length, read: done, failed }));
    return down < FAILURES && (done > 0 || !signal?.aborted);
  }
}

const words = (text: string) => ` ${(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(" ")} `;
/** Hotel names Remy knows, the way it knows airlines and rental companies. */
const HOTELS = ["Marriott", "Hilton", "Hyatt", "Sheraton", "Westin", "Ritz-Carlton", "Four Seasons", "Fairmont", "Radisson", "Wyndham", "Holiday Inn", "Best Western", "InterContinental", "Airbnb"];
const STREET = /\b\d{1,6}[A-Z]? (?:[A-Z0-9][\w.'’-]{0,20} ){1,3}?(?:Street|St|Avenue|Ave|Boulevard|Blvd|Road|Rd|Drive|Dr|Lane|Ln|Way|Place|Pl|Court|Ct|Parkway|Pkwy|Highway|Hwy|Square|Sq|Terrace)\b\.?(?:,? (?:Suite|Ste|Unit|Floor|Fl|Room|Rm|#) ?(?:\d{1,5}[A-Z]?|[A-Z])\b)?/;
/** A state and postcode, straight after the street or after one town's name, never another street's further on. */
const REGION = /^(?:, [A-Z][A-Za-z.'’-]{1,20}(?: [A-Z][A-Za-z.'’-]{1,20}){0,2})?, ([A-Z]{2})(?: (\d{5}(?:-\d{4})?|[A-Z]\d[A-Z] ?\d[A-Z]\d))?(?![\w])/;
const CITIES = [...new Set(Object.values(AIRPORTS).map(([, city]) => city))];

/** The parts of a printed place that are an address: number and street, unit, city, state and postcode. A city Remy knows or a postcode has to follow the street, because a street alone can be the end of a sentence. */
function address(value: string): string | undefined {
  const street = STREET.exec(value);
  if (!street) return;
  const after = value.slice(street.index + street[0].length);
  const city = CITIES.find((one) => after.startsWith(", " + one) && !/\w/.test(after[one.length + 2] ?? ""));
  const region = REGION.exec(city ? after.slice(city.length + 2) : after);
  if (!city && !region?.[2]) return;
  return [street[0], ...(city ? [city] : []), ...(region ? [region[1] + (region[2] ? " " + region[2] : "")] : [])].join(", ");
}

/**
 * The facts of one email. A name or place is kept only when what his mail list already holds of the email shows it: the sender, the
 * subject or the preview. Past that only a full address, an airport or a company Remy knows is, because anything looser could be a sentence.
 */
function factsIn(mail: IncomingMail, body: string, zone: string): MailFacts {
  const whole = { id: mail.id, subject: mail.subject, text: body, body, at: mail.at, from: mail.from.name };
  const listed = [mail.subject, mail.from.name, mail.text].map(words);
  const name = (value: string | undefined) => value && listed.some((one) => one.includes(words(value))) ? value : undefined;
  const at = (value: string | undefined) => { const kept = value && (name(value) ?? address(value)); return kept ? { place: kept } : {}; };
  const segments = readItinerary(whole, zone).map((found): Segment => {
    const { provider, place: said, ...rest } = found;
    const one = { ...rest, quote: "" };
    if (one.kind === "hotel") { const hotel = name(said) ?? HOTELS.find((one) => said?.includes(one)); return { ...one, title: hotel ? `Stay at ${hotel}` : "Hotel stay", ...(hotel ? { place: hotel } : {}) }; }
    if (one.kind === "car") return { ...one, ...(one.from ? { place: `${AIRPORTS[one.from]![1]} (${one.from})` } : at(said)) };
    if (one.kind === "event") return { ...one, title: name(one.title) ?? "Tickets", ...at(said) };
    if (one.kind !== "appointment") return one;
    const who = name(provider);
    return { ...one, title: who ? `Appointment with ${who}` : appointmentTitle(mail.subject, mail.at), ...(who ? { provider: who } : {}), ...at(said) };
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

  /** Reads the first `max` of these emails that haven't been read yet, those never tried first. Returns when to come back for the rest, if there are any. */
  async read(source: MailSource, mails: readonly IncomingMail[], zone: string, max: number, signal?: AbortSignal): Promise<number | undefined> {
    if ((source.app ?? "gmail") !== "gmail") return;
    const revision = this.revision, readAs = VERSION + ":" + zone, now = this.now(), box = `gmail:${source.key}:`;
    for (const table of ["mail_facts", "mail_unread"]) this.sql.exec(`DELETE FROM ${table} WHERE at < ?`, now - KEEP_MS);
    const failed = (id: string) => {
      const row = this.sql.exec("SELECT tries, at FROM mail_unread WHERE id = ?", id).toArray()[0];
      return row && { tries: Number(row.tries), at: Number(row.at) };
    };
    const again = (id: string) => { const last = failed(id); return last ? last.at + AGAIN_MS[Math.min(last.tries, AGAIN_MS.length) - 1]! : 0; };
    const open = () => mails.filter(({ id }) => !this.sql.exec("SELECT 1 FROM mail_facts WHERE id = ? AND read_as = ?", id, readAs).toArray().length);
    const back = () => {
      const left = open(), rest = failed(box);
      return left.length ? Math.max(rest ? rest.at + DOWN_MS : 0, this.now() + SOON_MS, Math.min(...left.map(({ id }) => again(id)))) : undefined;
    };
    const down = failed(box);
    if (down && now < down.at + DOWN_MS) return back();
    const wanted = new Map(open().filter(({ id }) => again(id) <= now).map((mail) => ({ mail, tries: failed(mail.id)?.tries ?? 0 })).sort((a, b) => a.tries - b.tries)
      .slice(0, max).map((one) => [one.mail.id, one]));
    if (!wanted.size) return back();
    const answering = await this.whole.read(source, [...wanted.values()].map(({ mail }) => mail), (id, whole) => {
      if (this.revision !== revision) return;
      const { mail, tries } = wanted.get(id)!;
      if (!whole) {
        this.sql.exec("INSERT OR REPLACE INTO mail_unread (id, tries, at) VALUES (?, ?, ?)", id, tries + 1, this.now());
        return;
      }
      const crowded = datesIn(whole.body, mail.at).length + timesIn(whole.body).length > DATES;
      const facts: MailFacts = crowded ? { zone, segments: [] } : factsIn(mail, whole.body, zone);
      const partial = (crowded || whole.clipped || !whole.body) && !facts.segments.length && !facts.due && !facts.ticket;
      this.sql.exec("DELETE FROM mail_unread WHERE id = ?", id);
      this.sql.exec("INSERT OR REPLACE INTO mail_facts (id, at, read_as, value) VALUES (?, ?, ?, ?)", id, mail.at, readAs, JSON.stringify({ ...facts, ...(partial ? { partial } : {}) }));
    }, signal);
    if (this.revision !== revision) return;
    if (answering) this.sql.exec("DELETE FROM mail_unread WHERE id = ?", box);
    else this.sql.exec("INSERT OR REPLACE INTO mail_unread (id, tries, at) VALUES (?, 1, ?)", box, this.now());
    return back();
  }
}
