import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react"
import { AnimatePresence, motion, useReducedMotionConfig } from "motion/react"
import NumberFlow from "@number-flow/react"
import { Plus } from "lucide-react"
import { RemyCharacter } from "@/components/remy-character"
import { useCharacterState } from "@/components/status-line"
import { Composer } from "@/components/composer"
import { AppLogo } from "@/components/app-logo"
import { Skeleton } from "@/components/ui/skeleton"
import { useNextEvent } from "@/components/next-up"
import { morphId, openDetail } from "@/lib/detail"
import { clock as timeOf } from "@/lib/format"
import { clock } from "@/lib/clock"
import { cn } from "@/lib/utils"
import { useRemyState } from "@/state"
import type { View } from "@/shell"
import { arms, kindOf, useDevices, type DeviceKind, type Seen } from "./data"
import { DeviceShape, Screen, scale } from "./shapes"
import { addDevice, AppsStrip, FeedbackButton, PlanMeter } from "./parts"
import { setDither } from "./chrome"

type Pos = "top" | "right" | "bottom" | "left" | "tr" | "br" | "bl" | "tl"
const cardinal: Record<DeviceKind, Pos> = { tv: "top", windows: "right", mac: "bottom", ios: "left" }
const kindAt: Partial<Record<Pos, DeviceKind>> = { top: "tv", right: "windows", bottom: "mac", left: "ios" }
const area: Record<Pos, string> = { top: "1 / 2", right: "2 / 3", bottom: "3 / 2", left: "2 / 1", tr: "1 / 3", br: "3 / 3", bl: "3 / 1", tl: "1 / 1" }
const diagonals: Pos[] = ["tr", "br", "bl", "tl"]
const addName: Record<DeviceKind, string> = { tv: "Add a TV", windows: "Add a PC", mac: "Add a Mac", ios: "Add your iPhone" }

/** Each device takes the arm that points its way; a second device of a kind takes a corner, and past eight they wait in "+N". */
function place(seen: Seen[]) {
  const taken = new Map<Pos, Seen>()
  const rest: Seen[] = []
  for (const s of [...seen].sort((a, b) => Number(Boolean(b.d.this)) - Number(Boolean(a.d.this)))) {
    const pos = [cardinal[kindOf(s.d)], ...diagonals].find((p) => !taken.has(p))
    if (pos) taken.set(pos, s)
    else rest.push(s)
  }
  return { taken, rest }
}

type Box = { x: number; y: number; w: number; h: number }
/** Where the line from the hub meets a box's edge, aiming at its centre. */
function edge(c: { x: number; y: number }, b: Box) {
  const bx = b.x + b.w / 2, by = b.y + b.h / 2
  const vx = bx - c.x, vy = by - c.y
  const s = Math.min(Math.abs(vx) > 0.01 ? (b.w / 2 + 6) / Math.abs(vx) : Infinity, Math.abs(vy) > 0.01 ? (b.h / 2 + 6) / Math.abs(vy) : Infinity)
  return { x: bx - vx * s, y: by - vy * s, vx, vy }
}

