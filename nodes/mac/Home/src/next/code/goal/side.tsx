import { memo, useState } from "react"
import { cn } from "@/lib/utils"
import { CircleDot, GitPullRequest, Laptop, Plus, type LucideIcon } from "lucide-react"
import { closed } from "@/work/model"
import { useWork } from "@/work/store"
import { Since } from "../../bits"
import { ProjectMenu } from "../../manage"
import { useProject } from "../../nav"
import { useAreaPlace, type Route } from "../../route"
import { Older, Side, SideGroup, SideItem } from "../../side"
import { Mark } from "./bits"
import { agentPlace, agentRows, drafted, goalPlace, goalsOf, openAt, sideOpen, type Goal } from "./goals"

const GoalItem = memo(function GoalItem({ goal: g, current, route }: { goal: Goal; current: boolean; route: Route }) {
  return <div title={g.title}><SideItem lead={<span className="grid w-4 place-items-center"><Mark state={g.state} /></span>} label={g.title} strong={g.unread} count={<span className="goal-time"><Since from={g.since ?? g.at} /></span>} current={current} onClick={() => route.go(goalPlace(g))} /></div>
})

const MOST = 8
/** The team of the goal he is in, to go from one to the next. */
function Team({ goal, agent, route }: { goal: Goal; agent?: string; route: Route }) {
  const work = useWork()
  const [all, setAll] = useState(false)
  const rows = agentRows(work, goal).filter((r) => r.thread)
  const first = rows.slice(0, MOST), shown = all || rows.length <= MOST + 1 ? rows : [...first, ...rows.filter((r) => r.thread!.id === agent && !first.includes(r))]
  return (
    <ul aria-label="Team" className="mb-1">
      {shown.map(({ id, thread, name, look, depth }) => (
        <li key={id}>
          <button title={thread!.title} aria-current={thread!.id === agent ? "page" : undefined} onClick={() => route.go(agentPlace(goal, thread!))} style={{ paddingLeft: 28 + Math.min(depth, 3) * 12 }} className="relative flex h-[26px] w-full items-center gap-2 rounded-lg pr-2.5 text-left text-small text-sidebar-foreground/70 outline-none transition-colors hover:bg-sidebar-accent/60 focus-visible:ring-2 focus-visible:ring-ring/60 aria-[current=page]:text-sidebar-foreground">
            {thread!.id === agent && <span className="nav-pill absolute inset-0 rounded-lg bg-sidebar-accent" />}
            <span className="relative"><Mark state={look} /></span>
            <span className={cn("relative min-w-0 flex-1 truncate", look === "asks" && "font-medium text-sidebar-foreground")}>{name}</span>
          </button>
        </li>
      ))}
      {shown.length < rows.length && <li><button onClick={() => setAll(true)} className="h-[26px] w-full rounded-lg pl-12 text-left text-small text-sidebar-foreground/55 outline-none hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-ring/60">{rows.length - shown.length} more</button></li>}
    </ul>
  )
}

/** Create's sidebar: every goal under its project, what needs him first. */
export function GoalSide({ route, native }: { route: Route; native: boolean }) {
  const work = useWork()
  const place = useAreaPlace(route, "code")
  const goals = goalsOf(work)
  /** Issues and Pull requests show the project he chose, so their counts do too. */
  const chosen = useProject(), shown = (project?: string) => Boolean(project) && (!chosen || project === chosen.id)
  const { goal: open, agent } = openAt(goals, place)
  const beside = sideOpen.use(), other = agent && agent !== open?.lead ? agent : undefined
  /** Where the list of them isn't beside the conversation already. */
  const team = open && !drafted(open) && (other || !beside) && (open.plan || open.team.length > 1)
  const page = (to: string | undefined, label: string, icon: LucideIcon, count?: number) => <SideItem icon={icon} label={label} count={count} current={place.page === to} onClick={() => route.go({ area: "code", page: to })} />
  return (
    <Side label="Create" foot={<>
      {page("issues", "Issues", CircleDot, work.issues.filter((i) => shown(i.project) && !closed(i)).length)}
      {page("pulls", "Pull requests", GitPullRequest, work.threads.filter((t) => shown(t.project) && (t.pull?.state === "open" || t.pull?.state === "draft")).length)}
      {native && page("local", "On this Mac", Laptop)}
    </>}>
      {page(undefined, "New goal", Plus)}
      {work.projects.map((p) => {
        const own = goals.filter((g) => g.project === p.id)
        return <SideGroup key={p.id} title={p.name} action={<ProjectMenu project={p} route={route} />}>
          {own.map((g) => <div key={g.id}><GoalItem goal={g} current={g === open && !other} route={route} />{g === open && team && <Team goal={g} agent={other?.id} route={route} />}</div>)}
        </SideGroup>
      })}
      <Older />
    </Side>
  )
}
