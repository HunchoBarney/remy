// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { toast } from "sonner"
import { RemyClient } from "@/bridge/client"
import type { CalEvent, Inbound, Outbound } from "@/bridge/types"
import { CalendarRail } from "@/components/calendar-rail"
import type { DetailedCalendarEvent } from "@/components/calendar-types"
import { NextEvent, useNextEvent } from "@/components/next-up"
import { isDeclinedByViewer } from "@/lib/event-utils"
import { RemyProvider } from "@/state"
import { CalendarView } from "./calendar"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }))
// The rolling figure needs a real browser, and would arrive partway through a test.
vi.mock("@number-flow/react", () => ({ default: ({ value }: { value: number }) => value }))
const provider = vi.hoisted(() => ({ props: {} as { takeDraft: (e: object) => boolean; onEventCreate: (e: object) => void; onEventUpdate: (e: object) => void } }))
vi.mock("@/components/calendar-provider", async (load) => ({
  ...await load<typeof import("@/components/calendar-provider")>(),
  CalendarProvider: (props: typeof provider.props & { onVisibleRangeChange: (range: { start: Date; end: Date }) => void; events: CalEvent[] }) =>
    (provider.props = props) && <button onClick={() => props.onVisibleRangeChange({ start: new Date(at(7 * 24)), end: new Date(at(14 * 24)) })}>Next week: {props.events.map(e => e.title).join(", ")}</button>,
}))

const at = (hour: number, minute = 0) => new Date(2026, 11, 15, hour, minute).getTime()
const work = { id: "work", name: "Studio", source: "googlecalendar", writable: true, shown: true, color: "#507EEC" }
const review = { id: "review", calendar: work.id, title: "Review", start: at(14, 23), end: at(15), link: "https://meet.example.test" }
const cleanup: (() => void)[] = []
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(at(13, 34))
})
afterEach(() => {
  cleanup.splice(0).forEach(fn => fn())
  vi.useRealTimers()
  vi.clearAllMocks()
})

function HomeNext() {
  return <output>{useNextEvent().event?.title}</output>
}

function open(events = [review] as CalEvent[]) {
  const sent: Outbound[] = []
  let receive: (m: Inbound) => void
  const client = new RemyClient({ send: m => sent.push(m), subscribe: fn => { receive = fn; return () => {} } })
  client.start()
  const push = (message: Inbound) => act(() => receive(message))
  push({ type: "connection", state: "online" })
  const reads = () => sent.filter(m => m.type === "calendar.get")
  const answer = (read: ReturnType<typeof reads>[number], rows: CalEvent[]) =>
    push({ ...read, type: "calendar", calendars: [work], events: rows, incomplete: [] })
  answer(reads()[0], events)
  const el = document.createElement("div")
  const root = createRoot(el)
  act(() => root.render(<RemyProvider client={client}><HomeNext /><CalendarView /><CalendarRail /></RemyProvider>))
  cleanup.push(() => { act(() => root.unmount()); client.dispose() })
  const button = (text: string) => [...el.querySelectorAll("button")].find(b => b.textContent?.trim().startsWith(text))
  const creates = () => sent.filter(m => m.type === "calendar.create")
  return { el, sent, push, client, reads, answer, button, creates }
}

it("lists the to-dos it is handed: all of today's, overdue ones in what is left of five rows, none done or later", () => {
  const client = new RemyClient({ send: () => {}, subscribe: () => () => {} })
  client.start()
  const el = document.createElement("div")
  const root = createRoot(el)
  cleanup.push(() => { act(() => root.unmount()); client.dispose() })
  const onToggle = vi.fn(), onPress = vi.fn()
  const todo = (title: string, due: number, done = false) => ({ id: title, title, due, done, onToggle, onPress })
  const late = [1, 2, 3, 4, 5].map(n => todo("Late " + n, at(n - 48)))
  const today = [1, 2].map(n => todo("Today " + n, at(12 + n)))
  const rows = (todos: ReturnType<typeof todo>[]) => {
    act(() => root.render(<RemyProvider client={client}><CalendarRail todos={todos} /></RemyProvider>))
    return [...el.querySelectorAll('[aria-label="Due today"] li')].map(li => li.textContent)
  }
  expect(rows([...today, ...late, todo("Ticked", at(9), true), todo("Tomorrow", at(33))])).toEqual(["Late 1", "Late 2", "Late 3", "Today 1", "Today 2"])
  act(() => el.querySelector<HTMLButtonElement>('[aria-label="Complete Today 1"]')!.click())
  expect(onToggle).toHaveBeenCalledTimes(1)
  expect(onPress).not.toHaveBeenCalled()
  const full = [1, 2, 3, 4, 5, 6].map(n => todo("Today " + n, at(12 + n)))
  expect(rows([...late, ...full])).toEqual(full.map(t => t.title))
})

