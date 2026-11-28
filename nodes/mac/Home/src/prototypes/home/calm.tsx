import { Composer } from "@/components/composer"
import { ReviewCard, Section } from "@/components/cards"
import { NextUp } from "@/components/next-up"
import { ConnectApps } from "@/components/needs-you"
import { WeatherChip } from "@/components/weather"
import { PressRow } from "@/components/press-row"
import { Skeleton } from "@/components/ui/skeleton"
import { Button } from "@/components/ui/button"
import { AnswerPeek, DayTimeline, Starters, ToDo, useDay } from "@/views/home"
import type { View } from "@/shell"
import { cn } from "@/lib/utils"
import { useClient, useRemyState } from "@/state"
import { acts, kindOf, useDevices, type Seen } from "./data"
import { AddDevice, frost, FromRemyFold, Glyph, NeedsOne, PlayPause, RunRow, shortName, StopRun, VolumeButton } from "./kit"

/** One device in the strip: drawn as itself, what it's doing, and the one or two controls that matter there. */
function Segment({ s, all }: { s: Seen; all: Seen[] }) {
  const { deviceStates } = useRemyState()
  const playing = s.online ? deviceStates[s.d.id]?.playing : undefined
  const line = !s.known ? "Can't check" : !s.online ? "Asleep" : s.runs.length > 1 ? s.runs.length + " working" : s.runs.length ? s.runs[0].app : playing ? playing.app : "Idle"
  return (
    <div role="listitem" className={cn("flex min-w-0 items-center gap-1 py-1.5 pr-1.5 pl-1", "flex-1")}>
      <PressRow label={s.d.name + ", " + line} detail={{ kind: "device", id: s.d.id }} className="min-w-0 flex-1 items-center gap-2 px-1.5 py-1">
        <span className="grid w-6 shrink-0 place-items-center"><Glyph s={s} size={22} /></span>
        <span className="min-w-0 leading-tight">
          <span className="block truncate text-small font-medium">{shortName(s, all)}</span>
          <span className={cn("block truncate text-meta", s.stuck ? "text-coral" : "text-muted-foreground")}>{line}</span>
        </span>
      </PressRow>
      <PlayPause s={s} />
      {kindOf(s.d) === "tv" && <VolumeButton s={s} />}
      {s.runs.length === 1 && !s.runs[0].stuck && <StopRun run={s.runs[0]} />}
    </div>
  )
}

function DeviceStrip({ className }: { className?: string }) {
  const seen = useDevices()
  if (!seen) return <Skeleton className={cn("h-[52px] rounded-[14px]", className)} />
  return (
    <div role="list" aria-label="Your devices" className={cn(frost, "flex items-stretch divide-x overflow-hidden", className)}>
      {seen.map((s) => <Segment key={s.d.id} s={s} all={seen} />)}
      <div className="grid shrink-0 place-items-center px-1"><AddDevice /></div>
    </div>
  )
}

/** What's running, one line each, with the device it's on. Finished work with changes keeps its review card. */
export function WorkingRows({ live }: { live: ReturnType<typeof useDay>["live"] }) {
  const client = useClient()
  const seen = useDevices() ?? []
  if (!live.length) return null
  const running = live.filter((r) => r.state !== "done")
  return (
    <Section title="Working on" action={running.length > 1 ? <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" onClick={() => client.send({ type: "stop" }, "stop-all")}>Stop all</Button> : undefined}>
      <div className="space-y-2 px-3">
        {running.length > 0 && (
          <div className={cn(frost, "divide-y px-3.5")}>
            {running.map((r) => { const s = seen.find((x) => acts(r, x.d)); return <RunRow key={r.id} run={r} where={s ? shortName(s, seen) : undefined} /> })}
          </div>
        )}
        {live.filter((r) => r.state === "done").map((r) => <ReviewCard key={r.id} run={r} />)}
      </div>
    </Section>
  )
}

export function DayColumn({ go, children }: { go: (view: View) => void; children?: React.ReactNode }) {
  const d = useDay()
  return (
    <aside className="flex min-h-0 flex-col border-r px-4 pt-1 pb-4">
      <header className="mb-3 px-1">
        <p className="text-small text-muted-foreground">{new Date(d.t).toLocaleDateString("en-US", { weekday: "long" })}</p>
        <h1 className="text-display font-semibold whitespace-nowrap">{new Date(d.t).toLocaleDateString("en-US", { month: "long", day: "numeric" })}</h1>
        <div className="-ml-1 mt-1.5"><WeatherChip agenda={d.agenda} evening={d.evening} /></div>
      </header>
      {children ?? <><NextUp /><DayTimeline /></>}
      <ToDo go={go} />
    </aside>
  )
}

/** Calm: the OG's two columns with half the noise. Devices sit in one strip under Ask Remy; work is a line each; one thing that needs you at a time; From Remy folds away. */
export function Calm({ go }: { go: (view: View) => void }) {
  const d = useDay()
  return (
    <div data-home className="grid h-full min-h-0 grid-cols-[292px_minmax(0,1fr)]">
      <DayColumn go={go} />
      <div className="min-h-0 overflow-y-auto px-6 pt-1 pb-12">
        <Composer />
        <AnswerPeek go={go} />
        <Starters go={go} />
        <DeviceStrip className="mt-4" />
        <div className="mt-7 -mx-3 space-y-7">
          <WorkingRows live={d.live} />
          {d.needsConnect ? <div className="px-3"><ConnectApps onBrowse={() => go("settings")} /></div> : <NeedsOne go={go} />}
          <FromRemyFold />
        </div>
      </div>
    </div>
  )
}
