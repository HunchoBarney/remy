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

it("keeps exclusions out of a recurring bot schedule", () => {
  expect(readSchedule("Run repo tests every day except Sunday at 9 AM")).toMatchObject({ minute: 540, days: [1, 2, 3, 4, 5, 6] })
  expect(readSchedule("Run tests every day at 9 AM, except Saturdays and Sundays")).toMatchObject({ minute: 540, days: [1, 2, 3, 4, 5] })
  expect(readSchedule("Check the build weekdays except Friday at 12:15pm")).toMatchObject({ minute: 735, days: [1, 2, 3, 4] })
  expect(readSchedule("Summarize last week’s test failures every Monday at 9 AM")).toMatchObject({ minute: 540, days: [1] })
  expect(nextAt({ ...readSchedule("Run tests daily except Sunday at 9 AM")!, time_zone }, at("2026-10-31T16:00:00Z"))).toBe(at("2026-11-02T17:00:00Z"))
})

it.each([
  "Run repo tests on Monday at 9 AM",
  "Run tests one time next Monday at 9 AM",
  "Run tests at 9 tomorrow, not every day",
  "Don’t run tests every Monday",
  "Run tests every Monday except Tuesday",
  "Run tests every Monday except Monday",
  "Run tests weekdays except holidays at 9 AM",
  "Run tests every Monday or Thursday",
  "Run tests on Monday or every day at 9 AM",
  "Excluding Sunday, run repo tests every day at 9 AM",
  "Run tests on Monday instead of every day at 9 AM",
  "Run repo tests on Mondays rather than every day at 9 AM",
  "Sundays off: run repo tests every day at 9 AM",
  "Starting in 2 days, run repo tests every day at 9 AM",
  "Two weeks from now, run repo tests every day at 9 AM",
  "At noon, run repo tests every day at 9 AM",
  "January 12: run repo tests every day at 9 AM",
  "Fri at 9, run repo tests every day at 9 AM",
  "Maybe run the build every day at 9 AM",
  "Run the build on demand, or every Monday at 9 AM",
  "Run tests if the release goes out every day at 9 AM",
  "Run tests every Monday at 9:75",
  "Run tests daily at 0 PM",
  "Run tests daily at 9 AM or 10 AM",
])("does not schedule %s without clarification", (text) => {
  expect(readSchedule(text)).toBeUndefined()
})
