import { useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore, type RefObject } from "react"
import type { CodeClient, CodeCommand, CodeFolder, CodeKept, CodeSnapshot, CodeThread, EngineState } from "@/bridge/code"
import { tooLong } from "./limits"

/** Reads one stable part of the snapshot, so a task that streams doesn't redraw the others. */
export function useCode<T>(client: CodeClient, read: (state: CodeSnapshot) => T): T {
  return useSyncExternalStore(client.subscribe, () => read(client.getSnapshot()))
}
export const useThread = (client: CodeClient, threadId: string) => useCode(client, s => s.threads.find(t => t.id === threadId))
export const useFolder = (client: CodeClient, folderId?: string) => useCode(client, s => s.folders.find(f => f.id === folderId))
export const useOffline = (client: CodeClient) => useCode(client, s => Boolean(s.offline))

class Store {
  private listeners = new Set<() => void>()
  version = 0
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  getVersion = () => this.version
  protected changed() {
    this.version++
    this.listeners.forEach(listener => listener())
  }
}

/** What is under way and what went wrong, by task and area, shared by every part showing that task. */
class Actions extends Store {
  private running = new Map<string, CodeCommand>()
  private errors = new Map<string, string>()
  constructor(private client: CodeClient) { super() }
  pending = (key: string) => this.running.has(key)
  error = (key: string) => this.errors.get(key)
  /** New tasks the Mac hasn't answered yet, oldest first. */
  starts = () => [...this.running.values()].flatMap(c => c.type === "send" && !c.threadId ? [c.text] : [])
  /** Shows one action's error under another key, where the part that asked looks for it. */
  move = (from: string, to: string) => {
    const message = this.errors.get(from)
    if (!message) return
    this.errors.delete(from)
    this.errors.set(to, message)
    this.changed()
  }
  /** Waits until nothing is under way for `key`. */
  settled = async (key: string) => {
    while (this.running.has(key)) await new Promise<void>(done => { const stop = this.subscribe(() => { stop(); done() }) })
  }
  dismiss = (key: string) => { if (this.errors.delete(key)) this.changed() }
  /** Whether the Mac can take a command as long as this. If not, says why under `key`. */
  fits = (key: string, command: CodeCommand) => {
    const reason = tooLong(command)
    if (!reason) return true
    this.errors.set(key, reason)
    this.changed()
    return false
  }
  /** One action at a time per key; a second press while it is under way does nothing. */
  run = async (key: string, command: CodeCommand) => {
    if (this.running.has(key) || !this.fits(key, command)) return false
    this.running.set(key, command)
    this.errors.delete(key)
    this.changed()
    try {
      await this.client.send(command)
      return true
    } catch (cause) {
      const message = cause instanceof Error && cause.message ? cause.message : "No reply. Refresh to check the result."
      if (message !== "Cancelled.") this.errors.set(key, message)
      return false
    } finally {
      this.running.delete(key)
      this.changed()
    }
  }
  private reads = new Map<string, string>()
  /** Reads what goes with `about`. A read already under way for something older can't answer it, so this one follows. */
  read = async (key: string, about: string, command: CodeCommand) => {
    if (this.running.has(key) && this.reads.get(key) === about) return
    this.reads.set(key, about)
    if (this.running.has(key)) await this.settled(key)
    if (this.reads.get(key) === about) await this.run(key, command)
  }
}

