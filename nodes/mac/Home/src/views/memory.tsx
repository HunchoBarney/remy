import { useEffect, useMemo, useRef, useState } from "react"
import { AnimatePresence } from "@/components/in-place"
import { MovingRow } from "@/components/moving-row"
import NumberFlow from "@number-flow/react"
import { Pencil, Plus, Search, X } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { Switch } from "@/components/ui/switch"
import { Skeleton } from "@/components/ui/skeleton"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"
import { Empty } from "@/components/cards"
import { InlineError } from "@/components/inline-error"
import { Unsaved } from "@/components/unsaved"
import type { RemyState } from "@/bridge/client"
import { isNative } from "@/bridge/native"
import type { Fact, FactKind } from "@/bridge/types"
import { ago } from "@/lib/format"
import { useWords } from "@/hooks/use-words"
import { cn } from "@/lib/utils"
import { useClient, useRemyState } from "@/state"

const groups: { kind: FactKind; label: string }[] = [
  { kind: "preference", label: "Preferences" },
  { kind: "person", label: "People" },
  { kind: "place", label: "Places" },
  { kind: "routine", label: "Routines" },
  { kind: "note", label: "Other facts" },
]

function factSession(state: RemyState) {
  if (!state.loaded.memory || state.connection !== "online" || !state.features.includes("memory.remember")) return
  return isNative() ? state.settings?.notes_session : "preview"
}

