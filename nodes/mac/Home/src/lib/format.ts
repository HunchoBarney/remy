import { clock as currentTime } from "./clock"
const time = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" })
const day = new Intl.DateTimeFormat("en-US", { weekday: "long", month: "long", day: "numeric" })
const short = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" })

export const clock = (ms: number) => time.format(ms)
export const longDay = (ms: number) => day.format(ms)

export function dayLabel(ms: number, now = currentTime()) {
  const a = new Date(ms)
  const b = new Date(now)
  const diff = Math.round((new Date(b.getFullYear(), b.getMonth(), b.getDate()).getTime() - new Date(a.getFullYear(), a.getMonth(), a.getDate()).getTime()) / 86_400_000)
  if (diff === 0) return "Today"
  if (diff === 1) return "Yesterday"
  if (diff === -1) return "Tomorrow"
  return short.format(ms)
}

/** A time with its day when it isn't today: "12:07 AM" or "Tomorrow 12:07 AM". */
export function whenOf(ms: number, now = currentTime()) {
  const day = dayLabel(ms, now)
  return day === "Today" ? clock(ms) : day === "Tomorrow" ? `Tomorrow ${clock(ms)}` : `${day} ${clock(ms)}`
}

/** Whether what came next is far enough from what came before it to say when: another day, or an hour later. */
export const apart = (before: number, next: number) => next - before >= 3_600_000 || new Date(before).toDateString() !== new Date(next).toDateString()

/** The same inside a phrase: "at 12:07 AM" or "tomorrow at 12:07 AM". */
export function atTime(ms: number, now = currentTime()) {
  const day = dayLabel(ms, now)
  return day === "Today" ? `at ${clock(ms)}` : day === "Tomorrow" ? `tomorrow at ${clock(ms)}` : `on ${day} at ${clock(ms)}`
}

/** A start and end, naming the day once when both are on it. */
export function whenRange(start: number, end: number, now = currentTime()) {
  return dayLabel(start, now) === dayLabel(end, now) ? `${whenOf(start, now)} – ${clock(end)}` : `${whenOf(start, now)} – ${whenOf(end, now)}`
}

/** When to leave, with "tomorrow" only when it falls after midnight. */
export function leaveTime(ms: number, now = currentTime()) {
  return dayLabel(ms, now) === "Tomorrow" ? `tomorrow at ${clock(ms)}` : clock(ms)
}

export const isoDay = (day: Date) => [day.getFullYear(), day.getMonth() + 1, day.getDate()].map((n) => String(n).padStart(2, "0")).join("-")
/** A to-do's due from the date and time fields. With no time it is the last second of its day, as the brain keeps a Linear due day. */
export const dueAt = (date: string, time: string) => new Date(`${date}T${time || "23:59:59"}`).getTime()
export const hasTime = (due: number) => !new Date(due).toTimeString().startsWith("23:59:59")

export function taskDeadline(ms: number | undefined, allDay: boolean | undefined, now: number) {
  if (ms === undefined) return undefined
  const day = dayLabel(ms, now)
  const time = allDay ? "" : `, ${clock(ms)}`
  const overdue = ms < (allDay ? new Date(now).setHours(0, 0, 0, 0) : now)
  const said = day === "Yesterday" || day === "Today" || day === "Tomorrow" ? day.toLowerCase() : day
  return { label: day + time, overdue, context: `${overdue ? "it was due" : "due"} ${said}${time}` }
}

export function until(ms: number, now = currentTime()) {
  const minutes = Math.round((ms - now) / 60_000)
  if (minutes <= 0) return "now"
  if (minutes < 60) return `in ${minutes} min`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest ? `in ${hours} h ${rest} min` : `in ${hours} h`
}

export function ago(ms: number, now = currentTime()) {
  const minutes = Math.round((now - ms) / 60_000)
  if (minutes < 1) return "just now"
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours} h ago`
  const days = Math.round(hours / 24)
  return days === 1 ? "yesterday" : `${days} days ago`
}

export function countdown(ms: number, now = currentTime()) {
  const seconds = Math.max(0, Math.round((ms - now) / 1000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`
}

export function greeting(now = currentTime()) {
  const hour = new Date(now).getHours()
  if (hour < 5) return "Good evening"
  if (hour < 12) return "Good morning"
  if (hour < 18) return "Good afternoon"
  return "Good evening"
}

export const months = Array.from({ length: 12 }, (_, i) => new Date(2000, i, 1).toLocaleDateString("en-US", { month: "long" }))
/** A kept birthday, "1990-04-02" or "--04-02" without its year, in words. */
export function sayBirthday(birthday = "") {
  const [, year, month, day] = /^(\d{4}|-)-(\d\d)-(\d\d)$/.exec(birthday) ?? []
  return month ? months[Number(month) - 1] + " " + Number(day) + (year === "-" ? "" : ", " + year) : ""
}
