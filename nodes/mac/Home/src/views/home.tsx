import { AnimatePresence, motion } from "motion/react"
import { useEffect, useRef, useState } from "react"
import { ArrowRight, Check } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Skeleton } from "@/components/ui/skeleton"
import { TextShimmer } from "@/components/ui/text-shimmer"
import { Composer } from "@/components/composer"
import { ReviewCard, RunCard, Section } from "@/components/cards"
import { NextUp } from "@/components/next-up"
import { ConnectApps, NeedsYou, needsEmail } from "@/components/needs-you"
import { WeatherChip } from "@/components/weather"
import { SourceIcon } from "@/components/source-icon"
import { RemyMark } from "@/components/remy-mark"
import { Proactive, ScanStatus } from "@/components/proactive"
import { Fresh, StaleLine } from "@/components/stale"
import { PressRow, RowActions } from "@/components/press-row"
import type { ActivityItem, AgendaItem, CalEvent, Task } from "@/bridge/types"
import { clock as timeOf, dayLabel } from "@/lib/format"
import { dueText, nextToDos } from "@/lib/todos"
import { clock as currentTime, daypart } from "@/lib/clock"
import { timelineEvents } from "@/lib/calendar-adapt"
import { dayColumns } from "@/lib/day-columns"
import { openDetail } from "@/lib/detail"
import { agentColors, spring, useClient, useRemyState } from "@/state"
import { cn } from "@/lib/utils"
import type { View } from "@/shell"
import { openTasksOn } from "@/views/tasks"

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
  const wrap = "-mx-3 mt-3 max-h-[38%] min-h-0 overflow-y-auto border-t pt-3"
  if (!tasks && connection === "offline") return <div className={wrap}><Section title="To do" action={more}><p className="px-3 py-1 text-small text-muted-foreground">Your to-dos show here once Remy reconnects.</p></Section></div>
  if (!tasks) return <div className={wrap}><Section title="To do"><div className="space-y-1 px-3">{[0, 1].map((i) => <Skeleton key={i} className="h-8 rounded-row" />)}</div></Section></div>
  return (
    <div className={wrap}>
      <Section title="To do" action={more}>
        {rows.length === 0 ? (
          <p className="px-3 py-1 text-small text-pretty text-muted-foreground">Nothing with a due date. Add one from an email in Needs you, or say “Hey Remy, remind me to…”</p>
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
  const { runs, confirms, agenda, loaded, apps, calendar, connection, features, settings } = useRemyState()
  const part = daypart()
  const evening = part === "evening"
  const t = currentTime()
  const live = runs.filter((r) => r.state === "running" || r.state === "waiting" || (r.state === "done" && r.changes?.length && features.includes("run.review")))
  const todayLabel = dayLabel(t, t)
  const hidden = new Set(calendar?.calendars.filter((c) => !c.shown).map((c) => c.id))
  const visible = agenda.filter((a) => a.kind === "event" && (!a.calendar || !hidden.has(a.calendar)))
  const today = visible.filter((a) => (a.end ?? a.at) > t && dayLabel(a.at, t) === todayLabel)
  const tomorrow = visible.filter((a) => dayLabel(a.at, t) === "Tomorrow")
  const showTomorrow = evening && today.length === 0
  const events = (showTomorrow ? tomorrow : today).slice(0, 5)
  const connected = apps.some((a) => a.status === "connected")
  const full = (e: AgendaItem) => calendar?.events.find((x) => x.id === e.id || (!e.calendar && x.title === e.title && Math.abs(x.start - e.at) < 60_000))
  return { evening, t, live, events, showTomorrow, connected, needsConnect: connection !== "offline" && loaded.apps && !connected && confirms.length === 0, needsEmail: loaded.apps && needsEmail(settings, apps), loaded, agenda, runs, full }
}

function Working({ live }: { live: ReturnType<typeof useDay>["live"] }) {
  const client = useClient()
  const { runs, writing } = useRemyState()
  if (!live.length) return null
  const running = live.filter((r) => r.state !== "done")
  const dense = running.length > 3
  return (
    <Section title="Working on" action={running.length > 1 ? <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" disabled={writing["stop-all"]} onClick={() => client.stopRun()}>Stop all</Button> : undefined}>
      <div className={cn("px-3", dense ? "space-y-1.5" : "space-y-2")}>
        <AnimatePresence initial={false} mode="popLayout">
          {live.map((run) => (
            <motion.div layout key={run.id} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, transition: { duration: 0.15 } }} transition={spring}>
              {run.state === "done" ? <ReviewCard run={run} /> : <RunCard run={run} dense={dense} color={agentColors[(run.slot ?? runs.indexOf(run)) % agentColors.length]} />}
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
  const { calendar, agenda, loaded } = useRemyState()
  const scroller = useRef<HTMLDivElement>(null)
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
    if (el) el.scrollTop = Math.max(0, y(now) - 2 * HOUR_PX)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {allDay.length > 0 && (
        <div className="mb-2 max-h-[88px] shrink-0 space-y-1 overflow-y-auto pl-11" aria-label="All day">
          {allDay.map((e) => (
            <PressRow key={e.id} label={e.title} detail={{ kind: "event", id: e.id }} className="px-2 py-1 text-small font-medium" style={{ background: `color-mix(in oklab, ${colors.get(e.calendar) ?? "#507EEC"} 14%, transparent)` }}><span className="min-w-0 flex-1 truncate" title={e.title}>{e.title}</span></PressRow>
          ))}
        </div>
      )}
      <div ref={scroller} className="relative min-h-0 flex-1 overflow-y-auto" aria-label="Today">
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
            return (
              <PressRow
                key={e.id}
                label={`${e.title} at ${timeOf(e.start)}`}
                detail={{ kind: "event", id: e.id }}
                className={cn("absolute flex-col gap-0 overflow-hidden border-l-[3px] px-2 py-1 hover:brightness-[0.98]", past && "opacity-55")}
                style={{ top, height, ...col(block.column, block.columns), background: `color-mix(in oklab, ${color} 13%, var(--background))`, borderLeftColor: color, borderRadius: 6 }}
              >
                <span className="w-full truncate text-small font-medium" title={e.title}>{e.title}</span>
                {height > 34 && <span className="w-full truncate text-meta text-muted-foreground tabular">{timeOf(e.start)}{e.place ? ` · ${e.place}` : ""}</span>}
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

/** A first day: asks to try, picked from what's connected, and how to call Remy. Gone once he has asked anything. */
function Starters({ go }: { go: (view: View) => void }) {
  const client = useClient()
  const { apps, turns, loaded, settings, paused } = useRemyState()
  if (paused || !loaded.node || turns.length) return null
  const has = (slug: string) => apps.some((a) => a.slug === slug && a.status === "connected")
  const asks = [
    has("gmail") && "What needs my attention in my inbox?",
    has("slack") && "What did I miss in Slack today?",
    "What's due this week?",
    "Remind me to call Mom at 6 tonight",
    "Find the PDF I downloaded yesterday",
  ].filter((a): a is string => Boolean(a)).slice(0, 4)
  return (
    <section aria-label="Try Remy" className="mt-4">
      <p className="px-0.5 text-small text-muted-foreground">{settings?.wake?.on === false ? "Tap one to try it." : "Say “Hey Remy” anytime, or tap one to try it."}</p>
      <div className="mt-2 flex flex-wrap gap-2">
        {asks.map((a) => (
          <Button key={a} size="sm" variant="pill" className="btn-frost h-8 rounded-full px-3.5 text-[13px] active:scale-[0.97]" onClick={() => { client.ask(a); go("chat") }}>
            Hey Remy, {a[0].toLowerCase() + a.slice(1)}
          </Button>
        ))}
      </div>
    </section>
  )
}

const homeParts = ["feed", "suggestions", "tasks", "calendar", "apps"] as const

/** Home: the day on the left as a timeline, what needs you on the right as cards. */
export function Home({ go }: { go: (view: View) => void }) {
  const d = useDay()
  return (
    <div data-home className="grid h-full min-h-0 grid-cols-[292px_minmax(0,1fr)]">
      <aside className="flex min-h-0 flex-col px-4 pt-1 pb-4">
        <header className="mb-3 px-1">
          <p className="text-small text-muted-foreground">{new Date(d.t).toLocaleDateString("en-US", { weekday: "long" })}</p>
          <h1 className="text-display font-semibold whitespace-nowrap">{new Date(d.t).toLocaleDateString("en-US", { month: "long", day: "numeric" })}</h1>
          <div className="-ml-1 mt-1.5"><WeatherChip agenda={d.agenda} evening={d.evening} /></div>
        </header>
        <Fresh parts={["calendar"]}>
          <NextUp />
          <DayTimeline />
        </Fresh>
        <Fresh parts={["tasks"]}><ToDo go={go} /></Fresh>
      </aside>
      <div className="@container/home min-h-0 overflow-y-auto px-6 pt-1 pb-12">
        <Composer />
        <AnswerPeek go={go} />
        <Starters go={go} />
        <div className="mt-5 -mx-3 space-y-4">
          {d.needsEmail && <Fresh parts={["apps"]}><div className="px-3"><ConnectApps email /></div></Fresh>}
          <ScanStatus />
          <Working live={d.live} />
          <Fresh parts={["feed", "apps"]}>{d.needsConnect ? (!d.needsEmail && <div className="px-3"><ConnectApps onBrowse={() => go("settings")} /></div>) : <NeedsYou cards limit={5} onSeeAll={() => go("inbox")} />}</Fresh>
          <Fresh parts={["suggestions"]}><Proactive cards limit={3} onChat={() => go("chat")} /></Fresh>
        </div>
        <StaleLine parts={homeParts} />
      </div>
    </div>
  )
}
