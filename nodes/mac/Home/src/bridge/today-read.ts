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

const said = ({ id, calendar, title, start, end, all_day, place, link, notes }: CalEvent) => JSON.stringify([id, calendar, title, start, end, all_day, place, link, notes])

/** Where the grid shows other events than today's fresh read on the days they share, or "". What a cut-short read leaves out says nothing. */
export function gridGap(grid: NonNullable<RemyState["calendarGrid"]>, today: Pick<Today, "from" | "to" | "calendars" | "events">, whole: boolean) {
  const from = Math.max(grid.from, today.from), to = Math.min(grid.to, today.to)
  if (from >= to || grid.loading) return ""
  const both = new Set(today.calendars.filter(c => c.shown && grid.calendars.some(g => g.id === c.id && g.shown)).map(c => c.id))
  const on = (events: CalEvent[]) => new Set(events.filter(e => both.has(e.calendar) && e.start < to && e.end > from).map(said))
  const drawn = on(grid.events), fresh = on(today.events)
  const gap = [...[...fresh].filter(e => !drawn.has(e)), ...(whole ? [...drawn].filter(e => !fresh.has(e)) : [])]
  return gap.length ? JSON.stringify([grid.from, grid.to, ...gap.sort()]) : ""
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
  /** The Brain asked its apps for the grid's days in this same read. */
  private alsoRead = false

  private readonly at = clock()

  /**
   * `quiet`: he keeps what the last read said until this one is done, and for good if it fails. `gap` is what the grid was last
   * loaded again to close, handed on from read to read. One still there isn't asked for again: the Brain reads at most 93 days,
   * so a longer range may never show today.
   */
  constructor(readonly id: string, readonly quiet: boolean, public gap = "") {}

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
      this.alsoRead = message.also_read === true
    }
    return this.halves.size === 2
  }

  /** The grid's days are out of date: the Brain read them again or found that the ones it had saved are old, or the grid shows other events than this read. */
  outdates(grid: RemyState["calendarGrid"], today: Pick<Today, "from" | "to" | "calendars" | "events">) {
    const gap = grid ? gridGap(grid, today, this.incomplete?.length === 0) : ""
    const outdated = !!grid && !this.byGrid && (this.alsoRead || this.behind || (!!gap && gap !== this.gap))
    if (outdated || (!gap && !grid?.loading)) this.gap = gap
    return outdated
  }

  /** What is known of today's check once `today` shows. */
  says(was: Today | null, today: Pick<Today, "calendars" | "events">, checked: boolean, reloading: boolean): Pick<Today, "checkedAt" | "incomplete" | "conflicting"> {
    if (checked) return { checkedAt: clock(), incomplete: this.incomplete, conflicting: !reloading && calendarConflict(this.observed, today) }
    return this.quiet && was ? { checkedAt: was.checkedAt, incomplete: was.incomplete, conflicting: was.conflicting } : {}
  }
}