/** Unsent text by draft, kept for this Home while Code is closed. */
class Drafts extends Store {
  /** Text on its way, out of its box here and back in it if Remy closes before it arrives. */
  private going = new Map<string, string[]>()
  constructor(private kept: CodeKept) { super() }
  get = (key: string, start = "") => this.kept.drafts[key] ?? start
  set = (key: string, text: string, start = "") => {
    if (text !== start) this.kept.drafts[key] = text
    else delete this.kept.drafts[key]
    this.save()
    this.changed()
  }
  private save() {
    this.kept.save?.({ ...this.kept.drafts, ...Object.fromEntries([...this.going].map(([key, texts]) => [key, [...texts, this.kept.drafts[key]].filter(Boolean).join("\n\n")])) })
  }
  /** Takes the text out at once, so a second press has nothing left to send. */
  take = (key: string) => {
    const text = this.get(key).trim()
    if (text) this.going.set(key, [...this.going.get(key) ?? [], text])
    this.set(key, "")
    return text
  }
  /** It arrived. */
  sent = (key: string, text: string) => {
    const rest = [...this.going.get(key) ?? []]
    rest.splice(rest.indexOf(text) >>> 0, 1)
    if (rest.length) this.going.set(key, rest)
    else this.going.delete(key)
    this.save()
  }
  /** Brings back text that wasn't sent, before anything typed since. */
  restore = (key: string, text: string) => {
    this.sent(key, text)
    this.set(key, [text, this.get(key)].filter(Boolean).join("\n\n"))
  }
}

const actions = new WeakMap<CodeClient, Actions>()
const drafts = new WeakMap<object, Drafts>()
export function actionsFor(client: CodeClient) {
  if (!actions.has(client)) actions.set(client, new Actions(client))
  return actions.get(client)!
}
export function draftsFor(client: CodeClient) {
  const owner = client.kept ?? client
  if (!drafts.has(owner)) drafts.set(owner, new Drafts(client.kept ?? { drafts: {} }))
  return drafts.get(owner)!
}
export function useActions(client: CodeClient) {
  const store = actionsFor(client)
  useSyncExternalStore(store.subscribe, store.getVersion)
  return store
}
export function useDraft(client: CodeClient, key: string, start = "") {
  const store = draftsFor(client)
  const text = useSyncExternalStore(store.subscribe, () => store.get(key, start))
  return [text, useCallback((next: string) => store.set(key, next, start), [store, key, start])] as const
}

/**
 * Asks the Mac for something this part shows: once for each `about`, again if what it had is gone (the Mac's side
 * restarted), and never in a loop when the answer leaves it missing.
 */
export function useRequest(client: CodeClient, key: string, command: CodeCommand, { needed, have, about = "" }: {
  needed: boolean; have: boolean; about?: string
}) {
  const offline = useOffline(client)
  const asked = useRef<string>(undefined)
  const had = useRef(have)
  const latest = useRef(command)
  useLayoutEffect(() => { latest.current = command })
  useEffect(() => {
    if (!needed || (had.current && !have)) asked.current = undefined
    had.current = have
    const id = `${key} ${about}`
    if (!needed || offline || asked.current === id) return
    asked.current = id
    void actionsFor(client).read(key, about, latest.current)
  }, [client, key, about, needed, have, offline])
}

/** Keeps the keyboard's place: when the control he was on goes away, focus moves to the first match of `next`. */
export function useKeepFocus(box: RefObject<HTMLElement | null>, next: string) {
  const last = useRef<HTMLElement>(undefined)
  const mounted = useRef<HTMLElement>(undefined)
  useLayoutEffect(() => {
    const node = box.current
    if (!node || mounted.current === node) return
    mounted.current = node
    node.addEventListener("focusin", event => { last.current = event.target as HTMLElement })
    node.addEventListener("focusout", event => { if (event.relatedTarget) last.current = undefined })
  })
  useLayoutEffect(() => {
    if (!last.current || last.current.isConnected || document.activeElement !== document.body) return
    last.current = undefined
    box.current?.querySelector<HTMLElement>(next)?.focus({ preventScroll: true })
  })
}

/** Whether a message can go to the Mac now. While Codex starts, the Mac keeps it and sends it once Codex is there. */
export const takesMessages = (codex: EngineState) => codex === "ready" || codex === "starting"

