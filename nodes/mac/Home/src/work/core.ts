import type { RemyClient } from "@/bridge/client"
import { clearing } from "@/bridge/snapshot"
import type { Bridge, Inbound, Outbound } from "@/bridge/types"
import { isShown, onShown } from "@/hooks/use-awake"
import { share } from "@/lib/share"
import type { About, Contact, CoreCommand, CoreEvent, CoreInbound, CoreOutbound, CoreQuery, HostedRunUsage, Issue, Run, Thread } from "../../../../../brain/src/core-contract"
import { hostedReplyRun, personalHostedChat } from "../../../../../brain/src/core/hosted-usage"
import { Carrier } from "./carry"
import { chatReceipts, expiredReply, LateReplies, uncertainRetry } from "./chat-replies"
import { Copy } from "./copy"
import { CONTACTS, CORE, neededBy, REMINDERS, RUNNERS } from "./features"
import { WorkLocalCache } from "./local-cache"
import * as from from "./from-core"
import type { About as Open, Answer, Command, Entry, FileInfo, Invite, IssuePatch, SavedContact, Work, Workspace } from "./model"
import { emptyWork } from "./model"
import { bodyRead, CorePress, discussion, startsIssue } from "./core-press"
import { canQueue, Outbox, transient, type Mutation } from "./outbox"
import { printedBy } from "./printed"
import { OFFLINE, Refused, UNSURE } from "./refused"
import { Seen } from "./seen"
import type { ArchiveHistory, WorkSource } from "./store"

export { CORE, Refused }

type Reply = Extract<CoreOutbound, { type: "core" }>
/** Adding and removing computers is asked beside the core, on the same connection (docs/core-protocol.md). */
type RunnersInbound = { type: "runners.invite"; id: string } | { type: "runners.remove"; id: string; runner: string }
type Invited = { type: "runners.invite"; id: string } & ({ code: string; command?: string } | { error: string })
type Asked = CoreInbound | RunnersInbound
type Sent<M = Asked> = M extends Asked ? Omit<M, "id"> : never
type Answered<S> = S extends { type: "runners.invite" } ? Invited : Reply
interface Waiting { message: Asked; chat?: Command; durable: boolean; done: (reply: never) => void; fail: (error: Error) => void; timer: ReturnType<typeof setTimeout> }

const ANSWER_MS = 20_000
const RETRY_MS = 2_000
/** A part of a file is bigger than anything else he sends, and goes on by itself after a drop. */
const PART_MS = 60_000
/** Steps and words arrive many times a second; the screen follows ten. */
const LIVE_MS = 100
/** How many conversations he left stay as he left them. */
const LEFT = 8
const MAX_LOGS = 8
const HOSTED_USAGE_PAGE = 200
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

