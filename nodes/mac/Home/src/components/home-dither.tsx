import { lazy, Suspense, useEffect, useState } from "react"
import { useReducedMotionConfig } from "motion/react"
import { useTheme } from "next-themes"
import { useAwake } from "@/hooks/use-awake"
import { cn } from "@/lib/utils"

const Dither = lazy(() => import("@/vendor/reactbits/dither"))

/** The website's logo colours: light on white, and on Home's dark background. */
const looks = {
  light: { background: "#ffffff", palette: ["#ffffff", "#F784AA", "#E85262", "#507EEC", "#B8DC36"] },
  dark: { background: "#1d1e22", palette: ["#1d1e22", "#F784AA", "#E85262", "#507EEC", "#B8DC36"] },
}

/** How long the band keeps moving after the last pointer, wheel or key input in the window. */
const STIRRED_MS = 30_000
/** How long after the last key or wheel input it moves again. */
const SETTLED_MS = 700

/**
 * True until the window has had no pointer, wheel or key input for `ms`, and again from the next input. One timer,
 * re-armed only when it fires, so moving the pointer costs a timestamp, not a timer.
 */
function useStirred(ms: number, enabled: boolean) {
  const [stirred, setStirred] = useState(true)
  useEffect(() => {
    if (!enabled) return
    setStirred(true)
    let last = performance.now()
    let timer = 0
    const check = () => {
      const left = ms - (performance.now() - last)
      if (left > 0) timer = window.setTimeout(check, left)
      else { timer = 0; setStirred(false) }
    }
    const stir = () => {
      last = performance.now()
      if (timer) return
      setStirred(true)
      timer = window.setTimeout(check, ms)
    }
    timer = window.setTimeout(check, ms)
    const events = ["pointermove", "pointerdown", "wheel", "keydown"] as const
    events.forEach((e) => window.addEventListener(e, stir, { passive: true, capture: true }))
    return () => {
      clearTimeout(timer)
      events.forEach((e) => window.removeEventListener(e, stir, { capture: true }))
    }
  }, [ms, enabled])
  return stirred
}

/** False while he types or scrolls and for `ms` after, so those get every frame the window has. */
function useSettled(ms: number, enabled: boolean) {
  const [settled, setSettled] = useState(true)
  useEffect(() => {
    if (!enabled) return
    let last = -Infinity
    let timer = 0
    const check = () => {
      const left = ms - (performance.now() - last)
      if (left > 0) timer = window.setTimeout(check, left)
      else { timer = 0; setSettled(true) }
    }
    const busy = () => {
      const now = performance.now()
      // One key on its own is a shortcut, not typing.
      const alone = now - last > ms
      last = now
      if (timer || alone) return
      setSettled(false)
      timer = window.setTimeout(check, ms)
    }
    window.addEventListener("keydown", busy, { capture: true })
    window.addEventListener("wheel", busy, { passive: true, capture: true })
    return () => {
      clearTimeout(timer)
      setSettled(true)
      window.removeEventListener("keydown", busy, { capture: true })
      window.removeEventListener("wheel", busy, { capture: true })
    }
  }, [ms, enabled])
  return settled
}

/**
 * The website's dither as one band across the top of the whole window, behind every page and pane, fading out under
 * the title. The band's first paint is a still, and the live effect fades in once the window is idle. It draws one
 * canvas pixel per dither cell, at most 8 frames a second, holds still while he types or scrolls, rests where it is
 * after 30 seconds without input and moves again at the next, stops while the window is hidden or in the background, and stays still under Reduce Motion.
 */
export function HomeDither({ still, theme: forced, scale = 3.2, palette }: { still?: boolean; theme?: "light" | "dark"; scale?: number; /** An area's own colours in place of the logo's four. */ palette?: string[] }) {
  const reduce = Boolean(useReducedMotionConfig())
  const awake = useAwake()
  const stirred = useStirred(STIRRED_MS, awake && !reduce && !still)
  const settled = useSettled(SETTLED_MS, awake && !reduce && !still)
  const { resolvedTheme } = useTheme()
  const theme = forced ?? (resolvedTheme === "dark" ? "dark" : "light")
  const look = looks[theme]
  const [on, setOn] = useState(false)
  const [live, setLive] = useState(false)
  useEffect(() => {
    if (reduce || still) return
    const idle = window.requestIdleCallback ?? ((fn: () => void) => window.setTimeout(fn, 300))
    const id = idle(() => setOn(true))
    return () => (window.cancelIdleCallback ?? clearTimeout)(id)
  }, [reduce, still])
  useEffect(() => {
    if (!on) return
    let id = requestAnimationFrame(() => (id = requestAnimationFrame(() => setLive(true))))
    return () => cancelAnimationFrame(id)
  }, [on])
  return (
    <div aria-hidden className="home-dither" data-live={(live && !reduce) || undefined} data-theme={theme}>
      <div className={cn("home-dither-band", still && "home-dither-raw")}>
      {((on && !reduce) || still) && (
        <Suspense fallback={null}>
          <Dither
            palette={palette ? [look.background, ...palette] : look.palette}
            backgroundColor={look.background}
            waveColor="#507EEC"
            colorNum={5}
            pixelSize={3}
            waveSpeed={0.03}
            waveFrequency={2.4}
            waveAmplitude={0.32}
            brightness={0.18}
            scale={scale}
            enableMouseInteraction={false}
            clickRipple={false}
            intro={false}
            dpr={still ? 1 : 1 / 3}
            fps={8}
            disableAnimation={Boolean(still) || !awake || !stirred || !settled}
          />
        </Suspense>
      )}
        {!still && <div className="home-dither-still" />}
      </div>
    </div>
  )
}

