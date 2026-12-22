import { useEffect, useState, useSyncExternalStore } from "react"
import { PHONE_FEATURE } from "@/bridge/phone"
import { clock } from "@/lib/clock"
import { useClient, useRemyState } from "@/state"
import { useShown } from "./use-awake"

/** Remy's phone line: `on` while the server has one, `ready` while an action can reach it. */
export function usePhone() {
  const { phone: line } = useClient()
  const { features, connection, paused } = useRemyState()
  const state = useSyncExternalStore(line.subscribe, line.snapshot, line.snapshot)
  return { ...state, line, on: features.includes(PHONE_FEATURE), ready: connection === "online", paused }
}

/** The time, each second while `running` and the window is on screen, so nothing ticks behind it. */
export function useSecond(running: boolean) {
  const shown = useShown()
  const [, tick] = useState(0)
  useEffect(() => {
    if (!running || !shown) return
    const timer = setInterval(() => tick((n) => n + 1), 1000)
    return () => clearInterval(timer)
  }, [running, shown])
  return clock()
}
