import { Fragment, memo, useCallback, useEffect, useRef, useState, type ReactElement, type ReactNode } from "react"
import { ArrowLeft, ChevronRight } from "lucide-react"
import { AnimatePresence } from "@/components/in-place"
import { MovingRow } from "@/components/moving-row"
import { Skeleton } from "@/components/ui/skeleton"
import { cn } from "@/lib/utils"
import { checksState, live, type IssueState, type PlanPiece, type Thread } from "@/work/model"
import { useEntries, useRun, useStore, useWork } from "@/work/store"
import { Ask } from "../../ask"
import { agentOf, Since } from "../../bits"
import { ThreadMenu } from "../../manage"
import { CheckMark, hasPane, PaneBody, panes, PullIcon, pullState } from "../../pane"
import { issuePlace, type Route } from "../../route"
import { useStopThread } from "../../stop"
import { GoOn, names, paneOf } from "../../thread"
import { NextStep, useHere } from "../here"
import { PlanDraft } from "../plan"
import { Follow, HEAD, Heading, LINE, Mark, plain, quiet, RING, Rings, ROW, Row, Stop, Tabs, TaskMark, Words } from "./bits"
import { agentPlace, agentRows, alone, goalPlace, goalsOf, NOTE, short, spentOn, started, workers, type AgentRow, type Goal, type Tab } from "./goals"

const Empty = ({ children }: { children: string }) => <p className="px-4 py-3 text-body text-muted-foreground">{children}</p>

/** A line that glides when `order` changes. */
const Line = ({ order, id, children }: { order: string; id?: string; children: ReactNode }) => <MovingRow as="li" layout="position" layoutDependency={order} data-row={id}>{children}</MovingRow>
const Head = memo(function Head({ order, label, count }: { order: string; label: string; count: number }) {
  return <Line order={order}><Heading count={count}>{label}</Heading></Line>
})
/** Lines under their headings, which glide when one moves to another heading. Each is a `Line` that is kept while it says the same, so one that changes doesn’t redraw the rest. */
function Groups<T>({ groups, id, works, children }: { groups: { label: string; items: T[] }[]; id: (item: T) => string; /** Its mark is a ring going round. */ works: (item: T) => boolean; children: (item: T, order: string) => ReactElement }) {
  const order = groups.flatMap((g) => [g.label, ...g.items.map(id)]).join()
  const shown = groups.filter((g) => g.items.length)
  let y = 0
  const rings = shown.flatMap((g) => {
    y += HEAD
    return g.items.flatMap((item, n) => {
      const top = y + (n && LINE)
      y = top + ROW
      return works(item) ? [{ id: id(item), y: top + (ROW - RING) / 2 }] : []
    })
  })
  return (
    <div className="relative">
      <ul className="goal-lines px-2 pb-2">
        <AnimatePresence initial={false} presenceAffectsLayout={false}>
          {shown.flatMap((g) => [<Head key={"h:" + g.label} order={order} label={g.label} count={g.items.length} />, ...g.items.map((item) => <Fragment key={id(item)}>{children(item, order)}</Fragment>)])}
        </AnimatePresence>
      </ul>
      <Rings at={rings} />
    </div>
  )
}

const AgentLine = memo(function AgentLine({ order, id, thread, name, look, group, says, since, wide, open }: { order: string; id: string; thread?: string; name: string; look: AgentRow["look"]; group: AgentRow["group"]; says: string; since?: number; wide: number; open: (thread?: string) => void }) {
  return <Line order={order} id={id}><Row mark={<Mark state={look} still />} name={name} wide={wide} dim={group === "rests"} asks={group === "asks"} says={says} since={since} onClick={thread || look === "failed" ? () => open(thread) : undefined} /></Line>
})
function Agents({ rows, open }: { rows: AgentRow[]; open: (thread?: string) => void }) {
  const of = (group: AgentRow["group"]) => rows.filter((r) => r.group === group)
  const wide = Math.min(12, Math.max(...rows.map((r) => r.name.length)))
  return (
    <Groups id={(r: AgentRow) => r.id} works={(r) => r.look === "works"} groups={[{ label: "Waiting on you", items: of("asks") }, { label: "Working", items: of("works") }, { label: "Idle", items: of("rests") }]}>
      {({ id, thread, name, look, group, says, since }, order) => <AgentLine thread={thread?.id} {...{ order, id, name, look, group, says, since, wide, open }} />}
    </Groups>
  )
}

