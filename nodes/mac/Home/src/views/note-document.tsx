import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ClipboardEvent, type ComponentRef, type KeyboardEvent, type Ref } from "react"
import { Brain, Download, Ellipsis, History, ListPlus, Network, Pin, PinOff, Trash2, Undo2 } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Textarea } from "@/components/ui/textarea"
import { NoteEditor, type TitleMove } from "@/components/note-editor"
import { markdown, noteText, noteTitle, type Note, type Notebook } from "@/bridge/notes"
import { backlinks } from "@/lib/note-graph"
import { hasTime, isoDay } from "@/lib/format"
import { quickTodo } from "@/lib/quick-todo"
import { useWords } from "@/hooks/use-words"
import { useClient, useRemyState } from "@/state"
import type { Command } from "@/work/model"
import { useStore } from "@/work/store"
import { IssueEntry } from "../next/code/issue-entry"
import { NoteLinks } from "./note-links"

const titleLimit = 256
const date = (ms: number) => new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })

function Revisions({ book, note, restore }: { book: Notebook; note: Note; restore: (version: Note) => void }) {
  const [history, setHistory] = useState<Note[]>()
  const [selected, setSelected] = useState(0)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!book.current()) return
    void book.request({ op: "history", id: note.id }).then(result => {
      if (!book.current()) return
      if ("notes" in result) setHistory(result.notes.filter(n => n.version < note.version))
      else setFailed(true)
    }).catch(() => { if (book.current()) setFailed(true) })
  }, [book, note.id, note.version])
  const version = history?.[selected]
  return <>
    <DialogTitle>Version history</DialogTitle>
    <DialogDescription>Created {date(note.createdAt)} · Version {note.version}</DialogDescription>
    {!version || !history ? <p>{failed ? "Couldn’t load versions" : history ? "No earlier versions" : "Loading…"}</p> : <>
      <select aria-label="Version" className="h-8 rounded-md border bg-background px-2" value={selected} onChange={e => setSelected(Number(e.target.value))}>
        {history.map((v, i) => <option key={v.version} value={i}>Version {v.version} · {date(v.editedAt)}</option>)}
      </select>
      <div className="max-h-[40dvh] overflow-auto">
        <h3 className="mb-2 text-lg font-semibold wrap-anywhere">{noteTitle(version)}</h3>
        <p className="whitespace-pre-wrap wrap-anywhere">{noteText(version.body)}</p>
      </div>
      <DialogFooter><Button variant="primary" onClick={() => restore(version)}>Restore version {version.version}</Button></DialogFooter>
    </>}
  </>
}

export type NotePosition = {
  view?: { id: string; top: number; title?: [number, number]; cursor?: { anchor: number; head: number } }
}

type Props = {
  position?: NotePosition
  note: Note
  book: Notebook
  openNote: (id: string) => void
  localGraph: () => void
  openCode?: () => void
  canAddToDo?: boolean
  reviewFacts: () => void
}

