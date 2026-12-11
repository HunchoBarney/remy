import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { looks, replayLook, setLook, useLookIndex } from "./look"
import "./picker.css"

export function Picker() {
  const current = useLookIndex()
  const items = useRef<(HTMLButtonElement | null)[]>([])
  const [box, setBox] = useState({ x: 0, w: 0 })
  const [ready, setReady] = useState(false)

  useLayoutEffect(() => {
    const measure = () => {
      const el = items.current[current]
      if (el) setBox({ x: el.offsetLeft, w: el.offsetWidth })
    }
    measure()
    window.addEventListener("resize", measure)
    return () => window.removeEventListener("resize", measure)
  }, [current])

  useEffect(() => {
    let id = requestAnimationFrame(() => (id = requestAnimationFrame(() => setReady(true))))
    return () => cancelAnimationFrame(id)
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null
      if (t && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable)) return
      if (e.metaKey || e.ctrlKey || e.altKey) return
      const num = parseInt(e.key, 10)
      if (num >= 1 && num <= looks.length) setLook(num - 1)
      else if (e.key === "ArrowRight") setLook((current + 1) % looks.length)
      else if (e.key === "ArrowLeft") setLook((current - 1 + looks.length) % looks.length)
      else if ((e.key === "r" || e.key === "R") && !t?.closest?.("[data-item]")) replayLook()
    }
    document.addEventListener("keydown", onKey)
    return () => document.removeEventListener("keydown", onKey)
  }, [current])

  return (
    <nav className="proto-picker" aria-label="Prototype variants" data-ready={ready || undefined}>
      <span className="proto-picker-highlight" aria-hidden="true" style={{ width: box.w, transform: `translateX(${box.x}px)` }}></span>
      {looks.map((l, i) => (
        <button key={l.id} ref={(el) => { items.current[i] = el }} className="proto-picker-item" data-active={i === current || undefined} aria-current={i === current ? "true" : undefined} onClick={() => setLook(i)}>{l.name}</button>
      ))}
      <span className="proto-picker-divider" aria-hidden="true"></span>
      <button className="proto-picker-item proto-picker-replay" aria-label="Replay animation (R)" onClick={replayLook}>↻</button>
    </nav>
  )
}
