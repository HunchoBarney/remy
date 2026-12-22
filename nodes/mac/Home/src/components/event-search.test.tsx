// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { MotionConfig } from "motion/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { CalEvent, CalendarSource, ConnectionAccount, FoundEvent, Inbound, Outbound } from "@/bridge/types"
import { Command, CommandList } from "@/components/ui/command"
import { TooltipProvider } from "@/components/ui/tooltip"
import { openDetail } from "@/lib/detail"
import { useAskedDay, askDay, type Day } from "@/lib/show-day"
import { RemyProvider } from "@/state"
import { CalendarView } from "@/views/calendar"
import { DetailHost } from "./details"
import { EventSearch } from "./event-search"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate
Element.prototype.scrollIntoView ??= () => {}

const NOW = new Date(2026, 11, 10, 9).getTime()
const day = (days: number) => NOW + days * 86_400_000
const found = (id: string, title: string, days: number, more: Partial<FoundEvent> = {}): FoundEvent =>
  ({ id: "googlecalendar:k1:p:" + id, calendar: "googlecalendar:k1:home", calendar_name: "Family", color: "#123456", connection_key: "k1", title, start: day(days), end: day(days) + 3_600_000, ...more })
const work: ConnectionAccount = { key: "k1", account: "me@example.test", status: "connected" }
const home: ConnectionAccount = { key: "k2", account: "home@example.test", status: "connected" }
const family: CalendarSource = { id: "googlecalendar:k1:home", name: "Family", source: "googlecalendar", connection_key: "k1", color: "#123456", writable: true, shown: true }
const held = (title: string, days: number, more: Partial<CalEvent> = {}): CalEvent =>
  ({ id: "googlecalendar:k1:p:held", calendar: family.id, title, start: day(days), end: day(days) + 3_600_000, ...more })
const invited = { attendees: [{ name: "Me", you: true, status: "pending" as const }] }

let clean = () => {}
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW) })
afterEach(() => { act(() => { openDetail(null); askDay(null) }); clean(); vi.useRealTimers() })

function mount({ events = [] as CalEvent[], calendars = [] as CalendarSource[], accounts = [work], view = false } = {}) {
  const sent: Outbound[] = []
  let receive!: (message: Inbound) => void
  const client = new RemyClient({ send: (message) => sent.push(message), subscribe: (listener) => { receive = listener; return () => {} } })
  client.start()
  const push = (message: Inbound) => act(() => receive(message))
  push({ type: "connection", state: "online" })
  push({ type: "features", types: ["calendar.find", "event.rsvp"] })
  const apps = (list: ConnectionAccount[]) => push({ type: "apps", id: sent.filter((m) => m.type === "apps.list").at(-1)!.id, apps: [{ slug: "googlecalendar", name: "Google Calendar", status: "connected", accounts: list }] })
  apps(accounts)
  if (events.length) {
    const read = sent.filter((m) => m.type === "calendar.get").at(-1)
    const range = read?.type === "calendar.get" ? read : { id: undefined, from: day(0), to: day(3) }
    push({ type: "calendar", id: range.id, from: range.from, to: range.to, calendars, events })
  }
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  clean = () => { act(() => root.unmount()); el.remove(); client.dispose() }
  const opened = vi.fn()
  let asked: Day | null = null
  function Asked() { asked = useAskedDay(); return null }
  const type = (query: string, wait = 300) => {
    act(() => root.render(<MotionConfig reducedMotion="always"><RemyProvider client={client}>
      <Command shouldFilter={false}><CommandList><EventSearch query={query} run={(open) => open()} openCalendar={opened} /></CommandList></Command>
      <DetailHost container={document.body} go={() => {}} />
      <Asked />
      {view && <TooltipProvider><CalendarView /></TooltipProvider>}
    </RemyProvider></MotionConfig>))
    act(() => vi.advanceTimersByTime(wait))
  }
  const finds = () => sent.filter((m) => m.type === "calendar.find")
  const answer = (events: FoundEvent[], failed?: true, n = finds().length - 1) => push({ type: "calendar.found", id: finds()[n].id!, events, ...(failed ? { failed } : {}) })
  const items = () => [...el.querySelectorAll("[cmdk-item]")]
  const rows = () => items().map((item) => [...item.querySelectorAll("span, [data-slot=command-shortcut]")].map((part) => part.textContent).join(" | "))
  const titles = () => items().map((item) => item.querySelector("span")!.textContent)
  const press = (title: string) => act(() => { (items().find((item) => item.textContent!.includes(title)) as HTMLElement).click() })
  return { sent, push, apps, client, type, finds, answer, rows, titles, press, opened, asked: () => asked }
}

