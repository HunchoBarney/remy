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
  /** How long it lasts, in minutes, when the line says so. */
  minutes?: number
  /** How many whole days it covers. */
  days?: number
  start?: number; end?: number; all_day?: true; place?: string
  /** The hour could be morning or evening, and nothing in the line says which. */
  either?: true
  missing: Missing[]
  /** Of what is missing, what the line does speak of, so nothing else should fill it in. */
  unsure: Missing[]
}

const WEEKDAY = "(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?"
const MONTH = "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\b\\.?"
const NEAR = `(?:${WEEKDAY}|today|tonight|tomorrow)`
const DAY = `\\b(?:${NEAR}|${MONTH} \\d{1,2}(?:st|nd|rd|th)?|\\d{1,2}(?:st|nd|rd|th)? ${MONTH}|\\d{1,2}/\\d{1,2}|\\d{4}-\\d\\d-\\d\\d)\\b`
const CLOCK = "\\d{1,2}(?::\\d\\d)?"
const COUNT: Record<string, number> = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12, fifteen: 15, twenty: 20, thirty: 30,
  forty: 40, "forty-five": 45, "forty five": 45, fifty: 50, sixty: 60, ninety: 90, "half an": 0.5, "half a": 0.5, "a couple": 2, "a couple of": 2,
}
const AMOUNT = `(${Object.keys(COUNT).join("|")}|\\d+(?:\\.\\d+)?)`
const UNIT = "(hours?|hrs?|h|minutes?|mins?|m|days?|nights?|weeks?)(?![a-z])"
const rest = (joined: string) => `((?:,? and| &)? a (?:half|quarter)\\b|${joined} ?\\d{1,2} ?(?:minutes?|mins?|m)\\b|[0-5]\\d\\b| [0-5]\\d(?=$|,))?`
const REST = rest("(?:,? and)?")
const re = (source: string, flags = "i") => new RegExp(source, flags)

