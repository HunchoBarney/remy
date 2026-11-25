import type { CalEvent } from "@/bridge/types"

const MIN = 60_000
const STEP = 15 * MIN

/** The open stretches of at least 30 minutes between 9 and 6 on the day that holds `day`, from `now` on. */
export function openStretches(events: CalEvent[], day: number, now: number): [number, number][] {
  const start = new Date(day); start.setHours(9, 0, 0, 0)
  const end = new Date(day); end.setHours(18, 0, 0, 0)
  let cursor = Math.ceil(Math.max(now, start.getTime()) / STEP) * STEP
  const free: [number, number][] = []
  for (const e of events.filter((e) => !e.all_day && e.end > cursor && e.start < end.getTime()).sort((a, b) => a.start - b.start)) {
    if (e.start - cursor >= 30 * MIN) free.push([cursor, e.start])
    cursor = Math.max(cursor, Math.ceil(e.end / STEP) * STEP)
  }
  if (end.getTime() - cursor >= 30 * MIN) free.push([cursor, end.getTime()])
  return free
}

/** "11–3", "2:15–6": a stretch as the day column labels it. */
export function hours(a: number, b: number) {
  const h = (ms: number) => {
    const d = new Date(ms)
    return `${d.getHours() % 12 || 12}${d.getMinutes() ? `:${String(d.getMinutes()).padStart(2, "0")}` : ""}`
  }
  return `${h(a)}–${h(b)}`
}
