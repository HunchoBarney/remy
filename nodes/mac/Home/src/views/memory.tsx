import { useEffect, useMemo, useRef, useState } from "react"
import { AnimatePresence, motion } from "motion/react"
import NumberFlow from "@number-flow/react"
import { Pencil, Search, X } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { Skeleton } from "@/components/ui/skeleton"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"
import { Empty } from "@/components/cards"
import { InlineError } from "@/components/inline-error"
import { Unsaved } from "@/components/unsaved"
import type { Fact, FactKind } from "@/bridge/types"
import { ago } from "@/lib/format"
import { useWords } from "@/hooks/use-words"
import { cn } from "@/lib/utils"
import { spring, useClient, useRemyState } from "@/state"

const groups: { kind: FactKind; label: string }[] = [
  { kind: "preference", label: "Preferences" },
  { kind: "person", label: "People" },
  { kind: "place", label: "Places" },
  { kind: "routine", label: "Routines" },
  { kind: "note", label: "Notes" },
]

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
    <div data-fact={fact.id} tabIndex={-1} className="group rounded-lg px-2.5 py-2 transition-colors duration-150 focus:bg-muted/70 hover:bg-muted/60">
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
          className="h-8 text-[13px]"
        />
      ) : (
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <p className="text-[13px] leading-[18px] text-pretty wrap-anywhere">{fact.text}</p>
            <p className="mt-0.5 text-[11px] text-muted-foreground">{fact.fromNote ? "From note" : fact.source === "learned" ? "Learned" : "Saved"} · {ago(fact.at)}</p>
          </div>
          {onMakeNote && <Button size="xs" variant="ghost" className="shrink-0 text-muted-foreground" onClick={() => onMakeNote(fact.text)}>Make a note</Button>}
          <div className="flex shrink-0 gap-0.5 opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100">
            <Button size="icon-xs" variant="ghost" aria-label={`Edit “${fact.text}”`} disabled={writing[target]} onClick={() => { before.current = typed; setEditing(true) }}><Pencil /></Button>
            <Button size="icon-xs" variant="ghost" aria-label={`Forget “${fact.text}”`} disabled={writing[target]} onClick={() => onForget(fact)}><X /></Button>
          </div>
        </div>
      )}
      {!editing && !errors[target] && !writing[target] && typed !== undefined && typed.trim() !== fact.text && <div className="mt-1.5"><p className="mb-1 text-[13px] leading-[18px] text-pretty wrap-anywhere">{typed}</p><Unsaved onSave={() => void save(typed)} onDrop={discard} /></div>}
      {!editing && errors[target] && <InlineError message={errors[target]} onRetry={attempted ? () => void save(attempted) : undefined} onDismiss={discard} />}
    </div>
  )
}

export function Memory({ onMakeNote, target }: { onMakeNote?: (text: string) => void; target?: { id: string } } = {}) {
  const client = useClient()
  const { facts, memorySearch, learning, loaded, errors, connection, writing, homeGeneration } = useRemyState()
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
    const result = await client.write({ type: "memory.forget", ids: doomed === "all" ? "all" : [doomed.id] }, "memory-forget", "memory")
    if (client.state.homeGeneration !== homeGeneration) return
    const later = result?.pending ? " Removing from long-term memory…" : ""
    if (doomed === "all" && result?.forgotten !== undefined) toast.success(`Saved memory and chat history deleted here.${later}`)
    else if (result?.forgotten) toast.success(`Forgotten here.${later}`)
  }

  return (
    <div className="mx-auto w-full max-w-[680px] px-8 pt-2 pb-10">

      <div className="mt-4 flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <label htmlFor="learning" className="text-[13px] font-medium">Learn from conversations</label>
          <p className="mt-0.5 text-[12px] leading-[17px] text-muted-foreground">
            {learning ? "Remy can save preferences and names it hears." : "Paused. You can still save facts yourself."}
          </p>
          <InlineError message={errors.learning} onDismiss={() => client.clearError("learning")} />
        </div>
        <Switch id="learning" checked={learning} disabled={!loaded.memory || offline} onCheckedChange={(on) => client.send({ type: "memory.learning", on }, "learning")} />
      </div>

      <div className="relative mt-5">
        <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
        <Input type="search" value={selected?.text ?? query} onChange={(e) => { setSelectedId(undefined); setQuery(e.target.value) }} placeholder="Search memory" aria-label="Search memory" className="h-8 pl-8 text-[13px]" disabled={!loaded.memory} />
      </div>
      {failed && <InlineError message={visible.length ? "Memory search failed. Local matches only." : "Memory search failed."} onRetry={retry} />}
      {q && offline && visible.length > 0 && <p role="status" className="mt-2 text-xs text-muted-foreground">Offline · Local matches only</p>}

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
                  <h2 className="mb-1 flex items-center gap-1.5 px-2.5 text-[11.5px] font-semibold text-muted-foreground">
                    {label} <span className="font-normal text-faint"><NumberFlow value={items.length} /></span>
                  </h2>
                  <motion.div layout className="-mx-0">
                    <AnimatePresence initial={false}>
                      {items.map((fact) => (
                        <motion.div layout key={fact.id} initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }} transition={spring}>
                          <FactRow fact={fact} onForget={setDoomed} onMakeNote={onMakeNote} onSaved={() => setEditRevision((n) => n + 1)} />
                        </motion.div>
                      ))}
                    </AnimatePresence>
                  </motion.div>
                </section>
              )
            })}
          </div>
        )}
        {!offline && <InlineError message={errors["load-memory"]} onRetry={() => client.loadMemory()} />}
      </div>

      {loaded.memory && facts.length > 0 && (
        <div className={cn("mt-8 flex items-center justify-end border-t pt-4")}>
          <Button size="sm" variant="destructive" className="rounded-full px-3" disabled={writing["memory-forget"]} onClick={() => setDoomed("all")}>Forget everything</Button>
        </div>
      )}
      <AlertDialog open={doomed !== null} onOpenChange={(open) => !open && setDoomed(null)}>
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle>{doomed === "all" ? "Forget everything?" : "Forget this memory?"}</AlertDialogTitle>
            <AlertDialogDescription>{doomed === "all"
              ? "Deletes your saved memories and saved chat history."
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
