import { ChevronRight, Folder, GitBranch } from "lucide-react"
import type { Device } from "@/bridge/types"
import { deviceRunner } from "@/lib/computer-names"
import { ago } from "@/lib/format"
import { DevicesView } from "@/views/devices"
import { Group } from "@/views/settings"
import { live } from "@/work/model"
import { useWork } from "@/work/store"
import { useComputers } from "./computer"
import { projectChoice } from "./nav"
import { agentOf, Dot, Face, statusOf, useMinute } from "./bits"
import { addDevice, threadPlace, usePlace, type Route } from "./route"

export function Devices({ route }: { route: Route }) {
  const computers = useComputers((id) => <Work here={id} route={route} />)
  const place = usePlace(route)
  const adding = { on: place.area === "devices" && place.page === "add", set: (on: boolean) => route.go(on ? addDevice : { area: "devices" }) }
  return <DevicesView computers={computers} adding={adding} more={(device: Device) => <Work here={deviceRunner(device.id)} route={route} />} />
}

/** The coding work that runs on a computer, and the projects it holds. */
function Work({ here, route }: { here: string; route: Route }) {
  const work = useWork()
  const now = useMinute()
  const threads = work.threads.filter((t) => t.runner_id === here).sort((a, b) => Number(live(b.state)) - Number(live(a.state)) || b.at - a.at).slice(0, 5)
  const projects = work.projects.flatMap((p) => { const folder = p.folders?.find((f) => f.runner === here); return folder ? [{ ...p, path: folder.name }] : [] })
  const row = "flex w-full items-center gap-3 px-3.5 py-2.5 text-left outline-none hover:bg-muted/50 focus-visible:bg-muted first:rounded-t-[16px] last:rounded-b-[16px]"
  return (
    <>
      {threads.length > 0 && <Group title="Coding">{threads.map((t) => (
        <button key={t.id} onClick={() => route.go(threadPlace(t))} className={row}>
          <Face agent={agentOf(work, t.agent)} size={24} />
          <span className="min-w-0 flex-1"><span className="block truncate text-body font-medium">{t.title}</span><span className="flex items-center gap-1.5 text-small text-muted-foreground">{t.state && <Dot state={t.state} />}<span className="min-w-0 truncate">{live(t.state) || t.state === "failed" ? statusOf(t) : t.branch ?? ago(t.at, now)}</span></span></span>
          {t.added !== undefined && <span className="shrink-0 text-small tabular"><span className="text-event-green">+{t.added}</span> <span className="text-event-red">−{t.removed}</span></span>}
          <ChevronRight className="size-3.5 shrink-0 text-faint" />
        </button>
      ))}</Group>}
      {projects.length > 0 && <Group title="Projects">{projects.map((p) => (
        <button key={p.id} onClick={() => { projectChoice.set(p.id); route.go({ area: "code" }) }} className={row}>
          <Folder className="size-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate text-body font-medium">{p.name}</span>
          <span className="min-w-0 truncate text-small text-muted-foreground">{p.path}</span>
          <span className="flex shrink-0 items-center gap-1 font-mono text-small text-muted-foreground"><GitBranch className="size-3" />{p.branch}</span>
        </button>
      ))}</Group>}
    </>
  )
}
