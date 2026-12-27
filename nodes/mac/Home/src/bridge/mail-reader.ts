import { toast } from "sonner"
import type { MailAccount, MailAnswer, MailChange, MailFile, MailFileIn, MailFileOut, MailHelp, MailMessage, MailOut, MailRequest, MailRow, MailThread, MailView } from "@/lib/mail"
import type { Composer, UnsentMail } from "./mail-unsent"
import { changeRow, changeThread, enters, inLabel, inverse, joinRows, leaves, mailKey, matters, newestFirst, rowOf, unreadShifts } from "@/lib/mail-rows"
import { startWaits } from "@/lib/mail-fallback"
import { verdicts } from "@/lib/mail-needs"
import { kinds, needsOf, onTop, type Part, partsOf } from "@/lib/mail-order"
import { doing, said } from "@/lib/mail-words"
import { mailMatcher } from "@/lib/mail-search"
import { firstPage, mergeFound, type MailDeadline } from "./mail-find"
import type { RemyState } from "./client"
import type { MailRow as HomeRow } from "./types"

export type Said = MailAnswer | MailFileIn
type Asking = MailRequest | Exclude<MailFileOut, { type: "mail.attach.stop" }>
type Answer<T extends Said["type"]> = Extract<Said, { type: T }>
type Ask = Asking extends infer R ? (R extends { id: string } ? Omit<R, "id"> : never) : never
export type Place = { account: string; id: string; /** Opened for the draft in it. */ draft?: true }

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
  /** How many of the first rows are there because they need him, out of `all` that do so far; `more` when older mail may add to them. Only the inbox puts them first. */
  needs?: { shown: number; all: number; more?: true }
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

/** What isn't a list in his Gmail: what Remy offers to do, who owes him an answer, and mail from an app Mail doesn't read. */
export type Aside = "remy" | "owed" | "outlook"

/** `auto`: it opened by itself, and he hasn't touched it yet. */
export type Opened = Place & { auto?: true }

export interface OpenThread { thread?: MailThread; loading: boolean; error?: string }

export interface MailState {
  on: boolean
  online: boolean
  accounts: MailAccount[] | null
  accountsError?: string
  /** The mailbox he picked; none means all of them. */
  mailbox?: string
  list: MailList
  /** Shown in the list's place. */
  aside?: Aside
  search: string
  open?: Opened
  cursor?: string
  selected: ReadonlySet<string>
  outbox: MailOut[]
  composers: Record<string, Composer>
  revision: number
}

interface Box { rows: MailRow[]; next?: string; oldest: number; error?: string }
interface Cached { view: MailView; account?: string; boxes: Map<string, Box>; asked: number; loading?: { id: string; accounts?: string[]; seen: Set<string> }; more?: { id: string; accounts: string[]; seen: Set<string> }; error?: string }
interface Op { rows: Map<string, MailRow>; changes: MailChange[]; done: Promise<unknown> }
interface Pending { account?: string; waiting?: Set<string>; again: boolean; wait(ms?: number): void; take(message: Said): boolean; done(): void; fail(error: MailError): void; timer?: ReturnType<typeof setTimeout> }
interface Step { rows: MailRow[]; changes: MailChange[] }
interface ChangeOptions { undo?: boolean; text?: string; quiet?: boolean }

export const INBOX: MailView = { label: "INBOX" }
export const DRAFTS: MailView = { label: "DRAFT" }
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
export const UPLOAD = 16 * 60 * SECOND
/** What does no harm asked twice, so it's given up as soon as the connection drops. */
const AGAIN = new Set<Asking["type"]>(["mail.accounts", "mail.list", "mail.thread", "mail.body", "mail.file", "mail.outbox", "mail.draft.save", "mail.draft.discard"])

const listKey = (view: MailView, account?: string) => JSON.stringify([view.label ?? "", view.query ?? "", account ?? ""])
const idle: OpenThread = { loading: false }
const none: MailList = { view: INBOX, rows: [], loading: false, waiting: [], errors: [], more: false, loadingMore: false }
export const initial: MailState = { on: false, online: false, accounts: null, list: none, search: "", selected: new Set(), outbox: [], composers: {}, revision: 0 }

