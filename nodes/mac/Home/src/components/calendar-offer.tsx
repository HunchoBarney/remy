import { CalendarDays, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { InlineError } from "@/components/inline-error"
import { useClient, useRemyState } from "@/state"

const NOTICE = "calendar-offer"

/** Connects Google Calendar where it's missing. On the Calendar screen it stays while there's no calendar at all, the Mac's included; on Home it follows Gmail, until he dismisses it. */
export function CalendarOffer({ home }: { home?: boolean }) {
  const client = useClient()
  const { apps, loaded, stale, connection, connectingApps, errors, calendar, calendarGrid, hiddenNotices, features } = useRemyState()
  const read = calendarGrid ?? calendar
  const calendars = read?.loading && !read.calendars.length ? undefined : read?.calendars
  if (!features.includes("core.v1") || connection !== "online" || !loaded.apps || stale.apps !== undefined || apps.some((a) => a.slug === "googlecalendar" || a.slug === "outlook")) return null
  if (home
    ? hiddenNotices.includes(NOTICE) || !apps.some((a) => a.slug === "gmail" && a.status === "connected")
    : !calendars || calendars.some((c) => c.source !== "remy")) return null
  const phase = connectingApps.googlecalendar?.phase
  return (
    <section aria-label="Connect your calendar" className="mb-2 shrink-0 in-[.day-list]:mb-0">
      <div className="flex items-center gap-3 rounded-[14px] border bg-card py-2.5 pr-2.5 pl-3.5 in-[.day-list]:border-0 in-[.day-list]:pr-3.5">
        <CalendarDays aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <p className="min-w-0 flex-1 text-small text-pretty">Connect Google Calendar to see your events here.</p>
        <Button size="xs" variant="pill" className="shrink-0 rounded-full px-3" disabled={phase === "opening" || phase === "browser"} onClick={() => client.connectApp("googlecalendar")}>Connect Google Calendar</Button>
        {home && <Button size="icon-xs" variant="ghost" aria-label="Dismiss calendar offer" className="shrink-0 rounded-full text-muted-foreground" onClick={() => client.hideNotice(NOTICE)}><X /></Button>}
      </div>
      <InlineError message={errors["connect-googlecalendar"]} onDismiss={() => client.clearError("connect-googlecalendar")} />
    </section>
  )
}
