import { useEffect, useState } from "react"
import { clock } from "@/lib/clock"
import { useShown } from "./use-awake"

function useClock(read: () => number) {
  const shown = useShown()
  const [now, setNow] = useState(read)
  useEffect(() => {
    if (!shown) return
    setNow(read())
    const timer = setInterval(() => setNow(read()), 30_000)
    return () => clearInterval(timer)
  }, [shown, read])
  return now
}
/** The time, renewed every half minute while the window is on screen. Called alone, it redraws a screen so its "5m ago" stays right. */
export const useMinute = () => useClock(clock)
const midnight = () => new Date(clock()).setHours(0, 0, 0, 0)
/** When today began. It changes once a day, so a long page that only names days isn't drawn again every half minute. */
export const useToday = () => useClock(midnight)
