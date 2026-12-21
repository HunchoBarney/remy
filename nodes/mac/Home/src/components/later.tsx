import { useEffect, useSyncExternalStore, type ComponentType } from "react"

const parts = new Set<() => Promise<unknown>>()

/** Has `load` run once Home is on screen, whatever he opens. */
export function afterHome<T>(load: () => Promise<T>) {
  parts.add(load)
  return load
}

/** Loads what first paint left out, one part per idle moment, so none of them holds up a click. */
export function loadAfterHome() {
  const waiting = [...parts]
  let cancel = () => {}
  const next = () => {
    const load = waiting.shift()
    if (!load) return
    const run = () => void load().catch(() => {}).then(next)
    if (window.requestIdleCallback) {
      const idle = window.requestIdleCallback(run, { timeout: 3000 })
      cancel = () => window.cancelIdleCallback(idle)
    } else {
      const timer = setTimeout(run, 200)
      cancel = () => clearTimeout(timer)
    }
  }
  next()
  return () => { waiting.length = 0; cancel() }
}

/**
 * A part of the page that first paint can do without: `Meanwhile`, or nothing, until its code is here. Unlike lazy() it
 * never suspends what is around it, and one that failed to load is asked for again the next time it is shown.
 */
export function later<P extends object>(load: () => Promise<ComponentType<P>>, Meanwhile?: ComponentType<P>) {
  let Part: ComponentType<P> | undefined
  const listeners = new Set<() => void>()
  const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
  const fetch = afterHome(async () => {
    Part ??= await load()
    listeners.forEach((listener) => listener())
  })
  const loaded = () => Part
  return function Later(props: P) {
    const Shown = useSyncExternalStore(subscribe, loaded, loaded) ?? Meanwhile
    useEffect(() => { void fetch().catch(() => {}) }, [])
    return Shown ? <Shown {...props} /> : null
  }
}
