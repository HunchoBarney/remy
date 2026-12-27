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
  readingToday: () => boolean
  /** Reads today again for the grid's sake. `quiet`: he keeps what it says until the answer comes. */
  checkToday: (quiet: boolean) => void
}

const occurrence = (e: CalEvent) => JSON.stringify([e.calendar, e.id, e.start, e.end])
const eventKey = (e: CalEvent) => JSON.stringify([e.calendar, e.id])
type SourceAccess = Pick<CalendarSource, "id" | "source" | "connection_key" | "writable">
type Access = { source: SourceAccess; checkedAt?: number; checkedBy?: number }
type Placement = { earliest: number; latest: number }
type Observation = { source: CalendarSource; at: number; placement?: Placement }
type Confirmation = { event: CalEvent; home: boolean; homeAt?: number }
type Destination = Pick<CalEvent, "start" | "end">
type Candidate = Destination & { latest: number }
type Move = { calendar: string; provider: string; start: number; end: number; at: number; borrowed: boolean; account?: string; preview?: true; access?: Access; answer?: Confirmation | "missing"; placement?: Placement; pending?: Candidate[] }
type Reply = Pick<Read, "from" | "to" | "events" | "calendars" | "checks" | "age" | "oldest_at" | "calendar_evidence" | "incomplete">

const sameOwner = (a: CalendarSource, b: CalendarSource) =>
  a.id === b.id && a.source === b.source && a.connection_key === b.connection_key

const owner = (source: SourceAccess) => JSON.stringify([source.id, source.source, source.connection_key])
const overlaps = (event: Destination, from: number, to: number) => event.start < to && event.end > from
const sameDestination = (a: Destination, b: Destination) => a.start === b.start && a.end === b.end

function remember(move: Move, candidate: Candidate) {
  const prior = move.pending?.find(pending => sameDestination(pending, candidate))
  if (prior) prior.latest = Math.max(prior.latest, candidate.latest)
  else (move.pending ??= []).push(candidate)
}

const owns = (c: CalendarSource, move: Move) =>
  c.id === move.calendar && c.source === move.provider && c.connection_key === move.account

function latest(known: Access | undefined, next: Access) {
  if (!known) return next
  const was = known.checkedAt ?? 0, is = next.checkedAt ?? 0
  if (is > (known.checkedBy ?? was)) return next
  if (was > (next.checkedBy ?? is)) return known
  if (next.source.writable !== known.source.writable) return next.source.writable ? known : next
  return is >= was ? next : known
}

const sourceCheck = (source: CalendarSource, checks: Read["checks"]) =>
  checks?.find(c => c.slug === source.source && c.key === source.connection_key) ??
  checks?.find(c => c.slug === source.source && !c.key)

const listedWithoutEvents = (reply: Reply) => reply.calendars.some(source => {
  const evidence = reply.calendar_evidence?.[source.id]
  return source.source === "googlecalendar" && source.shown && evidence?.list_at !== undefined &&
    evidence.events_at === undefined && sourceCheck(source, reply.checks)?.status === "failed"
})

function latestPlacement(known?: Placement, incoming?: Placement) {
  if (!known || !incoming) return known ?? incoming
  return { earliest: Math.max(known.earliest, incoming.earliest), latest: Math.max(known.latest, incoming.latest) }
}

const exactPlacement = (at?: number) => at === undefined ? undefined : { earliest: at, latest: at }

