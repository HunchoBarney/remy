import { format, startOfDay } from "date-fns"
import type { CalEvent, CalendarSource } from "@/bridge/types"
import { EVENT_EDIT, type EventChange, type EventDetails, type EventGuest, type Guest, type Scope, type Seen } from "../../../../../brain/src/event-contract"
import { addDays, movedTo, nthOf, type Repeat, WEEK, weekdayOf } from "../../../../../brain/src/repeats"

export { addDays, sayRepeat, WEEK, weekdayOf, type Repeat, type Weekday } from "../../../../../brain/src/repeats"
export type { EventDetails, EventGuest, Guest, Scope } from "../../../../../brain/src/event-contract"

/** Longer than the brain takes to read an event, save it and check, so Save isn't offered again while Google may still take the first. */
export const SAVE_WAIT_MS = 65_000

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
/** An event a plain save would change behind its guests' backs, or on one date of many. */
export const isShared = (event: CalEvent) => Boolean(event.repeats || event.answer?.series || (event.guest_list ?? event.attendees)?.some((one) => !one.you))

/** An event from the calendar, to show while Google is asked for the rest of it. */
export const asDetails = ({ title, start, end, all_day, place, notes, guest_list, attendees }: CalEvent): EventDetails => ({ title, start, end, all_day, place, notes, guests: guest_list ?? attendees ?? [], can: "nothing" })

export const seenOf = ({ title, start, end, all_day, guests, rule }: EventDetails): Seen =>
  ({ title, start, end, ...(all_day && { all_day }), guests: guests.flatMap(({ email }) => email ?? []), ...(rule && { rule }) })

const has = (guests: { email?: string }[], email: string) => guests.some((one) => one.email?.toLowerCase() === email.toLowerCase())

/** The same repeat after its event moved to another day. */
export function follow(repeat: Repeat, from: string, to: string): Repeat {
  if (from === to) return repeat
  const moved = movedTo(repeat, from, to)
  return moved.nth ? { ...moved, nth: nthOf(to) } : moved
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

export interface EventPlan {
  title: string; from: [string, string]; to: [string, string]; all_day: boolean; place: string; notes: string;
  guests: EventGuest[]; repeat: Repeat | null; /** The day the repeat is said from: moving one date leaves the others where they are. */ on: string; scope: Scope; scopes: Scope[]; change: EventChange;
  /** Everyone Google would email, with whoever is being taken off. */
  told: (EventGuest & { gone?: true })[];
  wrong?: string;
}

/** The event with his changes on it, and what Save would send: only what still differs from Google's. */
export function planOf(words: EventWords, details: EventDetails): EventPlan {
  const was = fieldsOf(details.start, details.end, details.all_day)
  const all_day = words.all_day ?? Boolean(details.all_day), from = words.from ?? was.from!, to = words.to ?? was.to!
  const retimed = words.from || words.to || words.all_day !== undefined
  const { start, end } = retimed ? timesOf({ from, to, all_day }) : details
  const moved = start !== details.start || end !== details.end || all_day !== Boolean(details.all_day)
  const title = words.title ?? details.title, place = words.place ?? details.place ?? "", notes = words.notes ?? details.notes ?? ""
  const add = (words.add ?? []).filter(({ email }) => !has(details.guests, email))
  const remove = (words.remove ?? []).filter((email) => has(details.guests, email))
  const kept = details.repeat ?? null
  const chosen = words.repeat !== undefined && !sameRepeat(words.repeat, kept, dayOf(details.start)) ? words.repeat : undefined
  const offered = details.scopes ? (chosen === undefined ? details.scopes.change : chosen === null && details.scopes.delete.includes("following") ? ["following" as const] : details.scopes.change.filter((one) => one !== "one")) : []
  const scope = words.scope && offered.includes(words.scope) ? words.scope : offered[0] ?? "one"
  const on = chosen === undefined && kept && scope === "one" ? dayOf(details.start) : from[0]
  const repeat = chosen !== undefined ? chosen : kept && follow(kept, dayOf(details.start), on)
  const left = details.guests.filter(({ email }) => !email || !has(remove.map((one) => ({ email: one })), email))
  return {
    title, from, to, all_day, place, notes, on, repeat, scope, scopes: offered,
    guests: [...left, ...add.map(({ email, name }) => ({ name: name ?? email, email }))],
    change: {
      ...(title.trim() !== details.title && { title: title.trim() }), ...(moved && { start, end, all_day }),
      ...(place.trim() !== (details.place ?? "") && { place: place.trim() }), ...(notes.trim() !== (details.notes ?? "") && { notes: notes.trim() }),
      ...(add.length && { add }), ...(remove.length && { remove }), ...(chosen !== undefined && { repeat: chosen }),
    },
    told: [...left.filter((one) => !one.you), ...add.map(({ email, name }) => ({ name: name ?? email, email })), ...details.guests.filter((one) => !left.includes(one)).map((one) => ({ ...one, gone: true as const }))],
    wrong: !title.trim() ? "Add a title." : !Number.isFinite(start) || !Number.isFinite(end) ? "Choose a date and time." : end < start || (all_day && end === start) ? "It ends before it starts."
      : chosen?.until && chosen.until < on ? "It stops repeating before it starts." : undefined,
  }
}

/** A new start keeps the event as long as it was, and a repeat he chose goes with it. */
export function startAt(words: EventWords, plan: EventPlan, from: [string, string]): EventWords {
  const was = timesOf(plan), now = timesOf({ ...plan, from })
  const next = { ...words, from, ...(Number.isFinite(was.end) && Number.isFinite(now.start) && { to: fieldsOf(now.start, now.start + was.end - was.start, plan.all_day).to }) }
  if (plan.all_day && Number.isFinite(now.start) && Number.isFinite(was.start)) next.to = [addDays(from[0], Math.round((Date.parse(plan.to[0]) - Date.parse(plan.from[0])) / 86_400_000)), plan.to[1]]
  return words.repeat && from[0] ? { ...next, repeat: follow(words.repeat, plan.from[0], from[0]) } : next
}

/** Names as a sentence, with the address of anyone who shares a name with another. */
export function namesOf(people: { name: string; email?: string }[], most = 6) {
  const said = people.map((one) => one.email && one.email !== one.name && people.filter((other) => other.name === one.name).length > 1 ? `${one.name} (${one.email})` : one.name)
  const shown = said.length > most ? [...said.slice(0, most - 1), `${said.length - most + 1} more`] : said
  return shown.length < 2 ? shown.join("") : `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}`
}
