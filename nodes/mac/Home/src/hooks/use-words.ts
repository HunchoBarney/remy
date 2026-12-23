import { useCallback, useSyncExternalStore } from "react"
import { useClient } from "@/state"

/** What he typed at `place` and hasn't sent, there again after the window closes. Undefined when there is nothing. */
export function useWords<T>(place: string) {
  const { words } = useClient()
  const get = () => words.get<T>(place)
  const set = useCallback((value: T | undefined, next?: T) => words.set(place, value, next ?? value), [words, place])
  return [useSyncExternalStore(words.subscribe, get, get), set] as const
}
