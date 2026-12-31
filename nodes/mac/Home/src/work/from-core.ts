import type { RemyState } from "@/bridge/client"
import type { ActivityItem, ConnectedApp, Did as Recorded, Task, TaskList } from "@/bridge/types"
import type { Agent as CoreAgent, Contact, ContactDraft, CoreEvent, CoreFile, CoreKind, CoreObjects, HostedRunUsage, Instruction, Issue as CoreIssue, IssuePriority, IssueState as CoreIssueState, Plan as CorePlan, Project as CoreProject, Request as CoreRequest, Result, ReviewView, Run, Runner, Thread as CoreThread } from "../../../../../brain/src/core-contract"
import { hostedReplyRun, hostedRunUsage, personalHostedChat } from "../../../../../brain/src/core/hosted-usage"
import { computerLabels, deviceRunner, distinctNames, pairs } from "@/lib/computer-names"
import { doneRows } from "@/lib/did"
import { dueAt } from "@/lib/format"
import { stepTitle } from "@/lib/tool-words"
import { accessOf, kindOf, roleOf } from "./agents"
import type { Copy } from "./copy"
import { CONTACTS, DELETE, FILES, PLAN, STOP_PICKED, TELL } from "./features"
import type { Agent, Attempt, Coder, Computer, Connection, Did, Entry, FileInfo, Invite, Issue, IssueState, Plan, Project, Pull, Request, RequestKind, SavedContact, ScheduledRun, Spent, Step, Thread, Told, Work } from "./model"

export interface Lookup {
  get<K extends CoreKind>(kind: K, id: string | undefined): CoreObjects[K] | undefined
  removing?: Copy["removing"]
  has?: Copy["has"]
}
/** What a run is doing this moment, which the brain sends and never stores. */
export interface Live { log: string; step?: string; text?: string; at: number }

const states: Record<CoreIssueState, IssueState> = { backlog: "backlog", todo: "todo", in_progress: "doing", in_review: "review", done: "done", canceled: "canceled" }
export const coreState = Object.fromEntries(Object.entries(states).map(([core, state]) => [state, core])) as Record<IssueState, CoreIssueState>
export const corePriority: IssuePriority[] = ["none", "low", "medium", "high", "urgent"]
export const active = (run: Run) => run.state === "queued" || run.state === "running" || run.state === "needs_you"

export const project = (p: CoreProject): Project => ({ id: p.id, name: p.name, key: p.prefix, repo: p.repos[0]?.repo, repos: p.repos.map(({ repo, default_branch: branch }) => ({ repo, ...(branch && { branch }) })), path: p.folders[0]?.name, folders: p.folders, branch: p.repos[0]?.default_branch ?? "main" })

/** The start of the id of a computer that signed in for work alone. Every other one is a device of his, or the brain. */
const ADDED = "rnr_"
export const isAdded = (id: string) => id.startsWith(ADDED)
export const computers = (runners: Runner[]): Computer[] => runners.filter((r) => isAdded(r.id)).sort((a, b) => a.created_at - b.created_at)
  .map((r) => ({ id: r.id, name: r.name, ...(r.nickname && { nickname: r.nickname }), kind: r.kind === "cloud" ? "cloud" : "pc", online: r.online, engines: r.engines, parallel: r.parallel, seen_at: r.seen_at, added_at: r.created_at }))
export const coders = (runners: Runner[], devices: NonNullable<RemyState["devices"]> = []): Coder[] => {
  const added = computers(runners).map((c) => ({ ...c, pc: c.kind === "pc" }))
  const linked = pairs(devices.map((d) => ({ d })), added)
  const labels = computerLabels(devices, added, linked)
  for (const d of devices) {
    if (!d.nickname) continue
    const label = labels.get(d.id)!
    labels.set(deviceRunner(d.id), label)
    const paired = linked.get(d.id)
    if (paired) labels.set(paired.id, label)
  }
  const list = runners.flatMap((r) => (r.kind !== "brain" && r.engines.length ? [{ id: r.id, name: labels.get(r.id) ?? r.name, kind: r.kind, online: r.online, ...(r.files && { files: r.files }), at: r.created_at }] : []))
  const display = distinctNames(list)
  return list.sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1)).map(({ at: _, ...coder }) => ({ ...coder, name: display(coder.id, coder.name) }))
}
/** Whether work given to this bot in this project is coding, and so needs a computer of his. */
export const codes = (project?: Project, agent?: Agent) => Boolean(project?.repo || project?.folders?.length) && (agent?.kind === "lead" || agent?.kind === "code")
/** Said when coding work has no computer to run on. Wherever it shows, Add a device is beside it. */
export const NO_CODER = "None of your computers is set up for coding yet."
export const OPEN_FOLDER = "Open this project’s folder in Remy on the selected Mac."
export function takes(coder: Coder, project?: Project) {
  if (!coder.offered) return Boolean(project?.repo || project?.folders?.some((f) => f.runner === coder.id))
  return project?.folders?.some((f) => {
    const offer = coder.offered?.find((o) => o.folder === f.folder)
    const repo = offer?.repo ?? f.repo
    return f.runner === coder.id && offer && (!project.repo || !repo || repo.toLowerCase() === project.repo.toLowerCase())
  }) ?? false
}
/** Said when the project is only a folder on another computer. */
export const NO_REPO = "That computer needs a repository for this project. Add one in Create."
/** Why coding work can't start on this computer, if it can't. */
export const refusal = (coder?: Coder, project?: Project) => (!coder ? NO_CODER : takes(coder, project) ? undefined : coder.offered ? OPEN_FOLDER : NO_REPO)

