// @vitest-environment happy-dom
import { MotionConfig } from "motion/react"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { CalEvent, Inbound, Outbound } from "@/bridge/types"
import { DetailHost } from "@/components/details"
import { useNextEvent } from "@/components/next-up"
import { TooltipProvider } from "@/components/ui/tooltip"
import { openDetail } from "@/lib/detail"
import { RemyProvider } from "@/state"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() }) }))

const MIN = 60_000
const at = (day: number, hour = 0) => new Date(2026, 11, day, hour).getTime()
const work = { id: "work", name: "Studio", source: "googlecalendar", writable: true, shown: true, color: "#507EEC" }
const event = (title: string, start: number): CalEvent => ({ id: title, calendar: work.id, title, start, end: start + 60 * MIN })
const kickoff = event("Kickoff", at(28, 10)), closed = event("School closed", at(29, 9)), standup = event("Standup", at(22, 15))
const THIS = [at(20), at(27)] as const, NEXT = [at(27), at(34)] as const, MONTH = [at(1), at(35)] as const

const cleanup: (() => void)[] = []
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(at(22, 11)) })
afterEach(() => { cleanup.splice(0).forEach(fn => fn()); vi.useRealTimers(); vi.restoreAllMocks() })

const Tick = () => <output>{useNextEvent().event?.title}</output>

/** Home with a Brain that answers from `google`, as today's does; `older` leaves out what only it says. */
function home({ older = false } = {}) {
  const sent: Outbound[] = []
  let receive!: (m: Inbound) => void
  const client = new RemyClient({ send: m => sent.push(m), subscribe: fn => { receive = fn; return () => {} } })
  client.start()
  const push = (message: Inbound) => act(() => receive(message))
  push({ type: "connection", state: "online" })
  const reads = () => sent.filter(m => m.type === "calendar.get")
  let told = 0
  /** Answers what was asked since the last answer, with these events and age. */
  const answer = (events: CalEvent[], age = 0) => {
    for (let next; (next = reads()[told]); told++) {
      const { id, from, to, check_today, also } = next, checked_at = Date.now() - (check_today ? 0 : age)
      push({ type: "calendar", id, from, to, calendars: [work], events: events.filter(e => e.start < to && e.end > from), checks: [{ slug: "googlecalendar", status: "ok", checked_at }],
        ...(check_today && { incomplete: [] }), ...(!older && { age: Date.now() - checked_at, ...(also && { also_read: true as const }) }) })
    }
  }
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  act(() => root.render(<TooltipProvider><MotionConfig reducedMotion="always"><RemyProvider client={client}><Tick /><DetailHost container={document.body} go={() => {}} /></RemyProvider></MotionConfig></TooltipProvider>))
  cleanup.push(() => { openDetail(null); act(() => root.unmount()); el.remove(); client.dispose() })
  answer([standup])
  const go = (days: readonly [number, number]) => { act(() => client.closeCalendarGrid()); act(() => client.browseCalendar(...days)) }
  const pass = (ms: number) => act(() => { vi.advanceTimersByTime(ms) })
  const asked = () => reads().slice(told)
  const titles = () => client.state.calendarGrid?.events.map(e => e.title)
  return { client, sent, push, answer, go, pass, asked, titles, el }
}

it.each([false, true])("reads a week he stays on again when what was saved of it is old, with an older Brain too (%s)", older => {
  const { go, answer, pass, asked, titles } = home({ older })
  go(NEXT)
  expect(asked()[0]).not.toHaveProperty("check_today")
  answer([kickoff], 16 * MIN)
  expect(titles()).toEqual(["Kickoff"])
  pass(900)
  expect(asked()).toEqual([])
  pass(200)
  expect(asked()).toMatchObject([{ from: NEXT[0], to: NEXT[1], check_today: true }])
  expect(titles()).toEqual(["Kickoff"])
  answer([kickoff, closed])
  expect(titles()).toEqual(["Kickoff", "School closed"])
  pass(MIN)
  expect(asked()).toEqual([])
})

it("doesn't read again days read a few minutes ago, ones he pages past, or ones he can't see until he can", () => {
  const { client, go, answer, pass, asked } = home()
  go(NEXT)
  answer([kickoff], 4 * MIN)
  pass(5000)
  expect(asked()).toEqual([])
  for (let week = 0; week < 10; week++) {
    go([at(34 + 7 * week), at(41 + 7 * week)])
    answer([], 30 * MIN)
    pass(600)
  }
  act(() => client.closeCalendarGrid())
  pass(5000)
  expect(asked()).toEqual([])
  const seen = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden")
  go(NEXT)
  answer([kickoff], 30 * MIN)
  pass(5000)
  expect(asked()).toEqual([])
  seen.mockReturnValue("visible")
  act(() => client.grid.stay())
  pass(1000)
  expect(asked()).toHaveLength(1)
})

it("starts the first week from the days Home already has, still reading the rest", () => {
  const { client, go, answer, titles } = home()
  go(THIS)
  expect(titles()).toEqual(["Standup"])
  expect(client.state.calendarGrid).toMatchObject({ loading: true, unseen: true })
  answer([standup, event("Yesterday", at(21, 9))])
  expect(titles()).toEqual(["Standup", "Yesterday"])
  expect(client.state.calendarGrid).toMatchObject({ loading: false, unseen: false })
})

it("drops an event Home no longer has from the days borrowed from it, before the week itself is read", () => {
  const { client, push, go, titles } = home()
  go(THIS)
  const { from, to, calendars } = client.state.calendar!
  push({ type: "calendar", part: "brain", from, to, calendars, events: [event("Moved here", at(22, 17))] })
  expect(titles()).toEqual(["Moved here"])
  expect(client.state.calendarGrid).toMatchObject({ loading: true, unseen: true })
})

it("keeps the other days he has seen when today's answer comes first after he is back online", () => {
  const { client, push, go, answer, asked, titles } = home()
  const yesterday = event("Yesterday", at(21, 9))
  go(THIS)
  answer([standup, yesterday])
  push({ type: "connection", state: "offline" })
  go(MONTH)
  expect(titles()).toEqual(expect.arrayContaining(["Standup", "Yesterday"]))
  push({ type: "connection", state: "online" })
  const { from, to, calendars } = client.state.calendar!
  push({ type: "calendar", part: "brain", from, to, calendars, events: [event("Moved here", at(22, 17))] })
  expect(titles()).toEqual(["Yesterday", "Moved here"])
  expect(asked().length).toBeGreaterThan(0)
})

it("stops saying a week is loading once its read fails, until he tries again", () => {
  const { client, push, go, asked } = home()
  go(THIS)
  push({ type: "error", id: asked()[0].id, error: "Timed out" })
  expect(client.state.calendarGrid).toMatchObject({ loading: false, unseen: true })
  act(() => client.browseCalendar(...THIS, true))
  expect(client.state.calendarGrid).toMatchObject({ loading: true, unseen: true })
})

