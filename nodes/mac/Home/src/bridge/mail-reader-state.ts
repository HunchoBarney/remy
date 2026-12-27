import type { LabelEdit, MailAccount, MailAnswer, MailChange, MailFileIn, MailFileOut, MailOut, MailRequest, MailRow, MailThread, MailView } from "@/lib/mail"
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
export interface Op { rows: Map<string, MailRow>; changes: MailChange[]; done: Promise<unknown> }
export interface Pending { account?: string; waiting?: Set<string>; again: boolean; wait(ms?: number): void; take(message: Said): boolean; done(): void; fail(error: MailError): void; timer?: ReturnType<typeof setTimeout> }
export interface PendingLabel {
  account: string
  address: string
  edit: LabelEdit
  receipt?: Answer<"mail.labelled"> | null
}

export interface Step { rows: MailRow[]; changes: MailChange[] }
export interface ChangeOptions { undo?: boolean; text?: string; quiet?: boolean }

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
