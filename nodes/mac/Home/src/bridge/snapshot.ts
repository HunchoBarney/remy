import { isNative } from "./native"
import type { Check } from "./connections"
import type { CalendarSource, CalEvent, ConnectedApp, Device, FeedItem, Inbound, MailRow, Part, Settings, Suggestion, Task, TaskList } from "./types"

declare global {
  interface Window {
    /** The signed-in home's key for the saved Home, set by the Mac before any of Home's code runs; null while signed out or held. */
    remyHomeKey?: string | null
  }
}

/**
 * The last Home the brain confirmed, kept on this Mac so the window opens with it at once and refreshes in place.
 * Each part keeps when the brain last sent it; a restored part stays stale until the brain sends it again. It is
 * saved under the signed-in home's key from the Mac and shown only under that same key, and it keeps only what the
 * rows draw: no draft, snippet, detail, notes or attendees.
 */
export const SNAPSHOT_KEY = "remy.home.snapshot"
/** The space the new Home's rows took, kept and cleared with the saved Home. */
export const ROOM_KEY = "remy.home.room"
/** The new app's bar and areas as they were last drawn, for index.html to show before any code has loaded. */
export const FRAME_KEY = "remy.home.frame"
/** The home whose day last had WHOOP's line, for its space; never what the line said. */
export const WHOOP_LINE_KEY = "remy.home.whoop"
/** The names and addresses People opens with, written by saved-people.ts. */
export const PEOPLE_KEY = "remy.home.people"
/** What else to do when everything saved is deleted, for what is also held in memory. */
export const clearing = new Set<() => void>()
/** Older than this, a part is too old to be worth showing even as stale. */
export const SNAPSHOT_MAX_AGE_MS = 3 * 86_400_000
export const CALENDAR_MAX_AGE_MS = 3_600_000

export const currentCalendar = (at: number, now: number) => at <= now && now - at < CALENDAR_MAX_AGE_MS

export type SnapshotPart = "feed" | "suggestions" | "tasks" | "calendar" | "apps" | "devices"
type Halves<T> = Partial<Record<Part, T>>

export interface Snapshot {
  v: 2 | 3
  key: string
  feed?: { at: number; items: FeedItem[]; mail?: MailRow[]; more?: true; partial: string[]; checks?: Check[] }
  suggestions?: { at: number; items: Suggestion[]; used: number }
  tasks?: { at: number; parts: Halves<{ lists: TaskList[]; tasks: Task[] }> }
  calendar?: { at: number; from: number; to: number; parts: Halves<{ calendars: CalendarSource[]; events: CalEvent[] }> }
  apps?: { at: number; items: ConnectedApp[] }
  devices?: { at: number; items: Device[] }
}

const parts: SnapshotPart[] = ["feed", "suggestions", "tasks", "calendar", "apps", "devices"]

/** The key this page may save and show a Home under: the Mac's for the signed-in home, none without one; the preview's own. */
export function homeKey(): string | null {
  if (typeof window === "undefined") return null
  if (!isNative()) return "preview"
  return typeof window.remyHomeKey === "string" && window.remyHomeKey ? window.remyHomeKey : null
}

/** The Mac sets the key before the page's first script. After that a sign-in or sign-out in the open page changes it here. */
export function setHomeKey(key: string | null) {
  if (typeof window !== "undefined") window.remyHomeKey = key
}

/**
 * The saved Home for this key, minus any part too old to show. A copy under another key, or none, is deleted, and so are expired
 * parts and a calendar saved on an earlier day. What that one knew of today is `earlier`, for this opening alone.
 */
export function readSnapshot(now: number, today: number, key: string | null): (Snapshot & { earlier?: Snapshot["calendar"] }) | null {
  try {
    const raw = localStorage.getItem(SNAPSHOT_KEY)
    if (!raw) return null
    const saved = JSON.parse(raw) as Snapshot
    if (!key || (saved?.v !== 2 && saved?.v !== 3) || saved.key !== key) {
      clearSnapshot()
      return null
    }
    const kept: Snapshot = { v: 3, key }
    let earlier: Snapshot["calendar"]
    for (const part of parts) {
      const value = saved[part]
      if (!value || typeof value.at !== "number" || now - value.at > SNAPSHOT_MAX_AGE_MS || value.at > now + 60_000) continue
      if (part === "calendar" && (saved.v === 2 || !currentCalendar(value.at, now))) continue
      if (part === "calendar" && saved.calendar!.from !== today) {
        const { from, to, parts: halves } = saved.calendar!
        // With nothing left from today on, it can't say whether today is free
        if (from < today && to > today && [halves.mac, halves.brain].some((half) => half?.events.some((event) => event.end > today))) earlier = saved.calendar
        continue
      }
      Object.assign(kept, { [part]: value })
    }
    if (!parts.some((part) => kept[part])) {
      localStorage.removeItem(SNAPSHOT_KEY)
      return null
    }
    if (parts.some((part) => saved[part] && !kept[part])) localStorage.setItem(SNAPSHOT_KEY, JSON.stringify(kept))
    return earlier ? { ...kept, earlier } : kept
  } catch {
    clearSnapshot()
    return null
  }
}

