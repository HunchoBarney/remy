import { memo, useContext, useEffect, useId, useRef } from "react"
import { animate, motion, useMotionValue, useReducedMotionConfig, useTransform, type MotionValue } from "motion/react"
import { useAwake } from "@/hooks/use-awake"
import { outOfView } from "@/lib/out-of-view"
import { cn } from "@/lib/utils"
import { FaceOnce } from "./remy-mark"

/** The thinking wave moves an arm by about a pixel, slowly: more frames a second than this can't be seen. */
const WAVE_FPS = 24

/**
 * The desktop buddy's character on the web: the Pillow D-pad with Drops
 * eyes, ported from nodes/mac/Sources/RemyBuddy (RemyMark.swift,
 * BuddyModel.swift, MarkMotion). Same 100-unit grid, colours, eye poses,
 * timings and per-state motion: arms reach with the voice while listening,
 * a wave runs round them while thinking, one arm presses while working, a
 * hop on done and a shake on error. Reduce Motion keeps only the pose cross-fades. The idle glances, blinks and the
 * working press run only while the window is shown and focused.
 */
export type CharacterState = "idle" | "listening" | "speaking" | "thinking" | "acting" | "confirm" | "done" | "error"

type Pose = { dx: number; cy: number; rx: number; top: number; bottom: number }
const rest: Pose = { dx: 0, cy: 48.4, rx: 4.3, top: 5.6, bottom: 5.6 }
const poses: Record<CharacterState, Pose> = {
  idle: rest,
  listening: { dx: 0, cy: 47.55, rx: 4.57, top: 6.545, bottom: 6.545 },
  speaking: { dx: 0, cy: 47.55, rx: 4.57, top: 6.545, bottom: 6.545 },
  thinking: { dx: -2.2, cy: 46.4, rx: 4.1, top: 5.2, bottom: 5.2 },
  acting: { dx: 3.6, cy: 48.4, rx: 4.3, top: 5.15, bottom: 5.15 },
  confirm: { dx: 2.4, cy: 48.4, rx: 4.3, top: 5.6, bottom: 5.6 },
  done: { dx: 0, cy: 49.24, rx: 4.3, top: 4.2, bottom: -2.39 },
  error: { dx: 0, cy: 49.8, rx: 4.3, top: 2.6, bottom: 4.4 },
}

const glance = { duration: 0.24, ease: [0.77, 0, 0.175, 1] as const }
const settle = { duration: 0.2, ease: [0.23, 1, 0.32, 1] as const }
const listen = { type: "spring" as const, visualDuration: 0.4, bounce: 0.3 }
const gentle = { duration: 0.2, ease: "easeInOut" as const }

const arms = [
  { color: "#E85262", dir: [0, -1], wedge: "M0,0L100,0L50,50Z" },
  { color: "#B8DC36", dir: [1, 0], wedge: "M100,0L100,100L50,50Z" },
  { color: "#507EEC", dir: [0, 1], wedge: "M100,100L0,100L50,50Z" },
  { color: "#F784AA", dir: [-1, 0], wedge: "M0,100L0,0L50,50Z" },
] as const

