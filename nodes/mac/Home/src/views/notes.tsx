import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from "react"
import { ChevronLeft, List, Network, Search, Trash2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { NewButton } from "@/components/new-button"
import { Input } from "@/components/ui/input"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { matchingNotes, noteText, noteTitle, useNotebook, type Note } from "@/bridge/notes"
import { useAskedNew } from "@/lib/ask-new"
import { useRemyState } from "@/state"
import { cn } from "@/lib/utils"
import { Memory } from "./memory"
import { NoteDocument, type NotePosition } from "./note-document"

const MemoryGraph = lazy(() => import("./memory-graph").then(m => ({ default: m.MemoryGraph })))
type Target = { id: string; tab?: "notes" | "memory"; query?: string }
type Visit = {
  tab: string
  query: string
  trash: boolean
  expanded: boolean
  id?: string
  graph: boolean
  focus?: string
  fact?: { id: string }
  position: NotePosition
}
type Props = { entry?: { resumeNotes?: true }; target?: Target; showingNote?: (read: () => string | undefined) => () => void; openCode?: () => void; canAddToDo?: boolean }

function section(note: Note) {
  if (note.pinned) return "Pinned"
  const day = new Date(note.editedAt).toDateString()
  const today = new Date()
  if (day === today.toDateString()) return "Today"
  today.setDate(today.getDate() - 1)
  return day === today.toDateString() ? "Yesterday" : "Earlier"
}

export function NotesView(props: Props) {
  const { settings } = useRemyState()
  return <Workspace key={settings?.notes_session} {...props} />
}

function Workspace({ entry, target, showingNote, openCode, canAddToDo }: Props) {
  const { book, notes, status, saves } = useNotebook()
  const { facts } = useRemyState()
  const [tab, setTab] = useState("notes")
  const [graph, setGraph] = useState(true)
  const [focus, setFocus] = useState<string>()
  const [fact, setFact] = useState<{ id: string }>()
  const [selected, select] = useState<string>()
  const [query, setQuery] = useState("")
  const [trash, setTrash] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const visible = matchingNotes(notes, query, trash)
  const note = notes.find(n => n.id === selected && n.trashed === trash) ?? visible[0]
  useEffect(() => { select(note?.id) }, [note?.id])
  const openNote = (id: string) => {
    select(id)
    setQuery("")
    setTrash(false)
    setTab("notes")
    setExpanded(true)
  }
  const showFacts = (id?: string) => {
    setFact(id ? { id } : undefined)
    setTab("memory")
    setGraph(false)
  }
  const [visits] = useState(() => new WeakMap<object, Visit>())
  const [opened, setOpened] = useState<{ destination?: object; position?: NotePosition }>({})
  const destination = entry ?? target
  const { position } = opened
  if (opened.destination !== destination) {
    const saved = entry && visits.get(entry)
    const resume = entry?.resumeNotes && opened.destination
    setOpened({ destination, position: entry && (saved?.position ?? (resume ? { ...position } : {})) })
    if (saved) {
      setTab(saved.tab)
      setQuery(saved.query)
      setTrash(saved.trash)
      setExpanded(saved.expanded)
      select(saved.id)
      setGraph(saved.graph)
      setFocus(saved.focus)
      setFact(saved.fact)
    } else if (!resume && target) {
      if (target.tab === "notes") {
        openNote(target.id)
        setQuery(target.query ?? "")
        setExpanded(!!target.id)
      } else showFacts(target.id)
    }
  }
  const id = note?.id ?? selected
  useLayoutEffect(() => {
    if (entry && position) visits.set(entry, { tab, query, trash, expanded, id, graph, focus, fact, position })
  }, [entry, visits, position, tab, query, trash, expanded, id, graph, focus, fact])
  const pane = useRef<HTMLDivElement>(null)
  const displayed = status === "ready" && tab === "notes" && !trash && !query ? note?.id : undefined
  useLayoutEffect(() => {
    if (!displayed) return
    return showingNote?.(() => {
      const wide = pane.current?.closest('[data-shell="notes"][data-room~="610"]')
      return expanded || wide ? displayed : undefined
    })
  }, [displayed, expanded, showingNote])
  const create = (text = "") => {
    if (status !== "ready") return
    const current = notes.find(n => n.id === selected && !n.trashed)
    if (!text && current && !current.title && !current.body && !current.links.length) return openNote(current.id)
    openNote(book.create(text))
  }
  useAskedNew(status !== "initial" && status !== "loading" && "note", create)
  return (
    <Tabs data-memory-canvas={tab === "memory" && graph ? "" : undefined} className={cn("h-full min-h-0 gap-3 px-5 pb-3", tab === "memory" && graph && "gap-0 px-0 pb-0")} value={tab} onValueChange={setTab}>
      <div className={cn("flex flex-wrap items-center gap-2", tab === "memory" && graph && "px-5 pb-2")}>
        <TabsList aria-label="Notes and Memory">
          <TabsTrigger value="notes" className="px-4">Notes</TabsTrigger>
          <TabsTrigger value="memory" className="px-4">Memory</TabsTrigger>
        </TabsList>
        {tab === "memory" && <div className="flex items-center">
          <Button size="xs" variant={graph ? "secondary" : "ghost"} aria-pressed={graph} onClick={() => { setFocus(undefined); setGraph(true) }}><Network />Graph</Button>
          <Button size="xs" variant={!graph ? "secondary" : "ghost"} aria-pressed={!graph} onClick={() => showFacts()}><List />Facts</Button>
        </div>}
        {(tab === "memory" || (expanded && note)) && <NewButton small label="New note" className={cn("ml-auto", tab === "notes" && "group-data-[room~=610]/view:hidden")} disabled={status !== "ready"} onClick={() => create()} />}
      </div>
      <TabsContent value="memory" className="relative min-h-0 overflow-auto">
        {graph ? <Suspense fallback={<p>Loading…</p>}>
          <MemoryGraph notes={notes} facts={facts} focus={focus} onNote={openNote} onFact={showFacts} />
        </Suspense> : <Memory target={fact} onMakeNote={status === "ready" ? create : undefined} />}
      </TabsContent>
      <TabsContent value="notes" className="flex min-h-0 gap-6 group-data-[room~=800]/view:gap-10">
        {!book.session ? <p>Sign in to open notes.</p> : status === "error" ? <div role="alert">
          Couldn’t open notes. <Button size="sm" onClick={() => void book.load()}>Retry</Button>
        </div> : status !== "ready" ? <p>Loading…</p> : <>
          <div className={cn("flex w-full min-w-0 flex-col group-data-[room~=610]/view:w-[27%]", expanded && note && "group-not-data-[room~=610]/view:hidden")}>
            <NewButton label="New note" className="mb-2" onClick={() => create()} />
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input type="search" placeholder="Search notes" aria-label="Search notes" value={query} onChange={e => { select(undefined); setQuery(e.target.value) }} className="h-8 bg-background/75 pl-8 text-[13px]" />
            </div>
            <div className="min-h-0 flex-1 overflow-auto [scrollbar-width:thin]">
              {visible.length === 0 && <p className="mt-5 text-muted-foreground">{query ? "No matches" : trash ? "Trash is empty" : "No notes yet"}</p>}
              {visible.map((n, i) => {
                const heading = section(n)
                const snippet = noteText(n.body).replace(/!\[[^\]]*]\(\)/g, "").replace(/[#*_`]/g, "").trim().slice(0, 120)
                const image = n.body.match(/!\[[^\]]*\]\((data:image\/(?:jpeg|png|webp);base64,[\w+/=]+)\)/i)?.[1]
                return <div key={n.id}>
                  {(!i || heading !== section(visible[i - 1])) && <h2 className="mt-4 mb-1 px-2 text-[12px] font-semibold">{heading}</h2>}
                  <button aria-current={note?.id === n.id} className="flex w-full items-center gap-2 rounded-[10px] px-2.5 py-2.5 text-left hover:bg-foreground/5 aria-current:bg-foreground/[.08]" onClick={() => { select(n.id); setExpanded(true) }}>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[13px] font-semibold">{noteTitle(n)}</span>
                      <span className="mt-0.5 block truncate text-[12px] text-muted-foreground">
                        {saves[n.id] && saves[n.id] !== "saving" ? "Not saved · " : ""}{snippet && snippet !== noteTitle(n) ? snippet : new Date(n.editedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
                      </span>
                    </span>
                    {image && <img src={image} alt="" className="size-10 rounded-md object-cover" />}
                  </button>
                </div>
              })}
            </div>
            <Button size="sm" variant="ghost" className="mt-2 justify-start text-muted-foreground" onClick={() => { setTrash(!trash); setQuery(""); select(undefined); setExpanded(false) }}>
              {trash ? <><ChevronLeft />All notes</> : <><Trash2 />Trash</>}
            </Button>
          </div>
          {note && <div ref={pane} className={cn("flex min-w-0 flex-1 flex-col", !expanded && "group-not-data-[room~=610]/view:hidden")}>
            <Button variant="ghost" size="xs" className="w-fit group-data-[room~=610]/view:hidden" onClick={() => setExpanded(false)}><ChevronLeft />{trash ? "Trash" : "Notes"}</Button>
            <NoteDocument key={note.id} position={position} note={note} book={book} openNote={openNote} openCode={openCode} canAddToDo={canAddToDo} reviewFacts={() => showFacts()} localGraph={() => {
              setFocus(note.id)
              setTab("memory")
              setGraph(true)
            }} />
          </div>}
        </>}
      </TabsContent>
    </Tabs>
  )
}
