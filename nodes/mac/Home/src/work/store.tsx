import { createContext, useCallback, useContext, useRef, useSyncExternalStore, type ReactNode } from "react"
import { Words } from "@/bridge/words"
import { sendDraft, type Draft } from "@/lib/draft"
import { useFields } from "@/lib/fields"
import { lineAt } from "@/lib/line"
import { Refused } from "./refused"
import { chosenFor, closed, editRepo, emptyWork, withHelpers, withPlan, wordsOf, type About, type Answer, type Command, type Entry, type FileInfo, type Issue, type IssuePatch, type Printed, type Request, type Step, type StepId, type Thread, type Work, type Workspace } from "./model"

export interface ArchiveHistory {
  entries: Entry[]
  earlier?: () => Promise<ArchiveHistory>
}

/** Where work comes from: the Brain, this Mac, or the preview's stand-in. */
export interface WorkSource {
  readonly generation?: number
  commentTarget?(id: string): number | undefined
  observePost?(command: Extract<Command, { type: "issue.comment" }>): PostWatch
  read(): Work
  subscribe(listener: () => void): () => void
  /** Rejects with a message a person can read. */
  run(command: Command, assignOnly?: boolean): Promise<Answer>
  startsIssue?(issue: string, patch: IssuePatch): boolean
  watchEdits?(issue: string, agent: string): { saved(): boolean; sameIssue(title: string, body?: string): boolean; close(): void }
  entries(thread: string): Entry[] | undefined
  /** The thread is on screen: load it and keep it current until the returned call. */
  open(thread: string): () => void
  /** Where what he says out loud goes: the conversation in front of him, a new one about what he has open, or null for a new one. */
  talk?(to: string | About | null): void
  /** Loads what came before the first entry; undefined when there is nothing before it. */
  earlier?(thread: string): (() => Promise<void>) | undefined
  workspace(thread: string): Promise<Workspace>
  /** What one step printed so far or changed, from the computer that did it. Rejects with why it isn't there, in words a person can read. */
  output?(step: StepId): Promise<string>
  /** Every command of a conversation, the oldest first. */
  commands?(thread: string): Promise<Step[]>
  /** What the commands of one run printed, the newest first, as much as one answer holds. More is there below `next`. */
  printed?(run: string, below?: number): Promise<{ printed: Printed[]; next?: number }>
  /** What is in a file he sent. Rejects with a message a person can read. */
  file?(file: Pick<FileInfo, "id" | "type">): Promise<Blob>
  /** The picture of someone he saved, as a data URL. */
  photo?(contact: string): Promise<string>
  /** Brings what adds a computer into `read`, a new one if the last is used or nearly over, or he wants another. Rejects with a message a person can read. */
  invite?(another?: boolean): Promise<void>
  /** Brings conversations whose title has these words into `read`. */
  find?(text: string): Promise<void>
  /** Brings every chat that this one's agents started into `read`, however old, with whose work each is on. */
  helpers?(thread: string): Promise<void>
  /** Brings what he put away into `read`. */
  away?(): Promise<void>
  /** Opens archived history without watching or saving its log. */
  archiveHistory?(thread: string, signal?: AbortSignal): Promise<ArchiveHistory>
  /** Tries to load `read` again now. */
  reload?(): void
  /** Loads the rows before the oldest of what was done. */
  olderDid?(): void
  /** Notes what each conversation runs now. The returned call shows those runs as stopped, once this Mac has confirmed it, until the servers say more about them. */
  stopping?(): (threads: string[]) => void
  /** This Mac is at work on these, so an earlier Stop says nothing about them any more. */
  resumed?(threads: string[]): void
  /** Loads conversations older than those in `read`; undefined when all are there. */
  older?(): (() => Promise<void>) | undefined
}

interface PostWatch { id: string; shown(): boolean | undefined; stop(): void }
interface Pending { command: Command; at: number; post?: { id: string; target?: number; live?: PostWatch }; /** Whether it was taken. */ done?: Promise<boolean> }

