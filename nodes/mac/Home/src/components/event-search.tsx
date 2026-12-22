import { useEffect } from "react"
import { CalendarDays } from "lucide-react"
import { active } from "@/bridge/connections"
import type { FoundEvent, Person } from "@/bridge/types"
import { CommandGroup, CommandItem, CommandShortcut } from "@/components/ui/command"
import { PaletteGroup } from "@/components/palette-group"
import { openDetail } from "@/lib/detail"
import { clock } from "@/lib/clock"
import { dayLabel } from "@/lib/format"
import { askDay } from "@/lib/show-day"
import { useClient, useRemyState } from "@/state"

const TYPING_MS = 250
const long = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric" })
const when = (at: number) => new Date(at).getFullYear() === new Date(clock()).getFullYear() ? dayLabel(at, clock()) : long.format(at)
const plain = (value: string) => value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()

interface Row { id: string; title: string; at: number; end: number; all_day?: boolean; calendar?: string; place?: string; attendees?: Person[]; reminder?: boolean; found?: FoundEvent }

/** Events matching what he typed in ⌘K: what Home already holds at once, then every day of every Google Calendar as it answers. */
export function EventSearch({ query, run, openCalendar }: { query: string; run: (open: () => void) => void; openCalendar: () => void }) {
  const client = useClient()
  const { agenda, apps, calendar, connection, eventSearch, features, removing } = useRemyState()
  const q = query.trim()
  const google = apps.find((app) => app.slug === "googlecalendar")
  const connected = active(google).filter((key) => !removing.includes(key))
  const unreachable = google?.accounts?.some((a) => a.status !== "connected" && !a.removal && !removing.includes(a.key))
  const able = features.includes("calendar.find") && connected.length > 0
  const searchable = able && connection === "online"
  const accounts = connected.join()
  useEffect(() => {
    if (!searchable) return
    const timer = setTimeout(() => client.searchEvents(q), q ? TYPING_MS : 0)
    return () => clearTimeout(timer)
  }, [client, q, searchable, accounts])
  useEffect(() => () => client.searchEvents(""), [client])
  if (!q) return null

  const words = plain(q).split(/\s+/)
  const has = (row: Row) => {
    const text = plain([row.title, row.place, ...(row.attendees ?? []).filter((p) => !p.you).flatMap((p) => [p.name, p.email])].filter(Boolean).join("\n"))
    return words.every((word) => text.includes(word))
  }
  const now = clock()
  const nearest = (a: Row, b: Row) => Number(b.end > now) - Number(a.end > now) || (a.end > now ? a.at - b.at : b.at - a.at)
  const series = (row: Row) => `${row.calendar ?? ""}\n${plain(row.title)}`

  const answered = eventSearch?.query === q ? eventSearch.rows : null
  const found: Row[] = (answered ?? []).filter((event) => connected.includes(event.connection_key))
    .map((event) => ({ id: event.id, title: event.title, at: event.start, end: event.end, all_day: event.all_day, calendar: event.calendar, found: event }))
  const listed: Row[] = [
    ...(calendar?.events ?? []).map((e) => ({ id: e.id, title: e.title, at: e.start, end: e.end, all_day: e.all_day, calendar: e.calendar, place: e.place, attendees: e.attendees })),
    ...agenda.map((a) => ({ id: a.id, title: a.title, at: a.at, end: a.end ?? a.at, calendar: a.calendar, place: a.place, reminder: a.kind === "reminder" })),
  ].filter(has).sort(nearest)
  const held = new Set(found.flatMap((row) => [row.id, series(row)]))
  const rows = [...found, ...listed.filter((row) => {
    if (held.has(row.id) || held.has(series(row))) return false
    held.add(row.id).add(series(row))
    return true
  })].sort(nearest)

  const status = searchable && !answered ? "Searching Calendar…"
    : (able && (!searchable || eventSearch?.failed)) || (features.includes("calendar.find") && unreachable) ? "Couldn’t search Calendar" : undefined
  return (<>
    <PaletteGroup heading="Events" items={rows}>
      {(row) => (
        <CommandItem key={row.id} value={`event:${row.id}`} keywords={[row.title]} onSelect={() => run(() => {
          if (row.found) client.keepEvent(row.found)
          if (!row.reminder) { askDay({ at: row.at, all_day: row.all_day }); openCalendar() }
          openDetail({ kind: "event", id: row.id })
        })}>
          <CalendarDays /><span className="truncate">{row.title}</span>
          <CommandShortcut className="shrink-0 pl-3 tracking-normal">{when(row.at)}</CommandShortcut>
        </CommandItem>
      )}
    </PaletteGroup>
    {status && (
      <CommandGroup heading={rows.length ? undefined : "Events"}>
        <CommandItem value="event status" keywords={[status]} disabled><CalendarDays /><span className="text-muted-foreground" role="status">{status}</span></CommandItem>
      </CommandGroup>
    )}
  </>)
}
