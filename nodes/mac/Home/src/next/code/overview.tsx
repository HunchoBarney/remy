import { ArrowRight, Folder, FolderPlus, Layers, ListTree, MessagesSquare, Plus, X } from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { ago } from "@/lib/format"
import { room } from "@/lib/room"
import { cn } from "@/lib/utils"
import { blocked, checksState, live, type Thread } from "@/work/model"
import { useRun, useWork } from "@/work/store"
import { Ask, taker } from "../ask"
import { agentOf, Face, IssueGlyph, stateWords, Priority, useMinute } from "../bits"
import { projectChoice } from "../nav"
import { CheckMark, PullIcon, WorkPane, type Pane } from "../pane"
import { RequestCard } from "../request"
import { addDevice, threadPlace, useAreaPlace, type Route } from "../route"
import { Repositories } from "./repos"
import { useMessageTarget, useProject } from "./side"
import { Agents, family, Results, Usage, type Controls, type Inspect } from "./agents"
import { useHere } from "./here"
import { PlanBoard, PlanDraft, PlanGoal, useGoal, usePlans } from "./plan"
import { canTellSeveral, TellSeveral, ToldSeveral, useSeveral } from "./several"
import { useWords } from "@/hooks/use-words"

const wide = room(916)

export function Panel({ title, action, children, className }: { title: string; action?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section aria-label={title} className={className}>
      <div className="mb-1.5 flex min-h-6 flex-wrap items-center justify-between gap-x-2 px-1"><h3 className="text-small font-semibold">{title}</h3>{action}</div>
      {children}
    </section>
  )
}
export const Sheet = ({ children }: { children: ReactNode }) => <div className="overflow-hidden rounded-card border bg-card/90 [&>*+*]:border-t">{children}</div>

function NewProject({ cancel: close }: { cancel?: () => void }) {
  const work = useWork()
  const run = useRun()
  const [{ name, key } = { name: "" }, setTyped] = useWords<{ name: string; key?: string }>("new project")
  const [saving, setSaving] = useState(false)
  const cancel = close && (() => { setTyped(undefined); close() })
  const create = async () => {
    if (!name.trim() || saving || work.offline) return
    setSaving(true)
    const press = key ?? crypto.randomUUID()
    setTyped({ name, key: press })
    const answer = await run({ type: "project.create", name: name.trim(), key: press })
    setSaving(false)
    if (answer?.id) {
      setTyped(undefined)
      projectChoice.set(answer.id)
      close?.()
    }
  }
  return (
    <form className="flex flex-wrap items-center gap-2 rounded-2xl border bg-card p-2 pl-4 shadow-sm" onSubmit={(e) => { e.preventDefault(); void create() }}>
      <FolderPlus className="size-4 text-muted-foreground" />
      <input autoFocus aria-label="Project name" placeholder="Project name" maxLength={80} disabled={saving} value={name} onChange={(e) => setTyped(e.target.value ? { name: e.target.value } : undefined)} onKeyDown={(e) => { if (e.key === "Escape" && !saving) cancel?.() }} className="min-w-24 flex-1 bg-transparent py-1 text-body outline-none" />
      {cancel && <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={cancel}>Cancel</Button>}
      <Button size="sm" disabled={saving || work.offline || !name.trim()}>{saving ? "Creating…" : "Create project"}</Button>
    </form>
  )
}

function Projects() {
  const work = useWork()
  const project = useProject()
  const [adding, setAdding] = useState(false)
  const selectedTab = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    selectedTab.current?.scrollIntoView({ block: "nearest", inline: "nearest" })
  }, [project?.id, adding])
  if (adding) return <NewProject cancel={() => setAdding(false)} />
  return (
    <div className="flex items-start gap-3">
      <nav aria-label="Projects" className="flex max-h-24 min-w-0 flex-1 flex-wrap items-center gap-1 overflow-y-auto py-1">
        {[{ id: "", name: "All projects" }, ...work.projects].map((p) => {
          const selected = (project?.id ?? "") === p.id
          const busy = p.id && work.threads.some((t) => t.project === p.id && live(t.state))
          return (
            <button key={p.id} ref={selected ? selectedTab : undefined} aria-current={selected || undefined} className={cn("flex h-9 max-w-[min(100%,224px)] shrink-0 items-center gap-2 rounded-xl border px-3 text-body font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset", selected ? "bg-card shadow-xs" : "border-transparent text-muted-foreground hover:bg-muted/70")} onClick={() => projectChoice.set(p.id)}>
              {p.id ? <Folder className="size-4 shrink-0 fill-current/15" /> : <Layers className="size-4" />}
              <span className="truncate">{p.name}</span>
              {busy && <span className="size-1.5 shrink-0 rounded-full bg-blue-500" />}
            </button>
          )
        })}
      </nav>
      <Button size="sm" className="mt-2.5 rounded-full" onClick={() => setAdding(true)} disabled={work.offline}><Plus />New project</Button>
    </div>
  )
}

