import { toast } from "sonner"
import type { RemyClient } from "@/bridge/client"
import type { FeedItem } from "@/bridge/types"

const timed = new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
const dated = new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" })

/** The whole time an invite is for, as the row says it before he accepts. */
export function inviteWhen({ due_at: start, end_at: end, all_day }: FeedItem) {
  if (start === undefined) return undefined
  if (!all_day) return end !== undefined && end > start ? timed.formatRange(start, end) : timed.format(start)
  return `${end === undefined ? dated.format(start) : dated.formatRange(start, Math.max(start, end - 1))}, all day`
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
