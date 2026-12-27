import { toast } from "sonner"
import { lastDay } from "@/lib/whole-days"
import type { RemyClient, RemyState } from "./client"
import type { CalendarSource, CalEvent, Inbound } from "./types"

const ANSWER_MS = 15_000

type Days = { from: number; to: number; calendars: CalendarSource[] }
/** Changes a list of events. With `days`, the list is every event on them. */
export type Said = <E extends CalEvent>(events: E[], days?: Days) => E[]
/** Offers his last move back, to ⌘Z alone until it is `saved`, and then by saying where the event is now. Resolves true when he takes it back; `over` ends it. */
export type Offer = (saved: Promise<CalEvent>, over: AbortSignal) => Promise<boolean>

type Times = Pick<CalEvent, "start" | "end" | "all_day">
const sameTimes = (a: Times, b: Times) => a.start === b.start && Boolean(a.all_day) === Boolean(b.all_day) &&
  (a.all_day ? +lastDay(a.start, a.end) === +lastDay(b.start, b.end) : a.end === b.end)

interface Move { was: CalEvent; now: CalEvent }

/** One event he is changing, or can still take a move of back. */
interface Change {
  id: string; calendar: string
  /** As last saved. */
  kept: CalEvent
  /** What isn't answered yet, the first of them on its way. */
  left: { sent: CalEvent; move?: Move }[]
  /** The moves he can take back, the latest last. */
  moves: Move[]
  offer?: Offer
  /** What is offered now. `say` gives it its message, once. */
  up?: { over: AbortController; say: (now: CalEvent) => void; said?: true }
}

const now = ({ kept, left }: Change): CalEvent => left.reduce((event, { sent }) => ({ ...event, ...sent }), kept)
/** The Mac names an event by when it starts. */
const named = (id: string, { start }: CalEvent) => id.startsWith("mac:") ? id.replace(/@\d+$/, `@${start}`) : id
/** Whether this is the event, under any name it has had since its first save went out. */
const is = (change: Change, { id, calendar }: Pick<CalEvent, "id" | "calendar">) =>
  calendar === change.calendar && (id === change.id || [change.kept, ...change.left.map(({ sent }) => sent)].some((at) => named(change.id, at) === id))

function put<E extends CalEvent>(event: E, { title, start, end, all_day, place, link, notes }: CalEvent): E {
  const moved = !sameTimes(event, { start, end, all_day }), elsewhere = event.place !== place
  if (!moved && !elsewhere && event.title === title && event.link === link && event.notes === notes) return event
  return { ...event, title, start, end, all_day, place, link, notes, ...((moved || elsewhere) && { leave_by: undefined, travel: undefined }), ...(elsewhere && { pin: undefined, lat: undefined, lon: undefined }) }
}

/** Puts an event where he left it, also on days it wasn't on. A year knows some events only by their times. */
const placing = (change: Change, at: CalEvent): Said => (events, days) => {
  const { start, end, all_day } = at
  let i = events.findIndex((one) => is(change, one))
  if (i < 0 && !days) i = events.findIndex((one) => !one.title && one.calendar === change.calendar && sameTimes(one, change.kept))
  if (i >= 0) {
    const next = events[i].title ? put(events[i], at) : { ...events[i], start, end, all_day }
    return next === events[i] ? events : events.map((one, n) => n === i ? next : one)
  }
  const here = days && start < days.to && end > days.from && days.calendars.some(({ id }) => id === change.calendar)
  return here ? [...events, { ...at, id: change.id } as (typeof events)[number]] : events
}

