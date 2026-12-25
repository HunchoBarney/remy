import type { Sorted } from "@/bridge/mail"
import { clock } from "./clock"
import type { MailRow } from "./mail"
import { important, needsHim, unansweredAt } from "./mail-needs"
import { mailKey, newestFirst } from "./mail-rows"

const DAY = 86_400_000

/** The parts of Remy's sorting of the inbox. */
export const kinds: Record<Sorted, (row: MailRow) => boolean> = {
  reply: unansweredAt,
  matters: important,
  people: (row) => row.sort?.kind === "person",
  plans: (row) => ["travel", "event", "appointment", "invite"].includes(row.sort?.kind ?? ""),
  bills: (row) => ["bill", "renewal"].includes(row.sort?.kind ?? ""),
  updates: (row) => ["delivery", "account", "notification"].includes(row.sort?.kind ?? ""),
  promotions: (row) => ["promotion", "newsletter", "outreach"].includes(row.sort?.kind ?? ""),
}

/** How much of the inbox a part holds; `more` when older mail may add to it. */
export interface Part { id: Sorted; count: number; more?: true }
export const partsOf = (rows: MailRow[], needs: MailRow[], more: boolean): Part[] =>
  (Object.keys(kinds) as Sorted[]).map((id) => id === "reply" ? { id, count: needs.length, ...(more && { more }) } : { id, count: rows.filter(kinds[id]).length }).filter((part) => part.count)

/** How many of what needs him come first in the inbox. */
const TOP = 5

/** What needs him of `rows`: what is due within three days, whom he hasn't answered, and this week's bills whose day is past. A bill due later, or one that names no day, stays with its day in the list. */
export function needsOf(rows: MailRow[], fallback: boolean, now = clock()): MailRow[] {
  const due = needsHim(rows, now, fallback).all.filter((row) => unansweredAt(row, now, fallback) || (row.sort?.due ?? Infinity) < now + 3 * DAY)
  return [...new Set([...due, ...rows.filter((row) => unansweredAt(row, now, fallback)).sort(newestFirst)])]
}

/** The inbox with `needs` on top, where `before` were last time. The one he has open keeps its place there until he leaves it, so answering it doesn't take it away from under him. */
export function onTop(rows: MailRow[], needs: MailRow[], before: string[], open?: string) {
  const top = needs.slice(0, TOP)
  const at = open === undefined ? -1 : before.indexOf(open)
  const answered = at >= 0 && !needs.some((row) => mailKey(row) === open) && rows.find((row) => mailKey(row) === open)
  if (answered) top.splice(at, 0, answered)
  return { first: top.map(mailKey), rows: top.length ? [...top, ...rows.filter((row) => !top.includes(row))] : rows, needs: top.length ? { shown: top.length, all: needs.length } : undefined }
}