/** What he can do with a note, in one menu. */
function NoteMenu({ note, saving, exporting, trigger, pin, localGraph, download, toDo, show }: { note: Note; saving: boolean; exporting: boolean; trigger: Ref<HTMLButtonElement>; pin: () => void; localGraph: () => void; download: () => void; toDo?: () => void; show: (dialog: "history" | "trash") => void }) {
  const picked = useRef<"history" | "trash" | "todo">(undefined)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild><Button ref={trigger} variant="ghost" size="icon-sm" aria-label="Note options" title="Note options"><Ellipsis /></Button></DropdownMenuTrigger>
      {/* What he picks opens once the menu has handed focus back, so the window it opens keeps it. */}
      <DropdownMenuContent align="end" className="w-48" onCloseAutoFocus={() => {
        const action = picked.current
        picked.current = undefined
        if (action === "todo") toDo?.()
        else if (action) show(action)
      }}>
        {!note.trashed && <>
          {toDo && <DropdownMenuItem onSelect={() => { picked.current = "todo" }}><ListPlus />New to-do</DropdownMenuItem>}
          <DropdownMenuItem onSelect={pin}>{note.pinned ? <PinOff /> : <Pin />}{note.pinned ? "Unpin" : "Pin"}</DropdownMenuItem>
          <DropdownMenuItem onSelect={localGraph}><Network />Show in graph</DropdownMenuItem>
          <DropdownMenuItem disabled={saving} onSelect={() => { picked.current = "history" }}><History />Version history</DropdownMenuItem>
        </>}
        <DropdownMenuItem disabled={exporting} onSelect={download}><Download />Export as Markdown</DropdownMenuItem>
        {!note.trashed && <>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onSelect={() => { picked.current = "trash" }}><Trash2 />Move to Trash…</DropdownMenuItem>
        </>}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function useNoteTitle({ id, trashed }: Note, book: Notebook) {
  const text = useRef<ComponentRef<typeof NoteEditor>>(null)
  const title = useRef<HTMLInputElement>(null)
  /** Backspace brought him up and is still held, so it takes nothing from the title. */
  const held = useRef(false)
  const toTitle = (caret: number) => {
    title.current?.focus()
    title.current?.setSelectionRange(caret, caret)
  }
  const moveTitle = ({ from, to, tail, caret, back }: TitleMove) => {
    const now = title.current!.value
    // He may have changed the title since, so only the words that moved come back or go
    const next = now === from ? to : back ? now + tail : now.endsWith(tail) ? now.slice(0, now.length - tail.length) : now
    title.current!.value = next
    book.edit(id, { title: next })
    if (back) toTitle(now === from ? caret : now.length)
  }
  const titleKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (trashed || e.nativeEvent.isComposing || e.keyCode === 229) return
    if (e.key === "Backspace" && held.current && e.repeat) return e.preventDefault()
    held.current = false
    const { value, selectionEnd } = e.currentTarget
    if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "z" && text.current?.step(value, e.shiftKey)) return e.preventDefault()
    if (e.key !== "Enter" || e.metaKey || e.ctrlKey || e.altKey) return
    e.preventDefault()
    const at = selectionEnd ?? value.length, tail = value.slice(at)
    if (tail.trim()) text.current?.take(tail.trimStart(), 0, { from: value, to: value.slice(0, at), tail, caret: at })
    else text.current?.start()
  }
  const titlePaste = (e: ClipboardEvent<HTMLInputElement>) => {
    const words = e.clipboardData.getData("text/plain").replace(/\r\n?/g, "\n").replace(/^\s*\n/, "").trimEnd()
    const line = words.indexOf("\n")
    if (trashed || line < 0) return
    e.preventDefault()
    const { value, selectionStart, selectionEnd } = e.currentTarget
    const start = selectionStart ?? value.length, caret = selectionEnd ?? value.length, tail = value.slice(caret)
    let to = value.slice(0, start) + words.slice(0, line).trimEnd(), rest = words.slice(line + 1).replace(/^\s*\n/, "")
    if (to.length > titleLimit) {
      const space = to.lastIndexOf(" ", titleLimit)
      const cut = space > 0 ? space : /[\uD800-\uDBFF]/.test(to[titleLimit - 1]) ? titleLimit - 1 : titleLimit
      rest = to.slice(cut).trimStart() + "\n" + rest
      to = to.slice(0, cut)
    }
    text.current?.take(rest + tail, rest.length, { from: value, to, tail, caret })
  }
  return { text, title, held, toTitle, moveTitle, titleKey, titlePaste }
}

