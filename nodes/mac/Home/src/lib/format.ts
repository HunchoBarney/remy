import { startOfDay } from "date-fns"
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

export function taskDeadline(ms: number | undefined, allDay: boolean | undefined, now: number) {
  if (ms === undefined) return undefined
  const day = dayLabel(ms, now)
  const time = allDay ? "" : `, ${clock(ms)}`
  const overdue = ms < (allDay ? startOfDay(now).getTime() : now)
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
