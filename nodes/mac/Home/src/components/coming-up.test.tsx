// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { mockCardOffers } from "@/bridge/mock-cards"
import type { Suggestion, TypedCard } from "@/bridge/types"
import { TooltipProvider } from "@/components/ui/tooltip"
import { RemyProvider } from "@/state"
import { ComingUp, comingUp } from "./coming-up"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
;(Element.prototype as { animate?: unknown }).animate = undefined

const now = Date.UTC(2026, 11, 21, 20)
const DAY = 86_400_000
const offer = (id: string, from: string, card: Omit<TypedCard, "version" | "sources" | "steps"> & Partial<Pick<TypedCard, "steps">>): Suggestion & { card: TypedCard } => ({
  id, kind: "offer", title: card.title, at: now, mail_actions: [], source: [{ from: { name: from }, at: now, text: "", app: "gmail" }], card: { version: 1, sources: [id], steps: [], ...card },
})
const bill = offer("bill", "City Power", { type: "bill", title: "Pay City Power bill, due Mon, Jan 4", facts: [{ label: "Due", value: "Mon, Jan 4" }, { label: "Amount", value: "$48.00" }, { label: "Autopay", value: "On" }], ends_at: now + 14 * DAY })
const visit = offer("visit", "Bay Dental", { type: "appointment", title: "Appointment, Tue 8:30 am", facts: [], ends_at: now + 8 * DAY })
const trip = offer("trip", "Alaska Airlines", { type: "trip", title: "Flight to SEA, Sun 8:15 am", subtitle: "Trip to Seattle · Jan 10 – 12", facts: [], ends_at: now + 22 * DAY,
  steps: [{ id: "cal", kind: "event", label: "Add 2 flights", checked: true, events: [{ title: "Flight", start: now + 20 * DAY, end: now + 20 * DAY + 1 }] }] })

afterEach(() => vi.useRealTimers())