it("shows a week he has seen at once when he comes back to it, and draws nothing again when it hasn't changed", () => {
  const { client, go, answer, pass, titles } = home()
  go(NEXT)
  answer([kickoff])
  go(THIS)
  answer([standup])
  go(NEXT)
  expect(titles()).toEqual(["Kickoff"])
  const { events, calendars } = client.state.calendarGrid!
  answer([kickoff], 20 * MIN)
  pass(1000)
  answer([kickoff])
  expect(client.state.calendarGrid!.events).toBe(events)
  expect(client.state.calendarGrid!.calendars).toBe(calendars)
  go(MONTH)
  expect(titles()).toEqual([])
})

it("catches a week he leaves open up with today's own check, asked for together", () => {
  const { go, answer, pass, asked, titles } = home()
  go(NEXT)
  answer([kickoff])
  pass(14 * MIN)
  expect(asked()).toEqual([])
  pass(MIN + 1000)
  expect(asked()).toMatchObject([{ from: at(22), check_today: true, also: { from: NEXT[0], to: NEXT[1] } }])
  answer([standup, kickoff, closed])
  expect(titles()).toEqual(["Kickoff", "School closed"])
  pass(MIN)
  expect(asked()).toEqual([])
})

it("reads a week he leaves open itself when today's check failed", () => {
  const { go, answer, pass, push, asked, titles } = home()
  go(NEXT)
  answer([kickoff])
  pass(15 * MIN + 1000)
  push({ type: "error", id: asked()[0].id, error: "Google Calendar didn't answer." })
  expect(asked()[1]).toMatchObject({ from: NEXT[0], to: NEXT[1], check_today: true })
  expect(titles()).toEqual(["Kickoff"])
})

it("asks an older Brain for the open week right after today's check", () => {
  const { client, go, answer, pass, asked, titles } = home({ older: true })
  go(NEXT)
  answer([kickoff])
  pass(15 * MIN + 1000)
  expect(asked()).toHaveLength(1)
  answer([standup, kickoff, closed])
  expect(client.state.calendarGrid!.loading).toBe(false)
  expect(titles()).toEqual(["Kickoff", "School closed"])
})

it("keeps the saved events and says so when the fresh read fails, and reads nothing offline", () => {
  const { client, go, answer, pass, push, asked, titles } = home()
  go(NEXT)
  answer([kickoff], 16 * MIN)
  pass(1000)
  push({ type: "error", id: asked()[0].id, error: "Google Calendar didn't answer." })
  expect(titles()).toEqual(["Kickoff"])
  expect(client.state.errors["load-grid"]).toBe("Google Calendar didn't answer.")
  const count = asked().length
  pass(5 * MIN)
  expect(asked()).toHaveLength(count)
  push({ type: "connection", state: "offline" })
  const offline = asked().length
  act(() => client.grid.stay())
  pass(MIN)
  expect(asked()).toHaveLength(offline)
  expect(titles()).toEqual(["Kickoff"])
})

it("corrects the left column when the week shows that a meeting of today was cancelled", () => {
  const { client, go, answer, pass, asked, el } = home()
  expect(el.querySelector("output")!.textContent).toBe("Standup")
  go(THIS)
  answer([standup])
  pass(6 * MIN)
  go(THIS)
  answer([standup], 6 * MIN)
  pass(1000)
  expect(asked()).toMatchObject([{ from: THIS[0], check_today: true }])
  answer([])
  expect(client.state.calendar!.events).toEqual([])
  expect(client.state.calendarGrid!.events).toEqual([])
  expect(el.querySelector("output")!.textContent).toBe("")
  pass(MIN)
  expect(asked()).toEqual([])
})

it("warns on an event's card about one on the days open in Calendar, once and at its new time", () => {
  const { client, go, answer } = home()
  const found = { ...event("Dentist", at(29, 9)), calendar_name: "Studio", color: work.color, connection_key: "k" }
  act(() => client.searchEvents("dentist"))
  act(() => { client.state = { ...client.state, foundEvents: [found] } })
  go(NEXT)
  answer([kickoff, closed])
  act(() => openDetail({ kind: "event", id: found.id, searched: { found: true } }))
  expect(document.querySelector("[role=dialog]")!.textContent!.match(/Overlaps School closed/g)).toHaveLength(1)
})

it("keeps the events a fresh read cut short leaves out, and takes in what it brings", () => {
  const { client, go, answer, pass, push, asked, titles } = home()
  go(NEXT)
  answer([kickoff], 16 * MIN)
  pass(1000)
  const cut = (calendars: CalEvent[] | typeof work[], events: CalEvent[]) => push({ type: "calendar", id: asked()[0].id!, from: NEXT[0], to: NEXT[1], calendars: calendars as typeof work[], events,
    age: 0, incomplete: ["Google Calendar"], checks: [{ slug: "googlecalendar", status: "partial", checked_at: Date.now() }] })
  cut([work], [closed])
  expect(titles()!.sort()).toEqual(["Kickoff", "School closed"])
  go(THIS)
  answer([standup])
  go(NEXT)
  expect(titles()!.sort()).toEqual(["Kickoff", "School closed"])
  expect(client.state.calendarGrid!.calendars.map(c => c.id)).toEqual(["work"])
})

it("doesn't show his own change undone when he comes back to a week, even while it is being saved", () => {
  const { client, go, answer, titles } = home()
  go(NEXT)
  answer([kickoff])
  act(() => { void client.edits.save({ ...kickoff, start: kickoff.start + 180 * MIN, end: kickoff.end + 180 * MIN }) })
  go(THIS)
  answer([standup])
  go(NEXT)
  expect(titles()).toEqual([])
  expect(client.state.calendarGrid!.loading).toBe(true)
})

it.each([false, true])("shows a saved move into unread days through a slow or failed read (all day: %s)", all_day => {
  const { client, go, answer, asked, push } = home()
  const moved = { ...standup, start: at(27, all_day ? 0 : 15), end: all_day ? at(28) : at(27, 16), all_day }
  go(THIS)
  answer([standup, kickoff])
  act(() => { client.edits.saved(standup, moved); client.refreshCalendar() })
  answer([kickoff])
  go(NEXT)
  const [read] = asked()
  const grid = () => client.shown.calendarGrid!
  expect(grid()).toMatchObject({ loading: true, unseen: true, events: [moved], saved: ["brain"] })
  push({ ...read, type: "calendar", part: "mac", calendars: [], events: [] })
  expect(grid().events).toEqual([moved])
  push({ type: "error", id: read.id, error: "Not available" })
  expect(grid()).toMatchObject({ loading: false, unseen: true, events: [moved] })
  go(THIS)
  answer([])
  expect(grid().events).toEqual([])
  go(NEXT)
  expect(grid().events).toEqual([moved])
  const again = asked()[0]
  push({ ...again, type: "calendar", part: "brain", calendars: [work], events: [moved, kickoff] })
  push({ ...again, type: "calendar", part: "mac", calendars: [], events: [] })
  expect(grid()).toMatchObject({ loading: false, unseen: false, events: [moved, kickoff], saved: [] })
})

