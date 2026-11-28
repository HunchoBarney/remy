import { useEffect, useState, type CSSProperties, type ReactNode } from "react"
import { motion } from "motion/react"
import NumberFlow from "@number-flow/react"
import { QRCodeSVG } from "qrcode.react"
import { Check, Eye, Laptop, MessageSquareText, Monitor, Plus, Smartphone, Square, Tv, type LucideIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { DetailCard } from "@/components/detail-card"
import { AppLogo } from "@/components/app-logo"
import { AppBrowser } from "@/components/app-browser"
import { CuaCursor } from "@/components/cua-cursor"
import { TVSetup } from "@/components/tv-setup"
import { PressRow, RowActions } from "@/components/press-row"
import { ShimmerText } from "@/vendor/boardui/agent-log"
import { PLANS, TRIAL, isPaused, planName, planPercent, renewsOn, resetsAt } from "@/lib/plans"
import { morphId, openDetail } from "@/lib/detail"
import { clock as timeOf } from "@/lib/format"
import { clock } from "@/lib/clock"
import { cn } from "@/lib/utils"
import { agentColors, spring, useClient, useRemyState } from "@/state"
import type { Run } from "@/bridge/types"
import { runsOn, useDevices, type Device, type DeviceKind } from "./data"

export const deviceIcon: Record<DeviceKind, LucideIcon> = { mac: Laptop, windows: Monitor, ios: Smartphone, tv: Tv }
export const addDevice = { kind: "device", id: "add" } as const

export function Dot({ on, className }: { on: boolean | null; className?: string }) {
  return <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", on === null ? "bg-faint/60" : on ? "bg-lime-500 shadow-[0_0_0_2px_color-mix(in_oklab,var(--color-lime)_25%,transparent)]" : "bg-faint", className)} />
}

export function statusOf(d: Device, runs: Run[]) {
  if (d.online === null) return "Can't check"
  if (!d.online) return "Asleep"
  const on = runsOn(runs, d)
  if (on.length && !d.here) return on.length === 1 ? (on[0].app ?? "Working") : on.length + " agents"
  return d.now ?? "Online"
}

export function RunDots({ runs }: { runs: Run[] }) {
  const all = useRemyState().runs
  if (!runs.length) return null
  return (
    <span className="flex shrink-0 items-center -space-x-1" aria-label={runs.length + " running"}>
      {runs.slice(0, 4).map((r) => <CuaCursor key={r.id} color={agentColors[(r.slot ?? all.indexOf(r)) % agentColors.length]} size={14} />)}
    </span>
  )
}

/** One agent on one line: its cursor, its label, what it's doing, Stop. */
export function RunLine({ run }: { run: Run }) {
  const client = useClient()
  const { runs } = useRemyState()
  const color = agentColors[(run.slot ?? runs.indexOf(run)) % agentColors.length]
  return (
    <div className="flex min-w-0 items-center gap-2 py-1 text-small">
      <CuaCursor color={color} size={14} className="-mt-1 shrink-0" />
      {run.label && <span className="agent-tag shrink-0 text-meta" style={{ "--c": color } as CSSProperties}>{run.label}</span>}
      <span className={cn("min-w-0 flex-1 truncate", run.stuck ? "text-coral" : "text-muted-foreground")}>{run.stuck ? "Stuck · " + run.app : run.step ? <ShimmerText>{run.step}</ShimmerText> : run.title}</span>
      <RowActions><Button size="icon-xs" variant="ghost" aria-label={"Stop " + (run.label ?? run.title)} className="rounded-full text-faint hover:text-foreground" onClick={() => client.send({ type: "stop", run: run.id }, "run-" + run.id)}><Square className="size-2.5 fill-current" /></Button></RowActions>
    </div>
  )
}

/** Where the device's screen will show (the sibling screens thread). Today: the agent's last frame, or what the TV is playing; otherwise a quiet placeholder. */
export function ScreenSlot({ d, runs, className, always }: { d: Device; runs: Run[]; className?: string; always?: boolean }) {
  const Icon = deviceIcon[d.kind]
  const frame = runsOn(runs, d).find((r) => r.frame)?.frame
  const tv = d.kind === "tv" && d.online && d.now
  if (!always && !frame && !tv) {
    if (d.here || !d.online) return null
    return (
      <div className={cn("flex h-7 items-center gap-1.5 rounded-[8px] bg-muted/60 px-2 text-meta text-muted-foreground", className)}>
        <Eye className="size-3.5 text-faint" /> <span className="flex-1">Live view</span><span className="text-faint">Soon</span>
      </div>
    )
  }
  return (
    <div className={cn("relative overflow-hidden rounded-[8px] border bg-muted/60", always ? "aspect-[16/10]" : "h-[92px]", className)}>
      {frame && d.online ? <img src={frame} alt="" className="size-full object-cover object-top" draggable={false} /> : (
        <div className={cn("grid size-full place-items-center", tv && "bg-[#0e1118] text-white/80")}>
          {tv ? <span className="flex items-center gap-1.5 text-small font-medium"><AppLogo src={"https://logos.composio.dev/api/youtube"} name={d.now!} className="size-4 rounded" />{d.now}</span> : <Icon className="size-5 text-faint" strokeWidth={1.5} />}
        </div>
      )}
      {d.online && !d.here && <span className="absolute right-1.5 bottom-1.5 rounded-full bg-black/55 px-1.5 py-px text-[9.5px] font-medium text-white/90 backdrop-blur">Live view soon</span>}
    </div>
  )
}

const kinds: { kind: DeviceKind | "pc"; name: string; how: string }[] = [
  { kind: "mac", name: "This Mac", how: "MacBook Pro" },
  { kind: "ios", name: "iPhone", how: "Scan a code" },
  { kind: "windows", name: "PC or another Mac", how: "Type a code" },
  { kind: "tv", name: "TV", how: "Finds it on your Wi-Fi" },
]

function LinkCode() {
  const [left, setLeft] = useState(600)
  useEffect(() => { const t = setInterval(() => setLeft((s) => Math.max(0, s - 1)), 1000); return () => clearInterval(t) }, [])
  const code = "K7Q 4MX"
  return (
    <div>
      <p className="text-small text-muted-foreground">On the PC or the other Mac, open Remy and type this code.</p>
      <p className="mt-4 font-mono text-[28px] font-semibold tracking-[0.18em] tabular" aria-label={code.split("").join(" ")}>{left ? code : "——— ———"}</p>
      <p className={cn("mt-2 text-small tabular", left < 60 ? "text-coral" : "text-faint")}>{left ? "Expires in " + Math.floor(left / 60) + ":" + String(left % 60).padStart(2, "0") : "Expired"}</p>
      {!left && <Button size="sm" variant="outline" className="mt-3 rounded-full" onClick={() => setLeft(600)}>New code</Button>}
    </div>
  )
}

/** JARA-103's approved "Add a device" panel, mounted as Home's detail card, with JARA-128's TV setup inside it. */
export function AddDeviceCard({ open, container }: { open: boolean; container: HTMLElement | null }) {
  const devices = useDevicesForCard()
  const has = (k: DeviceKind) => devices.some((d) => d.kind === k)
  const [pick, setPick] = useState<DeviceKind>(() => (["ios", "tv"] as const).find((k) => !has(k)) ?? "windows")
  return (
    <DetailCard open={open} onOpenChange={(o) => !o && openDetail(null)} container={container} layoutId={morphId(addDevice)} title="Add a device">
      <div className="grid grid-cols-[176px_minmax(0,1fr)] gap-3">
        <div className="flex flex-col gap-1.5">
          {kinds.map((k) => {
            const kind = k.kind as DeviceKind
            const Icon = deviceIcon[kind]
            const done = has(kind) && kind !== "windows"
            return (
              <button key={k.kind} disabled={kind === "mac"} onClick={() => setPick(kind)} aria-pressed={pick === kind} className={cn("flex h-[52px] items-center gap-2.5 rounded-[10px] border bg-card px-2.5 text-left outline-none transition-[border-color,box-shadow,transform] duration-150 active:scale-[0.98] focus-visible:ring-2 focus-visible:ring-ring/50 disabled:active:scale-100", pick === kind ? "border-blue shadow-[0_0_0_1px_var(--color-blue)]" : "hover:border-[var(--border-strong)]")}>
                <Icon className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.75} />
                <span className="min-w-0 flex-1"><span className="block truncate text-small font-medium">{k.name}</span><span className="block truncate text-meta text-muted-foreground">{done && kind !== "mac" ? "Added" : k.how}</span></span>
                {(kind === "mac" || done) && <Check className="size-3.5 shrink-0 text-lime-600" />}
              </button>
            )
          })}
        </div>
        <div className="min-h-[226px] rounded-[12px] border bg-card p-4">
          {pick === "ios" && (
            <div>
              <p className="text-body font-medium">Add your iPhone</p>
              <p className="mt-1 text-small text-muted-foreground">Point the iPhone's camera here, then tap Open in Remy. The code fills itself in.</p>
              <QRCodeSVG value="https://heyremy.net/link#K7Q4MX" size={120} className="mt-3 rounded-md bg-white p-1.5" />
            </div>
          )}
          {pick === "windows" && <LinkCode />}
          {pick === "tv" && <TVSetup onDone={() => setPick("ios")} />}
        </div>
      </div>
    </DetailCard>
  )
}

