import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { motion, useReducedMotionConfig } from "motion/react"
import { Mic, Plus, Square } from "lucide-react"
import { RemyCharacter } from "@/components/remy-character"
import { RemyMark } from "@/components/remy-mark"
import { useCharacterState } from "@/components/status-line"
import { Composer } from "@/components/composer"
import { CuaCursor } from "@/components/cua-cursor"
import { PressRow } from "@/components/press-row"
import { Skeleton } from "@/components/ui/skeleton"
import { useNextEvent } from "@/components/next-up"
import { Starters } from "@/views/home"
import { ShimmerText } from "@/vendor/boardui/agent-log"
import { morphId, openDetail } from "@/lib/detail"
import { clock as timeOf } from "@/lib/format"
import { isPaused, planName, planPercent } from "@/lib/plans"
import { cn } from "@/lib/utils"
import { agentColors, useClient, useRemyState } from "@/state"
import type { Run, Turn } from "@/bridge/types"
import type { View } from "@/shell"
import { acts, arms, kindOf, useDevices, type Seen } from "./data"
import { DeviceShape, Screen } from "./shapes"
import { addDevice, FeedbackButton } from "./parts"
import { setDither } from "./chrome"
import { NeedsPill } from "./orbit"

type Hot = { id: string; from?: HTMLElement } | null
type Exchange = { id: string; you?: Turn; remy: Turn[] }

function exchanges(turns: Turn[]) {
  const out: Exchange[] = []
  for (const t of turns) {
    if (t.who === "you" || !out.length) out.push({ id: t.id, you: t.who === "you" ? t : undefined, remy: t.who === "remy" ? [t] : [] })
    else out[out.length - 1].remy.push(t)
  }
  return out.slice(-8)
}

const nameOf = (s: Seen) => (s.d.this ? "This Mac" : s.d.name)
const mini = (s: Seen) => (kindOf(s.d) === "ios" ? 10 : kindOf(s.d) === "tv" ? 30 : 26)

/** One hop: what Remy did, landing on the device it did it on. Hovering draws the line to that device at the edge. */
function Hop({ s, text, run, setHot }: { s: Seen; text: string; run?: Run; setHot: (h: Hot) => void }) {
  const { runs } = useRemyState()
  const detail = { kind: "device", id: s.d.id } as const
  return (
    <button data-morph={morphId(detail)} onClick={() => openDetail(detail)} onMouseEnter={(e) => setHot({ id: s.d.id, from: e.currentTarget })} onMouseLeave={() => setHot(null)} onFocus={(e) => setHot({ id: s.d.id, from: e.currentTarget })} onBlur={() => setHot(null)}
      className="flex h-8 min-w-0 max-w-full items-center gap-2 rounded-full bg-muted/60 pr-3 pl-2 text-small outline-none transition-[background-color,transform] duration-150 hover:bg-muted active:scale-[0.98] focus-visible:ring-2 focus-visible:ring-ring/50">
      {run ? <CuaCursor color={agentColors[(run.slot ?? runs.indexOf(run)) % agentColors.length]} size={13} className="-mt-0.5 shrink-0" /> : <DeviceShape kind={kindOf(s.d)} width={mini(s)} />}
      <span className="shrink-0 font-medium">{nameOf(s)}</span>
      <span className={cn("min-w-0 truncate", run?.stuck ? "text-coral" : "text-muted-foreground")}>{run?.stuck ? "Stuck · " + run.app : run?.step ? <ShimmerText>{run.step}</ShimmerText> : text}</span>
    </button>
  )
}

function PlanChip() {
  const { usage } = useRemyState()
  if (!usage) return null
  const percent = planPercent(usage)
  const paused = isPaused(usage)
  return (
    <PressRow label={planName(usage.plan) + ", " + percent + "% used"} detail={{ kind: "plan", id: paused ? "paused" : "change" }} className="h-7 items-center gap-1.5 rounded-full px-2.5 py-0 text-small">
      <span className="text-muted-foreground">{planName(usage.plan)}</span>
      <span className={cn("font-medium tabular", paused ? "text-coral" : percent >= 80 && "text-amber-600 dark:text-amber-400")}>{percent}%</span>
    </PressRow>
  )
}

