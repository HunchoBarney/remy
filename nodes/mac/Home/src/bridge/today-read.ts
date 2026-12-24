import { clock } from "@/lib/clock"
import type { RemyState } from "./client"
import type { CalEvent, Inbound } from "./types"

/** How old today's check may get, with Remy in sight, before it is made again. */
const RECHECK = 15 * 60_000

type Today = NonNullable<RemyState["calendar"]>

/** Whether the grid shows a meeting that today's own read doesn't have. */
export function calendarConflict(observed: CalEvent[], today: Pick<Today, "calendars" | "events">) {
  const shown = new Set(today.calendars.filter(c => c.shown).map(c => c.id))
  return observed.some(e => !shown.has(e.calendar) || !today.events.some(existing =>
    !existing.all_day && existing.calendar === e.calendar && existing.start === e.start && existing.end === e.end))
}

/** One fresh read of today, whose two halves come from the Mac and the Brain. */
export class TodayRead {
  /** What the grid showed of today while this read was on its way. */
  readonly observed: CalEvent[] = []
  /** The grid's own answer asked for this read, so the read doesn't load the grid again. */
  byGrid = false
  private readonly halves = new Set<"mac" | "brain">()
  private incomplete?: string[]
  private behind = false

  private readonly at = clock()

  /** `quiet`: he keeps what the last read said until this one is done, and for good if it fails. */
  constructor(readonly id: string, readonly quiet: boolean) {}

  /** Whether it is time to check again. One that failed or is still on its way waits its turn too. */
  old(checkedAt = 0) { return clock() - Math.max(this.at, checkedAt) >= RECHECK }

  /** Takes in one answer, and says whether both halves are here. */
  take(message: Extract<Inbound, { type: "calendar" }>): boolean {
    if (message.id !== this.id) return false
    if (message.part !== "brain") this.halves.add("mac")
    if (message.part !== "mac") {
      this.halves.add("brain")
      this.incomplete = message.incomplete
      this.behind = message.behind === true
    }
    return this.halves.size === 2
  }

  /** The Brain found the days it had saved out of date, so the ones on the grid are too. */
  get outdatesGrid() { return this.behind && !this.byGrid }

  /** What is known of today's check once `today` shows. */
  says(was: Today | null, today: Pick<Today, "calendars" | "events">, checked: boolean, reloading: boolean): Pick<Today, "checkedAt" | "incomplete" | "conflicting"> {
    if (checked) return { checkedAt: clock(), incomplete: this.incomplete, conflicting: !reloading && calendarConflict(this.observed, today) }
    return this.quiet && was ? { checkedAt: was.checkedAt, incomplete: was.incomplete, conflicting: was.conflicting } : {}
  }
}
