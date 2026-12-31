import type { RemyClient } from "@/bridge/client"
import { hasTime, isoDay } from "@/lib/format"
import type { About, Contact, ContactDraft, CoreCommand, CoreOutbound, CoreQuery, Issue } from "../../../../../brain/src/core-contract"
import { grant, regrant, toolsFor, withTools } from "./agents"
import type { Carrier } from "./carry"
import type { Copy } from "./copy"
import { PLAN, STOP_PICKED, TELL } from "./features"
import * as from from "./from-core"
import { cantCode, draftOf, samePieces, withRepo, type Answer, type Command, type FileInfo, type IssuePatch, type PlanDraftPiece, type Work } from "./model"
import { Refused, UNSURE } from "./refused"
import { startFolders } from "./start-folder"
import { transient } from "./outbox"

type Reply = Extract<CoreOutbound, { type: "core" }>
export const discussion = (issue?: Issue) => issue?.source ? issue.discussion ?? issue.revision : issue && 0
export const bodyRead = ({ body_at, body_revision, excerpt }: Issue, text: string) => ({ body_at, body_revision, excerpt, text })

interface PressHost {
  copy: Copy
  client: Pick<RemyClient, "state" | "undo" | "undoDid" | "completeTask">
  carrier: Carrier
  saving: Map<string, Promise<unknown>>
  bodies: Map<string, ReturnType<typeof bodyRead>>
  ended: from.Stops
  reminds: boolean
  features: string[]
  durable: boolean
  assignOnly?: boolean
  current(): boolean
  queued(id: string): boolean
  subscribe(listener: () => void): () => void
  changed(): void
  read(): Work
  photo(id: string): Promise<string>
  removeRunner(id: string): Promise<unknown>
  get(query: CoreQuery): Promise<Reply>
  take(reply: Pick<Reply, "changes" | "events">): void
  change(command: CoreCommand, key?: string, limit?: number): Promise<Reply>
}

/** How long a Stop may take to be confirmed before he is told it wasn’t. */
const STOP_MS = 5_000

function taking(issue: Issue, { assignee, state }: IssuePatch) {
  const now = issue.assignee === "me" ? "me" : issue.assignee?.agent
  return assignee && assignee !== "me" && (assignee !== now || state === "doing") ? assignee : undefined
}

export function startsIssue(copy: Copy, issue: Issue | undefined, patch: IssuePatch): boolean {
  if (!issue || !taking(issue, patch)) return false
  const state = patch.state ?? issue.state
  if (state === "done" || state === "canceled") return false
  const busy = copy.all("thread").some((t) => (t.issue === issue.id || issue.links.some((l) => l.kind === "thread" && l.id === t.id)) && t.active)
  const blocked = issue.blocked_by.some((b) => { const state = copy.get("issue", b)?.state; return state && state !== "done" && state !== "canceled" })
  return !busy && !blocked
}

export class CorePress {
  constructor(private host: PressHost) {}

