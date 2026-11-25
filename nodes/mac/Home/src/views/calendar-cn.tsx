import { useMemo } from "react"
import { CalendarProvider, useCalendar } from "@/components/calendar-provider"
import { CalendarNavigation, CalendarPeriodLabel, CalendarViewSwitcher } from "@/components/calendar-header"
import { TimeGrid } from "@/components/time-grid"
import { MonthView } from "@/components/month-view"
import { AgendaView } from "@/components/agenda-view"
import { YearView } from "@/components/year-view"
import { MiniCalendar } from "@/components/mini-calendar"
import { CalendarList } from "@/components/calendar-list"
import { SidebarProvider } from "@/components/ui/sidebar"
import { getPeriodStart } from "@/lib/event-utils"
import type { CalendarInfo, DetailedCalendarEvent } from "@/components/calendar-types"
import type { CalEvent, CalendarSource } from "@/bridge/types"
import { colorName, conferenceProvider, draftEvent, href } from "@/lib/calendar-adapt"
import { useClient } from "@/state"
import type { ReactNode } from "react"

const NO_DAYS: Date[] = []

function Sidebar({ hidden, onHidden, footer }: { hidden: string[]; onHidden: (ids: string[]) => void; footer: ReactNode }) {
  const { view, currentDate, displayMonth, visibleDays, weekStartsOn, numberOfDays, viewSettings, goToDate } = useCalendar()
  return (
    <aside className="flex w-[232px] shrink-0 flex-col gap-2 overflow-y-auto border-r pr-2 max-[900px]:hidden" aria-label="Calendars">
      <MiniCalendar
        onDateSelect={(date) => goToDate(getPeriodStart(date, view, weekStartsOn, numberOfDays))}
        currentDate={view === "month" && displayMonth ? displayMonth : currentDate}
        visibleDays={view === "month" || view === "agenda" ? NO_DAYS : visibleDays}
        weekStartsOn={weekStartsOn}
        showWeekNumber={viewSettings.showWeekNumbers}
      />
      <CalendarList hiddenCalendarIds={hidden} onHiddenCalendarIdsChange={onHidden} />
      {footer}
    </aside>
  )
}

function Body() {
  const { view, monthName, year } = useCalendar()
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="@container/header flex h-12 shrink-0 items-center gap-2 border-b px-3">
        <h2 className="min-w-0 flex-1 truncate text-base">
          <span className="font-semibold">{monthName} {year}</span>
          <CalendarPeriodLabel className="ml-2 hidden text-xs text-muted-foreground @lg/header:inline" />
        </h2>
        <CalendarViewSwitcher />
        <CalendarNavigation buttonClassName="size-8" />
      </header>
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {view === "month" && <MonthView />}
        {view === "agenda" && <AgendaView />}
        {view === "year" && <YearView />}
        {(view === "day" || view === "week") && <TimeGrid view={view} scrollToHour={8} />}
      </div>
    </div>
  )
}

export function CalendarCN({ events, calendars, fallback, footer }: { events: CalEvent[]; calendars: CalendarSource[]; fallback: string; footer: ReactNode }) {
  const client = useClient()
  const byId = useMemo(() => new Map(events.map((e) => [e.id, e])), [events])
  const infos: CalendarInfo[] = calendars.map((c) => ({ id: c.id, name: c.name, color: colorName(c.color), email: c.account }))
  const shown = new Set(calendars.filter((c) => c.shown).map((c) => c.id))
  const hidden = calendars.filter((c) => !c.shown).map((c) => c.id)
  const mapped: DetailedCalendarEvent[] = events.filter((e) => shown.has(e.calendar)).map((e) => ({
    id: e.id,
    title: e.title,
    start: new Date(e.start),
    end: new Date(e.end),
    isAllDay: e.all_day,
    calendarId: e.calendar,
    location: e.link ? undefined : e.place,
    conference: e.link ? { provider: conferenceProvider(e.link), url: href(e.link), label: e.place } : undefined,
    description: e.notes,
    leaveBy: e.leave_by ? new Date(e.leave_by) : undefined,
    travel: e.travel,
  }))
  const toNew = (e: DetailedCalendarEvent) => draftEvent(e.calendarId ?? fallback, e.title, e.start, e.end, e.isAllDay, e.location, e.conference?.url, byId.get(e.id)?.notes)
  return (
    <SidebarProvider className="!min-h-0 h-full" style={{ "--sidebar-width": "232px" } as React.CSSProperties}>
      <CalendarProvider
        events={mapped}
        calendars={infos}
        defaultView="week"
        onVisibleRangeChange={(r) => client.loadCalendar(r.start.getTime(), r.end.getTime())}
        onEventCreate={(e) => client.send({ type: "calendar.create", event: toNew(e) }, "calendar-edit")}
        onEventUpdate={(e) => { const was = byId.get(e.id); client.send({ type: "calendar.update", event: { ...was, ...toNew(e), id: e.id, notes: was?.notes } }, "calendar-edit") }}
        onEventDelete={(e) => client.send({ type: "calendar.delete", event: e.id }, "calendar-edit")}
      >
        <div className="flex h-full min-h-0 w-full gap-0 overflow-hidden rounded-xl border bg-background">
          <Sidebar hidden={hidden} footer={footer} onHidden={(ids) => calendars.forEach((c) => { const show = !ids.includes(c.id); if (show !== c.shown) client.send({ type: "calendar.show", calendar: c.id, shown: show }, "calendar") })} />
          <Body />
        </div>
      </CalendarProvider>
    </SidebarProvider>
  )
}