function useGeometry(deps: string) {
  const root = useRef<HTMLDivElement>(null)
  const [geo, setGeo] = useState<{ w: number; h: number; hub?: Box; boxes: Record<string, Box> }>({ w: 0, h: 0, boxes: {} })
  useLayoutEffect(() => {
    const el = root.current
    if (!el) return
    const measure = () => {
      const R = el.getBoundingClientRect()
      const box = (n: Element) => { const r = n.getBoundingClientRect(); return { x: r.left - R.left, y: r.top - R.top, w: r.width, h: r.height } }
      const hub = el.querySelector("[data-hub]")
      const boxes: Record<string, Box> = {}
      el.querySelectorAll<HTMLElement>("[data-anchor]").forEach((n) => { boxes[n.dataset.anchor!] = box(n) })
      setGeo({ w: R.width, h: R.height, hub: hub ? box(hub) : undefined, boxes })
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    el.querySelectorAll("[data-anchor],[data-hub]").forEach((n) => ro.observe(n))
    return () => ro.disconnect()
  }, [deps])
  return { root, geo }
}

function Node({ s, pos, base }: { s: Seen; pos: Pos; base: number }) {
  const kind = kindOf(s.d)
  const detail = { kind: "device", id: s.d.id } as const
  return (
    <button data-morph={morphId(detail)} onClick={() => openDetail(detail)} aria-label={(s.d.this ? "This Mac" : s.d.name) + ", " + s.status} className={cn("group relative z-10 flex items-center gap-2.5 rounded-[16px] p-2 outline-none focus-visible:ring-2 focus-visible:ring-ring/50", pos === "top" ? "flex-col-reverse" : "flex-col")}>
      <div data-anchor={s.d.id} className="transition-transform duration-200 ease-out group-hover:-translate-y-0.5 group-active:scale-[0.98]">
        <DeviceShape kind={kind} width={Math.round(base * scale[kind])} className={cn("transition-opacity duration-300", !s.online && "opacity-80")}><Screen s={s} small={base < 120} /></DeviceShape>
      </div>
      <div className="w-[min(200px,26vw)] text-center">
        <p className="truncate text-small font-medium">{s.d.this ? "This Mac" : s.d.name}</p>
        <p className={cn("truncate text-meta", s.stuck ? "text-coral" : "text-muted-foreground")}>{s.status}</p>
      </div>
    </button>
  )
}

function Ghost({ kind, pos, base }: { kind: DeviceKind; pos: Pos; base: number }) {
  return (
    <button data-morph={morphId(addDevice)} onClick={() => openDetail(addDevice)} className={cn("group relative z-10 flex items-center gap-2.5 rounded-[16px] p-2 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50", pos === "top" ? "flex-col-reverse" : "flex-col")}>
      <div data-anchor={"ghost-" + kind} className="transition-transform duration-200 ease-out group-active:scale-[0.98]">
        <DeviceShape ghost kind={kind} width={Math.round(base * scale[kind])}><div className="grid size-full place-items-center"><Plus className="size-4 text-faint transition-colors group-hover:text-foreground" /></div></DeviceShape>
      </div>
      <p className="text-small">{addName[kind]}</p>
    </button>
  )
}

function Lines({ geo, nodes, ghosts }: { geo: ReturnType<typeof useGeometry>["geo"]; nodes: { s: Seen; pos: Pos }[]; ghosts: DeviceKind[] }) {
  const reduce = Boolean(useReducedMotionConfig())
  const hub = geo.hub
  if (!hub) return null
  const c = { x: hub.x + hub.w / 2, y: hub.y + hub.h / 2 }
  const links = [
    ...nodes.map(({ s }) => ({ id: s.d.id, color: arms[kindOf(s.d)].color, live: s.runs.length > 0, off: !s.online })),
    ...ghosts.map((k) => ({ id: "ghost-" + k, color: arms[k].color, live: false, off: false, ghost: true })),
  ]
  return (
    <svg aria-hidden className="pointer-events-none absolute inset-0 z-0" width={geo.w} height={geo.h}>
      {links.map((l) => {
        const b = geo.boxes[l.id]
        if (!b) return null
        const e = edge(c, b)
        const len = Math.hypot(e.vx, e.vy) || 1
        const r = hub.w / 2 + 4
        const x1 = c.x + (e.vx / len) * r, y1 = c.y + (e.vy / len) * r
        return (
          <line key={l.id} x1={x1} y1={y1} x2={e.x} y2={e.y} stroke={l.off ? "var(--faint)" : l.color} strokeLinecap="round"
            strokeWidth={l.live ? 2 : 1.25} strokeOpacity={"ghost" in l ? 0.35 : l.off ? 0.6 : l.live ? 0.95 : 0.45}
            strokeDasharray={l.live ? "2 7" : l.off ? "1 5" : "ghost" in l ? "3 6" : undefined}
            className={cn("transition-[stroke-opacity,stroke-width] duration-300", l.live && !reduce && "orbit-flow")} />
        )
      })}
    </svg>
  )
}

export function NeedsPill({ go }: { go: (view: View) => void }) {
  const { feed, confirms, apps, loaded, connection } = useRemyState()
  if (!loaded.feed) return connection === "offline" ? null : <Skeleton className="h-8 w-28 rounded-full" />
  const items = feed.filter((f) => f.kind !== "due" && f.kind !== "invite" && !f.sent_at)
  const n = items.length + confirms.length
  if (!n) return null
  const logos = [...new Set(items.map((i) => i.app))].slice(0, 3).map((slug) => apps.find((a) => a.slug === slug) ?? { slug, name: slug, logo: undefined })
  return (
    <button onClick={() => go("inbox")} className="flex h-8 shrink-0 items-center gap-2 rounded-full border bg-card pr-3 pl-1.5 whitespace-nowrap shadow-[0_1px_2px_rgb(0_0_0/0.05)] outline-none transition-transform duration-150 active:scale-[0.97] focus-visible:ring-2 focus-visible:ring-ring/50">
      <span className="flex -space-x-1.5">{logos.map((a) => <span key={a.slug} className="grid size-5 place-items-center rounded-full bg-background ring-2 ring-card"><AppLogo src={a.logo} name={a.name} className="size-3.5 rounded-[3px]" /></span>)}</span>
      <span className="text-small font-medium tabular"><NumberFlow value={n} /> need you</span>
    </button>
  )
}

function Today() {
  const { event, now, color } = useNextEvent()
  const { loaded } = useRemyState()
  const t = clock()
  const detail = event ? ({ kind: "event", id: event.id } as const) : null
  return (
    <div className="min-w-0">
      <p className="text-small text-muted-foreground">{new Date(t).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" })}</p>
      {!loaded.node ? <Skeleton className="mt-1 h-4 w-40 rounded" /> : detail && event && (
        <button data-morph={morphId(detail)} onClick={() => openDetail(detail)} className="mt-0.5 flex max-w-[260px] items-center gap-1.5 rounded-[6px] text-small outline-none focus-visible:ring-2 focus-visible:ring-ring/50">
          <span className="size-1.5 shrink-0 rounded-full" style={{ background: color }} />
          <span className="truncate font-medium">{event.title}</span>
          <span className={cn("shrink-0 tabular", event.start <= now ? "text-coral" : "text-muted-foreground")}>{event.start <= now ? "Now" : timeOf(event.start)}</span>
        </button>
      )}
    </div>
  )
}

/** Orbit: Remy at the centre, each of its four arms pointing at a device and what Remy is doing there right now. The lines flow while an agent works on that device. */
export function Orbit({ go }: { go: (view: View) => void }) {
  useEffect(() => { setDither(false); return () => setDither(true) }, [])
  const seen = useDevices()
  const { voice, turns, connection, paused } = useRemyState()
  const state = useCharacterState()
  const { taken, rest } = place(seen ?? [])
  const nodes = [...taken].map(([pos, s]) => ({ pos, s }))
  const ghosts = seen && connection !== "offline" ? (["top", "right", "bottom", "left"] as Pos[]).filter((p) => !taken.has(p)).map((p) => kindAt[p]!) : []
  const { root, geo } = useGeometry(nodes.map((n) => n.pos + n.s.d.id + n.s.online).join() + ghosts.join())
  const base = Math.max(96, Math.min(176, (geo.h - 250) / 2))
  const working = (seen ?? []).reduce((n, s) => n + s.runs.length, 0)
  const label = connection === "offline" ? "Offline" : connection === "connecting" ? "Connecting…" : paused ? "Paused" : voice.state === "listening" ? "Listening" : voice.state === "thinking" ? "Thinking" : voice.state === "speaking" ? "Speaking" : working ? "Working on " + working + (working === 1 ? " thing" : " things") : "Listening for you"
  const remy = [...turns].reverse().find((t) => t.who === "remy")
  const said = voice.state === "listening" && voice.partial ? "“" + voice.partial + "”" : remy && clock() - remy.at < 20 * 60_000 ? remy.text : undefined
  return (
    <div data-home className="relative h-full overflow-hidden">
      <div className="absolute top-3 left-5 z-20"><Today /></div>
      <div className="absolute top-3 right-5 z-20"><NeedsPill go={go} /></div>
      <div ref={root} className="absolute inset-x-0 top-12 bottom-[76px]">
        {geo.h > 0 && <Lines geo={geo} nodes={nodes} ghosts={ghosts} />}
        <div className="grid size-full grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] grid-rows-[1fr_auto_1fr] place-items-center gap-x-6">
          {seen ? nodes.map(({ pos, s }) => <div key={s.d.id} style={{ gridArea: area[pos] } as CSSProperties} className={cn(pos === "top" && "self-start", pos === "bottom" && "self-end")}><Node s={s} pos={pos} base={base} /></div>) : (["top", "right", "bottom", "left"] as Pos[]).map((p) => {
            const k = kindAt[p]!
            return <div key={p} style={{ gridArea: area[p] }} className={cn("p-2", p === "top" && "self-start", p === "bottom" && "self-end")}><Skeleton className="rounded-[8px]" style={{ width: Math.round(base * scale[k]), aspectRatio: k === "ios" ? "9 / 19" : k === "tv" ? "16 / 9" : "16 / 10" }} /></div>
          })}
          {ghosts.map((k) => { const p = cardinal[k]; return <div key={"g" + k} style={{ gridArea: area[p] }} className={cn(p === "top" && "self-start", p === "bottom" && "self-end")}><Ghost kind={k} pos={p} base={base} /></div> })}
          {rest.length > 0 && <div style={{ gridArea: "3 / 3" }} className="self-end justify-self-end"><button onClick={() => openDetail({ kind: "device", id: rest[0].d.id })} className="rounded-full border bg-card px-3 py-1 text-small text-muted-foreground">+{rest.length} more</button></div>}
          <div style={{ gridArea: "2 / 2" }} className="relative z-10 flex flex-col items-center py-5">
            <div data-hub className="grid place-items-center rounded-full"><RemyCharacter state={state} level={voice.level} size={Math.round(base * 0.68)} label={label} /></div>
            <div className="mt-3 flex w-[300px] flex-col items-center rounded-[14px] bg-background px-3 py-1 text-center">
              <p className="text-body font-semibold tracking-[-0.01em]">{label}</p>
              <AnimatePresence mode="popLayout" initial={false}>
                {said && <motion.p key={said} initial={{ opacity: 0, y: 4, filter: "blur(2px)" }} animate={{ opacity: 1, y: 0, filter: "blur(0px)" }} exit={{ opacity: 0, transition: { duration: 0.12 } }} transition={{ duration: 0.25, ease: [0.23, 1, 0.32, 1] }} className="mt-0.5 line-clamp-2 text-small text-muted-foreground">{said}</motion.p>}
              </AnimatePresence>
            </div>
          </div>
        </div>
      </div>
      <div className="absolute inset-x-5 bottom-4 z-20 grid grid-cols-[minmax(0,1fr)_minmax(0,440px)_minmax(0,1fr)] items-end gap-4">
        <AppsStrip max={4} className="max-w-[250px]" />
        <Composer />
        <div className="flex items-end justify-end gap-1"><FeedbackButton label="Feedback" /><PlanMeter compact className="w-[176px]" /></div>
      </div>
    </div>
  )
}
