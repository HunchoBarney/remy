import { lazy, Suspense, useEffect, useState } from "react"
import { useReducedMotionConfig } from "motion/react"
import { useTheme } from "next-themes"
import { cn } from "@/lib/utils"

const Dither = lazy(() => import("@/vendor/reactbits/dither"))

/** The website's logo colours: light on white, and on Home's dark background. */
const looks = {
  light: { background: "#ffffff", palette: ["#ffffff", "#F784AA", "#E85262", "#507EEC", "#B8DC36"] },
  dark: { background: "#1d1e22", palette: ["#1d1e22", "#F784AA", "#E85262", "#507EEC", "#B8DC36"] },
}

/** Runs only while the window is shown and focused; a Home left open in the background draws nothing. */
function useAwake() {
  const read = () => !document.hidden && document.hasFocus()
  const [awake, setAwake] = useState(read)
  useEffect(() => {
    const update = () => setAwake(read())
    document.addEventListener("visibilitychange", update)
    window.addEventListener("focus", update)
    window.addEventListener("blur", update)
    return () => {
      document.removeEventListener("visibilitychange", update)
      window.removeEventListener("focus", update)
      window.removeEventListener("blur", update)
    }
  }, [])
  return awake
}

/**
 * The website's dither behind all of Home. Only the band under the title bar is live; below it a still of the same
 * dither covers the rest, so nothing recomposites the whole window. The band's first paint is a still too, and the
 * live effect fades in once the window is idle. It draws at most 12 frames a second, stops while the window is hidden
 * or in the background, and stays still under Reduce Motion.
 */
export function HomeDither({ still, theme: forced, scale = 3.2 }: { still?: boolean; theme?: "light" | "dark"; scale?: number }) {
  const reduce = Boolean(useReducedMotionConfig())
  const awake = useAwake()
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
      {!still && <div className="home-dither-floor" />}
      <div className={cn("home-dither-band", still && "home-dither-raw")}>
      {((on && !reduce) || still) && (
        <Suspense fallback={null}>
          <Dither
            palette={look.palette}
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
            dpr={1}
            fps={12}
            disableAnimation={Boolean(still) || !awake}
          />
        </Suspense>
      )}
        {!still && <div className="home-dither-still" />}
      </div>
    </div>
  )
}

