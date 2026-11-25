import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { directions, setDirection, useDirectionIndex } from "@/lib/direction"
import "./proto-picker.css"

/** Harness chrome from the prototype skill's PICKER.md, verbatim: flips between the rev 6 directions. */
export function ProtoPicker() {
  const current = useDirectionIndex()
  const nav = useRef<HTMLElement>(null)
  const items = useRef<(HTMLButtonElement | null)[]>([])
  const highlight = useRef<HTMLSpanElement>(null)
  const [ready, setReady] = useState(false)
  const move = () => {
    const el = items.current[current]
    if (!el || !highlight.current) return
    highlight.current.style.width = el.offsetWidth + "px"
    highlight.current.style.transform = `translateX(${el.offsetLeft}px)`
  }
  useLayoutEffect(move)
  useEffect(() => {
    requestAnimationFrame(() => requestAnimationFrame(() => setReady(true)))
    const key = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement
      if (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable) return
      if (e.metaKey || e.ctrlKey || e.altKey) return
      const n = parseInt(e.key, 10)
      const i = directions.findIndex((_, j) => j === n - 1)
      if (i >= 0) setDirection(i)
      else if (e.key === "ArrowRight" && !document.querySelector("[role=dialog]")) setDirection((current + 1) % directions.length)
      else if (e.key === "ArrowLeft" && !document.querySelector("[role=dialog]")) setDirection((current - 1 + directions.length) % directions.length)
    }
    window.addEventListener("keydown", key)
    window.addEventListener("resize", move)
    return () => { window.removeEventListener("keydown", key); window.removeEventListener("resize", move) }
  })
  return (
    <nav ref={nav} className="proto-picker" aria-label="Prototype variants" data-ready={ready ? "" : undefined}>
      <span ref={highlight} className="proto-picker-highlight" aria-hidden="true" />
      {directions.map((d, i) => (
        <button key={d.id} ref={(el) => { items.current[i] = el }} className="proto-picker-item" data-active={i === current ? "" : undefined} aria-current={i === current ? "true" : undefined} onClick={() => setDirection(i)}>{d.name}</button>
      ))}
    </nav>
  )
}
