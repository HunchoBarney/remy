import { Bell } from "lucide-react"
import { AnimatePresence } from "@/components/in-place"
import { MovingRow } from "@/components/moving-row"
import { Mark, Row, RowButton } from "@/components/row"
import { clock } from "@/lib/clock"
import { whenOf } from "@/lib/format"
import type { OwnToDo } from "@/views/home"
import { useRun } from "@/work/store"
import { Pick } from "./bits"

const MIN = 60_000

/** When a snoozed reminder comes back. The evening is only offered before it. */
export function snoozes(now: number) {
  const at = (hour: number, days = 0) => { const day = new Date(now); day.setDate(day.getDate() + days); return day.setHours(hour, 0, 0, 0) }
  return [
    { label: "In 10 minutes", at: now + 10 * MIN }, { label: "In 1 hour", at: now + 60 * MIN },
    ...(at(18) > now + 60 * MIN ? [{ label: "This evening", at: at(18) }] : []), { label: "Tomorrow morning", at: at(9, 1) },
  ]
}

/** What he asked to be reminded of and is due now, longest waiting first, until he says done or snoozes it: the first rows of what needs him. */
export function Reminders({ due }: { due: OwnToDo[] }) {
  const run = useRun()
  return (
    <AnimatePresence initial={false}>
      {[...due].sort((a, b) => a.remind_at! - b.remind_at!).map((t) => (
        <MovingRow key={t.id}>
          <Row title={t.title} label={`${t.title}, reminder ${whenOf(t.remind_at!)}`} onPress={t.onPress} lead={<Mark><Bell /></Mark>} about={["Reminder", whenOf(t.remind_at!)]}
            actions={<>
              <Pick label="Snooze until" align="end" choices={snoozes(clock()).map(({ label, at }) => ({ value: label, label, hint: whenOf(at, at) }))}
                onPick={(picked) => void run({ type: "issue.remind", issue: t.id, at: snoozes(clock()).find(({ label }) => label === picked)?.at ?? clock() + 10 * MIN, was: t.remind_at })}>
                <RowButton variant="ghost" aria-label={`Snooze ${t.title}`}>Snooze</RowButton>
              </Pick>
              <RowButton aria-label={`Done: ${t.title}`} onClick={(e) => { if (e.detail < 2) t.onToggle() }}>Done</RowButton>
            </>} />
        </MovingRow>
      ))}
    </AnimatePresence>
  )
}