it("keeps the first five where it is handed no to-dos, and tells a task from a to-do with the same id", () => {
  const { el, push } = open()
  const due = (title: string, hour: number, id = title) => ({ id, list: "errands", title, due: at(hour) })
  const titles = () => [...el.querySelectorAll('[aria-label="Due today"] li')].map(li => li.textContent)
  push({ type: "tasks", lists: [{ id: "errands", source: "brain", name: "Errands", writable: true }], tasks: [...[1, 2, 3, 4, 5].map(n => due("Late " + n, n - 48)), due("Today", 15)] })
  expect(titles()).toEqual(["Late 1", "Late 2", "Late 3", "Late 4", "Late 5"])

  push({ type: "tasks", lists: [{ id: "errands", source: "brain", name: "Errands", writable: true }], tasks: [due("Task", 15, "t2")] })
  const other = document.createElement("div")
  const root = createRoot(other)
  const client = new RemyClient({ send: () => {}, subscribe: fn => { fn({ type: "tasks", lists: [], tasks: [due("Task", 15, "t2")] }); return () => {} } })
  client.start()
  cleanup.push(() => { act(() => root.unmount()); client.dispose() })
  const rows = (done: boolean) => {
    act(() => root.render(<RemyProvider client={client}><CalendarRail todos={[{ id: "t2", title: "To-do", due: at(16), done, onToggle: () => {}, onPress: () => {} }]} /></RemyProvider>))
    return [...other.querySelectorAll('[aria-label="Due today"] li')].map(li => li.textContent)
  }
  const errors = vi.spyOn(console, "error")
  expect(rows(false)).toEqual(["Task", "To-do"])
  expect(rows(true)).toEqual(["Task"])
  expect(errors).not.toHaveBeenCalled()
})

it("browses next week without replacing today's Home, Next, Join or focus interval", () => {
  const { el, sent, client, reads, answer, button, creates } = open()
  const today = client.state.calendar
  act(() => button("Next week")!.click())
  answer(reads().at(-1)!, [{ ...review, title: "Future", start: at(180), end: at(181) }])
  expect(button("Next week")!.textContent).toContain("Future")
  expect(client.state.calendar).toBe(today)
  expect(el.querySelector("output")!.textContent).toBe("Review")
  expect(el.querySelector('[aria-label="Next"]')!.textContent).toContain("Review")
  act(() => button("Join")!.click())
  expect(sent.at(-1)).toMatchObject({ type: "open", target: review.link })
  act(() => button("Hold")!.click())
  expect(creates()[0].event).toMatchObject({ start: at(13, 45), end: at(14, 23) })
})

it("does not announce a rejected Hold and only submits one create for rapid clicks", async () => {
  const { button, creates, push, el } = open([])
  const hold = button("Hold")!
  act(() => { hold.click(); hold.click() })
  expect(toast).not.toHaveBeenCalledWith(expect.stringContaining("Held"))
  expect(creates()).toHaveLength(1)
  await act(async () => { push({ type: "error", id: creates()[0].id, error: "Read only" }) })
  expect(el.textContent).toContain("Read only")
  expect(toast.success).not.toHaveBeenCalled()
})

it.each(["mac", "brain"] as const)("waits for both halves when %s answers first, even after a grid reply", first => {
  const { client, button, reads, answer, push } = open()
  act(() => client.refreshCalendar())
  const read = reads().at(-1)!
  const half = { ...read, type: "calendar" as const, incomplete: [] }
  push({ ...half, part: first, calendars: [work], events: [review] })
  act(() => button("Next week")!.click())
  answer(reads().at(-1)!, [])
  expect(button("Hold")).toBeUndefined()
  expect(button("Join")).toBeUndefined()
  push({ ...half, part: first === "mac" ? "brain" : "mac", calendars: [], events: [] })
  expect(button("Hold")).toBeDefined()
  expect(button("Join")).toBeDefined()
  act(() => client.refreshCalendar())
  push({ type: "error", id: reads().at(-2)!.id, error: "Check failed" })
  expect(button("Hold")).toBeUndefined()
})

it("ignores old replies and errors after switching weeks or reconnecting", () => {
  const { client, button, reads, answer, push } = open()
  const old = reads()[0]
  act(() => button("Next week")!.click())
  const oldGrid = reads().at(-1)!
  push({ type: "connection", state: "offline" })
  expect(button("Hold")).toBeUndefined()
  push({ type: "connection", state: "online" })
  answer(reads().at(-2)!, [review])
  answer(reads().at(-1)!, [{ ...review, title: "New week" }])
  answer(old, [])
  answer(oldGrid, [])
  push({ type: "error", id: oldGrid.id, error: "Previous week failed" })
  expect(client.state.errors).toEqual({})
  expect(button("Next week")!.textContent).toContain("New week")
  expect(button("Join")).toBeDefined()
})

