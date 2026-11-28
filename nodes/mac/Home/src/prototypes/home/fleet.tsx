import { Skeleton } from "@/components/ui/skeleton"
import { Composer } from "@/components/composer"
import { Section } from "@/components/cards"
import { ConnectApps, NeedsYou } from "@/components/needs-you"
import { NextUp } from "@/components/next-up"
import { Proactive } from "@/components/proactive"
import { WeatherChip } from "@/components/weather"
import { AnswerPeek, Starters, ToDo, Working, useDay } from "@/views/home"
import type { View } from "@/shell"
import { useRemyState } from "@/state"
import { AddDeviceButton, AppsStrip, DayStrip, FeedbackButton, PlanFooter } from "./parts"
import { DeviceCard } from "./device-card"
import { useDevices } from "./data"

/** Fleet: the left column is your devices, each with its screen and the agents on it; the right is what needs you and the day. */
export function Fleet({ go }: { go: (view: View) => void }) {
  const d = useDay()
  const devices = useDevices()
  const { runs } = useRemyState()
  const online = devices?.filter((x) => x.online).length ?? 0
  const reviews = d.live.filter((r) => r.state === "done")
  return (
    <div data-home className="grid h-full min-h-0 grid-cols-[292px_minmax(0,1fr)]">
      <aside className="flex min-h-0 flex-col border-r pt-1">
        <header className="mb-3 px-5">
          <p className="text-small text-muted-foreground">{new Date(d.t).toLocaleDateString("en-US", { weekday: "long" })}</p>
          <h1 className="text-display font-semibold whitespace-nowrap">{new Date(d.t).toLocaleDateString("en-US", { month: "long", day: "numeric" })}</h1>
          <div className="-ml-1 mt-1.5"><WeatherChip agenda={d.agenda} evening={d.evening} /></div>
        </header>
        <div className="mb-1.5 flex h-6 items-center justify-between px-5">
          <h2 className="text-small font-medium text-muted-foreground">Your devices</h2>
          {devices && devices.length > 1 && <span className="text-meta text-faint tabular">{online} on · {runs.filter((r) => r.state === "running").length} agents</span>}
        </div>
        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto px-3 pb-3">
          {devices === null ? [0, 1, 2].map((i) => <Skeleton key={i} className="h-[150px] rounded-[12px]" />) : devices.map((x) => <DeviceCard key={x.id} d={x} />)}
          <AddDeviceButton className="w-full" />
        </div>
        <PlanFooter className="border-t p-2" />
      </aside>
      <div className="min-h-0 overflow-y-auto px-6 pt-1 pb-10">
        <Composer />
        <AnswerPeek go={go} />
        <Starters go={go} />
        <div className="mt-5 -mx-3 space-y-5">
          {reviews.length > 0 && <Working live={reviews} />}
          {d.needsConnect ? <div className="px-3"><ConnectApps onBrowse={() => go("settings")} /></div> : <NeedsYou cards limit={5} onSeeAll={() => go("inbox")} />}
          <Section title="Today">
            <div className="space-y-3 px-3">
              <NextUp />
              <DayStrip />
            </div>
            <div className="px-3 [&>div]:mx-0 [&>div]:max-h-none"><ToDo go={go} /></div>
          </Section>
          <Proactive cards limit={3} />
          <div className="mx-3 flex items-center gap-3 border-t pt-3">
            <AppsStrip className="flex-1" />
            <FeedbackButton />
          </div>
        </div>
      </div>
    </div>
  )
}
