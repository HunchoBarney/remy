import { keptChoice } from "../../nav"
import { live, type Agent, type Entry, type Plan, type Request, type Thread, type Told, type Work } from "@/work/model"
import { agentOf, stateWords } from "../../bits"
import type { Pane } from "../../pane"
import type { Place } from "../../route"

export type Look = "asks" | "works" | "failed" | "rests"
/** One line in the sidebar: a goal with its plan and team, or a single task. */
export interface Goal {
  id: string
  title: string
  project: string
  plan?: Plan
  /** The conversation he has about it, or the one its plan was written in. */
  lead?: Thread
  /** Everything working for it, the lead with them unless it only wrote the plan. */
  team: Thread[]
  /** What waits for him, longest first, then drafts that no longer do but still hold his words. */
  asks: Request[]
  state: Look
  at: number
  since?: number
  unread: boolean
  pinned?: boolean
}
/** `thread` is left out for an agent whose work hasn't started, or can't until he says so. */
export interface AgentRow {
  id: string; thread?: Thread; name: string; says: string; since?: number; look: Look
  /** The heading it is under, which is that of whoever started it. */
  group: "asks" | "works" | "rests"
  /** How many above it here started it, one by the other. */
  depth: number
  /** Its task, where the name is the bot's. */
  task?: string
  /** Its bot, where the name is the task's. */
  bot?: Agent
}

const rank = { asks: 0, works: 1, failed: 2, rests: 2 }
const going = (t: Thread) => t.state === "running" || t.state === "queued"
const read = new WeakMap<Thread[], { of: unknown[]; goals: Goal[] }>()
let last: Goal[] = []
const alike = (a: unknown, b: unknown) => Object.is(a, b) || (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((one, i) => Object.is(one, b[i])))

/** Everything in his projects, each piece of work in one goal. A goal nothing changed in is the same object as before, so its row doesn’t redraw. */
export function goalsOf(work: Work): Goal[] {
  const of = [work.plans, work.requests]
  const known = read.get(work.threads)
  if (known && alike(known.of, of)) return known.goals
  const byId = new Map(work.threads.map((t) => [t.id, t]))
  const above = (t: Thread) => { const parent = t.parent && !t.detached ? byId.get(t.parent) : undefined; return parent?.project ? parent : undefined }
  const below = new Map<string, Thread[]>()
  for (const t of work.threads) { const parent = above(t); if (parent) below.set(parent.id, [...(below.get(parent.id) ?? []), t]) }
  const under = (t: Thread): Thread[] => (below.get(t.id) ?? []).flatMap((child) => [child, ...under(child)])
  const plans = work.plans ?? []
  const planned = new Set(plans.flatMap((p) => [p.thread, ...p.pieces.map((piece) => piece.thread)]))
  const goal = (id: string, title: string, project: string, first: Thread[], lead?: Thread, plan?: Plan): Goal => {
    const team = [...new Set(first.flatMap((t) => [t, ...under(t)]))]
    const requests = work.requests.filter((r) => team.some((t) => t.id === r.thread)), open = requests.filter((r) => !r.closed)
    const starts = team.flatMap((t) => (live(t.state) && t.started_at) || [])
    const works = team.some(going) || plan?.state === "drafting" || plan?.pieces.some((p) => p.state === "going")
    const failed = plan ? plan.state === "failed" || plan.pieces.some((p) => p.state === "failed" || p.state === "blocked") : lead?.state === "failed"
    return {
      id, title, project, plan, lead, team, asks: [...open.sort((a, b) => a.at - b.at), ...requests.filter((r) => r.closed)],
      state: open.length || team.some((t) => t.state === "needs_you") ? "asks" : works ? "works" : failed ? "failed" : "rests",
      at: Math.max(plan?.at ?? 0, ...team.map((t) => t.at)), since: starts.length ? Math.min(...starts) : undefined, unread: Boolean(lead?.unread), pinned: lead?.pinned,
    }
  }
  const all = [
    ...plans.map((p) => goal(p.id, p.title, p.project, p.pieces.flatMap((piece) => byId.get(piece.thread ?? "") ?? []), byId.get(p.thread ?? ""), p)),
    ...work.threads.filter((t) => t.project && !planned.has(t.id) && !above(t)).map((t) => goal(t.id, t.title, t.project!, [t], t)),
  ].sort((a, b) => rank[a.state] - rank[b.state] || b.at - a.at)
  const before = new Map(last.map((g) => [g.id, g]))
  last = all.map((g) => { const was = before.get(g.id); return was && Object.entries(g).every(([key, value]) => alike(value, was[key as keyof Goal])) ? was : g })
  read.set(work.threads, { of, goals: last })
  return last
}