export function subscription(runners: Runner[], online: boolean): NonNullable<Work["subscription"]> {
  if (!online) return { macs: [], problem: "Reconnect to Remy to check your ChatGPT plan." }
  const connected = runners.filter((r) => r.kind === "mac" && r.online && r.engines.includes("codex"))
  const macs = connected.filter((r) => r.codex === "managed").map((r) => r.id)
  if (macs.length) return { macs, offers: Object.fromEntries(connected.map((r) => [r.id, r.folders ?? []])) }
  if (connected.some((r) => r.codex === "limited")) return { macs, problem: "Check Usage in ChatGPT. If your limit resets, disconnect and sign in again on your Mac." }
  if (connected.some((r) => r.codex === "refused")) return { macs, problem: "Codex access couldn’t be verified. Reconnect on your Mac with token sharing enabled." }
  return { macs, problem: "You need a ChatGPT plan with Codex access and token sharing enabled." }
}

export function available({ coders, subscription }: Work, agent?: Agent, project?: string) {
  if (!subscription) return coders
  const pinned = agent && agent.id !== "remy"
  return coders.filter((c) => subscription.macs.includes(c.id) && (!pinned || agent.runner_id === c.id && agent.project === project))
    .map((c) => ({ ...c, offered: subscription.offers?.[c.id] ?? [] }))
}

export function botMac(work: Work, project?: string, agent?: Agent) {
  const at = work.projects.find((p) => p.id === project)
  return coderFor(available(work, agent, project).filter((c) => takes(c, at)), at)?.id
}
/** Where coding work goes until he picks: the bot's own computer, else one that has the project, else one that's online. After the bot's own, this is the order of `device()` in the brain, so Chat picks the same one. */
export function coderFor(coders: Coder[], project?: Project, agent?: Agent): Coder | undefined {
  const has = (c: Coder) => c.offered ? Number(takes(c, project)) : Number(project?.folders?.some((f) => f.runner === c.id) ?? false)
  return coders.find((c) => c.id === agent?.runner_id && takes(c, project)) ?? [...coders].sort((a, b) => has(b) - has(a) || Number(b.online) - Number(a.online))[0]
}

export const contact = ({ revision: _, created_at: _c, updated_at: _u, ...card }: Contact): SavedContact => card
/** All of a contact as it is written, with its picture itself. */
export const contactDraft = ({ name, title, company, emails, phones, birthday, address, notes, accounts }: Omit<SavedContact, "id">, photo?: string): ContactDraft => ({ name, title, company, emails, phones, birthday, address, notes, accounts, ...(photo && { photo }) })

export function agent(a: CoreAgent, from: Lookup): Agent {
  const kind = kindOf(a)
  return {
    id: a.id, name: a.name, face: kind === "lead" ? -1 : a.avatar % 6, kind, role: roleOf(kind, from.get("project", a.project)?.name), instructions: a.instructions,
    project: a.project, schedule: a.schedule, runner: a.runner && from.get("runner", a.runner)?.name, runner_id: a.runner, paused: a.paused,
    ...(a.deleted && { deleted: true as const }), asks: a.ask_always ? "always" : a.ask_first && "scheduled", read_only: a.read_only, ...((a.read_only || (a.tools !== "all" && !a.tools.includes("code"))) && { no_code: true as const }), sees: a.tools === "all" || a.tools.includes("tasks") || a.tools.includes("calendar") ? (a.glance ? "titles" : "all") : undefined,
  }
}

const number = (url = "") => Number(/\/(?:pull|merge_requests)\/(\d+)/.exec(url)?.[1] ?? 0)
/** `all`: a later run that reports the same one again doesn't make it younger. */
function pull(result: Result, all = [result]): Pull {
  const { state = "open", checks } = result.pull_request ?? {}
  return { number: number(result.url), title: result.title, body: result.summary, state, url: result.url, at: Math.min(...all.filter((r) => r.kind === result.kind && r.url === result.url).map((r) => r.created_at)), checks: checks ? [{ name: "Checks", state: ({ pending: "running", passing: "pass", failing: "fail" } as const)[checks] }] : [] }
}
const newest = <T extends { updated_at: number }>(rows: T[]) => rows.reduce<T | undefined>((best, row) => (best && best.updated_at >= row.updated_at ? best : row), undefined)

