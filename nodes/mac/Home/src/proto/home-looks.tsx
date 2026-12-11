import type { ReactNode } from "react"
import { Composer } from "@/components/composer"
import { NextUp, useNextEvent } from "@/components/next-up"
import { ConnectApps, NeedsYou } from "@/components/needs-you"
import { WeatherChip } from "@/components/weather"
import { Proactive } from "@/components/proactive"
import { PressRow } from "@/components/press-row"
import { Section } from "@/components/cards"
import type { CalEvent } from "@/bridge/types"
import { timelineEvents } from "@/lib/calendar-adapt"
import { clock as timeOf } from "@/lib/format"
import { cn } from "@/lib/utils"
import { useRemyState } from "@/state"
import type { View } from "@/shell"
import { AnswerPeek, DayTimeline, Starters, ToDo, useDay, Working } from "@/views/home"

type Go = (view: View) => void
const theirs = (kind: string) => kind === "waiting" || kind === "promised"

function useCounts() {
  const { feed, confirms } = useRemyState()
  const d = useDay()
  const forYou = feed.filter((f) => !theirs(f.kind)).length + confirms.length
  const running = d.live.filter((r) => r.state !== "done").length
  const next = useNextEvent().event
  return { d, forYou, yes: confirms.length, waiting: feed.filter((f) => theirs(f.kind)).length, running, next }
}

function Agenda({ empty = "Nothing else today" }: { empty?: string }) {
  const { calendar, agenda } = useRemyState()
  const d = useDay()
  const start = new Date(d.t); start.setHours(0, 0, 0, 0)
  const events: CalEvent[] = timelineEvents(calendar, agenda, start.getTime(), start.getTime() + 86_400_000).sort((a, b) => Number(Boolean(b.all_day)) - Number(Boolean(a.all_day)) || a.start - b.start)
  const colors = new Map((calendar?.calendars ?? []).map((c) => [c.id, c.color]))
  if (!events.length) return <p className="px-3 py-2 text-small text-muted-foreground">{empty}</p>
  return (
    <ol className="look-agenda">
      {events.map((e) => {
        const past = e.end < d.t
        const now = e.start <= d.t && e.end > d.t
        return (
          <li key={e.id}>
            <PressRow label={`${e.title} at ${e.all_day ? "all day" : timeOf(e.start)}`} detail={{ kind: "event", id: e.id }} className={cn("items-baseline gap-3 py-1.5", past && "opacity-55")}>
              <span className="look-time w-[60px] shrink-0 text-small text-muted-foreground tabular">{e.all_day ? "All day" : timeOf(e.start)}</span>
              <span className={cn("mt-[5px] size-1.5 shrink-0 rounded-full", now && "ring-2 ring-coral/40")} style={{ background: colors.get(e.calendar) ?? "var(--event-blue)" }} aria-hidden />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-body">{e.title}</span>
                {e.place && <span className="block truncate text-small text-muted-foreground">{e.place}</span>}
              </span>
            </PressRow>
          </li>
        )
      })}
    </ol>
  )
}

function Needs({ go, limit }: { go: Go; limit: number }) {
  const d = useDay()
  return d.needsConnect ? <div className="px-3"><ConnectApps onBrowse={() => go("settings")} /></div> : <NeedsYou cards limit={limit} onSeeAll={() => go("inbox")} />
}

/** 1 · Briefing: the day read top to bottom like a front page, one column, type does the work. */
export function BriefingHome({ go }: { go: Go }) {
  const { d, forYou, yes, running, next } = useCounts()
  const date = new Date(d.t)
  const facts = [
    yes ? `${yes} waiting on your yes` : undefined,
    forYou ? `${forYou} for you` : undefined,
    running ? `${running} running` : undefined,
    next ? `${next.title} at ${timeOf(next.start)}` : undefined,
  ].filter(Boolean)
  return (
    <div data-home className="look-briefing min-h-full px-10 pt-2 pb-16">
      <div className="mx-auto max-w-[720px]">
        <header className="look-masthead">
          <p className="look-kicker">{date.toLocaleDateString("en-US", { weekday: "long" })}</p>
          <h1 className="look-headline">{date.toLocaleDateString("en-US", { month: "long", day: "numeric" })}</h1>
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
            <div className="-ml-1"><WeatherChip agenda={d.agenda} evening={d.evening} /></div>
            {facts.length > 0 && <p className="look-deck">{facts.join(" · ")}</p>}
          </div>
        </header>
        <Composer className="mt-6" />
        <AnswerPeek go={go} />
        <Starters go={go} />
        <div className="@container/home mt-8 -mx-3 space-y-8">
          <Working live={d.live} />
          <Needs go={go} limit={12} />
        </div>
        <div className="mt-8 -mx-3 grid grid-cols-1 gap-8 @[640px]/view:grid-cols-2">
          <Section title="Today"><Agenda /></Section>
          <div className="px-3"><ToDo go={go} /></div>
        </div>
        <div className="mt-8 -mx-3"><Proactive cards limit={6} onChat={() => go("chat")} /></div>
      </div>
    </div>
  )
}

