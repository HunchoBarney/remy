import type { RemyState } from "./client"
import type { GridRead } from "./grid-read"
import { CALENDAR_MAX_AGE_MS, type Snapshot } from "./snapshot"
import type { TodayRead } from "./today-read"
import type { Inbound, Part } from "./types"

type Saved = NonNullable<Snapshot["calendar"]>

interface Home {
  state: RemyState
  grid: GridRead
  todayRead?: TodayRead
  calParts: Saved["parts"]
  freshAt: RemyState["stale"]
  waitingForMac: Set<"tasks" | "calendar">
}

export class SavedCalendar {
  private calendarAt: Partial<Record<Part, number>> = {}
  private calendarTimer?: ReturnType<typeof setTimeout>

  constructor(private home: () => Home, private publish: (patch: Partial<RemyState>) => void) {}

  restore(saved: Saved) {
    for (const part of ["mac", "brain"] as const) {
      if (saved.parts[part]) this.calendarAt[part] = saved.at
    }
  }

  read(message: Extract<Inbound, { type: "calendar" }>) {
    const now = Date.now()
    const checks = (message.checks ?? []).map(check => check.checked_at)
    const asOf = checks.length ? Math.min(now, Math.max(...checks)) : now
    this.calendarAt[message.part ?? "brain"] = Math.min(asOf - Math.max(0, message.age ?? 0), ...checks)
    this.watch()
  }

  stop() {
    clearTimeout(this.calendarTimer)
  }

  clear() {
    this.stop()
    this.calendarAt = {}
    const { grid, freshAt, waitingForMac } = this.home()
    grid.expireBorrowed("mac")
    grid.expireBorrowed("brain")
    delete freshAt.calendar
    waitingForMac.delete("calendar")
  }

  watch() {
    this.stop()
    const { state, grid, todayRead, calParts, freshAt, waitingForMac } = this.home()
    const { calendar } = state
    if (!calendar) return
    const now = Date.now()
    const expired = (["mac", "brain"] as const).filter(part => {
      const at = this.calendarAt[part]
      return at !== undefined && (at > now || now - at >= CALENDAR_MAX_AGE_MS)
    })
    for (const part of expired) {
      delete this.calendarAt[part]
      delete calParts[part]
      grid.expireBorrowed(part)
    }
    const oldest = Math.min(this.calendarAt.mac ?? Infinity, this.calendarAt.brain ?? Infinity)
    if (Number.isFinite(oldest)) {
      this.calendarTimer = setTimeout(() => this.watch(), oldest + CALENDAR_MAX_AGE_MS - now)
      if (freshAt.calendar !== undefined) freshAt.calendar = oldest
    } else delete freshAt.calendar
    if (!expired.length) return

    const stale = { ...state.stale }, macFresh = { ...state.macFresh }
    if (expired.includes("mac")) delete macFresh.calendar
    if (expired.includes("brain")) waitingForMac.delete("calendar")
    if (expired.includes("mac") && waitingForMac.delete("calendar")) {
      delete stale.calendar
      freshAt.calendar = this.calendarAt.brain
    }
    const parts = [calParts.mac, calParts.brain].filter(p => p !== undefined)
    if (!parts.length || (expired.includes("brain") && macFresh.calendar)) delete stale.calendar
    this.publish({
      stale, macFresh,
      calendar: parts.length ? { ...calendar, calendars: parts.flatMap(p => p.calendars), events: parts.flatMap(p => p.events) }
        : state.connection === "online" && todayRead ? { from: calendar.from, to: calendar.to, calendars: [], events: [], loading: false } : null,
    })
  }
}
