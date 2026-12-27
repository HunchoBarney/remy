import type { RemyState } from "./client"
import type { GridRead } from "./grid-read"
import { CALENDAR_MAX_AGE_MS, currentCalendar, calendarRows, type Snapshot } from "./snapshot"
import type { TodayRead } from "./today-read"
import type { Inbound, Part } from "./types"

type Saved = NonNullable<Snapshot["calendar"]>

const cloud = (rows: NonNullable<Saved["parts"]["brain"]>) =>
  JSON.stringify([rows.calendars, rows.events.filter(e => e.calendar !== "remy")], (_, value) =>
    value?.constructor === Object ? Object.fromEntries(Object.entries(value).sort()) : value)

type Home = [
  grid: GridRead, freshAt: RemyState["stale"], waitingForMac: Set<"tasks" | "calendar">,
  state: RemyState, calParts: Saved["parts"], todayRead?: TodayRead,
]

export function savedCalendar(home: () => Home, publish: (patch: Partial<RemyState>) => void) {
  let at: Partial<Record<Part, number>> = {}
  let timer: ReturnType<typeof setTimeout> | undefined
  const stop = () => clearTimeout(timer)

  function watch(message?: Extract<Inbound, { type: "calendar" }>, before?: Saved["parts"]["brain"]) {
    stop()
    const [grid, freshAt, waitingForMac, state, calParts, todayRead] = home()
    const { calendar } = state
    if (!calendar) return
    const now = Date.now()
    if (message) {
      const { part = "brain", checks = [], age = 0, oldest_at } = message
      if (oldest_at !== undefined) at[part] = Math.min(now, oldest_at)
      else {
        const times = checks.map(check => check.checked_at)
        const asOf = times.length ? Math.min(now, Math.max(...times)) : now
        const cached = part === "brain" && !message.id && before && at.brain === asOf && cloud(before) === cloud(message)
        at[part] = Math.min((cached ? now : asOf) - Math.max(0, age), ...times)
      }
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
    const remaining = oldest < Infinity
    if (remaining) {
      timer = setTimeout(watch, oldest + CALENDAR_MAX_AGE_MS - now)
      if (freshAt.calendar !== undefined) freshAt.calendar = oldest
    } else delete freshAt.calendar
    if (!mac && !brain) return

    const stale = { ...state.stale }, macFresh = { ...state.macFresh }
    if (mac) delete macFresh.calendar
    const ready = waitingForMac.delete("calendar") && !brain
    if (ready) freshAt.calendar = at.brain
    if (ready || !remaining || (brain && macFresh.calendar)) delete stale.calendar
    publish({
      stale, macFresh,
      calendar: remaining ? { ...calendar, ...calendarRows(calParts) }
        : state.connection === "online" && todayRead ? { from: calendar.from, to: calendar.to, calendars: [], events: [], loading: false } : null,
    })
  }

  return {
    watch, stop,
    localOnly(message: Extract<Inbound, { type: "calendar" }>, before?: Saved["parts"]["brain"]) {
      if (message.part === "mac" || message.oldest_at !== undefined || (message.id && message.incomplete) ||
          !Array.isArray(message.events) || !Array.isArray(message.calendars) ||
          !message.checks?.some(check => check.status === "partial")) return
      const local = message.events.filter(e => e.calendar === "remy" && e.start < message.to && e.end > message.from)
      return {
        ...message, oldest_at: before ? at.brain ?? 0 : local.length ? Date.now() : 0,
        calendars: [...before?.calendars.filter(c => c.id !== "remy") ?? [], ...message.calendars.filter(c => c.id === "remy")],
        events: [...before?.events.filter(e => e.calendar !== "remy") ?? [], ...local],
      }
    },
    clear() {
      stop()
      at = {}
      const [grid, freshAt, waitingForMac] = home()
      grid.expireBorrowed("mac")
      grid.expireBorrowed("brain")
      delete freshAt.calendar
      waitingForMac.delete("calendar")
    },
  }
}
