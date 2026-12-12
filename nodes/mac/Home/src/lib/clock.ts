let offset = 0

export const clock = () => Date.now() + offset

export function setHour(hour: number | null, minute = 12) {
  if (hour === null) {
    offset = 0
    return
  }
  const d = new Date()
  const target = new Date(d.getFullYear(), d.getMonth(), d.getDate(), hour, minute)
  offset = target.getTime() - Date.now()
}

export type Daypart = "morning" | "midday" | "evening"

export function daypart(ms = clock()): Daypart {
  const hour = new Date(ms).getHours()
  if (hour >= 4 && hour < 11) return "morning"
  if (hour >= 11 && hour < 17) return "midday"
  return "evening"
}
