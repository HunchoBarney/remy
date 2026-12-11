import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { PressRow } from "@/components/press-row"
import { NextUp } from "@/components/next-up"
import { NeedsYou } from "@/components/needs-you"
import { Proactive } from "@/components/proactive"
import { Composer } from "@/components/composer"
import { DetailHost } from "@/components/details"
import { HomeDither } from "@/components/home-dither"
import { Skeleton } from "@/components/ui/skeleton"
import type { CalEvent } from "@/bridge/types"
import { timelineEvents } from "@/lib/calendar-adapt"
import { clock as timeOf } from "@/lib/format"
import { clock as currentTime } from "@/lib/clock"
import { openDetail } from "@/lib/detail"
import { cn } from "@/lib/utils"
import { useRemyState } from "@/state"
import { timelineHours } from "@/views/home"
import "./picker.css"

/** Prototype only (KAR-502): three ways to draw meetings that overlap in Home's day timeline. Nothing in the app imports this. */

const HOUR_PX = 44
const GUTTER = 44
type Placed = { e: CalEvent; lane: number; lanes: number; cluster: CalEvent[] }

function cluster(timed: CalEvent[]) {
  const placed: Placed[] = []
  for (let i = 0; i < timed.length;) {
    const group = [timed[i]]
    let end = timed[i].end
    for (i++; i < timed.length && timed[i].start < end; i++) { group.push(timed[i]); end = Math.max(end, timed[i].end) }
    const lanes: number[] = []
    const inGroup = group.map((e) => {
      let lane = lanes.findIndex((at) => at <= e.start)
      if (lane === -1) { lane = lanes.length; lanes.push(e.end) } else lanes[lane] = e.end
      return { e, lane }
    })
    for (const p of inGroup) placed.push({ ...p, lanes: lanes.length, cluster: group })
  }
  return placed
}

function useDay() {
  const { calendar, agenda } = useRemyState()
  const now = currentTime()
  const start = new Date(now); start.setHours(0, 0, 0, 0)
  const events = timelineEvents(calendar, agenda, start.getTime(), start.getTime() + 86_400_000)
  const timed = events.filter((e) => !e.all_day).sort((a, b) => a.start - b.start || b.end - a.end)
  const { first, last } = timelineHours(timed, start.getTime())
  const y = (ms: number) => ((ms - start.getTime()) / 3_600_000 - first) * HOUR_PX
  const colors = new Map((calendar?.calendars ?? []).map((c) => [c.id, c.color]))
  return { now, start, first, last, y, timed, placed: cluster(timed), color: (e: CalEvent) => colors.get(e.calendar) ?? "#507EEC" }
}

type Day = ReturnType<typeof useDay>

function Block({ e, day, style, className, compact }: { e: CalEvent; day: Day; style: CSSProperties; className?: string; compact?: boolean }) {
  const color = day.color(e)
  const height = typeof style.height === "number" ? style.height : 44
  return (
    <PressRow
      label={`${e.title} at ${timeOf(e.start)}`}
      detail={{ kind: "event", id: e.id }}
      className={cn("absolute flex-col gap-0 overflow-hidden border-l-[3px] px-2 py-1 hover:brightness-[0.98]", e.end < day.now && "opacity-55", className)}
      style={{ background: `color-mix(in oklab, ${color} 13%, var(--background))`, borderLeftColor: color, borderRadius: 6, ...style }}
    >
      <span className="w-full truncate text-small font-medium" title={e.title}>{e.title}</span>
      {!compact && height > 34 && <span className="w-full truncate text-meta text-muted-foreground tabular">{timeOf(e.start)}{e.place ? ` · ${e.place}` : ""}</span>}
    </PressRow>
  )
}

const col = (lane: number, of: number) => ({ left: `calc(${GUTTER}px + (100% - ${GUTTER + 4}px) * ${lane / of})`, width: `calc((100% - ${GUTTER + 4}px) / ${of} - 2px)` })

