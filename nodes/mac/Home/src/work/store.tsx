import { createContext, useCallback, useContext, useRef, useSyncExternalStore, type ReactNode } from "react"
import { emptyWork, type Answer, type Command, type Entry, type Issue, type Work, type Workspace } from "./model"

/** Where work comes from: the Brain, this Mac, or the preview's stand-in. */
export interface WorkSource {
  read(): Work
  subscribe(listener: () => void): () => void
  /** Rejects with a message a person can read. */
  run(command: Command): Promise<Answer>
  entries(thread: string): Entry[] | undefined
  /** The thread is on screen: load it and keep it current until the returned call. */
  open(thread: string): () => void
  /** Loads what came before the first entry; undefined when there is nothing before it. */
  earlier?(thread: string): (() => Promise<void>) | undefined
  workspace(thread: string): Promise<Workspace>
}

/** Applies what a command will do before the answer arrives, so a click never waits for the network. */
export function ahead(work: Work, command: Command, now: number): Work {
  const patchIssue = (id: string, change: (issue: Issue) => Issue) => ({ ...work, issues: work.issues.map((i) => (i.id === id ? change(i) : i)) })
  switch (command.type) {
    case "issue.update": return patchIssue(command.issue, (i) => ({ ...i, ...command.patch }))
    case "issue.comment": return patchIssue(command.issue, (i) => ({ ...i, comments: [...(i.comments ?? []), { id: "sending", by: "me", at: now, text: command.text }] }))
    case "request.answer": return { ...work, requests: work.requests.filter((r) => r.id !== command.request) }
    case "agent.update": return { ...work, agents: work.agents.map((a) => (a.id === command.agent ? { ...a, ...command.patch } : a)) }
    case "connection.allow": return { ...work, connections: work.connections.map((c) => {
      if (c.id !== command.connection) return c
      const { [command.agent]: _, ...rest } = c.allowed
      return { ...c, allowed: command.access ? { ...rest, [command.agent]: command.access } : rest }
    }) }
    case "did.undo": return { ...work, did: work.did.map((d) => (d.id === command.did ? { ...d, undone: true } : d)) }
    default: return work
  }
}

export class WorkStore {
  private pending: { key: number; command: Command; at: number }[] = []
  private seq = 0
  private listeners = new Set<() => void>()
  private base?: Work
  private shown: Work = emptyWork
  constructor(readonly source: WorkSource, private onError: (message: string) => void = () => {}, private now = () => Date.now()) {}

  subscribe = (listener: () => void) => {
    const first = !this.listeners.size
    this.listeners.add(listener)
    if (first) this.off = this.source.subscribe(this.tell)
    return () => {
      this.listeners.delete(listener)
      if (!this.listeners.size) this.off?.()
    }
  }
  private off?: () => void
  private tell = () => this.listeners.forEach((l) => l())

  read = () => {
    const base = this.source.read()
    if (base !== this.base) {
      this.base = base
      this.shown = this.pending.reduce((work, { command, at }) => ahead(work, command, at), base)
    }
    return this.shown
  }

  run = async (command: Command): Promise<Answer | undefined> => {
    const entry = { key: ++this.seq, command, at: this.now() }
    this.pending.push(entry)
    this.base = undefined
    this.tell()
    try {
      return await this.source.run(command)
    } catch (error) {
      this.onError(error instanceof Error && error.message ? error.message : "That didn’t go through. Try again.")
      return undefined
    } finally {
      this.pending = this.pending.filter((p) => p !== entry)
      this.base = undefined
      this.tell()
    }
  }
}

const Context = createContext<WorkStore | null>(null)
export const WorkProvider = ({ store, children }: { store: WorkStore; children: ReactNode }) => <Context.Provider value={store}>{children}</Context.Provider>

export function useStore() {
  const store = useContext(Context)
  if (!store) throw new Error("WorkProvider is missing")
  return store
}
export function useWork(): Work {
  const store = useStore()
  return useSyncExternalStore(store.subscribe, store.read, store.read)
}
export const useRun = () => useStore().run

/** One conversation's entries; undefined while they load. */
export function useEntries(thread: string) {
  const { source, subscribe } = useStore()
  const kept = useRef<() => void>(undefined)
  const listen = useCallback((listener: () => void) => {
    kept.current = source.open(thread)
    const off = subscribe(listener)
    return () => { off(); kept.current?.() }
  }, [source, subscribe, thread])
  const get = () => source.entries(thread)
  return useSyncExternalStore(listen, get, get)
}
