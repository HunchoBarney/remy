// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { RemyClient } from "./client"
import { withoutRemoved } from "./connections"
import { mockCardOffers } from "./mock-cards"
import { FRAME_KEY, homeKey, ROOM_KEY, SNAPSHOT_KEY, SNAPSHOT_MAX_AGE_MS } from "./snapshot"
import type { Bridge, FeedItem, Inbound, Outbound } from "./types"
import { eventDeletion } from "@/lib/calendar-adapt"
import { RemyProvider } from "@/state"
import { CatchUp } from "@/components/catchup"
import { NextUp } from "@/components/next-up"
import { Fresh, StaleLine, STALE_LINE_DELAY_MS } from "@/components/stale"
import { TooltipProvider } from "@/components/ui/tooltip"
import { Home } from "@/views/home"
import { Tasks } from "@/views/tasks"
import { Inbox } from "@/views/inbox"
import { Memory } from "@/views/memory"
import { toast } from "sonner"

vi.mock("sonner", async (importOriginal) => {
  const real = await importOriginal<typeof import("sonner")>()
  return { ...real, toast: Object.assign(vi.fn(), real.toast) }
})

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
// happy-dom cancels Web Animations by rejecting their promise, which Motion leaves unhandled; let Motion animate in JS instead.
delete (Element.prototype as Partial<Element>).animate

const today = () => new Date().setHours(0, 0, 0, 0)
const item = (id: string, title = id): FeedItem => ({ id, app: "gmail", kind: "reply", title, at: Date.now(), from: { name: "Jo" } })

function open() {
  let push: (message: Inbound) => void = () => {}
  const sent: Outbound[] = []
  const bridge: Bridge = { send: (message) => sent.push(message), subscribe: (listener) => { push = listener; return () => {} } }
  const client = new RemyClient(bridge)
  client.start()
  return { client, sent, push: (message: object) => act(() => push(message as Inbound)) }
}

/** One open that the brain answered in full, saved for the next. */
function firstOpen() {
  const { client, push } = open()
  push({ type: "connection", state: "online" })
  push({ type: "feed", items: [item("a", "Lunch Friday?"), { ...item("b", "Invoice"), from: { name: "Jo", email: "jo@example.com" }, snippet: "Your card ending 4242", draft: "Paid, thanks", thread: [{ from: "Jo", text: "The whole thread", at: 1 }] }] })
  push({ type: "suggestions", suggestions: [{ id: "s1", kind: "offer", title: "Block 2–4 PM", detail: "Your afternoon is free", offer: { label: "Block it", request: "Block 2 to 4" }, at: Date.now() }], used: 1 })
  push({ type: "tasks", part: "mac", lists: [{ id: "mac-l", name: "Reminders", source: "mac", writable: true }], tasks: [{ id: "m1", list: "mac-l", title: "Call Mom", done: false }] })
  push({ type: "tasks", part: "brain", lists: [{ id: "b-l", name: "Todoist", source: "todoist", writable: true }], tasks: [{ id: "t1", list: "b-l", title: "File taxes", done: false }] })
  push({ type: "calendar", part: "brain", from: today(), to: today() + 3 * 86_400_000, calendars: [{ id: "c", name: "Work", source: "googlecalendar", color: "#507EEC", writable: true, shown: true }], events: [{ id: "e1", calendar: "c", title: "Standup", start: today() + 9 * 3_600_000, end: today() + 9.5 * 3_600_000, notes: "Agenda: layoffs", attendees: [{ name: "Sam", email: "sam@example.com" }] }] })
  push({ type: "apps", apps: [{ slug: "gmail", name: "Gmail", status: "connected" }] })
  vi.advanceTimersByTime(1000)
  client.dispose()
  return client
}

beforeEach(() => {
  vi.useFakeTimers().setSystemTime(new Date(2026, 5, 15, 12))
  localStorage.clear()
})
const unmounts: (() => void)[] = []
afterEach(() => {
  unmounts.splice(0).forEach((unmount) => unmount())
  vi.useRealTimers()
})

