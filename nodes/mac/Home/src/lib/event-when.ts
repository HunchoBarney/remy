import { addDays, differenceInCalendarDays, format, startOfDay } from "date-fns"
import type { NewEvent } from "@/bridge/types"
import type { MailEventDraft } from "@/lib/mail"
import { dayOf, type EventWords, startsOn } from "@/lib/event-edit"
import { type Missing, type QuickLine, readQuickEvent, repeatedHour } from "@/lib/quick-event"
import { daysLabel } from "@/lib/whole-days"

/** What he chose himself in the New event window, over what his line says. */
export interface WhenWords { date?: string; time?: string; flipped?: number; once?: string; whole?: boolean; days?: number; duration?: number; where?: string }

const listed = new Intl.ListFormat("en-US")
const clockAt = (minutes: number) => format(new Date(2000, 0, 1, 0, minutes), "HH:mm")

/** An event he drew, or one Remy read in a message, with the end it goes without. */
export function seedOf(event?: NewEvent | MailEventDraft) {
  if (event?.start === undefined) return undefined
  const { start, end } = event
  return { ...event, start, end: end !== undefined && end > start ? end : event.all_day ? addDays(start, 1).getTime() : start + 3_600_000 }
}

/** A date he says without its year stays in the year of the event Remy read. */
function inYear(day: number, text: string, from: Date) {
  const date = new Date(day), year = from.getFullYear()
  const dated = [format(date, "MMM"), format(date, "M/d")].some((said) => text.toLowerCase().includes(said.toLowerCase()))
  return dated && !/\b\d{4}\b/.test(text) && year > date.getFullYear() ? new Date(year, date.getMonth(), date.getDate()).getTime() : day
}

/** His line as read. What was drawn or read for him fills in only what his words leave out. */
export function lineOf(text: string, given: string, seed: ReturnType<typeof seedOf>, now: number, drawn = false): QuickLine {
  const typed = readQuickEvent(text, now)
  if (!seed) return typed
  const at = new Date(seed.start)
  const slot: Pick<QuickLine, "day" | "time" | "minutes" | "all_day" | "days"> = {
    day: startOfDay(at).getTime(),
    ...(seed.all_day ? { all_day: true, days: differenceInCalendarDays(seed.end - 1, at) + 1 } : { time: at.getHours() * 60 + at.getMinutes(), minutes: (seed.end - seed.start) / 60_000 }),
  }
  if (text === given) return { title: seed.title, ...slot, missing: [], unsure: [] }
  // He chose the slot he drew, so words that can't be read there stay in the title
  const open = (one: Missing) => typed.missing.includes(one) && (drawn || !typed.unsure.includes(one))
  const { all_day, days, time, minutes, start: _start, end: _end, ...said } = typed
  // A box he drew in the all-day row stays there, with any hour he types kept for when he turns All day off
  const whole = all_day || ((drawn || open("time")) && slot.all_day)
  const ended = !typed.missing.includes("end") || open("end")
  const read: Omit<QuickLine, "missing"> = {
    ...said,
    ...(drawn && typed.unsure.some((one) => one === "day" || one === "time" || one === "end") && { title: text.trim() }),
    day: open("day") ? slot.day : typed.day && inYear(typed.day, text, at),
    ...(whole ? { all_day: true as const, days: days ?? (ended ? slot.days : undefined), ...(time !== undefined && { time, ...(minutes && { minutes }) }) } : { time: open("time") ? slot.time : time, minutes: minutes ?? (ended ? slot.minutes : undefined) }),
  }
  const filled = { day: read.day, time: whole || read.time, end: whole ? read.days : read.minutes }
  return { ...read, missing: typed.missing.filter((one) => one === "title" || one === "repeat" || filled[one] === undefined) }
}

