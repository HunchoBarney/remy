import { useLayoutEffect, useState, type PointerEvent as ReactPointerEvent } from "react"
import type { Did } from "@/work/model"
import { DidRow } from "./did"
import type { Route } from "./route"

interface Press { pointer: number; ids: string[] }

export function Lately({ did, route }: { did: Did[]; route: Route }) {
  const [press, setPress] = useState<Press>()
  useLayoutEffect(() => {
    if (!press) return
    const events = new AbortController()
    const options = { capture: true, signal: events.signal }
    let frame = 0
    const finish = () => setPress((current) => current === press ? undefined : current)
    const cancel = (event: PointerEvent) => { if (event.pointerId === press.pointer) finish() }
    const up = (event: PointerEvent) => {
      if (event.pointerId === press.pointer) frame = requestAnimationFrame(finish)
    }
    const out = (event: PointerEvent) => { if (event.pointerType === "mouse" && !event.relatedTarget && !frame) cancel(event) }
    window.addEventListener("pointerup", up, options)
    window.addEventListener("pointercancel", cancel, options)
    window.addEventListener("pointerout", out, options)
    window.addEventListener("blur", finish, { signal: events.signal })
    return () => { events.abort(); cancelAnimationFrame(frame); finish() }
  }, [press])

  const visible = press ? press.ids.flatMap((id) => did.find((d) => d.id === id) ?? []) : did.slice(0, 9)
  const hold = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0 || !event.isPrimary || event.ctrlKey || !(event.target instanceof Element) ||
      !event.target.closest("button:not(:disabled)")) return
    setPress({ pointer: event.pointerId, ids: visible.map(({ id }) => id) })
  }
  return (
    <section aria-label="Lately" className="touch-manipulation" onPointerDownCapture={hold}>
      <h3 className="mb-1 px-2 text-small font-semibold">Lately</h3>
      {visible.map((d) => <DidRow key={d.id} did={d} route={route} />)}
    </section>
  )
}
