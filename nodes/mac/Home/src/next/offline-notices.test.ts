// @vitest-environment happy-dom
import { toast } from "sonner"
import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import type { Inbound, Outbound } from "@/bridge/types"
import { Words } from "@/bridge/words"
import { lineAt } from "@/lib/line"
import { CORE, CoreSource } from "@/work/core"
import { NO_CODER } from "@/work/from-core"
import { createIndexedDbStorage, WorkLocalCache } from "@/work/local-cache"
import { MockWork } from "@/work/mock"
import { OFFLINE, Refused, UNSURE } from "@/work/refused"
import { WorkStore } from "@/work/store"
import { sayRefused } from "./alerts"
import { Route } from "./route"
import { takenBack } from "./undo"

afterEach(() => { toast.dismiss() })

const held = "Remy wasn’t ready. This attempt wasn’t sent."
const errors = () => toast.getToasts().filter(t => "type" in t && t.type === "error").map(t => "title" in t && t.title)

it("keeps one notice for a to-do tried offline and again before Core catches up, until its retry succeeds", async () => {
  const listeners = new Set<(message: Inbound) => void>()
  const receive = (message: Inbound) => listeners.forEach(listener => listener(message))
  const reads: string[] = [], sent: { id: string; key: string }[] = []
  const bridge = {
    subscribe(listener: (message: Inbound) => void) { listeners.add(listener); return () => listeners.delete(listener) },
    send(raw: Outbound) {
      const frame = raw as unknown as { type: string; id: string; key: string; query: { op: string } }
      if (frame.type === "core.get" && ["open", "sync"].includes(frame.query.op)) reads.push(frame.id)
      if (frame.type === "core.change") sent.push(frame)
    },
  }
  const client = new RemyClient(bridge)
  client.start()
  const features = () => receive({ type: "features", types: [CORE] })
  features()
  const source = new CoreSource(bridge, client, new WorkLocalCache({ storage: createIndexedDbStorage(null) }))
  const stop = source.start()
  const store = new WorkStore(source, sayRefused(() => new Route(), client))
  const line = lineAt(new Words(), "todo")
  const keys: string[] = []
  const add = () => line.send((title, key) => {
    keys.push(key)
    return store.run({ type: "issue.create", title, key, patch: { assignee: "me" } })
  })
  const offline = () => receive({ type: "connection", state: "offline" })
  const online = () => receive({ type: "connection", state: "online" })
  const reply = (id: string) => receive({ type: "core", id, revision: 1, changes: [], events: [] } as unknown as Inbound)
  try {
    online()
    expect(reads).toHaveLength(1)
    reply(reads[0])
    await vi.waitFor(() => expect(source.read().loading).toBeFalsy())
    offline()
    line.write("Water the ferns")
    expect(await add()).toBe(false)
    features()
    online()
    expect(await add()).toBe(false)
    expect(line.read()).toBe("Water the ferns")
    expect(sent).toHaveLength(0)
    expect(errors()).toEqual([held])

    expect(source.read().syncing).toBe(true)
    reply(reads[1])
    await vi.waitFor(() => expect(source.read().syncing).toBe(false))
    const retry = add()
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    expect(keys).toEqual([keys[0], keys[0], keys[0]])
    expect(sent[0].key).toBe(keys[0])
    expect(errors()).toEqual([held])
    offline()
    expect(errors()).toEqual([held])
    features()
    online()
    reply(reads[2])
    await vi.waitFor(() => expect(sent).toHaveLength(2))
    expect(sent[1].key).toBe(keys[0])
    reply(sent[1].id)
    expect(await retry).toBe(true)
    expect(line.read()).toBe("")
    expect(errors()).toEqual([])

    offline()
    line.write("Water the ferns")
    expect(await add()).toBe(false)
    expect(keys[3]).not.toBe(keys[0])
    expect(errors()).toEqual([held])

    const task = toast("Finished", { id: "done:one" })
    const previous = source.generation
    receive({ type: "snapshot.clear" } as Inbound)
    expect(source.generation).toBeGreaterThan(previous)
    store.read()
    expect(errors()).toEqual([])
    expect(toast.getToasts().map(t => t.id)).toContain(task)
  } finally { stop(); client.dispose() }
})

