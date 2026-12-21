import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { MockWork } from "./mock"

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })
const after = async <T,>(sent: Promise<T>, ms = 200) => { await vi.advanceTimersByTimeAsync(ms); return sent }

it("leaves work stopped when a reply was still on its way", async () => {
  const work = new MockWork("live")
  const state = () => work.read().threads.find((t) => t.id === "reconnect")!.state
  await after(work.run({ type: "thread.say", thread: "reconnect", text: "Add a test" }))
  await after(work.run({ type: "stop", thread: "reconnect" }))
  await vi.advanceTimersByTimeAsync(5000)
  expect(state()).toBe("stopped")
  work.dispose()
})

it("starts an issue its bot already has, and only once", async () => {
  const work = new MockWork("live")
  const start = () => after(work.run({ type: "issue.update", issue: "i220", patch: { assignee: "patch", state: "doing" } }), 500)
  const { id } = await start()
  expect(work.read().threads.find((t) => t.id === id)).toMatchObject({ issue: "i220", agent: "patch", state: "running" })
  expect((await start()).id).toBeUndefined()
  expect(work.read().threads.filter((t) => t.issue === "i220")).toHaveLength(1)
  work.dispose()
})
