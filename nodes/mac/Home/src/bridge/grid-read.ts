import { clock } from "@/lib/clock"
import type { RemyState } from "./client"
import type { Said } from "./event-edits"
import { calendarConflict, gridGap, type TodayRead } from "./today-read"
import type { CalendarSource, CalEvent, Inbound, Outbound, Part } from "./types"

/** How old saved days may be before those he stays on are read again. */
const FRESH_FOR = 5 * 60_000
/** How long he has to stay on them first, so paging past a week reads nothing. */
const STAY = 1000
/** The Brain sends at most this many days of a longer range. */
const MOST_DAYS = 93 * 24 * 60 * 60_000

type Days = { calendars: CalendarSource[]; events: CalEvent[] }
/** Days that were read whole: when the app was asked for them, and how many of his changes to events came before. */
interface Span { from: number; to: number; at?: number; changes: number }
type Read = Extract<Inbound, { type: "calendar" }>

/** Changes the events of both halves of these days. */
export function keptParts(parts: Partial<Record<Part, Days>>, said: Said, days: { from: number; to: number } | null) {
  return Object.fromEntries(Object.entries(parts).map(([part, { calendars, events }]) =>
    [part, { calendars, events: said(events, days ? { from: days.from, to: days.to, calendars } : undefined) }])) as typeof parts
}

/** What reading the grid's days needs of Home. */
interface GridHome {
  state: () => RemyState
  set: (patch: Partial<RemyState>) => void
  send: (message: Omit<Extract<Outbound, { type: "calendar.get" }>, "id">) => void
  /** Whether this read, or any read of the grid or of today that brings its days, is on its way. */
  reading: (id?: string) => boolean
  answered: (id: string) => void
  stopReading: () => void
  fail: (error: string) => void
  today: () => TodayRead | undefined
  /** Reads today again for the grid's sake. `quiet`: he keeps what it says until the answer comes. */
  checkToday: (quiet: boolean) => void
}

const sameOccurrence = (a: CalEvent, b: CalEvent) => a.calendar === b.calendar && a.id === b.id && a.start === b.start && a.end === b.end

const same = <T>(was: T, now: T) => JSON.stringify(was) === JSON.stringify(now) ? was : now

/** When the app was last asked for these days. An older Brain says when it first read them, even if Home had it ask again at `known`. */
function readAt({ age, checks }: Read, known = 0) {
  if (age !== undefined) return clock() - age
  return checks?.length ? Math.max(known, Math.min(...checks.map((check) => check.checked_at))) : undefined
}

/** A read cut short, with what was on screen of the calendars it didn't get through. */
function together({ calendars, events, checks }: Read, shown?: Days): Days {
  const whole = new Set(["remy", ...(checks ?? []).filter(check => check.status === "ok").map(check => check.slug)])
  const cut = shown?.calendars.filter(c => !whole.has(c.source)) ?? []
  if (!cut.length) return { calendars, events }
  const key = (e: CalEvent) => e.calendar + "\n" + e.id, ids = new Set(cut.map(c => c.id)), here = new Set(events.map(key)), listed = new Set(calendars.map(c => c.id))
  return { calendars: [...calendars, ...cut.filter(c => !listed.has(c.id))], events: [...events, ...shown!.events.filter(e => ids.has(e.calendar) && !here.has(key(e)))] }
}

/** The days open in Calendar: what was saved of them shows at once, and is read again if it is old and he stays. */
export class GridRead {
  private parts: Partial<Record<Part, Days>> = {}
  /** Which halves the open read has brought; `parts` may also hold kept ones. */
  private arrived = new Set<Part>()
  /** Which halves still show days borrowed from Home, which may have been saved long ago. */
  private borrowed = new Set<Part>()
  /** The days he has seen, kept while the app runs so they show at once, and stay readable offline. */
  private seen = { spans: [] as Span[], calendars: [] as CalendarSource[], events: [] as CalEvent[] }
  private moves = new WeakMap<CalEvent, { at: number; account?: string; answer?: "confirmed" | "missing" }>()
  /** How often he, Remy or another window changed an event since Home opened. */
  private changes = 0
  private readAt?: number
  /** The changes before the read on its way was asked for: it may miss a later one. */
  private changesAsked = 0
  /** The read on its way asks the app itself. */
  private asksApp = false
  private staying?: ReturnType<typeof setTimeout>

  constructor(private home: GridHome) {}

