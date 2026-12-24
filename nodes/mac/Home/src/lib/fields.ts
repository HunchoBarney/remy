import { useRef, useSyncExternalStore } from "react"

interface Kept<S> { from: S; view: S; read: Set<PropertyKey> }

const ALL = Symbol("all")

/**
 * A store's state as one component sees it: it redraws only when a field it has read changes. A field counts from its
 * first read on, wherever that is, and spreading the state or listing its keys counts as reading all of it.
 */
export function useFields<S extends object>(subscribe: (listener: () => void) => () => void, read: () => S): S {
  const kept = useRef<Kept<S>>(undefined)
  const get = () => {
    const now = read()
    const last = kept.current
    if (last?.from === now) return last.view
    if (last && !last.read.has(ALL) && [...last.read].every((key) => Object.is(last.from[key as keyof S], now[key as keyof S]))) {
      // What it hasn't read moves on without a redraw, so its first read of a field is never an old one.
      last.from = now
      return last.view
    }
    const next = { from: now, read: last?.read ?? new Set<PropertyKey>() } as Kept<S>
    next.view = new Proxy(now, {
      get: (_, key) => { next.read.add(key); return next.from[key as keyof S] },
      has: (_, key) => { next.read.add(key); return key in next.from },
      ownKeys: () => { next.read.add(ALL); return Reflect.ownKeys(next.from) },
      getOwnPropertyDescriptor: (_, key) => {
        next.read.add(key)
        const field = Reflect.getOwnPropertyDescriptor(next.from, key)
        return field && { ...field, configurable: true }
      },
    })
    kept.current = next
    return next.view
  }
  return useSyncExternalStore(subscribe, get, get)
}
