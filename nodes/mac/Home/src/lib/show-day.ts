import { useSyncExternalStore } from "react"
import type { FoundEvent } from "@/bridge/types"

/** `event`: a search result, which the grid's own read may not hold: another account's, or a hidden calendar's. */
export interface Day { at: number; all_day?: boolean; event?: FoundEvent }

let asked: Day | null = null
const listeners = new Set<() => void>()
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } }

/** Asks Calendar to show the day and time of an event. It takes the ask once, as soon as it is on screen. */
export function askDay(day: Day | null) {
  asked = day
  listeners.forEach((l) => l())
}

export const useAskedDay = () => useSyncExternalStore(subscribe, () => asked)
