import { useCallback, useEffect, useMemo, useRef, useState } from "react"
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
import { EventDraft, QuickEvent } from "@/components/quick-event"
import { SidebarProvider } from "@/components/ui/sidebar"
import { getPeriodStart } from "@/lib/event-utils"
import { askDay, useAskedDay } from "@/lib/show-day"
import { isWeekend } from "date-fns"
import type { CalendarInfo, DetailedCalendarEvent } from "@/components/calendar-types"
import type { CalEvent, CalendarSource, NewEvent } from "@/bridge/types"
import { calendarEventKey, colorName, conferenceProvider, draftEvent, editEvent, eventDeletion, href } from "@/lib/calendar-adapt"
import { useClient, useRemyState } from "@/state"
import type { ReactNode } from "react"

const NO_DAYS: Date[] = []
const NO_EVENT_COLORS = [] as const

/** The mini calendar and today's rail: a column beside the grid, or a popover from the header when the window is too narrow for both. */
function Today({ rail, onPick }: { rail: ReactNode; onPick?: () => void }) {
  const { view, currentDate, displayMonth, visibleDays, weekStartsOn, numberOfDays, viewSettings, goToDate } = useCalendar()
  return (
    <>
      <MiniCalendar
        onDateSelect={(date) => { goToDate(getPeriodStart(date, view, weekStartsOn, numberOfDays)); onPick?.() }}
        currentDate={view === "month" && displayMonth ? displayMonth : currentDate}
        visibleDays={view === "month" || view === "agenda" ? NO_DAYS : visibleDays}
        weekStartsOn={weekStartsOn}
        showWeekNumber={viewSettings.showWeekNumbers}
      />
      {rail}
    </>
  )
}

function Sidebar({ rail }: { rail: ReactNode }) {
  return (
    <aside className="flex w-[232px] shrink-0 flex-col gap-3 overflow-y-auto px-2 max-[900px]:hidden" aria-label="Today">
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

function Body({ filter, rail }: { filter: ReactNode; rail: ReactNode }) {
  const { view, monthName, year } = useCalendar()
  const opened = useAskedHour()
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="@container/header flex h-12 shrink-0 items-center gap-2 border-b px-3">
        <TodayPopover rail={rail} />
        <h2 className="min-w-0 flex-1 truncate text-base">
          <span className="font-semibold">{monthName} {year}</span>
          <CalendarPeriodLabel className="ml-2 hidden text-xs text-muted-foreground @lg/header:inline" />
        </h2>
        <QuickEvent />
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
  const { settings, connection, homeGeneration } = useRemyState()
  // The Mac writes its own calendars without a connection
  const offline = useCallback((event: object) => connection !== "online" && !((event as { calendarId?: string }).calendarId ?? fallback).startsWith("mac:"), [connection, fallback])
  const home = `${homeGeneration}:${settings?.epoch}`
  const [unsaved, setUnsaved] = useState<{ id: string; home: string; event: NewEvent; error?: string }[]>([])
  const waiting = unsaved.find((u) => u.home === home)
  const drop = () => setUnsaved((list) => list.filter((u) => u !== waiting))
  /** Puts an event from the grid in the New event dialog, for him to add; one with a title is never replaced by a blank one. */
  const keep = (e: DetailedCalendarEvent, error?: string) => {
    const calendar = e.calendarId ?? (calendars.length ? fallback : "")
    const next = { id: e.id, home, error, event: { ...draftEvent(e, fallback), calendar, title: e.title.trim() } }
    setUnsaved((list) => next.event.title ? [...list.filter((u) => u.event.title), next] : list.length ? list : [next])
  }
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const create = async (e: DetailedCalendarEvent) => {
    if (offline(e)) return keep(e)
    const target = `grid-create-${e.id}`
    const made = await client.write({ type: "calendar.create", event: draftEvent(e, fallback) }, target, "ok")
    if (home !== `${client.state.homeGeneration}:${client.state.settings?.epoch}`) return
    client.refreshCalendar()
    if (made) return
    const error = client.state.errors[target]
    client.clearError(target)
    if (mounted.current) keep(e, error)
    else toast.error(`${e.title.trim() || "New event"}: ${error}`)
  }
  const [range, setRange] = useState<{ start: Date; end: Date }>()
  useEffect(() => {
    if (!range) return
    client.browseCalendar(range.start.getTime(), range.end.getTime())
    return () => client.closeCalendarGrid()
  }, [client, range, settings?.epoch])
  const byId = useMemo(() => new Map(events.map((e) => [calendarEventKey(e), e])), [events])
  const infos: CalendarInfo[] = calendars.map((c) => ({ id: c.id, name: c.name, color: colorName(c.color), email: c.account }))
  const shown = new Set(calendars.filter((c) => c.shown).map((c) => c.id))
  const mapped: DetailedCalendarEvent[] = events.filter((e) => shown.has(e.calendar)).map((e) => ({
    id: calendarEventKey(e),
    title: e.title,
    start: new Date(e.start),
    end: new Date(e.end),
    isAllDay: e.all_day,
    calendarId: e.calendar,
    location: e.place,
    conference: e.link ? { provider: conferenceProvider(e.link), url: href(e.link) } : undefined,
    description: e.notes,
    leaveBy: e.leave_by ? new Date(e.leave_by) : undefined,
    travel: e.travel,
  }))
  const requestDelete = (id: string) => {
    const event = byId.get(id)
    if (event) client.send({ type: "calendar.delete", event: eventDeletion(event) }, "calendar-edit")
  }
  return (
    <SidebarProvider className="!min-h-0 h-full" style={{ "--sidebar-width": "232px" } as React.CSSProperties}>
      <CalendarProvider
        events={mapped}
        calendars={infos}
        eventColors={NO_EVENT_COLORS}
        defaultView="week"
        onVisibleRangeChange={setRange}
        takeDraft={(e) => {
          if (!offline(e)) return false
          keep(e)
          return true
        }}
        onEventCreate={create}
        onEventUpdate={(e) => { const was = byId.get(e.id); if (was) client.send({ type: "calendar.update", event: editEvent(e, was) }, "calendar-edit") }}
      >
        <HomeEventDetails.Provider value={{ requestDelete, offline }}>
          <CalendarShortcuts enabled viewOnly />
          <div data-remy-calendar role="region" aria-label="Calendar grid" tabIndex={0} className="flex h-full min-h-0 w-full gap-0 overflow-hidden rounded-xl border focus-visible:outline-ring">
            <Sidebar rail={rail} />
            <Body filter={filter} rail={rail} />
          </div>
        </HomeEventDetails.Provider>
      </CalendarProvider>
      <Dialog open={!!waiting} onOpenChange={(open) => { if (!open) drop() }}>
        {waiting && <EventDraft key={waiting.id} drawn={waiting.event} error={waiting.error} close={drop} />}
      </Dialog>
    </SidebarProvider>
  )
}
