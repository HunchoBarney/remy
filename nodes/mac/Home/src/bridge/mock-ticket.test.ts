import { afterEach, expect, it, vi } from "vitest"
import { MockBrain } from "./mock"
import type { Inbound } from "./types"

afterEach(() => vi.useRealTimers())

it("matches a same-day ticket only by its booking reference in the chosen calendar", async () => {
  vi.useFakeTimers()
  const brain = new MockBrain()
  const received: Inbound[] = []
  brain.subscribe((message) => received.push(message))
  const start = +new Date(2032, 2, 14)
  const create = async (id: string, calendar: string, notes: string) => {
    await brain.send({ type: "calendar.create", id, dedupe: true, event: { title: "Ticketed event", start, end: +new Date(2032, 2, 15), calendar, notes, all_day: true } })
    vi.advanceTimersByTime(1000)
    const result = received.find((m) => m.type === "ok" && m.id === id)
    if (result?.type !== "ok" || !result.made) throw new Error("missing receipt")
    return Boolean(result.made.existing)
  }
  expect(await create("first", "mac:one", "Remy ref 111111")).toBe(false)
  expect(await create("second", "mac:one", "Remy ref 222222")).toBe(false)
  expect(await create("other", "mac:two", "Remy ref 111111")).toBe(false)
  expect(await create("again", "mac:one", "Remy ref 111111")).toBe(true)
})
