import { useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode } from "react"
import { room } from "@/lib/room"
import { cn } from "@/lib/utils"
import { keptChoice } from "../../nav"

export const SIDE = 236
const goals = { min: 200, max: 360 }
export const goalsWidth = keptChoice<number>("remy.create.goalsWidth", SIDE, (n): n is number => typeof n === "number" && Number.isInteger(n) && n >= goals.min && n <= goals.max)
const detailsWidth = keptChoice<number>("remy.create.detailsWidth", 0, (n): n is number => typeof n === "number" && Number.isSafeInteger(n) && (n === 0 || n >= 300))
export const workspaceRoom = room(640)

export function Divider({ left = false }: { left?: boolean }) {
  const handle = useRef<HTMLDivElement>(null)
  const drag = useRef<{ id: number; start: number; width: number }>(undefined)
  const [size, setSize] = useState({ width: 0, max: 0 })
  const label = left ? "Goals" : "Details"
  const min = left ? goals.min : 300
  const choice = left ? goalsWidth : detailsWidth
  const reset = () => choice.set(left ? SIDE : 0)
  const direction = left ? 1 : -1
  useLayoutEffect(() => {
    const pane = handle.current!.parentElement!, workspace = pane.parentElement!
    const measure = () => {
      const width = pane.clientWidth
      const max = left ? goals.max : workspace.clientWidth - 340
      if (width && max >= min) setSize((was) => was.width === width && was.max === max ? was : { width, max })
    }
    measure()
    const resized = new ResizeObserver(measure)
    resized.observe(pane)
    if (!left) resized.observe(workspace)
    return () => {
      resized.disconnect()
      drag.current = undefined
      pane.style.removeProperty("--drag")
    }
  }, [left, min])
  const bound = (width: number, max = size.max) => Math.max(min, Math.min(max, Math.round(width)))
  const cancel = (e: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.id !== e.pointerId) return
    drag.current = undefined
    e.currentTarget.parentElement!.style.removeProperty("--drag")
  }
  const move = (e: PointerEvent<HTMLDivElement>, done: boolean) => {
    const from = drag.current
    if (!from || from.id !== e.pointerId) return
    const width = bound(from.width + direction * (e.clientX - from.start))
    const pane = e.currentTarget.parentElement!
    if (done) {
      cancel(e)
      if (width !== from.width) choice.set(width)
    } else pane.style.setProperty("--drag", width + "px")
  }
  return (
    <div ref={handle} role="separator" aria-label={label} aria-orientation="vertical" tabIndex={0}
      aria-valuemin={min} aria-valuemax={size.max || min} aria-valuenow={size.width || min}
      title={label + " — drag or use arrow keys to resize. Double-click or press Enter to reset."}
      className={cn("absolute inset-y-0 z-10 w-2 cursor-col-resize touch-none select-none outline-none after:absolute after:inset-y-1 after:left-[3px] after:w-0.5 after:rounded-full hover:after:bg-ring/60 focus-visible:after:bg-ring active:after:bg-ring", left ? "-right-1" : "-left-1 hidden group-data-[room~=640]/panes:block")}
      onPointerDown={(e) => {
        if (e.button !== 0 || drag.current || !size.width) return
        e.preventDefault()
        e.currentTarget.setPointerCapture(e.pointerId)
        drag.current = { id: e.pointerId, start: e.clientX, width: e.currentTarget.parentElement!.clientWidth }
      }}
      onPointerMove={(e) => move(e, false)}
      onPointerUp={(e) => move(e, true)}
      onPointerCancel={cancel}
      onLostPointerCapture={cancel}
      onDoubleClick={reset}
      onKeyDown={(e) => {
        if (!size.max || drag.current || e.altKey || e.ctrlKey || e.metaKey) return
        const step = direction * (e.shiftKey ? 32 : 8)
        if (e.key === "Enter") reset()
        else if (e.key === "Home") choice.set(min)
        else if (e.key === "End") choice.set(size.max)
        else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
          const pane = e.currentTarget.parentElement!, width = pane.clientWidth
          const max = left ? goals.max : pane.parentElement!.clientWidth - 340
          const next = bound(width + (e.key === "ArrowRight" ? step : -step), max)
          if (next !== width) choice.set(next)
        } else return
        e.preventDefault()
        e.stopPropagation()
      }}
    />
  )
}

export function Details({ draft, children }: { draft?: boolean; children?: ReactNode }) {
  const width = detailsWidth.use()
  const preferred = width ? width + "px" : draft ? "50%" : "clamp(300px, 42%, 460px)"
  return (
    <div className="relative flex h-2/5 min-w-0 shrink-0 group-data-[room~=640]/panes:h-auto group-data-[room~=640]/panes:w-[var(--drag,var(--preferred))] group-data-[room~=640]/panes:max-w-[calc(100%_-_340px)]" style={{ "--preferred": preferred } as CSSProperties}>
      {children}
      {children && <Divider />}
    </div>
  )
}