function TrashActions({ book, note }: { book: Notebook; note: Note }) {
  const [reviewed, review] = useState<Note>()
  const { canDelete, deleting, saves } = book.get()
  const busy = deleting === note.id
  const saved = note.version > 0 && !saves[note.id]
  const remove = async () => {
    if (reviewed !== note) return
    const error = await book.deletePermanently(reviewed)
    review(undefined)
    if (error && book.current()) toast.error(error)
  }
  return <>
    <Button variant="ghost" size="sm" disabled={busy} onClick={() => book.edit(note.id, { trashed: false })}><Undo2 />Restore</Button>
    {canDelete && <Dialog open={reviewed === note && saved} onOpenChange={open => { if (!busy) review(open ? note : undefined) }}>
      <DialogTrigger asChild>
        <Button variant="ghost" size="sm" className="text-destructive" disabled={!saved || !!deleting}>Delete permanently…</Button>
      </DialogTrigger>
      <DialogContent showCloseButton={false} className="max-h-[90dvh] overflow-y-auto sm:max-w-md">
        <DialogTitle>Delete this note forever?</DialogTitle>
        <div className="min-w-0">
          <p dir="auto" className="font-medium wrap-anywhere">{noteTitle(note)}</p>
          <p className="text-muted-foreground">{date(note.editedAt)}</p>
        </div>
        <DialogDescription>This removes all versions from this Mac. Saved facts and exported copies stay separate.</DialogDescription>
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={() => review(undefined)}>Cancel</Button>
          <Button variant="destructive" disabled={busy} onClick={() => void remove()}>{busy ? "Deleting…" : "Delete permanently"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>}
  </>
}

function useNotePosition(position: NotePosition | undefined, id: string, generation: number, { text, title }: ReturnType<typeof useNoteTitle>) {
  const page = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = page.current, input = title.current, editor = text.current
    if (!position || !el || !input || !editor) return
    const view = position.view
    if (view?.id === id) {
      if (view.title) {
        input.focus({ preventScroll: true })
        input.setSelectionRange(...view.title)
      } else if (view.cursor) editor.resume(view.cursor)
      el.scrollTop = view.top
    }
    return () => {
      position.view = {
        id, top: el.scrollTop, cursor: editor.cursor(),
        title: document.activeElement === input ? [input.selectionStart ?? 0, input.selectionEnd ?? 0] : undefined,
      }
    }
  }, [position, id, generation, text, title])
  return page
}

type ToDoDraft = {
  text: string
  attempt?: { command: Extract<Command, { type: "issue.create" }>; at: number }
  sending?: boolean
  error?: string
}

const retryFor = 86_400_000
const canRetryToDo = (at: number, now = Date.now()) => now >= at && now - at < retryFor

function NoteToDo({ book, id, draft, current, focusOptions }: { book: Notebook; id: string; draft: ToDoDraft; current: () => boolean; focusOptions: () => void }) {
  const input = useRef<HTMLInputElement>(null)
  const store = useStore()
  const keep = (value?: ToDoDraft) => book.toDos.set(id, value)
  const close = () => { keep(); focusOptions() }
  const add = async () => {
    const latest = book.toDos.get<ToDoDraft>(id)
    if (!current() || !latest?.text.trim() || latest.sending) return
    const at = Date.now()
    if (latest.attempt && !canRetryToDo(latest.attempt.at, at)) { keep({ ...latest }); return }
    let { attempt } = latest
    if (!attempt) {
      const { title, due } = quickTodo(latest.text.trim(), at)
      const dueDay = due === undefined || hasTime(due) ? null : isoDay(new Date(due))
      attempt = { at, command: { type: "issue.create", key: crypto.randomUUID(), title, dueDay, patch: { assignee: "me", ...(due !== undefined && { due }) } } }
    }
    const sending = { text: latest.text, attempt, sending: true }
    keep(sending)
    let error: string | undefined
    const result = await store.run(attempt.command, message => { error = message })
    if (!book.current() || book.toDos.get(id) !== sending) return
    if (result?.id) {
      const active = document.activeElement
      if (input.current && (active === document.body || input.current.form?.contains(active))) close()
      else keep()
      toast.success("To-do added")
    } else if (!latest.attempt && store.failure(attempt.command)) {
      keep({ text: latest.text, error: error ?? "To-do wasn’t added. Try again." })
    } else keep({ text: latest.text, attempt })
  }
  if (draft.attempt && !draft.sending) return <div className="mt-1 mb-2 flex flex-col gap-1.5">
    <input aria-label="New to-do" className="min-w-0 rounded-card border bg-card px-3 py-2 text-body" value={draft.text} readOnly />
    <p role="alert" className="text-small text-muted-foreground">Remy couldn’t confirm whether this to-do was added. Check To-dos before starting another.</p>
    <div className="flex items-center gap-2">
      {canRetryToDo(draft.attempt.at) && <Button size="xs" variant="primary" onClick={() => void add()}>Retry Add</Button>}
      <Button size="xs" variant="ghost" onClick={close}>Discard draft</Button>
    </div>
  </div>
  return <div className="mt-1 mb-2">
    <IssueEntry input={input} label="New to-do" title={draft.text} change={text => keep({ text })} add={add} cancel={close} adding={draft.sending} showCancel />
    {!draft.sending && (draft.error ? <p role="alert" className="mt-1 text-small text-muted-foreground">{draft.error}</p> :
      <p className="mt-1 text-small text-muted-foreground">If an earlier Add wasn’t confirmed, check To-dos before adding it again.</p>)}
  </div>
}

