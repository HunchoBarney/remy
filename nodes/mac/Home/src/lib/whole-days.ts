import { addDays, startOfDay } from "date-fns"
import type { CalEvent } from "@/bridge/types"
import type { DetailedCalendarEvent } from "@/components/calendar-types"
import { dayLabel } from "@/lib/format"

/** The last day an all-day event is on. Calendars end one at the midnight after it, and the Mac's own a second sooner. */
export const lastDay = (start: number, end: number) => startOfDay(Math.max(start, end - 1))

/** An event's times for the grid, which ends an all-day event on its last day. */
export const gridTimes = ({ start, end, all_day }: Pick<CalEvent, "start" | "end" | "all_day">) =>
  ({ start: new Date(start), end: all_day ? lastDay(start, end) : new Date(end) })

/** The grid's times as calendars keep them: an all-day event ends at the midnight after its last day. */
export const calendarTimes = ({ start, end, isAllDay }: Pick<DetailedCalendarEvent, "start" | "end" | "isAllDay">) =>
  isAllDay ? { start: startOfDay(start).getTime(), end: addDays(startOfDay(end), 1).getTime() } : { start: start.getTime(), end: end.getTime() }

/** When an event on the grid is over: an all-day one lasts until its last day is. */
export const overAt = (event: Pick<DetailedCalendarEvent, "start" | "end" | "isAllDay">) => new Date(calendarTimes(event).end)

/** The days an all-day event covers: "Tomorrow", or "Dec 22 – Dec 24". */
export function daysLabel(start: number, end: number, now: number, say = (at: number) => dayLabel(at, now)) {
  const first = say(start), last = say(lastDay(start, end).getTime())
  return first === last ? first : `${first} – ${last}`
}