it("rolls over at local midnight and does not hold until the new read completes", () => {
  const { button, reads, answer, el } = open()
  vi.setSystemTime(at(24))
  act(() => vi.advanceTimersByTime(15_000))
  expect(reads().at(-1)!.from).toBe(at(24))
  expect(button("Hold")).toBeUndefined()
  expect(el.querySelector("output")!.textContent).toBe("")
  answer(reads().at(-1)!, [])
  expect(button("Hold")).toBeDefined()
})

it("strikes through a meeting he said no to, and leaves it out of Next, his gaps and what he can hold", () => {
  const you = { name: "Sam", you: true }, dana = { name: "Dana", organizer: true, status: "yes" as const }
  const events: CalEvent[] = [
    { ...review, id: "no", title: "Vendor pitch", start: at(14), end: at(15), answer: { status: "no" } },
    { ...review, id: "outlook", title: "Old sync", start: at(14, 30), end: at(15), attendees: [dana, { ...you, status: "no" }] },
    { ...review, id: "yes", title: "Kickoff", start: at(16), end: at(17), answer: { status: "yes" } },
    { ...review, id: "holder", title: "Team lunch", start: at(17), end: at(17, 30), attendees: [{ name: "Dana", you: true, status: "no" }], guest_list: [{ name: "Dana", status: "no" }, { ...you, status: "yes" }] },
  ]
  const { el, button, reads, answer } = open(events)
  expect(el.querySelector("output")!.textContent).toBe("Kickoff")
  expect(el.textContent).toContain("2 h 15 min until Kickoff")
  expect(el.textContent).not.toMatch(/until (Vendor pitch|Old sync)/)
  act(() => button("Next week")!.click())
  answer(reads().at(-1)!, events)
  const drawn = (provider.props as unknown as { events: DetailedCalendarEvent[] }).events
  expect(drawn.map((e) => [e.title, isDeclinedByViewer(e)])).toEqual([["Vendor pitch", true], ["Old sync", true], ["Kickoff", false], ["Team lunch", false]])
})

it("merges overlaps without treating hidden, all-day or tomorrow's events as timed meetings", () => {
  const { button, creates, push, reads, client, el } = open()
  act(() => client.refreshCalendar())
  push({ ...reads().at(-1)!, type: "calendar", incomplete: [], calendars: [{ ...work, id: "private", shown: false }, work], events: [
    { ...review, title: "Hidden", calendar: "private", start: at(14), end: at(18) },
    { ...review, title: "Holiday", all_day: true, start: at(0), end: at(24) },
    { ...review, title: "Overlap", start: at(14, 40), end: at(16, 16) },
    { ...review, title: "Tomorrow", start: at(34), end: at(35) },
    review,
  ] })
  expect(el.querySelector("output")!.textContent).toBe("Review")
  expect(el.textContent).toContain("38 min until Review")
  expect(el.textContent).not.toMatch(/Hidden|Holiday|Tomorrow|free time/)
  act(() => [...el.querySelectorAll<HTMLButtonElement>("button[aria-label^='Hold']")][1].click())
  expect(creates()[0].event).toMatchObject({ calendar: work.id, start: at(16, 30), end: at(18) })
  expect(button("Join")).toBeDefined()
})

it.each(["ok", "calendar"] as const)("only a matching verified %s confirms the actual capped Hold", async type => {
  const { button, creates, push, reads, el } = open([])
  expect(el.textContent).toContain("Hold in Studio")
  act(() => button("Hold")!.click())
  const { id, event } = creates()[0]
  expect(event).toMatchObject({ start: at(13, 45), end: at(15, 45), calendar: "work" })
  const made = { verified: true, undo: false, activity: "receipt", request: id }
  push({ type: "ok", id: "unrelated", made })
  expect(toast.success).not.toHaveBeenCalled()
  await act(async () => {
    push(type === "calendar" ? { ...reads()[0], type, id, made, calendars: [work], events: [] } : { type, id, made })
  })
  expect(toast.success).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/Held .*2 h.*Studio/))
  expect(button("Hold")).toBeUndefined()
})

it("does not write a gap that expired between rendering and clicking Hold", () => {
  const { button, creates } = open([])
  const hold = button("Hold")!
  vi.setSystemTime(at(13, 46))
  act(() => hold.click())
  expect(creates()).toHaveLength(0)
})

