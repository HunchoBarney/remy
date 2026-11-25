import { useMemo, useState } from "react"
import { AnimatePresence, motion } from "motion/react"
import * as chrono from "chrono-node"
import { ArrowUpRight, CalendarDays, Check, Plus } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Calendar } from "@/components/ui/calendar"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Skeleton } from "@/components/ui/skeleton"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { Empty } from "@/components/cards"
import { SourceIcon } from "@/components/source-icon"
import { InlineError } from "@/components/inline-error"
import type { Task, TaskList } from "@/bridge/types"
import { clock } from "@/lib/clock"
import { cn } from "@/lib/utils"
import { spring, useClient, useRemyState } from "@/state"

const DAY = 86_400_000
const startOf = (ms: number) => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime() }
const names: Record<string, string> = { mac: "Reminders", remy: "Remy", linear: "Linear", todoist: "Todoist", asana: "Asana", notion: "Notion", googletasks: "Google Tasks", microsoft_todo: "Microsoft To Do", ticktick: "TickTick", clickup: "ClickUp", trello: "Trello", jira: "Jira" }

function dueLabel(t: Task, now: number) {
  if (!t.due) return ""
  const day = startOf(t.due), today = startOf(now)
  const time = t.due_all_day ? "" : " " + new Date(t.due).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })
  if (day < today) return day === today - DAY ? "Yesterday" : new Date(t.due).toLocaleDateString("en-US", { month: "short", day: "numeric" })
  if (day === today) return t.due_all_day ? "Today" : time.trim()
  if (day === today + DAY) return "Tomorrow" + time
  if (day < today + 7 * DAY) return new Date(t.due).toLocaleDateString("en-US", { weekday: "short" }) + time
  return new Date(t.due).toLocaleDateString("en-US", { month: "short", day: "numeric" })
}

function group(t: Task, now: number) {
  if (!t.due) return "No date"
  const day = startOf(t.due), today = startOf(now)
  if (day < today) return "Overdue"
  if (day === today) return "Today"
  if (day === today + DAY) return "Tomorrow"
  if (day < today + 7 * DAY) return "This week"
  return "Later"
}
const order = ["Overdue", "Today", "Tomorrow", "This week", "Later", "No date"]

function Row({ task, list }: { task: Task; list?: TaskList }) {
  const client = useClient()
  const { errors } = useRemyState()
  const now = clock()
  const overdue = !task.done && task.due !== undefined && (task.due_all_day ? startOf(task.due) < startOf(now) : task.due < now)
  const setDue = (date?: Date) => client.send({ type: "tasks.update", task: { ...task, due: date ? date.getTime() : undefined, due_all_day: true } }, `task-${task.id}`)
  return (
    <div className="group flex items-center gap-3 rounded-lg px-2 py-2 transition-colors duration-150 hover:bg-muted/60">
      <button aria-label={task.done ? `Mark “${task.title}” not done` : `Complete “${task.title}”`} aria-pressed={task.done} onClick={() => client.completeTask(task.id, !task.done)} className={cn("grid size-[18px] shrink-0 place-items-center rounded-full border-[1.5px] transition-[background-color,border-color,transform] duration-150 active:scale-90 focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:outline-none", task.done ? "border-lime-600 bg-lime-600 dark:border-lime-500 dark:bg-lime-500" : task.priority === "high" ? "border-coral hover:border-coral" : "border-faint hover:border-lime-600")}>
        <Check className={cn("size-2.5 text-white transition-opacity duration-150", task.done ? "opacity-100" : "opacity-0")} strokeWidth={3} />
      </button>
      <div className="min-w-0 flex-1">
        <p className={cn("truncate text-[13px] transition-colors duration-200", task.done && "text-muted-foreground line-through decoration-faint")}>{task.title}</p>
        <p className="flex min-w-0 items-center gap-1.5 text-[11.5px] text-muted-foreground">
          <SourceIcon source={list?.source ?? "remy"} mac="Reminders" className="size-3.5" />
          <span className="truncate">{list ? (list.source === "mac" || list.source === "remy" ? list.name : `${names[list.source] ?? list.source} · ${list.name}`) : "Tasks"}</span>
        </p>
        {errors[`task-${task.id}`] && <InlineError message={errors[`task-${task.id}`]} onDismiss={() => client.clearError(`task-${task.id}`)} />}
      </div>
      {task.url && (
        <Button size="icon-xs" variant="ghost" aria-label={`Open in ${names[list?.source ?? ""] ?? "app"}`} className="rounded-full text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100" onClick={() => client.send({ type: "open", target: task.url! })}><ArrowUpRight /></Button>
      )}
      <Popover>
        <PopoverTrigger asChild>
          <button className={cn("shrink-0 rounded-full px-2 py-0.5 text-[11.5px] tabular transition-colors hover:bg-muted", overdue ? "text-coral" : "text-muted-foreground", !task.due && "opacity-0 group-hover:opacity-100 focus-visible:opacity-100")} aria-label={task.due ? `Due ${dueLabel(task, now)}. Change` : "Add a due date"}>
            {task.due ? dueLabel(task, now) : <CalendarDays className="size-3.5" />}
          </button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-auto p-0">
          <Calendar mode="single" selected={task.due ? new Date(task.due) : undefined} onSelect={setDue} />
          {task.due && <div className="border-t p-1.5"><Button size="xs" variant="ghost" className="w-full text-muted-foreground" onClick={() => setDue(undefined)}>Remove due date</Button></div>}
        </PopoverContent>
      </Popover>
    </div>
  )
}

