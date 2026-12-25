import { useEffect, useEffectEvent, useSyncExternalStore } from "react"

type Made = "event" | "note"
let asked: Made | null = null
const listeners = new Set<() => void>()
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } }

/** Asks Calendar or Notes for a new one, as its New button does. It waits here until that area is on screen to take it. */
export function askNew(made: Made | null) {
  asked = made
  listeners.forEach((l) => l())
}

export function useAskedNew(made: Made | false, make: () => void) {
  const mine = useSyncExternalStore(subscribe, () => asked) === made
  const start = useEffectEvent(make)
  useEffect(() => {
    if (!mine) return
    askNew(null)
    start()
  }, [mine])
}
