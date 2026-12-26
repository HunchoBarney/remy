import { afterEach, describe, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { clearSnapshot } from "@/bridge/snapshot"
import type { Inbound, Outbound } from "@/bridge/types"
import type { CoreInbound, Issue } from "../../../../../brain/src/core-contract"
import { CORE, CoreSource } from "./core"
import { REMINDERS } from "./features"
import { createIndexedDbStorage, WORK_CACHE_STORE, WorkLocalCache } from "./local-cache"
import { OUTBOX_STORE, type OutboxEntry } from "./outbox"
import { WorkStore } from "./store"

type Change = Extract<CoreInbound, { type: "core.change" }>

function database() {
  const stores = new Map<string, Map<string, unknown>>([[WORK_CACHE_STORE, new Map()]])
  let version = 1
  const db = {
    objectStoreNames: { contains: (name: string) => stores.has(name) },
    createObjectStore: (name: string) => stores.set(name, new Map()),
    transaction(name: string) {
      const rows = stores.get(name)!
      const tx = {
        oncomplete: () => {},
        objectStore: () => ({
          get(key: string) {
            const request = { result: structuredClone(rows.get(key)), onsuccess: () => {} }
            queueMicrotask(() => request.onsuccess())
            return request
          },
          put: (value: unknown, key: string) => rows.set(key, structuredClone(value)),
          delete: (key: string) => rows.delete(key),
          clear: () => rows.clear(),
        }),
      }
      queueMicrotask(() => queueMicrotask(() => tx.oncomplete()))
      return tx
    },
  }
  const factory = {
    open(_name: string, next: number) {
      const request = { result: db, onupgradeneeded: () => {}, onsuccess: () => {} }
      queueMicrotask(() => {
        if (next > version) { version = next; request.onupgradeneeded() }
        request.onsuccess()
      })
      return request
    },
  } as unknown as IDBFactory
  const pending = (key = "a") => (stores.get(OUTBOX_STORE)?.get(key) ?? []) as OutboxEntry[]
  return { factory, pending, stores }
}

const stops: (() => void)[] = []
afterEach(() => {
  stops.splice(0).forEach(stop => stop())
  vi.unstubAllGlobals()
})

function open(db: ReturnType<typeof database>, keyOf: () => string | null = () => "a") {
  const listeners = new Set<(message: Inbound) => void>()
  const push = (message: unknown) => listeners.forEach(listener => listener(message as Inbound))
  const changes: Change[] = []
  const queries: string[] = []
  let issue: Issue = {
    id: "REM-1", revision: 1, title: "Original", state: "todo", priority: "none", ready: true,
    created_at: 1, updated_at: 1, body_at: 1, excerpt: "", labels: [], blocked_by: [], links: [],
  }
  const accept = (message: Change) => {
    if (message.command.op === "issue.update") {
      issue = { ...issue, ...message.command.set, revision: issue.revision + 1 } as Issue
    }
    push({ type: "core", id: message.id, revision: issue.revision, changes: [{ kind: "issue", object: issue }] })
  }
  const mac = { send: accept }
  const bridge = {
    subscribe: (listener: (message: Inbound) => void) => { listeners.add(listener); return () => listeners.delete(listener) },
    send(raw: Outbound) {
      const message = raw as unknown as CoreInbound
      if (message.type === "core.change") {
        changes.push(message)
        mac.send(message)
      }
      if (message.type !== "core.get") return
      queries.push(message.query.op)
      const rows = message.query.op === "open" || message.query.op === "read" ? [{ kind: "issue", object: issue }] : []
      queueMicrotask(() => push({ type: "core", id: message.id, revision: issue.revision, changes: rows }))
    },
  }
  const client = new RemyClient(bridge)
  client.start()
  const cache = new WorkLocalCache({ storage: createIndexedDbStorage(db.factory), keyOf, debounceMs: 60_000 })
  const source = new CoreSource(bridge, client, cache)
  const stop = source.start()
  const error = vi.fn()
  const store = new WorkStore(source, error)
  const close = () => { stop(); client.dispose() }
  stops.push(close)
  const connect = async (types = [CORE]) => {
    push({ type: "connection", state: "online" })
    push({ type: "features", types })
    await vi.waitFor(() => expect(store.read().issues).toHaveLength(1))
  }
  const drop = () => push({ type: "connection", state: "offline" })
  const change = (title: string) => store.run({ type: "issue.update", issue: issue.id, patch: { title } })
  return { cache, mac, source, store, connect, drop, change, close, accept, push, error, changes, queries }
}

describe("Home mutation outbox", () => {
  it("saves an optimistic offline edit before resolving and reconstructs it from IndexedDB before reconnect", async () => {
    const db = database(), first = open(db)
    await first.connect()
    first.drop()
    const sent = first.store.run({ type: "issue.update", issue: "REM-1", patch: { title: "Mine" }, was: { title: "Original" } })
    expect(first.store.read().issues[0].title).toBe("Mine")
    expect(await sent).toEqual({})
    expect(first.changes).toHaveLength(0)
    expect(first.store.read()).toMatchObject({ issues: [{ title: "Mine" }], pendingCount: 1, offline: true })
    expect(db.pending()).toMatchObject([{
      id: expect.any(String), homeKey: "a", createdAt: expect.any(Number), attempts: 0,
      op: { type: "core.change", command: { op: "issue.update", issue: "REM-1", expect: 1, set: { title: "Mine" } } },
    }])
    const [{ op }] = db.pending()
    expect((await first.cache.read())?.lastRevision).toBe(1)
    first.close()
    const second = open(db)
    await vi.waitFor(() => expect(second.store.read()).toMatchObject({ issues: [{ title: "Mine" }], pendingCount: 1 }))
    await second.connect()
    await vi.waitFor(() => expect(db.pending()).toEqual([]))
    expect(second.changes).toMatchObject([op])
    expect(second.queries[0]).toBe("sync")
    expect(second.store.read().pendingCount).toBe(0)
    expect(second.store.read().issues[0].title).toBe("Mine")
    second.close()
    const third = open(db)
    await vi.waitFor(() => expect(third.store.read().issues[0]?.title).toBe("Mine"))
  })

  it("preserves FIFO order and one in-flight send across overlapping sync and online signals", async () => {
    const events = new EventTarget()
    vi.stubGlobal("addEventListener", events.addEventListener.bind(events))
    vi.stubGlobal("removeEventListener", events.removeEventListener.bind(events))
    const db = database(), h = open(db)
    await h.connect()
    h.drop()
    await h.change("First")
    await h.change("Second")
    const ops = db.pending().map(entry => entry.op)
    h.mac.send = () => {}
    await h.connect()
    await vi.waitFor(() => expect(h.changes).toHaveLength(1))
    h.source.reload()
    await vi.waitFor(() => expect(h.queries.filter(op => op === "sync")).toHaveLength(2))
    events.dispatchEvent(new Event("online"))
    h.mac.send = h.accept
    h.accept(h.changes[0])
    await vi.waitFor(() => expect(db.pending()).toEqual([]))
    expect(h.changes).toMatchObject(ops)
    expect(h.store.read().issues[0].title).toBe("Second")
  })

  it("keeps the same idempotency key after a lost connection and a failed retry", async () => {
    const db = database(), h = open(db)
    await h.connect()
    h.mac.send = () => h.drop()
    await h.change("Edited")
    const { key } = h.changes[0]
    expect(db.pending()).toMatchObject([{ id: key, attempts: 1 }])
    await h.change("After")
    h.mac.send = ({ id }) => h.push({ type: "error", error: "Remy can't reach its home right now.", id })
    await h.connect()
    await vi.waitFor(() => expect(db.pending()[0]).toMatchObject({ attempts: 2, lastError: "Remy can't reach its home right now." }))
    expect(h.changes.map(c => c.key)).toEqual([key, key])
    h.mac.send = h.accept
    h.source.reload()
    await vi.waitFor(() => expect(db.pending()).toEqual([]))
    expect(h.changes.map(c => c.key)).toEqual([key, key, key, expect.any(String)])
    expect(h.store.read().issues[0].title).toBe("After")
  })

  it("reconciles a permanent rejection without applying the rejected edit to server revisions", async () => {
    const db = database(), h = open(db)
    await h.connect()
    h.drop()
    await h.change("Rejected")
    await h.store.run({ type: "issue.update", issue: "REM-1", patch: { state: "done" } })
    h.mac.send = ({ id }) => {
      h.mac.send = h.accept
      h.push({ type: "error", code: "conflict", error: "No", id })
    }
    await h.connect()
    await vi.waitFor(() => expect(h.queries.filter(q => q === "sync")).toHaveLength(2))
    await vi.waitFor(() => expect(db.pending()).toEqual([]))
    expect(h.store.read().issues[0]).toMatchObject({ title: "Original", state: "done" })
    expect(h.changes).toHaveLength(2)
  })

  it("retries a transport failure on browser online without a bridge reconnect", async () => {
    const events = new EventTarget()
    vi.stubGlobal("addEventListener", events.addEventListener.bind(events))
    vi.stubGlobal("removeEventListener", events.removeEventListener.bind(events))
    const db = database(), h = open(db)
    await h.connect()
    h.mac.send = () => { throw new Error("Network error") }
    await h.change("Retry")
    expect(db.pending()).toMatchObject([{ attempts: 1, lastError: "Network error" }])
    h.mac.send = h.accept
    events.dispatchEvent(new Event("online"))
    await vi.waitFor(() => expect(db.pending()).toEqual([]))
    expect(h.changes).toHaveLength(2)
    expect(h.changes[0].key).toBe(h.changes[1].key)
    expect(h.store.read().issues[0].title).toBe("Retry")
  })

  it("keeps a cached reminder until a connection offers reminders again", async () => {
    const db = database(), first = open(db)
    await first.connect([CORE, REMINDERS])
    await first.cache.flush()
    first.close()
    const second = open(db)
    await vi.waitFor(() => expect(second.store.read().reminds).toBe(true))
    await second.store.run({ type: "issue.remind", issue: "REM-1", at: 500 })
    expect(second.store.read().issues[0].remind_at).toBe(500)
    await second.connect()
    await vi.waitFor(() => expect(second.store.read().syncing).toBe(false))
    expect(second.changes).toHaveLength(0)
    expect(db.pending()).toHaveLength(1)
    second.drop()
    await second.connect([CORE, REMINDERS])
    await vi.waitFor(() => expect(db.pending()).toEqual([]))
    expect(second.changes).toMatchObject([{ command: { op: "issue.remind", at: 500 } }])
  })

  it("does not report success when the browser refuses durable storage", async () => {
    const db = database()
    db.factory.open = () => { throw new DOMException("Access denied", "SecurityError") }
    const h = open(db)
    await h.connect()
    h.drop()
    expect(await h.change("Lost")).toBeUndefined()
    expect(h.error).toHaveBeenCalledWith(expect.stringMatching(/save that offline/))
    expect(h.store.read().issues[0].title).toBe("Original")
  })

  it.each([
    ["invalid", "offline", undefined], ["refused", "No access", undefined],
    [undefined, "401 Unauthorized", undefined], [undefined, "offline", 403],
  ])("never queues permanent rejection %s %s", async (code, error, status) => {
    const db = database(), h = open(db)
    await h.connect()
    h.mac.send = ({ id }) => h.push({ type: "error", id, code, error, status })
    expect(await h.change("No")).toBeUndefined()
    expect(h.error).toHaveBeenCalledWith(error)
    expect(db.pending()).toEqual([])
    expect(h.store.read().issues[0].title).toBe("Original")
  })

  it("deduplicates retries of one press and never defers Stop", async () => {
    const db = database(), h = open(db)
    await h.connect()
    h.drop()
    const comment = { type: "issue.comment", issue: "REM-1", text: "Hello", key: "once" } as const
    await h.store.run(comment)
    await h.store.run(comment)
    expect(await h.store.run({ type: "stop" })).toEqual({ unreached: true })
    expect(db.pending()).toHaveLength(1)
    expect(h.store.read().issues[0].comments).toMatchObject([{ text: "Hello" }])
  })

  it("isolates homes and removes queued edits on key switch and clearSnapshot even without a key change", async () => {
    let key = "a"
    const db = database(), h = open(db, () => key)
    await h.connect()
    h.drop()
    await h.change("Secret")
    const other = open(db, () => "b")
    await other.connect()
    expect(other.changes).toEqual([])
    expect(other.store.read().issues[0].title).toBe("Original")
    other.close()
    key = "b"
    h.push({ type: "home.key", key })
    await vi.waitFor(() => expect(db.pending("a")).toEqual([]))
    expect(h.store.read().issues).toEqual([])
    await h.connect()
    h.drop()
    await h.change("For B")
    expect(db.pending("b")).toHaveLength(1)
    clearSnapshot()
    await vi.waitFor(() => expect(db.pending("b")).toEqual([]))
    expect(h.store.read().issues[0].title).toBe("Original")
    await h.connect()
    expect(h.changes).toEqual([])
  })

  it("invalidates a replay in flight on sign-out, including its tail and any late response", async () => {
    let key: string | null = "a"
    const db = database(), h = open(db, () => key)
    await h.connect()
    h.drop()
    await h.change("Private")
    await h.change("Later")
    h.mac.send = () => {}
    await h.connect()
    await vi.waitFor(() => expect(h.changes).toHaveLength(1))
    key = null
    h.push({ type: "snapshot.clear" })
    h.accept(h.changes[0])
    await vi.waitFor(() => expect(db.stores.get(OUTBOX_STORE)?.size).toBe(0))
    expect(h.changes).toHaveLength(1)
    expect(h.store.read().issues.some(issue => issue.title === "Private")).toBe(false)
  })
})
