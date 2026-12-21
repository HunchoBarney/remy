import { describe, expect, it, vi } from "vitest"
import { parseQuickEvent, repeatedHour } from "./quick-event"

const june = (day: number, hour: number, minute = 0) => new Date(2026, 5, day, hour, minute).getTime()
const now = june(17, 12)

describe("Calendar quick add", () => {
  it("keeps a two-hour duration when the draft is written on spring-forward day", () => {
    vi.stubEnv("TZ", "America/Los_Angeles")
    try {
      const now = new Date(2026, 2, 8, 12).getTime()
      const start = new Date(2026, 2, 13, 15).getTime()
      expect(parseQuickEvent("Guitar Friday at 3 for 2 hours", now)).toEqual({ title: "Guitar", start, end: start + 7_200_000 })
      expect(parseQuickEvent("Guitar Sunday at 2:30am", new Date(2026, 2, 5, 12).getTime())).toBeUndefined()
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it("recognizes either occurrence of the repeated local hour", () => {
    vi.stubEnv("TZ", "America/Los_Angeles")
    try {
      expect(repeatedHour(Date.parse("2026-11-01T01:15:00-07:00"))).toBe(true)
      expect(repeatedHour(Date.parse("2026-11-01T01:15:00-08:00"))).toBe(true)
      expect(repeatedHour(Date.parse("2026-11-01T02:15:00-08:00"))).toBe(false)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it("uses the next local Friday afternoon and the preview's 30-minute default", () => {
    const text = "  Guitar lesson Friday at 3  "
    const event = { title: "Guitar lesson", start: june(19, 15), end: june(19, 15, 30) }
    expect(parseQuickEvent(text, now)).toEqual(event)
    expect(parseQuickEvent(text, june(19, 12))).toEqual(event)
    expect(parseQuickEvent(text, june(19, 16))).toEqual({ ...event, start: june(26, 15), end: june(26, 15, 30) })
  })

  it.each([
    ["tomorrow at 3:15 AM", june(18, 3, 15), june(18, 3, 45)],
    ["tomorrow at 03:15", june(18, 3, 15), june(18, 3, 45)],
    ["Friday morning at 6", june(19, 6), june(19, 6, 30)],
    ["on Friday at 9", june(19, 9), june(19, 9, 30)],
    ["Friday at 9 PM", june(19, 21), june(19, 21, 30)],
    ["Friday from 3 to 5", june(19, 15), june(19, 17)],
    ["Friday 10am–11:30am", june(19, 10), june(19, 11, 30)],
    ["June 22 at 3pm to June 23 at 10am", june(22, 15), june(23, 10)],
    ["from Friday at 3 to Saturday at 10", june(19, 15), june(20, 10)],
    ["tomorrow at 15:30 for 45 minutes", june(18, 15, 30), june(18, 16, 15)],
    ["Friday at 3 for 2 hours", june(19, 15), june(19, 17)],
    ["Saturday 8pm until midnight", june(20, 20), june(21, 0)],
  ] as const)("keeps the title and reads %s", (when, start, end) => {
    expect(parseQuickEvent(`Band practice ${when}`, now)).toEqual({ title: "Band practice", start, end })
  })

  it.each([
    "", "  ", "Band practice", "3pm", "Friday at 3", "Practice at 3pm", "Practice Friday",
    "Practice tomorrow morning", "Practice February 30 at 3pm", "Practice Friday at 25:99",
    "Practice yesterday at 4pm", "Practice last Friday at 3", "Practice today at 9am",
    "Practice Friday at 3 or 5", "Practice Friday at 3pm or Saturday at 4pm",
    "Practice Friday at 3pm to 3pm", "Practice Friday from 3pm to 2pm",
    "Practice Friday at 3 for 0 minutes", "Practice Friday 3pm-4pm for 2 hours",
    "Practice for 30 minutes", "Practice every Friday at 3", "Practice every other Friday at 3",
    "from Friday at 3pm to Saturday at 9am", "Practice Friday at 3pm to Saturday",
  ])("does not guess a draft for %j", (text) => {
    expect(parseQuickEvent(text, now)).toBeUndefined()
  })
})