const quietly = new Set<MailChange>(["read", "unread", "star", "unstar"])

class KnownMail extends Map<string, MailRow> {
  private rows?: MailRow[]

  snapshot() { return this.rows ??= [...this.values()] }

  override set(key: string, row: MailRow) {
    if (this.get(key) !== row) this.rows = undefined
    return super.set(key, row)
  }

  override delete(key: string) {
    this.rows = undefined
    return super.delete(key)
  }

  override clear() {
    this.rows = undefined
    super.clear()
  }
}

export abstract class MailReader {
  protected state = initial
  protected session = crypto.getRandomValues(new Uint32Array(2)).join("-")
  private seq = 0
  protected pending = new Map<string, Pending>()
  private lists = new Map<string, Cached>()
  private current = listKey(INBOX)
  private known = new KnownMail()
  private ops: Op[] = []
  /** Changes Gmail has made, with when, for answers that were already on their way and still show the mail as it was. */
  private settled: { seq: number; keys: Set<string>; changes: MailChange[] }[] = []
  private shifts: { seq: number; at: [string, string, number][]; op: Op }[] = []
  private history: { text: string; steps: Step[] }[] = []
  protected threads = new Map<string, OpenThread & { asked?: Promise<MailThread | undefined> }>()
  private files = new Map<string, Promise<Answer<"mail.file">>>()
  private connected: Set<string> | null = null
  protected freshInventory = false
  private inventory?: RemyState["apps"][number]["accounts"]
  private accountsRequest = 0
  protected interrupted = new Map<string, number>()
  private homeMail: HomeRow[] | null | undefined = undefined
  private homeLoaded = false
  private homeReading = false
  private homeSays = verdicts()
  private retired = new Map<string, { left: boolean }>()
  private accountsAsked = 0
  protected local = new Map<string, MailOut>()
  /** The last count, the same list until a count in it changes. */
  private sorted?: { revision: number; parts: Part[] }
  /** Where he had scrolled each list to, by its key. */
  readonly scroll = new Map<string, number>()
  /** Senders whose pictures he asked for, until Home closes. */
  readonly pictures = new Set<string>()
  /** What Remy made of a conversation, by its key, so coming back to it doesn't ask again. */
  readonly summaries = new Map<string, { at: number; help: Extract<MailHelp, { kind: "summary" }> }>()
  /** When he pressed Send, by message. A sent one's `at` is when it was confirmed. */
  protected pressed = new Map<string, number>()

  constructor(protected send: (message: MailRequest | MailFileOut) => void) {}

  protected abstract set(change: Partial<MailState>): void

  protected syncHome(home: Pick<RemyState, "loaded"> & { mail?: RemyState["mail"]; reading?: string[] }, on: boolean) {
    const loadedBefore = this.homeLoaded
    const readingBefore = this.homeReading
    this.homeLoaded = home.loaded.feed
    this.homeReading = home.reading?.includes("gmail") ?? false
    let changed = loadedBefore !== this.homeLoaded || readingBefore !== this.homeReading
    if (home.mail !== undefined && home.mail !== this.homeMail) {
      this.homeMail = home.mail
      /** A newer email takes its conversation's place in Home's rows, so what was said of the older one is kept. */
      this.homeSays = new Map([...this.homeSays, ...verdicts(home.mail ?? [])])
      startWaits(this.homeSays)
      changed = true
    }
    if (changed && on) this.show()
  }

  protected clearHome() {
    this.inventory = undefined
    this.connected = null
    this.homeMail = undefined
    this.homeLoaded = false
    this.homeReading = false
    this.homeSays = verdicts()
  }

  protected clearReader() {
    const gone = new MailError("Signed out", "gone")
    this.fail(() => true, gone)
    this.session = crypto.getRandomValues(new Uint32Array(2)).join("-")
    for (const map of [this.lists, this.known, this.threads, this.files, this.local, this.scroll, this.retired, this.summaries, this.pressed, this.peeked]) map.clear()
    this.ops = []
    this.settled = []
    this.shifts = []
    this.history = []
    this.pictures.clear()
    this.current = listKey(INBOX)
    this.accountsAsked = 0
    this.accountsRequest = 0
    this.interrupted.clear()
  }

