import { toast } from "sonner"
import type { RemyClient } from "@/bridge/client"
import type { Answer, CalEvent, FeedItem } from "@/bridge/types"

const timed = new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
const dated = new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" })

/** The whole time an invite is for, as the row says it before he accepts. */
export function inviteWhen({ due_at: start, end_at: end, all_day }: FeedItem) {
  if (start === undefined) return undefined
  if (!all_day) return end !== undefined && end > start ? timed.formatRange(start, end) : timed.format(start)
  return `${end === undefined ? dated.format(start) : dated.formatRange(start, Math.max(start, end - 1))}, all day`
}

/** An event he can answer, as he saw it: Remy sends nothing if Google's differs. */
export interface Invite { id: string; title: string; start: number; end: number; all_day?: boolean; series?: string }

/** One event's id wherever it shows: Home may hold it from a calendar that can be written and Search from one only read. */
export const inviteKey = (id: string) => id.replace(/^googlecalendar-view:/, "googlecalendar:")
export const rsvpTarget = (id: string) => "rsvp-" + inviteKey(id)

/** The event as an invite, where Remy can change his answer. */
export const eventInvite = ({ id, title, start, end, all_day, answer }: CalEvent, features: string[]): Invite | undefined =>
  answer && features.includes("event.answer") ? { id, title, start, end, all_day, series: answer.series } : undefined

export const feedInvite = ({ id, kind, title, due_at: start, end_at: end, all_day, series }: FeedItem, features: string[]): Invite | undefined =>
  kind === "invite" && start !== undefined && end !== undefined && features.includes("event.answer") && /^googlecalendar:[^:]+:p:/.test(id) ? { id, title, start, end, all_day, series } : undefined

/** Where the brain answers invites this way, a Google event without `answer` is one he can't answer here: his own, or on a calendar he only sees. */
export const oldRsvp = (e: CalEvent, features: string[]) => features.includes("event.rsvp") && !e.id.startsWith("mac:") && !(features.includes("event.answer") && e.id.startsWith("googlecalendar")) &&
  e.attendees?.find((p) => p.you)?.status === "pending"

const SAID: Record<Answer, string> = { yes: "Accepted", no: "Declined", maybe: "Said maybe to" }

/** Sends his answer. `leaves`: the invite goes from the list as he presses, so a note says what happened. */
export async function answerInvite(client: RemyClient, invite: Invite, answer: Answer, scope: "one" | "all", leaves = false) {
  if (leaves) {
    const now = performance.now()
    if (now - pressed < DOUBLE_PRESS_MS) return false
    pressed = now
  }
  const result = await client.invites.answer(invite, answer, scope)
  if (result && leaves) toast(result.unconfirmed ? `Sent your ${answer} to “${invite.title}”. Google Calendar hasn’t confirmed it.` : `${SAID[answer]} “${invite.title}”${scope === "all" ? ", every date" : ""}`)
  return Boolean(result)
}

/** The next invite slides under the pointer as one leaves, so the second half of a double press must not accept it too. */
const DOUBLE_PRESS_MS = 600
let pressed = -Infinity
/** Longer than Remy takes to read the invite, answer it and check, so Accept isn't offered again while Google may still take the first. */
const ACCEPT_WAIT_MS = 60_000

/** Pressing Accept is his yes: it goes with the invite as he saw it, and Remy sends it without asking again. */
export async function acceptInvite(client: RemyClient, item: FeedItem) {
  const now = performance.now()
  if (now - pressed < DOUBLE_PRESS_MS) return false
  pressed = now
  const result = await client.write({ type: "feed.act", item: item.id, action: "rsvp", answer: "yes", ...(item.due_at === undefined ? {} : { shown: { title: item.title, start: item.due_at, end: item.end_at, all_day: item.all_day, from: item.from?.id } }) }, `feed-${item.id}`, "feed", ACCEPT_WAIT_MS)
  const accepted = result?.accepted === item.id
  if (accepted) toast(result.unconfirmed ? `Sent your yes to “${item.title}”. Google Calendar hasn’t confirmed it.` : `Accepted “${item.title}”`)
  return accepted
}
