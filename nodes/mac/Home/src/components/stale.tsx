import { useEffect, useRef, useState, type ReactNode, type SyntheticEvent } from "react"
import { RotateCw } from "lucide-react"
import type { SnapshotPart } from "@/bridge/snapshot"
import { ago } from "@/lib/format"
import { useClient, useRemyState } from "@/state"
import { Button } from "./ui/button"

/** A refresh that lands sooner than this never shows the line, so a fast one doesn't flash it. */
export const STALE_LINE_DELAY_MS = 400
const HELD = "remy:stale-press"
const sections = { feed: "Inbox", apps: "Apps", suggestions: "From Remy", calendar: "Calendar", tasks: "To-dos" }

/** When the oldest of these parts on screen was last sent by the brain, while any is still the saved Home; else null. */
export function useStaleSince(parts: readonly SnapshotPart[]) {
  const { stale } = useRemyState()
  const ats = parts.map((part) => stale[part]).filter((at): at is number => at !== undefined)
  return ats.length ? Math.min(...ats) : null
}

export function Fresh({ parts, children }: { parts: readonly SnapshotPart[]; children: ReactNode }) {
  const stale = useStaleSince(parts) !== null
  const heldPointer = useRef(false)
  const heldKeys = useRef(new Set<string>())
  const hold = (event: SyntheticEvent, startedStale = false) => {
    const target = event.target as Element
    const detail = target.closest("button, [role], a, [tabindex]")?.hasAttribute("data-morph")
    const blocked = stale && !detail && !target.closest("[data-live], input, textarea, [contenteditable]")
    if (event.type === "pointerdown") heldPointer.current = blocked
    if (!blocked && !startedStale) return
    event.stopPropagation()
    if (event.type === "pointerdown") return
    event.preventDefault()
    window.dispatchEvent(new CustomEvent(HELD, { detail: parts }))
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
export function StaleLine({ parts }: { parts: readonly [keyof typeof sections] }) {
  const client = useClient()
  const { connection, errors } = useRemyState()
  const [part] = parts
  const error = errors[`load-${part}`]
  const since = useStaleSince(parts)
  const [late, setLate] = useState(false)
  const [retrying, setRetrying] = useState(false)
  const [, tick] = useState(0)
  useEffect(() => {
    if (!retrying) return
    const timer = setTimeout(() => setRetrying(false), 1000)
    return () => clearTimeout(timer)
  }, [retrying])
  useEffect(() => {
    if (since === null) return setLate(false)
    const timer = setTimeout(() => setLate(true), STALE_LINE_DELAY_MS)
    const held = (event: Event) => {
      if ((event as CustomEvent<SnapshotPart[]>).detail.includes(part)) setLate(true)
    }
    const minute = setInterval(() => tick((n) => n + 1), 30_000)
    window.addEventListener(HELD, held)
    return () => {
      clearTimeout(timer)
      clearInterval(minute)
      window.removeEventListener(HELD, held)
    }
  }, [since, part])
  const offline = connection === "offline"
  if (since === null || (!late && !offline && !error)) return null
  const retry = () => {
    setRetrying(true)
    switch (part) {
      case "feed": return client.refreshFeed(true)
      case "apps": return client.loadApps()
      case "calendar": return client.refreshCalendar()
      case "tasks": return client.refreshTasks()
      case "suggestions": return client.refreshSuggestions()
    }
  }
  return (
    <div data-live data-stale-line={part} className="flex shrink-0 items-center justify-between gap-2 px-3 text-small text-muted-foreground">
      <span role="status" className="min-w-0 wrap-anywhere">
        <strong className="font-medium text-foreground">{sections[part]}</strong> · <span data-stale>Updated {ago(since, Date.now())}{!offline && !error ? " · refreshing" : ""}</span>
        {offline ? " · Offline" : error ? " · Refresh failed" : null}
        {part !== "apps" && " · Saved items are read-only"}
      </span>
      {connection === "online" && <Button size="xs" variant="ghost" aria-label={`Retry ${sections[part]}`} disabled={retrying} onClick={retry}><RotateCw /> Retry</Button>}
    </div>
  )
}
