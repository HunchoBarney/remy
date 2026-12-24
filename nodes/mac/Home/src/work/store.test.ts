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

const email: Request = { id: "m1", agent: "juno", kind: "send", title: "Reply to Mike", yes: "Send", at: 0, facts: [{ label: "To", value: "mike@b.example" }, { label: "Message", value: "Hello" }], mail: { edit: "Message" } }

it("keeps the words he changed on an email through updates and a failed send, and drops them once they went", async () => {
  const { store, waiting, push } = setup()
  store.subscribe(() => {})
  push({ requests: [email, request] })
  store.edit(email, "Hello Mike")
  push({ issues: [] })
  expect(store.read().requests.map((r) => r.edited)).toEqual(["Hello Mike", undefined])
  const first = store.run({ type: "request.answer", request: "m1", yes: true, text: "Hello Mike" })
  expect(store.read().requests.map((r) => r.id)).toEqual(["r1"])
  waiting[0].fail(new Error("Remy is offline. Nothing was sent."))
  await first
  expect(store.read().requests[0]).toMatchObject({ id: "m1", edited: "Hello Mike" })
  const second = store.run({ type: "request.answer", request: "m1", yes: true, text: "Hello Mike" })
  push({ requests: [request], closed: [{ ...email, closed: "Approved", facts: [email.facts![0], { label: "Message", value: "Hello Mike" }] }] })
  waiting[1].done({})
  await second
  expect(store.read().requests.map((r) => r.id)).toEqual(["r1"])
})

it("keeps the words he changed on an email he turns down, until he drops them", async () => {
  const { store, waiting, push } = setup()
  store.subscribe(() => {})
  push({ requests: [email] })
  store.edit(email, "Hello Mike")
  const no = store.run({ type: "request.answer", request: "m1", yes: false })
  push({ requests: [], closed: [{ ...email, closed: "You said no" }] })
  waiting[0].done({})
  await no
  expect(store.read().requests).toMatchObject([{ id: "m1", edited: "Hello Mike", closed: "You said no" }])
  store.edit(store.read().requests[0])
  expect(store.read().requests).toEqual([])
})

it("shows an email he approved that wasn't sent, with its words, until he drops it or answers the next one", async () => {
  const { store, waiting, push } = setup()
  store.subscribe(() => {})
  const about = { kind: "mail" as const, id: "18t", label: "Friday?" }
  const asked: Request = { ...email, thread: "t1", mail: { edit: "Message", about } }
  const why = "Mike wrote after you were asked, so nothing was sent"
  const held: Request = { ...asked, closed: why, unsent: true, facts: [email.facts![0], { label: "Message", value: "Hello Mike" }] }
  push({ requests: [asked] })
  store.edit(asked, "Hello Mike")
  const sent = store.run({ type: "request.answer", request: "m1", yes: true, text: "Hello Mike" })
  push({ requests: [], closed: [held] })
  waiting[0].done({})
  await sent
  expect(store.read().requests).toMatchObject([{ id: "m1", edited: "Hello Mike", closed: why }])
  const next: Request = { ...asked, id: "m2", at: 1 }
  push({ requests: [next] })
  expect(store.read().requests.map((r) => [r.id, r.before])).toEqual([["m2", undefined], ["m1", undefined]])
  push({ requests: [{ ...next, facts: held.facts }] })
  expect(store.read().requests.map((r) => [r.id, r.before])).toEqual([["m2", why]])
  expect(store.read().requests[0].replaces).toBe("m1")
  push({ requests: [{ ...next, id: "m3", at: 2, facts: held.facts }, { ...next, facts: held.facts }] })
  expect(store.read().requests.map((r) => [r.id, r.before, r.replaces])).toEqual([["m3", why, undefined], ["m2", why, "m1"]])
  push({ requests: [], closed: [held, { ...next, closed: "No longer needed", lapsed: true }] })
  expect(store.read().requests.map((r) => [r.id, r.edited])).toEqual([["m1", "Hello Mike"]])
  push({ requests: [], closed: [held, { ...next, closed: "Approved" }] })
  expect(store.read().requests).toEqual([])
  const loose = { edit: "Message" }
  push({ requests: [], closed: [{ ...held, mail: loose }, { ...next, mail: loose, closed: "Approved" }] })
  expect(store.read().requests.map((r) => r.id)).toEqual(["m1"])
  push({ requests: [], closed: [held] })
  store.edit(store.read().requests[0])
  expect(store.read().requests).toEqual([])
})

it("keeps his unsent words when an email stops waiting, until he drops them", () => {
  const { store, push } = setup()
  store.subscribe(() => {})
  push({ requests: [email] })
  store.edit(email, "Hello Mike")
  push({ requests: [], closed: [{ ...email, closed: "You said no" }] })
  expect(store.read().requests).toMatchObject([{ id: "m1", edited: "Hello Mike", closed: "You said no" }])
  store.edit(store.read().requests[0])
  expect(store.read().requests).toEqual([])
  push({ requests: [email], closed: [] })
  store.edit(email, "Hello Mike")
  store.edit(email, "Hello")
  expect(store.read().requests[0].edited).toBeUndefined()
  push({ requests: [] })
  expect(store.read().requests).toEqual([])
  push({ requests: [email] })
  store.edit(email, "Hello Mike")
  push({ requests: [], loading: true })
  expect(store.read().requests).toEqual([])
  push({ requests: [email], loading: undefined })
  expect(store.read().requests[0].edited).toBeUndefined()
})
