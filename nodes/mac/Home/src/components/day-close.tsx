import { useState } from "react"
import { AnimatePresence, motion, useReducedMotion } from "motion/react"
import NumberFlow from "@number-flow/react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { Section } from "@/components/cards"
import { TaskRow, startOf } from "@/components/day-column"
import type { Task } from "@/bridge/types"
import { clock as currentTime } from "@/lib/clock"
import { spring, useClient, useRemyState } from "@/state"
import { cn } from "@/lib/utils"

/** After his day ends: what he got done and what slipped, each slipped task one tap from tomorrow. His day, not what Remy did. */
export function DayClose() {
  const client = useClient()
  const { tasks } = useRemyState()
  const reduce = useReducedMotion()
  const [open, setOpen] = useState(false)
  if (!tasks) return null
  const now = currentTime()
  const today = startOf(now)
  const tomorrow = new Date(new Date(today).setDate(new Date(today).getDate() + 1)).getTime()
  const lists = new Map(tasks.lists.map((l) => [l.id, l]))
  const done = tasks.tasks.filter((t) => t.done && t.due !== undefined && t.due >= today && t.due < tomorrow)
  const slipped = tasks.tasks.filter((t) => !t.done && t.due !== undefined && t.due < Math.min(now, tomorrow)).sort((a, b) => a.due! - b.due!)
  if (!done.length && !slipped.length) return null
  const moved = (t: Task): Task => ({ ...t, due: t.due_all_day ? tomorrow : tomorrow + (t.due! - startOf(t.due!)) })
  const move = (ts: Task[]) => {
    ts.forEach((t) => client.send({ type: "tasks.update", task: moved(t) }, "tasks-move"))
    toast(ts.length === 1 ? "Moved to tomorrow" : `Moved ${ts.length} to tomorrow`, {
      description: ts.length === 1 ? ts[0].title : undefined,
      action: { label: "Undo", onClick: () => ts.forEach((t) => client.send({ type: "tasks.update", task: t }, "tasks-move")) },
    })
  }
  return (
    <Section title="Today" action={slipped.length > 1 ? <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" onClick={() => move(slipped)}>All to tomorrow</Button> : undefined}>
      <Collapsible open={open} onOpenChange={setOpen}>
        <div className="flex items-baseline gap-5 px-3 pb-1">
          <CollapsibleTrigger disabled={!done.length} className="group flex items-baseline gap-1.5 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring/50 enabled:hover:text-foreground" aria-label={`${done.length} done`}>
            <NumberFlow value={done.length} animated={!reduce} className="text-[22px] leading-7 font-semibold tabular" />
            <span className={cn("text-small text-muted-foreground transition-colors duration-150", done.length > 0 && "underline decoration-faint decoration-dotted underline-offset-4 group-hover:text-foreground")}>done</span>
          </CollapsibleTrigger>
          <span className="flex items-baseline gap-1.5">
            <NumberFlow value={slipped.length} animated={!reduce} className={cn("text-[22px] leading-7 font-semibold tabular", slipped.length > 0 && "text-coral")} />
            <span className="text-small text-muted-foreground">slipped</span>
          </span>
        </div>
        <CollapsibleContent className="overflow-hidden data-[state=closed]:animate-collapsible-up data-[state=open]:animate-collapsible-down">
          <ul aria-label="Done today">
            {done.map((t) => <li key={t.id}><TaskRow t={t} source={lists.get(t.list)?.source ?? "remy"} /></li>)}
          </ul>
        </CollapsibleContent>
      </Collapsible>
      <ul aria-label="Slipped">
        <AnimatePresence initial={false}>
          {slipped.map((t) => (
            <motion.li key={t.id} layout="position" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }} transition={spring} className="overflow-hidden">
              <TaskRow t={t} source={lists.get(t.list)?.source ?? "remy"} action={<Button size="xs" variant="secondary" className="h-6 shrink-0 rounded-full px-2.5" onClick={(e) => { e.stopPropagation(); move([t]) }}>Tomorrow</Button>} />
            </motion.li>
          ))}
        </AnimatePresence>
      </ul>
    </Section>
  )
}
