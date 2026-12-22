import { CircleDot, Folder, GitPullRequest, Layers, SquarePen } from "lucide-react"
import { Button } from "@/components/ui/button"
import { closed as over, live } from "@/work/model"
import { useWork } from "@/work/store"
import { Pick } from "../bits"
import { projectChoice } from "../nav"
import { useAreaPlace, type Place, type Route } from "../route"
import { Older, Side, SideGroup, SideItem, ThreadTree } from "../side"

export function useProject() {
  const work = useWork()
  const id = projectChoice.use()
  return work.projects.find((p) => p.id === id)
}

export function useMessageTarget(place: Place) {
  const work = useWork()
  const project = useProject()
  if (place.area !== "code" || place.page !== "message" || work.loading) return
  return work.threads.find((t) => t.id === place.id && t.project && (!project || t.project === project.id))
}

export function CodeSide({ route }: { route: Route }) {
  const work = useWork()
  const place = useAreaPlace(route, "code")
  const project = useProject()
  const mine = <T extends { project?: string }>(items: T[]) => items.filter((i) => i.project && (!project || i.project === project.id))
  const threads = mine(work.threads)
  const open = mine(work.issues).filter((i) => !over(i))
  const pulls = threads.filter((t) => t.pull?.state === "open" || t.pull?.state === "draft")
  const shown = project ? [project] : work.projects.filter((p) => threads.some((t) => t.project === p.id))
  return (
    <Side label="Create">
      <div className="mb-2 flex items-center gap-1">
        <Pick label="Project" value={project?.id ?? ""} onPick={projectChoice.set} choices={[{ value: "", label: "All projects", icon: <Layers className="size-4" /> }, ...work.projects.map((p) => ({ value: p.id, label: p.name, icon: <Folder className="size-4" />, hint: work.threads.filter((t) => t.project === p.id && live(t.state)).length ? "Working" : undefined }))]}>
          <button className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg px-2.5 text-left outline-none hover:bg-sidebar-accent/60 focus-visible:ring-2 focus-visible:ring-ring/60">
            {project ? <Folder className="size-4 shrink-0" strokeWidth={1.75} /> : <Layers className="size-4 shrink-0" strokeWidth={1.75} />}
            <span className="truncate font-heading text-[14px] font-semibold tracking-[-0.01em]">{project?.name ?? "All projects"}</span>
            <svg width="8" height="12" viewBox="0 0 8 12" aria-hidden className="ml-auto shrink-0 text-sidebar-foreground/45"><path d="M1.5 4 4 1.5 6.5 4M1.5 8 4 10.5 6.5 8" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" /></svg>
          </button>
        </Pick>
        <Button variant="ghost" size="icon-sm" aria-label="New task" title="New task (⌘N)" onClick={() => route.go({ area: "code" })}><SquarePen /></Button>
      </div>
      <SideItem icon={Layers} label="Overview" current={!place.page} onClick={() => route.go({ area: "code" })} />
      <SideItem icon={CircleDot} label="Issues" count={open.length} current={place.page === "issues"} onClick={() => route.go({ area: "code", page: "issues" })} />
      <SideItem icon={GitPullRequest} label="Pull requests" count={pulls.length} current={place.page === "pulls"} onClick={() => route.go({ area: "code", page: "pulls" })} />
      {shown.map((p) => <SideGroup key={p.id} title={project ? "Threads" : p.name}><ThreadTree threads={threads.filter((t) => t.project === p.id)} place={place} route={route} /></SideGroup>)}
      <Older />
      {project && !threads.length && <p className="px-2.5 pt-4 text-small text-sidebar-foreground/55">No threads yet</p>}
    </Side>
  )
}
