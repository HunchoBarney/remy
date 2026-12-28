import { useEffect, useRef, useState } from "react"
import { ChevronRight, X } from "lucide-react"
import { LiveCalls } from "@/components/live-calls"
import { Skeleton } from "@/components/ui/skeleton"
import { cn } from "@/lib/utils"
import { count } from "@/work/files"
import { draftOf, live, type Entry, type Thread } from "@/work/model"
import { useEntries, useRun, useStore, useWork } from "@/work/store"
import { Ask, focusAsk, inBox, useBoxFiles, useBoxWords } from "../../ask"
import { agentOf, BotFace, useToday } from "../../bits"
import { PlanMenu, ThreadMenu } from "../../manage"
import { RequestCard } from "../../request"
import type { Route } from "../../route"
import { goesOn } from "../../steps"
import { useStopThread } from "../../stop"
import { GoOn, Moment } from "../../thread"
import { PullIcon } from "../../pane"
import { type Beside, Box, Follow, Mark, PaneButton, quiet, Stop, Sure, Where, Words } from "./bits"
import { agentPlace, alone, boxOf, conversation, drafted, oneEach, planBox, spoken, type Goal, type Said } from "./goals"
import { Held, Kept } from "./held"
import { To, ToldLine, useTell } from "./tell"

function Event({ said, goal, route }: { said: Extract<Said, { kind: "event" }>; goal: Goal; route: Route }) {
  const work = useWork()
  const { threads, what } = said
  const bots = oneEach(goal)
  const link = (t: Thread) => <button key={t.id} onClick={() => route.go(agentPlace(goal, t))} className="rounded-sm text-foreground/85 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/60">{bots ? agentOf(work, t.agent)?.name ?? "Someone" : t.title}</button>
  if (threads.length > 6) return (
    <details className="group/tasks text-body text-foreground/65">
      <summary className="flex w-fit cursor-default list-none items-center gap-1 rounded-sm outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60">{what} {threads.length} tasks<ChevronRight className="size-3.5 transition-transform group-open/tasks:rotate-90" /></summary>
      <ul className="mt-1 max-h-52 space-y-1 overflow-y-auto pl-3">{threads.map((t) => <li key={t.id} className="truncate">{link(t)}{bots && <span className="text-foreground/50"> · {t.title}</span>}</li>)}</ul>
    </details>
  )
  const names = threads.flatMap((t, i) => [i ? (i === threads.length - 1 ? " and " : ", ") : "", link(t)])
  const one = threads.length === 1 ? threads[0] : undefined, result = what === "Finished" && one ? one.result ?? one.step : undefined
  return (
    <div className="flex min-w-0 items-center gap-2 text-body text-foreground/65">
      {one ? <span className="grid size-3.5 shrink-0 place-items-center"><BotFace agent={agentOf(work, one.agent)} size={14} /></span> : <span className="w-3.5 shrink-0" />}
      <p className="min-w-0 truncate">{what} {names}{one && bots && <span className="text-foreground/50"> · {one.title}</span>}</p>
      {result && result !== one!.title && <span className="min-w-0 flex-1 truncate text-foreground/50" title={result}>{result}</span>}
      {what === "Finished" && one?.pull && <button onClick={() => route.go(agentPlace(goal, one, "pull"))} className="ml-auto flex shrink-0 items-center gap-1 rounded-sm text-small tabular outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"><PullIcon pull={one.pull} className="size-3" />#{one.pull.number}</button>}
    </div>
  )
}

/** What waits for him, with its buttons, right above where he types. The one he is at stays until it is answered, whatever else is asked meanwhile. */
export function Asks({ goal, agent, route }: { goal: Goal; agent?: Thread; route: Route }) {
  const work = useWork()
  const [at, setAt] = useState<{ id?: string; agent?: string; /** It took the place of one that went. */ late?: boolean; /** He went back to it after it closed. */ his?: boolean }>({})
  useEffect(() => {
    if (!at.late) return
    const settled = setTimeout(() => setAt((now) => ({ ...now, late: false })), 600)
    return () => clearTimeout(settled)
  }, [at.id, at.late])
  const { asks } = goal, was = asks.find((r) => r.id === at.id)
  const theirs = agent && agent.id !== at.agent && was?.thread !== agent.id ? asks.find((r) => r.thread === agent.id && !r.closed) : undefined
  const waiting = asks.find((r) => !r.closed)
  /** Words he kept from one that closed don't hide one an agent waits for. */
  const stays = was && (!was.closed || at.his || !waiting) ? was : undefined
  const request = theirs ?? stays ?? waiting ?? asks[0]
  if (!request) return null
  if (request.id !== at.id || agent?.id !== at.agent) setAt({ id: request.id, agent: agent?.id, his: at.his && request === was, late: at.late || Boolean(at.id && !stays) })
  const thread = goal.team.find((t) => t.id === request.thread), name = agentOf(work, request.agent)?.name ?? "Someone"
  const says = (request.closed ? name : name + " needs you") + (thread && thread !== goal.lead && thread !== agent && !oneEach(goal) ? " · " + thread.title : "")
  const next = asks[(asks.indexOf(request) + 1) % asks.length]
  return (
    <section data-clear aria-label="Needs you" className="mb-2 min-h-0 overflow-y-auto rounded-[14px] border bg-card p-3 shadow-[0_1px_2px_rgb(0_0_0/0.04)]">
      <p className="flex items-center gap-2 text-small text-muted-foreground"><Mark state={request.closed ? "rests" : "asks"} />
        <span className="min-w-0 flex-1 truncate">{thread && thread !== agent && !alone(goal) ? <button onClick={() => route.go(agentPlace(goal, thread))} className="rounded-sm outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/60">{says}</button> : says}</span>
        {asks.length > 1 && <button aria-label="Next question" onClick={() => setAt({ ...at, id: next.id, late: false, his: Boolean(next.closed) })} className="flex items-center gap-0.5 rounded-sm tabular outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60">{asks.indexOf(request) + 1} of {asks.length}<ChevronRight className="size-3" /></button>}
      </p>
      {/* A second press on the one before must not answer this one. */}
      <div inert={at.late} className={cn("transition-opacity", at.late && "opacity-60")}><RequestCard key={request.id} request={request} inThread bare /></div>
    </section>
  )
}

/** The one box beside a goal, for whoever hears it. */
function Say({ goal, tell, alone: only, stop }: { goal: Goal; tell: ReturnType<typeof useTell>; /** Nothing but the lead is at work, so Stop is in its box. */ alone: boolean; stop: () => void }) {
  const work = useWork()
  const run = useRun()
  const [picking, setPicking] = useState(false)
  const { plan, lead } = goal
  const place = boxOf(goal)
  const [words, write] = useBoxWords(place), files = useBoxFiles(place)
  const [unsent, drop] = useBoxWords(planBox(goal))
  /** He was typing when the box changed around him, so he goes on in the new one. */
  const typing = useRef(false)
  useEffect(() => {
    if (!tell.lost || words) return
    typing.current = inBox(place)
    tell.choose("lead")
  }, [tell, words, place])
  useEffect(() => {
    if (typing.current && tell.to === "lead") { typing.current = false; focusAsk(place) }
  }, [tell.to, place])
  if (plan && drafted(goal)) {
    if (work.subscription) return plan.state === "ready" ? null : <p role="status" className="text-small text-muted-foreground">Automatic planning isn’t available. Write your own team plan in Create.</p>
    const writing = plan.state === "drafting"
    return <Box place={place} label="Change the plan" placeholder={writing ? "Remy is writing the plan" : plan.state === "failed" ? "Say it another way" : "Ask for a different plan"} disabled={writing || work.offline} send={(text) => run({ type: "plan.draft", plan: plan.id, text, was: plan.pieces.map(draftOf) })} />
  }
  const to = <To goal={goal} tell={tell} open={picking} setOpen={setPicking} />
  if (tell.to === "lead" && lead) return <Ask place={place} thread={lead.id} extra={() => to} bar={<Where thread={lead} tokens={alone(goal)} />} running={live(lead.state)} stopping={!work.offline && lead.stopping} onStop={only ? stop : undefined} placeholder={(live(lead.state) ? "Message " : "Reply to ") + (agentOf(work, lead.agent)?.name ?? "Remy")} />
  const none = Boolean(work.subscription?.problem) || !tell.can || (!tell.count && !tell.again)
  const empty = plan && !tell.able.length && !tell.beside.length ? "No one is at work here now" : "Pick who gets it"
  return (
    <>
      {unsent.trim() && <p role="status" className="flex items-baseline gap-1 px-4 pb-1.5 text-small text-muted-foreground"><span className="min-w-0 truncate" title={unsent}>Not sent before the plan started: {unsent}</span><button className={cn(quiet, "h-[24px] shrink-0 px-2")} disabled={tell.sending} onClick={() => { tell.changed(); write([words, unsent].filter(Boolean).join("\n")); drop("") }}>Use it</button><button className={cn(quiet, "h-[24px] shrink-0 px-2")} onClick={() => drop("")}>Dismiss</button></p>}
      {files.length > 0 && <p role="status" className="px-4 pb-1.5 text-small text-muted-foreground">Files go to one agent at a time, so {files.length === 1 ? files[0].name + " stays" : count(files) + " stay"} here.</p>}
      {tell.left.length > 0 && <p role="status" className="px-4 pb-1.5 text-small text-muted-foreground">Won’t get it: {tell.left.join(", ")}</p>}
      {tell.again && <p role="status" className="px-4 pb-1.5 text-small text-muted-foreground">Remy didn’t answer. Sending it again won’t reach anyone twice.</p>}
      <Box place={place} label="Message" placeholder={!tell.can ? "Open an agent to message it" : tell.crowd ? "Pick who gets it first" : none ? empty : tell.to === "all" ? "Message everyone at work" : `Message ${tell.count === 1 ? "one agent" : tell.count + " agents"}`} disabled={tell.crowd || none || work.offline} busy={tell.sending} again={tell.again} changed={tell.changed} send={tell.send}>{to}</Box>
    </>
  )
}

/** Drops a plan that nothing is left going in. */
function Close({ goal, route }: { goal: Goal; route: Route }) {
  const { offline } = useWork()
  const run = useRun()
  const [sure, setSure] = useState(false)
  const plan = goal.plan!, left = plan.pieces.filter((p) => p.state === "blocked" || p.state === "waiting").length
  if (!sure) return <button aria-label="Close plan" title="Close plan" disabled={offline} onClick={() => setSure(true)} className={quiet + " w-7 shrink-0 px-0 text-muted-foreground"}><X className="size-3.5" /></button>
  return <Sure ask={left ? `${left} never started.` : "Close this plan?"} yes="Close" busy={offline} cancel={() => setSure(false)} go={() => { route.go({ area: "code" }); void run({ type: "plan.delete", plan: plan.id }) }} />
}

/** One goal: how far it is, what was said about it, and the box to steer it. */
export function Talk({ goal, beside, route }: { goal: Goal; beside: Beside; route: Route }) {
  const work = useWork()
  const { source } = useStore()
  const stop = useStopThread()
  const today = useToday()
  const tell = useTell(goal)
  const { plan, lead, team } = goal
  const said = useEntries(lead?.id)
  const first: Entry = { kind: "you", id: "goal", at: plan?.at ?? goal.at, text: plan?.goal ?? goal.title, files: plan?.files }
  const lines = conversation(lead ? spoken(said ?? [], lead.held) : [first], goal, work.tells ? work.told : undefined)
  const done = plan?.pieces.filter((p) => p.state === "done").length ?? 0, all = plan?.pieces.length ?? 0
  const started = plan?.state === "started" || plan?.state === "done"
  const drafting = plan?.state === "drafting"
  const on = drafting ? (lead && live(lead.state) ? [lead] : []) : team.filter((t) => live(t.state))
  /** Stopping one stops what it started, so each is asked once. */
  const top = on.filter((t) => !on.some((p) => p.id === t.parent))
  const solo = !plan && tell.to === "lead" && on.length === 1 && on[0] === lead
  const earlier = lead && source.earlier?.(lead.id)
  const waits = lead && !plan && lead.state !== "running" && lead.state !== "queued" ? team.filter((t) => t.parent === lead.id && live(t.state)).length : 0
  /** What the one he talks to is doing. */
  const doing = waits ? `Waiting for ${waits} ${waits === 1 ? "helper" : "helpers"}` : lead && !plan && (lead.state === "running" || lead.state === "queued") ? (lead.stopping ? "Stopping" : lead.step ?? (lead.state === "queued" ? "Waiting to start" : "Thinking")) : undefined
  return (
    <section aria-label={goal.title} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="shrink-0 pr-3 pl-4">
        <div className="flex h-9 items-center gap-2">
          <h1 className="min-w-0 flex-1 truncate text-lead font-semibold" title={goal.title}>{goal.title}</h1>
          {started && <span role="status" className="shrink-0 text-small text-foreground/75 tabular">{done} of {all} done</span>}
          {on.length > 0 ? !solo && <Stop count={on.length} stopping={!work.offline && top.every((t) => t.stopping)} stop={() => stop(...top.map((t) => t.id))} /> : started && !plan!.pieces.some((p) => p.state === "going") && <Close goal={goal} route={route} />}
          {plan ? work.deletes && <PlanMenu plan={plan} route={route} /> : lead && <ThreadMenu noun="Goal" thread={lead} route={route} />}
          {!drafted(goal) && <PaneButton beside={beside} thread={alone(goal) ? lead : undefined} />}
        </div>
        {started && <div aria-hidden className="mt-0.5 h-1 overflow-hidden rounded-full bg-foreground/15"><div className="h-full rounded-full bg-blue transition-[width] duration-500 ease-out" style={{ width: (100 * done) / all + "%" }} /></div>}
      </header>
      <div className="mx-auto max-h-1/2 w-full max-w-[760px] shrink-0 overflow-y-auto px-4 empty:hidden"><LiveCalls view="thread" /></div>
      <Follow label="Conversation" stamp={lines.length + (lines.at(-1)?.id ?? "") + (goal.asks[0]?.id ?? "") + (doing ?? "") + JSON.stringify(said?.at(-1) ?? "").length} earlier={earlier}>
        <div className="mx-auto w-full max-w-[760px] space-y-2.5 px-4 pt-3 pb-3">
          {lead && !said ? <><Skeleton className="ml-auto h-9 w-48 rounded-2xl" /><Skeleton className="h-14" /></> : lines.map((line, i) => (
            <div key={line.id} className="space-y-2.5">
              {i > 0 && <Moment before={lines[i - 1].at} at={line.at} today={today} />}
              {line.kind === "event" ? <Event said={line} goal={goal} route={route} /> : line.kind === "told" ? <ToldLine told={line.told} route={route} /> : <Kept entry={line.entry} place={boxOf(goal)}><Words entry={line.entry} open={alone(goal)} /></Kept>}
            </div>
          ))}
          {doing && !(alone(goal) && !lead?.stopping && goesOn(said)) && <p role="status" className="flex items-center gap-2 text-body text-muted-foreground"><Mark state="works" /><span className="min-w-0 truncate" title={doing}>{doing}</span></p>}
          {lead && said && <GoOn thread={lead} box={boxOf(goal)} />}
          {drafting && <p role="status" className="flex items-center gap-2 text-body text-muted-foreground"><Mark state="works" />Splitting it into tasks</p>}
          {plan?.state === "ready" && <p className="text-body">{work.subscription ? "Add tasks, choose who does each one and set what it waits for. Nothing runs until you press Start." : "Here is the plan. Change what you like, then start it."}</p>}
        </div>
      </Follow>
      <div className="mx-auto flex max-h-[70%] w-full max-w-[760px] shrink-0 flex-col px-4 pb-4">
        <Asks goal={goal} route={route} />
        {lead && !plan && <Held thread={lead} entries={said} place={boxOf(goal)} toIt={() => tell.choose("lead")} />}
        <div className="flex min-h-0 flex-col"><Say goal={goal} tell={tell} alone={solo} stop={() => lead && void stop(lead.id)} /></div>
      </div>
    </section>
  )
}