const LENGTH = re(`\\bfor ${AMOUNT}[ -]?${UNIT}${REST}`)
const SOON = re(`\\bin ${AMOUNT}[ -]?(hours?|hrs?|h|minutes?|mins?)(?![a-z])${REST}`)
/** A length said in a way that couldn't be read: "for a few hours". */
const ODD_LENGTH = /\bfor (?:[\w./-]+ ){0,4}?(?:an hour|hours|hrs|minutes|mins|days|nights|weeks)\b/i
const OFTEN = "(?:daily|(?:bi-?)?weekly|fortnightly|(?:bi-?)?monthly|quarterly|yearly|annually)"
const VAGUE = /\b(?:weekend|(?:this|next|coming) (?:week|month|year))\b/i
const PASSED = /\b(?:yesterday|last|ago)\b/i
/** Numbers that belong to a title: "1:1 with Sam", "24 hour vet", "30 min call", "5m run". */
const NOT_WHEN = /\b(?:1[:-]1|24\/7|(?<!\bin )\d+(?:\.\d+)?[ -]?(?:hours?|hrs?|h|minutes?|mins?|m|days?|weeks?))\b(?! (?:from|after|before)\b)/gi
const ADDRESS = "\\d{1,5} (?:[A-Z0-9][\\w’'.]* ){1,3}(?:St|Street|Ave|Avenue|Rd|Road|Blvd|Boulevard|Dr|Drive|Ln|Lane|Way|Plaza|Pl|Place|Ct|Court)\\b"
const PART = "(morning|afternoon|evening|night)"
/** A time said so plainly it can't be anything else: "8pm", "19:30", "noon", "at 8", but not "at 5 Guys". */
const TIMED = `(?:(?:(?:at|from) )?(?:${CLOCK} ?[ap]m\\b|\\d{1,2}:\\d\\d|noon\\b)|(?:at|from) \\d{1,2}(?= *$|[,;.()]| ?[–—-] ?\\d| +(?:[(@–—-]|\\d|(?:at|with|for|from|on|in|to|until|and|this|next|every|each|${Object.keys(COUNT).join("|")})\\b|${DAY}))(?! ?[ap]m))`
/** "30m" beside a time is minutes, unless it is as likely a distance: "Dive 9am 30m", "Run 7am 10m", "Swim 6am 400m". */
const SHORT = "(?<=(?<![\\d.$€£])(?:(?<!\\bdiv(?:e|ing)\\b.*)(?:30|45|60|90)|(?<!\\b(?:div(?:e|ing)|swim(?:ming)?|sprints?|dash|race|run(?:ning)?|jog|walk|hike|climb|row(?:ing)?|ride|bike|cycling)\\b.*)(?:5|[1-9][05]))[ -]?)m"
const BARE = `${AMOUNT}[ -]?(hours?|hrs?|h|minutes?|mins?|${SHORT})(?![a-z])${rest(",?(?: and)?")}`
const WHICH = "(?:on |this |next |every |each )?"
const DATED = `(?:,? ${WHICH}${DAY}){0,2}`
/** A length straight after a time, or after the day beside it: "8pm, 2 hours", "3pm (1 hour)", "8pm Friday 2h". One that runs into another word is part of a name: "9am 2 hour hike". */
const BARE_AFTER = re(`((?:${TIMED}|\\b${NEAR},? (?:1[0-2]|[1-9]|[01]\\d[0-5]\\d|2[0-3][0-5]\\d)(?![\\d:/]| ?[ap]m))${DATED})(?:[,;] ?| [-–—] | |(?=\\())\\(?${BARE}\\)?(?=$|[,;.)]| [-–—] | (?:at|with|on|in|@)\\b| ${WHICH}(?:${DAY}|${WEEKDAY}s\\b)| (?:${OFTEN}|weekdays|every (?:day|week|month|year|weekday))(?=$|,))`)
/** The same in days, which can also follow the day alone: "Saturday 9am, 2 days", "Saturday, 2 days", but not "Saturday 2 day hike". */
const DAYS_AFTER = re(`((?:${TIMED}|${DAY})${DATED})(?:[,;] ?| [-–—] | |(?=\\())\\(?${AMOUNT}[ -]?(days?|nights?)\\)?(?=$|[,;.)]| [-–—] | (?:at|with|on|in|@)\\b)`)
const before = (start: string, end: string, said = BARE) => re(`(?<!\\b(?:in|for|after|before|every|each|the|within|by|than|next|last|first|or|and|to|about|around|over|under|of|half|couple|\\d|${Object.keys(COUNT).join("|")}) |[\\w:./–—-])${start}\\(?${said}\\)?(?=${end},? ${TIMED}(?! ?(?:[-–—]|to\\b|until\\b) ?\\d))`)
/** What a number before the day measures in metres or money: "Freestyle 50m Saturday 9am", "Series B 45m Tuesday 3pm". */
const NOT_LONG = "\\b(?:freestyle|(?:back|breast)stroke|butterfly|medley|relay|hurdles|track|pool|rais(?:e|ing)|series [a-h]|seed|funding|usd)\\b"
/** The same just before a time, or set apart before its day: "Yoga 90 min 7pm Friday", "Yoga, 90 min, Friday 7pm". Beside only the day it could be a name, "Watch 60 Minutes Sunday 7pm", unless it is as short as "Gym 45m tomorrow 9am" or "Movie 1h 45m tomorrow 7pm". */
const BARE_BEFORE = [before("", ""), before("(?:(?<=[,;] )(?<!(?:hours?|hrs?|h)[,;] )|(?=\\())", `,?${DATED}`), before("", `,?${DATED}`, `${AMOUNT}[ -]?(hours?|hrs?|h)((?:,? and|,)? ?\\d{1,2} ?m)(?![a-z])`), before("", `,?${DATED}`, `(?<!${NOT_LONG}.*|\\d ?(?:hours?|hrs?|h)(?:,? and|,)? ?)${AMOUNT}[ -]?(${SHORT})(?![a-z])`)]
/** A number before a day that has its own time: "Room 12 Monday 3pm". After a day or month it is the date. */
const TITLE_NUMBER = re(`(?<!\\b(?:at|from|to|until|or|and|@|the|between|${NEAR}),? |${MONTH} |[\\d:./–—-] ?)\\b\\d{1,2}(?=,? +(?!${MONTH} 12 noon)${WHICH}${DAY}(?:,? ${DAY})?,? ${TIMED})`, "gi")
const MONTH_THEN = re(`^ +(${MONTH}) (\\d\\d)\\b`)
/** What can follow a time or a part of the day that is no part of a name. */
const NEXT = `(?=$|[,;]| (?:at|with|for|from|on|in|to|until|and|\\d|[-–—]|${DAY}))`
/** The minutes each part of a day covers, from the midnight before it. A night runs on into the next morning. */
const PARTS: Record<string, [number, number]> = { morning: [0, 719], afternoon: [720, 1200], evening: [960, 1440], night: [1020, 1680] }
/** Several days that also have a time, which could be each day's or the first's: "Jan 5-7 at 9am". */
const DAYS_AND_TIME = re(`\\b${MONTH} \\d{1,2}(?:st|nd|rd|th)? ?(?:[-–—]|to|through) ?\\d{1,2}(?:st|nd|rd|th)?\\b(?![:.]\\d| ?[ap]m)`)
/** Something meant as a time that couldn't be read as one: "25:99", "6ish". */
const ODD_TIME = /(?:\bat )?\b\d{1,2}(?::\d\d|(?::\d\d)? ?[ap]m|ish| o[’']clock)\b/i
const ABOUT = "(?! (?:plan|prep|meet|call|review|sync|shop|menu|budget|set ?up|clean))"
const EVENING = re(`\\b(?:dinner|supper|drinks|cocktails|happy hour|evening|night)\\b${ABOUT}`)
/** What is mostly in the evening, though seldom surely: a birthday party can be at 11 in the morning. */
const OUTING = re(`\\b(?:movie|party|concert|gig)\\b${ABOUT}`)
const MORNING = /\b(?:breakfast|brunch|sunrise|morning)\b/i
/** What covers whole days unless a time is given. */
const WHOLE = /\b(?:birthday|anniversary|vacation|holiday|day off|pto|out of office)$/i
/** Something closed on a day is closed all of it: "School closed January 12". Unlike a birthday, one just gone isn't next year's. */
const CLOSED = /\bclosed$/i
/** What makes a day where being closed starts or ends: "Office closed until January 4". */
const NOT_ON = /\b(?:until|till?|from|since|through|thru|before|after|by|starting)\b/i

/** Says a bare length beside the time as "for 2 hours", unless the line already has one said that way. */
function bareLength(line: string) {
  if (LENGTH.test(line)) return line
  const plain = (said: string) => `for ${said.replace(/^[\s,;(–—-]+|\)$/g, "").replace(/,(?= ?(?:and )?\d)/, "")}`
  for (const one of [BARE_AFTER, DAYS_AFTER]) {
    const after = line.replace(one, (said, when: string) => `${when} ${plain(said.slice(when.length))}`)
    if (after !== line) return after
  }
  // A day or more there is a name: "Watch 48 Hours 8pm Friday"
  const found = BARE_BEFORE.map(one => one.exec(line)).find(one => one && lengthOf(one).minutes! < 1440)
  return found ? `${line.slice(0, found.index)}${plain(found[0])}${line.slice(found.index + found[0].length)}` : line
}

/** Whether "4 Jan 27" is a day with its year: that date is still to come, and the next Jan 27 is in 2027 too. */
function hasYear(day: string, rest: string, today: Date) {
  const [, month, year] = MONTH_THEN.exec(rest) ?? []
  if (!month) return false
  const thisYear = new Date(`${month} ${year}, ${today.getFullYear()}`)
  const next = thisYear >= today ? thisYear : new Date(`${month} ${year}, ${today.getFullYear() + 1}`)
  return next.getFullYear() === 2000 + +year && new Date(`${month} ${day}, 20${year}`) >= today
}

/** Rewrites ways of saying a day or time that chrono misreads or skips. The part of the day it is in goes to `parts`. */
function tidy(line: string, today: Date, parts: Set<string>) {
  const inPart = (part: string) => { parts.add(part.toLowerCase()) }
  // "Friday night leftovers Saturday at 1": the first day is part of the title
  const named = (said: string, index: number, all: string) => index === 0 && re(`(?<!\\b(?:to|until|through|and|or)|[-–—]) ${DAY}`).test(all.slice(said.length))
  return line.replace(/\s+/g, " ").trim()
    .replace(/(\d) ?([ap])\b(?![.’'])/gi, "$1$2m").replace(/(\d) ?([ap])\.m\.?/gi, "$1$2m")
    .replace(/(?:\b(\d+) ?)?(?:\b1\/2|½)(?=[ -]?(?:hours?|hrs?|h|days?)\b)/gi, (_, count = "0") => `${count}.5`)
    .replace(re(`\\b${AMOUNT} and a half (hours?|days?|weeks?)\\b`, "gi"), "$1 $2 and a half")
    .replace(/@ ?(?=\d{1,2}(?::\d\d| ?[ap]m|$))/gi, "at ")
    .replace(/(?:\b|')till?\b/gi, "until")
    .replace(/\b(to|until|[-–—]) ?midnight\b/gi, "$1 12am").replace(/\bnoon(?= ?(?:to|until|[-–—]) ?\d)/gi, "12pm")
    .replace(/(\d(?: ?[ap]m)? ?(?:to|until|[-–—])) ?noon\b/gi, "$1 12pm")
    .replace(re(`\\b(${CLOCK}) (?:in the (morning|afternoon)|(?:in the|at) (evening|night))\\b`, "gi"), (_, clock: string, light: string | undefined, dark: string | undefined, index: number, all: string) => {
      if (light) return `${clock}${/^m/i.test(light) ? "am" : "pm"}`
      if (!/(?:\bto|\buntil|[-–—]) ?$/i.test(all.slice(0, index))) inPart(dark!)
      return `${clock}${parseInt(clock) < 12 && (parseInt(clock) > 4 || /^e/i.test(dark!)) ? "pm" : "am"}`
    })
    .replace(/\btonight\b/gi, (said, index: number, all: string) => { if (named(said, index, all)) return said; inPart("night"); return "today" })
    .replace(/\bthis (morning|afternoon|evening)\b/gi, (_, part: string) => { inPart(part); return "today" })
    .replace(re(`(${DAY}),? ${PART}\\b`, "gi"), (said, day: string, part: string, index: number, all: string) => { if (named(said, index, all)) return said; inPart(part); return day })
    .replace(re(` (?:in the ${PART}\\b|at (night)\\b${NEXT})`, "gi"), (_, part: string | undefined, night: string) => { inPart(part ?? night); return "" })
    .replace(/\b(?:the )?day after tomorrow\b/gi, "in 2 days")
    .replace(re(`(?:\\b(${WEEKDAY}),? )?\\bthe (\\d{1,2})(?:st|nd|rd|th)\\b(?=$|,| (?:at|from|until|to|all|for|\\d))`, "gi"), (said, weekday: string | undefined, day: string) => {
      const months = [0, 1, 2].map(more => new Date(today.getFullYear(), today.getMonth() + more, +day))
      const next = months.find(date => date.getDate() === +day && date >= today)
      return next ? `${weekday ? `${weekday}, ` : ""}${next.toLocaleDateString("en-US", { month: "long", day: "numeric" })}` : said
    })
    .replace(/^.+$/, bareLength)
    .replace(re(`(${DAY},?(?: at| from)?) ([01]\\d|2[0-3])([0-5]\\d) ?(?:[-–—]|to|until) ?([01]\\d|2[0-3])([0-5]\\d)(?!\\d)`, "gi"), "$1 $2:$3-$4:$5")
    .replace(re(`(\\b${NEAR},?(?: at)?) ([01]\\d|2[0-3])([0-5]\\d)(?![\\d:]| ?[ap]m)`, "gi"), "$1 $2:$3")
    .replace(re(`(${DAY},?(?: at)?) (\\d{1,2})h([0-5]\\d)?\\b`, "gi"), (_, day: string, hour: string, minute = "00") => `${day} ${hour}:${minute}`)
    .replace(re(`\\bbetween (${CLOCK}(?: ?[ap]m)?) and (?=\\d)`, "gi"), "from $1 to ")
    .replace(re(`(${DAY},?) [-–—] (?=${CLOCK} ?[ap]m|\\d{1,2}:\\d\\d)`, "gi"), "$1 ")
    .replace(re(`(${DAY},?) (${CLOCK}) ?(?:[-–—]|to|until) ?(?=${CLOCK}(?![\\d/]))`, "gi"), "$1 from $2 to ")
    .replace(re(`(?<!\\d[:/.]?|[-–—]|${MONTH} )\\b(?!1 ?[-–—] ?1\\b)(${CLOCK}) ?(?:[-–—]|to|until) ?(${CLOCK}(?: ?[ap]m)?),? (?:on )?(${NEAR})\\b(?! (?:at |from )?\\d)`, "gi"), "$3 from $1 to $2")
    .replace(re(`(\\b${NEAR}) ([1-9]|1[0-2])(?=$| (?:at|with|for|in|to|until)\\b)`, "gi"), "$1 at $2")
}

/** A length said as "for 2 hours", in minutes or in whole days. */
function lengthOf([, amount, unit, rest = ""]: RegExpExecArray) {
  const count = COUNT[amount.toLowerCase()] ?? Number(amount)
  const more = /half/i.test(rest) ? 0.5 : /quarter/i.test(rest) ? 0.25 : Number(/\d+/.exec(rest)?.[0] ?? 0) / 60
  if (/^[dwn]/i.test(unit)) return { days: /^w/i.test(unit) ? (count + more) * 7 : /^n/i.test(unit) ? count + more + 1 : count + more }
  return { minutes: Math.round(/^m/i.test(unit) ? count : (count + more) * 60) }
}

/** Places people name a clock by that are neither a country nor a time zone's own city. */
const PLACES = /^(?:uk|usa?|uae|nyc|sf|la|dc|east coast|west coast|boston|washington|san francisco|seattle|miami|austin|dallas|houston|atlanta|philadelphia|las vegas|montreal|mumbai|delhi|new delhi|bangalore|bengaluru|beijing|barcelona|munich|geneva|milan|california|texas|florida|england|scotland|wales|your|his|her|their)$/i
const letters = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"]
/** Whether these words name somewhere with its own clock: "London", "India", "NYC". */
function hasClock(place: string) {
  const name = place.toLowerCase(), countries = new Intl.DisplayNames("en", { type: "region" })
  return PLACES.test(place) || Intl.supportedValuesOf("timeZone").some(zone => zone.split("/").at(-1)!.replaceAll("_", " ").toLowerCase() === name) ||
    letters.some(a => letters.some(b => countries.of(a + b)?.toLowerCase() === name))
}

/** The words after a time that put it on another place's clock: "Eastern", "ET", "London time". */
function zoneIn(text: string) {
  const found = re(`(?<=(?:\\d(?: ?[ap]m)?|\\bnoon)(?:,? ${DAY})?,?) (?:([ecmp]t)\\b|(?:eastern|central|mountain|pacific)( (?:standard|daylight))?( time)?\\b|(\\w+(?: \\w+)?) time\\b)`).exec(text)
  if (!found) return undefined
  const [words, short, standard, time, place] = found
  if (short) return short === short.toUpperCase() ? words : undefined
  if (place) return hasClock(place) ? words : undefined
  // "3pm Central Park" and "3pm central library" are places
  return standard || time || re(`^${NEXT}`).test(text.slice(found.index + words.length)) ? words : undefined
}

const hasDay = ({ start, text }: ParsedResult) => (start.isCertain("day") || start.isCertain("weekday")) && !VAGUE.test(text)
const minutesOf = (part: ParsedComponents) => part.get("hour")! * 60 + (part.get("minute") ?? 0)
/** Whether the words themselves say morning or evening: "7pm", "19:00", "07:00", "noon". A bare 12 is noon or midnight. */
const settled = (part: ParsedComponents, words: string) => {
  const hour = part.get("hour")!
  return (hour % 12 > 0 && part.isCertain("meridiem")) || /\b0\d:|\b(?:noon|midnight)\b|12(?::\d\d)? ?[ap]m\b/i.test(words) ||
    ((hour > 12 || hour === 0) && re(`(?:^|\\D)${hour}(?!\\d)`).test(words.replace(re(DAY, "gi"), " ")))
}
/** That many minutes into a day, or nothing when the clocks skip over it. */
function at(day: Date, minutes: number) {
  const date = new Date(day.getFullYear(), day.getMonth(), day.getDate(), 0, minutes)
  return date.getHours() * 60 + date.getMinutes() === minutes % 1440 ? date : undefined
}

function eventWords(line: string, today: Date, missing: Set<Missing>) {
  const parts = new Set<string>()
  let text = tidy(line, today, parts)
  const take = (pattern: RegExp) => {
    const found = pattern.exec(text)
    if (found) text = `${text.slice(0, found.index)} ${text.slice(found.index + found[0].length)}`
    return found
  }
  // "Tonight at 7 in the evening" names one part of the day twice
  if (parts.has("evening")) parts.delete("night")
  const whole = !!take(/\b(?:all|whole|full)[ -]day\b/i)
  const lasting = take(LENGTH)
  const length = lasting ? lengthOf(lasting) : undefined
  if (length?.minutes === 0 || (!length && take(ODD_LENGTH))) missing.add("end")
  const often = take(re(`\\b(?:every|each)(?: other| second)?(?: (?:day|week|month|year|weekday|${PART})\\b| (?=${WEEKDAY}s?\\b))`))
  if (often?.[1]) parts.add(often[1].toLowerCase())
  // "Weekly sync" is a title that repeats, and a "weekly" beside the time is no part of one
  if (often || take(re(`,? (?<!\\bthe )\\b${OFTEN}\\b(?=$|,| (?:at|on|from|starting|for|${NEAR})\\b)`)) || /^(?:daily|(?:bi-?)?(?:weekly|monthly))\b/i.test(text)) missing.add("repeat")
  if (take(/\b(?:on )?weekdays\b/i)) missing.add("repeat")
  text = text.replace(re(`\\b(${WEEKDAY.replace("(?:day)?", "day")})s\\b`, "gi"), (_, day: string) => { missing.add("repeat"); return day })
  // A day no month has, such as February 30
  const never = re(`\\b(${MONTH}) (\\d{1,2})(?:st|nd|rd|th)?\\b(?!:)`).exec(text)
  if (never && new Date(`${never[1]} 1 2028`).getMonth() !== new Date(`${never[1]} ${never[2]} 2028`).getMonth()) { take(re(never[0])); missing.add("day") }
  const soon = take(SOON)
  const zone = zoneIn(text)
  if (zone) text = text.replace(zone, "")

  return { text, parts, whole, length, lasting, never, soon, zone }
}

function eventDates(text: string, today: Date) {
  const hide = (words: string) => "_".repeat(words.length)
  const readable = text.replace(NOT_WHEN, hide).replace(re(ADDRESS, "g"), hide).replace(re(`\\b${PART}\\b`, "gi"), hide).replace(TITLE_NUMBER, (number, at: number, all: string) => hasYear(number, all.slice(at + number.length), today) ? number : hide(number))
  let found = parse(readable, today, { forwardDate: true }).filter(one => hasDay(one) || VAGUE.test(one.text) || one.start.isCertain("hour"))
  // "Friday report due Monday 3pm": the first day is part of the title
  if (found.length === 2 && found[0].index === 0 && hasDay(found[0]) && !found[0].start.isCertain("hour") && hasDay(found[1]) && found[1].start.isCertain("hour")) found = found.slice(1)
  return found
}

function titleAndPlace(text: string, found: ParsedResult[]) {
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
  return { title, place, odd, other }
}

/** Everything a line says about an event, and what it leaves out. Nothing unclear is settled by a guess. */
export function readQuickEvent(line: string, now: number): QuickLine {
  const today = startOfDay(now)
  const missing = new Set<Missing>()
  if (!Number.isFinite(today.getTime())) return { title: line.trim(), missing: ["day", "time"], unsure: [] }
  const { text, parts, whole, length, lasting, never, soon, zone } = eventWords(line, today, missing)
  const found = eventDates(text, today)
  const days = found.filter(hasDay), times = found.filter(one => one.start.isCertain("hour"))
  const when = days[0], clock = times[0]
  const { title, place, odd, other } = titleAndPlace(text, found)
  if (!/[\p{L}\p{N}]/u.test(title)) missing.add("title")
  // What the line speaks of, whether or not it can be made out
  const dated = days.length > 0 || !!never && missing.has("day") || VAGUE.test(text) || PASSED.test(text)
  const range = when?.end && !when.start.isCertain("hour") ? when.end : undefined
  const daysAndTime = !!range?.isCertain("hour") || (times.length > 0 && DAYS_AND_TIME.test(text))
  const timed = times.length > 0 || odd || other || parts.size > 0 || !!zone || daysAndTime
  const answer = (rest: Omit<QuickLine, "title" | "missing" | "unsure">): QuickLine =>
    ({ title, ...(place && { place }), ...rest, missing: [...missing], unsure: [...missing].filter(one => one === "day" ? dated : one !== "time" || timed) })

  if (soon) {
    const start = Math.floor(now / 60_000) * 60_000 + Math.round((lengthOf(soon).minutes ?? 0) * 60_000)
    if (found.length || whole || length?.days) { missing.add("time"); return answer({}) }
    const day = startOfDay(start)
    return answer({ day: day.getTime(), time: new Date(start).getHours() * 60 + new Date(start).getMinutes(), start, end: start + (length?.minutes ?? 30) * 60_000, ...(length && { minutes: length.minutes }) })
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

  /** How many whole days it covers, or nothing when that can't be made out. */
  let covers = length ? length.days : range ? undefined : 1
  if (range && !length && day) {
    let until = startOfDay(range.date())
    if (!range.isCertain("day") && until < day) until = addWeeks(until, 1)
    covers = differenceInCalendarDays(until, day) + 1
  }
  if (covers !== undefined && !(Number.isInteger(covers) && covers > 0 && covers <= 181)) covers = undefined
  const onDay = day && { day: day.getTime() }
  if (!timed && (whole || range || length?.days || (day && (WHOLE.test(title) || (CLOSED.test(title) && !NOT_ON.test(line))) && !length))) {
    if (!covers) missing.add("end")
    return answer({ ...onDay, all_day: true, ...(covers && { days: covers }), ...(day && covers && { start: day.getTime(), end: addDays(day, covers).getTime() }) })
  }

  // Days that also have a time are those days, with the time kept for when he turns All day off. Weeks may be how long it repeats
  const spans = length?.days && covers && !clock?.end && !missing.has("repeat") && !/week/i.test(lasting![0]) ? { all_day: true as const, days: covers } : undefined
  const words = clock?.text ?? ""
  const split = clock?.end ? /^(.*)(?:[-–—]|\b(?:to|until|through)\b)(.*)$/i.exec(words) : null
  const [startWords, endWords] = split ? [split[1], split[2]] : [words, ""]
  const part = parts.size === 1 ? [...parts][0] : undefined
  const unclear = times.length !== 1 || days.length > 1 || odd || other || whole || range || daysAndTime || parts.size > 1 || zone || clock.start.isCertain("timezoneOffset") || clock.end?.isCertain("timezoneOffset") ||
    (!part && /\bmidnight\b/i.test(startWords)) || /\buntil *$/i.test(text.slice(0, clock.index))
  if (unclear) {
    missing.add("time")
    if (range || daysAndTime || times.some(one => one.end)) missing.add("end")
    return answer({ ...onDay, ...(length?.minutes && { minutes: length.minutes }), ...(range && covers && { days: covers }), ...spans })
  }

  /** The first of these the part of the day he names covers. */
  const within = (...options: number[]) => options.find(one => part && one >= PARTS[part][0] && one <= PARTS[part][1])
  /** An hour said without am or pm, as this title would mean it. */
  const usual = (minutes: number) => {
    const hour = Math.floor(minutes / 60)
    if (hour === 12) return minutes
    if (MORNING.test(title) && hour > 4) return minutes
    return hour < 8 || EVENING.test(title) || (hour < 10 && OUTING.test(title)) ? minutes + 720 : minutes
  }
  const endPart = clock.end, otherDay = re(DAY).test(endWords) && (re(DAY).test(startWords) || re(`^ ?${DAY}`).test(endWords))
  const endSettled = endPart?.isCertain("hour") && settled(endPart, endWords)
  const spoken = minutesOf(clock.start), early = spoken % 720
  let time: number | undefined = spoken
  let either = false
  if (settled(clock.start, startWords)) time = within(spoken, spoken + 1440) ?? spoken
  else {
    const until = endSettled && !otherDay ? minutesOf(endPart!) : undefined
    // "Tonight at 4" is as likely the afternoon as the small hours
    if (part) time = part === "night" && early >= 180 && early < 300 ? undefined : within(early, early + 720, early + 1440)
    else if (until !== undefined) time = [early, early + 720].sort((a, b) => (until - a + 1440) % 1440 - (until - b + 1440) % 1440).find(one => one !== until)!
    else if (early < 60) time = EVENING.test(title) || (early === 0 && !endPart && OUTING.test(title)) ? undefined : early + 720
    else {
      either = early >= 360 && early < (OUTING.test(title) ? 720 : 600) && !EVENING.test(title) && !MORNING.test(title)
      time = usual(early)
    }
    // The midnight a day starts on is seldom the 12 he means
    if (time !== undefined && time < 60) time = undefined
  }

  /** How long it lasts, on the clock. */
  let minutes = length?.minutes
  if (endPart) {
    const until = minutesOf(endPart)
    const apart = otherDay ? differenceInCalendarDays(endPart.date(), when ? when.start.date() : clock.start.date()) : 0
    const half = (until - early + 1440) % 720 || 720
    minutes = undefined
    if (length?.days || !endPart.isCertain("hour")) missing.add("end")
    // "Friday 10pm to Saturday 6" could end in the morning or the evening
    else if (otherDay) minutes = !when || time === undefined || (!endSettled && ((apart === 1 && time >= 1020) || (until % 720 >= 360 && until % 720 < 600))) ? undefined : apart * 1440 + (endSettled ? until : usual(until % 720 || 720)) - time
    else minutes = time === undefined ? half : endSettled ? (until - time + 2880) % 1440 || 1440 : (until - time + 2880) % 720 || 720
    // Past midnight is fine; almost a whole day more likely has its am and pm mixed up
    if (minutes === undefined || minutes <= 0 || (!otherDay && minutes > 960) || (length && length.minutes !== minutes)) { missing.add("end"); minutes = undefined }
  } else if (length?.days && !spans) missing.add("end")
  const lasts = minutes ? { minutes } : { ...spans }
  if (time === undefined) { missing.add("time"); return answer({ ...onDay, ...lasts }) }

  // A night's hours after midnight are on the next day, unless he says "tonight" once it is past midnight
  if (time >= 1440) {
    time -= 1440
    if (day && !(/\btoday\b/i.test(when.text) && at(day, time)!.getTime() > now)) day = addDays(day, 1)
  }
  const known = { time, ...lasts, ...(either && { either: true as const }) }
  if (!day) return answer(known)
  let start = at(day, time)
  if (start && start.getTime() <= now && !when.start.isCertain("day") && !/\bthis\b/i.test(when.text)) {
    day = addWeeks(day, 1)
    start = at(day, time)
  }
  if (!start) { missing.add("time"); return answer({ day: day.getTime(), ...lasts }) }
  if (start.getTime() <= now) { missing.add("day"); return answer(known) }

  if (spans && !missing.has("end")) return answer({ ...known, day: day.getTime(), start: day.getTime(), end: addDays(day, spans.days).getTime() })

  const ends = time + (minutes ?? 0)
  const end = endPart ? at(addDays(day, Math.floor(ends / 1440)), ends % 1440) : new Date(start.getTime() + (minutes ?? 30) * 60_000)
  if (missing.has("end") || !end || end <= start) { missing.add("end"); return answer({ ...known, day: day.getTime() }) }
  return answer({ ...known, day: day.getTime(), start: start.getTime(), end: end.getTime(), ...(minutes && { minutes: (end.getTime() - start.getTime()) / 60_000 }) })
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
