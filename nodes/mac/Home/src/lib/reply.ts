import type { RemyState } from "@/bridge/client"
import type { FeedItem, ReplyBase } from "@/bridge/types"

export interface HomeReply {
  /** What the box holds: what he typed here, else his own from Mail, else Remy's. */
  text: string
  /** Goes with a Send, so the brain can tell it's still what he wrote last. */
  base: ReplyBase
  /** He saved another in Mail after he began this one, so it can't go until he picks. */
  behind: boolean
}

export function replyOf(item: FeedItem, { replyEdits, replyBases }: Pick<RemyState, "replyEdits" | "replyBases">): HomeReply {
  const edit = replyEdits[item.id]
  const text = edit ?? item.draft ?? ""
  if (!item.saved_reply) return { text, base: {}, behind: false }
  const { version } = item.saved_reply
  if (edit === undefined || (item.draft && edit.trim() === item.draft.trim())) return { text, base: item.draft ? { saved: version } : { over: version }, behind: false }
  const { saved, over } = replyBases[item.id] ?? {}
  return { text, base: saved !== undefined ? { saved, edited: true } : over !== undefined ? { over } : {}, behind: (saved ?? over) !== version }
}