describe("Home opens with the last Home it showed (KAR-525)", () => {
  it("shows every part at once on the next open, marked stale with when the brain last sent it", () => {
    const saved = Date.now()
    firstOpen()
    vi.advanceTimersByTime(120_000)
    const { client } = open()
    const s = client.state
    expect(s.feed.map((f) => f.title)).toEqual(["Lunch Friday?", "Invoice"])
    expect(s.suggestions.map((x) => x.id)).toEqual(["s1"])
    expect(s.tasks?.tasks.map((t) => t.title)).toEqual(["Call Mom", "File taxes"])
    expect(s.calendar?.events.map((e) => e.title)).toEqual(["Standup"])
    expect(s.calendar?.loading).toBe(false)
    expect(s.apps.map((a) => a.slug)).toEqual(["gmail"])
    expect(s.loaded).toMatchObject({ feed: true, tasks: true, apps: true })
    expect(Object.keys(s.stale).sort()).toEqual(["apps", "calendar", "feed", "suggestions", "tasks"])
    expect(s.stale.feed).toBeGreaterThanOrEqual(saved)
    expect(s.stale.feed).toBeLessThan(saved + 1000)
  })

  it("keeps on disk only what the rows draw: no thread, snippet, draft, detail, notes, attendees or addresses", () => {
    firstOpen()
    const raw = localStorage.getItem(SNAPSHOT_KEY)!
    expect(raw).toContain("Invoice")
    expect(raw).toContain("Standup")
    for (const secret of ["The whole thread", "4242", "Paid, thanks", "afternoon is free", "Block 2 to 4", "layoffs", "sam@example.com", "jo@example.com"]) expect(raw).not.toContain(secret)
  })

  it("keeps that a row had words under its title, through a second reopen too, until the brain sends the row again", () => {
    firstOpen()
    const under = (client: RemyClient) => client.state.feed.map((f) => Boolean(f.under))
    const second = open()
    expect(under(second.client)).toEqual([false, true])
    second.push({ type: "apps", apps: [{ slug: "gmail", name: "Gmail", status: "connected" }] })
    vi.advanceTimersByTime(1000)
    second.client.dispose()
    const third = open()
    expect(under(third.client)).toEqual([false, true])
    third.push({ type: "connection", state: "online" })
    third.push({ type: "feed", items: [item("b", "Invoice")] })
    expect(under(third.client)).toEqual([false])
  })

  it("keeps a sourced offer's one drawn line, so its card still shows on reopen, but not the older messages behind it", () => {
    const first = open()
    first.push({ type: "connection", state: "online" })
    const source = [
      { from: { name: "Ana Ruiz", email: "ana@example.com" }, at: Date.now() - 60_000, text: "The contract terms are attached", app: "slack" },
      { from: { name: "Ben Ito", avatar: "https://example.com/ben.png" }, at: Date.now(), text: "Can we move the review to 3?", app: "slack", url: "https://slack.example.com/m/2" },
    ]
    first.push({ type: "suggestions", suggestions: [{ id: "s2", kind: "offer", title: "Move the review", at: Date.now(), source, draft: { app: "slack", to: [{ name: "Ben Ito" }], text: "Sure, 3 works" } }], used: 1 })
    vi.advanceTimersByTime(1000)
    first.client.dispose()
    const raw = localStorage.getItem(SNAPSHOT_KEY)!
    for (const secret of ["The contract terms", "ana@example.com", "slack.example.com", "Sure, 3 works"]) expect(raw).not.toContain(secret)
    const [s] = open().client.state.suggestions
    expect(s.source?.at(-1)).toMatchObject({ from: { name: "Ben Ito", avatar: "https://example.com/ben.png" }, text: "Can we move the review to 3?", app: "slack" })
    expect(s.source?.map((m) => m.from.name)).toEqual(["Ana Ruiz", "Ben Ito"])
  })

  it("restores mail card titles without retaining the original messages behind them", () => {
    const first = open()
    const suggestions = mockCardOffers(Date.now())
    first.push({ type: "suggestions", suggestions, used: suggestions.length })
    vi.advanceTimersByTime(1000)
    first.client.dispose()
    const raw = localStorage.getItem(SNAPSHOT_KEY)!
    const restored = open().client.state.suggestions
    expect(restored.map((s) => s.title)).toEqual(suggestions.map((s) => s.title))
    for (const s of suggestions) {
      expect(s.source?.at(-1)?.text).toBeTruthy()
      expect(raw).not.toContain(s.source!.at(-1)!.text)
    }
  })

  it("deletes expired parts from disk, not only from the screen", () => {
    firstOpen()
    const saved = JSON.parse(localStorage.getItem(SNAPSHOT_KEY)!)
    localStorage.setItem(SNAPSHOT_KEY, JSON.stringify({ ...saved, feed: { ...saved.feed, at: Date.now() - SNAPSHOT_MAX_AGE_MS - 1 } }))
    expect(open().client.state.feed).toEqual([])
    expect(localStorage.getItem(SNAPSHOT_KEY)).not.toContain("Invoice")
  })

  it("replaces each part in place as the brain sends it, and drops what has gone", () => {
    firstOpen()
    const { client, push, sent } = open()
    push({ type: "connection", state: "online" })
    push({ type: "feed", id: sent.find((m) => m.type === "feed.get")!.id, items: [item("a", "Lunch Friday?"), item("c", "New one")] })
    expect(client.state.feed.map((f) => f.id)).toEqual(["a", "c"])
    expect(client.state.stale.feed).toBeUndefined()
    expect(client.state.stale.tasks).toBeDefined()
  })

  it("keeps the saved brain half of the to-dos until the brain sends its own, so the Mac's half never empties the list", () => {
    firstOpen()
    const { client, push } = open()
    push({ type: "tasks", part: "mac", lists: [{ id: "mac-l", name: "Reminders", source: "mac", writable: true }], tasks: [{ id: "m1", list: "mac-l", title: "Call Mom", done: true }] })
    expect(client.state.tasks?.tasks.map((t) => [t.title, t.done])).toEqual([["Call Mom", true], ["File taxes", false]])
    expect(client.state.stale.tasks).toBeDefined()
    push({ type: "tasks", part: "brain", lists: [], tasks: [] })
    expect(client.state.tasks?.tasks.map((t) => t.title)).toEqual(["Call Mom"])
    expect(client.state.stale.tasks).toBeUndefined()
  })

  it("asks for drafts only for saved items the brain still has, once it has said so", async () => {
    firstOpen()
    const { client, sent, push } = open()
    push({ type: "connection", state: "online" })
    void client.write({ type: "feed.draft", items: ["a", "b"] }, "auto-drafts", "feed")
    expect(sent.filter((m) => m.type === "feed.draft")).toEqual([])
    push({ type: "feed", items: [item("a")] })
    expect(sent.filter((m) => m.type === "feed.draft").map((m) => (m as { items: string[] }).items)).toEqual([["a"]])
  })

  it("never shows a part older than three days, or yesterday's calendar", () => {
    firstOpen()
    vi.advanceTimersByTime(SNAPSHOT_MAX_AGE_MS + 1000)
    expect(open().client.state.feed).toEqual([])
    localStorage.clear()
    firstOpen()
    vi.setSystemTime(today() + 86_400_000 + 3_600_000)
    const { client } = open()
    expect(client.state.calendar).toBeNull()
    expect(client.state.feed.length).toBe(2)
  })

  it("expires the saved calendar on an offline restart at one hour without losing other rows", () => {
    const start = Date.now()
    firstOpen()
    vi.setSystemTime(start + 3_600_000)
    const { client } = open()
    expect(client.state.calendar).toBeNull()
    expect(client.state.feed).toHaveLength(2)
    expect(localStorage.getItem(SNAPSHOT_KEY)).not.toContain("Standup")
  })

  it("retires borrowed calendar rows at the original deadline while offline", () => {
    const start = Date.now()
    firstOpen()
    vi.setSystemTime(start + 3_600_000 - 1)
    const { client, push } = open()
    push({ type: "connection", state: "offline" })
    client.browseCalendar(today(), today() + 7 * 86_400_000)
    expect(client.state.calendarGrid?.events.map(e => e.title)).toEqual(["Standup"])
    vi.advanceTimersByTime(1)
    expect(client.state.calendar?.events ?? []).toEqual([])
    expect(client.state.calendarGrid?.events).toEqual([])
    expect(localStorage.getItem(SNAPSHOT_KEY)).not.toContain("Standup")
    push({ type: "feed", items: [item("new")] })
    vi.advanceTimersByTime(1000)
    expect(open().client.state.calendar).toBeNull()
  })

  it.each([true, false])("does not turn borrowed days into saved grid reads on a partial answer (split: %s)", split => {
    const start = Date.now()
    firstOpen()
    vi.setSystemTime(start + 3_599_000)
    const { client, sent, push } = open()
    push({ type: "connection", state: "online" })
    const from = today(), to = from + 7 * 86_400_000
    client.browseCalendar(from, to, true, true)
    const titles = () => client.state.calendarGrid?.events.map(e => e.title)
    expect(titles()).toEqual(["Standup"])
    const read = sent.filter(m => m.type === "calendar.get").at(-1)!
    if (split) push({ ...read, type: "calendar", part: "mac", events: [], calendars: [] })
    push({ ...read, type: "calendar", part: split ? "brain" : undefined, incomplete: ["Google Calendar"],
      calendars: [{ id: "other", source: "remy", name: "Other", shown: true }],
      events: [{ id: "new", calendar: "other", title: "New result", start: from, end: to }] })
    vi.advanceTimersByTime(1000)
    expect(titles()).toEqual(["New result"])
    client.closeCalendarGrid()
    push({ type: "connection", state: "offline" })
    client.browseCalendar(from, to)
    expect(titles()).toEqual(["New result"])
  })

  it.each([0, 45_000])("uses the earlier of the source check and reported age (%i ms) on restart", age => {
    const checked = today() + 10 * 3_600_000
    vi.setSystemTime(checked + 20_000)
    const { client, push } = open()
    const from = today(), to = from + 3 * 86_400_000
    push({ type: "feed", items: [item("keep")] })
    push({ type: "calendar", from, to, age, calendars: [], checks: [{ slug: "googlecalendar", status: "ok", checked_at: checked }],
      events: [{ id: "e", calendar: "c", title: "Delayed", start: from, end: to }] })
    vi.advanceTimersByTime(1000)
    client.dispose()
    const raw = JSON.parse(localStorage.getItem(SNAPSHOT_KEY)!)
    expect(raw.calendar.at).toBe(checked - age)
    vi.setSystemTime(checked + 3_610_000)
    expect(open().client.state.calendar).toBeNull()
    expect(localStorage.getItem(SNAPSHOT_KEY)).not.toContain("Delayed")
  })

  it("keeps a cached push and its borrowed grid rows until the original hour when both refreshes fail", () => {
    const from = today(), to = from + 3 * 86_400_000, checked = from + 10 * 3_600_000
    vi.setSystemTime(checked)
    const { client, push, sent } = open()
    push({ type: "connection", state: "online" })
    push({ type: "feed", items: [item("keep")] })
    const answer = {
      type: "calendar", from, to,
      calendars: ["googlecalendar", "remy"].map(source => ({ id: source, source, name: source, shown: true })),
      checks: [{ slug: "googlecalendar", status: "ok", checked_at: checked }],
    }
    const meeting = { id: "e", calendar: "googlecalendar", title: "Standup", start: checked, end: checked + 3_600_000 }
    const local = { ...meeting, id: "local", calendar: "remy", title: "Undone" }
    const reads = () => sent.filter(m => m.type === "calendar.get")
    push({ ...answer, id: reads()[0].id, age: 0, events: [meeting, local] })
    vi.setSystemTime(checked + 45 * 60_000)
    client.browseCalendar(from, to)
    expect(client.state.calendarGrid?.events).toHaveLength(2)
    const count = reads().length
    push({ ...answer, age: 45 * 60_000, events: [{ ...meeting }] })
    const refresh = reads().slice(count)
    expect(refresh).toHaveLength(2)
    for (const { id } of refresh) push({ type: "error", id, error: "Unavailable" })
    vi.advanceTimersByTime(15 * 60_000 - 1)
    expect(client.state.calendar?.events).toEqual([meeting])
    expect(client.state.calendarGrid?.events).toEqual([meeting])
    expect(JSON.parse(localStorage.getItem(SNAPSHOT_KEY)!).calendar.at).toBe(checked)
    vi.advanceTimersByTime(1)
    expect(client.state.calendar?.events ?? []).toEqual([])
    expect(client.state.calendarGrid?.events).toEqual([])
    expect(localStorage.getItem(SNAPSHOT_KEY)).not.toContain("Standup")
  })

  it("never reintroduces an older row from a legacy partial Undo after checking today", () => {
    const from = today(), to = from + 3 * 86_400_000, first = from + 10 * 3_600_000
    const checked = first + 45 * 60_000
    vi.setSystemTime(checked)
    const { client, push, sent } = open()
    push({ type: "connection", state: "online" })
    push({ type: "feed", items: [item("keep")] })
    const reads = () => sent.filter(m => m.type === "calendar.get")
    const calendar = { id: "c", name: "Work", source: "googlecalendar", shown: true }
    const answer = { type: "calendar", from, to, checks: [{ slug: "googlecalendar", status: "partial", checked_at: checked }] }
    const a = { calendar: "c", id: "a", title: "Standup", start: first, end: to }
    const b = { ...a, id: "b", title: "Planning" }
    const local = { ...a, id: "local", calendar: "remy", title: "Undone" }
    expect(reads()[0].check_today).toBe(true)
    push({ ...answer, id: reads()[0].id, incomplete: ["Google Calendar"], calendars: [{ ...calendar, manual: true }], events: [a, local], age: 0 })
    client.browseCalendar(from, to)
    expect(client.state.calendarGrid?.events).toEqual([a, local])
    vi.advanceTimersByTime(60_000)
    const count = reads().length
    push({ ...answer, calendars: [calendar], events: [a, b], age: 60_000 })
    const refresh = reads().slice(count)
    expect(refresh).toHaveLength(2)
    for (const { id } of refresh) push({ type: "error", id, error: "Unavailable" })
    vi.advanceTimersByTime(14 * 60_000)
    expect(client.state.calendar?.events).toEqual([a])
    expect(client.state.calendarGrid?.events).toEqual([a])
    expect(localStorage.getItem(SNAPSHOT_KEY)).not.toContain("Planning")
    expect(JSON.parse(localStorage.getItem(SNAPSHOT_KEY)!).calendar.at).toBe(checked)
    client.dispose()
    const offline = open().client
    expect(offline.state.calendar?.events.map(e => e.id)).toEqual(["a"])
    offline.browseCalendar(from, to)
    expect(offline.state.calendarGrid?.events.map(e => e.id)).toEqual(["a"])
    vi.advanceTimersByTime(45 * 60_000)
    expect(offline.state.calendar?.events ?? []).toEqual([])
    expect(offline.state.calendarGrid?.events).toEqual([])
    expect(JSON.parse(localStorage.getItem(SNAPSHOT_KEY)!)).not.toHaveProperty("calendar")
  })

  it("takes only the current local event without a proven provider page", () => {
    const from = today(), to = from + 3 * 86_400_000
    const { client, sent, push } = open()
    push({ type: "connection", state: "online" })
    const event = { calendar: "remy", id: "local", title: "Restored", start: Date.now(), end: to }
    push({ type: "calendar", from, to, calendars: [{ id: "remy", name: "Remy", source: "remy", shown: true }],
      events: [event, { ...event, calendar: "c", id: "old" }, { ...event, id: "outside", start: to, end: to + 60_000 }],
      checks: [{ slug: "googlecalendar", status: "partial", checked_at: Date.now() }], age: 60_000 })
    const reads = sent.filter(m => m.type === "calendar.get")
    expect(reads).toHaveLength(2)
    push({ type: "error", id: reads[1].id, error: "Unavailable" })
    expect(client.state.calendar?.events).toEqual([event])
    vi.advanceTimersByTime(3_600_000)
    expect(client.state.calendar?.events ?? []).toEqual([])
  })

  it.each([false, true])("keeps the proven version through a legacy partial Undo and a failed check (restored: %s)", restored => {
    const from = today(), to = from + 3 * 86_400_000, first = from + 10 * 3_600_000
    const checked = first + 45 * 60_000
    vi.setSystemTime(checked)
    const live = open()
    live.push({ type: "connection", state: "online" })
    live.push({ type: "feed", items: [item("keep")] })
    const answer = { type: "calendar", from, to,
      calendars: ["c", "other", "remy"].map(id => ({ id, name: id, source: id === "remy" ? id : "googlecalendar", shown: true })) }
    const a = { calendar: "c", id: "a", title: "New", start: first, end: to }
    const other = { ...a, id: "other", calendar: "other", title: "Workshop" }
    const local = { ...a, id: "local", calendar: "remy", title: "Undone" }
    live.push({ ...answer, id: live.sent.find(m => m.type === "calendar.get")!.id, age: 0, incomplete: [],
      checks: [{ slug: "googlecalendar", status: "ok", checked_at: checked }], events: [a, other, local] })
    vi.advanceTimersByTime(60_000)
    live.client.refreshCalendar()
    live.push({ type: "error", id: live.sent.filter(m => m.type === "calendar.get").at(-1)!.id, error: "Unavailable" })
    if (restored) live.client.dispose()
    const { client, sent, push } = restored ? open() : live
    if (restored) push({ type: "connection", state: "online" })
    client.browseCalendar(from, to)
    vi.advanceTimersByTime(60_000)
    const reads = () => sent.filter(m => m.type === "calendar.get")
    const count = reads().length
    push({ ...answer, age: 120_000, events: [{ ...a, title: "Old" }, other],
      checks: [{ slug: "googlecalendar", status: "partial", checked_at: checked + 60_000 }] })
    const refresh = reads().slice(count)
    expect(refresh).toHaveLength(2)
    for (const { id } of refresh) push({ type: "error", id, error: "Unavailable" })
    vi.advanceTimersByTime(13 * 60_000)
    expect(client.state.calendar?.events).toEqual([a, other])
    expect(client.state.calendarGrid?.events).toEqual([a, other])
    expect(client.state.stale.calendar).toBe(restored ? checked : undefined)
    if (restored) {
      expect(client.state.calendarGrid?.saved).toContain("brain")
      client.send({ type: "calendar.update", event: { ...a, title: "Moved" } }, "calendar-edit")
      expect(sent.some(m => m.type === "calendar.update")).toBe(false)
    }
    expect(JSON.parse(localStorage.getItem(SNAPSHOT_KEY)!).calendar.at).toBe(checked)
    client.dispose()
    const offline = open().client
    expect(offline.state.calendar?.events).toEqual([a, other])
    offline.browseCalendar(from, to)
    vi.advanceTimersByTime(45 * 60_000 - 1)
    expect(offline.state.calendarGrid?.events).toEqual([a, other])
    vi.advanceTimersByTime(1)
    expect(offline.state.calendar?.events ?? []).toEqual([])
    expect(offline.state.calendarGrid?.events).toEqual([])
    expect(JSON.parse(localStorage.getItem(SNAPSHOT_KEY)!)).not.toHaveProperty("calendar")
  })

  it.each(["retained", "legacy", "empty", "replaced"])("times a partial page by the rows it kept after Undo: %s", kind => {
    const from = today(), to = from + 3 * 86_400_000, first = from + 10 * 3_600_000
    const later = first + 45 * 60_000
    vi.setSystemTime(first)
    const { client, push, sent } = open()
    push({ type: "connection", state: "online" })
    push({ type: "feed", items: [item("keep")] })
    const reads = () => sent.filter(m => m.type === "calendar.get")
    const answer = { type: "calendar", from, to, calendars: [{ id: "c", name: "Work", source: "googlecalendar", shown: true }] }
    const a = { calendar: "c", id: "a", title: "Standup", start: first, end: to }
    const b = { ...a, id: "b", title: "Planning" }
    const kept = kind === "legacy" || kind === "retained"
    const saved = kept ? [a, b] : kind === "empty" ? [] : [{ ...a, title: "Old" }]
    push({ ...answer, id: reads()[0].id, age: 0, events: [...saved, { ...a, calendar: "remy", id: "local" }],
      checks: [{ slug: "googlecalendar", status: "ok", checked_at: first }] })
    vi.setSystemTime(later)
    client.browseCalendar(from, to)
    const count = reads().length
    const events = kept ? [a, b] : [a]
    const oldest = kept ? first : later
    push({ ...answer, events, checks: [{ slug: "googlecalendar", status: "partial", checked_at: later }],
      ...(kind === "legacy" ? { age: 0 } : { age: later - oldest, oldest_at: oldest }) })
    const refresh = reads().slice(count)
    expect(refresh).toHaveLength(2)
    for (const { id } of refresh) push({ type: "error", id, error: "Unavailable" })
    vi.advanceTimersByTime(oldest + 3_600_000 - later - 1)
    expect(client.state.calendar?.events).toEqual(events)
    expect(client.state.calendarGrid?.events).toEqual(events)
    expect(JSON.parse(localStorage.getItem(SNAPSHOT_KEY)!).calendar.at).toBe(oldest)
    vi.advanceTimersByTime(1)
    expect(client.state.calendar?.events ?? []).toEqual([])
    expect(client.state.calendarGrid?.events).toEqual([])
    expect(JSON.parse(localStorage.getItem(SNAPSHOT_KEY)!)).not.toHaveProperty("calendar")
  })

  it.each(["equivalent", "account", "nested", "order"])("compares a cached native page by value after keys move: %s", change => {
    const from = today(), to = from + 3 * 86_400_000, checked = from + 10 * 3_600_000
    vi.setSystemTime(checked)
    const { client, push, sent } = open()
    push({ type: "connection", state: "online" })
    const reads = () => sent.filter(m => m.type === "calendar.get")
    const answer = { type: "calendar", from, to, checks: [{ slug: "googlecalendar", status: "ok", checked_at: checked }] }
    const calendar = { id: "c", connection_key: "a", source: "googlecalendar", shown: true }
    const attendees = [{ name: "Ana Ruiz", email: "ana@example.com" }, { name: "Ben Cole", email: "ben@example.com" }]
    const meeting = { id: "e", calendar: "c", title: "Standup", start: checked, end: to, attendees }
    push({ ...answer, id: reads()[0].id, calendars: [calendar], events: [meeting], age: 0 })
    vi.setSystemTime(checked + 45 * 60_000)
    client.browseCalendar(from, to)
    const count = reads().length
    const guests = attendees.map(({ name, email }) => ({ email, name }))
    if (change === "order") guests.reverse()
    if (change === "nested") guests[0].email = "other@example.com"
    push({ ...answer, age: 45 * 60_000, calendars: [{ shown: true, id: "c", source: "googlecalendar", connection_key: change === "account" ? "b" : "a" }],
      events: [{ title: "Standup", id: "e", calendar: "c", start: checked, end: to, attendees: guests }] })
    const refresh = reads().slice(count)
    expect(refresh).toHaveLength(2)
    for (const { id } of refresh) push({ type: "error", id, error: "Unavailable" })
    if (change === "equivalent") {
      vi.advanceTimersByTime(15 * 60_000 - 1)
      expect(client.state.calendar?.events).toEqual([meeting])
      expect(client.state.calendarGrid?.events).toEqual([meeting])
      vi.advanceTimersByTime(1)
    }
    expect(client.state.calendar?.events ?? []).toEqual([])
    expect(client.state.calendarGrid?.events).toEqual([])
  })

  it("does not give a different delayed event the previous page's check", () => {
    const from = today(), to = from + 3 * 86_400_000, checked = from + 10 * 3_600_000
    vi.setSystemTime(checked)
    const { client, push } = open()
    const answer = {
      type: "calendar", from, to,
      calendars: [{ id: "work", name: "Work", source: "googlecalendar", shown: true }],
      checks: [{ slug: "googlecalendar", status: "ok", checked_at: checked }],
    }
    const event = { id: "e", calendar: "work", title: "Standup", start: checked, end: to }
    push({ ...answer, age: 0, events: [event] })
    vi.setSystemTime(checked + 45 * 60_000)
    push({ ...answer, age: 45 * 60_000, events: [{ ...event, title: "Earlier title" }] })
    expect(client.state.calendar).toBeNull()
  })

  it("includes the spread of two Google reads and the delivery delay in the oldest read's hour", () => {
    const from = today(), to = from + 3 * 86_400_000, first = from + 10 * 3_600_000
    vi.setSystemTime(first + 7000)
    const { client, push } = open()
    const answer = {
      type: "calendar", from, to,
      calendars: ["early", "late"].map(id => ({ id, name: id, source: "googlecalendar", shown: true })),
      events: ["early", "late"].map(id => ({ id, calendar: id, title: id, start: from, end: to })),
    }
    const checks = (checked_at: number) => [{ slug: "googlecalendar", status: "ok", checked_at }]
    push({ type: "feed", items: [item("keep")] })
    push({ ...answer, age: 5000, checks: checks(first + 5000) })
    vi.advanceTimersByTime(1000)
    client.dispose()
    expect(JSON.parse(localStorage.getItem(SNAPSHOT_KEY)!).calendar.at).toBe(first)
    vi.setSystemTime(first + 3_599_999)
    const prior = open()
    expect(prior.client.state.calendar?.events).toHaveLength(2)
    prior.client.dispose()
    vi.setSystemTime(first + 3_601_000)
    const next = open()
    expect(next.client.state.calendar).toBeNull()
    expect(next.client.state.feed).toHaveLength(1)
    next.push({ type: "connection", state: "online" })
    next.push({ ...answer, age: 0, checks: checks(Date.now()) })
    expect(next.client.state.calendar?.events).toHaveLength(2)
    vi.advanceTimersByTime(1000)
    next.client.dispose()
    expect(open().client.state.calendar?.events).toHaveLength(2)
  })

  it("ignores a v2 calendar's shared receipt time without losing other Home rows", () => {
    const from = today(), hour = 3_600_000
    vi.setSystemTime(from + 10 * hour)
    firstOpen()
    const old = JSON.parse(localStorage.getItem(SNAPSHOT_KEY)!)
    old.v = 2
    old.calendar.parts.mac = { calendars: [], events: [{ id: "mac:e", calendar: "mac:c", title: "Read at 09:30", start: from, end: from + hour }] }
    localStorage.setItem(SNAPSHOT_KEY, JSON.stringify(old))
    vi.setSystemTime(from + 10 * hour + 31 * 60_000)
    const { client } = open()
    expect(client.state.calendar).toBeNull()
    expect(client.state.feed).toHaveLength(2)
    expect(client.state.tasks?.tasks).toHaveLength(2)
    expect(JSON.parse(localStorage.getItem(SNAPSHOT_KEY)!)).not.toHaveProperty("calendar")
  })

  it("uses the original check time if an older calendar answer has no age", () => {
    const { client, push } = open()
    const from = today(), to = from + 3 * 86_400_000
    push({ type: "calendar", from, to, calendars: [], checks: [{ slug: "googlecalendar", status: "ok", checked_at: Date.now() - 3_599_000 }],
      events: [{ id: "old", calendar: "c", title: "Early read", start: from, end: to }] })
    vi.advanceTimersByTime(999)
    expect(client.state.calendar?.events).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(client.state.calendar).toBeNull()
    expect(localStorage.getItem(SNAPSHOT_KEY)).not.toContain("Early read")
  })

  it("uses the age the calendar reported, including on a refresh and a later save", () => {
    const { client, push } = open()
    const range = { type: "calendar", part: "brain", from: today(), to: today() + 3 * 86_400_000, calendars: [] }
    const event = { id: "e", calendar: "c", title: "Early read", start: today(), end: today() + 86_400_000 }
    push({ type: "feed", items: [item("keep")] })
    push({ ...range, events: [event], age: 3_598_000 })
    vi.advanceTimersByTime(1000)
    push({ ...range, events: [event], age: 3_599_000 })
    vi.advanceTimersByTime(999)
    expect(client.state.calendar?.events).toHaveLength(1)
    push({ type: "feed", items: [item("later")] })
    vi.advanceTimersByTime(1)
    expect(client.state.calendar).toBeNull()
    vi.advanceTimersByTime(1000)
    expect(localStorage.getItem(SNAPSHOT_KEY)).not.toContain("Early read")
    expect(open().client.state.feed.map(f => f.id)).toEqual(["later"])
  })

  it.each(["mac", "brain"])("keeps the newer %s half when the other half expires", part => {
    const first = open()
    const range = { type: "calendar", from: today(), to: today() + 3 * 86_400_000, calendars: [] }
    const event = (id: string, title: string) => ({ id, calendar: id, title, start: today(), end: today() + 86_400_000 })
    first.push({ ...range, part: "mac", events: [event("mac:c", "Old local")] })
    first.push({ ...range, part: "brain", events: [event("c", "Old remote")] })
    vi.advanceTimersByTime(1000)
    first.client.dispose()
    vi.advanceTimersByTime(3_597_000)
    const { client, push } = open()
    push({ ...range, part, events: [event(part === "mac" ? "mac:c" : "c", "Just read")] })
    vi.advanceTimersByTime(1999)
    expect(client.state.calendar?.events).toHaveLength(2)
    vi.advanceTimersByTime(1)
    expect(client.state.calendar?.events.map(e => e.title)).toEqual(["Just read"])
    expect(client.state.stale.calendar).toBeUndefined()
    expect(open().client.state.calendar?.events.map(e => e.title)).toEqual(["Just read"])
  })

  it.each([30, 60, 20 * 60])("checks the original deadline across midnight after %i minutes", minutes => {
    const tomorrow = today() + 86_400_000
    const start = tomorrow - 15 * 60_000
    vi.setSystemTime(start)
    const first = open()
    first.push({ type: "feed", items: [item("keep")] })
    first.push({ type: "calendar", part: "brain", from: today(), to: today() + 3 * 86_400_000, calendars: [],
      events: [{ id: "e", calendar: "c", title: "Tomorrow", start: tomorrow + 3_600_000, end: tomorrow + 7_200_000 }] })
    vi.advanceTimersByTime(1000)
    first.client.dispose()
    vi.setSystemTime(start + minutes * 60_000)
    const { client } = open()
    if (minutes < 60) {
      expect(client.state.calendar?.events.map(e => e.title)).toEqual(["Tomorrow"])
      vi.advanceTimersByTime((60 - minutes) * 60_000)
    }
    expect(client.state.calendar).toBeNull()
    expect(localStorage.getItem(SNAPSHOT_KEY)).not.toContain("Tomorrow")
    expect(client.state.feed).toHaveLength(1)
  })

  it("shows what yesterday's calendar knew of today for one opening, marked as old, and keeps it on disk no longer", () => {
    vi.setSystemTime(today() + 86_400_000 - 15 * 60_000)
    const tomorrow = today() + 86_400_000
    const first = open()
    first.push({ type: "connection", state: "online" })
    const event = (id: string, start: number) => ({ id, calendar: "c", title: id, start, end: start + 3_600_000 })
    first.push({ type: "calendar", part: "brain", from: today(), to: today() + 3 * 86_400_000, calendars: [{ id: "c", name: "Work", source: "googlecalendar", color: "#507EEC", writable: true, shown: true }], events: [event("Standup", today() + 9 * 3_600_000), event("Dentist", tomorrow + 9 * 3_600_000)] })
    first.push({ type: "feed", items: [item("a")] })
    vi.advanceTimersByTime(1000)
    first.client.dispose()
    vi.setSystemTime(tomorrow + 15 * 60_000)
    const second = open()
    expect(second.client.state.calendar).toMatchObject({ from: tomorrow, events: [{ title: "Dentist" }] })
    expect(second.client.state.stale.calendar).toBeLessThan(tomorrow)
    second.push({ type: "connection", state: "online" })
    second.push({ type: "feed", items: [item("a")] })
    const [dentist] = second.client.state.calendar!.events
    const changed = ({ client, sent }: ReturnType<typeof open>) => {
      void client.write({ type: "calendar.delete", event: eventDeletion(dentist) }, "delete-dentist", "calendar")
      client.send({ type: "calendar.update", event: dentist }, "calendar-edit")
      client.send({ type: "event.rsvp", event: dentist.id, answer: "yes" }, "rsvp-dentist")
      return sent.map((message) => message.type).filter((type) => ["calendar.delete", "calendar.update", "event.rsvp"].includes(type))
    }
    expect(changed(second)).toEqual([])
    vi.advanceTimersByTime(1000)
    second.client.dispose()
    expect(localStorage.getItem(SNAPSHOT_KEY)).toContain('"feed"')
    expect(localStorage.getItem(SNAPSHOT_KEY)).not.toContain("Dentist")
    const third = open()
    expect(third.client.state.calendar).toBeNull()
    third.push({ type: "connection", state: "online" })
    third.push({ type: "calendar", part: "brain", from: tomorrow, to: tomorrow + 3 * 86_400_000, calendars: [], events: [dentist] })
    expect(changed(third)).toEqual(["calendar.delete", "calendar.update", "event.rsvp"])
  })

  it("doesn't pass off days saved before today was among them as today's", () => {
    const first = open()
    first.push({ type: "connection", state: "online" })
    first.push({ type: "calendar", part: "brain", from: today(), to: today() + 3 * 86_400_000, calendars: [{ id: "c", name: "Work", source: "googlecalendar", color: "#507EEC", writable: true, shown: true }], events: [{ id: "trip", calendar: "c", title: "Trip", start: today(), end: today() + 9 * 86_400_000, all_day: true }] })
    vi.advanceTimersByTime(1000)
    first.client.dispose()
    vi.setSystemTime(today() + 3 * 86_400_000 + 8 * 3_600_000)
    expect(open().client.state.calendar).toBeNull()
  })

  it("adds past email to the meetings on screen when it follows them, but none once Gmail was removed", () => {
    const { client, push } = open()
    push({ type: "connection", state: "online" })
    push({ type: "calendar", part: "brain", from: today(), to: today() + 3 * 86_400_000, calendars: [{ id: "c", name: "Work", source: "googlecalendar", color: "#507EEC", writable: true, shown: true }], events: ["a", "b"].map((id) => ({ id, calendar: "c", title: id, start: today() + 15 * 3_600_000, end: today() + 16 * 3_600_000 })) })
    const prep = { a: [{ kind: "thread" as const, app: "gmail", title: "Agenda", at: 1 }] }
    const titles = () => client.state.calendar!.events.map((event) => event.prep?.[0].title)
    push({ type: "calendar.prep", prep })
    expect(titles()).toEqual(["Agenda", undefined])
    expect(withoutRemoved({ type: "calendar.prep", prep }, new Set(["gone"]), true)).toBeUndefined()
  })

  it("forgets the saved Home and what it put on screen when the Mac signs out", () => {
    firstOpen()
    const { client, push } = open()
    push({ type: "snapshot.clear" })
    vi.advanceTimersByTime(1000)
    expect(client.state.feed).toEqual([])
    expect(client.state.tasks).toBeNull()
    expect(client.state.stale).toEqual({})
    expect(open().client.state.feed).toEqual([])
  })

  it("holds a change to a saved item wherever it is pressed until the brain sends that part again", () => {
    firstOpen()
    const { client, sent, push } = open()
    const acts = () => sent.filter((m) => ["feed.act", "suggestion.act", "calendar.update", "event.rsvp"].includes(m.type)).map((m) => m.type)
    client.send({ type: "feed.act", item: "a", action: "rsvp", answer: "yes" }, "feed-a")
    client.send({ type: "suggestion.act", suggestion: "s1", action: "accept" }, "suggestion-s1")
    client.send({ type: "calendar.update", event: { ...client.state.calendar!.events[0], title: "Moved" } }, "calendar-edit")
    void client.write({ type: "event.rsvp", event: "e1", answer: "no" }, "rsvp-e1", "ok")
    expect(acts()).toEqual([])
    push({ type: "feed", items: [item("a")] })
    push({ type: "suggestions", suggestions: [{ id: "s1", kind: "offer", title: "Block 2–4 PM", at: Date.now() }] })
    push({ type: "calendar", part: "brain", from: client.state.calendar!.from, to: client.state.calendar!.to, calendars: [], events: client.state.calendar!.events })
    client.send({ type: "feed.act", item: "a", action: "rsvp", answer: "yes" }, "feed-a")
    client.send({ type: "suggestion.act", suggestion: "s1", action: "accept" }, "suggestion-s1")
    client.send({ type: "calendar.update", event: { ...client.state.calendar!.events[0], title: "Moved" } }, "calendar-edit")
    void client.write({ type: "event.rsvp", event: "e1", answer: "no" }, "rsvp-e1", "ok")
    expect(acts()).toEqual(["feed.act", "suggestion.act", "calendar.update", "event.rsvp"])
  })

  it("says why a Draft pressed on a saved item waits, offline or still refreshing, and sends nothing", () => {
    firstOpen()
    const { client, sent, push } = open()
    push({ type: "connection", state: "offline" })
    vi.mocked(toast).mockClear()
    void client.write({ type: "feed.draft", items: ["a"], explicit: true }, "draft-a", "feed")
    expect(vi.mocked(toast)).toHaveBeenLastCalledWith("This is from before Remy lost its connection. Try again once it's back.", { id: "stale-held" })
    expect(client.state.writing["draft-a"]).toBeFalsy()
    push({ type: "connection", state: "online" })
    void client.write({ type: "feed.draft", items: ["a"], explicit: true }, "draft-a", "feed")
    expect(vi.mocked(toast)).toHaveBeenLastCalledWith("Remy is still refreshing this. Try again in a moment.", { id: "stale-held" })
    expect(sent.filter((m) => m.type === "feed.draft")).toEqual([])
    push({ type: "feed", items: [item("a")] })
    void client.write({ type: "feed.draft", items: ["a"], explicit: true }, "draft-a", "feed")
    expect(sent.filter((m) => m.type === "feed.draft").map((m) => (m as { items: string[] }).items)).toEqual([["a"]])
  })

  it("lets the Mac's own reminders change once the Mac sends them again, while the brain's still wait", () => {
    firstOpen()
    const { client, sent, push } = open()
    push({ type: "connection", state: "offline" })
    const completed = () => sent.filter((m) => m.type === "tasks.complete").map((m) => (m as { task: string }).task)
    client.completeTask("m1", true)
    expect(completed()).toEqual([])
    push({ type: "tasks", part: "mac", lists: [{ id: "mac-l", name: "Reminders", source: "mac", writable: true }], tasks: [{ id: "m1", list: "mac-l", title: "Call Mom", done: false }, { id: "m2", list: "mac-l", title: "New one", done: false }] })
    expect(client.state.stale.tasks).toBeDefined()
    client.completeTask("m2", true)
    client.completeTask("t1", true)
    expect(completed()).toEqual(["m2"])
  })

  it("an open with nothing saved starts empty, as before", () => {
    const { client } = open()
    expect(client.state.feed).toEqual([])
    expect(client.state.stale).toEqual({})
    expect(client.state.loaded.feed).toBe(false)
  })
})

