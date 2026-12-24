import { type ParsedComponents, type ParsedResult, parse } from "chrono-node"
import { addDays, addWeeks, differenceInCalendarDays, startOfDay } from "date-fns"

export function repeatedHour(time: number) {
  const offset = new Date(time).getTimezoneOffset()
  return [-1, 1].some(direction => {
    const other = new Date(time + direction * 86_400_000).getTimezoneOffset()
    return other !== offset && new Date(time + (other - offset) * 60_000).getTimezoneOffset() === other
  })
}

/** What a line leaves out, or says in a way that could mean two things. */
export type Missing = "title" | "day" | "time" | "end" | "repeat"
export interface QuickLine {
  title: string
  /** The midnight its first day starts on. */
  day?: number
  /** Minutes into that day. */
  time?: number
  start?: number; end?: number; all_day?: true; place?: string
  /** The hour could be morning or evening, and nothing in the line says which. */
  either?: true
  missing: Missing[]
}

const WEEKDAY = "(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?"
const MONTH = "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\b\\.?"
const NEAR = `(?:${WEEKDAY}|today|tonight|tomorrow)`
const DAY = `\\b(?:${NEAR}|${MONTH} \\d{1,2}(?:st|nd|rd|th)?|\\d{1,2}(?:st|nd|rd|th)? ${MONTH}|\\d{1,2}/\\d{1,2}|\\d{4}-\\d\\d-\\d\\d)\\b`
const CLOCK = "\\d{1,2}(?::\\d\\d)?"
const COUNT: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, "half an": 0.5, "half a": 0.5 }
const AMOUNT = "(half an?|an?|one|two|three|four|five|six|\\d+(?:\\.\\d+)?)"
const re = (source: string, flags = "i") => new RegExp(source, flags)

