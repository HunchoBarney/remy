import { Fragment, memo, useCallback, useState, type ReactElement, type ReactNode } from "react"
import { ChevronRight } from "lucide-react"
import { AnimatePresence } from "@/components/in-place"
import { MovingRow } from "@/components/moving-row"
import { cn } from "@/lib/utils"
import { checksState, live, type IssueState, type PlanPiece, type Pull, type Thread } from "@/work/model"
import { useRun, useStore, useWork } from "@/work/store"
import { agentOf, BotFace, Since } from "../../bits"
import { CheckMark, hasPane, PaneBody, panes, PullIcon, pullState } from "../../pane"
import { issuePlace, type Route } from "../../route"
import { useHere } from "../here"
import { PlanDraft } from "../plan"
import { Usage } from "./usage"
import { Heading, Mark, Now, plain, Row, Tabs, TaskMark } from "./bits"
import { agentPlace, agentRows, goalsOf, started, workers, type AgentRow, type Goal, type Tab } from "./goals"

const Empty = ({ children }: { children: string }) => <p className="px-4 py-3 text-body text-muted-foreground">{children}</p>

/** A line that glides when `order` changes. */
const Line = ({ order, id, children }: { order: string; id?: string; children: ReactNode }) => <MovingRow as="li" layout="position" layoutDependency={order} data-row={id}>{children}</MovingRow>
const Head = memo(function Head({ order, label, count }: { order: string; label: string; count: number }) {
  return <Line order={order}><Heading count={count}>{label}</Heading></Line>
})
/** Lines under their headings, which glide when one moves to another heading. Each is a `Line` that is kept while it says the same, so one that changes doesn’t redraw the rest. */
function Groups<T>({ groups, id, children }: { groups: { label: string; items: T[] }[]; id: (item: T) => string; children: (item: T, order: string) => ReactElement }) {
  const order = groups.flatMap((g) => [g.label, ...g.items.map(id)]).join()
  return (
    <ul className="goal-lines px-2 pb-2">
      <AnimatePresence initial={false} presenceAffectsLayout={false}>
        {groups.filter((g) => g.items.length).flatMap((g) => [<Head key={"h:" + g.label} order={order} label={g.label} count={g.items.length} />, ...g.items.map((item) => <Fragment key={id(item)}>{children(item, order)}</Fragment>)])}
      </AnimatePresence>
    </ul>
  )
}