type Task = { piece: PlanPiece; thread?: Thread; state: IssueState; asks: boolean }
const columns: { state: IssueState; label: string }[] = [{ state: "doing", label: "In progress" }, { state: "review", label: "In review" }, { state: "todo", label: "To do" }, { state: "done", label: "Done" }]
function Tasks({ goal, route }: { goal: Goal; route: Route }) {
  const work = useWork()
  const run = useRun()
  const [board, setBoard] = useState(false)
  const [going, setGoing] = useState<string>()
  const { plan } = goal
  const waits = (thread?: Thread) => thread?.state === "needs_you" || goal.asks.some((r) => r.thread === thread?.id && !r.closed)
  const column = (thread?: Thread): IssueState => (thread && live(thread.state) ? (thread.pull ? "review" : "doing") : "todo")
  const tasks: Task[] = plan ? plan.pieces.map((piece) => {
    const thread = goal.team.find((t) => t.id === piece.thread)
    return { piece: thread ? { ...piece, title: thread.title } : piece, thread, asks: waits(thread), state: piece.state === "done" && !live(thread?.state) ? "done" : piece.state === "going" && !thread ? "doing" : column(thread) }
  }) : workers(goal).map((thread) => ({ thread, piece: { id: thread.id, title: thread.title, text: "", agent: thread.agent, runner: "", after: [] }, asks: waits(thread), state: thread.state === "done" || !thread.state ? "done" : column(thread) }))
  const failed = ({ piece, thread, state }: Task) => state === "todo" && (piece.state === "failed" || thread?.state === "failed")
  const held = ({ piece, thread, state }: Task) => piece.state === "waiting" ? "After " + [...new Set(plan!.pieces.filter((p) => piece.after.includes(p.id) && p.state !== "done").map((p) => agentOf(work, p.agent)?.name ?? "Someone"))].join(" and ")
    : state !== "todo" ? undefined : piece.reason ?? (thread?.state === "failed" ? "Couldn’t finish" : thread?.state === "stopped" ? "Stopped" : undefined)
  const who = ({ piece }: Task) => agentOf(work, piece.agent)?.name
  const pull = ({ thread }: Task) => thread?.pull && <span className="flex shrink-0 items-center gap-1 text-small text-muted-foreground tabular"><PullIcon pull={thread.pull} className="size-3" />{thread.pull.number}</span>
  const open = ({ thread }: Task) => thread && (() => route.go(agentPlace(goal, thread)))
  const anyway = ({ piece, thread }: Task) => plan && piece.state === "blocked" && !live(thread?.state) && <button className={cn(plain, "h-[24px] shrink-0")} disabled={going === piece.id || work.offline} onClick={() => { setGoing(piece.id); void run({ type: "plan.go", plan: plan.id, piece: piece.id }).finally(() => setGoing(undefined)) }}>Start anyway</button>
  const groups = columns.map((c) => ({ ...c, items: tasks.filter((t) => t.state === c.state) }))
  return (
    <>
      <div role="group" aria-label="Show as" className="flex h-7 shrink-0 items-center justify-end gap-0.5 px-3">{(["List", "Board"] as const).map((label) => <button key={label} aria-pressed={board === (label === "Board")} onClick={() => setBoard(label === "Board")} className="h-[24px] rounded-full px-2.5 text-small text-foreground/65 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 aria-pressed:bg-foreground/[0.09] aria-pressed:text-foreground">{label}</button>)}</div>
      {board ? <div className="flex min-h-0 flex-1 gap-1 overflow-x-auto px-2">{groups.map((g) => (
        <section key={g.label} aria-label={g.label} className="goal-lines min-w-24 flex-1">
          <h3 className="flex h-7 items-center gap-1.5 px-2 text-small font-medium whitespace-nowrap text-foreground/70">{g.label}<span className="font-normal text-foreground/50 tabular">{g.items.length}</span></h3>
          {g.items.map((t) => (
            <div key={t.piece.id} data-row={t.piece.id}>
              <button onClick={open(t)} disabled={!t.thread} className="block w-full px-2 py-2 text-left text-small outline-none enabled:hover:bg-foreground/[0.055] focus-visible:bg-foreground/[0.07]"><span className="line-clamp-2 text-pretty" title={t.piece.title}>{t.piece.title}</span><span className={cn("mt-1 flex items-center gap-1.5 text-muted-foreground", t.asks && "text-foreground")}><TaskMark state={t.state} asks={t.asks} failed={failed(t)} /><span className="min-w-0 flex-1 truncate">{who(t)}</span>{pull(t)}</span></button>
              {anyway(t) && <div className="px-2 pb-2">{anyway(t)}</div>}
            </div>
          ))}
        </section>
      ))}</div> : <Groups id={(t: Task) => t.piece.id} works={(t) => t.state === "doing" && !t.asks && !failed(t)} groups={groups}>
        {(t, order) => <Line order={order} id={t.piece.id}><Row mark={<TaskMark state={t.state} asks={t.asks} failed={failed(t)} still />} name={t.piece.title} dim={t.state === "done"} says={held(t)} onClick={open(t)} act={anyway(t)} end={<>{pull(t)}<span className="shrink-0 text-small text-muted-foreground">{who(t)}</span></>} /></Line>}
      </Groups>}
    </>
  )
}

