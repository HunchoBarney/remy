import { useEffect, useState, useSyncExternalStore } from "react"
import { CalendarDays, CheckSquare, CodeXml, Link2, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import type { Note, NoteLink } from "@/bridge/notes"
import { isNative } from "@/bridge/native"
import { openDetail } from "@/lib/detail"
import { useRemyState } from "@/state"

interface CodeModule {
  codeClient: {
    subscribe: (fn: () => void) => () => void
    getSnapshot: () => { threads: { id: string; title: string }[]; offline?: boolean }
    openThread: (id: string) => void
  }
}

const loadCode = import.meta.glob<CodeModule>("../bridge/code.ts")["../bridge/code.ts"]
const preview = { threads: [{ id: "sample-code", title: "Checkout • Empty cart" }], offline: false }
const fallback = () => isNative() ? null : preview
const subscribe = () => () => {}
const icons = { event: CalendarDays, task: CheckSquare, code: CodeXml }
const same = (a: NoteLink, b: NoteLink) => a.kind === b.kind && a.id === b.id

export function NoteLinks({ note, change, openCode }: { note: Note; change: (links: NoteLink[]) => void; openCode?: () => void }) {
  const { tasks, calendar } = useRemyState()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")
  const [code, setCode] = useState<CodeModule>()
  useEffect(() => {
    if (open || note.links.some(l => l.kind === "code")) void loadCode?.().then(setCode)
  }, [open, note.links])
  const state = useSyncExternalStore(code?.codeClient.subscribe ?? subscribe, code?.codeClient.getSnapshot ?? fallback)
  const choices: NoteLink[] = [
    ...(calendar?.events ?? []).filter(e => calendar?.calendars.find(c => c.id === e.calendar)?.shown !== false).map(e => ({
      kind: "event" as const, id: e.id, label: `${e.title} · ${new Date(e.start).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}`,
    })),
    ...(tasks?.tasks ?? []).filter(t => !t.done).map(t => ({ kind: "task" as const, id: t.id, label: t.title })),
    ...(!state || state.offline ? [] : state.threads).map(t => ({ kind: "code" as const, id: t.id, label: t.title })),
  ]
  const results = choices.filter(c => !note.links.some(l => same(l, c)) && `${c.kind} ${c.label}`.toLowerCase().includes(query.trim().toLowerCase()))
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      {note.links.map(link => {
        const Icon = icons[link.kind]
        const target = choices.find(c => same(c, link))
        const label = target?.label || link.label
        return (
          <span key={link.kind + link.id} className="flex max-w-full items-center gap-1">
            <Button variant="link" size="xs" className="min-w-0 px-0" disabled={!target || (link.kind === "code" && (!code || !openCode))} onClick={() => {
              if (link.kind === "code") { code?.codeClient.openThread(link.id); openCode?.() }
              else openDetail({ kind: link.kind, id: link.id })
            }}><Icon /><span className="truncate">{label}</span></Button>
            <Button aria-label={`Unlink ${label}`} size="icon-xs" variant="ghost" onClick={() => change(note.links.filter(l => !same(link, l)))}><X /></Button>
          </span>
        )
      })}
      <Dialog open={open} onOpenChange={value => { setQuery(""); setOpen(value) }}>
        <DialogTrigger asChild>
          <Button variant="ghost" size="xs" className="text-muted-foreground" disabled={note.links.length >= 128}><Link2 />Link an event or to-do…</Button>
        </DialogTrigger>
        <DialogContent aria-describedby={undefined}>
          <DialogTitle>Link this note</DialogTitle>
          <Input aria-label="Find a link" placeholder="Events, to-dos or code tasks" value={query} onChange={e => setQuery(e.target.value)} />
          <div className="max-h-[50dvh] overflow-auto">
            {results.length === 0 && <p className="p-3 text-center text-muted-foreground">No matches</p>}
            {results.map(link => {
              const Icon = icons[link.kind]
              return <Button key={link.kind + link.id} variant="ghost" className="w-full justify-start" onClick={() => {
                change([...note.links, link])
                setOpen(false)
              }}><Icon /><span className="sr-only">{link.kind}</span><span className="truncate">{link.label}</span></Button>
            })}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}
