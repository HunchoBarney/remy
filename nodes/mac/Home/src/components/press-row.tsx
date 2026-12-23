import { type CSSProperties, type KeyboardEvent, type ReactNode } from "react"
import { useIsPresent } from "motion/react"
import { morphId, openDetail, type Detail } from "@/lib/detail"
import { cn } from "@/lib/utils"

/** A row that opens something: the whole row is the target, and its own buttons stop the press from reaching it. A row that opens a detail is marked so the card can grow out of it. */
export function PressRow({ onPress, detail, morph = detail && morphId(detail), label, className, style, children }: { onPress?: () => void; detail?: NonNullable<Detail>; /** The mark of a card `onPress` opens. */ morph?: string; label: string; className?: string; style?: CSSProperties; children: ReactNode }) {
  const present = useIsPresent()
  const press = () => (detail ? openDetail(detail) : onPress?.())
  const separate = detail?.kind === "feed" || detail?.kind === "task" || detail?.kind === "suggestion"
  const opens = Boolean(detail || onPress)
  const key = (e: KeyboardEvent) => {
    if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return
    e.preventDefault()
    press()
  }
  return (
    <div
      data-press-row=""
      {...(separate || !opens ? {} : { "data-morph": morph, role: "button", tabIndex: 0, "aria-label": label, onClick: press, onKeyDown: key })}
      style={{ borderRadius: 10, ...style }}
      inert={!present}
      onClickCapture={present ? undefined : (event) => event.stopPropagation()}
      className={cn(
        "group relative flex w-full items-start gap-3 px-3 py-2 text-left outline-none transition-colors duration-150 ease-out hover:bg-muted/70 active:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50",
        separate && "isolate [&_a]:relative [&_a]:z-[2] [&_[role=alert]]:relative [&_[role=alert]]:z-[2] [&>button:not([data-morph])]:relative [&>button:not([data-morph])]:z-[2]",
        className
      )}
    >
      {separate && <button type="button" role="button" data-morph={morph} aria-label={label} onClick={press} className="absolute inset-0 z-[1] rounded-[inherit] outline-none focus-visible:ring-2 focus-visible:ring-ring" />}
      {children}
    </div>
  )
}

/** Wraps a row's own controls so pressing them never opens the row. */
export function RowActions({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <div data-row-actions="" className={cn("relative z-[2] flex shrink-0 items-center gap-1", className)} onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
      {children}
    </div>
  )
}
