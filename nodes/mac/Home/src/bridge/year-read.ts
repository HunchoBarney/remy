import { clock } from "@/lib/clock"
import type { RemyState } from "./client"
import type { Said } from "./event-edits"
import type { CalendarSource, CalEvent, Inbound, Mark, Outbound, Part } from "./types"

const DAY = 24 * 60 * 60_000
/** The most days Calendar's other views open, and an older Brain reads. */
const MOST_DAYS = 93 * DAY
/** How long he has to stay on a year he paged to before it is read. */
const PAGING = 500
/** An answer this new was read from the app just now. */
const JUST_READ = 60_000

type Read = Extract<Inbound, { type: "calendar" }>
type Span = [from: number, to: number]

/** A year he has opened, kept while the app runs so coming back shows it at once. */
interface Year {
  calendars: Partial<Record<Part, CalendarSource[]>>
  /** By calendar. Those from the brain have only their times. */
  events: Map<string, CalEvent[]>
  /** Every part of it has been read. */
  whole?: boolean
}

interface YearHome {
  state: () => RemyState
  set: (patch: Partial<RemyState>) => void
  send: (message: Omit<Extract<Outbound, { type: "calendar.get" }>, "id">) => string
  answered: (id: string) => void
  stopReading: () => void
  fail: (error: string) => void
}

/** Whether these are the days Calendar's year view shows: January 1 to the next. */
export const isYear = (from: number, to: number) => {
  const year = new Date(from).getFullYear()
  return from === new Date(year, 0).getTime() && to === new Date(year + 1, 0).getTime()
}

const put = (events: CalEvent[] = [], [from, to]: Span, fresh: CalEvent[]) => {
  const inside = (e: CalEvent) => e.end > from && e.start < to
  return [...events.filter(e => !inside(e)), ...fresh.filter(inside)]
}

/** Adds what a read cut short brought, and takes nothing away. */
const add = (events: CalEvent[] = [], fresh: CalEvent[]) => {
  const key = (e: CalEvent) => [e.start, e.end, e.all_day, e.answer?.status].join(), here = new Set(events.map(key))
  return [...events, ...fresh.filter(e => !here.has(key(e)))]
}

const unmark = (calendar: string, marks: Mark[]): CalEvent[] => marks.map(([start, end, kind = 0], i) => ({
  id: `${start}/${end}/${i}`, calendar, title: "", start, end, ...(kind & 1 && { all_day: true }), ...(kind & 2 && { answer: { status: "no" as const } }),
}))

/** What Calendar's year view shows. A year is read when he opens it, the months around now first, and days read since are put in it. */
export class YearRead {
  private years = new Map<number, Year>()
  /** The parts still to read, the first of them on its way as `id`. */
  private left: Span[] = []
  private id?: string
  private arrived = new Set<Part>()
  private missed = false
  /** What a part of it that failed said. */
  private error?: string
  private retry = false
  private closedAt = 0
  private staying?: ReturnType<typeof setTimeout>

  constructor(private home: YearHome) {}

  open(from: number, to: number, refresh = false, retry = false) {
    const open = this.home.state().calendarYear
    if (open?.from === from && !refresh) return
    this.stop()
    const now = new Date(clock()), months = new Date(now.getFullYear(), now.getMonth() - 1).getTime()
    this.left = months > from && months < to ? [[months, to], [from, months]] : [[from, to]]
    this.missed = false
    this.error = undefined
    this.retry = retry
    const paged = !this.years.get(from)?.whole && clock() - this.closedAt < 100
    if (!this.years.has(from)) this.years.set(from, { calendars: {}, events: new Map() })
    this.show(from, to, true)
    if (paged) this.staying = setTimeout(() => this.ask(), PAGING)
    else this.ask()
  }

  close() {
    if (!this.home.state().calendarYear) return
    this.stop()
    this.closedAt = clock()
    this.home.set({ calendarYear: null })
  }

  forget() {
    this.close()
    this.years.clear()
  }

  private stop() {
    clearTimeout(this.staying)
    this.left = []
    this.id = undefined
    this.home.stopReading()
  }

  private ask() {
    this.arrived.clear()
    const [from, to] = this.left[0]
    this.id = this.home.send({ type: "calendar.get", from, to, year: true, ...(this.retry && { retry: true as const }) })
  }

  private show(from: number, to: number, loading: boolean) {
    const { calendars, events, whole } = this.years.get(from)!
    const listed = [...calendars.mac ?? [], ...calendars.brain ?? []]
    this.home.set({ calendarYear: { from, to, loading, unseen: !whole, calendars: listed.length ? listed : this.home.state().calendar?.calendars ?? [], events: [...events.values()].flat() } })
  }

