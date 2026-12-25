import { cn } from "@/lib/utils"
import type { Access, Connection } from "@/work/model"
import { useRun, useWork } from "@/work/store"
import { Face } from "./bits"

const levels: { value?: Access; label: string }[] = [{ label: "Off" }, { value: "read", label: "Read" }, { value: "act", label: "Read and act" }]

/** Who may use one account, and how far. */
export function Allowed({ connection }: { connection: Connection }) {
  const work = useWork()
  const run = useRun()
  return (
    <section aria-label={"Who may use " + connection.account}>
      <h3 className="flex h-7 items-center px-1.5 text-small font-medium text-muted-foreground">Who may use it</h3>
      {work.agents.map((a) => (
        <div key={a.id} className="flex h-9 items-center gap-2 px-1.5 text-body">
          <Face agent={a} size={20} /><span className="min-w-0 flex-1 truncate">{a.name}</span>
          <div role="radiogroup" aria-label={a.name} className="flex rounded-full bg-muted p-0.5">
            {levels.map((l) => { const on = connection.allowed[a.id] === l.value; return <button key={l.label} role="radio" aria-checked={on} disabled={a.id === "remy" && !l.value} onClick={() => void run({ type: "connection.allow", connection: connection.id, agent: a.id, access: l.value })} className={cn("h-6 rounded-full px-2 text-small font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-30", on ? "bg-background text-foreground shadow-xs" : "text-muted-foreground")}>{l.label}</button> })}
          </div>
        </div>
      ))}
    </section>
  )
}