export function Tasks() {
  const client = useClient()
  const { tasks: data, errors } = useRemyState()
  const [filter, setFilter] = useState<"today" | "upcoming" | "all">("today")
  const [source, setSource] = useState("")
  const [text, setText] = useState("")
  const [listId, setListId] = useState("")
  const now = clock()
  const lists = data?.lists ?? []
  const byId = new Map(lists.map((l) => [l.id, l]))
  const writable = lists.filter((l) => l.writable)
  const target = listId || writable.find((l) => l.default)?.id || writable[0]?.id
  const parsed = useMemo(() => (text.trim() ? chrono.parse(text, new Date(now), { forwardDate: true })[0] : undefined), [text, now])
  const sources = [...new Set(lists.map((l) => l.source))]
  const open = (data?.tasks ?? []).filter((t) => !source || byId.get(t.list)?.source === source)
  const shown = open.filter((t) => {
    if (filter === "all") return true
    if (filter === "today") return t.due !== undefined && startOf(t.due) <= startOf(now)
    return t.due !== undefined && startOf(t.due) > startOf(now)
  }).sort((a, b) => Number(Boolean(a.done)) - Number(Boolean(b.done)) || (a.due ?? Infinity) - (b.due ?? Infinity))
  const groups = order.map((g) => [g, shown.filter((t) => group(t, now) === g)] as const).filter(([, ts]) => ts.length)
  const add = () => {
    const title = (parsed ? text.replace(parsed.text, "") : text).replace(/\s+/g, " ").trim()
    if (!title || !target) return
    client.send({ type: "tasks.create", task: { list: target, title, due: parsed?.start.date().getTime(), due_all_day: parsed ? !parsed.start.isCertain("hour") : undefined } }, "tasks-add")
    setText("")
  }
  return (
    <div className="mx-auto w-full max-w-[720px] px-8 pt-2 pb-10">
      <div className="rounded-2xl border bg-card p-2 shadow-[0_1px_2px_rgb(0_0_0/0.04)] focus-within:border-ring/50 focus-within:shadow-[0_0_0_3px_rgb(80_126_236/0.14)]">
        <div className="flex items-center gap-2">
          <Plus className="ml-1.5 size-4 shrink-0 text-muted-foreground" />
          <input value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === "Enter" && add()} placeholder="Add a task, like “Pay rent Friday 5pm”" aria-label="New task" className="h-8 min-w-0 flex-1 bg-transparent text-[13.5px] outline-none placeholder:text-faint" />
          {writable.length > 1 && (
            <select value={target} onChange={(e) => setListId(e.target.value)} aria-label="List" className="h-7 max-w-[160px] rounded-md bg-muted px-2 text-[12px] text-muted-foreground outline-none">
              {writable.map((l) => <option key={l.id} value={l.id}>{l.source === "mac" || l.source === "remy" ? l.name : `${names[l.source] ?? l.source} · ${l.name}`}</option>)}
            </select>
          )}
          <Button size="sm" className="h-7 rounded-full px-3 active:scale-[0.97]" disabled={!text.trim() || !target} onClick={add}>Add</Button>
        </div>
        <AnimatePresence initial={false}>
          {parsed && (
            <motion.p initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.18, ease: [0.23, 1, 0.32, 1] }} className="overflow-hidden pl-8 text-[11.5px] text-muted-foreground">
              <span className="mt-1 inline-flex items-center gap-1 rounded-full bg-blue/10 px-2 py-0.5 text-blue"><CalendarDays className="size-3" />{parsed.start.date().toLocaleString("en-US", parsed.start.isCertain("hour") ? { weekday: "short", hour: "numeric", minute: "2-digit" } : { weekday: "short", month: "short", day: "numeric" })}</span>
            </motion.p>
          )}
        </AnimatePresence>
      </div>
      <p className="mt-1.5 px-2 text-[11.5px] text-faint">{target ? <>Or say “Hey Remy, remind me to…”. Tasks land in {byId.get(target)?.name}.</> : "Allow Reminders in Settings or connect a task app to add tasks here."}</p>
      <InlineError message={errors["tasks-add"]} onDismiss={() => client.clearError("tasks-add")} />

      <div className="mt-5 flex flex-wrap items-center gap-2">
        <ToggleGroup type="single" size="sm" variant="outline" spacing={0} value={filter} onValueChange={(v) => v && setFilter(v as typeof filter)} aria-label="When">
          <ToggleGroupItem value="today" className="px-3 text-[12px]">Today</ToggleGroupItem>
          <ToggleGroupItem value="upcoming" className="px-3 text-[12px]">Upcoming</ToggleGroupItem>
          <ToggleGroupItem value="all" className="px-3 text-[12px]">All</ToggleGroupItem>
        </ToggleGroup>
        <ToggleGroup type="single" size="sm" variant="outline" spacing={4} value={source || "any"} onValueChange={(v) => setSource(!v || v === "any" ? "" : v)} aria-label="App" className="flex-wrap">
          <ToggleGroupItem value="any" className="h-7 rounded-full px-3 text-[12px]">All apps</ToggleGroupItem>
          {sources.map((s) => (
            <ToggleGroupItem key={s} value={s} className="h-7 gap-1.5 rounded-full px-2.5 text-[12px]"><SourceIcon source={s} mac="Reminders" className="size-3.5" />{names[s] ?? s}</ToggleGroupItem>
          ))}
        </ToggleGroup>
      </div>

      <div className="mt-4">
        {!data ? (
          <div className="space-y-1.5">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-11 rounded-lg" />)}</div>
        ) : groups.length === 0 ? (
          <Empty>{filter === "today" ? "Nothing due today." : filter === "upcoming" ? "Nothing coming up." : "No tasks yet. Add one above or tell Remy."}</Empty>
        ) : (
          groups.map(([g, ts]) => (
            <section key={g} aria-label={g} className="mb-4">
              <h2 className={cn("mb-0.5 px-2 text-[11.5px] font-semibold", g === "Overdue" ? "text-coral" : "text-muted-foreground")}>{g} <span className="font-normal text-faint tabular">{ts.filter((t) => !t.done).length}</span></h2>
              <motion.ul layout>
                <AnimatePresence initial={false}>
                  {ts.map((t) => (
                    <motion.li key={t.id} layout initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }} transition={spring} className="overflow-hidden">
                      <Row task={t} list={byId.get(t.list)} />
                    </motion.li>
                  ))}
                </AnimatePresence>
              </motion.ul>
            </section>
          ))
        )}
      </div>
      {data && lists.length > 0 && (
        <p className="mt-2 px-2 text-[11.5px] text-faint">From {sources.map((s) => names[s] ?? s).join(", ")}. Connect more task apps in Settings.</p>
      )}
    </div>
  )
}