function show(suggestions: Suggestion[], at = now) {
  vi.useFakeTimers({ now: at, toFake: ["Date"] })
  const client = new RemyClient({ send: () => {}, subscribe: () => () => {} })
  client.state = { ...client.state, suggestions }
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  act(() => root.render(<RemyProvider client={client}><TooltipProvider><ComingUp /></TooltipProvider></RemyProvider>))
  const update = (next: Suggestion[]) => act(() => { client.state = { ...client.state, suggestions: next }; (client as unknown as { set: (patch: object) => void }).set({}) })
  return { el, update, rows: () => [...el.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")], done: () => { act(() => root.unmount()); el.remove() } }
}

it("says each thing once, without the date it shows beside it", () => {
  expect([bill, visit, trip].map((s) => { const { title, detail } = comingUp(s); return [title, detail] })).toEqual([
    ["Pay City Power bill", "$48.00, Autopay on"], ["Appointment", "Bay Dental"], ["Trip to Seattle", "Alaska Airlines"]])
  for (const s of mockCardOffers(now)) expect(comingUp({ ...s, card: s.card! }).title).not.toMatch(/, (?:Sun|Mon|Tue|Wed|Thu|Fri|Sat)\b/)
})

it("lists the soonest first and opens one at a time to its checklist", () => {
  const { el, rows, done } = show([trip, bill, visit, offer("past", "Old", { type: "bill", title: "Pay Old bill, due Mon, Dec 14", facts: [], ends_at: now - DAY })])
  expect(rows().map((row) => row.textContent)).toEqual(["Appointment Bay DentalTue, Dec 29", "Pay City Power bill $48.00, Autopay onMon, Jan 4", "Trip to Seattle Alaska AirlinesSun, Jan 10"])
  expect(el.textContent).not.toContain("Add 2 flights")
  act(() => rows()[2].click())
  expect(el.textContent).toContain("Add 2 flights")
  act(() => rows()[0].click())
  expect(rows().map((row) => row.getAttribute("aria-expanded"))).toEqual(["true", "false", "false"])
  done()
})

it("opens a row in place, with no card over the window behind it", () => {
  const { el, rows, done } = show([trip])
  act(() => rows()[0].click())
  const card = el.querySelector<HTMLElement>("[data-press-row]")!
  expect(card.getAttribute("role")).not.toBe("button")
  expect(card.hasAttribute("data-morph")).toBe(false)
  expect(card.querySelector(":scope > button.absolute.inset-0")).toBeNull()
  act(() => (card.querySelector("p") as HTMLElement).click())
  expect(document.querySelector("[role=dialog]")).toBeNull()
  expect(rows()[0].getAttribute("aria-expanded")).toBe("true")
  done()
})

it("says the day it is where the flight leaves from", () => {
  const start = Date.UTC(2027, 0, 10, 5, 45)
  const early = offer("early", "JetBlue", { type: "flight", title: "Flight to SFO, Sun 12:45 am", facts: [], ends_at: start + 6 * 3_600_000, zone: "America/New_York",
    steps: [{ id: "cal", kind: "event", label: "Add the flight", checked: true, events: [{ title: "Flight", start, end: start + 1 }] }] })
  const day = (now: number, zone = "America/New_York", ahead = 0) => { const { rows, done } = show([{ ...early, card: { ...early.card, zone, ends_at: early.card.ends_at + ahead, steps: [{ ...early.card.steps[0], events: [{ title: "Flight", start: start + ahead, end: start + ahead + 1 }] }] } }], now); const said = rows()[0].textContent; done(); return said }
  expect([day(now), day(now, "America/Los_Angeles"), day(start - 8 * 3_600_000), day(start - 3_600_000 / 2)]).toEqual(
    ["Sun, Jan 10", "Sat, Jan 9", "Tomorrow", "Today"].map((when) => "Flight to SFO JetBlue" + when))
  const monday = Date.UTC(2027, 2, 15, 13), night = Date.UTC(2027, 2, 14, 4, 30)
  expect([day(night, undefined, monday - start), day(night + 3_600_000, undefined, monday - start)], "the night the clocks go forward").toEqual(["Flight to SFO JetBlueMon, Mar 15", "Flight to SFO JetBlueTomorrow"])
})

it("keeps a card he closes, with what he unchecked", () => {
  const { el, rows, done } = show([trip, bill])
  const box = () => el.querySelector<HTMLElement>("[role=checkbox]")!
  act(() => rows()[1].click())
  act(() => box().click())
  expect(box().getAttribute("aria-checked")).toBe("false")
  act(() => rows()[1].click())
  expect(box().closest<HTMLElement>("[hidden]")).not.toBeNull()
  act(() => rows()[1].click())
  expect([box().closest("[hidden]"), box().getAttribute("aria-checked")]).toEqual([null, "false"])
  done()
})

const bills = (...days: number[]) => days.map((day) => offer("bill" + day, "City Power", { type: "bill", title: `Pay bill ${day}`, facts: [], ends_at: now + day * DAY }))

it("keeps the row he is in on screen when a sooner one arrives", () => {
  const { rows, update, done } = show(bills(2, 3, 4, 5))
  act(() => { rows()[3].focus(); rows()[3].click() })
  const focused = document.activeElement
  update(bills(1, 2, 3, 4, 5))
  expect(rows().map((row) => row.textContent?.match(/bill \d/)?.[0])).toEqual(["bill 1", "bill 2", "bill 3", "bill 4", "bill 5"])
  expect([document.activeElement === focused, focused?.closest("[hidden]")]).toEqual([true, null])
  done()
})

it("lets nobody tab into a row that is folding away", () => {
  const { el, rows, done } = show(bills(1, 2, 3, 4, 5, 6))
  const more = () => [...el.querySelectorAll<HTMLButtonElement>("button")].at(-1)!
  act(() => more().click())
  const shown = () => rows().filter((row) => row.closest("li") && !row.closest("[inert]")).length
  expect(shown()).toBe(6)
  act(() => more().click())
  expect([shown(), el.querySelectorAll("li[inert]").length]).toEqual([4, 2])
  done()
})

it("shows nothing when his mail has no dates ahead", () => {
  const { el, done } = show([{ id: "a", kind: "offer", title: "Nudge Priya", at: now, mail_actions: [] }])
  expect(el.textContent).toBe("")
  done()
})
