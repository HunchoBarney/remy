import type { KeyboardEvent, ReactNode } from "react"
import { cn } from "@/lib/utils"

/** A list row that opens something: the whole row is the target, and its own buttons stop the press from reaching it. */
export function PressRow({ onPress, label, className, children }: { onPress: () => void; label: string; className?: string; children: ReactNode }) {
  const key = (e: KeyboardEvent) => {
    if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return
    e.preventDefault()
    onPress()
  }
  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={label}
      onClick={onPress}
      onKeyDown={key}
      className={cn(
        "group relative flex w-full items-start gap-3 rounded-row px-3 py-2 text-left outline-none transition-colors duration-150 ease-out hover:bg-muted/70 active:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50",
        className
      )}
    >
      {children}
    </div>
  )
}

/** Wraps a row's own controls so pressing them never opens the row. */
export function RowActions({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <div className={cn("flex shrink-0 items-center gap-1", className)} onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
      {children}
    </div>
  )
}