it("words a next event after midnight as Tomorrow", () => {
  const now = new Date(2026, 11, 15, 23, 55).getTime()
  const event = { ...review, id: "late", title: "Late call", start: new Date(2026, 11, 16, 0, 7).getTime(), end: new Date(2026, 11, 16, 0, 37).getTime() }
  const client = new RemyClient({ send: () => {}, subscribe: () => () => {} })
  client.state = { ...client.state, connection: "online", features: [] }
  const el = document.createElement("div"), root = createRoot(el)
  act(() => root.render(<RemyProvider client={client}><NextEvent next={{ now, ready: true, event, color: "#507EEC", left: [], sources: [work], holdIssue: undefined }} /></RemyProvider>))
  expect(el.textContent).toContain("Tomorrow 12:07 AM – 12:37 AM")
  expect(el.textContent).toContain("in 12 min")
  expect(el.querySelector("[aria-label]")?.getAttribute("aria-label")).toContain("tomorrow at 12:07 AM")
  act(() => root.unmount())
  client.dispose()
})

describe("the card of what is about to start", () => {
  const event = { ...review, id: "soon", title: "Standup", start: at(13, 39), end: at(13, 54) }
  let client: RemyClient, el: HTMLElement, unmount: () => void
  beforeEach(() => {
    client = new RemyClient({ send: () => {}, subscribe: () => () => {} })
    client.state = { ...client.state, connection: "online", stale: {}, errors: {}, travel: {}, calendar: { from: 0, to: 1, calendars: [work], events: [], loading: false, checkedAt: Date.now() } }
    el = document.createElement("div")
    const root = createRoot(el)
    unmount = () => { act(() => root.unmount()); client.dispose() }
    draw = (ready, changes = {}, now = Date.now()) => act(() => root.render(<RemyProvider client={client}><NextEvent key="day" next={{ now, ready, event: { ...event, ...changes }, color: "#507EEC", left: [], sources: [work], holdIssue: undefined }} /></RemyProvider>))
  })
  afterEach(() => unmount())
  let draw: (ready: boolean, changes?: Partial<typeof event> & { place?: string }, now?: number) => void
  const set = (state: Partial<RemyClient["state"]>) => act(() => (client as unknown as { set: (s: typeof state) => void }).set(state))
  const label = () => el.querySelector("[aria-label^='Standup'], [aria-label^='Leave by']")
  const join = () => {
    const button = [...el.querySelectorAll("button")].find((b) => b.textContent!.includes("Join"))
    return button && (button.closest("[inert]") ? "waiting" : "ready")
  }

  it("is there at once, and gets its countdown and Join only when it is checked", () => {
    draw(false)
    expect(join()).toBe("waiting")
    expect(el.textContent).toMatch(/^Next·/)
    const drawn = label()
    expect(drawn?.getAttribute("aria-label")).toContain("not checked yet")
    draw(true)
    expect(join()).toBe("ready")
    expect(el.textContent).not.toMatch(/^Next·/)
    expect(label()).toBe(drawn)
    expect(drawn?.getAttribute("aria-label")).not.toContain("not checked yet")
  })

  it("stays through a refresh and a lost link, but not once its check is five minutes old or it has moved", () => {
    draw(true)
    draw(false)
    expect(join()).toBe("ready")
    set({ connection: "offline" })
    draw(false, {}, at(13, 38))
    expect(join()).toBe("ready")
    draw(false, {}, at(13, 39))
    expect(join()).toBe("waiting")
    set({ connection: "online" })
    draw(false, {}, at(13, 39))
    expect(join()).toBe("waiting")
    draw(true, {}, at(13, 39))
    expect(join()).toBe("ready")
    draw(false, { start: at(13, 40) })
    expect(join()).toBe("waiting")
  })

  it("doesn't call an unchecked event that has begun the next one", () => {
    draw(false, { start: at(13) })
    expect(el.textContent).toMatch(/^1:00 PM/)
  })

  it("says what is true of the drive, and never that it couldn't when it could", () => {
    const place = "450 Sutter St", soon = { place, start: event.start }
    draw(false, { place })
    expect(el.textContent).toContain("Checking the drive")
    set({ travel: { soon: { ...soon, at: 0, minutes: 3, leave_by: at(13, 36) } } })
    expect(el.textContent).toContain("Checking the drive")
    draw(true, { place })
    expect(el.textContent).toContain("Leave by 1:36 PM")
    set({ travel: { soon: { ...soon, at: 0, place: "Elsewhere", unavailable: "place" } } })
    expect(el.textContent).toContain("Checking the drive")
    set({ travel: { soon: { ...soon, at: 0, unavailable: "place" } } })
    expect(el.textContent).toContain("Couldn't work out the drive")
    set({ travel: {}, connection: "offline" })
    expect(el.textContent).toContain("Drive time can't load while offline")
    set({ paused: true })
    expect(el.textContent).toContain("Drive time can't load while Remy is paused")
  })
})