const instance: CalEvent = { ...standup, id: "googlecalendar:studio:p:standup_20261222T230000Z",
  repeats: true, answer: { status: "yes", series: "standup" } }

it.each([
  { first: THIS, start: 22, split: false }, { first: THIS, start: 22, split: true },
  { first: NEXT, start: 27, split: false }, { first: NEXT, start: 27, split: true },
])("follows the same Google instance from day $start without a local edit (split: $split)", ({ first, start, split }) => {
  const { client, go, asked, push } = home()
  const later = [at(34), at(41)] as const
  const old = { ...instance, start: at(start, 15), end: at(start, 16) }
  const sibling = { ...instance, id: "googlecalendar:studio:p:standup_20261223T230000Z", start: at(start + 1, 15), end: at(start + 1, 16) }
  const moved = { ...instance, start: at(35, 15), end: at(35, 16) }
  const read = (events: CalEvent[], checked_at: number, complete: boolean) => {
    const days = asked().at(-1)!
    push({ ...days, type: "calendar", part: "brain", calendars: [work], events, checks: [{ slug: work.source, status: "ok", checked_at }] })
    if (complete) push({ ...days, type: "calendar", part: "mac", calendars: [], events: [] })
  }
  go(first)
  read([old, sibling], Date.now() - MIN, true)
  go(later)
  read([moved], Date.now(), !split)
  go(first)
  push({ type: "error", id: asked().at(-1)!.id, error: "Not available" })
  expect(client.shown.calendarGrid!.events).toEqual([sibling])
  go(later)
  push({ type: "error", id: asked().at(-1)!.id, error: "Not available" })
  expect(client.shown.calendarGrid).toMatchObject({ events: [moved], unseen: split })
})

const observationCases = [
  { borrowed: false, split: true }, { borrowed: false, split: false },
  { borrowed: true, split: true }, { borrowed: true, split: false },
].flatMap(test => (["equal", "changed sibling", "reordered", "partial"] as const).map(churn => ({ ...test, churn })))

it.each(observationCases)("keeps the newest check per occurrence (borrowed: $borrowed, split: $split, $churn)", ({ borrowed, split, churn }) => {
  const { client, go, asked, push, pass } = home()
  const first = borrowed ? THIS : NEXT, later = [at(34), at(41)] as const
  const day = borrowed ? 22 : 27
  const old = { ...instance, start: at(day, 15), end: at(day, 16) }
  const sibling = { ...instance, id: "googlecalendar:studio:p:standup_20261223T230000Z", start: at(day + 1, 15), end: at(day + 1, 16) }
  const moved = { ...instance, start: at(35, 15), end: at(35, 16) }
  const rows = [old, sibling]
  const read = (events: CalEvent[], checked_at: number, writable: boolean, complete: boolean, status: "ok" | "partial" = "ok") => {
    const days = asked().at(-1)!
    push({ ...days, type: "calendar", part: "brain", calendars: [{ ...work, writable }], events: structuredClone(events),
      checks: [{ slug: work.source, status, checked_at }] })
    if (complete) push({ ...days, type: "calendar", part: "mac", calendars: [], events: [] })
  }
  const reopen = (range: readonly [number, number]) => {
    go(range)
    push({ type: "error", id: asked().at(-1)!.id, error: "Not available" })
    return client.shown.calendarGrid!
  }
  if (borrowed) act(() => client.refreshCalendar())
  else go(first)
  read(rows, Date.now() - 2 * MIN, true, true)
  go(first)
  const retained = client.shown.calendarGrid!.events
  expect(retained).toEqual(rows)
  read(rows, Date.now(), false, true)
  expect(client.shown.calendarGrid!.events).toBe(retained)
  const changed = churn === "changed sibling" ? { ...sibling, title: "Sibling updated" } : sibling
  const kept = churn === "reordered" ? [changed, old] : [old, changed]
  if (churn !== "equal") {
    const partial = churn === "partial"
    go(first)
    read(kept, Date.now() - 2 * MIN, true, !partial, partial ? "partial" : "ok")
    expect(client.shown.calendarGrid).toMatchObject({ events: kept, calendars: [{ writable: false }] })
  }
  go(later)
  read([moved], Date.now() - MIN, true, !split, churn === "partial" ? "partial" : "ok")
  expect(reopen(first)).toMatchObject({ events: kept, calendars: [{ writable: false }] })
  expect(reopen(later).events).toEqual([])
  pass(1)
  act(() => client.browseCalendar(...later, true))
  read([moved], Date.now(), true, !split)
  expect(reopen(first).events).toEqual([changed])
  expect(reopen(later)).toMatchObject({ events: [moved], calendars: [{ writable: true }] })
})

const interruptedCases = [
  { change: "title", split: true }, { change: "title", split: false },
  { change: "order", split: true }, { change: "order", split: false },
].flatMap(test => [false, true].map(borrowed => ({ ...test, borrowed })))