function Outcomes({ threads, inspect, route }: { threads: Thread[]; inspect: Inspect; route: Route }) {
  const work = useWork()
  const now = useMinute()
  const [changes, setChanges] = useState(false)
  const [limit, setLimit] = useState(5)
  const { team } = family(threads)
  const shown = threads.filter((t) => changes ? t.diff || t.added !== undefined || t.pull : !live(t.state)).sort((a, b) => b.at - a.at)
  return (
    <Panel title={changes ? "Latest changes" : "Outcomes"} action={<Button size="xs" variant="ghost" onClick={() => { setChanges(!changes); setLimit(5) }}>{changes ? "Outcomes" : "Changes"} <ArrowRight /></Button>}>
      {shown.length ? <Sheet>{shown.slice(0, limit).map((t) => (
        <div key={t.id} className="flex flex-wrap items-center gap-x-2 px-3 py-2">
          <button className="flex min-w-[min(100%,210px)] flex-1 items-center gap-2 rounded-md text-left outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring" onClick={() => route.open(t)}>
            <Face agent={agentOf(work, t.agent)} size={23} />
            <span className="min-w-0">
              <span className="block truncate text-body font-medium">{t.result ?? t.title}</span>
              <span className="block truncate text-small text-muted-foreground">
                <span className={cn(t.state === "failed" && "text-destructive", t.state === "done" && "text-event-green")}>{t.state ? stateWords[t.state] : "Idle"}</span>
                {t.step && ` · ${t.step}`} · {ago(t.at, now)}{t.diff && ` · ${t.diff.title}`}
              </span>
            </span>
          </button>
          <Usage threads={[t]} />
          <Results thread={t} inspect={inspect} />
          {team(t).length > 0 && <span className="w-full pl-[31px]"><Usage threads={[t, ...team(t)]} of="shown" name="With helpers" /></span>}
        </div>
      ))}</Sheet> : <p className="px-1 text-body text-muted-foreground">{changes ? "No changes yet" : "Nothing finished yet"}</p>}
      {shown.length > limit && <Button className="mt-1" size="xs" variant="ghost" onClick={() => setLimit(limit + 10)}>Show more</Button>}
    </Panel>
  )
}

