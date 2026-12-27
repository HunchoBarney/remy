import { format, startOfDay } from "date-fns"
import type { CalEvent, CalendarSource } from "@/bridge/types"
import { EVENT_EDIT, type EventChange, type EventDetails, type EventGuest, type Guest, type Scope, type Seen } from "../../../../../brain/src/event-contract"
import { addDays, daysBetween, firstDay, isDay, movedTo, nthAt, nthOf, type Repeat, WEEK, weekdayOf } from "../../../../../brain/src/repeats"

export { addDays, isDay, sayRepeat, WEEK, weekdayOf, type Repeat, type Weekday } from "../../../../../brain/src/repeats"
export type { EventDetails, EventGuest, Guest, Scope } from "../../../../../brain/src/event-contract"
export { SAVE_WAIT_MS } from "@/lib/calendar-adapt"

/** What he has changed in the Edit event window and hasn't saved: a day and a time as their fields hold them, the rest as typed. */
export interface EventWords {
  title?: string; from?: [day: string, time: string]; to?: [day: string, time: string]; all_day?: boolean; place?: string; notes?: string;
  add?: Guest[]; remove?: string[]; typing?: string; repeat?: Repeat | null; scope?: Scope; tell?: boolean;
  /** Stays the same each time he tries this change, so a try that landed unseen is found rather than done twice. */
  press?: string;
  /** What Remy said when only the later dates were changed: the same press has to finish it, so nothing else can change. */
  half?: string;
}

export const wordsPlace = (event: string) => `event:edit:${event}`
export const dayOf = (at: number) => format(at, "yyyy-MM-dd")
const clockOf = (at: number): [string, string] => [dayOf(at), format(at, "HH:mm")]
export const fieldsOf = (start: number, end: number, all_day = false): Pick<EventWords, "from" | "to" | "all_day"> => ({ from: clockOf(start), to: clockOf(all_day ? Math.max(start, end - 1) : end), all_day })

/** Google calendars Remy can change guests and repeats on. */
export const takesGuests = (calendar: Pick<CalendarSource, "source" | "writable"> | undefined, features: string[]) =>
  Boolean(calendar?.writable && calendar.source === "googlecalendar" && features.includes(EVENT_EDIT))
/** An older Mac app doesn't say who is on its events, or which ones repeat, so any of them may be shared. */
export const unsaid = (event: CalEvent) => event.id.startsWith("mac:") && !event.guest_list
/** An event a plain save would change behind its guests' or its organizer's backs, or on one date of many. */
export const isShared = (event: CalEvent) => Boolean(unsaid(event) || event.repeats || event.answer || (event.guest_list ?? event.attendees)?.some((one) => !one.you))

/** An event from the calendar, to show while Google is asked for the rest of it. */
export const asDetails = ({ title, start, end, all_day, place, notes, guest_list, attendees }: CalEvent): EventDetails => ({ title, start, end, all_day, place, notes, guests: guest_list ?? attendees ?? [], can: "nothing" })

export const seenOf = ({ title, start, end, all_day, guests, rule, everyone }: EventDetails): Seen =>
  ({ title, start, end, ...(all_day && { all_day }), guests: guests.flatMap(({ email }) => email ?? []), ...(rule && { rule }), ...(everyone && { everyone: everyone.flatMap(({ email }) => email ?? []) }) })

const has = (guests: { email?: string }[], email: string) => guests.some((one) => one.email?.toLowerCase() === email.toLowerCase())

/** A repeat he picked after its event moved to another day. It still ends on the day he chose. */
export function follow({ until, ...repeat }: Repeat, from: string, to: string): Repeat {
  if (!isDay(from) || !isDay(to)) return { ...repeat, ...(until && { until }) }
  return { ...movedTo(repeat, from, to), ...(until && { until }) }
}

/** The first day a repeat he picked falls on, from `on`, and that repeat as it starts there. */
export function startsOn(repeat: Repeat, on: string): { day: string; repeat: Repeat } {
  if (!isDay(on)) return { day: on, repeat }
  const day = firstDay(repeat, on)
  return { day, repeat: nthAt(repeat, day) }
}

/** What two repeats have to share to be the same choice, whatever their end. */
export const patternOf = (repeat: Repeat | null | undefined, on: string) =>
  repeat ? [repeat.every, repeat.interval ?? 1, repeat.every === "week" ? (repeat.days ?? [weekdayOf(on)]).join() : "", repeat.nth ?? 0].join("/") : ""
