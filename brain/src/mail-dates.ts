import { datesIn } from "./itinerary.ts";

const DAY_MS = 86_400_000;
const WEEKDAYS = ["en", "es", "fr", "de", "it", "pt", "nl", "sv", "da", "pl", "hi", "pa"].flatMap((language) =>
  Array.from({ length: 7 }, (_, day) => [new Intl.DateTimeFormat(language, { weekday: "long", timeZone: "UTC" }).format(Date.UTC(2023, 0, 1 + day)).toLowerCase(), day] as [string, number]));
const SHORT = /(?<!\p{L})(sun|mon|tues?|wed|thu(?:rs?)?|fri|sat)(?!\p{L})/gu;
const SHORT_DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const COUNTS: Record<string, number> = { a: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };

/** The day it is in `zone` at an instant, as midnight UTC. */
function dayOf(at: number, zone: string): number {
  const part = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(at).map(({ type, value }) => [type, value]));
  return Date.UTC(+part.year, +part.month - 1, +part.day);
}

function weekdays(words: string): number[] {
  const long = WEEKDAYS.filter(([name]) => new RegExp(`(?<!\\p{L})${name}(?!\\p{L})`, "u").test(words)).map(([, day]) => day);
  return [...long, ...[...words.matchAll(SHORT)].map(([, name]) => SHORT_DAYS.indexOf(name.slice(0, 3)))];
}

/**
 * Whether words copied from an email say this day (midnight UTC), read as they were on the day they were sent. Words that
 * name no day at all, or another one, don't: a model that copies the right words can still work out the wrong date.
 */
export function saysDay(quote: string, day: number, sent: readonly number[], zone: string): boolean {
  const words = quote.normalize("NFKC").toLowerCase();
  const date = new Date(day);
  const [y, m, d] = [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate()];
  const printed = sent.flatMap((at) => datesIn(quote, at));
  if (printed.length) return printed.some(({ value }) => value.y === y && value.m === m && value.d === d);

  const numeric = [...words.matchAll(/(?<![\d:])(\d{1,2})([/.-])(\d{1,2})(?:\2(\d{4}|\d{2}))?(?![\d:])/g)];
  if (numeric.some(([, a, , b, year]) => ((+a === m && +b === d) || (+a === d && +b === m)) && (!year || +year % 100 === y % 100))) return true;
  if (numeric.some(([, , mark, , year]) => mark === "/" || year)) return false;

  const after = sent.map((at) => (day - dayOf(at, zone)) / DAY_MS);
  const numbers = [...words.replace(/\b(?:at|um|à|a las)\s+\d{1,2}(?:[:.h]\d{2})?\b|\d{1,2}[:.h]\d{2}|\d{1,2}\s*(?:[ap]\.?\s?m\b\.?|h\b|uhr\b|o'clock)/g, " ").matchAll(/(?<!\d)\d{1,2}(?!\d)/g)].map(([number]) => Number(number));
  const named = weekdays(words);
  if (named.length) return named.includes(date.getUTCDay()) && (numbers.includes(d) || after.some((days) => days >= 0 && days <= 14));

  const away = /\bin (\d{1,2}|[a-z]+) (day|week)s?\b/.exec(words);
  const count = away && (COUNTS[away[1]] ?? Number(away[1])) * (away[2] === "week" ? 7 : 1);
  if (count) return after.includes(count);
  if (/\bday after tomorrow\b/.test(words)) return after.includes(2);
  if (/\btomorrow\b/.test(words)) return after.includes(1);
  if (/\b(?:today|tonight|this (?:morning|afternoon|evening)|end of (?:the )?day|eod)\b/.test(words)) return after.includes(0);
  if (/\b(?:end of (?:the |this )?week|eow)\b/.test(words)) return [5, 6, 0].includes(date.getUTCDay()) && after.some((days) => days >= 0 && days < 7);
  if (/\b(?:end of (?:the |this )?month|eom)\b/.test(words)) return new Date(day + DAY_MS).getUTCDate() === 1 && after.some((days) => days >= 0 && days < 31);
  return numbers.includes(d);
}
