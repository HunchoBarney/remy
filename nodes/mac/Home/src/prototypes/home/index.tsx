import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import type { View } from "@/shell"
import { useClient, useRemyState } from "@/state"
import { Fleet } from "./fleet"
import { Stream } from "./stream"
import { Bento } from "./bento"
import "./proto.css"

const variants = [
  { name: "Fleet", render: Fleet },
  { name: "Stream", render: Stream },
  { name: "Control Center", render: Bento },
]

const initial = () => {
  const v = Number(new URLSearchParams(location.search).get("v"))
  return v >= 1 && v <= variants.length ? v - 1 : 0
}
let chosen = initial()

/** The prototype picker (skills/prototype PICKER.md, verbatim): numbers or arrows switch, ?v= keeps the pick. Toasts own bottom-centre, so it sits on top. */
function Picker({ current, set }: { current: number; set: (i: number) => void }) {
  const nav = useRef<HTMLElement>(null)
  const items = useRef<(HTMLButtonElement | null)[]>([])
  const [ready, setReady] = useState(false)
  const [box, setBox] = useState({ x: 0, w: 0 })
  useLayoutEffect(() => {
    const move = () => { const el = items.current[current]; if (el) setBox({ x: el.offsetLeft, w: el.offsetWidth }) }
    move()
    window.addEventListener("resize", move)
    return () => window.removeEventListener("resize", move)
  }, [current])
  useEffect(() => { requestAnimationFrame(() => requestAnimationFrame(() => setReady(true))) }, [])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement
      if (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable || e.metaKey || e.ctrlKey || e.altKey) return
      if (document.querySelector("[role=dialog]")) return
      const n = parseInt(e.key, 10)
      if (n >= 1 && n <= variants.length) set(n - 1)
      else if (e.key === "ArrowRight") set((current + 1) % variants.length)
      else if (e.key === "ArrowLeft") set((current - 1 + variants.length) % variants.length)
    }
    document.addEventListener("keydown", onKey)
    return () => document.removeEventListener("keydown", onKey)
  }, [current, set])
  return createPortal(
    <nav ref={nav} className="proto-picker" data-position="top" data-ready={ready || undefined} aria-label="Prototype variants">
      <span className="proto-picker-highlight" aria-hidden style={{ width: box.w, transform: "translateX(" + box.x + "px)" }} />
      {variants.map((v, i) => (
        <button key={v.name} ref={(el) => { items.current[i] = el }} className="proto-picker-item" data-active={i === current || undefined} aria-current={i === current ? "true" : undefined} onClick={() => set(i)}>{v.name}</button>
      ))}
    </nav>,
    document.body
  )
}

export function HomeProto({ go }: { go: (view: View) => void }) {
  const client = useClient()
  const { features } = useRemyState()
  useEffect(() => client.loadUsage(), [client, features])
  const [current, setCurrent] = useState(chosen)
  const set = (i: number) => {
    chosen = i
    setCurrent(i)
    const url = new URL(location.href)
    url.searchParams.set("v", String(i + 1))
    history.replaceState(null, "", url)
  }
  const Variant = variants[current].render
  return (
    <>
      <Variant key={current} go={go} />
      <Picker current={current} set={set} />
    </>
  )
}
