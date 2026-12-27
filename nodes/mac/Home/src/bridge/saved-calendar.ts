import type { RemyState } from "./client"
import type { GridRead } from "./grid-read"
import { CALENDAR_MAX_AGE_MS, currentCalendar, calendarRows, type Snapshot } from "./snapshot"
import type { TodayRead } from "./today-read"
import type { Inbound, Part } from "./types"

type Saved = NonNullable<Snapshot["calendar"]>

const cloud = (rows: NonNullable<Saved["parts"]["brain"]>) =>
  JSON.stringify([rows.calendars, rows.events.filter(e => e.calendar !== "remy")], (_, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
      : value)

interface Home {
  state: RemyState
  grid: GridRead
  todayRead?: TodayRead
  calParts: Saved["parts"]
  freshAt: RemyState["stale"]
  waitingForMac: Set<"tasks" | "calendar">
}

export function savedCalendar(home: () => Home, publish: (patch: Partial<RemyState>) => void) {
  let at: Partial<Record<Part, number>> = {}
  let timer: ReturnType<typeof setTimeout> | undefined
  const stop = () => clearTimeout(timer)

  function watch(message?: Extract<Inbound, { type: "calendar" }>, before?: Saved["parts"]["brain"]) {
    stop()
    const { state, grid, todayRead, calParts, freshAt, waitingForMac } = home()
    const { calendar } = state
    if (!calendar) return
    const now = Date.now()
    if (message) {
      const checks = message.checks?.map(check => check.checked_at) ?? []
      const asOf = checks.length ? Math.min(now, Math.max(...checks)) : now
      const part = message.part ?? "brain"
      const cached = part === "brain" && !message.id && before && at.brain === asOf && cloud(before) === cloud(message)
      at[part] = Math.min((cached ? now : asOf) - Math.max(0, message.age ?? 0), ...checks)
    }
    const expire = (part: Part) => {
      if (calParts[part] && state.stale.calendar !== undefined) at[part] ??= state.stale.calendar
      const checked = at[part]
      if (checked === undefined || currentCalendar(checked, now)) return false
      delete at[part]
      delete calParts[part]
      grid.expireBorrowed(part)
      return true
    }
    const mac = expire("mac"), brain = expire("brain")
    const oldest = Math.min(...Object.values(at))
    if (Number.isFinite(oldest)) {
      timer = setTimeout(watch, oldest + CALENDAR_MAX_AGE_MS - now)
      if (freshAt.calendar !== undefined) freshAt.calendar = oldest
    } else delete freshAt.calendar
    if (!mac && !brain) return

    const stale = { ...state.stale }, macFresh = { ...state.macFresh }
    if (mac) delete macFresh.calendar
    if (waitingForMac.delete("calendar") && !brain) {
      delete stale.calendar
      freshAt.calendar = at.brain
    }
    const remaining = calParts.mac || calParts.brain
    if (!remaining || (brain && macFresh.calendar)) delete stale.calendar
    publish({
      stale, macFresh,
      calendar: remaining ? { ...calendar, ...calendarRows(calParts) }
        : state.connection === "online" && todayRead ? { from: calendar.from, to: calendar.to, calendars: [], events: [], loading: false } : null,
    })
  }

  return {
    watch, stop,
    clear() {
      stop()
      at = {}
      const { grid, freshAt, waitingForMac } = home()
      grid.expireBorrowed("mac")
      grid.expireBorrowed("brain")
      delete freshAt.calendar
      waitingForMac.delete("calendar")
    },
  }
}
