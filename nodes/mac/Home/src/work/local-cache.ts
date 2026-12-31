import { clearing, homeKey } from "@/bridge/snapshot"
import type { CopySnapshot, CopySnapshotEntry, Log } from "./copy"
import { indexedOutbox, OUTBOX_STORE, type OutboxStorage } from "./outbox"

export const WORK_CACHE_DB = "remy.work.cache"
export const WORK_CACHE_STORE = "homes"
export const MAX_CACHED_LOGS = 12
export const MAX_CACHED_LOG_EVENTS = 200
export const WORK_CACHE_DEBOUNCE_MS = 250

export interface WorkCacheRecord {
  v: 1
  key: string
  lastRevision: number
  savedAt: number
  more?: boolean
  people?: boolean
  features?: string[]
  entries: CopySnapshotEntry[]
  logs: Record<string, Log>
  logOrder: string[]
}

export interface WorkCachePayload {
  lastRevision: number
  snapshot: CopySnapshot
  more?: boolean
  people?: boolean
  features?: string[]
}

/** Injectable async storage backend; defaults to IndexedDB with a graceful no-op fallback. */
export interface WorkCacheStorage {
  readonly available: boolean
  readonly outbox?: OutboxStorage
  get(key: string): Promise<WorkCacheRecord | null>
  put(key: string, record: WorkCacheRecord): Promise<void>
  delete(key: string): Promise<void>
  clear(): Promise<void>
}

export interface WorkLocalCacheOptions {
  storage?: WorkCacheStorage
  debounceMs?: number
  keyOf?: () => string | null
  maxLogs?: number
  maxLogEvents?: number
}

const NOOP_STORAGE: WorkCacheStorage = {
  available: false,
  get: async () => null,
  put: async () => undefined,
  delete: async () => undefined,
  clear: async () => undefined,
}

export function trimCachedLog(log: Log, maxEvents = MAX_CACHED_LOG_EVENTS): Log {
  if (log.events.length <= maxEvents) return { events: [...log.events], more: log.more }
  return { events: log.events.slice(-maxEvents), more: true }
}

function isValidRecord(value: unknown, expectedKey: string): value is WorkCacheRecord {
  if (!value || typeof value !== "object") return false
  const record = value as Partial<WorkCacheRecord>
  return (
    record.v === 1 &&
    record.key === expectedKey &&
    typeof record.lastRevision === "number" &&
    Number.isSafeInteger(record.lastRevision) &&
    record.lastRevision > 0 &&
    Array.isArray(record.entries) &&
    record.entries.every(entry => entry && typeof entry.kind === "string" && typeof entry.id === "string" &&
      Number.isSafeInteger(entry.revision) && (!entry.object || entry.object.id === entry.id)) &&
    Boolean(record.logs) &&
    typeof record.logs === "object"
  )
}

/** Opens the shared IndexedDB database for WorkStore, falling back cleanly when unavailable. */
export function createIndexedDbStorage(factory?: IDBFactory | null): WorkCacheStorage {
  let idb: IDBFactory | null
  try {
    idb = factory === undefined ? globalThis.indexedDB : factory
  } catch {
    return NOOP_STORAGE
  }
  if (!idb) return NOOP_STORAGE

  let opened: Promise<IDBDatabase> | undefined
  const openDb = () => (opened ??= new Promise<IDBDatabase>((resolve, reject) => {
    try {
      const request = idb.open(WORK_CACHE_DB, 2)
      request.onblocked = () => {
        request.onsuccess = () => request.result.close()
        reject(new Error("IndexedDB upgrade blocked"))
      }
      request.onupgradeneeded = () => {
        const db = request.result
        if (!db.objectStoreNames.contains(WORK_CACHE_STORE)) db.createObjectStore(WORK_CACHE_STORE)
        if (!db.objectStoreNames.contains(OUTBOX_STORE)) db.createObjectStore(OUTBOX_STORE)
      }
      request.onerror = () => reject(request.error ?? new Error("IndexedDB open failed"))
      request.onsuccess = () => {
        const db = request.result
        db.onversionchange = db.onclose = () => { db.close(); opened = undefined }
        resolve(db)
      }
    } catch (error) {
      reject(error)
    }
  }).catch((error) => {
    opened = undefined
    throw error
  }))

  const run = async <T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> => {
    try {
      const db = await openDb()
      return await new Promise<T | undefined>((resolve, reject) => {
        const tx = db.transaction(WORK_CACHE_STORE, mode)
        const req = work(tx.objectStore(WORK_CACHE_STORE))
        tx.oncomplete = () => resolve(req?.result)
        tx.onerror = tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction failed"))
      })
    } catch {
      return undefined
    }
  }

  return {
    available: true,
    outbox: indexedOutbox(openDb),
    get: async (key) => (await run<WorkCacheRecord>("readonly", (store) => store.get(key))) ?? null,
    put: async (key, record) => { await run("readwrite", (store) => store.put(record, key)) },
    delete: async (key) => { await run("readwrite", (store) => store.delete(key)) },
    clear: async () => { await run("readwrite", (store) => store.clear()) },
  }
}

