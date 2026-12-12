import { useState } from "react"
import { cn } from "@/lib/utils"

export function AppLogo({ src, name, className }: { src?: string; name: string; className?: string }) {
  const [broken, setBroken] = useState(false)
  if (!src || broken || (import.meta.env.MODE === "day-strip" && src.startsWith("https:"))) {
    return <span className={cn("grid size-5 shrink-0 place-items-center rounded-md bg-muted text-[10px] font-semibold text-muted-foreground", className)}>{name.slice(0, 1)}</span>
  }
  return <img src={src} alt="" width={20} height={20} onError={() => setBroken(true)} className={cn("size-5 shrink-0 rounded-md object-contain", className)} draggable={false} />
}
