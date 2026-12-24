import { addDays, differenceInCalendarDays, format, startOfDay } from "date-fns"
import type { NewEvent } from "@/bridge/types"
import type { MailEventDraft } from "@/lib/mail"
import { dayOf, type EventWords, startsOn } from "@/lib/event-edit"
import { type QuickLine, readQuickEvent, repeatedHour } from "@/lib/quick-event"

/** What he chose himself in the New event window, over what his line says. */
export interface WhenWords { date?: string; time?: string; flipped?: boolean; whole?: boolean; days?: number; duration?: number; where?: string }

const listed = new Intl.ListFormat("en-US")
const clockAt = (minutes: number) => format(new Date(2000, 0, 1, 0, minutes), "HH:mm")

/** An event he drew, or one Remy read in a message, with the end it goes without. */
export function seedOf(event?: NewEvent | MailEventDraft) {
  if (event?.start === undefined) return undefined
  const { start, end } = event
  return { ...event, start, end: end !== undefined && end > start ? end : event.all_day ? addDays(start, 1).getTime() : start + 3_600_000 }
}

/** His line as read. What was drawn or read for him keeps its time unless the words he types name another. */
export function lineOf(text: string, given: string, seed: ReturnType<typeof seedOf>, now: number): QuickLine {
  const typed = readQuickEvent(text, now)
  if (!seed || (text !== given && !typed.missing.length)) return typed
  const { title, start, end, all_day } = seed, at = new Date(start)
  return { title: text === given ? title : text.trim(), day: startOfDay(start).getTime(), time: at.getHours() * 60 + at.getMinutes(), start, end, ...(all_day && { all_day: true }), missing: [] }
}

/** When the event is: his line, with whatever he chose himself in its place. */
export function whenOf(read: QuickLine, words: WhenWords & Pick<EventWords, "repeat">) {
  const allDay = words.whole ?? read.all_day ?? false
  const noEnd = read.missing.includes("end")
  const asked = words.date ?? (read.day === undefined ? "" : dayOf(read.day))
  // It starts on the first day its repeat falls on, which the window shows before he adds it
  const { day, repeat } = words.repeat && asked ? startsOn(words.repeat, asked) : { day: asked, repeat: words.repeat ?? null }
  const heard = read.time === undefined || read.all_day ? "" : clockAt(read.either && words.flipped ? (read.time + 720) % 1440 : read.time)
  const hour = allDay ? "00:00" : words.time ?? heard
  const start = new Date(`${day}T${hour}`).getTime()
  const lasts = read.start !== undefined && read.end !== undefined ? read.end - read.start : undefined
  const said = lasts && !read.all_day ? lasts / 60_000 : undefined
  const minutes = words.duration ?? (noEnd ? undefined : said ?? 30)
  /** How many days after its first an all-day event ends. */
  const further = words.days ?? (noEnd ? undefined : lasts ? differenceInCalendarDays(read.end! - 1, read.start!) : 0)
  // A whole day ends on the midnight after it
  const end = !Number.isFinite(start) ? NaN : allDay ? startOfDay(addDays(start, (further ?? NaN) + 1)).getTime() : start + (minutes ?? NaN) * 60_000
  const asks = [
    !day && "the day", !allDay && !hour && "a start time", (allDay ? further : minutes) === undefined && (allDay ? "the last day" : "how long it is"),
    read.missing.includes("repeat") && !repeat && "how often it repeats",
  ].filter((one) => one !== false)
  return { flipped: words.flipped, allDay, day, repeat, hour, start, end, said, minutes, further, asks, either: !allDay && words.time === undefined && read.either ? clockAt((read.time! + (words.flipped ? 0 : 720)) % 1440) : undefined }
}
export type When = ReturnType<typeof whenOf>

/** The days it is on, and the time it starts when it has one. */
export const sayWhen = ({ allDay, start, end }: When) =>
  !allDay ? format(start, "EEE, MMM d · h:mm a") : [...new Set([start, end - 1].map((at) => format(at, "EEE, MMM d")))].join(" – ")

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
