import { useSyncExternalStore } from "react"

const listeners = new Set<() => void>()
let shown = true
let awake = true
let started = false

/** Marks the root while the window is hidden or in the background, so CSS animations pause with everything else. */
const update = () => {
  const nextShown = !document.hidden
  const next = nextShown && document.hasFocus()
  const changed = next !== awake || nextShown !== shown
  awake = next
  shown = nextShown
  document.documentElement.toggleAttribute("data-asleep", !awake)
  if (changed) listeners.forEach((fn) => fn())
}

/** Starts watching the window once, from main.tsx or the first component that asks. */
export function watchAwake() {
  if (started || typeof document === "undefined") return
  started = true
  document.addEventListener("visibilitychange", update)
  window.addEventListener("focus", update)
  window.addEventListener("blur", update)
  update()
}

const subscribe = (fn: () => void) => {
  watchAwake()
  listeners.add(fn)
  update()
  return () => listeners.delete(fn)
}
const read = <T,>(value: () => T) => () => {
  watchAwake()
  return value()
}
const isAwake = read(() => awake)
const isShown = read(() => shown)

/** True while the window is shown and focused; always-on effects stop when it isn't, so a Home left open in the background draws nothing. */
export function useAwake() {
  return useSyncExternalStore(subscribe, isAwake, isAwake)
}

/** True while the window is on screen, focused or not: for clocks a glance should find current. */
export function useShown() {
  return useSyncExternalStore(subscribe, isShown, isShown)
}
