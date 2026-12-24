import type { ComponentProps } from "react"
import { InlineError } from "@/components/inline-error"
import { CalendarFilter, CalendarRail } from "@/components/calendar-rail"
import { CalendarOffer } from "@/components/calendar-offer"
import { CalendarCN } from "@/views/calendar-cn"
import { useClient, useRemyState } from "@/state"

const NONE: never[] = []

export function CalendarView({ todos, todosLoading, onFind }: ComponentProps<typeof CalendarRail>) {
  const client = useClient()
  const { calendar, calendarGrid, calendarYear, errors, connection } = useRemyState()
  const open = calendarYear ?? calendarGrid
  const offline = connection === "offline"
  const calendars = (open ?? calendar)?.calendars ?? NONE
  const writable = calendars.filter((c) => c.writable)
  const fallback = writable.find((c) => c.source !== "remy")?.id ?? writable[0]?.id ?? "remy"
  return (
    <div className="flex h-full min-h-0 flex-col px-6 pt-1 pb-6">
      <InlineError message={errors["calendar-edit"] ?? errors.calendar} onDismiss={() => { client.clearError("calendar-edit"); client.clearError("calendar") }} />
      {offline
        ? <p role="status" className="pb-1 text-small text-muted-foreground">{open?.unseen ? "Offline. Some of these days weren’t loaded before the connection dropped." : "Offline. These events are from before the connection dropped."}</p>
        : calendarYear
          ? <InlineError message={errors["load-year"]} onRetry={() => client.browseCalendar(calendarYear.from, calendarYear.to, true, true)} />
          : <InlineError message={errors["load-grid"]} onRetry={() => client.refreshCalendar()} />}
      <CalendarOffer />
      <div className="min-h-0 flex-1">
        <CalendarCN events={open?.events ?? NONE} calendars={calendars} fallback={fallback} rail={<CalendarRail todos={todos} todosLoading={todosLoading} onFind={onFind} />} filter={<CalendarFilter />} />
      </div>
    </div>
  )
}
