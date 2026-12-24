import { useEffect, useRef } from "react"
import type { CalEvent } from "@/bridge/types"
import { calendarEventKey, editEvent } from "@/lib/calendar-adapt"
import { dayLabel, whenRange } from "@/lib/format"
import { takenBack } from "@/next/undo"
import { useClient } from "@/state"
import type { DetailedCalendarEvent } from "@/components/calendar-types"

const same = (a: CalEvent, b: CalEvent) =>
  (["id", "title", "start", "end", "place", "link", "notes"] as const).every((part) => a[part] === b[part]) && Boolean(a.all_day) === Boolean(b.all_day)
const sameTimes = (a: CalEvent, b: CalEvent) => a.start === b.start && a.end === b.end && Boolean(a.all_day) === Boolean(b.all_day)

/** The Mac names an event by when it starts. */
const named = (event: CalEvent) => event.id.startsWith("mac:") ? { ...event, id: event.id.replace(/@\d+$/, `@${event.start}`) } : event

function saysWhen({ start, end, all_day }: CalEvent) {
  if (!all_day) return whenRange(start, end)
  return [...new Set([dayLabel(start), dayLabel(end - 1)])].join(" – ")
}

/** Saves what he changes on the grid, and once a new time is saved offers the old one back. */
export function useEventChanges(byId: Map<string, CalEvent>, home: string) {
  const client = useClient()
  // What he changed that the calendar hasn't read back yet, by the row it still shows
  const ahead = useRef(new Map<string, { row: CalEvent; now: CalEvent }>())
  useEffect(() => {
    for (const [key, { row }] of ahead.current) {
      const read = byId.get(key)
      if (read && !same(read, row)) ahead.current.delete(key)
    }
  }, [byId])
  const latest = (key: string) => ahead.current.get(key)?.now ?? client.state.calendarGrid?.events.find((e) => calendarEventKey(e) === key)
  const save = async (key: string, row: CalEvent, sent: CalEvent) => {
    const before = ahead.current.get(key)
    const change = { row: before?.row ?? row, now: named({ ...(before?.now ?? row), ...sent }) }
    ahead.current.set(key, change)
    const saved = await client.edits.save(sent)
    const over = ahead.current.get(key)
    if (!saved && over === change) if (before) ahead.current.set(key, before); else ahead.current.delete(key)
    // One he has changed again since offers only the later change back
    return saved && (!over || over === change) ? change.now : undefined
  }
  return async (event: DetailedCalendarEvent) => {
    const row = byId.get(event.id)
    if (!row) return
    const was = ahead.current.get(event.id)?.now ?? row
    const now = await save(event.id, row, editEvent(event, was))
    if (!now || sameTimes(now, was)) return
    if (!await takenBack(`“${now.title}” is now ${saysWhen(now)}`) || home !== `${client.state.homeGeneration}:${client.state.settings?.epoch}`) return
    const key = calendarEventKey(now)
    const found = latest(key) ?? latest(event.id) ?? now
    const { id, calendar, title, place, link, notes } = found
    // The Mac keeps whatever it isn't sent
    const rest = id.startsWith("mac:") ? {} : { place, link, notes }
    const from = ahead.current.has(key) ? key : event.id
    void save(from, ahead.current.get(from)?.row ?? found, { id, calendar, title, start: was.start, end: was.end, all_day: was.all_day, ...rest })
  }
}