export const isActive = (thread: CodeThread) => ["starting", "running", "waiting", "stopping"].includes(thread.status)
/** Whether anything still goes on in a task: its agent, its tests or an action such as a commit. */
export const isWorking = (thread: CodeThread) => isActive(thread) || thread.tests?.state === "running" || Boolean(thread.busy)

/** A task that was stopped or failed keeps what is queued until he writes again or takes it back. */
export const isHeld = (thread: CodeThread) => ["interrupted", "failed"].includes(thread.status) && Boolean(thread.queue?.length)

const ordinal = (n: number) => `${n}${["th", "st", "nd", "rd"][n % 100 > 10 && n % 100 < 14 ? 0 : n % 10] ?? "th"}`

export type TaskState = { label: string; tone: "needsYou" | "active" | "queued" | "done" | "read" | "failed" | "stopped"; why?: string }
export function taskState(thread: CodeThread): TaskState {
  if (thread.status === "waiting") return { label: "Needs you", tone: "needsYou" }
  if (thread.waitingFor) {
    const { position, why } = thread.waitingFor
    return {
      label: "Waiting", tone: "queued",
      why: `${why === "memory" ? "This Mac is low on memory" : "Other tasks are running"}${position > 0 ? ` · ${ordinal(position)} in line` : ""}`,
    }
  }
  if (thread.status === "starting") return { label: "Starting", tone: "active" }
  if (thread.status === "stopping") return { label: "Stopping", tone: "active" }
  if (thread.status === "running") return thread.fixing ? { label: "Fixing", tone: "active", why: thread.fixing.reason } : { label: "Running", tone: "active" }
  if (thread.status === "failed") return { label: "Failed", tone: "failed" }
  if (thread.status === "interrupted") return { label: "Stopped", tone: "stopped" }
  if (thread.mode === "ask") return { label: "Done", tone: "read", why: "Read-only" }
  return { label: "Done", tone: "done" }
}

export type Pane = "Changes" | "Tests" | "Pull request" | "Terminal"
export type NextStep =
  | { kind: "restore" | "cleanUp" | "push" | "connectGitHub" | "fix" | "merge"; label: string }
  | { kind: "show"; label: string; pane: Pane }

const onGitHub = (folder?: CodeFolder) => folder?.project?.remote?.host === "github.com"

/** The one thing to do now, or nothing when the next move isn't his. */
export function nextStep(thread: CodeThread, folder: CodeFolder | undefined, github: CodeSnapshot["github"]): NextStep | undefined {
  const { changes, pullRequest: pr } = thread
  if (isActive(thread)) return
  if (pr?.state === "merged") return thread.workspaceMissing ? undefined : { kind: "cleanUp", label: "Clean up" }
  if (thread.workspaceMissing) return { kind: "restore", label: "Restore" }
  if (!changes) return
  if (changes.uncommitted) return { kind: "show", label: "Commit", pane: "Changes" }
  if (pr && pr.state !== "closed") {
    if (!changes.pushed && changes.ahead) return { kind: "push", label: "Push" }
    if (pr.checks.state === "failing") return thread.watching?.autoFix ? undefined : { kind: "fix", label: "Fix failures automatically" }
    if (pr.unresolved || pr.review === "changesRequested") return { kind: "show", label: "Read review", pane: "Pull request" }
    if (pr.state === "draft" || pr.checks.state === "pending" || pr.mergeable !== "yes" || !pr.headCommit) return
    return { kind: "merge", label: "Merge" }
  }
  if (!changes.ahead || !folder?.project?.remote) return
  if (onGitHub(folder) && github?.state === "connected") return { kind: "show", label: "Open pull request", pane: "Pull request" }
  if (onGitHub(folder) && github?.state === "signedOut") return { kind: "connectGitHub", label: "Connect GitHub" }
  return changes.pushed ? undefined : { kind: "push", label: "Push" }
}

export const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`
export const shortCommit = (commit: string) => commit.slice(0, 7)
export const webLink = (url?: string | null) => url && /^https:\/\//.test(url) ? url : undefined
