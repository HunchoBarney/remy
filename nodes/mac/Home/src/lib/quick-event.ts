import { parse, type ParsedComponents } from "chrono-node"
import { addWeeks, isSameDay, startOfDay } from "date-fns"

export function repeatedHour(time: number) {
  const offset = new Date(time).getTimezoneOffset()
  return [-1, 1].some(direction => {
    const other = new Date(time + direction * 86_400_000).getTimezoneOffset()
    return other !== offset && new Date(time + (other - offset) * 60_000).getTimezoneOffset() === other
  })
}

function localTime(part: ParsedComponents) {
  if (!part.isCertain("hour") || part.isCertain("timezoneOffset")) return
  const date = part.date()
  if (date.getHours() === part.get("hour")) return date
}

export function parseQuickEvent(text: string, now: number): { title: string; start: number; end: number } | undefined {
  const reference = startOfDay(now)
  if (!Number.isFinite(reference.getTime())) return
  const [event, duration] = parse(text, reference, { forwardDate: true })
  if (!event || (!event.start.isCertain("day") && !event.start.isCertain("weekday"))) return
  const title = text.slice(0, event.index).trim().replace(/\bfrom$/i, "").trim()
  if (!/[\p{L}\p{N}]/u.test(title) || /\bevery(?: other)?$/i.test(title) || /\blast\b/i.test(event.text)) return

  const suffix = text.slice(event.index + event.text.length).trim()
  if (suffix !== (duration?.text ?? "")) return
  if (duration && (event.end || !/^for\b/i.test(suffix) || !duration.start.isCertain("hour"))) return

  const from = localTime(event.start)
  const to = event.end && localTime(event.end)
  if (!from || (event.end && !to)) return
  if (to && !event.end?.isCertain("day") && !event.end?.isCertain("weekday")) {
    to.setFullYear(from.getFullYear(), from.getMonth(), from.getDate())
    if (to <= from) to.setDate(to.getDate() + 1)
  }
  const multiDay = to && !isSameDay(from, to)
  if (multiDay && !/\b(?:to|until|through)\s+[a-z]/i.test(event.text)) return
  const bare = !event.start.isCertain("meridiem") && (multiDay || !event.end?.isCertain("meridiem"))
  if (bare && from.getHours() > 0 && from.getHours() < 8 && !/\b(?:0\d:|morning\b)/i.test(event.text)) {
    from.setHours(from.getHours() + 12)
    if (to && !multiDay && to.getHours() < 12) to.setHours(to.getHours() + 12)
  }

  const nextWeek = from.getTime() <= now && !event.start.isCertain("day") && !/\bthis\b/i.test(event.text)
  const timestamp = (date: Date) => (nextWeek ? addWeeks(date, 1) : date).getTime()
  const start = timestamp(from)
  const fixed = { instant: new Date(0), timezone: 0 }
  const length = duration ? (parse(duration.text, fixed)[0]?.date().getTime() ?? NaN) : 1_800_000
  const end = to ? timestamp(to) : start + length
  if (!(start > now && end > start)) return
  return { title, start, end }
}