export function CodeOverview({ route, native }: { route: Route; native: boolean }) {
  const work = useWork()
  const project = useProject()
  const place = useAreaPlace(route, "code")
  const [pane, setPane] = useState<Pane>()
  const threads = work.threads.filter((t) => t.project && (!project || t.project === project.id))
  const target = project ?? work.projects[0]
  const waiting = work.requests.filter((r) => threads.some((t) => t.id === r.thread))
  const recipient = useMessageTarget(place)
  const several = useSeveral(project?.id ?? "")
  const goal = useGoal(project?.id ?? "")
  const { started: plans, drafts, rest } = usePlans(threads, project?.id)
  const placeOf = (id: string) => !project && work.projects.length > 1 ? work.projects.find((p) => p.id === id)?.name : undefined
  const told = work.told?.find((t) => t.id === several.told)
  const looking = place.page === "changes" || place.page === "pull" ? work.threads.find((t) => t.id === place.id) : undefined
  const here = useHere(looking)
  const inspect: Inspect = useCallback((t, page) => { setPane(undefined); route.go({ area: "code", page, id: t.id }) }, [route])
  const picking = several.on ? several : undefined
  const controls: Controls = useMemo(() => ({ inspect, route, message: (t) => route.go({ area: "code", page: "message", id: t.id }), picking }), [inspect, route, picking])
  const decisions = useRef<HTMLDivElement>(null)
  const start = useRef<HTMLDivElement>(null)
  const started = (thread: Pick<Thread, "id" | "project">) => {
    if (!thread.project) return route.go(threadPlace(thread))
    if (project && thread.project !== project.id) projectChoice.set(thread.project)
    start.current?.scrollIntoView({ block: "start" })
  }
  const local = native && <Button size="sm" variant="ghost" onClick={() => route.go({ area: "code", page: "local" })}>On this Mac <ArrowRight /></Button>
  if (work.loading) return null
  if (!target && !threads.length) return (
    <div className="flex h-full flex-col items-center justify-center gap-5 px-5 pb-14">
      <Face agent={agentOf(work, "remy")} size={54} />
      <h2 className="text-2xl font-semibold tracking-tight">New project</h2>
      <div className="w-full max-w-[460px]"><NewProject /></div>
      {local}
    </div>
  )
  const roaming = rest.some((t) => live(t.state)), active = roaming || plans.length > 0
  const showing = looking && (place.page === "changes" || place.page === "pull") && place.page
  return (
    <>
    {showing && <WorkPane key={looking.id} thread={looking} here={here} pane={pane ?? showing} show={setPane} close={() => route.go({ area: "code" })} />}
    <div hidden={!!showing} ref={wide} className="group/wide h-full overflow-y-auto px-4 pb-10 group-data-[room~=740]/view:px-6">
      <div className="mx-auto max-w-[1280px]">
        <Projects />
        <div className="mt-4 grid items-start gap-5 group-data-[room~=916]/wide:grid-cols-[minmax(0,1fr)_minmax(324px,32%)]">
          <div ref={start} className="min-w-0 space-y-5 scroll-mt-16">
            <Panel title={active ? "Agents" : "New task"} action={(threads.length > 0 || goal.offered) && <div className="flex flex-wrap items-center gap-2">
              {waiting.length > 0 && <Button size="xs" variant="pill" className="group-data-[room~=916]/wide:hidden" onClick={() => decisions.current?.scrollIntoView({ block: "start" })}>{waiting.length} to answer</Button>}
              {!several.on && canTellSeveral(work, threads) && <Button size="xs" variant="pill" onClick={() => { several.start(); route.go({ area: "code" }) }}><MessagesSquare />Message several</Button>}
              {goal.offered && !goal.on && !several.on && <Button size="xs" variant="pill" onClick={() => { goal.start(); route.go({ area: "code" }) }}><ListTree />Plan a goal</Button>}
              <Usage threads={threads} of="shown" />
            </div>}>
              {plans.length > 0 && <div className="mb-3 space-y-3">{plans.map((p) => <PlanBoard key={p.id} plan={p} route={route} inspect={inspect} picking={picking} name={placeOf(p.project)} />)}</div>}
              {roaming && <Agents threads={rest} all={!project && work.projects.length > 1} controls={controls} />}
              {told && <div className="mt-3"><ToldSeveral told={told} route={route} close={several.close} /></div>}
              {drafts.length > 0 && <div className="mt-3 space-y-3 first:mt-0">{drafts.map((p, i) => <PlanDraft key={p.id} plan={p} open={!i} name={placeOf(p.project)} onStarted={() => start.current?.scrollIntoView({ block: "start" })} />)}</div>}
              <div className={active || drafts.length > 0 || goal.on ? "mt-3 first:mt-0" : "agent-map rounded-[22px] border px-5 py-8"}>
                {!active && !recipient && !several.on && !goal.on && !drafts.length && <div className="mb-7 flex flex-wrap items-center justify-center gap-5">
                  {work.agents.filter((a) => a.id === "remy" || a.project === target?.id).map((a) => (
                    <button key={a.id} onClick={() => route.go({ area: "bots", id: a.id })} className="flex max-w-40 flex-col items-center gap-2 rounded-lg text-body font-semibold outline-none transition-transform hover:-translate-y-0.5 focus-visible:ring-2 focus-visible:ring-ring">
                      <Face agent={a} size={46} /><span className="max-w-full truncate">{a.name}</span>
                    </button>
                  ))}
                  <button className="flex flex-col items-center gap-2 rounded-lg text-body text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring" onClick={() => route.go({ area: "bots", page: "new" })}>
                    <span className="grid size-[46px] place-items-center rounded-full border border-dashed border-current/40 bg-card"><Plus className="size-5" /></span>New bot
                  </button>
                </div>}
                {several.on ? <TellSeveral several={several} /> : recipient ? <>
                  <div className="mb-1 flex items-center gap-2 px-2 text-small font-medium"><Face agent={agentOf(work, recipient.agent)} /><span className="truncate">{agentOf(work, recipient.agent)?.name} · {recipient.title}</span><Button variant="ghost" className="ml-auto" size="icon-xs" aria-label="New task" onClick={() => route.go({ area: "code" })}><X /></Button></div>
                  <Ask key={recipient.id} place={"thread:" + recipient.id} thread={recipient.id} autoFocus placeholder={(live(recipient.state) ? "Message " : "Continue with ") + agentOf(work, recipient.agent)?.name} />
                </> : goal.on && target ? <PlanGoal goal={goal} project={target.id} /> : target && <Ask key={target.id} place={"code:" + target.id} project={target.id} autoFocus={!active} placeholder="What should we work on?" onStarted={started} onAddDevice={() => route.go(addDevice)} />}
              </div>
            </Panel>
            {threads.length > 0 && <Outcomes key={project?.id} route={route} threads={rest} inspect={inspect} />}
          </div>
          <div ref={decisions} className="min-w-0 space-y-6">
            {waiting.length > 0 && <Panel title="Needs you"><div className="space-y-2">{waiting.map((r) => <RequestCard key={r.id} request={r} route={route} />)}</div></Panel>}
            <Next route={route} />
            {target && (project || work.projects.length === 1) && <Repositories key={target.id} project={target} />}
            {local}
          </div>
        </div>
      </div>
    </div>
    </>
  )
}

