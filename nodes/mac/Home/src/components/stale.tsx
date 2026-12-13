import { useEffect, useRef, useState, type ReactNode, type SyntheticEvent } from "react"
import { AnimatePresence, motion } from "motion/react"
import type { SnapshotPart } from "@/bridge/snapshot"
import { ago } from "@/lib/format"
import { useRemyState } from "@/state"

/** A refresh that lands sooner than this never shows the line, so a fast one doesn't flash it. */
export const STALE_LINE_DELAY_MS = 400
const HELD = "remy:stale-press"

/** When the oldest of these parts on screen was last sent by the brain, while any is still the saved Home; else null. */
export function useStaleSince(parts: readonly SnapshotPart[]) {
  const { stale } = useRemyState()
  const ats = parts.map((part) => stale[part]).filter((at): at is number => at !== undefined)
  return ats.length ? Math.min(...ats) : null
}

/**
 * Rows shown from the saved Home can be read and scrolled, but a press on one waits until the brain sends that part
 * again, so nothing acts on an item that has gone. A press held here shows the line saying why. Remy's own live
 * cards (a yes it is waiting on), and the Mac's own reminders once the Mac has sent them again, are marked data-live
 * and answer.
 */
export function Fresh({ parts, children }: { parts: readonly SnapshotPart[]; children: ReactNode }) {
  const stale = useStaleSince(parts) !== null
  const heldPointer = useRef(false)
  const heldKeys = useRef(new Set<string>())
  const hold = (event: SyntheticEvent, startedStale = false) => {
    const target = event.target as Element
    const blocked = stale && !target.closest("[data-live], input, textarea, [contenteditable]")
    if (event.type === "pointerdown") heldPointer.current = blocked
    if (!blocked && !startedStale) return
    event.stopPropagation()
    if (event.type === "pointerdown") return
    event.preventDefault()
    window.dispatchEvent(new Event(HELD))
    return true
  }
  return (
    <div
      className="contents"
      aria-busy={stale || undefined}
      onPointerDownCapture={hold}
      onClickCapture={(event) => hold(event, event.detail > 0 && heldPointer.current)}
      onKeyDownCapture={(event) => {
        if (event.key !== "Enter" && event.key !== " ") return
        if (!event.repeat) heldKeys.current.delete(event.key)
        if (hold(event, heldKeys.current.has(event.key))) heldKeys.current.add(event.key)
      }}
      onKeyUpCapture={(event) => {
        if (heldKeys.current.delete(event.key)) hold(event, true)
      }}
    >
      {children}
    </div>
  )
}

/** How old the Home on screen is, while some of it is the saved one: after a moment, at once when offline or pressed. */
export function StaleLine({ parts }: { parts: readonly SnapshotPart[] }) {
  const { connection } = useRemyState()
  const since = useStaleSince(parts)
  const [late, setLate] = useState(false)
  const [, tick] = useState(0)
  useEffect(() => {
    if (since === null) return setLate(false)
    const timer = setTimeout(() => setLate(true), STALE_LINE_DELAY_MS)
    const held = () => setLate(true)
    const minute = setInterval(() => tick((n) => n + 1), 30_000)
    window.addEventListener(HELD, held)
    return () => {
      clearTimeout(timer)
      clearInterval(minute)
      window.removeEventListener(HELD, held)
    }
  }, [since])
  const show = since !== null && (late || connection === "offline")
  const updating = connection === "online" || connection === "connecting"
  return (
    <div className="pointer-events-none sticky bottom-3 z-10 flex justify-center" aria-live="polite">
      <AnimatePresence>
        {show && (
          <motion.p
            data-stale
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.15, ease: [0.23, 1, 0.32, 1] }}
            className="rounded-full border bg-background/90 px-2.5 py-1 text-meta text-muted-foreground shadow-[0_1px_2px_rgb(0_0_0/0.06)] backdrop-blur-sm"
          >
            Updated {ago(since, Date.now())}{updating ? " · refreshing" : ""}
          </motion.p>
        )}
      </AnimatePresence>
    </div>
  )
}
