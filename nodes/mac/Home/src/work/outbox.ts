import type { CoreInbound } from "../../../../../brain/src/core-contract"
import type { Command, IssuePatch, Work } from "./model"
import { OFFLINE, Refused, UNSURE } from "./refused"
import { ahead } from "./store"

export const OUTBOX_STORE = "outbox"
export type Mutation = Omit<Extract<CoreInbound, { type: "core.change" }>, "id">

const edits = new Map<Command["type"], Mutation["command"]["op"]>([
  ["issue.update", "issue.update"],
  ["issue.remind", "issue.remind"],
  ["thread.set", "thread.update"],
  ["thread.archive", "thread.update"],
  ["project.repo", "project.update"],
  ["contact.update", "contact.update"],
  ["contact.restore", "contact.restore"],
  ["agent.update", "agent.update"],
  ["connection.allow", "agent.update"],
])

export const canQueue = (intent: Command, command: Mutation["command"]) => edits.get(intent.type) === command.op

export interface OutboxEntry {
  id: string
  homeKey: string
  op: Mutation
  createdAt: number
  attempts: number
  lastError?: string
  intent: Command
}

type Edit = (entries: OutboxEntry[]) => OutboxEntry[]
export interface OutboxStorage {
  update(key: string, edit?: Edit): Promise<OutboxEntry[]>
  clear(key?: string): Promise<void>
}

export function indexedOutbox(open: () => Promise<IDBDatabase>): OutboxStorage {
  return {
    async update(key, edit) {
      const db = await open()
      return new Promise((resolve, reject) => {
        const tx = db.transaction(OUTBOX_STORE, edit ? "readwrite" : "readonly")
        const store = tx.objectStore(OUTBOX_STORE)
        const read = store.get(key)
        let entries: OutboxEntry[] = []
        read.onsuccess = () => {
          if (Array.isArray(read.result)) entries = read.result.filter((entry: OutboxEntry) =>
            entry?.homeKey === key && entry.op?.type === "core.change" && entry.id === entry.op.key &&
            typeof entry.op.command?.op === "string" && entry.intent && canQueue(entry.intent, entry.op.command))
          if (!edit) return
          entries = edit(entries)
          if (entries.length) store.put(entries, key)
          else store.delete(key)
        }
        tx.oncomplete = () => resolve(entries)
        tx.onabort = () => reject(tx.error)
      })
    },
    async clear(key) {
      const db = await open()
      return new Promise((resolve, reject) => {
        const tx = db.transaction(OUTBOX_STORE, "readwrite")
        const store = tx.objectStore(OUTBOX_STORE)
        if (key === undefined) store.clear()
        else store.delete(key)
        tx.oncomplete = () => resolve()
        tx.onabort = () => reject(tx.error)
      })
    },
  }
}

export function transient(error: unknown): error is Error {
  if (!(error instanceof Error)) return false
  if ("code" in error && error.code && error.code !== "unsent") return false
  if ("status" in error && typeof error.status === "number") return error.status >= 500 && error.status < 600
  return error.message === OFFLINE || error.message === UNSURE || error.message === "Remy can't reach its home right now." ||
    /^(offline|disconnected|network error|connection (lost|closed)|failed to fetch|timed? ?out|timeout|(?:HTTP )?50[0234](?: .*)?)\.?$/i.test(error.message)
}

export class Outbox {
  private entries: OutboxEntry[] = []
  private state: "unread" | "loaded" | "denied" = "unread"
  private loading?: Promise<void>
  private appending = 0
  private flight?: Promise<void>
  private closed = false

  constructor(private storage: OutboxStorage, private key: string, private keyOf: () => string | null, private changed: () => void) {}

  get active() { return !this.closed && this.key === this.keyOf() }
  get count() { return this.active ? this.entries.length : 0 }
  get canSendDirectly() { return this.state !== "unread" && !this.appending && !this.count }

  private checks = new Set<{ include(entry: OutboxEntry): void; pending: Set<string> }>()

