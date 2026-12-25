// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { CalEvent, CalendarSource, Inbound, Mark, Outbound } from "@/bridge/types"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { CalendarView } from "./calendar"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() }) }))

const HOUR = 3_600_000
const at = (month: number, day: number, hour = 0, year = 2026) => new Date(year, month - 1, day, hour).getTime()
const work: CalendarSource = { id: "work", name: "Studio", source: "googlecalendar", writable: true, shown: true, color: "#507EEC" }
const local: CalendarSource = { id: "mac:home", name: "Home", source: "mac", writable: true, shown: true, color: "#507EEC" }
const timed = (start: number, kind?: number): Mark => kind ? [start, start + HOUR, kind] : [start, start + HOUR]

const cleanup: (() => void)[] = []
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(at(12, 22, 11)) })
afterEach(() => { cleanup.splice(0).forEach(fn => fn()); vi.useRealTimers(); vi.restoreAllMocks() })

function open() {
  const sent: Outbound[] = []
  let receive!: (m: Inbound) => void
  const client = new RemyClient({ send: m => sent.push(m), subscribe: fn => { receive = fn; return () => {} } })
  client.start()
  const push = (message: Inbound) => act(() => receive(message))
  push({ type: "connection", state: "online" })
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  act(() => root.render(<TooltipProvider><RemyProvider client={client}><CalendarView /></RemyProvider></TooltipProvider>))
  cleanup.push(() => { act(() => root.unmount()); el.remove(); client.dispose() })
  const reads = () => sent.filter(m => m.type === "calendar.get")
  const years = () => reads().filter(m => m.year)
  const press = (key: string) => act(() => { (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })) })
  const click = (name: string) => act(() => [...el.querySelectorAll("button")].find(b => b.textContent === name)!.click())
  /** Answers one read of a year with these marks. */
  const answer = (read: ReturnType<typeof reads>[number], marks: Mark[] | undefined, extra: object = {}) => push({ type: "calendar", id: read.id, from: read.from, to: read.to,
    calendars: [work], events: [], marks: marks ? { work: marks.filter(([start, end]) => end > read.from && start < read.to) } : {}, incomplete: [], ...extra })
  const dots = () => [...el.querySelectorAll<HTMLElement>("button[data-date]")].filter(b => b.querySelector("span[aria-hidden]")).map(b => b.dataset.date)
  const text = () => el.textContent!
  const pass = (ms: number) => act(() => { vi.advanceTimersByTime(ms) })
  return { client, el, sent, push, reads, years, press, click, answer, dots, text, pass }
}

const NOVEMBER = at(11, 1), JANUARY = at(1, 1), END = at(1, 1, 0, 2027)
const marks: Mark[] = [timed(at(1, 5, 9)), [at(6, 10), at(6, 13), 1], timed(at(8, 4, 9)), timed(at(8, 5, 9), 2), timed(at(11, 20, 9)), timed(at(12, 30, 9))]

it("reads the months around now first, then the rest, and dots every day with events, whole days on their own", () => {
  const { years, press, answer, dots, text } = open()
  expect(years()).toEqual([])
  press("y")
  expect(years()).toMatchObject([{ from: NOVEMBER, to: END }])
  expect(text()).toContain("Loading events…")
  answer(years()[0], marks)
  expect(dots()).toEqual(["2026-11-20", "2026-12-30"])
  expect(years()[1]).toMatchObject({ from: JANUARY, to: NOVEMBER })
  expect(text()).toContain("Loading events…")
  answer(years()[1], marks)
  expect(dots()).toEqual(["2026-01-05", "2026-06-10", "2026-06-11", "2026-06-12", "2026-08-04", "2026-08-05", "2026-11-20", "2026-12-30"])
  expect(text()).not.toContain("Loading events…")
  expect(years()).toHaveLength(2)
})