  protected follow(apps: RemyState["apps"], unsent: UnsentMail) {
    const accounts = apps.find((app) => app.slug === "gmail")?.accounts
    const linked = apps.some((app) => app.slug === "gmail")
    const next = accounts ? new Set(accounts.filter((account) => !account.removal).map((account) => account.key)) : linked ? null : new Set<string>()
    for (const [key, entry] of this.retired) {
      if (!next?.has(key)) entry.left = true
      else if (entry.left) this.retired.delete(key)
    }
    const before = this.connected
    const stopped = new Set(this.inventory?.filter((account) => account.status !== "connected").map((account) => account.key))
    this.inventory = accounts
    this.connected = next
    if (!next) return
    const seen = new Set([...(this.state.accounts ?? []).map((account) => account.key), ...(before ?? []), ...[...this.known.values(), ...unsent.parked.values()].map((row) => row.account), ...Object.values(this.state.composers).map((composer) => composer.account)])
    for (const key of seen) if (!next.has(key)) this.retire(key, unsent)
    for (const account of accounts ?? []) {
      if (!account.removal && account.status !== "connected" && !stopped.has(account.key)) this.dropReads(account.key)
    }
    if (this.state.accounts || (before && this.accountsAsked) || stopped.size) {
      const added = [...next].some((key) => (!before?.has(key) || stopped.has(key)) && this.readable(key) && !this.state.accounts?.some((account) => account.key === key))
      if (added) this.reload()
    }
    if (!before && this.state.online) this.set({})
  }

  protected allows(account: string) {
    return !this.retired.has(account) && (!this.connected || this.connected.has(account))
  }

  protected readable(key: string) {
    return this.allows(key) && !this.inventory?.some((account) => account.key === key && account.status !== "connected")
  }

  writable(key: string) {
    if (!this.readable(key)) return false
    if (this.state.accounts) return this.state.accounts.some((account) => account.key === key && !account.error)
    return this.connected?.has(key) === true && !this.interrupted.has(key)
  }

  protected retire(key: string, unsent: UnsentMail) {
    if (!this.retired.has(key)) this.retired.set(key, { left: !this.connected?.has(key) })
    this.fail((entry) => entry.account === key, new MailError("Mailbox removed", "gone"))
    this.dropReads(key, unsent)
  }

  private dropReads(key: string, unsent?: UnsentMail) {
    this.interrupted.set(key, ++this.seq)
    for (const entry of this.pending.values()) if (entry.waiting?.delete(key) && !entry.waiting.size) entry.done()
    const mine = (id: string) => id.startsWith(key + ":")
    for (const map of [this.known, this.threads, this.files, this.summaries, this.peeked]) for (const id of map.keys()) if (mine(id)) map.delete(id)
    for (const [id, list] of this.lists) {
      if (list.account === key) this.lists.delete(id)
      list.boxes.delete(key)
      for (const asked of [list.loading, list.more]) if (asked) asked.accounts = asked.accounts?.filter((account) => account !== key)
      const more = list.more
      if (more && more.accounts.every((account) => more.seen.has(account))) list.more = undefined
    }
    for (const op of this.ops) for (const id of op.rows.keys()) if (mine(id)) op.rows.delete(id)
    this.shifts = this.shifts.map((shift) => ({ ...shift, at: shift.at.filter(([account]) => account !== key) }))
    this.history = this.history.map((entry) => ({ ...entry, steps: entry.steps.map((step) => ({ ...step, rows: step.rows.filter((row) => row.account !== key) })) }))
      .filter((entry) => entry.steps.some((step) => step.rows.length))
    if (unsent) for (const [id, out] of this.local) if (out.account === key) this.local.delete(id)
    const s = this.state
    const rest = s.accounts?.filter((account) => account.key !== key) ?? null
    if (unsent) unsent.retire(key)
    const composers = unsent ? Object.fromEntries(Object.entries(s.composers).filter(([, composer]) => composer.account !== key)) : s.composers
    if (this.before?.account === key) this.before = { view: INBOX, account: s.mailbox === key ? undefined : s.mailbox }
    if (s.list.account === key) {
      const { view, sorted } = s.list
      const next = view.query || view.label?.startsWith("Label_") ? INBOX : view
      clearTimeout(this.searching)
      this.before = undefined
      this.current = listKey(next)
      this.state = { ...s, search: "", list: { ...s.list, view: next, account: undefined, sorted } }
      if (!this.lists.has(this.current) && this.state.on && this.state.online && (rest?.length || this.expected().length)) this.ensure(this.state.list.view)
    }
    this.show({
      accounts: rest, composers, outbox: !unsent ? s.outbox : s.outbox.filter((out) => out.account !== key),
      ...(s.mailbox === key && { mailbox: undefined }),
      ...(s.open?.account === key && { open: undefined }),
      ...(s.cursor && mine(s.cursor) && { cursor: undefined }),
      selected: new Set([...s.selected].filter((id) => !mine(id))),
    })
  }