/** Whether a diff is of where its thread works now, whose id is that of the run it began with. Undefined until the runs that tell are here. */
export function isHere({ workspace, runner }: CoreThread, { run: id }: Pick<Result, "run">, from: Lookup): boolean | undefined {
  const run = from.get("run", id), began = from.get("run", workspace?.id), where = workspace?.runner ?? runner
  if (run && where && run.runner !== where) return false
  if (!workspace) return run && true
  return id === workspace.id || (run && began && run.created_at >= began.created_at)
}

/** What is changed where a thread works now, as the latest run with any left it. News of an earlier one can arrive after that. */
export function changesOf(t: CoreThread, results: Result[], from: Lookup): Result | undefined {
  const at = (result: Result) => from.get("run", result.run)?.created_at ?? 0
  return results.filter((r) => r.kind === "diff" && isHere(t, r, from)).reduce<Result | undefined>((best, r) => best && (at(best) - at(r) || best.updated_at - r.updated_at) >= 0 ? best : r, undefined)
}

/** What one task's runs used. Those that went on in one conversation each report all of it so far, so its highest total counts once. */
export function spent(runs: Run[], attempts?: Attempt[]): Spent {
  const totals = new Map<string, NonNullable<Attempt["report"]>>()
  let started = 0, reported = 0, conversations = 0
  for (const { id, usage, runner, started_at, created_at, state, parent, stopping, lost } of runs) {
    const session = usage?.session
    if (started_at == null && !session && !usage?.input && !usage?.output) continue
    started++
    const attempt: Attempt = {
      at: started_at ?? created_at, state, stopping, lost, helper: !!parent,
      cents: session || runner === "brain" ? usage?.cents : undefined,
      source: runner === "brain" ? "Remy server" : runner ? "Computer" : undefined,
      unscoped: !!usage && !session && runner !== "brain",
    }
    attempts?.push(attempt)
    // A computer that doesn't name the conversation may have counted earlier runs too.
    if (!usage || attempt.unscoped) continue
    const tokens = usage.input + usage.output
    // The brain writes zeros when a model didn't say, and no run that worked used none.
    if (runner === "brain" && !tokens) continue
    reported++
    const key = session ? "session:" + session : "run:" + id
    const best = totals.get(key)
    const { input, output, cached } = usage
    const conversation = session ? best?.conversation ?? ++conversations : undefined
    const report: NonNullable<Attempt["report"]> = { input, output, cached, conversation, counted: false }
    attempt.report = report
    if (!best || tokens > best.input + best.output ||
      (input === best.input && output === best.output && best.cached == null && cached != null)) {
      if (best) best.counted = false
      report.counted = true
      totals.set(key, report)
    }
  }
  let input = 0, output = 0, cached: number | undefined = 0
  for (const usage of totals.values()) {
    input += usage.input
    output += usage.output
    cached = cached != null && usage.cached != null && usage.cached <= usage.input ? cached + usage.cached : undefined
  }
  return { tokens: input + output, runs: started, reported, ...(reported && { breakdown: { input, output, cached } }) }
}

/** Whether he can ask to merge this thread's pull request, which its computer does when it `merges`. */
function mergeOf(t: CoreThread, pull: Result | undefined, all: Run[], last: Run | undefined, from: Lookup): Thread["merge"] {
  const runner = from.get("runner", t.workspace?.runner), url = pull?.url
  if (!url || !runner?.merges || t.read_only || (pull.pull_request?.state ?? "open") !== "open") return undefined
  const why = last?.merge === url && (last.state === "failed" || last.state === "stopped") ? last.reason : undefined
  return { state: all.some((r) => r.merge === url && active(r)) ? "asking" : all.some(active) ? "busy" : runner.online ? "ready" : "offline", ...(why && { why }) }
}

export function reviewOf(t: CoreThread, runs: Run[], from: Lookup) {
  let latest: Run | undefined, had = false
  for (const run of runs) {
    if (run.merge || run.runner !== t.workspace?.runner || (run.started_at === undefined && run.verification === undefined && run.test_pass === undefined) || !isHere(t, { run: run.id }, from)) continue
    had ||= run.verification !== undefined || run.test_pass !== undefined
    if (!latest || run.created_at > latest.created_at) latest = run
  }
  return { latest, had }
}

/** The runs that wait for his yes before they start. */
export const asking = (requests: CoreRequest[]) => new Set(requests.flatMap((r) => (r.state === "open" && r.run && r.id.startsWith(r.run + ":start") ? [r.run] : [])))

