import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { AnimatePresence, motion, useReducedMotion } from "motion/react"
import { ArrowRight, Check, Package, Plus, Receipt, RefreshCw } from "lucide-react"
import { toast } from "sonner"
import { RichTextarea } from "rich-textarea"
import * as chrono from "chrono-node"
import { DndContext, DragOverlay, PointerSensor, useDraggable, useDroppable, useSensor, useSensors, type DragMoveEvent } from "@dnd-kit/core"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Empty, Section } from "@/components/cards"
import { NextUp } from "@/components/next-up"
import { WeatherChip } from "@/components/weather"
import { SourceIcon } from "@/components/source-icon"
import { PressRow, RowActions } from "@/components/press-row"
import type { CalEvent, FeedItem, Task } from "@/bridge/types"
import { clock as timeOf } from "@/lib/format"
import { clock as currentTime } from "@/lib/clock"
import { hours, openStretches } from "@/lib/free-stretches"
import { spring, useClient, useRemyState } from "@/state"
import { cn } from "@/lib/utils"
import type { View } from "@/shell"

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const STEP = 15 * MIN

export const startOf = (ms: number) => new Date(ms).setHours(0, 0, 0, 0)
const nextDay = (ms: number) => new Date(new Date(ms).setDate(new Date(ms).getDate() + 1)).setHours(0, 0, 0, 0)
const money = (a: NonNullable<FeedItem["amount"]>) => new Intl.NumberFormat("en-US", { style: "currency", currency: a.currency }).format(a.value)
const shortDay = (ms: number, now: number) => {
  const days = Math.round((startOf(ms) - startOf(now)) / DAY)
  if (days === 0) return "Today"
  if (days === 1) return "Tomorrow"
  return new Date(ms).toLocaleDateString("en-US", days < 7 ? { weekday: "short" } : { month: "short", day: "numeric" })
}

type Slot = { id: string; a: number; b: number; start: number; title: string }
const boxLength = (s: { a: number; b: number }) => Math.min(HOUR, s.b - s.a)

/** The day column: the date, the next event, deliveries, the day's hours with its free stretches, and To do. After the day ends it turns to tomorrow. */
export function DayColumn({ go, tomorrow, evening }: { go: (view: View) => void; tomorrow: boolean; evening: boolean }) {
  const client = useClient()
  const { calendar, agenda } = useRemyState()
  const reduce = useReducedMotion()
  const now = currentTime()
  const day = tomorrow ? nextDay(now) : startOf(now)
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }))
  const [dragging, setDragging] = useState<Task | null>(null)
  const [slot, setSlot] = useState<Slot | null>(null)
  const writable = (calendar?.calendars ?? []).filter((c) => c.writable)
  const fallback = writable.find((c) => c.source !== "remy")?.id ?? writable[0]?.id ?? "remy"
  useEffect(() => client.loadCalendar(startOf(currentTime()), nextDay(nextDay(currentTime()))), [client])
  const place = (e: DragMoveEvent) => {
    if (!e.over) return setSlot(null)
    const { a, b } = e.over.data.current as { a: number; b: number }
    const pointer = (e.activatorEvent as PointerEvent).clientY + e.delta.y
    const f = Math.min(1, Math.max(0, (pointer - e.over.rect.top) / e.over.rect.height))
    const length = boxLength({ a, b })
    const start = Math.min(b - length, Math.max(a, a + Math.round((f * (b - a) - length / 2) / STEP) * STEP))
    setSlot((s) => (s?.id === e.over!.id && s.start === start ? s : { id: String(e.over!.id), a, b, start, title: (e.active.data.current as Task).title }))
  }
  const drop = () => {
    const task = dragging, s = slot
    setDragging(null)
    setSlot(null)
    if (!task || !s) return
    const end = s.start + boxLength(s)
    client.send({ type: "calendar.create", event: { calendar: fallback, title: task.title, start: s.start, end } }, "calendar-edit")
    toast(`Blocked ${hours(s.start, end)}`, {
      description: task.title,
      action: { label: "Undo", onClick: () => { const made = client.state.calendar?.events.find((x) => x.title === task.title && x.start === s.start); if (made) client.send({ type: "calendar.delete", event: made.id }, "calendar-edit") } },
    })
  }
  const hold = ([a, b]: [number, number]) => {
    client.send({ type: "calendar.create", event: { calendar: fallback, title: "Focus", start: a, end: Math.min(b, a + 2 * HOUR) } }, "calendar-edit")
    toast(`Held ${hours(a, Math.min(b, a + 2 * HOUR))} for focus`)
  }
  return (
    <aside className="flex min-h-0 flex-col border-r px-4 pt-1 pb-4">
      <header className="mb-3 px-1">
        <AnimatePresence mode="wait" initial={false}>
          <motion.div key={day} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} transition={{ duration: 0.18, ease: [0.23, 1, 0.32, 1] }}>
            <p className="text-small text-muted-foreground">{tomorrow ? "Tomorrow" : new Date(day).toLocaleDateString("en-US", { weekday: "long" })}</p>
            <h1 className="text-display font-semibold whitespace-nowrap tracking-[-0.015em]">{new Date(day).toLocaleDateString("en-US", { month: "long", day: "numeric" })}</h1>
          </motion.div>
        </AnimatePresence>
        <div className="-ml-1 mt-1.5"><WeatherChip agenda={agenda} evening={evening} /></div>
      </header>
      <NextUp />
      <DndContext sensors={sensors} onDragStart={(e) => setDragging(e.active.data.current as Task)} onDragMove={place} onDragOver={place} onDragEnd={drop} onDragCancel={() => { setDragging(null); setSlot(null) }}>
        <Deliveries day={day} />
        <DayTimeline day={day} today={!tomorrow} slot={slot} dragging={Boolean(dragging)} hold={hold} />
        <div className="-mx-3 mt-3 max-h-[40%] min-h-0 overflow-y-auto border-t pt-3"><ToDo go={go} day={day} today={!tomorrow} /></div>
        <DragOverlay dropAnimation={reduce ? null : undefined}>
          {dragging && <div className={cn("max-w-[240px] cursor-grabbing truncate rounded-[8px] border bg-card px-2.5 py-1.5 text-body font-medium shadow-lg transition-opacity duration-100", slot && "opacity-0")}>{dragging.title}</div>}
        </DragOverlay>
      </DndContext>
    </aside>
  )
}

