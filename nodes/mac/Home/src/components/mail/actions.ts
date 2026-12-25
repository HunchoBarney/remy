import type { MailDesk } from "@/bridge/mail"
import type { MailChange, MailRow } from "@/lib/mail"
import { inLabel, mailKey } from "@/lib/mail-rows"

/** What a key or a button acts on: the ones he picked, else the open conversation, else the one he's on. */
export function targets(desk: MailDesk): MailRow[] {
  const { selected, open, cursor, aside } = desk.snapshot()
  const keys = selected.size ? [...selected] : open ? [mailKey(open)] : cursor && !aside ? [cursor] : []
  return keys.flatMap((key) => desk.row(key) ?? [])
}

export function change(desk: MailDesk, what: MailChange | MailChange[], rows = targets(desk)) {
  if (rows.length) void desk.change(rows, what)
}

/** Out of the way: archived from the inbox, or back to it from Trash and Spam. */
export function putAway(desk: MailDesk, rows = targets(desk)) {
  const { label } = desk.snapshot().list.view
  change(desk, label === "TRASH" ? "untrash" : label === "SPAM" ? "not_spam" : rows.some((row) => inLabel(row, "INBOX")) ? "archive" : "inbox", rows)
}

/** Dropped on Inbox: out of Trash or Spam where it was in one. */
export function toInbox(desk: MailDesk, rows: MailRow[]) {
  const from = (row: MailRow): MailChange => inLabel(row, "TRASH") ? "untrash" : inLabel(row, "SPAM") ? "not_spam" : "inbox"
  for (const what of new Set(rows.map(from))) change(desk, what, rows.filter((row) => from(row) === what))
}

export function star(desk: MailDesk, rows = targets(desk)) {
  change(desk, rows.every((row) => row.starred) ? "unstar" : "star", rows)
}

/** Marked unread, an open conversation closes, or it would count as read again. */
export function unread(desk: MailDesk, rows = targets(desk)) {
  const { open, selected } = desk.snapshot()
  if (selected.size && rows.every((row) => row.unread)) return change(desk, "read", rows)
  change(desk, "unread", rows)
  if (open && rows.some((row) => mailKey(row) === mailKey(open))) desk.go(undefined)
}

/** Puts conversations under a label, out of the inbox when that's where they were. */
export function moveTo(desk: MailDesk, label: string, rows: MailRow[]) {
  const name = rows[0] && desk.labelName(rows[0].account, label)
  if (rows.length) void desk.change(rows, rows.some((row) => inLabel(row, "INBOX")) ? [{ label, on: true }, "archive"] : { label, on: true }, { text: "Moved to " + (name?.split("/").at(-1) ?? "label") })
}

/** Back to the list where the open conversation has its place, as in a narrow window. */
export function toList(desk: MailDesk) {
  if (desk.snapshot().open && !document.querySelector("[data-mail-list]")) desk.go(undefined)
}

export function step(desk: MailDesk, by: number) {
  const row = desk.step(by)
  if (!row) return
  if (desk.snapshot().open) desk.go(row)
  else desk.point(mailKey(row))
  desk.prefetch(row)
}

export function undo(desk: MailDesk) {
  const [row] = desk.undo() ?? []
  if (!row) return
  const { open } = desk.snapshot()
  if (open) desk.go(row, undefined, open.auto)
  else desk.point(mailKey(row))
}

let anchor: string | undefined
export function pick(desk: MailDesk, key: string, range = false) {
  const { selected, list } = desk.snapshot()
  const next = new Set(selected)
  const keys = list.rows.map(mailKey)
  const from = anchor === undefined ? -1 : keys.indexOf(anchor), to = keys.indexOf(key)
  if (range && from >= 0 && to >= 0) for (const one of keys.slice(Math.min(from, to), Math.max(from, to) + 1)) next.add(one)
  else if (next.has(key)) next.delete(key)
  else next.add(key)
  anchor = key
  desk.select(next)
}

let carried: MailRow[] = []
const listeners = new Set<() => void>()
/** The conversations he's dragging, so the sidebar knows which of its places can take them. */
export const dragging = {
  get: () => carried,
  set(rows: MailRow[]) { carried = rows; listeners.forEach((listener) => listener()) },
  subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
}