function evidenceFor(source: CalendarSource, reply: Reply, check: ReturnType<typeof sourceCheck>) {
  const age = reply.age
  const ageAt = age === undefined ? undefined : clock() - Math.max(0, age)
  const checked = check?.checked_at
  if (source.source !== "googlecalendar") {
    const checkedAt = checked ?? ageAt
    return { checkedAt, placement: exactPlacement(checkedAt) }
  }
  if (reply.calendar_evidence) {
    const evidence = reply.calendar_evidence[source.id]
    const latest = evidence?.events_at
    const earliest = evidence?.events_from ?? latest
    return { checkedAt: evidence?.list_at,
      placement: earliest === undefined || latest === undefined ? undefined : { earliest: Math.min(earliest, latest), latest } }
  }
  const oldest = reply.oldest_at
  const latest = checked ?? ageAt ?? oldest
  const earliest = checked !== undefined && age !== undefined && check?.status === "ok"
    ? Math.max(oldest ?? -Infinity, checked - Math.max(0, age)) : oldest ?? latest
  const placement = earliest === undefined || latest === undefined ? undefined : { earliest: Math.min(earliest, latest), latest }
  const onlyGoogle = check?.status === "ok" && reply.checks?.length === 1 &&
    reply.calendars.every(c => c.source === "googlecalendar" || c.source === "remy")
  const listOnly = onlyGoogle && oldest !== undefined && placement && placement.earliest > oldest
  return { checkedAt: checked === undefined ? undefined : oldest ?? checked, checkedBy: listOnly ? oldest : checked, placement }
}

const same = <T>(was: T, now: T) => JSON.stringify(was) === JSON.stringify(now) ? was : now

/** When the app was last asked for these days. An older Brain says when it first read them, even if Home had it ask again at `known`. */
function readAt({ age, checks }: Read, known = 0) {
  if (age !== undefined) return clock() - age
  return checks?.length ? Math.max(known, Math.min(...checks.map((check) => check.checked_at))) : undefined
}