const PLACES = ["calendar", "calendarGrid", "calendarYear", "agenda", "foundEvents", "eventSearch"] as const
/** One place Home keeps events, with this said of them. It stays the same object when nothing in it changes. */
function saidIn(state: RemyState, key: (typeof PLACES)[number], said: Said) {
  const { calendar, calendarGrid, calendarYear, eventSearch } = state
  const inside = <T extends { events: CalEvent[] } | null>(value: T, days?: Days): T => {
    const events = value && said(value.events, days)
    return !value || events === value.events ? value : { ...value, events }
  }
  switch (key) {
    case "calendar": return inside(calendar, calendar ?? undefined)
    case "calendarGrid": return inside(calendarGrid, calendarGrid ?? undefined)
    case "calendarYear": return inside(calendarYear)
    case "foundEvents": return said(state.foundEvents)
    case "eventSearch": return eventSearch?.rows ? { ...eventSearch, rows: said(eventSearch.rows) } : eventSearch
    case "agenda": return state.agenda.map((item) => {
      if (item.kind !== "event" || !item.calendar) return item
      const was = { id: item.id, calendar: item.calendar, title: item.title, start: item.at, end: item.end ?? item.at, place: item.place, link: item.link }
      const [{ title, start: at, end, place, link }] = said([was])
      return title === was.title && at === was.start && end === was.end && place === was.place && link === was.link ? item : { ...item, title, at, end, place, link }
    }).sort((a, b) => a.at - b.at)
  }
}

/** His plain changes to events: each shows everywhere from the moment he lets go, and goes back if it isn't saved. */
export class EventEdits {
  private changes: Change[] = []
  private asked = new Map<string, Change>()
  /** Given up on, though they may still land, with what to do then for one he has taken back. */
  private late = new Map<string, (() => void) | undefined>()
  private last?: { from: RemyState; shown: RemyState }

  /** `keep` changes the events kept outside the state. `ask` sends a change and returns its id, or nothing if it was held back. */
  constructor(private client: RemyClient, private set: (patch: Partial<RemyState>) => void, private keep: (said: Said) => void, private ask: (event: CalEvent) => string | undefined) {}

  /** What the screens show: every event where he left it. */
  shown(state: RemyState): RemyState {
    const out = this.changes.filter(({ left }) => left.length)
    if (!out.length) return state
    const was = this.last
    if (was?.from === state) return was.shown
    const said: Said = (events, days) => out.reduce((list, change) => placing(change, now(change))(list, days), events)
    const shown = { ...state, ...Object.fromEntries(PLACES.map((key) => [key, was && was.from[key] === state[key] ? was.shown[key] : saidIn(state, key, said)])) }
    this.last = { from: state, shown }
    return shown
  }

  /** Saves an event as he left it. One event's saves go out one at a time, so a slow one can't land last. */
  save(event: CalEvent, offer?: Offer) {
    const { calendarGrid, calendar } = this.client.state
    let change = this.changes.find((one) => is(one, event))
    const row = [calendarGrid, calendar].flatMap((days) => days?.events ?? []).find((one) => change ? is(change, one) : one.id === event.id && one.calendar === event.calendar)
    if (!change) this.changes.push(change = { id: event.id, calendar: event.calendar, kept: row ?? event, left: [], moves: [] })
    else if (row && !change.left.length) Object.assign(change, { id: row.id, kept: row })
    change.offer = offer
    this.add(change, event)
  }

  saving(event: CalEvent) {
    const { calendarGrid, calendar, homeGeneration } = this.client.state
    const source = (calendarGrid ?? calendar)?.calendars.find(c => c.id === event.calendar)
    return (part: Partial<CalEvent>) => {
      const state = this.client.state
      if (state.homeGeneration !== homeGeneration) return
      const current = [state.calendarGrid, state.calendar].flatMap(days => days?.calendars ?? []).filter(c => c.id === event.calendar)
      if (source && (!current.length || current.some(c => c.connection_key !== source.connection_key || c.source !== source.source))) return
      this.saved(event, part)
    }
  }

  /** Shows what was saved of an event some other way, until its calendar is read again. */
  saved(event: CalEvent, part: Partial<CalEvent>) {
    const change = this.changes.find((one) => is(one, event)), before = change && now(change)
    for (const one of change?.left ?? []) one.sent = { ...one.sent, ...part }
    if (before && !sameTimes(before, now(change))) {
      this.end(change)
      this.drop(change)
    }
    this.land(change ?? { id: event.id, calendar: event.calendar, kept: event, left: [], moves: [] }, part)
    if (change) this.follow(change)
    this.draw()
  }

