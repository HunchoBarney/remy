import { useCallback, useEffect, useMemo, useState } from "react"
import { toast } from "sonner"
import { Dialog } from "@/components/ui/dialog"
import { PanelLeftOpen } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { CalendarProvider, useCalendar } from "@/components/calendar-provider"
import { CalendarShortcuts } from "@/components/calendar"
import { HomeEventDetails } from "@/components/event-detail-parts"
import { CalendarNavigation, CalendarPeriodLabel, CalendarViewSwitcher } from "@/components/calendar-header"
import { TimeGrid } from "@/components/time-grid"
import { MonthView } from "@/components/month-view"
import { AgendaView } from "@/components/agenda-view"
import { YearView } from "@/components/year-view"
import { MiniCalendar } from "@/components/mini-calendar"
import { EventDraft, NewEventButton, QuickEvent } from "@/components/quick-event"
import { EventDeleter, EventEditor, SharedDeleter } from "@/components/event-edit"
import { SidebarProvider } from "@/components/ui/sidebar"
import { askDay, useAskedDay } from "@/lib/show-day"
import { among, calendarKeys } from "@/bridge/connections"
import { isWeekend } from "date-fns"
import type { CalendarInfo, DetailedCalendarEvent } from "@/components/calendar-types"
import type { CalEvent, CalendarSource, NewEvent } from "@/bridge/types"
import { calendarEventKey, colorName, conferenceProvider, declined, draftEvent, href } from "@/lib/calendar-adapt"
import { type EventWords, fieldsOf, isShared, takesGuests, wordsPlace } from "@/lib/event-edit"
import { useClient, useRemyState } from "@/state"
import type { ReactNode } from "react"
import { useMediaQuery } from "@/hooks/use-media-query"
import { useEventChanges } from "@/hooks/use-event-changes"
import { onShown } from "@/hooks/use-awake"
import { useWords } from "@/hooks/use-words"
import { calendarTimes, gridTimes } from "@/lib/whole-days"
import { takenBack } from "@/next/undo"

const NO_DAYS: Date[] = []
const NO_EVENT_COLORS = [] as const

/** The mini calendar and today's rail: a column beside the grid, or a popover from the header when the window is too narrow for both. */
function Today({ rail, onPick }: { rail: ReactNode; onPick?: () => void }) {
  const { view, currentDate, displayMonth, visibleDays, weekStartsOn, viewSettings, goToPeriodOf } = useCalendar()
  return (
    <>
      <MiniCalendar
        onDateSelect={(date) => { goToPeriodOf(date); onPick?.() }}
        currentDate={view === "month" && displayMonth ? displayMonth : currentDate}
        visibleDays={view === "month" || view === "agenda" ? NO_DAYS : visibleDays}
        weekStartsOn={weekStartsOn}
        showWeekNumber={viewSettings.showWeekNumbers}
      />
      {rail}
    </>
  )
}

function Sidebar({ rail, wide }: { rail: ReactNode; wide: boolean }) {
  return (
    <aside className="flex w-[232px] shrink-0 flex-col gap-3 overflow-y-auto px-2 max-[900px]:hidden" aria-label="Today">
      {wide && <NewEventButton className="mt-2" />}
      <Today rail={rail} />
    </aside>
  )
}

function TodayPopover({ rail }: { rail: ReactNode }) {
  const [open, setOpen] = useState(false)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <Button variant="ghost" size="icon-sm" aria-label="Show mini calendar and today" className="-ml-1 shrink-0 text-muted-foreground min-[900px]:hidden"><PanelLeftOpen /></Button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent side="bottom">Mini calendar and today</TooltipContent>
      </Tooltip>
      <PopoverContent align="start" sideOffset={6} aria-label="Today" className="flex max-h-[min(600px,var(--radix-popover-content-available-height))] w-[248px] flex-col gap-3 overflow-y-auto p-2">
        <Today rail={rail} onPick={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  )
}

/** Opens the day something else asked Calendar for, such as a ⌘K search result, and says which hour the grid starts at. */
function useAskedHour() {
  const asked = useAskedDay()
  const { showDay, viewSettings: { showWeekends }, toggleWeekends } = useCalendar()
  const [opened, setOpened] = useState({ hour: 8, times: 0 })
  useEffect(() => {
    if (!asked) return
    const at = new Date(asked.at)
    // A Saturday or Sunday has no column while weekends are hidden, so they come back before the day is shown.
    if (!showWeekends && isWeekend(at)) { toggleWeekends(); return }
    askDay(null)
    setOpened(({ times }) => ({ hour: asked.all_day ? 8 : Math.max(0, at.getHours() - 1), times: times + 1 }))
    showDay(at)
  }, [asked, showDay, showWeekends, toggleWeekends])
  return opened
}

