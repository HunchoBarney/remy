import type { CSSProperties, ReactNode } from "react"
import { motion, useReducedMotionConfig } from "motion/react"
import { AppLogo } from "@/components/app-logo"
import { CuaCursor } from "@/components/cua-cursor"
import { ShimmerText } from "@/vendor/boardui/agent-log"
import { cn } from "@/lib/utils"
import { agentColors, useRemyState } from "@/state"
import type { DeviceKind, Seen } from "./data"

/** How wide each kind draws relative to a laptop, so a TV reads bigger and a phone narrow. */
export const scale: Record<DeviceKind, number> = { tv: 1.15, windows: 1, mac: 1, ios: 0.4 }
const ratio: Record<DeviceKind, string> = { tv: "16 / 9", windows: "16 / 10", mac: "16 / 10", ios: "9 / 19" }

const slugs: Record<string, string> = { YouTube: "youtube", Spotify: "spotify", Notion: "notion", Slack: "slack", Gmail: "gmail" }
export function AppMark({ app, className }: { app: string; className?: string }) {
  return <AppLogo src={slugs[app] && "https://logos.composio.dev/api/" + slugs[app]} name={app} className={cn("bg-white/10 text-white/80", className)} />
}

/** A device drawn as itself: a laptop with its base, a monitor on its stand, a phone, a TV on its feet. Bezels and stands scale with the width; the screen is always dark glass. */
export function DeviceShape({ kind, width, children, ghost, className, style }: { kind: DeviceKind; width: number; children?: ReactNode; ghost?: boolean; className?: string; style?: CSSProperties }) {
  const phone = kind === "ios"
  const pad = Math.max(1.5, Math.round(width * (phone ? 0.05 : 0.022)))
  const radius = phone ? width * 0.2 : width * (kind === "tv" ? 0.03 : 0.045)
  const foot = Math.max(2, Math.round(width * 0.035))
  const stand = ghost ? "border border-dashed border-[var(--border-strong)]" : "bg-gradient-to-b from-zinc-300 to-zinc-400 dark:from-zinc-600 dark:to-zinc-700"
  return (
    <div className={cn("relative shrink-0", className)} style={{ width, ...style }}>
      <div className={cn("relative", ghost ? "border border-dashed border-[var(--border-strong)]" : "bg-[#0b0c0f] shadow-[0_12px_28px_-14px_rgb(0_0_0/0.55),inset_0_0_0_1px_rgb(255_255_255/0.06)]")} style={{ aspectRatio: ratio[kind], padding: ghost ? 0 : pad, borderRadius: radius }}>
        <div className={cn("relative size-full overflow-hidden", !ghost && "bg-[#121419]")} style={{ borderRadius: Math.max(1, radius - pad) }}>
          {children}
          {!ghost && <span aria-hidden className="pointer-events-none absolute inset-0 bg-[linear-gradient(140deg,rgb(255_255_255/0.08),transparent_38%)]" />}
          {phone && !ghost && width >= 24 && <span aria-hidden className="absolute left-1/2 w-[34%] -translate-x-1/2 rounded-full bg-black" style={{ top: pad + 1, height: Math.max(2, width * 0.06) }} />}
        </div>
      </div>
      {kind === "mac" && <div aria-hidden className={cn("mx-[-7%] rounded-t-[1px]", stand)} style={{ height: foot + 1, borderBottomLeftRadius: foot * 1.5, borderBottomRightRadius: foot * 1.5 }} />}
      {kind === "windows" && <><div aria-hidden className={cn("mx-auto w-[12%]", stand, ghost && "border-y-0")} style={{ height: foot * 2 }} /><div aria-hidden className={cn("mx-auto w-[34%] rounded-full", stand)} style={{ height: Math.max(2, foot * 0.7) }} /></>}
      {kind === "tv" && <div aria-hidden className="flex justify-between px-[16%]"><span className={cn("w-[5%] rounded-b-[2px]", stand)} style={{ height: foot }} /><span className={cn("w-[5%] rounded-b-[2px]", stand)} style={{ height: foot }} /></div>}
    </div>
  )
}

const paths = [
  { x: ["18%", "58%", "36%", "18%"], y: ["26%", "44%", "66%", "26%"] },
  { x: ["64%", "30%", "52%", "64%"], y: ["58%", "30%", "22%", "58%"] },
  { x: ["40%", "70%", "24%", "40%"], y: ["70%", "52%", "40%", "70%"] },
]

/** Each agent's cursor on the screen it works on, drifting while it works. Reduce Motion holds it still. */
function Cursors({ s }: { s: Seen }) {
  const { runs } = useRemyState()
  const reduce = Boolean(useReducedMotionConfig())
  return (
    <>
      {s.runs.slice(0, 3).map((r, i) => {
        const p = paths[i % paths.length]
        return (
          <motion.div key={r.id} aria-hidden className="pointer-events-none absolute inset-0" initial={{ x: p.x[0], y: p.y[0] }} animate={reduce || r.stuck ? { x: p.x[0], y: p.y[0] } : { x: p.x, y: p.y }} transition={reduce || r.stuck ? { duration: 0 } : { duration: 9 + i * 2, repeat: Infinity, ease: "easeInOut" }}>
            <CuaCursor color={agentColors[(r.slot ?? runs.indexOf(r)) % agentColors.length]} size={s.d.kind === "ios" ? 11 : 14} />
          </motion.div>
        )
      })}
    </>
  )
}

/** What's on a device's screen right now: the agent's last frame, the app it's in, what it last did, or nothing. */
export function Screen({ s, small }: { s: Seen; small?: boolean }) {
  if (!s.online) return <div className="size-full bg-[#08090b]" />
  const frame = s.runs.find((r) => r.frame)?.frame
  const run = s.runs[0]
  return (
    <div className="relative size-full">
      {frame ? <img src={frame} alt="" draggable={false} className="size-full object-cover object-top" /> : run ? (
        <div className="grid size-full place-items-center content-center gap-1 px-2 text-center">
          <AppMark app={run.app} className={small ? "size-3.5" : "size-5"} />
          {!small && s.d.kind !== "ios" && <span className={cn("max-w-full truncate text-[10px] leading-tight", run.stuck ? "text-[#ff8a97]" : "text-white/70")}>{run.stuck ? "Stuck" : run.step ? <ShimmerText>{run.step}</ShimmerText> : run.app}</span>}
        </div>
      ) : s.last ? (
        <div className="grid size-full place-items-center opacity-60"><AppMark app={s.last.app ?? "Remy"} className={small ? "size-3.5" : "size-5"} /></div>
      ) : null}
      <Cursors s={s} />
    </div>
  )
}
