// @vitest-environment happy-dom
import { MotionConfig } from "motion/react"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { CalEvent, Inbound, Outbound } from "@/bridge/types"
import { CalendarRail } from "@/components/calendar-rail"
import { DetailHost } from "@/components/details"
import { Message } from "@/components/mail/message"
import { TooltipProvider } from "@/components/ui/tooltip"
import { CalendarProvider, useCalendar, useCalendarEventDraft } from "@/components/calendar-provider"
import type { HeldEventDraft } from "@/components/calendar-types"
import { openDetail } from "@/lib/detail"
import { useLine } from "@/next/bits"
import { RemyProvider } from "@/state"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() }) }))

const cleanup: (() => void)[] = []
afterEach(() => cleanup.splice(0).forEach(fn => fn()))

function mount(node: React.ReactNode) {
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  const unmount = () => { act(() => root.unmount()); el.remove() }
  cleanup.push(unmount)
  act(() => root.render(node))
  return { el, unmount, render: (next: React.ReactNode) => act(() => root.render(next)) }
}

const day = (n: number, hour = 0) => new Date(2026, 11, n, hour).getTime()
const work = { id: "work", name: "Studio", source: "googlecalendar", writable: true, shown: true, color: "#507EEC" }
const review = { id: "review", calendar: work.id, title: "Review", start: day(15, 10), end: day(15, 11) }

function home() {
  const sent: Outbound[] = []
  let receive!: (m: Inbound) => void
  const client = new RemyClient({ send: m => sent.push(m), subscribe: fn => { receive = fn; return () => {} } })
  client.start()
  cleanup.push(() => client.dispose())
  const push = (message: Inbound) => act(() => receive(message))
  push({ type: "connection", state: "online" })
  /** Opens a week of the grid, and answers it while there is a connection. */
  const week = (from: number, events?: CalEvent[]) => {
    act(() => client.browseCalendar(day(from), day(from + 7)))
    if (events) push({ ...sent.filter(m => m.type === "calendar.get").at(-1)!, type: "calendar", calendars: [work], events, incomplete: [] } as Inbound)
    return client.state.calendarGrid!
  }
  return { client, sent, push, week }
}

it("keeps the days he has seen readable offline, and says which days weren't loaded", () => {
  const { push, week } = home()
  week(13, [review])
  week(20, [])
  push({ type: "connection", state: "offline" })
  expect(week(13)).toMatchObject({ events: [review], calendars: [work], unseen: false })
  expect(week(27)).toMatchObject({ events: [], unseen: true })
})

it.each([
  ["signing out", { type: "snapshot.clear" }],
  ["removing the account", { type: "apps", apps: [], removals: [{ slug: "googlecalendar", key: "studio" }] }],
])("clears the kept days at once on %s, offline too", (_, message) => {
  const { client, sent, push, week } = home()
  act(() => client.loadApps())
  const loaded = sent.filter(m => m.type === "apps.list").at(-1)!
  week(13, [review])
  week(20, [])
  push({ type: "connection", state: "offline" })
  push({ ...message, id: "id" in loaded ? loaded.id : undefined } as Inbound)
  expect(week(13).events).toEqual([])
})

it("forgets an unsaved event on sign out", () => {
  const { client, push } = home()
  client.heldEvent.current = { event: {} as never, base: {} as never, isEvent: true }
  push({ type: "snapshot.clear" })
  expect(client.heldEvent.current).toBeNull()
})

it("keeps both lines when a second is sent before the first is refused", async () => {
  let line!: ReturnType<typeof useLine>
  function Probe() { line = useLine(); return null }
  mount(<Probe />)
  const write = (text: string) => act(() => line[1](text))
  const answers: ((value: unknown) => void)[] = []
  const send = () => { act(() => { void line[2](() => new Promise(done => { answers.push(done) })) }) }
  write("First")
  send()
  write("Second")
  send()
  await act(async () => answers[0](undefined))
  await act(async () => answers[1](undefined))
  expect(line[0]).toBe("First")
  send()
  expect(line[0]).toBe("Second")
})

