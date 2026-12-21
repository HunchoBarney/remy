import type { Access, AgentKind, NewAgent, Work } from "@/work/model"

const kinds: [AgentKind, RegExp][] = [
  ["mail", /\b(e-?mails?|gmail|inbox|repl(y|ies)|newsletters?|receipts?)\b/i],
  ["code", /\b(code|coding|repo|bugs?|tests?|pull requests?|prs?|issues?|refactor|dependabot|dependenc(y|ies)|deploys?|ci|build)\b/i],
  ["plan", /\b(calendar|schedule|meetings?|day|agenda|to-?dos?|remind)\b/i],
  ["research", /\b(research|find|look up|compare|watch|track|prices?|news|flights?)\b/i],
]
const names: Record<AgentKind, string[]> = { lead: [], code: ["Rivet", "Forge", "Patch"], mail: ["Juno", "Posty", "Quill"], plan: ["Atlas", "Tempo", "Dot"], research: ["Scout", "Finch", "Sonar"], general: ["Milo", "Pip", "Otto"] }
const roles: Record<AgentKind, string> = { lead: "", code: "Codes", mail: "Handles mail", plan: "Keeps your day", research: "Finds things out", general: "Helps out" }
const needs: Record<AgentKind, { slugs: string[]; access: Access }> = {
  lead: { slugs: [], access: "act" }, code: { slugs: ["github"], access: "act" }, mail: { slugs: ["gmail", "outlook"], access: "act" }, plan: { slugs: ["googlecalendar", "todoist"], access: "act" }, research: { slugs: [], access: "read" }, general: { slugs: [], access: "read" },
}
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

/** When a sentence says it should start by itself, in the words Remy shows. */
export function readSchedule(text: string): string | undefined {
  const at = /\bat (\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i.exec(text)
  const clock = at && Number(at[1]) < 24 ? " at " + (at[3] ? Number(at[1]) : Number(at[1]) % 12 || 12) + (at[2] ? ":" + at[2] : "") + " " + (at[3]?.toUpperCase() ?? (Number(at[1]) >= 12 ? "PM" : "AM")) : ""
  const day = /\b(?:every|each|on) (monday|tuesday|wednesday|thursday|friday|saturday|sunday)s?\b/i.exec(text)
  if (day) return cap(day[1].toLowerCase()) + "s" + (clock || " at 9 AM")
  if (/\bweekdays?\b/i.test(text)) return "Weekdays" + (clock || " at 9 AM")
  if (/\b(every|each) (night|evening)\b|\bnightly\b/i.test(text)) return "Every night" + (clock || " at 9 PM")
  if (/\b(every|each) hour\b|\bhourly\b/i.test(text)) return "Every hour"
  if (/\b(every|each) (day|morning)\b|\bdaily\b/i.test(text)) return "Every day" + (clock || " at 8 AM")
  if (/\b(when(ever)?|as soon as) (new |a new |an? )?(e-?mails?|messages?|mail)\b/i.test(text)) return "When mail arrives"
  if (/\b(when(ever)?|as soon as) (new |a new |an? )?issues?\b/i.test(text)) return "When an issue is added"
  return undefined
}

/** A bot from one sentence, ready to look over. Every guess is shown and can be changed before it exists. */
export function draftBot(text: string, work: Work): NewAgent {
  const kind = kinds.map(([k, r]) => [k, text.match(new RegExp(r.source, "gi"))?.length ?? 0] as const).filter(([, n]) => n).sort((a, b) => b[1] - a[1])[0]?.[0] ?? "general"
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
    role: roles[kind] + (project ? " in " + project.name : ""), instructions: cap(text.trim()),
    ...(project && kind === "code" && { project: project.id, runner: "This Mac" }), schedule: readSchedule(text), connections,
  }
}
