import { useEffect, useMemo, useState } from "react"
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
import { QuickEvent } from "@/components/quick-event"
import { SidebarProvider } from "@/components/ui/sidebar"
import { getPeriodStart } from "@/lib/event-utils"
import { askDay, useAskedDay } from "@/lib/show-day"
import { calendarKeys } from "@/bridge/connections"
import { isWeekend } from "date-fns"
import type { CalendarInfo, DetailedCalendarEvent } from "@/components/calendar-types"
import type { CalEvent, CalendarSource, FoundEvent } from "@/bridge/types"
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
function useAskedHour(onPick: (event?: FoundEvent) => void) {
  const asked = useAskedDay()
  const { showDay, viewSettings: { showWeekends }, toggleWeekends } = useCalendar()
  const [opened, setOpened] = useState({ hour: 8, times: 0 })
  useEffect(() => {
    if (!asked) return
    askDay(null)
    const at = new Date(asked.at)
    setOpened(({ times }) => ({ hour: asked.all_day ? 8 : Math.max(0, at.getHours() - 1), times: times + 1 }))
    onPick(asked.event)
    // A Saturday or Sunday has no column while weekends are hidden
    if (!showWeekends && isWeekend(at)) toggleWeekends()
    showDay(at)
  }, [asked, showDay, showWeekends, toggleWeekends, onPick])
  return opened
}

function Body({ filter, rail, onPick }: { filter: ReactNode; rail: ReactNode; onPick: (event?: FoundEvent) => void }) {
  const { view, monthName, year } = useCalendar()
  const opened = useAskedHour(onPick)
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
  const state = useRemyState()
  const { settings } = state
  const [picked, setPicked] = useState<FoundEvent>()
  const [range, setRange] = useState<{ start: Date; end: Date }>()
  useEffect(() => {
    if (!range) return
    client.browseCalendar(range.start.getTime(), range.end.getTime())
    return () => client.closeCalendarGrid()
  }, [client, range, settings?.epoch])
  const byId = useMemo(() => new Map(events.map((e) => [calendarEventKey(e), e])), [events])
  const shown = new Set(calendars.filter((c) => c.shown).map((c) => c.id))
  const visible = events.filter((e) => shown.has(e.calendar))
  // The grid reads only the selected account's shown calendars, so an event picked from a search comes along until
  // that read holds it. It isn't in `byId`, so nothing done to it is sent.
  const keys = calendarKeys(state)
  const read = Boolean(picked && visible.some((e) => calendarEventKey(e) === calendarEventKey(picked)))
  useEffect(() => { if (read) setPicked(undefined) }, [read])
  const extra = picked && !read && (!keys || keys.includes(picked.connection_key)) ? picked : undefined
  const infos: CalendarInfo[] = calendars.map((c) => ({ id: c.id, name: c.name, color: colorName(c.color), email: c.account }))
  if (extra && !calendars.some((c) => c.id === extra.calendar)) infos.push({ id: extra.calendar, name: extra.calendar_name, color: colorName(extra.color) })
  const mapped: DetailedCalendarEvent[] = (extra ? [...visible, extra] : visible).map((e) => ({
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
        onEventCreate={(e) => client.send({ type: "calendar.create", event: draftEvent(e, fallback) }, "calendar-edit")}
        onEventUpdate={(e) => { const was = byId.get(e.id); if (was) client.send({ type: "calendar.update", event: editEvent(e, was) }, "calendar-edit") }}
      >
        <HomeEventDetails.Provider value={{ requestDelete }}>
          <CalendarShortcuts enabled viewOnly />
          <div data-remy-calendar role="region" aria-label="Calendar grid" tabIndex={0} className="flex h-full min-h-0 w-full gap-0 overflow-hidden rounded-xl border focus-visible:outline-ring">
            <Sidebar rail={rail} />
            <Body filter={filter} rail={rail} onPick={setPicked} />
          </div>
        </HomeEventDetails.Provider>
      </CalendarProvider>
    </SidebarProvider>
  )
}
