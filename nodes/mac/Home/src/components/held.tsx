import { useEffect, useRef, useState } from "react"
import { homeKey, ROOM_KEY, SNAPSHOT_MAX_AGE_MS } from "@/bridge/snapshot"
import { cn } from "@/lib/utils"
import { Skeleton } from "./ui/skeleton"

/** The space the shared core's rows last took on Home: how tall each request was, how many conversations were working, and when each to-do is due. None of what they say. */
export interface Room { asks: number[]; working: number; todos: [id: string, due: number][] }

/** Home while the core hasn't been read: what it last held, or null when that isn't known, and whether the answer is on its way, slow, or can't come. */
export interface Held { state: "reading" | "late" | "offline"; room: Room | null }

/** A read slower than this says so, and nothing waits for it any more. */
export const LATE_MS = 4000
const MOST = 12
const says = { reading: "", late: "Taking longer than usual", offline: "Not loaded while offline" }

function readRoom(): Room | null {
  try {
    const saved = JSON.parse(localStorage.getItem(ROOM_KEY) ?? "null")
    const key = homeKey()
    if (!key || saved?.key !== key || !(Math.abs(Date.now() - saved.at) < SNAPSHOT_MAX_AGE_MS)) return null
    const { asks, working, todos } = saved
    return Array.isArray(asks) && Array.isArray(todos) && typeof working === "number" ? { asks, working, todos } : null
  } catch {
    return null
  }
}

/** The space to keep while the core is read, then null, when the room Home takes now is kept for the next opening. */
export function useHeld({ loading, offline }: { loading?: boolean; offline?: boolean }, now: Omit<Room, "asks"> & { asks: string[] }): Held | null {
  const [room] = useState(readRoom)
  const [late, setLate] = useState(false)
  useEffect(() => {
    if (!loading || offline) return setLate(false)
    const timer = setTimeout(() => setLate(true), LATE_MS)
    return () => clearTimeout(timer)
  }, [loading, offline])
  const latest = useRef(now)
  latest.current = now
  const changed = JSON.stringify(now)
  useEffect(() => {
    if (loading) return
    const timer = setTimeout(() => {
      const key = homeKey()
      if (!key) return
      const { working, todos } = latest.current
      const asks = [...document.querySelectorAll<HTMLElement>("[data-home] [data-ask]")].map((el) => el.offsetHeight).filter(Boolean)
      try { localStorage.setItem(ROOM_KEY, JSON.stringify({ key, at: Date.now(), asks: asks.slice(0, MOST), working: Math.min(working, MOST), todos: todos.slice(0, MOST) })) } catch { /* Next time opens as a first one does. */ }
    }, 300)
    return () => clearTimeout(timer)
  }, [loading, changed])
  return loading ? { state: offline ? "offline" : late ? "late" : "reading", room } : null
}

/** One row's space. It moves only while its row is on its way, and the first says why once it isn't. */
function Blank({ held, first, className }: { held: Held; first: boolean; className?: string }) {
  return (
    <Skeleton className={cn("grid place-items-center overflow-hidden text-small text-muted-foreground", held.state !== "reading" && "motion-safe:animate-none", className)}>
      {first && (says[held.state] || <span className="sr-only">Loading</span>)}
    </Skeleton>
  )
}

export function HeldAsks({ held }: { held: Held }) {
  return <div role="status">{held.room?.asks.map((height, i) => <div key={i} className="pb-2" style={{ height }}><Blank held={held} first={!i} className="h-full rounded-[14px]" /></div>)}</div>
}

export function HeldWorking({ held }: { held: Held }) {
  return (
    <div role="status">
      {Array.from({ length: held.room?.working ?? 0 }, (_, i) => (
        <div key={i} className="relative px-3 py-1.5">
          <span aria-hidden className="block text-body">&nbsp;</span><span aria-hidden className="block text-small">&nbsp;</span>
          <Blank held={held} first={!i} className="absolute inset-x-3 inset-y-1 rounded-row" />
        </div>
      ))}
    </div>
  )
}

export function HeldToDo({ held, first }: { held: Held; first: boolean }) {
  return <div className="relative px-3 py-1.5"><span aria-hidden className="block text-body">&nbsp;</span><Blank held={held} first={first} className="absolute inset-x-3 inset-y-1 rounded-row" /></div>
}
