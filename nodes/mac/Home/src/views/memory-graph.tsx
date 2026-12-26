import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from "react"
import { ArrowLeft, ChevronRight, Maximize2, Minimize2, Minus, Play, Plus, Scan, Square, X } from "lucide-react"
import { Dialog } from "radix-ui"
import type { Note } from "@/bridge/notes"
import type { Fact } from "@/bridge/types"
import { Button } from "@/components/ui/button"
import { usePrefersReducedMotion } from "@/hooks/use-media-query"
import { noteGraph, type GraphNode } from "@/lib/note-graph"
import { layoutGraph, type Point } from "@/lib/note-graph-layout"
import { defaults, GraphSettings } from "./memory-graph-settings"

interface Props {
  notes: Note[]
  facts: Fact[]
  focus?: string
  onNote: (id: string) => void
  onFact: (id: string) => void
}

const origin = { x: 0, y: 0, zoom: 1 }
const accent = "var(--event-purple)"
const colors = ["#487dd7", "#bc6e4c", "#37958c", "#c95e8a", "#9772c9", "#9b874d"]

export function MemoryGraph(props: Props) {
  return <Graph key={props.focus} {...props} />
}

type Scene = ReturnType<typeof layoutGraph>

function useGraphViewport(scene: Scene, full: boolean) {
  const [camera, setCamera] = useState(origin)
  const [positions, setPositions] = useState(new Map<string, Point>())
  const [hover, setHover] = useState("")
  const [keyboard, setKeyboard] = useState("")
  const [size, setSize] = useState({ width: 760, height: 510 })
  const svg = useRef<SVGSVGElement>(null)
  const drag = useRef<{ id: number; key?: string; start: Point; initial: Point; moved: boolean } | null>(null)
  const reduced = usePrefersReducedMotion()
  const [playing, setPlaying] = useState(false)

  function fit() {
    setCamera(origin)
    setPositions(new Map())
    setHover("")
    drag.current = null
  }

  function zoom(factor: number, x = 0, y = 0) {
    setCamera(previous => {
      const zoom = Math.min(6, Math.max(0.4, previous.zoom * factor))
      const scale = zoom / previous.zoom
      return { zoom, x: x + (previous.x - x) * scale, y: y + (previous.y - y) * scale }
    })
  }

  useLayoutEffect(() => {
    fit()
    setPlaying(false)
    setKeyboard("")
  }, [scene, full])

  useLayoutEffect(() => {
    const element = svg.current
    if (!element) return
    const observer = new ResizeObserver(([{ contentRect: { width, height } }]) => {
      if (width && height) setSize({ width, height })
    })
    observer.observe(element)
    function wheel(event: WheelEvent) {
      event.preventDefault()
      const rect = (event.currentTarget as SVGSVGElement).getBoundingClientRect()
      zoom(Math.exp(-event.deltaY * (event.ctrlKey ? 0.015 : 0.002)),
        event.clientX - rect.left - rect.width / 2, event.clientY - rect.top - rect.height / 2)
    }
    element.addEventListener("wheel", wheel, { passive: false })
    return () => {
      observer.disconnect()
      element.removeEventListener("wheel", wheel)
    }
  }, [full])

  useEffect(() => {
    if (!playing || !svg.current || reduced) return
    const animations = [...svg.current.querySelectorAll<SVGElement>("[data-order]")].map(element =>
      element.animate([{ opacity: 0 }, { opacity: 1 }], {
        delay: Number(element.dataset.order) * Math.min(115, 4800 / scene.nodes.length), duration: 150, fill: "backwards",
      }))
    const last = animations[scene.links.length + scene.nodes.length - 1]
    if (last) last.onfinish = () => setPlaying(false)
    return () => animations.forEach(animation => animation.cancel())
  }, [playing, reduced, scene])

  return {
    camera, setCamera, positions, setPositions, hover, setHover, keyboard, setKeyboard,
    size, svg, drag, reduced, playing, setPlaying, fit, zoom,
  }
}

type Viewport = ReturnType<typeof useGraphViewport>

