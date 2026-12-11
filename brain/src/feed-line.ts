import { endOfDay, type FeedItem } from "./feed.ts";
import { ownMail } from "./mail-source.ts";

/**
 * What a Needs you row says without being opened: the subject as a person would say it, the line of the message that asks
 * something of him, the deadline the message names, and what one yes does. Rules only, from the item's own words.
 */

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
/** The longest quote a row carries; the detail has the lines in full. */
const QUOTE_MAX = 160;
const LINE_MAX = 240;
const LINES_MAX = 3;
/** Where the reads cut a snippet, often inside a word. */
const SNIPPET_CUT = 140;

const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", hellip: "…", rsquo: "’", lsquo: "‘",
  rdquo: "”", ldquo: "“", euro: "€", pound: "£", copy: "©", reg: "®", trade: "™",
};

/** Text with its HTML entities decoded, its tags and chat markup removed and its spacing collapsed. */
export function plain(text: unknown): string {
  return String(text ?? "")
    .replace(/<(?:https?|mailto):[^|>]+\|([^>]+)>/g, "$1")
    .replace(/<((?:https?|mailto):[^>]+)>/g, "$1")
    .replace(/<#[A-Z0-9]+\|([^>]+)>/g, "#$1")
    .replace(/<@[A-Z0-9]+>/g, "@you")
    .replace(/<\/?(?:p|div|br|li|tr|h\d)\b[^>]*>/gi, "\n")
    .replace(/<\/?[a-z][^>]*>/gi, "")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
      if (code[0] !== "#") return NAMED[code.toLowerCase()] ?? whole;
      const n = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : Number(code.slice(1));
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : whole;
    })
    .replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, "")
    .replace(/[ \t\u00a0]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .trim();
}

const PREFIX = /^\s*(?:(?:re|fw|fwd|aw|wg|sv|vs|tr|rv|antw|odp|ref|回复|答复|转发|回覆|轉寄)\s*(?:\[\d+\]|\(\d+\))?\s*[:：]|\[(?:external|ext|caution|bulk|spam)\b[^\]]*\]|\((?:external|ext)\)|external\s*:)\s*/i;

/** A subject without its reply and forward prefixes, warning tags or entities; undefined when nothing is left. */
export function subject(title: unknown): string | undefined {
  let text = plain(title).replace(/\n/g, " ");
  for (let i = 0; i < 12 && PREFIX.test(text); i++) text = text.replace(PREFIX, "");
  text = text.trim();
  return text && !/^\(no (?:subject|title)\)$/i.test(text) ? text : undefined;
}

/** `text` at most `max` characters, cut at a word with an ellipsis rather than inside one. */
export function clip(text: string, max: number): string {
  const chars = [...text];
  if (chars.length <= max) return text;
  const head = chars.slice(0, max - 1).join("");
  const space = head.search(/\s\S*$/);
  return (space > max * 0.5 ? head.slice(0, space) : head).replace(/[\s,;:–—-]+$/, "") + "…";
}