function Panel({ className, children, label }: { className?: string; children: ReactNode; label?: string }) {
  return <div aria-label={label} className={cn("look-panel", className)}>{children}</div>
}

/** 2 · Desk: Home as a desk of panels, each one a place with its own edge, the day pinned on the left. */
export function DeskHome({ go }: { go: Go }) {
  const d = useDay()
  const date = new Date(d.t)
  return (
    <div data-home className="look-desk grid h-full min-h-0 grid-cols-[300px_minmax(0,1fr)] gap-3 px-4 pt-1 pb-4">
      <div className="flex min-h-0 flex-col gap-3">
        <Panel className="flex min-h-0 flex-1 flex-col px-3 pt-3 pb-2" label="Today">
          <header className="mb-2 px-1">
            <p className="text-small text-muted-foreground">{date.toLocaleDateString("en-US", { weekday: "long" })}</p>
            <h1 className="text-display font-semibold whitespace-nowrap">{date.toLocaleDateString("en-US", { month: "long", day: "numeric" })}</h1>
            <div className="-ml-1 mt-1.5"><WeatherChip agenda={d.agenda} evening={d.evening} /></div>
          </header>
          <NextUp />
          <DayTimeline />
        </Panel>
        <Panel className="shrink-0 px-1 pt-1 pb-2" label="To do"><ToDo go={go} /></Panel>
      </div>
      <div className="@container/home min-h-0 overflow-y-auto">
        <Composer />
        <AnswerPeek go={go} />
        <Starters go={go} />
        <div className="mt-3 space-y-3">
          {d.live.length > 0 && <Panel className="py-2"><Working live={d.live} /></Panel>}
          <Panel className="py-2"><Needs go={go} limit={8} /></Panel>
          <Panel className="py-2"><Proactive cards limit={3} onChat={() => go("chat")} /></Panel>
        </div>
      </div>
    </div>
  )
}

/** 3 · Console: everything at once, dense and keyed, for scanning and clearing without the mouse. */
export function ConsoleHome({ go }: { go: Go }) {
  const { d, forYou, yes, waiting, running, next } = useCounts()
  const date = new Date(d.t)
  const stat = (n: number, label: string, hot?: boolean) => (
    <span className="look-stat"><b className={cn("tabular", hot && n > 0 && "text-coral")}>{n}</b> {label}</span>
  )
  return (
    <div data-home className="look-console flex h-full min-h-0 flex-col">
      <div className="look-strip">
        <span className="font-medium text-foreground">{date.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" })}</span>
        <span className="look-time tabular">{timeOf(d.t)}</span>
        <span className="look-sep" aria-hidden />
        {stat(yes, "need a yes", true)}
        {stat(forYou, "for you")}
        {stat(waiting, "waiting on others")}
        {stat(running, "running")}
        {next && <><span className="look-sep" aria-hidden /><span className="min-w-0 truncate">Next <span className="text-foreground">{next.title}</span> <span className="look-time tabular">{timeOf(next.start)}</span></span></>}
        <span className="ml-auto flex shrink-0 items-center gap-1.5 text-faint" aria-label="Keys: J and K move, R replies, E done, H snooze">
          {["J", "K"].map((k) => <kbd key={k}>{k}</kbd>)}<span>move</span>
          <kbd>R</kbd><span>reply</span>
          <kbd>E</kbd><span>done</span>
          <kbd>H</kbd><span>snooze</span>
        </span>
      </div>
      <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_320px]">
        <div className="look-col @container/home min-h-0 overflow-y-auto px-3 pt-3 pb-10">
          <Composer />
          <AnswerPeek go={go} />
          <Starters go={go} />
          <div className="mt-3 -mx-3 space-y-3">
            <Working live={d.live} />
            <Needs go={go} limit={14} />
          </div>
        </div>
        <div className="look-col min-h-0 overflow-y-auto pt-2 pb-10">
          <Section title="Today"><Agenda /></Section>
          <div className="mt-3 px-3"><ToDo go={go} /></div>
          <div className="mt-3"><Proactive limit={4} onChat={() => go("chat")} /></div>
        </div>
      </div>
    </div>
  )
}
