import { memo, useState, useSyncExternalStore, type ReactNode } from "react"
import type { LucideIcon } from "lucide-react"
import { cn } from "@/lib/utils"
import type { Thread } from "@/work/model"
import { childrenOf, live } from "@/work/model"
import { useStore, useWork } from "@/work/store"
import { agentOf, Dot, Face, statusOf } from "./bits"
import { PullIcon } from "./pane"
import { threadPlace, type Place, type Route } from "./route"

/** The pieces every area's second sidebar is built from, so each has its own content and the same feel. */
export function SideItem({ icon: Icon, lead, label, count, current, onClick, strong }: { icon?: LucideIcon; lead?: ReactNode; label: string; count?: ReactNode; current?: boolean; onClick: () => void; strong?: boolean }) {
  return (
    <button onClick={onClick} aria-current={current ? "page" : undefined} className="relative flex h-[30px] w-full shrink-0 items-center gap-2.5 rounded-lg px-2.5 text-left text-body text-sidebar-foreground/85 outline-none transition-colors hover:bg-sidebar-accent/60 focus-visible:ring-2 focus-visible:ring-ring/60 aria-[current=page]:text-sidebar-foreground">
      {current && <span className="nav-pill absolute inset-0 rounded-lg bg-sidebar-accent" />}
      {Icon ? <Icon className="relative size-4 shrink-0" strokeWidth={1.75} /> : lead && <span className="relative shrink-0">{lead}</span>}
      <span className={cn("relative min-w-0 flex-1 truncate", strong && "font-medium text-sidebar-foreground")}>{label}</span>
      {count !== undefined && count !== 0 && <span className="relative shrink-0 text-small text-sidebar-foreground/55 tabular">{count}</span>}
    </button>
  )
}
export function SideGroup({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section aria-label={title} className="mt-4">
      <div className="mb-0.5 flex h-6 items-center justify-between pr-1 pl-2.5"><h3 title={title} className="min-w-0 truncate text-small font-medium text-sidebar-foreground/55">{title}</h3>{action}</div>
      {children}
    </section>
  )
}
export const Side = ({ label, children, foot }: { label: string; children: ReactNode; foot?: ReactNode }) => (
  <div role="navigation" aria-label={label} className="flex h-full min-h-0 flex-col">
    <div className="min-h-0 flex-1 overflow-y-auto px-2 pt-0.5 pb-4">{children}</div>
    {foot && <div className="shrink-0 px-2 pb-3">{foot}</div>}
  </div>
)

/** Needs him, then working, then by when something last happened. A child sits under its parent, never on its own. */
export function ordered(threads: Thread[]) {
  const rank = (t: Thread) => {
    const states = [t.state, ...threads.filter((c) => c.parent === t.id).map((c) => c.state)]
    return states.includes("needs_you") ? 0 : states.some((s) => s === "running" || s === "queued") ? 1 : 2
  }
  const here = new Set(threads.map((t) => t.id))
  return threads.filter((t) => !t.parent || !here.has(t.parent)).sort((a, b) => rank(a) - rank(b) || b.at - a.at)
}

/** One conversation in a sidebar: a name for a chat; what it is doing or why it failed; its branch and pull request too for coding. */
export const ThreadItem = memo(function ThreadItem({ thread, place, route, child }: { thread: Thread; place: Place; route: Route; child?: boolean }) {
  const work = useWork()
  const current = place.page === "chat" && place.id === thread.id
  const active = live(thread.state)
  const loud = active || thread.state === "failed"
  const rich = Boolean(thread.project)
  const said = loud ? statusOf(thread) : undefined
  const dot = loud && thread.state ? <Dot state={thread.state} /> : thread.unread && <span role="img" aria-label="New" className="size-[7px] rounded-full bg-blue" />
  return (
    <button onClick={() => route.go(threadPlace(thread))} aria-current={current ? "page" : undefined} title={thread.title} className={cn("relative flex w-full items-start gap-2 rounded-lg [content-visibility:auto] py-[5px] pr-2 pl-2.5 text-left outline-none transition-colors hover:bg-sidebar-accent/60 focus-visible:ring-2 focus-visible:ring-ring/60", said || rich ? "[contain-intrinsic-size:auto_35px]" : "[contain-intrinsic-size:auto_20px]", child && "pl-7")}>
      {current && <span className="nav-pill absolute inset-0 rounded-lg bg-sidebar-accent" />}
      {rich ? <Face agent={agentOf(work, thread.agent)} size={child ? 15 : 18} className="relative mt-px" /> : <span className="relative mt-[5px] grid w-4 shrink-0 place-items-center">{dot}</span>}
      <span className="relative min-w-0 flex-1">
        <span className="flex items-center gap-2">
          <span className={cn("min-w-0 flex-1 truncate text-body text-sidebar-foreground/85", (thread.unread || loud) && "font-medium text-sidebar-foreground")}>{thread.title}</span>
          {rich && dot}
        </span>
        {said || rich ? (
          <span className="mt-px flex items-center gap-1.5 text-small text-sidebar-foreground/55">
            <span className="min-w-0 flex-1 truncate">{said ?? thread.branch ?? thread.step}</span>
            {rich && thread.added !== undefined && !loud && <span className="shrink-0 tabular"><span className="text-event-green">+{thread.added}</span> <span className="text-event-red">−{thread.removed}</span></span>}
            {thread.pull && <span className="flex shrink-0 items-center gap-0.5 tabular"><PullIcon pull={thread.pull} className="size-3" />{thread.pull.number}</span>}
          </span>
        ) : null}
      </span>
    </button>
  )
})
/** The rest of the conversations, which stay with Remy until he looks for them. */
export function Older() {
  const [loading, setLoading] = useState(false)
  const { source, subscribe } = useStore()
  const more = () => Boolean(source.older?.())
  const older = useSyncExternalStore(subscribe, more, more) && source.older?.()
  if (!older) return null
  return <button disabled={loading} onClick={() => { setLoading(true); void older().catch(() => undefined).finally(() => setLoading(false)) }} className="h-[30px] w-full rounded-lg px-2.5 text-left text-small text-sidebar-foreground/55 outline-none hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-ring/60">{loading ? "Loading…" : "Show older"}</button>
}
export function ThreadTree({ threads, place, route }: { threads: Thread[]; place: Place; route: Route }) {
  const work = useWork()
  return ordered(threads).map((t) => {
    const children = childrenOf(work, t.id)
    const open = children.some((c) => live(c.state)) || place.id === t.id || children.some((c) => c.id === place.id)
    return <div key={t.id}><ThreadItem thread={t} place={place} route={route} />{open && children.map((c) => <ThreadItem key={c.id} thread={c} place={place} route={route} child />)}</div>
  })
}
