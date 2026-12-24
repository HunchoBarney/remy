import { Check, CircleAlert, FileDiff, MessageSquarePlus, Square } from "lucide-react"
import { memo, useState } from "react"
import { Button } from "@/components/ui/button"
import { rest } from "@/lib/rest"
import { room } from "@/lib/room"
import { cn } from "@/lib/utils"
import { live, type Spent, type Thread } from "@/work/model"
import { useWork } from "@/work/store"
import { agentOf, Face, Since, stateWords } from "../bits"
import { projectChoice } from "../nav"
import { PullIcon, pullState } from "../pane"
import type { Route } from "../route"
import { useStopThread } from "../stop"
import { PickTask, type Several } from "./several"
import "./agents.css"

export type Inspect = (thread: Thread, pane: "changes" | "pull") => void

export function Results({ thread: t, inspect }: { thread: Thread; inspect: Inspect }) {
  return <>
    {(t.diff || t.added !== undefined) && <Button size="xs" variant="ghost" aria-label={"Changes: " + t.title} onClick={() => inspect(t, "changes")} className="gap-1 px-1.5 tabular">
      <FileDiff className="text-muted-foreground" />
      {t.added === undefined ? "Changes" : <><span className="text-event-green">+{t.added}</span><span className="text-event-red">−{t.removed}</span></>}
    </Button>}
    {t.pull && <Button size="xs" variant="ghost" onClick={() => inspect(t, "pull")} className="gap-1 px-1.5"><PullIcon pull={t.pull} />#{t.pull.number} {pullState[t.pull.state]}</Button>}
  </>
}

const NOTE = "Input and output tokens reported by every run so far, cached input included. A run that reported nothing isn’t in it."

/** What tasks used over all their runs. `of`: a total of the tasks on screen, which says how many those are. */
export function Usage({ threads, of, name }: { threads: Thread[]; of?: "shown"; name?: string }) {
  const known = threads.flatMap((t) => t.spent ?? [])
  const sum = (key: keyof Spent) => known.reduce((n, spent) => n + spent[key], 0)
  const runs = sum("runs"), reported = sum("reported"), counting = known.length < threads.length
  if (!runs && !counting) return null
  const parts = counting ? ["Counting tokens"] : !reported ? ["Tokens unavailable"] : [
    sum("tokens").toLocaleString() + " tokens",
    ...(of ? [`${threads.length} ${threads.length === 1 ? "task" : "tasks"} shown`] : []),
    ...(reported < runs ? [`${reported} of ${runs} runs reported`] : !of && runs > 1 ? [runs + " runs"] : []),
  ]
  return <span className="text-small text-muted-foreground tabular" title={NOTE}>{[...(name ? [name] : []), ...parts].join(" · ")}</span>
}

const map = room(520)

/** `picking` while he picks the tasks one message goes to, when nothing else on the map acts on them. */
export type Controls = { route: Route; inspect: Inspect; message: (thread: Thread) => void; picking?: Several }

interface Shown { thread: Thread; team: Thread[]; group: boolean; controls: Controls }
const sameNode = (a: Shown, b: Shown) => a.thread === b.thread && a.group === b.group && a.controls === b.controls && a.team.length === b.team.length && a.team.every((t, i) => t === b.team[i])

const Node = memo(function Node({ thread: t, team, group, controls }: Shown) {
  const work = useWork()
  const stop = useStopThread()
  const [confirm, setConfirm] = useState(false)
  const [sending, setSending] = useState(false)
  const agent = agentOf(work, t.agent)
  const active = live(t.state)
  const status = t.state && stateWords[t.state]
  const stopping = t.stopping && active
  const stopLabel = group ? "Stop group" : "Stop"
  return (
    <article ref={rest} data-state={t.state} className="agent-node rounded-2xl border bg-card p-3 shadow-xs">
      <div className="flex items-center gap-2">
        <Face agent={agent} size={26} className={t.state === "running" ? "face-work" : ""} />
        <span className="min-w-0 flex-1 truncate text-body font-semibold">{agent?.name}</span>
        {status && <span className="agent-state flex items-center gap-1.5 rounded-full px-2 py-0.5 text-meta font-medium">
          {t.state === "done" ? <Check className="size-3" /> : t.state === "needs_you" ? <CircleAlert className="size-3" /> : <span className={cn("size-1.5 rounded-full bg-current", t.state === "running" && "work-pulse")} />}
          {stopping ? "Stopping" : status}
        </span>}
      </div>
      <button onClick={() => controls.route.open(t)} className="mt-2 block w-full rounded-md text-left outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring">
        <span className="line-clamp-2 text-[14px] leading-[19px] font-medium wrap-anywhere" title={t.title}>{t.title}</span>
        {t.step && !stopping && <span className="mt-1 block truncate text-small text-muted-foreground" title={t.step}>{t.step}</span>}
      </button>
      <div className="mt-2 flex flex-wrap items-center gap-x-2 text-small text-muted-foreground">
        {active && t.started_at && <Since from={t.started_at} />}
        <Usage threads={[t]} />
        {t.runner && <span className="truncate">{t.runner}</span>}
      </div>
      {team.length > 0 && <Usage threads={[t, ...team]} of="shown" name="With helpers" />}
      {controls.picking ? active && <PickTask thread={t} several={controls.picking} /> : (active || group || t.diff || t.added !== undefined || t.pull) && <div className="mt-2 -mx-1.5 flex flex-wrap items-center">
        {confirm ? <>
          <span className="ml-1.5 flex-1 text-small">Stop this task and all work it started?</span>
          <Button variant="ghost" size="xs" onClick={() => setConfirm(false)}>Cancel</Button>
          <Button variant="destructive" size="xs" disabled={sending || work.offline} onClick={async () => {
            setSending(true)
            await stop(t.id)
            setSending(false)
            setConfirm(false)
          }}>{sending ? "Stopping…" : stopLabel}</Button>
        </> : <>
          <Results thread={t} inspect={controls.inspect} />
          {active && !stopping && <Button size="sm" variant="ghost" aria-label={`Message ${agent?.name}: ${t.title}`} title={`Message ${agent?.name}`} className="ml-auto px-2" onClick={() => controls.message(t)}><MessageSquarePlus />{group && "Message"}</Button>}
          {(active || group) && <Button size="sm" variant="ghost" className="px-2 text-muted-foreground hover:text-destructive" disabled={work.offline} title={stopLabel} aria-label={`${stopLabel}: ${t.title}`} onClick={() => setConfirm(true)}><Square className="size-3! fill-current" />{group && stopLabel}</Button>}
        </>}
      </div>}
    </article>
  )
}, sameNode)

/** Who works for whom. `team`: all the work a task started, and what that started. */
export function family(threads: Thread[]) {
  const byId = new Map(threads.map((t) => [t.id, t]))
  const parent = (t: Thread) => t.parent && !t.detached ? byId.get(t.parent) : undefined
  const below = new Map<string, Thread[]>()
  for (const t of threads) {
    const above = parent(t)
    if (above) {
      if (!below.has(above.id)) below.set(above.id, [])
      below.get(above.id)!.push(t)
    }
  }
  const team = (t: Thread): Thread[] => (below.get(t.id) ?? []).flatMap((child) => [child, ...team(child)])
  return { parent, below, team }
}

export function Agents({ threads, controls, all }: { threads: Thread[]; controls: Controls; all: boolean }) {
  const work = useWork()
  const { parent, below, team } = family(threads)
  const active = new Set<string>()
  for (const thread of threads.filter((t) => live(t.state))) {
    let t: Thread | undefined = thread
    while (t && !active.has(t.id)) {
      active.add(t.id)
      t = parent(t)
    }
  }
  const roots = threads.filter((t) => active.has(t.id) && !parent(t))
  const branch = (t: Thread) => {
    const children = below.get(t.id) ?? []
    const group = children.some((c) => active.has(c.id))
    return (
      <div className="agent-branch" data-group={children.length || undefined}>
        <Node thread={t} team={team(t)} group={group} controls={controls} />
        {children.length > 0 && <ul className="agent-children">{children.map((child) => <li key={child.id} data-state={child.state}>{branch(child)}</li>)}</ul>}
      </div>
    )
  }
  return <div ref={map} className="agent-map grid grid-cols-[repeat(auto-fit,minmax(min(100%,260px),1fr))] gap-4 rounded-[22px] border px-4 py-4">
    {roots.map((t) => <section key={t.id} className={cn("min-w-0", below.has(t.id) && "col-span-full")} aria-label={t.title}>
      {all && <button className="mb-1 block max-w-full truncate rounded px-1 text-small font-semibold text-muted-foreground hover:text-foreground" onClick={() => projectChoice.set(t.project!)}>{work.projects.find((p) => p.id === t.project)?.name}</button>}
      {branch(t)}
    </section>)}
  </div>
}
