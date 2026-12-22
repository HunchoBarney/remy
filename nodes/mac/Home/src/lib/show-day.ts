import { useSyncExternalStore } from "react"

let asked: number | null = null
const listeners = new Set<() => void>()
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } }

/** Asks Calendar to show the day of `at`. It takes the ask once, as soon as it is on screen. */
export function askDay(at: number | null) {
  asked = at
  listeners.forEach((l) => l())
}

export const useAskedDay = () => useSyncExternalStore(subscribe, () => asked)
