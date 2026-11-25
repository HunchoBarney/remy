import { AnimatePresence, motion } from "motion/react"
import { useEffect, useRef } from "react"
import { ArrowRight, Car, Check, Video } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { TextShimmer } from "@/components/ui/text-shimmer"
import { Composer } from "@/components/composer"
import { Empty, RunCard, Section } from "@/components/cards"
import { ConnectApps, NeedsYou } from "@/components/needs-you"
import { WeatherChip } from "@/components/weather"
import { SourceIcon } from "@/components/source-icon"
import { RemyMark } from "@/components/remy-mark"
import { Proactive } from "@/components/proactive"
import { PressRow, RowActions } from "@/components/press-row"
import type { ActivityItem, AgendaItem, CalEvent, Task } from "@/bridge/types"
import { clock as timeOf, dayLabel, longDay, until } from "@/lib/format"
import { clock as currentTime, daypart } from "@/lib/clock"
import { href } from "@/lib/calendar-adapt"
import { agentColors, spring, useClient, useRemyState } from "@/state"
import { cn } from "@/lib/utils"
import { useDirection } from "@/lib/direction"
import { People } from "@/components/person"
import type { View } from "@/shell"

export function useUndo() {
  const client = useClient()
  return (item: ActivityItem) => {
    client.send({ type: "undo", activity: item.id }, `undo-${item.id}`)
    toast(`Undid “${item.text}”`, { description: item.app })
  }
}

function EventRow({ e, next }: { e: AgendaItem; next: boolean }) {
  const client = useClient()
  const { calendar } = useRemyState()
  const now = currentTime()
  const full = calendar?.events.find((x) => x.id === e.id || (x.title === e.title && Math.abs(x.start - e.at) < 60_000))
  const leave = full?.leave_by
  return (
    <PressRow label={`${e.title} at ${timeOf(e.at)}`} detail={{ kind: "event", id: full?.id ?? e.id }} className="items-center">
      <span className={cn("h-8 w-[3px] shrink-0 rounded-full", next ? "bg-blue" : "bg-[var(--border-strong)]")} />
      <div className="min-w-0 flex-1">
        <p className="truncate text-body font-medium">{e.title}</p>
        <p className="flex items-center gap-1 truncate text-small text-muted-foreground">
          <span className="tabular">{timeOf(e.at)}</span>
          {next && leave && leave > now ? (
            <><span className="text-faint">·</span><Car className="size-3 shrink-0 text-blue" /><span className="truncate text-blue">Leave by {timeOf(leave)}</span></>
          ) : e.place ? (
            <><span className="text-faint">·</span><span className="truncate">{e.place}</span></>
          ) : null}
        </p>
      </div>
      {next && e.link ? (
        <RowActions>
          <Button size="xs" className="rounded-full px-2.5" onClick={() => client.send({ type: "open", target: href(e.link!) })}><Video /> Join</Button>
        </RowActions>
      ) : next ? (
        <span className="shrink-0 text-small text-blue tabular">{until(e.at, now)}</span>
      ) : null}
    </PressRow>
  )
}

function TaskRow({ t, source }: { t: Task; source: string }) {
  const client = useClient()
  const now = currentTime()
  const end = new Date(now); end.setHours(23, 59, 59, 999)
  return (
    <PressRow label={t.title} detail={{ kind: "task", id: t.id }} className="items-center py-1.5">
      <RowActions>
        <button aria-label={`Complete ${t.title}`} aria-pressed={t.done} onClick={() => client.completeTask(t.id, !t.done)} className={cn("grid size-[18px] shrink-0 place-items-center rounded-full border-[1.5px] transition-[background-color,border-color,transform] duration-150 active:scale-90 focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:outline-none", t.done ? "border-lime-600 bg-lime-600" : "border-faint hover:border-lime-600")}>
          <Check className={cn("size-2.5 text-white transition-opacity duration-150", t.done ? "opacity-100" : "opacity-0")} strokeWidth={3} />
        </button>
      </RowActions>
      <span className={cn("min-w-0 flex-1 truncate text-body", t.done && "text-muted-foreground line-through decoration-faint")}>{t.title}</span>
      <SourceIcon source={source} mac="Reminders" className="size-3.5 opacity-70" />
      <span className={cn("w-[58px] shrink-0 text-right text-small tabular", !t.done && t.due! < now ? "text-coral" : "text-muted-foreground")}>{t.due_all_day ? (t.due! < new Date(end).setHours(0, 0, 0, 0) ? "Overdue" : "Today") : timeOf(t.due!)}</span>
    </PressRow>
  )
}

