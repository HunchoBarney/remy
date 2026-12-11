import type { CalendarSource, CalEvent, ConnectedApp, Device, FeedItem, Inbound, Part, Suggestion, Task, TaskList } from "./types"

/**
 * The last Home the brain confirmed, kept on this Mac so the window opens with it at once and refreshes in place.
 * Each part keeps when the brain last sent it; a restored part stays stale until the brain sends it again.
 */
export const SNAPSHOT_KEY = "remy.home.snapshot"
/** Older than this, a part is too old to be worth showing even as stale. */
export const SNAPSHOT_MAX_AGE_MS = 3 * 86_400_000

export type SnapshotPart = "feed" | "suggestions" | "tasks" | "calendar" | "apps" | "devices"
type Halves<T> = Partial<Record<Part, T>>

export interface Snapshot {
  v: 1
  feed?: { at: number; items: FeedItem[]; partial: string[] }
  suggestions?: { at: number; items: Suggestion[]; used: number }
  tasks?: { at: number; parts: Halves<{ lists: TaskList[]; tasks: Task[] }> }
  calendar?: { at: number; from: number; to: number; parts: Halves<{ calendars: CalendarSource[]; events: CalEvent[] }> }
  apps?: { at: number; items: ConnectedApp[] }
  devices?: { at: number; items: Device[] }
}

const parts: SnapshotPart[] = ["feed", "suggestions", "tasks", "calendar", "apps", "devices"]

/** The saved Home, minus any part too old to show or (for the calendar) saved for a different day. */
export function readSnapshot(now: number, today: number): Snapshot | null {
  try {
    const raw = localStorage.getItem(SNAPSHOT_KEY)
    const saved = raw ? (JSON.parse(raw) as Snapshot) : null
    if (saved?.v !== 1) return null
    const kept: Snapshot = { v: 1 }
    for (const part of parts) {
      const value = saved[part]
      if (!value || typeof value.at !== "number" || now - value.at > SNAPSHOT_MAX_AGE_MS || value.at > now + 60_000) continue
      if (part === "calendar" && saved.calendar?.from !== today) continue
      Object.assign(kept, { [part]: value })
    }
    return parts.some((part) => kept[part]) ? kept : null
  } catch {
    return null
  }
}

export function writeSnapshot(snapshot: Snapshot) {
  try { localStorage.setItem(SNAPSHOT_KEY, JSON.stringify(snapshot)) } catch {}
}

export function clearSnapshot() {
  try { localStorage.removeItem(SNAPSHOT_KEY) } catch {}
}

/** The parts this message brings fresh from the brain: a whole list, not a partial push or the Mac's half alone. */
export function freshParts(message: Inbound, calendar: { from: number; to: number } | null): SnapshotPart[] {
  switch (message.type) {
    case "feed": return Array.isArray(message.items) ? ["feed"] : []
    case "suggestions": return Array.isArray(message.suggestions) ? ["suggestions"] : []
    case "tasks": return message.part !== "mac" && Array.isArray(message.tasks) ? ["tasks"] : []
    case "calendar": return message.part !== "mac" && Array.isArray(message.events) && (!calendar || (calendar.from === message.from && calendar.to === message.to)) ? ["calendar"] : []
    case "apps": return Array.isArray(message.apps) ? ["apps"] : []
    case "devices": return Array.isArray(message.devices) ? ["devices"] : []
    default: return []
  }
}
