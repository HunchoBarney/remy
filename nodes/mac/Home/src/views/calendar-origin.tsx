import { useEffect, useMemo } from "react"
import { EventCalendar, type CalendarEvent, type EventColor } from "@/vendor/origin-event-calendar"
import type { CalEvent, CalendarSource } from "@/bridge/types"
import { colorName, draftEvent, href, travelNote, type ColorName } from "@/lib/calendar-adapt"
import { clock } from "@/lib/clock"
import { useClient } from "@/state"

const palette: Record<ColorName, EventColor> = { red: "rose", orange: "orange", yellow: "amber", green: "emerald", blue: "sky", purple: "violet", gray: "sky" }

export function CalendarOrigin({ events, calendars, fallback }: { events: CalEvent[]; calendars: CalendarSource[]; fallback: string }) {
  const client = useClient()
  useEffect(() => { client.loadCalendar(clock() - 45 * 86_400_000, clock() + 75 * 86_400_000) }, [client])
  const byId = useMemo(() => new Map(events.map((e) => [e.id, e])), [events])
  const color = new Map(calendars.map((c) => [c.id, palette[colorName(c.color)]]))
  const mapped: CalendarEvent[] = events.map((e) => ({
    id: e.id,
    title: e.title,
    start: new Date(e.start),
    end: new Date(e.end),
    allDay: e.all_day,
    color: color.get(e.calendar),
    location: e.place,
    description: [travelNote(e), e.link && `Join: ${href(e.link)}`, e.notes].filter(Boolean).join("\n") || undefined,
  }))
  const toNew = (e: CalendarEvent, calendar = fallback) => draftEvent(calendar, e.title, e.start, e.end, e.allDay, e.location, byId.get(e.id)?.link, byId.get(e.id)?.notes)
  return (
    <EventCalendar
      className="h-full"
      initialView="week"
      events={mapped}
      onEventAdd={(e) => client.send({ type: "calendar.create", event: toNew(e) }, "calendar-edit")}
      onEventUpdate={(e) => { const was = byId.get(e.id); client.send({ type: "calendar.update", event: { ...was, ...toNew(e, was?.calendar), id: e.id } }, "calendar-edit") }}
      onEventDelete={(id) => client.send({ type: "calendar.delete", event: id }, "calendar-edit")}
    />
  )
}