function useDevicesForCard() { return useDevices() ?? [] }

/** The plan this month as one number and a bar, from JARA-153's usage: amber from 80%, coral when used up. Hidden without a plan. */
export function PlanMeter({ compact, className }: { compact?: boolean; className?: string }) {
  const { usage, loaded } = useRemyState()
  if (!loaded.node) return <Skeleton className={cn("h-[54px] rounded-[12px]", className)} />
  if (!usage) return null
  const percent = planPercent(usage)
  const paused = isPaused(usage)
  const top = usage.plan === PLANS[PLANS.length - 1].id
  const upgrade = !top && (usage.plan === TRIAL.id || percent >= 80)
  const detail = { kind: "plan", id: paused ? "paused" : "change" } as const
  return (
    <PressRow label={planName(usage.plan) + ", " + percent + "% used"} detail={detail} className={cn("flex-col items-stretch gap-0", compact ? "px-2.5 py-2" : "px-3 py-2.5", className)}>
      <div className="flex items-baseline gap-2">
        <span className="min-w-0 flex-1 truncate text-small font-medium">{planName(usage.plan)}</span>
        <NumberFlow value={percent} suffix="%" className={cn("text-body font-semibold tabular", paused ? "text-coral" : percent >= 80 && "text-amber-600 dark:text-amber-400")} />
      </div>
      <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-muted" aria-hidden>
        <motion.div className={cn("h-full origin-left rounded-full transition-colors duration-300", paused ? "bg-coral" : percent >= 80 ? "bg-amber-500" : "bg-blue")} initial={false} animate={{ scaleX: percent / 100 }} transition={spring} />
      </div>
      <div className="mt-1.5 flex items-center gap-2 text-meta text-muted-foreground">
        <span className="min-w-0 flex-1 truncate tabular">{paused ? "Big jobs wait until " : "Resets "}{renewsOn(resetsAt(usage.month))}</span>
        {upgrade && <span className="shrink-0 font-medium text-foreground">Upgrade</span>}
      </div>
    </PressRow>
  )
}

