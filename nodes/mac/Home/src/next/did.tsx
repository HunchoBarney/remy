import { useEffect, useRef, useState } from "react"
import { ArrowRight, ChevronRight, CircleAlert, Undo2 } from "lucide-react"
import { InlineError } from "@/components/inline-error"
import { Button } from "@/components/ui/button"
import { useAway } from "@/lib/away"
import { clock as timeOf, dayLabel } from "@/lib/format"
import { cn } from "@/lib/utils"
import { useClient } from "@/state"
import type { Did } from "@/work/model"
import { useRun, useStore, useWork } from "@/work/store"
import { agentOf, AppMark, Face, useMinute } from "./bits"
import { issuePlace, threadPlace, type Route } from "./route"

/** Where a row leads: its issue, its conversation, its bot, or the page it is about. Named for what each is, never for what he asked there. */
function useLinks(did: Did, route: Route) {
  const work = useWork()
  const client = useClient()
  const { thread: id, item } = did
  const issue = work.issues.find((i) => (item?.kind === "issue" ? i.id === item.id : Boolean(id) && i.threads.includes(id!)))
  const bot = item?.kind === "agent" ? agentOf(work, item.id) : undefined
  const url = item?.url?.startsWith("https://") ? item.url : undefined
  return [
    ...(issue ? [{ label: "Open issue", go: () => route.go(issuePlace(issue)) }] : []),
    ...(id ? [{ label: "Open conversation", go: () => route.go(threadPlace(work.threads.find((t) => t.id === id) ?? { id })) }] : []),
    ...(bot ? [{ label: "Open bot", go: () => route.go({ area: "bots", id: bot.id }) }] : []),
    ...(url && !did.undone ? [{ label: item?.kind === "pull_request" ? "Open pull request" : "Open", go: () => { client.send({ type: "open", target: url }) } }] : []),
  ]
}

/** One thing done: who, what, for which mail or event, when. The reason is there when he opens it. */
export function DidRow({ did, route }: { did: Did; route: Route }) {
  const work = useWork()
  const run = useRun()
  const [open, setOpen] = useState(false)
  const links = useLinks(did, route)
  const more = Boolean(did.why || links.length)
  const wrong = did.undone || !did.state || did.state === "done" ? undefined : did.state === "failed" ? "Failed" : "Not confirmed"
  return (
    <div className="group @container/did rounded-row transition-colors duration-100 hover:bg-muted/60">
      <div className="flex items-start gap-2.5 px-2 py-1.5">
        <Face agent={agentOf(work, did.agent)} size={22} className="mt-0.5" />
        <button disabled={!more} aria-expanded={more ? open : undefined} onClick={() => setOpen(!open)} className="min-w-0 flex-1 rounded text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50">
          <span className={cn("line-clamp-2 text-body font-medium text-pretty", did.undone && "text-muted-foreground line-through decoration-faint")}>{wrong && <span className="mr-1.5 inline-flex items-center gap-1 align-bottom text-small text-coral"><CircleAlert className="size-3" aria-hidden />{wrong}</span>}{did.text}</span>
          {did.about && <span className="flex items-center gap-1.5 text-small text-muted-foreground">{did.app && <AppMark slug={did.app} className="size-3" />}<span className="truncate">{did.about}</span></span>}
        </button>
        <span className={cn("relative shrink-0 text-small text-faint tabular", did.undo && !did.undone && "@max-[420px]/did:group-hover:hidden @max-[420px]/did:group-focus-within:hidden")}>{timeOf(did.at)}</span>
        {did.undo && !did.undone && <Button size="xs" variant="ghost" className="-my-0.5 text-muted-foreground @max-[420px]/did:sr-only @max-[420px]/did:group-hover:not-sr-only @max-[420px]/did:group-focus-within:not-sr-only" onClick={() => void run({ type: "did.undo", did: did.id })}><Undo2 /> Undo</Button>}
      </div>
      {open && more && (
        <div className="pr-3 pb-2 pl-[42px] text-small text-pretty text-muted-foreground">
          {did.why}
          {links.length > 0 && <span className="mt-1 flex flex-wrap gap-x-3">{links.map((link) => <button key={link.label} onClick={link.go} className="flex items-center rounded font-medium text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/50">{link.label}<ChevronRight className="size-3.5" /></button>)}</span>}
        </div>
      )}
    </div>
  )
}