/** The issue or bot a command puts to work, which is told what is saved of it. */
function startsOn(command: Command): { issue?: string; agent?: string } {
  if (command.type === "issue.update" && command.patch.assignee && command.patch.assignee !== "me") return { issue: command.issue, agent: command.patch.assignee }
  return command.type === "thread.start" || command.type === "agent.run" ? command : {}
}
/** Whether `newer` takes back a start that still waits for his words to be saved. */
function callsOff(newer: Command, older: Command, work: Work): boolean {
  const { issue, agent } = startsOn(older)
  // Every start shows its issue in progress, so choosing that again takes nothing back.
  if (newer.type === "issue.update") return newer.issue === issue && ("assignee" in newer.patch || (newer.patch.state ?? "doing") !== "doing")
  if (newer.type === "issue.delete") return newer.issue === issue
  if (newer.type === "agent.update") return newer.agent === agent && newer.patch.paused === true
  if (newer.type === "agent.delete") return newer.agent === agent
  if (newer.type !== "stop") return false
  return !newer.thread || Boolean(issue && work.threads.some((t) => t.id === newer.thread && t.issue === issue))
}
/** What is left to show of `older` once `newer`, pressed after it, is confirmed. */
function under(older: Command, newer: Command): Command | undefined {
  const rest = <T extends object>(patch: T, over: object) => Object.fromEntries(Object.entries(patch).filter(([key]) => !(key in over))) as T
  if (older.type === "issue.update" && newer.type === "issue.update" && older.issue === newer.issue) return { ...older, patch: rest(older.patch, newer.patch) }
  if (older.type === "agent.update" && newer.type === "agent.update" && older.agent === newer.agent) return { ...older, patch: rest(older.patch, newer.patch) }
  if (older.type === "contact.update" && newer.type === "contact.update" && older.contact === newer.contact) return { ...older, set: rest(older.set, newer.set) }
  if (older.type === "connection.allow" && newer.type === "connection.allow" && older.agent === newer.agent && older.connection === newer.connection) return undefined
  return older
}

/** All of it but these chats, and what they ask him. */
function without(work: Work, threads: Thread[]): Work {
  const gone = new Set(threads.map((t) => t.id))
  return { ...work, threads: work.threads.filter((t) => !gone.has(t.id)), requests: work.requests.filter((r) => !r.thread || !gone.has(r.thread)) }
}

/** Applies what a command will do before the answer arrives, so a click never waits for the network. */
export function ahead(work: Work, { command, at: now, post }: Pending): Work {
  const patchIssue = (id: string, change: (issue: Issue) => Issue) => ({ ...work, issues: work.issues.map((i) => (i.id === id ? change(i) : i)) })
  switch (command.type) {
    case "issue.update": return patchIssue(command.issue, (i) => ({ ...i, ...command.patch }))
    case "issue.remind": return patchIssue(command.issue, (i) => ({ ...i, remind_at: command.at }))
    case "issue.delete": return { ...work, issues: work.issues.filter((i) => i.id !== command.issue) }
    case "issue.comment": return patchIssue(command.issue, (i) => {
      const comments = i.comments ?? []
      return { ...i, comments: [...comments, { id: "sending:" + (post?.id ?? command.key ?? now), by: "me", at: now, text: command.text }] }
    })
    case "pull.merge": return { ...work, threads: work.threads.map((t) => (t.id === command.thread ? { ...t, merge: { state: "asking" as const } } : t)) }
    case "thread.set": return { ...work, threads: work.threads.map((t) => (t.id !== command.thread ? t : { ...t, ...chosenFor(command) })) }
    case "thread.unsay": return { ...work, threads: work.threads.map((t) => (t.id !== command.thread ? t : { ...t, held: t.held?.filter(({ run }) => run !== command.run) })) }
    case "thread.archive": {
      if (command.away) return without(work, work.threads.filter((t) => command.threads.includes(t.id)))
      return { ...work, archived: work.archived?.filter((t) => !command.threads.includes(t.id)) }
    }
    case "thread.delete": return without(work, withHelpers(work.threads, command.thread))
    case "plan.update": return { ...work, plans: work.plans?.map((p) => (p.id === command.plan ? { ...p, pieces: command.pieces } : p)) }
    case "plan.delete": {
      const plan = work.plans?.find((p) => p.id === command.plan)
      return { ...(plan && command.everything ? without(work, withPlan(work.threads, plan)) : work), plans: work.plans?.filter((p) => p !== plan) }
    }
    case "request.answer": return { ...work, requests: work.requests.filter((r) => r.id !== command.request) }
    case "agent.update": return { ...work, agents: work.agents.map((a) => (a.id === command.agent ? { ...a, ...command.patch } : a)) }
    case "connection.allow": return { ...work, connections: work.connections.map((c) => {
      if (c.id !== command.connection) return c
      const { [command.agent]: _, ...rest } = c.allowed
      return { ...c, allowed: command.access ? { ...rest, [command.agent]: command.access } : rest }
    }) }
    case "project.repo": return { ...work, projects: work.projects.map((p) => (p.id === command.project ? editRepo(p, command.repo, command.remove) : p)) }
    case "contact.update": return { ...work, contacts: work.contacts?.map((c) => {
      if (c.id !== command.contact) return c
      const { photo, ...set } = command.set
      return { ...c, ...Object.fromEntries(Object.entries(set).map(([key, value]) => [key, value ?? undefined])), name: set.name === undefined ? c.name : set.name ?? "", ...(photo === null && { photo: undefined }), emails: set.emails === undefined ? c.emails : set.emails ?? [], phones: set.phones === undefined ? c.phones : set.phones ?? [] }
    }) }
    case "contact.delete": return { ...work, contacts: work.contacts?.filter((c) => c.id !== command.contact) }
    case "contact.restore": {
      if (!work.contacts || work.contacts.some(c => c.id === command.contact)) return work
      const { photo: _, emails = [], phones = [], ...card } = command.was
      return { ...work, contacts: [...work.contacts, { ...card, id: command.contact, emails, phones }] }
    }
    case "did.undo": return { ...work, did: work.did.map((d) => (d.id === command.did ? { ...d, undone: true } : d)) }
    default: return work
  }
}

