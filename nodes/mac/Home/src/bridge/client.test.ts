import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { RemyClient } from "./client"
import type { ActivityItem, Bridge, Inbound } from "./types"

function harness() {
  let push: (message: Inbound) => void = () => {}
  const bridge: Bridge = { send: () => {}, subscribe: (listener) => { push = listener; return () => {} } }
  const client = new RemyClient(bridge)
  client.start()
  return { client, push: (message: object) => push(message as Inbound) }
}

const item = (id: string, at: number): ActivityItem => ({ id, at, app: "Calendar", text: id, undoable: true })

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe("RemyClient", () => {
  it("prepends a single activity item, replaces on items", () => {
    const { client, push } = harness()
    push({ type: "activity", items: [item("a", 1)] })
    push({ type: "activity", item: item("b", 2) })
    expect(client.state.activity.map((a) => a.id)).toEqual(["b", "a"])
    push({ type: "activity", item: item("a", 3) })
    expect(client.state.activity.map((a) => a.id)).toEqual(["a", "b"])
    push({ type: "activity", items: [item("c", 4)] })
    expect(client.state.activity.map((a) => a.id)).toEqual(["c"])
  })

  it("keeps every list when a push leaves its array out", () => {
    const { client, push } = harness()
    push({ type: "activity", items: [item("a", 1)] })
    push({ type: "agenda", items: [{ id: "e", at: 1, title: "Standup", kind: "event" }] })
    for (const type of ["activity", "agenda", "quick", "feed", "apps", "suggestions", "features", "memory", "history", "tasks", "calendar", "feed.mutes", "history.deleted", "feed.detail", "turn"]) push({ type })
    push({ type: "activity", item: undefined })
    const s = client.state
    expect(s.activity.map((a) => a.id)).toEqual(["a"])
    expect(s.agenda.map((a) => a.id)).toEqual(["e"])
    for (const value of [s.turns, s.facts, s.quick, s.feed, s.partial, s.apps, s.suggestions, s.features, s.mutes, s.tasks?.lists, s.tasks?.tasks, s.calendar?.calendars, s.calendar?.events]) expect(Array.isArray(value)).toBe(true)
  })

  it("opens the paused sheet once per month, though the brain repeats usage.paused after each request", () => {
    const { client, push } = harness()
    const usage = { plan: "pro", month: "2026-11", budget: { cents: 6000, limit: 6000 }, today: { cents: 0, guard: 400 }, speed: { cents: 0, allowance: 100 }, tasks: 9, percent: 100 }
    push({ type: "usage.paused", usage, live: { seconds: 60, limit: 42_000 }, resets_at: 1 })
    const first = client.state.planEvent
    expect(first?.kind).toBe("paused")
    expect(client.state.usage?.live?.seconds).toBe(60)
    vi.advanceTimersByTime(5)
    push({ type: "usage.paused", usage, resets_at: 1 })
    expect(client.state.planEvent).toBe(first)
    push({ type: "usage.paused", usage: { ...usage, month: "2026-12" }, resets_at: 2 })
    expect(client.state.planEvent).not.toBe(first)
    push({ type: "usage", usage: { ...usage, budget: { cents: 6000, limit: 6500 }, percent: 92 } })
    expect(client.state.usage?.percent).toBe(92)
  })

  it("keeps the Live minutes that usage.get carries beside the usage", () => {
    const { client, push } = harness()
    const usage = { plan: "pro", month: "2026-11", budget: { cents: 1200, limit: 6000 }, today: { cents: 0, guard: 400 }, speed: { cents: 0, allowance: 100 }, tasks: 2, percent: 20 }
    push({ type: "usage", id: "u1", usage, live: { seconds: 26_040, limit: 42_000 } })
    expect(client.state.usage?.live).toEqual({ seconds: 26_040, limit: 42_000 })
    push({ type: "usage", id: "u2", usage: null })
    expect(client.state.usage).toBeNull()
  })
})
