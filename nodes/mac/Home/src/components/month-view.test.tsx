// @vitest-environment happy-dom
import { act, Activity } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { getMonthShown, getMostShownMonth, getPeriodStart } from "@/lib/event-utils"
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
  Reflect.deleteProperty(HTMLElement.prototype, "clientWidth")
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

const title = (el: Element) => el.querySelector("h2")!.textContent!.trim()
const press = (name: string) => act(() => [...document.querySelectorAll("button")].find((button) => (button.getAttribute("aria-label") ?? button.textContent)!.trim() === name)!.click())
const key = (name: string) => act(() => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true })) })
const pass = (ms: number) => act(() => { vi.advanceTimersByTime(ms) })
const month = (date: Date) => date.toLocaleDateString("en-US", { month: "long", year: "numeric" })

/** Calendar as he opens it, on this week */
function open(weekStartsOn: 0 | 1 = 0, showWeekends = true) {
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  unmount = () => { act(() => root.unmount()); el.remove() }
  act(() => root.render(<Calendar timeZone="America/Los_Angeles" defaultEvents={[]} defaultWeekStartsOn={weekStartsOn} defaultViewSettings={{ showWeekends }} createEvent={() => null} />))
  return el
}

const settings = [[0, true], [1, true], [0, false], [1, false]] as const

it.each(settings)("names today's month when Month opens and on Today, weeks from day %d, weekends %s", (weekStartsOn, showWeekends) => {
  height = 600
  const el = open(weekStartsOn, showWeekends)
  // The first and last day of each month of a leap year
  for (const day of Array.from({ length: 24 }, (_, n) => new Date(2028, Math.ceil(n / 2), n % 2, 13))) {
    vi.setSystemTime(day)
    key("w")
    key("t")
    key("m")
    expect(title(el), `M on ${day}`).toBe(month(day))
    press("Next month")
    key("t")
    expect(title(el), `Today on ${day}`).toBe(month(day))
  }
}, 20_000)

it.each(settings)("opens on a view mostly of the month, any day of two years, weeks from day %d, weekends %s", (weekStartsOn, showWeekends) => {
  for (let day = new Date(2027, 0, 1, 13); day.getFullYear() < 2029; day.setDate(day.getDate() + 1)) {
    const start = getPeriodStart(day, "month", weekStartsOn, 7, showWeekends)
    expect(month(getMonthShown(start, weekStartsOn, showWeekends)), `${day}`).toBe(month(day))
  }
})

it.each(settings)("moves one month with each arrow, weeks from day %d, weekends %s", (weekStartsOn, showWeekends) => {
  height = 600
  vi.setSystemTime(new Date(2027, 0, 31, 13))
  const el = open(weekStartsOn, showWeekends)
  key("m")
  for (let n = 1; n <= 24; n++) { press("Next month"); expect(title(el)).toBe(month(new Date(2027, n, 1))) }
  for (let n = 23; n >= -12; n--) { press("Previous month"); expect(title(el)).toBe(month(new Date(2027, n, 1))) }
}, 20_000)

const wheel = (el: Element, deltaY: number) => act(() => { el.querySelector("[data-date]")!.dispatchEvent(new WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true })) })

it("names the month that fills most of the view while he scrolls, without going back and forth", () => {
  height = 600
  const el = open()
  key("m")
  pass(1000)
  // Nov 29 is on top. With Dec 13 on top January has 23 of the 42 days
  const titles = Array.from({ length: 30 }, () => { wheel(el, 10); return title(el) })
  expect(titles.filter((name, i) => name !== titles[i - 1])).toEqual(["December 2026", "January 2027"])
  const turn = titles.indexOf("January 2027")
  expect(turn * 10).toBeGreaterThan(150)
  expect(turn * 10).toBeLessThan(200)
  // A hand resting where the title turned
  wheel(el, (turn + 1) * 10 - 300)
  const rest = Array.from({ length: 20 }, (_, i) => { wheel(el, i % 2 ? 12 : -12); return title(el) })
  expect(new Set(rest).size).toBe(1)
  pass(1000)
  expect(title(el)).toBe("January 2027")
  press("Next month")
  expect(title(el)).toBe("February 2027")
  press("Previous month")
  expect(title(el)).toBe("January 2027")
})

it("moves from the month in the title when an arrow stops a scroll", () => {
  height = 600
  const el = open()
  key("m")
  pass(1000)
  wheel(el, 260)
  expect(title(el)).toBe("January 2027")
  press("Next month")
  expect(title(el)).toBe("February 2027")
  pass(1000)
  expect(title(el)).toBe("February 2027")
})

it("keeps the title when a second flick comes while the first one settles", () => {
  height = 600
  const el = open()
  key("m")
  pass(1000)
  wheel(el, 300)
  const titles = [title(el)]
  for (const wait of [200, 250, 340]) {
    pass(wait)
    wheel(el, 10)
    titles.push(title(el))
    pass(1)
    titles.push(title(el))
  }
  pass(1000)
  expect(new Set([...titles, title(el)])).toEqual(new Set(["January 2027"]))
})

/** The days on screen in Week */
const week = (el: Element) => [...el.querySelectorAll("[role=group]:not([inert])")].map((node) => node.getAttribute("aria-label")).filter((label) => /\d/.test(label ?? ""))

it.each([100, 200, 300])("lands once when he goes to Week %d ms after a scroll", (wait) => {
  height = 600
  const el = open()
  key("m")
  pass(1000)
  wheel(el, 300)
  pass(wait)
  key("w")
  const landed = week(el)
  expect(landed).toHaveLength(7)
  expect(title(el)).toMatch(/January/)
  pass(1000)
  expect(week(el)).toEqual(landed)
})