it.each(interruptedCases)("remembers a Brain-only check after paging away (borrowed: $borrowed, $change, later split: $split)", ({ borrowed, change, split }) => {
  const { client, go, asked, push, pass } = home()
  const later = [at(34), at(41)] as const
  const first = borrowed ? THIS : NEXT, day = borrowed ? 22 : 27
  const old = { ...instance, start: at(day, 15), end: at(day, 16) }
  const sibling = { ...instance, id: "googlecalendar:studio:p:standup_20261223T230000Z", start: at(day + 1, 15), end: at(day + 1, 16) }
  const moved = { ...old, start: at(35, 15), end: at(35, 16) }
  const mac = { ...work, id: "mac:team", source: "mac" }
  const local = { ...old, id: "mac:late@" + old.start, calendar: mac.id, title: "Late Mac row" }
  const rows = [old, sibling]
  const read = (events: CalEvent[], checked_at: number, writable: boolean, complete: boolean) => {
    const days = asked().at(-1)!
    push({ ...days, type: "calendar", part: "brain", calendars: [{ ...work, writable }], events: structuredClone(events),
      checks: [{ slug: work.source, status: "ok", checked_at }] })
    if (complete) push({ ...days, type: "calendar", part: "mac", calendars: [], events: [] })
    return days
  }
  const fail = () => push({ type: "error", id: asked().at(-1)!.id, error: "Not available" })
  const grid = () => client.shown.calendarGrid!
  const reopen = (range: readonly [number, number]) => { go(range); fail(); return grid() }
  if (borrowed) act(() => client.refreshCalendar())
  else go(first)
  read(rows, Date.now() - 2 * MIN, true, true)
  go(first)
  expect(grid()).toMatchObject({ events: rows, unseen: borrowed })
  const changed = change === "title" ? [old, { ...sibling, title: "Sibling updated" }] : [sibling, old]
  const abandoned = read(changed, Date.now(), false, false)
  expect(grid()).toMatchObject({ events: changed, calendars: [{ writable: false }], loading: true })
  go(later)
  fail()
  go(first)
  push({ ...abandoned, type: "calendar", part: "mac", calendars: [mac], events: [local] })
  expect(grid()).toMatchObject({ events: rows, calendars: [expect.objectContaining({ writable: false })], loading: true, unseen: borrowed })
  fail()
  go(later)
  read([moved], Date.now() - MIN, true, !split)
  expect(grid()).toMatchObject({ events: [], calendars: [{ writable: false }] })
  expect(reopen(first)).toMatchObject({ events: rows, calendars: [{ writable: false }], unseen: borrowed })
  expect(reopen(later).events).toEqual([])
  pass(1)
  act(() => client.browseCalendar(...later, true))
  read([moved], Date.now(), false, !split)
  expect(reopen(first).events).toEqual([sibling])
  expect(reopen(later)).toMatchObject({ events: [moved], calendars: [{ writable: false }], unseen: split })
  pass(1)
  act(() => client.browseCalendar(...later, true))
  read([moved], Date.now(), true, !split)
  expect(reopen(later)).toMatchObject({ events: [moved], calendars: [{ writable: true }], unseen: split })
})

it("expires Home rows on their original deadline after a Brain-only check and a stale move", () => {
  const { client, go, asked, push, pass } = home()
  const since = Date.now() - 59 * MIN
  const later = [at(34), at(41)] as const
  const moved = { ...standup, start: at(35, 15), end: at(35, 16) }
  act(() => client.refreshCalendar())
  push({ ...asked().at(-1)!, type: "calendar", calendars: [work], events: [standup], oldest_at: since,
    checks: [{ slug: work.source, status: "ok", checked_at: since }] })
  go(THIS)
  push({ ...asked().at(-1)!, type: "calendar", part: "brain", calendars: [{ ...work, writable: false }], events: [{ ...standup }],
    checks: [{ slug: work.source, status: "ok", checked_at: Date.now() }] })
  go(later)
  push({ ...asked().at(-1)!, type: "calendar", part: "brain", calendars: [work], events: [moved],
    checks: [{ slug: work.source, status: "ok", checked_at: Date.now() - MIN }] })
  expect(client.shown.calendarGrid!.events).toEqual([])
  go(THIS)
  push({ type: "error", id: asked().at(-1)!.id, error: "Not available" })
  pass(MIN - 1)
  expect(client.state.calendar?.events).toEqual([standup])
  expect(client.shown.calendarGrid).toMatchObject({ events: [standup], calendars: [{ writable: false }], unseen: true })
  pass(1)
  expect(client.state.calendar?.events ?? []).toEqual([])
  expect(client.shown.calendarGrid).toMatchObject({ events: [], unseen: true })
})

it.each([true, false])("expires a Home confirmation without retiring an independent Calendar row (checked in Calendar: %s)", independent => {
  const { client, go, asked, push, pass } = home()
  const moved = { ...standup, start: at(22, 16), end: at(22, 17) }
  const sibling = event("Sibling", at(22, 18))
  const frame = (events: CalEvent[]) => {
    const now = Date.now()
    push({ ...asked().at(-1)!, type: "calendar", calendars: [work], events, age: 0, oldest_at: now,
      checks: [{ slug: work.source, checked_at: now, status: "ok" }],
      calendar_evidence: { [work.id]: { list_at: now, events_from: now, events_at: now } } })
  }
  if (independent) {
    go(THIS)
    frame([standup, sibling])
  }
  act(() => client.edits.saved(standup, moved))
  pass(MIN)
  if (independent) {
    act(() => client.browseCalendar(...THIS, true))
    frame([moved, sibling])
    expect(client.shown.calendarGrid?.events).toEqual([moved, sibling])
    act(() => client.closeCalendarGrid())
  }
  pass(2 * MIN)
  act(() => client.refreshCalendar())
  frame([moved])
  push({ type: "connection", state: "offline" })
  pass(60 * MIN - 1)
  go(THIS)
  expect(client.shown.calendarGrid?.events).toContainEqual(moved)
  pass(1)
  expect(client.state.calendar?.events ?? []).not.toContainEqual(moved)
  go(THIS)
  expect(client.shown.calendarGrid?.events).toEqual(independent ? [moved, sibling] : [])
})

it.each([false, true].flatMap(writable => ["Home", "Calendar before Mac", "Calendar after Mac"].map(channel => ({ writable, channel }))))(
  "takes a dated $channel permission change without fresh event rows (writable: $writable)",
  ({ writable, channel }) => {
    const { client, go, asked, push, pass } = home()
    const source = { ...work, writable: !writable }
    const grid = () => client.shown.calendarGrid!
    const held = () => client.grid.held(kickoff, grid().calendars, grid().saved)
    go(NEXT)
    const first = asked().at(-1)!, checked = Date.now()
    push({ ...first, type: "calendar", calendars: [source], events: [kickoff],
      checks: [{ slug: work.source, status: "ok", checked_at: checked }],
      calendar_evidence: { [work.id]: { list_at: checked, events_from: checked, events_at: checked } } })
    expect(grid()).toMatchObject({ events: [kickoff], calendars: [source], unseen: false, loading: false })
    expect(held()).toBe(false)

    pass(MIN)
    if (channel !== "Home") act(() => client.browseCalendar(...NEXT, true))
    const { from, to } = client.state.calendar!
    const request = channel === "Home" ? { from, to } : { ...asked().at(-1)!, part: "brain" as const }
    const changed = { ...source, writable }, list_at = Date.now()
    const mac = () => push({ ...asked().at(-1)!, type: "calendar", part: "mac", calendars: [], events: [] })
    if (channel === "Calendar after Mac") mac()
    push({ ...request, type: "calendar", events: [], calendars: [changed], age: 0, oldest_at: list_at,
      checks: [{ slug: work.source, status: "failed", checked_at: list_at }],
      calendar_evidence: { [work.id]: { list_at } }, incomplete: ["Google Calendar"] })
    if (channel === "Calendar before Mac") mac()
    if (channel === "Home") {
      expect(grid()).toMatchObject({ events: [kickoff], calendars: [changed], loading: true })
      const followUp = asked().at(-1)!
      expect(followUp).toMatchObject({ from: NEXT[0], to: NEXT[1] })
      push({ type: "error", id: followUp.id, error: "Not available" })
    }
    expect(grid()).toMatchObject({ events: [kickoff], calendars: [changed], unseen: false, loading: false })
    expect(held()).toBe(false)

    if (channel === "Home") push({ type: "connection", state: "offline" })
    go(NEXT)
    if (channel !== "Home") push({ type: "error", id: asked().at(-1)!.id, error: "Not available" })
    expect(grid()).toMatchObject({ events: [kickoff], calendars: [changed] })
  },
)