  open(from: number, to: number, refresh = false, uncached = false) {
    const { calendarGrid: grid, calendar, connection, stale, macFresh } = this.home.state()
    const again = grid?.from === from && grid.to === to
    if (again && !refresh) return
    this.stop()
    // Each half he has on screen stays until its new one comes, so a read that fails doesn't empty his days
    if (!again) {
      this.parts = {}
      this.borrowed.clear()
    }
    let shown: Pick<NonNullable<RemyState["calendarGrid"]>, "calendars" | "events" | "unseen" | "saved"> =
      { calendars: grid?.calendars ?? calendar?.calendars ?? [], events: again ? grid.events : [], unseen: again ? grid.unseen : true, saved: again ? grid.saved : undefined }
    const { events } = this.seen, online = connection === "online"
    // Days read before a change may show an event where it no longer is, so only offline do they show
    const spans = this.seen.spans.filter(span => !online || span.changes === this.changes)
    const reached = spans.sort((a, b) => a.from - b.from).reduce((end, span) => span.from <= end ? Math.max(end, span.to) : end, from)
    if (!online || !again) {
      const calendars = this.seen.spans.length && this.seen.calendars.length ? this.seen.calendars : shown.calendars
      const within = (e: CalEvent) => e.start < to && e.end > from
      const waiting = online && reached < to
      const fresh = clock() - FRESH_FOR
      const missing: CalEvent[] = []
      const here = events.filter(e => {
        if (!within(e)) return false
        const move = this.moves.get(e)
        if (move?.answer === "missing") {
          if (calendar?.calendars.some(c => c.id === e.calendar && c.connection_key === move.account)) missing.push(e)
          return false
        }
        if (!waiting) return true
        return move && !move.answer && move.at >= fresh && calendars.some(c => c.id === e.calendar && c.connection_key === move.account)
      })
      const onMac = (id: string) => id.startsWith("mac:")
      let saved: Part[] | undefined = waiting && here.length ? [...new Set<Part>(here.map(e => onMac(e.calendar) ? "mac" : "brain"))] : undefined
      // Until any days are read here, the ones Home already shows
      if (reached < to && (!online || !this.seen.spans.length)) {
        const key = (e: CalEvent) => e.calendar + "\n" + e.id, known = new Set(here.map(key))
        if (calendar) here.push(...calendar.events.filter(e => within(e) && e.start < calendar.to && e.end > calendar.from && !known.has(key(e)) && !missing.some(row => sameOccurrence(row, e))))
        this.borrowed = new Set<Part>(["mac", "brain"])
        if (stale.calendar !== undefined) saved = macFresh.calendar ? ["brain"] : ["mac", "brain"]
        else if (saved) saved = saved.filter(half => here.every(e => onMac(e.calendar) !== (half === "mac") || this.preview(e)))
      }
      // The Mac still answers for its own calendars, which replaces its part
      this.parts = { mac: { calendars: calendars.filter(c => onMac(c.id)), events: here.filter(e => onMac(e.calendar)) },
        brain: { calendars: calendars.filter(c => !onMac(c.id)), events: here.filter(e => !onMac(e.calendar)) } }
      shown = { calendars: calendars.length ? calendars : shown.calendars, events: here, unseen: reached < to, saved }
    }
    this.home.set({ calendarGrid: { from, to, ...shown, loading: true } })
    this.ask(from, to, uncached)
  }

  close() {
    this.stop()
    this.parts = {}
    if (this.home.state().calendarGrid) this.home.set({ calendarGrid: null })
  }

  forget() {
    this.close()
    this.seen = { spans: [], calendars: [], events: [] }
  }

  /** An event is being or has been changed, so other days than the open ones are read before they show again. */
  changed() { this.changes++ }

  moved({ calendar, id }: CalEvent) {
    const part = calendar.startsWith("mac:") ? "mac" : "brain"
    const days = this.parts[part]
    const source = days?.calendars.find(c => c.id === calendar) ?? this.seen.calendars.find(c => c.id === calendar)
    if (!source?.writable) return
    const sameEvent = (e: CalEvent) => e.calendar === calendar && e.id === id
    let row = this.seen.events.find(sameEvent)
    if (!row && this.borrowed.has(part)) {
      row = days?.events.find(sameEvent)
      if (row) {
        this.seen.events.push(row)
        if (!this.seen.calendars.some(c => c.id === calendar)) this.seen.calendars = [...this.seen.calendars, source]
      }
    }
    if (row) this.moves.set(row, { at: clock(), account: source.connection_key })
  }