/** A read cut short, with what was on screen of the calendars it didn't get through. */
function together({ calendars, events, checks }: Read, shown?: Days): Days {
  const cut = shown?.calendars.filter(c => c.source !== "remy" && sourceCheck(c, checks)?.status !== "ok" &&
    !calendars.some(current => current.id === c.id && current.connection_key !== c.connection_key)) ?? []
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
  private moves = new Map<string, Move>()
  private observed = new WeakMap<CalEvent, Observation>()
  private access = new Map<string, Access>()
  /** How often he, Remy or another window changed an event since Home opened. */
  private changes = 0
  private readAt?: number
  /** The changes before the read on its way was asked for: it may miss a later one. */
  private changesAsked = 0
  /** The read on its way asks the app itself. */
  private asksApp = false
  private listWithoutEvents = false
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
      let calendars = this.seen.spans.length && this.seen.calendars.length ? this.seen.calendars : shown.calendars
      const within = (e: CalEvent) => e.start < to && e.end > from
      const waiting = online && reached < to
      const fresh = clock() - FRESH_FOR
      const here = events.filter(e => {
        if (!within(e)) return false
        const move = this.move(e, calendars)
        if (!move) return !waiting
        if (move.answer) return move.answer !== "missing" && (!waiting || move.answer.home || move.at >= fresh)
        if (move.at < fresh) return false
        move.preview = true
        return true
      })
      const onMac = (id: string) => id.startsWith("mac:")
      let saved: Part[] | undefined = waiting && here.length ? [...new Set<Part>(here.map(e => onMac(e.calendar) ? "mac" : "brain"))] : undefined
      // Until any days are read here, the ones Home already shows
      if (reached < to && (!online || !this.seen.spans.some(span => span.from < to && span.to > from))) {
        const key = (e: CalEvent) => e.calendar + "\n" + e.id, known = new Set(here.map(key))
        if (calendar) {
          const borrowed = calendar.events.filter(e => {
            if (!within(e) || e.start >= calendar.to || e.end <= calendar.from || known.has(key(e))) return false
            const move = this.move(e, calendar.calendars)
            return !move || (move.answer ? move.answer !== "missing" : move.at >= fresh)
          })
          here.push(...borrowed)
          const ids = new Set(borrowed.map(e => e.calendar))
          const sources = new Map(calendars.map(c => [c.id, c]))
          for (const source of calendar.calendars) if (ids.has(source.id)) sources.set(source.id, source)
          calendars = [...sources.values()]
        }
        this.borrowed = new Set<Part>(["mac", "brain"])
        if (stale.calendar !== undefined) saved = macFresh.calendar ? ["brain"] : ["mac", "brain"]
        else if (saved) saved = saved.filter(half => here.every(e => onMac(e.calendar) !== (half === "mac") || this.preview(e, calendars)))
      }
      // The Mac still answers for its own calendars, which replaces its part
      this.parts = { mac: { calendars: calendars.filter(c => onMac(c.id)), events: here.filter(e => onMac(e.calendar)) },
        brain: { calendars: calendars.filter(c => !onMac(c.id)), events: here.filter(e => !onMac(e.calendar)) } }
      shown = { calendars: calendars.length ? calendars : shown.calendars, events: here, unseen: reached < to, saved }
    }
    const unseen = shown.unseen || this.pendingPlacement(from, to)
    this.home.set({ calendarGrid: { from, to, ...shown, ...this.project(shown, { from, to }), unseen, loading: true } })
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
    this.moves.clear()
    this.observed = new WeakMap()
    this.access.clear()
  }

  /** An event is being or has been changed, so other days than the open ones are read before they show again. */
  changed() { this.changes++ }

  moved(event: CalEvent) {
    const { calendar, id } = event
    const { calendarGrid: grid, calendar: today } = this.home.state()
    const part = calendar.startsWith("mac:") ? "mac" : "brain"
    const source = grid?.calendars.find(c => c.id === calendar) ?? today?.calendars.find(c => c.id === calendar) ?? this.seen.calendars.find(c => c.id === calendar)
    if (!source?.writable) return
    const sameEvent = (e: CalEvent) => e.calendar === calendar && e.id === id
    const kept = this.seen.events.find(sameEvent)
    const borrowed = this.borrowed.has(part) && (!kept || !this.seen.spans.length)
    const row = kept ?? this.parts[part]?.events.find(sameEvent) ?? event
    if (!kept) {
      this.seen.events.push(row)
      if (!this.seen.calendars.some(c => c.id === calendar)) this.seen.calendars = [...this.seen.calendars, source]
    }
    const preview = grid && row.start < grid.to && row.end > grid.from && !grid.events.some(sameEvent)
    this.moves.set(occurrence(row), { calendar, provider: source.source, start: row.start, end: row.end, at: clock(), account: source.connection_key, borrowed, ...(preview && { preview: true }) })
  }

  private move(event: CalEvent, calendars: CalendarSource[]) {
    if (!this.moves.size) return
    const move = this.moves.get(occurrence(event))
    return move && calendars.some(c => owns(c, move)) ? move : undefined
  }

  preview(event: CalEvent, calendars: CalendarSource[]) {
    const move = this.move(event, calendars)
    return !!move?.preview && !move.answer
  }

  held(event: CalEvent, calendars: CalendarSource[], saved?: Part[]) {
    const move = this.move(event, calendars)
    if (move?.answer && !move.borrowed) return move.answer === "missing"
    return !!move?.preview || saved?.includes(event.calendar.startsWith("mac:") ? "mac" : "brain") === true
  }

  private project({ events, calendars }: Days, { from, to }: Pick<Read, "from" | "to">): Days {
    if (!this.moves.size && !this.access.size) return { events, calendars }
    const access = new Map<CalendarSource, Access>()
    let rows = events
    if (this.moves.size) {
      rows = events.flatMap(event => {
        const move = this.move(event, calendars), answer = move?.answer
        return answer === "missing" ? [] : [move?.borrowed ? event : answer?.event ?? event]
      })
    }
    for (const move of this.moves.values()) {
      const { answer, at, access: permission } = move
      const source = calendars.find(c => owns(c, move))
      if (!source) continue
      if (permission) access.set(source, latest(access.get(source), permission))
      if (!answer || answer === "missing" || !source.shown) continue
      const { event } = answer, id = eventKey(event)
      rows = rows.filter(e => e.id !== event.id || eventKey(e) !== id || occurrence(e) === occurrence(event))
      if (move.borrowed || !answer.home && clock() - at > FRESH_FOR) continue
      if (event.start < to && event.end > from && !rows.some(e => eventKey(e) === id)) rows.push(event)
    }
    return { events: rows, calendars: calendars.map(c => {
      const evidence = c.source === "googlecalendar" ? this.access.get(owner(c)) : access.get(c)
      return this.withAccess(c, evidence)
    }) }
  }

  private withAccess(calendar: CalendarSource, evidence = this.access.get(owner(calendar))) {
    const writable = evidence?.source.writable ?? calendar.writable
    return writable === calendar.writable ? calendar : { ...calendar, writable }
  }

  private rememberAccess(source: SourceAccess, checkedAt?: number, checkedBy?: number) {
    const key = owner(source)
    this.access.set(key, latest(this.access.get(key), { source, checkedAt, checkedBy }))
  }

  private pruneMoves() {
    if (!this.moves.size) return
    const kept = new Set(this.seen.events.map(occurrence))
    const { calendar } = this.home.state()
    for (const [key, move] of this.moves) {
      if (kept.has(key) || (move.answer && move.answer !== "missing" && move.answer.home)) continue
      if (move.answer && clock() - move.at <= FRESH_FOR) continue
      if (calendar && move.start < calendar.to && move.end > calendar.from &&
          calendar.calendars.some(c => owns(c, move))) {
        if (move.answer === "missing" && calendar.events.some(e => occurrence(e) === key)) continue
        if (!move.answer && move.preview && this.home.readingToday()) continue
      }
      this.moves.delete(key)
    }
  }

  private observe(event: CalEvent, read: Observation) {
    const known = this.observed.get(event)
    if (!known || !sameOwner(known.source, read.source)) this.observed.set(event, read)
    else {
      const at = Math.min(known.at, read.at)
      const placement = latestPlacement(known.placement, read.placement)
      if (at !== known.at || placement?.earliest !== known.placement?.earliest || placement?.latest !== known.placement?.latest) {
        this.observed.set(event, { source: read.source, placement, at })
      }
    }
  }

  private observePlacements(placements: Map<string, CalEvent>, reply: Reply, home: boolean) {
    const { from, to, calendars, checks, incomplete } = reply
    const at = clock()
    const reads = new Map<string, Observation>()
    for (const source of calendars) {
      if (source.source !== "googlecalendar") continue
      const check = sourceCheck(source, checks)
      if (check ? check.status === "failed" : incomplete?.length || checks?.some(c => c.slug === source.source)) continue
      reads.set(source.id, { source, at, placement: evidenceFor(source, reply, check).placement })
    }
    const { calendar, calendarGrid } = this.home.state()
    const retained = new Map<CalEvent, CalEvent[]>()
    for (const days of [this.seen, calendar, calendarGrid]) {
      if (!days) continue
      for (const event of days.events) {
        const incoming = placements.get(eventKey(event))
        if (!incoming || incoming.start !== event.start || incoming.end !== event.end) continue
        const read = reads.get(event.calendar)
        if (!read || !days.calendars.some(c => sameOwner(c, read.source))) continue
        const copies = retained.get(incoming)
        if (copies) copies.push(event)
        else retained.set(incoming, [event])
      }
    }
    for (const event of placements.values()) {
      const read = reads.get(event.calendar)
      if (!read) continue
      const copies = retained.get(event) ?? []
      for (const copy of copies) {
        const previous = this.observed.get(copy)
        if (previous && sameOwner(previous.source, read.source)) this.observe(event, previous)
      }
      this.observe(event, read)
      const accepted = this.observed.get(event)!
      for (const copy of copies) this.observe(copy, accepted)
    }
    if (home) return
    for (const days of [this.seen, calendar]) {
      if (!days) continue
      for (const event of days.events) {
        if (event.start < to && event.end > from) continue
        if (days === calendar && (event.start >= calendar.to || event.end <= calendar.from)) continue
        const previous = this.observed.get(event)
        if (!previous || !placements.has(eventKey(event))) continue
        const { source, placement, at } = previous
        const key = occurrence(event)
        if (this.moves.has(key) || !days.calendars.some(c => sameOwner(c, source))) continue
        const move: Move = { calendar: event.calendar, provider: source.source, account: source.connection_key, start: event.start, end: event.end,
          at, placement, borrowed: days === calendar, answer: { event, home: false } }
        if (calendars.some(c => owns(c, move))) this.moves.set(key, move)
      }
    }
  }

  private pendingPlacement(from: number, to: number) {
    for (const move of this.moves.values()) if (move.pending?.some(event => overlaps(event, from, to))) return true
    return false
  }

  private reconcile(reply: Reply, home = false) {
    const { from, to, calendars, events, checks, incomplete } = reply
    for (const source of calendars) {
      if (source.source !== "googlecalendar") continue
      const check = sourceCheck(source, checks)
      const listed = reply.calendar_evidence?.[source.id]?.list_at !== undefined
      if (source.writable && !listed && (check ? check.status === "failed" : incomplete?.length || checks?.some(c => c.slug === source.source))) continue
      const { checkedAt, checkedBy } = evidenceFor(source, reply, check)
      this.rememberAccess(source, checkedAt, checkedBy)
    }
    const placements = new Map(events.filter(e => e.start < to && e.end > from).map(e => [eventKey(e), e]))
    if (placements.size) this.observePlacements(placements, reply, home)
    if (!this.moves.size) return
    const incoming = new Map(events.map(e => [occurrence(e), e]))
    const retired = new Set<string>()
    let needsPlacement = false
    for (const [key, move] of this.moves) {
      const source = calendars.find(c => owns(c, move))
      if (!source) continue
      const check = sourceCheck(source, checks)
      const { checkedAt, placement } = evidenceFor(source, reply, check)
      const uncertain = check ? check.status !== "ok" : source.source !== "remy" && (incomplete?.length || checks?.some(c => c.slug === source.source))
      if (source.source !== "googlecalendar" && (!uncertain || check?.status === "partial" || !source.writable)) move.access = latest(move.access, { source, checkedAt })
      const event = incoming.get(key)
      const id = move.answer && move.answer !== "missing" && eventKey(move.answer.event)
      const replacement = !event && id ? placements.get(id) : undefined
      const here = overlaps(move, from, to)
      const pending = move.pending?.some(candidate => overlaps(candidate, from, to))
      if (!replacement && !here && !pending) continue
      const known = move.placement
      const older = known && (!placement || placement.earliest < known.latest || (replacement && placement.earliest === known.latest))
      const undated = source.source === "googlecalendar" && reply.calendar_evidence && !placement
      const cut = uncertain && !((event || replacement) && check?.status === "partial")
      if (older || undated || cut) {
        if (!move.answer) move.preview = true
        if (!home && replacement && !cut && older && placement && known && placement.latest > known.earliest) {
          remember(move, { start: replacement.start, end: replacement.end, latest: placement.latest })
          needsPlacement = true
        }
        continue
      }
      if (!replacement && pending && !uncertain && placement) {
        move.pending = move.pending?.filter(candidate => !overlaps(candidate, from, to) || placement.earliest < candidate.latest)
      }
      if (!replacement && !here) continue
      if (event && placement) {
        move.pending = move.pending?.filter(candidate => !sameDestination(candidate, event) && placement.earliest <= candidate.latest)
      }
      const confirmed = move.answer && move.answer !== "missing" ? move.answer : undefined
      if (event && confirmed && !move.borrowed) {
        if (home && !confirmed.home) {
          move.placement = latestPlacement(known, placement)
          confirmed.event = event
          continue
        }
        if (source.source === "googlecalendar" && (home || !confirmed.home) && placement && known && placement.latest <= known.latest) {
          confirmed.event = event
          continue
        }
      }
      if (move.borrowed || !event) retired.add(key)
      move.borrowed = false
      move.placement = placement
      move.at = clock()
      move.answer = event ? { event, home } : "missing"
      if (replacement) {
        const pending = move.pending
        move.pending = undefined
        const key = occurrence(replacement)
        const next = this.moves.get(key) ?? { ...move, start: replacement.start, end: replacement.end, answer: { event: replacement, home } }
        if (owns(source, next)) {
          for (const candidate of pending ?? []) {
            if (!sameDestination(candidate, replacement) && (!placement || placement.earliest <= candidate.latest)) remember(next, candidate)
          }
          this.moves.set(key, next)
        }
      }
    }
    if (retired.size) this.seen.events = this.seen.events.filter(e => !retired.has(occurrence(e)))
    return needsPlacement
  }

  private stop() {
    clearTimeout(this.staying)
    this.home.stopReading()
  }

  private ask(from: number, to: number, app: boolean) {
    this.arrived.clear()
    this.asksApp = app
    this.listWithoutEvents = false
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
      if (message.calendar_permissions?.length) {
        for (const source of message.calendar_permissions) {
          if (source.source === "googlecalendar" && source.connection_key && typeof source.writable === "boolean" && Number.isFinite(source.list_at)) {
            this.rememberAccess(source, source.list_at)
          }
        }
        const calendars = same(grid.calendars, grid.calendars.map(c => this.withAccess(c)))
        if (calendars !== grid.calendars) this.home.set({ calendarGrid: { ...grid, calendars } })
      }
      this.home.answered(id)
      return this.home.fail(message.error)
    }
    if (message.type !== "calendar" || grid.from !== message.from || grid.to !== message.to ||
        !Array.isArray(message.events) || !Array.isArray(message.calendars)) return
    if (!message.part) this.dropBorrowed("mac")
    const part = message.part ?? "brain"
    const cut = part === "brain" && this.asksApp && message.incomplete?.length
    const interrupted = part === "brain" && this.moves.size && message.checks?.some(c => c.status !== "ok")
    const listOnly = part === "brain" && listedWithoutEvents(message)
    if (part === "brain") this.listWithoutEvents = listOnly
    if (!listOnly && (cut || interrupted)) this.dropBorrowed("brain")
    const to = Math.min(grid.to, grid.from + MOST_DAYS)
    const needsPlacement = this.reconcile({ ...message, to })
    const pending = this.pendingPlacement(grid.from, to)
    const shown = this.parts[part]
    if (cut || listOnly) this.parts[part] = together(message, shown)
    else if (interrupted && shown) {
      const events = shown.events.filter(e => this.move(e, shown.calendars))
      const calendars = shown.calendars.filter(c => {
        const check = sourceCheck(c, message.checks)
        return check && check.status !== "ok" && events.some(e => e.calendar === c.id)
      })
      this.parts[part] = together(message, { calendars, events })
    } else this.parts[part] = { calendars: message.calendars, events: message.events }
    this.arrived.add(part)
    if (!listOnly) this.borrowed.delete(part)
    if (part === "brain" && !pending && !listOnly) this.readAt = this.asksApp ? clock() : readAt(message, this.seen.spans.find(span => span.from === grid.from && span.changes === this.changes)?.at)
    const whole = !message.part || this.arrived.size > 1
    const { connection } = this.home.state()
    const retry = needsPlacement && !this.asksApp && connection === "online"
    const loading = !whole && connection !== "offline"
    if (!loading || retry) this.home.answered(id)
    const read = whole && connection === "online" && !pending && !this.listWithoutEvents
    const now = this.show({ loading: retry || grid.loading && loading, ...(listOnly ? {} : { saved: grid.saved?.filter(half => half !== part) }),
      ...(pending ? { unseen: true } : read ? { unseen: false } : {}) })!
    if (retry) {
      this.ask(grid.from, grid.to, true)
      return
    }
    if (read) {
      // A moved event keeps its id, so its old time goes even from days not read now
      const moved = new Set(now.events.map(eventKey)), { from } = grid
      this.seen = {
        spans: [...this.seen.spans.filter(span => span.from < from || span.to > to), { from, to, at: this.readAt, changes: this.changesAsked }],
        calendars: now.calendars,
        events: [...this.seen.events.filter(e => (e.end <= from || e.start >= to) && !moved.has(eventKey(e))), ...now.events],
      }
      this.pruneMoves()
      this.stay()
    }
    if (!pending && !this.listWithoutEvents) this.compare(message, now, read)
  }

  /** Home's days came, so they replace those borrowed from it, and nothing he can change here is older than what Home shows. Other days he had seen stay. */
  lend(part: Part, days: Reply) {
    const { from, to, calendars, events } = days
    this.reconcile(days, true)
    const grid = this.home.state().calendarGrid
    if (!grid) return
    if (!this.borrowed.has(part) || grid.to <= from || grid.from >= to) {
      if (this.moves.size || this.access.size) this.show({})
      return
    }
    const borrowed = events.filter(e => e.start < to && e.end > from && e.start < grid.to && e.end > grid.from && this.move(e, calendars)?.answer !== "missing")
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
    if (this.moves.size || this.access.size) {
      if (this.parts.mac) this.parts.mac = this.project(this.parts.mac, grid)
      if (this.parts.brain) this.parts.brain = this.project(this.parts.brain, grid)
    }
    const parts = [this.parts.mac, this.parts.brain].filter(p => p !== undefined)
    const events = parts.flatMap(p => p.events)
    const now = { ...grid, calendars: same(grid.calendars, parts.flatMap(p => p.calendars)), events: same(grid.events, events), ...patch }
    if (now.events !== events) events.forEach((event, index) => {
      const read = this.observed.get(event)
      if (read && event !== now.events[index]) this.observe(now.events[index], read)
    })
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
    this.pruneMoves()
  }

  private dropBorrowed(part: Part) {
    const days = this.parts[part]
    if (!days || !this.borrowed.has(part)) return
    const calendars = this.seen.calendars.filter(c => days.calendars.some(d => d.id === c.id && d.connection_key === c.connection_key))
    const shown = new Set(days.events.map(occurrence))
    const events = this.seen.events.filter(e => {
      if (!shown.has(occurrence(e)) || !calendars.some(c => c.id === e.calendar)) return false
      const move = this.move(e, calendars)
      return !move?.borrowed || move.preview
    })
    this.parts[part] = { calendars: calendars.filter(c => events.some(e => e.calendar === c.id)), events }
  }

  watchMoves(at: Partial<Record<Part, number>>, now: number, limit: number) {
    let oldest = Infinity
    const expired = new Set<string>()
    for (const [key, { answer, calendar }] of this.moves) {
      if (!answer || answer === "missing" || !answer.home) continue
      answer.homeAt ??= at[calendar.startsWith("mac:") ? "mac" : "brain"] ?? now
      if (answer.homeAt > now || now - answer.homeAt >= limit) expired.add(key)
      else oldest = Math.min(oldest, answer.homeAt)
    }
    if (expired.size) {
      this.retire(expired)
      this.show({ unseen: true })
    }
    return oldest
  }

  private retire(keys: Set<string>) {
    for (const key of keys) this.moves.delete(key)
    const keep = (e: CalEvent) => !keys.has(occurrence(e))
    this.seen.events = this.seen.events.filter(keep)
    for (const days of Object.values(this.parts)) days.events = days.events.filter(keep)
  }

  expireBorrowed(part: Part) {
    const grid = this.home.state().calendarGrid
    const expired = new Set<string>()
    for (const [key, move] of this.moves) {
      if (move.calendar.startsWith("mac:") !== (part === "mac")) continue
      if (move.answer && move.answer !== "missing" && move.answer.home) expired.add(key)
      const rejected = move.answer === "missing" && clock() - move.at > FRESH_FOR
      if ((move.borrowed && move.answer) || ((!move.answer || rejected) && !this.seen.events.some(e => occurrence(e) === key))) this.moves.delete(key)
    }
    if (expired.size) this.retire(expired)
    if (!grid || !this.borrowed.has(part) && !expired.size) return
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
    const removed = new Set<string>()
    for (const [key, access] of this.access) if (theirs(access.source)) {
      removed.add(key)
      this.access.delete(key)
    }
    for (const [key, move] of this.moves) {
      if ((move.access && theirs(move.access.source)) || removed.has(JSON.stringify([move.calendar, move.provider, move.account]))) this.moves.delete(key)
      else if (move.answer && move.answer !== "missing") move.answer.event = clean(move.answer.event)
    }
    this.seen = left(this.seen)
    this.pruneMoves()
  }

  /** Changes the kept events. */
  keep(said: Said) {
    for (const [key, move] of this.moves) {
      const answer = move.answer
      if (!answer || answer === "missing") continue
      const [event] = said([answer.event])
      if (!event || occurrence(event) !== key) this.moves.delete(key)
      else answer.event = event
    }
    this.parts = keptParts(this.parts, said, this.home.state().calendarGrid)
    this.seen = { ...this.seen, events: said(this.seen.events) }
    this.pruneMoves()
  }
}