/** `whole`: `all` are all it has. `asked`: the runs that wait for his yes to start, which the core still calls queued. */
export function thread(t: CoreThread, every: Run[], results: Result[], live: ReadonlyMap<string, Live>, from: Lookup, unread: boolean, whole: boolean, asked?: ReadonlySet<string>, offline = false, reviews?: ReadonlyMap<string, ReviewView>): Thread {
  // Words he took back before they were read say nothing about the work, unless there was no other.
  const began = every.filter((r) => r.merge || r.state !== "stopped" || r.started_at), all = began.some((r) => !r.merge) ? began : every
  // One that merges is no part of the work, but while it goes on or once it failed, that is what is to say.
  const runs = all.filter((r) => !r.merge)
  const latest = (rows: Run[]) => rows.reduce<Run | undefined>((best, row) => best && best.created_at >= row.created_at ? best : row, undefined)
  const attempts: Attempt[] | undefined = whole && (t.project || t.parent) ? [] : undefined
  const last = latest(all), work = newest(runs.filter(active)) ?? latest(runs)
  /** What it is on for others or for him. Words he has wait behind it say nothing about that yet. */
  const whose = newest(runs.filter((r) => active(r) && (r.sent || r.state !== "queued"))) ?? runs.filter((r) => active(r)).sort((a, b) => a.created_at - b.created_at)[0] ?? latest(runs)
  const waits = t.state === "queued" ? all.find((r) => r.state === "queued" && !r.stopping && asked?.has(r.id)) : undefined
  const run = waits ?? newest(all.filter((r) => active(r) && r.state !== "queued")) ?? newest(all.filter(active)) ?? (last?.state === "failed" ? last : work)
  const going = run && active(run)
  const takes = runs.filter((r) => active(r) && r.sent && !r.stopping).sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? 1 : -1))[0]
  // What an agent asked of it, or what it owes, isn't his to take back.
  const held = !takes ? [] : runs.filter((r) => r.state === "queued" && !r.sent && !r.stopping && !r.parent && !r.scheduled).sort((a, b) => a.created_at - b.created_at)
  const runner = from.get("runner", run?.runner ?? t.runner ?? t.workspace?.runner)
  const made = newest(results.filter((r) => r.kind === "pull_request"))
  const change = changesOf(t, results, from), diff = change?.stats?.files === 0 ? undefined : change
  const review = reviewOf(t, runs, from)
  const saved = review.latest?.verification
  const available = !offline && from.get("runner", review.latest?.runner)?.online === true
  const liveReview = available && review.latest ? reviews?.get(review.latest.id) : undefined
  const observed = liveReview?.[0] === review.latest?.runner ? liveReview?.[1] : undefined
  const verification = observed ?? (review.latest?.test_pass || saved?.startsWith("Configured test passed ") ? "Checkout evidence unavailable. Tests not verified."
    : saved ?? (review.had ? "Earlier test result superseded." : undefined))
  const agent = from.get("agent", t.agent)
  const model = t.model ?? agent?.model, effort = t.effort ?? agent?.effort
  const step = !run ? undefined : run.stopping ? "Stopping" : run.lost ? (runner?.name ?? "Its computer") + " is offline" : run.state === "running" ? run.merge ? "Checking the pull request" : live.get(run.id)?.step : run.reason
  return {
    ...((model || effort) && { retryPolicy: { model, effort } }),
    id: t.id, title: t.title, agent: t.agent, at: t.last_at, state: waits ? "needs_you" : t.state === "idle" ? undefined : t.state, step: step && stepTitle(step, "started"), started_at: going && !waits ? run.started_at ?? run.created_at : undefined,
    parent: t.parent, project: t.project, branch: t.workspace?.branch, issue: t.issue, about: t.about, pull: made && pull(made, results), merge: mergeOf(t, made, all, last, from), added: diff?.stats?.added, removed: diff?.stats?.removed,
    diff: diff && { revision: diff.revision, full: !!diff.full, title: diff.title, workspace: t.workspace?.id, ...(diff.unavailable && { unavailable: true }) },
    ...(verification && { verification }),
    detached: !!t.parent && !!whose && (!whose.parent || (from.get("run", whose.parent)?.thread ?? t.parent) !== t.parent),
    ...(takes && { run: takes.id }), stopping: run?.stopping, ...(run?.cut && { cut: latest(every.filter((r) => !r.merge))!.id }), ...(run?.lost && { lost: true }),
    spent: whole ? spent(every.filter((r) => !r.merge), attempts) : undefined, attempts,
    result: newest(results.filter((r) => r.kind !== "diff"))?.title,
    ...(runner && runner.kind !== "brain" && { runner: runner.name, runner_id: runner.id }), ...(unread && { unread }),
    ...(t.effort && { effort: t.effort }), ...(t.read_only && { looks: true as const }), ...(takes && { looking: takes.access === "read" }), ...(t.pinned && { pinned: true }), ...(held.length && { held: held.map((r) => ({ run: r.id, text: r.title })) }),
  }
}

export const told = (i: Instruction): Told => ({ id: i.id, project: i.project, at: i.created_at, text: i.title, targets: i.targets })
export const file = ({ id, name, type, size, text }: CoreFile): FileInfo => ({ id, name, type, size, ...(text && { text }) })
export const plan = ({ id, revision, created_at: at, title, goal, project, state, reason, thread, pieces }: CorePlan, files: CoreFile[] = []): Plan => ({ id, revision, at, title, goal, project, state, reason, thread, ...(files.length && { files: files.map(file) }), pieces })

