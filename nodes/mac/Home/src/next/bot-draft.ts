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
/** When a sentence says it should start by itself. */
export function readSchedule(text: string): Schedule | undefined {
  const at = /\bat (\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i.exec(text)
  const hour = at && (at[3] ? (Number(at[1]) % 12) + (at[3].toLowerCase() === "pm" ? 12 : 0) : Number(at[1]))
  const time = (usual: number) => (hour !== null && hour < 24 ? hour * 60 + Number(at![2] ?? 0) : usual * 60)
  const days = dayNames.flatMap((day, n) => (new RegExp("\\b" + day + "s?\\b", "i").test(text) ? [n] : []))
  if (days.length && /\b(every|each|on)\b/i.test(text)) return every(time(9), days)
  if (/\bweekdays?\b/i.test(text)) return every(time(9), weekdays)
  if (/\b(every|each) (night|evening)\b|\bnightly\b/i.test(text)) return every(time(21))
  if (/\b(every|each) (day|morning)\b|\bdaily\b/i.test(text)) return every(time(8))
  return undefined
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