type LineProps = Omit<AgentRow, "thread" | "group"> & { order: string; thread?: string; added?: number; removed?: number; pull?: Pull; open: (thread?: string) => void }
/** Who it is and what it is for, then what it is doing and what it made. */
const AgentLine = memo(function AgentLine({ order, id, thread, name, task, bot, look, says, since, depth, added, removed, pull, open }: LineProps) {
  const act = thread || look === "failed" ? () => open(thread) : undefined
  const second = Boolean(bot || says || pull || added !== undefined)
  return (
    <Line order={order} id={id}>
      <button onClick={act} disabled={!act} style={{ paddingLeft: 12 + Math.min(depth, 3) * 18 }} className="flex w-full items-start gap-2.5 rounded-lg py-1.5 pr-3 text-left text-body outline-none transition-colors enabled:hover:bg-foreground/[0.055] focus-visible:ring-2 focus-visible:ring-ring/60">
        <span className="flex h-5 shrink-0 items-center"><Mark state={look} /></span>
        <span className="min-w-0 flex-1">
          <span className="flex h-5 items-center gap-2">
            <span className={cn("min-w-0 truncate", task ? "max-w-1/2 shrink-0" : "flex-1", look === "rests" ? "text-foreground/70" : "font-medium")} title={name}>{name}</span>
            {task && <span className="min-w-0 flex-1 truncate text-foreground/65" title={task}>{task}</span>}
            {since !== undefined && <span className="goal-time shrink-0"><Since from={since} /></span>}
          </span>
          {second && <span className="flex h-[18px] items-center gap-1.5 text-small text-foreground/60">
            {bot && <span title={bot.name} className="flex min-w-0 max-w-1/2 items-center gap-1"><BotFace agent={bot} size={13} /><span className="truncate">{bot.name}</span></span>}
            {bot && says && <span>·</span>}
            <Now className={look === "asks" ? "text-foreground" : undefined}>{says}</Now>
            {added !== undefined && <span className="shrink-0 tabular"><span className="text-event-green">+{added}</span> <span className="text-event-red">−{removed ?? 0}</span></span>}
            {pull && <span className="flex shrink-0 items-center gap-0.5 tabular"><PullIcon pull={pull} className="size-3" />{pull.number}</span>}
          </span>}
        </span>
      </button>
    </Line>
  )
})
function Agents({ rows, open }: { rows: AgentRow[]; open: (thread?: string) => void }) {
  const of = (group: AgentRow["group"]) => rows.filter((r) => r.group === group)
  return (
    <Groups id={(r: AgentRow) => r.id} groups={[{ label: "Waiting on you", items: of("asks") }, { label: "Working", items: of("works") }, { label: "Idle", items: of("rests") }]}>
      {({ thread, group: _, ...row }, order) => <AgentLine {...row} {...{ order, open }} thread={thread?.id} added={thread?.added} removed={thread?.removed} pull={thread?.pull} />}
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
  const held = ({ piece, thread, state }: Task) => piece.state === "waiting" ? "After " + tasks.filter((t) => piece.after.includes(t.piece.id) && t.piece.state !== "done").map((t) => t.piece.title).join(" and ")
    : state === "done" ? thread?.verification ?? (thread?.diff?.unavailable ? thread.diff.title : undefined)
    : state !== "todo" ? undefined : piece.reason ?? (thread?.state === "failed" ? "Couldn’t finish" : thread?.state === "stopped" ? "Stopped" : undefined)
  const who = ({ piece }: Task) => agentOf(work, piece.agent)?.name
  const pull = ({ thread }: Task) => thread?.pull && <span className="flex shrink-0 items-center gap-1 text-small text-muted-foreground tabular"><PullIcon pull={thread.pull} className="size-3" />{thread.pull.number}</span>
  const open = ({ thread }: Task) => thread && (() => route.go(agentPlace(goal, thread)))
  const anyway = ({ piece, thread }: Task) => plan && piece.state === "blocked" && !live(thread?.state) && <button className={cn(plain, "h-[24px] shrink-0")} disabled={going === piece.id || work.offline || (work.subscription && !work.subscription.macs.includes(piece.runner))} onClick={() => { setGoing(piece.id); void run({ type: "plan.go", plan: plan.id, piece: piece.id }).finally(() => setGoing(undefined)) }}>Start anyway</button>
  const groups = columns.map((c) => ({ ...c, items: tasks.filter((t) => t.state === c.state) }))
  return (
    <>
      <div role="group" aria-label="Show as" className="flex h-7 shrink-0 items-center justify-end gap-0.5 px-3">{(["List", "Board"] as const).map((label) => <button key={label} aria-pressed={board === (label === "Board")} onClick={() => setBoard(label === "Board")} className="h-[24px] rounded-full px-2.5 text-small text-foreground/65 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 aria-pressed:bg-foreground/[0.09] aria-pressed:text-foreground">{label}</button>)}</div>
      {board ? <div className="flex min-h-0 flex-1 gap-1 overflow-x-auto px-2">{groups.map((g) => (
        <section key={g.label} aria-label={g.label} className="goal-lines min-w-24 flex-1">
          <h3 className="flex h-7 items-center gap-1.5 px-2 text-small font-medium whitespace-nowrap text-foreground/70">{g.label}<span className="font-normal text-foreground/50 tabular">{g.items.length}</span></h3>
          {g.items.map((t) => (
            <div key={t.piece.id} data-row={t.piece.id}>
              <button onClick={open(t)} disabled={!t.thread} className="block w-full px-2 py-2 text-left text-small outline-none enabled:hover:bg-foreground/[0.055] focus-visible:bg-foreground/[0.07]"><span className="line-clamp-2 text-pretty" title={t.piece.title}>{t.piece.title}</span><span className={cn("mt-1 flex items-center gap-1.5 text-muted-foreground", t.asks && "text-foreground")}><TaskMark state={t.state} asks={t.asks} failed={failed(t)} /><span className="min-w-0 flex-1 truncate">{who(t)}</span>{pull(t)}</span>{t.state === "done" && held(t) && <span className="mt-1 block line-clamp-2 text-muted-foreground" title={held(t)}>{held(t)}</span>}</button>
              {anyway(t) && <div className="px-2 pb-2">{anyway(t)}</div>}
            </div>
          ))}
        </section>
      ))}</div> : <Groups id={(t: Task) => t.piece.id} groups={groups}>
        {(t, order) => <Line order={order} id={t.piece.id}><Row mark={<TaskMark state={t.state} asks={t.asks} failed={failed(t)} />} name={t.piece.title} dim={t.state === "done"} says={held(t)} onClick={open(t)} act={anyway(t)} end={<>{pull(t)}<span className="shrink-0 text-small text-muted-foreground">{who(t)}</span></>} /></Line>}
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

/** What one agent has to show, beside its conversation: where it works, its helpers, and what it made. */
function Agent({ goal, thread, tab: asked, route }: { goal: Goal; thread: Thread; tab: Tab; route: Route }) {
  const work = useWork()
  const here = useHere(thread)
  const mine = started(goal, thread.id), solo = thread === goal.lead ? [] : mine
  const rows = agentRows(work, goal).filter((r) => solo.some((t) => t.id === r.thread?.id))
  const tab = asked !== "live" && hasPane(thread, here, asked) ? asked : asked === "live" && rows.length ? "live" : "changes"
  const issue = work.issues.find((i) => i.id === thread.issue), from = work.threads.find((t) => t.id === thread.parent && !goal.team.includes(t))
  const link = "min-w-0 truncate rounded-sm outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring/60"
  const facts: ReactNode[] = [
    from && <button className={link} title={"Started from " + from.title} onClick={() => route.open(from)}>{from.title}</button>,
    issue && <button className={link} title={issue.title} onClick={() => route.go(issuePlace(issue))}>{issue.key || issue.title}</button>,
  ].filter(Boolean)
  const open = (id?: string) => { const one = goal.team.find((t) => t.id === id); if (one) route.go(agentPlace(goal, one)) }
  return (
    <>
      <div className="flex h-9 shrink-0 items-center pr-3 pl-2"><Tabs label="Details" on={tab} pick={(next) => route.go(agentPlace(goal, thread, next))} tabs={[...(rows.length ? [{ tab: "live" as Tab, label: "Helpers", count: rows.length }] : []), ...panes.filter((p) => hasPane(thread, here, p.pane)).map((p) => ({ tab: p.pane as Tab, label: p.label }))]} /></div>
      {facts.length > 0 && <p className="flex min-w-0 shrink-0 gap-1.5 px-4 pt-1 text-small text-foreground/60 tabular">{facts.map((fact, i) => <span key={i} className="contents">{i > 0 && <span>·</span>}{fact}</span>)}</p>}
      {thread.verification && <p role="status" className="shrink-0 px-4 pt-1 text-small wrap-anywhere text-muted-foreground">{thread.verification}</p>}
      <div role="tabpanel" className={cn("min-h-0 flex-1 overflow-auto text-body", tab !== "live" && "px-4 py-3")}>{tab === "live" ? <Agents rows={rows} open={open} /> : <PaneBody thread={thread} here={here} pane={tab} asked />}</div>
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
  const { id } = goal
  const open = useCallback((agent?: string) => {
    if (!agent) return setTab("tasks")
    const now = goalsOf(store.read()).find((g) => g.id === id), one = now?.team.find((t) => t.id === agent)
    if (now && one) route.go(agentPlace(now, one))
  }, [id, route, store])
  const side = "flex min-h-0 min-w-0 flex-1 flex-col"
  if (agent) return <aside aria-label={agentOf(work, agent.agent)?.name ?? "Someone"} className={side}><Agent key={agent.id} goal={goal} thread={agent} tab={pane} route={route} /></aside>
  if (draft) return <aside data-clear aria-label="Plan" className={side}><PlanDraft plan={goal.plan!} removed={() => route.go({ area: "code" })} /></aside>
  return (
    <aside aria-label="Team" className={side}>
      <header className="flex h-9 shrink-0 items-center gap-2 pr-5 pl-2">
        <Tabs label="Team" on={tab} pick={setTab} tabs={[{ tab: "agents", label: "Agents", count: rows.length }, { tab: "tasks", label: "Tasks", held: goal.plan?.pieces.some((p) => p.state === "blocked" && !live(goal.team.find((t) => t.id === p.thread)?.state)), count: goal.plan?.pieces.length ?? workers(goal).length }, { tab: "changes", label: "Changes", count: changed(goal).length }]} />
        <div className="ml-auto flex shrink-0 items-center gap-1.5 text-small whitespace-nowrap text-foreground/65 tabular">
          <Usage threads={goal.team} plan={goal.plan} />
          {goal.since && <span className="goal-time"><Since from={goal.since} /></span>}
        </div>
      </header>
      <div role="tabpanel" className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        {tab === "agents" ? (rows.length ? <Agents rows={rows} open={open} /> : <Empty>No agents yet</Empty>) : tab === "tasks" ? <Tasks goal={goal} route={route} /> : <Changes goal={goal} route={route} />}
      </div>
    </aside>
  )
}