function projectGraph(
  scene: Scene, settings: typeof defaults, { size, camera, positions }: Viewport,
  active: GraphNode | undefined, center: GraphNode | undefined,
) {

  const { width, height } = size
  const sx = Math.min(2.6, Math.max(1, width - 95) / Math.max(1, scene.width))
  const sy = Math.min(2.6, Math.max(1, height - 85) / Math.max(1, scene.height))
  const density = Math.max(0.52, Math.min(1, Math.sqrt(width * height / scene.nodes.length) / 61))
  const hub = scene.nodes[0]?.node
  const highlight = active ?? center ?? (!settings.color && !settings.groups.length && hub?.neighbors.size >= 6 ? hub : undefined)
  const nodes = scene.nodes.map(({ node, x, y }, index) => {
    const point = positions.get(node.key) ?? { x: x * Math.min(sx, sy * 1.5), y: y * Math.min(sy, sx * 1.5) }
    const selected = node === highlight
    const adjacent = !!highlight?.neighbors.has(node.key)
    const dim = !!active && !selected && !adjacent
    const radius = density * settings.radius * Math.min(12, 2.3 + 1.05 * node.neighbors.size ** 0.83)
    const group = node.kind === "topic" ? node.key : [...node.neighbors].find(key => key.startsWith("topic:"))
    const match = settings.groups.find(g => g.query.trim() && node.search.includes(g.query.trim().toLowerCase()))
    const color = match?.color ?? (settings.color && group ? colors[group.charCodeAt(6) % colors.length] : "var(--foreground)")
    return {
      node, index, selected, adjacent, dim, point, color,
      x: width / 2 + camera.x + point.x * camera.zoom,
      y: height / 2 + camera.y + point.y * camera.zoom,
      r: (selected ? Math.max(radius, 8) : radius) * Math.sqrt(camera.zoom),
    }
  })
  const byKey = new Map(nodes.map(n => [n.node.key, n]))
  const boxes: { x: number; y: number; half: number }[] = []
  const labels = [...nodes].sort((a, b) => Number(b.selected) - Number(a.selected) || Number(b.adjacent) - Number(a.adjacent))
    .map(({ node, selected, adjacent, dim, x, y, r, index }) => {
      const weight = (node.neighbors.size + 1) * camera.zoom * density
      const threshold = nodes.length > 80 ? 4.15 : 2.2
      const fade = selected || (adjacent && !!active) || nodes.length <= 25 ? 1 : Math.min(1, (weight - threshold * settings.labels) / 1.05)
      if (fade <= 0) return null
      if (x < 0 || y < 0 || x > width || y > height) return null
      const text = node.label
      const half = text.length * (selected ? 3.9 : 3.4) + 5
      if (half > width / 2 || (!selected && text.length > 34 && camera.zoom < 1.5 && nodes.length > 25)) return null
      const labelX = Math.max(half, Math.min(width - half, x))
      const baseline = [y + r + 14, y - r - 6].find(base => base >= 12 && base <= height - 4 &&
        !boxes.some(box => Math.abs(box.y - base) < 16 && Math.abs(box.x - labelX) < box.half + half) &&
        (selected || !nodes.some(n => n.node !== node && (n.r >= r * 0.7 || node.neighbors.size < 6) &&
          Math.abs(n.y - base + 4) < n.r + 6 && Math.abs(n.x - labelX) < n.r + half)))
      if (baseline === undefined) return null
      boxes.push({ x: labelX, y: baseline, half })
      return (
        <text key={node.key} x={labelX} y={baseline} data-order={index} textAnchor="middle" fontSize={selected ? 13.5 : 12}
          fontWeight={selected || node.neighbors.size >= 6 ? 550 : 400} className={selected ? "fill-event-purple dark:fill-event-purple-strong" : "fill-foreground"}
          fillOpacity={dim ? 0.12 : selected ? 1 : 0.92 * Math.sqrt(fade)}
          stroke="var(--background)" strokeWidth={3} paintOrder="stroke">{text}</text>
      )
    })

  return { nodes, byKey, labels, density, active }
}