/** A request with his words, as kept. `sent`: he said yes with them and the window closed before anyone answered. */
type Edited = Request & { sent?: true }

/** Puts the words he changed on their requests. One that closed before he sent them stays with them, unless they are what went. */
function withEdits(work: Work, edits: Map<string, Edited>, dropped: Set<string>): Work {
  if (work.loading) return work
  const closed = work.closed ?? []
  const follows = (next: Request, r: Request) => next.at > r.at && next.thread === r.thread && !next.lapsed && next.mail?.about !== undefined && next.mail.about.id === r.mail?.about?.id
  // What he approved without it being sent stays until he drops it or has answered the next one for that conversation.
  const unsent = closed.filter((r) => r.unsent && !dropped.has(r.id) && !edits.has(r.id) && !closed.some((next) => follows(next, r)))
  if (!edits.size && !unsent.length) return work
  const same = (next: Request) => unsent.find((r) => follows(next, r) && wordsOf(next) === wordsOf(r))
  const open = work.requests.map((r) => {
    const last = same(r)
    // Asked again more than once, only the oldest one takes the place.
    const heir = last && work.requests.filter((next) => same(next) === last).at(-1) === r
    return { ...r, edited: edits.get(r.id)?.edited, before: last?.closed, replaces: heir ? last.id : undefined }
  })
  const left = [...edits.values()].flatMap((kept): Request[] => {
    if (open.some((r) => r.id === kept.id) || !kept.edited?.trim()) return []
    const now = closed.find((r) => r.id === kept.id)
    if (kept.sent && !now?.unsent) return []
    return now && !now.unsent && wordsOf(now) === kept.edited ? [] : [{ ...kept, closed: now?.closed ?? "No longer waiting" }]
  })
  return { ...work, requests: [...open, ...left, ...unsent.filter((r) => !work.requests.some((next) => same(next) === r)).map((r) => ({ ...r, edited: wordsOf(r) }))] }
}

export interface WorkNotices {
  (message: string): void
  result?(command: Command, failure?: { message: string; cause: unknown; fail: (message: string) => void }): void
  reset?(): void
}

export class WorkStore {
  private generation?: number
  private pending: Pending[] = []
  /** Requests he has closed for good. */
  private dropped = new Set<string>()
  private listeners = new Set<() => void>()
  private base?: Work
  private filled = false
  private shown: Work = emptyWork
  /** What he pressed that waits for his words to be saved, so a second press is the same one. `callOff` takes it back. */
  private starting = new Map<string, { command: Command; answer: Promise<Answer | undefined>; callOff: () => void }>()
  private failed = new WeakMap<Command, "refused" | "unsent">()
  private own = new Words()
  private readonly onError: WorkNotices
  /** `words` is where what he typed is kept, new for another home. */
  constructor(readonly source: WorkSource, onError: (message: string) => void = () => {}, private now = () => Date.now(), private words = () => this.own) {
    this.onError = onError
    this.generation = source.generation
  }

