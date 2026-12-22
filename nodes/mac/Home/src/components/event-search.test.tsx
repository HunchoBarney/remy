// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { MotionConfig } from "motion/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { CalEvent, ConnectionAccount, FoundEvent, Inbound, Outbound } from "@/bridge/types"
import { Command, CommandList } from "@/components/ui/command"
import { openDetail } from "@/lib/detail"
import { useAskedDay, askDay, type Day } from "@/lib/show-day"
import { RemyProvider } from "@/state"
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

let clean = () => {}
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW) })
afterEach(() => { act(() => { openDetail(null); askDay(null) }); clean(); vi.useRealTimers() })

function mount({ events = [] as CalEvent[], accounts = [work] } = {}) {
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
    push({ type: "calendar", id: range.id, from: range.from, to: range.to, calendars: [], events })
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
  expect(asked()).toEqual({ at: day(45) })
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
  const local = (id: string, title: string, days: number): CalEvent => ({ id: "mac:" + id, calendar: "mac:home", title, start: day(days), end: day(days) + 3_600_000, place: "Gym" })
  const { type, answer, titles } = mount({ events: [local("1", "Swim at gym", 1), local("2", "Swim at gym", 2), local("3", "Yoga at gym", -0.1)] })
  type("gym", 100)
  expect(titles()).toEqual(["Swim at gym", "Yoga at gym", "Searching Calendar…"])
  type("gym")
  answer([found("x", "Gym intro", 3), found("y", "Old gym tour", -30)])
  expect(titles()).toEqual(["Swim at gym", "Gym intro", "Yoga at gym", "Old gym tour"])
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
  const home: ConnectionAccount = { key: "k2", account: "home@example.test", status: "connected" }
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