/**
 * Local-first IndexedDB replica for core.v1 WorkStore, strictly scoped by homeKey().
 * Stores Copy's object map, lastRevision, and a bounded LRU of recently viewed thread logs
 * via debounced async writes so typing and live streaming never block the UI thread.
 */
export class WorkLocalCache {
  private readonly storage: WorkCacheStorage
  private readonly debounceMs: number
  private readonly keyOf: () => string | null
  private readonly maxLogs: number
  private readonly maxLogEvents: number
  private readonly recentLogs = new Map<string, Log>()
  private activeKey: string | null = null
  private timer?: ReturnType<typeof setTimeout>
  private pending?: { key: string; build: () => WorkCachePayload | null; epoch: number }
  private epoch = 0
  private queue: Promise<void> = Promise.resolve()

  constructor(options: WorkLocalCacheOptions = {}) {
    this.storage = options.storage ?? createIndexedDbStorage()
    this.debounceMs = options.debounceMs ?? WORK_CACHE_DEBOUNCE_MS
    this.keyOf = options.keyOf ?? homeKey
    this.maxLogs = options.maxLogs ?? MAX_CACHED_LOGS
    this.maxLogEvents = options.maxLogEvents ?? MAX_CACHED_LOG_EVENTS
  }

  get available() { return this.storage.available }
  get outbox() { return this.storage.outbox }
  currentKey() { return this.keyOf() }

  /** Subscribes to clearSnapshot() so sign-out or home switch wipes the cached home. */
  watchLifecycle(): () => void {
    const run = () => {
      const next = this.keyOf()
      if (this.activeKey && next !== this.activeKey) void this.wipe()
    }
    const save = () => { void this.flush() }
    clearing.add(run)
    globalThis.addEventListener?.("pagehide", save)
    return () => {
      clearing.delete(run)
      globalThis.removeEventListener?.("pagehide", save)
    }
  }

  /** Debounces persisting a Copy snapshot under the current homeKey(), wiping any prior home on switch. */
  persist(revision: number | undefined, build: () => WorkCachePayload | null, immediate = false) {
    if (!revision || !this.storage.available) return
    const key = this.keyOf()
    if (this.activeKey && this.activeKey !== key) return void this.wipe()
    if (!key) return
    this.scheduleSave(key, build)
    if (immediate) void this.flush()
  }

  /** Records a thread log as most recently viewed and enforces the bounded LRU. */
  touchLog(id: string, log?: Log) {
    if (!this.available || !id.startsWith("thr_")) return
    const next = log ? trimCachedLog(log, this.maxLogEvents) : this.recentLogs.get(id)
    if (!next) return
    this.recentLogs.delete(id)
    this.recentLogs.set(id, next)
    this.evictLogs()
  }

  dropLog(id: string) { this.recentLogs.delete(id) }