const kinds: Partial<Record<string, RequestKind>> = { send: "send", merge: "merge", delete: "delete", remove: "delete", buy: "spend", pay: "spend", call: "call", run: "command" }
const ends: Record<Exclude<CoreRequest["state"], "open">, string> = { approved: "Approved without your changes", declined: "You said no", answered: "Already answered", expired: "No answer in time", canceled: "No longer needed" }
export const request = (r: CoreRequest, from: Lookup): Request => ({
  id: r.id, agent: r.agent ?? from.get("thread", r.thread)?.agent ?? "remy", kind: r.kind === "question" ? "question" : r.id.startsWith(r.run + ":start") ? "access" : kinds[r.yes?.split(" ")[0].toLowerCase() ?? ""] ?? "access",
  title: r.title, facts: r.details, yes: r.yes ?? "Approve", questions: r.questions, at: r.created_at, expires_at: r.expires_at, thread: r.thread, issue: r.issue,
  ...(r.mail && { mail: r.mail }), ...(r.state !== "open" && { closed: r.unsent ?? ends[r.state] }), ...(r.unsent && { unsent: true }), ...((r.state === "canceled" || r.state === "expired") && { lapsed: true }),
})

export const issue = (i: CoreIssue, body?: string, events?: CoreEvent[], editable = false): Issue => ({
  id: i.id, key: i.project || i.source ? i.id : "", title: i.title, body: body ?? (i.excerpt || undefined), ...(body === undefined && i.excerpt && { partial: true as const }), state: states[i.state], priority: corePriority.indexOf(i.priority), labels: i.labels,
  assignee: i.assignee === "me" ? "me" : i.assignee?.agent ?? (i.project ? undefined : "me"), project: i.project, parent: i.parent, blocked_by: i.blocked_by.length ? i.blocked_by : undefined,
  threads: i.links.flatMap((l) => (l.kind === "thread" ? [l.id] : [])), due: i.due_day ? dueAt(i.due_day, "") : i.due, remind_at: i.remind_at, at: i.updated_at, source: i.source?.app ?? (i.project ? undefined : "remy"), url: i.source?.url,
  comments: events?.flatMap(({ seq, at, body }) => (body.type === "message" ? [{ id: body.comment ?? i.id + ":" + seq, ...(editable && body.from === "me" && { seq }), by: body.from === "me" ? "me" : body.agent, name: body.name, at, text: body.text }] : [])),
})

export const connections = (apps: ConnectedApp[], agents: CoreAgent[]): Connection[] => apps.flatMap((app) => {
  const accounts = app.accounts?.length ? app.accounts : [{ key: undefined, account: app.account, status: app.status }]
  return accounts.map((a): Connection => {
    const made: Connection = { id: a.key ? app.slug + ":" + a.key : app.slug, slug: app.slug, account_key: a.key, app: app.name, account: a.account ?? "", status: a.status, allowed: {} }
    for (const agent of agents) { const access = accessOf(agent.connections, made); if (access) made.allowed[agent.id] = access }
    return made
  })
})

/** His own to-do apps keep their to-dos; here they sit beside Remy's. A day with no time is its last second, as `hasTime` reads it. */
export const TASK = "task:"
export const isTask = (i: Issue) => i.id.startsWith(TASK)
export const task = (t: Task, lists: TaskList[]): Issue => ({
  id: TASK + t.id, key: "", title: t.title, body: t.notes, state: t.done ? "done" : "todo", priority: { high: 3, medium: 2, low: 1 }[t.priority as "high"] ?? 0,
  labels: [], assignee: "me", threads: [], due: t.due_all_day && t.due !== undefined ? new Date(t.due).setHours(23, 59, 59, 0) : t.due, at: t.due ?? 0, source: lists.find((l) => l.id === t.list)?.source ?? "remy", url: t.url,
})
export const did = (a: ActivityItem): Did => ({ id: a.id, at: a.at, agent: "remy", app: a.app, text: a.text, state: a.verified === false ? "unconfirmed" : undefined, undo: a.undoable, undone: a.undone })
/** A row of the brain's record. A bot copied from today's app keeps its face on what it did before. The record never holds a task's title, so it is read from the task while there is one. */
export function record(row: Recorded, agents: Pick<CoreAgent, "id" | "old_bot">[], from: Lookup): Did {
  const now = (id: string) => agents.find((a) => a.old_bot === id)?.id ?? id
  return { ...row, task: from.get("thread", row.thread)?.title, agent: now(row.agent), item: row.item?.kind === "agent" && row.item.id ? { ...row.item, id: now(row.item.id) } : row.item }
}

/** What he picked for an answered request, with its question when there is more than one to tell apart. */
function answered(r: CoreRequest): string {
  if (r.state !== "answered" || !r.answers) return r.title
  const picked = (r.questions ?? []).flatMap((q) => {
    const choice = r.answers?.[q.id]?.filter(Boolean) ?? []
    if (!choice.length) return []
    const one = choice.join(", ")
    return [q.text === r.title || r.questions?.length === 1 ? one : q.text + " — " + one]
  })
  const said = picked.length ? picked : Object.values(r.answers).flat().filter(Boolean)
  return said.length ? r.title + " — " + said.join(" · ") : r.title
}