function GraphCanvas({ scene, settings, viewport, projection, activate }: {
  scene: Scene; settings: typeof defaults; viewport: Viewport; projection: ReturnType<typeof projectGraph>
  activate: (node: GraphNode) => void
}) {
  const {
    svg, drag, camera, setCamera, setPositions, setPlaying, setHover, keyboard, setKeyboard, zoom, fit, size,
  } = viewport
  const { width, height } = size
  const { nodes, byKey, labels, density, active } = projection

  function pointerDown(event: PointerEvent<SVGSVGElement>) {
    if (event.button !== 0) return
    event.preventDefault()
    setPlaying(false)
    const target = (event.target as Element).closest<SVGGElement>("[data-key]")
    const key = target?.dataset.key
    const initial = key ? byKey.get(key)!.point : camera
    drag.current = { id: event.pointerId, key, initial, start: { x: event.clientX, y: event.clientY }, moved: false }
    ;(target ?? event.currentTarget).setPointerCapture(event.pointerId)
  }

  function pointerMove(event: PointerEvent<SVGSVGElement>) {
    const down = drag.current
    if (!down || down.id !== event.pointerId) return
    const dx = event.clientX - down.start.x, dy = event.clientY - down.start.y
    if (!down.moved && Math.hypot(dx, dy) < 4) return
    down.moved = true
    const { initial, key } = down
    if (key) setPositions(previous => new Map(previous).set(key, { x: initial.x + dx / camera.zoom, y: initial.y + dy / camera.zoom }))
    else setCamera({ zoom: camera.zoom, x: initial.x + dx, y: initial.y + dy })
  }

  return (
    <svg ref={svg} role="group" aria-label="Memory graph" className="absolute inset-0 size-full touch-none cursor-grab active:cursor-grabbing"
      onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerCancel={() => { drag.current = null }}
      onPointerUp={() => { if (drag.current) drag.current.id = -1 }}
      onPointerLeave={() => setHover("")}>
      <g aria-hidden="true" pointerEvents="none" strokeWidth={settings.thickness}>
        {scene.links.map(({ source, target }, i) => {
          const a = byKey.get(source.node.key)!, b = byKey.get(target.node.key)!
          const lit = a.selected || b.selected
          return <line key={i} x1={a.x} y1={a.y} x2={b.x} y2={b.y} data-order={Math.max(a.index, b.index)}
            stroke={lit ? accent : "var(--foreground)"} strokeWidth={lit ? settings.thickness * 1.55 : undefined} strokeOpacity={lit ? 0.86 : active ? 0.035 : 0.21} />
        })}
      </g>
      {nodes.map(({ node, x, y, r, color, selected, dim, index }) => (
        <g key={node.key} role="button" aria-label={node.label} aria-description={node.kind} data-key={node.key} data-order={index}
          tabIndex={(keyboard ? keyboard === node.key : index === 0) ? 0 : -1}
          className="cursor-pointer outline-none focus-visible:[&>circle:last-child]:stroke-ring"
          transform={`translate(${x} ${y})`}
          onPointerEnter={() => setHover(node.key)} onPointerLeave={() => setHover("")}
          onFocus={() => {
            setKeyboard(node.key)
            setPlaying(false)
            if (x < 32 || y < 32 || x > width - 48 || y > height - 40) {
              setCamera({ ...camera, x: camera.x + width / 2 - x, y: camera.y + height / 2 - y })
            }
          }}
          onBlur={() => setKeyboard("")}
          onClick={e => { if (!e.detail || !drag.current?.moved) activate(node) }}
          onKeyDown={e => {
            if (e.metaKey || e.ctrlKey || e.altKey) return
            if (e.key === "Enter" || e.key === " ") {
              if (!e.repeat) activate(node)
            } else if (e.key.startsWith("Arrow")) {
              const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : -1
              const next = (index + step + nodes.length) % nodes.length
              svg.current?.querySelectorAll<SVGGElement>("[data-key]")[next]?.focus()
            } else if (e.key === "+" || e.key === "=") zoom(1.3)
            else if (e.key === "-") zoom(1 / 1.3)
            else if (e.key === "0") fit()
            else return
            e.preventDefault()
            e.stopPropagation()
          }}>
          <title>{node.label}</title>
          <circle r={r} fill={selected ? accent : color}
            fillOpacity={dim ? 0.12 : selected || color !== "var(--foreground)" ? 1 : Math.min(0.84, 0.4 + node.neighbors.size * 0.055)} />
          <circle r={Math.max(11 * density, r + 3)} fill="transparent" strokeWidth={2} />
        </g>
      ))}
      <g aria-hidden="true" pointerEvents="none">{labels}</g>
    </svg>
  )
}