it("does not write when the selected calendar changed before the click was handled", () => {
  const { button, creates, client, reads, push } = open([])
  const hold = button("Hold")!
  act(() => {
    client.refreshCalendar()
    push({ ...reads().at(-1)!, type: "calendar", calendars: [{ ...work, id: "other" }], events: [], incomplete: [] })
    hold.click()
  })
  expect(creates()).toHaveLength(0)
})

it("requests deduplication and never claims an existing event as a new Hold", async () => {
  const { button, creates, push } = open([])
  push({ type: "settings", settings: { epoch: "first", hotkey: "", apps: [] } })
  act(() => button("Hold")!.click())
  expect(creates()[0]).toMatchObject({ dedupe: true, epoch: "first" })
  await act(async () => { push({ type: "ok", id: creates()[0].id, made: { verified: true, existing: true, undo: false, request: creates()[0].id } }) })
  expect(toast).toHaveBeenCalledWith(expect.stringContaining("already exists"))
  expect(toast.success).not.toHaveBeenCalled()
})

it("does not show the previous account's Hold receipt after switching accounts", async () => {
  const { button, creates, push } = open([])
  push({ type: "settings", settings: { epoch: "first", hotkey: "", apps: [] } })
  act(() => button("Hold")!.click())
  push({ type: "settings", settings: { epoch: "second", hotkey: "", apps: [] } })
  const { id } = creates()[0]
  await act(async () => { push({ type: "ok", id, made: { verified: true, undo: true, request: id } }) })
  expect(toast.success).not.toHaveBeenCalled()
})

it("does not claim a Hold on an unverified result or a timeout, or repeat it on reconnection", async () => {
  const { button, creates, push, reads, answer, el } = open([])
  act(() => button("Hold")!.click())
  const { id } = creates()[0]
  await act(async () => { push({ type: "ok", id, made: { verified: false, undo: false, request: id } }) })
  expect(toast).toHaveBeenCalledWith(expect.stringContaining("Not confirmed"))
  answer(reads().at(-1)!, [])
  act(() => button("Hold")!.click())
  await act(async () => vi.advanceTimersByTimeAsync(15_000))
  expect(el.textContent).toContain("Not confirmed")
  push({ type: "ok", id: creates()[1].id, made: { verified: true, undo: true } })
  push({ type: "connection", state: "offline" })
  push({ type: "connection", state: "online" })
  expect(creates()).toHaveLength(2)
  expect(toast.success).not.toHaveBeenCalled()
})

it("uses one operation identity across windows for the same destination and interval", () => {
  const keys = [open([]), open([])].map(({ button, creates }) => {
    act(() => button("Hold")!.click())
    return creates()[0].key
  })
  expect(keys[0]).toBeTruthy()
  expect(keys[0]).toEqual(keys[1])
})

it("keeps the same cloud claim across a timeout and a completed account lookup", async () => {
  const { button, creates, push, answer, reads } = open([])
  act(() => button("Hold")!.click())
  await act(async () => vi.advanceTimersByTimeAsync(15_000))
  expect(creates()).toHaveLength(1)
  push({ type: "settings", settings: { account_key: "resolved", hotkey: "", apps: [] } })
  answer(reads().at(-1)!, [])
  act(() => button("Hold")!.click())
  expect(creates()[1].key).toBe(creates()[0].key)
  expect(creates()[1]).toMatchObject({ recheck: true })
})

it.each([undefined, "previous"])("does not claim a historical cloud receipt (%s)", async request => {
  const { button, creates, push, reads } = open([])
  act(() => button("Hold")!.click())
  await act(async () => push({ ...reads()[0], type: "calendar", id: creates()[0].id, events: [], calendars: [work],
    made: { activity: "old", verified: true, undo: false, request } }))
  expect(toast.success).not.toHaveBeenCalled()
  expect(toast).toHaveBeenCalledWith(expect.stringContaining("Not confirmed"))
})

it("uses the synchronous Mac duplicate check instead of replaying yesterday's receipt", () => {
  const { button, creates, client, push, reads } = open([])
  act(() => client.refreshCalendar())
  push({ ...reads().at(-1)!, type: "calendar", events: [], calendars: [{ ...work, id: "mac:home", source: "mac" }], incomplete: [] })
  act(() => button("Hold")!.click())
  expect(creates()[0].dedupe).toBe(true)
  expect(creates()[0].key).toBeUndefined()
})

