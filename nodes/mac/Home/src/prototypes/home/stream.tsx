import { Skeleton } from "@/components/ui/skeleton"
import { Composer } from "@/components/composer"
import { Section } from "@/components/cards"
import { ConnectApps, NeedsYou } from "@/components/needs-you"
import { NextUp } from "@/components/next-up"
import { Proactive } from "@/components/proactive"
import { WeatherChip } from "@/components/weather"
import { RemyMark } from "@/components/remy-mark"
import { AnswerPeek, Starters, ToDo, Working, useDay } from "@/views/home"
import type { View } from "@/shell"
import { cn } from "@/lib/utils"
import { useRemyState } from "@/state"
import { AddDeviceButton, AppsStrip, DayStrip, deviceIcon, Dot, FeedbackButton, PlanMeter, RunDots, statusOf } from "./parts"
import { runsOn, useDevices } from "./data"

/** Every device on one line: whether it's on, what it's doing, whose cursors are on it. */
function Presence() {
  const devices = useDevices()
  const { runs } = useRemyState()
  if (!devices) return <div className="flex gap-2">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-8 w-32 rounded-full" />)}</div>
  return (
    <div className="flex flex-wrap items-center gap-1.5" role="list" aria-label="Your devices">
      {devices.map((d) => {
        const Icon = deviceIcon[d.kind]
        return (
          <div key={d.id} role="listitem" className={cn("flex h-8 max-w-[240px] items-center gap-2 rounded-full border bg-card/80 pr-3 pl-2.5 backdrop-blur", d.online === false && "opacity-60")}>
            <Icon className="size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.75} />
            <span className="shrink-0 text-small font-medium">{d.here ? "Mac" : d.kind === "windows" ? "PC" : d.kind === "ios" ? "iPhone" : "TV"}</span>
            <Dot on={d.online} />
            <span className="min-w-0 truncate text-small text-muted-foreground">{statusOf(d, runs)}</span>
            <RunDots runs={runsOn(runs, d)} />
          </div>
        )
      })}
      <AddDeviceButton variant="pill" />
    </div>
  )
}

/** Stream: one column, read top to bottom: now, what needs you, the day, then what Remy noticed. */
export function Stream({ go }: { go: (view: View) => void }) {
  const d = useDay()
  return (
    <div data-home className="h-full overflow-y-auto">
      <div className="mx-auto max-w-[680px] px-6 pt-1 pb-14">
        <header className="flex items-end justify-between gap-4">
          <div>
            <p className="text-small text-muted-foreground">{new Date(d.t).toLocaleDateString("en-US", { weekday: "long" })}</p>
            <h1 className="text-display font-semibold">{new Date(d.t).toLocaleDateString("en-US", { month: "long", day: "numeric" })}</h1>
          </div>
          <div className="-mr-1 pb-0.5"><WeatherChip agenda={d.agenda} evening={d.evening} /></div>
        </header>
        <Composer className="mt-4" />
        <AnswerPeek go={go} />
        <Starters go={go} />
        <div className="mt-5"><Presence /></div>
        <div className="mt-5 -mx-3 space-y-6">
          <Working live={d.live} />
          {d.needsConnect ? <div className="px-3"><ConnectApps onBrowse={() => go("settings")} /></div> : <NeedsYou cards limit={5} onSeeAll={() => go("inbox")} />}
          <Section title="Today">
            <div className="space-y-3 px-3">
              <NextUp />
              <DayStrip />
            </div>
            <div className="px-3 [&>div]:mx-0 [&>div]:max-h-none"><ToDo go={go} /></div>
          </Section>
          <Proactive cards limit={3} />
        </div>
        <footer className="mt-8 grid grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)] gap-2 border-t pt-4">
          <div className="flex min-w-0 flex-col justify-center gap-2 rounded-[12px] border bg-card/70 px-3 py-2.5">
            <AppsStrip />
            <div className="flex items-center gap-2 border-t pt-2">
              <RemyMark size={16} blink={false} />
              <span className="flex-1 text-meta text-faint">Remy 0.1.1</span>
              <FeedbackButton />
            </div>
          </div>
          <div className="rounded-[12px] border bg-card/70"><PlanMeter /></div>
        </footer>
      </div>
    </div>
  )
}
