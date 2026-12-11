import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { MockBrain } from "./mock"
import type { Inbound } from "./types"

const now = Date.UTC(2026, 11, 10, 18)

beforeEach(() => vi.useFakeTimers().setSystemTime(now))
afterEach(() => vi.useRealTimers())

it("the preview's cleanup offer scans, asks once with its biggest senders, archives on yes and keeps an Undo", async () => {
  const brain = new MockBrain()
  const received: Inbound[] = []
  brain.subscribe((message) => received.push(message))
  await brain.send({ type: "suggestions.get", id: "s" })
  vi.advanceTimersByTime(1_000)
  const offer = received.flatMap((message) => message.type === "suggestions" ? message.suggestions : []).find((s) => s.rule?.id === "gmail.cleanup")!
  expect(offer.title).toBe("About 14,000 promotions and updates in your inbox")
  expect(offer.offer?.label).toBe("Review cleanup")

  await brain.send({ type: "suggestion.act", id: "accept", suggestion: offer.id, action: "accept" })
  vi.advanceTimersByTime(3_000)
  const steps = received.flatMap((message) => message.type === "run" && message.app === "Gmail" ? [message.step] : [])
  expect(steps).toContain("Scanning your full inbox: 7,500 of 15,900")
  expect(received.some((message) => message.type === "confirm")).toBe(false)
  vi.advanceTimersByTime(3_000)
  const confirm = received.find((message) => message.type === "confirm" && message.app === "Gmail")
  if (confirm?.type !== "confirm") throw new Error("no cleanup confirm")
  expect(confirm.breakdown?.[0]).toEqual({ label: "Facebook", count: 1152 })
  expect(confirm.prompt).toMatch(/Archive those 12,935 and mark them read\?$/)

  await brain.send({ type: "confirm.answer", id: confirm.id, yes: true })
  vi.advanceTimersByTime(1_000)
  const activity = received.filter((message) => message.type === "activity").at(-1)
  if (activity?.type !== "activity" || !("items" in activity)) throw new Error("no activity")
  expect(activity.items[0]).toMatchObject({ app: "gmail", text: "Archived and marked read 12,935 emails", undoable: true })
  const run = received.filter((message) => message.type === "run" && message.app === "Gmail").at(-1)
  if (run?.type !== "run") throw new Error("no run")
  expect(run).toMatchObject({ state: "done", changes: [{ app: "gmail", activity: activity.items[0].id }] })
})
