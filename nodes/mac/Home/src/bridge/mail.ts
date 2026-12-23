import { toast } from "sonner"
import { MAIL_CAPABILITY, openMail, SEND_HOLD_MS, showMail } from "@/lib/mail"
import { Words } from "./words"
import { composeOf, composerOf, FILES_MAX, filesOf, forwardSubject, lastWritten, newKey, replyPeople, replySubject, uploading, written } from "@/lib/mail-compose"
import type { ComposeRequest, MailAccount, MailAnswer, MailChange, MailCompose, MailFile, MailFileIn, MailFileOut, MailHelp, MailMessage, MailOut, MailRequest, MailRow, MailThread, MailUpload, MailView } from "@/lib/mail"
import { changeRow, changeThread, enters, inLabel, inverse, joinRows, leaves, mailKey, matters, newestFirst, rowOf } from "@/lib/mail-rows"
import { clock } from "@/lib/clock"
import { subscribeMailFallback } from "@/lib/mail-fallback"
import { important, unansweredAt } from "@/lib/mail-needs"
import { mailMatcher } from "@/lib/mail-search"
import type { RemyState } from "./client"
import type { Inbound, MailRow as HomeRow } from "./types"

type Said = MailAnswer | MailFileIn
type Asking = MailRequest | Exclude<MailFileOut, { type: "mail.attach.stop" }>
type Answer<T extends Said["type"]> = Extract<Said, { type: T }>
type Ask = Asking extends infer R ? (R extends { id: string } ? Omit<R, "id"> : never) : never
type Place = { account: string; id: string; /** Opened for the draft in it. */ draft?: true }

/** offline and timeout: nobody answered. answer: Gmail or Remy said no. gone: he signed out or removed the mailbox, so nothing shows. */
export class MailError extends Error {
  constructor(message: string, readonly kind: "offline" | "timeout" | "answer" | "gone") { super(message) }
}

/** What one part of Remy's sorting shows of the list it's over. */
export type Sorted = "reply" | "matters" | "people" | "plans" | "bills" | "updates" | "promotions"

export interface MailList {
  view: MailView
  account?: string
  sorted?: Sorted
  rows: MailRow[]
  /** Nothing has arrived yet. */
  loading: boolean
  /** Mailboxes still being read while the others show. */
  waiting: string[]
  errors: { account: string; error: string }[]
  /** The whole list couldn't be asked for. */
  error?: string
  more: boolean
  loadingMore: boolean
}

export interface OpenThread { thread?: MailThread; loading: boolean; error?: string }

/** A file on a message he's writing. With a `key` it's ready to send. */
export interface ComposerFile {
  id: string
  name: string
  mime: string
  size: number
  key?: string
  file?: File
  /** The Mac's name for the upload under way, and how many bytes have gone. */
  request?: string
  sent?: number
  error?: string
}

export interface Composer {
  key: string
  kind: "reply" | "all" | "forward" | "new"
  account: string
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string
  text: string
  thread?: string
  forward?: string
  draft?: string
  files?: ComposerFile[]
  /** The files its Gmail draft already has, which go with it as they are. Nothing can be added to them. */
  kept?: MailFile[]
  /** What he had written before Remy's words took its place. */
  before?: string
  /** Addresses he is part way through typing. */
  typing?: { to?: string; cc?: string; bcc?: string }
  /** What he has typed for Remy's draft to say. */
  note?: string
  /** He pressed Send on it and the window closed before anyone said it arrived, so its key may be spent: `same` while his words are still the ones he sent. */
  pressed?: "same" | "changed"
  saved?: "saving" | "saved" | "failed"
  /** Changed since it was last saved to Gmail. */
  touched?: boolean
  /** Remy is writing it. */
  drafting?: boolean
  trouble?: string
  /** Closed, but Gmail hasn't got it yet, so his words stay here. */
  shut?: boolean
  /** Shown as the centred card rather than under a conversation. */
  card?: boolean
}

export interface MailState {
  on: boolean
  online: boolean
  accounts: MailAccount[] | null
  accountsError?: string
  /** The mailbox he picked; none means all of them. */
  mailbox?: string
  list: MailList
  search: string
  open?: Place
  cursor?: string
  selected: ReadonlySet<string>
  outbox: MailOut[]
  composers: Record<string, Composer>
  revision: number
}

interface Box { rows: MailRow[]; next?: string; oldest: number; error?: string }
interface Cached { view: MailView; account?: string; boxes: Map<string, Box>; asked: number; loading?: { id: string; accounts?: string[]; seen: Set<string> }; more?: { id: string; accounts: string[]; seen: Set<string> }; error?: string }
interface Op { rows: Map<string, MailRow>; changes: MailChange[]; done: Promise<unknown> }
interface Pending { account?: string; read: boolean; wait(ms?: number): void; take(message: Said): boolean; done(): void; fail(error: MailError): void; timer?: ReturnType<typeof setTimeout> }
interface Step { rows: MailRow[]; changes: MailChange[] }

const INBOX: MailView = { label: "INBOX" }
const DRAFTS: MailView = { label: "DRAFT" }
/** The most conversations the brain changes in one go. */
const CHANGES_MAX = 100
const LISTS = 12
const THREADS = 60
const SECOND = 1_000
const WAIT: Record<Asking["type"], number> = {
  "mail.accounts": 45 * SECOND, "mail.list": 45 * SECOND, "mail.thread": 45 * SECOND, "mail.body": 45 * SECOND, "mail.file": 60 * SECOND,
  "mail.change": 30 * SECOND, "mail.send": 20 * SECOND, "mail.unsend": 15 * SECOND, "mail.outbox": 15 * SECOND, "mail.outbox.clear": 15 * SECOND, "mail.outbox.item": 15 * SECOND,
  "mail.draft.save": 30 * SECOND, "mail.draft.discard": 30 * SECOND, "mail.upload": 30 * SECOND, "mail.help": 90 * SECOND,
  "mail.attach": 60 * SECOND, "mail.save": 600 * SECOND,
}
/** Once a file is on its way the Mac says how it ends, after 15 minutes at most. */
const UPLOAD = 16 * 60 * SECOND
const READS = new Set<Asking["type"]>(["mail.accounts", "mail.list", "mail.thread", "mail.body", "mail.file", "mail.outbox"])

/**
 * What Home's read of the same mail says of each email, by mailbox and message. It's what Home counts from, and it hears
 * of a reply or a put-off wherever he made it, so Mail takes its word over what a list said when it was read.
 */
function verdicts(rows: HomeRow[] = []) {
  return new Map(rows.filter((row) => row.app === "gmail").map((row) => {
    const done = row.answered || row.dealt
    const reply: "yes" | "no" | undefined = done || row.reply_expected === false ? "no"
      : row.needed || (row.reply_expected && row.matters) ? "yes"
      : row.ask !== undefined ? "no" : row.reply_expected ? "no" : undefined
    return [row.connection_key + ":" + row.id.split(":")[2], { matters: row.matters, ...(reply && { reply }) }]
  }))
}

/** What a message opens with next time: his words, without what only this page can go on with. */
function unsentOf({ drafting: _, trouble: __, shut: ___, ...composer }: Composer, pressed: boolean): Composer | undefined {
  if (!written(composer) && !composer.note && !composer.draft && !Object.values(composer.typing ?? {}).some(Boolean)) return
  const saved = composer.saved === "saved" && !composer.touched
  return {
    ...composer, ...(!saved && { saved: undefined, touched: true }), ...(pressed && { pressed: "same" }),
    ...(composer.files && { files: composer.files.map(({ id, name, mime, size, key }) => ({ id, name, mime, size, ...(key ? { key } : { error: "Remy closed before it was attached" }) })) }),
  }
}

const listKey = (view: MailView, account?: string) => JSON.stringify([view.label ?? "", view.query ?? "", account ?? ""])
const idle: OpenThread = { loading: false }
const none: MailList = { view: INBOX, rows: [], loading: false, waiting: [], errors: [], more: false, loadingMore: false }
const initial: MailState = { on: false, online: false, accounts: null, list: none, search: "", selected: new Set(), outbox: [], composers: {}, revision: 0 }

const kinds: Record<Sorted, (row: MailRow) => boolean> = {
  reply: unansweredAt,
  matters: important,
  people: (row) => row.sort?.kind === "person",
  plans: (row) => ["travel", "event", "appointment", "invite"].includes(row.sort?.kind ?? ""),
  bills: (row) => ["bill", "renewal"].includes(row.sort?.kind ?? ""),
  updates: (row) => ["delivery", "account", "notification"].includes(row.sort?.kind ?? ""),
  promotions: (row) => ["promotion", "newsletter", "outreach"].includes(row.sort?.kind ?? ""),
}

const said = (change: MailChange, name?: string) => typeof change === "object" ? (change.on ? "Labelled " : "Removed ") + (name ?? "label")
  : ({ archive: "Archived", inbox: "Moved to Inbox", trash: "Moved to Trash", untrash: "Moved to Inbox", spam: "Marked as spam", not_spam: "Moved to Inbox", read: "Marked read", unread: "Marked unread", star: "Starred", unstar: "Star removed" })[change]
const doing = (change: MailChange) => typeof change === "object" ? "change the label"
  : ({ archive: "archive", inbox: "move to Inbox", trash: "move to Trash", untrash: "take it out of Trash", spam: "mark as spam", not_spam: "take it out of Spam", read: "mark read", unread: "mark unread", star: "star", unstar: "remove the star" })[change]
const quietly = new Set<MailChange>(["read", "unread", "star", "unstar"])

const base64 = (file: File) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader()
  reader.onload = () => resolve(String(reader.result).split(",", 2)[1] ?? "")
  reader.onerror = () => reject(reader.error)
  reader.readAsDataURL(file)
})

/**
 * All of Mail while Home is open, in memory only: nothing here is written to the saved Home or to storage but the messages
 * he hasn't sent, which are kept with his other unsent words, and it all goes when he signs out. A change shows at once as an overlay on what Gmail last said, so a refused one simply comes off.
 */
