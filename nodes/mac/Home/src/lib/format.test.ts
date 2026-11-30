import { expect, it } from "vitest"
import { taskDeadline } from "./format"

const now = new Date(2026, 10, 29, 12).getTime()

it("does not supply deadline context when a task has no date", () => {
  expect(taskDeadline(undefined, undefined, now)).toBeUndefined()
})

it("does not mark all-day tasks overdue until the next local day", () => {
  expect(taskDeadline(new Date(2026, 10, 29).getTime(), true, now)).toEqual({
    label: "Today", overdue: false, context: "due today",
  })
  expect(taskDeadline(new Date(2026, 10, 28).getTime(), true, now)).toEqual({
    label: "Yesterday", overdue: true, context: "it was due yesterday",
  })
})

it("marks a timed task overdue as soon as its deadline passes", () => {
  const due = new Date(2026, 10, 29, 9).getTime()
  expect(taskDeadline(due, false, due)?.overdue).toBe(false)
  expect(taskDeadline(due, false, now)?.context).toMatch(/^it was due today, /)
})