type BodyVersion = Pick<Issue, "body_at" | "body_revision" | "excerpt">
const sameBody = (a: BodyVersion, b: BodyVersion) => a.body_revision === b.body_revision && a.body_at === b.body_at && a.excerpt === b.excerpt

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
  private bodies = new Map<string, ReturnType<typeof bodyRead>>()
  private waiting = new Map<string, Waiting>()
  private replies = new LateReplies()
  /** The latest edit to each project's repositories, until it ends. */
  private saving = new Map<string, Promise<unknown>>()
  /** Conversations he left last, the newest at the end. Their lines stay, so he finds his place in one and only what is new is read. */
  private left = new Set<string>()
  private olderUsage = new Map<string, Map<string, HostedRunUsage>>()
  private restoringUsage = new Map<string, { starting: number }>()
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
  private ready = false
  private synced = false
  private cacheKey: string | null
  private outbox?: Outbox
  private cachedFeatures: string[] = []
  private starting = 0
  private revision?: number
  private syncedAt = 0
  private issueStarts = new Map<string, number>()
  commentTarget = (id: string) => discussion(this.copy.get("issue", id))
  private posts = new Map<Command, { id: string; discussion?: number }>()
  observePost = (command: Extract<Command, { type: "issue.comment" }>) => {
    const id = uuid()
    this.posts.set(command, { id, discussion: this.commentTarget(command.issue) })
    return {
      id,
      shown: () => this.copy.logs.get(command.issue)?.events.some(({ body }) => body.type === "message" && body.post === id),
      stop: () => this.posts.delete(command),
    }
  }
  private hydrating?: Promise<void>
  /** Where the conversations that aren't here yet go on from. */
  private past?: { cursor?: string }
  /** Where the lists of runs and results go on from. `since`: every run made after it is here. `whole`: threads with all their runs here. */
  private history: Partial<Record<"run" | "result", string>> & { since: number; whole: Set<string>; retry?: number } = { since: Infinity, whole: new Set() }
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
  private home: number
  private timers = new Map<"live" | "retry" | "people" | "outbox", ReturnType<typeof setTimeout>>()
  /** Steps or words came while the window was out of sight. */
  private late = false
  private seen: Seen
  private to?: string | About | null
  /** Names his last move to `to`, which the brain goes by when it hears of it twice. */
  private aim?: string
  /** The last `aim` the brain took. It keeps that through a drop. */
  private told?: string

  constructor(private bridge: Bridge, private client: Pick<RemyClient, "state" | "subscribe" | "undo" | "undoDid" | "loadDid" | "completeTask" | "files"> & Partial<Pick<RemyClient, "words">>, private cache = new WorkLocalCache()) {
    this.home = client.state.homeGeneration
    this.cacheKey = cache.currentKey()
    this.seen = new Seen()
  }

  /** Listens until the returned call. The client says when the brain is there and whether it has the core. */
  start(): () => void {
    const off = [this.bridge.subscribe((message) => this.receive(message)), this.client.subscribe(() => { if (this.moved()) this.follow() }), onShown((shown) => { if (shown && this.late) this.changed() }), this.cache.watchLifecycle()]
    this.openCache()
    const clear = () => {
      if (this.cacheKey !== this.cache.currentKey()) return this.follow()
      this.outbox?.close(true)
      this.outbox = undefined
      this.openOutbox()
      this.changed()
    }
    clearing.add(clear)
    globalThis.addEventListener?.("online", this.replay)
    this.follow()
    return () => {
      clearing.delete(clear)
      globalThis.removeEventListener?.("online", this.replay)
      off.forEach((stop) => stop())
      this.timers.forEach(clearTimeout)
      this.outbox?.close()
      this.outbox = undefined
      this.cache.cancel()
      this.carrier.forget()
      this.replies = new LateReplies()
      this.drop(() => true, OFFLINE)
      this.ready = this.synced = false
      this.starting++
    }
  }

  private openOutbox() {
    if (this.cache.outbox && this.cacheKey) {
      this.outbox = new Outbox(this.cache.outbox, this.cacheKey, () => this.cache.currentKey(), () => this.changed())
      void this.outbox.load()
    }
  }

  private openCache() {
    this.openOutbox()
    if (this.cache.available && this.cacheKey) {
      this.hydrating = this.revision === undefined ? this.hydrate(this.home) : undefined
    }
  }

  private async hydrate(home: number) {
    const key = this.cacheKey, cached = await this.cache.read(key)
    if (!cached || this.home !== home || this.revision !== undefined || this.synced || this.cache.currentKey() !== key) return
    this.copy.hydrate({ entries: cached.entries, logs: cached.logs })
    this.revision = cached.lastRevision
    this.past = cached.more ? {} : undefined
    this.people = Boolean(cached.people)
    this.cachedFeatures = Array.isArray(cached.features) ? cached.features : []
    for (const log of cached.logOrder) if (!this.shown.has(log)) this.left.add(log)
    this.seen.begin(this.copy.all("thread").map((t) => t.last_at))
    this.changed()
  }

  private persist(changes?: Reply["changes"], offline = false) {
    if ((!this.synced && !offline) || this.cacheKey !== this.cache.currentKey()) return
    this.cache.persist(this.revision, () => this.revision ? {
      lastRevision: this.revision, snapshot: this.copy.exportSnapshot({ logIds: [] }), more: Boolean(this.past), people: this.people, features: this.features,
    } : null, changes?.some((change) => "gone" in change))
  }

  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }

  read = (): Work => {
    if (this.made) return this.made
    const { copy, client: { state } } = this
    if (!this.synced && this.revision === undefined) return this.made = { ...emptyWork, subscription: { macs: [], problem: "Checking your ChatGPT plan…" }, adds: this.adds(), offline: state.connection === "offline", loading: true, pendingCount: this.outbox?.count }
    const base = from.projectWork({
      copy, state: this.features === state.features ? state : { ...state, features: this.features },
      syncing: !this.synced && state.connection !== "offline", ended: this.ended, lives: this.lives, shown: this.shown,
      unread: (id, lastAt) => this.seen.unread(id, lastAt), whole: this.whole, body: (issue) => this.body(issue),
      adds: this.adds(), invite: this.code, joined: this.joined, reminds: this.reminds, people: this.people, contacts: () => this.contacts(),
    })
    return this.made = this.was = share(this.was, this.outbox?.project(base) ?? base)
  }

  stopping = () => {
    const now = this.copy.all("run").filter((run) => run.sent && !run.merge && from.active(run))
    return (threads: string[]) => {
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

  private get offered() { return this.client.state.featuresCurrent && this.client.state.features.includes(CORE) }
  private get features() { return this.ready || !this.cachedFeatures.length ? this.client.state.features : this.cachedFeatures }
  private get reminds() { return this.features.includes(REMINDERS) }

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

  private adds() { return this.client.state.features.includes(RUNNERS) ? this.synced ? "now" as const : "soon" as const : undefined }

  /** All of it when it was read, and while a newer one is on its way to the screen. */
  private body(issue: Issue) {
    const read = this.bodies.get(issue.id)
    return read && (sameBody(read, issue) || this.shown.has(issue.id)) ? read.text : undefined
  }

  find = (text: string) => this.list({ op: "list", kind: "thread", text: text.slice(0, 200), limit: 50 }).then(() => void this.count())
  helpers = (thread: string) => this.copy.helpers(thread, this.get).then(() => { this.changed(); this.persist() })
  away = async () => {
    for (let cursor: string | undefined, more = true; more; more = Boolean(cursor)) cursor = await this.list({ op: "list", kind: "thread", archived: true, limit: 200, cursor })
  }
  archiveHistory = async (log: string, signal?: AbortSignal): Promise<ArchiveHistory> => {
    const { copy } = this
    const check = () => {
      const thread = copy.get("thread", log)
      if (signal?.aborted || copy !== this.copy || !this.synced || !thread?.project || !thread.archived) throw new Refused("This archived conversation isn’t available.")
    }
    check()
    const reply = await this.get({ op: "read", kind: "thread", id: log })
    check()
    const history = new Copy()
    history.apply(reply.changes)
    const thread = history.get("thread", log)
    if (!thread?.project || !thread.archived) throw new Refused("This archived conversation isn’t available.")
    const page = async (batch: CoreEvent[], more: boolean, later: CoreEvent[] = []): Promise<ArchiveHistory> => {
      const missing = [...new Set(batch.flatMap(({ body }) => body.type === "result" && !history.has("result", body.result) ? [body.result] : []))]
      for (let i = 0; i < missing.length; i += 4) {
        await Promise.all(missing.slice(i, i + 4).map(async (id) => {
          const result = await this.get({ op: "read", kind: "result", id }).catch(() => undefined)
          check()
          history.apply(result?.changes?.filter((c) => c.kind === "result" && "object" in c && c.object.id === id && c.object.thread === log))
        }))
        check()
      }
      const events = [...batch, ...later]
      const visible = events.map((event): CoreEvent => event.body.type === "result" && history.get("result", event.body.result)?.thread !== log
        ? { ...event, body: { type: "changed", what: "This result isn’t available." } } : event)
      return {
        entries: from.entries(visible, thread.agent, history, []),
        earlier: more && batch.length ? async () => {
          check()
          const older = await this.get({ op: "events", log, before: batch[0].seq })
          check()
          return page(older.events ?? [], Boolean(older.more), events)
        } : undefined,
      }
    }
    return page(reply.events ?? [], Boolean(reply.more))
  }
  older = () => {
    const { past } = this
    return past && this.synced ? async () => {
      const cursor = await this.list({ op: "list", kind: "thread", limit: 200, ...past })
      this.past = cursor ? { cursor } : undefined
      this.changed()
      if (this.copy.all("project").length) await Promise.all((["run", "result"] as const).flatMap((kind) => {
        const cursor = this.history[kind]
        return cursor ? [this.list({ op: "list", kind, limit: 200, cursor })] : []
      }))
      void this.count()
    } : undefined
  }

  entries = (thread: string): Entry[] | undefined => {
    if (this.talks.has(thread)) return this.talks.get(thread)
    const log = this.copy.logs.get(thread)
    const said = log && from.entries(log.events, this.copy.get("thread", thread)?.agent ?? "remy", this.copy, this.writing(thread), this.copy.all("plan").find((plan) => plan.thread === thread)?.updated_at, this.ended.every, this.olderUsage.get(thread))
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
    this.shown.set(log, (this.shown.get(log) ?? 0) + 1)
    this.look(log)
    this.cache.touchLog(log, this.copy.logs.get(log))
    if (this.synced) void this.load(log)
    return () => {
      const left = (this.shown.get(log) ?? 1) - 1
      if (left) return void this.shown.set(log, left)
      this.look(log)
      this.shown.delete(log)
      this.issueStarts.delete(log)
      this.part(log)
      this.talks.delete(log)
      this.said.delete(log)
      // Nothing says any more when that message is finished.
      for (const [run, live] of this.lives) if (live.log === log && live.text) this.lives.set(run, { ...live, text: undefined })
      if (this.synced) void this.watch()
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
    this.olderUsage.delete(log)
    this.restoringUsage.delete(log)
    this.copy.leave(log)
    this.steps.delete(log)
    this.kept.delete(log)
  }

  earlier = (log: string) => {
    const { copy, starting } = this
    const held = copy.logs.get(log)
    if (!held?.more) return undefined
    return async () => {
      if (copy !== this.copy) return
      if (!log.startsWith("thr_")) return this.loadIssue(log, Math.max(1, held.events[0].seq - 50))
      const before = held.events[0].seq
      const reply = await this.get({ op: "events", log, before })
      if (copy !== this.copy || starting !== this.starting || copy.logs.get(log)?.events[0]?.seq !== before) return
      copy.prepend(log, reply.events ?? [], reply.more ?? false)
      this.keepHostedUsage(log, reply)
      this.cache.touchLog(log, copy.logs.get(log))
      this.changed()
      this.persist()
    }
  }

  private keepHostedUsage(log: string, reply: Reply, requested?: ReadonlyMap<number, string>) {
    if (!reply.hosted_usage?.length || !personalHostedChat(this.copy.get("thread", log))) return false
    const runs = new Set(reply.events?.flatMap((event) => {
      const run = event.log === log && hostedReplyRun(event)
      return run && (!requested || requested.get(event.seq) === run) ? [run] : []
    }))
    const saved = this.olderUsage.get(log) ?? new Map<string, HostedRunUsage>()
    let found = false
    for (const [run, usage] of reply.hosted_usage) if (runs.has(run) && !this.copy.has("run", run)) {
      saved.set(run, usage)
      found = true
    }
    if (found) this.olderUsage.set(log, saved)
    return found
  }

  private async restoreHostedUsage(log: string) {
    const { copy, starting } = this
    const held = copy.logs.get(log)
    if (!held?.events.length || !this.shown.has(log) || !personalHostedChat(copy.get("thread", log)) ||
        this.restoringUsage.get(log)?.starting === starting) return

    const lastReply = new Map<string, number>()
    const missing: [seq: number, run: string][] = []
    const saved = this.olderUsage.get(log)
    for (const event of held.events) {
      const { run, body, seq } = event
      if (!run || copy.has("run", run) || saved?.has(run)) continue
      if (hostedReplyRun(event)) lastReply.set(run, seq)
      if (body.type !== "run" || body.state !== "done") continue
      const last = lastReply.get(run)
      if (last !== undefined) missing.push([last, run])
      lastReply.delete(run)
    }
    if (!missing.length) return
    missing.sort(([a], [b]) => a - b)

    const task = { starting }
    this.restoringUsage.set(log, task)
    const current = () => copy === this.copy && starting === this.starting && this.shown.has(log) &&
      this.restoringUsage.get(log) === task && personalHostedChat(copy.get("thread", log))
    try {
      for (let i = 0; i < missing.length && current();) {
        const start = missing[i][0], lines = new Map<number, string>()
        let end = start
        do {
          const [seq, run] = missing[i++]
          if (copy.has("run", run) || this.olderUsage.get(log)?.has(run)) continue
          lines.set(seq, run)
          end = seq
        } while (i < missing.length && missing[i][0] - start < HOSTED_USAGE_PAGE)
        if (!lines.size) continue
        const first = lines.keys().next().value!
        const reply = await this.get({ op: "events", log, after: first - 1, before: end + 1, limit: end - first + 1 })
        if (current() && this.keepHostedUsage(log, reply, lines)) this.changed()
      }
    } finally {
      if (this.restoringUsage.get(log) === task) this.restoringUsage.delete(log)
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
    const events: CoreEvent[] = []
    for (let before: number | undefined = first; before !== undefined;) {
      const reply: Reply = await this.get({ op: "events", log, before, limit: 200 })
      events.unshift(...(reply.events ?? []).filter(({ body }) => body.type === "step"))
      before = reply.more ? reply.events?.at(0)?.seq : undefined
    }
    return events
  }

  commands = async (thread: string) => {
    const before = await this.stepsBefore(thread)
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
    const reply = await this.ask({ type: "runners.invite" })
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

  startsIssue = (id: string, patch: IssuePatch) => startsIssue(this.copy, this.copy.get("issue", id), patch)

  watchEdits = (issue: string, agent: string) => {
    const replay = this.outbox?.watchEdits(issue, agent)
    const before = this.copy.get("issue", issue)
    const full = before && this.body(before)
    return {
      saved: () => replay?.saved() ?? true,
      close: () => replay?.close(),
      sameIssue: (title: string, body = replay?.body ?? full) => {
        const current = this.copy.get("issue", issue)
        if (!before || !current || current.title !== title || JSON.stringify(current.assignee) !== JSON.stringify(before.assignee)) return false
        if (body === undefined) return sameBody(current, before)
        const read = this.bodies.get(issue)
        return !!read && sameBody(read, current) && read.text === body
      },
    }
  }

  run = (command: Command, assignOnly = false): Promise<Answer> => {
    if (!this.synced && (command.type.endsWith(".rename") || command.type.endsWith(".delete") ||
      ["issue.create", "issue.comment", "thread.start", "thread.say", "thread.retry", "plan.create", "tell"].includes(command.type))) {
      return Promise.reject(new Refused(OFFLINE, "unsent"))
    }
    const { copy, client, carrier, saving, bodies, ended, reminds, subscribe, read, photo, get, features, outbox } = this
    const current = () => this.copy === copy && this.outbox === outbox && this.cache.currentKey() === this.cacheKey
    return new CorePress({
      copy, client, carrier, saving, bodies, ended, reminds, subscribe, read, photo, get, current, features, assignOnly, durable: Boolean(outbox),
      queued: (id) => Boolean(outbox?.saving(id)),
      changed: () => this.changed(), take: (reply) => { if (current()) this.take(reply) },
      removeRunner: (runner) => this.ask({ type: "runners.remove", runner }),
      change: (op, key, limit) => {
        if (!current()) throw new Refused("That was for another home.")
        return this.change(op, key, limit, command)
      },
    }).run(command)
  }

  // The connection.

  private from: unknown[] = []
  /** Whether the client changed anything the work is made from. Most of what it does, like a letter he types, is not. */
  private moved() {
    const { homeGeneration, connection, features, featuresCurrent, apps, tasks, did, activity, errors, devices } = this.client.state
    const now = [homeGeneration, connection, features, featuresCurrent, apps, tasks, did, activity, errors, devices, this.cache.currentKey()]
    const moved = now.some((value, i) => value !== this.from[i])
    this.from = now
    return moved
  }

  private follow() {
    const { state } = this.client
    const key = this.cache.currentKey()
    if (state.homeGeneration !== this.home || this.cacheKey !== key) {
      this.starting++
      this.generation++
      this.replies = new LateReplies()
      this.home = state.homeGeneration
      this.outbox?.close(true)
      this.outbox = undefined
      void this.cache.wipe()
      this.hydrating = undefined
      this.drop(() => true, "That was for another home.")
      this.copy = new Copy()
      this.saving = new Map()
      this.cachedFeatures = []
      this.carrier.forget()
      this.lives.clear()
      this.kept.clear()
      this.steps.clear()
      this.olderUsage.clear()
      this.restoringUsage.clear()
      this.said.clear()
      this.was = undefined
      this.early = []
      this.ended.clear()
      this.bodies = new Map()
      this.shown.clear()
      this.issueStarts.clear()
      this.syncedAt = 0
      this.left.clear()
      this.told = undefined
      // Where his words went was the last home's.
      if (this.to !== undefined) (this.to = null, this.aim = uuid())
      this.code = this.joined = undefined
      this.unused = false
      this.revision = this.past = undefined
      this.history = { since: Infinity, whole: new Set() }
      this.ready = this.synced = this.people = false
      this.cacheKey = key
      this.openCache()
    }
    const ready = state.connection === "online" && this.offered && (!this.cache.available || Boolean(key))
    if (ready !== this.ready) {
      this.ready = ready
      if (ready) void this.begin()
      else {
        this.starting++
        this.synced = false
        for (const log of this.copy.logs.keys()) this.keep(log)
        this.lives.clear()
        clearTimeout(this.timers.get("retry"))
        this.drop(({ message }) => message.type === "runners.remove", UNSURE)
        // Sent again later, a Stop could reach work that began after he pressed it.
        this.drop(({ message, durable }) => durable || message.type !== "core.change" || message.command.op === "run.stop", OFFLINE)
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
    this.synced = false
    this.early = []
    if (this.hydrating) await this.hydrating
    if (turn !== this.starting) return
    if (this.told !== this.aim) void this.watch()
    const had = new Set(this.copy.all("runner").map(({ id }) => id))
    try {
      let reply = this.revision ? await this.get({ op: "sync", revision: this.revision }) : undefined
      if (turn !== this.starting) return
      const fresh = !reply || reply.reset
      if (reply?.reset) void this.cache.wipe()
      if (!reply || reply.reset) reply = await this.get({ op: "open" })
      if (turn !== this.starting) return
      if (fresh) {
        // What belongs to these went with it, so they are read whole again.
        for (const log of [...this.copy.logs.keys()]) if (!this.shown.has(log)) this.forget(log)
        this.left.clear()
        this.stale = new Set(this.shown.keys())
        this.past = reply.more ? {} : undefined
        this.history = { since: Infinity, whole: new Set() }
      }
      this.spend(reply.changes, (id) => had.has(id))
      // After this long nothing says whether a computer came and went.
      if (fresh) this.code = undefined
      if (fresh) this.people = false
      this.apply(reply.changes, fresh)
      this.syncedAt = this.revision = reply.revision
      this.synced = true
      this.cachedFeatures = this.client.state.features
      for (const late of this.early.splice(0)) this.receive(late as unknown as Inbound)
      this.seen.begin(this.copy.all("thread").map((t) => t.last_at))
      this.changed()
      this.persist(reply.changes)
      void this.count()
      void this.listContacts(turn)
      // A brain without it would turn down what the last one may have done.
      const { features } = this.client.state
      this.drop(({ message, chat }) => {
        if (expiredReply(chat)) return true
        if (message.type === "core.change" && message.command.op === "run.stop" && "scope" in message.command) return true
        if (message.type === "core.change" && message.command.op === "issue.comment") {
          return !message.command.post || this.commentTarget(message.command.issue) !== message.command.post.discussion
        }
        const needed = message.type === "core.change" && neededBy(message.command)
        return Boolean(needed && !features.includes(needed))
      }, UNSURE)
      for (const { message, durable, chat } of this.waiting.values()) if (!durable && message.type === "core.change") {
        const watch = chat && chatReceipts.get(chat)
        if (watch) watch.retry = true
        this.post(message)
      }
      this.replay()
      for (const log of this.shown.keys()) void this.load(log)
      if (fresh) await Promise.all([this.list({ op: "list", kind: "issue", state: ["done", "canceled"], limit: 100 }), this.list({ op: "list", kind: "result", limit: 200 }),
        // His latest chat with Remy may be older than everything opened.
        ...(reply.more ? [this.list({ op: "list", kind: "thread", agent: "remy", project: "", limit: 20 })] : [])])
      if (turn !== this.starting) return
      if (this.counting) this.history.retry = turn
      else void this.count()
    } catch {
      if (turn === this.starting && this.ready && !this.synced) this.timers.set("retry", setTimeout(() => void this.begin(), RETRY_MS))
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
      this.persist()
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
    this.apply(changes)
    this.changed()
    this.persist(changes)
    return cursor
  }

  /** An imported one has the time its own app gave it, which says nothing about its runs. */
  private whole = (thread: Thread) => (!thread.source && thread.created_at > this.history.since) || this.history.whole.has(thread.id)

  /** Something says what a task changed, but not yet whether that is where it works now. */
  private unsure = (thread: Thread) => this.copy.all("result").some((r) => r.kind === "diff" && r.thread === thread.id && from.isHere(thread, r, this.copy) === undefined)

  /** Gets the runs still missing from the projects' tasks: the newest of all first, then the rest of each task that has older ones. Also those of any other task whose changes can't be placed without. */
  private async count() {
    if (this.counting || !this.synced) return
    this.counting = true
    let retry = false
    const { copy, history } = this
    let pending: ReturnType<typeof setTimeout> | undefined
    const publish = () => {
      clearTimeout(pending)
      pending = undefined
      if (history !== this.history || !this.synced) return
      this.changed()
      this.persist()
    }
    const missing = (t: Thread) => !t.archived && !this.whole(t) && (t.project || this.unsure(t))
    try {
      if (history.since === Infinity && copy.all("project").length) {
        await new Promise<void>((done) => setTimeout(done, 0))
        if (history !== this.history || !this.synced) return
        await this.list({ op: "list", kind: "run", limit: 200 })
      }
      while (history === this.history && this.synced) {
        const next = [...this.shown.keys()].reverse().map((id) => copy.get("thread", id)).find((t) => t && missing(t)) ?? copy.all("thread").find(missing)
        if (!next) break
        for (let cursor: string | undefined, more = true; more; more = Boolean(cursor)) {
          const reply: Reply = await this.get({ op: "list", kind: "run", thread: next.id, limit: 200, cursor })
          if (history !== this.history) return
          copy.apply(reply.changes)
          cursor = reply.cursor
        }
        history.whole.add(next.id)
        if (this.shown.has(next.id)) publish()
        else pending ??= setTimeout(publish, 200)
      }
    } catch {
      retry = history.since === Infinity && history.retry === this.starting
    } finally {
      if (pending !== undefined) publish()
      history.retry = undefined
      this.counting = false
      if (history !== this.history || retry) void this.count()
    }
  }

  private async watch() {
    const { to: talk, aim, copy, starting } = this
    await this.ask({ type: "core.watch", logs: [...this.shown.keys()].slice(-MAX_LOGS), talk, aim }).then(({ revision, removals }) => {
      this.told = aim
      if (removals && copy === this.copy && starting === this.starting && copy.removals(revision, removals)) this.changed()
    }, () => undefined)
  }

  talk = (to: string | Open | null) => {
    const next = to && typeof to === "object" && to.kind === "area" ? null : to as string | About | null
    this.to = next
    this.aim = uuid()
    if (this.ready) return void this.watch()
    // The Mac sends it ahead of what he says before the brain is back.
    this.bridge.send({ type: "core.watch", id: "core-" + uuid(), logs: [], talk: next, aim: this.aim } as unknown as Outbound)
  }

  private apply(changes: Reply["changes"] = [], fresh = false, reading?: string, continued?: Set<string>) {
    const previous = new Map<string, Issue | undefined>()
    for (const log of this.shown.keys()) if (log !== reading && !log.startsWith("thr_")) previous.set(log, this.copy.get("issue", log))
    if (fresh) {
      this.copy.clear()
      this.olderUsage.clear()
      this.restoringUsage.clear()
    }
    this.copy.apply(changes)
    for (const [log, issue] of previous) {
      const next = this.copy.get("issue", log)
      if (next?.revision === issue?.revision) continue
      if (next && issue && this.copy.logs.has(log) && discussion(next) === discussion(issue)) {
        if (!next.source || (this.synced && (next.revision === issue.revision + 1 || continued?.has(log)))) continue
      }
      const first = this.copy.logs.get(log)?.events[0]?.seq
      if (first) this.issueStarts.set(log, first)
      this.forget(log)
      this.bodies.delete(log)
      if (this.synced && next) void this.load(log)
    }
  }

  private async loadIssue(log: string, through?: number): Promise<void> {
    const { copy, starting } = this
    const current = () => this.copy === copy && starting === this.starting && this.shown.has(log)
    const issueOf = (reply: Reply) => reply.changes?.flatMap(c => c.kind === "issue" && "object" in c && c.object.id === log ? [c.object as Issue] : [])[0]
    const query = { op: "read", kind: "issue", id: log } as const
    const reply = await this.get(query)
    const issue = issueOf(reply)
    if (!issue || !current()) return
    const first = through ?? this.issueStarts.get(log) ?? copy.logs.get(log)?.events[0]?.seq
    const pages = [reply.events ?? []]
    let more = reply.more ?? false
    let before = reply.events?.[0]?.seq
    let check = false
    while (more && first && before && before > first) {
      const page = await this.get({ op: "events", log, before, limit: Math.min(50, before - first) })
      if (!current()) return
      check ||= page.revision !== reply.revision
      pages.push(page.events ?? [])
      more = page.more ?? false
      before = page.events?.[0]?.seq
    }
    if (check && issueOf(await this.get(query))?.revision !== issue.revision) {
      if (current()) void this.load(log)
      return
    }
    if (!current()) return
    const held = copy.logs.get(log)?.events[0]?.seq
    if (more && held && before && held < before) return this.loadIssue(log, held)
    this.apply(reply.changes, false, log)
    if (copy.get("issue", log)?.revision !== issue.revision) {
      if (copy.get("issue", log)) void this.load(log)
      return
    }
    this.issueStarts.delete(log)
    this.stale.delete(log)
    this.kept.delete(log)
    this.bodies.set(log, bodyRead(issue, reply.body ?? ""))
    copy.begin(log, { events: pages.reverse().flat(), more })
    this.changed()
    this.persist(reply.changes)
    void this.count()
  }

  /** Shows one log: watched first, so nothing falls between the read and the next event. */
  private async load(log: string, retry = true) {
    const { copy, starting } = this
    const thread = log.startsWith("thr_")
    const issue = thread ? undefined : copy.get("issue", log)
    if (thread) copy.expect(log)
    void this.watch()
    try {
      if (!thread) return await this.loadIssue(log)
      if (this.copy.logs.has(log)) {
        this.keep(log)
        await this.catchUp(log)
        if (copy !== this.copy || starting !== this.starting) return
        if (!this.stale.has(log)) return await this.restoreHostedUsage(log)
      }
      const [reply] = await Promise.all([
        this.get({ op: "read", kind: "thread", id: log }),
        this.get({ op: "list", kind: "request", thread: log, limit: 100 }).then((r) => {
          if (copy === this.copy && starting === this.starting) copy.apply(r.changes)
        }),
      ])
      if (copy !== this.copy || starting !== this.starting) return
      copy.apply(reply.changes)
      this.stale.delete(log)
      if (this.shown.has(log) && !this.copy.logs.has(log)) {
        for (const behind of this.copy.begin(log, { events: reply.events ?? [], more: reply.more ?? false })) void this.catchUp(behind).catch(() => undefined)
      }
      this.cache.touchLog(log, this.copy.logs.get(log))
      this.changed()
      this.persist(reply.changes)
      void this.count()
      await this.restoreHostedUsage(log)
    } catch {
      if (!retry || !issue || starting !== this.starting || !this.synced || !this.shown.has(log)) return
      if (!copy.logs.has(log) && copy.get("issue", log) === issue) void this.load(log, false)
    }
  }

  private async catchUp(log: string) {
    if (!log.startsWith("thr_")) return this.load(log)
    if (this.catching.has(log)) return
    this.catching.add(log)
    try {
      for (let more = true; more && this.copy.logs.has(log);) {
        this.behind.delete(log)
        const reply = await this.get({ op: "events", log, after: this.copy.logs.get(log)!.events.at(-1)?.seq ?? 0, limit: 200 })
        this.copy.append(reply.events)
        // The answer may be from before one that came while it was on its way.
        more = Boolean(reply.more) || this.behind.has(log)
      }
    } finally {
      this.catching.delete(log)
      // Dropped again before it was all here, or left, it stays as he saw it.
      if (this.ready && this.shown.has(log)) this.goOn(log)
      this.cache.touchLog(log, this.copy.logs.get(log))
      this.changed()
      this.persist()
    }
  }

  private take({ changes = [], events = [], revision }: Pick<Reply, "changes" | "events"> & { revision?: number }, pushed = false) {
    if (revision !== undefined && events.length) {
      const starts = new Map<string, number>()
      events.forEach(({ log, seq }, i) => { if (seq === 1 && !log.startsWith("thr_")) starts.set(log, i) })
      events = events.filter(({ log }, i) => log.startsWith("thr_") ||
        (i >= (starts.get(log) ?? 0) && revision > this.syncedAt && revision >= (this.copy.get("issue", log)?.revision ?? 0)))
    }
    const continued = new Set(events.flatMap(({ log, body }) => body.type === "message" && body.post ? [log] : []))
    if (pushed && revision !== undefined) this.revision = Math.max(this.revision ?? 0, revision)
    this.spend(changes, (id) => this.copy.has("runner", id))
    this.apply(changes, false, undefined, continued)
    for (const change of changes) if (change.kind === "file" && "gone" in change) this.carrier.forget(change.gone)
    for (const change of changes) if (change.kind === "issue" && "object" in change) {
      const issue = change.object as Issue
      const read = this.bodies.get(issue.id)
      if (read && !sameBody(read, issue) && this.shown.has(issue.id)) void this.load(issue.id)
    }
    const behind = this.copy.append(events)
    for (const log of behind) (this.keep(log), this.behind.add(log))
    for (const change of changes) if (change.kind === "run" && ("gone" in change || !from.active(change.object as Run))) this.lives.delete("gone" in change ? change.gone : change.object.id)
    for (const { run, body } of events) if (run && body.type === "message" && body.from !== "me") { const now = this.lives.get(run); if (now?.text) this.lives.set(run, { ...now, text: undefined }) }
    for (const log of behind) void this.catchUp(log).catch(() => undefined)
    for (const log of new Set(events.map((e) => e.log))) { if (this.shown.has(log)) this.look(log); this.cache.touchLog(log, this.copy.logs.get(log)) }
    this.changed()
    this.persist(changes)
    void this.count()
  }

  private receive(raw: Inbound) {
    if (raw.type === "home.key") return this.follow()
    const message = raw as unknown as CoreOutbound | Invited | { type: "ok"; id: string }
    switch (message.type) {
      case "core.changed":
        if (!this.synced) return void this.early.push(message)
        if (message.removals) this.copy.removals(message.revision, message.removals)
        return this.take(message, true)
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
        if (!waiting) {
          if ((message.type === "core" || message.type === "error" && message.code) && this.home === this.client.state.homeGeneration && this.cacheKey === this.cache.currentKey()) {
            const chat = this.replies.receive(this.client.words, message.id, message.type === "error" ? message.code : undefined)
            if (chat && message.type === "core") {
              for (const [id, pending] of this.waiting) if (pending.chat === chat) {
                this.waiting.delete(id)
                clearTimeout(pending.timer)
                return pending.done(message as never)
              }
              this.take(message)
            }
          }
          return
        }
        this.waiting.delete(message.id)
        clearTimeout(waiting.timer)
        if (message.type === "core" && message.revision < this.syncedAt && waiting.message.type === "core.get") {
          const { query } = waiting.message
          const issue = query.op === "read" ? query.kind === "issue" : query.op === "events" && !query.log.startsWith("thr_")
          if (issue) return waiting.fail(new Refused("That issue changed. Check it and try again.", "conflict"))
        }
        if (message.type !== "error") return waiting.done(message as never)
        if (message.current) this.take({ changes: [message.current] })
        const uncertain = waiting.chat && uncertainRetry(chatReceipts.get(waiting.chat), message.code)
        const error = new Refused(message.error || "That didn’t go through. Try again.", uncertain ? undefined : message.code)
        if ("status" in message && typeof message.status === "number") Object.assign(error, { status: message.status })
        waiting.fail(error)
      }
    }
  }

  private get = (query: CoreQuery) => this.ask({ type: "core.get", query })
  private async change(command: CoreCommand, key: string = uuid(), limit?: number, intent?: Command): Promise<Reply> {
    const { copy } = this
    if (command.op === "issue.comment") {
      const pending = intent && this.posts.get(intent)
      const target = pending ? pending.discussion : this.commentTarget(command.issue)
      if (target === undefined) throw new Refused("That issue is no longer here.", "unsent")
      command = { ...command, post: { discussion: target, id: pending?.id ?? uuid() } }
    }
    const op: Mutation = { type: "core.change", key, command: JSON.parse(JSON.stringify(command)) as CoreCommand }
    const outbox = intent && canQueue(intent, command) && this.outbox?.active ? this.outbox : undefined
    let failure: Error | undefined
    if (this.synced && (!outbox || outbox.canSendDirectly)) {
      try {
        const reply = await this.ask(op, limit, Boolean(outbox), intent && chatReceipts.has(intent) ? intent : undefined)
        if (copy !== this.copy || (outbox && !outbox.active)) throw new Refused("That was for another home.")
        this.take(reply)
        return reply
      } catch (error) {
        if (!outbox?.active || !transient(error)) throw error
        failure = error
      }
    } else if (!this.offered && this.client.state.connection === "online") {
      throw new Refused(OFFLINE, "unsent")
    }
    if (!outbox || !intent) throw new Refused(OFFLINE, "unsent")
    await outbox.enqueue(op, intent, failure)
    this.persist(undefined, true)
    await this.cache.flush()
    if (!outbox.active) throw new Refused("That was for another home.", "unsent")
    if (this.synced) this.retryOutbox()
    return { type: "core", id: key, revision: this.revision ?? 0 }
  }
  private retryOutbox = () => {
    clearTimeout(this.timers.get("outbox"))
    if (this.synced) this.timers.set("outbox", setTimeout(this.replay, RETRY_MS))
  }
  private replay = () => {
    const { outbox } = this
    clearTimeout(this.timers.get("outbox"))
    void outbox?.flush(({ command }) => {
      const feature = command.op === "issue.remind" ? REMINDERS : neededBy(command)
      return this.synced && (!feature || this.features.includes(feature))
    }, async op => {
      const reply = await this.ask(op, ANSWER_MS, true)
      if (!outbox.active) return
      const { command } = op
      if (command.op === "issue.update" && typeof command.set.body === "string") {
        const made = reply.changes?.find(c => c.kind === "issue" && "object" in c && c.object.id === command.issue)
        if (made && "object" in made) {
          const issue = made.object as Issue, current = this.copy.get("issue", command.issue)
          if (!current || issue.revision >= current.revision || sameBody(issue, current)) this.bodies.set(command.issue, bodyRead(issue, command.set.body))
        }
      }
      this.take(reply)
      await this.cache.flush()
    }, this.reload, this.retryOutbox)
  }
  private ask<S extends Sent>(sent: S, limit = ANSWER_MS, durable = false, chat?: Command) {
    if (!this.ready || expiredReply(chat)) return Promise.reject(new Refused(OFFLINE, "unsent"))
    return new Promise<Answered<S>>((done, fail) => {
      const message = { ...sent, id: "core-" + uuid() } as unknown as Asked
      const timer = setTimeout(() => {
        this.waiting.delete(message.id)
        if (chat) this.replies.remember(chat, message.id)
        fail(new Refused(UNSURE))
      }, limit)
      this.waiting.set(message.id, { message, done, fail, timer, durable, chat })
      const watch = chat && chatReceipts.get(chat)
      if (chat && watch?.timedOut) chatReceipts.set(chat, { ...watch, timedOut: undefined, retry: true })
      try { this.post(message) } catch (error) {
        if (chat && watch) chatReceipts.set(chat, watch)
        this.waiting.delete(message.id)
        clearTimeout(timer)
        fail(error)
      }
    })
  }
  private post(message: Asked) {
    const owner = message.type === "core.get" || message.type === "core.change" ? this.cacheKey : undefined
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
