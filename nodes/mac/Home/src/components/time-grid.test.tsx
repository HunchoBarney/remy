// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { Calendar } from "./calendar"
import type { CalendarEvent } from "./calendar-types"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const WIDTH = 1000
let unmount = () => {}
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date("2026-12-16T13:30:00-08:00"))
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => WIDTH })
})
afterEach(() => {
  unmount()
  Reflect.deleteProperty(HTMLElement.prototype, "clientWidth")
  vi.useRealTimers()
})

it.each([["week", []], ["day", []], ["week", ["Asia/Tokyo"]]] as const)("draws the hours column as wide as the %s's columns are measured around, other time zones %j", (view, zones) => {
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  unmount = () => { act(() => root.unmount()); el.remove() }
  act(() => root.render(<Calendar defaultView={view} defaultDate={new Date()} timeZone="America/Los_Angeles" defaultSecondaryTimeZones={[...zones]} defaultEvents={[]} createEvent={() => null} />))

  const strips = [...el.querySelectorAll<HTMLElement>("[style*='translateX']")]
  expect(strips.length).toBeGreaterThan(3)
  const measured = new Set(strips.map((strip) => WIDTH + Number(/translateX\((-[\d.]+)px\)/.exec(strip.style.transform)![1])))
  expect(measured.size).toBe(1)
  const [axis] = measured

  const width = (node?: Element | null) => parseFloat((node as HTMLElement).style.width)
  const allDay = [...el.querySelectorAll("div")].find((div) => !div.childElementCount && div.textContent?.trim() === "All-day")
  const hours = [...el.querySelectorAll("[style*='grid-template-columns: 1fr']")]
  const badge = [...el.querySelectorAll("span")].find((span) => span.textContent === "1:30PM")!.parentElement!
  expect(hours).toHaveLength(zones.length + 1)
  expect(width(allDay)).toBeCloseTo(axis)
  expect(hours.reduce((sum, column) => sum + width(column), 0)).toBeCloseTo(axis)
  expect(width(badge) * (zones.length + 1)).toBeCloseTo(axis)
})

const HOUR = 48
const at = (time: string, day = 16) => new Date(`2026-12-${day}T${time}:00-08:00`)
const clock = (date: Date) => date.toLocaleString("en-US", { timeZone: "America/Los_Angeles", weekday: "short", hour: "numeric", minute: "2-digit" })

/** One event in the first column of the day or week, drawn where the browser would put it. */
function draw(start: Date, end: Date, view: "day" | "week" = "day") {
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  unmount = () => { act(() => root.unmount()); el.remove() }
  const saved: CalendarEvent[] = []
  act(() => root.render(<Calendar defaultView={view} defaultDate={new Date()} timeZone="America/Los_Angeles" defaultEvents={[{ id: "gym", title: "Gym", start, end }]} createEvent={() => null} onEventUpdate={(event) => { saved.push(event) }} />))
  const axis = parseFloat((el.querySelector("[style*='grid-template-columns: 1fr']") as HTMLElement).style.width)
  const wide = (WIDTH - axis) / (view === "day" ? 1 : 7)
  const pieces = () => [...el.querySelectorAll<HTMLElement>("[data-event-id='gym']")]
  /** Presses `into` px below the top of the event (from its bottom when negative) and drags it, running `held` before letting go. `across` is how far along its width he presses. */
  const drag = (into: number, down: number, days = 0, held = () => {}, across = 0.5) => {
    const target = pieces()[0]
    const top = (parseFloat(target.style.top) / 100) * 24 * HOUR
    const height = Math.max(20, (parseFloat(target.style.height) / 100) * 24 * HOUR)
    target.getBoundingClientRect = () => new DOMRect(axis, top, wide, height)
    const x = axis + across * wide, y = into < 0 ? top + height + into : top + into
    const send = (type: string, node: EventTarget, dx = 0, dy = 0) => act(() => { node.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, isPrimary: true, button: 0, pointerId: 1, pointerType: "mouse", clientX: x + dx, clientY: y + dy })) })
    act(() => { target.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: x, clientY: y })) })
    const cursor = target.style.getPropertyValue("--cursor")
    send("pointerdown", target)
    for (const part of [0.5, 1]) send("pointermove", window, days * wide * part, down * part)
    held()
    send("pointerup", window, days * wide, down)
    return { cursor, height: Math.round(height), times: saved.map((event) => `${clock(event.start)} to ${clock(event.end)}`) }
  }
  return drag
}

