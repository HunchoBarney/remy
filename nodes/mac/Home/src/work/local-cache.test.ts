import { afterEach, describe, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { clearSnapshot, setHomeKey } from "@/bridge/snapshot"
import type { Inbound, Outbound } from "@/bridge/types"
import type { CoreChange, CoreEvent, CoreInbound, CoreObjects, CoreOutbound, PlanDraftPiece, Request, Run } from "../../../../../brain/src/core-contract"
import { Copy } from "./copy"
import { CORE, CoreSource } from "./core"
import { createIndexedDbStorage, MAX_CACHED_LOG_EVENTS, MAX_CACHED_LOGS, WorkLocalCache, type WorkCacheRecord, type WorkCacheStorage } from "./local-cache"
import type { Entry } from "./model"
import { WorkStore } from "./store"

vi.mock("@openai/agents", () => ({ Agent: class {}, Runner: class {}, OpenAIResponsesModel: class {} }))

interface BrainWork {
  createProject(draft: { name: string; repos?: { repo: string }[] }): { id: string }
  createThread(draft: { issue?: string; title?: string; parent?: string; project?: string; runner?: string }): { id: string }
  createIssue(draft: { title: string }): { id: string }
  startRun(thread: string, draft: { text: string; parent?: string }): Run
  createAgent(draft: { name: string; instructions: string }, old?: string): { id: string }
  moveRun(run: string, state: Run["state"], more?: { reason?: string; cut?: true }): Run | undefined
  say(thread: string, text: string, from: "me" | "agent" | "other", run?: Run, who?: string): void
  ask(request: Partial<Request> & Pick<Request, "kind" | "title">): Request
  plans: { drafted(plan: string, pieces: PlanDraftPiece[]): unknown }
}

interface BrainStore {
  all<K extends keyof CoreObjects>(kind: K, filter?: object): CoreObjects[K][]
  since(revision: number): unknown
}

interface BrainCore {
  store: BrainStore
  change<T>(run: (work: BrainWork) => T): { value: T; changes: CoreChange[] }
  handle(message: unknown, from: string): CoreOutbound
  fetch(message: unknown): Promise<CoreOutbound>
  written(logs: string[]): object[]
}

const [loadBrain] = Object.values(import.meta.glob<{ Core: new (...args: unknown[]) => BrainCore }>("../../../../../brain/src/core/core.ts"))

function createMemoryStorage() {
  const map = new Map<string, WorkCacheRecord>()
  const puts: { key: string; record: WorkCacheRecord }[] = []
  const deletes: string[] = []
  let clears = 0
  const storage: WorkCacheStorage = {
    available: true,
    get: async (key) => {
      const value = map.get(key)
      return value ? structuredClone(value) : null
    },
    put: async (key, record) => {
      const clone = structuredClone(record)
      map.set(key, clone)
      puts.push({ key, record: clone })
    },
    delete: async (key) => {
      map.delete(key)
      deletes.push(key)
    },
    clear: async () => {
      map.clear()
      clears++
    },
  }
  return { storage, map, puts, deletes, clears: () => clears }
}

/** Minimal synchronous-callback IDBFactory shim to exercise createIndexedDbStorage end to end. */
function createFakeIdb(options: { throwOnOpen?: boolean } = {}): { factory: IDBFactory; stores: Map<string, Map<string, unknown>> } {
  const stores = new Map<string, Map<string, unknown>>()
  const factory = {
    open(_name: string, _version?: number) {
      if (options.throwOnOpen) throw new DOMException("SecurityError", "SecurityError")
      const request = {
        result: null as unknown as IDBDatabase,
        error: null as DOMException | null,
        onupgradeneeded: null as ((ev: Event) => void) | null,
        onsuccess: null as ((ev: Event) => void) | null,
        onerror: null as ((ev: Event) => void) | null,
      }
      const db = {
        objectStoreNames: { contains: (store: string) => stores.has(store) },
        createObjectStore: (store: string) => {
          stores.set(store, new Map())
          return {} as IDBObjectStore
        },
        transaction: (storeName: string) => {
          const data = stores.get(storeName) ?? new Map<string, unknown>()
          const tx = {
            oncomplete: null as (() => void) | null,
            onerror: null as (() => void) | null,
            onabort: null as (() => void) | null,
            error: null as DOMException | null,
            objectStore: () => ({
              get: (key: string) => {
                const req = { result: data.has(key) ? structuredClone(data.get(key)) : undefined }
                queueMicrotask(() => tx.oncomplete?.())
                return req as unknown as IDBRequest
              },
              put: (value: unknown, key: string) => {
                data.set(key, structuredClone(value))
                queueMicrotask(() => tx.oncomplete?.())
                return {} as IDBRequest
              },
              delete: (key: string) => {
                data.delete(key)
                queueMicrotask(() => tx.oncomplete?.())
                return {} as IDBRequest
              },
              clear: () => {
                data.clear()
                queueMicrotask(() => tx.oncomplete?.())
                return {} as IDBRequest
              },
            }),
          }
          return tx as unknown as IDBTransaction
        },
        close: () => undefined,
        onversionchange: null as (() => void) | null,
        onclose: null as (() => void) | null,
      } as unknown as IDBDatabase
      request.result = db
      queueMicrotask(() => {
        if (!stores.size) request.onupgradeneeded?.({} as Event)
        request.onsuccess?.({} as Event)
      })
      return request as unknown as IDBOpenDBRequest
    },
  } as unknown as IDBFactory
  return { factory, stores }
}

const stops: (() => void)[] = []

afterEach(() => {
  while (stops.length) stops.pop()!()
  setHomeKey(null)
})

async function createBrain() {
  const { Core } = await loadBrain()
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite")
  const db = new DatabaseSync(":memory:")
  const sql = { exec: (query: string, ...bound: never[]) => { const rows = db.prepare(query).all(...bound); return { toArray: () => rows } } }
  const transaction = <T>(work: () => T): T => { db.exec("BEGIN"); try { const value = work(); db.exec("COMMIT"); return value } catch (error) { db.exec("ROLLBACK"); throw error } }
  const sessions = new Set<{ logs: string[]; send: (message: CoreOutbound) => void }>()
  const core = new Core(sql, transaction, () => [...sessions], { online: () => [], send: () => false })
  return { core, sessions }
}

function attachWindow(
  brain: Awaited<ReturnType<typeof createBrain>>,
  options: { storage: WorkCacheStorage; keyOf: () => string | null; debounceMs?: number },
) {
  const listeners = new Set<(message: Inbound) => void>()
  const push = (message: unknown) => listeners.forEach((l) => l(message as Inbound))
  const mac = { online: false, sent: [] as CoreInbound[] }
  const session = { logs: [] as string[], send: (message: CoreOutbound) => { if (mac.online) push(message) } }
  brain.sessions.add(session)

  const bridge = {
    subscribe: (l: (message: Inbound) => void) => { listeners.add(l); return () => { listeners.delete(l) } },
    send: (raw: Outbound) => {
      const message = raw as unknown as CoreInbound
      if (!message.type.startsWith("core.")) return
      mac.sent.push(message)
      if (!mac.online) return queueMicrotask(() => push({ type: "error", id: message.id, error: "offline" }))
      const reply = brain.core.handle(message, "mac")
      if (message.type === "core.watch") session.logs = message.logs
      queueMicrotask(() => push(reply))
    },
  }
  const client = new RemyClient(bridge)
  client.start()
  const cache = new WorkLocalCache({ storage: options.storage, keyOf: options.keyOf, debounceMs: options.debounceMs ?? 20 })
  const source = new CoreSource(bridge, client, cache)
  const stop = source.start()
  stops.push(() => { stop(); client.dispose(); brain.sessions.delete(session) })
  const store = new WorkStore(source)
  const connect = async (types = [CORE, "core.plans"]) => {
    mac.online = true
    push({ type: "connection", state: "online" })
    push({ type: "features", types })
    await new Promise((done) => setTimeout(done, 40))
  }
  const drop = () => {
    mac.online = false
    session.logs = []
    push({ type: "connection", state: "offline" })
  }
  return { client, cache, source, store, mac, push, connect, drop, read: store.read }
}

const textOf = (entries: Entry[] | undefined) => entries?.map((e) => ("text" in e ? e.text : e.kind))

const makeEvent = (log: string, seq: number): CoreEvent => ({
  log,
  seq,
  at: 1_000 + seq,
  body: { type: "message", from: "me", text: `msg-${seq}` },
})

describe("Copy exportSnapshot / hydrate", () => {
  it("exports all objects, tombstones, and clipped logs and never overwrites newer revisions", () => {
    const copy = new Copy()
    copy.apply([
      { kind: "project", object: { id: "prj_1", revision: 2, created_at: 1, updated_at: 2, name: "Remy", prefix: "REM", repos: [], folders: [] } },
      { kind: "issue", gone: "REM-1", revision: 3 },
    ])
    copy.begin("thr_1", { events: [makeEvent("thr_1", 1), makeEvent("thr_1", 2), makeEvent("thr_1", 3)], more: false })

    const snap = copy.exportSnapshot({ maxEvents: 2 })
    expect(snap.entries).toHaveLength(2)
    expect(snap.logs.thr_1.events.map((e) => e.seq)).toEqual([2, 3])
    expect(snap.logs.thr_1.more).toBe(true)

    const target = new Copy()
    target.apply([
      { kind: "project", object: { id: "prj_1", revision: 5, created_at: 1, updated_at: 5, name: "Newer", prefix: "REM", repos: [], folders: [] } },
    ])
    target.expect("thr_1")
    target.append([makeEvent("thr_1", 4)])
    target.hydrate(snap)

    expect(target.get("project", "prj_1")?.name).toBe("Newer")
    expect(target.has("issue", "REM-1")).toBe(true)
    expect(target.get("issue", "REM-1")).toBeUndefined()
    expect(target.logs.get("thr_1")?.events.map((e) => e.seq)).toEqual([2, 3, 4])
  })
})

describe("createIndexedDbStorage", () => {
  it("falls back gracefully when indexedDB is unavailable or throws SecurityError", async () => {
    const none = createIndexedDbStorage(null)
    expect(none.available).toBe(false)
    expect(await none.get("home-a")).toBeNull()
    await expect(none.put("home-a", {} as WorkCacheRecord)).resolves.toBeUndefined()
    await expect(none.delete("home-a")).resolves.toBeUndefined()
    await expect(none.clear()).resolves.toBeUndefined()

    const blocked = createIndexedDbStorage(createFakeIdb({ throwOnOpen: true }).factory)
    expect(blocked.available).toBe(true)
    expect(await blocked.get("home-a")).toBeNull()
    await expect(blocked.put("home-a", {} as WorkCacheRecord)).resolves.toBeUndefined()
  })

  it("round-trips records through IndexedDB object store", async () => {
    const fake = createFakeIdb()
    const storage = createIndexedDbStorage(fake.factory)
    const record: WorkCacheRecord = {
      v: 1,
      key: "home-idb",
      lastRevision: 9,
      savedAt: Date.now(),
      entries: [],
      logs: {},
      logOrder: [],
    }
    await storage.put("home-idb", record)
    expect(await storage.get("home-idb")).toEqual(record)
    await storage.delete("home-idb")
    expect(await storage.get("home-idb")).toBeNull()
  })
})

describe("WorkLocalCache LRU, bounding, debouncing, and home isolation", () => {
  it("bounds recently viewed thread logs to 12 LRU logs and newest 200 events each", async () => {
    const mem = createMemoryStorage()
    const cache = new WorkLocalCache({ storage: mem.storage, keyOf: () => "home-a", debounceMs: 10 })

    const logs: Record<string, { events: CoreEvent[]; more: boolean }> = {}
    for (let i = 1; i <= 15; i++) {
      const id = `thr_${i}`
      const events = i === 15
        ? Array.from({ length: 250 }, (_, n) => makeEvent(id, n + 1))
        : [makeEvent(id, 1)]
      logs[id] = { events, more: false }
      cache.touchLog(id, logs[id])
    }
    // Promote thr_4 to most-recently-used so it stays at the end of LRU
    cache.touchLog("thr_4")

    cache.scheduleSave("home-a", () => ({ lastRevision: 42, snapshot: { entries: [], logs: {} } }))
    await cache.flush()

    const saved = await cache.read("home-a")
    expect(saved).not.toBeNull()
    expect(saved!.logOrder).toHaveLength(MAX_CACHED_LOGS)
    expect(saved!.logOrder).not.toContain("thr_1")
    expect(saved!.logOrder).not.toContain("thr_2")
    expect(saved!.logOrder).not.toContain("thr_3")
    expect(saved!.logOrder.at(-1)).toBe("thr_4")
    expect(saved!.logs.thr_15.events).toHaveLength(MAX_CACHED_LOG_EVENTS)
    expect(saved!.logs.thr_15.events[0].seq).toBe(51)
    expect(saved!.logs.thr_15.events.at(-1)?.seq).toBe(250)
    expect(saved!.logs.thr_15.more).toBe(true)
  })

  it("debounces rapid scheduleSave bursts into one async write", async () => {
    const mem = createMemoryStorage()
    const cache = new WorkLocalCache({ storage: mem.storage, keyOf: () => "home-a", debounceMs: 30 })
    const built = vi.fn(() => ({ lastRevision: 7, snapshot: { entries: [], logs: {} } }))

    for (let i = 0; i < 10; i++) cache.scheduleSave("home-a", built)
    expect(built).not.toHaveBeenCalled()
    expect(mem.puts).toHaveLength(0)

    await vi.waitFor(() => expect(mem.puts).toHaveLength(1))
    expect(built).toHaveBeenCalledTimes(1)
  })

  it("rejects revision 0 or mismatched home keys on read", async () => {
    const mem = createMemoryStorage()
    mem.map.set("home-zero", { v: 1, key: "home-zero", lastRevision: 0, savedAt: Date.now(), entries: [], logs: {}, logOrder: [] })
    mem.map.set("home-b", { v: 1, key: "home-a", lastRevision: 10, savedAt: Date.now(), entries: [], logs: {}, logOrder: [] })

    const cache = new WorkLocalCache({ storage: mem.storage, keyOf: () => "home-zero" })
    expect(await cache.read("home-zero")).toBeNull()
    expect(await cache.read("home-b")).toBeNull()
  })

  it("ignores an in-flight read after sign-out, even if the same home immediately signs in", async () => {
    const mem = createMemoryStorage()
    let resolve!: (record: WorkCacheRecord) => void
    const promise = new Promise<WorkCacheRecord>(done => { resolve = done })
    const get = vi.fn(() => promise)
    const cache = new WorkLocalCache({ storage: { ...mem.storage, get }, keyOf: () => "home-a" })
    const reading = cache.read()
    await vi.waitFor(() => expect(get).toHaveBeenCalled())
    await cache.wipe()
    resolve({
      v: 1, key: "home-a", lastRevision: 4, entries: [], savedAt: 1, logOrder: ["thr_old"],
      logs: { thr_old: { events: [makeEvent("thr_old", 1)], more: false } },
    })
    expect(await reading).toBeNull()
    cache.persist(5, () => ({ lastRevision: 5, snapshot: { entries: [], logs: {} } }))
    await cache.flush()
    expect(mem.map.get("home-a")?.logs).toEqual({})
  })

  it("does not save a pending snapshot or its logs under a new home", async () => {
    const mem = createMemoryStorage()
    let key = "home-a"
    const cache = new WorkLocalCache({ storage: mem.storage, keyOf: () => key })
    const build = vi.fn(() => ({ lastRevision: 4, snapshot: { entries: [], logs: {} } }))
    cache.touchLog("thr_old", { events: [makeEvent("thr_old", 1)], more: false })
    cache.persist(4, build)
    key = "home-b"
    await cache.flush()
    cache.persist(4, build)
    await cache.flush()
    expect(build).not.toHaveBeenCalled()
    expect(mem.puts).toEqual([])
    expect(mem.deletes).toEqual(["home-a"])
  })
})

describe("CoreSource local-first hydration, delta sync, reset fallback, and sign-out wipe", () => {
  it("requests a full open if the local replica cannot be read", async () => {
    const brain = await createBrain()
    const { storage } = createMemoryStorage()
    storage.get = async () => { throw new Error("Storage unavailable") }
    const window = attachWindow(brain, { storage, keyOf: () => "unavailable" })
    await window.connect()
    expect(window.mac.sent.find(message => message.type === "core.get")?.query.op).toBe("open")
    expect(window.read().loading).toBeFalsy()
  })

  it("hydrates instantly from cache before connecting and catches up via op: sync without op: open", async () => {
    const brain = await createBrain()
    const mem = createMemoryStorage()
    const key = "home-alpha"

    // Session 1: connect, populate project/bot/thread/issue/plan + thread messages, persist to cache.
    const first = attachWindow(brain, { storage: mem.storage, keyOf: () => key, debounceMs: 10 })
    await first.connect()
    let threadId = ""
    brain.core.change((work) => {
      const project = work.createProject({ name: "Remy App" })
      work.createAgent({ name: "Ship Bot", instructions: "Ship code" })
      work.createIssue({ title: "Fast startup" })
      const thread = work.createThread({ title: "Local cache", project: project.id })
      threadId = thread.id
      work.say(thread.id, "Hello cached world", "me")
      work.say(thread.id, "Instant reply", "agent")
    })
    await new Promise((done) => setTimeout(done, 40))
    const closeLog = first.source.open(threadId)
    await vi.waitFor(() => expect(textOf(first.source.entries(threadId))).toEqual(["Hello cached world", "Instant reply"]))
    closeLog()
    await first.cache.flush()

    const cachedBeforeReload = mem.map.get(key)
    expect(cachedBeforeReload).toBeDefined()
    const savedRevision = cachedBeforeReload!.lastRevision
    expect(savedRevision).toBeGreaterThan(0)

    // Mutate the brain while the app is closed so delta sync has real changes to bring back.
    brain.core.change((work) => {
      work.createIssue({ title: "Arrived while offline" })
      work.say(threadId, "Missed message", "agent")
    })

    // Session 2: open offline — should hydrate immediately before WebSocket connects!
    const second = attachWindow(brain, { storage: mem.storage, keyOf: () => key, debounceMs: 10 })
    await vi.waitFor(() => expect(second.read().loading).toBeFalsy())
    expect(second.read().projects.map((p) => p.name)).toContain("Remy App")
    expect(second.read().agents.map((a) => a.name)).toContain("Ship Bot")
    expect(second.read().issues.map((i) => i.title)).toContain("Fast startup")
    expect(second.read().threads.map((t) => t.title)).toContain("Local cache")
    expect(textOf(second.source.entries(threadId))).toEqual(["Hello cached world", "Instant reply"])

    // Open the cached thread before connecting, then connect: must use op: "sync" and NOT op: "open".
    const leaveSecond = second.source.open(threadId)
    await second.connect()

    const gets = second.mac.sent.filter((m): m is Extract<CoreInbound, { type: "core.get" }> => m.type === "core.get")
    expect(gets.some((m) => m.query.op === "sync" && m.query.revision === savedRevision)).toBe(true)
    expect(gets.some((m) => m.query.op === "open")).toBe(false)

    await vi.waitFor(() => expect(second.read().issues.map((i) => i.title)).toContain("Arrived while offline"))
    await vi.waitFor(() => expect(textOf(second.source.entries(threadId))).toEqual(["Hello cached world", "Instant reply", "Missed message"]))
    leaveSecond()
  })

  it("falls back cleanly to op: open and wipes stale cache when op: sync returns reset: true", async () => {
    const brain = await createBrain()
    const mem = createMemoryStorage()
    const key = "home-reset"

    const first = attachWindow(brain, { storage: mem.storage, keyOf: () => key, debounceMs: 10 })
    await first.connect()
    brain.core.change((work) => { work.createIssue({ title: "Before reset" }) })
    await new Promise((done) => setTimeout(done, 40))
    await first.cache.flush()
    const oldRevision = mem.map.get(key)!.lastRevision

    // Force the brain's sync store to reject the old revision with reset: true.
    const spy = vi.spyOn(brain.core.store, "since").mockReturnValue(undefined)
    const second = attachWindow(brain, { storage: mem.storage, keyOf: () => key, debounceMs: 10 })
    await vi.waitFor(() => expect(second.read().issues.map((i) => i.title)).toContain("Before reset"))

    await second.connect()
    const ops = second.mac.sent
      .filter((m): m is Extract<CoreInbound, { type: "core.get" }> => m.type === "core.get")
      .map((m) => m.query.op)
    expect(ops.slice(0, 2)).toEqual(["sync", "open"])
    expect(mem.deletes).toContain(key)
    await second.cache.flush()
    expect(mem.map.get(key)?.lastRevision).toBeGreaterThanOrEqual(oldRevision)
    spy.mockRestore()
  })

  it("strictly isolates homes and wipes local cache on sign-out or home switch", async () => {
    const brain = await createBrain()
    const mem = createMemoryStorage()
    let activeKey: string | null = "home-a"
    setHomeKey(activeKey)

    const winA = attachWindow(brain, { storage: mem.storage, keyOf: () => activeKey, debounceMs: 10 })
    await winA.connect()
    brain.core.change((work) => { work.createIssue({ title: "Secret Home A Issue" }) })
    await new Promise((done) => setTimeout(done, 40))
    await winA.cache.flush()
    expect(mem.map.has("home-a")).toBe(true)

    // Another home ("home-b") must never hydrate Home A's cached objects.
    const winB = attachWindow(brain, { storage: mem.storage, keyOf: () => "home-b", debounceMs: 10 })
    await new Promise((done) => setTimeout(done, 25))
    expect(winB.read().loading).toBe(true)
    expect(winB.read().issues).toEqual([])

    // Sign-out via snapshot.clear wipes Home A's cache cleanly.
    activeKey = null
    setHomeKey(null)
    clearSnapshot()
    await vi.waitFor(() => expect(mem.map.has("home-a")).toBe(false))
  })

  it("persists a confirmed deletion before the debounce elapses, even for an offline reopen", async () => {
    const brain = await createBrain()
    const { storage, map } = createMemoryStorage()
    const options = { storage, keyOf: () => "home-delete", debounceMs: 60_000 }
    const first = attachWindow(brain, options)
    await first.connect()
    const { value: thread } = brain.core.change((work) => work.createThread({ title: "Shelves" }))
    await first.cache.flush()
    const cached = () => map.get("home-delete")!.entries.find((entry) => entry.id === thread.id)
    expect(cached()?.object).toBeDefined()
    await first.store.run({ type: "thread.delete", thread: thread.id })
    expect(cached()).toEqual({ kind: "thread", id: thread.id, revision: expect.any(Number) })
    const second = attachWindow(brain, options)
    await vi.waitFor(() => expect(second.read().loading).toBeFalsy())
    expect(second.read().threads).toHaveLength(0)
  })

  it("wipes cache on homeGeneration switch (snapshot.clear frame) and prunes deleted thread logs", async () => {
    const brain = await createBrain()
    const mem = createMemoryStorage()
    let activeKey: string | null = "home-switch"

    const win = attachWindow(brain, { storage: mem.storage, keyOf: () => activeKey, debounceMs: 10 })
    await win.connect()
    let threadId = ""
    brain.core.change((work) => {
      const thread = work.createThread({ title: "Ephemeral thread" })
      threadId = thread.id
      work.say(thread.id, "Soon deleted", "me")
    })
    await new Promise((done) => setTimeout(done, 30))
    const leave = win.source.open(threadId)
    await vi.waitFor(() => expect(textOf(win.source.entries(threadId))).toEqual(["Soon deleted"]))
    leave()
    await win.cache.flush()
    expect(mem.map.get("home-switch")?.logs[threadId]).toBeDefined()

    // Delete the thread via core.change and verify its cached log is pruned.
    await win.store.run({ type: "thread.delete", thread: threadId })
    await win.cache.flush()
    expect(mem.map.get("home-switch")?.logs[threadId]).toBeUndefined()

    // Incoming snapshot.clear frame (sign-out / home switch) increments homeGeneration and wipes the prior home's cache.
    activeKey = null
    win.push({ type: "snapshot.clear" })
    await vi.waitFor(() => expect(mem.map.has("home-switch")).toBe(false))
  })

  it("never persists sensitive transient core.live streaming text", async () => {
    const brain = await createBrain()
    const mem = createMemoryStorage()
    const key = "home-live"

    const win = attachWindow(brain, { storage: mem.storage, keyOf: () => key, debounceMs: 10 })
    await win.connect()
    let threadId = ""
    let runId = ""
    brain.core.change((work) => {
      const thread = work.createThread({ title: "Live stream" })
      threadId = thread.id
      const run = work.startRun(thread.id, { text: "Draft my secret" })
      runId = run.id
      work.moveRun(run.id, "running")
    })
    await new Promise((done) => setTimeout(done, 40))
    const leave = win.source.open(threadId)
    await vi.waitFor(() => expect(win.source.entries(threadId)).toBeDefined())
    win.push({ type: "core.live", log: threadId, run: runId, text: "SUPER_SECRET_LIVE_TOKEN_XYZ", from: 0 })
    await new Promise((done) => setTimeout(done, 150))
    await win.cache.flush()
    leave()

    const serialized = JSON.stringify(mem.map.get(key))
    expect(serialized).not.toContain("SUPER_SECRET_LIVE_TOKEN_XYZ")
  })
})
