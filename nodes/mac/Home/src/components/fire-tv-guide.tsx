import { useEffect, useState } from "react"
import { AnimatePresence, motion, useReducedMotionConfig } from "motion/react"
import guide from "../../../Resources/TVGuide/steps.json"
import { cn } from "@/lib/utils"

type Screen = "list" | "list-dev" | "about" | "dev"
/** One moment of the Fire OS Settings path: which screen, where the focus sits, how many presses on the name, and ADB debugging's value. */
type Shot = { screen: Screen; focus: number; presses?: number; adb?: boolean }

const screens: Record<Screen, { title: string; rows: string[] }> = {
  list: { title: "My Fire TV", rows: ["About", "Legal & Compliance", "Sync Amazon Content", "Restart", "Reset to Factory Defaults"] },
  "list-dev": { title: "My Fire TV", rows: ["About", "Developer options", "Legal & Compliance", "Sync Amazon Content", "Restart"] },
  about: { title: "About", rows: ["Fire TV Stick 4K", "Storage", "Network", "Check for Updates"] },
  dev: { title: "Developer options", rows: ["ADB debugging", "Install unknown apps"] },
}

/** The still each step rests on, and the one exported to Resources/TVGuide for the native onboarding. */
export const tvGuideFrames = {
  "about-x7": { screen: "about", focus: 0, presses: 7 },
  "adb-debugging": { screen: "dev", focus: 0, adb: true },
} satisfies Record<string, Shot>

const rest: [Shot, Shot] = [tvGuideFrames["about-x7"], tvGuideFrames["adb-debugging"]]

/** The loop: step one plays while step two rests on its still, then the other way round. */
const timeline: { step: 0 | 1; shot: Shot; ms: number }[] = [
  { step: 0, shot: { screen: "list", focus: 0 }, ms: 1000 },
  { step: 0, shot: { screen: "about", focus: 0, presses: 0 }, ms: 500 },
  ...[1, 2, 3, 4, 5, 6, 7].map((presses) => ({ step: 0 as const, shot: { screen: "about" as const, focus: 0, presses }, ms: presses === 7 ? 1400 : 210 })),
  { step: 1, shot: { screen: "list-dev", focus: 0 }, ms: 800 },
  { step: 1, shot: { screen: "list-dev", focus: 1 }, ms: 900 },
  { step: 1, shot: { screen: "dev", focus: 0, adb: false }, ms: 800 },
  { step: 1, shot: { screen: "dev", focus: 0, adb: true }, ms: 2000 },
]

const ROW = 36
const TOP = 66

/** Fire OS's Settings, drawn: a dark list with a white focus that moves down it. */
export function FireTvScreen({ shot, className }: { shot: Shot; className?: string }) {
  const reduce = Boolean(useReducedMotionConfig())
  const { title, rows } = screens[shot.screen]
  const move = reduce ? { duration: 0 } : { type: "spring", duration: 0.34, bounce: 0 } as const
  return (
    <svg viewBox="0 0 480 270" className={cn("block", className)} style={{ fontFamily: "var(--font-sans)" }} aria-hidden>
      <rect width="480" height="270" fill="#0e1014" />
      <AnimatePresence initial={false}>
        <motion.g key={shot.screen} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: reduce ? 0 : 0.16 }}>
          <text x="32" y="44" fontSize="21" fontWeight="600" fill="#f3f4f6" letterSpacing="-0.2">{title}</text>
          <motion.g initial={false} animate={{ y: shot.focus * ROW }} transition={move}>
            <motion.rect x="22" y={TOP} width="270" height={ROW - 4} rx="6" fill="#f3f4f6" animate={{ opacity: shot.presses ? [0.82, 1] : 1 }} transition={{ duration: 0.18 }} key={shot.presses ?? "focus"} />
          </motion.g>
          {rows.map((row, i) => {
            const y = TOP + i * ROW + (ROW - 4) / 2 + 5
            const on = i === shot.focus
            return (
              <g key={row}>
                <text x="38" y={y} fontSize="14" fontWeight={on ? 600 : 400} fill={on ? "#0e1014" : "#c4c8cf"} style={{ transition: reduce ? undefined : "fill 160ms ease" }}>{row}</text>
                {shot.screen === "dev" && i === 0 && <text x="276" y={y} fontSize="12" fontWeight="600" textAnchor="end" fill={on ? "#0e1014" : "#8a9099"}>{shot.adb ? "ON" : "OFF"}</text>}
              </g>
            )
          })}
          {[0, 1, 2].map((i) => <rect key={i} x="318" y={TOP + 6 + i * 18} width={[132, 118, 84][i]} height="7" rx="3.5" fill="#23272e" />)}
        </motion.g>
      </AnimatePresence>
      {shot.presses !== undefined && shot.presses > 0 && (
        <g transform={`translate(${292 - 6} ${TOP + (ROW - 4) / 2})`}>
          <rect x="-26" y="-12" width="52" height="24" rx="12" fill="#507eec" />
          <text x="0" y="5" fontSize="13" fontWeight="700" fill="#fff" textAnchor="middle" style={{ fontVariantNumeric: "tabular-nums" }}>×{shot.presses}</text>
        </g>
      )}
    </svg>
  )
}

/** Menu paths in a step read as the TV's own labels. */
function StepText({ text }: { text: string }) {
  const parts = text.split(/([A-Z][\w ]*?(?: › [\w ]+?)+)(?=[.,]|$)/)
  return <>{parts.map((p, i) => (i % 2 ? <span key={i} className="font-medium text-foreground">{p}</span> : p))}</>
}

/** Where ADB debugging lives on Fire OS: each step's screens beside its words. With Reduce Motion, each step holds its still. */
export function FireTvGuide() {
  const reduce = Boolean(useReducedMotionConfig())
  const [at, setAt] = useState(0)
  useEffect(() => {
    if (reduce) return
    const timer = setTimeout(() => setAt((n) => (n + 1) % timeline.length), timeline[at].ms)
    return () => clearTimeout(timer)
  }, [at, reduce])
  const now = timeline[at]
  return (
    <ol role="list" className="space-y-3">
      {guide.steps.map((text, i) => {
        const playing = !reduce && now.step === i
        return (
          <li key={text} className="flex items-start gap-3.5">
            <div className="w-[208px] shrink-0 overflow-hidden rounded-[8px] bg-black shadow-[0_0_0_1px_rgb(0_0_0/0.06)] dark:shadow-[0_0_0_1px_rgb(255_255_255/0.08)]">
              <FireTvScreen shot={playing ? now.shot : rest[i]} />
            </div>
            <p className="flex min-w-0 gap-2 pt-0.5 text-body text-pretty text-muted-foreground">
              <span className={cn("grid size-[18px] shrink-0 place-items-center rounded-full text-meta font-semibold tabular transition-colors duration-200", playing ? "bg-foreground text-background" : "bg-muted text-muted-foreground")} aria-hidden>{i + 1}</span>
              <span><StepText text={text} /></span>
            </p>
          </li>
        )
      })}
    </ol>
  )
}
