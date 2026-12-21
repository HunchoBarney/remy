import { AnimatePresence, motion, useReducedMotionConfig } from "motion/react"
import { useEffect, useRef, useState, type ReactNode } from "react"
import { ArrowRight, Check, ChevronRight } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Skeleton } from "@/components/ui/skeleton"
import { TextShimmer } from "@/components/ui/text-shimmer"
import { Composer } from "@/components/composer"
import { ReviewCard, RunCard, Section } from "@/components/cards"
import { NextEvent, useNextEvent } from "@/components/next-up"
import Counter from "@/vendor/react-bits/Counter"
import { ConnectApps, NeedsYou } from "@/components/needs-you"
import { WeatherChip } from "@/components/weather"
import { SourceIcon } from "@/components/source-icon"
import { RemyMark } from "@/components/remy-mark"
import { Proactive, ScanStatus } from "@/components/proactive"
import { Fresh, StaleLine } from "@/components/stale"
import { PressRow, RowActions } from "@/components/press-row"
import type { ActivityItem, CalEvent, Task } from "@/bridge/types"
import { clock as timeOf } from "@/lib/format"
import { dueText, nextToDos } from "@/lib/todos"
import { clock as currentTime } from "@/lib/clock"
import { dayWindow, leaveFor } from "@/lib/day-strip"
import { timelineEvents } from "@/lib/calendar-adapt"
import { dayColumns } from "@/lib/day-columns"
import { openDetail } from "@/lib/detail"
import { agentColors, spring, useClient, useRemyState } from "@/state"
import { cn } from "@/lib/utils"
import type { View } from "@/shell"
import { openTasksOn } from "@/views/tasks"
import "./home.css"

export function useUndo() {
  const client = useClient()
  return async (item: ActivityItem) => {
    if (await client.undo(item.id, item.run)) toast(`Undid “${item.text}”`, { description: item.app })
  }
}

function TaskRow({ t, source, onToggle }: { t: Task; source: string; onToggle: () => void }) {
  const due = dueText(t, currentTime())
  return (
    <PressRow label={`${t.title}, ${due.overdue ? "overdue" : `due ${due.text}`}`} detail={{ kind: "task", id: t.id }} className="items-center py-1.5">
      <RowActions>
        <button aria-label={`Complete ${t.title}`} aria-pressed={t.done} onClick={onToggle} className={cn("grid size-[18px] shrink-0 place-items-center rounded-full border-[1.5px] transition-[background-color,border-color,transform] duration-150 active:scale-90 focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:outline-none", t.done ? "border-lime-600 bg-lime-600" : "border-faint hover:border-lime-600")}>
          <Check className={cn("size-2.5 text-white transition-opacity duration-150", t.done ? "opacity-100" : "opacity-0")} strokeWidth={3} />
        </button>
      </RowActions>
      <span className={cn("min-w-0 flex-1 truncate text-body", t.done && "text-muted-foreground line-through decoration-faint")}>{t.title}</span>
      <SourceIcon source={source} mac="Reminders" className="size-3.5 opacity-70" />
      <span className={cn("min-w-[58px] shrink-0 text-right text-small whitespace-nowrap tabular", due.overdue ? "text-coral" : "text-muted-foreground")}>{due.text}</span>
    </PressRow>
  )
}

/** The next three to-dos with a due date, overdue first, whether or not any is due today. One checked off here stays, struck through, so it can be unchecked. */
function ToDo({ go }: { go: (view: View) => void }) {
  const client = useClient()
  const { tasks, connection, macFresh } = useRemyState()
  const [checked, setChecked] = useState<string[]>([])
  const lists = new Map((tasks?.lists ?? []).map((l) => [l.id, l]))
  const { rows, shown, open } = nextToDos(tasks?.tasks ?? [], checked)
  const toggle = (t: Task) => {
    if (!t.done) setChecked((c) => [...c, t.id])
    client.completeTask(t.id, !t.done)
  }
  const later = open - shown
  const more = <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" onClick={() => { if (later > 0) openTasksOn("all"); go("tasks") }}>{later > 0 ? <><span className="tabular">{later}</span> more</> : "Tasks"} <ArrowRight /></Button>
  const wrap = "day-todos -mx-3 mt-2 max-h-[38%] min-h-0 overflow-y-auto border-t pt-2"
  if (!tasks && connection === "offline") return <div className={wrap}><Section title="To do" action={more}><p className="px-3 py-1 text-small text-muted-foreground">Your to-dos show here once Remy reconnects.</p></Section></div>
  if (!tasks) return <div className={wrap}><Section title="To do"><div className="space-y-1 px-3">{[0, 1].map((i) => <Skeleton key={i} className="h-8 rounded-row" />)}</div></Section></div>
  return (
    <div className={wrap}>
      <Section title="To do" action={more}>
        {rows.length === 0 ? (
          <p className="px-3 py-1 text-small text-muted-foreground">Nothing with a due date</p>
        ) : (
          <ul aria-label={`Next ${shown} of ${open} to-dos with a due date`}>
            <AnimatePresence initial={false}>
              {rows.map((t) => (
                <motion.li key={t.id} layout="position" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }} transition={spring} className="overflow-hidden" data-live={(macFresh.tasks && lists.get(t.list)?.source === "mac") || undefined}>
                  <TaskRow t={t} source={lists.get(t.list)?.source ?? "remy"} onToggle={() => toggle(t)} />
                </motion.li>
              ))}
            </AnimatePresence>
          </ul>
        )}
      </Section>
    </div>
  )
}

