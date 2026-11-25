import { useMemo } from "react"
import { IlamyCalendar, type CalendarEvent } from "@ilamy/calendar"
import type { CalEvent, CalendarSource } from "@/bridge/types"
import { draftEvent } from "@/lib/calendar-adapt"
import { useClient } from "@/state"

export function CalendarIlamy({ events, calendars, fallback, onOpen }: { events: CalEvent[]; calendars: CalendarSource[]; fallback: string; onOpen: (e: CalEvent) => void }) {
  const client = useClient()
  const byId = useMemo(() => new Map(events.map((e) => [e.id, e])), [events])
  const color = new Map(calendars.map((c) => [c.id, c.color]))
  const mapped = events.map((e) => {
    const c = color.get(e.calendar) ?? "#6b7280"
    return { id: e.id, title: e.title, start: new Date(e.start), end: new Date(e.end), allDay: e.all_day, location: e.place, description: e.notes, backgroundColor: `color-mix(in oklab, ${c} 18%, var(--background))`, color: `color-mix(in oklab, ${c} 70%, var(--foreground))` }
  })
  const toNew = (e: CalendarEvent, calendar = fallback) => draftEvent(calendar, e.title, e.start.toDate(), e.end.toDate(), e.allDay, e.location, byId.get(String(e.id))?.link, e.description)
  return (
    <IlamyCalendar
      events={mapped}
      initialView="week"
      firstDayOfWeek="sunday"
      stickyViewHeader
      scrollTime="08:00"
      onDateChange={(_, range) => client.loadCalendar(range.start.valueOf(), range.end.valueOf())}
      onEventClick={(e) => { const found = byId.get(String(e.id)); if (found) onOpen(found) }}
      onEventAdd={(e) => client.send({ type: "calendar.create", event: toNew(e) }, "calendar-edit")}
      onEventUpdate={(e) => { const was = byId.get(String(e.id)); client.send({ type: "calendar.update", event: { ...was, ...toNew(e, was?.calendar), id: String(e.id) } }, "calendar-edit") }}
      onEventDelete={(e) => client.send({ type: "calendar.delete", event: String(e.id) }, "calendar-edit")}
    />
  )
}