  subscribe = (listener: () => void) => {
    const first = !this.listeners.size
    this.listeners.add(listener)
    if (first) this.off = this.source.subscribe(this.tell)
    return () => {
      this.listeners.delete(listener)
      if (!this.listeners.size) this.off?.()
    }
  }
  private off?: () => void
  private tell = () => this.listeners.forEach((l) => l())

  private followHome() {
    if (this.generation === this.source.generation) return
    this.generation = this.source.generation
    this.onError.reset?.()
    this.pending = []
    this.starting.clear()
    this.dropped.clear()
    this.base = undefined
  }

  read = () => {
    this.followHome()
    const base = this.source.read()
    if (base !== this.base) {
      this.base = base
      // Once there was something, only another home starts empty again, and nothing he typed follows.
      if (base.loading && this.filled) for (const kind of ["request:", "contact:"]) for (const [id] of this.words().all(kind)) this.words().set(kind + id, undefined)
      this.filled = !base.loading
      this.shown = this.pending.reduce((work, pending) => {
        const { command, post } = pending
        if (post && command.type === "issue.comment") {
          if (post.target !== this.source.commentTarget?.(command.issue) || post.live?.shown()) return work
        }
        return ahead(work, pending)
      }, withEdits(base, new Map(this.edits()), this.dropped))
    }
    return this.shown
  }

  /** Requests whose words he changed, as he last saw them. Every place a request shows has the same words. */
  private edits = () => this.words().all<Edited>("request:")

  /** Keeps the words he wants sent instead, or drops them. */
  edit = (request: Request, text?: string) => {
    this.words().set("request:" + request.id, text === undefined || text === wordsOf(request) ? undefined : { ...request, edited: text })
    if (request.closed) this.dropped.add(request.id)
    this.base = undefined
    this.tell()
  }

  /** How this failed: turned down by the brain, or never sent this time. Undefined without an answer, when it may have been done. */
  failure = (command: Command) => this.failed.get(command)
  settled = (command: Command) => this.onError.result?.(command)
  retrying = (thread: string) => this.pending.some(({ command }) => command.type === "thread.retry" && command.thread === thread)

  /** A change to a bot carries what was on the screen when he pressed, so one made elsewhere while it waits its turn is seen. */
  private seen(command: Command): Command {
    if (command.type !== "agent.update") return command
    const shown = this.read().agents.find((a) => a.id === command.agent)
    return shown ? { ...command, was: { ...Object.fromEntries(Object.keys(command.patch).map((key) => [key, shown[key as keyof typeof shown]])), ...command.was } } : command
  }

  private assignOnly(command: Command): boolean {
    if (command.type !== "issue.update" || !command.patch.assignee || command.patch.assignee === "me") return false
    const state = command.patch.state ?? this.read().issues.find(i => i.id === command.issue)?.state
    return Boolean(command.was || (state && closed({ state }))) || this.source.startsIssue?.(command.issue, command.patch) === false
  }