  preview(event: CalEvent) {
    const move = this.moves.get(event)
    return !!move && move.answer !== "confirmed"
  }

  private reconcile({ from, to, calendars, events }: Days & { from: number; to: number }) {
    for (const event of this.seen.events) {
      const move = this.moves.get(event)
      if (!move || event.start >= to || event.end <= from) continue
      const source = (c: CalendarSource) => c.id === event.calendar && c.connection_key === move.account
      if (!calendars.some(source)) continue
      move.answer = events.some(e => sameOccurrence(e, event)) ? "confirmed" : "missing"
    }
  }

  private stop() {
    clearTimeout(this.staying)
    this.home.stopReading()
  }

  private ask(from: number, to: number, app: boolean) {
    this.arrived.clear()
    this.asksApp = app
    this.changesAsked = this.changes
    this.home.send({ type: "calendar.get", from, to, prep: "later", ...(app && { check_today: true as const, open: true as const }) })
  }

  /** Reads the open days again if they are old and he is looking. What shows stays until the answer comes, and for good if it fails. */
  again() {
    const { calendarGrid: grid, connection } = this.home.state()
    if (!grid || connection !== "online" || document.visibilityState !== "visible" || this.home.reading() || !this.old()) return
    this.ask(grid.from, grid.to, true)
  }

  private old() { return this.readAt !== undefined && clock() - this.readAt > FRESH_FOR }

  /** He is looking at the open days, so they are read again if they are still old in a moment. */
  stay() {
    clearTimeout(this.staying)
    if (this.old()) this.staying = setTimeout(() => this.again(), STAY)
  }

  receive(message: Inbound, id: string) {
    const grid = this.home.state().calendarGrid
    if (!grid || !this.home.reading(id)) return
    if (message.type === "error") {
      this.home.answered(id)
      return this.home.fail(message.error)
    }
    if (message.type !== "calendar" || grid.from !== message.from || grid.to !== message.to ||
        !Array.isArray(message.events) || !Array.isArray(message.calendars)) return
    if (!message.part) this.dropBorrowed("mac")
    if (message.part !== "mac" && this.asksApp && message.incomplete?.length) this.dropBorrowed("brain")
    const part = message.part ?? "brain"
    const to = Math.min(grid.to, grid.from + MOST_DAYS)
    if (!message.incomplete?.length) this.reconcile({ ...message, to })
    this.parts[part] = part === "brain" && this.asksApp && message.incomplete?.length ? together(message, this.parts.brain) : { calendars: message.calendars, events: message.events }
    this.arrived.add(part)
    this.borrowed.delete(part)
    if (part === "brain") this.readAt = this.asksApp ? clock() : readAt(message, this.seen.spans.find(span => span.from === grid.from && span.changes === this.changes)?.at)
    const whole = !message.part || this.arrived.size > 1
    const { connection } = this.home.state()
    const loading = !whole && connection !== "offline"
    if (!loading) this.home.answered(id)
    const read = whole && connection === "online"
    const now = this.show({ loading: grid.loading && loading, saved: grid.saved?.filter(half => half !== part), ...(read && { unseen: false }) })!
    if (read) {
      // A moved event keeps its id, so its old time goes even from days not read now
      const moved = new Set(now.events.map(e => e.calendar + "\n" + e.id)), { from } = grid
      this.seen = {
        spans: [...this.seen.spans.filter(span => span.from < from || span.to > to), { from, to, at: this.readAt, changes: this.changesAsked }],
        calendars: now.calendars,
        events: [...this.seen.events.filter(e => (e.end <= from || e.start >= to) && !moved.has(e.calendar + "\n" + e.id)), ...now.events],
      }
      this.stay()
    }
    this.compare(message, now, read)
  }