/** A step as it is now. What only its beginning said, `was`, stays with it when it ends. */
function stepOf({ at, run, body }: CoreEvent & { body: Extract<CoreEvent["body"], { type: "step" }> }, from: Lookup, was?: Step): Step {
  const command = body.tool === "command" || was?.command, more = body.full || was?.more
  const works = body.state === "started" && run && from.get("run", run)
  return {
    text: stepTitle(body.title, body.state), output: body.detail ?? was?.output, failed: body.state === "failed" || undefined,
    ...(run && (command || more) && { id: { run, step: body.step }, ...(command && { command }), ...(more && { more }), ...(works && active(works) && { going: was?.going ?? at }), ...(body.exit !== undefined && { exit: body.exit }), ...(body.ms !== undefined && { ms: body.ms }) }),
  }
}

/** The commands of a log, each once and in the order they began. */
export function commands(events: CoreEvent[], from: Lookup): Step[] {
  const ran = new Map<string, Step>()
  for (const event of events) if (event.body.type === "step") {
    const { body } = event, key = event.run + ":" + body.step, was = ran.get(key)
    if (was || body.tool === "command") ran.set(key, stepOf({ ...event, body }, from, was))
  }
  return [...ran.values()]
}

/** The runs he stopped from this window. `every` keeps them once they have ended, so their chats go on saying so. */
export class Stops extends Map<string, number> {
  readonly every = new Set<string>()
  override set(run: string, revision: number) {
    this.every.add(run)
    return super.set(run, revision)
  }
  keep(runs: string[]) {
    for (const run of runs) this.every.add(run)
    return runs
  }
}

/** A log as a conversation: his words, theirs, and the work between them folded into one line. `changed` is when the plan written there last changed, `halted` the runs he stopped himself. */
export function entries(events: CoreEvent[], agentName: string, from: Lookup, live: Iterable<[string, Live]>, changed = 0, halted?: ReadonlySet<string>, olderUsage?: ReadonlyMap<string, HostedRunUsage>): Entry[] {
  const out: Entry[] = []
  const chat = from.get("thread", events[0]?.log)
  const personal = personalHostedChat(chat)
  const replies = new Map<string, Extract<Entry, { kind: "say" }>>()
  const steps = new Map<string, { entry: Extract<Entry, { kind: "steps" }>; at: number }>()
  const results = new Map<string, Result>()
  for (const { body } of events) if (body.type === "result") {
    const result = from.get("result", body.result)
    if (result) results.set(result.id, result)
  }
  const diffs = [...results.values()].filter((r) => r.kind === "diff" && r.stats)
  const statsOf = (result: Result) => result.stats ?? newest(diffs.filter((r) => r.run === result.run))?.stats
  /** His words for each run they started that nobody has begun yet. */
  const asked = new Map<string, Extract<Entry, { kind: "you" }>>()
  let loose: Extract<Entry, { kind: "you" }> | undefined, begun = false
  /** His words for a run that was stopped only just now. The brain may queue the same work again in the same moment. */
  let back: { words: Extract<Entry, { kind: "you" }>; run: string; at: number } | undefined
  /** The run whose last step wrote the plan, and when. */
  let wrote: { run?: string; at: number } | undefined
  for (const event of events) {
    const { log, seq, at, run, body } = event
    const id = log + ":" + seq
    const by = from.get("run", run)?.agent ?? agentName
    const last = out.at(-1), said = loose
    loose = undefined
    switch (body.type) {
      case "message":
        if (body.from === "me") {
          const files = (body.files ?? []).flatMap((id) => from.get("file", id) ?? []).map(file), removed = (body.files?.length ?? 0) - files.length
          const words = { id, at, kind: "you" as const, text: body.text, ...(files.length && { files }), ...(removed && { removed }), ...(removed && from.removing?.(log, seq) && { removing: true as const }) }
          out.push(words)
          if (!run) loose = words
        } else if (body.from === "other") out.push({ id, at, kind: "other", name: body.name ?? "Someone else", text: body.text })
        else {
          const reply = { id, at, kind: "say" as const, agent: body.agent ?? by, text: body.text }
          out.push(reply)
          if (personal && chat.id === log && run && hostedReplyRun(event)) replies.set(run, reply)
        }
        break
      case "step": {
        wrote = body.tool === "draft_plan" && body.state === "done" ? { run, at } : undefined
        const key = run + ":" + body.step
        const seen = steps.get(key)
        const item = stepOf({ log, seq, at, run, body }, from, seen?.entry.items[seen.at])
        if (seen) seen.entry.items[seen.at] = item
        else {
          const entry = last?.kind === "steps" && last.agent === by ? last : { id, at, kind: "steps" as const, agent: by, label: "", items: [] }
          if (entry !== last) out.push(entry)
          steps.set(key, { entry, at: entry.items.push(item) - 1 })
        }
        break
      }
      case "child":
        if (last?.kind === "team") last.threads.push(body.thread)
        else out.push({ id, at, kind: "team", text: "", threads: [body.thread] })
        break
      case "request": {
        const asked = from.get("request", body.request)
        if (body.state === "open") out.push({ id, at, kind: "request", request: body.request })
        else if (asked) out.push({ id, at, kind: "notice", text: ({ approved: "You said yes: ", declined: "You said no: ", answered: "You answered: ", expired: "No answer in time: ", canceled: "No longer needed: " })[body.state] + (body.state === "answered" ? answered(asked) : asked.title) })
        break
      }
      case "result": {
        const result = from.get("result", body.result)
        if (result?.shortlist) out.push({ id, at, kind: "shortlist", title: result.title, list: result.shortlist, photos: result.shortlist_photos })
        else if (result && result.kind !== "diff") {
          const stats = result.kind === "pull_request" ? statsOf(result) : undefined
          out.push({ id, at, kind: "made", title: result.title, text: result.summary, url: result.url, ...(result.kind === "pull_request" && { pull: pull(result), ...(stats && { stats }) }) })
        }
        break
      }
      case "run": {
        if (run && body.state === "done" && personal && chat.id === log) {
          const reply = replies.get(run), recorded = reply && from.get("run", run)
          const usage = recorded || from.has?.("run", run) ? hostedRunUsage(recorded, log) : olderUsage?.get(run)
          if (reply && usage) reply.hostedUsage = usage
          replies.delete(run)
        }
        const words = run ? asked.get(run) : undefined
        const again = back && back.at === at && !from.get("run", back.run)?.cut ? back.words : undefined
        const own = said ?? again
        if (run && own && body.state === "queued") {
          own.run = run
          if (own === again) { delete own.unsent; back = undefined }
          if (begun) asked.set(run, own)
        }
        begun = true
        if (run && body.state !== "queued") asked.delete(run)
        if (run && words && body.state === "stopped") { words.unsent = true; back = { words, run, at }; break }
        // When he changes the plan, the brain stops whoever wrote it. He stopped nothing then.
        if (run && run === wrote?.run && body.state === "stopped" && !body.reason && changed > wrote.at && !halted?.has(run)) break
        if (body.state === "failed" || body.state === "stopped") out.push({ id, at, kind: "notice", text: body.reason ?? (body.state === "failed" ? "It couldn’t finish" : "Stopped") })
        break
      }
      case "changed":
        out.push({ id, at, kind: "notice", text: body.what })
    }
  }
  for (const entry of out) if (entry.kind === "steps") {
    const { items: [first, ...more], items } = entry
    const failed = items.filter((item) => item.failed).length
    entry.label = more.length ? items.length + " steps" + (failed ? `, ${failed} failed` : "") : first.text
  }
  for (const [run, { text, at }] of live) if (text) out.push({ id: "live:" + run, at, kind: "say", agent: from.get("run", run)?.agent ?? agentName, text })
  return out
}