const GREETING = /^(?:hi|hey|hello|hiya|dear|yo|morning|good (?:morning|afternoon|evening)|happy \w+day)\b[^.!?\n]{0,40}[,!.:]?$/i;
const SIGNOFF = /^(?:thanks|thank you|thx|ty|cheers|best|regards|kind regards|warm regards|all the best|talk soon|sent from my|get outlook|--|__)\b/i;
const ASK = /[?？]\s*["”’)]*$|\b(?:can|could|would|will|wo?n'?t) you\b|\b(?:please|pls|plz|kindly)\b|\blet (?:me|us) know\b|\b(?:any chance|do you mind|would you mind|mind (?:signing|sending|taking|looking|reviewing|checking))\b|\b(?:need|needs|needed) (?:you|your)\b|\bwaiting (?:on|for) (?:you|your)\b|\b(?:confirm|approve|rsvp|sign off on)\b/i;

/** The sentences of a message, without greetings, sign-offs, quoted replies or signatures. */
export function sentences(text: unknown): string[] {
  const body = plain(ownMail(text)).split(/\n(?:--|__)\s*\n|\nSent from my /)[0].replace(/([^.!?。！？:;,\n])\n(?=\p{Ll})/gu, "$1 ");
  return body.split(/\n+|(?<=[.!?…])\s+(?=["“‘(]?[\p{Lu}\p{N}@#$€£])|(?<=[。！？])/u)
    .map((one) => one.trim())
    .map((one) => (GREETING.test(one) || SIGNOFF.test(one)) && ASK.test(one) ? one.replace(/^[^,!:]{1,40}[,!:]\s+(?=\S)/, "") : one)
    .filter((one) => one && !((GREETING.test(one) || SIGNOFF.test(one)) && !ASK.test(one)) && !/^>/.test(one) && /[\p{L}\p{N}]/u.test(one));
}

/** Whether a sentence asks the reader for something: a question or a request. */
export const asks = (sentence: string) => ASK.test(sentence);

const MONEY = /[$€£]\s?\d[\d,]*(?:\.\d{1,2})?|\b\d[\d,]*(?:\.\d{2})?\s?(?:USD|EUR|GBP)\b/;
const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAYWORD = String.raw`(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?`;
const MONTHWORD = String.raw`(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?`;
const DEADLINE = new RegExp(String.raw`\b(?:by|before|no later than|due(?: on| by)?|deadline(?: is)?:?)\s+(?:the\s+)?(?:(?:eod|cob|end of (?:the )?day)\s+(today|tomorrow|${DAYWORD})\b|(today|tonight|tomorrow|eod|cob|end of (?:the )?day|end of (?:the )?week)|(?:(this|next)\s+)?(${DAYWORD})\b(?:,?\s+(${MONTHWORD})\s+(\d{1,2})(?:st|nd|rd|th)?)?|(${MONTHWORD})\s+(\d{1,2})(?:st|nd|rd|th)?\b|(\d{1,2})\/(\d{1,2})\b)(?:,?\s*(?:at\s+)?(?:(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b|(noon)))?`, "i");

/** A deadline the text names ("sign by Monday", "due Dec 15 at 5pm"), as epoch ms in `timeZone`, read from when it was written. */
export function deadline(text: string, written: number, timeZone: string): number | undefined {
  const found = DEADLINE.exec(text);
  if (!found) return undefined;
  const [, endOf, said0, which, weekday0, wdMonth, wdDay, month, monthDay, slashMonth, slashDay, hour, minute, half, noon] = found;
  const local = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", weekday: "short" })
    .formatToParts(written).map((part) => [part.type, part.value]));
  const base = Date.UTC(Number(local.year), Number(local.month) - 1, Number(local.day));
  const today = WEEKDAYS.indexOf(String(local.weekday).toLowerCase().slice(0, 3));
  const calendar = (m: number, d: number) => {
    let year = Number(local.year);
    if (Date.UTC(year, m, d) < base - 30 * DAY) year += 1;
    return Date.UTC(year, m, d);
  };
  const named = endOf?.toLowerCase();
  const weekday = named && named !== "today" && named !== "tomorrow" ? endOf : weekday0;
  const said = named === "today" || named === "tomorrow" ? named : weekday ? undefined : said0?.toLowerCase();
  let day: number | undefined;
  if (said === "tomorrow") day = base + DAY;
  else if (said?.endsWith("week")) day = base + ((5 - today + 7) % 7) * DAY;
  else if (said) day = base;
  else if (month ?? wdMonth) day = calendar(MONTHS.indexOf((month ?? wdMonth).toLowerCase().slice(0, 3)), Number(monthDay ?? wdDay));
  else if (weekday) {
    const target = WEEKDAYS.indexOf(weekday.toLowerCase().slice(0, 3));
    let ahead = (target - today + 7) % 7;
    if (which?.toLowerCase() === "next" && ahead === 0) ahead = 7;
    day = base + ahead * DAY;
  } else if (slashMonth) {
    const m = Number(slashMonth) - 1;
    const d = Number(slashDay);
    if (m > 11 || d < 1 || d > 31) return undefined;
    day = calendar(m, d);
  }
  if (day === undefined || !Number.isFinite(day)) return undefined;
  const end = endOfDay(new Date(day).toISOString().slice(0, 10), timeZone);
  if (!Number.isFinite(end)) return undefined;
  const h = noon ? 12 : hour ? (Number(hour) % 12) + (half?.toLowerCase() === "pm" ? 12 : 0) : undefined;
  const at = h === undefined ? end : end - ((23 * 60 + 59) * 60 + 59) * 1000 + (h * 60 + Number(minute ?? 0)) * 60 * 1000;
  return at >= written - HOUR ? at : undefined;
}

/** The lines of a message that matter to him, in order: what it asks, the deadline it names and the amount it carries. */
export function sourceLines(text: unknown): string[] {
  const all = sentences(text);
  const picked = all.filter((one) => asks(one) || DEADLINE.test(one) || MONEY.test(one));
  return (picked.length ? picked : all.slice(0, 1)).slice(0, LINES_MAX).map((one) => clip(one, LINE_MAX));
}

/** The one line a row quotes: the first thing the message asks, or its opening line. */
export function quote(source: unknown): { text: string; asks: boolean } | undefined {
  const all = sentences(source);
  const ask = all.find(asks);
  const first = ask ?? all[0];
  const text = first?.replace(/^@you\b[,:]?\s*/i, "").replace(/^\p{Ll}/u, (letter) => letter.toUpperCase());
  return text ? { text: clip(text, QUOTE_MAX), asks: Boolean(ask) } : undefined;
}

const addressLike = (name: string) => /^[^\s@]+@[^\s@]+$/.test(name);
/** How a button names someone: a first name, or nothing for an address, a bot or a name too long for a button. */
function first(from?: { name: string }): string | undefined {
  const name = plain(from?.name).replace(/^["'“]+|["'”]+$/g, "");
  if (!name || addressLike(name) || /\bbot\b|no-?reply|notifications?/i.test(name)) return undefined;
  const word = (/^[^,\s]+,\s*(\S+)/.exec(name)?.[1] ?? name.split(/\s+/)[0]).replace(/,$/, "");
  return [...word].length <= 14 ? word : undefined;
}

/** The apps Remy can send a reply in from Home; others open in their app. */
const REPLY_APPS = new Set(["gmail", "slack"]);
const APP_NAMES: Record<string, string> = { gmail: "Gmail", outlook: "Outlook", slack: "Slack", github: "GitHub", linear: "Linear", googlecalendar: "Google Calendar" };

/** What one yes on the row does: reply (Remy drafts, he sends), nudge, follow through, accept an invite, mark it read or open it in its app. */
function yes(item: FeedItem): NonNullable<FeedItem["yes"]> {
  const name = first(item.from);
  const app = APP_NAMES[item.app] ?? item.app;
  switch (item.kind) {
    case "reply":
    case "mention":
      if (item.reply_expected === false) return item.app === "gmail" ? { kind: "done", label: "Mark read" } : { kind: "open", label: "Open in " + app };
      if (!REPLY_APPS.has(item.app)) return { kind: "open", label: "Reply in " + app };
      if (item.kind === "mention" && item.title.startsWith("#")) return { kind: "reply", label: "Reply in " + clip(item.title, 20) };
      return { kind: "reply", label: name ? "Reply to " + name : "Reply" };
    case "waiting": return REPLY_APPS.has(item.app) ? { kind: "nudge", label: name ? "Nudge " + name : "Send a nudge" } : { kind: "open", label: "Open in " + app };
    case "promised": return REPLY_APPS.has(item.app) ? { kind: "follow_up", label: name ? "Write to " + name : "Write it" } : { kind: "open", label: "Open in " + app };
    case "invite": return { kind: "rsvp", label: "Accept invite" };
    case "review": return { kind: "open", label: "Review in " + app };
    case "assigned":
    case "due": return { kind: "open", label: "Open in " + app };
  }
}

const quoted = (text: string) => "“" + text.replace(/^["“”]+|["“”]+$/g, "") + "”";
const FROM_SOURCE = new Set<FeedItem["kind"]>(["reply", "mention", "waiting", "promised"]);

/**
 * The row's words for `item`: its subject, a specific reason in plain words (the quoted ask when there is one), the
 * relevant lines of its source, a deadline the message names, and what one yes does. `body` is the message's own text.
 */
export function explain(item: FeedItem, body: string | undefined, now: number, timeZone: string): Pick<FeedItem, "title" | "snippet" | "why" | "quote" | "lines" | "due_at" | "yes"> {
  const zoned = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-US", { timeZone, ...options });
  const dayKey = (at: number) => zoned({ year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
  const day = (at: number) => dayKey(at) === dayKey(now) ? "today" : dayKey(at) === dayKey(now + DAY) ? "tomorrow" : dayKey(at) === dayKey(now - DAY) ? "yesterday"
    : zoned({ weekday: "short", month: "short", day: "numeric" }).format(at);
  const clock = (at: number) => zoned({ hour: "numeric", minute: "2-digit" }).format(at).replace(":00", "");
  const ago = (at: number) => {
    const hours = Math.max(1, Math.floor((now - at) / HOUR));
    return hours < 24 ? hours + (hours === 1 ? " hour" : " hours") : Math.floor(hours / 24) + (hours < 48 ? " day" : " days");
  };
  const fromSource = FROM_SOURCE.has(item.kind);
  const raw = item.kind === "promised" ? String(item.snippet ?? "").replace(/^You:\s*“?|”$/g, "") : body || item.snippet;
  const said = fromSource ? quote(raw) : undefined;
  const lines = fromSource && raw ? sourceLines(raw) : [];
  const title = !fromSource || item.kind === "promised" ? plain(item.title) || item.title
    : subject(item.title) ?? (item.kind === "mention" ? item.title : said?.text) ?? "No subject";
  const named = item.due_at === undefined && (item.kind === "reply" || item.kind === "mention") && item.reply_expected !== false && raw
    ? deadline(lines.join(" ") || plain(raw), item.sent_at ?? item.at, timeZone) : undefined;
  const who = first(item.from);
  const state = plain(item.snippet);
  const why = (() => {
    switch (item.kind) {
      case "reply":
      case "mention":
        if (said) return clip((said.asks ? "Asks " : "") + quoted(said.text), QUOTE_MAX);
        return item.kind === "mention" ? (item.title === "Direct message" ? "Sent you a direct message" : "Mentioned you in " + item.title) : "Unread for " + ago(item.at);
      case "waiting":
        return said?.asks ? clip("You asked " + quoted(said.text) + " " + ago(item.sent_at ?? item.at) + " ago", QUOTE_MAX)
          : "You wrote " + ago(item.sent_at ?? item.at) + " ago, no reply yet";
      case "promised":
        if (said) return clip("You told " + (who ?? "them") + " " + quoted(said.text), QUOTE_MAX);
        return item.due_at === undefined ? "You said you would" : dayKey(item.due_at) === dayKey(now) ? "You said you would today" : "You said you'd do it " + (["yesterday", "tomorrow"].includes(day(item.due_at)) ? "" : "by ") + day(item.due_at);
      case "review":
        return "Wants your review" + (state ? " on " + state : "");
      case "assigned":
        return ["Assigned to you " + day(item.at), state].filter(Boolean).join(" · ");
      case "due":
        if (item.due_at === undefined) return state || "Assigned to you";
        return [item.due_at < now ? "Overdue since " + day(item.due_at) : "Due " + day(item.due_at), state].filter(Boolean).join(" · ");
      case "invite": {
        if (item.due_at === undefined) return "Invite not answered";
        return ["Invite for " + day(item.due_at) + (item.all_day ? " (all day)" : ", " + clock(item.due_at)), item.clash ? "overlaps " + item.clash : undefined].filter(Boolean).join(" · ");
      }
    }
  })();
  const snippet = plain(item.snippet).replace(/\n/g, " ");
  return {
    title: clip(title, 200), why,
    ...(snippet ? { snippet: [...snippet].length >= SNIPPET_CUT ? snippet.replace(/\s+\S*$/, "").replace(/[\s,;:–—-]+$/, "") + "…" : snippet } : {}),
    ...(said ? { quote: said.text } : {}),
    ...(lines.length ? { lines } : {}),
    ...(named !== undefined ? { due_at: named } : {}),
    yes: yes(item),
  };
}
