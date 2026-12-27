// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { toast } from "sonner"
import { RemyClient } from "@/bridge/client"
import type { CalEvent, Inbound, Outbound } from "@/bridge/types"
import type { DetailedCalendarEvent } from "@/components/calendar-types"
import { CalendarRail } from "@/components/calendar-rail"
import { NextEvent, useNextEvent } from "@/components/next-up"
import { isDeclinedByViewer } from "@/lib/event-utils"
import { RemyProvider } from "@/state"
import { CalendarView } from "./calendar"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() }) }))
// The rolling figure needs a real browser, and would arrive partway through a test.
vi.mock("@number-flow/react", () => ({ default: ({ value }: { value: number }) => value }))
const provider = vi.hoisted(() => ({ details: {} as { requestDelete: (id: string) => void }, props: {} as { events: DetailedCalendarEvent[]; takeDraft: (e: object) => boolean; onEventCreate: (e: object) => void; onEventUpdate: (e: object) => void } }))
vi.mock("@/components/calendar-provider", async (load) => ({
  ...await load<typeof import("@/components/calendar-provider")>(),
  CalendarProvider: (props: typeof provider.props & { children: { props: { value: typeof provider.details } }; onVisibleRangeChange: (range: { start: Date; end: Date }) => void }) =>
    (provider.props = props) && (provider.details = props.children.props.value) && <button onClick={() => props.onVisibleRangeChange({ start: new Date(at(7 * 24)), end: new Date(at(14 * 24)) })}>Next week: {props.events.map(e => e.title).join(", ")}</button>,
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
  const { button, creates, push, reads } = open([])
  expect(button("Hold")!.title).toBe("Adds Focus to Studio")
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
it("loads the week again when the Brain finds the days it had saved were behind", () => {
  const { client, el, push, reads, answer } = open([])
  act(() => client.browseCalendar(at(-24), at(144)))
  answer(reads().at(-1)!, [])
  act(() => client.refreshCalendar())
  const [check, week] = reads().slice(-2)
  answer(week, [])
  const before = reads().length
  push({ ...check, type: "calendar", calendars: [work], events: [review], incomplete: [], behind: true })
  expect(reads()).toHaveLength(before + 1)
  expect(reads().at(-1)).toMatchObject({ from: at(-24), to: at(144) })
  answer(reads().at(-1)!, [review])
  expect(client.state.calendarGrid?.events).toEqual([review])
  expect(client.state.calendar?.conflicting).toBe(false)
  expect(el.textContent).toContain("Next week: Review")
  expect(reads()).toHaveLength(before + 1)
})

it("loads the week again when today's check differs from it, though the Brain no longer had the week saved", () => {
  const { client, el, reads, answer } = open([])
  act(() => client.browseCalendar(at(-24), at(144)))
  const later = { ...review, id: "later", start: at(100), end: at(101) }
  answer(reads().at(-1)!, [later])
  const until = (count: number) => { for (let i = 0; i < 1000 && reads().length < count; i++) act(() => vi.advanceTimersByTime(1000)) }
  for (const today of [[review], [{ ...review, title: "Moved review", end: at(16) }], []]) {
    const before = reads().length
    until(before + 1)
    answer(reads().at(-1)!, today)
    expect(reads()).toHaveLength(before + 2)
    expect(reads().at(-1)).toMatchObject({ from: at(-24), to: at(144) })
    answer(reads().at(-1)!, [...today, later])
    expect(client.state.calendarGrid?.events).toEqual([...today, later])
    expect(client.state.calendar?.conflicting).toBe(false)
    expect(el.textContent).toContain("Next week: " + [...today, later].map(e => e.title).join(", "))
    expect(reads()).toHaveLength(before + 2)
  }
  // The same day again, and one cut short, leave the week alone
  const before = reads().length
  until(before + 1)
  answer(reads().at(-1)!, [])
  expect(reads()).toHaveLength(before + 1)
})

it("doesn't load a year again at every check when its answer never reaches today, only when today changes", () => {
  const { client, reads, answer } = open([review])
  act(() => client.browseCalendar(at(-200 * 24), at(165 * 24)))
  answer(reads().at(-1)!, [])
  const checked = (today: CalEvent[]) => {
    const before = reads().length
    for (let i = 0; i < 1000 && reads().length === before; i++) act(() => vi.advanceTimersByTime(1000))
    answer(reads().at(-1)!, today)
    const again = reads().length - before - 1
    if (again) answer(reads().at(-1)!, [])
    return again
  }
  const moved = { ...review, title: "Moved review" }
  expect([[review], [review], [review], [moved], [moved]].map(checked)).toEqual([1, 0, 0, 1, 0])
})

it("reads the week once more at most when its answer and today's keep disagreeing", () => {
  const { client, push, reads, answer } = open([])
  act(() => client.browseCalendar(at(-24), at(144)))
  answer(reads().at(-1)!, [review])
  const before = reads().length
  push({ ...reads().at(-1)!, type: "calendar", calendars: [work], events: [], incomplete: [], behind: true })
  expect(reads()).toHaveLength(before)
  expect(client.state.calendar?.conflicting).toBe(true)
})

it("checks today again after fifteen minutes in sight, and changes nothing on screen until it answers", () => {
  const { el, push, reads, answer } = open([review])
  const next = el.querySelector('[aria-label="Next"]')!
  const before = reads().length
  act(() => vi.advanceTimersByTime(14 * 60_000))
  expect(reads()).toHaveLength(before)
  const until = (count: number) => { for (let i = 0; i < 75 && reads().length < count; i++) act(() => vi.advanceTimersByTime(1000)) }
  until(before + 1)
  expect(reads()).toHaveLength(before + 1)
  expect(next.textContent).toContain("Review")
  // One that fails says nothing, and the next is a quarter of an hour later
  push({ type: "error", id: reads().at(-1)!.id, error: "Couldn't check." })
  expect(next.textContent).toContain("Review")
  act(() => vi.advanceTimersByTime(14 * 60_000))
  expect(reads()).toHaveLength(before + 1)
  until(before + 2)
  expect(reads()).toHaveLength(before + 2)
  const check = reads().at(-1)!
  push({ ...check, type: "calendar", part: "mac", calendars: [], events: [] })
  expect(next.querySelector('[data-slot="skeleton"]')).toBeNull()
  push({ ...check, type: "calendar", part: "brain", calendars: [work], events: [{ ...review, title: "Moved review" }], incomplete: [] })
  expect(next.textContent).toContain("Moved review")
  const hidden = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden")
  act(() => vi.advanceTimersByTime(60 * 60_000))
  expect(reads()).toHaveLength(before + 2)
  hidden.mockReturnValue("visible")
  act(() => { window.dispatchEvent(new Event("focus")) })
  expect(reads()).toHaveLength(before + 3)
  hidden.mockRestore()
  answer(reads().at(-1)!, [])
})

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

  it("won't move a saved preview again before its source answers or if it comes back read-only", async () => {
    const view = grid()
    await move(view, at(180), at(181))
    act(() => view.button("Next week")!.click())
    const drag = () => act(() => provider.props.onEventUpdate({ ...provider.props.events[0], start: new Date(at(182)), end: new Date(at(183)) }))
    drag()
    expect(updates(view)).toHaveLength(1)
    expect(provider.props.events.map(e => e.start.getTime())).toEqual([at(180)])
    view.push({ ...view.reads().at(-1)!, type: "calendar", calendars: [{ ...work, writable: false }], events: [updates(view)[0].event] })
    drag()
    expect(updates(view)).toHaveLength(1)
    expect(provider.props.events.map(e => e.start.getTime())).toEqual([at(180)])
    expect(toast).toHaveBeenLastCalledWith("This calendar is read-only.")
  })

  it.each([false, true])("holds only the moved preview alongside a confirmed meeting (Home first: %s)", first => {
    const view = open()
    const { client, reads, push, answer } = view
    act(() => client.browseCalendar(at(0), at(168)))
    push({ type: "error", id: reads().at(-1)!.id, error: "Not available" })
    act(() => { client.edits.saved(review, { start: at(180), end: at(181) }); client.refreshCalendar() })
    const today = reads().at(-2)!
    const meeting = { ...review, id: "brief", title: "Brief", start: at(32), end: at(33) }
    if (first) answer(today, [meeting])
    act(() => client.browseCalendar(at(0), at(336)))
    const month = reads().at(-1)!
    if (!first) answer(today, [meeting])
    push({ type: "error", id: month.id, error: "Not available" })
    const row = (title: string) => provider.props.events.find(e => e.title === title)!
    const remove = vi.spyOn(client.deletes, "remove").mockResolvedValue(undefined)
    const details = provider.details as unknown as { refreshing: (id: string) => boolean }
    expect(details.refreshing(row("Review").id)).toBe(true)
    expect(details.refreshing(row("Brief").id)).toBe(false)
    for (const title of ["Review", "Brief"]) {
      act(() => provider.details.requestDelete(row(title).id))
      act(() => provider.props.onEventUpdate({ ...row(title), start: new Date(at(34)), end: new Date(at(35)) }))
    }
    expect(remove.mock.calls.map(([event]) => event.id)).toEqual([meeting.id])
    expect(updates(view).map(m => m.event.id)).toEqual([meeting.id])
  })

  it.each([false, true])("keeps only the moved preview when the Month source is cut short (expired: %s)", expired => {
    const view = open()
    const { client, reads, push } = view
    act(() => client.browseCalendar(at(0), at(168)))
    push({ type: "error", id: reads().at(-1)!.id, error: "Not available" })
    act(() => { client.edits.saved(review, { start: at(180), end: at(181) }); client.refreshCalendar() })
    const today = reads().at(-2)!
    act(() => client.browseCalendar(at(0), at(336), false, true))
    const month = reads().at(-1)!
    const brief = { ...review, id: "brief", title: "Brief", start: at(32), end: at(33) }
    push({ ...today, type: "calendar", calendars: [{ ...work }], events: [brief] })
    expect(provider.props.events.map(e => e.title)).toEqual(["Review", "Brief"])
    if (expired) {
      act(() => client.grid.expireBorrowed("brain"))
      expect(provider.props.events.map(e => e.title)).toEqual(["Review"])
    }
    push({ ...month, type: "calendar", calendars: [], events: [], incomplete: ["Google Calendar"],
      checks: [{ slug: work.source, status: "partial", checked_at: Date.now() }] })
    expect(provider.props.events.map(e => e.title)).toEqual(["Review"])
    const [row] = provider.props.events
    act(() => provider.props.onEventUpdate({ ...row, start: new Date(at(182)), end: new Date(at(183)) }))
    expect(updates(view)).toEqual([])
    act(() => provider.details.requestDelete(row.id))
    expect(toast).toHaveBeenLastCalledWith("Remy is still refreshing this. Try again in a moment.", { id: "stale-held" })
    act(() => client.browseCalendar(at(168), at(336)))
    expect(provider.props.events.map(e => e.title)).toEqual(["Review"])
  })

  it.each(["month", "home"])("rejects an older grid confirmation after a newer %s absence", absent => {
    const view = open()
    const { client, reads, push } = view
    act(() => client.browseCalendar(at(0), at(336)))
    push({ type: "error", id: reads().at(-1)!.id, error: "Not available" })
    const moved = { ...review, start: at(32), end: at(33) }
    act(() => { client.edits.saved(review, moved); client.refreshCalendar() })
    const [today, month] = reads().slice(-2)
    const check = { slug: work.source, status: "ok" as const, checked_at: Date.now() }
    const older = { ...check, checked_at: check.checked_at - 1000 }
    push({ ...(absent === "month" ? month : today), type: "calendar", part: "brain", calendars: [work], events: [], checks: [check] })
    act(() => client.browseCalendar(at(0), at(168)))
    const week = reads().at(-1)!
    if (absent === "month") push({ ...today, type: "calendar", calendars: [work], events: [moved], checks: [older] })
    push({ ...week, type: "calendar", part: "brain", calendars: [work], events: [moved], checks: [older] })
    expect(provider.props.events).toEqual([])
    push({ type: "error", id: week.id, error: "Not available" })
    expect(provider.props.events).toEqual([])
    act(() => provider.props.onEventUpdate({ ...moved, id: JSON.stringify([work.id, moved.id]), start: new Date(at(34)), end: new Date(at(35)) }))
    expect(updates(view)).toEqual([])
  })

  it.each([false, true])("never restores the original writable row when Home is dropped (partial: %s)", partial => {
    const view = open()
    const { client, reads, push } = view
    act(() => client.browseCalendar(at(0), at(168)))
    push({ type: "error", id: reads().at(-1)!.id, error: "Not available" })
    const moved = { ...review, start: at(32), end: at(33) }
    act(() => { client.edits.saved(review, moved); client.refreshCalendar() })
    const [today, week] = reads().slice(-2)
    push({ ...today, type: "calendar", calendars: [{ ...work, writable: false }], events: [{ ...moved, notes: "Updated" }], age: 3_599_000 })
    push({ type: "error", id: week.id, error: "Not available" })
    expect(provider.props.events).toMatchObject([{ description: "Updated" }])
    const [row] = provider.props.events
    if (partial) {
      act(() => client.browseCalendar(at(0), at(336), false, true))
      push({ ...reads().at(-1)!, type: "calendar", calendars: [], events: [], incomplete: ["Google Calendar"] })
    } else act(() => { vi.advanceTimersByTime(1000) })
    expect(provider.props.events).toEqual([])
    act(() => provider.props.onEventUpdate({ ...row, start: new Date(at(34)), end: new Date(at(35)) }))
    expect(updates(view)).toEqual([])
  })

  it.each(["home", "grid"])("allows a Google move confirmed by %s while Outlook is partial", source => {
    const view = open()
    const { client, reads, push } = view
    act(() => client.browseCalendar(at(0), at(168)))
    push({ type: "error", id: reads().at(-1)!.id, error: "Not available" })
    const hour = source === "home" ? 32 : 180
    const moved = { ...review, start: at(hour), end: at(hour + 1) }
    act(() => { client.edits.saved(review, moved); client.refreshCalendar() })
    const today = reads().at(-2)!
    act(() => client.browseCalendar(at(0), at(336), false, true))
    const details = () => provider.details as unknown as { refreshing: (id: string) => boolean }
    expect(details().refreshing(provider.props.events[0].id)).toBe(true)
    const read = source === "home" ? today : reads().at(-1)!
    push({ ...read, type: "calendar", calendars: [{ ...work }], events: [{ ...moved, notes: "Updated" }], incomplete: ["Outlook"],
      checks: [{ slug: work.source, status: "ok", checked_at: Date.now() }, { slug: "outlook", status: "partial", checked_at: Date.now() }] })
    expect(provider.props.events).toMatchObject([{ description: "Updated" }])
    const [row] = provider.props.events
    expect(details().refreshing(row.id)).toBe(false)
    const remove = vi.spyOn(client.deletes, "remove").mockResolvedValue(undefined)
    act(() => provider.details.requestDelete(row.id))
    expect(remove).toHaveBeenCalledTimes(1)
    act(() => provider.props.onEventUpdate({ ...row, start: new Date(at(34)), end: new Date(at(35)) }))
    expect(updates(view).map(m => m.event.id)).toEqual([review.id])
  })

  it("keeps the confirmed occurrence visible when an older grid answer agrees", () => {
    const view = grid()
    const { client, reads, push } = view
    const moved = { ...review, start: at(32), end: at(33) }
    act(() => { client.edits.saved(review, moved); client.refreshCalendar() })
    const [today, week] = reads().slice(-2)
    const check = { slug: work.source, status: "ok" as const, checked_at: Date.now() }
    push({ ...today, type: "calendar", calendars: [work], events: [moved], checks: [check] })
    push({ ...week, type: "calendar", calendars: [work], events: [{ ...moved }], checks: [{ ...check, checked_at: check.checked_at - 1000 }] })
    expect(provider.props.events.map(e => e.start.getTime())).toEqual([moved.start])
    act(() => provider.props.onEventUpdate({ ...provider.props.events[0], start: new Date(at(34)), end: new Date(at(35)) }))
    expect(updates(view).map(m => m.event.id)).toEqual([review.id])
  })

  it.each([true, false])("uses the newer confirmation for drag and Undo when the old week agrees on time (writable: %s)", async writable => {
    const view = grid()
    const { client, reads, push } = view
    await move(view, at(32), at(33))
    act(() => client.refreshCalendar())
    const [today, week] = reads().slice(-2)
    const event = { ...review, start: at(32), end: at(33) }
    const check = { slug: work.source, status: "ok" as const, checked_at: Date.now() }
    push({ ...today, type: "calendar", calendars: [{ ...work, writable }], events: [{ ...event, notes: "Updated" }], checks: [check] })
    push({ ...week, type: "calendar", calendars: [{ ...work, writable: !writable }], events: [{ ...event, notes: "Stale" }],
      checks: [{ ...check, checked_at: check.checked_at - 1000 }] })
    expect(provider.props.events).toMatchObject([{ description: "Updated" }])
    expect(client.shown.calendarGrid?.calendars).toMatchObject([{ writable }])
    if (!writable) {
      const [row] = provider.props.events
      act(() => provider.props.onEventUpdate({ ...row, start: new Date(at(34)), end: new Date(at(35)) }))
      expect(toast).toHaveBeenLastCalledWith("This calendar is read-only.")
      const remove = vi.spyOn(client.deletes, "remove").mockResolvedValue(undefined)
      act(() => provider.details.requestDelete(row.id))
      expect(remove).not.toHaveBeenCalled()
    }
    await undo()
    expect(updates(view)).toHaveLength(writable ? 2 : 1)
    if (writable) expect(updates(view)[1].event).toMatchObject({ start: review.start, end: review.end, notes: "Updated" })
  })

  it("doesn't add a rejected move back from a loaded week during a partial merge", () => {
    const view = grid()
    const { client, reads, push } = view
    const moved = { ...review, start: at(32), end: at(33) }
    act(() => { client.edits.saved(review, moved); client.refreshCalendar() })
    const today = reads().at(-2)!
    act(() => client.browseCalendar(at(0), at(168), true, true))
    const week = reads().at(-1)!
    const [row] = provider.props.events
    push({ ...today, type: "calendar", calendars: [work], events: [],
      checks: [{ slug: work.source, status: "ok", checked_at: Date.now() }] })
    expect(provider.props.events).toEqual([])
    push({ ...week, type: "calendar", calendars: [work], events: [moved], incomplete: ["Google Calendar"],
      checks: [{ slug: work.source, status: "partial", checked_at: Date.now() - 1000 }] })
    expect(provider.props.events).toEqual([])
    act(() => provider.props.onEventUpdate({ ...row, start: new Date(at(34)), end: new Date(at(35)) }))
    expect(updates(view)).toEqual([])
  })

  it("releases only the confirmed move on a loaded calendar after a wider read fails", () => {
    const other = { ...review, id: "other", title: "Other", start: at(36), end: at(37) }
    const view = grid([review, other])
    const { client, reads, push } = view
    const moved = { ...review, start: at(32), end: at(33), notes: "Updated" }
    act(() => {
      client.edits.saved(review, { start: moved.start, end: moved.end })
      client.edits.saved(other, { start: at(180), end: at(181) })
      client.refreshCalendar()
    })
    const today = reads().at(-2)!
    act(() => client.browseCalendar(at(0), at(336), false, true))
    const month = reads().at(-1)!
    push({ ...today, type: "calendar", calendars: [{ ...work }], events: [moved], incomplete: ["Outlook"],
      checks: [{ slug: work.source, status: "ok", checked_at: Date.now() }, { slug: "outlook", status: "partial", checked_at: Date.now() }] })
    push({ type: "error", id: month.id, error: "Not available" })
    expect(provider.props.events).toMatchObject([{ title: "Review", description: "Updated" }, { title: "Other" }])
    const remove = vi.spyOn(client.deletes, "remove").mockResolvedValue(undefined)
    for (const row of [...provider.props.events].reverse()) {
      act(() => provider.details.requestDelete(row.id))
      act(() => provider.props.onEventUpdate({ ...row, start: new Date(at(34)), end: new Date(at(35)) }))
    }
    expect(remove.mock.calls.map(([event]) => event.id)).toEqual([review.id])
    expect(updates(view).map(m => m.event.id)).toEqual([review.id])
  })

  it.each([
    { first: "Home", omitted: "week" }, { first: "week", omitted: "week" },
    { first: "Home", omitted: "Home" }, { first: "week", omitted: "Home" },
  ])("orders move details and calendar access separately when $omitted omits Review ($first first)", async ({ first, omitted }) => {
    const other = { ...review, id: "other", title: "Other", start: at(36), end: at(37) }
    const view = grid([review, other])
    const { client, reads, push } = view
    await move(view, at(32), at(33))
    const moved = { ...review, start: at(32), end: at(33) }
    if (omitted === "Home") {
      act(() => client.refreshCalendar())
      push({ ...reads().at(-2)!, type: "calendar", calendars: [work], events: [{ ...moved, notes: "Initial" }, other],
        checks: [{ slug: work.source, status: "ok", checked_at: Date.now() }] })
      vi.setSystemTime(Date.now() + 15 * 60_000)
    }
    act(() => client.refreshCalendar())
    const [today, week] = reads().slice(-2)
    const home = () => push({ ...today, type: "calendar", calendars: [{ ...work, writable: false }],
      events: omitted === "Home" ? [other] : [{ ...moved, notes: "Home" }, other], incomplete: ["Google Calendar"],
      checks: [{ slug: work.source, status: "partial", checked_at: Date.now() }] })
    const cached = () => push({ ...week, type: "calendar", calendars: [work], age: 60_000,
      events: omitted === "week" ? [other] : [{ ...moved, notes: "Week" }, other],
      checks: [{ slug: work.source, status: "partial", checked_at: Date.now() - 60_000 }] })
    if (first === "Home") home()
    cached()
    if (first === "week") home()
    expect(provider.props.events.map(e => e.title).sort()).toEqual(["Other", "Review"])
    expect(provider.props.events.find(e => e.title === "Review")?.description).toBe(omitted === "Home" ? "Week" : "Home")
    expect(client.shown.calendarGrid?.calendars).toMatchObject([{ writable: false }])
    const remove = vi.spyOn(client.deletes, "remove").mockResolvedValue(undefined)
    for (const row of provider.props.events) {
      act(() => provider.props.onEventUpdate({ ...row, start: new Date(at(34)), end: new Date(at(35)) }))
      act(() => provider.details.requestDelete(row.id))
    }
    await undo()
    expect(updates(view)).toHaveLength(1)
    expect(remove).not.toHaveBeenCalled()
    vi.setSystemTime(Date.now() + 1000)
    act(() => client.refreshCalendar())
    push({ ...reads().at(-2)!, type: "calendar", calendars: [work], events: [moved, other],
      checks: [{ slug: work.source, status: "ok", checked_at: Date.now() }] })
    const row = provider.props.events.find(e => e.title === "Review")!
    act(() => provider.props.onEventUpdate({ ...row, start: new Date(at(34)), end: new Date(at(35)) }))
    expect(updates(view)).toHaveLength(2)
  })

  it.each([true, false])("shows a fresh Home move after its preview expires and the wider read fails (Home first: %s)", first => {
    const view = grid()
    const { client, reads, push } = view
    const moved = { ...review, start: at(32), end: at(33), notes: "Updated" }
    act(() => client.edits.saved(review, { start: moved.start, end: moved.end }))
    vi.setSystemTime(Date.now() + 6 * 60_000)
    act(() => client.refreshCalendar())
    const today = reads().at(-2)!
    const home = () => push({ ...today, type: "calendar", calendars: [work], events: [moved],
      checks: [{ slug: work.source, status: "ok", checked_at: Date.now() }] })
    if (first) home()
    act(() => client.browseCalendar(at(0), at(336), false, true))
    const month = reads().at(-1)!
    if (!first) {
      expect(provider.props.events).toEqual([])
      home()
    }
    expect(provider.props.events).toMatchObject([{ title: "Review", description: "Updated" }])
    push({ type: "error", id: month.id, error: "Not available" })
    expect(provider.props.events).toMatchObject([{ title: "Review", description: "Updated" }])
    const [row] = provider.props.events
    act(() => provider.props.onEventUpdate({ ...row, start: new Date(at(34)), end: new Date(at(35)) }))
    expect(updates(view).map(m => m.event.id)).toEqual([review.id])
  })

  it.each([
    { loaded: false, wider: false, reply: "fresh" },
    { loaded: false, wider: true, reply: "fresh" },
    { loaded: true, wider: true, reply: "fresh" },
    { loaded: false, wider: false, reply: "missing" },
    { loaded: true, wider: true, reply: "older" },
  ])("reconciles a move after a split partial read without keeping the row (loaded: $loaded, wider: $wider, Home: $reply)", async ({ loaded, wider, reply }) => {
    const source = { ...work, connection_key: "studio" }
    const other = { ...review, id: "other", title: "Other", start: at(36), end: at(37) }
    const view = open([review, other])
    const { client, reads, push } = view
    act(() => client.refreshCalendar())
    push({ ...reads().at(-1)!, type: "calendar", calendars: [source], events: [review, other] })
    act(() => client.browseCalendar(at(0), at(168)))
    const first = reads().at(-1)!
    if (loaded) push({ ...first, type: "calendar", calendars: [source], events: [review, other] })
    else push({ type: "error", id: first.id, error: "Not available" })
    await move(view, at(32), at(33))
    const moved = { ...review, start: at(32), end: at(33), notes: "From Home" }
    if (wider) vi.setSystemTime(Date.now() + 6 * 60_000)
    act(() => client.refreshCalendar())
    const today = reads().at(-2)!
    if (wider) {
      act(() => client.browseCalendar(at(0), at(336)))
      expect(provider.props.events.some(e => e.title === "Review")).toBe(false)
    }
    const days = reads().at(-1)!
    const check = { slug: source.source, key: source.connection_key, checked_at: Date.now() - 1000 }
    push({ ...days, type: "calendar", part: "mac", calendars: [], events: [] })
    push({ ...days, type: "calendar", part: "brain", calendars: [{ ...source, writable: reply !== "older" }], events: [other],
      checks: [{ ...check, status: "partial" }] })
    expect(provider.props.events.map(e => e.title)).toEqual(["Other"])
    push({ ...today, type: "calendar", part: "mac", calendars: [], events: [] })
    push({ ...today, type: "calendar", part: "brain", calendars: [{ ...source, writable: reply === "older" }],
      events: reply === "missing" ? [other] : [moved, other], incomplete: reply === "missing" ? [] : ["Google Calendar"],
      checks: [{ ...check, status: reply === "missing" ? "ok" : "partial", checked_at: Date.now() - (reply === "older" ? 2000 : 0) }] })
    act(() => client.browseCalendar(days.from, days.to, true))
    push({ type: "error", id: reads().at(-1)!.id, error: "Not available" })
    const rows = provider.props.events
    expect(rows.map(e => e.title).sort()).toEqual(reply === "missing" ? ["Other"] : ["Other", "Review"])
    if (reply !== "missing") expect(rows.find(e => e.title === "Review")?.description).toBe("From Home")
    expect(client.shown.calendarGrid?.calendars).toMatchObject([{ writable: false }])
    const remove = vi.spyOn(client.deletes, "remove").mockResolvedValue(undefined)
    for (const row of rows) {
      act(() => provider.props.onEventUpdate({ ...row, start: new Date(at(34)), end: new Date(at(35)) }))
      act(() => provider.details.requestDelete(row.id))
    }
    await undo()
    expect(updates(view)).toHaveLength(1)
    expect(remove).not.toHaveBeenCalled()
  })

  it.each([true, false])("reconciles a borrowed move after a partial week and retry failure (quiet: %s)", async quiet => {
    const source = { ...work, connection_key: "studio" }
    const other = { ...review, id: "other", title: "Other", start: at(36), end: at(37) }
    const view = open([review, other])
    const { client, reads, push } = view
    act(() => client.refreshCalendar())
    push({ ...reads().at(-1)!, type: "calendar", calendars: [source], events: [review, other] })
    act(() => client.browseCalendar(at(0), at(168)))
    const fail = () => push({ type: "error", id: reads().at(-1)!.id, error: "Not available" })
    fail()
    await move(view, at(32), at(33))
    act(() => client.refreshCalendar())
    const partial = { slug: source.source, key: source.connection_key, status: "partial" as const }
    let home = reads().at(-2)!
    if (quiet) {
      push({ ...home, type: "calendar", calendars: [source], events: [other], incomplete: ["Google Calendar"],
        checks: [{ ...partial, checked_at: Date.now() }] })
      fail()
      act(() => { vi.advanceTimersByTime(15 * 60_000) })
      const check = reads().at(-1)!
      expect(check).toMatchObject({ check_today: true, also: { from: at(0), to: at(168) } })
      expect(check.id).not.toBe(home.id)
      expect(client.state.calendar?.loading).toBe(false)
      home = check
      act(() => client.browseCalendar(at(0), at(336)))
    }
    const days = reads().at(-1)!
    push({ ...days, type: "calendar", part: "mac", calendars: [], events: [] })
    push({ ...days, type: "calendar", part: "brain", calendars: [source], events: [other],
      checks: [{ ...partial, checked_at: Date.now() - 1000 }] })
    expect(provider.props.events.map(e => e.title)).toEqual(["Other"])
    const restored = { ...review, start: at(32), end: at(33), notes: "Restored" }
    push({ ...home, type: "calendar", calendars: [{ ...source, writable: !quiet }], events: [restored, other],
      incomplete: ["Google Calendar"], checks: [{ ...partial, checked_at: Date.now() }] })
    expect(client.state.calendar?.events.find(e => e.id === review.id)?.notes).toBe("Restored")
    act(() => client.browseCalendar(days.from, days.to, true))
    fail()
    expect(provider.props.events.find(e => e.title === "Review")?.description).toBe("Restored")
    expect(client.shown.calendarGrid?.calendars).toMatchObject([{ writable: !quiet }])
    const remove = vi.spyOn(client.deletes, "remove").mockResolvedValue(undefined)
    if (quiet) {
      for (const row of provider.props.events) {
        act(() => provider.props.onEventUpdate({ ...row, start: new Date(at(34)), end: new Date(at(35)) }))
        act(() => provider.details.requestDelete(row.id))
      }
      await undo()
    } else {
      const row = client.shown.calendarGrid!.events.find(e => e.id === review.id)!
      act(() => client.edits.saved(row, { start: at(180), end: at(181) }))
      act(() => client.browseCalendar(at(168), at(336)))
      fail()
      expect(provider.props.events).toMatchObject([{ description: "Restored", start: new Date(at(180)) }])
      const [preview] = provider.props.events
      act(() => provider.props.onEventUpdate({ ...preview, start: new Date(at(182)), end: new Date(at(183)) }))
      act(() => provider.details.requestDelete(preview.id))
    }
    expect(updates(view)).toHaveLength(1)
    expect(remove).not.toHaveBeenCalled()
  })

  it.each([true, false])("expires only unanswered moves when reopening a week after a partial read (confirmed: %s)", async confirmed => {
    const source = { ...work, connection_key: "studio" }
    const view = open()
    const { client, reads, push } = view
    act(() => client.browseCalendar(at(0), at(168)))
    push({ ...reads().at(-1)!, type: "calendar", calendars: [source], events: [review] })
    await move(view, at(180), at(181))
    act(() => client.browseCalendar(at(168), at(336)))
    const days = reads().at(-1)!
    const moved = { ...review, start: at(180), end: at(181) }
    push({ ...days, type: "calendar", part: "mac", calendars: [], events: [] })
    push({ ...days, type: "calendar", part: "brain", calendars: [source], events: confirmed ? [moved] : [],
      checks: [{ slug: source.source, key: source.connection_key, status: "partial", checked_at: Date.now() }] })
    expect(provider.props.events.map(e => e.title)).toEqual(["Review"])
    act(() => client.browseCalendar(at(0), at(168)))
    vi.setSystemTime(Date.now() + 6 * 60_000)
    act(() => client.browseCalendar(at(168), at(336)))
    push({ type: "error", id: reads().at(-1)!.id, error: "Not available" })
    expect(provider.props.events.map(e => e.title)).toEqual(confirmed ? ["Review"] : [])
  })

  it.each(["borrowed", "loaded", "replaced", "reset", "confirmed", "failed check"])("guards a move saved after paging to its empty week (%s)", async mode => {
    const view = open()
    const { client, push, reads, sent } = view
    const source = { ...work, connection_key: "studio" }
    const fail = () => push({ type: "error", id: reads().at(-1)!.id, error: "Not available" })
    push({ type: "features", types: ["event.edit"] })
    act(() => client.refreshCalendar())
    push({ ...reads().at(-1)!, type: "calendar", calendars: [source], events: [review] })
    act(() => client.browseCalendar(at(0), at(168)))
    if (mode === "loaded") push({ ...reads().at(-1)!, type: "calendar", calendars: [source], events: [review] })
    else fail()
    const details = provider.details as unknown as { edit: (id: string) => () => void }
    act(() => details.edit(provider.props.events[0].id)())
    const opened = sent.find(m => m.type === "event.open")!
    await act(async () => push({ type: "event.opened", id: opened.id, event: review.id,
      details: { title: review.title, start: review.start, end: review.end, can: "change", guests: [] } }))
    type(field("Start date"), "2026-12-22")
    await act(async () => press("Save").click())
    const write = sent.find(m => m.type === "event.save")!
    expect(write).toMatchObject({ event: review.id, change: { start: at(182, 23), end: at(183) } })
    act(() => press("Close").click())
    expect(dialog()).toBeNull()
    act(() => view.button("Next week")!.click())
    expect(provider.props.events).toEqual([])
    if (mode === "replaced") push({ ...reads().at(-1)!, type: "calendar", calendars: [{ ...source, connection_key: "replacement" }], events: [] })
    if (mode === "reset") push({ type: "snapshot.clear" })
    await act(async () => push({ type: "event.saved", id: write.id, event: review.id, said: "Moved" }))
    if (mode === "replaced" || mode === "reset") {
      expect(provider.props.events).toEqual([])
      act(() => client.browseCalendar(at(0), at(168)))
      act(() => client.browseCalendar(at(168), at(336)))
      expect(provider.props.events).toEqual([])
      return
    }
    const remove = vi.spyOn(client.deletes, "remove").mockResolvedValue(undefined)
    const held = () => {
      expect(provider.props.events).toMatchObject([{ title: "Review", start: new Date(at(182, 23)), end: new Date(at(183)) }])
      const [row] = provider.props.events
      act(() => provider.props.onEventUpdate({ ...row, start: new Date(at(184)), end: new Date(at(185)) }))
      act(() => provider.details.requestDelete(row.id))
      expect(updates(view)).toEqual([])
      expect(remove).not.toHaveBeenCalled()
      expect(toast).toHaveBeenLastCalledWith("Remy is still refreshing this. Try again in a moment.", { id: "stale-held" })
    }
    held()
    if (mode === "confirmed" || mode === "failed check") {
      const moved = { ...review, start: at(182, 23), end: at(183), notes: "From Studio" }
      const reopen = () => {
        act(() => client.browseCalendar(at(0), at(168)))
        fail()
        act(() => client.browseCalendar(at(168), at(336)))
        fail()
      }
      const check = { slug: source.source, key: source.connection_key, checked_at: Date.now() }
      const days = reads().at(-1)!
      if (mode === "failed check") {
        push({ ...days, type: "calendar", part: "mac", calendars: [], events: [] })
        push({ ...days, type: "calendar", part: "brain", calendars: [source], events: [], checks: [{ ...check, status: "failed" }] })
        held()
        reopen()
        held()
        act(() => client.browseCalendar(at(168), at(336), true))
      }
      const read = reads().at(-1)!
      push({ ...read, type: "calendar", part: "brain", calendars: [source], events: [moved], checks: [{ ...check, status: "ok" }] })
      expect(provider.props.events).toMatchObject([{ title: "Review", description: "From Studio" }])
      reopen()
      push({ ...read, type: "calendar", part: "mac", calendars: [], events: [] })
      expect(client.shown.calendarGrid).toMatchObject({ loading: false, unseen: mode === "confirmed", events: [moved] })
      const [row] = provider.props.events
      act(() => provider.props.onEventUpdate({ ...row, start: new Date(at(184)), end: new Date(at(185)) }))
      expect(updates(view).map(m => m.event.id)).toEqual([review.id])
      return
    }
    fail()
    held()
    act(() => client.browseCalendar(at(0), at(168)))
    fail()
    act(() => client.browseCalendar(at(168), at(336)))
    fail()
    held()
    act(() => client.browseCalendar(at(0), at(168)))
    vi.setSystemTime(Date.now() + 6 * 60_000)
    act(() => client.browseCalendar(at(168), at(336)))
    fail()
    expect(provider.props.events).toEqual([])
  })

  it("applies local Undo without losing the original deadline of a restored Home move", () => {
    const remy = { ...work, id: "remy", source: "remy" }
    const local = { ...review, id: "local", calendar: remy.id, title: "Local" }
    const calendars = [work, remy]
    const { client, reads, push } = open()
    act(() => client.browseCalendar(at(0), at(168)))
    push({ type: "error", id: reads().at(-1)!.id, error: "Not available" })
    const moved = { ...review, start: at(32), end: at(33) }
    act(() => { client.edits.saved(review, moved); client.refreshCalendar() })
    const [home, week] = reads().slice(-2)
    const checks = [{ slug: work.source, status: "partial" as const, checked_at: Date.now() }]
    push({ ...week, type: "calendar", calendars, events: [local], checks })
    push({ ...home, type: "calendar", calendars, events: [moved, local], checks, incomplete: ["Google Calendar"],
      oldest_at: Date.now() - 45 * 60_000 })
    const titles = () => provider.props.events.map(e => e.title).sort()
    expect(titles()).toEqual(["Local", "Review"])
    act(() => { vi.advanceTimersByTime(6 * 60_000) })
    push({ type: "calendar", from: home.from, to: home.to, calendars, events: [], checks })
    expect(titles()).toEqual(["Review"])
    for (const read of reads().slice(-2)) push({ type: "error", id: read.id, error: "Not available" })
    act(() => { vi.advanceTimersByTime(9 * 60_000 - 1) })
    expect(titles()).toEqual(["Review"])
    act(() => { vi.advanceTimersByTime(1) })
    expect(titles()).toEqual([])
  })

  it("honors a newer explicit read-only row even when its provider is partial", async () => {
    const other = { ...review, id: "other", title: "Other", start: at(36), end: at(37) }
    const view = grid([review, other])
    const { client, reads, push } = view
    await move(view, at(32), at(33))
    act(() => client.refreshCalendar())
    const [today, week] = reads().slice(-2)
    const event = { ...review, start: at(32), end: at(33) }
    push({ ...today, type: "calendar", calendars: [work], events: [{ ...event, notes: "Old" }],
      checks: [{ slug: work.source, status: "ok", checked_at: Date.now() - 1000 }] })
    push({ ...week, type: "calendar", calendars: [{ ...work, writable: false }], events: [{ ...event, notes: "Updated" }, other],
      incomplete: ["Google Calendar"], checks: [{ slug: work.source, status: "partial", checked_at: Date.now() }] })
    expect(provider.props.events).toMatchObject([{ description: "Updated" }, { title: "Other" }])
    const remove = vi.spyOn(client.deletes, "remove").mockResolvedValue(undefined)
    for (const row of provider.props.events) {
      act(() => provider.props.onEventUpdate({ ...row, start: new Date(at(34)), end: new Date(at(35)) }))
      act(() => provider.details.requestDelete(row.id))
    }
    await undo()
    expect(updates(view)).toHaveLength(1)
    expect(remove).not.toHaveBeenCalled()
  })

  it("does not extend a Home confirmation's hour when a later partial read omits it", () => {
    const { client, reads, push } = grid()
    const start = Date.now()
    const moved = { ...review, start: at(32), end: at(33) }
    act(() => { client.edits.saved(review, moved); client.refreshCalendar() })
    push({ ...reads().at(-2)!, type: "calendar", calendars: [work], events: [{ ...moved, notes: "Home only" }],
      checks: [{ slug: work.source, status: "ok", checked_at: start }] })
    vi.setSystemTime(start + 15 * 60_000)
    act(() => client.refreshCalendar())
    const [today, week] = reads().slice(-2)
    push({ ...today, type: "calendar", calendars: [work], events: [], incomplete: ["Google Calendar"],
      checks: [{ slug: work.source, status: "partial", checked_at: Date.now() }] })
    push({ type: "error", id: week.id, error: "Not available" })
    act(() => { vi.advanceTimersByTime(45 * 60_000 - 1) })
    expect(provider.props.events).toMatchObject([{ description: "Home only" }])
    act(() => { vi.advanceTimersByTime(1) })
    expect(provider.props.events).toEqual([])
    act(() => client.browseCalendar(at(0), at(336)))
    expect(provider.props.events).toEqual([])
  })

  it("keeps a rejected older move out when the next refresh brings Mac first", () => {
    const view = grid()
    const { client, reads, push } = view
    const moved = { ...review, start: at(32), end: at(33) }
    act(() => client.edits.saved(review, moved))
    vi.setSystemTime(Date.now() + 6 * 60_000)
    act(() => client.refreshCalendar())
    const today = reads().at(-2)!
    act(() => client.browseCalendar(at(0), at(168), true, true))
    const [row] = provider.props.events
    push({ ...today, type: "calendar", calendars: [work], events: [],
      checks: [{ slug: work.source, status: "ok", checked_at: Date.now() }] })
    push({ ...reads().at(-1)!, type: "calendar", calendars: [work], events: [moved], incomplete: ["Google Calendar"],
      checks: [{ slug: work.source, status: "partial", checked_at: Date.now() - 1000 }] })
    expect(provider.props.events).toEqual([])
    act(() => client.refreshCalendar())
    push({ ...reads().at(-1)!, type: "calendar", part: "mac", calendars: [], events: [] })
    expect(provider.props.events).toEqual([])
    act(() => provider.props.onEventUpdate({ ...row, start: new Date(at(34)), end: new Date(at(35)) }))
    expect(updates(view)).toEqual([])
  })

  it("keeps a Home-confirmed move editable when the wider read starts later and fails", () => {
    const view = grid()
    const { client, reads, push } = view
    const moved = { ...review, start: at(32), end: at(33), notes: "Updated" }
    act(() => { client.edits.saved(review, { start: moved.start, end: moved.end }); client.refreshCalendar() })
    push({ ...reads().at(-2)!, type: "calendar", calendars: [work], events: [moved], incomplete: ["Outlook"],
      checks: [{ slug: work.source, status: "ok", checked_at: Date.now() }, { slug: "outlook", status: "partial", checked_at: Date.now() }] })
    act(() => client.browseCalendar(at(0), at(336), false, true))
    push({ type: "error", id: reads().at(-1)!.id, error: "Not available" })
    expect(provider.props.events).toMatchObject([{ title: "Review", description: "Updated" }])
    const [row] = provider.props.events
    act(() => provider.props.onEventUpdate({ ...row, start: new Date(at(34)), end: new Date(at(35)) }))
    expect(updates(view).map(m => m.event.id)).toEqual([review.id])
  })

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
    // One event's saves go out one at a time
    await act(async () => view.push({ type: "ok", id: updates(view).at(-1)!.id } as Inbound))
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

  /** Drags it twice before either save is answered, then answers both. */
  const twice = async (view: ReturnType<typeof open>, first: "ok" | "error", second: "ok" | "error") => {
    const before = updates(view).length
    for (const hour of [16, 18]) act(() => provider.props.onEventUpdate({ ...review, id: JSON.stringify([work.id, review.id]), calendarId: work.id, start: new Date(at(hour)), end: new Date(at(hour + 1)), isAllDay: false, conference: { url: review.link } }))
    for (const [i, reply] of [first, second].entries()) {
      const { id } = updates(view)[before + i]
      await act(async () => view.push(reply === "ok" ? { type: "ok", id } as Inbound : { type: "error", id, error: "Read only" }))
    }
  }

  it.each([["error", "ok", 18], ["ok", "error", 16]] as const)("goes back to where it was when one of two quick drags is refused (%s, %s)", async (first, second, kept) => {
    const view = grid()
    await twice(view, first, second)
    expect(said()).toEqual([`“Review” is now ${kept - 12}:00 PM – ${kept - 11}:00 PM`])
    await undo()
    expect(updates(view)).toHaveLength(3)
    expect(updates(view)[2].event).toMatchObject({ start: review.start, end: review.end })
  })

  it("goes back to where it was after two refused drags and one that is saved", async () => {
    const view = grid()
    await twice(view, "error", "error")
    expect(toast).not.toHaveBeenCalled()
    await move(view, at(20), at(21))
    await undo()
    expect(updates(view)[3].event).toMatchObject({ start: review.start, end: review.end })
  })

  it("uses the name a Mac event has now after it is moved away and back", async () => {
    const first = { ...review, id: `mac:abc@${review.start}` }, away = { ...first, id: `mac:abc@${at(16)}`, start: at(16), end: at(17) }
    const view = grid([first])
    const again = (event: CalEvent) => {
      const asked = view.reads().length
      act(() => view.client.refreshCalendar())
      for (const one of view.reads().slice(asked)) view.answer(one, [event])
      expect(view.client.state.calendarGrid!.events).toMatchObject([event])
    }
    await move(view, away.start, away.end, "ok", first.id)
    again(away)
    await move(view, first.start, first.end, "ok", away.id)
    again(first)
    await move(view, at(18), at(19), "ok", first.id)
    expect(updates(view).map(({ event }) => event.id)).toEqual([first.id, away.id, first.id])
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

  /** Drags it to this hour, and leaves the save unanswered. */
  const drop = (hour: number, id = review.id) =>
    act(() => provider.props.onEventUpdate({ ...review, id: JSON.stringify([work.id, id]), calendarId: work.id, start: new Date(at(hour)), end: new Date(at(hour + 1)), isAllDay: false, conference: { url: review.link } }))
  const starts = () => provider.props.events.map(({ start }) => start.getTime())
  const saved = (view: ReturnType<typeof open>) => act(async () => view.push({ type: "ok", id: updates(view).at(-1)!.id } as Inbound))

  it("stays where he drops it, in every place Home keeps it, whatever is read before it is saved", async () => {
    const view = grid(), { client } = view
    act(() => client.refreshCalendar())
    const asked = view.reads().slice(-2)
    drop(16)
    const places = () => [starts()[0], client.shown.calendar!.events[0].start, client.shown.calendarGrid!.events[0].start]
    expect(places()).toEqual([at(16), at(16), at(16)])
    for (const read of asked) view.answer(read, [review])
    expect(places()).toEqual([at(16), at(16), at(16)])
    const before = view.reads().length
    await saved(view)
    expect(places()).toEqual([at(16), at(16), at(16)])
    act(() => client.refreshCalendar())
    for (const read of view.reads().slice(before)) view.answer(read, [{ ...review, start: at(16), end: at(17) }])
    expect(places()).toEqual([at(16), at(16), at(16)])
    expect(provider.props.events).toHaveLength(1)
    expect(view.el.querySelector('[aria-label="Next"]')!.textContent).toContain("4:00 PM")
  })

  it("follows a Mac event to the name its new start gives it, and draws it once", async () => {
    const id = `mac:abc@${review.start}`, view = grid([{ ...review, id }])
    drop(16, id)
    act(() => view.client.refreshCalendar())
    for (const read of view.reads().slice(-2)) view.answer(read, [{ ...review, id: `mac:abc@${at(16)}`, start: at(16), end: at(17) }])
    expect(starts()).toEqual([at(16)])
    await saved(view)
    expect(starts()).toEqual([at(16)])
  })

  it("goes back when it is refused, and says why where he is", async () => {
    const view = grid()
    drop(16)
    await act(async () => view.push({ type: "error", id: updates(view)[0].id, error: "Read only" }))
    expect(starts()).toEqual([review.start])
    expect(view.el.textContent).toContain("Read only")
    act(() => view.client.closeCalendarGrid())
    act(() => view.client.edits.save({ ...review, start: at(16), end: at(17) }))
    await act(async () => view.push({ type: "error", id: updates(view)[1].id, error: "Read only" }))
    expect(toast.error).toHaveBeenCalledWith("“Review” wasn’t changed. Read only")
  })

  it("sends a second move only once the first is answered, and shows it meanwhile", async () => {
    const view = grid()
    drop(16)
    drop(18)
    expect(updates(view).map(({ event }) => event.start)).toEqual([at(16)])
    expect(starts()).toEqual([at(18)])
    await saved(view)
    expect(updates(view).map(({ event }) => event.start)).toEqual([at(16), at(18)])
    expect([starts(), said()]).toEqual([[at(18)], []])
    await saved(view)
    expect(said()).toEqual(["“Review” is now 6:00 PM – 7:00 PM"])
    await undo()
    expect([starts(), updates(view).at(-1)!.event.start]).toEqual([[at(16)], at(16)])
  })

  it("takes its message down when he moves it again, or it is moved somewhere else", async () => {
    const view = grid()
    const publish = () => act(() => vi.advanceTimersByTimeAsync(0))
    await move(view, at(16), at(17))
    await publish()
    expect(toast.dismiss).not.toHaveBeenCalled()
    drop(18)
    expect(toast.dismiss).toHaveBeenCalledTimes(1)
    await saved(view)
    await publish()
    vi.mocked(toast.dismiss).mockClear()
    act(() => view.client.refreshCalendar())
    for (const read of view.reads().slice(-2)) view.answer(read, [{ ...review, start: at(20), end: at(21) }])
    expect(toast.dismiss).toHaveBeenCalledTimes(1)
    expect(starts()).toEqual([at(20)])
  })

  it("takes back one move for each ⌘Z, however many saves are still on their way", async () => {
    const view = grid()
    drop(16)
    drop(18)
    await undo()
    expect(starts()).toEqual([at(16)])
    await undo()
    expect(starts()).toEqual([review.start])
    await undo()
    expect(starts()).toEqual([review.start])
    for (let n = 1; n <= 4; n++) {
      expect(updates(view)).toHaveLength(n)
      await saved(view)
    }
    expect(updates(view).map(({ event }) => event.start)).toEqual([at(16), at(18), at(16), review.start])
    expect([starts(), said()]).toEqual([[review.start], []])
  })

  it("takes the next move back on a second ⌘Z while the first is still being saved", async () => {
    const view = grid()
    await move(view, at(16), at(17))
    await move(view, at(18), at(19))
    await undo()
    await undo()
    expect(starts()).toEqual([review.start])
    await saved(view)
    await saved(view)
    expect(updates(view).map(({ event }) => event.start)).toEqual([at(16), at(18), at(16), review.start])
    expect([starts(), said()]).toEqual([[review.start], ["“Review” is now 4:00 PM – 5:00 PM", "“Review” is now 6:00 PM – 7:00 PM"]])
  })

  it("goes back past a move that was refused on ⌘Z while the next one is saved", async () => {
    const view = grid()
    drop(16)
    drop(18)
    await act(async () => view.push({ type: "error", id: updates(view)[0].id, error: "Read only" }))
    expect(starts()).toEqual([at(18)])
    await undo()
    expect(starts()).toEqual([review.start])
    await saved(view)
    expect(updates(view).at(-1)!.event).toMatchObject({ start: review.start, end: review.end })
  })

  it("offers no Undo to where it already is when his window saved the same times first", async () => {
    const view = grid()
    drop(16)
    act(() => view.client.edits.saved(review, { start: at(16), end: at(17) }))
    await undo()
    await saved(view)
    expect([starts(), updates(view).length, said()]).toEqual([[at(16)], 1, []])
  })

  it("sends a move back that lands late, once he has taken it back", async () => {
    vi.useFakeTimers({ now: vi.getMockedSystemTime() ?? undefined })
    const view = grid()
    drop(16)
    await undo()
    await act(async () => vi.advanceTimersByTimeAsync(15_000))
    expect([starts(), updates(view).length]).toEqual([[review.start], 1])
    await act(async () => view.push({ type: "ok", id: updates(view)[0].id } as Inbound))
    expect(updates(view).map(({ event }) => event.start)).toEqual([at(16), review.start])
    expect(starts()).toEqual([review.start])
    await saved(view)
    expect([starts(), said()]).toEqual([[review.start], []])
  })

  it("keeps the Undo of a move when he deletes the event meanwhile and takes that back", async () => {
    const view = grid()
    drop(16)
    let decide = (_undone: boolean) => {}
    act(() => { void view.client.deletes.remove({ ...review, start: at(16), end: at(17) }, true, new Promise((resolve) => { decide = resolve })) })
    await act(async () => decide(true))
    await saved(view)
    expect(said()).toEqual(["“Review” is now 4:00 PM – 5:00 PM"])
    await undo()
    expect(starts()).toEqual([review.start])
  })

  it("still offers his first time back when the first move is refused and ⌘Z on the second goes there", async () => {
    const view = grid()
    drop(16)
    drop(18)
    await undo()
    await act(async () => view.push({ type: "error", id: updates(view)[0].id, error: "Try again" }))
    await saved(view)
    await saved(view)
    expect([starts(), said()]).toEqual([[at(16)], ["“Review” is now 4:00 PM – 5:00 PM"]])
    await undo()
    expect(starts()).toEqual([review.start])
  })

  it("offers a move back that was refused but went through with the new title sent after it", async () => {
    const view = grid()
    drop(16)
    act(() => provider.props.onEventUpdate({ ...review, title: "Budget", id: JSON.stringify([work.id, review.id]), calendarId: work.id, start: new Date(at(16)), end: new Date(at(17)), isAllDay: false, conference: { url: review.link } }))
    await act(async () => view.push({ type: "error", id: updates(view)[0].id, error: "Try again" }))
    await saved(view)
    expect([starts(), said()]).toEqual([[at(16)], ["“Budget” is now 4:00 PM – 5:00 PM"]])
    await undo()
    expect(starts()).toEqual([review.start])
    expect(updates(view).at(-1)!.event).toMatchObject({ title: "Budget", start: review.start })
  })

  it("takes back what he moved last on ⌘Z, whichever save is answered first", async () => {
    const other = { ...review, id: "other", title: "Other", start: at(9), end: at(10) }
    const view = grid([review, other])
    drop(16)
    drop(18, "other")
    await act(async () => view.push({ type: "ok", id: updates(view)[0].id } as Inbound))
    expect(said()).toEqual(["“Review” is now 4:00 PM – 5:00 PM"])
    await undo()
    expect(starts().sort()).toEqual([at(9), at(16)].sort())
    await undo()
    expect(starts().sort()).toEqual([at(9), review.start].sort())
  })

  it("keeps the Undo of a Mac's all-day event, which the Mac ends a second before midnight", async () => {
    const id = `mac:abc@${at(0)}`, trip = { ...review, id, title: "Trip", all_day: true, start: at(0), end: at(24) - 1000 }
    const view = grid([trip])
    act(() => provider.props.onEventUpdate({ ...trip, id: JSON.stringify([work.id, id]), calendarId: work.id, start: new Date(at(24)), end: new Date(at(24)), isAllDay: true }))
    await saved(view)
    act(() => view.client.refreshCalendar())
    for (const read of view.reads().slice(-2)) view.answer(read, [{ ...trip, id: `mac:abc@${at(24)}`, start: at(24), end: at(48) - 1000 }])
    expect(toast.dismiss).not.toHaveBeenCalled()
    await undo()
    expect(updates(view).at(-1)!.event).toMatchObject({ start: at(0), all_day: true })
  })

  it("says it moved once, however he renames it after", async () => {
    const view = grid()
    await move(view, at(16), at(17))
    for (const title of ["R", "Re", "Ret"]) {
      act(() => provider.props.onEventUpdate({ ...review, title, id: JSON.stringify([work.id, review.id]), calendarId: work.id, start: new Date(at(16)), end: new Date(at(17)), isAllDay: false, conference: { url: review.link } }))
      await saved(view)
    }
    expect(said()).toHaveLength(1)
    await undo()
    expect(updates(view).at(-1)!.event).toMatchObject({ title: "Ret", start: review.start })
  })

  it("leaves ⌘Z to the field he is typing in when the move is saved only then", async () => {
    const view = grid(), box = document.body.appendChild(document.createElement("input"))
    cleanup.push(() => box.remove())
    drop(16)
    box.focus()
    await saved(view)
    expect(said()).toHaveLength(1)
    await act(async () => void box.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, bubbles: true })))
    expect(updates(view)).toHaveLength(1)
  })

  it("offers no move back of one he is deleting, and never draws it again once it is gone", async () => {
    const view = grid()
    view.push({ type: "features", types: ["event.edit"] })
    drop(16)
    let decide = (_undone: boolean) => {}
    act(() => { void view.client.deletes.remove({ ...review, start: at(16), end: at(17) }, true, new Promise((resolve) => { decide = resolve })) })
    await saved(view)
    expect([starts(), said()]).toEqual([[], []])
    await act(async () => decide(true))
    expect(starts()).toEqual([at(16)])
    drop(18)
    await act(async () => { void view.client.deletes.remove({ ...review, start: at(18), end: at(19) }, true, Promise.resolve(false)) })
    await act(async () => view.push({ type: "event.saved", id: view.sent.find((m) => m.type === "event.delete")!.id, event: review.id, said: "Deleted" } as Inbound))
    expect(starts()).toEqual([])
    await saved(view)
    expect([starts(), said()]).toEqual([[], []])
  })

  it("takes its message down when it is moved somewhere else while he is on Home", async () => {
    const view = grid()
    act(() => view.client.closeCalendarGrid())
    let over: AbortSignal | undefined
    act(() => view.client.edits.save({ ...review, start: at(18), end: at(19) }, (_, signal) => { over = signal; return new Promise(() => {}) }))
    await saved(view)
    expect(over!.aborted).toBe(false)
    act(() => view.client.refreshCalendar())
    view.answer(view.reads().at(-1)!, [{ ...review, start: at(20), end: at(21) }])
    expect(over!.aborted).toBe(true)
  })

  it("doesn't say a move wasn't saved when nobody answered", async () => {
    const view = grid()
    act(() => view.client.closeCalendarGrid())
    act(() => view.client.edits.save({ ...review, start: at(16), end: at(17) }))
    await act(async () => vi.advanceTimersByTimeAsync(15_000))
    expect(vi.mocked(toast.error).mock.calls[0][0]).toMatch(/^“Review”: .*didn't answer in time/)
  })

  it("shows what he saved in its window over a drag still on its way", () => {
    const view = grid()
    drop(16)
    act(() => view.client.edits.saved(review, { title: "Retro", start: at(16), end: at(17) }))
    expect(provider.props.events).toMatchObject([{ title: "Retro", start: new Date(at(16)) }])
  })

  it("goes back when nobody answers in time, and reads the days again if it lands after all", async () => {
    const view = grid()
    drop(16)
    await act(async () => vi.advanceTimersByTimeAsync(15_000))
    expect(starts()).toEqual([review.start])
    expect(view.el.textContent).toContain("didn't answer in time")
    for (const read of view.reads().slice(-2)) view.answer(read, [review])
    const before = view.reads().length
    await saved(view)
    expect(view.reads().length).toBeGreaterThan(before)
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
  act(() => void provider.props.takeDraft(drawnEvent("", { start: new Date(at(0)), end: new Date(at(0)), isAllDay: true })))
  expect(dialog()!.querySelector('[aria-label="Time"]')).toBeNull()
  type(field("Event title and time"), "Away")
  push({ type: "connection", state: "online" })
  act(() => client.loadCalendar(at(0), at(24)))
  today(view, [])
  act(() => press("Add event").click())
  expect(creates()).toMatchObject([{ event: { title: "Away", all_day: true, start: at(0), end: at(24) } }])
})

it("shows an all-day event on its own days, and saves the days he sees", () => {
  const trip = { id: "googlecalendar:trip", calendar: work.id, title: "Trip", start: at(7 * 24), end: at(10 * 24), all_day: true }
  const { button, reads, answer, sent, creates, push } = open()
  act(() => button("Next week")!.click())
  answer(reads().at(-1)!, [trip])
  const shown = provider.props.events.find(e => e.title === "Trip")!
  expect([shown.start.getTime(), shown.end.getTime()]).toEqual([at(7 * 24), at(9 * 24)])
  const updates = () => sent.filter(m => m.type === "calendar.update")
  act(() => provider.props.onEventUpdate({ ...shown, title: "Long trip" }))
  expect(updates().at(-1)).toMatchObject({ event: { title: "Long trip", all_day: true, start: trip.start, end: trip.end } })
  // One event's saves go out one at a time
  push({ type: "ok", id: updates().at(-1)!.id } as Inbound)
  act(() => provider.props.onEventUpdate({ ...shown, end: new Date(at(10 * 24)) }))
  expect(updates().at(-1)).toMatchObject({ event: { start: trip.start, end: at(11 * 24) } })
  act(() => provider.props.onEventCreate(drawnEvent("Away", { start: new Date(at(7 * 24)), end: new Date(at(8 * 24)), isAllDay: true })))
  expect(creates().at(-1)).toMatchObject({ event: { title: "Away", all_day: true, start: at(7 * 24), end: at(9 * 24) } })
})

it("keeps an all-day event drawn offline to its day when he types a time in its title", () => {
  const view = open()
  const { push, client, creates } = view
  push({ type: "connection", state: "offline" })
  act(() => void provider.props.takeDraft(drawnEvent("", { start: new Date(at(72)), end: new Date(at(72)), isAllDay: true })))
  type(field("Event title and time"), "Offsite Friday at 3pm")
  push({ type: "connection", state: "online" })
  act(() => client.loadCalendar(at(0), at(24)))
  today(view, [])
  act(() => press("Add event").click())
  expect(creates()).toMatchObject([{ event: { title: "Offsite", all_day: true, start: at(72), end: at(96) } }])
})

describe("deleting an event", () => {
  beforeEach(() => localStorage.clear())
  const gym = { id: "googlecalendar:gym", calendar: work.id, title: "Gym", start: at(180), end: at(181) }

  it("only shows an event from the saved Home, which lacks its guests and notes, until the event itself comes", () => {
    const { client, push, button, sent, reads, answer } = open([])
    act(() => client.loadCalendar(at(0), at(14 * 24), true))
    answer(reads().at(-1)!, [gym])
    client.state = { ...client.state, stale: { calendar: at(1) } }
    act(() => button("Next week")!.click())
    const details = () => provider.details as unknown as { requestDelete: (id: string) => void; refreshing: (id: string) => boolean }
    const [{ id }] = provider.props.events
    expect(details().refreshing(id)).toBe(true)
    act(() => details().requestDelete(id))
    expect(vi.mocked(toast)).toHaveBeenLastCalledWith("Remy is still refreshing this. Try again in a moment.", { id: "stale-held" })
    const { from, to } = client.state.calendar!
    act(() => client.loadCalendar(from, to, true))
    push({ ...reads().at(-1)!, type: "calendar", part: "brain", calendars: [work], events: [{ ...gym, notes: "Bring shoes" }] })
    expect(provider.props.events).toMatchObject([{ title: "Gym", description: "Bring shoes" }])
    expect(details().refreshing(id)).toBe(false)
    expect(sent.filter((m) => /^(calendar|event)\.(delete|update|save)$/.test(m.type))).toEqual([])
  })

  const outlook = { ...work, id: "outlook:mine", source: "outlook" }
  const mac = { ...work, id: "mac:home", source: "mac" }
  const undo = () => (vi.mocked(toast).mock.calls.at(-1)![1] as unknown as { action: { onClick: () => void } }).action.onClick()
  const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

  async function press(event: CalEvent, calendar = work, features = ["event.edit"]) {
    const page = open()
    page.push({ type: "features", types: features })
    act(() => page.button("Next week")!.click())
    page.push({ ...page.reads().at(-1)!, type: "calendar", calendars: [calendar], events: [event], incomplete: [] })
    const shown = () => provider.props.events.map((e) => e.title)
    expect(shown()).toEqual([event.title])
    const actions = () => page.sent.filter((m) => m.type === "calendar.delete" || m.type === "event.delete")
    act(() => provider.details.requestDelete(provider.props.events[0].id))
    const dialog = () => document.querySelector("[role=dialog]")
    const yes = () => act(async () => [...dialog()!.querySelectorAll("button")].find((b) => b.textContent === "Delete")!.click())
    return { ...page, shown, actions, dialog, yes }
  }

  it("takes his own event away at once, and tells Google only once Undo is over", async () => {
    const { shown, actions, push, dialog } = await press(gym)
    expect([shown(), actions(), dialog()]).toEqual([[], [], null])
    expect(vi.mocked(toast)).toHaveBeenCalledTimes(1)
    await pass(5900)
    expect(actions()).toEqual([])
    await pass(200)
    expect(actions()).toMatchObject([{ type: "event.delete", calendar: work.id, event: gym.id, scope: "one", tell: false, was: { title: "Gym", start: gym.start, end: gym.end, guests: [] } }])
    expect(shown()).toEqual([])
    await act(async () => push({ type: "event.saved", id: actions()[0].id, event: gym.id, said: "Deleted" }))
    expect(shown()).toEqual([])
    expect(toast.error).not.toHaveBeenCalled()
  })

  it("puts it back on Undo, and Google never hears of it", async () => {
    const { shown, actions } = await press(gym)
    await act(async () => undo())
    expect(shown()).toEqual(["Gym"])
    await pass(60_000)
    expect(actions()).toEqual([])
  })

  it("puts it back and says why when Google's copy has changed", async () => {
    const { shown, actions, push } = await press(gym)
    await pass(6100)
    await act(async () => push({ type: "error", id: actions()[0].id, error: "That event has changed." }))
    expect(shown()).toEqual(["Gym"])
    expect(toast.error).toHaveBeenCalledWith("“Gym”: That event has changed.")
  })

  it("deletes nothing when the link is lost before Undo is over, and says so", async () => {
    const { shown, actions, push } = await press(gym)
    push({ type: "connection", state: "offline" })
    await pass(6100)
    expect([shown(), actions()]).toEqual([["Gym"], []])
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("isn’t connected"))
  })

  it("hides it in the left column and on Home too while Undo is there", async () => {
    const { el, push, reads, client } = open([review])
    push({ type: "features", types: ["event.edit"] })
    let decide = (_undone: boolean) => {}
    act(() => { void client.deletes.remove(review, true, new Promise((resolve) => { decide = resolve })) })
    expect(el.querySelector("output")!.textContent).toBe("")
    expect(el.querySelector('[aria-label="Next"]')?.textContent ?? "").not.toContain("Review")
    expect(reads()).toHaveLength(1)
    await act(async () => decide(true))
    expect(el.querySelector("output")!.textContent).toBe("Review")
  })

  it("asks in a window first when others are on it, naming who Outlook tells", async () => {
    const lunch = { id: "outlook:l", calendar: outlook.id, title: "Lunch", start: at(180), end: at(181), attendees: [{ name: "Me", email: "me@example.test", you: true, organizer: true }, { name: "Ana", email: "ana@example.test" }] }
    const { shown, actions, dialog, yes, push } = await press(lunch, outlook)
    expect(shown()).toEqual(["Lunch"])
    expect(dialog()!.textContent).toContain("Outlook may tell Ana it’s cancelled.")
    await pass(60_000)
    expect(actions()).toEqual([])
    await yes()
    expect(actions()).toMatchObject([{ type: "calendar.delete", event: { id: "outlook:l" }, seen: ["me@example.test", "ana@example.test"] }])
    await act(async () => push({ type: "calendar", id: actions()[0].id, from: 0, to: 1, calendars: [], events: [], deleted: true }))
    expect([dialog(), shown()]).toEqual([null, []])
  })

  it("asks before deleting someone else's invite, even one that lists only him", async () => {
    const { shown, actions, dialog } = await press({ ...gym, attendees: [{ name: "Me", email: "me@example.test", you: true }], answer: { status: "pending" } })
    expect(dialog()).not.toBeNull()
    await pass(60_000)
    expect([shown(), actions()]).toEqual([["Gym"], []])
  })

  it("doesn't say Outlook tells the guests of a Google event", async () => {
    const guests = [{ name: "Me", email: "me@example.test", you: true, organizer: true }, { name: "Ana", email: "ana@example.test" }]
    const { dialog } = await press({ ...gym, attendees: guests }, work, [])
    expect(dialog()!.textContent).toContain("Delete “Gym”?")
    expect(dialog()!.textContent).not.toContain("Outlook")
  })

  it("asks before one date of a repeating Mac event, and deletes a plain one with Undo", async () => {
    const standup = { id: "mac:s@1", calendar: mac.id, title: "Standup", start: at(180), end: at(181), repeats: true as const }
    const asked = await press(standup, mac)
    expect(asked.dialog()!.textContent).toContain("This only deletes this date.")
    expect(asked.actions()).toEqual([])
    cleanup.splice(0).forEach((fn) => fn())
    const plain = await press({ ...standup, repeats: undefined, guest_list: [] }, mac)
    expect([plain.dialog(), plain.shown()]).toEqual([null, []])
    await pass(6100)
    expect(plain.actions()).toMatchObject([{ type: "calendar.delete", event: "mac:s@1" }])
  })

  it("asks before any event from a Mac that doesn't say who is on it", async () => {
    const { dialog, actions, shown } = await press({ id: "mac:r@1", calendar: mac.id, title: "Review", start: at(180), end: at(181) }, mac)
    expect(dialog()!.textContent).toContain("If others are invited, Calendar may tell them it’s cancelled.")
    await pass(6100)
    expect([actions(), shown().length]).toEqual([[], 1])
    act(() => [...dialog()!.querySelectorAll("button")].find((b) => b.textContent === "Delete")!.click())
    await pass(0)
    expect(actions()).toMatchObject([{ type: "calendar.delete", event: "mac:r@1" }])
  })
})
