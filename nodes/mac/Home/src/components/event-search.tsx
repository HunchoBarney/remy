import { useEffect } from "react"
import { CalendarDays } from "lucide-react"
import { among, calendarKeys } from "@/bridge/connections"
import type { FoundEvent, Person } from "@/bridge/types"
import { CommandGroup, CommandItem, CommandShortcut } from "@/components/ui/command"
import { PaletteGroup } from "@/components/palette-group"
import { openDetail } from "@/lib/detail"
import { clock } from "@/lib/clock"
import { dayLabel } from "@/lib/format"
import { askDay } from "@/lib/show-day"
import { daysLabel } from "@/lib/whole-days"
import { useClient, useRemyState } from "@/state"

const TYPING_MS = 250
const long = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric" })
const when = (at: number) => new Date(at).getFullYear() === new Date(clock()).getFullYear() ? dayLabel(at, clock()) : long.format(at)
const plain = (value: string) => value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()

interface Row { id: string; title: string; at: number; end: number; all_day?: boolean; place?: string; attendees?: Person[]; reminder?: boolean; google?: boolean; account?: string; found?: FoundEvent }
/** What a row is known by: its id, the series it repeats in, and the same words at the same time, which is one event on two calendars. */
const names = (row: Row) => [row.id, row.id.replace(/(_\d{8}(T\d{6}Z)?|@\d+)$/, ""), `${plain(row.title)}\n${row.at}\n${row.end}`]

/** Events matching what he typed in ⌘K: what Home already holds at once, then every day of every Google Calendar as it answers. */
export function EventSearch({ query, run, openCalendar }: { query: string; run: (open: () => void) => void; openCalendar: () => void }) {
  const client = useClient()
  const state = useRemyState()
  const { agenda, apps, calendar, connection, eventAccounts, eventSearch, features, removing } = state
  const q = query.trim()
  const google = apps.find((app) => app.slug === "googlecalendar")
  const connected = calendarKeys(state)
  const unreachable = google?.accounts?.some((a) => a.status !== "connected" && !a.removal && !removing.includes(a.key))
  // While the inventory can't say, the Brain is asked anyway: it checks its own, and says when it can't.
  const able = features.includes("calendar.find") && connected?.length !== 0
  const searchable = able && connection === "online"
  const accounts = connected?.join()
  const answer = eventSearch?.query === q && eventSearch.rows ? eventSearch : null
  // An account he sees connected that the search couldn't use has to sign in again.
  const missed = Boolean(answer?.accounts && google?.accounts && connected?.some((key) => !answer.accounts!.includes(key)))
  useEffect(() => { if (missed) client.loadApps() }, [client, missed])
  useEffect(() => {
    if (!searchable) return
    const timer = setTimeout(() => client.searchEvents(q), q ? TYPING_MS : 0)
    return () => clearTimeout(timer)
  }, [client, q, searchable, accounts])
  useEffect(() => () => client.searchEvents(""), [client])
  // Today's events Home holds are read again as he starts, so one cancelled since the last read doesn't stay.
  const asking = searchable && q !== ""
  useEffect(() => { if (asking) client.refreshCalendar() }, [client, asking])
  if (!q) return null

  const words = plain(q).split(/\s+/)
  const text = (row: Row) => plain([row.title, row.place, ...(row.attendees ?? []).filter((p) => !p.you).flatMap((p) => [p.name, p.email])].filter(Boolean).join("\n"))
  const now = clock()
  const nearest = (a: Row, b: Row) => Number(b.end > now) - Number(a.end > now) || (a.end > now ? a.at - b.at : b.at - a.at)
  const signedIn = (account?: string) => among(connected, account) && among(eventAccounts, account)
  // Google matches whole words, so only for those does a full answer without a row Home holds mean the row is out of date.
  const searched = (row: Row) => Boolean(answer && !answer.failed && !missed && row.google && words.every((word) => text(row).split(/[^\p{L}\p{N}]+/u).includes(word)))

  const found: Row[] = (answer?.rows ?? []).filter((event) => signedIn(event.connection_key))
    .map((event) => ({ id: event.id, title: event.title, at: event.start, end: event.end, all_day: event.all_day, account: event.connection_key, found: event }))
  const sources = new Map(calendar?.calendars.map((source) => [source.id, source]))
  const listed: Row[] = [
    ...(calendar?.events ?? []).map((e) => {
      const source = sources.get(e.calendar)
      return { id: e.id, title: e.title, at: e.start, end: e.end, all_day: e.all_day, place: e.place, attendees: e.attendees, google: source?.source === "googlecalendar", account: source?.connection_key }
    }),
    ...agenda.map((a) => ({ id: a.id, title: a.title, at: a.at, end: a.end ?? a.at, place: a.place, reminder: a.kind === "reminder" })),
  ].filter((row: Row) => words.every((word) => text(row).includes(word)) && (!row.google || signedIn(row.account)) && !searched(row)).sort(nearest)
  const held = new Set(found.flatMap(names))
  const rows = [...found, ...listed.filter((row) => {
    if (names(row).some((name) => held.has(name))) return false
    names(row).forEach((name) => held.add(name))
    return true
  })].sort(nearest)

  const status = searchable && !answer ? "Searching Calendar…"
    : (able && (!searchable || answer?.failed || missed)) || (features.includes("calendar.find") && unreachable) ? "Couldn’t search Calendar" : undefined
  return (<>
    <PaletteGroup heading="Events" items={rows}>
      {(row) => (
        <CommandItem key={row.id} value={`event:${row.id}`} keywords={[row.title]} onSelect={() => run(() => {
          if (row.found) client.keepEvent(row.found)
          if (!row.reminder) { askDay({ at: row.at, all_day: row.all_day }); openCalendar() }
          openDetail({ kind: "event", id: row.id, searched: { account: row.account, found: Boolean(row.found) } })
        })}>
          <CalendarDays /><span className="truncate">{row.title}</span>
          <CommandShortcut className="shrink-0 pl-3 tracking-normal">{row.all_day ? daysLabel(row.at, row.end, clock(), when) : when(row.at)}</CommandShortcut>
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
