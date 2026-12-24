import { afterEach, describe, expect, it, vi } from "vitest"
import { calendarTimes, daysLabel, gridTimes } from "./whole-days"

afterEach(() => vi.unstubAllEnvs())

const zones = ["Pacific/Honolulu", "America/Los_Angeles", "UTC", "Asia/Kolkata", "Pacific/Auckland"]

describe.each(zones)("all-day events in %s", (zone) => {
  const at = (month: number, day: number, hour = 0) => new Date(2026, month, day, hour)
  it("end on their last day in the grid and at the midnight after it in the calendar", () => {
    vi.stubEnv("TZ", zone)
    // Around New Year, and both days the clocks change in Los Angeles and Auckland
    for (const [month, day] of [[11, 31], [2, 8], [3, 5], [8, 27], [10, 1]]) for (const days of [1, 3]) {
      const event = { start: at(month, day).getTime(), end: at(month, day + days).getTime(), all_day: true }
      const last = at(month, day + days - 1)
      const grid = gridTimes(event)
      expect(grid).toEqual({ start: at(month, day), end: last })
      expect(calendarTimes({ ...grid, isAllDay: true })).toEqual({ start: event.start, end: event.end })
      expect(gridTimes({ ...event, end: event.end - 1000 })).toEqual(grid)
    }
  })
})

it("leaves an event with hours alone", () => {
  const event = { start: new Date(2026, 11, 22, 23).getTime(), end: new Date(2026, 11, 23).getTime() }
  const grid = gridTimes(event)
  expect(grid).toEqual({ start: new Date(event.start), end: new Date(event.end) })
  expect(calendarTimes(grid)).toEqual(event)
})

it("covers the whole days of an event he switches to all day", () => {
  expect(calendarTimes({ start: new Date(2026, 11, 22, 9), end: new Date(2026, 11, 22, 10), isAllDay: true }))
    .toEqual({ start: new Date(2026, 11, 22).getTime(), end: new Date(2026, 11, 23).getTime() })
})

it("names one day once and several from first to last", () => {
  const now = new Date(2026, 11, 21, 9).getTime(), day = (n: number) => new Date(2026, 11, n).getTime()
  expect(daysLabel(day(22), day(23), now)).toBe("Tomorrow")
  expect(daysLabel(day(22), day(25), now)).toBe("Tomorrow – Dec 24")
})
