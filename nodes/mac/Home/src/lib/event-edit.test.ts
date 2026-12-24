import { expect, it } from "vitest"
import type { CalEvent } from "@/bridge/types"
import { type EventDetails, fieldsOf, isShared, namesOf, planOf, startAt, takesGuests } from "./event-edit"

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

it("keeps the event as long as it was when its start moves, over a day too", () => {
  const next = startAt({}, planOf({}, once), ["2027-01-07", "23:30"])
  expect(planOf(next, once).change).toEqual({ start: at(7, 23, 30), end: at(8, 0, 30), all_day: false })
  const trip: EventDetails = { ...once, start: at(5), end: at(8), all_day: true }
  expect(planOf(startAt({}, planOf({}, trip), ["2027-01-10", "00:00"]), trip).change).toEqual({ start: at(10), end: at(13), all_day: true })
  expect(planOf({ from: ["2027-01-05", "11:00"] }, once).wrong).toBe("It ends before it starts.")
  expect(planOf({ to: ["", "10:00"] }, once).wrong).toBe("Choose a date and time.")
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