function ToDo({ go }: { go: (view: View) => void }) {
  const { tasks } = useRemyState()
  const end = new Date(currentTime()); end.setHours(23, 59, 59, 999)
  const lists = new Map((tasks?.lists ?? []).map((l) => [l.id, l]))
  const due = (tasks?.tasks ?? []).filter((t) => t.due !== undefined && t.due <= end.getTime()).sort((a, b) => Number(Boolean(a.done)) - Number(Boolean(b.done)) || a.due! - b.due!)
  const more = <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" onClick={() => go("tasks")}>Tasks <ArrowRight /></Button>
  if (!tasks) return <Section title="To do"><div className="space-y-1 px-3">{[0, 1].map((i) => <Skeleton key={i} className="h-8 rounded-row" />)}</div></Section>
  return (
    <Section title="To do" action={more}>
      {due.length === 0 ? (
        <Empty>Nothing due today</Empty>
      ) : (
        <ul aria-label={`${due.filter((t) => !t.done).length} due today`}>
          <AnimatePresence initial={false}>
            {due.slice(0, 6).map((t) => (
              <motion.li key={t.id} layout="position" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }} transition={spring} className="overflow-hidden">
                <TaskRow t={t} source={lists.get(t.list)?.source ?? "remy"} />
              </motion.li>
            ))}
          </AnimatePresence>
        </ul>
      )}
    </Section>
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
  const { runs, confirms, agenda, loaded, apps, calendar, connection } = useRemyState()
  const part = daypart()
  const evening = part === "evening"
  const t = currentTime()
  const live = runs.filter((r) => r.state === "running" || r.state === "waiting")
  const todayLabel = dayLabel(t, t)
  const today = agenda.filter((a) => a.kind === "event" && (a.end ?? a.at) > t && dayLabel(a.at, t) === todayLabel)
  const tomorrow = agenda.filter((a) => a.kind === "event" && dayLabel(a.at, t) === "Tomorrow")
  const showTomorrow = evening && today.length === 0
  const events = (showTomorrow ? tomorrow : today).slice(0, 5)
  const connected = apps.some((a) => a.status === "connected")
  const full = (e: AgendaItem) => calendar?.events.find((x) => x.id === e.id || (x.title === e.title && Math.abs(x.start - e.at) < 60_000))
  return { evening, t, live, events, showTomorrow, connected, needsConnect: connection !== "offline" && loaded.apps && !connected && confirms.length === 0, loaded, agenda, runs, full }
}

function Working({ live }: { live: ReturnType<typeof useDay>["live"] }) {
  const client = useClient()
  const { runs } = useRemyState()
  if (!live.length) return null
  return (
    <Section title="Working on" action={live.length > 1 ? <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" onClick={() => client.send({ type: "stop" }, "stop-all")}>Stop all</Button> : undefined}>
      <div className="space-y-2 px-3">
        <AnimatePresence initial={false} mode="popLayout">
          {live.map((run) => (
            <motion.div layout key={run.id} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, transition: { duration: 0.15 } }} transition={spring}>
              <RunCard run={run} color={agentColors[runs.indexOf(run) % agentColors.length]} />
            </motion.div>
          ))}
        </AnimatePresence>
      </div>
    </Section>
  )
}