function Graph({ notes, facts, focus, onNote, onFact }: Props) {
  const graph = useMemo(() => noteGraph(notes, facts), [notes, facts])
  const [local, setLocal] = useState(focus ? `note:${focus}` : "")
  const [full, setFull] = useState(false)
  const [settings, setSettings] = useState(defaults)
  const center = graph.get(local)
  const { query, depth, topics, notes: showNotes, facts: showFacts, repel, distance } = settings
  const scene = useMemo(() => layoutGraph(graph, center, { query, depth, topics, notes: showNotes, facts: showFacts, repel, distance }),
    [graph, center, query, depth, topics, showNotes, showFacts, repel, distance])
  const expand = useRef<HTMLButtonElement>(null)
  const viewport = useGraphViewport(scene, full)
  const { camera, fit, hover, keyboard, playing, setPlaying, reduced, zoom } = viewport
  const projection = projectGraph(scene, settings, viewport, graph.get(hover || keyboard), center)
  const { nodes } = projection

  function activate(node: GraphNode) {
    setPlaying(false)
    if (node.kind === "topic") {
      setLocal(node.key)
      setSettings({ ...settings, depth: 1, query: "" })
    } else {
      setFull(false)
      if (node.kind === "note") onNote(node.id)
      else onFact(node.id)
    }
  }

  function control(label: string, icon: React.ReactNode, action: () => void, disabled = false) {
    return (
      <Button variant="ghost" size="icon" aria-label={label} title={label} onClick={action} disabled={disabled}>{icon}</Button>
    )
  }

  const surface = (
    <div className="relative h-full min-h-0 w-full min-w-0 flex-1 overflow-hidden bg-background select-none"
      onKeyDown={e => {
        if (e.key === "Escape" && center && !full && e.currentTarget.contains(e.target as Node)) {
          e.stopPropagation()
          setLocal("")
        }
      }}>
      <GraphCanvas scene={scene} settings={settings} viewport={viewport} projection={projection} activate={activate} />
      {!nodes.length && <div className="pointer-events-none absolute inset-0 grid place-items-center text-body text-muted-foreground">
        {graph.size ? "No matches" : "Nothing yet"}
      </div>}
      <div className="absolute top-2 left-3 flex max-w-[80%] items-center gap-2 text-small">
        {center && <>
          <Button size="sm" variant="ghost" onClick={() => setLocal("")}><ArrowLeft />All notes</Button>
          <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate font-medium">{center.label}</span>
        </>}
        {query.trim() && <Button variant="secondary" size="sm" className="min-w-0" aria-label="Clear search"
          onClick={() => setSettings({ ...settings, query: "" })}><span className="truncate">{query}</span><X /></Button>}
      </div>
      <div className="absolute top-2 right-2 flex flex-col gap-1.5 text-muted-foreground">
        <GraphSettings value={settings} update={setSettings} local={!!center} />
        {!reduced && nodes.length > 1 && control(playing ? "Stop animation" : "Animate graph", playing ? <Square /> : <Play />, () => setPlaying(!playing))}
        <Button ref={expand} variant="ghost" size="icon" aria-label={full ? "Exit full screen" : "Full screen"}
          title={full ? "Exit full screen" : "Full screen"} onClick={() => setFull(!full)}>
          {full ? <Minimize2 /> : <Maximize2 />}
        </Button>
      </div>
      <div className="absolute right-2 bottom-2 flex flex-col gap-1.5 text-muted-foreground">
        {control("Zoom in", <Plus />, () => zoom(1.3), !nodes.length || camera.zoom >= 6)}
        {control("Zoom out", <Minus />, () => zoom(1 / 1.3), !nodes.length || camera.zoom <= 0.4)}
        {control("Fit graph", <Scan />, fit, !nodes.length)}
      </div>
      <div role="status" className="pointer-events-none absolute bottom-4 left-5 flex gap-3 text-small text-muted-foreground tabular-nums">
        <span>{nodes.length} {nodes.length === 1 ? "node" : "nodes"}</span>
        <span>{scene.links.length} {scene.links.length === 1 ? "link" : "links"}</span>
      </div>
    </div>
  )

  if (!full) return surface
  return (
    <Dialog.Root open onOpenChange={setFull}>
      <Dialog.Portal>
        <Dialog.Content className="fixed inset-0 z-40 bg-background" aria-describedby={undefined}
          onOpenAutoFocus={e => { e.preventDefault(); expand.current?.focus() }}
          onCloseAutoFocus={e => { e.preventDefault(); expand.current?.focus() }}>
          <Dialog.Title className="sr-only">Memory graph</Dialog.Title>
          {surface}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