  /** Saves what he wrote on what this starts and hasn't saved, so the work begins with every word on the screen. All of it is taken as he presses, so what he writes after that stays his. Rejects when some of it isn't saved. Undefined with nothing to save. */
  private saveFirst(command: Command, generation: number | undefined, assignOnly: boolean): Promise<() => void> | undefined {
    const target = startsOn(command), work = this.read(), words = this.words()
    if (!target.issue && !target.agent) return undefined
    const issue = work.issues.find((i) => i.id === target.issue)
    const bot = assignOnly ? undefined : target.agent
    const agent = work.agents.find((a) => a.id === bot)
    const fields = [
      ...(issue ? [{ of: issue.key || "It", place: "issue:" + issue.id + ":title", field: "title", value: issue.title }, { of: issue.key || "It", place: "issue:" + issue.id + ":body", field: "body", value: issue.body ?? "", partial: issue.partial }] : []),
      ...(agent ? [{ of: "What " + agent.name + " does", place: "bot:" + agent.id + ":instructions", field: "instructions", value: agent.instructions }] : []),
    ]
    const drafts = fields.flatMap((at) => { const draft = words.get<Draft>(at.place); return draft ? [{ ...at, draft, text: draft.text.trim() }] : [] })
    const unsaved = drafts.filter(({ draft, text, value, field, partial }) => !draft.sending && (partial || text !== value) && text !== draft.was.trim() && (text || field === "body"))
    const going = drafts.map(({ draft }) => draft.sending).filter((save) => save !== undefined)
    for (const { command: c, done } of this.pending) {
      if (!done) continue
      if ((c.type === "issue.comment" || c.type === "issue.comment.update") && c.issue === issue?.id) going.push(done)
      if (command.type === "issue.update" && c.type === "agent.update" && c.agent === bot && "instructions" in c.patch) going.push(done)
    }
    const discussion = issue && this.source.commentTarget?.(issue.id)
    const comment = issue && lineAt(words, "comment:" + issue.id, discussion)
    const waiting = comment?.snapshot().all.some(line => line.text.trim())
    if (!going.length && !unsaved.length && !waiting) return undefined
    const replay = command.type === "issue.update" && bot ? this.source.watchEdits?.(command.issue, bot) : undefined
    let body: string | undefined
    if (command.type === "issue.update") for (const { command: c, done } of this.pending) {
      if (done && c.type === "issue.update" && c.issue === target.issue && ("title" in c.patch || "body" in c.patch)) {
        going.push(done)
        body = c.patch.body ?? body
      }
    }
    const edit = (field: string) => drafts.find((at) => at.field === field && (at.draft.sending !== undefined || unsaved.includes(at)))?.text
    const stop = (why = "") => { throw new Refused(("Nothing started, because what you wrote isn’t saved yet. " + why).trim(), "unsent") }
    const saving = (async () => {
      if (comment?.conflict(true)) stop("Check your comment draft before starting work.")
      const torn = unsaved.find((at) => at.value !== at.draft.was && !at.partial)
      if (torn) stop(torn.of + " was changed somewhere else too. Open it and choose which to keep.")
      let why: string | undefined
      const save = async (command: Command) => generation === this.source.generation && Boolean(await this.run(command, (message) => { why ??= message }))
      for (const mine of [unsaved.filter((at) => at.field !== "instructions"), unsaved.filter((at) => at.field === "instructions")]) {
        if (!mine.length) continue
        const patch = Object.fromEntries(mine.map(({ field, text }) => [field, text])), was = Object.fromEntries(mine.map(({ field, draft }) => [field, draft.was]))
        const saved = save("instructions" in patch ? { type: "agent.update", agent: agent!.id, patch, was } : { type: "issue.update", issue: issue!.id, patch, was })
        for (const { place, draft } of mine) sendDraft(words, place, draft, saved)
        going.push(saved)
      }
      // A comment changes the issue too, so it goes after the rest and never makes that save one of an older version.
      const rest = Promise.all(going)
      if (waiting && comment && !comment.read().trim()) comment.write("")
      while (comment?.read().trim()) going.push(comment.send(async (text, key) => !(await rest).includes(false) && this.source.commentTarget?.(issue!.id) === discussion && save({ type: "issue.comment", key, issue: issue!.id, text })))
      if ((await Promise.all(going)).includes(false) || replay?.saved() === false) stop(why)
      return () => {
        if (issue && this.source.commentTarget?.(issue.id) !== discussion) stop("The issue changed. Check it and try again.")
        if (command.type !== "issue.update") return
        if (generation !== this.source.generation) stop()
        if (issue && replay && !replay.sameIssue(edit("title") ?? issue.title, edit("body") ?? body)) stop("The issue changed. Check it and try again.")
        if (agent && this.source.read().agents.find((a) => a.id === agent.id)?.instructions !== (edit("instructions") ?? agent.instructions)) stop("The bot’s instructions changed. Check them and try again.")
      }
    })()
    return replay ? saving.finally(replay.close) : saving
  }