const sameRepeat = (a: Repeat | null, b: Repeat | null, on: string) => patternOf(a, on) === patternOf(b, on) && a?.until === b?.until && a?.count === b?.count

/** The repeats offered in one press, for an event on `on`. */
export const usualRepeats = (on: string): Repeat[] => [
  { every: "day" }, { every: "week", days: WEEK.slice(0, 5) }, { every: "week" }, { every: "week", interval: 2 },
  { every: "month" }, { every: "month", nth: nthOf(on) }, { every: "year" },
]

/** Start and end as the fields say, whole days ending on the midnight after the last one. */
export function timesOf({ from, to, all_day }: Pick<EventWords, "from" | "to" | "all_day">) {
  const at = ([day, time]: [string, string] = ["", ""]) => new Date(`${day}T${time}`).getTime()
  if (!all_day) return { start: at(from), end: at(to) }
  const end = at([to?.[0] ?? "", "12:00"])
  return { start: at([from?.[0] ?? "", "00:00"]), end: Number.isFinite(end) ? startOfDay(new Date(end).setDate(new Date(end).getDate() + 1)).getTime() : NaN }
}

const displayedDuration = (start: number, end: number) => (Math.floor(end / 60_000) - Math.floor(start / 60_000)) * 60_000

function clockProblem(at: number, [day, time]: [string, string], field: string) {
  if (!Number.isFinite(at)) return
  const matches = (value: number) => dayOf(value) === day && format(value, "HH:mm") === time.slice(0, 5)
  if (!matches(at)) return `The clock skips that ${field} time. Choose another time.`
  const shift = new Date(at + 86_400_000).getTimezoneOffset() - new Date(at).getTimezoneOffset()
  if (shift > 0 && matches(at + shift * 60_000)) return `That ${field} time happens twice. Choose another time.`
}

export interface EventPlan {
  duration: number;
  title: string; from: [string, string]; to: [string, string]; all_day: boolean; place: string; notes: string;
  guests: EventGuest[]; repeat: Repeat | null; /** The day the repeat is said from: moving one date leaves the others where they are. */ on: string; scope: Scope; scopes: Scope[]; change: EventChange;
  /** Everyone Google would email, with whoever is being taken off. */
  told: (EventGuest & { gone?: true })[];
  /** Dates changed or deleted on their own that a change to every date may put back. */
  reset: number;
  wrong?: string;
}