  receive(message: Inbound, id: string) {
    const open = this.home.state().calendarYear, year = open && this.years.get(open.from)
    if (!open || !year || id !== this.id) return
    if (message.type === "error") {
      this.missed = true
      this.error ??= message.error
      return this.next(open, year, id)
    }
    const part = this.left[0]
    if (message.type !== "calendar" || message.from !== part[0] || message.to !== part[1] || !Array.isArray(message.events) || !Array.isArray(message.calendars)) return
    if (message.part === "mac") this.take(year, message, "mac", part)
    else this.brain(year, message, part)
    this.arrived.add(message.part ?? "brain")
    const online = this.home.state().connection === "online"
    if (message.part && this.arrived.size < 2 && online) return this.show(open.from, open.to, true)
    this.next(open, year, id)
  }

  /** Goes on to the year's next part, also after one that failed, since the Mac may still answer for its own calendars. */
  private next(open: { from: number; to: number }, year: Year, id: string) {
    const online = this.home.state().connection === "online"
    this.home.answered(id)
    this.left.shift()
    if (this.left.length) {
      this.show(open.from, open.to, true)
      return this.ask()
    }
    this.id = undefined
    if (online && !this.missed) year.whole = true
    this.show(open.from, open.to, false)
    if (online && this.missed) this.home.fail(this.error ?? `Couldn’t read all of ${new Date(open.from).getFullYear()}, so some days with events may have no dot.`)
  }

  /** The read of the open year got no answer: what he has of it stays. */
  stopped() {
    const open = this.home.state().calendarYear
    this.left = []
    this.id = undefined
    if (open) this.show(open.from, open.to, false)
  }

  private brain(year: Year, message: Read, part: Span) {
    // A Brain from before Year had a read of its own stops after its most days
    const older = !message.marks
    this.missed ||= older ? part[1] - part[0] > MOST_DAYS : !!message.incomplete?.length
    this.take(year, message, "brain", older ? [part[0], Math.min(part[1], part[0] + MOST_DAYS)] : part)
  }

  private take(year: Year, { calendars, events, marks, cut }: Read, half: Part, span: Span) {
    // An app whose calendars couldn't all be listed keeps those he has, unless they are of an account he had before
    const left = (c: CalendarSource) => {
      const listed = calendars.filter(({ source }) => source === c.source)
      return cut?.lists.includes(c.source) && listed.every(({ id, connection_key }) => id !== c.id && connection_key === c.connection_key)
    }
    year.calendars[half] = [...calendars, ...(year.calendars[half] ?? []).filter(left)]
    for (const { id, shown } of calendars) {
      if (!shown || (marks && !marks[id])) continue
      const had = year.events.get(id), fresh = marks ? unmark(id, marks[id]) : events.filter(e => e.calendar === id)
      year.events.set(id, cut?.calendars.includes(id) ? add(had, fresh) : put(had, span, fresh))
    }
  }

  /** Days just read for another view, or changed on the Mac, go in the years he has opened too. */
  fold(message: Read) {
    const { from, to, calendars, events, part, age, incomplete, checks } = message
    if (!this.years.size || !Array.isArray(events) || !Array.isArray(calendars) || !(from < to)) return
    // A calendar he shows again, or has just connected, still has to be read for these years
    for (const year of this.years.values()) {
      const hidden = new Set(year.calendars[part ?? "brain"]?.filter(c => !c.shown).map(c => c.id))
      if (calendars.some(c => c.shown && (hidden.has(c.id) || !year.events.has(c.id)))) year.whole = false
    }
    if (part !== "mac" && (age === undefined || age > JUST_READ || incomplete?.length || checks?.some(c => c.status !== "ok"))) return
    const open = this.home.state().calendarYear
    for (const [first, { events: kept }] of this.years) {
      const next = new Date(new Date(first).getFullYear() + 1, 0).getTime()
      if (from >= next || to <= first) continue
      const span: Span = [Math.max(from, first), Math.min(to, next)]
      for (const { id, shown } of calendars) if (shown && kept.has(id)) kept.set(id, put(kept.get(id), span, events.filter(e => e.calendar === id)))
      if (open?.from === first) this.show(first, open.to, open.loading)
    }
  }

  /** Changes the kept events. */
  keep(said: Said) {
    for (const { events } of this.years.values()) for (const [id, kept] of events) events.set(id, said(kept))
    const open = this.home.state().calendarYear
    if (open) this.show(open.from, open.to, open.loading)
  }

  /** Takes an account's calendars out of the kept years. */
  remove(theirs: (calendar: CalendarSource) => boolean) {
    for (const year of this.years.values()) if (year.calendars.brain) year.calendars.brain = year.calendars.brain.filter(c => !theirs(c))
    const open = this.home.state().calendarYear
    if (open) this.show(open.from, open.to, open.loading)
  }
}
