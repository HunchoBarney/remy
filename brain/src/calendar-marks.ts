import type { Attendee, CalEvent, CalendarSource, PlanCache } from "./calendar.ts";

/** One event of a year: when it starts and ends, then 1 when it takes whole days, 2 when he declined it, 3 for both. */
export type Mark = [start: number, end: number, kind?: number];
/** A mark as it is saved: with its event's id, so one that moved leaves its old day. */
export type SavedMark = [start: number, end: number, kind: number, id: string];
/** What a read of a year saved for one calendar. */
export type YearPage = { rows: SavedMark[]; incomplete: boolean; checked_at: number; oldest_at?: number };
type Source = Pick<CalendarSource, "account" | "source"> & { default?: boolean };
type Marked = Pick<CalEvent, "id" | "start" | "end" | "all_day" | "attendees" | "answer">;

/** The guests of an event on `calendar`, with him marked: `holder` when Google marked the calendar's holder and that isn't him, and `shown` then names only him. */
export function guestsOn(calendar: Source, attendees?: Attendee[]) {
  const address = calendar.account?.toLowerCase();
  const his = (attendee: Attendee) => Boolean(address && attendee.email?.toLowerCase() === address);
  const marked = attendees?.map((attendee) => his(attendee) ? { ...attendee, you: true } : attendee);
  // On someone else's calendar Google's `self` is its holder, so the list as shown names them, as search does.
  const holder = calendar.source === "googlecalendar" && !calendar.default && marked?.some((attendee) => attendee.you && !his(attendee));
  const shown: Attendee[] | undefined = holder ? marked!.map(({ you: _, ...attendee }) => his(attendee) ? { ...attendee, you: true } : attendee) : marked;
  return { marked, shown, holder };
}

export function markOf(calendar: Source, { id, start, end, all_day, attendees, answer }: Marked): SavedMark {
  const status = (calendar.default ? answer?.status : undefined) ?? guestsOn(calendar, attendees).shown?.find(({ you }) => you)?.status;
  return [start, end, (all_day ? 1 : 0) + (status === "no" ? 2 : 0), id];
}
export const sentMark = ([start, end, kind]: SavedMark): Mark => kind ? [start, end, kind] : [start, end];

/** Where a calendar's year is saved. It isn't named like a range of days, whose events are kept whole. */
export const yearKey = (prefix: string, from: number, to: number) => `${prefix}${from}:${to}:year`;

type Days = { from: number; to: number; started_at: number; events: SavedMark[]; cut: boolean };
/** The years being read now, each with the days read since it was asked for, which its answer may be too old to have. */
const reading = new Set<{ cache: PlanCache; prefix: string; since: Days[] }>();

/** The marks of a year, or of a part of one, with newer days put in them. */
function withDays(page: { rows: SavedMark[]; oldest_at: number }, first: number, last: number, { from, to, events, cut, started_at }: Days) {
  const start = Math.max(from, first), end = Math.min(to, last), found = new Set(events.map(([, , , id]) => id));
  const inside = ([starts, ends]: SavedMark) => start < end && ends > start && starts < end;
  // An event found on these days is nowhere else. A read cut short says nothing about what it left out.
  const added = events.filter(inside);
  return { rows: [...page.rows.filter((mark) => !found.has(mark[3]) && (cut || !inside(mark))), ...added], oldest_at: added.length ? Math.min(page.oldest_at, started_at) : page.oldest_at };
}

/** Reads the marks of a year from the app, with the days that were read in the meantime. */
export async function readMarks(cache: PlanCache, prefix: string, first: number, last: number, started_at: number, read: () => Promise<SavedMark[]>) {
  const current = cache.guard();
  const asked = { cache, prefix, since: [] as Days[] };
  reading.add(asked);
  try {
    const marks = await read();
    current();
    return asked.since.reduce((all, days) => withDays(all, first, last, days), { rows: marks, oldest_at: started_at });
  } finally { reading.delete(asked); }
}

/** Puts days just read from the app into the years of that calendar, saved or being read, so opening Year again shows them without another read. */
export function markYears(cache: PlanCache, prefix: string, days: Days): void {
  for (const asked of reading) if (asked.cache === cache && asked.prefix === prefix) asked.since.push(days);
  for (const [name, year] of cache.entries<YearPage>(prefix)) {
    const [, first, last] = /(\d+):(\d+):year$/.exec(name) ?? [];
    if (first) cache.rewrite(yearKey(prefix, Number(first), Number(last)), { ...year, ...withDays({ rows: year.rows, oldest_at: year.oldest_at ?? year.checked_at }, Number(first), Number(last), days) });
  }
}