function AnswerPeek({ go }: { go: (view: View) => void }) {
  const { turns, voice } = useRemyState()
  const last = turns[turns.length - 1]
  const fresh = last && last.who === "remy" && currentTime() - last.at < 3 * 60_000
  const thinking = voice.state === "thinking"
  return (
    <AnimatePresence initial={false}>
      {(thinking || fresh) && (
        <motion.div key="peek" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.24, ease: [0.23, 1, 0.32, 1] }} className="overflow-hidden">
          <PressRow label="Open chat" onPress={() => go("chat")} className="mt-2 items-center bg-muted/50">
            <RemyMark size={18} blink={false} className="shrink-0" />
            <div className="min-w-0 flex-1 text-body">{thinking ? <TextShimmer as="span" duration={1.6}>Thinking</TextShimmer> : <p className="line-clamp-2 text-pretty">{last.text}</p>}</div>
            {!thinking && <ArrowRight className="size-3.5 shrink-0 text-muted-foreground" />}
          </PressRow>
        </motion.div>
      )}
    </AnimatePresence>
  )
}

function useDay() {
  const { runs, confirms, agenda, loaded, apps, calendar, connection, features, travel, errors, feed, stale } = useRemyState()
  const next = useNextEvent()
  const live = runs.filter((r) => r.state === "running" || r.state === "waiting" || (r.state === "done" && r.changes?.length && features.includes("run.review")))
  const hidden = new Set(calendar?.calendars.filter((c) => !c.shown).map((c) => c.id))
  const visible = agenda.filter((item) => !item.calendar || !hidden.has(item.calendar))
  const connected = apps.some((a) => a.status === "connected")
  const needsConnect = connection !== "offline" && loaded.apps && !connected && confirms.length === 0 && feed.length === 0
  const ready = connection === "online" && stale.calendar === undefined && calendar && !calendar.loading && !errors["load-calendar"] && calendar.from <= next.now && calendar.to >= next.now
  const { minutes, departure } = dayWindow(ready ? next.left : [], travel, next.now)
  return { live, agenda: visible, needsConnect, next, minutes, departure }
}

function Working({ live }: { live: ReturnType<typeof useDay>["live"] }) {
  const client = useClient()
  const { runs, writing } = useRemyState()
  if (!live.length) return null
  const running = live.filter((r) => r.state !== "done")
  return (
    <Section title="Working on" action={running.length > 1 ? <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" disabled={writing["stop-all"]} onClick={() => client.stopRun()}>Stop all</Button> : undefined}>
      <div className="space-y-1.5 px-3">
        <AnimatePresence initial={false} mode="popLayout">
          {live.map((run) => (
            <motion.div layout key={run.id} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, transition: { duration: 0.15 } }} transition={spring}>
              {run.state === "done" ? <ReviewCard run={run} /> : <RunCard run={run} dense color={agentColors[(run.slot ?? runs.indexOf(run)) % agentColors.length]} />}
            </motion.div>
          ))}
        </AnimatePresence>
      </div>
    </Section>
  )
}

const HOUR_PX = 44

/** The hours the day timeline spans: 7 AM to 11 PM, widened to the whole hour of any event that starts earlier or ends later. */
export function timelineHours(timed: Pick<CalEvent, "start" | "end">[], dayStart: number) {
  const hour = (ms: number) => Math.min(24, Math.max(0, (ms - dayStart) / 3_600_000))
  return {
    first: Math.min(7, ...timed.map((e) => Math.floor(hour(e.start)))),
    last: Math.max(23, ...timed.map((e) => Math.ceil(hour(e.end)))),
  }
}

