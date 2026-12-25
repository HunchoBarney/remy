import { useEffect, useRef, useState, type ClipboardEvent, type ComponentRef, type KeyboardEvent } from "react"
import { Brain, Download, History, Network, Pin, PinOff, Trash2, Undo2 } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog"
import { Textarea } from "@/components/ui/textarea"
import { NoteEditor, type TitleMove } from "@/components/note-editor"
import { markdown, noteText, noteTitle, type Note, type Notebook } from "@/bridge/notes"
import { backlinks } from "@/lib/note-graph"
import { useWords } from "@/hooks/use-words"
import { useClient, useRemyState } from "@/state"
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

type Props = {
  note: Note
  book: Notebook
  openNote: (id: string) => void
  localGraph: () => void
  openCode?: () => void
  reviewFacts: () => void
}

export function NoteDocument({ note, book, openNote, localGraph, openCode, reviewFacts }: Props) {
  const { notes, saves } = book.get()
  const { id, trashed } = note
  const saving = saves[id]
  const client = useClient()
  const { features, connection, errors, writing, facts } = useRemyState()
  const [dialog, setDialog] = useState<"history" | "remember" | "trash" | "discard" | null>(null)
  const [selection, setSelection] = useState("")
  const [picked, setPicked] = useState("")
  // What he changed in the words he picked, there again when he picks the same ones
  const [fact, keepFact] = useWords<{ from: string; text: string }>("note:" + id + ":fact")
  const excerpt = fact?.from === picked ? fact.text : picked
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
  const [generation, resetEditor] = useState(0)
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
          {saveError ? "Not saved" : saving ? "Saving…" : `Saved · v${note.version}`}
        </span>
        {trashed ? <Button variant="ghost" size="sm" onClick={() => book.edit(id, { trashed: false })}><Undo2 />Restore</Button> : <>
          <Button size="xs" variant="ghost" disabled={!selection.trim() || !available}
            title={!available ? "Memory unavailable" : "Save selected text to Memory"}
            onClick={() => { client.clearError("remember"); setPicked(selection.replace(/\s+/g, " ").trim()); setDialog("remember") }}>
            <Brain />Remember this
          </Button>
          <Button variant="ghost" size="icon-sm" aria-label={note.pinned ? "Unpin" : "Pin"} title={note.pinned ? "Unpin" : "Pin"} onClick={() => book.edit(id, { pinned: !note.pinned })}>{note.pinned ? <PinOff /> : <Pin />}</Button>
          <Button variant="ghost" size="icon-sm" aria-label="Local graph" title="Local graph" onClick={localGraph}><Network /></Button>
          <Button variant="ghost" size="icon-sm" aria-label="Version history" title="Version history" disabled={!!saving} onClick={() => setDialog("history")}><History /></Button>
          <Button variant="ghost" size="icon-sm" aria-label="Move to Trash" title="Move to Trash" onClick={() => setDialog("trash")}><Trash2 /></Button>
        </>}
        <Button variant="ghost" size="icon-sm" aria-label="Export Markdown" title="Export Markdown" disabled={exporting} onClick={download}><Download /></Button>
      </div>
      {saveError && <div role="alert" className="flex flex-wrap items-center gap-1 text-xs">
        {saving === "conflict" ? <>A newer version exists.<Button size="xs" onClick={async () => {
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
      <div className="min-h-0 flex-1 overflow-y-auto pt-2 pr-1 pb-12" onBlur={e => {
        if (!e.currentTarget.contains(e.relatedTarget) && saving === "saving") void book.save(id)
      }}>
        <input ref={title} aria-label="Note title" className="mb-2 w-full bg-transparent text-[26px] leading-tight font-semibold tracking-tight outline-none placeholder:text-faint focus-visible:underline decoration-ring/40 underline-offset-4" readOnly={trashed} value={note.title} placeholder="Untitled" maxLength={titleLimit} autoFocus={!note.version && !note.body} onChange={e => book.edit(id, { title: e.target.value })} onKeyDown={titleKey} onPaste={titlePaste} />
        <NoteEditor ref={text} key={generation} body={note.body} readOnly={trashed} onChange={body => book.edit(id, { body })} onTitle={moveTitle} onBack={() => { held.current = true; toTitle(title.current!.value.length) }} onSelection={setSelection} />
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
