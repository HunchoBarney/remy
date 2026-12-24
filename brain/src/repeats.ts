/** How often an event repeats, in the few ways Remy can write one. Any other rule is shown in words and left alone. */

export const WEEK = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"] as const;
export type Weekday = typeof WEEK[number];
export type Every = "day" | "week" | "month" | "year";

/**
 * `days` is a weekly repeat's days; without them it falls on its first date's day. `nth` is a monthly repeat on that week's
 * same weekday, -1 for the month's last one; without it, on the same day of the month. `until` is its last possible day.
 */
export interface Repeat { every: Every; interval?: number; days?: Weekday[]; nth?: number; until?: string; count?: number }

const FREQ: Record<Every, string> = { day: "DAILY", week: "WEEKLY", month: "MONTHLY", year: "YEARLY" };
const NAMES: Record<Weekday, string> = { MO: "Mon", TU: "Tue", WE: "Wed", TH: "Thu", FR: "Fri", SA: "Sat", SU: "Sun" };
const ORDINALS: Record<number, string> = { 1: "first", 2: "second", 3: "third", 4: "fourth", [-1]: "last" };
const DAY = 86_400_000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** The longest a repeat may be, and the most a rule may skip between two of its dates: Feb 29 comes back within eight years. */
export const MOST = 999;
const LOOKS = 20_000;

const ms = (day: string) => Date.parse(`${day}T00:00:00Z`);
const day = (at: number) => new Date(at).toISOString().slice(0, 10);
export const addDays = (from: string, by: number) => day(ms(from) + by * DAY);
export const daysBetween = (from: string, to: string) => Math.round((ms(to) - ms(from)) / DAY);
export const weekdayOf = (on: string): Weekday => WEEK[(new Date(ms(on)).getUTCDay() + 6) % 7];
/** A date these can count from: a year being typed can be too long to be one. */
export const isDay = (value: unknown): value is string => typeof value === "string" && DATE.test(value) && Number.isFinite(ms(value)) && day(ms(value)) === value;
const last = (year: number, month: number) => new Date(Date.UTC(year, month + 1, 0)).getUTCDate();

/** Which of its weekday in the month `on` is: 1 to 4, or -1 for a fifth, which most months don't have. */
export const nthOf = (on: string): number => { const n = Math.ceil(Number(on.slice(8)) / 7); return n > 4 ? -1 : n; };

/** A repeat someone sent, checked; undefined when it isn't one Remy can write. */
export function repeatOf(value: unknown): Repeat | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { every, interval = 1, days, nth, until, count } = value as Record<string, unknown>;
  const whole = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= MOST;
  if (!Object.hasOwn(FREQ, String(every)) || !whole(interval) || (until !== undefined && count !== undefined)) return undefined;
  if ((until !== undefined && !isDay(until)) || (count !== undefined && !whole(count))) return undefined;
  if (days !== undefined && (every !== "week" || !Array.isArray(days) || !days.length || days.some((one) => !WEEK.includes(one)))) return undefined;
  if (nth !== undefined && (every !== "month" || !Object.hasOwn(ORDINALS, String(nth)))) return undefined;
  return {
    every: every as Every, ...(interval === 1 ? {} : { interval }), ...(days ? { days: WEEK.filter((one) => (days as Weekday[]).includes(one)) } : {}),
    ...(nth === undefined ? {} : { nth: Number(nth) }), ...(until ? { until: until as string } : {}), ...(count === undefined ? {} : { count: count as number }),
  };
}

