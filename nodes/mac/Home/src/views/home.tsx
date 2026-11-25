import { AnimatePresence, motion } from "motion/react"
import { ArrowRight, BellRing, Check, MapPin, Video } from "lucide-react"
import { toast } from "sonner"
import { ThinkingOrb } from "thinking-orbs"
import { useTheme } from "next-themes"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { TextShimmer } from "@/components/ui/text-shimmer"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Composer } from "@/components/composer"
import { ActivityRow, Empty, RunCard, Section } from "@/components/cards"
import { ConnectApps, NeedsYou } from "@/components/needs-you"
import { WeatherCard } from "@/components/weather"
import { AppLogo } from "@/components/app-logo"
import { RemyMark } from "@/components/remy-mark"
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

function ToDo() {
  const client = useClient()
  const { agenda, feed, apps, loaded } = useRemyState()
  const end = new Date(currentTime()); end.setHours(23, 59, 59, 999)
  const reminders = agenda.filter((a) => a.kind === "reminder" && a.at <= end.getTime())
  const due = feed.filter((f) => f.kind === "due" || (f.due_at && f.due_at <= end.getTime() + 24 * 3_600_000 && f.kind !== "reply"))
  const byApp = new Map(apps.map((a) => [a.slug, a]))
  if (!loaded.node) return <Section title="To do"><div className="space-y-1.5">{[0, 1].map((i) => <Skeleton key={i} className="h-9 rounded-lg" />)}</div></Section>
  return (
    <Section title="To do">
      {reminders.length + due.length === 0 ? (
        <Empty>Nothing due today. Say “remind me to…” to add one.</Empty>
      ) : (
        <ul className="-mx-0.5 space-y-px">
          <AnimatePresence initial={false}>
            {reminders.map((r) => (
              <motion.li key={r.id} layout initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }} transition={spring} className="overflow-hidden">
                <div className="flex items-center gap-2.5 rounded-lg px-2 py-1.5 hover:bg-muted/60">
                  <button aria-label={`Complete ${r.title}`} onClick={() => client.send({ type: "reminder.complete", reminder: r.id }, `reminder-${r.id}`)} className="group/check grid size-[18px] shrink-0 place-items-center rounded-full border-[1.5px] border-faint transition-colors hover:border-lime-600 focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:outline-none active:scale-90">
                    <Check className="size-2.5 text-lime-600 opacity-0 transition-opacity group-hover/check:opacity-100" strokeWidth={3} />
                  </button>
                  <span className="min-w-0 flex-1 truncate text-[13px]">{r.title}</span>
                  <span className="text-[11.5px] text-muted-foreground tabular">{timeOf(r.at)}</span>
                </div>
              </motion.li>
            ))}
            {due.map((f) => (
              <motion.li key={f.id} layout initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }} transition={spring} className="overflow-hidden">
                <button onClick={() => client.send({ type: "open", target: f.url ?? f.app })} className="flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left hover:bg-muted/60">
                  <AppLogo src={byApp.get(f.app)?.logo} name={f.app} className="size-[18px] rounded" />
                  <span className="min-w-0 flex-1 truncate text-[13px]">{f.title}</span>
                  {f.due_at && <span className="text-[11.5px] text-coral tabular">{timeOf(f.due_at)}</span>}
                </button>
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
  const { resolvedTheme } = useTheme()
  const last = turns[turns.length - 1]
  const fresh = last && last.who === "remy" && currentTime() - last.at < 3 * 60_000
  const thinking = voice.state === "thinking"
  return (
    <AnimatePresence initial={false}>
      {(thinking || fresh) && (
        <motion.div key="peek" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.24, ease: [0.23, 1, 0.32, 1] }} className="overflow-hidden">
          <div className="mt-2 flex items-start gap-2.5 rounded-[14px] bg-muted/60 px-3.5 py-2.5">
            {thinking ? <ThinkingOrb state="composing" size={20} theme={resolvedTheme === "dark" ? "dark" : "light"} /> : <RemyMark size={20} blink={false} className="mt-px shrink-0" />}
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
  const { apps, feed, agenda } = useRemyState()
  const connected = apps.some((a) => a.status === "connected")
  const replies = feed.filter((f) => f.kind === "reply" || f.kind === "mention").length
  const next = agenda.find((a) => a.kind === "event" && a.at > currentTime())
  const actions = !connected
    ? ["What can you do?", "Tidy my windows", "Set a 25-minute focus timer", "Play my Focus playlist"]
    : part === "morning"
      ? ["Brief me on today", replies ? `Draft replies to my ${replies} messages` : "Check my inbox", "Tidy my windows", "Play my Focus playlist"]
      : part === "midday"
        ? [next ? `Prep me for ${next.title}` : "What's next?", replies ? `Draft replies to my ${replies} messages` : "Check my inbox", "Focus for an hour", "Tidy my windows"]
        : ["Plan tomorrow", "What did I miss today?", "Set an alarm for 7", "Play something calm"]
  return (
    <div className="mt-2.5 flex flex-wrap gap-1.5" aria-label="Quick actions">
      {actions.map((a) => (
        <Button key={a} size="xs" variant="outline" className="h-7 rounded-full px-3 text-[12px] font-normal text-muted-foreground hover:text-foreground active:scale-[0.97]" onClick={() => client.ask(a)}>{a}</Button>
      ))}
    </div>
  )
}

export function Home({ go }: { go: (view: View) => void }) {
  const client = useClient()
  const state = useRemyState()
  const { runs, confirms, agenda, activity, suggestion, loaded, feed, apps, place } = state
  const undo = useUndo()
  const part = daypart()
  const evening = part === "evening"
  const t = currentTime()
  const live = runs.filter((r) => r.state === "running" || r.state === "waiting")
  const recent = runs.filter((r) => r.state === "done" || r.state === "stopped")
  const shown = [...live, ...recent].slice(0, 3)
  const todayLabel = dayLabel(t, t)
  const today = agenda.filter((a) => a.kind === "event" && a.at > t - 30 * 60_000 && dayLabel(a.at, t) === todayLabel)
  const tomorrow = agenda.filter((a) => a.kind === "event" && dayLabel(a.at, t) === "Tomorrow")
  const connected = apps.some((a) => a.status === "connected")
  const waiting = feed.filter((f) => f.kind !== "due").length + confirms.length
  const next = today[0]
  const brief = [
    waiting ? `${waiting} ${waiting === 1 ? "thing needs" : "things need"} you` : null,
    evening ? (tomorrow[0] ? `tomorrow starts with ${tomorrow[0].title} at ${timeOf(tomorrow[0].at)}` : null) : next ? `${next.title} ${until(next.at, t)}` : "nothing else on your calendar",
    live.length ? `Remy is working on ${live.length}` : null,
  ].filter(Boolean)

  const weather = <WeatherCard place={place} agenda={agenda} evening={evening} onAsk={(text) => { client.ask(text); go("chat") }} />
  const calendar = (
    <Section title={evening ? "Tomorrow" : part === "morning" ? "Today" : "Up next"}>
      {!loaded.node ? (
        <div className="space-y-1.5">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-11 rounded-lg" />)}</div>
      ) : (evening ? tomorrow : today).length === 0 ? (
        <Empty>{evening ? "Nothing on your calendar tomorrow yet." : "Nothing else on your calendar today."}</Empty>
      ) : (
        <AgendaList items={(evening ? tomorrow : today).slice(0, part === "midday" ? 3 : 5)} highlightFirst={!evening} />
      )}
    </Section>
  )
  const working = shown.length > 0 && (
    <Section title="Remy is working on" action={live.length > 1 ? <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" onClick={() => client.send({ type: "stop" }, "stop-all")}>Stop all</Button> : undefined}>
      <motion.div layout className="space-y-2">
        <AnimatePresence initial={false} mode="popLayout">
          {shown.map((run) => (
            <motion.div layout key={run.id} {...enter} transition={spring} className={cn(run.state !== "running" && run.state !== "waiting" && "opacity-70")}>
              <RunCard run={run} color={agentColors[runs.indexOf(run) % agentColors.length]} />
            </motion.div>
          ))}
        </AnimatePresence>
      </motion.div>
    </Section>
  )
  const done = (
    <Section title={evening ? "Today, Remy did" : "Done today"} action={activity.length > (evening ? 6 : 3) ? <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" onClick={() => go("activity")}>Show all <ArrowRight /></Button> : undefined}>
      {!loaded.node ? (
        <div className="space-y-1.5">{[0, 1].map((i) => <Skeleton key={i} className="h-10 rounded-lg" />)}</div>
      ) : activity.length === 0 ? (
        <Empty>Nothing yet today. Try “Hey Remy, tidy my windows”.</Empty>
      ) : (
        <motion.div layout className="-mx-2">
          <AnimatePresence initial={false}>
            {activity.slice(0, evening ? 6 : 3).map((a) => (
              <motion.div layout key={a.id} initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }} transition={spring}>
                <ActivityRow item={a} onUndo={undo} />
              </motion.div>
            ))}
          </AnimatePresence>
        </motion.div>
      )}
    </Section>
  )
  const needs = loaded.apps && !connected && confirms.length === 0 ? <ConnectApps onBrowse={() => go("settings")} /> : <NeedsYou title={evening ? "Still open" : "Needs you"} limit={evening ? 3 : 5} />

  return (
    <div className="mx-auto w-full max-w-[880px] px-8 pt-2 pb-10">
      <header className="mb-5">
        <p className="text-[12px] text-muted-foreground">{longDay(t)}</p>
        <h1 className="mt-0.5 font-heading text-[26px] leading-8 font-semibold tracking-[-0.02em]">{greeting(t)}, Karanvir.</h1>
        <p className="mt-1 min-h-5 text-[13px] text-muted-foreground first-letter:uppercase">
          {loaded.node ? brief.join(" · ") : <Skeleton className="h-3.5 w-64" />}
        </p>
      </header>

      <Composer />
      <AnswerPeek go={go} />
      <QuickActions part={part} />

      <AnimatePresence initial={false}>
        {suggestion && (
          <motion.div layout key={suggestion.id} {...enter} transition={spring} className="mt-4">
            <div className="flex items-center gap-3 rounded-[14px] bg-blue/8 px-3.5 py-2.5 dark:bg-blue/14">
              <BellRing className="size-4 shrink-0 text-blue" strokeWidth={1.75} />
              <div className="min-w-0 flex-1">
                <p className="truncate text-[13px] font-medium">{suggestion.text}</p>
                <p className="truncate text-[11.5px] text-muted-foreground">{suggestion.reason}</p>
              </div>
              <Button size="sm" className="rounded-full px-3.5 active:scale-[0.97]" onClick={() => { client.send({ type: "suggestion.answer", suggestion: suggestion.id, answer: "accept" }, "suggestion"); toast(suggestion.action === "Join" ? "Opening Zoom" : "Opening Maps", { description: suggestion.text }) }}>{suggestion.action}</Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button size="sm" variant="ghost" className="rounded-full px-3">Not now</Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-52">
                  <DropdownMenuItem onSelect={() => client.send({ type: "suggestion.answer", suggestion: suggestion.id, answer: "later" }, "suggestion")}>Remind me in 5 minutes</DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => client.send({ type: "suggestion.answer", suggestion: suggestion.id, answer: "never" }, "suggestion")}>Don't suggest meeting links</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      <div className="mt-7 grid grid-cols-1 gap-7 md:grid-cols-[minmax(0,1fr)_292px]">
        <div className="min-w-0 space-y-7">
          {evening ? <>{done}{needs}{working}</> : <>{needs}{working}{done}</>}
          {connected && <ConnectApps compact onBrowse={() => go("settings")} />}
        </div>
        <div className="min-w-0 space-y-7">
          {part === "morning" ? <>{weather}{calendar}<ToDo /></> : part === "midday" ? <>{calendar}<ToDo />{weather}</> : <>{weather}{calendar}<ToDo /></>}
        </div>
      </div>
    </div>
  )
}