describe("the saved Home belongs to the signed-in home on this Mac (KAR-525, Security)", () => {
  const native = (key: string | null) => {
    window.webkit = { messageHandlers: { remy: { postMessage: () => {} } } }
    window.remyHomeKey = key
  }
  afterEach(() => {
    delete window.webkit
    delete window.remyHomeKey
  })

  it("restores under the Mac's key for the signed-in home", () => {
    native("home-a")
    firstOpen()
    expect(open().client.state.feed.map((f) => f.id)).toEqual(["a", "b"])
  })

  it("shows nothing saved on a reopen after sign-out, and keeps nothing on disk", () => {
    native("home-a")
    firstOpen()
    const { push } = open()
    push({ type: "snapshot.clear" })
    native(null)
    const { client } = open()
    expect(client.state.feed).toEqual([])
    expect(client.state.stale).toEqual({})
    expect(localStorage.getItem(SNAPSHOT_KEY)).toBeNull()
  })

  it("shows nothing saved on a reopen after the home was revoked, though the purge never ran", () => {
    native("home-a")
    firstOpen()
    native(null)
    const { client } = open()
    expect(client.state.feed).toEqual([])
    expect(client.state.tasks).toBeNull()
    expect(localStorage.getItem(SNAPSHOT_KEY)).toBeNull()
  })

  it.each([{ type: "snapshot.clear" }, { type: "home.key", key: "home-b" }])("retires the offline calendar on $type even with a save pending", change => {
    native("home-a")
    firstOpen()
    const { client, push } = open()
    push({ type: "connection", state: "offline" })
    client.browseCalendar(today(), today() + 7 * 86_400_000)
    push({ type: "home.key", key: "home-a" })
    expect(client.state.calendarGrid?.events.map(e => e.title)).toEqual(["Standup"])
    push(change)
    expect(client.state.calendar).toBeNull()
    expect(client.state.calendarGrid).toBeNull()
    vi.advanceTimersByTime(3_600_000)
    expect(localStorage.getItem(SNAPSHOT_KEY)).toBeNull()
    native("home-a")
    expect(open().client.state.calendar).toBeNull()
  })

  it("never restores account A's Home under account B", () => {
    native("home-a")
    firstOpen()
    native("home-b")
    const { client } = open()
    expect(client.state.feed).toEqual([])
    expect(client.state.calendar).toBeNull()
    expect(localStorage.getItem(SNAPSHOT_KEY)).toBeNull()
  })

  it("keeps nothing more on disk from a page that forgot its saved Home, though the brain sends again", () => {
    native("home-a")
    firstOpen()
    const { client, push } = open()
    push({ type: "snapshot.clear" })
    push({ type: "feed", items: [item("c", "After sign-out")] })
    vi.advanceTimersByTime(1000)
    client.dispose()
    expect(localStorage.getItem(SNAPSHOT_KEY)).toBeNull()
  })

  it("forgets the frame and the space kept for the next opening at sign-out, and gives no key to keep more under until the next sign-in", () => {
    native("home-a")
    firstOpen()
    const { push } = open()
    localStorage.setItem(ROOM_KEY, "{}")
    localStorage.setItem(FRAME_KEY, "{}")
    push({ type: "snapshot.clear" })
    expect([ROOM_KEY, FRAME_KEY].map((key) => localStorage.getItem(key))).toEqual([null, null])
    expect(homeKey()).toBeNull()
    push({ type: "home.key", key: "home-b" })
    expect(homeKey()).toBe("home-b")
  })

  it("saves nothing without a key", () => {
    native(null)
    firstOpen()
    expect(localStorage.getItem(SNAPSHOT_KEY)).toBeNull()
  })
})

