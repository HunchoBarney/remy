import { useSyncExternalStore } from "react"
import { clock } from "./clock"

/** How long an email waits for Remy's judgment before the screens count it anyway. */
export const MAIL_FALLBACK_MS = 25_000

const seen = new Map<string, number>()
const listeners = new Set<() => void>()
let version = 0
let timer: ReturnType<typeof setTimeout> | undefined
let timerAt = Infinity

function notify() {
  version++
  listeners.forEach((listener) => listener())
}

function schedule(at: number, now: number) {
  if (at >= timerAt) return
  if (timer) clearTimeout(timer)
  timerAt = at
  timer = setTimeout(() => {
    timer = undefined
    timerAt = Infinity
    notify()
  }, Math.max(0, at - now))
}

/** Whether an unjudged email has waited long enough to count without a verdict. */
export function fallbackReady(key: string, now = clock()) {
  const first = seen.get(key)
  if (first === undefined) {
    seen.set(key, now)
    schedule(now + MAIL_FALLBACK_MS, now)
    return false
  }
  if (now - first >= MAIL_FALLBACK_MS) return true
  schedule(first + MAIL_FALLBACK_MS, now)
  return false
}

/** Starts the wait of each unjudged email when Home lists it, not when Mail pages back to it, so older mail adds nothing to the number 25 seconds after it loads. */
export function startWaits(said: Iterable<[key: string, says: { reply?: unknown }]>) {
  for (const [key, { reply }] of said) if (!reply) fallbackReady(key)
}

export function subscribeMailFallback(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export const mailFallbackVersion = () => version

/** Re-renders when an unjudged email's grace period ends. */
export function useMailFallback() {
  return useSyncExternalStore(subscribeMailFallback, mailFallbackVersion, mailFallbackVersion)
}

/** Clears the first-seen times, for tests. */
export function resetMailFallback() {
  seen.clear()
  if (timer) clearTimeout(timer)
  timer = undefined
  timerAt = Infinity
  notify()
}