/** The Pillow outline with one arm pulled in by press, its corners rounded as in MarkGeometry.outline. */
function outline(arm: number, press: number) {
  const [t, r, b, l] = [0, 1, 2, 3].map((i) => (i === arm ? press : 0))
  const c: [number, number, number][] = [
    [30, 4 + t, 10], [70, 4 + t, 10], [70, 30, 9], [96 - r, 30, 10], [96 - r, 70, 10], [70, 70, 9],
    [70, 96 - b, 10], [30, 96 - b, 10], [30, 70, 9], [4 + l, 70, 10], [4 + l, 30, 10], [30, 30, 9],
  ]
  const n = c.length
  const last = c[n - 1]
  let d = "M" + (last[0] + c[0][0]) / 2 + "," + (last[1] + c[0][1]) / 2
  for (let i = 0; i < n; i++) {
    const [px, py, rad] = c[i]
    const [ax, ay] = c[(i - 1 + n) % n]
    const [bx, by] = c[(i + 1) % n]
    const la = Math.hypot(ax - px, ay - py), lb = Math.hypot(bx - px, by - py)
    const sx = px + ((ax - px) / la) * rad, sy = py + ((ay - py) / la) * rad
    const ex = px + ((bx - px) / lb) * rad, ey = py + ((by - py) / lb) * rad
    const sweep = (px - ax) * (by - py) - (py - ay) * (bx - px) > 0 ? 1 : 0
    d += "L" + sx + "," + sy + "A" + rad + "," + rad + " 0 0 " + sweep + " " + ex + "," + ey
  }
  return d + "Z"
}

/** Both eyes: ellipses whose lower half can flip upward, so the open eye morphs into the done arc. */
function eyes(dx: number, cy: number, rx: number, top: number, bottom: number) {
  const k = 0.5523
  return [42 + dx, 58 + dx].map((cx) =>
    "M" + (cx - rx) + "," + cy +
    "C" + (cx - rx) + "," + (cy - k * top) + " " + (cx - k * rx) + "," + (cy - top) + " " + cx + "," + (cy - top) +
    "C" + (cx + k * rx) + "," + (cy - top) + " " + (cx + rx) + "," + (cy - k * top) + " " + (cx + rx) + "," + cy +
    "C" + (cx + rx) + "," + (cy + k * bottom) + " " + (cx + k * rx) + "," + (cy + bottom) + " " + cx + "," + (cy + bottom) +
    "C" + (cx - k * rx) + "," + (cy + bottom) + " " + (cx - rx) + "," + (cy + k * bottom) + " " + (cx - rx) + "," + cy + "Z"
  ).join("")
}

function Arm({ index, press, x, y, id }: { index: number; press: MotionValue<number>; x: MotionValue<number>; y: MotionValue<number>; id: string }) {
  const d = useTransform(press, (p) => outline(index, p))
  return (
    <motion.g style={{ x, y }}>
      <motion.path d={d} fill={arms[index].color} clipPath={"url(#w" + index + id + ")"} mask={"url(#g" + id + ")"} />
    </motion.g>
  )
}

/**
 * A blink: both eyes squash to a tenth of their height about their centre line and open again, 70 ms closing and
 * 130 ms opening. The browser runs it as a Web Animation, so it costs no script frames.
 */
function blinkEyes(el: SVGPathElement | null, cy: number) {
  if (!el?.animate) return
  el.style.transformOrigin = `0px ${cy}px`
  el.animate([
    { transform: "scaleY(1)", easing: "cubic-bezier(0.77, 0, 0.175, 1)" },
    { transform: "scaleY(0.1)", offset: 0.35, easing: "cubic-bezier(0.23, 1, 0.32, 1)" },
    { transform: "scaleY(1)" },
  ], { duration: 200 })
}

/**
 * The idle glance: the eyes slide sideways by `x` in 240 ms, as a Web Animation, and stay there. It starts from where
 * the eyes are now, so a glance cut short by a state change turns back without a jump.
 */
function glanceTo(el: SVGGElement | null, x: number) {
  if (!el) return
  const to = `translateX(${x}px)`
  if ((el.style.transform || "translateX(0px)") === to) return
  const from = getComputedStyle(el).transform
  el.style.transform = to
  el.animate?.([{ transform: from }, { transform: to }], { duration: 240, easing: "cubic-bezier(0.77, 0, 0.175, 1)" })
}

type CharacterProps = { state?: CharacterState; level?: number; size?: number; className?: string; label?: string }
const dots: Partial<Record<CharacterState, string>> = { thinking: "bg-blue work-pulse", acting: "bg-blue work-pulse", confirm: "bg-coral", error: "bg-coral", done: "bg-lime-600 dark:bg-lime-500" }