  /** It is deleted, so nothing more is said or shown of it. */
  gone(event: CalEvent) {
    const change = this.changes.find((one) => is(one, event))
    if (!change) return
    this.end(change)
    for (const [id, one] of this.asked) if (one === change) this.asked.delete(id)
    this.changes = this.changes.filter((one) => one !== change)
    this.draw()
  }

  private add(change: Change, sent: CalEvent, undo?: true) {
    const before = now(change), after = { ...before, ...sent }, waiting = change.left.at(-1), here = sameTimes(before, after)
    const move = here || undo ? undefined : { was: before, now: after }
    if (!here) this.end(change)
    if (move) change.moves.push(move)
    // A title goes out letter by letter, so what hasn't left yet goes as one
    if (here && change.left.length > 1) waiting!.sent = { ...waiting!.sent, ...sent }
    else change.left.push({ sent, move })
    this.draw()
    if (!here) void this.offer(change)
    if (change.left.length === 1) this.next(change)
  }

  private next(change: Change) {
    const id = this.ask({ ...change.left[0].sent, id: named(change.id, change.kept) })
    if (!id) return this.settle(change, undefined)
    this.asked.set(id, change)
    setTimeout(() => {
      if (!this.asked.has(id)) return
      const { kept, left: [{ sent }, ...others] } = change
      this.late.set(id, others.length && !sameTimes(sent, kept) && sameTimes(now(change), kept) ? () => this.putBack(change, kept, sent) : undefined)
      this.answer(id, undefined, this.client.state.errors["calendar-edit"])
    }, ANSWER_MS)
  }

  answered(message: Inbound) {
    if (!("id" in message) || !message.id) return
    if (message.type === "calendar" || message.type === "ok") {
      this.answer(message.id, true)
      const back = this.late.get(message.id)
      if (this.late.delete(message.id)) back ? back() : this.client.refreshCalendar()
    }
    if (message.type === "error") this.answer(message.id, false, message.error)
  }

  /** Sends a move back that he took back before it landed, unless he has changed the event again since. */
  private putBack({ id, calendar }: Change, { start, end, all_day }: CalEvent, landed: CalEvent) {
    let change = this.changes.find((one) => is(one, { id, calendar }))
    if (change?.left.length) return this.client.refreshCalendar()
    if (!change) this.changes.push(change = { id, calendar, kept: landed, left: [], moves: [] })
    change.kept = { ...change.kept, ...landed, id: change.id }
    this.add(change, { ...landed, start, end, all_day }, true)
  }

  private answer(id: string, saved: boolean | undefined, wrong?: string) {
    const change = this.asked.get(id)
    if (this.asked.delete(id)) this.settle(change!, saved, wrong)
  }

  /** `saved` is undefined when it was held back or never answered. */
  private settle(change: Change, saved: boolean | undefined, wrong?: string) {
    const [{ sent }] = change.left
    if (saved) this.land(change, sent)
    // One that may still land would undo what is sent after it
    const answered = change.left.splice(0, saved === undefined ? Infinity : 1)
    if (!saved) {
      change.moves = change.moves.filter((one) => !answered.some(({ move }) => move === one))
      this.follow(change)
    }
    this.draw()
    const { state } = this.client
    if (!saved && state.connection === "online") this.client.refreshCalendar()
    // Calendar says it above the days
    if (wrong && !state.calendarGrid && !state.calendarYear) toast.error(`“${sent.title}”${saved === undefined ? ":" : " wasn’t changed."} ${wrong}`)
    if (change.left.length) this.next(change)
    else void this.rest(change)
  }