/** When the event is: his line, with whatever he chose himself in its place. */
export function whenOf(read: QuickLine, words: WhenWords & Pick<EventWords, "repeat">) {
  const allDay = words.whole ?? read.all_day ?? false
  const noEnd = read.missing.includes("end")
  const asked = words.date ?? (read.day === undefined ? "" : dayOf(read.day))
  // It starts on the first day its repeat falls on, which the window shows before he adds it
  const { day, repeat } = words.repeat && asked ? startsOn(words.repeat, asked) : { day: asked, repeat: words.repeat ?? null }
  // The other half of the day holds only for the hour he chose it for
  const other = read.either && read.time !== undefined ? (read.time + 720) % 1440 : undefined
  const flipped = other !== undefined && words.flipped === other
  const hour = allDay ? "00:00" : words.time ?? (read.time === undefined ? "" : clockAt(flipped ? other : read.time))
  const start = new Date(`${day}T${hour}`).getTime()
  const minutes = words.duration ?? read.minutes ?? (noEnd ? undefined : 30)
  /** How many days after its first an all-day event ends. */
  const further = words.days ?? (read.days !== undefined ? read.days - 1 : noEnd ? undefined : 0)
  // A whole day ends on the midnight after it
  const end = !Number.isFinite(start) ? NaN : allDay ? startOfDay(addDays(start, (further ?? NaN) + 1)).getTime() : start + (minutes ?? NaN) * 60_000
  const slot = `${read.day} ${read.time}`
  const asks = [
    !day && "the day", !allDay && !hour && "a start time", (allDay ? further : minutes) === undefined && (allDay ? "the last day" : "how long it is"),
  ].filter((one) => one !== false)
  return {
    allDay, day, repeat, hour, start, end, said: read.minutes, minutes, further, asks,
    /** His line speaks of repeating, and he hasn't said how often. "Just once" holds for the day and hour he chose it for. */
    often: read.missing.includes("repeat") && !repeat && words.once !== slot ? slot : undefined,
    /** The same hour in the other half of the day, in minutes, when his line could mean either. */
    either: !allDay && words.time === undefined && other !== undefined ? flipped ? read.time : other : undefined,
  }
}
export type When = ReturnType<typeof whenOf>

/** The days it is on, and the time it starts when it has one. */
export const sayWhen = ({ allDay, start, end }: When) =>
  !allDay ? format(start, "EEE, MMM d · h:mm a") : daysLabel(start, end, start, (at) => format(at, "EEE, MMM d"))

/** As much of the event as is known, before anything is asked for. */
export function sayKnown(title: string, when: When) {
  const { allDay, day, hour, start, end } = when
  const ends = () => ` – ${format(end, day === dayOf(end) ? "h:mm a" : "EEE, MMM d · h:mm a")}`
  const some = () => [day && format(new Date(`${day}T00:00`), "EEE, MMM d"), hour && !allDay && format(new Date(`2000-01-01T${hour}`), "h:mm a")].filter(Boolean).join(" · ")
  return [title, end > start ? sayWhen(when) + (allDay ? "" : ends()) : some(), allDay && "All day"].filter(Boolean).join(" · ")
}

/** What still stops the event from being added, in words, or nothing. */
export function whenAsks({ allDay, day, hour, start, end, asks }: When, title: string, now: number, drawnAt?: number) {
  if (title.length > 200) return "Shorten the title to 200 characters."
  if (!title) return "Add a title."
  if (asks.length) return `Choose ${listed.format(asks)}.`
  if (allDay && end <= start) return "It ends before it starts."
  if (!Number.isFinite(start) || (!allDay && format(start, "yyyy-MM-dd'T'HH:mm") !== `${day}T${hour}`) || !notPast(start, allDay, now, drawnAt)) return "Choose a future date and time."
  if (!allDay && (repeatedHour(start) || repeatedHour(end) || new Date(start).getTimezoneOffset() < new Date(end).getTimezoneOffset())) return "Choose a time outside the repeated hour."
}

/** A time he drew himself may be in the past, as on the grid. */
export const notPast = (start: number, allDay: boolean, now: number, drawnAt?: number) =>
  start === drawnAt || (allDay ? start >= startOfDay(now).getTime() : start > now)
