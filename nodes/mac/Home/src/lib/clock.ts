let offset = 0

export const clock = () => Date.now() + offset

export function setHour(hour: number | null) {
  if (hour === null) {
    offset = 0
    return
  }
  const d = new Date()
  const target = new Date(d.getFullYear(), d.getMonth(), d.getDate(), hour, 12)
  offset = target.getTime() - Date.now()
}

/** Pins the clock to `at`, for a preview scene written at a fixed moment. */
export function setNow(at: number) {
  offset = at - Date.now()
}

export type Daypart = "morning" | "midday" | "evening"

export function daypart(ms = clock()): Daypart {
  const hour = new Date(ms).getHours()
  if (hour >= 4 && hour < 11) return "morning"
  if (hour >= 11 && hour < 17) return "midday"
  return "evening"
}