  watchEdits(issue: string, agent: string) {
    const pending = new Set<string>()
    const include = ({ intent, id }: OutboxEntry) => {
      if (intent.type === "issue.update" && intent.issue === issue && ("title" in intent.patch || "body" in intent.patch)) pending.add(id)
      if (intent.type === "agent.update" && intent.agent === agent && "instructions" in intent.patch) pending.add(id)
    }
    let body: string | undefined
    for (const entry of this.entries) {
      include(entry)
      const { intent } = entry
      if (intent.type === "issue.update" && intent.issue === issue) body = intent.patch.body ?? body
    }
    const check = { include, pending }
    this.checks.add(check)
    return { body, saved: () => this.active && !pending.size, close: () => { this.checks.delete(check) } }
  }

  saving(id: string) {
    return this.active && (this.state === "unread" || this.appending > 0 || this.entries.some(({ intent }) => {
      switch (intent.type) {
        case "issue.update": return intent.issue === id
        case "project.repo": return intent.project === id
        case "agent.update": case "connection.allow": return intent.agent === id
        default: return false
      }
    }))
  }

  project(base: Work): Work {
    if (!this.count) return { ...base, pendingCount: 0 }
    const patches = new Map<string, IssuePatch & { remind_at?: number }>()
    let work = base
    for (const { intent, createdAt } of this.entries) {
      if (intent.type === "issue.update" || intent.type === "issue.remind") {
        const patch = intent.type === "issue.update" ? intent.patch : { remind_at: intent.at }
        patches.set(intent.issue, { ...patches.get(intent.issue), ...patch })
      } else {
        work = ahead(work, { command: intent, at: createdAt })
      }
    }
    const issues = patches.size ? work.issues.map(issue => {
      const patch = patches.get(issue.id)
      return patch ? { ...issue, ...patch } : issue
    }) : work.issues
    return { ...work, issues, pendingCount: this.count }
  }

  close(wipe = false) {
    this.closed = true
    this.entries = []
    if (wipe) void this.storage.clear(this.key).catch(() => undefined)
  }

  private async update(edit?: Edit) {
    if (!this.active) return
    const initial = !edit && this.state !== "loaded"
    const entries = await this.storage.update(this.key, edit)
    if (!this.active || (initial && this.state === "loaded")) return
    this.entries = entries
    for (const check of this.checks) entries.forEach(check.include)
    this.state = "loaded"
    this.changed()
  }

  load() {
    if (this.state === "loaded" || !this.active) return
    if (this.loading) return this.loading
    this.state = "unread"
    return this.loading = this.update().catch(error => {
      if (error?.name === "SecurityError" && this.state !== "loaded") this.state = "denied"
    }).finally(() => { this.loading = undefined })
  }

  async enqueue(op: Mutation, intent: Command, failure?: Error) {
    if (!canQueue(intent, op.command)) throw new Refused(OFFLINE, "unsent")
    const entry: OutboxEntry = {
      id: op.key, homeKey: this.key, op, createdAt: Date.now(), intent: structuredClone(intent),
      attempts: failure ? 1 : 0, lastError: failure?.message,
    }
    this.appending++
    try {
      await this.update((entries) => entries.some(({ id }) => id === op.key) ? entries : [...entries, entry])
    } catch {
      throw new Refused("Couldn’t save that offline. Try again when connected.", "unsent")
    } finally {
      this.appending--
    }
    if (!this.active) throw new Refused("That was for another home.", "unsent")
  }

  async flush(ready: (op: Mutation) => boolean, send: (op: Mutation) => Promise<void>, reconcile: () => void, retry: () => void) {
    await this.load()
    if (!this.count || !ready(this.entries[0].op)) return
    if (this.flight) return this.flight
    let rejected = false
    const drain = async () => {
      await this.update()
      while (this.count) {
        const { id, op } = this.entries[0]
        if (!ready(op)) return
        try {
          await send(op)
        } catch (error) {
          if (!this.active) return
          if (transient(error)) {
            await this.update(entries => entries.map(entry => entry.id === id
              ? { ...entry, attempts: entry.attempts + 1, lastError: error.message } : entry))
            return retry()
          }
          rejected = true
        }
        await this.update(entries => entries.filter(entry => entry.id !== id))
        if (rejected) return
        for (const check of this.checks) check.pending.delete(id)
      }
    }
    const locks = globalThis.navigator?.locks
    this.flight = (locks ? locks.request("remy.work.outbox:" + this.key, drain) : drain())
      .catch(() => {
        rejected = false
        if (this.active) retry()
      })
      .finally(() => {
        this.flight = undefined
        if (rejected && this.active) reconcile()
      })
    return this.flight
  }
}
