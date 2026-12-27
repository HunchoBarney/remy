import { homeKey } from "@/bridge/snapshot"
import type { RemyClient } from "@/bridge/client"
import type { Bridge, Inbound, Outbound } from "@/bridge/types"
import { isShown, onShown } from "@/hooks/use-awake"
import { doneRows } from "@/lib/did"
import { share } from "@/lib/share"
import { hasTime, isoDay } from "@/lib/format"
import type { About, Contact, ContactDraft, CoreCommand, CoreEvent, CoreFile, CoreInbound, CoreOutbound, CoreQuery, Issue, Run, Thread } from "../../../../../brain/src/core-contract"
import { grant, regrant, toolsFor, withTools } from "./agents"
import { Carrier } from "./carry"
import { Copy } from "./copy"
import { CONTACTS, CORE, DELETE, FILES, neededBy, PLAN, REMINDERS, RUNNERS, TELL } from "./features"
import * as from from "./from-core"
import { cantCode, draftOf, emptyWork, samePieces, withRepo, type About as Open, type Answer, type Command, type Entry, type FileInfo, type Invite, type IssuePatch, type PlanDraftPiece, type SavedContact, type Work, type Workspace } from "./model"
import { printedBy } from "./printed"
import { OFFLINE, Refused, UNSURE } from "./refused"
import { Seen } from "./seen"
import type { WorkSource } from "./store"

export { CORE, Refused }

type Reply = Extract<CoreOutbound, { type: "core" }>
/** Adding and removing computers is asked beside the core, on the same connection (docs/core-protocol.md). */
type RunnersInbound = { type: "runners.invite"; id: string } | { type: "runners.remove"; id: string; runner: string }
type Invited = { type: "runners.invite"; id: string } & ({ code: string; command?: string } | { error: string })
type Asked = CoreInbound | RunnersInbound
type Sent<M = Asked> = M extends Asked ? Omit<M, "id"> : never
type Answered<S> = S extends { type: "runners.invite" } ? Invited : Reply
interface Waiting { message: Asked; done: (reply: never) => void; fail: (error: Error) => void; timer: ReturnType<typeof setTimeout> }

const ANSWER_MS = 20_000
const RETRY_MS = 2_000
/** A part of a file is bigger than anything else he sends, and goes on by itself after a drop. */
const PART_MS = 60_000
/** How long a Stop may take to be confirmed before he is told it wasn’t. */
const STOP_MS = 5_000
/** Steps and words arrive many times a second; the screen follows ten. */
const LIVE_MS = 100
/** How many conversations he left stay as he left them. */
const LEFT = 8
const MAX_LOGS = 8
/** A code is good for ten minutes. Counted here, because this Mac's clock and the brain's can differ. */
const CODE_MS = 10 * 60_000
/** One with less time left than this is replaced. */
const CODE_LEFT_MS = 60_000
const inviteErrors: Record<string, string> = {
  rate_limited: "Too many codes for now. Try again in an hour.",
  too_many: "You have 20 computers, which is the most. Remove one first.",
}
/** A diff past this is one to read in his editor. */
const MAX_PATCH = 2_000_000
const uuid = () => crypto.randomUUID()

/**
 * The shared core over the app's bridge: one copy that opens once, catches up after a drop, and sends each press with a
 * key so a lost connection never does it twice. What the core doesn't keep yet, the app's client still supplies.
 */
export class CoreSource implements WorkSource {
  private copy = new Copy()
  private lives = new Map<string, from.Live>()
  /** Runs this Mac stopped, with the version of each that the servers had sent by then. Only for this window. */
  private ended = new from.Stops()
  /** Descriptions that were read in full, with the version each one is. */
  private bodies = new Map<string, { at: number; text: string }>()
  private waiting = new Map<string, Waiting>()
  /** The latest edit to each project's repositories, until it ends. */
  private saving = new Map<string, Promise<unknown>>()
  /** Conversations he left last, the newest at the end. Their lines stay, so he finds his place in one and only what is new is read. */
  private left = new Set<string>()
  /** The steps older than the lines that are here, and the first of those lines. */
  private steps = new Map<string, { first: number; events: Promise<CoreEvent[]> }>()
  /** How many screens show each log, newest last. */
  private shown = new Map<string, number>()
  private catching = new Set<string>()
  /** Logs that got an event from further on, which wasn't kept. */
  private behind = new Set<string>()
  /** Logs to read again, because what belongs to them went with the last copy. */
  private stale = new Set<string>()
  /** The words being written that a conversation showed when the link dropped or he left it, after which event. They stay until all that came since is here. */
  private kept = new Map<string, { seq: number; lives: [string, from.Live][] }>()
  private listeners = new Set<() => void>()
  private made?: Work
  private talks = new Map<string, Entry[] | undefined>()
  /** What was last handed out, which the next keeps the unchanged parts of. */
  private was?: Work
  private said = new Map<string, Entry[] | undefined>()
  /** This connection said it has the core. The last one's word doesn't count. */
  private offered = false
  private ready = false
  private loaded = false
  private starting = 0
  private revision?: number
  /** Where the conversations that aren't here yet go on from. */
  private past?: { cursor?: string }
  /** Where the lists of runs and results go on from. `since`: every run made after it is here. `whole`: threads with all their runs here. */
  private history: Partial<Record<"run" | "result", string>> & { since: number; whole: Set<string> } = { since: Infinity, whole: new Set() }
  private counting = false
  /** All his saved contacts are here, and changes keep them so. */
  private people = false
  private card = new WeakMap<Contact, SavedContact>()
  private cards: SavedContact[] = []
  /** The last code, until a computer joins: it is used then, by `joined`. */
  private code?: Invite
  /** He was given a code that no computer is known to have used. It outlives `code` when the next one is refused. */
  private unused = false
  private joined?: string
  private inviting?: Promise<void>
  /** What arrived while opening, kept so nothing falls between the answer and the first change after it. */
  private early: Extract<CoreOutbound, { type: "core.changed" }>[] = []
  generation = 0
  private owner = homeKey()
  private home: number
  private timers = new Map<"live" | "retry" | "people", ReturnType<typeof setTimeout>>()
  /** Steps or words came while the window was out of sight. */
  private late = false
  private seen: Seen
  private to?: string | About | null
  /** Names his last move to `to`, which the brain goes by when it hears of it twice. */
  private aim?: string
  /** The last `aim` the brain took. It keeps that through a drop. */
  private told?: string

  constructor(private bridge: Bridge, private client: Pick<RemyClient, "state" | "subscribe" | "undo" | "undoDid" | "loadDid" | "completeTask" | "files">) {
    this.home = client.state.homeGeneration
    this.seen = new Seen()
  }