it.each([0, 100, 170, 300, 1000])("finishes a scroll he left Calendar %d ms after, once he is back", (wait) => {
  height = 600
  const el = document.body.appendChild(document.createElement("div"))
  const root = createRoot(el)
  unmount = () => { act(() => root.unmount()); el.remove() }
  const events = [{ id: "late", title: "Late", start: new Date(2027, 1, 3, 9), end: new Date(2027, 1, 3, 10) }]
  const calendar = (mode: "visible" | "hidden") => act(() => root.render(<Activity mode={mode}><Calendar timeZone="America/Los_Angeles" defaultEvents={events} createEvent={() => null} /></Activity>))
  const rows = () => el.querySelector<HTMLElement>("[style*='translateY']")!.style.transform
  calendar("visible")
  key("m")
  pass(1000)
  const rest = rows()
  wheel(el, 400)
  pass(wait)
  calendar("hidden")
  pass(5000)
  calendar("visible")
  pass(1000)
  expect(title(el)).toBe("January 2027")
  // The date moved with the rows, so the events of the new weeks are there
  expect(rows()).toBe(rest)
  expect(el.querySelector("[data-event-id='late']")).not.toBeNull()
  press("Next month")
  expect(title(el)).toBe("February 2027")
})

it("goes back to the days he left when he had scrolled Week sideways", () => {
  height = 600
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 760 })
  const el = open()
  key("w")
  pass(1000)
  const whole = week(el)
  act(() => { el.querySelector("[role=group]")!.dispatchEvent(new WheelEvent("wheel", { deltaX: 200, bubbles: true, cancelable: true })) })
  pass(1000)
  const left = week(el)
  expect(left).toHaveLength(7)
  expect(left[0]).not.toBe(whole[0])
  expect(whole).toContain(left[0])
  key("m")
  key("w")
  expect(week(el)).toEqual(left)
})

it("goes back to the week he left, or to the month he moved to", () => {
  height = 600
  const el = open()
  key("w")
  const today = week(el)
  press("Next week")
  const left = week(el)
  expect(left).toHaveLength(7)
  expect(left).not.toEqual(today)
  key("m")
  key("w")
  expect(week(el)).toEqual(left)
  // A scroll that stays in the month
  key("m")
  pass(1000)
  wheel(el, 100)
  pass(1000)
  expect(title(el)).toBe("December 2026")
  key("w")
  expect(week(el)).toEqual(left)
  // Today is this week again
  key("m")
  key("t")
  key("w")
  expect(week(el)).toEqual(today)
  key("m")
  press("Next month")
  press("Next month")
  key("w")
  expect(title(el)).toMatch(/February/)
  key("m")
  expect(title(el)).toBe("February 2027")
})

it.each([0, 1] as const)("goes to a week with a day of the month he moved to, with weekends hidden, weeks from day %d", (weekStartsOn) => {
  height = 600
  const el = open(weekStartsOn, false)
  key("m")
  for (let n = 1; n <= 12; n++) {
    press("Next month")
    const name = title(el)
    key("w")
    key("m")
    expect(title(el)).toBe(name)
  }
}, 20_000)

it.each(settings)("names the month most of the days on screen are in, in Week and Day, weeks from day %d, weekends %s", (weekStartsOn, showWeekends) => {
  height = 600
  const el = open(weekStartsOn, showWeekends)
  key("w")
  // The month of the middle day on screen: Wednesday, or Thursday in a full week from Monday
  const middle = new Date(2026, 11, weekStartsOn === 1 && showWeekends ? 17 : 16)
  for (let n = 0; n < 60; n++) {
    expect(title(el), `Week of ${middle}`).toContain(month(middle))
    press("Next week")
    middle.setDate(middle.getDate() + 7)
  }
  key("d")
  const day = new Date(2026, 11, 16)
  for (let n = 0; n < 25; n++) {
    expect(title(el), `${day}`).toContain(month(day))
    press("Next day")
    do day.setDate(day.getDate() + 1); while (!showWeekends && [0, 6].includes(day.getDay()))
  }
}, 20_000)

it("names the later month when two fill as many days", () => {
  expect(month(getMostShownMonth([new Date(2026, 11, 31), new Date(2027, 0, 1)]))).toBe("January 2027")
})

it.each(settings)("keeps the month or year in the title when he goes to Week and back, weeks from day %d, weekends %s", (weekStartsOn, showWeekends) => {
  height = 600
  const el = open(weekStartsOn, showWeekends)
  key("m")
  for (let n = 1; n <= 24; n++) {
    press("Next month")
    const name = title(el)
    key("w")
    expect(title(el)).toContain(name)
    key("m")
    expect(title(el)).toBe(name)
  }
  key("y")
  for (let n = 1; n <= 6; n++) {
    press("Next year")
    const name = title(el)
    key("w")
    expect(title(el)).toContain(`January ${name}`)
    key("y")
    expect(title(el)).toBe(name)
  }
}, 20_000)

it("keeps notices off an event he opened", () => {
  height = 600
  const el = show([{ id: "gym", title: "Gym", start: at(16, 9), end: at(16, 10) }])
  act(() => el.querySelector<HTMLElement>("[data-event-id=gym]")!.click())
  expect(document.querySelector('[aria-label="Event details"]')!.matches("[data-clear]")).toBe(true)
})
