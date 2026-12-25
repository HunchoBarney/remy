import { useEffect, useRef, useState, type ReactNode, type SyntheticEvent } from "react"
import { RotateCw } from "lucide-react"
import type { RemyClient } from "@/bridge/client"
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

type Shown = keyof typeof sections
const refresh = (client: RemyClient, part: Shown) => {
  switch (part) {
    case "feed": return client.refreshFeed(true)
    case "apps": return client.loadApps()
    case "calendar": return client.refreshCalendar()
    case "tasks": return client.refreshTasks()
    case "suggestions": return client.refreshSuggestions()
  }
}

/** When these parts were last sent, while it is worth saying: after a moment, at once when offline, failed or `pressed`. */
function useSaid(parts: readonly Shown[]) {
  const { connection, errors, stale, paused } = useRemyState()
  const since = useStaleSince(parts)
  const failed = parts.filter((part) => stale[part] !== undefined && errors[`load-${part}`])
  const [late, setLate] = useState(false)
  const [presses, setPresses] = useState<SnapshotPart[]>([])
  const pressed = presses.some((part) => stale[part] !== undefined)
  const [retrying, setRetrying] = useState(false)
  const [, tick] = useState(0)
  const watched = parts.join()
  useEffect(() => {
    if (!retrying) return
    const timer = setTimeout(() => setRetrying(false), 1000)
    return () => clearTimeout(timer)
  }, [retrying])
  useEffect(() => {
    if (since === null) return setLate(false)
    const timer = setTimeout(() => setLate(true), STALE_LINE_DELAY_MS)
    const held = (event: Event) => {
      setPresses((event as CustomEvent<SnapshotPart[]>).detail.filter((part) => watched.split(",").includes(part)))
    }
    const minute = setInterval(() => tick((n) => n + 1), 30_000)
    window.addEventListener(HELD, held)
    return () => {
      clearTimeout(timer)
      clearInterval(minute)
      window.removeEventListener(HELD, held)
    }
  }, [since, watched])
  // A press is answered once its own part is fresh, though others aren't.
  useEffect(() => { if (presses.length && !pressed) setPresses([]) }, [presses, pressed])
  const offline = connection === "offline"
  if (since === null || (!late && !pressed && !offline && !paused && !failed.length)) return null
  return { since, offline, paused, failed, pressed, retrying, setRetrying }
}

export function StaleLine({ parts }: { parts: readonly [Shown] }) {
  const client = useClient()
  const { connection } = useRemyState()
  const said = useSaid(parts)
  if (!said) return null
  const { since, offline, paused, failed, retrying, setRetrying } = said
  const [part] = parts, error = failed.length > 0
  const retry = () => { setRetrying(true); refresh(client, part) }
  return (
    <div data-live data-stale-line={part} className="flex shrink-0 items-center justify-between gap-2 px-3 text-small text-muted-foreground">
      <span role="status" className="min-w-0 wrap-anywhere">
        <strong className="font-medium text-foreground">{sections[part]}</strong> · <span data-stale>Updated {ago(since, Date.now())}{!paused && !offline && !error ? " · refreshing" : ""}</span>
        {paused ? " · Paused" : offline ? " · Offline" : error ? " · Refresh failed" : null}
        {part !== "apps" && " · Saved items are read-only"}
      </span>
      {connection === "online" && <Button size="xs" variant="ghost" aria-label={`Retry ${sections[part]}`} disabled={retrying} onClick={retry}><RotateCw /> Retry</Button>}
    </div>
  )
}

/** What Home shows of his. The list of apps is stale after every lost connection, so it gives no age, and by itself says only that he pressed or that it failed. */
const saved = ["feed", "suggestions", "calendar", "tasks"] as const
const onHome = [...saved, "apps"] as const

/** The same for all of the new Home at once, in the window's bar, so it takes no space from what it is about. The reason comes first, since a narrow window cuts off the end. */
export function StaleNote() {
  const client = useClient()
  const { connection, reading, scan, apps } = useRemyState()
  const said = useSaid(onHome)
  const since = useStaleSince(saved)
  const opening = connection === "online" ? reading.filter((slug) => scan?.state !== "running" || scan.source !== slug) : []
  if (!said && since === null && opening.length) return (
    <p data-live role="status" className="min-w-0 truncate text-small text-muted-foreground">Reading {opening.map((slug) => apps.find((app) => app.slug === slug)?.name ?? slug).join(", ")}</p>
  )
  if (!said || (since === null && !said.pressed && (said.offline || said.paused || !said.failed.length))) return null
  const { offline, paused, failed, pressed, retrying, setRetrying } = said
  const names = failed.map((part) => sections[part]).join(", ")
  const held = paused ? " while Remy is paused" : offline ? " while offline" : pressed && " until refreshed"
  const failing = !paused && !offline && failed.length > 0
  const why = held || failing ? [
    held && "Read-only", held,
    failing && (held ? " · " : "") + "Couldn’t refresh", failing && failed.length === 1 && " " + names,
  ].filter(Boolean) : ["Refreshing"]
  const age = since !== null && `Updated ${ago(since, Date.now())}`
  return (
    <div data-live data-stale-note className="flex min-w-0 items-center gap-1 text-small text-muted-foreground">
      {/* One line high and wrapping, so what doesn't fit is left out whole and never cut mid-word. */}
      <span role="status" className="pointer-events-auto flex h-[1lh] min-w-0 flex-wrap overflow-hidden whitespace-pre" title={[why.join(""), failed.length > 1 && names, age].filter(Boolean).join(" · ")}>
        {why.map((words, at) => <span key={at}>{words}</span>)}
        {age && <span> · <span data-stale>{age}</span></span>}
      </span>
      {connection === "online" && failed.length > 0 && <Button size="xs" variant="ghost" className="pointer-events-auto" disabled={retrying} onClick={() => { setRetrying(true); failed.forEach((part) => refresh(client, part)) }}><RotateCw /> Retry</Button>}
    </div>
  )
}
