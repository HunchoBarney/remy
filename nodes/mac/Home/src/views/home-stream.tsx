import { Suspense, type ReactNode, useEffect, useState } from "react"
import { ChevronRight, Clock3, RotateCw } from "lucide-react"
import type { RemyState } from "@/bridge/client"
import { issues } from "@/bridge/connections"
import { ReviewCard, RunCard, Section } from "@/components/cards"
import { HomeMail } from "@/components/home-mail"
import { ComingUp, dated } from "@/components/coming-up"
import { CalendarOffer } from "@/components/calendar-offer"
import { ConnectApps, FeedRow, NeedsYou } from "@/components/needs-you"
import { PressRow } from "@/components/press-row"
import { later } from "@/components/later"
import { Proactive, ScanStatus } from "@/components/proactive"
import { Fresh, StaleLine } from "@/components/stale"
import { LATE_MS, type Held } from "@/components/held"
import { Button } from "@/components/ui/button"
import { TextShimmer } from "@/components/ui/text-shimmer"
import { usePhone } from "@/hooks/use-phone"
import { ago } from "@/lib/format"
import { inboxItems, theirs } from "@/lib/inbox"
import { workRoom } from "@/lib/room"
import { agentColors, useClient, useRemyState } from "@/state"
import type { View } from "@/shell"
import { BotApprovals, BotWork, CodeHome, type CodeSlot } from "./home-slots"

const PhoneCards = later(() => import("@/components/phone-cards").then((m) => m.PhoneCards))

type Navigate = (view: View) => void
type Tracked = { id: string; title: string; detail: string; at: number; item?: string }

/** `bar`: the window's bar says which apps are being read, so it takes no room here. */
function Checks({ bar }: { bar: boolean }) {
  const client = useClient()
  const state = useRemyState()
  const { apps, errors, partial, reading, scan, connection, stale } = state
  if (connection !== "online") return null
  const missed = [...issues(state).values()]
  const checks = [
    { key: "calendar", name: "Calendar", retry: () => client.refreshCalendar(true) },
    { key: "tasks", name: "Tasks", retry: () => client.refreshTasks() },
    { key: "apps", name: "Connected apps", retry: () => client.loadApps() },
    { key: "feed", name: partial.length ? partial.map(slug => apps.find(a => a.slug === slug)?.name ?? slug).join(", ") : "Inbox", retry: () => client.refreshFeed(false, true) },
  ] as const
  const opening = reading.filter(slug => scan?.state !== "running" || scan.source !== slug)
  return <>{!bar && opening.length > 0 && (
    <p role="status" className="px-3 text-small text-muted-foreground"><TextShimmer as="span" duration={1.6}>{`Reading ${opening.map(slug => apps.find(a => a.slug === slug)?.name ?? slug).join(", ")}`}</TextShimmer></p>
  )}{checks.map(({ key, name, retry }) => {
    const found = missed.filter(read => read.channel === key)
    const failed = errors[`load-${key}`] || (key === "feed" && partial.length)
    if (!failed && !found.length) return null
    const at = stale[key]
    if (at !== undefined && (errors[`load-${key}`] || !found.length) && !(key === "feed" && partial.length)) return null
    const status = found.some(read => read.status === "failed") ? "Couldn’t check" : found.some(read => read.status === "partial") ? "Check incomplete" : "Not checked"
    const last = found.length && found.every(read => read.last) ? Math.min(...found.map(read => read.last!)) : undefined
    return (
      <div key={key} role="status" className="flex items-center justify-between gap-2 px-3 text-small">
        <span className="min-w-0 wrap-anywhere">{failed ? `Couldn’t check ${key === "feed" && !partial.length && found.length ? found.map(read => read.label).join(", ") : name}` : `${found.map(read => read.label).join(", ")} · ${status}`}{at !== undefined ? <span className="text-muted-foreground"> · Last updated {ago(at)}</span> : last !== undefined && <span className="text-muted-foreground"> · Last checked {ago(last)}</span>}</span>
        <Button size="xs" variant="ghost" aria-label={`Retry ${key}`} onClick={retry}><RotateCw /> Retry</Button>
      </div>
    )
  })}</>
}

/** Everything others owe him, so only today's app, where the Inbox has them too, links on. */
function WaitingOn({ go, link }: { go: Navigate; link: boolean }) {
  const { feed, apps, waitingOn = [] }: RemyState & { waitingOn?: Tracked[] } = useRemyState()
  const tracked = new Set(waitingOn.map(w => w.item))
  const rows = feed.filter(item => theirs(item) && !tracked.has(item.id)).sort((a, b) => a.at - b.at)
  if (!waitingOn.length && !rows.length) return null
  return (
    <Section title="Waiting on" action={link && <Button size="xs" variant="ghost" onClick={() => go("inbox")}>Inbox <ChevronRight /></Button>}>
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
          <FeedRow item={item} app={apps.find(app => app.slug === item.app)} />
        </div>
      ))}
    </Section>
  )
}

