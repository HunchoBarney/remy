import { expect, it } from "vitest"
import type { Result, Run, Thread } from "../../../../../brain/src/core-contract"
import { spent, thread } from "./from-core"

const task: Thread = { id: "helper", parent: "lead", agent: "scout", title: "Check the release", state: "done", active: 0, last_at: 2, revision: 1, created_at: 1, updated_at: 2 }
const original: Run = { id: "first", thread: task.id, agent: task.agent, title: task.title, parent: "lead-run", root: "lead-run", depth: 1, access: "read", runner: "brain", state: "done", revision: 2, created_at: 1, updated_at: 5, usage: { input: 150, cached: 80, output: 40 } }
const followUp: Run = { ...original, id: "second", root: "second", parent: undefined, depth: 0, created_at: 3, updated_at: 4, usage: undefined }
const project = (...runs: Run[]) => thread(task, runs, [], new Map(), { get: () => undefined }, false, true)

it("keeps a separately resumed helper outside the original stop group even after it finishes", () => {
  expect(project(original)).toMatchObject({ detached: false, spent: { tokens: 190, runs: 1, reported: 1 } })
  expect(project(original, followUp)).toMatchObject({ detached: true, spent: { tokens: 190, runs: 1, reported: 1 } })
})

const used = (id: string, input: number, output: number, session?: string): Run => ({ ...original, id, started_at: 1, usage: { input, output, cached: input / 2, session } })

it("adds up a task's runs, and only the highest total of those that went on in one conversation", () => {
  expect(spent([used("a", 100, 20), used("b", 300, 40)])).toEqual({ tokens: 460, runs: 2, reported: 2 })
  expect(spent([used("a", 100, 20, "talk"), used("b", 300, 40, "talk"), used("c", 10, 5, "other")])).toEqual({ tokens: 355, runs: 3, reported: 3 })
  // The first run's last report came after the next one's, and a run that ended at once only repeated what was there.
  expect(spent([used("b", 300, 40, "talk"), used("a", 120, 20, "talk"), used("c", 300, 40, "talk")])).toEqual({ tokens: 340, runs: 3, reported: 3 })
})

it("says which runs reported nothing, and leaves out those that never started", () => {
  const silent = { ...used("b", 0, 0), usage: undefined }
  expect(spent([used("a", 100, 20), silent, { ...used("c", 0, 0) }])).toEqual({ tokens: 120, runs: 3, reported: 1 })
  expect(spent([{ ...silent, started_at: undefined, state: "queued" }])).toEqual({ tokens: 0, runs: 0, reported: 0 })
  expect(thread(task, [used("a", 100, 20)], [], new Map(), { get: () => undefined }, false, false).spent).toBeUndefined()
})

it("leaves out what a computer reported without naming the conversation, because earlier runs may be in it", () => {
  const pc = (run: Run) => ({ ...run, runner: "dev_pc" })
  expect(spent([pc(used("a", 20, 10)), pc(used("b", 30, 15, "talk"))])).toEqual({ tokens: 45, runs: 2, reported: 1 })
  expect(spent([pc(used("a", 20, 10)), pc(used("b", 30, 15))])).toEqual({ tokens: 0, runs: 2, reported: 0 })
})

it("names the work a message reaches now, not what starts after it or what is stopping", () => {
  const going: Run = { ...original, id: "going", state: "running", sent: true }
  const next: Run = { ...original, id: "next", state: "queued", created_at: 0 }
  expect(project(going, next).run).toBe("going")
  const helper: Run = { ...going, id: "helper", created_at: 2 }
  expect(project(helper, going).run).toBe("helper")
  expect(project(going, helper).run).toBe("helper")
  expect(project({ ...going, stopping: true }).run).toBeUndefined()
  expect(project(next).run).toBeUndefined()
  expect(project(original).run).toBeUndefined()
})

const holding = (...runs: Run[]) => ({ get: (_: string, id?: string) => runs.find((run) => run.id === id) as never })

it("shows the changes of the latest run that has any, also when an earlier one's arrive after them", () => {
  const diff = (run: string, updated_at: number, added: number): Result => ({ id: run + ":changes", run, thread: task.id, kind: "diff", title: "1 file changed · Not tested", stats: { files: 1, added, removed: 0 }, full: true, revision: updated_at, created_at: updated_at, updated_at })
  const shown = (...results: Result[]) => thread(task, [original, followUp], results, new Map(), holding(original, followUp), false, true)
  expect(shown(diff("second", 6, 20), diff("first", 9, 3))).toMatchObject({ added: 20, diff: { revision: 6, full: true, title: "1 file changed · Not tested" } })
  expect(shown(diff("first", 9, 3))).toMatchObject({ added: 3 })
})

it("shows changes only once it is known that they are where the task works now", () => {
  const at = (id: string, runner: string, created_at: number): Run => ({ ...original, id, runner, created_at })
  const diff = (run: string): Result => ({ id: run + ":changes", run, thread: task.id, kind: "diff", title: run, full: true, revision: 1, created_at: 1, updated_at: 1 })
  const a = at("a", "dev_mac", 1), b = at("b", "dev_pc", 2), next = at("next", "dev_pc", 3)
  const shown = (id: string, runner: string, results: Result[], ...runs: Run[]) => thread({ ...task, workspace: { runner, id } }, runs, results, new Map(), holding(...runs), false, false).diff?.title

  // It moved from A to B, where nothing has changed yet.
  expect(shown("b", "dev_pc", [diff("a")], a, b)).toBeUndefined()
  expect(shown("b", "dev_pc", [diff("a")], b)).toBeUndefined()
  expect(shown("b", "dev_pc", [diff("a")], a)).toBeUndefined()
  expect(shown("b", "dev_pc", [diff("a")])).toBeUndefined()
  // It came back to the first computer, in another folder there.
  const back = at("back", "dev_mac", 4)
  expect(shown("back", "dev_mac", [diff("a")], a, back)).toBeUndefined()
  expect(shown("back", "dev_mac", [diff("a")], a)).toBeUndefined()

  // Where it works now hasn't been said yet.
  const unplaced = (runner: string | undefined, ...runs: Run[]) => thread({ ...task, workspace: undefined, runner }, runs, [diff("a")], new Map(), holding(...runs), false, false).diff?.title
  expect(unplaced("dev_pc", a)).toBeUndefined()
  expect(unplaced("dev_mac")).toBeUndefined()
  expect(unplaced("dev_mac", a)).toBe("a")

  // The run a workspace began with has its name. A later one there is known by both.
  expect(shown("b", "dev_pc", [diff("a"), diff("b")])).toBe("b")
  expect(shown("b", "dev_pc", [diff("a"), diff("b"), diff("next")], next)).toBe("b")
  expect(shown("b", "dev_pc", [diff("a"), diff("b"), diff("next")], b)).toBe("b")
  expect(shown("b", "dev_pc", [diff("a"), diff("b"), diff("next")], b, next)).toBe("next")
})
