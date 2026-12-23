import { useEffect, useState } from "react"
import { clock } from "@/lib/clock"
import { useShown } from "./use-awake"

/** The time, renewed every half minute while the window is on screen. */
export function useMinute() {
  const shown = useShown()
  const [now, setNow] = useState(clock)
  useEffect(() => {
    if (!shown) return
    setNow(clock())
    const timer = setInterval(() => setNow(clock()), 30_000)
    return () => clearInterval(timer)
  }, [shown])
  return now
}
