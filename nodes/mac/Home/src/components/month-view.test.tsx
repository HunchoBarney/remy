// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { Calendar } from "./calendar"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let height = 0
let unmount = () => {}
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date("2026-12-16T13:30:00-08:00"))
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => height })
  vi.stubGlobal("ResizeObserver", class {
    constructor(private readonly measured: () => void) {}
    observe() { this.measured() }
    unobserve() {}
    disconnect() {}
  })
})
afterEach(() => {
  unmount()
  Reflect.deleteProperty(HTMLElement.prototype, "clientHeight")
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const at = (day: number, hour: number) => new Date(2026, 11, day, hour)
const px = (node: Element, side: "height" | "gap" | "paddingBottom") => parseFloat((node as HTMLElement).style[side]) || 0

/** Height of a stack of rows as drawn: the rows, the gaps between them and the space under them */
const stack = (box: Element) => {
  const rows = [...box.children].map((row) => row.matches("[style*='height']") ? row : row.querySelector("[style*='height']")!)
  return rows.reduce((sum, row) => sum + px(row, "height"), 0) + px(box, "gap") * Math.max(0, rows.length - 1) + px(box, "paddingBottom")
}

// 84 px is a cell in his 1263x686 window; four rows fill 93 px exactly
it.each([84, 90, 93, 120, 143, 200])("hides events behind \"more\" only when they don't fit in a %d px day", (cell) => {
  height = cell * 6
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  unmount = () => { act(() => root.unmount()); el.remove() }
  const events = Array.from({ length: 14 }, (_, n) => [
    ...Array.from({ length: n }, (_, i) => ({ id: `${n}-${i}`, title: `Event ${i}`, start: at(n + 1, 8 + i), end: at(n + 1, 9 + i) })),
    ...(n > 6 ? [{ id: `${n}-all`, title: "All day", start: at(n + 1, 0), end: at(n + 1, 0), isAllDay: true }] : []),
  ]).flat()
  act(() => root.render(<Calendar defaultView="month" defaultDate={new Date()} timeZone="America/Los_Angeles" defaultEvents={events} createEvent={() => null} />))

  const hidden = Array.from({ length: 14 }, (_, n) => {
    const day = el.querySelector(`[data-date="2026-12-${String(n + 1).padStart(2, "0")}"]`)!
    const [header, ...boxes] = [...day.children]
    const shown = day.querySelectorAll("[data-event-id]")
    const more = Number([...day.querySelectorAll("button")].map((button) => /^(\d+) more$/.exec(button.textContent!)?.[1]).find(Boolean) ?? 0)
    const drawn = px(header, "height") + boxes.reduce((sum, box) => sum + stack(box), 0)
    // The border takes the last pixel
    const free = cell - 1 - drawn
    expect(shown.length + more).toBe(n + Number(n > 6))
    expect(px(header, "height")).toBeGreaterThan(0)
    expect(free).toBeGreaterThanOrEqual(0)
    // One of the hidden events would take the place of "more"
    if (more) expect((more - 1) * (px(shown[0], "height") + px(boxes.at(-1)!, "gap"))).toBeGreaterThan(free)
    return more
  })
  expect(hidden[1]).toBe(0)
  expect(hidden[13]).toBeGreaterThan(0)
})