export class MailDesk {
  private state = initial
  private listeners = new Set<() => void>()
  private session = crypto.getRandomValues(new Uint32Array(2)).join("-")
  private seq = 0
  private pending = new Map<string, Pending>()
  private lists = new Map<string, Cached>()
  private current = listKey(INBOX)
  private known = new Map<string, MailRow>()
  private ops: Op[] = []
  /** Changes Gmail has made, with when, for answers that were already on their way and still show the mail as it was. */
  private settled: { seq: number; keys: Set<string>; changes: MailChange[] }[] = []
  private shifts: { seq: number; at: [string, string, number][]; op: Op }[] = []
  private history: { text: string; steps: Step[] }[] = []
  private threads = new Map<string, OpenThread & { asked?: Promise<MailThread | undefined> }>()
  private files = new Map<string, Promise<Answer<"mail.file">>>()
  private connected: Set<string> | null = null
  private homeMail: HomeRow[] | null | undefined = undefined
  private homeLoaded = false
  private homeReading = false
  private homeSays = verdicts()
  private retired = new Map<string, { left: boolean }>()
  private accountsAsked = 0
  private started = false
  private held = false
  private heard = false
  private sends = new Set<string>()
  private local = new Map<string, MailOut>()
  /** The last count, the same list until a count in it changes. */
  private sorted?: { revision: number; parts: { id: Sorted; count: number }[] }
  private saves = new Map<string, { account: string; next?: MailCompose; running: Promise<string | undefined> }>()
  /** Where he had scrolled each list to, by its key. */
  readonly scroll = new Map<string, number>()
  /** Senders whose pictures he asked for, until Home closes. */
  readonly pictures = new Set<string>()
  /** What Remy made of a conversation, by its key, so coming back to it doesn't ask again. */
  readonly summaries = new Map<string, { at: number; help: Extract<MailHelp, { kind: "summary" }> }>()
  private send: (message: MailRequest | MailFileOut) => void
  private stopFallback?: () => void

  /** The messages as last kept with his unsent words. */
  private kept = new Map<string, Composer>()

  private own = new Words()

  constructor(send: (message: MailRequest | MailFileOut) => void, private words = () => this.own) {
    this.send = send
    this.state = { ...initial, composers: this.unsent() }
    this.stopFallback = subscribeMailFallback(() => { if (this.state.on) this.show() })
  }

