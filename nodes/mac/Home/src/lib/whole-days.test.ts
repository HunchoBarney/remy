import { startOfDay } from "date-fns"
import { afterEach, describe, expect, it, vi } from "vitest"
import { calendarTimes, daysLabel, gridTimes, toHours, toWholeDays } from "./whole-days"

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

it("turns an event that ends at midnight all day on the days it was on, and back to its hours", () => {
  const at = (day: number, hour = 0) => new Date(2026, 11, day, hour)
  for (const [start, end, last] of [[at(22, 22), at(23), 22], [at(22), at(23), 22], [at(22, 9), at(22, 10), 22], [at(22, 22), at(23, 1), 23], [at(22, 22), at(24), 23]] as const) {
    const whole = toWholeDays({ start, end })
    expect(calendarTimes(whole)).toEqual({ start: at(22).getTime(), end: at(last + 1).getTime() })
    expect(toHours(whole)).toEqual({ start, end, isAllDay: false })
  }
})

it.each([["Africa/Cairo", 3, 24], ["America/Havana", 2, 8], ["America/Santiago", 8, 6], ["Asia/Beirut", 2, 29], ["Atlantic/Azores", 2, 29]])("keeps each day around midnight's clock change one day in %s", (zone, month, day) => {
  vi.stubEnv("TZ", zone)
  for (const n of [day - 1, day, day + 1]) {
    const midnight = (d: number) => startOfDay(new Date(2026, month, d, 12)).getTime()
    const event = { start: midnight(n), end: midnight(n + 1), all_day: true }
    expect(calendarTimes({ ...gridTimes(event), isAllDay: true })).toEqual({ start: event.start, end: event.end })
  }
})
