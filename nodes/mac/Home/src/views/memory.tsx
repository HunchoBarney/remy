import { useEffect, useMemo, useRef, useState } from "react"
import { AnimatePresence, motion } from "motion/react"
import NumberFlow from "@number-flow/react"
import { Pencil, Search, X } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { Skeleton } from "@/components/ui/skeleton"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog"
import { Empty } from "@/components/cards"
import { InlineError } from "@/components/inline-error"
import type { Fact, FactKind } from "@/bridge/types"
import { ago } from "@/lib/format"
import { cn } from "@/lib/utils"
import { spring, useClient, useRemyState } from "@/state"

const groups: { kind: FactKind; label: string }[] = [
  { kind: "preference", label: "Preferences" },
  { kind: "person", label: "People" },
  { kind: "place", label: "Places" },
  { kind: "routine", label: "Routines" },
  { kind: "note", label: "Notes" },
]

function FactRow({ fact, onForget }: { fact: Fact; onForget: (fact: Fact) => void }) {
  const client = useClient()
  const { errors } = useRemyState()
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(fact.text)
  const target = `fact-${fact.id}`
  const save = () => {
    const text = draft.trim()
    setEditing(false)
    if (text && text !== fact.text) client.send({ type: "memory.update", fact: fact.id, text }, target)
  }
  return (
    <div className="group rounded-lg px-2.5 py-2 transition-colors duration-150 hover:bg-muted/60">
      {editing ? (
        <Input
          autoFocus
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={save}
          onKeyDown={(e) => {
            if (e.key === "Enter") save()
            if (e.key === "Escape") { e.stopPropagation(); setDraft(fact.text); setEditing(false) }
          }}
          aria-label="Edit fact"
          className="h-8 text-[13px]"
        />
      ) : (
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <p className="text-[13px] leading-[18px] text-pretty">{fact.text}</p>
            <p className="mt-0.5 text-[11px] text-faint">{ago(fact.at)}</p>
          </div>
          <div className="flex shrink-0 gap-0.5 opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100">
            <Button size="icon-xs" variant="ghost" aria-label={`Edit “${fact.text}”`} onClick={() => { setDraft(fact.text); setEditing(true) }}><Pencil /></Button>
            <Button size="icon-xs" variant="ghost" aria-label={`Forget “${fact.text}”`} onClick={() => onForget(fact)}><X /></Button>
          </div>
        </div>
      )}
      <InlineError message={errors[target]} onDismiss={() => client.clearError(target)} />
    </div>
  )
}

export function Memory() {
  const client = useClient()
  const { facts, memorySearch, learning, loaded, errors, connection } = useRemyState()
  const [query, setQuery] = useState("")
  const [hidden, setHidden] = useState<string[]>([])
  const commits = useRef(new Map<string, ReturnType<typeof setTimeout>>())

  useEffect(() => {
    const search = setTimeout(() => client.searchMemory(query), 200)
    return () => clearTimeout(search)
  }, [client, query])

  const visible = useMemo(() => {
    const q = query.trim()
    const found = !q ? facts : memorySearch?.query === q ? memorySearch.facts : facts.filter((f) => f.text.toLowerCase().includes(q.toLowerCase()))
    return found.filter((f) => !hidden.includes(f.id))
  }, [facts, memorySearch, hidden, query])

  const forget = (fact: Fact) => {
    setHidden((h) => [...h, fact.id])
    const commit = setTimeout(() => {
      commits.current.delete(fact.id)
      client.send({ type: "memory.forget", ids: [fact.id] }, "memory-forget")
      setHidden((h) => h.filter((id) => id !== fact.id))
    }, 5000)
    commits.current.set(fact.id, commit)
    toast("Forgot it", {
      description: fact.text,
      duration: 5000,
      action: {
        label: "Undo",
        onClick: () => {
          clearTimeout(commits.current.get(fact.id))
          commits.current.delete(fact.id)
          setHidden((h) => h.filter((id) => id !== fact.id))
        },
      },
    })
  }

  const offline = connection === "offline" || (!loaded.memory && Boolean(errors.global))

  return (
    <div className="mx-auto w-full max-w-[680px] px-8 pt-2 pb-10">
      <p className="text-[13px] text-muted-foreground">What Remy knows about you. Edit anything, or make it forget.</p>

      <div className="mt-5 flex items-start gap-3 rounded-[14px] border bg-card p-3.5">
        <div className="min-w-0 flex-1">
          <label htmlFor="learning" className="text-[13px] font-medium">Learn from conversations</label>
          <p className="mt-0.5 text-[12px] leading-[17px] text-muted-foreground">
            {learning ? "Remy saves facts it hears, like a preference or a name. You can always see them here." : "Paused. Remy won't save anything new, but it still uses what's below."}
          </p>
          <InlineError message={errors.learning} onDismiss={() => client.clearError("learning")} />
        </div>
        <Switch id="learning" checked={learning} disabled={!loaded.memory} onCheckedChange={(on) => client.send({ type: "memory.learning", on }, "learning")} />
      </div>

      <div className="relative mt-5">
        <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
        <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search memory" aria-label="Search memory" className="h-8 pl-8 text-[13px]" disabled={!loaded.memory} />
      </div>

      <div className="mt-6">
        {offline ? (
          <Empty>Memory lives in your Remy home in the cloud and is unavailable while Remy is offline.</Empty>
        ) : !loaded.memory ? (
          <div className="space-y-2">{[0, 1, 2, 3, 4].map((i) => <Skeleton key={i} className="h-10 rounded-lg" />)}</div>
        ) : facts.length === 0 ? (
          <Empty>Nothing yet. Tell Remy things like “my partner is Maya” or “I prefer window seats”.</Empty>
        ) : visible.length === 0 ? (
          <Empty>No facts match “{query}”.</Empty>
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
                          <FactRow fact={fact} onForget={forget} />
                        </motion.div>
                      ))}
                    </AnimatePresence>
                  </motion.div>
                </section>
              )
            })}
          </div>
        )}
      </div>

      {loaded.memory && facts.length > 0 && (
        <div className={cn("mt-8 flex items-center justify-between border-t pt-4")}>
          <p className="text-[12px] text-muted-foreground">Chat history is kept until you delete it.</p>
          <AlertDialog>
            <AlertDialogTrigger asChild>
              <Button size="sm" variant="destructive" className="rounded-full px-3">Forget everything</Button>
            </AlertDialogTrigger>
            <AlertDialogContent size="sm">
              <AlertDialogHeader>
                <AlertDialogTitle>Forget everything?</AlertDialogTitle>
                <AlertDialogDescription>Remy will forget all {facts.length} facts and delete your whole chat history. This can't be undone.</AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction variant="destructive" onClick={() => client.send({ type: "memory.forget", ids: "all" }, "forget-all")}>Forget everything</AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      )}
      <InlineError message={errors["forget-all"] ?? errors["memory-forget"]} onDismiss={() => { client.clearError("forget-all"); client.clearError("memory-forget") }} />
    </div>
  )
}