/** One agent with one task, whose work is the goal. */
export const alone = ({ plan, team }: Goal) => !plan && team.length === 1
export const goalPlace = (goal: Goal): Place => ({ area: "code", page: goal.plan ? "goal" : "chat", id: goal.id })
export type Tab = "live" | Pane
const tabs: string[] = ["live", "changes", "tests", "terminal", "pull"] satisfies Tab[]
/** One agent beside its goal. The lead's own conversation is the goal's, so its work has an address of its own. */
export const agentPlace = (goal: Goal, thread: Thread, tab: Tab = "live"): Place => ({ area: "code", page: tab === "live" && (thread !== goal.lead || alone(goal)) ? "chat" : tab, id: thread.id })
/** What an address opens: a goal, and one of its agents beside it. */
export function openAt(goals: Goal[], { page = "", id }: Place): { goal?: Goal; agent?: Thread; tab?: Tab } {
  if (!id) return {}
  if (page === "goal") return { goal: goals.find((g) => g.id === id) }
  if (page !== "chat" && !tabs.includes(page)) return {}
  const goal = goals.find((g) => g.lead?.id === id) ?? goals.find((g) => g.team.some((t) => t.id === id))
  if (!goal || (page === "chat" && goal.lead?.id === id && !alone(goal))) return { goal }
  return { goal, agent: goal.team.find((t) => t.id === id), tab: page === "chat" ? "live" : page as Tab }
}
/** The box that ⌘J goes to there, by the name its words are kept under. */
export function boxAt(work: Work, place: Place) {
  if (!place.page) return work.projects.length ? "code" : undefined
  const { goal, agent } = openAt(goalsOf(work), place)
  return agent ? "thread:" + agent.id : goal && boxOf(goal)
}
/** The conversation that speech goes to there: the agent he has open, or the one a goal is talked about in. */
export function heardAt(work: Work, place: Place) {
  const { goal, agent } = openAt(goalsOf(work), place)
  return agent?.id ?? (goal && !goal.plan ? goal.lead?.id : undefined)
}
/** Whether its plan is still being made, so what he types is for Remy and not for a team. */
export const drafted = ({ plan }: Goal) => plan?.state === "drafting" || plan?.state === "ready" || plan?.state === "failed"
export const planBox = (goal: Goal) => "plan:" + goal.id
export const boxOf = (goal: Goal) => (drafted(goal) ? planBox(goal) : goal.plan ? "goal:" + goal.id : "thread:" + goal.lead!.id)