/** Where the new app keeps his face to one place, a state that has a name is a dot and the rest is nothing. */
export const RemyCharacter = memo(function RemyCharacter(props: CharacterProps) {
  if (!useContext(FaceOnce)) return <Character {...props} />
  const { state = "idle", size = 28, className, label } = props
  return label ? <span role="img" aria-label={label} className={cn("grid place-items-center", className)} style={{ width: size, height: size }}><span ref={outOfView} className={cn("size-[7px] rounded-full", dots[state] ?? "bg-faint")} /></span> : null
})

function Character({ state = "idle", level = 0, size = 28, className, label }: CharacterProps) {
  const id = useId().replace(/:/g, "")
  const reduce = Boolean(useReducedMotionConfig())
  const awake = useAwake()
  const pose = { dx: useMotionValue(rest.dx), cy: useMotionValue(rest.cy), rx: useMotionValue(rest.rx), top: useMotionValue(rest.top), bottom: useMotionValue(rest.bottom) }
  const eyesRef = useRef<SVGPathElement>(null)
  const glanceRef = useRef<SVGGElement>(null)
  const presses = [useMotionValue(0), useMotionValue(0), useMotionValue(0), useMotionValue(0)]
  const offsets = arms.map(() => ({ x: useMotionValue(0), y: useMotionValue(0) }))
  const listening = useMotionValue(0)
  const waving = useMotionValue(0)
  const signal = useMotionValue(0)
  const lift = useMotionValue(0)
  const stretch = useMotionValue(1)
  const shake = useMotionValue(0)
  const shown = useRef(0)
  const target = useRef(0)
  target.current = level
  const d = useTransform([pose.dx, pose.cy, pose.rx, pose.top, pose.bottom] as MotionValue<number>[], (v: number[]) => eyes(v[0], v[1], v[2], v[3], v[4]))
  const squash = useTransform(stretch, (s) => 2 - s)

  const to = (p: Pose, transition: object) => {
    const t = reduce ? gentle : transition
    for (const key of Object.keys(p) as (keyof Pose)[]) animate(pose[key], p[key], t)
  }

  useEffect(() => {
    const live = state === "listening" || state === "speaking"
    animate(signal, state === "listening" ? 1 : 0, { duration: live ? 0.12 : 0.3, ease: "easeOut" })
    animate(listening, live ? 1 : 0, { duration: live ? 0.12 : 0.3, ease: "easeOut" })
    animate(waving, state === "thinking" && !reduce ? 1 : 0, { duration: 0.3, ease: "easeOut" })
    if (state !== "error") presses.forEach((p) => animate(p, 0, { type: "spring", duration: 0.4, bounce: 0 }))
    to(poses[state], state === "listening" || state === "speaking" ? listen : state === "done" || state === "error" ? settle : glance)
    if (state === "done" && !reduce) {
      animate(lift, [0, 4, 0, 0], { duration: 0.62, times: [0, 0.27, 0.52, 1], ease: "easeInOut" })
      animate(stretch, [1, 1.04, 1, 0.9], { duration: 0.32, times: [0, 0.31, 0.84, 1], ease: "easeInOut" }).then(() => animate(stretch, 1, { type: "spring", duration: 0.3, bounce: 0.35 }))
    }
    if (state === "error" && !reduce) {
      animate(shake, [0, -3, 3, -2, 2, 0], { duration: 0.44, times: [0, 0.14, 0.32, 0.5, 0.66, 1] })
      presses.forEach((p) => animate(p, 1.4, { duration: 0.25, ease: "easeOut" }))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, reduce])

  useEffect(() => {
    if (reduce || !awake) return
    const timers: ReturnType<typeof setTimeout>[] = []
    const later = (ms: number, fn: () => void) => timers.push(setTimeout(fn, ms))
    if (state === "idle") {
      const look = () => later(9000 + Math.random() * 7000, () => {
        glanceTo(glanceRef.current, Math.random() < 0.5 ? -2.6 : 2.6)
        later(600 + Math.random() * 500, () => { glanceTo(glanceRef.current, 0); look() })
      })
      look()
    }
    if (state === "acting") {
      const press = () => {
        animate(presses[1], 3, { duration: 0.12, ease: "easeOut" })
        later(120, () => animate(presses[1], 0, { duration: 0.16, ease: "easeOut" }))
        later(1600, press)
      }
      later(60, press)
    }
    return () => {
      timers.forEach(clearTimeout)
      if (state === "idle") glanceTo(glanceRef.current, 0)
      if (state === "acting") animate(presses[1], 0, { duration: 0.16, ease: "easeOut" })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, reduce, awake])

  useEffect(() => {
    if (state === "done" || state === "error" || reduce || !awake) return
    let timer: ReturnType<typeof setTimeout>
    const blink = (wait: number) => {
      timer = setTimeout(() => {
        blinkEyes(eyesRef.current, pose.cy.get())
        blink(70 + 3500 + Math.random() * 3500)
      }, wait)
    }
    blink(3500 + Math.random() * 3500)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, reduce, awake])

  useEffect(() => {
    const weights = [1, 0.8, 0.6, 0.8]
    let id = 0
    let wait = 0
    const frame = (ms: number) => {
      const goal = target.current
      shown.current += (goal - shown.current) * (goal > shown.current ? 0.55 : 0.12)
      const t = ms / 1000
      arms.forEach((arm, i) => {
        const reach = reduce ? 0 : shown.current * listening.get() * 5.5 * weights[i] + waving.get() * 2.6 * Math.sin(2 * Math.PI * 0.85 * t - (i * Math.PI) / 2)
        offsets[i].x.set(arm.dir[0] * reach)
        offsets[i].y.set(arm.dir[1] * reach)
      })
      if (reduce) return
      if (state === "thinking") {
        if (awake) wait = window.setTimeout(() => { id = requestAnimationFrame(frame) }, 1000 / WAVE_FPS)
      } else if (waving.get() > 0 || listening.isAnimating() || (listening.get() > 0 && Math.abs(goal - shown.current) > 0.002)) id = requestAnimationFrame(frame)
    }
    id = requestAnimationFrame(frame)
    return () => { cancelAnimationFrame(id); clearTimeout(wait) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, reduce, awake, level])

  return (
    <svg width={size} height={size} viewBox="0 0 100 100" className={className} style={{ overflow: "visible" }} role={label ? "img" : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
      <defs>
        {arms.map((arm, i) => <clipPath key={i} id={"w" + i + id}><path d={arm.wedge} /></clipPath>)}
        <mask id={"g" + id} maskUnits="userSpaceOnUse" x="-20" y="-20" width="140" height="140">
          <rect x="-20" y="-20" width="140" height="140" fill="#fff" />
          <path d="M0,0L100,100M100,0L0,100" stroke="#000" strokeWidth="2.4" />
          <circle cx="50" cy="50" r="21" fill="#000" />
        </mask>
      </defs>
      <motion.g style={{ x: shake, y: useTransform(lift, (v) => -v), scaleY: stretch, scaleX: squash, originX: 0.5, originY: 1 }}>
        {arms.map((_, i) => <Arm key={i} index={i} press={presses[i]} x={offsets[i].x} y={offsets[i].y} id={id} />)}
        <circle cx="50" cy="50" r="19" className="fill-white dark:fill-black" />
        <g ref={glanceRef}>
          <motion.path ref={eyesRef} d={d} className="fill-ink dark:fill-paper" />
        </g>
        <motion.path d="M77.96,8.55A50,50 0 0 1 91.45,22.04" fill="none" strokeWidth="4" strokeLinecap="round" className="stroke-ink dark:stroke-paper" style={{ opacity: signal }} />
      </motion.g>
    </svg>
  )
}
