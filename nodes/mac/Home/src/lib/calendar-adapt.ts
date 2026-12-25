import type { AgendaItem, CalEvent, CalendarSource, EventDeletion, NewEvent } from "@/bridge/types"
import type { DetailedCalendarEvent } from "@/components/calendar-types"
import type { RemyState } from "@/bridge/client"
import { cardRef } from "@/lib/card-apply"
import { calendarTimes } from "@/lib/whole-days"

type ColorName = "red" | "orange" | "yellow" | "green" | "blue" | "purple" | "gray"

export function colorName(hex: string): ColorName {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex)
  if (!m) return "gray"
  const [r, g, b] = m.slice(1).map((x) => parseInt(x, 16) / 255)
  const max = Math.max(r, g, b), min = Math.min(r, g, b)
  if (max - min < 0.08) return "gray"
  const h = max === r ? ((g - b) / (max - min) + 6) % 6 : max === g ? (b - r) / (max - min) + 2 : (r - g) / (max - min) + 4
  const deg = h * 60
  if (deg < 15 || deg >= 330) return "red"
  if (deg < 40) return "orange"
  if (deg < 65) return "yellow"
  if (deg < 170) return "green"
  if (deg < 255) return "blue"
  return "purple"
}

export function conferenceProvider(url: string) {
  if (/zoom\.us/.test(url)) return "zoom" as const
  if (/meet\.google/.test(url)) return "google-meet" as const
  if (/teams\.(microsoft|live)/.test(url)) return "microsoft-teams" as const
  return "other" as const
}

export const href = (link: string) => (/^https?:/.test(link) ? link : `https://${link}`)

export function calendarAdd(event: NewEvent, epoch?: string) {
  const key = `manual:${cardRef(event.calendar)}:${event.start}:${cardRef(event.title.trim().toLowerCase())}`
  return { type: "calendar.create", event, dedupe: true, epoch,
    ...(!event.calendar.startsWith("mac:") && { key, recheck: true as const, manual_key: key }) } as const
}

/** Longer than the brain takes to read an event, save it and check, so Save isn't offered again while Google may still take the first. */
export const SAVE_WAIT_MS = 65_000

/** How far ahead Home looks for the next event, even across midnight. */
export const NEXT_LOOKAHEAD = 3 * 60 * 60_000

/** Whether he said no to it. On someone else's calendar `attendees` marks its holder as him, and `guest_list` marks him. */
export const declined = ({ answer, attendees, guest_list }: Pick<CalEvent, "answer" | "attendees" | "guest_list">) =>
  (answer?.status ?? (guest_list ?? attendees)?.find((p) => p.you)?.status) === "no"

export function todaySchedule({ calendar, connection, errors, stale }: RemyState, now: number) {
  const start = new Date(now).setHours(0, 0, 0, 0)
  const end = new Date(now).setHours(24, 0, 0, 0)
  const covered = calendar && calendar.from === start && calendar.to >= end
  const ready = !!covered && !!calendar.checkedAt && !calendar.loading && connection === "online" &&
    stale.calendar === undefined && !errors["load-calendar"]
  const holdIssue = !calendar?.checkedAt || now - calendar.checkedAt >= 5 * 60_000
    ? "Refresh today before holding time."
    : calendar.conflicting ? "Calendar views disagree. Refresh before holding time."
    : !Array.isArray(calendar.incomplete) ? "Today’s coverage isn’t confirmed."
    : calendar.incomplete.length ? `Couldn’t check all events in ${calendar.incomplete.join(", ")}.` : undefined
  const sources = covered ? calendar.calendars.filter(c => c.shown) : []
  const shown = new Set(sources.map(c => c.id))
  const left = covered ? calendar.events.filter(e => !e.all_day && !declined(e) && shown.has(e.calendar) && e.end > now && e.start < end)
    .sort((a, b) => a.start - b.start) : []
  const upcoming = covered ? calendar.events.filter(e => !e.all_day && !declined(e) && shown.has(e.calendar) && e.end > now && e.start < now + NEXT_LOOKAHEAD)
    .sort((a, b) => a.start - b.start) : []
  const event = left.find(e => e.start >= now - 10 * 60_000) ?? upcoming.find(e => e.start >= now - 10 * 60_000) ?? left[0] ?? upcoming[0]
  const color = sources.find(c => c.id === event?.calendar)?.color ?? "#507EEC"
  return { now, ready, event, color, left, sources, holdIssue }
}

const MINUTE = 60_000
const quarter = (time: number) => Math.ceil(time / (15 * MINUTE)) * 15 * MINUTE

export function focusGaps({ now, ready, left, holdIssue }: ReturnType<typeof todaySchedule>) {
  const gaps: { start: number; end: number; limit: number; until: string }[] = []
  if (!ready || holdIssue) return gaps
  let cursor = quarter(Math.max(now, new Date(now).setHours(9, 0, 0, 0)))
  const close = new Date(now).setHours(18, 0, 0, 0)
  const add = (limit: number, until: string) => {
    if (limit - cursor >= 30 * MINUTE) gaps.push({ start: cursor, end: Math.min(limit, cursor + 120 * MINUTE), limit, until })
  }
  for (const e of left) {
    if (e.start >= close) break
    add(e.start, e.title)
    cursor = Math.max(cursor, quarter(e.end))
  }
  add(close, "")
  return gaps.slice(0, 3)
}

export const canEditEventDescription = (id: string) => !id.startsWith("outlook:")

export function calendarEventKey(event: Pick<CalEvent, "calendar" | "id">): string {
  return JSON.stringify([event.calendar, event.id])
}

export function eventDeletion(event: CalEvent): EventDeletion {
  const { id, calendar, title, start, end, all_day } = event
  return id.startsWith("mac:") ? id : { id, calendar, title, start, end, all_day }
}

export function draftEvent(event: DetailedCalendarEvent, fallback: string): NewEvent {
  return { calendar: event.calendarId ?? fallback, title: event.title.trim() || "New event", ...calendarTimes(event), all_day: event.isAllDay || undefined, place: event.location || undefined, link: event.conference?.url || undefined, notes: event.description || undefined }
}

export function editEvent(event: DetailedCalendarEvent, before: CalEvent): CalEvent {
  const { place, link, notes, ...fields } = draftEvent(event, before.calendar)
  const sameLink = link === (before.link ? href(before.link) : undefined)
  const update = { ...fields, id: before.id }
  if (!before.calendar.startsWith("mac:")) {
    return { ...update, place, link: sameLink ? before.link : link, notes: canEditEventDescription(before.id) ? notes : before.notes }
  }
  return {
    ...update,
    ...(place !== before.place && { place: place ?? "" }),
    ...(notes !== before.notes && { notes: notes ?? "" }),
  }
}

export function timelineEvents(
  calendar: { from: number; to: number; loading: boolean; calendars: CalendarSource[]; events: CalEvent[] } | null,
  agenda: AgendaItem[],
  start: number,
  end: number,
): CalEvent[] {
  const visibility = new Map(calendar?.calendars.map((source) => [source.id, source.shown]))
  if (calendar && calendar.from <= start && calendar.to >= end) {
    const events = calendar.events.filter((event) => visibility.get(event.calendar) && event.start < end && event.end > start)
    if (!calendar.loading || events.length) return events
  }
  return agenda.filter((item) => item.kind === "event" && (!item.calendar || visibility.get(item.calendar) !== false))
    .map((item) => ({ id: item.id, calendar: item.calendar ?? "", title: item.title, start: item.at, end: item.end ?? item.at + 1_800_000, place: item.place, link: item.link }))
    .filter((event) => event.start < end && event.end > start)
}