function NextEvent() {
  const { event, now, color } = useNextEvent()
  if (!event) return null
  const detail = { kind: "event", id: event.id } as const
  return (
    <button data-morph={morphId(detail)} onClick={() => openDetail(detail)} className="flex h-7 max-w-[300px] min-w-0 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-small outline-none hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring/50">
      <span className="size-1.5 shrink-0 rounded-full" style={{ background: color }} />
      <span className="min-w-0 truncate font-medium">{event.title}</span>
      <span className={cn("shrink-0 tabular", event.start <= now ? "text-coral" : "text-muted-foreground")}>{event.start <= now ? "Now" : timeOf(event.start)}</span>
    </button>
  )
}

/** The devices at the window's edge, each showing its screen. The hovered one lifts; the rest fade back. */
function Rail({ seen, hot, setHot }: { seen: Seen[] | null; hot: Hot; setHot: (h: Hot) => void }) {
  return (
    <aside aria-label="Your devices" className="flex flex-col items-center justify-center gap-5 overflow-y-auto border-l px-3 py-6">
      {!seen ? [0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-[52px] w-[84px] rounded-[6px]" />) : seen.map((s) => {
        const k = kindOf(s.d)
        const detail = { kind: "device", id: s.d.id } as const
        const lit = hot?.id === s.d.id
        return (
          <button key={s.d.id} data-morph={morphId(detail)} onClick={() => openDetail(detail)} onMouseEnter={() => setHot({ id: s.d.id })} onMouseLeave={() => setHot(null)}
            className={cn("group flex w-full flex-col items-center gap-1.5 rounded-[12px] p-1.5 outline-none transition-[opacity,transform] duration-200 ease-out focus-visible:ring-2 focus-visible:ring-ring/50", hot && !lit && "opacity-35", lit && "-translate-x-1")}>
            <div data-rail={s.d.id} className="transition-transform duration-200 group-active:scale-[0.97]">
              <DeviceShape kind={k} width={k === "ios" ? 34 : k === "tv" ? 96 : 84} className={cn(!s.online && "opacity-80")}><Screen s={s} small /></DeviceShape>
            </div>
            <span className="max-w-full truncate text-meta font-medium">{nameOf(s)}</span>
            <span className={cn("-mt-1 max-w-full truncate text-[11px]", s.stuck ? "text-coral" : "text-muted-foreground")}>{s.status}</span>
          </button>
        )
      })}
      <button data-morph={morphId(addDevice)} onClick={() => openDetail(addDevice)} aria-label="Add a device" className="grid size-8 shrink-0 place-items-center rounded-full border border-dashed text-muted-foreground outline-none transition-colors hover:border-[var(--border-strong)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"><Plus className="size-3.5" /></button>
    </aside>
  )
}

/** The line from a hop to its device at the edge, drawn as you hover. Reduce Motion shows it at once. */
function Thread({ root, hot, seen }: { root: React.RefObject<HTMLDivElement | null>; hot: Hot; seen: Seen[] | null }) {
  const reduce = Boolean(useReducedMotionConfig())
  const [path, setPath] = useState<{ d: string; x: number; y: number } | null>(null)
  useLayoutEffect(() => {
    const el = root.current
    const target = hot && el?.querySelector('[data-rail="' + hot.id + '"]')
    if (!el || !hot?.from || !target) return setPath(null)
    const R = el.getBoundingClientRect(), a = hot.from.getBoundingClientRect(), b = target.getBoundingClientRect()
    const ax = a.right - R.left + 4, ay = a.top + a.height / 2 - R.top
    const bx = b.left - R.left - 6, by = b.top + b.height / 2 - R.top
    const k = Math.max(40, (bx - ax) * 0.45)
    setPath({ d: "M " + ax + " " + ay + " C " + (ax + k) + " " + ay + ", " + (bx - k) + " " + by + ", " + bx + " " + by, x: bx, y: by })
  }, [hot, root])
  const s = seen?.find((x) => x.d.id === hot?.id)
  if (!path || !s) return null
  const color = arms[kindOf(s.d)].color
  return (
    <svg aria-hidden className="pointer-events-none absolute inset-0 z-30 size-full overflow-visible">
      <motion.path key={path.d} d={path.d} fill="none" stroke={color} strokeWidth={1.5} strokeLinecap="round" initial={{ pathLength: reduce ? 1 : 0, opacity: 0.9 }} animate={{ pathLength: 1 }} transition={{ duration: reduce ? 0 : 0.32, ease: [0.23, 1, 0.32, 1] }} />
      <motion.circle cx={path.x} cy={path.y} r={3} fill={color} initial={{ scale: reduce ? 1 : 0 }} animate={{ scale: 1 }} transition={{ delay: reduce ? 0 : 0.24, type: "spring", duration: 0.3, bounce: 0.3 }} />
    </svg>
  )
}