/** Packages arriving on the shown day, from his mail, as chips above the hours. */
function Deliveries({ day }: { day: number }) {
  const { feed } = useRemyState()
  const end = nextDay(day)
  const items = feed.filter((f) => f.kind === "delivery" && f.due_at !== undefined && f.due_at >= day && f.due_at < end)
  if (!items.length) return null
  return (
    <div className="mb-2 space-y-0.5 pl-10">
      {items.map((f) => (
        <PressRow key={f.id} label={`${f.title} arriving by ${timeOf(f.due_at!)}`} detail={{ kind: "feed", id: f.id }} className="items-center gap-2 px-2 py-1 text-small">
          <Package className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate">{f.title}</span>
          <span className="shrink-0 text-muted-foreground tabular">by {timeOf(f.due_at!)}</span>
        </PressRow>
      ))}
    </div>
  )
}

function FreeStretch({ a, b, top, height, y, slot, dragging, onHold }: { a: number; b: number; top: number; height: number; y: (ms: number) => number; slot: Slot | null; dragging: boolean; onHold: () => void }) {
  const id = `free-${a}`
  const { setNodeRef, isOver } = useDroppable({ id, data: { a, b } })
  const mine = slot?.id === id ? slot : null
  return (
    <div ref={setNodeRef} className={cn("group absolute right-1 left-11 rounded-[6px] border border-dashed transition-colors duration-150", isOver ? "border-blue/60 bg-blue/[0.06]" : dragging ? "border-blue/35" : "border-border")} style={{ top, height }}>
      {!mine && height >= 20 && (
        <div className="flex h-5 items-center gap-1 px-2 pt-0.5 text-meta text-muted-foreground tabular">
          <span>Free {hours(a, b)}</span>
          <span aria-hidden className="opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100">·</span>
          <button onClick={onHold} className="rounded-full px-1 font-medium text-blue opacity-0 outline-none transition-opacity duration-150 group-hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring/50">Hold</button>
        </div>
      )}
      {mine && (
        <div className="absolute inset-x-1 overflow-hidden rounded-[5px] border-l-[3px] border-blue bg-blue/15 px-1.5 py-0.5 text-small leading-tight font-medium text-blue tabular shadow-sm" style={{ top: y(mine.start) - top, height: Math.max(30, y(mine.start + boxLength(mine)) - y(mine.start) - 2) }}>
          <span className="block truncate">{mine.title}</span>
          <span className="block truncate text-meta opacity-80">{hours(mine.start, mine.start + boxLength(mine))}</span>
        </div>
      )}
    </div>
  )
}

