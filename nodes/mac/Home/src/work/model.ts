import type { Contact, ContactDraft, CoreCommand, HostedRunUsage, PlanDraftPiece, PlanPiece, Question, Schedule, Shortlist, ShortlistPhoto } from "../../../../../brain/src/core-contract"
import type { FileInfo } from "./files"
export type { ContactDraft, ContactValue, PlanDraftPiece, PlanPiece, Question, Schedule, Shortlist, ShortlistPhoto } from "../../../../../brain/src/core-contract"

export type { FileInfo }

/** The one shape every screen reads: a conversation, who is working in it, what it needs and what it made. */
export type RunState = "queued" | "running" | "needs_you" | "done" | "failed" | "stopped"
export type Access = "read" | "act"
export type AgentKind = "lead" | "code" | "mail" | "research" | "plan" | "general"

/** Remy, or one bot. A coding bot is an agent with a project. */
export interface Agent {
  id: string
  name: string
  /** -1 is Remy's own mark; 0 and up index the bot faces. */
  face: number
  kind: AgentKind
  role: string
  instructions: string
  project?: string
  /** When it starts by itself. */
  schedule?: Schedule
  runner?: string
  /** The computer `runner` names. */
  runner_id?: string
  paused?: boolean
  /** Which of its runs wait for his yes before they start. */
  asks?: "always" | "scheduled"
  /** It may look but change nothing, whatever its accounts allow. */
  read_only?: boolean
  /** It has no tool that changes code, or only reads. */
  no_code?: true
  /** How much of his to-dos and events it sees, if it sees them at all. */
  sees?: "all" | "titles"
  /** Kept only to name it on the threads it worked in. */
  deleted?: true
}
export interface Check { name: string; state: "pass" | "fail" | "running"; detail?: string }
export interface Pull {
  number: number
  title: string
  body?: string
  state: "draft" | "open" | "merged" | "closed"
  url?: string
  checks: Check[]
  /** When a task first reported it. */
  at?: number
  comments?: { by: string; text: string; file?: string }[]
}
/** The input and output `tokens` its runs reported, of the `runs` that started and the ones of those that `reported`. */
export interface Spent {
  tokens: number
  runs: number
  reported: number
  breakdown?: { input: number; output: number; cached?: number }
}
export interface Attempt {
  at: number
  state: RunState
  stopping?: boolean
  lost?: boolean
  cents?: number
  source?: "Remy server" | "Computer"
  helper: boolean
  unscoped: boolean
  report?: { input: number; output: number; cached?: number; conversation?: number; counted: boolean }
}
export type Effort = "low" | "medium" | "high"
export interface Thread {
  retryPolicy?: { model?: string; effort?: Effort }
  id: string
  title: string
  agent: string
  /** The last time anything happened in it. */
  at: number
  state?: RunState
  /** What it is doing this second, in a few words. */
  step?: string
  /** Left out until it has started. */
  started_at?: number
  /** Its computer is offline, so nobody knows how it goes. */
  lost?: boolean
  /** The work a message to it reaches now. Left out while nothing has started. */
  run?: string
  /** Left out until every one of its runs is here. */
  spent?: Spent
  attempts?: Attempt[]
  detached?: boolean
  stopping?: boolean
  /** The work that was cut off when its computer closed, and goes on only when he says so. */
  cut?: string
  diff?: { revision: number; full: boolean; /** How many files, and from a Mac how they were tested or that they weren't. */ title: string; workspace?: string; unavailable?: true }
  verification?: string
  result?: string
  parent?: string
  project?: string
  branch?: string
  issue?: string
  pull?: Pull
  /** Merging `pull` from here. Left out where that can't be done. `asking`: it is being looked up, waits for his yes, or has it. */
  merge?: { state: "ready" | "busy" | "offline" | "asking"; /** Why the last try didn't merge it. */ why?: string }
  added?: number
  removed?: number
  runner?: string
  /** The computer `runner` names. */
  runner_id?: string
  unread?: boolean
  about?: About
  /** How hard it thinks, where he chose that for this chat. */
  effort?: Effort
  /** It only reads and answers, and changes nothing. */
  looks?: true
  /** Whether the work going on now may change nothing, whatever he chose for the next. Left out while nothing is going on. */
  looking?: boolean
  pinned?: boolean
  /** What he sent for once the work before it is done, oldest first. `text` is only how it begins. */
  held?: { run: string; text: string }[]
}
/** Names a step for the computer that did it. */
export interface StepId { run: string; step: string }
/** One thing it did. */
export interface Step {
  text: string
  /** The few words there are of it here: the command itself, the files, or what came back. */
  output?: string
  failed?: boolean
  /** It can be opened, or it ran a command. */
  id?: StepId
  command?: true
  /** Its computer has what it printed or changed. */
  more?: true
  /** When it began, while it goes on. */
  going?: number
  /** A command's exit code. */
  exit?: number
  ms?: number
}
/** A command with what it printed, or why that isn't there. */
export type Printed = { step: string } & ({ text: string } | { error: string; gone?: true })
type Base = { id: string; at: number }
export type Entry = Base & (
  /** `run` is the work these words started. `unsent` when that was stopped before anyone read them. */
  | { kind: "you"; text: string; run?: string; unsent?: true; files?: FileInfo[]; /** How many of its files he removed. */ removed?: number; removing?: true }
  | { kind: "say"; agent: string; text: string; hostedUsage?: HostedRunUsage }
  | { kind: "steps"; agent: string; label: string; items: Step[] }
  | { kind: "team"; text: string; threads: string[] }
  | { kind: "request"; request: string }
  | { kind: "notice"; text: string }
  /** Someone outside, such as a store on the phone. Never his words, and never Remy's. */
  | { kind: "other"; name: string; text: string }
  /** Something it made: a draft, a file, a pull request. */
  | { kind: "made"; title: string; text?: string; url?: string; pull?: Pull; stats?: { files: number; added: number; removed: number } }
  /** Things to buy or eat, side by side, for him to choose from. */
  | { kind: "shortlist"; title: string; list: Shortlist; photos?: ShortlistPhoto[] }
)
export type RequestKind = "send" | "merge" | "spend" | "delete" | "access" | "command" | "call" | "question"
/** One "needs you". Answered once, from anywhere it shows. */
export interface Request {
  id: string
  agent: string
  kind: RequestKind
  title: string
  detail?: string
  /** The exact scope of a yes, a line each. */
  facts?: { label: string; value: string }[]
  yes: string
  /** On a request to send an email. */
  mail?: {
    /** The label in `facts` of the words he may change. */
    edit?: string
    /** The conversation it answers. The label is its subject, empty when it couldn't be read. */
    about?: About
    /** What that conversation calls the people it goes to, by address in lower case. */
    names?: Record<string, string>
  }
  /** His own words in place of the ones `mail.edit` names, until he sends them. */
  edited?: string
  /** It can't be answered any more, and why. It stays only while it holds words he hasn't sent. */
  closed?: string
  /** He said yes, but it wasn't sent. */
  unsent?: true
  /** It closed without his answer. */
  lapsed?: true
  /** Why the one before it, with the same words, wasn't sent. */
  before?: string
  /** The one before it, whose place it takes. */
  replaces?: string
  /** What a question asks, answered all at once. */
  questions?: Question[]
  at: number
  expires_at?: number
  thread?: string
  issue?: string
}
export type IssueState = "backlog" | "todo" | "doing" | "review" | "done" | "canceled"
export interface Issue {
  id: string
  key: string
  title: string
  body?: string
  /** `body` is only its start, until the issue is opened. */
  partial?: true
  state: IssueState
  /** 0 none, 1 low, 2 medium, 3 high, 4 urgent. */
  priority: number
  labels: string[]
  /** "me" or an agent. */
  assignee?: string
  project?: string
  parent?: string
  blocked_by?: string[]
  threads: string[]
  /** With no time, the last second of its day where he is now. */
  due?: number
  /** When he is reminded of it. From then on it asks, until it is done or has another time. */
  remind_at?: number
  at: number
  /** Where a personal to-do lives, such as todoist. Its own app stays the owner. */
  source?: string
  /** Where it is in that app. */
  url?: string
  /** `name` is what another app called whoever wrote it. */
  comments?: { id: string; seq?: number; by?: string; name?: string; at: number; text: string }[]
}
export interface Repo { repo: string; /** Its main branch, when it isn't "main". */ branch?: string }
export interface Project { id: string; name: string; key: string; /** The first of `repos`, where a task starts. */ repo?: string; repos: Repo[]; path?: string; /** Where a task's branch starts, in that first one. */ branch: string; /** Where it is on each computer that has it. */ folders?: { runner: string; name: string; folder?: string; repo?: string }[] }
/** A computer that only does coding work. His own devices aren't among these. */
export interface Computer {
  nickname?: string
  id: string
  name: string
  /** A rented machine is `cloud`. */
  kind: "pc" | "cloud"
  online: boolean
  /** Coding engines it can start. Empty until it has connected once. */
  engines: string[]
  /** How many tasks it does at once. */
  parallel: number
  seen_at?: number
  added_at: number
}
export interface CodingDevice {
  kind: "mac" | "pc" | "cloud"
  online: boolean
  engines: string[]
  parallel: number
  seen_at?: number
  folders?: { folder: string; name: string }[]
}
/** A computer that can code, his own Mac and PC included. */
export interface Coder { offered?: { folder: string; repo?: string }[]; id: string; name: string; kind: "mac" | "pc" | "cloud"; online: boolean; /** Its agents can be given files. */ files?: true }
/** What he types on a computer to add it, until `until`. */
export interface Invite { code: string; command: string; until: number }
export interface Connection {
  id: string
  slug: string
  /** Which of that app's accounts, in the brain's words. */
  account_key?: string
  app: string
  account: string
  status: "connected" | "needs_auth" | "error"
  /** Which agents may use it, and how far. Nobody outside this map can. */
  allowed: Record<string, Access>
}
/** One thing an agent did, in one plain line. */
export interface Did { id: string; at: number; agent: string; text: string; app?: string; about?: string; why?: string; undo?: boolean; undone?: boolean; thread?: string; /** The title of that conversation. */ task?: string; state?: "done" | "failed" | "unconfirmed"; /** Work he stopped before it finished. */ stopped?: boolean; /** What it was about, to open it. */ item?: { kind: string; id?: string; url?: string } }

