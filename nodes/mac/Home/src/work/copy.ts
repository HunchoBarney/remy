import type { CoreChange, CoreEvent, CoreKind, CoreObjects, CoreQuery } from "../../../../../brain/src/core-contract"

type Held = { revision: number; object?: CoreObjects[CoreKind] }
/** One conversation's or issue's events, without gaps from the first one held. */
export interface Log { events: CoreEvent[]; more: boolean }
export interface CopySnapshotEntry { kind: CoreKind; id: string; revision: number; object?: CoreObjects[CoreKind] }
export interface CopySnapshot { entries: CopySnapshotEntry[]; logs: Record<string, Log> }

/** This window's copy of the shared record. The newer revision of anything wins, whatever order the answers land in. */
export class Copy {
  private held = new Map<CoreKind, Map<string, Held>>()
  readonly logs = new Map<string, Log>()
  /** Events that arrived while their log was being read. */
  private early = new Map<string, CoreEvent[]>()

  private pending = new Map<string, { revision: number; lines: number[] }>()
  removals(revision: number, logs: Record<string, number[]>) {
    let changed = false
    for (const [log, lines] of Object.entries(logs)) {
      if (!this.logs.has(log) && !this.early.has(log)) continue
      const last = this.pending.get(log)
      if (last && (last.revision > revision || (last.revision === revision && last.lines.length <= lines.length))) continue
      this.pending.set(log, { revision, lines })
      if (lines.length || last?.lines.length) changed = true
    }
    return changed
  }
  removing(log: string, seq: number) { return this.pending.get(log)?.lines.includes(seq) }

  clear() { this.held.clear(); this.pending.clear() }
  get<K extends CoreKind>(kind: K, id: string | undefined): CoreObjects[K] | undefined {
    return id === undefined ? undefined : this.held.get(kind)?.get(id)?.object as CoreObjects[K] | undefined
  }
  /** Whether it was ever here, so one that never arrived isn't taken for one that is gone. */
  has(kind: CoreKind, id: string) { return Boolean(this.held.get(kind)?.has(id)) }
  all<K extends CoreKind>(kind: K): CoreObjects[K][] {
    return [...(this.held.get(kind)?.values() ?? [])].flatMap(({ object }) => (object ? [object as CoreObjects[K]] : []))
  }
  apply(changes: CoreChange[] = []) {
    for (const change of changes) {
      const [id, revision, object] = "gone" in change ? [change.gone, change.revision, undefined] : [change.object.id, change.object.revision, change.object]
      let kind = this.held.get(change.kind)
      if (!kind) this.held.set(change.kind, kind = new Map())
      const now = kind.get(id)
      if (!now || revision > now.revision) kind.set(id, { revision, object })
    }
  }

  /** Fills in every thread under this one, however old, with whose work each was on last. */
  async helpers(thread: string, get: (query: CoreQuery) => Promise<{ changes?: CoreChange[]; cursor?: string }>) {
    const all = [thread]
    for (const parent of all) {
      let cursor: string | undefined
      do {
        const reply = await get({ op: "list", kind: "thread", parent, limit: 200, cursor })
        this.apply(reply.changes)
        cursor = reply.cursor
      } while (cursor)
      all.push(...this.all("thread").filter((t) => t.parent === parent && !all.includes(t.id)).map((t) => t.id))
    }
    const known = new Set(this.all("run").map((run) => run.thread))
    // Its last run says whether he went on with it himself. One that merges doesn't, so there are a few.
    const runs = await Promise.all(all.slice(1).filter((id) => !known.has(id)).map((id) => get({ op: "list", kind: "run", thread: id, limit: 10 })))
    runs.forEach(({ changes }) => this.apply(changes))
  }

  /** Keeps what arrives for a log from here until `begin` or `leave`. */
  expect(id: string) { if (!this.logs.has(id) && !this.early.has(id)) this.early.set(id, []) }
  /** Puts a log in place, with what arrived while it was read. Returns the logs that are missing some in between. */
  begin(id: string, log: Log) {
    const late = this.early.get(id)
    this.early.delete(id)
    this.logs.set(id, log)
    return this.append(late)
  }
  leave(id: string) { this.logs.delete(id); this.early.delete(id); this.pending.delete(id) }

  /** Adds events that follow what is held. Returns the logs that are missing some in between. */
  append(events: CoreEvent[] = []): string[] {
    const gaps = new Set<string>()
    for (const event of events) {
      const log = this.logs.get(event.log)
      if (!log) this.early.get(event.log)?.push(event)
      const last = log?.events.at(-1)?.seq ?? 0
      if (!log) continue
      if (event.seq <= last) {
        if (!event.body.edited) continue
        const index = log.events.length - 1 - (last - event.seq)
        const previous = log.events[index]
        if (previous?.seq === event.seq && event.body.edited > (previous.body.edited ?? 0)) {
          const events = [...log.events]
          events[index] = event
          this.logs.set(event.log, { ...log, events })
        }
        continue
      }
      if (event.seq > last + 1) gaps.add(event.log)
      else this.logs.set(event.log, { ...log, events: [...log.events, event] })
    }
    return [...gaps]
  }
  prepend(id: string, events: CoreEvent[], more: boolean) {
    const log = this.logs.get(id)
    const first = log?.events[0]?.seq ?? Infinity
    this.logs.set(id, { events: [...events.filter((e) => e.seq < first), ...(log?.events ?? [])], more })
  }

  /** Serializes all held objects (with tombstones and revisions) and logs, optionally bounded. */
  exportSnapshot(options?: { logIds?: Iterable<string>; maxEvents?: number }): CopySnapshot {
    const entries: CopySnapshotEntry[] = []
    for (const [kind, map] of this.held) {
      for (const [id, { revision, object }] of map) {
        entries.push(object ? { kind, id, revision, object } : { kind, id, revision })
      }
    }
    const logs: Record<string, Log> = {}
    const ids = options?.logIds ? [...options.logIds] : [...this.logs.keys()]
    const max = options?.maxEvents
    for (const id of ids) {
      const log = this.logs.get(id)
      if (!log) continue
      const clipped = max !== undefined && log.events.length > max
      logs[id] = clipped ? { events: log.events.slice(-max), more: true } : { events: [...log.events], more: log.more }
    }
    return { entries, logs }
  }

  /** Hydrates from a local snapshot without overwriting newer revisions or already-loaded logs. */
  hydrate(snapshot: CopySnapshot) {
    for (const { kind, id, revision, object } of snapshot.entries) {
      let map = this.held.get(kind)
      if (!map) this.held.set(kind, map = new Map())
      const now = map.get(id)
      if (!now || revision > now.revision) map.set(id, { revision, object })
    }
    for (const [id, log] of Object.entries(snapshot.logs)) {
      if (this.logs.has(id)) continue
      const copy: Log = { events: [...log.events], more: log.more }
      if (this.early.has(id)) this.begin(id, copy)
      else this.logs.set(id, copy)
    }
  }
}
