import { useState } from "react"
import { ChevronRight, Undo2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { clock as timeOf, dayLabel } from "@/lib/format"
import { cn } from "@/lib/utils"
import type { Did } from "@/work/model"
import { useRun, useWork } from "@/work/store"
import { agentOf, AppMark, Face, useMinute } from "./bits"
import { threadPlace, type Route } from "./route"

/** One thing done: who, what, for which mail or event, when. The reason is there when he opens it. */
export function DidRow({ did, route }: { did: Did; route: Route }) {
  const work = useWork()
  const run = useRun()
  const [open, setOpen] = useState(false)
  const thread = work.threads.find((t) => t.id === did.thread)
  const more = Boolean(did.why || thread)
  return (
    <div className="group @container/did rounded-row transition-colors duration-100 hover:bg-muted/60">
      <div className="flex items-start gap-2.5 px-2 py-1.5">
        <Face agent={agentOf(work, did.agent)} size={22} className="mt-0.5" />
        <button disabled={!more} aria-expanded={more ? open : undefined} onClick={() => setOpen(!open)} className="min-w-0 flex-1 rounded text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50">
          <span className={cn("line-clamp-2 text-body font-medium text-pretty", did.undone && "text-muted-foreground line-through decoration-faint")}>{did.text}</span>
          {did.about && <span className="flex items-center gap-1.5 text-small text-muted-foreground">{did.app && <AppMark slug={did.app} className="size-3" />}<span className="truncate">{did.about}</span></span>}
        </button>
        <span className={cn("relative shrink-0 text-small text-faint tabular", did.undo && !did.undone && "@max-[420px]/did:group-hover:hidden @max-[420px]/did:group-focus-within:hidden")}>{timeOf(did.at)}</span>
        {did.undo && !did.undone && <Button size="xs" variant="ghost" className="-my-0.5 text-muted-foreground @max-[420px]/did:sr-only @max-[420px]/did:group-hover:not-sr-only @max-[420px]/did:group-focus-within:not-sr-only" onClick={() => void run({ type: "did.undo", did: did.id })}><Undo2 /> Undo</Button>}
      </div>
      {open && more && <div className="pr-3 pb-2 pl-[42px] text-small text-pretty text-muted-foreground">{did.why}{thread && <button onClick={() => route.go(threadPlace(thread))} className="mt-1 flex items-center rounded font-medium text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/50">{thread.title}<ChevronRight className="size-3.5" /></button>}</div>}
    </div>
  )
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
        {!list.length && <p className="px-2 text-body text-muted-foreground">Nothing yet</p>}
      </div>
    </div>
  )
}