/** One message he sent to several tasks at once, and whether each has it. */
export interface Told { id: string; project: string; at: number; /** The start of it. */ text: string; targets: { run: string; thread?: string; title: string; state: "waiting" | "taken" | "missed" | "unconfirmed"; reason?: string }[] }
/** The most tasks one message goes to, as in the brain. */
export const MAX_TOLD = 24

/** One goal split into pieces of work, which are his to change until he starts them. */
export interface Plan {
  id: string
  revision?: number
  at: number
  /** The start of `goal`. */
  title: string
  goal: string
  project: string
  state: "drafting" | "ready" | "failed" | "started" | "done"
  reason?: string
  /** Where Remy writes it. */
  thread?: string
  /** Those he sent with the goal. */
  files?: FileInfo[]
  pieces: PlanPiece[]
}
/** Where work that needs none of his computers runs. */
export const BRAIN = "brain"
/** The most pieces one plan has, as in the brain. */
export const MAX_PIECES = 12

export interface Worker {
  id: string
  revision: number
  project?: string
  title: string
  parents: string[]
  queued: boolean
  blocked?: string
}

export interface ScheduledRun {
  at: number
  state: "done" | "failed" | "stopped"
}

export interface Work {
  workers?: Worker[]
  agents: Agent[]
  lastScheduledRuns?: Record<string, ScheduledRun>
  /** Deleted bots, who are in no list or picker. */
  gone?: Agent[]
  threads: Thread[]
  requests: Request[]
  /** Emails that waited for his yes and no longer do, so words he changed in one can be told from words that went. */
  closed?: Request[]
  issues: Issue[]
  projects: Project[]
  connections: Connection[]
  did: Did[]
  /** Older rows are still to be read. */
  moreDid?: boolean
  /** What he put away, the newest first, as far as it was looked for. */
  archived?: Thread[]
  didError?: string
  computers: Computer[]
  /** Every computer that can code, the newest first. */
  coders: Coder[]
  codingDevices?: Record<string, CodingDevice>
  subscription?: { macs: string[]; problem?: string; offers?: Record<string, NonNullable<Coder["offered"]>> }
  /** Whether he can add and remove computers here: `soon` until the list is current. Left out where the brain doesn't offer it. */
  adds?: "soon" | "now"
  /** The last code, until a computer used it. */
  invite?: Invite
  /** The computer that used the last code. */
  joined?: string
  /** He can send one message to several tasks. Left out where the brain doesn't offer it. */
  tells?: boolean
  /** He can be reminded of a to-do. Left out where the brain doesn't offer it. */
  reminds?: boolean
  /** The last of those, newest first. */
  told?: Told[]
  /** He can delete chats and projects. Left out where the brain doesn't offer it. */
  deletes?: boolean
  /** Everyone he saved in Remy. Left out where the brain can't keep them. */
  contacts?: SavedContact[]
  /** He can send pictures and files. Left out where the brain doesn't offer it. */
  files?: boolean
  /** Goals split into work for several agents, the newest first. Left out where the brain doesn't offer it. */
  plans?: Plan[]
  manualPlans?: boolean
  /** How many tasks each computer does at once. */
  parallel?: Record<string, number>
  offline?: boolean
  pendingCount?: number
  syncing?: boolean
  /** Nothing has arrived yet, so empty lists say nothing. */
  loading?: boolean
}
/** The words of an email that he may change, as they were asked. */
export const wordsOf = ({ facts, mail }: Request) => mail?.edit === undefined ? undefined : facts?.find((f) => f.label === mail.edit)?.value
/** Someone he saved in Remy. `photo` changes with the picture, which is read by itself. */
export type SavedContact = Omit<Contact, "revision" | "created_at" | "updated_at">
/** Null clears a field. */
export type ContactPatch = { [K in keyof ContactDraft]?: ContactDraft[K] | null }
/** What he saw before he changed it. The picture goes by its number. */
export type ContactSeen = Partial<Omit<SavedContact, "id">>
export const emptyWork: Work = { agents: [], threads: [], requests: [], issues: [], projects: [], connections: [], did: [], computers: [], coders: [] }