it("only enables a Remy Hold when it will keep ordinary Delete confirmation", () => {
  const { button, creates, client, push, reads } = open([])
  for (const manual of [false, true]) {
    act(() => client.refreshCalendar())
    const source = { ...work, id: "remy", source: "remy", manual }
    push({ ...reads().at(-1)!, type: "calendar", events: [], calendars: [source], incomplete: [] })
    if (!manual) expect(button("Hold")).toBeUndefined()
  }
  act(() => button("Hold")!.click())
  expect(creates()[0]).toMatchObject({ event: { calendar: "remy", title: "Focus" }, manual_key: expect.stringMatching(/^manual:/), recheck: true })
})

it("requires an explicit current coverage check, not an old Brain or truncated source", () => {
  const { client, reads, push, button, el, answer } = open([])
  expect(reads()[0]).toMatchObject({ check_today: true })
  const next = el.querySelector('[aria-label="Next"]')!
  expect(next.textContent).toContain("Nothing coming up")
  for (const incomplete of [undefined, ["Google Calendar"]]) {
    act(() => client.refreshCalendar())
    push({ ...reads().at(-1)!, type: "calendar", events: [], calendars: [work], incomplete })
    expect(button("Hold")).toBeUndefined()
    expect(next.textContent).toContain("Couldn’t confirm what’s next")
    if (incomplete) expect(el.textContent).toContain("Google Calendar")
  }
  act(() => client.refreshCalendar())
  answer(reads().at(-1)!, [])
  expect(button("Hold")).toBeDefined()
  act(() => vi.advanceTimersByTime(305_000))
  expect(button("Hold")).toBeUndefined()
  expect(next.textContent).toContain("Couldn’t confirm what’s next")
})

it("a newly visible conflict invalidates the earlier Hold even if it came from the grid", () => {
  const { client, button, answer, reads } = open([])
  act(() => client.browseCalendar(at(-24), at(144)))
  answer(reads().at(-1)!, [review])
  expect(button("Hold")).toBeUndefined()
  expect(reads().at(-1)!.from).toBe(at(0))
  answer(reads().at(-1)!, [])
  expect(button("Hold")).toBeUndefined()
  expect(button("Refresh")).toBeDefined()
})

it("refreshing a disagreement rereads the grid uncached so a moved meeting can clear it", () => {
  const { client, button, answer, reads } = open([])
  act(() => client.browseCalendar(at(-24), at(144)))
  answer(reads().at(-1)!, [review])
  answer(reads().at(-1)!, [])
  act(() => button("Refresh")!.click())
  const [today, grid] = reads().slice(-2)
  expect(grid).toMatchObject({ from: at(-24), check_today: true })
  answer(grid, [])
  answer(today, [])
  expect(button("Hold")).toBeDefined()
  act(() => client.refreshCalendar())
  expect(reads().at(-1)).not.toHaveProperty("check_today")
})

it("retains a grid-first conflict across a slow checked response and navigation", () => {
  const { client, button, answer, reads } = open([])
  act(() => client.refreshCalendar())
  const older = reads().at(-1)!
  act(() => client.browseCalendar(at(-24), at(144)))
  answer(reads().at(-1)!, [review])
  act(() => button("Next week")!.click())
  answer(older, [])
  expect(button("Hold")).toBeUndefined()
  act(() => client.refreshCalendar())
  answer(reads().at(-2)!, [review])
  expect(button("Join")).toBeDefined()
  expect(button("Hold")).toBeDefined()
})

it("does not renew coverage with an unrelated same-range reply", () => {
  const { button, reads, answer } = open([])
  act(() => vi.advanceTimersByTime(305_000))
  answer({ ...reads()[0], id: "unrelated" }, [])
  expect(button("Hold")).toBeUndefined()
})

it("refreshes but never announces a late calendar success after a timeout", async () => {
  const { button, creates, push, reads, answer } = open([])
  act(() => button("Hold")!.click())
  await act(async () => vi.advanceTimersByTimeAsync(15_000))
  answer(reads().at(-1)!, [])
  const count = reads().length
  const { id } = creates()[0]
  push({ ...reads()[0], type: "calendar", id, events: [], calendars: [work], made: { activity: "late", verified: true, undo: false, request: id } })
  expect(reads()).toHaveLength(count + 1)
  expect(creates()).toHaveLength(1)
  expect(button("Hold")).toBeUndefined()
  expect(toast.success).not.toHaveBeenCalled()
})

