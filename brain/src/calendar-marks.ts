import type { Attendee, CalEvent, CalendarSource, PlanCache } from "./calendar.ts";

/** One event of a year: when it starts and ends, then 1 when it takes whole days, 2 when he declined it, 3 for both. */
export type Mark = [start: number, end: number, kind?: number];
/** A mark as it is saved: with its event's id, so one that moved leaves its old day. */
export type SavedMark = [start: number, end: number, kind: number, id: string];
/** What a read of a year saved for one calendar. */
export type YearPage = { rows: SavedMark[]; incomplete: boolean; checked_at: number };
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

/** Puts days just read from the app into the years saved of that calendar, so opening Year again shows them without another read. */
export function markYears(cache: PlanCache, prefix: string, from: number, to: number, events: SavedMark[], cut: boolean): void {
  const found = new Set(events.map(([, , , id]) => id));
  for (const [name, year] of cache.entries<YearPage>(prefix)) {
    const [, first, last] = /(\d+):(\d+):year$/.exec(name) ?? [];
    const start = Math.max(from, Number(first)), end = Math.min(to, Number(last));
    if (!first) continue;
    const inside = ([starts, ends]: SavedMark) => start < end && ends > start && starts < end;
    // An event found on these days is nowhere else. A read cut short says nothing about what it left out.
    const left = year.rows.filter((mark) => !found.has(mark[3]) && (cut || !inside(mark)));
    if (start < end || left.length < year.rows.length) cache.rewrite(yearKey(prefix, Number(first), Number(last)), { ...year, rows: [...left, ...events.filter(inside)] });
  }
}