  run = async (command: Command): Promise<Answer> => {
    const { copy } = this.host
    if (command.type.startsWith("plan.") && !this.host.features.includes(PLAN)) throw new Refused("Remy can’t plan work right now.", "unsent")
    switch (command.type) {
      case "thread.start": {
        this.saved(command.project ?? copy.get("issue", command.issue)?.project, command.issue, command.agent)
        await this.host.carrier.send(command.files)
        const { made } = await this.host.change({ op: "thread.create", expect_folder: startFolders.get(command), text: command.text, files: ids(command.files), agent: command.agent, project: command.project, issue: command.issue, runner: command.runner, repo: command.repo, about: command.about?.kind === "area" ? undefined : command.about as About | undefined, effort: command.effort, read_only: command.looks }, command.key)
        return { id: made }
      }
      case "thread.rename": {
        await this.rename(() => copy.get("thread", command.thread), (thread) => thread.title, command.title, command.was, ({ id, revision }) => this.host.change({ op: "thread.update", thread: id, expect: revision, set: { title: command.title } }))
        return {}
      }
      case "thread.delete": return this.remove({ op: "thread.delete", thread: command.thread, helpers: true }, command.undone)
      case "thread.retry":
        this.saved(undefined, copy.get("thread", command.thread)?.issue)
        await this.host.change({ op: "thread.retry", thread: command.thread, review: command.review, ...(command.model && { model: command.model }) })
        return {}
      case "thread.say":
        this.saved(undefined, copy.get("thread", command.thread)?.issue)
        await this.host.carrier.send(command.files)
        await this.host.change({ op: "thread.send", thread: command.thread, text: command.text, files: ids(command.files), queue: command.held }, command.key); return {}
      case "file.delete": return this.dropFile(command.file)
      case "thread.unsay": case "thread.set": case "thread.archive": return this.arrange(command)
      case "tell": {
        if (!this.host.features.includes(TELL)) throw new Refused("Remy can’t message several tasks right now.", "unsent")
        for (const run of command.runs) this.saved(undefined, copy.get("run", run)?.issue)
        const { made } = await this.host.change({ op: "run.tell", project: command.project, runs: command.runs, text: command.text }, command.key)
        return { id: made }
      }
      case "plan.manual": {
        this.saved(command.project)
        const { made } = await this.host.change({ op: "plan.manual", project: command.project, goal: command.goal, pieces: command.pieces.map(draftOf) }, command.key)
        return { id: made }
      }
      case "plan.create": {
        await this.host.carrier.send(command.files)
        const { made } = await this.host.change({ op: "plan.create", project: command.project, goal: command.goal, files: ids(command.files) }, command.key)
        return { id: made }
      }
      case "plan.draft": {
        await this.inTurn(command.plan, () => this.host.change({ op: "plan.draft", plan: command.plan, expect: this.seenPlan(command.plan, command.was).revision, text: command.text }))
        return {}
      }
      case "plan.update": {
        await this.inTurn(command.plan, () => this.host.change({ op: "plan.update", plan: command.plan, expect: this.seenPlan(command.plan, command.was, command.expect).revision, pieces: command.pieces.map(draftOf) }))
        return {}
      }
      case "plan.start": {
        // His last edit is saved first, so what starts is what he saw.
        await this.inTurn(command.plan, async () => {
          const plan = this.seenPlan(command.plan, command.pieces, command.expect)
          for (const piece of plan.pieces) this.saved(plan.project, undefined, piece.agent)
          await this.host.change({ op: "plan.start", plan: plan.id, expect: plan.revision })
        })
        return {}
      }
      case "plan.go": await this.host.change({ op: "plan.go", plan: command.plan, piece: command.piece }); return {}
      case "plan.rename": {
        await this.rename(() => copy.get("plan", command.plan), (plan) => plan.title, command.title, command.was, ({ id, revision }) => this.host.change({ op: "plan.rename", plan: id, expect: revision, title: command.title }))
        return {}
      }
      case "plan.delete": return this.remove({ op: "plan.delete", plan: command.plan, everything: command.everything }, command.undone)
      case "pull.merge": await this.host.change({ op: "pull.merge", thread: command.thread, url: command.url }); return {}
      case "stop.picked": {
        const work = this.host.read()
        if (!this.host.features.includes(STOP_PICKED) || work.offline || work.syncing || work.loading) return { unreached: true }
        const { project, scope } = command
        const reply = await this.host.change({ op: "run.stop", project, scope }, undefined, STOP_MS)
        if (!reply.unconfirmed) return { unreached: true }
        await this.stopped(reply.unconfirmed)
        if (!this.host.current()) return { unreached: true }
        return { unconfirmed: scope.filter(({ id }) => copy.get("run", id)?.state !== "stopped").map(({ id }) => id) }
      }
      case "stop": {
        const reply = await this.host.change(command.thread ? { op: "run.stop", thread: command.thread } : { op: "run.stop", all: true }, undefined, STOP_MS).catch((error) => {
          if (error instanceof Refused && (!error.code || error.code === "unsent") && this.host.current()) return undefined
          throw error
        })
        if (!reply) return { unreached: true }
        const left = await this.stopped(this.host.ended.keep(reply.unconfirmed ?? []))
        return { unconfirmed: [...new Set(left.map((run) => copy.get("run", run)?.thread ?? run))] }
      }
      case "request.answer": await this.host.change({ op: "request.answer", request: command.request, ...("yes" in command ? { yes: command.yes, text: command.text } : { answers: command.answers }) }); return {}
      default: return this.edit(command)
    }
  }

