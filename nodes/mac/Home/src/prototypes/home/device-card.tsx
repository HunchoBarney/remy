import { Button } from "@/components/ui/button"
import { useClient, useRemyState } from "@/state"
import { cn } from "@/lib/utils"
import { deviceIcon, Dot, RunDots, RunLine, ScreenSlot, statusOf } from "./parts"
import { runsOn, type Device } from "./data"

/** A device as a card: who it is, whether it's on, its screen, and the agents acting on it. */
export function DeviceCard({ d, screen = true, className }: { d: Device; screen?: boolean; className?: string }) {
  const client = useClient()
  const { runs } = useRemyState()
  const on = runsOn(runs, d)
  const stuck = on.find((r) => r.stuck)
  const Icon = deviceIcon[d.kind]
  return (
    <div className={cn("rounded-[12px] border bg-card p-2.5 shadow-[0_1px_2px_rgb(0_0_0/0.04)]", d.online === false && "opacity-70", className)}>
      <div className="flex items-center gap-2.5">
        <span className="grid size-7 shrink-0 place-items-center rounded-[8px] bg-muted"><Icon className="size-4 text-foreground/75" strokeWidth={1.75} /></span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-body font-medium">{d.here ? d.model : d.name}{d.here && <span className="font-normal text-muted-foreground"> · this Mac</span>}</p>
          <p className="flex items-center gap-1.5 text-meta text-muted-foreground"><Dot on={d.online} /><span className="truncate">{statusOf(d, runs)}</span>{d.battery !== undefined && <span className="shrink-0 tabular text-faint">· {d.battery}%</span>}</p>
        </div>
        <RunDots runs={on} />
      </div>
      {screen && <ScreenSlot d={d} runs={runs} className="mt-2.5" />}
      {on.length > 0 && <div className="mt-1.5 -mb-1">{on.map((r) => <RunLine key={r.id} run={r} />)}</div>}
      {stuck && (
        <div className="mt-1.5 flex gap-1.5">
          <Button size="xs" className="rounded-full px-3 active:scale-[0.97]" onClick={() => client.send({ type: "open", target: stuck.app }, "run-" + stuck.id)}>Take over</Button>
          <Button size="xs" variant="outline" className="rounded-full px-3 active:scale-[0.97]" onClick={() => client.ask("Try another way: " + stuck.title)}>Try another way</Button>
        </div>
      )}
    </div>
  )
}