/** Columns: up to three side by side; the rest fold into a "+N" column that lists them. */
function Columns({ day }: { day: Day }) {
  const MAX = 3
  const seen = new Set<CalEvent[]>()
  return (
    <>
      {day.placed.map((p) => {
        const top = Math.max(0, day.y(p.e.start))
        const height = Math.max(22, day.y(p.e.end) - top - 2)
        if (p.lanes <= MAX) return <Block key={p.e.id} e={p.e} day={day} style={{ top, height, ...col(p.lane, p.lanes) }} />
        if (p.lane < MAX - 1) return <Block key={p.e.id} e={p.e} day={day} style={{ top, height, ...col(p.lane, MAX) }} />
        if (seen.has(p.cluster)) return null
        seen.add(p.cluster)
        const hidden = day.placed.filter((x) => x.cluster === p.cluster && x.lane >= MAX - 1).map((x) => x.e)
        const from = Math.max(0, day.y(Math.min(...hidden.map((e) => e.start))))
        const to = day.y(Math.max(...hidden.map((e) => e.end)))
        return (
          <Popover key={`more-${p.e.id}`}>
            <PopoverTrigger asChild>
              <button className="absolute grid place-items-center rounded-[6px] border border-dashed bg-background/80 text-small font-medium text-muted-foreground outline-none transition-colors duration-150 hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50" style={{ top: from, height: Math.max(22, to - from - 2), ...col(MAX - 1, MAX) }} aria-label={`${hidden.length} more meetings`}>
                +{hidden.length}
              </button>
            </PopoverTrigger>
            <PopoverContent align="start" side="right" className="w-64 p-1.5">
              {hidden.map((e) => (
                <PressRow key={e.id} label={e.title} onPress={() => openDetail({ kind: "event", id: e.id })} className="items-center gap-2 px-2 py-1.5">
                  <span className="size-2 shrink-0 rounded-full" style={{ background: day.color(e) }} />
                  <span className="min-w-0 flex-1 truncate text-small" title={e.title}>{e.title}</span>
                  <span className="shrink-0 text-meta text-muted-foreground tabular">{timeOf(e.start)}</span>
                </PressRow>
              ))}
            </PopoverContent>
          </Popover>
        )
      })}
    </>
  )
}

/** Stacked: more than three at once become one block for the whole stretch, listing each meeting on its own line. */
function Stacked({ day }: { day: Day }) {
  const MAX = 3
  const seen = new Set<CalEvent[]>()
  return (
    <>
      {day.placed.map((p) => {
        const top = Math.max(0, day.y(p.e.start))
        const height = Math.max(22, day.y(p.e.end) - top - 2)
        if (p.cluster.length <= MAX && p.lanes <= MAX) return <Block key={p.e.id} e={p.e} day={day} style={{ top, height, ...col(p.lane, p.lanes) }} />
        if (seen.has(p.cluster)) return null
        seen.add(p.cluster)
        const from = Math.max(0, day.y(p.cluster[0].start))
        const to = day.y(Math.max(...p.cluster.map((e) => e.end)))
        const h = Math.max(24 + p.cluster.length * 22 + 4, to - from - 2)
        return (
          <div key={`stack-${p.e.id}`} className="absolute overflow-hidden rounded-[6px] border bg-card shadow-[0_1px_2px_rgb(0_0_0/0.04)]" style={{ top: from, height: h, left: GUTTER, right: 4, zIndex: 1 }}>
            <p className="flex h-6 items-center justify-between border-b px-2 text-meta text-muted-foreground tabular">
              <span>{p.cluster.length} at once</span>
              <span>{timeOf(p.cluster[0].start)}–{timeOf(Math.max(...p.cluster.map((e) => e.end)))}</span>
            </p>
            <ul className="py-0.5">
              {p.cluster.map((e) => (
                <li key={e.id}>
                  <PressRow label={e.title} detail={{ kind: "event", id: e.id }} className="items-center gap-2 rounded-[4px] px-2 py-[3px]">
                    <span className="h-3.5 w-[3px] shrink-0 rounded-full" style={{ background: day.color(e) }} />
                    <span className="min-w-0 flex-1 truncate text-small font-medium" title={e.title}>{e.title}</span>
                    <span className="shrink-0 text-meta text-muted-foreground tabular">{timeOf(e.start)}</span>
                  </PressRow>
                </li>
              ))}
            </ul>
          </div>
        )
      })}
    </>
  )
}

/** Cascade: overlapping meetings layer like cards, each nudged right and down so every title shows; hover lifts one to the top. */
function Cascade({ day }: { day: Day }) {
  const STEP_X = 14, STEP_Y = 22
  return (
    <>
      {day.placed.map((p) => {
        const order = p.cluster.indexOf(p.e)
        const nudge = p.lanes > 1 ? order : 0
        const top = p.lanes > 1 ? p.cluster.slice(0, order + 1).reduce((at, e) => Math.max(Math.max(0, day.y(e.start)), at + STEP_Y), -Infinity) : Math.max(0, day.y(p.e.start))
        const height = Math.max(22, day.y(p.e.end) - top - 2)
        return (
          <Block
            key={p.e.id}
            e={p.e}
            day={day}
            className="shadow-[0_0_0_1px_var(--background),0_1px_3px_rgb(0_0_0/0.08)] hover:!z-50"
            style={{ top, height, left: `calc(${GUTTER}px + ${nudge * STEP_X}px)`, width: `calc(100% - ${GUTTER + 4 + nudge * STEP_X}px)`, zIndex: 1 + nudge, background: `color-mix(in oklab, ${day.color(p.e)} 13%, var(--card))` }}
          />
        )
      })}
    </>
  )
}

const variants = [
  { name: "Columns", Body: Columns },
  { name: "Stacked", Body: Stacked },
  { name: "Cascade", Body: Cascade },
]

