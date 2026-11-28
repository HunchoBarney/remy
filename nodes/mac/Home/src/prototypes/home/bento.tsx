import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Composer } from "@/components/composer"
import { ConnectApps, NeedsYou } from "@/components/needs-you"
import { NextUp } from "@/components/next-up"
import { Proactive } from "@/components/proactive"
import { WeatherChip } from "@/components/weather"
import { PressRow } from "@/components/press-row"
import { ReviewCard } from "@/components/cards"
import { AnswerPeek, Starters, useDay } from "@/views/home"
import type { View } from "@/shell"
import { clock as timeOf } from "@/lib/format"
import { cn } from "@/lib/utils"
import { useClient, useRemyState } from "@/state"
import { AddDeviceButton, AppsStrip, Card, deviceIcon, Dot, FeedbackButton, PlanTile, RunDots, RunLine, ScreenSlot, statusOf } from "./parts"
import { runsOn, useDevices } from "./data"

function Devices() {
  const devices = useDevices()
  const { runs } = useRemyState()
  return (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(132px,1fr))] gap-2">
      {devices === null ? [0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-[124px] rounded-[12px]" />) : devices.map((d) => {
        const Icon = deviceIcon[d.kind]
        return (
          <div key={d.id} className={cn("min-w-0 rounded-[12px] border bg-background/60 p-1.5", d.online === false && "opacity-60")}>
            <ScreenSlot d={d} runs={runs} always />
            <div className="mt-1.5 flex items-center gap-1.5 px-0.5">
              <Icon className="size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.75} />
              <span className="min-w-0 flex-1 truncate text-small font-medium">{d.here ? d.model : d.name}</span>
              <RunDots runs={runsOn(runs, d)} />
            </div>
            <p className="flex items-center gap-1.5 px-0.5 text-meta text-muted-foreground"><Dot on={d.online} /><span className="truncate">{statusOf(d, runs)}</span></p>
          </div>
        )
      })}
      <AddDeviceButton variant="tile" className="min-h-[124px]" />
    </div>
  )
}

function Agents() {
  const client = useClient()
  const { runs, loaded } = useRemyState()
  const live = runs.filter((r) => r.state === "running" || r.state === "waiting")
  const devices = useDevices() ?? []
  const where = (device?: string) => (devices.find((d) => d.name === device || d.model === device)?.kind === "windows" ? "PC" : device && !devices.find((d) => d.model === device)?.here ? device : "Mac")
  return (
    <Card title="Agents" action={live.length > 1 ? <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" onClick={() => client.send({ type: "stop" }, "stop-all")}>Stop all</Button> : undefined}>
      {!loaded.node ? <Skeleton className="h-16 rounded-row" /> : live.length === 0 ? <p className="px-0.5 py-1 text-small text-muted-foreground">None running</p> : (
        <div className="divide-y">
          {live.map((r) => (
            <div key={r.id} className="py-0.5">
              <p className="flex items-baseline gap-1.5 px-0.5 pt-1 text-small"><span className="min-w-0 flex-1 truncate font-medium">{r.title}</span><span className="shrink-0 text-meta text-faint">{where(r.device)}</span></p>
              <RunLine run={r} />
            </div>
          ))}
        </div>
      )}
    </Card>
  )
}

function Agenda() {
  const { agenda, loaded } = useRemyState()
  const d = useDay()
  if (!loaded.node) return <Skeleton className="h-24 rounded-row" />
  if (!d.events.length) return <p className="px-0.5 py-1 text-small text-muted-foreground">{d.showTomorrow ? "Nothing tomorrow" : "Nothing else today"}</p>
  return (
    <ul className="-mx-1.5">
      {d.events.slice(0, 4).map((e) => (
        <li key={e.id}>
          <PressRow label={e.title} detail={{ kind: "event", id: e.id }} className="items-baseline gap-2 px-1.5 py-1">
            <span className="w-14 shrink-0 text-meta text-muted-foreground tabular">{timeOf(e.at)}</span>
            <span className="min-w-0 flex-1 truncate text-small">{e.title}</span>
          </PressRow>
        </li>
      ))}
      {agenda.length === 0 && null}
    </ul>
  )
}

/** Control Center: every part of Remy as a tile, all on one screen, none above another. */
export function Bento({ go }: { go: (view: View) => void }) {
  const d = useDay()
  const reviews = d.live.filter((r) => r.state === "done")
  const { suggestions } = useRemyState()
  return (
    <div data-home className="h-full overflow-y-auto px-5 pt-1 pb-10">
      <div className="flex items-center gap-4">
        <div className="shrink-0">
          <p className="text-small text-muted-foreground">{new Date(d.t).toLocaleDateString("en-US", { weekday: "long" })}</p>
          <h1 className="text-lead font-semibold whitespace-nowrap">{new Date(d.t).toLocaleDateString("en-US", { month: "long", day: "numeric" })}</h1>
        </div>
        <Composer className="min-w-0 flex-1" />
      </div>
      <AnswerPeek go={go} />
      <Starters go={go} />
      <div className="mt-3 grid grid-cols-12 gap-2.5">
        <Card title="Devices" className="col-span-12"><Devices /></Card>
        <div className="col-span-8 min-w-0 space-y-2.5">
          <Card className="px-0 pb-1.5">
            {d.needsConnect ? <div className="px-3"><ConnectApps onBrowse={() => go("settings")} /></div> : <NeedsYou cards limit={4} onSeeAll={() => go("inbox")} />}
          </Card>
          {reviews.map((r) => <ReviewCard key={r.id} run={r} />)}
          {suggestions.length > 0 && <Card className="px-0"><Proactive cards limit={2} /></Card>}
        </div>
        <div className="col-span-4 min-w-0 space-y-2.5">
          <Agents />
          <Card title={d.showTomorrow ? "Tomorrow" : "Today"} action={<WeatherChip agenda={d.agenda} evening={d.evening} />}>
            <div className="mb-1"><NextUp /></div>
            <Agenda />
          </Card>
          <PlanTile />
          <Card title="Apps"><AppsStrip max={8} stacked /></Card>
          <div className="flex justify-center"><FeedbackButton /></div>
        </div>
      </div>
    </div>
  )
}
