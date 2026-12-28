import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react"
import { FolderGit2 } from "lucide-react"
import { Group, Row } from "@/components/row"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Skeleton } from "@/components/ui/skeleton"
import { useWords } from "@/hooks/use-words"
import type { Project, Thread } from "@/work/model"
import { useStore, useWork } from "@/work/store"
import { Ask, useBoxFiles, useBoxWords } from "../../ask"
import { ConnectPlan } from "../../subscription"
import { projectChoice } from "../../nav"
import { addDevice, useAreaPlace, type Route } from "../../route"
import { TeamPlan, teamMacs } from "../plan"
import { NewProject } from "../project"
import { Repositories } from "../repos"
import { useHere } from "../here"
import { Since } from "../../bits"
import { Mark, Now } from "./bits"
import { agentPlace, agentRows, alone, goalPlace, goalsOf, drafted, made, openAt, sideOpen, type Goal, type Tab } from "./goals"
import { AgentTalk } from "./agent"
import { ArchivedConversation } from "./archived"
import { Talk } from "./talk"
import { Work } from "./work"
import { Details, workspaceRoom } from "./panes"

/** Create: a new goal, or one goal with the talk about it and the team at work. */
export function Create({ route }: { route: Route }) {
  const work = useWork()
  const { source, subscribe } = useStore()
  const generation = useSyncExternalStore(subscribe, () => source.generation)
  const place = useAreaPlace(route, "code")
  const beside = sideOpen.use()
  const goals = goalsOf(work)
  const { goal, agent, tab } = openAt(goals, place)
  if (place.page === "archived" && place.id) {
    const archived = work.archived?.find((t) => t.project && t.id === place.id)
    if (archived) return <ArchivedConversation key={archived.id} thread={archived} />
    return <p role="status" className="self-center text-center text-body text-muted-foreground">This archived conversation is no longer available.</p>
  }
  if (goal) return (
    <Open key={`${generation}:${goal.id}`} goal={goal} agent={agent} tab={tab} route={route} />
  )
  if (place.id && work.loading) return <div role="status" aria-label="Loading" ref={workspaceRoom} className={workspace}><div className="flex min-w-0 flex-1 flex-col px-4"><div className="flex h-9 items-center"><Skeleton className="h-5 w-72" /></div><div className="mx-auto w-full max-w-[728px] flex-1 space-y-2.5 pt-3"><Skeleton className="ml-auto h-9 w-48 rounded-2xl" /><Skeleton className="h-14" /></div></div>{beside && <Details />}</div>
  if (place.id) return <div className="grid place-items-center text-body text-muted-foreground"><span>This work is gone. <Button size="sm" variant="ghost" onClick={() => route.go({ area: "code" })}>{work.subscription?.problem ? "ChatGPT setup" : "New goal"}</Button></span></div>
  return <Start key={generation} goals={goals} route={route} />
}

const workspace = "group/panes flex flex-col data-[room~=640]:flex-row"
/** A goal with its lead, or one of its team at full size, and beside it what that one has to show. */
function Open({ goal, agent, tab = "live", route }: { goal: Goal; agent?: Thread; tab?: Tab; route: Route }) {
  const kept = sideOpen.use()
  const box = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => workspaceRoom(box.current), [])
  /** The line he pressed, which has the keyboard again when he comes back to the list. */
  const pressed = useRef<string>(undefined)
  const other = agent && agent !== goal.lead ? agent : undefined, opened = other?.id
  useEffect(() => {
    if (!pressed.current || document.activeElement !== document.body) return
    box.current?.querySelector<HTMLElement>(opened ? "[aria-label='All agents']" : `aside [data-row="${CSS.escape(pressed.current)}"] button`)?.focus()
    if (!opened) pressed.current = undefined
  }, [opened])
  /** The one the pane is about, while that is a single agent. */
  const single = other ?? (alone(goal) ? goal.lead : undefined)
  const here = useHere(single)
  // One with nothing to show yet has the whole page. What it makes later doesn't move what he reads.
  const [bare, setBare] = useState<{ id?: string; empty: boolean }>({ empty: false })
  const store = useStore(), id = single?.id
  /** Until its conversation is here, what it made may not be either. */
  const read = useSyncExternalStore(store.subscribe, () => !id || store.source.entries(id) !== undefined)
  const settled = bare.id === id, nothing = Boolean(single && !here && !made(single))
  const empty = settled ? bare.empty : nothing
  if (!settled && (read || !nothing)) setBare({ id, empty })
  // What an address or a plan shows beside it opens the pane, also when he keeps it closed.
  const shown = (kept && !empty) || tab !== "live" || drafted(goal)
  const toggle = () => {
    if (!shown) { sideOpen.set(true); setBare({ id: single?.id, empty: false }) }
    else {
      if (single && !made(single)) setBare({ id: single.id, empty: true })
      else sideOpen.set(false)
      if (agent && tab !== "live") route.go(agent === goal.lead ? goalPlace(goal) : agentPlace(goal, agent))
    }
  }
  const beside = { open: shown, toggle }
  return (
    <div ref={box} className={workspace} onClickCapture={(e) => { const row = (e.target as Element).closest<HTMLElement>("aside [data-row]"); if (row && !opened) pressed.current = row.dataset.row }}>
      {other ? <AgentTalk key={other.id} goal={goal} thread={other} tab={tab} beside={beside} route={route} /> : <Talk goal={goal} beside={beside} route={route} />}
      {shown && <Details draft={drafted(goal)}><Work goal={goal} agent={agent} tab={tab} route={route} /></Details>}
    </div>
  )
}