it.each(["accepted", "refused"])("retires just the restored comment when Start saves it and it is %s", async (outcome) => {
  const source = new MockWork("empty"), words = new Words()
  vi.spyOn(source, "read").mockReturnValue({ ...source.read(), issues: [
    { id: "one", key: "REM-1", title: "One", state: "todo", priority: 0, labels: [], threads: [], at: 0 },
  ] })
  const client = new RemyClient({ send: () => {}, subscribe: () => () => {} })
  const store = new WorkStore(source, sayRefused(() => new Route(), client), undefined, () => words)
  const run = vi.spyOn(source, "run").mockRejectedValueOnce(new Refused(OFFLINE, "unsent")).mockResolvedValue({})
  const line = lineAt(words, "comment:one")
  line.write("Ask first")
  expect(await line.send((text, key) => store.run({ type: "issue.comment", issue: "one", text, key }))).toBe(false)
  expect(errors()).toEqual([held])
  if (outcome === "refused") run.mockRejectedValueOnce(new Refused("Not allowed", "refused"))
  await store.run({ type: "issue.update", issue: "one", patch: { assignee: "patch", state: "doing" } })
  expect(run.mock.calls[1]).toEqual(run.mock.calls[0])
  expect(run).toHaveBeenCalledTimes(outcome === "accepted" ? 3 : 2)
  expect(errors()).toEqual(outcome === "accepted" ? [] : ["Nothing started, because what you wrote isn’t saved yet. Not allowed"])
  expect(line.read()).toBe(outcome === "accepted" ? "" : "Ask first")
  client.dispose()
})

it("keeps distinct failures, task and approval alerts and Undo separate from a retry", async () => {
  const source = new MockWork("empty")
  const client = new RemyClient({ send: () => {}, subscribe: () => () => {} })
  const store = new WorkStore(source, sayRefused(() => new Route(), client))
  const run = vi.spyOn(source, "run").mockRejectedValue(new Refused(OFFLINE, "unsent"))
  const task = toast("Finished", { id: "done:a" }), approval = toast("Needs you", { id: "request:b" })
  const undo = takenBack("Removed")
  const add = (key: string) => store.run({ type: "issue.create", title: "Read", key })
  await add("one")
  await add("two")
  await add("one")
  expect(errors()).toEqual([held, held])
  run.mockResolvedValueOnce({})
  await add("one")
  expect(errors()).toEqual([held])
  run.mockRejectedValueOnce(new Refused("Not allowed", "refused"))
  await add("two")
  expect(errors()).toEqual(["Not allowed"])
  await store.run({ type: "request.answer", request: "a", yes: true })
  await store.run({ type: "request.answer", request: "b", yes: true })
  expect(errors()).toEqual(["Not allowed", held, held])
  expect(toast.getToasts().map(t => t.id)).toEqual(expect.arrayContaining([task, approval]))
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true }))
  expect(await undo).toBe(true)
  client.dispose()
})

it("does not retire the next home's held retry when the previous home answers", async () => {
  const source = Object.assign(new MockWork("empty"), { generation: 0 })
  const client = new RemyClient({ send: () => {}, subscribe: () => () => {} })
  const store = new WorkStore(source, sayRefused(() => new Route(), client))
  let answer!: () => void
  vi.spyOn(source, "run").mockImplementationOnce(() => new Promise(done => { answer = () => done({}) }))
    .mockRejectedValueOnce(new Refused(OFFLINE, "unsent"))
  const add = () => store.run({ type: "issue.create", title: "Read", key: "same" })
  const previous = add()
  source.generation++
  client.state = { ...client.state, homeGeneration: client.state.homeGeneration + 1 }
  await add()
  expect(errors()).toEqual([held])
  answer()
  await previous
  expect(errors()).toEqual([held])
  client.dispose()
})

it("does not call a missing confirmation unsent or lose the remedy for a refusal", async () => {
  const source = new MockWork("empty")
  const client = new RemyClient({ send: () => {}, subscribe: () => () => {} })
  client.state = { ...client.state, features: ["devices.link"] }
  const store = new WorkStore(source, sayRefused(() => new Route(), client))
  vi.spyOn(source, "run").mockRejectedValueOnce(new Refused(OFFLINE)).mockRejectedValueOnce(new Refused(NO_CODER))
  const press = { type: "issue.create" as const, title: "Read", key: "one" }
  await store.run(press)
  expect(store.failure(press)).toBeUndefined()
  expect(errors()).toEqual([UNSURE])
  await store.run(press)
  expect(toast.getToasts()).toContainEqual(expect.objectContaining({ title: NO_CODER, action: expect.objectContaining({ label: "Add a device" }) }))
  client.dispose()
})
