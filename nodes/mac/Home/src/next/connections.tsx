import { useState } from "react"
import { Plus } from "lucide-react"
import { AppBrowser } from "@/components/app-browser"
import { Button } from "@/components/ui/button"
import { useWhoopApp } from "@/components/whoop"
import { cn } from "@/lib/utils"
import { useClient } from "@/state"
import type { Access, Connection } from "@/work/model"
import { useRun, useWork } from "@/work/store"
import { AppMark, Face } from "./bits"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"

const levels: { value?: Access; label: string }[] = [{ label: "Off" }, { value: "read", label: "Read" }, { value: "act", label: "Read and act" }]
function Allowed({ connection }: { connection: Connection }) {
  const work = useWork()
  const run = useRun()
  const using = work.agents.filter((a) => connection.allowed[a.id])
  return (
    <Popover>
      <PopoverTrigger asChild><button aria-label={"Who may use " + connection.account} className="flex h-8 items-center gap-1 rounded-full px-1.5 outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50">{using.map((a) => <Face key={a.id} agent={a} size={20} />)}<Plus className="ml-0.5 size-3.5 text-muted-foreground" /></button></PopoverTrigger>
      <PopoverContent align="end" className="w-[340px] gap-0 p-1.5">
        {work.agents.map((a) => (
          <div key={a.id} className="flex h-9 items-center gap-2 px-1.5 text-body">
            <Face agent={a} size={20} /><span className="min-w-0 flex-1 truncate">{a.name}</span>
            <div role="radiogroup" aria-label={a.name} className="flex rounded-full bg-muted p-0.5">
              {levels.map((l) => { const on = connection.allowed[a.id] === l.value; return <button key={l.label} role="radio" aria-checked={on} disabled={a.id === "remy" && !l.value} onClick={() => void run({ type: "connection.allow", connection: connection.id, agent: a.id, access: l.value })} className={cn("h-6 rounded-full px-2 text-meta font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-30", on ? "bg-background text-foreground shadow-xs" : "text-muted-foreground")}>{l.label}</button> })}
            </div>
          </div>
        ))}
      </PopoverContent>
    </Popover>
  )
}

/** Every account once, and who may use it. */
export function Connections() {
  const client = useClient()
  const work = useWork()
  const whoop = useWhoopApp()
  const [adding, setAdding] = useState(false)
  return (
    <section aria-label="Connections" className="rounded-[16px] border bg-card">
      {work.connections.map((c) => (
        <div key={c.id} className="flex min-h-[52px] items-center gap-3 border-b px-3.5 py-1.5 last:border-0">
          <AppMark slug={c.slug} className="size-6" />
          <span className="min-w-0 flex-1"><span className="block truncate text-body font-medium">{c.app}</span><span className="block truncate text-small text-muted-foreground">{c.account}</span></span>
          {c.status !== "connected" ? <Button size="xs" variant="pill" className="rounded-full px-2.5" onClick={() => client.connectApp(c.slug)}>Reconnect</Button> : <Allowed connection={c} />}
        </div>
      ))}
      <button disabled={work.offline} onClick={() => setAdding(true)} className="flex h-11 w-full items-center gap-3 rounded-b-[16px] px-3.5 text-body outline-none hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring/50"><span className="grid size-6 place-items-center"><Plus className="size-4" /></span> Connect an app</button>
      <AppBrowser open={adding} onOpenChange={setAdding} personal={whoop} />
    </section>
  )
}
