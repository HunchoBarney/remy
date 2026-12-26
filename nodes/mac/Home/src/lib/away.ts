import { useCallback, useSyncExternalStore } from "react"
import { homeKey } from "@/bridge/snapshot"
import { onShown } from "@/hooks/use-awake"
import { clock } from "./clock"

type Span = [from: number, to: number]
/** Looking away for less than this adds to the last time he was gone instead of starting over. */
const GLANCE_MS = 5 * 60_000
const BEAT_MS = 60_000

let spans: Span[] = []
let stop: (() => void) | undefined
const listeners = new Set<() => void>()
const key = () => `remy.looked.${homeKey()}`
const looked = () => { try { localStorage.setItem(key(), String(clock())) } catch { return } }

function arrive() {
  let from: number
  try { from = Number(localStorage.getItem(key())) } catch { from = 0 }
  const to = clock()
  if (from && from < to) spans = to - from < GLANCE_MS ? [...spans, [from, to]] : [[from, to]]
  looked()
  listeners.forEach((fn) => fn())
}

/** Follows when the window is on screen for as long as the page lives, since he may leave from any view. */
export function watchAway() {
  if (stop) return stop
  let beat: ReturnType<typeof setInterval> | undefined
  const unwatch = onShown((shown) => {
    clearInterval(beat)
    if (!shown) return looked()
    arrive()
    beat = setInterval(looked, BEAT_MS)
  })
  window.addEventListener("pagehide", looked)
  return stop = () => {
    unwatch()
    clearInterval(beat)
    window.removeEventListener("pagehide", looked)
    spans = []
    stop = undefined
  }
}

const subscribe = (fn: () => void) => {
  watchAway()
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}

/** Whether something happened while the window was last off screen. The answer holds until he has been away again. */
export function useAway() {
  const away = useSyncExternalStore(subscribe, () => spans)
  return useCallback((at: number) => away.some(([from, to]) => at > from && at <= to), [away])
}