export function AppsStrip({ className, max = 8, stacked }: { className?: string; max?: number; stacked?: boolean }) {
  const { apps, loaded } = useRemyState()
  const [browse, setBrowse] = useState(false)
  if (!loaded.apps) return <Skeleton className={cn("h-8 rounded-full", className)} />
  const broken = apps.filter((a) => a.status !== "connected")
  return (
    <div className={cn("flex min-w-0 items-center gap-2", stacked && "flex-wrap", className)}>
      <div className={cn("flex shrink-0 items-center -space-x-1", stacked && "w-full")}>
        {apps.slice(0, max).map((a) => (
          <span key={a.slug} title={a.name + (a.status === "connected" ? "" : " · sign in again")} className="relative grid size-7 place-items-center rounded-full border bg-card">
            <AppLogo src={a.logo} name={a.name} className="size-4 rounded-[4px]" />
            {a.status !== "connected" && <span className="absolute -top-px -right-px size-2 rounded-full bg-amber-500 shadow-[0_0_0_1.5px_var(--card)]" />}
          </span>
        ))}
      </div>
      <span className="min-w-0 flex-1 truncate text-small text-muted-foreground">{apps.length ? (broken.length ? broken[0].name + " needs you" : apps.length + " apps") : "No apps yet"}</span>
      <Button size="xs" variant={apps.length ? "ghost" : "pill"} className="shrink-0 rounded-full text-muted-foreground" onClick={() => setBrowse(true)}><Plus /> {apps.length ? "Add" : "Connect apps"}</Button>
      <AppBrowser open={browse} onOpenChange={setBrowse} />
    </div>
  )
}

export function FeedbackButton({ className, label = "Send feedback" }: { className?: string; label?: string }) {
  return <Button size="xs" variant="ghost" className={cn("rounded-full text-muted-foreground", className)} onClick={() => window.dispatchEvent(new Event("remy:feedback"))}><MessageSquareText /> {label}</Button>
}

export function AddDeviceButton({ variant = "row", className }: { variant?: "row" | "tile" | "pill"; className?: string }) {
  const press = () => openDetail(addDevice)
  if (variant === "pill") return <Button data-morph={morphId(addDevice)} size="xs" variant="ghost" className={cn("rounded-full text-muted-foreground", className)} onClick={press}><Plus /> Add a device</Button>
  return (
    <button data-morph={morphId(addDevice)} onClick={press} className={cn("flex items-center justify-center gap-1.5 rounded-[12px] border border-dashed text-small text-muted-foreground outline-none transition-colors duration-150 hover:border-[var(--border-strong)] hover:bg-muted/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 active:scale-[0.99]", variant === "tile" ? "min-h-[72px]" : "h-10", className)}>
      <Plus className="size-3.5" /> Add a device
    </button>
  )
}