const changed = (goal: Goal) => goal.team.filter((t) => t.pull || t.added || t.diff)
function Change({ thread, open, toggle, goal, route }: { thread: Thread; open: boolean; toggle: () => void; goal: Goal; route: Route }) {
  const here = useHere(open ? thread : undefined)
  const { pull } = thread, title = pull?.title ?? thread.title
  return (
    <div data-row={thread.id}>
      <div className="flex items-center">
        <button aria-expanded={open} onClick={toggle} className="flex h-[30px] min-w-0 flex-1 items-center gap-2.5 rounded-lg px-3 text-left text-body outline-none hover:bg-foreground/[0.055] focus-visible:ring-2 focus-visible:ring-ring/60">
          <ChevronRight className={cn("size-3 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")} />
          <span className="min-w-0 flex-1 truncate font-medium" title={title}>{title}</span>
          {thread.added !== undefined && <span className="shrink-0 text-small tabular"><span className="text-event-green">+{thread.added}</span> <span className="text-event-red">−{thread.removed ?? 0}</span></span>}
        </button>
        {pull ? <button onClick={() => route.go(agentPlace(goal, thread, "pull"))} className="flex h-[30px] w-[108px] shrink-0 items-center gap-1.5 rounded-lg px-2 text-small text-muted-foreground tabular outline-none hover:bg-foreground/[0.055] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60">#{pull.number} {pullState[pull.state]}{pull.state === "open" && pull.checks.length > 0 && <CheckMark state={checksState(pull)} className="size-3" />}</button> : <span className="w-[108px] shrink-0" />}
      </div>
      {open && <div className="px-3 pt-1 pb-3 text-body"><PaneBody thread={thread} here={here} pane="changes" /></div>}
    </div>
  )
}
function Changes({ goal, route }: { goal: Goal; route: Route }) {
  const [open, setOpen] = useState<string>()
  const list = changed(goal)
  if (!list.length) return <Empty>No changes yet</Empty>
  return <div className="goal-lines px-2 pt-1 pb-2">{list.map((t) => <Change key={t.id} thread={t} open={open === t.id} toggle={() => setOpen(open === t.id ? undefined : t.id)} goal={goal} route={route} />)}</div>
}

/** What one agent is doing, where the list was: its live work, and what it made. */
function Agent({ goal, thread, name, tab: asked, route }: { goal: Goal; thread: Thread; name: string; tab: Tab; route: Route }) {
  const work = useWork()
  const { source } = useStore()
  const stop = useStopThread()
  const entries = useEntries(thread.id)
  const here = useHere(thread)
  const solo = alone(goal), leads = thread === goal.lead
  const on = live(thread.state), asks = thread.state === "needs_you", busy = thread.state === "running" || thread.state === "queued"
  const tab = asked === "live" || hasPane(thread, here, asked) ? asked : "changes"
  const show = (next: Tab) => route.go(agentPlace(goal, thread, next))
  const { tokens, more } = spentOn([thread])
  const issue = work.issues.find((i) => i.id === thread.issue), from = work.threads.find((t) => t.id === thread.parent && !goal.team.includes(t))
  const link = "min-w-0 truncate rounded-sm outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring/60"
  const facts: ReactNode[] = [
    from && <button className={link} title={"Started from " + from.title} onClick={() => route.open(from)}>{from.title}</button>,
    issue && <button className={link} title={issue.title} onClick={() => route.go(issuePlace(issue))}>{issue.key || issue.title}</button>,
    thread.runner && <span className="shrink-0">{thread.runner}</span>, thread.branch && <span className="min-w-0 truncate" title={thread.branch}>{thread.branch}</span>,
    tokens > 0 && <span className="shrink-0" title={NOTE}>{short(tokens)}{more && "+"} tokens</span>,
  ].filter(Boolean)
  // Its own words are beside this when it is the one he talks to.
  const said = entries?.filter((e) => e.kind !== "request" && e.kind !== "team" && (!leads || e.kind === "steps"))
  const helpers = busy ? 0 : goal.team.filter((t) => t.parent === thread.id && live(t.state)).length
  const under = started(goal, thread.id).filter((t) => live(t.state)).length
  // Why it failed or stopped is said once, in the conversation.
  const now = thread.stopping ? "Stopping" : asks ? "Waiting for your answer" : thread.state === "failed" || (thread.state === "stopped" && !helpers) ? undefined : thread.step ?? (thread.state === "queued" ? "Waiting to start" : busy ? "Thinking" : helpers ? `Waiting for ${helpers} ${helpers === 1 ? "helper" : "helpers"}` : undefined)
  return (
    <>
      <header className={cn("flex h-9 shrink-0 items-center gap-2 pr-3", solo ? "pl-4" : "pl-2")}>
        {!solo && <button aria-label="All agents" title="All agents" onClick={() => route.go(goalPlace(goal))} className={cn(quiet, "w-7 shrink-0 justify-center px-0")}><ArrowLeft className="size-4" /></button>}
        <Mark state={asks ? "asks" : on || helpers ? "works" : thread.state === "failed" ? "failed" : "rests"} />
        <h2 className="max-w-1/2 shrink-0 truncate text-body font-semibold" title={name}>{name}</h2>
        <span className="min-w-0 flex-1 truncate text-body text-foreground/70" title={thread.title}>{name !== thread.title && !solo && thread.title}</span>
        <span className="goal-time"><Since from={(on && thread.started_at) || thread.at} /></span>
        {(on || under > 0) && !solo && <Stop count={under + Number(on)} all={false} ask={under ? `Stop ${on ? "it and " : ""}its ${under === 1 ? "helper" : under + " helpers"}?` : undefined} stopping={!work.offline && thread.stopping} stop={() => stop(thread.id)} />}
        {!leads && <ThreadMenu thread={thread} up={goalPlace(goal)} route={route} />}
      </header>
      <div className="shrink-0 px-2"><Tabs label={name} on={tab} pick={show} tabs={[{ tab: "live" as Tab, label: "Work" }, ...panes.filter((p) => hasPane(thread, here, p.pane)).map((p) => ({ tab: p.pane as Tab, label: p.label }))]} /></div>
      {tab === "live" ? (
        <Follow label={name + "’s work"} stamp={(entries?.length ?? 0) + (entries?.at(-1)?.id ?? "") + (now ?? "") + JSON.stringify(entries?.at(-1) ?? "").length} earlier={leads ? undefined : source.earlier?.(thread.id)} className="px-4 py-3">
          <div className="space-y-2">
            {facts.length > 0 && <p className="flex min-w-0 gap-1.5 pb-1 text-small text-foreground/60 tabular">{facts.map((fact, i) => <span key={i} className="contents">{i > 0 && <span>·</span>}{fact}</span>)}</p>}
            {!said ? <Skeleton className="h-14" /> : said.map((e) => <Words key={e.id} entry={e} open />)}
            {now ? <p role="status" className="flex items-center gap-2 text-body"><Mark state={asks ? "asks" : on || helpers ? "works" : "rests"} /><span className="min-w-0 truncate" title={now}>{now}</span></p> : said && !said.length && <p className="text-body text-muted-foreground">Nothing has run yet</p>}
            {said && !leads && <GoOn thread={thread} />}
          </div>
        </Follow>
      ) : <div role="tabpanel" className="min-h-0 flex-1 overflow-auto px-4 py-3 text-body"><PaneBody thread={thread} here={here} pane={tab} asked /></div>}
      {(here || !leads) && <div className="shrink-0 px-4 pb-4">
        {here && <NextStep key={here.task} client={here.client} threadId={here.task} pane={tab === "live" ? undefined : names[tab]} show={(next) => show(tab === paneOf[next] ? "live" : paneOf[next])} />}
        {!leads && <Ask key={thread.id} place={"thread:" + thread.id} thread={thread.id} placeholder={(on ? "Message " : "Reply to ") + (agentOf(work, thread.agent)?.name ?? "Remy")} />}
      </div>}
    </>
  )
}

type Team = "agents" | "tasks" | "changes"
export function Work({ goal, agent, tab: pane = "live", route }: { goal: Goal; agent?: Thread; tab?: Tab; route: Route }) {
  const work = useWork()
  const store = useStore()
  const rows = agentRows(work, goal)
  const draft = goal.plan && goal.plan.state !== "started" && goal.plan.state !== "done"
  const [asked, setTab] = useState<Team>()
  const tab = asked ?? "agents"
  const { tokens, more } = spentOn(goal.team)
  const { id } = goal
  const open = useCallback((agent?: string) => {
    if (!agent) return setTab("tasks")
    const now = goalsOf(store.read()).find((g) => g.id === id), one = now?.team.find((t) => t.id === agent)
    if (now && one) route.go(agentPlace(now, one))
  }, [id, route, store])
  const side = "flex min-h-0 min-w-0 flex-1 flex-col"
  const box = useRef<HTMLElement>(null)
  /** The line he pressed, which has the keyboard again when he comes back to the list. */
  const pressed = useRef<string>(undefined)
  const opened = agent?.id
  useEffect(() => {
    if (!pressed.current || document.activeElement !== document.body) return
    box.current?.querySelector<HTMLElement>(opened ? "[aria-label='All agents']" : `[data-row="${CSS.escape(pressed.current)}"] button`)?.focus()
    if (!opened) pressed.current = undefined
  }, [opened])
  if (agent) {
    const name = agentOf(work, agent.agent)?.name ?? "Someone"
    return <aside ref={box} aria-label={name} className={side}><Agent key={agent.id} goal={goal} thread={agent} name={name} tab={pane} route={route} /></aside>
  }
  if (draft) return <aside aria-label="Plan" className={side}><PlanDraft plan={goal.plan!} removed={() => route.go({ area: "code" })} /></aside>
  return (
    <aside ref={box} aria-label="Team" className={side} onClickCapture={(e) => { pressed.current = (e.target as Element).closest<HTMLElement>("[data-row]")?.dataset.row }}>
      <header className="flex h-9 shrink-0 items-center gap-2 pr-5 pl-2">
        <Tabs label="Team" on={tab} pick={setTab} tabs={[{ tab: "agents", label: "Agents", count: rows.length }, { tab: "tasks", label: "Tasks", held: goal.plan?.pieces.some((p) => p.state === "blocked" && !live(goal.team.find((t) => t.id === p.thread)?.state)), count: goal.plan?.pieces.length ?? workers(goal).length }, { tab: "changes", label: "Changes", count: changed(goal).length }]} />
        <p className="ml-auto flex shrink-0 items-center gap-1.5 text-small whitespace-nowrap text-foreground/65 tabular [&_*]:text-inherit">{tokens > 0 && <span title={NOTE}>{short(tokens)}{more && "+"} tokens</span>}{goal.since && <>{tokens > 0 && <span>·</span>}<Since from={goal.since} /></>}</p>
      </header>
      <div role="tabpanel" className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        {tab === "agents" ? (rows.length ? <Agents rows={rows} open={open} /> : <Empty>No agents yet</Empty>) : tab === "tasks" ? <Tasks goal={goal} route={route} /> : <Changes goal={goal} route={route} />}
      </div>
    </aside>
  )
}