it("asks for any day's events and shows each with its title and day in plain words", () => {
  const { type, finds, answer, rows } = mount()
  type("dentist")
  expect(finds().map((find) => find.type === "calendar.find" && find.query)).toEqual(["dentist"])
  answer([found("a", "Dentist", 1), found("b", "Teeth cleaning", 40), found("c", "Dentist check", -400)])
  expect(rows()).toEqual(["Dentist | Tomorrow", "Teeth cleaning | Jan 19, 2027", "Dentist check | Nov 5, 2025"])
})

it("opens Calendar on the chosen event's day with its card, which can't answer the invite", () => {
  const { type, answer, press, opened, asked, sent } = mount()
  type("dinner")
  answer([found("a", "Dinner <img src=x onerror=alert(1)>", 45, { place: "Elm Street", attendees: [{ name: "Me", you: true, status: "pending" }] })])
  press("Dinner")
  expect(opened).toHaveBeenCalled()
  expect(asked()).toEqual({ at: day(45), event: expect.objectContaining({ id: "googlecalendar:k1:p:a" }) })
  const card = document.querySelector("[role=dialog]")!
  expect(card.textContent).toContain("Dinner <img src=x onerror=alert(1)>")
  expect(card.textContent).toContain("Family")
  expect(card.querySelector("img[src=x]")).toBeNull()
  expect(card.textContent).not.toContain("Going")
  type("")
  expect(document.querySelector("[role=dialog]")).not.toBeNull()
  expect(sent.filter((m) => /^(event\.|calendar\.(create|update|delete|show))/.test(m.type))).toEqual([])
})

it("lists coming events first, nearest first, with what Home already holds, and a repeating one once", () => {
  const local = (id: string, title: string, days: number): CalEvent => ({ id: `mac:${id}@${day(days)}`, calendar: "mac:home", title, start: day(days), end: day(days) + 3_600_000, place: "Gym" })
  const { type, answer, titles } = mount({ events: [local("swim", "Swim at gym", 1), local("swim", "Swim at gym", 2), local("yoga", "Yoga at gym", -0.1)] })
  type("gym", 100)
  expect(titles()).toEqual(["Swim at gym", "Yoga at gym", "Searching Calendar…"])
  type("gym")
  answer([found("x", "Gym intro", 3), found("y", "Old gym tour", -30)])
  expect(titles()).toEqual(["Swim at gym", "Gym intro", "Yoga at gym", "Old gym tour"])
})

it("keeps two different events that only share a title", () => {
  const local = (id: string, days: number): CalEvent => ({ id: `mac:${id}@${day(days)}`, calendar: "mac:home", title: "Dentist", start: day(days), end: day(days) + 3_600_000 })
  const { type, titles } = mount({ events: [local("first", 1), local("second", 9)] })
  type("dentist", 100)
  expect(titles()).toEqual(["Dentist", "Dentist", "Searching Calendar…"])
})

it("a late answer to an earlier search never replaces a newer one", () => {
  const { type, answer, titles } = mount()
  type("seattle")
  type("portland")
  answer([found("old", "Seattle trip", 2)], undefined, 0)
  expect(titles()).toEqual(["Searching Calendar…"])
  answer([found("new", "Portland trip", 2)])
  expect(titles()).toEqual(["Portland trip"])
  answer([found("old", "Seattle trip", 2)], undefined, 0)
  expect(titles()).toEqual(["Portland trip"])
})

it("drops a disconnected account's results at once, and its open card", () => {
  const { type, answer, titles, press, push, sent, client } = mount({ accounts: [work, home] })
  type("trip")
  answer([found("a", "Work trip", 2), found("b", "Family trip", 3, { connection_key: "k2" })])
  press("Family trip")
  expect(document.querySelector("[role=dialog]")?.textContent).toContain("Family trip")
  act(() => client.removeAccount("googlecalendar", "k2"))
  expect(titles()).toEqual(["Work trip"])
  const request = sent.find((m) => m.type === "apps.remove")!
  push({ type: "apps", id: request.id!, removed: { slug: "googlecalendar", key: "k2" }, apps: [{ slug: "googlecalendar", name: "Google Calendar", status: "connected", accounts: [work] }] })
  act(() => vi.advanceTimersByTime(300))
  expect(titles()).not.toContain("Family trip")
  expect(client.state.foundEvents).toEqual([])
  expect(client.state.eventSearch?.rows?.map((event) => event.title) ?? []).not.toContain("Family trip")
  expect(document.querySelector("[role=dialog]")?.textContent ?? "").not.toContain("Family trip")
})

it("says when a calendar couldn't be searched and still shows the rest", () => {
  const { type, answer, titles, push } = mount()
  type("trip")
  answer([found("a", "Work trip", 2)], true)
  expect(titles()).toEqual(["Work trip", "Couldn’t search Calendar"])
  type("plan")
  answer([], true)
  expect(titles()).toEqual(["Couldn’t search Calendar"])
  type("lunch")
  act(() => vi.advanceTimersByTime(15_000))
  expect(titles()).toEqual(["Couldn’t search Calendar"])
  push({ type: "connection", state: "offline" })
  type("dinner")
  expect(titles()).toEqual(["Couldn’t search Calendar"])
})