/** The Ledger direction's lead: the next event, with who's in it and the one action it needs. */
function NextUp({ e, full }: { e: AgendaItem; full?: CalEvent }) {
  const client = useClient()
  const now = currentTime()
  const leave = full?.leave_by
  const people = full?.attendees ?? []
  return (
    <PressRow label={`Next: ${e.title} at ${timeOf(e.at)}`} detail={{ kind: "event", id: full?.id ?? e.id }} className="items-center gap-4 border bg-card px-4 py-3 shadow-[0_1px_2px_rgb(0_0_0/0.04)] hover:bg-card hover:border-[var(--border-strong)]">
      <div className="w-[80px] shrink-0">
        <p className="text-lead font-semibold whitespace-nowrap tabular">{timeOf(e.at)}</p>
        <p className="text-small text-blue tabular">{until(e.at, now)}</p>
      </div>
      <span className="h-9 w-px shrink-0 bg-border" />
      <div className="min-w-0 flex-1">
        <p className="truncate text-body font-medium">{e.title}</p>
        <p className="flex items-center gap-1 truncate text-small text-muted-foreground">
          {leave && leave > now ? <><Car className="size-3 shrink-0 text-blue" /><span className="truncate text-blue">Leave by {timeOf(leave)}{full?.travel ? ` · ${full.travel}` : ""}</span></> : <span className="truncate">{e.place}</span>}
        </p>
      </div>
      {people.length > 0 && <People people={people} max={4} />}
      {e.link && (
        <RowActions>
          <Button size="sm" className="rounded-full px-3" onClick={() => client.send({ type: "open", target: href(e.link!) })}><Video /> Join</Button>
        </RowActions>
      )}
    </PressRow>
  )
}

