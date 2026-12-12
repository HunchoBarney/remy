import { InlineError } from "@/components/inline-error"
import { CalendarFilter, CalendarRail } from "@/components/calendar-rail"
import { CalendarCN } from "@/views/calendar-cn"
import { useClient, useRemyState } from "@/state"

export function CalendarView() {
  const client = useClient()
  const { calendar, errors } = useRemyState()
  const calendars = calendar?.calendars ?? []
  const writable = calendars.filter((c) => c.writable)
  const fallback = writable.find((c) => c.source !== "remy")?.id ?? writable[0]?.id ?? "remy"
  return (
    <div className="flex h-full min-h-0 flex-col px-6 pt-1 pb-6 max-[740px]:px-2 max-[740px]:pb-2">
      <InlineError message={errors["calendar-edit"] ?? errors.calendar} onDismiss={() => { client.clearError("calendar-edit"); client.clearError("calendar") }} />
      <div className="min-h-0 flex-1">
        <CalendarCN events={calendar?.events ?? []} calendars={calendars} fallback={fallback} rail={<CalendarRail fallback={fallback} />} filter={<CalendarFilter />} />
      </div>
    </div>
  )
}