  /** Does what he pressed. `fail` hears why it didn't go through. */
  run = (pressed: Command, fail: (message: string) => void = this.onError): Promise<Answer | undefined> => {
    this.followHome()
    const generation = this.generation
    const assignOnly = this.assignOnly(pressed)
    const pressedKey = JSON.stringify(pressed) + (assignOnly ? ":assign" : ""), waiting = this.starting.get(pressedKey)
    if (waiting) return waiting.answer
    for (const start of [...this.starting.values()]) if (callsOff(pressed, start.command, this.read())) start.callOff()
    const saved = this.saveFirst(pressed, generation, assignOnly)
    if (!saved) return this.send(this.seen(pressed), fail, assignOnly)
    // It shows at once, like any other press, and goes back if his words can't be saved.
    const entry: Pending = { command: pressed, at: this.now() }
    let off = false
    const end = () => {
      if (this.starting.get(pressedKey) === start) this.starting.delete(pressedKey)
      this.pending = this.pending.filter((p) => p !== entry)
      this.base = undefined
    }
    const unsent = () => { this.failed.set(pressed, "unsent"); return undefined }
    const answer = saved.then((check) => {
      if (off || generation !== this.source.generation) return unsent()
      end()
      return this.send(this.seen(pressed), fail, assignOnly, check)
    }, (error: Error) => { end(); this.tell(); if (generation === this.source.generation) fail(error.message); return unsent() })
    const start = { command: pressed, answer, callOff: () => { off = true; end(); this.tell() } }
    this.starting.set(pressedKey, start)
    this.pending = [...this.pending, entry]
    this.base = undefined
    this.tell()
    return answer
  }

  private send(command: Command, fail: (message: string) => void, assignOnly: boolean, check?: () => void): Promise<Answer | undefined> {
    const entry: Pending = { command, at: this.now() }
    if (command.type === "issue.comment") {
      const live = this.source.observePost?.(command)
      entry.post = { id: live?.id ?? command.key ?? crypto.randomUUID(), target: this.source.commentTarget?.(command.issue), live }
    }
    const kept = command.type === "request.answer" && "yes" in command && command.yes ? "request:" + command.request : undefined
    // His sign-in may change before the answer; these words stay with the home they were for.
    const home = this.words(), words = kept && home.get<Edited>(kept)
    if (words) home.set(kept, words, { ...words, sent: true })
    const generation = this.generation
    this.pending.push(entry)
    this.base = undefined
    this.tell()
    const answered = (async () => { try {
      check?.()
      const answer = await (assignOnly ? this.source.run(command, true) : this.source.run(command))
      if (kept) home.set(kept, undefined)
      const at = this.pending.indexOf(entry)
      this.pending = this.pending.flatMap((p, i) => { const left = i < at ? under(p.command, command) : p.command; return left ? [Object.assign(p, { command: left })] : [] })
      return answer
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code) this.failed.set(command, error.code === "unsent" ? "unsent" : "refused")
      // Not answered, it may have gone; turned down, the words are his again.
      if (words && this.failed.has(command)) home.set(kept, words)
      const message = error instanceof Error && error.message ? error.message : "That didn’t go through. Try again."
      if (generation === this.source.generation && this.onError.result) this.onError.result(command, { message, cause: error, fail })
      else fail(message)
      return undefined
    } finally {
      entry.post?.live?.stop()
      this.pending = this.pending.filter((p) => p !== entry)
      this.base = undefined
      this.tell()
    } })()
    entry.done = answered.then((answer) => {
      if (answer && generation === this.source.generation) this.settled(command)
      return Boolean(answer)
    })
    return answered
  }
}

const Context = createContext<WorkStore | null>(null)
export const WorkProvider = ({ store, children }: { store: WorkStore; children: ReactNode }) => <Context.Provider value={store}>{children}</Context.Provider>

export function useStore() {
  const store = useContext(Context)
  if (!store) throw new Error("WorkProvider is missing")
  return store
}
/** The work. The component redraws when a list it reads changes, not on every change. */
export function useWork(): Work {
  const store = useStore()
  return useFields(store.subscribe, store.read)
}
export const useRun = () => useStore().run

/** One conversation's entries; undefined while they load. */
export function useEntries(thread: string | undefined) {
  const { source, subscribe } = useStore()
  const kept = useRef<() => void>(undefined)
  const listen = useCallback((listener: () => void) => {
    kept.current = thread ? source.open(thread) : undefined
    const off = subscribe(listener)
    return () => { off(); kept.current?.() }
  }, [source, subscribe, thread])
  const get = () => (thread ? source.entries(thread) : undefined)
  return useSyncExternalStore(listen, get, get)
}
