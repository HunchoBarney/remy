import { AnimatePresence, motion } from "motion/react"
import { ArrowRight, Check, MapPin, Pin, Video } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { TextShimmer } from "@/components/ui/text-shimmer"
import { DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Composer } from "@/components/composer"
import { Empty, RunCard, Section } from "@/components/cards"
import { ConnectApps, NeedsYou } from "@/components/needs-you"
import { WeatherCard } from "@/components/weather"
import { SourceIcon } from "@/components/source-icon"
import { RemyMark } from "@/components/remy-mark"
import { RemyCharacter } from "@/components/remy-character"
import { Proactive } from "@/components/proactive"
import type { ActivityItem, AgendaItem } from "@/bridge/types"
import { clock as timeOf, dayLabel, greeting, longDay, until } from "@/lib/format"
import { clock as currentTime, daypart } from "@/lib/clock"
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

const enter = {
  initial: { opacity: 0, y: 6, filter: "blur(2px)" },
  animate: { opacity: 1, y: 0, filter: "blur(0px)" },
  exit: { opacity: 0, scale: 0.97, filter: "blur(2px)", transition: { duration: 0.16 } },
}

function AgendaList({ items, highlightFirst }: { items: AgendaItem[]; highlightFirst: boolean }) {
  const client = useClient()
  return (
    <ol className="space-y-px">
      {items.map((e, i) => (
        <li key={e.id} className={cn("flex items-center gap-3 rounded-lg px-2.5 py-2", highlightFirst && i === 0 && "bg-muted/70")}>
          <span className="h-8 w-[3px] shrink-0 rounded-full" style={{ background: highlightFirst && i === 0 ? "#507EEC" : "var(--faint)" }} />
          <div className="min-w-0 flex-1">
            <p className="truncate text-[13px] font-medium">{e.title}</p>
            <p className="flex items-center gap-1 truncate text-[11.5px] text-muted-foreground">
              <span className="tabular">{timeOf(e.at)}</span>
              {e.place && <><span className="text-faint">·</span>{e.place === "Zoom" ? <Video className="size-3" /> : <MapPin className="size-3" />}<span className="truncate">{e.place}</span></>}
            </p>
          </div>
          {highlightFirst && i === 0 && e.link ? (
            <Button size="xs" className="rounded-full px-2.5 active:scale-[0.97]" onClick={() => { client.send({ type: "open", target: e.link! }); toast(`Joining ${e.title}`) }}>Join {until(e.at, currentTime()).replace("in ", "· ")}</Button>
          ) : highlightFirst && i === 0 ? (
            <span className="text-[11.5px] font-medium text-blue tabular">{until(e.at, currentTime())}</span>
          ) : null}
        </li>
      ))}
    </ol>
  )
}