  private async edit(command: Extract<Command, { type: `issue.${string}` | `agent.${string}` | `project.${string}` | `contact.${string}` | "connection.allow" | "computer.remove" | "did.undo" }>): Promise<Answer> {
    const { copy } = this.host
    if (command.type === "issue.comment") this.saved(undefined, command.issue)
    switch (command.type) {
      case "issue.create": {
        const { made } = await this.host.change({ op: "issue.create", issue: { title: command.title, ...this.issuePatch(command.patch ?? {}, command.dueDay) } }, command.key)
        return { id: made }
      }
      case "issue.update": {
        const { issue, patch, was } = command
        const seen = discussion(copy.get("issue", issue))
        return was ? this.inTurn(issue, () => this.reword(issue, patch, was, seen)) : this.updateIssue(issue, patch)
      }
      // What he saw when he pressed it: an issue someone added to since then stays.
      case "issue.delete": return this.remove({ op: "issue.delete", issue: command.issue, expect: copy.get("issue", command.issue)?.revision }, command.undone)
      case "issue.remind": {
        if (!this.host.reminds) throw new Refused("Remy can’t remind you right now.", "unsent")
        await this.host.change({ op: "issue.remind", issue: command.issue, at: command.at ?? null, was: command.was })
        return {}
      }
      case "issue.comment.update": {
        const { type: op, ...change } = command
        if (!this.host.features.includes(op)) throw new Refused("Update Remy to change comments.", "unsent")
        await this.host.change({ op, ...change })
        return {}
      }
      case "issue.comment": await this.host.change({ op: "issue.comment", issue: command.issue, text: command.text }, command.key); return {}
      case "agent.create": {
        const { name, instructions, face, kind, project, schedule, connections } = command.agent
        const grants = this.host.read().connections.flatMap((c) => (connections[c.id] ? [grant(c, connections[c.id])] : []))
        const work = this.host.read()
        const runner = work.subscription && kind === "code" ? from.botMac(work, project) : undefined
        if (work.subscription && !runner) throw new Refused(work.subscription.problem ?? "Choose a coding bot and a project available on your connected Mac.")
        const { made } = await this.host.change({ op: "agent.create", agent: { name, instructions, avatar: face, tools: toolsFor(kind, grants), connections: grants, project, schedule, runner } }, command.key)
        return { id: made }
      }
      case "agent.update": {
        await this.inTurn(command.agent, () => this.updateAgent(command))
        return {}
      }
      case "agent.run": {
        this.saved(undefined, undefined, command.agent)
        const { made } = await this.host.change({ op: "agent.run", agent: command.agent })
        return { id: made }
      }
      case "agent.delete": await this.host.change({ op: "agent.delete", agent: command.agent }); return {}
      case "connection.allow": {
        const access = () => this.host.read().connections.find((c) => c.id === command.connection)?.allowed[command.agent]
        const before = access()
        const allow = () => {
          const agent = copy.get("agent", command.agent)
          const all = this.host.read().connections
          const connection = all.find((c) => c.id === command.connection)
          if (!agent || !connection) throw new Refused("That account is no longer connected.")
          const connections = regrant(agent.connections, all, connection, command.access)
          return this.host.change({ op: "agent.update", agent: agent.id, expect: agent.revision, set: { connections, tools: withTools(agent.tools, connections) } })
        }
        // The list is replaced whole, so a change made meanwhile is read before this one is added to it. One to this same account is his to look at again.
        await allow().catch((error) => { if (error instanceof Refused && error.code === "conflict" && access() === before) return allow(); throw error })
        return {}
      }
      case "project.create": {
        const { made } = await this.host.change({ op: "project.create", project: { name: command.name } }, command.key)
        return { id: made }
      }
      case "project.repo": {
        const entry = () => JSON.stringify(copy.get("project", command.project)?.repos.find((r) => r.repo.toLowerCase() === command.repo.toLowerCase()))
        // What he saw when he asked. One he added a moment ago isn't here yet, and has no settings to lose.
        const known = [undefined, JSON.stringify({ repo: command.repo }), entry()]
        const save = async () => {
          const project = copy.get("project", command.project)
          if (!project) throw new Refused("That project is gone.")
          if (command.remove && !known.includes(entry())) throw new Refused("That changed since you opened it. Check it and try again.")
          const repos = withRepo(project.repos, command.repo, command.remove)
          if (repos.length !== project.repos.length) await this.host.change({ op: "project.update", project: project.id, expect: project.revision, set: { repos } })
        }
        // The list is replaced whole, so a change made meanwhile is read before this one is made to it, and his own are made one after the other.
        await this.inTurn(command.project, () => save().catch((error) => { if (error instanceof Refused && error.code === "conflict") return save(); throw error }))
        return {}
      }
      case "project.rename": {
        await this.rename(() => copy.get("project", command.project), (project) => project.name, command.name, command.was, ({ id, revision }) => this.host.change({ op: "project.update", project: id, expect: revision, set: { name: command.name } }))
        return {}
      }
      case "project.delete": await this.host.change({ op: "project.delete", project: command.project, everything: true }); return {}
      case "contact.create": {
        const { made } = await this.host.change({ op: "contact.create", contact: command.contact }, command.key)
        // Trying again answers with the one made the first time, which may not be here yet, or may be deleted since.
        if (made && !copy.get("contact", made)) this.host.take(await this.host.get({ op: "read", kind: "contact", id: made }))
        return { id: made }
      }
      case "contact.update": return this.inTurn(command.contact, () => this.updateContact(command))
      case "contact.delete": return this.inTurn(command.contact, async () => {
        // Undo brings back everything it held, so nothing goes until all of it is here.
        const { revision, was } = await this.wholeContact(command.contact)
        const undo = { type: "contact.restore", contact: command.contact, was } as const
        try {
          await this.host.change({ op: "contact.delete", contact: command.contact, expect: revision })
        } catch (error) {
          // It may be gone, and this is the only copy left. Bringing back one that is still there changes nothing.
          if (error instanceof Refused && error.message === UNSURE) return { undo, unconfirmed: [command.contact] }
          throw error
        }
        return { undo }
      })
      case "contact.restore": await this.host.change({ op: "contact.restore", contact: command.contact, was: command.was }); return {}
      case "computer.remove": await this.host.removeRunner(command.computer); return {}
      case "did.undo": {
        const recorded = this.host.client.state.did?.items.find((d) => d.id === command.did)
        const undone = recorded ? this.host.client.undoDid(recorded) : this.host.client.undo(command.did, this.host.client.state.activity.find((a) => a.id === command.did)?.run)
        if (!(await undone)) throw new Refused(this.host.client.state.errors["undo-" + command.did] ?? "Couldn’t undo that.")
        return {}
      }
    }
  }

