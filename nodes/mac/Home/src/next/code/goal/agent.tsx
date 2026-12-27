import { ArrowLeft } from "lucide-react"
import { Fragment } from "react"
import { LiveCalls } from "@/components/live-calls"
import { Skeleton } from "@/components/ui/skeleton"
import { cn } from "@/lib/utils"
import { live, type Thread } from "@/work/model"
import { useEntries, useStore, useWork } from "@/work/store"
import { Ask } from "../../ask"
import { agentOf, BotFace, Since, useToday } from "../../bits"
import { ThreadMenu } from "../../manage"
import type { Route } from "../../route"
import { goesOn } from "../../steps"
import { useStopThread } from "../../stop"
import { GoOn, Moment, names, paneOf } from "../../thread"
import { NextStep, useHere } from "../here"
import { type Beside, Follow, Mark, PaneButton, quiet, Stop, Where, Words } from "./bits"
import { Held, Kept } from "./held"
import { agentPlace, goalPlace, spoken, started, type Goal, type Tab } from "./goals"
import { Asks } from "./talk"

/** One of the team at full size: all it was told, said and did, and a box that writes to it alone. */
export function AgentTalk({ goal, thread, tab, beside, route }: { goal: Goal; thread: Thread; tab: Tab; beside: Beside; route: Route }) {
  const work = useWork()
  const { source } = useStore()
  const stop = useStopThread()
  const today = useToday()
  const entries = useEntries(thread.id)
  const here = useHere(thread)
  const bot = agentOf(work, thread.agent), name = bot?.name ?? "Someone"
  const on = live(thread.state), asks = thread.state === "needs_you", busy = thread.state === "running" || thread.state === "queued"
  const said = entries && spoken(entries, thread.held).filter((e) => e.kind !== "request" && e.kind !== "team")
  const under = started(goal, thread.id), working = under.filter((t) => live(t.state)).length
  const helpers = busy ? 0 : goal.team.filter((t) => t.parent === thread.id && live(t.state)).length
  // Why it failed or stopped is said once, in the conversation.
  const now = thread.stopping ? "Stopping" : asks || thread.state === "failed" || (thread.state === "stopped" && !helpers) ? undefined : busy ? thread.step ?? (thread.state === "queued" ? "Waiting to start" : "Thinking") : helpers ? `Waiting for ${helpers} ${helpers === 1 ? "helper" : "helpers"}` : undefined
  const box = "thread:" + thread.id
  const mine = goal.asks.filter((r) => r.thread === thread.id || under.some((t) => t.id === r.thread))
  return (
    <section aria-label={thread.title} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="flex h-9 shrink-0 items-center gap-2 pr-3 pl-2">
        <button aria-label="All agents" title={goal.title} onClick={() => route.go(goalPlace(goal))} className={cn(quiet, "w-7 shrink-0 justify-center px-0")}><ArrowLeft className="size-4" /></button>
        <Mark state={asks ? "asks" : on || helpers ? "works" : thread.state === "failed" ? "failed" : "rests"} />
        <h1 className="min-w-0 truncate text-lead font-semibold" title={thread.title}>{thread.title}</h1>
        <span title={name} className="flex min-w-0 max-w-1/3 items-center gap-1.5 text-small text-foreground/65"><BotFace agent={bot} size={15} /><span className="truncate">{name}</span></span>
        <span className="goal-time mr-auto"><Since from={(on && thread.started_at) || thread.at} /></span>
        {working > 0 && <Stop count={working + Number(on)} all={false} ask={working ? `Stop ${on ? "it and " : ""}its ${working === 1 ? "helper" : working + " helpers"}?` : undefined} stopping={!work.offline && thread.stopping} stop={() => stop(thread.id)} />}
        <ThreadMenu thread={thread} up={goalPlace(goal)} route={route} />
        <PaneButton beside={beside} thread={thread} />
      </header>
      <div className="mx-auto max-h-1/2 w-full max-w-[760px] shrink-0 overflow-y-auto px-4 empty:hidden"><LiveCalls view="thread" /></div>
      <Follow label="Conversation" stamp={(entries?.length ?? 0) + (entries?.at(-1)?.id ?? "") + (now ?? "") + JSON.stringify(entries?.at(-1) ?? "").length} earlier={source.earlier?.(thread.id)}>
        <div className="mx-auto w-full max-w-[760px] space-y-2.5 px-4 py-3">
          {!said ? <><Skeleton className="ml-auto h-9 w-48 rounded-2xl" /><Skeleton className="h-14" /></> : said.map((e, i) => <Fragment key={e.id}>{i > 0 && <Moment before={said[i - 1].at} at={e.at} today={today} />}<Kept entry={e} place={box}><Words entry={e} open /></Kept></Fragment>)}
          {now ? (thread.stopping || !goesOn(said)) && <p role="status" className="flex items-center gap-2 text-body text-muted-foreground"><Mark state="works" /><span className="min-w-0 truncate" title={now}>{now}</span></p> : said && !said.length && <p className="text-body text-muted-foreground">Nothing has run yet</p>}
          {said && <GoOn thread={thread} />}
        </div>
      </Follow>
      <div className="mx-auto flex max-h-[70%] w-full max-w-[760px] shrink-0 flex-col px-4 pb-4">
        <Asks goal={mine.length === goal.asks.length ? goal : { ...goal, asks: mine }} agent={thread} route={route} />
        {here && <NextStep key={here.task} client={here.client} threadId={here.task} pane={tab === "live" ? undefined : names[tab]} show={(next) => route.go(agentPlace(goal, thread, tab === paneOf[next] ? "live" : paneOf[next]))} />}
        <Held thread={thread} entries={entries} place={box} />
        <div className="flex min-h-0 flex-col"><Ask key={thread.id} place={box} thread={thread.id} bar={<Where thread={thread} />} running={on} stopping={!work.offline && thread.stopping} onStop={working ? undefined : () => void stop(thread.id)} placeholder={(on ? "Message " : "Reply to ") + name} /></div>
      </div>
    </section>
  )
}