function Body({ filter, rail, wide }: { filter: ReactNode; rail: ReactNode; wide: boolean }) {
  const { view, monthName, year } = useCalendar()
  const { calendarGrid, calendarYear, connection } = useRemyState()
  const open = calendarYear ?? calendarGrid
  const opened = useAskedHour()
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="@container/header flex h-12 shrink-0 items-center gap-2 border-b px-3">
        <TodayPopover rail={rail} />
        <h2 className="min-w-0 flex-1 truncate text-base">
          <span className="font-semibold">{monthName} {year}</span>
          <CalendarPeriodLabel className="ml-2 hidden text-xs text-muted-foreground @lg/header:inline" />
          {open?.loading && open.unseen && connection === "online" && <span role="status" className="ml-2 inline-block animate-in text-xs text-muted-foreground duration-200 fill-mode-backwards fade-in-0 delay-300">Loading events…</span>}
        </h2>
        {!wide && <NewEventButton small />}
        {filter}
        <CalendarViewSwitcher />
        <CalendarNavigation buttonClassName="size-8" />
      </header>
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {view === "month" && <MonthView />}
        {view === "agenda" && <AgendaView />}
        {view === "year" && <YearView />}
        {(view === "day" || view === "week") && <TimeGrid key={opened.times} view={view} scrollToHour={opened.hour} />}
      </div>
    </div>
  )
}

