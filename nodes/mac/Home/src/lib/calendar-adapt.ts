import type { AgendaItem, CalEvent, CalendarSource, EventDeletion, NewEvent } from "@/bridge/types"
import type { DetailedCalendarEvent } from "@/components/calendar-types"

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

export const canEditEventDescription = (id: string) => !id.startsWith("outlook:")

export function calendarEventKey(event: Pick<CalEvent, "calendar" | "id">): string {
  return JSON.stringify([event.calendar, event.id])
}

export function eventDeletion(event: CalEvent): EventDeletion {
  const { id, calendar, title, start, end, all_day } = event
  return id.startsWith("mac:") ? id : { id, calendar, title, start, end, all_day }
}

export function draftEvent(event: DetailedCalendarEvent, fallback: string): NewEvent {
  return { calendar: event.calendarId ?? fallback, title: event.title.trim() || "New event", start: event.start.getTime(), end: event.end.getTime(), all_day: event.isAllDay || undefined, place: event.location || undefined, link: event.conference?.url || undefined, notes: event.description || undefined }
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