  protected ask<T extends Said["type"]>(message: Ask, type: T, each?: (answer: Answer<T>) => boolean, id = `mail-${this.session}-${++this.seq}`, waiting?: Set<string>): Promise<Answer<T>> {
    const account = "account" in message ? message.account : "compose" in message ? message.compose.account : undefined
    if (!this.state.on) return Promise.reject(new MailError("Mail isn't available", "gone"))
    if (account && !this.allows(account)) return Promise.reject(new MailError("Mailbox removed", "gone"))
    if (account && (message.type === "mail.draft.save" || message.type === "mail.draft.discard" || message.type === "mail.send" || message.type === "mail.attach") && !this.writable(account)) return Promise.reject(new MailError("Mailbox unavailable", "gone"))
    if (!this.state.online) return Promise.reject(new MailError("Offline", "offline"))
    return new Promise((resolve, reject) => {
      const end = () => {
        clearTimeout(entry.timer)
        this.pending.delete(id)
      }
      const entry: Pending = {
        account, waiting, again: AGAIN.has(message.type),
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

  protected fail(which: (entry: Pending) => boolean, error: MailError) {
    for (const entry of [...this.pending.values()]) if (which(entry)) entry.fail(error)
  }

  accounts(fresh = false): Promise<MailAccount[]> {
    if (this.state.accounts && !fresh) return Promise.resolve(this.state.accounts)
    const at = ++this.seq
    this.accountsRequest = at
    this.accountsAsked = Date.now()
    return this.ask({ type: "mail.accounts" }, "mail.accounts").then(({ accounts }) => {
      const allowed = accounts.filter((account) => this.readable(account.key))
      if (at !== this.accountsRequest) return this.state.accounts ?? []
      this.shifts = this.shifts.filter((shift) => shift.seq > at)
      const missing = this.connected && this.expected().some((key) => !allowed.some((account) => account.key === key))
      this.set({ accounts: allowed, accountsError: missing ? "Couldn’t refresh all mailboxes" : undefined })
      return allowed
    }, (error: MailError) => {
      if (at === this.accountsRequest && error.kind !== "gone") this.set({ accountsError: error.message })
      throw error
    })
  }

  private reload() {
    if (this.state.accounts?.length === 0) this.set({ accounts: null })
    const online = this.state.on && this.state.online
    if (!online) this.accountsAsked = 0
    else void this.accounts(true).catch(() => {})
    for (const [key, list] of this.lists) if (!list.account) {
      if (key !== this.current) this.lists.delete(key)
      else if (online) this.read(key, list)
    }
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
    return this.state.accounts?.find((box) => box.key === account)?.address ?? this.inventory?.find((box) => box.key === account)?.account
  }

  labelName(account: string, id: string) {
    return this.state.accounts?.find((box) => box.key === account)?.labels.find((label) => label.id === id)?.name
  }

  // Lists

  protected ensure(view: MailView, account?: string) {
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
    this.shut = undefined
    this.current = key
    this.state = { ...this.state, list: { ...none, view, account, sorted } }
    if (this.state.on && this.state.online) this.ensure(view, account)
    this.show({ aside: undefined, ...(!same && { selected: new Set(), search: view.query ?? "", cursor: undefined, open: undefined }) })
  }

  /** One of the lists that aren't Gmail's own. */
  beside(aside: Aside) {
    this.set({ aside, open: undefined, cursor: undefined, selected: new Set() })
  }

  /** All mailboxes, or one: the folder he's in stays, a label of one mailbox doesn't. */
  pick(mailbox?: string) {
    const { view, sorted } = this.state.list
    if (this.before) this.before = { ...this.before, account: mailbox, view: this.before.view.label?.startsWith("Label_") ? INBOX : this.before.view }
    this.set({ mailbox })
    this.open(view.label?.startsWith("Label_") ? INBOX : view, mailbox, sorted)
  }

  get listId() { return this.current + (this.state.list.sorted ?? "") }

  private expected(account?: string) {
    return account ? [account] : [...(this.connected ?? this.state.accounts?.map((box) => box.key) ?? [])].filter((key) => this.readable(key))
  }

  private read(key: string, list: Cached, only?: string[]) {
    const at = ++this.seq
    const asked = { id: String(at), accounts: only ?? (list.account ? [list.account] : undefined), seen: new Set<string>() }
    list.loading = asked
    list.asked = Date.now()
    list.error = undefined
    const mine = () => this.lists.get(key) === list && list.loading === asked
    this.ask({ type: "mail.list", ...(asked.accounts && { accounts: asked.accounts }), view: list.view }, "mail.page", ({ page, left }) => {
      if (page && mine() && this.readable(page.account)) {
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
    return rows.filter((row) => this.readable(row.account)).flatMap((row) => {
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
    const { open } = this.state
    if (open && this.state.list.view.query) void this.thread(open.account, open.id, true)
    if (!list) this.ensure(this.state.list.view, this.state.list.account)
    else if (!list.loading) this.read(this.current, list)
    if (Date.now() - this.accountsAsked > 45_000) void this.accounts(true).catch(() => {})
  }

  retry(account?: string) {
    const list = this.lists.get(this.current)
    if (this.state.accountsError || this.state.accounts?.some((box) => (!account || box.key === account) && box.error)) void this.accounts(true).catch(() => {})
    if (account && this.state.list.account && this.state.list.account !== account) return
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
      if (page && box && mine() && asked.accounts.includes(page.account) && this.readable(page.account) &&
          (this.interrupted.get(page.account) ?? 0) <= at && box.next === cursors[page.account]) {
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
      return left <= 0 || asked.accounts.every((account) => asked.seen.has(account))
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

  private rowsOf(list: Cached, sorted?: Sorted): MailRow[] {
    const cut = this.cut(list)
    const current = list === this.lists.get(this.current)
    const rows = new Map<string, MailRow>()
    for (const box of list.boxes.values()) for (const row of box.rows) {
      const key = mailKey(row)
      if (row.at >= cut) rows.set(key, row)
      if (current || !this.known.has(key)) this.known.set(key, row)
    }
    for (const row of this.here(list)) if (row.at >= cut && !rows.has(mailKey(row))) rows.set(mailKey(row), row)
    for (const op of this.ops) for (const [key, before] of op.rows) for (const change of op.changes) {
      const row = rows.get(key)
      if (row) leaves(list.view, change) ? rows.delete(key) : rows.set(key, changeRow(row, change))
      else if (enters(list.view, change, before) && (!list.account || list.account === before.account) && before.at >= cut) rows.set(key, this.project(this.known.get(key) ?? before))
    }
    const all = [...rows.values()].map((row) => this.asHomeSees(row))
    const needs = sorted === "reply" && new Set(this.needs(all))
    return (sorted ? all.filter((row) => needs ? needs.has(row) : kinds[sorted](row)) : all).sort(newestFirst)
  }

  /** What needs him in the inbox. The one count of it, wherever it's shown. */
  needs(rows: MailRow[] = this.inbox()): MailRow[] {
    return needsOf(rows.filter((row) => !this.wrote(row)), this.fallback())
  }

  /** Whether the inbox goes on past what has been read of it, so a count of it is a least. */
  private older() { return [...this.lists.get(listKey(INBOX, this.state.mailbox))?.boxes.values() ?? []].some((box) => box.next !== undefined) }
  private first: string[] = []
  private needsFirst(rows: MailRow[]): Pick<MailList, "rows" | "needs"> {
    const { first, needs, ...list } = onTop(rows, this.needs(rows), this.first, this.state.open && mailKey(this.state.open))
    this.first = first
    return { ...list, needs: needs && { ...needs, ...(this.older() && { more: true }) } }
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
  get recipientRows(): readonly MailRow[] { return this.known.snapshot() }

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

  /** How much of the inbox each part of Remy's sorting holds. */
  sorting() {
    const { revision } = this.state
    if (this.sorted?.revision !== revision) {
      const rows = this.inbox(), was = this.sorted?.parts
      const parts = partsOf(rows, this.needs(rows), this.older())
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
    if (held && fresh) this.read(listKey(DRAFTS, this.state.mailbox), held)
    else if (!held) this.ensure(DRAFTS, this.state.mailbox)
  }

  /** The conversation Home knows this message is in. */
  holding(account: string | undefined, message: string) {
    return [...this.known.values()].find((row) => (!account || row.account === account) && row.messages.includes(message))
  }

  protected show(change: Partial<MailState> = {}) {
    const list = this.lists.get(this.current)
    const { view, account, sorted } = this.state.list
    const boxes = list ? [...list.boxes] : []
    const next: MailList = list ? {
      view, account, sorted, ...(view.label === "INBOX" && !view.query && !sorted ? this.needsFirst(this.rowsOf(list)) : { rows: this.rowsOf(list, sorted) }),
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
    this.state = { ...this.state, list: { ...none, view: next, account: scope }, search: query, aside: undefined, selected: new Set(), ...(view.query !== text && { cursor: undefined, open: undefined }) }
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
  async find(query: string, limit = 20, deadline?: MailDeadline): Promise<{ rows: MailRow[]; errors: string[] }> {
    const session = this.session
    const since = this.seq
    const current = (account: string) => this.readable(account) && (this.interrupted.get(account) ?? 0) <= since
    const rows: MailRow[] = []
    const errors: { account?: string; message: string }[] = []
    let cursors: Record<string, string> | undefined
    for (let page = 0; page < 3; page++) {
      const at = ++this.seq
      const next: Record<string, string> = {}
      const waiting = cursors && new Set(Object.keys(cursors))
      const first = deadline && !waiting ? firstPage(
        () => this.freshInventory && this.inventory ? this.expected() : undefined,
        key => (this.interrupted.get(key) ?? 0) > since,
      ) : undefined
      const id = `mail-${session}-${at}`
      const timeout = () => new MailError("Gmail didn't answer", "timeout")
      try {
        if (deadline?.expired) throw timeout()
        if (deadline) deadline.stop = () => {
          const entry = this.pending.get(id)
          if (first?.onlyStopped()) entry?.done()
          else entry?.fail(timeout())
        }
        await this.ask({ type: "mail.list", view: { query }, ...(waiting && { accounts: [...waiting], cursors }) }, "mail.page", ({ page: part, left }) => {
          if (part) first?.note(part.account, left)
          if (part && (!waiting || waiting.delete(part.account)) && current(part.account)) {
            rows.push(...this.catchUp(part.rows.filter(row => row.account === part.account), at, { query }))
            if (part.next) next[part.account] = part.next
            if (part.error) errors.push({ account: part.account, message: [(this.state.accounts?.length ?? 0) > 1 && this.address(part.account), part.error].filter(Boolean).join(": ") })
          }
          return left <= 0 || waiting?.size === 0
        }, id, waiting)
      } catch (error) {
        if ((error as MailError).kind !== "gone" && (!waiting || [...waiting].some(current))) errors.push({ message: (error as MailError).message })
        break
      }
      if (session !== this.session) return { rows: [], errors: [] }
      for (const key of Object.keys(next)) if (!current(key)) delete next[key]
      if (mergeFound(rows.filter((row) => current(row.account))).length >= limit || !Object.keys(next).length) break
      cursors = next
    }
    if (session !== this.session) return { rows: [], errors: [] }
    const size = this.known.size
    const found = mergeFound(rows).filter((row) => current(row.account)).map((row) => {
      if (!this.known.has(mailKey(row))) this.known.set(mailKey(row), row)
      return this.project(row)
    })
    if (this.known.size !== size) this.set({})
    const messages = errors.filter(({ account }) => !account || current(account)).map(({ message }) => message)
    return { rows: found.slice(0, limit), errors: [...new Set(messages)] }
  }

  // Conversations

  threadOf(place?: Place): OpenThread {
    return (place && this.threads.get(mailKey(place))) ?? idle
  }

  /** Reads a conversation, or answers from memory while it still has every message the list knows of. */
  thread(account: string, id: string, fresh = false): Promise<MailThread | undefined> {
    if (!this.readable(account)) return Promise.resolve(undefined)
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
      if (session !== this.session || !this.readable(account)) return
      this.threads.delete(key)
      this.threads.set(key, next)
      for (const old of this.threads.keys()) {
        if (this.threads.size <= THREADS) break
        if (!this.state.open || old !== mailKey(this.state.open)) this.threads.delete(old)
      }
      this.set({})
    }
    const asked = this.ask({ type: "mail.thread", account, thread: id }, "mail.thread").then(({ thread }) => {
      if (this.threads.get(key)?.asked !== asked) return
      for (const entry of this.settled) if (entry.seq > at && entry.keys.has(key)) thread = entry.changes.reduce(changeThread, thread)
      const bodies = new Map(held?.thread?.messages.map((message) => [message.id, message]))
      thread = { ...thread, messages: thread.messages.map((message) => message.more && bodies.get(message.id) && !bodies.get(message.id)!.more ? bodies.get(message.id)! : message) }
      if (session === this.session && this.readable(account) && !this.known.has(key)) this.known.set(key, rowOf(thread))
      put({ thread, loading: false })
      const { open, list, online } = this.state
      if (session === this.session && online && this.readable(account) && list.view.query && open && mailKey(open) === key) {
        const advertised = this.known.get(key)?.messages
        if (advertised?.some((next) => !row?.messages.includes(next) && !thread.messages.some((message) => message.id === next))) void this.thread(account, id)
      }
      return thread
    }, (error: MailError) => {
      if (this.threads.get(key)?.asked !== asked) return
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
    if ([...this.threads.values()].filter((entry) => Boolean(entry.asked)).length < 2) void this.thread(row.account, row.id)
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
  go(place?: Place, draft?: true, auto?: true) {
    if (place && !this.readable(place.account)) return
    if (!place) this.shut = this.listId
    this.set({ open: place && { account: place.account, id: place.id, ...(draft && { draft }), ...(auto && { auto }) }, ...(place && { cursor: mailKey(place) }) })
    if (place) void this.thread(place.account, place.id)
  }

  /** The list he closed a conversation in, so none opens there by itself again until he comes back to it. */
  private shut?: string

  /** Whether the first email of the inbox opens by itself beside the list: `row` once the list has settled on one. A draft, junk or something he searched for never does. */
  opens(): { row?: MailRow } | undefined {
    const { on, open, aside, list, selected, search } = this.state
    if (!on || open || aside || search || selected.size || list.view.query || list.view.label !== "INBOX" || this.shut === this.listId) return
    if (list.loading || list.waiting.length) return {}
    return list.rows[0] && { row: list.rows[0] }
  }

  /** He turned to the conversation that had opened by itself, so now he is reading it. */
  touch() {
    const { open } = this.state
    if (!open?.auto) return
    const { auto: _, ...place } = open
    this.set({ open: place })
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

  readyToRead(key: string) {
    const { open, list } = this.state
    const held = this.threads.get(key)
    const row = this.known.get(key)
    if (!open || open.auto || mailKey(open) !== key || !row || !held?.thread || held.loading || held.error) return
    const { thread } = held
    if (list.view.query) {
      const search = this.lists.get(this.current)
      if (!search || search.error || search.boxes.get(open.account)?.error) return
      const { loading } = search
      if (loading && (!loading.accounts || loading.accounts.includes(open.account)) && !loading.seen.has(open.account)) return
      if (!row.messages.every((id) => thread.messages.some((message) => message.id === id))) return
    }
    return thread
  }

  markViewed(thread: MailThread) {
    const key = mailKey(thread)
    if (this.readyToRead(key) !== thread) return false
    const row = this.known.get(key)!
    const unread = this.state.list.view.query ? thread.messages.some((message) => message.draft === undefined && message.labels.includes("UNREAD")) : row.unread
    if (unread) void this.changeRows([this.project(row.unread ? row : changeRow(row, "unread"))], "read", { undo: false, quiet: true })
    return true
  }

  /**
   * Changes conversations at once on screen, then in Gmail. What Gmail refuses comes back with a short message. Several
   * changes together, such as a label and an archive, are one step for him and one for undo.
   */
  change(rows: MailRow[], change: MailChange | MailChange[], options?: ChangeOptions) {
    return this.changeRows(rows.map((row) => this.row(mailKey(row)) ?? row), change, options)
  }

  private async changeRows(rows: MailRow[], change: MailChange | MailChange[], { undo = true, text, quiet = false }: ChangeOptions = {}): Promise<{ done: string[]; failed: string[] }> {
    const changes = Array.isArray(change) ? change : [change]
    const now = rows.filter((row) => changes.some((one) => matters(row, one)))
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

  /** Where he lands when the conversation he's on leaves the list: the next one down, or the one above at the end. Beside a list that isn't Gmail's own there is no next one. */
  private follower(rows: MailRow[], changes: MailChange[]): Partial<MailState> {
    const { list, open, cursor, selected, aside } = this.state
    if (!changes.some((change) => leaves(list.view, change))) return {}
    const going = new Set(rows.map(mailKey))
    const at = list.rows.findIndex((row) => mailKey(row) === (open ? mailKey(open) : cursor))
    const next = aside || at < 0 || !going.has(mailKey(list.rows[at])) ? undefined
      : list.rows.slice(at + 1).find((row) => !going.has(mailKey(row))) ?? list.rows.slice(0, at).filter((row) => !going.has(mailKey(row))).at(-1)
    const moved = open && going.has(mailKey(open))
    if (moved && next) void this.thread(next.account, next.id)
    return {
      selected: new Set([...selected].filter((key) => !going.has(key))),
      ...(moved && { open: next && { account: next.account, id: next.id, ...(open.auto && { auto: true as const }) } }),
      ...(cursor && going.has(cursor) && { cursor: next && mailKey(next) }),
    }
  }

  private async apply(account: string, group: MailRow[], changes: MailChange[]): Promise<{ key: string; error: MailError }[]> {
    const keys = new Set(group.map(mailKey))
    const earlier = this.ops.filter((op) => [...op.rows.keys()].some((key) => keys.has(key))).map((op) => op.done)
    let finish = () => {}
    const op: Op = { rows: new Map(group.map((row) => [mailKey(row), row])), changes, done: new Promise<void>((resolve) => { finish = resolve }) }
    const shift = { seq: Infinity, op, at: unreadShifts(group, changes) }
    this.ops.push(op)
    this.shifts.push(shift)
    const session = this.session
    const failures: { key: string; error: MailError }[] = []
    const refuse = (ids: string[], error: MailError, made: number) => {
      const lost = ids.map((id) => account + ":" + id)
      failures.push(...lost.map((key) => ({ key, error })))
      if (made) this.settle(lost, changes.slice(0, made))
      const back = new Set(lost)
      shift.at = unreadShifts(group.filter((row) => !failures.some((failure) => failure.key === mailKey(row))), changes)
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

  protected untoast() {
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

  /** A draft he sent or threw away stops showing in its conversation without waiting for Gmail. */
  protected dropDraft(account: string, thread: string, draft: string) {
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
}
