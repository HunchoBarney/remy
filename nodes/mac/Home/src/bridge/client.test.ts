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

  it("streams a TV scan, names a pairing from it, and clears both on cancel", () => {
    const { client, push } = harness()
    client.scanTv()
    push({ type: "tv.found", tvs: [{ name: "Living Room TV", host: "10.0.0.2" }], done: false })
    expect(client.state.tv).toMatchObject({ scanning: true, found: [{ host: "10.0.0.2" }] })
    push({ type: "tv.found", tvs: [{ name: "Living Room TV", host: "10.0.0.2" }], done: true })
    expect(client.state.tv.scanning).toBe(false)
    client.pairTv("10.0.0.2")
    push({ type: "tv.pairing", host: "10.0.0.2", state: "needs_debugging" })
    expect(client.state.tv.pairing).toEqual({ host: "10.0.0.2", name: "Living Room TV", state: "needs_debugging", message: undefined })
    vi.advanceTimersByTime(20_000)
    expect(client.state.errors.tv).toBeUndefined()
    client.cancelTv()
    expect(client.state.tv.pairing).toBeNull()
  })
})
