import { memo } from "react"
import { CircleDot, GitPullRequest, Laptop, Plus, type LucideIcon } from "lucide-react"
import { closed } from "@/work/model"
import { useWork } from "@/work/store"
import { Since } from "../../bits"
import { ProjectMenu } from "../../manage"
import { useProject } from "../../nav"
import { useAreaPlace, type Route } from "../../route"
import { Older, Side, SideGroup, SideItem } from "../../side"
import { Mark } from "./bits"
import { goalPlace, goalsOf, openAt, type Goal } from "./goals"

const GoalItem = memo(function GoalItem({ goal: g, current, route }: { goal: Goal; current: boolean; route: Route }) {
  return <div title={g.title}><SideItem lead={<span className="grid w-4 place-items-center"><Mark state={g.state} /></span>} label={g.title} strong={g.unread} count={<span className="goal-time"><Since from={g.since ?? g.at} /></span>} current={current} onClick={() => route.go(goalPlace(g))} /></div>
})

/** Create's sidebar: every goal under its project, what needs him first. */
export function GoalSide({ route, native }: { route: Route; native: boolean }) {
  const work = useWork()
  const place = useAreaPlace(route, "code")
  const goals = goalsOf(work)
  /** Issues and Pull requests show the project he chose, so their counts do too. */
  const chosen = useProject(), shown = (project?: string) => Boolean(project) && (!chosen || project === chosen.id)
  const { goal: open } = openAt(goals, place)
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
          {own.map((g) => <GoalItem key={g.id} goal={g} current={g === open} route={route} />)}
        </SideGroup>
      })}
      <Older />
    </Side>
  )
}
