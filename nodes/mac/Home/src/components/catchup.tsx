import { useEffect, useEffectEvent, useState } from "react"
import { Check, ChevronRight } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { TextShimmer } from "@/components/ui/text-shimmer"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import type { CatchupRow, Suggestion } from "@/bridge/types"
import { clock as timeOf, dayLabel } from "@/lib/format"
import { clock } from "@/lib/clock"
import { openDetail } from "@/lib/detail"
import { useClient, useRemyState } from "@/state"
import { Conversation } from "./evidence"
import { InlineError } from "./inline-error"
import { PersonAvatar } from "./person"

const short = (ms: number) => new Date(ms).toLocaleDateString("en-US", { weekday: "short" })
/** "4 PM" today, "Wed", or "Thu 10:30 AM". */
function due(ms: number, allDay?: boolean) {
  const today = dayLabel(ms, clock()) === "Today"
  if (allDay) return today ? "today" : short(ms)
  return today ? timeOf(ms) : `${short(ms)} ${timeOf(ms)}`
}

function Row({ row }: { row: CatchupRow }) {
  const client = useClient()
  const { tasks, stale } = useRemyState()
  const waitingForList = stale.tasks !== undefined
  const [done, setDone] = useState<string | null>(null)
  const list = tasks?.lists.find((l) => l.default && l.writable) ?? tasks?.lists.find((l) => l.writable)
  const addTask = () => {
    if (waitingForList) return
    client.send({ type: "tasks.create", task: { list: list?.id ?? "remy", title: row.ask, due: row.due_at, ...(row.due_all_day ? { due_all_day: true } : {}) } }, "tasks")
    setDone("Task added")
  }
  const move = (slot: number) => {
    const e = row.move!.event
    client.send({ type: "calendar.update", event: { ...e, start: slot, end: slot + (e.end - e.start) } }, "calendar")
    setDone(`Moved to ${due(slot)}`)
    toast(`Moved \u201c${e.title}\u201d to ${due(slot)}`)
  }
  return (
    <li className="rounded-card bg-muted/55 px-3 py-2.5">
      <div className="flex items-start gap-3">
        <PersonAvatar person={row.message.from} app={row.message.app} size="sm" className="mt-0.5" />
        <div className="min-w-0 flex-1">
          <p className="text-body text-pretty"><span className="font-medium">{row.who.split(" ")[0]}</span><span className="text-muted-foreground">: {row.ask}</span>{row.due_at !== undefined && <span className="text-coral tabular">, by {due(row.due_at, row.due_all_day)}</span>}</p>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            {done ? <span className="flex items-center gap-1 text-small text-muted-foreground"><Check className="size-3.5" />{done}</span> : (
              <>
                {row.move?.slots.map((slot, i) => <Button key={slot} size="xs" variant={i ? "secondary" : "pill"} className="rounded-full px-2.5" onClick={() => move(slot)}>{i ? due(slot) : `Move it to ${due(slot)}`}</Button>)}
                {row.due_at !== undefined && <Button key={waitingForList ? "saved" : "live"} disabled={waitingForList} size="xs" variant={row.move ? "secondary" : "pill"} className="rounded-full px-2.5" onClick={addTask}>Add task, due {due(row.due_at, row.due_all_day)}</Button>}
                <Button size="xs" variant={row.move || row.due_at !== undefined ? "secondary" : "pill"} className="rounded-full px-2.5" onClick={() => openDetail({ kind: "feed", id: row.item })}>Draft reply</Button>
              </>
            )}
          </div>
          <Collapsible>
            <CollapsibleTrigger className="group/m mt-1.5 flex items-center gap-1 text-small text-faint outline-none hover:text-muted-foreground focus-visible:text-foreground">
              <ChevronRight className="size-3 transition-transform group-data-[state=open]/m:rotate-90" />Message
            </CollapsibleTrigger>
            <CollapsibleContent className="overflow-hidden data-[state=closed]:animate-collapsible-up data-[state=open]:animate-collapsible-down">
              <div className="-mx-3 mt-1.5"><Conversation messages={[row.message]} /></div>
            </CollapsibleContent>
          </Collapsible>
        </div>
      </div>
    </li>
  )
}

/** A catch-up card's body: opening it is the request, so it reads the messages at once and shows what finishes each. */
export function CatchUp({ s }: { s: Suggestion }) {
  const client = useClient()
  const { catchups, errors } = useRemyState()
  const found = catchups[s.id]
  const target = `catchup-${s.id}`
  const read = () => client.send({ type: "catchup.get", suggestion: s.id }, target)
  const readMissing = useEffectEvent(() => { if (!found) read() })
  useEffect(() => { readMissing() }, [s.id])
  if (!found && errors[target]) return <InlineError message={errors[target]} onRetry={read} />
  if (!found) return <TextShimmer as="p" duration={1.6} className="text-body">Reading what they need…</TextShimmer>
  if (!found.rows.length) return <p className="text-body text-muted-foreground">Nothing here needs you. They were updates, not asks.</p>
  return (
    <>
      <p className="text-body text-muted-foreground">{found.summary}</p>
      <ul className="mt-3 space-y-2">{found.rows.map((row) => <Row key={row.item} row={row} />)}</ul>
    </>
  )
}