/** Who does the work. The lead is the conversation, so it isn't in the list beside it as well. */
export const workers = (goal: Goal) => (goal.plan || alone(goal) ? goal.team : goal.team.filter((t) => t !== goal.lead))
/** Whether the side pane is open. */
export const sideOpen = keptChoice<boolean>("remy.create.pane", true, (v): v is boolean => typeof v === "boolean")
/** Whether one of them has made anything to show beside its conversation. */
export const made = (t: Thread) => Boolean(t.pull || t.added || t.removed)
/** Everything one of them started, which stops with it. */
export const started = (goal: Goal, id: string): Thread[] => goal.team.filter((t) => t.parent === id && !t.detached).flatMap((t) => [t, ...started(goal, t.id)])
/** Whether no bot has more than one task here, so its name says which work is meant. Tasks that wait or have ended count too, so nothing changes its name when work ends. */
export const oneEach = (goal: Goal) => {
  const { plan, team } = goal
  if (!plan) return alone(goal)
  const bots = [...team.map((t) => t.agent), ...plan.pieces.filter((p) => !team.some((t) => t.id === p.thread)).map((p) => p.agent)]
  return new Set(bots).size === bots.length
}
/** What one of them is called there: the bot, where that says which work is meant, or its task. The lead's task is the goal itself, so it goes by its bot. */
export const agentName = (work: Work, goal: Goal, thread: Thread) => (thread === goal.lead || oneEach(goal) ? agentOf(work, thread.agent)?.name ?? "Someone" : thread.title)
type Own = Omit<AgentRow, "depth">
/** Helpers right under whoever started them, and all of them where the one that needs him most belongs. */
function tree(rows: Own[]): AgentRow[] {
  const ids = new Set(rows.map((r) => r.thread?.id))
  const parent = (r: Own) => (r.thread?.parent && !r.thread.detached && ids.has(r.thread.parent) ? r.thread.parent : undefined)
  const below = new Map<string | undefined, Own[]>()
  for (const r of rows) below.set(parent(r), [...(below.get(parent(r)) ?? []), r])
  const walk = (r: Own, depth: number): AgentRow[] => [{ ...r, depth }, ...(r.thread ? below.get(r.thread.id) ?? [] : []).flatMap((child) => walk(child, depth + 1))]
  const order = { asks: 0, works: 1, rests: 2 }
  return (below.get(undefined) ?? []).map((r) => {
    const all = walk(r, 0), group = all.reduce((most, one) => (order[one.group] < order[most] ? one.group : most), r.group)
    return all.map((one) => ({ ...one, group }))
  }).sort((a, b) => order[a[0].group] - order[b[0].group]).flat()
}
/** One line each. In a plan where every bot has its own work the line is the bot; where one bot has several it is the task, and a bot that only waits has a line for the first it will do. */
export function agentRows(work: Work, goal: Goal): AgentRow[] {
  const { plan, asks } = goal, team = workers(goal)
  const byBot = oneEach(goal)
  const latest = (bot: string) => team.filter((t) => t.agent === bot).sort((a, b) => Number(live(b.state)) - Number(live(a.state)) || b.at - a.at)[0]
  const bot = (id: string) => agentOf(work, id)?.name ?? "Someone"
  const rows = tree((byBot ? [...new Set(team.map((t) => t.agent))].map(latest) : team).map((thread): Own => {
    const helpers = going(thread) ? 0 : team.filter((t) => t.parent === thread.id && live(t.state)).length
    const look: Look = thread.state === "needs_you" || asks.some((r) => r.thread === thread.id && !r.closed) ? "asks" : going(thread) || helpers ? "works" : thread.state === "failed" ? "failed" : "rests"
    const words = thread.stopping ? "Stopping" : helpers ? `Waiting for ${helpers} ${helpers === 1 ? "helper" : "helpers"}`
      : thread.step ?? (thread.state === "queued" ? "Waiting to start" : thread.state === "running" ? "Thinking" : thread.result ?? (thread.state && thread.state !== "done" ? stateWords[thread.state] : ""))
    const name = agentName(work, goal, thread), says = words === name || words === thread.title ? "" : words
    return { id: byBot ? thread.agent : plan?.pieces.find((p) => p.thread === thread.id)?.id ?? thread.id, thread, name, ...(name === thread.title ? { bot: agentOf(work, thread.agent) } : { task: thread.title }), look, group: look === "failed" ? "rests" : look, says, since: live(thread.state) ? thread.started_at : helpers ? undefined : thread.at }
  }).sort((a, b) => (a.group !== b.group ? rank[a.group] - rank[b.group] : a.group === "rests" ? (b.since ?? 0) - (a.since ?? 0) : (a.since ?? 9e15) - (b.since ?? 9e15))))
  const waits = (plan?.pieces ?? []).filter((p) => p.state === "waiting" && !team.some((t) => t.agent === p.agent))
  const first = (bot: string) => { const his = waits.filter((p) => p.agent === bot); return his.find((p) => !his.some((q) => p.after.includes(q.id))) }
  const next = (plan?.pieces ?? []).filter((p) => (p.state === "blocked" && !team.some((t) => t.id === p.thread)) || (p.state === "waiting" && p === first(p.agent)))
  return [...rows, ...next.map((p): AgentRow => ({ id: byBot ? p.agent : p.id, name: byBot ? bot(p.agent) : p.title, ...(!byBot && { bot: agentOf(work, p.agent) }), says: p.state === "blocked" ? "Can’t start: " + (p.reason ?? p.title) : byBot ? "Next: " + p.title : "Waiting to start", group: "rests", depth: 0, look: p.state === "blocked" ? "failed" : "rests" }))]
}