export function CalendarCN({ events, calendars, fallback, rail, filter }: { events: CalEvent[]; calendars: CalendarSource[]; fallback: string; rail: ReactNode; filter: ReactNode }) {
  const client = useClient()
  const state = useRemyState()
  const { settings, connection, homeGeneration } = state
  // Where there is room for the left column
  const wide = useMediaQuery("(min-width: 901px)")
  // The Mac writes its own calendars without a connection
  const offline = useCallback((event: object) => connection !== "online" && !((event as { calendarId?: string }).calendarId ?? fallback).startsWith("mac:"), [connection, fallback])
  const home = `${homeGeneration}:${settings?.epoch}`
  // An event drawn offline, waiting in the New event dialog for him to add
  const [drawn, setDrawn] = useWords<{ id: string; event: NewEvent; home?: string; typing?: object }>("event:drawn")
  const [, setTyped] = useWords("event:drawn:typed")
  // One he is still typing on the grid is only in the dialog if the page went before he was done
  const [here] = useState({})
  const waiting = drawn && drawn.typing !== here && (!drawn.home || drawn.home === home) ? drawn : undefined
  const put = () => { setDrawn(undefined); setTyped(undefined) }
  const drawnEvent = (e: DetailedCalendarEvent) => ({ ...draftEvent(e, fallback), calendar: e.calendarId ?? (calendars.length ? fallback : ""), title: e.title.trim() })
  const [range, setRange] = useState<{ start: Date; end: Date }>()
  useEffect(() => {
    if (!range) return
    client.browseCalendar(range.start.getTime(), range.end.getTime())
    return () => client.closeCalendarGrid()
  }, [client, range, settings?.epoch])
  useEffect(() => {
    const stop = onShown((shown) => { if (shown) client.grid.stay() })
    return () => { stop() }
  }, [client])
  const byId = useMemo(() => new Map(events.map((e) => [calendarEventKey(e), e])), [events])
  const saved = state.calendarGrid?.saved
  /** Its row from the saved Home lacks its notes, guests and repeats, so nothing can be changed by it until the real one comes. */
  const refreshing = useCallback((id: string) => {
    const event = byId.get(id)
    return !!event && client.grid.held(event, calendars, saved)
  }, [byId, calendars, client, saved])
  const infos: CalendarInfo[] = useMemo(() => calendars.map((c) => ({ id: c.id, name: c.name, color: colorName(c.color), email: c.account })), [calendars])
  const mapped: DetailedCalendarEvent[] = useMemo(() => {
    const shown = new Set(calendars.filter((c) => c.shown).map((c) => c.id))
    return events.filter((e) => shown.has(e.calendar)).map((e) => ({
      id: calendarEventKey(e),
      title: e.title,
      ...gridTimes(e),
      isAllDay: e.all_day,
      calendarId: e.calendar,
      location: e.place,
      conference: e.link ? { provider: conferenceProvider(e.link), url: href(e.link) } : undefined,
      description: e.notes,
      leaveBy: e.leave_by ? new Date(e.leave_by) : undefined,
      travel: e.travel,
      // Only his no: the card reads who else is invited from the event itself.
      ...(declined(e) && { participants: [{ email: "", self: true, response: "declined" as const }] }),
    }))
  }, [events, calendars])
  // The Google event he is changing or deleting in a window of its own
  const [open, setOpen] = useState<{ event: CalEvent; deleting?: true }>()
  const closeOf = (id: string) => () => setOpen((now) => now?.event.id === id ? undefined : now)
  const inWindow = (id?: string) => takesGuests(calendars.find((c) => c.id === id), state.features)
  const edit = (id: string) => {
    const event = byId.get(id)
    return event && inWindow(event.calendar) ? () => setOpen({ event }) : undefined
  }
  const more = (e: { id: string; calendarId?: string }) => inWindow(e.calendarId ?? fallback) ? () => {
    const event = drawnEvent(e as DetailedCalendarEvent)
    setTyped(undefined)
    setDrawn({ id: e.id, home, event }, { id: e.id, event })
  } : undefined
  const change = useEventChanges(byId)
  const requestDelete = (id: string) => {
    const event = byId.get(id)
    if (!event) return
    if (refreshing(id)) return client.sayHeld()
    if (calendars.some(c => c.id === event.calendar && !c.writable)) return toast("This calendar is read-only.")
    // A question is asked where he pressed; a plain event of his own just goes, with Undo
    if (isShared(event) || offline({ calendarId: event.calendar })) return setOpen({ event, deleting: true })
    void client.deletes.remove(event, inWindow(event.calendar), takenBack(`Deleting “${event.title}”`))
  }
  /** Its cached guests, and his answer, go once its account needs signing in again, or has left. */
  const signedIn = (id: string) => {
    const event = byId.get(id)
    const source = calendars.find((c) => c.id === event?.calendar)
    return source?.source === "googlecalendar" && !among(calendarKeys(state), source.connection_key) ? undefined : event
  }
  const guests = (id: string) => {
    const event = signedIn(id)
    return event?.guest_list ?? event?.attendees
  }
  return (
    <SidebarProvider className="!min-h-0 h-full" style={{ "--sidebar-width": "232px" } as React.CSSProperties}>
      <CalendarProvider
        events={mapped}
        calendars={infos}
        eventColors={NO_EVENT_COLORS}
        defaultView="week"
        onVisibleRangeChange={setRange}
        takeDraft={(e: DetailedCalendarEvent) => {
          if (!offline(e)) return false
          const event = drawnEvent(e)
          setTyped(undefined)
          setDrawn({ id: e.id, home, event }, { id: e.id, event })
          return true
        }}
        onDraftEdit={(e: DetailedCalendarEvent | null) => {
          if (!e) return client.words.get<{ typing?: object }>("event:drawn")?.typing === here ? put() : undefined
          const event = drawnEvent(e)
          setDrawn({ id: e.id, event, typing: here }, { id: e.id, event })
        }}
        onEventCreate={(e) => client.send({ type: "calendar.create", event: draftEvent(e, fallback) }, "calendar-edit")}
        onEventUpdate={(e) => {
          const was = byId.get(e.id)
          if (!was) return
          if (refreshing(e.id)) return client.sayHeld()
          if (!calendars.some(c => c.id === was.calendar && c.writable)) {
            toast("This calendar is read-only.")
            return
          }
          if (!inWindow(was.calendar) || !isShared(was)) return change(e)
          // Other people or other dates hang on it, so a drag only fills in the new time for him to save
          const words = client.words.get<EventWords>(wordsPlace(was.id)), { start, end } = calendarTimes(e)
          if (!words?.half) client.words.set(wordsPlace(was.id), { ...words, ...fieldsOf(start, end, e.isAllDay) })
          setOpen({ event: was })
        }}
      >
        <HomeEventDetails.Provider value={{ requestDelete, offline, refreshing, guests, invite: signedIn, edit, more, words: client.words }}>
          <CalendarShortcuts enabled viewOnly />
          <div data-remy-calendar role="region" aria-label="Calendar grid" tabIndex={0} className="flex h-full min-h-0 w-full gap-0 overflow-hidden rounded-xl border focus-visible:outline-ring">
            <QuickEvent>
              <Sidebar rail={rail} wide={wide} />
              <Body filter={filter} rail={rail} wide={wide} />
            </QuickEvent>
          </div>
        </HomeEventDetails.Provider>
      </CalendarProvider>
      <Dialog open={!!open} onOpenChange={(next) => { if (!next) setOpen(undefined) }}>
        {open && (open.deleting ? inWindow(open.event.calendar) ? <EventDeleter key={open.event.id} event={open.event} close={closeOf(open.event.id)} /> : <SharedDeleter key={open.event.id} event={open.event} close={closeOf(open.event.id)} /> : <EventEditor key={open.event.id} event={open.event} close={closeOf(open.event.id)} />)}
      </Dialog>
      <Dialog open={!!waiting} onOpenChange={(open) => { if (!open) put() }}>
        {waiting && <EventDraft key={waiting.id} place="event:drawn:typed" drawn={waiting.event} close={put} />}
      </Dialog>
    </SidebarProvider>
  )
}
