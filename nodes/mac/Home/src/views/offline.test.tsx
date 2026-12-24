// @vitest-environment happy-dom
import { MotionConfig } from "motion/react"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { CalEvent, Inbound, Outbound } from "@/bridge/types"
import { CalendarRail } from "@/components/calendar-rail"
import { DetailHost } from "@/components/details"
import { EventDetailPanel } from "@/components/event-detail-panel"
import { HomeEventDetails } from "@/components/event-detail-parts"
import { Message } from "@/components/mail/message"
import { TooltipProvider } from "@/components/ui/tooltip"
import { CalendarProvider, useCalendar } from "@/components/calendar-provider"
import { openDetail } from "@/lib/detail"
import { useLine } from "@/next/bits"
import { RemyProvider } from "@/state"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() }) }))

const cleanup: (() => void)[] = []
afterEach(() => { cleanup.splice(0).forEach(fn => fn()); localStorage.clear() })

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

it("keeps both lines when a second is sent before the first is refused", async () => {
  let line!: ReturnType<typeof useLine>
  function Probe() { line = useLine(); return null }
  mount(<RemyProvider client={home().client}><Probe /></RemyProvider>)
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

it("brings back a refused line once he empties the field over it", async () => {
  let line!: ReturnType<typeof useLine>
  function Probe() { line = useLine(); return null }
  mount(<RemyProvider client={home().client}><Probe /></RemyProvider>)
  const write = (text: string) => act(() => line[1](text))
  let answer!: (value: undefined) => void
  let sending!: Promise<unknown>
  write("First")
  act(() => { sending = line[2](() => new Promise(done => { answer = done })) })
  write("Second")
  await act(async () => { answer(undefined); await sending })
  write("")
  expect(line[0]).toBe("First")
  write("")
  expect(line[0]).toBe("")
})

it("shows what it has of an open message offline, and reads the rest once the connection is back", async () => {
  const { client, push, sent } = home()
  const message = { id: "m1", thread: "t1", at: day(15), from: { name: "Jo", email: "jo@example.com" }, to: [], cc: [], snippet: "The first lines of it", more: true, files: [], labels: [] }
  const thread = { id: "t1", account: "a1", subject: "Plans", messages: [message] }
  push({ type: "features", types: ["mail.v1"] })
  push({ type: "connection", state: "offline" })
  const { el, unmount } = mount(<RemyProvider client={client}><Message thread={thread as never} message={message as never} open mine={[]} many={false} /></RemyProvider>)
  expect(el.textContent).toContain("The first lines of it")
  expect(el.textContent).toContain("Offline. The rest of this message needs a connection.")
  expect(sent.filter(m => m.type === "mail.body")).toHaveLength(0)
  push({ type: "connection", state: "online" })
  expect(sent.filter(m => m.type === "mail.body")).toHaveLength(1)
  unmount()
  push({ type: "connection", state: "offline" })
  push({ type: "paused", paused: true })
  expect(client.state.connection).toBe("connecting")
  const again = mount(<RemyProvider client={client}><Message thread={thread as never} message={message as never} open mine={[]} many={false} /></RemyProvider>)
  expect(again.el.textContent).toContain("The first lines of it")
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
  mount(<RemyProvider client={home().client}><Probe /></RemyProvider>)
  const write = (text: string) => act(() => line[1](text))
  write("Water the ferns")
  await act(() => line[2](async () => undefined))
  expect(line[0]).toBe("Water the ferns")
  await act(() => line[2](async () => ({ id: "todo" })))
  expect(line[0]).toBe("")
  write("First")
  let answer!: (value: undefined) => void
  let sending!: Promise<unknown>
  act(() => { sending = line[2](() => new Promise(done => { answer = done })) })
  write("Second")
  await act(async () => { answer(undefined); await sending })
  expect(line[0]).toBe("Second")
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

it("keeps the days he has on screen while they're read again, and when the brain can't read them", () => {
  const { client, sent, push, week } = home()
  week(13, [review])
  act(() => client.refreshCalendar())
  const read = sent.filter(m => m.type === "calendar.get").at(-1)!
  push({ ...read, type: "calendar", part: "mac", calendars: [], events: [], incomplete: [] } as Inbound)
  expect(client.state.calendarGrid).toMatchObject({ events: [review], calendars: [work], loading: true })
  push({ type: "error", id: read.id, error: "Too many requests at once. Try again in a moment." })
  expect(client.state.calendarGrid).toMatchObject({ events: [review], calendars: [work] })
  expect(client.state.errors["load-grid"]).toBe("Too many requests at once. Try again in a moment.")
  act(() => client.refreshCalendar())
  push({ ...sent.filter(m => m.type === "calendar.get").at(-1)!, type: "calendar", part: "brain", calendars: [work], events: [], incomplete: [] } as Inbound)
  expect(client.state.calendarGrid?.events).toEqual([])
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

it("sends a title once when he edits it again after the connection came back", () => {
  const change = vi.fn()
  const event = { id: "review", title: "Review", start: new Date(day(16, 10)), end: new Date(day(16, 11)), color: "blue" as const }
  let offline = true
  const panel = () => (
    <TooltipProvider><HomeEventDetails.Provider value={{ requestDelete: () => {}, offline: () => offline, guests: () => undefined }}>
      <CalendarProvider defaultEvents={[event]} createEvent={() => null}><EventDetailPanel event={event} onEventChange={change} /></CalendarProvider>
    </HomeEventDetails.Provider></TooltipProvider>
  )
  const { el, render } = mount(panel())
  offline = false
  render(panel())
  const title = el.querySelector("input")!
  act(() => title.focus())
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(title, "Retro")
    title.dispatchEvent(new Event("input", { bubbles: true }))
  })
  act(() => void title.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })))
  expect(change).toHaveBeenCalledOnce()
})

it("leaves no draft behind for a drawn event the app takes over", () => {
  const api = {} as { calendar: ReturnType<typeof useCalendar> }
  function Probe() { api.calendar = useCalendar(); return null }
  const takeDraft = vi.fn(() => true)
  const onEventCreate = vi.fn()
  mount(<CalendarProvider defaultEvents={[]} takeDraft={takeDraft} onEventCreate={onEventCreate}><Probe /></CalendarProvider>)
  act(() => api.calendar.startEventDraft({ start: new Date(day(16, 14)), end: new Date(day(16, 15)) }))
  expect(takeDraft).toHaveBeenCalledOnce()
  expect(api.calendar.eventDraft).toBeNull()
  expect(api.calendar.selectedEvent).toBeNull()
  expect(onEventCreate).not.toHaveBeenCalled()
})
