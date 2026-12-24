// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { Calendar } from "./calendar"
import type { CalendarEvent } from "./calendar-types"
import { getVisibleEventIds } from "@/lib/event-selection"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let height = 0
let unmount = () => {}
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date("2026-12-16T13:30:00-08:00"))
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => height })
  vi.stubGlobal("ResizeObserver", class {
    constructor(private readonly measured: (sizes: []) => void) {}
    observe() { this.measured([]) }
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

function show(events: CalendarEvent[], showWeekends = true) {
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  unmount = () => { act(() => root.unmount()); el.remove() }
  act(() => root.render(<Calendar defaultView="month" defaultDate={new Date()} timeZone="America/Los_Angeles" defaultEvents={events} defaultViewSettings={{ showWeekends }} createEvent={() => null} />))
  return el
}

// 84 px is a cell in his 1263x686 window; four rows fill 93 px exactly
it.each([84, 90, 93, 120, 143, 200])("hides events behind \"more\" only when they don't fit in a %d px day", (cell) => {
  height = cell * 6
  const events = Array.from({ length: 14 }, (_, n) => [
    ...Array.from({ length: n }, (_, i) => ({ id: `${n}-${i}`, title: `Event ${i}`, start: at(n + 1, 8 + i), end: at(n + 1, 9 + i) })),
    ...(n > 6 ? [{ id: `${n}-all`, title: "All day", start: at(n + 1, 0), end: at(n + 1, 0), isAllDay: true }] : []),
  ]).flat()
  const el = show(events)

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

const allDay = (title: string, from: number, to = from) => ({ id: title, title, start: at(from, 0), end: at(to, 0), isAllDay: true })
const timed = (title: string, day: number, hour: number) => ({ id: title, title, start: at(day, hour), end: at(day, hour + 1) })

/** What each day of December shows: its events by row, also a bar drawn from an earlier day, how many are behind "more", and the px left over */
function read(el: Element, cell: number) {
  const days = new Map([...el.querySelectorAll<HTMLElement>("[data-date^='2026-12-']")].map((node) => {
    const [header, ...boxes] = [...node.children]
    return [Number(node.dataset.date!.slice(-2)), {
      node, more: 0, rows: new Map<string, number>(),
      free: cell - 1 - px(header, "height") - boxes.reduce((sum, box) => sum + stack(box), 0),
    }]
  }))
  for (const [day, { node }] of days) {
    [...node.children].slice(1).flatMap((box) => [...box.children]).forEach((row, index) => {
      const more = /^(\d+) more$/.exec(row.textContent!)
      if (more) days.get(day)!.more = Number(more[1])
      const id = (row.matches("[data-event-id]") ? row : row.querySelector("[data-event-id]"))?.getAttribute("data-event-id")
      if (id) for (let n = 0; n < (parseFloat((row as HTMLElement).style.width) || 100) / 100; n++) days.get(day + n)!.rows.set(id, index)
    })
  }
  return days
}

it.each([84, 90, 93, 120, 143, 200])("keeps all-day events inside a %d px day and counts the rest in \"more\"", (cell) => {
  height = cell * 6
  const events = [
    allDay("Trip", 6, 10), allDay("Visit", 8, 11), allDay("Course", 9, 12), timed("Lunch", 11, 12), timed("Call", 7, 9),
    ...Array.from({ length: 5 }, (_, i) => allDay(`Wednesday ${i}`, 9)),
    // One all-day event on the 13th, seven on the 19th
    ...Array.from({ length: 7 }, (_, n) => Array.from({ length: n + 1 }, (_, i) => allDay(`${n}-${i}`, 13 + n))).flat(),
  ]
  const days = read(show(events), cell)
  const rows = Math.floor((cell - 25) / 17)
  const kept = new Map<string, number>()
  for (let day = 6; day < 20; day++) {
    const { free, more, rows: shown } = days.get(day)!
    const all = events.filter(({ start, end }) => start < at(day + 1, 0) && end >= at(day, 0)).length
    expect(free).toBeGreaterThanOrEqual(0)
    expect(shown.size + more).toBe(all)
    expect(more).toBe(all > rows ? all - rows + 1 : 0)
    for (const title of ["Trip", "Visit", "Course"]) {
      const row = shown.get(title)
      if (row === undefined) continue
      expect(row).toBe(kept.get(title) ?? row)
      kept.set(title, row)
    }
  }
  expect([...kept.keys()].sort()).toEqual(["Course", "Trip", "Visit"])
})

it("opens an event's details from its first bar when its first day has no room for it", () => {
  height = 84 * 6
  const el = show([allDay("Trip", 6, 10), allDay("Visit", 7, 10), allDay("Course", 9, 11), timed("Lunch", 9, 12)])
  const days = read(el, 84)
  expect([9, 10, 11].map((day) => days.get(day)!.rows.has("Course"))).toEqual([false, true, true])
  act(() => days.get(10)!.node.querySelector<HTMLElement>("[data-event-id='Course']")!.click())
  act(() => { vi.runOnlyPendingTimers() })
  expect(document.querySelectorAll("[role=dialog]")).toHaveLength(1)
})

it("shows an event that starts on a hidden Sunday on the weekdays after it", () => {
  height = 84 * 6
  const days = read(show([allDay("Trip", 6, 8), allDay("Weekend", 11, 12)], false), 84)
  expect([7, 8, 9, 11].map((day) => [...days.get(day)!.rows.keys()])).toEqual([["Trip"], ["Trip"], [], ["Weekend"]])
})

it("fades an all-day event only once its last day is over", () => {
  height = 143 * 6
  const day = (id: string, from: number, to: number) => ({ id, title: id, start: at(from, 0), end: at(to, 0), isAllDay: true })
  const el = show([day("yesterday", 15, 15), day("today", 16, 16), day("ends today", 14, 16)])
  const faded = (id: string) => /(^|\s)opacity-50/.test([...el.querySelectorAll(`[data-event-id="${id}"], [data-event-id="${id}"] *`)].map((node) => node.getAttribute("class")).join(" "))
  expect(["yesterday", "today", "ends today"].map(faded)).toEqual([true, false, false])
})

it("selects an all-day event on the first day in view with the rest", () => {
  const first = { id: "first", title: "Off", start: at(13, 0), end: at(13, 0), isAllDay: true }
  expect(getVisibleEventIds([first], { start: at(13, 0), end: at(20, 0) })).toEqual(["first"])
  expect(getVisibleEventIds([first], { start: at(14, 0), end: at(21, 0) })).toEqual([])
})