const feedRow = ({ id, connection_key, app, kind, from, title, at, due_at, end_at, all_day, clash, rank, chip, bundle, reply_expected, ask, snippet, draft, under }: FeedItem): FeedItem =>
  ({ id, connection_key, under: Boolean(under || ask || snippet || draft?.trim()) || undefined, app, kind, from: from && { name: from.name, ...(from.id ? { id: from.id } : {}) }, title, at, due_at, end_at, all_day, clash, rank, chip, bundle, reply_expected })
const mailRow = ({ mail_kind, matters, unread, answered, can_reply, ...row }: MailRow): MailRow => ({ ...feedRow(row), mail_kind, matters, unread, answered, can_reply })
const suggestionRow = ({ id, connection_key, kind, title, at, expires_at, rule, catchup, mail_actions, items, source }: Suggestion): Suggestion =>
  ({ id, connection_key, kind, title, at, expires_at, rule, catchup, mail_actions: mail_actions?.map(({ kind, label }) => ({ kind, label })), items: items?.map(({ app, title, due_at, connection_key }) => ({ app, title, why: "", due_at, connection_key })),
    source: source?.map(({ from, at, app, text }, i) => ({ from: { name: from.name, ...(from.avatar ? { avatar: from.avatar } : {}), ...(from.you ? { you: true } : {}) }, at, app, text: mail_actions === undefined && i === source.length - 1 ? text : "" })) })
const taskRow = ({ id, list, title, due, due_all_day, done, priority }: Task): Task => ({ id, list, title, due, due_all_day, done, priority })
const eventRow = ({ id, calendar, title, start, end, all_day, place }: CalEvent): CalEvent => ({ id, calendar, title, start, end, all_day, place })
const halves = <T, R>(value: Halves<T>, slim: (half: T) => R): Halves<R> =>
  Object.fromEntries(Object.entries(value).filter(([, half]) => half).map(([part, half]) => [part, slim(half as T)]))

/** Saves only what the rows draw. */
export function writeSnapshot(snapshot: Snapshot) {
  const { feed, suggestions, tasks, calendar } = snapshot
  const slim: Snapshot = {
    ...snapshot,
    feed: feed && { ...feed, items: feed.items.map(feedRow), mail: feed.mail?.map(mailRow) },
    suggestions: suggestions && { ...suggestions, items: suggestions.items.map(suggestionRow) },
    tasks: tasks && { ...tasks, parts: halves(tasks.parts, (half) => ({ lists: half.lists, tasks: half.tasks.map(taskRow) })) },
    calendar: calendar && currentCalendar(calendar.at, Date.now()) ? { ...calendar, parts: halves(calendar.parts, (half) => ({ calendars: half.calendars, events: half.events.map(eventRow) })) } : undefined,
  }
  try { localStorage.setItem(SNAPSHOT_KEY, JSON.stringify(slim)) } catch {}
}

export function clearSnapshot() {
  try { localStorage.removeItem(SNAPSHOT_KEY); localStorage.removeItem(ROOM_KEY); localStorage.removeItem(FRAME_KEY); localStorage.removeItem(WHOOP_LINE_KEY); localStorage.removeItem(PEOPLE_KEY) } catch {}
  clearing.forEach((clear) => clear())
}

/** The parts this message brings fresh from the brain: a whole list, not a partial push or the Mac's half alone. */
export function freshParts(message: Inbound, calendar: { from: number; to: number } | null): SnapshotPart[] {
  switch (message.type) {
    case "feed": return Array.isArray(message.items) ? ["feed"] : []
    case "suggestions": return Array.isArray(message.suggestions) ? ["suggestions"] : []
    case "tasks": return message.part !== "mac" && Array.isArray(message.tasks) && Array.isArray(message.lists) ? ["tasks"] : []
    case "calendar": return message.part !== "mac" && Array.isArray(message.events) && Array.isArray(message.calendars) && (!calendar || (calendar.from === message.from && calendar.to === message.to)) ? ["calendar"] : []
    case "apps": return Array.isArray(message.apps) ? ["apps"] : []
    case "devices": return Array.isArray(message.devices) ? ["devices"] : []
    default: return []
  }
}

export function homeChanged(previous: Settings | null, next: Settings) {
  if (!previous) return false
  if (previous.epoch && previous.epoch !== next.epoch) return true
  if (previous.account_key) return previous.account_key !== next.account_key
  return !next.account_key && !previous.epoch && Boolean(previous.account?.home) && previous.account?.home !== next.account?.home
}

export function wholeMacPart(message: Inbound, calendar: { from: number; to: number } | null) {
  if (message.type === "tasks" && message.part === "mac" && Array.isArray(message.tasks) && Array.isArray(message.lists)) return "tasks"
  if (message.type === "calendar" && message.part === "mac" && Array.isArray(message.events) && Array.isArray(message.calendars)
      && (!calendar || (calendar.from === message.from && calendar.to === message.to))) return "calendar"
}

export function calendarRows({ mac, brain }: NonNullable<Snapshot["calendar"]>["parts"]) {
  return {
    calendars: [...mac?.calendars ?? [], ...brain?.calendars ?? []],
    events: [...mac?.events ?? [], ...brain?.events ?? []],
  }
}

export function taskRows({ mac, brain }: NonNullable<Snapshot["tasks"]>["parts"]) {
  return {
    lists: [...mac?.lists ?? [], ...brain?.lists ?? []],
    tasks: [...mac?.tasks ?? [], ...brain?.tasks ?? []],
  }
}
