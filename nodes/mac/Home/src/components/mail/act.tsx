import type { ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { Kbd } from "@/components/ui/kbd"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"

/** One of Mail's icon buttons, with its key beside its name on hover. */
export function Act({ label, hint, onClick, children, className, pressed, disabled }: { label: string; hint?: string; onClick: () => void; children: ReactNode; className?: string; pressed?: boolean; disabled?: boolean }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button size="icon-sm" variant="ghost" aria-label={label} aria-pressed={pressed} disabled={disabled} onClick={onClick} className={cn("rounded-full text-muted-foreground hover:bg-foreground/[0.06] dark:hover:bg-foreground/[0.08]", className)}>{children}</Button>
      </TooltipTrigger>
      <TooltipContent side="bottom" sideOffset={4}>{label}{hint && <Kbd>{hint}</Kbd>}</TooltipContent>
    </Tooltip>
  )
}