  /** What he changes about a chat besides what is said in it. */
  private async arrange(command: Extract<Command, { type: "thread.unsay" | "thread.set" | "thread.archive" }>): Promise<Answer> {
    if (command.type === "thread.unsay") {
      const waiting = this.host.copy.get("run", command.run)
      if (waiting?.state !== "queued" || waiting.sent) throw new Refused("It already started on that.", "conflict")
      await this.host.change({ op: "run.stop", run: command.run })
      // They were never read. One that can't go now is still there on the words he took back, to be removed.
      for (const file of command.files ?? []) await this.dropFile(file).catch(() => undefined)
    } else if (command.type === "thread.set") {
      const { thread, effort, pinned, looks } = command
      await this.host.change({ op: "thread.update", thread, set: { ...(effort !== undefined && { effort }), ...(pinned !== undefined && { pinned: pinned || null }), ...(looks !== undefined && { read_only: looks || null }) } })
    } else {
      // Helpers first, so none is ever left without the chat it belongs to.
      for (const thread of command.away ? [...command.threads].reverse() : command.threads) await this.host.change({ op: "thread.update", thread, set: { archived: command.away || null } })
    }
    return {}
  }
  /** Writes only over what he started from, so a change made on another device to the same thing is never lost. */
  private async updateAgent({ agent: id, patch, was }: Extract<Command, { type: "agent.update" }>) {
    const now = () => {
      const agent = this.host.copy.get("agent", id)
      if (!agent) throw new Refused("That bot is gone.")
      return { revision: agent.revision, fields: from.agent(agent, this.host.copy) }
    }
    const started = { ...now().fields, ...was }
    const save = async () => {
      const { revision, fields } = now()
      // Off is written as no, nothing or a missing field, and a schedule's parts in any order.
      const plain = (value: unknown) => JSON.stringify(value || undefined, (_, part) => (part && typeof part === "object" && !Array.isArray(part) ? Object.fromEntries(Object.entries(part).sort()) : part))
      const same = (a: unknown, b: unknown) => plain(a) === plain(b)
      if ((Object.keys(patch) as (keyof typeof patch)[]).some((key) => !same(fields[key], started[key]) && !same(fields[key], patch[key]))) {
        throw new Refused("That was changed somewhere else, so nothing was written over.", "conflict")
      }
      await this.host.change({ op: "agent.update", agent: id, expect: revision, set: {
        ...("name" in patch && { name: patch.name }), ...("instructions" in patch && { instructions: patch.instructions }), ...("face" in patch && { avatar: patch.face }),
        ...("schedule" in patch && { schedule: patch.schedule ?? null }), ...("project" in patch && { project: patch.project ?? null }), ...("paused" in patch && { paused: patch.paused || null }),
        ...("asks" in patch && { ask_always: patch.asks === "always" || null, ask_first: patch.asks === "scheduled" || null }), ...("read_only" in patch && { read_only: patch.read_only || null }), ...("sees" in patch && { glance: patch.sees === "titles" || null }),
      } })
    }
    // A refusal for an old version brings the new one, to look at again.
    await save().catch((error) => { if (error instanceof Refused && error.code === "conflict") return save(); throw error })
  }