  /** Listens until the returned call. The client says when the brain is there and whether it has the core. */
  start(): () => void {
    const { connection, features } = this.client.state
    this.offered = connection === "online" && features.includes(CORE)
    const off = [this.bridge.subscribe((message) => this.receive(message)), this.client.subscribe(() => { if (this.moved()) this.follow() }), onShown((shown) => { if (shown && this.late) this.changed() })]
    this.follow()
    return () => {
      off.forEach((stop) => stop())
      this.timers.forEach(clearTimeout)
      this.carrier.forget()
      this.drop(() => true, OFFLINE)
      this.ready = this.loaded = false
      this.starting++
    }
  }

  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }

  read = (): Work => {
    if (this.made) return this.made
    const { copy, client: { state } } = this
    if (!this.loaded && this.revision === undefined) return this.made = { ...emptyWork, adds: this.adds(), offline: state.connection === "offline", loading: true }
    const group = <T extends { thread: string }>(rows: T[]) => {
      const by = new Map<string, T[]>()
      for (const row of rows) { const held = by.get(row.thread); if (held) held.push(row); else by.set(row.thread, [row]) }
      return by
    }
    const runs = group(copy.all("run").map((run) => (this.ended.has(run.id) ? { ...run, state: "stopped" as const, reason: undefined, stopping: undefined, lost: undefined } : run))), results = group(copy.all("result")), asked = from.asking(copy.all("request"))
    /** Conversations with a run this Mac stopped, by what they are without it. */
    const over = new Map([...this.ended.keys()].map((id) => copy.get("run", id)!).map(({ thread }) => [thread, runs.get(thread)!.find(from.active)?.state ?? "stopped" as const]))
    const sent = new Map<string, CoreFile[]>()
    for (const file of copy.all("file").sort((a, b) => a.created_at - b.created_at)) sent.set(file.parent, [...(sent.get(file.parent) ?? []), file])
    const agents = copy.all("agent").sort((a, b) => Number(b.kind === "remy") - Number(a.kind === "remy") || a.created_at - b.created_at)
    const named = agents.map((a) => from.agent(a, copy))
    return this.made = this.was = share(this.was, {
      agents: named.filter((a) => !a.deleted),
      gone: named.filter((a) => a.deleted),
      projects: copy.all("project").filter((p) => !p.archived).sort((a, b) => a.name.localeCompare(b.name)).map(from.project),
      threads: copy.all("thread").filter((t) => !t.archived).sort((a, b) => b.last_at - a.last_at)
        .map((t) => from.thread({ ...t, state: over.get(t.id) ?? t.state }, runs.get(t.id) ?? [], results.get(t.id) ?? [], this.lives, copy, !this.shown.has(t.id) && !t.active && this.seen.unread(t.id, t.last_at), this.whole(t), asked)),
      archived: copy.all("thread").filter((t) => t.archived).sort((a, b) => b.last_at - a.last_at).map((t) => from.thread(t, [], [], this.lives, copy, false, false)),
      requests: copy.all("request").filter((r) => r.state === "open" && !(r.run && this.ended.has(r.run))).sort((a, b) => b.created_at - a.created_at).map((r) => from.request(r, copy)),
      closed: copy.all("request").filter((r) => r.state !== "open" && (r.mail?.edit || r.unsent)).map((r) => from.request(r, copy)),
      issues: [
        ...copy.all("issue").sort((a, b) => b.updated_at - a.updated_at).map((i) => from.issue(i, this.body(i), copy.logs.get(i.id)?.events)),
        ...(state.tasks?.tasks.map((t) => from.task(t, state.tasks!.lists)) ?? []),
      ],
      connections: from.connections(state.apps, agents.filter((a) => !a.deleted)),
      did: doneRows(state.did, state.activity, state.features, false).map((row) => ("did" in row ? from.record(row.did, agents, copy) : from.did(row.item))),
      moreDid: state.did?.more,
      didError: state.errors["earlier-did"] ?? state.errors["load-did"],
      computers: from.computers(copy.all("runner")),
      coders: from.coders(copy.all("runner")),
      adds: this.adds(),
      invite: this.code,
      joined: this.joined,
      tells: state.features.includes(TELL),
      deletes: state.features.includes(DELETE),
      reminds: this.reminds,
      contacts: state.features.includes(CONTACTS) && this.people ? this.contacts() : undefined,
      told: copy.all("instruction").sort((a, b) => b.created_at - a.created_at).map(from.told),
      plans: state.features.includes(PLAN) ? copy.all("plan").sort((a, b) => b.created_at - a.created_at)
        .map((p) => from.plan({ ...p, pieces: p.pieces.map((piece) => (piece.state === "going" && over.get(piece.thread ?? "") === "stopped" ? { ...piece, state: "stopped" } : piece)) }, sent.get(p.id))) : undefined,
      files: state.features.includes(FILES),
      parallel: Object.fromEntries(copy.all("runner").map((r) => [r.id, r.parallel])),
      offline: state.connection !== "online",
    } satisfies Work as Work)
  }

  stopping = () => {
    const { copy } = this
    const now = this.copy.all("run").filter((run) => run.sent && !run.merge && from.active(run))
    return (threads: string[]) => {
      if (copy !== this.copy) return
      for (const { id, thread } of now) if (threads.includes(thread)) {
        // What they sent since he pressed, such as that it is stopping, is older than this Mac's word.
        this.ended.set(id, this.copy.get("run", id)?.revision ?? 0)
        this.lives.delete(id)
      }
      this.changed()
    }
  }

  resumed = (threads: string[]) => {
    const again = [...this.ended.keys()].filter((id) => threads.includes(this.copy.get("run", id)?.thread ?? ""))
    again.forEach((id) => this.ended.delete(id))
    if (again.length) this.changed()
  }

  private get reminds() { return this.client.state.features.includes(REMINDERS) }

  /** The same list until one of them changes, because everyone he knows is worked out from it. */
  private contacts() {
    const cards = this.copy.all("contact").map((contact) => {
      let card = this.card.get(contact)
      if (!card) this.card.set(contact, card = from.contact(contact))
      return card
    })
    if (cards.length !== this.cards.length || cards.some((card, i) => card !== this.cards[i])) this.cards = cards
    return this.cards
  }

  photo = async (contact: string) => (await this.get({ op: "read", kind: "contact", id: contact })).body ?? ""

  olderDid = () => this.client.loadDid(Boolean(this.client.state.did) && !this.client.state.errors["load-did"])

  private adds() { return this.client.state.features.includes(RUNNERS) ? this.loaded ? "now" as const : "soon" as const : undefined }

  /** All of it when it was read, and while a newer one is on its way to the screen. */
  private body(issue: Issue) {
    const read = this.bodies.get(issue.id)
    return read && (read.at === issue.body_at || this.shown.has(issue.id)) ? read.text : undefined
  }

  find = (text: string) => this.list({ op: "list", kind: "thread", text: text.slice(0, 200), limit: 50 }).then(() => void this.count())
  helpers = (thread: string) => {
    const { copy } = this
    return copy.helpers(thread, (query) => { this.check(copy); return this.get(query) }).then(() => this.changed())
  }
  away = async () => {
    for (let cursor: string | undefined, more = true; more; more = Boolean(cursor)) cursor = await this.list({ op: "list", kind: "thread", archived: true, limit: 200, cursor })
  }
  older = () => {
    const { past, copy } = this
    return past && this.loaded ? async () => {
      if (copy !== this.copy) return
      const cursor = await this.list({ op: "list", kind: "thread", limit: 200, ...past })
      if (copy !== this.copy) return
      this.past = cursor ? { cursor } : undefined
      this.changed()
      if (this.copy.all("project").length) await Promise.all((["run", "result"] as const).map((kind) => {
        const cursor = this.history[kind]
        return cursor && this.list({ op: "list", kind, limit: 200, cursor })
      }))
      void this.count()
    } : undefined
  }

  entries = (thread: string): Entry[] | undefined => {
    if (this.talks.has(thread)) return this.talks.get(thread)
    const log = this.copy.logs.get(thread)
    const said = log && from.entries(log.events, this.copy.get("thread", thread)?.agent ?? "remy", this.copy, this.writing(thread), this.copy.all("plan").find((plan) => plan.thread === thread)?.updated_at, this.ended.every)
    const runs = this.copy.all("run").filter((run) => run.thread === thread && from.active(run))
    if (said && runs.length && runs.every(({ id }) => this.ended.has(id))) said.push({ id: "ended:" + runs[0].id, at: Math.max(this.copy.get("thread", thread)?.last_at ?? 0, said.at(-1)?.at ?? 0), kind: "notice", text: "Stopped" })
    const made = said && share(this.said.get(thread), said)
    this.talks.set(thread, made)
    this.said.set(thread, made)
    return made
  }

  /** The words on screen that aren't a line yet. */
  private writing(log: string) {
    const kept = this.kept.get(log)
    // New ones come after lines that are still on their way.
    if (!kept) return this.catching.has(log) ? [] : [...this.lives].filter(([, live]) => live.log === log && live.text)
    const since = this.copy.logs.get(log)?.events.filter((e) => e.seq > kept.seq && e.body.type === "message" && e.body.from !== "me") ?? []
    return kept.lives.filter(([run]) => !since.some((e) => e.run === run))
  }

  /** The words on screen stay there until `goOn`, or until their message is here. */
  private keep(log: string) {
    if (!this.kept.has(log)) this.kept.set(log, { seq: this.copy.logs.get(log)!.events.at(-1)?.seq ?? 0, lives: this.writing(log) })
  }

  /** All that came since is here. Words nobody has sent again stay until they are, because after a restart the servers wait for the computer that writes them. */
  private goOn(log: string) {
    const kept = this.writing(log)
    if (!this.kept.delete(log)) return
    for (const [id, live] of kept) {
      const run = this.copy.get("run", id), now = this.lives.get(id)
      if (!now?.text && run && from.active(run)) this.lives.set(id, { ...live, step: now?.step })
    }
  }

  open = (log: string) => {
    if (log.startsWith(from.TASK)) return () => {}
    const { copy } = this
    this.shown.set(log, (this.shown.get(log) ?? 0) + 1)
    this.look(log)
    if (this.loaded) void this.load(log)
    return () => {
      if (copy !== this.copy) return
      const left = (this.shown.get(log) ?? 1) - 1
      if (left) return void this.shown.set(log, left)
      this.look(log)
      this.shown.delete(log)
      this.part(log)
      this.talks.delete(log)
      this.said.delete(log)
      // Nothing says any more when that message is finished.
      for (const [run, live] of this.lives) if (live.log === log && live.text) this.lives.set(run, { ...live, text: undefined })
      if (this.loaded) void this.watch()
    }
  }

  private part(log: string) {
    if (!this.copy.logs.has(log) || !log.startsWith("thr_")) return this.forget(log)
    this.keep(log)
    this.left.delete(log)
    this.left.add(log)
    for (const old of [...this.left].slice(0, -LEFT)) { this.left.delete(old); if (!this.shown.has(old)) this.forget(old) }
  }

  private forget(log: string) {
    this.copy.leave(log)
    this.steps.delete(log)
    this.kept.delete(log)
  }

  earlier = (log: string) => {
    const { copy } = this
    const held = copy.logs.get(log)
    if (!held?.more) return undefined
    return async () => {
      if (copy !== this.copy) return
      const reply = await this.get({ op: "events", log, before: held.events[0].seq })
      if (copy !== this.copy) return
      copy.prepend(log, reply.events ?? [], reply.more ?? false)
      this.changed()
    }
  }

  /** The steps from before a conversation's lines that are here. They stay as they are, so they are read once. */
  private stepsBefore(log: string): Promise<CoreEvent[]> {
    const held = this.copy.logs.get(log)
    if (!held?.more) return Promise.resolve([])
    const first = held.events[0].seq, read = this.steps.get(log)
    if (read?.first === first) return read.events
    const events = this.readSteps(log, first)
    this.steps.set(log, { first, events })
    events.catch(() => { if (this.steps.get(log)?.events === events) this.steps.delete(log) })
    return events
  }

  private async readSteps(log: string, first: number) {
    const { copy } = this
    const events: CoreEvent[] = []
    for (let before: number | undefined = first; before !== undefined;) {
      const reply: Reply = await this.get({ op: "events", log, before, limit: 200 })
      this.check(copy)
      events.unshift(...(reply.events ?? []).filter(({ body }) => body.type === "step"))
      before = reply.more ? reply.events?.at(0)?.seq : undefined
    }
    return events
  }

  commands = async (thread: string) => {
    const { copy } = this
    const before = await this.stepsBefore(thread)
    this.check(copy)
    return from.commands([...before, ...(this.copy.logs.get(thread)?.events ?? [])], this.copy)
  }

  private printer = printedBy((what) => this.ask(what), MAX_PATCH)
  private carrier = new Carrier(() => this.client.files, (part) => this.change(part, undefined, PART_MS), (what) => this.ask(what))
  file = (file: Pick<FileInfo, "id" | "type">) => this.carrier.read(file)

  output = this.printer.output
  printed = this.printer.printed

  workspace = async (thread: string): Promise<Workspace> => {
    const { copy } = this, t = copy.get("thread", thread)
    const diff = t && from.changesOf(t, copy.all("result").filter((r) => r.thread === thread), copy)
    if (!diff?.full) return {}
    let patch = ""
    for (let offset: number | undefined = 0; offset !== undefined && patch.length < MAX_PATCH;) {
      const part: Reply = await this.ask({ type: "core.fetch", result: diff.id, ...(offset && { offset }) })
      this.check(copy)
      patch += part.text ?? ""
      offset = part.next
    }
    return { patch }
  }

  invite = (another = false): Promise<void> => this.inviting ??= this.newCode(another).finally(() => { this.inviting = undefined })
  private async newCode(another: boolean) {
    const now = Date.now()
    if (!another && this.code && this.code.until - now > CODE_LEFT_MS) return
    // The brain ends the last one as it makes the next, also if its answer never gets here.
    this.code = undefined
    this.changed()
    const { copy } = this
    const reply = await this.ask({ type: "runners.invite" })
    this.check(copy)
    if ("error" in reply || !reply.command) throw new Refused(("error" in reply && inviteErrors[reply.error]) || "Couldn’t make a code. Try again.")
    this.code = { code: reply.code, command: reply.command, until: now + CODE_MS }
    this.unused = true
    this.changed()
  }

  /** `had` says which computers were here before `changes`. One more, or one that came and went, used the code, or the one before it if the next is on its way or was refused. */
  private spend(changes: Reply["changes"] = [], had: (id: string) => boolean) {
    for (const change of changes) if ((this.unused || this.inviting) && change.kind === "runner") {
      const id = "gone" in change ? change.gone : change.object.id
      if (had(id) || !from.isAdded(id)) continue
      this.code = undefined
      this.unused = false
      if (!("gone" in change)) this.joined = id
    }
  }

  run = async (command: Command): Promise<Answer> => {
    const { copy } = this
    if (command.type.startsWith("plan.") && !this.client.state.features.includes(PLAN)) throw new Refused("Remy can’t plan work right now.", "unsent")
    switch (command.type) {
      case "thread.start": {
        this.saved(command.project ?? copy.get("issue", command.issue)?.project, command.issue, command.agent)
        await this.carrier.send(command.files)
        this.check(copy)
        const { made } = await this.change({ op: "thread.create", text: command.text, files: ids(command.files), agent: command.agent, project: command.project, issue: command.issue, runner: command.runner, repo: command.repo, about: command.about?.kind === "area" ? undefined : command.about as About | undefined, effort: command.effort, read_only: command.looks }, command.key)
        return { id: made }
      }
      case "thread.rename": {
        await this.rename(() => copy.get("thread", command.thread), (thread) => thread.title, command.title, command.was, ({ id, revision }) => this.change({ op: "thread.update", thread: id, expect: revision, set: { title: command.title } }))
        return {}
      }
      case "thread.delete": return this.remove({ op: "thread.delete", thread: command.thread, helpers: true }, command.undone)
      case "thread.say":
        this.saved(undefined, copy.get("thread", command.thread)?.issue)
        await this.carrier.send(command.files)
        this.check(copy)
        await this.change({ op: "thread.send", thread: command.thread, text: command.text, files: ids(command.files), queue: command.held }, command.key); return {}
      case "file.delete": return this.dropFile(command.file)
      case "thread.unsay": case "thread.set": case "thread.archive": return this.arrange(command)
      case "tell": {
        if (!this.client.state.features.includes(TELL)) throw new Refused("Remy can’t message several tasks right now.", "unsent")
        for (const run of command.runs) this.saved(undefined, copy.get("run", run)?.issue)
        const { made } = await this.change({ op: "run.tell", project: command.project, runs: command.runs, text: command.text }, command.key)
        return { id: made }
      }
      case "plan.create": {
        await this.carrier.send(command.files)
        this.check(copy)
        const { made } = await this.change({ op: "plan.create", project: command.project, goal: command.goal, files: ids(command.files) }, command.key)
        return { id: made }
      }
      case "plan.draft": {
        await this.inTurn(command.plan, () => this.change({ op: "plan.draft", plan: command.plan, expect: this.seenPlan(command.plan, command.was).revision, text: command.text }))
        return {}
      }
      case "plan.update": {
        await this.inTurn(command.plan, () => this.change({ op: "plan.update", plan: command.plan, expect: this.seenPlan(command.plan, command.was).revision, pieces: command.pieces.map(draftOf) }))
        return {}
      }
      case "plan.start": {
        // His last edit is saved first, so what starts is what he saw.
        await this.inTurn(command.plan, async () => {
          const plan = this.seenPlan(command.plan, command.pieces)
          this.saved(plan.project)
          await this.change({ op: "plan.start", plan: plan.id, expect: plan.revision })
        })
        return {}
      }
      case "plan.go": await this.change({ op: "plan.go", plan: command.plan, piece: command.piece }); return {}
      case "plan.rename": {
        await this.rename(() => copy.get("plan", command.plan), (plan) => plan.title, command.title, command.was, ({ id, revision }) => this.change({ op: "plan.rename", plan: id, expect: revision, title: command.title }))
        return {}
      }
      case "plan.delete": return this.remove({ op: "plan.delete", plan: command.plan, everything: command.everything }, command.undone)
      case "pull.merge": await this.change({ op: "pull.merge", thread: command.thread, url: command.url }); return {}
      case "stop": {
        const { home } = this
        const reply = await this.change(command.thread ? { op: "run.stop", thread: command.thread } : { op: "run.stop", all: true }, undefined, STOP_MS).catch((error) => {
          if (error instanceof Refused && (!error.code || error.code === "unsent") && this.home === home) return undefined
          throw error
        })
        if (!reply) return { unreached: true }
        this.check(copy)
        const left = await this.stopped(this.ended.keep(reply.unconfirmed ?? []))
        return { unconfirmed: [...new Set(left.map((run) => copy.get("run", run)?.thread ?? run))] }
      }
      case "request.answer": await this.change({ op: "request.answer", request: command.request, ...("yes" in command ? { yes: command.yes, text: command.text } : { answers: command.answers }) }); return {}
      case "issue.create": {
        const { made } = await this.change({ op: "issue.create", issue: { title: command.title, ...this.issuePatch(command.patch ?? {}) } }, command.key)
        return { id: made }
      }
      case "issue.update": {
        const { issue, patch, was } = command
        return was ? this.inTurn(issue, () => this.reword(issue, patch, was)) : this.updateIssue(issue, patch)
      }
      // What he saw when he pressed it: an issue someone added to since then stays.
      case "issue.delete": return this.remove({ op: "issue.delete", issue: command.issue, expect: copy.get("issue", command.issue)?.revision }, command.undone)
      case "issue.remind": {
        if (!this.reminds) throw new Refused("Remy can’t remind you right now.", "unsent")
        await this.change({ op: "issue.remind", issue: command.issue, at: command.at ?? null, was: command.was })
        return {}
      }
      case "issue.comment":
        this.saved(undefined, command.issue)
        await this.change({ op: "issue.comment", issue: command.issue, text: command.text }, command.key)
        return {}
      case "agent.create": {
        const { name, instructions, face, kind, project, schedule, connections } = command.agent
        const grants = this.read().connections.flatMap((c) => (connections[c.id] ? [grant(c, connections[c.id])] : []))
        const { made } = await this.change({ op: "agent.create", agent: { name, instructions, avatar: face, tools: toolsFor(kind, grants), connections: grants, project, schedule } }, command.key)
        return { id: made }
      }
      case "agent.update": {
        await this.inTurn(command.agent, () => this.updateAgent(command))
        return {}
      }
      case "agent.run": {
        this.saved(undefined, undefined, command.agent)
        const { made } = await this.change({ op: "agent.run", agent: command.agent })
        return { id: made }
      }
      case "agent.delete": await this.change({ op: "agent.delete", agent: command.agent }); return {}
      case "connection.allow": {
        const access = () => this.read().connections.find((c) => c.id === command.connection)?.allowed[command.agent]
        const before = access()
        const allow = () => {
          this.check(copy)
          const agent = copy.get("agent", command.agent)
          const all = this.read().connections
          const connection = all.find((c) => c.id === command.connection)
          if (!agent || !connection) throw new Refused("That account is no longer connected.")
          const connections = regrant(agent.connections, all, connection, command.access)
          return this.change({ op: "agent.update", agent: agent.id, expect: agent.revision, set: { connections, tools: withTools(agent.tools, connections) } })
        }
        // The list is replaced whole, so a change made meanwhile is read before this one is added to it. One to this same account is his to look at again.
        await allow().catch((error) => { if (error instanceof Refused && error.code === "conflict" && access() === before) return allow(); throw error })
        return {}
      }
      case "project.create": {
        const { made } = await this.change({ op: "project.create", project: { name: command.name } }, command.key)
        return { id: made }
      }
      case "project.repo": {
        const entry = () => JSON.stringify(copy.get("project", command.project)?.repos.find((r) => r.repo.toLowerCase() === command.repo.toLowerCase()))
        // What he saw when he asked. One he added a moment ago isn't here yet, and has no settings to lose.
        const known = [undefined, JSON.stringify({ repo: command.repo }), entry()]
        const save = async () => {
          this.check(copy)
          const project = copy.get("project", command.project)
          if (!project) throw new Refused("That project is gone.")
          if (command.remove && !known.includes(entry())) throw new Refused("That changed since you opened it. Check it and try again.")
          const repos = withRepo(project.repos, command.repo, command.remove)
          if (repos.length !== project.repos.length) await this.change({ op: "project.update", project: project.id, expect: project.revision, set: { repos } })
        }
        // The list is replaced whole, so a change made meanwhile is read before this one is made to it, and his own are made one after the other.
        await this.inTurn(command.project, () => save().catch((error) => { if (error instanceof Refused && error.code === "conflict") return save(); throw error }))
        return {}
      }
      case "project.rename": {
        await this.rename(() => copy.get("project", command.project), (project) => project.name, command.name, command.was, ({ id, revision }) => this.change({ op: "project.update", project: id, expect: revision, set: { name: command.name } }))
        return {}
      }
      case "project.delete": await this.change({ op: "project.delete", project: command.project, everything: true }); return {}
      case "contact.create": {
        const { made } = await this.change({ op: "contact.create", contact: command.contact }, command.key)
        // Trying again answers with the one made the first time, which may not be here yet, or may be deleted since.
        if (made && !copy.get("contact", made)) {
          this.check(copy)
          const reply = await this.get({ op: "read", kind: "contact", id: made })
          this.check(copy)
          this.take(reply)
        }
        return { id: made }
      }
      case "contact.update": return this.inTurn(command.contact, () => this.updateContact(command))
      case "contact.delete": return this.inTurn(command.contact, async () => {
        // Undo brings back everything it held, so nothing goes until all of it is here.
        const { revision, was } = await this.wholeContact(command.contact)
        this.check(copy)
        const undo = { type: "contact.restore", contact: command.contact, was } as const
        try {
          await this.change({ op: "contact.delete", contact: command.contact, expect: revision })
        } catch (error) {
          // It may be gone, and this is the only copy left. Bringing back one that is still there changes nothing.
          if (error instanceof Refused && error.message === UNSURE) return { undo, unconfirmed: [command.contact] }
          throw error
        }
        return { undo }
      })
      case "contact.restore": await this.change({ op: "contact.restore", contact: command.contact, was: command.was }); return {}
      case "computer.remove": await this.ask({ type: "runners.remove", runner: command.computer }); return {}
      case "did.undo": {
        const recorded = this.client.state.did?.items.find((d) => d.id === command.did)
        const undone = recorded ? this.client.undoDid(recorded) : this.client.undo(command.did, this.client.state.activity.find((a) => a.id === command.did)?.run)
        if (!(await undone)) throw new Refused(this.client.state.errors["undo-" + command.did] ?? "Couldn’t undo that.")
        return {}
      }
    }
  }

  /** What he changes about a chat besides what is said in it. */
  private async arrange(command: Extract<Command, { type: "thread.unsay" | "thread.set" | "thread.archive" }>): Promise<Answer> {
    const { copy } = this
    if (command.type === "thread.unsay") {
      const waiting = this.copy.get("run", command.run)
      if (waiting?.state !== "queued" || waiting.sent) throw new Refused("It already started on that.", "conflict")
      await this.change({ op: "run.stop", run: command.run })
      // They were never read. One that can't go now is still there on the words he took back, to be removed.
      for (const file of command.files ?? []) {
        this.check(copy)
        await this.dropFile(file).catch(() => undefined)
      }
    } else if (command.type === "thread.set") {
      const { thread, effort, pinned, looks } = command
      await this.change({ op: "thread.update", thread, set: { ...(effort !== undefined && { effort }), ...(pinned !== undefined && { pinned: pinned || null }), ...(looks !== undefined && { read_only: looks || null }) } })
    } else {
      // Helpers first, so none is ever left without the chat it belongs to.
      for (const thread of command.away ? [...command.threads].reverse() : command.threads) {
        this.check(copy)
        await this.change({ op: "thread.update", thread, set: { archived: command.away || null } })
      }
    }
    return {}
  }
  /** Writes only over what he started from, so a change made on another device to the same thing is never lost. */
  private async updateAgent({ agent: id, patch, was }: Extract<Command, { type: "agent.update" }>) {
    const { copy } = this
    const now = () => {
      this.check(copy)
      const agent = this.copy.get("agent", id)
      if (!agent) throw new Refused("That bot is gone.")
      return { revision: agent.revision, fields: from.agent(agent, this.copy) }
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
      await this.change({ op: "agent.update", agent: id, expect: revision, set: {
        ...("name" in patch && { name: patch.name }), ...("instructions" in patch && { instructions: patch.instructions }), ...("face" in patch && { avatar: patch.face }),
        ...("schedule" in patch && { schedule: patch.schedule ?? null }), ...("project" in patch && { project: patch.project ?? null }), ...("paused" in patch && { paused: patch.paused || null }),
        ...("asks" in patch && { ask_always: patch.asks === "always" || null, ask_first: patch.asks === "scheduled" || null }), ...("read_only" in patch && { read_only: patch.read_only || null }), ...("sees" in patch && { glance: patch.sees === "titles" || null }),
      } })
    }
    // A refusal for an old version brings the new one, to look at again.
    await save().catch((error) => { if (error instanceof Refused && error.code === "conflict") return save(); throw error })
  }

  private async dropFile(file: string): Promise<Answer> {
    this.carrier.forget(file)
    return this.remove({ op: "file.delete", file })
  }

  /** Deletes something once he can't take it back any more. */
  private async remove(command: CoreCommand, undone?: Promise<boolean>): Promise<Answer> {
    const { copy } = this
    if (await undone) return {}
    this.check(copy)
    // It may have gone meanwhile, with its project or from another device.
    await this.change(command).catch((error) => { if (!(error instanceof Refused && error.code === "not_found")) throw error })
    return {}
  }

  /** Writes a name only over the one he saw. */
  private async rename<T>(find: () => T | undefined, nameOf: (it: T) => string, name: string, was: string, write: (it: T) => Promise<unknown>) {
    const { copy } = this
    const save = async () => {
      this.check(copy)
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
    const contact = this.copy.get("contact", id)
    if (!contact) throw new Refused("That contact is gone.", "not_found")
    return contact
  }

  private async wholeContact(id: string) {
    const { revision, ...contact } = this.contact(id)
    return { revision, was: from.contactDraft(contact, contact.photo ? await this.photo(id) : undefined) }
  }

  /** Writes only over what he saw, so a change made on another device to the same field is never lost. Undo puts back what this replaced. */
  private async updateContact({ contact: id, set, was }: Extract<Command, { type: "contact.update" }>, again = true): Promise<Answer> {
    const { copy } = this
    const keys = Object.keys(set) as (keyof ContactDraft)[]
    const same = (a: unknown, b: unknown) => JSON.stringify(a || undefined) === JSON.stringify(b || undefined)
    const now = this.contact(id)
    if (keys.some((key) => !same(now[key], was[key]) && !same(now[key], set[key]))) throw new Refused("That was changed somewhere else, so nothing was written over.", "conflict")
    const before: ContactDraft = from.contactDraft(now, now.photo && "photo" in set ? await this.photo(id) : undefined)
    this.check(copy)
    let reply: Reply
    try {
      reply = await this.change({ op: "contact.update", contact: id, expect: now.revision, set })
    } catch (error) {
      this.check(copy)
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
    if (project && this.saving.has(project)) throw new Refused("The project’s repositories are still being saved. Try again in a moment.", "unsent")
    if (issue && this.saving.has(issue)) throw new Refused("Your edit to this issue is still being saved. Try again in a moment.", "unsent")
    if (agent && this.saving.has(agent)) throw new Refused("Your changes to this bot are still being saved. Try again in a moment.", "unsent")
  }

  /** This plan, unless its pieces are no longer the ones he saw. */
  private seenPlan(id: string, pieces: PlanDraftPiece[]) {
    const plan = this.copy.get("plan", id)
    if (!plan) throw new Refused("That plan is gone.", "not_found")
    if (!samePieces(plan.pieces, pieces)) throw new Refused("This plan changed somewhere else. Check it and try again.", "conflict")
    return plan
  }

  private check(copy: Copy) {
    if (copy !== this.copy) throw new Refused("That was for another home.")
  }

  /** Makes his edits to one thing one after the other. */
  private async inTurn<T>(key: string, edit: () => Promise<T>): Promise<T> {
    const { copy } = this
    const last = this.saving.get(key)
    const next = () => { this.check(copy); return edit() }
    const saving = last ? last.then(next, next) : edit()
    this.saving.set(key, saving)
    try { return await saving } finally { if (this.saving.get(key) === saving) this.saving.delete(key) }
  }

  /** Waits for these runs to end, and returns those that haven’t in time. */
  private stopped(runs: string[]) {
    const left = () => runs.filter((id) => { const run = this.copy.get("run", id); return run ? from.active(run) : !this.copy.has("run", id) })
    return new Promise<string[]>((done) => {
      const end = () => { clearTimeout(timer); off(); done(left()) }
      const off = this.subscribe(() => { if (!left().length) end() })
      const timer = setTimeout(end, STOP_MS)
      if (!left().length) end()
    })
  }

  private issuePatch(all: IssuePatch) {
    const { state, priority, assignee, ...patch } = all
    return {
      ...patch, ...(this.reminds && "due" in all && { due_day: all.due === undefined || hasTime(all.due) ? undefined : isoDay(new Date(all.due)) }), ...(state && { state: from.coreState[state] }), ...(priority !== undefined && { priority: from.corePriority[priority] }),
      ...("assignee" in all && { assignee: assignee === "me" ? "me" as const : assignee === undefined ? undefined : { agent: assignee } }),
    }
  }

  private async updateIssue(id: string, patch: IssuePatch): Promise<Answer> {
    if (id.startsWith(from.TASK)) {
      const task = id.slice(from.TASK.length)
      if (Object.keys(patch).join() !== "state" || !["todo", "done"].includes(patch.state!)) throw new Refused("Change this one in the app it came from.")
      this.client.completeTask(task, patch.state === "done")
      return {}
    }
    const { copy } = this
    const issue = copy.get("issue", id)
    if (!issue) throw new Refused("That issue is gone.")
    const { assignee } = patch
    const now = issue.assignee === "me" ? "me" : issue.assignee?.agent
    if (assignee && assignee !== "me" && (assignee !== now || patch.state === "doing")) {
      const { agents, projects } = this.read()
      const who = agents.find((a) => a.id === assignee)
      if (cantCode(projects.find((p) => p.id === issue.project), who)) throw new Refused(`${who!.name} can’t write code, so it can’t take ${id}. Give it to Remy or a coding bot.`)
    }
    const busy = copy.all("thread").some((t) => (t.issue === id || issue.links.some((l) => l.kind === "thread" && l.id === t.id)) && t.active)
    const blocked = issue.blocked_by.some((b) => { const state = copy.get("issue", b)?.state; return state && state !== "done" && state !== "canceled" })
    const open = !["done", "canceled"].includes(from.coreState[patch.state ?? "todo"]) && (patch.state || !["done", "canceled"].includes(issue.state))
    let started: string | undefined
    const left = { ...patch }
    // Giving it to a bot starts the bot, and the brain says who has it and that it is in progress once the work begins. If it can't start, the issue stays as it was.
    if (assignee && assignee !== "me" && (assignee !== now || patch.state === "doing") && open && !busy && !blocked) {
      this.saved(issue.project, id, assignee)
      const at = copy.get("project", issue.project), who = copy.get("agent", assignee)
      const project = at && from.project(at), agent = who && from.agent(who, copy)
      const coding = from.codes(project, agent)
      const coder = coding ? from.coderFor(from.coders(copy.all("runner")), project, agent) : undefined
      const why = coding && from.refusal(coder, project)
      if (why) throw new Refused(why)
      // The issue's own words can be someone else's, so they reach the bot as the issue and never as what he said.
      started = (await this.change({ op: "thread.create", agent: assignee, issue: id, runner: coder?.id, repo: coder && project?.repo, text: "Work on this issue." }).catch((error) => {
        const there = copy.all("thread").find((t) => t.issue === id && t.active && t.agent === assignee)
        if (error instanceof Refused && error.code === "conflict" && there) return { made: there.id }
        throw error
      })).made
      this.check(copy)
      // The brain also takes a reviewed one back into progress, unless a pull request holds it there.
      if (issue.state === "todo" || issue.state === "backlog" || issue.state === "in_review") {
        if (left.state === "doing") delete left.state
        if (!issue.assignee) delete left.assignee
      }
    }
    if (Object.keys(left).length) await this.change({ op: "issue.update", issue: id, set: cleared(this.issuePatch(left)) })
    return { id: started }
  }

  /** New words over the ones he started from. If another device got there first, nothing is written over. */
  private async reword(id: string, { title, body }: IssuePatch, was: IssuePatch, again = true): Promise<Answer> {
    const found = (reply: Reply) => reply.changes?.flatMap((c) => ("object" in c && c.kind === "issue" && c.object.id === id ? [c.object as Issue] : [])).at(0)
    const { copy } = this
    const read = await this.get({ op: "read", kind: "issue", id })
    this.check(copy)
    const issue = found(read)
    if (!issue) throw new Refused("That issue is gone.")
    const moved = (now: string, from?: string, to?: string) => from !== undefined && now !== from && now !== to
    if (moved(issue.title, was.title, title) || moved(read.body ?? "", was.body, body)) {
      this.take({ changes: read.changes })
      this.bodies.set(id, { at: issue.body_at, text: read.body ?? "" })
      this.changed()
      throw new Refused("That was changed somewhere else, so nothing was written over.", "conflict")
    }
    try {
      const made = found(await this.change({ op: "issue.update", issue: id, expect: issue.revision, set: { title, body } }))
      this.check(copy)
      if (made && body !== undefined) this.bodies.set(id, { at: made.body_at, text: body })
      this.changed()
      return {}
    } catch (error) {
      this.check(copy)
      if (again && error instanceof Refused && error.code === "conflict") return this.reword(id, { title, body }, was, false)
      throw error
    }
  }

  // The connection.

  private from: unknown[] = []
  /** Whether the client changed anything the work is made from. Most of what it does, like a letter he types, is not. */
  private moved() {
    const { homeGeneration, connection, features, apps, tasks, did, activity, errors } = this.client.state
    const now = [homeGeneration, connection, features, apps, tasks, did, activity, errors]
    const moved = now.some((value, i) => value !== this.from[i])
    this.from = now
    return moved
  }

  private follow() {
    const { state } = this.client
    const key = homeKey()
    if (state.homeGeneration !== this.home || key !== this.owner) {
      this.starting++
      this.generation++
      this.owner = key
      clearTimeout(this.timers.get("retry"))
      this.home = state.homeGeneration
      this.drop(() => true, "That was for another home.")
      this.copy = new Copy()
      this.saving.clear()
      this.catching.clear()
      this.behind.clear()
      this.stale.clear()
      this.cards = []
      this.carrier.forget()
      this.lives.clear()
      this.kept.clear()
      this.steps.clear()
      this.said.clear()
      this.was = undefined
      this.early = []
      this.seen = new Seen()
      this.ended.clear()
      this.bodies.clear()
      this.shown.clear()
      this.left.clear()
      this.told = undefined
      // Where his words went was the last home's.
      if (this.to !== undefined) (this.to = null, this.aim = uuid())
      this.code = this.joined = undefined
      this.unused = false
      this.revision = this.past = undefined
      this.history = { since: Infinity, whole: new Set() }
      this.ready = this.loaded = this.people = false
    }
    const ready = state.connection === "online" && this.offered && (typeof window === "undefined" || Boolean(key))
    if (ready !== this.ready) {
      this.ready = ready
      if (ready) void this.begin()
      else {
        this.starting++
        this.loaded = false
        for (const log of this.copy.logs.keys()) this.keep(log)
        this.lives.clear()
        clearTimeout(this.timers.get("retry"))
        this.drop(({ message }) => message.type === "runners.remove", UNSURE)
        // Sent again later, a Stop could reach work that began after he pressed it.
        this.drop(({ message }) => message.type !== "core.change" || message.command.op === "run.stop", OFFLINE)
      }
    }
    this.changed()
  }

  reload = () => {
    clearTimeout(this.timers.get("retry"))
    if (this.ready) void this.begin()
  }

  /** Opens, or catches up from where the last connection ended, then sends again what never got an answer. */
  private async begin() {
    const turn = ++this.starting
    this.early = []
    if (this.told !== this.aim) void this.watch()
    const had = new Set(this.copy.all("runner").map(({ id }) => id))
    try {
      let reply = this.revision === undefined ? undefined : await this.get({ op: "sync", revision: this.revision })
      if (turn !== this.starting) return
      const fresh = !reply || reply.reset
      if (!reply || reply.reset) reply = await this.get({ op: "open" })
      if (turn !== this.starting) return
      if (fresh) {
        this.copy.clear()
        // What belongs to these went with it, so they are read whole again.
        for (const log of this.left) if (!this.shown.has(log)) this.forget(log)
        this.left.clear()
        this.stale = new Set(this.shown.keys())
        this.past = reply.more ? {} : undefined
        this.history = { since: Infinity, whole: new Set() }
      }
      this.spend(reply.changes, (id) => had.has(id))
      // After this long nothing says whether a computer came and went.
      if (fresh) this.code = undefined
      if (fresh) this.people = false
      this.copy.apply(reply.changes)
      this.revision = reply.revision
      this.loaded = true
      for (const late of this.early.splice(0)) this.receive(late as unknown as Inbound)
      this.seen.begin(this.copy.all("thread").map((t) => t.last_at))
      this.changed()
      void this.count()
      void this.listContacts(turn)
      // A brain without it would turn down what the last one may have done.
      const { features } = this.client.state
      this.drop(({ message }) => {
        const needed = message.type === "core.change" && neededBy(message.command)
        return Boolean(needed && !features.includes(needed))
      }, UNSURE)
      for (const { message } of this.waiting.values()) if (message.type === "core.change") this.post(message)
      for (const log of this.shown.keys()) void this.load(log)
      if (fresh) await Promise.all([this.list({ op: "list", kind: "issue", state: ["done", "canceled"], limit: 100 }), this.list({ op: "list", kind: "result", limit: 200 }),
        // His latest chat with Remy may be older than everything opened.
        ...(reply.more ? [this.list({ op: "list", kind: "thread", agent: "remy", project: "", limit: 20 })] : [])])
      void this.count()
    } catch {
      if (turn === this.starting && this.ready && !this.loaded) this.timers.set("retry", setTimeout(() => void this.begin(), RETRY_MS))
    }
  }

  private async listContacts(turn: number) {
    if (turn !== this.starting || this.people || !this.client.state.features.includes(CONTACTS)) return
    try {
      for (let cursor: string | undefined, more = true; more; more = Boolean(cursor)) {
        cursor = await this.list({ op: "list", kind: "contact", limit: 200, cursor })
        if (turn !== this.starting) return
      }
      this.people = true
      this.changed()
    } catch {
      if (turn === this.starting && this.ready) this.timers.set("people", setTimeout(() => void this.listContacts(turn), RETRY_MS))
    }
  }

  private async list(query: CoreQuery) {
    const history = this.history
    const { changes, cursor } = await this.get(query)
    if (history !== this.history) return
    if (query.op === "list" && (query.kind === "run" || query.kind === "result")) history[query.kind] = cursor
    if (query.op === "list" && query.kind === "run") history.since = cursor ? (changes!.at(-1) as { object: Run }).object.created_at : 0
    this.copy.apply(changes)
    this.changed()
    return cursor
  }

  /** An imported one has the time its own app gave it, which says nothing about its runs. */
  private whole = (thread: Thread) => (!thread.source && thread.created_at > this.history.since) || this.history.whole.has(thread.id)

  /** Something says what a task changed, but not yet whether that is where it works now. */
  private unsure = (thread: Thread) => this.copy.all("result").some((r) => r.kind === "diff" && r.thread === thread.id && from.isHere(thread, r, this.copy) === undefined)

  /** Gets the runs still missing from the projects' tasks: the newest of all first, then the rest of each task that has older ones. Also those of any other task whose changes can't be placed without. */
  private async count() {
    if (this.counting || !this.loaded) return
    this.counting = true
    const { copy, history } = this
    try {
      if (history.since === Infinity && copy.all("project").length) await this.list({ op: "list", kind: "run", limit: 200 })
      for (let next: Thread | undefined; history === this.history && (next = copy.all("thread").find((t) => !t.archived && !this.whole(t) && (t.project || this.unsure(t))));) {
        for (let cursor: string | undefined, more = true; more; more = Boolean(cursor)) {
          const reply: Reply = await this.get({ op: "list", kind: "run", thread: next.id, limit: 200, cursor })
          if (history !== this.history) return
          copy.apply(reply.changes)
          cursor = reply.cursor
        }
        history.whole.add(next.id)
        this.changed()
      }
    } catch { /* The next change or connection goes on from here. */ } finally {
      this.counting = false
      if (history !== this.history) void this.count()
    }
  }

  private async watch() {
    const { to: talk, aim } = this
    await this.ask({ type: "core.watch", logs: [...this.shown.keys()].slice(-MAX_LOGS), talk, aim }).then(() => { this.told = aim }, () => undefined)
  }

  talk = (to: string | Open | null) => {
    const next = to && typeof to === "object" && to.kind === "area" ? null : to as string | About | null
    this.to = next
    this.aim = uuid()
    if (this.ready) return void this.watch()
    // The Mac sends it ahead of what he says before the brain is back.
    this.bridge.send({ type: "core.watch", id: "core-" + uuid(), logs: [], talk: next, aim: this.aim } as unknown as Outbound)
  }

  /** Shows one log: watched first, so nothing falls between the read and the next event. */
  private async load(log: string) {
    const kind = log.startsWith("thr_") ? "thread" : "issue"
    const { copy } = this
    copy.expect(log)
    void this.watch()
    try {
      if (this.copy.logs.has(log)) {
        this.keep(log)
        await this.catchUp(log)
        if (copy !== this.copy || (kind === "thread" && !this.stale.has(log))) return
      }
      const [reply] = await Promise.all([
        this.get({ op: "read", kind, id: log }),
        kind === "thread" && this.get({ op: "list", kind: "request", thread: log, limit: 100 }).then((r) => copy.apply(r.changes)),
      ])
      if (copy !== this.copy) return
      copy.apply(reply.changes)
      this.stale.delete(log)
      const read = reply.changes?.flatMap((c) => ("object" in c && c.kind === "issue" && c.object.id === log ? [c.object as Issue] : [])).at(0)
      if (read && reply.body !== undefined) this.bodies.set(log, { at: read.body_at, text: reply.body })
      if (this.shown.has(log) && !this.copy.logs.has(log)) for (const behind of this.copy.begin(log, { events: reply.events ?? [], more: reply.more ?? false })) void this.catchUp(behind).catch(() => undefined)
      this.changed()
      void this.count()
      if (read && this.shown.has(log) && this.copy.get("issue", log)!.body_at > read.body_at) void this.load(log)
    } catch { /* The next connection loads what is on screen again. */ }
  }

  private async catchUp(log: string) {
    if (this.catching.has(log)) return
    const { copy } = this
    this.catching.add(log)
    try {
      for (let more = true; more && this.copy.logs.has(log);) {
        this.behind.delete(log)
        const reply = await this.get({ op: "events", log, after: this.copy.logs.get(log)!.events.at(-1)?.seq ?? 0, limit: 200 })
        if (copy !== this.copy) return
        copy.append(reply.events)
        // The answer may be from before one that came while it was on its way.
        more = Boolean(reply.more) || this.behind.has(log)
      }
    } finally {
      if (copy === this.copy) {
        this.catching.delete(log)
        // Dropped again before it was all here, or left, it stays as he saw it.
        if (this.ready && this.shown.has(log)) this.goOn(log)
        this.changed()
      }
    }
  }

  private take({ changes = [], events = [] }: Pick<Reply, "changes" | "events">) {
    this.spend(changes, (id) => this.copy.has("runner", id))
    this.copy.apply(changes)
    for (const change of changes) if (change.kind === "file" && "gone" in change) this.carrier.forget(change.gone)
    for (const change of changes) if (change.kind === "issue" && "object" in change) {
      const { id, body_at } = change.object as Issue
      const read = this.bodies.get(id)
      if (read && read.at < body_at && this.shown.has(id)) void this.load(id)
    }
    const behind = this.copy.append(events)
    for (const log of behind) (this.keep(log), this.behind.add(log))
    for (const change of changes) if (change.kind === "run" && ("gone" in change || !from.active(change.object as Run))) this.lives.delete("gone" in change ? change.gone : change.object.id)
    for (const { run, body } of events) if (run && body.type === "message" && body.from !== "me") { const now = this.lives.get(run); if (now?.text) this.lives.set(run, { ...now, text: undefined }) }
    for (const log of behind) void this.catchUp(log).catch(() => undefined)
    for (const log of new Set(events.map((e) => e.log))) if (this.shown.has(log)) this.look(log)
    this.changed()
    void this.count()
  }

  private receive(raw: Inbound) {
    if (raw.type === "home.key") return this.follow()
    if (raw.type === "connection" || raw.type === "features") {
      if (raw.type === "features") this.offered = raw.types.includes(CORE)
      else if (raw.state !== "online") this.offered = false
      return this.follow()
    }
    const message = raw as unknown as CoreOutbound | Invited | { type: "ok"; id: string }
    switch (message.type) {
      case "core.changed":
        if (!this.loaded) return void this.early.push(message)
        this.revision = Math.max(this.revision ?? 0, message.revision)
        return this.take(message)
      case "core.live": {
        const now = this.lives.get(message.run)
        const had = now?.text ?? "", { text, from: at = had.length } = message
        // Words that begin after what is here belong to a message whose start this window hasn't got. The brain sends all of it once this watches.
        this.lives.set(message.run, { log: message.log, at: now?.at ?? Date.now(), step: message.step ?? now?.step, text: text === undefined || at > had.length ? now?.text : had.slice(0, at) + text })
        // These are only there to be looked at, so they wait for him. What starts, ends or needs him goes on.
        if (!isShown()) return void (this.late = true)
        if (!this.timers.has("live")) this.timers.set("live", setTimeout(() => { this.timers.delete("live"); this.changed() }, LIVE_MS))
        return
      }
      case "core":
      case "runners.invite":
      case "ok":
      case "error": {
        const waiting = this.waiting.get(message.id)
        if (!waiting) return
        this.waiting.delete(message.id)
        clearTimeout(waiting.timer)
        if (message.type !== "error") return waiting.done(message as never)
        if (message.current) this.take({ changes: [message.current] })
        waiting.fail(new Refused(message.error || "That didn’t go through. Try again.", message.code))
      }
    }
  }

  private get = (query: CoreQuery) => this.ask({ type: "core.get", query })
  private async change(command: CoreCommand, key: string = uuid(), limit?: number) {
    if (!this.loaded) throw new Refused(OFFLINE, "unsent")
    const { copy } = this
    const reply = await this.ask({ type: "core.change", key, command: JSON.parse(JSON.stringify(command)) as CoreCommand }, limit)
    if (copy !== this.copy) throw new Refused("That was for another home.")
    this.take(reply)
    return reply
  }
  private ask<S extends Sent>(sent: S, limit = ANSWER_MS) {
    if (!this.ready) return Promise.reject(new Refused(OFFLINE, "unsent"))
    return new Promise<Answered<S>>((done, fail) => {
      const message = { ...sent, id: "core-" + uuid() } as unknown as Asked
      const timer = setTimeout(() => { this.waiting.delete(message.id); fail(new Refused(UNSURE)) }, limit)
      this.waiting.set(message.id, { message, done, fail, timer })
      this.post(message)
    })
  }
  private post(message: Asked) {
    const owner = message.type === "core.get" || message.type === "core.change" ? this.owner : undefined
    this.bridge.send(message as unknown as Outbound, owner)
  }
  private drop(which: (waiting: Waiting) => boolean, why: string) {
    for (const [id, waiting] of this.waiting) if (which(waiting)) {
      this.waiting.delete(id)
      clearTimeout(waiting.timer)
      waiting.fail(new Refused(why))
    }
  }

  private look(log: string) {
    const thread = this.copy.get("thread", log)
    if (thread) this.seen.look(log, thread.last_at)
  }
  private changed() {
    // Anything newer from the servers counts instead, except that they lost touch with this Mac, which says nothing about the run.
    for (const [id, revision] of this.ended) { const run = this.copy.get("run", id); if (!run || !from.active(run) || (run.revision !== revision && !run.lost)) this.ended.delete(id) }
    this.late = false
    this.made = undefined
    this.talks.clear()
    this.listeners.forEach((l) => l())
  }
}

const ids = (files?: readonly FileInfo[]) => (files?.length ? files.map(({ id }) => id) : undefined)

/** A field he emptied is cleared, not left as it was. */
const cleared = <T extends object>(fields: T) => Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, value ?? null])) as { [K in keyof T]: T[K] | null }