  async read(expectedKey = this.keyOf()): Promise<WorkCacheRecord | null> {
    if (!expectedKey || !this.storage.available || expectedKey !== this.keyOf()) return null
    const epoch = this.epoch
    this.activeKey = expectedKey
    await this.queue
    let timer: ReturnType<typeof setTimeout> | undefined
    let raw: WorkCacheRecord | null
    try {
      raw = await Promise.race([
        this.storage.get(expectedKey),
        new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 1_000) }),
      ])
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
    if (epoch !== this.epoch || expectedKey !== this.keyOf() || !isValidRecord(raw, expectedKey)) return null
    this.recentLogs.clear()
    const order = Array.isArray(raw.logOrder) && raw.logOrder.length ? raw.logOrder : Object.keys(raw.logs)
    const boundedLogs: Record<string, Log> = {}
    const boundedOrder: string[] = []
    for (const id of order) {
      if (typeof id !== "string" || !id.startsWith("thr_")) continue
      const log = raw.logs[id]
      if (!log || !Array.isArray(log.events)) continue
      const trimmed = trimCachedLog(log, this.maxLogEvents)
      this.recentLogs.delete(id)
      this.recentLogs.set(id, trimmed)
    }
    this.evictLogs()
    for (const [id, log] of this.recentLogs) {
      boundedOrder.push(id)
      boundedLogs[id] = log
    }
    return { ...raw, logs: boundedLogs, logOrder: boundedOrder }
  }

  scheduleSave(key: string | null, build: () => WorkCachePayload | null) {
    if (!key || !this.storage.available || key !== this.keyOf()) return
    if (this.activeKey && this.activeKey !== key) {
      const previous = this.activeKey
      void this.wipe(previous)
    }
    this.activeKey = key
    if (this.timer) clearTimeout(this.timer)
    const epoch = this.epoch
    this.pending = { key, build, epoch }
    this.timer = setTimeout(() => { void this.flush() }, this.debounceMs)
  }

  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    const pending = this.pending
    this.pending = undefined
    if (!pending || pending.epoch !== this.epoch || this.keyOf() !== pending.key) return
    const payload = pending.build()
    if (!payload || payload.lastRevision <= 0) return
    const record = this.buildRecord(pending.key, payload)
    await this.enqueue(async () => {
      if (pending.epoch !== this.epoch || this.keyOf() !== pending.key) return
      await this.storage.put(pending.key, record)
    })
  }

  cancel() {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    this.pending = undefined
    this.epoch++
  }

  /** Wipes one home's local cache and cancels pending writes. */
  async wipe(key?: string | null): Promise<void> {
    this.cancel()
    this.recentLogs.clear()
    const target = key !== undefined ? key : this.activeKey
    this.activeKey = null
    if (target && this.storage.available) await this.enqueue(() => this.storage.delete(target))
  }

  async wipeAll(): Promise<void> {
    this.cancel()
    this.recentLogs.clear()
    this.activeKey = null
    if (!this.storage.available) return
    await this.enqueue(async () => { await Promise.all([this.storage.clear(), this.storage.outbox?.clear()]) })
  }

  private buildRecord(key: string, payload: WorkCachePayload): WorkCacheRecord {
    const goneThreads = new Set<string>()
    for (const entry of payload.snapshot.entries) {
      if (entry.kind === "thread" && !entry.object) goneThreads.add(entry.id)
    }
    for (const id of goneThreads) this.recentLogs.delete(id)
    for (const [id, log] of Object.entries(payload.snapshot.logs)) {
      if (!id.startsWith("thr_") || goneThreads.has(id)) continue
      const existing = this.recentLogs.get(id)
      const trimmed = trimCachedLog(log, this.maxLogEvents)
      if (!existing) {
        this.recentLogs.set(id, trimmed)
      } else {
        // Update in place if unchanged, or promote when new events arrived.
        const prevSeq = existing.events.at(-1)?.seq ?? 0
        const nextSeq = trimmed.events.at(-1)?.seq ?? 0
        if (nextSeq > prevSeq) {
          this.recentLogs.delete(id)
          this.recentLogs.set(id, trimmed)
        } else {
          this.recentLogs.set(id, trimmed)
        }
      }
    }
    this.evictLogs()
    const logOrder: string[] = []
    const logs: Record<string, Log> = {}
    for (const [id, log] of this.recentLogs) {
      logOrder.push(id)
      logs[id] = log
    }
    return {
      v: 1,
      key,
      lastRevision: payload.lastRevision,
      savedAt: Date.now(),
      ...(payload.more ? { more: true } : {}),
      ...(payload.people ? { people: true } : {}),
      ...(payload.features && { features: payload.features }),
      entries: payload.snapshot.entries,
      logs,
      logOrder,
    }
  }

  private evictLogs() {
    while (this.recentLogs.size > this.maxLogs) {
      const oldest = this.recentLogs.keys().next().value
      if (oldest === undefined) break
      this.recentLogs.delete(oldest)
    }
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    this.queue = this.queue.then(task).catch(() => undefined)
    return this.queue
  }
}
