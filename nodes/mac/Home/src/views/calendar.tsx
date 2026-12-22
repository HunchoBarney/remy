import { InlineError } from "@/components/inline-error"
import { CalendarFilter, CalendarRail } from "@/components/calendar-rail"
import { CalendarOffer } from "@/components/calendar-offer"
import { CalendarCN } from "@/views/calendar-cn"
import { useClient, useRemyState } from "@/state"

export function CalendarView() {
  const client = useClient()
  const { calendar, calendarGrid, errors } = useRemyState()
  const calendars = (calendarGrid ?? calendar)?.calendars ?? []
  const writable = calendars.filter((c) => c.writable)
  const fallback = writable.find((c) => c.source !== "remy")?.id ?? writable[0]?.id ?? "remy"
  return (
    <div className="flex h-full min-h-0 flex-col px-6 pt-1 pb-6">
      <InlineError message={errors["calendar-edit"] ?? errors.calendar} onDismiss={() => { client.clearError("calendar-edit"); client.clearError("calendar") }} />
      <InlineError message={errors["load-grid"]} onRetry={() => client.refreshCalendar()} />
      <CalendarOffer />
      <div className="min-h-0 flex-1">
        <CalendarCN events={calendarGrid?.events ?? []} calendars={calendars} fallback={fallback} rail={<CalendarRail />} filter={<CalendarFilter />} />
      </div>
    </div>
  )
}