  private async dropFile(file: string): Promise<Answer> {
    this.host.carrier.forget(file)
    return this.remove({ op: "file.delete", file })
  }

  /** Deletes something once he can't take it back any more. */
  private async remove(command: CoreCommand, undone?: Promise<boolean>): Promise<Answer> {
    if (await undone) return {}
    if (!this.host.current()) throw new Refused("That was for another home.")
    // It may have gone meanwhile, with its project or from another device.
    await this.host.change(command).catch((error) => { if (!(error instanceof Refused && error.code === "not_found")) throw error })
    return {}
  }

  /** Writes a name only over the one he saw. */
  private async rename<T>(find: () => T | undefined, nameOf: (it: T) => string, name: string, was: string, write: (it: T) => Promise<unknown>) {
    const save = async () => {
      const it = find()
      if (!it) throw new Refused("That’s gone.", "not_found")
      if (nameOf(it) === name) return
      if (nameOf(it) !== was) throw new Refused("That was changed somewhere else, so nothing was written over.", "conflict")
      await write(it)
    }
    // Working on it makes a new version too, so one refused for that is written over the new one.
    await save().catch((error) => { if (error instanceof Refused && error.code === "conflict") return save(); throw error })
  }

  private contact(id: string) {
    const contact = this.host.copy.get("contact", id)
    if (!contact) throw new Refused("That contact is gone.", "not_found")
    return contact
  }

  private async wholeContact(id: string) {
    const { revision, ...contact } = this.contact(id)
    return { revision, was: from.contactDraft(contact, contact.photo ? await this.host.photo(id) : undefined) }
  }

  /** Writes only over what he saw, so a change made on another device to the same field is never lost. Undo puts back what this replaced. */
  private async updateContact({ contact: id, set, was }: Extract<Command, { type: "contact.update" }>, again = true): Promise<Answer> {
    const keys = Object.keys(set) as (keyof ContactDraft)[]
    const same = (a: unknown, b: unknown) => JSON.stringify(a || undefined) === JSON.stringify(b || undefined)
    const now = this.contact(id)
    if (keys.some((key) => !same(now[key], was[key]) && !same(now[key], set[key]))) throw new Refused("That was changed somewhere else, so nothing was written over.", "conflict")
    const before: ContactDraft = from.contactDraft(now, now.photo && "photo" in set ? await this.host.photo(id) : undefined)
    let reply: Reply
    try {
      reply = await this.host.change({ op: "contact.update", contact: id, expect: now.revision, set })
    } catch (error) {
      if (again && error instanceof Refused && error.code === "conflict") return this.updateContact({ type: "contact.update", contact: id, set, was }, false)
      throw error
    }
    // What he sent, not what is here now, which another device may have changed since. Only the answer says which picture is his.
    const photo = reply.changes?.flatMap((c) => ("object" in c && c.kind === "contact" && c.object.id === id ? [(c.object as Contact).photo] : [])).at(0)
    if (set.photo && !photo) return {}
    return { undo: { type: "contact.update", contact: id, set: Object.fromEntries(keys.map((key) => [key, before[key] ?? null])), was: Object.fromEntries(keys.map((key) => [key, key === "photo" ? photo : set[key] ?? undefined])) } }
  }