function Timeline({ Body }: { Body: (props: { day: Day }) => React.ReactNode }) {
  const { loaded } = useRemyState()
  const day = useDay()
  const scroller = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = scroller.current
    if (el) el.scrollTop = Math.max(0, day.y(day.now) - 2 * HOUR_PX)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  return (
    <div ref={scroller} className="relative min-h-0 flex-1 overflow-y-auto" aria-label="Today">
      <div className="relative" style={{ height: (day.last - day.first) * HOUR_PX }}>
        {Array.from({ length: day.last - day.first }, (_, i) => (
          <div key={i} className="absolute inset-x-0 flex items-start" style={{ top: i * HOUR_PX }}>
            <span className="-mt-[7px] w-11 shrink-0 pr-2 text-right text-[10px] whitespace-nowrap text-faint tabular">{i === 0 ? "" : new Date(day.start.getTime() + (day.first + i) * 3_600_000).toLocaleTimeString("en-US", { hour: "numeric" })}</span>
            <span className="h-px flex-1 bg-border/70" />
          </div>
        ))}
        {!loaded.node && <Skeleton className="absolute right-1 left-11 h-16 rounded-row" style={{ top: day.y(day.now) }} />}
        <Body day={day} />
        <div className="pointer-events-none absolute right-0 left-9 z-40 flex items-center" style={{ top: day.y(day.now) }} aria-hidden>
          <span className="size-2 -translate-x-1 rounded-full bg-coral" />
          <span className="h-[1.5px] flex-1 bg-coral" />
        </div>
      </div>
    </div>
  )
}

function Picker({ active, setActive }: { active: number; setActive: (i: number) => void }) {
  const nav = useRef<HTMLElement>(null)
  const highlight = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const item = nav.current?.querySelectorAll<HTMLButtonElement>(".proto-picker-item")[active]
    if (!item || !highlight.current) return
    highlight.current.style.width = `${item.offsetWidth}px`
    highlight.current.style.transform = `translateX(${item.offsetLeft}px)`
  }, [active])
  useEffect(() => {
    const id = requestAnimationFrame(() => requestAnimationFrame(() => nav.current?.setAttribute("data-ready", "")))
    return () => cancelAnimationFrame(id)
  }, [])
  return (
    <nav ref={nav} className="proto-picker" aria-label="Prototype variants">
      <span ref={highlight} className="proto-picker-highlight" aria-hidden="true" />
      {variants.map((v, i) => (
        <button key={v.name} className="proto-picker-item" data-active={i === active ? "" : undefined} aria-current={i === active ? "true" : undefined} onClick={() => setActive(i)}>{v.name}</button>
      ))}
    </nav>
  )
}

/** Home as it is, with only the day timeline's overlap drawing swapped per variant. */
export function OverlapPrototype() {
  const requested = Number(new URLSearchParams(location.search).get("v"))
  const [active, setActiveState] = useState(requested >= 1 && requested <= variants.length ? requested - 1 : 0)
  const [root, setRoot] = useState<HTMLElement | null>(null)
  const setActive = (i: number) => {
    setActiveState(i)
    const url = new URL(location.href)
    url.searchParams.set("v", String(i + 1))
    history.replaceState(null, "", url)
  }
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement
      if (e.metaKey || e.ctrlKey || e.altKey || t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) return
      const n = Number.parseInt(e.key, 10)
      if (n >= 1 && n <= variants.length) setActive(n - 1)
      else if (e.key === "ArrowRight") setActive((active + 1) % variants.length)
      else if (e.key === "ArrowLeft") setActive((active - 1 + variants.length) % variants.length)
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  })
  const t = currentTime()
  const { Body, name } = variants[active]
  return (
    <>
      <div ref={setRoot} className="relative isolate grid h-full min-h-0 grid-cols-[292px_minmax(0,1fr)] bg-background text-foreground">
        <HomeDither />
        <aside className="flex min-h-0 flex-col px-4 pt-10 pb-4">
          <header className="mb-3 px-1">
            <p className="text-small text-muted-foreground">{new Date(t).toLocaleDateString("en-US", { weekday: "long" })}</p>
            <h1 className="text-display font-semibold whitespace-nowrap">{new Date(t).toLocaleDateString("en-US", { month: "long", day: "numeric" })}</h1>
          </header>
          <NextUp />
          <Timeline key={name} Body={Body} />
        </aside>
        <div className="@container/home min-h-0 overflow-y-auto px-6 pt-10 pb-12">
          <Composer />
          <div className="mt-5 -mx-3 space-y-4">
            <NeedsYou cards limit={5} />
            <Proactive cards limit={3} onChat={() => {}} />
          </div>
        </div>
        <DetailHost container={root} go={() => {}} />
      </div>
      <Picker active={active} setActive={setActive} />
    </>
  )
}
