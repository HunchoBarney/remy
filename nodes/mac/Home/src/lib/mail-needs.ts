import type { FeedItem, MailRow as HomeMailRow } from "@/bridge/types"
import { clock } from "./clock"
import type { MailRow } from "./mail"
import { fallbackReady } from "./mail-fallback"
import { nameOf, who } from "./mail-words"

const DAY = 86_400_000
const WEEK = 7 * DAY
/** Never something he has to deal with, whatever their words claim. */
const NOISE = new Set(["promotion", "newsletter", "outreach"])
const PLANS = new Set(["travel", "event", "appointment", "invite"])
const quiet = (row: MailRow) => NOISE.has(row.sort?.kind ?? "")

/** Mail worth his attention, whichever part of the sorting says so. */
export const important = (row: MailRow) => row.sort?.matters === true && !quiet(row)

const rowKey = (row: MailRow) => row.account + ":" + (row.messages.at(-1) ?? row.id)
const mailKeyOf = (id: string) => id.replace(/^(gmail|outlook):/, "")
const messageOf = (id: string) => id.split(":").at(-1) ?? id
const homeKey = (item: FeedItem, row?: HomeMailRow) => {
  const connection = row?.connection_key ?? item.connection_key
  return connection ? connection + ":" + messageOf(item.id) : mailKeyOf(item.id)
}

/**
 * What Home's read of the same mail says of each email, by mailbox and message. It's what Home counts from, and it hears
 * of a reply or a put-off wherever he made it, so Mail takes its word over what a list said when it was read.
 */
export function verdicts(rows: HomeMailRow[] = []) {
  return new Map(rows.filter((row) => row.app === "gmail").map((row) => {
    const done = row.answered || row.dealt
    const reply: "yes" | "no" | undefined = done || row.reply_expected === false ? "no"
      : row.needed || (row.reply_expected && row.matters) ? "yes"
      : row.ask !== undefined ? "no" : row.reply_expected ? "no" : undefined
    return [row.connection_key + ":" + row.id.split(":")[2], { matters: row.matters, ...(reply && { reply }) }]
  }))
}

/** A person's letter that may want an answer, or a question in the subject of anything else, like "Can we move our appointment?". An "Appointment confirmed" or an invoice doesn't. */
const asks = (row: MailRow) => row.sort?.kind === "person" || row.sort?.kind === "invite" || row.subject.includes("?")

/** Somebody's mail he hasn't answered. Until Remy has read it, that's what a person wrote him this week; after, only what wants an answer. */
export const unansweredAt = (row: MailRow, now = clock(), fallback = false) =>
  row.sort?.reply === "yes" ? !quiet(row)
  : row.sort?.reply === undefined && important(row) && asks(row) && row.at > now - WEEK && (fallback || fallbackReady(rowKey(row), now))

export const unanswered = (row: MailRow) => unansweredAt(row)

const APPROVAL_REQUEST = /\bneed your (?:ok|approval|decision)\b/i
const asksInSubject = (title: string) => /(?:^|\s)(?!\S*:\/\/)\S*\?(?=\s|$)/.test(title) || APPROVAL_REQUEST.test(title)
const asksInPreview = (snippet = "") => APPROVAL_REQUEST.test(snippet)
  || /(?:^|[.!?:,]\s+)(?:are|can|could|did|do|does|have|how|is|should|what|when|where|which|who|why|will|would)\b[^.!?]*\?(?=\s|$)/i.test(snippet)

export function homeDecision(item: FeedItem, row?: HomeMailRow, edited = false, now = clock()): "show" | "possible" | "pending" | "hide" {
  if (item.kind !== "reply" || (item.app !== "gmail" && item.app !== "outlook")) return "show"
  if (row?.answered || row?.dealt || row?.reply_expected === false) return "hide"
  if (row?.needed || row?.reply_expected === true) return "show"
  if (item.reply_expected === false) return "hide"
  if (edited || item.saved_reply || item.draft !== undefined || item.maybe_sent) return "show"
  if (row?.ask !== undefined) return "hide"
  if (item.reply_expected === true || (item.reply_expected === undefined && row?.reply_expected === undefined)) return "show"
  if (!fallbackReady(homeKey(item, row), now)) return "pending"
  if (row && (!row.matters || NOISE.has(row.mail_kind))) return "hide"
  return (row?.asks || asksInSubject(item.title) || asksInPreview(item.snippet) || (row && asksInSubject(row.title))) ? "possible" : "hide"
}

/** Something with a day on it that's close: a bill or renewal within three weeks, a plan within one. */
export function coming(row: MailRow, now: number) {
  const { due, kind } = row.sort ?? {}
  if (due === undefined || kind === "delivery" || !important(row)) return false
  const today = new Date(now).setHours(0, 0, 0, 0)
  return due >= today && due < today + (PLANS.has(kind!) ? 7 : 21) * DAY
}

/** What's waiting on him: what's due in the next days, then who he hasn't answered this week, newest first, then what's due later and this week's other bills, whose day may be past or unknown. */
export function needsHim(rows: MailRow[], now: number, fallback = false) {
  const dated = rows.filter((row) => coming(row, now)).sort((a, b) => a.sort!.due! - b.sort!.due!)
  const soon = dated.filter((row) => row.sort!.due! < now + 3 * DAY)
  const people = rows.filter((row) => unansweredAt(row, now, fallback) && row.at > now - WEEK && !soon.includes(row))
  const bills = rows.filter((row) => row.sort?.kind === "bill" && important(row) && row.at > now - WEEK)
  return { people, dated, all: [...new Set([...soon, ...people, ...dated, ...bills])] }
}

const listed = (names: string[], max: number) => {
  const shown = names.length > max ? [...names.slice(0, max - 1), names.length - max + 1 + " others"] : names
  return shown.length < 2 ? shown.join("") : shown.slice(0, -1).join(", ") + " and " + shown.at(-1)
}

/** The day something is due, as he'd say it. */
export function dayOf(due: number, now: number) {
  const ahead = Math.round((new Date(due).setHours(0, 0, 0, 0) - new Date(now).setHours(0, 0, 0, 0)) / DAY)
  return ahead === 0 ? "today" : ahead === 1 ? "tomorrow" : new Date(due).toLocaleDateString("en-US", ahead < 7 ? { weekday: "long" } : { month: "long", day: "numeric" })
}

/** The same in a sentence or two, put together from the mail itself, so it needs no model and is there at once. */
export function inShort({ people, dated }: ReturnType<typeof needsHim>, now: number) {
  const names = [...new Set(people.map((row) => { const { face } = who(row); return face.name.includes("@") || face.name.includes(",") ? nameOf(face) : face.name.trim().split(/\s+/)[0] || face.email }))]
  const bills = dated.filter((row) => row.sort!.kind === "bill" || row.sort!.kind === "renewal")
  return [
    names.length > 0 && "You haven’t answered " + listed(names, 3) + ".",
    bills.length === 1 && nameOf(who(bills[0]).face) + " is due " + dayOf(bills[0].sort!.due!, now) + ".",
    bills.length > 1 && listed([...new Set(bills.map((row) => nameOf(who(row).face)))], 3) + " are due by " + dayOf(bills.at(-1)!.sort!.due!, now) + ".",
  ].filter(Boolean).join(" ")
}