export type IssuePatch = Partial<Pick<Issue, "title" | "body" | "state" | "priority" | "labels" | "assignee" | "project" | "due" | "parent">>
/** GitHub's names ignore case, and one already there keeps its place and its settings. */
export const withRepo = <R extends { repo: string }>(repos: R[], repo: string, remove = false): (R | { repo: string })[] => {
  const same = (r: R) => r.repo.toLowerCase() === repo.toLowerCase()
  return remove ? repos.filter((r) => !same(r)) : repos.some(same) ? repos : [...repos, { repo }]
}
/** A project once a repository was added to it or removed. */
export const editRepo = (p: Project, repo: string, remove?: boolean): Project => {
  const repos: Repo[] = withRepo(p.repos, repo, remove)
  return { ...p, repos, repo: repos[0]?.repo, branch: repos[0]?.branch ?? "main" }
}
export type NewAgent = Omit<Agent, "id"> & { connections: Record<string, Access> }
/** What was on screen when he asked, so "this" means something. */
export interface About { kind: "mail" | "thread" | "issue" | "agent" | "event" | "area"; id: string; label: string; account?: string }
export type Command =
  | { type: "project.create"; name: string; key: string }
  /** The same `key` again is the same press, so trying again never does it twice. */
  | { type: "thread.start"; text: string; agent: string; looks?: true; project?: string; issue?: string; /** The computer to code on. */ runner?: string; /** The repository he was shown, so it never starts in another. */ repo?: string; about?: About; effort?: Effort; files?: FileInfo[]; key?: string }
  /** `was` is the name he saw: one given somewhere else since is never written over. */
  | { type: "thread.rename"; thread: string; title: string; was: string }
  /** The chats it started go too. `undone` resolves true when he takes it back, and nothing is removed until it resolves. */
  | { type: "thread.delete"; thread: string; undone?: Promise<boolean> }
  /** `held`: it waits for what is going to end, instead of reaching that. */
  | { type: "thread.retry"; thread: string; review: string; model?: string }
  | { type: "thread.say"; thread: string; text: string; held?: true; files?: FileInfo[]; key?: string }
  /** Takes back words that still wait for their turn. */
  | { type: "thread.unsay"; thread: string; run: string; /** Those it had, which go too. */ files?: string[] }
  /** Removes one he sent, here and from every computer that has it. */
  | { type: "file.delete"; file: string }
  /** Null goes back to what its bot does. */
  | { type: "thread.set"; thread: string; effort?: Effort | null; pinned?: boolean; looks?: boolean }
  /** Puts a chat and those its agents started away, or brings them back. */
  | { type: "thread.archive"; threads: string[]; away: boolean }
  /** The same words to each of these runs of one project, and to nothing that starts after them. */
  | { type: "tell"; project: string; runs: string[]; text: string; key: string }
  | { type: "plan.manual"; project: string; goal: string; pieces: PlanDraftPiece[]; key: string }
  /** Has Remy split a goal into pieces, and starts none of them. */
  | { type: "plan.create"; project: string; goal: string; files?: FileInfo[]; key: string }
  /** Has Remy write it again, with what he wants different from `was`, the pieces he saw. */
  | { type: "plan.draft"; plan: string; text?: string; was: PlanDraftPiece[] }
  /** `was` is what he started from: a change made to it meanwhile is never written over. */
  | { type: "plan.update"; plan: string; expect?: number; pieces: PlanDraftPiece[]; was: PlanDraftPiece[] }
  /** Starts exactly these `pieces`, the ones he saw, and never twice. */
  | { type: "plan.start"; plan: string; expect?: number; pieces: PlanDraftPiece[] }
  /** Starts a blocked piece without what it waits for. */
  | { type: "plan.go"; plan: string; piece: string }
  | { type: "plan.rename"; plan: string; title: string; was: string }
  /** What its pieces did stays, unless `everything` takes their chats and its own along. `undone` as for a chat. */
  | { type: "plan.delete"; plan: string; everything?: true; undone?: Promise<boolean> }
  /** Asks him about a pull request of this thread's, and merges nothing: only his yes to that does. */
  | { type: "pull.merge"; thread: string; url: string }
  | { type: "stop"; thread?: string }
  | { type: "stop.picked"; project: string; scope: Extract<CoreCommand, { op: "run.stop"; project: string }>["scope"] }
  /** `text`, only with a yes: the words to send instead of the ones he was asked about. */
  | { type: "request.answer"; request: string; yes: boolean; text?: string }
  | { type: "request.answer"; request: string; answers: Record<string, string[]> }
  | { type: "issue.create"; title: string; patch?: IssuePatch; key?: string; dueDay?: string | null }
  /** `was` is the words he started from: a change made to them meanwhile is never written over. */
  | { type: "issue.update"; issue: string; patch: IssuePatch; was?: Pick<IssuePatch, "title" | "body"> }
  /** `undone` resolves true when he takes it back, and nothing is removed until it resolves. */
  | { type: "issue.delete"; issue: string; undone?: Promise<boolean> }
  | { type: "issue.comment"; issue: string; text: string; key?: string }
  | { type: "issue.comment.update"; issue: string; seq: number; comment: string; was: string; text: string | null }
  /** Reminds him at `at`, or no more without it. `was` is the reminder he answered, so one with a new time from elsewhere stays. */
  | { type: "issue.remind"; issue: string; at?: number; was?: number }
  | { type: "agent.create"; agent: NewAgent; key?: string }
  /** `was` is what he started from, for words he was typing. */
  | { type: "agent.update"; agent: string; patch: Partial<Omit<Agent, "id">>; was?: Partial<Omit<Agent, "id">> }
  /** One run now. `id` answers with its thread, or with the question it asks first. */
  | { type: "agent.run"; agent: string }
  | { type: "agent.delete"; agent: string }
  | { type: "connection.allow"; connection: string; agent: string; access?: Access }
  /** Adds a repository to a project as owner/name, or removes it. */
  | { type: "project.repo"; project: string; repo: string; remove?: boolean }
  | { type: "project.rename"; project: string; name: string; was: string }
  /** Its chats, issues and plans go too. Its bots stay, paused. */
  | { type: "project.delete"; project: string }
  | { type: "did.undo"; did: string }
  | { type: "computer.remove"; computer: string }
  | { type: "contact.create"; contact: ContactDraft; key: string }
  /** `was` is what he saw in the fields he changed: one changed elsewhere since is never written over. */
  | { type: "contact.update"; contact: string; set: ContactPatch; was: ContactSeen }
  | { type: "contact.delete"; contact: string }
  | { type: "contact.restore"; contact: string; was: ContactDraft }
