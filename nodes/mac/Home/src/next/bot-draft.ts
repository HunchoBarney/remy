import { every, weekdays } from "@/lib/schedule"
import { roleOf } from "@/work/agents"
import type { Access, AgentKind, Connection, NewAgent, Schedule, Work } from "@/work/model"

const kinds: [AgentKind, RegExp][] = [
  ["mail", /\b((e-?)?mails?|mailbox(es)?|gmail|inbox|repl(y|ies)|newsletters?|receipts?)\b/i],
  ["code", /\b(code|coding|repo|bugs?|tests?|pull requests?|prs?|issues?|refactor|dependabot|dependenc(y|ies)|deploys?|ci|build)\b/i],
  ["plan", /\b(calendar|schedule|meetings?|day|agenda|to-?dos?|remind)\b/i],
  ["research", /\b(research|find|look up|compare|watch|track|prices?|news|flights?)\b/i],
]
const names: Record<AgentKind, string[]> = { lead: [], code: ["Rivet", "Forge", "Patch"], mail: ["Juno", "Posty", "Quill"], plan: ["Atlas", "Tempo", "Dot"], research: ["Scout", "Finch", "Sonar"], general: ["Milo", "Pip", "Otto"] }
const needs: Record<AgentKind, { slugs: string[]; access: Access }> = {
  lead: { slugs: [], access: "act" }, code: { slugs: ["github"], access: "act" }, mail: { slugs: ["gmail", "outlook"], access: "act" }, plan: { slugs: ["googlecalendar", "todoist"], access: "act" }, research: { slugs: [], access: "read" }, general: { slugs: [], access: "read" },
}
/** The accounts a mail bot can read. */
export const isMail = (c: Connection) => needs.mail.slugs.includes(c.slug)
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

