import type { RemyClient } from "@/bridge/client"
import { hasTime, isoDay } from "@/lib/format"
import type { CoreCommand, CoreOutbound, CoreQuery, Issue } from "../../../../../brain/src/core-contract"
import type { Copy } from "./copy"
import * as from from "./from-core"
import { cantCode, type Answer, type Command, type IssuePatch, type Work } from "./model"
import { Refused } from "./refused"

type Reply = Extract<CoreOutbound, { type: "core" }>
export type IssueCommand = Extract<Command, { type: `issue.${string}` }>

interface IssueHost {
  copy: Copy
  client: Pick<RemyClient, "completeTask">
  reminds: boolean
  bodies: Map<string, { at: number; text: string }>
  check(): void
  read(): Work
  get(query: CoreQuery): Promise<Reply>
  take(reply: Pick<Reply, "changes">): void
  changed(): void
  saved(project?: string, issue?: string, agent?: string): void
  inTurn(issue: string, edit: () => Promise<Answer>): Promise<Answer>
  change(command: CoreCommand, key?: string): Promise<Reply>
  remove(command: CoreCommand, undone?: Promise<boolean>): Promise<Answer>
}

export function startsIssue(copy: Copy, issue: Issue | undefined, { assignee, state }: IssuePatch) {
  if (!assignee || assignee === "me" || state !== "doing") return false
  if (!issue) return "That issue is gone."
  const busy = copy.all("thread").some((t) => (t.issue === issue.id || issue.links.some((l) => l.kind === "thread" && l.id === t.id)) && t.active)
  const blocked = issue.blocked_by.some((b) => { const state = copy.get("issue", b)?.state; return state && state !== "done" && state !== "canceled" })
  if (busy) return "Someone is already working on this issue."
  if (blocked) return "This issue is still blocked. Try again when the other work is done."
  return true
}

export async function editIssue(command: IssueCommand, host: IssueHost): Promise<Answer> {
  const { copy } = host
  switch (command.type) {
    case "issue.create": {
      const { made } = await host.change({ op: "issue.create", issue: { title: command.title, ...issuePatch(command.patch ?? {}) } }, command.key)
      return { id: made }
    }
    case "issue.update": {
      const { issue, patch, was } = command
      return was ? host.inTurn(issue, () => reword(issue, patch, was)) : updateIssue(issue, patch)
    }
    // What he saw when he pressed it: an issue someone added to since then stays.
    case "issue.delete": return host.remove({ op: "issue.delete", issue: command.issue, expect: copy.get("issue", command.issue)?.revision }, command.undone)
    case "issue.remind": {
      if (!host.reminds) throw new Refused("Remy can’t remind you right now.", "unsent")
      await host.change({ op: "issue.remind", issue: command.issue, at: command.at ?? null, was: command.was })
      return {}
    }
    case "issue.comment":
      host.saved(undefined, command.issue)
      await host.change({ op: "issue.comment", issue: command.issue, text: command.text }, command.key)
      return {}
  }

  function issuePatch(all: IssuePatch) {
    const { state, priority, assignee, ...patch } = all
    return {
      ...patch, ...(host.reminds && "due" in all && { due_day: all.due === undefined || hasTime(all.due) ? undefined : isoDay(new Date(all.due)) }), ...(state && { state: from.coreState[state] }), ...(priority !== undefined && { priority: from.corePriority[priority] }),
      ...("assignee" in all && { assignee: assignee === "me" ? "me" as const : assignee === undefined ? undefined : { agent: assignee } }),
    }
  }

  async function updateIssue(id: string, patch: IssuePatch): Promise<Answer> {
    if (id.startsWith(from.TASK)) {
      const task = id.slice(from.TASK.length)
      if (Object.keys(patch).join() !== "state" || !["todo", "done"].includes(patch.state!)) throw new Refused("Change this one in the app it came from.")
      host.client.completeTask(task, patch.state === "done")
      return {}
    }
    const issue = copy.get("issue", id)
    if (!issue) throw new Refused("That issue is gone.")
    const { assignee } = patch
    const now = issue.assignee === "me" ? "me" : issue.assignee?.agent
    if (assignee && assignee !== "me" && (assignee !== now || patch.state === "doing")) {
      const { agents, projects } = host.read()
      const who = agents.find((a) => a.id === assignee)
      if (cantCode(projects.find((p) => p.id === issue.project), who)) throw new Refused(`${who!.name} can’t write code, so it can’t take ${id}. Give it to Remy or a coding bot.`)
    }
    let started: string | undefined
    const left = { ...patch }
    // Giving it to a bot starts the bot, and the brain says who has it and that it is in progress once the work begins. If it can't start, the issue stays as it was.
    const start = startsIssue(copy, issue, patch)
    if (typeof start === "string") throw new Refused(start, "unsent")
    if (assignee && start) {
      host.saved(issue.project, id, assignee)
      const at = copy.get("project", issue.project), who = copy.get("agent", assignee)
      const project = at && from.project(at), agent = who && from.agent(who, copy)
      const coding = from.codes(project, agent)
      const coder = coding ? from.coderFor(from.coders(copy.all("runner")), project, agent) : undefined
      const why = coding && from.refusal(coder, project)
      if (why) throw new Refused(why)
      // The issue's own words can be someone else's, so they reach the bot as the issue and never as what he said.
      started = (await host.change({ op: "thread.create", agent: assignee, issue: id, runner: coder?.id, repo: coder && project?.repo, text: "Work on this issue." }).catch((error) => {
        const there = copy.all("thread").find((t) => t.issue === id && t.active && t.agent === assignee)
        if (error instanceof Refused && error.code === "conflict" && there) return { made: there.id }
        throw error
      })).made
      host.check()
      // The brain also takes a reviewed one back into progress, unless a pull request holds it there.
      if (issue.state === "todo" || issue.state === "backlog" || issue.state === "in_review") {
        if (left.state === "doing") delete left.state
        if (!issue.assignee) delete left.assignee
      }
    }
    if (Object.keys(left).length) await host.change({ op: "issue.update", issue: id, set: cleared(issuePatch(left)) })
    return { id: started }
  }

  /** New words over the ones he started from. If another device got there first, nothing is written over. */
  async function reword(id: string, { title, body }: IssuePatch, was: IssuePatch, again = true): Promise<Answer> {
    const found = (reply: Reply) => reply.changes?.flatMap((c) => ("object" in c && c.kind === "issue" && c.object.id === id ? [c.object as Issue] : [])).at(0)
    const read = await host.get({ op: "read", kind: "issue", id })
    host.check()
    const issue = found(read)
    if (!issue) throw new Refused("That issue is gone.")
    const moved = (now: string, from?: string, to?: string) => from !== undefined && now !== from && now !== to
    if (moved(issue.title, was.title, title) || moved(read.body ?? "", was.body, body)) {
      host.take({ changes: read.changes })
      host.bodies.set(id, { at: issue.body_at, text: read.body ?? "" })
      host.changed()
      throw new Refused("That was changed somewhere else, so nothing was written over.", "conflict")
    }
    try {
      const made = found(await host.change({ op: "issue.update", issue: id, expect: issue.revision, set: { title, body } }))
      host.check()
      if (made && body !== undefined) host.bodies.set(id, { at: made.body_at, text: body })
      host.changed()
      return {}
    } catch (error) {
      host.check()
      if (again && error instanceof Refused && error.code === "conflict") return reword(id, { title, body }, was, false)
      throw error
    }
  }
}

/** A field he emptied is cleared, not left as it was. */
const cleared = <T extends object>(fields: T) => Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, value ?? null])) as { [K in keyof T]: T[K] | null }
