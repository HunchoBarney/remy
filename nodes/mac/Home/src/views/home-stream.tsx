import { lazy, Suspense, type ComponentType } from "react"
import { ChevronRight, Clock3, RotateCw } from "lucide-react"
import type { RemyState } from "@/bridge/client"
import { ReviewCard, RunCard, Section } from "@/components/cards"
import { ConnectApps, FeedRow, NeedsYou } from "@/components/needs-you"
import { PressRow } from "@/components/press-row"
import { Proactive, ScanStatus } from "@/components/proactive"
import { Fresh, StaleLine } from "@/components/stale"
import { Button } from "@/components/ui/button"
import { ago } from "@/lib/format"
import { agentColors, useClient, useRemyState } from "@/state"
import type { View } from "@/shell"

type Navigate = (view: View) => void
type Tracked = { id: string; title: string; detail: string; at: number; item?: string }
type CodeSlot = { section: "decisions" | "working" | "ready"; openCode: () => void }
const code = Object.values(import.meta.glob<{ CodeHome: ComponentType<CodeSlot> }>("./code-home.tsx")).at(0)
const bots = Object.values(import.meta.glob<{ BotWork: ComponentType<{ openBots: () => void }> }>("./bots-home.tsx")).at(0)
const CodeHome = code && lazy(async () => ({ default: (await code()).CodeHome }))
const BotWork = bots && lazy(async () => ({ default: (await bots()).BotWork }))
const homeParts = ["feed", "apps", "suggestions", "tasks", "calendar"] as const

function Checks() {
  const client = useClient()
  const { apps, errors, partial, connection, stale } = useRemyState()
  if (connection !== "online") return null
  const checks = [
    { key: "calendar", name: "Calendar", retry: () => client.refreshCalendar() },
    { key: "tasks", name: "Tasks", retry: () => client.refreshTasks() },
    { key: "apps", name: "Connected apps", retry: () => client.loadApps() },
    { key: "feed", name: partial.length ? partial.map(slug => apps.find(a => a.slug === slug)?.name ?? slug).join(", ") : "Inbox", retry: () => client.refreshFeed() },
  ] as const
  return checks.map(({ key, name, retry }) => {
    if (!errors[`load-${key}`] && !(key === "feed" && partial.length)) return null
    const at = stale[key]
    return (
      <div key={key} role="status" className="flex items-center justify-between gap-2 px-3 text-small">
        <span className="min-w-0 wrap-anywhere">Couldn’t check {name}{at !== undefined && <span className="text-muted-foreground"> · Last updated {ago(at)}</span>}</span>
        <Button size="xs" variant="ghost" aria-label={`Retry ${key}`} onClick={retry}><RotateCw /> Retry</Button>
      </div>
    )
  })
}

function WaitingOn({ go }: { go: Navigate }) {
  const { feed, apps, waitingOn = [] }: RemyState & { waitingOn?: Tracked[] } = useRemyState()
  const tracked = new Set(waitingOn.map(w => w.item))
  const rows = feed.filter(item => (item.kind === "waiting" || item.kind === "promised") && !tracked.has(item.id)).sort((a, b) => a.at - b.at)
  if (!waitingOn.length && !rows.length) return null
  return (
    <Section title="Waiting on" action={<Button size="xs" variant="ghost" onClick={() => go("inbox")}>Inbox <ChevronRight /></Button>}>
      {waitingOn.map(w => (
        <PressRow key={w.id} label={w.title} onPress={() => go("bots")} className="items-center">
          <Clock3 className="size-4 shrink-0 text-muted-foreground" />
          <div className="min-w-0 flex-1 text-body">
            <p className="truncate font-medium">{w.title}</p>
            <p className="text-small wrap-anywhere text-muted-foreground">{w.detail}</p>
          </div>
          <span className="text-small text-muted-foreground">{ago(w.at)}</span><ChevronRight className="size-3.5" />
        </PressRow>
      ))}
      {rows.map(item => (
        <div key={item.id} data-item={item.id}>
          <FeedRow stream item={item} app={apps.find(app => app.slug === item.app)} />
        </div>
      ))}
    </Section>
  )
}

export function HomeStream({ go, needsConnect, limit }: { go: Navigate; needsConnect: boolean; limit: number }) {
  const client = useClient()
  const { runs, features, writing, errors } = useRemyState()
  const live = runs.filter(r => r.state === "running" || r.state === "waiting")
  const done = features.includes("run.review") ? runs.filter(r => r.state === "done" && r.changes?.length) : []
  const slot = (section: CodeSlot["section"]) => CodeHome ? <Suspense><CodeHome section={section} openCode={() => go("code")} /></Suspense> : null
  const ready = done.length || CodeHome ? <>{slot("ready")}{done.map(run => <ReviewCard key={run.id} run={run} />)}</> : null
  return (
    <>
      <div className="day-decisions">
        <Checks />
        <ScanStatus />
        <Fresh parts={["feed", "apps"]}>
          <NeedsYou stream decisions={slot("decisions")} limit={limit} onSeeAll={() => go("inbox")} />
          {needsConnect && <div className="px-3"><ConnectApps onBrowse={() => go("settings")} /></div>}
        </Fresh>
        {(live.length > 0 || CodeHome || BotWork) && (
          <Section title="Working on" className="day-optional" action={live.length > 1
            ? <Button size="xs" variant="ghost" disabled={writing["stop-all"]} onClick={() => client.stopRun()}>{CodeHome || BotWork ? "Stop Remy runs" : "Stop all"}</Button>
            : <Button size="xs" variant="ghost" onClick={() => go("activity")}>Activity <ChevronRight /></Button>}>
            <div className="day-slot">
              {errors["stop-all"] && <p role="alert" className="px-3 text-small text-destructive">{errors["stop-all"]}</p>}
              {slot("working")}
              {BotWork && <Suspense><BotWork openBots={() => go("bots")} /></Suspense>}
              {live.map(run => <RunCard key={run.id} run={run} dense color={agentColors[(run.slot ?? runs.indexOf(run)) % agentColors.length]} />)}
            </div>
          </Section>
        )}
        <Fresh parts={["suggestions"]}><Proactive ready={ready} limit={1} onChat={() => go("chat")} /></Fresh>
        <Fresh parts={["feed", "apps"]}><WaitingOn go={go} /></Fresh>
      </div>
      <StaleLine parts={homeParts} />
    </>
  )
}
