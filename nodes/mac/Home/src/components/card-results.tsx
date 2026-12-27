import { BadgeCheck, CircleAlert } from "lucide-react"
import type { Applied } from "@/lib/card-apply"
import { cn } from "@/lib/utils"

export function CardResults({ applied }: { applied: Applied }) {
  return (
    <ul className="grid gap-1 group-data-[room~=640]/home:grid-cols-2" aria-label="What Remy added">
      {applied.steps.map((step) => {
        const ok = !step.error && step.made.length > 0 && step.made.every((m) => m.verified !== false)
        const StatusIcon = ok ? BadgeCheck : CircleAlert
        return (
          <li key={step.step} className="flex min-w-0 items-start gap-2 text-small">
            <StatusIcon className={cn("mt-px size-4 shrink-0", ok ? "text-lime-600 dark:text-lime-400" : "text-coral")} aria-hidden />
            <span className="min-w-0">
              <span className="block">{step.label}</span>
              <span className="block text-small text-muted-foreground">{step.error ?? (!step.made.length ? "Not confirmed. Check before adding again." : step.made.every((m) => m.existing) ? "Already there" : step.made.some((m) => m.verified === false) ? "Added, not confirmed" : "Added")}</span>
            </span>
          </li>
        )
      })}
    </ul>
  )
}
