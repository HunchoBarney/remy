import { useEffect, useRef } from "react"
import type { CalEvent } from "@/bridge/types"
import { calendarEventKey, editEvent } from "@/lib/calendar-adapt"
import { clock } from "@/lib/clock"
import { whenRange } from "@/lib/format"
import { daysLabel } from "@/lib/whole-days"
import { takenBack } from "@/next/undo"
import { useClient } from "@/state"
import type { DetailedCalendarEvent } from "@/components/calendar-types"

const same = (a: CalEvent, b: CalEvent) =>
  (["id", "title", "start", "end", "place", "link", "notes"] as const).every((part) => a[part] === b[part]) && Boolean(a.all_day) === Boolean(b.all_day)
const sameTimes = (a: CalEvent, b: CalEvent) => a.start === b.start && a.end === b.end && Boolean(a.all_day) === Boolean(b.all_day)

/** The Mac names an event by when it starts. */
const named = (event: CalEvent) => event.id.startsWith("mac:") ? { ...event, id: event.id.replace(/@\d+$/, `@${event.start}`) } : event

const saysWhen = ({ start, end, all_day }: CalEvent) => all_day ? daysLabel(start, end, clock()) : whenRange(start, end)

/** An event he is changing, by the row the calendar still shows. */
interface Change {
  row: CalEvent
  /** As last saved, and as he last left it, saved or not. */
  kept: CalEvent; now: CalEvent
  /** What Undo goes back to once every save is answered. */
  back?: CalEvent
  waiting: number
}

/** Saves what he changes on the grid, and once a new time is saved offers the old one back. */
export function useEventChanges(byId: Map<string, CalEvent>, home: string) {
  const client = useClient()
  const rows = useRef(byId)
  // What he changed that the calendar hasn't read back yet
  const ahead = useRef(new Map<string, Change>())
  useEffect(() => {
    rows.current = byId
    for (const [key, { row, waiting }] of ahead.current) {
      const read = byId.get(key)
      // A read that lands while a save is out may be from before it
      if (waiting ? read && !same(read, row) : read !== row) ahead.current.delete(key)
    }
  }, [byId])
  const latest = (key: string) => ahead.current.get(key)?.now ?? client.state.calendarGrid?.events.find((e) => calendarEventKey(e) === key)
  /** Resolves with the event as saved and as it was before, once nothing more he did to it is waiting. */
  const save = async (key: string, row: CalEvent, sent: CalEvent) => {
    const change = ahead.current.get(key) ?? { row, kept: row, now: row, waiting: 0 }
    ahead.current.set(key, change)
    const now = change.now = named({ ...change.now, ...sent })
    change.waiting++
    const saved = await client.edits.save(sent)
    change.waiting--
    if (saved) { change.back = change.kept; change.kept = now }
    if (change.waiting) return
    const { kept, back } = change
    change.now = kept
    change.back = undefined
    if (ahead.current.get(key) === change) {
      const read = rows.current.get(key)
      if (read && same(read, change.row)) change.row = read
      else ahead.current.delete(key)
    }
    return back && { now: kept, was: back }
  }
  return async (event: DetailedCalendarEvent) => {
    const row = byId.get(event.id)
    if (!row) return
    const saved = await save(event.id, row, editEvent(event, ahead.current.get(event.id)?.now ?? row))
    if (!saved || sameTimes(saved.now, saved.was)) return
    const { now, was } = saved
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