/** Today's hours: today's hours with each event placed at its time and a line at now. */
export function DayTimeline() {
  const { calendar, agenda, loaded, travel } = useRemyState()
  const scroller = useRef<HTMLDivElement>(null)
  const initialScroll = useRef<number | null>(null)
  const now = currentTime()
  const start = new Date(now); start.setHours(0, 0, 0, 0)
  const tomorrow = new Date(start); tomorrow.setDate(tomorrow.getDate() + 1)
  const end = tomorrow.getTime()
  const colors = new Map((calendar?.calendars ?? []).map((c) => [c.id, c.color]))
  const events = timelineEvents(calendar, agenda, start.getTime(), end)
  const allDay = events.filter((e) => e.all_day)
  const timed = events.filter((e) => !e.all_day).sort((a, b) => a.start - b.start)
  const { first, last } = timelineHours(timed, start.getTime())
  const y = (ms: number) => ((ms - start.getTime()) / 3_600_000 - first) * HOUR_PX
  const blocks = dayColumns(timed)
  const [more, setMore] = useState<string | null>(null)
  const col = (column: number, columns: number) => ({ left: `calc(44px + (100% - 48px) * ${column / columns})`, width: `calc((100% - 48px) / ${columns} - 2px)` })
  useEffect(() => {
    const el = scroller.current
    if (!el) return
    const position = () => {
      if (initialScroll.current !== null && el.scrollTop !== initialScroll.current) return
      el.scrollTop = Math.max(0, y(now) - 19)
      initialScroll.current = el.scrollTop
    }
    position()
    const resize = new ResizeObserver(position)
    resize.observe(el)
    return () => resize.disconnect()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [first])
  return (
    <div className="day-grid flex min-h-0 flex-1 flex-col">
      {allDay.length > 0 && (
        <div className="mb-2 max-h-[88px] shrink-0 space-y-1 overflow-y-auto pl-11" aria-label="All day">
          {allDay.map((e) => (
            <PressRow key={e.id} label={e.title} detail={{ kind: "event", id: e.id }} className="px-2 py-1 text-small font-medium" style={{ background: `color-mix(in oklab, ${colors.get(e.calendar) ?? "#507EEC"} 14%, transparent)` }}><span className="min-w-0 flex-1 truncate" title={e.title}>{e.title}</span></PressRow>
          ))}
        </div>
      )}
      <div ref={scroller} className="relative min-h-0 flex-1 overflow-y-auto" role="region" aria-label="Today" tabIndex={0}>
        <div className="relative" style={{ height: (last - first) * HOUR_PX }}>
          {Array.from({ length: last - first }, (_, i) => (
            <div key={i} className="absolute inset-x-0 flex items-start" style={{ top: i * HOUR_PX }}>
              <span className="-mt-[7px] w-11 shrink-0 pr-2 text-right text-[10px] whitespace-nowrap text-faint tabular">{i === 0 ? "" : new Date(start.getTime() + (first + i) * 3_600_000).toLocaleTimeString("en-US", { hour: "numeric" })}</span>
              <span className="h-px flex-1 bg-border/70" />
            </div>
          ))}
          {!loaded.node && !calendar?.events.length && <Skeleton className="absolute right-1 left-11 h-16 rounded-row" style={{ top: y(now) }} />}
          {blocks.map((block) => {
            if (block.kind === "more") {
              const top = Math.max(0, y(block.start))
              return (
                <Popover key={block.id} open={more === block.id} onOpenChange={(open) => setMore(open ? block.id : null)}>
                  <PopoverTrigger asChild>
                    <button aria-label={`${block.events.length} more meetings`} className="absolute grid place-items-center rounded-[6px] border border-dashed bg-background/80 text-small font-medium text-muted-foreground tabular outline-none transition-colors duration-150 hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50" style={{ top, height: Math.max(22, y(block.end) - top - 2), ...col(block.column, block.columns) }}>
                      +{block.events.length}
                    </button>
                  </PopoverTrigger>
                  <PopoverContent align="start" side="right" aria-label="More meetings" className="max-h-(--radix-popover-content-available-height) w-64 gap-0 overflow-y-auto p-1.5 motion-reduce:animate-none">
                    {block.events.map((e) => (
                      <PressRow key={e.id} label={`${e.title} at ${timeOf(e.start)}`} onPress={() => { setMore(null); openDetail({ kind: "event", id: e.id }) }} className="items-center gap-2 px-2 py-1.5">
                        <span className="size-2 shrink-0 rounded-full" style={{ background: colors.get(e.calendar) ?? "#507EEC" }} />
                        <span className="min-w-0 flex-1 truncate text-small" title={e.title}>{e.title}</span>
                        <span className="shrink-0 text-meta text-muted-foreground tabular">{timeOf(e.start)}</span>
                      </PressRow>
                    ))}
                  </PopoverContent>
                </Popover>
              )
            }
            const { e } = block
            const color = colors.get(e.calendar) ?? "#507EEC"
            const top = Math.max(0, y(e.start))
            const height = Math.max(22, y(e.end) - top - 2)
            const past = e.end < now
            const leave = leaveFor(e, travel[e.id], now)
            return (
              <PressRow
                key={e.id}
                label={`${e.title} at ${timeOf(e.start)}`}
                detail={{ kind: "event", id: e.id }}
                className={cn("absolute flex-col gap-0 overflow-hidden border-l-[3px] px-2 py-1 hover:brightness-[0.98]", past && "text-muted-foreground")}
                style={{ top, height, ...col(block.column, block.columns), background: `color-mix(in oklab, ${color} 13%, var(--background))`, borderLeftColor: color, borderRadius: 6 }}
              >
                <span className="w-full truncate text-small font-medium" title={e.title}>{e.title}</span>
                {height > 34 && <span className="w-full truncate text-meta text-muted-foreground tabular">{timeOf(e.start)}{e.place ? ` · ${e.place}` : ""}</span>}
                {leave && height >= 54 && <span className="w-full truncate text-meta tabular">Leave {timeOf(leave.at)}{leave.travel && ` · ${leave.travel}`}</span>}
              </PressRow>
            )
          })}
          <div className="pointer-events-none absolute right-0 left-9 flex items-center" style={{ top: y(now) }} aria-hidden>
            <span className="size-2 -translate-x-1 rounded-full bg-coral" />
            <span className="h-[1.5px] flex-1 bg-coral" />
          </div>
        </div>
      </div>
    </div>
  )
}

const homeParts = ["feed", "apps", "suggestions", "tasks", "calendar"] as const

export function Home({ go, preview }: { go: (view: View) => void; preview?: ReactNode }) {
  const { live, needsConnect, agenda, next, minutes, departure } = useDay()
  const reduce = useReducedMotionConfig()
  const date = new Date(next.now)
  return (
    <div data-home>
      <header className="day-strip">
        <button className="day-date" onClick={() => go("calendar")} aria-label={`Open Calendar, ${date.toLocaleDateString("en-US", { dateStyle: "full" })}`}>
          <span>{date.toLocaleDateString("en-US", { weekday: "long" })} · {timeOf(next.now)}</span>
          <span>{date.toLocaleDateString("en-US", { month: "long", day: "numeric" })} <ChevronRight size={16} /></span>
        </button>
        <div className="day-conditions">
          <WeatherChip agenda={agenda} departure={departure} now={next.now} />
          {preview}
        </div>
      </header>
      <aside className="day-column">
        <Fresh parts={["calendar"]}>
          <div className="day-next">
            <NextEvent next={next} />
            {minutes !== undefined && minutes > 15 && (
              <div className="day-gap">
                <span>{reduce ? minutes : <Counter value={minutes} fontSize={13} fontWeight={550} tabular intro={false} duration={0.18} bounce={0} motionBlur={false} stagger={0} padding={0} gap={0} fade={0} />} min free</span>
                {next.event?.prep?.length ? (
                  <Popover>
                    <PopoverTrigger asChild><button className="flex items-center gap-1 text-event-blue-strong">Meeting prep <ChevronRight size={13} /></button></PopoverTrigger>
                    <PopoverContent align="end" className="max-w-[calc(100vw-24px)] motion-reduce:animate-none" aria-label="Meeting prep">
                      <h2 className="font-medium wrap-anywhere">{next.event.title}</h2>
                      {next.event.prep.map((item, i) => <p key={i} className="text-body wrap-anywhere">{item.title}{item.meta && <span className="block text-small text-muted-foreground">{item.meta}</span>}</p>)}
                    </PopoverContent>
                  </Popover>
                ) : null}
              </div>
            )}
          </div>
          <DayTimeline />
        </Fresh>
        <Fresh parts={["tasks"]}><ToDo go={go} /></Fresh>
      </aside>
      <div className="day-work @container/home">
        <div className="day-ask">
          <Composer />
          <AnswerPeek go={go} />
        </div>
        <div className="day-decisions">
          <ScanStatus />
          <Fresh parts={["feed", "apps"]}>{needsConnect ? <div className="px-3"><ConnectApps onBrowse={() => go("settings")} /></div> : <NeedsYou limit={5} onSeeAll={() => go("inbox")} />}</Fresh>
          <Working live={live} />
          <Fresh parts={["suggestions"]}><Proactive limit={3} onChat={() => go("chat")} /></Fresh>
        </div>
        <StaleLine parts={homeParts} />
      </div>
    </div>
  )
}
