// @vitest-environment happy-dom
import { act, type ReactNode } from "react"
import { createRoot } from "react-dom/client"
import { MotionConfig } from "motion/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { CalEvent, Inbound, Outbound } from "@/bridge/types"
import { openDetail } from "@/lib/detail"
import { RemyProvider } from "@/state"
import { CalendarProvider } from "./calendar-provider"
import { DetailHost } from "./details"
import { NewEventButton, QuickEvent } from "./quick-event"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
delete (Element.prototype as Partial<Element>).animate

const at = (hour: number) => new Date(2026, 11, 15, hour).getTime()
const event = (id: string, title: string, status: "yes" | "no"): CalEvent => ({ id, calendar: "work", title, start: at(15), end: at(16), answer: { status } })
let clean = () => {}
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(at(9)) })
afterEach(() => { act(() => openDetail(null)); clean(); vi.useRealTimers(); localStorage.clear() })

function show(page: ReactNode, events: CalEvent[]) {
  let push: (m: Inbound) => void = () => {}
  const sent: Outbound[] = []
  const client = new RemyClient({ send: (m) => sent.push(m), subscribe: (l) => { push = l; return () => {} } })
  client.start()
  const el = document.body.appendChild(document.createElement("div")), root = createRoot(el)
  clean = () => { act(() => root.unmount()); el.remove(); client.dispose() }
  act(() => push({ type: "connection", state: "online" }))
  const read = sent.find((m) => m.type === "calendar.get")!
  act(() => push({ ...read, type: "calendar", calendars: [{ id: "work", name: "Work", source: "googlecalendar", color: "#507EEC", writable: true, shown: true }], events, incomplete: [] } as Inbound))
  act(() => root.render(<MotionConfig reducedMotion="always"><RemyProvider client={client}>{page}</RemyProvider></MotionConfig>))
}

it("a meeting he said no to clashes with nothing on its own card", () => {
  show(<DetailHost container={document.body} go={() => {}} />, [event("no", "Vendor pitch", "no"), event("yes", "Kickoff", "yes"), event("too", "Team lunch", "yes")])
  const card = (id: string) => { act(() => openDetail({ kind: "event", id })); return document.querySelector("[role=dialog]")!.textContent! }
  expect(card("yes")).toMatch(/Overlaps.*Team lunch/)
  expect(card("no")).not.toContain("Overlaps")
})

it.each([["no", false], ["yes", true]] as const)("a new event at the time of one he answered %s", (status, clash) => {
  show(<CalendarProvider defaultEvents={[]} createEvent={() => null}><QuickEvent><NewEventButton /></QuickEvent></CalendarProvider>, [event("e", "Vendor pitch", status)])
  act(() => [...document.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent) === "New event")!.click())
  const box = document.querySelector<HTMLInputElement>('[aria-label="Event title and time"]')!
  act(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(box), "value")!.set!.call(box, "Dentist today at 3pm")
    box.dispatchEvent(new Event("input", { bubbles: true }))
  })
  expect(document.body.textContent!.includes("Overlaps Vendor pitch")).toBe(clash)
})