/** What a command came back with. `unconfirmed` names what it couldn't confirm. `unreached`: Remy's servers gave a Stop no answer. `undo` takes back what it did. */
export interface Answer { id?: string; unconfirmed?: string[]; unreached?: true; undo?: Command }
/** What stays where the work runs and is fetched only when looked at. */
export interface Workspace { patch?: string }

/** Whether this project has code to change, which only an agent that can code is ever started on. */
export const cantCode = (project?: Project, agent?: Agent) => Boolean(project?.repo || project?.folders?.length) && Boolean(agent?.no_code)
export const live = (state?: RunState) => state === "running" || state === "queued" || state === "needs_you"
/**
 * Working this second: not on a computer that is offline, and not resting for helpers when none of them can go on.
 * The core calls a run that rests running too, so one that works on while all its helpers wait isn't counted.
 */
export const atWork = (work: Work, t: Thread): boolean => {
  if (t.state !== "running" || t.lost) return false
  const helpers = childrenOf(work, t.id).filter((c) => !c.detached && live(c.state))
  return !helpers.length || helpers.some((c) => c.state === "queued" || atWork(work, c))
}
/** Nothing left to do on it. */
export const closed = (issue: Pick<Issue, "state">) => issue.state === "done" || issue.state === "canceled"
/** Waiting for another issue. One that isn't here has been closed for a while. */
export const blocked = (work: Work, issue: Issue) => Boolean(issue.blocked_by?.some((id) => { const other = work.issues.find((i) => i.id === id); return other && !closed(other) }))
export const checksState = (pull: Pull): Check["state"] => pull.checks.some((c) => c.state === "fail") ? "fail" : pull.checks.some((c) => c.state === "running") ? "running" : "pass"
/** What he can change of a piece. */
export const draftOf = ({ id, title, text, agent, runner, after, files }: PlanDraftPiece): PlanDraftPiece => ({ id, title, text, agent, runner, after, ...(files?.length && { files }) })
export const samePieces = (a: PlanDraftPiece[], b: PlanDraftPiece[]) => JSON.stringify(a.map(draftOf)) === JSON.stringify(b.map(draftOf))
/** The pieces in the order they can start: those in one step wait for none of each other. */
export function stepsOf<P extends PlanDraftPiece>(pieces: P[]): P[][] {
  const steps: P[][] = [], placed = new Set<string>()
  for (let left = pieces; left.length;) {
    const next = left.filter((p) => p.after.every((id) => placed.has(id) || !left.some((other) => other.id === id)))
    if (!next.length) return [...steps, left]
    steps.push(next)
    next.forEach((p) => placed.add(p.id))
    left = left.filter((p) => !placed.has(p.id))
  }
  return steps
}
export const childrenOf = (work: Work, thread: string) => work.threads.filter((t) => t.parent === thread)
/** A thread and every one that was started under it. */
export function withHelpers(threads: Thread[], thread: string): Thread[] {
  const all = threads.filter((t) => t.id === thread)
  // The list grows as it is read, so it reaches the helpers of helpers.
  for (const { id } of all) all.push(...threads.filter((t) => t.parent === id && !all.includes(t)))
  return all
}
/** Every chat of a plan: the one it was written in and those of its pieces, with the chats their agents started. */
export const withPlan = (threads: Thread[], plan: Plan) => [...new Set([plan, ...plan.pieces].flatMap(({ thread }) => (thread ? withHelpers(threads, thread) : [])))]
/** The thread that says most about an issue now: one that is live, or the latest. */
export const issueThread = (work: Work, issue: Issue) => {
  const threads = work.threads.filter((t) => t.issue === issue.id || issue.threads.includes(t.id))
  return threads.find((t) => live(t.state)) ?? threads.sort((a, b) => b.at - a.at)[0]
}

/** What a chat is like once these are chosen for it. */
export const chosenFor = ({ effort, pinned, looks }: Extract<Command, { type: "thread.set" }>): Partial<Thread> => ({
  ...(effort !== undefined && { effort: effort ?? undefined }), ...(pinned !== undefined && { pinned: pinned || undefined }), ...(looks !== undefined && { looks: looks || undefined }),
})
