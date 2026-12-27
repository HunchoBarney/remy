import { expect, it, vi } from "vitest"
import type { CalEvent } from "@/bridge/types"
import { type EventDetails, fieldsOf, follow, isShared, namesOf, planOf, startAt, startsOn, switchDay, takesGuests } from "./event-edit"

const at = (day: number, hour = 0, minute = 0) => new Date(2027, 0, day, hour, minute).getTime()
const ana = { name: "Ana Ruiz", email: "ana@example.com", status: "yes" as const }
// Tuesday, January 5
const once: EventDetails = { title: "Review", start: at(5, 9), end: at(5, 10), guests: [ana, { name: "Me", email: "me@example.com", you: true }], can: "change" }
const weekly: EventDetails = { ...once, rule: ["RRULE:FREQ=WEEKLY"], repeat: { every: "week" }, says: "every week on Tue", scopes: { change: ["one", "following", "all"], delete: ["one", "following", "all"] } }

it("sends only what still differs from Google", () => {
  expect(planOf({}, once).change).toEqual({})
  expect(planOf({ title: "Review ", from: ["2027-01-05", "09:00"], to: ["2027-01-05", "10:00"], add: [{ email: "ANA@example.com" }], remove: ["gone@example.com"], repeat: null }, once).change).toEqual({})
  expect(planOf({ title: "Budget", add: [{ email: "bo@example.com", name: "Bo" }], remove: ["ana@example.com"] }, once).change)
    .toEqual({ title: "Budget", add: [{ email: "bo@example.com", name: "Bo" }], remove: ["ana@example.com"] })
})

it("names everyone Google would email, with whoever is taken off, and never him", () => {
  const { told, guests } = planOf({ add: [{ email: "bo@example.com" }], remove: ["ana@example.com"] }, once)
  expect(told.map(({ email, gone }) => [email, gone])).toEqual([["bo@example.com", undefined], ["ana@example.com", true]])
  expect(guests.map(({ email }) => email)).toEqual(["me@example.com", "bo@example.com"])
  expect(namesOf([{ name: "Al", email: "a@x.co" }, { name: "Al", email: "b@x.co" }])).toBe("Al (a@x.co) and Al (b@x.co)")
})

it("makes an event that ends at midnight all day on its own day, and gives its hours back", () => {
  for (const [start, end, last] of [[at(5, 22), at(6), 5], [at(5, 22), at(7), 6], [at(5, 9), at(5, 10), 5], [at(5, 22), at(6, 1), 6]]) {
    const late = { ...once, start, end }
    const on = switchDay(planOf({}, late), true)
    expect(planOf(on, late).change).toEqual({ start: at(5), end: at(last + 1), all_day: true })
    expect(planOf(switchDay(planOf(on, late), false), late).change).toEqual({})
  }
})

it("keeps the event as long as it was when its start moves, over a day too", () => {
  const next = startAt({}, planOf({}, once), ["2027-01-07", "23:30"])
  expect(planOf(next, once).change).toEqual({ start: at(7, 23, 30), end: at(8, 0, 30), all_day: false })
  const trip: EventDetails = { ...once, start: at(5), end: at(8), all_day: true }
  expect(planOf(startAt({}, planOf({}, trip), ["2027-01-10", "00:00"]), trip).change).toEqual({ start: at(10), end: at(13), all_day: true })
  expect(planOf({ from: ["2027-01-05", "11:00"] }, once).wrong).toBe("It ends before it starts.")
  expect(planOf({ to: ["", "10:00"] }, once).wrong).toBe("Choose a date and time.")
})

it("keeps the known second occurrence of a repeated hour when changing the end or moving away", () => {
  vi.stubEnv("TZ", "America/Los_Angeles")
  try {
    const start = Date.parse("2027-11-07T01:30-08:00"), end = Date.parse("2027-11-07T02:30-08:00")
    const later = { ...weekly, start, end, day: "2027-11-02" }
    expect(planOf({ to: ["2027-11-07", "03:00"] }, later).change).toEqual({ start, end: Date.parse("2027-11-07T11:00Z"), all_day: false })
    const moved = startAt({}, planOf({}, later), ["2027-11-08", "01:30"])
    expect(planOf(moved, later)).toMatchObject({ on: later.day, scope: "one", to: ["2027-11-08", "02:30"] })
  } finally {
    vi.unstubAllEnvs()
  }
})

it("asks which dates only where Google can do it", () => {
  expect(planOf({ title: "Budget" }, once).scopes).toEqual([])
  expect(planOf({ title: "Budget" }, weekly)).toMatchObject({ scopes: ["one", "following", "all"], scope: "one" })
  // One date can't repeat by itself
  expect(planOf({ repeat: { every: "day" }, scope: "one" }, weekly)).toMatchObject({ scopes: ["following", "all"], scope: "following", change: { repeat: { every: "day" } } })
  expect(planOf({ repeat: null }, weekly)).toMatchObject({ scope: "following", change: { repeat: null } })
  expect(planOf({ repeat: { every: "week", days: ["TU"] } }, weekly).change).toEqual({})
  expect(planOf({ repeat: { every: "week", until: "2027-01-01" } }, once).wrong).toBe("It stops repeating before it starts.")
})