it("says when an account has to sign in again, since its events can't be searched", () => {
  const { type, answer, titles } = mount({ accounts: [work, { key: "k2", status: "needs_auth" }] })
  type("trip")
  answer([found("a", "Work trip", 2)])
  expect(titles()).toEqual(["Work trip", "Couldn’t search Calendar"])
})

it("shows nothing and asks nothing without a connected Google Calendar", () => {
  const { type, finds, titles } = mount({ accounts: [] })
  type("trip")
  expect(finds()).toEqual([])
  expect(titles()).toEqual([])
})

it("a card opened from search shows what the search found, not a copy held for today, and can't answer it", () => {
  const { type, answer, press, sent } = mount({ events: [held("Dinner", 1, invited)], calendars: [family] })
  type("dinner", 100)
  press("Dinner")
  expect(document.querySelector("[role=dialog]")!.textContent).not.toContain("Going")
  act(() => openDetail(null))
  type("dinner")
  answer([found("held", "Dinner", 2, { ...invited, place: "Oak Street" })])
  press("Dinner")
  const card = document.querySelector("[role=dialog]")!
  expect(card.textContent).toContain("Oak Street")
  expect(card.textContent).not.toContain("Going")
  expect(sent.filter((m) => m.type === "event.rsvp")).toEqual([])
})

it("drops what Home holds from an account that has to sign in again, and closes its card", () => {
  const { type, titles, press, apps, client, sent } = mount({ events: [held("Dinner", 1)], calendars: [family], accounts: [work, home] })
  type("dinner", 100)
  press("Dinner")
  expect(document.querySelector("[role=dialog]")?.textContent).toContain("Dinner")
  act(() => client.loadApps())
  apps([{ ...work, status: "needs_auth" }, home])
  act(() => vi.advanceTimersByTime(300))
  expect(titles()).not.toContain("Dinner")
  expect(document.querySelector("[role=dialog]")?.textContent ?? "").not.toContain("Dinner")
  expect(sent.filter((m) => m.type === "event.rsvp")).toEqual([])
})

it("takes the search's word over an older copy, once it could have found it", () => {
  const { type, answer, titles } = mount({ events: [held("Dinner party", 1), held("Dinner", 2, { id: "googlecalendar:k1:p:copy" })], calendars: [family] })
  type("dinn")
  answer([found("other", "Dinner", 2)])
  expect(titles()).toEqual(["Dinner party", "Dinner"])
  type("dinner")
  answer([])
  expect(titles()).toEqual([])
  type("party")
  answer([], true)
  expect(titles()).toEqual(["Dinner party", "Couldn’t search Calendar"])
})

it("says when the search couldn't use an account he sees connected, and reads the accounts again", () => {
  const { type, titles, push, finds, sent } = mount({ accounts: [work, home] })
  type("trip")
  const reads = sent.filter((m) => m.type === "apps.list").length
  push({ type: "calendar.found", id: finds()[0].id!, events: [found("a", "Work trip", 2)], accounts: ["k1"] })
  expect(titles()).toEqual(["Work trip", "Couldn’t search Calendar"])
  expect(sent.filter((m) => m.type === "apps.list").length).toBe(reads + 1)
})

it("puts an event from a hidden calendar or another account on its day in Calendar, until that account leaves", () => {
  const { type, answer, press, client, sent } = mount({ accounts: [work, home], view: true })
  const drawn = () => [...document.querySelectorAll("[data-event-id]")].map((el) => el.textContent)
  type("swim")
  // 2026-12-12 is a Saturday, so with weekends hidden it has no column
  const open = (el: Element) => act(() => { el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })) })
  open([...document.querySelectorAll("button")].find((button) => button.textContent!.startsWith("Week"))!)
  open([...document.querySelectorAll("[role=menuitem]")].find((item) => item.textContent === "View settings")!)
  act(() => [...document.querySelectorAll<HTMLElement>("[role=menuitemcheckbox]")].find((item) => /weekends/i.test(item.textContent!))!.click())
  answer([found("a", "Swim", 2, { calendar: "googlecalendar-view:k2:pool", connection_key: "k2" })])
  press("Swim")
  act(() => vi.advanceTimersByTime(300))
  expect(drawn().join()).toContain("Swim")
  act(() => client.removeAccount("googlecalendar", "k2"))
  expect(drawn().join()).not.toContain("Swim")
  expect(sent.filter((m) => /^(event\.|calendar\.(create|update|delete|show))/.test(m.type))).toEqual([])
})
