import { useSyncExternalStore } from "react"

export type Detail = { kind: "feed" | "suggestion" | "task" | "event"; id: string } | null

let current: Detail = null
const listeners = new Set<() => void>()
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } }

export function openDetail(next: Detail) {
  current = next
  listeners.forEach((l) => l())
}

export const useDetail = () => useSyncExternalStore(subscribe, () => current)
