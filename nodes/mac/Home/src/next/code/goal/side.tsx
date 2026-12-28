import { memo, useEffect, useState } from "react"
import { Input } from "@/components/ui/input"
import { cn } from "@/lib/utils"
import { CircleDot, GitPullRequest, Laptop, LockKeyhole, Plus, Search, X, type LucideIcon } from "lucide-react"
import { closed, type Thread } from "@/work/model"
import { useRun, useStore, useWork } from "@/work/store"
import { Since } from "../../bits"
import { ProjectMenu } from "../../manage"
import { keptChoice, useProject } from "../../nav"
import { PullIcon } from "../../pane"
import { useAreaPlace, type Route } from "../../route"
import { Older, Side, SideGroup, SideItem } from "../../side"
import { Mark } from "./bits"
import { agentPlace, agentRows, alone, drafted, goalPlace, goalsOf, openAt, sideOpen, type Goal } from "./goals"
import { GroupMessages } from "./tell"
import { StopPicked } from "./stop-picked"

const GoalItem = memo(function GoalItem({ goal: g, current, route }: { goal: Goal; current: boolean; route: Route }) {
  return <div title={g.title}><SideItem lead={<span className="grid w-4 place-items-center"><Mark state={g.state} /></span>} label={g.title} strong={g.unread} count={<span className="goal-time flex items-center gap-1.5">{alone(g) && g.lead?.pull && <PullIcon pull={g.lead.pull} className="size-3" />}<Since from={g.since ?? g.at} /></span>} current={current} onClick={() => route.go(goalPlace(g))} /></div>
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

/** The headings he folded, by project. */
const folds = keptChoice<string[]>("remy.create.folded", [], (v): v is string[] => Array.isArray(v) && v.every((id) => typeof id === "string"))
const quietRow = "h-[30px] w-full rounded-lg px-2.5 text-left text-small text-sidebar-foreground/55 outline-none hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-ring/60"

function archivePlace(id: string) {
  return { area: "code", page: "archived", id } as const
}

/** The conversations shown in the existing archive list, with helpers kept under their parent. */
function archivedGoals(all: Thread[], words: string) {
  const ids = new Set(all.map((t) => t.id))
  return all.filter((t) => t.project && !(t.parent && !t.detached && ids.has(t.parent)) && t.title.toLowerCase().includes(words))
}

/** What he put away. It is asked for only when he looks, there or for a goal by name. */
function Archived({ finding, top, none, found, route }: { finding: boolean; top: Thread[]; none: boolean; found: "loading" | "failed" | "here"; route: Route }) {
  const work = useWork()
  const place = useAreaPlace(route, "code")
  const run = useRun()
  const { source } = useStore()
  const [state, setState] = useState<"loading" | "failed" | "here">()
  const [open, setOpen] = useState(false)
  const [coming, setComing] = useState(0)
  const looking = finding || open
  useEffect(() => {
    if (!looking) return
    let left = false
    if (!source.away) return void setState("here")
    setState("loading")
    source.away().then(() => { if (!left) setState("here") }, () => { if (!left) setState("failed") })
    return () => { left = true }
  }, [looking, source])
  const all = work.archived ?? []
  const whole = (t: Thread): string[] => [t.id, ...all.filter((c) => c.parent === t.id && !c.detached).flatMap(whole)]
  const bring = async (t: Thread) => {
    setComing((n) => n + 1)
    try { await run({ type: "thread.archive", threads: whole(t), away: false }) }
    finally { setComing((n) => n - 1) }
  }
  const states = [state ?? "loading", ...(finding ? [found, coming ? "loading" : "here"] : [])]
  const empty = finding ? none : open
  const status = !looking ? undefined
    : finding && state === "failed" && (!none || top.length > 0) ? "Couldn’t load all archived work."
    : !top.length && empty ? states.includes("loading") ? "Loading…" : states.includes("failed") ? finding ? "Couldn’t look through all your goals." : "Couldn’t load what you archived." : finding ? "No goal matches" : "Nothing archived"
    : undefined
  return <>
    {finding ? top.length > 0 && <h3 className="mt-4 px-2.5 py-1 text-small text-sidebar-foreground/55">Archived</h3>
      : <button aria-expanded={open} onClick={() => setOpen(!open)} className={cn(quietRow, "mt-3")}>{open ? "Hide archived" : "Archived"}</button>}
    {looking && top.length > 0 && (
      <ul aria-label="Archived">
        {top.map((t) => {
          const project = work.projects.find((p) => p.id === t.project)
          return (
            <li key={t.id} title={t.title} className="flex items-center gap-1 pr-1">
              <div className="min-w-0 flex-1">
                <button onClick={() => route.go(archivePlace(t.id))} aria-current={place.page === "archived" && place.id === t.id ? "page" : undefined} className="block w-full rounded-lg px-2.5 py-1 text-left text-body text-sidebar-foreground/85 outline-none hover:bg-sidebar-accent/60 focus-visible:ring-2 focus-visible:ring-ring/60 aria-[current=page]:bg-sidebar-accent">
                  <span className="block truncate">{t.title}</span>
                  {project && <span className="block truncate text-small text-sidebar-foreground/55">{project.name}</span>}
                </button>
              </div>
              <button disabled={work.offline || state === "loading"} onClick={() => void bring(t)} className="shrink-0 rounded-md px-1.5 text-small text-sidebar-foreground/70 outline-none hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-ring/60 disabled:opacity-50">Bring back</button>
            </li>
          )
        })}
      </ul>
    )}
    {status && <p role="status" className={cn("px-2.5 py-1 text-small text-sidebar-foreground/55", finding && !top.length && "mt-3")}>{status}</p>}
  </>
}

/** Create's sidebar: what he pinned, then every goal under its project, what needs him first. */
export function GoalSide({ route, native }: { route: Route; native: boolean }) {
  const work = useWork()
  const place = useAreaPlace(route, "code")
  const goals = goalsOf(work)
  const { source } = useStore()
  const folded = folds.use()
  const [typed, setTyped] = useState<string>()
  const words = (typed ?? "").trim().toLowerCase()
  const archived = archivedGoals(work.archived ?? [], words)
  /** The words the brain was last asked for, and whether it answered. */
  const [asked, setAsked] = useState<{ words: string; state: "failed" | "here" }>()
  // Those that aren't here yet come from the brain once he stops typing.
  useEffect(() => {
    setAsked(undefined)
    if (!words) return
    let left = false
    const say = (state: "failed" | "here") => () => { if (!left) setAsked({ words, state }) }
    const wait = setTimeout(() => void source.find?.(words).then(say("here"), say("failed")), 250)
    return () => { left = true; clearTimeout(wait) }
  }, [source, words])
  const names = new Map(work.projects.map((p) => [p.id, p.name.toLowerCase()]))
  const found = !words ? goals : goals.filter((g) => [g.title, ...g.team.map((t) => t.title)].some((name) => name.toLowerCase().includes(words)) || names.get(g.project)?.includes(words))
  /** Issues and Pull requests show the project he chose, so their counts do too. */
  const chosen = useProject(), shown = (project?: string) => Boolean(project) && (!chosen || project === chosen.id)
  const { goal: open, agent } = openAt(goals, place)
  const beside = sideOpen.use(), other = agent && agent !== open?.lead ? agent : undefined
  /** Where the list of them isn't beside the conversation already. */
  const team = open && !drafted(open) && (other || !beside) && (open.plan || open.team.length > 1)
  const page = (to: string | undefined, label: string, icon: LucideIcon, count?: number) => <SideItem icon={icon} label={label} count={count} current={place.page === to} onClick={() => route.go({ area: "code", page: to })} />
  const row = (g: Goal) => <div key={g.id}><GoalItem goal={g} current={g === open && !other} route={route} />{g === open && team && <Team goal={g} agent={other?.id} route={route} />}</div>
  const pinned = found.filter((g) => g.pinned)
  return (
    <Side label="Create" foot={<>
      {page("issues", "Issues", CircleDot, work.issues.filter((i) => shown(i.project) && !closed(i)).length)}
      {page("pulls", "Pull requests", GitPullRequest, work.threads.filter((t) => shown(t.project) && (t.pull?.state === "open" || t.pull?.state === "draft")).length)}
      {native && page("local", "On this Mac", Laptop)}
    </>}>
      <div className="flex items-center gap-1">
        <div className="min-w-0 flex-1">{work.subscription?.problem ? page(undefined, "ChatGPT setup", LockKeyhole) : page(undefined, "New goal", Plus)}</div>
        {(goals.length > 0 || work.projects.length > 0 || archived.length > 0) && <button aria-label="Find a goal" title="Find a goal" aria-expanded={typed !== undefined} onClick={() => setTyped(typed === undefined ? "" : undefined)} className="grid size-[30px] shrink-0 place-items-center rounded-lg text-sidebar-foreground/70 outline-none transition-colors hover:bg-sidebar-accent/60 hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-ring/60">{typed === undefined ? <Search className="size-4" strokeWidth={1.75} /> : <X className="size-4" strokeWidth={1.75} />}</button>}
      </div>
      {typed !== undefined && <Input autoFocus aria-label="Find a goal" placeholder="Find a goal" value={typed} onChange={(e) => setTyped(e.target.value)} onKeyDown={(e) => { if (e.nativeEvent.isComposing || e.keyCode === 229) return; if (e.key === "Escape") { e.stopPropagation(); setTyped(undefined) } else if (e.key === "Enter" && words) { if (found[0]) route.go(goalPlace(found[0])); else if (archived[0]) route.go(archivePlace(archived[0].id)) } }} className="mt-1 h-[30px]" />}
      {pinned.length > 0 && <SideGroup title="Pinned">{pinned.map(row)}</SideGroup>}
      {work.projects.map((p) => {
        const own = found.filter((g) => g.project === p.id && !g.pinned)
        if (words && !own.length) return null
        const shut = !words && folded.includes(p.id)
        // What waits for him and what he has open stay in sight.
        const shown = shut ? own.filter((g) => g.state === "asks" || g === open) : own
        return <SideGroup key={p.id} title={p.name} count={shut ? own.length - shown.length : undefined} folded={shut} onFold={() => folds.set(folds.read().includes(p.id) ? folds.read().filter((id) => id !== p.id) : [...folds.read(), p.id])} action={<ProjectMenu project={p} route={route} />}>
          {!shut && !words && work.tells && <GroupMessages key={open?.project ?? chosen?.id} project={p} />}
          {!shut && !words && (!open && !chosen || p.id === (open?.project ?? chosen?.id)) && <StopPicked key={source.generation} project={p} />}
          {shown.map(row)}
        </SideGroup>
      })}
      {!words && <Older />}
      {(words || work.projects.length > 0 || archived.length > 0) && <Archived finding={Boolean(words)} top={archived} none={!found.length} found={!source.find ? "here" : asked?.words === words ? asked.state : "loading"} route={route} />}
    </Side>
  )
}
