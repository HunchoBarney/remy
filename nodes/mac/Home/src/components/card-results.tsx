import { BadgeCheck, CalendarCheck, CircleAlert, Undo2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { UNDO_MS, type Applied } from "@/lib/card-apply"
import { cn } from "@/lib/utils"

export function CardResults({ applied, account, summary, busy, undo }: {
  applied: Applied; account?: string; summary: string; busy: boolean; undo: () => void
}) {
  const canUndo = Date.now() - applied.at < UNDO_MS && (applied.account === undefined || applied.account === account) && applied.steps.some((step) => step.made.some((m) => m.undo))
  return (
    <>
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
      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        <p className="flex min-w-0 flex-1 items-center gap-1.5 text-small text-muted-foreground"><CalendarCheck className="size-3.5 shrink-0" aria-hidden />{summary}</p>
        {canUndo && <Button size="xs" variant="ghost" className="rounded-full" disabled={busy} onClick={undo}>{busy ? <Spinner /> : <Undo2 />}Undo</Button>}
      </div>
    </>
  )
}