function Next({ route }: { route: Route }) {
  const work = useWork()
  const run = useRun()
  const project = useProject()
  const here = (p?: string) => Boolean(p) && (!project || p === project.id)
  const next = work.issues.filter((i) => here(i.project) && i.state === "todo" && !i.threads.some((id) => live(work.threads.find((t) => t.id === id)?.state))).sort((a, b) => b.priority - a.priority).slice(0, 6)
  return (
    <Panel title="Up next" action={<Button size="xs" variant="ghost" className="text-muted-foreground" onClick={() => route.go({ area: "code", page: "issues" })}>Issues <ArrowRight /></Button>}>
      {next.length ? <Sheet>{next.map((i) => {
        const bot = agentOf(work, i.assignee) ?? taker(work, i.project)
        const held = blocked(work, i)
        return (
          <div key={i.id} className="flex h-10 items-center gap-2.5 px-3 transition-colors hover:bg-muted/60">
            <Priority level={i.priority} /><IssueGlyph state={i.state} />
            <button className="min-w-0 flex-1 truncate rounded text-left text-body outline-none focus-visible:ring-2 focus-visible:ring-ring/50" onClick={() => route.go({ area: "code", page: "issues", id: i.id })}>{i.title}</button>
            {held ? <span className="text-small text-muted-foreground">Blocked</span> : bot && <Button size="xs" variant="pill" className="rounded-full pl-1" onClick={() => void run({ type: "issue.update", issue: i.id, patch: { assignee: bot.id, state: "doing" } })}><Face agent={bot} size={15} /> Start</Button>}
          </div>
        )
      })}</Sheet> : <p className="px-1 text-body text-muted-foreground">No issues waiting</p>}
    </Panel>
  )
}

export function Pulls({ route }: { route: Route }) {
  const work = useWork()
  const now = useMinute()
  const project = useProject()
  const threads = work.threads.filter((t) => t.pull && t.project && (!project || t.project === project.id)).sort((a, b) => Number(b.pull!.state === "open") - Number(a.pull!.state === "open") || b.at - a.at)
  return (
    <div className="h-full overflow-y-auto px-4 pb-8">
      {threads.map((t) => {
        const pull = t.pull!, state = checksState(pull)
        return (
          <button key={t.id} onClick={() => route.go(threadPlace(t))} className="flex w-full items-center gap-3 rounded-row px-3 py-2.5 text-left outline-none hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring/50">
            <PullIcon pull={pull} className="size-4" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-body font-medium">{pull.title}</span>
              <span className="block truncate text-small text-muted-foreground">{work.projects.find((p) => p.id === t.project)?.name}#{pull.number} · {agentOf(work, t.agent)?.name} · {t.branch}</span>
            </span>
            {pull.comments?.length ? <span className="text-small text-muted-foreground">{pull.comments.length} to answer</span> : null}
            {t.added !== undefined && <span className="text-small tabular"><span className="text-event-green">+{t.added}</span> <span className="text-event-red">−{t.removed}</span></span>}
            <span className="flex w-24 items-center gap-1.5 text-small text-muted-foreground">{pull.state === "merged" ? "Merged" : !pull.checks.length ? "No checks" : <><CheckMark state={state} /> {pull.checks.filter((c) => c.state === "pass").length} of {pull.checks.length}</>}</span>
            <span className="w-20 text-right text-small whitespace-nowrap text-faint tabular">{ago(t.at, now)}</span>
          </button>
        )
      })}
      {!threads.length && <p className="px-3 py-2 text-body text-muted-foreground">No pull requests</p>}
    </div>
  )
}
