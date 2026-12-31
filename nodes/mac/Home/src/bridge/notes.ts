import { useEffect, useSyncExternalStore } from "react"
import { useClient, useRemyState } from "@/state"
import type { RemyClient } from "./client"
import { isNative } from "./native"
import { Words } from "./words"

export interface NoteLink { kind: "event" | "task" | "code"; id: string; label: string }
export interface Note {
  id: string
  title: string
  body: string
  createdAt: number
  editedAt: number
  version: number
  pinned: boolean
  trashed: boolean
  links: NoteLink[]
}

export type NotesRequest = { op: "list" } | { op: "save"; note: Note } | { op: "delete"; note: Note } | { op: "history"; id: string } | { op: "export"; markdown: string }
export type NotesReply = { notes: Note[]; canDelete?: boolean; missing?: boolean } | { note: Note } | { deleted: string; version: number } | { exported: boolean } | { error: "conflict" | "unavailable" | "invalid" }
export type NotesBridge = (request: NotesRequest) => Promise<NotesReply>
type SaveState = "saving" | "conflict" | "unavailable" | "invalid"
type Snapshot = { notes: Note[]; status: "initial" | "loading" | "ready" | "error"; saves: Record<string, SaveState>; canDelete?: boolean; deleting?: string }

declare global {
  interface Window { remyFlushNotes?: () => Promise<boolean> }
}

/** The browser preview's sample notebook, loaded only there. */
function previewBridge(): NotesBridge {
  const bridge = import("./preview-notes").then(m => m.previewNotes())
  return async request => (await bridge)(request)
}

function macBridge(session: string): NotesBridge {
  return async request => {
    const handler = window.webkit?.messageHandlers?.remyNotes
    if (!handler || !session) return { error: "unavailable" }
    return handler.postMessage({ session, request })
  }
}

export const noteText = (body: string) => body.replace(/data:image\/[^)\s]+/gi, "")
export const noteTitle = (note: Note) => note.title.trim() || noteText(note.body).trim().split("\n")[0].slice(0, 80) || "Untitled"
export const markdown = (note: Note) => note.title.trim() ? `# ${note.title.trim()}\n\n${note.body}` : note.body

export function matchingNotes(notes: Note[], query: string, trash = false) {
  const words = query.toLowerCase().trim().split(/\s+/)
  return notes.filter(n => {
    if (n.trashed !== trash) return false
    if (!words[0]) return true
    const text = [n.title, noteText(n.body), ...n.links.map(l => l.label)].join(" ").toLowerCase()
    return words.every(w => text.includes(w))
  }).sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.editedAt - a.editedAt)
}

