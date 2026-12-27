import { ChevronRight, Folder } from "lucide-react"
import { useCallback, useLayoutEffect, useRef } from "react"
import type { Device } from "@/bridge/types"
import { deviceRunner } from "@/lib/computer-names"
import { ago } from "@/lib/format"
import { DevicesView } from "@/views/devices"
import { Group, Row } from "@/views/settings"
import { live, type Thread } from "@/work/model"
import { useWork } from "@/work/store"
import { codingStatus, useComputers } from "./computer"
import { projectChoice } from "./nav"
import { stateWords, useMinute } from "./bits"
import { addDevice, threadPlace, usePlace, type Route } from "./route"

const engineNames: Record<string, string> = { codex: "Codex", claude: "Claude" }

export function Devices({ route }: { route: Route }) {
  const computers = useComputers((id, part) => <Work here={id} route={route} showConnection={part} />)
  const place = usePlace(route)
  const adding = { on: place.area === "devices" && place.page === "add", set: (on: boolean) => route.go(on ? addDevice : { area: "devices" }) }
  return <DevicesView computers={computers} adding={adding} more={(device: Device) => <Work here={deviceRunner(device.id)} route={route} showConnection />} />
}

function taskStatus(task: Thread, current: boolean, online: boolean) {
  const state = task.state && stateWords[task.state]
  const detail = task.step && state && !live(task.state) && task.step !== state ? state + " · " + task.step : task.step
  const reported = detail && (current ? detail : "Last reported: " + detail)
  if (task.state === "running" && (!current || !online || task.lost)) {
    return reported && (task.lost || task.stopping) ? "Progress unconfirmed · " + reported : "Progress unconfirmed"
  }
  if (reported) return reported
  if (task.state === "queued" && current && !online) return "Waiting for this computer"
  return state
}

const row = "flex w-full items-center gap-3 px-3.5 py-2.5 text-left outline-none hover:bg-muted/50 focus-visible:bg-muted first:rounded-t-[16px] last:rounded-b-[16px]"

type TaskFocus = { moved?: string; rows: Map<string, HTMLButtonElement> }

function TaskRow({ id, title, status, open, focus }: { id: string; title: string; status: string; open: () => void; focus: TaskFocus }) {
  const attach = useCallback((button: HTMLButtonElement | null) => {
    if (!button) return
    focus.rows.set(id, button)
    return () => {
      if (button.ownerDocument.activeElement === button) focus.moved = id
      if (focus.rows.get(id) === button) focus.rows.delete(id)
    }
  }, [focus, id])
  return (
    <button ref={attach} onClick={open} className={row}>
      <span className="min-w-0 flex-1">
        <span className="block wrap-anywhere text-body font-medium">{title}</span>
        <span className="block wrap-anywhere text-small text-muted-foreground">{status}</span>
      </span>
      <ChevronRight aria-hidden className="size-3.5 shrink-0 text-faint" />
    </button>
  )
}

function Work({ here, route, showConnection }: { here: string; route: Route; showConnection: boolean }) {
  const work = useWork()
  const now = useMinute()
  const focus = useRef<TaskFocus>({ rows: new Map() })
  useLayoutEffect(() => {
    const { moved, rows } = focus.current
    focus.current.moved = undefined
    const next = moved && rows.get(moved)
    if (next && next.ownerDocument.activeElement === next.ownerDocument.body) next.focus()
  })
  const computer = work.computers.find((c) => c.id === here)
  const device = work.codingDevices?.[here] ?? computer
  const threads = work.threads.filter((t) => t.runner_id === here).sort((a, b) => b.at - a.at)
  const pending = threads.filter((t) => live(t.state))
  const recent = threads.filter((t) => !live(t.state)).slice(0, 5)
  if (!device && !threads.length) return null

  const current = Boolean(device) && !work.offline && !work.syncing && !work.loading && (!computer || work.adds === "now")
  const online = device?.online === true
  const connection = codingStatus(device, current)
  const tools = device?.engines.map((e) => engineNames[e] ?? e).join(", ")
  const seen = current && !online && device?.seen_at ? "Last seen " + ago(device.seen_at, now) : undefined
  const reconnect = connection === "Offline" && (device?.kind === "mac" ? "Wake this Mac and open Remy." : device?.kind === "pc" ? "Wake this PC and make sure Docker Desktop is running." : undefined)
  const folders = work.codingDevices?.[here]?.folders ?? []
  const task = (t: Thread) => (
    <TaskRow key={t.id} id={t.id} title={t.title} status={taskStatus(t, current, online) ?? ago(t.at, now)} open={() => route.go(threadPlace(t))} focus={focus.current} />
  )

  return (
    <>
      <Group title="Coding">
        {showConnection && <Row label={connection} hint={seen}>{null}</Row>}
        {reconnect && <Row label={reconnect} hint={!showConnection ? seen : undefined}>{null}</Row>}
        {!showConnection && !reconnect && seen && <Row label={seen}>{null}</Row>}
        {device && <Row label={tools ? (current && online ? "Tools: " : "Last reported tools: ") + tools : "No coding tools reported"} hint={tools && device.parallel > 0 ? (device.parallel === 1 ? "1 task at a time" : "Up to " + device.parallel + " tasks at once") : undefined}>{null}</Row>}
      </Group>
      {folders.length > 0 && <Group title={current && online ? "Folders" : "Last reported folders"}>{folders.map(({ folder, name }) => {
        const projects = work.projects.filter((p) => p.folders?.some((f) => f.runner === here && f.folder === folder))
        const project = projects.length === 1 ? projects[0] : undefined
        const label = <>
          <Folder aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1">
            <span className="block wrap-anywhere text-body font-medium">{name}</span>
            {project && project.name !== name && <span className="block wrap-anywhere text-small text-muted-foreground">{project.name}</span>}
          </span>
        </>
        return project
          ? <button key={folder} onClick={() => { projectChoice.set(project.id); route.go({ area: "code" }) }} className={row}>{label}<ChevronRight aria-hidden className="size-3.5 shrink-0 text-faint" /></button>
          : <div key={folder} className="flex items-center gap-3 px-3.5 py-2.5">{label}</div>
      })}</Group>}
      {pending.length > 0 && <Group title="Active tasks">{pending.map(task)}</Group>}
      {recent.length > 0 && <Group title="Recent tasks">{recent.map(task)}</Group>}
    </>
  )
}