it("strict Grid failures update only the matching display permission without renewing a saved week", () => {
  const { client, go, asked, push, pass } = home()
  const grid = () => client.shown.calendarGrid!
  const source = { ...work, connection_key: "primary" }
  go(NEXT)
  const request = asked().at(-1)!, before = Date.now() - 4 * MIN
  push({ ...request, type: "calendar", calendars: [source], events: [kickoff], age: 4 * MIN,
    calendar_evidence: { [source.id]: { list_at: before, events_from: before, events_at: before } } })
  const cached = grid()
  const freshness = client.state.stale.calendar
  pass(2 * MIN)
  const error = (proposed: boolean, at: number, account = source.connection_key, id = asked().at(-1)!.id) =>
    push({ type: "error", id, error: "Events unavailable",
      calendar_permissions: [{ id: source.id, source: "googlecalendar", connection_key: account, writable: proposed, list_at: at }] })
  act(() => client.grid.again())
  const strict = asked().at(-1)!
  expect(strict.check_today).toBe(true)
  error(false, Date.now(), source.connection_key, request.id)
  expect(grid().calendars[0].writable).toBe(true)
  error(false, Date.now(), "different")
  expect(grid().calendars[0].writable).toBe(true)
  act(() => client.grid.again())
  expect(asked().at(-1)!.id).not.toBe(strict.id)
  const revoked = Date.now()
  error(false, revoked)
  expect(grid().calendars[0].writable).toBe(false)
  for (const at of [revoked - 1, revoked]) {
    act(() => client.grid.again())
    error(true, at)
    expect(grid().calendars[0].writable).toBe(false)
  }
  expect(grid()).toMatchObject({ saved: cached.saved, unseen: cached.unseen, loading: false })
  expect(grid().events).toBe(cached.events)
  expect(client.grid.held(grid().events[0], grid().calendars, grid().saved)).toBe(false)
  expect(client.state.errors["load-grid"]).toBe("Events unavailable")
  expect(client.state.stale.calendar).toBe(freshness)
})

const authorityCases = [false, true].flatMap(evidence => [false, true].map(revokedInHome => ({ evidence, revokedInHome })))

it.each(authorityCases)(
  "borrows Home rows with the newest calendar permission (evidence: $evidence, revoked in Home: $revokedInHome)",
  ({ evidence, revokedInHome }) => {
    const { client, go, asked, push, pass } = home()
    const read = (events: CalEvent[], writable: boolean) => {
      const days = asked().at(-1)!, checked_at = Date.now()
      push({ ...days, type: "calendar", part: "mac", calendars: [], events: [] })
      push({ ...days, type: "calendar", part: "brain", calendars: [{ ...work, writable }], events,
        checks: [{ slug: work.source, status: "ok", checked_at }], age: 0, oldest_at: checked_at,
        ...(evidence && { calendar_evidence: { [work.id]: { list_at: checked_at, events_at: checked_at } } }) })
    }
    const homeRead = (writable: boolean) => {
      act(() => client.refreshCalendar())
      read([standup], writable)
    }
    const gridRead = (writable: boolean) => {
      go(NEXT)
      read([], writable)
      act(() => client.closeCalendarGrid())
    }
    pass(1)
    if (revokedInHome) gridRead(true)
    else homeRead(true)
    pass(1)
    if (revokedInHome) homeRead(false)
    else gridRead(false)
    const reopen = () => {
      go(THIS)
      push({ type: "error", id: asked().at(-1)!.id, error: "Not available" })
      return client.shown.calendarGrid
    }
    expect(reopen()).toMatchObject({ events: [standup], calendars: [{ id: work.id, writable: false }], unseen: true, loading: false })
    pass(1)
    gridRead(true)
    expect(reopen()).toMatchObject({ events: [standup], calendars: [{ id: work.id, writable: true }], unseen: true, loading: false })
  },
)

it.each([false, true].flatMap(evidence => [false, true].map(split => ({ evidence, split }))))(
  "a newer calendar list cannot undo a newer placement (evidence: $evidence, later split: $split)",
  ({ evidence, split }) => {
    const { client, go, asked, push, pass } = home()
    const later = [at(34), at(41)] as const
    const old = { ...instance, start: at(27, 15), end: at(27, 16) }
    const moved = { ...old, start: at(35, 15), end: at(35, 16) }
    const frame = (events: CalEvent[], list_at: number, events_at: number, writable: boolean, complete: boolean) => {
      const days = asked().at(-1)!
      push({ ...days, type: "calendar", part: "brain", calendars: [{ ...work, writable }], events: structuredClone(events),
        checks: [{ slug: work.source, status: "ok", checked_at: Math.max(list_at, events_at) }],
        age: Date.now() - events_at, oldest_at: Math.min(list_at, events_at),
        ...(evidence && { calendar_evidence: { [work.id]: { list_at, events_at } } }) })
      if (complete) push({ ...days, type: "calendar", part: "mac", calendars: [], events: [] })
    }
    const grid = () => client.shown.calendarGrid!
    const fail = () => push({ type: "error", id: asked().at(-1)!.id, error: "Not available" })
    go(NEXT)
    const oldAt = Date.now()
    frame([old], oldAt, oldAt, true, true)
    pass(MIN)
    go(later)
    const movedAt = Date.now()
    pass(1)
    frame([moved], oldAt, movedAt, true, true)
    expect(grid().events).toEqual([moved])
    act(() => client.closeCalendarGrid())
    pass(MIN)
    act(() => client.refreshCalendar())
    const listAt = Date.now()
    frame([], listAt, listAt, false, true)
    go(NEXT)
    frame([old], listAt, oldAt, false, !split)
    expect(grid()).toMatchObject({ events: [], calendars: [{ writable: false }] })
    go(later)
    fail()
    expect(grid()).toMatchObject({ events: [moved], calendars: [{ writable: false }] })
    pass(1)
    go(NEXT)
    const movedBackAt = Date.now()
    frame([old], listAt, movedBackAt, false, true)
    expect(grid()).toMatchObject({ events: [old], calendars: [{ writable: false }] })
    go(later)
    fail()
    expect(grid().events).toEqual([])
    pass(1)
    go(NEXT)
    frame([old], Date.now(), movedBackAt, true, true)
    expect(grid()).toMatchObject({ events: [old], calendars: [{ writable: true }] })
  },
)