export function NoteDocument({ position, note, book, openNote, localGraph, openCode, canAddToDo, reviewFacts }: Props) {
  const { notes, saves } = book.get()
  const { id, trashed } = note
  const saving = saves[id]
  const client = useClient()
  const { features, connection, errors, writing, facts } = useRemyState()
  const [dialog, setDialog] = useState<"history" | "remember" | "trash" | "discard" | null>(null)
  const toDo = useSyncExternalStore(book.toDos.subscribe, () => book.toDos.get<ToDoDraft>(id))
  const options = useRef<HTMLButtonElement>(null)
  const current = () => book.current() && book.get().notes.some((n) => n.id === id && !n.trashed)
  const [selection, setSelection] = useState("")
  const [picked, setPicked] = useState("")
  // What he changed in the words he picked, there again when he picks the same ones
  const [fact, keepFact] = useWords<{ from: string; text: string }>("note:" + id + ":fact")
  const excerpt = fact?.from === picked ? fact.text : picked
  const fields = useNoteTitle(note, book)
  const { text, title, held, toTitle, moveTitle, titleKey, titlePaste } = fields
  const [generation, resetEditor] = useState(0)
  const page = useNotePosition(trashed ? undefined : position, id, generation, fields)
  const [exporting, setExporting] = useState(false)
  const normalized = excerpt.replace(/\s+/g, " ").trim()
  const available = connection === "online" && features.includes("memory.remember")
  const linked = trashed ? [] : backlinks(note, notes.filter(n => !n.trashed))
  const remember = async () => {
    if (!book.current() || !normalized || normalized.length > 500 || !available || writing.remember) return
    const result = await client.write({ type: "memory.remember", text: normalized, session: book.session }, "remember", "memory")
    if (book.current() && result?.remembered) {
      keepFact(undefined)
      setDialog(null)
      toast.success("Saved to Memory")
    }
  }
  const download = async () => {
    if (!book.current()) return
    setExporting(true)
    const result = await book.request({ op: "export", markdown: markdown(note) }).catch(() => null)
    if (!book.current()) return
    if (!result || "error" in result) toast.error("Couldn’t export this note")
    setExporting(false)
  }
  const saveError = saving && saving !== "saving"
  return (
    <article className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex min-h-8 flex-wrap items-center gap-0.5 text-muted-foreground">
        <span role="status" className="mr-auto text-[11px]" title={`Edited ${date(note.editedAt)}`}>
          {saveError ? "Not saved" : saving ? "Saving…" : "Saved"}
        </span>
        {trashed ? <TrashActions book={book} note={note} /> : <>
          {selection.trim() && <Button size="xs" variant="ghost" disabled={!available}
            title={!available ? "Memory unavailable" : "Save selected text to Memory"}
            onClick={() => { client.clearError("remember"); setPicked(selection.replace(/\s+/g, " ").trim()); setDialog("remember") }}>
            <Brain />Remember this
          </Button>}
        </>}
        <NoteMenu note={note} saving={Boolean(saving)} exporting={exporting} trigger={options} pin={() => book.edit(id, { pinned: !note.pinned })} localGraph={localGraph} download={() => void download()} show={setDialog}
          toDo={canAddToDo && !toDo ? () => { if (current()) book.toDos.set(id, { text: "" }) } : undefined} />
      </div>
      {canAddToDo && !trashed && toDo && <NoteToDo book={book} id={id} draft={toDo} current={current} focusOptions={() => options.current?.focus()} />}
      {saveError && <div role="alert" className="flex flex-wrap items-center gap-1 text-xs">
        {saving === "conflict" ? <>This note changed elsewhere.<Button size="xs" onClick={async () => {
          const copy = await book.recover(id)
          if (!book.current()) return
          if (copy) openNote(copy)
          else toast.error("Couldn’t recover these edits")
        }}>Keep both</Button></> : <>
          {saving === "invalid" ? "Check note size (4 MB) and links." : "Couldn’t save on this Mac."}
          <Button size="xs" onClick={() => void book.save(id)}>Retry</Button>
          <Button size="xs" variant="ghost" onClick={() => setDialog("discard")}>Discard edits</Button>
        </>}
      </div>}
      <div ref={page} className="min-h-0 flex-1 overflow-y-auto pt-2 pr-1 pb-12" onBlur={e => {
        if (!e.currentTarget.contains(e.relatedTarget) && saving === "saving") void book.save(id)
      }}>
        <input ref={title} aria-label="Note title" className="mb-2 w-full bg-transparent text-[26px] leading-tight font-semibold tracking-tight outline-none placeholder:text-faint focus-visible:underline decoration-ring/40 underline-offset-4" readOnly={trashed} value={note.title} placeholder="Untitled" maxLength={titleLimit} autoFocus={!note.version && !note.body} onChange={e => book.edit(id, { title: e.target.value })} onKeyDown={titleKey} onPaste={titlePaste} />
        <NoteEditor ref={text} historyKeys={!!position} key={trashed ? `trash:${note.version}:${note.editedAt}` : generation} body={note.body} readOnly={trashed} onChange={body => book.edit(id, { body })} onTitle={moveTitle} onBack={() => { held.current = true; toTitle(title.current!.value.length) }} onSelection={setSelection} />
        {!trashed && <div className="mt-5 flex flex-wrap items-center gap-2">
          <NoteLinks note={note} change={links => book.edit(id, { links })} openCode={openCode} />
        </div>}
        {linked.length > 0 && <details open className="mt-5">
          <summary className="cursor-pointer text-[12px] font-semibold">Backlinks · {linked.length}</summary>
          {linked.map(n => <button key={n.id} className="block max-w-full truncate py-1 text-left text-muted-foreground hover:underline" onClick={() => openNote(n.id)}>{noteTitle(n)}</button>)}
        </details>}
      </div>
      <Dialog open={!!dialog} onOpenChange={open => { if (!open && !writing.remember) setDialog(null) }}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-md">
          {dialog === "remember" && <>
            <DialogTitle>Save to Memory?</DialogTitle>
            <DialogDescription>Remy will use this fact in conversations. It stays in Memory if you trash the note.</DialogDescription>
            <Textarea aria-label="Fact preview" className="max-h-[35dvh]" value={excerpt} onChange={e => keepFact(e.target.value === picked ? undefined : { from: picked, text: e.target.value })} disabled={writing.remember} />
            <span className="text-xs text-muted-foreground">{normalized.length} / 500</span>
            {errors.remember && <p role="alert">{errors.remember}</p>}
            <DialogFooter>
              <Button variant="ghost" disabled={writing.remember} onClick={() => { keepFact(undefined); setDialog(null) }}>Cancel</Button>
              <Button variant="primary" disabled={!available || !normalized || normalized.length > 500 || writing.remember} onClick={remember}>Save fact</Button>
            </DialogFooter>
          </>}
          {dialog === "trash" && <>
            <DialogTitle>Move to Trash?</DialogTitle>
            <DialogDescription>Saved facts and exported copies stay separate. You can restore the note from Trash.</DialogDescription>
            <DialogFooter>
              {facts.some(f => f.fromNote) && <Button variant="ghost" onClick={reviewFacts}>Review facts</Button>}
              <Button variant="ghost" onClick={() => setDialog(null)}>Cancel</Button>
              <Button variant="destructive" onClick={() => { book.edit(id, { trashed: true }); setDialog(null); void book.save(id) }}>Move to Trash</Button>
            </DialogFooter>
          </>}
          {dialog === "discard" && <>
            <DialogTitle>Discard unsaved edits?</DialogTitle>
            <DialogDescription>This can’t be undone.</DialogDescription>
            <DialogFooter>
              <Button variant="ghost" onClick={() => setDialog(null)}>Cancel</Button>
              <Button variant="destructive" onClick={() => { book.discard(id); resetEditor(generation + 1); setSelection(""); setDialog(null) }}>Discard</Button>
            </DialogFooter>
          </>}
          {dialog === "history" && <Revisions book={book} note={note} restore={({ title, body, pinned, links }) => {
            book.edit(id, { title, body, pinned, links })
            resetEditor(generation + 1)
            setSelection("")
            setDialog(null)
            void book.save(id)
          }} />}
        </DialogContent>
      </Dialog>
    </article>
  )
}