/** The shown day's hours, scaled to fit its events, with each event at its time, the open stretches, and a line at now. */
function DayTimeline({ day, today, slot, dragging, hold }: { day: number; today: boolean; slot: Slot | null; dragging: boolean; hold: (f: [number, number]) => void }) {
  const { calendar, agenda, loaded } = useRemyState()
  const scroller = useRef<HTMLDivElement>(null)
  const [box, setBox] = useState(0)
  const scrolled = useRef(false)
  const now = currentTime()
  const end = nextDay(day)
  const shown = new Set((calendar?.calendars ?? []).filter((c) => c.shown).map((c) => c.id))
  const colors = new Map((calendar?.calendars ?? []).map((c) => [c.id, c.color]))
  const fromCal = (calendar?.events ?? []).filter((e) => (!calendar || shown.has(e.calendar)) && e.start < end && e.end > day)
  const events: CalEvent[] = fromCal.length ? fromCal : agenda.filter((a) => a.kind === "event" && a.at < end && a.at >= day).map((a) => ({ id: a.id, calendar: "", title: a.title, start: a.at, end: a.end ?? a.at + 1_800_000, place: a.place, link: a.link }))
  const allDay = events.filter((e) => e.all_day)
  const timed = events.filter((e) => !e.all_day).sort((a, b) => a.start - b.start)
  const at = (ms: number) => (Math.min(end, Math.max(day, ms)) - day) / HOUR
  const first = Math.max(Math.min(9, ...timed.map((e) => Math.floor(at(e.start)))), today ? Math.floor(at(now)) - 1 : 0)
  const last = Math.max(18, ...timed.map((e) => Math.ceil(at(e.end))), today ? Math.ceil(at(now)) + 1 : 18)
  const hourPx = box ? Math.max(22, box / (last - first)) : 44
  const y = (ms: number) => (at(ms) - first) * hourPx
  const free = openStretches(events, day, today ? now : day)
  const box_ = (e: CalEvent) => { const top = Math.max(0, y(e.start)); return { top, height: Math.max(16, y(e.end) - top - 2) } }
  const visible = (e: CalEvent) => y(e.end) > 0 && y(e.start) < (last - first) * hourPx
  const placed: { e: CalEvent; lane: number; width: number }[] = []
  for (let i = 0; i < timed.length;) {
    const cluster = [timed[i]]
    let clusterEnd = timed[i].end
    for (i++; i < timed.length && timed[i].start < clusterEnd; i++) { cluster.push(timed[i]); clusterEnd = Math.max(clusterEnd, timed[i].end) }
    const lanes: number[] = []
    const inCluster = cluster.map((e) => {
      let lane = lanes.findIndex((endAt) => endAt <= e.start)
      if (lane === -1) { lane = lanes.length; lanes.push(e.end) } else lanes[lane] = e.end
      return { e, lane }
    })
    for (const p of inCluster) placed.push({ ...p, width: lanes.length })
  }
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el) return
    const observer = new ResizeObserver(([entry]) => setBox(Math.floor(entry.contentRect.height)))
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  useEffect(() => {
    const el = scroller.current
    if (!el || !box || scrolled.current) return
    scrolled.current = true
    if (today) el.scrollTop = Math.max(0, y(now) - 2 * hourPx)
  })
  return (
    <div className="flex min-h-[160px] flex-1 flex-col">
      {allDay.length > 0 && (
        <div className="mb-2 space-y-1 pl-11">
          {allDay.map((e) => (
            <PressRow key={e.id} label={e.title} detail={{ kind: "event", id: e.id }} className="px-2 py-1 text-small font-medium" style={{ background: `color-mix(in oklab, ${colors.get(e.calendar) ?? "#507EEC"} 14%, transparent)` }}>{e.title}</PressRow>
          ))}
        </div>
      )}
      <div ref={scroller} className="relative min-h-0 flex-1 overflow-y-auto" aria-label={today ? "Today" : "Tomorrow"}>
        <div className="relative" style={{ height: (last - first) * hourPx }}>
          {Array.from({ length: last - first }, (_, i) => (
            <div key={i} className="absolute inset-x-0 flex items-start" style={{ top: i * hourPx }}>
              <span className="-mt-[7px] w-11 shrink-0 pr-2 text-right text-[10px] whitespace-nowrap text-faint tabular">{i === 0 ? "" : new Date(day + (first + i) * HOUR).toLocaleTimeString("en-US", { hour: "numeric" })}</span>
              <span className="h-px flex-1 bg-border/70" />
            </div>
          ))}
          {!loaded.node && <Skeleton className="absolute right-1 left-11 h-16 rounded-row" style={{ top: y(today ? now : day + 9 * HOUR) }} />}
          {free.map(([a, b]) => {
            const top = Math.max(y(a) + 1, ...timed.filter((e) => e.start < a && visible(e)).map((e) => box_(e).top + box_(e).height + 1))
            return <FreeStretch key={a} a={a} b={b} top={top} height={y(b) - top - 3} y={y} slot={slot} dragging={dragging} onHold={() => hold([a, b])} />
          })}
          {placed.filter(({ e }) => visible(e)).map(({ e, lane, width }) => {
            const color = colors.get(e.calendar) ?? "#507EEC"
            const { top, height } = box_(e)
            const past = today && e.end < now
            return (
              <PressRow
                key={e.id}
                label={`${e.title} at ${timeOf(e.start)}`}
                detail={{ kind: "event", id: e.id }}
                className={cn("absolute flex-col justify-center gap-0 overflow-hidden border-l-[3px] px-2 hover:brightness-[0.98]", height > 26 ? "py-1" : "py-0 [&>span:first-child]:text-meta", past && "opacity-55")}
                style={{ top, height, left: `calc(44px + (100% - 48px) * ${lane / width})`, width: `calc((100% - 48px) / ${width} - 2px)`, background: `color-mix(in oklab, ${color} 13%, var(--background))`, borderLeftColor: color, borderRadius: 6 }}
              >
                <span className="w-full truncate text-small font-medium">{e.title}</span>
                {height > 34 && <span className="w-full truncate text-meta text-muted-foreground tabular">{timeOf(e.start)}{e.place ? ` · ${e.place}` : ""}</span>}
              </PressRow>
            )
          })}
          {today && (
            <div className="pointer-events-none absolute right-0 left-9 flex items-center" style={{ top: y(now) }} aria-hidden>
              <span className="size-2 -translate-x-1 rounded-full bg-coral" />
              <span className="h-[1.5px] flex-1 bg-coral" />
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

export function TaskRow({ t, source, action }: { t: Task; source: string; action?: React.ReactNode }) {
  const client = useClient()
  const now = currentTime()
  return (
    <PressRow label={t.title} detail={{ kind: "task", id: t.id }} className="items-center py-1.5">
      <RowActions>
        <button aria-label={`Complete ${t.title}`} aria-pressed={t.done} onClick={() => client.completeTask(t.id, !t.done)} className={cn("grid size-[18px] shrink-0 place-items-center rounded-full border-[1.5px] transition-[background-color,border-color,transform] duration-150 active:scale-90 focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:outline-none", t.done ? "border-lime-600 bg-lime-600" : "border-faint hover:border-lime-600")}>
          <Check className={cn("size-2.5 text-white transition-opacity duration-150", t.done ? "opacity-100" : "opacity-0")} strokeWidth={3} />
        </button>
      </RowActions>
      <span className={cn("min-w-0 flex-1 truncate text-body", t.done && "text-muted-foreground line-through decoration-faint")}>{t.title}</span>
      <SourceIcon source={source} mac="Reminders" className="size-3.5 opacity-70" />
      {action ?? <span className={cn("min-w-[58px] shrink-0 text-right text-small whitespace-nowrap tabular", !t.done && t.due! < now ? "text-coral" : "text-muted-foreground")}>{t.due_all_day ? (t.due! < startOf(now) ? "Overdue" : "All day") : timeOf(t.due!)}</span>}
    </PressRow>
  )
}

/** A task he can drag onto a free stretch; the pointer has to travel a few points first, so a click still opens it. */
function DraggableTask({ t, source }: { t: Task; source: string }) {
  const { setNodeRef, listeners, isDragging } = useDraggable({ id: `task-${t.id}`, data: t, disabled: t.done })
  return <div ref={setNodeRef} {...listeners} className={cn("touch-none", isDragging && "opacity-40")}><TaskRow t={t} source={source} /></div>
}

/** A bill or renewal from his mail: what, how much, when, and the one place to act on it. */
function MoneyRow({ f }: { f: FeedItem }) {
  const client = useClient()
  const now = currentTime()
  const Icon = f.kind === "bill" ? Receipt : RefreshCw
  return (
    <PressRow label={`${f.title} ${f.amount ? money(f.amount) : ""} ${f.kind === "bill" ? "due" : "renews"} ${shortDay(f.due_at!, now)}`} detail={{ kind: "feed", id: f.id }} className="items-center py-1.5">
      <span className="grid size-[18px] shrink-0 place-items-center text-muted-foreground"><Icon className="size-3.5" /></span>
      <span className="min-w-0 flex-1 truncate text-body">{f.title}</span>
      {f.amount && <span className="shrink-0 text-small text-muted-foreground tabular">{money(f.amount)}</span>}
      <span className="w-[58px] shrink-0 text-right text-small text-muted-foreground tabular group-hover:hidden group-focus-within:hidden">{shortDay(f.due_at!, now)}</span>
      {f.url && (
        <RowActions className="hidden w-[58px] justify-end group-hover:flex group-focus-within:flex">
          <Button size="xs" variant="secondary" className="h-5 rounded-full px-2 text-meta" onClick={() => client.send({ type: "open", target: f.url! })}>{f.kind === "bill" ? "Pay" : "Manage"}</Button>
        </RowActions>
      )}
    </PressRow>
  )
}

/** Adds a task to his default list; a date in the text is highlighted where he typed it and becomes the due date. Without one it's due on the shown day. */
function TaskAdd({ day }: { day: number }) {
  const client = useClient()
  const { tasks } = useRemyState()
  const [text, setText] = useState("")
  const writable = (tasks?.lists ?? []).filter((l) => l.writable)
  const target = writable.find((l) => l.default)?.id ?? writable[0]?.id
  const parsed = text.trim() ? chrono.parse(text, new Date(currentTime()), { forwardDate: true })[0] : undefined
  if (!target) return null
  const add = () => {
    const title = (parsed ? text.slice(0, parsed.index) + text.slice(parsed.index + parsed.text.length) : text).replace(/s+/g, " ").trim()
    if (!title) return
    const timed = parsed?.start.isCertain("hour")
    const due = parsed ? (timed ? parsed.start.date().getTime() : startOf(parsed.start.date().getTime())) : day
    client.send({ type: "tasks.create", task: { list: target, title, due, due_all_day: !timed } }, "tasks-add")
    setText("")
  }
  return (
    <div className="flex min-h-8 items-start gap-3 rounded-[10px] px-3 focus-within:bg-muted/50">
      <Plus className="mt-[7px] size-[18px] shrink-0 p-px text-faint" />
      <RichTextarea
        value={text}
        rows={1}
        autoHeight
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); add() } else if (e.key === "Escape") setText("") }}
        placeholder="Add a task"
        aria-label="Add a task"
        className="min-w-0 flex-1 resize-none bg-transparent py-[7px] text-body outline-none placeholder:text-faint"
        style={{ width: "100%" }}
      >
        {(v) => (parsed ? <>{v.slice(0, parsed.index)}<span className="rounded-[3px] bg-blue/15 text-blue">{v.slice(parsed.index, parsed.index + parsed.text.length)}</span>{v.slice(parsed.index + parsed.text.length)}</> : v)}
      </RichTextarea>
    </div>
  )
}

