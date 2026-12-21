import { useState } from "react"
import { Button } from "@/components/ui/button"
import { ago } from "@/lib/format"
import { cn } from "@/lib/utils"
import type { Request } from "@/work/model"
import { useRun, useWork } from "@/work/store"
import { agentOf, Face, useMinute } from "./bits"
import { threadPlace, type Route } from "./route"

/** One "needs you", the same card in Inbox, Home and the conversation that asked. */
export function RequestCard({ request, route, inThread }: { request: Request; route: Route; inThread?: boolean }) {
  const work = useWork()
  const run = useRun()
  const now = useMinute()
  const [other, setOther] = useState("")
  const agent = agentOf(work, request.agent)
  const thread = work.threads.find((t) => t.id === request.thread)
  const answer = (value: string) => void run({ type: "request.answer", request: request.id, answer: value })
  return (
    <article aria-label={request.title} className="rounded-[14px] border bg-card p-3 shadow-[0_1px_2px_rgb(0_0_0/0.04)]">
      <div className="flex items-center gap-2 text-small text-muted-foreground">
        <Face agent={agent} size={18} />
        <span className="font-medium text-foreground">{agent?.name}</span>
        {!inThread && thread && <button className="min-w-0 truncate rounded outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50" onClick={() => route.go(threadPlace(thread))}>{thread.title}</button>}
        <span className="ml-auto shrink-0 tabular">{ago(request.at, now)}</span>
      </div>
      <p className="mt-1.5 text-body font-medium text-pretty">{request.title}</p>
      {request.detail && <p className={cn("mt-1 text-body text-pretty text-muted-foreground", request.kind === "send" && "rounded-lg bg-muted/60 px-2.5 py-1.5 text-foreground/85", request.kind === "command" && "font-mono text-small wrap-anywhere")}>{request.detail}</p>}
      <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
        {request.options ? <>
          {request.options.map((o, i) => <Button key={o} size="sm" variant={i ? "pill" : "default"} className="rounded-full px-3" onClick={() => answer(o)}>{o}</Button>)}
          <form className="min-w-32 flex-1" onSubmit={(e) => { e.preventDefault(); if (other.trim()) answer(other.trim()) }}>
            <input aria-label="Something else" placeholder="Something else" value={other} onChange={(e) => setOther(e.target.value)} className="h-7 w-full rounded-full bg-muted/60 px-3 text-body outline-none focus-visible:ring-2 focus-visible:ring-ring/50" />
          </form>
        </> : <>
          <Button size="sm" variant={request.kind === "delete" ? "destructive" : "default"} className="rounded-full px-3.5" onClick={() => answer("yes")}>{request.yes}</Button>
          <Button size="sm" variant="ghost" className="rounded-full px-3" onClick={() => answer("no")}>Not now</Button>
          {!inThread && thread && <Button size="sm" variant="ghost" className="ml-auto rounded-full px-3 text-muted-foreground" onClick={() => route.go(threadPlace(thread))}>Open</Button>}
        </>}
      </div>
    </article>
  )
}
