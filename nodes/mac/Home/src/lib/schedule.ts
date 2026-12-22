import type { Schedule } from "../../../../../brain/src/core-contract"

const DAY = 86_400_000
const names = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]
const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone
export const every = (minute: number, days?: number[]): Schedule => ({ minute, ...(days && { days }), time_zone: zone() })
export const weekdays = [1, 2, 3, 4, 5]

/** "Weekdays at 9 AM", "Mondays at 7:30 PM", "Mon, Wed and Fri at 8 AM". */
export function scheduleWords({ minute, days }: Schedule) {
  const hour = Math.floor(minute / 60), rest = minute % 60
  const at = " at " + (hour % 12 || 12) + (rest ? ":" + String(rest).padStart(2, "0") : "") + (hour < 12 ? " AM" : " PM")
  const on = [...new Set(days ?? [])].sort((a, b) => a - b)
  if (!on.length || on.length === 7) return "Every day" + at
  if (on.join() === weekdays.join()) return "Weekdays" + at
  if (on.join() === "0,6") return "Weekends" + at
  if (on.length === 1) return names[on[0]] + "s" + at
  const short = on.map((d) => names[d].slice(0, 3))
  return short.slice(0, -1).join(", ") + " and " + short.at(-1) + at
}

/** How far a time zone's clock is ahead of UTC at `at`. */
function ahead(at: number, timeZone: string) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" }).formatToParts(at).map((p) => [p.type, Number(p.value)]))
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - Math.floor(at / 1000) * 1000
}

/** The next time it starts after `now`, by the clock where the schedule was made. */
export function nextAt({ minute, days, time_zone }: Schedule, now: number): number | undefined {
  const today = Math.floor((now + ahead(now, time_zone)) / DAY)
  for (let day = today; day <= today + 7; day++) {
    if (days?.length && !days.includes((day + 4) % 7)) continue
    const wall = day * DAY + minute * 60_000
    const at = wall - ahead(wall - ahead(wall, time_zone), time_zone)
    if (at > now) return at
  }
  return undefined
}