const LENGTH = re(`\\bfor ${AMOUNT}[ -]?(hours?|hrs?|h|minutes?|mins?|m|days?|nights?|weeks?)\\b(?:(?: and)? (a half|\\d+)(?: ?(?:minutes?|mins?|m)\\b)?)?`)
const SOON = re(`\\bin ${AMOUNT}[ -]?(hours?|hrs?|h|minutes?|mins?)\\b`)
const VAGUE = /\b(?:weekend|(?:this|next|coming) (?:week|month|year))\b/i
const PASSED = /\b(?:yesterday|last|ago)\b/i
/** Numbers that belong to a title: "1:1 with Sam", "24 hour vet", "30 min call". */
const NOT_WHEN = /\b(?:1[:-]1|24\/7|(?<!\bin )\d+(?:\.\d+)?[ -]?(?:hours?|hrs?|h|minutes?|mins?|days?|weeks?))\b(?! (?:from|after|before)\b)/gi
const ADDRESS = "\\d{1,5} (?:[A-Z0-9][\\w’'.]* ){1,3}(?:St|Street|Ave|Avenue|Rd|Road|Blvd|Boulevard|Dr|Drive|Ln|Lane|Way|Plaza|Pl|Place|Ct|Court)\\b"
/** "Movie night" and "Morning run" are titles; "Friday night" and "this morning" are times. */
const PART_OF_DAY = re(`(?<!(?:${NEAR}|this|the|at|\\d(?:st|nd|rd|th)?),? )\\b(?:morning|afternoon|evening|night)\\b`, "gi")
/** Several days that also have a time, which could be each day's or the first's: "Jan 5-7 at 9am". */
const DAYS_AND_TIME = re(`\\b${MONTH} \\d{1,2}(?:st|nd|rd|th)? ?(?:[-–—]|to|through) ?\\d{1,2}(?:st|nd|rd|th)?\\b(?![:.]\\d| ?[ap]m)`)
/** Something meant as a time that couldn't be read as one: "25:99", "6ish". */
const ODD_TIME = /(?:\bat )?\b\d{1,2}(?::\d\d|(?::\d\d)? ?[ap]m|ish| o[’']clock)\b/i
const EVENING = /\b(?:dinner|supper|drinks|cocktails|happy hour|movie|party|concert|gig|evening|night)\b/i
const MORNING = /\b(?:breakfast|brunch|sunrise|morning)\b/i
/** What covers whole days unless a time is given. */
const WHOLE = /\b(?:birthday|anniversary|vacation|holiday|day off|pto|out of office)$/i

/** Rewrites ways of saying a day or time that chrono misreads or skips. */
function tidy(line: string, today: Date) {
  return line.replace(/\s+/g, " ").trim()
    .replace(/(\d) ?([ap])\b(?![.’'])/gi, "$1$2m").replace(/(\d) ?([ap])\.m\.?/gi, "$1$2m")
    .replace(/@ ?(?=\d{1,2}(?::\d\d| ?[ap]m|$))/gi, "at ")
    .replace(/(?:\b|')till?\b/gi, "until")
    .replace(/\b(to|until|[-–—]) ?midnight\b/gi, "$1 12am").replace(/\bnoon(?= ?(?:to|until|[-–—]) ?\d)/gi, "12pm")
    .replace(re(`\\b(${CLOCK}) (?:in the (morning|afternoon|evening)|at (night))\\b`, "gi"), (_, clock: string, part?: string) => `${clock}${part?.toLowerCase() === "morning" ? "am" : "pm"}`)
    .replace(/\b(?:the )?day after tomorrow\b/gi, "in 2 days")
    .replace(re(`(?:\\b(${WEEKDAY}),? )?\\bthe (\\d{1,2})(?:st|nd|rd|th)\\b(?=$|,| (?:at|from|until|to|all|for|\\d))`, "gi"), (said, weekday: string | undefined, day: string) => {
      const months = [0, 1, 2].map(more => new Date(today.getFullYear(), today.getMonth() + more, +day))
      const next = months.find(date => date.getDate() === +day && date >= today)
      return next ? `${weekday ? `${weekday}, ` : ""}${next.toLocaleDateString("en-US", { month: "long", day: "numeric" })}` : said
    })
    .replace(re(`(\\b${NEAR},?(?: at)?) ([01]\\d|2[0-3])([0-5]\\d)(?![\\d:]| ?[ap]m)`, "gi"), "$1 $2:$3")
    .replace(re(`(${DAY},?(?: at)?) (\\d{1,2})h([0-5]\\d)?\\b`, "gi"), (_, day: string, hour: string, minute = "00") => `${day} ${hour}:${minute}`)
    .replace(re(`\\bbetween (${CLOCK}(?: ?[ap]m)?) and (?=\\d)`, "gi"), "from $1 to ")
    .replace(re(`(${DAY},?) [-–—] (?=${CLOCK} ?[ap]m|\\d{1,2}:\\d\\d)`, "gi"), "$1 ")
    .replace(re(`(${DAY},?) (${CLOCK}) ?(?:[-–—]|to|until) ?(?=${CLOCK}(?![\\d/]))`, "gi"), "$1 from $2 to ")
    .replace(re(`(\\b${NEAR}) ([1-9]|1[0-2])(?=$| (?:at|with|for|in)\\b)`, "gi"), "$1 at $2")
}

/** A length said as "for 2 hours", in minutes or in whole days. */
function lengthOf([, amount, unit, rest]: RegExpExecArray) {
  const count = COUNT[amount.toLowerCase()] ?? Number(amount)
  if (/^[dwn]/i.test(unit)) return { days: /^w/i.test(unit) ? count * 7 : /^n/i.test(unit) ? count + 1 : count }
  if (/^m/i.test(unit)) return { minutes: count }
  return { minutes: count * 60 + (rest === "a half" ? 30 : Number(rest ?? 0)) }
}

const hasDay = ({ start, text }: ParsedResult) => (start.isCertain("day") || start.isCertain("weekday")) && !VAGUE.test(text)
const minutesOf = (part: ParsedComponents) => part.get("hour")! * 60 + (part.get("minute") ?? 0)
/** Whether the words themselves say morning or evening: "7pm", "19:00", "07:00", "noon". */
const settled = (part: ParsedComponents, words: string) => {
  const hour = part.get("hour")!
  return part.isCertain("meridiem") || /\b(?:0\d:|noon\b|morning\b)/i.test(words) || (hour > 12 && /\b(?:afternoon|evening|night|tonight)\b/i.test(words)) ||
    ((hour > 12 || hour === 0) && re(`(?:^|\\D)${hour}(?!\\d)`).test(words.replace(re(DAY, "gi"), " ")))
}
/** That many minutes into a day, or nothing when the clocks skip over it. */
function at(day: Date, minutes: number) {
  const date = new Date(day.getFullYear(), day.getMonth(), day.getDate(), 0, minutes)
  return date.getHours() * 60 + date.getMinutes() === minutes % 1440 ? date : undefined
}

/** Everything a line says about an event, and what it leaves out. Nothing unclear is settled by a guess. */
export function readQuickEvent(line: string, now: number): QuickLine {
  const today = startOfDay(now)
  const missing = new Set<Missing>()
  if (!Number.isFinite(today.getTime())) return { title: line.trim(), missing: ["day", "time"] }
  let text = tidy(line, today)
  const take = (pattern: RegExp) => {
    const found = pattern.exec(text)
    if (found) text = `${text.slice(0, found.index)} ${text.slice(found.index + found[0].length)}`
    return found
  }
  const whole = !!take(/\b(?:all|whole|full)[ -]day\b/i)
  const lasting = take(LENGTH)
  const length = lasting ? lengthOf(lasting) : undefined
  if (take(re(`\\b(?:every|each)(?: other| second)?(?: (?:day|week|month|year|weekday|morning|evening|night)\\b| (?=${WEEKDAY}s?\\b))`))) missing.add("repeat")
  if (take(/\b(?:on )?weekdays\b/i)) missing.add("repeat")
  text = text.replace(re(`\\b(${WEEKDAY.replace("(?:day)?", "day")})s\\b`, "gi"), (_, day: string) => { missing.add("repeat"); return day })
  // A day no month has, such as February 30
  const never = re(`\\b(${MONTH}) (\\d{1,2})(?:st|nd|rd|th)?\\b(?!:)`).exec(text)
  if (never && new Date(`${never[1]} 1 2028`).getMonth() !== new Date(`${never[1]} ${never[2]} 2028`).getMonth()) { take(re(never[0])); missing.add("day") }
  const soon = take(SOON)

  const hide = (words: string) => "_".repeat(words.length)
  const readable = text.replace(NOT_WHEN, hide).replace(re(ADDRESS, "g"), hide).replace(PART_OF_DAY, hide)
  let found = parse(readable, today, { forwardDate: true }).filter(one => hasDay(one) || VAGUE.test(one.text) || one.start.isCertain("hour"))
  // "Friday report due Monday 3pm": the first day is part of the title
  if (found.length === 2 && found[0].index === 0 && hasDay(found[0]) && !found[0].start.isCertain("hour") && hasDay(found[1]) && found[1].start.isCertain("hour")) found = found.slice(1)
  const days = found.filter(hasDay), times = found.filter(one => one.start.isCertain("hour"))
  const when = days[0], clock = times[0]

  const pieces: string[] = []
  let from = 0
  for (const one of found) { pieces.push(text.slice(from, one.index)); from = one.index + one.text.length }
  pieces.push(text.slice(from))
  const odd = pieces.some(piece => ODD_TIME.test(piece.replace(NOT_WHEN, "")))
  const said = pieces.map(piece => piece.replace(NOT_WHEN, words => words.replace(":", "\u0000")).replace(ODD_TIME, " ").replaceAll("\u0000", ":")
    .replace(/^[\s,;.–—-]+/, "").replace(/(?:[\s,;–—@-]|\b(?:from|on|at|by|or|and|until|to)(?=[\s,;–—@-]*$))+$/i, "").trim())
  const last = found.length > 0 ? said.at(-1)! : ""
  const other = /^(?:or|and|to|until)\b/i.test(last) && /\d/.test(last)
  const placed = other ? null : /^(?:(?:at|@) ?|in (?=(?:the|room|studio|building|suite|hall)\b))(.+?)(?= (?:with|for)\b|$)/i.exec(last)
  const address = placed ? null : re(`^${ADDRESS}.*$`, "").exec(last)
  const place = placed?.[1].trim() ?? address?.[0]
  if (found.length > 0) said[said.length - 1] = other || address ? "" : last.slice(placed?.[0].length ?? 0).trim()
  const joined = said.filter(Boolean).join(" ").replace(/\s+/g, " ")
  const title = said[0] ? joined : joined.charAt(0).toUpperCase() + joined.slice(1)
  if (!/[\p{L}\p{N}]/u.test(title)) missing.add("title")
  const answer = (rest: Omit<QuickLine, "title" | "missing">): QuickLine => ({ title, ...(place && { place }), ...rest, missing: [...missing] })

  if (soon) {
    const start = Math.floor(now / 60_000) * 60_000 + Math.round((lengthOf(soon).minutes ?? 0) * 60_000)
    if (found.length || whole || length?.days) { missing.add("time"); return answer({}) }
    const day = startOfDay(start)
    return answer({ day: day.getTime(), time: new Date(start).getHours() * 60 + new Date(start).getMinutes(), start, end: start + (length?.minutes ?? 30) * 60_000 })
  }

  let day: Date | undefined
  if (days.length === 1 && !found.some(one => VAGUE.test(one.text)) && !/\b(?:weeks?|days?|fortnight) (?:from|after|before) *$/i.test(text.slice(0, when.index))) {
    day = startOfDay(when.start.date())
    const wrongWeekday = when.start.isCertain("weekday") && when.start.isCertain("day") && day.getDay() !== when.start.get("weekday")
    // With no year said, a day just gone would quietly land almost a year away
    const justGone = !when.start.isCertain("year") && when.start.isCertain("month") && differenceInCalendarDays(day, today) > 335 && !WHOLE.test(title)
    if (day < today || PASSED.test(when.text) || wrongWeekday || justGone) day = undefined
  }
  if (!day) missing.add("day")

  const range = when?.end && !when.start.isCertain("hour") ? when.end : undefined
  if (!times.length && !odd && !other && day && (whole || range || length?.days || (WHOLE.test(title) && !length))) {
    let until = range ? startOfDay(range.date()) : addDays(day, (length?.days ?? 1) - 1)
    if (range && !range.isCertain("day") && until < day) until = addWeeks(until, 1)
    if (until < day || differenceInCalendarDays(until, day) > 180 || (range && length) || !Number.isInteger(length?.days ?? 1)) { missing.add("end"); return answer({ day: day.getTime(), all_day: true }) }
    return answer({ day: day.getTime(), start: day.getTime(), end: addDays(until, 1).getTime(), all_day: true })
  }

  const words = clock?.text ?? ""
  const split = clock?.end ? /^(.*)(?:[-–—]|\b(?:to|until|through)\b)(.*)$/i.exec(words) : null
  const [startWords, endWords] = split ? [split[1], split[2]] : [words, ""]
  const unclear = times.length !== 1 || odd || other || whole || range || DAYS_AND_TIME.test(text) || clock.start.isCertain("timezoneOffset") || clock.end?.isCertain("timezoneOffset") ||
    /\bmidnight\b/i.test(startWords)
  if (unclear) { missing.add("time"); return answer({ ...(day && { day: day.getTime() }) }) }

  /** An hour said without am or pm, as this title would mean it. */
  const usual = (minutes: number) => {
    const hour = Math.floor(minutes / 60)
    if (hour === 12) return minutes
    if (MORNING.test(title) && hour > 4) return minutes
    return hour < 8 || EVENING.test(title) ? minutes + 720 : minutes
  }
  const startSettled = settled(clock.start, startWords)
  let time = minutesOf(clock.start)
  let either = false
  const endPart = clock.end, otherDay = re(DAY).test(endWords)
  const endSettled = endPart?.isCertain("hour") && settled(endPart, endWords)
  if (!startSettled) {
    time %= 720
    if (time < 60) time += 720
    const until = endSettled && !otherDay ? minutesOf(endPart!) : undefined
    if (until !== undefined) time = [time % 720, time % 720 + 720].sort((a, b) => (until - a + 1440) % 1440 - (until - b + 1440) % 1440).find(one => one !== until)!
    else {
      either = time >= 360 && time < 600 && !EVENING.test(title) && !MORNING.test(title)
      time = usual(time)
    }
  }
  if (!day) return answer({ time })
  let start = at(day, time)
  if (start && start.getTime() <= now && !when.start.isCertain("day") && !/\bthis\b/i.test(when.text)) {
    day = addWeeks(day, 1)
    start = at(day, time)
  }
  const known = { day: day.getTime(), ...(either && { either: true as const }) }
  if (!start) { missing.add("time"); return answer(known) }
  if (start.getTime() <= now) { missing.add("day"); return answer({ time }) }

  let end: Date | undefined
  if (length?.minutes && !endPart) end = new Date(start.getTime() + length.minutes * 60_000)
  else if (!length && !endPart) end = new Date(start.getTime() + 1_800_000)
  else if (!length && endPart?.isCertain("hour")) {
    const said = minutesOf(endPart)
    if (otherDay) {
      const moved = differenceInCalendarDays(day, when.start.date())
      end = at(addDays(startOfDay(endPart.date()), moved), endSettled ? said : usual(said % 720 || 720))
    } else {
      const lasts = (one: number) => (one - time + 1440) % 1440 || 1440
      const until = endSettled ? said : [said % 720, said % 720 + 720].sort((a, b) => lasts(a) - lasts(b))[0]
      // Past midnight is fine; almost a whole day more likely has its am and pm mixed up
      if (lasts(until) <= 960) end = at(until > time ? day : addDays(day, 1), until)
    }
  }
  if (!end || end <= start) { missing.add("end"); return answer({ ...known, time }) }
  return answer({ ...known, time, start: start.getTime(), end: end.getTime() })
}

/** A length in minutes as he would say it: "1 hr 30 min", "4 days 20 hr". */
export function lengthSaid(minutes: number) {
  const days = Math.floor(minutes / 1440), hours = Math.floor(minutes / 60) % 24, left = minutes % 60
  return [days && `${days} day${days > 1 ? "s" : ""}`, hours && `${hours} hr`, left && `${left} min`].filter(Boolean).join(" ")
}

export interface QuickEventRead { title: string; start: number; end: number; all_day?: true; place?: string }
/** The event a line describes, once it leaves nothing out. */
export function parseQuickEvent(text: string, now: number): QuickEventRead | undefined {
  const { title, start, end, all_day, place, missing } = readQuickEvent(text, now)
  if (missing.length || start === undefined || end === undefined) return
  return { title, start, end, ...(all_day && { all_day }), ...(place && { place }) }
}
