import { Composer } from "@/components/composer"
import { ReviewCard, Section } from "@/components/cards"
import { ConnectApps } from "@/components/needs-you"
import { PressRow } from "@/components/press-row"
import { Skeleton } from "@/components/ui/skeleton"
import { Button } from "@/components/ui/button"
import { AnswerPeek, Starters, useDay } from "@/views/home"
import type { CalEvent } from "@/bridge/types"
import { clock as timeOf } from "@/lib/format"
import { clock } from "@/lib/clock"
import { cn } from "@/lib/utils"
import { useClient, useRemyState } from "@/state"
import type { View } from "@/shell"
import { useDevices, kindOf, type Seen } from "./data"
import { AddDevice, frost, FromRemyFold, Glyph, NeedsOne, PlayPause, RunRow, VolumeSlider } from "./kit"
import { DayColumn } from "./calm"

/** Today as a short list instead of an hour grid: each event at its time, a line at now, past ones faded. */
function AgendaList() {
  const { calendar, agenda, loaded } = useRemyState()
  const now = clock()
  const start = new Date(now); start.setHours(0, 0, 0, 0)
  const end = start.getTime() + 86_400_000
  const shown = new Set((calendar?.calendars ?? []).filter((c) => c.shown).map((c) => c.id))
  const colors = new Map((calendar?.calendars ?? []).map((c) => [c.id, c.color]))
  const fromCal = (calendar?.events ?? []).filter((e) => !e.all_day && (!calendar || shown.has(e.calendar)) && e.start < end && e.end > start.getTime())
  const events: CalEvent[] = (fromCal.length ? fromCal : agenda.filter((a) => a.kind === "event" && a.at >= start.getTime() && a.at < end).map((a) => ({ id: a.id, calendar: "", title: a.title, start: a.at, end: a.end ?? a.at + 1_800_000, place: a.place }))).sort((a, b) => a.start - b.start)
  if (!loaded.node) return <div className="space-y-2 px-1">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-7 rounded-row" />)}</div>
  if (!events.length) return <p className="px-1 text-small text-muted-foreground">Nothing on the calendar today</p>
  const nowAt = events.findIndex((e) => e.end > now)
  return (
    <ol aria-label="Today" className="min-h-0 flex-1 overflow-y-auto">
      {events.map((e, i) => {
        const color = colors.get(e.calendar) ?? "#507EEC"
        const on = e.start <= now && e.end > now
        return (
          <li key={e.id}>
            {i === nowAt && !on && <div aria-hidden className="my-1 flex items-center gap-2 pl-[70px]"><span className="size-1.5 rounded-full bg-coral" /><span className="h-px flex-1 bg-coral/60" /></div>}
            <PressRow label={e.title + " at " + timeOf(e.start)} detail={{ kind: "event", id: e.id }} className={cn("items-baseline gap-2.5 px-1 py-1.5", e.end <= now && "opacity-45")}>
              <span className={cn("w-[62px] shrink-0 text-right text-small whitespace-nowrap tabular", on ? "font-medium text-coral" : "text-muted-foreground")}>{on ? "Now" : timeOf(e.start).replace(/:00/, "")}</span>
              <span className="size-1.5 shrink-0 translate-y-[-1px] self-center rounded-full" style={{ background: color }} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13.5px] font-medium">{e.title}</span>
                {e.place && <span className="block truncate text-meta text-muted-foreground">{e.place}</span>}
              </span>
            </PressRow>
          </li>
        )
      })}
    </ol>
  )
}

/** One device and everything on it: drawn as itself, its state, its controls, and the agents working there with Stop. */
function DeviceGroup({ s, runs }: { s: Seen; runs: ReturnType<typeof useDay>["live"] }) {
  const { deviceStates } = useRemyState()
  const playing = s.online ? deviceStates[s.d.id]?.playing : undefined
  const k = kindOf(s.d)
  const line = runs.length > 1 ? runs.length + " working" : runs.length === 1 ? runs[0].app : playing ? playing.title + " · " + playing.app : s.status
  return (
    <div role="listitem" className="px-1.5 py-1">
      <div className="flex items-center gap-1">
        <PressRow label={s.d.name + ", " + line} detail={{ kind: "device", id: s.d.id }} className="min-w-0 flex-1 items-center gap-3 px-2 py-1.5">
          <span className="grid w-9 shrink-0 place-items-center"><Glyph s={s} size={32} /></span>
          <span className="min-w-0 leading-tight">
            <span className="block truncate text-[13.5px] font-medium">{s.d.this ? "This Mac" : s.d.name}</span>
            <span className={cn("block truncate text-small", s.stuck ? "text-coral" : "text-muted-foreground")}>{line}</span>
          </span>
        </PressRow>
        <PlayPause s={s} />
        {k === "tv" && <VolumeSlider s={s} className="w-[132px] pr-2" />}
      </div>
      {runs.length > 0 && <div className="mb-1 ml-[52px] divide-y border-t">{runs.map((r) => <RunRow key={r.id} run={r} className="pr-1" />)}</div>}
    </div>
  )
}

function Devices({ live }: { live: ReturnType<typeof useDay>["live"] }) {
  const client = useClient()
  const seen = useDevices()
  const running = live.filter((r) => r.state !== "done")
  return (
    <Section title="Your devices" action={running.length > 1 ? <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" onClick={() => client.send({ type: "stop" }, "stop-all")}>Stop all</Button> : undefined}>
      <div className="space-y-2 px-3">
        {!seen ? <Skeleton className="h-[200px] rounded-[14px]" /> : (
          <div role="list" aria-label="Your devices" className={cn(frost, "divide-y")}>
            {seen.map((s) => <DeviceGroup key={s.d.id} s={s} runs={s.runs} />)}
            <div className="px-1.5 py-1"><AddDevice label="Add a device" /></div>
          </div>
        )}
        {live.filter((r) => r.state === "done").map((r) => <ReviewCard key={r.id} run={r} />)}
      </div>
    </Section>
  )
}

/** Together: the work lives on the devices. Each device is one group with its controls and the agents on it; the day is a short list, not an hour grid. */
export function Together({ go }: { go: (view: View) => void }) {
  const d = useDay()
  return (
    <div data-home className="grid h-full min-h-0 grid-cols-[292px_minmax(0,1fr)]">
      <DayColumn go={go}><p className="mb-1 px-1 text-small font-medium text-muted-foreground">Today</p><AgendaList /></DayColumn>
      <div className="min-h-0 overflow-y-auto px-6 pt-1 pb-12">
        <Composer />
        <AnswerPeek go={go} />
        <Starters go={go} />
        <div className="mt-6 -mx-3 space-y-7">
          <Devices live={d.live} />
          {d.needsConnect ? <div className="px-3"><ConnectApps onBrowse={() => go("settings")} /></div> : <NeedsOne go={go} />}
          <FromRemyFold />
        </div>
      </div>
    </div>
  )
}