it("moves a weekly repeat along with its event, and says so before he saves", () => {
  const words = startAt({ repeat: { every: "week", days: ["TU", "TH"] } }, planOf({ repeat: { every: "week", days: ["TU", "TH"] } }, once), ["2027-01-06", "09:00"])
  expect(words.repeat).toEqual({ every: "week", days: ["WE", "TH"] })
  // One date moved alone leaves the rest of the series on Tuesday; every date moved takes it along.
  const dragged = startAt({}, planOf({}, weekly), ["2027-01-07", "09:00"])
  expect(planOf({ ...dragged, scope: "one" }, weekly)).toMatchObject({ on: "2027-01-05", repeat: { every: "week" } })
  expect(planOf({ ...dragged, scope: "all" }, weekly)).toMatchObject({ on: "2027-01-07", repeat: { every: "week" } })
})

it("knows an event a plain save would change behind others' backs", () => {
  const event = { id: "e", calendar: "c", title: "Review", start: 0, end: 1 } as CalEvent
  expect(isShared(event)).toBe(false)
  expect(isShared({ ...event, attendees: [{ name: "Me", you: true }] })).toBe(false)
  expect(isShared({ ...event, attendees: [{ name: "Me", you: true }, ana] })).toBe(true)
  expect(isShared({ ...event, repeats: true })).toBe(true)
  expect(takesGuests({ source: "googlecalendar", writable: true }, ["event.edit"])).toBe(true)
  expect(takesGuests({ source: "googlecalendar", writable: true }, [])).toBe(false)
  expect(takesGuests({ source: "outlook", writable: true }, ["event.edit"])).toBe(false)
  expect(fieldsOf(at(5), at(6), true)).toMatchObject({ from: ["2027-01-05", "00:00"], to: ["2027-01-05", "23:59"] })
})

it("reads a date that was moved by itself against its own day in the series", () => {
  // The Monday series has this one on Tuesday, January 5
  const own: EventDetails = { ...weekly, repeat: { every: "week", days: ["MO"] }, day: "2027-01-04", apart: 1 }
  const later = { from: ["2027-01-05", "11:00"] as [string, string], to: ["2027-01-05", "12:00"] as [string, string], scope: "all" as const }
  expect(planOf(later, own)).toMatchObject({ on: "2027-01-04", repeat: { every: "week", days: ["MO"] }, reset: 1, change: { start: at(5, 11), end: at(5, 12) } })
  expect(planOf(later, own).wrong).toBeUndefined()
  expect(planOf({ ...later, from: ["2027-01-06", "11:00"], to: ["2027-01-06", "12:00"] }, own).wrong).toContain("moved on its own")
  expect(planOf({ title: "Budget", scope: "all" }, own).reset).toBe(0)
})

it("starts a repeat on the first day it falls on", () => {
  expect(startsOn({ every: "week", days: ["TU", "FR"] }, "2027-01-10")).toEqual({ day: "2027-01-12", repeat: { every: "week", days: ["TU", "FR"] } })
  // January 20 is the third Wednesday
  expect(startsOn({ every: "month", nth: 1 }, "2027-01-20")).toEqual({ day: "2027-01-20", repeat: { every: "month", nth: 3 } })
})

it("keeps the end he chose when the event he is adding moves", () => {
  expect(follow({ every: "week", days: ["TU"], until: "2027-02-02" }, "2027-01-05", "2027-01-07")).toEqual({ every: "week", days: ["TH"], until: "2027-02-02" })
})

it("says a repeat picked on a date moved by itself as the series will have it", () => {
  const own: EventDetails = { ...weekly, repeat: { every: "week", days: ["MO"] }, day: "2027-01-04", apart: 1 }
  const plan = planOf({ repeat: { every: "week", count: 3 }, scope: "all" }, own)
  expect(plan).toMatchObject({ on: "2027-01-04", from: ["2027-01-05", "09:00"], change: { repeat: { every: "week", count: 3 } } })
  expect(plan.change.start).toBeUndefined()
})

it("waits for a year that is still being typed", () => {
  const from: [string, string] = ["12026-12-14", "09:00"], to: [string, string] = ["12026-12-14", "10:00"], days = { every: "week" as const, days: ["MO" as const] }
  expect(planOf({ from, to, repeat: days }, once).wrong).toBe("Choose a date and time.")
  expect(planOf({ from, to, scope: "all" }, { ...weekly, repeat: { every: "week", until: "2027-02-01" } }).wrong).toBe("Choose a date and time.")
  // The repeat moves the event to Monday while only its end is half typed
  expect(planOf({ to, repeat: days }, once).wrong).toBe("Choose a date and time.")
  // And he can put it right again, for a time and for whole days
  for (const all_day of [false, true]) {
    const typing = startAt({ all_day, repeat: days }, planOf({ all_day, repeat: days }, once), from)
    expect(startAt(typing, planOf(typing, once), ["2027-01-04", "09:00"]).from).toEqual(["2027-01-04", "09:00"])
  }
  expect(startsOn(days, "12026-12-14")).toEqual({ day: "12026-12-14", repeat: days })
  expect(follow(days, "2027-01-04", "12026-12-14")).toEqual(days)
})