export interface WorkProjectionInput {
  copy: Copy
  state: RemyState
  syncing: boolean
  ended: ReadonlyMap<string, number>
  lives: ReadonlyMap<string, Live>
  reviews?: ReadonlyMap<string, ReviewView>
  shown: ReadonlyMap<string, number>
  unread: (id: string, lastAt: number) => boolean
  whole: (thread: CoreThread) => boolean
  body: (issue: CoreIssue) => string | undefined
  adds: Work["adds"]
  invite?: Invite
  joined?: string
  reminds: boolean
  people: boolean
  contacts: () => SavedContact[]
}

function workers(copy: Copy, ended: ReadonlyMap<string, number>) {
  const asked = new Set(copy.all("request").filter((r) => r.state === "open").map((r) => r.run))
  return copy.all("run").filter(active).map((run) => {
    const thread = copy.get("thread", run.thread)
    const parents: string[] = []
    for (let id = run.parent; id && !parents.includes(id); id = copy.get("run", id)?.parent) parents.push(id)
    if (run.root !== run.id && !parents.includes(run.root)) parents.push(run.root)
    const title = run.parent || !thread ? run.title : thread.title
    const agent = copy.get("agent", run.agent)?.name
    const queued = run.state === "queued"
    const blocked = run.stopping || ended.has(run.id) ? "Stopping" : run.merge ? "Merging" : run.scheduled ? "Scheduled"
      : run.state === "needs_you" || asked.has(run.id) ? "Waiting for your answer"
      : run.lost || (run.sent && !copy.get("runner", run.runner)?.online) ? "Offline"
      : !run.sent && !queued ? "Unavailable" : undefined
    return { id: run.id, revision: run.revision, project: thread?.project, parents, queued, blocked, title: agent ? agent + " · " + title : title }
  })
}

export function lastScheduledRuns(runs: Run[]): Record<string, ScheduledRun> {
  const recent = new Map<string, ScheduledRun>()
  for (const { agent, state, scheduled, parent, merge, started_at, ended_at } of runs) {
    if (!scheduled || parent || merge || started_at === undefined || ended_at === undefined) continue
    if (state !== "done" && state !== "failed" && state !== "stopped") continue
    if ((recent.get(agent)?.at ?? -Infinity) < ended_at) recent.set(agent, { at: ended_at, state })
  }
  return Object.fromEntries(recent)
}

