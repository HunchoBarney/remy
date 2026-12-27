import { afterEach, describe, expect, it, vi } from "vitest"
import { RemyClient } from "@/bridge/client"
import { Words } from "@/bridge/words"
import { sendDraft } from "@/lib/draft"
import { lineAt } from "@/lib/line"
import { clearSnapshot, homeKey } from "@/bridge/snapshot"
import type { Inbound, Outbound } from "@/bridge/types"
import type { CoreInbound, Issue } from "../../../../../brain/src/core-contract"
import { firstLine } from "../../../../../brain/src/core/line"
import { CORE, CoreSource } from "./core"
import { CONTACTS, DELETE, PLAN, REMINDERS, TELL } from "./features"
import { createIndexedDbStorage, WORK_CACHE_STORE, WorkLocalCache } from "./local-cache"
import type { Command } from "./model"
import { OUTBOX_STORE, type OutboxEntry } from "./outbox"
import { OFFLINE } from "./refused"
import { WorkStore } from "./store"

type Change = Extract<CoreInbound, { type: "core.change" }>

function database() {
  const stores = new Map<string, Map<string, unknown>>([[WORK_CACHE_STORE, new Map()]])
  const delayed = new Map<string, Promise<void>>()
  const delay = (name: string, mode: IDBTransactionMode) => {
    let release!: () => void
    delayed.set(`${name}:${mode}`, new Promise(resolve => { release = resolve }))
    return release
  }
  let version = 1
  const db = {
    objectStoreNames: { contains: (name: string) => stores.has(name) },
    createObjectStore: (name: string) => stores.set(name, new Map()),
    transaction(name: string, mode: IDBTransactionMode) {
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
      const wait = delayed.get(`${name}:${mode}`)
      if (wait) {
        delayed.delete(`${name}:${mode}`)
        void wait.then(() => tx.oncomplete())
      } else queueMicrotask(() => queueMicrotask(() => tx.oncomplete()))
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
  return { factory, pending, stores, delayRead: (name: string) => delay(name, "readonly"), delayWrite: (name: string) => delay(name, "readwrite") }
}

const stops: (() => void)[] = []
afterEach(() => {
  stops.splice(0).forEach(stop => stop())
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function open(db: ReturnType<typeof database> | null, keyOf: () => string | null = () => "a", beforeWork: Inbound[] = []) {
  const listeners = new Set<(message: Inbound) => void>()
  const push = (message: unknown) => listeners.forEach(listener => listener(message as Inbound))
  const changes: Change[] = []
  const owners: (string | null | undefined)[] = []
  const openOwners: (string | null | undefined)[] = []
  const queries: string[] = []
  let issue: Issue = {
    id: "REM-1", revision: 1, title: "Original", state: "todo", priority: "none", ready: true,
    created_at: 1, updated_at: 1, body_at: 1, excerpt: "", labels: [], blocked_by: [], links: [],
  }
  const revise = (patch: Partial<Issue>) => {
    issue = { ...issue, ...patch, revision: issue.revision + 1 }
    push({ type: "core.changed", revision: issue.revision, events: [], changes: [{ kind: "issue", object: issue }] })
  }
  const accept = (message: Change) => {
    if (message.command.op === "issue.update") {
      const { body, ...set } = message.command.set
      issue = { ...issue, ...set, revision: issue.revision + 1 } as Issue
      if (typeof body === "string") issue = { ...issue, body_at: issue.revision, body_revision: issue.revision, excerpt: firstLine(body, 200) }
    }
    push({ type: "core", id: message.id, revision: issue.revision, changes: [{ kind: "issue", object: issue }] })
  }
  const mac = { send: accept, reply: push }
  const bridge = {
    subscribe: (listener: (message: Inbound) => void) => { listeners.add(listener); return () => listeners.delete(listener) },
    send(raw: Outbound, owner?: string | null) {
      const message = raw as unknown as CoreInbound
      if (message.type === "core.change") {
        owners.push(owner)
        changes.push(message)
        mac.send(message)
      }
      if (message.type !== "core.get") return
      if (message.query.op === "open") openOwners.push(owner)
      queries.push(message.query.op)
      const rows = message.query.op === "open" || message.query.op === "read" ? [{ kind: "issue", object: issue }] : []
      queueMicrotask(() => mac.reply({ type: "core", id: message.id, revision: issue.revision, changes: rows }))
    },
  }
  const client = new RemyClient(bridge)
  client.start()
  beforeWork.forEach(push)
  const cache = new WorkLocalCache({ storage: createIndexedDbStorage(db?.factory ?? null), keyOf, debounceMs: 60_000 })
  const source = new CoreSource(bridge, client, cache)
  const stop = source.start()
  const error = vi.fn()
  const words = new Words()
  const store = new WorkStore(source, error, undefined, () => words)
  const close = () => { stop(); client.dispose() }
  stops.push(close)
  const online = (types = [CORE]) => {
    push({ type: "connection", state: "online" })
    push({ type: "features", types })
  }
  const connect = async (types = [CORE]) => {
    online(types)
    await vi.waitFor(() => expect(store.read().issues).toHaveLength(1))
  }
  const drop = () => push({ type: "connection", state: "offline" })
  const change = (title: string) => store.run({ type: "issue.update", issue: issue.id, patch: { title } })
  const shop = () => {
    const row = { revision: 2, created_at: 1, updated_at: 2 }
    push({ type: "core.changed", revision: 2, events: [], changes: [
      { kind: "thread", object: { ...row, id: "thr_1", title: "Shelves", agent: "remy", state: "done", active: 0, last_at: 2 } },
      { kind: "project", object: { ...row, id: "p", name: "Shop", prefix: "SHOP", folders: [], repos: [] } },
    ] })
  }
  return { cache, mac, source, store, words, online, connect, drop, change, close, accept, revise, push, error, changes, queries, shop, owners, openOwners }
}

describe("Work connection", () => {
  const offer: Inbound = { type: "features", types: [CORE] }
  const online: Inbound = { type: "connection", state: "online" }
  const connecting: Inbound = { type: "connection", state: "connecting" }

  it.each([0, 1, 2])("opens once when Work starts %i frames into the Mac handshake", async count => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const frames = [offer, online]
    const h = open(database(), undefined, frames.slice(0, count))
    if (count < frames.length) {
      await vi.advanceTimersByTimeAsync(0)
      expect(h.queries).toEqual([])
    }
    frames.slice(count).forEach(h.push)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.store.read().loading).toBeFalsy()
    h.push(offer)
    h.push(online)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.queries.filter(op => op === "open")).toHaveLength(1)
  })

  it.each([
    { name: "a drop", frames: [offer, connecting] },
    { name: "online without a new offer", frames: [offer, connecting, online] },
    { name: "a home change", frames: [offer, { type: "snapshot.clear" }, { type: "home.key", key: "b" }] },
    { name: "an empty offer", frames: [offer, { type: "features", types: [] }] },
  ] satisfies { name: string; frames: Inbound[] }[])("does not reuse an offer after $name", async ({ frames }) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const h = open(database(), undefined, frames)
    h.push(online)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.queries).toEqual([])
    h.push(offer)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.queries.filter(op => op === "open")).toHaveLength(1)
  })

  const calendar = { id: "mac-a", app: "Calendar", at: 1, text: "Added a meeting", undoable: false }
  const reminder = { id: "mac-b", app: "Reminders", at: 2, text: "Added a reminder", undoable: false }

  async function openedHome(cache: boolean) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    vi.stubGlobal("window", { remyHomeKey: "a", webkit: { messageHandlers: { remy: {} } } })
    vi.stubGlobal("localStorage", { getItem: () => null, removeItem: vi.fn(), setItem: vi.fn() })
    const h = open(cache ? database() : null, homeKey)
    h.push(offer)
    h.push(online)
    await vi.advanceTimersByTimeAsync(0)
    h.shop()
    expect(h.store.read().threads).toMatchObject([{ title: "Shelves" }])
    h.push({ type: "activity", home: "a", item: calendar })
    expect(h.store.read().did).toMatchObject([{ id: calendar.id, text: calendar.text }])
    if (cache) await h.cache.flush()
    return h
  }

  function checkReceipts(h: Awaited<ReturnType<typeof openedHome>>) {
    expect(h.store.read().did).toEqual([])
    h.push({ type: "activity", home: "b", item: reminder })
    expect(h.store.read().did.map(row => row.id)).toEqual([reminder.id])
    h.push({ type: "activity", home: "a", items: [calendar] })
    h.push({ type: "activity", home: "a", item: calendar })
    h.push({ type: "activity", items: [calendar] })
    expect(h.store.read().did).toMatchObject([{ id: reminder.id, text: reminder.text }])
    h.push({ type: "activity", home: "b", items: [] })
    expect(h.store.read().did).toEqual([])
  }

  it("keeps local receipts on a same-key reconnect and accepts the current replay", async () => {
    const h = await openedHome(true)
    h.drop()
    h.push({ type: "home.key", key: "a" })
    h.push(offer)
    h.push(online)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.store.read().did.map(row => row.id)).toEqual([calendar.id])
    h.push({ type: "activity", home: "a", items: [reminder, calendar] })
    expect(h.store.read().did.map(row => row.id)).toEqual([reminder.id, calendar.id])
  })

  it.each([
    { name: "a live replacement", cache: true, key: "b", types: [CORE] },
    { name: "a live replacement without storage", cache: false, key: "b", types: [CORE] },
    { name: "an empty offer", cache: true, key: "b", types: [] },
    { name: "a revoked Core offer", cache: true, key: "b", types: ["other"] },
    { name: "sign-out followed by the same key", cache: true, key: "a", types: null },
  ])("retires the old owner across a native purge with $name", async ({ cache, key, types }) => {
    const h = await openedHome(cache)
    h.push({ type: "snapshot.clear" })
    h.push({ type: "home.key", key })
    if (types) h.push({ type: "features", types })
    h.push(online)
    h.push({ type: "settings", settings: { hotkey: "", apps: [], epoch: "same", account_key: "account" } })
    await vi.advanceTimersByTimeAsync(0)
    expect(h.store.read().threads).toEqual([])
    if (types?.includes(CORE)) {
      checkReceipts(h)
      expect(h.openOwners).toEqual(["a", "b"])
      expect(h.store.read().loading).toBeFalsy()
      expect(h.store.read().issues).toHaveLength(1)
    } else {
      expect(h.openOwners).toEqual(["a"])
    }
  })

  it.each([
    { name: "a direct key rotation", cache: true, reset: null },
    { name: "a rotation without storage", cache: false, reset: null },
    { name: "a disconnect", cache: true, reset: { type: "connection", state: "offline" } },
    { name: "sign-out", cache: true, reset: { type: "snapshot.clear" } },
  ] satisfies { name: string; cache: boolean; reset: Inbound | null }[])("requires a current socket offer across $name", async ({ cache, reset }) => {
    const h = await openedHome(cache)
    if (reset) h.push(reset)
    h.push({ type: "home.key", key: "b" })
    h.push({ type: "settings", settings: { hotkey: "", apps: [], epoch: "same", account_key: "account" } })
    if (reset) {
      h.push(online)
      await vi.advanceTimersByTimeAsync(0)
      expect(h.openOwners).toEqual(["a"])
      h.push(offer)
    }
    await vi.advanceTimersByTimeAsync(0)
    expect(h.openOwners).toEqual(["a", "b"])
    checkReceipts(h)
    expect(h.store.read().threads).toEqual([])
    expect(h.store.read().issues).toHaveLength(1)
    expect(h.store.read().loading).toBeFalsy()
  })

  it("waits for fresh features after a drop and catches up just once", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const h = open(database(), undefined, [offer])
    h.push(online)
    await vi.advanceTimersByTimeAsync(0)
    h.drop()
    h.push(online)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.queries).not.toContain("sync")
    h.push(connecting)
    h.push(offer)
    h.push(online)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.queries.filter(op => op === "open" || op === "sync")).toEqual(["open", "sync"])
  })
})

