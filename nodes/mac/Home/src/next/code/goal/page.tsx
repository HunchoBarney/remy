import { useEffect, useState } from "react"
import { FolderGit2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Skeleton } from "@/components/ui/skeleton"
import { useWords } from "@/hooks/use-words"
import type { Project } from "@/work/model"
import { useWork } from "@/work/store"
import { Ask, useBoxWords } from "../../ask"
import { projectChoice, useProject } from "../../nav"
import { addDevice, useAreaPlace, type Route } from "../../route"
import { NewProject } from "../project"
import { Repositories } from "../repos"
import { Mark, Row } from "./bits"
import { agentRows, goalPlace, goalsOf, openAt, type Goal } from "./goals"
import { Talk } from "./talk"
import { Work } from "./work"

/** Create: a new goal, or one goal with the talk about it and the team at work. */
export function Create({ route }: { route: Route }) {
  const work = useWork()
  const place = useAreaPlace(route, "code")
  const goals = goalsOf(work)
  const { goal, agent, tab } = openAt(goals, place)
  if (goal) return (
    <div className="goal-window flex" data-agent={agent && agent !== goal.lead ? "" : undefined}>
      <Talk key={"t" + goal.id} goal={goal} agent={agent} route={route} />
      <Work key={"w" + goal.id} goal={goal} agent={agent} tab={tab} route={route} />
    </div>
  )
  if (place.id && work.loading) return <div className="space-y-3 p-4"><Skeleton className="h-6 w-72" /><Skeleton className="h-24" /></div>
  if (place.id) return <div className="grid place-items-center text-body text-muted-foreground"><span>This work is gone. <Button size="sm" variant="ghost" onClick={() => route.go({ area: "code" })}>New goal</Button></span></div>
  return <Start goals={goals} route={route} />
}

const Repos = ({ project }: { project: Project }) => (
  <Popover>
    <PopoverTrigger asChild><Button variant="ghost" size="xs" className="max-w-52 rounded-full font-normal text-muted-foreground" aria-label="Repositories"><FolderGit2 /><span className="truncate">{project.repos.length > 1 ? project.repos.length + " repositories" : project.repos[0]?.repo.split("/")[1] ?? "Add a repository"}</span></Button></PopoverTrigger>
    <PopoverContent align="start" className="w-80 p-2"><Repositories key={project.id} project={project} /></PopoverContent>
  </Popover>
)

/** Nothing open: say what he wants, or go to what is in progress. */
function Start({ goals, route }: { goals: Goal[]; route: Route }) {
  const work = useWork()
  const chosen = useProject()
  const [adding, setAdding] = useState(false)
  const [held, hold] = useState<string>()
  const [kept, keep] = useWords<string>("goal project")
  const [words] = useBoxWords("code")
  const last = goals.reduce<Goal | undefined>((a, b) => (!a || b.at > a.at ? b : a), undefined)
  const usual = work.projects.find((p) => p.id === (held ?? kept)) ?? work.projects.find((p) => p.id === last?.project) ?? work.projects[0]
  // What happens elsewhere while he types doesn't move his goal to another project.
  if (!work.loading && usual && usual.id !== held) hold(usual.id)
  const project = chosen ?? usual
  // His words come back later with the project they were for.
  useEffect(() => { if (!work.loading) keep(words ? project?.id : undefined) }, [work.loading, words, project?.id, keep])
  const on = goals.filter((g) => g.state === "asks" || g.state === "works" || g.plan?.state === "ready")
  const says = (g: Goal) => {
    const { plan, team } = g, open = g.asks.find((r) => !r.closed), busy = agentRows(work, g).filter((r) => r.group === "works").length
    if (open) return open.title
    if (plan?.state === "started") return `${plan.pieces.filter((p) => p.state === "done").length} of ${plan.pieces.length} done`
    if (plan?.state === "drafting") return "Splitting it into tasks"
    if (plan?.state === "ready") return "Ready to start"
    return busy > 1 ? busy + " agents working" : team.find((t) => t.state === "running")?.step ?? g.lead?.result ?? (g.state === "works" ? "Waiting to start" : "")
  }
  return (
    <div className="overflow-y-auto">
      <div className="mx-auto w-full max-w-[680px] px-6 pt-[14vh] pb-8">
        {adding || (!project && !work.loading) ? <NewProject cancel={project && (() => setAdding(false))} />
          : <Ask place="code" project={project?.id} team autoFocus placeholder="What should we build?"
              onPlanned={(id) => route.go({ area: "code", page: "goal", id })} onStarted={route.open} onAddDevice={() => route.go(addDevice)}
              onProject={projectChoice.set} onNewProject={() => setAdding(true)} extra={(at) => at && <Repos project={at} />} />}
        {on.length > 0 && <section aria-label="In progress" className="mt-8">
          <h2 className="px-3 pb-1.5 text-small font-medium text-foreground/70">In progress</h2>
          <div className="goal-lines">{on.map((g) => <div key={g.id} data-row=""><Row mark={<Mark state={g.state} />} name={g.title} says={says(g)} asks={g.state === "asks"} since={g.since ?? g.at} onClick={() => route.go(goalPlace(g))} /></div>)}</div>
        </section>}
      </div>
    </div>
  )
}
