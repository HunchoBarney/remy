import { expect, it } from "vitest"
import type { Run, Thread } from "../../../../../brain/src/core-contract"
import { thread } from "./from-core"

const task: Thread = { id: "helper", parent: "lead", agent: "scout", title: "Check the release", state: "done", active: 0, last_at: 2, revision: 1, created_at: 1, updated_at: 2 }
const original: Run = { id: "first", thread: task.id, agent: task.agent, title: task.title, parent: "lead-run", root: "lead-run", depth: 1, access: "read", state: "done", revision: 2, created_at: 1, updated_at: 5, usage: { input: 150, cached: 80, output: 40 } }
const followUp: Run = { ...original, id: "second", root: "second", parent: undefined, depth: 0, created_at: 3, updated_at: 4, usage: undefined }
const project = (...runs: Run[]) => thread(task, runs, [], new Map(), { get: () => undefined }, false)

it("keeps a separately resumed helper outside the original stop group even after it finishes", () => {
  expect(project(original)).toMatchObject({ detached: false, tokens: 190 })
  expect(project(original, followUp)).toMatchObject({ detached: true, tokens: undefined })
})

it("uses only the current run's report even when an earlier run reports late", () => {
  expect(project(original, { ...followUp, usage: { input: 0, output: 0 } }).tokens).toBeUndefined()
  expect(project(original, { ...followUp, usage: { input: 240, output: 60, cached: 80 } }).tokens).toBe(300)
})

it("names the work a message reaches now, not what starts after it or what is stopping", () => {
  const going: Run = { ...original, id: "going", state: "running", sent: true }
  const next: Run = { ...original, id: "next", state: "queued", created_at: 0 }
  expect(project(going, next).run).toBe("going")
  expect(project({ ...going, stopping: true }).run).toBeUndefined()
  expect(project(next).run).toBeUndefined()
  expect(project(original).run).toBeUndefined()
})