  /** Refuses while his edits to this project's repositories or this issue's words are on their way, because work would start with ones he doesn't see. */
  private saved(project?: string, issue?: string, agent?: string) {
    const pending = (id: string) => this.host.saving.has(id) || this.host.queued(id)
    if (project && pending(project)) throw new Refused("The project’s repositories are still being saved. Try again in a moment.", "unsent")
    if (issue && pending(issue)) throw new Refused("Your edit to this issue is still being saved. Try again in a moment.", "unsent")
    if (agent && pending(agent)) throw new Refused("Your changes to this bot are still being saved. Try again in a moment.", "unsent")
  }

  /** This plan, unless its pieces are no longer the ones he saw. */
  private seenPlan(id: string, pieces: PlanDraftPiece[], expect?: number) {
    const plan = this.host.copy.get("plan", id)
    if (!plan) throw new Refused("That plan is gone.", "not_found")
    if ((expect !== undefined && plan.revision !== expect) || !samePieces(plan.pieces, pieces)) throw new Refused("This plan changed somewhere else. Check it and try again.", "conflict")
    return plan
  }

  /** Makes his edits to one thing one after the other. */
  private async inTurn<T>(key: string, edit: () => Promise<T>): Promise<T> {
    const last = this.host.saving.get(key)
    const saving = last ? last.then(edit, edit) : edit()
    this.host.saving.set(key, saving)
    try { return await saving } finally { if (this.host.saving.get(key) === saving) this.host.saving.delete(key) }
  }

  /** Waits for these runs to end, and returns those that haven’t in time. */
  private stopped(runs: string[]) {
    const left = () => runs.filter((id) => { const run = this.host.copy.get("run", id); return run ? from.active(run) : !this.host.copy.has("run", id) })
    return new Promise<string[]>((done) => {
      const end = () => { clearTimeout(timer); off(); done(left()) }
      const off = this.host.subscribe(() => { if (!left().length) end() })
      const timer = setTimeout(end, STOP_MS)
      if (!left().length) end()
    })
  }

  private issuePatch(all: IssuePatch, dueDay?: string | null) {
    const { state, priority, assignee, ...patch } = all
    const day = dueDay === undefined && all.due !== undefined && !hasTime(all.due) ? isoDay(new Date(all.due)) : dueDay ?? undefined
    return {
      ...patch, ...(this.host.reminds && "due" in all && { due_day: day }), ...(state && { state: from.coreState[state] }), ...(priority !== undefined && { priority: from.corePriority[priority] }),
      ...("assignee" in all && { assignee: assignee === "me" ? "me" as const : assignee === undefined ? undefined : { agent: assignee } }),
    }
  }

