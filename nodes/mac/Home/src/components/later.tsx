import { useEffect, useSyncExternalStore, type ComponentType } from "react"

const parts = new Set<() => Promise<unknown>>()
const AGAIN_MS = 2000
/** The queue, once it is running and has caught up. */
let more: (() => void) | undefined

/** Has `load` run once Home is on screen, whatever he opens. */
export function afterHome<T>(load: () => Promise<T>) {
  parts.add(load)
  more?.()
  return load
}

/** Loads what first paint left out, one part per idle moment, so none of them holds up a click. A part that arrives inside another one joins the end. */
export function loadAfterHome() {
  const asked = new Set<() => Promise<unknown>>()
  let stopped = false
  let cancel = () => {}
  const next = () => {
    if (stopped) return
    more = undefined
    const load = [...parts].find((part) => !asked.has(part))
    if (!load) return void (more = next)
    asked.add(load)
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
  return () => { stopped = true; if (more === next) more = undefined; cancel() }
}

/**
 * A part of the page that first paint can do without: `Meanwhile`, or nothing, until its code is here. Unlike lazy() it
 * never suspends what is around it, and one that failed to load is asked for again for as long as it is on the page.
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
    useEffect(() => {
      let timer: ReturnType<typeof setTimeout> | undefined
      let gone = false
      const ask = () => void fetch().catch(() => { if (!gone) timer = setTimeout(ask, AGAIN_MS) })
      ask()
      return () => { gone = true; clearTimeout(timer) }
    }, [])
    return Shown ? <Shown {...props} /> : null
  }
}