function AddFact({ session, onSaved }: { session?: string; onSaved: () => void }) {
  const client = useClient()
  const { homeGeneration, errors, writing, connection, loaded } = useRemyState()
  const saving = writing["add-fact"]
  const [draft, setDraft] = useState<string | null>(null)
  const text = draft?.trim().replace(/\s+/g, " ") ?? ""
  const tooLong = text.length > 500
  const unavailable = connection !== "online" ? "Connect to add facts." : "Adding facts is unavailable."
  const save = async () => {
    if (!session || !text || tooLong || client.state.homeGeneration !== homeGeneration || factSession(client.state) !== session) return
    const result = await client.write({ type: "memory.remember", text, session }, "add-fact", "memory")
    if (result?.remembered && client.state.homeGeneration === homeGeneration) {
      setDraft(null)
      onSaved()
      toast.success("Fact saved")
    }
  }
  return (
    <Dialog open={draft !== null} onOpenChange={(open) => {
      if (client.state.homeGeneration !== homeGeneration || client.state.writing["add-fact"]) return
      client.clearError("add-fact")
      setDraft(open ? "" : null)
    }}>
      <DialogTrigger asChild>
        <Button size="lg" disabled={!session || saving}><Plus />Add fact</Button>
      </DialogTrigger>
      {!session && loaded.memory && draft === null && <p className="basis-full text-small text-muted-foreground">{unavailable}</p>}
      <DialogContent showCloseButton={!saving} className="max-h-[90dvh] overflow-y-auto sm:max-w-md">
        <DialogTitle>Add fact</DialogTitle>
        <DialogDescription>Remy will use this fact in conversations.</DialogDescription>
        <Textarea
          aria-label="Fact"
          placeholder="What should Remy remember?"
          className="max-h-[35dvh]"
          value={draft ?? ""}
          disabled={saving}
          aria-invalid={tooLong}
          onChange={(e) => {
            if (errors["add-fact"]) client.clearError("add-fact")
            setDraft(e.target.value)
          }}
        />
        <span className={cn("text-small text-muted-foreground", tooLong && "text-destructive")}>{text.length} / 500</span>
        {!session && <p role="status">{unavailable}</p>}
        {errors["add-fact"] && <p role="alert" className="wrap-anywhere text-destructive">{errors["add-fact"]}</p>}
        <DialogFooter>
          <Button variant="ghost" disabled={saving} onClick={() => setDraft(null)}>Cancel</Button>
          <Button variant="primary" disabled={!session || !text || tooLong || saving} onClick={save}>{saving ? "Saving…" : "Save fact"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function FactRow({ fact, onForget, onSaved, onMakeNote }: { fact: Fact; onForget: (fact: Fact) => void; onSaved: () => void; onMakeNote?: (text: string) => void }) {
  const client = useClient()
  const { errors, writing, homeGeneration } = useRemyState()
  const [editing, setEditing] = useState(false)
  const target = `fact-${fact.id}`
  const [typed, keep] = useWords<string>("fact:" + fact.id)
  const draft = typed ?? fact.text
  /** What was here when he began this edit, put back on Escape. */
  const before = useRef(typed)
  const attempted = errors[target] ? typed : undefined
  const discard = () => {
    if (client.state.homeGeneration !== homeGeneration) return
    keep(undefined)
    client.clearError(target)
  }
  const save = async (value: string) => {
    setEditing(false)
    const text = value.trim()
    if (client.state.homeGeneration !== homeGeneration || client.state.writing[target]) return
    if (!text || text === fact.text) return discard()
    keep(value)
    const saved = await client.write({ type: "memory.update", fact: fact.id, text }, target, "memory")
    if (saved && client.state.homeGeneration === homeGeneration) {
      keep(undefined)
      onSaved()
    }
  }
  return (
    <div data-fact={fact.id} tabIndex={-1} className="group rounded-lg px-2.5 py-2 transition-colors focus:bg-muted/70 hover:bg-muted/60">
      {editing ? (
        <Input
          autoFocus
          value={draft}
          onChange={(e) => keep(e.target.value === fact.text ? undefined : e.target.value)}
          onBlur={() => draft === attempted ? setEditing(false) : void save(draft)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) void save(draft)
            if (e.key === "Escape") { e.stopPropagation(); keep(before.current); setEditing(false) }
          }}
          aria-label="Edit fact"
          className="h-8 text-body"
        />
      ) : (
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <p className="text-body text-pretty wrap-anywhere">{fact.text}</p>
            <p className="mt-0.5 text-small text-muted-foreground">{fact.source === "learned" ? "Learned" : "Saved"} · {ago(fact.at)}</p>
          </div>
          {onMakeNote && <Button size="xs" variant="ghost" className="shrink-0 text-muted-foreground" onClick={() => onMakeNote(fact.text)}>Make a note</Button>}
          <div className="flex shrink-0 gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
            <Button size="icon-xs" variant="ghost" aria-label={`Edit “${fact.text}”`} disabled={writing[target]} onClick={() => { before.current = typed; setEditing(true) }}><Pencil /></Button>
            <Button size="icon-xs" variant="ghost" aria-label={`Forget “${fact.text}”`} disabled={writing[target]} onClick={() => onForget(fact)}><X /></Button>
          </div>
        </div>
      )}
      {!editing && !errors[target] && !writing[target] && typed !== undefined && typed.trim() !== fact.text && <div className="mt-1.5"><p className="mb-1 text-body text-pretty wrap-anywhere">{typed}</p><Unsaved onSave={() => void save(typed)} onDrop={discard} /></div>}
      {!editing && errors[target] && <InlineError message={errors[target]} onRetry={attempted ? () => void save(attempted) : undefined} onDismiss={discard} />}
    </div>
  )
}

export function Memory({ onMakeNote, target }: { onMakeNote?: (text: string) => void; target?: { id: string } } = {}) {
  const client = useClient()
  const state = useRemyState()
  const { facts, memorySearch, learning, loaded, errors, connection, writing, homeGeneration } = state
  const session = factSession(state)
  const [query, setQuery] = useState("")
  const [editRevision, setEditRevision] = useState(0)
  const [selectedId, setSelectedId] = useState(target?.id)
  const selected = facts.find((fact) => fact.id === selectedId)
  const list = useRef<HTMLDivElement>(null)
  const arriving = useRef(target?.id)
  const [doomed, setDoomed] = useState<Fact | "all" | null>(null)
  const offline = connection === "offline"
  const q = query.trim()

  useEffect(() => {
    setQuery("")
    setSelectedId(target?.id)
    arriving.current = target?.id
  }, [target])

  useEffect(() => {
    if (!arriving.current || selected?.id !== arriving.current) return
    const row = [...list.current?.querySelectorAll<HTMLElement>("[data-fact]") ?? []].find((el) => el.dataset.fact === arriving.current)
    if (!row) return
    arriving.current = undefined
    row.focus()
  })

  useEffect(() => {
    if (!q || offline) return
    const search = setTimeout(() => {
      if (client.state.homeGeneration === homeGeneration) client.searchMemory(q)
    }, 200)
    return () => {
      clearTimeout(search)
      if (client.state.homeGeneration !== homeGeneration) return
      client.searchMemory("")
      if (client.state.errors["memory-search"]) client.clearError("memory-search")
    }
  }, [client, q, offline, editRevision, homeGeneration])

  const failed = q && !offline && errors["memory-search"]
  const retry = () => {
    if (client.state.homeGeneration === homeGeneration && client.state.errors["memory-search"]) client.searchMemory(q)
  }
  const results = memorySearch?.query === q ? memorySearch.facts : undefined
  const visible = useMemo(() => {
    if (selected) return [selected]
    if (!q) return facts
    return results ?? facts.filter((f) => f.text.toLowerCase().includes(q.toLowerCase()))
  }, [facts, results, q, selected])

  const forget = async () => {
    if (!doomed || client.state.homeGeneration !== homeGeneration || client.state.writing["memory-forget"]) return
    const result = await client.write({ type: "memory.forget", ...(doomed === "all" ? { ids: "all" as const, confirmChats: true as const } : { ids: [doomed.id] }) }, "memory-forget", "memory")
    if (client.state.homeGeneration !== homeGeneration) return
    const later = result?.pending ? " Removing from long-term memory…" : ""
    if (doomed === "all" && result?.forgotten !== undefined) {
      if (result.chatsForgotten) toast.success(`Saved memories and personal chats deleted here.${later}`)
      else toast.error(`Saved memories deleted here. I couldn’t confirm all personal chats were deleted.${later}`)
    } else if (result?.forgotten) toast.success(`Forgotten here.${later}`)
  }

  return (
    <div className="mx-auto w-full max-w-[680px] px-8 pt-2 pb-10">

      <div className="mt-4 flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <label htmlFor="learning" className="text-body font-medium">Learn from conversations</label>
          <p className="mt-0.5 text-small leading-[17px] text-muted-foreground">
            {learning ? "Remy can save preferences and names it hears." : session ? "Paused. You can still save facts yourself." : "Paused."}
          </p>
          <InlineError message={errors.learning} onDismiss={() => client.clearError("learning")} />
        </div>
        <Switch id="learning" checked={learning} disabled={!loaded.memory || offline} onCheckedChange={(on) => client.send({ type: "memory.learning", on }, "learning")} />
      </div>

      <div className="mt-5 flex flex-wrap items-center gap-2">
        <div className="relative min-w-32 flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input type="search" value={selected?.text ?? query} onChange={(e) => { setSelectedId(undefined); setQuery(e.target.value) }} placeholder="Search memory" aria-label="Search memory" className="h-8 pl-8 text-body" disabled={!loaded.memory} />
        </div>
        <AddFact key={state.settings?.notes_session} session={session} onSaved={() => { setSelectedId(undefined); setQuery("") }} />
      </div>
      {failed && <InlineError message={visible.length ? "Memory search failed. Local matches only." : "Memory search failed."} onRetry={retry} />}
      {q && offline && visible.length > 0 && <p role="status" className="mt-2 text-small text-muted-foreground">Offline · Local matches only</p>}

      <div ref={list} className="mt-6">
        {offline && visible.length === 0 ? (
          <Empty>Offline</Empty>
        ) : !loaded.memory ? (
          !errors["load-memory"] && <div className="space-y-2">{[0, 1, 2, 3, 4].map((i) => <Skeleton key={i} className="h-10 rounded-lg" />)}</div>
        ) : facts.length === 0 && !q ? (
          <Empty>Nothing yet</Empty>
        ) : visible.length === 0 ? (
          !failed && <Empty><span role="status">{results ? "No matches" : "Searching…"}</span></Empty>
        ) : (
          <div className="space-y-6">
            {groups.map(({ kind, label }) => {
              const items = visible.filter((f) => f.kind === kind)
              if (!items.length) return null
              return (
                <section key={kind} aria-label={label}>
                  <h2 className="mb-1 flex items-center gap-1.5 px-2.5 text-small font-semibold text-muted-foreground">
                    {label} <span className="font-normal text-faint"><NumberFlow value={items.length} /></span>
                  </h2>
                  <div>
                    <AnimatePresence initial={false}>
                      {items.map((fact) => (
                        <MovingRow key={fact.id}>
                          <FactRow fact={fact} onForget={setDoomed} onMakeNote={onMakeNote} onSaved={() => setEditRevision((n) => n + 1)} />
                        </MovingRow>
                      ))}
                    </AnimatePresence>
                  </div>
                </section>
              )
            })}
          </div>
        )}
        {!offline && <InlineError message={errors["load-memory"]} onRetry={() => client.loadMemory()} />}
      </div>

      {loaded.memory && !offline && (
        <div className={cn("mt-8 flex items-center justify-end border-t pt-4")}>
          <Button size="sm" variant="destructive" className="rounded-full px-3" disabled={writing["memory-forget"]} onClick={() => setDoomed("all")}>Forget everything</Button>
        </div>
      )}
      <AlertDialog open={doomed !== null} onOpenChange={(open) => !open && setDoomed(null)}>
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle>{doomed === "all" ? "Forget everything?" : "Forget this memory?"}</AlertDialogTitle>
            <AlertDialogDescription>{doomed === "all"
              ? "Deletes saved memories, earlier chats and standalone chats with Remy. Chats with files or linked work, bot conversations and imported chats stay."
              : "Deletes this memory and may remove entire saved chat messages that mention it."} Notes on this Mac stay intact.</AlertDialogDescription>
          </AlertDialogHeader>
          {doomed && doomed !== "all" && <p className="text-body break-words">{doomed.text}</p>}
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" disabled={writing["memory-forget"]} onClick={forget}>{doomed === "all" ? "Forget everything" : "Forget memory"}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <InlineError message={errors["memory-forget"]} onDismiss={() => client.clearError("memory-forget")} />
    </div>
  )
}