  private async updateIssue(id: string, patch: IssuePatch): Promise<Answer> {
    if (id.startsWith(from.TASK)) {
      const task = id.slice(from.TASK.length)
      if (Object.keys(patch).join() !== "state" || !["todo", "done"].includes(patch.state!)) throw new Refused("Change this one in the app it came from.")
      this.host.client.completeTask(task, patch.state === "done")
      return {}
    }
    const { copy } = this.host
    const issue = copy.get("issue", id)
    if (!issue) throw new Refused("That issue is gone.")
    const assignee = taking(issue, patch)
    if (assignee) {
      const { agents, projects } = this.host.read()
      const who = agents.find((a) => a.id === assignee)
      if (cantCode(projects.find((p) => p.id === issue.project), who)) throw new Refused(`${who!.name} can’t write code, so it can’t take ${id}. Give it to Remy or a coding bot.`)
    }
    let started: string | undefined
    const left = { ...patch }
    // Giving it to a bot starts the bot, and the brain says who has it and that it is in progress once the work begins. If it can't start, the issue stays as it was.
    const start = !this.host.assignOnly && startsIssue(copy, issue, patch)
    if (assignee && patch.state === "doing" && !start) throw new Refused("This issue wasn’t ready to start. Check its status and try again.", "unsent")
    if (assignee && start) {
      this.saved(issue.project, id, assignee)
      const at = copy.get("project", issue.project), who = copy.get("agent", assignee)
      if (!who) throw new Refused("That bot is gone.", "not_found")
      const project = at && from.project(at), agent = from.agent(who, copy)
      const coding = from.codes(project, agent)
      const coder = coding ? from.coderFor(from.available(this.host.read(), agent, project?.id), project, agent) : undefined
      const why = coding && from.refusal(coder, project)
      if (why) throw new Refused(why)
      // The issue's own words can be someone else's, so they reach the bot as the issue and never as what he said.
      const expect_issue = { title: issue.title, body_revision: issue.body_revision ?? null, assignee: issue.assignee ?? null, instructions: who.instructions }
      started = (await this.host.change({ op: "thread.create", agent: assignee, issue: id, expect_issue, runner: coder?.id, repo: coder && project?.repo, text: "Work on this issue." }).catch((error) => {
        const there = copy.all("thread").find((t) => t.issue === id && t.active && t.agent === assignee)
        if (error instanceof Refused && error.code === "conflict" && there) return { made: there.id }
        throw error
      })).made
      // The brain also takes a reviewed one back into progress, unless a pull request holds it there.
      if (issue.state === "todo" || issue.state === "backlog" || issue.state === "in_review") {
        if (left.state === "doing") delete left.state
        if (!issue.assignee) delete left.assignee
      }
    }
    if (Object.keys(left).length) await this.host.change({ op: "issue.update", issue: id, set: cleared(this.issuePatch(left)) })
    return { id: started }
  }

  /** New words over the ones he started from. If another device got there first, nothing is written over. */
  private async reword(id: string, { title, body }: IssuePatch, was: IssuePatch, seen: number | undefined, again = true): Promise<Answer> {
    const found = (reply: Reply) => reply.changes?.flatMap((c) => ("object" in c && c.kind === "issue" && c.object.id === id ? [c.object as Issue] : [])).at(0)
    if (!this.host.current()) throw new Refused("That was for another home.", "unsent")
    const read = await this.host.get({ op: "read", kind: "issue", id }).catch(error => {
      if (this.host.durable && this.host.current() && transient(error)) return undefined
      throw error
    })
    if (!this.host.current()) throw new Refused("That was for another home.", "unsent")
    const issue = read ? found(read) : this.host.copy.get("issue", id)
    if (!issue) throw new Refused("That issue is gone.")
    const latest = this.host.copy.get("issue", id)
    if ((seen || issue.source || latest?.source) && (!latest || discussion(issue) !== seen || discussion(latest) !== seen || issue.revision < latest.revision)) {
      throw new Refused("That issue changed. Check it and try again.", "conflict")
    }
    const moved = (now: string, from?: string, to?: string) => from !== undefined && now !== from && now !== to
    const current = read ? read.body ?? "" : this.host.bodies.get(id)?.text
    if (moved(issue.title, was.title, title) || (current !== undefined && moved(current, was.body, body))) {
      if (read) this.host.take({ changes: read.changes })
      if (read) this.host.bodies.set(id, bodyRead(issue, read.body ?? ""))
      this.host.changed()
      throw new Refused("That was changed somewhere else, so nothing was written over.", "conflict")
    }
    try {
      const made = found(await this.host.change({ op: "issue.update", issue: id, expect: issue.revision, set: { title, body } }))
      if (!this.host.current()) throw new Refused("That was for another home.")
      if (made && body !== undefined && this.host.copy.get("issue", id)?.revision === made.revision) this.host.bodies.set(id, bodyRead(made, body))
      this.host.changed()
      return {}
    } catch (error) {
      if (again && error instanceof Refused && error.code === "conflict") return this.reword(id, { title, body }, was, seen, false)
      throw error
    }
  }
}

const ids = (files?: readonly FileInfo[]) => (files?.length ? files.map(({ id }) => id) : undefined)

/** A field he emptied is cleared, not left as it was. */
const cleared = <T extends object>(fields: T) => Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, value ?? null])) as { [K in keyof T]: T[K] | null }