const retries = ["moved", "stayed", "still ambiguous", "stale complete omission", "partial omission", "partial omission, Mac first", "partial with the move", "current-wire mixed placement"]
it.each(retries)("checks overlapping legacy placement bounds once: %s", result => {
  const { client, go, asked, push, pass } = home()
  const later = [at(34), at(41)] as const
  const a = { ...instance, start: at(27, 15), end: at(27, 16) }
  const b = { ...a, start: at(35, 15), end: at(35, 16) }
  const oldest_at = Date.now()
  const checked_at = oldest_at + 2 * MIN
  const proof = { age: 2 * MIN, oldest_at, checks: [{ slug: work.source, status: "ok" as const, checked_at }] }
  pass(MIN)
  go(NEXT)
  const first = asked().at(-1)!
  push({ ...first, type: "calendar", calendars: [work], events: [a], age: 0, oldest_at: Date.now(),
    checks: [{ slug: work.source, status: "ok", checked_at: Date.now() }] })

  pass(3 * MIN)
  go(later)
  const cached = asked().at(-1)!
  const mixed = result === "current-wire mixed placement"
  push({ ...cached, type: "calendar", part: "brain", calendars: [work], events: [b], ...proof,
    ...(mixed && { checks: [{ ...proof.checks[0], status: "partial" }], calendar_evidence: { [work.id]: {
      list_at: checked_at, events_from: oldest_at, events_at: checked_at,
    } } }) })
  expect(client.shown.calendarGrid).toMatchObject({ events: [], unseen: true, loading: true })
  const retry = asked().at(-1)!
  expect(retry.id).not.toBe(cached.id)
  expect(retry).toMatchObject({ from: later[0], to: later[1], check_today: true, open: true })
  push({ ...cached, type: "calendar", part: "mac", calendars: [], events: [] })
  expect(client.shown.calendarGrid?.loading).toBe(true)

  const partial = mixed || result.startsWith("partial"), stale = result === "stale complete omission"
  const unresolved = mixed || stale || result.startsWith("partial omission")
  const moved = result === "moved" || result === "partial with the move"
  const macFirst = result === "partial omission, Mac first"
  const fresh = (status: "ok" | "partial") => ({
    age: 1, oldest_at, checks: [{ slug: work.source, status, checked_at: Date.now() }],
    ...(status === "partial" && { incomplete: ["Google Calendar"] }),
  })
  const mac = () => push({ ...retry, type: "calendar", part: "mac", calendars: [], events: [] })
  if (macFirst) mac()
  push({ ...retry, type: "calendar", part: "brain", calendars: [work], events: unresolved || result === "stayed" ? [] : [b],
    ...(result === "still ambiguous" ? proof : stale
      ? { age: 3 * MIN - 1, oldest_at: oldest_at + MIN + 1,
        checks: [{ slug: work.source, status: "ok" as const, checked_at: oldest_at + MIN + 1 }] }
      : fresh(partial ? "partial" : "ok")),
    ...(partial && moved && { calendar_evidence: { [work.id]: { list_at: Date.now(), events_at: Date.now() } } }) })
  if (!macFirst) mac()
  expect(client.shown.calendarGrid).toMatchObject({
    events: moved ? [b] : [], unseen: unresolved || result === "still ambiguous", loading: false,
  })
  pass(1100)
  expect(asked().at(-1)?.id).toBe(retry.id)
  go(NEXT)
  push({ type: "error", id: asked().at(-1)!.id, error: "Not available" })
  expect(client.shown.calendarGrid?.events).toEqual(moved ? [] : [a])

  if (unresolved) {
    go(later)
    expect(client.shown.calendarGrid?.unseen).toBe(true)
    push({ ...asked().at(-1)!, type: "calendar", calendars: [work], events: [], ...fresh("partial") })
    expect(client.shown.calendarGrid).toMatchObject({ events: [], unseen: true, loading: false })
    act(() => client.browseCalendar(...later, true))
    push({ ...asked().at(-1)!, type: "calendar", calendars: [work], events: [b], ...fresh("ok") })
    expect(client.shown.calendarGrid).toMatchObject({ events: [b], unseen: false, loading: false })
  }
})

it.each(["earlier", "same time", "later", "unrelated", "fresh reread", "equal reread", "unrelated reread"])("only clears a pending placement when a confirmation settles it: %s", result => {
  const { client, go, asked, push, pass } = home()
  const later = [at(34), at(41)] as const, third = [at(41), at(48)] as const
  const a = { ...instance, start: at(27, 15), end: at(27, 16) }
  const b = { ...a, start: at(35, 15), end: at(35, 16) }
  const c = { ...a, ...(result === "unrelated" && { id: kickoff.id }), start: at(42, 15), end: at(42, 16) }
  const origin = Date.now()
  const read = (events: CalEvent[], from: number, at: number, partial = false) => {
    const reply = asked().at(-1)!
    push({ ...reply, type: "calendar", part: "brain", calendars: [work], events,
      checks: [{ slug: work.source, status: partial ? "partial" : "ok", checked_at: at }],
      calendar_evidence: { [work.id]: { list_at: Date.now(), events_from: from, events_at: at } },
      ...(partial && { incomplete: ["Google Calendar"] }) })
    push({ ...reply, type: "calendar", part: "mac", calendars: [], events: [] })
  }
  pass(MIN)
  go(NEXT)
  read([a], Date.now(), Date.now())
  pass(MIN)
  const latest = Date.now()
  go(later)
  const cached = asked().at(-1)!
  read([b], origin, latest, true)
  const retry = asked().at(-1)!
  expect(retry.id).not.toBe(cached.id)
  expect(retry).toMatchObject({ from: later[0], to: later[1], check_today: true, open: true })
  pass(MIN)
  read([], Date.now(), Date.now(), true)
  expect(asked().at(-1)?.id).toBe(retry.id)
  expect(client.shown.calendarGrid).toMatchObject({ events: [], unseen: true, loading: false })

  go(third)
  const checked = result === "later" ? Date.now() : result === "same time" ? latest : latest - MIN / 2
  read([c], checked, checked)
  expect(client.shown.calendarGrid).toMatchObject({ events: [c], unseen: false, loading: false })
  if (result.endsWith("reread")) {
    act(() => client.browseCalendar(...third, true))
    const confirmedAt = result === "equal reread" ? latest : Date.now()
    read([result === "unrelated reread" ? { ...c, id: kickoff.id } : c], confirmedAt, confirmedAt)
  }
  go(later)
  const next = asked().at(-1)!
  read([], Date.now(), Date.now(), true)
  expect(asked().at(-1)?.id).toBe(next.id)
  expect(client.shown.calendarGrid).toMatchObject({ events: [], unseen: result !== "later" && result !== "fresh reread", loading: false })

  if (result === "earlier") {
    pass(1)
    act(() => client.browseCalendar(...later, true))
    read([b], Date.now(), Date.now())
    expect(client.shown.calendarGrid).toMatchObject({ events: [b], unseen: false, loading: false })
    go(third)
    push({ type: "error", id: asked().at(-1)!.id, error: "Not available" })
    expect(client.shown.calendarGrid?.events).toEqual([])
  }
})

