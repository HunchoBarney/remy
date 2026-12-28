import type { LabelEdit, MailAccount, MailAnswer, MailChange, MailFileIn, MailFileOut, MailOut, MailRequest, MailRow, MailThread, MailView } from "@/lib/mail"
import { changeRow, inverse, mailKey, matters } from "@/lib/mail-rows"
import type { Composer } from "./mail-unsent"

export type Said = MailAnswer | MailFileIn
export type Asking = MailRequest | Exclude<MailFileOut, { type: "mail.attach.stop" }>
export type Answer<T extends Said["type"]> = Extract<Said, { type: T }>
export type Ask = Asking extends infer R ? (R extends { id: string } ? Omit<R, "id"> : never) : never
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
  reviewable?: boolean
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

export interface Box { rows: MailRow[]; next?: string; oldest: number; error?: string }
export interface Cached { view: MailView; account?: string; boxes: Map<string, Box>; asked: number; loading?: { id: string; accounts?: string[]; seen: Set<string> }; more?: { id: string; accounts: string[]; seen: Set<string> }; error?: string }
export interface Op { account: string; address?: string | null; rows: Map<string, MailRow>; changes: MailChange[]; done: Promise<unknown> }
export interface Pending { account?: string; waiting?: Set<string>; again: boolean; wait(ms?: number): void; take(message: Said): boolean; done(): void; fail(error: MailError): void; timer?: ReturnType<typeof setTimeout> }
export class PendingLabel {
  receipt?: Answer<"mail.labelled"> | null
  private superseded = new Map<string, Set<string>>()

  constructor(readonly account: string, readonly address: string, readonly edit: LabelEdit, readonly seq: number) {}

  defer(receipt: Answer<"mail.labelled">, pending: Set<PendingLabel>) {
    this.receipt = receipt
    const keys = new Set(this.keys(receipt))
    for (const op of pending) op.note(this.seq, receipt.label, keys)
  }

  note(seq: number, label: string, keys: Set<string>) {
    if (seq <= this.seq || !("threads" in this.edit)) return
    const target = this.receipt?.label ?? ("label" in this.edit ? this.edit.label : undefined)
    if (target !== undefined && target !== label) return
    const blocked = this.superseded.get(label) ?? new Set<string>()
    for (const id of this.edit.threads) {
      const key = this.account + ":" + id
      if (keys.has(key)) blocked.add(key)
    }
    if (blocked.size) this.superseded.set(label, blocked)
  }

  keys({ label, done }: Answer<"mail.labelled">) {
    return done.map((id) => this.account + ":" + id).filter((key) => !this.superseded.get(label)?.has(key))
  }
}

export function noteLabelChanges(pending: Set<PendingLabel>, seq: number, keys: Set<string>, changes: MailChange[]) {
  for (const change of changes) if (typeof change === "object") {
    for (const op of pending) op.note(seq, change.label, keys)
  }
}


export const LABEL_BUSY = "Wait for the other label change to finish."

export function chipHolds(ops: Op[], account: string, label: string) {
  return ops.some((op) => op.account === account && op.rows.size && op.changes.some((change) => typeof change === "object" && change.label === label))
}

export function pickerHolds(pending: Set<PendingLabel>, rows: MailRow[], changes: MailChange[]) {
  return [...pending].some(({ account, edit, receipt }) => receipt === undefined && "label" in edit
    && rows.some((row) => row.account === account) && changes.some((change) => typeof change === "object" && change.label === edit.label))
}

export function chipProfileChanged(op: Op, accounts: MailAccount[]) {
  return op.address !== undefined && accounts.some(({ key, labelsFor }) => key === op.account && labelsFor && labelsFor !== op.address)
}

export function dropSwitchedChips(ops: Op[], accounts: MailAccount[]) {
  let changed = false
  for (const op of ops) if (op.rows.size && chipProfileChanged(op, accounts)) {
    op.rows.clear()
    changed = true
  }
  return changed
}

export function beginChange(ops: Op[], account: string, group: MailRow[], changes: MailChange[], accounts: MailAccount[] | null) {
  const rows = new Map(group.map((row) => [mailKey(row), row]))
  const earlier = ops.filter((op) => [...op.rows.keys()].some((key) => rows.has(key))).map((op) => op.done)
  const address = changes.some((change) => typeof change === "object") ? accounts?.find((box) => box.key === account)?.labelsFor ?? null : undefined
  let finish = () => {}
  const op: Op = { account, address, rows, changes, done: new Promise<void>((resolve) => { finish = resolve }) }
  return { earlier, op, finish }
}

export function undoing(rows: MailRow[], changes: MailChange[]): Step[] {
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

export interface Step { rows: MailRow[]; changes: MailChange[] }
export interface ChangeOptions { undo?: boolean; text?: string; quiet?: boolean }

const SECOND = 1_000
export const WAIT: Record<Asking["type"], number> = {
  "mail.accounts": 45 * SECOND, "mail.list": 45 * SECOND, "mail.thread": 45 * SECOND, "mail.body": 45 * SECOND, "mail.file": 60 * SECOND,
  "mail.label": 50 * SECOND, "mail.change": 30 * SECOND, "mail.review": 45 * SECOND, "mail.review.cancel": 10 * SECOND, "mail.submit": 20 * SECOND, "mail.send": 20 * SECOND, "mail.unsend": 15 * SECOND, "mail.outbox": 15 * SECOND, "mail.outbox.clear": 15 * SECOND, "mail.outbox.item": 15 * SECOND,
  "mail.draft.save": 30 * SECOND, "mail.draft.discard": 30 * SECOND, "mail.upload": 30 * SECOND, "mail.help": 90 * SECOND,
  "mail.attach": 60 * SECOND, "mail.save": 600 * SECOND,
}
/** Once a file is on its way the Mac says how it ends, after 15 minutes at most. */
export const UPLOAD = 16 * 60 * SECOND
/** What does no harm asked twice, so it's given up as soon as the connection drops. */
export const AGAIN = new Set<Asking["type"]>(["mail.accounts", "mail.list", "mail.thread", "mail.body", "mail.file", "mail.outbox", "mail.draft.save", "mail.draft.discard"])

export const INBOX: MailView = { label: "INBOX" }
export const DRAFTS: MailView = { label: "DRAFT" }

export const listKey = (view: MailView, account?: string) => JSON.stringify([view.label ?? "", view.query ?? "", account ?? ""])
export const idle: OpenThread = { loading: false }
export const none: MailList = { view: INBOX, rows: [], loading: false, waiting: [], errors: [], more: false, loadingMore: false }
export const initial: MailState = { on: false, online: false, accounts: null, list: none, search: "", selected: new Set(), outbox: [], composers: {}, revision: 0 }

export class KnownMail extends Map<string, MailRow> {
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
