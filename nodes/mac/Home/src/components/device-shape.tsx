import type { CSSProperties, ReactNode } from "react"
import { cn } from "@/lib/utils"
import type { DeviceKind } from "@/lib/devices"

const ratio: Record<DeviceKind, string> = { tv: "16 / 9", windows: "16 / 10", mac: "16 / 10", ios: "9 / 19" }

/** A device drawn as itself: a laptop on its base, a monitor on its stand, a phone, a TV on its feet. Bezels and stands scale with the width; the screen is dark glass with whatever is passed in. */
export function DeviceShape({ kind, width, children, dim, className, style }: { kind: DeviceKind; width: number; children?: ReactNode; dim?: boolean; className?: string; style?: CSSProperties }) {
  const phone = kind === "ios"
  const pad = Math.max(1.5, Math.round(width * (phone ? 0.05 : 0.022)))
  const radius = phone ? width * 0.2 : width * (kind === "tv" ? 0.03 : 0.045)
  const foot = Math.max(2, Math.round(width * 0.035))
  const stand = "bg-gradient-to-b from-zinc-300 to-zinc-400 dark:from-zinc-600 dark:to-zinc-700"
  return (
    <div aria-hidden className={cn("relative shrink-0 transition-opacity duration-300", dim && "opacity-60", className)} style={{ width, ...style }}>
      <div className="relative bg-[#0b0c0f] shadow-[0_10px_24px_-14px_rgb(0_0_0/0.55),inset_0_0_0_1px_rgb(255_255_255/0.06)]" style={{ aspectRatio: ratio[kind], padding: pad, borderRadius: radius }}>
        <div className="relative size-full overflow-hidden bg-[#121419]" style={{ borderRadius: Math.max(1, radius - pad) }}>
          {children}
          <span className="pointer-events-none absolute inset-0 bg-[linear-gradient(140deg,rgb(255_255_255/0.08),transparent_38%)]" />
          {phone && width >= 24 && <span className="absolute left-1/2 w-[34%] -translate-x-1/2 rounded-full bg-black" style={{ top: pad + 1, height: Math.max(2, width * 0.06) }} />}
        </div>
      </div>
      {kind === "mac" && <div className={cn("mx-[-7%] rounded-t-[1px]", stand)} style={{ height: foot + 1, borderBottomLeftRadius: foot * 1.5, borderBottomRightRadius: foot * 1.5 }} />}
      {kind === "windows" && <><div className={cn("mx-auto w-[12%]", stand)} style={{ height: foot * 2 }} /><div className={cn("mx-auto w-[34%] rounded-full", stand)} style={{ height: Math.max(2, foot * 0.7) }} /></>}
      {kind === "tv" && <div className="flex justify-between px-[16%]"><span className={cn("w-[5%] rounded-b-[2px]", stand)} style={{ height: foot }} /><span className={cn("w-[5%] rounded-b-[2px]", stand)} style={{ height: foot }} /></div>}
    </div>
  )
}
