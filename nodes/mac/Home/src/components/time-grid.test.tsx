// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { Calendar } from "./calendar"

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