/** Google's repeat lines as one Repeat, or undefined for any it can't hold exactly. `localDay` reads an instant in the event's own time zone. */
export function readRule(lines: unknown, start: string, localDay: (at: number) => string): Repeat | undefined {
  if (!Array.isArray(lines) || lines.length !== 1 || !/^RRULE:/i.test(String(lines[0]))) return undefined;
  const parts = String(lines[0]).slice(6).toUpperCase().split(";").filter(Boolean).map((part) => part.split("="));
  const rule = Object.fromEntries(parts) as Record<string, string>;
  if (parts.length !== Object.keys(rule).length || Object.keys(rule).some((key) => !["FREQ", "INTERVAL", "BYDAY", "BYMONTHDAY", "BYMONTH", "BYSETPOS", "UNTIL", "COUNT", "WKST"].includes(key))) return undefined;
  const every = (Object.keys(FREQ) as Every[]).find((one) => FREQ[one] === rule.FREQ);
  if (!every) return undefined;
  const until = /^(\d{4})(\d{2})(\d{2})(T(\d{2})(\d{2})(\d{2})Z)?$/.exec(rule.UNTIL ?? "");
  if (rule.UNTIL && !until) return undefined;
  const base: Record<string, unknown> = {
    every, interval: rule.INTERVAL === undefined ? 1 : Number(rule.INTERVAL), ...(rule.COUNT === undefined ? {} : { count: Number(rule.COUNT) }),
    ...(until ? { until: until[4] ? localDay(Date.UTC(+until[1], +until[2] - 1, +until[3], +until[5], +until[6], +until[7])) : `${until[1]}-${until[2]}-${until[3]}` } : {}),
  };
  const { BYDAY, BYMONTHDAY, BYMONTH, BYSETPOS } = rule;
  if (every === "week") {
    if (BYMONTHDAY || BYMONTH || BYSETPOS) return undefined;
    const days = BYDAY?.split(",");
    if (days && !days.includes(weekdayOf(start))) return undefined;
    if (rule.WKST && rule.WKST !== "MO" && base.interval !== 1 && (days?.length ?? 1) > 1) return undefined;
    return repeatOf({ ...base, ...(days ? { days } : {}) });
  }
  if (every === "month" && BYDAY) {
    const [, n, on] = /^(-?\d)?([A-Z]{2})$/.exec(BYDAY) ?? [];
    const nth = Number(n ?? BYSETPOS);
    if (BYMONTHDAY || BYMONTH || (n && BYSETPOS) || on !== weekdayOf(start) || (nth !== nthOf(start) && !(nth === -1 && addDays(start, 7).slice(0, 7) !== start.slice(0, 7)))) return undefined;
    return repeatOf({ ...base, nth });
  }
  if (BYDAY || BYSETPOS || (BYMONTHDAY && (every === "day" || Number(BYMONTHDAY) !== Number(start.slice(8)))) || (BYMONTH && (every !== "year" || Number(BYMONTH) !== Number(start.slice(5, 7))))) return undefined;
  return repeatOf(base);
}

/** A repeat as Google's line. `endOf` gives the last instant of a day in the event's time zone, or nothing for a whole-day event. */
export function writeRule({ every, interval, days, nth, until, count }: Repeat, start: string, endOf?: (day: string) => number): string[] {
  const stamp = (at: number) => new Date(at).toISOString().replace(/[-:]|\.\d{3}/g, "");
  return ["RRULE:" + [
    `FREQ=${FREQ[every]}`, ...(interval ? [`INTERVAL=${interval}`] : []), ...(every === "week" ? [`BYDAY=${(days ?? [weekdayOf(start)]).join(",")}`] : []),
    ...(nth ? [`BYDAY=${nth}${weekdayOf(start)}`] : []), ...(count ? [`COUNT=${count}`] : []),
    ...(until ? [`UNTIL=${endOf ? stamp(endOf(until)) : until.replaceAll("-", "")}`] : []),
  ].join(";")];
}

/** Every day the repeat falls on, from its first, `start`, to `to`. */
export function datesOf(repeat: Repeat, start: string, to: string): string[] {
  const { every, interval = 1, days, nth, until, count = Infinity } = repeat;
  const end = until && until < to ? until : to;
  const found: string[] = [];
  const [year, month, date] = start.split("-").map(Number);
  const monday = addDays(start, -WEEK.indexOf(weekdayOf(start)));
  for (let n = 0; n < LOOKS && found.length < count; n++) {
    let round: string[];
    if (every === "day") round = [addDays(start, n * interval)];
    else if (every === "week") round = (days ?? [weekdayOf(start)]).map((one) => addDays(monday, n * interval * 7 + WEEK.indexOf(one))).filter((on) => on >= start);
    else {
      const at = new Date(Date.UTC(year, month - 1 + n * interval * (every === "year" ? 12 : 1), 1)), y = at.getUTCFullYear(), m = at.getUTCMonth();
      const offset = (WEEK.indexOf(weekdayOf(start)) - WEEK.indexOf(weekdayOf(day(at.getTime()))) + 7) % 7;
      const on = !nth ? date : nth > 0 ? 1 + offset + (nth - 1) * 7 : 1 + offset + Math.floor((last(y, m) - 1 - offset) / 7) * 7;
      round = on <= last(y, m) ? [day(Date.UTC(y, m, on))] : [];
      if (!round.length && day(at.getTime()) > end) break;
    }
    if (round.length && round[0] > end) break;
    found.push(...round.filter((on) => on <= end));
  }
  return found.slice(0, count);
}

