import { useSyncExternalStore } from "react"

const KEY = "remy.dither"
const listeners = new Set<() => void>()

let on = (() => { try { return localStorage.getItem(KEY) !== "off" } catch { return true } })()
document.documentElement.dataset.dither = on ? "on" : "off"

/** Home's dither behind every page and sheet: on unless he turns it off in Settings, remembered on this Mac. */
export function useDither() {
  return useSyncExternalStore((fn) => { listeners.add(fn); return () => listeners.delete(fn) }, () => on)
}

export function setDither(next: boolean) {
  on = next
  try { localStorage.setItem(KEY, next ? "on" : "off") } catch { /* private mode */ }
  document.documentElement.dataset.dither = next ? "on" : "off"
  listeners.forEach((fn) => fn())
}
