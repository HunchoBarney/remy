import { afterEach, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { nativeBridge } from "@/bridge/native"
import type { Inbound } from "@/bridge/types"
import { sendDraft } from "@/lib/draft"
import type { CoreInbound } from "../../../../../brain/src/core-contract"
import { CORE, CoreSource } from "./core"
import { WorkStore } from "./store"

const stops: (() => void)[] = []
afterEach(() => {
  stops.splice(0).forEach(stop => stop())
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function opened(storage: boolean) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  const saved = new Map<string, string>()
  vi.stubGlobal("localStorage", storage ? {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
    removeItem: (key: string) => saved.delete(key),
  } : undefined)
  const opens: string[] = [], changes: CoreInbound[] = []
  const push = (frame: unknown) => window.remy!.receive(frame as Inbound)
  const issue = (title: string) => ({ kind: "issue", object: {
    title, id: "REM-1", revision: 1, state: "todo", priority: "none", ready: true,
    created_at: 1, updated_at: 1, body_at: 1, excerpt: "", labels: [], blocked_by: [], links: [],
  } })
  const records: string[] = []
  const postMessage = (frame: (CoreInbound | { type: "did.get"; id: string }) & { workHome: string }) => {
    if (frame.type === "did.get") records.push(frame.id)
    if (frame.type === "core.change") changes.push(frame)
    if (frame.type !== "core.get") return
    const open = frame.query.op === "open"
    if (open) opens.push(frame.workHome)
    const search = frame.query.op === "list" && frame.query.kind === "thread" && frame.query.text
    const rows = open ? [issue(frame.workHome)] : search ? [{ kind: "thread", object: {
      id: "thr_old", revision: 2, created_at: 1, updated_at: 2, title: "Only A", agent: "remy", state: "done", active: 0, last_at: 2,
    } }] : []
    queueMicrotask(() => push({ type: "core", id: frame.id, revision: 1, changes: rows }))
  }
  vi.stubGlobal("window", { remyHomeKey: "a", webkit: { messageHandlers: { remy: { postMessage } } } })
  const bridge = nativeBridge(), client = new RemyClient(bridge)
  client.start()
  push({ type: "features", types: [CORE, "did.get"] })
  const source = new CoreSource(bridge, client)
  const store = new WorkStore(source, undefined, undefined, () => client.words)
  const stop = source.start()
  stops.push(() => { stop(); client.dispose() })
  push({ type: "connection", state: "online" })
  await vi.advanceTimersByTimeAsync(0)
  expect(opens).toEqual(["a"])
  expect(store.read().issues[0].title).toBe("a")
  const calendar = { id: "mac-a", at: 3, app: "Calendar", text: "Only A", undoable: false }
  const reminder = { ...calendar, id: "mac-task-a", app: "Reminders", at: 2 }
  const prior = { id: "done-a", at: 1, text: "Only A", state: "done", agent: "remy" }
  push({ type: "activity", workHome: "a", items: [calendar] })
  push({ type: "activity", workHome: "a", item: reminder })
  push({ type: "did", workHome: "a", id: records[0], items: [prior] })
  expect(store.read().did.map(row => row.id)).toEqual(["mac-a", "mac-task-a", "done-a"])
  expect(client.state.loaded.activity).toBe(true)
  client.loadDid(true)
  const earlier = records.at(-1)
  return { push, client, store, source, opens, changes, calendar, reminder, prior, earlier, records }
}

it.each([true, false])("waits for the replacement handshake after a purge, storage: %s", async storage => {
  const { push, opens, store, client } = await opened(storage)
  for (const [key, types] of [["a", null], ["b", []], ["c", ["other"]], ["d", [CORE]]] as const) {
    push({ type: "snapshot.clear" })
    expect(client.state.activity).toEqual([])
    expect(client.state.loaded.activity).toBe(false)
    expect(client.state.did).toBeNull()
    push({ type: "home.key", key })
    expect(opens).toEqual(["a"])
    if (types) push({ type: "features", types })
    push({ type: "connection", state: "online" })
    push({ type: "settings", settings: { hotkey: "", apps: [], epoch: "same", account_key: key } })
    await vi.advanceTimersByTimeAsync(0)
    if (key !== "d") {
      expect(opens).toEqual(["a"])
      expect(store.read().issues).toEqual([])
    }
  }
  expect(opens).toEqual(["a", "d"])
  expect(store.read().issues).toMatchObject([{ title: "d" }])
  expect(store.read().did).toEqual([])
})

it.each([
  { purge: true, storage: true }, { purge: true, storage: false },
  { purge: false, storage: true }, { purge: false, storage: false },
])("leaves pending work behind on replacement: %o", async ({ purge, storage }) => {
  const { push, client, source, store, opens, changes, calendar, reminder, prior, earlier, records } = await opened(storage)
  const words = client.words, files = client.files
  let saved!: (value: boolean) => void, read!: (blob: Blob) => void
  sendDraft(words, "issue:REM-1:title", { text: "Only A", was: "a" }, new Promise(done => { saved = done }))
  const start = store.run({ type: "issue.update", issue: "REM-1", patch: { assignee: "remy", state: "doing" } })
  vi.spyOn(files, "read").mockImplementation(() => new Promise(done => { read = done }))
  const upload = store.run({ type: "thread.start", agent: "remy", text: "Only A", files: [{ id: "f", name: "note", type: "text/plain", size: 1 }] })
  const search = source.find("Only A")
  await Promise.resolve()
  if (purge) push({ type: "snapshot.clear" })
  push({ type: "home.key", key: "b" })
  if (purge) {
    expect(opens).toEqual(["a"])
    push({ type: "features", types: [CORE, "did.get"] })
    push({ type: "connection", state: "online" })
  }
  push({ type: "settings", settings: { hotkey: "", apps: [], epoch: "same", account_key: "b" } })
  await vi.advanceTimersByTimeAsync(0)
  expect(opens).toEqual(["a", "b"])
  expect(store.read().did).toEqual([])
  expect(client.state.loaded.activity).toBe(false)
  expect(client.state.did).toBeNull()
  expect(records.at(-1)).not.toBe(earlier)
  push({ type: "did", workHome: "b", id: records.at(-1), items: [{ ...prior, id: "done-b", text: "Only B" }] })
  push({ type: "activity", workHome: "b", item: { ...calendar, id: "mac-b", text: "Only B" } })
  push({ type: "activity", workHome: "a", items: [calendar] })
  push({ type: "activity", workHome: "a", item: reminder })
  push({ type: "did", workHome: "a", items: [prior] })
  push({ type: "did", workHome: "b", id: earlier, items: [prior] })
  expect(store.read().did.map(row => row.id)).toEqual(["mac-b", "done-b"])
  expect(client.files).not.toBe(files)
  expect(client.words).not.toBe(words)
  expect(client.words.get("issue:REM-1:title")).toBeUndefined()
  saved(true)
  read(new Blob(["a"]))
  await search
  expect(await Promise.all([start, upload])).toEqual([undefined, undefined])
  expect(changes).toEqual([])
  expect(store.read().issues).toMatchObject([{ title: "b", state: "todo" }])
  expect(store.read().threads).toEqual([])
})