/** What still waits for its turn, with all of his words where they are here. */
export const waiting = (entries: Entry[], held: Thread["held"] = []) => held.map(({ run, text }) => {
  const entry = entries.find((e) => e.kind === "you" && e.run === run)
  return entry?.kind === "you" ? { run, text: entry.text, files: entry.files, whole: true } : { run, text, whole: false }
})
/** The conversation without what still waits, which is above the box instead. */
export const spoken = (entries: Entry[], held?: Thread["held"]) =>
  held?.length ? entries.filter((e) => e.kind !== "you" || !held.some(({ run }) => run === e.run)) : entries

export type Said = { at: number; id: string } & ({ kind: "entry"; entry: Entry } | { kind: "told"; told: Told } | { kind: "event"; what: "Started" | "Finished" | "Couldn’t finish" | "Stopped"; threads: Thread[] })
const ends = { done: "Finished", failed: "Couldn’t finish", stopped: "Stopped" } as const
/** What the brain puts before a goal it has Remy plan, which he didn't write. */
const DRAFT = "Plan this goal:\n"
/** The conversation about a goal, with what its team did in between. Things that happen together are one line. */
export function conversation(entries: Entry[], goal: Goal, told: Told[] = []): Said[] {
  const ours = told.filter((one) => one.project === goal.project && one.targets.some((t) => goal.team.some(({ id }) => id === t.thread)))
  /** What he told several is one line here, not a second one in the lead's own words. */
  const line = (text: string) => text.replace(/\s+/g, " ").trim()
  const same = (text: string, told: string) => (told.endsWith("…") ? line(text).startsWith(line(told.slice(0, -1))) : line(text) === line(told))
  const again = (e: Entry) => e.kind === "you" && ours.some((one) => one.targets.some((t) => t.thread === goal.lead?.id) && Math.abs(one.at - e.at) < 60_000 && same(e.text, one.text))
  const all: Said[] = [
    ...entries.filter((e) => e.kind !== "request" && e.kind !== "team" && !again(e)).map((entry): Said => ({ at: entry.at, id: entry.id, kind: "entry", entry: entry.kind === "you" && goal.plan && entry.text.startsWith(DRAFT) ? { ...entry, text: entry.text.slice(DRAFT.length) } : entry })),
    ...ours.map((one): Said => ({ at: one.at, id: "t" + one.id, kind: "told", told: one })),
    ...goal.team.filter((t) => t !== goal.lead).flatMap((t): Said[] => [
      ...(t.started_at ? [{ at: t.started_at, id: "s" + t.id, kind: "event" as const, what: "Started" as const, threads: [t] }] : []),
      ...(t.state && t.state in ends ? [{ at: t.at, id: "e" + t.id, kind: "event" as const, what: ends[t.state as keyof typeof ends], threads: [t] }] : []),
    ]),
  ].sort((a, b) => a.at - b.at)
  return all.reduce<Said[]>((lines, line) => {
    const last = lines.at(-1)
    if (last?.kind === "event" && line.kind === "event" && last.what === line.what && line.at - last.at < 90_000) return [...lines.slice(0, -1), { ...last, threads: [...last.threads, ...line.threads] }]
    return [...lines, line]
  }, [])
}

export function spentOn(threads: Thread[], plan?: Plan) {
  const missing = new Set(plan?.pieces.flatMap((piece) => piece.thread ?? []))
  let tokens = 0, runs = 0, reported = 0, counting = false
  for (const { id, spent } of threads) {
    missing.delete(id)
    if (!spent) { counting = true; continue }
    tokens += spent.tokens
    runs += spent.runs
    reported += spent.reported
  }
  return { tokens, runs, reported, counting, missing: missing.size, more: missing.size > 0 || counting || reported < runs }
}
export const short = (n: number) => (n < 1000 ? String(n) : n < 999_500 ? Math.round(n / 1000) + "k" : (n / 1_000_000).toFixed(1) + "M")