it("keeps card receipts but checks both ranges when a card creates an event elsewhere", async () => {
  const { client, button, reads, sent, push } = open([])
  act(() => button("Next week")!.click())
  const result = client.cardWrite({ type: "calendar.create", event: review, dedupe: true })
  const made = { verified: true, activity: "receipt", undo: false }
  push({ ...reads().at(-1)!, type: "calendar", id: sent.at(-1)!.id, calendars: [work], events: [], made })
  expect(await result).toMatchObject({ made })
  expect(button("Hold")).toBeUndefined()
  expect(reads().slice(-2).map(m => m.from)).toEqual([at(0), at(7 * 24)])
})

/** Answers the latest read of today, as the brain does for one that can be added to by hand. */
const today = ({ push, reads }: ReturnType<typeof open>, rows: CalEvent[]) =>
  push({ ...reads().filter(m => m.from === at(0)).at(-1)!, type: "calendar", calendars: [{ ...work, manual: true }], events: rows, incomplete: [] })
const drawnEvent = (title: string, more = {}) => ({ id: "drawn", title, start: new Date(at(16)), end: new Date(at(17)), ...more })
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')
const field = (label: string) => dialog()!.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!
const press = (text: string) => [...dialog()!.querySelectorAll("button")].find(b => b.textContent === text)!
const type = (input: HTMLInputElement, value: string) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value)
  input.dispatchEvent(new Event("input", { bubbles: true }))
})

describe("an event he moves or stretches", () => {
  /** The grid with these events on it. */
  const grid = (events = [review] as CalEvent[]) => {
    const view = open(events)
    act(() => view.client.browseCalendar(at(0), at(7 * 24)))
    view.answer(view.reads().at(-1)!, events)
    return view
  }
  /** Drags Review to these times, and answers the save. */
  const move = async (view: ReturnType<typeof open>, start: number, end: number, reply: "ok" | "error" = "ok", id = review.id) => {
    act(() => provider.props.onEventUpdate({ ...review, id: JSON.stringify([work.id, id]), calendarId: work.id, start: new Date(start), end: new Date(end), isAllDay: false, conference: { url: review.link } }))
    const sent = updates(view).at(-1)!
    await act(async () => view.push(reply === "ok" ? { type: "ok", id: sent.id } as Inbound : { type: "error", id: sent.id, error: "Read only" }))
  }
  const updates = (view: ReturnType<typeof open>) => view.sent.filter(m => m.type === "calendar.update")
  const said = () => vi.mocked(toast).mock.calls.map(([words]) => (words as unknown as { props: { children: string } }).props.children)
  const undo = () => act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true })))
  beforeEach(() => { (toast as unknown as { dismiss: () => void }).dismiss = vi.fn() })

  it("goes back to both of its old times on ⌘Z, with everything else it had", async () => {
    const view = grid()
    await move(view, at(16), at(18))
    expect(said()).toEqual(["“Review” is now 4:00 PM – 6:00 PM"])
    await undo()
    expect(updates(view)).toMatchObject([
      { event: { id: "review", start: at(16), end: at(18) } },
      { event: { id: "review", calendar: work.id, title: "Review", link: review.link, start: review.start, end: review.end } },
    ])
    await undo()
    expect(updates(view)).toHaveLength(2)
  })

  /** Changes the event on the grid to this, and hears it is saved. */
  const edit = async (view: ReturnType<typeof open>, event: CalEvent) => {
    act(() => provider.props.onEventUpdate({ ...event, id: JSON.stringify([work.id, event.id]), calendarId: work.id, start: new Date(event.start), end: new Date(event.end), isAllDay: false, location: event.place, description: event.notes, conference: event.link && { url: event.link } }))
    await act(async () => view.push({ type: "ok", id: updates(view).at(-1)!.id } as Inbound))
  }

  it.each([["before the calendar is read again", false], ["after it is", true]])("keeps the notes and place he changed since on ⌘Z, %s", async (_, read) => {
    const row = { ...review, notes: "Old note", place: "Old place" }
    const view = grid([row])
    const again = (event: CalEvent) => {
      if (!read) return
      const asked = view.reads().length
      act(() => view.client.refreshCalendar())
      for (const one of view.reads().slice(asked)) view.answer(one, [event])
      expect(view.client.state.calendarGrid!.events).toMatchObject([event])
    }
    const moved = { ...row, start: at(16), end: at(17) }
    await edit(view, moved)
    again(moved)
    const changed = { ...moved, notes: "New note", place: "New place" }
    await edit(view, changed)
    again(changed)
    await undo()
    expect(updates(view)).toHaveLength(3)
    expect(updates(view)[2].event).toMatchObject({ start: review.start, end: review.end, notes: "New note", place: "New place", link: review.link })
  })

  it.each(["review", `mac:abc@${review.start}`])("takes back one move at a time when %s is dragged twice before the calendar is read again", async (id) => {
    const view = grid([{ ...review, id }])
    await move(view, at(16), at(17), "ok", id)
    await move(view, at(18), at(19), "ok", id)
    await undo()
    await undo()
    expect(updates(view).map(({ event }) => event.start)).toEqual([at(16), at(18), at(16), review.start])
    // The Mac names an event by when it starts
    if (id !== "review") expect(updates(view).map(({ event }) => event.id)).toEqual([review.start, at(16), at(18), at(16)].map((start) => `mac:abc@${start}`))
  })

  it("finds a Mac event again under the name its new start gave it", async () => {
    const id = `mac:abc@${review.start}`
    const view = grid([{ ...review, id }])
    await move(view, at(16), at(17), "ok", id)
    await undo()
    expect(updates(view)[1].event).toMatchObject({ id: `mac:abc@${at(16)}`, start: review.start, end: review.end })
  })

  it("offers no Undo for a change that was refused, never answered, or left the times alone", async () => {
    const view = grid()
    await move(view, at(16), at(17), "error")
    act(() => provider.props.onEventUpdate({ ...review, id: JSON.stringify([work.id, review.id]), calendarId: work.id, start: new Date(at(16)), end: new Date(at(17)) }))
    await act(async () => vi.advanceTimersByTimeAsync(20_000))
    await move(view, review.start, review.end)
    expect(toast).not.toHaveBeenCalled()
    await undo()
    expect(updates(view)).toHaveLength(3)
  })
})

