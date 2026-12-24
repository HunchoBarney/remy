import { useEffect, useReducer } from "react"
import { Bell } from "lucide-react"
import { Section } from "@/components/cards"
import { AnimatePresence } from "@/components/in-place"
import { MovingRow } from "@/components/moving-row"
import { PressRow, RowActions } from "@/components/press-row"
import { Button } from "@/components/ui/button"
import { clock } from "@/lib/clock"
import { whenOf } from "@/lib/format"
import type { OwnToDo } from "@/views/home"
import { useRun, useWork } from "@/work/store"
import { Pick, useMinute } from "./bits"

const MIN = 60_000, DAY = 24 * 60 * MIN

/** The time, renewed as each of `times` comes and with every minute. */
export function useClockAt(times: (number | undefined)[]) {
  useMinute()
  const [, renew] = useReducer((n: number) => n + 1, 0)
  const now = clock()
  const next = Math.min(...times.filter((at) => at !== undefined && at > now) as number[])
  useEffect(() => {
    if (next === Infinity) return
    const timer = setTimeout(renew, Math.min(next - clock() + 10, DAY))
    return () => clearTimeout(timer)
  }, [next])
  return now
}

/** When a snoozed reminder comes back. The evening is only offered before it. */
export function snoozes(now: number) {
  const at = (hour: number, days = 0) => { const day = new Date(now); day.setDate(day.getDate() + days); return day.setHours(hour, 0, 0, 0) }
  return [
    { label: "In 10 minutes", at: now + 10 * MIN }, { label: "In 1 hour", at: now + 60 * MIN },
    ...(at(18) > now + 60 * MIN ? [{ label: "This evening", at: at(18) }] : []), { label: "Tomorrow morning", at: at(9, 1) },
  ]
}

/** What he asked to be reminded of and is due now, longest waiting first, until he says done or snoozes it. */
export function Reminders({ due }: { due: OwnToDo[] }) {
  const run = useRun()
  const { loading } = useWork()
  if (loading && !due.length) return null
  return (
    <AnimatePresence initial={false}>
      {due.length > 0 && (
        <MovingRow key="reminders" className="day-moving">
          <Section title="Reminders">
            <ul aria-label="Reminders">
              <AnimatePresence initial={false}>
                {[...due].sort((a, b) => a.remind_at! - b.remind_at!).map((t) => {
                  const choices = snoozes(clock())
                  return (
                    <MovingRow as="li" key={t.id}>
                      <PressRow label={`${t.title}, reminder ${whenOf(t.remind_at!)}`} onPress={t.onPress} className="items-center">
                        <Bell className="size-4 shrink-0 text-coral" />
                        <span className="min-w-0 flex-1"><span className="line-clamp-2 text-body font-medium wrap-anywhere">{t.title}</span><span className="block text-small text-muted-foreground tabular">{whenOf(t.remind_at!)}</span></span>
                        <RowActions>
                          <Pick label="Snooze until" align="end" choices={choices.map(({ label, at }) => ({ value: label, label, hint: whenOf(at, at) }))}
                            onPick={(picked) => void run({ type: "issue.remind", issue: t.id, at: snoozes(clock()).find(({ label }) => label === picked)?.at ?? clock() + 10 * MIN, was: t.remind_at })}>
                            <Button size="sm" variant="ghost" className="rounded-full px-3" aria-label={`Snooze ${t.title}`}>Snooze</Button>
                          </Pick>
                          <Button size="sm" className="rounded-full px-3.5" aria-label={`Done: ${t.title}`} onClick={(e) => { if (e.detail < 2) t.onToggle() }}>Done</Button>
                        </RowActions>
                      </PressRow>
                    </MovingRow>
                  )
                })}
              </AnimatePresence>
            </ul>
          </Section>
        </MovingRow>
      )}
    </AnimatePresence>
  )
}