/** The first day from `start` on that a weekly repeat falls on: Google counts an event's own first date whether or not its days name it. */
export function firstDay({ days }: Repeat, start: string): string {
  for (let by = 0; days && by < 7; by++) if (days.includes(weekdayOf(addDays(start, by)))) return addDays(start, by);
  return start;
}

/** Whether the repeat falls on `on`, so an event there can be its first date. */
export const fits = (repeat: Repeat, on: string): boolean => datesOf({ ...repeat, until: undefined, count: 1 }, on, on)[0] === on;

/** A monthly repeat on a weekday, on whichever of the month's `on` is when it isn't already. */
export const nthAt = (repeat: Repeat, on: string): Repeat => repeat.nth && !fits(repeat, on) ? { ...repeat, nth: nthOf(on) } : repeat;

/** A repeat after one of its dates moved to another day: that day of the week moves with it, and as many dates are left as before. */
export function movedTo(repeat: Repeat, from: string, to: string): Repeat {
  if (from === to) return repeat;
  const days = new Set(repeat.days);
  days.delete(weekdayOf(from));
  days.add(weekdayOf(to));
  const next = nthAt({ ...repeat, ...(repeat.days ? { days: WEEK.filter((one) => days.has(one)) } : {}) }, to);
  // Months differ in which days they have, so there the end moves as far as the date did.
  if (repeat.until && !repeat.nth && (repeat.every === "month" || repeat.every === "year")) return { ...next, until: addDays(repeat.until, daysBetween(from, to)) };
  if (repeat.until && repeat.days) {
    // Only that day of the week moves, perhaps past the others, so it ends on whichever is then last.
    const kept = datesOf(repeat, addDays(from, -7 * (repeat.interval ?? 1)), repeat.until).map((one) => weekdayOf(one) === weekdayOf(from) ? addDays(one, daysBetween(from, to)) : one).sort().at(-1);
    return kept ? { ...next, until: kept } : next;
  }
  const left = repeat.until ? datesOf(repeat, from, repeat.until).length : 0;
  const until = left ? datesOf({ ...next, until: undefined, count: left }, to, addDays(repeat.until!, Math.abs(daysBetween(from, to)) + 400)).at(-1) : undefined;
  return until ? { ...next, until } : next;
}

const listed = (words: string[]) => words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;

/** "every 2 weeks on Mon and Wed, until Mar 3, 2027". `start` is the day it is read from. */
export function sayRepeat({ every, interval, days, nth, until, count }: Repeat, start: string): string {
  const often = interval ? `every ${interval} ${every}s` : `every ${every}`;
  const named = days ?? [weekdayOf(start)];
  const date = (on: string, year = false) => new Date(ms(on)).toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric", ...(year ? { year: "numeric" } : {}) });
  const on = every === "week" ? (named.join() === "MO,TU,WE,TH,FR" ? (interval ? " on weekdays" : "") : named.length === 7 ? "" : ` on ${listed(named.map((one) => NAMES[one]))}`)
    : every === "month" ? (nth ? ` on the ${ORDINALS[nth]} ${NAMES[weekdayOf(start)]}` : ` on day ${Number(start.slice(8))}`) : every === "year" ? ` on ${date(start)}` : "";
  const head = every === "week" && !interval && named.join() === "MO,TU,WE,TH,FR" ? "every weekday" : every === "week" && !interval && named.length === 7 ? "every day" : often + on;
  return head + (until ? `, until ${date(until, true)}` : count ? `, ${count} ${count === 1 ? "time" : "times"}` : "");
}

/** A repeat Remy can't write, in as many words as are sure. */
export function sayRule(lines: unknown): string {
  const rule = (Array.isArray(lines) ? lines : []).map(String).find((line) => /^RRULE:/i.test(line))?.slice(6).toUpperCase() ?? "";
  const part = (key: string) => new RegExp(`(?:^|;)${key}=([^;]+)`).exec(rule)?.[1];
  const every = (Object.keys(FREQ) as Every[]).find((one) => FREQ[one] === part("FREQ")), interval = Number(part("INTERVAL") ?? 1);
  if (!every) return "on dates set in Google Calendar";
  const often = interval > 1 ? `every ${interval} ${every}s` : `every ${every}`, days = part("BYMONTHDAY")?.split(",").map(Number);
  const plain = days?.every((one) => one > 0) && every === "month" && !part("BYDAY") && !part("BYSETPOS") && !part("BYMONTH");
  return plain ? `${often} on ${days!.length > 1 ? "days" : "day"} ${listed(days!.map(String))}` : `${often}, on dates set in Google Calendar`;
}
