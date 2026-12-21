import { describe, expect, it } from "vitest"
import type { CalEvent, Weather } from "@/bridge/types"
import { dayWindow, departureHour } from "./day-strip"

const at = (hour: number, minute = 0) => new Date(2026, 11, 10, hour, minute).getTime()
const meeting: CalEvent = { id: "call", calendar: "work", title: "Review", start: at(14, 40), end: at(15, 25) }
const trip: CalEvent = { id: "trip", calendar: "home", title: "Climbing", start: at(18, 30), end: at(20), place: "Gym", leave_by: at(18, 5) }
const hour = (at: number) => ({ at, code: 2, temp: 48, rain: 0 })
const hours: Weather["hours"] = [hour(at(17)), hour(at(18)), hour(at(19))]

describe("Home day strip", () => {
  it("counts to the first event but still finds the next departure", () => {
    const day = dayWindow([meeting, trip], {}, at(14))
    expect(day.minutes).toBe(40)
    expect(day.departure).toMatchObject({ at: at(18, 5), title: "Climbing" })
    expect(dayWindow([trip], {}, at(17, 30)).minutes).toBe(35)
  })

  it("never calls time free during a meeting, travel or an unknown gap", () => {
    expect(dayWindow([meeting, trip], {}, at(14, 50)).minutes).toBeUndefined()
    expect(dayWindow([trip], {}, at(18, 10))).toEqual({})
    expect(dayWindow([], {}, at(14))).toEqual({})
    expect(dayWindow([{ ...meeting, all_day: true }], {}, at(14))).toEqual({})
  })

  it("uses cached travel only for the matching event start and place", () => {
    const travel = { trip: { place: "Gym", start: trip.start, at: at(17), leave_by: at(17, 55) } }
    expect(dayWindow([trip], travel, at(17)).departure?.at).toBe(at(17, 55))
    expect(dayWindow([{ ...trip, place: "Park" }], travel, at(17)).departure?.at).toBe(trip.leave_by)
    expect(dayWindow([{ ...trip, start: at(19) }], travel, at(17)).departure?.at).toBe(trip.leave_by)
  })

  it("uses the nearest forecast, never projecting across a missing hour", () => {
    expect(departureHour(hours, at(18, 5))?.at).toBe(at(18))
    expect(departureHour(hours, at(18, 52))?.at).toBe(at(19))
    expect(departureHour(hours, at(20))).toBeUndefined()
    expect(departureHour([], at(18))).toBeUndefined()
  })
})