  /** Starts each move on its way from where the one before it leaves the event, and forgets one that goes nowhere. */
  private follow(change: Change) {
    let at = change.kept
    for (const { sent, move } of change.left) {
      const was = at
      at = { ...at, ...sent }
      if (move) Object.assign(move, { was, now: at })
    }
    change.moves = change.moves.filter(({ was, now }) => !sameTimes(was, now))
    // What comes after a refused move can carry its times, and then moves the event itself
    const last = change.left.at(-1), was = change.moves.at(-1)?.now ?? change.kept
    if (last && !sameTimes(was, at)) change.moves.push(last.move = { was, now: at })
  }

  /** Writes what was saved over what was read before. */
  private land(change: Change, part: Partial<CalEvent>) {
    const at = { ...change.kept, ...part, id: change.id }, said = placing(change, at)
    this.keep(said)
    if (!sameTimes(change.kept, at)) this.client.grid.moved(at)
    const { state } = this.client
    this.set(Object.fromEntries(PLACES.map((key) => [key, saidIn(state, key, said)])))
    change.kept = at
  }

  /** Once nothing is on its way, says where the event is and offers his last move back. */
  private rest(change: Change) {
    if (change.up?.said) return
    if (!this.latest(change) || !change.offer || this.astray(change)) {
      this.end(change)
      return this.drop(change)
    }
    if (!change.up) void this.offer(change)
    change.up!.said = true
    change.up!.say(now(change))
  }

  /** Offers his last move back, if that is what put the event where it is. */
  private async offer(change: Change) {
    if (!this.latest(change) || !change.offer) return
    let say = (_now: CalEvent) => {}
    const saved = new Promise<CalEvent>((resolve) => { say = resolve })
    const up: Change["up"] = change.up = { over: new AbortController(), say }, unwatch = this.client.subscribe(() => this.look(change))
    const undone = await change.offer(saved, up.over.signal)
    unwatch()
    if (change.up !== up) return
    change.up = undefined
    const move = undone && !this.leaving(change) && this.latest(change)
    if (!move) return this.drop(change)
    change.moves.pop()
    const { start, end, all_day } = move.was, { title, place, link, notes } = this.found(change) ?? now(change)
    // The Mac keeps whatever it isn't sent
    this.add(change, { id: change.id, calendar: change.calendar, title, start, end, all_day, ...(!change.id.startsWith("mac:") && { place, link, notes }) }, true)
  }

  private latest(change: Change) {
    const move = change.moves.at(-1)
    return move && sameTimes(move.now, now(change)) ? move : undefined
  }

  /** Ends the offer for an event that was moved some other way, or has gone. */
  private look(change: Change) {
    // While he can still take its deletion back, his move waits under that
    if (!change.up || !this.astray(change) || !change.up.said && this.leaving(change)) return
    this.end(change)
    this.drop(change)
  }

  /** Whether it isn't where he left it: moved some other way, gone, or on its way out. */
  private astray(change: Change) {
    const { calendarGrid: grid, calendar } = this.client.shown, days = grid ?? calendar, row = this.found(change), at = now(change)
    if (this.leaving(change) || days?.calendars.some(c => c.id === change.calendar && !c.writable)) return true
    return row ? !sameTimes(row, at) : Boolean(days && !grid?.loading && at.start < days.to && at.end > days.from)
  }

  private leaving(change: Change) {
    const { calendar } = change
    return [this.found(change)?.id ?? change.id, named(change.id, now(change))].some((id) => this.client.deletes.has({ id, calendar }))
  }

  forget() {
    for (const change of this.changes) this.end(change)
    this.changes = []
    this.asked.clear()
    this.late.clear()
    this.last = undefined
  }

  private found(change: Change) {
    const { calendarGrid, calendar } = this.client.shown
    return (calendarGrid ?? calendar)?.events.find((one) => is(change, one))
  }

  private end(change: Change) {
    const { up } = change
    change.up = undefined
    up?.over.abort()
  }

  private drop(change: Change) {
    change.moves = []
    if (!change.left.length) this.changes = this.changes.filter((one) => one !== change)
  }

  private draw() {
    this.last = undefined
    this.set({})
  }
}