function ToDo({ go, day, today }: { go: (view: View) => void; day: number; today: boolean }) {
  const { tasks, feed } = useRemyState()
  const end = nextDay(day)
  const lists = new Map((tasks?.lists ?? []).map((l) => [l.id, l]))
  const due = (tasks?.tasks ?? []).filter((t) => t.due !== undefined && t.due < end && (today ? !t.done || t.due >= day : t.due >= day)).sort((a, b) => Number(Boolean(a.done)) - Number(Boolean(b.done)) || a.due! - b.due!)
  const bills = feed.filter((f) => (f.kind === "bill" || f.kind === "renewal") && f.due_at !== undefined && f.due_at < day + 7 * DAY).sort((a, b) => a.due_at! - b.due_at!)
  const more = <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" onClick={() => go("tasks")}>Tasks <ArrowRight /></Button>
  if (!tasks) return <Section title="To do"><div className="space-y-1 px-3">{[0, 1].map((i) => <Skeleton key={i} className="h-8 rounded-row" />)}</div></Section>
  return (
    <Section title="To do" action={more}>
      {due.length === 0 && bills.length === 0 && <Empty>{today ? "Nothing due today" : "Nothing due tomorrow"}</Empty>}
      <ul aria-label={`${due.filter((t) => !t.done).length} due ${today ? "today" : "tomorrow"}`}>
        <AnimatePresence initial={false}>
          {due.slice(0, 6).map((t) => (
            <motion.li key={t.id} layout="position" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }} transition={spring} className="overflow-hidden">
              <DraggableTask t={t} source={lists.get(t.list)?.source ?? "remy"} />
            </motion.li>
          ))}
          {bills.map((f) => (
            <motion.li key={f.id} layout="position" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }} transition={spring} className="overflow-hidden">
              <MoneyRow f={f} />
            </motion.li>
          ))}
        </AnimatePresence>
      </ul>
      <TaskAdd day={day} />
    </Section>
  )
}