it("takes an event drawn offline into the New event dialog, and sends it only when he adds it", () => {
  const view = open()
  const { push, client, creates } = view
  expect(provider.props.takeDraft(drawnEvent(""))).toBe(false)
  push({ type: "connection", state: "offline" })
  act(() => void expect(provider.props.takeDraft(drawnEvent(""))).toBe(true))
  expect(field("Event title and time").value).toBe("")
  expect(field("Time").value).toBe("16:00")
  type(field("Event title and time"), "Dentist")
  expect(dialog()!.textContent).toContain("Offline. Reconnect to add an event.")
  expect(press("Add event").disabled).toBe(true)
  push({ type: "connection", state: "online" })
  act(() => client.loadCalendar(at(0), at(24)))
  today(view, [review])
  expect(creates()).toEqual([])
  act(() => press("Add event").click())
  expect(creates()).toMatchObject([{ event: { title: "Dentist", calendar: work.id, start: at(16), end: at(17) } }])
  expect(field("Event title and time").value).toBe("Dentist")
})

it("keeps the Mac's own calendar on the grid offline, which it can write", () => {
  const { push } = open()
  push({ type: "connection", state: "offline" })
  expect(provider.props.takeDraft(drawnEvent("", { calendarId: "mac:home" }))).toBe(false)
})

it("can't add an unsaved event to an account he removed", () => {
  const view = open()
  const { push, client, sent, reads, creates } = view
  act(() => client.loadApps())
  const loaded = sent.filter(m => m.type === "apps.list").at(-1)!
  push({ type: "connection", state: "offline" })
  act(() => void provider.props.takeDraft(drawnEvent("Dentist")))
  push({ type: "apps", id: "id" in loaded ? loaded.id : undefined, apps: [], removals: [{ slug: "googlecalendar", key: "studio" }] } as Inbound)
  push({ type: "connection", state: "online" })
  act(() => client.loadCalendar(at(0), at(24)))
  push({ ...reads().filter(m => m.from === at(0)).at(-1)!, type: "calendar", calendars: [], events: [], incomplete: [] })
  expect(field("Event title and time").value).toBe("Dentist")
  expect(press("Add event").disabled).toBe(true)
  act(() => press("Add event").click())
  expect(creates()).toEqual([])
})

it("drops an unsaved event when he signs out", () => {
  const { push } = open()
  push({ type: "connection", state: "offline" })
  act(() => void provider.props.takeDraft(drawnEvent("Dentist")))
  expect(dialog()).not.toBeNull()
  push({ type: "snapshot.clear" })
  expect(dialog()).toBeNull()
})

it("adds an all-day event drawn offline as all day", () => {
  const view = open()
  const { push, client, creates } = view
  push({ type: "connection", state: "offline" })
  act(() => void provider.props.takeDraft(drawnEvent("", { start: new Date(at(0)), end: new Date(at(24)), isAllDay: true })))
  expect(dialog()!.querySelector('[aria-label="Time"]')).toBeNull()
  type(field("Event title and time"), "Away")
  push({ type: "connection", state: "online" })
  act(() => client.loadCalendar(at(0), at(24)))
  today(view, [])
  act(() => press("Add event").click())
  expect(creates()).toMatchObject([{ event: { title: "Away", all_day: true, start: at(0), end: at(24) } }])
})
