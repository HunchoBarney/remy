import type { FeedItem, FeedYes } from "@/bridge/types"

/**
 * What a Needs you row shows, from the brain's words: who it's from, what it is, why it needs him, what one yes does and
 * by when. An older brain without `yes` gets the button its kind always had; nothing here writes a reason of its own.
 */
const legacy: Record<FeedItem["kind"], FeedYes> = {
  reply: { kind: "reply", label: "Reply" },
  mention: { kind: "reply", label: "Reply" },
  waiting: { kind: "nudge", label: "Nudge" },
  promised: { kind: "follow_up", label: "Draft" },
  invite: { kind: "rsvp", label: "Accept" },
  review: { kind: "open", label: "Open" },
  due: { kind: "open", label: "Open" },
  assigned: { kind: "open", label: "Open" },
}

export const yesOf = (item: FeedItem): FeedYes => item.yes ?? legacy[item.kind]

/** Who sent it, or its app when nobody did; an address that is also the handle shows once. */
export function whoOf(item: FeedItem, appName: string) {
  return item.from?.name || appName
}

const dayFormat = new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric" })
const weekday = new Intl.DateTimeFormat("en-US", { weekday: "short" })
const time = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" })

/** By when: the brain's chip, or a deadline with its day ("due Mon", "due Dec 21"), never a bare clock time. */
export function whenOf(item: FeedItem, now: number, ago: (at: number) => string) {
  if (item.chip) return item.chip
  if (item.due_at === undefined) return ago(item.at)
  const days = Math.round((startOfDay(item.due_at) - startOfDay(now)) / 86_400_000)
  if (item.due_at < now) return "overdue"
  if (days === 0) return `due ${time.format(item.due_at).replace(":00", "")} today`
  if (days === 1) return "due tomorrow"
  return days < 7 ? `due ${weekday.format(item.due_at)}` : `due ${dayFormat.format(item.due_at)}`
}

function startOfDay(at: number) {
  const day = new Date(at)
  day.setHours(0, 0, 0, 0)
  return day.getTime()
}

/** The row's second line: the brain's specific reason, else the message's own first words. */
export const whyOf = (item: FeedItem) => item.why ?? item.snippet

/** The deadline as the detail names it: weekday, date and, unless it's the end of a day, the time. */
export function deadlineOf(item: FeedItem) {
  if (item.due_at === undefined) return undefined
  const at = new Date(item.due_at)
  const endOfDay = at.getHours() === 23 && at.getMinutes() === 59
  return item.all_day || endOfDay ? dayFormat.format(item.due_at) : `${dayFormat.format(item.due_at)}, ${time.format(item.due_at).replace(":00", "")}`
}