describe("Home mutation outbox", () => {
  async function savedEdit() {
    const db = database(), first = open(db)
    await first.connect()
    first.drop()
    await first.change("First")
    first.close()
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    return db
  }

  it("replays in order when the Mac sends fresh features before online, but never on online alone", async () => {
    const db = database(), h = open(db)
    await h.connect()
    h.drop()
    await h.change("One")
    await h.change("Two")
    const ops = db.pending().map(entry => entry.op)
    expect(ops).toHaveLength(2)
    h.push({ type: "connection", state: "online" })
    await new Promise(done => setTimeout(done))
    expect(h.changes).toEqual([])
    h.drop()
    h.push({ type: "features", types: [CORE] })
    h.push({ type: "connection", state: "online" })
    await vi.waitFor(() => expect(db.pending()).toEqual([]))
    expect(h.changes).toMatchObject(ops)
    expect(h.owners).toEqual(["a", "a"])
    expect(h.store.read().issues[0].title).toBe("Two")
  })

  it("leaves an unfinished offline save behind even when both homes have the same issue id", async () => {
    vi.stubGlobal("window", { remyHomeKey: "a", webkit: { messageHandlers: { remy: {} } } })
    vi.stubGlobal("localStorage", { getItem: () => null, removeItem: vi.fn(), setItem: vi.fn() })
    const db = database(), h = open(db, homeKey)
    await h.connect()
    h.drop()
    const release = db.delayWrite(OUTBOX_STORE)
    const edit = h.change("Only A")
    await vi.waitFor(() => expect(db.pending("a")).toHaveLength(1))
    expect(h.store.read().issues[0].title).toBe("Only A")
    h.push({ type: "snapshot.clear" })
    expect(homeKey()).toBeNull()
    h.push({ type: "home.key", key: "b" })
    expect(homeKey()).toBe("b")
    await h.connect()
    expect(h.store.read().issues[0].title).toBe("Original")
    release()
    expect(await edit).toBeUndefined()
    expect(h.changes).toEqual([])
    expect(db.pending("a")).toEqual([])
    expect(db.pending("b")).toEqual([])
    await h.change("Only B")
    expect(h.owners).toEqual(["b"])
    expect(h.changes).toMatchObject([{ command: { set: { title: "Only B" } } }])
  })

  it("does not fold a just-answered list into the next home's cached rows", async () => {
    let key = "b"
    const db = database(), first = open(db, () => key)
    await first.connect()
    await first.cache.flush()
    first.close()
    key = "a"
    const h = open(db, () => key)
    await h.connect()
    h.mac.reply = reply => {
      h.push({ ...reply as object, changes: [{ kind: "thread", object: {
        id: "thr_old", revision: 2, created_at: 1, updated_at: 2, title: "Only A", agent: "remy", state: "done", active: 0, last_at: 2,
      } }] })
      h.drop()
      key = "b"
      h.push({ type: "home.key", key })
    }
    await h.source.find("Only A")
    await vi.waitFor(() => expect(h.store.read().issues).toHaveLength(1))
    expect(h.store.read().threads).toEqual([])
    await h.cache.flush()
    expect(JSON.stringify(await h.cache.read())).not.toContain("Only A")
  })

  it("does not queue an old description against an import while its new body is loading", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const h = open(database())
    h.online()
    await vi.advanceTimersByTimeAsync(0)
    h.source.open("REM-1")
    await vi.advanceTimersByTimeAsync(0)
    let old: unknown
    h.mac.reply = reply => { old = reply }
    const write = h.store.run({ type: "issue.update", issue: "REM-1", patch: { body: "Old edit" }, was: { body: "" } })
    await vi.advanceTimersByTimeAsync(0)
    expect(old).toMatchObject({ revision: 1 })
    const row = (old as { changes: { object: Issue }[] }).changes[0].object
    const replacement = { ...row, revision: 3, body_at: 3, source: { app: "tracker", id: "1" }, title: "Replacement" }
    h.mac.reply = reply => {
      if ((reply as { changes: unknown[] }).changes.length) return
      h.push({ ...reply as object, revision: 3, changes: [{ kind: "issue", object: replacement }] })
    }
    h.source.reload()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.source.read().issues[0].title).toBe("Replacement")
    h.push({ ...old as object, body: "" })
    await vi.advanceTimersByTimeAsync(0)
    expect(await write).toBeUndefined()
    expect(h.changes).toEqual([])
    expect(h.store.read().pendingCount).toBeFalsy()
    expect(h.error).toHaveBeenCalledWith("That issue changed. Check it and try again.")
  })

  it("ignores an issue read completed just before switching to a cached profile", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    let key = "b"
    const db = database(), first = open(db, () => key)
    first.online()
    await vi.advanceTimersByTimeAsync(0)
    await first.cache.flush()
    first.close()
    key = "a"
    const h = open(db, () => key)
    h.online()
    await vi.advanceTimersByTimeAsync(0)
    h.mac.reply = reply => {
      const frame = reply as { changes: { object: Issue }[] }
      const row = { ...frame.changes[0].object, revision: 9, title: "First profile" }
      h.push({ ...frame, changes: [{ kind: "issue", object: row }], body: "First description" })
      h.drop()
      key = "b"
      h.push({ type: "home.key", key })
    }
    expect(await h.store.run({ type: "issue.update", issue: "REM-1", patch: { title: "Edited" }, was: { title: "Original" } })).toBeUndefined()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.store.read().issues).toMatchObject([{ title: "Original" }])
    expect(JSON.stringify(h.store.read().issues)).not.toContain("First description")
    expect(h.changes).toEqual([])
  })

  it("keeps a comment pending and refuses Start until its queued issue edit is acknowledged", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const db = database(), release = db.delayRead(OUTBOX_STORE)
    const h = open(db)
    h.online()
    await vi.advanceTimersByTimeAsync(0)
    const start: Command = { type: "thread.start", issue: "REM-1", text: "Begin", agent: "remy" }
    h.words.set("issue:REM-1:title", { text: "Saved first", was: "Original" })
    const comment = lineAt(h.words, "comment:REM-1")
    comment.write("After the save")
    expect(await h.store.run(start)).toBeUndefined()
    expect(comment.read()).toBe("After the save")
    expect(h.changes).toEqual([])
    expect(db.pending()).toHaveLength(1)
    h.mac.send = () => {}
    release()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(h.changes).toMatchObject([{ command: { op: "issue.update" } }])
    expect(await h.store.run(start)).toBeUndefined()
    expect(comment.read()).toBe("After the save")
    expect(h.changes).toHaveLength(1)
    h.mac.send = h.accept
    h.accept(h.changes[0])
    await vi.advanceTimersByTimeAsync(0)
    expect(db.pending()).toEqual([])
    await h.store.run(start)
    expect(h.changes.map(({ command }) => command.op)).toEqual(["issue.update", "issue.comment", "thread.create"])
    expect(comment.read()).toBe("")
  })

  it("ignores a completed earlier page after the Work copy changes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    let key = "a"
    const h = open(database(), () => key)
    h.online()
    await vi.advanceTimersByTimeAsync(0)
    const log = "thr_example"
    const event = (seq: number) => ({ log, seq, at: seq, body: { type: "message", from: "me", text: "Line " + seq } })
    h.mac.reply = frame => h.push({ ...frame as object, changes: [], events: [event(2)], more: true })
    h.source.open(log)
    await vi.advanceTimersByTimeAsync(0)
    const earlier = h.source.earlier(log)!
    let finish!: () => void
    h.mac.reply = frame => { finish = () => h.push({ ...frame as object, events: [event(1)] }) }
    const page = earlier()
    await vi.advanceTimersByTimeAsync(0)
    const touched = vi.spyOn(h.cache, "touchLog")
    finish()
    h.drop()
    key = "b"
    h.push({ type: "home.key", key })
    await page
    expect(touched).not.toHaveBeenCalled()
    expect(h.source.entries(log)).toBeUndefined()
    await earlier()
    expect(h.queries.filter(op => op === "events")).toHaveLength(1)
  })

  it("loads a replacement outbox after a local clear without waiting for another connection", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const db = database(), h = open(db)
    h.online()
    await vi.advanceTimersByTimeAsync(0)
    const release = db.delayRead(OUTBOX_STORE)
    clearSnapshot()
    await vi.advanceTimersByTimeAsync(0)
    const start: Command = { type: "thread.start", issue: "REM-1", agent: "remy", text: "Begin" }
    const comment: Command = { type: "issue.comment", issue: "REM-1", text: "Note" }
    expect(await h.store.run(comment)).toBeUndefined()
    expect(await h.store.run(start)).toBeUndefined()
    expect(h.changes).toEqual([])
    release()
    await vi.advanceTimersByTimeAsync(0)
    await h.store.run(comment)
    await h.store.run(start)
    expect(h.changes.map(({ command }) => command.op)).toEqual(["issue.comment", "thread.create"])
  })

  it("opens after the cache deadline without losing the queued edit or restoring old rows", async () => {
    const db = await savedEdit(), release = db.delayRead(WORK_CACHE_STORE)
    const [{ op }] = db.pending()
    const h = open(db)
    h.online()
    await vi.advanceTimersByTimeAsync(999)
    expect(h.queries).toEqual([])
    expect(h.store.read().pendingCount).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(h.queries[0]).toBe("open")
    await vi.waitFor(() => expect(db.pending()).toEqual([]))
    release()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.changes).toMatchObject([op])
    expect(h.store.read()).toMatchObject({ issues: [{ title: "First" }], syncing: false })
  })

  it("opens before the outbox finishes and replays its late edit once on the current connection", async () => {
    const db = await savedEdit(), release = db.delayRead(OUTBOX_STORE)
    const [{ op }] = db.pending()
    db.stores.get(WORK_CACHE_STORE)!.clear()
    const h = open(db)
    h.online()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.queries[0]).toBe("open")
    expect(h.store.read()).toMatchObject({ issues: [{ title: "Original" }], syncing: false })
    h.drop()
    h.online()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(h.queries).toContain("sync")
    expect(h.changes).toEqual([])
    expect(db.pending()).toHaveLength(1)
    release()
    await vi.waitFor(() => expect(db.pending()).toEqual([]))
    expect(h.changes).toMatchObject([op])
    expect(h.store.read()).toMatchObject({ issues: [{ title: "First" }], pendingCount: 0 })
  })

  it("syncs from cache while the outbox is reading and appends new edits behind older ones", async () => {
    const db = await savedEdit(), release = db.delayRead(OUTBOX_STORE)
    const h = open(db)
    h.online()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(h.queries[0]).toBe("sync")
    await h.change("Second")
    expect(h.changes).toEqual([])
    const ops = db.pending().map(entry => entry.op)
    expect(ops).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(2_000)
    await vi.waitFor(() => expect(db.pending()).toEqual([]))
    const titles: string[] = []
    const off = h.store.subscribe(() => titles.push(h.store.read().issues[0].title))
    release()
    await vi.advanceTimersByTimeAsync(0)
    off()
    expect(titles).not.toContain("First")
    expect(h.changes).toMatchObject(ops)
    expect(h.store.read()).toMatchObject({ issues: [{ title: "Second" }], pendingCount: 0 })
  })

  it("keeps an unpin behind a pin still saving when the initial read returns empty", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const db = database(), read = db.delayRead(OUTBOX_STORE), commit = db.delayWrite(OUTBOX_STORE)
    const h = open(db)
    h.online()
    await vi.advanceTimersByTimeAsync(0)
    h.shop()
    const set = (pinned: boolean) => h.store.run({ type: "thread.set", thread: "thr_1", pinned })
    const pin = set(true)
    await vi.advanceTimersByTimeAsync(0)
    read()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.store.read().pendingCount).toBe(0)
    const unpin = set(false)
    expect(h.changes).toEqual([])
    commit()
    expect(await Promise.all([pin, unpin])).toEqual([{}, {}])
    await vi.advanceTimersByTimeAsync(2_000)
    await vi.waitFor(() => expect(db.pending()).toEqual([]))
    expect(h.changes).toMatchObject([
      { command: { op: "thread.update", thread: "thr_1", set: { pinned: true } } },
      { command: { op: "thread.update", thread: "thr_1", set: { pinned: null } } },
    ])
  })

  it("allows live sends again after a failed append to an empty outbox", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const db = database(), release = db.delayRead(OUTBOX_STORE)
    const h = open(db)
    h.online()
    await vi.advanceTimersByTimeAsync(0)
    vi.spyOn(h.cache.outbox!, "update").mockRejectedValueOnce(new Error("Write failed"))
    expect(await h.change("Not saved")).toBeUndefined()
    release()
    await vi.advanceTimersByTimeAsync(0)
    await h.change("Live")
    expect(h.changes).toMatchObject([{ command: { set: { title: "Live" } } }])
    expect(db.pending()).toEqual([])
  })

  it("ignores a late outbox after sign-out and a new home opening", async () => {
    const db = await savedEdit(), release = db.delayRead(OUTBOX_STORE)
    let key: string | null = "a"
    const h = open(db, () => key)
    h.online()
    await vi.advanceTimersByTimeAsync(0)
    key = null
    h.push({ type: "snapshot.clear" })
    key = "b"
    h.push({ type: "home.key", key })
    h.online()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.queries).toContain("open")
    release()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(h.changes).toEqual([])
    expect(db.pending()).toEqual([])
    expect(h.store.read()).toMatchObject({ issues: [{ title: "Original" }], pendingCount: 0 })
  })

  it("keeps online edits available when the browser denies access to IndexedDB", async () => {
    const db = database()
    db.factory.open = () => { throw new DOMException("Access denied", "SecurityError") }
    const h = open(db)
    await h.connect()
    await h.change("Live")
    expect(h.changes).toHaveLength(1)
    expect(h.store.read().issues[0].title).toBe("Live")
  })

  it("does not treat an aborted read as an empty queue and retries on reconnect", async () => {
    const db = await savedEdit(), [{ op }] = db.pending()
    const openDb = db.factory.open
    db.factory.open = () => { throw new DOMException("Interrupted", "AbortError") }
    const h = open(db)
    h.online()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.store.read().syncing).toBe(false)
    expect(await h.change("Second")).toBeUndefined()
    expect(h.changes).toEqual([])
    expect(db.pending()).toHaveLength(1)
    h.drop()
    db.factory.open = openDb
    h.online()
    await vi.waitFor(() => expect(db.pending()).toEqual([]))
    expect(h.changes).toMatchObject([op])
  })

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

  it.each([
    ["instructions", "refused"], ["instructions", "refused on replay"], ["instructions", "accepted"], ["instructions", "accepted on replay"],
    ["issue", "refused"], ["issue", "refused on replay"], ["issue", "accepted"], ["issue", "accepted on replay"],
    ["issue", "replaced title on replay"], ["issue", "priority on replay"], ["issue", "replaced assignee on replay"],
    ["issue", "replaced body same clock on replay"], ["issue", "replaced body same preview on replay"], ["issue", "priority after body on replay"],
    ["issue", "accepted body"], ["issue", "accepted body on replay"], ["issue", "replaced body on replay"],
    ["instructions", "replaced instructions on replay"],
    ["other", "refused on replay"],
  ])("starts once with both edits or not at all: %s %s", async (first, outcome) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const db = database(), h = open(db)
    h.online()
    await vi.advanceTimersByTimeAsync(0)
    const bot = { id: "bot", name: "Scout", kind: "bot", instructions: "Original", avatar: 1, tools: [], connections: [], revision: 2, created_at: 1, updated_at: 2 }
    h.push({ type: "core.changed", revision: 2, events: [], changes: [{ kind: "agent", object: bot }] })
    h.mac.send = () => {}
    const saving = h.store.run({ type: "agent.update", agent: bot.id, patch: { instructions: "Ask first" } })
    sendDraft(h.words, "bot:bot:instructions", { text: "Ask first", was: bot.instructions }, saving.then(Boolean))
    const body = outcome.includes("body") ? "x".repeat(199) + "…\nOnly this task" : undefined
    const editing = h.store.run({ type: "issue.update", issue: "REM-1", patch: { title: "Edited", ...(body && { body }) }, was: { title: "Original", ...(body && { body: "" }) } })
    sendDraft(h.words, "issue:REM-1:title", { text: "Edited", was: "Original" }, editing.then(Boolean))
    await vi.advanceTimersByTimeAsync(0)
    expect(h.changes.map(m => m.command.op)).toEqual(["agent.update", "issue.update"])
    const [instructions, issue] = h.changes
    const start: Command = { type: "issue.update", issue: "REM-1", patch: { assignee: bot.id, state: "doing" } }
    const sent = h.store.run(start)
    expect(h.store.run({ ...start })).toBe(sent)
    const accept = (change: Change) => {
      if (change.command.op === "issue.update") h.accept(change)
      else h.push({ type: "core", id: change.id, revision: 3, changes: [{ kind: "agent", object: { ...bot, revision: 3, instructions: "Ask first" } }] })
    }
    const refused = outcome.startsWith("refused"), replay = outcome.endsWith("on replay")
    if (first === "other") void h.store.run({ type: "thread.set", thread: "thr_1", pinned: true })
    const edit = first === "other" ? h.changes[2] : first === "issue" ? issue : instructions
    let attempt = edit
    if (replay) {
      h.push({ type: "error", id: edit.id, error: "offline" })
      await vi.advanceTimersByTimeAsync(0)
      expect(db.pending()).toMatchObject([{ id: edit.key }])
      await vi.advanceTimersByTimeAsync(2_000)
      attempt = h.changes.at(-1)!
      expect(attempt.key).toBe(edit.key)
      expect(attempt.id).not.toBe(edit.id)
    }
    if (refused) h.push({ type: "error", id: attempt.id, code: "refused", error: "No" })
    else accept(attempt)
    await vi.advanceTimersByTimeAsync(0)
    expect(db.pending()).toEqual([])
    expect(h.changes).toHaveLength((first === "other" ? 3 : 2) + Number(replay))
    if (outcome.startsWith("replaced title")) h.revise({ title: "Different task" })
    if (outcome.startsWith("priority")) h.revise({ priority: "high" })
    if (outcome.startsWith("replaced assignee")) h.revise({ assignee: "me" })
    if (outcome.startsWith("replaced body")) {
      const excerpt = outcome.includes("same clock") ? "Different task" : firstLine(body!, 200)
      if (outcome.includes("same preview")) h.revise({ body_at: 2, body_revision: 3, excerpt })
      else if (outcome.includes("same clock")) h.revise({ body_at: 2, excerpt })
      else h.revise({ body_at: 3 })
      expect(h.store.read().issues[0]).toMatchObject({ body: excerpt, partial: true })
    }
    if (outcome.startsWith("replaced instructions")) h.push({ type: "core.changed", revision: 4, events: [], changes: [{ kind: "agent", object: { ...bot, revision: 4, instructions: "Do something else" } }] })
    h.mac.send = h.accept
    if (first !== "issue") accept(issue)
    if (first !== "instructions") accept(instructions)
    const result = await sent
    const starts = h.changes.filter(m => m.command.op === "thread.create")
    if (outcome.startsWith("replaced")) {
      expect(result).toBeUndefined()
      expect(starts).toEqual([])
      expect(h.error).toHaveBeenCalledWith(expect.stringMatching(/^Nothing started/))
    } else if (refused && first !== "other") {
      expect(result).toBeUndefined()
      expect(starts).toEqual([])
      expect(h.changes.filter(m => m.command.op === "issue.update")).toEqual(first === "issue" && replay ? [issue, attempt] : [issue])
      expect(h.store.read().issues[0]).toMatchObject({ title: first === "issue" ? "Original" : "Edited", state: "todo" })
      expect(h.error).toHaveBeenCalledWith(expect.stringMatching(/^Nothing started/))
    } else {
      expect(result).toBeDefined()
      expect(starts).toMatchObject([{ command: { agent: bot.id, issue: "REM-1" } }])
      expect(h.store.read().issues[0].title).toBe("Edited")
      expect(h.store.read().agents.find(a => a.id === bot.id)?.instructions).toBe("Ask first")
      expect(h.error).not.toHaveBeenCalled()
    }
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
    const key = crypto.randomUUID()
    const ids = vi.spyOn(crypto, "randomUUID").mockReturnValueOnce(key).mockReturnValueOnce(key)
    try {
      await h.change("Edited")
      await h.change("Edited")
    } finally { ids.mockRestore() }
    expect(await h.store.run({ type: "stop" })).toEqual({ unreached: true })
    expect(db.pending()).toMatchObject([{ id: key }])
    expect(h.store.read().issues[0].title).toBe("Edited")
  })

  it("keeps offline composer submissions unsent until manually submitted again", async () => {
    const db = database(), h = open(db)
    await h.connect([CORE, PLAN, TELL])
    h.drop()
    const drafts: Command[] = [
      { type: "issue.create", title: "Water the ferns" },
      { type: "issue.comment", issue: "REM-1", text: "The washer is worn" },
      { type: "thread.start", agent: "remy", text: "Plan the offsite" },
      { type: "thread.say", thread: "thr_1", text: "Use the garden" },
      { type: "plan.create", key: "plan", project: "p", goal: "Repair the tap" },
      { type: "tell", key: "tell", project: "p", runs: ["run_1"], text: "Check the valve" },
    ]
    for (const draft of drafts) {
      expect(await h.store.run(draft)).toBeUndefined()
      expect(h.store.failure(draft)).toBe("unsent")
      expect(h.error).toHaveBeenLastCalledWith(OFFLINE)
    }
    expect(db.pending()).toEqual([])
    expect(h.store.read().issues[0].comments).toBeUndefined()
    await h.connect([CORE, PLAN, TELL])
    await vi.waitFor(() => expect(h.store.read().syncing).toBe(false))
    expect(h.changes).toEqual([])
    expect(await h.store.run(drafts[1])).toEqual({})
    expect(h.changes).toMatchObject([{ command: { op: "issue.comment", text: "The washer is worn" } }])
  })

  it("does not turn a failed live submission into a queued edit", async () => {
    const db = database(), h = open(db)
    await h.connect()
    h.mac.send = ({ id }) => h.push({ type: "error", id, error: "offline" })
    expect(await h.store.run({ type: "thread.say", thread: "thr_1", text: "Draft" })).toBeUndefined()
    expect(db.pending()).toEqual([])
    h.drop()
    await h.connect()
    await vi.waitFor(() => expect(h.store.read().syncing).toBe(false))
    expect(h.changes).toHaveLength(1)
  })

  it("restores edits, toggles, archives and contact undo on a cold start, then replays only those edits", async () => {
    const db = database(), first = open(db)
    const features = [CORE, CONTACTS, DELETE]
    await first.connect(features)
    const row = { revision: 2, created_at: 1, updated_at: 2 }
    const thread = { ...row, agent: "remy", state: "done", active: 0, last_at: 2 }
    first.push({ type: "core.changed", revision: 2, events: [], changes: [
      { kind: "thread", object: { ...thread, id: "thr_1", title: "Before" } },
      { kind: "thread", object: { ...thread, id: "thr_2", title: "Put away" } },
      { kind: "project", object: { ...row, id: "p", name: "One", prefix: "ONE", folders: [], repos: [] } },
      { kind: "contact", object: { ...row, id: "con_1", name: "Lee", emails: [], phones: [] } },
    ] })
    first.drop()
    await first.store.run({ type: "issue.update", issue: "REM-1", patch: { state: "done", priority: 3 } })
    await first.store.run({ type: "thread.set", thread: "thr_1", pinned: true })
    await first.store.run({ type: "thread.archive", threads: ["thr_2"], away: true })
    await first.store.run({ type: "project.repo", project: "p", repo: "team/garden" })
    await first.store.run({ type: "contact.update", contact: "con_1", set: { title: "Dentist" }, was: {} })
    await first.store.run({ type: "contact.restore", contact: "con_2", was: { name: "Jordan" } })
    expect(first.error).not.toHaveBeenCalled()
    const ops = db.pending().map(entry => entry.op)
    expect(ops.map(op => op.command.op)).toEqual([
      "issue.update", "thread.update", "thread.update", "project.update", "contact.update", "contact.restore",
    ])
    first.close()
    const second = open(db)
    await vi.waitFor(() => expect(second.store.read()).toMatchObject({
      issues: [{ state: "done", priority: 3 }], threads: [{ title: "Before", pinned: true }],
      projects: [{ name: "One", repo: "team/garden" }], contacts: [{ name: "Lee", title: "Dentist" }, { name: "Jordan" }], pendingCount: 6,
    }))
    await second.connect(features)
    await vi.waitFor(() => expect(db.pending()).toEqual([]))
    expect(second.changes).toMatchObject(ops)
  })

  it("rejects rename and delete offline, even when a chat's undo window began online", async () => {
    const db = database(), h = open(db)
    const features = [CORE, DELETE, CONTACTS, PLAN]
    await h.connect(features)
    h.shop()
    let finish!: (undone: boolean) => void
    const undone = new Promise<boolean>(resolve => { finish = resolve })
    const deleting = h.store.run({ type: "thread.delete", thread: "thr_1", undone })
    expect(h.store.read().threads).toEqual([])
    h.drop()
    finish(false)
    expect(await deleting).toBeUndefined()
    expect(h.error).toHaveBeenLastCalledWith(OFFLINE)
    expect(h.store.read().threads).toMatchObject([{ title: "Shelves" }])
    const liveOnly: Command[] = [
      { type: "thread.rename", thread: "thr_1", was: "Shelves", title: "Aisles" },
      { type: "project.rename", project: "p", was: "Shop", name: "Store" },
      { type: "plan.rename", plan: "pln_1", was: "Before", title: "After" },
      { type: "thread.delete", thread: "thr_1" },
      { type: "issue.delete", issue: "REM-1" },
      { type: "plan.delete", plan: "pln_1" },
      { type: "project.delete", project: "p" },
      { type: "contact.delete", contact: "con_1" },
      { type: "agent.delete", agent: "bot" },
    ]
    for (const command of liveOnly) {
      expect(await h.store.run(command)).toBeUndefined()
      expect(h.store.failure(command)).toBe("unsent")
      expect(h.error).toHaveBeenLastCalledWith(OFFLINE)
    }
    expect(db.pending()).toEqual([])
    await h.connect(features)
    await vi.waitFor(() => expect(h.store.read().syncing).toBe(false))
    expect(h.changes).toEqual([])
    expect(h.store.read()).toMatchObject({ threads: [{ title: "Shelves" }], projects: [{ name: "Shop" }], issues: [{ title: "Original" }] })
  })

  it("never queues a rename on transport failure even though it shares an update operation with edits", async () => {
    const db = database(), h = open(db)
    await h.connect()
    h.shop()
    h.mac.send = ({ id }) => h.push({ type: "error", id, error: "offline" })
    expect(await h.store.run({ type: "thread.rename", thread: "thr_1", was: "Shelves", title: "Aisles" })).toBeUndefined()
    expect(await h.store.run({ type: "project.rename", project: "p", was: "Shop", name: "Store" })).toBeUndefined()
    expect(await h.store.run({ type: "issue.delete", issue: "REM-1" })).toBeUndefined()
    expect(h.changes.map(c => c.command.op)).toEqual(["thread.update", "project.update", "issue.delete"])
    expect(db.pending()).toEqual([])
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