/** `reminders` is what he asked to be told now, above everything else. `decisions` and `working` are the caller's own rows, in place of the ones Code and Bots bring. `done` is what the caller says was finished. */
export function HomeStream({ go, needsConnect, needsEmail, limit, reminders, decisions, decided, working, done: finished, held, judged }: { go: Navigate; needsConnect: boolean; needsEmail?: boolean; limit: number; reminders?: ReactNode; decisions?: ReactNode; decided?: number; working?: ReactNode; done?: ReactNode; held?: Held | null; judged?: boolean }) {
  const client = useClient()
  const state = useRemyState()
  const { runs, features, writing, errors, loaded, connection, paused } = state
  const { on: hasPhone } = usePhone()
  const [allNeeds, setAllNeeds] = useState(false)
  const live = runs.filter(r => r.state === "running" || r.state === "waiting")
  const done = features.includes("run.review") ? runs.filter(r => r.state === "done" && r.changes?.length) : []
  const own = working !== undefined
  /** Nothing is known yet of what comes first, so the rest waits for it instead of being pushed down by it. */
  const [waited, setWaited] = useState(false)
  useEffect(() => { const timer = setTimeout(() => setWaited(true), LATE_MS); return () => clearTimeout(timer) }, [])
  const first = own && !waited && !paused && (held?.state === "reading" && !held.room || connection !== "offline" && (!loaded.feed && !errors["load-feed"] || !loaded.apps && !errors["load-apps"]))
  /** Offers only to draft a reply that Needs you already shows drafted. */
  const drafted = new Set(own ? inboxItems(state, judged).feed.filter((item) => item.draft).map((item) => "gmail.next:" + item.id) : [])
  const slot = (section: CodeSlot["section"]) => CodeHome && !own ? <Suspense><CodeHome section={section} openCode={() => go("code")} /></Suspense> : null
  const ready = done.length || (CodeHome && !own) ? <>{slot("ready")}{done.map(run => <ReviewCard key={run.id} run={run} />)}</> : null
  const asks = (BotApprovals || CodeHome) && !own ? <>{BotApprovals && <Suspense><BotApprovals openBots={() => go("bots")} /></Suspense>}{slot("decisions")}</> : null
  return (
    <>
      <div ref={workRoom} className="group/home day-decisions">
        {reminders}
        <Checks bar={own} />
        <ScanStatus />
        {!own && <StaleLine parts={["apps"]} />}
        {needsEmail && <Fresh parts={["apps"]}><ConnectApps email /></Fresh>}
        {!own && <StaleLine parts={["feed"]} />}
        <Fresh parts={["feed"]}><NeedsYou stream judged={judged} decisions={hasPhone ? <><PhoneCards />{decisions ?? asks}</> : decisions ?? asks} decided={decided} limit={limit} onMore={setAllNeeds} onSeeAll={() => go("inbox")} seeAll={own ? "See all" : undefined} /></Fresh>
        {!first && <>
        <div className="px-3 empty:hidden"><CalendarOffer home /></div>
        <Fresh parts={["feed"]}><HomeMail needs={allNeeds ? Infinity : limit} judged={judged} /></Fresh>
        <Fresh parts={["suggestions"]}><ComingUp /></Fresh>
        {needsConnect && !needsEmail && <div className="px-3"><ConnectApps onBrowse={() => go("settings")} /></div>}
        {(live.length > 0 || (own ? working : CodeHome || BotWork)) && (
          <Section title="Working on" className="day-optional" action={own ? undefined : live.length > 1
            ? <Button size="xs" variant="ghost" disabled={writing["stop-all"]} onClick={() => client.stopRun()}>{CodeHome || BotWork ? "Stop Remy runs" : "Stop all"}</Button>
            : <Button size="xs" variant="ghost" onClick={() => go("activity")}>Activity <ChevronRight /></Button>}>
            <div className="day-slot">
              {errors["stop-all"] && <p role="alert" className="px-3 text-small text-destructive">{errors["stop-all"]}</p>}
              {slot("working")}
              {working}
              {BotWork && !own && <Suspense><BotWork openBots={() => go("bots")} /></Suspense>}
              {live.map(run => <RunCard key={run.id} run={run} dense color={agentColors[(run.slot ?? runs.indexOf(run)) % agentColors.length]} />)}
            </div>
          </Section>
        )}
        {!own && <StaleLine parts={["suggestions"]} />}
        <Fresh parts={["suggestions"]}><Proactive ready={ready} skip={(s) => dated(s) || drafted.has(s.id) && Boolean(s.mail_actions?.every((a) => a.kind === "draft_reply"))} limit={1} onChat={() => go("chat")} /></Fresh>
        <Fresh parts={["feed"]}><WaitingOn go={go} link={!own} /></Fresh>
        {finished}
        </>}
      </div>
    </>
  )
}