/** Ledger: one dense column in priority order, like a mail client's list. */
function HomeLedger({ go }: { go: (view: View) => void }) {
  const d = useDay()
  const [next, ...rest] = d.events
  return (
    <div className="mx-auto w-full max-w-[680px] px-8 pt-1 pb-12">
      <header className="mb-4 flex items-center justify-between gap-4 px-1">
        <h1 className="text-display font-semibold tracking-[-0.015em]">{longDay(d.t)}</h1>
        <WeatherChip agenda={d.agenda} evening={d.evening} />
      </header>
      <Composer />
      <AnswerPeek go={go} />
      <div className="mt-6 -mx-3 space-y-7">
        {!d.loaded.node ? <div className="px-3"><Skeleton className="h-[62px] rounded-card" /></div> : next && !d.showTomorrow && <div className="px-3"><NextUp e={next} full={d.full(next)} /></div>}
        <Working live={d.live} />
        {d.needsConnect ? <div className="px-3"><ConnectApps onBrowse={() => go("settings")} /></div> : <NeedsYou limit={d.evening ? 3 : 4} onSeeAll={() => go("inbox")} />}
        <Proactive limit={3} />
        <Section title={d.showTomorrow ? "Tomorrow" : "Later today"} action={<Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" onClick={() => go("calendar")}>Calendar <ArrowRight /></Button>}>
          {(d.showTomorrow ? d.events : rest).length === 0 ? <Empty>{d.showTomorrow ? "Nothing tomorrow" : "Nothing else today"}</Empty> : <ol>{(d.showTomorrow ? d.events : rest).map((e) => <li key={e.id}><EventRow e={e} next={false} /></li>)}</ol>}
        </Section>
        <ToDo go={go} />
      </div>
    </div>
  )
}

const HOUR_PX = 44

/** The Desk direction's day: today's hours with each event placed at its time and a line at now. */
function DayTimeline() {
  const { calendar, agenda, loaded } = useRemyState()
  const scroller = useRef<HTMLDivElement>(null)
  const now = currentTime()
  const start = new Date(now); start.setHours(0, 0, 0, 0)
  const end = start.getTime() + 24 * 3_600_000
  const shown = new Set((calendar?.calendars ?? []).filter((c) => c.shown).map((c) => c.id))
  const colors = new Map((calendar?.calendars ?? []).map((c) => [c.id, c.color]))
  const fromCal = (calendar?.events ?? []).filter((e) => (!calendar || shown.has(e.calendar)) && e.start < end && e.end > start.getTime())
  const events: CalEvent[] = fromCal.length ? fromCal : agenda.filter((a) => a.kind === "event" && a.at < end && a.at >= start.getTime()).map((a) => ({ id: a.id, calendar: "", title: a.title, start: a.at, end: a.end ?? a.at + 1_800_000, place: a.place, link: a.link }))
  const allDay = events.filter((e) => e.all_day)
  const timed = events.filter((e) => !e.all_day).sort((a, b) => a.start - b.start)
  const first = 7, last = 23
  const y = (ms: number) => ((ms - start.getTime()) / 3_600_000 - first) * HOUR_PX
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
  useEffect(() => {
    const el = scroller.current
    if (el) el.scrollTop = Math.max(0, y(now) - 2 * HOUR_PX)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {allDay.length > 0 && (
        <div className="mb-2 space-y-1 pl-11">
          {allDay.map((e) => (
            <PressRow key={e.id} label={e.title} detail={{ kind: "event", id: e.id }} className="px-2 py-1 text-small font-medium" style={{ background: `color-mix(in oklab, ${colors.get(e.calendar) ?? "#507EEC"} 14%, transparent)` }}>{e.title}</PressRow>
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
          {!loaded.node && <Skeleton className="absolute right-1 left-11 h-16 rounded-row" style={{ top: y(now) }} />}
          {placed.map(({ e, lane, width }) => {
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
                style={{ top, height, left: `calc(44px + (100% - 48px) * ${lane / width})`, width: `calc((100% - 48px) / ${width} - 2px)`, background: `color-mix(in oklab, ${color} 13%, var(--background))`, borderLeftColor: color, borderRadius: 6 }}
              >
                <span className="w-full truncate text-small font-medium">{e.title}</span>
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

/** Desk: the day on the left as a timeline, what needs you on the right as cards. */
function HomeDesk({ go }: { go: (view: View) => void }) {
  const d = useDay()
  return (
    <div className="grid h-full min-h-0 grid-cols-[292px_minmax(0,1fr)]">
      <aside className="flex min-h-0 flex-col border-r px-4 pt-1 pb-4">
        <header className="mb-3 px-1">
          <p className="text-small text-muted-foreground">{new Date(d.t).toLocaleDateString("en-US", { weekday: "long" })}</p>
          <h1 className="text-display font-semibold whitespace-nowrap tracking-[-0.015em]">{new Date(d.t).toLocaleDateString("en-US", { month: "long", day: "numeric" })}</h1>
          <div className="-ml-1 mt-1.5"><WeatherChip agenda={d.agenda} evening={d.evening} /></div>
        </header>
        <DayTimeline />
        <div className="-mx-3 mt-3 max-h-[38%] min-h-0 overflow-y-auto border-t pt-3"><ToDo go={go} /></div>
      </aside>
      <div className="min-h-0 overflow-y-auto px-6 pt-1 pb-12">
        <Composer />
        <AnswerPeek go={go} />
        <div className="mt-6 -mx-3 space-y-7">
          <Working live={d.live} />
          {d.needsConnect ? <div className="px-3"><ConnectApps onBrowse={() => go("settings")} /></div> : <NeedsYou cards limit={d.evening ? 4 : 6} onSeeAll={() => go("inbox")} />}
          <Proactive cards limit={4} />
        </div>
      </div>
    </div>
  )
}

export function Home({ go }: { go: (view: View) => void }) {
  return useDirection() === "desk" ? <HomeDesk go={go} /> : <HomeLedger go={go} />
}
