import { expect, it } from "vitest"
import { nextAt, scheduleWords } from "./schedule"
import { readSchedule } from "@/next/bot-draft"

const time_zone = "America/Los_Angeles"
const at = (iso: string) => Date.parse(iso)

it("says when in words", () => {
  const words = (minute: number, days?: number[]) => scheduleWords({ minute, days, time_zone })
  expect([words(480), words(540, [1, 2, 3, 4, 5]), words(1170, [6, 0]), words(0, [1]), words(720, [5, 1, 3])]).toEqual(["Every day at 8 AM", "Weekdays at 9 AM", "Weekends at 7:30 PM", "Mondays at 12 AM", "Mon, Wed and Fri at 12 PM"])
})

it("starts a time the clocks skip as late as the skip, as the brain does", () => {
  expect(nextAt({ minute: 150, time_zone }, at("2027-03-14T00:00:00Z"))).toBe(at("2027-03-14T10:30:00Z"))
})

it("finds the next start by the clock where it was made, across the end of daylight time", () => {
  const daily = { minute: 480, time_zone }
  expect(nextAt(daily, at("2026-12-21T15:59:00Z"))).toBe(at("2026-12-21T16:00:00Z"))
  expect(nextAt(daily, at("2026-12-21T16:00:00Z"))).toBe(at("2026-12-22T16:00:00Z"))
  expect(nextAt(daily, at("2026-10-31T16:00:00Z"))).toBe(at("2026-11-01T16:00:00Z"))
  expect(nextAt({ minute: 540, days: [1, 2, 3, 4, 5], time_zone }, at("2026-12-26T01:30:00Z"))).toBe(at("2026-12-28T17:00:00Z"))
})

it("reads a schedule out of a sentence, and none out of one that names no time", () => {
  const read = (text: string) => { const s = readSchedule(text); return s && scheduleWords(s) }
  expect(read("Fix failing tests every night")).toBe("Every day at 9 PM")
  expect(read("Check prices weekdays at 7:15 am")).toBe("Weekdays at 7:15 AM")
  expect(read("Tidy my inbox every Monday and Thursday at 5pm")).toBe("Mon and Thu at 5 PM")
  expect(read("Reply to people I know")).toBeUndefined()
})