describe("stale rows on screen (KAR-525)", () => {
  it("dismisses an open Forget everything dialog on Home reset but not reconnect", () => {
    const { client, push, sent } = open()
    push({ type: "connection", state: "online" })
    push({ type: "memory", facts: [{ id: "a", text: "An old note", at: Date.now(), kind: "note", source: "saved" }], learning: true })
    const el = document.createElement("div")
    document.body.append(el)
    const root = createRoot(el)
    unmounts.push(() => { act(() => root.unmount()); el.remove(); client.dispose() })
    act(() => root.render(<TooltipProvider><RemyProvider client={client}><Memory /></RemyProvider></TooltipProvider>))
    act(() => [...el.querySelectorAll("button")].find((b) => b.textContent === "Forget everything")!.click())
    const dialog = () => document.querySelector('[role="alertdialog"]')
    expect(dialog()?.textContent).toContain("Forget everything?")
    push({ type: "connection", state: "offline" })
    push({ type: "connection", state: "online" })
    expect(dialog()).not.toBeNull()
    const confirm = [...dialog()!.querySelectorAll("button")].find((b) => b.textContent === "Forget everything")!
    push({ type: "snapshot.clear" })
    expect(dialog()).toBeNull()
    expect(client.state.homeGeneration).toBe(1)
    act(() => confirm.click())
    expect(sent.filter((m) => m.type === "memory.forget")).toEqual([])
  })

  function reopenHome(waitingFor: "apps" | "feed") {
    const first = open()
    const feed = { type: "feed", items: [{ ...item("action", "Lunch Friday?"), reply_expected: true }, { ...item("follow", "Waiting for a quote"), kind: "waiting" }, { ...item("review", "Spec"), kind: "review" }] }
    const apps = { type: "apps", apps: [{ slug: "gmail", name: "Gmail", status: "connected" }] }
    const tasks = [
      { type: "tasks", part: "mac", lists: [{ id: "mac:l", name: "Reminders", source: "mac", writable: true, default: true }], tasks: [] },
      { type: "tasks", part: "brain", lists: [], tasks: [] },
    ] as const
    first.push(feed)
    first.push(apps)
    tasks.forEach((t) => first.push(t))
    vi.advanceTimersByTime(1000)
    first.client.dispose()
    vi.advanceTimersByTime(2 * 3_600_000)
    const { client, sent, push } = open()
    push({ type: "connection", state: "online" })
    push(waitingFor === "apps" ? feed : apps)
    tasks.forEach((t) => push(t))
    const el = document.createElement("div")
    document.body.append(el)
    const root = createRoot(el)
    unmounts.push(() => { act(() => root.unmount()); el.remove(); client.dispose() })
    const go = vi.fn()
    act(() => root.render(<TooltipProvider><RemyProvider client={client}><Home go={go} /></RemyProvider></TooltipProvider>))
    const button = (name: string) => [...el.querySelectorAll("button")].find((b) => b.getAttribute("aria-label")?.startsWith(name) || b.textContent?.trim().startsWith(name))!
    const press = (name: string) => act(() => button(name).click())
    return { el, sent, push, button, press, feed, go }
  }

  it("keeps Waiting on and Open Inbox usable on a two-hour reopen even when only Apps is late", () => {
    const { el, sent, press, go } = reopenHome("apps")
    expect(el.querySelector('[aria-label="Waiting on"]')?.textContent).toContain("Waiting for a quote")
    press("Open Inbox")
    expect(go).toHaveBeenCalledWith("inbox")
    act(() => vi.advanceTimersByTime(STALE_LINE_DELAY_MS))
    expect(el.querySelector("[data-stale]")?.textContent).toContain("2 h ago")
    expect([...el.querySelectorAll('button[aria-label^="Retry "]')].map((b) => b.getAttribute("aria-label"))).toEqual(["Retry Apps"])
    const before = sent.length
    press("Retry Apps")
    expect(sent.slice(before).map((m) => m.type)).toEqual(["apps.list"])
  })

  it("keeps an Apps-only delay from blocking a live Inbox action", () => {
    const { sent, press } = reopenHome("apps")
    press("Add to to-dos")
    expect(sent.filter((m) => m.type === "tasks.create")).toMatchObject([{ task: { list: "mac:l", title: "Review “Spec”" } }])
  })

  it("does not reuse draft requests across Homes with matching row IDs", () => {
    const { sent, feed, push } = reopenHome("feed")
    const drafts = () => sent.filter((m) => m.type === "feed.draft")
    expect(drafts()).toHaveLength(0)
    push(feed)
    expect(drafts()).toHaveLength(1)
    push({ type: "snapshot.clear" })
    push({ type: "settings", settings: { epoch: "next", account_key: "b", apps: [], hotkey: "" } })
    expect(drafts()).toHaveLength(1)
    push(feed)
    expect(drafts()).toHaveLength(2)
  })

  it("keeps saved sections independent when several reads are late", () => {
    firstOpen()
    const { client, push, sent } = open()
    push({ type: "connection", state: "online" })
    const el = document.createElement("div")
    const root = createRoot(el)
    unmounts.push(() => { act(() => root.unmount()); client.dispose() })
    act(() => root.render(<TooltipProvider><RemyProvider client={client}><Home go={() => {}} /></RemyProvider></TooltipProvider>))
    const retries = () => [...el.querySelectorAll<HTMLButtonElement>('button[aria-label^="Retry "]')]
    expect(retries()).toEqual([])
    act(() => el.querySelector<HTMLElement>('[aria-label="Needs you"] h2')!.click())
    expect(retries().map((b) => b.getAttribute("aria-label"))).toEqual(["Retry Inbox"])
    act(() => vi.advanceTimersByTime(STALE_LINE_DELAY_MS))
    const before = sent.length
    for (const section of ["Calendar", "To-dos", "From Remy"]) {
      act(() => retries().find((b) => b.getAttribute("aria-label") === `Retry ${section}`)!.click())
    }
    expect(sent.slice(before).map((m) => m.type)).toEqual(["calendar.get", "tasks.get", "suggestions.get"])
    push({ type: "connection", state: "offline" })
    expect(retries()).toHaveLength(0)
    expect(el.textContent).toContain("Offline")
  })

  it("lets a saved queue browse, stops writes and retries only the failed read", async () => {
    const { el, sent, push, press, feed, go } = reopenHome("feed")
    press("Open Inbox")
    expect(go).toHaveBeenCalledWith("inbox")
    const old = sent.find((m) => m.type === "feed.get")!.id
    const before = sent.length
    press("Add to to-dos")
    expect(sent.slice(before)).toEqual([])
    expect([...el.querySelectorAll('button[aria-label^="Retry "]')].map((b) => b.getAttribute("aria-label"))).toEqual(["Retry Inbox"])
    push({ type: "error", id: old, error: "No answer" })
    expect(el.textContent).toContain("Refresh failed")
    expect(el.querySelectorAll('button[aria-label="Retry Inbox"]')).toHaveLength(1)
    press("Retry Inbox")
    press("Retry Inbox")
    expect(sent.slice(before).map((m) => m.type)).toEqual(["feed.get"])
    push({ ...feed, id: sent.at(-1)!.id })
    await act(async () => vi.advanceTimersByTimeAsync(500))
    expect(sent.filter((m) => m.type === "tasks.create")).toEqual([])
    press("Add to to-dos")
    expect(sent.filter((m) => m.type === "tasks.create")).toMatchObject([{ task: { list: "mac:l", title: "Review “Spec”" } }])
  })

  it("holds Slack catch-up Add task until a new press with the refreshed default list", () => {
    const first = open()
    const old = { id: "mac:old", name: "Old", source: "mac", writable: true }
    const mac = { type: "tasks", part: "mac", lists: [{ ...old, default: true }], tasks: [] }
    const brain = { type: "tasks", part: "brain", lists: [{ id: "remy", name: "Remy", source: "remy", writable: true, default: true }], tasks: [] }
    first.push(mac)
    first.push(brain)
    vi.advanceTimersByTime(1000)
    first.client.dispose()
    const { client, sent, push } = open()
    const s = { id: "slack", kind: "offer", catchup: true, title: "Catch up", at: Date.now() } as const
    push({ type: "connection", state: "online" })
    push(brain)
    push({ type: "suggestions", suggestions: [s], used: 1 })
    const ask = "Review the plan"
    push({ type: "catchup", suggestion: s.id, summary: "One ask", rows: [{ item: "ping", who: "Sam", ask, due_at: Date.now() + 3600000, message: { app: "slack", from: { name: "Sam" }, text: ask, at: Date.now() } }] })
    const el = document.createElement("div")
    const root = createRoot(el)
    unmounts.push(() => { act(() => root.unmount()); client.dispose() })
    act(() => root.render(<RemyProvider client={client}><CatchUp s={s} /></RemyProvider>))
    const add = () => [...el.querySelectorAll("button")].find((button) => button.textContent?.startsWith("Add task"))!
    const writes = () => sent.filter((m) => m.type === "tasks.create")
    const saved = add()
    act(() => saved.click())
    expect(writes()).toEqual([])
    expect(el.textContent).not.toContain("Task added")
    push({ ...mac, lists: [old, { ...old, id: "mac:new", name: "New", default: true }] })
    act(() => saved.click())
    expect(writes()).toEqual([])
    act(() => add().click())
    expect(writes()).toMatchObject([{ task: { list: "mac:new", title: ask } }])
    expect(el.textContent).toContain("Task added")
  })

  it("does not leave a saved Inbox suggestion locked against a fresh Dismiss", () => {
    const first = open()
    const suggestion = mockCardOffers(Date.now())[0]
    const frame = { type: "suggestions", suggestions: [suggestion], used: 1 }
    first.push(frame)
    vi.advanceTimersByTime(1000)
    first.client.dispose()
    const { client, sent, push } = open()
    const el = document.createElement("div")
    const root = createRoot(el)
    unmounts.push(() => { act(() => root.unmount()); client.dispose() })
    act(() => root.render(<RemyProvider client={client}><TooltipProvider><Inbox onChat={() => {}} /></TooltipProvider></RemyProvider>))
    const dismiss = () => act(() => el.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]')!.click())
    const actions = () => sent.filter((m) => m.type === "suggestion.act")
    dismiss()
    act(() => client.actOnSuggestion(suggestion.id, "dismiss"))
    expect(client.state.writing[`suggestion-${suggestion.id}`]).toBeFalsy()
    push(frame)
    expect(actions()).toEqual([])
    dismiss()
    expect(actions()).toMatchObject([{ action: "dismiss", suggestion: suggestion.id }])
  })

  it.each(["offline", "online"])("expands saved Inbox suggestions while %s without enabling row actions", (state) => {
    const first = open()
    const suggestions = Array.from({ length: 9 }, (_, i) => ({
      id: `saved-${i + 1}`, kind: "offer", title: `Offer ${i + 1}`, at: Date.now(), mail_actions: [],
    }))
    const frame = { type: "suggestions", suggestions, used: 9 }
    first.push(frame)
    vi.advanceTimersByTime(1000)
    first.client.dispose()
    const { client, sent, push } = open()
    push({ type: "connection", state })
    push({ type: "features", types: ["suggestion.feedback"] })
    const el = document.createElement("div")
    document.body.append(el)
    const root = createRoot(el)
    unmounts.push(() => { act(() => root.unmount()); el.remove(); client.dispose() })
    act(() => root.render(<RemyProvider client={client}><TooltipProvider><Inbox onChat={() => {}} /></TooltipProvider></RemyProvider>))
    const section = el.querySelector('section[aria-label="From Remy"]')!
    const toggle = [...section.querySelectorAll("button")].find((button) => button.textContent === "Show 1 more")!
    const rows = () => section.querySelectorAll("li")
    const press = (button: HTMLButtonElement, key?: string) => act(() => {
      if (key) {
        button.focus()
        const down = button.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }))
        const up = button.dispatchEvent(new KeyboardEvent("keyup", { key, bubbles: true, cancelable: true }))
        if (down && up) button.click()
      } else {
        button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))
        button.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }))
      }
    })
    expect(rows()).toHaveLength(8)
    press(toggle)
    expect(rows()).toHaveLength(9)
    expect(rows()[8].textContent).toContain("Offer 9")
    press(toggle, "Enter")
    expect(toggle.getAttribute("aria-expanded")).toBe("false")
    press(toggle, " ")
    expect(toggle.getAttribute("aria-expanded")).toBe("true")
    expect(rows()[8].textContent).toContain("Offer 9")
    const action = (label: string) => rows()[8].querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!
    const writes = () => sent.filter((m) => m.type === "suggestion.feedback" || m.type === "suggestion.act")
    press(action("Less like this"))
    press(action("Less like this"), "Enter")
    press(action("Dismiss"), " ")
    expect(writes()).toEqual([])
    if (state === "offline") push({ type: "connection", state: "online" })
    push(frame)
    expect(writes()).toEqual([])
    press(action("Less like this"))
    expect(writes()).toMatchObject([{ type: "suggestion.feedback", suggestion: "saved-9", less: "kind" }])
  })

  it.each(["stale feed", "stale lists", "missing Mac lists", "missing Brain lists", "fresh"])("Inbox Add to to-dos with %s", async (state) => {
    const first = open()
    const issue = { id: "linear:EX-1", app: "linear", kind: "due", at: Date.now(), due_at: Date.now() + 3_600_000, url: "https://example.test/current" }
    const saved = { type: "feed", items: [{ ...issue, title: "Old title" }] }
    const current = { type: "feed", items: [{ ...issue, title: "New title" }] }
    const existing = { id: "mac:old", name: "Old list", source: "mac", writable: true }
    const replacement = { id: "mac:new", name: "New list", source: "mac", writable: true, default: true }
    const mac = { type: "tasks", part: "mac", lists: [{ ...existing, default: true }], tasks: [] }
    const brain = { type: "tasks", part: "brain", lists: [], tasks: [] }
    first.push(saved)
    first.push(mac)
    first.push(brain)
    vi.advanceTimersByTime(1000)
    first.client.dispose()
    const { client, sent, push } = open()
    const el = document.createElement("div")
    document.body.append(el)
    const root = createRoot(el)
    unmounts.push(() => { act(() => root.unmount()); el.remove(); client.dispose() })
    act(() => root.render(<RemyProvider client={client}><Inbox onChat={() => {}} /></RemyProvider>))
    push({ type: "connection", state: "online" })
    if (state !== "stale feed") push(current)
    if (state !== "stale lists") push({ ...mac, lists: state === "missing Mac lists" ? undefined : [existing, replacement] })
    push(state === "missing Brain lists" ? { ...brain, lists: undefined } : brain)
    expect(el.textContent).toContain(state === "stale feed" ? "Old title" : "New title")
    const button = el.querySelector<HTMLButtonElement>('button[aria-label^="Add to to-dos"]')!
    expect(button).toBeTruthy()
    vi.mocked(toast).mockClear()
    await act(async () => button.click())
    const creates = sent.filter((m) => m.type === "tasks.create")
    if (state === "fresh") {
      expect(creates).toMatchObject([{ task: { title: "New title", list: "mac:new", notes: expect.stringContaining(issue.url) } }])
    } else {
      expect(creates).toEqual([])
      expect(toast).not.toHaveBeenCalledWith(expect.stringMatching(/^Added to /), expect.anything())
    }
  })

  function mount(client: RemyClient) {
    const pressed: string[] = []
    const el = document.createElement("div")
    document.body.append(el)
    const root = createRoot(el)
    unmounts.push(() => { act(() => root.unmount()); el.remove() })
    act(() => root.render(
      <RemyProvider client={client}>
        <Fresh parts={["feed"]}>
          <button onClick={() => pressed.push("row")}>Reply</button>
          <div data-live><button onClick={() => pressed.push("yes")}>Yes</button></div>
        </Fresh>
        <StaleLine parts={["feed"]} />
      </RemyProvider>,
    ))
    const button = (name: string) => [...el.querySelectorAll("button")].find((b) => b.textContent === name)!
    return { el, pressed, button }
  }

  it("shows the saved next event but waits for a matching calendar refresh before asking for travel", () => {
    const event = { id: "e1", calendar: "c", title: "Design review", place: "Studio 3", start: Date.now() + 45 * 60_000, end: Date.now() + 75 * 60_000 }
    const calendar = {
      type: "calendar", part: "brain", from: today(), to: today() + 3 * 86_400_000,
      calendars: [{ id: "c", name: "Work", source: "googlecalendar", color: "#507EEC", writable: true, shown: true }], events: [event],
    }
    const first = open()
    first.push(calendar)
    vi.advanceTimersByTime(1000)
    first.client.dispose()

    const { client, sent, push } = open()
    const el = document.createElement("div")
    const root = createRoot(el)
    unmounts.push(() => { act(() => root.unmount()); client.dispose() })
    act(() => root.render(<RemyProvider client={client}><NextUp /></RemyProvider>))
    const travel = () => sent.filter((m) => m.type === "travel.get")
    expect(el.textContent).toContain(event.title)
    expect(el.textContent).toContain(event.place)
    expect(travel()).toEqual([])
    push({ ...calendar, from: today() - 86_400_000 })
    push({ ...calendar, part: "mac", calendars: [], events: [] })
    act(() => vi.advanceTimersByTime(5 * 60_000))
    expect(travel()).toEqual([])
    push(calendar)
    expect(travel()).toMatchObject([{ event: event.id, place: event.place, start: event.start }])
  })

  it("does not ask for travel for a restored Mac event on a brain-only push", () => {
    const event = { id: "mac:ev@123", calendar: "mac:c", title: "Design review", place: "Studio 3", start: Date.now() + 45 * 60_000, end: Date.now() + 75 * 60_000 }
    const range = { type: "calendar", from: today(), to: today() + 3 * 86_400_000 }
    const brain = { ...range, part: "brain", calendars: [], events: [] }
    const mac = { ...range, part: "mac", calendars: [{ id: "mac:c", name: "Work", source: "mac", color: "#507EEC", writable: true, shown: true }], events: [event] }
    const first = open()
    first.push(mac)
    first.push(brain)
    vi.advanceTimersByTime(1000)
    first.client.dispose()
    const { client, sent, push } = open()
    const el = document.createElement("div")
    const root = createRoot(el)
    unmounts.push(() => { act(() => root.unmount()); client.dispose() })
    act(() => root.render(<RemyProvider client={client}><NextUp /></RemyProvider>))
    const travel = () => sent.filter((m) => m.type === "travel.get")
    expect(el.textContent).toContain(event.place)
    expect(travel()).toEqual([])
    push(brain)
    push({ ...mac, from: today() - 86_400_000 })
    expect(travel()).toEqual([])
    expect(client.state.stale.calendar).toBeDefined()
    act(() => vi.advanceTimersByTime(5 * 60_000))
    expect(travel()).toEqual([])
    push({ ...mac, events: [{ ...event, place: "Studio 4" }] })
    expect(client.state.stale.calendar).toBeUndefined()
    expect(travel()).toMatchObject([{ event: event.id, place: "Studio 4", start: event.start }])
  })

  it.each([true, false])("waits for fresh apps before starting Gmail sign-in after Skip (connected: %s)", (connected) => {
    const first = open()
    first.push({ type: "connection", state: "online" })
    first.push({ type: "apps", id: first.sent.find((m) => m.type === "apps.list")!.id, apps: [] })
    vi.advanceTimersByTime(1000)
    first.client.dispose()

    const { client, push, sent } = open()
    push({ type: "connection", state: "online" })
    push({ type: "settings", settings: { hotkey: "⌃⌥Space", apps: [], connect_email: true } })
    expect(client.state.stale.apps).toBeDefined()
    const el = document.createElement("div")
    document.body.append(el)
    const root = createRoot(el)
    unmounts.push(() => { act(() => root.unmount()); el.remove(); client.dispose() })
    act(() => root.render(<TooltipProvider><RemyProvider client={client}><Home go={() => {}} /></RemyProvider></TooltipProvider>))
    const email = () => el.querySelector('section[aria-label="Connect your email"]')
    const connect = () => act(() => email()!.querySelector("button")!.click())
    const requests = () => sent.filter((m) => m.type === "apps.connect")
    expect(el.textContent).not.toContain("Connect your apps")
    expect(email()!.closest(".day-decisions"), "Connect your email sits in Home's Stream").not.toBeNull()
    expect(email()!.querySelector("h2")?.textContent).toBe("Connect your email")
    expect([email()!, ...email()!.querySelectorAll("*")].some((node) => node.matches(".border.bg-card, .rounded-\\[14px\\]")), "a Stream row, not a box").toBe(false)
    connect()
    expect(requests()).toEqual([])
    expect(el.querySelector("[data-stale]")?.textContent).toContain("refreshing")

    const lookup = sent.find((m) => m.type === "apps.list")!.id
    push({ type: "apps", apps: [] })
    connect()
    expect(requests()).toEqual([])
    expect(client.state.stale.apps).toBeDefined()
    push({ type: "apps", id: lookup, apps: connected ? [{ slug: "gmail", name: "Gmail", status: "connected" }] : [] })
    expect(requests()).toEqual([])
    if (connected) {
      expect(email()).toBeNull()
    } else {
      connect()
      expect(requests()).toMatchObject([{ slug: "gmail" }])
    }
  })

  it("requires a new successful app lookup after reconnect before Home can start Gmail", () => {
    const { client, push, sent } = open()
    const listID = () => sent.filter((m) => m.type === "apps.list").at(-1)!.id
    push({ type: "connection", state: "online" })
    push({ type: "settings", settings: { hotkey: "", apps: [], connect_email: true } })
    push({ type: "apps", id: listID(), apps: [] })
    const el = document.createElement("div")
    document.body.append(el)
    const root = createRoot(el)
    unmounts.push(() => { act(() => root.unmount()); el.remove(); client.dispose() })
    act(() => root.render(<TooltipProvider><RemyProvider client={client}><Home go={() => {}} /></RemyProvider></TooltipProvider>))
    const connect = () => act(() => el.querySelector<HTMLButtonElement>('section[aria-label="Connect your email"] button')!.click())
    const requests = () => sent.filter((m) => m.type === "apps.connect")
    act(() => client.loadApps())
    const old = listID()
    push({ type: "connection", state: "connecting" })
    connect()
    push({ type: "connection", state: "online" })
    connect()
    push({ type: "apps", id: old, apps: [] })
    connect()
    expect(requests()).toEqual([])
    push({ type: "error", id: listID(), error: "Could not check your apps" })
    connect()
    expect(requests()).toEqual([])
    const failed = listID()
    act(() => el.querySelector<HTMLButtonElement>('section[aria-label="Connect your email"] [role="alert"] button')!.click())
    expect(listID()).not.toBe(failed)
    push({ type: "apps", id: listID(), apps: [] })
    expect(requests()).toEqual([])
    connect()
    connect()
    connect()
    expect(requests()).toMatchObject([{ slug: "gmail" }])
    push({ type: "error", id: requests()[0].id, error: "Failed to start Gmail" })
    connect()
    expect(requests()).toHaveLength(2)
    push({ type: "connection", state: "connecting" })
    push({ type: "connection", state: "online" })
    push({ type: "apps", id: listID(), apps: [] })
    connect()
    expect(requests()).toHaveLength(3)
  })

  function reopenRemindersBrainFirst(view: "Home" | "Tasks" = "Tasks") {
    const first = open()
    const mac = {
      type: "tasks", part: "mac", lists: [{ id: "mac:l", name: "Reminders", source: "mac", writable: true, default: true }],
      tasks: [
        { id: "mac:m1", list: "mac:l", title: "Check schedule", done: false, due: view === "Home" ? Date.now() + 60_000 : undefined },
        { id: "mac:m2", list: "mac:l", title: "Next thing", done: false },
      ],
    }
    const brain = { type: "tasks", part: "brain", lists: [], tasks: [] }
    first.push(mac)
    first.push(brain)
    vi.advanceTimersByTime(1000)
    first.client.dispose()
    const { client, push, sent } = open()
    const el = document.createElement("div")
    document.body.append(el)
    const root = createRoot(el)
    unmounts.push(() => { act(() => root.unmount()); el.remove(); client.dispose() })
    act(() => root.render(<TooltipProvider><RemyProvider client={client}>{view === "Home" ? <Home go={() => {}} /> : <Tasks />}</RemyProvider></TooltipProvider>))
    if (view === "Tasks") act(() => [...el.querySelectorAll("button")].find((b) => b.textContent === "All")!.click())
    const button = () => el.querySelector<HTMLButtonElement>('button[aria-label^="Complete "][aria-label*="Check schedule"]')
    expect(button()).toBeTruthy()
    push({ type: "connection", state: "online" })
    push(brain)
    return { el, button, sent, push, mac }
  }

  it.each([
    ["Home", "Enter"], ["Home", "Space"], ["Tasks", "Enter"], ["Tasks", "Space"],
  ] as const)("%s holds %s begun on a saved reminder through repeats until release", async (view, key) => {
    const { button, sent, push, mac } = reopenRemindersBrainFirst(view)
    const target = button()!
    act(() => target.focus())
    const dispatch = (type: "keydown" | "keyup", repeat = false) => {
      const event = new KeyboardEvent(type, { key: key === "Space" ? " " : key, repeat, bubbles: true, cancelable: true })
      act(() => { target.dispatchEvent(event) })
      return event.defaultPrevented
    }
    expect(dispatch("keydown")).toBe(true)
    push({ ...mac, tasks: [{ ...mac.tasks[0], title: "New urgent task" }, mac.tasks[1]] })
    expect(target.getAttribute("aria-label")).toContain("New urgent task")
    expect(dispatch("keydown", true)).toBe(true)
    expect(dispatch("keydown", true)).toBe(true)
    expect(dispatch("keyup")).toBe(true)
    expect(sent.filter((m) => m.type === "tasks.complete")).toEqual([])
    expect(dispatch("keydown")).toBe(false)
    expect(dispatch("keyup")).toBe(false)
    await act(async () => target.click())
    expect(sent.filter((m) => m.type === "tasks.complete")).toMatchObject([{ task: "mac:m1", done: true }])
  })

  function typeNewTask(el: HTMLElement) {
    const input = el.querySelector<HTMLInputElement>('input[aria-label="New task"]')!
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Draft title")
      input.dispatchEvent(new Event("input", { bubbles: true }))
    })
    return input
  }

  it("keeps the new task draft until a deliberate submission to a fresh writable list", () => {
    const { el, sent, push, mac } = reopenRemindersBrainFirst()
    const input = typeNewTask(el)
    const form = input.form!
    const submit = () => act(() => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })) })
    const creates = () => sent.filter((m) => m.type === "tasks.create")
    const add = () => el.querySelector<HTMLButtonElement>('button[type="submit"]')!
    expect(add().disabled).toBe(true)
    submit()
    expect(creates()).toEqual([])
    expect(input.value).toBe("Draft title")
    expect(input.readOnly).toBe(false)
    push({ ...mac, lists: [{ ...mac.lists[0], writable: false }] })
    submit()
    expect(creates()).toEqual([])
    push({ ...mac, lists: [{ ...mac.lists[0], default: false }, { ...mac.lists[0], id: "mac:new", name: "New list" }] })
    expect(input.value).toBe("Draft title")
    expect(el.querySelector<HTMLSelectElement>('select[aria-label="List"]')?.value).toBe("mac:new")
    const repeat = new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true })
    act(() => { input.dispatchEvent(repeat) })
    expect(repeat.defaultPrevented).toBe(true)
    expect(creates()).toEqual([])
    expect(add().disabled).toBe(false)
    act(() => add().click())
    submit()
    expect(creates()).toMatchObject([{ task: { title: "Draft title", list: "mac:new" } }])
  })

  it("allows a confirmed Mac destination while a saved Brain list is still waiting", () => {
    firstOpen()
    const { client, push, sent } = open()
    const el = document.createElement("div")
    document.body.append(el)
    const root = createRoot(el)
    unmounts.push(() => { act(() => root.unmount()); el.remove(); client.dispose() })
    act(() => root.render(<RemyProvider client={client}><Tasks /></RemyProvider>))
    const input = typeNewTask(el)
    push({ type: "tasks", part: "mac", lists: [{ id: "mac-l", name: "Reminders", source: "mac", writable: true }], tasks: [] })
    const list = el.querySelector<HTMLSelectElement>('select[aria-label="List"]')!
    const choose = (id: string) => act(() => { list.value = id; list.dispatchEvent(new Event("change", { bubbles: true })) })
    const submit = () => act(() => { input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })) })
    choose("b-l")
    submit()
    expect(sent.filter((m) => m.type === "tasks.create")).toEqual([])
    choose("mac-l")
    submit()
    expect(sent.filter((m) => m.type === "tasks.create")).toMatchObject([{ task: { title: "Draft title", list: "mac-l" } }])
  })

  it("holds a saved reminder if only the brain has sent tasks", async () => {
    const { button, sent, push, mac } = reopenRemindersBrainFirst()
    await act(async () => button()!.click())
    expect(sent.filter((m) => m.type === "tasks.complete")).toEqual([])
    push(mac)
    await act(async () => button()!.click())
    expect(sent.filter((m) => m.type === "tasks.complete")).toMatchObject([{ task: "mac:m1", done: true }])
  })

  it("does not complete a renamed reminder when a press starts on the saved label and ends on the new one", () => {
    const { el, button, sent, push, mac } = reopenRemindersBrainFirst()
    const press = (target: Element) => target.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))
    const release = (target: Element) => target.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }))
    act(() => { press(button()!) })
    push({ ...mac, tasks: [{ ...mac.tasks[0], title: "New urgent task" }, mac.tasks[1]] })
    const renamed = el.querySelector<HTMLButtonElement>('button[aria-label="Complete “New urgent task”"]')!
    act(() => { release(renamed) })
    expect(sent.filter((m) => m.type === "tasks.complete")).toEqual([])
    act(() => { press(renamed); release(renamed) })
    expect(sent.filter((m) => m.type === "tasks.complete")).toMatchObject([{ task: "mac:m1", done: true }])
  })

  it("does not release an obsolete saved reminder row when the new one moves to another group", async () => {
    const { el, button, sent, push, mac } = reopenRemindersBrainFirst()
    const oldButton = button()!
    act(() => oldButton.focus())
    expect(document.activeElement).toBe(oldButton)
    push({ ...mac, tasks: [{ ...mac.tasks[0], title: "New urgent task", due: Date.now() }, mac.tasks[1]] })
    expect(el.textContent).toContain("New urgent task")
    expect(button()).toBe(oldButton)
    await act(async () => oldButton.click())
    expect(sent.filter((m) => m.type === "tasks.complete")).toEqual([])
    expect(oldButton.closest("[inert]")).not.toBeNull()
    await act(async () => el.querySelector<HTMLButtonElement>('button[aria-label="Complete “New urgent task”"]')!.click())
    expect(sent.filter((m) => m.type === "tasks.complete")).toMatchObject([{ task: "mac:m1", done: true }])
  })

  it("holds a press on a saved row until the brain sends the feed, but never a live yes card", () => {
    firstOpen()
    const { client, push } = open()
    const { pressed, button } = mount(client)
    act(() => button("Reply").click())
    act(() => button("Yes").click())
    expect(pressed).toEqual(["yes"])
    push({ type: "feed", items: [item("a")] })
    act(() => button("Reply").click())
    expect(pressed).toEqual(["yes", "row"])
  })

  it("says nothing when the refresh lands quickly", () => {
    firstOpen()
    vi.advanceTimersByTime(120_000)
    const quick = open()
    const a = mount(quick.client)
    quick.push({ type: "connection", state: "online" })
    act(() => vi.advanceTimersByTime(STALE_LINE_DELAY_MS - 100))
    quick.push({ type: "feed", items: [item("a")] })
    act(() => vi.advanceTimersByTime(1000))
    expect(a.el.querySelector("[data-stale]")).toBeNull()
  })

  it("says how old the Home is when the refresh is slow", () => {
    firstOpen()
    vi.advanceTimersByTime(120_000)
    const slow = open()
    const b = mount(slow.client)
    slow.push({ type: "connection", state: "online" })
    act(() => vi.advanceTimersByTime(STALE_LINE_DELAY_MS + 50))
    expect(b.el.querySelector("[data-stale]")?.textContent).toBe("Updated 2 min ago · refreshing")
    slow.push({ type: "connection", state: "offline" })
    expect(b.el.querySelector("[data-stale]")?.textContent).toBe("Updated 2 min ago")
  })

  it("a saved reminder's checkbox waits, but answers once the Mac sends its reminders again (offline)", () => {
    firstOpen()
    const { client, sent, push } = open()
    push({ type: "connection", state: "offline" })
    const el = document.createElement("div")
    document.body.append(el)
    const root = createRoot(el)
    unmounts.push(() => { act(() => root.unmount()); el.remove() })
    act(() => root.render(<RemyProvider client={client}><Tasks /></RemyProvider>))
    act(() => [...el.querySelectorAll("button")].find((b) => b.textContent === "All")!.click())
    const press = (label: string) => act(() => el.querySelector<HTMLButtonElement>(`button[aria-label="Complete “${label}”"]`)!.click())
    const completed = () => sent.filter((m) => m.type === "tasks.complete").map((m) => (m as { task: string }).task)
    press("Call Mom")
    expect(completed()).toEqual([])
    push({ type: "tasks", part: "mac", lists: [{ id: "mac-l", name: "Reminders", source: "mac", writable: true }], tasks: [{ id: "m1", list: "mac-l", title: "Call Mom", done: false }] })
    press("Call Mom")
    press("File taxes")
    expect(completed()).toEqual(["m1"])
  })

  it("says it at once when a saved row is pressed", () => {
    firstOpen()
    const { client } = open()
    const { el, button } = mount(client)
    act(() => button("Reply").click())
    expect(el.querySelector("[data-stale]")?.textContent).toMatch(/^Updated just now/)
  })
})
