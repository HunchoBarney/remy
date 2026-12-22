import type { CoreChange, CoreEvent, CoreKind, CoreObjects } from "../../../../../brain/src/core-contract"

type Held = { revision: number; object?: CoreObjects[CoreKind] }
/** One conversation's or issue's events, without gaps from the first one held. */
export interface Log { events: CoreEvent[]; more: boolean }

/** This window's copy of the shared record. The newer revision of anything wins, whatever order the answers land in. */
export class Copy {
  private held = new Map<CoreKind, Map<string, Held>>()
  readonly logs = new Map<string, Log>()
  /** Events that arrived while their log was being read. */
  private early = new Map<string, CoreEvent[]>()

  clear() { this.held.clear() }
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

  /** Keeps what arrives for a log from here until `begin` or `leave`. */
  expect(id: string) { if (!this.logs.has(id) && !this.early.has(id)) this.early.set(id, []) }
  /** Puts a log in place, with what arrived while it was read. Returns the logs that are missing some in between. */
  begin(id: string, log: Log) {
    const late = this.early.get(id)
    this.early.delete(id)
    this.logs.set(id, log)
    return this.append(late)
  }
  leave(id: string) { this.logs.delete(id); this.early.delete(id) }

  /** Adds events that follow what is held. Returns the logs that are missing some in between. */
  append(events: CoreEvent[] = []): string[] {
    const gaps = new Set<string>()
    for (const event of events) {
      const log = this.logs.get(event.log)
      if (!log) this.early.get(event.log)?.push(event)
      const last = log?.events.at(-1)?.seq ?? 0
      if (!log || event.seq <= last) continue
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
}