export class Notebook {
  readonly toDos = new Words()
  private snapshot: Snapshot = { notes: [], status: "initial", saves: {} }
  private listeners = new Set<() => void>()
  private timers = new Map<string, ReturnType<typeof setTimeout>>()
  private writes = new Map<string, Promise<void>>()
  private originals = new Map<string, Note>()
  constructor(readonly session: string, readonly request: NotesBridge, readonly current = () => true) {}
  retire() {
    this.toDos.retire()
    this.timers.forEach(timer => clearTimeout(timer))
    this.timers.clear()
    this.originals.clear()
    this.snapshot = { notes: [], status: "initial", saves: {} }
    if (window.remyFlushNotes === this.flush) delete window.remyFlushNotes
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  get = () => this.snapshot
  private update(patch: Partial<Snapshot>) {
    this.snapshot = { ...this.snapshot, ...patch }
    this.listeners.forEach(fn => fn())
  }
  async load() {
    if (!this.current()) return
    if (this.snapshot.status !== "initial" && this.snapshot.status !== "error") return
    this.update({ status: "loading" })
    const result = await this.request({ op: "list" }).catch(() => null)
    if (!this.current()) return
    if (!result || !("notes" in result)) return this.update({ status: "error" })
    this.update({ status: "ready", notes: result.notes, canDelete: result.canDelete === true })
  }
  create(text = "") {
    const now = Date.now()
    const note: Note = { id: crypto.randomUUID(), version: 0, title: "", body: text, links: [], createdAt: now, editedAt: now, pinned: false, trashed: false }
    this.change(note)
    return note.id
  }
  edit(id: string, patch: Partial<Pick<Note, "title" | "body" | "pinned" | "trashed" | "links">>) {
    const note = this.snapshot.notes.find(n => n.id === id)
    if (!note || this.snapshot.deleting === id) return
    if (note.version > 0 && !this.originals.has(id)) this.originals.set(id, note)
    this.change({ ...note, ...patch, editedAt: Date.now() })
  }
  private change(note: Note) {
    if (!this.current()) return
    const { id } = note
    clearTimeout(this.timers.get(id))
    const conflict = this.snapshot.saves[id] === "conflict"
    const notes = [note, ...this.snapshot.notes.filter(n => n.id !== id)]
    this.update({ notes, saves: { ...this.snapshot.saves, [id]: conflict ? "conflict" : "saving" } })
    if (!conflict) this.timers.set(id, setTimeout(() => void this.save(id), 450))
  }
  save(id: string): Promise<void> {
    clearTimeout(this.timers.get(id))
    this.timers.delete(id)
    const pending = this.writes.get(id)
    if (pending) return pending
    if (!this.snapshot.saves[id] || this.snapshot.saves[id] === "conflict") return Promise.resolve()
    const write = this.drain(id).finally(() => { this.writes.delete(id) })
    this.writes.set(id, write)
    return write
  }
  private async drain(id: string) {
    this.update({ saves: { ...this.snapshot.saves, [id]: "saving" } })
    while (this.current()) {
      const draft = this.snapshot.notes.find(n => n.id === id)!
      const result = await this.request({ op: "save", note: draft }).catch(() => null)
      if (!this.current()) return
      const saves = { ...this.snapshot.saves }
      if (!result || !("note" in result) || result.note.id !== id || result.note.version !== draft.version + 1) {
        saves[id] = result && "error" in result ? result.error : "unavailable"
        return this.update({ saves })
      }
      const latest = this.snapshot.notes.find(n => n.id === id)!
      const saved = result.note
      const next = latest === draft ? saved : { ...latest, version: saved.version, createdAt: saved.createdAt }
      if (next === saved) {
        delete saves[id]
        this.originals.delete(id)
      } else this.originals.set(id, saved)
      this.update({ saves, notes: this.snapshot.notes.map(n => n.id === id ? next : n) })
      if (next === saved) return
    }
  }
  async deletePermanently(note: Note) {
    const { id, version } = note
    const { canDelete, deleting, saves, notes } = this.snapshot
    if (!this.current() || !this.session || !canDelete || deleting || saves[id] || !note.trashed || version < 1 || !notes.includes(note)) return
    this.update({ deleting: id })
    const reply = await this.request({ op: "delete", note }).catch(() => null)
    if (!this.current()) return
    if (reply && "deleted" in reply && reply.deleted === id && reply.version === version) {
      this.update({ deleting: undefined, notes: this.snapshot.notes.filter(n => n.id !== id) })
      return
    }
    const history = await this.request({ op: "history", id }).catch(() => null)
    if (!this.current()) return
    if (history && "notes" in history) {
      const latest = history.notes[0]
      if (!latest && history.missing === true) {
        this.update({ deleting: undefined, notes: this.snapshot.notes.filter(n => n.id !== id) })
        if (reply && "error" in reply) return "Couldn’t confirm deletion. This note is no longer on this Mac."
        return
      }
      if (latest?.id === id) {
        this.update({ deleting: undefined, notes: this.snapshot.notes.map(n => n.id === id ? latest : n) })
        if (!latest.trashed) return "This note was restored."
        if (latest.version !== version) return "This note changed. Review it again."
        return "Couldn’t delete this note."
      }
    }
    this.update({ deleting: undefined })
    return "Couldn’t verify deletion. Reopen Remy to check Trash."
  }
  async recover(id: string) {
    const draft = this.snapshot.notes.find(n => n.id === id)
    if (!this.current() || !draft || this.snapshot.saves[id] !== "conflict") return
    const latest = await this.request({ op: "history", id }).catch(() => null)
    if (!this.current() || !latest || !("notes" in latest) || !this.snapshot.notes.includes(draft)) return
    if (latest.notes[0]) this.originals.set(id, latest.notes[0])
    else this.originals.delete(id)
    this.discard(id)
    const copy = { ...draft, id: crypto.randomUUID(), trashed: false, version: 0 }
    this.change(copy)
    return copy.id
  }
  discard(id: string) {
    if (this.writes.has(id)) return
    clearTimeout(this.timers.get(id))
    this.timers.delete(id)
    const { [id]: _, ...saves } = this.snapshot.saves
    const original = this.originals.get(id)
    this.originals.delete(id)
    this.update({ saves, notes: this.snapshot.notes.flatMap(n => n.id !== id ? [n] : original ? [original] : []) })
  }
  flush = async () => {
    if (!this.current()) return true
    await Promise.all(Object.keys(this.snapshot.saves).filter(id => this.snapshot.saves[id] === "saving").map(id => this.save(id)))
    return !Object.keys(this.snapshot.saves).length
  }
}

const books = new WeakMap<RemyClient, Notebook>()

function sessionFor(client: RemyClient) {
  return isNative() ? client.state.settings?.notes_session ?? "" : "preview"
}

export function useNotebook() {
  const client = useClient()
  const { homeGeneration } = useRemyState()
  const session = sessionFor(client)
  let book = books.get(client)
  if (!book?.current()) {
    book = new Notebook(session, isNative() ? macBridge(session) : previewBridge(),
      () => client.state.homeGeneration === homeGeneration && sessionFor(client) === session)
    books.set(client, book)
  }
  const snapshot = useSyncExternalStore(book.subscribe, book.get)
  useEffect(() => {
    if (!session || !book.current()) return
    if (book.get().status === "initial") {
      const stop = client.subscribe(() => {
        if (book.current()) return
        stop()
        if (books.get(client) === book) books.delete(client)
        book.retire()
      })
      if (isNative()) window.remyFlushNotes = book.flush
    }
    void book.load()
    return () => { void book.flush() }
  }, [book, client, session])
  return { book, ...snapshot }
}