it("shows a year he comes back to at once, without saying it is loading, and with days read since", () => {
  const { client, years, reads, press, push, answer, dots, text } = open()
  press("y")
  answer(years()[0], marks)
  answer(years()[1], marks)
  const all = dots()
  press("w")
  expect(client.state.calendarYear).toBe(null)
  const week = reads().at(-1)!
  const added: CalEvent = { id: "new", calendar: "work", title: "New", start: at(12, 23, 9), end: at(12, 23, 10) }
  push({ type: "calendar", id: week.id, from: week.from, to: week.to, calendars: [work], events: [added], age: 0 })
  press("y")
  expect(dots()).toEqual([...all.slice(0, -1), "2026-12-23", "2026-12-30"])
  expect(text()).not.toContain("Loading events…")
})

it("keeps a moved event's dot when days asked for before the move come after all", () => {
  const { client, sent, years, reads, press, push, answer, dots } = open()
  press("y")
  answer(years()[0], marks)
  answer(years()[1], marks)
  press("w")
  const week = reads().at(-1)!
  const swim: CalEvent = { id: "swim", calendar: "work", title: "Swim", start: at(12, 22, 9), end: at(12, 22, 10) }
  const late = (read: typeof week, events: CalEvent[]) => push({ type: "calendar", id: read.id, from: read.from, to: read.to, calendars: [work], events, age: 0 })
  late(week, [swim])
  act(() => client.refreshCalendar())
  const old = reads().filter((read) => read.from === week.from).at(-1)!
  act(() => client.edits.save({ ...swim, start: at(12, 23, 9), end: at(12, 23, 10) }))
  push({ type: "calendar", id: sent.find(m => m.type === "calendar.update")!.id, from: week.from, to: week.to, calendars: [work], events: [] })
  press("y")
  expect(dots()).toContain("2026-12-23")
  late(old, [swim])
  expect(dots()).toContain("2026-12-23")
  expect(dots()).not.toContain("2026-12-22")
})

it("puts what today's own check finds in the year he leaves open, without reading the year again", () => {
  const { years, reads, press, push, answer, dots, pass } = open()
  const tomorrow: CalEvent = { id: "new", calendar: "work", title: "New", start: at(12, 23, 9), end: at(12, 23, 10) }
  const checked = (events: CalEvent[]) => { const { id, from, to } = reads().at(-1)!; push({ type: "calendar", id, from, to, calendars: [work], events, incomplete: [], age: 0 }) }
  checked([])
  press("y")
  answer(years()[0], marks)
  answer(years()[1], marks)
  expect(dots()).not.toContain("2026-12-23")
  for (let i = 0; i < 3; i++) { pass(15 * 60_000 + 1000); checked([tomorrow]) }
  expect(dots()).toContain("2026-12-23")
  expect(dots()).toHaveLength(9)
  expect(years()).toHaveLength(2)
})

it("says so when part of a year couldn't be read, keeps what came, and Retry asks for it again", () => {
  const { client, years, press, click, answer, dots, text } = open()
  press("y")
  answer(years()[0], marks)
  answer(years()[1], undefined, { incomplete: ["Google Calendar"] })
  expect(dots()).toEqual(["2026-11-20", "2026-12-30"])
  expect(text()).toContain("Couldn’t read all of 2026, so some days with events may have no dot.")
  expect(text()).not.toContain("Loading events…")
  click("Retry")
  expect(years()[2]).toMatchObject({ from: NOVEMBER, retry: true })
  expect(dots()).toEqual(["2026-11-20", "2026-12-30"])
  answer(years()[2], marks)
  answer(years()[3], marks)
  expect(dots()).toHaveLength(8)
  expect(client.state.errors["load-year"]).toBeUndefined()
})