const dayNames = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"]
const allDays = dayNames.map((_, n) => n)
const weekends = [0, 6]
const namedDay = "(?:" + dayNames.join("|") + ")s?"
const dayList = namedDay + "(?:(?:,\\s*(?:and\\s+)?|\\s+and\\s+)" + namedDay + ")*"
const repeat = /\b(?:every|each|daily|nightly|weekdays|weekends)\b/i
const otherTiming = /\b(?:today|tomorrow|yesterday|tonight|noon|midnight|dawn|dusk|sunrise|sunset|one[- ](?:time|off)|once|weekly|fortnightly|monthly|yearly|annually)\b/i
const relativeTime = /\b(?:this|next|last)\s+(?:day|week|month|year|morning|night|evening)\b(?!['’]s\b)/i
const duration = "(?:\\d+|an?|one|two|three|four|five|six|seven|eight|nine|ten|several|a few)\\s+(?:minutes?|hours?|days?|weeks?|months?|years?)"
const delay = new RegExp("\\b(?:in\\s+" + duration + "|" + duration + "\\s+(?:from now|later))\\b", "i")
const dateOrTime = /\b(?:\d{1,2}(?::\d{2}|\s*(?:am|pm)|(?:st|nd|rd|th))|\d{1,2}\/\d{1,2}|\d{4}-\d{2}-\d{2})\b/i
const calendarWord = /\b(?:sun(?:day)?|mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:rs?|rsday)?|fri(?:day)?|sat(?:urday)?)s?\b/i
const month = "(?:january|february|march|april|may|june|july|august|september|october|november|december)"
const monthDate = new RegExp("\\b(?:(?:in|from|through|until|during|since|\\d{1,2})\\s+" + month + "|" + month + "\\s+\\d{1,2})\\b", "i")
const clock = /\bat\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i

export function mentionsSchedule(text: string) {
  return otherTiming.test(text) || relativeTime.test(text) || delay.test(text) || dateOrTime.test(text) || calendarWord.test(text) || monthDate.test(text) || clock.test(text)
    || /\b(?:daily|nightly|weekdays|weekends|(?:every|each)\s+(?:day|week|month|year|morning|night|evening|weekday|weekend|\d+))\b/i.test(text)
}

const daysIn = (text: string) => text === "weekdays" ? weekdays : text === "weekends" ? weekends
  : dayNames.flatMap((day, n) => new RegExp("\\b" + day + "s?\\b").test(text) ? [n] : [])

/** Suggest only a repeat we can read in full, not a date or a fragment of a schedule. */
export function readSchedule(text: string): Schedule | undefined {
  const start = text.search(repeat)
  const before = text.slice(0, start)
  if (start < 0 || mentionsSchedule(before)
    || /\b(?:not|never|don['’]t|doesn['’]t|can['’]t|cannot|avoid|without|except|exclud(?:e|ed|ing)|other than|unless|skip(?:ping)?|only|or|either|instead|maybe|perhaps|if|when|whenever|before|after|until)\b/i.test(before)) return
  const timing = text.slice(start).toLowerCase().trim().replace(/[.!]+$/, "").replace(/,\s*(?:called|named)\s+[\p{L}\p{N}-]+$/u, "").replace(/,\s*(?=except\b|excluding\b)/g, " ")
  const at = clock.exec(timing)
  const hour = at ? Number(at[1]) : 0
  const minute = Number(at?.[2] ?? 0)
  const meridiem = at?.[3]
  if (minute >= 60 || (meridiem ? hour < 1 || hour > 12 : hour >= 24)) return
  const rule = (at ? timing.replace(clock, "").trim() : timing).replace(/\s+/g, " ")
  const parts = new RegExp("^(?<base>(?:(?:every|each) (?:day|morning|night|evening|weekday|weekend|" + dayList + ")|daily|nightly|weekdays|weekends))(?: (?:except|excluding) (?<except>weekdays|weekends|" + dayList + "))?$").exec(rule)
  if (!parts?.groups || (at && timing.slice(at.index + at[0].length).trim() && !/^(?:except|excluding)\b/.test(timing.slice(at.index + at[0].length).trim()))) return
  const cadence = parts.groups.base.replace(/^(?:every|each) /, "")
  const days = /^(?:day|daily|morning|night|nightly|evening)$/.test(cadence) ? allDays
    : daysIn(cadence === "weekday" || cadence === "weekend" ? cadence + "s" : cadence)
  const except = parts.groups.except ? daysIn(parts.groups.except) : []
  if (except.some((d) => !days.includes(d))) return
  const remaining = days.filter((d) => !except.includes(d))
  if (!remaining.length) return
  const usual = /^(?:night|nightly|evening)$/.test(cadence) ? 21 : days === allDays ? 8 : 9
  const time = at ? (meridiem ? hour % 12 + (meridiem === "pm" ? 12 : 0) : hour) * 60 + minute : usual * 60
  return every(time, remaining.length === 7 ? undefined : remaining)
}

const built = /\b((e-?|g)?mail|mailbox|inbox)(?=[ -](apps?|services?|servers?|client|integration|api|code|repo|sync|sending|parser|templates?|page|view)\b)/gi
const told = /\b(e-?)?mail(?= (me|us)\b)/gi
/** What is asked for, without mail that is only what the code is about, or how he hears of other work. */
function asked(text: string) {
  const [, [, code], , [, research]] = kinds
  const rest = code.test(text) ? text.replace(built, "") : text
  return code.test(rest) || research.test(rest) ? rest.replace(told, "") : rest
}

/** A bot from one sentence, ready to look over. Every guess is shown and can be changed before it exists. `picked` is the kind he chose himself. */
export function draftBot(text: string, work: Work, picked?: AgentKind): NewAgent {
  const job = asked(text)
  const kind = picked ?? kinds.map(([k, r]) => [k, job.match(new RegExp(r.source, "gi"))?.length ?? 0] as const).filter(([, n]) => n).sort((a, b) => b[1] - a[1])[0]?.[0] ?? "general"
  const lower = text.toLowerCase()
  const project = work.projects.find((p) => lower.includes(p.name.toLowerCase())) ?? (kind === "code" ? work.projects[0] : undefined)
  const taken = new Set(work.agents.map((a) => a.name.toLowerCase()))
  const said = /\b(?:called|named) ([\p{L}][\p{L}\d-]{0,23})/iu.exec(text)?.[1]
  const name = said ? cap(said) : names[kind].find((n) => !taken.has(n.toLowerCase())) ?? ["Nova", "Bolt", "Echo", "Kit"].find((n) => !taken.has(n.toLowerCase())) ?? "Bot " + work.agents.length
  const used = new Set(work.agents.map((a) => a.face))
  const connections: Record<string, Access> = {}
  for (const c of work.connections) {
    if (c.status !== "connected") continue
    if (needs[kind].slugs.includes(c.slug)) connections[c.id] = needs[kind].access
    else if (lower.includes(c.app.toLowerCase()) || lower.includes(c.slug)) connections[c.id] = "read"
  }
  if (/\b(read[- ]only|only read|don.t (send|change|touch))\b/i.test(text)) for (const id of Object.keys(connections)) connections[id] = "read"
  return {
    name, kind, face: [0, 1, 2, 3, 4, 5].find((f) => !used.has(f)) ?? work.agents.length % 6,
    role: roleOf(kind, project?.name), instructions: cap(text.trim()),
    ...(project && kind === "code" && { project: project.id, runner: "This Mac" }), schedule: readSchedule(text), connections,
  }
}