/** The event with his changes on it, and what Save would send: only what still differs from Google's. */
export function planOf(words: EventWords, details: EventDetails, lastDuration = displayedDuration(details.start, details.end)): EventPlan {
  const was = fieldsOf(details.start, details.end, details.all_day)
  const opened = dayOf(details.start), own = details.day ?? opened, kept = details.repeat ?? null
  let chosen = words.repeat !== undefined && !sameRepeat(words.repeat, kept, own) ? words.repeat : undefined
  let from = words.from ?? was.from!, to = words.to ?? was.to!
  // Google counts an event's own day whether or not its repeat names it, so the event goes to the first day that does, in sight
  const base = from[0] === opened ? own : from[0]
  if (chosen && isDay(base)) {
    const first = startsOn(chosen, base), by = daysBetween(base, first.day)
    chosen = first.repeat
    // A date moved by itself stays where he put it; only its series goes to the first day
    if (by && base === from[0]) [from, to] = [[first.day, from[1]], [isDay(to[0]) ? addDays(to[0], by) : to[0], to[1]]]
  }
  const all_day = words.all_day ?? Boolean(details.all_day)
  const retimed = words.from || words.to || words.all_day !== undefined || from[0] !== was.from![0]
  const times = retimed ? timesOf({ from, to, all_day }) : details
  const keepStart = !all_day && !details.all_day && from === was.from
  const keepEnd = !all_day && !details.all_day && to === was.to
  const start = keepStart ? details.start : times.start, end = keepEnd ? details.end : times.end
  const problem = !all_day && ((!keepStart && clockProblem(start, from, "start")) || (!keepEnd && clockProblem(end, to, "end")))
  const moved = start !== details.start || end !== details.end || all_day !== Boolean(details.all_day)
  const title = words.title ?? details.title, place = words.place ?? details.place ?? "", notes = words.notes ?? details.notes ?? ""
  const add = (words.add ?? []).filter(({ email }) => !has(details.guests, email))
  const remove = (words.remove ?? []).filter((email) => has(details.guests, email))
  const offered = details.scopes ? (chosen === undefined ? details.scopes.change : chosen === null && details.scopes.delete.includes("following") ? ["following" as const] : details.scopes.change.filter((one) => one !== "one")) : []
  const scope = words.scope && offered.includes(words.scope) ? words.scope : offered[0] ?? "one"
  const said = chosen === undefined && kept && scope === "one" ? own : from[0] === opened ? own : from[0], on = isDay(said) ? said : own
  const repeat = chosen !== undefined ? chosen : kept && movedTo(kept, own, on)
  const pool = scope === "one" ? details.guests : details.everyone ?? details.guests, gone = ({ email }: EventGuest) => Boolean(email && remove.some((one) => one.toLowerCase() === email.toLowerCase()))
  const left = details.guests.filter(({ email }) => !email || !has(remove.map((one) => ({ email: one })), email))
  return {
    title, from, to, all_day, place, notes, on, repeat, scope, scopes: offered,
    duration: !all_day && (problem || !Number.isFinite(end - start) || end < start) ? lastDuration : displayedDuration(start, end),
    guests: [...left, ...add.map(({ email, name }) => ({ name: name ?? email, email }))],
    change: {
      ...(title.trim() !== details.title && { title: title.trim() }), ...(moved && { start, end, all_day }),
      ...(place.trim() !== (details.place ?? "") && { place: place.trim() }), ...(notes.trim() !== (details.notes ?? "") && { notes: notes.trim() }),
      ...(add.length && { add }), ...(remove.length && { remove }), ...(chosen !== undefined && { repeat: chosen }),
    },
    told: [...pool.filter((one) => !one.you && !gone(one)), ...add.filter(({ email }) => !has(pool, email)).map(({ email, name }) => ({ name: name ?? email, email })), ...pool.filter(gone).map((one) => ({ ...one, gone: true as const }))],
    reset: scope === "all" && (moved || chosen) ? details.apart ?? 0 : 0,
    wrong: !title.trim() ? "Add a title." : !Number.isFinite(start) || !Number.isFinite(end) ? "Choose a date and time." : problem ? problem : end < start || (all_day && end === start) ? "It ends before it starts."
      : chosen?.until && chosen.until < on ? "It stops repeating before it starts."
      : scope === "all" && details.day && from[0] !== opened ? "This date was moved on its own, so it can’t move the others. Open another date to move them all." : undefined,
  }
}

/** A new start keeps the event as long as it was, and a repeat he chose goes with it. */
export function startAt(words: EventWords, plan: EventPlan, from: [string, string]): EventWords {
  const now = timesOf({ ...plan, from })
  const next = { ...words, from, ...(Number.isFinite(plan.duration) && Number.isFinite(now.start) && { to: fieldsOf(now.start, now.start + plan.duration, plan.all_day).to }) }
  if (plan.all_day && [from[0], plan.from[0], plan.to[0]].every(isDay)) next.to = [addDays(from[0], daysBetween(plan.from[0], plan.to[0])), plan.to[1]]
  return words.repeat && from[0] ? { ...next, repeat: follow(words.repeat, plan.from[0], from[0]) } : next
}

/** The All day switch. An event that ends at midnight isn't on the day that starts then; "24:00" keeps that midnight for switching back. */
export function switchDay({ from, to }: Pick<EventPlan, "from" | "to">, all_day: boolean, wasAllDay = false): Pick<EventWords, "from" | "to" | "all_day"> {
  if (all_day) return { all_day, from, to: to[1] === "00:00" && isDay(to[0]) && to[0] > from[0] ? [addDays(to[0], -1), "24:00"] : to }
  if (wasAllDay) return { all_day, from: [from[0], "09:00"], to: [to[0], "10:00"] }
  return { all_day, from, to: to[1] === "24:00" ? [isDay(to[0]) ? addDays(to[0], 1) : to[0], "00:00"] : to }
}

/** Names as a sentence, with the address of anyone who shares a name with another. */
export function namesOf(people: { name: string; email?: string }[], most = 6) {
  const said = people.map((one) => one.email && one.email !== one.name && people.filter((other) => other.name === one.name).length > 1 ? `${one.name} (${one.email})` : one.name)
  const shown = said.length > most ? [...said.slice(0, most - 1), `${said.length - most + 1} more`] : said
  return shown.length < 2 ? shown.join("") : `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}`
}