it("shows what it has of an open message offline, and reads the rest once the connection is back", async () => {
  const { client, push, sent } = home()
  const message = { id: "m1", thread: "t1", at: day(15), from: { name: "Jo", email: "jo@example.com" }, to: [], cc: [], snippet: "The first lines of it", more: true, files: [], labels: [] }
  const thread = { id: "t1", account: "a1", subject: "Plans", messages: [message] }
  push({ type: "features", types: ["mail.v1"] })
  push({ type: "connection", state: "offline" })
  const { el } = mount(<RemyProvider client={client}><Message thread={thread as never} message={message as never} open mine={[]} many={false} /></RemyProvider>)
  expect(el.textContent).toContain("The first lines of it")
  expect(el.textContent).toContain("Offline. The rest of this message needs a connection.")
  expect(sent.filter(m => m.type === "mail.body")).toHaveLength(0)
  push({ type: "connection", state: "online" })
  expect(sent.filter(m => m.type === "mail.body")).toHaveLength(1)
})

it("asks for the rest of a Home email only with a connection", () => {
  const { client, push, sent } = home()
  const reads = () => sent.filter(m => m.type === "feed.detail")
  const row = { id: "gmail:1", app: "gmail", kind: "email", at: day(15), title: "Plans", from: { name: "Jo" } }
  push({ type: "features", types: ["feed.detail"] })
  push({ type: "feed", items: [row] } as Inbound)
  push({ type: "connection", state: "offline" })
  mount(<TooltipProvider><MotionConfig reducedMotion="always"><RemyProvider client={client}><DetailHost container={document.body} go={() => {}} /></RemyProvider></MotionConfig></TooltipProvider>)
  cleanup.push(() => openDetail(null))
  act(() => openDetail({ kind: "feed", id: row.id }))
  expect(reads()).toHaveLength(0)
  push({ type: "connection", state: "online" })
  expect(reads()).toHaveLength(1)
})

it("says Find needs a connection instead of looking", () => {
  const { client, push, sent } = home()
  const { el } = mount(<RemyProvider client={client}><CalendarRail /></RemyProvider>)
  push({ type: "connection", state: "offline" })
  act(() => [...el.querySelectorAll("button")].find(b => b.textContent?.includes("Find a time"))!.click())
  const find = [...document.querySelectorAll("button")].find(b => b.textContent === "Find")!
  expect(find.disabled).toBe(true)
  expect(document.body.textContent).toContain("Offline. Find needs a connection.")
  expect(sent.filter(m => m.type === "calendar.find")).toEqual([])
})

it("puts a line back when it didn't go out, unless he has started another", async () => {
  let line!: ReturnType<typeof useLine>
  function Probe() { line = useLine(); return null }
  mount(<Probe />)
  const write = (text: string) => act(() => line[1](text))
  write("Water the ferns")
  await act(() => line[2](async () => undefined))
  expect(line[0]).toBe("Water the ferns")
  await act(() => line[2](async () => ({ id: "todo" })))
  expect(line[0]).toBe("")
  write("First")
  let answer!: (value: undefined) => void
  let sending!: Promise<void>
  act(() => { sending = line[2](() => new Promise(done => { answer = done })) })
  write("Second")
  await act(async () => { answer(undefined); await sending })
  expect(line[0]).toBe("Second")
})

function calendar() {
  const box: { current: HeldEventDraft | null } = { current: null }
  const onEventCreate = vi.fn()
  const api = {} as { calendar: ReturnType<typeof useCalendar>; draft: ReturnType<typeof useCalendarEventDraft> }
  function Probe() { api.calendar = useCalendar(); api.draft = useCalendarEventDraft(); return null }
  const at = (offline: boolean) => <CalendarProvider defaultEvents={[{ id: "review", title: "Review", start: new Date(day(15, 10)), end: new Date(day(15, 11)) }]}
    holdDraft={() => offline} heldDraft={box} onEventCreate={onEventCreate}><Probe /></CalendarProvider>
  const view = mount(at(true))
  /** Draws an event on an empty hour and names it, then presses Enter. */
  const type = (title: string) => {
    act(() => api.calendar.startEventDraft({ start: new Date(day(16, 14)), end: new Date(day(16, 15)) }))
    act(() => api.calendar.updateEventDraft({ ...api.calendar.eventDraft!, title }))
    act(() => api.calendar.updateEvent(api.calendar.eventDraft!))
  }
  return { api, box, onEventCreate, view, at, type }
}

