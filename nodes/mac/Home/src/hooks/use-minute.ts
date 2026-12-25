import { useEffect, useReducer, useRef, useState } from "react"
import { clock } from "@/lib/clock"
import { useShown } from "./use-awake"

const EVERY = 30_000
function useClock(read: () => number) {
  const shown = useShown()
  const [now, setNow] = useState(read)
  const ticked = useRef(clock())
  useEffect(() => {
    if (!shown) return
    let timer: ReturnType<typeof setTimeout>
    const tick = () => { ticked.current = clock(); setNow(read()); timer = setTimeout(tick, EVERY) }
    // Back on a screen he left a moment ago, what it says is no older than between two ticks, so it isn't all drawn again.
    const since = clock() - ticked.current
    if (since >= 0 && since < EVERY) timer = setTimeout(tick, EVERY - since)
    else tick()
    return () => clearTimeout(timer)
  }, [shown, read])
  return now
}
/** The time, renewed every half minute while the window is on screen. Called alone, it redraws a screen so its "5m ago" stays right. */
export const useMinute = () => useClock(clock)
const midnight = () => new Date(clock()).setHours(0, 0, 0, 0)
/** When today began. It changes once a day, so a long page that only names days isn't drawn again every half minute. */
export const useToday = () => useClock(midnight)

/** The time, renewed as each of `times` comes and with every minute. */
export function useClockAt(times: (number | undefined)[]) {
  useMinute()
  const [, renew] = useReducer((n: number) => n + 1, 0)
  const now = clock()
  const next = Math.min(...times.filter((at) => at !== undefined && at > now) as number[])
  useEffect(() => {
    if (next === Infinity) return
    const timer = setTimeout(renew, Math.min(next - clock() + 10, 24 * 60 * 60_000))
    return () => clearTimeout(timer)
  }, [next])
  return now
}