/** Relay: what you asked and what Remy did, read like a conversation. Every action lands on the device it happened on, and the devices sit at the edge. */
export function Relay({ go }: { go: (view: View) => void }) {
  useEffect(() => { setDither(false); return () => setDither(true) }, [])
  const client = useClient()
  const seen = useDevices()
  const { turns, loaded, voice, connection, paused } = useRemyState()
  const state = useCharacterState()
  const [hot, setHot] = useState<Hot>(null)
  const root = useRef<HTMLDivElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const list = exchanges(turns)
  const live = (seen ?? []).flatMap((s) => s.runs.map((r) => ({ r, s })))
  const find = (x: { device_id?: string; device?: string }) => seen?.find((s) => acts(x, s.d))
  useLayoutEffect(() => { const el = scroller.current; if (el) el.scrollTop = el.scrollHeight }, [turns.length, live.length, loaded.history])
  const label = connection === "offline" ? "Offline" : connection === "connecting" ? "Connecting…" : paused ? "Paused" : voice.state === "listening" ? "Listening" : voice.state === "thinking" ? "Thinking" : voice.state === "speaking" ? "Speaking" : live.length ? "Working" : "Listening for you"
  const dim = (e: Exchange) => hot && !hot.from && !e.remy.some((t) => (t.actions ?? []).some((a) => find(a)?.d.id === hot.id))
  return (
    <div ref={root} data-home className="relative grid h-full grid-cols-[minmax(0,1fr)_148px]">
      <div className="flex min-h-0 flex-col">
        <header className="flex h-11 shrink-0 items-center gap-2 px-5">
          <RemyCharacter state={state} level={voice.level} size={24} label={label} />
          <span className="text-small font-medium">{label}</span>
          <span className="flex-1" />
          <NeedsPill go={go} />
          <NextEvent />
          <PlanChip />
          <FeedbackButton label="Feedback" />
        </header>
        <div ref={scroller} onScroll={() => hot?.from && setHot(null)} className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto flex min-h-full max-w-[600px] flex-col justify-end px-6 pt-6 pb-4">
            {!loaded.history ? <div className="space-y-3">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-14 rounded-[12px]" />)}</div> : !list.length ? <Starters go={go} /> : (
              <ol className="space-y-7">
                {list.map((e) => (
                  <li key={e.id} className={cn("transition-opacity duration-200", dim(e) && "opacity-30")}>
                    {e.you && (
                      <>
                        <p className="text-[19px] leading-[1.35] font-medium tracking-[-0.015em] text-foreground">{e.you.text}</p>
                        <p className="mt-1 flex items-center gap-1 text-meta text-faint tabular">{e.you.via === "voice" && <Mic className="size-3" />}{timeOf(e.you.at)}</p>
                      </>
                    )}
                    {e.remy.map((t) => (
                      <div key={t.id} className="mt-2.5">
                        <div className="flex gap-2"><RemyMark size={16} blink={false} className="mt-0.5 shrink-0" /><p className="text-body text-muted-foreground">{t.text}</p></div>
                        {(t.actions ?? []).length > 0 && <div className="mt-2 flex flex-wrap gap-1.5 pl-6">{t.actions!.map((a, i) => { const s = find(a); return s ? <Hop key={i} s={s} text={a.summary} setHot={setHot} /> : null })}</div>}
                      </div>
                    ))}
                  </li>
                ))}
                {live.length > 0 && (
                  <li>
                    <p className="text-meta font-medium text-faint">Now</p>
                    <div className="mt-2 space-y-1.5">
                      {live.map(({ r, s }) => (
                        <div key={r.id} className="flex items-center gap-2">
                          <span className="min-w-0 truncate text-body">{r.title}</span>
                          <Hop s={s} text={r.title} run={r} setHot={setHot} />
                          <button aria-label={"Stop " + (r.label ?? r.title)} onClick={() => client.send({ type: "stop", run: r.id }, "run-" + r.id)} className="grid size-6 shrink-0 place-items-center rounded-full text-faint outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"><Square className="size-2.5 fill-current" /></button>
                        </div>
                      ))}
                    </div>
                  </li>
                )}
              </ol>
            )}
          </div>
        </div>
        <div className="shrink-0 px-6 pb-4"><Composer className="mx-auto max-w-[600px]" /></div>
      </div>
      <Rail seen={seen} hot={hot} setHot={setHot} />
      <Thread root={root} hot={hot} seen={seen} />
    </div>
  )
}
