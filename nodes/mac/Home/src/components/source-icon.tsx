import { AppIcon } from "./app-icon"
import { AppLogo } from "./app-logo"
import { RemyMark } from "./remy-mark"
import { cn } from "@/lib/utils"

export function SourceIcon({ source, mac, className }: { source: string; mac: string; className?: string }) {
  if (source === "remy") return <span className={cn("grid size-4 shrink-0 place-items-center", className)}><RemyMark size={14} blink={false} /></span>
  if (source === "mac") return <AppIcon app={mac} className={cn("size-4 rounded-[4px]", className)} />
  return <AppLogo src={`https://logos.composio.dev/api/${source}`} name={source} className={cn("size-4 rounded-[4px]", className)} />
}
