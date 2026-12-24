import { parse } from "chrono-node"
import { addDays, addWeeks, startOfDay } from "date-fns"
import { dueAt, isoDay } from "./format"

/** The day a line ends with, read as Calendar reads an event's, and the time when it has one. `title` is the line without them. */
export function readWhen(text: string, now: number): { title: string; start: number; timed: boolean } | undefined {
  const line = text.trim().replace(/[.!]+$/, "")
  const [when, another] = parse(line, startOfDay(now), { forwardDate: true })
  if (!when || another || when.end || when.index + when.text.length !== line.length) return
  if (!when.start.isCertain("day") && !when.start.isCertain("weekday")) return
  if (when.start.isCertain("timezoneOffset") || /\blast\b/i.test(when.text) || /^(?:sun|sat|wed)$|\bweek(?:end)?$/.test(when.text)) return
  const before = line.slice(0, when.index)
  // “Buy plywood 3/4” is a size, and Black Friday a name.
  if ((/^\d{1,2}\/\d{1,2}$/.test(when.text) && !/\b(?:by|due|on)\s+$/i.test(before)) || (/^(?:mon|tues|wednes|thurs|fri|satur|sun)day\b/i.test(when.text) && /\b(?:ash|black|cyber|easter|fat|freaky|good|palm|ruby|shrove|super)\s+$/i.test(before))) return
  const title = before.replace(/[\s,:–—-]+$/, "").replace(/\s+(?:due(?: by| on)?|by|on|at)$/i, "")
  // “Move lunch to Friday” or “every Friday” says more than when it is due.
  if (!/[\p{L}\p{N}]/u.test(title) || /\b(?:about|after|and|before|between|every(?: other)?|for|from|in|next|of|or|since|than|the|this|through|till?|to|until|with)$/i.test(title)) return

  // A day with no year that has just gone by reads as next year's, which he is unlikely to mean.
  if (!when.start.isCertain("year") && when.start.date() > addDays(now, 300)) return

  // “By midnight Friday” is until Friday ends.
  const day = when.start.date(), timed = when.start.isCertain("hour") && !/\bmidnight\b/i.test(when.text)
  if (!timed) {
    // “Tonight” is more than a day, so the title keeps it.
    const part = /\b(?:tonight|morning|noon|afternoon|evening|night)\b/i.test(when.text)
    const start = startOfDay(day).getTime()
    return start < startOfDay(now).getTime() ? undefined : { title: part ? text.trim() : title, start, timed }
  }
  if (day.getHours() !== when.start.get("hour")) return
  if (!when.start.isCertain("meridiem") && day.getHours() > 0 && day.getHours() < 8 && !/\b(?:0\d:|morning\b)/i.test(when.text)) day.setHours(day.getHours() + 12)
  const start = (day.getTime() <= now && !when.start.isCertain("day") && !/\bthis\b/i.test(when.text) ? addWeeks(day, 1) : day).getTime()
  return start > now ? { title, start, timed } : undefined
}

/** A new to-do from what he typed, due when its line ends with a day. */
export function quickTodo(text: string, now: number): { title: string; due?: number } {
  const when = readWhen(text, now)
  return when ? { title: when.title, due: when.timed ? when.start : dueAt(isoDay(new Date(when.start)), "") } : { title: text }
}