/** When this window opened. */
const opened = Date.now()

/** What was done, for Home, with what happened while he was away on top. A `narrow` Home has no room for the past: only what is new. */
export function Done({ route, narrow }: { route: Route; narrow?: boolean }) {
  const work = useWork()
  const away = useAway()
  const limit = narrow ? 4 : 8
  const fresh = work.did.filter((d) => away(d.at))
  const others = work.did.filter((d) => !away(d.at) && (!narrow || d.at > opened))
  const rest = others.slice(0, narrow ? limit : Math.max(limit - fresh.length, 3))
  const part = (title: string, rows: Did[], more = 0) => (
    <section aria-label={title} className="pl-1">
      <h3 className="mb-1 flex items-center justify-between pl-2 text-small font-semibold">{title} <Button size="xs" variant="ghost" className="font-normal text-muted-foreground" onClick={() => route.go({ area: "home", page: "did" })}>{more ? <><span className="tabular">{more}</span> more</> : "All"} <ArrowRight /></Button></h3>
      {rows.map((d) => <DidRow key={d.id} did={d} route={route} />)}
      {!work.did.length && <p className="px-2 text-body text-muted-foreground">Nothing yet</p>}
    </section>
  )
  const since = fresh.length > 0 && part("Since you last looked", fresh.slice(0, limit), Math.max(fresh.length - limit, 0))
  if (!narrow) return <>{since}{part("What Remy did", rest)}</>
  return since || rest.length ? <div className="space-y-3">{since}{rest.length > 0 && part("Latest", rest)}</div> : null
}

/** Reads further back as he reaches the end. */
function Older() {
  const { did, moreDid, didError } = useWork()
  const { source } = useStore()
  const end = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = end.current
    if (!el || !moreDid || typeof IntersectionObserver === "undefined") return
    const seen = new IntersectionObserver(([entry]) => { if (entry.isIntersecting) source.olderDid?.() })
    seen.observe(el)
    return () => seen.disconnect()
  }, [source, moreDid, did.length])
  return <div ref={end}>
    <InlineError message={didError} onRetry={() => source.olderDid?.()} />
    {moreDid && <Button size="xs" variant="ghost" className="rounded-full text-muted-foreground" onClick={() => source.olderDid?.()}>Show earlier</Button>}
  </div>
}

/** Everything Remy and the bots did, by day. */
export function DidView({ route }: { route: Route }) {
  const work = useWork()
  const now = useMinute()
  const [who, setWho] = useState("")
  const list = work.did.filter((d) => !who || d.agent === who)
  const days = [...new Set(list.map((d) => dayLabel(d.at, now)))]
  const agents = work.agents.filter((a) => work.did.some((d) => d.agent === a.id))
  return (
    <div className="h-full overflow-y-auto px-6 pb-10">
      <div className="mx-auto max-w-[720px]">
        <div role="tablist" aria-label="Who" className="mb-3 flex flex-wrap gap-1">
          {[{ id: "", name: "Everyone" }, ...agents].map((a) => <button key={a.id} role="tab" aria-selected={who === a.id} onClick={() => setWho(a.id)} className="flex h-7 items-center gap-1.5 rounded-full px-2.5 text-small font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 aria-selected:bg-foreground/[0.07] aria-selected:text-foreground">{"face" in a && <Face agent={a} size={16} />}{a.name}</button>)}
        </div>
        {days.map((day) => <section key={day} aria-label={day} className="mb-5"><h3 className="mb-0.5 px-2 text-small font-semibold text-muted-foreground">{day}</h3>{list.filter((d) => dayLabel(d.at, now) === day).map((d) => <DidRow key={d.id} did={d} route={route} />)}</section>)}
        {!list.length && !work.moreDid && <p className="px-2 text-body text-muted-foreground">Nothing yet</p>}
        <Older />
      </div>
    </div>
  )
}
