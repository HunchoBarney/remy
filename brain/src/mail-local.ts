import { localDay, startOfDay } from "./calendar.ts";
import type { IncomingMail } from "./feed.ts";
import { clutterCategories, mailHint } from "./gmail-metadata.ts";
import { departureFromQuote } from "./mail-research.ts";

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const WRITTEN = "(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)";
const DATE = `(?:\\d{4}-\\d{2}-\\d{2}|${WRITTEN}\\s+\\d{1,2},?\\s+\\d{4})(?![a-z0-9]|[-/.]\\d)`;
const WEEKDAY = "(?:(?:Mon(?:day)?|Tue(?:sday)?|Wed(?:nesday)?|Thu(?:rsday)?|Fri(?:day)?|Sat(?:urday)?|Sun(?:day)?)\\s*,?\\s+)?";
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const PRINTED_DAY = "(sun(?:day)?|mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?)";
const DAY_BEFORE = new RegExp(`\\b${PRINTED_DAY}\\s*,?\\s*$`, "i");
const DAY_AFTER = new RegExp(`^\\s*(?:[(,]\\s*)?${PRINTED_DAY}\\b`, "i");
const ALTERNATIVE = new RegExp(`(?:\\b(?:or|and|to|through|until)\\b|[-–—/,])\\s*(?:${WEEKDAY}(?:${WRITTEN}\\s+\\d{1,2}|\\d{4}-\\d{2}-\\d{2}))`, "i");
const SHORT_RANGE = /^\s*(?:[-–—/]|or\b|to\b|through\b|until\b)\s*\d{1,2}(?![\d:]|\s*(?:am|pm)\b)/i;
const OUTBOUND_LABEL = /\boutbound(?:\s+flight)?(?:\s+(?:on|departs|departing|departure)\s+|\s*[:–—-]\s*)/gi;
const ZONED_DATE = new RegExp(`^${WEEKDAY}((${DATE}):?\\s+\\d{1,2}:[0-5]\\d(?:\\s+(?:am|pm))?\\s+(?:UTC|GMT|[ECMP][SD]T|(?:UTC|GMT)?[+-]\\d{2}:?\\d{2}))(?![a-z0-9]|[+-]\\d)`, "i");
const CANCELLED = /\b(?:cancel(?:led|ed)|refunded|void(?:ed)?|unconfirmed|not (?:yet )?confirmed|pending confirmation|no (?:action|payment) (?:is )?(?:required|due))\b/i;
const UNLINKED = /\b(?:if|whether|unless|once|only|until|should|may|might|could|never|not|old|original|previous|prior|example|quoted)\b|["“”]/i;
const ROUTE = /^\s+from\s+[\p{L}\p{N}\s'-]{1,100}?\(([A-Z]{3})\)(?:, arriving [^.!?;\r\n]+)?$/iu;
const DATE_END = new RegExp(`^\\s*(?:\\(${PRINTED_DAY}\\)\\s*)?$`, "i");
const HOTEL_RECORD = new RegExp(`^(?:your )?hotel (?:booking|reservation) (?:is |has been )?confirmed\\s*[:;–—]\\s*(?:check[- ]in(?: date)?|arrival date)\\s*(?::|on)?\\s*${WEEKDAY}(${DATE})`, "gi");
const CHECK_IN = /\b(?:check[- ]in(?: date)?|arrival date)\s*(?::|on\b)/gi;
const TRIP_DETAIL = /\b(?:boarding pass|booking (?:reference|confirmation)|(?:hotel|flight) (?:booking|confirmation|confirmed|itinerary|reservation)|(?:outbound|return) flight)\b|\b(?:outbound|check[- ]in(?: date)?)\s*:/i;

export interface LocalMailEvidence {
  intent: "travel" | "invite" | "bill" | "delivery" | "request" | "meeting";
  actions: ("calendar" | "rsvp" | "reminder" | "tracking" | "availability")[];
  reply_expected: boolean;
  summary: string;
  due_at?: string;
}

function exactDay(value: string): string | undefined {
  let iso = value;
  const written = /^([a-z]+)\s+(\d{1,2}),?\s+(\d{4})$/i.exec(value);
  if (written) {
    const month = MONTHS.indexOf(written[1].slice(0, 3).toLowerCase()) + 1;
    if (!month) return;
    iso = `${written[3]}-${String(month).padStart(2, "0")}-${written[2].padStart(2, "0")}`;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return;
  const at = Date.parse(iso + "T00:00:00Z");
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === iso ? iso : undefined;
}

function checkedDay(text: string, date: string, from: number, to: number): string | undefined {
  const day = exactDay(date);
  if (!day) return;
  const suffix = text.slice(to, to + 140).split(/[.!?;\n]/, 1)[0];
  const weekday = DAYS[new Date(day + "T00:00:00Z").getUTCDay()];
  const printed = [DAY_BEFORE.exec(text.slice(Math.max(0, from - 18), from))?.[1], DAY_AFTER.exec(suffix)?.[1]];
  if (printed.some((value) => value && value.slice(0, 3).toLowerCase() !== weekday)) return;
  if (ALTERNATIVE.test(suffix) || SHORT_RANGE.test(suffix)) return;
  return day;
}

function explicitFutureDate(text: string, label: RegExp, now: number, timeZone: string) {
  const dates = [...text.matchAll(label)].map((match) =>
    checkedDay(text, match[1], match.index + match[0].lastIndexOf(match[1]), match.index + match[0].length));
  if (!dates.length || dates.some((date) => !date) || new Set(dates).size !== 1) return;
  const day = dates[0]!;
  if (day <= localDay(now, timeZone)) return;
  const at = startOfDay(day, timeZone);
  if (!Number.isFinite(at) || at <= now) return;
  return { iso: new Date(at).toISOString(), label: new Intl.DateTimeFormat("en-US", { timeZone, month: "short", day: "numeric" }).format(at) };
}

export function localMailEvidence(item: IncomingMail, now: number, timeZone: string): LocalMailEvidence | undefined {
  const text = `${item.subject}\n${item.text}`;
  if (CANCELLED.test(text)) return;
  const body = item.text.trim();
  const [outbound, otherOutbound] = body.matchAll(OUTBOUND_LABEL);
  const intro = outbound && body.slice(0, outbound.index).trim().toLowerCase();
  if (outbound && !otherOutbound && !UNLINKED.test(intro ?? "")
    && (intro === "confirmed your" || intro === "we confirmed your" || intro === `${item.from.name.toLowerCase()} confirmed your`)) {
    const start = outbound.index + outbound[0].length;
    const zoned = ZONED_DATE.exec(body.slice(start));
    if (zoned) {
      const from = start + zoned[0].indexOf(zoned[1]);
      const to = start + zoned[0].length;
      const tail = body.slice(to).split(/[.!?;\r\n]/, 1)[0];
      const route = ROUTE.exec(tail);
      const due_at = (DATE_END.test(tail) || route) && !UNLINKED.test(tail) && checkedDay(body, zoned[2], from, to)
        ? departureFromQuote(zoned[1], body.slice(0, start) + body.slice(from, to), route?.[1].toUpperCase() ?? null) : undefined;
      if (due_at) {
        if (Date.parse(due_at) <= now) return;
        const day = new Intl.DateTimeFormat("en-US", { timeZone, month: "short", day: "numeric" }).format(Date.parse(due_at));
        return { intent: "travel", actions: ["calendar"], reply_expected: false, summary: `Confirmed flight on ${day}.`, due_at };
      }
    }
  }
  const [hotel] = body.matchAll(HOTEL_RECORD);
  if (hotel && [...body.matchAll(CHECK_IN)].length === 1 && DATE_END.test(body.slice(hotel[0].length).split(/[.!?;\r\n]/, 1)[0])) {
    const date = explicitFutureDate(body, HOTEL_RECORD, now, timeZone);
    if (date) return { intent: "travel", actions: ["calendar"], reply_expected: false, summary: `Confirmed booking for ${date.label}.`, due_at: date.iso };
  }
  if (/\b(?:you(?:’|')re invited|you are invited|invitation|please rsvp)\b/i.test(text)) {
    const date = explicitFutureDate(text, new RegExp(`\\b(?:you(?:’|')re invited|you are invited|invitation (?:for|on)|event (?:date|starts?))\\s*(?::|on|for)?\\s*${WEEKDAY}(${DATE})`, "gi"), now, timeZone);
    if (date) return { intent: "invite", actions: /\bplease rsvp\b/i.test(text) ? ["rsvp", "calendar"] : ["calendar"],
      reply_expected: false, summary: `Invitation for ${date.label}.`, due_at: date.iso };
  }
  if (/\b(?:bill|invoice|statement|payment)\b/i.test(text) && !/\b(?:already paid|paid in full|auto[- ]?pay (?:is )?scheduled)\b/i.test(text)) {
    const date = explicitFutureDate(text, new RegExp(`\\b(?:payment (?:is )?due|due date|pay by)\\s*(?::|on)?\\s*${WEEKDAY}(${DATE})`, "gi"), now, timeZone);
    if (date) return { intent: "bill", actions: ["reminder"], reply_expected: false, summary: `Payment due ${date.label}.`, due_at: date.iso };
  }
  if (/\b(?:in transit|is on its way|out for delivery|order shipped)\b/i.test(text) && /\btracking (?:number|code)\s*:\s*[a-z0-9-]{5,}\b/i.test(text)) {
    return { intent: "delivery", actions: ["tracking"], reply_expected: false, summary: "A shipment is in transit." };
  }
  if (item.canReply && /\b(?:please reply|could you email me|can you (?:reply|respond))\b/i.test(text)) {
    const times = /\b(?:times you(?:’|')re free|your availability)\b/i.test(text);
    return { intent: times ? "meeting" : "request", actions: times ? ["availability"] : [],
      reply_expected: true, summary: times ? "They asked when you’re free." : "They asked for a reply." };
  }
  if (mailHint(text) === "travel" && TRIP_DETAIL.test(text)
    && clutterCategories(new Set(item.labels)).every((category) => category === "updates")) {
    return { intent: "travel", actions: [], reply_expected: false, summary: "Review travel email" };
  }
}