  dispose() {
    this.stopFallback?.()
    this.stopFallback = undefined
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  snapshot = () => this.state

  private set(change: Partial<MailState>) {
    this.state = { ...this.state, ...change, revision: this.state.revision + 1 }
    this.keepWords()
    this.listeners.forEach((listener) => listener())
  }

  /** Signed in with Mail open: what he left unsent joins what he has typed since. */
  again() {
    const mine = this.state.composers
    this.set({ composers: { ...this.unsent(mine), ...mine } })
    if (!this.started || !this.state.online) return
    void this.loadOutbox()
    void this.rejoin()
  }

  /** What he left unsent, but for what this page is writing or sending. What Gmail had whole waits in `parked`. */
  private unsent(mine: Record<string, Composer> = {}) {
    const all = this.words().all<Composer>("mail:")
    this.kept = new Map(all)
    const back = all.filter(([key]) => !mine[key] && !this.local.has(key))
    const parks = ({ draft, saved, touched, pressed }: Composer) => draft !== undefined && saved === "saved" && !touched && !pressed
    this.parked = new Map(back.filter(([, composer]) => parks(composer)))
    this.changed = back.map(([, composer]) => composer).filter((composer) => composer.draft !== undefined && composer.thread && !composer.card && !composer.pressed && !parks(composer))
    return Object.fromEntries(back.filter(([, composer]) => !parks(composer)))
  }

  /** Messages Gmail already had as drafts when the window closed. He may have changed or sent them somewhere else since, so none is shown until Gmail's copy is read. */
  private parked = new Map<string, Composer>()
  /** Replies he had written more of than Gmail had. They show at once; he's told if the draft has gone from Gmail since. */
  private changed: Composer[] = []
  private rejoining = false

  /** Brings those back as Gmail has them now. One that's gone from there was sent or thrown away; one that can't be read stays for next time. */
  private async rejoin() {
    if (this.rejoining) return
    this.rejoining = true
    const session = this.session
    for (const composer of [...this.parked.values()]) {
      const read = await this.inGmail(composer).catch(() => undefined)
      if (session !== this.session) return
      if (!read || this.parked.get(composer.key) !== composer) continue
      this.parked.delete(composer.key)
      const taken = (composer.thread && !composer.card && this.replyIn({ account: composer.account, id: composer.thread }))
        || Object.values(this.state.composers).some((one) => one.draft === composer.draft) || this.state.outbox.some((out) => out.compose?.draft === composer.draft)
      // Before what he is writing by now, which stays in front of him.
      this.set(read.now && !taken ? { composers: { [composer.key]: { ...composer, ...read.now }, ...this.state.composers } } : {})
    }
    for (const composer of [...this.changed]) {
      const read = await this.inGmail(composer).catch(() => undefined)
      if (session !== this.session) return
      if (!read) continue
      this.changed = this.changed.filter((one) => one !== composer)
      if (read.now || this.saves.has(composer.key) || this.state.composers[composer.key]?.draft !== composer.draft) continue
      this.composer(composer.key, { draft: undefined, saved: undefined })
      toast("Gmail no longer has this draft", { id: "mail-draft-" + composer.key, description: `“${composer.subject}” may have been sent from somewhere else`, duration: 12_000 })
    }
    this.rejoining = false
  }

  /** What Gmail's draft of it says now, or nothing when it has none. Throws when that can't be told. */
  private async inGmail(composer: Composer): Promise<{ now?: Partial<Composer> }> {
    for (const last of [false, true]) {
      // Gmail can take a moment to list one he has just saved.
      if (last) await new Promise((resolve) => setTimeout(resolve, 3_000))
      for (const place of composer.thread ? [composer.thread] : await this.draftPlaces(composer)) {
        const thread = await this.thread(composer.account, place, last)
        const message = thread?.messages.find((one) => one.draft === composer.draft)
        if (message) return { now: await this.asSaved(composer, message, thread!.subject) }
        if (!thread || thread.messages.some((one) => one.draft === "")) throw new MailError("Gmail didn't say", "answer")
      }
    }
    return {}
  }

  /** Where in Drafts a new message may be. */
  private async draftPlaces({ account, subject }: Composer) {
    const places: string[] = []
    await this.ask({ type: "mail.list", accounts: [account], view: DRAFTS }, "mail.page", ({ page, left }) => {
      if (page?.error) throw new MailError(page.error, "answer")
      for (const row of page?.rows ?? []) if (row.draft && row.subject.trim() === subject.trim()) places.push(row.id)
      return left <= 0
    })
    return places.slice(0, 5)
  }

  private async asSaved(composer: Composer, message: MailMessage, subject: string): Promise<Partial<Composer>> {
    const whole = message.more ? await this.body(composer.account, message.id) : message
    const text = whole.text ?? (whole.html ? (await import("@/lib/mail-html")).mailText(whole.html) : "")
    const plain = (words: string) => words.replace(/\s+/g, " ").trim()
    const files = whole.files
    return {
      text: plain(text) === plain(composer.text) ? composer.text : text, to: message.to.map((one) => one.email), cc: message.cc.map((one) => one.email), bcc: message.bcc?.map((one) => one.email) ?? composer.bcc,
      ...(!composer.thread && { subject }), ...(files.length !== (composer.files ?? composer.kept ?? []).length && { files: undefined, kept: files.length ? files : undefined }),
    }
  }

  /** Writes down what changed in the messages he hasn't sent, and in those nobody has said arrived. */
  private keepWords() {
    const now = new Map(Object.entries(this.state.composers))
    const pressed = new Set([...this.local.keys(), ...this.takingBack])
    for (const key of pressed) {
      const from = this.sentFrom.get(key)
      if (from) now.set(key, from)
    }
    for (const [key, composer] of this.parked) now.set(key, composer)
    for (const [key, composer] of now) if (this.kept.get(key) !== composer) this.words().set("mail:" + key, unsentOf(composer, pressed.has(key)))
    for (const key of this.kept.keys()) if (!now.has(key)) this.words().set("mail:" + key, undefined)
    this.kept = now
  }

  /** Follows Home's own state: whether the brain offers Mail and can be reached, and which mailboxes are still connected. */
  sync(home: Pick<RemyState, "connection" | "features" | "apps" | "loaded" | "settings"> & { mail?: RemyState["mail"]; reading?: string[] }) {
    if (this.held && (home.settings?.account_key || home.settings?.account?.home)) this.held = false
    const on = !this.held && home.features.includes(MAIL_CAPABILITY)
    const online = home.connection === "online"
    if (home.loaded.apps) this.follow(home.apps)
    if (online !== this.state.online || on !== this.state.on) {
      const dropped = this.state.online && !online
      this.set({ on, online })
      if (dropped) this.fail((entry) => entry.read, new MailError("Offline", "offline"))
      if (on && online) this.begin()
    }
    const loadedBefore = this.homeLoaded
    const readingBefore = this.homeReading
    this.homeLoaded = home.loaded.feed
    this.homeReading = home.reading?.includes("gmail") ?? false
    let changed = loadedBefore !== this.homeLoaded || readingBefore !== this.homeReading
    if (home.mail !== undefined && home.mail !== this.homeMail) {
      this.homeMail = home.mail
      /** A newer email takes its conversation's place in Home's rows, so what was said of the older one is kept. */
      this.homeSays = new Map([...this.homeSays, ...verdicts(home.mail ?? [])])
      changed = true
    }
    if (changed && on) this.show()
  }

  private follow(apps: RemyState["apps"]) {
    const accounts = apps.find((app) => app.slug === "gmail")?.accounts
    const linked = apps.some((app) => app.slug === "gmail")
    const next = accounts ? new Set(accounts.filter((account) => !account.removal).map((account) => account.key)) : linked ? null : new Set<string>()
    for (const [key, entry] of this.retired) {
      if (!next?.has(key)) entry.left = true
      else if (entry.left) this.retired.delete(key)
    }
    const before = this.connected
    this.connected = next
    if (!next) return
    const seen = new Set([...(this.state.accounts ?? []).map((account) => account.key), ...(before ?? []), ...[...this.known.values(), ...this.parked.values()].map((row) => row.account), ...Object.values(this.state.composers).map((composer) => composer.account)])
    for (const key of seen) if (!next.has(key)) this.retire(key)
    if (this.state.accounts && [...next].some((key) => !before?.has(key) && !this.state.accounts!.some((account) => account.key === key))) this.reload()
  }

  private allows(account: string) {
    return !this.retired.has(account) && (!this.connected || this.connected.has(account))
  }

  /** A removal the brain pushed: the mailbox it names goes, or, when Home can't tell which it was, all mail until Gmail is asked again. */
  removed(slug: string, key?: string) {
    if (slug !== "gmail") return
    if (key) return this.retire(key)
    const { on, online } = this.state
    this.wipe()
    this.set({ on, online })
    if (on && online) this.begin()
  }

  private retire(key: string) {
    if (!this.retired.has(key)) this.retired.set(key, { left: !this.connected?.has(key) })
    this.fail((entry) => entry.account === key, new MailError("Mailbox removed", "gone"))
    const mine = (id: string) => id.startsWith(key + ":")
    for (const map of [this.known, this.threads, this.files, this.summaries, this.peeked]) for (const id of map.keys()) if (mine(id)) map.delete(id)
    for (const [id, list] of this.lists) {
      if (list.account === key) this.lists.delete(id)
      list.boxes.delete(key)
      for (const asked of [list.loading, list.more]) if (asked) asked.accounts = asked.accounts?.filter((account) => account !== key)
    }
    for (const op of this.ops) for (const id of op.rows.keys()) if (mine(id)) op.rows.delete(id)
    this.shifts = this.shifts.map((shift) => ({ ...shift, at: shift.at.filter(([account]) => account !== key) }))
    this.history = this.history.map((entry) => ({ ...entry, steps: entry.steps.map((step) => ({ ...step, rows: step.rows.filter((row) => row.account !== key) })) }))
      .filter((entry) => entry.steps.some((step) => step.rows.length))
    for (const [id, out] of this.local) if (out.account === key) this.local.delete(id)
    const s = this.state
    const rest = s.accounts?.filter((account) => account.key !== key) ?? null
    const parked = [...this.parked].filter(([, composer]) => composer.account === key)
    for (const [id] of parked) this.parked.delete(id)
    this.changed = this.changed.filter((composer) => composer.account !== key)
    const composers = Object.fromEntries([...Object.entries(s.composers), ...parked].flatMap(([id, composer]) => {
      if (composer.account !== key) return [[id, composer]]
      const other = composer.kind === "new" ? rest?.[0] : undefined
      return other ? [[id, { ...composer, account: other.key, draft: undefined, kept: undefined, saved: undefined, touched: true }]] : []
    }))
    if (this.lists.get(this.current) === undefined) {
      const { view, sorted } = s.list
      this.current = listKey(view.label?.startsWith("Label_") ? INBOX : view)
      this.state = { ...s, list: { ...s.list, view: view.label?.startsWith("Label_") ? INBOX : view, account: undefined, sorted } }
      if (!this.lists.has(this.current) && this.state.on && this.state.online && rest?.length) this.ensure(this.state.list.view)
    }
    this.show({
      accounts: rest, composers, outbox: s.outbox.filter((out) => out.account !== key),
      ...(s.mailbox === key && { mailbox: undefined }),
      ...(s.open?.account === key && { open: undefined }),
      ...(s.cursor && mine(s.cursor) && { cursor: undefined }),
      selected: new Set([...s.selected].filter((id) => !mine(id))),
    })
  }

  private wipe() {
    const gone = new MailError("Signed out", "gone")
    this.fail(() => true, gone)
    this.session = crypto.getRandomValues(new Uint32Array(2)).join("-")
    for (const map of [this.lists, this.known, this.threads, this.files, this.local, this.saves, this.takingBack, this.unheard, this.firstWent, this.scroll, this.retired, this.summaries, this.sentFrom, this.pressed, this.peeked, this.draftFiles]) map.clear()
    this.ops = []
    this.changed = []
    this.settled = []
    this.shifts = []
    this.history = []
    this.sends.clear()
    this.pictures.clear()
    this.current = listKey(INBOX)
    this.started = this.heard = this.rejoining = false
    this.accountsAsked = 0
    this.untoast()
    for (const key of this.told) toast.dismiss("mail-send-" + key)
    this.told.clear()
    for (const id of this.draftNotes) toast.dismiss(id)
    this.draftNotes.clear()
    for (const timer of this.discarding.values()) clearTimeout(timer)
    this.discarding.clear()
    this.state = { ...initial, composers: this.unsent(), revision: this.state.revision }
  }

  /** Signed out or another home: everything goes, and answers still on their way are ignored. */
  clear() {
    this.held = true
    this.connected = null
    this.homeMail = undefined
    this.homeLoaded = false
    this.homeReading = false
    this.homeSays = verdicts()
    this.wipe()
    this.set({})
  }

  private begin() {
    if (this.started) {
      for (const out of this.local.values()) if (out.state === "sending") void this.settleSend(out.key)
      void this.loadOutbox()
      void this.rejoin()
      if (!this.state.accounts) void this.accounts().catch(() => {})
      this.refresh()
      return
    }
    this.started = true
    const session = this.session
    const warm = () => {
      if (session !== this.session || !this.state.on) return
      void this.accounts().catch(() => {})
      void this.loadOutbox()
      void this.rejoin()
      this.ensure(INBOX)
      this.show()
    }
    if (globalThis.requestIdleCallback) globalThis.requestIdleCallback(warm, { timeout: 2_000 })
    else setTimeout(warm, 400)
  }

  private ask<T extends Said["type"]>(message: Ask, type: T, each?: (answer: Answer<T>) => boolean, id = `mail-${this.session}-${++this.seq}`): Promise<Answer<T>> {
    const account = "account" in message ? message.account : "compose" in message ? message.compose.account : undefined
    if (!this.state.on) return Promise.reject(new MailError("Mail isn't available", "gone"))
    if (account && !this.allows(account)) return Promise.reject(new MailError("Mailbox removed", "gone"))
    if (!this.state.online) return Promise.reject(new MailError("Offline", "offline"))
    return new Promise((resolve, reject) => {
      const end = () => {
        clearTimeout(entry.timer)
        this.pending.delete(id)
      }
      const entry: Pending = {
        account, read: READS.has(message.type),
        wait: (ms = WAIT[message.type]) => {
          clearTimeout(entry.timer)
          entry.timer = setTimeout(() => entry.fail(new MailError("Gmail didn't answer", "timeout")), ms)
        },
        take: (answer) => {
          if (answer.type !== type) return false
          if (each && !each(answer as Answer<T>)) return true
          end()
          resolve(answer as Answer<T>)
          return true
        },
        done: () => { end(); resolve({ type } as Answer<T>) },
        fail: (error) => { end(); reject(error) },
      }
      this.pending.set(id, entry)
      entry.wait()
      this.send({ ...message, id } as Asking)
    })
  }

  private fail(which: (entry: Pending) => boolean, error: MailError) {
    for (const entry of [...this.pending.values()]) if (which(entry)) entry.fail(error)
  }

  /** Takes every mail answer, and the errors to Mail's own requests, so a late one never reaches the rest of Home. */
  receive(message: Inbound): boolean {
    if (message.type === "error" || message.type === "ok") {
      if (!message.id?.startsWith("mail-")) return false
      const entry = this.pending.get(message.id)
      if (message.type === "error") entry?.fail(new MailError(message.error || "That didn't work", "answer"))
      else entry?.done()
      return true
    }
    if (!message.type.startsWith("mail.")) return false
    const answer = message as Said
    if (answer.type === "mail.attach.sent") {
      this.pending.get(answer.id)?.wait(UPLOAD)
      this.mark((file) => file.request === answer.id, { sent: answer.sent })
      return true
    }
    if (answer.type === "mail.outbox" && !answer.id) {
      if (this.heard) this.takeOutbox(answer.items)
      return true
    }
    if (answer.type === "mail.replied") {
      this.replied(answer)
      return true
    }
    if (answer.id) this.pending.get(answer.id)?.take(answer)
    return true
  }

  /** He answered this conversation from Home. A copy of it here is read again, and the reply it was saved as closes unless he has changed it since. */
  private replied({ account, thread, draft }: Extract<Said, { type: "mail.replied" }>) {
    if (!this.allows(account)) return
    if (draft) {
      for (const [key, composer] of this.parked) if (composer.account === account && composer.draft === draft) this.parked.delete(key)
      for (const composer of Object.values(this.state.composers)) {
        if (composer.account !== account || composer.draft !== draft) continue
        const newer = composer.touched || this.saves.has(composer.key)
        this.composer(composer.key, newer ? { draft: undefined, saved: undefined, touched: true } : null)
      }
      this.dropDraft(account, thread, draft)
    }
    const held = this.threads.get(mailKey({ account, id: thread }))
    if (held?.asked) void held.asked.then(() => this.thread(account, thread, true))
    else if (held) void this.thread(account, thread, true)
  }

  accounts(fresh = false): Promise<MailAccount[]> {
    if (this.state.accounts && !fresh) return Promise.resolve(this.state.accounts)
    const at = ++this.seq
    this.accountsAsked = Date.now()
    return this.ask({ type: "mail.accounts" }, "mail.accounts").then(({ accounts }) => {
      const allowed = accounts.filter((account) => this.allows(account.key))
      this.shifts = this.shifts.filter((shift) => shift.seq > at)
      this.set({ accounts: allowed, accountsError: undefined })
      return allowed
    }, (error: MailError) => {
      if (error.kind !== "gone" && !this.state.accounts) this.set({ accountsError: error.message })
      throw error
    })
  }

  private reload() {
    void this.accounts(true).catch(() => {})
    for (const [key, list] of this.lists) if (!list.account) key === this.current ? this.refresh() : this.lists.delete(key)
  }

  /** How many unread conversations a label shows, counting what he has just read or moved. */
  unread(label: string, account?: string) {
    let count = 0
    for (const box of this.state.accounts ?? []) {
      if (account && box.key !== account) continue
      count += box.labels.find((entry) => entry.id === label)?.unread ?? 0
      for (const shift of this.shifts) for (const [key, id, by] of shift.at) if (key === box.key && id === label) count += by
    }
    return Math.max(0, count)
  }

  address(account: string) {
    return this.state.accounts?.find((box) => box.key === account)?.address
  }

  labelName(account: string, id: string) {
    return this.state.accounts?.find((box) => box.key === account)?.labels.find((label) => label.id === id)?.name
  }

  // Lists

  private ensure(view: MailView, account?: string) {
    const key = listKey(view, account)
    const cached = this.lists.get(key)
    if (cached) {
      this.lists.delete(key)
      this.lists.set(key, cached)
      if (!cached.loading && Date.now() - cached.asked > 15_000) this.read(key, cached)
      return cached
    }
    const list: Cached = { view, account, boxes: new Map(), asked: 0 }
    this.lists.set(key, list)
    for (const old of this.lists.keys()) {
      if (this.lists.size <= LISTS) break
      if (old !== this.current && old !== key && old !== listKey(INBOX)) this.lists.delete(old)
    }
    this.read(key, list)
    return list
  }

  /** Puts a list on screen: at once when it's been read before, and then again from Gmail. */
  open(view: MailView, account?: string, sorted?: Sorted) {
    const key = listKey(view, account)
    const same = key === this.current && sorted === this.state.list.sorted
    clearTimeout(this.searching)
    if (!view.query) this.before = undefined
    this.current = key
    this.state = { ...this.state, list: { ...none, view, account, sorted } }
    if (this.state.on && this.state.online) this.ensure(view, account)
    this.show(same ? {} : { selected: new Set(), search: view.query ?? "", cursor: undefined, open: undefined })
  }

  /** All mailboxes, or one: the folder he's in stays, a label of one mailbox doesn't. */
  pick(mailbox?: string) {
    const { view, sorted } = this.state.list
    this.set({ mailbox })
    this.open(view.label?.startsWith("Label_") ? INBOX : view, mailbox, sorted)
  }

  get listId() { return this.current + (this.state.list.sorted ?? "") }

  private expected(account?: string) {
    return account ? [account] : [...(this.connected ?? this.state.accounts?.map((box) => box.key) ?? [])]
  }

  private read(key: string, list: Cached, only?: string[]) {
    const at = ++this.seq
    const asked = { id: String(at), accounts: only ?? (list.account ? [list.account] : undefined), seen: new Set<string>() }
    list.loading = asked
    list.asked = Date.now()
    list.error = undefined
    const mine = () => this.lists.get(key) === list && list.loading === asked
    this.ask({ type: "mail.list", ...(asked.accounts && { accounts: asked.accounts }), view: list.view }, "mail.page", ({ page, left }) => {
      if (page && mine() && this.allows(page.account)) {
        asked.seen.add(page.account)
        const old = list.boxes.get(page.account)
        if (page.error) list.boxes.set(page.account, { rows: old?.rows ?? [], next: old?.next, oldest: old?.oldest ?? Infinity, error: page.error })
        else list.boxes.set(page.account, this.head(old, this.catchUp(page.rows, at, list.view), page.next))
        this.show()
      }
      return left <= 0
    }).then(() => {
      if (!mine()) return
      list.loading = undefined
      this.show()
    }, (error: MailError) => {
      if (!mine()) return
      list.loading = undefined
      if (error.kind === "gone") return
      const missed = (asked.accounts ?? this.expected()).filter((account) => !asked.seen.has(account))
      if (!list.boxes.size) list.error = error.message
      else for (const account of missed) {
        const old = list.boxes.get(account)
        list.boxes.set(account, { rows: old?.rows ?? [], next: old?.next, oldest: old?.oldest ?? Infinity, error: error.message })
      }
      this.show()
    })
    this.show()
  }

  /** Page one again: what it covers is replaced, what's older stays, unless so much arrived that the two no longer meet. */
  private head(old: Box | undefined, rows: MailRow[], next?: string): Box {
    const oldest = rows.reduce((least, row) => Math.min(least, row.at), Infinity)
    const fresh = this.joined(rows)
    if (!old?.rows.length || !next || !rows.some((row) => old.rows.some((was) => was.id === row.id))) return { rows: fresh, next, oldest }
    const before = new Map(old.rows.map((row) => [row.id, row]))
    const here = new Set(fresh.map((row) => row.id))
    return {
      rows: [...fresh.map((row) => before.has(row.id) ? joinRows(row, before.get(row.id)!, false) : row), ...old.rows.filter((row) => !here.has(row.id) && row.at < oldest)],
      next: old.oldest < oldest || !old.next ? old.next : next, oldest: Math.min(old.oldest, oldest),
    }
  }

  private joined(rows: MailRow[]) {
    const byId = new Map<string, MailRow>()
    for (const row of rows) byId.set(row.id, byId.has(row.id) ? joinRows(byId.get(row.id)!, row, true) : row)
    return [...byId.values()]
  }

  private catchUp(rows: MailRow[], asked: number, view: MailView) {
    return rows.filter((row) => this.allows(row.account)).flatMap((row) => {
      for (const entry of this.settled) for (const change of entry.seq > asked && entry.keys.has(mailKey(row)) ? entry.changes : []) {
        if (leaves(view, change)) return []
        row = changeRow(row, change)
      }
      return [row]
    })
  }

  /** Reads page one of what's on screen again, and the mailboxes' counts when they're old. */
  refresh() {
    const list = this.lists.get(this.current)
    if (!this.state.on || !this.state.online) return
    if (!list) this.ensure(this.state.list.view, this.state.list.account)
    else if (!list.loading) this.read(this.current, list)
    if (Date.now() - this.accountsAsked > 45_000) void this.accounts(true).catch(() => {})
  }

  retry(account?: string) {
    const list = this.lists.get(this.current)
    if (this.state.accountsError) void this.accounts(true).catch(() => {})
    if (!list) return this.refresh()
    if (list.loading) return
    this.read(this.current, list, account ? [account] : undefined)
  }

  /** The next page, from the mailboxes the merged list can't go further without. */
  more() {
    const key = this.current
    const list = this.lists.get(key)
    if (!list || list.more || !this.state.online) return
    const cut = this.cut(list)
    const boxes = [...list.boxes].filter(([, box]) => box.next && (box.error || box.rows.filter((row) => row.at < cut).length < 10))
    if (!boxes.length) return
    const at = ++this.seq
    const asked = { id: String(at), accounts: boxes.map(([account]) => account), seen: new Set<string>() }
    const cursors = Object.fromEntries(boxes.map(([account, box]) => [account, box.next!]))
    list.more = asked
    const mine = () => this.lists.get(key) === list && list.more === asked
    this.ask({ type: "mail.list", accounts: asked.accounts, view: list.view, cursors }, "mail.page", ({ page, left }) => {
      const box = page && list.boxes.get(page.account)
      if (page && box && mine() && this.allows(page.account) && box.next === cursors[page.account]) {
        asked.seen.add(page.account)
        if (page.error) list.boxes.set(page.account, { ...box, error: page.error })
        else {
          const rows = this.catchUp(page.rows, at, list.view)
          list.boxes.set(page.account, {
            rows: this.joined([...box.rows, ...rows]), next: page.next,
            oldest: rows.reduce((least, row) => Math.min(least, row.at), box.oldest),
          })
        }
        this.show()
      }
      return left <= 0
    }).then(() => {
      if (!mine()) return
      list.more = undefined
      this.show()
    }, (error: MailError) => {
      if (!mine()) return
      list.more = undefined
      if (error.kind === "gone") return
      for (const account of asked.accounts) {
        const box = list.boxes.get(account)
        if (box && !asked.seen.has(account)) list.boxes.set(account, { ...box, error: error.message })
      }
      this.show()
    })
    this.show()
  }

  /** The time below which a mailbox that has more to send could still have newer mail than what the others already show. */
  private cut(list: Cached) {
    let cut = -Infinity
    for (const box of list.boxes.values()) if (box.next && !box.error) cut = Math.max(cut, box.oldest)
    return cut
  }

  /** What Home already has that matches a search, so results show before Gmail answers. */
  private here({ view, account }: Pick<Cached, "view" | "account">) {
    const match = view.query && !view.label ? mailMatcher(view.query, Date.now()) : null
    if (!match) return []
    return [...this.known.values()].filter((row) => (!account || row.account === account) && !inLabel(row, "TRASH") && !inLabel(row, "SPAM") && match(row))
  }

  private rowsOf(list: Cached, sorted?: Sorted) {
    const cut = this.cut(list)
    const rows = new Map<string, MailRow>()
    for (const box of list.boxes.values()) for (const row of box.rows) {
      if (row.at >= cut) rows.set(mailKey(row), row)
      this.known.set(mailKey(row), row)
    }
    for (const row of this.here(list)) if (row.at >= cut && !rows.has(mailKey(row))) rows.set(mailKey(row), row)
    for (const op of this.ops) for (const [key, before] of op.rows) for (const change of op.changes) {
      const row = rows.get(key)
      if (row) leaves(list.view, change) ? rows.delete(key) : rows.set(key, changeRow(row, change))
      else if (enters(list.view, change, before) && (!list.account || list.account === before.account) && before.at >= cut) rows.set(key, this.project(this.known.get(key) ?? before))
    }
    const all = [...rows.values()].map((row) => this.asHomeSees(row))
    return (sorted ? all.filter((row) => sorted === "reply" ? this.isReply(row) && !this.wrote(row) : kinds[sorted](row)) : all).sort(newestFirst)
  }

  private asHomeSees(row: MailRow): MailRow {
    const said = this.homeSays.get(row.account + ":" + row.messages.at(-1))
    return said && row.sort ? { ...row, sort: { ...row.sort, ...said } } : row
  }

  /** He has written since the newest message this row knows of, from here, before Gmail's own list says so. */
  private wrote(row: MailRow) {
    const last = this.threads.get(mailKey(row))?.thread?.messages.filter((message) => message.draft === undefined).at(-1)
    return Boolean(last?.from.you && last.at >= row.at)
      || this.state.outbox.some((out) => out.thread === row.id && out.account === row.account && (out.state === "held" || out.state === "sending" || out.state === "sent") && (this.pressed.get(out.key) ?? (out.state === "sent" ? 0 : out.at)) >= row.at)
  }

  private project(row: MailRow) {
    const key = mailKey(row)
    return this.ops.reduce((now, op) => op.rows.has(key) ? op.changes.reduce(changeRow, now) : now, row)
  }

  /** A conversation as it now stands, his unconfirmed changes included. */
  row(key: string) {
    const row = this.known.get(key)
    return row && this.project(row)
  }

  private peeked = new Map<string, { of: MailRow; ops: Op[]; row: MailRow }>()
  /** The same as `row`, but the same object until it changes, for drawing. */
  peek(key: string) {
    const of = this.known.get(key)
    if (!of) return
    const was = this.peeked.get(key)
    const ops = this.ops.filter((op) => op.rows.has(key))
    if (was?.of === of && was.ops.length === ops.length && was.ops.every((op, i) => op === ops[i])) return was.row
    const row = this.project(of)
    if (this.peeked.size > 40) this.peeked.clear()
    this.peeked.set(key, { of, ops, row })
    return row
  }

  /** Every conversation Home has read, for finding people and for search. */
  all() { return [...this.known.values()] }

  /** The inbox as far as it's been read, whichever list is on screen. */
  inbox() {
    const list = this.lists.get(listKey(INBOX, this.state.mailbox))
    return list ? this.rowsOf(list) : []
  }

  /** The inbox without what he has answered from here. */
  waiting() { return this.inbox().filter((row) => !this.wrote(row)) }

  /** Whether Home has no judged Gmail rows to wait on, so unread mail shows without waiting. */
  fallback() {
    if (!this.homeLoaded || this.homeReading) return false
    if (this.homeMail === undefined) return true
    const rows = this.homeMail?.filter((row) => row.app === "gmail") ?? []
    return !rows.length || rows.some((row) => row.reply_expected === undefined)
  }

  private isReply(row: MailRow) { return unansweredAt(row, clock(), this.fallback()) }

  /** How much of the inbox each part of Remy's sorting holds. */
  sorting() {
    const { revision } = this.state
    if (this.sorted?.revision !== revision) {
      const rows = this.inbox(), waiting = this.waiting()
      const parts = (Object.keys(kinds) as Sorted[]).map((id) => ({ id, count: (id === "reply" ? waiting.filter((row) => this.isReply(row)) : rows.filter(kinds[id])).length })).filter((entry) => entry.count)
      const was = this.sorted?.parts
      this.sorted = { revision, parts: was && JSON.stringify(was) === JSON.stringify(parts) ? was : parts }
    }
    return this.sorted.parts
  }

  /** The drafts waiting in Gmail, as far as they've been read; `more` when there are others. */
  drafts(): { rows: MailRow[]; more: boolean } {
    const list = this.lists.get(listKey(DRAFTS, this.state.mailbox))
    return { rows: list ? this.rowsOf(list) : [], more: [...list?.boxes.values() ?? []].some((box) => box.next !== undefined) }
  }

  /** Reads the drafts for the folder's count and the page beside the list, once the inbox itself is here. */
  readDrafts(fresh = false) {
    if (!this.state.on || !this.state.online || !this.lists.get(listKey(INBOX, this.state.mailbox))?.boxes.size) return
    const held = this.lists.get(listKey(DRAFTS, this.state.mailbox))
    if (held && fresh) held.asked = 0
    if (!held || fresh) this.ensure(DRAFTS, this.state.mailbox)
  }

  /** The conversation Home knows this message is in. */
  holding(account: string | undefined, message: string) {
    return [...this.known.values()].find((row) => (!account || row.account === account) && row.messages.includes(message))
  }

  private show(change: Partial<MailState> = {}) {
    const list = this.lists.get(this.current)
    const { view, account, sorted } = this.state.list
    const boxes = list ? [...list.boxes] : []
    const next: MailList = list ? {
      view, account, sorted, rows: this.rowsOf(list, sorted),
      loading: !boxes.length && list.loading !== undefined,
      waiting: list.loading && boxes.length ? (list.loading.accounts ?? this.expected()).filter((key) => !list.boxes.has(key)) : [],
      errors: boxes.flatMap(([key, box]) => box.error ? [{ account: key, error: box.error }] : []),
      error: list.error,
      more: boxes.some(([, box]) => box.next !== undefined),
      loadingMore: list.more !== undefined,
    } : {
      ...none, view, account, sorted, rows: this.here({ view, account }).map((row) => this.project(row)).sort(newestFirst),
      loading: this.state.on && this.state.online, error: this.state.online ? undefined : "Offline",
    }
    this.set({ ...change, list: next })
  }

  // Search

  private searching?: ReturnType<typeof setTimeout>
  private before?: { view: MailView; account?: string; sorted?: Sorted }

  /** Shows what's already here that matches as he types, then asks Gmail once he pauses, or at once when he presses Return. */
  search(query: string, now = false) {
    clearTimeout(this.searching)
    const { view, account, sorted } = this.state.list
    const text = query.trim()
    if (!text) {
      const back = this.before
      this.before = undefined
      if (back) this.open(back.view, back.account, back.sorted)
      return this.set({ search: "" })
    }
    if (!view.query) this.before = { view, account, sorted }
    const from = this.before?.view.label
    const next: MailView = { query: text, ...((from === "TRASH" || from === "SPAM") && { label: from }) }
    const scope = this.state.mailbox
    const key = listKey(next, scope)
    this.current = key
    this.state = { ...this.state, list: { ...none, view: next, account: scope }, search: query, selected: new Set(), ...(view.query !== text && { cursor: undefined, open: undefined }) }
    const run = () => {
      if (this.current !== key) return
      this.lists.delete(key)
      this.ensure(next, scope)
    }
    if (now) return run()
    this.show()
    if (!this.lists.has(key)) this.searching = setTimeout(run, 350)
  }

  /** Mail for another page, such as a contact's, without touching the list on screen. Its errors name mailboxes that couldn't be read. */
  async find(query: string, limit = 20): Promise<{ rows: MailRow[]; errors: string[] }> {
    const rows: MailRow[] = []
    const errors: string[] = []
    let cursors: Record<string, string> | undefined
    for (let page = 0; page < 3; page++) {
      const at = ++this.seq
      const next: Record<string, string> = {}
      try {
        await this.ask({ type: "mail.list", view: { query }, ...(cursors && { accounts: Object.keys(cursors), cursors }) }, "mail.page", ({ page: part, left }) => {
          if (part && this.allows(part.account)) {
            rows.push(...this.catchUp(part.rows, at, { query }))
            if (part.next) next[part.account] = part.next
            if (part.error) errors.push([(this.state.accounts?.length ?? 0) > 1 && this.address(part.account), part.error].filter(Boolean).join(": "))
          }
          return left <= 0
        })
      } catch (error) {
        if ((error as MailError).kind !== "gone") errors.push((error as MailError).message)
        break
      }
      if (this.merge(rows).length >= limit || !Object.keys(next).length) break
      cursors = next
    }
    const found = this.merge(rows).filter((row) => this.allows(row.account)).map((row) => {
      if (!this.known.has(mailKey(row))) this.known.set(mailKey(row), row)
      return this.project(row)
    })
    return { rows: found.slice(0, limit), errors: [...new Set(errors)] }
  }

  private merge(rows: MailRow[]) {
    const byKey = new Map<string, MailRow>()
    for (const row of rows) byKey.set(mailKey(row), byKey.has(mailKey(row)) ? joinRows(byKey.get(mailKey(row))!, row, true) : row)
    return [...byKey.values()].sort(newestFirst)
  }

  // Conversations

  threadOf(place?: Place): OpenThread {
    return (place && this.threads.get(mailKey(place))) ?? idle
  }

  /** Reads a conversation, or answers from memory while it still has every message the list knows of. */
  thread(account: string, id: string, fresh = false): Promise<MailThread | undefined> {
    const key = mailKey({ account, id })
    const held = this.threads.get(key)
    if (held?.asked) return held.asked
    const row = this.known.get(key)
    if (held?.thread && !fresh && (row?.messages ?? []).every((message) => held.thread!.messages.some((have) => have.id === message))) {
      this.threads.delete(key)
      this.threads.set(key, held)
      return Promise.resolve(held.thread)
    }
    const at = ++this.seq
    const session = this.session
    const put = (next: OpenThread) => {
      if (session !== this.session || !this.allows(account)) return
      this.threads.delete(key)
      this.threads.set(key, next)
      for (const old of this.threads.keys()) {
        if (this.threads.size <= THREADS) break
        if (!this.state.open || old !== mailKey(this.state.open)) this.threads.delete(old)
      }
      this.set({})
    }
    const asked = this.ask({ type: "mail.thread", account, thread: id }, "mail.thread").then(({ thread }) => {
      for (const entry of this.settled) if (entry.seq > at && entry.keys.has(key)) thread = entry.changes.reduce(changeThread, thread)
      const bodies = new Map(held?.thread?.messages.map((message) => [message.id, message]))
      thread = { ...thread, messages: thread.messages.map((message) => message.more && bodies.get(message.id) && !bodies.get(message.id)!.more ? bodies.get(message.id)! : message) }
      if (session === this.session && this.allows(account) && !this.known.has(key)) this.known.set(key, rowOf(thread))
      put({ thread, loading: false })
      return thread
    }, (error: MailError) => {
      if (error.kind !== "gone") put({ thread: held?.thread, loading: false, error: error.message })
      else if (this.threads.get(key)?.asked === asked) this.threads.delete(key)
      return undefined
    })
    this.threads.set(key, { thread: held?.thread, loading: true, asked })
    if (this.state.open && mailKey(this.state.open) === key) this.set({})
    return asked
  }

  /** Reads ahead, at most two at a time, so the next conversation he opens is already here. */
  prefetch(row?: Place) {
    if (!row || !this.state.online || this.threads.get(mailKey(row))) return
    if ([...this.threads.values()].filter((entry) => entry.asked).length < 2) void this.thread(row.account, row.id)
  }

  async body(account: string, message: string): Promise<MailMessage> {
    const { message: whole } = await this.ask({ type: "mail.body", account, message }, "mail.body")
    for (const [key, held] of this.threads) {
      if (!held.thread || held.thread.account !== account || !held.thread.messages.some((entry) => entry.id === message)) continue
      this.threads.set(key, { ...held, thread: { ...held.thread, messages: held.thread.messages.map((entry) => entry.id === message ? { ...whole, labels: entry.labels } : entry) } })
      this.set({})
    }
    return whole
  }

  /** A file's link, or with `inline` a small picture's bytes, kept so reading a message again doesn't fetch it again. */
  file(account: string, message: string, file: MailFile, inline?: true) {
    const ask = () => this.ask({ type: "mail.file", account, message, file, ...(inline && { inline }) }, "mail.file")
    if (!inline) return ask()
    const key = `${account}:${message}:${file.id}`
    const held = this.files.get(key)
    if (held) return held
    const asked = ask()
    this.files.set(key, asked)
    asked.catch(() => this.files.delete(key))
    if (this.files.size > 80) this.files.delete(this.files.keys().next().value!)
    return asked
  }

  help(account: string, thread: string, kind: MailHelp["kind"], note?: string): Promise<MailHelp> {
    return this.ask({ type: "mail.help", account, thread, kind, ...(note && { note }) }, "mail.help").then((answer) => {
      if (answer.kind !== kind) throw new MailError("Remy couldn't do that", "answer")
      return answer
    })
  }

  // Where he is

  /** Opens a conversation, from a list or from anywhere that knows its mailbox and id. */
  go(place?: Place, draft?: true) {
    this.set({ open: place && { account: place.account, id: place.id, ...(draft && { draft }) }, ...(place && { cursor: mailKey(place) }) })
    if (place) void this.thread(place.account, place.id)
  }

  point(cursor?: string) { this.set({ cursor }) }

  select(keys: Iterable<string>) { this.set({ selected: new Set(keys) }) }

  /** The conversation `by` places from the one he's on, stopping at the ends. */
  step(by: number): MailRow | undefined {
    const { rows } = this.state.list
    const at = rows.findIndex((row) => mailKey(row) === this.state.cursor)
    if (at < 0) return rows[0]
    return rows[Math.min(rows.length - 1, Math.max(0, at + by))]
  }

  // Changes

  /**
   * Changes conversations at once on screen, then in Gmail. What Gmail refuses comes back with a short message. Several
   * changes together, such as a label and an archive, are one step for him and one for undo.
   */
  async change(rows: MailRow[], change: MailChange | MailChange[], { undo = true, text, quiet = false }: { undo?: boolean; text?: string; quiet?: boolean } = {}): Promise<{ done: string[]; failed: string[] }> {
    const changes = Array.isArray(change) ? change : [change]
    const now = rows.map((row) => this.row(mailKey(row)) ?? row).filter((row) => changes.some((one) => matters(row, one)))
    if (!now.length) return { done: [], failed: [] }
    for (const row of now) if (!this.known.has(mailKey(row))) this.known.set(mailKey(row), row)
    const label = typeof changes[0] === "object" ? this.labelName(now[0].account, changes[0].label) : undefined
    const words = text ?? said(changes[0], label)
    const entry = { text: words, steps: this.undoing(now, changes) }
    if (undo) {
      this.history = [...this.history.slice(-19), entry]
      if (!quietly.has(changes[0])) {
        this.toasted = true
        toast(now.length > 1 ? `${now.length} · ${words}` : words, { id: "mail-undo", duration: 6_000, action: { label: "Undo", onClick: () => { this.undoEntry(entry) } } })
      }
    }
    const after = this.follower(now, changes)
    const accounts = [...new Set(now.map((row) => row.account))]
    const results = Promise.all(accounts.map((account) => this.apply(account, now.filter((row) => row.account === account), changes)))
    this.show(after)
    const failures = (await results).flat()
    const failed = failures.map((failure) => failure.key)
    if (failed.length) {
      for (const step of entry.steps) step.rows = step.rows.filter((row) => !failed.includes(mailKey(row)))
      this.history = this.history.filter((one) => one.steps.some((step) => step.rows.length))
      const { error } = failures[0]
      if (error.kind !== "gone" && !quiet) toast.error(`Couldn’t ${doing(changes[0])}${failed.length > 1 ? ` ${failed.length}` : ""}`, { id: "mail-undo", description: error.message })
    }
    return { done: now.map(mailKey).filter((key) => !failed.includes(key)), failed }
  }

  private undoing(rows: MailRow[], changes: MailChange[]): Step[] {
    const groups = new Map<string, Step>()
    for (const row of rows) {
      let now = row
      const back: MailChange[] = []
      for (const change of changes) {
        if (matters(now, change)) back.unshift(...inverse(now, change))
        now = changeRow(now, change)
      }
      const key = JSON.stringify(back)
      const step = groups.get(key) ?? { rows: [], changes: back }
      step.rows.push(row)
      groups.set(key, step)
    }
    return [...groups.values()]
  }

  /** Where he lands when the conversation he's on leaves the list: the next one down, or the one above at the end. */
  private follower(rows: MailRow[], changes: MailChange[]): Partial<MailState> {
    const { list, open, cursor, selected } = this.state
    if (!changes.some((change) => leaves(list.view, change))) return {}
    const going = new Set(rows.map(mailKey))
    const at = list.rows.findIndex((row) => mailKey(row) === (open ? mailKey(open) : cursor))
    const next = at < 0 || !going.has(mailKey(list.rows[at])) ? undefined
      : list.rows.slice(at + 1).find((row) => !going.has(mailKey(row))) ?? list.rows.slice(0, at).filter((row) => !going.has(mailKey(row))).at(-1)
    const moved = open && going.has(mailKey(open))
    if (moved && next) void this.thread(next.account, next.id)
    return {
      selected: new Set([...selected].filter((key) => !going.has(key))),
      ...(moved && { open: next && { account: next.account, id: next.id } }),
      ...(cursor && going.has(cursor) && { cursor: next && mailKey(next) }),
    }
  }

  private async apply(account: string, group: MailRow[], changes: MailChange[]): Promise<{ key: string; error: MailError }[]> {
    const keys = new Set(group.map(mailKey))
    const earlier = this.ops.filter((op) => [...op.rows.keys()].some((key) => keys.has(key))).map((op) => op.done)
    let finish = () => {}
    const op: Op = { rows: new Map(group.map((row) => [mailKey(row), row])), changes, done: new Promise<void>((resolve) => { finish = resolve }) }
    const shift = { seq: Infinity, op, at: this.counts(group, changes) }
    this.ops.push(op)
    this.shifts.push(shift)
    const session = this.session
    const failures: { key: string; error: MailError }[] = []
    const refuse = (ids: string[], error: MailError, made: number) => {
      const lost = ids.map((id) => account + ":" + id)
      failures.push(...lost.map((key) => ({ key, error })))
      if (made) this.settle(lost, changes.slice(0, made))
      const back = new Set(lost)
      shift.at = this.counts(group.filter((row) => !failures.some((failure) => failure.key === mailKey(row))), changes)
      for (const key of back) op.rows.delete(key)
    }
    await Promise.all(earlier)
    let threads = group.map((row) => row.id)
    let unsure = false
    for (const [i, change] of changes.entries()) {
      const left = threads
      for (let at = 0; at < left.length && session === this.session; at += CHANGES_MAX) {
        const some = left.slice(at, at + CHANGES_MAX)
        try {
          const answer = await this.ask({ type: "mail.change", account, threads: some, change }, "mail.changed")
          const lost = new Map(answer.failed.map((failure) => [failure.thread, failure.error]))
          for (const [id, error] of lost) if (some.includes(id)) refuse([id], new MailError(error, "answer"), i)
          threads = threads.filter((id) => !lost.has(id))
        } catch (error) {
          unsure ||= (error as MailError).kind === "timeout"
          refuse(some, error as MailError, i)
          threads = threads.filter((id) => !some.includes(id))
        }
      }
    }
    if (session === this.session) {
      this.settle(threads.map((id) => account + ":" + id), changes)
      this.ops = this.ops.filter((one) => one !== op)
      shift.seq = ++this.seq
      this.show()
      if (unsure) this.refresh()
    }
    finish()
    return failures
  }

  private counts(rows: MailRow[], changes: MailChange[]): [string, string, number][] {
    return rows.flatMap((row) => {
      const after = changes.reduce(changeRow, row)
      const labels = new Set([...row.labels, ...after.labels].filter((label) => label !== "UNREAD"))
      return [...labels].flatMap((label): [string, string, number][] => {
        const by = Number(after.unread && after.labels.includes(label)) - Number(row.unread && row.labels.includes(label))
        return by ? [[row.account, label, by]] : []
      })
    })
  }

  /** Gmail made these changes: they become what every list and conversation here says. */
  private settle(keys: string[], changes: MailChange[]) {
    if (!keys.length) return
    const set = new Set(keys)
    this.settled = [...this.settled.slice(-60), { seq: ++this.seq, keys: set, changes }]
    for (const list of this.lists.values()) {
      const cut = this.cut(list)
      for (const change of changes) for (const [account, box] of list.boxes) {
        const here = new Set(box.rows.map(mailKey))
        const rows = box.rows.flatMap((row) => !set.has(mailKey(row)) ? [row] : leaves(list.view, change) ? [] : [changeRow(row, change)])
        for (const key of keys) {
          const row = this.known.get(key)
          if (row?.account === account && !here.has(key) && row.at >= cut && enters(list.view, change, row)) rows.push(changeRow(row, change))
        }
        list.boxes.set(account, { ...box, rows })
      }
    }
    for (const key of keys) {
      const row = this.known.get(key)
      if (row) this.known.set(key, changes.reduce(changeRow, row))
      const held = this.threads.get(key)
      if (held?.thread) this.threads.set(key, { ...held, thread: changes.reduce(changeThread, held.thread) })
    }
  }

  /** Takes back his last change. Answers with what came back, so the view can go to it. */
  undo() {
    const entry = this.history.at(-1)
    return entry ? this.undoEntry(entry) : undefined
  }

  private toasted = false

  private untoast() {
    if (this.toasted) toast.dismiss("mail-undo")
    this.toasted = false
  }

  private undoEntry(entry: { text: string; steps: Step[] }) {
    if (!this.history.includes(entry)) return
    this.history = this.history.filter((one) => one !== entry)
    this.untoast()
    const rows = entry.steps.flatMap((step) => step.rows)
    for (const step of entry.steps) void this.change(step.rows, step.changes, { undo: false, text: "Undo" })
    return rows
  }

  // Sending

  private takeOutbox(items: MailOut[], spent: string[] = []) {
    const mine = items.filter((item) => this.allows(item.account))
    for (const item of mine) {
      this.local.delete(item.key)
      const was = this.state.outbox.find((out) => out.key === item.key)
      if (item.state === "held" || item.state === "sending") this.pressed.set(item.key, Math.min(this.pressed.get(item.key) ?? item.at, item.at))
      if (was) this.tell(was, item)
      if (item.state === "sent" && was?.state !== "sent" && item.thread && this.threads.has(mailKey({ account: item.account, id: item.thread }))) void this.thread(item.account, item.thread, true)
    }
    const arrived = new Set([...mine.map((item) => item.key), ...spent])
    for (const key of spent) {
      this.local.delete(key)
      this.sentFrom.delete(key)
    }
    // One he pressed Send on before the window closed did arrive, so it's the brain's now.
    const composers = Object.fromEntries(Object.entries(this.state.composers).filter(([key, { pressed }]) => pressed !== "same" || !arrived.has(key)))
    for (const { key, pressed, to } of Object.values(composers)) {
      if (pressed !== "changed" || this.firstWent.has(key) || !(spent.includes(key) || mine.some((item) => item.key === key && ["held", "sending", "sent"].includes(item.state)))) continue
      this.firstWent.add(key)
      toast("The first version was sent", { id: "mail-send-" + key, description: `${to[0] ? to[0] + ". " : ""}What you’ve changed since is still here`, duration: 12_000, action: undefined })
    }
    this.set({ composers, outbox: [...this.local.values(), ...mine].sort((a, b) => b.at - a.at) })
    this.show()
  }

  private told = new Set<string>()
  private sentFrom = new Map<string, Composer>()
  /** Messages he pressed Undo on that nobody has said came back. */
  private takingBack = new Set<string>()
  /** Those of them where the brain never answered: its list says next time whether they came back. */
  private unheard = new Map<string, MailCompose>()
  /** Messages he changed after Send, once he's been told the first version went. */
  private firstWent = new Set<string>()
  /** When he pressed Send, by message. A sent one's `at` is when it was confirmed. */
  private pressed = new Map<string, number>()

  /** Says how a message he sent is getting on, wherever he is in Home by then. */
  private tell(was: MailOut | undefined, out: MailOut) {
    if (was?.state === out.state) return
    const id = "mail-send-" + out.key
    const to = out.to.length > 1 ? `${out.to[0]} +${out.to.length - 1}` : out.to[0]
    this.told.add(out.key)
    if (out.state === "held" && out.due === out.at) toast.dismiss(id)
    else if (out.state === "held") toast("Sending", { id, description: to, duration: (out.due ?? Date.now()) - Date.now(), action: { label: "Undo", onClick: () => { void this.takeBack(out.key) } } })
    else if (out.state === "sent") toast("Sent", { id, description: to, duration: 2_500, action: undefined })
    else if (out.state !== "sending") toast.error(out.state === "failed" ? "Not sent" : "Gmail didn’t say it was sent", { id, description: out.error ?? out.subject, duration: 12_000, action: { label: "Open", onClick: () => { this.reopen(out.key) } } })
    if (out.state === "sent") this.sentFrom.delete(out.key)
  }

  private hold(out: MailOut) {
    if (out.state === "held") this.pressed.set(out.key, out.at)
    this.tell(this.state.outbox.find((one) => one.key === out.key), out)
    this.local.set(out.key, out)
    this.set({ outbox: [out, ...this.state.outbox.filter((one) => one.key !== out.key)] })
    this.show()
  }

  /** Answers with the messages the brain has or is done with, or nothing when it can't be asked. */
  async loadOutbox() {
    const unheard = [...this.unheard]
    try {
      const keys = [...Object.values(this.state.composers).filter((composer) => composer.pressed).map((composer) => composer.key), ...this.local.keys(), ...this.takingBack]
      const { items, spent } = await this.ask({ type: "mail.outbox", ...(keys.length && { keys }) }, "mail.outbox")
      this.heard = true
      const arrived = new Set([...items.map((item) => item.key), ...spent ?? []])
      const back = unheard.filter(([key]) => this.unheard.delete(key) && this.takingBack.delete(key) && !arrived.has(key))
      for (const [key] of back) this.local.delete(key)
      this.takeOutbox(items, spent)
      for (const [, compose] of back) if (this.allows(compose.account)) this.restore(compose, newKey())
      return arrived
    } catch { return undefined }
  }

  /**
   * Hands a message over once, however often it's pressed, and never again on its own. If nobody says it arrived, the
   * brain's own list decides: there, it's going; not there, it never left. One the brain says is
   * spent already went; a brain that can't say has only dealt with it when he had pressed Send `before` the window closed.
   */
  async sendMail(compose: MailCompose, hold = SEND_HOLD_MS, before = false): Promise<void> {
    if (this.sends.has(compose.key)) return
    this.sends.add(compose.key)
    const lost = this.state.outbox.find((one) => one.key === compose.key)?.state === "unsure" ? "unsure" : "failed"
    const at = Date.now()
    const out: MailOut = { key: compose.key, account: compose.account, state: "held", to: [...compose.to, ...compose.cc ?? [], ...compose.bcc ?? []], subject: compose.subject, thread: compose.thread, at, due: at + hold, compose }
    this.hold(out)
    const saving = this.saves.get(compose.key)
    if (saving) {
      saving.next = undefined
      void saving.running.then((draft) => { if (draft && draft !== compose.draft) void this.discardDraft(compose.account, draft) })
    }
    const session = this.session
    try {
      const { items, spent } = await this.ask({ type: "mail.send", compose, hold }, "mail.outbox")
      this.heard = true
      this.takeOutbox(items)
      if (!this.local.has(compose.key)) return
      if (before && spent && !spent.includes(compose.key)) {
        // He took it back before the window closed, which used up its key.
        const key = newKey(), from = this.sentFrom.get(compose.key)
        if (from) this.sentFrom.set(key, { ...from, key })
        this.sentFrom.delete(compose.key)
        this.local.delete(compose.key)
        toast.dismiss("mail-send-" + compose.key)
        this.takeOutbox(items)
        return await this.sendMail({ ...compose, key }, hold)
      }
      if (!(spent?.includes(compose.key) ?? before)) return this.hold({ ...out, state: lost, due: undefined, error: "It wasn't sent" })
      this.takeOutbox(items, [compose.key])
      toast("Already sent", { id: "mail-send-" + compose.key, description: compose.to[0], duration: 2_500, action: undefined })
    } catch (error) {
      if (session !== this.session || (error as MailError).kind === "gone" || !this.local.has(compose.key)) return
      if ((error as MailError).kind === "answer") return this.hold({ ...out, state: lost, due: undefined, error: (error as MailError).message })
      if (!this.state.online && (error as MailError).kind === "offline") return this.hold({ ...out, state: lost, due: undefined, error: "Offline" })
      this.hold({ ...out, state: "sending", due: undefined })
      await this.settleSend(compose.key)
    }
  }

  private async settleSend(key: string) {
    const out = this.local.get(key)
    if (!out || !await this.loadOutbox() || !this.local.has(key)) return
    this.hold({ ...out, state: "failed", due: undefined, error: "It wasn't sent" })
  }

  private wordsOf(out: MailOut) {
    const from = this.sentFrom.get(out.key)
    return out.compose ?? (from && composeOf(from))
  }

  /** His words, when the brain left them out of a long list. */
  private async askWords(out: MailOut) {
    if (!out.more) return
    const { item } = await this.ask({ type: "mail.outbox.item", key: out.key }, "mail.outbox.item")
    this.set({ outbox: this.state.outbox.map((one) => one.key === out.key ? { ...one, more: undefined, compose: item.compose } : one) })
    return item.compose
  }

  /** Takes back a message still being held. Answers with his words, or nothing when it had already gone. */
  async unsend(key: string): Promise<MailCompose | undefined> {
    const out = this.state.outbox.find((one) => one.key === key)
    if (!out) return
    let compose = this.wordsOf(out)
    try {
      compose ??= await this.askWords(out)
      const { items = [] } = await this.ask({ type: "mail.unsend", key }, "mail.outbox")
      this.local.delete(key)
      this.takeOutbox(items)
      if (items.some((item) => item.key === key && item.state !== "failed")) throw new MailError("Already sent", "answer")
      return compose
    } catch (error) {
      const { kind, message } = error as MailError
      if (compose && (kind === "timeout" || kind === "offline")) {
        this.unheard.set(key, compose)
        const arrived = await this.loadOutbox()
        if (arrived && !arrived.has(key)) return
        return void toast.error("Couldn’t take it back", { description: message })
      }
      if (kind !== "gone") toast.error(message === "Already sent" ? message : "Couldn’t take it back", { description: message === "Already sent" ? undefined : message })
      void this.loadOutbox()
    }
  }

  private restore(compose: MailCompose, key: string) {
    const from = this.sentFrom.get(compose.key)
    this.sentFrom.delete(compose.key)
    const composer: Composer = from ? { ...from, key, draft: compose.draft ?? from.draft, saved: undefined, touched: true, shut: undefined, pressed: undefined } : composerOf(compose, key)
    if (composer.thread && !composer.card) for (const other of Object.values(this.state.composers)) if (!other.card && other.thread === composer.thread && other.account === composer.account) this.close(other.key)
    this.composer(key, composer)
    if (composer.thread && !composer.card) openMail({ account: composer.account, thread: composer.thread })
    else showMail()
  }

  /** Undo on a message still being held: it opens again as he wrote it. Sent once more, it's a new message to the brain. */
  async takeBack(key: string) {
    this.takingBack.add(key)
    this.keepWords()
    const compose = await this.unsend(key)
    if (!this.unheard.has(key)) this.takingBack.delete(key)
    if (compose) this.restore(compose, newKey())
    else this.keepWords()
  }

  private stuck(key: string) {
    return this.state.outbox.find((out) => out.key === key && (out.state === "failed" || out.state === "unsure"))
  }

  /** Sends a message that didn't go once more, as it is and with its own key: the brain looks in Sent first for one that may have gone, so there's nothing to undo. */
  sendAgain(key: string) {
    const out = this.stuck(key)
    if (!out) return
    const compose = this.wordsOf(out)
    if (!compose) return void this.askWords(out).then((words) => { if (words) this.sendAgain(key) }, (error: MailError) => { if (error.kind !== "gone") toast.error("Couldn’t send it", { description: error.message }) })
    this.sends.delete(key)
    void this.sendMail(compose, out.state === "unsure" ? 0 : undefined)
  }

  /** Opens a message that didn't go. The old one is dealt with then and its key is spent, so what he sends from here is a new one. */
  reopen(key: string) {
    const out = this.stuck(key)
    if (!out) return
    const compose = this.wordsOf(out)
    if (!compose) return void this.askWords(out).then((words) => { if (words) this.reopen(key) }, (error: MailError) => { if (error.kind !== "gone") toast.error("Couldn’t open it", { description: error.message }) })
    this.clearOut(key)
    this.restore(compose, newKey())
  }

  /** Takes a message that failed, or that he has dealt with, off the list. */
  clearOut(key: string) {
    this.local.delete(key)
    this.set({ outbox: this.state.outbox.filter((out) => out.key !== key) })
    void this.ask({ type: "mail.outbox.clear", key }, "mail.outbox").then(({ items }) => { if (items) this.takeOutbox(items) }, () => {})
  }

  // Drafts

  composer(key: string, change: Partial<Composer> | Composer | null) {
    const { [key]: was, ...rest } = this.state.composers
    if (!change) return this.set({ composers: rest })
    if (!was && !("kind" in change)) return
    this.set({ composers: { ...this.state.composers, [key]: { ...was, ...change, ...(was?.pressed && change.touched && { pressed: "changed" }) } as Composer } })
  }

  /** Saves a draft to Gmail. One save at a time for each message, and only the latest words wait their turn. */
  saveDraft(compose: MailCompose): Promise<string | undefined> {
    const held = this.saves.get(compose.key)
    if (held) {
      held.next = compose
      return held.running
    }
    const entry: { account: string; next?: MailCompose; running: Promise<string | undefined> } = { account: compose.account, running: Promise.resolve(undefined) }
    const run = async () => {
      let draft = compose.draft
      let next: MailCompose | undefined = compose
      while (next && !this.sends.has(compose.key)) {
        entry.next = undefined
        try {
          // Gmail keeps a draft's files when it's saved without any, so once he has removed them all it's saved as a new one.
          const old: string | undefined = draft && !next.files?.length && !next.draft_files && this.draftFiles.get(draft)?.length ? draft : undefined
          const answer: Answer<"mail.draft"> = await this.ask({ type: "mail.draft.save", compose: { ...next, draft: old ? undefined : draft } }, "mail.draft")
          draft = answer.draft || (old ? undefined : draft)
          if (old && old !== draft) void this.discardDraft(next.account, old)
          if (next.account !== entry.account) {
            if (draft) void this.discardDraft(next.account, draft)
            draft = undefined
          } else {
            if (draft) this.draftFiles.set(draft, next.files ?? [])
            this.composer(compose.key, { draft, saved: entry.next ? "saving" : "saved" })
          }
        } catch (error) {
          if (draft && next.account !== entry.account) void this.discardDraft(next.account, draft)
          this.saves.delete(compose.key)
          this.composer(compose.key, { saved: "failed" })
          throw error
        }
        next = entry.next
      }
      this.saves.delete(compose.key)
      return draft
    }
    this.composer(compose.key, { saved: "saving" })
    this.saves.set(compose.key, entry)
    entry.running = run().catch(() => undefined)
    return entry.running
  }

  /** Writes it from another mailbox. The draft in the old one goes, also one still being saved there. */
  from(key: string, account: string) {
    const composer = this.state.composers[key]
    if (!composer || composer.account === account) return
    const saving = this.saves.get(key)
    if (saving) Object.assign(saving, { account, next: undefined })
    else if (composer.draft) void this.discardDraft(composer.account, composer.draft)
    this.composer(key, { account, draft: undefined, saved: undefined, touched: true })
  }

  // Writing

  /** The reply under a conversation, when one is open. */
  replyIn(place?: Place) {
    return place && Object.values(this.state.composers).find((composer) => !composer.card && !composer.shut && composer.thread === place.id && composer.account === place.account)
  }

  private get mine() {
    return (this.state.accounts ?? []).flatMap((account) => account.address ? [account.address] : [])
  }

  /** Opens a new message on the card. */
  write(request: ComposeRequest = {}) {
    const account = this.state.accounts?.find((one) => one.key === request.account) ?? this.state.accounts?.find((one) => one.key === this.state.mailbox) ?? this.state.accounts?.find((one) => !one.error)
    if (!account) return
    const key = newKey()
    this.composer(key, { key, kind: "new", account: account.key, to: [request.to ?? []].flat(), cc: [], bcc: [], subject: request.subject ?? "", text: request.text ?? "", card: true })
    return key
  }

  /** Opens a reply under the conversation, or changes who the open one goes to. His words stay. */
  answer(thread: MailThread, kind: "reply" | "all", message = lastWritten(thread)) {
    if (!message) return
    if (kind === "all" && message.hidden) {
      void this.body(thread.account, message.id).then((whole) => { if (!whole.hidden) this.answer(thread, kind, whole) }, (error: MailError) => { if (error.kind !== "gone") toast.error("Couldn’t read who it went to", { description: error.message }) })
      return
    }
    const people = replyPeople(message, kind === "all", this.mine)
    const open = this.replyIn(thread)
    const key = open?.key ?? newKey()
    this.composer(key, open ? { ...people, kind, touched: written(open) } : { key, kind, account: thread.account, ...people, bcc: [], subject: replySubject(thread.subject), text: "", thread: thread.id })
    return key
  }

  forward(thread: MailThread, message = lastWritten(thread)) {
    if (!message) return
    const key = newKey()
    this.composer(key, { key, kind: "forward", account: thread.account, to: [], cc: [], bcc: [], subject: forwardSubject(thread.subject), text: "", forward: message.id, card: true })
    return key
  }

  /** Opens a draft Gmail has: under its conversation, or by itself when nothing else is in it. */
  resume(thread: MailThread, message: MailMessage, text = message.text ?? "") {
    if (!message.draft || Object.values(this.state.composers).some((composer) => composer.draft === message.draft) || this.state.outbox.some((out) => out.compose?.draft === message.draft)) return
    const key = newKey()
    const alone = thread.messages.every((one) => one.draft !== undefined)
    const files = this.draftFiles.get(message.draft)
    this.composer(key, {
      key, kind: alone ? "new" : message.to.length + message.cc.length > 1 ? "all" : "reply", account: thread.account, to: message.to.map((one) => one.email), cc: message.cc.map((one) => one.email),
      bcc: message.bcc?.map((one) => one.email) ?? [], subject: alone ? thread.subject : replySubject(thread.subject), text, thread: thread.id, draft: message.draft, saved: "saved",
      ...(message.files.length && (files?.length === message.files.length ? { files: filesOf(files) } : { kept: message.files })),
    })
  }

  /** What each draft saved from here carries, so more can be added to it. */
  private draftFiles = new Map<string, MailUpload[]>()

  // Files

  private mark(which: (file: ComposerFile) => boolean, change: Partial<ComposerFile>) {
    const composer = Object.values(this.state.composers).find((one) => one.files?.some(which))
    if (composer) this.composer(composer.key, { files: composer.files!.map((file) => which(file) ? { ...file, ...change } : file), ...(change.key && { touched: true }) })
    return composer?.key
  }

  /** Adds files to a message he's writing and sends them ahead, so Send has nothing left to wait for. */
  attach(key: string, files: File[]) {
    const composer = this.state.composers[key]
    if (!composer || composer.kind === "forward" || composer.kept || !files.length) return
    let room = FILES_MAX - (composer.files ?? []).reduce((sum, file) => sum + file.size, 0)
    const fits = files.filter((file) => file.size <= room && (room -= file.size, true))
    const added = fits.map((file): ComposerFile => {
      const mime = file.type.split(";")[0].trim()
      return { id: newKey(), name: file.name || "File", mime: /^[\w.+-]+\/[\w.+-]+$/.test(mime) ? mime : "application/octet-stream", size: file.size, file }
    })
    this.composer(key, { files: [...composer.files ?? [], ...added], trouble: fits.length < files.length ? "Gmail takes up to 20 MB of files" : undefined })
    for (const { id } of added) void this.upload(id)
  }

  async upload(id: string) {
    const request = "mail-file-" + newKey()
    const composer = this.state.composers[this.mark((file) => file.id === id, { request, sent: 0, error: undefined }) ?? ""]
    const file = composer?.files?.find((one) => one.id === id)
    if (!composer || !file?.file) return
    const mine = (one: ComposerFile) => one.request === request
    try {
      const data = await base64(file.file)
      if (!Object.values(this.state.composers).some((one) => one.files?.some(mine))) return
      const { key } = await this.ask({ type: "mail.attach", account: composer.account, name: file.name, mime: file.mime, data }, "mail.attached", undefined, request)
      this.finish(this.mark(mine, { key, request: undefined, file: undefined }))
    } catch (error) {
      if (error instanceof MailError && error.kind !== "answer") this.send({ type: "mail.attach.stop", id: request })
      this.finish(this.mark(mine, { request: undefined, error: error instanceof MailError ? error.message : "Couldn’t read it" }))
    }
  }

  /** A message closed while its files were still going is saved once they have. */
  private finish(key?: string) {
    const composer = key === undefined ? undefined : this.state.composers[key]
    if (composer?.shut && !uploading(composer)) this.close(composer.key)
  }

  unattach(key: string, id: string) {
    const composer = this.state.composers[key]
    const file = composer?.files?.find((one) => one.id === id)
    if (!composer || !file) return
    this.composer(key, { files: composer.files!.filter((one) => one !== file), touched: true, trouble: undefined })
    this.stop(file)
  }

  private stop({ request }: ComposerFile) {
    if (request) this.pending.get(request)?.fail(new MailError("Stopped", "gone"))
  }

  /** Puts a small file Gmail sent inside a message where he chooses. */
  async keep(name: string, data: string) {
    await this.ask({ type: "mail.save", name, data }, "ok")
  }

  /** Puts Remy's words where his would go. What he had typed is one press away. */
  fill(key: string, text: string) {
    const composer = this.state.composers[key]
    if (composer) this.composer(key, { text, touched: true, ...(composer.text.trim() && composer.text !== text && { before: composer.before ?? composer.text }) })
  }

  /** Asks Remy for the reply, saying what he wants said if he gave it. He can go on typing meanwhile. */
  async draftReply(key: string, note?: string) {
    const composer = this.state.composers[key]
    if (!composer?.thread || composer.drafting) return
    this.composer(key, { drafting: true, trouble: undefined })
    try {
      const help = await this.help(composer.account, composer.thread, "reply", note?.trim() || undefined)
      if (help.kind === "reply") this.fill(key, help.text)
      this.composer(key, { drafting: false })
    } catch (error) {
      if ((error as MailError).kind !== "gone") this.composer(key, { drafting: false, trouble: (error as MailError).message })
      return false
    }
  }

  /** Closes a message he's writing. What's in it goes to Gmail's drafts first, and stays here if Gmail can't take it. */
  close(key: string) {
    const composer = this.state.composers[key]
    if (!composer) return
    if (!written(composer)) {
      if (composer.draft) void this.discardDraft(composer.account, composer.draft)
      return this.composer(key, null)
    }
    if (uploading(composer)) return this.composer(key, { shut: true })
    const lost = composer.files?.filter((file) => !file.key) ?? []
    if (lost.length) toast.error(`${lost[0].name} isn’t in the draft`, { description: lost[0].error })
    if (!composer.touched && composer.saved === "saved") return this.composer(key, null)
    this.composer(key, { shut: true, touched: false })
    void this.saveDraft(composeOf(composer)).then((draft) => {
      const now = this.state.composers[key]
      if (!now?.shut) return
      if (draft !== undefined) {
        if (composer.thread) void this.thread(composer.account, composer.thread, true)
        this.readDrafts(true)
        return this.composer(key, null)
      }
      this.composer(key, { touched: true })
      this.draftNotes.add("mail-draft-" + key)
      toast.error("Draft not saved", { id: "mail-draft-" + key, action: { label: "Open", onClick: () => { this.composer(key, { shut: undefined }); composer.thread && !composer.card ? openMail({ account: composer.account, thread: composer.thread }) : showMail() } } })
    })
  }

  /** Notices about drafts that can still be opened or taken back. */
  private draftNotes = new Set<string>()

  private discarding = new Map<string, ReturnType<typeof setTimeout>>()

  discard(key: string) {
    const session = this.session
    const composer = this.state.composers[key]
    const saving = this.saves.get(key)
    this.composer(key, null)
    if (!composer) return
    composer.files?.forEach((file) => this.stop(file))
    if (saving) {
      saving.next = undefined
      void saving.running.then((draft) => { if (draft) void this.discardDraft(composer.account, draft) })
    } else if (composer.draft && !composer.kept) void this.discardDraft(composer.account, composer.draft)
    if (composer.draft && composer.thread) this.dropDraft(composer.account, composer.thread, composer.draft)
    if (composer.draft && composer.kept) {
      const { account, draft } = composer
      this.discarding.set(draft, setTimeout(() => { this.discarding.delete(draft); void this.discardDraft(account, draft) }, 7_000))
    }
    if (!written(composer)) return
    this.draftNotes.add("mail-draft-" + key)
    toast("Draft discarded", { id: "mail-draft-" + key, action: { label: "Undo", onClick: () => { if (session !== this.session) return; const next = newKey(); const waiting = composer.draft && this.discarding.get(composer.draft); if (composer.kept && !waiting) return; clearTimeout(waiting || undefined); this.discarding.delete(composer.draft ?? ""); this.composer(next, { ...composer, key: next, draft: composer.kept && composer.draft, saved: undefined, touched: true, pressed: undefined }); for (const file of composer.files ?? []) if (!file.key) void this.upload(file.id); composer.thread && !composer.card ? openMail({ account: composer.account, thread: composer.thread }) : showMail() } } })
  }

  /** A draft he sent or threw away stops showing in its conversation without waiting for Gmail. */
  private dropDraft(account: string, thread: string, draft: string) {
    const key = mailKey({ account, id: thread })
    const held = this.threads.get(key)
    if (held?.thread) {
      const messages = held.thread.messages.filter((message) => message.draft !== draft)
      if (messages.length) this.threads.set(key, { ...held, thread: { ...held.thread, messages } })
      else this.threads.delete(key)
    }
    for (const list of this.lists.values()) {
      const box = list.boxes.get(account)
      const row = box?.rows.find((one) => one.id === thread)
      if (!box || !row?.draft) continue
      const rows = list.view.label === "DRAFT" ? box.rows.filter((one) => one !== row) : box.rows.map((one) => one === row ? { ...row, draft: undefined } : one)
      list.boxes.set(account, { ...box, rows })
    }
    const alone = held?.thread?.messages.every((message) => message.draft === draft)
    this.show(alone && this.state.open && mailKey(this.state.open) === key ? { open: undefined } : {})
  }

  submit(at: string) {
    const was = this.state.composers[at]
    if (!was) return
    const key = was.pressed === "changed" ? newKey() : at
    const composer = { ...was, key, pressed: undefined }
    this.sentFrom.set(key, composer)
    this.composer(at, null)
    this.untoast()
    if (composer.draft && composer.thread) this.dropDraft(composer.account, composer.thread, composer.draft)
    const compose = composeOf(composer)
    if (composer.kind === "new" && composer.thread) delete compose.thread
    void this.sendMail(compose, undefined, was.pressed === "same")
  }

  async discardDraft(account: string, draft: string) {
    try {
      await this.ask({ type: "mail.draft.discard", account, draft }, "ok")
      return true
    } catch { return false }
  }
}
