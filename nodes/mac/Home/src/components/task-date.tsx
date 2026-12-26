import { lazy, Suspense, useState } from "react"
import { isSameDay, startOfDay } from "date-fns"
import { CalendarDays, LoaderCircle } from "lucide-react"
import type { Task, TaskList } from "@/bridge/types"
import { taskDeadline } from "@/lib/format"
import { appTitle } from "@/lib/tool-words"
import { cn } from "@/lib/utils"
import { useClient, useRemyState } from "@/state"
import { InlineError } from "./inline-error"
import { Button } from "./ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover"

const Calendar = lazy(() => import("./ui/calendar").then((m) => ({ default: m.Calendar })))

export function TaskDate({ task, list, now, rowLabel }: { task: Task; list?: TaskList; now: number; rowLabel?: string }) {
  const client = useClient()
  const { connection, stale, macFresh, writing, errors } = useRemyState()
  const [open, setOpen] = useState(false)
  const target = `task-date-${task.id}`
  const pending = writing[target]
  const saved = (stale.tasks !== undefined || connection === "offline") && !(macFresh.tasks && list?.source === "mac")
  const due = taskDeadline(task.due, task.due_all_day, now)
  const row = rowLabel !== undefined
  const label = rowLabel ?? due?.label
  const color = !task.done && due?.overdue ? "text-coral" : row && "text-muted-foreground"
  if (!list?.writable || saved) {
    const hint = !list?.writable ? `Change the due date in ${list ? appTitle(list.source) : "the original app"}.`
      : connection === "offline" ? "Reconnect to change the due date." : "Wait for tasks to refresh before editing."
    return row ? <span className={cn("px-2 text-small tabular", color)} title={hint}>{label}</span> : (
      <>
        <span className={cn("text-body tabular", color)}>{label ?? "No date"}</span>
        <p className="mt-1 text-small text-muted-foreground">{hint}</p>
      </>
    )
  }
  const selected = task.due === undefined ? undefined : new Date(task.due)
  const setDue = (day: Date | null) => {
    setOpen(false)
    if (day && selected && isSameDay(day, selected)) return
    const allDay = !selected || !!task.due_all_day
    const due = day && (allDay ? startOfDay(day).getTime() : new Date(selected).setFullYear(day.getFullYear(), day.getMonth(), day.getDate()))
    client.updateTaskDate({ id: task.id, list: task.list, title: task.title, due, due_all_day: due !== null && allDay })
  }
  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button type="button" disabled={pending} aria-busy={pending} aria-label={due ? `Due ${label}. Change` : "Add a due date"}
            className={cn("inline-flex items-center gap-2 rounded-md tabular transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring",
              row ? "shrink-0 rounded-full px-2 py-0.5 text-small" : "-mx-1.5 min-h-7 px-1.5 text-left text-body",
              row && !due && !pending && "opacity-0 group-hover:opacity-100 focus-visible:opacity-100", color)}>
            {pending ? <LoaderCircle className="size-3.5 shrink-0 animate-spin" /> : (!row || !due) && <CalendarDays className="size-3.5 shrink-0" />}
            {label ?? "Add a due date"}
          </button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-auto gap-0 p-0">
          <Suspense fallback={<div className="grid size-56 place-items-center">Loading dates…</div>}>
            <Calendar mode="single" required autoFocus selected={selected} defaultMonth={selected} onSelect={setDue} />
            {selected && <div className="border-t p-1.5">
              {list.source === "googletasks"
                ? <p className="p-1 text-small text-muted-foreground">Clear the date in Google Tasks.</p>
                : <Button size="xs" variant="ghost" className="w-full text-muted-foreground" onClick={() => setDue(null)}>Remove due date</Button>}
            </div>}
          </Suspense>
        </PopoverContent>
      </Popover>
      {!row && errors[target] && <div className="wrap-anywhere"><InlineError message={errors[target]} onDismiss={() => client.clearError(target)} /></div>}
    </>
  )
}
