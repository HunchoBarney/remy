import { AnimatePresence, motion } from "motion/react"
import { ArrowRight } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { TextShimmer } from "@/components/ui/text-shimmer"
import { Composer } from "@/components/composer"
import { ReviewCard, RunCard, Section } from "@/components/cards"
import { ConnectApps, NeedsYou } from "@/components/needs-you"
import { RemyMark } from "@/components/remy-mark"
import { Proactive } from "@/components/proactive"
import { PressRow } from "@/components/press-row"
import { DayColumn } from "@/components/day-column"
import { DayClose } from "@/components/day-close"
import type { ActivityItem, AgendaItem } from "@/bridge/types"
import { dayLabel } from "@/lib/format"
import { clock as currentTime, daypart } from "@/lib/clock"
import { agentColors, spring, useClient, useRemyState } from "@/state"
import type { View } from "@/shell"

export function useUndo() {
  const client = useClient()
  return (item: ActivityItem) => {
    client.send({ type: "undo", activity: item.id }, `undo-${item.id}`)
    toast(`Undid “${item.text}”`, { description: item.app })
  }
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
  const today = agenda.filter((a) => a.kind === "event" && (a.end ?? a.at) > t && dayLabel(a.at, t) === todayLabel)
  const tomorrow = agenda.filter((a) => a.kind === "event" && dayLabel(a.at, t) === "Tomorrow")
  const showTomorrow = evening && today.length === 0
  const events = (showTomorrow ? tomorrow : today).slice(0, 5)
  const connected = apps.some((a) => a.status === "connected")
  const full = (e: AgendaItem) => calendar?.events.find((x) => x.id === e.id || (x.title === e.title && Math.abs(x.start - e.at) < 60_000))
  const [endH, endM] = (settings?.day_end ?? "18:00").split(":").map(Number)
  const closed = new Date(t).getHours() * 60 + new Date(t).getMinutes() >= endH * 60 + endM
  return { closed, evening, t, live, events, showTomorrow, connected, needsConnect: connection !== "offline" && loaded.apps && !connected && confirms.length === 0, loaded, agenda, runs, full }
}

function Working({ live }: { live: ReturnType<typeof useDay>["live"] }) {
  const client = useClient()
  const { runs } = useRemyState()
  if (!live.length) return null
  const running = live.filter((r) => r.state !== "done")
  return (
    <Section title="Working on" action={running.length > 1 ? <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" onClick={() => client.send({ type: "stop" }, "stop-all")}>Stop all</Button> : undefined}>
      <div className="space-y-2 px-3">
        <AnimatePresence initial={false} mode="popLayout">
          {live.map((run) => (
            <motion.div layout key={run.id} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, transition: { duration: 0.15 } }} transition={spring}>
              {run.state === "done" ? <ReviewCard run={run} /> : <RunCard run={run} color={agentColors[runs.indexOf(run) % agentColors.length]} />}
            </motion.div>
          ))}
        </AnimatePresence>
      </div>
    </Section>
  )
}

/** Home: the day on the left as a timeline, what needs you on the right as cards. */
export function Home({ go }: { go: (view: View) => void }) {
  const d = useDay()
  return (
    <div className="grid h-full min-h-0 grid-cols-[292px_minmax(0,1fr)]">
      <DayColumn go={go} tomorrow={d.closed} evening={d.evening} />
      <div className="min-h-0 overflow-y-auto px-6 pt-1 pb-12">
        <Composer />
        <AnswerPeek go={go} />
        <div className="mt-5 -mx-3 space-y-4">
          {d.closed && <DayClose />}
          <Working live={d.live} />
          {d.needsConnect ? <div className="px-3"><ConnectApps onBrowse={() => go("settings")} /></div> : <NeedsYou cards limit={5} onSeeAll={() => go("inbox")} />}
          <Proactive cards limit={3} />
        </div>
      </div>
    </div>
  )
}