const Repos = ({ project }: { project: Project }) => (
  <Popover>
    <PopoverTrigger asChild><Button variant="ghost" size="xs" className="max-w-52 rounded-full font-normal text-muted-foreground" aria-label="Repositories"><FolderGit2 /><span className="truncate">{project.repos.length > 1 ? project.repos.length + " repositories" : project.repos[0]?.repo.split("/")[1] ?? "Add a repository"}</span></Button></PopoverTrigger>
    <PopoverContent align="start" className="w-80 p-2"><Repositories key={project.id} project={project} /></PopoverContent>
  </Popover>
)

const focusNewGoal = ({ ownerDocument }: HTMLTextAreaElement) => {
  const at = ownerDocument.activeElement
  return !at || !at.closest('[role="navigation"][aria-label="Create"]') || at.getAttribute("aria-current") === "page"
}

/** Nothing open: say what he wants, or go to what is in progress. */
function Start({ goals, route }: { goals: Goal[]; route: Route }) {
  const work = useWork()
  const choice = projectChoice.use()
  const chosen = work.projects.find((p) => p.id === choice)
  const [adding, setAdding] = useState(false)
  const [team, setTeam] = useState<{ project: string; runner: string; choice: string }>()
  if (team && team.choice !== choice) setTeam(undefined)
  const [held, hold] = useState<string>()
  const [kept, keep] = useWords<string>("goal project")
  const [words] = useBoxWords("code"), files = useBoxFiles("code")
  const writing = Boolean(words || files.length)
  const last = goals.reduce<Goal | undefined>((a, b) => (!a || b.at > a.at ? b : a), undefined)
  const usual = work.projects.find((p) => p.id === (held ?? kept)) ?? work.projects.find((p) => p.id === last?.project) ?? work.projects[0]
  // What happens elsewhere while he types doesn't move his goal to another project.
  if (!work.loading && usual && usual.id !== held) hold(usual.id)
  const project = chosen ?? usual
  // His words come back later with the project they were for.
  useEffect(() => { if (!work.loading) keep(writing ? project?.id : undefined) }, [work.loading, writing, project?.id, keep])
  const on = goals.filter((g) => g.state === "asks" || g.state === "works" || g.plan?.state === "ready")
  const says = (g: Goal) => {
    const { plan, team } = g, open = g.asks.find((r) => !r.closed), busy = agentRows(work, g).filter((r) => r.look === "works").length
    if (open) return open.title
    if (plan?.state === "started") return `${plan.pieces.filter((p) => p.state === "done").length} of ${plan.pieces.length} done`
    if (plan?.state === "drafting") return "Splitting it into tasks"
    if (plan?.state === "ready") return "Ready to start"
    return busy > 1 ? busy + " agents working" : team.find((t) => t.state === "running")?.step ?? g.lead?.result ?? (g.state === "works" ? "Waiting to start" : "")
  }
  return (
    <div className="overflow-y-auto">
      <div className="mx-auto w-full max-w-[680px] px-6 pt-[14vh] pb-8">
        {team ? <TeamPlan project={team.project} initial={team.runner} cancel={() => setTeam(undefined)} review={(id) => route.go({ area: "code", page: "goal", id })} />
          : work.subscription?.problem ? <ConnectPlan problem={work.subscription.problem} />
          : adding || (!project && !work.loading) ? <NewProject cancel={project && (() => setAdding(false))} />
          : <Ask place="code" project={project?.id} team autoFocus={focusNewGoal} placeholder="What should we build?"
              onPlanned={(id) => route.go({ area: "code", page: "goal", id })} onStarted={route.open} onAddDevice={() => route.go(addDevice)}
              onProject={projectChoice.set} onNewProject={() => setAdding(true)} extra={(at) => {
                if (!at) return null
                const mac = work.plans && work.manualPlans && work.subscription && teamMacs(work, at.id, "remy")[0]
                return <><Repos project={at} />{mac && <Button type="button" variant="ghost" size="xs" className="rounded-full" onClick={() => setTeam({ project: at.id, runner: mac.id, choice })}>Plan a team</Button>}</>
              }} />}
        {Boolean(work.subscription?.macs.length) && <ConnectPlan />}
        {on.length > 0 && <Group title="In progress" className="mt-8">{on.map((g) => {
          const now = says(g)
          return <Row key={g.id} lead={<span className="grid size-8 place-items-center"><Mark state={g.state} /></span>} title={g.title} label="" about={now && <Now className={g.state === "asks" ? "text-foreground" : undefined}>{now}</Now>} end={<Since from={g.since ?? g.at} />} onPress={() => route.go(goalPlace(g))} />
        })}</Group>}
      </div>
    </div>
  )
}