function ToDo({ go }: { go: (view: View) => void }) {
  const client = useClient()
  const { tasks } = useRemyState()
  const end = new Date(currentTime()); end.setHours(23, 59, 59, 999)
  const lists = new Map((tasks?.lists ?? []).map((l) => [l.id, l]))
  const due = (tasks?.tasks ?? []).filter((t) => t.due !== undefined && t.due <= end.getTime()).sort((a, b) => Number(Boolean(a.done)) - Number(Boolean(b.done)) || a.due! - b.due!)
  const open = due.filter((t) => !t.done).length
  if (!tasks) return <Section title="To do"><div className="space-y-1.5">{[0, 1].map((i) => <Skeleton key={i} className="h-9 rounded-lg" />)}</div></Section>
  return (
    <Section title="To do" action={<Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" onClick={() => go("tasks")}>All tasks <ArrowRight /></Button>}>
      {due.length === 0 ? (
        <Empty>Nothing due today. Say “remind me to…” to add one.</Empty>
      ) : (
        <ul className="-mx-0.5 space-y-px" aria-label={`${open} due today`}>
          <AnimatePresence initial={false}>
            {due.slice(0, 6).map((t) => (
              <motion.li key={t.id} layout initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }} transition={spring} className="overflow-hidden">
                <div className="flex items-center gap-2.5 rounded-lg px-2 py-1.5 hover:bg-muted/60">
                  <button aria-label={`Complete ${t.title}`} aria-pressed={t.done} onClick={() => client.completeTask(t.id, !t.done)} className={cn("grid size-[18px] shrink-0 place-items-center rounded-full border-[1.5px] transition-colors active:scale-90 focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:outline-none", t.done ? "border-lime-600 bg-lime-600" : "border-faint hover:border-lime-600")}>
                    <Check className={cn("size-2.5 text-white", t.done ? "opacity-100" : "opacity-0")} strokeWidth={3} />
                  </button>
                  <SourceIcon source={lists.get(t.list)?.source ?? "remy"} mac="Reminders" className="size-3.5" />
                  <span className={cn("min-w-0 flex-1 truncate text-[13px]", t.done && "text-muted-foreground line-through decoration-faint")}>{t.title}</span>
                  <span className={cn("text-[11.5px] tabular", !t.done && t.due! < currentTime() ? "text-coral" : "text-muted-foreground")}>{t.due_all_day ? (t.due! < new Date(end).setHours(0, 0, 0, 0) ? "Overdue" : "Today") : timeOf(t.due!)}</span>
                </div>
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
          <div className="mt-2 flex items-start gap-2.5 rounded-[14px] bg-muted/60 px-3.5 py-2.5">
            {thinking ? <RemyCharacter state="thinking" size={20} className="mt-px shrink-0" /> : <RemyMark size={20} blink={false} className="mt-px shrink-0" />}
            <div className="min-w-0 flex-1 text-[13px] leading-[19px]">{thinking ? <TextShimmer as="span" duration={1.6}>Thinking</TextShimmer> : <p className="line-clamp-2 text-pretty">{last.text}</p>}</div>
            {!thinking && <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" onClick={() => go("chat")}>Open chat <ArrowRight /></Button>}
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}

function QuickActions({ part }: { part: "morning" | "midday" | "evening" }) {
  const client = useClient()
  const { apps, feed, agenda, quick } = useRemyState()
  const connected = apps.some((a) => a.status === "connected")
  const replies = feed.filter((f) => f.kind === "reply" || f.kind === "mention").length
  const next = agenda.find((a) => a.kind === "event" && a.at > currentTime())
  const learned = [...quick].sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.count - a.count).slice(0, 4)
  const starters = !connected
    ? ["What can you do?", "Tidy my windows", "Set a 25-minute focus timer", "Play my Focus playlist"]
    : part === "morning"
      ? ["Brief me on today", replies ? `Draft replies to my ${replies} messages` : "Check my inbox", "Tidy my windows", "Play my Focus playlist"]
      : part === "midday"
        ? [next ? `Prep me for ${next.title}` : "What's next?", replies ? `Draft replies to my ${replies} messages` : "Check my inbox", "Focus for an hour", "Tidy my windows"]
        : ["Plan tomorrow", "What did I miss today?", "Set an alarm for 7", "Play something calm"]
  const chip = "h-7 rounded-full px-3 text-[12px] font-normal text-muted-foreground hover:text-foreground active:scale-[0.97]"
  return (
    <div className="mt-2.5 flex flex-wrap items-center gap-1.5" aria-label="Quick actions">
      {learned.length > 0
        ? learned.map((q) => (
            <Button key={q.text} size="xs" variant="outline" className={chip} title={`You've asked this ${q.count} times`} onClick={() => client.ask(q.text)}>
              {q.pinned && <Pin className="size-3 text-faint" />}{q.text}
            </Button>
          ))
        : starters.map((a) => <Button key={a} size="xs" variant="outline" className={chip} onClick={() => client.ask(a)}>{a}</Button>)}
      {learned.length > 0 && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="xs" variant="ghost" className="h-7 rounded-full px-2.5 text-[11.5px] text-faint hover:text-muted-foreground">Learned from you</Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-72">
            <DropdownMenuLabel className="text-[11.5px] font-normal text-muted-foreground">Remy shows what you ask most. Pin one to keep it, or remove it.</DropdownMenuLabel>
            <DropdownMenuSeparator />
            {quick.map((q) => (
              <div key={q.text} className="flex items-center gap-1 px-2 py-1 text-[12.5px]">
                <span className="min-w-0 flex-1 truncate">{q.text}</span>
                <span className="w-8 text-right text-[11px] text-faint tabular">{q.count}×</span>
                <Button size="xs" variant="ghost" className="h-6 px-2 text-[11.5px]" onClick={() => client.send({ type: "quick.pin", text: q.text, pinned: !q.pinned }, "quick")}>{q.pinned ? "Unpin" : "Pin"}</Button>
                <Button size="xs" variant="ghost" className="h-6 px-2 text-[11.5px] text-muted-foreground" onClick={() => client.send({ type: "quick.remove", text: q.text }, "quick")}>Remove</Button>
              </div>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  )
}

export function Home({ go }: { go: (view: View) => void }) {
  const client = useClient()
  const state = useRemyState()
  const { runs, confirms, agenda, loaded, apps, place } = state
  const part = daypart()
  const evening = part === "evening"
  const t = currentTime()
  const live = runs.filter((r) => r.state === "running" || r.state === "waiting")
  const todayLabel = dayLabel(t, t)
  const today = agenda.filter((a) => a.kind === "event" && a.at > t - 30 * 60_000 && dayLabel(a.at, t) === todayLabel)
  const tomorrow = agenda.filter((a) => a.kind === "event" && dayLabel(a.at, t) === "Tomorrow")
  const connected = apps.some((a) => a.status === "connected")

  const weather = <WeatherCard place={place} agenda={agenda} evening={evening} onAsk={(text) => { client.ask(text); go("chat") }} />
  const calendar = (
    <Section title={evening ? "Tomorrow" : part === "morning" ? "Today" : "Up next"} action={<Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" onClick={() => go("calendar")}>Calendar <ArrowRight /></Button>}>
      {!loaded.node ? (
        <div className="space-y-1.5">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-11 rounded-lg" />)}</div>
      ) : (evening ? tomorrow : today).length === 0 ? (
        <Empty>{evening ? "Nothing on your calendar tomorrow yet." : "Nothing else on your calendar today."}</Empty>
      ) : (
        <AgendaList items={(evening ? tomorrow : today).slice(0, part === "midday" ? 3 : 5)} highlightFirst={!evening} />
      )}
    </Section>
  )
  const working = live.length > 0 && (
    <Section title="Working on" action={live.length > 1 ? <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" onClick={() => client.send({ type: "stop" }, "stop-all")}>Stop all</Button> : undefined}>
      <motion.div layout className="space-y-2">
        <AnimatePresence initial={false} mode="popLayout">
          {live.map((run) => (
            <motion.div layout key={run.id} {...enter} transition={spring} className={cn(run.state !== "running" && run.state !== "waiting" && "opacity-70")}>
              <RunCard run={run} color={agentColors[runs.indexOf(run) % agentColors.length]} />
            </motion.div>
          ))}
        </AnimatePresence>
      </motion.div>
    </Section>
  )
  const needs = loaded.apps && !connected && confirms.length === 0 ? <ConnectApps onBrowse={() => go("settings")} /> : <NeedsYou title={evening ? "Still open" : "Needs you"} limit={evening ? 3 : 5} />

  return (
    <div className="mx-auto w-full max-w-[880px] px-8 pt-2 pb-10">
      <header className="mb-4 flex items-baseline gap-2.5">
        <h1 className="font-heading text-[22px] leading-7 font-semibold tracking-[-0.02em]">{greeting(t)}, Karanvir.</h1>
        <p className="text-[12.5px] text-muted-foreground">{longDay(t)}</p>
      </header>

      <Composer />
      <AnswerPeek go={go} />
      <QuickActions part={part} />

      <Proactive onSettings={() => go("settings")} />

      <div className="mt-7 grid grid-cols-1 gap-7 md:grid-cols-[minmax(0,1fr)_292px]">
        <div className="min-w-0 space-y-7">
          {working}{needs}
        </div>
        <div className="min-w-0 space-y-7">
          {calendar}{weather}<ToDo go={go} />
        </div>
      </div>
    </div>
  )
}
