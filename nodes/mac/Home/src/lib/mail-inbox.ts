import type { MailDesk } from "@/bridge/mail"
import type { RemyState } from "@/bridge/client"
import type { FeedItem, Suggestion } from "@/bridge/types"
import { inboxItems } from "./inbox"
import type { MailRow } from "./mail"

const mailApps = new Set(["gmail", "outlook"])

/** The Gmail message an item is about: its id is the last part of the item's own. */
const messageOf = (id: string) => /(?:^|:)gmail:(?:[^:]+:)?([\w-]+)$/.exec(id)?.[1]

export function conversationOf(desk: MailDesk, item: Pick<FeedItem | Suggestion, "id" | "connection_key">): MailRow | undefined {
  const message = messageOf(item.id)
  return message ? desk.holding(item.connection_key, message) : undefined
}

const cleans = (s: Suggestion) => s.rule?.id === "gmail.cleanup"

/**
 * The email in today's Inbox that Mail's own list doesn't show for what it is: what needs his yes, what Remy offers to do
 * with a message, people who owe him an answer, and mail from an app Mail doesn't read.
 */
export function mailInbox(state: RemyState) {
  const { feed, suggestions } = inboxItems(state)
  return {
    confirms: state.confirms.filter((confirm) => mailApps.has(confirm.app ?? "")),
    offers: state.stale.suggestions !== undefined ? [] : suggestions.filter((s) => s.kind !== "brief" && !cleans(s) && (s.mail_actions !== undefined || s.source?.some((one) => mailApps.has(one.app)))),
    /** Clearing out promotions belongs with them, not with what needs him. */
    cleanup: state.stale.suggestions !== undefined ? undefined : suggestions.find(cleans),
    others: state.stale.feed !== undefined ? [] : feed.filter((item) => item.app === "outlook" && item.kind !== "waiting" && item.kind !== "promised"),
    owed: state.stale.feed !== undefined ? [] : feed.filter((item) => mailApps.has(item.app) && (item.kind === "waiting" || item.kind === "promised")),
  }
}