it.each(["newer", "first half", "omitted", "older", "failed", "calendar", "account", "provider", "repeats", "series"])(
  "only retires a confirmed move for a newer placement of that event (%s)", reply => {
    const { client, go, answer, asked, push } = home()
    const later = [at(34), at(41)] as const
    const original = reply === "repeats" || reply === "series" ? instance : standup
    const moved = { ...original, start: at(27, 15), end: at(27, 16) }
    go(THIS)
    answer([original])
    act(() => { client.edits.saved(original, moved); client.refreshCalendar() })
    answer([])
    go(NEXT)
    const check = { slug: work.source, status: "ok" as const, checked_at: Date.now() - MIN }
    const read = asked().at(-1)!
    push({ ...read, type: "calendar", part: "brain", calendars: [work], events: [moved], checks: [check] })
    push({ ...read, type: "calendar", part: "mac", calendars: [], events: [] })
    go(later)
    const source = reply === "account" ? { ...work, connection_key: "other" } :
      reply === "provider" ? { ...work, source: "outlook" } : reply === "calendar" ? { ...work, id: "personal" } : work
    const next = { ...moved, calendar: source.id, start: at(35, 15), end: at(35, 16) }
    if (reply === "series") next.id = "googlecalendar:studio:p:standup_20261229T230000Z"
    const days = asked().at(-1)!
    push({ ...days, type: "calendar", part: "brain", calendars: reply === "calendar" ? [work, source] : [source],
      events: reply === "omitted" ? [] : [next], checks: [{ slug: source.source, status: reply === "failed" ? "failed" : "ok",
        checked_at: check.checked_at + (reply === "older" ? -1 : 1) }] })
    if (reply !== "first half") push({ ...days, type: "calendar", part: "mac", calendars: [], events: [] })
    const reopen = (range: readonly [number, number]) => {
      go(range)
      push({ type: "error", id: asked().at(-1)!.id, error: "Not available" })
      return client.shown.calendarGrid!.events
    }
    const differentOwner = reply === "account" || reply === "provider"
    const changed = reply === "newer" || reply === "first half" || reply === "repeats"
    expect(reopen(NEXT)).toEqual(changed || differentOwner ? [] : [moved])
    expect(reopen(later)).toEqual(["omitted", "older", "failed"].includes(reply) ? [] : [next])
    if (differentOwner) {
      go(THIS)
      push({ ...asked().at(-1)!, type: "calendar", calendars: [work], events: [] })
      expect(reopen(NEXT)).toEqual([moved])
    }
  },
)

it("stops borrowing a move once its source answers, even if the other half hasn't arrived", () => {
  const { client, go, answer, asked, push, titles } = home()
  go(THIS)
  answer([standup])
  act(() => client.edits.saved(standup, { start: at(28, 15), end: at(28, 16) }))
  go(NEXT)
  expect(titles()).toEqual(["Standup"])
  push({ ...asked()[0], type: "calendar", part: "brain", calendars: [work], events: [] })
  expect(titles()).toEqual([])
  go(THIS)
  go(NEXT)
  expect(titles()).toEqual([])
})

it("doesn't bring a move back after a month refresh contradicts it before the local half arrives", () => {
  const { client, go, answer, asked, push, titles } = home()
  go(MONTH)
  answer([standup])
  act(() => { client.edits.saved(standup, { start: at(28, 15), end: at(28, 16) }); client.refreshCalendar() })
  const read = asked().find(m => m.from === MONTH[0])!
  push({ ...read, type: "calendar", part: "brain", calendars: [work], events: [] })
  expect(titles()).toEqual([])
  go(NEXT)
  push({ type: "error", id: asked().at(-1)!.id, error: "Not available" })
  expect(titles()).toEqual([])
})

it("keeps a confirmed move from Home when neither the first grid read nor the destination loads", () => {
  const { client, go, answer, asked, push, titles } = home()
  go(THIS)
  push({ type: "error", id: asked()[0].id, error: "Not available" })
  expect(titles()).toEqual(["Standup"])
  act(() => { client.edits.saved(standup, { start: at(28, 15), end: at(28, 16) }); client.refreshCalendar() })
  answer([])
  go(NEXT)
  const [read] = asked()
  push({ ...read, type: "calendar", part: "mac", calendars: [], events: [] })
  push({ type: "error", id: read.id, error: "Not available" })
  expect(client.shown.calendarGrid).toMatchObject({ loading: false, saved: ["brain"], events: [{ ...standup, start: at(28, 15), end: at(28, 16) }] })
})

it("doesn't borrow a contradicted move from outside Home's days while its refresh is pending", () => {
  const { client, go, asked, push, titles } = home()
  go(MONTH)
  push({ type: "error", id: asked()[0].id, error: "Not available" })
  expect(titles()).toEqual(["Standup"])
  act(() => { client.edits.saved(standup, { start: at(28, 15), end: at(28, 16) }); client.refreshCalendar() })
  const [today, month] = asked().slice(-2)
  push({ ...month, type: "calendar", part: "brain", calendars: [work], events: [] })
  go(NEXT)
  expect(titles()).toEqual([])
  push({ ...today, type: "calendar", calendars: [work], events: [] })
  push({ type: "error", id: asked().at(-1)!.id, error: "Not available" })
  expect(titles()).toEqual([])
})

it.each([{ days: NEXT }, { days: MONTH }])("keeps a move read-only when Home refreshes only its original days ($days)", ({ days }) => {
  const { client, go, asked, push } = home()
  go(THIS)
  push({ type: "error", id: asked()[0].id, error: "Not available" })
  act(() => { client.edits.saved(standup, { start: at(28, 15), end: at(28, 16) }); client.refreshCalendar() })
  const [today] = asked().slice(-2)
  go(days)
  const read = asked().at(-1)!
  push({ ...today, type: "calendar", calendars: [work], events: [] })
  push({ type: "error", id: read.id, error: "Not available" })
  expect(client.shown.calendarGrid).toMatchObject({ loading: false, saved: ["brain"], events: [{ id: standup.id, start: at(28, 15) }] })
})