it("says so when the read fails, and nothing about it stays once he pages to another year", () => {
  const { client, years, press, push, click, text, pass } = open()
  press("y")
  for (const n of [0, 1]) push({ type: "error", id: years()[n].id!, error: "Google Calendar didn't answer." })
  expect(text()).toContain("Google Calendar didn't answer.")
  expect(text()).not.toContain("Loading events…")
  click("Next year")
  expect(client.state.errors["load-year"]).toBeUndefined()
  expect(text()).toContain("Loading events…")
  pass(500)
  expect(years()[2]).toMatchObject({ from: END, to: at(1, 1, 0, 2028) })
})

it("reads no year he only pages past", () => {
  const { years, press, click, answer, pass } = open()
  press("y")
  answer(years()[0], marks)
  answer(years()[1], marks)
  for (let i = 0; i < 4; i++) { click("Next year"); pass(200) }
  pass(1000)
  expect(years().slice(2)).toMatchObject([{ from: at(1, 1, 0, 2030) }])
})

it("adds the Mac's own calendars, and waits for both halves before it goes on", () => {
  const { years, press, push, answer, dots } = open()
  press("y")
  const mac = (read: Outbound & { type: "calendar.get" }, events: CalEvent[]) => push({ type: "calendar", id: read.id!, part: "mac", from: read.from, to: read.to, calendars: [local], events })
  mac(years()[0], [{ id: "mac:trip", calendar: "mac:home", title: "Trip", start: at(12, 26), end: at(12, 28) - 1000, all_day: true }])
  expect(dots()).toEqual(["2026-12-26", "2026-12-27"])
  expect(years()).toHaveLength(1)
  answer(years()[0], marks, { part: "brain" })
  expect(dots()).toEqual(["2026-11-20", "2026-12-26", "2026-12-27", "2026-12-30"])
  expect(years()).toHaveLength(2)
})

it("hides the dots of a calendar he turns off", () => {
  const { years, press, answer, dots, client, push, sent } = open()
  press("y")
  answer(years()[0], marks)
  answer(years()[1], marks)
  act(() => { client.send({ type: "calendar.show", calendar: "work", shown: false }, "calendar") })
  const id = (sent.at(-1) as { id: string }).id
  push({ type: "calendar", id, from: at(12, 22), to: at(12, 25), calendars: [{ ...work, shown: false }], events: [] })
  answer(years()[2], undefined, { calendars: [{ ...work, shown: false }] })
  expect(dots()).toEqual([])
})

it("dots what an older Brain sends, and says the rest of the year is missing", () => {
  const { years, press, push, dots, text } = open()
  press("y")
  const old = (read: Outbound & { type: "calendar.get" }) => push({ type: "calendar", id: read.id!, from: read.from, to: read.to, calendars: [work],
    events: marks.filter(([start, end]) => end > read.from && start < Math.min(read.to, read.from + 93 * 24 * HOUR)).map(([start, end], i) => ({ id: "e" + i, calendar: "work", title: "Event", start, end })) })
  old(years()[0])
  old(years()[1])
  expect(dots()).toEqual(["2026-01-05", "2026-11-20", "2026-12-30"])
  expect(text()).toContain("Couldn’t read all of 2026")
})

it("keeps his dots offline and says how much of the year is there", () => {
  const { years, press, push, answer, dots, text } = open()
  press("y")
  answer(years()[0], marks)
  push({ type: "connection", state: "offline" })
  expect(dots()).toEqual(["2026-11-20", "2026-12-30"])
  expect(text()).toContain("Some of these days weren’t loaded")
  expect(text()).not.toContain("Loading events…")
  push({ type: "connection", state: "online" })
  answer(years().at(-1)!, marks)
  answer(years().at(-1)!, marks)
  expect(dots()).toHaveLength(8)
})

it("keeps the dots he had when a later read of the year is cut short, and adds what it brings", () => {
  const { client, years, press, answer, dots, text } = open()
  press("y")
  answer(years()[0], marks)
  answer(years()[1], marks)
  const all = dots()
  act(() => client.refreshCalendar())
  answer(years()[2], [timed(at(12, 1, 9))], { incomplete: ["Google Calendar"], cut: { calendars: ["work"], lists: [] } })
  answer(years()[3], marks)
  expect(dots()).toEqual([...all, "2026-12-01"].sort())
  expect(text()).toContain("Couldn’t read all of 2026")
})

