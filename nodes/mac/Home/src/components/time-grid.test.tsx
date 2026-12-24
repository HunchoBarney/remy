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