it("keeps a new event a draft offline, and saves it only when he presses again", () => {
  const { api, onEventCreate, view, at, type } = calendar()
  type("Dentist")
  const id = api.calendar.eventDraft!.id
  act(() => api.calendar.selectEvent("review"))
  expect(api.calendar.eventDraft?.title).toBe("Dentist")
  expect(api.calendar.selectedEvent?.title).toBe("Review")
  expect(api.draft.isOpen).toBe(false)

  view.render(at(false))
  act(() => api.calendar.clearSelection())
  act(() => api.calendar.startEventDraft({ start: new Date(day(17, 9)), end: new Date(day(17, 10)) }))
  expect(onEventCreate).not.toHaveBeenCalled()
  expect(api.calendar.eventDraft).toMatchObject({ id, title: "Dentist" })
  expect(api.draft.isOpen).toBe(true)

  // Neither closing its details nor clicking another meeting is a press on it
  act(() => api.draft.closePopover(id))
  act(() => api.calendar.selectEvent(id))
  act(() => api.calendar.selectEvent("review"))
  expect(onEventCreate).not.toHaveBeenCalled()

  act(() => api.calendar.selectEvent(id))
  expect(api.draft.isHeld).toBe(true)
  act(() => api.draft.updateEvent(api.calendar.eventDraft!))
  expect(onEventCreate).toHaveBeenCalledOnce()
  expect(onEventCreate.mock.calls[0][0]).toMatchObject({ id, title: "Dentist" })
  expect(api.calendar.eventDraft).toBeNull()
})

it("doesn't send words typed offline when he clicks away after the connection is back", () => {
  const { api, onEventCreate, view, at } = calendar()
  act(() => api.calendar.startEventDraft({ start: new Date(day(16, 14)), end: new Date(day(16, 15)) }))
  act(() => api.calendar.updateEventDraft({ ...api.calendar.eventDraft!, title: "Dentist" }))
  view.render(at(false))
  act(() => api.calendar.selectEvent("review"))
  expect(onEventCreate).not.toHaveBeenCalled()
  expect(api.calendar.eventDraft?.title).toBe("Dentist")
})

it("shows a moved event once, at its new time", () => {
  const { push, week } = home()
  week(13, [review])
  const moved = { ...review, start: day(22, 10), end: day(22, 11) }
  week(20, [moved])
  push({ type: "connection", state: "offline" })
  expect(week(13).events).toEqual([])
  expect(week(20).events).toEqual([moved])
})

it("still shows the days he had when the connection drops with only the Mac's half back", () => {
  const { client, sent, push, week } = home()
  week(13, [review])
  act(() => client.refreshCalendar())
  push({ ...sent.filter(m => m.type === "calendar.get").at(-1)!, type: "calendar", part: "mac", calendars: [], events: [], incomplete: [] } as Inbound)
  push({ type: "connection", state: "offline" })
  expect(client.state.calendarGrid?.events).toEqual([review])
})

it("shows what the Mac saves to its own calendar offline", () => {
  const { client, push, week } = home()
  week(13, [review])
  push({ type: "connection", state: "offline" })
  const own = { id: "walk", calendar: "mac:personal", title: "Walk", start: day(16, 9), end: day(16, 10) }
  push({ type: "calendar", part: "mac", from: day(13), to: day(20), calendars: [], events: [own] })
  expect(client.state.calendarGrid?.events).toEqual(expect.arrayContaining([review, own]))
  week(20)
  expect(week(13).events).toEqual(expect.arrayContaining([review, own]))
})

it("has the unsaved event still there when the calendar is opened again", () => {
  const { api, box, view, at, type } = calendar()
  type("Dentist")
  act(() => api.calendar.clearSelection())
  view.render(null)
  expect(box.current?.event.title).toBe("Dentist")
  view.render(at(true))
  expect(api.calendar.eventDraft?.title).toBe("Dentist")
  act(() => api.calendar.deleteEvent(api.calendar.eventDraft!.id))
  expect(api.calendar.eventDraft).toBeNull()
  expect(box.current).toBeNull()
})