/** Today across: hours 8 AM to 10 PM, each event where it falls, a line at now. */
export function DayStrip({ className }: { className?: string }) {
  const { calendar, agenda, loaded } = useRemyState()
  const now = clock()
  const start = new Date(now); start.setHours(0, 0, 0, 0)
  const first = 8, last = 22
  const x = (ms: number) => Math.min(100, Math.max(0, (((ms - start.getTime()) / 3_600_000 - first) / (last - first)) * 100))
  const colors = new Map((calendar?.calendars ?? []).map((c) => [c.id, c.color]))
  const end = start.getTime() + 86_400_000
  const events = (calendar?.events ?? []).filter((e) => !e.all_day && e.start < end && e.end > start.getTime())
  const list = events.length ? events : agenda.filter((a) => a.kind === "event" && a.at >= start.getTime() && a.at < end).map((a) => ({ id: a.id, title: a.title, start: a.at, end: a.end ?? a.at + 1_800_000, calendar: "" }))
  const lanes: number[] = []
  const placed = [...list].sort((a, b) => a.start - b.start).map((e) => {
    let lane = lanes.findIndex((t) => t <= e.start)
    if (lane === -1) { lane = lanes.length; lanes.push(e.end) } else lanes[lane] = e.end
    return { e, lane }
  })
  const rows = Math.max(1, Math.min(3, lanes.length))
  if (loaded.node && !list.length) return <p className={cn("py-1 text-small text-muted-foreground", className)}>Nothing on the calendar today</p>
  return (
    <div className={cn("relative", className)} aria-label="Today">
      <div className="relative" style={{ height: rows * 30 + 4 }}>
        {!loaded.node && <Skeleton className="absolute inset-0 rounded-row" />}
        {placed.filter((p) => p.lane < 3).map(({ e, lane }) => {
          const color = colors.get(e.calendar) ?? "#507EEC"
          const left = x(e.start), right = x(e.end)
          return (
            <PressRow key={e.id} label={e.title + " at " + timeOf(e.start)} detail={{ kind: "event", id: e.id }} className={cn("absolute h-[26px] items-center gap-1 overflow-hidden border-l-[3px] px-1.5 py-0", e.end < now && "opacity-55")} style={{ left: left + "%", width: "calc(" + Math.max(right - left, 3) + "% - 2px)", top: lane * 30, background: "color-mix(in oklab, " + color + " 14%, var(--background))", borderLeftColor: color, borderRadius: 6 }}>
              {right - left >= 9 && <span className="truncate text-meta font-medium">{e.title}</span>}
            </PressRow>
          )
        })}
        <span aria-hidden className="pointer-events-none absolute -top-1 -bottom-1 w-[1.5px] bg-coral" style={{ left: x(now) + "%" }}><span className="absolute -top-1 -left-[3px] size-2 rounded-full bg-coral" /></span>
      </div>
      <div className="mt-1.5 flex justify-between text-[10px] text-faint tabular" aria-hidden>
        {[8, 10, 12, 14, 16, 18, 20, 22].map((h) => <span key={h}>{h === 12 ? "12 PM" : h > 12 ? h - 12 + (h === 22 ? " PM" : "") : h + (h === 8 ? " AM" : "")}</span>)}
      </div>
    </div>
  )
}

export function Card({ title, action, children, className, style }: { title?: string; action?: ReactNode; children: ReactNode; className?: string; style?: CSSProperties }) {
  return (
    <section aria-label={title} style={style} className={cn("material flex min-h-0 flex-col rounded-[16px] border bg-card/80 p-3 shadow-[0_1px_2px_rgb(0_0_0/0.04)] backdrop-blur-xl", className)}>
      {title && (
        <div className="mb-1.5 flex h-6 shrink-0 items-center justify-between gap-2 px-0.5">
          <h2 className="text-small font-medium text-muted-foreground">{title}</h2>
          {action}
        </div>
      )}
      {children}
    </section>
  )
}

export { runsOn }
export const countLabel = (n: number) => <NumberFlow value={n} />

/** The plan tile only when there's a plan to show. */
export function PlanTile({ className }: { className?: string }) {
  const { usage, loaded } = useRemyState()
  if (loaded.node && !usage) return null
  return <Card className={cn("p-1", className)}><PlanMeter /></Card>
}

/** The plan meter on its own strip, only when there's a plan. */
export function PlanFooter({ className }: { className?: string }) {
  const { usage, loaded } = useRemyState()
  if (loaded.node && !usage) return null
  return <div className={className}><PlanMeter compact /></div>
}