  /** Home's days came, so they replace those borrowed from it, and nothing he can change here is older than what Home shows. Other days he had seen stay. */
  lend(part: Part, days: Days & { from: number; to: number; incomplete?: string[] }) {
    const { from, to, calendars, events } = days
    if (!days.incomplete?.length) this.reconcile(days)
    const grid = this.home.state().calendarGrid
    if (!grid || !this.borrowed.has(part) || grid.to <= from || grid.from >= to) return
    const borrowed = events.filter(e => e.start < to && e.end > from && e.start < grid.to && e.end > grid.from)
    const key = (e: CalEvent) => e.calendar + "\n" + e.id, now = new Set(borrowed.map(key)), seen = new Set(this.seen.events.map(key))
    const rest = this.parts[part]?.events.filter(e => (e.end <= from || e.start >= to) && seen.has(key(e)) && !now.has(key(e))) ?? []
    this.parts[part] = { calendars, events: [...rest, ...borrowed] }
    this.show({ saved: rest.length && !borrowed.length ? grid.saved : grid.saved?.filter(half => half !== part) })
  }

  /** The read failed. What shows stays. */
  stopped() {
    const grid = this.home.state().calendarGrid
    if (grid?.loading) this.home.set({ calendarGrid: { ...grid, loading: false } })
  }

  /** Shows the halves here. Days that came back the same stay the same objects, so nothing on screen is drawn again. */
  private show(patch: Partial<NonNullable<RemyState["calendarGrid"]>>) {
    const grid = this.home.state().calendarGrid
    if (!grid) return
    const parts = [this.parts.mac, this.parts.brain].filter(p => p !== undefined)
    const now = { ...grid, calendars: same(grid.calendars, parts.flatMap(p => p.calendars)), events: same(grid.events, parts.flatMap(p => p.events)), ...patch }
    this.home.set({ calendarGrid: now })
    return now
  }

  /** Has today read again when the grid's answer shows it is behind. */
  private compare(message: Read, grid: NonNullable<RemyState["calendarGrid"]>, read: boolean) {
    const today = this.home.state().calendar
    if (!today) return
    const tomorrow = new Date(today.from).setHours(24)
    if (grid.to > today.from && grid.from < tomorrow) {
      const shown = new Set(message.calendars.filter(c => c.shown).map(c => c.id))
      const observed = message.events.filter(e => shown.has(e.calendar) && !e.all_day && e.end > clock() && e.start < tomorrow)
      const conflict = today.checkedAt && calendarConflict(observed, today)
      if (conflict) this.home.checkToday(false)
      if (!this.home.state().calendar?.checkedAt) this.home.today()?.observed.push(...observed)
      if (conflict) return
    }
    if (!read || !today.checkedAt || (this.readAt ?? 0) <= today.checkedAt) return
    const gap = gridGap(grid, today, true), last = this.home.today()
    if (!gap || !last || gap === last.gap) return
    last.gap = gap
    this.home.checkToday(true)
  }

  /** Without a connection the Mac still pushes what he changes in its own calendars. */
  fromMac({ from, to, calendars, events }: Read) {
    const { calendarGrid: open, connection } = this.home.state()
    if (connection === "online" || !open || open.from !== from || open.to !== to || !Array.isArray(events) || !Array.isArray(calendars)) return
    this.parts.mac = { calendars, events }
    this.show({})
    this.seen = { ...this.seen,
      events: [...this.seen.events.filter(e => !e.calendar.startsWith("mac:") || e.end <= from || e.start >= to), ...events] }
  }

  private dropBorrowed(part: Part) {
    const days = this.parts[part]
    if (!days || !this.borrowed.has(part)) return
    const seen = new Set(this.seen.events)
    this.parts[part] = {
      events: days.events.filter(e => seen.has(e)),
      calendars: days.calendars.filter(c => this.seen.calendars.includes(c)),
    }
  }

  expireBorrowed(part: Part) {
    const grid = this.home.state().calendarGrid
    if (!grid || !this.borrowed.has(part)) return
    this.dropBorrowed(part)
    this.show({ saved: grid.saved?.filter(half => half !== part), unseen: true })
  }

  /** Takes an account's calendars out of the kept days. */
  remove(theirs: (calendar: CalendarSource) => boolean, clean: (event: CalEvent) => CalEvent) {
    const left = <T extends Days>(days: T): T => {
      const gone = new Set(days.calendars.filter(theirs).map(c => c.id))
      return { ...days, calendars: days.calendars.filter(c => !gone.has(c.id)), events: days.events.filter(e => !gone.has(e.calendar)).map(clean) }
    }
    if (this.parts.brain) this.parts.brain = left(this.parts.brain)
    this.seen = left(this.seen)
  }

  /** Changes the kept events. */
  keep(said: Said) {
    this.parts = keptParts(this.parts, said, this.home.state().calendarGrid)
    this.seen = { ...this.seen, events: said(this.seen.events) }
  }
}