it.each([
  ["half-hour event pressed 5 px below its top", "18:00", 5, 24],
  ["half-hour event pressed in its middle", "18:00", 12, 24],
  ["half-hour event pressed 5 px above its bottom", "18:00", -5, 24],
  ["half-hour event pressed 2 px below its top", "18:00", 2, 24],
  ["half-hour event pressed at its bottom", "18:00", -1, 24],
  ["45-minute event pressed at its top", "18:15", 1, 36],
  ["45-minute event pressed at its bottom", "18:15", -1, 36],
  ["15-minute event pressed at its top", "17:45", 1, 20],
  ["15-minute event pressed at its bottom", "17:45", -1, 20],
  ["45-minute event pressed 9 px below its top", "18:15", 9, 36],
])("moves a %s, and says so with the cursor", (_, end, into, height) => {
  const start = at("17:30")
  expect(draw(start, at(end))(into, -HOUR)).toEqual({ cursor: "", height, times: [`Wed 4:30 PM to ${clock(new Date(at(end).getTime() - 3_600_000))}`] })
})

it.each([
  ["top of an hour-long event", "18:30", 3, "Wed 4:30 PM to Wed 6:30 PM"],
  ["bottom of an hour-long event", "18:30", -3, "Wed 5:30 PM to Wed 5:45 PM"],
  ["top of a 50-minute event", "18:20", 3, "Wed 4:30 PM to Wed 6:20 PM"],
  ["bottom of a 50-minute event", "18:20", -3, "Wed 5:30 PM to Wed 5:45 PM"],
])("stretches the %s, and says so with the cursor", (_, end, into, times) => {
  const drag = draw(at("17:30"), at(end))
  const { cursor, times: saved } = drag(into, into < 0 ? -HOUR * 0.75 : -HOUR)
  expect(cursor).toBe("row-resize")
  expect(saved).toEqual([times])
})

it.each([["moved", 24], ["stretched from its top", 7], ["stretched from its bottom", -7]])("changes nothing when an event is hardly %s", (_, into) => {
  const drag = draw(at("17:40"), at("18:40"))
  for (const by of [5, -5]) expect(drag(into, by).times).toEqual([])
})

it("keeps the day of an event dragged straight down from beside the next one", () => {
  const drag = draw(at("17:30"), at("18:30"), "week")
  expect(drag(24, HOUR, 0.08, undefined, 0.95).times).toEqual(["Wed 6:30 PM to Wed 7:30 PM"])
})

it("moves an event that ends at midnight whole", () => {
  expect(draw(at("22:00"), at("00:00", 17), "week")(40, -HOUR).times).toEqual(["Wed 9:00 PM to Wed 11:00 PM"])
  unmount()
  expect(draw(at("22:00"), at("00:00", 17), "week")(40, 0, 1).times).toEqual(["Thu 10:00 PM to Fri 12:00 AM"])
})

it.each([["moved", 24], ["stretched", -3]])("scrolls for an event near the bottom only once it is %s towards it", (_, into) => {
  const drag = draw(at("17:30"), at("18:30"))
  const grid = [...document.querySelectorAll<HTMLElement>("*")].find((el) => el.className.toString().includes("overflow-auto scrollbar-hide"))!
  const box = 18.5 * HOUR + 10
  grid.getBoundingClientRect = () => new DOMRect(0, 0, WIDTH, box)
  const held = () => act(() => { vi.advanceTimersByTime(500) })
  expect(drag(into, 5, 0, held).times).toEqual([])
  expect(grid.scrollTop).toBe(0)

  const { times } = drag(into, 20, 0, held)
  expect(grid.scrollTop).toBeGreaterThan(HOUR / 2)
  const moved = Math.round((20 + grid.scrollTop) / HOUR * 4) / 4
  const end = clock(new Date(at("18:30").getTime() + moved * 3_600_000))
  expect(times).toEqual([`${into < 0 ? "Wed 5:30 PM" : clock(new Date(at("17:30").getTime() + moved * 3_600_000))} to ${end}`])
})

it.each(["day", "week", "month", "agenda"] as const)("Tab goes from an open event into its details, not on to the next event (%s)", (view) => {
  const rects = vi.spyOn(Element.prototype, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList)
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  unmount = () => { act(() => root.unmount()); el.remove(); rects.mockRestore() }
  const event = { id: "review", title: "Review", start: new Date("2026-12-16T14:00:00-08:00"), end: new Date("2026-12-16T15:00:00-08:00"), color: "blue" as const }
  act(() => root.render(<Calendar defaultView={view} defaultDate={new Date("2026-12-16T09:00:00-08:00")} timeZone="America/Los_Angeles" defaultEvents={[event]} createEvent={() => null} />))
  const shown = el.querySelector<HTMLElement>('[data-event-id="review"]')!
  const press = (key: string) => {
    const down = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })
    act(() => { document.activeElement!.dispatchEvent(down); vi.advanceTimersByTime(50) })
    return down
  }
  act(() => shown.focus())
  expect(press("Tab").defaultPrevented).toBe(false)
  press("Enter")
  const details = document.querySelector('[role="dialog"]')!
  expect(details).not.toBeNull()
  expect(document.activeElement).toBe(shown)
  press("Tab")
  expect(details.contains(document.activeElement)).toBe(true)
  press("Escape")
  expect(document.querySelector('[role="dialog"]')).toBeNull()
})