it.each(["pending", "confirmed", "local only"])("doesn't borrow an in-range move after a contradictory half (Home: %s)", reply => {
  const { client, go, asked, push, titles } = home()
  go(MONTH)
  push({ type: "error", id: asked()[0].id, error: "Not available" })
  const moved = { ...standup, start: at(23, 15), end: at(23, 16) }
  act(() => { client.edits.saved(standup, moved); client.refreshCalendar() })
  const [today, month] = asked().slice(-2)
  if (reply === "confirmed") push({ ...today, type: "calendar", calendars: [work], events: [moved] })
  push({ ...month, type: "calendar", part: "brain", calendars: [work], events: [] })
  if (reply === "local only") push({ ...today, type: "calendar", part: "mac", calendars: [], events: [] })
  go(THIS)
  expect(titles()).toEqual([])
  if (reply !== "confirmed") push({ ...today, type: "calendar", calendars: [work], events: [] })
  push({ type: "error", id: asked().at(-1)!.id, error: "Not available" })
  expect(titles()).toEqual([])
})

it.each(["failed", "older", "newer"])("keeps a provider rejection through local Undo until a newer confirmation (%s)", reply => {
  const { client, go, asked, pass, push, titles } = home()
  const remy = { ...work, id: "remy", source: "remy" }
  const calendars = [work, remy]
  const local = { ...event("Local", at(23, 10)), calendar: remy.id }
  const moved = { ...standup, start: at(23, 15), end: at(23, 16) }
  const fail = () => push({ type: "error", id: asked().at(-1)!.id, error: "Not available" })
  go(MONTH)
  fail()
  act(() => { client.edits.saved(standup, moved); client.refreshCalendar() })
  const [today, month] = asked().slice(-2)
  const check = { slug: work.source, status: "ok" as const, checked_at: Date.now() }
  const older = { ...check, checked_at: check.checked_at - MIN }
  push({ ...today, type: "calendar", calendars, events: [moved, local], checks: [older] })
  push({ ...month, type: "calendar", part: "brain", calendars, events: [local], checks: [check] })
  go(THIS)
  fail()
  expect(titles()).toEqual(["Local"])
  pass(6 * MIN)
  push({ type: "calendar", from: today.from, to: today.to, calendars, events: [],
    checks: [{ ...check, status: "partial", checked_at: Date.now() }] })
  expect(titles()).toEqual([])
  const [retry, grid] = asked().slice(-2)
  push({ type: "error", id: grid.id, error: "Not available" })
  if (reply === "failed") push({ type: "error", id: retry.id, error: "Not available" })
  else push({ ...retry, type: "calendar", calendars, events: [{ ...moved, notes: reply }],
    checks: [reply === "older" ? older : { ...check, checked_at: Date.now() }] })
  go(THIS)
  fail()
  expect(titles()).toEqual(reply === "newer" ? ["Standup"] : [])
  if (reply === "newer") {
    const days = client.shown.calendarGrid!
    expect(days.events[0].notes).toBe("newer")
    expect(client.grid.held(days.events[0], days.calendars, days.saved)).toBe(false)
  }
})

it.each([-1, 1])("orders a late Home confirmation against the grid check (%i)", delta => {
  const { client, go, asked, push, titles } = home()
  go(MONTH)
  push({ type: "error", id: asked()[0].id, error: "Not available" })
  const moved = { ...standup, start: at(23, 15), end: at(23, 16) }
  act(() => { client.edits.saved(standup, moved); client.refreshCalendar() })
  const [today, month] = asked().slice(-2)
  const check = { slug: work.source, status: "ok" as const, checked_at: Date.now() - MIN }
  push({ ...month, type: "calendar", part: "brain", calendars: [work], events: [], checks: [check] })
  go(THIS)
  const week = asked().at(-1)!
  push({ ...today, type: "calendar", calendars: [{ ...work }], events: [moved], checks: [{ ...check, checked_at: check.checked_at + delta }] })
  push({ type: "error", id: week.id, error: "Not available" })
  expect(titles()).toEqual(delta > 0 ? ["Standup"] : [])
  go(THIS)
  expect(titles()).toEqual(delta > 0 ? ["Standup"] : [])
})

it("doesn't borrow an old move or unrelated events from an invalidated range", () => {
  const { client, go, answer, pass, titles } = home()
  go(NEXT)
  answer([kickoff])
  go(THIS)
  answer([standup])
  act(() => { client.edits.saved(standup, { start: at(28, 15), end: at(28, 16) }); client.refreshCalendar() })
  answer([])
  go(NEXT)
  expect(titles()).toEqual(["Standup"])
  go(THIS)
  answer([])
  pass(6 * MIN)
  go(NEXT)
  expect(titles()).toEqual([])
})

it("asks an older Brain once for a week he comes back to, though it keeps saying the old time", () => {
  const { go, answer, pass, asked, sent } = home({ older: true })
  const old = Date.now() - 16 * MIN
  for (let trip = 0; trip < 4; trip++) {
    go(NEXT)
    answer([kickoff], Date.now() - old)
    pass(1500)
    answer([kickoff])
    go(THIS)
    answer([standup])
    pass(1500)
  }
  expect(asked()).toEqual([])
  expect(sent.filter(m => m.type === "calendar.get" && m.from === NEXT[0] && m.check_today)).toHaveLength(1)
})

it("keeps the weeks he has seen past what Year brought", () => {
  const { go, answer, push, titles } = home()
  const later = [at(34), at(41)] as const, trip = event("Trip", at(36, 9))
  go(later)
  answer([trip])
  go([new Date(2026, 6, 1).getTime(), at(60)])
  answer([])
  push({ type: "connection", state: "offline" })
  go(later)
  expect(titles()).toEqual(["Trip"])
})

it("shows a week he has seen at once after the Mac's own calendars change", () => {
  const { client, go, answer, push, titles } = home()
  go(NEXT)
  answer([kickoff])
  go(THIS)
  answer([standup])
  push({ type: "calendar", part: "mac", from: THIS[0], to: THIS[1], calendars: [], events: [] })
  answer([standup])
  go(NEXT)
  expect(titles()).toEqual(["Kickoff"])
  expect(client.state.calendarGrid!.unseen).toBe(false)
})

it("doesn't show his own change undone when the week was being read as he made it", () => {
  const { client, go, answer, asked, push, titles } = home()
  go(NEXT)
  const [read] = asked()
  act(() => { void client.edits.save({ ...kickoff, start: kickoff.start + 180 * MIN, end: kickoff.end + 180 * MIN }) })
  push({ type: "calendar", id: read.id, from: read.from, to: read.to, calendars: [work], events: [kickoff], age: 0 })
  go(THIS)
  answer([standup])
  go(NEXT)
  expect(titles()).toEqual([])
})