it("drops the dots of an account he switched from, also while another app can't be read in full", () => {
  const google = { ...work, id: "old", connection_key: "old" }, now = { ...work, id: "new", connection_key: "new" }, outlook = { ...work, id: "o", source: "outlook" }
  const { client, years, press, answer, dots } = open()
  press("y")
  for (const n of [0, 1]) answer(years()[n], undefined, { calendars: [google, outlook], marks: { old: n ? [] : [timed(at(12, 1, 9))], o: n ? [] : [timed(at(12, 2, 9))] } })
  expect(dots()).toEqual(["2026-12-01", "2026-12-02"])
  act(() => client.refreshCalendar())
  for (const n of [2, 3]) answer(years()[n], undefined, { calendars: [now], marks: { new: n === 2 ? [timed(at(12, 3, 9))] : [] }, incomplete: ["Google Calendar", "Outlook"], cut: { calendars: [], lists: ["googlecalendar", "outlook"] } })
  expect(dots()).toEqual(["2026-12-02", "2026-12-03"])
})

it("says it is loading when he shows a calendar the year was read without", () => {
  const { client, sent, years, press, push, answer, dots, text } = open()
  const team = { ...work, id: "team", shown: false }
  press("y")
  answer(years()[0], marks, { calendars: [work, team] })
  answer(years()[1], marks, { calendars: [work, team] })
  expect(text()).not.toContain("Loading events…")
  act(() => { client.send({ type: "calendar.show", calendar: "team", shown: true }, "calendar") })
  push({ type: "calendar", id: (sent.at(-1) as { id: string }).id, from: at(12, 22), to: at(12, 25), calendars: [work, { ...team, shown: true }], events: [] })
  expect(text()).toContain("Loading events…")
  for (const n of [2, 3]) answer(years()[n], undefined, { calendars: [work, { ...team, shown: true }], marks: { work: [], team: n === 2 ? [timed(at(12, 1, 9))] : [] } })
  expect(text()).not.toContain("Loading events…")
  expect(dots()).toEqual(["2026-12-01"])
})

it("reads no year he only passed on the way back either", () => {
  const { years, press, click, answer, pass } = open()
  press("y")
  answer(years()[0], marks)
  answer(years()[1], marks)
  for (let i = 0; i < 3; i++) { click("Next year"); pass(50) }
  pass(500)
  expect(years()).toHaveLength(3)
  answer(years()[2], [])
  for (let i = 0; i < 2; i++) { click("Previous year"); pass(50) }
  expect(years()).toHaveLength(3)
  pass(500)
  expect(years()).toHaveLength(4)
})

it("still reads the Mac's earlier months when the Brain's read fails, and says what it couldn't read", () => {
  const { years, press, push, dots, text } = open()
  const mac = (n: number, events: CalEvent[]) => push({ type: "calendar", id: years()[n].id!, part: "mac", from: years()[n].from, to: years()[n].to, calendars: [local], events })
  const fails = (n: number) => push({ type: "error", id: years()[n].id!, error: "Google Calendar didn't answer." })
  press("y")
  mac(0, [{ id: "mac:trip", calendar: "mac:home", title: "Trip", start: at(12, 26), end: at(12, 27) - 1000, all_day: true }])
  fails(0)
  expect(years()[1]).toMatchObject({ from: JANUARY, to: NOVEMBER })
  mac(1, [{ id: "mac:run", calendar: "mac:home", title: "Run", start: at(3, 7, 9), end: at(3, 7, 10) }])
  fails(1)
  expect(dots()).toEqual(["2026-03-07", "2026-12-26"])
  expect(text()).toContain("Google Calendar didn't answer.")
  expect(years()).toHaveLength(2)
})
