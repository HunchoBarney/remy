import { useEffect } from "react"
import type { CalEvent } from "@/bridge/types"
import { editEvent } from "@/lib/calendar-adapt"
import { clock } from "@/lib/clock"
import { whenRange } from "@/lib/format"
import { daysLabel } from "@/lib/whole-days"
import { takenBack } from "@/next/undo"
import { useClient } from "@/state"
import type { DetailedCalendarEvent } from "@/components/calendar-types"

const saysWhen = ({ start, end, all_day }: CalEvent) => all_day ? daysLabel(start, end, clock()) : whenRange(start, end)

/** Saves what he changes on the grid, and once a new time is saved offers the old one back. */
export function useEventChanges(byId: Map<string, CalEvent>) {
  const client = useClient()
  useEffect(() => client.edits.look(), [client, byId])
  return (event: DetailedCalendarEvent) => {
    const row = byId.get(event.id)
    if (row) client.edits.save(editEvent(event, row), (now, over) => takenBack(`“${now.title}” is now ${saysWhen(now)}`, over))
  }
}
