import type { MailAccount, MailAddress, MailChange, MailRow } from "./mail"

const DAY = 86_400_000
const time = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" })
const near = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" })
const far = new Intl.DateTimeFormat("en-US", { month: "numeric", day: "numeric", year: "2-digit" })
const weekday = new Intl.DateTimeFormat("en-US", { weekday: "short" })
const month = new Intl.DateTimeFormat("en-US", { month: "long" })
const full = new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" })

const dayOf = (at: number) => new Date(at).setHours(0, 0, 0, 0)
const daysBack = (at: number, now: number) => Math.round((dayOf(now) - dayOf(at)) / DAY)

/** When it came, as short as it can be said. */
export function when(at: number, now: number) {
  if (dayOf(at) === dayOf(now)) return time.format(at)
  return new Date(at).getFullYear() === new Date(now).getFullYear() || daysBack(at, now) < 180 ? near.format(at) : far.format(at)
}
export const exactly = (at: number) => full.format(at)
export const dayAndTime = (at: number, now: number) => dayOf(at) === dayOf(now) ? time.format(at) : `${near.format(at)}, ${time.format(at)}`

export function group(at: number, now: number) {
  const back = daysBack(at, now)
  if (back <= 0) return "Today"
  if (back === 1) return "Yesterday"
  if (back < 7) return "This week"
  const then = new Date(at)
  if (then.getFullYear() === new Date(now).getFullYear()) return then.getMonth() === new Date(now).getMonth() ? "This month" : month.format(at)
  return String(then.getFullYear())
}

const first = (person: MailAddress) => {
  const name = person.name.trim()
  return !name || name.includes("@") ? name || person.email : name.includes(",") ? name : name.split(/\s+/)[0]
}
export const nameOf = (person: MailAddress) => person.name.trim() || person.email

/** Who's in a conversation as its row says it, and whose face goes beside it. */
export function who(row: MailRow): { text: string; face: MailAddress } {
  const wrote = row.people.filter((person) => !person.to)
  const others = wrote.filter((person) => !person.you)
  if (!others.length) {
    const to = row.people.filter((person) => person.to)
    const face = to[0] ?? wrote[0] ?? { name: "", email: "" }
    if (!to.length) return { text: row.draft ? "Draft" : "Me", face }
    return { text: "To " + (to.length === 1 ? nameOf(to[0]) : to.map(first).join(", ")), face }
  }
  const text = wrote.length === 1 ? nameOf(wrote[0]) : wrote.length > 3
    ? [wrote[0], ...wrote.slice(-2)].map((person) => person.you ? "me" : first(person)).join(", ").replace(", ", " … ")
    : wrote.map((person) => person.you ? "me" : first(person)).join(", ")
  return { text, face: others.at(-1)! }
}

const PLANS = new Set(["travel", "event", "appointment", "invite"])
/** The one thing worth a mark on the row: when it's due, or how long someone has waited for him. */
export function evidence(row: MailRow, now: number): { text: string; soon: boolean; waits?: number } | undefined {
  const { sort } = row
  if (sort?.due !== undefined) {
    const ahead = -daysBack(sort.due, now)
    if (ahead >= 0) return { text: (PLANS.has(sort.kind) ? "" : "due ") + (ahead === 0 ? "today" : ahead === 1 ? "tomorrow" : ahead < 7 ? weekday.format(sort.due) : near.format(sort.due)), soon: ahead <= 3 }
  }
  if (sort?.reply === "yes") {
    const days = Math.floor((now - row.at) / DAY)
    return { text: days >= 1 ? `waiting ${days} d` : "to answer", soon: days >= 2, waits: days }
  }
}

export const FOLDERS = [["INBOX", "Inbox"], ["STARRED", "Starred"], ["SENT", "Sent"], ["DRAFT", "Drafts"], ["", "All mail"], ["SPAM", "Spam"], ["TRASH", "Trash"]] as const
export const SORTED = { reply: "Needs you", matters: "Important", people: "People", plans: "Plans", bills: "Bills", updates: "Updates", promotions: "Promotions" } as const

/** Mailboxes are told apart by a colour that follows them from the sidebar to every row. Blue is left out: it means unread. */
const colors = ["#B284FF", "#F4B242", "#60DAAE", "#F784AA", "#4CCCE0"]
export const mailboxColor = (accounts: MailAccount[] | null, key: string) => colors[Math.max(0, (accounts ?? []).findIndex((account) => account.key === key)) % colors.length]
export const labelColor = (name: string) => colors[[...name.split("/")[0]].reduce((sum, c) => (sum * 31 + c.charCodeAt(0)) >>> 0, 5) % colors.length]
export const leaf = (name: string) => name.split("/").at(-1)!

export function fileSize(bytes?: number) {
  if (bytes === undefined) return ""
  if (bytes < 1_000) return bytes + " B"
  if (bytes < 1_000_000) return Math.round(bytes / 1_000) + " KB"
  return (bytes / 1_000_000).toFixed(bytes < 10_000_000 ? 1 : 0) + " MB"
}
export const fileKind = (name: string, mime: string) => /\.([a-z0-9]{1,5})$/i.exec(name)?.[1].toUpperCase() ?? mime.split("/")[1]?.toUpperCase() ?? "File"

/** What a change did, and what it was asked to do. */
export const said = (change: MailChange, name?: string) => typeof change === "object" ? (change.on ? "Labelled " : "Removed ") + (name ?? "label")
  : ({ archive: "Archived", inbox: "Moved to Inbox", trash: "Moved to Trash", untrash: "Moved to Inbox", spam: "Marked as spam", not_spam: "Moved to Inbox", read: "Marked read", unread: "Marked unread", star: "Starred", unstar: "Star removed" })[change]
export const doing = (change: MailChange) => typeof change === "object" ? "change the label"
  : ({ archive: "archive", inbox: "move to Inbox", trash: "move to Trash", untrash: "take it out of Trash", spam: "mark as spam", not_spam: "take it out of Spam", read: "mark read", unread: "mark unread", star: "star", unstar: "remove the star" })[change]
