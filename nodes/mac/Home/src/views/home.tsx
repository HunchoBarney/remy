import { AnimatePresence, motion } from "motion/react"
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
import type { ActivityItem, AgendaItem, Task } from "@/bridge/types"
import { clock as timeOf, dayLabel, longDay, until } from "@/lib/format"
import { clock as currentTime, daypart } from "@/lib/clock"
import { href } from "@/lib/calendar-adapt"
import { openDetail } from "@/lib/detail"
import { agentColors, spring, useClient, useRemyState } from "@/state"
import { cn } from "@/lib/utils"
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
    <PressRow label={`${e.title} at ${timeOf(e.at)}`} onPress={() => openDetail({ kind: "event", id: full?.id ?? e.id })} className="items-center">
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
    <PressRow label={t.title} onPress={() => openDetail({ kind: "task", id: t.id })} className="items-center py-1.5">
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

export function Home({ go }: { go: (view: View) => void }) {
  const client = useClient()
  const { runs, confirms, agenda, loaded, apps } = useRemyState()
  const part = daypart()
  const evening = part === "evening"
  const t = currentTime()
  const live = runs.filter((r) => r.state === "running" || r.state === "waiting")
  const todayLabel = dayLabel(t, t)
  const today = agenda.filter((a) => a.kind === "event" && (a.end ?? a.at) > t && dayLabel(a.at, t) === todayLabel)
  const tomorrow = agenda.filter((a) => a.kind === "event" && dayLabel(a.at, t) === "Tomorrow")
  const showTomorrow = evening && today.length === 0
  const events = (showTomorrow ? tomorrow : today).slice(0, 4)
  const connected = apps.some((a) => a.status === "connected")

  return (
    <div className="mx-auto w-full max-w-[920px] px-8 pt-1 pb-12">
      <header className="mb-4 flex items-center justify-between gap-4 px-1">
        <h1 className="text-display font-semibold tracking-[-0.015em]">{longDay(t)}</h1>
        <WeatherChip agenda={agenda} evening={evening} />
      </header>

      <Composer />
      <AnswerPeek go={go} />

      <div className="mt-8 grid grid-cols-1 gap-x-8 gap-y-8 md:grid-cols-[minmax(0,1fr)_272px]">
        <div className="-mx-3 min-w-0 space-y-8">
          {live.length > 0 && (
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
          )}
          {loaded.apps && !connected && confirms.length === 0 ? <div className="px-3"><ConnectApps onBrowse={() => go("settings")} /></div> : <NeedsYou limit={evening ? 3 : 5} onSeeAll={() => go("inbox")} />}
          <Proactive />
        </div>
        <div className="-mx-3 min-w-0 space-y-8">
          <Section title={showTomorrow ? "Tomorrow" : "Today"} action={<Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" onClick={() => go("calendar")}>Calendar <ArrowRight /></Button>}>
            {!loaded.node ? (
              <div className="space-y-1 px-3">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-11 rounded-row" />)}</div>
            ) : events.length === 0 ? (
              <Empty>{showTomorrow ? "Nothing tomorrow" : "Nothing else today"}</Empty>
            ) : (
              <ol>{events.map((e, i) => <li key={e.id}><EventRow e={e} next={!showTomorrow && i === 0} /></li>)}</ol>
            )}
          </Section>
          <ToDo go={go} />
        </div>
      </div>
    </div>
  )
}
