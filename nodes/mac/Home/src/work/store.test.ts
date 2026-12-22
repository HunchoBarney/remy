import { expect, it, vi } from "vitest"
import { emptyWork, type Answer, type Command, type Issue, type Request, type Work } from "./model"
import { WorkStore, type WorkSource } from "./store"

const issue: Issue = { id: "i1", key: "REM-1", title: "One", state: "todo", priority: 0, labels: [], threads: [], at: 0 }
const request: Request = { id: "r1", agent: "patch", kind: "merge", title: "Merge", yes: "Merge", at: 0 }

function setup() {
  let work: Work = { ...emptyWork, issues: [issue], requests: [request] }
  const listeners = new Set<() => void>()
  const waiting: { command: Command; done: (a: Answer) => void; fail: (e: Error) => void }[] = []
  const source: WorkSource = {
    read: () => work, subscribe: (l) => { listeners.add(l); return () => { listeners.delete(l) } },
    run: (command) => new Promise((done, fail) => waiting.push({ command, done, fail })),
    entries: () => undefined, open: () => () => {}, workspace: async () => ({}),
  }
  const error = vi.fn()
  const store = new WorkStore(source, error)
  return { store, waiting, error, push: (next: Partial<Work>) => { work = { ...work, ...next }; listeners.forEach((l) => l()) } }
}

it("shows a change at once and keeps it while other updates arrive", async () => {
  const { store, waiting, push } = setup()
  store.subscribe(() => {})
  const sent = store.run({ type: "issue.update", issue: "i1", patch: { state: "doing" } })
  expect(store.read().issues[0].state).toBe("doing")
  push({ issues: [{ ...issue, title: "Renamed elsewhere" }] })
  expect(store.read().issues[0]).toMatchObject({ title: "Renamed elsewhere", state: "doing" })
  push({ issues: [{ ...issue, state: "doing" }] })
  waiting[0].done({})
  await sent
  expect(store.read().issues[0].state).toBe("doing")
})

it("puts a request back and says why when the answer didn't go through", async () => {
  const { store, waiting, error } = setup()
  const sent = store.run({ type: "request.answer", request: "r1", yes: true })
  expect(store.read().requests).toEqual([])
  waiting[0].fail(new Error("Remy is offline. Nothing was sent."))
  expect(await sent).toBeUndefined()
  expect(store.read().requests).toEqual([request])
  expect(error).toHaveBeenCalledWith("Remy is offline. Nothing was sent.")
})

it("lets a later change win over an earlier one that is still unanswered", async () => {
  const { store, waiting, push } = setup()
  store.subscribe(() => {})
  void store.run({ type: "issue.update", issue: "i1", patch: { priority: 1, state: "doing" } })
  const later = store.run({ type: "issue.update", issue: "i1", patch: { priority: 4 } })
  push({ issues: [{ ...issue, priority: 4 }] })
  waiting[1].done({})
  await later
  expect(store.read().issues[0]).toMatchObject({ priority: 4, state: "doing" })
})

it("takes back only the change that failed", async () => {
  const { store, waiting } = setup()
  const first = store.run({ type: "issue.update", issue: "i1", patch: { priority: 4 } })
  void store.run({ type: "issue.update", issue: "i1", patch: { assignee: "patch" } })
  waiting[0].fail(new Error("no"))
  await first
  expect(store.read().issues[0]).toMatchObject({ priority: 0, assignee: "patch" })
})
