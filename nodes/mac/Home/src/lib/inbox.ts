import type { RemyState } from "@/bridge/client"
import type { FeedItem, MailRow } from "@/bridge/types"
import { clock } from "@/lib/clock"
import { rsvpTarget } from "@/lib/invite"
import { mailNeedsHim } from "@/lib/mail-needs"

export const reviewMail = (item: FeedItem) => item.kind === "reply" && (item.app === "gmail" || item.app === "outlook")
  && item.reply_expected !== true && !item.maybe_sent && item.draft === undefined && !item.saved_reply

/** An email a person wrote and he hasn't answered, so it can be answered where it's read, whatever Remy makes of it. */
export const answerable = (item: FeedItem | MailRow) => item.kind === "reply" && item.app === "gmail"
  && (!("mail_kind" in item) || (item.can_reply === true && !item.answered))

/** An invite leaves on the press, and comes back only if its answer didn't go. */
const answering = (item: FeedItem, { writing }: RemyState) => item.kind === "invite" && (Boolean(writing[`feed-${item.id}`]) || Boolean(writing[rsvpTarget(item.id)]))

/** Someone else owes the next step. What he promised is his own to do. */
export const theirs = (item: FeedItem) => item.kind === "waiting"

export function inboxItems(state: RemyState, judged = false) {
  /** An offer to answer an invite says nothing the invite itself doesn't. */
  const invites = new Set(state.feed.flatMap(({ id }) => ["calendar.connect:" + id, "calendar.rsvp:" + id]))
  const suggestions = state.proactive?.on === false ? [] : state.suggestions.filter((s) => !invites.has(s.id) &&
    (s.mail_actions !== undefined || s.kind === "brief" || s.rule?.id === "gmail.cleanup" || s.source?.length))
  const covered = new Set<string>()
  if (state.stale.suggestions === undefined) {
    for (const s of suggestions) {
      if (!s.mail_actions || s.mail_actions.some((action) => action.kind === "draft_reply")) continue
      if (s.id.startsWith("gmail.next:")) covered.add(s.id.slice("gmail.next:".length))
      for (const source of s.card?.sources ?? []) covered.add(source)
    }
  }
  /** What he said needs him stays, even beside a card about the same email. */
  const taught = new Set(state.mail?.filter((row) => judged ? row.needed !== undefined : row.needed === "said").map(({ id }) => id))
  const now = clock()
  const eligible = (item: FeedItem) => !state.snoozed[item.id] && !answering(item, state)
    && (!reviewMail(item) || taught.has(item.id) || state.replyEdits[item.id] !== undefined || !covered.has(item.id))
  const feed = state.feed.filter((item) => eligible(item) && (!judged || mailNeedsHim(item, state.mail, now)))
  const pendingMail = judged && state.feed.some((item) => {
    if (!eligible(item) || item.kind !== "reply" || (item.app !== "gmail" && item.app !== "outlook")) return false
    if (mailNeedsHim(item, state.mail, now)) return false
    const row = state.mail?.find((one) => one.id === item.id)
    if (row) return row.reply_expected === null && row.ask === undefined && !row.answered && !row.dealt && !row.needed
    return Array.isArray(state.mail) && !state.mail.some((one) => one.reply_expected === undefined)
  })
  const count = feed.length + state.confirms.length + suggestions.filter((s) => s.kind !== "brief").length
  /** What waits on him alone: neither what others owe him, nor updates and offers he can leave. */
  const needs = feed.filter((item) => !theirs(item) && !item.bundle).length + state.confirms.length
  return { feed, suggestions, count, needs, pendingMail }
}
