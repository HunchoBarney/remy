import { useSyncExternalStore } from "react"

/** caret: open the card's draft straight into editing, with the caret at this offset. A plan card's id is "change", or "paused" when the month's budget ran out.
 * searched: ⌘K opened this event's card, so it only reads; `account` is the connection it came from, and it leaves with it. */
export type Detail = { kind: "feed" | "suggestion" | "task" | "event" | "plan" | "tv" | "call" | "whoop"; id: string; caret?: number; searched?: { account?: string; found?: boolean } } | null

let current: Detail = null
const listeners = new Set<() => void>()
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } }

export function openDetail(next: Detail) {
  current = next
  listeners.forEach((l) => l())
}

export function closeDetail(expected: Detail) {
  if (current === expected) openDetail(null)
}

export const shownDetail = () => current

export const useDetail = () => useSyncExternalStore(subscribe, () => current)

/** The mark a row and its detail card share, so the card grows out of the row and shrinks back into it. */
export const morphId = (d: NonNullable<Detail>) => `detail-${d.kind}-${d.id}`

/** The row that opens a card. A narrow window hides one of two buttons that open the same card. */
export function morphRow(id: string) {
  const rows = [...document.querySelectorAll<HTMLElement>(`[data-morph="${CSS.escape(id)}"]`)]
  return rows.find((row) => row.getClientRects().length) ?? rows.at(0)
}

/** Where the row that opens a card sits on screen right now, if it's on screen. */
export function morphSource(id: string) {
  const el = morphRow(id)
  if (!el) return null
  const r = el.getBoundingClientRect()
  return r.width && r.bottom > 0 && r.top < innerHeight ? r : null
}
