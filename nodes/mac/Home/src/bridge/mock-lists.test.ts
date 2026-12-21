import { expect, it, vi } from "vitest"
import { MockBrain } from "./mock"
import type { Inbound } from "./types"

it("lets the preview retry the failed reads and open each undated task by its own ID", async () => {
  vi.useFakeTimers()
  try {
    const mock = new MockBrain()
    const replies: Inbound[] = []
    mock.subscribe((reply) => replies.push(reply))
    mock.setMode("lists")
    for (const id of ["first", "retry"]) {
      await mock.send({ type: "tasks.get", id })
      await mock.send({ type: "memory.list", id: `search-${id}`, query: "checkout" })
      vi.advanceTimersByTime(500)
    }
    expect(replies.filter((r) => r.type === "error").map((r) => r.id)).toEqual(["search-first", "first"])
    expect(replies.find((r) => r.type === "memory")).toMatchObject({ id: "search-retry", facts: [{ kind: "note" }] })
    const items = replies.flatMap((r) => r.type === "tasks" ? r.tasks : [])
    expect(items.filter((t) => t.due === undefined && !t.done)).toHaveLength(14)
    expect(new Set(items.map((t) => t.id)).size).toBe(items.length)
    await mock.send({ type: "suggestions.get", id: "offers", shape: 2 })
    vi.advanceTimersByTime(1_000)
    const offers = replies.flatMap((r) => r.type === "suggestions" ? r.suggestions : [])
    expect(offers.some((s) => s.draft && !s.mail_actions && s.offer?.label === "Send")).toBe(true)
  } finally {
    vi.useRealTimers()
  }
})
