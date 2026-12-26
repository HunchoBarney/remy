import { useSyncExternalStore } from "react"

const listeners = new Set<() => void>()
let shown = true
let awake = true
let started = false
/** The Mac app's word on its window (HomeWindow.Attention), which outranks the page's own visibility and focus. */
let host: { key: boolean; visible: boolean } | undefined

/** Marks the root while the window is hidden or in the background, so CSS animations pause with everything else. */
const update = () => {
  if (typeof document === "undefined") return
  const nextShown = host ? host.visible && !document.hidden : !document.hidden
  const next = nextShown && (host ? host.key : document.hasFocus())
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
  window.addEventListener("remy:window", (event) => {
    const detail = (event as CustomEvent<{ key?: unknown; visible?: unknown }>).detail
    if (typeof detail?.key !== "boolean" || typeof detail.visible !== "boolean") return
    host = { key: detail.key, visible: detail.visible }
    update()
  })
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
/** Whether the window is shown and focused. */
export const isAwake = read(() => awake)
/** Whether the window is on screen. */
export const isShown = read(() => shown)

/** Calls `fn` now and each time the window comes on or goes off screen, whatever is showing in it. */
export function onShown(fn: (shown: boolean) => void) {
  let last: boolean | undefined
  const tell = () => { if (shown !== last) fn(last = shown) }
  const stop = subscribe(tell)
  tell()
  return stop
}

/** True while the window is shown and focused; always-on effects stop when it isn't, so a Home left open in the background draws nothing. */
export function useAwake() {
  return useSyncExternalStore(subscribe, isAwake, isAwake)
}

/** True while the window is on screen, focused or not: for clocks a glance should find current. */
export function useShown() {
  return useSyncExternalStore(subscribe, isShown, isShown)
}

watchAwake()