/** Projects a Copy + client state into the reactive Work snapshot consumed by Home views. */
export function projectWork({ copy, state, syncing, ended, lives, reviews, shown, unread, whole, body, adds, invite, joined, reminds, people, contacts }: WorkProjectionInput): Work {
  const group = <T extends { thread: string }>(rows: T[]) => {
    const by = new Map<string, T[]>()
    for (const row of rows) { const held = by.get(row.thread); if (held) held.push(row); else by.set(row.thread, [row]) }
    return by
  }
  const savedRuns = copy.all("run")
  const runs = group(savedRuns.map((run) => (ended.has(run.id) ? { ...run, state: "stopped" as const, reason: undefined, stopping: undefined, lost: undefined } : run)))
  const results = group(copy.all("result")), asked = asking(copy.all("request"))
  const over = new Map([...ended.keys()].map((id) => copy.get("run", id)!).map(({ thread: id }) => [id, runs.get(id)!.find(active)?.state ?? "stopped" as const]))
  const sent = new Map<string, CoreFile[]>()
  for (const file of copy.all("file").sort((a, b) => a.created_at - b.created_at)) sent.set(file.parent, [...(sent.get(file.parent) ?? []), file])
  const agents = copy.all("agent").sort((a, b) => Number(b.kind === "remy") - Number(a.kind === "remy") || a.created_at - b.created_at)
  const named = agents.map((a) => agent(a, copy))
  return {
    agents: named.filter((a) => !a.deleted),
    lastScheduledRuns: lastScheduledRuns(savedRuns),
    gone: named.filter((a) => a.deleted),
    projects: copy.all("project").filter((p) => !p.archived).sort((a, b) => a.name.localeCompare(b.name)).map(project),
    threads: copy.all("thread").filter((t) => !t.archived).sort((a, b) => b.last_at - a.last_at)
      .map((t) => thread({ ...t, state: over.get(t.id) ?? t.state }, runs.get(t.id) ?? [], results.get(t.id) ?? [], lives, copy, !shown.has(t.id) && !t.active && unread(t.id, t.last_at), whole(t), asked, state.connection !== "online" || syncing, reviews)),
    archived: copy.all("thread").filter((t) => t.archived).sort((a, b) => b.last_at - a.last_at).map((t) => thread(t, [], [], lives, copy, false, false)),
    requests: copy.all("request").filter((r) => r.state === "open" && !(r.run && ended.has(r.run))).sort((a, b) => b.created_at - a.created_at).map((r) => request(r, copy)),
    closed: copy.all("request").filter((r) => r.state !== "open" && (r.mail?.edit || r.unsent)).map((r) => request(r, copy)),
    issues: [
      ...copy.all("issue").sort((a, b) => b.updated_at - a.updated_at).map((i) => issue(i, body(i), copy.logs.get(i.id)?.events, state.features.includes("issue.comment.update"))),
      ...(state.tasks?.tasks.map((t) => task(t, state.tasks!.lists)) ?? []),
    ],
    connections: connections(state.apps, agents.filter((a) => !a.deleted)),
    did: doneRows(state.did, state.activity, state.features, false).map((row) => ("did" in row ? record(row.did, agents, copy) : did(row.item))),
    moreDid: state.did?.more,
    didError: state.errors["earlier-did"] ?? state.errors["load-did"],
    computers: computers(copy.all("runner")),
    coders: coders(copy.all("runner"), state.devices ?? []),
    subscription: subscription(copy.all("runner"), !syncing && state.connection === "online"),
    codingDevices: Object.fromEntries(copy.all("runner").flatMap(({ id, kind, online, engines, parallel, seen_at, folders }) =>
      kind === "brain" ? [] : [[id, { kind, online, engines, parallel, seen_at, folders: folders?.map(({ folder, name }) => ({ folder, name })) }]])),
    adds,
    invite,
    joined,
    tells: state.features.includes(TELL),
    workers: state.features.includes(STOP_PICKED) ? workers(copy, ended) : undefined,
    deletes: state.features.includes(DELETE),
    reminds,
    contacts: state.features.includes(CONTACTS) && people ? contacts() : undefined,
    told: copy.all("instruction").sort((a, b) => b.created_at - a.created_at).map(told),
    manualPlans: state.features.includes("plan.manual"),
    plans: state.features.includes(PLAN) ? copy.all("plan").sort((a, b) => b.created_at - a.created_at)
      .map((p) => plan({ ...p, pieces: p.pieces.map((piece) => (piece.state === "going" && over.get(piece.thread ?? "") === "stopped" ? { ...piece, state: "stopped" } : piece)) }, sent.get(p.id))) : undefined,
    files: state.features.includes(FILES),
    parallel: Object.fromEntries(copy.all("runner").map((r) => [r.id, r.parallel])),
    offline: state.connection !== "online",
    syncing,
  }
}
