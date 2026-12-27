import type { LabelEdit, MailAccount, MailChange, MailMessage, MailRow, MailThread, MailView } from "./mail"

export const mailKey = (row: { account: string; id: string }) => row.account + ":" + row.id

export function changeLabel(box: MailAccount, account: string, label: string, edit: LabelEdit): MailAccount {
  if (box.key !== account || edit.kind === "apply" || edit.kind === "remove") return box
  const labels = box.labels.filter((item) => item.id !== label)
  if ("name" in edit) labels.push({ ...box.labels.find((item) => item.id === label), id: label, name: edit.name, kind: "user" })
  return { ...box, labels }
}

/** What a change adds to a conversation's labels and takes off them. */
function edit(change: MailChange): { add: string[]; drop: string[] } {
  switch (change) {
    case "archive": return { add: [], drop: ["INBOX"] }
    case "inbox": return { add: ["INBOX"], drop: [] }
    case "read": return { add: [], drop: ["UNREAD"] }
    case "unread": return { add: ["UNREAD"], drop: [] }
    case "star": return { add: ["STARRED"], drop: [] }
    case "unstar": return { add: [], drop: ["STARRED"] }
    case "trash": return { add: ["TRASH"], drop: ["INBOX", "SPAM"] }
    case "untrash": return { add: ["INBOX"], drop: ["TRASH"] }
    case "spam": return { add: ["SPAM"], drop: ["INBOX", "TRASH"] }
    case "not_spam": return { add: ["INBOX"], drop: ["SPAM"] }
    default: return change.on ? { add: [change.label], drop: [] } : { add: [], drop: [change.label] }
  }
}

const relabel = (labels: string[], change: MailChange) => {
  const { add, drop } = edit(change)
  return [...labels.filter((label) => !drop.includes(label) && !add.includes(label)), ...add]
}

export function changeRow(row: MailRow, change: MailChange): MailRow {
  return {
    ...row,
    labels: relabel(row.labels, change),
    unread: change === "read" ? false : change === "unread" ? true : row.unread,
    starred: change === "star" ? true : change === "unstar" ? false : row.starred,
  }
}

export const changeThread = (thread: MailThread, change: MailChange): MailThread => ({
  ...thread, labels: relabel(thread.labels, change), messages: thread.messages.map((message) => ({ ...message, labels: relabel(message.labels, change) })),
})

export const inLabel = (row: MailRow, label: string) => label === "STARRED" ? row.starred : label === "UNREAD" ? row.unread : row.labels.includes(label)

/** Whether the change does anything to this conversation. */
export function matters(row: MailRow, change: MailChange) {
  if (change === "untrash") return inLabel(row, "TRASH")
  if (change === "not_spam") return inLabel(row, "SPAM")
  const { add, drop } = edit(change)
  return add.length ? add.some((label) => !inLabel(row, label)) : drop.some((label) => inLabel(row, label))
}

/** Whether a changed conversation leaves the list. An unstarred one stays in Starred until the list is read again, so a slip isn't lost. */
export function leaves(view: MailView, change: MailChange) {
  const { drop } = edit(change)
  if (view.label === "TRASH" || view.label === "SPAM") return drop.includes(view.label) || (change === "inbox" && !view.query)
  if (change === "trash" || change === "spam") return true
  return !view.query && view.label !== undefined && view.label !== "STARRED" && view.label !== "UNREAD" && drop.includes(view.label)
}

/** Whether a changed conversation belongs in the list now. Out of Trash or Spam it's back everywhere its labels put it. */
export function enters(view: MailView, change: MailChange, row: MailRow) {
  if (view.query) return false
  if (change === "untrash" || change === "not_spam") return !view.label || view.label === "INBOX" || inLabel(row, view.label)
  return view.label !== undefined && edit(change).add.includes(view.label)
}

/** What puts the conversation back as it was. Gmail returns anything out of Trash or Spam to the inbox, so one that wasn't there is archived again. */
export function inverse(row: MailRow, change: MailChange): MailChange[] {
  const again: MailChange[] = inLabel(row, "INBOX") ? [] : ["archive"]
  switch (change) {
    case "archive": return ["inbox"]
    case "inbox": return ["archive"]
    case "read": return ["unread"]
    case "unread": return ["read"]
    case "star": return ["unstar"]
    case "unstar": return ["star"]
    case "trash": return inLabel(row, "SPAM") ? ["untrash", "spam"] : ["untrash", ...again]
    case "untrash": return ["trash"]
    case "spam": return inLabel(row, "TRASH") ? ["not_spam", "trash"] : ["not_spam", ...again]
    case "not_spam": return ["spam"]
    default: return [{ label: change.label, on: !change.on }]
  }
}

const both = (a: string[], b: string[]) => [...new Set([...a, ...b])]

function people(older: MailRow["people"], newer: MailRow["people"]) {
  const seen = new Map<string, MailRow["people"][number]>()
  for (const person of [...older, ...newer]) {
    const key = person.you ? "you" : person.email.toLowerCase()
    if (!seen.has(key)) seen.set(key, person)
  }
  return [...seen.values()]
}

/** One conversation from two pages: the newer one says what it looks like, the older one adds the messages only it had. */
export function joinRows(newer: MailRow, older: MailRow, paging: boolean): MailRow {
  if (older.messages.every((id) => newer.messages.includes(id))) return newer
  return {
    ...newer,
    people: people(older.people, newer.people),
    messages: both(older.messages, newer.messages),
    sort: newer.sort ?? older.sort,
    ...(older.files && { files: true as const }),
    ...(paging && {
      labels: both(newer.labels, older.labels), unread: newer.unread || older.unread, starred: newer.starred || older.starred,
      ...(older.draft && { draft: true as const }),
    }),
  }
}

export const newestFirst = (a: MailRow, b: MailRow) => b.at - a.at || (mailKey(a) < mailKey(b) ? -1 : 1)

/** A row for a conversation that was opened from somewhere other than a list. */
export function rowOf(thread: MailThread): MailRow {
  const last = thread.messages.at(-1)
  const drafts = thread.messages.some((message) => message.draft !== undefined)
  const written = (message: MailMessage) => message.draft === undefined
  return {
    id: thread.id, account: thread.account, subject: thread.subject, snippet: last?.snippet ?? "", at: last?.at ?? 0,
    people: people([], thread.messages.filter(written).map((message) => message.from)),
    unread: thread.labels.includes("UNREAD") || thread.messages.some((message) => message.labels.includes("UNREAD")),
    starred: thread.labels.includes("STARRED") || thread.messages.some((message) => message.labels.includes("STARRED")),
    labels: both(thread.labels, thread.messages.flatMap((message) => message.labels)),
    messages: thread.messages.map((message) => message.id),
    ...(thread.messages.some((message) => message.files.length) && { files: true as const }),
    ...(drafts && { draft: true as const }),
    ...(thread.sort && { sort: thread.sort }),
  }
}

/** How many more or fewer are unread under each mailbox's labels once `rows` change. */
export const unreadShifts = (rows: MailRow[], changes: MailChange[]) => rows.flatMap((row) => {
  const after = changes.reduce(changeRow, row)
  const labels = new Set([...row.labels, ...after.labels].filter((label) => label !== "UNREAD"))
  return [...labels].flatMap((label): [string, string, number][] => {
    const by = Number(after.unread && after.labels.includes(label)) - Number(row.unread && row.labels.includes(label))
    return by ? [[row.account, label, by]] : []
  })
})
