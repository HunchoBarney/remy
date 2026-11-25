import { Button } from "@/components/ui/button"
import { SourceIcon } from "@/components/source-icon"
import { InlineError } from "@/components/inline-error"
import { CalendarCN } from "@/views/calendar-cn"
import { useClient, useRemyState } from "@/state"

export function CalendarView() {
  const client = useClient()
  const { calendar, apps, errors } = useRemyState()
  const calendars = calendar?.calendars ?? []
  const writable = calendars.filter((c) => c.writable)
  const fallback = writable.find((c) => c.source !== "remy")?.id ?? writable[0]?.id ?? "remy"
  const connected = new Set([...apps.map((a) => a.slug), ...calendars.map((c) => c.source)])
  const missing = [["googlecalendar", "Google Calendar"], ["outlook", "Outlook"]].filter(([s]) => !connected.has(s))
  return (
    <div className="h-full min-h-0 px-6 pt-1 pb-6">
      <CalendarCN
        events={calendar?.events ?? []}
        calendars={calendars}
        fallback={fallback}
        footer={
          <>
            {missing.length > 0 && (
              <section className="px-1">
                <h2 className="mb-1.5 px-1 text-[11px] font-semibold text-muted-foreground">Add a calendar</h2>
                <div className="space-y-1">
                  {missing.map(([slug, name]) => (
                    <Button key={slug} size="sm" variant="outline" className="h-8 w-full justify-start gap-2 rounded-lg px-2 text-[12.5px] font-normal" onClick={() => client.send({ type: "apps.connect", slug }, `connect-${slug}`)}>
                      <SourceIcon source={slug} mac="Calendar" />{name}
                    </Button>
                  ))}
                </div>
                <p className="mt-2 px-1 text-[11px] leading-[15px] text-faint">Your Mac's calendars show up on their own. No calendar? Remy keeps one for you.</p>
              </section>
            )}
            <InlineError message={errors["calendar-edit"] ?? errors.calendar} onDismiss={() => { client.clearError("calendar-edit"); client.clearError("calendar") }} />
          </>
        }
      />
    </div>
  )
}
